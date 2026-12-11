/**
 * Reading Tints & Document Paper Appearance Engine
 * Single source of truth for the 5 document reading tints across the live PDF
 * viewport, high-DPI canvas baking, Save As (PDF / PNG / JPEG), Print Studio,
 * and Snapshot capture.
 */

export type ReadingTintMode =
  | 'normal'
  | 'sepia'
  | 'cream'
  | 'soft-dark'
  | 'oled-dark';

export interface ReadingTintPreset {
  id: ReadingTintMode;
  labelEn: string;
  labelFa: string;
  shortLabelEn: string;
  shortLabelFa: string;
  /** CSS & Canvas2D `ctx.filter` string applied to raw PDF page bitmaps. */
  canvasFilter: string;
  /** Optional subtle multiplicative/overlay paper wash applied after filter (or null). */
  paperWash?: { color: string; composite: GlobalCompositeOperation; alpha: number };
  /** Page container / placeholder backdrop color so unrendered pages match seamlessly. */
  pageBackdrop: string;
  /** Swatch preview fill color for UI controls. */
  swatchBg: string;
  /** Swatch preview foreground line/text color for UI controls. */
  swatchFg: string;
  /** True when the page background becomes dark and needs screen-blended highlighters & light cursor rings. */
  isDark: boolean;
}

export const READING_TINT_MODES: readonly ReadingTintMode[] = [
  'normal',
  'sepia',
  'cream',
  'soft-dark',
  'oled-dark',
] as const;

export const READING_TINT_PRESETS: Record<ReadingTintMode, ReadingTintPreset> = {
  normal: {
    id: 'normal',
    labelEn: 'Normal',
    labelFa: 'عادی',
    shortLabelEn: 'Normal',
    shortLabelFa: 'عادی',
    canvasFilter: 'none',
    pageBackdrop: '#f8f9fc',
    swatchBg: '#ffffff',
    swatchFg: '#1f2937',
    isDark: false,
  },
  sepia: {
    id: 'sepia',
    labelEn: 'Sepia',
    labelFa: 'سپیا',
    shortLabelEn: 'Sepia',
    shortLabelFa: 'سپیا',
    canvasFilter: 'sepia(0.32) saturate(0.95) brightness(0.96) contrast(0.97)',
    paperWash: { color: '#f3e5c3', composite: 'multiply', alpha: 0.24 },
    pageBackdrop: '#efe4cc',
    swatchBg: '#efe3c6',
    swatchFg: '#433322',
    isDark: false,
  },
  cream: {
    id: 'cream',
    labelEn: 'Soft Cream',
    labelFa: 'کرم ملایم',
    shortLabelEn: 'Cream',
    shortLabelFa: 'کرم',
    canvasFilter: 'sepia(0.13) saturate(0.94) brightness(0.985) contrast(0.97)',
    paperWash: { color: '#faf3df', composite: 'multiply', alpha: 0.16 },
    pageBackdrop: '#f8f3e6',
    swatchBg: '#fbf6e9',
    swatchFg: '#353129',
    isDark: false,
  },
  'soft-dark': {
    id: 'soft-dark',
    labelEn: 'Soft Dark',
    labelFa: 'دارک ملایم',
    shortLabelEn: 'Soft',
    shortLabelFa: 'ملایم',
    canvasFilter: 'invert(0.84) hue-rotate(180deg) brightness(0.96) contrast(0.92)',
    pageBackdrop: '#24272d',
    swatchBg: '#2b2f37',
    swatchFg: '#e2e8f0',
    isDark: true,
  },
  'oled-dark': {
    id: 'oled-dark',
    labelEn: 'OLED Dark',
    labelFa: 'OLED معکوس',
    shortLabelEn: 'OLED',
    shortLabelFa: 'OLED',
    canvasFilter: 'invert(0.92) hue-rotate(180deg) brightness(0.95) contrast(1.05)',
    pageBackdrop: '#18191e',
    swatchBg: '#111216',
    swatchFg: '#f8fafc',
    isDark: true,
  },
};

export function isValidReadingTint(value: unknown): value is ReadingTintMode {
  return (
    value === 'normal' ||
    value === 'sepia' ||
    value === 'cream' ||
    value === 'soft-dark' ||
    value === 'oled-dark'
  );
}

/**
 * Resolves a valid ReadingTintMode, migrating legacy `invertDocumentOled` booleans seamlessly.
 */
export function normalizeReadingTint(
  tint?: unknown,
  legacyInvertDocumentOled?: boolean
): ReadingTintMode {
  if (isValidReadingTint(tint)) return tint;
  if (legacyInvertDocumentOled === true) return 'oled-dark';
  return 'normal';
}

export function getReadingTintPreset(tint?: ReadingTintMode | null): ReadingTintPreset {
  return READING_TINT_PRESETS[normalizeReadingTint(tint)];
}

export function isDarkReadingTint(tint?: ReadingTintMode | null): boolean {
  return getReadingTintPreset(tint).isDark;
}

export function getReadingTintFilter(tint?: ReadingTintMode | null): string {
  return getReadingTintPreset(tint).canvasFilter;
}

/**
 * Synchronizes document.body classes and data attributes for the active reading tint.
 * Keeps the legacy `invert-pdf-document` body class active for BOTH dark tints
 * (`soft-dark` and `oled-dark`) so existing dark-page screen-blend highlighters
 * and adaptive cursors continue working uniformly.
 */
export function applyReadingTintBodyClasses(tint: ReadingTintMode): void {
  if (typeof document === 'undefined' || !document.body) return;
  const resolved = normalizeReadingTint(tint);
  const preset = READING_TINT_PRESETS[resolved];
  document.body.dataset.readingTint = resolved;
  document.body.classList.toggle('invert-pdf-document', preset.isDark);
  document.body.classList.toggle('reading-tint-sepia', resolved === 'sepia');
  document.body.classList.toggle('reading-tint-cream', resolved === 'cream');
  document.body.classList.toggle('reading-tint-soft-dark', resolved === 'soft-dark');
  document.body.classList.toggle('reading-tint-oled-dark', resolved === 'oled-dark');
}

/**
 * Reads the active tint from DOM attributes with a fallback to the provided settings value.
 */
export function resolveActiveReadingTint(
  settingsTint?: ReadingTintMode,
  legacyInvert?: boolean
): ReadingTintMode {
  if (typeof document !== 'undefined' && document.body?.dataset?.readingTint) {
    const domTint = document.body.dataset.readingTint;
    if (isValidReadingTint(domTint)) return domTint;
  }
  return normalizeReadingTint(settingsTint, legacyInvert);
}

/**
 * Pixel-level fallback when Canvas2D `ctx.filter` is unavailable (e.g. older WebViews).
 */
export function applyReadingTintPixelFallback(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  tint: ReadingTintMode
): void {
  if (tint === 'normal') return;
  try {
    const img = ctx.getImageData(0, 0, width, height);
    const data = img.data;
    if (tint === 'oled-dark' || tint === 'soft-dark') {
      const floor = tint === 'soft-dark' ? 36 : 18;
      const ceil = tint === 'soft-dark' ? 228 : 242;
      const scale = tint === 'soft-dark' ? 0.86 : 0.96;
      const offset = tint === 'soft-dark' ? 24 : 12;
      for (let i = 0; i < data.length; i += 4) {
        const invR = 255 - data[i];
        const invG = 255 - data[i + 1];
        const invB = 255 - data[i + 2];
        const mid = Math.max(invR, invG, invB) + Math.min(invR, invG, invB);
        data[i] = Math.max(floor, Math.min(ceil, Math.round((mid - invR) * scale + offset)));
        data[i + 1] = Math.max(floor, Math.min(ceil, Math.round((mid - invG) * scale + offset)));
        data[i + 2] = Math.max(floor, Math.min(ceil, Math.round((mid - invB) * scale + offset)));
      }
    } else if (tint === 'sepia' || tint === 'cream') {
      const mix = tint === 'sepia' ? 0.34 : 0.14;
      const bright = tint === 'sepia' ? 0.96 : 0.985;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const sr = Math.min(255, r * 0.393 + g * 0.769 + b * 0.189);
        const sg = Math.min(255, r * 0.349 + g * 0.686 + b * 0.168);
        const sb = Math.min(255, r * 0.272 + g * 0.534 + b * 0.131);
        data[i] = Math.max(0, Math.min(255, Math.round((r * (1 - mix) + sr * mix) * bright)));
        data[i + 1] = Math.max(0, Math.min(255, Math.round((g * (1 - mix) + sg * mix) * bright)));
        data[i + 2] = Math.max(0, Math.min(255, Math.round((b * (1 - mix) + sb * mix) * bright)));
      }
    }
    ctx.putImageData(img, 0, 0);
  } catch (_) {
    // Ignore pixel-read failures on tainted/restricted canvases
  }
}

/**
 * Draws a source PDF bitmap onto `targetCtx` with the exact Reading Tint filter + paper wash.
 */
export function drawWithReadingTint(
  targetCtx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  tint: ReadingTintMode
): void {
  const preset = getReadingTintPreset(tint);
  const hasFilter = typeof (targetCtx as any).filter === 'string';

  targetCtx.save();
  if (hasFilter) {
    targetCtx.filter = preset.canvasFilter;
  }
  targetCtx.drawImage(source, 0, 0, targetWidth, targetHeight);
  if (hasFilter) {
    targetCtx.filter = 'none';
  }
  targetCtx.restore();

  if (preset.id !== 'normal' && !hasFilter) {
    applyReadingTintPixelFallback(targetCtx, targetWidth, targetHeight, preset.id);
  }

  if (preset.paperWash) {
    targetCtx.save();
    targetCtx.globalCompositeOperation = preset.paperWash.composite;
    targetCtx.globalAlpha = preset.paperWash.alpha;
    targetCtx.fillStyle = preset.paperWash.color;
    targetCtx.fillRect(0, 0, targetWidth, targetHeight);
    targetCtx.restore();
  }
}

/**
 * Creates a tinted copy of a raw PDF page canvas (returns `source` directly when `normal`).
 */
export function createTintedPageCanvas(
  source: HTMLCanvasElement,
  tint: ReadingTintMode
): HTMLCanvasElement {
  const resolved = normalizeReadingTint(tint);
  if (resolved === 'normal' || typeof document === 'undefined') return source;
  const tinted = document.createElement('canvas');
  tinted.width = source.width;
  tinted.height = source.height;
  const ctx = tinted.getContext('2d');
  if (!ctx) return source;
  drawWithReadingTint(ctx, source, tinted.width, tinted.height, resolved);
  return tinted;
}
