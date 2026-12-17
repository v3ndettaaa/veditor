import * as pdfjs from 'pdfjs-dist';
import rendererUrl from 'pdfjs-dist/build/pdf.renderer.min.mjs?url';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { pdfResourceOptions } from '../core/pdf-assets';
import { getElectronBridge } from '../core/platform';
import { nativeReadFile } from './native-fs';

export const MAX_THUMBNAIL_BYTES = 20 * 1024 * 1024;
const BLOCK = 256 * 1024;

// A shelf has a single serial queue. Reuse the parser and rasterizer across
// adjacent cards, then release both when the shelf is idle.
let parser: pdfjs.PDFWorker | undefined;
let renderer: Worker | undefined;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;

function openPreview(source: { data: Uint8Array } | { range: pdfjs.PDFDataRangeTransport; rangeChunkSize: number }) {
  const options = pdfjs.GlobalWorkerOptions;
  options.workerSrc ||= workerUrl;
  parser ??= new pdfjs.PDFWorker();
  const previous = options.rendererPorts;
  try {
    if (previous && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
      try {
        renderer ??= new Worker(rendererUrl, { type: 'module' });
        options.rendererPorts = [renderer];
      } catch { /* PDF.js can fall back to its canvas renderer. */ }
    }
    return pdfjs.getDocument({
      ...source, ...pdfResourceOptions(), worker: parser, useSystemFonts: true,
      disableAutoFetch: true, disableStream: true,
      canvasMaxAreaInBytes: 32 * 1024 * 1024, verbosity: 0
    });
  } finally {
    // getDocument claims the renderer synchronously. Never share it with the editor.
    if (previous) options.rendererPorts = previous;
  }
}

async function previewSource(path: string, signal: AbortSignal, fail: () => void) {
  const read = getElectronBridge()?.readPreviewRange;
  if (!read) {
    const data = await nativeReadFile(path, MAX_THUMBNAIL_BYTES);
    return data?.length && data.length <= MAX_THUMBNAIL_BYTES ? { data } : null;
  }
  const first = await read(path, 0, BLOCK);
  if (first.size === first.bytes.length) return { data: first.bytes };
  let requested = first.bytes.length;
  class CoverRanges extends pdfjs.PDFDataRangeTransport {
    // PDF.js can request all top-level page dictionaries at once for a flat
    // page tree. Keep both the IPC concurrency and the total byte count bounded.
    private lanes = Array.from({ length: 4 }, () => Promise.resolve());
    private next = 0;
    override requestDataRange(begin: number, end: number) {
      const lane = this.next++ % this.lanes.length;
      this.lanes[lane] = this.lanes[lane].then(async () => {
        if (signal.aborted) return;
        requested += end - begin;
        if (requested > MAX_THUMBNAIL_BYTES) throw new Error('Cover read budget exhausted');
        const combined = end - begin > BLOCK ? new Uint8Array(end - begin) : null;
        for (let pos = begin; pos < end; pos += BLOCK) {
          signal.throwIfAborted();
          const length = Math.min(BLOCK, end - pos);
          const part = await read!(path, pos, length, first.mtimeMs);
          signal.throwIfAborted();
          if (part.size !== first.size || part.bytes.length !== length) throw new Error('Preview changed');
          if (combined) combined.set(part.bytes, pos - begin);
          else this.onDataRange(begin, part.bytes);
        }
        if (combined) this.onDataRange(begin, combined);
      }).catch(fail);
    }
  }
  return {
    range: new CoverRanges(first.size, first.bytes),
    rangeChunkSize: first.size > MAX_THUMBNAIL_BYTES ? 16 * 1024 : BLOCK
  };
}

async function encode(canvas: HTMLCanvasElement): Promise<string> {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  if (!blob) return '';
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function releaseWorkers() {
  parser?.destroy();
  parser = undefined;
  renderer?.terminate();
  renderer = undefined;
}

export async function renderLibraryPreview(path: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return '';
  clearTimeout(releaseTimer);
  let task: pdfjs.PDFDocumentLoadingTask | undefined;
  let render: pdfjs.RenderTask | undefined;
  const local = new AbortController();
  let notifyCancel!: () => void;
  const canceled = new Promise<string>(resolve => { notifyCancel = () => resolve(''); });
  const cancel = () => {
    if (local.signal.aborted) return;
    local.abort();
    render?.cancel();
    // A missing range cannot complete the loading promise. Terminate the
    // dedicated workers and let the next visible card start independently.
    if (task) {
      void task.destroy().catch(() => {});
      releaseWorkers();
    }
    notifyCancel();
  };
  const canvas = document.createElement('canvas');
  signal.addEventListener('abort', cancel, { once: true });
  const run = async () => {
    const source = await previewSource(path, local.signal, cancel);
    if (!source || local.signal.aborted) return '';
    task = openPreview(source);
    const doc = await task.promise;
    const page = await doc.getPage(1);
    local.signal.throwIfAborted();
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(2.5, 256 / Math.max(base.width, base.height, 1)) });
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    render = page.render({ canvas, viewport, background: '#fff' });
    await render.promise;
    render = undefined;
    return local.signal.aborted ? '' : await encode(canvas);
  };
  const timeout = setTimeout(cancel, 12000);
  try {
    return await Promise.race([run(), canceled]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    if (!local.signal.aborted) {
      local.abort();
      await task?.destroy().catch(() => {});
    }
    canvas.width = canvas.height = 0;
    releaseTimer = setTimeout(releaseWorkers, 3000);
  }
}
