/**
 * Adobe XFDF (ISO 19444-1) Serializer for Veditor Annotations.
 * Converts Veditor screen-space coordinates (top-left origin, Y down) into
 * unrotated PDF default user-space coordinates (bottom-left origin, Y up)
 * using the document's page dimensions and intrinsic rotation.
 */

import {
  screenPointToPdf,
  screenRectToPdfRect,
  type PageBoxMetrics,
} from '../core/pdf-flatten';
import type {
  Annotation,
  BoundingBox,
  DocumentSession,
  HighlighterAnnotation,
  LinkAnnotation,
  Point,
  ShapeAnnotation,
  StickyNoteAnnotation,
  StickyNoteStroke,
} from '../core/types';

const DEFAULT_PAGE_WIDTH = 612;
const DEFAULT_PAGE_HEIGHT = 792;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Resolves unrotated PDF user-space metrics for a page from `doc.pages[pageIndex]`.
 * `PageInfo.width`/`height` store viewport (rotated) dimensions at scale 1.0,
 * so 90/270-degree intrinsic rotations swap back to the underlying PDF box size.
 */
export function getXfdfPageMetrics(doc: DocumentSession, pageIndex: number): PageBoxMetrics {
  const info = doc.pages?.[pageIndex];
  const pageRot = (((info?.rotation ?? 0) % 360) + 360) % 360;
  const isOddRot = pageRot === 90 || pageRot === 270;
  const screenWidth =
    info && isFiniteNumber(info.width) && info.width > 0
      ? info.width
      : info && isFiniteNumber(info.originalWidth) && info.originalWidth > 0
        ? info.originalWidth
        : DEFAULT_PAGE_WIDTH;
  const screenHeight =
    info && isFiniteNumber(info.height) && info.height > 0
      ? info.height
      : info && isFiniteNumber(info.originalHeight) && info.originalHeight > 0
        ? info.originalHeight
        : DEFAULT_PAGE_HEIGHT;

  return {
    boxX: 0,
    boxY: 0,
    width: isOddRot ? screenHeight : screenWidth,
    height: isOddRot ? screenWidth : screenHeight,
    pageRot,
    screenWidth,
    screenHeight,
  };
}

function formatPdfRect(box: BoundingBox, m: PageBoxMetrics): string {
  const r = screenRectToPdfRect(box, m);
  return `${r.x.toFixed(2)},${r.y.toFixed(2)},${(r.x + r.width).toFixed(2)},${(r.y + r.height).toFixed(2)}`;
}

function formatPdfPoint(pt: Point, m: PageBoxMetrics): string {
  const [x, y] = screenPointToPdf(pt, m);
  return `${x.toFixed(2)},${y.toFixed(2)}`;
}

function formatGesturePoints(points: readonly Point[], m: PageBoxMetrics): string {
  if (points.length === 1) {
    const coord = formatPdfPoint(points[0], m);
    return `${coord};${coord}`;
  }
  return points.map((p) => formatPdfPoint(p, m)).join(';');
}

function computePointsBoundingBox(
  pointsList: readonly Point[][],
  pad: number,
  fallback: BoundingBox
): BoundingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pts of pointsList) {
    for (const p of pts) {
      if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) continue;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return fallback;
  const margin = Math.max(0, pad);
  return {
    x: minX - margin,
    y: minY - margin,
    width: Math.max(0, maxX - minX + margin * 2),
    height: Math.max(0, maxY - minY + margin * 2),
  };
}

function parseXfdfColor(
  rawColor: string | undefined,
  fallbackHex = '#000000'
): { hex: string | null; alpha: number | null } {
  if (!rawColor || typeof rawColor !== 'string') {
    return { hex: fallbackHex, alpha: null };
  }
  const trimmed = rawColor.trim();
  if (!trimmed || trimmed.toLowerCase() === 'transparent') {
    return { hex: null, alpha: 0 };
  }
  const shortHex = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (shortHex) {
    const [r, g, b] = shortHex[1].toLowerCase().split('');
    return { hex: `#${r}${r}${g}${g}${b}${b}`, alpha: null };
  }
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return { hex: trimmed.toLowerCase(), alpha: null };
  }
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(trimmed);
  if (hex8) {
    return { hex: `#${hex8[1].toLowerCase()}`, alpha: parseInt(hex8[2], 16) / 255 };
  }
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
    trimmed
  );
  if (rgbMatch) {
    const toHex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    const hex = `#${toHex(Number(rgbMatch[1]))}${toHex(Number(rgbMatch[2]))}${toHex(Number(rgbMatch[3]))}`;
    let alpha: number | null = null;
    if (rgbMatch[4] !== undefined) {
      const parsedA = rgbMatch[4].endsWith('%') ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
      if (Number.isFinite(parsedA)) alpha = Math.max(0, Math.min(1, parsedA));
    }
    return { hex, alpha };
  }
  return { hex: trimmed, alpha: null };
}

function formatOpacityAttr(opacity: number): string {
  const clamped = Math.max(0, Math.min(1, opacity));
  return clamped < 0.995 ? ` opacity="${clamped.toFixed(2)}"` : '';
}

function escapeXml(unsafe: string): string {
  return String(unsafe ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[<>&'"]/g, (c) => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '\'': return '&apos;';
        case '"': return '&quot;';
        default: return c;
      }
    });
}

function buildHighlightCoords(ann: HighlighterAnnotation, m: PageBoxMetrics): string {
  const b = ann.box;
  const coords: string[] = [];

  if (Array.isArray(ann.quadPoints) && ann.quadPoints.length > 0) {
    for (const quad of ann.quadPoints) {
      if (!Array.isArray(quad) || quad.length < 4) continue;
      const pts = quad.slice(0, 4).map((p) => ({
        x: b.x + p.x * b.width,
        y: b.y + p.y * b.height,
      }));
      // Order into canonical Z-order in screen space [TL, TR, BL, BR], then convert to PDF space.
      const byY = [...pts].sort((a, c) => (a.y - c.y) || (a.x - c.x));
      const top = byY.slice(0, 2).sort((a, c) => a.x - c.x);
      const bottom = byY.slice(2, 4).sort((a, c) => a.x - c.x);
      for (const pt of [top[0], top[1], bottom[0], bottom[1]]) {
        const [px, py] = screenPointToPdf(pt, m);
        coords.push(px.toFixed(2), py.toFixed(2));
      }
    }
  }

  if (coords.length === 0) {
    const corners: Point[] = [
      { x: b.x, y: b.y },
      { x: b.x + b.width, y: b.y },
      { x: b.x, y: b.y + b.height },
      { x: b.x + b.width, y: b.y + b.height },
    ];
    for (const pt of corners) {
      const [px, py] = screenPointToPdf(pt, m);
      coords.push(px.toFixed(2), py.toFixed(2));
    }
  }

  return coords.join(',');
}

function serializeHighlighter(ann: HighlighterAnnotation, pageIndex: number, m: PageBoxMetrics): string {
  const rectStr = formatPdfRect(ann.box, m);
  const parsedColor = parseXfdfColor(ann.color, '#fef08a');
  const hexColor = parsedColor.hex ?? '#fef08a';
  const effOpacity =
    parsedColor.alpha !== null
      ? parsedColor.alpha
      : isFiniteNumber(ann.opacity)
        ? ann.opacity
        : 0.35;
  const opAttr = formatOpacityAttr(effOpacity);

  if (Array.isArray(ann.quadPoints) && ann.quadPoints.length > 0) {
    const coordsStr = buildHighlightCoords(ann, m);
    return `    <highlight page="${pageIndex}" rect="${rectStr}" coords="${coordsStr}" color="${escapeXml(hexColor)}"${opAttr} />\n`;
  }

  if (Array.isArray(ann.points) && ann.points.length > 0) {
    const width = isFiniteNumber(ann.strokeWidth) ? ann.strokeWidth : 14;
    return (
      `    <ink page="${pageIndex}" rect="${rectStr}" color="${escapeXml(hexColor)}" width="${width}" subject="Highlight"${opAttr}>\n` +
      `      <inklist>\n` +
      `        <gesture>${formatGesturePoints(ann.points, m)}</gesture>\n` +
      `      </inklist>\n` +
      `    </ink>\n`
    );
  }

  if (ann.box.width > 0 || ann.box.height > 0) {
    const coordsStr = buildHighlightCoords(ann, m);
    return `    <highlight page="${pageIndex}" rect="${rectStr}" coords="${coordsStr}" color="${escapeXml(hexColor)}"${opAttr} />\n`;
  }

  return '';
}

function serializeStickyNote(
  ann: StickyNoteAnnotation,
  pageIndex: number,
  doc: DocumentSession,
  m: PageBoxMetrics,
  depth: number
): string {
  let out = '';
  const rectStr = formatPdfRect(ann.box, m);
  const noteColor = parseXfdfColor(ann.color, '#fef08a');
  const noteHex = noteColor.hex ?? '#fef08a';
  const baseOpacity = isFiniteNumber(ann.opacity) ? ann.opacity : 1;
  const opAttr = formatOpacityAttr(baseOpacity * (noteColor.alpha ?? 1));
  const titleAttr = ` title="${escapeXml(ann.author || '')}"`;

  const hasText = typeof ann.text === 'string' && ann.text.trim().length > 0;
  const validStrokes: StickyNoteStroke[] = Array.isArray(ann.strokes)
    ? ann.strokes.filter((s) => Array.isArray(s.points) && s.points.length > 0)
    : [];
  const embeddedItems = Array.isArray(ann.items) ? ann.items : [];

  // Do not emit an empty <text> shell when the note only contains handwritten strokes or embedded items.
  if (hasText || (validStrokes.length === 0 && embeddedItems.length === 0)) {
    out += `    <text page="${pageIndex}" rect="${rectStr}" name="${escapeXml(ann.id)}" color="${escapeXml(noteHex)}"${titleAttr}${opAttr}>\n`;
    out += `      <contents>${escapeXml(ann.text || '')}</contents>\n`;
    out += `    </text>\n`;
  }

  interface StrokeGroup {
    hexColor: string;
    width: number;
    opacity: number;
    isHighlight: boolean;
    strokes: StickyNoteStroke[];
  }
  const groups: StrokeGroup[] = [];
  for (const stroke of validStrokes) {
    const isHighlight = stroke.tool === 'highlighter';
    const parsed = parseXfdfColor(stroke.color || ann.textColor || '#3b2f1e', '#3b2f1e');
    const hexColor = parsed.hex ?? '#3b2f1e';
    const width = isFiniteNumber(stroke.strokeWidth) ? stroke.strokeWidth : 2;
    const rawOp = isFiniteNumber(stroke.opacity) ? stroke.opacity : (isHighlight ? 0.35 : 1);
    const effOp = Math.max(
      0,
      Math.min(1, baseOpacity * (parsed.alpha !== null && isHighlight ? parsed.alpha : rawOp * (parsed.alpha ?? 1)))
    );

    const last = groups[groups.length - 1];
    if (
      last &&
      last.hexColor === hexColor &&
      last.width === width &&
      Math.abs(last.opacity - effOp) < 0.005 &&
      last.isHighlight === isHighlight
    ) {
      last.strokes.push(stroke);
    } else {
      groups.push({ hexColor, width, opacity: effOp, isHighlight, strokes: [stroke] });
    }
  }

  groups.forEach((group, idx) => {
    const groupBox = computePointsBoundingBox(
      group.strokes.map((s) => s.points),
      group.width * 0.5,
      ann.box
    );
    const subject = group.isHighlight ? 'Sticky Note Highlight' : 'Sticky Note Ink';
    out += `    <ink page="${pageIndex}" rect="${formatPdfRect(groupBox, m)}" name="${escapeXml(`${ann.id}-ink-${idx}`)}" color="${escapeXml(group.hexColor)}" width="${group.width}" subject="${subject}"${titleAttr}${formatOpacityAttr(group.opacity)}>\n`;
    out += `      <inklist>\n`;
    for (const s of group.strokes) {
      out += `        <gesture>${formatGesturePoints(s.points, m)}</gesture>\n`;
    }
    out += `      </inklist>\n`;
    out += `    </ink>\n`;
  });

  if (depth < 2 && embeddedItems.length > 0) {
    for (const item of embeddedItems) {
      out += serializeAnnotation(item, pageIndex, doc, m, depth + 1);
    }
  }

  return out;
}

function serializeLink(
  ann: LinkAnnotation,
  pageIndex: number,
  doc: DocumentSession,
  m: PageBoxMetrics
): string {
  const rectStr = formatPdfRect(ann.box, m);
  const parsedColor = parseXfdfColor(ann.color || '#2563eb', '#2563eb');
  const hexColor = parsedColor.hex ?? '#2563eb';
  const opAttr = formatOpacityAttr((ann.opacity ?? 1) * (parsedColor.alpha ?? 1));

  let inner = '';
  if (typeof ann.label === 'string' && ann.label.trim().length > 0) {
    inner += `<contents>${escapeXml(ann.label)}</contents>`;
  }

  if (ann.targetType === 'url' && ann.url) {
    inner += `<OnActivation><Action><URI Name="${escapeXml(ann.url)}" /></Action></OnActivation>`;
  } else if (
    ann.targetType === 'page' &&
    typeof ann.targetPageIndex === 'number' &&
    Number.isInteger(ann.targetPageIndex) &&
    ann.targetPageIndex >= 0 &&
    (doc.pageCount <= 0 || ann.targetPageIndex < doc.pageCount)
  ) {
    const targetPage = ann.targetPageIndex;
    const destInfo = doc.pages?.[targetPage];
    if (destInfo && isFiniteNumber(destInfo.height) && destInfo.height > 0) {
      const destMetrics = getXfdfPageMetrics(doc, targetPage);
      const yRatio =
        typeof ann.targetOffsetYRatio === 'number' && Number.isFinite(ann.targetOffsetYRatio)
          ? Math.max(0, Math.min(1, ann.targetOffsetYRatio))
          : 0;
      const top = destMetrics.height * (1 - yRatio);
      inner += `<OnActivation><Action><GoTo><Dest><XYZ Page="${targetPage}" Left="0" Top="${top.toFixed(2)}" Zoom="0" /></Dest></GoTo></Action></OnActivation>`;
    } else {
      inner += `<OnActivation><Action><GoTo><Dest><Fit Page="${targetPage}" /></Dest></GoTo></Action></OnActivation>`;
    }
  }

  return `    <link page="${pageIndex}" rect="${rectStr}" color="${escapeXml(hexColor)}"${opAttr}>${inner}</link>\n`;
}

function serializeClosedShape(ann: ShapeAnnotation, pageIndex: number, m: PageBoxMetrics): string {
  const rectStr = formatPdfRect(ann.box, m);
  const isHighlightShape = ann.highlightMode === true;
  const isBorderless = isHighlightShape || ann.outline === false;

  const parsedStroke = parseXfdfColor(ann.strokeColor, '#000000');
  const parsedFill = parseXfdfColor(ann.fillColor, '');
  const fillHex = parsedFill.hex;
  const strokeHex = isBorderless
    ? (fillHex ?? parsedStroke.hex ?? '#fef08a')
    : (parsedStroke.hex ?? '#000000');
  const width = isBorderless ? 0 : (isFiniteNumber(ann.strokeWidth) ? ann.strokeWidth : 2);
  const fillAttr = fillHex ? ` interior-color="${escapeXml(fillHex)}"` : '';
  const subjectAttr = isHighlightShape ? ` subject="Highlight"` : '';

  const baseOpacity = isFiniteNumber(ann.opacity) ? ann.opacity : 1;
  const fillOpacity = isFiniteNumber(ann.fillOpacity) ? ann.fillOpacity : 1;
  const colorAlpha = isBorderless && parsedFill.alpha !== null ? parsedFill.alpha : 1;
  const shapeOpAttr = formatOpacityAttr(baseOpacity * fillOpacity * colorAlpha);

  if (ann.type === 'rectangle' || ann.type === 'ellipse') {
    const tag = ann.type === 'rectangle' ? 'square' : 'circle';
    return `    <${tag} page="${pageIndex}" rect="${rectStr}" color="${escapeXml(strokeHex)}" width="${width}"${fillAttr}${subjectAttr}${shapeOpAttr} />\n`;
  }

  if ((ann.type === 'polygon' || ann.type === 'freeform-shape') && Array.isArray(ann.points) && ann.points.length >= 3) {
    const vertices = ann.points.map((p) => formatPdfPoint(p, m)).join(';');
    return (
      `    <polygon page="${pageIndex}" rect="${rectStr}" color="${escapeXml(strokeHex)}" width="${width}"${fillAttr}${subjectAttr}${shapeOpAttr}>\n` +
      `      <vertices>${vertices}</vertices>\n` +
      `    </polygon>\n`
    );
  }

  return '';
}

function serializeAnnotation(
  ann: Annotation,
  pageIndex: number,
  doc: DocumentSession,
  m: PageBoxMetrics,
  depth: number
): string {
  if (!ann?.box) return '';
  const rectStr = formatPdfRect(ann.box, m);
  const baseOpacity = isFiniteNumber(ann.opacity) ? ann.opacity : 1;
  const opAttr = formatOpacityAttr(baseOpacity);

  if (ann.type === 'pen' && Array.isArray(ann.points) && ann.points.length > 0) {
    const parsed = parseXfdfColor(ann.color, '#000000');
    const hexColor = parsed.hex ?? '#000000';
    return (
      `    <ink page="${pageIndex}" rect="${rectStr}" color="${escapeXml(hexColor)}" width="${ann.strokeWidth}"${formatOpacityAttr(baseOpacity * (parsed.alpha ?? 1))}>\n` +
      `      <inklist>\n` +
      `        <gesture>${formatGesturePoints(ann.points, m)}</gesture>\n` +
      `      </inklist>\n` +
      `    </ink>\n`
    );
  }

  if (ann.type === 'highlighter') {
    return serializeHighlighter(ann, pageIndex, m);
  }

  if (
    ann.type === 'rectangle' ||
    ann.type === 'ellipse' ||
    ann.type === 'polygon' ||
    ann.type === 'freeform-shape'
  ) {
    return serializeClosedShape(ann, pageIndex, m);
  }

  if ((ann.type === 'line' || ann.type === 'arrow') && Array.isArray(ann.points) && ann.points.length >= 2) {
    const p0 = ann.points[0];
    const p1 = ann.points[ann.points.length - 1];
    const parsed = parseXfdfColor(ann.strokeColor, '#000000');
    const hexColor = parsed.hex ?? '#000000';
    const headAttr = ann.type === 'arrow' || ann.arrowEnd ? ` tail="ClosedArrow"` : '';
    const startAttr = ann.arrowStart ? ` head="ClosedArrow"` : '';
    return `    <line page="${pageIndex}" rect="${rectStr}" start="${formatPdfPoint(p0, m)}" end="${formatPdfPoint(p1, m)}" color="${escapeXml(hexColor)}" width="${ann.strokeWidth}"${startAttr}${headAttr}${formatOpacityAttr(baseOpacity * (parsed.alpha ?? 1))} />\n`;
  }

  if (ann.type === 'text') {
    const parsed = parseXfdfColor(ann.color, '#111827');
    return (
      `    <freetext page="${pageIndex}" rect="${rectStr}" color="${escapeXml(parsed.hex ?? '#111827')}"${opAttr}>\n` +
      `      <contents>${escapeXml(ann.text || '')}</contents>\n` +
      `    </freetext>\n`
    );
  }

  if (ann.type === 'sticky-note') {
    return serializeStickyNote(ann, pageIndex, doc, m, depth);
  }

  if (ann.type === 'stamp') {
    return `    <stamp page="${pageIndex}" rect="${rectStr}" subject="${escapeXml(ann.presetKey || 'Custom')}"${opAttr} />\n`;
  }

  if (ann.type === 'link') {
    return serializeLink(ann, pageIndex, doc, m);
  }

  if (ann.type === 'latex') {
    const parsed = parseXfdfColor(ann.color || '#111827', '#111827');
    return (
      `    <freetext page="${pageIndex}" rect="${rectStr}" color="${escapeXml(parsed.hex ?? '#111827')}" subject="LaTeX"${opAttr}>\n` +
      `      <contents>${escapeXml(ann.latex || '')}</contents>\n` +
      `    </freetext>\n`
    );
  }

  if (ann.type === 'signature' && Array.isArray(ann.points) && ann.points.length > 0) {
    const validPaths = ann.points.filter((pts) => Array.isArray(pts) && pts.length > 0);
    if (validPaths.length > 0) {
      const parsed = parseXfdfColor(ann.color || '#111827', '#111827');
      const gestures = validPaths.map((p) => `        <gesture>${formatGesturePoints(p, m)}</gesture>\n`).join('');
      return (
        `    <ink page="${pageIndex}" rect="${rectStr}" color="${escapeXml(parsed.hex ?? '#111827')}" width="2" subject="Signature"${opAttr}>\n` +
        `      <inklist>\n` +
        gestures +
        `      </inklist>\n` +
        `    </ink>\n`
      );
    }
  }

  return '';
}

export function exportDocumentToXfdf(doc: DocumentSession): string {
  let xfdf = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  xfdf += `<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n`;
  xfdf += `  <annots>\n`;

  const pageEntries = Object.entries(doc.annotations || {})
    .map(([k, list]) => [parseInt(k, 10), list] as const)
    .filter(([pageIndex, list]) => Number.isInteger(pageIndex) && pageIndex >= 0 && Array.isArray(list))
    .sort((a, b) => a[0] - b[0]);

  for (const [pageIndex, annotations] of pageEntries) {
    const metrics = getXfdfPageMetrics(doc, pageIndex);
    for (const ann of annotations as Annotation[]) {
      xfdf += serializeAnnotation(ann, pageIndex, doc, metrics, 0);
    }
  }

  xfdf += `  </annots>\n`;
  xfdf += `</xfdf>\n`;
  return xfdf;
}
