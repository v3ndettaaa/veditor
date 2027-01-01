import { viewMemoryBudget } from '../src/core/view-memory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import type * as pdfjsLib from 'pdfjs-dist';

const pdfjsHooks = vi.hoisted(() => ({
  getDocumentOverride: null as null | ((...args: any[]) => any),
}));

vi.mock('pdfjs-dist', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pdfjs-dist')>();
  return {
    ...actual,
    getDocument: (...args: any[]) =>
      pdfjsHooks.getDocumentOverride
        ? pdfjsHooks.getDocumentOverride(...args)
        : actual.getDocument(...(args as [any])),
  };
});

import {
  HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES,
  MAX_INACTIVE_CACHED_SESSIONS,
  MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS,
  MAX_INACTIVE_HEAVY_RENDERED_BITMAPS,
  MAX_INACTIVE_HEAVY_SESSIONS,
  MAX_INACTIVE_PREVIEW_BITMAPS,
  MAX_INACTIVE_RENDERED_BITMAPS,
  MemoryPDFDataRangeTransport,
  PDFEngine,
} from '../src/core/pdf-engine';

async function createSyntheticPdfBytes(options: {
  pages?: number;
  width?: number;
  height?: number;
  padBytes?: number;
  label?: string;
} = {}): Promise<Uint8Array> {
  const {
    pages = 1,
    width = 600,
    height = 800,
    padBytes = 0,
    label = 'Page',
  } = options;
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = pdf.addPage([width, height]);
    page.drawText(`${label}-${i + 1}`, { x: 40, y: Math.max(40, height - 60), size: 12 });
  }
  if (padBytes > 0) {
    pdf.context.register(pdf.context.stream(new Uint8Array(padBytes)));
  }
  return new Uint8Array(await pdf.save({ useObjectStreams: false }));
}

function makeFakeCanvas(width = 800, height = 1000) {
  return {
    width,
    height,
    isConnected: true,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    getContext: vi.fn(() => ({
      save: vi.fn(),
      restore: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: '#ffffff',
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
    })),
  } as unknown as HTMLCanvasElement;
}

afterEach(() => {
  pdfjsHooks.getDocumentOverride = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PDFEngine memory retention bounds & worker lifecycle', () => {
  it('bounds live heavy sessions when switching across 5 large PDFs while preserving A<->B fast activation', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const tasksByDoc = new Map<string, pdfjsLib.PDFDocumentLoadingTask>();

    try {
      // 2200x2800pt pages classify as heavy documents without needing 130+ MiB of fixture RAM
      const heavyBytes = await createSyntheticPdfBytes({ pages: 2, width: 2200, height: 2800, label: 'Heavy' });

      for (let i = 1; i <= 5; i++) {
        const id = `heavy-${i}`;
        await engine.loadFromBytes(heavyBytes, id);
        expect(engine.isCurrentDocHeavy).toBe(true);
        tasksByDoc.set(id, engine.pdfDocument!.loadingTask);
      }

      // 1 active + MAX_INACTIVE_HEAVY_SESSIONS (1) = 2 live sessions max
      expect(internal._docSessions.size).toBe(1 + MAX_INACTIVE_HEAVY_SESSIONS);
      expect(Array.from(internal._docSessions.keys())).toEqual(['heavy-4', 'heavy-5']);

      // Evicted docs must have their PDF.js loading tasks/workers destroyed
      expect(tasksByDoc.get('heavy-1')?.destroyed).toBe(true);
      expect(tasksByDoc.get('heavy-2')?.destroyed).toBe(true);
      expect(tasksByDoc.get('heavy-3')?.destroyed).toBe(true);
      expect(tasksByDoc.get('heavy-4')?.destroyed).toBe(false);
      expect(tasksByDoc.get('heavy-5')?.destroyed).toBe(false);

      // Fast activation between the 2 most-recent large PDFs stays synchronous (<1ms)
      expect(engine.activateCachedDocument('heavy-4')).toBe(true);
      expect(engine.currentDocId).toBe('heavy-4');
      expect(engine.activateCachedDocument('heavy-5')).toBe(true);
      expect(engine.currentDocId).toBe('heavy-5');

      // Evicted doc returns false from activateCachedDocument and reloads cleanly on demand
      expect(engine.activateCachedDocument('heavy-1')).toBe(false);
      const reloadedMeta = await engine.loadFromBytes(heavyBytes, 'heavy-1');
      expect(reloadedMeta.pageCount).toBe(2);
      expect(engine.currentDocId).toBe('heavy-1');
      expect(internal._docSessions.size).toBe(1 + MAX_INACTIVE_HEAVY_SESSIONS);
      expect(Array.from(internal._docSessions.keys())).toEqual(['heavy-5', 'heavy-1']);
      expect(tasksByDoc.get('heavy-4')?.destroyed).toBe(true);

      // Closing remaining tabs tears down every session and worker
      engine.unloadDoc('heavy-5');
      engine.unloadDoc('heavy-1');
      expect(internal._docSessions.size).toBe(0);
      expect(engine.pdfDocument).toBeNull();
      expect(tasksByDoc.get('heavy-5')?.destroyed).toBe(true);
    } finally {
      engine.destroy();
    }
  });

  it('aborts evicted >25 MiB MemoryPDFDataRangeTransport buffers without detaching shared source bytes', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const largeBytes = await createSyntheticPdfBytes({
      pages: 1,
      padBytes: HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES + 64 * 1024,
      label: 'RangeHeavy',
    });
    expect(largeBytes.byteLength).toBeGreaterThan(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES);

    try {
      await engine.loadFromBytes(largeBytes, 'big-1');
      const session1 = internal._docSessions.get('big-1');
      const range1 = session1.range as MemoryPDFDataRangeTransport;
      const task1 = session1.doc.loadingTask as pdfjsLib.PDFDocumentLoadingTask;
      expect(range1).toBeInstanceOf(MemoryPDFDataRangeTransport);

      await engine.loadFromBytes(largeBytes, 'big-2');
      await engine.loadFromBytes(largeBytes, 'big-3');

      // big-1 evicted: range transport aborted synchronously (master buffer ref dropped) + worker destroyed
      expect(internal._docSessions.has('big-1')).toBe(false);
      expect((range1 as any)._data).toBeNull();
      expect(task1.destroyed).toBe(true);

      // Shared source Uint8Array (e.g. read-only tab sharing) remains intact and undetached
      expect(largeBytes.byteLength).toBeGreaterThan(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES);
      expect(engine.activateCachedDocument('big-2')).toBe(true);
    } finally {
      engine.destroy();
    }
  });

  it('bounds normal inactive sessions and never evicts password-protected sessions', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const bytes = await createSyntheticPdfBytes({ pages: 1, width: 600, height: 800, label: 'Norm' });
    const heavyBytes = await createSyntheticPdfBytes({ pages: 1, width: 2200, height: 2800, label: 'Heavy' });

    try {
      // Load 5 normal PDFs -> 1 active + MAX_INACTIVE_CACHED_SESSIONS (2) = 3 live
      const tasks = new Map<string, pdfjsLib.PDFDocumentLoadingTask>();
      for (let i = 1; i <= 5; i++) {
        const id = `norm-${i}`;
        await engine.loadFromBytes(bytes, id);
        tasks.set(id, engine.pdfDocument!.loadingTask);
      }
      expect(internal._docSessions.size).toBe(1 + MAX_INACTIVE_CACHED_SESSIONS);
      expect(Array.from(internal._docSessions.keys())).toEqual(['norm-3', 'norm-4', 'norm-5']);
      expect(tasks.get('norm-1')?.destroyed).toBe(true);
      expect(tasks.get('norm-2')?.destroyed).toBe(true);

      // Load a session with a user password (marked isEncrypted) and then switch through 3 heavy PDFs
      await engine.loadFromBytes(bytes, 'enc-1', true, 'secret-password');
      const encTask = engine.pdfDocument!.loadingTask;
      expect(internal._docSessions.get('enc-1').isEncrypted).toBe(true);

      await engine.loadFromBytes(heavyBytes, 'h-1');
      await engine.loadFromBytes(heavyBytes, 'h-2');
      await engine.loadFromBytes(heavyBytes, 'h-3');

      // Encrypted session is pinned (never evicted) while non-encrypted heavy sessions stay bounded
      expect(internal._docSessions.has('enc-1')).toBe(true);
      expect(encTask.destroyed).toBe(false);
      expect(engine.activateCachedDocument('enc-1')).toBe(true);

      // Explicit close (unloadDoc) still tears down encrypted session completely
      engine.unloadDoc('enc-1');
      expect(internal._docSessions.has('enc-1')).toBe(false);
      expect(encTask.destroyed).toBe(true);
    } finally {
      engine.destroy();
    }
  });

  it('trims inactive heavy and normal caches aggressively and runs doc.cleanup() after cancelling active renders', () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const events: string[] = [];

    vi.stubGlobal('document', {
      createElement: () => makeFakeCanvas(200, 260),
    });

    const mkSession = (name: string, isHeavyDocument: boolean) => {
      const pageCache = new Map<number, any>();
      for (let i = 0; i < 3; i++) {
        pageCache.set(i, { cleanup: vi.fn(() => events.push(`${name}:pageCleanup:${i}`)) });
      }
      const renderedBitmaps = new Map<string, any>();
      for (let i = 0; i < 5; i++) {
        renderedBitmaps.set(`${i}@1.000:0`, {
          pageIndex: i,
          width: 1200,
          height: 1600,
          scale: 1,
          rotation: 0,
          canvas: makeFakeCanvas(1200, 1600),
        });
      }
      const previewBitmaps = new Map<number, any>();
      for (let i = 0; i < 12; i++) {
        previewBitmaps.set(i, {
          pageIndex: i,
          width: 200,
          height: 260,
          scale: 0.2,
          rotation: 0,
          canvas: makeFakeCanvas(200, 260),
        });
      }
      const doc = {
        numPages: 12,
        cleanup: vi.fn(() => {
          events.push(`${name}:docCleanup`);
          return Promise.resolve();
        }),
        loadingTask: { destroy: vi.fn(() => Promise.resolve()) },
      };
      return {
        doc,
        pageCache,
        renderedBitmaps,
        previewBitmaps,
        isHeavyDocument,
        metaFilled: true,
        meta: { pageCount: 12, pages: [], bookmarks: [] },
      };
    };

    const heavyA = mkSession('heavyA', true);
    const normB = mkSession('normB', false);
    const targetC = mkSession('targetC', false);

    internal._docSessions.set('heavyA', heavyA);
    internal._docSessions.set('normB', normB);
    internal._docSessions.set('targetC', targetC);

    // Make heavyA active with an in-flight render task
    internal._pdfDoc = heavyA.doc;
    internal._pageCache = heavyA.pageCache;
    internal._renderedBitmaps = heavyA.renderedBitmaps;
    internal._previewBitmaps = heavyA.previewBitmaps;
    internal._currentDocId = 'heavyA';
    internal._currentDocIsHeavy = true;
    internal._activeRenderTasks.set(0, { cancel: vi.fn(() => events.push('heavyA:renderCancel')) });

    const heavyBitmapsBefore = Array.from(heavyA.renderedBitmaps.values()).map((b: any) => b.canvas);
    expect(engine.activateCachedDocument('normB')).toBe(true);

    // Render task MUST be cancelled BEFORE doc.cleanup() runs
    expect(events.indexOf('heavyA:renderCancel')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('heavyA:docCleanup')).toBeGreaterThan(events.indexOf('heavyA:renderCancel'));
    expect(heavyA.pageCache.size).toBe(0);
    expect(heavyA.renderedBitmaps.size).toBe(MAX_INACTIVE_HEAVY_RENDERED_BITMAPS);
    expect(heavyA.previewBitmaps.size).toBeLessThanOrEqual(MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS);
    expect(heavyBitmapsBefore.every((c) => c.width === 0 && c.height === 0)).toBe(true);

    // Switch from normal doc B to C -> B keeps at most 1 full-res bitmap & 8 previews and calls doc.cleanup()
    expect(engine.activateCachedDocument('targetC')).toBe(true);
    expect(normB.pageCache.size).toBe(0);
    expect(normB.renderedBitmaps.size).toBeLessThanOrEqual(MAX_INACTIVE_RENDERED_BITMAPS);
    expect(normB.previewBitmaps.size).toBeLessThanOrEqual(MAX_INACTIVE_PREVIEW_BITMAPS);
    expect(normB.doc.cleanup).toHaveBeenCalledOnce();

    engine.destroy();
  });
});

describe('PDFEngine cancelled loads, stale races, orphan sessions & safe disposal', () => {
  it('immediately aborts range transport and destroys in-flight loadingTask when unloaded mid-load', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const largeBytes = await createSyntheticPdfBytes({
      pages: 1,
      padBytes: HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES + 1024,
    });

    let capturedRange: MemoryPDFDataRangeTransport | undefined;
    let rejectTask!: (err: Error) => void;
    const destroySpy = vi.fn(() => {
      rejectTask(new Error('Worker destroyed'));
      return Promise.resolve();
    });

    const getDocSpy = vi.fn((params: any) => {
      capturedRange = params.range;
      return {
        promise: new Promise((_resolve, reject) => {
          rejectTask = reject;
        }),
        destroy: destroySpy,
      } as any;
    });
    pdfjsHooks.getDocumentOverride = getDocSpy;

    try {
      const pending = engine.loadFromBytes(largeBytes, 'closing-mid-load');
      // Wait for ensurePdfWorkerReady + getDocument invocation
      await vi.waitFor(() => {
        expect(getDocSpy).toHaveBeenCalledTimes(1);
      });

      engine.unloadDoc('closing-mid-load');
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

      // Must NOT fall back to full-buffer copy on abort; must abort range and destroy task immediately
      expect(getDocSpy).toHaveBeenCalledTimes(1);
      expect(destroySpy).toHaveBeenCalledTimes(1);
      expect((capturedRange as any)?._data).toBeNull();
      expect(internal.pendingLoads.size).toBe(0);
      expect(internal._docSessions.has('closing-mid-load')).toBe(false);
    } finally {
      engine.destroy();
    }
  });

  it('cancels an older in-flight load for the same docId so stale bytes cannot clobber a newer load', async () => {
    const engine = new PDFEngine();
    const bytes = await createSyntheticPdfBytes({ pages: 1 });

    let callCount = 0;
    let resolveFirst!: (doc: any) => void;
    const firstDestroy = vi.fn(() => Promise.resolve());
    const secondDestroy = vi.fn(() => Promise.resolve());

    const makeFakeDoc = (tag: string, destroyFn: ReturnType<typeof vi.fn>) => ({
      tag,
      numPages: 1,
      loadingTask: { destroy: destroyFn },
      getPage: async () => ({
        getViewport: () => ({ width: 600, height: 800, rotation: 0 }),
        cleanup: vi.fn(),
      }),
      getOutline: async () => null,
    });

    pdfjsHooks.getDocumentOverride = () => {
      callCount++;
      if (callCount === 1) {
        return {
          promise: new Promise((resolve) => {
            resolveFirst = resolve;
          }),
          destroy: firstDestroy,
        } as any;
      }
      return {
        promise: Promise.resolve(makeFakeDoc('fresh', secondDestroy)),
        destroy: secondDestroy,
      } as any;
    };

    try {
      const staleLoad = engine.loadFromBytes(bytes, 'same-doc', true);
      await vi.waitFor(() => expect(callCount).toBe(1));

      const freshLoad = engine.loadFromBytes(bytes, 'same-doc', true);
      await expect(freshLoad).resolves.toMatchObject({ pageCount: 1 });
      expect((engine.pdfDocument as any)?.tag).toBe('fresh');

      // Even if the older promise resolves late, it must be discarded and destroyed
      resolveFirst(makeFakeDoc('stale', firstDestroy));
      await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });

      expect(firstDestroy).toHaveBeenCalled();
      expect(secondDestroy).not.toHaveBeenCalled();
      expect((engine.pdfDocument as any)?.tag).toBe('fresh');
    } finally {
      engine.destroy();
    }
  });

  it('disposes superseded background loads instead of evicting newer active/warm sessions', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const heavyBytes = await createSyntheticPdfBytes({ pages: 1, width: 2200, height: 2800 });

    let resolveOld!: (doc: any) => void;
    const oldDestroy = vi.fn(() => Promise.resolve());
    const newDestroy1 = vi.fn(() => Promise.resolve());
    const newDestroy2 = vi.fn(() => Promise.resolve());
    let call = 0;

    const mkHeavyDoc = (tag: string, destroy: ReturnType<typeof vi.fn>) => ({
      tag,
      numPages: 1,
      cleanup: vi.fn(() => Promise.resolve()),
      loadingTask: { destroy },
      getPage: async () => ({
        getViewport: () => ({ width: 2200, height: 2800, rotation: 0 }),
        cleanup: vi.fn(),
      }),
      getOutline: async () => null,
    });

    pdfjsHooks.getDocumentOverride = () => {
      call++;
      if (call === 1) {
        return { promise: new Promise((r) => { resolveOld = r; }), destroy: oldDestroy } as any;
      }
      if (call === 2) {
        return { promise: Promise.resolve(mkHeavyDoc('newer-1', newDestroy1)), destroy: newDestroy1 } as any;
      }
      return { promise: Promise.resolve(mkHeavyDoc('newer-2', newDestroy2)), destroy: newDestroy2 } as any;
    };

    try {
      const oldPromise = engine.loadFromBytes(heavyBytes, 'old-slow');
      await vi.waitFor(() => expect(call).toBe(1));

      await engine.loadFromBytes(heavyBytes, 'newer-1');
      await engine.loadFromBytes(heavyBytes, 'newer-2');
      expect(Array.from(internal._docSessions.keys())).toEqual(['newer-1', 'newer-2']);

      resolveOld(mkHeavyDoc('old-slow', oldDestroy));
      await oldPromise;

      // Stale superseded load must NOT evict newer-1; old-slow itself is evicted & destroyed
      expect(Array.from(internal._docSessions.keys())).toEqual(['newer-1', 'newer-2']);
      expect(oldDestroy).toHaveBeenCalledOnce();
      expect(newDestroy1).not.toHaveBeenCalled();
      expect(newDestroy2).not.toHaveBeenCalled();
    } finally {
      engine.destroy();
    }
  });

  it('disposes previous orphan ephemeral documents when replaced or destroyed', async () => {
    const engine = new PDFEngine();
    const bytes = await createSyntheticPdfBytes({ pages: 1 });

    try {
      await engine.loadFromBytes(bytes); // ephemeral #1 (no docId)
      const task1 = engine.pdfDocument!.loadingTask;
      expect(task1.destroyed).toBe(false);

      await engine.loadFromBytes(bytes); // ephemeral #2 replaces #1
      const task2 = engine.pdfDocument!.loadingTask;
      expect(task1.destroyed).toBe(true);
      expect(task2.destroyed).toBe(false);

      await engine.loadFromBytes(bytes, 'named-doc'); // named doc replaces ephemeral #2
      expect(task2.destroyed).toBe(true);
    } finally {
      engine.destroy();
    }
  });

  it('cleans up uncached pages for normal-size thumbnail and print/export renders and zeroes aborted canvases', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const uncachedPage = {
      rotate: 0,
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
      render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
      cleanup: vi.fn(),
    };
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const c = makeFakeCanvas(240, 312);
        createdCanvases.push(c);
        return c;
      },
    });

    internal._currentDocIsHeavy = false;
    internal._pdfDoc = { numPages: 50, getPage: async () => uncachedPage };
    await engine.warmScrollPreview(29, new AbortController().signal);
    expect(internal._pageCache.has(29)).toBe(false);
    expect(engine.hasCachedBitmap(29)).toBe(true);
    expect(uncachedPage.cleanup).toHaveBeenCalledTimes(1);
    uncachedPage.cleanup.mockClear();

    // Fill _pageCache to 24 so page 30 is uncached (simulating scrolling sidebar / printing 50-page doc)
    for (let i = 0; i < 24; i++) {
      internal._pageCache.set(i, { cleanup: vi.fn() });
    }

    // 1. renderThumbnail on non-heavy doc cleans up uncached page 30
    const thumb = await engine.renderThumbnail(30);
    expect(thumb).toBeTruthy();
    expect(uncachedPage.cleanup).toHaveBeenCalledTimes(1);

    // 2. renderPageAtScale (print/export) on non-heavy doc cleans up uncached page 31
    const printCanvas = makeFakeCanvas(600, 800);
    expect(await engine.renderPageAtScale(31, printCanvas, 1, 0)).toBe(true);
    expect(uncachedPage.cleanup).toHaveBeenCalledTimes(2);

    // 3. Aborted thumbnail render zeroes its allocated canvas
    const ac = new AbortController();
    uncachedPage.render.mockImplementationOnce(() => ({
      promise: new Promise<void>((_res, rej) => {
        ac.signal.addEventListener('abort', () => {
          const err = new Error('cancelled');
          err.name = 'RenderingCancelledException';
          rej(err);
        });
      }),
      cancel: vi.fn(),
    }));
    const pendingThumb = engine.renderThumbnail(32, 240, 312, ac.signal);
    await Promise.resolve();
    ac.abort();
    expect(await pendingThumb).toBeNull();
    const abortedCanvas = createdCanvases[createdCanvases.length - 1];
    expect(abortedCanvas.width).toBe(0);
    expect(abortedCanvas.height).toBe(0);

    engine.destroy();
  });

  it('prevents stale post-unload text-layout and link cache re-insertion and handles double-dispose races safely', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;

    let resolveText!: (val: any) => void;
    const fakePage = {
      rotate: 0,
      getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
      getTextContent: () =>
        new Promise((resolve) => {
          resolveText = resolve;
        }),
      getAnnotations: async () => [],
      cleanup: vi.fn(),
    };
    const rejectingDestroy = vi.fn(() => Promise.reject(new Error('already torn down')));
    const fakeDoc = {
      numPages: 1,
      getPage: async () => fakePage,
      loadingTask: { destroy: rejectingDestroy },
    };

    const previewCanvas = makeFakeCanvas(200, 260);
    const fullCanvas = makeFakeCanvas(800, 1000);
    const session = {
      doc: fakeDoc,
      pageCache: new Map([[0, fakePage]]),
      renderedBitmaps: new Map([['0@1.000:0', { pageIndex: 0, width: 800, height: 1000, scale: 1, rotation: 0, canvas: fullCanvas }]]),
      previewBitmaps: new Map([[0, { pageIndex: 0, width: 200, height: 260, scale: 0.2, rotation: 0, canvas: previewCanvas }]]),
      meta: { pageCount: 1, pages: [], bookmarks: [] },
    };
    internal._docSessions.set('race-doc', session);
    internal._pdfDoc = fakeDoc;
    internal._pageCache = session.pageCache;
    internal._renderedBitmaps = session.renderedBitmaps;
    internal._previewBitmaps = session.previewBitmaps;
    internal._currentDocId = 'race-doc';

    const textPromise = engine.getPageTextLayout(0);
    await Promise.resolve();

    // Unload twice and destroy while text extraction is still in flight
    expect(() => engine.unloadDoc('race-doc')).not.toThrow();
    expect(() => engine.unloadDoc('race-doc')).not.toThrow();
    expect(() => engine.destroy()).not.toThrow();

    // Resolve the stale text extraction after unload
    resolveText({ items: [{ str: 'Hello', transform: [12, 0, 0, 12, 10, 700], width: 30, height: 12 }], styles: {} });
    await textPromise;

    // Stale caches stay empty, both full and preview canvases are zeroed, destroy was idempotent (called once)
    expect(internal._textLayoutCache.size).toBe(0);
    expect(internal._textLayoutInFlight.size).toBe(0);
    expect(internal._linkCache.size).toBe(0);
    expect(fullCanvas.width).toBe(0);
    expect(previewCanvas.width).toBe(0);
    expect(rejectingDestroy).toHaveBeenCalledTimes(1);
  });
});

describe('Viewport memory and scroll previews', () => {
  it('keeps sharp rotated previews within the previous pixel budget across long flings', async () => {
    const engine = new PDFEngine();
    const internals = engine as any;
    internals._pdfDoc = {};
    internals._currentDocIsHeavy = true;
    vi.stubGlobal('document', { createElement: () => makeFakeCanvas() });
    const render = vi.spyOn(engine, 'renderThumbnail').mockImplementation(async () => makeFakeCanvas(640, 480));
    const { signal } = new AbortController();
    await engine.warmScrollPreview(0, signal, -90);
    const first = internals._previewBitmaps.get(0).canvas;
    expect(render).toHaveBeenCalledWith(0, 640, 640, signal, 'scroll', 270);
    const target = makeFakeCanvas();
    expect(engine.paintScrollPreview(0, target, 270)).toBe(true);
    expect(target.width).toBe(640);
    expect(engine.paintScrollPreview(0, target, 0)).toBe(false);
    for (let index = 1; index < 60; index++) await engine.warmScrollPreview(index, signal);
    expect(first.width).toBe(0);
    expect(engine.hasCachedBitmap(59)).toBe(true);
    const pixels = () => {
      let total = 0;
      for (const { canvas } of internals._previewBitmaps.values()) total += canvas.width * canvas.height;
      return total;
    };
    expect(pixels()).toBeLessThanOrEqual(32 * 260 ** 2);
    internals.trimPreviewCache(internals._previewBitmaps, MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS);
    expect(pixels()).toBeLessThanOrEqual(MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS * 260 ** 2);
  });

  it.each(['finish', 'cancel'])('only adopts a live detail tile on %s and frees the unused surface', async action => {
    const engine = new PDFEngine();
    const tile = makeFakeCanvas();
    const previous = makeFakeCanvas();
    const task = { promise: Promise.resolve(), cancel: vi.fn() };
    const page = { getViewport: vi.fn(), render: () => task };
    Object.assign(engine, { _pdfDoc: {}, _pageCache: new Map([[0, page]]) });
    vi.stubGlobal('document', { createElement: () => tile });
    const adopt = vi.fn();
    const job = engine.renderPageChunkToCanvas(0, previous, 3, 0,
      { x: 16, y: 32, width: 400, height: 600 }, adopt);
    if (action === 'cancel') engine.cancelPageChunkRender(0);
    await job;
    if (action === 'cancel') {
      expect(adopt).not.toHaveBeenCalled();
      expect(tile.width).toBe(0);
      expect(previous.width).toBe(800);
    } else {
      expect(adopt).toHaveBeenCalledWith(tile);
      expect(tile.dataset.baseTop).toBe('32');
      expect(tile.width).toBeGreaterThan(0);
      expect(previous.width).toBe(0);
    }
  });

  it('limits inactive tabs and rasters on small devices, with a bounded fallback', () => {
    expect(viewMemoryBudget(4)).toMatchObject({
      inactiveHeavy: 0, inactiveSessions: 1, stashTabs: 1,
      stashPixels: 8 * 1024 * 1024, bitmapScale: 0.5, previewAhead: 2,
    });
    expect(viewMemoryBudget()).toEqual(viewMemoryBudget(16));
    expect(viewMemoryBudget(0)).toEqual(viewMemoryBudget());
    expect(viewMemoryBudget().stashPixels).toBe(24 * 1024 * 1024);
  });

  it.each(['abort', 'switch', 'complete'])('releases the temporary thumbnail on %s', async (action) => {
    const engine = new PDFEngine();
    const internal = engine as any;
    internal._pdfDoc = {};
    vi.stubGlobal('document', { createElement: () => makeFakeCanvas() });
    const thumb = makeFakeCanvas(180, 240);
    vi.spyOn(engine, 'renderThumbnail').mockResolvedValue(thumb);
    const controller = new AbortController();
    const job = engine.warmScrollPreview(2, controller.signal);
    if (action === 'abort') controller.abort();
    if (action === 'switch') internal._pdfDoc = {};
    await job;
    expect([thumb.width, thumb.height]).toEqual([0, 0]);
    expect(engine.hasCachedBitmap(2)).toBe(action === 'complete');
    expect(engine.hasFullResBitmap(2, 0)).toBe(false);
    expect(engine.paintScrollPreview(2, makeFakeCanvas(), 90)).toBe(false);
    if (action === 'complete') {
      const target = makeFakeCanvas();
      expect(engine.paintScrollPreview(2, target, 0)).toBe(true);
      expect([target.width, target.height]).toEqual([180, 240]);
      await engine.warmScrollPreview(2, controller.signal);
      expect(engine.renderThumbnail).toHaveBeenCalledTimes(1);
    }
  });
});
