import { afterEach, describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import type { DocumentSession } from '../src/core/types';
import { store } from '../src/core/store';
import { PDFEngine } from '../src/core/pdf-engine';
import { pdfExporter } from '../src/io/export-pdf';
import { createLinkAnnotation, defaultLinkLabel, normalizeLinkUrl } from '../src/annotations/tools/link';

afterEach(() => {
  store.setActiveDocument(null);
});

describe('Link tool model, normalization, and native PDF export', () => {
  it('normalizes safe URLs and rejects unsafe schemes', () => {
    expect(normalizeLinkUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeLinkUrl('https://github.com/v3ndettaaa/veditor')).toBe('https://github.com/v3ndettaaa/veditor');
    expect(normalizeLinkUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeLinkUrl('mailto:test@example.com')).toBe('mailto:test@example.com');

    expect(normalizeLinkUrl('')).toBeNull();
    expect(normalizeLinkUrl('   ')).toBeNull();
    expect(normalizeLinkUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(normalizeLinkUrl('vbscript:msgbox(1)')).toBeNull();
    expect(normalizeLinkUrl('https://bad url.com')).toBeNull();
  });

  it('creates internal page and external URL LinkAnnotations with auto-sized boxes and labels', () => {
    expect(defaultLinkLabel('page', 2)).toBe('Go to Page 3');
    expect(defaultLinkLabel('url', undefined, 'https://www.github.com/v3ndettaaa/veditor/')).toBe('github.com/v3ndettaaa/veditor');

    const pageLink = createLinkAnnotation({
      pageIndex: 0,
      targetType: 'page',
      targetPageIndex: 1,
      point: { x: 50, y: 120 },
    });
    expect(pageLink.type).toBe('link');
    expect(pageLink.targetType).toBe('page');
    expect(pageLink.targetPageIndex).toBe(1);
    expect(pageLink.label).toBe('Go to Page 2');
    expect(pageLink.style).toBe('button');
    expect(pageLink.box.width).toBeGreaterThanOrEqual(150);
    expect(pageLink.box.height).toBeGreaterThanOrEqual(24);

    const urlLink = createLinkAnnotation({
      pageIndex: 0,
      targetType: 'url',
      url: 'github.com',
      label: 'Open GitHub',
      style: 'subtle',
      color: '#4f46e5',
      box: { x: 60, y: 200, width: 180, height: 28 },
    });
    expect(urlLink.url).toBe('https://github.com');
    expect(urlLink.style).toBe('subtle');
    expect(urlLink.box).toEqual({ x: 60, y: 200, width: 180, height: 28 });
  });

  it('exports native /Subtype /Link annotations, round-trips losslessly via VEditorState, and avoids duplicates on re-save', async () => {
    const srcDoc = await PDFDocument.create();
    srcDoc.addPage([612, 792]);
    srcDoc.addPage([612, 792]);
    const baseBytes = await srcDoc.save();

    const pageLink = createLinkAnnotation({
      id: 'link_page_1',
      pageIndex: 0,
      targetType: 'page',
      targetPageIndex: 1,
      label: 'Jump to Page 2',
      box: { x: 60, y: 100, width: 200, height: 26 },
    });
    const urlLink = createLinkAnnotation({
      id: 'link_url_1',
      pageIndex: 0,
      targetType: 'url',
      url: 'https://github.com/v3ndettaaa/veditor',
      label: 'GitHub Repo',
      box: { x: 60, y: 150, width: 200, height: 26 },
    });

    const session: DocumentSession = {
      id: 'link-export-test',
      name: 'links.pdf',
      fileData: baseBytes,
      pageCount: 2,
      pages: [
        { pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
        { pageIndex: 1, pageNumber: 2, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
      ],
      bookmarks: [],
      annotations: { 0: [pageLink, urlLink], 1: [] },
      layers: {},
      activePageIndex: 0,
      createdAt: 0,
      lastModifiedAt: 0,
    };
    store.setActiveDocument(session);

    const savedBytes = await pdfExporter.exportPDF({ flatten: false, dpi: 150 });
    const savedDoc = await PDFDocument.load(savedBytes);
    const annots = savedDoc.getPage(0).node.Annots() as PDFArray;
    expect(annots).toBeInstanceOf(PDFArray);
    expect(annots.size()).toBe(2);

    const d0 = savedDoc.context.lookup(annots.get(0)) as PDFDict;
    const d1 = savedDoc.context.lookup(annots.get(1)) as PDFDict;
    expect(d0.lookup(PDFName.of('Subtype'), PDFName).decodeText()).toBe('Link');
    expect(d1.lookup(PDFName.of('Subtype'), PDFName).decodeText()).toBe('Link');
    expect(d0.lookup(PDFName.of('Dest'))).toBeInstanceOf(PDFArray);
    const action1 = savedDoc.context.lookup(d1.get(PDFName.of('A'))) as PDFDict;
    expect(action1.lookup(PDFName.of('URI'), PDFString).decodeText()).toBe('https://github.com/v3ndettaaa/veditor');

    // Re-save must replace prior VEditorLink annots without creating duplicates
    session.fileData = savedBytes;
    const resavedBytes = await pdfExporter.exportPDF({ flatten: false, dpi: 150 });
    const resavedDoc = await PDFDocument.load(resavedBytes);
    const resavedAnnots = resavedDoc.getPage(0).node.Annots() as PDFArray;
    expect(resavedAnnots.size()).toBe(2);

    // Lossless round-trip extraction via VEditorState
    const engine = new PDFEngine();
    const extracted = await engine.extractNativeAnnotations(resavedBytes);
    const extractedLinks = extracted.filter((e) => e.annotation.type === 'link');
    expect(extractedLinks).toHaveLength(2);
    expect(extractedLinks.map((e) => e.annotation.id)).toEqual(['link_page_1', 'link_url_1']);
  });
});
