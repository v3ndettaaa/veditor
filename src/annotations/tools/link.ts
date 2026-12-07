import { BoundingBox, LinkAnnotation, LinkTargetType, LinkVisualStyle, Point } from '../../core/types';

export const LINK_COLORS = [
  '#2563eb',
  '#4f46e5',
  '#0d9488',
  '#7c3aed',
  '#d97706',
  '#e11d48',
];

function hexToRgbTuple(color: string): [number, number, number] {
  const clean = (color || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(1, 3), 16),
      parseInt(clean.slice(3, 5), 16),
      parseInt(clean.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
      parseInt(clean[3] + clean[3], 16),
    ];
  }
  return [37, 99, 235];
}

function rgbaOf(color: string, alpha: number): string {
  const [r, g, b] = hexToRgbTuple(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Normalizes a user-entered URL and rejects unsafe schemes (`javascript:`, `data:`, `vbscript:`).
 * Prepends `https://` when no scheme is provided.
 */
export function normalizeLinkUrl(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') {
      if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\/\S+$/i.test(trimmed)) {
        return null;
      }
      return trimmed;
    }
    return null;
  }
  if (/\s/.test(trimmed)) return null;
  return `https://${trimmed}`;
}

export function defaultLinkLabel(
  targetType: LinkTargetType,
  targetPageIndex?: number,
  url?: string
): string {
  if (targetType === 'page') {
    const pageNum = Math.max(1, (targetPageIndex ?? 0) + 1);
    return `Go to Page ${pageNum}`;
  }
  const normalized = normalizeLinkUrl(url || '') || (url || '').trim();
  const stripped = normalized
    .replace(/^https?:\/\/(www\.)?/i, '')
    .replace(/^mailto:/i, '')
    .replace(/\/+$/, '');
  return stripped ? stripped.slice(0, 44) : 'Open Link';
}

export interface CreateLinkAnnotationOptions {
  id?: string;
  pageIndex: number;
  layerId?: string;
  targetType: LinkTargetType;
  targetPageIndex?: number;
  targetOffsetYRatio?: number;
  url?: string;
  label?: string;
  style?: LinkVisualStyle;
  color?: string;
  fontSize?: number;
  box?: BoundingBox;
  point?: Point;
}

export function createLinkAnnotation(opts: CreateLinkAnnotationOptions): LinkAnnotation {
  const now = Date.now();
  const fontSize = Math.max(8, Math.min(36, opts.fontSize ?? 11));
  const color = opts.color || '#2563eb';
  const style: LinkVisualStyle = opts.style || 'button';
  const targetPageIndex =
    opts.targetType === 'page' ? Math.max(0, Math.floor(opts.targetPageIndex ?? 0)) : undefined;
  const normalizedUrl =
    opts.targetType === 'url' ? normalizeLinkUrl(opts.url || '') ?? (opts.url || '').trim() : undefined;
  const label =
    (opts.label ?? '').trim() || defaultLinkLabel(opts.targetType, targetPageIndex, normalizedUrl);

  let box: BoundingBox;
  if (opts.box && opts.box.width >= 12 && opts.box.height >= 12) {
    box = {
      x: opts.box.x,
      y: opts.box.y,
      width: opts.box.width,
      height: opts.box.height,
    };
  } else {
    const autoW = Math.max(150, Math.min(360, Math.round(label.length * fontSize * 0.62 + 38)));
    const autoH = Math.max(24, Math.round(fontSize * 2.2));
    const anchorX = opts.point?.x ?? opts.box?.x ?? 40;
    const anchorY = opts.point?.y ?? opts.box?.y ?? 40;
    box = {
      x: anchorX,
      y: Math.max(0, anchorY - autoH / 2),
      width: autoW,
      height: autoH,
    };
  }

  return {
    id: opts.id || `ann_${Math.random().toString(36).substring(2, 10)}_${now.toString(36)}`,
    pageIndex: opts.pageIndex,
    layerId: opts.layerId || 'layer-default',
    type: 'link',
    box,
    createdAt: now,
    updatedAt: now,
    opacity: 1,
    targetType: opts.targetType,
    ...(targetPageIndex !== undefined ? { targetPageIndex } : {}),
    ...(opts.targetOffsetYRatio !== undefined ? { targetOffsetYRatio: opts.targetOffsetYRatio } : {}),
    ...(normalizedUrl ? { url: normalizedUrl } : {}),
    label,
    style,
    color,
    fontSize,
  };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawVectorArrowIcon(
  ctx: CanvasRenderingContext2D,
  x: number,
  cy: number,
  size: number,
  isUrl: boolean,
  color: string
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.3, size * 0.14);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  if (isUrl) {
    // Diagonal northeast external link arrow
    const s = size * 0.42;
    ctx.moveTo(x + size * 0.15, cy + s * 0.65);
    ctx.lineTo(x + size * 0.85, cy - s * 0.65);
    ctx.moveTo(x + size * 0.42, cy - s * 0.65);
    ctx.lineTo(x + size * 0.85, cy - s * 0.65);
    ctx.lineTo(x + size * 0.85, cy - s * 0.05);
  } else {
    // Right arrow -> for internal page jump
    const s = size * 0.34;
    ctx.moveTo(x + size * 0.1, cy);
    ctx.lineTo(x + size * 0.85, cy);
    ctx.moveTo(x + size * 0.56, cy - s);
    ctx.lineTo(x + size * 0.88, cy);
    ctx.lineTo(x + size * 0.56, cy + s);
  }
  ctx.stroke();
  ctx.restore();
}

function fitLabelWithEllipsis(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (maxWidth <= 4) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ell = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + ell).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? text.slice(0, lo) + ell : '';
}

export const linkTool = {
  renderToCanvas(
    ctx: CanvasRenderingContext2D,
    ann: LinkAnnotation,
    scale: number,
    isSelected: boolean = false
  ): void {
    const { x, y, width, height } = ann.box;
    if (width <= 0 || height <= 0) return;
    if (ann.style === 'invisible' && !isSelected) return;

    ctx.save();
    ctx.scale(scale, scale);
    ctx.globalAlpha = Math.max(0.05, Math.min(1, ann.opacity ?? 1));

    if (ann.rotation) {
      const cx = x + width / 2;
      const cy = y + height / 2;
      ctx.translate(cx, cy);
      ctx.rotate(ann.rotation);
      ctx.translate(-cx, -cy);
    }

    const color = ann.color || '#2563eb';
    const fontSize = Math.max(8, Math.min(36, ann.fontSize || 11));

    if (ann.style === 'invisible') {
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = rgbaOf(color, 0.7);
      ctx.fillStyle = rgbaOf(color, 0.06);
      ctx.lineWidth = 1;
      traceRoundedRect(ctx, x, y, width, height, 4);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (ann.style === 'subtle') {
      ctx.fillStyle = rgbaOf(color, 0.08);
      traceRoundedRect(ctx, x, y, width, height, 3);
      ctx.fill();

      ctx.strokeStyle = rgbaOf(color, 0.75);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(x + 2, y + height - 1.5);
      ctx.lineTo(x + width - 2, y + height - 1.5);
      ctx.stroke();

      const labelText = (ann.label || '').trim();
      if (labelText) {
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        ctx.fillStyle = color;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        const padX = 8;
        const fitted = fitLabelWithEllipsis(ctx, labelText, width - padX * 2);
        if (fitted) {
          ctx.fillText(fitted, x + padX, y + height / 2);
        }
      }
      ctx.restore();
      return;
    }

    // Default 'button' style matching sample-pdf.ts pill cards
    traceRoundedRect(ctx, x, y, width, height, 5);
    ctx.fillStyle = rgbaOf(color, 0.12);
    ctx.fill();
    ctx.strokeStyle = rgbaOf(color, 0.55);
    ctx.lineWidth = 1;
    ctx.stroke();

    const padX = 10;
    const iconSize = Math.max(10, Math.min(14, fontSize * 1.05));
    const cy = y + height / 2;
    drawVectorArrowIcon(ctx, x + padX, cy, iconSize, ann.targetType === 'url', color);

    const textStartX = x + padX + iconSize + 6;
    const maxTextW = width - (textStartX - x) - padX;
    const labelText = (ann.label || '').trim() || defaultLinkLabel(ann.targetType, ann.targetPageIndex, ann.url);
    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const fitted = fitLabelWithEllipsis(ctx, labelText, maxTextW);
    if (fitted) {
      ctx.fillText(fitted, textStartX, cy);
    }

    ctx.restore();
  },
};
