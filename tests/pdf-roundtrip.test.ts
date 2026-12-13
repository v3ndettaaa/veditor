import { describe, expect, it } from 'vitest';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, decodePDFRawStream,
} from 'pdf-lib';
import { LATEX_PRESET_TEMPLATES } from '../src/core/latex-renderer';
import { inkNamesByReference } from '../src/core/native-ink';
import { PDFExporter } from '../src/io/export-pdf';
import type { Annotation, DocumentSession, LatexAnnotation, PenAnnotation } from '../src/core/types';

const name = PDFName.of;
const exporter = new PDFExporter();
const base = {
  pageIndex: 0, layerId: 'default', opacity: 1, createdAt: 1, updatedAt: 1, color: '#111827',
};
const formulas: LatexAnnotation[] = LATEX_PRESET_TEMPLATES.map(({ latex }, index) => ({
  ...base, id: 'formula-' + index, type: 'latex', latex, fontSize: 22, displayMode: true,
  box: { x: 30, y: 30 + index * 110, width: 340, height: 100 },
}));
const dots: PenAnnotation[] = Array.from({ length: 10 }, (_, i) => {
  const x = 50 + i * 30, y = 500;
  return { ...base, id: 'dot-' + i, type: 'pen', strokeWidth: 6,
    box: { x, y, width: 1, height: 1 },
    points: Array.from({ length: 1 + i % 3 }, () => ({ x, y, pressure: 0.5 })) };
});

function session(fileData: Uint8Array, items: Annotation[]): DocumentSession {
  return { id: 'roundtrip', name: 'test.pdf', fileData, pageCount: 1, pages: [], bookmarks: [],
    annotations: { 0: items }, layers: {}, activePageIndex: 0, createdAt: 1, lastModifiedAt: 1 };
}

function contents(doc: PDFDocument) {
  const streams = doc.getPage(0).node.Contents()!;
  const items = streams instanceof PDFArray ? streams.asArray() : [streams];
  return items.map(item => doc.context.lookup(item) as PDFRawStream)
    .map(stream => new TextDecoder().decode(decodePDFRawStream(stream).decode())).join('\n');
}

describe('PDF save integrity', () => {
  it.each([false, true])('exports vector math and copyable source, flatten=%s', async flatten => {
    const source = await PDFDocument.create();
    source.addPage([400, 550]);
    const document = session(await source.save(), [...formulas, ...dots]);
    const bytes = await exporter.exportPDF({ document, dpi: 72, flatten });
    const output = await PDFDocument.load(bytes);
    const ops = contents(output);
    expect(ops).toContain(' re f');
    expect(ops).toContain(' m\n');
    expect(ops).toContain(' c\n');
    for (const { latex } of formulas) {
      expect(ops).toContain('/ActualText ' + PDFHexString.fromText(latex).toString());
    }
    expect(ops.match(/\/ActualText/g)).toHaveLength(formulas.length);
    expect(output.context.enumerateIndirectObjects().filter(([, obj]) =>
      obj instanceof PDFRawStream && obj.dict.get(name('Subtype')) === name('Image'))).toHaveLength(0);
    if (!flatten) {
      expect([...inkNamesByReference(output).values()]).toEqual(dots.map(d => d.id));
      for (const ref of output.getPage(0).node.Annots()!.asArray()) {
        const ap = output.context.lookup(ref, PDFDict).lookup(name('AP'), PDFDict).lookup(name('N')) as PDFRawStream;
        expect(new TextDecoder().decode(decodePDFRawStream(ap).decode())).toContain(' c\nf');
      }
    }
    const reopened = session(bytes, flatten ? [] : [...formulas, ...dots]);
    const saved = await exporter.exportPDF({ document: reopened, dpi: 150, flatten: false });
    expect(contents(await PDFDocument.load(saved)).match(/\/ActualText/g)).toHaveLength(formulas.length);
  }, 20000);

  it.each([false, true])('keeps unimported native annotations, flatten=%s', async flatten => {
    const source = await PDFDocument.create();
    const page = source.addPage([400, 550]);
    const entries = [
      { Subtype: 'FreeText', Contents: PDFString.of('Original'), DA: PDFString.of('/Helv 12 Tf 0 g') },
      { Subtype: 'Ink', InkList: [[15, 20, 35, 40], [20, 35, 30, 45]] },
      { Subtype: 'Square', C: [1, 0, 0] },
      { Subtype: 'Text', Contents: PDFString.of('Comment') },
    ].map((item, i) => source.context.obj({ Type: 'Annot', Rect: [10, 10, 100, 100], NM: PDFString.of('other-' + i), ...item }));
    page.node.set(name('Annots'), source.context.obj(entries.map(d => source.context.register(d))));
    const document = session(await source.save(), [dots[0]]);
    const bytes = await exporter.exportPDF({ document, dpi: 150, flatten });
    const output = await PDFDocument.load(bytes);
    const annots = output.getPage(0).node.Annots()!;
    entries.forEach((entry, i) => expect(annots.lookup(i, PDFDict).toString()).toBe(entry.toString()));
  });
});

it('recovers missing formula state but respects an explicit deletion', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 550]);
  const original = session(await pdf.save(), [formulas[0]]);
  const bytes = await exporter.exportPDF({ document: original, flatten: false, dpi: 150 });
  const partial = session(bytes, []);
  const recovered = await exporter.exportPDF({ document: partial, flatten: false, dpi: 150 });
  expect(contents(await PDFDocument.load(recovered))).toContain('/ActualText');
  partial.importedAnnotationIds = [formulas[0].id];
  const deleted = await exporter.exportPDF({ document: partial, flatten: false, dpi: 150 });
  const result = await PDFDocument.load(deleted);
  expect(result.catalog.has(name('VEditorState'))).toBe(false);
  expect(result.getPage(0).node.Contents()).toBeUndefined();
});

it('replaces an imported multi-path ink annotation once, including a deleted path', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([400, 550]);
  const ink = pdf.context.obj({ Type: 'Annot', Subtype: 'Ink', NM: PDFString.of('foreign'),
    InkList: [[15, 20, 35, 40], [20, 35, 30, 45]], Rect: [10, 10, 100, 100] });
  page.node.set(name('Annots'), pdf.context.obj([pdf.context.register(ink)]));
  const document = session(await pdf.save(), [{ ...dots[0], id: 'foreign#1' }]);
  document.importedAnnotationIds = ['foreign#0', 'foreign#1'];
  const bytes = await exporter.exportPDF({ document, flatten: false, dpi: 150 });
  expect([...inkNamesByReference(await PDFDocument.load(bytes)).values()]).toEqual(['foreign#1']);
});
