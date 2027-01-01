/**
 * Core PDF Engine powered by Mozilla PDF.js
 * High-performance, offline-first PDF rendering and parsing.
 */

import { viewBudget } from './view-memory';
import { decodePdfText } from './pdf-hex';
import * as pdfjsLib from 'pdfjs-dist';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFStream,
  PDFString
} from 'pdf-lib';
import { indexPdfForDisplay } from '../io/pdf-incremental';
import { removeFormulaStreams } from './pdf-formula';
import { importNativeAnnotations, importAndStripNativeAnnotations } from './native-annotations';
import { Annotation, PageInfo, PDFBookmarkItem, PDFLinkItem, PenAnnotation, HighlighterAnnotation, StrokePoint, UserBookmarkItem } from './types';
import { pdfResourceOptions, resolveAssetUrl } from './pdf-assets';
import { isElectron } from './platform';
import { store } from './store';
import {
  drawWithReadingTint,
  isDarkReadingTint,
  normalizeReadingTint,
  resolveActiveReadingTint,
  type ReadingTintMode,
} from './reading-tint';
import {
  ADAPTIVE_CANVAS_MAX_DIMENSION,
  ADAPTIVE_CANVAS_MAX_PIXELS,
  classifyHeavyPdfDocument,
  computePageTilePlan,
  computeSafeTargetRasterSize,
  resolveAdaptiveCanvasDpr,
  resolveRenderDpr
} from '../utils/dpi';
import {
  stripNativeInkAnnotations,
  inkNamesByReference,
  extractNativeInkToolMap,
  extractNativeInkMetaMap,
  bytesMayContainInkAnnotations
} from './native-ink';
import { extractPageTextLayout, getTextRangeRects, PageTextLayout } from './pdf-text-layout';
import pdfWorkerAssetUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

const SCROLL_PREVIEW_EDGE = viewBudget.bitmapScale < 1 ? 384 : 640;
const EVICTED_PREVIEW_EDGE = 260;

/** Backing-store multiplier over CSS pixels for the current target DPI. */
function effectiveDpr(): number {
  try {
    return resolveRenderDpr(store.appSettings.targetDPI);
  } catch (_) {
    return resolveRenderDpr();
  }
}

function bytesMatchAsciiAt(bytes: Uint8Array, offset: number, token: string): boolean {
  if (offset + token.length > bytes.length) return false;
  for (let i = 0; i < token.length; i++) {
    if (bytes[offset + i] !== token.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Fast zero-allocation linear scan to classify whether a PDF may contain
 * annotations (`/Annots`), forms (`/AcroForm`), ink (`/Ink`), `VEditor` catalog state,
 * or only compressed object streams (`/ObjStm`) that could hide them.
 */
export function classifyPdfAnnotationScan(bytes: Uint8Array): 'direct' | 'objstm-only' | 'none' {
  let sawObjStm = false;
  for (let i = bytes.indexOf(0x2f); i !== -1; i = bytes.indexOf(0x2f, i + 1)) {
    const next = bytes[i + 1];
    if (next === 0x41 && (bytesMatchAsciiAt(bytes, i, '/Annots') || bytesMatchAsciiAt(bytes, i, '/AcroForm'))) {
      return 'direct';
    }
    if (next === 0x49 && bytesMatchAsciiAt(bytes, i, '/Ink')) return 'direct';
    if (!sawObjStm && next === 0x4f && bytesMatchAsciiAt(bytes, i, '/ObjStm')) sawObjStm = true;
  }
  for (let i = bytes.indexOf(0x56); i !== -1; i = bytes.indexOf(0x56, i + 1)) {
    if (bytes[i + 1] === 0x45 && bytesMatchAsciiAt(bytes, i, 'VEditor')) return 'direct';
  }
  return sawObjStm ? 'objstm-only' : 'none';
}

/**
 * Fast zero-allocation linear scan to detect whether a PDF may contain
 * annotations (`/Annots`), forms (`/AcroForm`), `VEditor` catalog state,
 * or compressed object streams (`/ObjStm`) that could hide them.
 */
export function bytesMayContainAnnotationsOrVEditorState(bytes: Uint8Array): boolean {
  return classifyPdfAnnotationScan(bytes) !== 'none';
}

const EDITABLE_PDFLIB_SLASH_TOKENS = [
  '/Ink',
  '/AcroForm',
  '/Highlight',
  '/Underline',
  '/StrikeOut',
  '/Squiggly',
  '/FreeText',
  '/Stamp',
  '/Square',
  '/Circle',
  '/Polygon',
  '/PolyLine',
  '/Caret'
] as const;

const editableByInitial: string[][] = [];
for (const token of EDITABLE_PDFLIB_SLASH_TOKENS) {
  (editableByInitial[token.charCodeAt(1)] ??= []).push(token);
}

/**
 * Fast zero-allocation scan for actual editable annotation/form/VEditor state.
 * Unlike `classifyPdfAnnotationScan`, ignores generic `/Annots` (such as internal
 * TOC `/Link`s) so multi-hundred-MB textbooks skip full-file `pdf-lib` parsing.
 */
export function bytesMayContainEditablePdfLibState(bytes: Uint8Array): boolean {
  // Let the runtime skip runs of binary image data in native code.
  for (let i = bytes.indexOf(0x56); i !== -1; i = bytes.indexOf(0x56, i + 1)) {
    if (bytes[i + 1] === 0x45 && bytesMatchAsciiAt(bytes, i, 'VEditor')) return true;
  }
  for (let i = bytes.indexOf(0x2f); i !== -1; i = bytes.indexOf(0x2f, i + 1)) {
    const candidates = editableByInitial[bytes[i + 1]];
    if (!candidates) continue;
    for (const token of candidates) {
      if (bytesMatchAsciiAt(bytes, i, token)) return true;
    }
  }
  return false;
}

// Limit main-thread scan time without cloning the PDF. Overlap slices so
// names spanning a boundary are still detected.
export async function scanLargePdf(bytes: Uint8Array): Promise<boolean> {
  const block = 4 * 1024 * 1024;
  const overlap = Math.max(...EDITABLE_PDFLIB_SLASH_TOKENS.map(token => token.length));
  let lastYield = performance.now();
  for (let offset = 0; offset < bytes.length; offset += block) {
    if (performance.now() - lastYield >= 6) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
    if (bytesMayContainEditablePdfLibState(bytes.subarray(offset, offset + block + overlap))) return true;
  }
  return false;
}

const HEAVY_OBJSTM_ONLY_SKIP_BYTES = 15 * 1024 * 1024;
export const HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES = 40 * 1024 * 1024;
export const HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES = 25 * 1024 * 1024;
export const MAX_INACTIVE_CACHED_SESSIONS = viewBudget.inactiveSessions;
export const MAX_INACTIVE_HEAVY_SESSIONS = viewBudget.inactiveHeavy;
export const MAX_INACTIVE_RENDERED_BITMAPS = 1;
export const MAX_INACTIVE_HEAVY_RENDERED_BITMAPS = 0;
export const MAX_INACTIVE_PREVIEW_BITMAPS = 8;
export const MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS = 4;
const RANGE_TRANSPORT_CHUNK_SIZE = 64 * 1024;
const HEAVY_ANNOT_STRING_BYTES = 64 * 1024;

interface InkOnlySource {
  bytes: Uint8Array;
  /** Maps PDF.js `a.id` inside the ink-only PDF back to the original ink name (NM or source refId). */
  inkNames: Map<string, string>;
  /** Original 0-based document pageIndex for each 0-based page in `bytes`. */
  pageMap: number[];
}

const INK_COPY_KEYS = ['Rect', 'InkList', 'C', 'CA', 'BS', 'Border', 'F', 'NM', 'Rotate'] as const;

function pdfRefId(ref: PDFRef): string {
  return `${ref.objectNumber}R${ref.generationNumber || ''}`;
}

function collectInkPageIndices(doc: PDFDocument): number[] {
  const inkSubtype = PDFName.of('Ink');
  const subtypeKey = PDFName.of('Subtype');
  const pages = doc.getPages();
  const result: number[] = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const annots = pages[pageIndex].node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookupMaybe(i, PDFDict);
      if (dict?.lookupMaybe(subtypeKey, PDFName) === inkSubtype) {
        result.push(pageIndex);
        break;
      }
    }
  }
  return result;
}

function pdfObjectExceedsStringThreshold(
  ctx: PDFDocument['context'],
  obj: PDFObject | undefined,
  threshold: number,
  depth = 0
): boolean {
  if (!obj || depth > 4) return false;
  const resolved = obj instanceof PDFRef ? ctx.lookup(obj) : obj;
  if (!resolved) return false;
  if (resolved instanceof PDFHexString || resolved instanceof PDFString) {
    return resolved.asString().length >= threshold;
  }
  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i++) {
      if (pdfObjectExceedsStringThreshold(ctx, resolved.get(i), threshold, depth + 1)) return true;
    }
    return false;
  }
  if (resolved instanceof PDFDict) {
    for (const [k, v] of resolved.entries()) {
      const key = k.decodeText();
      if (key === 'P' || key === 'Parent' || key === 'AP' || key === 'Popup') continue;
      if (pdfObjectExceedsStringThreshold(ctx, v, threshold, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

function hasHeavyNonInkAnnotOnInkPages(doc: PDFDocument, inkPages: readonly number[]): boolean {
  const inkSubtype = PDFName.of('Ink');
  const subtypeKey = PDFName.of('Subtype');
  const vEditorDataKey = PDFName.of('VEditorData');
  const pages = doc.getPages();
  for (const pageIndex of inkPages) {
    const annots = pages[pageIndex]?.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookupMaybe(i, PDFDict);
      if (!dict) continue;
      if (dict.lookupMaybe(subtypeKey, PDFName) === inkSubtype) continue;
      if (dict.has(vEditorDataKey)) return true;
      if (pdfObjectExceedsStringThreshold(doc.context, dict, HEAVY_ANNOT_STRING_BYTES)) return true;
    }
  }
  return false;
}

function clonePdfValueWithoutStreams(
  srcCtx: PDFDocument['context'],
  obj: PDFObject | undefined,
  dstCtx: PDFDocument['context'],
  depth = 0,
  activeRefs?: Set<number>
): PDFObject | undefined {
  if (!obj || depth > 16) return undefined;
  if (obj instanceof PDFRef) {
    const refs = activeRefs ?? new Set<number>();
    if (refs.has(obj.objectNumber)) return undefined;
    const resolved = srcCtx.lookup(obj);
    if (!resolved || resolved instanceof PDFStream) return undefined;
    refs.add(obj.objectNumber);
    try {
      return clonePdfValueWithoutStreams(srcCtx, resolved, dstCtx, depth + 1, refs);
    } finally {
      refs.delete(obj.objectNumber);
    }
  }
  if (obj instanceof PDFStream) return undefined;
  if (obj instanceof PDFArray) {
    const out = PDFArray.withContext(dstCtx);
    for (let i = 0; i < obj.size(); i++) {
      const item = clonePdfValueWithoutStreams(srcCtx, obj.get(i), dstCtx, depth + 1, activeRefs);
      if (item !== undefined) out.push(item);
    }
    return out;
  }
  if (obj instanceof PDFDict) {
    const out = PDFDict.withContext(dstCtx);
    for (const [k, v] of obj.entries()) {
      const cloned = clonePdfValueWithoutStreams(srcCtx, v, dstCtx, depth + 1, activeRefs);
      if (cloned !== undefined) out.set(k, cloned);
    }
    return out;
  }
  return obj.clone(dstCtx);
}

/**
 * Builds a compact synthetic PDF containing ONLY the pages with `/Ink` annotations
 * (exact MediaBox/CropBox/Rotate/UserUnit + lightweight `/Ink` dictionaries),
 * mapping each newly registered `/Ink` ref back to its original `/NM` or source ref ID.
 * Used as a fast fallback when incremental display indexing is unavailable or when
 * unstripped heavy non-ink annotations remain on an ink page.
 */
async function buildInkOnlyPdfSource(
  doc: PDFDocument,
  inkPageIndices: readonly number[],
  origInkNames: ReadonlyMap<string, string>
): Promise<InkOnlySource | undefined> {
  if (!inkPageIndices.length) return undefined;
  const inkSubtype = PDFName.of('Ink');
  const subtypeKey = PDFName.of('Subtype');
  const nmKey = PDFName.of('NM');
  const inkDoc = await PDFDocument.create({ updateMetadata: false });
  const mappedInkNames = new Map<string, string>();
  const pageMap: number[] = [];
  const docPages = doc.getPages();

  for (const origPageIndex of inkPageIndices) {
    const srcPage = docPages[origPageIndex];
    if (!srcPage) continue;
    const srcAnnots = srcPage.node.Annots();
    if (!srcAnnots) continue;

    const copiedInkRefs: PDFRef[] = [];
    for (let i = 0; i < srcAnnots.size(); i++) {
      const raw = srcAnnots.get(i);
      const dict = doc.context.lookup(raw);
      if (!(dict instanceof PDFDict)) continue;
      if (dict.lookupMaybe(subtypeKey, PDFName) !== inkSubtype) continue;

      const cloned = PDFDict.withContext(inkDoc.context);
      cloned.set(PDFName.of('Type'), PDFName.of('Annot'));
      cloned.set(subtypeKey, inkSubtype);
      for (const keyName of INK_COPY_KEYS) {
        const k = PDFName.of(keyName);
        const v = dict.get(k);
        if (v === undefined) continue;
        const clonedVal = clonePdfValueWithoutStreams(doc.context, v, inkDoc.context);
        if (clonedVal !== undefined) cloned.set(k, clonedVal);
      }

      const newRef = inkDoc.context.register(cloned);
      let origName: string | undefined;
      if (raw instanceof PDFRef) {
        const origId = pdfRefId(raw);
        origName = origInkNames.get(origId);
        if (!origName) {
          const nmObj = dict.lookupMaybe(nmKey, PDFString, PDFHexString);
          if (nmObj) {
            try { origName = decodePdfText(nmObj); } catch {}
          }
        }
        if (!origName) origName = origId;
      } else {
        const nmObj = dict.lookupMaybe(nmKey, PDFString, PDFHexString);
        if (nmObj) {
          try { origName = decodePdfText(nmObj); } catch {}
        }
      }
      if (origName) {
        mappedInkNames.set(pdfRefId(newRef), origName);
      }
      copiedInkRefs.push(newRef);
    }

    if (!copiedInkRefs.length) continue;
    const mb = srcPage.getMediaBox();
    const cb = srcPage.getCropBox();
    const rot = srcPage.getRotation().angle || 0;
    const dstPage = inkDoc.addPage([Math.max(1, mb.width), Math.max(1, mb.height)]);
    dstPage.node.set(
      PDFName.of('MediaBox'),
      inkDoc.context.obj([mb.x, mb.y, mb.x + mb.width, mb.y + mb.height])
    );
    dstPage.node.set(
      PDFName.of('CropBox'),
      inkDoc.context.obj([cb.x, cb.y, cb.x + cb.width, cb.y + cb.height])
    );
    if (rot !== 0) {
      dstPage.node.set(PDFName.of('Rotate'), PDFNumber.of(rot));
    }
    const userUnit = srcPage.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber();
    if (typeof userUnit === 'number' && Number.isFinite(userUnit) && userUnit > 0 && userUnit !== 1) {
      dstPage.node.set(PDFName.of('UserUnit'), PDFNumber.of(userUnit));
    }
    dstPage.node.set(PDFName.of('Annots'), inkDoc.context.obj(copiedInkRefs));
    pageMap.push(origPageIndex);
  }

  if (!pageMap.length) return undefined;
  const bytes = await inkDoc.save({ useObjectStreams: false });
  return { bytes, inkNames: mappedInkNames, pageMap };
}

function resolveBasePdfDataRangeTransport(): typeof pdfjsLib.PDFDataRangeTransport | null {
  try {
    const ctor = (pdfjsLib as Record<string, unknown>).PDFDataRangeTransport;
    if (typeof ctor === 'function') {
      return ctor as typeof pdfjsLib.PDFDataRangeTransport;
    }
  } catch (_) {}
  return null;
}

const BasePDFDataRangeTransport: typeof pdfjsLib.PDFDataRangeTransport =
  resolveBasePdfDataRangeTransport() ??
  (class {
    length: number;
    initialData: Uint8Array | null;
    progressiveDone: boolean;
    contentDispositionFilename: string;
    constructor(
      length: number,
      initialData: Uint8Array | null,
      progressiveDone = false,
      contentDispositionFilename = ''
    ) {
      this.length = length;
      this.initialData = initialData;
      this.progressiveDone = progressiveDone;
      this.contentDispositionFilename = contentDispositionFilename;
    }
    onDataRange(_begin: number, _chunk: Uint8Array | null): void {}
    onDataProgressiveRead(_chunk: Uint8Array | null): void {}
    onDataProgressiveDone(): void {}
    transportReady(_listener: unknown): void {}
    requestDataRange(_begin: number, _end: number): void {}
    abort(): void {}
  } as unknown as typeof pdfjsLib.PDFDataRangeTransport);

/**
 * In-memory range transport for heavy PDFs (>25 MiB). Feeds the PDF.js worker
 * only requested byte ranges instead of cloning and transferring the full buffer.
 */
export class MemoryPDFDataRangeTransport extends BasePDFDataRangeTransport {
  private _data: Uint8Array | null;
  public rangeRequests = 0;
  public totalBytesServed = 0;

  constructor(data: Uint8Array, private delta?: Uint8Array) {
    super(data.byteLength + (delta?.length ?? 0), null);
    this._data = data;
  }

  public requestDataRange(begin: number, end: number): void {
    if (!this._data) return;
    const len = this.length;
    const safeBegin = Math.max(0, Math.min(begin, len));
    const safeEnd = Math.max(safeBegin, Math.min(end, len));
    // PDF.js transfers each response to its worker. Never detach the master
    // or delta buffers, including when a request straddles their boundary.
    const split = this._data.length;
    const chunk = new Uint8Array(safeEnd - safeBegin);
    if (safeBegin < split) chunk.set(this._data.subarray(safeBegin, safeEnd));
    if (this.delta && safeEnd > split) {
      chunk.set(this.delta.subarray(Math.max(0, safeBegin - split), safeEnd - split), Math.max(0, split - safeBegin));
    }
    this.rangeRequests++;
    this.totalBytesServed += chunk.byteLength;
    this.onDataRange(safeBegin, chunk);
  }

  public abort(): void {
    this._data = null;
    this.delta = undefined;
    super.abort();
  }
}

interface PendingLoad {
  docId?: string;
  cancelled: boolean;
  task?: pdfjsLib.PDFDocumentLoadingTask | null;
  range?: MemoryPDFDataRangeTransport | null;
}

const disposedPdfResources = new WeakSet<object>();

function destroyLoadingTaskOnce(task: pdfjsLib.PDFDocumentLoadingTask | null | undefined): Promise<void> {
  if (!task || disposedPdfResources.has(task)) return Promise.resolve();
  disposedPdfResources.add(task);
  try {
    if (typeof (task as any).destroy === 'function') {
      return Promise.resolve((task as any).destroy()).catch(() => {});
    }
  } catch (_) {}
  return Promise.resolve();
}

// Both the main viewer and ink import must leave the editor's source bytes
// intact. Fall back to a transferable copy for PDFs that reject range loading.
async function openPdfSource(
  data: Uint8Array,
  options: ReturnType<typeof pdfResourceOptions> & {
    password?: string; verbosity: number;
  },
  delta?: Uint8Array,
  pendingLoad?: PendingLoad
): Promise<{
  doc: pdfjsLib.PDFDocumentProxy;
  task: pdfjsLib.PDFDocumentLoadingTask;
  range: MemoryPDFDataRangeTransport | null;
}> {
  if (pendingLoad?.cancelled) {
    throw new DOMException('PDF closed during load', 'AbortError');
  }
  if (data.byteLength > HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES && resolveBasePdfDataRangeTransport()) {
    const range = new MemoryPDFDataRangeTransport(data, delta);
    const task = pdfjsLib.getDocument({
      range, rangeChunkSize: RANGE_TRANSPORT_CHUNK_SIZE,
      disableAutoFetch: true, disableStream: true, ...options
    });
    if (pendingLoad) {
      pendingLoad.range = range;
      pendingLoad.task = task;
    }
    try {
      const doc = await task.promise;
      if (pendingLoad?.cancelled) {
        range.abort();
        await destroyLoadingTaskOnce(task);
        throw new DOMException('PDF closed during load', 'AbortError');
      }
      return { doc, task, range };
    } catch (error: any) {
      range.abort();
      if (pendingLoad?.range === range) pendingLoad.range = null;
      if (pendingLoad?.task === task) pendingLoad.task = null;
      await destroyLoadingTaskOnce(task);
      if (pendingLoad?.cancelled || error?.name === 'AbortError') {
        throw new DOMException('PDF closed during load', 'AbortError');
      }
      if (error?.name === 'PasswordException') throw error;
      console.warn('Range transport PDF load failed, falling back to full buffer:', error);
    }
  }
  if (pendingLoad?.cancelled) {
    throw new DOMException('PDF closed during load', 'AbortError');
  }
  const copy = new Uint8Array(data.length + (delta?.length ?? 0));
  copy.set(data);
  if (delta) copy.set(delta, data.length);
  const task = pdfjsLib.getDocument({ data: copy, ...options });
  if (pendingLoad) {
    pendingLoad.range = null;
    pendingLoad.task = task;
  }
  try {
    const doc = await task.promise;
    if (pendingLoad?.cancelled) {
      await destroyLoadingTaskOnce(task);
      throw new DOMException('PDF closed during load', 'AbortError');
    }
    return { doc, task, range: null };
  } catch (error: any) {
    if (pendingLoad?.task === task) pendingLoad.task = null;
    await destroyLoadingTaskOnce(task);
    if (pendingLoad?.cancelled || error?.name === 'AbortError') {
      throw new DOMException('PDF closed during load', 'AbortError');
    }
    throw error;
  }
}

/**
 * Inserts or promotes `pageIndex` in a bounded LRU map of `PDFPageProxy` instances,
 * evicting and cleaning up the oldest non-busy entry when `maxEntries` is exceeded.
 */
export function cachePageProxyLru<T extends { cleanup?: () => void }>(
  cache: Map<number, T>,
  pageIndex: number,
  page: T,
  maxEntries: number,
  isBusy?: (idx: number) => boolean
): void {
  cache.delete(pageIndex);
  cache.set(pageIndex, page);
  while (cache.size > maxEntries) {
    let evictedKey: number | undefined;
    for (const k of cache.keys()) {
      if (k !== pageIndex && !isBusy?.(k)) {
        evictedKey = k;
        break;
      }
    }
    if (evictedKey === undefined) break;
    const evicted = cache.get(evictedKey);
    cache.delete(evictedKey);
    try {
      evicted?.cleanup?.();
    } catch (_) {}
  }
}

export const PDF_DARK_MODE_FILTER = 'invert(0.92) hue-rotate(180deg) brightness(0.95) contrast(1.05)';

export function getActiveReadingTint(): ReadingTintMode {
  try {
    return resolveActiveReadingTint(store.appSettings.readingTint, store.appSettings.invertDocumentOled);
  } catch (_) {
    return 'normal';
  }
}

export function isPdfDarkModeActive(): boolean {
  try {
    if (typeof document !== 'undefined' && document.body?.classList.contains('invert-pdf-document')) {
      return true;
    }
    return isDarkReadingTint(getActiveReadingTint());
  } catch (_) {
    return false;
  }
}

function resolveBlitTint(tintOrDark: ReadingTintMode | boolean): ReadingTintMode {
  if (typeof tintOrDark === 'boolean') {
    return tintOrDark ? 'oled-dark' : 'normal';
  }
  return normalizeReadingTint(tintOrDark);
}

// PDF.js resolves failed page-local image decodes to null even when the
// render promise succeeds. Only inspect pixels when that actually happened.
// A broken logo must not hide an otherwise readable text page.
function hasMissingScan(page: pdfjsLib.PDFPageProxy, canvas: HTMLCanvasElement): boolean {
  for (const [id, data] of page.objs) {
    if (data !== null || !id.startsWith('img_')) continue;
    const probe = document.createElement('canvas');
    probe.width = probe.height = 64;
    try {
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      if (!ctx) return true;
      ctx.drawImage(canvas, 0, 0, 64, 64);
      const pixels = ctx.getImageData(0, 0, 64, 64).data;
      const background = pixels[0];
      if (background !== 0 && background !== 255) return false;
      return pixels.every((value, i) => i % 4 === 3 || value === background);
    } finally {
      probe.width = 0;
      probe.height = 0;
    }
  }
  return false;
}

function blitPdfBitmap(
  source: HTMLCanvasElement,
  target: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  tintOrDark: ReadingTintMode | boolean,
  highQuality: boolean = false,
  revealContainer: boolean = true
): boolean {
  if (!source || source.width <= 0 || source.height <= 0 || targetWidth <= 0 || targetHeight <= 0) {
    return false;
  }
  if (target.width !== targetWidth || target.height !== targetHeight) {
    target.width = targetWidth;
    target.height = targetHeight;
  }
  const tint = resolveBlitTint(tintOrDark);
  // Use alpha-enabled 2D context so canvas reallocation initializes to
  // transparent rather than opaque black (#000000), preventing black flashes.
  const ctx = target.getContext('2d');
  if (!ctx || ctx.isContextLost?.() || source.getContext('2d')?.isContextLost?.()) return false;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = highQuality ? 'medium' : 'low';
  drawWithReadingTint(ctx, source, targetWidth, targetHeight, tint);
  ctx.restore();
  target.dataset.darkMode = isDarkReadingTint(tint) ? '1' : '0';
  target.dataset.readingTint = tint;
  target.dataset.rendered = '1';
  delete target.dataset.renderError;

  if (revealContainer) {
    const parent = target.parentElement;
    parent?.classList?.remove?.('is-page-render-error');
    if (parent && !parent.classList?.contains?.('is-page-rendered')) {
      // Wait 1 compositor frame while the canvas sits at `opacity: 0` above the
      // designed loading placeholder so the GPU finishes uploading the bitmap
      // before fading in — eliminating 1-frame black texture blinks on Firefox/Chromium.
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (target.isConnected && target.dataset.rendered === '1') {
            target.parentElement?.classList?.add?.('is-page-rendered');
          }
        });
      } else {
        parent.classList?.add?.('is-page-rendered');
      }
    }
  }
  return true;
}

function resolveWorkerSrc(): string {
  if (pdfWorkerAssetUrl) {
    if (typeof window !== 'undefined' && window.location?.href) {
      try {
        return new URL(pdfWorkerAssetUrl, window.location.href).href;
      } catch (_) {
        // ignore
      }
    }
    return pdfWorkerAssetUrl;
  }
  return resolveAssetUrl('pdf.worker.min.mjs');
}

// Configure offline worker
pdfjsLib.GlobalWorkerOptions.workerSrc = resolveWorkerSrc();

let workerPreloadPromise: Promise<void> | null = null;
async function ensurePdfWorkerReady(): Promise<void> {
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = resolveWorkerSrc();
  }
  if ((globalThis as any).pdfjsWorker?.WorkerMessageHandler) return;
  if (!workerPreloadPromise) {
    workerPreloadPromise = (async () => {
      let workerReachable = typeof Worker !== 'undefined';
      if (workerReachable && typeof window !== 'undefined' && typeof fetch === 'function') {
        try {
          const src = pdfjsLib.GlobalWorkerOptions.workerSrc;
          const res = await fetch(src, { cache: 'force-cache' });
          const ct = res.headers.get('content-type') || '';
          if (!res.ok || /html/i.test(ct)) {
            workerReachable = false;
          }
        } catch (_) {
          workerReachable = false;
        }
      }
      if (!workerReachable) {
        const mod = await import('pdfjs-dist/build/pdf.worker.mjs');
        (globalThis as any).pdfjsWorker = mod;
      }
    })().catch(() => {
      workerPreloadPromise = null;
    });
  }
  await workerPreloadPromise;
}

export interface RenderTaskToken {
  cancel(): void;
}

interface CachedBitmap {
  pageIndex: number;
  width: number;
  height: number;
  scale: number;
  rotation: number;
  canvas: HTMLCanvasElement;
}

interface CachedDocSession {
  doc: pdfjsLib.PDFDocumentProxy;
  pageCache: Map<number, pdfjsLib.PDFPageProxy>;
  /** Keyed by page+scale+rotation so zooming back hits cache instantly. */
  renderedBitmaps: Map<string, CachedBitmap>;
  /** Small lookahead and eviction previews, bounded by total pixel count. */
  previewBitmaps: Map<number, CachedBitmap>;
  /** Range transport retained while the PDF.js worker is alive; aborted on dispose. */
  range?: MemoryPDFDataRangeTransport | null;
  /** True when opened with a user password; pinned against inactive session eviction. */
  isEncrypted?: boolean;
  /** True once background page dimension & outline crawl has completed. */
  metaFilled?: boolean;
  /** True while background metadata crawl is currently running for this session. */
  metaFilling?: boolean;
  /** True when file size > 25MB or page dimensions > 2000pt (e.g. 4000x6000 scans). */
  isHeavyDocument?: boolean;
  /** Original PDF byte length for adaptive background work limits. */
  byteLength?: number;
  meta: {
    pageCount: number;
    pages: PageInfo[];
    bookmarks: PDFBookmarkItem[];
  };
}

function bitmapKey(pageIndex: number, scale: number, rotation: number): string {
  return `${pageIndex}@${scale.toFixed(3)}:${Math.round(((rotation % 360) + 360) % 360)}`;
}

export class PDFEngine {
  private displayYieldUntil = 0;
  private scrollingActiveUntil = 0;
  private renderSliceStart = 0;

  /** Give a fling priority over in-flight PDF.js display work, one slice at a time. */
  public deferDisplayRendering(): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.displayYieldUntil = now + 55;
  }

  public get interactionActive(): boolean {
    return performance.now() < Math.max(this.scrollingActiveUntil, this.displayYieldUntil);
  }

  public get isDisplayRenderBusy(): boolean {
    return this._activeRenderTasks.size > 0 || this._activeChunkTasks.size > 0;
  }

  /** Record active scrolling so PDF.js display slices yield at ~5ms frame budgets. */
  public noteUserScrolling(windowMs: number = 140): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.scrollingActiveUntil = Math.max(this.scrollingActiveUntil, now + windowMs);
  }

  private readonly continueDisplayRender = (resume: () => void): void => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const delay = this.displayYieldUntil - now;
    // Bound each pause so a sustained scroll cannot starve the renderer.
    if (delay > 0) {
      const schedule = typeof window !== 'undefined' ? window.setTimeout : setTimeout;
      schedule(() => {
        this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        resume();
      }, Math.ceil(delay));
      return;
    }
    if (
      this.scrollingActiveUntil > now &&
      now - this.renderSliceStart >= 4 &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        resume();
      });
      return;
    }
    if (
      this._currentDocIsHeavy &&
      now - this.renderSliceStart >= 10 &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        resume();
      });
      return;
    }
    resume();
  };

  private _pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  private _pageCache: Map<number, pdfjsLib.PDFPageProxy> = new Map();
  private _activeRenderTasks: Map<number, any> = new Map();
  private _activeRenderKeys: Map<number, string> = new Map();
  private _activeRenderTargets: Map<number, HTMLCanvasElement> = new Map();
  private _activeChunkTasks: Map<number, any> = new Map();
  private _activeChunkKeys: Map<number, string> = new Map();
  private _renderedBitmaps = new Map<string, CachedBitmap>();
  private _previewBitmaps = new Map<number, CachedBitmap>();
  private _textLayoutCache = new Map<string, PageTextLayout>();
  private _textLayoutInFlight = new Map<string, Promise<PageTextLayout | null>>();
  private _heavyRendersSinceCleanup: number = 0;
  private _idleDocCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private _docSessions: Map<string, CachedDocSession> = new Map();
  private _ephemeralSession: { doc: pdfjsLib.PDFDocumentProxy; range?: MemoryPDFDataRangeTransport | null } | null = null;
  private _strippedPdfDocs: WeakSet<pdfjsLib.PDFDocumentProxy> = new WeakSet();
  private readonly pendingLoads = new Set<PendingLoad>();
  // Restored and read-only tabs can skip annotation import. An unconsumed
  // result must not pin the PDF after its last tab closes.
  private readonly prefetched = new WeakMap<Uint8Array, {
    userBookmarks: UserBookmarkItem[];
    compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }>;
    formValues: Record<string, string | boolean>;
    importedNative: Array<{ pageIndex: number; annotation: Annotation }>;
    toolMap?: Map<string, 'pen' | 'highlighter'>;
    metaMap?: ReturnType<typeof extractNativeInkMetaMap>;
    inkNames: ReadonlyMap<string, string>;
    inkPages: number[];
    inkDelta?: Uint8Array;
    inkSource?: InkOnlySource;
  }>();
  private _currentDocId: string | null = null;
  private _currentDocIsHeavy: boolean = false;
  private readonly cleanScans = new WeakSet<Uint8Array>();
  /**
   * Monotonic activation counter. Every cached activation and every real
   * load increments it; a load that finishes after a newer activation is
   * superseded and must only cache its session — never steal the live
   * document references from the doc the user is now looking at.
   */
  private _activationSeq: number = 0;
  private _dimListeners: Set<(docId: string) => void> = new Set();

  /** Main subscribes so background dimension fills can re-lay-out without polling. */
  public onDimensionsUpdated(listener: (docId: string) => void): () => void {
    this._dimListeners.add(listener);
    return () => this._dimListeners.delete(listener);
  }

  private emitDimensionsUpdated(docId: string): void {
    for (const l of this._dimListeners) {
      try { l(docId); } catch (e) { console.warn('dimension listener failed', e); }
    }
  }

  public get pdfDocument(): pdfjsLib.PDFDocumentProxy | null {
    return this._pdfDoc;
  }

  public get currentDocId(): string | null {
    return this._currentDocId;
  }

  public get currentDocByteLength(): number | undefined {
    return this._currentDocId ? this._docSessions.get(this._currentDocId)?.byteLength : undefined;
  }

  public get isCurrentDocHeavy(): boolean {
    return this._currentDocIsHeavy;
  }

  private clearIdleDocCleanupTimer(): void {
    if (this._idleDocCleanupTimer !== null) {
      clearTimeout(this._idleDocCleanupTimer);
      this._idleDocCleanupTimer = null;
    }
    this._heavyRendersSinceCleanup = 0;
  }

  private scheduleHeavyIdleDocCleanup(): void {
    if (!this._currentDocIsHeavy || !this._pdfDoc) return;
    this._heavyRendersSinceCleanup++;
    if (this._heavyRendersSinceCleanup < 16) return;
    if (this._idleDocCleanupTimer !== null) return;
    const targetDoc = this._pdfDoc;
    const run = () => {
      this._idleDocCleanupTimer = null;
      if (this._pdfDoc !== targetDoc || !this._currentDocIsHeavy) {
        this._heavyRendersSinceCleanup = 0;
        return;
      }
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (
        now < this.scrollingActiveUntil ||
        this._activeRenderTasks.size > 0 ||
        this._activeChunkTasks.size > 0
      ) {
        this._idleDocCleanupTimer = setTimeout(run, 2500);
        return;
      }
      this._heavyRendersSinceCleanup = 0;
      try {
        if (typeof (targetDoc as any).cleanup === 'function') {
          void Promise.resolve((targetDoc as any).cleanup(true)).catch(() => {});
        }
      } catch (_) {}
    };
    this._idleDocCleanupTimer = setTimeout(run, 2500);
  }

  private putBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  private zeroCanvas(canvas: HTMLCanvasElement | null | undefined): void {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch (_) {}
  }

  private disposeLoadingTask(task: pdfjsLib.PDFDocumentLoadingTask | null | undefined): Promise<void> {
    return destroyLoadingTaskOnce(task);
  }

  private disposeDocProxy(
    doc: pdfjsLib.PDFDocumentProxy | null | undefined,
    range?: MemoryPDFDataRangeTransport | null
  ): void {
    try { range?.abort(); } catch (_) {}
    if (!doc || disposedPdfResources.has(doc)) return;
    disposedPdfResources.add(doc);
    try {
      if (doc.loadingTask && typeof (doc.loadingTask as any).destroy === 'function') {
        void destroyLoadingTaskOnce(doc.loadingTask);
      } else if (typeof (doc as any).destroy === 'function') {
        void Promise.resolve((doc as any).destroy()).catch(() => {});
      } else if (typeof (doc as any).cleanup === 'function') {
        void Promise.resolve((doc as any).cleanup()).catch(() => {});
      }
    } catch (_) {}
  }

  private disposeSessionResources(session: CachedDocSession): void {
    for (const [, p] of session.pageCache) {
      try { p.cleanup(); } catch (_) {}
    }
    session.pageCache.clear();
    for (const [, entry] of session.renderedBitmaps) {
      this.zeroCanvas(entry.canvas);
    }
    session.renderedBitmaps.clear();
    for (const [, entry] of session.previewBitmaps) {
      this.zeroCanvas(entry.canvas);
    }
    session.previewBitmaps.clear();
    const range = session.range;
    session.range = null;
    this.disposeDocProxy(session.doc, range);
  }

  private cancelActiveRenderAndChunkTasks(): void {
    for (const [, task] of this._activeRenderTasks) {
      try { task.cancel(); } catch (_) {}
    }
    this._activeRenderTasks.clear();
    this._activeRenderKeys.clear();
    this._activeRenderTargets.clear();
    for (const [, task] of this._activeChunkTasks) {
      try { task.cancel(); } catch (_) {}
    }
    this._activeChunkTasks.clear();
    this._activeChunkKeys.clear();
  }

  private cancelPendingLoad(load: PendingLoad): void {
    load.cancelled = true;
    this.pendingLoads.delete(load);
    try { load.range?.abort(); } catch (_) {}
    load.range = null;
    if (load.task) {
      const task = load.task;
      load.task = null;
      void this.disposeLoadingTask(task);
    }
  }

  private disposeEphemeralSession(): void {
    if (!this._ephemeralSession) return;
    const { doc, range } = this._ephemeralSession;
    this._ephemeralSession = null;
    if (this._pdfDoc === doc) {
      for (const [, p] of this._pageCache) {
        try { p.cleanup(); } catch (_) {}
      }
      this._pageCache.clear();
      this.clearBitmapCache();
      this._pdfDoc = null;
      this._currentDocIsHeavy = false;
    }
    this.disposeDocProxy(doc, range);
  }

  private trimInactiveSessionCaches(session: CachedDocSession): void {
    for (const [, p] of session.pageCache) {
      try { p.cleanup(); } catch (_) {}
    }
    session.pageCache.clear();
    const isHeavy = Boolean(session.isHeavyDocument);
    const maxFullRes = isHeavy ? MAX_INACTIVE_HEAVY_RENDERED_BITMAPS : MAX_INACTIVE_RENDERED_BITMAPS;
    const maxPreviews = isHeavy ? MAX_INACTIVE_HEAVY_PREVIEW_BITMAPS : MAX_INACTIVE_PREVIEW_BITMAPS;
    while (session.renderedBitmaps.size > maxFullRes) {
      const oldestKey = session.renderedBitmaps.keys().next().value;
      if (oldestKey === undefined) break;
      const entry = session.renderedBitmaps.get(oldestKey);
      if (entry) {
        this.saveLightweightPreviewToMap(entry, session.previewBitmaps, isHeavy, maxPreviews);
        this.zeroCanvas(entry.canvas);
      }
      session.renderedBitmaps.delete(oldestKey);
    }
    this.trimPreviewCache(session.previewBitmaps, maxPreviews);
    try {
      if (typeof (session.doc as any).cleanup === 'function') {
        void Promise.resolve((session.doc as any).cleanup()).catch(() => {});
      }
    } catch (_) {}
  }

  /**
   * Enforces bounded retention across inactive cached sessions so switching
   * among many large PDFs keeps live PDF.js worker count and heap bounded.
   * Never evicts the active document or password-protected sessions.
   */
  private evictExcessInactiveSessions(): void {
    const collectInactive = (heavyOnly: boolean): Array<[string, CachedDocSession]> => {
      const list: Array<[string, CachedDocSession]> = [];
      for (const [id, session] of this._docSessions) {
        if (id === this._currentDocId) continue;
        if (session.isEncrypted) continue;
        if (heavyOnly && !session.isHeavyDocument) continue;
        list.push([id, session]);
      }
      return list;
    };

    const evictOne = (id: string, session: CachedDocSession): void => {
      this._docSessions.delete(id);
      this.clearLinkCache(id);
      this.disposeSessionResources(session);
    };

    const inactiveHeavy = collectInactive(true);
    let heavyExcess = inactiveHeavy.length - MAX_INACTIVE_HEAVY_SESSIONS;
    for (let i = 0; i < heavyExcess; i++) {
      const [id, session] = inactiveHeavy[i];
      evictOne(id, session);
    }

    const inactiveAll = collectInactive(false);
    let totalExcess = inactiveAll.length - MAX_INACTIVE_CACHED_SESSIONS;
    for (let i = 0; i < totalExcess; i++) {
      const [id, session] = inactiveAll[i];
      evictOne(id, session);
    }
  }

  private touchDocSessionLru(docId: string, session: CachedDocSession, placeOldest: boolean = false): void {
    this._docSessions.delete(docId);
    if (placeOldest && this._docSessions.size > 0) {
      const existing = Array.from(this._docSessions.entries());
      this._docSessions.clear();
      this._docSessions.set(docId, session);
      for (const [k, v] of existing) {
        this._docSessions.set(k, v);
      }
    } else {
      this._docSessions.set(docId, session);
    }
  }

  /**
   * Synchronously activates an already-cached document session (tab switch
   * fast path): swaps the live PDF proxy/page-cache/bitmap references and
   * cancels every in-flight render + chunk task from the outgoing document
   * so stale work can never blit into the newly active document. Returns
   * false when the document is not cached and must go through loadFromBytes.
   */
  public activateCachedDocument(docId: string): boolean {
    if (!docId || !this._docSessions.has(docId)) return false;
    const cached = this._docSessions.get(docId)!;
    if (this._currentDocId === docId) {
      // Always advance _activationSeq even when re-activating the already-current
      // docId so any in-flight loadFromBytes() for another tab is superseded and
      // cannot hijack _pdfDoc/_currentDocId when it settles later.
      this.touchDocSessionLru(docId, cached);
      this._activationSeq++;
      return true;
    }

    // Cancel any ongoing rendering/chunk tasks and idle timers BEFORE trimming
    // the outgoing session so `prev.doc.cleanup()` sees zero active render tasks.
    this.clearIdleDocCleanupTimer();
    this.cancelActiveRenderAndChunkTasks();

    // Save previous active session state and release excess VRAM/page proxies
    if (this._currentDocId && this._docSessions.has(this._currentDocId)) {
      const prev = this._docSessions.get(this._currentDocId)!;
      prev.pageCache = this._pageCache;
      prev.renderedBitmaps = this._renderedBitmaps;
      prev.previewBitmaps = this._previewBitmaps;
      this.trimInactiveSessionCaches(prev);
    } else if (this._ephemeralSession) {
      this.disposeEphemeralSession();
    }

    // Switch active references and mark newly active session most-recently-used
    this.touchDocSessionLru(docId, cached);
    this._pdfDoc = cached.doc;
    this._pageCache = cached.pageCache;
    this._renderedBitmaps = cached.renderedBitmaps;
    this._previewBitmaps = cached.previewBitmaps;
    this._currentDocId = docId;
    this._currentDocIsHeavy = Boolean(cached.isHeavyDocument);
    this._activationSeq++;
    this.evictExcessInactiveSessions();
    if (!cached.metaFilled && !cached.metaFilling) {
      void this.fillMetadataBackground(docId);
    }
    return true;
  }

  /**
   * Loads a PDF document from raw binary bytes, with multi-document tab caching.
   */
  public async loadFromBytes(
    data: Uint8Array,
    docId?: string,
    forceReload: boolean = false,
    password?: string
  ): Promise<{
    pageCount: number;
    pages: PageInfo[];
    bookmarks: PDFBookmarkItem[];
  }> {
    // If this document is already cached in memory and not force-reloading, switch to it instantly (<1ms)
    if (!forceReload && docId && this.activateCachedDocument(docId)) {
      return this._docSessions.get(docId)!.meta;
    }

    // Cancel any earlier in-flight load for the same docId (or ephemeral slot)
    // so a stale load can never race with or overwrite the newer load.
    for (const existing of Array.from(this.pendingLoads)) {
      if (existing.docId === docId) {
        this.cancelPendingLoad(existing);
      }
    }

    const load: PendingLoad = { docId, cancelled: false };
    this.pendingLoads.add(load);
    try {
      return await this.loadUncached(data, load, password);
    } finally {
      this.pendingLoads.delete(load);
    }
  }

  private async loadUncached(data: Uint8Array, load: PendingLoad, password?: string) {
    const { docId } = load;
    const isLoadAborted = () => load.cancelled || !this.pendingLoads.has(load);
    const throwIfAborted = (prefetchedEntry?: unknown) => {
      if (!isLoadAborted()) return;
      if (prefetchedEntry && this.prefetched.get(data) === prefetchedEntry) {
        this.prefetched.delete(data);
      }
      throw new DOMException('PDF closed during load', 'AbortError');
    };

    // Claim an activation slot: if a newer tab switch activates another
    // document while this load is in flight, this load becomes superseded
    // and will cache-only instead of swapping live references (see below).
    const myActivation = ++this._activationSeq;

    // Save previous active session before replacing (only if switching to a different doc)
    if (this._currentDocId && this._currentDocId !== docId && this._docSessions.has(this._currentDocId)) {
      this.clearIdleDocCleanupTimer();
      this.cancelActiveRenderAndChunkTasks();
      const prev = this._docSessions.get(this._currentDocId)!;
      prev.pageCache = this._pageCache;
      prev.renderedBitmaps = this._renderedBitmaps;
      prev.previewBitmaps = this._previewBitmaps;
      this.trimInactiveSessionCaches(prev);
    }

    // Prefer lightweight xref/annotation indexing across all PDF sizes so
    // editable marks are hidden via a tiny in-memory delta without full re-serialization.
    this.prefetched.delete(data);
    this.cleanScans.delete(data);
    let myPrefetchedEntry: unknown = undefined;
    let strippedRenderBytes: Uint8Array | null = null;
    const large = data.byteLength > HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES;
    let renderDelta: Uint8Array | undefined;
    const prepare = async (indexed: Awaited<ReturnType<typeof indexPdfForDisplay>>): Promise<void> => {
      throwIfAborted(myPrefetchedEntry);
      const doc = indexed?.doc ?? await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
      throwIfAborted(myPrefetchedEntry);
      if (doc.isEncrypted) return;
      const state = this.parseVEditorStateFromDoc(doc);
      if (indexed && state.compositeAnnotations.some(item => item.annotation.type === 'latex')) {
        // Formula visuals also require rewriting page content streams.
        return prepare(null);
      }
      const inkPages: number[] = [];
      let toolMap, metaMap;
      let inkNames = new Map<string, string>();
      try {
        toolMap = extractNativeInkToolMap(doc);
        metaMap = extractNativeInkMetaMap(doc);
      } catch { /* Malformed tool hints should not block ink import. */ }
      try {
        inkNames = inkNamesByReference(doc);
      } catch { /* Malformed ink references should not block ink import. */ }
      const pages = doc.getPages();
      const inkPageIndices = collectInkPageIndices(doc);
      const annotsBeforeNative = inkPageIndices.length > 0
        ? pages.map(p => p.node.get(PDFName.of('Annots')))
        : null;
      const { importedNative, nativeStripped } = importAndStripNativeAnnotations(doc);
      // PDF.js reads every annotation on an ink page. Keep the ink but hide
      // the already imported note payloads (and any heavy non-ink hex) before
      // the second worker opens it.
      const anyInkPageStripped = Boolean(
        nativeStripped &&
        annotsBeforeNative &&
        inkPageIndices.some(idx => pages[idx]?.node.get(PDFName.of('Annots')) !== annotsBeforeNative[idx])
      );
      const remainingHeavyOnInkPage = inkPageIndices.length > 0 && hasHeavyNonInkAnnotOnInkPages(doc, inkPageIndices);
      let inkSource: InkOnlySource | undefined;
      if (remainingHeavyOnInkPage || (!indexed && anyInkPageStripped)) {
        try {
          inkSource = await buildInkOnlyPdfSource(doc, inkPageIndices, inkNames);
        } catch {
          // Fall back to standard ink extraction if synthetic ink-only packaging fails.
        }
      }
      throwIfAborted(myPrefetchedEntry);
      const inkDelta = !inkSource && indexed && nativeStripped && inkPageIndices.length > 0
        ? indexed.renderDelta()
        : undefined;
      const inkStripped = stripNativeInkAnnotations(doc, undefined, inkPages);
      if (indexed) {
        if (inkStripped || nativeStripped) renderDelta = indexed.renderDelta();
      } else {
        let formulasStripped = false;
        for (const page of pages) {
          if (removeFormulaStreams(doc, page, true)) formulasStripped = true;
        }
        if (inkStripped || nativeStripped || formulasStripped) {
          strippedRenderBytes = await doc.save({ useObjectStreams: false });
        }
      }
      throwIfAborted(myPrefetchedEntry);
      const entry = {
        ...state, importedNative, toolMap, metaMap, inkNames, inkPages, inkDelta, inkSource
      };
      myPrefetchedEntry = entry;
      this.prefetched.set(data, entry);
    };

    let prepared = false;
    const scanKind = large ? null : classifyPdfAnnotationScan(data);
    if (large || scanKind !== 'none') {
      try {
        const index = await indexPdfForDisplay(data);
        throwIfAborted(myPrefetchedEntry);
        if (index) {
          await prepare(index);
          prepared = true;
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || isLoadAborted()) {
          throwIfAborted(myPrefetchedEntry);
          throw err;
        }
        // Malformed or unsupported indexes still get the original scan and parser.
      }
    }
    if (!prepared) {
      const parse = large ? await scanLargePdf(data) : scanKind === 'direct' ||
        (scanKind === 'objstm-only' && data.byteLength <= HEAVY_OBJSTM_ONLY_SKIP_BYTES);
      throwIfAborted(myPrefetchedEntry);
      if (scanKind === 'none' || (large && !parse)) this.cleanScans.add(data);
      if (parse) {
        try { await prepare(null); }
        catch (error: any) {
          if (error?.name === 'AbortError' || isLoadAborted()) {
            throwIfAborted(myPrefetchedEntry);
            throw error;
          }
          console.warn('Could not strip native annotations for rendering:', error);
        }
      }
    }

    throwIfAborted(myPrefetchedEntry);
    await ensurePdfWorkerReady();
    throwIfAborted(myPrefetchedEntry);
    const preHeavyByBytes = data.byteLength > HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES;
    const commonPdfOptions = {
      ...(password ? { password } : {}),
      ...pdfResourceOptions(),
      useSystemFonts: true,
      // Never set maxImageSize to a low finite limit (PDF.js deletes images exceeding maxImageSize,
      // causing blank pages). Instead use canvasMaxAreaInBytes so PDF.js ImageResizer safely
      // downscales extreme raster images (e.g. 4000x6000 scans) without dropping them.
      maxImageSize: -1,
      canvasMaxAreaInBytes: preHeavyByBytes ? 48 * 1024 * 1024 : 96 * 1024 * 1024,
      verbosity: 0
    };

    let newPdfDoc: pdfjsLib.PDFDocumentProxy;
    let newRange: MemoryPDFDataRangeTransport | null = null;
    if (strippedRenderBytes) {
      const task = pdfjsLib.getDocument({ data: strippedRenderBytes, ...commonPdfOptions });
      load.task = task;
      load.range = null;
      try {
        newPdfDoc = await task.promise;
      } catch (err) {
        if (load.task === task) load.task = null;
        await this.disposeLoadingTask(task);
        if (isLoadAborted()) {
          if (myPrefetchedEntry && this.prefetched.get(data) === myPrefetchedEntry) {
            this.prefetched.delete(data);
          }
          throw new DOMException('PDF closed during load', 'AbortError');
        }
        throw err;
      }
    } else {
      const opened = await openPdfSource(data, commonPdfOptions, renderDelta, load);
      newPdfDoc = opened.doc;
      newRange = opened.range;
    }

    if (isLoadAborted()) {
      this.disposeDocProxy(newPdfDoc, newRange);
      if (myPrefetchedEntry && this.prefetched.get(data) === myPrefetchedEntry) {
        this.prefetched.delete(data);
      }
      throw new DOMException('PDF closed during load', 'AbortError');
    }

    if (strippedRenderBytes || renderDelta?.length) {
      this._strippedPdfDocs.add(newPdfDoc);
    }
    const newPageCache = new Map<number, pdfjsLib.PDFPageProxy>();
    const newRenderedBitmaps = new Map<string, CachedBitmap>();
    const pageCount = newPdfDoc.numPages;
    const pages: PageInfo[] = [];

    // Instant load: only page 1 is awaited; pages 2..N start with page 1's box
    // as a placeholder and are filled in the background so a 500-page PDF
    // opens in one round-trip instead of 500.
    let defaultWidth = 612;
    let defaultHeight = 792;
    let defaultRotation = 0;

    try {
      const firstPage = await newPdfDoc.getPage(1);
      newPageCache.set(0, firstPage);
      const vp = firstPage.getViewport({ scale: 1.0 });
      defaultWidth = vp.width;
      defaultHeight = vp.height;
      defaultRotation = vp.rotation;
    } catch (e) {
      if (!isLoadAborted()) {
        console.warn('Error loading first page dimensions:', e);
      }
    }

    // A switch can still warm an inactive tab. A closed tab must never
    // recreate a cache entry, even if its ID has already been reopened.
    if (isLoadAborted()) {
      for (const [, p] of newPageCache) {
        try { p.cleanup(); } catch (_) {}
      }
      newPageCache.clear();
      this.disposeDocProxy(newPdfDoc, newRange);
      if (myPrefetchedEntry && this.prefetched.get(data) === myPrefetchedEntry) {
        this.prefetched.delete(data);
      }
      throw new DOMException('PDF closed during load', 'AbortError');
    }

    // Ownership transfers from pending load to session/ephemeral slot below.
    load.task = null;
    load.range = null;

    for (let i = 1; i <= pageCount; i++) {
      pages.push({
        pageIndex: i - 1,
        pageNumber: i,
        width: defaultWidth,
        height: defaultHeight,
        originalWidth: defaultWidth,
        originalHeight: defaultHeight,
        rotation: defaultRotation
      });
    }

    // Superseded only when the user has meanwhile moved to a DIFFERENT
    // document; if they came back to this one, the fresh session still wins.
    const superseded =
      myActivation !== this._activationSeq &&
      !(docId && this._currentDocId === docId);

    // Cancel any ongoing rendering tasks and atomically swap out the old session
    if (!superseded) {
      this.clearIdleDocCleanupTimer();
      this.cancelActiveRenderAndChunkTasks();
      if (!this._currentDocId && this._ephemeralSession) {
        this.disposeEphemeralSession();
      } else if (this._currentDocId && this._currentDocId !== docId && this._docSessions.has(this._currentDocId)) {
        const prev = this._docSessions.get(this._currentDocId)!;
        prev.pageCache = this._pageCache;
        prev.renderedBitmaps = this._renderedBitmaps;
        prev.previewBitmaps = this._previewBitmaps;
        this.trimInactiveSessionCaches(prev);
      }
    }

    if (docId) {
      this.clearLinkCache(docId);
      const oldSession = this._docSessions.get(docId);
      if (oldSession && oldSession.doc !== newPdfDoc) {
        this.disposeSessionResources(oldSession);
      }
    }

    const isHeavyDocument = classifyHeavyPdfDocument({
      byteLength: data.byteLength,
      pageCount,
      maxPageWidthPt: defaultWidth,
      maxPageHeightPt: defaultHeight
    });
    const isEncrypted = password !== undefined;

    const newPreviewBitmaps = new Map<number, CachedBitmap>();
    const meta = { pageCount, pages, bookmarks: [] as PDFBookmarkItem[] };

    if (!docId) {
      if (superseded) {
        for (const [, p] of newPageCache) {
          try { p.cleanup(); } catch (_) {}
        }
        newPageCache.clear();
        this.disposeDocProxy(newPdfDoc, newRange);
        return meta;
      }
      this._ephemeralSession = { doc: newPdfDoc, range: newRange };
      this._pdfDoc = newPdfDoc;
      this._pageCache = newPageCache;
      this._renderedBitmaps = newRenderedBitmaps;
      this._previewBitmaps = newPreviewBitmaps;
      this._currentDocId = null;
      this._currentDocIsHeavy = isHeavyDocument;
      void this.fillMetadataBackground(null, { doc: newPdfDoc, byteLength: data.byteLength, meta });
      return meta;
    }

    if (!superseded) {
      this._pdfDoc = newPdfDoc;
      this._pageCache = newPageCache;
      this._renderedBitmaps = newRenderedBitmaps;
      this._previewBitmaps = newPreviewBitmaps;
      this._currentDocId = docId;
      this._currentDocIsHeavy = isHeavyDocument;
    }

    // Superseded loads cache their session with the LOCAL maps so the
    // now-active document's live references are never disturbed.
    const session: CachedDocSession = {
      doc: superseded ? newPdfDoc : this._pdfDoc!,
      pageCache: superseded ? newPageCache : this._pageCache,
      renderedBitmaps: superseded ? newRenderedBitmaps : this._renderedBitmaps,
      previewBitmaps: superseded ? newPreviewBitmaps : this._previewBitmaps,
      range: newRange,
      isEncrypted,
      isHeavyDocument,
      byteLength: data.byteLength,
      meta
    };
    this.touchDocSessionLru(docId, session, superseded);
    if (superseded) {
      this.trimInactiveSessionCaches(session);
    }
    this.evictExcessInactiveSessions();
    if (!superseded && this._docSessions.get(docId) === session) {
      void this.fillMetadataBackground(docId);
    }

    return meta;
  }

  /**
   * Background pass: true per-page sizes (head batch of 30, then tail in
   * yielding chunks of 20) + outline. Mutates the already-returned meta in
   * place and notifies `onDimensionsUpdated` whenever a page differs from the
   * page-1 placeholder.
   */
  private async fillMetadataBackground(
    docId: string | null,
    ephemeral?: {
      doc: pdfjsLib.PDFDocumentProxy;
      byteLength?: number;
      meta: { pageCount: number; pages: PageInfo[]; bookmarks: PDFBookmarkItem[] };
    }
  ): Promise<void> {
    const session = docId ? this._docSessions.get(docId) : undefined;
    if (session) {
      if (session.metaFilled || session.metaFilling) return;
      session.metaFilling = true;
    }
    try {
      const stillOpen = () =>
        docId
          ? this._docSessions.get(docId) === session && this._currentDocId === docId
          : this._pdfDoc === ephemeral?.doc;
      const doc = session?.doc ?? ephemeral?.doc ?? null;
      const meta = session?.meta ?? ephemeral?.meta ?? null;
      if (!doc || !meta || !stillOpen()) return;
      const pageCount = meta.pageCount;

      const docByteLength = session?.byteLength ?? ephemeral?.byteLength ?? 0;
      const skipFullDimCrawl = docByteLength > HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES;
      const headLimit = Math.min(pageCount, skipFullDimCrawl ? 8 : 30);
      let dimsChanged = false;
      const waitForIdleWorker = async (initialDelayMs = 0): Promise<boolean> => {
        if (initialDelayMs > 0) {
          await new Promise(r => setTimeout(r, initialDelayMs));
        }
        while (true) {
          if (!stillOpen()) return false;
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (now < Math.max(this.scrollingActiveUntil, this.displayYieldUntil) || this.isDisplayRenderBusy) {
            await new Promise(r => setTimeout(r, 120));
            continue;
          }
          return true;
        }
      };

      const fetchOne = async (pageNum: number): Promise<void> => {
        if (!stillOpen()) return;
        try {
          const cached = session?.pageCache.get(pageNum - 1);
          const p = cached ?? await doc.getPage(pageNum);
          if (!stillOpen()) {
            if (!cached) {
              try { p.cleanup(); } catch (_) {}
            }
            return;
          }
          const vp = p.getViewport({ scale: 1.0 });
          if (session && !session.pageCache.has(pageNum - 1)) {
            if (session.isHeavyDocument) {
              // On heavy/4000x6000 image PDFs, avoid evicting active viewport pages
              // just to measure background sizes — inspect viewport and release immediately.
              try { p.cleanup(); } catch (_) {}
            } else {
              if (session.pageCache.size >= 24) {
                const oldest = session.pageCache.keys().next().value;
                if (oldest !== undefined && oldest !== pageNum - 1) {
                  const oldPage = session.pageCache.get(oldest);
                  session.pageCache.delete(oldest);
                  if (!this._activeRenderTasks.has(oldest) && !this._activeChunkTasks.has(oldest)) {
                    try { oldPage?.cleanup(); } catch (_) {}
                  }
                }
              }
              session.pageCache.set(pageNum - 1, p);
            }
          }
          const info = meta.pages[pageNum - 1];
          if (
            session &&
            !session.isHeavyDocument &&
            (Math.max(vp.width, vp.height) > 1800 || vp.width * vp.height > 1800 * 1800)
          ) {
            session.isHeavyDocument = true;
            if (this._currentDocId === docId) {
              this._currentDocIsHeavy = true;
            }
          }
          if (info && (Math.abs(info.originalWidth - vp.width) > 0.5 || Math.abs(info.originalHeight - vp.height) > 0.5 || info.rotation !== vp.rotation)) {
            info.width = vp.width;
            info.height = vp.height;
            info.originalWidth = vp.width;
            info.originalHeight = vp.height;
            info.rotation = vp.rotation;
            dimsChanged = true;
          }
        } catch (_) {}
      };

      const batch = async (from: number, to: number) => {
        const CHUNK_SIZE = 4;
        for (let start = from; start <= to; start += CHUNK_SIZE) {
          if (!(await waitForIdleWorker(0))) return;
          const end = Math.min(to, start + CHUNK_SIZE - 1);
          const jobs: Promise<void>[] = [];
          for (let n = start; n <= end; n++) jobs.push(fetchOne(n));
          await Promise.all(jobs);
          if (end < to) {
            await new Promise(r => setTimeout(r, 16));
          }
        }
      };

      if (pageCount >= 2) {
        if (!(await waitForIdleWorker(350))) return;
        await batch(2, headLimit);
        if (!stillOpen()) return;
        if (dimsChanged && docId) {
          this.emitDimensionsUpdated(docId);
          dimsChanged = false;
        }
      }
      // Tail in small chunks with yields between chunks; pause while scrolling/zooming/display rendering.
      // Skip tail crawl on huge (>40 MiB) docs so ChunkedStream doesn't fault the entire file into RAM.
      if (!skipFullDimCrawl) {
        for (let start = headLimit + 1; start <= pageCount; start += 20) {
          if (!(await waitForIdleWorker(0))) return;
          const end = Math.min(pageCount, start + 19);
          await batch(start, end);
          await new Promise(r => setTimeout(r, 16));
          if (!stillOpen()) return;
          if (dimsChanged && docId) {
            this.emitDimensionsUpdated(docId);
            dimsChanged = false;
          }
        }
      }
      if (dimsChanged && docId) this.emitDimensionsUpdated(docId);

      // Outline last: never blocks initial paint or first scroll.
      try {
        if (!(await waitForIdleWorker(0))) return;
        const outline = await doc.getOutline();
        if (!stillOpen()) return;
        if (outline && Array.isArray(outline)) {
          const bookmarks = await this.resolveOutlineItems(doc, outline, () => waitForIdleWorker(0));
          if (!stillOpen()) return;
          meta.bookmarks = bookmarks;
          if (docId) {
            const openDoc = store.openDocuments.get(docId);
            if (openDoc) {
              openDoc.bookmarks = meta.bookmarks;
            }
            if (store.activeDocument?.id === docId) {
              store.activeDocument.bookmarks = meta.bookmarks;
              store.notify();
            }
            this.emitDimensionsUpdated(docId);
          }
        }
      } catch (err) {
        console.warn('Could not extract outline:', err);
      }
      if (session && stillOpen()) {
        session.metaFilled = true;
      }
    } catch (e) {
      console.warn('Background metadata fill failed:', e);
    } finally {
      if (session) {
        session.metaFilling = false;
      }
    }
  }

  private async resolveOutlineItems(
    doc: pdfjsLib.PDFDocumentProxy,
    items: any[],
    yieldIfBusy?: () => Promise<boolean>
  ): Promise<PDFBookmarkItem[]> {
    if (!items || !Array.isArray(items)) return [];
    const resolved: PDFBookmarkItem[] = [];
    let count = 0;
    for (const item of items) {
      if (yieldIfBusy && ++count % 8 === 0) {
        if (!(await yieldIfBusy())) return resolved;
      }
      let pageIndex: number | undefined = typeof item.pageIndex === 'number' ? item.pageIndex : undefined;
      if (pageIndex === undefined && item.dest) {
        try {
          const destArray = typeof item.dest === 'string'
            ? await doc.getDestination(item.dest)
            : (Array.isArray(item.dest) ? item.dest : null);
          if (destArray && destArray.length > 0) {
            const ref = destArray[0];
            if (typeof ref === 'number' && Number.isFinite(ref)) {
              pageIndex = Math.max(0, Math.min(doc.numPages - 1, ref));
            } else if (ref && typeof ref === 'object') {
              const idx = await doc.getPageIndex(ref);
              if (typeof idx === 'number' && Number.isFinite(idx)) {
                pageIndex = Math.max(0, Math.min(doc.numPages - 1, idx));
              }
            }
          }
        } catch (_) {
          // Some malformed outline items have invalid destinations; keep title & children intact
        }
      }
      const children = item.items && Array.isArray(item.items) && item.items.length > 0
        ? await this.resolveOutlineItems(doc, item.items, yieldIfBusy)
        : undefined;
      resolved.push({
        title: typeof item.title === 'string' ? item.title : String(item.title || ''),
        dest: item.dest,
        pageIndex,
        items: children
      });
    }
    return resolved;
  }

  /**
   * Reconstructs any native /Ink annotations in `bytes` as veditor pen
   * strokes, reading their raw vector /InkList points (never the /AP raster)
   * so they render through the same smoothed, resolution-independent spline
   * pipeline as strokes drawn in the app. Pure and side-effect free —
   * callers decide whether/where to add the results; called once per file
   * open, never on every reload, so re-opening a session never duplicates
   * strokes that were already imported.
   */
  private _lastExtractedBookmarks: UserBookmarkItem[] = [];
  private _lastExtractedFormValues: Record<string, string | boolean> = {};

  public getLastExtractedUserBookmarks(): UserBookmarkItem[] {
    return this._lastExtractedBookmarks;
  }

  public getLastExtractedFormValues(): Record<string, string | boolean> {
    return this._lastExtractedFormValues;
  }

  public parseVEditorStateFromDoc(pdfDoc: PDFDocument): {
    userBookmarks: UserBookmarkItem[];
    compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }>;
    formValues: Record<string, string | boolean>;
  } {
    const userBookmarks: UserBookmarkItem[] = [];
    const compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }> = [];
    const formValues: Record<string, string | boolean> = {};
    try {
      const rawObj = pdfDoc.context.lookup(pdfDoc.catalog.get(PDFName.of('VEditorState')));
      const jsonStr =
        rawObj instanceof PDFHexString || rawObj instanceof PDFString
          ? decodePdfText(rawObj)
          : undefined;
      if (!jsonStr) return { userBookmarks, compositeAnnotations, formValues };
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed?.userBookmarks)) {
        for (const bm of parsed.userBookmarks) {
          if (bm && typeof bm.id === 'string' && typeof bm.title === 'string' && typeof bm.pageIndex === 'number') {
            userBookmarks.push({
              id: bm.id,
              title: bm.title,
              pageIndex: bm.pageIndex,
              ...(typeof bm.note === 'string' && bm.note.trim() ? { note: bm.note.trim() } : {}),
              createdAt: typeof bm.createdAt === 'number' ? bm.createdAt : Date.now(),
              ...(typeof bm.updatedAt === 'number' ? { updatedAt: bm.updatedAt } : {})
            });
          }
        }
      }
      if (parsed?.compositeAnnotations && typeof parsed.compositeAnnotations === 'object') {
        for (const [pageKey, list] of Object.entries(parsed.compositeAnnotations)) {
          const pageIndex = Number(pageKey);
          if (!Number.isInteger(pageIndex) || pageIndex < 0 || !Array.isArray(list)) continue;
          for (const ann of list) {
            if (ann && typeof ann === 'object' && typeof (ann as any).id === 'string' && typeof (ann as any).type === 'string') {
              compositeAnnotations.push({ pageIndex, annotation: { ...(ann as Annotation), pageIndex } });
            }
          }
        }
      }
      if (parsed?.formValues && typeof parsed.formValues === 'object') {
        for (const [key, val] of Object.entries(parsed.formValues)) {
          if (typeof val === 'string' || typeof val === 'boolean') {
            formValues[key] = val;
          }
        }
      }
    } catch (e) {
      console.warn('Failed to parse VEditorState from PDF catalog:', e);
    }
    return { userBookmarks, compositeAnnotations, formValues };
  }

  public async extractNativeAnnotations(
    bytes: Uint8Array,
    password?: string,
    reuseLoadedDoc: boolean = false
  ) {
    const prefetched = this.prefetched.get(bytes);
    if (prefetched) {
      this.prefetched.delete(bytes);
      this._lastExtractedBookmarks = prefetched.userBookmarks;
      this._lastExtractedFormValues = prefetched.formValues;
      const inkStrokes = await this.extractNativeInkStrokes(
        bytes,
        prefetched.toolMap,
        prefetched.metaMap,
        password,
        reuseLoadedDoc,
        prefetched.inkNames,
        prefetched.inkPages,
        prefetched.inkDelta,
        prefetched.inkSource
      );
      return [...inkStrokes, ...prefetched.importedNative, ...prefetched.compositeAnnotations];
    }
    // Consume the negative result only for the same buffer used at open.
    const alreadyScanned = this.cleanScans.delete(bytes);
    const scanKind = alreadyScanned ? 'none' : classifyPdfAnnotationScan(bytes);
    if (scanKind === 'none') {
      this._lastExtractedBookmarks = [];
      this._lastExtractedFormValues = {};
      return [];
    }
    let indexed: Awaited<ReturnType<typeof indexPdfForDisplay>> = null;
    try {
      indexed = await indexPdfForDisplay(bytes);
    } catch {
      indexed = null;
    }
    if (
      !indexed &&
      ((scanKind === 'objstm-only' && bytes.byteLength > HEAVY_OBJSTM_ONLY_SKIP_BYTES) ||
        (bytes.byteLength > HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES && !bytesMayContainEditablePdfLibState(bytes)))
    ) {
      this._lastExtractedBookmarks = [];
      this._lastExtractedFormValues = {};
      return [];
    }
    const pdfDoc = indexed?.doc ?? await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const { userBookmarks, compositeAnnotations, formValues } = this.parseVEditorStateFromDoc(pdfDoc);
    this._lastExtractedBookmarks = userBookmarks;
    this._lastExtractedFormValues = formValues;

    let toolMap: Map<string, 'pen' | 'highlighter'> | undefined;
    let metaMap: ReturnType<typeof extractNativeInkMetaMap> | undefined;
    let inkNames = new Map<string, string>();
    const inkPages = pdfDoc.isEncrypted ? undefined : collectInkPageIndices(pdfDoc);
    if (pdfDoc.isEncrypted ? bytesMayContainInkAnnotations(bytes) : inkPages!.length > 0) {
      try {
        toolMap = extractNativeInkToolMap(pdfDoc);
        metaMap = extractNativeInkMetaMap(pdfDoc);
      } catch (_) {}
      try {
        inkNames = inkNamesByReference(pdfDoc);
      } catch (_) {}
    }

    let importedNative: Array<{ pageIndex: number; annotation: Annotation }>;
    let inkDelta: Uint8Array | undefined;
    let inkSource: InkOnlySource | undefined;
    if (!pdfDoc.isEncrypted && inkPages && inkPages.length > 0) {
      const pages = pdfDoc.getPages();
      const annotsBefore = pages.map(p => p.node.get(PDFName.of('Annots')));
      const stripped = importAndStripNativeAnnotations(pdfDoc);
      importedNative = stripped.importedNative;
      const anyInkPageStripped = stripped.nativeStripped && inkPages.some(
        idx => pages[idx]?.node.get(PDFName.of('Annots')) !== annotsBefore[idx]
      );
      const remainingHeavyOnInkPage = hasHeavyNonInkAnnotOnInkPages(pdfDoc, inkPages);
      if (remainingHeavyOnInkPage || (!indexed && anyInkPageStripped)) {
        try {
          inkSource = await buildInkOnlyPdfSource(pdfDoc, inkPages, inkNames);
        } catch {}
      }
      if (!inkSource && indexed && stripped.nativeStripped) {
        inkDelta = indexed.renderDelta();
      }
    } else {
      importedNative = importNativeAnnotations(pdfDoc);
    }

    const inkStrokes = await this.extractNativeInkStrokes(
      bytes,
      toolMap,
      metaMap,
      password,
      reuseLoadedDoc,
      inkNames,
      inkPages,
      inkDelta,
      inkSource
    );
    return [...inkStrokes, ...importedNative, ...compositeAnnotations];
  }

  public async extractNativeInkStrokes(
    bytes: Uint8Array,
    toolMap?: Map<string, 'pen' | 'highlighter'>,
    metaMap?: ReturnType<typeof extractNativeInkMetaMap>,
    password?: string,
    reuseLoadedDoc: boolean = false,
    inkNames?: ReadonlyMap<string, string>,
    inkPages?: readonly number[],
    inkDelta?: Uint8Array,
    inkSource?: InkOnlySource
  ): Promise<Array<{ pageIndex: number; annotation: PenAnnotation | HighlighterAnnotation }>> {
    if (inkSource ? !inkSource.pageMap.length : (inkPages ? !inkPages.length : !bytesMayContainInkAnnotations(bytes))) return [];
    const results: Array<{ pageIndex: number; annotation: PenAnnotation | HighlighterAnnotation }> = [];
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let range: MemoryPDFDataRangeTransport | null = null;
    try {
      let doc: pdfjsLib.PDFDocumentProxy;
      // NEVER reuse `_pdfDoc` when `loadFromBytes` stripped `/Ink` + native annotations from its copy,
      // or when an ink-only source/delta is needed to skip heavy non-ink annotations on ink pages.
      if (!inkSource && !inkDelta?.length && reuseLoadedDoc && this._pdfDoc && !this._strippedPdfDocs.has(this._pdfDoc)) {
        doc = this._pdfDoc;
      } else {
        await ensurePdfWorkerReady();
        const source = inkSource
          ? await openPdfSource(inkSource.bytes, {
              ...pdfResourceOptions(),
              verbosity: 0
            })
          : await openPdfSource(bytes, {
              ...(password ? { password } : {}),
              ...pdfResourceOptions(),
              verbosity: 0
            }, inkDelta);
        loadingTask = source.task;
        range = source.range;
        doc = source.doc;
      }

      const effectiveInkNames = inkSource ? inkSource.inkNames : inkNames;
      const pageCountToScan = inkSource ? inkSource.pageMap.length : (inkPages?.length ?? doc.numPages);
      for (let i = 0; i < pageCountToScan; i++) {
        const pdfPageNum = inkSource ? i + 1 : (inkPages?.[i] ?? i) + 1;
        const targetPageIndex = inkSource ? inkSource.pageMap[i] : (inkPages?.[i] ?? i);
        const page = await doc.getPage(pdfPageNum);
        try {
          const annotations = await page.getAnnotations({ intent: 'display' }).catch(() => []);
          const inkAnnotations = annotations.filter((a: any) => a.subtype === 'Ink' && Array.isArray(a.inkLists) && a.inkLists.length > 0);
          if (inkAnnotations.length === 0) continue;

          const viewport = page.getViewport({ scale: 1.0 });
          for (const a of inkAnnotations) {
            const rawColor = (a as any).color ?? (a as any).C;
            const colorEntries = rawColor != null
              ? Array.from(rawColor as ArrayLike<number>)
              : [];
            const color = colorEntries.length >= 3
              ? `#${colorEntries.slice(0, 3).map((c: number) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')}`
              : '#000000';
            const width = Number.isFinite(a.borderStyle?.width) && a.borderStyle.width > 0 ? a.borderStyle.width : 1.5;
            const annotationName = typeof a.annotationName === 'string' && a.annotationName
              ? a.annotationName
              : (effectiveInkNames?.get(a.id) ?? a.id ?? '');
            const inkMeta = annotationName ? metaMap?.get(annotationName) : undefined;
            const opacity = typeof inkMeta?.opacity === 'number' && Number.isFinite(inkMeta.opacity)
              ? inkMeta.opacity
              : (Number.isFinite(a.opacity) ? a.opacity : 1);

            const isHighlighter =
              inkMeta?.tool === 'highlighter' ||
              (annotationName && toolMap?.get(annotationName) === 'highlighter') ||
              (!inkMeta?.tool && opacity <= 0.5 && width >= 10);

            const lists = a.inkLists as number[][];
            for (let listIndex = 0; listIndex < lists.length; listIndex++) {
              const list = lists[listIndex];
              const points: StrokePoint[] = [];
              for (let p = 0; p + 1 < list.length; p += 2) {
                const [vx, vy] = viewport.convertToViewportPoint(list[p], list[p + 1]);
                points.push({ x: vx, y: vy, pressure: 0.5 });
              }
              if (points.length === 0) continue;
              if (points.length === 1) {
                points.push({ ...points[0] });
              }

              let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
              for (const pt of points) {
                if (pt.x < minX) minX = pt.x;
                if (pt.y < minY) minY = pt.y;
                if (pt.x > maxX) maxX = pt.x;
                if (pt.y > maxY) maxY = pt.y;
              }

              const now = Date.now();
              const annotId = lists.length > 1
                ? `${annotationName || `ink_${Math.random().toString(36).slice(2, 10)}_${now.toString(36)}`}#${listIndex}`
                : (annotationName || `ink_${Math.random().toString(36).slice(2, 10)}_${now.toString(36)}`);

              if (isHighlighter) {
                const effOpacity = Math.max(0.05, Math.min(1, opacity));
                const hlColor = color.startsWith('#') && color.length === 7
                  ? `rgba(${parseInt(color.slice(1, 3), 16)}, ${parseInt(color.slice(3, 5), 16)}, ${parseInt(color.slice(5, 7), 16)}, ${effOpacity})`
                  : color;
                results.push({
                  pageIndex: targetPageIndex,
                  annotation: {
                    id: annotId,
                    pageIndex: targetPageIndex,
                    layerId: 'default',
                    type: 'highlighter',
                    box: { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) },
                    createdAt: now,
                    updatedAt: now,
                    opacity: effOpacity,
                    points,
                    color: hlColor,
                    strokeWidth: width,
                    blendMode: 'source-over',
                    tipShape: inkMeta?.tipShape || 'round'
                  }
                });
              } else {
                results.push({
                  pageIndex: targetPageIndex,
                  annotation: {
                    id: annotId,
                    pageIndex: targetPageIndex,
                    layerId: 'default',
                    type: 'pen',
                    box: { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) },
                    createdAt: now,
                    updatedAt: now,
                    opacity,
                    points,
                    color,
                    strokeWidth: width,
                    ...(inkMeta?.calligraphy?{penMode:'calligraphy' as const}:{}),
                    pressureEnabled: false,
                    smoothing: false,
                    strokeSmoothing: 'none'
                  }
                });
              }
            }
          }
        } finally {
          if (
            doc !== this._pdfDoc ||
            (!this._pageCache.has(targetPageIndex) &&
              !this._activeRenderTasks.has(targetPageIndex) &&
              !this._activeChunkTasks.has(targetPageIndex))
          ) {
            try { page.cleanup?.(); } catch (_) {}
          }
        }
      }
    } catch (e) {
      console.warn('Could not import native ink annotations:', e);
    } finally {
      try { range?.abort(); } catch (_) {}
      await this.disposeLoadingTask(loadingTask);
    }
    return results;
  }

  /**
   * Renders a specific page onto an HTML5 Canvas with high-DPI scaling.
   */
  public cancelPageRender(pageIndex: number, includeChunk: boolean = true): void {
    if (this._activeRenderTasks.has(pageIndex)) {
      try {
        this._activeRenderTasks.get(pageIndex).cancel();
      } catch (e) {
        // ignored
      }
      this._activeRenderTasks.delete(pageIndex);
      this._activeRenderKeys.delete(pageIndex);
      this._activeRenderTargets.delete(pageIndex);
    }
    if (includeChunk) {
      this.cancelPageChunkRender(pageIndex);
    }
  }

  public cancelPageChunkRender(pageIndex: number): void {
    if (this._activeChunkTasks.has(pageIndex)) {
      try {
        this._activeChunkTasks.get(pageIndex).cancel();
      } catch (e) {
        // ignored
      }
      this._activeChunkTasks.delete(pageIndex);
      this._activeChunkKeys.delete(pageIndex);
    }
  }

  public clearBitmapCache(): void {
    for (const [, entry] of this._renderedBitmaps) {
      if (entry.canvas) {
        entry.canvas.width = 0;
        entry.canvas.height = 0;
      }
    }
    this._renderedBitmaps.clear();
    for (const [, entry] of this._previewBitmaps) {
      if (entry.canvas) {
        entry.canvas.width = 0;
        entry.canvas.height = 0;
      }
    }
    this._previewBitmaps.clear();
  }

  /** Lookahead for the viewport. A preview never satisfies an exact raster request. */
  public async warmScrollPreview(pageIndex: number, signal: AbortSignal, rotation = 0): Promise<void> {
    const doc = this._pdfDoc;
    const angle = ((rotation % 360) + 360) % 360;
    if (!doc || signal.aborted || this.findAnyBitmap(pageIndex, angle) || this._activeRenderTasks.has(pageIndex)) return;
    const canvas = await this.renderThumbnail(pageIndex, SCROLL_PREVIEW_EDGE, SCROLL_PREVIEW_EDGE, signal, 'scroll', angle);
    if (!canvas) return;
    try {
      if (doc !== this._pdfDoc || signal.aborted || this.findAnyBitmap(pageIndex, angle)) return;
      this.saveLightweightPreview({
        pageIndex, canvas, width: canvas.width, height: canvas.height, scale: 0, rotation: angle,
      });
    } finally {
      this.zeroCanvas(canvas);
    }
  }

  public paintScrollPreview(pageIndex: number, canvas: HTMLCanvasElement, rotation: number): boolean {
    const cached = this.findAnyBitmap(pageIndex, ((rotation % 360) + 360) % 360);
    if (!cached) return false;
    const ratio = Math.min(1, SCROLL_PREVIEW_EDGE / Math.max(cached.width, cached.height));
    return blitPdfBitmap(cached.canvas, canvas, Math.max(1, Math.round(cached.width * ratio)),
      Math.max(1, Math.round(cached.height * ratio)), getActiveReadingTint(), false, false);
  }

  public hasCachedBitmap(pageIndex: number): boolean {
    return this.findAnyBitmap(pageIndex) !== undefined;
  }

  public hasFullResBitmap(pageIndex: number, rotation: number = 0): boolean {
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;
    const prefix = `${pageIndex}@`;
    for (const [key, entry] of this._renderedBitmaps) {
      if (
        key.startsWith(prefix) &&
        entry.rotation === totalRotation &&
        entry.width > 0 &&
        entry.height > 0 &&
        entry.canvas &&
        entry.canvas.width > 0 &&
        entry.canvas.height > 0
      ) {
        return true;
      }
    }
    return false;
  }

  public hasExactCachedBitmap(pageIndex: number, scale: number, rotation: number = 0): boolean {
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;
    const entry = this._renderedBitmaps.get(bitmapKey(pageIndex, scale, totalRotation));
    return Boolean(
      entry &&
      entry.width > 0 &&
      entry.height > 0 &&
      entry.canvas &&
      entry.canvas.width > 0 &&
      entry.canvas.height > 0
    );
  }

  /**
   * Synchronously paints any cached full-res or lightweight preview bitmap onto
   * `canvas` so fast-scrolled pages appear instantly without hitting the worker.
   */
  public blitCachedPreview(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    scale: number = 1.0,
    rotation: number = 0
  ): boolean {
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;
    const exact = this._renderedBitmaps.get(bitmapKey(pageIndex, scale, totalRotation));
    const exactValid = exact && exact.canvas && exact.canvas.width > 0 && exact.canvas.height > 0 ? exact : undefined;
    const cached = exactValid ?? this.findAnyBitmap(pageIndex, totalRotation);
    if (
      !cached ||
      cached.rotation !== totalRotation ||
      cached.width <= 0 ||
      cached.height <= 0 ||
      !cached.canvas ||
      cached.canvas.width <= 0 ||
      cached.canvas.height <= 0
    ) {
      return false;
    }
    return blitPdfBitmap(cached.canvas, canvas, cached.width, cached.height, getActiveReadingTint(), !exactValid);
  }

  private saveLightweightPreview(entry: CachedBitmap): void {
    this.saveLightweightPreviewToMap(entry, this._previewBitmaps, this._currentDocIsHeavy);
  }

  private saveLightweightPreviewToMap(
    entry: CachedBitmap,
    targetMap: Map<number, CachedBitmap>,
    isHeavy: boolean,
    maxPreviewsOverride?: number
  ): void {
    if (typeof document === 'undefined' || !entry.canvas || entry.width <= 0 || entry.height <= 0) return;
    const maxPreviews = maxPreviewsOverride ?? (isHeavy ? 32 : 64);
    if (maxPreviews <= 0) return;
    const existing = targetMap.get(entry.pageIndex);
    if (existing && existing.rotation === entry.rotation) return;
    const maxDim = entry.scale === 0 ? SCROLL_PREVIEW_EDGE : EVICTED_PREVIEW_EDGE;
    const ratio = Math.min(1, maxDim / Math.max(entry.width, entry.height));
    const pw = Math.max(1, Math.round(entry.width * ratio));
    const ph = Math.max(1, Math.round(entry.height * ratio));
    const preview = document.createElement('canvas');
    preview.width = pw;
    preview.height = ph;
    const pctx = preview.getContext('2d');
    if (!pctx) {
      preview.width = 0;
      preview.height = 0;
      return;
    }
    pctx.imageSmoothingEnabled = true;
    pctx.imageSmoothingQuality = 'low';
    pctx.drawImage(entry.canvas, 0, 0, pw, ph);

    if (existing) {
      this.zeroCanvas(existing.canvas);
      targetMap.delete(entry.pageIndex);
    }
    targetMap.set(entry.pageIndex, {
      pageIndex: entry.pageIndex,
      width: pw,
      height: ph,
      scale: entry.scale * ratio,
      rotation: entry.rotation,
      canvas: preview
    });
    this.trimPreviewCache(targetMap, maxPreviews);
  }

  // Spend the old thumbnail budget on fewer, sharper previews close to the
  // viewport. Apply the smaller inactive budget even if the count still fits.
  private trimPreviewCache(cache: Map<number, CachedBitmap>, limit: number): void {
    const pixelBudget = limit * EVICTED_PREVIEW_EDGE ** 2;
    let pixels = 0;
    for (const entry of cache.values()) pixels += entry.width * entry.height;
    for (const [index, entry] of cache) {
      if (cache.size <= limit && pixels <= pixelBudget) break;
      pixels -= entry.width * entry.height;
      this.zeroCanvas(entry.canvas);
      cache.delete(index);
    }
  }

  /** Any cached scale of a page (full-res first, then lightweight preview) for instant recall. */
  private findAnyBitmap(pageIndex: number, requiredRotation?: number): CachedBitmap | undefined {
    const prefix = `${pageIndex}@`;
    for (const [key, entry] of this._renderedBitmaps) {
      if (
        key.startsWith(prefix) &&
        (requiredRotation === undefined || entry.rotation === requiredRotation) &&
        entry.canvas &&
        entry.canvas.width > 0 &&
        entry.canvas.height > 0
      ) {
        return entry;
      }
    }
    const preview = this._previewBitmaps.get(pageIndex);
    if (
      preview &&
      (requiredRotation === undefined || preview.rotation === requiredRotation) &&
      preview.canvas &&
      preview.canvas.width > 0 &&
      preview.canvas.height > 0
    ) {
      return preview;
    }
    return undefined;
  }

  private cachePageProxy(pageIndex: number, page: pdfjsLib.PDFPageProxy): void {
    const maxPageCache = this._currentDocIsHeavy ? 3 : 24;
    cachePageProxyLru(
      this._pageCache,
      pageIndex,
      page,
      maxPageCache,
      (k) => this._activeRenderTasks.has(k) || this._activeChunkTasks.has(k)
    );
  }

  private trimBitmapCacheForIncoming(incomingPixels: number, preserveKey?: string): void {
    const bufferPages = Math.max(1, Math.min(8, store.appSettings.maxRenderBufferPages || 3));
    const maxCachedBitmaps = this._currentDocIsHeavy
      ? Math.max(4, Math.min(8, bufferPages + 2))
      : store.zoom > 2.4
        ? Math.max(6, bufferPages + 3)
        : Math.max(12, bufferPages * 3 + 6);
    const maxTotalPixels = isElectron()
      ? (this._currentDocIsHeavy ? 16 * 1024 * 1024 : 32 * 1024 * 1024)
      : (this._currentDocIsHeavy ? 24 * 1024 * 1024 : 48 * 1024 * 1024);

    let totalCachedPixels = 0;
    for (const [k, entry] of this._renderedBitmaps) {
      if (k !== preserveKey) totalCachedPixels += entry.width * entry.height;
    }

    while (
      this._renderedBitmaps.size > 0 &&
      (this._renderedBitmaps.size >= maxCachedBitmaps || totalCachedPixels + incomingPixels > maxTotalPixels * viewBudget.bitmapScale)
    ) {
      let oldestKey: string | undefined;
      for (const k of this._renderedBitmaps.keys()) {
        if (k !== preserveKey) {
          oldestKey = k;
          break;
        }
      }
      if (oldestKey === undefined) break;
      const entry = this._renderedBitmaps.get(oldestKey);
      if (entry) {
        totalCachedPixels = Math.max(0, totalCachedPixels - entry.width * entry.height);
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now >= this.scrollingActiveUntil) {
          this.saveLightweightPreview(entry);
        }
        if (entry.canvas) {
          entry.canvas.width = 0;
          entry.canvas.height = 0;
        }
      }
      this._renderedBitmaps.delete(oldestKey);
    }
  }

  /**
   * Renders a page in bounded horizontal strips using PDF.js viewport offset clipping
   * (`offsetX`/`offsetY`), keeping intermediate GPU/OffscreenCanvas allocations within
   * `maxTilePixels` even for multi-thousand-pixel image pages.
   */
  private async renderPageToOffscreen(
    page: pdfjsLib.PDFPageProxy,
    pageIndex: number,
    offscreen: HTMLCanvasElement,
    offCtx: CanvasRenderingContext2D,
    renderScale: number,
    totalRotation: number,
    targetWidth: number,
    targetHeight: number,
    renderDocId: string | null,
    targetCanvas: HTMLCanvasElement,
    renderKey: string,
    useTiled: boolean,
    maxTilePixels: number
  ): Promise<void> {
    offCtx.fillStyle = '#ffffff';
    offCtx.fillRect(0, 0, targetWidth, targetHeight);

    const isStillValid = () =>
      renderDocId === this._currentDocId &&
      (!targetCanvas.dataset.docId || !renderDocId || targetCanvas.dataset.docId === renderDocId);

    const tilePlan = useTiled
      ? computePageTilePlan(targetWidth, targetHeight, maxTilePixels, 1024)
      : [{ x: 0, y: 0, width: targetWidth, height: targetHeight }];

    if (tilePlan.length <= 1) {
      const viewport = page.getViewport({ scale: renderScale, rotation: totalRotation });
      this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const task = page.render({
        canvas: offscreen,
        canvasContext: offCtx,
        viewport,
        intent: 'display',
        annotationMode: pdfjsLib.AnnotationMode.ENABLE
      });
      task.onContinue = this.continueDisplayRender;
      let cancelled = false;
      const controller = {
        cancel: () => {
          cancelled = true;
          try { task.cancel(); } catch (_) {}
        }
      };
      this._activeRenderTasks.set(pageIndex, controller);
      this._activeRenderKeys.set(pageIndex, renderKey);
      this._activeRenderTargets.set(pageIndex, targetCanvas);
      try {
        await task.promise;
        if (cancelled) {
          const cancelErr = new Error('Rendering cancelled');
          cancelErr.name = 'RenderingCancelledException';
          throw cancelErr;
        }
      } finally {
        if (this._activeRenderTasks.get(pageIndex) === controller) {
          this._activeRenderTasks.delete(pageIndex);
          this._activeRenderKeys.delete(pageIndex);
          this._activeRenderTargets.delete(pageIndex);
        }
      }
      return;
    }

    // Progressive tiled strip rendering: reuse one bounded tileCanvas across strips.
    const tileCanvas = document.createElement('canvas');
    let cancelled = false;
    let currentSubTask: any = null;
    const stripController = {
      cancel: () => {
        cancelled = true;
        try { currentSubTask?.cancel?.(); } catch (_) {}
      }
    };
    this._activeRenderTasks.set(pageIndex, stripController);
    this._activeRenderKeys.set(pageIndex, renderKey);
    this._activeRenderTargets.set(pageIndex, targetCanvas);

    try {
      for (const tile of tilePlan) {
        if (cancelled || !isStillValid() || !targetCanvas.isConnected) {
          const cancelErr = new Error('Rendering cancelled');
          cancelErr.name = 'RenderingCancelledException';
          throw cancelErr;
        }
        if (tileCanvas.width !== tile.width || tileCanvas.height !== tile.height) {
          tileCanvas.width = tile.width;
          tileCanvas.height = tile.height;
        }
        const tileCtx = tileCanvas.getContext('2d', { alpha: false });
        if (!tileCtx) {
          throw new Error(`Could not allocate tile 2D context (${tile.width}x${tile.height})`);
        }
        tileCtx.fillStyle = '#ffffff';
        tileCtx.fillRect(0, 0, tile.width, tile.height);

        const stripViewport = page.getViewport({
          scale: renderScale,
          rotation: totalRotation,
          offsetX: -tile.x,
          offsetY: -tile.y
        });
        this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        currentSubTask = page.render({
          canvas: tileCanvas,
          canvasContext: tileCtx,
          viewport: stripViewport,
          intent: 'display',
          annotationMode: pdfjsLib.AnnotationMode.ENABLE
        });
        currentSubTask.onContinue = this.continueDisplayRender;
        await currentSubTask.promise;
        currentSubTask = null;
        if (tileCtx.isContextLost?.()) throw new Error('Lost PDF tile context');

        if (cancelled || !isStillValid() || !targetCanvas.isConnected) {
          const cancelErr = new Error('Rendering cancelled');
          cancelErr.name = 'RenderingCancelledException';
          throw cancelErr;
        }
        offCtx.drawImage(tileCanvas, tile.x, tile.y, tile.width, tile.height);

        // Keep the last complete frame until every strip is ready. A partial
        // blit marks the page rendered even if scrolling cancels the next strip.
        if (tile !== tilePlan[tilePlan.length - 1]) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (
            now < this.scrollingActiveUntil &&
            typeof window !== 'undefined' &&
            typeof window.requestAnimationFrame === 'function'
          ) {
            await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
          } else {
            await new Promise<void>((r) => setTimeout(r, 0));
          }
        }
      }
    } finally {
      tileCanvas.width = 0;
      tileCanvas.height = 0;
      if (this._activeRenderTasks.get(pageIndex) === stripController) {
        this._activeRenderTasks.delete(pageIndex);
        this._activeRenderKeys.delete(pageIndex);
        this._activeRenderTargets.delete(pageIndex);
      }
    }
  }

  public async renderPageToCanvas(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    scale: number = 1.0,
    rotation: number = 0
  ): Promise<void> {
    if (!this._pdfDoc) return;
    const renderDocId = this._currentDocId;
    const activeProxy = this._pdfDoc;

    const dpr = effectiveDpr();
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;

    // Fast path: if we already have an exact cached bitmap for this page/scale/rotation,
    // blit it synchronously (applying Dark Mode tones if active) without async work.
    const activeTint = getActiveReadingTint();
    const exactKey = bitmapKey(pageIndex, scale, totalRotation);
    const exactCached = this._renderedBitmaps.get(exactKey);
    if (
      exactCached &&
      exactCached.width > 0 &&
      exactCached.height > 0 &&
      exactCached.canvas &&
      exactCached.canvas.width > 0 &&
      exactCached.canvas.height > 0 &&
      blitPdfBitmap(exactCached.canvas, canvas, exactCached.width, exactCached.height, activeTint, false)
    ) {
      this._renderedBitmaps.delete(exactKey);
      this._renderedBitmaps.set(exactKey, exactCached);
      return;
    }

    let page = this._pageCache.get(pageIndex);
    if (page) {
      this.cachePageProxy(pageIndex, page);
    } else {
      try {
        page = await activeProxy.getPage(pageIndex + 1);
      } catch (e) {
        if (renderDocId === this._currentDocId && canvas.isConnected) {
          canvas.dataset.renderError = '1';
          canvas.parentElement?.classList.remove('is-page-rendered');
          canvas.parentElement?.classList.add('is-page-render-error');
        }
        return;
      }
      // Stale fetch after a tab switch or disconnected canvas must not pollute or leak page resources.
      if (
        renderDocId !== this._currentDocId ||
        this._pdfDoc !== activeProxy ||
        !canvas.isConnected ||
        (canvas.dataset.docId && renderDocId && canvas.dataset.docId !== renderDocId)
      ) {
        if (
          this._pdfDoc !== activeProxy ||
          (!this._pageCache.has(pageIndex) &&
            !this._activeRenderTasks.has(pageIndex) &&
            !this._activeChunkTasks.has(pageIndex))
        ) {
          try { page.cleanup?.(); } catch (_) {}
        }
        return;
      }

      // Keep active heavy pages warm in a bounded LRU cache instead of re-decoding on every zoom/pan.
      this.cachePageProxy(pageIndex, page);

      // Heal placeholder geometry & dynamically detect heavy later pages (e.g. page 1 small, page 2+ 4000x6000)
      try {
        const session = renderDocId ? this._docSessions.get(renderDocId) : undefined;
        const info = session?.meta.pages[pageIndex];
        const vp1 = page.getViewport({ scale: 1.0 });
        if (Math.max(vp1.width, vp1.height) > 1800 || vp1.width * vp1.height > 1800 * 1800) {
          this._currentDocIsHeavy = true;
          if (session) session.isHeavyDocument = true;
        }
        if (info && (Math.abs(info.originalWidth - vp1.width) > 0.5 || Math.abs(info.originalHeight - vp1.height) > 0.5 || info.rotation !== vp1.rotation)) {
          info.width = vp1.width;
          info.height = vp1.height;
          info.originalWidth = vp1.width;
          info.originalHeight = vp1.height;
          info.rotation = vp1.rotation;
          if (renderDocId) this.emitDimensionsUpdated(renderDocId);
        }
      } catch (_) {}
    }

    const vp1 = page.getViewport({ scale: 1.0, rotation: totalRotation });
    const maxDim = this._currentDocIsHeavy
      ? (scale > 2.2 ? 1920 : (isElectron() ? 2400 : 3072))
      : (scale > 2.2 ? 2048 : ADAPTIVE_CANVAS_MAX_DIMENSION);
    const maxPixels = this._currentDocIsHeavy
      ? (scale > 2.2 ? 1920 * 1920 : (isElectron() ? 2_400_000 : 4_800_000))
      : (scale > 2.2 ? 2048 * 2048 : ADAPTIVE_CANVAS_MAX_PIXELS);

    const { width: targetWidth, height: targetHeight, renderScale } = computeSafeTargetRasterSize(
      vp1.width,
      vp1.height,
      scale,
      dpr,
      maxDim,
      maxPixels
    );

    // The small scroll canvas stays visible underneath until the real raster
    // arrives. Stretching it into a second full-size texture here also marked
    // cancelled renders as complete, leaving the page blurry on return.
    const cached = this._renderedBitmaps.get(exactKey) ?? this.findAnyBitmap(pageIndex, totalRotation);
    if (cached && cached !== this._previewBitmaps.get(pageIndex) && cached.canvas.width > 0 && cached.canvas.height > 0) {
      const blitted = blitPdfBitmap(cached.canvas, canvas, targetWidth, targetHeight, getActiveReadingTint(), true);
      if (
        blitted &&
        cached.scale === scale &&
        cached.rotation === totalRotation &&
        cached.width === targetWidth &&
        cached.height === targetHeight
      ) {
        return;
      }
    }

    const renderKey = `${exactKey}|${targetWidth}x${targetHeight}|${getActiveReadingTint()}`;
    if (
      this._activeRenderTasks.has(pageIndex) &&
      this._activeRenderKeys.get(pageIndex) === renderKey &&
      this._activeRenderTargets.get(pageIndex) === canvas
    ) {
      return;
    }

    this.cancelPageRender(pageIndex, false);

    // Proactively enforce cache memory limits before allocating offscreen canvas
    this.trimBitmapCacheForIncoming(targetWidth * targetHeight, exactKey);

    // A normal laptop-size scan fits in one pass. Each strip would replay
    // the same PDF operators and upload the same source image all over again.
    const tilePixelThreshold = this._currentDocIsHeavy && viewBudget.bitmapScale < 1 ? 2_400_000 : 3_200_000;
    const tileBudget = this._currentDocIsHeavy ? 900_000 : 1_500_000;
    const shouldTilePrimary = targetWidth * targetHeight > tilePixelThreshold;

    const attemptRenderTier = async (
      attemptWidth: number,
      attemptHeight: number,
      attemptScale: number,
      useTiled: boolean,
      subTilePixels: number,
      recovery = false
    ): Promise<HTMLCanvasElement | null> => {
      const offscreen = document.createElement('canvas');
      offscreen.width = attemptWidth;
      offscreen.height = attemptHeight;
      const offCtx = offscreen.getContext('2d', { alpha: false, willReadFrequently: recovery });
      if (!offCtx) {
        offscreen.width = 0;
        offscreen.height = 0;
        return null;
      }
      try {
        await this.renderPageToOffscreen(
          page!,
          pageIndex,
          offscreen,
          offCtx,
          attemptScale,
          totalRotation,
          attemptWidth,
          attemptHeight,
          renderDocId,
          canvas,
          renderKey,
          useTiled,
          subTilePixels
        );
        if (offCtx.isContextLost?.()) throw new Error('Lost PDF page context');
        if (this._currentDocIsHeavy && hasMissingScan(page!, offscreen)) {
          throw new Error('PDF.js could not decode the scanned page');
        }
        return offscreen;
      } catch (tierErr: any) {
        offscreen.width = 0;
        offscreen.height = 0;
        throw tierErr;
      }
    };

    const commitRenderedOffscreen = (
      offscreen: HTMLCanvasElement,
      w: number,
      h: number
    ): void => {
      if (!blitPdfBitmap(offscreen, canvas, w, h, getActiveReadingTint(), false)) {
        offscreen.width = offscreen.height = 0;
        throw new Error('Could not display PDF page');
      }
      for (const [k, entry] of this._renderedBitmaps) {
        if (entry.pageIndex === pageIndex && k !== exactKey) {
          if (entry.canvas) {
            entry.canvas.width = 0;
            entry.canvas.height = 0;
          }
          this._renderedBitmaps.delete(k);
        }
      }
      this.trimBitmapCacheForIncoming(w * h, exactKey);

      const prevExact = this._renderedBitmaps.get(exactKey);
      if (prevExact?.canvas && prevExact.canvas !== offscreen) {
        prevExact.canvas.width = 0;
        prevExact.canvas.height = 0;
      }
      this._renderedBitmaps.set(exactKey, {
        pageIndex,
        width: w,
        height: h,
        scale,
        rotation: totalRotation,
        canvas: offscreen
      });
      this.scheduleHeavyIdleDocCleanup();
    };

    try {
      const primaryOffscreen = await attemptRenderTier(
        targetWidth,
        targetHeight,
        renderScale,
        shouldTilePrimary,
        tileBudget
      );
      if (!primaryOffscreen) {
        throw new Error(`Could not allocate primary 2D context (${targetWidth}x${targetHeight})`);
      }
      if (
        !canvas.isConnected ||
        renderDocId !== this._currentDocId ||
        this._pdfDoc !== activeProxy ||
        (canvas.dataset.pageIndex && canvas.dataset.pageIndex !== String(pageIndex)) ||
        (canvas.dataset.docId && renderDocId && canvas.dataset.docId !== renderDocId)
      ) {
        primaryOffscreen.width = 0;
        primaryOffscreen.height = 0;
        return;
      }
      commitRenderedOffscreen(primaryOffscreen, targetWidth, targetHeight);
    } catch (err: any) {
      if (err?.name === 'RenderingCancelledException') return;

      console.warn(`Primary render failed for page ${pageIndex}, releasing caches & running progressive fallback:`, err);
      // Free decoded page caches and non-essential bitmaps to recover memory before fallback
      for (const [k, cachedPage] of this._pageCache) {
        if (k !== pageIndex && !this._activeRenderTasks.has(k) && !this._activeChunkTasks.has(k)) {
          this._pageCache.delete(k);
          try { cachedPage.cleanup(); } catch (_) {}
        }
      }
      this.trimBitmapCacheForIncoming(1024 * 1024, exactKey);

      let fallbackSucceeded = false;
      const fallbackSpecs = [
        // 1. If primary wasn't tiled, retry same resolution in small tiles
        ...(!shouldTilePrimary
          ? [{ w: targetWidth, h: targetHeight, s: renderScale, tilePx: 512 * 512 }]
          : []),
        // 2. Reduced ~0.65x resolution, tiled
        (() => {
          const sized = computeSafeTargetRasterSize(vp1.width, vp1.height, scale * 0.65, dpr, 1600, 1400 * 1400);
          return { w: sized.width, h: sized.height, s: sized.renderScale, tilePx: 512 * 512 };
        })(),
        // 3. Emergency low-memory pass (max 1024px edge, small strips)
        (() => {
          const sized = computeSafeTargetRasterSize(vp1.width, vp1.height, Math.min(scale, 0.75), 1, 1024, 960 * 960);
          return { w: sized.width, h: sized.height, s: sized.renderScale, tilePx: 384 * 384 };
        })()
      ];

      for (const spec of fallbackSpecs) {
        if (!canvas.isConnected || renderDocId !== this._currentDocId || this._pdfDoc !== activeProxy) break;
        if (canvas.dataset.docId && renderDocId && canvas.dataset.docId !== renderDocId) break;
        try {
          // Reusing a failed image object just paints the same blank page at
          // every resolution. Release it before asking PDF.js to decode again.
          if (!this._activeChunkTasks.has(pageIndex) && !this._activeRenderTasks.has(pageIndex)) {
            page.cleanup();
          }
          const fbCanvas = await attemptRenderTier(spec.w, spec.h, spec.s, true, spec.tilePx, true);
          if (!fbCanvas) continue;
          if (!canvas.isConnected || renderDocId !== this._currentDocId || this._pdfDoc !== activeProxy) {
            fbCanvas.width = 0;
            fbCanvas.height = 0;
            break;
          }
          commitRenderedOffscreen(fbCanvas, spec.w, spec.h);
          fallbackSucceeded = true;
          break;
        } catch (fbErr: any) {
          if (fbErr?.name === 'RenderingCancelledException') return;
        }
      }

      if (!fallbackSucceeded && canvas.isConnected && renderDocId === this._currentDocId) {
        // NEVER reveal a blank white canvas when all render attempts fail:
        // keep placeholder visible and mark page with a retryable error state.
        delete canvas.dataset.rendered;
        canvas.dataset.renderError = '1';
        canvas.parentElement?.classList.remove('is-page-rendered');
        canvas.parentElement?.classList.add('is-page-render-error');
      }
    }
  }

  /**
   * Returns true when the full-page base canvas is resolution-capped at the given
   * `scale`, meaning a High-DPI Viewport Chunk should be rendered over the visible
   * portion of the page for 100% razor-sharp text & vectors.
   */
  public needsViewportChunk(pageIndex: number, scale: number, rotation: number = 0): boolean {
    if (scale <= 1.35) return false;
    const dpr = effectiveDpr();
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;
    const page = this._pageCache.get(pageIndex);
    let w: number;
    let h: number;
    if (page) {
      const vp = page.getViewport({ scale: scale * dpr, rotation: totalRotation });
      w = Math.floor(vp.width);
      h = Math.floor(vp.height);
    } else {
      const info = store.activeDocument?.pages[pageIndex];
      const baseW = info?.originalWidth || info?.width || 612;
      const baseH = info?.originalHeight || info?.height || 792;
      const swapped = totalRotation === 90 || totalRotation === 270;
      w = Math.floor((swapped ? baseH : baseW) * scale * dpr);
      h = Math.floor((swapped ? baseW : baseH) * scale * dpr);
    }
    return (
      scale > 2.2 ||
      Math.max(w, h) > ADAPTIVE_CANVAS_MAX_DIMENSION ||
      w * h > ADAPTIVE_CANVAS_MAX_PIXELS
    );
  }

  /**
   * Renders ONLY the visible viewport intersection chunk `(rect.x, rect.y, rect.width, rect.height)`
   * (in CSS pixels relative to the page container) at full native DPI using PDF.js's
   * `offsetX`/`offsetY` viewport clipping. The viewport can adopt a finished,
   * opaque tile directly when there is no reading tint to apply.
   */
  public async renderPageChunkToCanvas(
    pageIndex: number,
    chunkCanvas: HTMLCanvasElement,
    scale: number,
    rotation: number,
    rect: { x: number; y: number; width: number; height: number },
    adopt?: (tile: HTMLCanvasElement) => void
  ): Promise<void> {
    if (!this._pdfDoc || rect.width < 8 || rect.height < 8) return;
    const renderDocId = this._currentDocId;
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;

    const activeProxy = this._pdfDoc;
    let page = this._pageCache.get(pageIndex);
    if (page) {
      this.cachePageProxy(pageIndex, page);
    } else {
      try {
        page = await activeProxy.getPage(pageIndex + 1);
      } catch (_) {
        return;
      }
      if (renderDocId !== this._currentDocId || this._pdfDoc !== activeProxy || !chunkCanvas.isConnected) return;
      this.cachePageProxy(pageIndex, page);
    }

    const chunkDpr = resolveAdaptiveCanvasDpr(rect.width, rect.height, store.appSettings.targetDPI);
    const chunkPixelX = Math.round(rect.x * chunkDpr);
    const chunkPixelY = Math.round(rect.y * chunkDpr);
    const chunkPixelW = Math.max(1, Math.round(rect.width * chunkDpr));
    const chunkPixelH = Math.max(1, Math.round(rect.height * chunkDpr));

    const activeTint = getActiveReadingTint();
    const chunkKey = `${scale.toFixed(4)}|${totalRotation}|${chunkPixelX},${chunkPixelY},${chunkPixelW},${chunkPixelH}|${activeTint}`;
    if (chunkCanvas.dataset.chunkKey === chunkKey && chunkCanvas.style.display !== 'none') {
      return;
    }
    // If an identical High-DPI chunk render is already in flight, let it finish instead of cancelling it.
    if (this._activeChunkTasks.has(pageIndex) && this._activeChunkKeys.get(pageIndex) === chunkKey) {
      return;
    }

    this.cancelPageChunkRender(pageIndex);

    const chunkViewport = page.getViewport({
      scale: scale * chunkDpr,
      rotation: totalRotation,
      offsetX: -chunkPixelX,
      offsetY: -chunkPixelY
    });

    const offscreen = document.createElement('canvas');
    offscreen.width = chunkPixelW;
    offscreen.height = chunkPixelH;
    const offCtx = offscreen.getContext('2d', { alpha: false });
    if (!offCtx) {
      offscreen.width = 0;
      offscreen.height = 0;
      return;
    }

    this.renderSliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const task = page.render({
      canvas: offscreen,
      canvasContext: offCtx,
      viewport: chunkViewport,
      intent: 'display',
      annotationMode: pdfjsLib.AnnotationMode.ENABLE
    });
    task.onContinue = this.continueDisplayRender;
    this._activeChunkTasks.set(pageIndex, task);
    this._activeChunkKeys.set(pageIndex, chunkKey);

    let adopted = false;
    try {
      await task.promise;
      if (
        this._activeChunkTasks.get(pageIndex) !== task ||
        activeTint !== getActiveReadingTint() ||
        !chunkCanvas.isConnected ||
        renderDocId !== this._currentDocId ||
        this._pdfDoc !== activeProxy ||
        (chunkCanvas.dataset.docId && renderDocId && chunkCanvas.dataset.docId !== renderDocId)
      ) {
        return;
      }

      if (offCtx.isContextLost?.() || (this._currentDocIsHeavy && hasMissingScan(page, offscreen))) {
        chunkCanvas.style.display = 'none';
        delete chunkCanvas.dataset.chunkKey;
        return;
      }
      const tile = adopt && activeTint === 'normal' ? offscreen : chunkCanvas;
      if (tile === chunkCanvas && !blitPdfBitmap(offscreen, tile, chunkPixelW, chunkPixelH, activeTint, false, false)) {
        chunkCanvas.style.display = 'none';
        delete chunkCanvas.dataset.chunkKey;
        return;
      }
      tile.style.left = `${rect.x}px`;
      tile.style.top = `${rect.y}px`;
      tile.style.width = `${rect.width}px`;
      tile.style.height = `${rect.height}px`;
      tile.style.display = 'block';
      tile.dataset.chunkKey = chunkKey;
      tile.dataset.baseZoom = String(scale);
      tile.dataset.baseLeft = String(rect.x);
      tile.dataset.baseTop = String(rect.y);
      tile.dataset.baseWidth = String(rect.width);
      tile.dataset.baseHeight = String(rect.height);
      if (tile === offscreen && adopt) {
        tile.dataset.rendered = '1';
        tile.dataset.readingTint = activeTint;
        tile.dataset.darkMode = '0';
        adopt(tile);
        adopted = true;
        this.zeroCanvas(chunkCanvas);
      }
    } catch (err: any) {
      if (err?.name !== 'RenderingCancelledException') {
        console.error(`Error rendering chunk for page ${pageIndex}:`, err);
      }
    } finally {
      if (!adopted) this.zeroCanvas(offscreen);
      if (this._activeChunkTasks.get(pageIndex) === task) {
        this._activeChunkTasks.delete(pageIndex);
        this._activeChunkKeys.delete(pageIndex);
      }
    }
  }

  /**
   * Synchronously re-blits an already-rendered page canvas from the clean Light Mode bitmap cache
   * with the requested Dark Mode state (returns true if a cached bitmap was blitted immediately).
   */
  public refreshRenderedCanvasTheme(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    tintOrDark: ReadingTintMode | boolean,
    scale: number = 1.0,
    rotation: number = 0
  ): boolean {
    const totalRotation = ((rotation || 0) % 360 + 360) % 360;
    const exactKey = bitmapKey(pageIndex, scale, totalRotation);
    const cached = this._renderedBitmaps.get(exactKey) ?? this.findAnyBitmap(pageIndex);
    if (!cached || cached.width <= 0 || cached.height <= 0) return false;
    const targetW = canvas.width > 1 ? canvas.width : cached.width;
    const targetH = canvas.height > 1 ? canvas.height : cached.height;
    blitPdfBitmap(cached.canvas, canvas, targetW, targetH, tintOrDark, true);
    return true;
  }

  /**
   * PIPE_4: ASYNC RENDER SCHEDULER
   * Cancels all in-flight rendering tasks for pages not in the visible window.
   */
  public cancelOutdatedRenderTasks(visibleWindow: Set<number>): void {
    for (const [pageIndex, task] of this._activeRenderTasks) {
      if (!visibleWindow.has(pageIndex)) {
        try {
          task.cancel();
        } catch (_) {}
        this._activeRenderTasks.delete(pageIndex);
        this._activeRenderKeys.delete(pageIndex);
        this._activeRenderTargets.delete(pageIndex);
      }
    }
    for (const [pageIndex, task] of this._activeChunkTasks) {
      if (!visibleWindow.has(pageIndex)) {
        try {
          task.cancel();
        } catch (_) {}
        this._activeChunkTasks.delete(pageIndex);
        this._activeChunkKeys.delete(pageIndex);
      }
    }
  }

  /**
   * Renders a small preview of a page for the sidebar thumbnail list.
   *
   * Deliberately independent of `renderPageToCanvas`: that method owns the
   * shared page-render task map and the full-resolution bitmap cache, so
   * reusing it here would let a thumbnail cancel a visible page's render and
   * would evict high-resolution bitmaps in favour of tiny ones.
   */
  /**
   * Instant thumbnail from an already-rendered main-view bitmap: one
   * synchronous downscale blit, no pdf.js render pass at all. Returns null
   * when the page has never been rasterised (caller falls back to
   * `renderThumbnail`). Quality matches or beats a direct thumbnail render
   * because the source is a full-resolution page bitmap.
   */
  public thumbnailFromCache(pageIndex: number, maxWidth = 240, maxHeight = 312): HTMLCanvasElement | null {
    const cached = this.findAnyBitmap(pageIndex);
    if (!cached || cached.width <= 0 || cached.height <= 0) return null;
    const scale = Math.min(maxWidth / cached.width, maxHeight / cached.height);
    // Never upscale a lower-resolution cached bitmap — let renderThumbnail rasterize cleanly from PDF vectors.
    if (scale > 1.05) return null;

    const targetW = Math.max(1, Math.round(cached.width * scale));
    const targetH = Math.max(1, Math.round(cached.height * scale));

    let source: HTMLCanvasElement = cached.canvas;
    let midCanvas: HTMLCanvasElement | null = null;
    try {
      // Progressive 2-step downscale when shrinking more than 2x keeps fine notebook lines and cover text sharp.
      if (cached.width > targetW * 2.1 || cached.height > targetH * 2.1) {
        midCanvas = document.createElement('canvas');
        midCanvas.width = Math.max(targetW, Math.round(targetW * 2));
        midCanvas.height = Math.max(targetH, Math.round(targetH * 2));
        const midCtx = midCanvas.getContext('2d', { alpha: false });
        if (midCtx) {
          midCtx.imageSmoothingEnabled = true;
          midCtx.imageSmoothingQuality = 'high';
          midCtx.drawImage(source, 0, 0, midCanvas.width, midCanvas.height);
          source = midCanvas;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        this.zeroCanvas(canvas);
        return null;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, targetW, targetH);
      return canvas;
    } finally {
      this.zeroCanvas(midCanvas);
    }
  }

  public async renderThumbnail(
    pageIndex: number, maxWidth = 240, maxHeight = 312, signal?: AbortSignal,
    purpose: 'thumbnail' | 'scroll' = 'thumbnail', scrollRotation = 0
  ): Promise<HTMLCanvasElement | null> {
    if (!this._pdfDoc || signal?.aborted) return null;

    const doc = this._pdfDoc;
    let page = this._pageCache.get(pageIndex);
    if (!page) {
      try {
        page = await doc.getPage(pageIndex + 1);
        if (doc !== this._pdfDoc || signal?.aborted) {
          if (doc !== this._pdfDoc || (!this._pageCache.has(pageIndex) && !this._activeRenderTasks.has(pageIndex) && !this._activeChunkTasks.has(pageIndex))) {
            try { page.cleanup?.(); } catch (_) {}
          }
          return null;
        }
        // Keep speculative pages out of the viewport LRU. Their first real
        // render still needs to check the document's estimated dimensions.
        if (purpose !== 'scroll' && !this._currentDocIsHeavy && this._pageCache.size < 24) {
          this._pageCache.set(pageIndex, page);
        }
      } catch (_) {
        return null;
      }
    }
    const rotation = purpose === 'scroll' ? scrollRotation : page.rotate || 0;
    const base = page.getViewport({ scale: 1, rotation });
    const scale = Math.min(maxWidth / base.width, maxHeight / base.height);
    const viewport = page.getViewport({ scale, rotation });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      this.zeroCanvas(canvas);
      return null;
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let ok = false;
    try {
      const task = page.render({
        canvas,
        canvasContext: ctx,
        viewport,
        intent: 'display',
        annotationMode: pdfjsLib.AnnotationMode.ENABLE
      });
      // PDF.js already schedules display work on animation frames. The
      // full-page fling delay would stall even the next small preview.
      if (purpose !== 'scroll') task.onContinue = this.continueDisplayRender;
      const cancel = () => task.cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        await task.promise;
        ok = doc === this._pdfDoc && !signal?.aborted;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    } catch (err: any) {
      if (err?.name !== 'RenderingCancelledException') {
        console.error(`Error rendering thumbnail ${pageIndex}:`, err);
      }
      return null;
    } finally {
      if (!ok) {
        this.zeroCanvas(canvas);
      }
      // PDF.js keeps page proxies alive even outside our LRU. Release decoded
      // page resources after thumbnail-only work without evicting viewport pages.
      if (
        (doc !== this._pdfDoc ||
          (!this._pageCache.has(pageIndex) &&
            !this._activeRenderTasks.has(pageIndex) &&
            !this._activeChunkTasks.has(pageIndex)))
      ) {
        try { page.cleanup?.(); } catch (_) {}
      }
    }

    return ok ? canvas : null;
  }

  /**
   * Renders a page directly to an offscreen canvas at a specified scale and rotation.
   * Independent of viewport cache to prevent evictions.
   */
  public async renderPageAtScale(
    pageIndex: number,
    canvas: HTMLCanvasElement,
    scale: number,
    rotation: number = 0,
    expectedDocId?: string
  ): Promise<boolean> {
    const activeDoc = this._pdfDoc;
    if (!activeDoc || !canvas) return false;
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return false;
    if (Number.isInteger(activeDoc.numPages) && pageIndex >= activeDoc.numPages) return false;
    if (!Number.isFinite(scale) || scale <= 0) return false;

    const targetDocId = this._currentDocId;
    const isStillTargetDoc = (): boolean =>
      this._pdfDoc === activeDoc &&
      this._currentDocId === targetDocId &&
      (expectedDocId === undefined || this._currentDocId === null || this._currentDocId === expectedDocId);

    if (!isStillTargetDoc()) return false;

    const resetCanvas = (): void => {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch (_) {}
    };

    const cachedPage = this._pageCache.get(pageIndex);
    let page: pdfjsLib.PDFPageProxy | undefined = cachedPage;

    try {
      if (!page) {
        page = await activeDoc.getPage(pageIndex + 1);
        if (!isStillTargetDoc()) return false;
      }

      const nativeRotation = Number.isFinite(page.rotate) ? page.rotate : 0;
      const userRotation = Number.isFinite(rotation) ? rotation : 0;
      const totalRotation = (((nativeRotation + userRotation) % 360) + 360) % 360;
      const viewport = page.getViewport({ scale, rotation: totalRotation });

      if (
        !Number.isFinite(viewport.width) ||
        !Number.isFinite(viewport.height) ||
        viewport.width <= 0 ||
        viewport.height <= 0
      ) {
        return false;
      }

      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx || ctx.isContextLost?.()) {
        resetCanvas();
        return false;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({
        canvas,
        canvasContext: ctx,
        viewport,
        intent: 'display',
        annotationMode: pdfjsLib.AnnotationMode.ENABLE
      }).promise;

      if (!isStillTargetDoc() || ctx.isContextLost?.() || canvas.width <= 0 || canvas.height <= 0) {
        resetCanvas();
        return false;
      }
      return true;
    } catch (err: any) {
      resetCanvas();
      console.error(`Error rendering page ${pageIndex} to canvas:`, err);
      return false;
    } finally {
      if (
        page &&
        !cachedPage &&
        (activeDoc !== this._pdfDoc ||
          (!this._pageCache.has(pageIndex) &&
            !this._activeRenderTasks.has(pageIndex) &&
            !this._activeChunkTasks.has(pageIndex)))
      ) {
        try {
          page.cleanup?.();
        } catch (_) {}
      }
    }
  }

  /**
   * Extracts text items for search and selection.
   */
  public async getPageText(pageIndex: number): Promise<{ text: string; items: any[] }> {
    const doc = this._pdfDoc;
    if (!doc) return { text: '', items: [] };

    const wasCached = this._pageCache.has(pageIndex);
    let page = this._pageCache.get(pageIndex);
    if (!page) {
      page = await doc.getPage(pageIndex + 1);
      if (doc !== this._pdfDoc) {
        try { page.cleanup?.(); } catch (_) {}
        return { text: '', items: [] };
      }
      if (!this._currentDocIsHeavy) {
        this.cachePageProxy(pageIndex, page);
      }
    }

    try {
      const textContent = await page.getTextContent();
      const fullText = textContent.items.map((item: any) => item.str).join(' ');
      return { text: fullText, items: textContent.items };
    } finally {
      if (
        !wasCached &&
        (doc !== this._pdfDoc ||
          (!this._pageCache.has(pageIndex) &&
            !this._activeRenderTasks.has(pageIndex) &&
            !this._activeChunkTasks.has(pageIndex)))
      ) {
        try { page.cleanup?.(); } catch (_) {}
      }
    }
  }

  private textLayoutKey(pageIndex: number, rotationOverride?: number): string {
    const docId = this._currentDocId || store.activeDocument?.id || 'ephemeral';
    const userRot = rotationOverride ?? (store.pageRotations[pageIndex] || 0);
    const normRot = ((userRot % 360) + 360) % 360;
    return `${docId}:${pageIndex}:${normRot}`;
  }

  private hasPendingFontsNowLoaded(layout: PageTextLayout): boolean {
    if (!layout.hasUnloadedFonts || !layout.unloadedFontNames?.length) return false;
    if (typeof document === 'undefined' || !document.fonts) return false;
    const wanted = new Set(layout.unloadedFontNames);
    for (const ff of document.fonts) {
      if (ff.status !== 'loaded') continue;
      const cleanName = ff.family.replace(/^["']|["']$/g, '');
      if (wanted.has(cleanName)) return true;
    }
    return false;
  }

  public getCachedPageTextLayout(pageIndex: number, rotationOverride?: number): PageTextLayout | null {
    const key = this.textLayoutKey(pageIndex, rotationOverride);
    const cached = this._textLayoutCache.get(key) ?? null;
    if (cached && this.hasPendingFontsNowLoaded(cached)) {
      this._textLayoutCache.delete(key);
      return null;
    }
    return cached;
  }

  public async getPageTextLayout(pageIndex: number, rotationOverride?: number): Promise<PageTextLayout | null> {
    if (!this._pdfDoc) return null;
    const key = this.textLayoutKey(pageIndex, rotationOverride);
    const cached = this._textLayoutCache.get(key);
    if (cached) {
      if (!this.hasPendingFontsNowLoaded(cached)) {
        this._textLayoutCache.delete(key);
        this._textLayoutCache.set(key, cached);
        return cached;
      }
      this._textLayoutCache.delete(key);
    }

    const existingPromise = this._textLayoutInFlight.get(key);
    if (existingPromise) return existingPromise;

    const targetDoc = this._pdfDoc;
    const targetDocId = this._currentDocId;
    const userRot = rotationOverride ?? (store.pageRotations[pageIndex] || 0);
    const promise = extractPageTextLayout(targetDoc, pageIndex, userRot)
      .then((layout) => {
        const stillLive = targetDocId
          ? this._docSessions.get(targetDocId)?.doc === targetDoc
          : this._pdfDoc === targetDoc;
        if (stillLive) {
          const maxTextEntries = this._currentDocIsHeavy ? 16 : 48;
          this.putBoundedMapEntry(this._textLayoutCache, key, layout, maxTextEntries);
        }
        if (this._textLayoutInFlight.get(key) === promise) {
          this._textLayoutInFlight.delete(key);
        }
        return layout;
      })
      .catch((err) => {
        console.warn(`Failed to extract text layout for page ${pageIndex}:`, err);
        if (this._textLayoutInFlight.get(key) === promise) {
          this._textLayoutInFlight.delete(key);
        }
        return null;
      });

    this._textLayoutInFlight.set(key, promise);
    return promise;
  }

  private _linkCache = new Map<string, PDFLinkItem[]>();

  /**
   * 3-Layer Universal Link & Reference Detector:
   *  1. PDF.js `/Link` annotations (external URLs, named actions, explicit/named destinations)
   *  2. Raw PDF `/Annots` dictionary inspector via `pdf-lib` (catches custom/legacy PDF generators)
   *  3. Text-Layer Smart Scanner (turns plain-text URLs, emails, DOIs, and explicit page/section
   *     references into interactive hotspots when not already covered by a `/Link` annotation)
   */
  public async getPageLinks(pageIndex: number, rotationOverride?: number): Promise<PDFLinkItem[]> {
    if (!this._pdfDoc) return [];
    const key = this.textLayoutKey(pageIndex, rotationOverride);
    const cached = this._linkCache.get(key);
    if (cached) {
      this._linkCache.delete(key);
      this._linkCache.set(key, cached);
      return cached;
    }

    const doc = this._pdfDoc;
    const renderDocId = this._currentDocId;

    try {
      let page = this._pageCache.get(pageIndex);
      if (!page) {
        page = await doc.getPage(pageIndex + 1);
        if (doc === this._pdfDoc) this.cachePageProxy(pageIndex, page);
      }

      const userRot = rotationOverride ?? (store.pageRotations[pageIndex] || 0);
      const totalRotation = (((page.rotate || 0) + (userRot || 0)) % 360 + 360) % 360;
      const vp = page.getViewport({ scale: 1.0, rotation: totalRotation });
      if (vp.width <= 0 || vp.height <= 0) return [];

      const rawAnnotations = await page.getAnnotations({ intent: 'display' }).catch(() => []);
      const links: PDFLinkItem[] = [];

      const normalizeExternalUrl = (raw: string): string | null => {
        const trimmed = raw.trim().replace(/[.,;:!?)]+$/, '');
        if (!trimmed) return null;
        if (/^(https?:|mailto:|tel:)/i.test(trimmed)) return trimmed;
        if (/^www\.[a-z0-9.-]+\.[a-z]{2,}/i.test(trimmed)) return `https://${trimmed}`;
        if (/^doi\s*:\s*(10\.\d{4,9}\/\S+)/i.test(trimmed)) {
          const m = trimmed.match(/^doi\s*:\s*(10\.\d{4,9}\/\S+)/i);
          return m ? `https://doi.org/${m[1]}` : null;
        }
        if (/^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/.test(trimmed)) {
          return `https://doi.org/${trimmed}`;
        }
        if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) {
          return `mailto:${trimmed}`;
        }
        if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S+/i.test(trimmed)) {
          return `https://${trimmed}`;
        }
        return null;
      };

      const overlapsExisting = (nx: number, ny: number, nw: number, nh: number): boolean => {
        const cx = nx + nw / 2;
        const cy = ny + nh / 2;
        for (const ex of links) {
          if (cx >= ex.nx && cx <= ex.nx + ex.nw && cy >= ex.ny && cy <= ex.ny + ex.nh) {
            return true;
          }
          const ox = Math.max(0, Math.min(nx + nw, ex.nx + ex.nw) - Math.max(nx, ex.nx));
          const oy = Math.max(0, Math.min(ny + nh, ex.ny + ex.nh) - Math.max(ny, ex.ny));
          const inter = ox * oy;
          if (inter > 0) {
            const minArea = Math.min(nw * nh, ex.nw * ex.nh);
            if (minArea > 0 && inter / minArea > 0.35) return true;
          }
        }
        return false;
      };

      const convertPdfRectToNormalized = (rect: number[]) => {
        let x1 = rect[0], y1 = rect[1], x2 = rect[2], y2 = rect[3];
        if (typeof vp.convertToViewportPoint === 'function') {
          const [vx1, vy1] = vp.convertToViewportPoint(x1, y1);
          const [vx2, vy2] = vp.convertToViewportPoint(x2, y2);
          x1 = vx1; y1 = vy1; x2 = vx2; y2 = vy2;
        } else if (typeof (vp as any).convertToViewportRectangle === 'function') {
          const r = (vp as any).convertToViewportRectangle(rect);
          x1 = r[0]; y1 = r[1]; x2 = r[2]; y2 = r[3];
        } else {
          y1 = vp.height - rect[1];
          y2 = vp.height - rect[3];
        }
        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const nx = Math.max(0, Math.min(1, minX / vp.width));
        const ny = Math.max(0, Math.min(1, minY / vp.height));
        const nw = Math.max(0.002, Math.min(1 - nx, (maxX - minX) / vp.width));
        const nh = Math.max(0.002, Math.min(1 - ny, (maxY - minY) / vp.height));
        return { nx, ny, nw, nh };
      };

      // --- LAYER 1: PDF.js Annotation Layer ---
      for (let i = 0; i < rawAnnotations.length; i++) {
        const annot: any = rawAnnotations[i];
        if (!annot || annot.subtype !== 'Link' || !Array.isArray(annot.rect) || annot.rect.length < 4) {
          continue;
        }

        const { nx, ny, nw, nh } = convertPdfRectToNormalized(annot.rect);

        const rawUrl = typeof annot.url === 'string' && annot.url.trim()
          ? annot.url.trim()
          : (typeof annot.unsafeUrl === 'string' && annot.unsafeUrl.trim() ? annot.unsafeUrl.trim() : '');

        const normalizedUrl = rawUrl ? normalizeExternalUrl(rawUrl) : null;
        if (normalizedUrl) {
          links.push({
            id: String(annot.id || `link_${pageIndex}_${i}`),
            pageIndex,
            nx,
            ny,
            nw,
            nh,
            url: normalizedUrl,
            title: normalizedUrl
          });
          continue;
        }

        // Support PDF /Named actions (FirstPage, LastPage, NextPage, PrevPage)
        if (typeof annot.action === 'string' && annot.action) {
          let namedTarget: number | undefined;
          if (annot.action === 'FirstPage') namedTarget = 0;
          else if (annot.action === 'LastPage') namedTarget = doc.numPages - 1;
          else if (annot.action === 'NextPage') namedTarget = Math.min(doc.numPages - 1, pageIndex + 1);
          else if (annot.action === 'PrevPage') namedTarget = Math.max(0, pageIndex - 1);
          if (namedTarget !== undefined) {
            links.push({
              id: String(annot.id || `link_${pageIndex}_${i}`),
              pageIndex,
              nx,
              ny,
              nw,
              nh,
              destPageIndex: namedTarget
            });
            continue;
          }
        }

        // Resolve internal destination
        let destArray: any[] | null = null;
        if (typeof annot.dest === 'string' && annot.dest) {
          try {
            destArray = await doc.getDestination(annot.dest);
          } catch (_) {}
          if (!destArray) {
            // Heuristic fallback if named destination string encodes a page number (e.g. "page.3" or "Page3")
            const pageMatch = annot.dest.match(/(?:page[._\-\s]*|^p)(\d+)$/i);
            if (pageMatch) {
              const pNum = parseInt(pageMatch[1], 10);
              if (pNum >= 1 && pNum <= doc.numPages) {
                destArray = [pNum - 1, { name: 'XYZ' }, null, null, null];
              }
            }
          }
        } else if (Array.isArray(annot.dest)) {
          destArray = annot.dest;
        }

        if (destArray && destArray.length > 0) {
          let destPageIndex: number | undefined;
          const ref = destArray[0];
          try {
            if (typeof ref === 'number' && Number.isFinite(ref)) {
              destPageIndex = Math.max(0, Math.min(doc.numPages - 1, ref));
            } else if (ref && typeof ref === 'object') {
              const idx = await doc.getPageIndex(ref);
              if (typeof idx === 'number' && Number.isFinite(idx)) {
                destPageIndex = Math.max(0, Math.min(doc.numPages - 1, idx));
              }
            }
          } catch (_) {}

          if (destPageIndex !== undefined) {
            let destOffsetYRatio: number | undefined;
            const kindName = destArray[1]?.name;
            if ((kindName === 'XYZ' || kindName === 'FitH' || kindName === 'FitBH') && typeof destArray[3] === 'number') {
              try {
                const targetPageInfo = store.activeDocument?.pages[destPageIndex];
                const pageH = targetPageInfo?.originalHeight || vp.height || 792;
                destOffsetYRatio = Math.max(0, Math.min(0.95, 1 - destArray[3] / pageH));
              } catch (_) {}
            } else if ((kindName === 'FitH' || kindName === 'FitBH') && typeof destArray[2] === 'number') {
              try {
                const targetPageInfo = store.activeDocument?.pages[destPageIndex];
                const pageH = targetPageInfo?.originalHeight || vp.height || 792;
                destOffsetYRatio = Math.max(0, Math.min(0.95, 1 - destArray[2] / pageH));
              } catch (_) {}
            }

            links.push({
              id: String(annot.id || `link_${pageIndex}_${i}`),
              pageIndex,
              nx,
              ny,
              nw,
              nh,
              destPageIndex,
              destOffsetYRatio
            });
          }
        }
      }

      // --- LAYER 2: Raw PDF Page `/Annots` Dictionary Inspector via pdf-lib ---
      // Skip on heavy/large PDFs (>12 MiB) so scrolling never parses a massive PDF
      // synchronously on the main thread just to look for legacy non-standard links.
      if (doc !== this._pdfDoc || renderDocId !== this._currentDocId) return [];
      if (
        store.activeDocument?.fileData &&
        (!renderDocId || store.activeDocument.id === renderDocId) &&
        !this._currentDocIsHeavy &&
        store.activeDocument.fileData.byteLength <= 12 * 1024 * 1024
      ) {
        try {
          const pdfLibDoc = await PDFDocument.load(store.activeDocument.fileData, {
            ignoreEncryption: true,
            updateMetadata: false
          });
          const pdfPages = pdfLibDoc.getPages();
          if (pageIndex >= 0 && pageIndex < pdfPages.length) {
            const refToPageIdx = new Map<string, number>();
            pdfPages.forEach((p, idx) => {
              if (p.ref) refToPageIdx.set(p.ref.toString(), idx);
            });
            const lookupKey = (dict: any, keyName: string): any => {
              if (!dict || typeof dict.lookup !== 'function') return undefined;
              try {
                const byName = dict.lookup(PDFName.of(keyName)) ?? dict.get?.(PDFName.of(keyName));
                if (byName !== undefined) return byName;
              } catch (_) {}
              try {
                return dict.lookup(pdfLibDoc.context.obj(keyName)) ?? dict.get?.(pdfLibDoc.context.obj(keyName));
              } catch (_) {
                return undefined;
              }
            };

            const annotsArr = pdfPages[pageIndex].node.Annots();
            if (annotsArr) {
              for (let i = 0; i < annotsArr.size(); i++) {
                const dict: any = annotsArr.lookup(i);
                if (!dict || typeof dict.get !== 'function') continue;
                const subtypeObj = lookupKey(dict, 'Subtype');
                const subtypeStr = String(subtypeObj?.decodeText?.() ?? subtypeObj?.asString?.() ?? subtypeObj?.toString?.() ?? '');
                if (!/Link/i.test(subtypeStr)) continue;

                const rectArr: any = lookupKey(dict, 'Rect');
                if (!rectArr || typeof rectArr.size !== 'function' || rectArr.size() < 4) continue;
                const rNums = [0, 1, 2, 3].map(k => Number(rectArr.lookup(k)?.asNumber?.() ?? 0));
                const { nx, ny, nw, nh } = convertPdfRectToNormalized(rNums);
                if (overlapsExisting(nx, ny, nw, nh)) continue;

                const actionDict: any = lookupKey(dict, 'A');
                if (actionDict && typeof actionDict.lookup === 'function') {
                  const uriObj: any = lookupKey(actionDict, 'URI');
                  const uriRaw = String(uriObj?.decodeText?.() ?? uriObj?.asString?.() ?? '').trim();
                  const normalizedUri = uriRaw ? normalizeExternalUrl(uriRaw) : null;
                  if (normalizedUri) {
                    links.push({
                      id: `pdflib_link_${pageIndex}_${i}`,
                      pageIndex,
                      nx,
                      ny,
                      nw,
                      nh,
                      url: normalizedUri,
                      title: normalizedUri
                    });
                    continue;
                  }
                }

                // Check direct /Dest on annotation OR /D inside /A << /S /GoTo /D ... >>
                const destArr: any = lookupKey(dict, 'Dest') ?? (actionDict ? lookupKey(actionDict, 'D') : undefined);
                if (destArr && typeof destArr.size === 'function' && destArr.size() > 0) {
                  const rawRef = destArr.get(0);
                  let destPageIndex = rawRef ? refToPageIdx.get(rawRef.toString()) : undefined;
                  if (destPageIndex === undefined) {
                    const numPage = Number(destArr.lookup(0)?.asNumber?.() ?? NaN);
                    if (Number.isFinite(numPage) && numPage >= 0 && numPage < pdfPages.length) {
                      destPageIndex = numPage;
                    }
                  }
                  if (destPageIndex !== undefined) {
                    const topNum = destArr.size() >= 4 ? Number(destArr.lookup(3)?.asNumber?.() ?? NaN) : NaN;
                    const pageH = vp.height || 792;
                    const destOffsetYRatio = Number.isFinite(topNum)
                      ? Math.max(0, Math.min(0.95, 1 - topNum / pageH))
                      : undefined;
                    links.push({
                      id: `pdflib_link_${pageIndex}_${i}`,
                      pageIndex,
                      nx,
                      ny,
                      nw,
                      nh,
                      destPageIndex,
                      destOffsetYRatio
                    });
                  }
                }
              }
            }
          }
        } catch (_) {}
      }

      // --- LAYER 3: Smart Text-Layer Link & Reference Scanner ---
      // Detects plain-text URLs, emails, DOIs, and explicit page/section references
      // that lack PDF `/Link` annotation boxes in the file.
      try {
        const textLayout = this.getCachedPageTextLayout(pageIndex, userRot)
          ?? await this.getPageTextLayout(pageIndex, userRot);
        if (textLayout && textLayout.fullText && textLayout.width > 0 && textLayout.height > 0) {
          const fullText = textLayout.fullText;
          const toAsciiDigits = (s: string) =>
            s.replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06f0))
             .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660));

          const addTextMatchHotspots = (
            startOffset: number,
            endOffset: number,
            payload: { url?: string; title?: string; destPageIndex?: number; destOffsetYRatio?: number },
            idPrefix: string
          ) => {
            const rects = getTextRangeRects(textLayout, startOffset, endOffset);
            for (let rIdx = 0; rIdx < rects.length; rIdx++) {
              const r = rects[rIdx];
              const nx = Math.max(0, Math.min(1, r.x / textLayout.width));
              const ny = Math.max(0, Math.min(1, r.y / textLayout.height));
              const nw = Math.max(0.004, Math.min(1 - nx, r.width / textLayout.width));
              const nh = Math.max(0.004, Math.min(1 - ny, r.height / textLayout.height));
              if (overlapsExisting(nx, ny, nw, nh)) continue;
              links.push({
                id: `${idPrefix}_${pageIndex}_${startOffset}_${rIdx}`,
                pageIndex,
                nx,
                ny,
                nw,
                nh,
                ...payload
              });
            }
          };

          // 3a. Plain-text URLs, bare common domains, DOIs, and email addresses
          const urlEmailDoiRegex = /\b(?:https?:\/\/[^\s<>()"'\]）】]+|www\.[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}[^\s<>()"'\]）】]*|(?:github\.com|gitlab\.com|arxiv\.org|doi\.org|wikipedia\.org|stackoverflow\.com|youtube\.com|youtu\.be|t\.me|linkedin\.com|medium\.com|docs\.google\.com|drive\.google\.com)\/[^\s<>()"'\]）】]+|doi\s*:\s*10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+|10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
          let match: RegExpExecArray | null;
          while ((match = urlEmailDoiRegex.exec(fullText)) !== null) {
            let rawToken = match[0];
            let endOff = match.index + rawToken.length;
            while (rawToken.length > 0 && /[.,;:!?)'"\]）】]$/.test(rawToken)) {
              rawToken = rawToken.slice(0, -1);
              endOff--;
            }
            const url = normalizeExternalUrl(rawToken);
            if (url && endOff > match.index) {
              addTextMatchHotspots(match.index, endOff, { url, title: url }, 'txt_url');
            }
          }

          // 3b. Explicit Internal Page References (e.g. "Page 3", "page 2", "p. 3", "صفحه ۲")
          if (doc.numPages > 1) {
            const pageRefRegex = /(?:^|[\s([«"'])(?:[Pp]ages?|[Pp]p?\.|صفحه|صفحات)\s*([0-9۰-۹٠-٩]{1,4})\b/g;
            while ((match = pageRefRegex.exec(fullText)) !== null) {
              const numStr = toAsciiDigits(match[1]);
              const targetPageNum = parseInt(numStr, 10);
              if (Number.isFinite(targetPageNum) && targetPageNum >= 1 && targetPageNum <= doc.numPages) {
                const targetIdx = targetPageNum - 1;
                if (targetIdx !== pageIndex) {
                  const fullMatch = match[0];
                  const trimLead = fullMatch.match(/^[\s([«"']/)?.[0]?.length ?? 0;
                  const sOff = match.index + trimLead;
                  const eOff = match.index + fullMatch.length;
                  addTextMatchHotspots(sOff, eOff, { destPageIndex: targetIdx }, 'txt_pg');
                }
              }
            }
          }

          // 3c. Outline / Bookmark Section References (e.g. "Section 2", "Chapter 3", "بخش ۲")
          const bookmarks = store.activeDocument?.bookmarks;
          if (bookmarks && bookmarks.length > 0 && doc.numPages > 1) {
            const flatBookmarks: Array<{ title: string; pageIndex: number }> = [];
            const walkBm = (items: PDFBookmarkItem[]) => {
              for (const it of items) {
                if (typeof it.pageIndex === 'number' && it.title) {
                  flatBookmarks.push({ title: it.title.trim(), pageIndex: it.pageIndex });
                }
                if (it.items?.length) walkBm(it.items);
              }
            };
            walkBm(bookmarks);

            if (flatBookmarks.length > 0) {
              const secRefRegex = /(?:^|[\s([«"'])(?:[Ss]ection|[Cc]hapter|[Pp]art|بخش|فصل)\s+([0-9۰-۹٠-٩]+(?:\.[0-9۰-۹٠-٩]+)*)\b/g;
              while ((match = secRefRegex.exec(fullText)) !== null) {
                const secNum = toAsciiDigits(match[1]);
                const bm = flatBookmarks.find(b =>
                  b.title.startsWith(`${secNum}.`) ||
                  b.title.startsWith(`${secNum} `) ||
                  b.title.includes(` ${secNum} `)
                );
                if (bm && bm.pageIndex !== pageIndex) {
                  const fullMatch = match[0];
                  const trimLead = fullMatch.match(/^[\s([«"']/)?.[0]?.length ?? 0;
                  const sOff = match.index + trimLead;
                  const eOff = match.index + fullMatch.length;
                  addTextMatchHotspots(sOff, eOff, { destPageIndex: bm.pageIndex }, 'txt_sec');
                }
              }
            }
          }
        }
      } catch (_) {}

      const stillLive = renderDocId
        ? this._docSessions.get(renderDocId)?.doc === doc
        : this._pdfDoc === doc;
      if (stillLive) {
        const maxLinkEntries = this._currentDocIsHeavy ? 24 : 64;
        this.putBoundedMapEntry(this._linkCache, key, links, maxLinkEntries);
      }
      return links;
    } catch (e) {
      console.warn(`Could not extract links for page ${pageIndex}:`, e);
      return [];
    }
  }

  public clearLinkCache(docId?: string): void {
    if (!docId) {
      this._linkCache.clear();
      this._textLayoutCache.clear();
      this._textLayoutInFlight.clear();
      return;
    }
    const prefix = `${docId}:`;
    for (const k of this._linkCache.keys()) {
      if (k.startsWith(prefix)) this._linkCache.delete(k);
    }
    for (const k of this._textLayoutCache.keys()) {
      if (k.startsWith(prefix)) this._textLayoutCache.delete(k);
    }
    for (const k of this._textLayoutInFlight.keys()) {
      if (k.startsWith(prefix)) this._textLayoutInFlight.delete(k);
    }
  }

  /**
   * Releases and cleans up a specific cached document session (when a tab is closed).
   */
  public unloadDoc(docId: string): void {
    // Supersede any in-flight load for this document so it cannot
    // resurrect live references after the tab was closed.
    this._activationSeq++;
    for (const load of Array.from(this.pendingLoads)) {
      if (load.docId === docId) {
        this.cancelPendingLoad(load);
      }
    }
    this.clearLinkCache(docId);

    if (this._currentDocId === docId) {
      this.clearIdleDocCleanupTimer();
      this.cancelActiveRenderAndChunkTasks();
      const session = this._docSessions.get(docId);
      if (session) {
        session.pageCache = this._pageCache;
        session.renderedBitmaps = this._renderedBitmaps;
        session.previewBitmaps = this._previewBitmaps;
      } else {
        for (const [, p] of this._pageCache) {
          try { p.cleanup(); } catch (_) {}
        }
        this._pageCache.clear();
        this.clearBitmapCache();
      }
      this._pdfDoc = null;
      this._pageCache = new Map();
      this._renderedBitmaps = new Map();
      this._previewBitmaps = new Map();
      this._currentDocId = null;
      this._currentDocIsHeavy = false;
    }

    const session = this._docSessions.get(docId);
    if (session) {
      this._docSessions.delete(docId);
      this.disposeSessionResources(session);
    }
  }

  /**
   * Cleans up all document instances and caches.
   */
  public destroy() {
    this._activationSeq++;
    for (const load of Array.from(this.pendingLoads)) {
      this.cancelPendingLoad(load);
    }
    this.pendingLoads.clear();
    this.clearLinkCache();
    this.clearIdleDocCleanupTimer();
    this.cancelActiveRenderAndChunkTasks();

    for (const id of Array.from(this._docSessions.keys())) {
      this.unloadDoc(id);
    }
    this._docSessions.clear();

    this.disposeEphemeralSession();
    for (const [, p] of this._pageCache) {
      try { p.cleanup(); } catch (_) {}
    }
    this._pageCache.clear();
    this.clearBitmapCache();
    if (this._pdfDoc) {
      const remainingDoc = this._pdfDoc;
      this._pdfDoc = null;
      this.disposeDocProxy(remainingDoc, null);
    }
    this._currentDocId = null;
    this._currentDocIsHeavy = false;
    this._lastExtractedBookmarks = [];
    this._lastExtractedFormValues = {};
  }
}

export const pdfEngine = new PDFEngine();
