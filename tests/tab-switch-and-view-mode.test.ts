import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFEngine } from '../src/core/pdf-engine';
import { ViewportManager } from '../src/core/viewport';
import { store } from '../src/core/store';
import type { DocumentSession, ViewMode } from '../src/core/types';

vi.mock('../src/io/storage', () => ({ persistDocPosition: vi.fn() }));

function makeDoc(id: string, pageCount = 10): DocumentSession {
  return {
    id,
    name: `${id}.pdf`,
    pageCount,
    pages: Array.from({ length: pageCount }, (_, pageIndex) => ({
      pageIndex,
      pageNumber: pageIndex + 1,
      width: 595,
      height: 842,
      originalWidth: 595,
      originalHeight: 842,
      rotation: 0
    })),
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 0,
    lastModifiedAt: 0
  };
}

describe('PDFEngine tab-switch caching & blank-page race guards', () => {
  it('advances _activationSeq when re-activating the current cached doc so in-flight loads cannot hijack it', () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const fakeDocA = { numPages: 2 } as any;
    internal._docSessions.set('doc-a', {
      doc: fakeDocA,
      pageCache: new Map(),
      renderedBitmaps: new Map(),
      previewBitmaps: new Map(),
      meta: { pageCount: 2, pages: [], bookmarks: [] }
    });
    internal._pdfDoc = fakeDocA;
    internal._currentDocId = 'doc-a';
    internal._activationSeq = 5;

    // Simulate an in-flight loadFromBytes('doc-b') claiming slot 6 while _currentDocId is still 'doc-a'
    const docBActivation = ++internal._activationSeq;
    expect(docBActivation).toBe(6);

    // User clicks back to doc-a before doc-b finishes loading
    expect(engine.activateCachedDocument('doc-a')).toBe(true);
    expect(engine.currentDocId).toBe('doc-a');
    // _activationSeq must have advanced past doc-b's slot so doc-b is marked superseded on completion
    expect(internal._activationSeq).toBeGreaterThan(docBActivation);
  });

  it('rejects zero-sized cached bitmaps instead of blitting a blank white frame', () => {
    const engine = new PDFEngine();
    const internal = engine as any;
    const zeroCanvas = { width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const targetCanvas = {
      width: 0,
      height: 0,
      dataset: {} as Record<string, string>,
      getContext: vi.fn(() => ({
        save: vi.fn(),
        restore: vi.fn(),
        drawImage: vi.fn(),
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'low'
      }))
    } as unknown as HTMLCanvasElement;

    internal._renderedBitmaps.set('0@1.000:0', {
      pageIndex: 0,
      width: 595,
      height: 842,
      scale: 1,
      rotation: 0,
      canvas: zeroCanvas
    });

    expect(engine.hasExactCachedBitmap(0, 1.0, 0)).toBe(false);
    expect(engine.blitCachedPreview(0, targetCanvas, 1.0, 0)).toBe(false);
    expect(targetCanvas.dataset.rendered).toBeUndefined();
  });

  it('does not skip renderPageToCanvas when a different target canvas requests an identical in-flight renderKey', async () => {
    const engine = new PDFEngine();
    const internal = engine as any;

    let renderCalls = 0;
    const cancelSpy = vi.fn();
    const fakePage = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 595 * scale, height: 842 * scale }),
      render: () => {
        renderCalls++;
        return {
          cancel: cancelSpy,
          promise: Promise.resolve()
        };
      }
    };

    internal._pdfDoc = { numPages: 1 };
    internal._currentDocId = 'doc-a';
    internal._pageCache.set(0, fakePage);

    const oldCanvas = {
      width: 0,
      height: 0,
      isConnected: false,
      dataset: { pageIndex: '0', docId: 'doc-a' }
    } as unknown as HTMLCanvasElement;

    const newCanvas = {
      width: 0,
      height: 0,
      isConnected: true,
      dataset: { pageIndex: '0', docId: 'doc-a' } as Record<string, string>,
      parentElement: { classList: { contains: () => false, add: vi.fn() } },
      getContext: vi.fn(() => ({
        save: vi.fn(),
        restore: vi.fn(),
        drawImage: vi.fn(),
        fillRect: vi.fn(),
        fillStyle: '#ffffff',
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'low'
      }))
    } as unknown as HTMLCanvasElement;

    const fakeOffscreen = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({
        fillStyle: '#ffffff',
        fillRect: vi.fn()
      }))
    };
    vi.stubGlobal('document', {
      createElement: vi.fn(() => fakeOffscreen)
    });
    vi.stubGlobal('window', { devicePixelRatio: 1 });

    try {
      // Seed an in-flight render targeting `oldCanvas` with the exact same renderKey
      internal._activeRenderTasks.set(0, { cancel: cancelSpy });
      internal._activeRenderKeys.set(0, '0@1.000:0|595x842|normal');
      internal._activeRenderTargets.set(0, oldCanvas);

      await engine.renderPageToCanvas(0, newCanvas, 1.0, 0);

      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(renderCalls).toBe(1);
      expect(newCanvas.dataset.rendered).toBe('1');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps self-healing tab-switch DOM stash & engine sync guards wired in src/main.ts', () => {
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
    expect(mainSrc).toContain('this.stashLivePageDom(prevDoc.id, prevZoom, prevViewMode);');
    expect(mainSrc).toContain('if (pdfEngine.currentDocId !== docId)');
    expect(mainSrc).toContain("p.pdfCanvas.dataset.rendered === '1'");
    expect(mainSrc).toContain("p.container.classList.add('is-page-rendered')");
  });
});

describe('View-mode switching preserves active page and scroll offset', () => {
  let viewport: ViewportManager;
  let scroll: {
    addEventListener: ReturnType<typeof vi.fn>;
    scrollTo: ReturnType<typeof vi.fn>;
    clientWidth: number;
    clientHeight: number;
    scrollLeft: number;
    scrollTop: number;
  };
  let wrapper: { style: Record<string, string> };
  let previous: { doc: DocumentSession | null; zoom: number; mode: ViewMode; page: number };

  beforeEach(() => {
    previous = {
      doc: store.activeDocument,
      zoom: store.zoom,
      mode: store.viewMode,
      page: store.activePageIndex
    };
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    store.setZoom(1);
    store.setViewMode('continuous');
    store.setActiveDocument(makeDoc('view-mode-doc', 10));
    scroll = {
      addEventListener: vi.fn(),
      scrollTo: vi.fn(({ top, left }: { top?: number; left?: number }) => {
        if (typeof top === 'number') scroll.scrollTop = top;
        if (typeof left === 'number') scroll.scrollLeft = left;
      }),
      clientWidth: 1200,
      clientHeight: 700,
      scrollLeft: 0,
      scrollTop: 0
    };
    wrapper = { style: {} };
    viewport = new ViewportManager();
    viewport.init(scroll as unknown as HTMLElement, wrapper as unknown as HTMLElement, vi.fn());
    viewport.updateLayout(true);
  });

  afterEach(() => {
    store.endDocSwitch();
    store.closeDocumentTab('view-mode-doc');
    store.setActiveDocument(previous.doc);
    store.setZoom(previous.zoom);
    store.setViewMode(previous.mode);
    store.setActivePageIndex(previous.page);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function switchViewModePreservingPosition(nextMode: ViewMode) {
    const anchor = viewport.captureScrollAnchor();
    const targetPage = Math.max(0, Math.min((store.activeDocument?.pageCount ?? 1) - 1, anchor.pageIndex));

    store.beginDocSwitch();
    try {
      store.setViewMode(nextMode);
      viewport.clearVisible();
      store.setActivePageIndex(targetPage);
      viewport.updateLayout(true, { deferMount: true });

      const newLayout = viewport.getLayout(targetPage);
      if (newLayout) {
        const offsetPx = anchor.offsetYRatio > 0
          ? Math.max(0, Math.min(Math.max(0, newLayout.height - 40), anchor.offsetYRatio * newLayout.height))
          : 0;
        scroll.scrollTop = Math.max(0, newLayout.top + offsetPx - 20);
        scroll.scrollLeft = 0;
      }
    } finally {
      store.endDocSwitch();
    }
    viewport.handleScroll(true);
  }

  it('tracks activePageIndex while scrolling in two-page mode', () => {
    store.setViewMode('two-page');
    viewport.updateLayout(true);

    const spreadPage6 = viewport.getLayout(6)!;
    scroll.scrollTop = Math.max(0, spreadPage6.top - 20);
    viewport.handleScroll(true);

    expect(store.activePageIndex).toBe(6);
  });

  it('preserves the current page and vertical scroll ratio across continuous -> two-page -> single -> continuous', () => {
    // Scroll halfway down page 6 (index 5) in continuous mode
    const page5 = viewport.getLayout(5)!;
    scroll.scrollTop = page5.top + page5.height * 0.4 - 20;
    viewport.handleScroll(true);
    expect(store.activePageIndex).toBe(5);

    // Switch continuous -> two-page
    switchViewModePreservingPosition('two-page');
    expect(store.activePageIndex).toBe(5);
    const twoPage5 = viewport.getLayout(5)!;
    expect(scroll.scrollTop).toBeCloseTo(twoPage5.top + twoPage5.height * 0.4 - 20, 1);

    // Switch two-page -> single (toggle continuous scrolling OFF)
    switchViewModePreservingPosition('single');
    expect(store.activePageIndex).toBe(5);
    const singlePage5 = viewport.getLayout(5)!;
    expect(singlePage5).toBeDefined();
    expect(scroll.scrollTop).toBeCloseTo(singlePage5.top + singlePage5.height * 0.4 - 20, 1);

    // Switch single -> continuous (toggle continuous scrolling ON)
    switchViewModePreservingPosition('continuous');
    expect(store.activePageIndex).toBe(5);
    const contPage5 = viewport.getLayout(5)!;
    expect(scroll.scrollTop).toBeCloseTo(contPage5.top + contPage5.height * 0.4 - 20, 1);
  });

  it('uses captureScrollAnchor inside viewModeChanged in src/main.ts instead of resetting scrollTop to 0', () => {
    const mainSrc = readFileSync(resolve(process.cwd(), 'src/main.ts'), 'utf8');
    expect(mainSrc).toContain('const anchor = viewportManager.captureScrollAnchor();');
    expect(mainSrc).toContain('viewportManager.updateLayout(true, { deferMount: true });');
  });
});
