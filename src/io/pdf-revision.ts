import type { Annotation, DocumentSession } from '../core/types';
import type { PdfHashWorkerRequest, PdfHashWorkerResponse } from './pdf-hash.worker';
import { createSaveCheckpoint } from './save-scheduling';

export const WORKER_HASH_THRESHOLD_BYTES = 2 * 1024 * 1024;
const HASH_CHUNK_BYTES = 4 * 1024 * 1024;
const COMPARE_CHUNK_BYTES = 8 * 1024 * 1024;

function canUseHashWorker(): boolean {
  return typeof Worker !== 'undefined';
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let i = 0;
  if (((a.byteOffset | b.byteOffset) & 3) === 0 && a.byteLength >= 4) {
    const words = a.byteLength >> 2;
    const a32 = new Uint32Array(a.buffer, a.byteOffset, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let w = 0; w < words; w++) {
      if (a32[w] !== b32[w]) return false;
    }
    i = words << 2;
  }
  for (; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function copyRangeFromParts(parts: readonly Uint8Array[], start: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let outOff = 0;
  let cursor = 0;
  for (const part of parts) {
    const partEnd = cursor + part.byteLength;
    if (partEnd <= start) {
      cursor = partEnd;
      continue;
    }
    const localStart = Math.max(0, start - cursor);
    const take = Math.min(len - outOff, part.byteLength - localStart);
    out.set(part.subarray(localStart, localStart + take), outOff);
    outOff += take;
    if (outOff >= len) break;
    cursor = partEnd;
  }
  return out;
}

function compareRangeWithParts(diskBytes: Uint8Array, parts: readonly Uint8Array[], start: number): boolean {
  let bufOff = 0;
  let cursor = 0;
  const totalLen = diskBytes.byteLength;
  for (const part of parts) {
    const partEnd = cursor + part.byteLength;
    if (partEnd <= start) {
      cursor = partEnd;
      continue;
    }
    const localStart = Math.max(0, start - cursor);
    const take = Math.min(totalLen - bufOff, part.byteLength - localStart);
    if (!bytesEqual(diskBytes.subarray(bufOff, bufOff + take), part.subarray(localStart, localStart + take))) {
      return false;
    }
    bufOff += take;
    if (bufOff >= totalLen) return true;
    cursor = partEnd;
  }
  return bufOff === totalLen;
}

async function compareBlobWithPartsInProcess(
  blob: Blob,
  parts: readonly Uint8Array[],
  totalBytes: number
): Promise<boolean> {
  if (blob.size !== totalBytes) return false;
  for (let offset = 0; offset < totalBytes; offset += COMPARE_CHUNK_BYTES) {
    const len = Math.min(COMPARE_CHUNK_BYTES, totalBytes - offset);
    const diskBytes = new Uint8Array(await blob.slice(offset, offset + len).arrayBuffer());
    if (!compareRangeWithParts(diskBytes, parts, offset)) return false;
  }
  return true;
}

async function compareBlobWithPartsInWorker(
  blob: Blob,
  parts: readonly Uint8Array[],
  totalBytes: number
): Promise<boolean> {
  const worker = createHashWorker();
  let pendingResolve: ((msg: PdfHashWorkerResponse) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;

  const waitReply = () =>
    new Promise<PdfHashWorkerResponse>((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;
    });

  worker.onmessage = (ev: MessageEvent<PdfHashWorkerResponse>) => {
    const res = ev.data;
    const resolve = pendingResolve;
    const reject = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    if (!res) {
      reject?.(new Error('Empty response from PDF compare worker'));
      return;
    }
    if (res.type === 'error') {
      reject?.(new Error(res.message || 'PDF compare worker failed'));
      return;
    }
    resolve?.(res);
  };
  worker.onerror = (ev) => {
    const reject = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    reject?.(new Error(ev?.message || 'PDF compare worker crashed'));
  };

  try {
    const initReplyPromise = waitReply();
    worker.postMessage({
      type: 'compare-init',
      blob,
      expectedTotalBytes: totalBytes,
    } satisfies PdfHashWorkerRequest);
    const initReply = await initReplyPromise;
    if (initReply.type === 'compare-done') {
      return initReply.match;
    }
    if (initReply.type !== 'compare-ready') {
      throw new Error('Unexpected response to compare-init');
    }

    for (let offset = 0; offset < totalBytes; offset += COMPARE_CHUNK_BYTES) {
      const len = Math.min(COMPARE_CHUNK_BYTES, totalBytes - offset);
      const chunk = copyRangeFromParts(parts, offset, len);
      const ackPromise = waitReply();
      worker.postMessage(
        { type: 'compare-chunk', offset, chunk } satisfies PdfHashWorkerRequest,
        [chunk.buffer]
      );
      const ack = await ackPromise;
      if (ack.type !== 'compare-ack') {
        throw new Error('Unexpected response to compare-chunk');
      }
      if (!ack.match) return false;
    }
    return true;
  } finally {
    pendingResolve = null;
    pendingReject = null;
    try { worker.terminate(); } catch {}
  }
}

export async function verifyBlobMatchesParts(
  current: Blob | null,
  expectedParts: readonly Uint8Array[]
): Promise<void> {
  let totalBytes = 0;
  for (const part of expectedParts) totalBytes += part.byteLength;
  if (!current || current.size === 0 || current.size !== totalBytes) {
    throw new PdfConflict();
  }
  let matched: boolean;
  if (totalBytes >= WORKER_HASH_THRESHOLD_BYTES && canUseHashWorker()) {
    try {
      matched = await compareBlobWithPartsInWorker(current, expectedParts, totalBytes);
    } catch {
      matched = await compareBlobWithPartsInProcess(current, expectedParts, totalBytes);
    }
  } else {
    matched = await compareBlobWithPartsInProcess(current, expectedParts, totalBytes);
  }
  if (!matched) {
    throw new PdfConflict();
  }
}

function mergeParts(parts: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const merged = new Uint8Array(totalBytes);
  let off = 0;
  for (const part of parts) {
    merged.set(part, off);
    off += part.byteLength;
  }
  return merged;
}

async function digestBytesInProcess(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function createHashWorker(): Worker {
  return new Worker(new URL('./pdf-hash.worker.ts', import.meta.url), { type: 'module' });
}

function hashBlobInWorker(blob: Blob): Promise<string> {
  const worker = createHashWorker();
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try { worker.terminate(); } catch {}
    };
    worker.onmessage = (ev: MessageEvent<PdfHashWorkerResponse>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (ev.data?.type === 'done') resolve(ev.data.hash);
      else reject(new Error(ev.data?.type === 'error' ? ev.data.message : 'PDF hash worker failed'));
    };
    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev?.message || 'PDF hash worker crashed'));
    };
    try {
      worker.postMessage({ type: 'hash-blob', blob } satisfies PdfHashWorkerRequest);
    } catch (err) {
      settled = true;
      cleanup();
      reject(err);
    }
  });
}

async function hashPartsInWorker(parts: readonly Uint8Array[], totalBytes: number): Promise<string> {
  const worker = createHashWorker();
  let settled = false;
  const cleanup = () => {
    try { worker.terminate(); } catch {}
  };
  const resultPromise = new Promise<string>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<PdfHashWorkerResponse>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (ev.data?.type === 'done') resolve(ev.data.hash);
      else reject(new Error(ev.data?.type === 'error' ? ev.data.message : 'PDF hash worker failed'));
    };
    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev?.message || 'PDF hash worker crashed'));
    };
  });

  try {
    worker.postMessage({ type: 'init', totalBytes } satisfies PdfHashWorkerRequest);
    const checkpoint = createSaveCheckpoint();
    let offset = 0;
    for (const part of parts) {
      for (let start = 0; start < part.byteLength && !settled; start += HASH_CHUNK_BYTES) {
        const end = Math.min(part.byteLength, start + HASH_CHUNK_BYTES);
        const chunk = new Uint8Array(part.subarray(start, end));
        const chunkLen = chunk.byteLength;
        worker.postMessage(
          { type: 'chunk', offset, chunk } satisfies PdfHashWorkerRequest,
          [chunk.buffer]
        );
        offset += chunkLen;
        await checkpoint();
      }
      if (settled) break;
    }
    if (!settled) {
      worker.postMessage({ type: 'finalize' } satisfies PdfHashWorkerRequest);
    }
    return await resultPromise;
  } catch (err) {
    if (!settled) {
      settled = true;
      cleanup();
    }
    throw err;
  }
}

// Size and mtime can both stay unchanged when another PDF editor saves a file.
// Hash the actual disk bytes, which can differ from the unrotated session PDF.
export async function pdfRevision(bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength >= WORKER_HASH_THRESHOLD_BYTES && canUseHashWorker()) {
    try {
      return await hashPartsInWorker([bytes], bytes.byteLength);
    } catch {
      // Fall back to in-process WebCrypto when Worker creation or execution fails
    }
  }
  return digestBytesInProcess(bytes);
}

export async function pdfRevisionParts(parts: readonly Uint8Array[]): Promise<string> {
  let totalBytes = 0;
  for (const part of parts) totalBytes += part.byteLength;
  if (totalBytes >= WORKER_HASH_THRESHOLD_BYTES && canUseHashWorker()) {
    try {
      return await hashPartsInWorker(parts, totalBytes);
    } catch {
      // Fall back to in-process WebCrypto when Worker creation or execution fails
    }
  }
  return digestBytesInProcess(mergeParts(parts, totalBytes));
}

export async function pdfRevisionFromBlob(blob: Blob): Promise<string> {
  if (blob.size >= WORKER_HASH_THRESHOLD_BYTES && canUseHashWorker()) {
    try {
      return await hashBlobInWorker(blob);
    } catch {
      // Fall back to in-process WebCrypto when Worker creation or execution fails
    }
  }
  return digestBytesInProcess(new Uint8Array(await blob.arrayBuffer()));
}

export async function originalRevision(session: DocumentSession): Promise<string | undefined> {
  if (session.diskRevision) return session.diskRevision;
  if (session.fileData?.length) {
    if (session.incrementalDeltas?.length) {
      return pdfRevisionParts([session.fileData, ...session.incrementalDeltas]);
    }
    return pdfRevision(session.fileData);
  }
  return undefined;
}

export class PdfConflict extends Error {}

export async function verifyOriginal(session: DocumentSession, current: Uint8Array | null): Promise<void> {
  if (!current?.length || await originalRevision(session) !== await pdfRevision(current)) {
    throw new PdfConflict();
  }
}

export async function verifyOriginalBlob(
  session: DocumentSession,
  current: Blob | null,
  expectedRevisionPromise?: Promise<string | undefined>
): Promise<void> {
  if (!current?.size) throw new PdfConflict();
  // When no explicit diskRevision hash is stored (e.g. heavy browser incremental saves),
  // stream byte-for-byte comparison directly to avoid allocating a full-PDF Worker buffer.
  if (!session.diskRevision && session.fileData?.length) {
    const parts = session.incrementalDeltas?.length
      ? [session.fileData, ...session.incrementalDeltas]
      : [session.fileData];
    await verifyBlobMatchesParts(current, parts);
    return;
  }
  const [expected, actual] = await Promise.all([
    expectedRevisionPromise ?? originalRevision(session),
    pdfRevisionFromBlob(current),
  ]);
  if (!expected || expected !== actual) {
    throw new PdfConflict();
  }
}

export function needsRecovery(session: DocumentSession): boolean {
  return session.lastModifiedAt > (session.lastSavedAt ?? session.createdAt) ||
    Object.values(session.annotations).some(list => list.length > 0) ||
    !!session.userBookmarks?.length || !!Object.keys(session.formValues ?? {}).length;
}

/** Never apply a cached deletion list or annotations to a different PDF. */
export async function resolveNativeOpen(
  disk: Uint8Array | null,
  session?: DocumentSession,
  diskRevision?: string,
) {
  const cached = session?.fileData;
  if (!disk) {
    if (!session || !cached?.length) throw new Error('PDF unavailable');
    return { bytes: cached, resume: session, revision: await originalRevision(session), recovery: undefined };
  }
  const revision = diskRevision ?? await pdfRevision(disk);
  if (!session || revision === await originalRevision(session)) {
    // Structural edits (for example deleting a page) may exist only in the draft.
    const dirty = session && session.lastModifiedAt > (session.lastSavedAt ?? session.createdAt);
    const bytes = dirty && cached?.length ? cached : disk;
    return { bytes, resume: session, revision, recovery: undefined };
  }
  // Old large-file sessions may contain only an overlay. Keep it separate
  // from the live path even when the previous base PDF is unavailable.
  const recovery = needsRecovery(session) ? {
    ...session, nativeFilePath: undefined, diskRevision: undefined,
    fileData: cached?.length ? cached : disk,
    fromLibrary: true,
  } : undefined;
  return { bytes: disk, resume: undefined, revision, recovery };
}

/** A clean cache can be incomplete. Only an unsaved draft can contain
 * intentional deletions that are not yet reflected in the backing PDF. */
export function reconcileAnnotations(
  cached: DocumentSession['annotations'],
  native: Array<{ pageIndex: number; annotation: Annotation }>,
  pendingBaseline?: readonly string[],
) {
  const annotations: DocumentSession['annotations'] = {};
  const seen = new Map<number, Set<string>>();
  const baseline = new Set(pendingBaseline);
  for (const [page, list] of Object.entries(cached)) {
    const index = Number(page);
    annotations[index] = list.slice();
    seen.set(index, new Set(list.map(item => item.id)));
    for (const item of list) baseline.add(item.id);
  }
  const previouslyLoaded = new Set(pendingBaseline);
  for (const { pageIndex, annotation } of native) {
    const ids = seen.get(pageIndex) ?? new Set<string>();
    if (ids.has(annotation.id) || previouslyLoaded.has(annotation.id)) continue;
    ids.add(annotation.id);
    seen.set(pageIndex, ids);
    baseline.add(annotation.id);
    (annotations[pageIndex] ??= []).push(annotation);
  }
  return { annotations, importedAnnotationIds: [...baseline] };
}
