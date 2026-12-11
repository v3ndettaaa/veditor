/**
 * Pure Geometry & Calibration Math for the Virtual Drafting Ruler
 *
 * Handles:
 * - Angle normalization & magnetic detent snapping (0°, 15°, 30°, 45°, 60°, 75°, 90°)
 * - Real-world calibrated graduation ticks (72 PDF pt = 1 inch = 2.54 cm)
 * - Magnetic edge projection for drawing straight strokes along top/bottom ruler edges
 */

export type RulerUnit = 'cm' | 'in' | 'pt';
export type RulerEdge = 'top' | 'bottom';

export interface VirtualRulerGeometry {
  /** Center X in viewport-relative CSS px (or client coordinates when converted). */
  cx: number;
  /** Center Y in viewport-relative CSS px. */
  cy: number;
  /** Length along the ruler axis in CSS px. */
  length: number;
  /** Thickness perpendicular to the ruler axis in CSS px. */
  thickness: number;
  /** Clockwise rotation angle in degrees (-180..180). */
  angleDeg: number;
  unit: RulerUnit;
}

export interface RulerProjectionResult {
  snapped: boolean;
  edge: RulerEdge | null;
  /** Projected point in the same coordinate space as the input point. */
  x: number;
  y: number;
  /** Signed coordinate along the ruler axis from center, in px. */
  alongPx: number;
  /** Signed perpendicular distance from the ruler center line, in px. */
  perpPx: number;
}

export interface RulerTick {
  /** Offset in CSS px from the ruler's left end (0..length). */
  offsetPx: number;
  kind: 'major' | 'medium' | 'minor';
  label?: string;
}

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Normalizes any angle into the readable [-90, 90] or (-180, 180] range. */
export function normalizeAngleDeg(angleDeg: number): number {
  let a = ((angleDeg % 360) + 360) % 360;
  if (a > 180) a -= 360;
  if (Object.is(a, -0) || Math.abs(a) < 1e-6) return 0;
  return a;
}

/**
 * Applies gentle magnetic detents at 15° increments (with slightly stronger pull
 * at cardinal/diagonal 0°, 45°, 90°, 180°). Pass `bypassSnap = true` when Alt is held.
 */
export function snapRulerAngle(
  rawAngleDeg: number,
  snapEnabled: boolean,
  bypassSnap: boolean = false
): number {
  const norm = normalizeAngleDeg(rawAngleDeg);
  if (!snapEnabled || bypassSnap) {
    return Math.round(norm * 10) / 10;
  }
  const nearest15 = Math.round(norm / 15) * 15;
  const dist = Math.abs(norm - nearest15);
  const isCardinal = Math.abs(nearest15) % 45 === 0;
  const threshold = isCardinal ? 3.2 : 2.1;
  if (dist <= threshold) {
    return normalizeAngleDeg(nearest15);
  }
  return Math.round(norm * 10) / 10;
}

/**
 * Projects a pointer position onto either the top or bottom straight edge of the ruler.
 * When `lockedEdge` is already latched from pointerdown, the stroke stays cleanly
 * pinned to that edge even if the hand drifts slightly while drawing fast.
 */
export function projectPointToRulerEdge(
  px: number,
  py: number,
  ruler: Pick<VirtualRulerGeometry, 'cx' | 'cy' | 'length' | 'thickness' | 'angleDeg'>,
  snapThresholdPx: number = 18,
  lockedEdge: RulerEdge | null = null,
  strokePaddingPx: number = 0
): RulerProjectionResult {
  const rad = ruler.angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const vx = px - ruler.cx;
  const vy = py - ruler.cy;

  // Transform into ruler local frame: along = u, perpendicular = v
  const along = vx * cos + vy * sin;
  const perp = -vx * sin + vy * cos;

  const halfLen = ruler.length / 2;
  const halfThick = ruler.thickness / 2;
  const edgeOffset = halfThick + Math.max(0, strokePaddingPx);

  if (lockedEdge) {
    const targetPerp = lockedEdge === 'top' ? -edgeOffset : edgeOffset;
    const clampedAlong = Math.max(-halfLen - 24, Math.min(halfLen + 24, along));
    return {
      snapped: true,
      edge: lockedEdge,
      x: ruler.cx + clampedAlong * cos - targetPerp * sin,
      y: ruler.cy + clampedAlong * sin + targetPerp * cos,
      alongPx: clampedAlong,
      perpPx: targetPerp,
    };
  }

  // Must be within the ruler's horizontal span (with small 10px lead-in tolerance)
  if (Math.abs(along) > halfLen + 10) {
    return { snapped: false, edge: null, x: px, y: py, alongPx: along, perpPx: perp };
  }

  const distToTop = Math.abs(perp - -halfThick);
  const distToBottom = Math.abs(perp - halfThick);

  if (distToTop <= snapThresholdPx && distToTop <= distToBottom) {
    const targetPerp = -edgeOffset;
    return {
      snapped: true,
      edge: 'top',
      x: ruler.cx + along * cos - targetPerp * sin,
      y: ruler.cy + along * sin + targetPerp * cos,
      alongPx: along,
      perpPx: targetPerp,
    };
  }

  if (distToBottom <= snapThresholdPx) {
    const targetPerp = edgeOffset;
    return {
      snapped: true,
      edge: 'bottom',
      x: ruler.cx + along * cos - targetPerp * sin,
      y: ruler.cy + along * sin + targetPerp * cos,
      alongPx: along,
      perpPx: targetPerp,
    };
  }

  return { snapped: false, edge: null, x: px, y: py, alongPx: along, perpPx: perp };
}

/** Returns CSS pixels per major unit for the active document zoom (`72 PDF pt = 1 in = 2.54 cm`). */
export function pixelsPerRulerUnit(zoom: number, unit: RulerUnit): number {
  const safeZoom = Math.max(0.1, zoom || 1);
  switch (unit) {
    case 'in':
      return 72 * safeZoom;
    case 'pt':
      return 10 * safeZoom; // 10pt minor / 50pt major label cadence
    case 'cm':
    default:
      return (72 / 2.54) * safeZoom;
  }
}

/** Formats a distance in CSS screen pixels into calibrated PDF paper units. */
export function formatRulerDistance(pxDistance: number, zoom: number, unit: RulerUnit): string {
  const safeZoom = Math.max(0.1, zoom || 1);
  const pt = Math.abs(pxDistance) / safeZoom;
  switch (unit) {
    case 'in': {
      const inches = pt / 72;
      return `${inches.toFixed(2)} in`;
    }
    case 'pt':
      return `${Math.round(pt)} pt`;
    case 'cm':
    default: {
      const cm = (pt / 72) * 2.54;
      return `${cm.toFixed(1)} cm`;
    }
  }
}

/**
 * Generates crisp graduation ticks along a ruler of `lengthPx` at the active PDF zoom.
 * Automatically adapts subdivision density so ticks stay legible from 25% to 400% zoom.
 */
export function computeRulerTicks(
  lengthPx: number,
  zoom: number,
  unit: RulerUnit,
  paddingPx: number = 18
): RulerTick[] {
  const ticks: RulerTick[] = [];
  const safeZoom = Math.max(0.15, zoom || 1);
  const usable = Math.max(0, lengthPx - paddingPx * 2);
  if (usable <= 4) return ticks;

  let majorPx: number;
  let subdivisions: number;
  let labelMultiplier = 1;

  if (unit === 'in') {
    majorPx = 72 * safeZoom;
    subdivisions = majorPx >= 64 ? 8 : majorPx >= 32 ? 4 : 2;
  } else if (unit === 'pt') {
    majorPx = 50 * safeZoom;
    labelMultiplier = 50;
    subdivisions = majorPx >= 50 ? 5 : 2;
  } else {
    // cm with mm ticks
    majorPx = (72 / 2.54) * safeZoom;
    subdivisions = majorPx >= 40 ? 10 : majorPx >= 18 ? 2 : 1;
  }

  // Prevent overcrowded labels at very low zoom
  const labelStep = majorPx < 22 ? 2 : 1;
  const subStepPx = majorPx / subdivisions;
  const totalSteps = Math.floor(usable / subStepPx);

  for (let i = 0; i <= totalSteps; i++) {
    const offsetPx = paddingPx + i * subStepPx;
    if (offsetPx > lengthPx - paddingPx + 0.5) break;

    const isMajor = i % subdivisions === 0;
    const isMedium = !isMajor && subdivisions >= 4 && i % (subdivisions / 2) === 0;
    const majorIdx = Math.round(i / subdivisions);

    ticks.push({
      offsetPx,
      kind: isMajor ? 'major' : isMedium ? 'medium' : 'minor',
      label: isMajor && majorIdx % labelStep === 0 ? String(majorIdx * labelMultiplier) : undefined,
    });
  }

  return ticks;
}

/** Computes the angle in degrees from center `(cx, cy)` to pointer `(px, py)`. */
export function angleDegFromCenter(cx: number, cy: number, px: number, py: number): number {
  return Math.atan2(py - cy, px - cx) * RAD_TO_DEG;
}

export const RULER_MIN_LENGTH = 260;
export const RULER_MAX_LENGTH = 4000;

/**
 * Resizes the ruler from either its left or right outer end along its rotated axis,
 * keeping the opposite end anchored in place and clamping length within [minLen, maxLen].
 */
export function computeResizedRulerGeometry(
  origin: { cx: number; cy: number; length: number; angleDeg: number },
  side: 'left' | 'right',
  deltaClientX: number,
  deltaClientY: number,
  minLen: number = RULER_MIN_LENGTH,
  maxLen: number = RULER_MAX_LENGTH
): { cx: number; cy: number; length: number } {
  const rad = origin.angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Project drag vector onto ruler's local +X axis (from left end toward right end)
  const projectedDelta = deltaClientX * cos + deltaClientY * sin;
  const rawLength = side === 'right'
    ? origin.length + projectedDelta
    : origin.length - projectedDelta;
  const nextLength = Math.round(Math.max(minLen, Math.min(maxLen, rawLength)));
  const appliedDeltaLen = nextLength - origin.length;

  // Shift center by half the length change along the dragged end's direction
  // so the opposite end stays fixed in viewport space.
  const dir = side === 'right' ? 1 : -1;
  const centerShift = dir * (appliedDeltaLen / 2);

  return {
    cx: origin.cx + centerShift * cos,
    cy: origin.cy + centerShift * sin,
    length: nextLength,
  };
}

