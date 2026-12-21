// Electron supplies the middle of a PDF over a fetch body and verifies its
// tail separately. Tauri supplies the whole file over ordered binary messages.
export async function consumePdfStream(
  source: ReadableStream<Uint8Array>, bytes: Uint8Array, offset: number,
  onProgress?: (loaded: number, total: number) => void, profile = false
) {
  const reader = source.getReader();
  let copyMs = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { offset, copyMs };
      if (!value.byteLength || value.byteLength > bytes.length - offset) {
        throw new Error('Invalid PDF stream length');
      }
      const start = profile ? performance.now() : 0;
      bytes.set(value, offset);
      if (profile) copyMs += performance.now() - start;
      offset += value.byteLength;
      onProgress?.(offset, bytes.length);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function tauriPdfStream(
  { Channel, invoke }: typeof import('@tauri-apps/api/core'),
  rid: number, size: number, chunkSize: number, streamWindow: number
) {
  let offset = 0;
  let cancelPull: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const end = Math.min(size, offset + chunkSize * streamWindow);
      const chunks = new Channel<ArrayBuffer>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The invoke response and the last channel callback can arrive in
        // either order. Require both before granting another window.
        await new Promise<void>((resolve, reject) => {
          let acknowledged = false;
          cancelPull = () => {
            chunks.onmessage = () => {};
            reject(new Error('PDF stream cancelled'));
          };
          timer = setTimeout(() => reject(new Error('PDF stream timed out')), 30000);
          chunks.onmessage = data => {
            if (!(data instanceof ArrayBuffer) || offset >= end ||
              data.byteLength !== Math.min(chunkSize, end - offset)) {
              reject(new Error('Invalid PDF stream chunk'));
              return;
            }
            controller.enqueue(new Uint8Array(data));
            offset += data.byteLength;
            if (acknowledged && offset === end) resolve();
          };
          invoke('native_stream_pdf', { rid, offset, chunks }).then(() => {
            acknowledged = true;
            if (offset === end) resolve();
          }, reject);
        });
        if (offset === size) controller.close();
      } finally {
        clearTimeout(timer);
        cancelPull = undefined;
        chunks.onmessage = () => {};
      }
    },
    cancel() { cancelPull?.(); }
  }, { highWaterMark: 0 });
}
