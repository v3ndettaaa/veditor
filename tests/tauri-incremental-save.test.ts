import 'fake-indexeddb/auto';
import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { history } from '../src/core/history';
import { pageActions } from '../src/core/page-actions';
import { store } from '../src/core/store';
import type { DocumentSession } from '../src/core/types';
import { nativeWriteFileIncremental } from '../src/io/native-fs';
import { pdfRevision } from '../src/io/pdf-revision';
import {
  captureSavedSnapshot, flushPendingSessionSave, forgetSavedSnapshot,
  isDocumentDirty, saveActiveDocument, saveActiveDocumentAs
} from '../src/io/save';

const invoke = vi.hoisted(() => vi.fn());
const recovery = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: async () => '/copy.pdf' }));
vi.mock('../src/ui/components/app-dialog', () => ({ showFileRecoveryDialog: recovery }));
vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: ({ onSubmit }: { onSubmit: (opts: object) => void }) => onSubmit({
    format: 'pdf', filename: 'copy.pdf', flatten: false, dpi: 150, readingTint: 'normal'
  })
}));

const begin = 'native_write_pdf_begin_incremental';
const full = 'native_write_pdf_begin';
const original = 'C:\\کتاب\\درس.pdf';
const selected = { existed: true, revision: 'c'.repeat(64), size: '123' };
let doc: DocumentSession;
let disk: Uint8Array;
let output: Uint8Array;
let failure: { code?: string; conflict?: boolean } | undefined;
const calls = (cmd: string) => invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args);

// Simulate the transport and a staged base. Reopen the real generated PDF bytes.
// Rust tests separately exercise disk identity, recovery and atomic replacement.
beforeEach(async () => {
  vi.stubGlobal('document', { getElementById: () => null, body: { classList: { contains: () => false } } });
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  });
  vi.stubEnv('VITE_TAURI_INCREMENTAL_SAVE', '1');
  const pdf = await PDFDocument.create();
  const widths = [401, 402, 403];
  for (const width of widths) pdf.addPage([width, 500]);
  disk = await pdf.save();
  doc = {
    fileData: disk, nativeFilePath: original, diskRevision: await pdfRevision(disk),
    id: 'tauri-ink', name: 'درس.pdf', pageCount: 3, bookmarks: [], annotations: {},
    layers: {}, activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 1,
    pages: widths.map((width, i) => ({
      pageIndex: i, pageNumber: i + 1, width, height: 500,
      originalWidth: width, originalHeight: 500, rotation: 0
    }))
  };
  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);
  failure = undefined;
  let target: string;
  let parts: Uint8Array[];
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'native_paths_refer_to_same_file') return false;
    if (cmd === 'native_capture_destination_state') return selected;
    if (cmd === begin && failure) return { ok: false, ...failure };
    if (cmd === begin || cmd === full) {
      target = args.path;
      parts = cmd === begin ? [disk] : [];
      return { ok: true, writeId: 'staged' };
    }
    if (cmd === 'native_write_pdf_chunk') {
      parts.push(args);
      return true;
    }
    if (cmd === 'native_write_pdf_commit') {
      output = new Uint8Array(Buffer.concat(parts));
      if (target === original) disk = output;
      return { ok: true, revision: await pdfRevision(output) };
    }
    throw new Error('Unexpected ' + cmd);
  });
});

afterEach(async () => {
  await flushPendingSessionSave();
  forgetSavedSnapshot(doc.id);
  history.removeDocument(doc.id);
  store.closeAllDocumentTabs();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function draw(id: string) {
  doc.annotations[0] = [...(doc.annotations[0] ?? []), {
    id, pageIndex: 0, type: 'pen', layerId: 'default',
    points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 20, y: 20, pressure: 0.5 }],
    box: { x: 10, y: 10, width: 10, height: 10 }, color: '#000000', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1
  }];
  doc.lastModifiedAt++;
}

it('sends only successive deltas and verifies the revision of the entire result', async () => {
  vi.stubEnv('VITE_TAURI_SAVE_PROFILE', '1');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) {
      const prior = disk;
      draw('pen-' + i);
      expect(await saveActiveDocument()).toBe(true);
      const delta = calls('native_write_pdf_chunk')[i];
      expect(calls(begin)[i]).toEqual({
        path: original, target: { kind: 'original' }, sourceRevision: await pdfRevision(prior),
        baseSize: prior.length, deltaSize: delta.length
      });
      expect(JSON.parse(log.mock.calls[i][1])).toMatchObject({ ok: true, payloadBytes: delta.length });
      expect(doc.name).toBe('درس.pdf');
      expect(doc.diskRevision).toBe(await pdfRevision(disk));
      expect(doc.fileData).toEqual(disk);
      expect((await PDFDocument.load(disk)).getPage(0).node.Annots()?.size()).toBe(i + 1);
    }
    expect(calls(full)).toHaveLength(0);
    expect(calls('native_read_pdf_fast')).toHaveLength(0);
  } finally {
    log.mockRestore();
  }
});

it('keeps large bases separate and counts previously saved deltas exactly once', async () => {
  const pdf = await PDFDocument.create();
  for (const page of doc.pages) pdf.addPage([page.width, 500]);
  pdf.context.register(pdf.context.stream(new Uint8Array(11 * 1024 * 1024)));
  const base = await pdf.save();
  doc.fileData = disk = base;
  doc.diskRevision = await pdfRevision(base);
  captureSavedSnapshot(doc);
  draw('one');
  expect(await saveActiveDocument()).toBe(true);
  const firstSize = disk.length;
  draw('two');
  expect(await saveActiveDocument()).toBe(true);
  expect(doc.fileData).toBe(base);
  expect(doc.incrementalDeltas).toHaveLength(2);
  expect(calls(begin)[1].baseSize).toBe(firstSize);
  expect(calls('native_write_pdf_chunk').every(chunk => chunk.length < 8192)).toBe(true);
  expect((await PDFDocument.load(disk)).getPage(0).node.Annots()?.size()).toBe(2);
});

it.each([false, true])('exports a separate editable copy, stale source = %s', async stale => {
  draw('copy');
  const prior = disk;
  if (stale) failure = { code: 'SOURCE_CHANGED' };
  expect(await saveActiveDocumentAs()).toBe(true);
  expect(calls(begin)[0]).toMatchObject({
    path: '/copy.pdf', target: { kind: 'copy', sourcePath: original, destinationState: selected },
    sourceRevision: await pdfRevision(prior), baseSize: prior.length
  });
  expect(calls(full)).toHaveLength(stale ? 1 : 0);
  if (stale) {
    expect(calls(full)[0].destinationState).toBe(selected);
    expect(calls(full)[0].disallowSameFileAs).toBe(original);
  }
  expect(calls('native_capture_destination_state')).toHaveLength(1);
  expect((await PDFDocument.load(output)).getPage(0).node.Annots()?.size()).toBe(1);
  expect(doc.fileData).toBe(prior);
  expect(doc.nativeFilePath).toBe(original);
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it.each(['CONFLICT', 'EBUSY', 'ENOSPC'])('does not retry a rejected copy on %s', async code => {
  draw('keep');
  failure = { code, conflict: code === 'CONFLICT' };
  expect(await saveActiveDocumentAs()).toBe(false);
  expect(calls(begin)).toHaveLength(1);
  expect(calls(full)).toHaveLength(0);
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('stops on an original conflict and keeps the previous revision', async () => {
  draw('unsaved');
  failure = { conflict: true };
  expect(await saveActiveDocument()).toBe(false);
  expect(calls(full)).toHaveLength(0);
  expect(doc.diskRevision).toBe(await pdfRevision(disk));
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('surfaces recovery without retrying a failed commit', async () => {
  draw('unsaved');
  invoke.mockResolvedValueOnce({ ok: true, writeId: 'staged' }).mockResolvedValueOnce(true)
    .mockResolvedValueOnce({ ok: false, recoveryPath: '/recovery.tmp' });
  expect(await saveActiveDocument()).toBe(false);
  expect(recovery).toHaveBeenCalledWith(expect.objectContaining({ recoveryPath: '/recovery.tmp' }));
  expect(calls(full)).toHaveLength(0);
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('uses full output for structural changes, undo and redo before resuming append', async () => {
  expect(await pageActions.movePages([0], 3)).toBe(true);
  expect(await saveActiveDocumentAs()).toBe(true);
  expect((await PDFDocument.load(output)).getPages().map(p => p.getWidth())).toEqual([402, 403, 401]);
  expect(await saveActiveDocument()).toBe(true);
  expect(history.undo()).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  expect((await PDFDocument.load(disk)).getPages().map(p => p.getWidth())).toEqual([401, 402, 403]);
  expect(history.redo()).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  expect(calls(begin)).toHaveLength(0);
  draw('after');
  expect(await saveActiveDocument()).toBe(true);
  expect(calls(begin)).toHaveLength(1);
  expect((await PDFDocument.load(disk)).getPages().map(p => p.getWidth())).toEqual([402, 403, 401]);
});

it('uses full output for rotations and when the build switch is off', async () => {
  draw('ink');
  store.setPageRotationsForDoc(doc.id, { 0: 90 });
  expect(await saveActiveDocumentAs()).toBe(true);
  expect((await PDFDocument.load(output)).getPage(0).getRotation().angle).toBe(90);
  store.setPageRotationsForDoc(doc.id, {});
  vi.stubEnv('VITE_TAURI_INCREMENTAL_SAVE', '0');
  expect(await saveActiveDocument()).toBe(true);
  expect(calls(begin)).toHaveLength(0);
  expect(calls(full)).toHaveLength(2);
});

it('accepts a verified empty original update without sending a chunk or commit', async () => {
  invoke.mockResolvedValueOnce({ ok: true, revision: doc.diskRevision });
  expect(await nativeWriteFileIncremental({
    sourcePath: original, sourceRevision: doc.diskRevision!, baseSize: disk.length, deltaBytes: new Uint8Array()
  })).toEqual({ ok: true, revision: doc.diskRevision });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('sends bounded chunks and aborts a failed delta without committing or retrying', async () => {
  const deltaBytes = new Uint8Array(2 * 1024 * 1024 + 11);
  invoke.mockResolvedValueOnce({ ok: true, writeId: 'staged' })
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const result = await nativeWriteFileIncremental({
    sourcePath: original, sourceRevision: doc.diskRevision!, baseSize: disk.length, deltaBytes
  });
  expect(result.ok).toBe(false);
  expect(calls('native_write_pdf_chunk').map(chunk => chunk.buffer.byteLength)).toEqual([2097152, 11]);
  expect(calls('native_write_pdf_abort')).toEqual([{ writeId: 'staged' }]);
  expect(calls('native_write_pdf_commit')).toHaveLength(0);
  expect(calls(full)).toHaveLength(0);
});

it('keeps edits made during an incremental write dirty for the next save', async () => {
  draw('first');
  const handle = invoke.getMockImplementation()!;
  invoke.mockImplementationOnce(async (...args) => {
    draw('second');
    return handle(...args);
  });
  expect(await saveActiveDocument()).toBe(true);
  expect((await PDFDocument.load(disk)).getPage(0).node.Annots()?.size()).toBe(1);
  expect(isDocumentDirty(doc.id)).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  expect((await PDFDocument.load(disk)).getPage(0).node.Annots()?.size()).toBe(2);
  expect(isDocumentDirty(doc.id)).toBe(false);
});
