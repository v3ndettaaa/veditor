/**
 * Custom PDF Template Utilities
 *
 * Validates user-imported PDF files, calculates proportional page-embedding
 * geometry, and renders crisp page-1 preview thumbnails via PDF.js so any
 * PDF can be stored locally and reused as a notebook paper template.
 */

import { PDFDocument } from 'pdf-lib';
import { pdfResourceOptions } from '../core/pdf-assets';
import type { CustomPdfTemplate } from '../core/types';

export const MAX_PDF_TEMPLATE_BYTES = 25 * 1024 * 1024; // 25 MB

export interface PdfTemplatePlacement {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Normalizes a file name or path into a clean human-readable template title.
 */
export function sanitizePdfTemplateName(rawName: string): string {
  const leaf = rawName.split(/[\\/]/).pop() ?? '';
  const withoutExt = leaf.replace(/\.pdf$/i, '').trim();
  const cleaned = withoutExt.replace(/\s+/g, ' ').slice(0, 64).trim();
  return cleaned || 'PDF Template';
}

/**
 * Computes aspect-preserving, centered draw coordinates for embedding a PDF
 * template page of size `(srcWidth, srcHeight)` onto a target notebook page
 * of size `(targetWidth, targetHeight)`.
 */
export function computeTemplateEmbedPlacement(
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number
): PdfTemplatePlacement {
  const safeSrcW = Math.max(1, srcWidth);
  const safeSrcH = Math.max(1, srcHeight);
  const safeTargetW = Math.max(1, targetWidth);
  const safeTargetH = Math.max(1, targetHeight);

  const scale = Math.min(safeTargetW / safeSrcW, safeTargetH / safeSrcH);
  const width = safeSrcW * scale;
  const height = safeSrcH * scale;
  const x = (safeTargetW - width) / 2;
  const y = (safeTargetH - height) / 2;

  return { x, y, width, height };
}

/**
 * Validates raw bytes as a non-empty, parseable PDF within size limits and
 * returns Page 1 point dimensions and page count.
 */
export async function validatePdfTemplateBytes(
  bytes: Uint8Array
): Promise<{ pageCount: number; width: number; height: number }> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('The selected PDF file is empty.');
  }
  if (bytes.byteLength > MAX_PDF_TEMPLATE_BYTES) {
    throw new Error('PDF template exceeds the 25 MB limit.');
  }

  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    throw new Error('Could not read PDF file. Make sure it is a valid, unencrypted PDF.');
  }

  const pageCount = pdfDoc.getPageCount();
  if (pageCount < 1) {
    throw new Error('The selected PDF has no pages.');
  }

  const firstPage = pdfDoc.getPage(0);
  const size = firstPage.getSize();
  const rot = ((firstPage.getRotation().angle % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;

  return {
    pageCount,
    width: Math.max(1, Math.round(swapped ? size.height : size.width)),
    height: Math.max(1, Math.round(swapped ? size.width : size.height))
  };
}

/**
 * Renders Page 1 of a template PDF to a lightweight data URL thumbnail for the
 * Notebook Studio gallery. Returns an empty string if Canvas/PDF.js is not
 * available (e.g. non-DOM unit tests).
 */
export async function renderPdfTemplateThumbnail(
  bytes: Uint8Array,
  maxDimension = 520,
  opts?: { quality?: number; skipClone?: boolean }
): Promise<string> {
  if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') {
    return '';
  }

  let loadingTask: any = null;
  let pdfDoc: any = null;
  let page: any = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const pdfjsLib = await import('pdfjs-dist');
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
      const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
      if (workerMod?.default) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = workerMod.default;
      }
    }

    loadingTask = pdfjsLib.getDocument({
      data: opts?.skipClone ? bytes : bytes.slice(0),
      ...pdfResourceOptions(),
      useSystemFonts: true,
      verbosity: 0
    });
    pdfDoc = await loadingTask.promise;
    page = await pdfDoc.getPage(1);
    const baseVp = page.getViewport({ scale: 1 });
    const longest = Math.max(baseVp.width || 1, baseVp.height || 1);
    const scale = Math.min(2.5, Math.max(0.1, maxDimension / longest));
    const vp = page.getViewport({ scale });

    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = maxDimension <= 240 ? 'low' : 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
    return canvas.toDataURL('image/jpeg', opts?.quality ?? 0.92);
  } catch (err) {
    console.warn('Could not render PDF template thumbnail:', err);
    return '';
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    try {
      page?.cleanup?.();
    } catch (_) {}
    try {
      await pdfDoc?.destroy?.();
    } catch (_) {}
    try {
      await loadingTask?.destroy?.();
    } catch (_) {}
  }
}

export function createPdfTemplateId(): string {
  return `pdftpl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Validates a PDF byte buffer, renders its Page 1 thumbnail, and builds a
 * ready-to-persist `CustomPdfTemplate` object.
 */
export async function createPdfTemplateFromBytes(
  filename: string,
  rawBytes: Uint8Array
): Promise<CustomPdfTemplate> {
  const bytes = new Uint8Array(rawBytes);
  const meta = await validatePdfTemplateBytes(bytes);
  const thumbnailDataUrl = await renderPdfTemplateThumbnail(bytes);

  return {
    id: createPdfTemplateId(),
    name: sanitizePdfTemplateName(filename),
    pdfBytes: bytes,
    width: meta.width,
    height: meta.height,
    pageCount: meta.pageCount,
    thumbnailDataUrl,
    createdAt: Date.now()
  };
}
