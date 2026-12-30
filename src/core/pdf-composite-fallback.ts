/**
 * DOM-free PDF appearance fallback for composite annotations (signatures,
 * custom image stamps, and measurements).
 *
 * When a browser pre-rendered PNG stamp is unavailable (e.g., direct worker
 * invocation, headless/Node export, or composite items recovered from
 * `VEditorState`), this module synthesizes a standards-compliant `/Stamp`
 * annotation (`VEditorComposite = 1`) directly with PDF vector operators and
 * embedded PNG/JPEG XObjects so external PDF readers display signatures,
 * custom stamps, and measurements reliably on both normal and tinted pages.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFHexString,
  PDFImage,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import {
  computeUnionScreenBounds,
  screenPointToPdf,
  screenRectToPdfRect,
  type PageBoxMetrics,
} from './pdf-flatten';
import { parseColorAlpha, parseColorRgb } from './native-ink';
import { computeCompositeHash } from '../io/pdf-export-shared';
import type {
  Annotation,
  MeasurementAnnotation,
  Point,
  SignatureAnnotation,
  StampAnnotation,
} from './types';

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Number(n.toFixed(4)).toString();
}

function rotatePointScreen(pt: Point, cx: number, cy: number, angleRad: number): Point {
  if (!angleRad) return pt;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const dx = pt.x - cx;
  const dy = pt.y - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

function emitSmoothPolyline(
  points: Point[],
  metrics: PageBoxMetrics,
  cx: number,
  cy: number,
  rot: number
): string {
  if (points.length === 0) return '';
  const toPdf = (pt: Point) => {
    const sp = rot ? rotatePointScreen(pt, cx, cy, rot) : pt;
    return screenPointToPdf(sp, metrics);
  };
  if (points.length === 1) {
    const [x, y] = toPdf(points[0]);
    return `${fmt(x)} ${fmt(y)} m\n${fmt(x + 0.1)} ${fmt(y)} l\n`;
  }
  const [x0, y0] = toPdf(points[0]);
  let ops = `${fmt(x0)} ${fmt(y0)} m\n`;
  if (points.length === 2) {
    const [x1, y1] = toPdf(points[1]);
    return ops + `${fmt(x1)} ${fmt(y1)} l\n`;
  }
  for (let i = 1; i < points.length - 1; i++) {
    const mid: Point = {
      x: (points[i].x + points[i + 1].x) / 2,
      y: (points[i].y + points[i + 1].y) / 2,
    };
    const [cpX, cpY] = toPdf(points[i]);
    const [endX, endY] = toPdf(mid);
    // Approximate quadratic curve using cubic Bezier control points
    const prev = i === 1 ? points[0] : {
      x: (points[i - 1].x + points[i].x) / 2,
      y: (points[i - 1].y + points[i].y) / 2,
    };
    const [prevX, prevY] = toPdf(prev);
    const c1x = prevX + (2 / 3) * (cpX - prevX);
    const c1y = prevY + (2 / 3) * (cpY - prevY);
    const c2x = endX + (2 / 3) * (cpX - endX);
    const c2y = endY + (2 / 3) * (cpY - endY);
    ops += `${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(endX)} ${fmt(endY)} c\n`;
  }
  const [lastX, lastY] = toPdf(points[points.length - 1]);
  ops += `${fmt(lastX)} ${fmt(lastY)} l\n`;
  return ops;
}

function emitCirclePath(cx: number, cy: number, r: number): string {
  const k = 0.5522847498 * r;
  return (
    `${fmt(cx + r)} ${fmt(cy)} m\n` +
    `${fmt(cx + r)} ${fmt(cy + k)} ${fmt(cx + k)} ${fmt(cy + r)} ${fmt(cx)} ${fmt(cy + r)} c\n` +
    `${fmt(cx - k)} ${fmt(cy + r)} ${fmt(cx - r)} ${fmt(cy + k)} ${fmt(cx - r)} ${fmt(cy)} c\n` +
    `${fmt(cx - r)} ${fmt(cy - k)} ${fmt(cx - k)} ${fmt(cy - r)} ${fmt(cx)} ${fmt(cy - r)} c\n` +
    `${fmt(cx + k)} ${fmt(cy - r)} ${fmt(cx + r)} ${fmt(cy - k)} ${fmt(cx + r)} ${fmt(cy)} c\n` +
    `h\n`
  );
}

function decodeBase64DataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const base64 = match[2].replace(/\s+/g, '');
  let bytes: Uint8Array;
  if (typeof Buffer !== 'undefined') {
    bytes = new Uint8Array(Buffer.from(base64, 'base64'));
  } else if (typeof atob === 'function') {
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
  } else {
    return null;
  }
  return bytes.byteLength > 0 ? { mime, bytes } : null;
}

async function embedDataUrlImage(pdfDoc: PDFDocument, dataUrl: string): Promise<PDFImage | null> {
  const decoded = decodeBase64DataUrl(dataUrl);
  if (!decoded) return null;
  try {
    if (decoded.mime === 'image/png') {
      return await pdfDoc.embedPng(decoded.bytes);
    }
    return await pdfDoc.embedJpg(decoded.bytes);
  } catch {
    return null;
  }
}

function isWinAnsiSafe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp < 0x20 || (cp > 0x7e && cp !== 0xb0 && cp !== 0xb2)) return false;
  }
  return true;
}

/**
 * Embeds a DOM-free vector/image `/Stamp` annotation (`VEditorComposite = 1`)
 * for signatures, custom image stamps, and measurements on `pdfPage`.
 * Returns `true` if a composite stamp annotation was created/updated.
 */
export async function embedVectorCompositeStampOnPage(
  pdfDoc: PDFDocument,
  pdfPage: PDFPage,
  pageIndexForName: number,
  compositeAnns: Annotation[],
  metrics: PageBoxMetrics,
  dpi: number,
  getUnicodeFontBytes?: (() => Promise<Uint8Array>) | null
): Promise<boolean> {
  if (compositeAnns.length === 0) return false;

  const compHash = computeCompositeHash(compositeAnns, metrics.pageRot, dpi || 150);
  const existingAnnots = pdfPage.node.Annots();
  let existingCompRef: any = null;
  let existingCompHash: string | undefined;
  const keptAnnots: any[] = [];

  if (existingAnnots instanceof PDFArray) {
    for (let k = 0; k < existingAnnots.size(); k++) {
      const rawItem = existingAnnots.get(k);
      const d = pdfDoc.context.lookup(rawItem);
      if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1) {
        existingCompRef = rawItem;
        existingCompHash = d.lookupMaybe(PDFName.of('VEditorCompositeHash'), PDFString)?.decodeText();
        continue;
      }
      keptAnnots.push(rawItem);
    }
  }

  if (existingCompRef && existingCompHash === compHash) {
    return false;
  }

  const cropRect = computeUnionScreenBounds(compositeAnns, metrics.screenWidth, metrics.screenHeight);
  if (!cropRect) return false;
  const pdfRect = screenRectToPdfRect(cropRect, metrics);

  const extGStates: Record<string, any> = {};
  const gsCache = new Map<string, string>();
  const getGsName = (strokeAlpha: number, fillAlpha: number): string => {
    const caS = Math.max(0.01, Math.min(1, Math.round(strokeAlpha * 1000) / 1000));
    const caF = Math.max(0.01, Math.min(1, Math.round(fillAlpha * 1000) / 1000));
    const key = `${caS}|${caF}`;
    let name = gsCache.get(key);
    if (!name) {
      name = `GS${gsCache.size}`;
      gsCache.set(key, name);
      extGStates[name] = {
        Type: 'ExtGState',
        CA: PDFNumber.of(caS),
        ca: PDFNumber.of(caF),
      };
    }
    return name;
  };

  const xObjects: Record<string, any> = {};
  let imgCounter = 0;
  const fonts: Record<string, any> = {};
  let stdFont: PDFFont | null = null;
  let uniFont: PDFFont | null | undefined = undefined;

  const ensureStdFont = async (): Promise<{ font: PDFFont; key: string }> => {
    if (!stdFont) {
      stdFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
      fonts.F0 = stdFont.ref;
    }
    return { font: stdFont, key: 'F0' };
  };

  const ensureUniFont = async (): Promise<{ font: PDFFont; key: string } | null> => {
    if (uniFont === undefined) {
      if (!getUnicodeFontBytes) {
        uniFont = null;
      } else {
        try {
          const bytes = await getUnicodeFontBytes();
          pdfDoc.registerFontkit(fontkit);
          uniFont = await pdfDoc.embedFont(bytes, { subset: true, features: { rlig: false, liga: false } });
          fonts.F1 = uniFont.ref;
        } catch {
          uniFont = null;
        }
      }
    }
    return uniFont ? { font: uniFont, key: 'F1' } : null;
  };

  let ops = '';

  const drawMeasurementBadge = async (
    screenCenter: Point,
    label: string,
    alpha: number
  ): Promise<void> => {
    if (!label) return;
    const fontSize = 10;
    let activeFont: PDFFont;
    let fontKey: string;
    let renderText = label;

    if (isWinAnsiSafe(label)) {
      const f = await ensureStdFont();
      activeFont = f.font;
      fontKey = f.key;
    } else {
      const uf = await ensureUniFont();
      if (uf) {
        activeFont = uf.font;
        fontKey = uf.key;
      } else {
        const f = await ensureStdFont();
        activeFont = f.font;
        fontKey = f.key;
        renderText = label.replace(/[^\x20-\x7e\xb0\xb2]/g, '?');
      }
    }

    let encoded: string;
    let textW: number;
    try {
      encoded = activeFont.encodeText(renderText).toString();
      textW = activeFont.widthOfTextAtSize(renderText, fontSize);
    } catch {
      return;
    }

    const padX = 5;
    const padY = 3;
    const badgeW = textW + padX * 2;
    const badgeH = fontSize + padY * 2;
    const [cx, cy] = screenPointToPdf(screenCenter, metrics);
    const bx = cx - badgeW / 2;
    const by = cy - badgeH / 2;
    const gs = getGsName(alpha, alpha * 0.92);

    ops += `q\n/${gs} gs\n0.06 0.09 0.16 rg\n${fmt(bx)} ${fmt(by)} ${fmt(badgeW)} ${fmt(badgeH)} re f\n`;
    ops += `BT\n1 1 1 rg\n/${fontKey} ${fmt(fontSize)} Tf\n1 0 0 1 ${fmt(bx + padX)} ${fmt(by + padY + 1.5)} Tm\n${encoded} Tj\nET\nQ\n`;
  };

  for (const ann of compositeAnns) {
    const baseOpacity = Math.max(0.01, Math.min(1, ann.opacity ?? 1));
    const rot = ann.rotation || 0;
    const b = ann.box || { x: 0, y: 0, width: 0, height: 0 };
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;

    if (ann.type === 'signature') {
      const sig = ann as SignatureAnnotation;
      const strokes = sig.points || [];
      if (strokes.length > 0) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const stroke of strokes) {
          for (const pt of stroke) {
            if (pt.x < minX) minX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y > maxY) maxY = pt.y;
          }
        }
        if (Number.isFinite(minX)) {
          const internalW = Math.max(1, maxX - minX);
          const internalH = Math.max(1, maxY - minY);
          const scaleX = Math.max(0.05, (b.width - 16) / internalW);
          const scaleY = Math.max(0.05, (b.height - 16) / internalH);
          const sigScale = Math.min(scaleX, scaleY);
          const [r, g, bCol] = parseColorRgb(sig.color || '#0f172a');
          const alpha = Math.max(0.01, Math.min(1, baseOpacity * (parseColorAlpha(sig.color) ?? 1)));
          const w = Math.max(0.5, 2.5 * sigScale);
          const gs = getGsName(alpha, alpha);
          ops += `q\n/${gs} gs\n1 J\n1 j\n${fmt(w)} w\n${fmt(r)} ${fmt(g)} ${fmt(bCol)} RG\n`;
          for (const stroke of strokes) {
            if (!Array.isArray(stroke) || stroke.length === 0) continue;
            const mapped = stroke.map((pt) => ({
              x: b.x + 8 + (pt.x - minX) * sigScale,
              y: b.y + 8 + (pt.y - minY) * sigScale,
            }));
            ops += emitSmoothPolyline(mapped, metrics, cx, cy, rot);
          }
          ops += `S\nQ\n`;
          continue;
        }
      }

      if (sig.pngDataUrl) {
        const embedded = await embedDataUrlImage(pdfDoc, sig.pngDataUrl);
        if (embedded) {
          const imgKey = `Im${imgCounter++}`;
          xObjects[imgKey] = embedded.ref;
          const imgPdfRect = screenRectToPdfRect(b, metrics);
          const gs = getGsName(baseOpacity, baseOpacity);
          ops += `q\n/${gs} gs\n${fmt(imgPdfRect.width)} 0 0 ${fmt(imgPdfRect.height)} ${fmt(imgPdfRect.x)} ${fmt(imgPdfRect.y)} cm\n/${imgKey} Do\nQ\n`;
        }
      }
      continue;
    }

    if (ann.type === 'stamp') {
      const stamp = ann as StampAnnotation;
      if (stamp.stampType === 'custom' && stamp.imageUrl) {
        const embedded = await embedDataUrlImage(pdfDoc, stamp.imageUrl);
        if (embedded) {
          const imgKey = `Im${imgCounter++}`;
          xObjects[imgKey] = embedded.ref;
          const scale = Math.min(
            b.width / Math.max(1, embedded.width),
            b.height / Math.max(1, embedded.height)
          );
          const dw = embedded.width * scale;
          const dh = embedded.height * scale;
          const fitBox = {
            x: b.x + (b.width - dw) / 2,
            y: b.y + (b.height - dh) / 2,
            width: dw,
            height: dh,
          };
          const imgPdfRect = screenRectToPdfRect(fitBox, metrics);
          const gs = getGsName(baseOpacity, baseOpacity);
          ops += `q\n/${gs} gs\n${fmt(imgPdfRect.width)} 0 0 ${fmt(imgPdfRect.height)} ${fmt(imgPdfRect.x)} ${fmt(imgPdfRect.y)} cm\n/${imgKey} Do\nQ\n`;
        }
      }
      continue;
    }

    if (
      ann.type === 'measure-distance' ||
      ann.type === 'measure-angle' ||
      ann.type === 'measure-area'
    ) {
      const mAnn = ann as MeasurementAnnotation;
      const pts = mAnn.points || [];
      if (pts.length < 2) continue;
      const [r, g, bCol] = parseColorRgb(mAnn.color || '#e11d48');
      const alpha = Math.max(0.01, Math.min(1, baseOpacity * (parseColorAlpha(mAnn.color) ?? 1)));
      const lw = Math.max(1, mAnn.strokeWidth || 1.75);
      const gs = getGsName(alpha, alpha);

      if (mAnn.type === 'measure-distance') {
        const p1 = screenPointToPdf(pts[0], metrics);
        const p2 = screenPointToPdf(pts[1], metrics);
        const dx = p2[0] - p1[0];
        const dy = p2[1] - p1[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = (-dy / len) * 5;
        const ny = (dx / len) * 5;

        ops += `q\n/${gs} gs\n1 J\n1 j\n${fmt(lw)} w\n${fmt(r)} ${fmt(g)} ${fmt(bCol)} RG\n`;
        ops += `${fmt(p1[0])} ${fmt(p1[1])} m\n${fmt(p2[0])} ${fmt(p2[1])} l\n`;
        ops += `${fmt(p1[0] - nx)} ${fmt(p1[1] - ny)} m\n${fmt(p1[0] + nx)} ${fmt(p1[1] + ny)} l\n`;
        ops += `${fmt(p2[0] - nx)} ${fmt(p2[1] - ny)} m\n${fmt(p2[0] + nx)} ${fmt(p2[1] + ny)} l\nS\n`;
        ops += `${fmt(r)} ${fmt(g)} ${fmt(bCol)} rg\n${emitCirclePath(p1[0], p1[1], 2.5)}${emitCirclePath(p2[0], p2[1], 2.5)}f\nQ\n`;

        const mid: Point = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 - 12 };
        await drawMeasurementBadge(mid, mAnn.label, alpha);
      } else if (mAnn.type === 'measure-angle' && pts.length >= 3) {
        const p0 = screenPointToPdf(pts[0], metrics);
        const pv = screenPointToPdf(pts[1], metrics);
        const p2 = screenPointToPdf(pts[2], metrics);

        ops += `q\n/${gs} gs\n1 J\n1 j\n${fmt(lw)} w\n${fmt(r)} ${fmt(g)} ${fmt(bCol)} RG\n`;
        ops += `${fmt(p0[0])} ${fmt(p0[1])} m\n${fmt(pv[0])} ${fmt(pv[1])} l\n${fmt(p2[0])} ${fmt(p2[1])} l\nS\n`;
        ops += `${fmt(r)} ${fmt(g)} ${fmt(bCol)} rg\n${emitCirclePath(p0[0], p0[1], 2.5)}${emitCirclePath(pv[0], pv[1], 2.5)}${emitCirclePath(p2[0], p2[1], 2.5)}f\nQ\n`;

        await drawMeasurementBadge({ x: pts[1].x, y: pts[1].y - 16 }, mAnn.label, alpha);
      } else if (mAnn.type === 'measure-area' && pts.length >= 3) {
        const pdfPts = pts.map((p) => screenPointToPdf(p, metrics));
        const gsFill = getGsName(alpha, alpha * 0.18);
        let polyPath = '';
        pdfPts.forEach(([px, py], idx) => {
          polyPath += `${fmt(px)} ${fmt(py)} ${idx === 0 ? 'm' : 'l'}\n`;
        });
        polyPath += 'h\n';

        ops += `q\n/${gsFill} gs\n${fmt(r)} ${fmt(g)} ${fmt(bCol)} rg\n${polyPath}f\nQ\n`;
        ops += `q\n/${gs} gs\n1 J\n1 j\n${fmt(lw)} w\n${fmt(r)} ${fmt(g)} ${fmt(bCol)} RG\n${polyPath}S\n`;
        ops += `${fmt(r)} ${fmt(g)} ${fmt(bCol)} rg\n`;
        for (const [px, py] of pdfPts) {
          ops += emitCirclePath(px, py, 2.5);
        }
        ops += `f\nQ\n`;

        const centroid: Point = {
          x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
          y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
        };
        await drawMeasurementBadge(centroid, mAnn.label, alpha);
      }
    }
  }

  if (!ops) return false;

  const rect = [pdfRect.x, pdfRect.y, pdfRect.x + pdfRect.width, pdfRect.y + pdfRect.height];
  const resources: Record<string, any> = {};
  if (Object.keys(extGStates).length > 0) resources.ExtGState = extGStates;
  if (Object.keys(xObjects).length > 0) resources.XObject = xObjects;
  if (Object.keys(fonts).length > 0) resources.Font = fonts;

  const formStream = pdfDoc.context.flateStream(new TextEncoder().encode(ops), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: rect,
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: resources,
  });
  const formRef = pdfDoc.context.register(formStream);
  const compDict = pdfDoc.context.obj({
    Type: 'Annot',
    Subtype: 'Stamp',
    NM: PDFHexString.fromText(`veditor-composite-${pageIndexForName}`),
    VEditorComposite: PDFNumber.of(1),
    VEditorCompositeHash: PDFString.of(compHash),
    F: PDFNumber.of(68),
    Rect: rect,
    AP: { N: formRef },
  }) as PDFDict;
  const compRef = pdfDoc.context.register(compDict);
  keptAnnots.push(compRef);
  pdfPage.node.set(PDFName.of('Annots'), pdfDoc.context.obj(keptAnnots));
  return true;
}
