/**
 * Unified reader/writer codec, memory bounds, and chunked lossless compact
 * storage for Veditor native PDF annotation models (`/VEditorData`).
 *
 * - Small models (< 256 KiB JSON) remain UTF-16BE `PDFHexString` for backward
 *   compatibility with earlier Veditor versions.
 * - Large models (>= 256 KiB JSON) use indirect `FlateDecode` streams, and
 *   large handwritten sticky notes additionally partition strokes into
 *   content-addressed immutable chunk streams (`/VEditorChunks`) so small edits
 *   append only changed chunks instead of rewriting the full note history.
 * - Reader and writer enforce identical explicit memory bounds with zero
 *   silent truncation.
 */

import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream,
} from 'pdf-lib';
import { decodePdfText, encodePdfText } from './pdf-hex';
import type { Point, StickyNoteAnnotation, StickyNoteStroke } from './types';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const name = PDFName.of;

/** Models at or above this JSON length switch from inline hex to compressed indirect streams. */
export const COMPACT_STORAGE_THRESHOLD_CHARS = 256 * 1024;

/** Unified max decoded JSON character length for both reader and writer (16 MiB chars). */
export const MAX_ANNOTATION_MODEL_CHARS = 16 * 1024 * 1024;

/** Unified max decoded UTF-8 byte length for stream-backed models (24 MiB). */
export const MAX_ANNOTATION_MODEL_UTF8_BYTES = 24 * 1024 * 1024;

/** Unified max compressed stream byte budget per annotation (16 MiB). */
export const MAX_ANNOTATION_STREAM_BYTES = 16 * 1024 * 1024;

/** Maximum stroke chunks allowed in a chunked sticky note. */
export const MAX_ANNOTATION_CHUNKS = 2048;

/** Maximum total stroke points allowed in a single sticky note model. */
export const MAX_ANNOTATION_TOTAL_POINTS = 600_000;

/** Target points per immutable stroke chunk (keeps small edits to a few KiB). */
export const CHUNK_TARGET_POINTS = 1500;

/** Maximum individual strokes packed into one chunk. */
export const CHUNK_MAX_STROKES = 64;

/** Maximum points per stroke segment before splitting a giant single stroke across chunks. */
export const STROKE_SEGMENT_MAX_POINTS = 2000;

export class AnnotationModelLimitError extends Error {
  public readonly code = 'ANNOTATION_MODEL_LIMIT_EXCEEDED';
  public readonly fatal = true;

  constructor(message: string) {
    super(message);
    this.name = 'AnnotationModelLimitError';
  }
}

export function isAnnotationModelLimitError(err: unknown): err is AnnotationModelLimitError {
  return (
    err instanceof AnnotationModelLimitError ||
    (!!err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'ANNOTATION_MODEL_LIMIT_EXCEEDED')
  );
}

/**
 * Validates that every native annotation across pages stays within the unified
 * reader/writer memory bounds, throwing `AnnotationModelLimitError` explicitly
 * rather than allowing silent truncation or fallback into unreadable state.
 */
export function assertAnnotationsWithinModelLimits(
  annotationsByPage: Record<number, readonly unknown[]>
): void {
  for (const list of Object.values(annotationsByPage)) {
    if (!Array.isArray(list)) continue;
    for (const ann of list) {
      if (!isPlainRecord(ann)) continue;
      if (ann.type === 'sticky-note' && Array.isArray(ann.strokes)) {
        const sticky = ann as unknown as StickyNoteAnnotation;
        const { totalPoints } = estimateStickyNoteJsonChars(sticky);
        if (totalPoints > MAX_ANNOTATION_TOTAL_POINTS) {
          throw new AnnotationModelLimitError(
            `Sticky note ${sticky.id} has ${totalPoints} points, exceeding the maximum safe bound of ${MAX_ANNOTATION_TOTAL_POINTS} points.`
          );
        }
        const chunkPlans = partitionStickyNoteStrokes(sticky.strokes, sticky.textColor || '#3b2f1e');
        if (chunkPlans.length > MAX_ANNOTATION_CHUNKS) {
          throw new AnnotationModelLimitError(
            `Sticky note ${sticky.id} requires ${chunkPlans.length} chunks, exceeding the maximum of ${MAX_ANNOTATION_CHUNKS}.`
          );
        }
        const baseUtf8 = utf8Encoder.encode(JSON.stringify(stripUndefinedFields(ann, 'strokes'))).byteLength;
        let totalUtf8 = baseUtf8 + chunkPlans.length * 140;
        for (const plan of chunkPlans) {
          totalUtf8 += plan.utf8Bytes.byteLength;
          if (totalUtf8 > MAX_ANNOTATION_MODEL_UTF8_BYTES) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} exceeds the maximum safe model size (${MAX_ANNOTATION_MODEL_UTF8_BYTES} bytes).`
            );
          }
        }
      } else if (
        ann.type === 'text' ||
        ann.type === 'rectangle' ||
        ann.type === 'ellipse' ||
        ann.type === 'line' ||
        ann.type === 'arrow' ||
        ann.type === 'polygon' ||
        ann.type === 'freeform-shape' ||
        ann.type === 'stamp' ||
        (ann.type === 'highlighter' && Array.isArray(ann.quadPoints))
      ) {
        const json = JSON.stringify(ann);
        if (json.length > MAX_ANNOTATION_MODEL_CHARS) {
          throw new AnnotationModelLimitError(
            `Annotation ${String(ann.id ?? '')} exceeds the maximum safe model size (${MAX_ANNOTATION_MODEL_CHARS} chars).`
          );
        }
      }
    }
  }
}

export type StoredModelFormat = 'legacy-hex' | 'compact-model' | 'sticky-chunked';

export interface StoredChunkManifestEntry {
  /** Content hash of the canonical chunk JSON payload. */
  h: string;
  /** Optional hash of the chunk's expanded appearance Form XObject. */
  apH?: string;
  /** Index into `/VEditorChunkAPs` when `apH` is present. */
  apI?: number;
}

export interface DecodedStoredModel {
  data: unknown;
  format: StoredModelFormat;
  /** Content hash of the stored payload (for fast duplicate coalescing). */
  payloadHash: string;
  /** Existing chunk data refs keyed by chunk content hash (for incremental reuse). */
  chunkRefByHash?: Map<string, PDFRef>;
  /** Existing chunk AP Form XObject refs keyed by AP hash (for incremental reuse). */
  chunkApRefByHash?: Map<string, PDFRef>;
}

export interface StickyChunkRenderStroke {
  color: string;
  opacity?: number;
  strokeWidth: number;
  points: Point[];
}

export interface StickyChunkPlan {
  hash: string;
  json: string;
  utf8Bytes: Uint8Array;
  renderStrokes: StickyChunkRenderStroke[];
  /** Signature of the bridge point (if any) used to join a continued stroke cleanly. */
  bridgeSignature: string;
}

type PointFormat = 'xy' | 'xyp' | 'xy0' | 'xypt' | 'raw';

interface PackedStrokeEntry {
  /** Stroke metadata (all fields except `points`), absent on continuation segments (`c === 1`). */
  m?: Record<string, unknown>;
  /** 1 when continuing the previous stroke's `points` array. */
  c?: 1;
  /** Lossless point layout tag. */
  f: PointFormat;
  /** Constant pressure value when `f === 'xy'`. */
  pc?: number;
  /** Packed numeric coordinates or raw point array. */
  p: number[] | unknown[];
}

interface CompactModelEnvelope {
  v: 2;
  kind: 'model';
  model: unknown;
}

interface CompactStickyBaseEnvelope {
  v: 2;
  kind: 'sticky-chunked';
  base: Record<string, unknown>;
  chunks: StoredChunkManifestEntry[];
}

interface CompactStickyChunkEnvelope {
  v: 2;
  entries: PackedStrokeEntry[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Zero-allocation deep structural equality matching JSON value semantics
 * (ignores keys whose value is `undefined`, treats `-0` equal to `+0`).
 */
export function annotationsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) {
      if (!annotationsEqual(arrA[i], arrB[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in objA) {
    if (!Object.prototype.hasOwnProperty.call(objA, key)) continue;
    const valA = objA[key];
    if (valA === undefined) continue;
    countA++;
    const valB = objB[key];
    if (valB === undefined || !annotationsEqual(valA, valB)) return false;
  }
  let countB = 0;
  for (const key in objB) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) continue;
    if (objB[key] !== undefined) countB++;
  }
  return countA === countB;
}

/**
 * Fast synchronous 128-bit content hash over UTF-16 code units plus exact length.
 * Used for deterministic chunk deduplication and appearance XObject reuse.
 */
export function contentHash128(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x27d4eb2d);
    h3 = Math.imul((h3 ^ c) + ((h3 << 5) | (h3 >>> 27)), 0x165667b1);
    h4 = Math.imul(h4 ^ (c ^ (i >>> 1)), 0x85ebca6b);
  }
  h1 ^= h1 >>> 16; h1 = Math.imul(h1, 0x85ebca6b); h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16; h2 = Math.imul(h2, 0xc2b2ae35); h2 ^= h2 >>> 13;
  h3 ^= h3 >>> 16; h3 = Math.imul(h3, 0x85ebca6b); h3 ^= h3 >>> 13;
  h4 ^= h4 >>> 16; h4 = Math.imul(h4, 0xc2b2ae35); h4 ^= h4 >>> 13;
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h3 >>> 0).toString(16).padStart(8, '0') +
    (h4 >>> 0).toString(16).padStart(8, '0') +
    '_' + len.toString(36)
  );
}

interface InternalDecodeStream {
  eof: boolean;
  buffer: Uint8Array;
  bufferLength: number;
  readBlock: () => void;
}

/**
 * Bounded stream decoder that checks `bufferLength` after every DEFLATE block
 * so corrupt or adversarial zip-bomb streams fail immediately without OOM.
 */
export function decodePdfRawStreamBounded(
  rawStream: PDFRawStream,
  maxOutputBytes: number,
  maxCompressedBytes: number = MAX_ANNOTATION_STREAM_BYTES
): Uint8Array {
  if (rawStream.contents.byteLength > maxCompressedBytes) {
    throw new AnnotationModelLimitError(
      `Annotation stream exceeds compressed size bound (${maxCompressedBytes} bytes)`
    );
  }
  const hasFilter = rawStream.dict.get(name('Filter')) !== undefined;
  if (!hasFilter) {
    if (rawStream.contents.byteLength > maxOutputBytes) {
      throw new AnnotationModelLimitError(
        `Annotation stream exceeds decoded size bound (${maxOutputBytes} bytes)`
      );
    }
    return rawStream.contents;
  }
  const decoded = decodePDFRawStream(rawStream) as unknown as Partial<InternalDecodeStream> & { decode?: () => Uint8Array };
  if (typeof decoded.readBlock === 'function') {
    while (!decoded.eof) {
      decoded.readBlock();
      if ((decoded.bufferLength ?? 0) > maxOutputBytes) {
        throw new AnnotationModelLimitError(
          `Annotation stream exceeds decoded size bound (${maxOutputBytes} bytes)`
        );
      }
    }
    const len = decoded.bufferLength ?? 0;
    if (len > maxOutputBytes) {
      throw new AnnotationModelLimitError(
        `Annotation stream exceeds decoded size bound (${maxOutputBytes} bytes)`
      );
    }
    return decoded.buffer!.subarray(0, len);
  }
  const out = decoded.decode ? decoded.decode() : rawStream.contents;
  if (out.byteLength > maxOutputBytes) {
    throw new AnnotationModelLimitError(
      `Annotation stream exceeds decoded size bound (${maxOutputBytes} bytes)`
    );
  }
  return out;
}

function packPointSlice(points: Point[]): { f: PointFormat; p: number[] | unknown[]; pc?: number } {
  const len = points.length;
  if (len === 0) return { f: 'raw', p: [] };

  let mode: 'init' | 'xy0' | 'xyp' | 'xypt' | 'raw' = 'init';
  let constPressure: number | null = null;
  let pressureConsistent = true;

  for (let i = 0; i < len; i++) {
    const pt = points[i] as unknown as Record<string, unknown>;
    if (!isPlainRecord(pt) || !isFiniteNumber(pt.x) || !isFiniteNumber(pt.y)) {
      mode = 'raw';
      break;
    }
    let definedCount = 0;
    let hasPressure = false;
    let hasTime = false;
    let hasOther = false;
    for (const k in pt) {
      if (!Object.prototype.hasOwnProperty.call(pt, k)) continue;
      if (pt[k] === undefined) continue;
      definedCount++;
      if (k === 'x' || k === 'y') continue;
      if (k === 'pressure' && isFiniteNumber(pt[k])) {
        hasPressure = true;
      } else if (k === 'time' && isFiniteNumber(pt[k])) {
        hasTime = true;
      } else {
        hasOther = true;
        break;
      }
    }
    if (hasOther) {
      mode = 'raw';
      break;
    }
    const ptMode: 'xy0' | 'xyp' | 'xypt' | 'raw' =
      definedCount === 2 ? 'xy0'
      : definedCount === 3 && hasPressure ? 'xyp'
      : definedCount === 4 && hasPressure && hasTime ? 'xypt'
      : 'raw';
    if (ptMode === 'raw') {
      mode = 'raw';
      break;
    }
    if (mode === 'init') {
      mode = ptMode;
    } else if (mode !== ptMode) {
      mode = 'raw';
      break;
    }
    if (ptMode === 'xyp') {
      const pr = (pt.pressure as number) === 0 ? 0 : (pt.pressure as number);
      if (constPressure === null) {
        constPressure = pr;
      } else if (constPressure !== pr) {
        pressureConsistent = false;
      }
    }
  }

  if (mode === 'xyp' && pressureConsistent && constPressure !== null) {
    const flat = new Array<number>(len * 2);
    for (let i = 0, j = 0; i < len; i++, j += 2) {
      flat[j] = points[i].x;
      flat[j + 1] = points[i].y;
    }
    return { f: 'xy', pc: constPressure, p: flat };
  }
  if (mode === 'xyp') {
    const flat = new Array<number>(len * 3);
    for (let i = 0, j = 0; i < len; i++, j += 3) {
      flat[j] = points[i].x;
      flat[j + 1] = points[i].y;
      flat[j + 2] = points[i].pressure as number;
    }
    return { f: 'xyp', p: flat };
  }
  if (mode === 'xy0') {
    const flat = new Array<number>(len * 2);
    for (let i = 0, j = 0; i < len; i++, j += 2) {
      flat[j] = points[i].x;
      flat[j + 1] = points[i].y;
    }
    return { f: 'xy0', p: flat };
  }
  if (mode === 'xypt') {
    const flat = new Array<number>(len * 4);
    for (let i = 0, j = 0; i < len; i++, j += 4) {
      flat[j] = points[i].x;
      flat[j + 1] = points[i].y;
      flat[j + 2] = points[i].pressure as number;
      flat[j + 3] = points[i].time as number;
    }
    return { f: 'xypt', p: flat };
  }
  return { f: 'raw', p: points };
}

function unpackPointSlice(entry: PackedStrokeEntry): Point[] {
  const { f, p } = entry;
  if (!Array.isArray(p)) throw new Error('Invalid packed stroke points');
  if (f === 'xy') {
    if (!isFiniteNumber(entry.pc) || (p.length & 1) !== 0) throw new Error('Invalid xy packed points');
    const out = new Array<Point>(p.length >>> 1);
    const pc = entry.pc;
    for (let i = 0, j = 0; i < p.length; i += 2, j++) {
      const x = p[i];
      const y = p[i + 1];
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) throw new Error('Invalid packed point number');
      out[j] = { x, y, pressure: pc };
    }
    return out;
  }
  if (f === 'xyp') {
    if (p.length % 3 !== 0) throw new Error('Invalid xyp packed points');
    const out = new Array<Point>(p.length / 3);
    for (let i = 0, j = 0; i < p.length; i += 3, j++) {
      const x = p[i];
      const y = p[i + 1];
      const pressure = p[i + 2];
      if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(pressure)) {
        throw new Error('Invalid packed point number');
      }
      out[j] = { x, y, pressure };
    }
    return out;
  }
  if (f === 'xy0') {
    if ((p.length & 1) !== 0) throw new Error('Invalid xy0 packed points');
    const out = new Array<Point>(p.length >>> 1);
    for (let i = 0, j = 0; i < p.length; i += 2, j++) {
      const x = p[i];
      const y = p[i + 1];
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) throw new Error('Invalid packed point number');
      out[j] = { x, y };
    }
    return out;
  }
  if (f === 'xypt') {
    if ((p.length & 3) !== 0) throw new Error('Invalid xypt packed points');
    const out = new Array<Point>(p.length >>> 2);
    for (let i = 0, j = 0; i < p.length; i += 4, j++) {
      const x = p[i];
      const y = p[i + 1];
      const pressure = p[i + 2];
      const time = p[i + 3];
      if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(pressure) || !isFiniteNumber(time)) {
        throw new Error('Invalid packed point number');
      }
      out[j] = { x, y, pressure, time };
    }
    return out;
  }
  if (f === 'raw') {
    return p as Point[];
  }
  throw new Error('Unsupported packed stroke format');
}

function stripUndefinedFields(obj: Record<string, unknown>, omitKey?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (k === omitKey) continue;
    const v = obj[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Deterministically partitions a sticky note's strokes into immutable chunks.
 * Appending new strokes OR appending points to the final stroke keeps all
 * earlier chunks byte-identical so their PDF streams can be reused untouched.
 */
export function partitionStickyNoteStrokes(
  strokes: readonly StickyNoteStroke[],
  fallbackColor: string
): StickyChunkPlan[] {
  const chunks: StickyChunkPlan[] = [];
  let currentEntries: PackedStrokeEntry[] = [];
  let currentRender: StickyChunkRenderStroke[] = [];
  let currentBridgeParts: string[] = [];
  let currentPoints = 0;

  const flushChunk = () => {
    if (currentEntries.length === 0) return;
    const envelope: CompactStickyChunkEnvelope = { v: 2, entries: currentEntries };
    const json = JSON.stringify(envelope);
    const utf8Bytes = utf8Encoder.encode(json);
    chunks.push({
      hash: contentHash128(json),
      json,
      utf8Bytes,
      renderStrokes: currentRender,
      bridgeSignature: currentBridgeParts.join('|'),
    });
    currentEntries = [];
    currentRender = [];
    currentBridgeParts = [];
    currentPoints = 0;
  };

  for (let sIdx = 0; sIdx < strokes.length; sIdx++) {
    const stroke = strokes[sIdx];
    const pts = stroke.points ?? [];
    const meta = stripUndefinedFields(stroke as unknown as Record<string, unknown>, 'points');
    const renderColor = stroke.color || fallbackColor || '#3b2f1e';
    const renderWidth = stroke.strokeWidth || 2;
    const renderOpacity = stroke.opacity;

    if (pts.length <= STROKE_SEGMENT_MAX_POINTS) {
      if (
        currentEntries.length > 0 &&
        (currentPoints + pts.length > CHUNK_TARGET_POINTS || currentEntries.length >= CHUNK_MAX_STROKES)
      ) {
        flushChunk();
      }
      const packed = packPointSlice(pts);
      currentEntries.push({ m: meta, ...packed });
      if (pts.length >= 2) {
        currentRender.push({ color: renderColor, opacity: renderOpacity, strokeWidth: renderWidth, points: pts });
      }
      currentPoints += pts.length;
      if (currentPoints >= CHUNK_TARGET_POINTS || currentEntries.length >= CHUNK_MAX_STROKES) {
        flushChunk();
      }
    } else {
      // Split a giant single stroke into fixed-size immutable segments so extending it
      // only touches the final trailing segment.
      if (currentEntries.length > 0) flushChunk();
      for (let off = 0; off < pts.length; off += STROKE_SEGMENT_MAX_POINTS) {
        const end = Math.min(pts.length, off + STROKE_SEGMENT_MAX_POINTS);
        const slice = pts.slice(off, end);
        const packed = packPointSlice(slice);
        if (off === 0) {
          currentEntries.push({ m: meta, ...packed });
          if (slice.length >= 2) {
            currentRender.push({ color: renderColor, opacity: renderOpacity, strokeWidth: renderWidth, points: slice });
          }
        } else {
          currentEntries.push({ c: 1, ...packed });
          const prevPt = pts[off - 1];
          const bridged = [prevPt, ...slice];
          currentBridgeParts.push(`${prevPt.x},${prevPt.y},${renderColor},${renderWidth},${renderOpacity ?? 1}`);
          if (bridged.length >= 2) {
            currentRender.push({ color: renderColor, opacity: renderOpacity, strokeWidth: renderWidth, points: bridged });
          }
        }
        currentPoints += slice.length;
        if (end < pts.length || currentPoints >= CHUNK_TARGET_POINTS) {
          flushChunk();
        }
      }
    }
  }
  flushChunk();
  return chunks;
}

function estimateStickyNoteJsonChars(ann: StickyNoteAnnotation): { totalPoints: number; approxJsonChars: number } {
  let totalPoints = 0;
  for (let i = 0; i < ann.strokes.length; i++) {
    const pts = ann.strokes[i]?.points;
    if (Array.isArray(pts)) totalPoints += pts.length;
  }
  // Rough lower bound for standard JSON representation (~32 chars/point) plus text/items.
  const textLen = typeof ann.text === 'string' ? ann.text.length : 0;
  const approxJsonChars = 512 + textLen + totalPoints * 32 + ann.strokes.length * 140;
  return { totalPoints, approxJsonChars };
}

function getLookup(dict: PDFDict, key: string): PDFObject | undefined {
  return dict.context.lookup(dict.get(name(key)));
}

/**
 * Decodes `/VEditorData` (legacy hex/string, compact model stream, or chunked
 * sticky-note streams) while enforcing unified memory bounds.
 */
export function decodeStoredAnnotationModel(dict: PDFDict): DecodedStoredModel {
  const storedRaw = dict.get(name('VEditorData'));
  const stored = dict.context.lookup(storedRaw);
  if (stored === undefined) {
    throw new Error('Missing VEditorData');
  }

  // Legacy inline or indirect PDFHexString / PDFString format
  if (stored instanceof PDFHexString || stored instanceof PDFString) {
    const json = decodePdfText(stored, MAX_ANNOTATION_MODEL_CHARS);
    if (!json || json.length > MAX_ANNOTATION_MODEL_CHARS) {
      throw new AnnotationModelLimitError('Stored annotation model exceeds maximum length');
    }
    const data: unknown = JSON.parse(json);
    if (isPlainRecord(data) && data.type === 'sticky-note' && Array.isArray(data.strokes)) {
      let totalPoints = 0;
      for (const s of data.strokes) {
        if (isPlainRecord(s) && Array.isArray(s.points)) {
          totalPoints += s.points.length;
          if (totalPoints > MAX_ANNOTATION_TOTAL_POINTS) {
            throw new AnnotationModelLimitError('Sticky note exceeds maximum point count');
          }
        }
      }
    }
    return {
      data,
      format: 'legacy-hex',
      payloadHash: contentHash128(json),
    };
  }

  // Compact indirect FlateDecode stream format (v2)
  if (!(stored instanceof PDFRawStream)) {
    throw new Error('Unsupported VEditorData object type');
  }

  let totalCompressed = stored.contents.byteLength;
  if (totalCompressed > MAX_ANNOTATION_STREAM_BYTES) {
    throw new AnnotationModelLimitError('Stored annotation stream exceeds compressed size bound');
  }
  const baseBytes = decodePdfRawStreamBounded(stored, MAX_ANNOTATION_MODEL_UTF8_BYTES, MAX_ANNOTATION_STREAM_BYTES);
  let totalDecompressed = baseBytes.byteLength;
  const baseJson = utf8Decoder.decode(baseBytes);
  if (!baseJson || baseJson.length > MAX_ANNOTATION_MODEL_CHARS) {
    throw new AnnotationModelLimitError('Stored annotation model exceeds character limit');
  }

  const envelope: unknown = JSON.parse(baseJson);
  if (!isPlainRecord(envelope) || envelope.v !== 2) {
    throw new Error('Unsupported compact annotation envelope');
  }

  if (envelope.kind === 'model') {
    const model = (envelope as unknown as CompactModelEnvelope).model;
    return {
      data: model,
      format: 'compact-model',
      payloadHash: contentHash128(baseJson),
    };
  }

  if (envelope.kind !== 'sticky-chunked') {
    throw new Error('Unsupported compact annotation kind');
  }

  const stickyEnv = envelope as unknown as CompactStickyBaseEnvelope;
  if (!isPlainRecord(stickyEnv.base) || !Array.isArray(stickyEnv.chunks)) {
    throw new Error('Malformed chunked sticky note envelope');
  }
  if (stickyEnv.chunks.length > MAX_ANNOTATION_CHUNKS) {
    throw new AnnotationModelLimitError('Sticky note exceeds maximum chunk count');
  }

  const chunksObj = getLookup(dict, 'VEditorChunks');
  const chunkRefsArray = chunksObj instanceof PDFArray ? chunksObj : undefined;
  if (stickyEnv.chunks.length > 0 && (!chunkRefsArray || chunkRefsArray.size() !== stickyEnv.chunks.length)) {
    throw new Error('Mismatched VEditorChunks array length');
  }

  const chunkRefByHash = new Map<string, PDFRef>();
  const chunkApRefByHash = new Map<string, PDFRef>();

  const apRefsObj = getLookup(dict, 'VEditorChunkAPs');
  const apRefsArray = apRefsObj instanceof PDFArray ? apRefsObj : undefined;

  const strokes: StickyNoteStroke[] = [];
  let totalPoints = 0;

  for (let i = 0; i < stickyEnv.chunks.length; i++) {
    const manifestEntry = stickyEnv.chunks[i];
    if (!isPlainRecord(manifestEntry) || typeof manifestEntry.h !== 'string' || !manifestEntry.h) {
      throw new Error('Invalid sticky chunk manifest entry');
    }

    const rawChunkRef = chunkRefsArray!.get(i);
    const chunkObj = dict.context.lookup(rawChunkRef);
    if (!(chunkObj instanceof PDFRawStream)) {
      throw new Error('Missing sticky note chunk stream');
    }

    totalCompressed += chunkObj.contents.byteLength;
    if (totalCompressed > MAX_ANNOTATION_STREAM_BYTES) {
      throw new AnnotationModelLimitError('Sticky note chunks exceed compressed size bound');
    }

    const remainingUtf8 = MAX_ANNOTATION_MODEL_UTF8_BYTES - totalDecompressed;
    if (remainingUtf8 <= 0) {
      throw new AnnotationModelLimitError('Sticky note chunks exceed decoded size bound');
    }
    const chunkBytes = decodePdfRawStreamBounded(chunkObj, remainingUtf8, MAX_ANNOTATION_STREAM_BYTES);
    totalDecompressed += chunkBytes.byteLength;
    if (totalDecompressed > MAX_ANNOTATION_MODEL_UTF8_BYTES) {
      throw new AnnotationModelLimitError('Sticky note chunks exceed decoded size bound');
    }

    const chunkJson = utf8Decoder.decode(chunkBytes);
    if (contentHash128(chunkJson) !== manifestEntry.h) {
      throw new Error('Sticky note chunk checksum mismatch');
    }

    const chunkEnv: unknown = JSON.parse(chunkJson);
    if (!isPlainRecord(chunkEnv) || chunkEnv.v !== 2 || !Array.isArray(chunkEnv.entries)) {
      throw new Error('Malformed sticky note chunk payload');
    }

    for (const rawEntry of chunkEnv.entries) {
      if (!isPlainRecord(rawEntry)) throw new Error('Invalid packed stroke entry');
      const entry = rawEntry as unknown as PackedStrokeEntry;
      const pts = unpackPointSlice(entry);
      totalPoints += pts.length;
      if (totalPoints > MAX_ANNOTATION_TOTAL_POINTS) {
        throw new AnnotationModelLimitError('Sticky note exceeds maximum point count');
      }
      if (entry.c === 1) {
        if (strokes.length === 0) throw new Error('Orphan continuation stroke segment');
        const target = strokes[strokes.length - 1].points;
        for (let k = 0; k < pts.length; k++) target.push(pts[k] as StickyNoteStroke['points'][number]);
      } else {
        if (!isPlainRecord(entry.m)) throw new Error('Missing stroke metadata');
        strokes.push({ ...(entry.m as unknown as StickyNoteStroke), points: pts as StickyNoteStroke['points'] });
      }
    }

    if (rawChunkRef instanceof PDFRef) {
      chunkRefByHash.set(manifestEntry.h, rawChunkRef);
    }
    if (
      apRefsArray &&
      typeof manifestEntry.apH === 'string' &&
      manifestEntry.apH &&
      typeof manifestEntry.apI === 'number' &&
      Number.isInteger(manifestEntry.apI) &&
      manifestEntry.apI >= 0 &&
      manifestEntry.apI < apRefsArray.size()
    ) {
      const apRef = apRefsArray.get(manifestEntry.apI);
      if (apRef instanceof PDFRef) {
        chunkApRefByHash.set(manifestEntry.apH, apRef);
      }
    }
  }

  const reconstructed = { ...stickyEnv.base, strokes };
  return {
    data: reconstructed,
    format: 'sticky-chunked',
    payloadHash: contentHash128(baseJson),
    chunkRefByHash,
    chunkApRefByHash,
  };
}

export interface EncodeModelResult {
  format: StoredModelFormat;
  /** Non-empty only for `sticky-chunked` notes. */
  chunkPlans?: StickyChunkPlan[];
  /** Existing chunk AP refs available for reuse when building expanded `/AP`. */
  reusableChunkApRefs?: Map<string, PDFRef>;
  /** Finalizer to store chunk AP refs/hashes onto the base manifest once `/AP` is built. */
  finalizeChunkManifest?: (apEntries: Array<{ hash: string; ref: PDFRef } | null>) => void;
}

/**
 * Encodes an annotation model into `/VEditorData` (and `/VEditorChunks` for large
 * handwritten sticky notes), enforcing the exact same bounds as the reader and
 * verifying round-trip decodability for newly written compact payloads.
 */
export function encodeStoredAnnotationModel(
  ctx: PDFContext,
  dict: PDFDict,
  ann: Record<string, unknown>,
  originalStorage?: DecodedStoredModel,
  options?: { deferBaseWrite?: boolean }
): EncodeModelResult {
  const isStickyWithStrokes =
    ann.type === 'sticky-note' &&
    Array.isArray(ann.strokes) &&
    ann.strokes.length > 0;

  if (isStickyWithStrokes) {
    const sticky = ann as unknown as StickyNoteAnnotation;
    const { totalPoints, approxJsonChars } = estimateStickyNoteJsonChars(sticky);
    if (totalPoints > MAX_ANNOTATION_TOTAL_POINTS) {
      throw new AnnotationModelLimitError(
        `Sticky note ${sticky.id} has ${totalPoints} points, exceeding the maximum safe bound of ${MAX_ANNOTATION_TOTAL_POINTS} points.`
      );
    }

    // Fast path for large handwritten sticky notes: avoid allocating one monolithic JSON string.
    if (approxJsonChars >= COMPACT_STORAGE_THRESHOLD_CHARS) {
      const base = stripUndefinedFields(ann, 'strokes');
      const baseProbeJson = JSON.stringify(base);
      const exactTotalPoints = totalPoints;
      // Check if true legacy JSON would actually be below threshold (e.g. very short coordinates).
      const shouldUseCompact =
        baseProbeJson.length + exactTotalPoints * 26 >= COMPACT_STORAGE_THRESHOLD_CHARS ||
        JSON.stringify(ann).length >= COMPACT_STORAGE_THRESHOLD_CHARS;

      if (shouldUseCompact) {
        const chunkPlans = partitionStickyNoteStrokes(sticky.strokes, sticky.textColor || '#3b2f1e');
        if (chunkPlans.length > MAX_ANNOTATION_CHUNKS) {
          throw new AnnotationModelLimitError(
            `Sticky note ${sticky.id} requires ${chunkPlans.length} chunks, exceeding the maximum of ${MAX_ANNOTATION_CHUNKS}.`
          );
        }

        const existingChunks = originalStorage?.chunkRefByHash;
        const chunkRefs: PDFRef[] = [];
        let totalDecompressed = utf8Encoder.encode(baseProbeJson).byteLength + chunkPlans.length * 140;
        let totalCompressed = 0;

        for (const plan of chunkPlans) {
          totalDecompressed += plan.utf8Bytes.byteLength;
          if (totalDecompressed > MAX_ANNOTATION_MODEL_UTF8_BYTES) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} exceeds the maximum safe model size (${MAX_ANNOTATION_MODEL_UTF8_BYTES} bytes).`
            );
          }

          const reusedRef = existingChunks?.get(plan.hash);
          const reusedObj = reusedRef ? ctx.lookup(reusedRef) : undefined;
          if (reusedRef && reusedObj instanceof PDFRawStream) {
            totalCompressed += reusedObj.contents.byteLength;
            chunkRefs.push(reusedRef);
          } else {
            const stream = ctx.flateStream(plan.utf8Bytes, {
              Type: 'VEditorChunk',
              VEditorHash: PDFString.of(plan.hash),
            });
            totalCompressed += stream.contents.byteLength;
            chunkRefs.push(ctx.register(stream));
          }
          if (totalCompressed > MAX_ANNOTATION_STREAM_BYTES) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} exceeds the maximum compressed stream bound (${MAX_ANNOTATION_STREAM_BYTES} bytes).`
            );
          }
        }

        dict.set(name('VEditorChunks'), ctx.obj(chunkRefs));

        const writeBaseStream = (apEntries?: Array<{ hash: string; ref: PDFRef } | null>) => {
          const apRefs: PDFRef[] = [];
          const manifest: StoredChunkManifestEntry[] = chunkPlans.map((plan, idx) => {
            const ap = apEntries?.[idx] ?? null;
            if (ap) {
              const apIndex = apRefs.length;
              apRefs.push(ap.ref);
              return { h: plan.hash, apH: ap.hash, apI: apIndex };
            }
            return { h: plan.hash };
          });

          if (apRefs.length > 0) {
            dict.set(name('VEditorChunkAPs'), ctx.obj(apRefs));
          } else {
            dict.delete(name('VEditorChunkAPs'));
          }

          const baseEnvelope: CompactStickyBaseEnvelope = {
            v: 2,
            kind: 'sticky-chunked',
            base,
            chunks: manifest,
          };
          const baseJson = JSON.stringify(baseEnvelope);
          const baseUtf8 = utf8Encoder.encode(baseJson);
          if (baseJson.length > MAX_ANNOTATION_MODEL_CHARS) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} metadata exceeds the maximum safe model size.`
            );
          }
          const finalDecompressed = baseUtf8.byteLength + chunkPlans.reduce((sum, p) => sum + p.utf8Bytes.byteLength, 0);
          if (finalDecompressed > MAX_ANNOTATION_MODEL_UTF8_BYTES) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} exceeds the maximum safe model size (${MAX_ANNOTATION_MODEL_UTF8_BYTES} bytes).`
            );
          }
          const baseStream = ctx.flateStream(baseUtf8, {
            Type: 'VEditorData',
            VEditorFormat: 'sticky-chunked',
            VEditorHash: PDFString.of(contentHash128(baseJson)),
          });
          if (totalCompressed + baseStream.contents.byteLength > MAX_ANNOTATION_STREAM_BYTES) {
            throw new AnnotationModelLimitError(
              `Sticky note ${sticky.id} exceeds the maximum compressed stream bound (${MAX_ANNOTATION_STREAM_BYTES} bytes).`
            );
          }
          dict.set(name('VEditorData'), ctx.register(baseStream));
        };

        if (!options?.deferBaseWrite) {
          writeBaseStream();
        }

        return {
          format: 'sticky-chunked',
          chunkPlans,
          reusableChunkApRefs: originalStorage?.chunkApRefByHash,
          finalizeChunkManifest: writeBaseStream,
        };
      }
    }
  }

  // Standard serialization path for non-chunked annotations
  const json = JSON.stringify(ann);
  if (json.length > MAX_ANNOTATION_MODEL_CHARS) {
    throw new AnnotationModelLimitError(
      `Annotation ${String(ann.id ?? '')} exceeds the maximum safe model size (${MAX_ANNOTATION_MODEL_CHARS} chars).`
    );
  }

  dict.delete(name('VEditorChunks'));
  dict.delete(name('VEditorChunkAPs'));

  if (json.length < COMPACT_STORAGE_THRESHOLD_CHARS) {
    dict.set(name('VEditorData'), encodePdfText(json));
    return { format: 'legacy-hex' };
  }

  const envelope: CompactModelEnvelope = { v: 2, kind: 'model', model: ann };
  const payloadJson = JSON.stringify(envelope);
  const payloadUtf8 = utf8Encoder.encode(payloadJson);
  if (payloadJson.length > MAX_ANNOTATION_MODEL_CHARS || payloadUtf8.byteLength > MAX_ANNOTATION_MODEL_UTF8_BYTES) {
    throw new AnnotationModelLimitError(
      `Annotation ${String(ann.id ?? '')} exceeds the maximum safe model size.`
    );
  }
  const stream = ctx.flateStream(payloadUtf8, {
    Type: 'VEditorData',
    VEditorFormat: 'compact-model',
    VEditorHash: PDFString.of(contentHash128(payloadJson)),
  });
  if (stream.contents.byteLength > MAX_ANNOTATION_STREAM_BYTES) {
    throw new AnnotationModelLimitError(
      `Annotation ${String(ann.id ?? '')} exceeds the maximum compressed stream bound.`
    );
  }
  dict.set(name('VEditorData'), ctx.register(stream));
  return { format: 'compact-model' };
}

/**
 * Checks whether two editor-owned annotation dictionaries carry identical
 * stored model payloads, supporting legacy hex, compact streams, and mixed copies.
 */
export function areStoredModelsIdentical(dictA: PDFDict, dictB: PDFDict, decodedA?: DecodedStoredModel): boolean {
  const rawA = getLookup(dictA, 'VEditorData');
  const rawB = getLookup(dictB, 'VEditorData');
  if (rawA === undefined || rawB === undefined) return false;

  // Fast path: two legacy hex strings
  if (rawA instanceof PDFHexString && rawB instanceof PDFHexString) {
    return rawA.asString() === rawB.asString();
  }

  // Fast path: two compact streams with identical raw contents and chunk refs/hashes
  if (rawA instanceof PDFRawStream && rawB instanceof PDFRawStream) {
    const hashA = rawA.dict.lookupMaybe(name('VEditorHash'), PDFString)?.decodeText();
    const hashB = rawB.dict.lookupMaybe(name('VEditorHash'), PDFString)?.decodeText();
    if (hashA && hashB && hashA === hashB && rawA.contents.byteLength === rawB.contents.byteLength) {
      let bytesMatch = true;
      for (let i = 0; i < rawA.contents.byteLength; i++) {
        if (rawA.contents[i] !== rawB.contents[i]) {
          bytesMatch = false;
          break;
        }
      }
      if (bytesMatch) {
        const chunksA = getLookup(dictA, 'VEditorChunks');
        const chunksB = getLookup(dictB, 'VEditorChunks');
        if (chunksA === undefined && chunksB === undefined) return true;
        if (chunksA instanceof PDFArray && chunksB instanceof PDFArray && chunksA.size() === chunksB.size()) {
          let chunksMatch = true;
          for (let i = 0; i < chunksA.size(); i++) {
            const cA = dictA.context.lookup(chunksA.get(i));
            const cB = dictB.context.lookup(chunksB.get(i));
            if (!(cA instanceof PDFRawStream) || !(cB instanceof PDFRawStream)) {
              chunksMatch = false;
              break;
            }
            const chA = cA.dict.lookupMaybe(name('VEditorHash'), PDFString)?.decodeText();
            const chB = cB.dict.lookupMaybe(name('VEditorHash'), PDFString)?.decodeText();
            if (!chA || chA !== chB) {
              chunksMatch = false;
              break;
            }
          }
          if (chunksMatch) return true;
        }
      }
    }
  }

  // General fallback: decode both and compare structurally (handles legacy + compact duplicates)
  try {
    const modelA = decodedA ?? decodeStoredAnnotationModel(dictA);
    const modelB = decodeStoredAnnotationModel(dictB);
    return annotationsEqual(modelA.data, modelB.data);
  } catch {
    return false;
  }
}
