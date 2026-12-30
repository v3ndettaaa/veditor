import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '../src/core/store';
import { history } from '../src/core/history';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import {
  captureSavedSnapshot,
  clearDiscardedFlag,
  discardDocumentChanges,
  flushPendingSessionSave,
  forgetFileHandle,
  forgetSavedSnapshot,
  hasFileHandle,
  hasSavedSnapshot,
  isDocumentDirty,
  rememberFileHandle,
  saveActiveDocument,
  waitForActiveSaves,
} from '../src/io/save';
import * as storage from '../src/io/storage';
import {
  clearAllStorage,
  deleteRecentDocument,
  flushDocPosition,
  persistDocPosition,
} from '../src/io/storage';
import { AutoRecoverManager, type AutoRecoverBackend } from '../src/io/autorecover';
import {
  countPageDomStashPixels,
  enforcePageDomStashBudget,
  MAX_STASH_PIXELS,
  type PageDomStashEntry,
  type PageDomStashPage,
} from '../src/main';
import * as platform from '../src/core/platform';
import { HeaderComponent } from '../src/ui/components/header';

const createdDocIds: string[] = [];

function makePen(id: string, updatedAt = 2000): PenAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'pen',
    box: { x: 10, y: 20, width: 30, height: 20 },
    createdAt: updatedAt,
    updatedAt,
    opacity: 1,
    color: '#111827',
    strokeWidth: 2,
    points: [
      { x: 10, y: 20, pressure: 0.5 },
      { x: 40, y: 40, pressure: 0.6 },
    ],
  };
}

async function makeTinyPdfBytes(pageCount = 1): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    pdf.addPage([200, 300]);
  }
  return await pdf.save();
}

async function extractInkIds(pdfBytes: Uint8Array): Promise<string[]> {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const page = pdfDoc.getPage(0);
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return [];
  const ids: string[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const dict = pdfDoc.context.lookup(annots.get(i));
    if (!(dict instanceof PDFDict)) continue;
    if (dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Ink')) continue;
    const nmObj = dict.lookup(PDFName.of('NM')) as { decodeText?: () => string } | undefined;
    if (typeof nmObj?.decodeText === 'function') {
      ids.push(nmObj.decodeText());
    }
  }
  return ids;
}

function makeTrackedBrowserHandle(
  name: string,
  initialBytes: Uint8Array,
  hooks?: {
    onWriteStart?: (pass: number) => void | Promise<void>;
    onCommit?: (pass: number, bytes: Uint8Array) => void;
  }
) {
  let committedBytes = initialBytes.slice();
  let writeCount = 0;
  let commitCount = 0;
  const handle: any = {
    name,
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    getFile: vi.fn(async () => new Blob([committedBytes], { type: 'application/pdf' })),
    createWritable: vi.fn(async () => {
      const pass = ++writeCount;
      const chunks: Uint8Array[] = [];
      let notified = false;
      return {
        write: vi.fn(async (data: Uint8Array | Blob) => {
          if (!notified) {
            notified = true;
            await hooks?.onWriteStart?.(pass);
          }
          chunks.push(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data.slice());
        }),
        close: vi.fn(async () => {
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
          committedBytes = merged;
          commitCount++;
          hooks?.onCommit?.(pass, merged);
        }),
        abort: vi.fn(async () => {
          chunks.length = 0;
        }),
      };
    }),
  };
  return {
    handle,
    getWriteCount: () => writeCount,
    getCommitCount: () => commitCount,
    readCommitted: () => committedBytes,
  };
}

function makeDocSession(
  id: string,
  fileData: Uint8Array = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
  overrides: Partial<DocumentSession> = {}
): DocumentSession {
  createdDocIds.push(id);
  const now = 1000;
  return {
    id,
    name: `${id}.pdf`,
    fileData,
    pageCount: 1,
    pages: [{
      pageIndex: 0,
      pageNumber: 1,
      width: 200,
      height: 300,
      originalWidth: 200,
      originalHeight: 300,
      rotation: 0,
    }],
    bookmarks: [],
    annotations: {},
    annotationsInitialized: true,
    layers: {},
    activePageIndex: 0,
    createdAt: now,
    lastModifiedAt: now,
    lastSavedAt: now,
    ...overrides,
  };
}

function makeDeferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubBasicDom() {
  const storageMap = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
  vi.stubGlobal('document', {
    getElementById: () => null,
    body: { classList: { contains: () => false, toggle: () => {}, add: () => {}, remove: () => {} }, appendChild: () => {}, removeChild: () => {} },
    createElement: () => ({ click: () => {}, href: '', download: '', remove: () => {}, style: {} }),
  });
  vi.stubGlobal('window', {
    localStorage,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  vi.stubGlobal('localStorage', localStorage);
  return { storageMap, localStorage };
}

function makeSyntheticCanvas(width = 0, height = 0, display = 'block'): HTMLCanvasElement {
  return {
    width,
    height,
    style: { display, opacity: '', clipPath: '' },
    dataset: {},
    parentNode: null,
  } as unknown as HTMLCanvasElement;
}

function makeSyntheticStashPage(opts: {
  pdf?: [number, number];
  chunk?: [number, number];
  annot?: [number, number];
  annotChunk?: [number, number];
  hl?: [number, number];
  hlChunk?: [number, number];
  scratch?: [number, number];
  scratchChunk?: [number, number];
  extraCanvases?: HTMLCanvasElement[];
} = {}): PageDomStashPage {
  const pdfCanvas = makeSyntheticCanvas(...(opts.pdf ?? [0, 0]));
  const chunkCanvas = makeSyntheticCanvas(...(opts.chunk ?? [0, 0]), opts.chunk ? 'block' : 'none');
  const hlCanvas = makeSyntheticCanvas(...(opts.hl ?? [0, 0]));
  const hlChunkCanvas = makeSyntheticCanvas(...(opts.hlChunk ?? [0, 0]), opts.hlChunk ? 'block' : 'none');
  const annotCanvas = makeSyntheticCanvas(...(opts.annot ?? [0, 0]));
  const annotChunkCanvas = makeSyntheticCanvas(...(opts.annotChunk ?? [0, 0]), opts.annotChunk ? 'block' : 'none');
  const scratchCanvas = makeSyntheticCanvas(...(opts.scratch ?? [0, 0]));
  const scratchChunkCanvas = makeSyntheticCanvas(...(opts.scratchChunk ?? [0, 0]), opts.scratchChunk ? 'block' : 'none');
  if (opts.scratch) scratchCanvas.dataset.gpuPrimed = '1';
  if (opts.scratchChunk) scratchChunkCanvas.dataset.gpuPrimed = '1';
  if (opts.chunk) chunkCanvas.dataset.chunkKey = 'k';
  if (opts.annotChunk) annotChunkCanvas.dataset.annotKey = 'k';
  if (opts.hlChunk) hlChunkCanvas.dataset.hlKey = 'k';

  const children = new Set<any>([
    pdfCanvas, chunkCanvas, hlCanvas, hlChunkCanvas,
    annotCanvas, annotChunkCanvas, scratchCanvas, scratchChunkCanvas,
    ...(opts.extraCanvases ?? []),
  ]);
  const classes = new Set<string>(['is-page-rendered']);
  const container: any = {
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    querySelectorAll: (sel: string) => (sel === 'canvas' ? Array.from(children) : []),
    removeChild: (child: any) => {
      children.delete(child);
      child.parentNode = null;
    },
  };
  for (const child of children) {
    child.parentNode = container;
  }

  return {
    container,
    pdfCanvas,
    chunkCanvas,
    hlCanvas,
    hlChunkCanvas,
    annotCanvas,
    annotChunkCanvas,
    scratchCanvas,
    scratchChunkCanvas,
  };
}

afterEach(async () => {
  await waitForActiveSaves();
  await flushPendingSessionSave();
  for (const id of createdDocIds.splice(0)) {
    forgetFileHandle(id);
    forgetSavedSnapshot(id);
    clearDiscardedFlag(id);
    history.removeDocument(id);
  }
  store.closeAllDocumentTabs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Store tab lifecycle & close consistency', () => {
  it('clears per-tab references across repeated open/switch/close cycles and keeps closeAll consistent', () => {
    const observedSizesOnClose: number[] = [];
    const observedRotationsOnClose: Array<Record<number, number>> = [];
    const unsub = store.onTabClosed((tabId) => {
      observedSizesOnClose.push(store.openDocuments.size);
      observedRotationsOnClose.push({ ...store.getPageRotationsForDoc(tabId) });
    });

    try {
      for (let i = 0; i < 15; i++) {
        const docA = makeDocSession(`cycle-a-${i}`);
        const docB = makeDocSession(`cycle-b-${i}`);
        store.setActiveDocument(docA);
        store.setSelectedPageIndices([0]);
        store.rotatePage(0, 90);
        store.setActiveDocument(docB);
        store.switchDocumentTab(docA.id);
        expect(store.selectedPageIndices.size).toBe(0);
        store.setSelectedPageIndices([0]);
        store.switchDocumentTab(docB.id);
        expect(store.selectedPageIndices.size).toBe(0);
        store.closeDocumentTab(docA.id);
        store.closeDocumentTab(docB.id);
      }

      expect(store.openDocuments.size).toBe(0);
      expect(store.documentTabs).toHaveLength(0);
      expect(store.activeDocument).toBeNull();

      // Verify closeAllDocumentTabs removes docs before firing listeners while keeping rotations readable
      observedSizesOnClose.length = 0;
      observedRotationsOnClose.length = 0;
      const d1 = makeDocSession('close-all-1');
      const d2 = makeDocSession('close-all-2');
      store.setActiveDocument(d1);
      store.rotatePage(0, 180);
      store.setActiveDocument(d2);
      store.closeAllDocumentTabs();

      expect(observedSizesOnClose).toEqual([0, 0]);
      expect(observedRotationsOnClose[0]).toEqual({ 0: 180 });
      expect(store.getPageRotationsForDoc(d1.id)).toEqual({});
      expect(store.openDocuments.size).toBe(0);
    } finally {
      unsub();
    }
  });
});

describe('Save snapshot, handle retention, and close/save/reopen races', () => {
  it('clears saved snapshot and file handle immediately when a tab is closed', () => {
    const doc = makeDocSession('close-clears-caches');
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);
    rememberFileHandle(doc.id, { name: 'test.pdf' });

    expect(hasSavedSnapshot(doc.id)).toBe(true);
    expect(hasFileHandle(doc.id)).toBe(true);

    store.closeDocumentTab(doc.id);

    expect(hasSavedSnapshot(doc.id)).toBe(false);
    expect(hasFileHandle(doc.id)).toBe(false);
  });

  it('shares notebook pdfTemplateBytes by reference in saved snapshots while preserving discard rollback', async () => {
    stubBasicDom();
    const templateBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const pdfBytes = await makeTinyPdfBytes(1);
    const doc = makeDocSession('nb-template-share', pdfBytes, {
      notebook: {
        paper: {
          pattern: 'lined',
          paperColor: '#ffffff',
          lineColor: '#cccccc',
          spacing: 24,
          margin: false,
        },
        pageSize: 'a4',
        orientation: 'portrait',
        pdfTemplateBytes: templateBytes,
      },
    });
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);

    // Mutate notebook paper & dirty the document
    doc.notebook!.paper.pattern = 'grid';
    doc.lastModifiedAt = 5000;
    expect(isDocumentDirty(doc.id)).toBe(true);

    const reverted = await discardDocumentChanges(doc.id);
    expect(reverted).toBe(true);
    expect(doc.notebook?.paper.pattern).toBe('lined');
    // Same underlying ArrayBuffer — no extra copy allocated for pdfTemplateBytes
    expect(doc.notebook?.pdfTemplateBytes?.buffer).toBe(templateBytes.buffer);
  });

  it('does not retain snapshot or file handle after a tab closes mid-save, while finishing the write safely', async () => {
    stubBasicDom();
    const pdfBytes = await makeTinyPdfBytes(1);
    const writeStarted = makeDeferred<void>();
    const releaseWrite = makeDeferred<void>();
    let committedBytes = pdfBytes.slice();

    const handle: any = {
      name: 'race.pdf',
      queryPermission: vi.fn(async () => 'granted'),
      requestPermission: vi.fn(async () => 'granted'),
      getFile: vi.fn(async () => new Blob([committedBytes], { type: 'application/pdf' })),
      createWritable: vi.fn(async () => {
        const chunks: Uint8Array[] = [];
        return {
          write: vi.fn(async (data: Uint8Array | Blob) => {
            writeStarted.resolve();
            await releaseWrite.promise;
            chunks.push(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data.slice());
          }),
          close: vi.fn(async () => {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            committedBytes = merged;
          }),
          abort: vi.fn(async () => {}),
        };
      }),
    };

    const doc = makeDocSession('close-mid-save', pdfBytes);
    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);
    rememberFileHandle(doc.id, handle);

    doc.annotations[0] = [makePen('stroke-1', 2500)];
    doc.lastModifiedAt = 2500;

    const savePromise = saveActiveDocument();
    await writeStarted.promise;

    // Close the tab while the disk write is still in flight
    store.closeDocumentTab(doc.id);
    expect(hasSavedSnapshot(doc.id)).toBe(false);
    expect(hasFileHandle(doc.id)).toBe(false);

    releaseWrite.resolve();
    expect(await savePromise).toBe(true);
    await waitForActiveSaves(doc.id);
    await flushPendingSessionSave();

    // Write completed to disk, and closed tab caches were NOT resurrected
    expect(committedBytes.byteLength).toBeGreaterThan(pdfBytes.byteLength);
    expect(hasSavedSnapshot(doc.id)).toBe(false);
    expect(hasFileHandle(doc.id)).toBe(false);
  });

  it('preserves reopened same-id session snapshot and serializes its save behind a closing tab save', async () => {
    stubBasicDom();
    const pdfBytes = await makeTinyPdfBytes(1);
    const firstWriteStarted = makeDeferred<void>();
    const releaseFirstWrite = makeDeferred<void>();
    let committedBytes = pdfBytes.slice();
    let writePass = 0;

    const handle: any = {
      name: 'reopened.pdf',
      queryPermission: vi.fn(async () => 'granted'),
      requestPermission: vi.fn(async () => 'granted'),
      getFile: vi.fn(async () => new Blob([committedBytes], { type: 'application/pdf' })),
      createWritable: vi.fn(async () => {
        const pass = ++writePass;
        const chunks: Uint8Array[] = [];
        return {
          write: vi.fn(async (data: Uint8Array | Blob) => {
            if (pass === 1) {
              firstWriteStarted.resolve();
              await releaseFirstWrite.promise;
            }
            chunks.push(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data.slice());
          }),
          close: vi.fn(async () => {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            committedBytes = merged;
          }),
          abort: vi.fn(async () => {}),
        };
      }),
    };

    const sharedId = 'reopen-same-id-doc';
    const docA = makeDocSession(sharedId, pdfBytes);
    store.setActiveDocument(docA);
    captureSavedSnapshot(docA);
    rememberFileHandle(sharedId, handle);
    docA.annotations[0] = [makePen('from-doc-a', 2000)];
    docA.lastModifiedAt = 2000;

    const saveA = saveActiveDocument();
    await firstWriteStarted.promise;

    // Close docA and immediately reopen the SAME docId with fresh bytes & edits
    store.closeDocumentTab(sharedId);

    const docB = makeDocSession(sharedId, pdfBytes.slice(), {
      createdAt: 3000,
      lastSavedAt: 3000,
      lastModifiedAt: 3000,
    });
    store.setActiveDocument(docB);
    captureSavedSnapshot(docB);
    rememberFileHandle(sharedId, handle);
    docB.annotations[0] = [makePen('from-doc-b', 4000)];
    docB.lastModifiedAt = 4000;

    // Queue save on reopened docB while docA's write is still in flight
    const saveB = saveActiveDocument();

    releaseFirstWrite.resolve();
    expect(await saveA).toBe(true);
    // docB's save should run as a second pass rather than coalescing into closed docA
    await saveB;
    await waitForActiveSaves(sharedId);
    await flushPendingSessionSave();

    expect(writePass).toBe(2);
    expect(hasSavedSnapshot(sharedId)).toBe(true);
    expect(docB.annotations[0].map((a) => a.id)).toEqual(['from-doc-b']);
  });

  it('saves the originally requested reopened session to its own destination when switching to tab B while waiting on old-session settlement', async () => {
    stubBasicDom();
    const baseBytesA1 = await makeTinyPdfBytes(1);
    const baseBytesA2 = await makeTinyPdfBytes(1);
    const baseBytesB = await makeTinyPdfBytes(1);
    const events: string[] = [];

    const firstWriteStarted = makeDeferred<void>();
    const releaseFirstWrite = makeDeferred<void>();

    const destA1 = makeTrackedBrowserHandle('doc-a-old.pdf', baseBytesA1, {
      onWriteStart: async () => {
        events.push('a1:start');
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      },
      onCommit: () => {
        events.push('a1:commit');
      },
    });
    const destA2 = makeTrackedBrowserHandle('doc-a-reopened.pdf', baseBytesA2, {
      onWriteStart: () => {
        events.push('a2:start');
      },
      onCommit: () => {
        events.push('a2:commit');
      },
    });
    const destB = makeTrackedBrowserHandle('doc-b.pdf', baseBytesB, {
      onWriteStart: () => {
        events.push('b:start');
      },
      onCommit: () => {
        events.push('b:commit');
      },
    });

    const sharedId = 'wait-switch-shared-a';
    const docA1 = makeDocSession(sharedId, baseBytesA1, { name: 'doc-a-old.pdf' });
    store.setActiveDocument(docA1);
    captureSavedSnapshot(docA1);
    rememberFileHandle(sharedId, destA1.handle);
    docA1.annotations[0] = [makePen('stroke-a1', 2000)];
    docA1.lastModifiedAt = 2000;

    const saveA1 = saveActiveDocument();
    await firstWriteStarted.promise;

    // Close old A1, reopen A2 with the same id and a distinct destination handle, and open tab B
    store.closeDocumentTab(sharedId);

    const docA2 = makeDocSession(sharedId, baseBytesA2, {
      name: 'doc-a-reopened.pdf',
      createdAt: 3000,
      lastSavedAt: 3000,
      lastModifiedAt: 3000,
    });
    store.setActiveDocument(docA2);
    captureSavedSnapshot(docA2);
    rememberFileHandle(sharedId, destA2.handle);
    docA2.annotations[0] = [makePen('stroke-a2', 4000)];
    docA2.lastModifiedAt = 4000;

    const docB = makeDocSession('wait-switch-other-b', baseBytesB, {
      name: 'doc-b.pdf',
      createdAt: 3500,
      lastSavedAt: 3500,
      lastModifiedAt: 3500,
    });
    store.setActiveDocument(docB);
    captureSavedSnapshot(docB);
    rememberFileHandle(docB.id, destB.handle);
    docB.annotations[0] = [makePen('stroke-b-unsaved', 4500)];
    docB.lastModifiedAt = 4500;

    // Switch back to reopened A2, start saving A2 (waits on A1's active.settled),
    // then immediately switch active tab to B while A1 is still in flight.
    store.switchDocumentTab(sharedId);
    expect(store.activeDocument).toBe(docA2);
    const saveA2 = saveActiveDocument();

    store.switchDocumentTab(docB.id);
    expect(store.activeDocument).toBe(docB);

    // Release A1's write and verify A2 serializes behind A1 and writes to A2's destination, never B
    releaseFirstWrite.resolve();
    expect(await saveA1).toBe(true);
    expect(await saveA2).toBe(true);
    await waitForActiveSaves();
    await flushPendingSessionSave();

    expect(events).toEqual(['a1:start', 'a1:commit', 'a2:start', 'a2:commit']);
    expect(destA1.getWriteCount()).toBe(1);
    expect(destA2.getWriteCount()).toBe(1);
    expect(destB.getWriteCount()).toBe(0);
    expect(destB.handle.createWritable).not.toHaveBeenCalled();

    expect(await extractInkIds(destA1.readCommitted())).toEqual(['stroke-a1']);
    expect(await extractInkIds(destA2.readCommitted())).toEqual(['stroke-a2']);
    expect(await extractInkIds(destB.readCommitted())).toEqual([]);

    // Reopened A2 is clean; active tab B remains dirty and unmodified
    expect(isDocumentDirty(sharedId)).toBe(false);
    expect(docA2.lastSavedAt).toBe(4000);
    expect(store.activeDocument).toBe(docB);
    expect(isDocumentDirty(docB.id)).toBe(true);
    expect(docB.lastSavedAt).toBe(3500);
    expect(docB.annotations[0].map((a) => a.id)).toEqual(['stroke-b-unsaved']);
  });

  it('aborts waiting reopened-session save without touching active tab B when the requested session is closed or discarded while waiting', async () => {
    stubBasicDom();
    const baseBytes = await makeTinyPdfBytes(1);

    // Case 1: reopened A2 is closed while waiting after switching to tab B
    {
      const firstWriteStarted = makeDeferred<void>();
      const releaseFirstWrite = makeDeferred<void>();
      const destA1 = makeTrackedBrowserHandle('abort-close-a1.pdf', baseBytes, {
        onWriteStart: async () => {
          firstWriteStarted.resolve();
          await releaseFirstWrite.promise;
        },
      });
      const destA2 = makeTrackedBrowserHandle('abort-close-a2.pdf', baseBytes);
      const destB = makeTrackedBrowserHandle('abort-close-b.pdf', baseBytes);

      const sharedId = 'wait-abort-close-a';
      const docA1 = makeDocSession(sharedId, baseBytes.slice());
      store.setActiveDocument(docA1);
      captureSavedSnapshot(docA1);
      rememberFileHandle(sharedId, destA1.handle);
      docA1.annotations[0] = [makePen('a1-stroke', 2000)];
      docA1.lastModifiedAt = 2000;

      const saveA1 = saveActiveDocument();
      await firstWriteStarted.promise;

      store.closeDocumentTab(sharedId);

      const docA2 = makeDocSession(sharedId, baseBytes.slice(), { createdAt: 3000, lastSavedAt: 3000, lastModifiedAt: 3000 });
      store.setActiveDocument(docA2);
      captureSavedSnapshot(docA2);
      rememberFileHandle(sharedId, destA2.handle);
      docA2.annotations[0] = [makePen('a2-closed-stroke', 4000)];
      docA2.lastModifiedAt = 4000;

      const docB = makeDocSession('wait-abort-close-b', baseBytes.slice(), { createdAt: 3500, lastSavedAt: 3500, lastModifiedAt: 3500 });
      store.setActiveDocument(docB);
      captureSavedSnapshot(docB);
      rememberFileHandle(docB.id, destB.handle);
      docB.annotations[0] = [makePen('b-untouched-1', 4500)];
      docB.lastModifiedAt = 4500;

      store.switchDocumentTab(sharedId);
      const saveA2 = saveActiveDocument();

      // Switch to B and close A2 before A1 settles
      store.switchDocumentTab(docB.id);
      store.closeDocumentTab(sharedId);

      releaseFirstWrite.resolve();
      expect(await saveA1).toBe(true);
      expect(await saveA2).toBe(false);
      await waitForActiveSaves();
      await flushPendingSessionSave();

      expect(destA2.getWriteCount()).toBe(0);
      expect(destB.getWriteCount()).toBe(0);
      expect(isDocumentDirty(docB.id)).toBe(true);
      expect(docB.lastSavedAt).toBe(3500);
      store.closeAllDocumentTabs();
    }

    // Case 2: reopened A2 is discarded while waiting after switching to tab B
    {
      const firstWriteStarted = makeDeferred<void>();
      const releaseFirstWrite = makeDeferred<void>();
      const destA1 = makeTrackedBrowserHandle('abort-discard-a1.pdf', baseBytes, {
        onWriteStart: async () => {
          firstWriteStarted.resolve();
          await releaseFirstWrite.promise;
        },
      });
      const destA2 = makeTrackedBrowserHandle('abort-discard-a2.pdf', baseBytes);
      const destB = makeTrackedBrowserHandle('abort-discard-b.pdf', baseBytes);

      const sharedId = 'wait-abort-discard-a';
      const docA1 = makeDocSession(sharedId, baseBytes.slice());
      store.setActiveDocument(docA1);
      captureSavedSnapshot(docA1);
      rememberFileHandle(sharedId, destA1.handle);
      docA1.annotations[0] = [makePen('a1-stroke-d', 2000)];
      docA1.lastModifiedAt = 2000;

      const saveA1 = saveActiveDocument();
      await firstWriteStarted.promise;

      store.closeDocumentTab(sharedId);

      const docA2 = makeDocSession(sharedId, baseBytes.slice(), { createdAt: 3000, lastSavedAt: 3000, lastModifiedAt: 3000 });
      store.setActiveDocument(docA2);
      captureSavedSnapshot(docA2);
      rememberFileHandle(sharedId, destA2.handle);
      docA2.annotations[0] = [makePen('a2-discarded-stroke', 4000)];
      docA2.lastModifiedAt = 4000;

      const docB = makeDocSession('wait-abort-discard-b', baseBytes.slice(), { createdAt: 3500, lastSavedAt: 3500, lastModifiedAt: 3500 });
      store.setActiveDocument(docB);
      captureSavedSnapshot(docB);
      rememberFileHandle(docB.id, destB.handle);
      docB.annotations[0] = [makePen('b-untouched-2', 4500)];
      docB.lastModifiedAt = 4500;

      store.switchDocumentTab(sharedId);
      const saveA2 = saveActiveDocument();

      // Switch to B and discard A2's unsaved changes while A1 is still in flight
      store.switchDocumentTab(docB.id);
      const discardPromise = discardDocumentChanges(sharedId);

      releaseFirstWrite.resolve();
      expect(await saveA1).toBe(true);
      expect(await saveA2).toBe(false);
      expect(await discardPromise).toBe(true);
      await waitForActiveSaves();
      await flushPendingSessionSave();

      expect(destA2.getWriteCount()).toBe(0);
      expect(destB.getWriteCount()).toBe(0);
      expect(docA2.annotations[0] ?? []).toEqual([]);
      expect(isDocumentDirty(sharedId)).toBe(false);
      expect(isDocumentDirty(docB.id)).toBe(true);
      expect(docB.lastSavedAt).toBe(3500);
    }
  });

  it('prevents an old closed session completion from overwriting a newer session persisted file handle for the same id', async () => {
    const baseBytes = await makeTinyPdfBytes(1);
    const saveHandleSpy = vi.spyOn(storage, 'savePersistedFileHandle').mockResolvedValue(undefined);
    vi.spyOn(storage, 'getPersistedFileHandle').mockResolvedValue(undefined);

    // Subcase 1: newer session stays open with its own handle while old first-time save completes
    {
      const writeStarted = makeDeferred<void>();
      const releaseWrite = makeDeferred<void>();
      const oldDest = makeTrackedBrowserHandle('old-picked.pdf', new Uint8Array(0), {
        onWriteStart: async () => {
          writeStarted.resolve();
          await releaseWrite.promise;
        },
      });
      const newDest = makeTrackedBrowserHandle('new-reopened.pdf', baseBytes);

      stubBasicDom();
      (window as any).showSaveFilePicker = vi.fn(async () => oldDest.handle);

      const sharedId = 'persisted-handle-race-live';
      const oldDoc = makeDocSession(sharedId, baseBytes.slice());
      store.setActiveDocument(oldDoc);
      captureSavedSnapshot(oldDoc);
      oldDoc.annotations[0] = [makePen('old-first-save', 2000)];
      oldDoc.lastModifiedAt = 2000;

      const oldSave = saveActiveDocument();
      await writeStarted.promise;

      // Close old session and reopen a new session for the same id with a new handle
      store.closeDocumentTab(sharedId);
      const newDoc = makeDocSession(sharedId, baseBytes.slice(), { createdAt: 3000, lastSavedAt: 3000, lastModifiedAt: 3000 });
      store.setActiveDocument(newDoc);
      captureSavedSnapshot(newDoc);
      rememberFileHandle(sharedId, newDest.handle);

      saveHandleSpy.mockClear();
      releaseWrite.resolve();
      expect(await oldSave).toBe(true);
      await waitForActiveSaves(sharedId);
      await flushPendingSessionSave();

      // Old session completion must NOT persist oldDest.handle over newDest.handle
      expect(saveHandleSpy).not.toHaveBeenCalledWith(sharedId, oldDest.handle);
      expect(saveHandleSpy).not.toHaveBeenCalled();

      // Saving the reopened session uses newDest.handle, not oldDest.handle
      newDoc.annotations[0] = [makePen('new-save', 4000)];
      newDoc.lastModifiedAt = 4000;
      expect(await saveActiveDocument()).toBe(true);
      expect(newDest.getWriteCount()).toBe(1);
      expect(oldDest.getWriteCount()).toBe(1);
      store.closeAllDocumentTabs();
    }

    // Subcase 2: newer session remembers a new handle and closes before old session completes
    {
      const writeStarted = makeDeferred<void>();
      const releaseWrite = makeDeferred<void>();
      const oldDest = makeTrackedBrowserHandle('old-picked-2.pdf', new Uint8Array(0), {
        onWriteStart: async () => {
          writeStarted.resolve();
          await releaseWrite.promise;
        },
      });
      const newDest = makeTrackedBrowserHandle('new-reopened-2.pdf', baseBytes);

      stubBasicDom();
      (window as any).showSaveFilePicker = vi.fn(async () => oldDest.handle);

      const sharedId = 'persisted-handle-race-closed-newer';
      const oldDoc = makeDocSession(sharedId, baseBytes.slice());
      store.setActiveDocument(oldDoc);
      captureSavedSnapshot(oldDoc);
      oldDoc.annotations[0] = [makePen('old-first-save-2', 2000)];
      oldDoc.lastModifiedAt = 2000;

      const oldSave = saveActiveDocument();
      await writeStarted.promise;

      store.closeDocumentTab(sharedId);
      const newDoc = makeDocSession(sharedId, baseBytes.slice(), { createdAt: 3000, lastSavedAt: 3000, lastModifiedAt: 3000 });
      store.setActiveDocument(newDoc);
      rememberFileHandle(sharedId, newDest.handle);
      store.closeDocumentTab(sharedId);

      saveHandleSpy.mockClear();
      releaseWrite.resolve();
      expect(await oldSave).toBe(true);
      await waitForActiveSaves(sharedId);
      await flushPendingSessionSave();

      expect(saveHandleSpy).not.toHaveBeenCalledWith(sharedId, oldDest.handle);
      expect(saveHandleSpy).not.toHaveBeenCalled();
    }
  });
});

describe('Storage position debounce timer cancellation', () => {
  it('cancels pending position timers on deleteRecentDocument and clearAllStorage', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { storageMap } = stubBasicDom();
    const doc = makeDocSession('pos-timer-doc', undefined, {
      activePageIndex: 3,
      savedScrollTop: 420,
      savedScrollLeft: 10,
    });

    persistDocPosition(doc);
    // Delete before the 400ms debounce fires
    await deleteRecentDocument(doc.id);
    await vi.advanceTimersByTimeAsync(500);

    expect(storageMap.has(`veditor:doc-pos:${doc.id}`)).toBe(false);

    // Flush writes immediately and cancels the timer cleanly
    persistDocPosition(doc);
    await flushDocPosition(doc);
    expect(storageMap.has(`veditor:doc-pos:${doc.id}`)).toBe(true);

    // clearAllStorage cancels pending timers too
    storageMap.clear();
    persistDocPosition(doc);
    await clearAllStorage();
    await vi.advanceTimersByTimeAsync(500);
    expect(storageMap.has(`veditor:doc-pos:${doc.id}`)).toBe(false);
  });
});

describe('AutoRecover in-flight delete race & signature pruning', () => {
  it('awaits in-flight write on deleteSnapshot and never resurrects tracked signature or backend row', async () => {
    const rows = new Map<string, string>();
    const writeStarted = makeDeferred<void>();
    const releaseWrite = makeDeferred<void>();

    const backend: AutoRecoverBackend = {
      async write(docId, jsonText) {
        writeStarted.resolve();
        await releaseWrite.promise;
        rows.set(docId, jsonText);
      },
      async list() {
        return Array.from(rows.values());
      },
      async delete(docId) {
        rows.delete(docId);
      },
      async clearAll() {
        rows.clear();
      },
    };

    const manager = new AutoRecoverManager(backend);
    const doc = makeDocSession('ar-race-doc', undefined, {
      lastSavedAt: 1000,
      lastModifiedAt: 5000,
      annotations: { 0: [makePen('ar-pen-1', 5000)] },
    });
    const openDocs = new Map<string, DocumentSession>([[doc.id, doc]]);
    manager.setDocumentsProvider(() => openDocs.values());
    manager.setDirtyPredicate((id) => openDocs.has(id));

    const cyclePromise = manager.runSnapshotCycle();
    await writeStarted.promise;

    // Tab closes and requests delete while write is in flight
    openDocs.delete(doc.id);
    const deletePromise = manager.deleteSnapshot(doc.id);

    releaseWrite.resolve();
    await Promise.all([cyclePromise, deletePromise]);

    expect(rows.size).toBe(0);
    expect(manager.getTrackedSignatureCount()).toBe(0);
  });

  it('prunes tracked signatures for closed documents on subsequent cycles', async () => {
    const rows = new Map<string, string>();
    const backend: AutoRecoverBackend = {
      async write(docId, jsonText) { rows.set(docId, jsonText); },
      async list() { return Array.from(rows.values()); },
      async delete(docId) { rows.delete(docId); },
      async clearAll() { rows.clear(); },
    };

    const manager = new AutoRecoverManager(backend);
    const doc1 = makeDocSession('ar-prune-1', undefined, { lastSavedAt: 1000, lastModifiedAt: 2000 });
    const doc2 = makeDocSession('ar-prune-2', undefined, { lastSavedAt: 1000, lastModifiedAt: 2000 });
    const openDocs = new Map<string, DocumentSession>([
      [doc1.id, doc1],
      [doc2.id, doc2],
    ]);
    manager.setDocumentsProvider(() => openDocs.values());
    manager.setDirtyPredicate((id) => openDocs.has(id));

    await manager.runSnapshotCycle();
    expect(manager.getTrackedSignatureCount()).toBe(2);

    // doc1 closes without deleteSnapshot (e.g. abrupt removal)
    openDocs.delete(doc1.id);
    await manager.runSnapshotCycle();
    expect(manager.getTrackedSignatureCount()).toBe(1);
  });
});

describe('HeaderComponent listener hygiene', () => {
  it('registers only one resize listener on tiling WM detection and removes all listeners on destroy', async () => {
    const windowListeners = new Map<string, Set<Function>>();
    const docListeners = new Map<string, Set<Function>>();
    const containerListeners = new Map<string, Set<Function>>();

    const addTo = (map: Map<string, Set<Function>>, type: string, fn: Function) => {
      let set = map.get(type);
      if (!set) { set = new Set(); map.set(type, set); }
      set.add(fn);
    };
    const removeFrom = (map: Map<string, Set<Function>>, type: string, fn: Function) => {
      map.get(type)?.delete(fn);
    };

    const tilingDeferred = makeDeferred<boolean>();
    const maxDeferred = makeDeferred<boolean>();
    const unsubMaxSpy = vi.fn();

    vi.spyOn(platform, 'isDesktop').mockReturnValue(true);
    vi.spyOn(platform, 'isTauri').mockReturnValue(false);
    vi.spyOn(platform, 'detectTilingWM').mockReturnValue(tilingDeferred.promise);
    vi.spyOn(platform, 'isDesktopWindowMaximized').mockReturnValue(maxDeferred.promise);
    vi.spyOn(platform, 'onDesktopWindowMaximizedChanged').mockReturnValue(unsubMaxSpy);

    const container: any = {
      innerHTML: '',
      addEventListener: vi.fn((type: string, fn: Function) => addTo(containerListeners, type, fn)),
      removeEventListener: vi.fn((type: string, fn: Function) => removeFrom(containerListeners, type, fn)),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const fakeDoc: any = {
      fullscreenElement: null,
      getElementById: () => null,
      body: {
        classList: {
          contains: () => false,
          toggle: () => {},
          add: () => {},
          remove: () => {},
        },
      },
      addEventListener: vi.fn((type: string, fn: Function) => addTo(docListeners, type, fn)),
      removeEventListener: vi.fn((type: string, fn: Function) => removeFrom(docListeners, type, fn)),
    };
    const fakeWin: any = {
      innerWidth: 1440,
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: vi.fn((type: string, fn: Function) => addTo(windowListeners, type, fn)),
      removeEventListener: vi.fn((type: string, fn: Function) => removeFrom(windowListeners, type, fn)),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWin);

    const header = new HeaderComponent(container, () => {}, () => {});
    expect(windowListeners.get('resize')?.size ?? 0).toBe(1);
    const fsListenersBeforeDestroy = docListeners.get('fullscreenchange')?.size ?? 0;

    // Resolve tiling WM as true — must NOT add a duplicate resize listener
    tilingDeferred.resolve(true);
    maxDeferred.resolve(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(windowListeners.get('resize')?.size ?? 0).toBe(1);

    header.destroy();

    expect(unsubMaxSpy).toHaveBeenCalledTimes(1);
    expect(windowListeners.get('resize')?.size ?? 0).toBe(0);
    expect(windowListeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(windowListeners.get('veditor:fullscreenchange')?.size ?? 0).toBe(0);
    expect(docListeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(docListeners.get('keydown')?.size ?? 0).toBe(0);
    // HeaderComponent removes its own fullscreenchange listener (leaving any singleton initFullscreenSync listener untouched)
    expect(docListeners.get('fullscreenchange')?.size ?? 0).toBe(Math.max(0, fsListenersBeforeDestroy - 1));
    expect(containerListeners.get('mouseenter')?.size ?? 0).toBe(0);
    expect(containerListeners.get('mouseleave')?.size ?? 0).toBe(0);
    expect(containerListeners.get('mousedown')?.size ?? 0).toBe(0);
    expect(containerListeners.get('dblclick')?.size ?? 0).toBe(0);

    // Verify store subscription was removed: notify must not re-render destroyed header
    const renderSpy = vi.spyOn(header, 'render');
    store.notify();
    expect(renderSpy).not.toHaveBeenCalled();
  });
});

describe('Page DOM stash hard pixel cap & reactivation safety', () => {
  it('releases scratch canvases, trims chunk layers, then evicts farthest off-screen pages to stay under MAX_STASH_PIXELS', () => {
    const stash = new Map<string, PageDomStashEntry>();

    // Single tab with 4 pages:
    // Each page has 2000x3000 pdf (6M px) + 2000x2000 chunk (4M px) + 2000x2000 scratch (4M px)
    // Total = 56M px (> 24M px cap).
    // After dropping scratch (40M px) and chunks (24M px), all 4 pdfCanvas pages fit right at 24M px!
    const rendered = new Map<number, PageDomStashPage>();
    const shells = new Map<number, HTMLElement>();
    for (let i = 0; i < 4; i++) {
      const p = makeSyntheticStashPage({
        pdf: [2000, 3000],
        chunk: [2000, 2000],
        annotChunk: [1000, 1000],
        scratch: [2000, 2000],
      });
      rendered.set(i, p);
      shells.set(i, p.container);
    }
    stash.set('tab-heavy', { sig: 's1', rendered, shells });

    enforcePageDomStashBudget(stash, () => 2, 4, MAX_STASH_PIXELS);

    expect(stash.has('tab-heavy')).toBe(true);
    expect(countPageDomStashPixels(stash)).toBeLessThanOrEqual(MAX_STASH_PIXELS);
    // Scratch & chunk canvases were released, annotations marked for repaint, pdf canvases preserved
    for (const p of stash.get('tab-heavy')!.rendered.values()) {
      expect(p.scratchCanvas.width).toBe(0);
      expect(p.chunkCanvas!.width).toBe(0);
      expect(p.annotChunkCanvas!.width).toBe(0);
      expect(p.needsRepaint).toBe(true);
      expect(p.pdfCanvas.width).toBe(2000);
    }
  });

  it('evicts farthest off-screen pages when a single tab still exceeds cap after dropping chunks', () => {
    const stash = new Map<string, PageDomStashEntry>();
    // 5 pages x 8M px each = 40M px (> 24M px cap). Active page is 2.
    // Should keep pages 1, 2, 3 (24M px) and evict pages 0 and 4.
    const rendered = new Map<number, PageDomStashPage>();
    const shells = new Map<number, HTMLElement>();
    for (let i = 0; i < 5; i++) {
      const p = makeSyntheticStashPage({ pdf: [2000, 4000] }); // 8M px each
      rendered.set(i, p);
      shells.set(i, p.container);
    }
    const page0 = rendered.get(0)!;
    const page4 = rendered.get(4)!;
    stash.set('tab-5p', { sig: 's1', rendered, shells });

    enforcePageDomStashBudget(stash, () => 2, 4, MAX_STASH_PIXELS);

    expect(countPageDomStashPixels(stash)).toBeLessThanOrEqual(MAX_STASH_PIXELS);
    const remaining = stash.get('tab-5p')!.rendered;
    expect(remaining.has(2)).toBe(true);
    expect(remaining.has(1)).toBe(true);
    expect(remaining.has(3)).toBe(true);
    expect(remaining.has(0)).toBe(false);
    expect(remaining.has(4)).toBe(false);
    expect(page0.pdfCanvas.width).toBe(0);
    expect(page4.pdfCanvas.width).toBe(0);
  });

  it('evicts a single oversized detached tab completely (including extra canvases in container) when 1 page exceeds cap', () => {
    const stash = new Map<string, PageDomStashEntry>();
    const extraCanvas = makeSyntheticCanvas(4000, 4000); // 16M px
    const giantPage = makeSyntheticStashPage({
      pdf: [4000, 4000], // 16M px -> total 32M px > 24M px cap
      extraCanvases: [extraCanvas],
    });
    const rendered = new Map<number, PageDomStashPage>([[0, giantPage]]);
    const shells = new Map<number, HTMLElement>([[0, giantPage.container]]);
    stash.set('tab-giant', { sig: 's1', rendered, shells });

    enforcePageDomStashBudget(stash, () => 0, 4, MAX_STASH_PIXELS);

    expect(stash.size).toBe(0);
    expect(countPageDomStashPixels(stash)).toBe(0);
    expect(giantPage.pdfCanvas.width).toBe(0);
    expect(extraCanvas.width).toBe(0);
  });

  it('keeps main.ts tab cleanup, read-only annotationsInitialized, and stash budget wired', () => {
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
    const setupIdx = mainSrc.indexOf('this.setupTabCleanup();');
    const restoreIdx = mainSrc.indexOf('await this.restoreActiveSession();');
    expect(setupIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(setupIdx);
    expect(mainSrc).toContain('annotationsInitialized: true,');
    expect(mainSrc).toContain('enforcePageDomStashBudget(');
    expect(mainSrc).toContain('this.cancelPostOpenTasks(tabId, !wasDiscarded);');
  });
});
