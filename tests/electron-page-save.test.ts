import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import { capturePageSnapshot } from '../src/core/page-ops';
import { putUndoSpillBytes } from '../src/core/undo-spill';
import { history, PageOpsCommand } from '../src/core/history';
import { pageActions } from '../src/core/page-actions';
import { store } from '../src/core/store';
import type { DocumentSession } from '../src/core/types';
import { pdfRevision, resolveNativeOpen } from '../src/io/pdf-revision';
import {
  captureSavedSnapshot, flushPendingSessionSave, forgetSavedSnapshot,
  isDocumentDirty, saveActiveDocument, saveActiveDocumentAs
} from '../src/io/save';

// Exercise the real Electron disk writers, substituting only the IPC transport and picker.
const { createAtomicPdfWriteStream, writePdfIncrementally } =
  createRequire(import.meta.url)('../electron/atomic-write.cjs');

vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: ({ onSubmit }: { onSubmit: (opts: object) => void }) => onSubmit({
    format: 'pdf', filename: 'copy.pdf', flatten: false, dpi: 150, darkMode: false, readingTint: 'normal'
  })
}));

let dir: string;
afterEach(async () => {
  await flushPendingSessionSave();
  forgetSavedSnapshot(dir);
  history.removeDocument(dir);
  store.closeAllDocumentTabs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

async function openPdf() {
  dir = await mkdtemp(join(tmpdir(), 'veditor-pages-'));
  const original = join(dir, 'original.pdf');
  const copy = join(dir, 'copy.pdf');
  const pdf = await PDFDocument.create();
  const widths = [401, 402, 403];
  for (const width of widths) pdf.addPage([width, 500]);
  const fileData = await pdf.save();
  await writeFile(original, fileData);
  const doc: DocumentSession = {
    fileData, diskRevision: await pdfRevision(fileData), nativeFilePath: original,
    id: dir, name: 'original.pdf', pageCount: 3, bookmarks: [], annotations: {},
    layers: {}, activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 1,
    pages: widths.map((width, i) => ({
      pageIndex: i, pageNumber: i + 1, width, height: 500,
      originalWidth: width, originalHeight: 500, rotation: 0
    }))
  };
  let stream: Awaited<ReturnType<typeof createAtomicPdfWriteStream>>;
  const incremental = vi.fn(writePdfIncrementally);
  const begin = vi.fn(async (target: string, revision?: string) => {
    stream = await createAtomicPdfWriteStream(target, revision);
    return { ok: true, writeId: 'test' };
  });
  vi.stubGlobal('document', { getElementById: () => null, body: { classList: { contains: () => false } } });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux', verifiesPdfRevision: true, readFile,
      savePdfDialog: async () => copy,
      writeFileIncremental: incremental,
      writeFileBegin: begin,
      writeFileChunk: async (_id: string, bytes: Uint8Array) => {
        await stream.writeChunk(bytes);
        return true;
      },
      writeFileCommit: () => stream.commit(),
      writeFileAbort: () => stream.abort()
    }
  });
  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);
  return { doc, original, copy, fileData, incremental, begin };
}

function draw(doc: DocumentSession) {
  doc.annotations = { 0: [{
    id: 'stroke', pageIndex: 0, type: 'pen', layerId: 'default',
    points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 20, y: 20, pressure: 0.5 }],
    box: { x: 10, y: 10, width: 10, height: 10 }, color: '#000000', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1
  }] };
  doc.lastModifiedAt = Date.now();
}

async function checkPages(path: string, expected: number[], withInk = false) {
  const reopened = await PDFDocument.load(await readFile(path));
  expect(reopened.getPages().map(p => p.getWidth())).toEqual(expected);
  if (withInk) expect(reopened.getPage(0).node.Annots()?.size()).toBe(1);
}

for (const mode of ['Save', 'Save As']) {
  for (const op of ['draw', 'delete', 'move']) {
    it(mode + ' preserves the visible pages after ' + op, async () => {
      const { doc, original, copy, fileData, incremental } = await openPdf();
      if (op === 'delete') expect(await pageActions.deletePages([0])).toBe(true);
      if (op === 'move') expect(await pageActions.movePages([0], 3)).toBe(true);
      draw(doc);
      const expected = op === 'delete' ? [402, 403] : op === 'move' ? [402, 403, 401] : [401, 402, 403];
      expect(mode === 'Save' ? await saveActiveDocument() : await saveActiveDocumentAs()).toBe(true);
      await checkPages(mode === 'Save' ? original : copy, expected, true);
      expect(incremental).toHaveBeenCalledTimes(op === 'draw' ? 1 : 0);
      if (mode === 'Save As') {
        expect((await readFile(original)).equals(fileData)).toBe(true);
        expect(isDocumentDirty(doc.id)).toBe(true);
      } else {
        expect((await readFile(join(dir, '.original.pdf.veditor.bak'))).equals(fileData)).toBe(true);
        expect(isDocumentDirty(doc.id)).toBe(false);
      }
    });
  }
}

it('saves a deletion without ink, undo and redo, then resumes incremental writing', async () => {
  const { doc, original, incremental } = await openPdf();
  expect(await pageActions.deletePages([0])).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [402, 403]);
  expect(history.undo()).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [401, 402, 403]);
  expect(history.redo()).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [402, 403]);
  expect(incremental).not.toHaveBeenCalled();
  draw(doc);
  expect(await saveActiveDocument()).toBe(true);
  expect(incremental).toHaveBeenCalledOnce();
  await checkPages(original, [402, 403], true);
});

it('does not trust a recovered structural draft as the disk base', async () => {
  const { doc, original, fileData, incremental } = await openPdf();
  expect(await pageActions.movePages([0], 3)).toBe(true);
  const opened = await resolveNativeOpen(fileData, doc);
  expect(opened.bytes).toBe(doc.fileData);
  captureSavedSnapshot(doc);
  expect(await saveActiveDocument()).toBe(true);
  expect(incremental).not.toHaveBeenCalled();
  await checkPages(original, [402, 403, 401]);
});

it('keeps a page operation made during an incremental save dirty and saves it next', async () => {
  const { doc, original, incremental } = await openPdf();
  draw(doc);
  incremental.mockImplementationOnce(async (...args) => {
    expect(await pageActions.deletePages([2])).toBe(true);
    return writePdfIncrementally(...args);
  });
  expect(await saveActiveDocument()).toBe(true);
  expect(isDocumentDirty(doc.id)).toBe(true);
  await checkPages(original, [401, 402, 403], true);
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [401, 402], true);
  expect(incremental).toHaveBeenCalledOnce();
});

it('keeps external edits and exports from the open PDF if the source changed', async () => {
  const { doc, original, copy, begin } = await openPdf();
  draw(doc);
  const other = await PDFDocument.create();
  other.addPage([500, 500]);
  await writeFile(original, await other.save());
  expect(await saveActiveDocumentAs()).toBe(true);
  expect(begin).toHaveBeenCalledOnce();
  await checkPages(copy, [401, 402, 403], true);
  await checkPages(original, [500]);
  expect(await pageActions.deletePages([0])).toBe(true);
  expect(await saveActiveDocument()).toBe(false);
  expect(isDocumentDirty(doc.id)).toBe(true);
  await checkPages(original, [500]);
});

it('waits for the PDF bytes of a spilled undo before saving', async () => {
  const { doc, original } = await openPdf();
  const before = capturePageSnapshot(doc, store.pageRotations);
  expect(await pageActions.deletePages([0])).toBe(true);
  expect(await saveActiveDocument()).toBe(true);
  const after = capturePageSnapshot(doc, store.pageRotations);
  before.spillId = 'undo:' + doc.id;
  expect(await putUndoSpillBytes(before.spillId, doc.id, before.bytes!)).toBe(true);
  before.bytes = undefined;
  new PageOpsCommand('Delete page', before, after).undo();
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [401, 402, 403]);
});

it('keeps restoring pages through a second, rotation-only undo', async () => {
  const { doc, original } = await openPdf();
  const upright = capturePageSnapshot(doc, {}, { omitBytes: true });
  const rotated = capturePageSnapshot(doc, { 0: 90 }, { omitBytes: true });
  const before = capturePageSnapshot(doc, { 0: 90 });
  expect(await pageActions.deletePages([0])).toBe(true);
  const after = capturePageSnapshot(doc, {});
  before.spillId = 'rotation:' + doc.id;
  expect(await putUndoSpillBytes(before.spillId, doc.id, before.bytes!)).toBe(true);
  before.bytes = undefined;
  new PageOpsCommand('Delete page', before, after).undo();
  new PageOpsCommand('Rotate page', upright, rotated).undo();
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [401, 402, 403]);
});

it('does not write mismatched page data when undo bytes are missing', async () => {
  const { doc, original, incremental, begin } = await openPdf();
  const after = capturePageSnapshot(doc, store.pageRotations);
  const before = { ...after, bytes: undefined, spillId: 'missing:' + doc.id };
  const command = new PageOpsCommand('Move pages', before, after);
  command.undo();
  expect(await pageActions.deletePages([0])).toBe(false);
  expect(await pageActions.extractPagesToFile([0])).toBe(false);
  expect(await saveActiveDocument()).toBe(false);
  expect(await saveActiveDocumentAs()).toBe(false);
  expect(incremental).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  command.execute();
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [401, 402, 403]);
});

it('does not append to a rotated disk copy after the rotation is undone', async () => {
  const { doc, original, incremental } = await openPdf();
  store.setPageRotationsForDoc(doc.id, { 0: 90 });
  expect(await saveActiveDocument()).toBe(true);
  expect((await PDFDocument.load(await readFile(original))).getPage(0).getRotation().angle).toBe(90);
  store.setPageRotationsForDoc(doc.id, {});
  draw(doc);
  expect(await saveActiveDocument()).toBe(true);
  expect(incremental).not.toHaveBeenCalled();
  expect((await PDFDocument.load(await readFile(original))).getPage(0).getRotation().angle).toBe(0);
});
