/**
 * Off-main-thread Web Worker for heavy `pdf-lib` full document exports.
 * Keeps the renderer UI (including save animations and interactions) at 60 FPS
 * even when saving or flattening 500–700 MB PDFs.
 */

import {
  PDFDocument,
  PDFFont,
  PDFName,
  ParseSpeeds,
  degrees,
} from 'pdf-lib';
import { applyFormValuesToPdfLibDoc } from '../core/pdf-forms-writer';
import { drawFormula, removeFormulaStreams } from '../core/pdf-formula';
import { syncNativeAnnotations, stripImportedNativeAnnotations } from '../core/native-annotations';
import { syncNativeInkAnnotations, stripNativeInkAnnotations } from '../core/native-ink';
import {
  canVectorFlattenAnnotation,
  flattenVectorAnnotationsToPage,
  getPageBoxMetrics,
  isolatePageContentStream,
  screenRectToPdfRect,
} from '../core/pdf-flatten';
import { encryptAndSavePdfDocument } from '../core/pdf-encrypt';
import {
  applyVEditorCatalogState,
  buildNormalizedNativeAnnotationsMap,
  collectCompositeAnnotationsByPage,
  embedPreRenderedCompositeStampOnPage,
  embedSelectableLatexTextLayerWithFontBytes,
  parseVEditorStateFromCatalog,
  stripCompositeStampOnPage,
  syncVEditorLinkAnnotations,
} from './pdf-export-shared';
import type { Annotation, BoundingBox, LatexAnnotation, UserBookmarkItem } from '../core/types';

export interface PdfSaveWorkerRequest {
  fileBytes: Uint8Array;
  annotations: Record<number, Annotation[]>;
  userBookmarks: UserBookmarkItem[];
  formValues: Record<string, string | boolean>;
  importedAnnotationIds: string[];
  userRotations: Record<number, number>;
  options: {
    flatten: boolean;
    dpi: 72 | 150 | 300 | 600;
    bakePageRotations: boolean;
    includeRotatedCopy?: boolean;
    embedCompositeAnnotations: boolean;
    isTintExport: boolean;
    password?: string;
    pageRange?: { start: number; end: number };
    pageIndices?: number[];
  };
  unicodeFontBytes?: Uint8Array;
  preRenderedTints?: Array<{ pageIndex: number; jpgBytes: Uint8Array }>;
  preRenderedRasterRuns?: Array<{
    pageIndex: number;
    runIndex: number;
    cropRect: BoundingBox;
    pngBytes: Uint8Array;
  }>;
  preRenderedComposites?: Array<{
    pageIndex: number;
    compHash: string;
    cropRect: BoundingBox;
    pngBytes: Uint8Array;
  }>;
}

export type PdfSaveWorkerResponse =
  | { type: 'progress'; percent: number; status?: string }
  | { type: 'done'; bytes: Uint8Array; rotatedCopy?: Uint8Array }
  | { type: 'error'; message: string };

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<PdfSaveWorkerRequest>) => void) | null;
  postMessage: (msg: PdfSaveWorkerResponse, transfer?: Transferable[]) => void;
};

function postProgress(percent: number, status?: string): void {
  workerScope.postMessage({ type: 'progress', percent, status });
}

workerScope.onmessage = async (event: MessageEvent<PdfSaveWorkerRequest>) => {
  try {
    const req = event.data;
    const opts = req.options;

    postProgress(18);
    const pdfDoc = await PDFDocument.load(req.fileBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      parseSpeed: ParseSpeeds.Fastest,
    });

    const formsModified = applyFormValuesToPdfLibDoc(pdfDoc, req.formValues, opts.flatten);
    const fallbackBakedIds = new Set<string>();
    const knownIds = new Set<string>(req.importedAnnotationIds || []);
    for (const list of Object.values(req.annotations)) {
      if (!Array.isArray(list)) continue;
      for (const ann of list) knownIds.add(ann.id);
    }

    const annotations: Record<number, Annotation[]> = { ...req.annotations };
    if (pdfDoc.catalog.has(PDFName.of('VEditorState'))) {
      const previous = parseVEditorStateFromCatalog(pdfDoc.catalog, pdfDoc.context);
      for (const { pageIndex, annotation } of previous.compositeAnnotations) {
        if (knownIds.has(annotation.id)) continue;
        annotations[pageIndex] = [...(annotations[pageIndex] ?? []), annotation];
      }
    }

    const rotatePages = () => {
      const pdfPages = pdfDoc.getPages();
      for (let idx = 0; idx < pdfPages.length; idx++) {
        const userRot = ((req.userRotations[idx] || 0) % 360 + 360) % 360;
        if (userRot !== 0) {
          const nativeRot = ((pdfPages[idx].getRotation().angle % 360) + 360) % 360;
          pdfPages[idx].setRotation(degrees((nativeRot + userRot) % 360));
        }
      }
    };
    if (opts.bakePageRotations) rotatePages();

    postProgress(35);
    const getUnicodeFont = req.unicodeFontBytes
      ? async () => req.unicodeFontBytes!
      : undefined;

    if (!opts.flatten) {
      const normalizedAnnotations = buildNormalizedNativeAnnotationsMap(annotations, fallbackBakedIds);
      try {
        await syncNativeAnnotations(pdfDoc, normalizedAnnotations, getUnicodeFont, knownIds);
      } catch (err) {
        console.warn('Worker native annotation sync encountered an unsupported item:', err);
        for (const list of Object.values(annotations)) {
          if (!Array.isArray(list)) continue;
          for (const a of list) {
            if (
              ['text', 'sticky-note', 'rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape', 'stamp'].includes(a.type) ||
              (a.type === 'highlighter' && 'quadPoints' in a)
            ) {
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
    const selectedIndices = opts.pageIndices?.length
      ? [...new Set(opts.pageIndices)].filter((i) => i >= 0 && i < pages.length).sort((a, b) => a - b)
      : opts.pageRange
        ? Array.from(
            { length: Math.max(0, opts.pageRange.end - opts.pageRange.start + 1) },
            (_, offset) => opts.pageRange!.start - 1 + offset
          ).filter((i) => i >= 0 && i < pages.length)
        : pages.map((_, index) => index);

    const compositeStateByPage = collectCompositeAnnotationsByPage(annotations, selectedIndices, fallbackBakedIds);
    const tintByPage = new Map<number, Uint8Array>();
    for (const item of req.preRenderedTints ?? []) {
      tintByPage.set(item.pageIndex, item.jpgBytes);
    }
    const rasterRunsByPageRun = new Map<string, { cropRect: BoundingBox; pngBytes: Uint8Array }>();
    for (const item of req.preRenderedRasterRuns ?? []) {
      rasterRunsByPageRun.set(`${item.pageIndex}:${item.runIndex}`, {
        cropRect: item.cropRect,
        pngBytes: item.pngBytes,
      });
    }
    const compositesByPage = new Map<number, { compHash: string; cropRect: BoundingBox; pngBytes: Uint8Array }>();
    for (const item of req.preRenderedComposites ?? []) {
      compositesByPage.set(item.pageIndex, {
        compHash: item.compHash,
        cropRect: item.cropRect,
        pngBytes: item.pngBytes,
      });
    }

    const latexFontCache: { standard?: PDFFont; unicode?: PDFFont | null } = {};
    const getFontBytesOrNull = req.unicodeFontBytes ? async () => req.unicodeFontBytes! : null;

    postProgress(52);
    for (const i of selectedIndices) {
      const pdfPage = pages[i];
      const pageAnnotations = annotations[i] || [];
      const pageLatexAnns = pageAnnotations.filter((a): a is LatexAnnotation => a.type === 'latex');
      const metrics = getPageBoxMetrics(pdfPage);
      const { boxX, boxY, width, height } = metrics;

      removeFormulaStreams(pdfDoc, pdfPage);

      if (opts.isTintExport) {
        const jpgBytes = tintByPage.get(i);
        if (!jpgBytes) throw new Error(`Missing pre-rendered tinted page ${i + 1}`);
        const embeddedImg = await pdfDoc.embedJpg(jpgBytes);
        isolatePageContentStream(pdfDoc, pdfPage);
        pdfPage.drawImage(embeddedImg, { x: boxX, y: boxY, width, height, opacity: 1.0 });
        if (opts.flatten) {
          if (pageLatexAnns.length > 0) {
            for (const ann of pageLatexAnns) {
              await drawFormula(pdfDoc, pdfPage, ann, metrics, true);
            }
            await embedSelectableLatexTextLayerWithFontBytes(
              pdfDoc,
              pdfPage,
              pageLatexAnns,
              metrics,
              latexFontCache,
              opts.flatten,
              getFontBytesOrNull
            );
          }
          continue;
        }
      }

      if (opts.flatten) {
        if (pageAnnotations.length === 0) continue;
        isolatePageContentStream(pdfDoc, pdfPage);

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

        for (let rIdx = 0; rIdx < runs.length; rIdx++) {
          const run = runs[rIdx];
          if (run.kind === 'latex') {
            for (const ann of run.items) {
              if (ann.type === 'latex') await drawFormula(pdfDoc, pdfPage, ann, metrics, true);
            }
          } else if (run.kind === 'vector') {
            flattenVectorAnnotationsToPage(pdfDoc, pdfPage, run.items, metrics);
          } else {
            const preRun = rasterRunsByPageRun.get(`${i}:${rIdx}`);
            if (!preRun) continue;
            const embeddedPng = await pdfDoc.embedPng(preRun.pngBytes);
            const pdfRect = screenRectToPdfRect(preRun.cropRect, metrics);
            pdfPage.drawImage(embeddedPng, {
              x: pdfRect.x,
              y: pdfRect.y,
              width: pdfRect.width,
              height: pdfRect.height,
              opacity: 1.0,
            });
          }
        }
        if (pageLatexAnns.length > 0) {
          await embedSelectableLatexTextLayerWithFontBytes(
            pdfDoc,
            pdfPage,
            pageLatexAnns,
            metrics,
            latexFontCache,
            opts.flatten,
            getFontBytesOrNull
          );
        }
        continue;
      }

      if (pageLatexAnns.length > 0) {
        isolatePageContentStream(pdfDoc, pdfPage);
        if (opts.embedCompositeAnnotations !== false) {
          for (const ann of pageLatexAnns) await drawFormula(pdfDoc, pdfPage, ann, metrics, false);
        }
        await embedSelectableLatexTextLayerWithFontBytes(
          pdfDoc,
          pdfPage,
          pageLatexAnns,
          metrics,
          latexFontCache,
          opts.flatten,
          getFontBytesOrNull
        );
      }

      if (opts.embedCompositeAnnotations !== false) {
        const compositeAnns = (compositeStateByPage[i] || []).filter(
          (a) => a.type !== 'latex' && !(a.type === 'link' && a.style === 'invisible')
        );
        if (compositeAnns.length === 0) {
          stripCompositeStampOnPage(pdfDoc, pdfPage);
          continue;
        }
        const preRendered = compositesByPage.get(i);
        if (!preRendered) continue;
        await embedPreRenderedCompositeStampOnPage(
          pdfDoc,
          pdfPage,
          i,
          preRendered.compHash,
          preRendered.cropRect,
          preRendered.pngBytes,
          metrics
        );
      }
    }

    postProgress(72);
    const saveOpts = {
      useObjectStreams: false,
      updateFieldAppearances: formsModified && !opts.flatten,
      objectsPerTick: 2500,
    };

    const docSnapshot = {
      userBookmarks: req.userBookmarks,
      formValues: req.formValues,
    };

    let outBytes: Uint8Array;
    if (opts.pageRange || opts.pageIndices?.length) {
      const selectedDocument = await PDFDocument.create();
      const copiedPages = await selectedDocument.copyPages(pdfDoc, selectedIndices);
      copiedPages.forEach((page) => selectedDocument.addPage(page));
      syncVEditorLinkAnnotations(selectedDocument, selectedDocument.getPages(), selectedIndices, annotations);
      applyVEditorCatalogState(selectedDocument.catalog, docSnapshot, compositeStateByPage, opts.flatten, selectedIndices);
      outBytes = opts.password
        ? await encryptAndSavePdfDocument(selectedDocument, opts.password)
        : await selectedDocument.save(saveOpts);
    } else {
      syncVEditorLinkAnnotations(
        pdfDoc,
        pages,
        pages.map((_, idx) => idx),
        annotations
      );
      applyVEditorCatalogState(pdfDoc.catalog, docSnapshot, compositeStateByPage, opts.flatten);
      outBytes = opts.password
        ? await encryptAndSavePdfDocument(pdfDoc, opts.password)
        : await pdfDoc.save(saveOpts);
    }

    // In-place Save keeps session bytes unrotated. Reuse the parsed document
    // for the disk version instead of loading the serialized PDF in the UI.
    let rotatedCopy: Uint8Array | undefined;
    if (opts.includeRotatedCopy && !opts.bakePageRotations && !opts.password && !opts.pageRange && !opts.pageIndices?.length) {
      postProgress(85);
      rotatePages();
      rotatedCopy = await pdfDoc.save({ ...saveOpts, updateFieldAppearances: false });
    }
    postProgress(95);
    const transfer = outBytes.buffer instanceof ArrayBuffer ? [outBytes.buffer] : [];
    if (rotatedCopy?.buffer instanceof ArrayBuffer) transfer.push(rotatedCopy.buffer);
    workerScope.postMessage({ type: 'done', bytes: outBytes, rotatedCopy }, transfer);
  } catch (err: any) {
    workerScope.postMessage({
      type: 'error',
      message: err?.message || String(err),
    });
  }
};
