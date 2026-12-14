import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  bytesMayContainAnnotationsOrVEditorState,
  classifyPdfAnnotationScan,
  PDFEngine
} from '../src/core/pdf-engine';

describe('Fast PDF annotation scan classification', () => {
  it('distinguishes clean, objstm-only, and directly annotated buffers', () => {
    const enc = new TextEncoder();
    const clean = enc.encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
    const objStmOnly = enc.encode('%PDF-1.7\n1 0 obj << /Type /ObjStm /N 10 >> endobj\n%%EOF');
    const annots = enc.encode('%PDF-1.7\n1 0 obj << /Type /ObjStm >> endobj\n2 0 obj << /Annots [3 0 R] >> endobj\n%%EOF');
    const veditorState = enc.encode('%PDF-1.7\n1 0 obj << /VEditorState <7b7d> >> endobj\n%%EOF');

    expect(classifyPdfAnnotationScan(clean)).toBe('none');
    expect(classifyPdfAnnotationScan(objStmOnly)).toBe('objstm-only');
    expect(classifyPdfAnnotationScan(annots)).toBe('direct');
    expect(classifyPdfAnnotationScan(veditorState)).toBe('direct');

    // Backward-compatible boolean helper still returns true for objstm-only and direct
    expect(bytesMayContainAnnotationsOrVEditorState(clean)).toBe(false);
    expect(bytesMayContainAnnotationsOrVEditorState(objStmOnly)).toBe(true);
    expect(bytesMayContainAnnotationsOrVEditorState(annots)).toBe(true);
  });

  it('skips PDFDocument.load on heavy (>15MB) /ObjStm-only scan PDFs during extractNativeAnnotations', async () => {
    const engine = new PDFEngine();
    const loadSpy = vi.spyOn(PDFDocument, 'load');
    try {
      const heavyBytes = new Uint8Array(16 * 1024 * 1024);
      const header = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /ObjStm >> endobj\n');
      heavyBytes.set(header, 0);

      const extracted = await engine.extractNativeAnnotations(heavyBytes);
      expect(extracted).toEqual([]);
      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      loadSpy.mockRestore();
      engine.destroy();
    }
  });
});
