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
  | {
      kind: 'polygon-vertex';
      vertexIndex: number;
      basePoints: Point[];
      fromRectangle?: boolean;
    }
  | {
      kind: 'ellipse-rim';
      anchorOpposite: Point;
      cx: number;
      cy: number;
      baseRx: number;
      baseRy: number;
      wasCircle: boolean;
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

function normalizeAngleRad(a: number): number {
  let out = a;
  while (out > Math.PI) out -= Math.PI * 2;
  while (out <= -Math.PI) out += Math.PI * 2;
  return out;
}

function angleDiffRad(a: number, b: number): number {
  return normalizeAngleRad(a - b);
}

function signedPolygonArea(points: readonly Point[]): number {
  const n = points.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

function isPointInPolygon(pt: Point, points: readonly Point[]): boolean {
  const n = points.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersects = ((yi > pt.y) !== (yj > pt.y)) &&
      (pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function reflectPointAcrossLine(pt: Point, a: Point, b: Point): Point {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return { ...pt };
  const t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq;
  const projX = a.x + dx * t;
  const projY = a.y + dy * t;
  return { x: 2 * projX - pt.x, y: 2 * projY - pt.y };
}

function reflectPointAcrossPerpBisector(pt: Point, segA: Point, segB: Point): Point {
  const mid = { x: (segA.x + segB.x) * 0.5, y: (segA.y + segB.y) * 0.5 };
  const dx = segB.x - segA.x;
  const dy = segB.y - segA.y;
  const b2 = { x: mid.x - dy, y: mid.y + dx };
  return reflectPointAcrossLine(pt, mid, b2);
}

function distanceToInfiniteLine(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return distance(pt, a);
  return Math.abs(dy * pt.x - dx * pt.y + b.x * a.y - b.y * a.x) / len;
}

function projectPointOntoLine(pt: Point, origin: Point, dir: Point): Point {
  const t = (pt.x - origin.x) * dir.x + (pt.y - origin.y) * dir.y;
  return { x: origin.x + dir.x * t, y: origin.y + dir.y * t };
}

function intersectLines(p1: Point, d1: Point, p2: Point, d2: Point): Point | null {
  const denom = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(denom) < 1e-5) return null;
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const t = (dx * d2.y - dy * d2.x) / denom;
  return { x: p1.x + d1.x * t, y: p1.y + d1.y * t };
}

function extendGuideSegment(a: Point, b: Point, ext: number): { from: Point; to: Point } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-5) return { from: { ...a }, to: { ...b } };
  const ux = dx / len;
  const uy = dy / len;
  return {
    from: { x: a.x - ux * ext, y: a.y - uy * ext },
    to: { x: b.x + ux * ext, y: b.y + uy * ext }
  };
}

function isAxisAlignedRectangle(points: readonly Point[], tol: number = 0.35): boolean {
  if (points.length !== 4) return false;
  const box = computePointsBoundingBox([...points]);
  if (box.width < 4 || box.height < 4) return false;
  for (let i = 0; i < 4; i++) {
    const a = points[i];
    const b = points[(i + 1) % 4];
    const horiz = Math.abs(a.y - b.y) <= tol && Math.abs(a.x - b.x) >= 3;
    const vert = Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) >= 3;
    if (!horiz && !vert) return false;
  }
  // Ensure consecutive edges alternate orientation (true 90° corners)
  const e0Horiz = Math.abs(points[0].y - points[1].y) <= tol;
  const e1Horiz = Math.abs(points[1].y - points[2].y) <= tol;
  return e0Horiz !== e1Horiz;
}

/**
 * Detects interior 90° right-angle corners on a polygon, ensuring every marker
 * points INSIDE the shape (never on exterior reflex corners). Only emits markers
 * for vertices participating in the active drag (or all 4 corners when all form
 * a full rectangle/square).
 */
function collectInteriorRightAngles(
  points: readonly Point[],
  activeIndices: ReadonlySet<number>,
  tolDeg: number = 1.2
): RightAngleMarker[] {
  const n = points.length;
  if (n < 3) return [];
  const area = signedPolygonArea(points);
  if (Math.abs(area) < 1e-2) return [];

  const allMatches: Array<{ idx: number; marker: RightAngleMarker }> = [];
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
    if (Math.abs(angleDeg - 90) > tolDeg) continue;

    // Verify convex interior corner via winding turn + point-in-polygon probe
    const e1x = curr.x - prev.x;
    const e1y = curr.y - prev.y;
    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const turn = e1x * e2y - e1y * e2x;
    if (turn * area <= 0) continue;

    const dirA = { x: ux / lu, y: uy / lu };
    const dirB = { x: vx / lv, y: vy / lv };
    const probeDist = Math.min(4, Math.min(lu, lv) * 0.15);
    const probe = {
      x: curr.x + (dirA.x + dirB.x) * probeDist,
      y: curr.y + (dirA.y + dirB.y) * probeDist
    };
    if (!isPointInPolygon(probe, points)) continue;

    allMatches.push({
      idx: i,
      marker: {
        vertex: { ...curr },
        dirA,
        dirB,
        sizePx: 9
      }
    });
  }

  const allCornersRight = allMatches.length === n;
  const out: RightAngleMarker[] = [];
  for (let i = 0; i < allMatches.length; i++) {
    const entry = allMatches[i];
    if (allCornersRight || activeIndices.has(entry.idx)) {
      out.push(entry.marker);
    }
  }
  return out;
}

/**
 * Checks if reflecting every vertex of `points` across the axis `a -> b` maps
 * the polygon onto itself within `tol` page points.
 */
function isPolygonSymmetricAcrossAxis(
  points: readonly Point[],
  a: Point,
  b: Point,
  tol: number
): boolean {
  const n = points.length;
  if (n < 3 || distance(a, b) < 1e-4) return false;
  for (let i = 0; i < n; i++) {
    const refl = reflectPointAcrossLine(points[i], a, b);
    let best = Infinity;
    for (let j = 0; j < n; j++) {
      const d = distance(refl, points[j]);
      if (d < best) best = d;
    }
    if (best > tol) return false;
  }
  return true;
}

function collectPolygonSymmetryAxes(
  points: readonly Point[],
  zoom: number
): ShapeGuideLine[] {
  const n = points.length;
  if (n < 3) return [];
  const tol = 1.8 / zoom;
  const ext = 16 / zoom;
  const axes: ShapeGuideLine[] = [];

  const pushAxisIfUnique = (a: Point, b: Point) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 6) return;
    const angle = ((Math.atan2(dy, dx) % Math.PI) + Math.PI) % Math.PI;
    const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
    for (let i = 0; i < axes.length; i++) {
      const existing = axes[i];
      const edx = existing.to.x - existing.from.x;
      const edy = existing.to.y - existing.from.y;
      const eAngle = ((Math.atan2(edy, edx) % Math.PI) + Math.PI) % Math.PI;
      const diff = Math.min(Math.abs(angle - eAngle), Math.PI - Math.abs(angle - eAngle));
      if (diff < 0.04 && distanceToInfiniteLine(mid, existing.from, existing.to) < 3 / zoom) {
        return;
      }
    }
    const seg = extendGuideSegment(a, b, ext);
    axes.push({ from: seg.from, to: seg.to, kind: 'symmetry' });
  };

  if (n === 3) {
    for (let i = 0; i < 3; i++) {
      const v = points[i];
      const oppA = points[(i + 1) % 3];
      const oppB = points[(i + 2) % 3];
      const oppMid = { x: (oppA.x + oppB.x) * 0.5, y: (oppA.y + oppB.y) * 0.5 };
      if (isPolygonSymmetricAcrossAxis(points, v, oppMid, tol)) {
        pushAxisIfUnique(v, oppMid);
      }
    }
    return axes;
  }

  if (n === 4) {
    // Midline axes (rectangles, squares, isosceles trapezoids)
    const m01 = { x: (points[0].x + points[1].x) * 0.5, y: (points[0].y + points[1].y) * 0.5 };
    const m23 = { x: (points[2].x + points[3].x) * 0.5, y: (points[2].y + points[3].y) * 0.5 };
    const m12 = { x: (points[1].x + points[2].x) * 0.5, y: (points[1].y + points[2].y) * 0.5 };
    const m30 = { x: (points[3].x + points[0].x) * 0.5, y: (points[3].y + points[0].y) * 0.5 };
    if (isPolygonSymmetricAcrossAxis(points, m01, m23, tol)) {
      pushAxisIfUnique(m01, m23);
    }
    if (isPolygonSymmetricAcrossAxis(points, m12, m30, tol)) {
      pushAxisIfUnique(m12, m30);
    }
    // Diagonal axes (kites, rhombuses, squares) — skip diagonals if already showing 2 rectangle midlines
    if (axes.length < 2) {
      if (isPolygonSymmetricAcrossAxis(points, points[0], points[2], tol)) {
        pushAxisIfUnique(points[0], points[2]);
      }
      if (isPolygonSymmetricAcrossAxis(points, points[1], points[3], tol)) {
        pushAxisIfUnique(points[1], points[3]);
      }
    }
    return axes;
  }

  // General polygons (n >= 5): test axes through centroid and each vertex / edge midpoint
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    cx += points[i].x;
    cy += points[i].y;
  }
  const centroid = { x: cx / n, y: cy / n };
  for (let i = 0; i < n; i++) {
    const v = points[i];
    if (isPolygonSymmetricAcrossAxis(points, centroid, v, tol)) {
      const opp = { x: 2 * centroid.x - v.x, y: 2 * centroid.y - v.y };
      pushAxisIfUnique(opp, v);
      if (axes.length >= 2) break;
    }
  }
  return axes;
}

/**
 * Determines which endpoint / last vertex of a freshly snapped shape corresponds
 * to the user's held stylus tip so dragging repositions that specific vertex
 * individually while keeping all other vertices fixed.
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
    return {
      kind: 'polygon-vertex',
      vertexIndex: bestIdx,
      basePoints: corners,
      fromRectangle: true
    };
  }
  if (shape.kind === 'ellipse') {
    const dx = tipPt.x - shape.cx;
    const dy = tipPt.y - shape.cy;
    const ang = Math.hypot(dx, dy) > 1e-3 ? Math.atan2(dy, dx) : 0;
    const rimPt = {
      x: shape.cx + Math.cos(ang) * shape.rx,
      y: shape.cy + Math.sin(ang) * shape.ry
    };
    const anchorOpposite = {
      x: 2 * shape.cx - rimPt.x,
      y: 2 * shape.cy - rimPt.y
    };
    const wasCircle = Math.abs(shape.rx - shape.ry) <= Math.max(1.5, Math.max(shape.rx, shape.ry) * 0.02);
    return {
      kind: 'ellipse-rim',
      anchorOpposite,
      cx: shape.cx,
      cy: shape.cy,
      baseRx: shape.rx,
      baseRy: shape.ry,
      wasCircle
    };
  }
  // Polygon (triangles, quads, diamonds, pentagons, hexagons)
  let bestIdx = shape.points.length - 1;
  let bestDist = Infinity;
  for (let i = 0; i < shape.points.length; i++) {
    const d = distance(tipPt, shape.points[i]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return {
    kind: 'polygon-vertex',
    vertexIndex: bestIdx,
    basePoints: shape.points.map(p => ({ ...p }))
  };
}

/** Returns the current coordinate of the active held vertex controlled by `handle`. */
export function getFittedShapeActiveTip(shape: FittedShape, handle: HoldAdjustHandle): Point {
  if (shape.kind === 'line' && handle.kind === 'line-end') {
    return handle.moving === 'p1' ? { ...shape.p1 } : { ...shape.p0 };
  }
  if (shape.kind === 'arrow' && handle.kind === 'arrow-end') {
    return handle.moving === 'p1' ? { ...shape.p1 } : { ...shape.p0 };
  }
  if (handle.kind === 'polygon-vertex') {
    if (shape.kind === 'polygon') {
      const pt = shape.points[handle.vertexIndex] ?? shape.points[shape.points.length - 1];
      return { ...pt };
    }
    if (shape.kind === 'rectangle') {
      const b = shape.box;
      const corners: Point[] = [
        { x: b.x, y: b.y },
        { x: b.x + b.width, y: b.y },
        { x: b.x + b.width, y: b.y + b.height },
        { x: b.x, y: b.y + b.height }
      ];
      return { ...(corners[handle.vertexIndex] ?? corners[2]) };
    }
  }
  if (shape.kind === 'ellipse' && handle.kind === 'ellipse-rim') {
    return {
      x: 2 * shape.cx - handle.anchorOpposite.x,
      y: 2 * shape.cy - handle.anchorOpposite.y
    };
  }
  return { x: 0, y: 0 };
}

/**
 * Returns empty initial guides when hold recognition fires so no permanent
 * indicators clutter the shape before a geometric condition is triggered.
 */
export function buildInitialHoldGuides(_shape: FittedShape, _handle: HoldAdjustHandle): ShapeAdjustmentGuides {
  return emptyShapeGuides();
}

/**
 * Dynamically updates the recognized shape by repositioning ONLY the held last
 * vertex while keeping all other vertices fixed, and emits minimal contextual
 * visual guides (straight-line alignment, symmetry axes, and interior 90°
 * right-angle markers) ONLY when their geometric conditions are satisfied.
 */
export function adjustFittedShapeWithGuides(
  shape: FittedShape,
  handle: HoldAdjustHandle,
  targetPt: Point,
  opts: HoldAdjustOptions = {}
): HoldAdjustResult {
  const zoom = Math.max(0.25, opts.zoom ?? 1);
  const alignTol = 5.5 / zoom;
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

    let snappedKind: 'none' | 'perp-edge' | 'collinear-edge' | 'cardinal' | 'step15' = 'none';
    let refEdgeHit: ReferenceEdge | null = null;
    let refEdgeAngle = 0;

    if (len >= 8) {
      if (opts.snapAngle15) {
        next = snapEndpoint15Deg(anchor, next);
        snappedKind = 'step15';
      } else if (opts.gentleAxisSnap) {
        // Priority 1: Perpendicular (90°) to a reference edge near/touching the anchor
        const perpTolRad = (4.0 * Math.PI) / 180;
        const nearEdgeTol = Math.max(18 / zoom, 10);
        let bestPerpDiff = perpTolRad;
        let bestPerpAngle = 0;

        for (let i = 0; i < refEdges.length; i++) {
          const edge = refEdges[i];
          const edx = edge.b.x - edge.a.x;
          const edy = edge.b.y - edge.a.y;
          const elen = Math.hypot(edx, edy);
          if (elen < 8) continue;
          if (distanceToSegment(anchor, edge.a, edge.b) > nearEdgeTol) continue;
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
          // Priority 2: Collinear alignment with an existing reference edge
          const colTolRad = (3.5 * Math.PI) / 180;
          let bestColDiff = colTolRad;
          let bestColAngle = 0;
          for (let i = 0; i < refEdges.length; i++) {
            const edge = refEdges[i];
            const edx = edge.b.x - edge.a.x;
            const edy = edge.b.y - edge.a.y;
            const elen = Math.hypot(edx, edy);
            if (elen < 8) continue;
            if (distanceToInfiniteLine(anchor, edge.a, edge.b) > 6 / zoom) continue;
            const eAngle = Math.atan2(edy, edx);
            for (const cand of [eAngle, normalizeAngleRad(eAngle + Math.PI)]) {
              const diff = Math.abs(angleDiffRad(rawAngle, cand));
              if (diff < bestColDiff) {
                bestColDiff = diff;
                bestColAngle = cand;
                refEdgeHit = edge;
                refEdgeAngle = eAngle;
              }
            }
          }

          if (refEdgeHit) {
            next = {
              x: anchor.x + Math.cos(bestColAngle) * len,
              y: anchor.y + Math.sin(bestColAngle) * len
            };
            snappedKind = 'collinear-edge';
          } else {
            // Priority 3: Perfectly horizontal or vertical straight-line snap
            const cardinalAngle = Math.round(rawAngle / (Math.PI / 2)) * (Math.PI / 2);
            const cardDiffDeg = (Math.abs(angleDiffRad(rawAngle, cardinalAngle)) * 180) / Math.PI;
            if (cardDiffDeg <= 3.8) {
              const isHoriz = Math.abs(Math.sin(cardinalAngle)) < 0.5;
              next = isHoriz
                ? { x: anchor.x + (rawDx >= 0 ? len : -len), y: anchor.y }
                : { x: anchor.x, y: anchor.y + (rawDy >= 0 ? len : -len) };
              snappedKind = 'cardinal';
            }
          }
        }

        // Priority 4: Horizontal/vertical alignment with existing page vertices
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
            guides.lines.push({ from: { ...bestAlignX }, to: { ...next }, kind: 'alignment' });
          }
          if (bestAlignY) {
            next.y = bestAlignY.y;
            guides.lines.push({ from: { ...bestAlignY }, to: { ...next }, kind: 'alignment' });
          }
        }
      }
    }

    const finalDx = next.x - anchor.x;
    const finalDy = next.y - anchor.y;
    const finalLen = Math.hypot(finalDx, finalDy);

    if (finalLen >= 8) {
      const ext = Math.max(22 / zoom, finalLen * 0.22);
      if (snappedKind === 'perp-edge' && refEdgeHit) {
        const dirRef = { x: Math.cos(refEdgeAngle), y: Math.sin(refEdgeAngle) };
        const dirLine = { x: finalDx / finalLen, y: finalDy / finalLen };
        guides.rightAngles.push({
          vertex: { ...anchor },
          dirA: dirRef,
          dirB: dirLine,
          sizePx: 10
        });
      } else if (snappedKind === 'collinear-edge' && refEdgeHit) {
        const seg = extendGuideSegment(anchor, next, ext);
        guides.lines.push({ from: seg.from, to: seg.to, kind: 'alignment' });
      } else if (snappedKind === 'cardinal' || (snappedKind === 'step15' && (Math.abs(finalDx) <= 0.25 || Math.abs(finalDy) <= 0.25))) {
        const seg = extendGuideSegment(anchor, next, ext);
        guides.lines.push({ from: seg.from, to: seg.to, kind: 'alignment' });
      }
    }

    const p0 = handle.moving === 'p0' ? next : { ...anchor };
    const p1 = handle.moving === 'p1' ? next : { ...anchor };
    return {
      shape: shape.kind === 'arrow' ? { kind: 'arrow', p0, p1 } : { kind: 'line', p0, p1 },
      guides
    };
  }

  // --- 2. Polygon / Triangle / Rectangle / Square (Single-Vertex Manipulation) ---
  // Reposition ONLY the held vertex `points[k]` while keeping every other vertex fixed.
  if (handle.kind === 'polygon-vertex') {
    const basePts = handle.basePoints;
    const n = basePts.length;
    if (n < 3) return { shape, guides };

    const k = Math.max(0, Math.min(n - 1, handle.vertexIndex));
    const points = basePts.map(p => ({ ...p }));
    const prevIdx = (k - 1 + n) % n;
    const nextIdx = (k + 1) % n;
    const P = points[prevIdx];
    const N = points[nextIdx];

    let V: Point = { ...targetPt };
    let alignedRefX: Point | null = null;
    let alignedRefY: Point | null = null;

    if (opts.snapAngle15) {
      V = snapEndpoint15Deg(P, V);
    } else if (opts.gentleAxisSnap) {
      let lockedX = false;
      let lockedY = false;

      // A. Horizontal / vertical straight-line snap on incident edges (P -> V and N -> V)
      const tryCardinalTo = (refPt: Point) => {
        const dx = V.x - refPt.x;
        const dy = V.y - refPt.y;
        const len = Math.hypot(dx, dy);
        if (len < 10 / zoom) return;
        const angDeg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
        if (!lockedY && (angDeg <= 3.8 || Math.abs(angDeg - 180) <= 3.8 || Math.abs(dy) <= alignTol)) {
          V.y = refPt.y;
          lockedY = true;
        }
        if (!lockedX && (Math.abs(angDeg - 90) <= 3.8 || Math.abs(dx) <= alignTol)) {
          V.x = refPt.x;
          lockedX = true;
        }
      };

      tryCardinalTo(P);
      tryCardinalTo(N);

      // B. Symmetry snap (triangles & quadrilaterals)
      if (!(lockedX && lockedY)) {
        if (n === 3) {
          const baseDx = N.x - P.x;
          const baseDy = N.y - P.y;
          const baseLen = Math.hypot(baseDx, baseDy);
          if (baseLen >= 12) {
            const u = { x: baseDx / baseLen, y: baseDy / baseLen };
            const nrm = { x: -u.y, y: u.x };
            const mid = { x: (P.x + N.x) * 0.5, y: (P.y + N.y) * 0.5 };
            const offAlongBase = (V.x - mid.x) * u.x + (V.y - mid.y) * u.y;
            const symTol = Math.max(6 / zoom, baseLen * 0.045);
            if (Math.abs(offAlongBase) <= symTol) {
              let proj = (V.x - mid.x) * nrm.x + (V.y - mid.y) * nrm.y;
              const eqH = (Math.sqrt(3) * 0.5) * baseLen;
              if (Math.abs(Math.abs(proj) - eqH) <= 6 / zoom) {
                proj = (proj >= 0 ? 1 : -1) * eqH;
              }
              V = { x: mid.x + nrm.x * proj, y: mid.y + nrm.y * proj };
              lockedX = true;
              lockedY = true;
            } else {
              // Secondary isosceles leg-length symmetry: |V - P| == |N - P| or |V - N| == |P - N|
              const dVP = distance(V, P);
              const dVN = distance(V, N);
              const legTol = 5.5 / zoom;
              if (dVP >= 12 && Math.abs(dVP - baseLen) <= legTol) {
                const s = baseLen / dVP;
                V = { x: P.x + (V.x - P.x) * s, y: P.y + (V.y - P.y) * s };
                lockedX = true;
                lockedY = true;
              } else if (dVN >= 12 && Math.abs(dVN - baseLen) <= legTol) {
                const s = baseLen / dVN;
                V = { x: N.x + (V.x - N.x) * s, y: N.y + (V.y - N.y) * s };
                lockedX = true;
                lockedY = true;
              }
            }
          }
        } else if (n === 4) {
          const O = points[(k + 2) % 4];
          const symPtTol = 7 / zoom;
          // Midline reflection symmetry across perpendicular bisector of N..O or P..O
          // (completes exact rectangles, squares, and isosceles trapezoids)
          const candMid1 = reflectPointAcrossPerpBisector(P, N, O);
          const candMid2 = reflectPointAcrossPerpBisector(N, P, O);
          if (distance(V, candMid1) <= symPtTol) {
            V = candMid1;
            lockedX = true;
            lockedY = true;
          } else if (distance(V, candMid2) <= symPtTol) {
            V = candMid2;
            lockedX = true;
            lockedY = true;
          } else {
            // Diagonal / kite / rhombus symmetry when O lies on perpendicular bisector of P..N
            const pnLen = distance(P, N);
            if (pnLen >= 12) {
              const u = { x: (N.x - P.x) / pnLen, y: (N.y - P.y) / pnLen };
              const nrm = { x: -u.y, y: u.x };
              const midPN = { x: (P.x + N.x) * 0.5, y: (P.y + N.y) * 0.5 };
              const oOff = Math.abs((O.x - midPN.x) * u.x + (O.y - midPN.y) * u.y);
              if (oOff <= 3.5 / zoom) {
                const vOff = Math.abs((V.x - midPN.x) * u.x + (V.y - midPN.y) * u.y);
                if (vOff <= 6 / zoom) {
                  const proj = (V.x - midPN.x) * nrm.x + (V.y - midPN.y) * nrm.y;
                  V = { x: midPN.x + nrm.x * proj, y: midPN.y + nrm.y * proj };
                  lockedX = true;
                  lockedY = true;
                }
              }
            }
          }
        }
      }

      // C. 90° Right-angle snap at P, N, or V itself (Thales circle)
      if (!(lockedX && lockedY)) {
        const rightTolDeg = 3.5;
        const PPrev = points[(prevIdx - 1 + n) % n];
        const NNext = points[(nextIdx + 1) % n];

        let perpLineP: { origin: Point; dir: Point } | null = null;
        const ppDx = PPrev.x - P.x;
        const ppDy = PPrev.y - P.y;
        const ppLen = Math.hypot(ppDx, ppDy);
        const vpLen = distance(V, P);
        if (ppLen >= 12 && vpLen >= 14 / zoom) {
          const dotP = ((V.x - P.x) * ppDx + (V.y - P.y) * ppDy) / (vpLen * ppLen);
          const degP = (Math.acos(Math.max(-1, Math.min(1, dotP))) * 180) / Math.PI;
          if (Math.abs(degP - 90) <= rightTolDeg) {
            perpLineP = { origin: P, dir: { x: -ppDy / ppLen, y: ppDx / ppLen } };
          }
        }

        let perpLineN: { origin: Point; dir: Point } | null = null;
        const nnDx = NNext.x - N.x;
        const nnDy = NNext.y - N.y;
        const nnLen = Math.hypot(nnDx, nnDy);
        const vnLen = distance(V, N);
        if (nnLen >= 12 && vnLen >= 14 / zoom) {
          const dotN = ((V.x - N.x) * nnDx + (V.y - N.y) * nnDy) / (vnLen * nnLen);
          const degN = (Math.acos(Math.max(-1, Math.min(1, dotN))) * 180) / Math.PI;
          if (Math.abs(degN - 90) <= rightTolDeg) {
            perpLineN = { origin: N, dir: { x: -nnDy / nnLen, y: nnDx / nnLen } };
          }
        }

        if (perpLineP && perpLineN) {
          const hit = intersectLines(perpLineP.origin, perpLineP.dir, perpLineN.origin, perpLineN.dir);
          if (hit && distance(hit, V) <= 24 / zoom) {
            V = hit;
            lockedX = true;
            lockedY = true;
          }
        } else if (perpLineP) {
          V = projectPointOntoLine(V, perpLineP.origin, perpLineP.dir);
          lockedX = true;
          lockedY = true;
        } else if (perpLineN) {
          V = projectPointOntoLine(V, perpLineN.origin, perpLineN.dir);
          lockedX = true;
          lockedY = true;
        } else if (vpLen >= 14 / zoom && vnLen >= 14 / zoom) {
          // Angle at dragged vertex V itself (∠(P, V, N) == 90° -> Thales circle)
          const dotV = ((P.x - V.x) * (N.x - V.x) + (P.y - V.y) * (N.y - V.y)) / (vpLen * vnLen);
          const degV = (Math.acos(Math.max(-1, Math.min(1, dotV))) * 180) / Math.PI;
          if (Math.abs(degV - 90) <= rightTolDeg) {
            const midPN = { x: (P.x + N.x) * 0.5, y: (P.y + N.y) * 0.5 };
            const r = distance(P, N) * 0.5;
            const dFromMid = distance(V, midPN);
            if (r >= 8 && dFromMid > 1e-3) {
              V = {
                x: midPN.x + ((V.x - midPN.x) / dFromMid) * r,
                y: midPN.y + ((V.y - midPN.y) / dFromMid) * r
              };
              lockedX = true;
              lockedY = true;
            }
          }
        }
      }

      // D. Alignment with non-adjacent polygon vertices or existing page vertices
      if (!lockedX || !lockedY) {
        const candidates: Point[] = [];
        for (let i = 0; i < n; i++) {
          if (i !== k && i !== prevIdx && i !== nextIdx) candidates.push(points[i]);
        }
        for (let i = 0; i < refVerts.length; i++) candidates.push(refVerts[i]);

        let bestDx = alignTol;
        let bestDy = alignTol;
        for (let i = 0; i < candidates.length; i++) {
          const rv = candidates[i];
          if (!lockedX && Math.abs(V.x - rv.x) < bestDx) {
            bestDx = Math.abs(V.x - rv.x);
            alignedRefX = rv;
          }
          if (!lockedY && Math.abs(V.y - rv.y) < bestDy) {
            bestDy = Math.abs(V.y - rv.y);
            alignedRefY = rv;
          }
        }
        if (alignedRefX) V.x = alignedRefX.x;
        if (alignedRefY) V.y = alignedRefY.y;
      }
    }

    points[k] = V;

    // Emit ONLY contextual guides for conditions actually satisfied on `points`:
    const edgeExt = 18 / zoom;

    // 1. Straight-line alignment guides on incident edges (P -> V, N -> V)
    const incidentRefs = [P, N];
    for (let i = 0; i < incidentRefs.length; i++) {
      const refPt = incidentRefs[i];
      const len = distance(refPt, V);
      if (len < 10 / zoom) continue;
      if (Math.abs(V.y - refPt.y) <= 0.3 || Math.abs(V.x - refPt.x) <= 0.3) {
        const seg = extendGuideSegment(refPt, V, edgeExt);
        guides.lines.push({ from: seg.from, to: seg.to, kind: 'alignment' });
      }
    }
    if (alignedRefX) {
      guides.lines.push({ from: { ...alignedRefX }, to: { ...V }, kind: 'alignment' });
    }
    if (alignedRefY) {
      guides.lines.push({ from: { ...alignedRefY }, to: { ...V }, kind: 'alignment' });
    }

    // 2. Symmetry axis guide lines when shape is symmetrical
    const symAxes = collectPolygonSymmetryAxes(points, zoom);
    for (let i = 0; i < symAxes.length; i++) {
      guides.lines.push(symAxes[i]);
    }

    // 3. Interior 90° right-angle indicators directly at right-angle vertices
    const activeSet = new Set<number>([prevIdx, k, nextIdx]);
    const rightMarkers = collectInteriorRightAngles(points, activeSet, 1.2);
    for (let i = 0; i < rightMarkers.length; i++) {
      guides.rightAngles.push(rightMarkers[i]);
    }

    if (handle.fromRectangle && isAxisAlignedRectangle(points)) {
      return {
        shape: { kind: 'rectangle', box: computePointsBoundingBox(points) },
        guides
      };
    }

    return {
      shape: { kind: 'polygon', points },
      guides
    };
  }

  // --- 3. Circle & Ellipse (Opposite rim anchored, dragged endpoint adjusts span) ---
  if (shape.kind === 'ellipse' && handle.kind === 'ellipse-rim') {
    const anchor = handle.anchorOpposite;
    let tip = { ...targetPt };
    const dx = tip.x - anchor.x;
    const dy = tip.y - anchor.y;
    const dist = Math.max(8, Math.hypot(dx, dy));

    if (handle.wasCircle || opts.keepAspect) {
      // Gentle horizontal/vertical diameter alignment
      let alignedAxis = false;
      if (opts.gentleAxisSnap) {
        const angDeg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
        if (angDeg <= 3.8 || Math.abs(angDeg - 180) <= 3.8) {
          tip = { x: anchor.x + (dx >= 0 ? dist : -dist), y: anchor.y };
          alignedAxis = true;
        } else if (Math.abs(angDeg - 90) <= 3.8) {
          tip = { x: anchor.x, y: anchor.y + (dy >= 0 ? dist : -dist) };
          alignedAxis = true;
        }
      }
      const cx = (anchor.x + tip.x) * 0.5;
      const cy = (anchor.y + tip.y) * 0.5;
      const r = dist * 0.5;
      if (alignedAxis) {
        const ext = 14 / zoom;
        const seg = extendGuideSegment(anchor, tip, ext);
        guides.lines.push({ from: seg.from, to: seg.to, kind: 'symmetry' });
      }
      return {
        shape: { kind: 'ellipse', cx, cy, rx: r, ry: r },
        guides
      };
    }

    // General ellipse: keep opposite rim anchor fixed and update radii from span
    const cx = (anchor.x + tip.x) * 0.5;
    const cy = (anchor.y + tip.y) * 0.5;
    const baseRatio = handle.baseRx / Math.max(4, handle.baseRy);
    let rx = Math.max(4, Math.abs(tip.x - anchor.x) * 0.5);
    let ry = Math.max(4, Math.abs(tip.y - anchor.y) * 0.5);
    if (rx < 6 && ry >= 6) rx = Math.max(4, ry * baseRatio);
    if (ry < 6 && rx >= 6) ry = Math.max(4, rx / Math.max(0.2, baseRatio));

    const maxR = Math.max(rx, ry);
    if (opts.gentleAxisSnap && maxR >= 10 && Math.abs(rx - ry) / maxR <= 0.05) {
      const r = (rx + ry) * 0.5;
      rx = r;
      ry = r;
      guides.lines.push(
        { from: { x: cx - r, y: cy }, to: { x: cx + r, y: cy }, kind: 'symmetry' },
        { from: { x: cx, y: cy - r }, to: { x: cx, y: cy + r }, kind: 'symmetry' }
      );
    }

    return {
      shape: { kind: 'ellipse', cx, cy, rx, ry },
      guides
    };
  }

  return { shape, guides };
}

/**
 * Updates a recognized shape in real time while the user keeps the pen down and drags
 * the active held vertex to a new position.
 */
export function adjustFittedShapeTip(
  shape: FittedShape,
  handle: HoldAdjustHandle,
  targetPt: Point,
  opts: HoldAdjustOptions = {}
): FittedShape {
  return adjustFittedShapeWithGuides(shape, handle, targetPt, opts).shape;
}

export interface PolygonDrawGuideOptions {
  zoom?: number;
  snapAngle15?: boolean;
  /** When true, evaluates guides on `cursorPt` without moving it (e.g. after magnetic vertex snap). */
  disablePointSnap?: boolean;
  referenceVertices?: readonly Point[];
  referenceEdges?: readonly ReferenceEdge[];
}

export interface PolygonDrawGuideResult {
  point: Point;
  guides: ShapeAdjustmentGuides;
}

/**
 * Evaluates contextual smart guides (straight horizontal/vertical alignment,
 * existing vertex alignment, 90° right-angle corner indicators, and triangle/quad
 * symmetry axes) while interactively drawing a multi-point polygon.
 */
export function computePolygonDrawGuides(
  placedPoints: readonly Point[],
  cursorPt: Point,
  opts: PolygonDrawGuideOptions = {}
): PolygonDrawGuideResult {
  const guides = emptyShapeGuides();
  const n = placedPoints.length;
  if (n === 0) {
    return { point: { ...cursorPt }, guides };
  }

  const zoom = Math.max(0.25, opts.zoom ?? 1);
  const alignTol = 5.5 / zoom;
  const prev = placedPoints[n - 1];
  const p0 = placedPoints[0];

  // Preserve the 14pt start-ring closing magnet while still showing any active symmetry / 90° guides.
  if (n >= 3 && distance(cursorPt, p0) < 14) {
    const symAxes = collectPolygonSymmetryAxes(placedPoints, zoom);
    for (let i = 0; i < symAxes.length; i++) guides.lines.push(symAxes[i]);
    const rightMarkers = collectInteriorRightAngles(placedPoints, new Set<number>([0, n - 1]), 1.2);
    for (let i = 0; i < rightMarkers.length; i++) guides.rightAngles.push(rightMarkers[i]);
    return { point: { ...cursorPt }, guides };
  }

  let V: Point = { ...cursorPt };
  let alignedRefX: Point | null = null;
  let alignedRefY: Point | null = null;
  const refVerts = opts.referenceVertices ?? [];

  if (!opts.disablePointSnap) {
    if (opts.snapAngle15) {
      V = snapEndpoint15Deg(prev, V);
    } else {
      let lockedX = false;
      let lockedY = false;

      // 1. Horizontal / vertical cardinal alignment against previous vertex (and start vertex when >= 2)
      const tryCardinalTo = (refPt: Point) => {
        const dx = V.x - refPt.x;
        const dy = V.y - refPt.y;
        const len = Math.hypot(dx, dy);
        if (len < 10 / zoom) return;
        const angDeg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
        if (!lockedY && (angDeg <= 3.8 || Math.abs(angDeg - 180) <= 3.8 || Math.abs(dy) <= alignTol)) {
          V.y = refPt.y;
          lockedY = true;
        }
        if (!lockedX && (Math.abs(angDeg - 90) <= 3.8 || Math.abs(dx) <= alignTol)) {
          V.x = refPt.x;
          lockedX = true;
        }
      };

      tryCardinalTo(prev);
      if (n >= 2) {
        tryCardinalTo(p0);
      }

      // 2. Symmetry snap for tentative triangle (n === 2) and tentative quad (n === 3)
      if (!(lockedX && lockedY)) {
        if (n === 2) {
          const baseDx = p0.x - prev.x;
          const baseDy = p0.y - prev.y;
          const baseLen = Math.hypot(baseDx, baseDy);
          if (baseLen >= 12) {
            const u = { x: baseDx / baseLen, y: baseDy / baseLen };
            const nrm = { x: -u.y, y: u.x };
            const mid = { x: (prev.x + p0.x) * 0.5, y: (prev.y + p0.y) * 0.5 };
            const offAlongBase = (V.x - mid.x) * u.x + (V.y - mid.y) * u.y;
            const symTol = Math.max(6 / zoom, baseLen * 0.045);
            if (Math.abs(offAlongBase) <= symTol) {
              let proj = (V.x - mid.x) * nrm.x + (V.y - mid.y) * nrm.y;
              const eqH = (Math.sqrt(3) * 0.5) * baseLen;
              if (Math.abs(Math.abs(proj) - eqH) <= 6 / zoom) {
                proj = (proj >= 0 ? 1 : -1) * eqH;
              }
              V = { x: mid.x + nrm.x * proj, y: mid.y + nrm.y * proj };
              lockedX = true;
              lockedY = true;
            } else {
              const dVP = distance(V, prev);
              const dV0 = distance(V, p0);
              const legTol = 5.5 / zoom;
              if (dVP >= 12 && Math.abs(dVP - baseLen) <= legTol) {
                const s = baseLen / dVP;
                V = { x: prev.x + (V.x - prev.x) * s, y: prev.y + (V.y - prev.y) * s };
                lockedX = true;
                lockedY = true;
              } else if (dV0 >= 12 && Math.abs(dV0 - baseLen) <= legTol) {
                const s = baseLen / dV0;
                V = { x: p0.x + (V.x - p0.x) * s, y: p0.y + (V.y - p0.y) * s };
                lockedX = true;
                lockedY = true;
              }
            }
          }
        } else if (n === 3) {
          const O = placedPoints[1];
          const symPtTol = 7 / zoom;
          const candMid1 = reflectPointAcrossPerpBisector(prev, p0, O);
          const candMid2 = reflectPointAcrossPerpBisector(p0, prev, O);
          if (distance(V, candMid1) <= symPtTol) {
            V = candMid1;
            lockedX = true;
            lockedY = true;
          } else if (distance(V, candMid2) <= symPtTol) {
            V = candMid2;
            lockedX = true;
            lockedY = true;
          } else {
            const p0PrevLen = distance(prev, p0);
            if (p0PrevLen >= 12) {
              const u = { x: (p0.x - prev.x) / p0PrevLen, y: (p0.y - prev.y) / p0PrevLen };
              const nrm = { x: -u.y, y: u.x };
              const mid = { x: (prev.x + p0.x) * 0.5, y: (prev.y + p0.y) * 0.5 };
              const oOff = Math.abs((O.x - mid.x) * u.x + (O.y - mid.y) * u.y);
              if (oOff <= 3.5 / zoom) {
                const vOff = Math.abs((V.x - mid.x) * u.x + (V.y - mid.y) * u.y);
                if (vOff <= 6 / zoom) {
                  const proj = (V.x - mid.x) * nrm.x + (V.y - mid.y) * nrm.y;
                  V = { x: mid.x + nrm.x * proj, y: mid.y + nrm.y * proj };
                  lockedX = true;
                  lockedY = true;
                }
              }
            }
          }
        }
      }

      // 3. 90° Right-angle snap at prev, p0, or V itself when n >= 2
      if (!(lockedX && lockedY) && n >= 2) {
        const rightTolDeg = 3.5;
        const PPrev = placedPoints[n - 2];
        const P0Next = placedPoints[1];

        let perpLinePrev: { origin: Point; dir: Point } | null = null;
        const ppDx = PPrev.x - prev.x;
        const ppDy = PPrev.y - prev.y;
        const ppLen = Math.hypot(ppDx, ppDy);
        const vpLen = distance(V, prev);
        if (ppLen >= 12 && vpLen >= 14 / zoom) {
          const dotP = ((V.x - prev.x) * ppDx + (V.y - prev.y) * ppDy) / (vpLen * ppLen);
          const degP = (Math.acos(Math.max(-1, Math.min(1, dotP))) * 180) / Math.PI;
          if (Math.abs(degP - 90) <= rightTolDeg) {
            perpLinePrev = { origin: prev, dir: { x: -ppDy / ppLen, y: ppDx / ppLen } };
          }
        }

        let perpLineStart: { origin: Point; dir: Point } | null = null;
        if (n >= 3) {
          const sDx = P0Next.x - p0.x;
          const sDy = P0Next.y - p0.y;
          const sLen = Math.hypot(sDx, sDy);
          const vsLen = distance(V, p0);
          if (sLen >= 12 && vsLen >= 14 / zoom) {
            const dotS = ((V.x - p0.x) * sDx + (V.y - p0.y) * sDy) / (vsLen * sLen);
            const degS = (Math.acos(Math.max(-1, Math.min(1, dotS))) * 180) / Math.PI;
            if (Math.abs(degS - 90) <= rightTolDeg) {
              perpLineStart = { origin: p0, dir: { x: -sDy / sLen, y: sDx / sLen } };
            }
          }
        }

        if (perpLinePrev && perpLineStart) {
          const hit = intersectLines(perpLinePrev.origin, perpLinePrev.dir, perpLineStart.origin, perpLineStart.dir);
          if (hit && distance(hit, V) <= 24 / zoom) {
            V = hit;
            lockedX = true;
            lockedY = true;
          }
        } else if (perpLinePrev) {
          V = projectPointOntoLine(V, perpLinePrev.origin, perpLinePrev.dir);
          lockedX = true;
          lockedY = true;
        } else if (perpLineStart) {
          V = projectPointOntoLine(V, perpLineStart.origin, perpLineStart.dir);
          lockedX = true;
          lockedY = true;
        } else if (n >= 3) {
          const v0Len = distance(V, p0);
          if (vpLen >= 14 / zoom && v0Len >= 14 / zoom) {
            const dotV = ((prev.x - V.x) * (p0.x - V.x) + (prev.y - V.y) * (p0.y - V.y)) / (vpLen * v0Len);
            const degV = (Math.acos(Math.max(-1, Math.min(1, dotV))) * 180) / Math.PI;
            if (Math.abs(degV - 90) <= rightTolDeg) {
              const midSpan = { x: (prev.x + p0.x) * 0.5, y: (prev.y + p0.y) * 0.5 };
              const r = distance(prev, p0) * 0.5;
              const dFromMid = distance(V, midSpan);
              if (r >= 8 && dFromMid > 1e-3) {
                V = {
                  x: midSpan.x + ((V.x - midSpan.x) / dFromMid) * r,
                  y: midSpan.y + ((V.y - midSpan.y) / dFromMid) * r
                };
                lockedX = true;
                lockedY = true;
              }
            }
          }
        }
      }

      // 4. Alignment with earlier polygon vertices or page reference vertices
      if (!lockedX || !lockedY) {
        const candidates: Point[] = [];
        for (let i = 0; i < n - 1; i++) candidates.push(placedPoints[i]);
        for (let i = 0; i < refVerts.length; i++) candidates.push(refVerts[i]);

        let bestDx = alignTol;
        let bestDy = alignTol;
        for (let i = 0; i < candidates.length; i++) {
          const rv = candidates[i];
          if (!lockedX && Math.abs(V.x - rv.x) < bestDx) {
            bestDx = Math.abs(V.x - rv.x);
            alignedRefX = rv;
          }
          if (!lockedY && Math.abs(V.y - rv.y) < bestDy) {
            bestDy = Math.abs(V.y - rv.y);
            alignedRefY = rv;
          }
        }
        if (alignedRefX) V.x = alignedRefX.x;
        if (alignedRefY) V.y = alignedRefY.y;
      }
    }
  }

  // Emit ONLY contextual guides whose geometric conditions are actively satisfied
  const edgeExt = 18 / zoom;
  const incidentRefs = n >= 2 ? [prev, p0] : [prev];
  for (let i = 0; i < incidentRefs.length; i++) {
    const refPt = incidentRefs[i];
    const len = distance(refPt, V);
    if (len < 10 / zoom) continue;
    if (Math.abs(V.y - refPt.y) <= 0.3 || Math.abs(V.x - refPt.x) <= 0.3) {
      const seg = extendGuideSegment(refPt, V, edgeExt);
      guides.lines.push({ from: seg.from, to: seg.to, kind: 'alignment' });
    }
  }
  if (alignedRefX) {
    guides.lines.push({ from: { ...alignedRefX }, to: { ...V }, kind: 'alignment' });
  }
  if (alignedRefY) {
    guides.lines.push({ from: { ...alignedRefY }, to: { ...V }, kind: 'alignment' });
  }

  if (n >= 2) {
    const tentative = [...placedPoints, V];
    const symAxes = collectPolygonSymmetryAxes(tentative, zoom);
    for (let i = 0; i < symAxes.length; i++) {
      guides.lines.push(symAxes[i]);
    }
    const rightMarkers = collectInteriorRightAngles(tentative, new Set<number>([0, n - 1, n]), 1.2);
    for (let i = 0; i < rightMarkers.length; i++) {
      guides.rightAngles.push(rightMarkers[i]);
    }
  }

  return { point: V, guides };
}
