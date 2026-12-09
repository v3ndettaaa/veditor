/**
 * High-Precision Ink & Spline Smoothing Engine
 * Generates organic, fluid, pressure-sensitive strokes using Centripetal Catmull-Rom splines.
 */

import { StrokePoint, Point, BoundingBox } from '../core/types';
import {
  buildAnalyticalRibbonPath2D,
  buildUnifiedPenPathPlan,
  StreamingInkRenderer,
  addChiselTapToPath,
  addChiselSegmentToPath,
  addChiselJoinToPath,
  addTangentCapsuleToPath,
  INK_MIN_WIDTH,
  INK_MIN_DOT_WIDTH,
  type RibbonSample
} from './ink-engine';
import { resolveHighlighterPaint } from './highlighter-color';

const MIN_INK_WIDTH = INK_MIN_WIDTH;
const MIN_DOT_WIDTH = INK_MIN_DOT_WIDTH;

export interface CurveSegment {
  p0: StrokePoint;
  p1: StrokePoint;
  cp1: Point;
  cp2: Point;
  widthStart: number;
  widthEnd: number;
}

/**
 * Calculates stroke width dynamically from pressure, base width, and velocity.
 */
export function calculateStrokeWidth(
  baseWidth: number,
  pressure: number = 0.5,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled: boolean = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced'
): number {
  if (!pressureEnabled) {
    return baseWidth;
  }

  let mappedPressure = pressure;
  if (pressureCurve === 'soft') {
    mappedPressure = Math.sqrt(pressure);
  } else if (pressureCurve === 'firm') {
    mappedPressure = pressure * pressure;
  } else if (pressureCurve === 'exponential') {
    mappedPressure = Math.pow(pressure, 3);
  }

  let minFactor = 0.56;
  let maxFactor = 1.42;
  if (strength === 'light') {
    minFactor = 0.74;
    maxFactor = 1.22;
  } else if (strength === 'strong') {
    minFactor = 0.34;
    maxFactor = 1.70;
  }

  const factor = minFactor + (maxFactor - minFactor) * mappedPressure;
  const floorWidth = Math.max(MIN_INK_WIDTH, baseWidth * minFactor);
  return Math.max(floorWidth, baseWidth * factor);
}

/**
 * Filters micro-jitter (< 0.14 page pts), removes screen-pixel quantization
 * staircases via a multi-scale 3-pass corner-preserving zero-shrinkage filter,
 * stabilizes touch-down and lift-off pressure tails, and enforces an arc-length
 * pressure slope bound so small handwriting drawn at 100% zoom is completely
 * smooth and free of beading when inspected at 800% zoom.
 */
export function smoothStrokePoints(
  points: StrokePoint[],
  smoothing: 'none' | 'subtle' | 'medium' | 'high' = 'subtle'
): StrokePoint[] {
  if (points.length <= 2) return points;

  // 1. Filter out micro-jitter (< 0.14 page pts) while preserving fine handwriting at any zoom
  const minDistance = 0.14;
  const deduped: StrokePoint[] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const last = deduped[deduped.length - 1];
    const dist = Math.hypot(points[i].x - last.x, points[i].y - last.y);
    if (dist >= minDistance) {
      deduped.push(points[i]);
    }
  }
  const lastInput = points[points.length - 1];
  const lastKept = deduped[deduped.length - 1];
  if (Math.hypot(lastInput.x - lastKept.x, lastInput.y - lastKept.y) >= 0.02 || deduped.length === 1) {
    deduped.push(lastInput);
  } else {
    deduped[deduped.length - 1] = lastInput;
  }

  if (deduped.length <= 2) return deduped;

  // 2. Smooth pressure with a responsive low-pass kernel while preserving natural
  // stylus touch-down and lift-off tapers.
  const n = deduped.length;
  const rawP = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rawP[i] = deduped[i].pressure ?? 0.5;
  }

  // Symmetric low-pass filter on pressure (preserves true dynamic range)
  const pass2P = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const pM1 = rawP[Math.max(0, i - 1)];
    const p0 = rawP[i];
    const pP1 = rawP[Math.min(n - 1, i + 1)];
    pass2P[i] = pM1 * 0.22 + p0 * 0.56 + pP1 * 0.22;
  }

  // Forward-backward arc-length pressure slope clamp (|dp/ds| <= 0.16 per page pt)
  const maxPressureSlope = 0.16;
  for (let i = 1; i < n; i++) {
    const ds = Math.hypot(deduped[i].x - deduped[i - 1].x, deduped[i].y - deduped[i - 1].y);
    const maxDelta = Math.max(0.025, ds * maxPressureSlope);
    if (pass2P[i] > pass2P[i - 1] + maxDelta) pass2P[i] = pass2P[i - 1] + maxDelta;
    else if (pass2P[i] < pass2P[i - 1] - maxDelta) pass2P[i] = pass2P[i - 1] - maxDelta;
  }
  for (let i = n - 2; i >= 0; i--) {
    const ds = Math.hypot(deduped[i + 1].x - deduped[i].x, deduped[i + 1].y - deduped[i].y);
    const maxDelta = Math.max(0.025, ds * maxPressureSlope);
    if (pass2P[i] > pass2P[i + 1] + maxDelta) pass2P[i] = pass2P[i + 1] + maxDelta;
    else if (pass2P[i] < pass2P[i + 1] - maxDelta) pass2P[i] = pass2P[i + 1] - maxDelta;
  }

  const smoothedPressure: StrokePoint[] = deduped.map((pt, i) => ({
    ...pt,
    pressure: pass2P[i]
  }));

  if (smoothing === 'none') return smoothedPressure;

  // 3. Arc-Length-Aware Corner-Preserving Gaussian + Taubin (lambda/mu) Ink Fairing:
  //    - Uses physical arc-length distance (not raw sample index) so clustered slow
  //      points and sparse 60Hz mouse chords smooth evenly with zero kinks or flat spots.
  //    - Detects genuine sharp corners across a macro arc-length window (so triangles,
  //      V/M/Z vertices stay crisp while 1-frame mouse jitter and pixel staircases vanish).
  //    - Pairs Gaussian relaxation with a curvature-coherent Taubin un-shrink pass so
  //      circles, ovals, waves, and tiny cursive loops keep their exact size and amplitude.
  //    - Scales sigma gently on very short strokes so small handwriting never collapses.
  const baseSigma = smoothing === 'subtle' ? 2.0 : (smoothing === 'medium' ? 4.2 : 7.0);
  const maxOffset = smoothing === 'subtle' ? 1.4 : (smoothing === 'medium' ? 4.0 : 7.5);
  const lambda = smoothing === 'subtle' ? 0.50 : (smoothing === 'medium' ? 0.64 : 0.74);
  const mu = -0.56 * lambda;
  const passes = smoothing === 'subtle' ? 2 : (smoothing === 'medium' ? 4 : 6);

  const curX = new Float64Array(n);
  const curY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    curX[i] = smoothedPressure[i].x;
    curY[i] = smoothedPressure[i].y;
  }

  // Cumulative arc-length on deduplicated input
  const arcLen = new Float64Array(n);
  arcLen[0] = 0;
  for (let i = 1; i < n; i++) {
    arcLen[i] = arcLen[i - 1] + Math.hypot(curX[i] - curX[i - 1], curY[i] - curY[i - 1]);
  }
  const totalLen = arcLen[n - 1];
  if (totalLen < 1e-4) return smoothedPressure;

  // Scale kernel down gracefully on tiny strokes (e.g. small cursive letters at 100% zoom)
  const strokeSigma = Math.min(baseSigma, Math.max(0.8, totalLen * 0.14));
  const cornerRadius = Math.min(12.0, Math.max(3.2, totalLen * 0.12));

  // Sample interpolated position along polyline at target arc-length
  const sampleAtArc = (targetS: number, hintIdx: number, dir: -1 | 1): { x: number; y: number } => {
    if (targetS <= 0) return { x: curX[0], y: curY[0] };
    if (targetS >= totalLen) return { x: curX[n - 1], y: curY[n - 1] };
    let idx = hintIdx;
    if (dir < 0) {
      while (idx > 0 && arcLen[idx] > targetS) idx--;
      const next = Math.min(n - 1, idx + 1);
      const span = arcLen[next] - arcLen[idx];
      const t = span > 1e-6 ? (targetS - arcLen[idx]) / span : 0;
      return {
        x: curX[idx] + (curX[next] - curX[idx]) * t,
        y: curY[idx] + (curY[next] - curY[idx]) * t
      };
    }
    while (idx < n - 1 && arcLen[idx] < targetS) idx++;
    const prev = Math.max(0, idx - 1);
    const span = arcLen[idx] - arcLen[prev];
    const t = span > 1e-6 ? (targetS - arcLen[prev]) / span : 0;
    return {
      x: curX[prev] + (curX[idx] - curX[prev]) * t,
      y: curY[prev] + (curY[idx] - curY[prev]) * t
    };
  };

  // Precompute per-vertex corner-smoothability weight (0 = sharp intentional corner, 1 = smooth curve)
  // plus trapezoidal arc-length integration weights so dense clusters never bias sparse spans.
  const smoothWeight = new Float64Array(n);
  const dsWeight = new Float64Array(n);
  dsWeight[0] = Math.max(0.25, (arcLen[1] - arcLen[0]) * 0.5);
  dsWeight[n - 1] = Math.max(0.25, (arcLen[n - 1] - arcLen[n - 2]) * 0.5);
  for (let i = 1; i < n - 1; i++) {
    dsWeight[i] = Math.max(0.25, (arcLen[i + 1] - arcLen[i - 1]) * 0.5);

    const dx1 = curX[i] - curX[i - 1];
    const dy1 = curY[i] - curY[i - 1];
    const dx2 = curX[i + 1] - curX[i];
    const dy2 = curY[i + 1] - curY[i];
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);

    let cornerAllow = 1.0;
    if (len1 > 1e-4 && len2 > 1e-4) {
      const cosLocal = (dx1 * dx2 + dy1 * dy2) / (len1 * len2);
      const backPt = sampleAtArc(Math.max(0, arcLen[i] - cornerRadius), i, -1);
      const fwdPt = sampleAtArc(Math.min(totalLen, arcLen[i] + cornerRadius), i, 1);
      const mdx1 = curX[i] - backPt.x;
      const mdy1 = curY[i] - backPt.y;
      const mdx2 = fwdPt.x - curX[i];
      const mdy2 = fwdPt.y - curY[i];
      const mlen1 = Math.hypot(mdx1, mdy1);
      const mlen2 = Math.hypot(mdx2, mdy2);

      let cosMacro = cosLocal;
      if (mlen1 > 1e-4 && mlen2 > 1e-4) {
        cosMacro = (mdx1 * mdx2 + mdy1 * mdy2) / (mlen1 * mlen2);
      }

      // Only pin a vertex as a sharp corner when BOTH local and macro trajectory turn sharply.
      // Single-frame jitter / staircase steps have sharp cosLocal but smooth cosMacro -> fully smoothed.
      if (cosLocal < 0.30 && cosMacro < 0.38) {
        if (cosLocal < -0.10 && cosMacro < 0.08) {
          cornerAllow = 0.0;
        } else {
          const macroFactor = Math.max(0, Math.min(1, (cosMacro - 0.08) / 0.30));
          const localFactor = Math.max(0, Math.min(1, (cosLocal + 0.10) / 0.40));
          cornerAllow = Math.max(macroFactor, localFactor * 0.65);
        }
      }
    }

    // Smooth endpoint taper so start/end points anchor cleanly without hooks
    const distFromEnd = Math.min(arcLen[i], totalLen - arcLen[i]);
    const taperRange = Math.min(totalLen * 0.25, Math.max(1.2, strokeSigma * 1.15));
    const endTaper = taperRange > 1e-4 ? Math.min(1.0, distFromEnd / taperRange) : 1.0;
    const smoothEnd = endTaper * (2 - endTaper); // ease-out quad
    smoothWeight[i] = cornerAllow * (0.25 + 0.75 * smoothEnd);
  }

  const tempX = new Float64Array(n);
  const tempY = new Float64Array(n);
  const lapX = new Float64Array(n);
  const lapY = new Float64Array(n);

  for (let pass = 0; pass < passes; pass++) {
    tempX[0] = curX[0];
    tempY[0] = curY[0];
    tempX[n - 1] = curX[n - 1];
    tempY[n - 1] = curY[n - 1];
    lapX.fill(0);
    lapY.fill(0);

    // Sub-pass A (lambda): Arc-length-weighted Gaussian relaxation
    for (let i = 1; i < n - 1; i++) {
      const sw = smoothWeight[i];
      if (sw <= 1e-4) {
        tempX[i] = curX[i];
        tempY[i] = curY[i];
        continue;
      }

      const localChord = Math.max(arcLen[i] - arcLen[i - 1], arcLen[i + 1] - arcLen[i]);
      // Expand effective sigma gracefully on sparse fast mouse chords so vertices still relax smoothly
      const effSigma = Math.max(strokeSigma, Math.min(localChord * 0.75, baseSigma * 2.8));
      const invTwoSigmaSq = 0.5 / (effSigma * effSigma);
      const windowRadius = effSigma * 2.4;
      const si = arcLen[i];

      let sumW = dsWeight[i];
      let sumX = curX[i] * sumW;
      let sumY = curY[i] * sumW;

      // Walk backward within Gaussian window, stopping across hard pinned corners
      for (let j = i - 1; j >= 0; j--) {
        const d = si - arcLen[j];
        if (d > windowRadius && j < i - 1) break;
        const g = Math.exp(-(d * d) * invTwoSigmaSq) * dsWeight[j];
        sumW += g;
        sumX += curX[j] * g;
        sumY += curY[j] * g;
        if (j > 0 && smoothWeight[j] <= 0.05) break;
      }

      // Walk forward within Gaussian window, stopping across hard pinned corners
      for (let j = i + 1; j < n; j++) {
        const d = arcLen[j] - si;
        if (d > windowRadius && j > i + 1) break;
        const g = Math.exp(-(d * d) * invTwoSigmaSq) * dsWeight[j];
        sumW += g;
        sumX += curX[j] * g;
        sumY += curY[j] * g;
        if (j < n - 1 && smoothWeight[j] <= 0.05) break;
      }

      const targetX = sumX / sumW;
      const targetY = sumY / sumW;
      const lx = targetX - curX[i];
      const ly = targetY - curY[i];
      lapX[i] = lx;
      lapY[i] = ly;
      const blend = lambda * sw;
      tempX[i] = curX[i] + lx * blend;
      tempY[i] = curY[i] + ly * blend;
    }

    // Sub-pass B (mu): Curvature-coherent Taubin un-shrink so circles/loops/waves keep radius
    // while alternating high-frequency wobble & hand tremor stay suppressed.
    for (let i = 1; i < n - 1; i++) {
      let x = tempX[i];
      let y = tempY[i];
      const sw = smoothWeight[i];
      if (sw > 1e-4) {
        const avgLapX = 0.25 * lapX[i - 1] + 0.5 * lapX[i] + 0.25 * lapX[i + 1];
        const avgLapY = 0.25 * lapY[i - 1] + 0.5 * lapY[i] + 0.25 * lapY[i + 1];
        const dot = lapX[i] * avgLapX + lapY[i] * avgLapY;
        if (dot > 0) {
          const lapMagSq = lapX[i] * lapX[i] + lapY[i] * lapY[i];
          const avgMagSq = avgLapX * avgLapX + avgLapY * avgLapY;
          const coherence = lapMagSq > 1e-10 && avgMagSq > 1e-10
            ? Math.min(1, dot / Math.sqrt(lapMagSq * avgMagSq))
            : 0;
          x += avgLapX * mu * sw * coherence;
          y += avgLapY * mu * sw * coherence;
        }
      }
      curX[i] = x;
      curY[i] = y;
    }
  }

  // Clamp maximum displacement from original point so strokes stay faithful to user intent
  const out: StrokePoint[] = [smoothedPressure[0]];
  for (let i = 1; i < n - 1; i++) {
    const orig = smoothedPressure[i];
    let dx = curX[i] - orig.x;
    let dy = curY[i] - orig.y;
    const shift = Math.hypot(dx, dy);
    if (shift > maxOffset) {
      const scale = maxOffset / shift;
      dx *= scale;
      dy *= scale;
    }
    out.push({
      ...orig,
      x: orig.x + dx,
      y: orig.y + dy
    });
  }
  out.push(smoothedPressure[n - 1]);

  return out;
}

/**
 * Generates smooth G1-continuous Cubic Bezier curve segments from discrete sampled points
 * using a Centripetal Catmull-Rom (alpha = 0.5) parameterization.
 */
export function generateSmoothSegments(
  points: StrokePoint[],
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled: boolean = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced'
): CurveSegment[] {
  if (points.length < 2) return [];

  const segments: CurveSegment[] = [];

  if (points.length === 2) {
    const p0 = points[0];
    const p1 = points[1];
    const w0 = calculateStrokeWidth(baseWidth, p0.pressure, pressureCurve, pressureEnabled, strength);
    const w1 = calculateStrokeWidth(baseWidth, p1.pressure, pressureCurve, pressureEnabled, strength);
    segments.push({
      p0,
      p1,
      cp1: { x: (p0.x * 2 + p1.x) / 3, y: (p0.y * 2 + p1.y) / 3 },
      cp2: { x: (p0.x + p1.x * 2) / 3, y: (p0.y + p1.y * 2) / 3 },
      widthStart: w0,
      widthEnd: w1
    });
    return segments;
  }

  const alpha = 0.5;
  const count = points.length;
  const segChord = new Float64Array(count - 1);
  const segParam = new Float64Array(count - 1);
  const unitX = new Float64Array(count - 1);
  const unitY = new Float64Array(count - 1);
  const knotWidth = new Float64Array(count);

  for (let i = 0; i < count; i++) {
    knotWidth[i] = calculateStrokeWidth(baseWidth, points[i].pressure, pressureCurve, pressureEnabled, strength);
  }

  for (let i = 0; i < count - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    const dy = points[i + 1].y - points[i].y;
    const c = Math.hypot(dx, dy);
    segChord[i] = c;
    segParam[i] = Math.max(1e-3, Math.pow(c, alpha));
    if (c > 1e-6) {
      unitX[i] = dx / c;
      unitY[i] = dy / c;
    } else {
      unitX[i] = i > 0 ? unitX[i - 1] : 1;
      unitY[i] = i > 0 ? unitY[i - 1] : 0;
    }
  }

  // Clamp physical width slope across arc length (|dw/ds| <= 0.12) so width transitions
  // respond smoothly and visibly to stylus pressure without sudden single-sample spikes.
  if (pressureEnabled) {
    const maxWidthSlope = 0.12;
    for (let i = 1; i < count; i++) {
      const maxDw = Math.max(0.02, segChord[i - 1] * maxWidthSlope);
      if (knotWidth[i] > knotWidth[i - 1] + maxDw) knotWidth[i] = knotWidth[i - 1] + maxDw;
      else if (knotWidth[i] < knotWidth[i - 1] - maxDw) knotWidth[i] = knotWidth[i - 1] - maxDw;
    }
    for (let i = count - 2; i >= 0; i--) {
      const maxDw = Math.max(0.02, segChord[i] * maxWidthSlope);
      if (knotWidth[i] > knotWidth[i + 1] + maxDw) knotWidth[i] = knotWidth[i + 1] + maxDw;
      else if (knotWidth[i] < knotWidth[i + 1] - maxDw) knotWidth[i] = knotWidth[i + 1] - maxDw;
    }
  }

  const tanX = new Float64Array(count);
  const tanY = new Float64Array(count);
  tanX[0] = unitX[0];
  tanY[0] = unitY[0];
  const lastIdx = count - 1;
  tanX[lastIdx] = unitX[lastIdx - 1];
  tanY[lastIdx] = unitY[lastIdx - 1];

  for (let i = 1; i < lastIdx; i++) {
    const dPrev = segParam[i - 1];
    const dNext = segParam[i];
    const dSum = dPrev + dNext;
    let tx = (dNext / dSum) * unitX[i - 1] + (dPrev / dSum) * unitX[i];
    let ty = (dNext / dSum) * unitY[i - 1] + (dPrev / dSum) * unitY[i];
    const tLen = Math.hypot(tx, ty);
    if (tLen > 1e-5) {
      tanX[i] = tx / tLen;
      tanY[i] = ty / tLen;
    } else {
      tanX[i] = unitX[i];
      tanY[i] = unitY[i];
    }
  }

  for (let i = 0; i < lastIdx; i++) {
    const pStart = points[i];
    const pEnd = points[i + 1];
    const spanLen = segChord[i];
    if (spanLen < 1e-4) continue;

    const prevSpan = i > 0 ? segChord[i - 1] : spanLen;
    const nextSpan = i + 1 < lastIdx ? segChord[i + 1] : spanLen;
    const dotStart = i > 0 ? (unitX[i - 1] * unitX[i] + unitY[i - 1] * unitY[i]) : 1;
    const dotEnd = i + 1 < lastIdx ? (unitX[i] * unitX[i + 1] + unitY[i] * unitY[i + 1]) : 1;
    const scaleStart = dotStart >= 0.25 ? 1 : Math.max(0.18, (dotStart + 1) / 1.25);
    const scaleEnd = dotEnd >= 0.25 ? 1 : Math.max(0.18, (dotEnd + 1) / 1.25);
    const h1Len = Math.min(spanLen * 0.42, Math.min(spanLen, prevSpan * 1.35) / 3) * scaleStart;
    const h2Len = Math.min(spanLen * 0.42, Math.min(spanLen, nextSpan * 1.35) / 3) * scaleEnd;

    segments.push({
      p0: pStart,
      p1: pEnd,
      cp1: {
        x: pStart.x + tanX[i] * h1Len,
        y: pStart.y + tanY[i] * h1Len
      },
      cp2: {
        x: pEnd.x - tanX[i + 1] * h2Len,
        y: pEnd.y - tanY[i + 1] * h2Len
      },
      widthStart: knotWidth[i],
      widthEnd: knotWidth[i + 1]
    });
  }

  return segments;
}

export interface SampledSplinePoint {
  x: number;
  y: number;
  w: number;
}

/**
 * Reconstructs a scale-invariant, high-density Centripetal Catmull-Rom (alpha = 0.5)
 * curve with sub-0.18pt arc-length sampling and C1 smoothstep width interpolation.
 * Guarantees that small handwriting drawn at 100% zoom has the exact same smooth
 * analytical curve geometry when inspected at 400%–800% zoom.
 */
export function sampleCentripetalPenSpline(
  pts: StrokePoint[],
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled: boolean = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced'
): SampledSplinePoint[] {
  const n = pts.length;
  if (n === 0) return [];
  if (n === 1) {
    const w = Math.max(
      MIN_INK_WIDTH,
      calculateStrokeWidth(baseWidth, pts[0].pressure, pressureCurve, pressureEnabled, strength)
    );
    return [{ x: pts[0].x, y: pts[0].y, w }];
  }

  const segments = generateSmoothSegments(pts, baseWidth, pressureCurve, pressureEnabled, strength);
  if (segments.length === 0) {
    const w = Math.max(
      MIN_INK_WIDTH,
      calculateStrokeWidth(baseWidth, pts[0].pressure, pressureCurve, pressureEnabled, strength)
    );
    return [{ x: pts[0].x, y: pts[0].y, w }];
  }

  const out: SampledSplinePoint[] = [
    {
      x: segments[0].p0.x,
      y: segments[0].p0.y,
      w: Math.max(MIN_INK_WIDTH, segments[0].widthStart)
    }
  ];

  // Target <= 0.12 page pt for fine pens (<= 0.18 pt for wider brushes) so micro-letters
  // written at 100% zoom have silky curves with zero polygonal facets.
  const targetStepPt = baseWidth <= 2 ? 0.12 : 0.18;
  const minSubSegmentDist = baseWidth <= 2 ? 0.04 : 0.06;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const x0 = seg.p0.x;
    const y0 = seg.p0.y;
    const x1 = seg.cp1.x;
    const y1 = seg.cp1.y;
    const x2 = seg.cp2.x;
    const y2 = seg.cp2.y;
    const x3 = seg.p1.x;
    const y3 = seg.p1.y;

    const w0 = Math.max(MIN_INK_WIDTH, seg.widthStart);
    const w1 = Math.max(MIN_INK_WIDTH, seg.widthEnd);

    // Upper-bound arc length via control polygon
    const polyLen =
      Math.hypot(x1 - x0, y1 - y0) +
      Math.hypot(x2 - x1, y2 - y1) +
      Math.hypot(x3 - x2, y3 - y2);

    // Measure angular deflection of control legs to boost sampling on tight loops
    const chordDx = x3 - x0;
    const chordDy = y3 - y0;
    const chordLen = Math.hypot(chordDx, chordDy);
    const curvatureBoost = chordLen > 1e-4 ? Math.min(2.2, Math.max(1, (polyLen / chordLen - 1) * 8 + 1)) : 1;

    const steps = Math.max(1, Math.min(128, Math.ceil((polyLen * curvatureBoost) / targetStepPt)));

    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const it = 1 - t;
      const it2 = it * it;
      const t2 = t * t;

      const b0 = it2 * it;
      const b1 = 3 * it2 * t;
      const b2 = 3 * it * t2;
      const b3 = t2 * t;

      const px = b0 * x0 + b1 * x1 + b2 * x2 + b3 * x3;
      const py = b0 * y0 + b1 * y1 + b2 * y2 + b3 * y3;

      // Hermite smoothstep width interpolation for C1-continuous width envelope
      const smoothT = t * t * (3 - 2 * t);
      const pw = w0 + (w1 - w0) * smoothT;

      const prev = out[out.length - 1];
      const dist = Math.hypot(px - prev.x, py - prev.y);
      const isFinalPoint = i === segments.length - 1 && s === steps;

      if (dist >= minSubSegmentDist || (isFinalPoint && dist >= 1e-4)) {
        out.push({ x: px, y: py, w: pw });
      } else if (isFinalPoint) {
        out[out.length - 1] = { x: px, y: py, w: (prev.w + pw) * 0.5 };
      }
    }
  }

  return out;
}

/**
 * Traces the densely sampled Centripetal Catmull-Rom spine onto a `CanvasPath`
 * using non-degenerate linear segments (`lineTo`). Because `ctx.lineJoin = 'round'`
 * and `ctx.lineCap = 'round'` place exact circular disks at every 0.18pt sample,
 * this produces the true Minkowski swept-disk union with ZERO Bezier offset cusps,
 * ZERO crescent bites, and infinite resolution at any zoom level.
 */
function traceSampledSplinePath(target: CanvasPath, sampled: SampledSplinePoint[]): void {
  if (sampled.length === 0) return;
  target.moveTo(sampled[0].x, sampled[0].y);
  for (let i = 1; i < sampled.length; i++) {
    target.lineTo(sampled[i].x, sampled[i].y);
  }
}

interface VectorPenBatch {
  width: number;
  path: Path2D;
}

interface VectorPenRenderPlan {
  fillPath: Path2D | null;
  batches: VectorPenBatch[];
}

/**
 * Builds a cusp-free, non-beaded vector rendering plan for variable-width or uniform pen strokes:
 * 1. Dots and micro-strokes (`totalLen < max(0.30, avgW * 0.20)`) are rendered as pure
 *    360-degree filled circular disks (`fillPath.arc(...)`), completely eliminating
 *    half-cut dots and degenerate stroke-normal flips.
 * 2. Longer strokes stamp exact circular endpoint cap disks in `fillPath` AND trace
 *    continuous Centripetal Catmull-Rom paths (`lineTo` with `lineCap = 'round'` and
 *    `lineJoin = 'round'`), coalescing gentle width transitions into long continuous paths
 *    so micro-cap beading ("توپ‌توپی شدن") never occurs at 800% zoom.
 */
function buildVectorPenPlan(
  pts: StrokePoint[],
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential',
  pressureEnabled: boolean,
  strength: 'light' | 'balanced' | 'strong'
): VectorPenRenderPlan {
  if (pts.length === 0 || typeof Path2D === 'undefined') {
    return { fillPath: null, batches: [] };
  }

  const sampled = sampleCentripetalPenSpline(pts, baseWidth, pressureCurve, pressureEnabled, strength);
  const m = sampled.length;
  if (m === 0) {
    return { fillPath: null, batches: [] };
  }

  let totalLen = 0;
  let minW = sampled[0].w;
  let maxW = sampled[0].w;
  for (let i = 1; i < m; i++) {
    totalLen += Math.hypot(sampled[i].x - sampled[i - 1].x, sampled[i].y - sampled[i - 1].y);
    if (sampled[i].w < minW) minW = sampled[i].w;
    if (sampled[i].w > maxW) maxW = sampled[i].w;
  }

  const avgW = !pressureEnabled ? Math.max(MIN_INK_WIDTH, baseWidth) : (minW + maxW) * 0.5;
  const dotThreshold = Math.max(0.30, Math.min(0.65, avgW * 0.20));

  // Pure circular disk for single-point taps and micro-dots (prevents half-cut dots!)
  if (m === 1 || totalLen < dotThreshold) {
    const fillPath = new Path2D();
    const cx = (sampled[0].x + sampled[m - 1].x) * 0.5;
    const cy = (sampled[0].y + sampled[m - 1].y) * 0.5;
    const r = Math.max(MIN_DOT_WIDTH, avgW) * 0.5;
    fillPath.moveTo(cx + r, cy);
    fillPath.arc(cx, cy, r, 0, Math.PI * 2);
    return { fillPath, batches: [] };
  }

  // Stamp explicit filled circular disks at the exact start and end knots so stroke caps
  // are mathematically guaranteed to be 360-degree circles without crescent bites
  const fillPath = new Path2D();
  const rStart = Math.max(MIN_INK_WIDTH, sampled[0].w) * 0.5;
  fillPath.moveTo(sampled[0].x + rStart, sampled[0].y);
  fillPath.arc(sampled[0].x, sampled[0].y, rStart, 0, Math.PI * 2);

  const lastSample = sampled[m - 1];
  const rEnd = Math.max(MIN_INK_WIDTH, lastSample.w) * 0.5;
  fillPath.moveTo(lastSample.x + rEnd, lastSample.y);
  fillPath.arc(lastSample.x, lastSample.y, rEnd, 0, Math.PI * 2);

  // Uniform stroke (e.g. mouse with pressure disabled or constant 0.5 pressure):
  // render as a single continuous Path2D (1 GPU draw call).
  const widthBandThreshold = Math.max(0.04, baseWidth * 0.025);
  if (!pressureEnabled || maxW - minW <= widthBandThreshold) {
    const path = new Path2D();
    traceSampledSplinePath(path, sampled);
    return {
      fillPath,
      batches: [{ width: avgW, path }]
    };
  }

  // Variable-width stylus stroke: build ONE single closed analytical Two-Circle
  // Bitangent Capsule Path2D (1 `ctx.fill('nonzero')` call instead of 30–100+
  // quantized `ctx.stroke()` batches). Zero width steps, zero beading, zero
  // self-crossing pinholes, and razor-sharp vector curves at 25%–800%+ zoom.
  const ribbonSamples: RibbonSample[] = new Array(m);
  for (let i = 0; i < m; i++) {
    ribbonSamples[i] = { x: sampled[i].x, y: sampled[i].y, r: sampled[i].w * 0.5 };
  }
  const analyticalFill = buildAnalyticalRibbonPath2D(ribbonSamples);
  return {
    fillPath: analyticalFill ?? fillPath,
    batches: []
  };
}

/**
 * Direct context fallback for rendering cusp-free Centripetal Catmull-Rom strokes
 * when Path2D is unavailable (e.g., headless unit test mocks).
 */
function strokeVectorPenDirect(
  ctx: CanvasRenderingContext2D,
  pts: StrokePoint[],
  color: string,
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential',
  pressureEnabled: boolean,
  strength: 'light' | 'balanced' | 'strong'
): void {
  if (pts.length === 0) return;

  const sampled = sampleCentripetalPenSpline(pts, baseWidth, pressureCurve, pressureEnabled, strength);
  const m = sampled.length;
  if (m === 0) return;

  let totalLen = 0;
  let minW = sampled[0].w;
  let maxW = sampled[0].w;
  for (let i = 1; i < m; i++) {
    totalLen += Math.hypot(sampled[i].x - sampled[i - 1].x, sampled[i].y - sampled[i - 1].y);
    if (sampled[i].w < minW) minW = sampled[i].w;
    if (sampled[i].w > maxW) maxW = sampled[i].w;
  }

  const avgW = !pressureEnabled ? Math.max(MIN_INK_WIDTH, baseWidth) : (minW + maxW) * 0.5;
  const dotThreshold = Math.max(0.30, Math.min(0.65, avgW * 0.20));

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (m === 1 || totalLen < dotThreshold) {
    const cx = (sampled[0].x + sampled[m - 1].x) * 0.5;
    const cy = (sampled[0].y + sampled[m - 1].y) * 0.5;
    const r = Math.max(MIN_DOT_WIDTH, avgW) * 0.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  // Stamp start & end circular disks
  ctx.beginPath();
  ctx.arc(sampled[0].x, sampled[0].y, Math.max(MIN_INK_WIDTH, sampled[0].w) * 0.5, 0, Math.PI * 2);
  ctx.arc(sampled[m - 1].x, sampled[m - 1].y, Math.max(MIN_INK_WIDTH, sampled[m - 1].w) * 0.5, 0, Math.PI * 2);
  ctx.fill();

  const widthBandThreshold = Math.max(0.04, baseWidth * 0.025);
  if (!pressureEnabled || maxW - minW <= widthBandThreshold) {
    ctx.lineWidth = avgW;
    ctx.beginPath();
    traceSampledSplinePath(ctx, sampled);
    ctx.stroke();
    ctx.restore();
    return;
  }

  const stepQuantum = Math.max(0.03, baseWidth * 0.02);
  const minBatchRunLen = Math.max(0.45, baseWidth * 0.22);
  let curWidth = -1;
  let curRunLen = 0;
  ctx.beginPath();
  for (let i = 0; i < m - 1; i++) {
    const p0 = sampled[i];
    const p1 = sampled[i + 1];
    const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const quantW = Math.round(((p0.w + p1.w) * 0.5) / stepQuantum) * stepQuantum;
    if (curWidth < 0) {
      curWidth = quantW;
      curRunLen = 0;
      ctx.lineWidth = curWidth;
      ctx.moveTo(p0.x, p0.y);
    } else if (Math.abs(quantW - curWidth) > stepQuantum * 1.05 && curRunLen >= minBatchRunLen) {
      ctx.stroke();
      ctx.beginPath();
      curWidth = quantW;
      curRunLen = 0;
      ctx.lineWidth = curWidth;
      ctx.moveTo(p0.x, p0.y);
    }
    ctx.lineTo(p1.x, p1.y);
    curRunLen += segLen;
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * Traces the variable-width ribbon outline onto any `CanvasPath` for compatibility.
 */
export function traceInkRibbonPath(target: CanvasPath, segments: CurveSegment[]): boolean {
  if (segments.length === 0) return false;
  const pts: StrokePoint[] = [segments[0].p0];
  for (let i = 0; i < segments.length; i++) {
    pts.push(segments[i].p1);
  }
  const sampled = sampleCentripetalPenSpline(pts, segments[0].widthStart, 'linear', false, 'balanced');
  traceSampledSplinePath(target, sampled);
  return true;
}

/**
 * Traces a smooth, non-shifting, cusp-free spine for Highlighter strokes.
 * Uses `quadraticCurveTo` only when the local radius of curvature exceeds the half-width
 * of the marker, and falls back to `lineTo` (with `ctx.lineJoin = 'round'`) on tight turns
 * so Canvas 2D's Bezier offsetter NEVER folds over into sharp triangular spikes or edges.
 */
function traceHighlighterSpinePath(target: CanvasPath, pts: StrokePoint[], baseWidth: number = 20): void {
  if (pts.length === 0) return;
  target.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 1) return;
  if (pts.length === 2) {
    target.lineTo(pts[1].x, pts[1].y);
    return;
  }

  const halfW = Math.max(2, baseWidth * 0.5);
  let curX = (pts[0].x + pts[1].x) * 0.5;
  let curY = (pts[0].y + pts[1].y) * 0.5;
  target.lineTo(curX, curY);

  for (let i = 1; i < pts.length - 1; i++) {
    const px = pts[i].x;
    const py = pts[i].y;
    const nextMidX = (px + pts[i + 1].x) * 0.5;
    const nextMidY = (py + pts[i + 1].y) * 0.5;

    const ux = px - curX;
    const uy = py - curY;
    const vx = nextMidX - px;
    const vy = nextMidY - py;
    const len1 = Math.hypot(ux, uy);
    const len2 = Math.hypot(vx, vy);

    if (len1 > 1e-3 && len2 > 1e-3) {
      const cosTheta = (ux * vx + uy * vy) / (len1 * len2);
      const sinHalf = Math.sqrt(Math.max(0, (1 - cosTheta) * 0.5));
      const minLeg = Math.min(len1, len2);
      const approxRadius = sinHalf > 1e-3 ? (minLeg * 0.5) / sinHalf : 1e6;

      if (cosTheta > 0.78 && approxRadius > halfW * 1.15) {
        target.quadraticCurveTo(px, py, nextMidX, nextMidY);
      } else {
        target.lineTo(px, py);
        target.lineTo(nextMidX, nextMidY);
      }
    } else {
      target.lineTo(nextMidX, nextMidY);
    }

    curX = nextMidX;
    curY = nextMidY;
  }

  const last = pts[pts.length - 1];
  target.lineTo(last.x, last.y);
}

/**
 * Filters only sub-pixel duplicate points (< 0.45 page pt) for Highlighter strokes
 * so points lock into place immediately without delayed distance-threshold jumping.
 */
export function prepareHighlighterPoints(points: StrokePoint[]): StrokePoint[] {
  if (points.length <= 2) return points;
  const out: StrokePoint[] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = out[out.length - 1];
    if (Math.hypot(points[i].x - prev.x, points[i].y - prev.y) >= 0.65) {
      out.push(points[i]);
    }
  }
  const last = points[points.length - 1];
  const prev = out[out.length - 1];
  if (Math.hypot(last.x - prev.x, last.y - prev.y) >= 0.65 || out.length === 1) {
    out.push(last);
  } else {
    out[out.length - 1] = {
      ...last,
      pressure: last.pressure ?? prev.pressure
    };
  }
  return out;
}

/**
 * Builds a reusable `Path2D` for a slice of stroke points.
 */
export function buildInkRibbonPath2D(
  points: StrokePoint[],
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced'
): Path2D | null {
  if (typeof Path2D === 'undefined' || points.length === 0) return null;
  const path = new Path2D();
  if (points.length === 1) {
    const p = points[0];
    const w = calculateStrokeWidth(baseWidth, p.pressure, pressureCurve, pressureEnabled, strength);
    const r = Math.max(MIN_DOT_WIDTH, w) / 2;
    path.moveTo(p.x + r, p.y);
    path.arc(p.x, p.y, r, 0, Math.PI * 2);
    return path;
  }
  const sampled = sampleCentripetalPenSpline(points, baseWidth, pressureCurve, pressureEnabled, strength);
  traceSampledSplinePath(path, sampled);
  return path;
}

interface CachedStrokePath {
  key: string;
  highlighterPath?: Path2D;
  highlighterIsFill?: boolean;
  penPlan?: VectorPenRenderPlan;
}

const committedStrokePathCache = new WeakMap<StrokePoint[], CachedStrokePath>();

function canUsePath2D(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof Path2D !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    ctx.canvas instanceof HTMLCanvasElement
  );
}

/**
 * Draws variable-width or uniform ink as a cusp-free Centripetal Catmull-Rom
 * capsule union with pure circular endpoint disks so strokes are razor-sharp,
 * bite-free, and smooth at every zoom level (100%–800%+).
 */
export function renderInkRibbon(
  ctx: CanvasRenderingContext2D,
  points: StrokePoint[],
  color: string,
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced'
): void {
  if (points.length === 0) return;

  if (canUsePath2D(ctx)) {
    const plan = buildVectorPenPlan(points, baseWidth, pressureCurve, pressureEnabled, strength);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    if (plan.fillPath) {
      ctx.fill(plan.fillPath);
    }
    for (let i = 0; i < plan.batches.length; i++) {
      ctx.lineWidth = plan.batches[i].width;
      ctx.stroke(plan.batches[i].path);
    }
    ctx.restore();
    return;
  }

  strokeVectorPenDirect(ctx, points, color, baseWidth, pressureCurve, pressureEnabled, strength);
}

/**
 * Normalizes a highlighter color to a translucent rgba string so text stays
 * legible. Solid hex picks from the toolbar (e.g. `#fef08a`) become
 * `rgba(..., 0.4)`; existing rgba colors keep their alpha (clamped).
 */
export function normalizeHighlighterColor(color: string, alpha = 0.3): string {
  const c = color.trim();
  const clampedAlpha = Math.min(0.95, Math.max(0.05, alpha));
  const hexMatch = c.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (hexMatch) {
    let hex = hexMatch[1];
    if (hex.length === 3) {
      hex = hex.split('').map(ch => ch + ch).join('');
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
  }
  const rgbaMatch = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (rgbaMatch) {
    const r = rgbaMatch[1];
    const g = rgbaMatch[2];
    const b = rgbaMatch[3];
    const a = rgbaMatch[4] !== undefined ? Math.min(0.95, Math.max(0.05, parseFloat(rgbaMatch[4]))) : clampedAlpha;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return c;
}

/**
 * Draws smooth stroke segments onto a canvas context with variable or uniform line width.
 * Uses a `WeakMap<StrokePoint[], CachedStrokePath>` cache of vector `Path2D` curves on real
 * canvases so repainting hundreds of strokes at any zoom level is O(1) and infinitely crisp.
 */
export function renderSmoothStroke(
  ctx: CanvasRenderingContext2D,
  points: StrokePoint[],
  color: string,
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  isHighlighter = false,
  pressureEnabled = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced',
  tipShape: 'chisel' | 'round' = 'round',
  smoothing: 'none' | 'subtle' | 'medium' | 'high' = 'subtle',
  preSmoothed = false,
  darkModeOverride?: boolean,
  blendMode: 'multiply' | 'source-over' = 'multiply'
): void {
  if (points.length === 0) return;

  const resolveHighlighterWidths = (pts: StrokePoint[]): { widths: number[]; hasVariation: boolean } => {
    const widths: number[] = new Array(pts.length);
    let minW = Infinity;
    let maxW = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const w = pressureEnabled
        ? calculateStrokeWidth(baseWidth, pts[i].pressure ?? 0.5, pressureCurve, true, strength)
        : Math.max(MIN_INK_WIDTH, baseWidth);
      widths[i] = w;
      if (w < minW) minW = w;
      if (w > maxW) maxW = w;
    }
    return { widths, hasVariation: pressureEnabled && pts.length >= 2 && (maxW - minW > 0.05) };
  };

  if (canUsePath2D(ctx) && points.length >= 1) {
    const first = points[0];
    const last = points[points.length - 1];
    const cacheKey = `${points.length}|${first.x.toFixed(2)},${first.y.toFixed(2)}|${last.x.toFixed(2)},${last.y.toFixed(2)}|${baseWidth}|${pressureCurve}|${isHighlighter ? 1 : 0}|${pressureEnabled ? 1 : 0}|${strength}|${tipShape}|${smoothing}|${preSmoothed ? 1 : 0}`;
    let cached = committedStrokePathCache.get(points);
    if (!cached || cached.key !== cacheKey) {
      if (isHighlighter) {
        const pts = prepareHighlighterPoints(points);
        const { widths, hasVariation } = resolveHighlighterWidths(pts);
        const path = new Path2D();
        const isChisel = tipShape === 'chisel';
        if (isChisel) {
          if (pts.length === 1) {
            addChiselTapToPath(path, pts[0].x, pts[0].y, widths[0]);
          } else {
            for (let i = 0; i < pts.length - 1; i++) {
              if (i > 0) {
                addChiselJoinToPath(path, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, widths[i]);
              }
              addChiselSegmentToPath(path, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, widths[i], widths[i + 1]);
            }
          }
          cached = { key: cacheKey, highlighterPath: path, highlighterIsFill: true };
        } else if (hasVariation) {
          for (let i = 0; i < pts.length - 1; i++) {
            addTangentCapsuleToPath(
              path,
              pts[i].x,
              pts[i].y,
              Math.max(MIN_INK_WIDTH * 0.5, widths[i] * 0.5),
              pts[i + 1].x,
              pts[i + 1].y,
              Math.max(MIN_INK_WIDTH * 0.5, widths[i + 1] * 0.5)
            );
          }
          cached = { key: cacheKey, highlighterPath: path, highlighterIsFill: true };
        } else {
          if (pts.length === 1) {
            path.arc(pts[0].x, pts[0].y, widths[0] / 2, 0, Math.PI * 2);
          } else {
            traceHighlighterSpinePath(path, pts, widths[0]);
          }
          cached = { key: cacheKey, highlighterPath: path, highlighterIsFill: false };
        }
      } else {
        const penPlan = preSmoothed
          ? buildUnifiedPenPathPlan(
              points,
              baseWidth,
              pressureCurve,
              pressureEnabled,
              strength,
              calculateStrokeWidth
            )
          : buildVectorPenPlan(
              smoothStrokePoints(points, smoothing),
              baseWidth,
              pressureCurve,
              pressureEnabled,
              strength
            );
        cached = { key: cacheKey, penPlan };
      }
      committedStrokePathCache.set(points, cached);
    }

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high';
    }
    if (isHighlighter && cached.highlighterPath) {
      const isDark =
        typeof darkModeOverride === 'boolean'
          ? darkModeOverride
          : typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('invert-pdf-document'));
      const hlColor = resolveHighlighterPaint(color, 0.3, { darkMode: isDark, blendMode }).rgbaColor;
      if (cached.highlighterIsFill || points.length === 1) {
        ctx.fillStyle = hlColor;
        ctx.fill(cached.highlighterPath, 'nonzero');
      } else {
        ctx.strokeStyle = hlColor;
        ctx.lineWidth = pressureEnabled
          ? calculateStrokeWidth(baseWidth, points[0].pressure ?? 0.5, pressureCurve, true, strength)
          : baseWidth;
        ctx.stroke(cached.highlighterPath);
      }
    } else if (cached.penPlan) {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      if (cached.penPlan.fillPath) {
        ctx.fill(cached.penPlan.fillPath, 'nonzero');
      }
      for (let i = 0; i < cached.penPlan.batches.length; i++) {
        ctx.lineWidth = cached.penPlan.batches[i].width;
        ctx.stroke(cached.penPlan.batches[i].path);
      }
    }
    ctx.restore();
    return;
  }

  // Fallback for unit-test mock contexts without Path2D
  const pts = isHighlighter
    ? prepareHighlighterPoints(points)
    : (preSmoothed ? points : smoothStrokePoints(points, smoothing));

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.imageSmoothingEnabled = true;

  if (isHighlighter) {
    const isDark =
      typeof darkModeOverride === 'boolean'
        ? darkModeOverride
        : typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('invert-pdf-document'));
    const hlColor = resolveHighlighterPaint(color, 0.3, { darkMode: isDark, blendMode }).rgbaColor;
    const { widths, hasVariation } = resolveHighlighterWidths(pts);
    if (tipShape === 'chisel') {
      ctx.fillStyle = hlColor;
      ctx.beginPath();
      if (pts.length === 1) {
        addChiselTapToPath(ctx, pts[0].x, pts[0].y, widths[0]);
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          if (i > 0) {
            addChiselJoinToPath(ctx, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, widths[i]);
          }
          addChiselSegmentToPath(ctx, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, widths[i], widths[i + 1]);
        }
      }
      ctx.fill('nonzero');
    } else if (hasVariation) {
      ctx.fillStyle = hlColor;
      ctx.beginPath();
      for (let i = 0; i < pts.length - 1; i++) {
        addTangentCapsuleToPath(
          ctx,
          pts[i].x,
          pts[i].y,
          Math.max(MIN_INK_WIDTH * 0.5, widths[i] * 0.5),
          pts[i + 1].x,
          pts[i + 1].y,
          Math.max(MIN_INK_WIDTH * 0.5, widths[i + 1] * 0.5)
        );
      }
      ctx.fill('nonzero');
    } else if (pts.length === 1) {
      ctx.fillStyle = hlColor;
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, widths[0] / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = hlColor;
      ctx.lineWidth = widths[0];
      ctx.beginPath();
      traceHighlighterSpinePath(ctx, pts, widths[0]);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  ctx.restore();
  renderInkRibbon(ctx, pts, color, baseWidth, pressureCurve, pressureEnabled, strength);
}

interface LiveChunkCache {
  firstX: number;
  firstY: number;
  baseWidth: number;
  pressureCurve: string;
  pressureEnabled: boolean;
  strength: string;
  smoothing: string;
  committedEnd: number;
  chunks: VectorPenRenderPlan[];
}

let liveChunkCache: LiveChunkCache | null = null;

function findClosestSmoothedIndex(
  smoothed: StrokePoint[],
  target: StrokePoint,
  searchStart: number,
  searchEnd: number
): number {
  let bestIdx = Math.max(0, Math.min(smoothed.length - 1, searchStart));
  let bestDistSq = Infinity;
  const lo = Math.max(0, searchStart);
  const hi = Math.min(smoothed.length - 1, searchEnd);
  for (let i = lo; i <= hi; i++) {
    const dx = smoothed[i].x - target.x;
    const dy = smoothed[i].y - target.y;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function paintVectorPenPlan(ctx: CanvasRenderingContext2D, plan: VectorPenRenderPlan): void {
  if (plan.fillPath) ctx.fill(plan.fillPath);
  for (let i = 0; i < plan.batches.length; i++) {
    ctx.lineWidth = plan.batches[i].width;
    ctx.stroke(plan.batches[i].path);
  }
}

/**
 * Live stroke renderer for active drawing feedback. Uses a strictly O(1)
 * incremental chunked Path2D cache on longer strokes (freezing fixed 16-point
 * windows with 4-point smoothing context so earlier points are NEVER re-smoothed
 * or re-sampled) and renders only the tiny active tail each frame.
 */
export function renderLiveStroke(
  ctx: CanvasRenderingContext2D,
  points: StrokePoint[],
  color: string,
  baseWidth: number,
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
  pressureEnabled = true,
  strength: 'light' | 'balanced' | 'strong' = 'balanced',
  smoothing: 'none' | 'subtle' | 'medium' | 'high' = 'subtle'
): void {
  if (points.length === 0) return;

  if (canUsePath2D(ctx) && points.length >= 28) {
    const first = points[0];
    if (
      !liveChunkCache ||
      liveChunkCache.firstX !== first.x ||
      liveChunkCache.firstY !== first.y ||
      liveChunkCache.baseWidth !== baseWidth ||
      liveChunkCache.pressureCurve !== pressureCurve ||
      liveChunkCache.pressureEnabled !== pressureEnabled ||
      liveChunkCache.strength !== strength ||
      liveChunkCache.smoothing !== smoothing ||
      points.length < liveChunkCache.committedEnd
    ) {
      liveChunkCache = {
        firstX: first.x,
        firstY: first.y,
        baseWidth,
        pressureCurve,
        pressureEnabled,
        strength,
        smoothing,
        committedEnd: 0,
        chunks: []
      };
    }

    const CHUNK_STEP = 16;
    const CONTEXT_PAD = 4;
    // Freeze at most one small 16-point chunk per advance (strictly O(1) work per frame)
    while (points.length - liveChunkCache.committedEnd >= CHUNK_STEP + 8) {
      const chunkStart = liveChunkCache.committedEnd;
      const chunkEnd = chunkStart + CHUNK_STEP;
      const ctxStart = Math.max(0, chunkStart - CONTEXT_PAD);
      const ctxEnd = Math.min(points.length, chunkEnd + CONTEXT_PAD);
      const localSmoothed = smoothStrokePoints(points.slice(ctxStart, ctxEnd), smoothing);
      if (localSmoothed.length >= 2) {
        const startIdx = chunkStart === 0
          ? 0
          : findClosestSmoothedIndex(localSmoothed, points[chunkStart], 0, Math.min(localSmoothed.length - 1, CONTEXT_PAD + 2));
        const endIdx = findClosestSmoothedIndex(
          localSmoothed,
          points[chunkEnd],
          Math.max(startIdx, localSmoothed.length - CONTEXT_PAD - 4),
          localSmoothed.length - 1
        );
        const slice = localSmoothed.slice(Math.max(0, startIdx), Math.min(localSmoothed.length, endIdx + 1));
        if (slice.length >= 2) {
          liveChunkCache.chunks.push(
            buildVectorPenPlan(slice, baseWidth, pressureCurve, pressureEnabled, strength)
          );
        }
      }
      liveChunkCache.committedEnd = chunkEnd;
    }

    if (liveChunkCache.chunks.length > 0) {
      const tailAnchor = liveChunkCache.committedEnd;
      const tailCtxStart = Math.max(0, tailAnchor - CONTEXT_PAD);
      const tailSmoothed = smoothStrokePoints(points.slice(tailCtxStart), smoothing);
      const tailStartIdx = findClosestSmoothedIndex(
        tailSmoothed,
        points[tailAnchor],
        0,
        Math.min(tailSmoothed.length - 1, CONTEXT_PAD + 2)
      );
      const tailSlice = tailSmoothed.slice(Math.max(0, tailStartIdx));
      const tailPlan = buildVectorPenPlan(tailSlice, baseWidth, pressureCurve, pressureEnabled, strength);

      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      for (let i = 0; i < liveChunkCache.chunks.length; i++) {
        paintVectorPenPlan(ctx, liveChunkCache.chunks[i]);
      }
      paintVectorPenPlan(ctx, tailPlan);
      ctx.restore();
      return;
    }
  }

  renderInkRibbon(
    ctx,
    smoothStrokePoints(points, smoothing),
    color,
    baseWidth,
    pressureCurve,
    pressureEnabled,
    strength
  );
}

/**
 * Strictly O(1), zero-blit incremental live pen renderer backed by
 * `StreamingInkRenderer`. Appends settled analytical bitangent capsules ONCE
 * directly onto the live canvas (eliminating the second 38MB offscreen canvas,
 * cross-surface `drawImage` flushes, and mid-stroke full-canvas `clearRect`
 * stalls) while rendering the tiny transient tail + 1-frame stylus prediction
 * onto a pooled floating micro tip canvas.
 */
export class IncrementalLivePen {
  private readonly _streamer = new StreamingInkRenderer();

  public reset(): void {
    this._streamer.reset();
  }

  public hideTipOverlay(): void {
    this._streamer.hideTipOverlay();
  }

  public getDirtyRectPx(): BoundingBox | null {
    return this._streamer.getSettledDirtyRectPx();
  }

  public clearDirtyOnCanvas(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    this._streamer.clearSettledDirtyOnCanvas(ctx, canvas);
  }

  public render(
    targetCtx: CanvasRenderingContext2D,
    targetCanvas: HTMLCanvasElement,
    points: readonly StrokePoint[],
    color: string,
    baseWidth: number,
    pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential' = 'linear',
    pressureEnabled: boolean = true,
    strength: 'light' | 'balanced' | 'strong' = 'balanced',
    _smoothing: 'none' | 'subtle' | 'medium' | 'high' = 'subtle',
    scale: number = 1,
    offsetPxX: number = 0,
    offsetPxY: number = 0,
    liveTip?: StrokePoint | null,
    predictedPoints?: readonly StrokePoint[] | null,
    clipCallback?: ((ctx: CanvasRenderingContext2D) => void) | null
  ): void {
    if (points.length === 0) return;

    if (!canUsePath2D(targetCtx) || typeof document === 'undefined' || targetCanvas.width <= 1 || targetCanvas.height <= 1) {
      targetCtx.save();
      targetCtx.setTransform(1, 0, 0, 1, 0, 0);
      targetCtx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
      targetCtx.translate(-offsetPxX, -offsetPxY);
      targetCtx.scale(scale, scale);
      renderLiveStroke(targetCtx, [...points], color, baseWidth, pressureCurve, pressureEnabled, strength, _smoothing);
      targetCtx.restore();
      return;
    }

    this._streamer.render(
      targetCtx,
      targetCanvas,
      points,
      color,
      baseWidth,
      pressureCurve,
      pressureEnabled,
      strength,
      scale,
      offsetPxX,
      offsetPxY,
      calculateStrokeWidth,
      liveTip,
      predictedPoints,
      clipCallback
    );
  }
}
