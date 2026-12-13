import { paintNib } from '../../annotations/calligraphy';
import { normalizeHighlighterColor, renderSmoothStroke } from '../../annotations/spline';
import { highlighterPressure, modeOf } from '../../core/pen-modes';
import type { PenMode, ToolSettings } from '../../core/types';
import { getHexRelativeLuminance } from '../../utils/icons';
import { tr } from '../i18n';

type Ink = 'pen' | 'highlighter';
type Tip = PenMode | 'round' | 'chisel';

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
      x: 24 + 170 * t,
      y: 35 + amplitude * Math.sin(2 * Math.PI * t),
      pressure: 0.12 + 0.82 * Math.sin(Math.PI * t),
    };
  });
}
const strokes = { pen: sample(13), highlighter: sample(5), straight: sample(0) };

function drawTool(ctx: CanvasRenderingContext2D, tip: Tip, color: string) {
  ctx.translate(193, 35);
  ctx.rotate(-Math.PI / 6);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 0.8;
  ctx.strokeStyle = 'rgba(35,43,72,.45)';
  function part(path: string, fill: string | CanvasGradient) {
    const p = new Path2D(path);
    ctx.fillStyle = fill;
    ctx.fill(p);
    ctx.stroke(p);
  }
  const marker = tip === 'round' || tip === 'chisel';
  const r = marker ? 10 : 6;
  const shell = ctx.createLinearGradient(0, -r, 0, r);
  shell.addColorStop(0, '#b3bdd0');
  shell.addColorStop(0.27, '#fff');
  shell.addColorStop(0.64, '#e6ebf5');
  shell.addColorStop(1, '#98a3ba');
  const metal = ctx.createLinearGradient(0, -5, 0, 5);
  metal.addColorStop(0, '#606b83');
  metal.addColorStop(0.38, '#edf3ff');
  metal.addColorStop(1, '#48536a');
  if (marker) {
    part(tip === 'round' ? 'M15 -5H5a5 5 0 0 0 0 10H15Z' : 'M14 -6H4L-2 6H14Z', color);
    part('M10 -6H17V6H10Z', '#46506a');
  } else if (tip === 'basic') {
    part('M0 0L4 -2H9V2H4Z', color);
    part('M6 -2L17 -6V6L6 2Z', metal);
  } else if (tip === 'pressure') {
    part('M0 0Q7 -2 12 -5L18 -4V4L12 5Q7 2 0 0Z', metal);
    part('M0 0H10M12 0a1.5 1.5 0 1 0 -3 0a1.5 1.5 0 1 0 3 0', color);
  } else {
    part('M-1 -5L16 -4V4L1 5Z', metal);
    part('M-1 -5L1 5H4L2 -5Z', color);
  }
  part(`M15 -${r}H83V${r}H15Q12 0 15 -${r}Z`, shell);
  part(`M17 -${r}H23V${r}H17Z`, color);
  part('M30 -2H74V2H30Q27 0 30 -2Z', color);
}

export function syncInkPreview(root: HTMLElement, s: ToolSettings, tool: Ink) {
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
  ctx.save();
  ctx.setTransform(3, 0, 0, 3, 0, 0);
  drawTool(ctx, tip, color);
  ctx.restore();
  canvas.dataset.preview = key;
}
