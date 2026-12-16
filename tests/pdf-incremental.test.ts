import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildIncrementalPdfUpdate, materializeDocumentBytes } from '../src/io/pdf-incremental';
import { importNativeAnnotations } from '../src/core/native-annotations';
import { extractNativeInkMetaMap, inkNamesByReference } from '../src/core/native-ink';
import { encryptAndSavePdfDocument } from '../src/core/pdf-encrypt';
import type { Annotation, DocumentSession, HighlighterAnnotation, PenAnnotation } from '../src/core/types';

function makeDocSession(bytes: Uint8Array, pageCount: number, annotations: Record<number, Annotation[]> = {}): DocumentSession {
  return {
    id: 'inc-test-doc',
    name: 'test.pdf',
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

describe('ISO 32000-1 incremental PDF updater', () => {
  it('updates a classic-xref PDF incrementally with pen, chisel highlighter, shape, link, bookmark, and rotation and passes pdf-lib + pdfjs-dist verification', async () => {
    const basePdf = await PDFDocument.create();
    const p1 = basePdf.addPage([612, 792]);
    p1.drawText('Page One Readable Text', { x: 60, y: 700, size: 16 });
    const p2 = basePdf.addPage([612, 792]);
    p2.drawText('Page Two Target Text', { x: 60, y: 700, size: 16 });
    const baseBytes = await basePdf.save({ useObjectStreams: false });

    const penAnn: PenAnnotation = {
      id: 'pen-1',
      type: 'pen',
      pageIndex: 0,
      layerId: 'default',
      box: { x: 50, y: 120, width: 170, height: 30 },
      points: [
        { x: 50, y: 120, pressure: 0.6 },
        { x: 140, y: 150, pressure: 0.65 },
        { x: 220, y: 135, pressure: 0.55 },
      ],
      color: '#1d4ed8',
      strokeWidth: 3,
      opacity: 1,
      createdAt: 100,
      updatedAt: 100,
    };
    const chiselAnn: HighlighterAnnotation = {
      id: 'hl-chisel-1',
      type: 'highlighter',
      pageIndex: 0,
      layerId: 'default',
      box: { x: 60, y: 92, width: 180, height: 20 },
      points: [
        { x: 60, y: 92, pressure: 0.5 },
        { x: 180, y: 92, pressure: 0.5 },
        { x: 240, y: 112, pressure: 0.5 },
      ],
      color: '#fde047',
      strokeWidth: 16,
      opacity: 0.42,
      blendMode: 'multiply',
      tipShape: 'chisel',
      createdAt: 101,
      updatedAt: 101,
    };

    const session = makeDocSession(baseBytes, 2, {
      0: [
        penAnn,
        chiselAnn,
        {
          id: 'rect-1',
          type: 'rectangle',
          pageIndex: 0,
          layerId: 'default',
          box: { x: 80, y: 200, width: 140, height: 60 },
          strokeColor: '#dc2626',
          strokeStyle: 'solid',
          strokeWidth: 2,
          opacity: 1,
          createdAt: 102,
          updatedAt: 102,
        },
        {
          id: 'link-1',
          type: 'link',
          pageIndex: 0,
          layerId: 'default',
          box: { x: 60, y: 300, width: 120, height: 24 },
          targetType: 'page',
          targetPageIndex: 1,
          targetOffsetYRatio: 0.1,
          style: 'invisible',
          label: 'Page 2',
          color: '#2563eb',
          fontSize: 12,
          opacity: 1,
          createdAt: 103,
          updatedAt: 103,
        },
      ],
    });
    session.userBookmarks = [
      { id: 'bm-1', title: 'Chapter 2', pageIndex: 1, createdAt: 104 },
    ];

    const res = await buildIncrementalPdfUpdate({
      document: session,
      pageRotations: { 1: 90 },
      bakePageRotations: true,
    });

    expect(res).not.toBeNull();
    expect(res!.deltaBytes.byteLength).toBeGreaterThan(0);

    const updatedBytes = concatBytes(baseBytes, res!.deltaBytes);
    // Original prefix must be 100% byte-identical (pure append!)
    expect(Buffer.compare(Buffer.from(updatedBytes.subarray(0, baseBytes.byteLength)), Buffer.from(baseBytes))).toBe(0);

    // 1. Verify with pdf-lib
    const reloaded = await PDFDocument.load(updatedBytes, { updateMetadata: false });
    expect(reloaded.getPageCount()).toBe(2);
    expect(reloaded.getPage(1).getRotation().angle).toBe(90);
    expect(reloaded.catalog.has(PDFName.of('VEditorState'))).toBe(true);

    const imported = importNativeAnnotations(reloaded);
    expect(imported.some((item) => item.annotation.id === 'rect-1')).toBe(true);
    const metaMap = extractNativeInkMetaMap(reloaded);
    const inkNames = inkNamesByReference(reloaded);
    expect([...inkNames.values()]).toContain('pen-1');
    expect([...inkNames.values()]).toContain('hl-chisel-1');
    expect(metaMap.get('hl-chisel-1')?.tipShape).toBe('chisel');

    // 2. Verify with PDF.js
    const task1 = pdfjsLib.getDocument({ data: updatedBytes.slice(), verbosity: 0 });
    const pdfJsDoc = await task1.promise;
    expect(pdfJsDoc.numPages).toBe(2);
    const p1Js = await pdfJsDoc.getPage(1);
    const p1Annots = await p1Js.getAnnotations({ intent: 'display' });
    const subtypes = p1Annots.map((a: any) => a.subtype);
    expect(subtypes).toContain('Ink');
    expect(subtypes).toContain('Square');
    expect(subtypes).toContain('Link');
    const txt = await p1Js.getTextContent();
    expect(txt.items.map((it: any) => it.str).join(' ')).toContain('Page One Readable Text');
    await task1.destroy();
  });

  it('updates a PDF 1.5+ CrossRef Stream (useObjectStreams: true) incrementally and verifies multi-save edit + delete chain', async () => {
    const basePdf = await PDFDocument.create();
    const p1 = basePdf.addPage([600, 800]);
    p1.drawText('Object Stream Document', { x: 50, y: 740, size: 14 });
    basePdf.addPage([600, 800]);
    const baseBytes = await basePdf.save({ useObjectStreams: true });

    const session = makeDocSession(baseBytes, 2, {
      0: [
        {
          id: 'note-1',
          type: 'text',
          pageIndex: 0,
          layerId: 'default',
          box: { x: 100, y: 200, width: 180, height: 40 },
          text: 'Initial ASCII Note',
          fontFamily: 'Helvetica',
          fontSize: 16,
          textAlign: 'left',
          color: '#111827',
          opacity: 1,
          createdAt: 10,
          updatedAt: 10,
        },
      ],
    });

    // Save #1: add note
    const delta1 = await buildIncrementalPdfUpdate({ document: session });
    expect(delta1).not.toBeNull();
    session.incrementalDeltas = [delta1!.deltaBytes];
    session.importedAnnotationIds = ['note-1'];

    // Verify intermediate state in PDF.js
    const afterSave1 = concatBytes(baseBytes, delta1!.deltaBytes);
    const taskJs1 = pdfjsLib.getDocument({ data: afterSave1.slice(), verbosity: 0 });
    const js1 = await taskJs1.promise;
    const annots1 = await (await js1.getPage(1)).getAnnotations({ intent: 'display' });
    expect(annots1.some((a: any) => a.subtype === 'FreeText')).toBe(true);
    await taskJs1.destroy();

    // Save #2: edit note
    const prevAnnotations1 = structuredClone(session.annotations);
    session.annotations[0] = [
      {
        ...session.annotations[0][0],
        text: 'Edited Note Text',
        updatedAt: 20,
      } as Annotation,
    ];
    const delta2 = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prevAnnotations1,
    });
    expect(delta2).not.toBeNull();
    session.incrementalDeltas.push(delta2!.deltaBytes);

    // Save #3: delete all annotations
    const prevAnnotations2 = structuredClone(session.annotations);
    session.annotations[0] = [];
    const delta3 = await buildIncrementalPdfUpdate({
      document: session,
      previousAnnotations: prevAnnotations2,
    });
    expect(delta3).not.toBeNull();
    session.incrementalDeltas.push(delta3!.deltaBytes);

    const finalBytes = materializeDocumentBytes(structuredClone(session));
    const reloadedFinal = await PDFDocument.load(finalBytes, { updateMetadata: false });
    expect(importNativeAnnotations(reloadedFinal)).toHaveLength(0);

    const taskFinal = pdfjsLib.getDocument({ data: finalBytes.slice(), verbosity: 0 });
    const jsFinal = await taskFinal.promise;
    const annotsFinal = await (await jsFinal.getPage(1)).getAnnotations({ intent: 'display' });
    expect(annotsFinal).toHaveLength(0);
    await taskFinal.destroy();
  });

  it('produces a tiny delta quickly on a multi-MB synthetic PDF without parsing heavy content streams', async () => {
    const heavyPdf = await PDFDocument.create();
    const p1 = heavyPdf.addPage([612, 792]);
    p1.drawText('Page 1 Light', { x: 50, y: 740, size: 12 });
    // Attach a large 8 MB binary payload stream on page 2 so full rewrite would copy/parse ~8 MB
    const bigStream = heavyPdf.context.stream(new Uint8Array(8 * 1024 * 1024).fill(65));
    const bigRef = heavyPdf.context.register(bigStream);
    const p2 = heavyPdf.addPage([612, 792]);
    p2.node.set(PDFName.of('VEditorHeavyDummy'), bigRef);
    const baseBytes = await heavyPdf.save({ useObjectStreams: false });
    expect(baseBytes.byteLength).toBeGreaterThan(8 * 1024 * 1024);

    const session = makeDocSession(baseBytes, 2, {
      0: [
        {
          id: 'fast-pen',
          type: 'pen',
          pageIndex: 0,
          layerId: 'default',
          box: { x: 20, y: 20, width: 80, height: 60 },
          points: [
            { x: 20, y: 20, pressure: 0.5 },
            { x: 100, y: 80, pressure: 0.5 },
          ],
          color: '#000000',
          strokeWidth: 2,
          opacity: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    const t0 = performance.now();
    const res = await buildIncrementalPdfUpdate({ document: session });
    const elapsedMs = performance.now() - t0;

    expect(res).not.toBeNull();
    expect(res!.deltaBytes.byteLength).toBeLessThan(60 * 1024);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('returns null cleanly when full serialization is required (flatten, password, pageRange, LaTeX, formValues, encrypted)', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([400, 400]);
    const baseBytes = await basePdf.save();

    const doc = makeDocSession(baseBytes, 1);

    expect(await buildIncrementalPdfUpdate({ document: doc, flatten: true })).toBeNull();
    expect(await buildIncrementalPdfUpdate({ document: doc, password: 'secret' })).toBeNull();
    expect(await buildIncrementalPdfUpdate({ document: doc, pageRange: { start: 1, end: 1 } })).toBeNull();

    const latexDoc = makeDocSession(baseBytes, 1, {
      0: [
        {
          id: 'ltx-1',
          type: 'latex',
          pageIndex: 0,
          box: { x: 10, y: 10, width: 100, height: 40 },
          latex: 'E=mc^2',
          displayMode: true,
          color: '#000000',
          fontSize: 16,
          createdAt: 1,
        } as Annotation,
      ],
    });
    expect(await buildIncrementalPdfUpdate({ document: latexDoc })).toBeNull();

    const formDoc = makeDocSession(baseBytes, 1);
    formDoc.formValues = { field1: 'value' };
    expect(await buildIncrementalPdfUpdate({ document: formDoc })).toBeNull();

    const encDocPdf = await PDFDocument.create();
    encDocPdf.addPage([400, 400]);
    const encBytes = await encryptAndSavePdfDocument(encDocPdf, 'pw');
    const encSession = makeDocSession(encBytes, 1);
    expect(await buildIncrementalPdfUpdate({ document: encSession })).toBeNull();
  });
});
