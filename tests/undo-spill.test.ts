import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { history, PageOpsCommand } from '../src/core/history';
import {
  applyPageBytesResult,
  applyPageSnapshot,
  capturePageSnapshot,
  onPageStructureChanged
} from '../src/core/page-ops';
import { store } from '../src/core/store';
import { DocumentSession } from '../src/core/types';
import {
  DEFAULT_UNDO_RAM_BUDGET_BYTES,
  setUndoSpillBackendForTests,
  type UndoSpillBackend
} from '../src/core/undo-spill';

function makeBuffer(tag: number, size: number = 1024): Uint8Array {
  const buf = new Uint8Array(size);
  buf[0] = tag;
  buf[size - 1] = tag;
  return buf;
}

function makeDoc(id: string, bytes: Uint8Array, pageCount: number = 4): DocumentSession {
  return {
    id,
    name: `${id}.pdf`,
    fileData: bytes,
    pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => ({
      pageIndex: i,
      pageNumber: i + 1,
      width: 600,
      height: 800,
      originalWidth: 600,
      originalHeight: 800,
      rotation: 0
    })),
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 1,
    lastModifiedAt: 1
  };
}

function createMockSpillBackend(opts?: { failPut?: boolean; delayGetMs?: number }) {
  const blobs = new Map<string, { docId: string; bytes: Uint8Array }>();
  const deletedIds: string[][] = [];
  const deletedDocs: string[] = [];
  let clearedCount = 0;

  const backend: UndoSpillBackend = {
    async put(id, docId, bytes) {
      if (opts?.failPut) return false;
      blobs.set(id, { docId, bytes: new Uint8Array(bytes) });
      return true;
    },
    async get(id) {
      if (opts?.delayGetMs) {
        await new Promise((r) => setTimeout(r, opts.delayGetMs));
      }
      const entry = blobs.get(id);
      return entry ? new Uint8Array(entry.bytes) : null;
    },
    async deleteMany(ids) {
      deletedIds.push([...ids]);
      for (const id of ids) blobs.delete(id);
    },
    async deleteByDoc(docId) {
      deletedDocs.push(docId);
      for (const [id, entry] of blobs) {
        if (entry.docId === docId) blobs.delete(id);
      }
    },
    async clearAll() {
      clearedCount += 1;
      blobs.clear();
    }
  };

  return {
    backend,
    blobs,
    deletedIds,
    deletedDocs,
    get clearedCount() {
      return clearedCount;
    }
  };
}

describe('Hybrid RAM-budget + spill-to-storage Undo/Redo', () => {
  beforeEach(() => {
    store.closeAllDocumentTabs();
    history.clear();
  });

  afterEach(() => {
    history.setRamBudgetBytes(DEFAULT_UNDO_RAM_BUDGET_BYTES);
    setUndoSpillBackendForTests(null);
    history.clear();
    store.closeAllDocumentTabs();
  });

  it('aliases immutable Uint8Array bytes on applyPageSnapshot and applyPageBytesResult without copying', () => {
    const initial = makeBuffer(1, 512);
    const next = makeBuffer(2, 512);
    const doc = makeDoc('doc-alias', initial, 2);

    const before = capturePageSnapshot(doc, {});
    applyPageBytesResult(
      doc,
      {},
      { bytes: next, pages: doc.pages.slice(0, 1), pageCount: 1 },
      new Map([[0, 0]])
    );
    expect(doc.fileData).toBe(next);

    applyPageSnapshot(doc, {}, before);
    expect(doc.fileData).toBe(initial);
  });

  it('spills only oldest excess buffers, deduplicates shared references, and keeps active doc bytes in RAM', async () => {
    const mock = createMockSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(1200);

    const b1 = makeBuffer(1, 1000);
    const b2 = makeBuffer(2, 1000);
    const b3 = makeBuffer(3, 1000);
    const b4 = makeBuffer(4, 1000);

    const doc = makeDoc('doc-spill', b1, 4);
    store.setActiveDocument(doc);

    // Push 3 consecutive page ops: (b1->b2), (b2->b3), (b3->b4)
    // Active doc holds b4 (never spilled).
    // Unique historical buffers: b3 (1000B, newest -> fits in 1200B budget), b2 (exceeds), b1 (exceeds).
    const ops: PageOpsCommand[] = [];
    for (const [label, nextBytes, nextCount] of [
      ['Op 1', b2, 3],
      ['Op 2', b3, 2],
      ['Op 3', b4, 1]
    ] as const) {
      const before = capturePageSnapshot(doc, store.pageRotations);
      applyPageBytesResult(
        doc,
        store.pageRotations,
        { bytes: nextBytes, pages: doc.pages.slice(0, nextCount), pageCount: nextCount },
        new Map()
      );
      const after = capturePageSnapshot(doc, store.pageRotations);
      const cmd = new PageOpsCommand(label, before, after);
      ops.push(cmd);
      history.pushCommitted(cmd);
    }

    await history.enforceMemoryBudget();

    // Live doc bytes untouched
    expect(doc.fileData).toBe(b4);
    // b1 and b2 spilled (2 unique blobs), b3 stayed in RAM within 1200B budget
    expect(mock.blobs.size).toBe(2);
    expect(ops[0].getSnapshots()[0].bytes).toBeUndefined();
    expect(ops[0].getSnapshots()[0].spillId).toBeTruthy();
    // Shared b2 across op0._after and op1._before got the exact same spillId
    expect(ops[0].getSnapshots()[1].bytes).toBeUndefined();
    expect(ops[1].getSnapshots()[0].bytes).toBeUndefined();
    expect(ops[0].getSnapshots()[1].spillId).toBe(ops[1].getSnapshots()[0].spillId);
    // Newest historical buffer b3 stayed warm in RAM
    expect(ops[1].getSnapshots()[1].bytes).toBe(b3);
    expect(ops[2].getSnapshots()[0].bytes).toBe(b3);
  });

  it('hydrates spilled snapshots on undo and emits onPageStructureChanged', async () => {
    const mock = createMockSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const b1 = makeBuffer(11, 1000);
    const b2 = makeBuffer(22, 1000);
    const doc = makeDoc('doc-hydrate', b1, 2);
    store.setActiveDocument(doc);

    const before = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(
      doc,
      store.pageRotations,
      { bytes: b2, pages: doc.pages.slice(0, 1), pageCount: 1 },
      new Map([[0, 0]])
    );
    const after = capturePageSnapshot(doc, store.pageRotations);
    const cmd = new PageOpsCommand('Delete page', before, after);
    history.pushCommitted(cmd);

    await history.enforceMemoryBudget();
    expect(cmd.getSnapshots()[0].bytes).toBeUndefined();
    expect(cmd.getSnapshots()[0].spillId).toBeTruthy();

    let structureSignals = 0;
    const unsub = onPageStructureChanged(() => {
      structureSignals += 1;
    });
    try {
      expect(history.undo()).toBe(true);
      expect(doc.pageCount).toBe(2);

      // Wait for async hydration microtask/promise
      await vi.waitFor(() => {
        expect(structureSignals).toBe(1);
      });
      expect(doc.fileData?.[0]).toBe(11);
      expect(doc.fileData?.byteLength).toBe(1000);
    } finally {
      unsub();
    }
  });

  it('ignores stale async hydrations during rapid Undo/Redo', async () => {
    const mock = createMockSpillBackend({ delayGetMs: 35 });
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const b1 = makeBuffer(10, 800);
    const b2 = makeBuffer(20, 800);
    const b3 = makeBuffer(30, 800);
    const doc = makeDoc('doc-race', b1, 3);
    store.setActiveDocument(doc);

    const before1 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: b2, pages: doc.pages.slice(0, 2), pageCount: 2 }, new Map());
    const after1 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 1', before1, after1));

    const before2 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: b3, pages: doc.pages.slice(0, 1), pageCount: 1 }, new Map());
    const after2 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 2', before2, after2));

    await history.enforceMemoryBudget();

    // Rapidly undo twice before delayed backend resolves
    history.undo();
    history.undo();

    await new Promise((r) => setTimeout(r, 80));
    expect(doc.pageCount).toBe(3);
    expect(doc.fileData?.[0]).toBe(10);
  });

  it('prunes orphaned redo spills and cleans up on removeDocument and clear', async () => {
    const mock = createMockSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const b1 = makeBuffer(1, 500);
    const b2 = makeBuffer(2, 500);
    const b3 = makeBuffer(3, 500);
    const doc = makeDoc('doc-clean', b1, 3);
    store.setActiveDocument(doc);

    const before1 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: b2, pages: doc.pages.slice(0, 2), pageCount: 2 }, new Map());
    const after1 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 1', before1, after1));
    await history.enforceMemoryBudget();

    // Undo back to b1 (wait for hydration), then push a brand-new op to drop redo spill b2
    history.undo();
    await new Promise((r) => setTimeout(r, 10));
    const redoSpillId = after1.spillId!;
    expect(redoSpillId).toBeTruthy();

    const before2 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: b3, pages: doc.pages.slice(0, 1), pageCount: 1 }, new Map());
    const after2 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 2', before2, after2));
    await history.enforceMemoryBudget();

    expect(mock.deletedIds.flat()).toContain(redoSpillId);

    history.removeDocument('doc-clean');
    await new Promise((r) => setTimeout(r, 10));
    expect(mock.deletedDocs).toContain('doc-clean');
    expect(mock.blobs.size).toBe(0);

    history.clear();
    await new Promise((r) => setTimeout(r, 10));
    expect(mock.clearedCount).toBeGreaterThan(0);
  });

  it('keeps bytes safely in RAM if spill backend fails to write', async () => {
    const mock = createMockSpillBackend({ failPut: true });
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const b1 = makeBuffer(7, 500);
    const b2 = makeBuffer(8, 500);
    const doc = makeDoc('doc-fail', b1, 2);
    store.setActiveDocument(doc);

    const before = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: b2, pages: doc.pages.slice(0, 1), pageCount: 1 }, new Map());
    const after = capturePageSnapshot(doc, store.pageRotations);
    const cmd = new PageOpsCommand('Fail spill', before, after);
    history.pushCommitted(cmd);

    await history.enforceMemoryBudget();
    expect(cmd.getSnapshots()[0].bytes).toBe(b1);
    expect(cmd.getSnapshots()[0].spillId).toBeUndefined();
  });
});
