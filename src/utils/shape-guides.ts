/**
 * Minimal contextual visual guides for interactive shape recognition adjustment:
 * - Subtle alignment guides when a line/edge snaps horizontal, vertical, or aligned
 * - Subtle symmetry axis guides when a shape becomes symmetrical
 * - Small interior 90° right-angle corner indicators directly at right-angle vertices
 *
 * All guides are screen-constant (scaled by 1 / zoom) and appear ONLY when their
 * respective geometric condition is actively satisfied.
 */

import { Point } from '../core/types';
import { store } from '../core/store';

export type ShapeGuideLineKind =
  | 'alignment'
  | 'symmetry'
  | 'perpendicular';

export interface ShapeGuideLine {
  from: Point;
  to: Point;
  kind: ShapeGuideLineKind;
}

export interface RightAngleMarker {
  vertex: Point;
  /** Unit vector along the first interior edge arm from `vertex`. */
  dirA: Point;
  /** Unit vector along the second interior edge arm from `vertex`. */
  dirB: Point;
  /** Screen-space square size in CSS pixels (scaled by 1 / zoom). */
  sizePx?: number;
}

export interface ShapeAdjustmentGuides {
  lines: ShapeGuideLine[];
  rightAngles: RightAngleMarker[];
}

export function emptyShapeGuides(): ShapeAdjustmentGuides {
  return {
    lines: [],
    rightAngles: []
  };
}

function guideColor(kind: ShapeGuideLineKind): string {
  switch (kind) {
    case 'symmetry':
      return '#8b5cf6';
    case 'perpendicular':
      return '#0ea5e9';
    case 'alignment':
    default:
      return '#0ea5e9';
  }
}

/**
 * Renders only active contextual visual guides in page space scaled by `renderScale`.
 * When `lines` and `rightAngles` are both empty, nothing is drawn.
 */
export function renderShapeAdjustmentGuides(
  ctx: CanvasRenderingContext2D,
  guides: ShapeAdjustmentGuides | null | undefined,
  renderScale: number,
  zoom: number
): void {
  if (!guides) return;
  if (guides.lines.length === 0 && guides.rightAngles.length === 0) return;

  const gs = store.guidesSettings;
  if (!gs.enabled) return;

  const filteredLines = guides.lines.filter((line) => {
    if (line.kind === 'symmetry') return gs.shapeSymmetry;
    return gs.shapeAlignment;
  });
  const filteredRightAngles = gs.shapeRightAngles ? guides.rightAngles : [];
  if (filteredLines.length === 0 && filteredRightAngles.length === 0) return;

  const safeZoom = Math.max(0.1, zoom || 1);
  const invZoom = 1 / safeZoom;

  ctx.save();
  ctx.scale(renderScale, renderScale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Contextual dashed alignment / symmetry guide lines
  for (let i = 0; i < filteredLines.length; i++) {
    const line = filteredLines[i];
    const color = guideColor(line.kind);
    const dash = line.kind === 'symmetry'
      ? [5 * invZoom, 3.5 * invZoom]
      : [4 * invZoom, 3.5 * invZoom];

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(line.from.x, line.from.y);
    ctx.lineTo(line.to.x, line.to.y);
    ctx.setLineDash(dash);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 2.2 * invZoom;
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = (line.kind === 'symmetry' ? 1.25 : 1.15) * invZoom;
    ctx.globalAlpha = 0.85;
    ctx.stroke();
    ctx.restore();
  }

  // 2. Small interior 90° right-angle corner indicators
  for (let i = 0; i < filteredRightAngles.length; i++) {
    const ra = filteredRightAngles[i];
    const s = (ra.sizePx ?? 9) * invZoom;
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
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 2.4 * invZoom;
    ctx.stroke();

    ctx.strokeStyle = '#0ea5e9';
    ctx.lineWidth = 1.35 * invZoom;
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}
