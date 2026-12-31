import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '../src/core/store';
import { history } from '../src/core/history';
import { changeMode } from '../src/core/pen-modes';
import { pointerHandler } from '../src/input/pointer-handler';
import type { DocumentSession, HighlighterAnnotation, PenAnnotation, ShapeAnnotation } from '../src/core/types';

function makeDoc(id: string, opts: { readOnly?: boolean; sourceDocId?: string } = {}): DocumentSession {
  return {
    id,
    name: `${id}.pdf`,
    pageCount: 2,
    pages: [
      { pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
      { pageIndex: 1, pageNumber: 2, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
    ],
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 1000,
    lastModifiedAt: 1000,
    lastSavedAt: 1000,
    ...(opts.readOnly ? { readOnly: true } : {}),
    ...(opts.sourceDocId ? { sourceDocId: opts.sourceDocId } : {}),
  };
}

function makeFakeScratchCanvas(): HTMLCanvasElement {
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    ellipse: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    setTransform: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    setLineDash: vi.fn(),
    drawImage: vi.fn(),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    strokeStyle: '#000000',
    fillStyle: '#000000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
  };
  return {
    width: 612,
    height: 792,
    clientWidth: 612,
    clientHeight: 792,
    style: {},
    dataset: {},
    classList: {
      add: vi.fn(),
      remove: vi.fn(),
      toggle: vi.fn(),
      contains: vi.fn(() => false),
    },
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 612, height: 792, right: 612, bottom: 792 }),
    getContext: () => ctx,
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
  } as unknown as HTMLCanvasElement;
}

function fakePointerEvent(type: string, x: number, y: number, pressure = 0.6): PointerEvent {
  return {
    type,
    pointerId: 1,
    pointerType: 'pen',
    isPrimary: true,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: x,
    clientY: y,
    pressure,
    tiltX: 0,
    tiltY: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    getCoalescedEvents: () => [],
  } as unknown as PointerEvent;
}

function drawStrokeWithPointerHandler(canvas: HTMLCanvasElement): void {
  const repaint = vi.fn();
  pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 100, 100, 0.5), 0, canvas, repaint);
  pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 140, 120, 0.7), 0, canvas, repaint);
  pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 180, 145, 0.8), 0, canvas, repaint);
  pointerHandler.handlePointerUp(fakePointerEvent('pointerup', 180, 145, 0), 0, canvas, repaint);
}

describe('Phase 1: Independent per-tab tool state', () => {
  beforeEach(() => {
    store.closeAllDocumentTabs();
    store.resetSettingsToDefault();
    store.resetToolbarLayout();
    store.setToolbarHidden([]);
    store.setActiveTool('pen');
    history.switchDocument(null);
  });

  afterEach(() => {
    pointerHandler.cancelActiveStroke();
    store.closeAllDocumentTabs();
    store.resetSettingsToDefault();
    store.resetToolbarLayout();
    history.switchDocument(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retains different active tools and distinct properties for the same tool across tabs', () => {
    const docA = makeDoc('tab-a');
    const docB = makeDoc('tab-b');
    const docC = makeDoc('tab-c');

    // Tab A: Pen, Blue, Thickness 2, custom opacity & pressure settings
    store.setActiveDocument(docA);
    store.setActiveTool('pen');
    store.updateToolSettings({
      penColor: '#2563eb',
      penWidth: 2,
      penOpacity: 0.72,
      penMode: 'pressure',
      pressureCurve: 'soft',
      pressureStrength: 'strong',
      strokeSmoothing: 'high',
      drawingCursor: 'circle',
    });

    // Tab B: Newly opened tab starts with defaults, then Pen, Red, Thickness 5, different opacity & pressure
    store.setActiveDocument(docB);
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.penColor).toBe('#4f46e5');
    expect(store.toolSettings.penWidth).toBe(3);
    store.updateToolSettings({
      penColor: '#ef4444',
      penWidth: 5,
      penOpacity: 0.9,
      highlighterTipShape: 'rectangle',
      penMode: 'calligraphy',
      pressureCurve: 'firm',
      pressureStrength: 'light',
      strokeSmoothing: 'none',
      drawingCursor: 'crosshair',
    });

    // Tab C: Yellow highlighter, custom width and opacity
    store.setActiveDocument(docC);
    expect(store.toolSettings.penColor).toBe('#4f46e5');
    store.setActiveTool('highlighter');
    store.updateToolSettings({
      highlighterColor: '#facc15',
      highlighterWidth: 34,
      highlighterOpacity: 0.55,
      highlighterTipShape: 'chisel',
      highlighterStraightLine: true,
      highlighterPressureEnabled: false,
    });

    // Switch repeatedly across A -> B -> C -> A -> C -> B
    for (let round = 0; round < 3; round++) {
      store.switchDocumentTab(docA.id);
      expect(store.activeTool).toBe('pen');
      expect(store.toolSettings.penColor).toBe('#2563eb');
      expect(store.toolSettings.penWidth).toBe(2);
      expect(store.toolSettings.penOpacity).toBe(0.72);
      expect(store.toolSettings.penMode).toBe('pressure');
      expect(store.toolSettings.pressureCurve).toBe('soft');
      expect(store.toolSettings.pressureStrength).toBe('strong');
      expect(store.toolSettings.strokeSmoothing).toBe('high');
      expect(store.toolSettings.drawingCursor).toBe('circle');

      store.switchDocumentTab(docB.id);
      expect(store.activeTool).toBe('pen');
      expect(store.toolSettings.penColor).toBe('#ef4444');
      expect(store.toolSettings.penWidth).toBe(5);
      expect(store.toolSettings.penOpacity).toBe(0.9);
      expect(store.toolSettings.highlighterTipShape).toBe('rectangle');
      expect(store.toolSettings.penMode).toBe('calligraphy');
      expect(store.toolSettings.pressureCurve).toBe('firm');
      expect(store.toolSettings.pressureStrength).toBe('light');
      expect(store.toolSettings.strokeSmoothing).toBe('none');
      expect(store.toolSettings.drawingCursor).toBe('crosshair');

      store.switchDocumentTab(docC.id);
      expect(store.activeTool).toBe('highlighter');
      expect(store.toolSettings.highlighterColor).toBe('#facc15');
      expect(store.toolSettings.highlighterWidth).toBe(34);
      expect(store.toolSettings.highlighterOpacity).toBe(0.55);
      expect(store.toolSettings.highlighterTipShape).toBe('chisel');
      expect(store.toolSettings.highlighterStraightLine).toBe(true);
      expect(store.toolSettings.highlighterPressureEnabled).toBe(false);
    }
  });

  it('restores ALL inactive tool configurations independently per tab without shared mutable references', () => {
    const docA = makeDoc('inactive-a');
    const docB = makeDoc('inactive-b');

    store.setActiveDocument(docA);
    // Configure Pen modes + penPresets
    store.setActiveTool('pen');
    store.updateToolSettings({ penColor: '#1d4ed8', penWidth: 4, penOpacity: 0.8 });
    store.updateToolSettings(changeMode(store.toolSettings, 'basic'));
    store.updateToolSettings({ penWidth: 1.5, penOpacity: 0.65 });
    // Configure Eraser
    store.setActiveTool('eraser');
    store.updateToolSettings({ eraserMode: 'pixel', eraserWidth: 42, eraserCursor: 'eraser' });
    // Configure Rectangle & Line + segment options
    store.setActiveTool('rectangle');
    store.updateShapeToolSettings('rectangle', {
      shapeColor: '#10b981',
      shapeFillColor: '#d1fae5',
      shapeFillOpacity: 0.4,
      shapeWidth: 4,
      shapeOutline: true,
      shapeHighlightMode: false,
      shapeStyle: 'dashed',
      shapeCornerRadius: 12,
      rectangleSquareMode: true,
    });
    store.setActiveTool('line');
    store.updateShapeToolSettings('line', { shapeColor: '#f59e0b', shapeWidth: 3, shapeStyle: 'dotted' });
    store.setToolOption('line', 'snapAngle15', true);
    store.setToolOption('line', 'connectLines', true);
    // Configure Text, Sticky Note, Link, LaTeX, Stamp, Measure
    store.updateToolSettings({
      textColor: '#7c3aed',
      textBgColor: '#ede9fe',
      fontSize: 22,
      fontFamily: 'serif',
      textAlign: 'center',
      noteColor: '#bbf7d0',
      noteTextColor: '#065f46',
      noteFontSize: 18,
      noteAuthor: 'Tab A Author',
      linkColor: '#dc2626',
      linkStyle: 'pill',
      linkFontSize: 14,
      linkCornerRadius: 10,
      latexColor: '#0f766e',
      latexFontSize: 28,
      latexDisplayMode: false,
      latexBgColor: '#f0fdfa',
      stampPreset: 'CONFIDENTIAL',
      measureMode: 'measure-area',
      measureUnit: 'cm',
      measureScale: 2.5,
    });
    // Leave Tab A on Highlighter (so Pen, Eraser, Shapes, Text, Note, Link, LaTeX, Stamp, Measure are all INACTIVE!)
    store.setActiveTool('highlighter');

    // Open Tab B and customize completely different values for the same tools
    store.setActiveDocument(docB);
    store.setActiveTool('rectangle');
    store.updateShapeToolSettings('rectangle', {
      shapeColor: '#111827',
      shapeFillColor: '#fecaca',
      shapeFillOpacity: 0.75,
      shapeWidth: 7,
      shapeStyle: 'solid',
      shapeCornerRadius: 2,
      rectangleSquareMode: false,
    });
    store.setToolOption('line', 'snapAngle15', false);
    store.setToolOption('line', 'connectLines', false);
    store.updateToolSettings({
      eraserMode: 'object',
      eraserWidth: 10,
      textColor: '#000000',
      fontSize: 12,
      noteAuthor: 'Tab B Author',
      stampPreset: 'VOID',
      measureUnit: 'in',
      measureScale: 0.5,
      latexFontSize: 14,
    });

    // Switch back to Tab A: active tool AND every inactive tool config must be preserved
    store.switchDocumentTab(docA.id);
    expect(store.activeTool).toBe('highlighter');
    expect(store.toolSettings.penColor).toBe('#1d4ed8');
    expect(store.toolSettings.penMode).toBe('basic');
    expect(store.toolSettings.penWidth).toBe(1.5);
    expect(store.toolSettings.penOpacity).toBe(0.65);
    expect(store.toolSettings.penPresets?.pressure).toEqual({ width: 4, opacity: 0.8 });
    expect(store.toolSettings.eraserMode).toBe('pixel');
    expect(store.toolSettings.eraserWidth).toBe(42);
    expect(store.toolSettings.eraserCursor).toBe('eraser');
    expect(store.getShapeToolSettings('rectangle')).toMatchObject({
      shapeColor: '#10b981',
      shapeFillColor: '#d1fae5',
      shapeFillOpacity: 0.4,
      shapeWidth: 4,
      shapeStyle: 'dashed',
      shapeCornerRadius: 12,
      rectangleSquareMode: true,
    });
    expect(store.getShapeToolSettings('line')).toMatchObject({
      shapeColor: '#f59e0b',
      shapeWidth: 3,
      shapeStyle: 'dotted',
    });
    expect(store.toolOption('line', 'snapAngle15')).toBe(true);
    expect(store.toolOption('line', 'connectLines')).toBe(true);
    expect(store.toolSettings.textColor).toBe('#7c3aed');
    expect(store.toolSettings.textBgColor).toBe('#ede9fe');
    expect(store.toolSettings.fontSize).toBe(22);
    expect(store.toolSettings.fontFamily).toBe('serif');
    expect(store.toolSettings.textAlign).toBe('center');
    expect(store.toolSettings.noteColor).toBe('#bbf7d0');
    expect(store.toolSettings.noteTextColor).toBe('#065f46');
    expect(store.toolSettings.noteFontSize).toBe(18);
    expect(store.toolSettings.noteAuthor).toBe('Tab A Author');
    expect(store.toolSettings.linkColor).toBe('#dc2626');
    expect(store.toolSettings.linkStyle).toBe('pill');
    expect(store.toolSettings.linkFontSize).toBe(14);
    expect(store.toolSettings.latexColor).toBe('#0f766e');
    expect(store.toolSettings.latexFontSize).toBe(28);
    expect(store.toolSettings.latexDisplayMode).toBe(false);
    expect(store.toolSettings.stampPreset).toBe('CONFIDENTIAL');
    expect(store.toolSettings.measureMode).toBe('measure-area');
    expect(store.toolSettings.measureUnit).toBe('cm');
    expect(store.toolSettings.measureScale).toBe(2.5);

    // Mutating Tab A's nested objects must never mutate Tab B's stored state
    store.switchDocumentTab(docB.id);
    expect(store.activeTool).toBe('rectangle');
    expect(store.getShapeToolSettings('rectangle').shapeColor).toBe('#111827');
    expect(store.toolOption('line', 'snapAngle15')).toBe(false);
    expect(store.toolSettings.noteAuthor).toBe('Tab B Author');
    expect(store.toolSettings.stampPreset).toBe('VOID');
  });

  it('handles multiple views of the same PDF and read-only restrictions without resetting the editable tab to Select', () => {
    const editable = makeDoc('shared-pdf');
    const readOnly1 = makeDoc('readonly:shared-pdf:1', { readOnly: true, sourceDocId: editable.id });
    const readOnly2 = makeDoc('readonly:shared-pdf:2', { readOnly: true, sourceDocId: editable.id });

    store.setActiveDocument(editable);
    store.setActiveTool('pen');
    store.updateToolSettings({ penColor: '#059669', penWidth: 6 });

    // Open Read-Only view 1: restricted to select/hand, defaults to select
    store.setActiveDocument(readOnly1);
    expect(store.activeTool).toBe('select');
    store.setActiveTool('pen'); // rejected on read-only tab
    expect(store.activeTool).toBe('select');
    store.setActiveTool('hand'); // allowed on read-only tab
    expect(store.activeTool).toBe('hand');

    // Open Read-Only view 2 of the same PDF: independently defaults to select
    store.setActiveDocument(readOnly2);
    expect(store.activeTool).toBe('select');

    // Return to editable tab: must restore Pen (#059669, width 6), NOT stay stuck on Select!
    store.switchDocumentTab(editable.id);
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.penColor).toBe('#059669');
    expect(store.toolSettings.penWidth).toBe(6);

    // Return to read-only view 1: must restore Hand; read-only view 2 must stay Select
    store.switchDocumentTab(readOnly1.id);
    expect(store.activeTool).toBe('hand');
    store.switchDocumentTab(readOnly2.id);
    expect(store.activeTool).toBe('select');
  });

  it('releases temporary tool state on tab close and restores clean defaults when reopened', () => {
    const docA = makeDoc('close-reopen-a');
    const docB = makeDoc('close-reopen-b');

    store.setActiveDocument(docA);
    store.setActiveTool('eraser');
    store.updateToolSettings({ penColor: '#dc2626', penWidth: 11, eraserWidth: 64 });

    store.setActiveDocument(docB);
    store.setActiveTool('highlighter');
    store.updateToolSettings({ highlighterColor: '#86efac', highlighterWidth: 30 });

    // Close Tab B -> activates Tab A and restores Tab A's state; Tab B state is released
    store.closeDocumentTab(docB.id);
    expect(store.activeDocument?.id).toBe(docA.id);
    expect(store.activeTool).toBe('eraser');
    expect(store.toolSettings.penColor).toBe('#dc2626');
    expect(store.toolSettings.eraserWidth).toBe(64);

    // Reopen docB with the same ID: must start with clean defaults, NOT previous closed tab's highlighter
    store.setActiveDocument(makeDoc('close-reopen-b'));
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.highlighterColor).toBe('#fef08a');
    expect(store.toolSettings.highlighterWidth).toBe(20);
    store.closeDocumentTab('close-reopen-b');

    // Close Tab A -> state released, live store resets to clean defaults
    store.closeDocumentTab(docA.id);
    expect(store.activeDocument).toBeNull();

    // Reopen docA with the same ID: must start with clean defaults, NOT previous closed tab's red pen / eraser
    const docAReopened = makeDoc('close-reopen-a');
    store.setActiveDocument(docAReopened);
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.penColor).toBe('#4f46e5');
    expect(store.toolSettings.penWidth).toBe(3);
    expect(store.toolSettings.eraserWidth).toBe(24);
  });

  it('respects fresh toolbar layout defaults when pen is hidden', () => {
    store.resetToolbarLayout();
    const docFresh = makeDoc('fresh-layout');
    store.setActiveDocument(docFresh);
    expect(store.activeTool).toBe('hand');
  });

  it('keeps global preferences (palettes, app settings, hardware input prefs) global across tabs', () => {
    const docA = makeDoc('global-a');
    const docB = makeDoc('global-b');

    store.setActiveDocument(docA);
    store.updateAppSettings({ customPalette: ['#123456'], theme: 'dark' });
    store.updateToolSettings({
      palmRejectionEnabled: false,
      stylusInvertedEraserEnabled: false,
      touchPanEnabled: false,
      spacebarBehavior: 'hold-hand',
      penColor: '#123456',
    });

    store.setActiveDocument(docB);
    expect(store.appSettings.customPalette).toEqual(['#123456']);
    expect(store.appSettings.theme).toBe('dark');
    expect(store.toolSettings.palmRejectionEnabled).toBe(false);
    expect(store.toolSettings.stylusInvertedEraserEnabled).toBe(false);
    expect(store.toolSettings.touchPanEnabled).toBe(false);
    expect(store.toolSettings.spacebarBehavior).toBe('hold-hand');
    // But per-tab penColor stayed at default!
    expect(store.toolSettings.penColor).toBe('#4f46e5');
  });

  it('retains custom toolbar slot selection per tab and recovers cleanly if the slot is deleted', () => {
    const docA = makeDoc('slot-a');
    const docB = makeDoc('slot-b');

    const slot = store.addCustomToolbarSlot('pen', {
      label: 'Crimson Marker',
      settings: { penColor: '#991b1b', penWidth: 7, penOpacity: 0.85 },
    });

    store.setActiveDocument(docA);
    store.setActiveTool('pen');
    store.updateToolSettings({ penColor: '#2563eb', penWidth: 2 });
    store.activateToolbarSlot(slot.id);
    expect(store.activeToolbarSlotId).toBe(slot.id);
    expect(store.toolSettings.penColor).toBe('#991b1b');

    store.setActiveDocument(docB);
    expect(store.activeToolbarSlotId).toBeNull();
    store.setActiveTool('highlighter');

    // Returning to Tab A restores the custom slot active
    store.switchDocumentTab(docA.id);
    expect(store.activeToolbarSlotId).toBe(slot.id);
    expect(store.toolSettings.penColor).toBe('#991b1b');

    // Switch to Tab B, delete the custom slot, then return to Tab A -> safely restores Tab A's built-in pen
    store.switchDocumentTab(docB.id);
    store.removeCustomToolbarSlot(slot.id);
    store.switchDocumentTab(docA.id);
    expect(store.activeToolbarSlotId).toBeNull();
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.penColor).toBe('#2563eb');
    expect(store.toolSettings.penWidth).toBe(2);
  });

  it('does not modify documents or push history entries during tab switches', () => {
    const docA = makeDoc('clean-a');
    const docB = makeDoc('clean-b');

    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    store.setActiveTool('pen');
    store.updateToolSettings({ penColor: '#2563eb', penWidth: 2 });

    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    store.setActiveTool('highlighter');
    store.updateToolSettings({ highlighterColor: '#facc15', highlighterWidth: 28 });

    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    store.switchDocumentTab(docB.id);
    history.switchDocument(docB.id);

    expect(docA.lastModifiedAt).toBe(1000);
    expect(docB.lastModifiedAt).toBe(1000);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
  });

  it('produces actual drawn annotations matching each restored tab configuration via PointerHandler', () => {
    const raf = (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(performance.now()), 0) as unknown as number;
    const caf = (id: number) => globalThis.clearTimeout(id);
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', caf);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      devicePixelRatio: 1,
    });
    const docA = makeDoc('draw-a');
    const docB = makeDoc('draw-b');
    const docC = makeDoc('draw-c');
    const canvas = makeFakeScratchCanvas();

    // Tab A: Blue Pen width 2, opacity 0.65, soft pressure
    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    store.setActiveTool('pen');
    store.updateToolSettings({
      penColor: '#2563eb',
      penWidth: 2,
      penOpacity: 0.65,
      penMode: 'pressure',
      pressureCurve: 'soft',
      pressureStrength: 'strong',
    });

    // Tab B: Red Pen width 5, opacity 0.9, basic mode
    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    store.setActiveTool('pen');
    store.updateToolSettings({
      penColor: '#ef4444',
      penWidth: 5,
      penOpacity: 0.9,
      penMode: 'basic',
    });

    // Tab C: Yellow Highlighter width 30, opacity 0.5
    store.setActiveDocument(docC);
    history.switchDocument(docC.id);
    store.setActiveTool('highlighter');
    store.updateToolSettings({
      highlighterColor: '#facc15',
      highlighterWidth: 30,
      highlighterOpacity: 0.5,
    });

    // Switch back to Tab A and actually draw with PointerHandler
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    drawStrokeWithPointerHandler(canvas);
    const penA = docA.annotations[0]?.[0] as PenAnnotation | undefined;
    expect(penA?.type).toBe('pen');
    expect(penA?.color).toBe('#2563eb');
    expect(penA?.strokeWidth).toBe(2);
    expect(penA?.opacity).toBe(0.65);
    expect(penA?.penMode).toBe('pressure');
    expect(penA?.pressureCurve).toBe('soft');
    expect(penA?.pressureStrength).toBe('strong');

    // Switch to Tab B and draw
    store.switchDocumentTab(docB.id);
    history.switchDocument(docB.id);
    drawStrokeWithPointerHandler(canvas);
    const penB = docB.annotations[0]?.[0] as PenAnnotation | undefined;
    expect(penB?.type).toBe('pen');
    expect(penB?.color).toBe('#ef4444');
    expect(penB?.strokeWidth).toBe(5);
    expect(penB?.opacity).toBe(0.9);
    expect(penB?.penMode).toBe('basic');

    // Switch to Tab C and draw
    store.switchDocumentTab(docC.id);
    history.switchDocument(docC.id);
    drawStrokeWithPointerHandler(canvas);
    const hlC = docC.annotations[0]?.[0] as HighlighterAnnotation | undefined;
    expect(hlC?.type).toBe('highlighter');
    expect(hlC?.color).toBe('rgba(250, 204, 21, 0.5)');
    expect(hlC?.strokeWidth).toBe(30);
    expect(hlC?.opacity).toBe(0.5);

    // Also verify a shape tool draw after restoration
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    store.setActiveTool('rectangle');
    store.updateShapeToolSettings('rectangle', { shapeColor: '#059669', shapeWidth: 4, shapeCornerRadius: 8 });
    store.switchDocumentTab(docB.id);
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    drawStrokeWithPointerHandler(canvas);
    const rectA = docA.annotations[0]?.[1] as ShapeAnnotation | undefined;
    expect(rectA?.type).toBe('rectangle');
    expect(rectA?.strokeColor).toBe('#059669');
    expect(rectA?.strokeWidth).toBe(4);
    expect(rectA?.cornerRadius).toBe(8);
  });

  it('keeps custom toolbar slot working configurations independent per tab while preserving shared preset definitions', () => {
    const docA = makeDoc('slot-indep-a');
    const docB = makeDoc('slot-indep-b');

    const slotX = store.addCustomToolbarSlot('pen', {
      label: 'Pen Slot X',
      settings: { penColor: '#10b981', penWidth: 4, penOpacity: 1 },
    });

    // Tab A activates custom pen slot X and adjusts it to blue, width 2
    store.setActiveDocument(docA);
    store.activateToolbarSlot(slotX.id);
    expect(store.toolSettings.penColor).toBe('#10b981');
    expect(store.toolSettings.penWidth).toBe(4);
    store.updateToolSettings({ penColor: '#2563eb', penWidth: 2, penOpacity: 0.75 });
    expect(store.toolSettings.penColor).toBe('#2563eb');
    expect(store.toolSettings.penWidth).toBe(2);
    // Shared preset definition must remain untouched!
    expect(store.getCustomToolbarSlot(slotX.id)?.settings.penColor).toBe('#10b981');
    expect(store.getCustomToolbarSlot(slotX.id)?.settings.penWidth).toBe(4);
    // Effective slot for Tab A reflects Tab A's working overrides
    expect(store.getEffectiveCustomToolbarSlot(slotX.id)?.settings.penColor).toBe('#2563eb');
    expect(store.getEffectiveCustomToolbarSlot(slotX.id)?.settings.penWidth).toBe(2);

    // Tab B activates the SAME custom pen slot X -> starts from shared preset, changes to red, width 8
    store.setActiveDocument(docB);
    store.activateToolbarSlot(slotX.id);
    expect(store.toolSettings.penColor).toBe('#10b981');
    expect(store.toolSettings.penWidth).toBe(4);
    store.updateToolSettings({ penColor: '#ef4444', penWidth: 8, penOpacity: 0.95 });
    expect(store.toolSettings.penColor).toBe('#ef4444');
    expect(store.toolSettings.penWidth).toBe(8);
    expect(store.getCustomToolbarSlot(slotX.id)?.settings.penColor).toBe('#10b981');

    // Return to Tab A -> Tab A MUST retain blue, width 2
    store.switchDocumentTab(docA.id);
    expect(store.activeToolbarSlotId).toBe(slotX.id);
    expect(store.toolSettings.penColor).toBe('#2563eb');
    expect(store.toolSettings.penWidth).toBe(2);
    expect(store.toolSettings.penOpacity).toBe(0.75);

    // Inactive custom slot retention on Tab A: switch away to highlighter, visit Tab B, return, re-activate slot X
    store.setActiveTool('highlighter');
    store.switchDocumentTab(docB.id);
    expect(store.activeToolbarSlotId).toBe(slotX.id);
    expect(store.toolSettings.penColor).toBe('#ef4444');
    expect(store.toolSettings.penWidth).toBe(8);
    store.switchDocumentTab(docA.id);
    expect(store.activeTool).toBe('highlighter');
    store.activateToolbarSlot(slotX.id);
    expect(store.toolSettings.penColor).toBe('#2563eb');
    expect(store.toolSettings.penWidth).toBe(2);

    // Intentional shared preset editing via updateCustomToolbarSlot updates global definition & active slot
    store.updateCustomToolbarSlot(slotX.id, { settings: { penColor: '#7c3aed', penWidth: 6 } });
    expect(store.getCustomToolbarSlot(slotX.id)?.settings.penColor).toBe('#7c3aed');
    expect(store.toolSettings.penColor).toBe('#7c3aed');
    expect(store.toolSettings.penWidth).toBe(6);

    // Toolbar profile switch away & back recovers cleanly without leaking stale slots
    store.cloneToolbarProfile('Profile 2');
    store.switchToolbarProfile('Default');
    store.removeCustomToolbarSlot(slotX.id);
    store.switchDocumentTab(docB.id);
    expect(store.activeToolbarSlotId).toBeNull();
    expect(store.activeTool).toBe('pen');
    expect(store.toolSettings.penColor).toBe('#4f46e5');
    // Clean up cloned profile
    store.switchToolbarProfile('Profile 2', true);
    store.renameToolbarProfile('Default');
  });

  it('reconciles explicit shared preset edits with per-tab local overrides for pen, shape options, and measurement modes, and isolates cloned toolbar profiles', () => {
    const docA = makeDoc('reconcile-a');
    const docB = makeDoc('reconcile-b');

    // 1. Exact pen reproduction: shared preset edited while Tab A is in the background
    const penSlot = store.addCustomToolbarSlot('pen', {
      label: 'Pen X',
      settings: { penColor: '#111111', penWidth: 4 },
    });
    const lineSlot = store.addCustomToolbarSlot('line', {
      label: 'Line X',
      settings: { shapeColor: '#111111', shapeWidth: 3 },
      options: { snapAngle15: false, connectLines: false },
    });
    const measureSlot = store.addCustomToolbarSlot('measure-distance', {
      label: 'Measure X',
      settings: { measureMode: 'measure-distance', measureUnit: 'mm', measureScale: 1 },
    });

    store.setActiveDocument(docA);
    store.setActiveTool('pen');
    store.updateToolSettings({ penColor: '#059669', penWidth: 9 }); // built-in baseline for Tab A
    store.activateToolbarSlot(penSlot.id);
    store.updateToolSettings({ penWidth: 2 }); // local override ONLY on penWidth

    // Switch to Tab B and explicitly edit shared preset X
    store.setActiveDocument(docB);
    store.updateCustomToolbarSlot(penSlot.id, {
      settings: { penColor: '#ff0000', penWidth: 7 },
    });

    // Return to Tab A: must reconcile #ff0000 from shared preset + retain local penWidth 2
    store.switchDocumentTab(docA.id);
    expect(store.activeToolbarSlotId).toBe(penSlot.id);
    expect(store.toolSettings.penColor).toBe('#ff0000');
    expect(store.toolSettings.penWidth).toBe(2);
    expect(store.getEffectiveCustomToolbarSlot(penSlot.id)?.settings.penColor).toBe('#ff0000');
    expect(store.getEffectiveCustomToolbarSlot(penSlot.id)?.settings.penWidth).toBe(2);
    // Built-in pen snapshot on Tab A must still be preserved
    expect(store.getBuiltinToolSettings().penColor).toBe('#059669');
    expect(store.getBuiltinToolSettings().penWidth).toBe(9);

    // 2. Equivalent reconciliation for shape options (snapAngle15 / connectLines)
    store.activateToolbarSlot(lineSlot.id);
    store.setCustomSlotOption(lineSlot.id, 'snapAngle15', true); // local override ONLY on snapAngle15
    store.switchDocumentTab(docB.id);
    store.updateCustomToolbarSlot(lineSlot.id, {
      settings: { shapeColor: '#2563eb' },
      options: { snapAngle15: false, connectLines: true },
    });
    store.switchDocumentTab(docA.id);
    expect(store.toolSettings.shapeColor).toBe('#2563eb');
    expect(store.toolOption('line', 'snapAngle15')).toBe(true); // local override preserved
    expect(store.toolOption('line', 'connectLines')).toBe(true); // updated shared option reconciled
    expect(store.getEffectiveCustomToolbarSlot(lineSlot.id)?.options?.snapAngle15).toBe(true);
    expect(store.getEffectiveCustomToolbarSlot(lineSlot.id)?.options?.connectLines).toBe(true);

    // 3. Equivalent reconciliation for measurement modes & unit/scale
    store.activateToolbarSlot(measureSlot.id);
    store.updateToolSettings({ measureUnit: 'cm' }); // local override ONLY on measureUnit
    store.switchDocumentTab(docB.id);
    store.updateCustomToolbarSlot(measureSlot.id, {
      settings: { measureMode: 'measure-area', measureUnit: 'm', measureScale: 2.5 },
    });
    store.switchDocumentTab(docA.id);
    expect(store.activeTool).toBe('measure-area');
    expect(store.toolSettings.measureMode).toBe('measure-area');
    expect(store.toolSettings.measureScale).toBe(2.5);
    expect(store.toolSettings.measureUnit).toBe('cm'); // local override preserved

    // 4. Cloned toolbar profile must NOT leak working overrides via matching slot IDs
    store.activateToolbarSlot(penSlot.id);
    store.updateToolSettings({ penColor: '#0ea5e9', penWidth: 1.5 });
    store.switchDocumentTab(docB.id);
    store.cloneToolbarProfile('Cloned Profile');
    // Cloned profile has the exact same penSlot.id; switch back to Default and then to Cloned Profile
    store.switchToolbarProfile('Default');
    store.switchToolbarProfile('Cloned Profile');
    store.switchDocumentTab(docA.id);
    expect(store.activeToolbarSlotId).toBeNull();
    store.activateToolbarSlot(penSlot.id);
    // Must use the cloned profile's preset (#ff0000, 7), NOT the leaked working override (#0ea5e9, 1.5)
    expect(store.toolSettings.penColor).toBe('#ff0000');
    expect(store.toolSettings.penWidth).toBe(7);

    // Clean up cloned profile
    store.switchToolbarProfile('Default', true);
  });

  it('finalizes interrupted eraser, selection drag, and drawing gestures on the outgoing document without cross-document mutation or history corruption', () => {
    const raf = (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(performance.now()), 0) as unknown as number;
    const caf = (id: number) => globalThis.clearTimeout(id);
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', caf);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      devicePixelRatio: 1,
    });

    const makeStroke = (id: string, color: string): PenAnnotation => ({
      id,
      type: 'pen',
      pageIndex: 0,
      layerId: 'layer-default',
      color,
      strokeWidth: 4,
      opacity: 1,
      penMode: 'basic',
      points: [
        { x: 100, y: 100, pressure: 0.5 },
        { x: 140, y: 120, pressure: 0.5 },
        { x: 180, y: 140, pressure: 0.5 },
      ],
      box: { x: 96, y: 96, width: 88, height: 48 },
      createdAt: 1000,
      updatedAt: 1000,
    });

    const canvas = makeFakeScratchCanvas();
    const repaint = vi.fn();

    // 1. Interrupted ERASER session across switchDocumentTab
    const docA = makeDoc('gesture-a');
    const docB = makeDoc('gesture-b');
    docA.annotations[0] = [makeStroke('ann-a', '#2563eb')];
    docB.annotations[0] = [makeStroke('ann-b', '#ef4444')];

    store.setActiveDocument(docA);
    history.switchDocument(docA.id);
    store.setActiveDocument(docB);
    history.switchDocument(docB.id);
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);

    store.setActiveTool('eraser');
    store.updateToolSettings({ eraserMode: 'stroke', eraserWidth: 30 });
    pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 120, 110, 0.5), 0, canvas, repaint);
    pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 140, 120, 0.5), 0, canvas, repaint);
    // Switch tabs MID-GESTURE (no pointerup!)
    store.switchDocumentTab(docB.id);
    history.switchDocument(docB.id);

    // Doc B must be completely untouched and have clean history
    expect(docB.annotations[0].map((a) => a.id)).toEqual(['ann-b']);
    expect(history.canUndo).toBe(false);

    // Doc A's already-erased stroke must be finalized onto Doc A with ONE undoable entry
    expect(docA.annotations[0]).toEqual([]);
    store.switchDocumentTab(docA.id);
    history.switchDocument(docA.id);
    expect(history.canUndo).toBe(true);
    history.undo();
    expect(docA.annotations[0].map((a) => a.id)).toEqual(['ann-a']);
    history.redo();
    expect(docA.annotations[0]).toEqual([]);

    // 2. Interrupted ERASER session across setActiveDocument (new doc, read-only, landing page), closeDocumentTab, closeAllDocumentTabs
    const transitions: Array<{ label: string; run: (src: DocumentSession) => void }> = [
      { label: 'open-another', run: () => store.setActiveDocument(makeDoc('gesture-open-new')) },
      { label: 'read-only', run: (src) => store.setActiveDocument(makeDoc(`readonly:${src.id}`, { readOnly: true, sourceDocId: src.id })) },
      { label: 'landing-page', run: () => store.setActiveDocument(null) },
      { label: 'close-active', run: (src) => store.closeDocumentTab(src.id) },
      { label: 'close-all', run: () => store.closeAllDocumentTabs() },
    ];
    for (const t of transitions) {
      const src = makeDoc(`trans-src-${t.label}`);
      const bystander = makeDoc(`trans-bystander-${t.label}`);
      src.annotations[0] = [makeStroke(`s-${t.label}`, '#2563eb')];
      bystander.annotations[0] = [makeStroke(`b-${t.label}`, '#ef4444')];
      store.setActiveDocument(bystander);
      history.switchDocument(bystander.id);
      store.setActiveDocument(src);
      history.switchDocument(src.id);
      store.setActiveTool('eraser');
      store.updateToolSettings({ eraserMode: 'stroke', eraserWidth: 30 });
      pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 120, 110, 0.5), 0, canvas, repaint);
      pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 140, 120, 0.5), 0, canvas, repaint);
      t.run(src);
      expect(bystander.annotations[0].map((a) => a.id)).toEqual([`b-${t.label}`]);
      expect(src.annotations[0]).toEqual([]);
      store.closeAllDocumentTabs();
    }

    // 3. Interrupted SELECTION DRAG mid-move on tab switch
    const selA = makeDoc('sel-drag-a');
    const selB = makeDoc('sel-drag-b');
    selA.annotations[0] = [makeStroke('sel-ann-a', '#2563eb')];
    selB.annotations[0] = [makeStroke('sel-ann-b', '#ef4444')];
    const origBoxB = { ...selB.annotations[0][0].box };
    const origBoxA = { ...selA.annotations[0][0].box };

    store.setActiveDocument(selB);
    history.switchDocument(selB.id);
    store.setActiveDocument(selA);
    history.switchDocument(selA.id);
    store.setActiveTool('select');
    store.selectAnnotation('sel-ann-a');
    pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 140, 120, 0.5), 0, canvas, repaint);
    pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 190, 160, 0.5), 0, canvas, repaint);
    // Switch to selB mid-drag
    store.switchDocumentTab(selB.id);
    history.switchDocument(selB.id);

    // selB untouched, clean history
    expect(selB.annotations[0][0].box).toEqual(origBoxB);
    expect(history.canUndo).toBe(false);
    // selA moved cleanly & undoable
    expect(selA.annotations[0][0].box.x).toBeGreaterThan(origBoxA.x + 30);
    store.switchDocumentTab(selA.id);
    history.switchDocument(selA.id);
    expect(history.canUndo).toBe(true);
    history.undo();
    expect(selA.annotations[0][0].box.x).toBeCloseTo(origBoxA.x, 1);

    // 4. Interrupted PEN DRAWING gesture mid-stroke on tab switch -> cleanly cancelled, zero mutation on either doc
    const penA = makeDoc('pen-mid-a');
    const penB = makeDoc('pen-mid-b');
    store.setActiveDocument(penB);
    history.switchDocument(penB.id);
    store.setActiveDocument(penA);
    history.switchDocument(penA.id);
    store.setActiveTool('pen');
    pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 100, 100, 0.5), 0, canvas, repaint);
    pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 150, 130, 0.7), 0, canvas, repaint);
    store.switchDocumentTab(penB.id);
    history.switchDocument(penB.id);
    expect(penA.annotations[0] ?? []).toEqual([]);
    expect(penB.annotations[0] ?? []).toEqual([]);
    expect(history.canUndo).toBe(false);
    store.switchDocumentTab(penA.id);
    history.switchDocument(penA.id);
    expect(history.canUndo).toBe(false);
  });

  it('restores persistent tool (including custom slots and text-only selection) when switching tabs mid-Space hold-hand override', () => {
    const docA = makeDoc('space-a');
    const docB = makeDoc('space-b');
    const slot = store.addCustomToolbarSlot('pen', {
      label: 'Blue Fine',
      settings: { penColor: '#1d4ed8', penWidth: 2 },
    });

    // Mirror main.ts's pre-document-change Space hold-hand controller via onBeforeDocumentChange
    let spacePrevTool: ReturnType<typeof store.activeTool.toString> | null = null;
    let spacePrevSlotId: string | null = null;
    let spacePrevTextOnly = false;
    let spaceHoldActive = false;

    const unsub = store.onBeforeDocumentChange(() => {
      const wasHold = spaceHoldActive;
      const prevTool = spacePrevTool as typeof store.activeTool | null;
      const prevSlotId = spacePrevSlotId;
      const prevTextOnly = spacePrevTextOnly;
      spaceHoldActive = false;
      spacePrevTool = null;
      spacePrevSlotId = null;
      spacePrevTextOnly = false;
      if (wasHold && prevTool && store.activeTool === 'hand') {
        if (prevSlotId && store.getCustomToolbarSlot(prevSlotId)) {
          store.activateToolbarSlot(prevSlotId);
        } else {
          store.setActiveTool(prevTool, prevTextOnly);
        }
      }
    });

    try {
      store.setActiveDocument(docA);
      store.updateToolSettings({ spacebarBehavior: 'hold-hand' });
      store.activateToolbarSlot(slot.id);
      store.updateToolSettings({ penColor: '#0284c7', penWidth: 1.5 });

      // Simulate Space keydown (hold-hand)
      spacePrevTool = store.activeTool;
      spacePrevSlotId = store.activeToolbarSlotId;
      spacePrevTextOnly = store.textOnlySelection;
      spaceHoldActive = true;
      store.setActiveTool('hand');
      expect(store.activeTool).toBe('hand');

      // Switch to Tab B while holding Space
      store.setActiveDocument(docB);
      store.setActiveTool('highlighter');
      // Stale keyup on Tab B must do nothing because hold state was cleared
      expect(spaceHoldActive).toBe(false);
      expect(spacePrevTool).toBeNull();
      expect(store.activeTool).toBe('highlighter');

      // Return to Tab A -> MUST have retained custom slot + per-tab blue/1.5, NOT 'hand'
      store.switchDocumentTab(docA.id);
      expect(store.activeToolbarSlotId).toBe(slot.id);
      expect(store.activeTool).toBe('pen');
      expect(store.toolSettings.penColor).toBe('#0284c7');
      expect(store.toolSettings.penWidth).toBe(1.5);

      // Now test text-only selection with Space hold-hand across tab switch
      store.setActiveTool('select', true);
      expect(store.textOnlySelection).toBe(true);
      spacePrevTool = store.activeTool;
      spacePrevSlotId = store.activeToolbarSlotId;
      spacePrevTextOnly = store.textOnlySelection;
      spaceHoldActive = true;
      store.setActiveTool('hand');
      store.switchDocumentTab(docB.id);
      store.switchDocumentTab(docA.id);
      expect(store.activeTool).toBe('select');
      expect(store.textOnlySelection).toBe(true);
    } finally {
      unsub();
    }
  });

  it('does not append trailing lift-off pointermove or coalesced samples after contact ends', () => {
    const raf = (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(performance.now()), 0) as unknown as number;
    const caf = (id: number) => globalThis.clearTimeout(id);
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', caf);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      devicePixelRatio: 1,
    });
    try {
      const doc = makeDoc('doc-tail');
      store.setActiveDocument(doc);
      store.setActiveTool('pen');
      store.updateToolSettings({ penMode: 'pressure', strokeSmoothing: 'none' });
      const canvas = makeFakeScratchCanvas();
      const repaint = vi.fn();

      // Case 1: coalesced batch where first sample is in-contact and trailing sample has buttons=0 / pressure=0
      pointerHandler.handlePointerDown(fakePointerEvent('pointerdown', 100, 100, 0.5), 0, canvas, repaint);
      const mixedMove = Object.assign(fakePointerEvent('pointermove', 240, 100, 0), {
        buttons: 0,
        getCoalescedEvents: () => [
          fakePointerEvent('pointermove', 160, 100, 0.6),
          Object.assign(fakePointerEvent('pointermove', 240, 100, 0), { buttons: 0 }),
        ],
      }) as PointerEvent;
      pointerHandler.handlePointerMove(mixedMove, 0, canvas, repaint);
      // Case 2: stylus move with buttons still 1 but pressure dropped to 0 on lift-off
      pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 280, 100, 0), 0, canvas, repaint);
      // The driver can send another positive reading before the final pointerup.
      pointerHandler.handlePointerMove(fakePointerEvent('pointermove', 300, 100, 0.2), 0, canvas, repaint);
      pointerHandler.handlePointerUp(fakePointerEvent('pointerup', 300, 100, 0), 0, canvas, repaint);

      const anns = store.activeDocument!.annotations[0];
      expect(anns.length).toBe(1);
      const penAnn = anns[0] as any;
      expect(penAnn.type).toBe('pen');
      const lastPt = penAnn.points[penAnn.points.length - 1];
      expect(lastPt.x).toBeCloseTo(160, 1);
      expect(lastPt.x).toBeLessThan(180);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Toolbar restart preferences', () => {
  const Store = store.constructor as new () => typeof store;
  beforeEach(() => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', { localStorage: storage });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('merges independent tab edits and restores order, hidden tools and the selected tool', () => {
    const first = new Store();
    first.setToolbarHidden(['eraser', 'lasso']);
    first.setToolbarOrder(['hand', 'highlighter', 'pen']);
    first.setActiveDocument(makeDoc('a'));
    first.setActiveTool('pen');
    first.updateToolSettings({ penWidth: 7, penColor: '#123456' });
    first.updateShapeToolSettings('rectangle', { shapeWidth: 9 });
    first.setActiveDocument(makeDoc('b'));
    first.setActiveTool('highlighter');
    first.updateToolSettings({ highlighterWidth: 33 });
    first.updateShapeToolSettings('ellipse', { shapeWidth: 4 });
    const next = new Store();
    next.setActiveDocument(makeDoc('b'));
    expect(next.activeTool).toBe('highlighter');
    expect(next.toolbarLayout).toEqual(first.toolbarLayout);
    expect(next.toolSettings).toMatchObject({ penWidth: 7, penColor: '#123456', highlighterWidth: 33 });
    expect(next.getShapeToolSettings('rectangle').shapeWidth).toBe(9);
    expect(next.getShapeToolSettings('ellipse').shapeWidth).toBe(4);
  });

  it('restores custom pen, shape and segment edits separately from the built-in tools', () => {
    const first = new Store();
    first.appendToolbarTool('pen');
    first.setActiveDocument(makeDoc('a'));
    first.setActiveTool('pen');
    first.updateToolSettings({ penWidth: 5 });
    const pen = first.addCustomToolbarSlot('pen');
    const line = first.addCustomToolbarSlot('line');
    first.updateShapeToolSettings('line', { shapeWidth: 8 }, line.id);
    first.setCustomSlotOption(line.id, 'snapAngle15', true);
    first.activateToolbarSlot(pen.id);
    first.updateToolSettings({ penWidth: 12 });
    first.updateGuidesSettings({ defaultConnectLines: true });
    first.closeAllDocumentTabs();
    const next = new Store();
    next.setActiveDocument(makeDoc('a'));
    expect(next.activeToolbarSlotId).toBe(pen.id);
    expect(next.toolSettings.penWidth).toBe(12);
    expect(next.getEffectiveCustomToolbarSlot(line.id)).toMatchObject({
      settings: { shapeWidth: 8 }, options: { snapAngle15: true },
    });
    next.setActiveTool('pen');
    expect(next.toolSettings.penWidth).toBe(5);
    next.removeCustomToolbarSlot(pen.id);
    const reopened = new Store();
    reopened.setActiveDocument(makeDoc('a'));
    expect(reopened.getCustomToolbarSlot(pen.id)).toBeUndefined();
    expect(reopened.activeToolbarSlotId).toBeNull();
  });
});
