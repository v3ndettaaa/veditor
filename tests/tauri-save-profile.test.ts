import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveMetrics } from '../scripts/save-benchmark-metrics';
import { store } from '../src/core/store';
import { pdfExporter } from '../src/io/export-pdf';
import { saveActiveDocument, saveActiveDocumentAs, forgetSavedSnapshot, flushPendingSessionSave } from '../src/io/save';
import { createSaveProfile } from '../src/io/tauri-save-profile';
import * as storage from '../src/io/storage';

const invoke = vi.hoisted(() => vi.fn());
const pick = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: pick }));
vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: ({ onSubmit }: { onSubmit: (opts: object) => void }) => onSubmit({
    format: 'pdf', filename: 'private-copy.pdf', flatten: false, dpi: 150, readingTint: 'normal'
  })
}));

const timings = { writeAndHashMs: 2, syncMs: 1, backupAndVerifyMs: 3, publishMs: 1 };
const bytes = 2 * 1024 * 1024 + 17;
const cancel = vi.fn();
let now = 0;
let frame: () => void;

beforeEach(() => {
  vi.stubEnv('VITE_TAURI_SAVE_PROFILE', '1');
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {},
    requestAnimationFrame: (fn: () => void) => { frame = fn; return 7; },
    cancelAnimationFrame: cancel,
  });
  vi.stubGlobal('document', { getElementById: () => null, body: { classList: { contains: () => false } } });
  now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
  vi.spyOn(pdfExporter, 'exportPDF').mockImplementation(async () => {
    now += 20;
    frame();
    return new Uint8Array(bytes);
  });
  pick.mockImplementation(async () => { now += 5000; return '/private-copy.pdf'; });
  invoke.mockImplementation(async (cmd: string) => {
    now += 1;
    if (cmd === 'native_paths_refer_to_same_file') return false;
    if (cmd === 'native_capture_destination_state') return { existed: true, revision: 'c'.repeat(64), size: '12' };
    if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'private-session' };
    if (cmd === 'native_write_pdf_chunk') return true;
    if (cmd === 'native_write_pdf_commit') return { ok: true, revision: 'd'.repeat(64), timings };
    throw new Error(cmd);
  });
  store.setActiveDocument({
    id: 'private-doc', name: 'private.pdf', nativeFilePath: '/private.pdf', diskRevision: 'b'.repeat(64),
    fileData: new Uint8Array(100), pageCount: 1, bookmarks: [], annotations: {}, layers: {},
    activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 400, height: 500, originalWidth: 400, originalHeight: 500, rotation: 0 }]
  });
});

afterEach(async () => {
  await flushPendingSessionSave();
  forgetSavedSnapshot('private-doc');
  store.closeAllDocumentTabs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('requires both the diagnostic build flag and the Tauri shell', () => {
  vi.stubEnv('VITE_TAURI_SAVE_PROFILE', undefined);
  expect(createSaveProfile('save')).toBeUndefined();
  vi.stubEnv('VITE_TAURI_SAVE_PROFILE', '1');
  vi.stubGlobal('window', {});
  expect(createSaveProfile('save')).toBeUndefined();
});

it.each(['save', 'saveAs'])('reports %s once, excluding picker time and private identifiers', async operation => {
  const copy = operation === 'saveAs';
  expect(await (copy ? saveActiveDocumentAs() : saveActiveDocument())).toBe(true);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(7);
  expect(console.info).toHaveBeenCalledTimes(1);
  const [tag, line] = vi.mocked(console.info).mock.calls[0];
  expect(tag).toBe('[veditor:tauri-save]');
  expect(saveMetrics(line, copy, false)).toMatchObject({
    payloadBytes: bytes, exportMs: 20, beginMs: 1, streamMs: 2, commitMs: 1, ...timings
  });
  expect(line).not.toMatch(/private|[bcd]{64}/);
  expect(JSON.parse(line)).toEqual({
    operation, existing: true, ok: true, totalMs: copy ? 26 : 24, chunks: 2, payloadBytes: bytes,
    maxFrameGapMs: copy ? 22 : 20, native: timings,
    phasesMs: {
      ...(copy ? { destination: 2 } : {}), prepare: 0, export: 20, beforeWrite: 0,
      begin: 1, stream: 2, commit: 1, finish: 0
    }
  });
  expect(store.activeDocument?.lastSavedAt).toBe(copy ? 1 : 2);
});

it('counts acknowledged bytes only and stops sampling after a failed stream', async () => {
  invoke.mockResolvedValueOnce({ ok: true, writeId: 'private-id' })
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    // An unclassified failure re-reads the source to diagnose external changes.
    .mockResolvedValueOnce(new Uint8Array(101));
  expect(await saveActiveDocument()).toBe(false);
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
    'native_write_pdf_begin', 'native_write_pdf_chunk', 'native_write_pdf_chunk', 'native_write_pdf_abort',
    'native_read_pdf_fast'
  ]);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(console.info).toHaveBeenCalledTimes(1);
  expect(JSON.parse(vi.mocked(console.info).mock.calls[0][1])).toMatchObject({
    ok: false, chunks: 1, payloadBytes: 2 * 1024 * 1024
  });
  expect(store.activeDocument?.lastSavedAt).toBe(1);
});

it('does not sample time spent in a cancelled picker', async () => {
  pick.mockResolvedValueOnce(null);
  expect(await saveActiveDocumentAs()).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(console.info).not.toHaveBeenCalled();
});

it('preserves a successful write even if the diagnostic console fails', async () => {
  vi.mocked(console.info).mockImplementationOnce(() => { throw new Error('Inspector unavailable'); });
  expect(await saveActiveDocument()).toBe(true);
  expect(store.activeDocument?.lastSavedAt).toBe(2);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'native_write_pdf_commit')).toHaveLength(1);
});

it.each([false, true])('captures incremental benchmark phases with existing=%s', existing => {
  const profile = createSaveProfile(existing ? 'save' : 'saveAs')!;
  profile.existing = existing;
  if (!existing) profile.phase('destination');
  for (const phase of ['prepare', 'delta', 'incrementalBegin', 'stream', 'commit', 'finish'] as const) {
    profile.phase(phase);
    now += 5;
  }
  profile.acknowledged(100);
  profile.native = { ...timings, seedMs: 4, backupAndVerifyMs: existing ? 3 : null };
  profile.finish(true);
  const line = vi.mocked(console.info).mock.calls[0][1];
  const metrics = saveMetrics(line, !existing, true);
  expect(metrics).toEqual({
    payloadBytes: 100, profileMs: 30, prepareMs: 5, deltaMs: 5, beginMs: 5, seedMs: 4,
    streamMs: 5, writeAndHashMs: 2, commitMs: 5, syncMs: 1, publishMs: 1, finishMs: 5,
    ...(existing ? { backupAndVerifyMs: 3 } : { destinationMs: 0 })
  });
  expect(() => saveMetrics(line, !existing, false)).toThrow('Invalid save metric');
  const invalid = JSON.parse(line);
  if (existing) {
    invalid.native.overlapped = true;
    expect(saveMetrics(JSON.stringify(invalid), false, true).overlapped).toBe(1);
  }
  invalid.native.seedMs = null;
  expect(() => saveMetrics(JSON.stringify(invalid), !existing, true)).toThrow('seedMs');
});
