import { decodePdfText, encodePdfText } from './pdf-hex';
import {
  AnnotationModelLimitError,
  annotationsEqual,
  areStoredModelsIdentical,
  assertAnnotationsWithinModelLimits,
  contentHash128,
  decodeStoredAnnotationModel,
  encodeStoredAnnotationModel,
  type DecodedStoredModel,
} from './native-annotation-model';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber,
  PDFObject, PDFPage, PDFRawStream, PDFRef, PDFStream, PDFString, StandardFonts,
} from 'pdf-lib';
import type { PDFFont } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { Annotation, BoundingBox, HighlighterAnnotation, Point, ShapeAnnotation, StampAnnotation, StickyNoteAnnotation, TextAnnotation } from './types';
import { STAMP_PRESETS } from '../annotations/tools/stamp';
import { computeArrowHeadGeometry } from '../utils/geometry';

type QuadHighlight = HighlighterAnnotation & { quadPoints: Point[][] };
type NativeAnnotation = TextAnnotation | ShapeAnnotation | QuadHighlight | StampAnnotation | StickyNoteAnnotation;
type Entry = {
  pageIndex: number;
  logicalPageIndex: number;
  indices: number[];
  raw: PDFObject;
  dict: PDFDict;
  annotation: NativeAnnotation;
  storage?: DecodedStoredModel;
};
type Color = { rgb: number[]; alpha: number };

export interface SyncNativeAnnotationsOptions {
  /**
   * Maps each `pdfDoc` page slot (`0..pages.length-1`) to its logical document
   * page index when syncing a sparse staging document (e.g. incremental save).
   * Stored `/VEditorData` models preserve the logical `pageIndex` untouched.
   */
  pageIndexMap?: readonly number[];
}
const name = PDFName.of;
const subtypes = new Set(['FreeText', 'Square', 'Circle', 'Line', 'Highlight', 'Polygon', 'PolyLine', 'Stamp']);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const point = (v: unknown): v is Point => record(v) && finite(v.x) && finite(v.y);
const positive = (v: unknown): v is number => finite(v) && v > 0;
const unit = (v: unknown): v is number => finite(v) && v >= 0 && v <= 1;

function get(dict: PDFDict, key: string): PDFObject | undefined {
  return dict.context.lookup(dict.get(name(key)));
}

function number(dict: PDFDict, key: string, fallback: number): number {
  const value = get(dict, key);
  if (value === undefined) return fallback;
  if (!(value instanceof PDFNumber) || !finite(value.asNumber())) throw new Error(`Invalid /${key}`);
  return value.asNumber();
}

function text(value: PDFObject | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof PDFString || value instanceof PDFHexString)) throw new Error('Invalid PDF string');
  return decodePdfText(value);
}

function pdfName(value: PDFObject | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof PDFName)) throw new Error('Invalid PDF name');
  return value.decodeText();
}

function numbers(value: PDFObject | undefined, length?: number): number[] {
  if (!(value instanceof PDFArray) || value.size() > 100000 || (length !== undefined && value.size() !== length)) {
    throw new Error('Invalid numeric array');
  }
  return value.asArray().map((_, index) => {
    const resolved = value.lookup(index);
    if (!(resolved instanceof PDFNumber) || !finite(resolved.asNumber())) throw new Error('Invalid coordinate');
    return resolved.asNumber();
  });
}

function rgbColor(values: number[]): string {
  if (!values.every(unit)) throw new Error('Invalid color');
  let rgb = values;
  if (values.length === 1) rgb = [values[0], values[0], values[0]];
  else if (values.length === 4) rgb = values.slice(0, 3).map(c => 1 - Math.min(1, c + values[3]));
  else if (values.length !== 3) throw new Error('Unsupported color space');
  return `#${rgb.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
}

function nativeColor(dict: PDFDict, key: string, fallback: string): string {
  const value = get(dict, key);
  if (value === undefined) return fallback;
  const values = numbers(value);
  return values.length ? rgbColor(values) : 'transparent';
}

function color(value: unknown): Color {
  if (typeof value !== 'string') throw new Error('Invalid annotation color');
  if (value === 'transparent') return { rgb: [0, 0, 0], alpha: 0 };
  const hex = value.match(/^#([\da-f]{3}|[\da-f]{6})$/i);
  if (hex) {
    const s = hex[1].length === 3 ? [...hex[1]].map(c => c + c).join('') : hex[1];
    return { rgb: [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16) / 255), alpha: 1 };
  }
  const match = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (match) {
    const rgb = match.slice(1, 4).map(c => Number(c) / 255);
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (rgb.every(unit) && unit(alpha)) return { rgb, alpha };
  }
  throw new Error(`Unsupported annotation color: ${value}`);
}

function validColor(value: unknown): boolean {
  try { color(value); return true; } catch { return false; }
}

function validModel(value: unknown): value is NativeAnnotation {
  if (record(value)) {
    const common = ['id', 'pageIndex', 'layerId', 'type', 'box', 'createdAt', 'updatedAt', 'opacity', 'blendMode', 'locked', 'rotation'];
    const specific = value.type === 'text'
      ? ['text', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'color', 'backgroundColor', 'borderColor', 'textAlign', 'padding']
      : value.type === 'sticky-note'
        ? ['text', 'author', 'color', 'textColor', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'listStyle', 'textAlign', 'collapsed', 'iconWidth', 'iconHeight', 'anchorX', 'anchorY', 'expandedBox', 'strokes', 'items']
        : value.type === 'highlighter'
          ? ['points', 'quadPoints', 'color', 'strokeWidth', 'straightLine', 'tipShape']
          : value.type === 'stamp'
            ? ['stampType', 'presetKey', 'imageUrl', 'svgData', 'color']
            : ['strokeColor', 'fillColor', 'fillOpacity', 'strokeWidth', 'outline', 'strokeStyle', 'cornerRadius', 'points', 'arrowStart', 'arrowEnd'];
    if (Object.keys(value).some(k => !common.includes(k) && !specific.includes(k))) return false;
  }
  if (!record(value) || typeof value.id !== 'string' || !value.id || value.id.length > 4096 ||
    !Number.isInteger(value.pageIndex) || (value.pageIndex as number) < 0 || typeof value.layerId !== 'string' ||
    !finite(value.createdAt) || !finite(value.updatedAt) || !unit(value.opacity) || !record(value.box)) return false;
  const b = value.box;
  if (!finite(b.x) || !finite(b.y) || !finite(b.width) || b.width < 0 || !finite(b.height) || b.height < 0 ||
    (b.rotation !== undefined && !finite(b.rotation)) || (value.rotation !== undefined && !finite(value.rotation)) ||
    (value.locked !== undefined && typeof value.locked !== 'boolean') ||
    (value.blendMode !== undefined && !['multiply', 'source-over'].includes(value.blendMode as string))) return false;
  if (value.type === 'text') {
    return positive(b.width) && positive(b.height) && typeof value.text === 'string' && value.text.length <= 1000000 &&
      typeof value.fontFamily === 'string' && positive(value.fontSize) && validColor(value.color) &&
      ['left', 'center', 'right'].includes(value.textAlign as string) &&
      (value.fontWeight === undefined || typeof value.fontWeight === 'string' || finite(value.fontWeight)) &&
      (value.fontStyle === undefined || ['normal', 'italic'].includes(value.fontStyle as string)) &&
      (value.padding === undefined || (finite(value.padding) && value.padding >= 0)) &&
      (value.backgroundColor === undefined || validColor(value.backgroundColor)) &&
      (value.borderColor === undefined || validColor(value.borderColor));
  }
  if (value.type === 'sticky-note') {
    return positive(b.width) && positive(b.height) && typeof value.text === 'string' && value.text.length <= 1000000 &&
      typeof value.author === 'string' && value.author.length <= 1000 &&
      typeof value.fontFamily === 'string' && positive(value.fontSize) &&
      validColor(value.color) && validColor(value.textColor) &&
      ['left', 'center', 'right'].includes(value.textAlign as string) &&
      typeof value.collapsed === 'boolean' &&
      Array.isArray(value.strokes) &&
      value.strokes.every(s => record(s) && typeof s.id === 'string' && validColor(s.color) &&
        positive(s.strokeWidth) && (s.opacity === undefined || unit(s.opacity)) && Array.isArray(s.points) && s.points.every(point)) &&
      (value.items === undefined || Array.isArray(value.items));
  }
  if (value.type === 'highlighter') {
    return positive(b.width) && positive(b.height) && validColor(value.color) && positive(value.strokeWidth) &&
      ['multiply', 'source-over'].includes(value.blendMode as string) && Array.isArray(value.points) && value.points.length === 0 &&
      Array.isArray(value.quadPoints) && value.quadPoints.length > 0 && value.quadPoints.length <= 12500 &&
      value.quadPoints.every(q => Array.isArray(q) && q.length === 4 && q.every(p => point(p) && unit(p.x) && unit(p.y)) && quadArea(q) > 1e-12) &&
      (value.straightLine === undefined || typeof value.straightLine === 'boolean') &&
      (value.tipShape === undefined || ['chisel', 'round', 'rectangle'].includes(value.tipShape as string));
  }
  if (value.type === 'stamp') {
    return positive(b.width) && positive(b.height) &&
      ['preset', 'custom'].includes(value.stampType as string) &&
      (value.stampType === 'preset'
        ? typeof value.presetKey === 'string' && STAMP_PRESETS.some(p => p.key === value.presetKey) &&
          (value.color === undefined || validColor(value.color))
        : typeof value.imageUrl === 'string' && value.imageUrl.length <= 8000000);
  }
  if (!['rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape'].includes(value.type as string) || !validColor(value.strokeColor) ||
    !finite(value.strokeWidth) || value.strokeWidth < 0 || !['solid', 'dashed', 'dotted'].includes(value.strokeStyle as string) ||
    (value.fillColor !== undefined && !validColor(value.fillColor)) ||
    (value.fillOpacity !== undefined && !unit(value.fillOpacity)) ||
    (value.outline !== undefined && typeof value.outline !== 'boolean') ||
    (value.arrowStart !== undefined && typeof value.arrowStart !== 'boolean') ||
    (value.arrowEnd !== undefined && typeof value.arrowEnd !== 'boolean') ||
    (value.cornerRadius !== undefined && (!finite(value.cornerRadius) || value.cornerRadius < 0))) return false;
  if (value.type === 'line' || value.type === 'arrow') {
    return Array.isArray(value.points) && value.points.length === 2 && value.points.every(point) &&
      Math.hypot(value.points[1].x - value.points[0].x, value.points[1].y - value.points[0].y) > 0;
  }
  return positive(b.width) && positive(b.height) && (value.points === undefined || (Array.isArray(value.points) && value.points.every(point)));
}

function frame(page: PDFPage) {
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  const x = Math.max(crop.x, media.x), y = Math.max(crop.y, media.y);
  const w = Math.min(crop.x + crop.width, media.x + media.width) - x;
  const h = Math.min(crop.y + crop.height, media.y + media.height) - y;
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  if (![x, y, w, h].every(finite) || w <= 0 || h <= 0 || ![0, 90, 180, 270].includes(rotation) || number(page.node, 'UserUnit', 1) !== 1) {
    throw new Error('Unsupported PDF page geometry');
  }
  return {
    rotation,
    toScreen(p: Point): Point {
      const u = p.x - x, v = p.y - y;
      if (rotation === 90) return { x: v, y: u };
      if (rotation === 180) return { x: w - u, y: v };
      if (rotation === 270) return { x: h - v, y: w - u };
      return { x: u, y: h - v };
    },
    toPdf(p: Point): Point {
      if (rotation === 90) return { x: x + p.y, y: y + p.x };
      if (rotation === 180) return { x: x + w - p.x, y: y + p.y };
      if (rotation === 270) return { x: x + w - p.y, y: y + h - p.x };
      return { x: x + p.x, y: y + h - p.y };
    },
  };
}

function bounds(points: Point[]): BoundingBox {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const p of points) { x = Math.min(x, p.x); y = Math.min(y, p.y); right = Math.max(right, p.x); bottom = Math.max(bottom, p.y); }
  return { x, y, width: right - x, height: bottom - y };
}

function corners(b: BoundingBox): Point[] {
  return [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y },
    { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height }];
}

function polygon(quad: Point[]): Point[] {
  const cx = quad.reduce((sum, p) => sum + p.x, 0) / 4;
  const cy = quad.reduce((sum, p) => sum + p.y, 0) / 4;
  return [...quad].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
}

function quadArea(quad: Point[]): number {
  const p = polygon(quad);
  const crosses = p.map((a, i) => {
    const b = p[(i + 1) % 4], c = p[(i + 2) % 4];
    return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
  });
  if (!crosses.every(c => c > 0)) return 0;
  return Math.abs(p.reduce((sum, a, i) => sum + a.x * p[(i + 1) % 4].y - a.y * p[(i + 1) % 4].x, 0)) / 2;
}

function border(dict: PDFDict) {
  const bs = get(dict, 'BS');
  if (bs !== undefined && !(bs instanceof PDFDict)) throw new Error('Invalid /BS');
  let width = bs instanceof PDFDict ? number(bs, 'W', 1) : 1;
  let dash: number[] = [];
  const style = bs instanceof PDFDict ? pdfName(get(bs, 'S')) ?? 'S' : 'S';
  if (!['S', 'D'].includes(style)) throw new Error('Unsupported border style');
  if (bs instanceof PDFDict && get(bs, 'D') !== undefined) dash = numbers(get(bs, 'D'));
  const legacy = get(dict, 'Border');
  if (legacy !== undefined) {
    if (!(legacy instanceof PDFArray) || legacy.size() < 3 || legacy.size() > 4) throw new Error('Invalid /Border');
    const base = numbers(dict.context.obj(legacy.asArray().slice(0, 3)), 3);
    if (base[0] !== 0 || base[1] !== 0) throw new Error('Unsupported rounded native border');
    if (!bs) width = base[2];
    if (!bs && legacy.size() === 4) dash = numbers(legacy.lookup(3));
  }
  if (width < 0 || dash.some(v => v < 0) || (dash.length && !dash.some(v => v > 0))) throw new Error('Invalid border width or dash');
  if (style === 'D' && !dash.length) dash = [3];
  return { width, dash, style: (dash.length ? (dash[0] <= 3 ? 'dotted' : 'dashed') : 'solid') as ShapeAnnotation['strokeStyle'] };
}

function fontInfo(dict: PDFDict, page: PDFPage, alias: string) {
  const ap = get(dict, 'AP');
  const normal = ap instanceof PDFDict ? get(ap, 'N') : undefined;
  const resources = normal instanceof PDFStream ? get(normal.dict, 'Resources') : undefined;
  const candidates = [get(dict, 'DR'), resources, page.node.Resources()];
  const acro = get(page.doc.catalog, 'AcroForm');
  if (acro instanceof PDFDict) candidates.push(get(acro, 'DR') as PDFDict | undefined);
  let base = alias;
  for (const resource of candidates) {
    if (!(resource instanceof PDFDict)) continue;
    const fonts = get(resource, 'Font');
    const font = fonts instanceof PDFDict ? get(fonts, alias) : undefined;
    if (font instanceof PDFDict) { base = pdfName(get(font, 'BaseFont')) ?? alias; break; }
  }
  const family = /cour|mono/i.test(base) ? 'Courier New' : /times|tiro|tibo|tiit|tibi|serif/i.test(base) && !/sans/i.test(base) ? 'Times New Roman' : 'Arial';
  return { fontFamily: family, fontWeight: /bold|tibo|tibi|hebo|hebi|cobo|cobi/i.test(base) ? 'bold' : 'normal',
    fontStyle: (/italic|oblique|tiit|tibi|heob|hebi|coob|cobi/i.test(base) ? 'italic' : 'normal') as 'italic' | 'normal' };
}

function appearanceText(dict: PDFDict, page: PDFPage) {
  const da = text(get(dict, 'DA')) ?? '';
  const num = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)';
  const fonts = [...da.matchAll(new RegExp(`/([^\\s/]+)\\s+(${num})\\s+Tf\\b`, 'g'))];
  const font = fonts.at(-1);
  const fontSize = font ? Number(font[2]) : 12;
  if (!positive(fontSize)) throw new Error('Unsupported auto-sized FreeText');
  let c = '#000000';
  const tokens = da.trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const count = tokens[i] === 'rg' ? 3 : tokens[i] === 'g' ? 1 : tokens[i] === 'k' ? 4 : 0;
    if (count) {
      const values = tokens.slice(i - count, i).map(Number);
      if (values.length !== count) throw new Error('Invalid /DA');
      c = rgbColor(values);
    }
  }
  return { ...fontInfo(dict, page, font?.[1] ?? 'Helv'), fontSize, color: c };
}

function subtypeFor(ann: NativeAnnotation): string {
  if (ann.type === 'text' || ann.type === 'sticky-note') return 'FreeText';
  if (ann.type === 'rectangle') return 'Square';
  if (ann.type === 'ellipse') return 'Circle';
  if (ann.type === 'highlighter') return 'Highlight';
  if (ann.type === 'stamp') return 'Stamp';
  if (ann.type === 'line' || ann.type === 'arrow') return 'Line';
  if (ann.type === 'polygon') return 'Polygon';
  return 'PolyLine';
}

function parse(dict: PDFDict, page: PDFPage, pageIndex: number, id: string): { annotation: NativeAnnotation; storage?: DecodedStoredModel } {
  const subtype = pdfName(get(dict, 'Subtype'));
  if (!subtype || !subtypes.has(subtype)) throw new Error('Unsupported subtype');
  const flags = number(dict, 'F', 0);
  if (!Number.isInteger(flags) || flags < 0 || (flags & (1 | 2 | 32 | 8 | 16 | 256))) throw new Error('Unsupported visibility or transform flags');
  const rect = numbers(get(dict, 'Rect'), 4);
  if (rect[2] <= rect[0] || rect[3] <= rect[1]) throw new Error('Invalid /Rect');
  const f = frame(page);
  const contents = text(get(dict, 'Contents')) ?? '';
  const opacity = number(dict, 'CA', 1);
  if (!unit(opacity)) throw new Error('Invalid opacity');
  border(dict);
  nativeColor(dict, 'C', '#000000');
  nativeColor(dict, 'IC', 'transparent');
  if (subtype === 'Line') {
    const l = numbers(get(dict, 'L'), 4);
    if (l[0] === l[2] && l[1] === l[3]) throw new Error('Degenerate line');
    lineEndings(dict);
  }
  if (subtype === 'Polygon' || subtype === 'PolyLine') {
    const vertices = numbers(get(dict, 'Vertices'));
    if (subtype === 'PolyLine' && vertices.length < 4) throw new Error('Invalid /Vertices');
    if (vertices.length < 6 || vertices.length % 2) throw new Error('Invalid /Vertices');
  }
  if (subtype === 'Stamp' && get(dict, 'VEditorData') === undefined && (get(dict, 'AP') !== undefined || get(dict, 'Name') === undefined)) {
    throw new Error('Unsupported native stamp');
  }
  if (subtype === 'Highlight') {
    const quads = numbers(get(dict, 'QuadPoints'));
    if (!quads.length || quads.length % 8) throw new Error('Invalid /QuadPoints');
    for (let i = 0; i < quads.length; i += 8) {
      const quad = [0, 2, 4, 6].map(j => ({ x: quads[i + j], y: quads[i + j + 1] }));
      if (quadArea(quad) <= 0 || quad.some(p => p.x < rect[0] - 1e-6 || p.x > rect[2] + 1e-6 || p.y < rect[1] - 1e-6 || p.y > rect[3] + 1e-6)) throw new Error('Invalid highlight geometry');
    }
  }
  const stored = get(dict, 'VEditorData');
  if (stored !== undefined) {
    if (number(dict, 'VEditorNative', 0) < 1) throw new Error('Unmarked internal data');
    const storage = decodeStoredAnnotationModel(dict);
    const data = storage.data;
    if (!validModel(data) || subtypeFor(data) !== subtype || data.id !== id || (data.type === 'text' && data.text !== contents)) {
      throw new Error('Invalid internal annotation model');
    }
    return { annotation: { ...data, pageIndex }, storage };
  }
  const be = get(dict, 'BE');
  if (be !== undefined && (!(be instanceof PDFDict) || number(be, 'I', 0) !== 0 || ![undefined, 'S'].includes(pdfName(get(be, 'S'))))) throw new Error('Unsupported border effect');
  for (const key of ['RC', 'CL', 'Path']) if (get(dict, key) !== undefined) throw new Error(`Unsupported /${key}`);
  if (number(dict, 'LL', 0) !== 0 || number(dict, 'LLE', 0) !== 0 || number(dict, 'LLO', 0) !== 0 || get(dict, 'Cap')?.toString() === 'true') throw new Error('Unsupported line caption or leader');
  const rd = get(dict, 'RD') === undefined ? [0, 0, 0, 0] : numbers(get(dict, 'RD'), 4);
  if (rd.some(v => v < 0) || rd[0] + rd[2] >= rect[2] - rect[0] || rd[1] + rd[3] >= rect[3] - rect[1]) throw new Error('Invalid /RD');
  const pdfBox = { x: rect[0] + rd[0], y: rect[1] + rd[1], width: rect[2] - rect[0] - rd[0] - rd[2], height: rect[3] - rect[1] - rd[1] - rd[3] };
  let box = bounds(corners(pdfBox).map(f.toScreen));
  const base = { id, pageIndex, layerId: 'default', box, opacity, createdAt: 0, updatedAt: 0, locked: !!(flags & (64 | 128 | 512)) };
  const stroke = border(dict);
  if (subtype === 'FreeText') {
    const q = number(dict, 'Q', 0);
    const rotate = number(dict, 'Rotate', 0);
    if (![0, 1, 2].includes(q) || rotate % 90 !== 0) throw new Error('Unsupported FreeText alignment or rotation');
    const center = f.toScreen({ x: pdfBox.x + pdfBox.width / 2, y: pdfBox.y + pdfBox.height / 2 });
    const odd = Math.abs(rotate % 180) === 90;
    const width = odd ? pdfBox.height : pdfBox.width, height = odd ? pdfBox.width : pdfBox.height;
    box = { x: center.x - width / 2, y: center.y - height / 2, width, height };
    const typography = appearanceText(dict, page);
    return {
      annotation: { ...base, box, type: 'text', text: contents, ...typography,
        rotation: (f.rotation - rotate) * Math.PI / 180, textAlign: (['left', 'center', 'right'] as const)[q],
        backgroundColor: nativeColor(dict, 'C', 'transparent'),
        ...(stroke.width > 0 ? { borderColor: typography.color } : {}), padding: 0 }
    };
  }
  const c = nativeColor(dict, 'C', subtype === 'Highlight' ? '#ffff00' : '#000000');
  if (subtype === 'Highlight') {
    const coords = numbers(get(dict, 'QuadPoints'));
    if (!coords.length || coords.length % 8) throw new Error('Invalid /QuadPoints');
    const quadPoints: Point[][] = [];
    for (let i = 0; i < coords.length; i += 8) {
      const quad: Point[] = [];
      for (let j = 0; j < 8; j += 2) {
        const p = f.toScreen({ x: coords[i + j], y: coords[i + j + 1] });
        quad.push({ x: (p.x - box.x) / box.width, y: (p.y - box.y) / box.height });
      }
      quadPoints.push(quad);
    }
    const result: QuadHighlight = { ...base, type: 'highlighter', points: [], quadPoints, color: c, strokeWidth: 1, blendMode: 'multiply' };
    if (!validModel(result)) throw new Error('Invalid highlight geometry');
    return { annotation: result };
  }
  const rawCa = get(dict, 'ca') !== undefined ? number(dict, 'ca', opacity) : undefined;
  const parsedFillOpacity = rawCa !== undefined && opacity > 0 ? Math.max(0, Math.min(1, rawCa / opacity)) : undefined;
  const shape = { ...base, strokeColor: c, fillColor: nativeColor(dict, 'IC', 'transparent'),
    ...(parsedFillOpacity !== undefined && parsedFillOpacity < 1 ? { fillOpacity: parsedFillOpacity } : {}),
    strokeWidth: stroke.width, strokeStyle: stroke.style, outline: stroke.width > 0 && c !== 'transparent', cornerRadius: 0 };
  if (subtype === 'Line') {
    const l = numbers(get(dict, 'L'), 4);
    const points = [f.toScreen({ x: l[0], y: l[1] }), f.toScreen({ x: l[2], y: l[3] })];
    const endings = lineEndings(dict);
    const arrowStart = endings[0] !== 'None', arrowEnd = endings[1] !== 'None';
    const result: ShapeAnnotation = { ...shape, type: arrowStart || arrowEnd ? 'arrow' : 'line', points, arrowStart, arrowEnd };
    if (!validModel(result)) throw new Error('Invalid line');
    return { annotation: result };
  }
  if (subtype === 'Polygon' || subtype === 'PolyLine') {
    const vertices = numbers(get(dict, 'Vertices'));
    const points: Point[] = [];
    for (let i = 0; i < vertices.length; i += 2) points.push(f.toScreen({ x: vertices[i], y: vertices[i + 1] }));
    const result: ShapeAnnotation = { ...shape, type: subtype === 'Polygon' ? 'polygon' : 'freeform-shape', points };
    if (!validModel(result)) throw new Error('Invalid polygon vertices');
    return { annotation: result };
  }
  if (subtype === 'Stamp') {
    const result: StampAnnotation = { ...base, type: 'stamp', stampType: 'preset', presetKey: 'APPROVED', color: c };
    if (!validModel(result)) throw new Error('Invalid stamp');
    return { annotation: result };
  }
  return { annotation: { ...shape, type: subtype === 'Square' ? 'rectangle' : 'ellipse' } };
}

function lineEndings(dict: PDFDict): string[] {
  const le = get(dict, 'LE');
  if (le === undefined) return ['None', 'None'];
  if (!(le instanceof PDFArray) || le.size() !== 2) throw new Error('Invalid /LE');
  const endings = le.asArray().map(v => pdfName(dict.context.lookup(v)) ?? 'None');
  if (!endings.every(v => ['None', 'OpenArrow', 'ClosedArrow'].includes(v))) throw new Error('Unsupported line ending');
  return endings;
}

function directId(dict: PDFDict): string {
  let hash = 2166136261;
  for (const ch of dict.toString()) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16);
}

function entries(pdfDoc: PDFDocument, pageIndexMap?: readonly number[]): Entry[] {
  const result: Entry[] = [];
  const ids = new Map<string, Entry>();
  pdfDoc.getPages().forEach((page, pageIndex) => {
    const logicalPageIndex = pageIndexMap ? pageIndexMap[pageIndex] : pageIndex;
    let annots: PDFObject | undefined;
    try { annots = get(page.node, 'Annots'); } catch { return; }
    if (!(annots instanceof PDFArray)) return;
    for (let index = 0; index < annots.size(); index++) {
      try {
        const raw = annots.get(index);
        const dict = pdfDoc.context.lookup(raw);
        if (!(dict instanceof PDFDict)) continue;
        if (!subtypes.has(pdfName(get(dict, 'Subtype')) ?? '')) continue;
        if (number(dict, 'VEditorComposite', 0) === 1) continue;
        const fallback = `native-${logicalPageIndex}-${raw instanceof PDFRef ? `${raw.objectNumber}-${raw.generationNumber}` : directId(dict)}`;
        const nm = text(get(dict, 'NM'));
        let id = nm || fallback;
        const existing = ids.get(id);
        if (existing) {
          // Older saves appended another copy when a large note failed to
          // decode. Only coalesce identical, editor-owned models on this page.
          if (existing.pageIndex === pageIndex && number(dict, 'VEditorNative', 0) === 1 &&
              areStoredModelsIdentical(existing.dict, dict, existing.storage) &&
              ['Subtype', 'Rect', 'F', 'Contents'].every(key =>
                get(dict, key)?.toString() === get(existing.dict, key)?.toString())) {
            existing.indices.push(index);
            continue;
          }
          id = `${id}:${fallback}:${index}`;
        }
        const { annotation, storage } = parse(dict, page, logicalPageIndex, id);
        if (!validModel(annotation)) continue;
        const entry: Entry = { pageIndex, logicalPageIndex, indices: [index], raw, dict, annotation, storage };
        ids.set(id, entry);
        result.push(entry);
      } catch { continue; }
    }
  });
  return result;
}

export function importNativeAnnotations(pdfDoc: PDFDocument): Array<{ pageIndex: number; annotation: Annotation }> {
  return entries(pdfDoc).map(({ pageIndex, annotation }) => ({ pageIndex, annotation }));
}

export function stripImportedNativeAnnotations(pdfDoc: PDFDocument, knownIds?: ReadonlySet<string>): boolean {
  const imported = entries(pdfDoc).filter(e => !knownIds || knownIds.has(e.annotation.id));
  return stripEntries(pdfDoc, imported);
}

export function importAndStripNativeAnnotations(pdfDoc: PDFDocument) {
  const imported = entries(pdfDoc);
  return {
    importedNative: imported.map(({ pageIndex, annotation }) => ({ pageIndex, annotation })),
    nativeStripped: stripEntries(pdfDoc, imported)
  };
}

function stripEntries(pdfDoc: PDFDocument, imported: Entry[]): boolean {
  let anyChanged = imported.length > 0;
  const byPage = new Map<number, Set<number>>();
  for (const entry of imported) {
    const indices = byPage.get(entry.pageIndex) ?? new Set<number>();
    for (const index of entry.indices) indices.add(index);
    byPage.set(entry.pageIndex, indices);
  }
  pdfDoc.getPages().forEach((page, pageIndex) => {
    const removed = byPage.get(pageIndex) ?? new Set<number>();
    let annots: PDFObject | undefined;
    try { annots = get(page.node, 'Annots'); } catch { return; }
    if (!(annots instanceof PDFArray)) return;
    for (let index = 0; index < annots.size(); index++) {
      try {
        const dict = pdfDoc.context.lookup(annots.get(index));
        if (dict instanceof PDFDict && number(dict, 'VEditorComposite', 0) === 1) {
          removed.add(index);
          anyChanged = true;
        }
      } catch { continue; }
    }
    if (!removed.size) return;
    page.node.set(name('Annots'), pdfDoc.context.obj(annots.asArray().filter((_, index) => !removed.has(index))));
  });
  return anyChanged;
}

function standardFont(ann: TextAnnotation): StandardFonts {
  const bold = /bold/i.test(String(ann.fontWeight)) || Number(ann.fontWeight) >= 600;
  const italic = ann.fontStyle === 'italic';
  if (/cour|mono/i.test(ann.fontFamily)) return bold ? italic ? StandardFonts.CourierBoldOblique : StandardFonts.CourierBold : italic ? StandardFonts.CourierOblique : StandardFonts.Courier;
  if (/times|serif/i.test(ann.fontFamily) && !/sans/i.test(ann.fontFamily)) return bold ? italic ? StandardFonts.TimesRomanBoldItalic : StandardFonts.TimesRomanBold : italic ? StandardFonts.TimesRomanItalic : StandardFonts.TimesRoman;
  return bold ? italic ? StandardFonts.HelveticaBoldOblique : StandardFonts.HelveticaBold : italic ? StandardFonts.HelveticaOblique : StandardFonts.Helvetica;
}

function n(value: number): string {
  if (!finite(value) || Math.abs(value) > 1e8) throw new Error('Unsupported appearance coordinate magnitude');
  return String(Number(value.toFixed(6)));
}

function list(values: number[]): string { return values.map(n).join(' '); }

function encodeMixedLine(
  line: string,
  primaryFont: PDFFont,
  fallbackFont: PDFFont | undefined,
  fontSize: number
): { ops: string[]; width: number; usesFallback: boolean } {
  try {
    const encoded = primaryFont.encodeText(line);
    const width = primaryFont.widthOfTextAtSize(line, fontSize);
    return { ops: [`/F0 ${n(fontSize)} Tf`, `${encoded.toString()} Tj`], width, usesFallback: false };
  } catch {
    if (!fallbackFont) throw new Error('Cannot encode line without fallback font');
  }

  const primarySet = new Set(primaryFont.getCharacterSet());
  const segments: Array<{ useFallback: boolean; text: string }> = [];
  for (const ch of line) {
    const cp = ch.codePointAt(0)!;
    let useFallback = false;
    if (!primarySet.has(cp)) {
      try {
        fallbackFont.encodeText(ch);
        useFallback = true;
      } catch {
        continue;
      }
    }
    const last = segments[segments.length - 1];
    if (last && last.useFallback === useFallback) {
      last.text += ch;
    } else {
      segments.push({ useFallback, text: ch });
    }
  }

  if (segments.length === 0) {
    return { ops: [], width: 0, usesFallback: false };
  }

  const ops: string[] = [];
  let totalWidth = 0;
  let usesFallback = false;
  for (const seg of segments) {
    const activeFont = seg.useFallback ? fallbackFont : primaryFont;
    const tag = seg.useFallback ? '/F1' : '/F0';
    if (seg.useFallback) usesFallback = true;
    const encoded = activeFont.encodeText(seg.text);
    totalWidth += activeFont.widthOfTextAtSize(seg.text, fontSize);
    ops.push(`${tag} ${n(fontSize)} Tf`, `${encoded.toString()} Tj`);
  }
  return { ops, width: totalWidth, usesFallback };
}

function formatStickyNoteLines(rawText: string, listStyle: 'none' | 'bullet' | 'number' = 'none'): string[] {
  if (!rawText) return [];
  const rawLines = rawText.split(/\r\n|\r|\n/);
  if (listStyle === 'none') return rawLines;
  let num = 1;
  return rawLines.map((line) => {
    if (!line.trim()) return line;
    if (listStyle === 'bullet') return `- ${line}`;
    return `${num++}. ${line}`;
  });
}

function wrapLineForPdf(
  line: string,
  maxWidth: number,
  primaryFont: PDFFont,
  fallbackFont: PDFFont | undefined,
  fontSize: number
): string[] {
  if (!line || maxWidth <= 10) return [line];
  const measure = (s: string) => {
    try { return primaryFont.widthOfTextAtSize(s, fontSize); }
    catch { return fallbackFont ? fallbackFont.widthOfTextAtSize(s, fontSize) : s.length * fontSize * 0.55; }
  };
  if (measure(line) <= maxWidth) return [line];
  const words = line.split(/(\s+)/);
  const out: string[] = [];
  let current = '';
  for (const token of words) {
    const candidate = current + token;
    if (current && measure(candidate) > maxWidth) {
      out.push(current.trimEnd());
      current = token.trimStart();
    } else {
      current = candidate;
    }
  }
  if (current) out.push(current);
  return out.length ? out : [line];
}

// The sign-here arrow is not a WinAnsi or Vazirmatn glyph. Keep the full
// Unicode label in Contents and draw its arrow as a path in the appearance.
function stampText(key?: string) {
  const preset = STAMP_PRESETS.find(p => p.key === key) || STAMP_PRESETS[0];
  return preset.label.replace(/ ➔$/, '');
}

function build(pdfDoc: PDFDocument, page: PDFPage, ann: NativeAnnotation, original: Entry | undefined, font?: PDFFont, fallbackFont?: PDFFont): PDFDict {
  const ctx = pdfDoc.context;
  const dict = original ? original.dict.clone(ctx) : ctx.obj({ Type: 'Annot' });
  const set = (key: string, value: PDFObject) => dict.set(name(key), value);
  const b = ann.box;
  const f = frame(page);
  const angle = ann.rotation ?? 0, cos = Math.cos(angle), sin = Math.sin(angle);
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  const transform = (p: Point) => f.toPdf({ x: cx + (p.x - cx) * cos - (p.y - cy) * sin, y: cy + (p.x - cx) * sin + (p.y - cy) * cos });
  const origin = transform({ x: 0, y: 0 }), ex = transform({ x: 1, y: 0 }), ey = transform({ x: 0, y: 1 });
  const matrix = [ex.x - origin.x, ex.y - origin.y, ey.x - origin.x, ey.y - origin.y, origin.x, origin.y];
  const geometry = corners(b);
  const ops: string[] = ['q', `${list(matrix)} cm`, '1 J', '1 j'];
  const states: Record<string, PDFDict> = {};
  const xObjects: Record<string, PDFRef> = {};
  let usedFallbackFont = false;
  const paint = (fill: Color, stroke: Color, multiply = false) => {
    const key = `G${Object.keys(states).length}`;
    states[key] = ctx.obj({ Type: 'ExtGState', ca: ann.opacity * fill.alpha, CA: ann.opacity * stroke.alpha, BM: multiply ? 'Multiply' : 'Normal' });
    ops.push(`/${key} gs`, `${list(fill.rgb)} rg`, `${list(stroke.rgb)} RG`);
  };
  const path = (points: Point[], close = true) => {
    if (!points.length) return;
    ops.push(`${list([points[0].x, points[0].y])} m`);
    for (const p of points.slice(1)) ops.push(`${list([p.x, p.y])} l`);
    if (close) ops.push('h');
  };
  const roundedPath = (points: Point[], radius: number, close = true) => {
    if (!points.length) return;
    if (!radius || radius <= 0 || points.length < 3) {
      path(points, close);
      return;
    }
    const len = points.length;
    for (let i = 0; i < len; i++) {
      const prev = points[(i - 1 + len) % len];
      const curr = points[i];
      const next = points[(i + 1) % len];
      const dx1 = prev.x - curr.x, dy1 = prev.y - curr.y;
      const dx2 = next.x - curr.x, dy2 = next.y - curr.y;
      const l1 = Math.hypot(dx1, dy1), l2 = Math.hypot(dx2, dy2);
      const r = Math.min(radius, l1 * 0.45, l2 * 0.45);
      if (r <= 0.1 || l1 < 1e-4 || l2 < 1e-4) {
        ops.push(`${list([curr.x, curr.y])} ${i === 0 ? 'm' : 'l'}`);
        continue;
      }
      const pStart = { x: curr.x + (dx1 / l1) * r, y: curr.y + (dy1 / l1) * r };
      const pEnd = { x: curr.x + (dx2 / l2) * r, y: curr.y + (dy2 / l2) * r };
      const cp1 = { x: pStart.x + (2 / 3) * (curr.x - pStart.x), y: pStart.y + (2 / 3) * (curr.y - pStart.y) };
      const cp2 = { x: pEnd.x + (2 / 3) * (curr.x - pEnd.x), y: pEnd.y + (2 / 3) * (curr.y - pEnd.y) };
      ops.push(`${list([pStart.x, pStart.y])} ${i === 0 ? 'm' : 'l'}`);
      ops.push(`${list([cp1.x, cp1.y, cp2.x, cp2.y, pEnd.x, pEnd.y])} c`);
    }
    if (close) ops.push('h');
  };
  const roundedRect = (rx: number, ry: number, rw: number, rh: number, rad: number) => {
    const r = Math.min(rad, rw / 2, rh / 2);
    if (r <= 0) {
      ops.push(`${list([rx, ry, rw, rh])} re`);
      return;
    }
    const right = rx + rw, bottom = ry + rh, k = r * 0.5522847498307936;
    ops.push(
      `${list([rx + r, ry])} m`,
      `${list([right - r, ry])} l`,
      `${list([right - r + k, ry, right, ry + r - k, right, ry + r])} c`,
      `${list([right, bottom - r])} l`,
      `${list([right, bottom - r + k, right - r + k, bottom, right - r, bottom])} c`,
      `${list([rx + r, bottom])} l`,
      `${list([rx + r - k, bottom, rx, bottom - r + k, rx, bottom - r])} c`,
      `${list([rx, ry + r])} l`,
      `${list([rx, ry + r - k, rx + r - k, ry, rx + r, ry])} c`,
      'h'
    );
  };
  const rectangle = () => ops.push(`${list([b.x, b.y, b.width, b.height])} re`);
  let pad = 0;
  set('Type', name('Annot'));
  set('Subtype', name(subtypeFor(ann)));
  set('NM', PDFHexString.fromText(ann.id));
  set('VEditorNative', PDFNumber.of(1));
  const deferChunkManifest = ann.type === 'sticky-note' && !ann.collapsed;
  const encodedModel = encodeStoredAnnotationModel(
    ctx,
    dict,
    ann as unknown as Record<string, unknown>,
    original?.storage,
    { deferBaseWrite: deferChunkManifest }
  );
  set('CA', PDFNumber.of(ann.opacity));
  set('P', page.ref);
  set('F', PDFNumber.of(4 | (ann.locked ? 128 : 0)));
  if (!original) set('Contents', PDFHexString.fromText(''));
  for (const key of ['AP', 'AS', 'RD', 'Rotate', 'Border']) dict.delete(name(key));
  if (ann.type === 'text') {
    if (!font) throw new Error('Missing FreeText font');
    const fg = color(ann.color), bg = color(ann.backgroundColor ?? 'transparent'), stroke = color(ann.borderColor ?? 'transparent');
    const originalBorder = original ? border(original.dict) : undefined;
    const unchangedBorder = original?.annotation.type === 'text' && original.annotation.borderColor === ann.borderColor;
    const width = stroke.alpha ? unchangedBorder && originalBorder ? originalBorder.width : 1 : 0;
    const dash = unchangedBorder && originalBorder ? originalBorder.dash : [];
    pad = width / 2;
    paint(bg, stroke);
    ops.push(`${n(width)} w`, `[${list(dash)}] 0 d`);
    rectangle();
    ops.push(bg.alpha ? stroke.alpha ? 'B' : 'f' : stroke.alpha ? 'S' : 'n');
    paint(fg, fg);
    const padding = ann.padding ?? 8;
    const ascent = font.heightAtSize(ann.fontSize, { descender: false });
    const descent = font.heightAtSize(ann.fontSize) - ascent;
    ops.push('BT', `/F0 ${n(ann.fontSize)} Tf`);
    ann.text.split(/\r\n|\r|\n/).forEach((line, i) => {
      const encodedLine = encodeMixedLine(line, font, fallbackFont, ann.fontSize);
      if (encodedLine.usesFallback) usedFallbackFont = true;
      const lineW = encodedLine.width;
      const x = ann.textAlign === 'center' ? b.x + (b.width - lineW) / 2 : ann.textAlign === 'right' ? b.x + b.width - padding - lineW : b.x + padding;
      const top = b.y + padding + i * ann.fontSize * 1.35;
      ops.push(`1 0 0 -1 ${list([x, top + ascent])} Tm`, ...encodedLine.ops);
      geometry.push({ x, y: top }, { x: x + lineW, y: top + ascent + descent });
    });
    ops.push('ET');
    set('Contents', encodePdfText(ann.text));
    set('DA', PDFString.of(`/F0 ${n(ann.fontSize)} Tf ${list(fg.rgb)} rg`));
    set('DR', ctx.obj({ Font: { F0: font.ref, ...(usedFallbackFont && fallbackFont ? { F1: fallbackFont.ref } : {}) } }));
    set('Q', PDFNumber.of(['left', 'center', 'right'].indexOf(ann.textAlign)));
    set('C', ctx.obj(bg.alpha ? bg.rgb : []));
    set('BS', ctx.obj({ W: width, S: dash.length ? 'D' : 'S', ...(dash.length ? { D: dash } : {}) }));
  } else if (ann.type === 'sticky-note') {
    const bg = color(ann.color || '#fef08a');
    const borderCol: Color = { rgb: bg.rgb.map(c => Math.max(0, c * 0.78)), alpha: 1 };
    const fg = color(ann.textColor || '#3b2f1e');
    if (ann.collapsed) {
      const sw = Math.max(16, ann.iconWidth ?? 38);
      const sh = Math.max(16, ann.iconHeight ?? 38);
      const fold = Math.min(10, sw * 0.26, sh * 0.26);
      const ix = b.x, iy = b.y;
      paint(bg, borderCol);
      ops.push('1.25 w', '[] 0 d');
      path([
        { x: ix, y: iy },
        { x: ix + sw, y: iy },
        { x: ix + sw, y: iy + sh - fold },
        { x: ix + sw - fold, y: iy + sh },
        { x: ix, y: iy + sh }
      ], true);
      ops.push('B');
      const foldFill: Color = { rgb: bg.rgb.map(c => Math.max(0, c * 0.85)), alpha: 1 };
      paint(foldFill, borderCol);
      path([
        { x: ix + sw - fold, y: iy + sh },
        { x: ix + sw - fold, y: iy + sh - fold },
        { x: ix + sw, y: iy + sh - fold }
      ], true);
      ops.push('B');
      paint(fg, fg);
      ops.push('1.5 w');
      for (const [ry, rw] of [[0.32, 0.72], [0.50, 0.72], [0.68, 0.50]]) {
        path([{ x: ix + sw * 0.22, y: iy + sh * ry }, { x: ix + sw * rw, y: iy + sh * ry }], false);
        ops.push('S');
      }
      geometry.length = 0;
      geometry.push(...corners({ x: ix, y: iy, width: sw, height: sh }));
    } else {
      paint(bg, borderCol);
      ops.push('1 w', '[] 0 d');
      roundedRect(b.x, b.y, b.width, b.height, 10);
      ops.push('B');
      // Header separator line
      ops.push('0.75 w');
      path([{ x: b.x + 12, y: b.y + 36 }, { x: b.x + b.width - 12, y: b.y + 36 }], false);
      ops.push('S');
      // Typed text with listStyle + word wrapping
      if (font && ann.text) {
        paint(fg, fg);
        const padX = 16, topStart = b.y + 48;
        const maxLineW = Math.max(20, b.width - padX * 2);
        const formattedLines = formatStickyNoteLines(ann.text, ann.listStyle ?? 'none');
        const wrappedLines = formattedLines.flatMap(l => wrapLineForPdf(l, maxLineW, font, fallbackFont, ann.fontSize));
        const ascent = font.heightAtSize(ann.fontSize, { descender: false });
        ops.push('BT', `/F0 ${n(ann.fontSize)} Tf`);
        wrappedLines.forEach((line, i) => {
          const top = topStart + i * ann.fontSize * 1.38;
          if (top + ascent > b.y + b.height - 28) return;
          const encodedLine = encodeMixedLine(line, font, fallbackFont, ann.fontSize);
          if (encodedLine.usesFallback) usedFallbackFont = true;
          const w = encodedLine.width;
          const x = ann.textAlign === 'center' ? b.x + (b.width - w) / 2 : ann.textAlign === 'right' ? b.x + b.width - padX - w : b.x + padX;
          ops.push(`1 0 0 -1 ${list([x, top + ascent])} Tm`, ...encodedLine.ops);
        });
        ops.push('ET');
      }
      // Author signature at bottom-left
      if (font && ann.author && ann.author.trim()) {
        const authorCol: Color = { rgb: fg.rgb, alpha: 0.72 };
        paint(authorCol, authorCol);
        const authorSize = 11.5;
        const encodedAuthor = encodeMixedLine(ann.author.trim(), font, fallbackFont, authorSize);
        if (encodedAuthor.usesFallback) usedFallbackFont = true;
        ops.push('BT', `1 0 0 -1 ${list([b.x + 16, b.y + b.height - 13])} Tm`, ...encodedAuthor.ops, 'ET');
      }
      // Embedded items (shapes, highlights, text) inside sticky note
      if (Array.isArray(ann.items)) {
        for (const item of ann.items) {
          if (!record(item)) continue;
          if ((item.type === 'pen' || item.type === 'highlighter') && Array.isArray(item.points) && item.points.length >= 2) {
            const ic = color(item.color || ann.textColor || '#3b2f1e');
            ic.alpha *= typeof item.opacity === 'number' ? item.opacity : (item.type === 'highlighter' ? 0.35 : 1);
            paint(ic, ic);
            ops.push(`${n(Number(item.strokeWidth) || 2)} w`, '[] 0 d');
            path(item.points as Point[], false);
            ops.push('S');
          } else if (['rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape'].includes(String(item.type)) && record(item.box)) {
            const ib = item.box as BoundingBox;
            const iRawFill = color(item.fillColor ?? 'transparent');
            const iFillOp = typeof item.fillOpacity === 'number' ? Math.max(0, Math.min(1, item.fillOpacity)) : 1;
            const iFill: Color = { rgb: iRawFill.rgb, alpha: iRawFill.alpha * iFillOp * (typeof item.opacity === 'number' ? item.opacity : 1) };
            const iStroke = color(item.strokeColor ?? '#3b2f1e');
            iStroke.alpha *= typeof item.opacity === 'number' ? item.opacity : 1;
            const iWidth = item.outline === false ? 0 : (Number(item.strokeWidth) || 1.5);
            paint(iFill, iStroke);
            ops.push(`${n(iWidth)} w`, '[] 0 d');
            if ((item.type === 'line' || item.type === 'arrow') && Array.isArray(item.points) && item.points.length >= 2) {
              path(item.points as Point[], false);
              ops.push('S');
            } else if ((item.type === 'polygon' || item.type === 'freeform-shape') && Array.isArray(item.points) && item.points.length >= 3) {
              roundedPath(item.points as Point[], Number(item.cornerRadius) || 0, true);
              ops.push(iFill.alpha ? (iWidth > 0 ? 'B' : 'f') : (iWidth > 0 ? 'S' : 'n'));
            } else {
              roundedRect(ib.x, ib.y, ib.width, ib.height, Number(item.cornerRadius) || 0);
              ops.push(iFill.alpha ? (iWidth > 0 ? 'B' : 'f') : (iWidth > 0 ? 'S' : 'n'));
            }
          }
        }
      }
      // Freehand strokes inside note
      if (encodedModel.format === 'sticky-chunked' && encodedModel.chunkPlans) {
        const apEntries: Array<{ hash: string; ref: PDFRef } | null> = [];
        let xObjectCount = 0;
        const fallbackStrokeColor = ann.textColor || '#3b2f1e';
        for (const plan of encodedModel.chunkPlans) {
          if (plan.renderStrokes.length === 0) {
            apEntries.push(null);
            continue;
          }
          const apHash = contentHash128(
            `v1|${plan.hash}|${plan.bridgeSignature}|${ann.opacity}|${fallbackStrokeColor}`
          );
          const reusedApRef = encodedModel.reusableChunkApRefs?.get(apHash);
          const reusedApObj = reusedApRef ? ctx.lookup(reusedApRef) : undefined;
          let apRef: PDFRef;
          if (reusedApRef && reusedApObj instanceof PDFRawStream) {
            apRef = reusedApRef;
          } else {
            const chunkOps: string[] = ['q', '1 J', '1 j'];
            const chunkStates: Record<string, PDFDict> = {};
            const gsByAlpha = new Map<string, string>();
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            let maxW = 2;
            for (const stroke of plan.renderStrokes) {
              if (!stroke.points || stroke.points.length < 2) continue;
              const sc = color(stroke.color || fallbackStrokeColor);
              sc.alpha *= stroke.opacity ?? 1;
              const effAlpha = ann.opacity * sc.alpha;
              const alphaKey = String(effAlpha);
              let gsKey = gsByAlpha.get(alphaKey);
              if (!gsKey) {
                gsKey = `G${gsByAlpha.size}`;
                gsByAlpha.set(alphaKey, gsKey);
                chunkStates[gsKey] = ctx.obj({
                  Type: 'ExtGState',
                  ca: effAlpha,
                  CA: effAlpha,
                  BM: 'Normal',
                });
              }
              const w = stroke.strokeWidth || 2;
              if (w > maxW) maxW = w;
              chunkOps.push(`/${gsKey} gs`, `${list(sc.rgb)} rg`, `${list(sc.rgb)} RG`, `${n(w)} w`, '[] 0 d');
              chunkOps.push(`${list([stroke.points[0].x, stroke.points[0].y])} m`);
              for (let pIdx = 1; pIdx < stroke.points.length; pIdx++) {
                chunkOps.push(`${list([stroke.points[pIdx].x, stroke.points[pIdx].y])} l`);
              }
              chunkOps.push('S');
              for (const pt of stroke.points) {
                if (pt.x < minX) minX = pt.x;
                if (pt.y < minY) minY = pt.y;
                if (pt.x > maxX) maxX = pt.x;
                if (pt.y > maxY) maxY = pt.y;
              }
            }
            chunkOps.push('Q');
            if (!Number.isFinite(minX)) {
              apEntries.push(null);
              continue;
            }
            const padW = Math.max(2, maxW);
            const chunkBBox = [
              minX - padW,
              minY - padW,
              Math.max(maxX, minX + 0.01) + padW,
              Math.max(maxY, minY + 0.01) + padW,
            ];
            const chunkStream = ctx.flateStream(chunkOps.join('\n'), {
              Type: 'XObject',
              Subtype: 'Form',
              FormType: 1,
              BBox: chunkBBox,
              Matrix: [1, 0, 0, 1, 0, 0],
              Resources: ctx.obj({ ExtGState: chunkStates }),
            });
            apRef = ctx.register(chunkStream);
          }
          const xName = `C${xObjectCount++}`;
          xObjects[xName] = apRef;
          ops.push(`/${xName} Do`);
          apEntries.push({ hash: apHash, ref: apRef });
        }
        encodedModel.finalizeChunkManifest?.(apEntries);
      } else if (Array.isArray(ann.strokes)) {
        for (const stroke of ann.strokes) {
          if (!stroke.points || stroke.points.length < 2) continue;
          const sc = color(stroke.color || ann.textColor || '#3b2f1e');
          sc.alpha *= stroke.opacity ?? 1;
          paint(sc, sc);
          ops.push(`${n(stroke.strokeWidth || 2)} w`, '[] 0 d');
          path(stroke.points, false);
          ops.push('S');
        }
      }
    }
    set('Contents', encodePdfText(ann.text || ''));
    if (ann.author) set('T', PDFHexString.fromText(ann.author));
    set('DA', PDFString.of(`/F0 ${n(ann.fontSize)} Tf ${list(fg.rgb)} rg`));
    if (font) set('DR', ctx.obj({ Font: { F0: font.ref, ...(usedFallbackFont && fallbackFont ? { F1: fallbackFont.ref } : {}) } }));
    set('Q', PDFNumber.of(['left', 'center', 'right'].indexOf(ann.textAlign)));
    set('C', ctx.obj(bg.alpha ? bg.rgb : []));
    set('BS', ctx.obj({ W: 1, S: 'S' }));
  } else if (ann.type === 'highlighter') {
    const fill = color(ann.color);
    paint(fill, fill, ann.blendMode === 'multiply');
    const quads = ann.quadPoints.map(q => q.map(p => ({ x: b.x + p.x * b.width, y: b.y + p.y * b.height })));
    for (const q of quads) { path(polygon(q)); ops.push('f'); }
    set('QuadPoints', ctx.obj(quads.flatMap(q => q.flatMap(p => { const v = transform(p); return [v.x, v.y]; }))));
    set('C', ctx.obj(fill.rgb));
  } else if (ann.type === 'stamp') {
    const stroke = color(ann.color || '#dc2626');
    const bgFill: Color = { rgb: stroke.rgb, alpha: 0.08 };
    const preset = STAMP_PRESETS.find(p => p.key === ann.presetKey) || STAMP_PRESETS[0];
    set('Name', name('Approved'));
    set('Contents', PDFHexString.fromText(preset.label));
    const bw = Math.max(1.5, Math.min(b.width, b.height) * 0.045);
    const r = Math.min(6, b.width * 0.1, b.height * 0.2);
    pad = bw;
    paint(bgFill, stroke);
    ops.push(`${n(bw)} w`, '[] 0 d');
    roundedRect(b.x, b.y, b.width, b.height, r);
    ops.push('B');
    if (preset.borderStyle === 'double') {
      const inset = bw * 1.9;
      if (b.width > inset * 2 + 4 && b.height > inset * 2 + 4) {
        ops.push(`${n(bw * 0.55)} w`);
        roundedRect(b.x + inset, b.y + inset, b.width - inset * 2, b.height - inset * 2, Math.max(2, r - inset * 0.5));
        ops.push('S');
      }
    }
    if (font) {
      paint(stroke, stroke);
      const label = stampText(ann.presetKey);
      const hasArrow = label !== preset.label;
      let fontSize = Math.max(6, Math.min(b.height * 0.36, (b.width * 0.82) / Math.max(preset.label.length * 0.62, 1)));
      let encoded = encodeMixedLine(label, font, fallbackFont, fontSize);
      const width = encoded.width + (hasArrow ? fontSize * 1.2 : 0);
      if (width > b.width * 0.84) {
        fontSize = Math.max(5, fontSize * ((b.width * 0.84) / width));
        encoded = encodeMixedLine(label, font, fallbackFont, fontSize);
      }
      if (encoded.usesFallback) usedFallbackFont = true;
      const ascent = font.heightAtSize(fontSize, { descender: false });
      const tx = b.x + (b.width - encoded.width - (hasArrow ? fontSize * 1.2 : 0)) / 2;
      const ty = b.y + (b.height - ascent) / 2 + ascent * 0.88;
      ops.push('BT', `1 0 0 -1 ${list([tx, ty])} Tm`, ...encoded.ops, 'ET');
      if (hasArrow) {
        const left = tx + encoded.width + fontSize * 0.3;
        path([[0, -.1], [.5, -.1], [.5, -.34], [.9, 0], [.5, .34], [.5, .1], [0, .1]]
          .map(([x, y]) => ({ x: left + x * fontSize, y: cy + y * fontSize })));
        ops.push('f');
      }
    }
    geometry.push(...corners(b));
  } else {
    const rawFill = color((ann as ShapeAnnotation).fillColor ?? 'transparent');
    const fillOpacity = Math.max(0, Math.min(1, (ann as ShapeAnnotation).fillOpacity ?? 1));
    const fill: Color = { rgb: rawFill.rgb, alpha: rawFill.alpha * fillOpacity };
    const stroke = color((ann as ShapeAnnotation).strokeColor);
    const line = ann.type === 'line' || ann.type === 'arrow';
    const outline = (line || ann.outline !== false) && ann.strokeWidth > 0 && stroke.alpha > 0;
    const width = outline ? ann.strokeWidth : 0;
    pad = width / 2;
    let dash = ann.strokeStyle === 'dashed' ? [8, 6] : ann.strokeStyle === 'dotted' ? [3, 4] : [];
    if (original && 'strokeStyle' in original.annotation && original.annotation.strokeStyle === ann.strokeStyle) dash = border(original.dict).dash;
    const bs = original && get(original.dict, 'BS') instanceof PDFDict ? (get(original.dict, 'BS') as PDFDict).clone(ctx) : ctx.obj({});
    bs.set(name('W'), PDFNumber.of(width));
    bs.set(name('S'), name(dash.length ? 'D' : 'S'));
    if (dash.length) bs.set(name('D'), ctx.obj(dash)); else bs.delete(name('D'));
    set('BS', bs);
    set('C', ctx.obj(stroke.alpha ? stroke.rgb : []));
    set('IC', ctx.obj(fill.alpha ? fill.rgb : []));
    if (fillOpacity < 1) set('ca', PDFNumber.of(ann.opacity * fillOpacity));
    else dict.delete(name('ca'));
    paint(fill, stroke, ann.blendMode === 'multiply');
    ops.push(`${n(width)} w`, `[${list(dash)}] 0 d`);
    if (line) {
      const points = ann.points!;
      geometry.push(...points);
      path(points, false);
      ops.push(outline ? 'S' : 'n');
      const old = original ? lineEndings(original.dict) : ['None', 'None'];
      const enabled = [ann.arrowStart ?? false, ann.arrowEnd ?? ann.type === 'arrow'];
      const endings = enabled.map((v, i) => v ? old[i] !== 'None' ? old[i] : 'ClosedArrow' : 'None');
      endings.forEach((ending, i) => {
        if (ending === 'None') return;
        const tip = points[i], other = points[1 - i];
        const geom = computeArrowHeadGeometry(other, tip, ann.strokeWidth);
        const head = [geom.leftWing, tip, geom.rightWing];
        geometry.push(...head);
        paint(ending === 'ClosedArrow' ? (fill.alpha ? fill : stroke) : fill, stroke);
        ops.push('[] 0 d');
        path(head, ending === 'ClosedArrow');
        ops.push(ending === 'ClosedArrow' ? 'f' : 'S');
      });
      set('L', ctx.obj(points.flatMap(p => { const v = transform(p); return [v.x, v.y]; })));
      set('LE', ctx.obj(endings.map(name)));
    } else if (ann.type === 'polygon' || ann.type === 'freeform-shape') {
      const points = ann.points ?? [];
      geometry.push(...points);
      roundedPath(points, ann.cornerRadius ?? 0, true);
      ops.push(fill.alpha ? outline ? 'B' : 'f' : outline ? 'S' : 'n');
      set('Vertices', ctx.obj(points.flatMap(p => { const v = transform(p); return [v.x, v.y]; })));
    } else {
      if (ann.type === 'ellipse') {
        const rx = b.width / 2, ry = b.height / 2, k = 0.5522847498307936;
        ops.push(`${list([cx + rx, cy])} m`);
        for (const values of [
          [cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry],
          [cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy],
          [cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry],
          [cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy],
        ]) ops.push(`${list(values)} c`);
        ops.push('h');
      } else {
        const r = Math.min(ann.cornerRadius ?? 0.75, b.width / 2, b.height / 2);
        if (!r) rectangle();
        else roundedRect(b.x, b.y, b.width, b.height, r);
      }
      ops.push(fill.alpha ? outline ? 'B' : 'f' : outline ? 'S' : 'n');
    }
  }
  ops.push('Q');
  const bb = bounds(geometry.map(transform));
  const rect = [bb.x - pad, bb.y - pad, bb.x + Math.max(bb.width, 0.01) + pad, bb.y + Math.max(bb.height, 0.01) + pad];
  if (!rect.every(finite)) throw new Error('Invalid transformed annotation bounds');
  set('Rect', ctx.obj(rect));
  if ((ann.type === 'rectangle' || ann.type === 'ellipse') && !angle) set('RD', ctx.obj([pad, pad, pad, pad]));
  const resources = ctx.obj({
    ExtGState: states,
    ...(Object.keys(xObjects).length > 0 ? { XObject: xObjects } : {}),
    ...(font ? { Font: { F0: font.ref, ...(usedFallbackFont && fallbackFont ? { F1: fallbackFont.ref } : {}) } } : {}),
  });
  const stream = ctx.flateStream(ops.join('\n'), { Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: rect, Matrix: [1, 0, 0, 1, 0, 0], Resources: resources });
  set('AP', ctx.obj({ N: ctx.register(stream) }));
  if (encodedModel.format !== 'legacy-hex') {
    const verified = decodeStoredAnnotationModel(dict);
    if (!validModel(verified.data) || verified.data.id !== ann.id) {
      throw new AnnotationModelLimitError(`Annotation ${ann.id} failed round-trip storage verification.`);
    }
  }
  return dict;
}

export async function syncNativeAnnotations(
  pdfDoc: PDFDocument,
  annotationsByPage: Record<number, Annotation[]>,
  unicodeFontProvider?: () => Promise<Uint8Array>,
  knownIds?: ReadonlySet<string>,
  options?: SyncNativeAnnotationsOptions
): Promise<void> {
  let unicodeFont: PDFFont | undefined;
  const pages = pdfDoc.getPages();
  const pageIndexMap = options?.pageIndexMap;
  let allowedLogicalPages: Set<number> | undefined;
  if (pageIndexMap !== undefined) {
    if (pageIndexMap.length !== pages.length) throw new Error('Invalid annotation page map');
    allowedLogicalPages = new Set<number>();
    for (const logicalIdx of pageIndexMap) {
      if (!Number.isInteger(logicalIdx) || logicalIdx < 0 || allowedLogicalPages.has(logicalIdx)) {
        throw new Error('Invalid annotation page map');
      }
      allowedLogicalPages.add(logicalIdx);
    }
  }
  for (const key of Object.keys(annotationsByPage)) {
    if (!/^\d+$/.test(key) || !Array.isArray(annotationsByPage[Number(key)])) throw new Error('Invalid annotation page');
    const logicalIdx = Number(key);
    if (allowedLogicalPages ? !allowedLogicalPages.has(logicalIdx) : logicalIdx >= pages.length) {
      throw new Error('Invalid annotation page');
    }
  }
  assertAnnotationsWithinModelLimits(annotationsByPage);
  const imported = entries(pdfDoc, pageIndexMap);
  const fonts = new Map<StandardFonts, PDFFont>();
  const plans: Array<{ page: PDFPage; keep: PDFObject[]; replacements: Array<{ dict: PDFDict; ref?: PDFRef }> }> = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex];
    const logicalPageIndex = pageIndexMap ? pageIndexMap[pageIndex] : pageIndex;
    const originals = imported.filter(e => e.pageIndex === pageIndex &&
      (!knownIds || knownIds.has(e.annotation.id)));
    const byId = new Map(originals.map(e => [e.annotation.id, e]));
    const originalIndices = new Set(originals.flatMap(e => e.indices));
    const annots = get(page.node, 'Annots');
    const candidates = (annotationsByPage[logicalPageIndex] ?? []).filter(a => ['text', 'sticky-note', 'rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape', 'stamp'].includes(a.type) || (a.type === 'highlighter' && 'quadPoints' in a));
    if (!originals.length && !candidates.length) continue;
    if (annots !== undefined && !(annots instanceof PDFArray)) throw new Error('Cannot safely update malformed /Annots');
    const keep = annots instanceof PDFArray ? annots.asArray().filter((item, i) => {
      if (originalIndices.has(i)) return false;
      try {
        const d = pdfDoc.context.lookup(item);
        if (d instanceof PDFDict && number(d, 'VEditorComposite', 0) === 1) return false;
      } catch {}
      return true;
    }) : [];
    const replacements: Array<{ dict: PDFDict; ref?: PDFRef }> = [];
    const ids = new Set<string>();
    for (const candidate of candidates) {
      if (!validModel(candidate) || candidate.pageIndex !== logicalPageIndex) throw new Error(`Invalid or unsupported native annotation: ${candidate.id}`);
      if (ids.has(candidate.id)) throw new Error(`Duplicate annotation ID: ${candidate.id}`);
      ids.add(candidate.id);
      const ann = candidate;
      const original = byId.get(ann.id);
      if (original && original.raw instanceof PDFRef && original.dict.has(name('AP')) && annotationsEqual(original.annotation, ann)) {
        replacements.push({ dict: original.dict, ref: original.raw instanceof PDFRef ? original.raw : undefined });
        continue;
      }
      let font: PDFFont | undefined;
      let fallbackFont: PDFFont | undefined;
      if (ann.type === 'text' || ann.type === 'sticky-note' || ann.type === 'stamp') {
        const fontName = ann.type === 'text' ? standardFont(ann) : ann.type === 'stamp' ? StandardFonts.HelveticaBold : StandardFonts.Helvetica;
        let baseFont = fonts.get(fontName);
        if (!baseFont) { baseFont = await pdfDoc.embedFont(fontName); fonts.set(fontName, baseFont); }
        font = baseFont;
        const presetLabel = ann.type === 'stamp' ? stampText(ann.presetKey) : '';
        const textToCheck = ann.type === 'sticky-note'
          ? `${formatStickyNoteLines(ann.text || '', ann.listStyle ?? 'none').join('\n')}\n${ann.author || ''}`
          : ann.type === 'stamp'
            ? presetLabel
            : ann.text;
        try { for (const line of textToCheck.split(/\r\n|\r|\n/)) baseFont.encodeText(line); }
        catch {
          if (!unicodeFontProvider) throw new Error(`FreeText ${ann.id}: standard WinAnsi fonts cannot encode this text. Content was preserved; a Unicode font provider is required.`);
          if (!unicodeFont) {
            pdfDoc.registerFontkit(fontkit);
            unicodeFont = await pdfDoc.embedFont(await unicodeFontProvider(), { subset: true });
          }
          const supported = new Set(unicodeFont.getCharacterSet());
          const canBaseEncode = (ch: string): boolean => {
            try { baseFont!.encodeText(ch); return true; } catch { return false; }
          };
          if ([...textToCheck].some(ch => !['\r', '\n'].includes(ch) && !supported.has(ch.codePointAt(0)!) && !canBaseEncode(ch))) {
            throw new Error(`FreeText ${ann.id}: the bundled font does not contain every required character.`);
          }
          font = unicodeFont;
          fallbackFont = baseFont;
        }
      }
      replacements.push({ dict: build(pdfDoc, page, ann, original, font, fallbackFont), ref: original?.raw instanceof PDFRef ? original.raw : undefined });
    }
    plans.push({ page, keep, replacements });
  }
  for (const { page, keep, replacements } of plans) {
    const refs = replacements.map(({ dict, ref }) => {
      if (ref) { pdfDoc.context.assign(ref, dict); return ref; }
      return pdfDoc.context.register(dict);
    });
    page.node.set(name('Annots'), pdfDoc.context.obj([...keep, ...refs]));
  }
}
