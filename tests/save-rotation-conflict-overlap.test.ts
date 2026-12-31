import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '../src/core/store';
import { history } from '../src/core/history';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import { pdfExporter } from '../src/io/export-pdf';
import { pdfRevision, resolveNativeOpen } from '../src/io/pdf-revision';
import { getDocumentSession, saveDocumentSession } from '../src/io/storage';
import type { SaveAsOptions } from '../src/ui/components/save-as-dialog';

let pendingSaveAsOpts: SaveAsOptions | null = null;

vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: (cfg: { onSubmit: (opts: SaveAsOptions) => Promise<void>; onClose: () => void }) => {
    if (!pendingSaveAsOpts) {
      cfg.onClose();
      return;
    }
    void cfg.onSubmit(pendingSaveAsOpts);
  },
}));

import {
  captureSavedSnapshot,
  clearDiscardedFlag,
  discardDocumentChanges,
  flushPendingSessionSave,
  forgetFileHandle,
  forgetSavedSnapshot,
  isDocumentDirty,
  rememberFileHandle,
  saveActiveDocument,
  saveActiveDocumentAs,
  waitForActiveSaves,
} from '../src/io/save';

const {
  captureDestinationState,
  createAtomicPdfWriteStream,
  writePdfIncrementally,
  writeFailure,
} = createRequire(import.meta.url)('../electron/atomic-write.cjs');

const tempDirs: string[] = [];
const activeDocIds: string[] = [];

afterEach(async () => {
  pendingSaveAsOpts = null;
  await waitForActiveSaves();
  await flushPendingSessionSave();
  for (const id of activeDocIds.splice(0)) {
    forgetFileHandle(id);
    forgetSavedSnapshot(id);
    clearDiscardedFlag(id);
    history.removeDocument(id);
  }
  store.closeAllDocumentTabs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function defaultSaveAsOpts(overrides: Partial<SaveAsOptions> = {}): SaveAsOptions {
  return {
    format: 'pdf',
    filename: 'copy.pdf',
    flatten: false,
    dpi: 150,
    darkMode: false,
    readingTint: 'normal',
    ...overrides,
  };
}

function makePen(
  id: string,
  points: Array<{ x: number; y: number }> = [{ x: 440, y: 10 }, { x: 460, y: 20 }],
  strokeWidth = 3
): PenAnnotation {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    id,
    pageIndex: 0,
    type: 'pen',
    layerId: 'default',
    points: points.map((p) => ({ x: p.x, y: p.y, pressure: 0.5 })),
    box: {
      x: minX,
      y: minY,
      width: Math.max(1, Math.max(...xs) - minX),
      height: Math.max(1, Math.max(...ys) - minY),
    },
    color: '#111827',
    strokeWidth,
    opacity: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

async function makePdfBytes(widths: number[] = [401], height = 500): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  for (const w of widths) pdf.addPage([w, height]);
  return await pdf.save();
}

function extractInkAnnotations(pdfDoc: PDFDocument, pageIndex = 0): Array<{
  nm?: string;
  inkCoords: number[];
  borderWidth?: number;
}> {
  const page = pdfDoc.getPage(pageIndex);
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return [];
  const out: Array<{ nm?: string; inkCoords: number[]; borderWidth?: number }> = [];
  for (let i = 0; i < annots.size(); i++) {
    const dict = pdfDoc.context.lookup(annots.get(i));
    if (!(dict instanceof PDFDict)) continue;
    const subtype = dict.lookup(PDFName.of('Subtype'));
    if (subtype !== PDFName.of('Ink')) continue;
    const nmObj = dict.lookup(PDFName.of('NM')) as any;
    const nm = typeof nmObj?.decodeText === 'function' ? nmObj.decodeText() : undefined;
    const inkList = dict.lookup(PDFName.of('InkList'));
    const coords: number[] = [];
    if (inkList instanceof PDFArray && inkList.size() > 0) {
      const firstPath = pdfDoc.context.lookup(inkList.get(0));
      if (firstPath instanceof PDFArray) {
        for (let k = 0; k < firstPath.size(); k++) {
          const n = pdfDoc.context.lookup(firstPath.get(k));
          if (n instanceof PDFNumber) coords.push(n.asNumber());
        }
      }
    }
    const bs = dict.lookup(PDFName.of('BS'));
    let borderWidth: number | undefined;
    if (bs instanceof PDFDict) {
      const w = bs.lookup(PDFName.of('W'));
      if (w instanceof PDFNumber) borderWidth = w.asNumber();
    }
    out.push({ nm, inkCoords: coords, borderWidth });
  }
  return out;
}

function makeMemoryHandle(
  name: string,
  initial: Uint8Array = new Uint8Array(0),
  hooks?: {
    onCreateWritable?: (setExternal: (bytes: Uint8Array) => void) => void | Promise<void>;
    onBeforeWrite?: (setExternal: (bytes: Uint8Array) => void) => void | Promise<void>;
  }
) {
  let committed = initial.slice();
  const setExternal = (bytes: Uint8Array) => {
    committed = bytes.slice();
  };
  const writables: Array<{
    write: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
  }> = [];

  const handle: any = {
    name,
    isSameEntry: vi.fn(async (other: any) => other === handle),
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    getFile: vi.fn(async () => new Blob([committed], { type: 'application/pdf' })),
    createWritable: vi.fn(async () => {
      await hooks?.onCreateWritable?.(setExternal);
      const staged: Uint8Array[] = [];
      let aborted = false;
      const w = {
        write: vi.fn(async (chunk: Uint8Array | Blob) => {
          await hooks?.onBeforeWrite?.(setExternal);
          if (chunk instanceof Blob) staged.push(new Uint8Array(await chunk.arrayBuffer()));
          else staged.push(chunk.slice());
        }),
        close: vi.fn(async () => {
          if (aborted) return;
          const total = staged.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of staged) {
            merged.set(c, off);
            off += c.byteLength;
          }
          committed = merged;
        }),
        abort: vi.fn(async () => {
          aborted = true;
          staged.length = 0;
        }),
      };
      writables.push(w);
      return w;
    }),
  };

  return { handle, writables, readCommitted: () => committed, setExternal };
}

function stubDom(extraWindow: Record<string, unknown> = {}) {
  vi.stubGlobal('document', {
    getElementById: () => null,
    body: { classList: { contains: () => false }, appendChild: () => {}, removeChild: () => {} },
    createElement: () => ({ click: () => {}, href: '', download: '' }),
  });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    ...extraWindow,
  });
}

async function openElectronDoc(widths: number[] = [401]) {
  const dir = await mkdtemp(join(tmpdir(), 'veditor-audit-reg-'));
  tempDirs.push(dir);
  const original = join(dir, 'original.pdf');
  const copy = join(dir, 'copy.pdf');
  const fileData = await makePdfBytes(widths, 500);
  await writeFile(original, fileData);

  const doc: DocumentSession = {
    id: dir,
    name: 'original.pdf',
    fileData,
    diskRevision: await pdfRevision(fileData),
    nativeFilePath: original,
    pageCount: widths.length,
    pages: widths.map((width, i) => ({
      pageIndex: i,
      pageNumber: i + 1,
      width,
      height: 500,
      originalWidth: width,
      originalHeight: 500,
      rotation: 0,
    })),
    bookmarks: [],
    userBookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 100,
    lastSavedAt: 100,
    lastModifiedAt: 100,
  };
  activeDocIds.push(doc.id);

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

  stubDom({
    __VEDITOR_ELECTRON__: {
      isElectron: true,
      platform: 'linux',
      verifiesPdfRevision: true,
      readFile,
      savePdfDialog: pick,
      writeFileIncremental: incremental,
      writeFileBegin: begin,
      writeFileChunk: async (_id: string, bytes: Uint8Array) => {
        await stream.writeChunk(bytes);
        return true;
      },
      writeFileCommit: () => stream.commit().catch(writeFailure),
      writeFileAbort: () => stream.abort(),
    },
  });

  store.setActiveDocument(doc);
  history.switchDocument(doc.id);
  captureSavedSnapshot(doc);
  return { doc, dir, original, copy, fileData, incremental, begin, pick };
}

describe('Section 4: Rotated page ink coordinates, Library reopen, and no double rotation', () => {
  it('Electron Save matches Save As for ink on a 90°-rotated page, avoids double rotation across re-save/autosave/reopen, and clears rotation cleanly', async () => {
    const { doc, original, copy } = await openElectronDoc([401]);

    // Rotate 90° clockwise (visual page becomes 500x401) and draw near right edge x=440 (>401)
    store.rotatePage(0, 90);
    doc.annotations = { 0: [makePen('rot-ink-1', [{ x: 440, y: 10 }, { x: 460, y: 20 }])] };
    doc.lastModifiedAt = 200;

    expect(await saveActiveDocument()).toBe(true);
    expect(isDocumentDirty(doc.id)).toBe(false);

    pendingSaveAsOpts = defaultSaveAsOpts({ filename: 'copy.pdf' });
    expect(await saveActiveDocumentAs()).toBe(true);

    const savedPdf = await PDFDocument.load(await readFile(original));
    const saveAsPdf = await PDFDocument.load(await readFile(copy));
    expect(savedPdf.getPage(0).getRotation().angle).toBe(90);
    expect(saveAsPdf.getPage(0).getRotation().angle).toBe(90);

    const savedInks = extractInkAnnotations(savedPdf);
    const saveAsInks = extractInkAnnotations(saveAsPdf);
    expect(savedInks).toHaveLength(1);
    expect(saveAsInks).toHaveLength(1);
    // screenToPdfPoint(440, 10, 401, 500, 90) => [10, 440] (inside [0..401] x [0..500])
    expect(savedInks[0].inkCoords).toEqual(saveAsInks[0].inkCoords);
    expect(savedInks[0].inkCoords[0]).toBeCloseTo(10, 2);
    expect(savedInks[0].inkCoords[1]).toBeCloseTo(440, 2);
    expect(savedInks[0].inkCoords[0]).toBeLessThanOrEqual(401);

    // Second Save in the same session with another stroke must NOT double-rotate to 180°
    doc.annotations[0].push(makePen('rot-ink-2', [{ x: 470, y: 30 }, { x: 480, y: 40 }]));
    doc.lastModifiedAt = 300;
    expect(await saveActiveDocument()).toBe(true);

    // Trigger an autosave immediately (coalescing/reusing baked bytes) before flushing
    doc.annotations[0].push(makePen('rot-ink-unsaved', [{ x: 420, y: 50 }, { x: 430, y: 60 }]));
    doc.lastModifiedAt = 350;
    await saveDocumentSession(doc, { includeBytes: false });
    await flushPendingSessionSave();

    const savedAfterSecond = await PDFDocument.load(await readFile(original));
    expect(savedAfterSecond.getPage(0).getRotation().angle).toBe(90);
    expect(extractInkAnnotations(savedAfterSecond)).toHaveLength(2);

    // Reopen from disk + IndexedDB: baked bytes have /Rotate=90 so restored user rotation must be 0 (no double rotation)
    const stored = await getDocumentSession(doc.id);
    expect(stored).toBeDefined();
    expect(stored!.pageRotations).toBeUndefined();
    const diskBytes = new Uint8Array(await readFile(original));
    const opened = await resolveNativeOpen(diskBytes, stored);
    expect(opened.resume?.pageRotations).toBeUndefined();
    expect((await PDFDocument.load(opened.bytes)).getPage(0).getRotation().angle).toBe(90);
    expect(opened.resume?.annotations[0]).toHaveLength(3);

    // Rotate back to 0° and save: disk & IndexedDB must clear baked rotation cleanly
    store.setPageRotationsForDoc(doc.id, {});
    doc.lastModifiedAt = 400;
    expect(await saveActiveDocument()).toBe(true);
    await flushPendingSessionSave();
    expect((await PDFDocument.load(await readFile(original))).getPage(0).getRotation().angle).toBe(0);
    const storedCleared = await getDocumentSession(doc.id);
    expect(storedCleared?.pageRotations).toBeUndefined();
  });

  it('Browser Save matches Save As for ink on a 90°-rotated page with no double rotation', async () => {
    const baseBytes = await makePdfBytes([401], 500);
    const origFs = makeMemoryHandle('source.pdf', baseBytes);
    const copyFs = makeMemoryHandle('copy.pdf');
    stubDom({ showSaveFilePicker: vi.fn(async () => copyFs.handle) });

    const doc: DocumentSession = {
      id: 'browser-rot-save',
      name: 'source.pdf',
      fileData: baseBytes,
      diskRevision: await pdfRevision(baseBytes),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 100,
      lastModifiedAt: 100,
    };
    activeDocIds.push(doc.id);
    rememberFileHandle(doc.id, origFs.handle);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);

    store.rotatePage(0, 90);
    doc.annotations = { 0: [makePen('b-rot-1', [{ x: 440, y: 10 }, { x: 460, y: 20 }])] };
    doc.lastModifiedAt = 200;

    expect(await saveActiveDocument()).toBe(true);
    pendingSaveAsOpts = defaultSaveAsOpts({ filename: 'copy.pdf' });
    expect(await saveActiveDocumentAs()).toBe(true);

    const savedPdf = await PDFDocument.load(origFs.readCommitted());
    const copyPdf = await PDFDocument.load(copyFs.readCommitted());
    expect(savedPdf.getPage(0).getRotation().angle).toBe(90);
    expect(copyPdf.getPage(0).getRotation().angle).toBe(90);
    expect(extractInkAnnotations(savedPdf)[0].inkCoords).toEqual(extractInkAnnotations(copyPdf)[0].inkCoords);

    // Second Save stays at 90°
    doc.annotations[0].push(makePen('b-rot-2', [{ x: 450, y: 30 }, { x: 465, y: 40 }]));
    doc.lastModifiedAt = 300;
    expect(await saveActiveDocument()).toBe(true);
    expect((await PDFDocument.load(origFs.readCommitted())).getPage(0).getRotation().angle).toBe(90);
  });

  it('Internal Library-only PDF persists 90° rotation across Save, IndexedDB reopen, re-save, and Save As without double rotation', async () => {
    const baseBytes = await makePdfBytes([401], 500);
    const copyFs = makeMemoryHandle('library-export.pdf');
    stubDom({ showSaveFilePicker: vi.fn(async () => copyFs.handle) });

    const doc: DocumentSession = {
      id: 'library-only-rot-doc',
      name: 'LibraryNote.pdf',
      fileData: baseBytes,
      fromLibrary: true,
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 100,
      lastModifiedAt: 100,
    };
    activeDocIds.push(doc.id);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);

    store.rotatePage(0, 90);
    doc.annotations = { 0: [makePen('lib-ink-1', [{ x: 440, y: 10 }, { x: 460, y: 20 }])] };
    doc.lastModifiedAt = 250;

    expect(await saveActiveDocument()).toBe(true);
    expect(isDocumentDirty(doc.id)).toBe(false);

    // Close completely and reopen from IndexedDB
    store.closeDocumentTab(doc.id);
    expect(store.getPageRotationsForDoc(doc.id)).toEqual({});

    const reopened = await getDocumentSession(doc.id);
    expect(reopened).toBeDefined();
    expect(reopened!.pageRotations).toEqual({ 0: 90 });
    expect(reopened!.lastModifiedAt).toBe(reopened!.lastSavedAt);
    expect((await PDFDocument.load(reopened!.fileData!)).getPage(0).getRotation().angle).toBe(0);

    store.setActiveDocument(reopened!);
    captureSavedSnapshot(reopened!);
    expect(store.pageRotations).toEqual({ 0: 90 });
    expect(isDocumentDirty(reopened!.id)).toBe(false);

    // Re-saving in Library keeps single 90° angle and unrotated base bytes
    reopened!.annotations[0].push(makePen('lib-ink-2', [{ x: 455, y: 25 }, { x: 470, y: 35 }]));
    reopened!.lastModifiedAt = 300;
    expect(await saveActiveDocument()).toBe(true);

    const reopenedAgain = await getDocumentSession(doc.id);
    expect(reopenedAgain?.pageRotations).toEqual({ 0: 90 });
    expect((await PDFDocument.load(reopenedAgain!.fileData!)).getPage(0).getRotation().angle).toBe(0);

    // Exporting reopened Library doc via Save As bakes single 90° with exact rotated ink coords
    pendingSaveAsOpts = defaultSaveAsOpts({ filename: 'library-export.pdf' });
    expect(await saveActiveDocumentAs()).toBe(true);

    const exportedPdf = await PDFDocument.load(copyFs.readCommitted());
    expect(exportedPdf.getPage(0).getRotation().angle).toBe(90);
    const inks = extractInkAnnotations(exportedPdf);
    expect(inks).toHaveLength(2);
    expect(inks[0].inkCoords[0]).toBeCloseTo(10, 2);
    expect(inks[0].inkCoords[1]).toBeCloseTo(440, 2);
  });

  it('Discard after a rotated Save reverts in-memory rotation and IndexedDB without double rotation', async () => {
    const { doc, original } = await openElectronDoc([401]);

    store.rotatePage(0, 90);
    doc.annotations = { 0: [makePen('kept-stroke')] };
    doc.lastModifiedAt = 200;
    expect(await saveActiveDocument()).toBe(true);
    await flushPendingSessionSave();

    // Unsaved second rotation + stroke
    store.rotatePage(0, 90);
    expect(store.pageRotations).toEqual({ 0: 180 });
    doc.annotations[0].push(makePen('discarded-stroke'));
    doc.lastModifiedAt = 300;

    expect(await discardDocumentChanges(doc.id)).toBe(true);
    expect(store.pageRotations).toEqual({ 0: 90 });
    expect(doc.annotations[0]).toHaveLength(1);
    expect(isDocumentDirty(doc.id)).toBe(false);

    const stored = await getDocumentSession(doc.id);
    expect(stored?.pageRotations).toBeUndefined();
    expect((await PDFDocument.load(stored!.fileData!)).getPage(0).getRotation().angle).toBe(90);
    expect((await PDFDocument.load(await readFile(original))).getPage(0).getRotation().angle).toBe(90);
  });

  it('coalescing a live autosave into a pending rotated Save keeps baked bytes and avoids double rotation', async () => {
    const unrotatedBytes = await makePdfBytes([401], 500);
    const rotatedPdf = await PDFDocument.load(unrotatedBytes);
    rotatedPdf.getPage(0).setRotation(degrees(90));
    const bakedBytes = await rotatedPdf.save();

    const doc: DocumentSession = {
      id: 'coalesced-rot-autosave',
      name: 'coalesced.pdf',
      fileData: unrotatedBytes,
      nativeFilePath: '/tmp/coalesced.pdf',
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: { 0: [makePen('s1')] },
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 200,
      lastModifiedAt: 200,
    };
    activeDocIds.push(doc.id);
    store.setActiveDocument(doc);
    store.setPageRotationsForDoc(doc.id, { 0: 90 });

    // Enqueue rotated Save persist with baked bytes, then immediately coalesce a live autosave
    const rotatedSnapshot: DocumentSession = { ...doc, fileData: bakedBytes, pageRotations: undefined };
    const p1 = saveDocumentSession(rotatedSnapshot, {
      includeBytes: true,
      bakedPageRotations: { 0: 90 },
      rethrowOnError: true,
    });
    doc.annotations[0].push(makePen('s2'));
    doc.lastModifiedAt = 250;
    const p2 = saveDocumentSession(doc, { includeBytes: false, rethrowOnError: true });
    await Promise.all([p1, p2]);

    const stored = await getDocumentSession(doc.id);
    expect(stored).toBeDefined();
    expect(stored!.pageRotations).toBeUndefined();
    expect(stored!.annotations[0]).toHaveLength(2);
    expect((await PDFDocument.load(stored!.fileData!)).getPage(0).getRotation().angle).toBe(90);

    // Explicitly clearing baked rotation when returning to 0° must not leave stale baked offset
    store.setPageRotationsForDoc(doc.id, {});
    doc.lastModifiedAt = 300;
    await saveDocumentSession(
      { ...doc, fileData: unrotatedBytes, lastSavedAt: 300, pageRotations: undefined },
      { includeBytes: true, bakedPageRotations: null, rethrowOnError: true }
    );
    doc.lastModifiedAt = 350;
    await saveDocumentSession(doc, { includeBytes: false, rethrowOnError: true });

    const storedReset = await getDocumentSession(doc.id);
    expect(storedReset?.pageRotations).toBeUndefined();
    expect((await PDFDocument.load(storedReset!.fileData!)).getPage(0).getRotation().angle).toBe(0);
  });
});

describe('Section 7: Browser destination change detection after picker (fast & full)', () => {
  it.each([
    { label: 'new empty target overwritten externally', existingInitial: false },
    { label: 'existing target modified externally', existingInitial: true },
  ])('fast incremental browser Save As aborts when $label after picker', async ({ existingInitial }) => {
    const srcBytes = await makePdfBytes([401], 500);
    const oldDestBytes = existingInitial ? await makePdfBytes([350], 500) : new Uint8Array(0);
    const externalTwoPageBytes = await makePdfBytes([500, 600], 500);

    const destFs = makeMemoryHandle('dest.pdf', oldDestBytes, {
      onCreateWritable: (setExternal) => {
        // External program writes a 2-page PDF between picker selection and commit
        setExternal(externalTwoPageBytes);
      },
    });
    stubDom({ showSaveFilePicker: vi.fn(async () => destFs.handle) });
    const exportSpy = vi.spyOn(pdfExporter, 'exportPDF');

    const doc: DocumentSession = {
      id: `browser-conflict-fast-${existingInitial}`,
      name: 'source.pdf',
      fileData: srcBytes,
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 100,
      lastModifiedAt: 100,
    };
    activeDocIds.push(doc.id);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);
    doc.annotations = { 0: [makePen('p1', [{ x: 10, y: 10 }, { x: 30, y: 30 }])] };
    doc.lastModifiedAt = 200;

    pendingSaveAsOpts = defaultSaveAsOpts({ filename: 'dest.pdf', flatten: false });
    expect(await saveActiveDocumentAs()).toBe(false);

    // Must have used the fast incremental path (no full exportPDF) and aborted cleanly
    expect(exportSpy).not.toHaveBeenCalled();
    expect(destFs.writables).toHaveLength(1);
    expect(destFs.writables[0].abort).toHaveBeenCalledOnce();
    expect(destFs.writables[0].close).not.toHaveBeenCalled();

    // External 2-page destination must remain completely intact
    const preserved = await PDFDocument.load(destFs.readCommitted());
    expect(preserved.getPageCount()).toBe(2);
    expect(preserved.getPages().map((p) => p.getWidth())).toEqual([500, 600]);
  });

  it.each([
    { label: 'new empty target overwritten externally', existingInitial: false },
    { label: 'existing target modified externally', existingInitial: true },
  ])('full export browser Save As aborts when $label after picker', async ({ existingInitial }) => {
    const srcBytes = await makePdfBytes([401], 500);
    const oldDestBytes = existingInitial ? await makePdfBytes([350], 500) : new Uint8Array(0);
    const externalTwoPageBytes = await makePdfBytes([500, 600], 500);

    const destFs = makeMemoryHandle('dest-flat.pdf', oldDestBytes, {
      onBeforeWrite: (setExternal) => {
        setExternal(externalTwoPageBytes);
      },
    });
    stubDom({ showSaveFilePicker: vi.fn(async () => destFs.handle) });
    const exportSpy = vi.spyOn(pdfExporter, 'exportPDF');

    const doc: DocumentSession = {
      id: `browser-conflict-full-${existingInitial}`,
      name: 'source.pdf',
      fileData: srcBytes,
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: { 0: [makePen('p1', [{ x: 10, y: 10 }, { x: 30, y: 30 }])] },
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 100,
      lastModifiedAt: 200,
    };
    activeDocIds.push(doc.id);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);

    pendingSaveAsOpts = defaultSaveAsOpts({ filename: 'dest-flat.pdf', flatten: true });
    expect(await saveActiveDocumentAs()).toBe(false);

    // Must have exercised full exportPDF path and aborted before closing writable
    expect(exportSpy).toHaveBeenCalledOnce();
    expect(destFs.writables).toHaveLength(1);
    expect(destFs.writables[0].abort).toHaveBeenCalledOnce();
    expect(destFs.writables[0].close).not.toHaveBeenCalled();

    const preserved = await PDFDocument.load(destFs.readCommitted());
    expect(preserved.getPageCount()).toBe(2);
    expect(preserved.getPages().map((p) => p.getWidth())).toEqual([500, 600]);
  });

  it('first-time browser Save via picker also aborts if destination changes before commit', async () => {
    const srcBytes = await makePdfBytes([401], 500);
    const externalTwoPageBytes = await makePdfBytes([500, 600], 500);
    const destFs = makeMemoryHandle('first-save.pdf', new Uint8Array(0), {
      onCreateWritable: (setExternal) => setExternal(externalTwoPageBytes),
    });
    stubDom({ showSaveFilePicker: vi.fn(async () => destFs.handle) });

    const doc: DocumentSession = {
      id: 'browser-first-save-conflict',
      name: 'unsaved.pdf',
      fileData: srcBytes,
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 401, height: 500, originalWidth: 401, originalHeight: 500, rotation: 0 }],
      bookmarks: [],
      userBookmarks: [],
      annotations: { 0: [makePen('p1', [{ x: 10, y: 10 }, { x: 25, y: 25 }])] },
      layers: {},
      activePageIndex: 0,
      createdAt: 100,
      lastSavedAt: 100,
      lastModifiedAt: 200,
    };
    activeDocIds.push(doc.id);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);

    expect(await saveActiveDocument()).toBe(false);
    expect(isDocumentDirty(doc.id)).toBe(true);
    expect(destFs.writables).toHaveLength(1);
    expect(destFs.writables[0].abort).toHaveBeenCalledOnce();
    expect((await PDFDocument.load(destFs.readCommitted())).getPageCount()).toBe(2);
  });
});

describe('P2 Overlap: Queued overlapping saves with newer edits & error safety', () => {
  it('queues a second write when a newer edit arrives during an active save (including same-ms and subtle field edits)', async () => {
    const { doc, original, incremental } = await openElectronDoc([401]);

    doc.annotations = { 0: [makePen('s1', [{ x: 10, y: 10 }, { x: 20, y: 20 }], 3)] };
    doc.lastModifiedAt = 500;

    let releaseFirstWrite!: () => void;
    let firstWriteEntered!: () => void;
    const firstEntered = new Promise<void>((r) => { firstWriteEntered = r; });
    const firstGate = new Promise<void>((r) => { releaseFirstWrite = r; });

    incremental.mockImplementationOnce(async (...args: any[]) => {
      firstWriteEntered();
      await firstGate;
      return writePdfIncrementally(...args).catch(writeFailure);
    });

    const p1 = saveActiveDocument();
    await firstEntered;

    // Add a second stroke in the exact same timestamp (500) and trigger a second Save while #1 is in flight
    doc.annotations[0].push(makePen('s2', [{ x: 40, y: 40 }, { x: 60, y: 60 }], 4));
    const p2 = saveActiveDocument();

    releaseFirstWrite();
    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(incremental).toHaveBeenCalledTimes(2);
    expect(isDocumentDirty(doc.id)).toBe(false);

    const diskAfterTwo = await PDFDocument.load(await readFile(original));
    expect(extractInkAnnotations(diskAfterTwo)).toHaveLength(2);

    // Now test a subtle non-sampled field mutation (strokeWidth only, same lastModifiedAt) during an active save
    let releaseThirdWrite!: () => void;
    let thirdWriteEntered!: () => void;
    const thirdEntered = new Promise<void>((r) => { thirdWriteEntered = r; });
    const thirdGate = new Promise<void>((r) => { releaseThirdWrite = r; });

    incremental.mockImplementationOnce(async (...args: any[]) => {
      thirdWriteEntered();
      await thirdGate;
      return writePdfIncrementally(...args).catch(writeFailure);
    });

    (doc.annotations[0][0] as PenAnnotation).strokeWidth = 5;
    doc.lastModifiedAt = 600;
    const p3 = saveActiveDocument();
    await thirdEntered;

    // Mutate only strokeWidth in place without changing lastModifiedAt
    (doc.annotations[0][0] as PenAnnotation).strokeWidth = 9;
    const p4 = saveActiveDocument();

    releaseThirdWrite();
    const [ok3, ok4] = await Promise.all([p3, p4]);
    expect(ok3).toBe(true);
    expect(ok4).toBe(true);
    expect(incremental).toHaveBeenCalledTimes(4);
    expect(isDocumentDirty(doc.id)).toBe(false);

    const diskAfterWidthEdit = await PDFDocument.load(await readFile(original));
    const s1 = extractInkAnnotations(diskAfterWidthEdit).find((a) => a.nm === 's1');
    expect(s1?.borderWidth).toBe(9);
  });

  it('deduplicates overlapping Save calls when no newer edits occurred', async () => {
    const { doc, incremental } = await openElectronDoc([401]);
    doc.annotations = { 0: [makePen('s1', [{ x: 10, y: 10 }, { x: 20, y: 20 }])] };
    doc.lastModifiedAt = 500;

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const entered = new Promise<void>((r) => { enteredWrite = r; });
    const gate = new Promise<void>((r) => { releaseWrite = r; });

    incremental.mockImplementationOnce(async (...args: any[]) => {
      enteredWrite();
      await gate;
      return writePdfIncrementally(...args).catch(writeFailure);
    });

    const p1 = saveActiveDocument();
    await entered;
    const p2 = saveActiveDocument();
    releaseWrite();

    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(incremental).toHaveBeenCalledTimes(1);
    expect(isDocumentDirty(doc.id)).toBe(false);
  });

  it('resolves current save promise as false and clears active lock if an unexpected error throws before saveRequestedDocument try', async () => {
    const { doc } = await openElectronDoc([401]);
    doc.annotations = { 0: [makePen('s1', [{ x: 10, y: 10 }, { x: 20, y: 20 }])] };
    doc.lastModifiedAt = 500;

    // Force showSaveLoadingOverlay (called before saveRequestedDocument's try block) to throw once
    let shouldThrow = true;
    vi.stubGlobal('document', {
      getElementById: () => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('Unexpected DOM failure');
        }
        return null;
      },
      body: { classList: { contains: () => false }, appendChild: () => {}, removeChild: () => {} },
      createElement: () => ({ click: () => {}, href: '', download: '' }),
    });

    const ok = await saveActiveDocument();
    expect(ok).toBe(false);
    await waitForActiveSaves(doc.id);

    // Subsequent save must succeed cleanly (no stuck manualWrites lock)
    expect(await saveActiveDocument()).toBe(true);
    expect(isDocumentDirty(doc.id)).toBe(false);
  });
});

it('keeps the last successful save isolated from subsequent strokes after repeated writes', async () => {
  const { doc, original } = await openElectronDoc([401, 401]);
  doc.annotations = { 0: [makePen('first', [{ x: 10, y: 20 }, { x: 30, y: 40 }])], 1: [] };
  for (let i = 0; i < 16; i++) {
    doc.annotations[1].push({
      ...makePen('stroke-' + i, [{ x: i, y: 10 }, { x: i + 10, y: 20 }]),
      pageIndex: 1,
    });
    doc.lastModifiedAt++;
    expect(await saveActiveDocument()).toBe(true);
  }
  // Change nested data while the library write may still be queued.
  (doc.annotations[0][0] as PenAnnotation).points[0].x = 99;
  doc.annotations[1].pop();
  doc.lastModifiedAt++;
  await flushPendingSessionSave();
  const saved = await getDocumentSession(doc.id);
  expect(saved?.annotations[1]).toHaveLength(16);
  expect((saved?.annotations[0][0] as PenAnnotation).points[0].x).toBe(10);
  const pdf = await PDFDocument.load(await readFile(original));
  expect(extractInkAnnotations(pdf, 0)).toHaveLength(1);
  expect(extractInkAnnotations(pdf, 1)).toHaveLength(16);
  expect(await discardDocumentChanges(doc.id)).toBe(true);
  expect((doc.annotations[0][0] as PenAnnotation).points[0].x).toBe(10);
  expect(doc.annotations[1]).toHaveLength(16);
}, 20000);
