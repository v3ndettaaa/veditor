/**
 * Visual guide geometry and crisp screen-constant Canvas2D renderer for
 * interactive shape recognition adjustment (perpendicularity 90° guides,
 * symmetry axes, alignment lines, angle arc indicators, and vertex handles).
 */

import { Point } from '../core/types';

export type ShapeGuideLineKind =
  | 'perpendicular'
  | 'symmetry'
  | 'alignment'
  | 'axis'
  | 'radius';

export interface ShapeGuideLine {
  from: Point;
  to: Point;
  kind: ShapeGuideLineKind;
}

export interface RightAngleMarker {
  vertex: Point;
  /** Unit vector along the first perpendicular arm. */
  dirA: Point;
  /** Unit vector along the second perpendicular arm. */
  dirB: Point;
  /** Screen-space size in CSS pixels (scaled by 1/zoom). */
  sizePx?: number;
}

export interface AngleIndicator {
  center: Point;
  /** Reference ray angle in radians. */
  startAngle: number;
  /** Active ray angle in radians. */
  endAngle: number;
  /** Human-readable label, e.g. "90°", "45°", "0°". */
  label: string;
  /** Highlighted when magnetically snapped to a notable angle. */
  snapped?: boolean;
}

export interface ShapeGuideBadge {
  pos: Point;
  text: string;
  accent?: 'perpendicular' | 'symmetry' | 'alignment';
}

export interface ShapeAdjustmentGuides {
  lines: ShapeGuideLine[];
  rightAngles: RightAngleMarker[];
  angleIndicator?: AngleIndicator | null;
  badge?: ShapeGuideBadge | null;
  activeVertex?: Point | null;
  pivot?: Point | null;
  vertices?: Point[];
}

export function emptyShapeGuides(): ShapeAdjustmentGuides {
  return {
    lines: [],
    rightAngles: [],
    angleIndicator: null,
    badge: null,
    activeVertex: null,
    pivot: null,
    vertices: []
  };
}

function guideColor(kind: ShapeGuideLineKind): string {
  switch (kind) {
    case 'perpendicular':
      return '#0ea5e9';
    case 'symmetry':
      return '#8b5cf6';
    case 'alignment':
      return '#10b981';
    case 'radius':
      return '#6366f1';
    case 'axis':
    default:
      return '#64748b';
  }
}

function badgeAccentColor(accent?: 'perpendicular' | 'symmetry' | 'alignment'): string {
  switch (accent) {
    case 'perpendicular':
      return '#0284c7';
    case 'symmetry':
      return '#7c3aed';
    case 'alignment':
      return '#059669';
    default:
      return '#334155';
  }
}

function drawPillBadge(
  ctx: CanvasRenderingContext2D,
  pos: Point,
  text: string,
  bgColor: string,
  invZoom: number
): void {
  const fontSize = 11 * invZoom;
  ctx.save();
  ctx.font = `600 ${fontSize}px "Manrope", "Vazirmatn", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  const textWidth = ctx.measureText(text).width;
  const padX = 6 * invZoom;
  const padY = 3 * invZoom;
  const boxW = textWidth + padX * 2;
  const boxH = fontSize + padY * 2;
  const rx = pos.x - boxW * 0.5;
  const ry = pos.y - boxH * 0.5;
  const radius = Math.min(6 * invZoom, boxH * 0.5);

  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(rx, ry, boxW, boxH, radius);
  } else {
    ctx.rect(rx, ry, boxW, boxH);
  }
  ctx.fillStyle = bgColor;
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.lineWidth = 1.2 * invZoom;
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pos.x, pos.y + 0.5 * invZoom);
  ctx.restore();
}

/**
 * Renders intelligent visual adjustment guides in page space scaled by `renderScale`.
 * Every hairline, dash pattern, right-angle bracket, vertex node, and degree pill is
 * normalized by `1 / zoom` so guides remain subtle and razor-sharp at any zoom level.
 */
export function renderShapeAdjustmentGuides(
  ctx: CanvasRenderingContext2D,
  guides: ShapeAdjustmentGuides | null | undefined,
  renderScale: number,
  zoom: number
): void {
  if (!guides) return;
  const safeZoom = Math.max(0.1, zoom || 1);
  const invZoom = 1 / safeZoom;

  ctx.save();
  ctx.scale(renderScale, renderScale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Dashed guide lines (with faint contrast backing for both light & dark pages)
  for (let i = 0; i < guides.lines.length; i++) {
    const line = guides.lines[i];
    const color = guideColor(line.kind);
    const dash = line.kind === 'radius'
      ? [3 * invZoom, 3.5 * invZoom]
      : line.kind === 'symmetry'
        ? [5.5 * invZoom, 3.5 * invZoom]
        : [4.5 * invZoom, 3.5 * invZoom];

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(line.from.x, line.from.y);
    ctx.lineTo(line.to.x, line.to.y);
    ctx.setLineDash(dash);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 2.6 * invZoom;
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = (line.kind === 'axis' ? 1.0 : 1.3) * invZoom;
    ctx.globalAlpha = line.kind === 'axis' ? 0.65 : 0.9;
    ctx.stroke();
    ctx.restore();
  }

  // 2. 90° Right-angle square corner markers
  for (let i = 0; i < guides.rightAngles.length; i++) {
    const ra = guides.rightAngles[i];
    const s = (ra.sizePx ?? 10) * invZoom;
    const pA = { x: ra.vertex.x + ra.dirA.x * s, y: ra.vertex.y + ra.dirA.y * s };
    const pCorner = {
      x: ra.vertex.x + (ra.dirA.x + ra.dirB.x) * s,
      y: ra.vertex.y + (ra.dirA.y + ra.dirB.y) * s
    };
    const pB = { x: ra.vertex.x + ra.dirB.x * s, y: ra.vertex.y + ra.dirB.y * s };

    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(ra.vertex.x, ra.vertex.y);
    ctx.lineTo(pA.x, pA.y);
    ctx.lineTo(pCorner.x, pCorner.y);
    ctx.lineTo(pB.x, pB.y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(14, 165, 233, 0.14)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(pA.x, pA.y);
    ctx.lineTo(pCorner.x, pCorner.y);
    ctx.lineTo(pB.x, pB.y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.8 * invZoom;
    ctx.stroke();

    ctx.strokeStyle = '#0ea5e9';
    ctx.lineWidth = 1.45 * invZoom;
    ctx.stroke();
    ctx.restore();
  }

  // 3. Angle arc + degree indicator pill
  if (guides.angleIndicator) {
    const ai = guides.angleIndicator;
    const arcR = 22 * invZoom;
    let delta = ai.endAngle - ai.startAngle;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    const ccw = delta < 0;
    const accent = ai.snapped ? '#0284c7' : '#475569';

    ctx.save();
    ctx.setLineDash([]);
    if (Math.abs(delta) > 0.03) {
      ctx.beginPath();
      ctx.moveTo(ai.center.x, ai.center.y);
      ctx.arc(ai.center.x, ai.center.y, arcR, ai.startAngle, ai.startAngle + delta, ccw);
      ctx.closePath();
      ctx.fillStyle = ai.snapped ? 'rgba(14, 165, 233, 0.16)' : 'rgba(71, 85, 105, 0.10)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(ai.center.x, ai.center.y, arcR, ai.startAngle, ai.startAngle + delta, ccw);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.4 * invZoom;
      ctx.stroke();
    }

    const midAngle = ai.startAngle + delta * 0.5;
    const labelDist = 36 * invZoom;
    const labelPos: Point = {
      x: ai.center.x + Math.cos(midAngle) * labelDist,
      y: ai.center.y + Math.sin(midAngle) * labelDist
    };
    drawPillBadge(ctx, labelPos, ai.label, accent, invZoom);
    ctx.restore();
  }

  // 4. Optional status badge (e.g. "1:1" symmetry lock or "90°")
  if (guides.badge) {
    drawPillBadge(
      ctx,
      guides.badge.pos,
      guides.badge.text,
      badgeAccentColor(guides.badge.accent),
      invZoom
    );
  }

  // 5. Center pivot marker
  if (guides.pivot) {
    const r = 3.2 * invZoom;
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(guides.pivot.x, guides.pivot.y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#8b5cf6';
    ctx.lineWidth = 1.5 * invZoom;
    ctx.stroke();
    ctx.restore();
  }

  // 6. Subtle passive vertex nodes so the user sees all shape vertices transforming together
  if (guides.vertices && guides.vertices.length > 0) {
    const vr = 3.0 * invZoom;
    ctx.save();
    ctx.setLineDash([]);
    for (let i = 0; i < guides.vertices.length; i++) {
      const v = guides.vertices[i];
      if (
        guides.activeVertex &&
        Math.hypot(v.x - guides.activeVertex.x, v.y - guides.activeVertex.y) < 1.5 * invZoom
      ) {
        continue;
      }
      ctx.beginPath();
      ctx.arc(v.x, v.y, vr, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(79, 70, 229, 0.72)';
      ctx.lineWidth = 1.35 * invZoom;
      ctx.stroke();
    }
    ctx.restore();
  }

  // 7. Highlighted active held-vertex handle under the stylus tip
  if (guides.activeVertex) {
    const v = guides.activeVertex;
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(v.x, v.y, 9.5 * invZoom, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(79, 70, 229, 0.16)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(v.x, v.y, 5.2 * invZoom, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#4f46e5';
    ctx.lineWidth = 2.0 * invZoom;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(v.x, v.y, 2.0 * invZoom, 0, Math.PI * 2);
    ctx.fillStyle = '#4f46e5';
    ctx.fill();
    ctx.restore();
  }

  ctx.restore();
}
