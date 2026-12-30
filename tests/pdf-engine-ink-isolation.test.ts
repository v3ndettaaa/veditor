import { describe, expect, it, vi } from 'vitest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import {
  HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES,
  HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES,
  PDFEngine,
} from '../src/core/pdf-engine';
import { encodePdfText } from '../src/core/pdf-hex';
import { syncNativeAnnotations } from '../src/core/native-annotations';
import { syncNativeInkAnnotations } from '../src/core/native-ink';
import { indexPdfForDisplay } from '../src/io/pdf-incremental';
import { PDFExporter } from '../src/io/export-pdf';
import type {
  Annotation,
  DocumentSession,
  HighlighterAnnotation,
  PenAnnotation,
  StickyNoteAnnotation,
} from '../src/core/types';

function makeHandwrittenStickyNote(
  id: string,
  pageIndex: number,
  pointCount: number,
  boxX: number
): StickyNoteAnnotation {
  const strokeCount = Math.max(1, Math.ceil(pointCount / 500));
  const perStroke = Math.ceil(pointCount / strokeCount);
  const strokes = Array.from({ length: strokeCount }, (_, sIdx) => {
    const start = sIdx * perStroke;
    const count = Math.min(perStroke, pointCount - start);
    return {
      id: `${id}_s_${sIdx}`,
      color: '#1e293b',
      strokeWidth: 2,
      opacity: 1,
      points: Array.from({ length: count }, (_, pIdx) => ({
        x: boxX + 12 + ((start + pIdx) % 160),
        y: 120 + 28 + (((start + pIdx) * 7) % 140),
        pressure: 0.5,
      })),
    };
  });

  return {
    id,
    pageIndex,
    layerId: 'default',
    type: 'sticky-note',
    box: { x: boxX, y: 120, width: 200, height: 200 },
    text: `Synthetic handwritten note ${id}`,
    author: 'Tester',
    color: '#fef08a',
    textColor: '#1e293b',
    fontFamily: 'Helvetica',
    fontSize: 14,
    textAlign: 'left',
    collapsed: true,
    opacity: 1,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    strokes,
  };
}

function makePenStroke(id: string, pageIndex: number): PenAnnotation {
  return {
    id,
    pageIndex,
    layerId: 'default',
    type: 'pen',
    box: { x: 80, y: 200, width: 120, height: 40 },
    points: [
      { x: 80, y: 200, pressure: 0.5 },
      { x: 140, y: 225, pressure: 0.5 },
      { x: 200, y: 240, pressure: 0.5 },
    ],
    color: '#1d4ed8',
    strokeWidth: 3,
    opacity: 1,
    createdAt: 1700000000100,
    updatedAt: 1700000000100,
  };
}

function makeChiselHighlighter(id: string, pageIndex: number): HighlighterAnnotation {
  return {
    id,
    pageIndex,
    layerId: 'default',
    type: 'highlighter',
    box: { x: 90, y: 300, width: 160, height: 24 },
    points: [
      { x: 90, y: 300, pressure: 0.5 },
      { x: 170, y: 312, pressure: 0.5 },
      { x: 250, y: 324, pressure: 0.5 },
    ],
    color: '#fde047',
    strokeWidth: 16,
    opacity: 0.4,
    blendMode: 'multiply',
    tipShape: 'chisel',
    createdAt: 1700000000200,
    updatedAt: 1700000000200,
  };
}

/**
 * Replaces a sticky note's compact `/VEditorData` stream with a legacy multi-MB
 * uncompressed UTF-16BE hex string (preserving a 100% valid VEditor annotation).
 */
function rewriteNoteAsLegacyHex(pdf: PDFDocument, pageIndex: number, note: StickyNoteAnnotation): number {
  const page = pdf.getPage(pageIndex);
  const annots = page.node.Annots()!;
  const json = JSON.stringify(note);
  const hex = encodePdfText(json);
  for (let i = 0; i < annots.size(); i++) {
    const dict = annots.lookupMaybe(i, PDFDict);
    if (!dict) continue;
    const nm = dict.lookupMaybe(PDFName.of('NM'), PDFString, PDFHexString);
    if (nm?.decodeText() === note.id) {
      dict.set(PDFName.of('VEditorData'), hex);
      dict.delete(PDFName.of('VEditorChunks'));
      dict.delete(PDFName.of('VEditorChunkAPs'));
      return hex.sizeInBytes();
    }
  }
  throw new Error(`Note ${note.id} not found on page ${pageIndex}`);
}

describe('PDFEngine ink isolation across all PDF sizes and indexing fallbacks', () => {
  it.each([
    { label: 'compact <25 MiB PDF', padBytes: 0 },
    { label: '34 MiB PDF (>25 MiB range transport, <40 MiB heavy threshold)', padBytes: 28 * 1024 * 1024 },
  ])(
    'uses indexed display + ink deltas without stalling or extra full copies on $label with compact chunks, legacy multi-MB hex note, and ink on the same page',
    async ({ padBytes }) => {
      const pdf = await PDFDocument.create();
      const page0 = pdf.addPage([600, 800]);
      page0.drawText('Page 0 content', { x: 40, y: 740, size: 12 });
      const page1 = pdf.addPage([600, 800]);
      page1.drawText('Page 1 with notes and ink', { x: 40, y: 740, size: 12 });

      // 4 compact chunked sticky notes (>= 256 KiB JSON -> FlateDecode VEditorData + VEditorChunks)
      // + 1 legacy multi-MB uncompressed UTF-16BE hex sticky note on the SAME page as ink!
      const compactNotes = [
        makeHandwrittenStickyNote('compact-note-1', 1, 10500, 40),
        makeHandwrittenStickyNote('compact-note-2', 1, 10500, 100),
        makeHandwrittenStickyNote('compact-note-3', 1, 10500, 160),
        makeHandwrittenStickyNote('compact-note-4', 1, 10500, 220),
      ];
      const legacyNote = makeHandwrittenStickyNote('legacy-multi-mb-note', 1, 22000, 280);
      const allNotes = [...compactNotes, legacyNote];

      await syncNativeAnnotations(pdf, { 1: allNotes });

      // Verify compact notes genuinely used chunked stream storage before converting legacyNote to hex
      const annotsBeforeHex = page1.node.Annots()!;
      let compactChunkedCount = 0;
      for (let i = 0; i < annotsBeforeHex.size(); i++) {
        const d = annotsBeforeHex.lookupMaybe(i, PDFDict);
        if (!d) continue;
        const vData = pdf.context.lookup(d.get(PDFName.of('VEditorData')));
        const vChunks = pdf.context.lookup(d.get(PDFName.of('VEditorChunks')));
        if (vData instanceof PDFRawStream && vChunks instanceof PDFArray && vChunks.size() > 0) {
          compactChunkedCount++;
        }
      }
      expect(compactChunkedCount).toBe(5);

      const legacyHexBytes = rewriteNoteAsLegacyHex(pdf, 1, legacyNote);
      expect(legacyHexBytes).toBeGreaterThan(2.5 * 1024 * 1024);

      // Add VEditor pen + chisel highlighter on the same page
      const pen = makePenStroke('veditor-pen-1', 1);
      const highlighter = makeChiselHighlighter('veditor-hl-1', 1);
      syncNativeInkAnnotations(pdf, { 1: [pen, highlighter] });

      // Also add a foreign multi-path /Ink annotation WITHOUT /NM and a /Link on the same page
      const foreignInkRef = pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Ink',
          Rect: [50, 400, 180, 480],
          C: [0.8, 0.1, 0.1],
          BS: { W: 2, S: 'S' },
          InkList: [
            [60, 420, 120, 450],
            [70, 460, 160, 470],
          ],
        })
      );
      const linkRef = pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [40, 720, 160, 745],
          A: { S: 'URI', URI: PDFString.of('https://example.org') },
        })
      );
      const curAnnots = page1.node.Annots()!;
      curAnnots.push(foreignInkRef);
      curAnnots.push(linkRef);

      if (padBytes > 0) {
        pdf.context.register(pdf.context.stream(new Uint8Array(padBytes)));
      }

      const bytes = await pdf.save({ useObjectStreams: false });
      if (padBytes > 0) {
        expect(bytes.byteLength).toBeGreaterThan(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES);
        expect(bytes.byteLength).toBeLessThan(HEAVY_PDFLIB_SKIP_GENERIC_ANNOTS_BYTES);
      } else {
        expect(bytes.byteLength).toBeLessThan(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES);
      }

      const loadSpy = vi.spyOn(PDFDocument, 'load');
      const saveSpy = vi.spyOn(PDFDocument.prototype, 'save');
      const engine = new PDFEngine();
      try {
        const startedAt = performance.now();
        await engine.loadFromBytes(bytes, 'mixed-notes-and-ink');
        const prefetched = engine['prefetched'].get(bytes);
        expect(prefetched).toBeDefined();
        expect(prefetched!.importedNative).toHaveLength(5);
        expect(prefetched!.inkDelta?.byteLength ?? 0).toBeGreaterThan(0);
        expect(prefetched!.inkSource).toBeUndefined();

        const extracted = await engine.extractNativeAnnotations(bytes, undefined, true);
        const elapsedMs = performance.now() - startedAt;

        // Must stay fast and avoid full PDFDocument.load / PDFDocument.save rewrites
        expect(elapsedMs).toBeLessThan(15_000);
        expect(loadSpy).not.toHaveBeenCalled();
        expect(saveSpy).not.toHaveBeenCalled();

        // Verify all 5 sticky notes (4 compact + 1 legacy multi-MB) survived intact
        const importedNotes = extracted
          .filter((e) => e.annotation.type === 'sticky-note')
          .map((e) => e.annotation as StickyNoteAnnotation);
        expect(importedNotes).toHaveLength(5);
        const importedLegacy = importedNotes.find((n) => n.id === legacyNote.id);
        expect(importedLegacy).toBeDefined();
        expect(importedLegacy!.strokes.reduce((sum, s) => sum + s.points.length, 0)).toBe(22000);

        // Verify all ink strokes + metadata + foreign ref/name mapping
        const expectedForeignBase = `${foreignInkRef.objectNumber}R`;
        const importedInk = extracted.filter((e) => e.annotation.type === 'pen' || e.annotation.type === 'highlighter');
        expect(importedInk.map((e) => e.annotation.id).sort()).toEqual(
          ['veditor-pen-1', 'veditor-hl-1', `${expectedForeignBase}#0`, `${expectedForeignBase}#1`].sort()
        );
        expect(importedInk.every((e) => e.pageIndex === 1)).toBe(true);
        const importedHl = importedInk.find((e) => e.annotation.id === 'veditor-hl-1')!.annotation as HighlighterAnnotation;
        expect(importedHl.type).toBe('highlighter');
        expect(importedHl.tipShape).toBe('chisel');

        // Display copy must keep /Link while hiding imported notes + ink
        const displayPage = await engine['_pdfDoc']!.getPage(2);
        expect((await displayPage.getAnnotations({ intent: 'display' })).map((a: any) => a.subtype)).toEqual(['Link']);

        // Roundtrip save + reopen check (compact storage + ink preservation, no duplicate strokes)
        const session: DocumentSession = {
          id: 'roundtrip-doc',
          name: 'roundtrip.pdf',
          fileData: bytes,
          pageCount: 2,
          pages: [
            { pageIndex: 0, pageNumber: 1, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 },
            { pageIndex: 1, pageNumber: 2, width: 600, height: 800, originalWidth: 600, originalHeight: 800, rotation: 0 },
          ],
          bookmarks: [],
          annotations: { 1: extracted.map((e) => e.annotation) },
          importedAnnotationIds: extracted.map((e) => e.annotation.id),
          layers: {},
          activePageIndex: 1,
          createdAt: 1,
          lastModifiedAt: 2,
        };
        const exporter = new PDFExporter();
        const resavedBytes = await exporter.exportPDF({ document: session, flatten: false, dpi: 150 });
        const engine2 = new PDFEngine();
        try {
          await engine2.loadFromBytes(resavedBytes, 'roundtrip-reopen');
          const reopened = await engine2.extractNativeAnnotations(resavedBytes, undefined, true);
          const reopenedNotes = reopened.filter((e) => e.annotation.type === 'sticky-note');
          const reopenedInk = reopened.filter((e) => e.annotation.type === 'pen' || e.annotation.type === 'highlighter');
          expect(reopenedNotes).toHaveLength(5);
          expect(reopenedInk.map((e) => e.annotation.id).sort()).toEqual(
            ['veditor-pen-1', 'veditor-hl-1', `${expectedForeignBase}#0`, `${expectedForeignBase}#1`].sort()
          );
        } finally {
          engine2.destroy();
        }
      } finally {
        engine.destroy();
        loadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    },
    30_000
  );

  it('falls back to a tiny ink-only PDF preserving ref/name mapping and rotated/cropped coordinates when indexing is unavailable', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([600, 800]);
    const page1 = pdf.addPage([600, 800]);
    page1.node.set(PDFName.of('MediaBox'), pdf.context.obj([0, 0, 600, 800]));
    page1.node.set(PDFName.of('CropBox'), pdf.context.obj([20, 40, 580, 760]));
    page1.node.set(PDFName.of('Rotate'), PDFNumber.of(90));

    // Legacy multi-MB hex note on page 1
    const legacyNote = makeHandwrittenStickyNote('fallback-legacy-note', 1, 16000, 50);
    await syncNativeAnnotations(pdf, { 1: [legacyNote] });
    const legacyHexBytes = rewriteNoteAsLegacyHex(pdf, 1, legacyNote);
    expect(legacyHexBytes).toBeGreaterThan(2 * 1024 * 1024);

    // Add VEditor pen + highlighter and a foreign /Ink without /NM on page 1
    const pen = makePenStroke('fallback-pen', 1);
    const hl = makeChiselHighlighter('fallback-hl', 1);
    syncNativeInkAnnotations(pdf, { 1: [pen, hl] });

    const foreignInkRef = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Ink',
        Rect: [100, 200, 260, 340],
        C: [0.1, 0.5, 0.2],
        BS: { W: 3, S: 'S' },
        InkList: [[120, 220, 240, 320]],
      })
    );
    // Add an external /FreeText (without /VEditorData) so indexPdfForDisplay returns null
    const externalFreeTextRef = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'FreeText',
        NM: PDFString.of('ext-freetext'),
        Rect: [60, 600, 220, 640],
        Contents: PDFString.of('External FreeText'),
        DA: PDFString.of('/Helv 14 Tf 0 g'),
        BS: { W: 0 },
      })
    );
    const annots = page1.node.Annots()!;
    annots.push(foreignInkRef);
    annots.push(externalFreeTextRef);

    const bytes = await pdf.save({ useObjectStreams: false });
    // Confirm indexing is genuinely unavailable for this PDF
    expect(await indexPdfForDisplay(bytes)).toBeNull();

    const saveSizes: number[] = [];
    const origSave = PDFDocument.prototype.save;
    const saveSpy = vi.spyOn(PDFDocument.prototype, 'save').mockImplementation(async function (
      this: PDFDocument,
      options?: any
    ) {
      const out = await origSave.call(this, options);
      saveSizes.push(out.byteLength);
      return out;
    });

    const engine = new PDFEngine();
    try {
      await engine.loadFromBytes(bytes, 'fallback-doc');
      const prefetched = engine['prefetched'].get(bytes);
      expect(prefetched).toBeDefined();
      expect(prefetched!.inkDelta).toBeUndefined();
      expect(prefetched!.inkSource).toBeDefined();
      // Synthetic ink-only PDF must be tiny (never a second multi-MB serialized copy)
      expect(prefetched!.inkSource!.bytes.byteLength).toBeLessThan(16 * 1024);
      expect(prefetched!.inkSource!.pageMap).toEqual([1]);

      // One tiny ink-only save (< 16 KiB) + one stripped display save; never two multi-MB saves
      const largeSaves = saveSizes.filter((sz) => sz > 512 * 1024);
      expect(largeSaves).toHaveLength(1);

      const extracted = await engine.extractNativeAnnotations(bytes, undefined, true);
      const expectedForeignId = `${foreignInkRef.objectNumber}R`;
      const importedInk = extracted.filter((e) => e.annotation.type === 'pen' || e.annotation.type === 'highlighter');
      expect(importedInk.map((e) => e.annotation.id).sort()).toEqual(
        ['fallback-pen', 'fallback-hl', expectedForeignId].sort()
      );
      expect(importedInk.every((e) => e.pageIndex === 1)).toBe(true);

      // Verify rotated + cropped viewport coordinate fidelity against original pen points
      const importedPen = importedInk.find((e) => e.annotation.id === 'fallback-pen')!.annotation as PenAnnotation;
      expect(importedPen.points).toHaveLength(pen.points.length);
      for (let i = 0; i < pen.points.length; i++) {
        expect(importedPen.points[i].x).toBeCloseTo(pen.points[i].x, 1);
        expect(importedPen.points[i].y).toBeCloseTo(pen.points[i].y, 1);
      }

      const importedHl = importedInk.find((e) => e.annotation.id === 'fallback-hl')!.annotation as HighlighterAnnotation;
      expect(importedHl.tipShape).toBe('chisel');

      // Verify note + external FreeText were also imported
      expect(extracted.some((e) => e.annotation.id === legacyNote.id && e.annotation.type === 'sticky-note')).toBe(true);
      expect(extracted.some((e) => e.annotation.id === 'ext-freetext' && e.annotation.type === 'text')).toBe(true);

      // Roundtrip ink sync: foreign ink ref ID matches so saving does not duplicate it
      const reopenedForSync = await PDFDocument.load(bytes, { updateMetadata: false });
      const knownIds = new Set(extracted.map((e) => e.annotation.id));
      syncNativeInkAnnotations(
        reopenedForSync,
        { 1: importedInk.map((e) => e.annotation) },
        knownIds
      );
      const remainingInkCount = reopenedForSync
        .getPage(1)
        .node.Annots()!
        .asArray()
        .filter((item) => {
          const d = reopenedForSync.context.lookup(item);
          return d instanceof PDFDict && d.get(PDFName.of('Subtype')) === PDFName.of('Ink');
        }).length;
      expect(remainingInkCount).toBe(3);
    } finally {
      engine.destroy();
      saveSpy.mockRestore();
    }
  }, 30_000);

  it('bypasses unstripped heavy hex annotations remaining on an ink page even when indexing succeeds', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const pen = makePenStroke('ink-with-heavy-hex', 0);
    syncNativeInkAnnotations(pdf, { 0: [pen] });

    // Add a non-VEditor annotation with a multi-MB hex string on the same page as ink
    const heavyHex = PDFHexString.of('41'.repeat(1_200_000));
    const foreignHeavyAnnot = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [10, 10, 40, 40],
        Contents: heavyHex,
      })
    );
    page.node.Annots()!.push(foreignHeavyAnnot);

    const bytes = await pdf.save({ useObjectStreams: false });
    expect(await indexPdfForDisplay(bytes)).not.toBeNull();

    const engine = new PDFEngine();
    try {
      await engine.loadFromBytes(bytes, 'heavy-hex-doc');
      const prefetched = engine['prefetched'].get(bytes);
      expect(prefetched).toBeDefined();
      expect(prefetched!.inkSource).toBeDefined();
      expect(prefetched!.inkSource!.bytes.byteLength).toBeLessThan(16 * 1024);

      const extracted = await engine.extractNativeAnnotations(bytes, undefined, true);
      expect(extracted).toMatchObject([{ pageIndex: 0, annotation: { id: 'ink-with-heavy-hex', type: 'pen' } }]);
    } finally {
      engine.destroy();
    }
  }, 20_000);

  it('avoids extra ink-only serialization on common fallback paths when ink is not on a stripped/heavy page', async () => {
    const pdf = await PDFDocument.create();
    const page0 = pdf.addPage([600, 800]);
    const page1 = pdf.addPage([600, 800]);

    // External FreeText on page 0 forces fallback (indexPdfForDisplay returns null),
    // while ink lives cleanly on page 1 with no stripped notes or heavy hex.
    const externalFreeTextRef = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'FreeText',
        NM: PDFString.of('ext-page0-text'),
        Rect: [40, 700, 220, 740],
        Contents: PDFString.of('Page 0 text'),
        DA: PDFString.of('/Helv 14 Tf 0 g'),
        BS: { W: 0 },
      })
    );
    page0.node.set(PDFName.of('Annots'), pdf.context.obj([externalFreeTextRef]));
    syncNativeInkAnnotations(pdf, { 1: [makePenStroke('clean-page1-ink', 1)] });

    const bytes = await pdf.save({ useObjectStreams: false });
    expect(await indexPdfForDisplay(bytes)).toBeNull();

    const saveSpy = vi.spyOn(PDFDocument.prototype, 'save');
    const engine = new PDFEngine();
    try {
      await engine.loadFromBytes(bytes, 'clean-fallback-doc');
      const prefetched = engine['prefetched'].get(bytes);
      expect(prefetched).toBeDefined();
      expect(prefetched!.inkSource).toBeUndefined();
      // Only 1 save (strippedRenderBytes for display), zero extra ink-only serialization
      expect(saveSpy).toHaveBeenCalledTimes(1);

      const extracted = await engine.extractNativeAnnotations(bytes, undefined, true);
      expect(extracted.map((e) => e.annotation.id).sort()).toEqual(['clean-page1-ink', 'ext-page0-text']);
    } finally {
      engine.destroy();
      saveSpy.mockRestore();
    }
  });

  it('handles direct extractNativeAnnotations(bytes) without prior loadFromBytes on both indexed and fallback PDFs', async () => {
    const buildPdf = async (includeExternalFreeText: boolean) => {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([600, 800]);
      const note = makeHandwrittenStickyNote('direct-legacy-note', 0, 14000, 60);
      await syncNativeAnnotations(pdf, { 0: [note] });
      rewriteNoteAsLegacyHex(pdf, 0, note);
      syncNativeInkAnnotations(pdf, { 0: [makePenStroke('direct-pen', 0)] });
      const foreignInkRef = pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Ink',
          Rect: [80, 100, 160, 180],
          C: [0, 0, 0],
          BS: { W: 2, S: 'S' },
          InkList: [[90, 110, 150, 170]],
        })
      );
      page.node.Annots()!.push(foreignInkRef);
      if (includeExternalFreeText) {
        page.node.Annots()!.push(
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'FreeText',
              NM: PDFString.of('direct-ext-text'),
              Rect: [20, 700, 160, 740],
              Contents: PDFString.of('Direct fallback'),
              DA: PDFString.of('/Helv 12 Tf 0 g'),
              BS: { W: 0 },
            })
          )
        );
      }
      return { bytes: await pdf.save({ useObjectStreams: false }), foreignId: `${foreignInkRef.objectNumber}R` };
    };

    for (const includeExternalFreeText of [false, true]) {
      const { bytes, foreignId } = await buildPdf(includeExternalFreeText);
      const engine = new PDFEngine();
      try {
        const extracted = await engine.extractNativeAnnotations(bytes);
        const ids = extracted.map((e) => e.annotation.id);
        expect(ids).toContain('direct-legacy-note');
        expect(ids).toContain('direct-pen');
        expect(ids).toContain(foreignId);
        if (includeExternalFreeText) {
          expect(ids).toContain('direct-ext-text');
        }
      } finally {
        engine.destroy();
      }
    }
  }, 30_000);
});
