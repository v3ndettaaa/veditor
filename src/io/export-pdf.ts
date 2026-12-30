import { drawFormula, removeFormulaStreams } from '../core/pdf-formula';
/**
 * PDF Export Engine powered by pdf-lib
 * Supports high-resolution annotation flattening, native vector/composite embedding,
 * and off-main-thread Web Worker serialization to keep the UI responsive at 60 FPS.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFName,
  PDFNumber,
  PDFString,
  degrees,
} from 'pdf-lib';
import { store } from '../core/store';
import {
  drawWithReadingTint,
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from '../core/reading-tint';
import { pdfEngine } from '../core/pdf-engine';
import { annotationEngine } from '../annotations/engine';
import { syncNativeInkAnnotations, stripNativeInkAnnotations } from '../core/native-ink';
import { syncNativeAnnotations, stripImportedNativeAnnotations } from '../core/native-annotations';
import { AnnotationModelLimitError, isAnnotationModelLimitError } from '../core/native-annotation-model';
import { applyFormValuesToPdfLibDocAsync, formValuesNeedUnicodeFont } from '../core/pdf-forms-writer';
import {
  ENCRYPTED_INPUT_PDF_ERROR_CODE,
  FORM_APPEARANCE_ERROR_CODE,
  EncryptedInputPdfError,
  FormAppearanceError,
  assertExportInputSupported,
  isNonRetryableExportError,
  loadPdfDocumentForExport,
} from '../core/pdf-export-validation';
import { embedVectorCompositeStampOnPage } from '../core/pdf-composite-fallback';
import { stampTool } from '../annotations/tools/stamp';
import { encryptAndSavePdfDocument } from '../core/pdf-encrypt';
import {
  canVectorFlattenAnnotation,
  computeUnionScreenBounds,
  flattenVectorAnnotationsToPage,
  getPageBoxMetrics,
  isolatePageContentStream,
  resolveSafeRasterScale,
  screenRectToPdfRect,
} from '../core/pdf-flatten';
import {
  applyVEditorCatalogState,
  buildNormalizedNativeAnnotationsMap,
  collectCompositeAnnotationsByPage,
  computeCompositeHash,
  embedPreRenderedCompositeStampOnPage,
  embedSelectableLatexTextLayerWithFontBytes,
  parseVEditorStateFromCatalog,
  stripCompositeStampOnPage,
  syncVEditorLinkAnnotations,
  type PreRenderedCompositeStamp,
} from './pdf-export-shared';
import { finalizeAndSerializePdfExport } from './pdf-export-sanitize';
import { createSaveCheckpoint } from './save-scheduling';
import { materializeDocumentBytes } from './pdf-incremental';
import type { PdfSaveWorkerRequest, PdfSaveWorkerResponse } from './pdf-save.worker';
import type { Annotation, BoundingBox, DocumentSession, LatexAnnotation } from '../core/types';
import unicodeFontUrl from '@fontsource/vazirmatn/files/vazirmatn-arabic-400-normal.woff?url';

let cachedUnicodeFontBytes: Uint8Array | null = null;

export async function loadUnicodeFont(): Promise<Uint8Array> {
  if (cachedUnicodeFontBytes) return cachedUnicodeFontBytes;
  const response = await fetch(unicodeFontUrl);
  if (!response.ok) throw new Error('Could not load the bundled Unicode font');
  cachedUnicodeFontBytes = new Uint8Array(await response.arrayBuffer());
  return cachedUnicodeFontBytes;
}

async function ensureCompositeImagesLoaded(annotations: Annotation[]): Promise<void> {
  if (typeof Image === 'undefined') return;
  const urls: Array<{ url: string; isStamp: boolean }> = [];
  for (const ann of annotations) {
    if (ann.type === 'stamp' && ann.stampType === 'custom' && ann.imageUrl) {
      urls.push({ url: ann.imageUrl, isStamp: true });
    } else if (ann.type === 'signature' && ann.pngDataUrl) {
      urls.push({ url: ann.pngDataUrl, isStamp: false });
    }
  }
  if (urls.length === 0) return;
  await Promise.all(
    urls.map(
      ({ url, isStamp }) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            if (isStamp) stampTool.primeImage(url, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = url;
          if (img.complete && img.naturalWidth > 0) {
            if (isStamp) stampTool.primeImage(url, img);
            resolve();
          }
        })
    )
  );
}

function annotationsNeedUnicodeFont(annotations: Record<number, Annotation[]>): boolean {
  const checkStr = (s: unknown): boolean => {
    if (typeof s !== 'string') return false;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) > 0x7e) return true;
    }
    return false;
  };
  for (const list of Object.values(annotations)) {
    if (!Array.isArray(list)) continue;
    for (const a of list as any[]) {
      if (checkStr(a?.text) || checkStr(a?.contents) || checkStr(a?.latex) || checkStr(a?.label)) {
        return true;
      }
      if (Array.isArray(a?.items)) {
        for (const it of a.items) {
          if (checkStr(it?.text) || checkStr(it?.contents)) return true;
        }
      }
    }
  }
  return false;
}

// Create one worker-owned buffer, including prior incremental saves. A normal
// postMessage of the live buffer would synchronously clone the whole PDF.
async function copyForWorker(parts: Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  const checkpoint = createSaveCheckpoint();
  const chunkSize = 2 * 1024 * 1024;
  let offset = 0;
  for (const part of parts) {
    for (let start = 0; start < part.byteLength; start += chunkSize) {
      const chunk = part.subarray(start, start + chunkSize);
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
      await checkpoint();
    }
  }
  return bytes;
}

function yieldFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      const timeout = setTimeout(resolve, 64);
      requestAnimationFrame(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  return Promise.resolve();
}

async function getPageScreenGeometry(
  doc: DocumentSession,
  pageIndex: number,
  userRotationDeg: number,
  bakePageRotations: boolean
): Promise<{ screenWidth: number; screenHeight: number; pageRot: number }> {
  const userRot = bakePageRotations ? (((userRotationDeg || 0) % 360) + 360) % 360 : 0;
  const pageInfo = doc.pages?.[pageIndex];
  const w = pageInfo?.originalWidth ?? pageInfo?.width ?? 612;
  const h = pageInfo?.originalHeight ?? pageInfo?.height ?? 792;
  const nativeRot = ((pageInfo?.rotation ?? 0) % 360 + 360) % 360;
  const swap = userRot === 90 || userRot === 270;
  return {
    screenWidth: swap ? h : w,
    screenHeight: swap ? w : h,
    pageRot: (nativeRot + userRot) % 360,
  };
}

/**
 * Counter-rotates a screen-space rendered canvas back into unrotated PDF user
 * space when the PDF page has a non-zero `/Rotate` entry (90, 180, 270), so
 * `pdfPage.drawImage` at `{ x: boxX, y: boxY, width, height }` aligns with the
 * page's `/Rotate` dictionary without stretching or inversion.
 */
function orientCanvasForPdfPage(
  source: HTMLCanvasElement,
  pageRotationDeg: number
): HTMLCanvasElement {
  const rot = ((pageRotationDeg % 360) + 360) % 360;
  if (rot === 0 || typeof document === 'undefined') return source;
  const out = document.createElement('canvas');
  if (rot === 90 || rot === 270) {
    out.width = source.height;
    out.height = source.width;
  } else {
    out.width = source.width;
    out.height = source.height;
  }
  const ctx = out.getContext('2d');
  if (!ctx) return source;
  ctx.save();
  ctx.translate(out.width / 2, out.height / 2);
  // Screen space is rotated clockwise by `rot`; counter-rotate by `-rot`
  ctx.rotate((-rot * Math.PI) / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  ctx.restore();
  return out;
}

export interface PDFExportOptions {
  flatten: boolean;
  dpi: 72 | 150 | 300 | 600;
  pageRange?: { start: number; end: number }; // 1-indexed
  /** Exact zero-indexed pages, used by sidebar multi-selection. */
  pageIndices?: number[];
  /**
   * True bakes the on-screen dark theme into the exported pages (the same
   * inversion filter the viewer uses); false/undefined keeps original page
   * colors untouched. Only ever applied when explicitly requested.
   */
  darkMode?: boolean;
  /** Optional Reading Tint to bake into exported PDF pages (Normal, Sepia, Soft Cream, Soft Dark, OLED Dark). */
  readingTint?: ReadingTintMode;
  /**
   * When flatten is false, embeds composite annotations (signatures and
   * measurements) onto exported pages so external PDF viewers display them.
   * Defaults to true.
   */
  embedCompositeAnnotations?: boolean;
  /**
   * When true (default), bakes user page rotations from `store.pageRotations`
   * into the exported PDF's `/Rotate` dictionary so external PDF viewers and
   * saved files preserve page rotations. Set to false for in-memory session
   * bytes where `store.pageRotations` remains active on top of native rotation.
   */
  bakePageRotations?: boolean;
  /** Optional disk version for in-place saves of rotated documents. */
  onRotatedCopy?: (bytes: Uint8Array) => void;
  /** Optional user password to encrypt the exported PDF with RC4-128 security. */
  password?: string;
  /** Optional explicit document to export (defaults to `store.activeDocument`). */
  document?: DocumentSession;
  /** Optional explicit user page rotations map (defaults to `store.pageRotations`). */
  pageRotations?: Record<number, number>;
  /** Optional progress callback invoked smoothly while pre-rendering & serializing in Web Worker. */
  onProgress?: (percent: number, status?: string) => void;
}

export class PDFExporter {
  /**
   * Pre-renders tight-bounding-box Canvas2D PNG stamps for composite annotations
   * (signatures, measurements, custom image stamps) on the main thread so both
   * incremental updates and off-main-thread Web Workers can embed them cleanly.
   */
  public async preRenderCompositeStampsForPages(
    doc: DocumentSession,
    annotations: Record<number, Annotation[]>,
    pageIndices: number[],
    userRotations: Record<number, number>,
    bakePageRotations: boolean,
    dpi: 72 | 150 | 300 | 600 = 150,
    isDarkTint: boolean = false
  ): Promise<Map<number, PreRenderedCompositeStamp>> {
    const out = new Map<number, PreRenderedCompositeStamp>();
    if (typeof document === 'undefined' || pageIndices.length === 0) return out;
    const fallbackBakedIds = new Set<string>();
    buildNormalizedNativeAnnotationsMap(annotations, fallbackBakedIds);
    const compositeByPage = collectCompositeAnnotationsByPage(annotations, pageIndices, fallbackBakedIds);

    for (const i of pageIndices) {
      const compositeAnns = (compositeByPage[i] || []).filter(
        (a) => a.type !== 'latex' && !(a.type === 'link' && a.style === 'invisible')
      );
      if (compositeAnns.length === 0) continue;

      await ensureCompositeImagesLoaded(compositeAnns);

      const { screenWidth, screenHeight, pageRot } = await getPageScreenGeometry(
        doc,
        i,
        userRotations[i] || 0,
        bakePageRotations
      );
      const cropRect = computeUnionScreenBounds(compositeAnns, screenWidth, screenHeight);
      if (!cropRect) continue;

      const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, (dpi || 150) / 72);
      const offCanvas = document.createElement('canvas');
      offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
      offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
      const ctx = offCanvas.getContext('2d');
      if (!ctx) throw new Error('Cannot render composite annotations');
      ctx.clearRect(0, 0, offCanvas.width, offCanvas.height);
      ctx.save();
      ctx.translate(-cropRect.x * safeScale, -cropRect.y * safeScale);
      if (isDarkTint) annotationEngine.setDarkModeOverride(true);
      try {
        annotationEngine.renderCommittedAnnotations(ctx, compositeAnns, [], safeScale);
      } finally {
        if (isDarkTint) annotationEngine.setDarkModeOverride(null);
      }
      ctx.restore();

      const orientedCanvas = orientCanvasForPdfPage(offCanvas, pageRot);
      const pngBytes = await this.canvasToBytes(orientedCanvas, 'image/png');
      const compHash = computeCompositeHash(compositeAnns, pageRot, dpi || 150);
      out.set(i, { compHash, cropRect, pngBytes });
      await yieldFrame();
    }
    return out;
  }

  private async runExportWorker(payload: PdfSaveWorkerRequest, options: PDFExportOptions): Promise<Uint8Array> {
    const worker = new Worker(new URL('./pdf-save.worker.ts', import.meta.url), { type: 'module' });
    return await new Promise<Uint8Array>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        try {
          worker.terminate();
        } catch {
          // Ignore
        }
      };
      worker.onmessage = (ev: MessageEvent<PdfSaveWorkerResponse>) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'progress') {
          options.onProgress?.(msg.percent, msg.status);
        } else if (msg.type === 'done') {
          settled = true;
          cleanup();
          if (msg.rotatedCopy) options.onRotatedCopy?.(msg.rotatedCopy);
          resolve(msg.bytes);
        } else if (msg.type === 'error') {
          settled = true;
          cleanup();
          if (msg.code === ENCRYPTED_INPUT_PDF_ERROR_CODE) {
            reject(new EncryptedInputPdfError(msg.message));
          } else if (msg.code === FORM_APPEARANCE_ERROR_CODE) {
            reject(new FormAppearanceError(msg.message));
          } else if (msg.code === 'ANNOTATION_MODEL_LIMIT_EXCEEDED') {
            reject(new AnnotationModelLimitError(msg.message));
          } else {
            reject(new Error(msg.message || 'Worker PDF export failed'));
          }
        }
      };
      worker.onerror = (ev) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(ev?.message || 'PDF save worker crashed'));
      };
      const transfers: Transferable[] = [payload.fileBytes.buffer as ArrayBuffer];
      for (const item of payload.preRenderedTints ?? []) {
        if (item.jpgBytes.buffer instanceof ArrayBuffer) transfers.push(item.jpgBytes.buffer);
      }
      for (const item of payload.preRenderedRasterRuns ?? []) {
        if (item.pngBytes.buffer instanceof ArrayBuffer) transfers.push(item.pngBytes.buffer);
      }
      for (const item of payload.preRenderedComposites ?? []) {
        if (item.pngBytes.buffer instanceof ArrayBuffer) transfers.push(item.pngBytes.buffer);
      }
      try {
        worker.postMessage(payload, transfers);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /**
   * Exports document with annotations.
   */
  public async exportPDF(options: PDFExportOptions = { flatten: true, dpi: 150 }): Promise<Uint8Array> {
    const doc = options.document ?? store.activeDocument;
    if (!doc || !doc.fileData) {
      throw new Error('No PDF document loaded to export');
    }
    const sourceParts = [doc.fileData, ...(doc.incrementalDeltas ?? [])];
    await assertExportInputSupported(sourceParts);
    const userRotations = options.pageRotations ?? store.getPageRotationsForDoc(doc.id);
    const exportTint: ReadingTintMode = options.readingTint
      ? normalizeReadingTint(options.readingTint)
      : (options.darkMode ? 'oled-dark' : 'normal');
    const bakeRotations = options.bakePageRotations !== false;

    // Offload heavy pdf-lib parse + object sync + save to Web Worker when running in browser/Electron renderer
    if (typeof Worker !== 'undefined') {
      try {
        const pageCount = doc.pageCount || doc.pages?.length || 0;
        const selectedIndices = options.pageIndices?.length
          ? [...new Set(options.pageIndices)].filter((i) => i >= 0 && i < pageCount).sort((a, b) => a - b)
          : options.pageRange
            ? Array.from(
                { length: Math.max(0, options.pageRange.end - options.pageRange.start + 1) },
                (_, offset) => options.pageRange!.start - 1 + offset
              ).filter((i) => i >= 0 && i < pageCount)
            : Array.from({ length: pageCount }, (_, i) => i);

        const preRenderedTints: Array<{ pageIndex: number; jpgBytes: Uint8Array }> = [];
        const preRenderedRasterRuns: Array<{
          pageIndex: number;
          runIndex: number;
          cropRect: BoundingBox;
          pngBytes: Uint8Array;
        }> = [];
        const preRenderedComposites: Array<{
          pageIndex: number;
          compHash: string;
          cropRect: BoundingBox;
          pngBytes: Uint8Array;
        }> = [];

        if (typeof document !== 'undefined' && pageCount > 0) {
          if (exportTint !== 'normal') {
            const desiredScale = (options.dpi || 150) / 72;
            const isDarkTint = isDarkReadingTint(exportTint);
            for (let idx = 0; idx < selectedIndices.length; idx++) {
              const i = selectedIndices[idx];
              const pageAnnotations = doc.annotations[i] || [];
              const pageLatexAnns = pageAnnotations.filter((a): a is LatexAnnotation => a.type === 'latex');
              const { screenWidth, screenHeight, pageRot } = await getPageScreenGeometry(
                doc,
                i,
                userRotations[i] || 0,
                bakeRotations
              );
              const safeScale = resolveSafeRasterScale(screenWidth, screenHeight, desiredScale);
              const totalRotation = userRotations[i] || 0;

              const rawCanvas = document.createElement('canvas');
              const rendered = await pdfEngine.renderPageAtScale(i, rawCanvas, safeScale, totalRotation);
              if (!rendered || !rawCanvas.width || !rawCanvas.height) {
                throw new Error('Failed to render tinted PDF page');
              }
              const tintedCanvas = document.createElement('canvas');
              tintedCanvas.width = rawCanvas.width;
              tintedCanvas.height = rawCanvas.height;
              const tintedCtx = tintedCanvas.getContext('2d');
              if (!tintedCtx) throw new Error('Cannot create PDF tint canvas');
              drawWithReadingTint(tintedCtx, rawCanvas, tintedCanvas.width, tintedCanvas.height, exportTint);

              if (options.flatten && pageAnnotations.length > 0) {
                annotationEngine.setDarkModeOverride(isDarkTint);
                try {
                  const formulaIds = new Set(pageLatexAnns.map((ann) => ann.id));
                  annotationEngine.renderAnnotationsToCanvas(tintedCtx, i, safeScale, formulaIds, null, 'non-highlighter');
                  tintedCtx.save();
                  tintedCtx.globalCompositeOperation = isDarkTint ? 'screen' : 'multiply';
                  annotationEngine.renderAnnotationsToCanvas(tintedCtx, i, safeScale, null, null, 'highlighter-only');
                  tintedCtx.restore();
                } finally {
                  annotationEngine.setDarkModeOverride(null);
                }
              }

              const orientedCanvas = orientCanvasForPdfPage(tintedCanvas, pageRot);
              const jpgBytes = await this.canvasToBytes(orientedCanvas, 'image/jpeg', 0.92);
              preRenderedTints.push({ pageIndex: i, jpgBytes });
              options.onProgress?.(10 + Math.round(((idx + 1) / Math.max(1, selectedIndices.length)) * 12));
              await yieldFrame();
            }
          } else if (options.flatten) {
            const desiredScale = (options.dpi || 150) / 72;
            for (const i of selectedIndices) {
              const pageAnnotations = doc.annotations[i] || [];
              if (pageAnnotations.length === 0) continue;
              const runs: Array<{ kind: 'vector' | 'raster' | 'latex'; items: Annotation[] }> = [];
              for (const ann of pageAnnotations) {
                if (ann.type === 'link' && ann.style === 'invisible') continue;
                const kind = ann.type === 'latex' ? 'latex' : canVectorFlattenAnnotation(ann) ? 'vector' : 'raster';
                const prev = runs[runs.length - 1];
                if (prev && prev.kind === kind) prev.items.push(ann);
                else runs.push({ kind, items: [ann] });
              }
              if (!runs.some((r) => r.kind === 'raster')) continue;
              const { screenWidth, screenHeight, pageRot } = await getPageScreenGeometry(
                doc,
                i,
                userRotations[i] || 0,
                bakeRotations
              );
              for (let rIdx = 0; rIdx < runs.length; rIdx++) {
                const run = runs[rIdx];
                if (run.kind !== 'raster') continue;
                const cropRect = computeUnionScreenBounds(run.items, screenWidth, screenHeight);
                if (!cropRect) continue;
                const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, desiredScale);
                const offCanvas = document.createElement('canvas');
                offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
                offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
                const ctx = offCanvas.getContext('2d');
                if (!ctx) throw new Error('Cannot render flattened annotations');
                ctx.clearRect(0, 0, offCanvas.width, offCanvas.height);
                ctx.save();
                ctx.translate(-cropRect.x * safeScale, -cropRect.y * safeScale);
                annotationEngine.renderCommittedAnnotations(ctx, run.items, [], safeScale);
                ctx.restore();
                const orientedCanvas = orientCanvasForPdfPage(offCanvas, pageRot);
                const pngBytes = await this.canvasToBytes(orientedCanvas, 'image/png');
                preRenderedRasterRuns.push({ pageIndex: i, runIndex: rIdx, cropRect, pngBytes });
                await yieldFrame();
              }
            }
          }

          // Editable exports (including tinted editable exports) must always
          // pre-render composite stamps (signatures, custom stamps, measurements).
          if (!options.flatten && options.embedCompositeAnnotations !== false) {
            const compMap = await this.preRenderCompositeStampsForPages(
              doc,
              doc.annotations,
              selectedIndices,
              userRotations,
              bakeRotations,
              options.dpi || 150,
              isDarkReadingTint(exportTint)
            );
            for (const [pageIndex, stamp] of compMap.entries()) {
              preRenderedComposites.push({ pageIndex, ...stamp });
            }
          }
        }

        let unicodeFontBytes: Uint8Array | undefined;
        const formNeedsUnicode = formValuesNeedUnicodeFont(doc.formValues);
        if (annotationsNeedUnicodeFont(doc.annotations) || formNeedsUnicode) {
          try {
            unicodeFontBytes = await loadUnicodeFont();
          } catch (err: any) {
            if (formNeedsUnicode) {
              throw new FormAppearanceError(
                `Failed to load Unicode font for non-Latin form text: ${err?.message || String(err)}`
              );
            }
            // Optional fallback when offline/test env lacks font asset for annotations only
          }
        }

        return await this.runExportWorker(
          {
            fileBytes: await copyForWorker(sourceParts),
            annotations: doc.annotations,
            userBookmarks: doc.userBookmarks ?? [],
            formValues: doc.formValues ?? {},
            importedAnnotationIds: doc.importedAnnotationIds ?? [],
            userRotations,
            options: {
              flatten: options.flatten,
              dpi: options.dpi,
              bakePageRotations: bakeRotations,
              includeRotatedCopy: Boolean(options.onRotatedCopy),
              embedCompositeAnnotations: options.embedCompositeAnnotations !== false,
              isTintExport: exportTint !== 'normal',
              password: options.password,
              pageRange: options.pageRange,
              pageIndices: options.pageIndices,
            },
            unicodeFontBytes,
            preRenderedTints,
            preRenderedRasterRuns,
            preRenderedComposites,
          },
          options
        );
      } catch (workerErr) {
        if (isNonRetryableExportError(workerErr) || isAnnotationModelLimitError(workerErr)) {
          throw workerErr;
        }
        console.warn('Worker export unavailable or failed; falling back to main-thread export:', workerErr);
      }
    }

    // In-process fallback (Node/Vitest or environments where module Worker cannot spawn)
    const baseBytes = materializeDocumentBytes(doc);
    const pdfDoc = await loadPdfDocumentForExport(baseBytes);
    const formsModified = await applyFormValuesToPdfLibDocAsync(pdfDoc, doc.formValues, {
      flatten: options.flatten,
      getUnicodeFont: loadUnicodeFont,
    });
    const fallbackBakedIds = new Set<string>();
    const knownIds = new Set(doc.importedAnnotationIds);
    for (const list of Object.values(doc.annotations)) {
      for (const ann of list) knownIds.add(ann.id);
    }

    const annotations = { ...doc.annotations };
    if (pdfDoc.catalog.has(PDFName.of('VEditorState'))) {
      const previous = parseVEditorStateFromCatalog(pdfDoc.catalog, pdfDoc.context);
      for (const { pageIndex, annotation } of previous.compositeAnnotations) {
        if (knownIds.has(annotation.id)) continue;
        annotations[pageIndex] = [...(annotations[pageIndex] ?? []), annotation];
      }
    }

    // Bake user-applied page rotations into the PDF /Rotate dictionary when exporting to disk
    if (options.bakePageRotations !== false) {
      const pdfPages = pdfDoc.getPages();
      for (let idx = 0; idx < pdfPages.length; idx++) {
        const userRot = ((userRotations[idx] || 0) % 360 + 360) % 360;
        if (userRot !== 0) {
          const nativeRot = ((pdfPages[idx].getRotation().angle % 360) + 360) % 360;
          pdfPages[idx].setRotation(degrees((nativeRot + userRot) % 360));
        }
      }
    }

    // Bidirectionally sync Veditor pen/highlighter vector ink into native PDF /Ink dicts
    if (!options.flatten) {
      const normalizedAnnotations = buildNormalizedNativeAnnotationsMap(annotations, fallbackBakedIds);

      try {
        await syncNativeAnnotations(pdfDoc, normalizedAnnotations, loadUnicodeFont, knownIds);
      } catch (err) {
        if (isAnnotationModelLimitError(err)) throw err;
        console.warn('Native annotation sync encountered an unsupported item; falling back to composite bake for affected items:', err);
        for (const list of Object.values(annotations)) {
          if (!Array.isArray(list)) continue;
          for (const a of list) {
            if (['text', 'sticky-note', 'rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape', 'stamp'].includes(a.type) || (a.type === 'highlighter' && 'quadPoints' in a)) {
              fallbackBakedIds.add(a.id);
            }
          }
        }
      }
      syncNativeInkAnnotations(pdfDoc, annotations, knownIds);
    } else {
      stripImportedNativeAnnotations(pdfDoc, knownIds);
      stripNativeInkAnnotations(pdfDoc, knownIds);
    }
    const pages = pdfDoc.getPages();

    const selectedIndices = options.pageIndices?.length
      ? [...new Set(options.pageIndices)].filter(i => i >= 0 && i < pages.length).sort((a, b) => a - b)
      : options.pageRange
        ? Array.from(
          { length: Math.max(0, options.pageRange.end - options.pageRange.start + 1) },
          (_, offset) => options.pageRange!.start - 1 + offset
        ).filter(i => i >= 0 && i < pages.length)
        : pages.map((_, index) => index);

    // Collect composite annotations per page for lossless round-trip restoration
    const compositeStateByPage = collectCompositeAnnotationsByPage(annotations, selectedIndices, fallbackBakedIds);

    const latexFontCache: { standard?: PDFFont; unicode?: PDFFont | null } = {};

    for (const i of selectedIndices) {
      const pdfPage = pages[i];
      const pageAnnotations = annotations[i] || [];
      const pageLatexAnns = pageAnnotations.filter((a): a is LatexAnnotation => a.type === 'latex');
      const metrics = getPageBoxMetrics(pdfPage);
      const { boxX, boxY, width, height, pageRot, screenWidth, screenHeight } = metrics;

      // Remove any prior veditor invisible LaTeX text stream before rewriting so re-saves never duplicate text
      removeFormulaStreams(pdfDoc, pdfPage);

      const exportTint: ReadingTintMode = options.readingTint
        ? normalizeReadingTint(options.readingTint)
        : (options.darkMode ? 'oled-dark' : 'normal');

      if (exportTint !== 'normal' && typeof document !== 'undefined') {
        // Reading Tint baking: isolate existing content stream, render with safe clamped
        // canvas size through the shared Reading Tint pipeline, and draw onto the page.
        const desiredScale = (options.dpi || 150) / 72;
        const safeScale = resolveSafeRasterScale(screenWidth, screenHeight, desiredScale);
        const totalRotation = userRotations[i] || 0;
        const isDarkTint = isDarkReadingTint(exportTint);

        const rawCanvas = document.createElement('canvas');
        const rendered = await pdfEngine.renderPageAtScale(i, rawCanvas, safeScale, totalRotation);
        if (!rendered || !rawCanvas.width || !rawCanvas.height) throw new Error('Failed to render tinted PDF page');
        const tintedCanvas = document.createElement('canvas');
        tintedCanvas.width = rawCanvas.width;
        tintedCanvas.height = rawCanvas.height;
        const tintedCtx = tintedCanvas.getContext('2d');
        if (!tintedCtx) throw new Error('Cannot create PDF tint canvas');
        drawWithReadingTint(tintedCtx, rawCanvas, tintedCanvas.width, tintedCanvas.height, exportTint);

        if (options.flatten && pageAnnotations.length > 0) {
          annotationEngine.setDarkModeOverride(isDarkTint);
          try {
            const formulaIds = new Set(pageLatexAnns.map(ann => ann.id));
            annotationEngine.renderAnnotationsToCanvas(tintedCtx, i, safeScale, formulaIds, null, 'non-highlighter');
            tintedCtx.save();
            tintedCtx.globalCompositeOperation = isDarkTint ? 'screen' : 'multiply';
            annotationEngine.renderAnnotationsToCanvas(tintedCtx, i, safeScale, null, null, 'highlighter-only');
            tintedCtx.restore();
          } finally {
            annotationEngine.setDarkModeOverride(null);
          }
        }

        const orientedCanvas = orientCanvasForPdfPage(tintedCanvas, pageRot);
        const jpgBytes = await this.canvasToBytes(orientedCanvas, 'image/jpeg', 0.92);
        const embeddedImg = await pdfDoc.embedJpg(jpgBytes);
        isolatePageContentStream(pdfDoc, pdfPage);
        pdfPage.drawImage(embeddedImg, { x: boxX, y: boxY, width, height, opacity: 1.0 });
        if (options.flatten) {
          if (pageLatexAnns.length > 0) {
            for (const ann of pageLatexAnns) {
              await drawFormula(pdfDoc, pdfPage, ann, metrics, true);
            }
            await embedSelectableLatexTextLayerWithFontBytes(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache, options.flatten, loadUnicodeFont);
          }
          continue;
        }
      }

      if (options.flatten) {
        if (pageAnnotations.length === 0) continue;

        // Isolate existing page `/Contents` inside `q ... Q` so pre-existing CTMs
        // or clip paths in the source PDF can never corrupt flattened overlays.
        isolatePageContentStream(pdfDoc, pdfPage);

        // Partition into contiguous Z-order runs of direct-vector vs tight-bbox raster items.
        // Typical ink/highlight/shape/signature pages execute 100% vector (<1ms, infinite DPI).
        const runs: Array<{ kind: 'vector' | 'raster' | 'latex'; items: Annotation[] }> = [];
        for (const ann of pageAnnotations) {
          if (ann.type === 'link' && ann.style === 'invisible') continue;
          const kind = ann.type === 'latex' ? 'latex' : canVectorFlattenAnnotation(ann) ? 'vector' : 'raster';
          const prev = runs[runs.length - 1];
          if (prev && prev.kind === kind) {
            prev.items.push(ann);
          } else {
            runs.push({ kind, items: [ann] });
          }
        }

        const desiredScale = (options.dpi || 150) / 72;
        for (const run of runs) {
          if (run.kind === 'latex') {
            for (const ann of run.items) {
              if (ann.type === 'latex') await drawFormula(pdfDoc, pdfPage, ann, metrics, true);
            }
          } else if (run.kind === 'vector') {
            flattenVectorAnnotationsToPage(pdfDoc, pdfPage, run.items, metrics);
          } else if (typeof document !== 'undefined') {
            const cropRect = computeUnionScreenBounds(run.items, screenWidth, screenHeight);
            if (!cropRect) continue;
            const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, desiredScale);
            const offCanvas = document.createElement('canvas');
            offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
            offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
            const ctx = offCanvas.getContext('2d');
            if (!ctx) throw new Error('Cannot render flattened annotations');

            ctx.clearRect(0, 0, offCanvas.width, offCanvas.height);
            ctx.save();
            ctx.translate(-cropRect.x * safeScale, -cropRect.y * safeScale);
            annotationEngine.renderCommittedAnnotations(ctx, run.items, [], safeScale);
            ctx.restore();

            const orientedCanvas = orientCanvasForPdfPage(offCanvas, pageRot);
            const pngBytes = await this.canvasToBytes(orientedCanvas, 'image/png');
            const embeddedPng = await pdfDoc.embedPng(pngBytes);
            const pdfRect = screenRectToPdfRect(cropRect, metrics);
            pdfPage.drawImage(embeddedPng, {
              x: pdfRect.x,
              y: pdfRect.y,
              width: pdfRect.width,
              height: pdfRect.height,
              opacity: 1.0
            });
          }
        }
        if (pageLatexAnns.length > 0) {
          await embedSelectableLatexTextLayerWithFontBytes(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache, options.flatten, loadUnicodeFont);
        }
        continue;
      }

      // Non-flattened export: ALWAYS embed invisible selectable/copyable text layer for LaTeX
      // formulas directly into the page content stream so users can drag-select, copy, and
      // Ctrl+F search every formula in external PDF viewers while veditor keeps full editability.
      if (pageLatexAnns.length > 0) {
        isolatePageContentStream(pdfDoc, pdfPage);
        if (options.embedCompositeAnnotations !== false) {
          for (const ann of pageLatexAnns) await drawFormula(pdfDoc, pdfPage, ann, metrics, false);
        }
        await embedSelectableLatexTextLayerWithFontBytes(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache, options.flatten, loadUnicodeFont);
      }

      if (options.embedCompositeAnnotations !== false) {
        // Embed composite annotations (signatures, measurements, custom image stamps,
        // and any fallback items) as a removable, ReadOnly tight-bbox /Stamp annotation
        // (`VEditorComposite = 1`) with hash caching so unchanged pages skip PNG encoding!
        const compositeAnns = (compositeStateByPage[i] || []).filter(
          (a) => a.type !== 'latex' && !(a.type === 'link' && a.style === 'invisible')
        );
        const existingAnnots = pdfPage.node.Annots();
        let existingCompRef: any = null;
        let existingCompHash: string | undefined;

        if (existingAnnots instanceof PDFArray) {
          for (let k = 0; k < existingAnnots.size(); k++) {
            const rawItem = existingAnnots.get(k);
            const d = pdfDoc.context.lookup(rawItem);
            if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1) {
              existingCompRef = rawItem;
              existingCompHash = d.lookupMaybe(PDFName.of('VEditorCompositeHash'), PDFString)?.decodeText();
              break;
            }
          }
        }

        if (compositeAnns.length === 0) {
          stripCompositeStampOnPage(pdfDoc, pdfPage);
          continue;
        }

        const compHash = computeCompositeHash(compositeAnns, pageRot, options.dpi || 150);
        if (existingCompRef && existingCompHash === compHash) {
          // Composite stamp is unchanged since last save -> reuse existing ref with 0ms cost!
          continue;
        }

        const cropRect = computeUnionScreenBounds(compositeAnns, screenWidth, screenHeight);
        if (!cropRect) continue;

        if (typeof document === 'undefined') {
          await embedVectorCompositeStampOnPage(
            pdfDoc,
            pdfPage,
            i,
            compositeAnns,
            metrics,
            options.dpi || 150,
            loadUnicodeFont
          );
          continue;
        }
        await ensureCompositeImagesLoaded(compositeAnns);
        const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, (options.dpi || 150) / 72);
        const offCanvas = document.createElement('canvas');
        offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
        offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
        const ctx = offCanvas.getContext('2d');
        if (!ctx) throw new Error('Cannot render composite annotations');
        ctx.clearRect(0, 0, offCanvas.width, offCanvas.height);
        ctx.save();
        ctx.translate(-cropRect.x * safeScale, -cropRect.y * safeScale);
        const isDarkTint = isDarkReadingTint(exportTint);
        if (isDarkTint) annotationEngine.setDarkModeOverride(true);
        try {
          annotationEngine.renderCommittedAnnotations(ctx, compositeAnns, [], safeScale);
        } finally {
          if (isDarkTint) annotationEngine.setDarkModeOverride(null);
        }
        ctx.restore();

        const orientedCanvas = orientCanvasForPdfPage(offCanvas, pageRot);
        const pngBytes = await this.canvasToBytes(orientedCanvas, 'image/png');
        await embedPreRenderedCompositeStampOnPage(pdfDoc, pdfPage, i, compHash, cropRect, pngBytes, metrics);
      }
    }

    const saveOpts = {
      useObjectStreams: false,
      updateFieldAppearances: formsModified && !options.flatten,
      objectsPerTick: 2500
    };

    // Build sanitized selected-page export (with pruned AcroForms, remapped
    // internal links, and zero omitted-page objects) or garbage-collect
    // unreachable obsolete objects before full serialization.
    const isSelectedPagesExport = Boolean(options.pageRange || options.pageIndices?.length);
    return await finalizeAndSerializePdfExport({
      pdfDoc,
      pages,
      selectedIndices,
      isSelectedPagesExport,
      annotations,
      docSnapshot: doc,
      compositeStateByPage,
      flatten: options.flatten,
      formsModified,
      password: options.password,
      saveOpts,
    });
  }

  /**
   * Prompts user to save the exported PDF to their computer.
   */
  public async saveToFile(bytes: Uint8Array, defaultName: string): Promise<void> {
    await this.saveToFileReturningHandle(bytes, defaultName);
  }

  /**
   * Same as saveToFile but returns the FileSystemFileHandle when the
   * File System Access API path was used (null on fallback/cancel).
   * Throws on real failures; returns null when the user cancels.
   */
  public async saveToFileReturningHandle(bytes: Uint8Array, defaultName: string): Promise<any | null> {
    const result = await this.saveToFileWithResult(bytes, defaultName);
    return result.cancelled ? null : result.handle;
  }

  /**
   * Full result distinguishing user-cancel from the Firefox/Safari fallback
   * download (both yield handle=null from the legacy method).
   */
  public async saveToFileWithResult(
    bytes: Uint8Array | readonly Uint8Array[],
    defaultName: string,
    original?: FileSystemFileHandle
  ): Promise<{ handle: any | null; cancelled: boolean }> {
    const filename = defaultName.endsWith('.pdf') ? defaultName : `${defaultName}.pdf`;

    // Try File System Access API (Modern Chrome/Edge)
    if ('showSaveFilePicker' in window) {
      try {
        const handle = await (window as any).showSaveFilePicker({
          suggestedName: filename,
          types: [
            {
              description: 'PDF Document',
              accept: { 'application/pdf': ['.pdf'] }
            }
          ]
        });
        if (original && typeof handle?.isSameEntry === 'function' && await handle.isSameEntry(original)) {
          throw new Error('Choose a different file for the exported copy.');
        }
        const writable = await handle.createWritable();
        try {
          if (Array.isArray(bytes)) {
            const chunkBytes = 32 * 1024 * 1024;
            for (const part of bytes) {
              for (let off = 0; off < part.byteLength; off += chunkBytes) {
                await writable.write(
                  part.subarray(off, Math.min(part.byteLength, off + chunkBytes)) as Uint8Array<ArrayBuffer>
                );
              }
            }
          } else {
            await writable.write(bytes as any);
          }
          await writable.close();
        } catch (writeErr) {
          await writable.abort().catch(() => {});
          throw writeErr;
        }
        return { handle, cancelled: false };
      } catch (err: any) {
        if (err.name === 'AbortError') return { handle: null, cancelled: true };
        throw err;
      }
    }

    // Direct download fallback (Firefox & Safari)
    const blobParts = Array.isArray(bytes) ? bytes : [bytes];
    const blob = new Blob(blobParts as BlobPart[], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return { handle: null, cancelled: false };
  }

  /**
   * Canvas → encoded bytes without a base64 round-trip: `toBlob` avoids the
   * ~3x peak memory and main-thread stall of `toDataURL` + `atob` on large
   * high-DPI pages. Falls back to the data-URL path when `toBlob` yields null.
   */
  private canvasToBytes(
    canvas: HTMLCanvasElement,
    type: 'image/png' | 'image/jpeg',
    quality?: number
  ): Promise<Uint8Array> {
    return new Promise((resolveBytes, rejectBytes) => {
      canvas.toBlob((blob) => {
        if (!blob) {
          try {
            resolveBytes(this.dataUrlToUint8Array(canvas.toDataURL(type, quality)));
          } catch (err) {
            rejectBytes(err);
          }
          return;
        }
        blob.arrayBuffer()
          .then(buf => resolveBytes(new Uint8Array(buf)))
          .catch(rejectBytes);
      }, type, quality);
    });
  }

  private dataUrlToUint8Array(dataUrl: string): Uint8Array {
    const base64 = dataUrl.split(',')[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
}

export const pdfExporter = new PDFExporter();
