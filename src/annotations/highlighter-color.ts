/**
 * Luminance-Aware OKLCH Highlighter Color & Compositing Engine
 *
 * Calibrates highlighter pigment & effective compositing alpha so light, pale,
 * low-saturation, and vivid colors all preserve their exact OKLCH hue and visual
 * identity across light paper (`multiply`), dark/OLED pages (`screen`),
 * live streaming canvases, committed annotation layers, and PDF export/flatten—
 * while keeping underlying PDF text and handwriting razor-sharp and readable.
 */

export interface ParsedCssColor {
  r: number;
  g: number;
  b: number;
  alpha: number | null;
}

export interface HighlighterPaintOptions {
  darkMode?: boolean;
  blendMode?: 'multiply' | 'source-over';
  fallbackAlpha?: number;
}

export interface HighlighterPaintSpec {
  /** Pigment RGB [0..255] applied with `alpha` onto the highlighter canvas layer. */
  r: number;
  g: number;
  b: number;
  /** Effective compositing opacity [0.05..0.95]. */
  alpha: number;
  /** Solid `rgb(...)` pigment string (used by StreamingHighlighterRenderer with canvas CSS opacity). */
  opaqueColor: string;
  /** Translucent `rgba(...)` string (used by committed Path2D fills/strokes & quadPoints). */
  rgbaColor: string;
  /** Normalized `[r, g, b]` in [0..1] for PDF vector operators (`/rg` + `/ExtGState`). */
  pdfRgb: [number, number, number];
  /** Expected rendered RGB [0..255] over white (#ffffff) or dark OLED (#141418) paper. */
  expectedPaperRgb: [number, number, number];
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function srgbToLinear(c: number): number {
  const s = clamp(c, 0, 1);
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const l = clamp(c, 0, 1);
  return l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
}

export function relativeLuminance(r: number, g: number, b: number): number {
  const rl = srgbToLinear(r / 255);
  const gl = srgbToLinear(g / 255);
  const bl = srgbToLinear(b / 255);
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

export function contrastRatio(rgbA: [number, number, number], rgbB: [number, number, number]): number {
  const l1 = relativeLuminance(rgbA[0], rgbA[1], rgbA[2]);
  const l2 = relativeLuminance(rgbB[0], rgbB[1], rgbB[2]);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Bjorn Ottosson OKLab / OKLCH forward transform from sRGB [0..255]. */
export function rgbToOklch(r255: number, g255: number, b255: number): { l: number; c: number; h: number } {
  const r = srgbToLinear(r255 / 255);
  const g = srgbToLinear(g255 / 255);
  const b = srgbToLinear(b255 / 255);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));

  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
  const bk = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

  const C = Math.hypot(a, bk);
  let h = Math.atan2(bk, a);
  if (h < 0) h += Math.PI * 2;
  return { l: L, c: C, h };
}

function oklabToLinearRgb(L: number, a: number, bk: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * bk;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * bk;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * bk;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ];
}

function isInLinearSrgbGamut(rgb: [number, number, number], eps = -1e-4): boolean {
  const hi = 1 - eps;
  return rgb[0] >= eps && rgb[0] <= hi && rgb[1] >= eps && rgb[1] <= hi && rgb[2] >= eps && rgb[2] <= hi;
}

/**
 * Converts OKLCH (L in [0..1], C >= 0, h in radians) into gamut-mapped normalized sRGB [0..1]^3
 * while keeping exact perceptual lightness L and hue angle h (never clips channels inconsistently).
 */
export function oklchToSrgb01(L: number, C: number, h: number): [number, number, number] {
  const safeL = clamp(L, 0, 1);
  if (safeL <= 1e-4) return [0, 0, 0];
  if (safeL >= 1 - 1e-4) return [1, 1, 1];
  const safeC = Math.max(0, C);
  const cosH = Math.cos(h);
  const sinH = Math.sin(h);

  const direct = oklabToLinearRgb(safeL, safeC * cosH, safeC * sinH);
  if (isInLinearSrgbGamut(direct)) {
    return [linearToSrgb(direct[0]), linearToSrgb(direct[1]), linearToSrgb(direct[2])];
  }

  // Binary search maximum in-gamut chroma at exact (L, h)
  let lo = 0;
  let hi = safeC;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    const probe = oklabToLinearRgb(safeL, mid * cosH, mid * sinH);
    if (isInLinearSrgbGamut(probe)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const finalLin = oklabToLinearRgb(safeL, lo * cosH, lo * sinH);
  return [linearToSrgb(finalLin[0]), linearToSrgb(finalLin[1]), linearToSrgb(finalLin[2])];
}

export function parseCssColor(color: string): ParsedCssColor | null {
  const c = String(color || '').trim();
  if (!c) return null;

  const hexMatch = c.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (hexMatch) {
    let hex = hexMatch[1];
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((ch) => ch + ch)
        .join('');
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const alpha = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : null;
    return { r, g, b, alpha };
  }

  const rgbaMatch = c.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (rgbaMatch) {
    const r = clamp(Math.round(parseFloat(rgbaMatch[1])), 0, 255);
    const g = clamp(Math.round(parseFloat(rgbaMatch[2])), 0, 255);
    const b = clamp(Math.round(parseFloat(rgbaMatch[3])), 0, 255);
    const parsedA = rgbaMatch[4] !== undefined ? parseFloat(rgbaMatch[4]) : NaN;
    return {
      r,
      g,
      b,
      alpha: Number.isFinite(parsedA) ? clamp(parsedA, 0.05, 0.95) : null
    };
  }

  return null;
}

const DARK_BACKDROP_01: [number, number, number] = [20 / 255, 20 / 255, 24 / 255];

/**
 * Computes luminance-aware, hue-preserving paint parameters `(r, g, b, alpha)` for
 * highlighter rendering across light and dark backgrounds.
 */
export function resolveHighlighterPaint(
  color: string,
  fallbackAlpha: number = 0.3,
  options: HighlighterPaintOptions = {}
): HighlighterPaintSpec {
  const darkMode = Boolean(options.darkMode);
  const blendMode = options.blendMode === 'source-over' ? 'source-over' : 'multiply';
  const parsed = parseCssColor(color);
  if (!parsed) {
    const a = clamp(fallbackAlpha, 0.05, 0.95);
    return {
      r: 254,
      g: 240,
      b: 138,
      alpha: a,
      opaqueColor: 'rgb(254, 240, 138)',
      rgbaColor: `rgba(254, 240, 138, ${a})`,
      pdfRgb: [254 / 255, 240 / 255, 138 / 255],
      expectedPaperRgb: [254, 240, 138]
    };
  }

  const userAlpha = clamp(parsed.alpha ?? options.fallbackAlpha ?? fallbackAlpha, 0.05, 0.95);
  // Smooth perceptual density curve in [0..1] derived monotonically from opacity slider (0.05..0.95)
  const opacityNorm = clamp((userAlpha - 0.05) / 0.85, 0, 1);
  const { l: l0, c: c0, h: h0 } = rgbToOklch(parsed.r, parsed.g, parsed.b);
  const isNeutral = c0 < 0.015;

  if (darkMode) {
    // Dark / OLED inverted PDF: page background is #141418 and text is #ebebf0.
    // Canvas composites with `mix-blend-mode: screen`: C_out = B + alpha * P * (1 - B).
    // Target highlight strip lightness sits around L in [0.50 .. 0.64] (luminance ~0.14..0.26)
    // so light text stays >= 3.8:1 contrast while colors retain true hue and rich separation
    // against dark #141418 paper—even for ultra-pale pastels and low-saturation swatches.
    const targetL = clamp(
      0.50 + opacityNorm * 0.14 - (isNeutral ? 0.04 : 0),
      0.45,
      0.64
    );

    let targetC: number;
    if (isNeutral) {
      targetC = c0;
    } else {
      // Lift overly washed pastels cleanly into vivid chromatic clarity without distorting hue,
      // while reining in extreme neons slightly so white text on top stays razor-sharp.
      const chromaFloor = 0.085 + opacityNorm * 0.045;
      const liftedC = c0 < chromaFloor ? c0 + (chromaFloor - c0) * 0.75 : c0;
      targetC = clamp(liftedC * (0.98 + 0.18 * opacityNorm), 0.03, 0.21);
    }

    const targetSrgb = oklchToSrgb01(targetL, targetC, h0);
    const outR = Math.max(DARK_BACKDROP_01[0] + 0.035, targetSrgb[0]);
    const outG = Math.max(DARK_BACKDROP_01[1] + 0.035, targetSrgb[1]);
    const outB = Math.max(DARK_BACKDROP_01[2] + 0.035, targetSrgb[2]);

    if (blendMode === 'source-over') {
      // Source-over onto dark paper without CSS screen: match visible brightness at moderate alpha
      // so light text underneath still peeks cleanly when alpha is moderate.
      const effAlpha = Number(clamp(0.28 + opacityNorm * 0.42, 0.20, 0.72).toFixed(3));
      const pR = clamp(Math.round(((outR - DARK_BACKDROP_01[0] * (1 - effAlpha)) / effAlpha) * 255), 0, 255);
      const pG = clamp(Math.round(((outG - DARK_BACKDROP_01[1] * (1 - effAlpha)) / effAlpha) * 255), 0, 255);
      const pB = clamp(Math.round(((outB - DARK_BACKDROP_01[2] * (1 - effAlpha)) / effAlpha) * 255), 0, 255);
      const expR = Math.round((DARK_BACKDROP_01[0] * (1 - effAlpha) + (pR / 255) * effAlpha) * 255);
      const expG = Math.round((DARK_BACKDROP_01[1] * (1 - effAlpha) + (pG / 255) * effAlpha) * 255);
      const expB = Math.round((DARK_BACKDROP_01[2] * (1 - effAlpha) + (pB / 255) * effAlpha) * 255);
      return {
        r: pR,
        g: pG,
        b: pB,
        alpha: effAlpha,
        opaqueColor: `rgb(${pR}, ${pG}, ${pB})`,
        rgbaColor: `rgba(${pR}, ${pG}, ${pB}, ${effAlpha})`,
        pdfRgb: [pR / 255, pG / 255, pB / 255],
        expectedPaperRgb: [expR, expG, expB]
      };
    }

    // Invert `screen` over #141418: T_c = B_c + alpha * P_c * (1 - B_c)
    const reqAlpha = Math.max(
      (outR - DARK_BACKDROP_01[0]) / (1 - DARK_BACKDROP_01[0]),
      (outG - DARK_BACKDROP_01[1]) / (1 - DARK_BACKDROP_01[1]),
      (outB - DARK_BACKDROP_01[2]) / (1 - DARK_BACKDROP_01[2])
    );
    const effAlpha = Number(clamp(Math.max(0.32, userAlpha, reqAlpha + 0.03), 0.25, 0.92).toFixed(3));
    const pR = clamp(Math.round(((outR - DARK_BACKDROP_01[0]) / (effAlpha * (1 - DARK_BACKDROP_01[0]))) * 255), 0, 255);
    const pG = clamp(Math.round(((outG - DARK_BACKDROP_01[1]) / (effAlpha * (1 - DARK_BACKDROP_01[1]))) * 255), 0, 255);
    const pB = clamp(Math.round(((outB - DARK_BACKDROP_01[2]) / (effAlpha * (1 - DARK_BACKDROP_01[2]))) * 255), 0, 255);
    const expR = Math.round((DARK_BACKDROP_01[0] + effAlpha * (pR / 255) * (1 - DARK_BACKDROP_01[0])) * 255);
    const expG = Math.round((DARK_BACKDROP_01[1] + effAlpha * (pG / 255) * (1 - DARK_BACKDROP_01[1])) * 255);
    const expB = Math.round((DARK_BACKDROP_01[2] + effAlpha * (pB / 255) * (1 - DARK_BACKDROP_01[2])) * 255);

    return {
      r: pR,
      g: pG,
      b: pB,
      alpha: effAlpha,
      opaqueColor: `rgb(${pR}, ${pG}, ${pB})`,
      rgbaColor: `rgba(${pR}, ${pG}, ${pB}, ${effAlpha})`,
      pdfRgb: [pR / 255, pG / 255, pB / 255],
      expectedPaperRgb: [expR, expG, expB]
    };
  }

  // LIGHT PAPER MODE (default white/light paper with black/dark text):
  // Instead of diluting high-luminance / pale colors into 96–99% invisible white under `multiply`,
  // calibrate the target rendered appearance on white `T` in OKLCH so:
  // - Pale / light colors retain their recognizable color & chroma even at default 30% opacity
  // - Dark / saturated colors lift gently into translucent marker density so text stays clear
  // - Hue angle `h0` is preserved cleanly in OKLCH
  // - Opacity slider scales density smoothly across the entire 10%–90% range
  const whiteCapL = 0.952 - opacityNorm * 0.082; // ~0.928 at default 30%, ~0.870 at 90%
  const paperFloorL = 0.72 - opacityNorm * 0.18;  // keeps even dark inks translucent at default 30%

  // Map user lightness L0 smoothly into visible yet translucent marker range [paperFloorL .. whiteCapL]
  // Softly blend toward selected L0 at higher opacity, while preventing high-L colors from vanishing
  const rawBlendedL = 1 - (0.42 + 0.58 * opacityNorm) * (1 - l0);
  const clampedL = isNeutral
    ? clamp(Math.min(rawBlendedL, 0.928 - opacityNorm * 0.11), 0.56, 0.928)
    : clamp(rawBlendedL, paperFloorL, whiteCapL);

  let targetC = c0;
  if (!isNeutral) {
    // Preserve full chroma of light/pastel swatches (instead of graying them) and gently lift
    // near-white low-chroma tints so they stay clearly recognizable without turning neon.
    const minVisibleC = 0.055 + opacityNorm * 0.045;
    const boostedC = c0 < minVisibleC ? c0 + (minVisibleC - c0) * 0.78 : c0;
    const strengthScale = 0.92 + 0.24 * opacityNorm;
    targetC = clamp(boostedC * strengthScale, 0, 0.28);
  }

  const targetSrgb = oklchToSrgb01(clampedL, targetC, h0);

  if (blendMode === 'source-over') {
    const effAlpha = Number(clamp(0.24 + opacityNorm * 0.44, 0.16, 0.70).toFixed(3));
    const minCh = Math.min(targetSrgb[0], targetSrgb[1], targetSrgb[2]);
    // Solve `(1 - a) + a * P = T` => ensure a >= 1 - minCh so P >= 0
    const safeAlpha = Number(clamp(Math.max(effAlpha, 1 - minCh + 0.02), 0.16, 0.88).toFixed(3));
    const pR = clamp(Math.round((1 - (1 - targetSrgb[0]) / safeAlpha) * 255), 0, 255);
    const pG = clamp(Math.round((1 - (1 - targetSrgb[1]) / safeAlpha) * 255), 0, 255);
    const pB = clamp(Math.round((1 - (1 - targetSrgb[2]) / safeAlpha) * 255), 0, 255);
    return {
      r: pR,
      g: pG,
      b: pB,
      alpha: safeAlpha,
      opaqueColor: `rgb(${pR}, ${pG}, ${pB})`,
      rgbaColor: `rgba(${pR}, ${pG}, ${pB}, ${safeAlpha})`,
      pdfRgb: [pR / 255, pG / 255, pB / 255],
      expectedPaperRgb: [
        Math.round(targetSrgb[0] * 255),
        Math.round(targetSrgb[1] * 255),
        Math.round(targetSrgb[2] * 255)
      ]
    };
  }

  // Solve `multiply` over white paper: `T_c = 1 - alpha * (1 - P_c)`
  // Choose smallest valid `alpha >= max(0.22, userAlpha)` so pigment P stays strictly in [0..1].
  const deficit = Math.max(1 - targetSrgb[0], 1 - targetSrgb[1], 1 - targetSrgb[2]);
  const effAlpha = Number(clamp(Math.max(0.24, userAlpha, deficit + 0.04), 0.22, 0.92).toFixed(3));

  const pR = clamp(Math.round((1 - (1 - targetSrgb[0]) / effAlpha) * 255), 0, 255);
  const pG = clamp(Math.round((1 - (1 - targetSrgb[1]) / effAlpha) * 255), 0, 255);
  const pB = clamp(Math.round((1 - (1 - targetSrgb[2]) / effAlpha) * 255), 0, 255);

  const expR = Math.round((1 - effAlpha * (1 - pR / 255)) * 255);
  const expG = Math.round((1 - effAlpha * (1 - pG / 255)) * 255);
  const expB = Math.round((1 - effAlpha * (1 - pB / 255)) * 255);

  return {
    r: pR,
    g: pG,
    b: pB,
    alpha: effAlpha,
    opaqueColor: `rgb(${pR}, ${pG}, ${pB})`,
    rgbaColor: `rgba(${pR}, ${pG}, ${pB}, ${effAlpha})`,
    pdfRgb: [pR / 255, pG / 255, pB / 255],
    expectedPaperRgb: [expR, expG, expB]
  };
}
