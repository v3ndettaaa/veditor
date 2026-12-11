/**
 * Display / render DPI helpers.
 *
 * The PDF point grid is 72 DPI, so a page rendered at `scale = 1` maps one
 * PDF point to one CSS pixel. `targetDPI` is the user-facing render
 * resolution; the backing-store multiplier over CSS pixels is therefore
 * `targetDPI / 72`. When unset it falls back to the physical system DPI
 * (72 * devicePixelRatio), which keeps HiDPI displays native.
 */

import { isElectron } from '../core/platform';

export const BASE_PDF_DPI = 72;

/**
 * Maximum canvas backing-store dimension, capped to protect VRAM.
 * 6144 keeps pages sharp to ~5x zoom on HiDPI displays; beyond the cap the
 * browser upscales, which is where visible aliasing would begin.
 */
export const MAX_RENDER_DIMENSION = 6144;

/**
 * Adaptive interactive canvas dimension ceiling (under 4096px GPU texture limit)
 * and ~9.4 MP area budget (3072x3072) so large zoomed viewports and HiDPI
 * handwriting chunks stay crisp on every platform including Linux/Wayland.
 */
export const ADAPTIVE_CANVAS_MAX_DIMENSION = 3840;
export const ADAPTIVE_CANVAS_MAX_PIXELS = 3072 * 3072;

/**
 * Electron-only interactive canvas ceilings (~4.2 MP / 2560px) to prevent
 * massive 27-37MB Skia surface stalls on Linux Ozone/Wayland while keeping
 * 1x-2x displays crisp.
 */
export const ELECTRON_CANVAS_MAX_DIMENSION = 2560;
export const ELECTRON_CANVAS_MAX_PIXELS = 2048 * 2048;

/**
 * Lightweight full-page base annotation preview ceilings used underneath
 * High-DPI viewport chunks so preloaded pages and mid-scroll panning always
 * show committed annotations immediately with zero delay while keeping VRAM
 * bounded (~4 MB on Electron, ~6 MB on Web/Tauri per annotated page).
 */
export const CHUNK_BASE_ANNOT_MAX_DIMENSION = 1536;
export const CHUNK_BASE_ANNOT_MAX_PIXELS = 1280 * 1280;
export const ELECTRON_CHUNK_BASE_ANNOT_MAX_DIMENSION = 1280;
export const ELECTRON_CHUNK_BASE_ANNOT_MAX_PIXELS = 1024 * 1024;

export function getDevicePixelRatio(): number {
  if (typeof window !== 'undefined' && window.devicePixelRatio) {
    return window.devicePixelRatio;
  }
  return 1;
}

/** Physical system DPI inferred from the display's device pixel ratio. */
export function getSystemDpi(): number {
  return Math.round(BASE_PDF_DPI * getDevicePixelRatio());
}

/**
 * Backing-store pixels per CSS pixel for a given target DPI.
 * Defaults to the system DPI when `targetDPI` is missing/invalid.
 */
export function resolveRenderDpr(targetDPI?: number): number {
  const dpi = typeof targetDPI === 'number' && Number.isFinite(targetDPI) && targetDPI > 0
    ? targetDPI
    : getSystemDpi();
  return dpi / BASE_PDF_DPI;
}

export function resolveAnnotationDpr(targetDPI?: number): number {
  return Math.max(2, getDevicePixelRatio(), resolveRenderDpr(targetDPI));
}

/**
 * Clamp a backing-store multiplier so neither canvas dimension exceeds
 * `maxDimension` (defaults to `MAX_RENDER_DIMENSION`). CSS size is unaffected;
 * the browser upscales.
 */
export function clampRenderMultiplier(
  cssWidth: number,
  cssHeight: number,
  multiplier: number,
  maxDimension: number = MAX_RENDER_DIMENSION
): number {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return 1;
  const largest = Math.max(cssWidth * multiplier, cssHeight * multiplier);
  if (largest > maxDimension && largest > 0) {
    return multiplier * (maxDimension / largest);
  }
  return multiplier;
}

/**
 * Hardware-friendly backing-store multiplier for live interactive canvases
 * (annotations, scratchpad, and viewport chunks). Uses a 2.5x–3.0x supersampled
 * HiDPI floor/ceiling bounded by the 3840px / 9.4MP budget on Web/Tauri,
 * and a leaner 1.5x–2.0x / 2560px / 4.2MP budget on Electron Linux so shape
 * dragging, resizing, polygon drawing, and pen strokes stay lag-free.
 */
export function resolveAdaptiveCanvasDpr(
  cssWidth: number,
  cssHeight: number,
  targetDPI?: number
): number {
  if (isElectron()) {
    const maxDpr = 2.0;
    const minDpr = 1.5;
    const rawDpr = Math.min(maxDpr, Math.max(minDpr, getDevicePixelRatio(), resolveRenderDpr(targetDPI)));
    let mult = clampRenderMultiplier(cssWidth, cssHeight, rawDpr, ELECTRON_CANVAS_MAX_DIMENSION);
    const area = (cssWidth * mult) * (cssHeight * mult);
    if (area > ELECTRON_CANVAS_MAX_PIXELS && area > 0) {
      mult *= Math.sqrt(ELECTRON_CANVAS_MAX_PIXELS / area);
    }
    return mult;
  }
  const maxDpr = 3.0;
  const minDpr = 2.5;
  const rawDpr = Math.min(maxDpr, Math.max(minDpr, getDevicePixelRatio(), resolveRenderDpr(targetDPI)));
  let mult = clampRenderMultiplier(cssWidth, cssHeight, rawDpr, ADAPTIVE_CANVAS_MAX_DIMENSION);
  const area = (cssWidth * mult) * (cssHeight * mult);
  if (area > ADAPTIVE_CANVAS_MAX_PIXELS && area > 0) {
    mult *= Math.sqrt(ADAPTIVE_CANVAS_MAX_PIXELS / area);
  }
  return mult;
}

/**
 * Exact native physical pixel ratio (`devicePixelRatio`, bounded only by the GPU
 * texture dimension/area ceiling) for interactive vector canvases (annotations,
 * live ink scratchpad, viewport annotation chunks, and drag overlays).
 *
 * Intentionally avoids oversampling >1x above `devicePixelRatio`: Chromium's
 * GPU compositor downscales 2D `<canvas>` layers with un-mipped `GL_LINEAR`
 * bilinear filtering, so non-integer / >2x supersampling (e.g. 2.24x–2.5x on a
 * 1x monitor) skips anti-aliased edge texels and produces visible sawtooth /
 * beat-pattern aliasing on straight diagonals and smooth curves alike. Matching
 * native physical pixels lets Skia's analytical sub-pixel AA run 1:1 directly
 * on screen pixels while using 4x–6x less VRAM.
 */
export function resolveInteractiveCanvasDpr(
  cssWidth: number,
  cssHeight: number,
  electron: boolean = isElectron()
): number {
  const nativeDpr = Math.max(1, getDevicePixelRatio());
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return nativeDpr;
  }
  const maxDim = electron ? ELECTRON_CANVAS_MAX_DIMENSION : ADAPTIVE_CANVAS_MAX_DIMENSION;
  const maxPixels = electron ? ELECTRON_CANVAS_MAX_PIXELS : ADAPTIVE_CANVAS_MAX_PIXELS;
  let mult = clampRenderMultiplier(cssWidth, cssHeight, nativeDpr, maxDim);
  const area = (cssWidth * mult) * (cssHeight * mult);
  if (area > maxPixels && area > 0) {
    mult *= Math.sqrt(maxPixels / area);
  }
  return mult;
}

/**
 * Computes a VRAM-bounded backing-store multiplier for the lightweight
 * full-page annotation preview kept beneath High-DPI viewport chunks.
 * Guarantees annotations are always pre-painted on loaded pages and never
 * disappear when scrolling past a chunk boundary.
 */
export function resolveChunkBaseAnnotationDpr(
  cssWidth: number,
  cssHeight: number,
  electron: boolean = isElectron()
): number {
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return 1;
  }
  const maxDim = electron ? ELECTRON_CHUNK_BASE_ANNOT_MAX_DIMENSION : CHUNK_BASE_ANNOT_MAX_DIMENSION;
  const maxPixels = electron ? ELECTRON_CHUNK_BASE_ANNOT_MAX_PIXELS : CHUNK_BASE_ANNOT_MAX_PIXELS;
  const rawDpr = electron ? 1.5 : 1.75;
  let mult = clampRenderMultiplier(cssWidth, cssHeight, rawDpr, maxDim);
  const area = (cssWidth * mult) * (cssHeight * mult);
  if (area > maxPixels && area > 0) {
    mult *= Math.sqrt(maxPixels / area);
  }
  return mult;
}

export interface HeavyPdfClassificationInput {
  byteLength: number;
  pageCount: number;
  maxPageWidthPt: number;
  maxPageHeightPt: number;
}

/**
 * Identifies image-heavy or huge-page PDFs (e.g. 500-page 4000x6000 books or large scans)
 * so the rendering engine tightens page proxy pooling and uses tiled strip rasterization.
 */
export function classifyHeavyPdfDocument(input: HeavyPdfClassificationInput): boolean {
  const bytes = Math.max(0, input.byteLength || 0);
  const pages = Math.max(0, input.pageCount || 0);
  const maxDimPt = Math.max(0, input.maxPageWidthPt || 0, input.maxPageHeightPt || 0);
  const areaPt = Math.max(0, input.maxPageWidthPt || 0) * Math.max(0, input.maxPageHeightPt || 0);

  if (bytes > 25 * 1024 * 1024) return true;
  if (maxDimPt > 1800 || areaPt > 1800 * 1800) return true;
  if (pages >= 150 && bytes > 10 * 1024 * 1024) return true;
  if (pages > 0 && bytes / pages > 350 * 1024) return true;
  return false;
}

export interface SafeRasterSizeResult {
  width: number;
  height: number;
  renderScale: number;
  wasCapped: boolean;
}

/**
 * Computes a bounded raster backing-store size that respects both max edge dimension
 * and total pixel area while keeping exact aspect ratio.
 */
export function computeSafeTargetRasterSize(
  pageWidthPt: number,
  pageHeightPt: number,
  requestedScale: number,
  dpr: number,
  maxDimension: number,
  maxPixels: number
): SafeRasterSizeResult {
  const safeW = Math.max(1, Number.isFinite(pageWidthPt) ? pageWidthPt : 612);
  const safeH = Math.max(1, Number.isFinite(pageHeightPt) ? pageHeightPt : 792);
  const safeScale = Math.max(0.05, Number.isFinite(requestedScale) ? requestedScale : 1);
  const safeDpr = Math.max(0.5, Number.isFinite(dpr) ? dpr : 1);
  const baseRenderScale = safeScale * safeDpr;

  let renderScale = baseRenderScale;
  const rawW = safeW * renderScale;
  const rawH = safeH * renderScale;
  const largest = Math.max(rawW, rawH);
  if (largest > maxDimension && largest > 0) {
    renderScale *= maxDimension / largest;
  }
  const scaledW = safeW * renderScale;
  const scaledH = safeH * renderScale;
  const area = scaledW * scaledH;
  if (area > maxPixels && area > 0) {
    renderScale *= Math.sqrt(maxPixels / area);
  }
  const width = Math.max(1, Math.floor(safeW * renderScale));
  const height = Math.max(1, Math.floor(safeH * renderScale));
  return {
    width,
    height,
    renderScale,
    wasCapped: renderScale < baseRenderScale * 0.999
  };
}

export interface PageTileStrip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Splits a large target page raster into horizontal strips so each intermediate
 * PDF.js render canvas stays within `maxTilePixels` (eliminating multi-million-pixel
 * GPU/OffscreenCanvas allocation failures on 4000x6000 image pages).
 */
export function computePageTilePlan(
  targetWidth: number,
  targetHeight: number,
  maxTilePixels: number = 1_500_000,
  maxStripHeight: number = 1024
): PageTileStrip[] {
  const w = Math.max(1, Math.floor(targetWidth));
  const h = Math.max(1, Math.floor(targetHeight));
  const budget = Math.max(64 * 64, Math.floor(maxTilePixels));

  if (w * h <= budget && h <= maxStripHeight) {
    return [{ x: 0, y: 0, width: w, height: h }];
  }

  const stripHeight = Math.max(
    1,
    Math.min(h, maxStripHeight, Math.max(128, Math.floor(budget / w)))
  );
  const tiles: PageTileStrip[] = [];
  for (let y = 0; y < h; y += stripHeight) {
    tiles.push({
      x: 0,
      y,
      width: w,
      height: Math.min(stripHeight, h - y)
    });
  }
  return tiles;
}

