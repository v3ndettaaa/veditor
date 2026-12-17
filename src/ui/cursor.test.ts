import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeWheelZoomFactor } from '../core/viewport';
import {
  shouldUseFloatingToolCursor,
  buildFloatingToolCursorSpec,
  drawingCursorValue,
  buildDrawingCursorSignature,
  getCursorReapplyEpoch,
  bumpCursorReapplyEpoch,
  resetCursorReapplyEpoch,
  CROSS_CURSOR_PNG_15_DATA_URL,
  CROSS_CURSOR_PNG_15_DATA_URL_ALT
} from './cursor';
import { store } from '../core/store';

function withWindowElectron(enabled: boolean, fn: () => void): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  const prevWindow = g.window;
  g.window = enabled
    ? { __VEDITOR_ELECTRON__: { isElectron: true, platform: 'linux' }, devicePixelRatio: 2 }
    : { devicePixelRatio: 2 };
  try {
    fn();
  } finally {
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
  }
}

describe('computeWheelZoomFactor & floating tool cursors', () => {
  it('keeps exact extension 0.0035 sensitivity on non-Electron', () => {
    const f1 = computeWheelZoomFactor(-10, 0, false);
    const f2 = computeWheelZoomFactor(25, 0, false);
    expect(Math.abs(f1 - Math.exp(10 * 0.0035))).toBeLessThan(1e-12);
    expect(Math.abs(f2 - Math.exp(-25 * 0.0035))).toBeLessThan(1e-12);
  });

  it('on Electron is strictly continuous with no cliff and clamps Wayland spikes', () => {
    const f47 = computeWheelZoomFactor(-47, 0, true);
    const f48 = computeWheelZoomFactor(-48, 0, true);
    const f485 = computeWheelZoomFactor(-48.5, 0, true);
    const f49 = computeWheelZoomFactor(-49, 0, true);

    expect(f47).toBeLessThan(f48);
    expect(f48).toBeLessThan(f485);
    expect(f485).toBeLessThan(f49);
    expect(Math.abs(f48 - Math.exp(48 * 0.0055))).toBeLessThan(1e-12);

    const f50 = computeWheelZoomFactor(-50, 0, true);
    const f160 = computeWheelZoomFactor(-160, 0, true);
    expect(f160).toBe(f50);
    expect(f160).toBeGreaterThan(1.25);
    expect(f160).toBeLessThan(1.35);

    const fOut = computeWheelZoomFactor(160, 0, true);
    expect(fOut).toBe(computeWheelZoomFactor(50, 0, true));
    expect(fOut).toBeGreaterThan(0.72);
    expect(fOut).toBeLessThan(0.8);
  });

  it('uses hardware CSS cursors for normal brush sizes on all platforms, and falls back to floating overlay only when oversized', () => {
    const prevEraserCursor = store.toolSettings.eraserCursor;
    const prevEraserWidth = store.toolSettings.eraserWidth;
    const prevPenWidth = store.toolSettings.penWidth;
    const prevHlCursor = store.toolSettings.highlighterCursor;
    const prevHlWidth = store.toolSettings.highlighterWidth;
    try {
      store.toolSettings.eraserCursor = 'circle';
      store.toolSettings.eraserWidth = 24;
      store.toolSettings.penWidth = 3;
      store.toolSettings.highlighterCursor = 'rectangle';
      store.toolSettings.highlighterWidth = 20;

      withWindowElectron(false, () => {
        // Normal sizes -> hardware CSS cursors (no floating DOM cursor lag)
        expect(shouldUseFloatingToolCursor('eraser', 'pen', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('pen', 'pen', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('pen', 'circle', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('highlighter', 'pen', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('rectangle', 'pen', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('select', 'pen', false, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('hand', 'pen', false, 1.0)).toBe(false);
        expect(drawingCursorValue('pen', 'pen', 1.0).startsWith('url("data:image/svg+xml,')).toBe(true);
        expect(drawingCursorValue('eraser', 'pen', 1.0).startsWith('url("data:image/svg+xml,')).toBe(true);

        // Oversized eraser (> effectiveMaxCssCursorPx() - 6 = 58px at dpr=2) -> floating overlay
        expect(shouldUseFloatingToolCursor('eraser', 'pen', false, 3.0)).toBe(true);
        expect(drawingCursorValue('eraser', 'pen', 3.0)).toBe('none');
        const eraserSpec = buildFloatingToolCursorSpec('eraser', 'pen', 3.0, false);
        expect(eraserSpec).not.toBeNull();
        expect(eraserSpec!.svg).toContain('<circle');
        expect(eraserSpec!.sig.startsWith('eraser|circle|')).toBe(true);

        // Crosshair eraser stays hardware even at high zoom
        store.toolSettings.eraserCursor = 'crosshair';
        expect(shouldUseFloatingToolCursor('eraser', 'pen', false, 3.0)).toBe(false);
      });
    } finally {
      store.toolSettings.eraserCursor = prevEraserCursor;
      store.toolSettings.eraserWidth = prevEraserWidth;
      store.toolSettings.penWidth = prevPenWidth;
      store.toolSettings.highlighterCursor = prevHlCursor;
      store.toolSettings.highlighterWidth = prevHlWidth;
    }
  });

  it('uses hardware CSS cursors on Linux Electron for normal sizes (0ms tracking) and floating overlay when oversized', () => {
    const prevEraserCursor = store.toolSettings.eraserCursor;
    const prevEraserWidth = store.toolSettings.eraserWidth;
    const prevPenWidth = store.toolSettings.penWidth;
    const prevHlCursor = store.toolSettings.highlighterCursor;
    const prevHlWidth = store.toolSettings.highlighterWidth;
    try {
      store.toolSettings.eraserCursor = 'circle';
      store.toolSettings.eraserWidth = 24;
      store.toolSettings.penWidth = 3;
      store.toolSettings.highlighterCursor = 'rectangle';
      store.toolSettings.highlighterWidth = 20;

      withWindowElectron(true, () => {
        expect(shouldUseFloatingToolCursor('pen', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('pen', 'circle', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('pen', 'crosshair', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('highlighter', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('eraser', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('rectangle', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('text', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('select', 'pen', true, 1.0)).toBe(false);
        expect(shouldUseFloatingToolCursor('hand', 'pen', true, 1.0)).toBe(false);

        expect(drawingCursorValue('pen', 'pen', 1.0).startsWith('url("data:image/')).toBe(true);
        expect(drawingCursorValue('highlighter', 'pen', 1.0).startsWith('url("data:image/')).toBe(true);
        expect(drawingCursorValue('eraser', 'pen', 1.0).startsWith('url("data:image/')).toBe(true);
        expect(drawingCursorValue('rectangle', 'pen', 1.0).startsWith('url("data:image/')).toBe(true);
        expect(drawingCursorValue('polygon', 'pen', 1.0).startsWith('url("data:image/')).toBe(true);
        expect(drawingCursorValue('select', 'pen', 1.0)).toBe('default');
        expect(drawingCursorValue('hand', 'pen', 1.0)).toBe('grab');

        // Oversized highlighter & pen circle fall back to floating overlay
        store.toolSettings.penWidth = 40;
        expect(shouldUseFloatingToolCursor('pen', 'circle', true, 2.0)).toBe(true);
        const penCircleSpec = buildFloatingToolCursorSpec('pen', 'circle', 2.0, true);
        expect(penCircleSpec).not.toBeNull();
        expect(penCircleSpec!.svg).toContain('<circle');

        store.toolSettings.highlighterWidth = 40;
        expect(shouldUseFloatingToolCursor('highlighter', 'pen', true, 2.0)).toBe(true);
        const hlSpec = buildFloatingToolCursorSpec('highlighter', 'pen', 2.0, true);
        expect(hlSpec).not.toBeNull();
        expect(hlSpec!.svg).toContain('<rect');
      });
    } finally {
      store.toolSettings.eraserCursor = prevEraserCursor;
      store.toolSettings.eraserWidth = prevEraserWidth;
      store.toolSettings.penWidth = prevPenWidth;
      store.toolSettings.highlighterCursor = prevHlCursor;
      store.toolSettings.highlighterWidth = prevHlWidth;
    }
  });

  it('uses synchronous 15x15 Windows Pen PNG data URL cursor with (7, 7) hotspot for Cross option on web, Windows Tauri, and Windows Electron', () => {
    const prevEraserCursor = store.toolSettings.eraserCursor;
    const prevHlCursor = store.toolSettings.highlighterCursor;
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const prevWindow = g.window;
    try {
      store.toolSettings.eraserCursor = 'crosshair';
      store.toolSettings.highlighterCursor = 'crosshair';

      const expected = `url("${CROSS_CURSOR_PNG_15_DATA_URL}") 7 7, crosshair`;

      withWindowElectron(false, () => {
        expect(drawingCursorValue('pen', 'crosshair', 1.0)).toBe(expected);
        expect(drawingCursorValue('highlighter', 'pen', 1.0)).toBe(expected);
        expect(drawingCursorValue('eraser', 'pen', 1.0)).toBe(expected);
        // Other custom cursors remain intact
        expect(drawingCursorValue('pen', 'pen', 1.0).startsWith('url("data:image/svg+xml,')).toBe(true);
        expect(drawingCursorValue('pen', 'pen', 1.0)).not.toBe(expected);
      });

      g.window = { __TAURI_INTERNALS__: {}, devicePixelRatio: 1.5 };
      expect(shouldUseFloatingToolCursor('pen', 'crosshair', false)).toBe(false);
      expect(drawingCursorValue('pen', 'crosshair', 1.0)).toBe(expected);
      expect(drawingCursorValue('highlighter', 'pen', 1.0)).toBe(expected);
      expect(drawingCursorValue('eraser', 'pen', 1.0)).toBe(expected);

      g.window = { __VEDITOR_ELECTRON__: { isElectron: true, platform: 'win32' }, devicePixelRatio: 2 };
      expect(shouldUseFloatingToolCursor('pen', 'crosshair', true)).toBe(false);
      expect(shouldUseFloatingToolCursor('highlighter', 'pen', true)).toBe(false);
      expect(shouldUseFloatingToolCursor('eraser', 'pen', true)).toBe(false);
      expect(drawingCursorValue('pen', 'crosshair', 1.0)).toBe(expected);
      expect(drawingCursorValue('highlighter', 'pen', 1.0)).toBe(expected);
      expect(drawingCursorValue('eraser', 'pen', 1.0)).toBe(expected);
    } finally {
      store.toolSettings.eraserCursor = prevEraserCursor;
      store.toolSettings.highlighterCursor = prevHlCursor;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it('uses low translucent fill opacity for highlighter rectangle, slanted chisel polygon, and dot cursors', () => {
    const prevHlCursor = store.toolSettings.highlighterCursor;
    const prevHlTip = store.toolSettings.highlighterTipShape;
    const prevHlOpacity = store.toolSettings.highlighterOpacity;
    const prevHlWidth = store.toolSettings.highlighterWidth;
    try {
      store.toolSettings.highlighterOpacity = 0.45;
      store.toolSettings.highlighterWidth = 40;

      withWindowElectron(true, () => {
        store.toolSettings.highlighterCursor = 'rectangle';
        store.toolSettings.highlighterTipShape = 'round';
        const rectSpec = buildFloatingToolCursorSpec('highlighter', 'pen', 2.0, true);
        expect(rectSpec).not.toBeNull();
        expect(rectSpec!.svg).toContain('<rect');
        const rectMatch = rectSpec!.svg.match(/fill-opacity="([0-9.]+)"/);
        expect(rectMatch).not.toBeNull();
        expect(parseFloat(rectMatch![1])).toBeLessThanOrEqual(0.2);

        store.toolSettings.highlighterCursor = 'chisel';
        store.toolSettings.highlighterTipShape = 'chisel';
        const chiselSpec = buildFloatingToolCursorSpec('highlighter', 'pen', 2.0, true);
        expect(chiselSpec).not.toBeNull();
        expect(chiselSpec!.svg).toContain('<polygon');
        expect(chiselSpec!.svg).not.toContain('<rect');
        const chiselMatch = chiselSpec!.svg.match(/fill-opacity="([0-9.]+)"/);
        expect(chiselMatch).not.toBeNull();
        expect(parseFloat(chiselMatch![1])).toBeLessThanOrEqual(0.2);

        store.toolSettings.highlighterCursor = 'dot';
        const dotSpec = buildFloatingToolCursorSpec('highlighter', 'pen', 2.0, true);
        expect(dotSpec).not.toBeNull();
        const dotMatch = dotSpec!.svg.match(/fill-opacity="([0-9.]+)"/);
        expect(dotMatch).not.toBeNull();
        expect(parseFloat(dotMatch![1])).toBeLessThanOrEqual(0.2);
      });
    } finally {
      store.toolSettings.highlighterCursor = prevHlCursor;
      store.toolSettings.highlighterTipShape = prevHlTip;
      store.toolSettings.highlighterOpacity = prevHlOpacity;
      store.toolSettings.highlighterWidth = prevHlWidth;
    }
  });

  it('alternates cursor reapply epoch 0 <-> 1 with valid distinct CSS cursor URLs and signatures', () => {
    const prevHlCursor = store.toolSettings.highlighterCursor;
    const prevEraserCursor = store.toolSettings.eraserCursor;
    try {
      resetCursorReapplyEpoch();
      expect(getCursorReapplyEpoch()).toBe(0);

      // Verify CROSS_CURSOR_PNG_15_DATA_URL_ALT is a valid 15x15 RGBA PNG differing only at pixel (0,0) alpha=1
      const decodePng = (dataUrl: string) => {
        const b64 = dataUrl.replace(/^data:image\/png;base64,/, '');
        const buf = Buffer.from(b64, 'base64');
        let pos = 8;
        let w = 0;
        let h = 0;
        const idats: Buffer[] = [];
        while (pos < buf.length) {
          const len = buf.readUInt32BE(pos);
          const type = buf.toString('ascii', pos + 4, pos + 8);
          const data = buf.subarray(pos + 8, pos + 8 + len);
          if (type === 'IHDR') {
            w = data.readUInt32BE(0);
            h = data.readUInt32BE(4);
          } else if (type === 'IDAT') {
            idats.push(data);
          }
          pos += 12 + len;
        }
        return { w, h, raw: zlib.inflateSync(Buffer.concat(idats)) };
      };
      const origPng = decodePng(CROSS_CURSOR_PNG_15_DATA_URL);
      const altPng = decodePng(CROSS_CURSOR_PNG_15_DATA_URL_ALT);
      expect(altPng.w).toBe(15);
      expect(altPng.h).toBe(15);
      expect(altPng.raw.length).toBe(origPng.raw.length);
      let diffCount = 0;
      for (let i = 0; i < origPng.raw.length; i++) {
        if (origPng.raw[i] !== altPng.raw[i]) {
          diffCount++;
          expect(i).toBe(4); // row 0 filter byte + R(1)G(2)B(3)A(4) -> pixel (0,0) alpha
          expect(altPng.raw[i]).toBe(1);
        }
      }
      expect(diffCount).toBe(1);

      store.toolSettings.highlighterCursor = 'rectangle';
      store.toolSettings.eraserCursor = 'circle';

      const sig0 = buildDrawingCursorSignature('pen', 1.0, store.toolSettings, 'slot-1');
      const pen0 = drawingCursorValue('pen', 'pen', 1.0);
      const cross0 = drawingCursorValue('pen', 'crosshair', 1.0);
      const ring0 = drawingCursorValue('pen', 'circle', 1.0);
      const dot0 = drawingCursorValue('pen', 'dot', 1.0);
      const hl0 = drawingCursorValue('highlighter', 'pen', 1.0);
      const er0 = drawingCursorValue('eraser', 'pen', 1.0);

      expect(bumpCursorReapplyEpoch()).toBe(1);
      expect(getCursorReapplyEpoch()).toBe(1);

      const sig1 = buildDrawingCursorSignature('pen', 1.0, store.toolSettings, 'slot-1');
      const pen1 = drawingCursorValue('pen', 'pen', 1.0);
      const cross1 = drawingCursorValue('pen', 'crosshair', 1.0);
      const ring1 = drawingCursorValue('pen', 'circle', 1.0);
      const dot1 = drawingCursorValue('pen', 'dot', 1.0);
      const hl1 = drawingCursorValue('highlighter', 'pen', 1.0);
      const er1 = drawingCursorValue('eraser', 'pen', 1.0);

      expect(sig1).not.toBe(sig0);
      expect(pen1).not.toBe(pen0);
      expect(cross1).not.toBe(cross0);
      expect(cross1).toBe(`url("${CROSS_CURSOR_PNG_15_DATA_URL_ALT}") 7 7, crosshair`);
      expect(ring1).not.toBe(ring0);
      expect(dot1).not.toBe(dot0);
      expect(hl1).not.toBe(hl0);
      expect(er1).not.toBe(er0);

      // Next bump wraps cleanly back to epoch 0 and exact original cursor values
      expect(bumpCursorReapplyEpoch()).toBe(0);
      expect(drawingCursorValue('pen', 'crosshair', 1.0)).toBe(cross0);
      expect(drawingCursorValue('pen', 'pen', 1.0)).toBe(pen0);
    } finally {
      resetCursorReapplyEpoch();
      store.toolSettings.highlighterCursor = prevHlCursor;
      store.toolSettings.eraserCursor = prevEraserCursor;
    }
  });

  it('wires sticky writing cursor reapplication cleanly in main.ts and pointer-handler.ts', () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../main.ts'), 'utf8');
    const phSrc = fs.readFileSync(path.resolve(__dirname, '../input/pointer-handler.ts'), 'utf8');
    expect(mainSrc).toContain('bumpCursorReapplyEpoch()');
    expect(mainSrc).toContain('this._scrollContainer.style.cursor !== surfaceCursor');
    expect(mainSrc).toContain('pointerTypeSwitched || stylusProximityGap');
    expect(mainSrc).toContain('this._lastWritingPointerType');
    expect(phSrc).toContain('bumpCursorReapplyEpoch()');
  });
});
