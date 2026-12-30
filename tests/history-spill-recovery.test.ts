import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AddAnnotationCommand,
  history,
  ModifyAnnotationCommand,
  PageOpsCommand,
  ReorderAnnotationsCommand
} from '../src/core/history';
import {
  applyPageBytesResult,
  buildIndexMap,
  capturePageSnapshot,
  onPageStructureChanged
} from '../src/core/page-ops';
import { store } from '../src/core/store';
import type { DocumentSession, PageInfo, PenAnnotation } from '../src/core/types';
import {
  DEFAULT_UNDO_RAM_BUDGET_BYTES,
  setUndoSpillBackendForTests,
  type UndoSpillBackend
} from '../src/core/undo-spill';
import * as toast from '../src/ui/components/toast';

async function makePdfBytes(widths: number[]): Promise<{ bytes: Uint8Array; pages: PageInfo[] }> {
  const pdf = await PDFDocument.create();
  for (const width of widths) {
    pdf.addPage([width, 500]);
  }
  const bytes = await pdf.save();
  const pages: PageInfo[] = widths.map((width, i) => ({
    pageIndex: i,
    pageNumber: i + 1,
    width,
    height: 500,
    originalWidth: width,
    originalHeight: 500,
    rotation: 0
  }));
  return { bytes, pages };
}

function makeDoc(id: string, bytes: Uint8Array, pages: PageInfo[]): DocumentSession {
  const annotations: Record<number, PenAnnotation[]> = {};
  for (let i = 0; i < pages.length; i++) annotations[i] = [];
  return {
    id,
    name: `${id}.pdf`,
    fileData: bytes,
    pageCount: pages.length,
    pages: pages.map(p => ({ ...p })),
    bookmarks: [],
    userBookmarks: [],
    annotations,
    layers: {},
    activePageIndex: 0,
    createdAt: 100,
    lastModifiedAt: 100
  };
}

function makePen(id: string, pageIndex: number = 0, color: string = '#111827'): PenAnnotation {
  return {
    id,
    pageIndex,
    layerId: 'layer-default',
    type: 'pen',
    box: { x: 10, y: 10, width: 20, height: 20 },
    points: [
      { x: 10, y: 10, pressure: 0.5 },
      { x: 30, y: 30, pressure: 0.5 }
    ],
    color,
    strokeWidth: 2,
    opacity: 1,
    createdAt: 100,
    updatedAt: 100
  };
}

interface DeferredGet {
  id: string;
  resolve(bytes: Uint8Array | null): void;
  reject(err: Error): void;
}

function createManualSpillBackend() {
  const blobs = new Map<string, { docId: string; bytes: Uint8Array }>();
  const deletedDocs: string[] = [];
  const deletedIds: string[] = [];
  const pendingGets: DeferredGet[] = [];
  let holdGets = false;

  const backend: UndoSpillBackend = {
    async put(id, docId, bytes) {
      blobs.set(id, { docId, bytes: new Uint8Array(bytes) });
      return true;
    },
    get(id) {
      if (holdGets) {
        return new Promise<Uint8Array | null>((resolve, reject) => {
          pendingGets.push({ id, resolve, reject });
        });
      }
      const entry = blobs.get(id);
      return Promise.resolve(entry ? new Uint8Array(entry.bytes) : null);
    },
    async deleteMany(ids) {
      deletedIds.push(...ids);
      for (const id of ids) blobs.delete(id);
    },
    async deleteByDoc(docId) {
      deletedDocs.push(docId);
      for (const [id, entry] of blobs) {
        if (entry.docId === docId) blobs.delete(id);
      }
    },
    async clearAll() {
      blobs.clear();
    }
  };

  return {
    backend,
    blobs,
    deletedDocs,
    deletedIds,
    pendingGets,
    setHoldGets(hold: boolean) {
      holdGets = hold;
    }
  };
}

async function applyPageTransition(
  doc: DocumentSession,
  label: string,
  next: { bytes: Uint8Array; pages: PageInfo[] },
  survivingOldIndices: number[]
): Promise<PageOpsCommand> {
  const before = capturePageSnapshot(doc, store.pageRotations);
  applyPageBytesResult(
    doc,
    store.pageRotations,
    { bytes: next.bytes, pages: next.pages, pageCount: next.pages.length },
    buildIndexMap(survivingOldIndices)
  );
  const after = capturePageSnapshot(doc, store.pageRotations);
  const cmd = new PageOpsCommand(label, before, after);
  expect(history.pushCommitted(cmd)).toBe(true);
  return cmd;
}

describe('Spill hydration rollback, cross-tab ownership, and reorder edge cases', () => {
  let toastSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    store.closeAllDocumentTabs();
    history.clear();
    history.setRamBudgetBytes(DEFAULT_UNDO_RAM_BUDGET_BYTES);
    setUndoSpillBackendForTests(null);
    toastSpy = vi.spyOn(toast, 'showToast').mockImplementation(() => {});
  });

  afterEach(() => {
    toastSpy.mockRestore();
    history.setRamBudgetBytes(DEFAULT_UNDO_RAM_BUDGET_BYTES);
    setUndoSpillBackendForTests(null);
    history.clear();
    store.closeAllDocumentTabs();
  });

  it('rolls back to coherent valid PDF bytes/pages/history when spill hydration returns null', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([402, 403]);
    const doc = makeDoc('doc-null', pdf3.bytes, pdf3.pages);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const cmd = await applyPageTransition(doc, 'Delete page 1', pdf2, [1, 2]);
    store.pageRotations[0] = 90;
    doc.pageRotations = { 0: 90 };
    store.setActivePageIndex(1);
    store.setSelectedPageIndices([1]);
    await history.enforceMemoryBudget();

    const [before] = cmd.getSnapshots();
    expect(before.bytes).toBeUndefined();
    expect(before.spillId).toBeTruthy();

    // Delete the blob to simulate evicted/missing IndexedDB spill.
    mock.blobs.delete(before.spillId!);
    mock.setHoldGets(true);

    let structureSignals = 0;
    let historySignals = 0;
    const unsubStruct = onPageStructureChanged(() => {
      structureSignals += 1;
    });
    const unsubHist = history.onChange(() => {
      historySignals += 1;
    });

    try {
      expect(history.undo()).toBe(true);
      const pending = PageOpsCommand.pendingRestore(doc);
      expect(pending).toBeDefined();
      expect(doc.pageCount).toBe(3); // speculative pre-delete metadata
      expect(history.canUndo).toBe(false);
      expect(history.canRedo).toBe(true);

      expect(mock.pendingGets).toHaveLength(1);
      mock.pendingGets[0].resolve(null);
      expect(await pending).toBe(false);

      // Pending restore is cleared and doc rolled back to coherent 2-page PDF.
      expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();
      expect(doc.pageCount).toBe(2);
      expect(doc.pages.map(p => p.width)).toEqual([402, 403]);
      expect(doc.fileData).toBe(pdf2.bytes);
      const parsed = await PDFDocument.load(doc.fileData!);
      expect(parsed.getPages().map(p => p.getWidth())).toEqual([402, 403]);

      // Rotations, selection, active page, and history stack all rolled back coherently.
      expect(store.pageRotations[0]).toBe(90);
      expect(doc.pageRotations).toEqual({ 0: 90 });
      expect(store.activePageIndex).toBe(1);
      expect([...store.selectedPageIndices]).toEqual([1]);
      expect(history.canUndo).toBe(true);
      expect(history.canRedo).toBe(false);
      expect(structureSignals).toBe(1);
      expect(historySignals).toBeGreaterThanOrEqual(2);
      expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/Reverted/i), 'error', expect.any(Number));
    } finally {
      unsubStruct();
      unsubHist();
    }
  });

  it('rolls back cleanly without unhandled rejections when spill hydration rejects', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([401, 403]);
    const doc = makeDoc('doc-reject', pdf3.bytes, pdf3.pages);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    await applyPageTransition(doc, 'Delete page 2', pdf2, [0, 2]);
    await history.enforceMemoryBudget();

    mock.setHoldGets(true);
    expect(history.undo()).toBe(true);
    const pending = PageOpsCommand.pendingRestore(doc);
    expect(pending).toBeDefined();
    expect(doc.pageCount).toBe(3);

    expect(mock.pendingGets).toHaveLength(1);
    mock.pendingGets[0].reject(new Error('IndexedDB transaction aborted'));
    expect(await pending).toBe(false);

    expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();
    expect(doc.pageCount).toBe(2);
    expect(doc.pages.map(p => p.width)).toEqual([401, 403]);
    expect(doc.fileData).toBe(pdf2.bytes);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    // Subsequent edits work normally once pending restore is cleared.
    const pen = makePen('after-reject', 0);
    expect(history.execute(new AddAnnotationCommand(0, pen))).toBe(true);
    expect(doc.annotations[0].map(a => a.id)).toEqual(['after-reject']);
  });

  it('rolls back all the way to the original valid baseline when rapid double undo fails on the second spill', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([401, 402]);
    const pdf1 = await makePdfBytes([401]);
    const doc = makeDoc('doc-double-undo', pdf3.bytes, pdf3.pages);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const op1 = await applyPageTransition(doc, 'Delete page 3', pdf2, [0, 1]);
    const op2 = await applyPageTransition(doc, 'Delete page 2', pdf1, [0]);
    await history.enforceMemoryBudget();

    expect(op1.getSnapshots()[0].bytes).toBeUndefined();
    expect(op2.getSnapshots()[0].bytes).toBeUndefined();

    mock.setHoldGets(true);
    // Rapid double undo before either spill resolves.
    expect(history.undo()).toBe(true);
    expect(doc.pageCount).toBe(2);
    expect(history.undo()).toBe(true);
    expect(doc.pageCount).toBe(3);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);

    const latestPending = PageOpsCommand.pendingRestore(doc);
    expect(latestPending).toBeDefined();
    expect(mock.pendingGets).toHaveLength(2);

    // First (superseded) get resolves with pdf2 bytes -> must be ignored.
    mock.pendingGets[0].resolve(new Uint8Array(pdf2.bytes));
    await Promise.resolve();
    expect(doc.fileData).toBe(pdf1.bytes);
    expect(PageOpsCommand.pendingRestore(doc)).toBe(latestPending);

    // Second (active) get fails with null -> must roll all the way back to pdf1 + 2-op undo stack.
    mock.pendingGets[1].resolve(null);
    expect(await latestPending).toBe(false);

    expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();
    expect(doc.pageCount).toBe(1);
    expect(doc.pages.map(p => p.width)).toEqual([401]);
    expect(doc.fileData).toBe(pdf1.bytes);
    const parsed = await PDFDocument.load(doc.fileData!);
    expect(parsed.getPages().map(p => p.getWidth())).toEqual([401]);
    expect(history.historyList.map(item => item.description)).toEqual(['Delete page 3', 'Delete page 2']);
    expect(history.canRedo).toBe(false);
  });

  it('prevents edits during a pending spill restore with clear feedback so fresh edits never vanish silently on rollback', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([402, 403]);
    const doc = makeDoc('doc-edit-race', pdf3.bytes, pdf3.pages);
    const existing = makePen('existing-pen', 0, '#000000');
    doc.annotations[0] = [existing];
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    await applyPageTransition(doc, 'Delete page 1', pdf2, [1, 2]);
    await history.enforceMemoryBudget();

    mock.setHoldGets(true);
    expect(history.undo()).toBe(true);
    const pending = PageOpsCommand.pendingRestore(doc);
    expect(pending).toBeDefined();
    expect(history.isRestoringPages(doc)).toBe(true);
    expect(doc.pageCount).toBe(3);

    // 1. Fresh edit via history.execute() during pending restore is blocked with clear feedback.
    const freshPen = makePen('fresh-pen', 0, '#ef4444');
    expect(history.execute(new AddAnnotationCommand(0, freshPen))).toBe(false);
    expect(doc.annotations[0].some(a => a.id === 'fresh-pen')).toBe(false);
    expect(history.canRedo).toBe(true); // redo stack not wiped
    expect(toastSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Restoring document pages/i),
      'info',
      expect.any(Number)
    );

    // 2. Live-committed edit via history.pushCommitted() during pending restore is reverted cleanly.
    const beforeMod = { ...doc.annotations[0][0] };
    const afterMod = { ...beforeMod, color: '#22c55e' };
    doc.annotations[0][0] = afterMod;
    expect(history.pushCommitted(new ModifyAnnotationCommand(0, beforeMod, afterMod))).toBe(false);
    expect((doc.annotations[0][0] as PenAnnotation).color).toBe('#000000');
    expect(history.canRedo).toBe(true);

    // Now the missing blob fails after a delay and rolls back cleanly.
    mock.pendingGets[0].resolve(null);
    expect(await pending).toBe(false);
    expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();
    expect(history.isRestoringPages(doc)).toBe(false);
    expect(doc.pageCount).toBe(2);
    expect(doc.fileData).toBe(pdf2.bytes);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    // 3. Once rollback completes, fresh edits succeed and are preserved.
    expect(history.execute(new AddAnnotationCommand(0, freshPen))).toBe(true);
    expect(doc.annotations[0].some(a => a.id === 'fresh-pen')).toBe(true);
    expect(history.historyList).toHaveLength(2);
  });

  it('does not clobber fresh page bytes if a new in-RAM PageOpsCommand supersedes a pending restore', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([402, 403]);
    const pdfFresh = await makePdfBytes([555]);
    const doc = makeDoc('doc-supersede', pdf3.bytes, pdf3.pages);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    await applyPageTransition(doc, 'Delete page 1', pdf2, [1, 2]);
    await history.enforceMemoryBudget();

    mock.setHoldGets(true);
    expect(history.undo()).toBe(true);
    const pending = PageOpsCommand.pendingRestore(doc);
    expect(pending).toBeDefined();

    // A fresh in-RAM structural page op replaces doc.fileData and commits.
    await applyPageTransition(doc, 'Replace with fresh page', pdfFresh, [0]);
    expect(PageOpsCommand.pendingRestore(doc)).toBeUndefined();

    // Late failure of the superseded restore must not clobber the fresh bytes or pages.
    mock.pendingGets[0].resolve(null);
    expect(await pending).toBe(false);
    expect(doc.fileData).toBe(pdfFresh.bytes);
    expect(doc.pageCount).toBe(1);
    expect(doc.pages.map(p => p.width)).toEqual([555]);
  });

  it('rolls back a background tab safely without affecting the newly active tab', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdfA3 = await makePdfBytes([401, 402, 403]);
    const pdfA2 = await makePdfBytes([402, 403]);
    const pdfB1 = await makePdfBytes([600]);

    const docA = makeDoc('doc-switch-A', pdfA3.bytes, pdfA3.pages);
    const docB = makeDoc('doc-switch-B', pdfB1.bytes, pdfB1.pages);

    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    await applyPageTransition(docA, 'Delete page on A', pdfA2, [1, 2]);
    store.pageRotations[0] = 180;
    docA.pageRotations = { 0: 180 };
    await history.enforceMemoryBudget();

    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    store.pageRotations[0] = 270;
    docB.pageRotations = { 0: 270 };

    // Switch back to Tab A and start spilled undo.
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    mock.setHoldGets(true);
    expect(history.undo()).toBe(true);
    const pendingA = PageOpsCommand.pendingRestore(docA);
    expect(pendingA).toBeDefined();
    expect(docA.pageCount).toBe(3);

    // Switch to Tab B and edit Tab B while Tab A's spill is pending.
    store.switchDocumentTab(docB.id);
    history.switchDocument(docB.id);
    const penB = makePen('pen-on-B', 0, '#2563eb');
    expect(history.execute(new AddAnnotationCommand(0, penB))).toBe(true);
    expect(docB.annotations[0].map(a => a.id)).toEqual(['pen-on-B']);

    // Tab A's spill fails while Tab B is active.
    mock.pendingGets[0].reject(new Error('Tab A spill missing'));
    expect(await pendingA).toBe(false);

    // Active Tab B is completely untouched.
    expect(store.activeDocument).toBe(docB);
    expect(docB.annotations[0].map(a => a.id)).toEqual(['pen-on-B']);
    expect(store.pageRotations[0]).toBe(270);
    expect(history.historyList).toHaveLength(1);
    expect(history.canRedo).toBe(false);

    // Background Tab A was rolled back coherently and cleared pendingRestore.
    expect(PageOpsCommand.pendingRestore(docA)).toBeUndefined();
    expect(docA.pageCount).toBe(2);
    expect(docA.pages.map(p => p.width)).toEqual([402, 403]);
    expect(docA.fileData).toBe(pdfA2.bytes);
    expect(store.getPageRotationsForDoc(docA.id)).toEqual({ 0: 180 });
    expect(docA.pageRotations).toEqual({ 0: 180 });

    // Switching back to Tab A restores Tab A's rolled-back history stack.
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);
    expect(store.pageRotations[0]).toBe(180);
  });

  it('ignores failed or late spill hydration after a document tab is closed (including same-ID reopen)', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const pdf3 = await makePdfBytes([401, 402, 403]);
    const pdf2 = await makePdfBytes([402, 403]);
    const closedDoc = makeDoc('doc-reused-id', pdf3.bytes, pdf3.pages);
    store.setActiveDocument(closedDoc);
    history.switchDocument(closedDoc.id);

    await applyPageTransition(closedDoc, 'Delete page', pdf2, [1, 2]);
    await history.enforceMemoryBudget();

    mock.setHoldGets(true);
    expect(history.undo()).toBe(true);
    const pending = PageOpsCommand.pendingRestore(closedDoc);
    expect(pending).toBeDefined();
    expect(closedDoc.pageCount).toBe(3);

    // Close the tab and reopen a fresh document reusing the same docId.
    store.closeDocumentTab(closedDoc.id);
    expect(PageOpsCommand.pendingRestore(closedDoc)).toBeUndefined();

    const freshPdf = await makePdfBytes([777]);
    const reopenedDoc = makeDoc('doc-reused-id', freshPdf.bytes, freshPdf.pages);
    store.setActiveDocument(reopenedDoc);
    history.switchDocument(reopenedDoc.id);

    let structureSignals = 0;
    const unsub = onPageStructureChanged(() => {
      structureSignals += 1;
    });
    try {
      mock.pendingGets[0].resolve(null);
      expect(await pending).toBe(false);

      // Neither the closed doc nor the reopened doc was touched, and no structure event fired.
      expect(structureSignals).toBe(0);
      expect(closedDoc.pageCount).toBe(3);
      expect(reopenedDoc.pageCount).toBe(1);
      expect(reopenedDoc.fileData).toBe(freshPdf.bytes);
      expect(history.canUndo).toBe(false);
    } finally {
      unsub();
    }
  });

  it('isolates cross-tab spill ownership when two tabs share the same Uint8Array buffer', async () => {
    const mock = createManualSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const sharedPdf = await makePdfBytes([401, 402, 403]);
    const nextA = await makePdfBytes([402, 403]);
    const nextB = await makePdfBytes([401, 403]);

    // Both tabs reference the exact same underlying Uint8Array instance initially.
    const docA = makeDoc('tab-shared-A', sharedPdf.bytes, sharedPdf.pages);
    const docB = makeDoc('tab-shared-B', sharedPdf.bytes, sharedPdf.pages);

    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    const cmdA = await applyPageTransition(docA, 'Op A', nextA, [1, 2]);

    // While Tab B still holds sharedPdf.bytes as active docB.fileData, Tab A must not spill it yet.
    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    await history.enforceMemoryBudget();
    expect(cmdA.getSnapshots()[0].bytes).toBe(sharedPdf.bytes);
    expect(mock.blobs.size).toBe(0);

    // Once Tab B also edits, neither tab holds sharedPdf.bytes live -> each tab gets its own spill blob.
    const cmdB = await applyPageTransition(docB, 'Op B', nextB, [0, 2]);
    await history.enforceMemoryBudget();

    const snapA = cmdA.getSnapshots()[0];
    const snapB = cmdB.getSnapshots()[0];
    expect(snapA.bytes).toBeUndefined();
    expect(snapB.bytes).toBeUndefined();
    expect(snapA.spillId).toBeTruthy();
    expect(snapB.spillId).toBeTruthy();
    expect(snapA.spillId).not.toBe(snapB.spillId);
    expect(mock.blobs.get(snapA.spillId!)?.docId).toBe(docA.id);
    expect(mock.blobs.get(snapB.spillId!)?.docId).toBe(docB.id);
    expect(mock.blobs.size).toBe(2);

    // Closing Tab A deletes ONLY Tab A's spill blob, preserving Tab B's blob.
    store.closeDocumentTab(docA.id);
    await Promise.resolve();
    expect(mock.deletedDocs).toContain(docA.id);
    expect(mock.blobs.has(snapA.spillId!)).toBe(false);
    expect(mock.blobs.has(snapB.spillId!)).toBe(true);

    // Tab B can still undo and hydrate sharedPdf.bytes cleanly.
    expect(store.activeDocument).toBe(docB);
    expect(history.undo()).toBe(true);
    const pendingB = PageOpsCommand.pendingRestore(docB);
    expect(pendingB).toBeDefined();
    expect(await pendingB).toBe(true);
    expect(docB.pageCount).toBe(3);
    const parsedB = await PDFDocument.load(docB.fileData!);
    expect(parsedB.getPages().map(p => p.getWidth())).toEqual([401, 402, 403]);
  });

  it('falls back safely when ReorderAnnotationsCommand receives duplicate after IDs', async () => {
    const pdf = await makePdfBytes([401]);
    const doc = makeDoc('doc-reorder-dup', pdf.bytes, pdf.pages);
    const annA = makePen('dup-id', 0, '#111111');
    const annB = makePen('other-id', 0, '#222222');
    const annADup = makePen('dup-id', 0, '#333333');

    doc.annotations[0] = [{ ...annA }, { ...annB }];
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const before = [annA, annB];
    const afterWithDup = [annA, annADup];
    const cmd = new ReorderAnnotationsCommand(0, before, afterWithDup);

    // Mutate caller arrays after construction to verify defensive snapshot slicing.
    before.push(makePen('mutated-caller-before', 0));
    afterWithDup.push(makePen('mutated-caller-after', 0));

    expect(history.execute(cmd)).toBe(true);
    expect(doc.annotations[0]).toHaveLength(2);
    expect(doc.annotations[0].map(a => a.id)).toEqual(['dup-id', 'dup-id']);
    expect(doc.annotations[0].map(a => (a as PenAnnotation).color)).toEqual(['#111111', '#333333']);

    // Undo restores the exact original [annA, annB] without duplicating or dropping items.
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0]).toHaveLength(2);
    expect(doc.annotations[0].map(a => a.id)).toEqual(['dup-id', 'other-id']);
    expect(doc.annotations[0].map(a => (a as PenAnnotation).color)).toEqual(['#111111', '#222222']);

    // Redo restores the duplicate-ID after list cleanly.
    expect(history.redo()).toBe(true);
    expect(doc.annotations[0]).toHaveLength(2);
    expect(doc.annotations[0].map(a => (a as PenAnnotation).color)).toEqual(['#111111', '#333333']);
  });
});
