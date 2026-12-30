/**
 * Compact lossless delta & typed-array packing helpers for Undo/Redo history.
 *
 * Prevents O(N^2) heap growth when repeatedly editing large handwritten sticky
 * notes or transforming/deleting/undoing large ink annotations, while keeping
 * undo and redo 100% synchronous and lossless.
 */

import type {
  Annotation,
  Point,
  StickyNoteAnnotation,
  StickyNoteStroke,
  StrokePoint
} from './types';

/** Minimum point count before packing a standalone annotation's points. */
export const PACK_POINTS_THRESHOLD = 128;

/** Minimum point count to pack an individual stroke inside a delta or large note. */
const PACK_STROKE_MIN_POINTS = 16;

const ABSENT_SENTINEL = Symbol('absent');
type AbsentSentinel = typeof ABSENT_SENTINEL;

type ChannelMode = 'absent' | 'const' | 'array';

interface PackedChannel {
  mode: ChannelMode;
  constValue?: number;
  values?: Float64Array;
}

export interface PackedPoints {
  readonly __packedPoints: true;
  readonly count: number;
  readonly xy: Float64Array;
  readonly pressure: PackedChannel;
  readonly tiltX: PackedChannel;
  readonly tiltY: PackedChannel;
  readonly time: PackedChannel;
}

export interface PackedStroke {
  readonly __packedStroke: true;
  readonly meta: Omit<StickyNoteStroke, 'points'>;
  readonly points: PackedPoints | StrokePoint[];
}

export interface PackedAnnotation {
  readonly __packedAnnotation: true;
  readonly base: Record<string, unknown>;
  readonly packedPoints?: PackedPoints;
  readonly packedMultiPoints?: Array<PackedPoints | StrokePoint[]>;
  readonly packedStrokes?: Array<PackedStroke | StickyNoteStroke>;
  readonly packedItems?: Array<PackedAnnotation | Annotation>;
}

type SequenceOp =
  | { readonly kind: 'keep'; readonly from: number; readonly count: number }
  | { readonly kind: 'insert'; readonly from: number; readonly count: number };

export interface SequenceDelta<TItem, TStored> {
  readonly kind: 'none' | 'patch';
  readonly prevLen: number;
  readonly nextLen: number;
  readonly prefix: number;
  readonly suffix: number;
  readonly forwardOps: readonly SequenceOp[];
  readonly backwardOps: readonly SequenceOp[];
  readonly added: readonly TStored[];
  readonly removed: readonly TStored[];
  /** Present only when an entire sequence shifted by an exact lossless (dx, dy). */
  readonly translation?: { readonly dx: number; readonly dy: number };
  readonly _phantom?: TItem;
}

export interface StickyNoteDelta {
  readonly kind: 'sticky-note-delta';
  readonly id: string;
  readonly metaForward: Record<string, unknown | AbsentSentinel>;
  readonly metaBackward: Record<string, unknown | AbsentSentinel>;
  readonly prevHasStrokes: boolean;
  readonly nextHasStrokes: boolean;
  readonly strokesDelta: SequenceDelta<StickyNoteStroke, PackedStroke | StickyNoteStroke>;
  readonly prevHasItems: boolean;
  readonly nextHasItems: boolean;
  readonly itemsDelta: SequenceDelta<Annotation, PackedAnnotation | Annotation>;
}

export type PointsDelta =
  | { readonly kind: 'translate'; readonly dx: number; readonly dy: number }
  | {
      readonly kind: 'replace';
      readonly prev: PackedPoints | Point[] | undefined;
      readonly next: PackedPoints | Point[] | undefined;
      readonly prevPresent: boolean;
      readonly nextPresent: boolean;
    };

export interface AnnotationFieldDelta {
  readonly kind: 'annotation-field-delta';
  readonly id: string;
  readonly forward: Record<string, unknown | AbsentSentinel>;
  readonly backward: Record<string, unknown | AbsentSentinel>;
  readonly pointsDelta?: PointsDelta;
}

// ---------------------------------------------------------------------------
// Value equality & lightweight cloning
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function clonePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => clonePlain(item)) as unknown as T;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v !== undefined) out[key] = clonePlain(v);
    }
    return out as T;
  }
  return value;
}

export function plainValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!plainValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (objA[k] === undefined) continue;
    countA++;
    if (!plainValueEqual(objA[k], objB[k])) return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (objB[keysB[i]] !== undefined) countB++;
  }
  return countA === countB;
}

function pointEqual(a: Point, b: Point): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Object.is(a.x, b.x) &&
    Object.is(a.y, b.y) &&
    Object.is(a.pressure, b.pressure) &&
    Object.is(a.tiltX, b.tiltX) &&
    Object.is(a.tiltY, b.tiltY) &&
    Object.is(a.time, b.time) &&
    pointHasOnlyStandardKeys(a) &&
    pointHasOnlyStandardKeys(b)
  );
}

function pointHasOnlyStandardKeys(p: Point): boolean {
  for (const k in p) {
    if (
      k !== 'x' &&
      k !== 'y' &&
      k !== 'pressure' &&
      k !== 'tiltX' &&
      k !== 'tiltY' &&
      k !== 'time'
    ) {
      return false;
    }
  }
  return true;
}

export function pointsEqual(
  a: readonly Point[] | undefined,
  b: readonly Point[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!pointEqual(a[i], b[i])) return false;
  }
  return true;
}

export function strokeEqual(a: StickyNoteStroke, b: StickyNoteStroke): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.tool !== b.tool ||
    a.color !== b.color ||
    a.strokeWidth !== b.strokeWidth ||
    a.opacity !== b.opacity ||
    a.pressureEnabled !== b.pressureEnabled ||
    a.pressureCurve !== b.pressureCurve ||
    a.pressureStrength !== b.pressureStrength ||
    a.strokeSmoothing !== b.strokeSmoothing ||
    a.smoothing !== b.smoothing ||
    a.blendMode !== b.blendMode ||
    a.tipShape !== b.tipShape ||
    a.straightLine !== b.straightLine ||
    a.createdAt !== b.createdAt ||
    a.preSmoothed !== b.preSmoothed
  ) {
    return false;
  }
  return pointsEqual(a.points, b.points);
}

function strokeMetaEqual(a: StickyNoteStroke, b: StickyNoteStroke): boolean {
  return (
    a.id === b.id &&
    a.tool === b.tool &&
    a.color === b.color &&
    a.strokeWidth === b.strokeWidth &&
    a.opacity === b.opacity &&
    a.pressureEnabled === b.pressureEnabled &&
    a.pressureCurve === b.pressureCurve &&
    a.pressureStrength === b.pressureStrength &&
    a.strokeSmoothing === b.strokeSmoothing &&
    a.smoothing === b.smoothing &&
    a.blendMode === b.blendMode &&
    a.tipShape === b.tipShape &&
    a.straightLine === b.straightLine &&
    a.createdAt === b.createdAt &&
    a.preSmoothed === b.preSmoothed
  );
}

export function annotationEqual(a: Annotation, b: Annotation): boolean {
  if (a === b) return true;
  if (!a || !b || a.id !== b.id || a.type !== b.type) return false;
  return plainValueEqual(a, b);
}

/**
 * Fast equality check for two snapshots of the same annotation when heavy
 * arrays (`points`, `strokes[i]`, `items[i]`) are expected to be shared by
 * reference (e.g. `capturePageSnapshot` before/after a rotation-only op).
 */
export function annotationShallowEqual(a: Annotation, b: Annotation): boolean {
  if (a === b) return true;
  if (!a || !b || a.id !== b.id || a.type !== b.type) return false;
  const recA = a as unknown as Record<string, unknown>;
  const recB = b as unknown as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    const va = recA[k];
    if (va === undefined) continue;
    countA++;
    const vb = recB[k];
    if (Object.is(va, vb)) continue;
    if (k === 'strokes' && Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      for (let j = 0; j < va.length; j++) {
        if (va[j] !== vb[j]) return false;
      }
      continue;
    }
    if (k === 'items' && Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      for (let j = 0; j < va.length; j++) {
        if (!annotationShallowEqual(va[j] as Annotation, vb[j] as Annotation)) return false;
      }
      continue;
    }
    if (k === 'box' || k === 'expandedBox') {
      if (!plainValueEqual(va, vb)) return false;
      continue;
    }
    return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (recB[keysB[i]] !== undefined) countB++;
  }
  return countA === countB;
}

// ---------------------------------------------------------------------------
// Bit-exact TypedArray point packing
// ---------------------------------------------------------------------------

function analyzeOptionalChannel(
  points: readonly Point[],
  key: 'pressure' | 'tiltX' | 'tiltY' | 'time'
): PackedChannel | null {
  const n = points.length;
  let presentCount = 0;
  let firstVal: number | undefined;
  let allSame = true;

  for (let i = 0; i < n; i++) {
    const v = points[i][key];
    if (v === undefined) continue;
    if (typeof v !== 'number') return null;
    if (presentCount === 0) {
      firstVal = v;
    } else if (!Object.is(v, firstVal)) {
      allSame = false;
    }
    presentCount++;
  }

  if (presentCount === 0) {
    return { mode: 'absent' };
  }
  if (presentCount !== n) {
    // Mixed present/absent across points in one stroke: fall back to raw points for bit-exactness.
    return null;
  }
  if (allSame) {
    return { mode: 'const', constValue: firstVal };
  }
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    values[i] = points[i][key] as number;
  }
  return { mode: 'array', values };
}

export function isPackedPoints(v: unknown): v is PackedPoints {
  return Boolean(v && typeof v === 'object' && (v as PackedPoints).__packedPoints === true);
}

export function packPoints(
  points: readonly Point[],
  minPoints: number = PACK_POINTS_THRESHOLD
): PackedPoints | Point[] {
  const n = points.length;
  if (n < minPoints) {
    return points.map((p) => ({ ...p }));
  }

  for (let i = 0; i < n; i++) {
    const p = points[i];
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.x !== 'number' ||
      typeof p.y !== 'number' ||
      !pointHasOnlyStandardKeys(p)
    ) {
      return clonePlain(points as Point[]);
    }
  }

  const pressure = analyzeOptionalChannel(points, 'pressure');
  const tiltX = analyzeOptionalChannel(points, 'tiltX');
  const tiltY = analyzeOptionalChannel(points, 'tiltY');
  const time = analyzeOptionalChannel(points, 'time');
  if (!pressure || !tiltX || !tiltY || !time) {
    return clonePlain(points as Point[]);
  }

  const xy = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    xy[i * 2] = points[i].x;
    xy[i * 2 + 1] = points[i].y;
  }

  return {
    __packedPoints: true,
    count: n,
    xy,
    pressure,
    tiltX,
    tiltY,
    time
  };
}

export function unpackPoints(packed: PackedPoints | readonly Point[]): Point[] {
  if (!isPackedPoints(packed)) {
    return packed.map((p) => ({ ...p }));
  }
  const { count, xy, pressure, tiltX, tiltY, time } = packed;
  const out = new Array<Point>(count);
  for (let i = 0; i < count; i++) {
    const pt: Point = {
      x: xy[i * 2],
      y: xy[i * 2 + 1]
    };
    if (pressure.mode === 'const') pt.pressure = pressure.constValue;
    else if (pressure.mode === 'array') pt.pressure = pressure.values![i];
    if (tiltX.mode === 'const') pt.tiltX = tiltX.constValue;
    else if (tiltX.mode === 'array') pt.tiltX = tiltX.values![i];
    if (tiltY.mode === 'const') pt.tiltY = tiltY.constValue;
    else if (tiltY.mode === 'array') pt.tiltY = tiltY.values![i];
    if (time.mode === 'const') pt.time = time.constValue;
    else if (time.mode === 'array') pt.time = time.values![i];
    out[i] = pt;
  }
  return out;
}

export function isPackedStroke(v: unknown): v is PackedStroke {
  return Boolean(v && typeof v === 'object' && (v as PackedStroke).__packedStroke === true);
}

export function packStroke(
  stroke: StickyNoteStroke,
  minPoints: number = PACK_STROKE_MIN_POINTS
): PackedStroke | StickyNoteStroke {
  const { points, ...meta } = stroke;
  if (!Array.isArray(points) || points.length < minPoints) {
    return clonePlain(stroke);
  }
  const packed = packPoints(points, minPoints);
  if (!isPackedPoints(packed)) {
    return clonePlain(stroke);
  }
  return {
    __packedStroke: true,
    meta: clonePlain(meta),
    points: packed
  };
}

export function unpackStroke(stored: PackedStroke | StickyNoteStroke): StickyNoteStroke {
  if (!isPackedStroke(stored)) {
    return clonePlain(stored);
  }
  return {
    ...clonePlain(stored.meta),
    points: unpackPoints(stored.points) as StrokePoint[]
  };
}

export function isPackedAnnotation(v: unknown): v is PackedAnnotation {
  return Boolean(v && typeof v === 'object' && (v as PackedAnnotation).__packedAnnotation === true);
}

function countAnnotationPoints(ann: Annotation): number {
  if (ann.type === 'sticky-note') {
    let total = 0;
    if (Array.isArray(ann.strokes)) {
      for (let i = 0; i < ann.strokes.length; i++) {
        total += ann.strokes[i]?.points?.length ?? 0;
      }
    }
    if (Array.isArray(ann.items)) {
      for (let i = 0; i < ann.items.length; i++) {
        total += countAnnotationPoints(ann.items[i]);
      }
    }
    return total;
  }
  if (ann.type === 'signature') {
    let total = 0;
    if (Array.isArray(ann.points)) {
      for (let i = 0; i < ann.points.length; i++) {
        total += ann.points[i]?.length ?? 0;
      }
    }
    return total;
  }
  const pts = (ann as { points?: unknown }).points;
  if (Array.isArray(pts)) return pts.length;
  return 0;
}

export function packAnnotationIfLarge(ann: Annotation): PackedAnnotation | Annotation {
  const totalPts = countAnnotationPoints(ann);
  if (totalPts < PACK_POINTS_THRESHOLD) {
    return clonePlain(ann);
  }

  if (ann.type === 'sticky-note') {
    const base: Record<string, unknown> = {};
    for (const key of Object.keys(ann)) {
      if (key === 'strokes' || key === 'items') continue;
      const v = (ann as unknown as Record<string, unknown>)[key];
      if (v !== undefined) base[key] = clonePlain(v);
    }
    const packedStrokes = Array.isArray(ann.strokes)
      ? ann.strokes.map((s) => packStroke(s, PACK_STROKE_MIN_POINTS))
      : undefined;
    const packedItems = Array.isArray(ann.items)
      ? ann.items.map((it) => packAnnotationIfLarge(it))
      : undefined;
    return {
      __packedAnnotation: true,
      base,
      ...(packedStrokes !== undefined ? { packedStrokes } : {}),
      ...(packedItems !== undefined ? { packedItems } : {})
    };
  }

  if (ann.type === 'signature' && Array.isArray(ann.points)) {
    const base: Record<string, unknown> = {};
    for (const key of Object.keys(ann)) {
      if (key === 'points') continue;
      const v = (ann as unknown as Record<string, unknown>)[key];
      if (v !== undefined) base[key] = clonePlain(v);
    }
    return {
      __packedAnnotation: true,
      base,
      packedMultiPoints: ann.points.map((stroke) => {
        const packed = packPoints(stroke);
        return isPackedPoints(packed) ? packed : (packed as StrokePoint[]);
      })
    };
  }

  const pts = (ann as { points?: Point[] }).points;
  if (Array.isArray(pts) && pts.length >= PACK_POINTS_THRESHOLD) {
    const packed = packPoints(pts);
    if (isPackedPoints(packed)) {
      const base: Record<string, unknown> = {};
      for (const key of Object.keys(ann)) {
        if (key === 'points') continue;
        const v = (ann as unknown as Record<string, unknown>)[key];
        if (v !== undefined) base[key] = clonePlain(v);
      }
      return {
        __packedAnnotation: true,
        base,
        packedPoints: packed
      };
    }
  }

  return clonePlain(ann);
}

export function unpackAnnotation(stored: PackedAnnotation | Annotation): Annotation {
  if (!isPackedAnnotation(stored)) {
    return clonePlain(stored);
  }
  const out = clonePlain(stored.base);
  if (stored.packedPoints !== undefined) {
    out.points = unpackPoints(stored.packedPoints);
  }
  if (stored.packedMultiPoints !== undefined) {
    out.points = stored.packedMultiPoints.map((s) => unpackPoints(s));
  }
  if (stored.packedStrokes !== undefined) {
    out.strokes = stored.packedStrokes.map((s) => unpackStroke(s));
  }
  if (stored.packedItems !== undefined) {
    out.items = stored.packedItems.map((it) => unpackAnnotation(it));
  }
  return out as unknown as Annotation;
}

// ---------------------------------------------------------------------------
// Exact lossless translation detection
// ---------------------------------------------------------------------------

function detectExactPointsTranslation(
  prev: readonly Point[],
  next: readonly Point[]
): { dx: number; dy: number } | null {
  if (prev.length === 0 || prev.length !== next.length) return null;
  const p0 = prev[0];
  const n0 = next[0];
  if (!p0 || !n0 || typeof p0.x !== 'number' || typeof n0.x !== 'number') return null;
  const dx = n0.x - p0.x;
  const dy = n0.y - p0.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (dx === 0 && dy === 0) return null;

  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      !a ||
      !b ||
      !pointHasOnlyStandardKeys(a) ||
      !pointHasOnlyStandardKeys(b) ||
      !Object.is(a.x + dx, b.x) ||
      !Object.is(b.x - dx, a.x) ||
      !Object.is(a.y + dy, b.y) ||
      !Object.is(b.y - dy, a.y) ||
      !Object.is(a.pressure, b.pressure) ||
      !Object.is(a.tiltX, b.tiltX) ||
      !Object.is(a.tiltY, b.tiltY) ||
      !Object.is(a.time, b.time)
    ) {
      return null;
    }
  }
  return { dx, dy };
}

function detectExactStrokesTranslation(
  prev: readonly StickyNoteStroke[],
  next: readonly StickyNoteStroke[]
): { dx: number; dy: number } | null {
  if (prev.length === 0 || prev.length !== next.length) return null;
  let dx: number | null = null;
  let dy: number | null = null;

  for (let s = 0; s < prev.length; s++) {
    const ps = prev[s];
    const ns = next[s];
    if (!ps || !ns || !strokeMetaEqual(ps, ns)) return null;
    if (!Array.isArray(ps.points) || !Array.isArray(ns.points) || ps.points.length !== ns.points.length) {
      return null;
    }
    for (let i = 0; i < ps.points.length; i++) {
      const a = ps.points[i];
      const b = ns.points[i];
      if (!a || !b || !pointHasOnlyStandardKeys(a) || !pointHasOnlyStandardKeys(b)) return null;
      if (dx === null || dy === null) {
        dx = b.x - a.x;
        dy = b.y - a.y;
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return null;
      }
      if (
        !Object.is(a.x + dx, b.x) ||
        !Object.is(b.x - dx, a.x) ||
        !Object.is(a.y + dy, b.y) ||
        !Object.is(b.y - dy, a.y) ||
        !Object.is(a.pressure, b.pressure) ||
        !Object.is(a.tiltX, b.tiltX) ||
        !Object.is(a.tiltY, b.tiltY) ||
        !Object.is(a.time, b.time)
      ) {
        return null;
      }
    }
  }

  return dx !== null && dy !== null ? { dx, dy } : null;
}

function shiftPoints<P extends Point>(points: readonly P[], dx: number, dy: number): P[] {
  const out = new Array<P>(points.length);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    out[i] = { ...p, x: p.x + dx, y: p.y + dy };
  }
  return out;
}

function shiftStrokes(
  strokes: readonly StickyNoteStroke[],
  dx: number,
  dy: number
): StickyNoteStroke[] {
  return strokes.map((s) => ({
    ...s,
    points: shiftPoints(s.points, dx, dy)
  }));
}

// ---------------------------------------------------------------------------
// Run-length encoded SequenceDelta (for strokes and embedded items)
// ---------------------------------------------------------------------------

function pushOp(ops: SequenceOp[], kind: 'keep' | 'insert', index: number): void {
  const last = ops[ops.length - 1];
  if (last && last.kind === kind && last.from + last.count === index) {
    ops[ops.length - 1] = { kind, from: last.from, count: last.count + 1 };
  } else {
    ops.push({ kind, from: index, count: 1 });
  }
}

function buildSequenceDelta<TItem extends { id: string }, TStored>(
  prev: readonly TItem[],
  next: readonly TItem[],
  equals: (a: TItem, b: TItem) => boolean,
  pack: (item: TItem) => TStored,
  translation?: { dx: number; dy: number } | null
): SequenceDelta<TItem, TStored> {
  const prevLen = prev.length;
  const nextLen = next.length;

  let prefix = 0;
  const minLen = Math.min(prevLen, nextLen);
  while (prefix < minLen && equals(prev[prefix], next[prefix])) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    equals(prev[prevLen - 1 - suffix], next[nextLen - 1 - suffix])
  ) {
    suffix++;
  }

  if (prefix + suffix === prevLen && prevLen === nextLen) {
    return {
      kind: 'none',
      prevLen,
      nextLen,
      prefix,
      suffix,
      forwardOps: [],
      backwardOps: [],
      added: [],
      removed: []
    };
  }

  if (translation) {
    return {
      kind: 'patch',
      prevLen,
      nextLen,
      prefix: 0,
      suffix: 0,
      forwardOps: [],
      backwardOps: [],
      added: [],
      removed: [],
      translation
    };
  }

  const prevMidLen = prevLen - prefix - suffix;
  const nextMidLen = nextLen - prefix - suffix;

  // Match unchanged items in the middle slice by id (FIFO per id for duplicate safety).
  const prevQueuesById = new Map<string, number[]>();
  for (let i = 0; i < prevMidLen; i++) {
    const id = prev[prefix + i]?.id ?? '';
    let q = prevQueuesById.get(id);
    if (!q) {
      q = [];
      prevQueuesById.set(id, q);
    }
    q.push(i);
  }

  const matchedNextForPrev = new Int32Array(prevMidLen).fill(-1);
  const forwardOps: SequenceOp[] = [];
  const added: TStored[] = [];

  for (let j = 0; j < nextMidLen; j++) {
    const nextItem = next[prefix + j];
    const id = nextItem?.id ?? '';
    const q = prevQueuesById.get(id);
    let matchedPrevMidIdx = -1;
    if (q && q.length > 0) {
      for (let qi = 0; qi < q.length; qi++) {
        const candIdx = q[qi];
        if (equals(prev[prefix + candIdx], nextItem)) {
          matchedPrevMidIdx = candIdx;
          q.splice(qi, 1);
          break;
        }
      }
    }
    if (matchedPrevMidIdx !== -1) {
      matchedNextForPrev[matchedPrevMidIdx] = j;
      pushOp(forwardOps, 'keep', matchedPrevMidIdx);
    } else {
      const addedIdx = added.length;
      added.push(pack(nextItem));
      pushOp(forwardOps, 'insert', addedIdx);
    }
  }

  const backwardOps: SequenceOp[] = [];
  const removed: TStored[] = [];
  for (let i = 0; i < prevMidLen; i++) {
    const matchedNextMidIdx = matchedNextForPrev[i];
    if (matchedNextMidIdx !== -1) {
      pushOp(backwardOps, 'keep', matchedNextMidIdx);
    } else {
      const removedIdx = removed.length;
      removed.push(pack(prev[prefix + i]));
      pushOp(backwardOps, 'insert', removedIdx);
    }
  }

  return {
    kind: 'patch',
    prevLen,
    nextLen,
    prefix,
    suffix,
    forwardOps,
    backwardOps,
    added,
    removed
  };
}

function applySequenceDelta<TItem, TStored>(
  current: readonly TItem[],
  delta: SequenceDelta<TItem, TStored>,
  direction: 'forward' | 'backward',
  unpack: (stored: TStored) => TItem,
  shiftAll?: (items: readonly TItem[], dx: number, dy: number) => TItem[]
): TItem[] {
  if (delta.kind === 'none') {
    return current.slice();
  }
  if (delta.translation && shiftAll) {
    const sign = direction === 'forward' ? 1 : -1;
    return shiftAll(current, delta.translation.dx * sign, delta.translation.dy * sign);
  }

  const expectedLen = direction === 'forward' ? delta.prevLen : delta.nextLen;
  const ops = direction === 'forward' ? delta.forwardOps : delta.backwardOps;
  const inserts = direction === 'forward' ? delta.added : delta.removed;

  const prefix = Math.min(delta.prefix, current.length);
  const suffix = Math.min(delta.suffix, Math.max(0, current.length - prefix));
  const out: TItem[] = current.slice(0, prefix);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === 'keep') {
      const start = prefix + op.from;
      const end = Math.min(current.length, start + op.count);
      for (let k = start; k < end; k++) {
        out.push(current[k]);
      }
    } else {
      for (let k = 0; k < op.count; k++) {
        out.push(unpack(inserts[op.from + k]));
      }
    }
  }

  if (suffix > 0 && current.length >= suffix) {
    const suffixStart = current.length - suffix;
    for (let k = suffixStart; k < current.length; k++) {
      out.push(current[k]);
    }
  }

  // Defensive sanity: if current already matched target length without matching expectedLen,
  // our prefix/suffix clamping above avoids out-of-bounds undefined elements.
  void expectedLen;
  return out;
}

// ---------------------------------------------------------------------------
// StickyNoteDelta
// ---------------------------------------------------------------------------

export function buildStickyNoteDelta(
  prev: StickyNoteAnnotation,
  next: StickyNoteAnnotation
): StickyNoteDelta {
  const metaForward: Record<string, unknown | AbsentSentinel> = {};
  const metaBackward: Record<string, unknown | AbsentSentinel> = {};

  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    if (key === 'strokes' || key === 'items' || key === 'updatedAt') continue;
    const prevRec = prev as unknown as Record<string, unknown>;
    const nextRec = next as unknown as Record<string, unknown>;
    const prevHas = Object.prototype.hasOwnProperty.call(prevRec, key) && prevRec[key] !== undefined;
    const nextHas = Object.prototype.hasOwnProperty.call(nextRec, key) && nextRec[key] !== undefined;
    if (!prevHas && !nextHas) continue;
    if (prevHas && nextHas && plainValueEqual(prevRec[key], nextRec[key])) continue;
    metaForward[key] = nextHas ? clonePlain(nextRec[key]) : ABSENT_SENTINEL;
    metaBackward[key] = prevHas ? clonePlain(prevRec[key]) : ABSENT_SENTINEL;
  }

  const prevHasStrokes = Array.isArray(prev.strokes);
  const nextHasStrokes = Array.isArray(next.strokes);
  const prevStrokes = prevHasStrokes ? prev.strokes : [];
  const nextStrokes = nextHasStrokes ? next.strokes : [];
  const strokeTranslation = detectExactStrokesTranslation(prevStrokes, nextStrokes);
  const strokesDelta = buildSequenceDelta(
    prevStrokes,
    nextStrokes,
    strokeEqual,
    packStroke,
    strokeTranslation
  );

  const prevHasItems = Array.isArray(prev.items);
  const nextHasItems = Array.isArray(next.items);
  const prevItems = prevHasItems ? prev.items! : [];
  const nextItems = nextHasItems ? next.items! : [];
  const itemsDelta = buildSequenceDelta(
    prevItems,
    nextItems,
    annotationEqual,
    packAnnotationIfLarge
  );

  return {
    kind: 'sticky-note-delta',
    id: next.id,
    metaForward,
    metaBackward,
    prevHasStrokes,
    nextHasStrokes,
    strokesDelta,
    prevHasItems,
    nextHasItems,
    itemsDelta
  };
}

export function applyStickyNoteDelta(
  current: StickyNoteAnnotation,
  delta: StickyNoteDelta,
  direction: 'forward' | 'backward'
): StickyNoteAnnotation {
  const nextObj: Record<string, unknown> = { ...current };
  const patch = direction === 'forward' ? delta.metaForward : delta.metaBackward;
  for (const key of Object.keys(patch)) {
    const val = patch[key];
    if (val === ABSENT_SENTINEL) {
      delete nextObj[key];
    } else {
      nextObj[key] = clonePlain(val);
    }
  }

  const targetHasStrokes = direction === 'forward' ? delta.nextHasStrokes : delta.prevHasStrokes;
  if (!targetHasStrokes) {
    delete nextObj.strokes;
  } else if (delta.strokesDelta.kind === 'none') {
    nextObj.strokes = Array.isArray(current.strokes) ? current.strokes : [];
  } else {
    nextObj.strokes = applySequenceDelta(
      Array.isArray(current.strokes) ? current.strokes : [],
      delta.strokesDelta,
      direction,
      unpackStroke,
      shiftStrokes
    );
  }

  const targetHasItems = direction === 'forward' ? delta.nextHasItems : delta.prevHasItems;
  if (!targetHasItems) {
    delete nextObj.items;
  } else if (delta.itemsDelta.kind === 'none') {
    nextObj.items = Array.isArray(current.items) ? current.items : [];
  } else {
    nextObj.items = applySequenceDelta(
      Array.isArray(current.items) ? current.items : [],
      delta.itemsDelta,
      direction,
      unpackAnnotation
    );
  }

  nextObj.updatedAt = Date.now();
  return nextObj as unknown as StickyNoteAnnotation;
}

// ---------------------------------------------------------------------------
// Generic AnnotationFieldDelta (for non-sticky ModifyAnnotation / BulkModify)
// ---------------------------------------------------------------------------

export function buildAnnotationFieldDelta(
  prev: Annotation,
  next: Annotation
): AnnotationFieldDelta {
  const forward: Record<string, unknown | AbsentSentinel> = {};
  const backward: Record<string, unknown | AbsentSentinel> = {};
  let pointsDelta: PointsDelta | undefined;

  const prevRec = prev as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);

  for (const key of keys) {
    if (key === 'updatedAt') continue;
    const prevHas = Object.prototype.hasOwnProperty.call(prevRec, key) && prevRec[key] !== undefined;
    const nextHas = Object.prototype.hasOwnProperty.call(nextRec, key) && nextRec[key] !== undefined;
    if (!prevHas && !nextHas) continue;

    // Special-case flat Point[] `points` (pen, highlighter, shape, measure-*).
    if (key === 'points' && prev.type !== 'signature') {
      const prevPts = prevHas && Array.isArray(prevRec.points) ? (prevRec.points as Point[]) : undefined;
      const nextPts = nextHas && Array.isArray(nextRec.points) ? (nextRec.points as Point[]) : undefined;
      if (prevPts && nextPts) {
        if (pointsEqual(prevPts, nextPts)) continue;
        const tr = detectExactPointsTranslation(prevPts, nextPts);
        if (tr) {
          pointsDelta = { kind: 'translate', dx: tr.dx, dy: tr.dy };
          continue;
        }
        pointsDelta = {
          kind: 'replace',
          prev: packPoints(prevPts),
          next: packPoints(nextPts),
          prevPresent: true,
          nextPresent: true
        };
        continue;
      }
      if (!prevPts && !nextPts && plainValueEqual(prevRec.points, nextRec.points)) continue;
      pointsDelta = {
        kind: 'replace',
        prev: prevPts ? packPoints(prevPts) : undefined,
        next: nextPts ? packPoints(nextPts) : undefined,
        prevPresent: prevHas,
        nextPresent: nextHas
      };
      if ((prevHas && !prevPts) || (nextHas && !nextPts)) {
        // Non-array points value: fall back to generic field patch.
        pointsDelta = undefined;
        forward[key] = nextHas ? clonePlain(nextRec[key]) : ABSENT_SENTINEL;
        backward[key] = prevHas ? clonePlain(prevRec[key]) : ABSENT_SENTINEL;
      }
      continue;
    }

    if (prevHas && nextHas && plainValueEqual(prevRec[key], nextRec[key])) continue;
    forward[key] = nextHas ? clonePlain(nextRec[key]) : ABSENT_SENTINEL;
    backward[key] = prevHas ? clonePlain(prevRec[key]) : ABSENT_SENTINEL;
  }

  return {
    kind: 'annotation-field-delta',
    id: next.id,
    forward,
    backward,
    ...(pointsDelta ? { pointsDelta } : {})
  };
}

export function applyAnnotationFieldDelta(
  current: Annotation,
  delta: AnnotationFieldDelta,
  direction: 'forward' | 'backward'
): Annotation {
  const nextObj: Record<string, unknown> = { ...current };
  const patch = direction === 'forward' ? delta.forward : delta.backward;
  for (const key of Object.keys(patch)) {
    const val = patch[key];
    if (val === ABSENT_SENTINEL) {
      delete nextObj[key];
    } else {
      nextObj[key] = clonePlain(val);
    }
  }

  if (delta.pointsDelta) {
    if (delta.pointsDelta.kind === 'translate') {
      const sign = direction === 'forward' ? 1 : -1;
      const curPts = (current as { points?: Point[] }).points;
      if (Array.isArray(curPts)) {
        nextObj.points = shiftPoints(
          curPts,
          delta.pointsDelta.dx * sign,
          delta.pointsDelta.dy * sign
        );
      }
    } else {
      const present = direction === 'forward' ? delta.pointsDelta.nextPresent : delta.pointsDelta.prevPresent;
      const stored = direction === 'forward' ? delta.pointsDelta.next : delta.pointsDelta.prev;
      if (!present || stored === undefined) {
        delete nextObj.points;
      } else {
        nextObj.points = unpackPoints(stored);
      }
    }
  }

  nextObj.updatedAt = Date.now();
  return nextObj as unknown as Annotation;
}

// ---------------------------------------------------------------------------
// Memory estimation helpers (for budget accounting & regression quantification)
// ---------------------------------------------------------------------------

/** Conservative V8 heap estimate per JS Point object (header + slots + array ref). */
const ESTIMATED_JS_POINT_BYTES = 72;

function estimatePackedChannelBytes(ch: PackedChannel): number {
  if (ch.mode === 'array' && ch.values) return ch.values.byteLength + 32;
  return ch.mode === 'const' ? 16 : 0;
}

export function estimatePackedPointsBytes(pts: PackedPoints | readonly Point[] | undefined): number {
  if (!pts) return 0;
  if (isPackedPoints(pts)) {
    return (
      64 +
      pts.xy.byteLength +
      estimatePackedChannelBytes(pts.pressure) +
      estimatePackedChannelBytes(pts.tiltX) +
      estimatePackedChannelBytes(pts.tiltY) +
      estimatePackedChannelBytes(pts.time)
    );
  }
  return 32 + pts.length * ESTIMATED_JS_POINT_BYTES;
}

export function estimateStoredStrokeBytes(stored: PackedStroke | StickyNoteStroke): number {
  if (isPackedStroke(stored)) {
    return 128 + estimatePackedPointsBytes(stored.points);
  }
  return 160 + estimatePackedPointsBytes(stored.points);
}

function estimatePlainRecordBytes(obj: Record<string, unknown | AbsentSentinel>): number {
  let bytes = 64;
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    bytes += 32 + key.length * 2;
    if (typeof v === 'string') {
      bytes += v.length * 2;
    } else if (v instanceof Uint8Array || v instanceof Float64Array) {
      bytes += v.byteLength;
    } else if (Array.isArray(v)) {
      bytes += 32 + v.length * 24;
    } else if (v && typeof v === 'object') {
      bytes += 64;
    }
  }
  return bytes;
}

export function estimateAnnotationBytes(ann: PackedAnnotation | Annotation): number {
  if (isPackedAnnotation(ann)) {
    let bytes = 96 + estimatePlainRecordBytes(ann.base);
    if (ann.packedPoints) bytes += estimatePackedPointsBytes(ann.packedPoints);
    if (ann.packedMultiPoints) {
      for (const s of ann.packedMultiPoints) bytes += estimatePackedPointsBytes(s);
    }
    if (ann.packedStrokes) {
      for (const s of ann.packedStrokes) bytes += estimateStoredStrokeBytes(s);
    }
    if (ann.packedItems) {
      for (const it of ann.packedItems) bytes += estimateAnnotationBytes(it);
    }
    return bytes;
  }

  let bytes = 160;
  if (ann.type === 'sticky-note') {
    bytes += (ann.text?.length ?? 0) * 2 + (ann.author?.length ?? 0) * 2;
    if (Array.isArray(ann.strokes)) {
      for (const s of ann.strokes) bytes += estimateStoredStrokeBytes(s);
    }
    if (Array.isArray(ann.items)) {
      for (const it of ann.items) bytes += estimateAnnotationBytes(it);
    }
    return bytes;
  }
  if (ann.type === 'pen' || ann.type === 'highlighter') {
    bytes += estimatePackedPointsBytes(ann.points);
    if (ann.type === 'highlighter' && Array.isArray(ann.quadPoints)) {
      for (const q of ann.quadPoints) bytes += estimatePackedPointsBytes(q);
    }
    return bytes;
  }
  if (ann.type === 'signature') {
    if (Array.isArray(ann.points)) {
      for (const s of ann.points) bytes += estimatePackedPointsBytes(s);
    }
    bytes += (ann.svgData?.length ?? 0) * 2 + (ann.pngDataUrl?.length ?? 0) * 2;
    return bytes;
  }
  if (ann.type === 'stamp') {
    bytes += (ann.imageUrl?.length ?? 0) * 2 + (ann.svgData?.length ?? 0) * 2;
    return bytes;
  }
  if (ann.type === 'latex') {
    bytes += (ann.latex?.length ?? 0) * 2 + (ann.pngDataUrl?.length ?? 0) * 2;
    return bytes;
  }
  if (ann.type === 'text') {
    bytes += (ann.text?.length ?? 0) * 2;
    return bytes;
  }
  if (ann.type === 'link') {
    bytes +=
      (ann.label?.length ?? 0) * 2 +
      (ann.url?.length ?? 0) * 2 +
      (ann.customIconDataUrl?.length ?? 0) * 2;
    return bytes;
  }
  const pts = (ann as { points?: Point[] }).points;
  if (Array.isArray(pts)) bytes += estimatePackedPointsBytes(pts);
  return bytes;
}

export function estimateStickyNoteDeltaBytes(delta: StickyNoteDelta): number {
  let bytes =
    128 +
    estimatePlainRecordBytes(delta.metaForward) +
    estimatePlainRecordBytes(delta.metaBackward);
  bytes += (delta.strokesDelta.forwardOps.length + delta.strokesDelta.backwardOps.length) * 32;
  for (const s of delta.strokesDelta.added) bytes += estimateStoredStrokeBytes(s);
  for (const s of delta.strokesDelta.removed) bytes += estimateStoredStrokeBytes(s);
  bytes += (delta.itemsDelta.forwardOps.length + delta.itemsDelta.backwardOps.length) * 32;
  for (const it of delta.itemsDelta.added) bytes += estimateAnnotationBytes(it);
  for (const it of delta.itemsDelta.removed) bytes += estimateAnnotationBytes(it);
  return bytes;
}

export function estimateAnnotationFieldDeltaBytes(delta: AnnotationFieldDelta): number {
  let bytes =
    96 +
    estimatePlainRecordBytes(delta.forward) +
    estimatePlainRecordBytes(delta.backward);
  if (delta.pointsDelta) {
    if (delta.pointsDelta.kind === 'translate') {
      bytes += 32;
    } else {
      bytes +=
        estimatePackedPointsBytes(delta.pointsDelta.prev) +
        estimatePackedPointsBytes(delta.pointsDelta.next);
    }
  }
  return bytes;
}
