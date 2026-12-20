import type { PDFDocument, PDFPage } from 'pdf-lib';
import type { CoverInscription } from '../core/types';
import { coverIconPath, isCoverEmoji } from '../core/cover-symbols';
import { escapeHtml } from '../utils/html';
import { getHexRelativeLuminance } from '../utils/icons';

export const DEFAULT_INSCRIPTION: Readonly<CoverInscription> = {
  text: '', position: 'middle', size: 'medium', color: '#242634', backdrop: true
};

const FONT = 'Manrope, Vazirmatn, system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
const MEASURE_FONT = `700 100px ${FONT}`;
let ruler: CanvasRenderingContext2D | null = null;

// Use the same proportions for shelf thumbnails, the live preview and PDF pages.
// Measure the whole line so joined scripts and compound emoji stay intact.
export function inscriptionLayout(value: CoverInscription, width: number, height: number, rightSpine = false) {
  const title = value.text.trim();
  const path = coverIconPath(value.symbol);
  const emoji = value.symbol?.kind === 'emoji' && isCoverEmoji(value.symbol.value) ? value.symbol.value : '';
  const text = emoji ? [emoji, title].filter(Boolean).join(' ') : title;
  const standalone = !title && Boolean(emoji || path);
  const color = /^#[0-9a-f]{6}$/i.test(value.color) ? value.color : DEFAULT_INSCRIPTION.color;
  const paper = (getHexRelativeLuminance(color) ?? 0) < 0.2 ? '#fffaf0' : '#171923';
  const direction: 'rtl' | 'ltr' = /[\u0590-\u08ff]/.test(text.match(/\p{Letter}/u)?.[0] ?? '') ? 'rtl' : 'ltr';
  if (!ruler && typeof document !== 'undefined') {
    ruler = document.createElement('canvas').getContext('2d');
    if (ruler) ruler.font = MEASURE_FONT;
  }
  if (ruler) ruler.direction = direction;
  const measured = ruler?.measureText(text);
  const em = measured ? measured.width / 100 : Array.from(text).length * 0.65;
  const size = value.size === 'large' ? 0.16 : value.size === 'small' ? 0.07 : 0.105;
  // A standalone symbol gets a square badge. With a title, reserve space on
  // its leading edge before fitting the entire line to the available width.
  const iconEm = path ? (standalone ? 1.23 : 1.06) : 0;
  const lead = path && title ? iconEm + 0.26 : 0;
  const span = standalone ? 1.65 : em + lead + 1;
  const font = Math.min(Math.min(width, height) * size * (standalone ? 1.65 : 1), width * 0.76 / span, height * 0.18);
  const x = width * (rightSpine ? 0.48 : 0.52);
  const y = height * (value.position === 'top' ? 0.16 : value.position === 'bottom' ? 0.82 : 0.5);
  const sign = direction === 'rtl' ? -1 : 1;
  const textX = x + sign * lead * font / 2;
  const iconX = lead ? x - sign * (em + lead - iconEm) * font / 2 : x;
  const offset = measured ? (measured.actualBoundingBoxAscent - measured.actualBoundingBoxDescent) / 200 : 0.32;
  return {
    text, color, direction, paper: value.backdrop ? paper : null, x, y, font,
    path, iconX, iconSize: font * iconEm, textX, baseline: y + font * offset,
    w: span * font, h: 1.65 * font, radius: font * (standalone ? 0.42 : 0.24)
  };
}

export function inscriptionSvg(value: CoverInscription | undefined, width: number, height: number, rightSpine = false): string {
  if (!value) return '';
  const l = inscriptionLayout(value, width, height, rightSpine);
  if (!l.text && !l.path) return '';
  const plate = l.paper
    ? `<rect x="${l.x - l.w / 2}" y="${l.y - l.h / 2}" width="${l.w}" height="${l.h}" rx="${l.radius}" fill="${l.paper}" />`
    : '';
  const icon = l.path
    ? `<path d="${l.path}" transform="translate(${l.iconX} ${l.y}) scale(${l.iconSize / 24}) translate(-12 -12)"
       fill="none" stroke="${l.color}" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>`
    : '';
  const text = l.text ? `<text x="${l.textX}" y="${l.baseline}" text-anchor="middle" direction="${l.direction}"
    fill="${l.color}" font-size="${l.font}" font-weight="700" font-family='${FONT}'
    style="white-space:pre;unicode-bidi:isolate">${escapeHtml(l.text)}</text>` : '';
  return plate + icon + text;
}

// Rasterize only the lettering strip. Browser shaping preserves Persian and
// color emoji across PDF viewers without embedding device-specific fonts.
export async function drawInscription(doc: PDFDocument, page: PDFPage, value: CoverInscription, rightSpine = false): Promise<void> {
  if (!value.text.trim() && !value.symbol) return;
  // The system fallback stack remains usable if an optional font fails to load.
  if (value.text) await document.fonts?.load(MEASURE_FONT, value.text).catch(() => undefined);
  const { width, height } = page.getSize();
  const l = inscriptionLayout(value, width, height, rightSpine);
  if (!l.text && !l.path) return;
  const scale = Math.min(4, 2400 / l.w, 1024 / l.h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(l.w * scale);
  canvas.height = Math.ceil(l.h * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Cannot render notebook cover text');
  ctx.scale(canvas.width / l.w, canvas.height / l.h);
  if (l.paper) {
    ctx.fillStyle = l.paper;
    if (ctx.roundRect) ctx.roundRect(0, 0, l.w, l.h, l.radius);
    else ctx.rect(0, 0, l.w, l.h);
    ctx.fill();
  }
  ctx.translate(l.w / 2 - l.x, l.h / 2 - l.y);
  if (l.path) {
    ctx.save();
    ctx.translate(l.iconX, l.y);
    ctx.scale(l.iconSize / 24, l.iconSize / 24);
    ctx.translate(-12, -12);
    ctx.strokeStyle = l.color;
    ctx.lineWidth = 1.85;
    ctx.lineJoin = ctx.lineCap = 'round';
    ctx.stroke(new Path2D(l.path));
    ctx.restore();
  }
  if (l.text) {
    ctx.font = `700 ${l.font}px ${FONT}`;
    ctx.direction = l.direction;
    ctx.textAlign = 'center';
    ctx.fillStyle = l.color;
    ctx.fillText(l.text, l.textX, l.baseline);
  }
  const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('Cannot encode notebook cover text');
  const image = await doc.embedPng(await png.arrayBuffer());
  page.drawImage(image, {
    x: l.x - l.w / 2, y: height - l.y - l.h / 2, width: l.w, height: l.h
  });
}
