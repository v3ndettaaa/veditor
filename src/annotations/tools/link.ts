import { resolveAnnotationFontCss } from '../../core/fonts';
import { containsRtl } from '../../utils/bidi';
import {
  BoundingBox,
  LinkAnnotation,
  LinkBorderStyle,
  LinkIconType,
  LinkTargetType,
  LinkVisualStyle,
  Point
} from '../../core/types';

export const LINK_COLORS: readonly string[] = [
  '#2563eb',
  '#4f46e5',
  '#7c3aed',
  '#e11d48',
  '#ea580c',
  '#d97706',
  '#059669',
  '#0d9488',
  '#334155',
  '#0f172a',
];

export const LINK_STYLES: readonly LinkVisualStyle[] = [
  'button',
  'solid',
  'outline',
  'pill',
  'subtle',
  'invisible',
];

export const LINK_ICONS: readonly Exclude<LinkIconType, 'custom'>[] = [
  'auto',
  'none',
  'arrow-right',
  'external',
  'bookmark',
  'star',
  'home',
  'info',
  'globe',
  'play',
  'file',
  'pin',
  'check',
  'mail',
  'heart',
  'book',
  'link',
  'bolt',
  'target',
  'bulb',
];

const MAX_LINK_ICON_CACHE = 32;
const customIconImageCache = new Map<string, HTMLImageElement>();

function setCachedCustomIconImage(key: string, img: HTMLImageElement): void {
  if (customIconImageCache.has(key)) {
    customIconImageCache.delete(key);
  }
  customIconImageCache.set(key, img);
  while (customIconImageCache.size > MAX_LINK_ICON_CACHE) {
    const oldestKey = customIconImageCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = customIconImageCache.get(oldestKey);
    customIconImageCache.delete(oldestKey);
    if (evicted) evicted.src = '';
  }
}

function getCachedCustomIconImage(dataUrl: string): HTMLImageElement | null {
  if (!dataUrl || typeof Image === 'undefined') return null;
  const cached = customIconImageCache.get(dataUrl);
  if (cached) {
    setCachedCustomIconImage(dataUrl, cached);
    return cached.complete && cached.naturalWidth > 0 ? cached : null;
  }
  const img = new Image();
  img.onload = () => {
    window.app?.repaintAllRenderedAnnotations?.();
  };
  img.src = dataUrl;
  setCachedCustomIconImage(dataUrl, img);
  return img.complete && img.naturalWidth > 0 ? img : null;
}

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
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

/**
 * Picks crisp readable text color (`#0f172a` or `#ffffff`) against any hex background color
 * using WCAG relative luminance.
 */
export function contrastTextColor(hex: string): string {
  const [r, g, b] = hexToRgbTuple(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.42 ? '#0f172a' : '#ffffff';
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
  textColor?: string;
  fillColor?: string;
  fillOpacity?: number;
  borderWidth?: number;
  borderStyle?: LinkBorderStyle;
  cornerRadius?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  icon?: LinkIconType;
  iconPosition?: 'left' | 'right';
  customIconEmoji?: string;
  customIconDataUrl?: string;
  shadow?: boolean;
  subtitle?: string;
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
  const cleanSubtitle = opts.subtitle?.trim() || undefined;
  const cleanEmoji = opts.customIconEmoji?.trim() || undefined;
  const cleanDataUrl = opts.customIconDataUrl?.trim() || undefined;
  const icon: LinkIconType =
    opts.icon || (cleanEmoji || cleanDataUrl ? 'custom' : 'auto');
  const hasIcon = icon !== 'none';

  let box: BoundingBox;
  if (opts.box && opts.box.width >= 12 && opts.box.height >= 12) {
    box = {
      x: opts.box.x,
      y: opts.box.y,
      width: opts.box.width,
      height: opts.box.height,
    };
  } else {
    const longestText = cleanSubtitle && cleanSubtitle.length > label.length ? cleanSubtitle : label;
    const iconExtra = hasIcon ? Math.round(fontSize * 1.45 + 6) : 0;
    const autoW = Math.max(150, Math.min(420, Math.round(longestText.length * fontSize * 0.62 + 28 + iconExtra)));
    const autoH = cleanSubtitle
      ? Math.max(38, Math.round(fontSize * 3.15))
      : Math.max(24, Math.round(fontSize * 2.2));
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
    ...(opts.textColor ? { textColor: opts.textColor } : {}),
    ...(opts.fillColor ? { fillColor: opts.fillColor } : {}),
    ...(opts.fillOpacity !== undefined ? { fillOpacity: Math.max(0, Math.min(1, opts.fillOpacity)) } : {}),
    ...(opts.borderWidth !== undefined ? { borderWidth: Math.max(0, Math.min(6, opts.borderWidth)) } : {}),
    ...(opts.borderStyle ? { borderStyle: opts.borderStyle } : {}),
    ...(opts.cornerRadius !== undefined ? { cornerRadius: Math.max(0, Math.min(24, opts.cornerRadius)) } : {}),
    ...(opts.fontWeight ? { fontWeight: opts.fontWeight } : {}),
    ...(opts.textAlign ? { textAlign: opts.textAlign } : {}),
    ...(opts.icon ? { icon: opts.icon } : cleanEmoji || cleanDataUrl ? { icon: 'custom' as const } : {}),
    ...(opts.iconPosition ? { iconPosition: opts.iconPosition } : {}),
    ...(cleanEmoji ? { customIconEmoji: cleanEmoji } : {}),
    ...(cleanDataUrl ? { customIconDataUrl: cleanDataUrl } : {}),
    ...(opts.shadow !== undefined ? { shadow: opts.shadow } : {}),
    ...(cleanSubtitle ? { subtitle: cleanSubtitle } : {}),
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

export function resolveEffectiveLinkIcon(
  icon: LinkIconType | undefined,
  targetType: LinkTargetType
): Exclude<LinkIconType, 'auto'> {
  if (!icon || icon === 'auto') {
    return targetType === 'url' ? 'external' : 'arrow-right';
  }
  return icon;
}

function drawLinkVectorIcon(
  ctx: CanvasRenderingContext2D,
  x: number,
  cy: number,
  size: number,
  iconType: Exclude<LinkIconType, 'auto' | 'none'>,
  color: string
): void {
  const cx = x + size * 0.5;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1.25, size * 0.135);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();

  switch (iconType) {
    case 'external': {
      const s = size * 0.36;
      ctx.moveTo(cx - s, cy + s);
      ctx.lineTo(cx + s, cy - s);
      ctx.moveTo(cx - s * 0.05, cy - s);
      ctx.lineTo(cx + s, cy - s);
      ctx.lineTo(cx + s, cy + s * 0.05);
      ctx.stroke();
      break;
    }
    case 'bookmark': {
      const w = size * 0.56;
      const h = size * 0.72;
      const lx = cx - w * 0.5;
      const ty = cy - h * 0.5;
      ctx.moveTo(lx, ty + h * 0.12);
      ctx.quadraticCurveTo(lx, ty, lx + w * 0.16, ty);
      ctx.lineTo(lx + w * 0.84, ty);
      ctx.quadraticCurveTo(lx + w, ty, lx + w, ty + h * 0.12);
      ctx.lineTo(lx + w, ty + h);
      ctx.lineTo(cx, ty + h * 0.72);
      ctx.lineTo(lx, ty + h);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'star': {
      const outer = size * 0.44;
      const inner = outer * 0.44;
      for (let i = 0; i < 10; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? outer : inner;
        const px = cx + Math.cos(angle) * r;
        const py = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'home': {
      const hw = size * 0.4;
      const hh = size * 0.38;
      ctx.moveTo(cx - hw, cy - hh * 0.05);
      ctx.lineTo(cx, cy - hh);
      ctx.lineTo(cx + hw, cy - hh * 0.05);
      ctx.moveTo(cx - hw * 0.72, cy + hh * 0.12);
      ctx.lineTo(cx - hw * 0.72, cy + hh);
      ctx.lineTo(cx + hw * 0.72, cy + hh);
      ctx.lineTo(cx + hw * 0.72, cy + hh * 0.12);
      ctx.stroke();
      break;
    }
    case 'info': {
      const r = size * 0.42;
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, cy - r * 0.05);
      ctx.lineTo(cx, cy + r * 0.45);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy - r * 0.42, Math.max(0.7, size * 0.065), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'globe': {
      const r = size * 0.42;
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - r, cy);
      ctx.lineTo(cx + r, cy);
      ctx.stroke();
      ctx.beginPath();
      if (typeof ctx.ellipse === 'function') {
        ctx.ellipse(cx, cy, r * 0.45, r, 0, 0, Math.PI * 2);
      } else {
        ctx.moveTo(cx, cy - r);
        ctx.lineTo(cx, cy + r);
      }
      ctx.stroke();
      break;
    }
    case 'play': {
      const s = size * 0.36;
      ctx.moveTo(cx - s * 0.65, cy - s);
      ctx.lineTo(cx + s * 0.95, cy);
      ctx.lineTo(cx - s * 0.65, cy + s);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'file': {
      const w = size * 0.62;
      const h = size * 0.78;
      const lx = cx - w * 0.5;
      const ty = cy - h * 0.5;
      const fold = w * 0.35;
      ctx.moveTo(lx, ty);
      ctx.lineTo(lx + w - fold, ty);
      ctx.lineTo(lx + w, ty + fold);
      ctx.lineTo(lx + w, ty + h);
      ctx.lineTo(lx, ty + h);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(lx + w - fold, ty);
      ctx.lineTo(lx + w - fold, ty + fold);
      ctx.lineTo(lx + w, ty + fold);
      ctx.stroke();
      break;
    }
    case 'pin': {
      const r = size * 0.28;
      ctx.arc(cx, cy - size * 0.12, r, Math.PI * 0.85, Math.PI * 0.15, false);
      ctx.lineTo(cx, cy + size * 0.44);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy - size * 0.12, r * 0.35, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'check': {
      const s = size * 0.4;
      ctx.moveTo(cx - s, cy + s * 0.05);
      ctx.lineTo(cx - s * 0.2, cy + s * 0.75);
      ctx.lineTo(cx + s, cy - s * 0.65);
      ctx.stroke();
      break;
    }
    case 'mail': {
      const w = size * 0.8;
      const h = size * 0.58;
      const lx = cx - w * 0.5;
      const ty = cy - h * 0.5;
      ctx.rect(lx, ty, w, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(lx, ty + h * 0.1);
      ctx.lineTo(cx, cy + h * 0.08);
      ctx.lineTo(lx + w, ty + h * 0.1);
      ctx.stroke();
      break;
    }
    case 'heart': {
      const s = size * 0.42;
      ctx.moveTo(cx, cy + s * 0.88);
      ctx.bezierCurveTo(cx - s * 1.25, cy + s * 0.1, cx - s * 1.15, cy - s * 0.95, cx, cy - s * 0.28);
      ctx.bezierCurveTo(cx + s * 1.15, cy - s * 0.95, cx + s * 1.25, cy + s * 0.1, cx, cy + s * 0.88);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'book': {
      const w = size * 0.42;
      const h = size * 0.34;
      ctx.moveTo(cx, cy - h * 0.65);
      ctx.quadraticCurveTo(cx - w * 0.45, cy - h, cx - w, cy - h * 0.8);
      ctx.lineTo(cx - w, cy + h * 0.8);
      ctx.quadraticCurveTo(cx - w * 0.45, cy + h * 0.6, cx, cy + h);
      ctx.quadraticCurveTo(cx + w * 0.45, cy + h * 0.6, cx + w, cy + h * 0.8);
      ctx.lineTo(cx + w, cy - h * 0.8);
      ctx.quadraticCurveTo(cx + w * 0.45, cy - h, cx, cy - h * 0.65);
      ctx.moveTo(cx, cy - h * 0.65);
      ctx.lineTo(cx, cy + h);
      ctx.stroke();
      break;
    }
    case 'link': {
      const rx = size * 0.22;
      const ry = size * 0.14;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-Math.PI / 4);
      ctx.beginPath();
      ctx.arc(-rx * 0.55, 0, ry, Math.PI * 0.5, Math.PI * 1.5);
      ctx.lineTo(0, -ry);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(rx * 0.55, 0, ry, -Math.PI * 0.5, Math.PI * 0.5);
      ctx.lineTo(0, ry);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-rx * 0.25, 0);
      ctx.lineTo(rx * 0.25, 0);
      ctx.stroke();
      ctx.restore();
      break;
    }
    case 'bolt': {
      const s = size * 0.42;
      ctx.moveTo(cx + s * 0.12, cy - s);
      ctx.lineTo(cx - s * 0.55, cy + s * 0.1);
      ctx.lineTo(cx + s * 0.05, cy + s * 0.1);
      ctx.lineTo(cx - s * 0.12, cy + s);
      ctx.lineTo(cx + s * 0.55, cy - s * 0.1);
      ctx.lineTo(cx - s * 0.05, cy - s * 0.1);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'target': {
      const rOuter = size * 0.38;
      ctx.arc(cx, cy, rOuter, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter * 0.56, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter * 0.2, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'bulb': {
      const r = size * 0.28;
      ctx.arc(cx, cy - size * 0.08, r, Math.PI * 0.78, Math.PI * 0.22, false);
      ctx.lineTo(cx + r * 0.48, cy + size * 0.26);
      ctx.lineTo(cx - r * 0.48, cy + size * 0.26);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.42, cy + size * 0.4);
      ctx.lineTo(cx + r * 0.42, cy + size * 0.4);
      ctx.stroke();
      break;
    }
    case 'arrow-right':
    default: {
      const s = size * 0.34;
      ctx.moveTo(x + size * 0.12, cy);
      ctx.lineTo(x + size * 0.85, cy);
      ctx.moveTo(x + size * 0.56, cy - s);
      ctx.lineTo(x + size * 0.88, cy);
      ctx.lineTo(x + size * 0.56, cy + s);
      ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

function applyBorderDash(
  ctx: CanvasRenderingContext2D,
  style: LinkBorderStyle | undefined,
  borderWidth: number
): void {
  if (typeof ctx.setLineDash !== 'function') return;
  if (style === 'dashed') {
    ctx.setLineDash([Math.max(4, borderWidth * 3), Math.max(3, borderWidth * 2)]);
  } else if (style === 'dotted') {
    ctx.setLineDash([Math.max(1.2, borderWidth * 1.1), Math.max(2.5, borderWidth * 2.2)]);
  } else {
    ctx.setLineDash([]);
  }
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

export interface SelectReleaseLinkCheck {
  hasPendingLink: boolean;
  movedDist: number;
  additive?: boolean;
  isHandleDrag?: boolean;
  button?: number;
}

/**
 * Determines whether releasing a pointer on a link under the Select & Transform tool
 * should follow the link (clean primary click < 4pt) versus keeping/modifying selection.
 */
export function shouldFollowLinkOnSelectUp(check: SelectReleaseLinkCheck): boolean {
  if (!check.hasPendingLink) return false;
  if (check.additive || check.isHandleDrag) return false;
  if (check.button !== undefined && check.button !== 0) return false;
  return check.movedDist < 4;
}

function renderLinkContent(
  ctx: CanvasRenderingContext2D,
  ann: LinkAnnotation,
  fgColor: string,
  subtitleAlpha: number = 0.78
): void {
  const { x, y, width, height } = ann.box;
  const fontSize = Math.max(8, Math.min(36, ann.fontSize || 11));
  const weightNum = ann.fontWeight === 'normal' ? 500 : 700;
  const iconKind = resolveEffectiveLinkIcon(ann.icon, ann.targetType);
  const showIcon = iconKind !== 'none' && width >= 28;
  const iconSize = showIcon ? Math.max(9, Math.min(18, fontSize * 1.05)) : 0;
  const iconGap = showIcon ? Math.max(4, Math.round(fontSize * 0.45)) : 0;
  const iconPos = ann.iconPosition === 'right' ? 'right' : 'left';
  const align = ann.textAlign ?? 'left';
  const padX = Math.max(6, Math.min(14, Math.round(height * 0.28)));

  const labelText = (ann.label || '').trim() || defaultLinkLabel(ann.targetType, ann.targetPageIndex, ann.url);
  const subtitleText = (ann.subtitle || '').trim();
  const hasSubtitle = Boolean(subtitleText && height >= 32);

  const linkFontCss = resolveAnnotationFontCss('Manrope');
  const labelFont = `${weightNum} ${fontSize}px ${linkFontCss}`;
  const subFontSize = Math.max(8, Math.round(fontSize * 0.78));
  const subFont = `500 ${subFontSize}px ${linkFontCss}`;

  const innerW = Math.max(8, width - padX * 2);
  const maxTextW = Math.max(6, innerW - (showIcon ? iconSize + iconGap : 0));

  ctx.font = labelFont;
  const fittedLabel = fitLabelWithEllipsis(ctx, labelText, maxTextW);
  const labelMeasuredW = fittedLabel ? ctx.measureText(fittedLabel).width : 0;

  let fittedSub = '';
  let subMeasuredW = 0;
  if (hasSubtitle) {
    ctx.font = subFont;
    fittedSub = fitLabelWithEllipsis(ctx, subtitleText, maxTextW);
    subMeasuredW = fittedSub ? ctx.measureText(fittedSub).width : 0;
  }

  const contentTextW = Math.max(labelMeasuredW, subMeasuredW);
  const totalBlockW = contentTextW + (showIcon ? iconSize + (contentTextW > 0 ? iconGap : 0) : 0);

  let blockStartX = x + padX;
  if (align === 'center') {
    blockStartX = x + Math.max(padX, (width - totalBlockW) * 0.5);
  } else if (align === 'right') {
    blockStartX = x + Math.max(padX, width - padX - totalBlockW);
  }

  let iconX = blockStartX;
  let textStartX = blockStartX;
  if (showIcon) {
    if (iconPos === 'right') {
      textStartX = blockStartX;
      iconX = blockStartX + contentTextW + (contentTextW > 0 ? iconGap : 0);
    } else {
      iconX = blockStartX;
      textStartX = blockStartX + iconSize + iconGap;
    }
  }

  const cy = y + height * 0.5;
  if (showIcon) {
    if (iconKind === 'custom') {
      if (ann.customIconDataUrl) {
        const img = getCachedCustomIconImage(ann.customIconDataUrl);
        if (img && typeof ctx.drawImage === 'function') {
          ctx.drawImage(img, iconX, cy - iconSize * 0.5, iconSize, iconSize);
        }
      } else if (ann.customIconEmoji) {
        ctx.save();
        ctx.font = `${Math.round(iconSize * 0.95)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = fgColor;
        ctx.fillText(ann.customIconEmoji, iconX + iconSize * 0.5, cy + 0.5);
        ctx.restore();
      }
    } else {
      drawLinkVectorIcon(
        ctx,
        iconX,
        cy,
        iconSize,
        iconKind as Exclude<LinkIconType, 'auto' | 'none' | 'custom'>,
        fgColor
      );
    }
  }

  let textAnchorX = textStartX;
  if (align === 'center') {
    textAnchorX = textStartX + contentTextW * 0.5;
    ctx.textAlign = 'center';
  } else if (align === 'right') {
    textAnchorX = textStartX + contentTextW;
    ctx.textAlign = 'right';
  } else {
    ctx.textAlign = 'left';
  }

  ctx.textBaseline = 'middle';
  ctx.fillStyle = fgColor;

  if (hasSubtitle && fittedSub) {
    const gap = Math.max(2, Math.round(fontSize * 0.18));
    const totalH = fontSize + subFontSize + gap;
    const labelY = cy - totalH * 0.5 + fontSize * 0.5;
    const subY = labelY + fontSize * 0.5 + gap + subFontSize * 0.5;

    ctx.font = labelFont;
    if (fittedLabel) {
      if ('direction' in ctx) ctx.direction = containsRtl(fittedLabel) ? 'rtl' : 'ltr';
      ctx.fillText(fittedLabel, textAnchorX, labelY);
    }

    ctx.save();
    ctx.globalAlpha *= subtitleAlpha;
    ctx.font = subFont;
    if ('direction' in ctx) ctx.direction = containsRtl(fittedSub) ? 'rtl' : 'ltr';
    ctx.fillText(fittedSub, textAnchorX, subY);
    ctx.restore();
  } else if (fittedLabel) {
    ctx.font = labelFont;
    if ('direction' in ctx) ctx.direction = containsRtl(fittedLabel) ? 'rtl' : 'ltr';
    ctx.fillText(fittedLabel, textAnchorX, cy);
  }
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

    const accent = ann.color || '#2563eb';
    const fillBase = ann.fillColor || accent;

    if (ann.style === 'invisible') {
      ctx.setLineDash?.([4, 3]);
      ctx.strokeStyle = rgbaOf(accent, 0.72);
      ctx.fillStyle = rgbaOf(accent, 0.06);
      ctx.lineWidth = 1;
      traceRoundedRect(ctx, x, y, width, height, Math.min(6, ann.cornerRadius ?? 4));
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (ann.style === 'subtle') {
      const fillAlpha = ann.fillOpacity ?? 0.08;
      if (fillAlpha > 0) {
        ctx.fillStyle = rgbaOf(fillBase, fillAlpha);
        traceRoundedRect(ctx, x, y, width, height, Math.min(12, ann.cornerRadius ?? 3));
        ctx.fill();
      }

      const bWidth = Math.max(0.75, ann.borderWidth ?? 1.25);
      if (bWidth > 0) {
        ctx.save();
        applyBorderDash(ctx, ann.borderStyle, bWidth);
        ctx.strokeStyle = rgbaOf(accent, 0.78);
        ctx.lineWidth = bWidth;
        ctx.beginPath();
        ctx.moveTo(x + 2, y + height - Math.max(1, bWidth));
        ctx.lineTo(x + width - 2, y + height - Math.max(1, bWidth));
        ctx.stroke();
        ctx.restore();
      }

      const fg = ann.textColor || accent;
      renderLinkContent(ctx, { ...ann, icon: ann.icon ?? 'none' }, fg);
      ctx.restore();
      return;
    }

    const isSolid = ann.style === 'solid';
    const isOutline = ann.style === 'outline';
    const isPill = ann.style === 'pill';

    const radius = isPill
      ? Math.min(width, height) * 0.5
      : Math.max(0, Math.min(24, ann.cornerRadius ?? 6));

    const defaultFillAlpha = isSolid ? 1 : isOutline ? 0 : isPill ? 0.14 : 0.12;
    const fillAlpha = ann.fillOpacity !== undefined ? ann.fillOpacity : defaultFillAlpha;

    const defaultBorderW = isSolid ? 0 : isOutline ? 1.5 : 1;
    const borderW = ann.borderWidth !== undefined ? ann.borderWidth : defaultBorderW;

    traceRoundedRect(ctx, x, y, width, height, radius);

    // Optional soft elevation shadow
    if (ann.shadow) {
      ctx.save();
      ctx.shadowColor = rgbaOf('#0f172a', isSolid ? 0.22 : 0.14);
      ctx.shadowBlur = 7;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 2.5;
      ctx.fillStyle = fillAlpha > 0 ? rgbaOf(fillBase, fillAlpha) : 'rgba(255, 255, 255, 0.92)';
      ctx.fill();
      ctx.restore();
    } else if (fillAlpha > 0) {
      ctx.fillStyle = rgbaOf(fillBase, fillAlpha);
      ctx.fill();
    }

    if (borderW > 0) {
      ctx.save();
      applyBorderDash(ctx, ann.borderStyle, borderW);
      ctx.strokeStyle = isSolid
        ? rgbaOf(accent, 0.92)
        : rgbaOf(accent, isOutline ? 0.88 : 0.55);
      ctx.lineWidth = borderW;
      traceRoundedRect(ctx, x, y, width, height, radius);
      ctx.stroke();
      ctx.restore();
    }

    const fgColor = ann.textColor || (isSolid ? contrastTextColor(fillBase) : accent);
    renderLinkContent(ctx, ann, fgColor, isSolid ? 0.86 : 0.78);

    ctx.restore();
  },
};
