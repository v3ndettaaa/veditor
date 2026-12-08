import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  ADAPTIVE_CANVAS_MAX_DIMENSION,
  ADAPTIVE_CANVAS_MAX_PIXELS,
  CHUNK_BASE_ANNOT_MAX_DIMENSION,
  CHUNK_BASE_ANNOT_MAX_PIXELS,
  ELECTRON_CHUNK_BASE_ANNOT_MAX_DIMENSION,
  ELECTRON_CHUNK_BASE_ANNOT_MAX_PIXELS,
  clampRenderMultiplier,
  resolveAdaptiveCanvasDpr,
  resolveAnnotationDpr,
  resolveChunkBaseAnnotationDpr,
  resolveRenderDpr,
  MAX_RENDER_DIMENSION
} from '../src/utils/dpi';

describe('Render DPI helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([1, 1.25, 1.5, 2])('uses at least 2x for annotations at device DPR %s', devicePixelRatio => {
    vi.stubGlobal('window', { devicePixelRatio });
    expect(resolveAnnotationDpr()).toBe(2);
    expect(resolveAnnotationDpr(72)).toBe(2);
  });

  it('keeps annotations at native device DPR despite a lower target DPI', () => {
    vi.stubGlobal('window', { devicePixelRatio: 2.333 });
    expect(resolveAnnotationDpr()).toBeGreaterThanOrEqual(2.333);
    expect(resolveAnnotationDpr(72)).toBe(2.333);
  });

  it('honors a configured target above both 2x and device DPR', () => {
    vi.stubGlobal('window', { devicePixelRatio: 2.5 });
    expect(resolveAnnotationDpr(288)).toBe(4);
    expect(resolveAnnotationDpr(250)).toBeCloseTo(250 / 72, 10);
    expect(resolveRenderDpr(72)).toBe(1);
  });

  it.each([undefined, 0, -72, NaN, Infinity, -Infinity])('falls back safely for invalid target DPI %s', targetDPI => {
    vi.stubGlobal('window', { devicePixelRatio: 3 });
    expect(resolveAnnotationDpr(targetDPI)).toBe(3);
  });

  it('uses 2x when no browser window is available', () => {
    vi.stubGlobal('window', undefined);
    expect(resolveAnnotationDpr()).toBe(2);
  });

  it.each([[4000, 2000], [2000, 4000]])('retains the dimension cap for annotation backing stores of %s by %s', (cssWidth, cssHeight) => {
    vi.stubGlobal('window', { devicePixelRatio: 3 });
    const multiplier = clampRenderMultiplier(cssWidth, cssHeight, resolveAnnotationDpr(288));
    expect(multiplier).toBe(MAX_RENDER_DIMENSION / 4000);
    expect(multiplier).toBeLessThan(2);
    expect(cssWidth * multiplier).toBeLessThanOrEqual(MAX_RENDER_DIMENSION);
    expect(cssHeight * multiplier).toBeLessThanOrEqual(MAX_RENDER_DIMENSION);
    expect(clampRenderMultiplier(612, 792, resolveAnnotationDpr(288))).toBe(4);
  });

  it('maps an explicit target DPI to a backing-store multiplier', () => {
    expect(resolveRenderDpr(72)).toBe(1);
    expect(resolveRenderDpr(144)).toBe(2);
    expect(resolveRenderDpr(150)).toBeCloseTo(150 / 72, 10);
  });

  it('caps extreme backing stores without changing CSS dimensions', () => {
    expect(clampRenderMultiplier(612, 792, 12)).toBeLessThan(12);
    expect(792 * clampRenderMultiplier(612, 792, 12)).toBeLessThanOrEqual(MAX_RENDER_DIMENSION);
    expect(clampRenderMultiplier(612, 792, 2)).toBe(2);
  });

  it('keeps high-zoom chunk canvases crisp (>= 1.5x) on 1080p/1440p monitors even on Linux/Desktop', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const classSet = new Set(['platform-linux', 'platform-desktop']);
    vi.stubGlobal('document', { documentElement: { classList: { contains: (c: string) => classSet.has(c) } } });

    const chunk1080pDpr = resolveAdaptiveCanvasDpr(1844, 1256, 200);
    expect(chunk1080pDpr).toBeGreaterThanOrEqual(1.8);
    expect(1844 * chunk1080pDpr).toBeLessThanOrEqual(ADAPTIVE_CANVAS_MAX_DIMENSION);
    expect((1844 * chunk1080pDpr) * (1256 * chunk1080pDpr)).toBeLessThanOrEqual(ADAPTIVE_CANVAS_MAX_PIXELS + 1);

    const chunk1440pDpr = resolveAdaptiveCanvasDpr(2400, 1400, 200);
    expect(chunk1440pDpr).toBeGreaterThanOrEqual(1.5);
  });

  it('produces identical adaptive canvas DPR across Linux, Desktop, and Web Extension', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1.5 });
    vi.stubGlobal('document', { documentElement: { classList: { contains: () => false } } });
    const webDpr = resolveAdaptiveCanvasDpr(1600, 1000, 200);

    vi.stubGlobal('document', { documentElement: { classList: { contains: (c: string) => c === 'platform-linux' || c === 'platform-desktop' } } });
    const linuxDpr = resolveAdaptiveCanvasDpr(1600, 1000, 200);

    expect(linuxDpr).toBe(webDpr);
    expect(linuxDpr).toBeGreaterThanOrEqual(2.0);
  });

  it('bounds lightweight chunk base annotation previews strictly within VRAM budgets on Web and Electron', () => {
    const webMult = resolveChunkBaseAnnotationDpr(2400, 3200, false);
    expect(2400 * webMult).toBeLessThanOrEqual(CHUNK_BASE_ANNOT_MAX_DIMENSION + 0.01);
    expect(3200 * webMult).toBeLessThanOrEqual(CHUNK_BASE_ANNOT_MAX_DIMENSION + 0.01);
    expect((2400 * webMult) * (3200 * webMult)).toBeLessThanOrEqual(CHUNK_BASE_ANNOT_MAX_PIXELS + 1);
    expect(webMult).toBeGreaterThan(0);

    const electronMult = resolveChunkBaseAnnotationDpr(2400, 3200, true);
    expect(2400 * electronMult).toBeLessThanOrEqual(ELECTRON_CHUNK_BASE_ANNOT_MAX_DIMENSION + 0.01);
    expect(3200 * electronMult).toBeLessThanOrEqual(ELECTRON_CHUNK_BASE_ANNOT_MAX_DIMENSION + 0.01);
    expect((2400 * electronMult) * (3200 * electronMult)).toBeLessThanOrEqual(ELECTRON_CHUNK_BASE_ANNOT_MAX_PIXELS + 1);
    expect(electronMult).toBeLessThanOrEqual(webMult);

    expect(resolveChunkBaseAnnotationDpr(0, 800, false)).toBe(1);
    expect(resolveChunkBaseAnnotationDpr(NaN, 800, true)).toBe(1);
  });
});
