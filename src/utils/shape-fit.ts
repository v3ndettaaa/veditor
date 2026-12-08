/**
 * Draw-and-hold shape fitting: snaps a freehand pen stroke to a geometric
 * primitive (line, arrow, square/rectangle, circle/ellipse, triangle/polygon),
 * and supports live tip-dragging once a shape has snapped while held.
 * Pure functions, unit-tested. All coordinates in page units.
 */

import { Point, BoundingBox } from '../core/types';
import { distance, distanceToSegment, polygonArea, computePointsBoundingBox } from './geometry';
import {
  emptyShapeGuides,
  type ShapeAdjustmentGuides,
  type ShapeGuideLine,
  type RightAngleMarker
} from './shape-guides';

export interface ReferenceEdge {
  a: Point;
  b: Point;
}

export type FittedShape =
  | { kind: 'line'; p0: Point; p1: Point }
  | { kind: 'arrow'; p0: Point; p1: Point }
  | { kind: 'rectangle'; box: BoundingBox; rotation?: number }
  | { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number; rotation?: number }
  | { kind: 'polygon'; points: Point[] };

export type HoldAdjustHandle =
  | { kind: 'line-end'; moving: 'p0' | 'p1'; anchor: Point }
  | { kind: 'arrow-end'; moving: 'p0' | 'p1'; anchor: Point }
  | { kind: 'rect-corner'; anchor: Point; wasSquare: boolean; baseBox: BoundingBox; cornerIndex: number }
  | {
      kind: 'ellipse-rim';
      cx: number;
      cy: number;
      baseRx: number;
      baseRy: number;
      baseDist: number;
      baseAngle: number;
      baseRotation: number;
      wasCircle: boolean;
    }
  | {
      kind: 'polygon-vertex';
      vertexIndex: number;
      pivot: Point;
      basePoints: Point[];
      baseDist: number;
      baseAngle: number;
    };

export interface HoldAdjustOptions {
  keepAspect?: boolean;
  snapAngle15?: boolean;
  gentleAxisSnap?: boolean;
  /** Existing edges on the page for perpendicular (90°) & parallel snapping/guides. */
  referenceEdges?: readonly ReferenceEdge[];
  /** Existing vertices on the page for horizontal/vertical alignment guides. */
  referenceVertices?: readonly Point[];
  /** Current viewport zoom (used for screen-constant alignment tolerances). */
  zoom?: number;
}

export interface HoldAdjustResult {
  shape: FittedShape;
  guides: ShapeAdjustmentGuides;
}

/** Minimum stroke diagonal (page pt) to consider fitting. */
export const FIT_MIN_SIZE = 10;
/** Minimum raw points to consider fitting. */
export const FIT_MIN_POINTS = 6;

/** Aspect ratio range that regularizes near-squares to exact squares and near-circles to exact circles. */
const REGULAR_ASPECT_MIN = 0.78;
const REGULAR_ASPECT_MAX = 1.28;

export function pathLength(points: Point[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += distance(points[i - 1], points[i]);
  return len;
}

/** Arc-length resampling to exactly N points. */
export function resamplePoints(points: Point[], n: number): Point[] {
  if (points.length === 0) return [];
  if (points.length === 1) return Array.from({ length: n }, () => ({ ...points[0] }));
  const total = pathLength(points);
  if (total === 0) return Array.from({ length: n }, () => ({ ...points[0] }));
  const step = total / (n - 1);
  const out: Point[] = [{ ...points[0] }];
  let acc = 0;
  let prev = points[0];
  for (let i = 1; i < points.length && out.length < n; i++) {
    const cur = points[i];
    let seg = distance(prev, cur);
    while (acc + seg >= step && out.length < n) {
      const t = (step - acc) / seg;
      const p = { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t };
      out.push({ ...p });
      prev = p;
      seg = distance(prev, cur);
      acc = 0;
    }
    acc += seg;
    prev = cur;
  }
  while (out.length < n) out.push({ ...points[points.length - 1] });
  return out;
}

function perpendicularDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return distance(p, a);
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
}

/** Ramer-Douglas-Peucker corner simplification. */
export function rdp(points: Point[], eps: number): Point[] {
  if (points.length <= 2) return points.map(p => ({ ...p }));
  let maxDist = 0;
  let index = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist > eps) {
    const left = rdp(points.slice(0, index + 1), eps);
    const right = rdp(points.slice(index), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [{ ...first }, { ...last }];
}

/**
 * Merges near-duplicate consecutive corners and drops a duplicated closing
 * point. Resampling frequently straddles a true corner with two close points.
 */
function mergeCorners(corners: Point[], diag: number): Point[] {
  let simp = corners;
  if (simp.length > 1 && distance(simp[0], simp[simp.length - 1]) < 0.09 * diag) {
    simp = simp.slice(0, -1);
  }
  const merged: Point[] = [];
  for (const p of simp) {
    const prev = merged[merged.length - 1];
    if (!prev || distance(p, prev) >= 0.07 * diag) merged.push({ ...p });
    else {
      merged[merged.length - 1] = { x: (prev.x + p.x) / 2, y: (prev.y + p.y) / 2 };
    }
  }
  if (merged.length > 1 && distance(merged[0], merged[merged.length - 1]) < 0.07 * diag) {
    merged.pop();
  }
  return merged;
}

/** Removes nearly collinear vertices (interior angle > thresholdDeg) from a closed polygon. */
function pruneCollinearVertices(poly: Point[], thresholdDeg: number): Point[] {
  let pts = poly.map(p => ({ ...p }));
  const minCos = Math.cos(((180 - thresholdDeg) * Math.PI) / 180);
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    let worstIdx = -1;
    let worstDot = -2;
    for (let i = 0; i < pts.length; i++) {
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];
      const ux = curr.x - prev.x;
      const uy = curr.y - prev.y;
      const vx = next.x - curr.x;
      const vy = next.y - curr.y;
      const lu = Math.hypot(ux, uy);
      const lv = Math.hypot(vx, vy);
      if (lu < 1e-4 || lv < 1e-4) {
        worstIdx = i;
        worstDot = 2;
        break;
      }
      const dot = (ux * vx + uy * vy) / (lu * lv);
      if (dot > minCos && dot > worstDot) {
        worstDot = dot;
        worstIdx = i;
      }
    }
    if (worstIdx !== -1) {
      pts.splice(worstIdx, 1);
      changed = true;
    }
  }
  return pts;
}

function polygonPerimeter(poly: Point[]): number {
  if (poly.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    total += distance(poly[i], poly[(i + 1) % poly.length]);
  }
  return total;
}

/**
 * Mean distance from each raw sample to the simplified polygon boundary,
 * normalised by the stroke diagonal. Used to reject over-aggressive
 * simplification of genuinely wobbly scribbles.
 */
function polygonFitError(raw: Point[], poly: Point[]): number {
  if (poly.length < 2) return Infinity;
  let sum = 0;
  for (const p of raw) {
    let best = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const d = distanceToSegment(p, a, b);
      if (d < best) best = d;
    }
    sum += best;
  }
  return sum / raw.length;
}

/**
 * Picks the cleanest low-vertex corner set across a range of Douglas-Peucker
 * tolerances while keeping fit error tight.
 */
function adaptiveCorners(pts: Point[], diag: number): Point[] {
  let best = pruneCollinearVertices(mergeCorners(rdp(pts, 0.03 * diag), diag), 156);
  let bestCount = best.length;
  for (const factor of [0.045, 0.06, 0.08, 0.1, 0.125]) {
    if (bestCount <= 3) break;
    const candidate = pruneCollinearVertices(mergeCorners(rdp(pts, factor * diag), diag), 152);
    if (candidate.length >= 3 && candidate.length < bestCount) {
      const candErr = polygonFitError(pts, candidate) / diag;
      if (candErr <= 0.145) {
        best = candidate;
        bestCount = candidate.length;
      }
    }
  }
  return best;
}

/** Regularizes a near-square bounding box to an exact centered square. */
function regularizeRectangleBox(box: BoundingBox): BoundingBox {
  const w = Math.max(4, box.width);
  const h = Math.max(4, box.height);
  const aspect = w / h;
  if (aspect >= REGULAR_ASPECT_MIN && aspect <= REGULAR_ASPECT_MAX) {
    const side = (w + h) / 2;
    const cx = box.x + w / 2;
    const cy = box.y + h / 2;
    return { x: cx - side / 2, y: cy - side / 2, width: side, height: side };
  }
  return { x: box.x, y: box.y, width: w, height: h };
}

/** Regularizes a near-circle ellipse to an exact circle. */
function regularizeEllipse(cx: number, cy: number, rx: number, ry: number): FittedShape {
  const safeRx = Math.max(4, rx);
  const safeRy = Math.max(4, ry);
  const aspect = safeRx / safeRy;
  if (aspect >= REGULAR_ASPECT_MIN && aspect <= REGULAR_ASPECT_MAX) {
    const r = (safeRx + safeRy) / 2;
    return { kind: 'ellipse', cx, cy, rx: r, ry: r };
  }
  return { kind: 'ellipse', cx, cy, rx: safeRx, ry: safeRy };
}

/** Gently snaps a near-horizontal or near-vertical segment endpoint to the cardinal axis. */
function snapEndpointNearAxis(anchor: Point, target: Point, maxDeg: number = 4.5): Point {
  const dx = target.x - anchor.x;
  const dy = target.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len < 4) return { ...target };
  const angle = Math.atan2(dy, dx);
  const snappedCardinal = Math.round(angle / (Math.PI / 2)) * (Math.PI / 2);
  const diffDeg = (Math.abs(angle - snappedCardinal) * 180) / Math.PI;
  if (diffDeg <= maxDeg) {
    return {
      x: anchor.x + Math.cos(snappedCardinal) * len,
      y: anchor.y + Math.sin(snappedCardinal) * len
    };
  }
  return { ...target };
}

/** Snaps a segment endpoint to the nearest 15° increment around `anchor`. */
function snapEndpoint15Deg(anchor: Point, target: Point): Point {
  const dx = target.x - anchor.x;
  const dy = target.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-3) return { ...target };
  const step = Math.PI / 12; // 15°
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  return {
    x: anchor.x + Math.cos(angle) * len,
    y: anchor.y + Math.sin(angle) * len
  };
}

/**
 * Levels a triangle's base edge if any edge is within ~4.5° of horizontal or vertical,
 * making hand-drawn triangles crisp and grounded.
 */
function regularizeTriangle(tri: Point[]): Point[] {
  const out = tri.map(p => ({ ...p }));
  for (let i = 0; i < 3; i++) {
    const a = out[i];
    const b = out[(i + 1) % 3];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 8) continue;
    const angleDeg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
    if (angleDeg <= 4.5 || Math.abs(angleDeg - 180) <= 4.5) {
      const avgY = (a.y + b.y) / 2;
      a.y = avgY;
      b.y = avgY;
      break;
    }
    if (Math.abs(angleDeg - 90) <= 4.5) {
      const avgX = (a.x + b.x) / 2;
      a.x = avgX;
      b.x = avgX;
      break;
    }
  }
  return out;
}

/**
 * If a hand-drawn closed stroke slightly overshot its starting point, trim the
 * short tail so ellipse/rectangle/triangle metrics are computed on the clean loop.
 */
function trimOvershootLoop(pts: Point[], diag: number): { loopPts: Point[]; closure: number } {
  const n = pts.length;
  const directClosure = distance(pts[0], pts[n - 1]) / diag;
  if (directClosure < 0.14 || n < 12) {
    return { loopPts: pts, closure: directClosure };
  }
  let bestDist = distance(pts[0], pts[n - 1]);
  let bestEnd = n - 1;
  const tailStart = Math.floor(n * 0.72);
  for (let i = tailStart; i < n; i++) {
    const d = distance(pts[0], pts[i]);
    if (d < bestDist) {
      bestDist = d;
      bestEnd = i;
    }
  }
  const trimmedClosure = bestDist / diag;
  if (trimmedClosure < directClosure * 0.65 && trimmedClosure < 0.28 && bestEnd >= Math.floor(n * 0.74)) {
    return { loopPts: resamplePoints(pts.slice(0, bestEnd + 1), 32), closure: trimmedClosure };
  }
  return { loopPts: pts, closure: directClosure };
}

/**
 * Classifies a raw pen stroke. Returns null when it should stay ink
 * (too small, too few points, or no confident primitive).
 */
export function fitStroke(raw: Point[]): FittedShape | null {
  if (raw.length < FIT_MIN_POINTS) return null;
  const box = computePointsBoundingBox(raw);
  const diag = Math.hypot(box.width, box.height);
  if (diag < FIT_MIN_SIZE) return null;

  const pts = resamplePoints(raw, 32);
  const len = pathLength(pts);
  if (len === 0) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  const endDist = distance(first, last);
  const rawClosure = endDist / diag;

  // --- Line / arrow (open strokes that stay near their chord) ---
  let devSum = 0;
  let maxDev = 0;
  for (const p of pts) {
    const d = perpendicularDistance(p, first, last);
    devSum += d;
    if (d > maxDev) maxDev = d;
  }
  const meanDev = devSum / pts.length;
  if (rawClosure > 0.22 && meanDev / diag < 0.095 && maxDev / diag < 0.24) {
    // Arrowhead hook: path notably longer than the chord.
    if (len / Math.max(endDist, 1) > 1.16) {
      let apex = last;
      let maxD = endDist;
      for (const p of raw) {
        const d = distance(first, p);
        if (d > maxD) {
          maxD = d;
          apex = p;
        }
      }
      const p1 = snapEndpointNearAxis(first, apex);
      return { kind: 'arrow', p0: { ...first }, p1 };
    }
    const p1 = snapEndpointNearAxis(first, last);
    return { kind: 'line', p0: { ...first }, p1 };
  }

  // --- Closed-ish strokes (more forgiving closure & overshoot trimming) ---
  const { loopPts, closure } = trimOvershootLoop(pts, diag);
  if (closure < 0.36) {
    const loopBox = computePointsBoundingBox(loopPts);
    const loopDiag = Math.max(1, Math.hypot(loopBox.width, loopBox.height));
    const loopLen = pathLength(loopPts);
    const boxPerim = 2 * (loopBox.width + loopBox.height);

    // Reject wild self-crossing scribbles whose path length wildly exceeds their bounding perimeter.
    if (boxPerim > 0 && loopLen / boxPerim > 1.95) {
      return null;
    }

    const boxCx = loopBox.x + loopBox.width / 2;
    const boxCy = loopBox.y + loopBox.height / 2;
    const rx = Math.max(1, loopBox.width / 2);
    const ry = Math.max(1, loopBox.height / 2);
    const aspect = rx / ry;

    // Centroid + radial variance (both circular and elliptical normalized radius)
    let cx = 0;
    let cy = 0;
    for (const p of loopPts) {
      cx += p.x;
      cy += p.y;
    }
    cx /= loopPts.length;
    cy /= loopPts.length;

    let meanR = 0;
    for (const p of loopPts) meanR += Math.hypot(p.x - cx, p.y - cy);
    meanR /= loopPts.length;
    let circVar = 0;
    let ellipVar = 0;
    for (const p of loopPts) {
      circVar += (Math.hypot(p.x - cx, p.y - cy) - meanR) ** 2;
      const er = Math.hypot((p.x - boxCx) / rx, (p.y - boxCy) / ry);
      ellipVar += (er - 1) ** 2;
    }
    circVar = Math.sqrt(circVar / loopPts.length) / Math.max(meanR, 1);
    ellipVar = Math.sqrt(ellipVar / loopPts.length);

    const area = polygonArea(loopPts);
    const ellipseAreaRatio = area / Math.max(Math.PI * rx * ry, 1);
    const boxAreaRatio = area / Math.max(loopBox.width * loopBox.height, 1);

    // Edge proximity band for rectangles/squares (generous for fast bowed sides)
    const band = 0.11 * loopDiag;
    let nearEdge = 0;
    for (const p of loopPts) {
      const dx = Math.min(p.x - loopBox.x, loopBox.x + loopBox.width - p.x);
      const dy = Math.min(p.y - loopBox.y, loopBox.y + loopBox.height - p.y);
      if (Math.min(dx, dy) <= band) nearEdge++;
    }
    const nearEdgeFraction = nearEdge / loopPts.length;

    // Check corner presence: a circle's closest point to its bbox corner is
    // (sqrt(2)-1)/(2*sqrt(2)) ≈ 0.1464 * diag, so 0.105 * diag cleanly separates
    // true box corners from circles/ovals.
    const cornerThreshold = 0.105 * loopDiag;
    const boxCorners: Point[] = [
      { x: loopBox.x, y: loopBox.y },
      { x: loopBox.x + loopBox.width, y: loopBox.y },
      { x: loopBox.x + loopBox.width, y: loopBox.y + loopBox.height },
      { x: loopBox.x, y: loopBox.y + loopBox.height }
    ];
    let hitCorners = 0;
    for (const bc of boxCorners) {
      for (const p of loopPts) {
        if (distance(p, bc) <= cornerThreshold) {
          hitCorners++;
          break;
        }
      }
    }

    const isEllipticalShape = aspect > 0.28 && aspect < 3.6 && ellipseAreaRatio > 0.64 && ellipseAreaRatio < 1.24;

    // 1. Clean circles & ovals first (unless corners are sharply hit like a square/rectangle)
    const strongCircle = circVar < 0.13 && isEllipticalShape && hitCorners < 3 && boxAreaRatio < 0.87;
    const strongEllipse = ellipVar < 0.12 && isEllipticalShape && hitCorners < 3 && boxAreaRatio < 0.86;
    if (strongCircle || strongEllipse) {
      return regularizeEllipse(boxCx, boxCy, rx, ry);
    }

    // 2. Crisp squares & rectangles: high edge hugging + strong box fill (or 3-4 crisp corners)
    if (
      (nearEdgeFraction > 0.62 && boxAreaRatio > 0.78) ||
      (hitCorners >= 3 && nearEdgeFraction > 0.52 && boxAreaRatio > 0.72)
    ) {
      return { kind: 'rectangle', box: regularizeRectangleBox(loopBox) };
    }

    // 3. Adaptive corner simplification for triangles, diamonds, and polygons
    const simp = adaptiveCorners(loopPts, loopDiag);
    const fitErr = polygonFitError(loopPts, simp) / loopDiag;
    const simpPerim = polygonPerimeter(simp);
    const lengthRatio = simpPerim > 0 ? loopLen / simpPerim : Infinity;

    // Reject wild scribbles that fail both polygon fit and ellipse fit
    if (fitErr > 0.18 || lengthRatio > 1.75) {
      if ((circVar < 0.21 || ellipVar < 0.18) && isEllipticalShape) {
        return regularizeEllipse(boxCx, boxCy, rx, ry);
      }
      return null;
    }

    // 4. Triangles (3 vertices, or 4-vertex shape where one vertex is tiny/redundant)
    if (simp.length === 3) {
      return { kind: 'polygon', points: regularizeTriangle(simp) };
    }

    // 5. Loose circles & ovals (beats multi-vertex polygons when curvature is smooth)
    if ((circVar < 0.21 || ellipVar < 0.17) && isEllipticalShape && hitCorners < 4) {
      return regularizeEllipse(boxCx, boxCy, rx, ry);
    }

    // 6. Second-chance rectangle / square: rough 4+ vertex quads that fill the bounding box
    if (simp.length >= 4 && boxAreaRatio > 0.74 && nearEdgeFraction > 0.44) {
      return { kind: 'rectangle', box: regularizeRectangleBox(loopBox) };
    }

    // 7. Clean polygons (quads/diamonds/trapezoids/pentagons/hexagons)
    if (simp.length >= 4 && simp.length <= 6 && fitErr <= 0.15) {
      return { kind: 'polygon', points: simp.map(p => ({ ...p })) };
    }
  }

  return null;
}

function computeCentroid(points: readonly Point[]): Point {
  if (points.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < points.length; i++) {
    sx += points[i].x;
    sy += points[i].y;
  }
  return { x: sx / points.length, y: sy / points.length };
}

function normalizeAngleRad(a: number): number {
  let out = a;
  while (out > Math.PI) out -= Math.PI * 2;
  while (out <= -Math.PI) out += Math.PI * 2;
  return out;
}

function angleDiffRad(a: number, b: number): number {
  return normalizeAngleRad(a - b);
}

function rotateOffset(dx: number, dy: number, rad: number): Point {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: dx * c - dy * s, y: dx * s + dy * c };
}

function formatDegLabel(rad: number): string {
  const deg = Math.round(((rad * 180) / Math.PI + 360) % 360);
  const display = deg === 360 ? 0 : deg;
  return `${display}°`;
}

function collectPolygonRightAngles(points: readonly Point[], tolDeg: number = 2.5): RightAngleMarker[] {
  const n = points.length;
  if (n < 3) return [];
  const markers: RightAngleMarker[] = [];
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const curr = points[i];
    const next = points[(i + 1) % n];
    const ux = prev.x - curr.x;
    const uy = prev.y - curr.y;
    const vx = next.x - curr.x;
    const vy = next.y - curr.y;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu < 12 || lv < 12) continue;
    const dot = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
    const angleDeg = (Math.acos(dot) * 180) / Math.PI;
    if (Math.abs(angleDeg - 90) <= tolDeg) {
      markers.push({
        vertex: { ...curr },
        dirA: { x: ux / lu, y: uy / lu },
        dirB: { x: vx / lv, y: vy / lv },
        sizePx: 9
      });
    }
  }
  return markers;
}

/**
 * Determines which tip/corner/vertex of a freshly snapped shape corresponds to the
 * user's held pen tip so continuing to drag while held dynamically transforms the whole shape.
 */
export function resolveHoldAdjustHandle(shape: FittedShape, tipPt: Point): HoldAdjustHandle {
  if (shape.kind === 'line') {
    const d0 = distance(tipPt, shape.p0);
    const d1 = distance(tipPt, shape.p1);
    return d1 <= d0
      ? { kind: 'line-end', moving: 'p1', anchor: { ...shape.p0 } }
      : { kind: 'line-end', moving: 'p0', anchor: { ...shape.p1 } };
  }
  if (shape.kind === 'arrow') {
    return { kind: 'arrow-end', moving: 'p1', anchor: { ...shape.p0 } };
  }
  if (shape.kind === 'rectangle') {
    const b = shape.box;
    const corners: Point[] = [
      { x: b.x, y: b.y },
      { x: b.x + b.width, y: b.y },
      { x: b.x + b.width, y: b.y + b.height },
      { x: b.x, y: b.y + b.height }
    ];
    let bestIdx = 2;
    let bestDist = Infinity;
    for (let i = 0; i < 4; i++) {
      const d = distance(tipPt, corners[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const opposite = corners[(bestIdx + 2) % 4];
    const wasSquare = Math.abs(b.width - b.height) <= Math.max(1.5, Math.max(b.width, b.height) * 0.02);
    return {
      kind: 'rect-corner',
      anchor: { ...opposite },
      wasSquare,
      baseBox: { ...b },
      cornerIndex: bestIdx
    };
  }
  if (shape.kind === 'ellipse') {
    const dx = tipPt.x - shape.cx;
    const dy = tipPt.y - shape.cy;
    const baseDist = Math.max(4, Math.hypot(dx, dy));
    const baseAngle = baseDist > 1e-3 ? Math.atan2(dy, dx) : 0;
    const wasCircle = Math.abs(shape.rx - shape.ry) <= Math.max(1.5, Math.max(shape.rx, shape.ry) * 0.02);
    return {
      kind: 'ellipse-rim',
      cx: shape.cx,
      cy: shape.cy,
      baseRx: shape.rx,
      baseRy: shape.ry,
      baseDist,
      baseAngle,
      baseRotation: shape.rotation ?? 0,
      wasCircle
    };
  }
  // Polygon (triangles, diamonds, quads, pentagons, hexagons)
  let bestIdx = shape.points.length - 1;
  let bestDist = Infinity;
  for (let i = 0; i < shape.points.length; i++) {
    const d = distance(tipPt, shape.points[i]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const pivot = computeCentroid(shape.points);
  const activePt = shape.points[bestIdx] ?? tipPt;
  const baseDx = activePt.x - pivot.x;
  const baseDy = activePt.y - pivot.y;
  return {
    kind: 'polygon-vertex',
    vertexIndex: bestIdx,
    pivot,
    basePoints: shape.points.map(p => ({ ...p })),
    baseDist: Math.max(6, Math.hypot(baseDx, baseDy)),
    baseAngle: Math.atan2(baseDy, baseDx)
  };
}

/** Returns the current coordinate of the active tip controlled by `handle`. */
export function getFittedShapeActiveTip(shape: FittedShape, handle: HoldAdjustHandle): Point {
  if (shape.kind === 'line' && handle.kind === 'line-end') {
    return handle.moving === 'p1' ? { ...shape.p1 } : { ...shape.p0 };
  }
  if (shape.kind === 'arrow' && handle.kind === 'arrow-end') {
    return handle.moving === 'p1' ? { ...shape.p1 } : { ...shape.p0 };
  }
  if (shape.kind === 'rectangle' && handle.kind === 'rect-corner') {
    const b = shape.box;
    const x = Math.abs(handle.anchor.x - b.x) < Math.abs(handle.anchor.x - (b.x + b.width))
      ? b.x + b.width
      : b.x;
    const y = Math.abs(handle.anchor.y - b.y) < Math.abs(handle.anchor.y - (b.y + b.height))
      ? b.y + b.height
      : b.y;
    return { x, y };
  }
  if (shape.kind === 'ellipse' && handle.kind === 'ellipse-rim') {
    const rot = shape.rotation ?? 0;
    const localAngle = handle.baseAngle - handle.baseRotation;
    const lx = Math.cos(localAngle) * shape.rx;
    const ly = Math.sin(localAngle) * shape.ry;
    const world = rotateOffset(lx, ly, rot);
    return { x: shape.cx + world.x, y: shape.cy + world.y };
  }
  if (shape.kind === 'polygon' && handle.kind === 'polygon-vertex') {
    const pt = shape.points[handle.vertexIndex] ?? shape.points[shape.points.length - 1];
    return { ...pt };
  }
  return { x: 0, y: 0 };
}

/** Builds clean initial guides right when draw-and-hold snaps a stroke to a shape. */
export function buildInitialHoldGuides(shape: FittedShape, handle: HoldAdjustHandle): ShapeAdjustmentGuides {
  const guides = emptyShapeGuides();
  const activeTip = getFittedShapeActiveTip(shape, handle);
  guides.activeVertex = activeTip;

  if (shape.kind === 'line' || shape.kind === 'arrow') {
    guides.vertices = [{ ...shape.p0 }, { ...shape.p1 }];
    return guides;
  }
  if (shape.kind === 'rectangle') {
    const b = shape.box;
    guides.vertices = [
      { x: b.x, y: b.y },
      { x: b.x + b.width, y: b.y },
      { x: b.x + b.width, y: b.y + b.height },
      { x: b.x, y: b.y + b.height }
    ];
    guides.pivot = { x: b.x + b.width * 0.5, y: b.y + b.height * 0.5 };
    return guides;
  }
  if (shape.kind === 'ellipse') {
    guides.pivot = { x: shape.cx, y: shape.cy };
    return guides;
  }
  guides.vertices = shape.points.map(p => ({ ...p }));
  if (handle.kind === 'polygon-vertex') {
    guides.pivot = { ...handle.pivot };
  }
  guides.rightAngles = collectPolygonRightAngles(shape.points);
  return guides;
}

/**
 * Dynamically transforms the entire recognized shape as the user drags the held
 * vertex/tip, computing intelligent perpendicular (90°), symmetry, alignment,
 * and angle indicator visual guides plus magnetic snapping assistance.
 */
export function adjustFittedShapeWithGuides(
  shape: FittedShape,
  handle: HoldAdjustHandle,
  targetPt: Point,
  opts: HoldAdjustOptions = {}
): HoldAdjustResult {
  const zoom = Math.max(0.25, opts.zoom ?? 1);
  const alignTol = 6 / zoom;
  const refEdges = opts.referenceEdges ?? [];
  const refVerts = opts.referenceVertices ?? [];
  const guides = emptyShapeGuides();

  // --- 1. Line & Arrow ---
  if ((shape.kind === 'line' && handle.kind === 'line-end') || (shape.kind === 'arrow' && handle.kind === 'arrow-end')) {
    const anchor = handle.anchor;
    let next = { ...targetPt };
    const rawDx = next.x - anchor.x;
    const rawDy = next.y - anchor.y;
    const len = Math.hypot(rawDx, rawDy);
    const rawAngle = Math.atan2(rawDy, rawDx);

    let snappedKind: 'none' | 'perp-edge' | 'parallel-edge' | 'cardinal' | 'diag45' | 'step15' = 'none';
    let refEdgeHit: ReferenceEdge | null = null;
    let refEdgeAngle = 0;

    if (len >= 6) {
      if (opts.snapAngle15) {
        next = snapEndpoint15Deg(anchor, next);
        snappedKind = 'step15';
      } else if (opts.gentleAxisSnap) {
        // Priority 1: Perpendicular (90°) or parallel snap to a reference edge near/touching the anchor
        const perpTolRad = (4.5 * Math.PI) / 180;
        const nearEdgeTol = Math.max(18 / zoom, 10);
        let bestPerpDiff = perpTolRad;
        let bestPerpAngle = 0;

        for (let i = 0; i < refEdges.length; i++) {
          const edge = refEdges[i];
          const edx = edge.b.x - edge.a.x;
          const edy = edge.b.y - edge.a.y;
          const elen = Math.hypot(edx, edy);
          if (elen < 8) continue;
          const dAnchor = distanceToSegment(anchor, edge.a, edge.b);
          if (dAnchor > nearEdgeTol) continue;
          const eAngle = Math.atan2(edy, edx);
          for (const offset of [Math.PI / 2, -Math.PI / 2]) {
            const cand = normalizeAngleRad(eAngle + offset);
            const diff = Math.abs(angleDiffRad(rawAngle, cand));
            if (diff < bestPerpDiff) {
              bestPerpDiff = diff;
              bestPerpAngle = cand;
              refEdgeHit = edge;
              refEdgeAngle = eAngle;
            }
          }
        }

        if (refEdgeHit) {
          next = {
            x: anchor.x + Math.cos(bestPerpAngle) * len,
            y: anchor.y + Math.sin(bestPerpAngle) * len
          };
          snappedKind = 'perp-edge';
        } else {
          // Priority 2: Cardinal (0°/90°/180°/270°) or 45° diagonal magnetic snap
          const cardinalAngle = Math.round(rawAngle / (Math.PI / 2)) * (Math.PI / 2);
          const diagAngle = Math.round(rawAngle / (Math.PI / 4)) * (Math.PI / 4);
          const cardDiffDeg = (Math.abs(angleDiffRad(rawAngle, cardinalAngle)) * 180) / Math.PI;
          const diagDiffDeg = (Math.abs(angleDiffRad(rawAngle, diagAngle)) * 180) / Math.PI;

          if (cardDiffDeg <= 4.0) {
            next = {
              x: anchor.x + Math.cos(cardinalAngle) * len,
              y: anchor.y + Math.sin(cardinalAngle) * len
            };
            snappedKind = 'cardinal';
          } else if (diagDiffDeg <= 3.0) {
            next = {
              x: anchor.x + Math.cos(diagAngle) * len,
              y: anchor.y + Math.sin(diagAngle) * len
            };
            snappedKind = 'diag45';
          }
        }

        // Priority 3: Horizontal/vertical alignment with existing page vertices (if not already angle-locked)
        if (snappedKind === 'none' && refVerts.length > 0) {
          let bestAlignX: Point | null = null;
          let bestAlignY: Point | null = null;
          let bestDx = alignTol;
          let bestDy = alignTol;
          for (let i = 0; i < refVerts.length; i++) {
            const rv = refVerts[i];
            if (distance(rv, anchor) < 4) continue;
            const adx = Math.abs(next.x - rv.x);
            const ady = Math.abs(next.y - rv.y);
            if (adx < bestDx) {
              bestDx = adx;
              bestAlignX = rv;
            }
            if (ady < bestDy) {
              bestDy = ady;
              bestAlignY = rv;
            }
          }
          if (bestAlignX) {
            next.x = bestAlignX.x;
            guides.lines.push({ from: { x: bestAlignX.x, y: bestAlignX.y }, to: { x: next.x, y: next.y }, kind: 'alignment' });
          }
          if (bestAlignY) {
            next.y = bestAlignY.y;
            guides.lines.push({ from: { x: bestAlignY.x, y: bestAlignY.y }, to: { x: next.x, y: next.y }, kind: 'alignment' });
          }
        }
      }
    }

    const finalDx = next.x - anchor.x;
    const finalDy = next.y - anchor.y;
    const finalLen = Math.hypot(finalDx, finalDy);
    const finalAngle = Math.atan2(finalDy, finalDx);

    if (finalLen >= 8) {
      const ext = Math.max(26 / zoom, finalLen * 0.28);
      if (snappedKind === 'perp-edge' && refEdgeHit) {
        const dirRef = { x: Math.cos(refEdgeAngle), y: Math.sin(refEdgeAngle) };
        const dirLine = { x: finalDx / finalLen, y: finalDy / finalLen };
        guides.lines.push({
          from: { x: anchor.x - dirRef.x * ext, y: anchor.y - dirRef.y * ext },
          to: { x: anchor.x + dirRef.x * ext, y: anchor.y + dirRef.y * ext },
          kind: 'perpendicular'
        });
        guides.rightAngles.push({
          vertex: { ...anchor },
          dirA: dirRef,
          dirB: dirLine,
          sizePx: 11
        });
        guides.angleIndicator = {
          center: { ...anchor },
          startAngle: refEdgeAngle,
          endAngle: finalAngle,
          label: '90°',
          snapped: true
        };
      } else {
        // Horizontal reference ray at anchor for intuitive angle readout
        const refRayAngle = Math.abs(finalDx) >= 1e-3 && finalDx < 0 ? Math.PI : 0;
        const relDeg = Math.round((Math.abs(angleDiffRad(finalAngle, 0)) * 180) / Math.PI);
        const displayDeg = relDeg > 90 ? 180 - relDeg : relDeg;
        const isRightCardinal = snappedKind === 'cardinal' && displayDeg === 90;

        if (snappedKind === 'cardinal') {
          const ux = finalDx / finalLen;
          const uy = finalDy / finalLen;
          guides.lines.push({
            from: { x: anchor.x - ux * ext * 0.5, y: anchor.y - uy * ext * 0.5 },
            to: { x: next.x + ux * ext * 0.6, y: next.y + uy * ext * 0.6 },
            kind: isRightCardinal ? 'perpendicular' : 'alignment'
          });
          if (isRightCardinal) {
            guides.lines.push({
              from: { x: anchor.x - ext * 0.7, y: anchor.y },
              to: { x: anchor.x + ext * 0.7, y: anchor.y },
              kind: 'axis'
            });
            guides.rightAngles.push({
              vertex: { ...anchor },
              dirA: { x: 1, y: 0 },
              dirB: { x: 0, y: finalDy >= 0 ? 1 : -1 },
              sizePx: 10
            });
          }
        } else if (snappedKind === 'diag45' || snappedKind === 'step15') {
          guides.lines.push({
            from: { x: anchor.x, y: anchor.y },
            to: { x: anchor.x + Math.cos(refRayAngle) * Math.min(finalLen, 42 / zoom), y: anchor.y },
            kind: 'axis'
          });
        }

        guides.angleIndicator = {
          center: { ...anchor },
          startAngle: refRayAngle,
          endAngle: finalAngle,
          label: `${displayDeg}°`,
          snapped: snappedKind !== 'none'
        };
      }
    }

    const p0 = handle.moving === 'p0' ? next : { ...anchor };
    const p1 = handle.moving === 'p1' ? next : { ...anchor };
    guides.activeVertex = { ...next };
    guides.vertices = [p0, p1];

    return {
      shape: shape.kind === 'arrow' ? { kind: 'arrow', p0, p1 } : { kind: 'line', p0, p1 },
      guides
    };
  }

  // --- 2. Rectangle & Square ---
  if (shape.kind === 'rectangle' && handle.kind === 'rect-corner') {
    let dx = targetPt.x - handle.anchor.x;
    let dy = targetPt.y - handle.anchor.y;
    let isSquareLocked = false;

    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const maxDim = Math.max(absDx, absDy);

    if (opts.keepAspect) {
      const side = Math.max(4, maxDim);
      dx = (dx >= 0 ? 1 : -1) * side;
      dy = (dy >= 0 ? 1 : -1) * side;
      isSquareLocked = true;
    } else if (opts.gentleAxisSnap && maxDim >= 12 && Math.abs(absDx - absDy) / maxDim <= 0.06) {
      // Soft magnetic snap to exact 1:1 square
      const side = (absDx + absDy) * 0.5;
      dx = (dx >= 0 ? 1 : -1) * side;
      dy = (dy >= 0 ? 1 : -1) * side;
      isSquareLocked = true;
    }

    let x2 = handle.anchor.x + dx;
    let y2 = handle.anchor.y + dy;

    // Optional alignment to existing page vertices when not square-locked
    if (!isSquareLocked && opts.gentleAxisSnap && refVerts.length > 0) {
      let bestX: Point | null = null;
      let bestY: Point | null = null;
      let bestDx = alignTol;
      let bestDy = alignTol;
      for (let i = 0; i < refVerts.length; i++) {
        const rv = refVerts[i];
        if (distance(rv, handle.anchor) < 4) continue;
        if (Math.abs(x2 - rv.x) < bestDx) {
          bestDx = Math.abs(x2 - rv.x);
          bestX = rv;
        }
        if (Math.abs(y2 - rv.y) < bestDy) {
          bestDy = Math.abs(y2 - rv.y);
          bestY = rv;
        }
      }
      if (bestX) {
        x2 = bestX.x;
        guides.lines.push({ from: { x: bestX.x, y: bestX.y }, to: { x: x2, y: y2 }, kind: 'alignment' });
      }
      if (bestY) {
        y2 = bestY.y;
        guides.lines.push({ from: { x: bestY.x, y: bestY.y }, to: { x: x2, y: y2 }, kind: 'alignment' });
      }
    }

    const x1 = handle.anchor.x;
    const y1 = handle.anchor.y;
    const box: BoundingBox = {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      width: Math.max(4, Math.abs(x2 - x1)),
      height: Math.max(4, Math.abs(y2 - y1))
    };

    const cx = box.x + box.width * 0.5;
    const cy = box.y + box.height * 0.5;
    const sx = x2 >= x1 ? 1 : -1;
    const sy = y2 >= y1 ? 1 : -1;

    // Center symmetry crosshair guides
    guides.lines.push(
      { from: { x: box.x, y: cy }, to: { x: box.x + box.width, y: cy }, kind: 'symmetry' },
      { from: { x: cx, y: box.y }, to: { x: cx, y: box.y + box.height }, kind: 'symmetry' }
    );

    // 90° right-angle markers at the anchor corner and dragged corner
    if (box.width >= 20 / zoom && box.height >= 20 / zoom) {
      guides.rightAngles.push(
        {
          vertex: { x: x1, y: y1 },
          dirA: { x: sx, y: 0 },
          dirB: { x: 0, y: sy },
          sizePx: 9
        },
        {
          vertex: { x: x2, y: y2 },
          dirA: { x: -sx, y: 0 },
          dirB: { x: 0, y: -sy },
          sizePx: 9
        }
      );
    }

    if (isSquareLocked) {
      // Diagonal 45° symmetry guide + crisp 1:1 badge
      guides.lines.push({
        from: { x: x1, y: y1 },
        to: { x: x2, y: y2 },
        kind: 'symmetry'
      });
      guides.badge = {
        pos: { x: cx, y: cy - 14 / zoom },
        text: '1:1 · 90°',
        accent: 'symmetry'
      };
    }

    guides.pivot = { x: cx, y: cy };
    guides.activeVertex = { x: x2, y: y2 };
    guides.vertices = [
      { x: box.x, y: box.y },
      { x: box.x + box.width, y: box.y },
      { x: box.x + box.width, y: box.y + box.height },
      { x: box.x, y: box.y + box.height }
    ];

    return {
      shape: { kind: 'rectangle', box },
      guides
    };
  }

  // --- 3. Circle & Ellipse ---
  if (shape.kind === 'ellipse' && handle.kind === 'ellipse-rim') {
    const center = { x: handle.cx, y: handle.cy };
    const dx = targetPt.x - center.x;
    const dy = targetPt.y - center.y;
    const dist = Math.max(4, Math.hypot(dx, dy));
    const rawAngle = Math.atan2(dy, dx);

    if (handle.wasCircle || opts.keepAspect) {
      let snappedAngle = rawAngle;
      let isSnapped = false;
      if (opts.snapAngle15) {
        const step = Math.PI / 12;
        snappedAngle = Math.round(rawAngle / step) * step;
        isSnapped = true;
      } else if (opts.gentleAxisSnap) {
        const step45 = Math.PI / 4;
        const nearest45 = Math.round(rawAngle / step45) * step45;
        if ((Math.abs(angleDiffRad(rawAngle, nearest45)) * 180) / Math.PI <= 4.0) {
          snappedAngle = nearest45;
          isSnapped = true;
        }
      }

      const rimPt = {
        x: center.x + Math.cos(snappedAngle) * dist,
        y: center.y + Math.sin(snappedAngle) * dist
      };
      guides.lines.push(
        { from: { x: center.x - dist, y: center.y }, to: { x: center.x + dist, y: center.y }, kind: 'symmetry' },
        { from: { x: center.x, y: center.y - dist }, to: { x: center.x, y: center.y + dist }, kind: 'symmetry' },
        { from: center, to: rimPt, kind: 'radius' }
      );
      if (dist >= 18 / zoom) {
        guides.rightAngles.push({
          vertex: center,
          dirA: { x: 1, y: 0 },
          dirB: { x: 0, y: -1 },
          sizePx: 8
        });
      }
      guides.angleIndicator = {
        center,
        startAngle: 0,
        endAngle: snappedAngle,
        label: formatDegLabel(snappedAngle),
        snapped: isSnapped
      };
      guides.badge = {
        pos: { x: center.x, y: center.y - dist - 14 / zoom },
        text: '1:1',
        accent: 'symmetry'
      };
      guides.pivot = center;
      guides.activeVertex = rimPt;

      return {
        shape: { kind: 'ellipse', cx: center.x, cy: center.y, rx: dist, ry: dist, rotation: 0 },
        guides
      };
    }

    // Non-circular ellipse: scale & rotate the entire ellipse smoothly around its center
    const scale = dist / Math.max(4, handle.baseDist);
    const rx = Math.max(4, handle.baseRx * scale);
    const ry = Math.max(4, handle.baseRy * scale);
    let rotation = normalizeAngleRad(handle.baseRotation + angleDiffRad(rawAngle, handle.baseAngle));
    let isSnapped = false;

    if (opts.snapAngle15) {
      const step = Math.PI / 12;
      rotation = Math.round(rotation / step) * step;
      isSnapped = true;
    } else if (opts.gentleAxisSnap) {
      const step45 = Math.PI / 4;
      const nearest45 = Math.round(rotation / step45) * step45;
      if ((Math.abs(angleDiffRad(rotation, nearest45)) * 180) / Math.PI <= 4.5) {
        rotation = nearest45;
        isSnapped = true;
      }
    }

    const ux = Math.cos(rotation);
    const uy = Math.sin(rotation);
    const vx = -uy;
    const vy = ux;

    guides.lines.push(
      {
        from: { x: center.x - ux * rx, y: center.y - uy * rx },
        to: { x: center.x + ux * rx, y: center.y + uy * rx },
        kind: 'symmetry'
      },
      {
        from: { x: center.x - vx * ry, y: center.y - vy * ry },
        to: { x: center.x + vx * ry, y: center.y + vy * ry },
        kind: 'symmetry'
      }
    );
    if (Math.min(rx, ry) >= 16 / zoom) {
      guides.rightAngles.push({
        vertex: center,
        dirA: { x: ux, y: uy },
        dirB: { x: vx, y: vy },
        sizePx: 8
      });
    }

    const nextShape: FittedShape = { kind: 'ellipse', cx: center.x, cy: center.y, rx, ry, rotation };
    const activeRim = getFittedShapeActiveTip(nextShape, handle);
    guides.lines.push({ from: center, to: activeRim, kind: 'radius' });
    guides.angleIndicator = {
      center,
      startAngle: 0,
      endAngle: rotation,
      label: formatDegLabel(rotation),
      snapped: isSnapped
    };
    guides.pivot = center;
    guides.activeVertex = activeRim;

    return { shape: nextShape, guides };
  }

  // --- 4. Polygon (Triangles, Diamonds, Quads, Pentagons, Hexagons) ---
  // Dynamically scales and rotates the ENTIRE polygon around its geometric centroid
  // while keeping the held vertex tracked to the stylus tip, with smart snapping & guides.
  if (shape.kind === 'polygon' && handle.kind === 'polygon-vertex') {
    const pivot = handle.pivot;
    const basePts = handle.basePoints;
    const n = basePts.length;
    if (n < 3) return { shape, guides };

    const rawDx = targetPt.x - pivot.x;
    const rawDy = targetPt.y - pivot.y;
    const curDist = Math.max(8, Math.hypot(rawDx, rawDy));
    const curAngle = Math.atan2(rawDy, rawDx);
    const scale = curDist / Math.max(6, handle.baseDist);
    let dTheta = angleDiffRad(curAngle, handle.baseAngle);

    let snappedKind: 'none' | 'edge-cardinal' | 'edge-perp' | 'symmetry-axis' | 'step15' = 'none';
    let snappedEdgeIndex = -1;
    let snappedSymAxisAngle = 0;

    if (opts.snapAngle15) {
      const step = Math.PI / 12;
      dTheta = Math.round(dTheta / step) * step;
      snappedKind = 'step15';
    } else if (opts.gentleAxisSnap) {
      const snapTolRad = (4.5 * Math.PI) / 180;
      let bestDiff = snapTolRad;
      let bestDelta = dTheta;

      // A. Snap when ANY polygon edge aligns horizontally (0°/180°) or vertically (90°/270°)
      for (let i = 0; i < n; i++) {
        const a = basePts[i];
        const b = basePts[(i + 1) % n];
        const baseEdgeAngle = Math.atan2(b.y - a.y, b.x - a.x);
        const rotEdgeAngle = normalizeAngleRad(baseEdgeAngle + dTheta);
        const nearestCardinal = Math.round(rotEdgeAngle / (Math.PI / 2)) * (Math.PI / 2);
        const diff = Math.abs(angleDiffRad(rotEdgeAngle, nearestCardinal));
        if (diff < bestDiff) {
          bestDiff = diff;
          bestDelta = normalizeAngleRad(dTheta + angleDiffRad(nearestCardinal, rotEdgeAngle));
          snappedKind = 'edge-cardinal';
          snappedEdgeIndex = i;
        }
      }

      // B. Snap when a symmetry axis (centroid -> held vertex, or triangle apex -> base midpoint)
      // becomes vertical (90°/-90°) or horizontal (0°/180°)
      const symAngle = normalizeAngleRad(handle.baseAngle + dTheta);
      const nearestSymCardinal = Math.round(symAngle / (Math.PI / 2)) * (Math.PI / 2);
      const symDiff = Math.abs(angleDiffRad(symAngle, nearestSymCardinal));
      if (symDiff < bestDiff) {
        bestDiff = symDiff;
        bestDelta = normalizeAngleRad(dTheta + angleDiffRad(nearestSymCardinal, symAngle));
        snappedKind = 'symmetry-axis';
        snappedSymAxisAngle = nearestSymCardinal;
      }

      // C. Snap when an edge becomes perpendicular (90°) to a nearby page reference edge
      if (snappedKind === 'none' && refEdges.length > 0) {
        for (let i = 0; i < n; i++) {
          const a = basePts[i];
          const b = basePts[(i + 1) % n];
          const rotEdgeAngle = normalizeAngleRad(Math.atan2(b.y - a.y, b.x - a.x) + dTheta);
          for (let j = 0; j < refEdges.length; j++) {
            const re = refEdges[j];
            const reAngle = Math.atan2(re.b.y - re.a.y, re.b.x - re.a.x);
            for (const offset of [Math.PI / 2, -Math.PI / 2]) {
              const targetA = normalizeAngleRad(reAngle + offset);
              const diff = Math.abs(angleDiffRad(rotEdgeAngle, targetA));
              if (diff < bestDiff) {
                bestDiff = diff;
                bestDelta = normalizeAngleRad(dTheta + angleDiffRad(targetA, rotEdgeAngle));
                snappedKind = 'edge-perp';
                snappedEdgeIndex = i;
              }
            }
          }
        }
      }

      dTheta = bestDelta;
    }

    // Apply unified similarity transform (scale + rotation around centroid) to ALL vertices
    const points: Point[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const off = rotateOffset((basePts[i].x - pivot.x) * scale, (basePts[i].y - pivot.y) * scale, dTheta);
      points[i] = { x: pivot.x + off.x, y: pivot.y + off.y };
    }

    const activePt = points[handle.vertexIndex] ?? points[0];
    const radiusExtent = Math.max(24 / zoom, curDist * 1.18);

    // Emit intelligent guides
    guides.lines.push({ from: pivot, to: activePt, kind: 'radius' });

    if (snappedKind === 'edge-cardinal' && snappedEdgeIndex >= 0) {
      const ea = points[snappedEdgeIndex];
      const eb = points[(snappedEdgeIndex + 1) % n];
      const edx = eb.x - ea.x;
      const edy = eb.y - ea.y;
      const elen = Math.hypot(edx, edy);
      if (elen > 1e-3) {
        const ext = 24 / zoom;
        const ux = edx / elen;
        const uy = edy / elen;
        guides.lines.push({
          from: { x: ea.x - ux * ext, y: ea.y - uy * ext },
          to: { x: eb.x + ux * ext, y: eb.y + uy * ext },
          kind: 'alignment'
        });
        // Perpendicular symmetry bisector through edge midpoint & centroid
        const mid = { x: (ea.x + eb.x) * 0.5, y: (ea.y + eb.y) * 0.5 };
        const nx = -uy;
        const ny = ux;
        guides.lines.push({
          from: { x: mid.x - nx * radiusExtent * 0.6, y: mid.y - ny * radiusExtent * 0.6 },
          to: { x: mid.x + nx * radiusExtent * 1.1, y: mid.y + ny * radiusExtent * 1.1 },
          kind: 'symmetry'
        });
        guides.rightAngles.push({
          vertex: mid,
          dirA: { x: ux, y: uy },
          dirB: { x: nx, y: ny },
          sizePx: 8
        });
      }
    } else if (snappedKind === 'symmetry-axis') {
      const ux = Math.cos(snappedSymAxisAngle);
      const uy = Math.sin(snappedSymAxisAngle);
      guides.lines.push({
        from: { x: pivot.x - ux * radiusExtent, y: pivot.y - uy * radiusExtent },
        to: { x: pivot.x + ux * radiusExtent, y: pivot.y + uy * radiusExtent },
        kind: 'symmetry'
      });
    } else if (snappedKind === 'edge-perp' && snappedEdgeIndex >= 0) {
      const ea = points[snappedEdgeIndex];
      const eb = points[(snappedEdgeIndex + 1) % n];
      const edx = eb.x - ea.x;
      const edy = eb.y - ea.y;
      const elen = Math.hypot(edx, edy);
      if (elen > 1e-3) {
        const ext = 24 / zoom;
        const ux = edx / elen;
        const uy = edy / elen;
        guides.lines.push({
          from: { x: ea.x - ux * ext, y: ea.y - uy * ext },
          to: { x: eb.x + ux * ext, y: eb.y + uy * ext },
          kind: 'perpendicular'
        });
      }
    }

    // Detect any 90° interior polygon corners (e.g. right triangles / square corners)
    const rightMarkers = collectPolygonRightAngles(points);
    for (let i = 0; i < rightMarkers.length; i++) {
      guides.rightAngles.push(rightMarkers[i]);
    }

    const totalRotDeg = Math.round(((dTheta * 180) / Math.PI + 360) % 360);
    const displayDeg = totalRotDeg === 360 ? 0 : totalRotDeg;
    guides.angleIndicator = {
      center: pivot,
      startAngle: handle.baseAngle,
      endAngle: handle.baseAngle + dTheta,
      label: snappedKind === 'edge-perp' ? '90°' : `${displayDeg}°`,
      snapped: snappedKind !== 'none'
    };
    guides.pivot = pivot;
    guides.activeVertex = activePt;
    guides.vertices = points;

    return {
      shape: { kind: 'polygon', points },
      guides
    };
  }

  return { shape, guides };
}

/**
 * Updates a recognized shape in real time while the user keeps the pen down and drags
 * the active vertex/tip to a new position.
 */
export function adjustFittedShapeTip(
  shape: FittedShape,
  handle: HoldAdjustHandle,
  targetPt: Point,
  opts: HoldAdjustOptions = {}
): FittedShape {
  return adjustFittedShapeWithGuides(shape, handle, targetPt, opts).shape;
}
