import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFPage, PDFStream } from 'pdf-lib';
import { screenPointToPdf, type PageBoxMetrics } from './pdf-flatten';
import type { LatexAnnotation } from './types';

/** Remove only editable formula content. Flattened formulas belong to the base PDF. */
export function removeFormulaStreams(doc: PDFDocument, page: PDFPage, visualsOnly = false): boolean {
  const key = PDFName.of('Contents');
  const raw = page.node.get(key);
  if (!raw) return false;
  const contents = doc.context.lookup(raw);
  const items = contents instanceof PDFArray ? contents.asArray() : [raw];
  const kept = items.filter(item => {
    const stream = doc.context.lookup(item);
    if (!(stream instanceof PDFStream)) return true;
    const marked = (name: string) => stream.dict.lookupMaybe(PDFName.of(name), PDFNumber)?.asNumber() === 1;
    return marked('VEditorFlattened') || !(marked('VEditorFormula') || (!visualsOnly && marked('VEditorLatexText')));
  });
  if (kept.length === items.length) return false;
  if (kept.length) page.node.set(key, doc.context.obj(kept));
  else page.node.delete(key);
  return true;
}

export function formulaMatrix(ann: LatexAnnotation, metrics: PageBoxMetrics) {
  const { x, y, width, height } = ann.box;
  const [cx, cy] = screenPointToPdf({ x: x + width / 2, y: y + height / 2 }, metrics);
  const angle = metrics.pageRot * Math.PI / 180 - (ann.rotation || 0);
  const a = Math.cos(angle), b = Math.sin(angle);
  const tx = cx - a * width / 2 + b * height / 2;
  const ty = cy - b * width / 2 - a * height / 2;
  return [a, b, -b, a, tx, ty].map(n => n.toFixed(7)).join(' ');
}

export async function drawFormula(doc: PDFDocument, page: PDFPage, ann: LatexAnnotation, metrics: PageBoxMetrics, flattened: boolean) {
  const { width, height } = ann.box;
  const ops = ['q', formulaMatrix(ann, metrics) + ' cm'];
  if (ann.opacity < 1) {
    const state = page.node.newExtGState('Formula', doc.context.obj({ ca: ann.opacity }));
    ops.push(`${state} gs`);
  }
  const { formulaPaths } = await import('./latex-vector');
  try {
    ops.push(formulaPaths(ann));
  } catch (error) {
    // Preserve KaTeX-only commands at original resolution, without canvas downsampling.
    if (!ann.pngDataUrl) throw error;
    const png = await doc.embedPng(ann.pngDataUrl);
    const image = page.node.newXObject('Formula', png.ref);
    ops.push(`${width} 0 0 ${height} 0 0 cm`, `${image} Do`);
  }
  ops.push('Q', '');
  const stream = doc.context.flateStream(ops.join('\n'), flattened ? {} : { VEditorFormula: 1 });
  page.node.addContentStream(doc.context.register(stream));
}
