import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { mkdir, link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import { capturePageSnapshot } from '../src/core/page-ops';
import { putUndoSpillBytes, setUndoSpillBackendForTests } from '../src/core/undo-spill';
import { history, PageOpsCommand } from '../src/core/history';
import { pageActions } from '../src/core/page-actions';
import { store } from '../src/core/store';
import type { DocumentSession } from '../src/core/types';
import { nativeWriteFileIncremental } from '../src/io/native-fs';
import { pdfRevision, resolveNativeOpen } from '../src/io/pdf-revision';
import {
  captureSavedSnapshot, flushPendingSessionSave, forgetSavedSnapshot,
  isDocumentDirty, saveActiveDocument, saveActiveDocumentAs
} from '../src/io/save';

// Exercise the real Electron disk writers, substituting only the IPC transport and picker.
const {
  captureDestinationState,
  createAtomicPdfIncrementalWriteStream,
  createAtomicPdfWriteStream,
  createAtomicWriteSessionRegistry,
  writePdfIncrementally,
  writeFailure
} = createRequire(import.meta.url)('../electron/atomic-write.cjs');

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
  const pick = vi.fn(async (_name: string, sourcePath?: string) => {
    try {
      return { path: copy, destinationState: await captureDestinationState(copy, sourcePath) };
    } catch (error) {
      return writeFailure(error);
    }
  });
  const incremental = vi.fn((...args: any[]) => writePdfIncrementally(...args).catch(writeFailure));
  const begin = vi.fn(async (target: string, revision?: string, options?: object, size?: number) => {
    try {
      stream = await createAtomicPdfWriteStream(target, revision, options, size);
      return { ok: true, writeId: 'test' };
    } catch (error) {
      return writeFailure(error);
    }
  });
  vi.stubGlobal('document', { getElementById: () => null, body: { classList: { contains: () => false } } });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux', verifiesPdfRevision: true, readFile,
      savePdfDialog: pick,
      writeFileIncremental: incremental,
      writeFileBegin: begin,
      writeFileChunk: async (_id: string, bytes: Uint8Array) => {
        await stream.writeChunk(bytes);
        return true;
      },
      writeFileCommit: () => stream.commit().catch(writeFailure),
      writeFileAbort: () => stream.abort()
    }
  });
  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);
  return { doc, original, copy, fileData, incremental, begin, pick };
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
  const { doc, original, copy, fileData, incremental, begin, pick } = await openPdf();
  const before = capturePageSnapshot(doc, store.pageRotations);
  expect(await pageActions.deletePages([0])).toBe(true);
  expect(doc.pageCount).toBe(2);
  expect(doc.pages.map(p => p.width)).toEqual([402, 403]);
  const after = capturePageSnapshot(doc, store.pageRotations);
  before.bytes = undefined;
  before.spillId = 'missing:' + doc.id;
  const command = new PageOpsCommand('Delete page', before, after);

  let releaseMissingGet!: () => void;
  const missingGetGate = new Promise<void>(resolve => {
    releaseMissingGet = resolve;
  });
  let pickFinished!: () => void;
  const pickDone = new Promise<void>(resolve => {
    pickFinished = resolve;
  });
  const basePick = pick.getMockImplementation()!;
  pick.mockImplementationOnce(async (name: string, sourcePath?: string) => {
    const res = await basePick(name, sourcePath);
    pickFinished();
    return res;
  });

  setUndoSpillBackendForTests({
    put: async () => true,
    get: async () => {
      await missingGetGate;
      return null;
    },
    deleteMany: async () => {},
    deleteByDoc: async () => {},
    clearAll: async () => {}
  });

  try {
    command.undo();
    expect(PageOpsCommand.pendingRestore(doc)).toBeDefined();
    expect(doc.pageCount).toBe(3);

    // Start every page/save operation while the missing-blob restore is still pending.
    const del = pageActions.deletePages([0]);
    const ext = pageActions.extractPagesToFile([0]);
    const save = saveActiveDocument();
    const saveAs = saveActiveDocumentAs();
    await pickDone;
    // Allow saveActiveDocumentAs to resume after the picker and park on pendingRestore.
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    // While pending, the speculative 3-page metadata is still unresolved and nothing was written.
    expect(PageOpsCommand.pendingRestore(doc)).toBeDefined();
    expect(doc.pageCount).toBe(3);
    expect(incremental).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect((await readFile(original)).equals(fileData)).toBe(true);
    await expect(readFile(copy)).rejects.toMatchObject({ code: 'ENOENT' });

    releaseMissingGet();
    expect(await Promise.all([del, ext, save, saveAs])).toEqual([false, false, false, false]);
  } finally {
    setUndoSpillBackendForTests(null);
  }

  expect(incremental).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  expect((await readFile(original)).equals(fileData)).toBe(true);
  await checkPages(original, [401, 402, 403]);
  await expect(readFile(copy)).rejects.toMatchObject({ code: 'ENOENT' });

  // Rollback cleared pendingRestore and restored coherent 2-page state matching doc.fileData.
  expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();
  expect(doc.pageCount).toBe(2);
  expect(doc.pages.map(p => p.width)).toEqual([402, 403]);

  // Post-rollback saves succeed with the real 2-page PDF.
  expect(await saveActiveDocument()).toBe(true);
  await checkPages(original, [402, 403]);
  expect(await saveActiveDocumentAs()).toBe(true);
  await checkPages(copy, [402, 403]);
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

it.each(['CONFLICT', 'SAME_FILE', 'EBUSY', 'ENOSPC', 'WRITE_FAILED'])(
  'never retries a rejected incremental write (%s) as a full overwrite', async code => {
    const { doc, original, copy, fileData, incremental, begin } = await openPdf();
    draw(doc);
    incremental.mockResolvedValue({ ok: false, code, conflict: code === 'CONFLICT' });
    expect(await saveActiveDocumentAs()).toBe(false);
    expect(await saveActiveDocument()).toBe(false);
    expect(incremental).toHaveBeenCalledTimes(2);
    expect(begin).not.toHaveBeenCalled();
    expect((await readFile(original)).equals(fileData)).toBe(true);
    await expect(readFile(copy)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(isDocumentDirty(doc.id)).toBe(true);
  }
);

it('checks the originally selected destination again when exporting from memory', async () => {
  const { doc, original, copy, incremental, begin } = await openPdf();
  draw(doc);
  await writeFile(original, 'changed source');
  incremental.mockImplementationOnce(async (...args) => {
    const result = await writePdfIncrementally(...args).catch(writeFailure);
    await writeFile(copy, 'external');
    return result;
  });
  expect(await saveActiveDocumentAs()).toBe(false);
  expect(begin).toHaveBeenCalledOnce();
  expect(await readFile(copy, 'utf8')).toBe('external');
  expect(await readFile(original, 'utf8')).toBe('changed source');
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('blocks a same-file selection in Save As and Extract Pages before writing', async () => {
  const { doc, original, copy, fileData, incremental, begin, pick } = await openPdf();
  await link(original, copy);
  draw(doc);
  expect(await saveActiveDocumentAs()).toBe(false);
  expect(await pageActions.extractPagesToFile([0])).toBe(false);
  expect(pick).toHaveBeenCalledTimes(2);
  expect(incremental).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  expect((await readFile(original)).equals(fileData)).toBe(true);
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('can rescue the open copy after the source disappears', async () => {
  const { doc, original, copy, begin } = await openPdf();
  draw(doc);
  await rm(original);
  expect(await saveActiveDocument()).toBe(false);
  expect(await saveActiveDocumentAs()).toBe(true);
  expect(begin).toHaveBeenCalledOnce();
  await checkPages(copy, [401, 402, 403], true);
  await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(isDocumentDirty(doc.id)).toBe(true);
});

it('rescues the open copy via Save As over a verified different existing target when source folder is missing', async () => {
  dir = await mkdtemp(join(tmpdir(), 'veditor-missing-src-dir-'));
  const srcDir = join(dir, 'gone-drive');
  const destDir = join(dir, 'local-dir');
  await mkdir(srcDir);
  await mkdir(destDir);
  const original = join(srcDir, 'original.pdf');
  const existingCopy = join(destDir, 'copy.pdf');

  const srcPdf = await PDFDocument.create();
  srcPdf.addPage([401, 500]);
  srcPdf.addPage([402, 500]);
  const fileData = await srcPdf.save();
  await writeFile(original, fileData);

  const oldDestPdf = await PDFDocument.create();
  oldDestPdf.addPage([600, 700]);
  const oldDestBytes = await oldDestPdf.save();
  await writeFile(existingCopy, oldDestBytes);

  const doc: DocumentSession = {
    fileData, diskRevision: await pdfRevision(fileData), nativeFilePath: original,
    id: dir, name: 'original.pdf', pageCount: 2, bookmarks: [], annotations: {},
    layers: {}, activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 1,
    pages: [401, 402].map((width, i) => ({
      pageIndex: i, pageNumber: i + 1, width, height: 500,
      originalWidth: width, originalHeight: 500, rotation: 0
    }))
  };

  const registry = createAtomicWriteSessionRegistry();
  const begin = vi.fn(async (target: string, revision?: string, options?: object, size?: number) => {
    try {
      return await registry.begin(null, () => createAtomicPdfWriteStream(target, revision, options, size));
    } catch (error) {
      return writeFailure(error);
    }
  });
  const incBegin = vi.fn(async (
    srcPath: string, destPath: string, expectedRev?: string, srcRev?: string, options?: object, deltaSize?: number
  ) => {
    try {
      return await registry.begin(null, () =>
        createAtomicPdfIncrementalWriteStream(srcPath, destPath, expectedRev, srcRev, options, deltaSize)
      );
    } catch (error) {
      return writeFailure(error);
    }
  });

  vi.stubGlobal('document', { getElementById: () => null, body: { classList: { contains: () => false } } });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux', verifiesPdfRevision: true, readFile,
      savePdfDialog: async (_name: string, sourcePath?: string) => {
        try {
          return { path: existingCopy, destinationState: await captureDestinationState(existingCopy, sourcePath) };
        } catch (error) {
          return writeFailure(error);
        }
      },
      writeFileIncrementalBegin: incBegin,
      writeFileBegin: begin,
      writeFileChunk: (id: string, bytes: Uint8Array) => registry.writeChunk(id, bytes),
      writeFileCommit: (id: string) => registry.commit(id),
      writeFileAbort: (id: string) => registry.abort(id)
    }
  });

  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);
  draw(doc);

  // Remove the entire source folder before Save As over the existing destination.
  await rm(srcDir, { recursive: true, force: true });
  expect(await saveActiveDocumentAs()).toBe(true);
  expect(incBegin).toHaveBeenCalledOnce();
  expect(begin).toHaveBeenCalledOnce();
  await checkPages(existingCopy, [401, 402], true);
  expect((await readFile(join(destDir, '.copy.pdf.veditor.bak'))).equals(oldDestBytes)).toBe(true);
  expect((await readdir(destDir)).filter(f => f.endsWith('.tmp'))).toEqual([]);
});

it('streams large Electron incremental deltas in bounded 2 MiB chunks and cleans up on mid-stream failure', async () => {
  dir = await mkdtemp(join(tmpdir(), 'veditor-inc-chunks-'));
  const original = join(dir, 'large.pdf');
  const copy = join(dir, 'large-copy.pdf');
  const baseBytes = new TextEncoder().encode('%PDF-1.7\nbase-content\n%%EOF');
  await writeFile(original, baseBytes);
  const rev0 = await pdfRevision(baseBytes);

  const registry = createAtomicWriteSessionRegistry();
  const seenChunks: Array<{ byteLength: number; bufferLength: number }> = [];
  let failChunkNumber = 0;
  let chunkCall = 0;

  const incBegin = vi.fn(async (
    srcPath: string, destPath: string, expectedRev?: string, srcRev?: string, options?: object, deltaSize?: number
  ) => {
    try {
      return await registry.begin(null, () =>
        createAtomicPdfIncrementalWriteStream(srcPath, destPath, expectedRev, srcRev, options, deltaSize)
      );
    } catch (error) {
      return writeFailure(error);
    }
  });
  const writeChunk = vi.fn(async (id: string, bytes: Uint8Array) => {
    chunkCall++;
    seenChunks.push({ byteLength: bytes.byteLength, bufferLength: bytes.buffer.byteLength });
    if (failChunkNumber > 0 && chunkCall === failChunkNumber) {
      return { ok: false, code: 'ENOSPC', error: 'Disk full' };
    }
    return registry.writeChunk(id, bytes);
  });
  const commit = vi.fn((id: string) => registry.commit(id));
  const abort = vi.fn((id: string) => registry.abort(id));

  vi.stubGlobal('window', {
    __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux', verifiesPdfRevision: true,
      writeFileIncrementalBegin: incBegin,
      writeFileChunk: writeChunk,
      writeFileCommit: commit,
      writeFileAbort: abort
    }
  });

  // 1. 4.5 MiB delta sliced out of a larger backing ArrayBuffer must arrive in 3 bounded <= 2 MiB buffers.
  const backing = new Uint8Array(6 * 1024 * 1024);
  for (let i = 0; i < backing.length; i += 4096) backing[i] = (i >> 12) & 0xff;
  const delta = backing.subarray(512 * 1024, 512 * 1024 + (4 * 1024 * 1024 + 512 * 1024));

  const res = await nativeWriteFileIncremental({
    sourcePath: original,
    sourceRevision: rev0,
    baseSize: baseBytes.byteLength,
    deltaBytes: delta
  });
  expect(res.ok).toBe(true);
  expect(seenChunks).toHaveLength(3);
  for (const c of seenChunks) {
    expect(c.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(c.bufferLength).toBe(c.byteLength);
  }
  const disk = await readFile(original);
  expect(disk.byteLength).toBe(baseBytes.byteLength + delta.byteLength);
  expect(res.revision).toBe(await pdfRevision(disk));
  expect((await readFile(join(dir, '.large.pdf.veditor.bak'))).equals(baseBytes)).toBe(true);
  expect((await readdir(dir)).filter(f => f.endsWith('.tmp'))).toEqual([]);

  // 2. Empty delta in-place save completes in begin with zero chunk transfers.
  const noopRes = await nativeWriteFileIncremental({
    sourcePath: original,
    sourceRevision: res.revision!,
    baseSize: disk.byteLength,
    deltaBytes: new Uint8Array(0)
  });
  expect(noopRes).toEqual({ ok: true, revision: res.revision });

  // 3. Mid-stream chunk failure aborts cleanly, preserves original/backup, and releases the lock.
  seenChunks.length = 0;
  chunkCall = 0;
  failChunkNumber = 2;
  const failed = await nativeWriteFileIncremental({
    sourcePath: original,
    sourceRevision: res.revision!,
    baseSize: disk.byteLength,
    deltaBytes: delta
  });
  expect(failed.ok).toBe(false);
  expect(failed.code).toBe('ENOSPC');
  expect(abort).toHaveBeenCalledOnce();
  expect((await readFile(original)).equals(disk)).toBe(true);
  expect((await readFile(join(dir, '.large.pdf.veditor.bak'))).equals(baseBytes)).toBe(true);
  expect((await readdir(dir)).filter(f => f.endsWith('.tmp'))).toEqual([]);

  // 4. Subsequent Save As copy after failed chunk succeeds (lock was released).
  failChunkNumber = 0;
  const copyState = await captureDestinationState(copy, original);
  const copyRes = await nativeWriteFileIncremental({
    sourcePath: original,
    sourceRevision: res.revision!,
    baseSize: disk.byteLength,
    deltaBytes: new TextEncoder().encode('\n%copy-tail'),
    copy: { path: copy, destinationState: copyState }
  });
  expect(copyRes.ok).toBe(true);
  expect((await readFile(copy)).byteLength).toBe(disk.byteLength + 11);
  expect((await readdir(dir)).filter(f => f.endsWith('.tmp'))).toEqual([]);
});
