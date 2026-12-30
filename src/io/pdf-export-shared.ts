/**
 * Shared DOM-free PDF export helpers reused across full exports (`export-pdf.ts`),
 * Web Worker serialization (`pdf-save.worker.ts`), and ISO 32000-1 incremental
 * updates (`pdf-incremental.ts`).
 */

import { decodePdfText, encodePdfText } from '../core/pdf-hex';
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
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { normalizeLinkUrl } from '../annotations/tools/link';
import { formulaMatrix } from '../core/pdf-formula';
import {
  getPageBoxMetrics,
  screenRectToPdfRect,
  type PageBoxMetrics,
} from '../core/pdf-flatten';
import { latexToSelectableText } from '../core/latex-renderer';
import type {
  Annotation,
  BoundingBox,
  DocumentSession,
  LatexAnnotation,
  LinkAnnotation,
  UserBookmarkItem,
} from '../core/types';

export interface PreRenderedCompositeStamp {
  compHash: string;
  cropRect: BoundingBox;
  pngBytes: Uint8Array;
}

export interface PageLinkDestTarget {
  ref: PDFRef;
  metrics: PageBoxMetrics;
}

export function computeCompositeHash(annotations: Annotation[], pageRot: number, dpi: number): string {
  const payload = `${pageRot}|${dpi}|${JSON.stringify(annotations)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `comp1_${(h >>> 0).toString(36)}_${payload.length}`;
}

export function isWinAnsiSafe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function sanitizeToAscii(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c >= 0x20 && c <= 0x7e ? text[i] : ' ';
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

export async function embedSelectableLatexTextLayerWithFontBytes(
  pdfDoc: PDFDocument,
  pdfPage: PDFPage,
  latexAnns: LatexAnnotation[],
  metrics: PageBoxMetrics,
  fontCache: { standard?: PDFFont; unicode?: PDFFont | null },
  flattened: boolean,
  getUnicodeFontBytes: (() => Promise<Uint8Array>) | null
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
      if (!getUnicodeFontBytes) {
        fontCache.unicode = null;
      } else {
        try {
          const bytes = await getUnicodeFontBytes();
          pdfDoc.registerFontkit(fontkit);
          fontCache.unicode = await pdfDoc.embedFont(bytes, { subset: true });
        } catch (_) {
          fontCache.unicode = null;
        }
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

    if (!textToEncode) textToEncode = '?';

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
    const hScalePct = targetWidth / naturalWidth * 100;
    const actualText = PDFHexString.fromText(rawText);
    ops.push([
      'q', formulaMatrix(ann, metrics) + ' cm',
      `/Span << /ActualText ${actualText} >> BDC`,
      'BT', '3 Tr', `${chosenKey} ${fontSize.toFixed(2)} Tf`,
      `${hScalePct.toFixed(5)} Tz`,
      `1 0 0 1 ${(b.width * 0.03).toFixed(3)} ${(b.height * 0.26).toFixed(3)} Tm`,
      `${encodedHex} Tj`, 'ET', 'EMC', 'Q', ''
    ].join('\n'));
  }

  if (ops.length === 0) return;

  const stream = pdfDoc.context.flateStream(new TextEncoder().encode(ops.join('')), {
    VEditorLatexText: PDFNumber.of(1),
    VEditorFlattened: PDFNumber.of(flattened ? 1 : 0),
  });
  pdfPage.node.addContentStream(pdfDoc.context.register(stream));
}

export function buildNormalizedNativeAnnotationsMap(
  annotations: Record<number, Annotation[]>,
  fallbackBakedIds: Set<string>
): Record<number, any[]> {
  const normalizedAnnotations: Record<number, any[]> = {};
  for (const [pageKey, list] of Object.entries(annotations)) {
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
  return normalizedAnnotations;
}

export function collectCompositeAnnotationsByPage(
  annotations: Record<number, Annotation[]>,
  pageIndices: number[],
  fallbackBakedIds: Set<string>
): Record<number, any[]> {
  const compositeStateByPage: Record<number, any[]> = {};
  for (const i of pageIndices) {
    const pageAnns = annotations[i] || [];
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
  return compositeStateByPage;
}

export async function embedPreRenderedCompositeStampOnPage(
  pdfDoc: PDFDocument,
  pdfPage: PDFPage,
  pageIndexForName: number,
  compHash: string,
  cropRect: BoundingBox,
  pngBytes: Uint8Array,
  metrics: PageBoxMetrics
): Promise<boolean> {
  const existingAnnots = pdfPage.node.Annots();
  let existingCompRef: any = null;
  let existingCompHash: string | undefined;
  const keptAnnots: any[] = [];

  if (existingAnnots instanceof PDFArray) {
    for (let k = 0; k < existingAnnots.size(); k++) {
      const rawItem = existingAnnots.get(k);
      const d = pdfDoc.context.lookup(rawItem);
      if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1) {
        existingCompRef = rawItem;
        existingCompHash = d.lookupMaybe(PDFName.of('VEditorCompositeHash'), PDFString)?.decodeText();
        continue;
      }
      keptAnnots.push(rawItem);
    }
  }

  if (existingCompRef && existingCompHash === compHash) {
    return false;
  }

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
  const compDictEntries: Record<string, any> = {
    Type: 'Annot',
    Subtype: 'Stamp',
    NM: PDFHexString.fromText(`veditor-composite-${pageIndexForName}`),
    VEditorComposite: PDFNumber.of(1),
    VEditorCompositeHash: PDFString.of(compHash),
    // Print (4) + ReadOnly (64) = 68 so external viewers do not hijack text drag-selection
    F: PDFNumber.of(68),
    Rect: rect,
    AP: { N: formRef }
  };
  const compDict = pdfDoc.context.obj(compDictEntries) as PDFDict;
  const compRef = pdfDoc.context.register(compDict);
  keptAnnots.push(compRef);
  pdfPage.node.set(PDFName.of('Annots'), pdfDoc.context.obj(keptAnnots));
  return true;
}

export function stripCompositeStampOnPage(pdfDoc: PDFDocument, pdfPage: PDFPage): boolean {
  const existingAnnots = pdfPage.node.Annots();
  if (!(existingAnnots instanceof PDFArray)) return false;
  const keptAnnots: any[] = [];
  let hadExistingComposite = false;
  for (let k = 0; k < existingAnnots.size(); k++) {
    const rawItem = existingAnnots.get(k);
    const d = pdfDoc.context.lookup(rawItem);
    if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('VEditorComposite'), PDFNumber)?.asNumber() === 1) {
      hadExistingComposite = true;
      continue;
    }
    keptAnnots.push(rawItem);
  }
  if (hadExistingComposite) {
    pdfPage.node.set(PDFName.of('Annots'), pdfDoc.context.obj(keptAnnots));
  }
  return hadExistingComposite;
}

export function syncVEditorLinkAnnotations(
  targetDoc: PDFDocument,
  targetPages: PDFPage[],
  pageIndicesInTarget: number[],
  annotations: Record<number, Annotation[]>,
  externalPageLookup?: (origPageIndex: number) => PageLinkDestTarget | undefined
): void {
  const targetByOrig = new Map<number, PageLinkDestTarget>();
  for (let tIdx = 0; tIdx < targetPages.length; tIdx++) {
    const origIdx = pageIndicesInTarget[tIdx];
    const p = targetPages[tIdx];
    targetByOrig.set(origIdx, {
      ref: p.ref,
      metrics: getPageBoxMetrics(p),
    });
  }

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

    const linkAnns = (annotations[origIdx] || []).filter(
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
        const dest = targetByOrig.get(linkAnn.targetPageIndex) ?? externalPageLookup?.(linkAnn.targetPageIndex);
        if (!dest) continue;
        const yRatio = Math.max(0, Math.min(1, linkAnn.targetOffsetYRatio ?? 0));
        const destTopY = dest.metrics.boxY + dest.metrics.height * (1 - yRatio);
        const linkRef = targetDoc.context.register(
          targetDoc.context.obj({
            Type: PDFName.of('Annot'),
            Subtype: PDFName.of('Link'),
            Rect: rect,
            Border: [0, 0, 0],
            F: PDFNumber.of(4),
            VEditorLink: PDFNumber.of(1),
            VEditorLinkId: PDFString.of(linkAnn.id),
            Dest: [dest.ref, PDFName.of('XYZ'), PDFNumber.of(0), PDFNumber.of(destTopY), PDFNull],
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
}

export interface ApplyVEditorCatalogStateOptions {
  /**
   * When `pageMapping` is provided (selected-page export), restricts persisted
   * `formValues` strictly to field names present on the selected pages.
   * Defaults to an empty set (fail-closed) when `pageMapping` is provided.
   */
  allowedFormFieldNames?: ReadonlySet<string>;
  /**
   * For radio groups whose widgets were partially pruned on page selection,
   * restricts persisted values to options that remain on the selected pages.
   */
  allowedRadioValuesByField?: ReadonlyMap<string, ReadonlySet<string>>;
}

function remapCompositeAnnotationForSelection(
  ann: any,
  newPageIdx: number,
  pageIndexMap: ReadonlyMap<number, number>
): any | null {
  if (!ann || typeof ann !== 'object') return null;

  if (ann.type === 'link' && ann.targetType === 'page') {
    const remappedTarget =
      typeof ann.targetPageIndex === 'number'
        ? pageIndexMap.get(ann.targetPageIndex)
        : undefined;
    if (remappedTarget === undefined) {
      // Target page was omitted from this selection -> drop the internal link
      // so stale/omitted page references never travel or break on re-save.
      return null;
    }
    return {
      ...ann,
      pageIndex: newPageIdx,
      targetPageIndex: remappedTarget,
    };
  }

  if (ann.type === 'sticky-note' && Array.isArray(ann.items)) {
    const mappedItems = ann.items
      .map((item: any) => remapCompositeAnnotationForSelection(item, newPageIdx, pageIndexMap))
      .filter((item: any) => item !== null);
    return {
      ...ann,
      pageIndex: newPageIdx,
      items: mappedItems,
    };
  }

  return { ...ann, pageIndex: newPageIdx };
}

export function applyVEditorCatalogState(
  catalog: PDFDict,
  doc: Pick<DocumentSession, 'userBookmarks' | 'formValues'>,
  compositeStateByPage: Record<number, any[]>,
  flatten: boolean,
  pageMapping?: number[],
  options?: ApplyVEditorCatalogStateOptions
): void {
  if (flatten) {
    catalog.delete(PDFName.of('VEditorState'));
    return;
  }

  const pageIndexMap = pageMapping
    ? new Map<number, number>(pageMapping.map((origIdx, newIdx) => [origIdx, newIdx]))
    : undefined;

  const rawBookmarks = doc.userBookmarks || [];
  const mappedBookmarks = pageIndexMap
    ? rawBookmarks
        .map((bm) => {
          const newPageIdx = pageIndexMap.get(bm.pageIndex);
          return newPageIdx !== undefined ? { ...bm, pageIndex: newPageIdx } : null;
        })
        .filter((bm): bm is NonNullable<typeof bm> => bm !== null)
    : rawBookmarks;

  const mappedComposite: Record<number, any[]> = {};
  if (pageMapping && pageIndexMap) {
    pageMapping.forEach((origPageIdx, newPageIdx) => {
      const list = compositeStateByPage[origPageIdx];
      if (list && list.length > 0) {
        const mappedList = list
          .map((a) => remapCompositeAnnotationForSelection(a, newPageIdx, pageIndexMap))
          .filter((a) => a !== null);
        if (mappedList.length > 0) {
          mappedComposite[newPageIdx] = mappedList;
        }
      }
    });
  } else {
    for (const [k, list] of Object.entries(compositeStateByPage)) {
      if (list && list.length > 0) mappedComposite[Number(k)] = list;
    }
  }

  let formValues: Record<string, string | boolean> | undefined;
  if (doc.formValues && Object.keys(doc.formValues).length > 0) {
    if (pageMapping) {
      const allowedNames = options?.allowedFormFieldNames;
      if (allowedNames && allowedNames.size > 0) {
        const filtered: Record<string, string | boolean> = {};
        for (const [key, val] of Object.entries(doc.formValues)) {
          if (!allowedNames.has(key)) continue;
          const allowedRadioVals = options?.allowedRadioValuesByField?.get(key);
          if (allowedRadioVals && !allowedRadioVals.has(String(val))) {
            continue;
          }
          filtered[key] = val;
        }
        if (Object.keys(filtered).length > 0) {
          formValues = filtered;
        }
      }
    } else {
      formValues = doc.formValues;
    }
  }

  if (mappedBookmarks.length === 0 && Object.keys(mappedComposite).length === 0 && !formValues) {
    catalog.delete(PDFName.of('VEditorState'));
    return;
  }

  const statePayload = JSON.stringify({
    version: 4,
    userBookmarks: mappedBookmarks,
    compositeAnnotations: mappedComposite,
    ...(formValues ? { formValues } : {})
  });
  catalog.set(PDFName.of('VEditorState'), encodePdfText(statePayload));
}

export function parseVEditorStateFromCatalog(
  catalog: PDFDict,
  context: PDFDocument['context']
): {
  userBookmarks: UserBookmarkItem[];
  compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }>;
  formValues: Record<string, string | boolean>;
} {
  const userBookmarks: UserBookmarkItem[] = [];
  const compositeAnnotations: Array<{ pageIndex: number; annotation: Annotation }> = [];
  const formValues: Record<string, string | boolean> = {};
  try {
    const rawObj = context.lookup(catalog.get(PDFName.of('VEditorState')));
    const jsonStr =
      rawObj instanceof PDFHexString || rawObj instanceof PDFString
        ? decodePdfText(rawObj)
        : undefined;
    if (!jsonStr) return { userBookmarks, compositeAnnotations, formValues };
    const parsed = JSON.parse(jsonStr);
    if (Array.isArray(parsed?.userBookmarks)) {
      for (const bm of parsed.userBookmarks) {
        if (bm && typeof bm.id === 'string' && typeof bm.title === 'string' && typeof bm.pageIndex === 'number') {
          userBookmarks.push({
            id: bm.id,
            title: bm.title,
            pageIndex: bm.pageIndex,
            ...(typeof bm.note === 'string' && bm.note.trim() ? { note: bm.note.trim() } : {}),
            createdAt: typeof bm.createdAt === 'number' ? bm.createdAt : Date.now(),
            ...(typeof bm.updatedAt === 'number' ? { updatedAt: bm.updatedAt } : {})
          });
        }
      }
    }
    if (parsed?.compositeAnnotations && typeof parsed.compositeAnnotations === 'object') {
      for (const [pageKey, list] of Object.entries(parsed.compositeAnnotations)) {
        const pageIndex = Number(pageKey);
        if (!Number.isInteger(pageIndex) || pageIndex < 0 || !Array.isArray(list)) continue;
        for (const ann of list) {
          if (ann && typeof ann === 'object' && typeof (ann as any).id === 'string' && typeof (ann as any).type === 'string') {
            compositeAnnotations.push({ pageIndex, annotation: { ...(ann as Annotation), pageIndex } });
          }
        }
      }
    }
    if (parsed?.formValues && typeof parsed.formValues === 'object') {
      for (const [key, val] of Object.entries(parsed.formValues)) {
        if (typeof val === 'string' || typeof val === 'boolean') {
          formValues[key] = val;
        }
      }
    }
  } catch {
    // Ignore malformed VEditorState payload
  }
  return { userBookmarks, compositeAnnotations, formValues };
}
