import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  StreamingHighlighterRenderer,
  addChiselTapToPath,
  addChiselSegmentToPath,
} from '../src/annotations/ink-engine';
import { renderSmoothStroke } from '../src/annotations/spline';
import { buildDrawingCursorSignature } from '../src/ui/cursor';
import { store } from '../src/core/store';
import {
  easeOutCubic,
  computeAnimatedZoomStep,
  viewportManager,
} from '../src/core/viewport';
import {
  DEFAULT_SHORTCUTS,
  shortcutManager,
  getAdjacentTabId,
} from '../src/input/shortcuts';
import { pointerHandler } from '../src/input/pointer-handler';
import { shapesTool } from '../src/annotations/tools/shapes';
import * as nativeFs from '../src/io/native-fs';
import * as storage from '../src/io/storage';
import { pdfExporter } from '../src/io/export-pdf';
import { saveActiveDocument, flushPendingSessionSave } from '../src/io/save';
import type { DocumentSession } from '../src/core/types';

function makeMockCanvas(width = 600, height = 800) {
  const ops: string[] = [];
  let lineCap: CanvasLineCap = 'butt';
  const ctx = {
    save: () => ops.push('save'),
    restore: () => ops.push('restore'),
    setTransform: () => {},
    translate: () => {},
    scale: () => {},
    beginPath: () => ops.push('beginPath'),
    closePath: () => ops.push('closePath'),
    moveTo: () => ops.push('moveTo'),
    lineTo: () => ops.push('lineTo'),
    arc: () => ops.push('arc'),
    fill: (rule?: CanvasFillRule) => ops.push(`fill:${rule || 'default'}`),
    stroke: () => ops.push(`stroke:${lineCap}`),
    clearRect: (x: number, y: number, w: number, h: number) =>
      ops.push(`clearRect:${x},${y},${w},${h}`),
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    get lineCap() {
      return lineCap;
    },
    set lineCap(v: CanvasLineCap) {
      lineCap = v;
    },
    lineJoin: 'round' as CanvasLineJoin,
    globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
    imageSmoothingEnabled: true,
    canvas: null as any,
  } as unknown as CanvasRenderingContext2D;

  const canvas = {
    width,
    height,
    style: { opacity: '' } as CSSStyleDeclaration,
    dataset: {} as DOMStringMap,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
  (ctx as any).canvas = canvas;
  return { canvas, ctx, ops };
}

describe('Highlighter chisel tip rendering', () => {
  it('fills chisel nib polygons for 1-point, 2-point, and multi-point freehand strokes', () => {
    for (const pts of [
      [{ x: 20, y: 20, pressure: 0.5 }],
      [
        { x: 20, y: 20, pressure: 0.5 },
        { x: 120, y: 20, pressure: 0.5 },
      ],
      [
        { x: 20, y: 20, pressure: 0.5 },
        { x: 60, y: 25, pressure: 0.5 },
        { x: 110, y: 30, pressure: 0.5 },
        { x: 150, y: 40, pressure: 0.5 },
      ],
    ]) {
      const { ctx, ops } = makeMockCanvas();
      renderSmoothStroke(
        ctx,
        pts,
        'rgba(250, 204, 21, 0.45)',
        20,
        'linear',
        true,
        false,
        'balanced',
        'chisel'
      );
      expect(ops.some((op) => op.startsWith('fill:'))).toBe(true);
      expect(ops.some((op) => op === 'stroke:round')).toBe(false);
    }
  });

  it('streams chisel tip segments in StreamingHighlighterRenderer instead of round strokes', () => {
    const renderer = new StreamingHighlighterRenderer();
    const { canvas, ctx, ops } = makeMockCanvas();
    const pts = [
      { x: 10, y: 30, pressure: 0.5 },
      { x: 40, y: 30, pressure: 0.5 },
      { x: 90, y: 34, pressure: 0.5 },
    ];
    renderer.render(ctx, canvas, pts, 'rgba(250, 204, 21, 0.45)', 20, 1, 0, 0, null, 'chisel');
    expect(ops.some((op) => op === 'fill:nonzero')).toBe(true);
    expect(ops.some((op) => op.startsWith('stroke:'))).toBe(false);
    expect(canvas.style.opacity).toBe('0.45');
  });

  it('produces valid closed chisel paths for tap and sweep helpers', () => {
    const { ctx, ops } = makeMockCanvas();
    addChiselTapToPath(ctx, 50, 50, 18);
    addChiselSegmentToPath(ctx, 50, 50, 100, 65, 18);
    expect(ops.filter((op) => op === 'closePath')).toHaveLength(2);
    expect(ops.filter((op) => op === 'lineTo')).toHaveLength(8);
  });
});

describe('Pen & highlighter cursor signature updates', () => {
  it('changes signature when penColor, highlighterColor, highlighterOpacity, or active slot changes', () => {
    const baseSettings = { ...store.toolSettings, drawingCursor: 'dot' as const, penColor: '#111827' };
    const s1 = buildDrawingCursorSignature('pen', 1.25, baseSettings, 'slot-a');
    const s2 = buildDrawingCursorSignature(
      'pen',
      1.25,
      { ...baseSettings, penColor: '#dc2626' },
      'slot-a'
    );
    const s3 = buildDrawingCursorSignature('pen', 1.25, baseSettings, 'slot-b');
    const hl1 = buildDrawingCursorSignature(
      'highlighter',
      1.0,
      { ...baseSettings, highlighterColor: '#facc15', highlighterOpacity: 0.45 },
      null
    );
    const hl2 = buildDrawingCursorSignature(
      'highlighter',
      1.0,
      { ...baseSettings, highlighterColor: '#38bdf8', highlighterOpacity: 0.45 },
      null
    );

    expect(s1).not.toBe(s2);
    expect(s1).not.toBe(s3);
    expect(hl1).not.toBe(hl2);
  });
});

describe('Smooth animated view & fit transitions', () => {
  afterEach(() => {
    viewportManager.setAnimatedZoomHandler(null);
    store.closeAllDocumentTabs();
  });

  it('computes bounded cubic easing and monotonic animated zoom steps', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 5);
    expect(computeAnimatedZoomStep(1, 2, 0)).toBeCloseTo(1, 5);
    expect(computeAnimatedZoomStep(1, 2, 1)).toBeCloseTo(2, 5);
    const mid = computeAnimatedZoomStep(1, 2, 0.5);
    expect(mid).toBeGreaterThan(1.5);
    expect(mid).toBeLessThan(2);
  });

  it('delegates fitToWidth, fitToPage, and fitToHeight to animated zoom handler when layouts exist', () => {
    const doc: DocumentSession = {
      id: 'doc-fit-anim',
      name: 'fit.pdf',
      fileData: new Uint8Array([37, 80, 68, 70]),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: Date.now(),
      lastModifiedAt: Date.now(),
    };
    const makeEl = () => ({
      style: {} as CSSStyleDeclaration,
      dataset: {} as DOMStringMap,
      clientWidth: 900,
      clientHeight: 700,
      scrollLeft: 0,
      scrollTop: 0,
      scrollHeight: 1000,
      addEventListener: () => {},
      querySelector: () => null,
      scrollTo: () => {},
    });
    const scroller = makeEl() as unknown as HTMLElement;
    const wrapper = makeEl() as unknown as HTMLElement;
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = { addEventListener: () => {} };
    try {
      viewportManager.init(scroller, wrapper, () => {});
      store.setActiveDocument(doc);
      store.setZoom(1);
      viewportManager.updateLayout(true);

      const calls: number[] = [];
      viewportManager.setAnimatedZoomHandler((targetZoom) => {
        calls.push(targetZoom);
        return true;
      });

      viewportManager.fitToWidth();
      viewportManager.fitToPage();
      viewportManager.fitToHeight();
      viewportManager.animateZoomByFactor(1.2);
      expect(calls).toHaveLength(4);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = prevWindow;
      }
    }
  });
});

describe('Open PDF tab switching shortcuts', () => {
  const prevStorage = (globalThis as any).localStorage;
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    storageMap.clear();
    (globalThis as any).localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    };
    shortcutManager.reset();
  });

  afterEach(() => {
    shortcutManager.reset();
    if (prevStorage === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = prevStorage;
    }
  });

  it('provides Alt+[ / Alt+] defaults and resolves physical codes across keyboard layouts', () => {
    expect(DEFAULT_SHORTCUTS.prevTab).toBe('alt+[');
    expect(DEFAULT_SHORTCUTS.nextTab).toBe('alt+]');

    const prevEv = {
      key: 'ج',
      code: 'BracketLeft',
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      shiftKey: false,
    } as KeyboardEvent;
    const nextEv = {
      key: 'چ',
      code: 'BracketRight',
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      shiftKey: false,
    } as KeyboardEvent;

    expect(shortcutManager.actionForEvent(prevEv)).toBe('prevTab');
    expect(shortcutManager.actionForEvent(nextEv)).toBe('nextTab');
  });

  it('cycles open document tabs with wrap-around', () => {
    const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(getAdjacentTabId(tabs, 'a', 1)).toBe('b');
    expect(getAdjacentTabId(tabs, 'c', 1)).toBe('a');
    expect(getAdjacentTabId(tabs, 'a', -1)).toBe('c');
    expect(getAdjacentTabId([{ id: 'only' }], 'only', 1)).toBeNull();
  });
});

describe('Polygon completion scratchpad cleanup', () => {
  beforeEach(() => {
    shapesTool.reset();
    store.closeAllDocumentTabs();
  });

  it('fully clears the scratchpad surface and prevents stray snap rings after finishPolygon', () => {
    const doc: DocumentSession = {
      id: 'doc-poly-clean',
      name: 'poly.pdf',
      fileData: new Uint8Array([37, 80, 68, 70]),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: Date.now(),
      lastModifiedAt: Date.now(),
    };
    store.setActiveDocument(doc);
    store.setActiveTool('polygon');

    const { canvas, ctx, ops } = makeMockCanvas(600, 800);
    shapesTool.start({ x: 100, y: 100 }, 0, 'polygon', '#ef4444', 'transparent', 2, 'solid');
    shapesTool.addPolygonVertex({ x: 200, y: 100 });
    shapesTool.addPolygonVertex({ x: 150, y: 200 });

    (pointerHandler as any)._pageScratchCanvas = canvas;
    (pointerHandler as any)._pageScratchCtx = ctx;
    (pointerHandler as any)._snapTarget = { x: 150, y: 200 };
    (pointerHandler as any)._isPointerDown = true;
    (pointerHandler as any)._strokeTool = 'polygon';
    (pointerHandler as any)._activePageIndex = 0;

    const ok = pointerHandler.finishPolygon(0, 'layer-default', undefined, canvas);
    expect(ok).toBe(true);
    expect(ops).toContain('clearRect:0,0,600,800');
    expect((pointerHandler as any)._snapTarget).toBeNull();
    expect(pointerHandler.isPointerDown).toBe(false);
    expect(shapesTool.isPolygonActive()).toBe(false);
  });
});

describe('Library PDF save in place', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    store.closeAllDocumentTabs();
  });

  it('writes back to nativeFilePath without prompting Save As dialog', async () => {
    const doc: DocumentSession = {
      id: 'doc-library-native',
      name: 'sample.pdf',
      nativeFilePath: '/home/user/Books/sample.pdf',
      fileData: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: Date.now(),
      lastModifiedAt: Date.now(),
    };
    store.setActiveDocument(doc);

    const prevWindow = (globalThis as any).window;
    const prevDocument = (globalThis as any).document;
    (globalThis as any).document = { getElementById: () => null };
    const writeFileMock = vi.fn().mockResolvedValue(true);
    (globalThis as any).window = {
      __VEDITOR_ELECTRON__: {
        isElectron: true,
        platform: 'linux',
        writeFile: writeFileMock,
        savePdfDialog: vi.fn().mockResolvedValue('/should-not-be-called.pdf'),
      },
    };
    const saveAsSpy = vi.spyOn(nativeFs, 'nativeSaveAsDialog');
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);

    try {
      const saved = await saveActiveDocument();
      expect(saved).toBe(true);
      expect(saveAsSpy).not.toHaveBeenCalled();
      expect(writeFileMock).toHaveBeenCalledWith('/home/user/Books/sample.pdf', expect.any(Uint8Array));
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = prevWindow;
      }
      if (prevDocument === undefined) {
        delete (globalThis as any).document;
      } else {
        (globalThis as any).document = prevDocument;
      }
    }
  });

  it('saves Library notebooks directly in IndexedDB without prompting for a disk path', async () => {
    const doc: DocumentSession = {
      id: 'doc-library-notebook',
      name: 'Notes.pdf',
      notebook: {
        paper: {
          pattern: 'lined',
          paperColor: '#fffdf7',
          lineColor: '#d0d7de',
          spacing: 28,
          margin: false,
        },
        pageSize: 'a4',
        orientation: 'portrait',
      },
      fileData: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: Date.now(),
      lastModifiedAt: Date.now(),
    };
    store.setActiveDocument(doc);

    const prevDocument = (globalThis as any).document;
    (globalThis as any).document = { getElementById: () => null };
    const saveAsSpy = vi.spyOn(nativeFs, 'nativeSaveAsDialog');
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    const sessionSaveSpy = vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
    vi.spyOn(storage, 'getPersistedFileHandle').mockResolvedValue(undefined);

    try {
      const saved = await saveActiveDocument();
      await flushPendingSessionSave();
      expect(saved).toBe(true);
      expect(saveAsSpy).not.toHaveBeenCalled();
      expect(sessionSaveSpy).toHaveBeenCalled();
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as any).document;
      } else {
        (globalThis as any).document = prevDocument;
      }
    }
  });
});
