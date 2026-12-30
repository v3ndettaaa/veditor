/**
 * High-DPI Image Exporter
 * Exports annotated PDF pages as ultra-crisp PNG or JPEG images with selectable DPI.
 */

import { store } from '../core/store';
import { pdfEngine } from '../core/pdf-engine';
import { annotationEngine } from '../annotations/engine';
import { renderPageFormValuesToCanvas } from '../core/pdf-forms';
import {
  createTintedPageCanvas,
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from '../core/reading-tint';

export const MAX_IMAGE_EXPORT_DIMENSION = 8192;
export const MAX_IMAGE_EXPORT_PIXELS = 36_000_000;

/**
 * Computes a bounded raster scale for image export that preserves aspect ratio
 * and full 600 DPI on standard Letter/A4 pages while capping oversized pages so
 * canvas allocation cannot exhaust memory.
 */
export function resolveImageExportScale(
  pageWidthPt: number,
  pageHeightPt: number,
  desiredScale: number,
  maxDimension: number = MAX_IMAGE_EXPORT_DIMENSION,
  maxPixels: number = MAX_IMAGE_EXPORT_PIXELS
): number {
  const safeW = Math.max(1, Number.isFinite(pageWidthPt) && pageWidthPt > 0 ? pageWidthPt : 612);
  const safeH = Math.max(1, Number.isFinite(pageHeightPt) && pageHeightPt > 0 ? pageHeightPt : 792);
  const safeMaxDim = Math.max(
    1,
    Math.min(
      MAX_IMAGE_EXPORT_DIMENSION,
      Number.isFinite(maxDimension) && maxDimension > 0 ? maxDimension : MAX_IMAGE_EXPORT_DIMENSION
    )
  );
  const safeMaxPixels = Math.max(
    1,
    Math.min(
      MAX_IMAGE_EXPORT_PIXELS,
      Number.isFinite(maxPixels) && maxPixels > 0 ? maxPixels : MAX_IMAGE_EXPORT_PIXELS
    )
  );

  let scale = Number.isFinite(desiredScale) && desiredScale > 0 ? desiredScale : 1;
  const maxDimScale = Math.min(safeMaxDim / safeW, safeMaxDim / safeH);
  if (scale > maxDimScale) {
    scale = maxDimScale;
  }
  const totalPixels = safeW * scale * safeH * scale;
  if (totalPixels > safeMaxPixels && totalPixels > 0) {
    scale *= Math.sqrt(safeMaxPixels / totalPixels);
  }
  return Math.max(1 / Math.max(safeW, safeH), scale);
}

export interface ImageExportOptions {
  format?: 'png' | 'jpeg' | 'image/png' | 'image/jpeg';
  dpi?: 72 | 150 | 300 | 600;
  quality?: number;
  includeAnnotations?: boolean;
  darkMode?: boolean;
  readingTint?: ReadingTintMode;
  documentId?: string;
  maxCanvasDimension?: number;
  maxCanvasPixels?: number;
}

export class ImageExporter {
  public async exportPageToImage(
    pageIndex: number,
    optionsOrFormat: ImageExportOptions | 'image/png' | 'image/jpeg' = 'image/png',
    dpiArg: 72 | 150 | 300 | 600 = 300,
    qualityArg: number = 0.95
  ): Promise<Blob> {
    const doc = store.activeDocument;
    if (!doc) throw new Error('No active document');

    let mimeType: 'image/png' | 'image/jpeg' = 'image/png';
    let dpi: number = dpiArg;
    let quality = qualityArg;
    let includeAnnotations = true;
    let readingTint: ReadingTintMode = 'normal';
    let requestedDocId: string | undefined;
    let maxCanvasDimension: number | undefined;
    let maxCanvasPixels: number | undefined;

    if (typeof optionsOrFormat === 'string') {
      mimeType = optionsOrFormat;
    } else if (optionsOrFormat && typeof optionsOrFormat === 'object') {
      if (optionsOrFormat.format === 'jpeg' || optionsOrFormat.format === 'image/jpeg') {
        mimeType = 'image/jpeg';
      } else {
        mimeType = 'image/png';
      }
      if (typeof optionsOrFormat.dpi === 'number' && Number.isFinite(optionsOrFormat.dpi) && optionsOrFormat.dpi > 0) {
        dpi = optionsOrFormat.dpi;
      }
      if (typeof optionsOrFormat.quality === 'number' && Number.isFinite(optionsOrFormat.quality)) {
        quality = optionsOrFormat.quality;
      }
      if (typeof optionsOrFormat.includeAnnotations === 'boolean') {
        includeAnnotations = optionsOrFormat.includeAnnotations;
      }
      if (optionsOrFormat.readingTint) {
        readingTint = normalizeReadingTint(optionsOrFormat.readingTint);
      } else if (optionsOrFormat.darkMode === true) {
        readingTint = 'oled-dark';
      }
      if (typeof optionsOrFormat.documentId === 'string' && optionsOrFormat.documentId.length > 0) {
        requestedDocId = optionsOrFormat.documentId;
      }
      if (typeof optionsOrFormat.maxCanvasDimension === 'number') {
        maxCanvasDimension = optionsOrFormat.maxCanvasDimension;
      }
      if (typeof optionsOrFormat.maxCanvasPixels === 'number') {
        maxCanvasPixels = optionsOrFormat.maxCanvasPixels;
      }
    }

    const expectedDocId = requestedDocId ?? doc.id;
    const assertSameDocument = (): void => {
      if (store.activeDocument?.id !== expectedDocId) {
        throw new Error('Active document changed during image export');
      }
      if (pdfEngine.currentDocId !== null && pdfEngine.currentDocId !== expectedDocId) {
        throw new Error('Active PDF engine document does not match the document being exported');
      }
    };

    assertSameDocument();

    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.pageCount) {
      throw new Error(`Page ${pageIndex + 1} not found`);
    }
    const pageInfo = doc.pages[pageIndex];
    if (!pageInfo) throw new Error(`Page ${pageIndex + 1} not found`);

    const clampedQuality = Math.max(0.05, Math.min(1, Number.isFinite(quality) ? quality : 0.95));
    const desiredScale = (Number.isFinite(dpi) && dpi > 0 ? dpi : 300) / 72;
    const rawUserRot = store.getPageRotationsForDoc(doc.id)[pageIndex] || 0;
    const userRot = (((rawUserRot % 360) + 360) % 360);

    const baseW = pageInfo.originalWidth || pageInfo.width || 612;
    const baseH = pageInfo.originalHeight || pageInfo.height || 792;
    const swap = userRot === 90 || userRot === 270;
    let screenWidth = swap ? baseH : baseW;
    let screenHeight = swap ? baseW : baseH;

    // Refine dimensions from PDF.js when available so unloaded placeholder pages
    // still get accurate canvas caps matching the true rotated page geometry.
    const activePdfDoc = pdfEngine.pdfDocument;
    if (activePdfDoc && typeof activePdfDoc.getPage === 'function') {
      try {
        const pageProxy = await activePdfDoc.getPage(pageIndex + 1);
        assertSameDocument();
        const nativeRot = Number.isFinite(pageProxy.rotate) ? pageProxy.rotate : 0;
        const totalRot = (((nativeRot + userRot) % 360) + 360) % 360;
        const vp1 = pageProxy.getViewport({ scale: 1.0, rotation: totalRot });
        if (
          Number.isFinite(vp1.width) &&
          vp1.width > 0 &&
          Number.isFinite(vp1.height) &&
          vp1.height > 0
        ) {
          screenWidth = vp1.width;
          screenHeight = vp1.height;
        }
      } catch (err) {
        if (store.activeDocument?.id !== expectedDocId || (pdfEngine.currentDocId !== null && pdfEngine.currentDocId !== expectedDocId)) {
          throw err;
        }
      }
    }

    const effectiveScale = resolveImageExportScale(
      screenWidth,
      screenHeight,
      desiredScale,
      maxCanvasDimension,
      maxCanvasPixels
    );

    const rawCanvas = document.createElement('canvas');
    let tintedCanvas: HTMLCanvasElement | null = null;

    const releaseCanvas = (target: HTMLCanvasElement | null): void => {
      if (!target) return;
      try {
        target.width = 0;
        target.height = 0;
      } catch (_) {}
    };

    try {
      // 1. Render PDF base (combining native page rotation + user rotation inside pdfEngine)
      const rendered = await pdfEngine.renderPageAtScale(
        pageIndex,
        rawCanvas,
        effectiveScale,
        userRot,
        expectedDocId
      );
      assertSameDocument();
      if (!rendered || rawCanvas.width <= 0 || rawCanvas.height <= 0) {
        throw new Error(`Failed to render page ${pageIndex + 1} for image export`);
      }

      // 2. Apply selected Reading Tint (Normal / Sepia / Soft Cream / Soft Dark / OLED Dark)
      const canvas = createTintedPageCanvas(rawCanvas, readingTint);
      if (canvas !== rawCanvas) {
        tintedCanvas = canvas;
        releaseCanvas(rawCanvas);
      }
      if (canvas.width <= 0 || canvas.height <= 0) {
        throw new Error(`Failed to prepare tinted canvas for page ${pageIndex + 1}`);
      }
      const isDarkCanvas = isDarkReadingTint(readingTint);

      // 3. Render Annotations & Form Fields on top with dark-canvas highlighter compensation when dark
      if (includeAnnotations) {
        const ctx = canvas.getContext('2d');
        if (!ctx || ctx.isContextLost?.()) {
          throw new Error(`Failed to acquire 2D canvas context for page ${pageIndex + 1}`);
        }
        assertSameDocument();
        const anns = doc.annotations[pageIndex] || [];
        const layers = doc.layers?.[pageIndex] || [];
        annotationEngine.setDarkModeOverride(isDarkCanvas);
        try {
          if (isDarkCanvas) {
            annotationEngine.renderAnnotationsToCanvas(ctx, pageIndex, effectiveScale, null, null, 'non-highlighter');
            ctx.save();
            ctx.globalCompositeOperation = 'screen';
            annotationEngine.renderAnnotationsToCanvas(ctx, pageIndex, effectiveScale, null, null, 'highlighter-only');
            ctx.restore();
          } else {
            annotationEngine.renderCommittedAnnotations(ctx, anns, layers, effectiveScale);
          }
        } finally {
          annotationEngine.setDarkModeOverride(null);
        }
        await renderPageFormValuesToCanvas(ctx, pageIndex, effectiveScale, userRot);
        assertSameDocument();
      }

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => {
            if (result) resolve(result);
            else reject(new Error('Failed to generate image blob'));
          },
          mimeType,
          clampedQuality
        );
      });
      assertSameDocument();
      return blob;
    } finally {
      releaseCanvas(rawCanvas);
      releaseCanvas(tintedCanvas);
    }
  }

  public downloadImage(blob: Blob, filename: string): void {
    this.downloadImageBlob(blob, filename);
  }

  public downloadImageBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

export const imageExporter = new ImageExporter();
