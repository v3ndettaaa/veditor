import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AddAnnotationCommand,
  BulkAddAnnotationsCommand,
  BulkModifyCommand,
  DeleteAnnotationsCommand,
  history,
  ModifyAnnotationCommand,
  PageOpsCommand,
  ReorderAnnotationsCommand,
  ReplaceAnnotationsCommand
} from '../src/core/history';
import {
  applyPageBytesResult,
  applyPageSnapshot,
  buildIndexMap,
  capturePageSnapshot,
  onPageStructureChanged
} from '../src/core/page-ops';
import { cloneAnnotation, offsetAnnotation } from '../src/annotations/selection';
import { estimateAnnotationBytes } from '../src/core/sticky-note-history';
import { store } from '../src/core/store';
import type {
  Annotation,
  DocumentSession,
  PenAnnotation,
  StickyNoteAnnotation,
  StickyNoteStroke,
  StrokePoint,
  TextAnnotation
} from '../src/core/types';
import {
  DEFAULT_UNDO_RAM_BUDGET_BYTES,
  setUndoSpillBackendForTests,
  type UndoSpillBackend
} from '../src/core/undo-spill';

function makeStroke(
  id: string,
  pointCount: number,
  seed: number = 0,
  mode: 'const-pressure' | 'var-pressure' | 'tilt-time' = 'const-pressure'
): StickyNoteStroke {
  const points: StrokePoint[] = new Array(pointCount);
  for (let i = 0; i < pointCount; i++) {
    const x = 60 + ((i + seed) % 180) * 1.25;
    const y = 90 + Math.floor((i + seed) / 180) * 2.5 + (i % 4) * 0.25;
    if (mode === 'const-pressure') {
      points[i] = { x, y, pressure: 0.5 };
    } else if (mode === 'var-pressure') {
      points[i] = { x, y, pressure: 0.25 + (i % 8) * 0.0625 };
    } else {
      points[i] = {
        x,
        y,
        pressure: 0.3 + (i % 5) * 0.1,
        tiltX: (i % 7) - 3,
        tiltY: (i % 5) - 2,
        time: 1_700_000_000_000 + i * 4
      };
    }
  }
  return {
    id,
    tool: 'pen',
    color: '#1e3a8a',
    strokeWidth: 2,
    opacity: 1,
    points,
    createdAt: 1000 + seed
  };
}

function makeStickyNote(
  id: string,
  strokeCount: number,
  pointsPerStroke: number,
  mode: 'const-pressure' | 'var-pressure' | 'tilt-time' = 'const-pressure'
): StickyNoteAnnotation {
  const strokes: StickyNoteStroke[] = [];
  for (let s = 0; s < strokeCount; s++) {
    strokes.push(makeStroke(`s-${s}`, pointsPerStroke, s * 13, mode));
  }
  return {
    id,
    pageIndex: 0,
    layerId: 'layer-default',
    type: 'sticky-note',
    box: { x: 40, y: 60, width: 320, height: 260 },
    color: '#fef08a',
    text: 'Initial note',
    textColor: '#3b2f1e',
    fontSize: 14,
    fontFamily: 'Helvetica',
    textAlign: 'left',
    author: 'Tester',
    collapsed: false,
    strokes,
    opacity: 1,
    createdAt: 100,
    updatedAt: 100
  };
}

function makePenAnnotation(
  id: string,
  pointCount: number,
  mode: 'const-pressure' | 'var-pressure' | 'tilt-time' = 'const-pressure'
): PenAnnotation {
  const stroke = makeStroke(id, pointCount, 7, mode);
  return {
    id,
    pageIndex: 0,
    layerId: 'layer-default',
    type: 'pen',
    box: { x: 40, y: 80, width: 200, height: 120 },
    points: stroke.points,
    color: '#0f172a',
    strokeWidth: 2.5,
    opacity: 1,
    createdAt: 200,
    updatedAt: 200
  };
}

function makeEmbeddedText(id: string, text: string): TextAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'layer-default',
    type: 'text',
    box: { x: 70, y: 100, width: 120, height: 28 },
    text,
    fontFamily: 'Helvetica',
    fontSize: 14,
    color: '#111827',
    textAlign: 'left',
    opacity: 1,
    createdAt: 500,
    updatedAt: 500
  };
}

function makeBuffer(tag: number, size: number = 2048): Uint8Array {
  const buf = new Uint8Array(size);
  buf[0] = tag;
  buf[size - 1] = tag;
  return buf;
}

function makeDoc(id: string, bytes?: Uint8Array, pageCount: number = 3): DocumentSession {
  return {
    id,
    name: `${id}.pdf`,
    ...(bytes ? { fileData: bytes } : {}),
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
    userBookmarks: [],
    annotations: { 0: [], 1: [], 2: [] },
    layers: {},
    activePageIndex: 0,
    createdAt: 1,
    lastModifiedAt: 1
  };
}

function stripUpdatedAt<T extends { updatedAt?: number }>(ann: T): Omit<T, 'updatedAt'> {
  const { updatedAt: _ignored, ...rest } = ann;
  return rest;
}

function createControlledSpillBackend() {
  const blobs = new Map<string, { docId: string; bytes: Uint8Array }>();
  const deletedIds: string[] = [];
  const deletedDocs: string[] = [];
  let getCalls = 0;
  let putCalls = 0;

  let pendingPutGate: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;
  let onPutStarted: (() => void) | null = null;

  let pendingGetGate: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;

  const backend: UndoSpillBackend = {
    async put(id, docId, bytes) {
      putCalls += 1;
      if (onPutStarted) {
        const cb = onPutStarted;
        onPutStarted = null;
        cb();
      }
      if (pendingPutGate) {
        await pendingPutGate.promise;
      }
      blobs.set(id, { docId, bytes: new Uint8Array(bytes) });
      return true;
    },
    async get(id) {
      getCalls += 1;
      if (pendingGetGate) {
        await pendingGetGate.promise;
      }
      const entry = blobs.get(id);
      return entry ? new Uint8Array(entry.bytes) : null;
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
    deletedIds,
    deletedDocs,
    get getCalls() {
      return getCalls;
    },
    get putCalls() {
      return putCalls;
    },
    pausePuts() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      pendingPutGate = { promise, resolve };
      return () => {
        pendingPutGate = null;
        resolve();
      };
    },
    waitNextPutStart() {
      return new Promise<void>((resolve) => {
        onPutStarted = resolve;
      });
    },
    pauseGets() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      pendingGetGate = { promise, resolve };
      return () => {
        pendingGetGate = null;
        resolve();
      };
    }
  };
}

describe('History, sticky-note, and spill memory lifecycle regressions', () => {
  beforeEach(() => {
    store.closeAllDocumentTabs();
    history.clear();
    history.setRamBudgetBytes(DEFAULT_UNDO_RAM_BUDGET_BYTES);
    setUndoSpillBackendForTests(null);
  });

  afterEach(() => {
    history.setRamBudgetBytes(DEFAULT_UNDO_RAM_BUDGET_BYTES);
    setUndoSpillBackendForTests(null);
    history.clear();
    store.closeAllDocumentTabs();
  });

  it('eliminates O(N^2) retention when drawing 120 strokes on a 20k-point sticky note (even when callers deep-clone)', () => {
    // Matches real Electron repro: existing 20,000-point note + 120 new 3-point strokes.
    const doc = makeDoc('doc-sticky-20k');
    const baseNote = makeStickyNote('note-20k', 200, 100, 'const-pressure');
    const singleNoteBytes = estimateAnnotationBytes(baseNote);
    doc.annotations[0] = [baseNote];
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const NEW_STROKES = 120;
    for (let i = 0; i < NEW_STROKES; i++) {
      const current = doc.annotations[0][0] as StickyNoteAnnotation;
      // Simulate worst-case caller passing a full deep clone as previousState.
      const prevDeepClone = cloneAnnotation(current);
      const addedStroke = makeStroke(`new-${i}`, 3, 5000 + i, 'const-pressure');
      const nextNote: StickyNoteAnnotation = {
        ...current,
        strokes: [...current.strokes, addedStroke],
        updatedAt: Date.now()
      };
      history.execute(new ModifyAnnotationCommand(0, prevDeepClone, nextNote));
    }

    const finalNote = doc.annotations[0][0] as StickyNoteAnnotation;
    expect(finalNote.strokes).toHaveLength(200 + NEW_STROKES);

    const stats = history.getMemoryStats();
    expect(stats.activeUndoCount).toBe(NEW_STROKES);
    // Naive full-snapshot retention would hold ~120 * singleNoteBytes (~180+ MiB equivalent).
    // With StickyNoteDelta, all 120 commands together must retain far less than even ONE full copy of the note.
    const naiveEstimatedBytes = singleNoteBytes * NEW_STROKES;
    expect(stats.estimatedAnnotationBytes).toBeLessThan(singleNoteBytes * 0.15);
    expect(naiveEstimatedBytes / Math.max(1, stats.estimatedAnnotationBytes)).toBeGreaterThan(500);

    // Full 120-step undo preserves exact stroke counts and original 20k points.
    for (let i = NEW_STROKES - 1; i >= 0; i--) {
      expect(history.undo()).toBe(true);
      const cur = doc.annotations[0][0] as StickyNoteAnnotation;
      expect(cur.strokes).toHaveLength(200 + i);
    }
    expect(stripUpdatedAt(doc.annotations[0][0])).toEqual(stripUpdatedAt(baseNote));

    // Full 120-step redo restores every drawn stroke faithfully.
    for (let i = 0; i < NEW_STROKES; i++) {
      expect(history.redo()).toBe(true);
      const cur = doc.annotations[0][0] as StickyNoteAnnotation;
      expect(cur.strokes).toHaveLength(201 + i);
      expect(cur.strokes[cur.strokes.length - 1].id).toBe(`new-${i}`);
    }
    expect(stripUpdatedAt(doc.annotations[0][0])).toEqual(stripUpdatedAt(finalNote));
  });

  it('preserves bit-exact state across repeated undo/redo of mixed edits on the same large sticky note', () => {
    const doc = makeDoc('doc-sticky-mixed');
    const initial = makeStickyNote('note-mixed', 100, 60, 'tilt-time');
    const singleNoteBytes = estimateAnnotationBytes(initial);
    doc.annotations[0] = [initial];
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const expectedStates: Array<Omit<StickyNoteAnnotation, 'updatedAt'>> = [
      stripUpdatedAt(cloneAnnotation(initial))
    ];

    const record = (next: StickyNoteAnnotation, committed = false) => {
      const prev = doc.annotations[0][0] as StickyNoteAnnotation;
      const cmd = new ModifyAnnotationCommand(0, prev, next);
      if (committed) {
        doc.annotations[0][0] = next;
        history.pushCommitted(cmd);
      } else {
        history.execute(cmd);
      }
      expectedStates.push(stripUpdatedAt(cloneAnnotation(doc.annotations[0][0] as StickyNoteAnnotation)));
    };

    // 1. Append a large 200-point stroke (packed in delta).
    const cur0 = doc.annotations[0][0] as StickyNoteAnnotation;
    record({
      ...cur0,
      strokes: [...cur0.strokes, makeStroke('big-add', 200, 900, 'tilt-time')]
    });

    // 2. Edit text & color only (0 strokes stored in delta).
    const cur1 = doc.annotations[0][0] as StickyNoteAnnotation;
    record({ ...cur1, text: 'Updated heading', color: '#bbf7d0' });

    // 3. Add embedded item (`items` transitions from undefined -> [item]).
    const cur2 = doc.annotations[0][0] as StickyNoteAnnotation;
    const embText = makeEmbeddedText('emb-1', 'Label A');
    record({ ...cur2, items: [embText] });

    // 4. Erase stroke #20 and pixel-split stroke #50 into two fragments (pushCommitted like live eraser).
    const cur3 = doc.annotations[0][0] as StickyNoteAnnotation;
    const erasedStrokes = cur3.strokes.flatMap((s, idx) => {
      if (idx === 20) return [];
      if (idx === 50) {
        return [
          { ...s, id: 's-50-a', points: s.points.slice(0, 20) },
          { ...s, id: 's-50-b', points: s.points.slice(35) }
        ];
      }
      return [s];
    });
    record({ ...cur3, strokes: erasedStrokes }, true);

    // 5. Exact integer drag-move via BulkModifyCommand (O(1) translation delta).
    const cur4 = doc.annotations[0][0] as StickyNoteAnnotation;
    const movedExact = offsetAnnotation(cur4, 32, 16);
    history.execute(new BulkModifyCommand(0, [{ prev: cur4, next: movedExact }]));
    expectedStates.push(stripUpdatedAt(cloneAnnotation(doc.annotations[0][0] as StickyNoteAnnotation)));

    // 6. Collapse note (adds expandedBox, shrinks box).
    const cur5 = doc.annotations[0][0] as StickyNoteAnnotation;
    record({
      ...cur5,
      collapsed: true,
      expandedBox: { ...cur5.box },
      box: { x: cur5.box.x, y: cur5.box.y, width: 38, height: 38 }
    });

    // 7. Expand note back (removes expandedBox).
    const cur6 = doc.annotations[0][0] as StickyNoteAnnotation;
    const expanded: StickyNoteAnnotation = {
      ...cur6,
      collapsed: false,
      box: { ...cur6.expandedBox! }
    };
    delete expanded.expandedBox;
    record(expanded);

    // Retained memory across all 7 complex edits must stay well below 1 copy of the note.
    const stats = history.getMemoryStats();
    expect(stats.estimatedAnnotationBytes).toBeLessThan(singleNoteBytes * 0.5);

    // Run 3 full undo-all + redo-all cycles to confirm packing/deltas stay bit-exact.
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let step = expectedStates.length - 2; step >= 0; step--) {
        expect(history.undo()).toBe(true);
        const cur = doc.annotations[0][0] as StickyNoteAnnotation;
        expect(stripUpdatedAt(cur)).toEqual(expectedStates[step]);
        // Confirm `items: undefined` is restored cleanly before step 3.
        if (step < 3) {
          expect('items' in cur).toBe(false);
        }
      }
      for (let step = 1; step < expectedStates.length; step++) {
        expect(history.redo()).toBe(true);
        const cur = doc.annotations[0][0] as StickyNoteAnnotation;
        expect(stripUpdatedAt(cur)).toEqual(expectedStates[step]);
      }
    }
  });

  it('packs large detached annotations on delete/replace/undo and drops them on abandoned redo', async () => {
    const doc = makeDoc('doc-detached-pack');
    // 500 short 40-point strokes = 20,000 points (realistic handwriting note).
    const bigNote = makeStickyNote('big-note', 500, 40, 'const-pressure');
    const bigPen = makePenAnnotation('big-pen', 5000, 'var-pressure');
    const rawNoteBytes = estimateAnnotationBytes(bigNote);
    const rawCombinedBytes = rawNoteBytes + estimateAnnotationBytes(bigPen);

    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    // Add both (live refs shared -> minimal history overhead).
    history.execute(new BulkAddAnnotationsCommand(0, [bigNote, bigPen]));
    const liveStats = history.getMemoryStats();
    expect(liveStats.estimatedAnnotationBytes).toBeLessThan(1024);

    // Undo add -> both move to redo stack and pack into Float64Arrays (>3x smaller than raw JS objects).
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0]).toHaveLength(0);
    const redoPackedStats = history.getMemoryStats();
    expect(redoPackedStats.estimatedAnnotationBytes).toBeLessThan(rawCombinedBytes / 3);

    // Redo restores exact annotations.
    expect(history.redo()).toBe(true);
    expect(doc.annotations[0]).toHaveLength(2);
    expect(doc.annotations[0][0]).toEqual(bigNote);
    expect(doc.annotations[0][1]).toEqual(bigPen);

    // Delete bigNote -> both DeleteAnnotationsCommand AND the now-detached BulkAddAnnotationsCommand pack bigNote.
    history.execute(new DeleteAnnotationsCommand(0, [cloneAnnotation(bigNote)]));
    await history.enforceMemoryBudget();
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['big-pen']);
    const afterDeleteStats = history.getMemoryStats();
    // Both detached copies together stay >3x smaller than 2 raw JS copies (and smaller than even 1 raw JS copy).
    expect(afterDeleteStats.estimatedAnnotationBytes).toBeLessThan(rawNoteBytes * 0.7);

    // Replace bigPen with a tiny 2-point segment -> detached bigPen packed.
    const tinySeg = makePenAnnotation('tiny-seg', 2, 'const-pressure');
    history.execute(new ReplaceAnnotationsCommand(0, [bigPen], [tinySeg]));
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['tiny-seg']);

    // Undo replace + undo delete -> both large annotations restored bit-exact.
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0].find((a) => a.id === 'big-pen')).toEqual(bigPen);
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0].find((a) => a.id === 'big-note')).toEqual(bigNote);
    // Also undo BulkAdd so all large commands sit in redo stack.
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0]).toHaveLength(0);
    const beforeAbandonStats = history.getMemoryStats();
    expect(beforeAbandonStats.activeRedoCount).toBe(3);
    expect(beforeAbandonStats.estimatedAnnotationBytes).toBeGreaterThan(100_000);

    // Abandoned redo: pushing a small command clears all 3 large redo commands completely.
    const tinyNew = makePenAnnotation('tiny-new', 2, 'const-pressure');
    history.execute(new AddAnnotationCommand(0, tinyNew));
    expect(history.canRedo).toBe(false);
    const afterAbandonStats = history.getMemoryStats();
    expect(afterAbandonStats.activeRedoCount).toBe(0);
    expect(afterAbandonStats.estimatedAnnotationBytes).toBeLessThan(1024);
  });

  it('stores ID-only permutations for ReorderAnnotationsCommand and omits annotations on rotation-only PageOpsCommand', () => {
    const doc = makeDoc('doc-reorder-rotate', makeBuffer(1, 2048), 3);
    const bigNote = makeStickyNote('big-note', 200, 100, 'const-pressure');
    const pen = makePenAnnotation('pen-1', 2000, 'const-pressure');
    const singleNoteBytes = estimateAnnotationBytes(bigNote);
    doc.annotations[0] = [bigNote, pen];
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    // Reorder (even when caller passes deep-cloned arrays like context-menu.ts does).
    history.execute(
      new ReorderAnnotationsCommand(
        0,
        [cloneAnnotation(bigNote), cloneAnnotation(pen)],
        [cloneAnnotation(pen), cloneAnnotation(bigNote)]
      )
    );
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1', 'big-note']);
    expect(history.getMemoryStats().estimatedAnnotationBytes).toBeLessThan(1024);

    history.undo();
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['big-note', 'pen-1']);
    history.redo();
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1', 'big-note']);

    // 20 rotations on a heavily annotated document retain 0 copies of annotations.
    for (let i = 0; i < 20; i++) {
      const before = capturePageSnapshot(doc, store.pageRotations, { omitBytes: true });
      store.pageRotations[0] = ((store.pageRotations[0] || 0) + 90) % 360;
      const after = capturePageSnapshot(doc, store.pageRotations, { omitBytes: true });
      history.pushCommitted(new PageOpsCommand('Rotate page', before, after));
    }
    expect(history.getMemoryStats().estimatedAnnotationBytes).toBeLessThan(singleNoteBytes * 0.05);
    expect(store.pageRotations[0]).toBe(0); // 20 * 90 = 1800 % 360 = 0
    history.undo();
    expect(store.pageRotations[0]).toBe(270);

    // Verify capturePageSnapshot isolates against live top-level/box/strokes-array mutations
    // while still sharing immutable stroke objects.
    const snap = capturePageSnapshot(doc, store.pageRotations);
    const liveNote = doc.annotations[0].find((a): a is StickyNoteAnnotation => a.id === 'big-note')!;
    const snapNote = snap.annotations[0].find((a): a is StickyNoteAnnotation => a.id === 'big-note')!;
    expect(snapNote.strokes[0]).toBe(liveNote.strokes[0]); // shared heavy stroke ref
    liveNote.box.x = 9999;
    liveNote.strokes.push(makeStroke('mutated-in-place', 2, 1));
    expect(snapNote.box.x).toBe(40);
    expect(snapNote.strokes).toHaveLength(200);
    applyPageSnapshot(doc, store.pageRotations, snap);
    const restoredNote = doc.annotations[0].find((a): a is StickyNoteAnnotation => a.id === 'big-note')!;
    expect(restoredNote.box.x).toBe(40);
    expect(restoredNote.strokes).toHaveLength(200);
  });

  it('cleans up history and spills on tab close (active, background, unbound, close-all) and spills background tabs on switch', async () => {
    const mock = createControlledSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(2500);

    const docA = makeDoc('doc-A', makeBuffer(1, 2000), 2);
    const docB = makeDoc('doc-B', makeBuffer(2, 2000), 2);
    const docC = makeDoc('doc-C', makeBuffer(3, 2000), 2);

    // Open Doc A and push 1 page op (historical buffer = 2000B <= 2500B budget -> stays in RAM).
    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    const beforeA = capturePageSnapshot(docA, store.pageRotations);
    applyPageBytesResult(docA, store.pageRotations, {
      bytes: makeBuffer(11, 2000),
      pages: docA.pages.slice(0, 1),
      pageCount: 1
    }, buildIndexMap([0]));
    const afterA = capturePageSnapshot(docA, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op A1', beforeA, afterA));
    await history.enforceMemoryBudget();
    expect(beforeA.bytes).toBeDefined();
    expect(mock.blobs.size).toBe(0);

    // Switch to Doc B and push 1 page op (2000B). Total historical = 4000B > 2500B -> Doc A spills, Doc B stays warm.
    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    const beforeB = capturePageSnapshot(docB, store.pageRotations);
    applyPageBytesResult(docB, store.pageRotations, {
      bytes: makeBuffer(22, 2000),
      pages: docB.pages.slice(0, 1),
      pageCount: 1
    }, buildIndexMap([0]));
    const afterB = capturePageSnapshot(docB, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op B1', beforeB, afterB));
    await history.enforceMemoryBudget();
    expect(beforeB.bytes).toBeDefined();
    expect(beforeA.bytes).toBeUndefined();
    expect(beforeA.spillId).toBeTruthy();
    expect(mock.blobs.size).toBe(1);

    // Open and switch through unedited Doc C -> must not create lingering empty history entry.
    store.setActiveDocument(docC);
    history.switchDocument(docC.id);
    expect(history.getMemoryStats().trackedDocCount).toBe(2);

    // Closing background Doc A via store.closeDocumentTab automatically frees Doc A's history and spill blobs.
    store.closeDocumentTab(docA.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(mock.deletedDocs).toContain(docA.id);
    expect(mock.blobs.size).toBe(0);
    expect(history.getMemoryStats().trackedDocCount).toBe(1);

    // Close all tabs -> zero tracked docs, zero commands, zero spills.
    store.closeAllDocumentTabs();
    await new Promise((r) => setTimeout(r, 10));
    const afterCloseAll = history.getMemoryStats();
    expect(afterCloseAll.trackedDocCount).toBe(0);
    expect(afterCloseAll.totalCommands).toBe(0);
    expect(afterCloseAll.spilledBlobCount).toBe(0);
    expect(history.canUndo).toBe(false);

    // Closing a doc whose commands were pushed without an explicit switchDocument also frees active stacks.
    const docUnbound = makeDoc('doc-unbound', makeBuffer(4, 1000), 2);
    store.setActiveDocument(docUnbound);
    history.execute(new AddAnnotationCommand(0, makePenAnnotation('p-unbound', 5)));
    expect(history.canUndo).toBe(true);
    store.closeDocumentTab(docUnbound.id);
    expect(history.canUndo).toBe(false);
    expect(history.getMemoryStats().totalCommands).toBe(0);
  });

  it('prevents orphaned spill blobs when abandoned redo or document close races with an in-flight spill write', async () => {
    const mock = createControlledSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    // --- Race 1: abandoned redo while putUndoSpillBytes is in flight ---
    const doc1 = makeDoc('doc-race-redo', makeBuffer(1, 1000), 3);
    store.setActiveDocument(doc1);
    history.switchDocument(doc1.id);

    const b1 = doc1.fileData!;
    const b2 = makeBuffer(2, 1000);
    const b3 = makeBuffer(3, 1000);

    const before1 = capturePageSnapshot(doc1, store.pageRotations);
    applyPageBytesResult(doc1, store.pageRotations, { bytes: b2, pages: doc1.pages.slice(0, 2), pageCount: 2 }, buildIndexMap([0, 1]));
    const after1 = capturePageSnapshot(doc1, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 1', before1, after1));
    await history.enforceMemoryBudget();
    expect(mock.blobs.size).toBe(1);

    // Pause puts BEFORE undo so b2's spill write (triggered by undo's scheduleMemoryEnforce) stays in flight.
    const releasePut1 = mock.pausePuts();
    const putStarted1 = mock.waitNextPutStart();
    history.undo();
    await putStarted1;

    // While b2's spill write is in flight, push a new op that abandons redo (dropping after1/b2).
    const before2 = capturePageSnapshot(doc1, store.pageRotations);
    applyPageBytesResult(doc1, store.pageRotations, { bytes: b3, pages: doc1.pages.slice(0, 1), pageCount: 1 }, buildIndexMap([0]));
    const after2 = capturePageSnapshot(doc1, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 2', before2, after2));

    releasePut1();
    await history.enforceMemoryBudget();
    await new Promise((r) => setTimeout(r, 15));

    // Only live spill(s) for Op 2 may remain; the abandoned b2 blob must have been cleaned up.
    expect(mock.blobs.size).toBe(1);

    // --- Race 2: document close while putUndoSpillBytes is in flight ---
    const doc2 = makeDoc('doc-race-close', makeBuffer(10, 1000), 2);
    store.setActiveDocument(doc2);
    history.switchDocument(doc2.id);

    const releasePut2 = mock.pausePuts();
    const putStarted2 = mock.waitNextPutStart();
    const beforeClose = capturePageSnapshot(doc2, store.pageRotations);
    applyPageBytesResult(doc2, store.pageRotations, { bytes: makeBuffer(20, 1000), pages: doc2.pages.slice(0, 1), pageCount: 1 }, buildIndexMap([0]));
    const afterClose = capturePageSnapshot(doc2, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Close Race Op', beforeClose, afterClose));
    await putStarted2;

    // Close doc2 while its spill write is still in flight.
    store.closeDocumentTab(doc2.id);
    releasePut2();
    await new Promise((r) => setTimeout(r, 20));

    // Zero blobs belonging to doc2 may survive.
    for (const entry of mock.blobs.values()) {
      expect(entry.docId).not.toBe(doc2.id);
    }
  });

  it('tracks spillId without leaking when Undo re-activates a buffer mid-spill, bounds prefetch, and ignores closed-doc hydrations', async () => {
    const mock = createControlledSpillBackend();
    setUndoSpillBackendForTests(mock.backend);
    history.setRamBudgetBytes(0);

    const doc = makeDoc('doc-reactivate', makeBuffer(1, 1000), 3);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    // Pause put so Op 1's `before` (b1) spill is in flight when user immediately undoes back to b1.
    const releasePut = mock.pausePuts();
    const putStarted = mock.waitNextPutStart();
    const before1 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: makeBuffer(2, 1000), pages: doc.pages.slice(0, 2), pageCount: 2 }, buildIndexMap([0, 1]));
    const after1 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 1', before1, after1));
    await putStarted;

    // User undoes while b1 is being spilled -> b1 becomes active doc.fileData again.
    history.undo();
    expect(doc.fileData).toBe(before1.bytes);
    releasePut();
    await history.enforceMemoryBudget();

    // Active b1 stayed in RAM AND recorded its spillId so dropping Op 1 prunes it cleanly.
    expect(before1.bytes).toBeDefined();
    expect(before1.spillId).toBeTruthy();
    const trackedSpillId = before1.spillId!;

    // Pushing a non-page command abandons redo (Op 1), pruning both b1's and b2's spill blobs.
    history.execute(new AddAnnotationCommand(0, makePenAnnotation('small-pen', 3)));
    await new Promise((r) => setTimeout(r, 15));
    expect(mock.deletedIds).toContain(trackedSpillId);
    expect(mock.blobs.size).toBe(0);

    // Prefetch must NOT hydrate an oversized spilled buffer when budget is 0.
    const before2 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: makeBuffer(3, 1000), pages: doc.pages.slice(0, 1), pageCount: 1 }, buildIndexMap([0]));
    const after2 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 2', before2, after2));
    await history.enforceMemoryBudget();
    expect(before2.bytes).toBeUndefined();

    const before3 = capturePageSnapshot(doc, store.pageRotations);
    applyPageBytesResult(doc, store.pageRotations, { bytes: makeBuffer(4, 1000), pages: doc.pages.slice(0, 1), pageCount: 1 }, buildIndexMap([0]));
    const after3 = capturePageSnapshot(doc, store.pageRotations);
    history.pushCommitted(new PageOpsCommand('Op 3', before3, after3));
    await history.enforceMemoryBudget();
    expect(before3.bytes).toBeUndefined();

    // Pause get, undo Op 3, then immediately close the doc before hydration resolves.
    const releaseGet = mock.pauseGets();
    let structureSignals = 0;
    const unsub = onPageStructureChanged(() => {
      structureSignals += 1;
    });
    try {
      const getsBefore = mock.getCalls;
      history.undo();
      // Only 1 get (for Op 3's restore), NOT an extra prefetch get for Op 2 since budget is 0!
      expect(mock.getCalls - getsBefore).toBe(1);
      const fileDataBeforeClose = doc.fileData;

      store.closeDocumentTab(doc.id);
      releaseGet();
      await new Promise((r) => setTimeout(r, 20));

      // Cancelled hydration must not fire structure change, mutate closed doc, or repopulate snapshot.bytes.
      expect(structureSignals).toBe(0);
      expect(doc.fileData).toBe(fileDataBeforeClose);
      expect(before3.bytes).toBeUndefined();
    } finally {
      unsub();
    }
  });
});
