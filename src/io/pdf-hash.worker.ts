/**
 * Dedicated, lightweight Web Worker for off-main-thread PDF revision hashing
 * and truly streaming byte-for-byte conflict verification.
 * Keeps large (e.g. 256+ MiB) Blob reads and comparisons off the UI thread.
 */

export type PdfHashWorkerRequest =
  | { type: 'hash-blob'; blob: Blob }
  | { type: 'init'; totalBytes: number }
  | { type: 'chunk'; offset: number; chunk: Uint8Array }
  | { type: 'finalize' }
  | { type: 'compare-init'; blob: Blob; expectedTotalBytes: number }
  | { type: 'compare-chunk'; offset: number; chunk: Uint8Array };

export type PdfHashWorkerResponse =
  | { type: 'done'; hash: string }
  | { type: 'compare-ready' }
  | { type: 'compare-ack'; match: boolean }
  | { type: 'compare-done'; match: boolean }
  | { type: 'error'; message: string };

let assembled: Uint8Array | null = null;
let compareBlob: Blob | null = null;

function toHex(digest: ArrayBuffer): string {
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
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

self.onmessage = async (ev: MessageEvent<PdfHashWorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'hash-blob') {
      const buf = await msg.blob.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buf);
      self.postMessage({ type: 'done', hash: toHex(digest) } satisfies PdfHashWorkerResponse);
      return;
    }

    if (msg.type === 'init') {
      assembled = new Uint8Array(msg.totalBytes);
      return;
    }

    if (msg.type === 'chunk') {
      if (!assembled) {
        throw new Error('Hash worker received chunk before init');
      }
      assembled.set(msg.chunk, msg.offset);
      return;
    }

    if (msg.type === 'finalize') {
      if (!assembled) {
        throw new Error('Hash worker received finalize before init');
      }
      const target = assembled;
      assembled = null;
      const digest = await crypto.subtle.digest('SHA-256', target as Uint8Array<ArrayBuffer>);
      self.postMessage({ type: 'done', hash: toHex(digest) } satisfies PdfHashWorkerResponse);
      return;
    }

    if (msg.type === 'compare-init') {
      if (msg.blob.size !== msg.expectedTotalBytes) {
        compareBlob = null;
        self.postMessage({ type: 'compare-done', match: false } satisfies PdfHashWorkerResponse);
        return;
      }
      compareBlob = msg.blob;
      self.postMessage({ type: 'compare-ready' } satisfies PdfHashWorkerResponse);
      return;
    }

    if (msg.type === 'compare-chunk') {
      if (!compareBlob) {
        throw new Error('Hash worker received compare-chunk before compare-init');
      }
      const diskBytes = new Uint8Array(
        await compareBlob.slice(msg.offset, msg.offset + msg.chunk.byteLength).arrayBuffer()
      );
      const match = bytesEqual(diskBytes, msg.chunk);
      if (!match) {
        compareBlob = null;
      }
      self.postMessage({ type: 'compare-ack', match } satisfies PdfHashWorkerResponse);
      return;
    }
  } catch (err: any) {
    assembled = null;
    compareBlob = null;
    self.postMessage({
      type: 'error',
      message: err?.message || String(err),
    } satisfies PdfHashWorkerResponse);
  }
};
