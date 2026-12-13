import { paintNib } from '../../annotations/calligraphy';
import { normalizeHighlighterColor, renderSmoothStroke } from '../../annotations/spline';
import { highlighterPressure, modeOf } from '../../core/pen-modes';
import type { ToolSettings } from '../../core/types';
import { getHexRelativeLuminance } from '../../utils/icons';
import { tr } from '../i18n';

type Ink = 'pen' | 'highlighter';

export function inkPreview(tool: Ink) {
  const label =
    tool === 'pen' ? tr('Pen preview', 'پیش‌نمایش قلم') : tr('Highlighter preview', 'پیش‌نمایش هایلایتر');
  return `<div class="gn-preview-stage"><canvas class="gn-preview-svg tl-${tool}-preview" role="img" aria-label="${label}" width="780" height="198"></canvas></div>`;
}

// Keep stable point arrays so the annotation renderer can reuse its path cache.
function sample(amplitude: number) {
  return Array.from({ length: 37 }, (_, i) => {
    const t = i / 36;
    return {
      x: 25 + 210 * t,
      y: 35 + amplitude * Math.sin(2 * Math.PI * t),
      pressure: 0.12 + 0.82 * Math.sin(Math.PI * t),
    };
  });
}
const strokes = { pen: sample(13), highlighter: sample(5), straight: sample(0) };

export function syncInkPreview(root: HTMLElement, s: ToolSettings, tool: Ink) {
  if (tool === 'highlighter') {
    const toggle = root.querySelector<HTMLButtonElement>('[data-hl-pressure]');
    const enabled = highlighterPressure(s);
    toggle?.setAttribute('aria-pressed', String(enabled));
    toggle?.querySelector('.gn-switch')?.classList.toggle('is-on', enabled);
  }
  const canvas = root.querySelector<HTMLCanvasElement>(`.tl-${tool}-preview`);
  if (!canvas) return;
  const marker = tool === 'highlighter';
  const tip = marker ? (s.highlighterTipShape ?? 'round') : modeOf(s);
  const color = marker ? s.highlighterColor : s.penColor;
  const opacity = marker ? (s.highlighterOpacity ?? 0.45) : (s.penOpacity ?? 1);
  const width = marker ? s.highlighterWidth : s.penWidth;
  const pressure = marker ? highlighterPressure(s) : tip === 'pressure';
  const straight = marker && s.highlighterStraightLine;
  const light = root.ownerDocument.body.classList.contains('theme-light');
  const key = [
    tip,
    color,
    opacity,
    width,
    pressure,
    straight,
    s.pressureCurve,
    s.pressureStrength,
    s.strokeSmoothing,
    s.highlighterBlendMode,
    light,
  ].join('|');
  if (canvas.dataset.preview === key) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const luminance = getHexRelativeLuminance(color);
  if (canvas.parentElement) {
    canvas.parentElement.style.backgroundColor =
      luminance !== null && light && luminance > 0.88
        ? '#424a60'
        : luminance !== null && !light && luminance < 0.08
          ? '#c4cce0'
          : '';
  }
  ctx.save();
  ctx.setTransform(3, 0, 0, 3, 0, 0);
  ctx.clearRect(0, 0, 260, 66);
  const points = straight ? strokes.straight : strokes[tool];
  // Compress large widths to fit the card while keeping every slider step visible.
  const size = marker
    ? (34 * Math.log1p(width / 24)) / Math.log1p(100 / 24)
    : (23 * Math.log1p(width / 12)) / Math.log1p(50 / 12);
  if (tip === 'calligraphy') {
    ctx.globalAlpha = opacity;
    paintNib(ctx, points, size, color);
  } else {
    ctx.globalAlpha = marker ? 1 : opacity;
    renderSmoothStroke(
      ctx,
      points,
      marker ? normalizeHighlighterColor(color, opacity) : color,
      size,
      s.pressureCurve,
      marker,
      pressure,
      s.pressureStrength,
      s.highlighterTipShape,
      s.strokeSmoothing,
      true,
      undefined,
      s.highlighterBlendMode
    );
  }
  ctx.restore();
  canvas.dataset.preview = key;
}

export function pressureRow() {
  return `<button type="button" class="gn-setting-row" data-hl-pressure>
    <span class="gn-setting-label"><svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M2 15Q6 1 12 8Q16 13 19 4Q17 18 10 12Q5 7 2 15Z"/></svg>
    <span>${tr('Pressure Sensitivity', 'حساسیت به فشار')}</span></span>
    <span class="gn-switch"><span class="gn-switch-thumb"></span></span></button>`;
}
