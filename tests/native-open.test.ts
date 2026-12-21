import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readNativePdf } from '../src/io/native-fs';
import { resolveNativeOpen } from '../src/io/pdf-revision';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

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
