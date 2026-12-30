import { afterEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => {
  const closeListeners = new Set<(tabId: string) => void>();
  const openDocuments = new Map<string, any>();
  return {
    sidebarOpen: true,
    activeSidebarTab: 'thumbnails' as const,
    activeDocument: null as any,
    activePageIndex: 0,
    selectedPageIndices: new Set<number>(),
    pageRotations: {} as Record<number, number>,
    openDocuments,
    closeListeners,
    emitClose(tabId: string) {
      openDocuments.delete(tabId);
      for (const fn of closeListeners) fn(tabId);
    },
    renderThumbnail: vi.fn(),
    thumbnailFromCache: vi.fn((..._args: any[]) => null as HTMLCanvasElement | null),
    encodeThumbnail: vi.fn(async (..._args: any[]) => 'data:image/jpeg;base64,abc'),
  };
});

vi.mock('../src/core/store', () => ({
  store: {
    get sidebarOpen() { return mockState.sidebarOpen; },
    get activeSidebarTab() { return mockState.activeSidebarTab; },
    get activeDocument() { return mockState.activeDocument; },
    get activePageIndex() { return mockState.activePageIndex; },
    get selectedPageIndices() { return mockState.selectedPageIndices; },
    get openDocuments() { return mockState.openDocuments; },
    pageRotations: mockState.pageRotations,
    zoom: 1,
    viewMode: 'continuous',
    isZoomAdjusting: false,
    isDocSwitching: false,
    appSettings: { language: 'en', maxRenderBufferPages: 3, theme: 'light', smoothScroll: false },
    searchMatches: [],
    searchQuery: '',
    activeSearchMatchIndex: -1,
    selectedAnnotationIds: new Set<string>(),
    textSelection: null,
    subscribe: vi.fn(() => () => {}),
    onTabClosed: (fn: (tabId: string) => void) => {
      mockState.closeListeners.add(fn);
      return () => mockState.closeListeners.delete(fn);
    },
    clearSearchResults: vi.fn(),
    setActivePageIndex: vi.fn(),
    setZoom: vi.fn(),
    beginZoomAdjust: vi.fn(),
    endZoomAdjust: vi.fn(),
    effectivePageSelection: () => [0],
    setSelectedPageIndices: vi.fn(),
    togglePageIndex: vi.fn(),
  },
}));

vi.mock('../src/core/page-ops', () => ({ onPageStructureChanged: vi.fn() }));
vi.mock('../src/core/history', () => ({ history: { historyList: [] }, DeleteAnnotationsCommand: class {} }));
vi.mock('../src/core/page-actions', () => ({ pageActions: { isBusy: false } }));
vi.mock('../src/core/pdf-engine', () => ({
  pdfEngine: {
    isCurrentDocHeavy: false,
    interactionActive: false,
    isDisplayRenderBusy: false,
    thumbnailFromCache: (...args: any[]) => mockState.thumbnailFromCache(...args),
    renderThumbnail: (...args: any[]) => mockState.renderThumbnail(...args),
  },
}));
vi.mock('../src/utils/thumbnail', () => ({
  encodeThumbnail: (...args: any[]) => mockState.encodeThumbnail(...args),
}));
vi.mock('../src/ui/components/context-menu', () => ({ openContextMenu: vi.fn() }));
vi.mock('../src/ui/components/crop-dialog', () => ({ cropDialog: {} }));
vi.mock('../src/ui/components/toast', () => ({ showToast: vi.fn() }));
vi.mock('../src/io/storage', () => ({ persistDocPosition: vi.fn() }));
vi.mock('../src/core/platform', () => ({ isElectron: () => false }));
vi.mock('../src/core/latex-renderer', () => ({
  rasterizeLatexFormula: vi.fn(),
}));

import {
  SidePanelsComponent,
  MAX_THUMBNAIL_CACHE_ENTRIES,
  MAX_PREV_THUMBNAIL_ENTRIES,
} from '../src/ui/components/side-panels';
import { StreamingInkRenderer } from '../src/annotations/ink-engine';
import { AnnotationEngine, annotationEngine } from '../src/annotations/engine';
import { rasterizeLatexFormula } from '../src/core/latex-renderer';
import { ViewportManager, viewportManager } from '../src/core/viewport';

function makeContainerStub() {
  const classes = new Set<string>(['collapsed']);
  return {
    inert: true,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    replaceChildren: vi.fn(),
    hasChildNodes: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
}

afterEach(() => {
  mockState.sidebarOpen = true;
  mockState.activeDocument = null;
  mockState.openDocuments.clear();
  mockState.renderThumbnail.mockReset();
  mockState.thumbnailFromCache.mockReset().mockReturnValue(null);
  mockState.encodeThumbnail.mockReset().mockResolvedValue('data:image/jpeg;base64,abc');
  vi.mocked(rasterizeLatexFormula).mockReset();
  annotationEngine.clearLatexImageCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('SidePanelsComponent bounded thumbnail caches & canvas disposal', () => {
  it('enforces LRU bounds on _thumbnailCache and _prevThumbnailByPage', () => {
    vi.stubGlobal('window', { cancelAnimationFrame: vi.fn(), clearTimeout: vi.fn() });
    const panel = new SidePanelsComponent(makeContainerStub()) as any;

    for (let i = 0; i < MAX_THUMBNAIL_CACHE_ENTRIES + 25; i++) {
      panel.setThumbnailCacheEntry(`doc1:0:${i}`, `data:img-${i}`);
    }
    expect(panel._thumbnailCache.size).toBe(MAX_THUMBNAIL_CACHE_ENTRIES);
    expect(panel._thumbnailCache.has('doc1:0:0')).toBe(false);
    expect(panel._thumbnailCache.has(`doc1:0:${MAX_THUMBNAIL_CACHE_ENTRIES + 24}`)).toBe(true);

    // Touch oldest remaining entry so it becomes MRU and survives the next insertion.
    const oldestRemaining = `doc1:0:25`;
    expect(panel.getThumbnailCacheEntry(oldestRemaining)).toBe('data:img-25');
    panel.setThumbnailCacheEntry('doc1:0:extra', 'data:extra');
    expect(panel._thumbnailCache.size).toBe(MAX_THUMBNAIL_CACHE_ENTRIES);
    expect(panel._thumbnailCache.has(oldestRemaining)).toBe(true);
    expect(panel._thumbnailCache.has('doc1:0:26')).toBe(false);

    for (let i = 0; i < MAX_PREV_THUMBNAIL_ENTRIES + 15; i++) {
      panel.setPrevThumbnailEntry(`doc1:${i}`, `data:prev-${i}`);
    }
    expect(panel._prevThumbnailByPage.size).toBe(MAX_PREV_THUMBNAIL_ENTRIES);
    expect(panel._prevThumbnailByPage.has('doc1:0')).toBe(false);
    expect(panel._prevThumbnailByPage.has(`doc1:${MAX_PREV_THUMBNAIL_ENTRIES + 14}`)).toBe(true);
  });

  it('zeroes temporary thumbnail canvas dimensions after encoding and on abort', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);

    class FakeImage {
      decoding = '';
      draggable = false;
      alt = '';
      src = '';
      style: Record<string, string> = {};
      className = '';
      decode = vi.fn(async () => {});
    }
    vi.stubGlobal('Image', FakeImage as any);

    const resizeState: { cb: (() => void) | null } = { cb: null };
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resizeState.cb = cb; }
      observe() {}
      disconnect() {}
    });

    const doc = { id: 'doc-1', pageCount: 2, pages: [{}, {}], bookmarks: [], userBookmarks: [], annotations: {} };
    const panel = new SidePanelsComponent(makeContainerStub()) as any;
    mockState.activeDocument = doc;
    const tmpCanvas1 = { width: 240, height: 312 } as HTMLCanvasElement;
    const tmpCanvas2 = { width: 240, height: 312 } as HTMLCanvasElement;
    mockState.thumbnailFromCache
      .mockReturnValueOnce(tmpCanvas1)
      .mockReturnValueOnce(tmpCanvas2);

    const frame = {
      querySelector: () => null,
      prepend: vi.fn(),
      classList: { remove: vi.fn() },
    };
    const card0 = {
      dataset: { page: '0' },
      isConnected: true,
      querySelector: (sel: string) => (sel === '[data-thumb-frame]' ? frame : null),
      getBoundingClientRect: () => ({ top: 100, height: 180 }),
    } as unknown as HTMLElement;
    const card1 = {
      dataset: { page: '1' },
      isConnected: false, // Detached before encode completes -> must still zero tmpCanvas2!
      querySelector: (sel: string) => (sel === '[data-thumb-frame]' ? frame : null),
      getBoundingClientRect: () => ({ top: 100, height: 180 }),
    } as unknown as HTMLElement;

    const root = Object.assign(new EventTarget(), {
      scrollTop: 0,
      clientHeight: 400,
      children: [],
      classList: { add: vi.fn(), remove: vi.fn(), contains: () => false },
      querySelector: () => null,
      querySelectorAll: () => [card0, card1],
      getBoundingClientRect: () => ({ top: 100 }),
    }) as unknown as HTMLElement;

    panel.fillThumbnails(root, 'doc-1', 0);
    resizeState.cb?.();
    await vi.advanceTimersByTimeAsync(50);

    expect(tmpCanvas1.width).toBe(0);
    expect(tmpCanvas1.height).toBe(0);
    // card1 is detached so fill returns false before rendering, tmpCanvas2 untouched if not requested;
    // verify an abort mid-render still zeroes the returned canvas:
    let resolveRender!: (c: HTMLCanvasElement) => void;
    mockState.thumbnailFromCache.mockReset().mockReturnValue(null);
    mockState.renderThumbnail.mockImplementationOnce(() => new Promise<HTMLCanvasElement>((r) => { resolveRender = r; }));
    const card2 = {
      dataset: { page: '1' },
      isConnected: true,
      querySelector: (sel: string) => (sel === '[data-thumb-frame]' ? frame : null),
      getBoundingClientRect: () => ({ top: 100, height: 180 }),
    } as unknown as HTMLElement;
    const root2 = Object.assign(new EventTarget(), {
      scrollTop: 0,
      clientHeight: 400,
      children: [],
      classList: { add: vi.fn(), remove: vi.fn(), contains: () => false },
      querySelector: () => null,
      querySelectorAll: () => [card2],
      getBoundingClientRect: () => ({ top: 100 }),
    }) as unknown as HTMLElement;

    panel.fillThumbnails(root2, 'doc-1', 0);
    resizeState.cb?.();
    await vi.advanceTimersByTimeAsync(20);
    // Stop thumbnails (e.g. tab switch / sidebar close) while render is in-flight
    panel._stopThumbnails?.();
    resolveRender(tmpCanvas2);
    await Promise.resolve();
    await Promise.resolve();

    expect(tmpCanvas2.width).toBe(0);
    expect(tmpCanvas2.height).toBe(0);
  });
});

describe('StreamingInkRenderer canvas retention & disposal', () => {
  function makeCanvasMock(width = 800, height = 600) {
    const ctx: any = {
      save: vi.fn(),
      restore: vi.fn(),
      setTransform: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
    const tipCanvases: Array<{ width: number; height: number }> = [];
    const canvas: any = {
      width,
      height,
      getContext: () => ctx,
      ownerDocument: {
        createElement: () => {
          const tipCanvas: any = {
            width: 0,
            height: 0,
            getContext: () => ({
              canvas: tipCanvas,
              clearRect: vi.fn(),
              drawImage: vi.fn(),
            }),
          };
          tipCanvases.push(tipCanvas);
          return tipCanvas;
        },
      },
    };
    ctx.canvas = canvas;
    return { canvas: canvas as HTMLCanvasElement, ctx: ctx as CanvasRenderingContext2D, tipCanvases };
  }

  it('clears _lastCanvas on reset() and zeroes oversized _tipBuffer canvas', () => {
    const renderer = new StreamingInkRenderer() as any;
    const { canvas, ctx, tipCanvases } = makeCanvasMock(1200, 1200);
    const calcW = (base: number) => base;

    // Wide jump creates a tip buffer larger than 256x256
    renderer.render(
      ctx,
      canvas,
      [
        { x: 10, y: 10, pressure: 0.5 },
        { x: 600, y: 600, pressure: 0.5 },
      ],
      '#000',
      4,
      'linear',
      false,
      'balanced',
      1,
      0,
      0,
      calcW
    );

    expect(renderer._lastCanvas).toBe(canvas);
    expect(tipCanvases.length).toBe(1);
    expect(tipCanvases[0].width * tipCanvases[0].height).toBeGreaterThan(256 * 256);

    renderer.reset();
    expect(renderer._lastCanvas).toBeNull();
    expect(renderer._tipBuffer).toBeNull();
    expect(tipCanvases[0].width).toBe(0);
    expect(tipCanvases[0].height).toBe(0);
  });

  it('dispose() unconditionally zeroes even small reusable _tipBuffer canvas', () => {
    const renderer = new StreamingInkRenderer() as any;
    const { canvas, ctx, tipCanvases } = makeCanvasMock(400, 400);
    const calcW = (base: number) => base;

    renderer.render(
      ctx,
      canvas,
      [
        { x: 10, y: 10, pressure: 0.5 },
        { x: 30, y: 20, pressure: 0.5 },
      ],
      '#000',
      2,
      'linear',
      false,
      'balanced',
      1,
      0,
      0,
      calcW
    );

    expect(tipCanvases.length).toBe(1);
    expect(tipCanvases[0].width).toBeGreaterThan(0);

    renderer.reset();
    // Small tip buffer is reused across strokes
    expect(renderer._tipBuffer).not.toBeNull();
    expect(renderer._lastCanvas).toBeNull();

    renderer.dispose();
    expect(renderer._tipBuffer).toBeNull();
    expect(tipCanvases[0].width).toBe(0);
    expect(tipCanvases[0].height).toBe(0);
  });
});

describe('AnnotationEngine LaTeX image cache cleanup', () => {
  it('clears onload and src on LRU eviction, ignores stale rerasterization after close, and hooks only the singleton', async () => {
    const created: Array<{ src: string; onload: any }> = [];
    vi.stubGlobal('Image', class {
      src = '';
      onload: any = null;
      constructor() { created.push(this); }
    } as any);

    const listenersBefore = mockState.closeListeners.size;
    const standalone = new AnnotationEngine();
    expect(mockState.closeListeners.size).toBe(listenersBefore);
    void standalone;

    const engine = annotationEngine as any;
    mockState.openDocuments.set('doc-1', { id: 'doc-1' });

    for (let i = 0; i < 100; i++) {
      engine.primeLatexImage(`data:image/png;base64,formula-${i}`);
    }

    expect(engine._latexImageCache.size).toBe(96);
    for (let i = 0; i < 4; i++) {
      expect(created[i].src).toBe('');
      expect(created[i].onload).toBeNull();
    }

    // Start an in-flight rerasterization, then close the last tab before it resolves.
    let resolveReraster!: (res: any) => void;
    vi.mocked(rasterizeLatexFormula).mockReturnValueOnce(new Promise((r) => { resolveReraster = r; }));
    vi.stubGlobal('document', { body: { classList: { contains: () => false } } });
    const ctx: any = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      fillText: vi.fn(),
      fill: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
    };
    const ann: any = {
      id: 'latex-1',
      type: 'latex',
      latex: 'x^2',
      box: { x: 0, y: 0, width: 100, height: 40 },
    };
    engine.renderSingleAnnotation(ctx, ann, 1);
    expect(engine._latexRerasterizing.has('latex-1')).toBe(true);

    // Closing the last open tab clears the cache and invalidates the in-flight reraster.
    mockState.emitClose('doc-1');
    expect(engine._latexImageCache.size).toBe(0);
    expect(created[99].src).toBe('');
    expect(created[99].onload).toBeNull();

    resolveReraster({ pngDataUrl: 'data:image/png;base64,stale' });
    await Promise.resolve();
    await Promise.resolve();
    expect(engine._latexImageCache.size).toBe(0);
    expect(ann.pngDataUrl).toBeUndefined();
  });
});

describe('ViewportManager scroll rAF, listener, and tab-close cleanup', () => {
  it('cancels pending scroll rAF in clearVisible(), prunes closed-doc state on singleton, and avoids duplicate listeners on re-init', () => {
    const cancelRaf = vi.fn();
    let rafCounter = 0;
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => ++rafCounter));
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    const win = new EventTarget();
    vi.stubGlobal('window', win);

    const listenersBefore = mockState.closeListeners.size;
    const vm = new ViewportManager() as any;
    expect(mockState.closeListeners.size).toBe(listenersBefore);

    const scroller = Object.assign(new EventTarget(), {
      scrollTop: 0,
      scrollLeft: 0,
      clientHeight: 600,
      clientWidth: 800,
      dataset: {},
    }) as unknown as HTMLElement;
    const wrapper = { style: {} } as unknown as HTMLElement;

    const updateSpy = vi.spyOn(vm, 'updateLayout').mockImplementation(() => {});
    vm.init(scroller, wrapper, () => {});
    vm.init(scroller, wrapper, () => {});

    // Re-init must have aborted the first resize listener so resize fires only once.
    win.dispatchEvent(new Event('resize'));
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Queue a scroll rAF, then clearVisible() -> rAF must be cancelled.
    scroller.dispatchEvent(new Event('scroll'));
    expect(vm._scrollRafId).toBe(1);
    vm.clearVisible();
    expect(cancelRaf).toHaveBeenCalledWith(1);
    expect(vm._scrollRafId).toBeNull();

    // Jump history and zoom anchor for closed tabs are pruned on tab close on the singleton.
    const singleton = viewportManager as any;
    singleton._zoomAnchor = { docId: 'doc-a', pageIndex: 1, offsetX: 0.5, offsetY: 0.5, focalX: 100, focalY: 100, timestamp: 1 };
    singleton._jumpHistory = [
      { docId: 'doc-a', fromPageIndex: 0, scrollTop: 0, scrollLeft: 0, targetPageIndex: 5, timestamp: 1 },
      { docId: 'doc-b', fromPageIndex: 2, scrollTop: 100, scrollLeft: 0, targetPageIndex: 8, timestamp: 2 },
    ];
    mockState.emitClose('doc-a');
    expect(singleton._zoomAnchor).toBeNull();
    expect(singleton._jumpHistory).toHaveLength(1);
    expect(singleton._jumpHistory[0].docId).toBe('doc-b');
    singleton._jumpHistory = [];
  });
});
