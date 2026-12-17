/**
 * Drawing cursor for the scratchpad canvas.
 *
 * The size-indicating cursors (`circle`, `dot`) are generated per call so they
 * show the brush at its true on-screen size -- the active tool's width scaled
 * by the current zoom. They used to be fixed-size SVGs in CSS, so a 1px pen
 * and a 30px pen shared one cursor.
 *
 * Browsers cap cursor images (128x128 in Chrome and Firefox; a larger image is
 * dropped and the fallback is used). A brush wider than that can't be drawn
 * truthfully, so we fall back to a crosshair rather than lie about the size.
 */

import { store } from '../core/store';
import { DrawingCursorType, ToolSettings, ToolType } from '../core/types';
import { isElectron, isTauri, detectUserOs } from '../core/platform';
import { getDevicePixelRatio } from '../utils/dpi';
import { resolveHighlighterPaint } from '../annotations/highlighter-color';

/** Largest cursor image a browser will accept, in physical px. */
const MAX_CURSOR_PX = 128;

/** Largest floating DOM eraser/brush ring diameter in CSS px. */
const MAX_FLOATING_CURSOR_PX = 480;

/** Below this a ring is too small to aim with, so it stops shrinking. */
const MIN_RING_PX = 7;

/** Bounded cache of synchronous offscreen-canvas PNG data URLs for hardware CSS cursors. */
const MAX_PNG_CURSOR_CACHE = 64;
const pngCursorCache = new Map<string, string>();
/**
 * Alternating 1-bit cursor epoch (0 | 1). Flipping the epoch changes the cursor
 * image's CSS `url(...)` by a single 1px almost-transparent pixel while keeping
 * hotspot, size, and visual appearance identical, forcing Chromium/Ozone/Wayland
 * and X11 compositors to emit a fresh OS SetCursor IPC rather than deduplicating
 * identical cursor strings.
 */
let cursorReapplyEpoch: 0 | 1 = 0;

export function getCursorReapplyEpoch(): 0 | 1 {
  return cursorReapplyEpoch;
}

export function bumpCursorReapplyEpoch(): 0 | 1 {
  cursorReapplyEpoch = cursorReapplyEpoch === 0 ? 1 : 0;
  return cursorReapplyEpoch;
}

export function resetCursorReapplyEpoch(): void {
  cursorReapplyEpoch = 0;
}

function setCachedPngCursor(key: string, value: string): void {
  if (pngCursorCache.size >= MAX_PNG_CURSOR_CACHE) {
    const oldest = pngCursorCache.keys().next().value;
    if (oldest !== undefined) pngCursorCache.delete(oldest);
  }
  pngCursorCache.set(key, value);
}

function renderPngCursor(
  cacheKey: string,
  width: number,
  height: number,
  hotspotX: number,
  hotspotY: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
  fallback: () => string
): string {
  const epoch = cursorReapplyEpoch;
  const epochKey = `${cacheKey}|e${epoch}`;
  const cached = pngCursorCache.get(epochKey);
  if (cached) return cached;
  if (typeof document === 'undefined') return fallback();
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(width));
    canvas.height = Math.max(1, Math.ceil(height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback();
    draw(ctx);
    if (epoch === 1) {
      ctx.fillStyle = 'rgba(0,0,0,0.005)';
      ctx.fillRect(0, 0, 1, 1);
    }
    const dataUrl = canvas.toDataURL('image/png');
    if (!dataUrl || !dataUrl.startsWith('data:image/png')) return fallback();
    const css = `url("${dataUrl}") ${Math.round(hotspotX)} ${Math.round(hotspotY)}, crosshair`;
    setCachedPngCursor(epochKey, css);
    return css;
  } catch {
    return fallback();
  }
}

export interface FloatingCursorSpec {
  svg: string;
  hotspotX: number;
  hotspotY: number;
  sig: string;
}

function effectiveMaxCssCursorPx(): number {
  const dpr = Math.max(1, getDevicePixelRatio());
  return Math.max(32, Math.floor(MAX_CURSOR_PX / dpr));
}

function applyEpochToSvg(svg: string): string {
  if (cursorReapplyEpoch === 0) return svg;
  return svg.replace('</svg>', '<rect x="0" y="0" width="1" height="1" fill="#000" fill-opacity="0.004"/></svg>');
}

function svgCursor(svg: string, size: number): string {
  const hotspot = Math.round(size / 2);
  return `url("data:image/svg+xml,${encodeURIComponent(applyEpochToSvg(svg))}") ${hotspot} ${hotspot}, crosshair`;
}

function buildRingSvg(diameter: number): { svg: string; size: number; hotspot: number } {
  const d = Math.max(MIN_RING_PX, diameter);
  const size = Math.ceil(d) + 6;
  const c = size / 2;
  const r = d / 2;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#ffffff" stroke-width="3" opacity="0.85"/>` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#0f172a" stroke-width="1.25"/>` +
    `<circle cx="${c}" cy="${c}" r="1" fill="#0f172a"/>` +
    `</svg>`;
  return { svg, size, hotspot: c };
}

function buildDotSvg(diameter: number, ink: string, fillAlpha: number = 1): { svg: string; size: number; hotspot: number } {
  const d = Math.max(4, diameter);
  const size = Math.ceil(d) + 6;
  const c = size / 2;
  const r = d / 2;
  const isTranslucent = fillAlpha < 0.99;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="${ink}" fill-opacity="${fillAlpha}" stroke="#ffffff" stroke-width="${isTranslucent ? '1.3' : '1.5'}" stroke-opacity="${isTranslucent ? '0.55' : '1'}"/>` +
    (isTranslucent ? `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#0f172a" stroke-width="0.9" stroke-opacity="0.5"/>` : '') +
    `</svg>`;
  return { svg, size, hotspot: c };
}

function isPdfDarkModeActive(): boolean {
  return (
    (typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('invert-pdf-document'))) ||
    Boolean(store.appSettings.invertDocumentOled)
  );
}

function highlighterCursorFillAlpha(alpha: number): number {
  return Math.min(0.14, Math.max(0.05, alpha * 0.20));
}

function resolveHighlighterCursorPaint(
  rawColor: string,
  alpha: number,
  darkMode: boolean = isPdfDarkModeActive(),
  blendMode: 'multiply' | 'source-over' = store.toolSettings.highlighterBlendMode || 'multiply'
): { fillInk: string; fillAlpha: number; modeKey: string } {
  const paint = resolveHighlighterPaint(rawColor, alpha, { darkMode, blendMode });
  return {
    fillInk: paint.opaqueColor,
    fillAlpha: highlighterCursorFillAlpha(paint.alpha),
    modeKey: `${darkMode ? 'd' : 'l'}|${blendMode === 'source-over' ? 's' : 'm'}`
  };
}

function buildRectangleSvg(
  hPx: number,
  ink: string,
  alpha: number,
  maxCssPx: number
): { svg: string; sizeW: number; sizeH: number; hotspotX: number; hotspotY: number } {
  const h = Math.max(6, Math.min(maxCssPx - 8, hPx));
  const w = Math.max(12, Math.min(maxCssPx - 8, Math.round(h * 0.8)));
  const sizeW = Math.ceil(w) + 8;
  const sizeH = Math.ceil(h) + 8;
  const x = 4;
  const y = 4;
  const cx = sizeW / 2;
  const cy = sizeH / 2;
  const { fillInk, fillAlpha } = resolveHighlighterCursorPaint(ink, alpha);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${sizeW}" height="${sizeH}" viewBox="0 0 ${sizeW} ${sizeH}">` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="${fillInk}" fill-opacity="${fillAlpha}" stroke="#ffffff" stroke-width="1.4" stroke-opacity="0.5"/>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="none" stroke="#0f172a" stroke-width="0.95" stroke-opacity="0.58"/>` +
    `<circle cx="${cx}" cy="${cy}" r="0.85" fill="#0f172a" fill-opacity="0.58"/>` +
    `</svg>`;
  return { svg, sizeW, sizeH, hotspotX: cx, hotspotY: cy };
}

export function computeChiselCursorGeometry(
  hPx: number,
  maxCssPx: number
): {
  sizeW: number;
  sizeH: number;
  cx: number;
  cy: number;
  points: Array<[number, number]>;
} {
  const h = Math.max(10, Math.min(maxCssPx - 10, hPx));
  const w = Math.max(6, Math.min(maxCssPx - 16, Math.round(h * 0.36)));
  const slant = Math.max(3, Math.round(h * 0.22));
  const bevel = Math.max(2, Math.round(w * 0.42));
  const spanW = w + slant;
  const sizeW = Math.ceil(spanW) + 10;
  const sizeH = Math.ceil(h) + 10;
  const cx = sizeW / 2;
  const cy = sizeH / 2;
  const hw = w / 2;
  const hh = h / 2;
  const hs = slant / 2;

  const points: Array<[number, number]> = [
    [cx - hw + hs, cy - hh],
    [cx + hw + hs, cy - hh + bevel],
    [cx + hw - hs, cy + hh],
    [cx - hw - hs, cy + hh - bevel],
  ];
  return { sizeW, sizeH, cx, cy, points };
}

function buildChiselSvg(
  hPx: number,
  ink: string,
  alpha: number,
  maxCssPx: number
): { svg: string; sizeW: number; sizeH: number; hotspotX: number; hotspotY: number } {
  const { sizeW, sizeH, cx, cy, points } = computeChiselCursorGeometry(hPx, maxCssPx);
  const ptsAttr = points.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
  const { fillInk, fillAlpha } = resolveHighlighterCursorPaint(ink, alpha);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${sizeW}" height="${sizeH}" viewBox="0 0 ${sizeW} ${sizeH}">` +
    `<polygon points="${ptsAttr}" fill="${fillInk}" fill-opacity="${fillAlpha}" stroke="#ffffff" stroke-width="1.4" stroke-opacity="0.55" stroke-linejoin="round"/>` +
    `<polygon points="${ptsAttr}" fill="none" stroke="#0f172a" stroke-width="0.95" stroke-opacity="0.62" stroke-linejoin="round"/>` +
    `<circle cx="${cx}" cy="${cy}" r="0.85" fill="#0f172a" fill-opacity="0.58"/>` +
    `</svg>`;
  return { svg, sizeW, sizeH, hotspotX: cx, hotspotY: cy };
}

function buildPenSvg(): { svg: string; hotspotX: number; hotspotY: number } {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">` +
    `<path d="m2 22 4-1 12-12-3-3L3 18l-1 4z" fill="#ffffff" stroke="#0f172a" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M14 7l3 3" stroke="#0f172a" stroke-width="1.5"/>` +
    `<circle cx="2.5" cy="21.5" r="1.2" fill="#4f46e5"/>` +
    `</svg>`;
  return { svg, hotspotX: 2, hotspotY: 22 };
}

function buildEraserIconSvg(): { svg: string; hotspotX: number; hotspotY: number } {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">` +
    `<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" fill="#ffffff" stroke="#0f172a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="m5 11 9 9" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round"/>` +
    `<circle cx="4" cy="19" r="1.4" fill="#ef4444"/>` +
    `</svg>`;
  return { svg, hotspotX: 4, hotspotY: 19 };
}

/** Local asset path for the Windows Pen / Windows Ink diamond-and-dots Cross cursor. */
export const CROSS_CURSOR_ASSET_PATH = './assets/aistudio/windows-pen-diamond-cursor_b0805d27.png';

/** Target on-screen CSS cursor size matching the native Windows Pen cursor (~12px visible span inside 15px box). */
const CROSS_CURSOR_CSS_SIZE = 15;
const CROSS_CURSOR_HOTSPOT = 7;

/**
 * 15x15 RGBA PNG pre-downscaled directly from public/assets/aistudio/windows-pen-diamond-cursor_b0805d27.png.
 * Embedded synchronously as a plain data:image/png URL (avoiding CSS image-set() and async Image/canvas
 * conversions that fail on Windows WebView2/Tauri cursor planes) with exact center hotspot (7, 7).
 */
export const CROSS_CURSOR_PNG_15_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAA8AAAAPCAYAAAA71pVKAAAA1klEQVR42rWSsQqDMBCGC3YrGklAEScfoy62D+DS7v9lEARfpEunTi5OvlZfREEtBwm0Q1tM6S0hkC//3ZdsNv8orfUOgCYifzVMRDkR3QEcnNIBZM6tK6XKIAi8VRADURRdqqqa4ji+CiG8b3Jyu2ewbdtpGIal67qZL7AdENH+RSIRaSMnk1KWnMjgOI4Lr03TTFLKM4DUnKufk30AR9syJ3Eig33fz0mS3MIw9IzEAoB4OwbPyBdwogG3q6UppU420eWdUyfQWGU5hcvfZon1Rzm/1APFw1kNDTiCygAAAABJRU5ErkJggg==';

export const CROSS_CURSOR_PNG_15_DATA_URL_ALT =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAA8AAAAPCAYAAAA71pVKAAAA2ElEQVR42mNgYGBgZKA2SEhI4I6Li0uIj4/nJVkzUJMVEN8BGuBAlu1AjYpkO11YWNiXj4+PmSRNIA1iYmLtKSkpf8XFxXv4+fmZCQWOFYwP0jhjxoy/P3/+/D937tx/IANgLgCGgyVKIAI5CdDAURQSEvIF2QjS+OvXr/8gOisr6y9QPBgoLw1Vl45sMy9QwBHmZJBNIBtBGhcvXvxPUlJykoCAADM0EO2BmB+nN0B+BBkAshGqkYXkQAOGdhDMRnLiWZosjdBQBQWOPTlpGxSI6XgDhxIAAMlSWQ4qsb/6AAAAAElFTkSuQmCC';

export function getCrossCursorAssetVersion(): number {
  return 1;
}

export function onCrossCursorAssetReady(_listener: () => void): () => void {
  return () => {};
}

function buildCrosshairSvg(): { svg: string; hotspotX: number; hotspotY: number } {
  // Render the exact Windows Pen diamond PNG asset synchronously from inline data URL at 15x15 CSS px.
  const svg =
    `<img src="${CROSS_CURSOR_PNG_15_DATA_URL}" width="${CROSS_CURSOR_CSS_SIZE}" height="${CROSS_CURSOR_CSS_SIZE}" alt="" draggable="false" ` +
    `style="display:block;width:${CROSS_CURSOR_CSS_SIZE}px;height:${CROSS_CURSOR_CSS_SIZE}px;pointer-events:none;user-select:none;"/>`;
  return { svg, hotspotX: CROSS_CURSOR_HOTSPOT, hotspotY: CROSS_CURSOR_HOTSPOT };
}

/** Crisp inline vector crosshair for polygon/shape/measurement tools (visible on both light and dark PDFs). */
function buildPrecisionCrosshairSvg(): { svg: string; size: number; hotspotX: number; hotspotY: number } {
  const size = 21;
  const c = 10.5;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">` +
    `<path d="M10.5 2V7.5M10.5 13.5V19M2 10.5H7.5M13.5 10.5H19" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round" opacity="0.92"/>` +
    `<path d="M10.5 2V7.5M10.5 13.5V19M2 10.5H7.5M13.5 10.5H19" stroke="#0f172a" stroke-width="1.4" stroke-linecap="round"/>` +
    `<circle cx="${c}" cy="${c}" r="2" fill="#ffffff" opacity="0.92"/>` +
    `<circle cx="${c}" cy="${c}" r="1.15" fill="#0f172a"/>` +
    `</svg>`;
  return { svg, size, hotspotX: c, hotspotY: c };
}

/** Windows Pen / Windows Ink diamond-and-dots cursor backed by the 15x15 pre-scaled PNG asset. */
function crosshairCursor(): string {
  const url = cursorReapplyEpoch === 1 ? CROSS_CURSOR_PNG_15_DATA_URL_ALT : CROSS_CURSOR_PNG_15_DATA_URL;
  return `url("${url}") ${CROSS_CURSOR_HOTSPOT} ${CROSS_CURSOR_HOTSPOT}, crosshair`;
}

function isCrosshairOptionSelected(tool: ToolType, style: DrawingCursorType): boolean {
  if (tool === 'pen') return style === 'crosshair';
  if (tool === 'highlighter') return (store.toolSettings.highlighterCursor || 'rectangle') === 'crosshair';
  if (tool === 'eraser') return (store.toolSettings.eraserCursor || 'circle') === 'crosshair';
  return false;
}

/** Tools whose active interaction is freehand writing/highlighting/erasing on the PDF canvas. */
export function isWritingCursorTool(tool: ToolType): boolean {
  return tool === 'pen' || tool === 'highlighter' || tool === 'eraser';
}

/**
 * A ring at the brush's true diameter. Stroked twice -- dark over a light halo
 * -- so it stays visible on white paper and on dark or inverted pages alike.
 */
function ringCursor(diameter: number): string {
  const d = Math.max(MIN_RING_PX, diameter);
  if (d > effectiveMaxCssCursorPx() - 6) return 'crosshair';
  const size = Math.ceil(d) + 6;
  const c = size / 2;
  const r = d / 2;
  const key = `ring|${Math.round(d * 2)}`;
  return renderPngCursor(
    key,
    size,
    size,
    c,
    c,
    (ctx) => {
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.arc(c, c, 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    () => svgCursor(buildRingSvg(d).svg, size)
  );
}

/** A filled dot at the brush's true diameter, in the ink colour. */
function dotCursor(diameter: number, ink: string, fillAlpha: number = 1): string {
  const d = Math.max(4, diameter);
  if (d > effectiveMaxCssCursorPx() - 6) return 'crosshair';
  const size = Math.ceil(d) + 6;
  const c = size / 2;
  const r = d / 2;
  const isTranslucent = fillAlpha < 0.99;
  const key = `dot|${Math.round(d * 2)}|${ink}|${fillAlpha.toFixed(2)}`;
  return renderPngCursor(
    key,
    size,
    size,
    c,
    c,
    (ctx) => {
      ctx.save();
      ctx.globalAlpha = fillAlpha;
      ctx.fillStyle = ink;
      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = isTranslucent ? 0.55 : 1;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = isTranslucent ? 1.3 : 1.5;
      ctx.stroke();
      if (isTranslucent) {
        ctx.globalAlpha = 0.5;
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 0.9;
        ctx.stroke();
      }
      ctx.restore();
    },
    () => svgCursor(buildDotSvg(d, ink, fillAlpha).svg, size)
  );
}

/** A rectangular box matching the highlighter width and text coverage. */
function rectangleCursor(hPx: number, ink: string, alpha: number): string {
  const maxCssPx = effectiveMaxCssCursorPx();
  const h = Math.max(6, Math.min(maxCssPx - 8, hPx));
  const w = Math.max(12, Math.min(maxCssPx - 8, Math.round(h * 0.8)));
  const sizeW = Math.ceil(w) + 8;
  const sizeH = Math.ceil(h) + 8;
  const x = 4;
  const y = 4;
  const cx = sizeW / 2;
  const cy = sizeH / 2;
  const { fillInk, fillAlpha, modeKey } = resolveHighlighterCursorPaint(ink, alpha);
  const key = `rect|${w}x${Math.round(h * 2)}|${fillInk}|${fillAlpha.toFixed(2)}|${modeKey}`;
  return renderPngCursor(
    key,
    sizeW,
    sizeH,
    cx,
    cy,
    (ctx) => {
      const rx = 2;
      const traceRoundedRect = () => {
        ctx.beginPath();
        ctx.moveTo(x + rx, y);
        ctx.lineTo(x + w - rx, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + rx);
        ctx.lineTo(x + w, y + h - rx);
        ctx.quadraticCurveTo(x + w, y + h, x + w - rx, y + h);
        ctx.lineTo(x + rx, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - rx);
        ctx.lineTo(x, y + rx);
        ctx.quadraticCurveTo(x, y, x + rx, y);
        ctx.closePath();
      };
      ctx.save();
      traceRoundedRect();
      ctx.globalAlpha = fillAlpha;
      ctx.fillStyle = fillInk;
      ctx.fill();
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.globalAlpha = 0.58;
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 0.95;
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.arc(cx, cy, 0.85, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    () => svgCursor(buildRectangleSvg(hPx, ink, alpha, maxCssPx).svg, sizeW)
  );
}

/** A slanted chisel-tip highlighter cursor matching the beveled chisel profile. */
function chiselCursor(hPx: number, ink: string, alpha: number): string {
  const maxCssPx = effectiveMaxCssCursorPx();
  const { sizeW, sizeH, cx, cy, points } = computeChiselCursorGeometry(hPx, maxCssPx);
  const { fillInk, fillAlpha, modeKey } = resolveHighlighterCursorPaint(ink, alpha);
  const key = `chisel-poly|${sizeW}x${sizeH}|${fillInk}|${fillAlpha.toFixed(2)}|${modeKey}`;
  return renderPngCursor(
    key,
    sizeW,
    sizeH,
    cx,
    cy,
    (ctx) => {
      const traceChisel = () => {
        ctx.beginPath();
        ctx.moveTo(points[0][0], points[0][1]);
        for (let i = 1; i < points.length; i++) {
          ctx.lineTo(points[i][0], points[i][1]);
        }
        ctx.closePath();
      };
      ctx.save();
      ctx.lineJoin = 'round';
      traceChisel();
      ctx.globalAlpha = fillAlpha;
      ctx.fillStyle = fillInk;
      ctx.fill();
      ctx.globalAlpha = 0.55;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.globalAlpha = 0.62;
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 0.95;
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.arc(cx, cy, 0.85, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    () => svgCursor(buildChiselSvg(hPx, ink, alpha, maxCssPx).svg, sizeW)
  );
}

/** Fixed-size pen nib. A nib points at the cursor, so it doesn't scale. */
function penCursor(): string {
  return renderPngCursor(
    'pen-nib',
    24,
    24,
    2,
    22,
    (ctx) => {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(2, 22);
      ctx.lineTo(6, 21);
      ctx.lineTo(18, 9);
      ctx.lineTo(15, 6);
      ctx.lineTo(3, 18);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(14, 7);
      ctx.lineTo(17, 10);
      ctx.stroke();
      ctx.fillStyle = '#4f46e5';
      ctx.beginPath();
      ctx.arc(2.5, 21.5, 1.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    () => {
      const { svg, hotspotX, hotspotY } = buildPenSvg();
      return `url("data:image/svg+xml,${encodeURIComponent(applyEpochToSvg(svg))}") ${hotspotX} ${hotspotY}, crosshair`;
    }
  );
}

/** Fixed-size eraser icon cursor with hotspot at bottom-left erasing edge. */
function eraserIconCursor(): string {
  return renderPngCursor(
    'eraser-icon',
    24,
    24,
    4,
    19,
    (ctx) => {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(7, 21);
      ctx.lineTo(2.7, 16.7);
      ctx.quadraticCurveTo(1.7, 15.7, 2.7, 14.7);
      ctx.lineTo(12.3, 5.1);
      ctx.quadraticCurveTo(13.3, 4.1, 14.3, 5.1);
      ctx.lineTo(19.9, 10.7);
      ctx.quadraticCurveTo(20.9, 11.7, 19.9, 12.7);
      ctx.lineTo(13, 21);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(5, 11);
      ctx.lineTo(14, 20);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(4, 19, 1.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    () => {
      const { svg, hotspotX, hotspotY } = buildEraserIconSvg();
      return `url("data:image/svg+xml,${encodeURIComponent(applyEpochToSvg(svg))}") ${hotspotX} ${hotspotY}, crosshair`;
    }
  );
}

/** Crisp precision crosshair cursor for shape/polygon/measure/text tools. */
function precisionCrosshairCursor(): string {
  return renderPngCursor(
    'precision-crosshair',
    21,
    21,
    10.5,
    10.5,
    (ctx) => {
      const traceLines = () => {
        ctx.beginPath();
        ctx.moveTo(10.5, 2);
        ctx.lineTo(10.5, 7.5);
        ctx.moveTo(10.5, 13.5);
        ctx.lineTo(10.5, 19);
        ctx.moveTo(2, 10.5);
        ctx.lineTo(7.5, 10.5);
        ctx.moveTo(13.5, 10.5);
        ctx.lineTo(19, 10.5);
      };
      ctx.save();
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.92;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3.2;
      traceLines();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(10.5, 10.5, 2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.4;
      traceLines();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(10.5, 10.5, 1.15, 0, Math.PI * 2);
      ctx.fillStyle = '#0f172a';
      ctx.fill();
      ctx.restore();
    },
    () => {
      const { svg, size } = buildPrecisionCrosshairSvg();
      return svgCursor(svg, size);
    }
  );
}

/**
 * The width of the brush the given tool paints with, in page units, or null
 * for tools that don't paint a stroke.
 */
function brushWidth(tool: ToolType): number | null {
  const s = store.toolSettings;
  switch (tool) {
    case 'pen': return s.penWidth;
    case 'highlighter': return s.highlighterWidth;
    case 'eraser': return s.eraserWidth;
    default: return null;
  }
}

function inkColor(tool: ToolType): string {
  const s = store.toolSettings;
  if (tool === 'highlighter') return s.highlighterColor;
  if (tool === 'eraser') return 'rgba(239,68,68,0.85)';
  return s.penColor;
}

/**
 * Hardware-first cursor policy:
 * Uses OS/compositor hardware CSS PNG cursors (0ms tracking lag!) for all tools
 * whose cursor fits within the browser hardware cursor limit (`<= effectiveMaxCssCursorPx() - 6`).
 * Falls back to the floating DOM overlay (`#veditor-tool-cursor`) ONLY when a
 * size-scaled brush (`pen`, `highlighter`, `eraser`) exceeds the hardware cursor cap.
 */
export function shouldUseFloatingToolCursor(
  tool: ToolType,
  style: DrawingCursorType,
  _electron: boolean = isElectron(),
  zoom: number = store.zoom || 1
): boolean {
  const maxCssSize = effectiveMaxCssCursorPx() - 6;
  const safeZoom = Math.max(0.1, zoom || 1);
  const s = store.toolSettings;

  if (tool === 'pen') {
    if (style !== 'circle' && style !== 'dot') return false;
    return (s.penWidth || 3) * safeZoom > maxCssSize;
  }

  if (tool === 'highlighter') {
    const hlCursor = s.highlighterCursor || 'rectangle';
    if (hlCursor === 'crosshair') return false;
    return (s.highlighterWidth || 20) * safeZoom > maxCssSize;
  }

  if (tool === 'eraser') {
    const eraserCursor = s.eraserCursor || 'circle';
    if (eraserCursor !== 'circle') return false;
    return (s.eraserWidth || 24) * safeZoom > maxCssSize;
  }

  return false;
}

/**
 * Builds the SVG markup, hotspot, and memoization signature for the fallback
 * floating tool cursor overlay (used when brush size exceeds OS cursor limits),
 * or returns null when the hardware CSS cursor is used.
 */
export function buildFloatingToolCursorSpec(
  tool: ToolType,
  style: DrawingCursorType,
  zoom: number,
  electron: boolean = isElectron()
): FloatingCursorSpec | null {
  if (!shouldUseFloatingToolCursor(tool, style, electron, zoom)) return null;

  const s = store.toolSettings;
  const safeZoom = Math.max(0.1, zoom || 1);

  if (tool === 'eraser') {
    const eraserCursor = s.eraserCursor || 'circle';
    const onScreen = Math.min(MAX_FLOATING_CURSOR_PX, Math.max(1, (s.eraserWidth || 24) * safeZoom));
    const sizeKey = Math.round(onScreen * 2);
    if (eraserCursor === 'crosshair') {
      const { svg, hotspotX, hotspotY } = buildCrosshairSvg();
      return { svg, hotspotX, hotspotY, sig: 'eraser|crosshair' };
    }
    if (eraserCursor === 'dot') {
      const { svg, hotspot } = buildDotSvg(Math.min(24, Math.max(6, onScreen * 0.35)), 'rgba(239,68,68,0.85)');
      return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `eraser|dot|${sizeKey}` };
    }
    if (eraserCursor === 'eraser') {
      const { svg, hotspotX, hotspotY } = buildEraserIconSvg();
      return { svg, hotspotX, hotspotY, sig: 'eraser|icon' };
    }
    const { svg, hotspot } = buildRingSvg(onScreen);
    return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `eraser|circle|${sizeKey}` };
  }

  if (tool === 'highlighter') {
    const hlCursor = s.highlighterCursor || 'rectangle';
    const opacity = s.highlighterOpacity ?? 0.45;
    const color = s.highlighterColor || '#facc15';
    const onScreen = Math.min(MAX_FLOATING_CURSOR_PX, Math.max(1, (s.highlighterWidth || 20) * safeZoom));
    const sizeKey = Math.round(onScreen * 2);
    if (hlCursor === 'crosshair') {
      const { svg, hotspotX, hotspotY } = buildCrosshairSvg();
      return { svg, hotspotX, hotspotY, sig: 'hl|crosshair' };
    }
    if (hlCursor === 'chisel') {
      const { svg, hotspotX, hotspotY } = buildChiselSvg(onScreen, color, opacity, MAX_FLOATING_CURSOR_PX);
      return { svg, hotspotX, hotspotY, sig: `hl|chisel|${sizeKey}|${color}|${opacity}|${isPdfDarkModeActive() ? 'd' : 'l'}` };
    }
    if (hlCursor === 'circle') {
      const { svg, hotspot } = buildRingSvg(onScreen);
      return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `hl|circle|${sizeKey}` };
    }
    if (hlCursor === 'dot') {
      const { fillInk, fillAlpha, modeKey } = resolveHighlighterCursorPaint(color, opacity);
      const { svg, hotspot } = buildDotSvg(onScreen, fillInk, fillAlpha);
      return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `hl|dot|${sizeKey}|${fillInk}|${fillAlpha.toFixed(2)}|${modeKey}` };
    }
    const { svg, hotspotX, hotspotY } = buildRectangleSvg(onScreen, color, opacity, MAX_FLOATING_CURSOR_PX);
    return { svg, hotspotX, hotspotY, sig: `hl|rect|${sizeKey}|${color}|${opacity}|${isPdfDarkModeActive() ? 'd' : 'l'}` };
  }

  if (tool === 'pen') {
    const onScreen = Math.min(MAX_FLOATING_CURSOR_PX, Math.max(1, (s.penWidth || 3) * safeZoom));
    const sizeKey = Math.round(onScreen * 2);
    if (style === 'crosshair') {
      const { svg, hotspotX, hotspotY } = buildCrosshairSvg();
      return { svg, hotspotX, hotspotY, sig: 'pen|crosshair' };
    }
    if (style === 'circle') {
      const { svg, hotspot } = buildRingSvg(onScreen);
      return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `pen|circle|${sizeKey}` };
    }
    if (style === 'dot') {
      const color = s.penColor || '#4f46e5';
      const { svg, hotspot } = buildDotSvg(onScreen, color);
      return { svg, hotspotX: hotspot, hotspotY: hotspot, sig: `pen|dot|${sizeKey}|${color}` };
    }
    const { svg, hotspotX, hotspotY } = buildPenSvg();
    return { svg, hotspotX, hotspotY, sig: 'pen|nib' };
  }

  // Shapes (polygon, rectangle, ellipse, line, arrow), text, stamp, signature, measure,
  // and lasso tools use a crisp inline vector crosshair so it always renders synchronously on Linux.
  const { svg, hotspotX, hotspotY } = buildPrecisionCrosshairSvg();
  return { svg, hotspotX, hotspotY, sig: `${tool}|crosshair` };
}

/**
 * The CSS `cursor` value for the scratchpad canvas, given the active tool,
 * the user's cursor preference, and the zoom the page is drawn at.
 */
export function buildDrawingCursorSignature(
  tool: ToolType,
  zoom: number,
  ts: Pick<
    ToolSettings,
    | 'drawingCursor'
    | 'penWidth'
    | 'penColor'
    | 'eraserWidth'
    | 'eraserCursor'
    | 'highlighterWidth'
    | 'highlighterCursor'
    | 'highlighterColor'
    | 'highlighterOpacity'
  > = store.toolSettings,
  activeToolbarSlotId: string | null = store.activeToolbarSlotId
): string {
  const style = ts.drawingCursor || 'pen';
  const zoomKey = (Number.isFinite(zoom) && zoom > 0 ? zoom : 1).toFixed(3);
  return `${tool}|${style}|${zoomKey}|${ts.penWidth}|${ts.penColor}|${ts.eraserWidth}|${ts.eraserCursor || 'circle'}|${ts.highlighterWidth}|${ts.highlighterCursor || 'rectangle'}|${ts.highlighterColor}|${ts.highlighterOpacity ?? 0.45}|${isPdfDarkModeActive() ? 'd' : 'l'}|${activeToolbarSlotId || ''}|${getCrossCursorAssetVersion()}|e${cursorReapplyEpoch}`;
}

export function drawingCursorValue(
  tool: ToolType,
  style: DrawingCursorType,
  zoom: number
): string {
  // Select doesn't draw, so it keeps the normal arrow.
  if (tool === 'select') return 'default';
  // Hand pans the page instead of drawing.
  if (tool === 'hand') return 'grab';

  if (shouldUseFloatingToolCursor(tool, style, isElectron(), zoom)) {
    return 'none';
  }

  const width = brushWidth(tool);
  if (width === null) {
    return precisionCrosshairCursor();
  }

  const onScreen = width * zoom;

  if (tool === 'highlighter') {
    const s = store.toolSettings;
    const hlCursor = s.highlighterCursor || 'rectangle';
    const opacity = s.highlighterOpacity ?? 0.45;
    const color = s.highlighterColor || '#facc15';
    switch (hlCursor) {
      case 'rectangle':
        return rectangleCursor(onScreen, color, opacity);
      case 'chisel':
        return chiselCursor(onScreen, color, opacity);
      case 'circle':
        return ringCursor(onScreen);
      case 'dot': {
        const { fillInk, fillAlpha } = resolveHighlighterCursorPaint(color, opacity);
        return dotCursor(onScreen, fillInk, fillAlpha);
      }
      case 'crosshair':
      default:
        return crosshairCursor();
    }
  }

  if (tool === 'eraser') {
    const eraserCursor = store.toolSettings.eraserCursor || 'circle';
    switch (eraserCursor) {
      case 'circle':
        return ringCursor(onScreen);
      case 'dot':
        return dotCursor(Math.min(24, Math.max(6, onScreen * 0.35)), 'rgba(239,68,68,0.85)');
      case 'eraser':
        return eraserIconCursor();
      case 'crosshair':
      default:
        return crosshairCursor();
    }
  }

  switch (style) {
    case 'circle': return ringCursor(onScreen);
    case 'dot': return dotCursor(onScreen, inkColor(tool));
    case 'pen': return penCursor();
    case 'crosshair':
    default:
      return crosshairCursor();
  }
}
