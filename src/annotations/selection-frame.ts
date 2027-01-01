import type { BoundingBox, Point } from '../core/types';
import type { HandleType, ShapeHandleMetrics } from './selection';

export interface Grip extends Point {
  id: Exclude<HandleType, 'body' | null>;
  kind: 'corner' | 'vertex' | 'horizontal' | 'vertical' | 'rotate';
  grabRadius: number;
}

export interface SelectionFrame {
  bounds: BoundingBox;
  contour: Point[] | null;
  closed: boolean;
  grips: Grip[];
  metrics: ShapeHandleMetrics;
  zoom: number;
}

function paintRotationButton(ctx: CanvasRenderingContext2D, accent: string): void {
  ctx.beginPath();
  ctx.arc(0, 0, 9.5, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, 4.6, 0.22, Math.PI * 1.84);
  ctx.moveTo(4.2, -5.5);
  ctx.lineTo(4.2, -1.9);
  ctx.lineTo(0.6, -1.9);
  ctx.stroke();
}

/** Draw in page coordinates, keeping strokes and the rotation icon sized in CSS pixels. */
export function paintSelectionFrame(
  ctx: CanvasRenderingContext2D, frame: SelectionFrame, scale: number, rotation: number
): void {
  // Use the owning window's theme, including detached drag canvases. No style
  // measurement on pointer moves, and no changes to the underlying ink.
  const accent = ctx.canvas?.ownerDocument?.documentElement.dataset.uiTheme === 'noir' ? '#171717' : '#2563eb';
  const { bounds, contour, closed, grips, metrics: m, zoom } = frame;
  const { x, y, width, height } = bounds;
  const cx = x + width / 2;
  const cy = y + height / 2;
  ctx.save();
  ctx.scale(scale, scale);
  if (rotation) {
    ctx.translate(cx, cy);
    ctx.rotate(rotation);
    ctx.translate(-cx, -cy);
  }
  ctx.setLineDash([]);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  if (contour) {
    ctx.moveTo(contour[0].x, contour[0].y);
    for (let i = 1; i < contour.length; i++) ctx.lineTo(contour[i].x, contour[i].y);
    if (closed) ctx.closePath();
  } else {
    ctx.rect(x, y, width, height);
  }
  const button = grips.find(g => g.kind === 'rotate');
  if (button) {
    ctx.moveTo(button.x, y);
    ctx.lineTo(button.x, button.y);
  }
  // A narrow light keyline keeps the frame visible on photos and dark pages.
  ctx.strokeStyle = 'rgba(255,255,255,0.88)';
  ctx.lineWidth = 3 / zoom;
  ctx.stroke();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.35 / zoom;
  ctx.stroke();

  ctx.fillStyle = '#fff';
  for (const grip of grips) {
    if (grip.kind === 'rotate') {
      ctx.save();
      ctx.translate(grip.x, grip.y);
      ctx.scale(1 / zoom, 1 / zoom);
      paintRotationButton(ctx, accent);
      ctx.restore();
      continue;
    }
    ctx.beginPath();
    if (grip.kind === 'vertex') {
      ctx.arc(grip.x, grip.y, m.handleRadius, 0, 2 * Math.PI);
    } else {
      const w = grip.kind === 'corner' ? m.boxHandleSize :
        grip.kind === 'horizontal' ? m.edgePillLong : m.edgePillShort;
      const h = grip.kind === 'corner' ? m.boxHandleSize :
        grip.kind === 'vertical' ? m.edgePillLong : m.edgePillShort;
      const left = grip.x - w / 2;
      const top = grip.y - h / 2;
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(left, top, w, h, grip.kind === 'corner' ? w * 0.23 : m.edgePillShort / 2);
      } else {
        ctx.rect(left, top, w, h);
      }
    }
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = m.strokeWidth + 2 / zoom;
    ctx.stroke();
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = m.strokeWidth;
    ctx.stroke();
  }
  ctx.restore();
}
