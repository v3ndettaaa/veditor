/**
 * PDF Export Engine powered by pdf-lib
 * Supports high-resolution annotation flattening and native vector/composite embedding.
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  degrees,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { store } from '../core/store';
import {
  drawWithReadingTint,
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from '../core/reading-tint';
import { pdfEngine } from '../core/pdf-engine';
import { annotationEngine } from '../annotations/engine';
import { normalizeLinkUrl } from '../annotations/tools/link';
import { syncNativeInkAnnotations, stripNativeInkAnnotations } from '../core/native-ink';
import { syncNativeAnnotations, stripImportedNativeAnnotations } from '../core/native-annotations';
import { applyFormValuesToPdfLibDoc } from '../core/pdf-forms';
import { encryptAndSavePdfDocument } from '../core/pdf-encrypt';
import {
  canVectorFlattenAnnotation,
  computeUnionScreenBounds,
  flattenVectorAnnotationsToPage,
  getPageBoxMetrics,
  isolatePageContentStream,
  resolveSafeRasterScale,
  screenPointToPdf,
  screenRectToPdfRect,
  type PageBoxMetrics,
} from '../core/pdf-flatten';
import { latexToSelectableText } from '../core/latex-renderer';
import type { Annotation, DocumentSession, LatexAnnotation, LinkAnnotation } from '../core/types';
import unicodeFontUrl from '@fontsource/vazirmatn/files/vazirmatn-arabic-400-normal.woff?url';

let cachedUnicodeFontBytes: Uint8Array | null = null;

function computeCompositeHash(annotations: Annotation[], pageRot: number, dpi: number): string {
  const payload = `${pageRot}|${dpi}|${JSON.stringify(annotations)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `comp1_${(h >>> 0).toString(36)}_${payload.length}`;
}

async function loadUnicodeFont(): Promise<Uint8Array> {
  if (cachedUnicodeFontBytes) return cachedUnicodeFontBytes;
  const response = await fetch(unicodeFontUrl);
  if (!response.ok) throw new Error('Could not load the bundled Unicode font');
  cachedUnicodeFontBytes = new Uint8Array(await response.arrayBuffer());
  return cachedUnicodeFontBytes;
}

function isWinAnsiSafe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function sanitizeToAscii(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c >= 0x20 && c <= 0x7e ? text[i] : ' ';
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Strips any previously embedded `/VEditorLatexText` invisible-text streams from
 * a PDFPage's `/Contents` so repeated saves never duplicate selectable formula text.
 */
function stripVEditorLatexTextStreams(pdfDoc: PDFDocument, pdfPage: PDFPage): void {
  const contentsKey = PDFName.of('Contents');
  const rawContents = pdfPage.node.get(contentsKey);
  if (!rawContents) return;

  const isLatexTextStream = (item: any): boolean => {
    const resolved = pdfDoc.context.lookup(item);
    if (resolved instanceof PDFStream) {
      return resolved.dict.lookupMaybe(PDFName.of('VEditorLatexText'), PDFNumber)?.asNumber() === 1;
    }
    return false;
  };

  const resolved = pdfDoc.context.lookup(rawContents);
  if (resolved instanceof PDFArray) {
    const kept: any[] = [];
    let removed = false;
    for (let i = 0; i < resolved.size(); i++) {
      const entry = resolved.get(i);
      if (isLatexTextStream(entry)) {
        removed = true;
      } else {
        kept.push(entry);
      }
    }
    if (removed) {
      if (kept.length === 0) {
        pdfPage.node.delete(contentsKey);
      } else {
        pdfPage.node.set(contentsKey, pdfDoc.context.obj(kept));
      }
    }
  } else if (isLatexTextStream(rawContents)) {
    pdfPage.node.delete(contentsKey);
  }
}

/**
 * Embeds a spec-standard PDF invisible selectable text layer (`3 Tr`) aligned
 * precisely to each LaTeX formula's bounding box on the page. Works in both
 * flattened and non-flattened PDFs across Chrome, Acrobat, Preview, Firefox,
 * and veditor — keeping crisp KaTeX visual rendering while making every formula
 * selectable, copyable, and Ctrl+F searchable.
 */
async function embedSelectableLatexTextLayer(
  pdfDoc: PDFDocument,
  pdfPage: PDFPage,
  latexAnns: LatexAnnotation[],
  metrics: PageBoxMetrics,
  fontCache: { standard?: PDFFont; unicode?: PDFFont | null }
): Promise<void> {
  if (latexAnns.length === 0) return;

  const ops: string[] = [];
  let stdFontKey: PDFName | null = null;
  let uniFontKey: PDFName | null = null;

  const ensureStandardFont = async (): Promise<{ font: PDFFont; key: PDFName }> => {
    if (!fontCache.standard) {
      fontCache.standard = await pdfDoc.embedFont(StandardFonts.Helvetica);
    }
    if (!stdFontKey) {
      stdFontKey = pdfPage.node.newFontDictionary('VEdLtxS', fontCache.standard.ref);
    }
    return { font: fontCache.standard, key: stdFontKey };
  };

  const ensureUnicodeFont = async (): Promise<{ font: PDFFont; key: PDFName } | null> => {
    if (fontCache.unicode === undefined) {
      try {
        const bytes = await loadUnicodeFont();
        pdfDoc.registerFontkit(fontkit);
        fontCache.unicode = await pdfDoc.embedFont(bytes, { subset: true });
      } catch (_) {
        fontCache.unicode = null;
      }
    }
    if (!fontCache.unicode) return null;
    if (!uniFontKey) {
      uniFontKey = pdfPage.node.newFontDictionary('VEdLtxU', fontCache.unicode.ref);
    }
    return { font: fontCache.unicode, key: uniFontKey };
  };

  for (const ann of latexAnns) {
    const rawText = latexToSelectableText(ann.latex);
    if (!rawText) continue;

    const b = ann.box;
    if (!b || b.width <= 1 || b.height <= 1) continue;

    let chosenFont: PDFFont;
    let chosenKey: PDFName;
    let textToEncode = rawText;

    if (isWinAnsiSafe(rawText)) {
      const std = await ensureStandardFont();
      chosenFont = std.font;
      chosenKey = std.key;
    } else {
      const uni = await ensureUnicodeFont();
      if (uni) {
        try {
          uni.font.encodeText(rawText);
          chosenFont = uni.font;
          chosenKey = uni.key;
        } catch (_) {
          const std = await ensureStandardFont();
          chosenFont = std.font;
          chosenKey = std.key;
          textToEncode = sanitizeToAscii(rawText);
        }
      } else {
        const std = await ensureStandardFont();
        chosenFont = std.font;
        chosenKey = std.key;
        textToEncode = sanitizeToAscii(rawText);
      }
    }

    if (!textToEncode) continue;

    let encodedHex: string;
    let naturalWidth: number;
    const fontSize = Math.max(6, Math.min(48, b.height * 0.58));
    try {
      encodedHex = chosenFont.encodeText(textToEncode).toString();
      naturalWidth = Math.max(1, chosenFont.widthOfTextAtSize(textToEncode, fontSize));
    } catch (_) {
      continue;
    }

    const targetWidth = Math.max(4, b.width * 0.94);
    const hScalePct = Math.max(5, Math.min(400, (targetWidth / naturalWidth) * 100));

    // Position baseline near visual lower-third of the formula box in screen space
    const screenOrigin = { x: b.x + b.width * 0.03, y: b.y + b.height * 0.74 };
    const [tx, ty] = screenPointToPdf(screenOrigin, metrics);

    // Orient text matrix to match page /Rotate so drag-selection aligns with reading direction
    let a = 1;
    let bMat = 0;
    let c = 0;
    let d = 1;
    if (metrics.pageRot === 90) {
      a = 0; bMat = 1; c = -1; d = 0;
    } else if (metrics.pageRot === 180) {
      a = -1; bMat = 0; c = 0; d = -1;
    } else if (metrics.pageRot === 270) {
      a = 0; bMat = -1; c = 1; d = 0;
    }

    ops.push(
      `q\nBT\n3 Tr\n${chosenKey.toString()} ${fontSize.toFixed(2)} Tf\n${hScalePct.toFixed(2)} Tz\n${a} ${bMat} ${c} ${d} ${tx.toFixed(2)} ${ty.toFixed(2)} Tm\n${encodedHex} Tj\nET\nQ\n`
    );
  }

  if (ops.length === 0) return;

  const stream = pdfDoc.context.flateStream(new TextEncoder().encode(ops.join('')), {
    VEditorLatexText: PDFNumber.of(1),
  });
  const streamRef = pdfDoc.context.register(stream);
  const contentsKey = PDFName.of('Contents');
  const rawContents = pdfPage.node.get(contentsKey);

  if (!rawContents) {
    pdfPage.node.set(contentsKey, streamRef);
    return;
  }

  const resolved = pdfDoc.context.lookup(rawContents);
  if (resolved instanceof PDFArray) {
    resolved.push(streamRef);
  } else if (resolved instanceof PDFStream || rawContents instanceof PDFRef) {
    pdfPage.node.set(contentsKey, pdfDoc.context.obj([rawContents, streamRef]));
  }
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
  /** Optional user password to encrypt the exported PDF with RC4-128 security. */
  password?: string;
  /** Optional explicit document to export (defaults to `store.activeDocument`). */
  document?: DocumentSession;
  /** Optional explicit user page rotations map (defaults to `store.pageRotations`). */
  pageRotations?: Record<number, number>;
}

export class PDFExporter {
  /**
   * Exports document with annotations.
   */
  public async exportPDF(options: PDFExportOptions = { flatten: true, dpi: 150 }): Promise<Uint8Array> {
    const doc = options.document ?? store.activeDocument;
    if (!doc || !doc.fileData) {
      throw new Error('No PDF document loaded to export');
    }
    const userRotations = options.pageRotations ?? store.getPageRotationsForDoc(doc.id);

    // Load original PDF using pdf-lib to preserve structure and metadata
    const pdfDoc = await PDFDocument.load(doc.fileData, { ignoreEncryption: true, updateMetadata: false });
    const formsModified = applyFormValuesToPdfLibDoc(pdfDoc, doc.formValues, options.flatten);
    const fallbackBakedIds = new Set<string>();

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
      const normalizedAnnotations: Record<number, any[]> = {};
      for (const [pageKey, list] of Object.entries(doc.annotations)) {
        const pageIdx = Number(pageKey);
        if (!Array.isArray(list)) continue;
        normalizedAnnotations[pageIdx] = list
          .filter((a) => {
            if (a.type === 'latex') {
              return false;
            }
            if (a.type === 'stamp' && a.stampType === 'custom') {
              fallbackBakedIds.add(a.id);
              return false;
            }
            if (
              a.type === 'sticky-note' &&
              Array.isArray(a.items) &&
              a.items.some((it: any) =>
                it?.type === 'stamp' ||
                it?.type === 'signature' ||
                it?.type === 'text' ||
                it?.type === 'ellipse' ||
                it?.type === 'arrow' ||
                it?.type === 'measure-distance' ||
                it?.type === 'measure-angle' ||
                it?.type === 'measure-area' ||
                Boolean(it?.rotation) ||
                it?.strokeStyle === 'dashed' ||
                it?.strokeStyle === 'dotted' ||
                (it?.type === 'highlighter' && Array.isArray(it?.quadPoints))
              )
            ) {
              fallbackBakedIds.add(a.id);
              return false;
            }
            return true;
          })
          .map((a) => {
            if (a.type === 'highlighter' && 'quadPoints' in a && Array.isArray(a.quadPoints) && a.quadPoints.length > 0) {
              return { ...a, points: [], blendMode: a.blendMode || 'multiply' };
            }
            return a;
          });
      }

      try {
        await syncNativeAnnotations(pdfDoc, normalizedAnnotations, loadUnicodeFont);
      } catch (err) {
        console.warn('Native annotation sync encountered an unsupported item; falling back to composite bake for affected items:', err);
        for (const list of Object.values(doc.annotations)) {
          if (!Array.isArray(list)) continue;
          for (const a of list) {
            if (['text', 'sticky-note', 'rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'freeform-shape', 'stamp'].includes(a.type) || (a.type === 'highlighter' && 'quadPoints' in a)) {
              fallbackBakedIds.add(a.id);
            }
          }
        }
      }
      syncNativeInkAnnotations(pdfDoc, doc.annotations);
    } else {
      stripImportedNativeAnnotations(pdfDoc);
      stripNativeInkAnnotations(pdfDoc);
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
    const compositeStateByPage: Record<number, any[]> = {};
    for (const i of selectedIndices) {
      const pageAnns = doc.annotations[i] || [];
      const comp = pageAnns.filter(
        (a) =>
          a.type === 'signature' ||
          a.type === 'latex' ||
          a.type === 'measure-distance' ||
          a.type === 'measure-angle' ||
          a.type === 'measure-area' ||
          a.type === 'link' ||
          (a.type === 'stamp' && a.stampType === 'custom') ||
          fallbackBakedIds.has(a.id)
      );
      if (comp.length > 0) {
        compositeStateByPage[i] = comp;
      }
    }

    const latexFontCache: { standard?: PDFFont; unicode?: PDFFont | null } = {};

    for (const i of selectedIndices) {
      const pdfPage = pages[i];
      const pageAnnotations = doc.annotations[i] || [];
      const pageLatexAnns = pageAnnotations.filter((a): a is LatexAnnotation => a.type === 'latex');
      const metrics = getPageBoxMetrics(pdfPage);
      const { boxX, boxY, width, height, pageRot, screenWidth, screenHeight } = metrics;

      // Remove any prior veditor invisible LaTeX text stream before rewriting so re-saves never duplicate text
      stripVEditorLatexTextStreams(pdfDoc, pdfPage);

      const exportTint: ReadingTintMode = options.readingTint
        ? normalizeReadingTint(options.readingTint)
        : (options.darkMode ? 'oled-dark' : 'normal');

      if (exportTint !== 'normal' && typeof document !== 'undefined') {
        // Reading Tint baking: isolate existing content stream, render with safe clamped
        // canvas size through the shared Reading Tint pipeline, and draw onto the page.
        const desiredScale = (options.dpi || 150) / 72;
        const safeScale = resolveSafeRasterScale(screenWidth, screenHeight, desiredScale);
        const totalRotation = store.pageRotations[i] || 0;
        const isDarkTint = isDarkReadingTint(exportTint);

        const rawCanvas = document.createElement('canvas');
        const rendered = await pdfEngine.renderPageAtScale(i, rawCanvas, safeScale, totalRotation);
        if (rendered && rawCanvas.width > 0 && rawCanvas.height > 0) {
          const tintedCanvas = document.createElement('canvas');
          tintedCanvas.width = rawCanvas.width;
          tintedCanvas.height = rawCanvas.height;
          const tintedCtx = tintedCanvas.getContext('2d');
          if (tintedCtx) {
            drawWithReadingTint(tintedCtx, rawCanvas, tintedCanvas.width, tintedCanvas.height, exportTint);

            if (options.flatten && pageAnnotations.length > 0) {
              annotationEngine.setDarkModeOverride(isDarkTint);
              try {
                annotationEngine.renderAnnotationsToCanvas(tintedCtx, i, safeScale, null, null, 'non-highlighter');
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
          }
        }
        if (options.flatten) {
          if (pageLatexAnns.length > 0) {
            await embedSelectableLatexTextLayer(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache);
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
        const runs: Array<{ kind: 'vector' | 'raster'; items: Annotation[] }> = [];
        for (const ann of pageAnnotations) {
          if (ann.type === 'link' && ann.style === 'invisible') continue;
          const kind = canVectorFlattenAnnotation(ann) ? 'vector' : 'raster';
          const prev = runs[runs.length - 1];
          if (prev && prev.kind === kind) {
            prev.items.push(ann);
          } else {
            runs.push({ kind, items: [ann] });
          }
        }

        const desiredScale = (options.dpi || 150) / 72;
        for (const run of runs) {
          if (run.kind === 'vector') {
            flattenVectorAnnotationsToPage(pdfDoc, pdfPage, run.items, metrics);
          } else if (typeof document !== 'undefined') {
            const cropRect = computeUnionScreenBounds(run.items, screenWidth, screenHeight);
            if (!cropRect) continue;
            const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, desiredScale);
            const offCanvas = document.createElement('canvas');
            offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
            offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
            const ctx = offCanvas.getContext('2d');
            if (!ctx) continue;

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
          await embedSelectableLatexTextLayer(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache);
        }
        continue;
      }

      // Non-flattened export: ALWAYS embed invisible selectable/copyable text layer for LaTeX
      // formulas directly into the page content stream so users can drag-select, copy, and
      // Ctrl+F search every formula in external PDF viewers while veditor keeps full editability.
      if (pageLatexAnns.length > 0) {
        isolatePageContentStream(pdfDoc, pdfPage);
        await embedSelectableLatexTextLayer(pdfDoc, pdfPage, pageLatexAnns, metrics, latexFontCache);
      }

      if (options.embedCompositeAnnotations !== false && typeof document !== 'undefined') {
        // Embed composite annotations (signatures, LaTeX visuals, measurements, custom image stamps,
        // and any fallback items) as a removable, ReadOnly tight-bbox /Stamp annotation
        // (`VEditorComposite = 1`) with hash caching so unchanged pages skip PNG encoding!
        const compositeAnns = (compositeStateByPage[i] || []).filter(
          (a) => !(a.type === 'link' && a.style === 'invisible')
        );
        const existingAnnots = pdfPage.node.Annots();
        let existingCompRef: any = null;
        let existingCompHash: string | undefined;
        const keptAnnots: any[] = [];
        let hadExistingComposite = false;

        if (existingAnnots instanceof PDFArray) {
          for (let k = 0; k < existingAnnots.size(); k++) {
            const rawItem = existingAnnots.get(k);
            const d = pdfDoc.context.lookup(rawItem);
            if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1) {
              hadExistingComposite = true;
              existingCompRef = rawItem;
              existingCompHash = d.lookupMaybe(PDFName.of('VEditorCompositeHash'), PDFString)?.decodeText();
              continue;
            }
            keptAnnots.push(rawItem);
          }
        }

        if (compositeAnns.length === 0) {
          if (hadExistingComposite) {
            pdfPage.node.set(PDFName.of('Annots'), pdfDoc.context.obj(keptAnnots));
          }
          continue;
        }

        const compHash = computeCompositeHash(compositeAnns, pageRot, options.dpi || 150);
        if (existingCompRef && existingCompHash === compHash) {
          // Composite stamp is unchanged since last save -> reuse existing ref with 0ms cost!
          continue;
        }

        const cropRect = computeUnionScreenBounds(compositeAnns, screenWidth, screenHeight);
        if (!cropRect) continue;

        const safeScale = resolveSafeRasterScale(cropRect.width, cropRect.height, (options.dpi || 150) / 72);
        const offCanvas = document.createElement('canvas');
        offCanvas.width = Math.max(1, Math.ceil(cropRect.width * safeScale));
        offCanvas.height = Math.max(1, Math.ceil(cropRect.height * safeScale));
        const ctx = offCanvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, offCanvas.width, offCanvas.height);
          ctx.save();
          ctx.translate(-cropRect.x * safeScale, -cropRect.y * safeScale);
          annotationEngine.renderCommittedAnnotations(ctx, compositeAnns, [], safeScale);
          ctx.restore();

          const orientedCanvas = orientCanvasForPdfPage(offCanvas, pageRot);
          const pngBytes = await this.canvasToBytes(orientedCanvas, 'image/png');
          const embeddedPng = await pdfDoc.embedPng(pngBytes);
          const pdfRect = screenRectToPdfRect(cropRect, metrics);

          const rect = [pdfRect.x, pdfRect.y, pdfRect.x + pdfRect.width, pdfRect.y + pdfRect.height];
          const streamOps = `q\n${pdfRect.width.toFixed(4)} 0 0 ${pdfRect.height.toFixed(4)} ${pdfRect.x.toFixed(4)} ${pdfRect.y.toFixed(4)} cm\n/Im0 Do\nQ\n`;
          const formStream = pdfDoc.context.flateStream(streamOps, {
            Type: 'XObject',
            Subtype: 'Form',
            FormType: 1,
            BBox: rect,
            Matrix: [1, 0, 0, 1, 0, 0],
            Resources: {
              XObject: { Im0: embeddedPng.ref }
            }
          });
          const formRef = pdfDoc.context.register(formStream);
          const latexContents = pageLatexAnns
            .map((l) => latexToSelectableText(l.latex))
            .filter(Boolean)
            .join('\n');
          const compDictEntries: Record<string, any> = {
            Type: 'Annot',
            Subtype: 'Stamp',
            NM: PDFHexString.fromText(`veditor-composite-${i}`),
            VEditorComposite: PDFNumber.of(1),
            VEditorCompositeHash: PDFString.of(compHash),
            // Print (4) + ReadOnly (64) = 68 so external viewers do not hijack text drag-selection
            F: PDFNumber.of(68),
            Rect: rect,
            AP: { N: formRef }
          };
          if (latexContents) {
            compDictEntries.Contents = PDFHexString.fromText(latexContents);
          }
          const compDict = pdfDoc.context.obj(compDictEntries) as PDFDict;
          const compRef = pdfDoc.context.register(compDict);
          keptAnnots.push(compRef);
          pdfPage.node.set(PDFName.of('Annots'), pdfDoc.context.obj(keptAnnots));
        }
      }
    }

    const writeVEditorCatalogState = (targetDoc: PDFDocument, pageMapping?: number[]) => {
      if (options.flatten) {
        targetDoc.catalog.delete(PDFName.of('VEditorState'));
        return;
      }
      const rawBookmarks = doc.userBookmarks || [];
      const mappedBookmarks = pageMapping
        ? rawBookmarks
            .map((bm) => {
              const newPageIdx = pageMapping.indexOf(bm.pageIndex);
              return newPageIdx >= 0 ? { ...bm, pageIndex: newPageIdx } : null;
            })
            .filter((bm): bm is NonNullable<typeof bm> => bm !== null)
        : rawBookmarks;

      const mappedComposite: Record<number, any[]> = {};
      if (pageMapping) {
        pageMapping.forEach((origPageIdx, newPageIdx) => {
          const list = compositeStateByPage[origPageIdx];
          if (list && list.length > 0) {
            mappedComposite[newPageIdx] = list.map(a => ({ ...a, pageIndex: newPageIdx }));
          }
        });
      } else {
        for (const [k, list] of Object.entries(compositeStateByPage)) {
          if (list && list.length > 0) mappedComposite[Number(k)] = list;
        }
      }

      const formValues = doc.formValues && Object.keys(doc.formValues).length > 0
        ? doc.formValues
        : undefined;

      if (mappedBookmarks.length === 0 && Object.keys(mappedComposite).length === 0 && !formValues) {
        targetDoc.catalog.delete(PDFName.of('VEditorState'));
        return;
      }

      const statePayload = JSON.stringify({
        version: 4,
        userBookmarks: mappedBookmarks,
        compositeAnnotations: mappedComposite,
        ...(formValues ? { formValues } : {})
      });
      targetDoc.catalog.set(PDFName.of('VEditorState'), PDFHexString.fromText(statePayload));
    };

    const syncVEditorLinkAnnotations = (
      targetDoc: PDFDocument,
      targetPages: PDFPage[],
      pageIndicesInTarget: number[]
    ) => {
      const targetIndexByOrig = new Map<number, number>();
      pageIndicesInTarget.forEach((origIdx, newIdx) => {
        targetIndexByOrig.set(origIdx, newIdx);
      });

      for (let tIdx = 0; tIdx < targetPages.length; tIdx++) {
        const origIdx = pageIndicesInTarget[tIdx];
        const targetPage = targetPages[tIdx];
        const existingAnnots = targetPage.node.Annots();
        const keptAnnots: any[] = [];
        let strippedOld = false;

        if (existingAnnots instanceof PDFArray) {
          for (let k = 0; k < existingAnnots.size(); k++) {
            const rawItem = existingAnnots.get(k);
            const d = targetDoc.context.lookup(rawItem);
            if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorLink'), PDFNumber)?.asNumber() === 1) {
              strippedOld = true;
              continue;
            }
            keptAnnots.push(rawItem);
          }
        }

        const linkAnns = (doc.annotations[origIdx] || []).filter(
          (a): a is LinkAnnotation => a.type === 'link'
        );

        if (linkAnns.length === 0) {
          if (strippedOld) {
            targetPage.node.set(PDFName.of('Annots'), targetDoc.context.obj(keptAnnots));
          }
          continue;
        }

        const metrics = getPageBoxMetrics(targetPage);
        for (const linkAnn of linkAnns) {
          const pdfRect = screenRectToPdfRect(linkAnn.box, metrics);
          const rect = [pdfRect.x, pdfRect.y, pdfRect.x + pdfRect.width, pdfRect.y + pdfRect.height];

          if (linkAnn.targetType === 'page' && typeof linkAnn.targetPageIndex === 'number') {
            const mappedTargetIdx = targetIndexByOrig.get(linkAnn.targetPageIndex);
            if (mappedTargetIdx === undefined) continue;
            const destPage = targetPages[mappedTargetIdx];
            if (!destPage) continue;
            const destMetrics = getPageBoxMetrics(destPage);
            const yRatio = Math.max(0, Math.min(1, linkAnn.targetOffsetYRatio ?? 0));
            const destTopY = destMetrics.boxY + destMetrics.height * (1 - yRatio);
            const linkRef = targetDoc.context.register(
              targetDoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of('Link'),
                Rect: rect,
                Border: [0, 0, 0],
                F: PDFNumber.of(4),
                VEditorLink: PDFNumber.of(1),
                VEditorLinkId: PDFString.of(linkAnn.id),
                Dest: [destPage.ref, PDFName.of('XYZ'), PDFNumber.of(0), PDFNumber.of(destTopY), PDFNull],
              })
            );
            keptAnnots.push(linkRef);
          } else if (linkAnn.targetType === 'url' && linkAnn.url) {
            const validUrl = normalizeLinkUrl(linkAnn.url);
            if (!validUrl) continue;
            const linkRef = targetDoc.context.register(
              targetDoc.context.obj({
                Type: PDFName.of('Annot'),
                Subtype: PDFName.of('Link'),
                Rect: rect,
                Border: [0, 0, 0],
                F: PDFNumber.of(4),
                VEditorLink: PDFNumber.of(1),
                VEditorLinkId: PDFString.of(linkAnn.id),
                A: targetDoc.context.obj({
                  Type: PDFName.of('Action'),
                  S: PDFName.of('URI'),
                  URI: PDFString.of(validUrl),
                }),
              })
            );
            keptAnnots.push(linkRef);
          }
        }
        targetPage.node.set(PDFName.of('Annots'), targetDoc.context.obj(keptAnnots));
      }
    };

    const saveOpts = {
      useObjectStreams: false,
      updateFieldAppearances: formsModified && !options.flatten
    };

    // Copy selected pages into a fresh document. This is more reliable than
    // removing pages in-place across Firefox's pdf-lib worker boundary, and
    // it supports non-contiguous sidebar selections.
    if (options.pageRange || options.pageIndices?.length) {
      const selectedDocument = await PDFDocument.create();
      const copiedPages = await selectedDocument.copyPages(pdfDoc, selectedIndices);
      copiedPages.forEach(page => selectedDocument.addPage(page));
      syncVEditorLinkAnnotations(selectedDocument, selectedDocument.getPages(), selectedIndices);
      writeVEditorCatalogState(selectedDocument, selectedIndices);
      if (options.password) {
        return encryptAndSavePdfDocument(selectedDocument, options.password);
      }
      return selectedDocument.save(saveOpts);
    }

    syncVEditorLinkAnnotations(pdfDoc, pages, pages.map((_, idx) => idx));
    writeVEditorCatalogState(pdfDoc);
    if (options.password) {
      return encryptAndSavePdfDocument(pdfDoc, options.password);
    }
    return await pdfDoc.save(saveOpts);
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
  public async saveToFileWithResult(bytes: Uint8Array, defaultName: string): Promise<{ handle: any | null; cancelled: boolean }> {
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
        const writable = await handle.createWritable();
        await writable.write(bytes as any);
        await writable.close();
        return { handle, cancelled: false };
      } catch (err: any) {
        if (err.name === 'AbortError') return { handle: null, cancelled: true }; // User cancelled
      }
    }

    // Direct download fallback (Firefox & Safari)
    const blob = new Blob([bytes as any], { type: 'application/pdf' });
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
