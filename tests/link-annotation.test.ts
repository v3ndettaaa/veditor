import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import type { DocumentSession, LinkAnnotation } from '../src/core/types';
import { store } from '../src/core/store';
import { PDFEngine } from '../src/core/pdf-engine';
import { pdfExporter } from '../src/io/export-pdf';
import {
  LINK_ICONS,
  LINK_STYLES,
  contrastTextColor,
  createLinkAnnotation,
  defaultLinkLabel,
  linkTool,
  normalizeLinkUrl,
  shouldFollowLinkOnSelectUp,
} from '../src/annotations/tools/link';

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

  it('supports all 6 styles, 20 vector icons, custom image icons, contrast text color, and round-trips full link customization', async () => {
    expect(contrastTextColor('#0f172a')).toBe('#ffffff');
    expect(contrastTextColor('#2563eb')).toBe('#ffffff');
    expect(contrastTextColor('#fef08a')).toBe('#0f172a');
    expect(LINK_ICONS.length).toBe(20);

    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      bezierCurveTo: vi.fn(),
      rect: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      drawImage: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn((t: string) => ({ width: t.length * 6 })),
      fillText: vi.fn(),
      direction: 'ltr',
      shadowColor: '',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      font: '',
      textAlign: 'left',
      textBaseline: 'middle',
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;

    for (const st of LINK_STYLES) {
      for (const ic of LINK_ICONS) {
        const ann = createLinkAnnotation({
          pageIndex: 0,
          targetType: 'url',
          url: 'https://example.com',
          label: `Style ${st}`,
          subtitle: 'Secondary note',
          style: st,
          icon: ic,
          iconPosition: ic === 'star' ? 'right' : 'left',
          borderStyle: 'dashed',
          borderWidth: 2,
          cornerRadius: 10,
          fontWeight: 'normal',
          textAlign: 'center',
          shadow: true,
        });
        expect(() => linkTool.renderToCanvas(mockCtx, ann, 1.5, st === 'invisible')).not.toThrow();
      }
    }

    // Custom emoji and uploaded image icons render without throwing
    const emojiAnn = createLinkAnnotation({
      pageIndex: 0,
      targetType: 'page',
      targetPageIndex: 1,
      label: 'Pinned Note',
      icon: 'custom',
      customIconEmoji: '📌',
    });
    expect(() => linkTool.renderToCanvas(mockCtx, emojiAnn, 1.5, false)).not.toThrow();

    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const imageIconAnn = createLinkAnnotation({
      pageIndex: 0,
      targetType: 'url',
      url: 'https://example.com',
      label: 'Brand Link',
      icon: 'custom',
      customIconDataUrl: tinyPngDataUrl,
    });
    expect(() => linkTool.renderToCanvas(mockCtx, imageIconAnn, 1.5, false)).not.toThrow();

    // Export + extract round-trip of all customization fields including custom icons
    const srcDoc = await PDFDocument.create();
    srcDoc.addPage([612, 792]);
    srcDoc.addPage([612, 792]);
    const baseBytes = await srcDoc.save();

    const customLink = createLinkAnnotation({
      id: 'link_custom_full',
      pageIndex: 0,
      targetType: 'page',
      targetPageIndex: 1,
      targetOffsetYRatio: 0.5,
      label: 'Chapter 2',
      subtitle: 'Scroll to middle',
      style: 'solid',
      color: '#7c3aed',
      textColor: '#fef08a',
      fillOpacity: 0.9,
      borderWidth: 2,
      borderStyle: 'dashed',
      cornerRadius: 14,
      fontSize: 15,
      fontWeight: 'bold',
      textAlign: 'center',
      icon: 'custom',
      iconPosition: 'right',
      customIconEmoji: '📌',
      customIconDataUrl: tinyPngDataUrl,
      shadow: true,
      box: { x: 80, y: 120, width: 220, height: 48 },
    });

    const session: DocumentSession = {
      id: 'link-custom-roundtrip',
      name: 'custom-links.pdf',
      fileData: baseBytes,
      pageCount: 2,
      pages: [
        { pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
        { pageIndex: 1, pageNumber: 2, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
      ],
      bookmarks: [],
      annotations: { 0: [customLink], 1: [] },
      layers: {},
      activePageIndex: 0,
      createdAt: 0,
      lastModifiedAt: 0,
    };
    store.setActiveDocument(session);

    const savedBytes = await pdfExporter.exportPDF({ flatten: false, dpi: 150 });
    const extracted = await new PDFEngine().extractNativeAnnotations(savedBytes);
    const rt = extracted.find((e) => e.annotation.id === 'link_custom_full')?.annotation as LinkAnnotation;
    expect(rt).toBeDefined();
    expect(rt.style).toBe('solid');
    expect(rt.color).toBe('#7c3aed');
    expect(rt.textColor).toBe('#fef08a');
    expect(rt.fillOpacity).toBe(0.9);
    expect(rt.borderWidth).toBe(2);
    expect(rt.borderStyle).toBe('dashed');
    expect(rt.cornerRadius).toBe(14);
    expect(rt.fontSize).toBe(15);
    expect(rt.fontWeight).toBe('bold');
    expect(rt.textAlign).toBe('center');
    expect(rt.icon).toBe('custom');
    expect(rt.iconPosition).toBe('right');
    expect(rt.customIconEmoji).toBe('📌');
    expect(rt.customIconDataUrl).toBe(tinyPngDataUrl);
    expect(rt.shadow).toBe(true);
    expect(rt.subtitle).toBe('Scroll to middle');
    expect(rt.targetOffsetYRatio).toBe(0.5);
  });

  it('determines Select-tool link clickability cleanly: clicks follow, drags/Shift-clicks/handles do not', () => {
    // Clean primary click (< 4pt movement) follows link (even if locked)
    expect(shouldFollowLinkOnSelectUp({ hasPendingLink: true, movedDist: 1.5, button: 0 })).toBe(true);
    // Dragging to reposition (>= 4pt) transforms instead of following
    expect(shouldFollowLinkOnSelectUp({ hasPendingLink: true, movedDist: 8, button: 0 })).toBe(false);
    // Shift/additive multi-select does not follow
    expect(shouldFollowLinkOnSelectUp({ hasPendingLink: true, movedDist: 0, additive: true, button: 0 })).toBe(false);
    // Grabbing resize/rotate handle does not follow
    expect(shouldFollowLinkOnSelectUp({ hasPendingLink: true, movedDist: 0, isHandleDrag: true, button: 0 })).toBe(false);
    // Right-click / non-primary button opens context menu instead of following
    expect(shouldFollowLinkOnSelectUp({ hasPendingLink: true, movedDist: 0, button: 2 })).toBe(false);
  });
});
