/**
 * Unit tests for Custom PDF Templates (validation, placement math, vector
 * PDF embedding in buildNotebookPdf) and Auto-Save scheduler correctness.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PDFDocument, rgb, degrees } from 'pdf-lib';
import {
  sanitizePdfTemplateName,
  computeTemplateEmbedPlacement,
  validatePdfTemplateBytes,
  MAX_PDF_TEMPLATE_BYTES
} from '../src/io/pdf-templates';
import { buildNotebookPdf, DEFAULT_PAPER } from '../src/io/notebook';
import { NO_COVER_SPEC, getDefaultNotebookCover } from '../src/io/notebook-covers';
import {
  stripHeavyNotebookSpec,
  resolveAutoSaveDelayMs,
  triggerAutoSave,
  cancelPendingAutoSave,
  hasPendingAutoSave,
  flushAutoSave,
  MIN_AUTO_SAVE_DELAY_MS,
  MAX_AUTO_SAVE_DELAY_MS,
  DEFAULT_AUTO_SAVE_DELAY_MS
} from '../src/io/storage';
import { history, AddAnnotationCommand } from '../src/core/history';
import { store } from '../src/core/store';
import type { DocumentSession, PenAnnotation } from '../src/core/types';

async function makeSampleTemplatePdf(pages: Array<{ width: number; height: number; shade: number }>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const p of pages) {
    const page = doc.addPage([p.width, p.height]);
    page.drawRectangle({
      x: 24,
      y: 24,
      width: p.width - 48,
      height: p.height - 48,
      borderColor: rgb(p.shade, 0.25, 0.5),
      borderWidth: 2
    });
  }
  return await doc.save();
}

describe('Custom PDF Templates', () => {
  it('sanitizes filenames into clean template names', () => {
    expect(sanitizePdfTemplateName('Weekly Planner.pdf')).toBe('Weekly Planner');
    expect(sanitizePdfTemplateName('/Users/ali/Downloads/Cornell_Notes.PDF')).toBe('Cornell_Notes');
    expect(sanitizePdfTemplateName('C:\\Templates\\  Grid   Sheet .pdf')).toBe('Grid Sheet');
    expect(sanitizePdfTemplateName('.pdf')).toBe('PDF Template');
    expect(sanitizePdfTemplateName('   ')).toBe('PDF Template');
  });

  it('computes centered proportional placement without distortion', () => {
    // Portrait A4 template into Letter portrait
    const p1 = computeTemplateEmbedPlacement(595, 842, 612, 792);
    expect(p1.height).toBeCloseTo(792, 4);
    expect(p1.width).toBeCloseTo(595 * (792 / 842), 4);
    expect(p1.x).toBeCloseTo((612 - p1.width) / 2, 4);
    expect(p1.y).toBeCloseTo(0, 4);

    // Landscape 800x400 template into 600x800 portrait
    const p2 = computeTemplateEmbedPlacement(800, 400, 600, 800);
    expect(p2.width).toBeCloseTo(600, 4);
    expect(p2.height).toBeCloseTo(300, 4);
    expect(p2.x).toBeCloseTo(0, 4);
    expect(p2.y).toBeCloseTo(250, 4);
  });

  it('validates real PDFs and rejects empty or corrupt buffers', async () => {
    const valid = await makeSampleTemplatePdf([
      { width: 595, height: 842, shade: 0.2 },
      { width: 595, height: 842, shade: 0.8 }
    ]);
    const meta = await validatePdfTemplateBytes(valid);
    expect(meta).toEqual({ pageCount: 2, width: 595, height: 842 });

    await expect(validatePdfTemplateBytes(new Uint8Array(0))).rejects.toThrow(/empty/i);
    await expect(validatePdfTemplateBytes(new TextEncoder().encode('not a pdf'))).rejects.toThrow(/valid/i);
    await expect(
      validatePdfTemplateBytes(new Uint8Array(MAX_PDF_TEMPLATE_BYTES + 1))
    ).rejects.toThrow(/25 MB/i);
  });

  it('preserves exact native PDF template page dimensions and rotation without letterboxing or white sidebars', async () => {
    const a4Tpl = await makeSampleTemplatePdf([{ width: 595, height: 842, shade: 0.3 }]);

    // Even when pageSize defaults to 'letter', A4 template pages stay exact 595x842 (zero side margins!)
    const noCoverBytes = await buildNotebookPdf(DEFAULT_PAPER, 'letter', 4, {
      cover: NO_COVER_SPEC,
      orientation: 'portrait',
      pdfTemplateBytes: a4Tpl
    });
    const noCoverDoc = await PDFDocument.load(noCoverBytes);
    expect(noCoverDoc.getPageCount()).toBe(4);
    expect(noCoverDoc.getPage(0).getSize()).toEqual({ width: 595, height: 842 });
    expect(noCoverDoc.getPage(3).getSize()).toEqual({ width: 595, height: 842 });

    // With cover enabled, Cover Page 1 matches the template's exact dimensions too
    const withCoverBytes = await buildNotebookPdf(DEFAULT_PAPER, 'letter', 3, {
      cover: getDefaultNotebookCover(),
      orientation: 'landscape',
      pdfTemplateBytes: a4Tpl
    });
    const withCoverDoc = await PDFDocument.load(withCoverBytes);
    expect(withCoverDoc.getPageCount()).toBe(4); // 1 cover + 3 template paper pages
    expect(withCoverDoc.getPage(0).getSize()).toEqual({ width: 595, height: 842 });
    expect(withCoverDoc.getPage(1).getSize()).toEqual({ width: 595, height: 842 });

    // Rotated template pages preserve both native box and rotation angle, and cover matches effective visual size
    const rotDoc = await PDFDocument.create();
    const rotPage = rotDoc.addPage([595, 842]);
    rotPage.setRotation(degrees(90));
    const rotTplBytes = await rotDoc.save();
    const rotNotebookBytes = await buildNotebookPdf(DEFAULT_PAPER, 'letter', 2, {
      cover: getDefaultNotebookCover(),
      orientation: 'portrait',
      pdfTemplateBytes: rotTplBytes
    });
    const rotNotebook = await PDFDocument.load(rotNotebookBytes);
    expect(rotNotebook.getPageCount()).toBe(3);
    expect(rotNotebook.getPage(0).getSize()).toEqual({ width: 842, height: 595 });
    expect(rotNotebook.getPage(1).getSize()).toEqual({ width: 595, height: 842 });
    expect(rotNotebook.getPage(1).getRotation().angle).toBe(90);

    // Multi-page 2-page spread with mixed sizes cycles cleanly across 5 paper pages
    const spreadTpl = await makeSampleTemplatePdf([
      { width: 612, height: 792, shade: 0.1 },
      { width: 500, height: 700, shade: 0.9 }
    ]);
    const spreadNotebookBytes = await buildNotebookPdf(DEFAULT_PAPER, 'a4', 5, {
      cover: NO_COVER_SPEC,
      orientation: 'portrait',
      pdfTemplateBytes: spreadTpl
    });
    const spreadNotebookDoc = await PDFDocument.load(spreadNotebookBytes);
    expect(spreadNotebookDoc.getPageCount()).toBe(5);
    expect(spreadNotebookDoc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(spreadNotebookDoc.getPage(1).getSize()).toEqual({ width: 500, height: 700 });
    expect(spreadNotebookDoc.getPage(4).getSize()).toEqual({ width: 612, height: 792 });
  });

  it('strips heavy pdfTemplateBytes when building lightweight recent metadata', () => {
    const rawBytes = new Uint8Array([1, 2, 3, 4]);
    const stripped = stripHeavyNotebookSpec({
      paper: DEFAULT_PAPER,
      pageSize: 'a4',
      orientation: 'portrait',
      pdfTemplateId: 'pdftpl-123',
      pdfTemplateName: 'Cornell Grid',
      pdfTemplateBytes: rawBytes
    });
    expect(stripped?.pdfTemplateId).toBe('pdftpl-123');
    expect(stripped?.pdfTemplateName).toBe('Cornell Grid');
    expect(stripped?.pdfTemplateBytes).toBeUndefined();
  });
});

describe('Auto-save reliability & history integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cancelPendingAutoSave();
    history.clear();
  });

  afterEach(() => {
    cancelPendingAutoSave();
    history.clear();
    vi.useRealTimers();
  });

  it('clamps configured auto-save intervals safely', () => {
    expect(resolveAutoSaveDelayMs(undefined)).toBe(DEFAULT_AUTO_SAVE_DELAY_MS);
    expect(resolveAutoSaveDelayMs(0)).toBe(DEFAULT_AUTO_SAVE_DELAY_MS);
    expect(resolveAutoSaveDelayMs(200)).toBe(MIN_AUTO_SAVE_DELAY_MS);
    expect(resolveAutoSaveDelayMs(5000)).toBe(5000);
    expect(resolveAutoSaveDelayMs(15000)).toBe(15000);
    expect(resolveAutoSaveDelayMs(120000)).toBe(MAX_AUTO_SAVE_DELAY_MS);
  });

  it('notifies history.onChange on execute, undo, and redo', () => {
    const doc: DocumentSession = {
      id: 'doc-autosave-1',
      name: 'Notes.pdf',
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 1000,
      lastModifiedAt: 1000,
      lastSavedAt: 1000
    };
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    let changes = 0;
    const unsub = history.onChange(() => {
      changes++;
      triggerAutoSave();
    });

    const ann: PenAnnotation = {
      id: 'pen-1',
      type: 'pen',
      pageIndex: 0,
      layerId: 'layer-default',
      box: { x: 10, y: 10, width: 20, height: 20 },
      points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 30, y: 30, pressure: 0.5 }],
      color: '#111111',
      strokeWidth: 2,
      opacity: 1,
      createdAt: 1001,
      updatedAt: 1001
    };

    history.execute(new AddAnnotationCommand(0, ann));
    expect(changes).toBe(1);
    expect(hasPendingAutoSave('doc-autosave-1')).toBe(true);

    cancelPendingAutoSave('doc-autosave-1');
    expect(hasPendingAutoSave('doc-autosave-1')).toBe(false);

    history.undo();
    expect(changes).toBe(2);
    expect(hasPendingAutoSave('doc-autosave-1')).toBe(true);

    cancelPendingAutoSave('doc-autosave-1');
    history.redo();
    expect(changes).toBe(3);
    expect(hasPendingAutoSave('doc-autosave-1')).toBe(true);

    unsub();
    store.closeDocumentTab(doc.id);
  });

  it('tracks the exact modified document ID across tab switches and never clobbers lastModifiedAt on flush', async () => {
    const docA: DocumentSession = {
      id: 'doc-A-autosave',
      name: 'A.pdf',
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 1000,
      lastModifiedAt: 1050,
      lastSavedAt: 1050
    };
    const docB: DocumentSession = {
      id: 'doc-B-autosave',
      name: 'B.pdf',
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 2000,
      lastModifiedAt: 2000,
      lastSavedAt: 2000
    };

    store.setActiveDocument(docA);
    triggerAutoSave();
    expect(hasPendingAutoSave('doc-A-autosave')).toBe(true);

    // Switch to docB before timer fires
    store.setActiveDocument(docB);
    expect(hasPendingAutoSave('doc-A-autosave')).toBe(true);
    expect(hasPendingAutoSave('doc-B-autosave')).toBe(false);

    // Flushing docA clears its pending flag and never touches docA or docB timestamps
    await flushAutoSave('doc-A-autosave');
    expect(hasPendingAutoSave('doc-A-autosave')).toBe(false);
    expect(docA.lastModifiedAt).toBe(1050);
    expect(docB.lastModifiedAt).toBe(2000);

    store.closeDocumentTab(docA.id);
    store.closeDocumentTab(docB.id);
  });
});
