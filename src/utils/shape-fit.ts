/**
 * Draw-and-hold shape fitting: snaps a freehand pen stroke to a geometric
 * primitive (line, arrow, square/rectangle, circle/ellipse, triangle/polygon),
 * and supports live tip-dragging once a shape has snapped while held.
 * Pure functions, unit-tested. All coordinates in page units.
 */

import { Point, BoundingBox } from '../core/types';
import { distance, distanceToSegment, polygonArea, computePointsBoundingBox } from './geometry';

export type FittedShape =
  | { kind: 'line'; p0: Point; p1: Point }
  | { kind: 'arrow'; p0: Point; p1: Point }
  | { kind: 'rectangle'; box: BoundingBox }
  | { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number }
  | { kind: 'polygon'; points: Point[] };

export type HoldAdjustHandle =
  | { kind: 'line-end'; moving: 'p0' | 'p1'; anchor: Point }
  | { kind: 'arrow-end'; moving: 'p0' | 'p1'; anchor: Point }
  | { kind: 'rect-corner'; anchor: Point; wasSquare: boolean }
  | { kind: 'ellipse-rim'; cx: number; cy: number; baseRx: number; baseRy: number; baseDist: number; wasCircle: boolean }
  | { kind: 'polygon-vertex'; vertexIndex: number };

export interface HoldAdjustOptions {
  keepAspect?: boolean;
  snapAngle15?: boolean;
  gentleAxisSnap?: boolean;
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

/**
 * Determines which tip/corner/vertex of a freshly snapped shape corresponds to the
 * user's held pen tip so continuing to drag while held moves that tip seamlessly.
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
    return { kind: 'rect-corner', anchor: { ...opposite }, wasSquare };
  }
  if (shape.kind === 'ellipse') {
    const baseDist = Math.max(4, distance({ x: shape.cx, y: shape.cy }, tipPt));
    const wasCircle = Math.abs(shape.rx - shape.ry) <= Math.max(1.5, Math.max(shape.rx, shape.ry) * 0.02);
    return {
      kind: 'ellipse-rim',
      cx: shape.cx,
      cy: shape.cy,
      baseRx: shape.rx,
      baseRy: shape.ry,
      baseDist,
      wasCircle
    };
  }
  // Polygon (including triangles)
  let bestIdx = shape.points.length - 1;
  let bestDist = Infinity;
  for (let i = 0; i < shape.points.length; i++) {
    const d = distance(tipPt, shape.points[i]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return { kind: 'polygon-vertex', vertexIndex: bestIdx };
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
    return { x: shape.cx + shape.rx, y: shape.cy };
  }
  if (shape.kind === 'polygon' && handle.kind === 'polygon-vertex') {
    const pt = shape.points[handle.vertexIndex] ?? shape.points[shape.points.length - 1];
    return { ...pt };
  }
  return { x: 0, y: 0 };
}

/**
 * Updates a recognized shape in real time while the user keeps the pen down and drags
 * the last tip to a new position.
 */
export function adjustFittedShapeTip(
  shape: FittedShape,
  handle: HoldAdjustHandle,
  targetPt: Point,
  opts: HoldAdjustOptions = {}
): FittedShape {
  if ((shape.kind === 'line' && handle.kind === 'line-end') || (shape.kind === 'arrow' && handle.kind === 'arrow-end')) {
    let next = { ...targetPt };
    if (opts.snapAngle15) {
      next = snapEndpoint15Deg(handle.anchor, next);
    } else if (opts.gentleAxisSnap) {
      next = snapEndpointNearAxis(handle.anchor, next, 3.5);
    }
    const p0 = handle.moving === 'p0' ? next : { ...handle.anchor };
    const p1 = handle.moving === 'p1' ? next : { ...handle.anchor };
    return shape.kind === 'arrow'
      ? { kind: 'arrow', p0, p1 }
      : { kind: 'line', p0, p1 };
  }

  if (shape.kind === 'rectangle' && handle.kind === 'rect-corner') {
    let dx = targetPt.x - handle.anchor.x;
    let dy = targetPt.y - handle.anchor.y;
    if (opts.keepAspect) {
      const side = Math.max(4, Math.max(Math.abs(dx), Math.abs(dy)));
      dx = (dx >= 0 ? 1 : -1) * side;
      dy = (dy >= 0 ? 1 : -1) * side;
    }
    const x1 = handle.anchor.x;
    const y1 = handle.anchor.y;
    const x2 = handle.anchor.x + dx;
    const y2 = handle.anchor.y + dy;
    return {
      kind: 'rectangle',
      box: {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        width: Math.max(4, Math.abs(x2 - x1)),
        height: Math.max(4, Math.abs(y2 - y1))
      }
    };
  }

  if (shape.kind === 'ellipse' && handle.kind === 'ellipse-rim') {
    const dist = Math.max(4, distance({ x: handle.cx, y: handle.cy }, targetPt));
    if (handle.wasCircle || opts.keepAspect) {
      return { kind: 'ellipse', cx: handle.cx, cy: handle.cy, rx: dist, ry: dist };
    }
    const scale = dist / Math.max(4, handle.baseDist);
    return {
      kind: 'ellipse',
      cx: handle.cx,
      cy: handle.cy,
      rx: Math.max(4, handle.baseRx * scale),
      ry: Math.max(4, handle.baseRy * scale)
    };
  }

  if (shape.kind === 'polygon' && handle.kind === 'polygon-vertex') {
    const points = shape.points.map((p, idx) =>
      idx === handle.vertexIndex ? { x: targetPt.x, y: targetPt.y } : { ...p }
    );
    return { kind: 'polygon', points };
  }

  return shape;
}
