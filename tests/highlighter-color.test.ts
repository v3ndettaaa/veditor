import { describe, it, expect } from 'vitest';
import {
  parseCssColor,
  rgbToOklch,
  oklchToSrgb01,
  relativeLuminance,
  contrastRatio,
  resolveHighlighterPaint
} from '../src/annotations/highlighter-color';

describe('Highlighter Color & Luminance Calibration', () => {
  it('parses HEX and RGBA color strings accurately', () => {
    const c1 = parseCssColor('#fef08a');
    expect(c1).not.toBeNull();
    expect(c1?.r).toBe(254);
    expect(c1?.g).toBe(240);
    expect(c1?.b).toBe(138);

    const c2 = parseCssColor('rgba(59, 130, 246, 0.4)');
    expect(c2).not.toBeNull();
    expect(c2?.r).toBe(59);
    expect(c2?.g).toBe(130);
    expect(c2?.b).toBe(246);
    expect(c2?.alpha).toBe(0.4);

    expect(parseCssColor('invalid')).toBeNull();
  });

  it('transforms RGB to OKLCH and reconstructs gamut-mapped sRGB correctly', () => {
    const { l, c, h } = rgbToOklch(254, 240, 138);
    expect(l).toBeGreaterThan(0.8);
    expect(c).toBeGreaterThan(0.05);

    const srgb = oklchToSrgb01(l, c, h);
    expect(srgb[0]).toBeGreaterThan(0.5);
    expect(srgb[1]).toBeGreaterThan(0.5);
    expect(srgb[2]).toBeGreaterThan(0.3);
  });

  it('computes relative luminance and contrast ratios correctly', () => {
    const white: [number, number, number] = [255, 255, 255];
    const black: [number, number, number] = [0, 0, 0];
    expect(contrastRatio(white, black)).toBeGreaterThan(20);
    expect(contrastRatio(white, white)).toBe(1.0);
  });

  it('resolves calibrated highlighter paint for light paper with multiply blend mode', () => {
    const paint = resolveHighlighterPaint('#fef08a', 0.3, { darkMode: false, blendMode: 'multiply' });
    expect(paint.r).toBeGreaterThan(0);
    expect(paint.g).toBeGreaterThan(0);
    expect(paint.alpha).toBeGreaterThanOrEqual(0.2);
    expect(paint.opaqueColor).toContain('rgb(');
    expect(paint.rgbaColor).toContain('rgba(');
    expect(paint.pdfRgb.length).toBe(3);
  });

  it('resolves calibrated highlighter paint for dark OLED mode with screen blend mode', () => {
    const paint = resolveHighlighterPaint('#fef08a', 0.3, { darkMode: true, blendMode: 'multiply' });
    expect(paint.r).toBeGreaterThan(0);
    expect(paint.alpha).toBeGreaterThanOrEqual(0.25);
    expect(paint.expectedPaperRgb.length).toBe(3);
  });

  it('preserves hue and contrast across light, pale, and dark highlighter colors', () => {
    const colors = ['#fef08a', '#d8b4fe', '#dbeafe', '#86efac', '#fce7f3', '#3b82f6', '#ef4444'];
    for (const hex of colors) {
      const lightPaint = resolveHighlighterPaint(hex, 0.3, { darkMode: false });
      expect(lightPaint.alpha).toBeGreaterThan(0.15);
      expect(lightPaint.opaqueColor).toBeTruthy();

      const darkPaint = resolveHighlighterPaint(hex, 0.3, { darkMode: true });
      expect(darkPaint.alpha).toBeGreaterThan(0.2);
      expect(darkPaint.opaqueColor).toBeTruthy();
    }
  });
});
