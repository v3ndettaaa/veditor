import { describe, expect, it } from 'vitest';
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
  decodePDFRawStream,
} from 'pdf-lib';
import {
  AnnotationModelLimitError,
  COMPACT_STORAGE_THRESHOLD_CHARS,
  MAX_ANNOTATION_TOTAL_POINTS,
  decodePdfRawStreamBounded,
  decodeStoredAnnotationModel,
  isAnnotationModelLimitError,
} from '../src/core/native-annotation-model';
import {
  importAndStripNativeAnnotations,
  importNativeAnnotations,
  syncNativeAnnotations,
} from '../src/core/native-annotations';
import { encodePdfText } from '../src/core/pdf-hex';
import {
  buildIncrementalPdfUpdate,
  indexPdfForDisplay,
  materializeDocumentBytes,
} from '../src/io/pdf-incremental';
import { pdfExporter } from '../src/io/export-pdf';
import type {
  Annotation,
  DocumentSession,
  Point,
  ShapeAnnotation,
  StickyNoteAnnotation,
  StickyNoteStroke,
  TextAnnotation,
} from '../src/core/types';

const key = PDFName.of;

function makeDocSession(
  bytes: Uint8Array,
  pageCount: number,
  annotations: Record<number, Annotation[]> = {},
  importedAnnotationIds: string[] = []
): DocumentSession {
  return {
    id: 'large-note-test-doc',
    name: 'large-note.pdf',
    fileData: bytes,
    pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => ({
      pageIndex: i,
      pageNumber: i + 1,
      width: 612,
      height: 792,
      originalWidth: 612,
      originalHeight: 792,
      rotation: 0,
    })),
    bookmarks: [],
    userBookmarks: [],
    annotations,
    importedAnnotationIds,
    layers: {},
    activePageIndex: 0,
    createdAt: 1,
    lastSavedAt: 1,
    lastModifiedAt: 2,
  };
}

function concatBytes(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const out = new Uint8Array(base.byteLength + delta.byteLength);
  out.set(base, 0);
  out.set(delta, base.byteLength);
  return out;
}

function makeStroke(
  id: string,
  pointCount: number,
  seed = 0,
  mode: 'const-pressure' | 'var-pressure' | 'no-pressure' | 'with-time' = 'const-pressure'
): StickyNoteStroke {
  const points: Point[] = new Array(pointCount);
  for (let i = 0; i < pointCount; i++) {
    const x = Number((60.125 + ((i + seed) % 240) * 1.13).toFixed(3));
    const y = Number((120.25 + Math.floor((i + seed) / 240) * 2.37 + (i % 5) * 0.19).toFixed(3));
    if (mode === 'const-pressure') {
      points[i] = { x, y, pressure: 0.5 };
    } else if (mode === 'var-pressure') {
      points[i] = { x, y, pressure: Number((0.2 + (i % 10) * 0.07).toFixed(2)) };
    } else if (mode === 'no-pressure') {
      points[i] = { x, y };
    } else {
      points[i] = { x, y, pressure: 0.65, time: 1700000000000 + i * 4 };
    }
  }
  return {
    id,
    color: '#1e3a8a',
    strokeWidth: 2,
    opacity: 1,
    points: points as StickyNoteStroke['points'],
  };
}

function makeStickyNote(
  id: string,
  pageIndex: number,
  strokes: StickyNoteStroke[],
  overrides: Partial<StickyNoteAnnotation> = {}
): StickyNoteAnnotation {
  return {
    id,
    type: 'sticky-note',
    pageIndex,
    layerId: 'default',
    box: { x: 48, y: 80, width: 320, height: 260 },
    text: 'Handwritten note',
    author: 'Tester',
    color: '#fef08a',
    textColor: '#3b2f1e',
    fontFamily: 'Helvetica',
    fontSize: 14,
    textAlign: 'left',
    collapsed: false,
    strokes,
    opacity: 1,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function buildLegacyHexStickyAnnot(
  pdfDoc: PDFDocument,
  pageIndex: number,
  ann: StickyNoteAnnotation
): PDFRef {
  const ctx = pdfDoc.context;
  const page = pdfDoc.getPage(pageIndex);
  const apStream = ctx.flateStream('q Q', {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [48, 452, 368, 712],
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: ctx.obj({}),
  });
  const dict = ctx.obj({
    Type: 'Annot',
    Subtype: 'FreeText',
    NM: PDFHexString.fromText(ann.id),
    VEditorNative: PDFNumber.of(1),
    VEditorData: encodePdfText(JSON.stringify(ann)),
    Rect: [48, 452, 368, 712],
    Contents: encodePdfText(ann.text),
    CA: PDFNumber.of(ann.opacity),
    P: page.ref,
    F: PDFNumber.of(4),
    C: [1, 0.94, 0.54],
    BS: { W: 1, S: 'S' },
    AP: { N: ctx.register(apStream) },
  });
  return ctx.register(dict);
}

describe('P0/P1 large annotation codec, incremental chunking, sparse pages, xref depth & fail-closed limits', () => {
  it('reads >4M-char legacy hex sticky notes, coalesces duplicates, indexes for display, and upgrades losslessly to compact chunked storage', async () => {
    // 69,000 points with timestamps/pressure reliably exceeds 4,000,000 JSON chars (~4.27M chars, >17 MiB legacy hex).
    const strokes: StickyNoteStroke[] = [];
    for (let s = 0; s < 230; s++) {
      strokes.push(makeStroke(`legacy-s-${s}`, 300, s * 17, 'with-time'));
    }
    const legacyNote = makeStickyNote('legacy-huge-note', 0, strokes);
    const legacyJsonLen = JSON.stringify(legacyNote).length;
    expect(legacyJsonLen).toBeGreaterThan(4_000_000);

    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    basePdf.addPage([612, 792]);
    const ref1 = buildLegacyHexStickyAnnot(basePdf, 0, legacyNote);
    // Add an identical duplicate copy (simulating the pre-fix failure mode that appended duplicates)
    const ref2 = buildLegacyHexStickyAnnot(basePdf, 0, legacyNote);
    basePdf.getPage(0).node.set(key('Annots'), basePdf.context.obj([ref1, ref2]));
    const legacyBytes = await basePdf.save({ useObjectStreams: false });

    // 1. Standard full load decodes >4M legacy note and coalesces the identical duplicate.
    const reloaded = await PDFDocument.load(legacyBytes, { updateMetadata: false });
    const imported = importNativeAnnotations(reloaded);
    expect(imported).toHaveLength(1);
    expect(imported[0].annotation.id).toBe('legacy-huge-note');
    expect(imported[0].annotation).toEqual(legacyNote);

    // 2. Display indexer parses >16 MiB legacy object and strips it cleanly.
    const indexed = await indexPdfForDisplay(legacyBytes);
    expect(indexed).not.toBeNull();
    const { importedNative, nativeStripped } = importAndStripNativeAnnotations(indexed!.doc);
    expect(nativeStripped).toBe(true);
    expect(importedNative).toHaveLength(1);
    expect(importedNative[0].annotation).toEqual(legacyNote);

    // 3. Editing the legacy huge note triggers legacy-bloat-reclaim fallback on incremental path.
    const editedNote: StickyNoteAnnotation = {
      ...legacyNote,
      strokes: [...legacyNote.strokes, makeStroke('added-after-legacy', 30, 9999, 'const-pressure')],
      updatedAt: 3000,
    };
    const incSession = makeDocSession(
      legacyBytes,
      2,
      { 0: [editedNote] },
      ['legacy-huge-note']
    );
    const incRes = await buildIncrementalPdfUpdate({
      document: incSession,
      previousAnnotations: { 0: [legacyNote] },
    });
    expect(incRes).toBeNull();

    // 4. Full save upgrades to compact chunked storage, shrinks size dramatically, and round-trips losslessly.
    const upgradedBytes = await pdfExporter.exportPDF({
      document: incSession,
      flatten: false,
      dpi: 150,
    });
    expect(upgradedBytes.byteLength).toBeLessThan(legacyBytes.byteLength / 4);

    const upgradedDoc = await PDFDocument.load(upgradedBytes, { updateMetadata: false });
    const upgradedAnnots = importNativeAnnotations(upgradedDoc);
    expect(upgradedAnnots).toHaveLength(1);
    expect(upgradedAnnots[0].annotation).toEqual(editedNote);

    // Verify upgraded dict uses compact indirect streams + chunk APs, NOT legacy inline hex.
    const annotRef = upgradedDoc.getPage(0).node.Annots()!.get(0);
    const annotDict = upgradedDoc.context.lookup(annotRef, PDFDict);
    expect(annotDict.get(key('VEditorData'))).toBeInstanceOf(PDFRef);
    expect(upgradedDoc.context.lookup(annotDict.get(key('VEditorData')))).toBeInstanceOf(PDFRawStream);
    expect(upgradedDoc.context.lookup(annotDict.get(key('VEditorChunks')))).toBeInstanceOf(PDFArray);
    expect(upgradedDoc.context.lookup(annotDict.get(key('VEditorChunkAPs')))).toBeInstanceOf(PDFArray);
  }, 30_000);

  it('stores small annotations as legacy hex, large non-sticky models as compact streams, and large sticky notes with lossless multi-format chunking', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);

    const smallText: TextAnnotation = {
      id: 'small-text',
      type: 'text',
      pageIndex: 0,
      layerId: 'default',
      box: { x: 40, y: 40, width: 200, height: 40 },
      text: 'Small legacy-compatible note',
      fontFamily: 'Helvetica',
      fontSize: 12,
      textAlign: 'left',
      color: '#111827',
      opacity: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const bigTextBody = 'A'.repeat(COMPACT_STORAGE_THRESHOLD_CHARS + 8192);
    const largeText: TextAnnotation = {
      ...smallText,
      id: 'large-compact-text',
      text: bigTextBody,
    };

    // Large sticky note combining all point encodings + a giant single stroke (>2000 pts) split across chunks
    const mixedStrokes: StickyNoteStroke[] = [
      makeStroke('s-const', 1800, 1, 'const-pressure'),
      makeStroke('s-var', 1800, 2, 'var-pressure'),
      makeStroke('s-nopr', 1800, 3, 'no-pressure'),
      makeStroke('s-time', 1800, 4, 'with-time'),
      makeStroke('s-giant', 4500, 5, 'const-pressure'),
    ];
    const largeSticky = makeStickyNote('large-mixed-sticky', 0, mixedStrokes, { opacity: 0.9 });

    await syncNativeAnnotations(doc, { 0: [smallText, largeText, largeSticky] });
    const bytes = await doc.save({ useObjectStreams: false });

    // Verify storage formats
    const reopened = await PDFDocument.load(bytes, { updateMetadata: false });
    const annotsArr = reopened.getPage(0).node.Annots()!;
    const byId = new Map<string, PDFDict>();
    for (let i = 0; i < annotsArr.size(); i++) {
      const d = reopened.context.lookup(annotsArr.get(i), PDFDict);
      const nm = (reopened.context.lookup(d.get(key('NM'))) as PDFHexString | PDFString).decodeText();
      byId.set(nm, d);
    }

    expect(byId.get('small-text')!.get(key('VEditorData'))).toBeInstanceOf(PDFHexString);
    expect(reopened.context.lookup(byId.get('large-compact-text')!.get(key('VEditorData')))).toBeInstanceOf(PDFRawStream);
    expect(reopened.context.lookup(byId.get('large-mixed-sticky')!.get(key('VEditorData')))).toBeInstanceOf(PDFRawStream);
    expect(reopened.context.lookup(byId.get('large-mixed-sticky')!.get(key('VEditorChunks')))).toBeInstanceOf(PDFArray);

    // Outer /AP /N of expanded chunked sticky note should invoke chunk Form XObjects via Do
    const apDict = reopened.context.lookup(byId.get('large-mixed-sticky')!.get(key('AP')), PDFDict);
    const apStream = reopened.context.lookup(apDict.get(key('N'))) as PDFRawStream;
    const apContent = new TextDecoder().decode(decodePDFRawStream(apStream).decode());
    expect(apContent).toContain('/C0 Do');

    // Exact lossless round-trip
    const imported = importNativeAnnotations(reopened);
    expect(imported).toHaveLength(3);
    expect(imported.find((e) => e.annotation.id === 'small-text')?.annotation).toEqual(smallText);
    expect(imported.find((e) => e.annotation.id === 'large-compact-text')?.annotation).toEqual(largeText);
    expect(imported.find((e) => e.annotation.id === 'large-mixed-sticky')?.annotation).toEqual(largeSticky);

    // Verify display indexer hydrates compact-model + sticky-chunked manifests/chunks
    const indexed = await indexPdfForDisplay(bytes);
    expect(indexed).not.toBeNull();
    const displayImported = importNativeAnnotations(indexed!.doc);
    expect(displayImported).toHaveLength(3);
    expect(displayImported.find((e) => e.annotation.id === 'large-mixed-sticky')?.annotation).toEqual(largeSticky);
  });

  it('reuses immutable chunks and chunk APs across repeated incremental saves and bounds cumulative growth via full-rewrite fallback', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    basePdf.addPage([612, 792]);
    basePdf.addPage([612, 792]);

    // Build an initial ~15,000-point chunked sticky note on page 0
    const initialStrokes: StickyNoteStroke[] = [];
    for (let s = 0; s < 30; s++) {
      initialStrokes.push(makeStroke(`init-s-${s}`, 500, s * 31, 'const-pressure'));
    }
    let currentNote = makeStickyNote('chunked-note-1', 0, initialStrokes);
    await syncNativeAnnotations(basePdf, { 0: [currentNote] });
    const baseBytes = await basePdf.save({ useObjectStreams: false });

    const baseLoaded = await PDFDocument.load(baseBytes, { updateMetadata: false });
    const baseDict = baseLoaded.context.lookup(baseLoaded.getPage(0).node.Annots()!.get(0), PDFDict);
    const initialChunkRefs = (baseLoaded.context.lookup(baseDict.get(key('VEditorChunks'))) as PDFArray)
      .asArray()
      .map((r) => r.toString());
    const initialApRefs = (baseLoaded.context.lookup(baseDict.get(key('VEditorChunkAPs'))) as PDFArray)
      .asArray()
      .map((r) => r.toString());
    expect(initialChunkRefs.length).toBeGreaterThanOrEqual(5);
    expect(initialApRefs.length).toBe(initialChunkRefs.length);

    const session = makeDocSession(baseBytes, 3, { 0: [currentNote] }, ['chunked-note-1']);
    const deltaSizes: number[] = [];

    for (let step = 1; step <= 4; step++) {
      const prevAnnotations = structuredClone(session.annotations);
      currentNote = {
        ...currentNote,
        strokes: [...currentNote.strokes, makeStroke(`inc-step-${step}`, 30, step * 1000, 'const-pressure')],
        updatedAt: 2000 + step * 100,
      };
      session.annotations[0] = [currentNote];

      const res = await buildIncrementalPdfUpdate({
        document: session,
        previousAnnotations: prevAnnotations,
      });
      expect(res).not.toBeNull();
      deltaSizes.push(res!.deltaBytes.byteLength);
      session.incrementalDeltas = [...(session.incrementalDeltas ?? []), res!.deltaBytes];
    }

    // Each 30-point incremental edit should be tiny (< 32 KiB) instead of repeating the whole note!
    for (const sz of deltaSizes) {
      expect(sz).toBeGreaterThan(0);
      expect(sz).toBeLessThan(32 * 1024);
    }

    const combinedBytes = materializeDocumentBytes(structuredClone(session));
    const reloaded = await PDFDocument.load(combinedBytes, { updateMetadata: false });
    const imported = importNativeAnnotations(reloaded);
    expect(imported).toHaveLength(1);
    expect(imported[0].annotation).toEqual(currentNote);

    // Earlier immutable chunk data refs and chunk AP refs must have been reused untouched!
    const finalDict = reloaded.context.lookup(reloaded.getPage(0).node.Annots()!.get(0), PDFDict);
    const finalChunkRefs = (reloaded.context.lookup(finalDict.get(key('VEditorChunks'))) as PDFArray)
      .asArray()
      .map((r) => r.toString());
    const finalApRefs = (reloaded.context.lookup(finalDict.get(key('VEditorChunkAPs'))) as PDFArray)
      .asArray()
      .map((r) => r.toString());
    for (let i = 0; i < initialChunkRefs.length - 1; i++) {
      expect(finalChunkRefs[i]).toBe(initialChunkRefs[i]);
      expect(finalApRefs[i]).toBe(initialApRefs[i]);
    }

    // Cumulative growth cap must trigger safe full-rewrite fallback (`null`).
    const prevBeforeCap = structuredClone(session.annotations);
    currentNote = {
      ...currentNote,
      strokes: [...currentNote.strokes, makeStroke('cap-trigger', 30, 90000)],
      updatedAt: 9999,
    };
    session.annotations[0] = [currentNote];
    const cappedRes = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prevBeforeCap,
      maxIncrementalGrowthBytes: 4096,
    });
    expect(cappedRes).toBeNull();

    // Revision limit must also trigger safe full-rewrite fallback (`null`).
    const revLimitedRes = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prevBeforeCap,
      maxIncrementalRevisions: 4,
    });
    expect(revLimitedRes).toBeNull();

    // Full rewrite succeeds, prunes unreachable objects, and round-trips losslessly.
    const compactedBytes = await pdfExporter.exportPDF({
      document: session,
      flatten: false,
      dpi: 150,
    });
    expect(compactedBytes.byteLength).toBeLessThan(combinedBytes.byteLength);
    const compactedDoc = await PDFDocument.load(compactedBytes, { updateMetadata: false });
    expect(importNativeAnnotations(compactedDoc)[0].annotation).toEqual(currentNote);
  });

  it('handles sparse dirty pages incrementally without storing wrong pageIndex values', async () => {
    const basePdf = await PDFDocument.create();
    for (let i = 0; i < 4; i++) {
      basePdf.addPage([612, 792]).drawText(`Page ${i + 1}`, { x: 40, y: 740, size: 12 });
    }
    const baseBytes = await basePdf.save({ useObjectStreams: false });

    const page2Note = makeStickyNote('sparse-page-2-note', 2, [makeStroke('sp-1', 120, 7)]);
    const page2Shape: ShapeAnnotation = {
      id: 'sparse-page-2-rect',
      type: 'rectangle',
      pageIndex: 2,
      layerId: 'default',
      box: { x: 100, y: 120, width: 140, height: 80 },
      strokeColor: '#dc2626',
      strokeStyle: 'solid',
      strokeWidth: 2,
      opacity: 1,
      createdAt: 10,
      updatedAt: 10,
    };

    const session = makeDocSession(baseBytes, 4, { 2: [page2Note, page2Shape] });
    const res1 = await buildIncrementalPdfUpdate({ document: session });
    expect(res1).not.toBeNull();
    expect(res1!.deltaBytes.byteLength).toBeGreaterThan(0);

    session.incrementalDeltas = [res1!.deltaBytes];
    session.importedAnnotationIds = ['sparse-page-2-note', 'sparse-page-2-rect'];

    const after1 = concatBytes(baseBytes, res1!.deltaBytes);
    const doc1 = await PDFDocument.load(after1, { updateMetadata: false });
    const imported1 = importNativeAnnotations(doc1);
    expect(imported1).toHaveLength(2);
    expect(imported1.every((item) => item.pageIndex === 2 && item.annotation.pageIndex === 2)).toBe(true);

    // Inspect raw stored VEditorData directly to confirm stored pageIndex is literally 2 (never remapped to 0)
    const p2Annots = doc1.getPage(2).node.Annots()!;
    for (let i = 0; i < p2Annots.size(); i++) {
      const dict = doc1.context.lookup(p2Annots.get(i), PDFDict);
      const rawModel = decodeStoredAnnotationModel(dict).data as { pageIndex: number };
      expect(rawModel.pageIndex).toBe(2);
    }

    // Second incremental edit touching sparse pages 1 and 3 simultaneously
    const prevAnnotations = structuredClone(session.annotations);
    const page1Text: TextAnnotation = {
      id: 'sparse-page-1-text',
      type: 'text',
      pageIndex: 1,
      layerId: 'default',
      box: { x: 50, y: 50, width: 160, height: 32 },
      text: 'Sparse page 1',
      fontFamily: 'Helvetica',
      fontSize: 12,
      textAlign: 'left',
      color: '#000000',
      opacity: 1,
      createdAt: 20,
      updatedAt: 20,
    };
    const page3Note = makeStickyNote('sparse-page-3-note', 3, [makeStroke('sp-3', 50, 19)]);
    session.annotations[1] = [page1Text];
    session.annotations[3] = [page3Note];

    const res2 = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prevAnnotations,
    });
    expect(res2).not.toBeNull();
    session.incrementalDeltas.push(res2!.deltaBytes);

    const finalDoc = await PDFDocument.load(materializeDocumentBytes(structuredClone(session)), {
      updateMetadata: false,
    });
    const importedFinal = importNativeAnnotations(finalDoc);
    expect(importedFinal).toHaveLength(4);
    expect(importedFinal.find((e) => e.annotation.id === 'sparse-page-1-text')?.annotation.pageIndex).toBe(1);
    expect(importedFinal.find((e) => e.annotation.id === 'sparse-page-2-note')?.annotation.pageIndex).toBe(2);
    expect(importedFinal.find((e) => e.annotation.id === 'sparse-page-3-note')?.annotation.pageIndex).toBe(3);
  });

  it('continues incremental updates past the legacy 64 xref chain limit (70 stacked revisions)', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    const baseBytes = await basePdf.save({ useObjectStreams: false });

    const session = makeDocSession(baseBytes, 1, { 0: [] });
    for (let rev = 1; rev <= 70; rev++) {
      const prevAnnotations = structuredClone(session.annotations);
      const rect: ShapeAnnotation = {
        id: 'moving-rect',
        type: 'rectangle',
        pageIndex: 0,
        layerId: 'default',
        box: { x: 20 + rev, y: 40, width: 80, height: 40 },
        strokeColor: '#2563eb',
        strokeStyle: 'solid',
        strokeWidth: 2,
        opacity: 1,
        createdAt: 1,
        updatedAt: rev,
      };
      session.annotations[0] = [rect];
      const res = await buildIncrementalPdfUpdate({
        document: session,
        previousAnnotations: prevAnnotations,
      });
      expect(res, `Revision ${rev} should stay incremental`).not.toBeNull();
      session.incrementalDeltas = [...(session.incrementalDeltas ?? []), res!.deltaBytes];
      session.importedAnnotationIds = ['moving-rect'];
    }

    const finalBytes = materializeDocumentBytes(structuredClone(session));
    const reloaded = await PDFDocument.load(finalBytes, { updateMetadata: false });
    const imported = importNativeAnnotations(reloaded);
    expect(imported).toHaveLength(1);
    expect(imported[0].annotation.box.x).toBe(90);
  }, 20_000);

  it('fails closed with AnnotationModelLimitError across sync, incremental save, full export, and bounded stream decode', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    const baseBytes = await basePdf.save({ useObjectStreams: false });

    // Oversized sticky note exceeding MAX_ANNOTATION_TOTAL_POINTS (600,000 points)
    const oversizedStrokes: StickyNoteStroke[] = [];
    const perStroke = 5000;
    const strokeCount = Math.floor(MAX_ANNOTATION_TOTAL_POINTS / perStroke) + 1;
    for (let s = 0; s < strokeCount; s++) {
      oversizedStrokes.push(makeStroke(`over-${s}`, perStroke, s, 'const-pressure'));
    }
    const oversizedNote = makeStickyNote('oversized-note', 0, oversizedStrokes);

    // 1. syncNativeAnnotations fails closed without mutating pdfDoc
    const docForSync = await PDFDocument.load(baseBytes, { updateMetadata: false });
    let syncErr: unknown;
    try {
      await syncNativeAnnotations(docForSync, { 0: [oversizedNote] });
    } catch (err) {
      syncErr = err;
    }
    expect(isAnnotationModelLimitError(syncErr)).toBe(true);
    expect(syncErr).toBeInstanceOf(AnnotationModelLimitError);
    expect(docForSync.getPage(0).node.Annots()).toBeUndefined();

    // 2. buildIncrementalPdfUpdate rethrows AnnotationModelLimitError (does not swallow into null)
    const session = makeDocSession(baseBytes, 1, { 0: [oversizedNote] });
    await expect(buildIncrementalPdfUpdate({ document: session })).rejects.toThrow(
      AnnotationModelLimitError
    );

    // 3. pdfExporter.exportPDF (main-thread path) fails closed without baking to composite
    await expect(
      pdfExporter.exportPDF({
        document: session,
        flatten: false,
        dpi: 150,
      })
    ).rejects.toThrow(AnnotationModelLimitError);

    // 4. decodePdfRawStreamBounded rejects over-budget decompressed streams immediately
    const streamDoc = await PDFDocument.create();
    const bigPayload = new Uint8Array(64 * 1024).fill(65);
    const compressed = streamDoc.context.flateStream(bigPayload) as unknown as PDFRawStream;
    expect(() => decodePdfRawStreamBounded(compressed, 4096)).toThrow(AnnotationModelLimitError);
  });

  it('supports XRefStream PDFs with sparse chunked sticky notes and collapsed/expanded transitions', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    basePdf.addPage([612, 792]);
    basePdf.addPage([612, 792]);

    const strokes: StickyNoteStroke[] = [];
    for (let s = 0; s < 25; s++) {
      strokes.push(makeStroke(`xrs-${s}`, 450, s * 13, 'var-pressure'));
    }
    const expandedNote = makeStickyNote('xref-stream-sticky', 2, strokes, { collapsed: false });
    await syncNativeAnnotations(basePdf, { 2: [expandedNote] });
    const baseBytes = await basePdf.save({ useObjectStreams: true });

    // Collapse the note via incremental update on sparse page 2
    const collapsedNote: StickyNoteAnnotation = { ...expandedNote, collapsed: true, updatedAt: 4000 };
    const session = makeDocSession(baseBytes, 3, { 2: [collapsedNote] }, ['xref-stream-sticky']);
    const inc1 = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: { 2: [expandedNote] },
    });
    expect(inc1).not.toBeNull();
    session.incrementalDeltas = [inc1!.deltaBytes];

    const collapsedBytes = materializeDocumentBytes(structuredClone(session));
    const collapsedDoc = await PDFDocument.load(collapsedBytes, { updateMetadata: false });
    const collapsedDict = collapsedDoc.context.lookup(collapsedDoc.getPage(2).node.Annots()!.get(0), PDFDict);
    expect(collapsedDict.get(key('VEditorChunkAPs'))).toBeUndefined();
    expect(importNativeAnnotations(collapsedDoc)[0].annotation).toEqual(collapsedNote);

    // Re-expand and add a stroke incrementally on sparse page 2
    const reExpandedNote: StickyNoteAnnotation = {
      ...collapsedNote,
      collapsed: false,
      strokes: [...collapsedNote.strokes, makeStroke('xrs-new', 40, 777, 'const-pressure')],
      updatedAt: 5000,
    };
    const prev2 = structuredClone(session.annotations);
    session.annotations[2] = [reExpandedNote];
    const inc2 = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prev2,
    });
    expect(inc2).not.toBeNull();
    session.incrementalDeltas.push(inc2!.deltaBytes);

    const finalBytes = materializeDocumentBytes(structuredClone(session));
    const indexed = await indexPdfForDisplay(finalBytes);
    expect(indexed).not.toBeNull();
    const displayImported = importNativeAnnotations(indexed!.doc);
    expect(displayImported).toHaveLength(1);
    expect(displayImported[0].pageIndex).toBe(2);
    expect(displayImported[0].annotation).toEqual(reExpandedNote);
  });
});
