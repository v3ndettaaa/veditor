import { afterEach, expect, it, vi } from 'vitest';
import { readNativePdf } from '../src/io/native-fs';
import { resolveNativeOpen } from '../src/io/pdf-revision';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    constructor(public onmessage: (event: unknown) => void) {}
  }
}));

afterEach(() => {
  invoke.mockReset();
  vi.unstubAllGlobals();
});

it('uses the native revision without copying the PDF buffer', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  const path = 'C:\\کتاب\\درس.pdf';
  const pdf = new Uint8Array([1, 2, 3]);
  const revision = 'a'.repeat(64);
  invoke.mockImplementation(async (name, args) => {
    expect(name).toBe('native_open_pdf');
    expect(args.path).toBe(path);
    args.events.onmessage(revision);
    return pdf.buffer;
  });
  const result = await readNativePdf(path);
  expect(result.bytes?.buffer).toBe(pdf.buffer);
  expect(result.revision).toBe(revision);
});

it('still calculates the full disk revision if the channel has not delivered it', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  invoke.mockResolvedValueOnce(new TextEncoder().encode('abc').buffer);
  const { bytes, revision } = await readNativePdf('local.pdf');
  const opened = await resolveNativeOpen(bytes, undefined, revision);
  expect(opened.revision).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
