import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  StreamingHighlighterRenderer,
  addChiselTapToPath,
  addChiselSegmentToPath,
  addChiselJoinToPath,
} from '../src/annotations/ink-engine';
import { renderSmoothStroke, calculateStrokeWidth } from '../src/annotations/spline';
import { highlighterTool } from '../src/annotations/tools/highlighter';
import { buildDrawingCursorSignature, computeChiselCursorGeometry } from '../src/ui/cursor';
import {
  normalizeHexColor,
  hexToRgb,
  rgbToHex,
  rgbToHsv,
  hsvToHex,
} from '../src/ui/components/color-picker';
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
import { shapesTool, constrainShapePoint } from '../src/annotations/tools/shapes';
import {
  shapeHasOutline,
  isShapeHighlightMode,
  isHighlighterLayerAnnotation,
} from '../src/annotations/engine';
import { computePolygonDrawGuides } from '../src/utils/shape-fit';
import * as nativeFs from '../src/io/native-fs';
import * as storage from '../src/io/storage';
import * as saveAsDialog from '../src/ui/components/save-as-dialog';
import { pdfExporter } from '../src/io/export-pdf';
import {
  saveActiveDocument,
  saveActiveDocumentAs,
  revealDocument,
  flushPendingSessionSave,
  captureSavedSnapshot,
  discardDocumentChanges,
  isDocumentDirty,
  wasDocumentDiscarded,
  clearDiscardedFlag,
  forgetSavedSnapshot,
} from '../src/io/save';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderInkToolIconSvg, renderShapeToolIconSvg } from '../src/utils/icons';
import type { DocumentSession } from '../src/core/types';

function makeMockCanvas(width = 600, height = 800) {
  const ops: string[] = [];
  const vertices: Array<{ op: string; x: number; y: number; r?: number }> = [];
  let lineCap: CanvasLineCap = 'butt';
  const ctx = {
    save: () => ops.push('save'),
    restore: () => ops.push('restore'),
    setTransform: () => {},
    translate: () => {},
    scale: () => {},
    setLineDash: () => {},
    beginPath: () => ops.push('beginPath'),
    closePath: () => ops.push('closePath'),
    moveTo: (x: number, y: number) => {
      ops.push('moveTo');
      vertices.push({ op: 'moveTo', x, y });
    },
    lineTo: (x: number, y: number) => {
      ops.push('lineTo');
      vertices.push({ op: 'lineTo', x, y });
    },
    quadraticCurveTo: (cx: number, cy: number, x: number, y: number) => {
      ops.push('quadraticCurveTo');
      vertices.push({ op: 'quadraticCurveTo', x: cx, y: cy });
      vertices.push({ op: 'quadraticCurveToEnd', x, y });
    },
    arc: (x: number, y: number, r: number) => {
      ops.push('arc');
      vertices.push({ op: 'arc', x, y, r });
    },
    arcTo: (x1: number, y1: number, x2: number, y2: number, r: number) => {
      ops.push('arcTo');
      vertices.push({ op: 'arcTo', x: x1, y: y1, r });
      vertices.push({ op: 'arcToEnd', x: x2, y: y2 });
    },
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
  return { canvas, ctx, ops, vertices };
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
    expect(canvas.style.opacity).toBe('');
    expect(String(ctx.fillStyle)).toMatch(/^rgba\(/);
  });

  it('produces valid closed slanted Drawboard-style chisel tap & seamless Minkowski sweep paths', () => {
    const { ctx, ops, vertices } = makeMockCanvas();
    addChiselTapToPath(ctx, 50, 50, 18);
    expect(ops.filter((op) => op === 'closePath')).toHaveLength(1);
    expect(ops.filter((op) => op === 'lineTo')).toHaveLength(3);

    // 1-point tap must be a symmetric parallelogram/rectangle centered at (50, 50)
    // with ~22 deg slanted top/bottom edges (never an ugly axis-aligned block)
    const tapVerts = vertices.slice(0, 4);
    const meanX = tapVerts.reduce((s, v) => s + v.x, 0) / 4;
    const meanY = tapVerts.reduce((s, v) => s + v.y, 0) / 4;
    expect(meanX).toBeCloseTo(50, 5);
    expect(meanY).toBeCloseTo(50, 5);
    // Opposite corners are reflections through center (50, 50)
    expect(tapVerts[0].x + tapVerts[2].x).toBeCloseTo(100, 5);
    expect(tapVerts[0].y + tapVerts[2].y).toBeCloseTo(100, 5);
    // Top edge is visibly slanted, not flat horizontal
    expect(Math.abs(tapVerts[0].y - tapVerts[3].y)).toBeGreaterThan(1.0);

    // Horizontal vs vertical strokes with a fixed-angle chisel nib:
    // Horizontal stroke keeps nearly full vertical span (~baseWidth),
    // while vertical stroke narrows naturally along the chisel thickness without collapsing.
    const horiz = makeMockCanvas();
    addChiselSegmentToPath(horiz.ctx, 50, 50, 150, 50, 20, 20);
    expect(horiz.ops.filter((op) => op === 'closePath')).toHaveLength(1);
    expect(horiz.vertices.length).toBeGreaterThanOrEqual(4);
    const hYSpan = Math.max(...horiz.vertices.map((v) => v.y)) - Math.min(...horiz.vertices.map((v) => v.y));
    expect(hYSpan).toBeGreaterThan(18);

    const vert = makeMockCanvas();
    addChiselSegmentToPath(vert.ctx, 60, 40, 60, 140, 20, 20);
    expect(vert.ops.filter((op) => op === 'closePath')).toHaveLength(1);
    const vXSpan = Math.max(...vert.vertices.map((v) => v.x)) - Math.min(...vert.vertices.map((v) => v.x));
    expect(vXSpan).toBeGreaterThan(8);
    expect(vXSpan).toBeLessThan(18);

    addChiselSegmentToPath(ctx, 50, 50, 100, 65, 18);
    expect(ops.filter((op) => op === 'closePath')).toHaveLength(2);
    expect(ops.filter((op) => op === 'lineTo')).toBeDefined();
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

  it('sends only the current chunk backing buffer across Electron IPC', async () => {
    const bytes = new Uint8Array(9 * 1024 * 1024 + 3);
    bytes.fill(17);
    bytes[bytes.length - 1] = 42;
    const received = new Uint8Array(bytes.length);
    let offset = 0;
    const sizes: number[] = [];
    vi.stubGlobal('window', { __VEDITOR_ELECTRON__: {
      isElectron: true,
      writeFileBegin: async () => ({ ok: true, writeId: 'test' }),
      writeFileChunk: async (_id: string, chunk: Uint8Array) => {
        sizes.push(chunk.buffer.byteLength);
        received.set(chunk, offset);
        offset += chunk.length;
        return true;
      },
      writeFileCommit: async () => ({ ok: true, revision: 'saved' }),
      writeFileAbort: vi.fn(),
    } });
    try {
      const result = await nativeFs.nativeWriteFileWithRevision('/notes.pdf', bytes);
      expect(result.revision).toBe('saved');
      expect(sizes.length).toBeGreaterThan(1);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(bytes.length);
      expect(Buffer.compare(bytes, received)).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reveals an existing file directly and only reveals a library copy after a successful write', async () => {
    const reveal = vi.spyOn(nativeFs, 'nativeRevealPath').mockResolvedValue(true);
    const dialog = vi.spyOn(nativeFs, 'nativeSaveAsDialog').mockResolvedValueOnce(null).mockResolvedValue({ path: '/copy.pdf', destinationState: { existed: false } });
    const write = vi.spyOn(nativeFs, 'nativeWriteFileWithRevision').mockResolvedValue({ ok: true });
    const doc: DocumentSession = {
      id: 'library', name: 'Notes', fileData: new Uint8Array([1]), fromLibrary: true,
      pageCount: 1, pages: [], bookmarks: [], annotations: {}, layers: {},
      activePageIndex: 0, createdAt: 1, lastModifiedAt: 2,
    };
    vi.spyOn(storage, 'getDocumentSession').mockResolvedValue(doc);
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(new Uint8Array([2]));
    await revealDocument('disk', '/original.pdf');
    expect(dialog).not.toHaveBeenCalled();
    await revealDocument(doc.id);
    expect(write).not.toHaveBeenCalled();
    await revealDocument(doc.id);
    expect(write).toHaveBeenCalledOnce();
    expect(reveal.mock.calls).toEqual([['/original.pdf'], ['/copy.pdf']]);
    expect(doc.nativeFilePath).toBeUndefined();
  });

  it.each([true, false])('keeps edits made during a file write dirty (write succeeded: %s)', async wrote => {
    const original = new Uint8Array([1]);
    const exported = new Uint8Array([2]);
    const doc: DocumentSession = {
      id: 'save-race', name: 'notes.pdf', nativeFilePath: '/notes.pdf', fromLibrary: true,
      fileData: original, pageCount: 1, pages: [], bookmarks: [], annotations: {}, layers: {},
      activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2,
    };
    store.setActiveDocument(doc);
    vi.stubGlobal('document', { getElementById: () => null });
    vi.stubGlobal('window', { __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux',
      readFile: async () => original,
      writeFile: async () => { doc.lastModifiedAt = 3; return wrote; },
    } });
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(exported);
    vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
    try {
      expect(await saveActiveDocument()).toBe(wrote);
      await flushPendingSessionSave();
      expect(doc.lastModifiedAt).toBe(3);
      expect(doc.lastSavedAt).toBe(wrote ? 2 : 1);
      expect(doc.fileData).toBe(wrote ? exported : original);
    } finally {
      vi.unstubAllGlobals();
    }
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
        readFile: async () => doc.fileData,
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
      expect(writeFileMock).toHaveBeenCalledWith('/home/user/Books/sample.pdf', expect.any(Uint8Array), expect.stringMatching(/^[a-f0-9]{64}$/));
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

  it('saves imported Library PDFs (fromLibrary=true) in place without opening save-path prompt', async () => {
    const doc: DocumentSession = {
      id: 'doc-library-pdf-only',
      name: 'Textbook.pdf',
      fromLibrary: true,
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
    const showSavePickerMock = vi.fn();
    (globalThis as any).window = { showSaveFilePicker: showSavePickerMock };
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
      expect(showSavePickerMock).not.toHaveBeenCalled();
      expect(sessionSaveSpy).toHaveBeenCalled();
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

  it('preserves original Library document association when exporting a separate copy via Save As', async () => {
    const doc: DocumentSession = {
      id: 'doc-library-save-as',
      name: 'OriginalLibrary.pdf',
      nativeFilePath: '/home/user/Library/OriginalLibrary.pdf',
      fromLibrary: true,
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
    const writeFileMock = vi.fn().mockResolvedValue(true);
    (globalThis as any).window = {
      __VEDITOR_ELECTRON__: {
        isElectron: true,
        platform: 'linux',
        writeFile: writeFileMock,
        savePdfDialog: vi.fn().mockResolvedValue({ path: '/tmp/SeparateCopy.pdf', destinationState: { existed: false } }),
      },
    };
    (globalThis as any).document = {
      getElementById: () => null,
      body: { classList: { contains: () => false } },
    };
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    vi.spyOn(saveAsDialog, 'openSaveAsDialog').mockImplementation((opts) => {
      void opts.onSubmit({
        format: 'pdf',
        filename: 'SeparateCopy.pdf',
        dpi: 150,
        flatten: false,
      });
    });

    try {
      const ok = await saveActiveDocumentAs();
      expect(ok).toBe(true);
      expect(writeFileMock).toHaveBeenCalledWith('/tmp/SeparateCopy.pdf', expect.any(Uint8Array), undefined, {
        disallowSameFileAs: doc.nativeFilePath, destinationState: { existed: false }
      });
      expect(doc.name).toBe('OriginalLibrary.pdf');
      expect(doc.nativeFilePath).toBe('/home/user/Library/OriginalLibrary.pdf');
      expect(doc.fromLibrary).toBe(true);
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
});

describe('Highlighter pressure sensitivity & smooth transitions', () => {
  it('modulates streamed chisel & round highlighter thickness across pen pressure without sudden jumps', () => {
    const renderer = new StreamingHighlighterRenderer();
    const low = makeMockCanvas();
    const high = makeMockCanvas();
    const basePts = (p: number) => [
      { x: 20, y: 50, pressure: p },
      { x: 80, y: 50, pressure: p },
      { x: 140, y: 50, pressure: p },
    ];

    renderer.render(
      low.ctx,
      low.canvas,
      basePts(0.1),
      'rgba(250, 204, 21, 0.35)',
      20,
      1,
      0,
      0,
      null,
      'chisel',
      'linear',
      true,
      'strong',
      calculateStrokeWidth
    );
    renderer.reset();
    renderer.render(
      high.ctx,
      high.canvas,
      basePts(0.95),
      'rgba(250, 204, 21, 0.35)',
      20,
      1,
      0,
      0,
      null,
      'chisel',
      'linear',
      true,
      'strong',
      calculateStrokeWidth
    );

    const ySpan = (verts: Array<{ y: number }>) => {
      const ys = verts.map((v) => v.y);
      return Math.max(...ys) - Math.min(...ys);
    };
    const lowSpan = ySpan(low.vertices);
    const highSpan = ySpan(high.vertices);
    expect(lowSpan).toBeLessThan(20);
    expect(highSpan).toBeGreaterThan(24);
    expect(highSpan).toBeGreaterThan(lowSpan * 1.8);

    // Variable-pressure round highlighter produces variable bitangent arc radii instead of flat uniform stroke()
    const roundVar = makeMockCanvas();
    renderer.reset();
    renderer.render(
      roundVar.ctx,
      roundVar.canvas,
      [
        { x: 10, y: 40, pressure: 0.15 },
        { x: 60, y: 40, pressure: 0.55 },
        { x: 110, y: 40, pressure: 0.95 },
      ],
      'rgba(250, 204, 21, 0.35)',
      20,
      1,
      0,
      0,
      null,
      'round',
      'linear',
      true,
      'balanced',
      calculateStrokeWidth
    );
    const arcRadii = roundVar.vertices.filter((v) => v.op === 'arc' && v.r !== undefined).map((v) => v.r!);
    expect(Math.max(...arcRadii)).toBeGreaterThan(Math.min(...arcRadii) * 1.4);
  });

  it('smoothly filters highlighter pressure spikes via HighlighterTool and preserves pressure settings on commit', () => {
    highlighterTool.start(
      { x: 10, y: 30, pressure: 0.2, time: 0 },
      0,
      '#fef08a',
      20,
      'multiply',
      false,
      'chisel',
      0.3,
      'linear',
      true,
      'balanced',
      'subtle'
    );
    highlighterTool.move({ x: 30, y: 30, pressure: 0.95, time: 8 }, false, 1);
    highlighterTool.move({ x: 50, y: 30, pressure: 0.95, time: 16 }, false, 1);
    const ann = highlighterTool.finish('layer-1');
    expect(ann).not.toBeNull();
    expect(ann!.pressureEnabled).toBe(true);
    expect(ann!.pressureCurve).toBe('linear');
    expect(ann!.pressureStrength).toBe('balanced');
    expect(ann!.strokeSmoothing).toBe('subtle');
    expect(ann!.preSmoothed).toBe(true);
    expect(ann!.blendMode).toBe('multiply');
    // Causal filter damps single-sample pressure jump so middle sample rises smoothly without an instant 0.2->0.95 snap
    expect(ann!.points[1].pressure!).toBeGreaterThan(0.2);
    expect(ann!.points[1].pressure!).toBeLessThan(0.75);
  });

  it('shares exact fixed-angle chisel nib corners across consecutive segments without bend gaps', () => {
    const posTurn = makeMockCanvas();
    addChiselSegmentToPath(posTurn.ctx, 0, 0, 20, 0, 20, 20);
    addChiselSegmentToPath(posTurn.ctx, 20, 0, 20, 20, 20, 20);
    expect(posTurn.ops.filter((op) => op === 'closePath')).toHaveLength(2);
    const negTurn = makeMockCanvas();
    addChiselSegmentToPath(negTurn.ctx, 0, 0, 20, 0, 20, 20);
    addChiselSegmentToPath(negTurn.ctx, 20, 0, 20, -20, 20, 20);
    expect(negTurn.ops.filter((op) => op === 'closePath')).toHaveLength(2);
    // Optional legacy join helper stays a safe no-op
    addChiselJoinToPath(posTurn.ctx, 0, 0, 20, 0, 20, 20, 20);
  });
});

describe('Default stroke smoothing level', () => {
  const prevWindow = (globalThis as any).window;
  const prevStorage = (globalThis as any).localStorage;

  afterEach(() => {
    vi.resetModules();
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
    if (prevStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevStorage;
  });

  it('defaults strokeSmoothing to subtle for fresh configs while respecting saved user preferences', async () => {
    const map = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, String(v));
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    };
    (globalThis as any).localStorage = mockStorage;
    (globalThis as any).window = { localStorage: mockStorage };

    vi.resetModules();
    const { store: freshStore } = await import('../src/core/store');
    expect(freshStore.toolSettings.strokeSmoothing).toBe('subtle');
    expect(freshStore.toolSettings.highlighterBlendMode).toBe('multiply');

    map.set('veditor_tool_settings', JSON.stringify({ strokeSmoothing: 'high' }));
    vi.resetModules();
    const { store: customStore } = await import('../src/core/store');
    expect(customStore.toolSettings.strokeSmoothing).toBe('high');
  });
});

describe('Discard unsaved changes snapshot rollback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearDiscardedFlag('doc-discard-nb');
    forgetSavedSnapshot('doc-discard-nb');
    store.closeAllDocumentTabs();
  });

  it('reverts in-memory and IndexedDB session back to the last saved state when discarding changes', async () => {
    const initialSaveAt = 1000;
    const doc: DocumentSession = {
      id: 'doc-discard-nb',
      name: 'Notebook.pdf',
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
      fileData: new Uint8Array([37, 80, 68, 70]),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 }],
      bookmarks: [],
      annotations: { 0: [{ id: 'saved-a1', pageIndex: 0, type: 'pen', layerId: 'layer-default', strokeWidth: 2, color: '#111111', opacity: 1, points: [{ x: 1, y: 1, pressure: 0.5 }], box: { x: 1, y: 1, width: 1, height: 1 }, createdAt: 900, updatedAt: 900 }] },
      layers: {},
      activePageIndex: 0,
      createdAt: initialSaveAt,
      lastModifiedAt: initialSaveAt,
      lastSavedAt: initialSaveAt,
    };

    store.setActiveDocument(doc);
    captureSavedSnapshot(doc);
    expect(isDocumentDirty(doc.id)).toBe(false);

    // Simulate unsaved stroke + pending autosave
    doc.annotations[0].push({
      id: 'unsaved-a2',
      pageIndex: 0,
      type: 'pen',
      layerId: 'layer-default',
      strokeWidth: 3,
      color: '#ef4444',
      opacity: 1,
      points: [{ x: 20, y: 20, pressure: 0.5 }],
      box: { x: 20, y: 20, width: 1, height: 1 },
      createdAt: 2000,
      updatedAt: 2000,
    });
    doc.lastModifiedAt = 2000;
    expect(isDocumentDirty(doc.id)).toBe(true);

    const savedArgs: DocumentSession[] = [];
    vi.spyOn(storage, 'saveDocumentSession').mockImplementation(async (session) => {
      savedArgs.push(JSON.parse(JSON.stringify(session)));
    });

    const reverted = await discardDocumentChanges(doc.id);
    expect(reverted).toBe(true);
    expect(wasDocumentDiscarded(doc.id)).toBe(true);
    expect(isDocumentDirty(doc.id)).toBe(false);
    expect(doc.annotations[0]).toHaveLength(1);
    expect(doc.annotations[0][0].id).toBe('saved-a1');
    expect(savedArgs).toHaveLength(1);
    expect(savedArgs[0].annotations[0]).toHaveLength(1);
    expect(savedArgs[0].lastModifiedAt).toBe(initialSaveAt);
    expect(savedArgs[0].lastSavedAt).toBe(initialSaveAt);
  });
});

describe('Header Save button dirty-state gating', () => {
  it('disables #header-save-btn unless activeDirty is true and keeps #header-saveas-btn enabled', () => {
    const headerSrc = readFileSync(resolve(process.cwd(), 'src/ui/components/header.ts'), 'utf8');
    expect(headerSrc).toContain("${!activeDirty ? 'disabled aria-disabled=\"true\"' : ''}");
    expect(headerSrc).toContain('if (!store.activeDocument || !isDocumentDirty(store.activeDocument.id)) return;');
  });
});

describe('Custom studio color picker & chisel cursor geometry', () => {
  it('accurately converts hex <-> rgb <-> hsv across edge and chromatic colors', () => {
    for (const hex of ['#000000', '#ffffff', '#ef4444', '#22c55e', '#3b82f6', '#a855f7']) {
      const rgb = hexToRgb(hex);
      const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
      const back = hsvToHex(hsv.h, hsv.s, hsv.v);
      expect(back).toBe(hex);
      expect(rgbToHex(rgb.r, rgb.g, rgb.b)).toBe(hex);
    }
    expect(normalizeHexColor('abc')).toBe('#aabbcc');
    expect(normalizeHexColor('#123456ff')).toBe('#123456');
    expect(normalizeHexColor('invalid')).toBeNull();
  });

  it('produces a slanted 4-vertex chisel polygon geometry rather than an axis-aligned rectangle', () => {
    const geom = computeChiselCursorGeometry(40, 128);
    expect(geom.points).toHaveLength(4);
    const [p0, p1, p2, p3] = geom.points;
    // Slanted top and bottom horizontal offsets & beveled vertical offsets
    expect(p0[0]).not.toBe(p3[0]);
    expect(p0[1]).toBeLessThan(p1[1]);
    expect(p3[1]).toBeLessThan(p2[1]);
  });
});

describe('Unified 1:1 live/committed highlighter & tool icon secondary contrast', () => {
  it('produces 1:1 identical draw ops and vertices between live StreamingHighlighterRenderer and committed renderSmoothStroke', () => {
    const roundPoints = [
      { x: 20, y: 40, pressure: 0.5 },
      { x: 45, y: 41, pressure: 0.5 },
      { x: 75, y: 43, pressure: 0.5 },
      { x: 110, y: 48, pressure: 0.5 },
      { x: 150, y: 55, pressure: 0.5 },
    ];
    const variableRoundPoints = [
      { x: 20, y: 40, pressure: 0.2 },
      { x: 60, y: 42, pressure: 0.6 },
      { x: 110, y: 45, pressure: 0.9 },
    ];
    const chiselPoints = [
      { x: 20, y: 80, pressure: 0.5 },
      { x: 21, y: 80.5, pressure: 0.5 },
      { x: 50, y: 82, pressure: 0.5 },
      { x: 90, y: 88, pressure: 0.5 },
      { x: 135, y: 98, pressure: 0.5 },
    ];

    for (const [tipShape, pts, pEnabled] of [
      ['round', roundPoints, false],
      ['round', variableRoundPoints, true],
      ['chisel', chiselPoints, false],
    ] as const) {
      const live = makeMockCanvas();
      const committed = makeMockCanvas();
      const renderer = new StreamingHighlighterRenderer();

      renderer.render(
        live.ctx,
        live.canvas,
        pts,
        'rgba(250, 204, 21, 0.45)',
        20,
        1,
        0,
        0,
        null,
        tipShape,
        'linear',
        pEnabled,
        'balanced',
        calculateStrokeWidth,
        false
      );
      renderSmoothStroke(
        committed.ctx,
        pts,
        'rgba(250, 204, 21, 0.45)',
        20,
        'linear',
        true,
        pEnabled,
        'balanced',
        tipShape,
        'subtle',
        true,
        false
      );

      expect(live.vertices).toEqual(committed.vertices);
      expect(live.ops.filter((op) => op.startsWith('fill:') || op.startsWith('stroke:'))).toEqual(
        committed.ops.filter((op) => op.startsWith('fill:') || op.startsWith('stroke:'))
      );
    }
  });

  it('clears the 1-point chisel tap cleanly and draws a single unified pass without live segmentation', () => {
    const renderer = new StreamingHighlighterRenderer();
    const mock = makeMockCanvas();
    const pts = [
      { x: 30, y: 50, pressure: 0.5 },
      { x: 60, y: 52, pressure: 0.5 },
      { x: 95, y: 58, pressure: 0.5 },
      { x: 130, y: 65, pressure: 0.5 },
    ];

    renderer.render(mock.ctx, mock.canvas, pts.slice(0, 1), 'rgba(250, 204, 21, 0.45)', 20, 1, 0, 0, null, 'chisel');
    expect(mock.ops.filter((op) => op === 'fill:nonzero')).toHaveLength(1);
    expect(mock.ops.some((op) => op.startsWith('clearRect:'))).toBe(false);

    mock.ops.length = 0;
    mock.vertices.length = 0;
    renderer.render(mock.ctx, mock.canvas, pts, 'rgba(250, 204, 21, 0.45)', 20, 1, 0, 0, null, 'chisel');

    // Prior 1-point tap is tightly cleared before painting ONE unified fill pass matching committed output
    expect(mock.ops.filter((op) => op.startsWith('clearRect:'))).toHaveLength(1);
    expect(mock.ops.filter((op) => op === 'fill:nonzero')).toHaveLength(1);

    const committed = makeMockCanvas();
    renderSmoothStroke(committed.ctx, pts, 'rgba(250, 204, 21, 0.45)', 20, 'linear', true, false, 'balanced', 'chisel', 'subtle', true);
    expect(mock.vertices).toEqual(committed.vertices);
  });

  it('marks only very dark black/near-black tool icons for dark-mode adaptive vector contrast without double borders or blue changes', () => {
    const blackPen = renderInkToolIconSvg('pen', '#000000', 18, 2);
    expect(blackPen).toContain('is-dark-ink');
    expect(blackPen).toContain('class="ink-icon-body"');
    expect(blackPen).not.toContain('ink-icon-contrast-dark');

    const darkSlatePen = renderInkToolIconSvg('pen', '#1e293b', 18, 2);
    expect(darkSlatePen).toContain('is-dark-ink');

    // Indigo and dark blue icons must stay completely untouched
    const indigoPen = renderInkToolIconSvg('pen', '#4f46e5', 18, 2);
    expect(indigoPen).not.toContain('is-dark-ink');
    const darkBluePen = renderInkToolIconSvg('pen', '#1d4ed8', 18, 2);
    expect(darkBluePen).not.toContain('is-dark-ink');

    const darkRect = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#000000',
      shapeOutline: true,
    });
    expect(darkRect).toContain('class="tool-shape-icon is-dark-shape"');
    expect(darkRect).toContain('class="shape-icon-stroke"');
    expect(darkRect).not.toContain('shape-icon-contrast-dark');

    const darkHighlightRect = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#000000',
      shapeFillColor: '#000000',
      shapeHighlightMode: true,
    });
    expect(darkHighlightRect).toContain('class="tool-shape-icon is-dark-shape"');
    expect(darkHighlightRect).toContain('class="shape-icon-fill-only"');

    const darkLine = renderShapeToolIconSvg('line', {
      shapeColor: '#111827',
    });
    expect(darkLine).toContain('class="tool-shape-icon is-dark-shape"');
    expect(darkLine).toContain('class="shape-icon-stroke"');

    const blueRect = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#3b82f6',
      shapeOutline: true,
    });
    expect(blueRect).toContain('class="tool-shape-icon"');
    expect(blueRect).not.toContain('is-dark-shape');

    const brightGreenRect = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#22c55e',
      shapeOutline: true,
    });
    expect(brightGreenRect).toContain('class="tool-shape-icon"');
    expect(brightGreenRect).not.toContain('shape-icon-contrast-dark');
  });
});

describe('Shape Highlight Mode, Polygon Smart Guides & Rectangle Square Mode', () => {
  afterEach(() => {
    shapesTool.reset();
  });

  it('treats Highlight Mode closed shapes as borderless highlighter-layer annotations', () => {
    expect(shapeHasOutline({ type: 'rectangle', outline: true, highlightMode: true })).toBe(false);
    expect(shapeHasOutline({ type: 'line', outline: false, highlightMode: true })).toBe(true);
    expect(isShapeHighlightMode({ type: 'rectangle', highlightMode: true })).toBe(true);
    expect(isShapeHighlightMode({ type: 'polygon', highlightMode: true })).toBe(true);
    expect(isShapeHighlightMode({ type: 'line', highlightMode: true })).toBe(false);

    expect(isHighlighterLayerAnnotation({
      id: 'r1',
      pageIndex: 0,
      layerId: 'l1',
      type: 'rectangle',
      box: { x: 10, y: 10, width: 80, height: 30 },
      strokeColor: '#fef08a',
      fillColor: '#fef08a',
      fillOpacity: 0.35,
      strokeWidth: 2,
      outline: false,
      highlightMode: true,
      strokeStyle: 'solid',
      opacity: 1,
      createdAt: 1,
      updatedAt: 1,
    })).toBe(true);

    expect(isHighlighterLayerAnnotation({
      id: 'r2',
      pageIndex: 0,
      layerId: 'l1',
      type: 'rectangle',
      box: { x: 10, y: 10, width: 80, height: 30 },
      strokeColor: '#ef4444',
      fillColor: '#ef4444',
      fillOpacity: 0.35,
      strokeWidth: 2,
      outline: true,
      highlightMode: false,
      strokeStyle: 'solid',
      opacity: 1,
      createdAt: 1,
      updatedAt: 1,
    })).toBe(false);
  });

  it('creates borderless highlightMode annotations and renders them fill-only on scratchpad', () => {
    const mock = makeMockCanvas();
    shapesTool.start(
      { x: 20, y: 30 },
      0,
      'rectangle',
      '#ef4444',
      '#fef08a',
      2,
      'solid',
      false,
      0.35,
      4,
      true
    );
    shapesTool.move({ x: 120, y: 80 }, false, false);
    shapesTool.renderScratchpad(mock.ctx, 1);
    expect(mock.ops.some((op) => op.startsWith('fill:'))).toBe(true);
    expect(mock.ops.some((op) => op.startsWith('stroke:'))).toBe(false);

    const ann = shapesTool.finish('layer-1');
    expect(ann).not.toBeNull();
    expect(ann!.highlightMode).toBe(true);
    expect(ann!.outline).toBe(false);
    expect(ann!.fillColor).toBe('#fef08a');

    const icon = renderShapeToolIconSvg('polygon', {
      shapeColor: '#ef4444',
      shapeFillColor: '#fef08a',
      shapeFillOpacity: 0.35,
      shapeHighlightMode: true,
    });
    expect(icon).toContain('fill="#fef08a"');
    expect(icon).toContain('stroke="none"');
  });

  it('emits alignment, right-angle, and symmetry guides while drawing polygons', () => {
    // 1. Horizontal edge snap + alignment guide
    const hRes = computePolygonDrawGuides([{ x: 50, y: 100 }], { x: 150, y: 102 }, { zoom: 1 });
    expect(hRes.point.y).toBe(100);
    expect(hRes.guides.lines.some((l) => l.kind === 'alignment')).toBe(true);

    // 2. Interior 90-degree right-angle indicator on perpendicular third vertex
    const perpRes = computePolygonDrawGuides(
      [
        { x: 40, y: 40 },
        { x: 140, y: 40 },
      ],
      { x: 141, y: 120 },
      { zoom: 1 }
    );
    expect(perpRes.point.x).toBe(140);
    expect(perpRes.guides.rightAngles.length).toBeGreaterThanOrEqual(1);

    // 3. Quad rectangular symmetry axes + all 4 right-angle corners
    const rectRes = computePolygonDrawGuides(
      [
        { x: 40, y: 40 },
        { x: 140, y: 40 },
        { x: 140, y: 120 },
      ],
      { x: 42, y: 121 },
      { zoom: 1 }
    );
    expect(rectRes.point.x).toBeCloseTo(40, 2);
    expect(rectRes.point.y).toBeCloseTo(120, 2);
    expect(rectRes.guides.lines.some((l) => l.kind === 'symmetry')).toBe(true);
    expect(rectRes.guides.rightAngles).toHaveLength(4);

    // 4. Preserves close-ring magnetic zone near start vertex when >= 3 points exist
    const closeRes = computePolygonDrawGuides(
      [
        { x: 40, y: 40 },
        { x: 140, y: 40 },
        { x: 90, y: 120 },
      ],
      { x: 44, y: 43 },
      { zoom: 1 }
    );
    expect(closeRes.point).toEqual({ x: 44, y: 43 });
  });

  it('supports Rectangle Square Mode while drawing without locking subsequent resizing', () => {
    store.updateShapeToolSettings('rectangle', { rectangleSquareMode: true });
    expect(store.getShapeToolSettings('rectangle').rectangleSquareMode).toBe(true);
    expect(store.getShapeToolSettings('ellipse').rectangleSquareMode).not.toBe(true);

    // Drawing in Square Mode constrains box to equal width and height
    shapesTool.start({ x: 30, y: 40 }, 0, 'rectangle', '#ef4444', 'transparent', 2, 'solid', true, 1, 0, false);
    const constrained = constrainShapePoint('rectangle', { x: 30, y: 40 }, { x: 110, y: 75 });
    expect(constrained).toEqual({ x: 110, y: 120 });
    shapesTool.move({ x: 110, y: 75 }, true, false);
    const ann = shapesTool.finish('layer-1');
    expect(ann).not.toBeNull();
    expect(ann!.type).toBe('rectangle');
    expect(ann!.box.width).toBe(80);
    expect(ann!.box.height).toBe(80);
    expect((ann as any).lockedAspectRatio).toBeUndefined();

    const sqIcon = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#22c55e',
      rectangleSquareMode: true,
    });
    expect(sqIcon).toContain('width="15" height="15"');
  });
});
