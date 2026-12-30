/**
 * ISO 32000-1 §7.5.6 Incremental PDF Updater
 *
 * Updates annotations, ink strokes, links, composite stamps, bookmarks, and
 * optional `/Rotate` changes by reading ONLY the cross-reference directory,
 * Catalog, and dirty `/Page` objects on demand, and appending a compact binary
 * delta (`new/modified objects` + `xref` / `XRefStream` + `/Prev` trailer) to
 * the original file bytes.
 *
 * Unmodified pages, fonts, images, and content streams (often 500–700+ MB) are
 * never parsed or rewritten. Falls back cleanly (`null`) when structural,
 * encryption, flatten, form-fill, LaTeX, or subset-page rewrites are required.
 */

import { decodePdfText } from '../core/pdf-hex';
import {
  annotationsEqual,
  isAnnotationModelLimitError,
} from '../core/native-annotation-model';
import {
  MAX_XREF_CHAIN_DEPTH,
  shouldFallbackToFullRewrite,
} from './incremental-policy';
import {
  CharCodes,
  PDFArray,
  PDFContext,
  PDFCrossRefSection,
  PDFCrossRefStream,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFObjectParser,
  PDFPageLeaf,
  PDFPageTree,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  PDFTrailer,
  PDFTrailerDict,
  decodePDFRawStream,
} from 'pdf-lib';
import { createSaveCheckpoint, type SaveCheckpoint } from './save-scheduling';
import { syncNativeAnnotations } from '../core/native-annotations';
import { syncNativeInkAnnotations } from '../core/native-ink';
import { getPageBoxMetrics, type PageBoxMetrics } from '../core/pdf-flatten';
import type { Annotation, DocumentSession } from '../core/types';
import {
  applyVEditorCatalogState,
  buildNormalizedNativeAnnotationsMap,
  collectCompositeAnnotationsByPage,
  computeCompositeHash,
  embedPreRenderedCompositeStampOnPage,
  stripCompositeStampOnPage,
  syncVEditorLinkAnnotations,
  type PageLinkDestTarget,
  type PreRenderedCompositeStamp,
} from './pdf-export-shared';

/**
 * Materializes `doc.fileData` plus any appended `incrementalDeltas` into one
 * contiguous `Uint8Array` (no-op when zero deltas are stacked).
 */
export function materializeDocumentBytes(doc: Pick<DocumentSession, 'fileData' | 'incrementalDeltas'>): Uint8Array {
  const base = doc.fileData;
  const deltas = doc.incrementalDeltas;
  if (!base) return new Uint8Array(0);
  if (!deltas || deltas.length === 0) return base;

  let total = base.byteLength;
  for (let i = 0; i < deltas.length; i++) {
    total += deltas[i].byteLength;
  }
  const merged = new Uint8Array(total);
  merged.set(base, 0);
  let offset = base.byteLength;
  for (let i = 0; i < deltas.length; i++) {
    merged.set(deltas[i], offset);
    offset += deltas[i].byteLength;
  }
  doc.fileData = merged;
  doc.incrementalDeltas = undefined;
  return merged;
}

/**
 * Zero-copy multi-chunk byte source supporting base PDF bytes plus stacked
 * incremental delta segments without concatenating multi-hundred-MB buffers.
 */
export class ChunkedByteSource {
  private readonly chunks: Uint8Array[];
  private readonly starts: number[];
  public readonly length: number;

  constructor(chunks: readonly Uint8Array[]) {
    this.chunks = [];
    this.starts = [];
    let total = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (c && c.byteLength > 0) {
        this.chunks.push(c);
        this.starts.push(total);
        total += c.byteLength;
      }
    }
    this.length = total;
  }

  private findChunkIndex(pos: number): number {
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const start = this.starts[mid];
      const end = start + this.chunks[mid].byteLength;
      if (pos < start) {
        hi = mid - 1;
      } else if (pos >= end) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }

  public readByte(pos: number): number {
    if (pos < 0 || pos >= this.length) return -1;
    const idx = this.findChunkIndex(pos);
    if (idx < 0) return -1;
    return this.chunks[idx][pos - this.starts[idx]];
  }

  public readSlice(offset: number, length: number): Uint8Array {
    if (offset >= this.length || length <= 0) return new Uint8Array(0);
    const start = Math.max(0, offset);
    const avail = Math.min(length, this.length - start);
    if (avail <= 0) return new Uint8Array(0);

    let idx = this.findChunkIndex(start);
    if (idx < 0) return new Uint8Array(0);

    const relStart = start - this.starts[idx];
    const chunk = this.chunks[idx];
    if (relStart + avail <= chunk.byteLength) {
      return chunk.subarray(relStart, relStart + avail);
    }

    const out = new Uint8Array(avail);
    let written = 0;
    let curRel = relStart;
    while (written < avail && idx < this.chunks.length) {
      const src = this.chunks[idx];
      const take = Math.min(avail - written, src.byteLength - curRel);
      out.set(src.subarray(curRel, curRel + take), written);
      written += take;
      idx++;
      curRel = 0;
    }
    return out;
  }
}

type XRefEntry =
  | { kind: 'free' }
  | { kind: 'uncompressed'; offset: number; gen: number }
  | { kind: 'compressed'; objStmNum: number; index: number };

interface XRefIndex {
  entries: Map<number, XRefEntry>;
  lastStartXRef: number;
  size: number;
  rootRef: PDFRef;
  infoRef?: PDFRef;
  idObj?: PDFObject;
  isXRefStream: boolean;
  baseBytes: number;
  priorIncrementalBytes: number;
  incrementalRevisions: number;
}

function decodeLatin1(bytes: Uint8Array): string {
  // Fast ASCII/Latin-1 decoding in bounded chunks to avoid call-stack overflow
  if (bytes.byteLength <= 65535) {
    return String.fromCharCode.apply(null, bytes as unknown as number[]);
  }
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 32768) {
    const sub = bytes.subarray(i, Math.min(bytes.byteLength, i + 32768));
    out += String.fromCharCode.apply(null, sub as unknown as number[]);
  }
  return out;
}

function skipPdfWhitespace(source: ChunkedByteSource, pos: number): number {
  let p = pos;
  while (p < source.length) {
    const b = source.readByte(p);
    if (b === 32 || b === 9 || b === 10 || b === 13 || b === 0 || b === 12) {
      p++;
    } else if (b === 37) {
      // '%' comment line
      while (p < source.length) {
        const cb = source.readByte(p++);
        if (cb === 10 || cb === 13) break;
      }
    } else {
      break;
    }
  }
  return p;
}

function readAsciiToken(source: ChunkedByteSource, pos: number): { token: string; nextPos: number } {
  const start = skipPdfWhitespace(source, pos);
  let p = start;
  let tok = '';
  while (p < source.length) {
    const b = source.readByte(p);
    if (b <= 32 || b === 60 || b === 62 || b === 91 || b === 93 || b === 47 || b === 37) {
      break;
    }
    tok += String.fromCharCode(b);
    p++;
  }
  return { token: tok, nextPos: p };
}

function findLastStartXRefOffset(source: ChunkedByteSource): number | null {
  const windowSize = Math.min(source.length, 8192);
  if (windowSize < 16) return null;
  const tail = decodeLatin1(source.readSlice(source.length - windowSize, windowSize));
  const re = /startxref[\s\r\n]+(\d+)[\s\r\n]*%%EOF/g;
  let lastNum: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tail)) !== null) {
    const num = parseInt(match[1], 10);
    if (Number.isFinite(num) && num >= 0 && num < source.length) {
      lastNum = num;
    }
  }
  return lastNum;
}

function skipIndirectObjectHeaderInBytes(bytes: Uint8Array): Uint8Array | null {
  let pos = 0;
  const len = bytes.byteLength;
  const skipWs = () => {
    while (pos < len) {
      const b = bytes[pos];
      if (b === 32 || b === 9 || b === 10 || b === 13 || b === 0 || b === 12) {
        pos++;
      } else if (b === 37) {
        while (pos < len) {
          const cb = bytes[pos++];
          if (cb === 10 || cb === 13) break;
        }
      } else {
        break;
      }
    }
  };
  skipWs();
  // objNum
  let sawDigit = false;
  while (pos < len && bytes[pos] >= 48 && bytes[pos] <= 57) {
    pos++;
    sawDigit = true;
  }
  if (!sawDigit) return null;
  skipWs();
  // genNum
  sawDigit = false;
  while (pos < len && bytes[pos] >= 48 && bytes[pos] <= 57) {
    pos++;
    sawDigit = true;
  }
  if (!sawDigit) return null;
  skipWs();
  // 'obj'
  if (pos + 3 > len || bytes[pos] !== 111 || bytes[pos + 1] !== 98 || bytes[pos + 2] !== 106) {
    return null;
  }
  pos += 3;
  return bytes.subarray(pos);
}

function parseUnsignedIntBytes(bytes: Uint8Array, pos: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + bytes[pos + i];
  }
  return value;
}

function parseIndirectObjectSlice(bytes: Uint8Array, ctx: PDFContext): PDFObject | null {
  const body = skipIndirectObjectHeaderInBytes(bytes);
  if (!body || body.byteLength === 0) return null;
  return PDFObjectParser.forBytes(body, ctx).parseObject();
}

function findTrailerEndOffset(source: ChunkedByteSource, startOffset: number): number | null {
  // Scan from trailer offset to locate matching outer '>>' dictionary close.
  let pos = skipPdfWhitespace(source, startOffset);
  let depth = 0;
  let inString = false;
  let escaped = false;
  let strDepth = 0;
  const limit = Math.min(source.length, pos + 65536);

  while (pos < limit) {
    const b = source.readByte(pos);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (b === 92) {
        escaped = true;
      } else if (b === 40) {
        strDepth++;
      } else if (b === 41) {
        strDepth--;
        if (strDepth <= 0) inString = false;
      }
      pos++;
      continue;
    }
    if (b === 40) {
      inString = true;
      strDepth = 1;
      pos++;
      continue;
    }
    if (b === 60 && source.readByte(pos + 1) === 60) {
      depth++;
      pos += 2;
      continue;
    }
    if (b === 62 && source.readByte(pos + 1) === 62) {
      depth--;
      pos += 2;
      if (depth === 0) return pos;
      continue;
    }
    pos++;
  }
  return null;
}

async function parseXRefSectionFromSource(
  source: ChunkedByteSource,
  sectionOffset: number,
  entries: Map<number, XRefEntry>,
  checkpoint: SaveCheckpoint
): Promise<{
  isXRefStream: boolean;
  size: number;
  prev?: number;
  xrefStm?: number;
  rootRef?: PDFRef;
  hasEncrypt: boolean;
  infoRef?: PDFRef;
  idObj?: PDFObject;
  maxObjNum: number;
  endOffset: number;
} | null> {
  const start = skipPdfWhitespace(source, sectionOffset);
  const head = readAsciiToken(source, start);
  let maxObjNum = 0;

  if (head.token === 'xref') {
    let cursor = head.nextPos;
    let foundTrailer = false;

    while (cursor < source.length) {
      const firstTok = readAsciiToken(source, cursor);
      if (firstTok.token === 'trailer') {
        cursor = firstTok.nextPos;
        foundTrailer = true;
        break;
      }
      if (!/^\d+$/.test(firstTok.token)) return null;
      const startObj = parseInt(firstTok.token, 10);

      const countTok = readAsciiToken(source, firstTok.nextPos);
      if (!/^\d+$/.test(countTok.token)) return null;
      const count = parseInt(countTok.token, 10);

      cursor = countTok.nextPos;
      for (let i = 0; i < count; i++) {
        if (i % 1024 === 0) await checkpoint();
        const offTok = readAsciiToken(source, cursor);
        const genTok = readAsciiToken(source, offTok.nextPos);
        const flagTok = readAsciiToken(source, genTok.nextPos);
        cursor = flagTok.nextPos;
        if (!offTok.token || !genTok.token || (flagTok.token !== 'n' && flagTok.token !== 'f')) {
          return null;
        }
        const objNum = startObj + i;
        if (objNum > maxObjNum) maxObjNum = objNum;
        if (!entries.has(objNum)) {
          if (flagTok.token === 'n') {
            entries.set(objNum, {
              kind: 'uncompressed',
              offset: parseInt(offTok.token, 10),
              gen: parseInt(genTok.token, 10),
            });
          } else {
            entries.set(objNum, { kind: 'free' });
          }
        }
      }
    }

    if (!foundTrailer) return null;
    const dictStart = skipPdfWhitespace(source, cursor);
    const dictEnd = findTrailerEndOffset(source, dictStart);
    if (dictEnd === null) return null;

    const parseCtx = PDFContext.create();
    const trailerBytes = source.readSlice(dictStart, dictEnd - dictStart);
    const parsedTrailer = PDFObjectParser.forBytes(trailerBytes, parseCtx).parseObject();
    if (!(parsedTrailer instanceof PDFDict)) return null;

    const hasEncrypt = parsedTrailer.has(PDFName.of('Encrypt'));
    const rootRaw = parsedTrailer.get(PDFName.of('Root'));
    const rootRef = rootRaw instanceof PDFRef ? rootRaw : undefined;
    const infoRaw = parsedTrailer.get(PDFName.of('Info'));
    const infoRef = infoRaw instanceof PDFRef ? infoRaw : undefined;
    const idObj = parsedTrailer.get(PDFName.of('ID'));
    const sizeObj = parsedTrailer.get(PDFName.of('Size'));
    const prevObj = parsedTrailer.get(PDFName.of('Prev'));
    const xrefStmObj = parsedTrailer.get(PDFName.of('XRefStm'));

    return {
      isXRefStream: false,
      size: sizeObj instanceof PDFNumber ? sizeObj.asNumber() : maxObjNum + 1,
      prev: prevObj instanceof PDFNumber ? prevObj.asNumber() : undefined,
      xrefStm: xrefStmObj instanceof PDFNumber ? xrefStmObj.asNumber() : undefined,
      rootRef,
      hasEncrypt,
      infoRef,
      idObj,
      maxObjNum,
      endOffset: dictEnd,
    };
  }

  // Otherwise expect a Cross-Reference Stream object (`<num> <gen> obj << /Type /XRef ... >> stream ... endstream`)
  const parseCtx = PDFContext.create();
  let parsedObj: PDFObject | null = null;
  const maxWin = Math.min(source.length - start, 32 * 1024 * 1024);
  if (maxWin <= 0) return null;
  let winSize = Math.min(65536, maxWin);
  while (winSize <= maxWin) {
    const slice = source.readSlice(start, winSize);
    try {
      parsedObj = parseIndirectObjectSlice(slice, parseCtx);
      if (parsedObj) break;
    } catch {
      // Expand window if XRef stream exceeded current slice
    }
    if (winSize >= maxWin) break;
    winSize = Math.min(maxWin, winSize * 2);
  }

  if (!(parsedObj instanceof PDFRawStream)) return null;
  const dict = parsedObj.dict;
  if (dict.get(PDFName.of('Type')) !== PDFName.of('XRef')) return null;

  const hasEncrypt = dict.has(PDFName.of('Encrypt'));
  const sizeObj = dict.get(PDFName.of('Size'));
  if (!(sizeObj instanceof PDFNumber)) return null;
  const declaredSize = sizeObj.asNumber();

  const wObj = dict.get(PDFName.of('W'));
  if (!(wObj instanceof PDFArray) || wObj.size() < 3) return null;
  const w0 = (wObj.get(0) as PDFNumber).asNumber();
  const w1 = (wObj.get(1) as PDFNumber).asNumber();
  const w2 = (wObj.get(2) as PDFNumber).asNumber();
  const rowWidth = w0 + w1 + w2;
  if (rowWidth <= 0) return null;

  const subsections: Array<{ startObj: number; count: number }> = [];
  const indexObj = dict.get(PDFName.of('Index'));
  if (indexObj instanceof PDFArray) {
    for (let i = 0; i + 1 < indexObj.size(); i += 2) {
      const s = indexObj.get(i);
      const c = indexObj.get(i + 1);
      if (!(s instanceof PDFNumber) || !(c instanceof PDFNumber)) return null;
      subsections.push({ startObj: s.asNumber(), count: c.asNumber() });
    }
  } else {
    subsections.push({ startObj: 0, count: declaredSize });
  }

  const decoded = decodePDFRawStream(parsedObj).decode();
  let bytePos = 0;
  for (const sub of subsections) {
    for (let i = 0; i < sub.count; i++) {
      if (i % 4096 === 0) await checkpoint();
      if (bytePos + rowWidth > decoded.byteLength) return null;
      const type = w0 === 0 ? 1 : parseUnsignedIntBytes(decoded, bytePos, w0);
      const field1 = w1 === 0 ? 0 : parseUnsignedIntBytes(decoded, bytePos + w0, w1);
      const field2 = w2 === 0 ? 0 : parseUnsignedIntBytes(decoded, bytePos + w0 + w1, w2);
      bytePos += rowWidth;

      const objNum = sub.startObj + i;
      if (objNum > maxObjNum) maxObjNum = objNum;
      if (!entries.has(objNum)) {
        if (type === 0) {
          entries.set(objNum, { kind: 'free' });
        } else if (type === 1) {
          entries.set(objNum, { kind: 'uncompressed', offset: field1, gen: field2 });
        } else if (type === 2) {
          entries.set(objNum, { kind: 'compressed', objStmNum: field1, index: field2 });
        }
      }
    }
  }

  const rootRaw = dict.get(PDFName.of('Root'));
  const rootRef = rootRaw instanceof PDFRef ? rootRaw : undefined;
  const infoRaw = dict.get(PDFName.of('Info'));
  const infoRef = infoRaw instanceof PDFRef ? infoRaw : undefined;
  const idObj = dict.get(PDFName.of('ID'));
  const prevObj = dict.get(PDFName.of('Prev'));

  return {
    isXRefStream: true,
    size: declaredSize,
    prev: prevObj instanceof PDFNumber ? prevObj.asNumber() : undefined,
    rootRef,
    hasEncrypt,
    infoRef,
    idObj,
    maxObjNum,
    endOffset: Math.min(source.length, start + parsedObj.contents.byteLength),
  };
}

function findRevisionEndAfter(source: ChunkedByteSource, startOffset: number, upperBound: number): number {
  const limit = Math.min(source.length, Math.max(startOffset, upperBound));
  const chunkSize = 4096;
  const overlap = 16;
  let pos = Math.max(0, startOffset);
  while (pos < limit) {
    const readLen = Math.min(chunkSize, limit - pos);
    const text = decodeLatin1(source.readSlice(pos, readLen));
    const idx = text.indexOf('%%EOF');
    if (idx !== -1) {
      let end = pos + idx + 5;
      while (end < limit) {
        const b = source.readByte(end);
        if (b === 13 || b === 10) end++;
        else break;
      }
      return end;
    }
    if (pos + readLen >= limit) break;
    pos += readLen - overlap;
  }
  return limit;
}

async function parsePdfXRefIndex(source: ChunkedByteSource, checkpoint: SaveCheckpoint): Promise<XRefIndex | null> {
  const lastStartXRef = findLastStartXRefOffset(source);
  if (lastStartXRef === null) return null;

  const entries = new Map<number, XRefEntry>();
  const visitedOffsets = new Set<number>();
  const sectionOffsets: Array<{ offset: number; endOffset: number }> = [];
  let nextOffset: number | undefined = lastStartXRef;
  let isFirstSection = true;
  let firstSectionIsXRefStream = false;
  let rootRef: PDFRef | undefined;
  let infoRef: PDFRef | undefined;
  let idObj: PDFObject | undefined;
  let maxSize = 0;
  let guard = 0;

  while (nextOffset !== undefined) {
    if (guard >= MAX_XREF_CHAIN_DEPTH) return null;
    if (visitedOffsets.has(nextOffset)) return null;
    visitedOffsets.add(nextOffset);
    guard++;

    const sec = await parseXRefSectionFromSource(source, nextOffset, entries, checkpoint);
    if (!sec || sec.hasEncrypt) return null;
    sectionOffsets.push({ offset: nextOffset, endOffset: sec.endOffset });

    if (isFirstSection) {
      firstSectionIsXRefStream = sec.isXRefStream;
      isFirstSection = false;
    }
    if (!rootRef && sec.rootRef) rootRef = sec.rootRef;
    if (!infoRef && sec.infoRef) infoRef = sec.infoRef;
    if (!idObj && sec.idObj) idObj = sec.idObj;
    if (sec.size > maxSize) maxSize = sec.size;
    if (sec.maxObjNum + 1 > maxSize) maxSize = sec.maxObjNum + 1;

    if (sec.xrefStm !== undefined && !visitedOffsets.has(sec.xrefStm)) {
      visitedOffsets.add(sec.xrefStm);
      const hybrid = await parseXRefSectionFromSource(source, sec.xrefStm, entries, checkpoint);
      if (!hybrid || hybrid.hasEncrypt) return null;
      if (hybrid.maxObjNum + 1 > maxSize) maxSize = hybrid.maxObjNum + 1;
    }

    nextOffset = sec.prev;
  }

  if (!rootRef) return null;

  // Compute base revision size and stacked incremental revision count
  // (accounting for linearized PDFs whose base revision has a 2-section pair).
  let baseIdx = sectionOffsets.length - 1;
  if (baseIdx >= 1 && sectionOffsets[baseIdx - 1].offset < sectionOffsets[baseIdx].offset) {
    baseIdx--;
  }
  const incrementalRevisions = Math.max(0, baseIdx);
  let baseBytes = source.length;
  let priorIncrementalBytes = 0;
  if (incrementalRevisions > 0) {
    const baseSection = sectionOffsets[sectionOffsets.length - 1];
    const firstIncrementalXRefOffset = sectionOffsets[baseIdx - 1].offset;
    baseBytes = findRevisionEndAfter(source, baseSection.endOffset, firstIncrementalXRefOffset);
    priorIncrementalBytes = Math.max(0, source.length - baseBytes);
  }

  return {
    entries,
    lastStartXRef,
    size: maxSize,
    rootRef,
    infoRef,
    idObj,
    isXRefStream: firstSectionIsXRefStream,
    baseBytes,
    priorIncrementalBytes,
    incrementalRevisions,
  };
}

class PdfByteObjectReader {
  private readonly rawCache = new Map<number, PDFObject>();
  private readonly objStmCache = new Map<number, Map<number, PDFObject>>();
  private readonly scratchParseCtx: PDFContext;

  constructor(
    private readonly source: ChunkedByteSource,
    private readonly xref: XRefIndex,
    private readonly target?: PDFContext
  ) {
    this.scratchParseCtx = target ?? PDFContext.create();
  }

  public loadIndirect(ref: PDFRef): PDFObject | undefined {
    if (this.target) {
      const entry = this.xref.entries.get(ref.objectNumber);
      if (!entry || entry.kind === 'free' ||
          ref.generationNumber !== (entry.kind === 'uncompressed' ? entry.gen : 0)) {
        throw new Error('Invalid indirect reference');
      }
      if (entry.kind === 'uncompressed') {
        const header = decodeLatin1(this.source.readSlice(entry.offset, 64)).match(/^\s*(\d+)\s+(\d+)\s+obj\b/);
        if (!header || Number(header[1]) !== ref.objectNumber || Number(header[2]) !== ref.generationNumber) {
          throw new Error('Invalid object offset');
        }
      }
    }
    const cached = this.rawCache.get(ref.objectNumber);
    if (cached !== undefined) return cached;

    const entry = this.xref.entries.get(ref.objectNumber);
    if (!entry || entry.kind === 'free') return undefined;

    if (entry.kind === 'uncompressed') {
      const obj = this.parseUncompressedAt(entry.offset);
      if (obj) this.cache(ref, obj);
      return obj;
    }

    const streamObjs = this.loadObjectStream(entry.objStmNum);
    const obj = streamObjs?.get(ref.objectNumber);
    if (obj) this.cache(ref, obj);
    return obj;
  }

  private cache(ref: PDFRef, obj: PDFObject) {
    this.rawCache.set(ref.objectNumber, obj);
    this.target?.assign(ref, obj);
  }

  public resolve<T extends PDFObject>(
    val: PDFObject | undefined,
    ctor?: Function & { prototype: T }
  ): T | undefined {
    let cur = val;
    let hops = 0;
    while (cur instanceof PDFRef && hops < 16) {
      cur = this.loadIndirect(cur);
      hops++;
    }
    if (!cur) return undefined;
    if (ctor && !(cur instanceof ctor)) return undefined;
    return cur as T;
  }

  private parseUncompressedAt(offset: number): PDFObject | undefined {
    if (offset < 0 || offset >= this.source.length) return undefined;
    // Allow up to 72 MiB so legacy uncompressed UTF-16BE hex annotations up to
    // MAX_ANNOTATION_MODEL_CHARS (16 MiB chars = 64 MiB hex) remain readable.
    const maxWin = Math.min(this.source.length - offset, 72 * 1024 * 1024);
    if (maxWin <= 0) return undefined;
    let win = Math.min(32768, maxWin);
    while (win <= maxWin) {
      const slice = this.source.readSlice(offset, win);
      try {
        const obj = parseIndirectObjectSlice(slice, this.scratchParseCtx);
        if (obj) return obj;
      } catch {
        // Retry with larger slice if an inline stream dictionary spanned past current window
      }
      if (win >= maxWin) break;
      win = Math.min(maxWin, win * 2);
    }
    return undefined;
  }

  private loadObjectStream(objStmNum: number): Map<number, PDFObject> | undefined {
    const cached = this.objStmCache.get(objStmNum);
    if (cached) return cached;

    const entry = this.xref.entries.get(objStmNum);
    if (!entry || entry.kind !== 'uncompressed') return undefined;

    const rawObj = this.parseUncompressedAt(entry.offset);
    if (!(rawObj instanceof PDFRawStream)) return undefined;
    if (rawObj.dict.get(PDFName.of('Type')) !== PDFName.of('ObjStm')) return undefined;

    const firstNum = rawObj.dict.get(PDFName.of('First'));
    const nNum = rawObj.dict.get(PDFName.of('N'));
    if (!(firstNum instanceof PDFNumber) || !(nNum instanceof PDFNumber)) return undefined;
    const firstOffset = firstNum.asNumber();
    const count = nNum.asNumber();

    const decoded = decodePDFRawStream(rawObj).decode();
    const headerText = decodeLatin1(decoded.subarray(0, Math.min(decoded.byteLength, firstOffset)));
    const tokens = headerText.trim().split(/\s+/);
    const result = new Map<number, PDFObject>();

    const pairs: Array<{ objNum: number; relOffset: number }> = [];
    for (let i = 0; i < count; i++) {
      const numStr = tokens[i * 2];
      const offStr = tokens[i * 2 + 1];
      if (!numStr || !offStr) break;
      const objNum = parseInt(numStr, 10);
      const relOffset = parseInt(offStr, 10);
      if (Number.isFinite(objNum) && Number.isFinite(relOffset)) {
        pairs.push({ objNum, relOffset });
      }
    }

    for (let i = 0; i < pairs.length; i++) {
      const absOffset = firstOffset + pairs[i].relOffset;
      const nextOffset = i + 1 < pairs.length ? firstOffset + pairs[i + 1].relOffset : decoded.byteLength;
      const slice = decoded.subarray(absOffset, Math.max(absOffset, nextOffset));
      try {
        const parsed = PDFObjectParser.forBytes(slice, this.scratchParseCtx).parseObject();
        result.set(pairs[i].objNum, parsed);
      } catch {
        // Try unbounded suffix slice in case object boundary overlaps parser lookahead
        const suffix = decoded.subarray(absOffset);
        const parsed = PDFObjectParser.forBytes(suffix, this.scratchParseCtx).parseObject();
        result.set(pairs[i].objNum, parsed);
      }
    }

    this.objStmCache.set(objStmNum, result);
    return result;
  }
}

interface CollectedPageMeta {
  pageIndex: number;
  ref: PDFRef;
  rawDict: PDFDict;
  parentRef: PDFRef;
  inheritedMediaBox?: PDFArray;
  inheritedCropBox?: PDFArray;
  inheritedRotate?: PDFNumber;
}

async function collectPagesFromTree(
  reader: PdfByteObjectReader,
  nodeRef: PDFRef,
  parentRef: PDFRef | undefined,
  inheritedMediaBox: PDFArray | undefined,
  inheritedCropBox: PDFArray | undefined,
  inheritedRotate: PDFNumber | undefined,
  out: CollectedPageMeta[],
  visited: Set<number>,
  checkpoint: SaveCheckpoint
): Promise<boolean> {
  if (visited.size % 32 === 0) await checkpoint();
  if (visited.has(nodeRef.objectNumber)) return false;
  visited.add(nodeRef.objectNumber);

  const dict = reader.resolve(nodeRef, PDFDict);
  if (!dict) return false;

  const nodeType = dict.get(PDFName.of('Type'));
  const kidsArr = reader.resolve(dict.get(PDFName.of('Kids')), PDFArray);

  const mediaBox = reader.resolve(dict.get(PDFName.of('MediaBox')), PDFArray) ?? inheritedMediaBox;
  const cropBox = reader.resolve(dict.get(PDFName.of('CropBox')), PDFArray) ?? inheritedCropBox;
  const rotate = reader.resolve(dict.get(PDFName.of('Rotate')), PDFNumber) ?? inheritedRotate;

  if (nodeType === PDFName.of('Page') && !kidsArr) {
    if (!parentRef || !mediaBox) return false;
    out.push({
      pageIndex: out.length,
      ref: nodeRef,
      rawDict: dict,
      parentRef,
      inheritedMediaBox: mediaBox,
      inheritedCropBox: cropBox,
      inheritedRotate: rotate,
    });
    return true;
  }

  if (kidsArr) {
    for (let i = 0; i < kidsArr.size(); i++) {
      const kidRaw = kidsArr.get(i);
      if (!(kidRaw instanceof PDFRef)) return false;
      if (!await collectPagesFromTree(reader, kidRaw, nodeRef, mediaBox, cropBox, rotate, out, visited, checkpoint)) {
        return false;
      }
    }
    return true;
  }

  return false;
}

/**
 * Build an annotation-only view. The original page dictionaries retain all
 * resource and content references. Only the Annots arrays may be replaced.
 * Unsupported structures use the full parser instead of guessing at metadata.
 */
export async function indexPdfForDisplay(bytes: Uint8Array) {
  const source = new ChunkedByteSource([bytes]);
  const checkpoint = createSaveCheckpoint();
  const xref = await parsePdfXRefIndex(source, checkpoint);
  if (!xref) return null;
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  for (const [ref] of ctx.enumerateIndirectObjects()) ctx.delete(ref);
  ctx.largestObjectNumber = xref.size - 1;
  const reader = new PdfByteObjectReader(source, xref, ctx);
  const catalog = reader.resolve(xref.rootRef, PDFDict);
  const root = catalog?.get(PDFName.of('Pages'));
  if (!catalog || !(root instanceof PDFRef)) return null;
  doc.catalog.set(PDFName.of('Pages'), root);
  const stateKey = PDFName.of('VEditorState');
  if (catalog.has(stateKey)) {
    const state = reader.resolve(catalog.get(stateKey));
    if (!(state instanceof PDFString || state instanceof PDFHexString)) return null;
    doc.catalog.set(stateKey, state);
  }

  const pages: CollectedPageMeta[] = [];
  if (!await collectPagesFromTree(reader, root, undefined, undefined, undefined, undefined,
      pages, new Set(), checkpoint)) return null;
  const count = reader.resolve(reader.resolve(root, PDFDict)?.get(PDFName.of('Count')), PDFNumber);
  if (!pages.length || pages.length !== count?.asNumber()) return null;
  const annotsKey = PDFName.of('Annots');
  const originals = new Map<CollectedPageMeta, PDFObject>();
  for (const page of pages) {
    if (page.pageIndex % 32 === 0) await checkpoint();
    if (page.rawDict.get(PDFName.of('Parent')) !== page.parentRef) return null;
    if (page.rawDict.get(PDFName.of('UserUnit')) instanceof PDFRef) return null;
    const raw = page.rawDict.get(annotsKey);
    if (!raw) continue;
    const list = reader.resolve(raw, PDFArray);
    if (!list) return null;
    originals.set(page, raw);
    for (let i = 0; i < list.size(); i++) {
      if (i % 64 === 0) await checkpoint();
      const dict = reader.resolve(list.get(i), PDFDict);
      const subtype = dict?.get(PDFName.of('Subtype'));
      if (!dict || !(subtype instanceof PDFName)) return null;
      if (subtype === PDFName.of('Link')) continue;
      // Text appearance streams and external stamps require font/resources.
      if (!dict.has(PDFName.of('VEditorData')) &&
          (subtype === PDFName.of('FreeText') ||
           (subtype === PDFName.of('Stamp') && !dict.has(PDFName.of('VEditorComposite'))))) return null;
      // Hydrate compact/chunked VEditor model streams so display import can decode them.
      if (dict.has(PDFName.of('VEditorData'))) {
        const vData = reader.resolve(dict.get(PDFName.of('VEditorData')));
        if (!vData) return null;
        if (dict.has(PDFName.of('VEditorChunks'))) {
          const chunksArr = reader.resolve(dict.get(PDFName.of('VEditorChunks')), PDFArray);
          if (!chunksArr) return null;
          for (let c = 0; c < chunksArr.size(); c++) {
            if (c % 64 === 0) await checkpoint();
            const chunkObj = reader.resolve(chunksArr.get(c), PDFRawStream);
            if (!chunkObj) return null;
          }
        }
        if (dict.has(PDFName.of('VEditorChunkAPs'))) {
          const apArr = reader.resolve(dict.get(PDFName.of('VEditorChunkAPs')), PDFArray);
          if (!apArr) return null;
        }
      }
      for (const [key, value] of dict.entries()) {
        if (
          value instanceof PDFRef &&
          !['P', 'AP', 'Parent', 'Popup', 'VEditorData', 'VEditorChunks', 'VEditorChunkAPs'].includes(key.decodeText())
        ) return null;
      }
    }
  }
  const leaves = doc.getPages();
  if (leaves.length !== pages.length || leaves.some((p, i) => p.node !== pages[i].rawDict)) return null;
  return {
    doc,
    renderDelta(): Uint8Array {
      const changed: Array<[PDFRef, PDFObject]> = [];
      for (const [page, original] of originals) {
        if (page.rawDict.get(annotsKey) !== original) changed.push([page.ref, page.rawDict]);
      }
      return serializeIncrement(source.length, xref, doc, changed).deltaBytes;
    }
  };
}

/** Recursively clones non-stream PDF objects into `ctx`, resolving indirect sub-refs except skipped keys (like `/AP` streams). */
function cloneResolvedSubValuesIntoContext(
  reader: PdfByteObjectReader,
  obj: PDFObject,
  ctx: PDFContext,
  skipDictKeys: Set<string>,
  seenRefs: Set<number> = new Set()
): PDFObject {
  if (obj instanceof PDFRef) {
    if (seenRefs.has(obj.objectNumber)) return obj;
    seenRefs.add(obj.objectNumber);
    const resolved = reader.loadIndirect(obj);
    if (!resolved || resolved instanceof PDFStream) return obj;
    const cloned = cloneResolvedSubValuesIntoContext(reader, resolved, ctx, skipDictKeys, seenRefs);
    return cloned;
  }
  if (obj instanceof PDFArray) {
    const arr = PDFArray.withContext(ctx);
    for (let i = 0; i < obj.size(); i++) {
      arr.push(cloneResolvedSubValuesIntoContext(reader, obj.get(i), ctx, skipDictKeys, seenRefs));
    }
    return arr;
  }
  if (obj instanceof PDFDict) {
    const dict = PDFDict.withContext(ctx);
    for (const [k, v] of obj.entries()) {
      const keyName = k.decodeText();
      if (skipDictKeys.has(keyName)) {
        dict.set(k, v);
      } else {
        dict.set(k, cloneResolvedSubValuesIntoContext(reader, v, ctx, skipDictKeys, seenRefs));
      }
    }
    return dict;
  }
  return obj.clone(ctx);
}

function serializeObjectFingerprint(obj: PDFObject): string {
  const size = obj.sizeInBytes();
  const buf = new Uint8Array(size);
  obj.copyBytesInto(buf, 0);
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.byteLength; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return `${buf.byteLength}:${(h >>> 0).toString(16)}`;
}

function parseVEditorCatalogString(reader: PdfByteObjectReader, catalogDict: PDFDict): {
  compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }>;
} {
  const raw = catalogDict.get(PDFName.of('VEditorState'));
  const resolved = reader.resolve(raw);
  if (!(resolved instanceof PDFHexString || resolved instanceof PDFString)) {
    return { compositeAnnotations: [] };
  }
  try {
    const parsed = JSON.parse(decodePdfText(resolved));
    const compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }> = [];
    if (parsed && parsed.compositeAnnotations && typeof parsed.compositeAnnotations === 'object') {
      for (const [pageKey, list] of Object.entries(parsed.compositeAnnotations)) {
        const pIdx = Number(pageKey);
        if (!Array.isArray(list)) continue;
        for (const ann of list) {
          if (ann && typeof ann === 'object') {
            compositeAnnotations.push({ pageIndex: pIdx, annotation: ann as Annotation });
          }
        }
      }
    }
    return { compositeAnnotations };
  } catch {
    return { compositeAnnotations: [] };
  }
}

export interface IncrementalSaveOptions {
  document: DocumentSession;
  previousAnnotations?: Record<number, Annotation[]>;
  pageRotations?: Record<number, number>;
  bakePageRotations?: boolean;
  dpi?: 72 | 150 | 300 | 600;
  embedCompositeAnnotations?: boolean;
  preRenderedComposites?: Map<number, PreRenderedCompositeStamp>;
  loadUnicodeFont?: () => Promise<Uint8Array>;
  flatten?: boolean;
  readingTint?: string;
  darkMode?: boolean;
  password?: string;
  pageRange?: { start: number; end: number };
  pageIndices?: number[];
  /** Optional policy override for max incremental revisions before full rewrite. */
  maxIncrementalRevisions?: number;
  /** Optional policy override for cumulative incremental growth cap before full rewrite. */
  maxIncrementalGrowthBytes?: number;
}

export interface IncrementalSaveResult {
  deltaBytes: Uint8Array;
  newTotalBytes: number;
}

/**
 * Checks whether a PDF save can run on the fast ISO 32000-1 §7.5.6 incremental path
 * and produces the tiny binary delta when eligible, or returns `null` so callers fall
 * back seamlessly to full serialization.
 */
export async function buildIncrementalPdfUpdate(
  options: IncrementalSaveOptions
): Promise<IncrementalSaveResult | null> {
  const doc = options.document;
  if (!doc || !doc.fileData || doc.fileData.byteLength < 32) return null;

  // Conditions that require full document rewrite rather than incremental append:
  if (
    options.flatten ||
    options.password ||
    options.pageRange ||
    (options.pageIndices && options.pageIndices.length > 0) ||
    options.darkMode ||
    (options.readingTint && options.readingTint !== 'normal') ||
    (doc.formValues && Object.keys(doc.formValues).length > 0)
  ) {
    return null;
  }

  // Reject if any page contains LaTeX annotations (they modify page `/Contents` streams)
  for (const list of Object.values(doc.annotations)) {
    if (Array.isArray(list) && list.some((a) => a.type === 'latex')) {
      return null;
    }
  }

  const userRotations = options.pageRotations ?? {};
  const chunkList: Uint8Array[] = [doc.fileData, ...(doc.incrementalDeltas ?? [])];
  const source = new ChunkedByteSource(chunkList);

  const checkpoint = createSaveCheckpoint();
  const xref = await parsePdfXRefIndex(source, checkpoint);
  if (!xref) return null;

  const reader = new PdfByteObjectReader(source, xref);
  const origCatalogRaw = reader.loadIndirect(xref.rootRef);
  if (!(origCatalogRaw instanceof PDFDict)) return null;

  // Reject AcroForm documents only when form values exist (already checked above);
  // bail out on missing Pages tree.
  const pagesRootRef = origCatalogRaw.get(PDFName.of('Pages'));
  if (!(pagesRootRef instanceof PDFRef)) return null;

  const allPages: CollectedPageMeta[] = [];
  if (!await collectPagesFromTree(reader, pagesRootRef, undefined, undefined, undefined, undefined, allPages, new Set(), checkpoint)) {
    return null;
  }
  if (allPages.length !== doc.pageCount || allPages.length === 0) {
    return null;
  }

  const knownIds = new Set(doc.importedAnnotationIds ?? []);
  for (const list of Object.values(doc.annotations)) {
    if (Array.isArray(list)) {
      for (const ann of list) knownIds.add(ann.id);
    }
  }
  if (options.previousAnnotations) {
    for (const list of Object.values(options.previousAnnotations)) {
      if (Array.isArray(list)) {
        for (const ann of list) knownIds.add(ann.id);
      }
    }
  }

  const annotations: Record<number, Annotation[]> = { ...doc.annotations };
  const prevState = parseVEditorCatalogString(reader, origCatalogRaw);
  for (const { pageIndex, annotation } of prevState.compositeAnnotations) {
    if (knownIds.has(annotation.id)) continue;
    annotations[pageIndex] = [...(annotations[pageIndex] ?? []), annotation];
  }

  // Determine exact subset of pages whose `/Annots` or `/Rotate` might change.
  const dirtyPageSet = new Set<number>();
  if (options.previousAnnotations) {
    const candidatePages = new Set<number>();
    for (const k of Object.keys(annotations)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < allPages.length) candidatePages.add(idx);
    }
    for (const k of Object.keys(options.previousAnnotations)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < allPages.length) candidatePages.add(idx);
    }
    for (const idx of candidatePages) {
      const curList = annotations[idx] ?? [];
      const prevList = options.previousAnnotations[idx] ?? [];
      if (!annotationsEqual(curList, prevList)) {
        dirtyPageSet.add(idx);
      }
    }
  } else {
    const presentIds = new Set<string>();
    for (const [k, list] of Object.entries(annotations)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < allPages.length && Array.isArray(list) && list.length > 0) {
        dirtyPageSet.add(idx);
        for (const ann of list) presentIds.add(ann.id);
      }
    }
    const hasDeletedImported = (doc.importedAnnotationIds ?? []).some((id) => !presentIds.has(id));
    if (hasDeletedImported) {
      for (let idx = 0; idx < allPages.length; idx++) {
        if (allPages[idx].rawDict.has(PDFName.of('Annots'))) {
          dirtyPageSet.add(idx);
        }
      }
    }
  }
  for (const { pageIndex } of prevState.compositeAnnotations) {
    if (pageIndex >= 0 && pageIndex < allPages.length) {
      dirtyPageSet.add(pageIndex);
    }
  }
  if (options.bakePageRotations !== false) {
    for (const [k, rot] of Object.entries(userRotations)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < allPages.length && ((rot || 0) % 360 + 360) % 360 !== 0) {
        dirtyPageSet.add(idx);
      }
    }
  }

  const dirtyPageIndices = [...dirtyPageSet].sort((a, b) => a - b);

  // Build isolated staging PDFDocument carrying ONLY Catalog + dirty pages
  const stagingDoc = await PDFDocument.create({ updateMetadata: false });

  // Delete starter objects (e.g. 1 0 R, 2 0 R) so they can never collide with loaded original refs!
  const starterObjects = stagingDoc.context.enumerateIndirectObjects();
  for (const [starterRef] of starterObjects) {
    stagingDoc.context.delete(starterRef);
  }
  stagingDoc.context.largestObjectNumber = Math.max(xref.size - 1, 1);

  const stagingPages = PDFPageTree.withContext(stagingDoc.context);
  const stagingPagesRef = stagingDoc.context.register(stagingPages);
  stagingDoc.catalog.set(PDFName.of('Pages'), stagingPagesRef);
  const stagingCatalogRef = stagingDoc.context.register(stagingDoc.catalog);
  stagingDoc.context.trailerInfo.Root = stagingCatalogRef;

  const excludedNewRefs = new Set<string>([stagingCatalogRef.toString(), stagingPagesRef.toString()]);
  const preSyncFingerprints = new Map<string, string>();
  const skipAnnotSubKeys = new Set(['AP', 'Parent', 'P', 'Popup', 'VEditorData', 'VEditorChunks', 'VEditorChunkAPs']);

  // Track temporary keys added to page leafs during sync so we never spuriously dirty `/Pages` parent or inherited props
  const leafRestorers: Array<() => void> = [];
  const origToRemapped = new Map<number, number>();
  const remappedAnnotations: Record<number, Annotation[]> = {};
  const dirtyLogicalAnnotations: Record<number, Annotation[]> = {};
  const trackedLegacyHexAnnots: Array<{
    leaf: PDFPageLeaf;
    annotRef?: PDFRef;
    directDict?: PDFDict;
    origDataFingerprint: string;
    legacyBytes: number;
  }> = [];

  const assignOriginalRef = (ref: PDFRef, obj: PDFObject) => {
    stagingDoc.context.assign(ref, obj);
    preSyncFingerprints.set(ref.toString(), serializeObjectFingerprint(obj));
  };

  const hydrateIndirectRefIfNeeded = (ref: PDFRef): PDFObject | undefined => {
    const key = ref.toString();
    if (preSyncFingerprints.has(key)) {
      return stagingDoc.context.lookup(ref);
    }
    const loaded = reader.loadIndirect(ref);
    if (!loaded) return undefined;
    const cloned = loaded.clone(stagingDoc.context);
    assignOriginalRef(ref, cloned);
    return cloned;
  };

  const hydrateVEditorModelRefs = (leaf: PDFPageLeaf, annotDict: PDFDict, annotRef?: PDFRef) => {
    const vDataRaw = annotDict.get(PDFName.of('VEditorData'));
    if (vDataRaw !== undefined) {
      let resolvedData: PDFObject | undefined = vDataRaw;
      if (vDataRaw instanceof PDFRef) {
        resolvedData = hydrateIndirectRefIfNeeded(vDataRaw);
      }
      const vNative = reader.resolve(annotDict.get(PDFName.of('VEditorNative')), PDFNumber)?.asNumber() ?? 0;
      if (vNative >= 1 && (resolvedData instanceof PDFHexString || resolvedData instanceof PDFString)) {
        trackedLegacyHexAnnots.push({
          leaf,
          annotRef,
          directDict: annotRef ? undefined : annotDict,
          origDataFingerprint: serializeObjectFingerprint(resolvedData),
          legacyBytes: resolvedData.sizeInBytes(),
        });
      }
    }

    const hydrateRefArray = (dictKey: string) => {
      const rawArr = annotDict.get(PDFName.of(dictKey));
      if (rawArr === undefined) return;
      let arr: PDFObject | undefined = rawArr;
      if (rawArr instanceof PDFRef) {
        arr = hydrateIndirectRefIfNeeded(rawArr);
      }
      if (arr instanceof PDFArray) {
        for (let idx = 0; idx < arr.size(); idx++) {
          const elem = arr.get(idx);
          if (elem instanceof PDFRef) {
            hydrateIndirectRefIfNeeded(elem);
          }
        }
      }
    };

    hydrateRefArray('VEditorChunks');
    hydrateRefArray('VEditorChunkAPs');
  };

  // Clone origCatalogDict at xref.rootRef into stagingDoc.context (resolving direct/indirect VEditorState if ref)
  const workingCatalogDict = PDFDict.withContext(stagingDoc.context);
  for (const [k, v] of origCatalogRaw.entries()) {
    if (k === PDFName.of('VEditorState') && v instanceof PDFRef) {
      const resolvedState = reader.loadIndirect(v);
      workingCatalogDict.set(k, resolvedState ? resolvedState.clone(stagingDoc.context) : v);
    } else {
      workingCatalogDict.set(k, v);
    }
  }
  assignOriginalRef(xref.rootRef, workingCatalogDict);

  // Hydrate ONLY dirty pages
  for (let remappedIdx = 0; remappedIdx < dirtyPageIndices.length; remappedIdx++) {
    await checkpoint();
    const origIdx = dirtyPageIndices[remappedIdx];
    origToRemapped.set(origIdx, remappedIdx);
    const pageAnns = annotations[origIdx] ?? [];
    remappedAnnotations[remappedIdx] = pageAnns;
    dirtyLogicalAnnotations[origIdx] = pageAnns;

    const meta = allPages[origIdx];
    const leaf = PDFPageLeaf.fromMapWithContext(new Map(), stagingDoc.context, false);
    for (const [k, v] of meta.rawDict.entries()) {
      leaf.set(k, v);
    }

    const hadMediaBox = leaf.has(PDFName.of('MediaBox'));
    const hadCropBox = leaf.has(PDFName.of('CropBox'));
    const hadRotate = leaf.has(PDFName.of('Rotate'));
    const origMediaVal = leaf.get(PDFName.of('MediaBox'));
    const origCropVal = leaf.get(PDFName.of('CropBox'));
    const origRotateVal = leaf.get(PDFName.of('Rotate'));
    const origAnnotsVal = leaf.get(PDFName.of('Annots'));

    // Snapshot unmodified leaf fingerprint BEFORE injecting temporary staging Parent / inherited MediaBox
    assignOriginalRef(meta.ref, leaf);

    // Ensure MediaBox / CropBox / Rotate are directly readable during sync
    if (!hadMediaBox && meta.inheritedMediaBox) {
      leaf.set(PDFName.of('MediaBox'), cloneResolvedSubValuesIntoContext(reader, meta.inheritedMediaBox, stagingDoc.context, skipAnnotSubKeys));
    } else if (origMediaVal instanceof PDFRef) {
      leaf.set(PDFName.of('MediaBox'), cloneResolvedSubValuesIntoContext(reader, origMediaVal, stagingDoc.context, skipAnnotSubKeys));
    }
    if (!hadCropBox && meta.inheritedCropBox) {
      leaf.set(PDFName.of('CropBox'), cloneResolvedSubValuesIntoContext(reader, meta.inheritedCropBox, stagingDoc.context, skipAnnotSubKeys));
    } else if (origCropVal instanceof PDFRef) {
      leaf.set(PDFName.of('CropBox'), cloneResolvedSubValuesIntoContext(reader, origCropVal, stagingDoc.context, skipAnnotSubKeys));
    }
    if (!hadRotate && meta.inheritedRotate) {
      leaf.set(PDFName.of('Rotate'), meta.inheritedRotate.clone());
    } else if (origRotateVal instanceof PDFRef) {
      const rotObj = reader.resolve(origRotateVal, PDFNumber);
      if (rotObj) leaf.set(PDFName.of('Rotate'), rotObj.clone());
    }

    // Hydrate page `/Annots` array and each annotation dictionary so sync helpers can inspect NM/Subtype/Hashes
    if (origAnnotsVal) {
      const resolvedAnnots = reader.resolve(origAnnotsVal, PDFArray);
      if (resolvedAnnots) {
        const hydratedArr = PDFArray.withContext(stagingDoc.context);
        for (let aIdx = 0; aIdx < resolvedAnnots.size(); aIdx++) {
          const item = resolvedAnnots.get(aIdx);
          if (item instanceof PDFRef) {
            hydratedArr.push(item);
            if (!preSyncFingerprints.has(item.toString())) {
              const annotRaw = reader.loadIndirect(item);
              if (annotRaw) {
                const clonedAnnot = cloneResolvedSubValuesIntoContext(
                  reader,
                  annotRaw,
                  stagingDoc.context,
                  skipAnnotSubKeys
                );
                assignOriginalRef(item, clonedAnnot);
                if (clonedAnnot instanceof PDFDict) {
                  hydrateVEditorModelRefs(leaf, clonedAnnot, item);
                }
              }
            }
          } else {
            const clonedDirect = cloneResolvedSubValuesIntoContext(reader, item, stagingDoc.context, skipAnnotSubKeys);
            hydratedArr.push(clonedDirect);
            if (clonedDirect instanceof PDFDict) {
              hydrateVEditorModelRefs(leaf, clonedDirect);
            }
          }
        }
        leaf.set(PDFName.of('Annots'), hydratedArr);
      }
    }

    // Set temporary staging Parent during sync, then restore real parent & clean inherited props afterwards
    leaf.set(PDFName.of('Parent'), stagingPagesRef);
    stagingPages.pushLeafNode(meta.ref);

    let rotatedByUser = false;
    leafRestorers.push(() => {
      leaf.set(PDFName.of('Parent'), meta.parentRef);
      if (!hadMediaBox) {
        leaf.delete(PDFName.of('MediaBox'));
      } else if (origMediaVal !== undefined) {
        leaf.set(PDFName.of('MediaBox'), origMediaVal);
      }
      if (!hadCropBox) {
        leaf.delete(PDFName.of('CropBox'));
      } else if (origCropVal !== undefined) {
        leaf.set(PDFName.of('CropBox'), origCropVal);
      }
      if (!rotatedByUser) {
        if (!hadRotate) {
          leaf.delete(PDFName.of('Rotate'));
        } else if (origRotateVal !== undefined) {
          leaf.set(PDFName.of('Rotate'), origRotateVal);
        }
      }
    });

    // Apply user rotation when bakePageRotations is active
    if (options.bakePageRotations !== false) {
      const userRot = ((userRotations[origIdx] || 0) % 360 + 360) % 360;
      if (userRot !== 0) {
        const nativeRotObj = reader.resolve(origRotateVal, PDFNumber) ?? meta.inheritedRotate;
        const nativeRot = (((nativeRotObj?.asNumber() ?? 0) % 360) + 360) % 360;
        leaf.set(PDFName.of('Rotate'), PDFNumber.of((nativeRot + userRot) % 360));
        rotatedByUser = true;
      }
    }
  }

  // Compute composite annotations across ALL annotated pages so VEditorState retains clean pages' composite items
  const allFallbackBakedIds = new Set<string>();
  buildNormalizedNativeAnnotationsMap(annotations, allFallbackBakedIds);
  const allAnnotatedPageIndices = Object.keys(annotations)
    .map(Number)
    .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < allPages.length && (annotations[idx]?.length ?? 0) > 0)
    .sort((a, b) => a - b);

  const fallbackBakedIds = new Set<string>(allFallbackBakedIds);
  const normalizedAnnotations = buildNormalizedNativeAnnotationsMap(dirtyLogicalAnnotations, fallbackBakedIds);

  if (dirtyPageIndices.length > 0 && (Object.keys(normalizedAnnotations).length > 0 || knownIds.size > 0)) {
    try {
      await syncNativeAnnotations(
        stagingDoc,
        normalizedAnnotations,
        options.loadUnicodeFont,
        knownIds,
        { pageIndexMap: dirtyPageIndices }
      );
    } catch (err) {
      if (isAnnotationModelLimitError(err)) throw err;
      return null;
    }
    try {
      syncNativeInkAnnotations(stagingDoc, remappedAnnotations, knownIds);
    } catch {
      return null;
    }
  }

  const allDirtyPages = dirtyPageIndices.length > 0 ? stagingDoc.getPages() : [];
  const compositeStateByPage = collectCompositeAnnotationsByPage(
    annotations,
    allAnnotatedPageIndices,
    fallbackBakedIds
  );

  if (dirtyPageIndices.length > 0 && options.embedCompositeAnnotations !== false) {
    for (let remappedIdx = 0; remappedIdx < dirtyPageIndices.length; remappedIdx++) {
      const origIdx = dirtyPageIndices[remappedIdx];
      const pdfPage = allDirtyPages[remappedIdx];
      const compositeAnns = (compositeStateByPage[origIdx] || []).filter(
        (a) => !(a.type === 'link' && a.style === 'invisible')
      );
      if (compositeAnns.length === 0) {
        stripCompositeStampOnPage(stagingDoc, pdfPage);
        continue;
      }
      const preRendered = options.preRenderedComposites?.get(origIdx);
      if (!preRendered) {
        // Composite items need Canvas2D pre-rendering (signature, measure, custom stamp).
        // If caller already checked existing composite hash or needs Canvas2D, check existing hash first:
        const metrics = getPageBoxMetrics(pdfPage);
        const compHash = computeCompositeHash(compositeAnns, metrics.pageRot, options.dpi || 150);
        const existingAnnots = pdfPage.node.Annots();
        let matchesExisting = false;
        if (existingAnnots instanceof PDFArray) {
          for (let k = 0; k < existingAnnots.size(); k++) {
            const d = stagingDoc.context.lookup(existingAnnots.get(k));
            if (
              d instanceof PDFDict &&
              d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1 &&
              d.lookupMaybe(PDFName.of('VEditorCompositeHash'), PDFString)?.decodeText() === compHash
            ) {
              matchesExisting = true;
              break;
            }
          }
        }
        if (!matchesExisting) {
          // Caller did not pre-render changed composite stamps; fall back cleanly to full/pre-rendered path
          return null;
        }
        continue;
      }
      const metrics = getPageBoxMetrics(pdfPage);
      await embedPreRenderedCompositeStampOnPage(
        stagingDoc,
        pdfPage,
        origIdx,
        preRendered.compHash,
        preRendered.cropRect,
        preRendered.pngBytes,
        metrics
      );
    }
  }

  // Sync VEditor interactive link annotations (resolving cross-page targets even onto clean pages)
  const externalPageLookup = (targetOrigIdx: number): PageLinkDestTarget | undefined => {
    const meta = allPages[targetOrigIdx];
    if (!meta) return undefined;
    const tempLeaf = PDFPageLeaf.fromMapWithContext(new Map(meta.rawDict.entries()), stagingDoc.context, false);
    if (!tempLeaf.has(PDFName.of('MediaBox')) && meta.inheritedMediaBox) {
      tempLeaf.set(PDFName.of('MediaBox'), cloneResolvedSubValuesIntoContext(reader, meta.inheritedMediaBox, stagingDoc.context, skipAnnotSubKeys));
    }
    if (!tempLeaf.has(PDFName.of('CropBox')) && meta.inheritedCropBox) {
      tempLeaf.set(PDFName.of('CropBox'), cloneResolvedSubValuesIntoContext(reader, meta.inheritedCropBox, stagingDoc.context, skipAnnotSubKeys));
    }
    if (!tempLeaf.has(PDFName.of('Rotate')) && meta.inheritedRotate) {
      tempLeaf.set(PDFName.of('Rotate'), meta.inheritedRotate.clone());
    }
    const mb = tempLeaf.MediaBox();
    const cb = tempLeaf.CropBox();
    const boxArr = cb ?? mb;
    const n = (idx: number) => {
      const item = boxArr.get(idx);
      const num = item instanceof PDFNumber ? item.asNumber() : reader.resolve(item, PDFNumber)?.asNumber();
      return Number.isFinite(num) ? (num as number) : 0;
    };
    const llx = n(0);
    const lly = n(1);
    const urx = n(2);
    const ury = n(3);
    const rotObj = tempLeaf.Rotate();
    const rot = (((rotObj?.asNumber() ?? 0) % 360) + 360) % 360;
    const w = Math.abs(urx - llx) || 612;
    const h = Math.abs(ury - lly) || 792;
    const metrics: PageBoxMetrics = {
      boxX: Math.min(llx, urx),
      boxY: Math.min(lly, ury),
      width: w,
      height: h,
      pageRot: rot,
      screenWidth: rot === 90 || rot === 270 ? h : w,
      screenHeight: rot === 90 || rot === 270 ? w : h,
    };
    return { ref: meta.ref, metrics };
  };

  if (dirtyPageIndices.length > 0) {
    syncVEditorLinkAnnotations(stagingDoc, allDirtyPages, dirtyPageIndices, annotations, externalPageLookup);
  }

  // Restore real `/Parent` and non-overridden page keys BEFORE fingerprinting & writing
  for (const restore of leafRestorers) {
    restore();
  }

  // Apply VEditor catalog state onto the REAL catalog dict (`xref.rootRef`)
  applyVEditorCatalogState(workingCatalogDict, doc, compositeStateByPage, false);

  // Materialize embedded fonts/images into `stagingDoc.context` before fingerprinting & writing
  await stagingDoc.flush();

  // Collect ONLY changed existing objects (`objNum < xref.size`) + new objects (`objNum >= xref.size`)
  const objectsToWrite: Array<[PDFRef, PDFObject]> = [];
  for (const [ref, object] of stagingDoc.context.enumerateIndirectObjects()) {
    const key = ref.toString();
    if (excludedNewRefs.has(key)) continue;

    const origFingerprint = preSyncFingerprints.get(key);
    if (origFingerprint !== undefined) {
      const nowFingerprint = serializeObjectFingerprint(object);
      if (nowFingerprint === origFingerprint) {
        continue; // Unchanged pre-existing object -> omit from delta
      }
      objectsToWrite.push([ref, object]);
    } else if (ref.objectNumber >= xref.size) {
      objectsToWrite.push([ref, object]);
    }
  }

  // Compute bytes of legacy uncompressed hex annotation payloads replaced or deleted
  // by this save so policy can trigger a one-time reclaiming full rewrite when warranted.
  let replacedLegacyHexBytes = 0;
  for (const tracked of trackedLegacyHexAnnots) {
    const annotsArr = tracked.leaf.Annots();
    let stillUnchanged = false;
    if (annotsArr instanceof PDFArray) {
      for (let i = 0; i < annotsArr.size(); i++) {
        const entry = annotsArr.get(i);
        if (tracked.annotRef) {
          if (entry === tracked.annotRef) {
            const curDict = stagingDoc.context.lookup(tracked.annotRef);
            if (curDict instanceof PDFDict) {
              const curData = stagingDoc.context.lookup(curDict.get(PDFName.of('VEditorData')));
              if (
                (curData instanceof PDFHexString || curData instanceof PDFString) &&
                serializeObjectFingerprint(curData) === tracked.origDataFingerprint
              ) {
                stillUnchanged = true;
              }
            }
            break;
          }
        } else if (entry === tracked.directDict) {
          const curData = stagingDoc.context.lookup(tracked.directDict.get(PDFName.of('VEditorData')));
          if (
            (curData instanceof PDFHexString || curData instanceof PDFString) &&
            serializeObjectFingerprint(curData) === tracked.origDataFingerprint
          ) {
            stillUnchanged = true;
          }
          break;
        }
      }
    }
    if (!stillUnchanged) {
      replacedLegacyHexBytes += tracked.legacyBytes;
    }
  }

  const increment = serializeIncrement(source.length, xref, stagingDoc, objectsToWrite);
  const policyDecision = shouldFallbackToFullRewrite({
    baseBytes: xref.baseBytes,
    currentTotalBytes: source.length,
    priorIncrementalBytes: xref.priorIncrementalBytes,
    incrementalRevisions: xref.incrementalRevisions,
    deltaBytes: increment.deltaBytes.byteLength,
    replacedLegacyHexBytes,
    maxIncrementalRevisions: options.maxIncrementalRevisions,
    maxIncrementalGrowthBytes: options.maxIncrementalGrowthBytes,
  });
  if (policyDecision.fallback) {
    return null;
  }
  return increment;
}

function serializeIncrement(
  baseOffset: number, xref: XRefIndex, stagingDoc: PDFDocument, objectsToWrite: Array<[PDFRef, PDFObject]>
) {
  // Sort strictly ascending by objectNumber as required by both PDFCrossRefSection and PDFCrossRefStream
  objectsToWrite.sort((a, b) => a[0].objectNumber - b[0].objectNumber);

  if (objectsToWrite.length === 0) {
    return {
      deltaBytes: new Uint8Array(0),
      newTotalBytes: baseOffset,
    };
  }
  let relSize = 1; // Leading '\n' separator after existing '%%EOF'

  if (!xref.isXRefStream) {
    const xrefSection = PDFCrossRefSection.createEmpty();
    for (const entry of objectsToWrite) {
      const [ref] = entry;
      xrefSection.addEntry(ref, baseOffset + relSize);
      relSize += ref.sizeInBytes() + 3 + entry[1].sizeInBytes() + 9;
    }

    const maxNewObj = objectsToWrite.length > 0 ? objectsToWrite[objectsToWrite.length - 1][0].objectNumber : -1;
    const nextSize = Math.max(xref.size, maxNewObj + 1);
    const trailerDictObj: Record<string, any> = {
      Size: PDFNumber.of(nextSize),
      Root: xref.rootRef,
      Prev: PDFNumber.of(xref.lastStartXRef),
    };
    if (xref.infoRef) trailerDictObj.Info = xref.infoRef;
    if (xref.idObj) trailerDictObj.ID = xref.idObj.clone(stagingDoc.context);

    const trailerDict = PDFTrailerDict.of(stagingDoc.context.obj(trailerDictObj));
    const xrefStartOffset = baseOffset + relSize;
    relSize += xrefSection.sizeInBytes() + 1;
    relSize += trailerDict.sizeInBytes() + 2;
    const trailer = PDFTrailer.forLastCrossRefSectionOffset(xrefStartOffset);
    relSize += trailer.sizeInBytes();

    const delta = new Uint8Array(relSize);
    let outOff = 0;
    delta[outOff++] = CharCodes.Newline;

    for (const [ref, object] of objectsToWrite) {
      outOff += copyIndirectObjectInto(delta, outOff, ref, object);
    }
    outOff += xrefSection.copyBytesInto(delta, outOff);
    delta[outOff++] = CharCodes.Newline;
    outOff += trailerDict.copyBytesInto(delta, outOff);
    delta[outOff++] = CharCodes.Newline;
    delta[outOff++] = CharCodes.Newline;
    trailer.copyBytesInto(delta, outOff);

    return {
      deltaBytes: delta,
      newTotalBytes: baseOffset + delta.byteLength,
    };
  }

  // PDF 1.5+ Cross-Reference Stream incremental update
  let xrefStreamObjNum = Math.max(xref.size, stagingDoc.context.largestObjectNumber + 1);
  if (objectsToWrite.length > 0) {
    xrefStreamObjNum = Math.max(xrefStreamObjNum, objectsToWrite[objectsToWrite.length - 1][0].objectNumber + 1);
  }
  const xrefStreamRef = PDFRef.of(xrefStreamObjNum, 0);
  const nextSize = xrefStreamObjNum + 1;

  const xrefDictEntries: Record<string, any> = {
    Type: PDFName.of('XRef'),
    Size: PDFNumber.of(nextSize),
    Root: xref.rootRef,
    Prev: PDFNumber.of(xref.lastStartXRef),
  };
  if (xref.infoRef) xrefDictEntries.Info = xref.infoRef;
  if (xref.idObj) xrefDictEntries.ID = xref.idObj.clone(stagingDoc.context);

  const xrefStreamDict = stagingDoc.context.obj(xrefDictEntries);
  const xrefStream = PDFCrossRefStream.create(xrefStreamDict, true);

  for (const entry of objectsToWrite) {
    const [ref, object] = entry;
    xrefStream.addUncompressedEntry(ref, baseOffset + relSize);
    relSize += ref.sizeInBytes() + 3 + object.sizeInBytes() + 9;
  }

  const xrefStreamOffset = baseOffset + relSize;
  xrefStream.addUncompressedEntry(xrefStreamRef, xrefStreamOffset);
  relSize += xrefStreamRef.sizeInBytes() + 3 + xrefStream.sizeInBytes() + 9;

  const trailer = PDFTrailer.forLastCrossRefSectionOffset(xrefStreamOffset);
  relSize += trailer.sizeInBytes();

  const delta = new Uint8Array(relSize);
  let outOff = 0;
  delta[outOff++] = CharCodes.Newline;

  for (const [ref, object] of objectsToWrite) {
    outOff += copyIndirectObjectInto(delta, outOff, ref, object);
  }
  outOff += copyIndirectObjectInto(delta, outOff, xrefStreamRef, xrefStream);
  trailer.copyBytesInto(delta, outOff);

  return {
    deltaBytes: delta,
    newTotalBytes: baseOffset + delta.byteLength,
  };
}

function copyIndirectObjectInto(buffer: Uint8Array, startOffset: number, ref: PDFRef, object: PDFObject): number {
  let offset = startOffset;
  const objNumStr = String(ref.objectNumber);
  for (let i = 0; i < objNumStr.length; i++) buffer[offset++] = objNumStr.charCodeAt(i);
  buffer[offset++] = CharCodes.Space;
  const genStr = String(ref.generationNumber);
  for (let i = 0; i < genStr.length; i++) buffer[offset++] = genStr.charCodeAt(i);
  buffer[offset++] = CharCodes.Space;
  buffer[offset++] = CharCodes.o;
  buffer[offset++] = CharCodes.b;
  buffer[offset++] = CharCodes.j;
  buffer[offset++] = CharCodes.Newline;
  offset += object.copyBytesInto(buffer, offset);
  buffer[offset++] = CharCodes.Newline;
  buffer[offset++] = CharCodes.e;
  buffer[offset++] = CharCodes.n;
  buffer[offset++] = CharCodes.d;
  buffer[offset++] = CharCodes.o;
  buffer[offset++] = CharCodes.b;
  buffer[offset++] = CharCodes.j;
  buffer[offset++] = CharCodes.Newline;
  buffer[offset++] = CharCodes.Newline;
  return offset - startOffset;
}
