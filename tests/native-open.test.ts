import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readNativePdf } from '../src/io/native-fs';
import { resolveNativeOpen } from '../src/io/pdf-revision';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));

const path = 'C:\\کتاب\\درس.pdf';
const revision = 'a'.repeat(64);

beforeEach(() => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
});

afterEach(() => {
  invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses the native revision and reuses a single chunk directly', async () => {
  const pdf = new Uint8Array([1, 2, 3]);
  invoke.mockResolvedValueOnce({ rid: 7, size: 3, chunkSize: 3 })
    .mockResolvedValueOnce(pdf.buffer)
    .mockResolvedValueOnce({ revision });
  const result = await readNativePdf(path);
  expect(result.bytes?.buffer).toBe(pdf.buffer);
  expect(result.revision).toBe(revision);
  expect(invoke.mock.calls).toEqual([
    ['native_open_pdf', { path }],
    ['native_read_pdf_chunk', { rid: 7, offset: 0 }],
    ['native_close_pdf', { rid: 7, complete: true }]
  ]);
});

it('assembles sequential ranges including a short last chunk and reports progress', async () => {
  const progress = vi.fn();
  invoke.mockResolvedValueOnce({ rid: 9, size: 5, chunkSize: 2 })
    .mockResolvedValueOnce(new Uint8Array([1, 2]).buffer)
    .mockResolvedValueOnce(new Uint8Array([3, 4]).buffer)
    .mockResolvedValueOnce(new Uint8Array([5]).buffer)
    .mockResolvedValueOnce({ revision });
  const result = await readNativePdf(path, progress);
  expect(result.bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  expect(invoke.mock.calls.slice(1, 4)).toEqual([0, 2, 4].map(offset =>
    ['native_read_pdf_chunk', { rid: 9, offset }]));
  expect(progress.mock.calls).toEqual([[2, 5], [4, 5], [5, 5]]);
  expect((await resolveNativeOpen(result.bytes, undefined, result.revision)).revision).toBe(revision);
});

it.each([0, 1, 3])('rejects wrong chunk length %i and closes the reader', async length => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  invoke.mockResolvedValueOnce({ rid: 0, size: 4, chunkSize: 2 })
    .mockResolvedValueOnce(new ArrayBuffer(2))
    .mockResolvedValueOnce(new ArrayBuffer(length))
    .mockResolvedValueOnce(null);
  expect(await readNativePdf(path)).toEqual({ bytes: null });
  expect(invoke).toHaveBeenLastCalledWith('native_close_pdf', { rid: 0, complete: false });
});

it('discards assembled bytes if the native file changed during reading', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  invoke.mockResolvedValueOnce({ rid: 11, size: 1, chunkSize: 2 })
    .mockResolvedValueOnce(new ArrayBuffer(1))
    .mockRejectedValueOnce(new Error('PDF changed during read'))
    .mockRejectedValueOnce(new Error('Already closed'));
  expect(await readNativePdf(path)).toEqual({ bytes: null });
});

it('streams bounded windows and waits for both the last message and the native reply', async () => {
  const progress = vi.fn();
  const offsets: number[] = [];
  invoke.mockImplementation(async (name, args) => {
    if (name === 'native_open_pdf') return { rid: 3, size: 9, chunkSize: 2, streamWindow: 2 };
    if (name === 'native_close_pdf') {
      expect(args.complete).toBe(true);
      return { revision };
    }
    expect(name).toBe('native_stream_pdf');
    const { chunks, offset } = args;
    offsets.push(offset);
    const send = (...bytes: number[]) => chunks.onmessage(Uint8Array.from(bytes).buffer);
    if (offset === 0) {
      send(1, 2);
      setTimeout(() => send(3, 4), 5);
    } else if (offset === 4) {
      send(5, 6);
      send(7, 8);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(offsets).toEqual([0, 4]);
    } else send(9);
  });
  expect(await readNativePdf(path, progress)).toEqual({
    revision, bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9)
  });
  expect(offsets).toEqual([0, 4, 8]);
  expect(progress.mock.calls).toEqual([[2, 9], [4, 9], [6, 9], [8, 9], [9, 9]]);
});

it.each(['truncated', 'failed', 'stalled'])('discards a %s stream if the source cannot restart', async fault => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    invoke.mockResolvedValueOnce({ rid: 4, size: 4, chunkSize: 2, streamWindow: 2 })
      .mockImplementationOnce(async (_, { chunks }) => {
        chunks.onmessage(new ArrayBuffer(2));
        if (fault === 'truncated') chunks.onmessage(new ArrayBuffer(1));
        if (fault === 'failed') throw new Error('File unavailable');
      }).mockRejectedValueOnce(new Error('Source changed')).mockResolvedValueOnce(null);
    const result = readNativePdf(path);
    await vi.advanceTimersByTimeAsync(31000);
    expect(await result).toEqual({ bytes: null });
    expect(invoke).toHaveBeenNthCalledWith(3, 'native_restart_pdf', { rid: 4 });
    expect(invoke).toHaveBeenLastCalledWith('native_close_pdf', { rid: 4, complete: false });
  } finally {
    vi.useRealTimers();
  }
});

it('uses Tauri channel ordering when binary responses arrive out of order', async () => {
  const { tauriPdfStream, consumePdfStream } = await import('../src/io/pdf-read-stream');
  const core = await vi.importActual<typeof import('@tauri-apps/api/core')>('@tauri-apps/api/core');
  const unregisterCallback = vi.fn();
  let deliver!: (event: { index: number; message?: ArrayBuffer; end?: boolean }) => void;
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {
    transformCallback(callback: typeof deliver) { deliver = callback; return 42; },
    unregisterCallback
  } });
  invoke.mockImplementationOnce(async () => {
    deliver({ index: 1, message: Uint8Array.of(3).buffer });
    deliver({ index: 2, end: true });
    deliver({ index: 0, message: Uint8Array.of(1, 2).buffer });
  });
  const source = tauriPdfStream({ ...core, invoke }, 5, 3, 2, 4);
  const bytes = new Uint8Array(3);
  expect((await consumePdfStream(source, bytes, 0)).offset).toBe(3);
  expect(bytes).toEqual(Uint8Array.of(1, 2, 3));
  expect(unregisterCallback).toHaveBeenCalledWith(42);
});

it('restarts on the same descriptor and replaces the entire partial buffer', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  invoke.mockResolvedValueOnce({ rid: 6, size: 3, chunkSize: 2, streamWindow: 4 })
    .mockImplementationOnce(async (_, { chunks }) => {
      chunks.onmessage(Uint8Array.of(99, 99).buffer);
      throw new Error('Channel disconnected');
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(Uint8Array.of(1, 2).buffer)
    .mockResolvedValueOnce(Uint8Array.of(3).buffer)
    .mockResolvedValueOnce({ revision });
  expect(await readNativePdf(path)).toEqual({ bytes: Uint8Array.of(1, 2, 3), revision });
  expect(invoke.mock.calls.slice(2)).toEqual([
    ['native_restart_pdf', { rid: 6 }],
    ['native_read_pdf_chunk', { rid: 6, offset: 0 }],
    ['native_read_pdf_chunk', { rid: 6, offset: 2 }],
    ['native_close_pdf', { rid: 6, complete: true }]
  ]);
});

it('never retries a failed final revision check after streaming', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  invoke.mockResolvedValueOnce({ rid: 2, size: 2, chunkSize: 2, streamWindow: 4 })
    .mockImplementationOnce(async (_, { chunks }) => chunks.onmessage(new ArrayBuffer(2)))
    .mockRejectedValueOnce(new Error('PDF changed during read'))
    .mockResolvedValueOnce(null);
  expect(await readNativePdf(path)).toEqual({ bytes: null });
  expect(invoke.mock.calls.map(([name]) => name)).not.toContain('native_restart_pdf');
});
