import { createHash } from 'node:crypto';
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { store } from '../src/core/store';
import { AddAnnotationCommand, history } from '../src/core/history';
import type { Annotation, DocumentSession, HighlighterAnnotation, PenAnnotation } from '../src/core/types';
import { autoRecover } from '../src/io/autorecover';
import {
  captureSavedSnapshot,
  discardDocumentChanges,
  flushPendingSessionSave,
  forgetFileHandle,
  rememberFileHandle,
  saveActiveDocument,
} from '../src/io/save';
import { parseVEditorStateFromCatalog } from '../src/io/pdf-export-shared';
import {
  PdfConflict,
  WORKER_HASH_THRESHOLD_BYTES,
  pdfRevision,
  pdfRevisionFromBlob,
  pdfRevisionParts,
  resolveNativeOpen,
  reconcileAnnotations,
  verifyBlobMatchesParts,
  verifyOriginalBlob,
} from '../src/io/pdf-revision';
import {
  findExistingDocByPath, getDocumentSession, getDocumentSessionMetadata, getRecentDocuments, saveDocumentSession,
} from '../src/io/storage';
import { syncLibraryFolder, setStoredLibraryFolderPath } from '../src/io/library-sync';

const path = '/books/notes.pdf';
function dot(id: string): PenAnnotation {
  return {
    id, pageIndex: 0, type: 'pen', layerId: 'default', points: [{ x: 10, y: 10, pressure: 0.5 }],
    box: { x: 10, y: 10, width: 1, height: 1 }, color: '#000000', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1,
  };
}

async function makeSession(id: string): Promise<DocumentSession> {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  const fileData = await pdf.save();
  return {
    id, name: 'notes.pdf', pageCount: 1, pages: [], bookmarks: [], annotations: { 0: [dot('a')] },
    layers: {}, activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2,
    nativeFilePath: path, fromLibrary: true, fileData, diskRevision: await pdfRevision(fileData),
  };
}

function desktop(bridge: object) {
  const memory = new Map<string, string>();
  vi.stubGlobal('document', { getElementById: () => null });
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
    },
    __VEDITOR_ELECTRON__: { isElectron: true, platform: 'linux', ...bridge },
  });
}

afterEach(() => {
  store.closeAllDocumentTabs();
  vi.unstubAllGlobals();
});

it('does not mix an old overlay or deletion list into a changed disk file', async () => {
  const cached = await makeSession('stale');
  cached.importedAnnotationIds = ['deleted'];
  const disk = cached.fileData!.slice();
  disk[7] ^= 1;
  const opened = await resolveNativeOpen(disk, cached);
  expect(opened.bytes).toBe(disk);
  expect(opened.resume).toBeUndefined();
  expect(opened.recovery?.nativeFilePath).toBeUndefined();
  expect(opened.recovery?.fileData).toEqual(cached.fileData);
  expect(opened.recovery?.annotations).toEqual(cached.annotations);
  expect((await resolveNativeOpen(cached.fileData!, cached)).resume).toBe(cached);
});

it('refuses a stale manual save without clearing dirty state', async () => {
  const doc = await makeSession('manual');
  const external = doc.fileData!.slice();
  external[7] ^= 1;
  const writeFile = vi.fn();
  desktop({ readFile: async () => external, writeFile });
  store.setActiveDocument(doc);
  expect(await saveActiveDocument()).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  expect(doc.lastSavedAt).toBe(1);
  expect(doc.annotations[0]).toHaveLength(1);
});

it('retains the same path identity across scans and detaches other annotated sessions', async () => {
  const first = await makeSession('a-duplicate');
  const winner = await makeSession('z-winner');
  winner.annotations[0].push(dot('b'));
  const entry = { id: path, name: 'notes.pdf', path, isDirectory: false };
  desktop({
    setLibraryPath: async () => ({ ok: true }),
    buildFileTree: async () => ({
      id: '/books', name: 'books', path: '/books', isDirectory: true,
      children: [entry, { ...entry, path: '/books/./notes.pdf' }],
    }),
  });
  await saveDocumentSession(first, { includeBytes: true, rethrowOnError: true });
  await saveDocumentSession(winner, { includeBytes: true, rethrowOnError: true });
  await setStoredLibraryFolderPath('/books');
  try {
    await Promise.all([syncLibraryFolder(), syncLibraryFolder()]);
    await syncLibraryFolder();
    const records = (await getRecentDocuments()).filter(d => d.filePath === path);
    expect(records.map(d => d.id)).toEqual([winner.id]);
    expect((await findExistingDocByPath(path)).session?.id).toBe(winner.id);
    const recovery = await getDocumentSession(first.id);
    expect(recovery?.nativeFilePath).toBeUndefined();
    expect(recovery?.annotations[0]).toHaveLength(1);
  } finally {
    await setStoredLibraryFolderPath(null);
  }
});

it('round-trips 500 dots and an external comment through ten save and reopen cycles', async () => {
  let doc = await makeSession('repeat');
  doc.nativeFilePath = '/other/repeat.pdf';
  const base = await PDFDocument.load(doc.fileData!);
  const { PDFName, PDFString, PDFDict } = await import('pdf-lib');
  const comment = base.context.obj({
    Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 40, 40], Contents: PDFString.of('external'),
  });
  base.getPage(0).node.set(PDFName.of('Annots'), base.context.obj([base.context.register(comment)]));
  let disk = await base.save();
  doc.fileData = disk;
  doc.diskRevision = await pdfRevision(disk);
  desktop({
    readFile: async () => disk,
    writeFile: async (_: string, bytes: Uint8Array) => { disk = bytes.slice(); return true; },
  });
  doc.annotations[0] = [];
  for (let cycle = 0; cycle < 10; cycle++) {
    for (let n = 0; n < 50; n++) {
      const pen = dot(`dot-${cycle}-${n}`);
      pen.points[0].x += n * 6;
      pen.points[0].y += cycle * 10;
      doc.annotations[0].push(pen);
    }
    doc.lastModifiedAt++;
    store.setActiveDocument(doc);
    expect(await saveActiveDocument()).toBe(true);
    await flushPendingSessionSave();
    const parsed = await PDFDocument.load(disk);
    const annots = parsed.getPage(0).node.Annots()!;
    expect(annots.size()).toBe((cycle + 1) * 50 + 1);
    expect(annots.lookup(0, PDFDict).toString()).toBe(comment.toString());
    const cached = await getDocumentSession(doc.id);
    const opened = await resolveNativeOpen(disk, cached);
    expect(opened.recovery).toBeUndefined();
    expect(opened.resume?.annotations[0]).toHaveLength(annots.size() - 1);
    doc = { ...opened.resume!, fileData: opened.bytes };
  }
}, 30000);

it('restores a 90% incomplete clean cache and respects deletions in a dirty draft', () => {
  const native = Array.from({ length: 100 }, (_, i) => ({ pageIndex: 0, annotation: dot(String(i)) }));
  const partial = { 0: native.slice(0, 10).map(item => item.annotation) };
  const clean = reconcileAnnotations(partial, native);
  expect(clean.annotations[0]).toHaveLength(100);
  expect(partial[0]).toHaveLength(10);
  const draft = reconcileAnnotations(partial, native, clean.importedAnnotationIds);
  expect(draft.annotations[0]).toHaveLength(10);
  expect(draft.importedAnnotationIds).toHaveLength(100);
});

it('deduplicates repeated manual saves without a second file transfer', async () => {
  const doc = await makeSession('overlap');
  const readFile = vi.fn();
  const writeFile = vi.fn(async () => true);
  desktop({ verifiesPdfRevision: true, readFile, writeFile });
  store.setActiveDocument(doc);
  expect(await Promise.all([saveActiveDocument(), saveActiveDocument()])).toEqual([true, true]);
  expect(writeFile).toHaveBeenCalledOnce();
  expect(writeFile.mock.calls[0]).toHaveLength(3);
  expect(readFile).not.toHaveBeenCalled();
  expect(doc.lastSavedAt).toBe(doc.lastModifiedAt);
});

it('moves tabs without changing the active document or dropping edits', async () => {
  const first = await makeSession('first');
  const second = await makeSession('second');
  store.setActiveDocument(first);
  store.setActiveDocument(second);
  store.moveDocumentTab('first', 'second');
  store.moveDocumentTab('missing', 'first');
  expect(store.documentTabs.map(tab => tab.id)).toEqual(['second', 'first']);
  expect(store.activeDocument).toBe(second);
  expect(store.openDocuments.get('first')).toBe(first);
});

it('picks the path before reading and reuses the streamed revision for conflict detection', async () => {
  const { nativePickPdfPath, readNativePdf } = await import('../src/io/native-fs');
  const session = await makeSession('streamed');
  const disk = session.fileData!.slice();
  disk[7] ^= 1;
  const revision = await pdfRevision(disk);
  const readPdfChunk = vi.fn(async (_path: string, id?: string) => id
    ? { size: disk.length, chunk: disk.subarray(4), revision }
    : { size: disk.length, chunk: disk.subarray(0, 4), id: 'second' });
  desktop({ openPdfDialog: async () => ({ path }), readPdfChunk });
  expect(await nativePickPdfPath()).toBe(path);
  expect(readPdfChunk).not.toHaveBeenCalled();
  const progress = vi.fn();
  const file = await readNativePdf(path, progress);
  expect(file.bytes).toEqual(disk);
  expect(progress.mock.calls).toEqual([[4, disk.length], [disk.length, disk.length]]);
  const digest = vi.spyOn(crypto.subtle, 'digest');
  try {
    const result = await resolveNativeOpen(file.bytes, session, file.revision);
    expect(result.recovery?.annotations).toEqual(session.annotations);
    expect(result.resume).toBeUndefined();
    expect(digest).not.toHaveBeenCalled();
  } finally {
    digest.mockRestore();
  }
});

it('looks up only matching shelf sessions and still ranks duplicate paths by annotations', async () => {
  const first = await makeSession('lookup-first');
  first.nativeFilePath = '/lookup/./notes.pdf';
  const second = await makeSession('lookup-second');
  second.nativeFilePath = '/lookup/notes.pdf';
  second.annotations[0].push(dot('b'));
  await saveDocumentSession(first, { includeBytes: true, rethrowOnError: true });
  const cursor = vi.spyOn(IDBObjectStore.prototype, 'openCursor');
  try {
    expect((await findExistingDocByPath(second.nativeFilePath)).session?.id).toBe(first.id);
    await saveDocumentSession(second, { includeBytes: true, rethrowOnError: true });
    const result = await findExistingDocByPath(first.nativeFilePath);
    expect(result.recent?.id).toBe(second.id);
    expect(result.session?.fileData).toEqual(second.fileData);
    expect(cursor).not.toHaveBeenCalled();
  } finally {
    cursor.mockRestore();
  }
});

it('assembles streamed bytes between the initial and verified final IPC chunks', async () => {
  const { readNativePdf } = await import('../src/io/native-fs');
  const readPdfChunk = vi.fn(async (_path: string, id?: string) => id
    ? { size: 7, chunk: Uint8Array.of(6, 7), revision: 'complete' }
    : { size: 7, chunk: Uint8Array.of(1), id: 'opaque', stream: true });
  const closePdfRead = vi.fn(async () => {});
  desktop({ readPdfChunk, closePdfRead });
  Object.assign(window, { location: { protocol: 'app:' } });
  const fetchStream = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(2, 3, 4));
      controller.enqueue(Uint8Array.of(5));
      controller.close();
    }
  })));
  vi.stubGlobal('fetch', fetchStream);
  const progress = vi.fn();
  const result = await readNativePdf(path, progress);
  expect(result).toEqual({ bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7), revision: 'complete' });
  expect(fetchStream).toHaveBeenCalledWith('/_pdf/stream', expect.objectContaining({
    headers: { 'X-Veditor-Read': 'opaque' }
  }));
  expect(progress.mock.calls).toEqual([[1, 7], [4, 7], [5, 7], [7, 7]]);
  expect(readPdfChunk).toHaveBeenCalledTimes(2);
  expect(closePdfRead).not.toHaveBeenCalled();

  fetchStream.mockRejectedValueOnce(new Error('Interrupted'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await readNativePdf(path)).toEqual({ bytes: null });
    expect(closePdfRead).toHaveBeenCalledWith('opaque');
    fetchStream.mockResolvedValueOnce(new Response(Uint8Array.of(2)));
    expect(await readNativePdf(path)).toEqual({ bytes: null });
  } finally {
    warn.mockRestore();
  }
});

it('getDocumentSessionMetadata returns session metadata without restoring pdfBlob bytes', async () => {
  const doc = await makeSession('meta-only');
  doc.fileData = new Uint8Array(65 * 1024 * 1024);
  const blobArrayBufferSpy = vi.spyOn(Blob.prototype, 'arrayBuffer');
  try {
    await saveDocumentSession(doc, { includeBytes: true, rethrowOnError: true });
    blobArrayBufferSpy.mockClear();
    const meta = await getDocumentSessionMetadata(doc.id);
    expect(meta?.id).toBe(doc.id);
    expect(meta?.nativeFilePath).toBe(path);
    expect(meta?.name).toBe('notes.pdf');
    expect(meta?.fileData).toBeUndefined();
    expect((meta as { pdfBlob?: Blob } | undefined)?.pdfBlob).toBeUndefined();
    expect(blobArrayBufferSpy).not.toHaveBeenCalled();
  } finally {
    blobArrayBufferSpy.mockRestore();
  }
});

it('hashes bytes, parts, and blobs identically to SHA-256 and detects blob conflicts', async () => {
  const partA = Uint8Array.from({ length: 1024 }, (_, i) => (i * 17) & 0xff);
  const partB = Uint8Array.from({ length: 513 }, (_, i) => (i * 31 + 7) & 0xff);
  const combined = new Uint8Array(partA.length + partB.length);
  combined.set(partA, 0);
  combined.set(partB, partA.length);
  const expectedHex = createHash('sha256').update(combined).digest('hex');

  expect(await pdfRevision(combined)).toBe(expectedHex);
  expect(await pdfRevisionParts([partA, partB])).toBe(expectedHex);
  expect(await pdfRevisionFromBlob(new Blob([partA, partB]))).toBe(expectedHex);

  const session: DocumentSession = {
    ...(await makeSession('blob-check')),
    fileData: partA,
    incrementalDeltas: [partB],
    diskRevision: undefined,
  };
  await expect(verifyOriginalBlob(session, new Blob([combined]))).resolves.toBeUndefined();
  await expect(
    verifyOriginalBlob(session, new Blob([combined]), Promise.resolve(expectedHex))
  ).resolves.toBeUndefined();

  const tampered = combined.slice();
  tampered[12] ^= 1;
  await expect(verifyOriginalBlob(session, new Blob([tampered]))).rejects.toBeInstanceOf(PdfConflict);
  await expect(verifyOriginalBlob(session, new Blob([]))).rejects.toBeInstanceOf(PdfConflict);
  await expect(verifyOriginalBlob(session, null)).rejects.toBeInstanceOf(PdfConflict);
});

it('dispatches large revision hashes to Worker and falls back to WebCrypto on worker error', async () => {
  // Exceed HASH_CHUNK_BYTES (4 MiB) so multiple chunk transfers exercise offset advancement.
  const big = new Uint8Array(Math.max(WORKER_HASH_THRESHOLD_BYTES, 4 * 1024 * 1024) + 128);
  for (let i = 0; i < big.length; i += 4096) big[i] = (i >> 12) & 0xff;
  const expectedHex = createHash('sha256').update(big).digest('hex');

  let workerCalls = 0;
  let shouldFail = false;
  let terminated = 0;

  class MockHashWorker {
    onmessage: ((ev: { data: any }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    private buf: Uint8Array | null = null;

    constructor() {
      workerCalls++;
    }

    postMessage(msg: any, transfer?: Transferable[]) {
      if (shouldFail) {
        queueMicrotask(() => this.onerror?.({ message: 'worker crashed' }));
        return;
      }
      if (msg.type === 'hash-blob') {
        void msg.blob.arrayBuffer().then((ab: ArrayBuffer) => {
          const hash = createHash('sha256').update(new Uint8Array(ab)).digest('hex');
          this.onmessage?.({ data: { type: 'done', hash } });
        });
      } else if (msg.type === 'init') {
        this.buf = new Uint8Array(msg.totalBytes);
      } else if (msg.type === 'chunk') {
        this.buf?.set(msg.chunk, msg.offset);
        // Simulate real browser Transferable detachment so post-transfer byteLength becomes 0.
        if (transfer?.length && msg.chunk?.buffer instanceof ArrayBuffer) {
          structuredClone(msg.chunk.buffer, { transfer: [msg.chunk.buffer] });
        }
      } else if (msg.type === 'finalize') {
        const hash = createHash('sha256').update(this.buf!).digest('hex');
        this.buf = null;
        this.onmessage?.({ data: { type: 'done', hash } });
      }
    }

    terminate() {
      terminated++;
    }
  }

  vi.stubGlobal('Worker', MockHashWorker);
  expect(await pdfRevision(big)).toBe(expectedHex);
  expect(await pdfRevisionFromBlob(new Blob([big]))).toBe(expectedHex);
  expect(workerCalls).toBe(2);
  expect(terminated).toBe(2);

  shouldFail = true;
  expect(await pdfRevision(big)).toBe(expectedHex);
  expect(await pdfRevisionFromBlob(new Blob([big]))).toBe(expectedHex);
  expect(workerCalls).toBe(4);
  expect(terminated).toBe(4);
});

it('aborts browser handle write and preserves dirty state when the backing file changed externally', async () => {
  const doc = await makeSession('browser-conflict');
  doc.nativeFilePath = undefined;
  doc.diskRevision = undefined;
  const external = doc.fileData!.slice();
  external[7] ^= 1;

  const writable = {
    write: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  const handle = {
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    createWritable: vi.fn(async () => writable),
    getFile: vi.fn(async () => new Blob([external], { type: 'application/pdf' })),
  };

  vi.stubGlobal('document', { getElementById: () => null });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });

  rememberFileHandle(doc.id, handle);
  store.setActiveDocument(doc);
  try {
    expect(await saveActiveDocument()).toBe(false);
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.close).not.toHaveBeenCalled();
    expect(doc.lastSavedAt).toBe(1);
    expect(doc.annotations[0]).toHaveLength(1);
  } finally {
    forgetFileHandle(doc.id);
  }
});

async function makeHeavyBrowserPdf(id: string): Promise<{ doc: DocumentSession; baseBytes: Uint8Array }> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  // ~10.5 MiB uncompressed grayscale image XObject so fileData crosses HEAVY_INCREMENTAL_BYTES (10 MiB).
  const pixels = new Uint8Array(10_500_000);
  for (let i = 0; i < pixels.length; i += 4096) pixels[i] = (i >> 12) & 0xff;
  const image = pdf.context.stream(pixels, {
    Type: 'XObject', Subtype: 'Image', Width: 3000, Height: 3500,
    ColorSpace: 'DeviceGray', BitsPerComponent: 8,
  });
  page.node.setXObject(PDFName.of('Scan'), pdf.context.register(image));
  page.node.addContentStream(pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Scan Do Q')));
  const baseBytes = await pdf.save();
  const doc: DocumentSession = {
    id,
    name: 'heavy-browser.pdf',
    pageCount: 1,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 100,
    lastSavedAt: 100,
    lastModifiedAt: 100,
    fileData: baseBytes,
  };
  return { doc, baseBytes };
}

function createMemoryFileHandle(initial: Uint8Array) {
  let committed = initial.slice();
  const writables: Array<{ write: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> }> = [];

  const handle = {
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    getFile: vi.fn(async () => new Blob([committed], { type: 'application/pdf' })),
    createWritable: vi.fn(async () => {
      const staged: Uint8Array[] = [];
      let aborted = false;
      const w = {
        write: vi.fn(async (chunk: Uint8Array | Blob) => {
          if (chunk instanceof Blob) staged.push(new Uint8Array(await chunk.arrayBuffer()));
          else staged.push(chunk.slice());
        }),
        close: vi.fn(async () => {
          if (aborted) return;
          const total = staged.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of staged) {
            merged.set(c, off);
            off += c.byteLength;
          }
          committed = merged;
        }),
        abort: vi.fn(async () => {
          aborted = true;
          staged.length = 0;
        }),
      };
      writables.push(w);
      return w;
    }),
  };

  return {
    handle,
    writables,
    readCommitted: () => committed,
    corruptCommitted: (byteIndex = 7) => {
      committed = committed.slice();
      committed[byteIndex] ^= 1;
    },
  };
}

function stubBrowserGlobals() {
  vi.stubGlobal('document', { getElementById: () => null });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
}

it('streams multi-part byte-for-byte verification across 8 MiB boundaries and detects any corruption', async () => {
  const partA = new Uint8Array(8 * 1024 * 1024 + 137);
  const partB = new Uint8Array(513);
  for (let i = 0; i < partA.length; i += 4096) partA[i] = (i * 19 + 3) & 0xff;
  for (let i = 0; i < partB.length; i++) partB[i] = (i * 31 + 7) & 0xff;
  const full = new Uint8Array(partA.length + partB.length);
  full.set(partA, 0);
  full.set(partB, partA.length);

  let workerCalls = 0;
  let shouldFail = false;
  let terminated = 0;
  let maxChunkLen = 0;

  class MockCompareWorker {
    onmessage: ((ev: { data: any }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    private blob: Blob | null = null;

    constructor() {
      workerCalls++;
    }

    postMessage(msg: any, transfer?: Transferable[]) {
      if (shouldFail) {
        queueMicrotask(() => this.onerror?.({ message: 'compare worker crashed' }));
        return;
      }
      if (msg.type === 'compare-init') {
        if (msg.blob.size !== msg.expectedTotalBytes) {
          this.blob = null;
          queueMicrotask(() => this.onmessage?.({ data: { type: 'compare-done', match: false } }));
        } else {
          this.blob = msg.blob;
          queueMicrotask(() => this.onmessage?.({ data: { type: 'compare-ready' } }));
        }
      } else if (msg.type === 'compare-chunk') {
        const len = msg.chunk.byteLength;
        maxChunkLen = Math.max(maxChunkLen, len);
        const chunkCopy = msg.chunk.slice();
        if (transfer?.length && msg.chunk?.buffer instanceof ArrayBuffer) {
          structuredClone(msg.chunk.buffer, { transfer: [msg.chunk.buffer] });
        }
        void this.blob!.slice(msg.offset, msg.offset + len).arrayBuffer().then((ab) => {
          const match = Buffer.from(ab).equals(chunkCopy);
          this.onmessage?.({ data: { type: 'compare-ack', match } });
        });
      }
    }

    terminate() {
      terminated++;
    }
  }

  vi.stubGlobal('Worker', MockCompareWorker);
  await expect(verifyBlobMatchesParts(new Blob([partA, partB]), [partA, partB])).resolves.toBeUndefined();
  expect(workerCalls).toBe(1);
  expect(terminated).toBe(1);
  expect(maxChunkLen).toBeLessThanOrEqual(8 * 1024 * 1024);

  // Detect 1-bit flips at byte 0, part boundary, and final byte
  for (const idx of [0, partA.length, full.length - 1]) {
    const bad = full.slice();
    bad[idx] ^= 1;
    await expect(verifyBlobMatchesParts(new Blob([bad]), [partA, partB])).rejects.toBeInstanceOf(PdfConflict);
  }
  await expect(verifyBlobMatchesParts(new Blob([partA]), [partA, partB])).rejects.toBeInstanceOf(PdfConflict);
  await expect(verifyBlobMatchesParts(new Blob([]), [partA, partB])).rejects.toBeInstanceOf(PdfConflict);
  await expect(verifyBlobMatchesParts(null, [partA, partB])).rejects.toBeInstanceOf(PdfConflict);

  // Graceful in-process streaming fallback when Worker fails
  shouldFail = true;
  await expect(verifyBlobMatchesParts(new Blob([partA, partB]), [partA, partB])).resolves.toBeUndefined();
  const badFallback = full.slice();
  badFallback[partA.length - 1] ^= 1;
  await expect(verifyBlobMatchesParts(new Blob([badFallback]), [partA, partB])).rejects.toBeInstanceOf(PdfConflict);
});

it('stacks incremental deltas across 10 consecutive heavy browser saves, Undo/Redo, reopen, and skips full-PDF SHA-256', async () => {
  stubBrowserGlobals();
  const { doc, baseBytes } = await makeHeavyBrowserPdf('heavy-consec-10');
  const fsMock = createMemoryFileHandle(baseBytes);
  const deleteSpy = vi.spyOn(autoRecover, 'deleteSnapshot').mockResolvedValue(undefined);
  const digestSpy = vi.spyOn(crypto.subtle, 'digest');

  rememberFileHandle(doc.id, fsMock.handle);
  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);

  const penA = dot('pen-a');
  const hiB: HighlighterAnnotation = {
    id: 'hi-b', pageIndex: 0, type: 'highlighter', layerId: 'default',
    points: [{ x: 20, y: 30, pressure: 0.5 }, { x: 80, y: 30, pressure: 0.5 }],
    box: { x: 20, y: 24, width: 60, height: 12 }, color: '#fde047', strokeWidth: 12,
    opacity: 0.4, blendMode: 'multiply', createdAt: 2, updatedAt: 2,
  };
  const textC: Annotation = {
    id: 'txt-c', pageIndex: 0, type: 'text', layerId: 'default',
    box: { x: 40, y: 60, width: 120, height: 24 }, text: 'Hello veditor',
    fontSize: 14, fontFamily: 'sans-serif', color: '#111827',
    textAlign: 'left', opacity: 1,
    createdAt: 3, updatedAt: 3,
  };

  try {
    digestSpy.mockClear();
    let prevSize = fsMock.readCommitted().byteLength;

    // Save #1: pen A
    history.execute(new AddAnnotationCommand(0, penA));
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.fileData).toBe(baseBytes);
    expect(doc.incrementalDeltas).toHaveLength(1);
    expect(doc.diskRevision).toBeUndefined();
    expect(deleteSpy).toHaveBeenCalledWith(doc.id);
    expect(fsMock.readCommitted().byteLength).toBeGreaterThan(prevSize);
    prevSize = fsMock.readCommitted().byteLength;

    // Save #2: highlighter B + text C
    history.execute(new AddAnnotationCommand(0, hiB));
    history.execute(new AddAnnotationCommand(0, textC));
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.fileData).toBe(baseBytes);
    expect(doc.incrementalDeltas).toHaveLength(2);
    expect(fsMock.readCommitted().byteLength).toBeGreaterThan(prevSize);
    prevSize = fsMock.readCommitted().byteLength;

    // Save #3: Undo text C
    history.undo();
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-a', 'hi-b']);
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.incrementalDeltas).toHaveLength(3);
    prevSize = fsMock.readCommitted().byteLength;

    // Save #4: Redo text C
    history.redo();
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-a', 'hi-b', 'txt-c']);
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.incrementalDeltas).toHaveLength(4);
    prevSize = fsMock.readCommitted().byteLength;

    // Saves #5..#10: six more distinct pen strokes
    for (let s = 5; s <= 10; s++) {
      history.execute(new AddAnnotationCommand(0, dot(`pen-${s}`)));
      expect(await saveActiveDocument()).toBe(true);
      expect(doc.fileData).toBe(baseBytes);
      expect(doc.incrementalDeltas).toHaveLength(s);
      expect(doc.diskRevision).toBeUndefined();
      expect(fsMock.readCommitted().byteLength).toBeGreaterThan(prevSize);
      prevSize = fsMock.readCommitted().byteLength;
    }

    // Never invoked full-buffer SHA-256 on the 10.5 MiB PDF during all 10 saves.
    const heavyDigests = digestSpy.mock.calls.filter(([, data]) => (data as ArrayBufferView)?.byteLength > 1_000_000);
    expect(heavyDigests).toHaveLength(0);

    // Reopen committed 10-revision PDF and verify validity & annotations
    const finalBytes = fsMock.readCommitted();
    const reopened = await PDFDocument.load(finalBytes, { ignoreEncryption: true });
    expect(reopened.getPageCount()).toBe(1);
    const parsedState = parseVEditorStateFromCatalog(reopened.catalog, reopened.context);
    const annots = reopened.getPages()[0].node.Annots();
    expect(annots?.size() ?? 0).toBeGreaterThanOrEqual(9);
    expect(parsedState.compositeAnnotations).toBeDefined();

    await flushPendingSessionSave();
  } finally {
    digestSpy.mockRestore();
    deleteSpy.mockRestore();
    forgetFileHandle(doc.id);
  }
});

it('reverts annotations, incrementalDeltas, and revision on discardDocumentChanges for heavy browser PDFs', async () => {
  stubBrowserGlobals();
  const { doc, baseBytes } = await makeHeavyBrowserPdf('heavy-discard');
  const fsMock = createMemoryFileHandle(baseBytes);
  const deleteSpy = vi.spyOn(autoRecover, 'deleteSnapshot').mockResolvedValue(undefined);

  rememberFileHandle(doc.id, fsMock.handle);
  store.setActiveDocument(doc);
  captureSavedSnapshot(doc);

  try {
    doc.annotations = { 0: [dot('saved-a')] };
    doc.lastModifiedAt = 200;
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.fileData).toBe(baseBytes);
    expect(doc.incrementalDeltas).toHaveLength(1);
    expect(doc.diskRevision).toBeUndefined();
    const savedDelta = doc.incrementalDeltas![0];
    deleteSpy.mockClear();

    // Unsaved edit B
    doc.annotations[0].push(dot('unsaved-b'));
    doc.lastModifiedAt = 300;
    expect(doc.lastModifiedAt).toBeGreaterThan(doc.lastSavedAt ?? 0);

    expect(await discardDocumentChanges(doc.id)).toBe(true);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['saved-a']);
    expect(doc.fileData).toBe(baseBytes);
    expect(doc.incrementalDeltas).toHaveLength(1);
    expect(doc.incrementalDeltas![0]).toBe(savedDelta);
    expect(doc.diskRevision).toBeUndefined();
    expect(doc.lastModifiedAt).toBe(doc.lastSavedAt);
    expect(deleteSpy).toHaveBeenCalledWith(doc.id);
    await flushPendingSessionSave();
  } finally {
    deleteSpy.mockRestore();
    forgetFileHandle(doc.id);
  }
});

it('detects external file conflict on subsequent incremental save for heavy browser PDFs', async () => {
  stubBrowserGlobals();
  const { doc, baseBytes } = await makeHeavyBrowserPdf('heavy-conflict');
  const fsMock = createMemoryFileHandle(baseBytes);

  rememberFileHandle(doc.id, fsMock.handle);
  store.setActiveDocument(doc);
  captureSavedSnapshot(doc);

  try {
    // Save #1 succeeds cleanly
    doc.annotations = { 0: [dot('a')] };
    doc.lastModifiedAt = 200;
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.incrementalDeltas).toHaveLength(1);
    expect(doc.diskRevision).toBeUndefined();

    // External modification to backing file before Save #2
    fsMock.corruptCommitted(7);
    const tamperedSnapshot = fsMock.readCommitted().slice();
    doc.annotations[0].push(dot('b'));
    doc.lastModifiedAt = 300;

    expect(await saveActiveDocument()).toBe(false);
    const lastWritable = fsMock.writables.at(-1)!;
    expect(lastWritable.abort).toHaveBeenCalledTimes(1);
    expect(lastWritable.close).not.toHaveBeenCalled();
    expect(Buffer.from(fsMock.readCommitted()).equals(tamperedSnapshot)).toBe(true);
    expect(doc.diskRevision).toBeUndefined();
    expect(doc.incrementalDeltas).toHaveLength(1);
    expect(doc.lastModifiedAt).toBeGreaterThan(doc.lastSavedAt ?? 0);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['a', 'b']);
    await flushPendingSessionSave();
  } finally {
    forgetFileHandle(doc.id);
  }
});
