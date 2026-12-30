import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFField,
  PDFFont,
  PDFForm,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PDFStream,
  PDFString,
  PDFTextField,
  PDFDropdown,
  PDFOptionList,
  PDFCheckBox,
  PDFRadioGroup,
  PDFSignature,
  StandardFonts,
  TextAlignment,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { FormAppearanceError } from './pdf-export-validation';
import { isolatePageContentStream, registerPageXObject, appendPageContentStream } from './pdf-flatten';

export interface ApplyFormValuesOptions {
  flatten?: boolean;
  getUnicodeFont?: () => Promise<Uint8Array>;
  unicodeFontBytes?: Uint8Array;
  unicodeFont?: PDFFont;
}

const RTL_STRONG_REGEX = /[\u0590-\u05FF\u0600-\u065F\u066E-\u06EF\u06FA-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const RTL_DIGIT_REGEX = /[\u0660-\u0669\u06F0-\u06F9]/;
const LTR_STRONG_REGEX = /[A-Za-z\u00C0-\u024F]/;
const ASCII_DIGIT_REGEX = /[0-9]/;
const BIDI_CONTROL_REGEX = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const TF_REGEX = /\/([^\0\t\n\f\r ]+)[\0\t\n\f\r ]+(\d*\.\d+|\d+)[\0\t\n\f\r ]+Tf/g;
const COLOR_REGEX = /(\d*\.\d+|\d+)[\0\t\n\f\r ]*(\d*\.\d+|\d+)?[\0\t\n\f\r ]*(\d*\.\d+|\d+)?[\0\t\n\f\r ]*(\d*\.\d+|\d+)?[\0\t\n\f\r ]+(g|rg|k)/g;

/**
 * Returns true if any string value in `formValues` contains characters outside
 * the printable ASCII / WinAnsi range and therefore may require an embedded
 * Unicode font.
 */
export function formValuesNeedUnicodeFont(formValues?: Record<string, string | boolean>): boolean {
  if (!formValues) return false;
  for (const val of Object.values(formValues)) {
    if (typeof val !== 'string') continue;
    if (!isAsciiWinAnsi(val)) return true;
  }
  return false;
}

function isAsciiWinAnsi(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function canStandardFontEncode(font: PDFFont, text: string): boolean {
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Number(n.toFixed(4)).toString();
}

function parseLastFontSize(da: string | undefined): number | undefined {
  if (!da) return undefined;
  let last: number | undefined;
  TF_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TF_REGEX.exec(da)) !== null) {
    const sz = Number(m[2]);
    if (Number.isFinite(sz)) last = sz;
  }
  return last;
}

function parseLastColorOp(da: string | undefined): string | undefined {
  if (!da) return undefined;
  let last: string | undefined;
  COLOR_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COLOR_REGEX.exec(da)) !== null) {
    const space = m[5];
    if (space === 'g' && m[1]) {
      last = `${m[1]} g`;
    } else if (space === 'rg' && m[1] && m[2] && m[3]) {
      last = `${m[1]} ${m[2]} ${m[3]} rg`;
    } else if (space === 'k' && m[1] && m[2] && m[3] && m[4]) {
      last = `${m[1]} ${m[2]} ${m[3]} ${m[4]} k`;
    }
  }
  return last;
}

function componentsToFillOp(components: number[] | undefined): string | undefined {
  if (!components || components.length === 0) return undefined;
  if (components.length === 1) return `${fmt(components[0])} g`;
  if (components.length === 3) return `${fmt(components[0])} ${fmt(components[1])} ${fmt(components[2])} rg`;
  if (components.length === 4) {
    return `${fmt(components[0])} ${fmt(components[1])} ${fmt(components[2])} ${fmt(components[3])} k`;
  }
  return undefined;
}

function componentsToStrokeOp(components: number[] | undefined): string | undefined {
  if (!components || components.length === 0) return undefined;
  if (components.length === 1) return `${fmt(components[0])} G`;
  if (components.length === 3) return `${fmt(components[0])} ${fmt(components[1])} ${fmt(components[2])} RG`;
  if (components.length === 4) {
    return `${fmt(components[0])} ${fmt(components[1])} ${fmt(components[2])} ${fmt(components[3])} K`;
  }
  return undefined;
}

interface VisualSegment {
  text: string;
  useUnicode: boolean;
  /** True for Persian/Arabic-Indic digit runs that fontkit would otherwise reverse. */
  digitPerChar?: boolean;
}

type RunKind = 'rtl' | 'rtl-digit' | 'ltr' | 'neutral';

function detectBaseDirectionRtl(line: string): boolean {
  for (const ch of line) {
    if (RTL_STRONG_REGEX.test(ch)) return true;
    if (LTR_STRONG_REGEX.test(ch)) return false;
  }
  return false;
}

function classifyChar(ch: string): RunKind {
  if (RTL_DIGIT_REGEX.test(ch)) return 'rtl-digit';
  if (RTL_STRONG_REGEX.test(ch) || ch === '\u200c' || ch === '\u200d') return 'rtl';
  if (LTR_STRONG_REGEX.test(ch) || ASCII_DIGIT_REGEX.test(ch)) return 'ltr';
  return 'neutral';
}

function buildVisualSegmentsForLine(
  rawLine: string,
  unicodeFont: PDFFont,
  unicodeCharSet: ReadonlySet<number>,
  latinFont: PDFFont
): { segments: VisualSegment[]; isRtlBase: boolean } {
  const cleaned = rawLine.replace(BIDI_CONTROL_REGEX, '');
  if (!cleaned) return { segments: [], isRtlBase: false };

  const isRtlBase = detectBaseDirectionRtl(cleaned);

  // Verify every printable character is supported by either the embedded Unicode
  // font or the standard Latin font before generating any appearance operators.
  for (const ch of cleaned) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x20 || cp === 0x09 || cp === 0xa0) continue;
    const inUnicode = unicodeCharSet.has(cp);
    const inLatin = canStandardFontEncode(latinFont, ch);
    if (!inUnicode && !inLatin) {
      throw new FormAppearanceError(
        `Cannot render form character U+${cp.toString(16).toUpperCase().padStart(4, '0')} with available fonts.`
      );
    }
  }

  // Partition into coarse directional runs
  const rawRuns: Array<{ kind: RunKind; text: string }> = [];
  for (const ch of cleaned) {
    const kind = classifyChar(ch);
    const prev = rawRuns[rawRuns.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += ch;
    } else {
      rawRuns.push({ kind, text: ch });
    }
  }

  // Merge neutral spaces/chars that exist in unicodeCharSet between RTL runs so
  // fontkit shapes and orders entire Persian phrases continuously.
  const mergedRuns: Array<{ kind: RunKind; text: string }> = [];
  for (let i = 0; i < rawRuns.length; i++) {
    const cur = rawRuns[i];
    const prev = mergedRuns[mergedRuns.length - 1];
    const next = rawRuns[i + 1];
    if (
      cur.kind === 'neutral' &&
      prev?.kind === 'rtl' &&
      next?.kind === 'rtl' &&
      Array.from(cur.text).every((c) => unicodeCharSet.has(c.codePointAt(0)!))
    ) {
      prev.text += cur.text + next.text;
      i++;
      continue;
    }
    if (
      cur.kind === 'neutral' &&
      prev?.kind === 'ltr' &&
      next?.kind === 'ltr' &&
      canStandardFontEncode(latinFont, cur.text)
    ) {
      prev.text += cur.text + next.text;
      i++;
      continue;
    }
    mergedRuns.push({ ...cur });
  }

  // Order runs visually left-to-right
  const orderedRuns = isRtlBase ? [...mergedRuns].reverse() : mergedRuns;

  // Convert each ordered run into concrete font-bound visual segments
  const segments: VisualSegment[] = [];
  for (const run of orderedRuns) {
    if (run.kind === 'rtl') {
      // Split if any char inside an RTL run is unexpectedly missing from unicodeCharSet
      for (const ch of run.text) {
        const cp = ch.codePointAt(0)!;
        const useUnicode = unicodeCharSet.has(cp);
        const last = segments[segments.length - 1];
        if (last && last.useUnicode === useUnicode && !last.digitPerChar) {
          last.text += ch;
        } else {
          segments.push({ text: ch, useUnicode });
        }
      }
    } else if (run.kind === 'rtl-digit') {
      // Encode Persian/Arabic-Indic digits left-to-right individually because
      // fontkit's ArabicShaper reverses multi-character Arabic-script runs.
      segments.push({ text: run.text, useUnicode: true, digitPerChar: true });
    } else {
      for (const ch of run.text) {
        const cp = ch.codePointAt(0)!;
        const useLatin = canStandardFontEncode(latinFont, ch);
        const useUnicode = !useLatin && unicodeCharSet.has(cp);
        const last = segments[segments.length - 1];
        if (last && last.useUnicode === useUnicode && !last.digitPerChar) {
          last.text += ch;
        } else {
          segments.push({ text: ch, useUnicode });
        }
      }
    }
  }

  // Confirm fontkit/pdf-lib can encode every segment without error
  for (const seg of segments) {
    const f = seg.useUnicode ? unicodeFont : latinFont;
    if (seg.digitPerChar) {
      for (const ch of seg.text) f.encodeText(ch);
    } else {
      f.encodeText(seg.text);
    }
  }

  return { segments, isRtlBase };
}

function measureVisualSegments(
  segments: VisualSegment[],
  unicodeFont: PDFFont,
  latinFont: PDFFont,
  fontSize: number
): number {
  let width = 0;
  for (const seg of segments) {
    const f = seg.useUnicode ? unicodeFont : latinFont;
    if (seg.digitPerChar) {
      for (const ch of seg.text) {
        width += f.widthOfTextAtSize(ch, fontSize);
      }
    } else {
      width += f.widthOfTextAtSize(seg.text, fontSize);
    }
  }
  return width;
}

function wrapTextForMultiline(
  rawText: string,
  maxWidth: number,
  unicodeFont: PDFFont,
  unicodeCharSet: ReadonlySet<number>,
  latinFont: PDFFont,
  fontSize: number
): string[] {
  const paragraphs = rawText.split(/\r\n|\r|\n/);
  const out: string[] = [];
  for (const para of paragraphs) {
    if (!para || maxWidth <= 8) {
      out.push(para);
      continue;
    }
    const { segments } = buildVisualSegmentsForLine(para, unicodeFont, unicodeCharSet, latinFont);
    if (measureVisualSegments(segments, unicodeFont, latinFont, fontSize) <= maxWidth) {
      out.push(para);
      continue;
    }
    const words = para.split(/(\s+)/);
    let current = '';
    for (const token of words) {
      const candidate = current + token;
      const candSegs = buildVisualSegmentsForLine(candidate, unicodeFont, unicodeCharSet, latinFont).segments;
      if (current && measureVisualSegments(candSegs, unicodeFont, latinFont, fontSize) > maxWidth) {
        out.push(current.trimEnd());
        current = token.trimStart();
      } else {
        current = candidate;
      }
    }
    if (current) out.push(current);
  }
  return out.length > 0 ? out : [''];
}

function registerFontInDictResources(
  pdfDoc: PDFDocument,
  dict: PDFDict,
  fontKey: string,
  fontRef: PDFRef
): void {
  let dr = dict.lookupMaybe(PDFName.of('DR'), PDFDict);
  if (!dr) {
    dr = pdfDoc.context.obj({}) as PDFDict;
    dict.set(PDFName.of('DR'), dr);
  }
  let fontDict = dr.lookupMaybe(PDFName.of('Font'), PDFDict);
  if (!fontDict) {
    fontDict = pdfDoc.context.obj({}) as PDFDict;
    dr.set(PDFName.of('Font'), fontDict);
  }
  fontDict.set(PDFName.of(fontKey), fontRef);
}

/**
 * Generates and installs an ISO 32000-1 Form XObject `/AP /N` appearance stream
 * on every widget of a text/choice field using the embedded Unicode font (with
 * standard Latin font fallback for mixed Persian + Latin/digit strings).
 */
function updateUnicodeTextFieldAppearances(
  pdfDoc: PDFDocument,
  form: PDFForm,
  field: PDFTextField | PDFDropdown | PDFOptionList,
  text: string,
  unicodeFont: PDFFont,
  unicodeCharSet: ReadonlySet<number>,
  latinFont: PDFFont
): void {
  const acroField = field.acroField;
  const widgets = acroField.getWidgets();
  const isMultiline = field instanceof PDFTextField && field.isMultiline();
  const rawQuadding = field instanceof PDFTextField
    ? field.acroField.getQuadding()
    : undefined;
  const explicitAlign = field instanceof PDFTextField ? field.getAlignment() : TextAlignment.Left;
  const fieldDa = acroField.getDefaultAppearance();
  const fieldFontSize = parseLastFontSize(fieldDa);
  const fieldColorOp = parseLastColorOp(fieldDa);

  const uniKey = 'VEdFormU';
  const latKey = 'VEdFormL';
  registerFontInDictResources(pdfDoc, form.acroForm.dict, uniKey, unicodeFont.ref);

  for (const widget of widgets) {
    const rect = widget.getRectangle();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const apChar = widget.getAppearanceCharacteristics();
    const bs = widget.getBorderStyle();
    const borderWidth = bs?.getWidth() ?? 0;
    const bgOp = componentsToFillOp(apChar?.getBackgroundColor());
    const borderOp = componentsToStrokeOp(apChar?.getBorderColor());

    const widgetDa = widget.getDefaultAppearance();
    const widgetFontSize = parseLastFontSize(widgetDa);
    const widgetColorOp = parseLastColorOp(widgetDa);
    const textColorOp = widgetColorOp ?? fieldColorOp ?? '0 0 0 rg';

    const padding = 2;
    const innerX = borderWidth + padding;
    const innerY = borderWidth + padding;
    const innerW = Math.max(4, width - (borderWidth + padding) * 2);
    const innerH = Math.max(4, height - (borderWidth + padding) * 2);

    let fontSize = widgetFontSize ?? fieldFontSize ?? 0;
    if (!fontSize || fontSize <= 0) {
      fontSize = isMultiline
        ? Math.max(8, Math.min(12, innerH * 0.4))
        : Math.max(6, Math.min(14, innerH * 0.68));
    }

    let lines = isMultiline
      ? wrapTextForMultiline(text, innerW, unicodeFont, unicodeCharSet, latinFont, fontSize)
      : [text.replace(/\r\n|\r|\n/g, ' ')];

    // If a multiline field's existing /DA font size causes lines to overflow the
    // clip box vertically (e.g. pdf-lib's auto-sized DA from a short prior value),
    // shrink fontSize down to fit within innerH so no lines are clipped away.
    if (isMultiline && fontSize > 6 && lines.length * (fontSize * 1.25) > innerH) {
      for (let attempt = 0; attempt < 6 && fontSize > 6; attempt++) {
        const neededH = lines.length * (fontSize * 1.25);
        if (neededH <= innerH) break;
        const nextSize = Math.max(
          6,
          Math.min(fontSize * 0.85, (innerH / (lines.length * 1.25)) * 0.98)
        );
        const converged = Math.abs(nextSize - fontSize) < 0.25;
        fontSize = nextSize;
        lines = wrapTextForMultiline(text, innerW, unicodeFont, unicodeCharSet, latinFont, fontSize);
        if (converged) break;
      }
    }

    const builtLines = lines.map((line) =>
      buildVisualSegmentsForLine(line, unicodeFont, unicodeCharSet, latinFont)
    );

    // Auto-shrink single-line font size when auto-sized (DA fontSize was 0/unspecified)
    if (!isMultiline && (!widgetFontSize && !fieldFontSize)) {
      const measuredW = measureVisualSegments(builtLines[0].segments, unicodeFont, latinFont, fontSize);
      if (measuredW > innerW && measuredW > 0) {
        fontSize = Math.max(6, fontSize * (innerW / measuredW));
      }
    }

    const lineHeight = fontSize * 1.25;
    const textHeight = unicodeFont.heightAtSize(fontSize, { descender: false });
    const descender = Math.max(0, unicodeFont.heightAtSize(fontSize, { descender: true }) - textHeight);

    const ops: string[] = [];
    // Background & border
    if (bgOp) {
      ops.push('q', bgOp, `0 0 ${fmt(width)} ${fmt(height)} re f`, 'Q');
    }
    if (borderOp && borderWidth > 0) {
      const half = borderWidth / 2;
      ops.push(
        'q',
        borderOp,
        `${fmt(borderWidth)} w`,
        `${fmt(half)} ${fmt(half)} ${fmt(Math.max(0, width - borderWidth))} ${fmt(Math.max(0, height - borderWidth))} re S`,
        'Q'
      );
    }

    let usesLatin = false;
    ops.push(
      '/Tx BMC',
      'q',
      `${fmt(innerX)} ${fmt(innerY)} ${fmt(innerW)} ${fmt(innerH)} re W n`,
      'BT',
      textColorOp
    );

    for (let idx = 0; idx < builtLines.length; idx++) {
      const { segments, isRtlBase } = builtLines[idx];
      if (segments.length === 0) continue;
      const lineW = measureVisualSegments(segments, unicodeFont, latinFont, fontSize);

      let x: number;
      if (explicitAlign === TextAlignment.Center) {
        x = innerX + Math.max(0, (innerW - lineW) / 2);
      } else if (
        explicitAlign === TextAlignment.Right ||
        (rawQuadding === undefined && isRtlBase)
      ) {
        x = Math.max(innerX, innerX + innerW - lineW);
      } else {
        x = innerX;
      }

      const baselineY = isMultiline
        ? height - innerY - fontSize - idx * lineHeight
        : innerY + Math.max(descender, (innerH - textHeight) / 2);

      ops.push(`1 0 0 1 ${fmt(x)} ${fmt(baselineY)} Tm`);

      let currentTag = '';
      for (const seg of segments) {
        const tag = seg.useUnicode ? `/${uniKey}` : `/${latKey}`;
        if (!seg.useUnicode) usesLatin = true;
        if (tag !== currentTag) {
          ops.push(`${tag} ${fmt(fontSize)} Tf`);
          currentTag = tag;
        }
        const f = seg.useUnicode ? unicodeFont : latinFont;
        if (seg.digitPerChar) {
          for (const ch of seg.text) {
            ops.push(`${f.encodeText(ch).toString()} Tj`);
          }
        } else {
          ops.push(`${f.encodeText(seg.text).toString()} Tj`);
        }
      }
    }

    ops.push('ET', 'Q', 'EMC');

    const fontResources: Record<string, PDFRef> = {
      [uniKey]: unicodeFont.ref,
    };
    if (usesLatin) {
      fontResources[latKey] = latinFont.ref;
    }

    const stream = pdfDoc.context.flateStream(new TextEncoder().encode(ops.join('\n') + '\n'), {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: [0, 0, width, height],
      Matrix: [1, 0, 0, 1, 0, 0],
      Resources: { Font: fontResources },
    });
    const streamRef = pdfDoc.context.register(stream);
    widget.setNormalAppearance(streamRef);
    widget.removeRolloverAppearance();
    widget.removeDownAppearance();

    // Update DA to reference the embedded Unicode font cleanly
    const updatedDa = `${textColorOp}\n/${uniKey} ${fmt(fontSize)} Tf`;
    if (widgetDa) {
      widget.setDefaultAppearance(updatedDa);
    } else {
      acroField.setDefaultAppearance(updatedDa);
    }
  }

  form.markFieldAsClean(field.ref);
}

function getFieldDisplayText(field: PDFField): string | null {
  if (field instanceof PDFTextField) {
    return field.getText() ?? '';
  }
  if (field instanceof PDFDropdown) {
    return field.getSelected()[0] ?? '';
  }
  if (field instanceof PDFOptionList) {
    return field.getSelected()[0] ?? '';
  }
  return null;
}

function resolveWidgetAppearanceRef(
  pdfDoc: PDFDocument,
  field: PDFField,
  widget: ReturnType<PDFField['acroField']['getWidgets']>[number]
): PDFRef | null {
  const normal = widget.getNormalAppearance();
  if (normal instanceof PDFRef) {
    const obj = pdfDoc.context.lookup(normal);
    return obj instanceof PDFStream ? normal : null;
  }
  if (normal instanceof PDFDict) {
    const asName = widget.dict.lookupMaybe(PDFName.of('AS'), PDFName);
    const val = field.acroField.dict.lookupMaybe(PDFName.of('V'), PDFName);
    const candidates: Array<PDFName | undefined> = [
      asName,
      val,
      PDFName.of('Off'),
    ];
    for (const key of candidates) {
      if (!key) continue;
      const candidateRef = normal.get(key);
      if (candidateRef instanceof PDFRef && pdfDoc.context.lookup(candidateRef) instanceof PDFStream) {
        return candidateRef;
      }
    }
  }
  return null;
}

function findPageForWidget(
  pdfDoc: PDFDocument,
  widget: ReturnType<PDFField['acroField']['getWidgets']>[number],
  fieldRef: PDFRef
): { page: PDFPage; widgetRef: PDFRef | undefined } | null {
  const pages = pdfDoc.getPages();
  const widgetRef = pdfDoc.context.getObjectRef(widget.dict);
  const pageRef = widget.P();
  if (pageRef) {
    const byP = pages.find((p) => p.ref === pageRef);
    if (byP) return { page: byP, widgetRef };
  }
  const refsToMatch = [widgetRef, fieldRef].filter((r): r is PDFRef => Boolean(r));
  for (const page of pages) {
    const annots = page.node.Annots();
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const item = annots.get(i);
      if (refsToMatch.some((r) => r === item)) {
        return { page, widgetRef };
      }
    }
  }
  return null;
}

function removeRefsFromPageAnnots(
  pdfDoc: PDFDocument,
  page: PDFPage,
  refsToRemove: ReadonlySet<PDFRef>
): void {
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return;
  const kept: any[] = [];
  let removedAny = false;
  for (let i = 0; i < annots.size(); i++) {
    const item = annots.get(i);
    if (item instanceof PDFRef && refsToRemove.has(item)) {
      removedAny = true;
      continue;
    }
    kept.push(item);
  }
  if (!removedAny) return;
  if (kept.length === 0) {
    page.node.delete(PDFName.of('Annots'));
  } else {
    page.node.set(PDFName.of('Annots'), pdfDoc.context.obj(kept));
  }
}

function computeAppearanceMatrixForRect(
  pdfDoc: PDFDocument,
  apRef: PDFRef,
  rect: { x: number; y: number; width: number; height: number }
): [number, number, number, number, number, number] {
  const stream = pdfDoc.context.lookup(apRef);
  if (stream instanceof PDFStream) {
    const bbox = stream.dict.lookupMaybe(PDFName.of('BBox'), PDFArray);
    if (bbox && bbox.size() === 4) {
      const x1 = bbox.lookupMaybe(0, PDFNumber)?.asNumber();
      const y1 = bbox.lookupMaybe(1, PDFNumber)?.asNumber();
      const x2 = bbox.lookupMaybe(2, PDFNumber)?.asNumber();
      const y2 = bbox.lookupMaybe(3, PDFNumber)?.asNumber();
      if (
        x1 !== undefined &&
        y1 !== undefined &&
        x2 !== undefined &&
        y2 !== undefined
      ) {
        const bw = Math.abs(x2 - x1);
        const bh = Math.abs(y2 - y1);
        const minBx = Math.min(x1, x2);
        const minBy = Math.min(y1, y2);
        if (bw > 0.01 && bh > 0.01 && rect.width > 0.01 && rect.height > 0.01) {
          const sx = rect.width / bw;
          const sy = rect.height / bh;
          const tx = rect.x - minBx * sx;
          const ty = rect.y - minBy * sy;
          return [sx, 0, 0, sy, tx, ty];
        }
      }
    }
  }
  return [1, 0, 0, 1, rect.x, rect.y];
}

/**
 * Flattens all form widgets into their page content streams and removes every
 * widget annotation reference from page `/Annots` BEFORE deleting field/widget
 * indirect objects — preventing the dangling `/Annots` reference bug in
 * `pdf-lib`'s built-in `PDFForm.removeField()`.
 */
function flattenFormSafely(pdfDoc: PDFDocument, form: PDFForm): void {
  const fields = form.getFields();
  if (fields.length === 0) return;

  const isolatedPages = new Set<PDFPage>();
  const protectedAppearanceRefs = new Set<PDFRef>();
  const allRefsToDelete = new Set<PDFRef>();

  for (const field of fields) {
    const widgets = field.acroField.getWidgets();
    const fieldAnnotRefsToRemove = new Set<PDFRef>([field.ref]);

    const kids = field.acroField.normalizedEntries().Kids;
    for (let k = 0; k < kids.size(); k++) {
      const kid = kids.get(k);
      if (kid instanceof PDFRef) {
        fieldAnnotRefsToRemove.add(kid);
      }
    }

    for (const widget of widgets) {
      const found = findPageForWidget(pdfDoc, widget, field.ref);
      if (found?.widgetRef) {
        fieldAnnotRefsToRemove.add(found.widgetRef);
      }
      if (!found) continue;

      const apRef = resolveWidgetAppearanceRef(pdfDoc, field, widget);
      if (apRef) {
        protectedAppearanceRefs.add(apRef);
        if (!isolatedPages.has(found.page)) {
          isolatePageContentStream(pdfDoc, found.page);
          isolatedPages.add(found.page);
        }
        const xObjName = registerPageXObject(pdfDoc, found.page, apRef, 'VFlatWidget');
        const rect = widget.getRectangle();
        const [a, b, c, d, e, f] = computeAppearanceMatrixForRect(pdfDoc, apRef, rect);
        appendPageContentStream(
          pdfDoc,
          found.page,
          `q\n${fmt(a)} ${fmt(b)} ${fmt(c)} ${fmt(d)} ${fmt(e)} ${fmt(f)} cm\n/${xObjName} Do\nQ\n`
        );
      }
    }

    // Remove widget/field references from EVERY page's /Annots before deleting objects
    for (const page of pdfDoc.getPages()) {
      removeRefsFromPageAnnots(pdfDoc, page, fieldAnnotRefsToRemove);
    }

    form.acroForm.removeField(field.acroField);
    for (const ref of fieldAnnotRefsToRemove) {
      allRefsToDelete.add(ref);
    }
  }

  for (const ref of allRefsToDelete) {
    if (!protectedAppearanceRefs.has(ref)) {
      pdfDoc.context.delete(ref);
    }
  }

  // Remove empty AcroForm from catalog so external validators see a clean flat PDF
  if (form.getFields().length === 0) {
    const acroRef = pdfDoc.catalog.get(PDFName.of('AcroForm'));
    pdfDoc.catalog.delete(PDFName.of('AcroForm'));
    if (acroRef instanceof PDFRef && !protectedAppearanceRefs.has(acroRef)) {
      pdfDoc.context.delete(acroRef);
    }
  }
}

function updateFieldAppearancesInternal(
  pdfDoc: PDFDocument,
  form: PDFForm,
  latinFont: PDFFont,
  unicodeFont?: PDFFont
): void {
  const unicodeCharSet = unicodeFont ? new Set(unicodeFont.getCharacterSet()) : null;
  const fields = form.getFields();

  for (const field of fields) {
    if (field instanceof PDFSignature) continue;
    if (!field.needsAppearancesUpdate()) continue;

    const displayText = getFieldDisplayText(field);
    if (displayText !== null && !canStandardFontEncode(latinFont, displayText)) {
      if (!unicodeFont || !unicodeCharSet) {
        throw new FormAppearanceError(
          `Cannot update form field "${field.getName()}" with non-Latin text because no Unicode font is available.`
        );
      }
      updateUnicodeTextFieldAppearances(
        pdfDoc,
        form,
        field as PDFTextField | PDFDropdown | PDFOptionList,
        displayText,
        unicodeFont,
        unicodeCharSet,
        latinFont
      );
    } else {
      field.defaultUpdateAppearances(latinFont);
    }
  }

  // Ensure external PDF readers display our updated appearance streams rather
  // than regenerating WinAnsi fallbacks.
  if (form.acroForm.dict.has(PDFName.of('NeedAppearances'))) {
    form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.False);
  }
}

function applyValuesToFormFields(
  form: PDFForm,
  formValues: Record<string, string | boolean>
): boolean {
  let modified = false;
  for (const [fieldName, value] of Object.entries(formValues)) {
    if (value === undefined) continue;
    const field = form.getFieldMaybe(fieldName);
    if (!field || field instanceof PDFSignature) continue;

    if (field instanceof PDFTextField) {
      const textVal = String(value);
      if ((field.getText() ?? '') !== textVal || field.needsAppearancesUpdate()) {
        field.setText(textVal);
        modified = true;
      }
    } else if (field instanceof PDFCheckBox) {
      const wantChecked = Boolean(value);
      if (field.isChecked() !== wantChecked || field.needsAppearancesUpdate()) {
        if (wantChecked) field.check();
        else field.uncheck();
        modified = true;
      }
    } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
      if (value) {
        const nextVal = String(value);
        const current = field.getSelected();
        if (current.length !== 1 || current[0] !== nextVal || field.needsAppearancesUpdate()) {
          field.select(nextVal);
          modified = true;
        }
      }
    } else if (field instanceof PDFRadioGroup) {
      if (value) {
        const nextVal = String(value);
        if (field.getSelected() !== nextVal || field.needsAppearancesUpdate()) {
          field.select(nextVal);
          modified = true;
        }
      }
    }
  }
  return modified;
}

function formNeedsUnicodeFont(form: PDFForm, latinFont: PDFFont): boolean {
  for (const field of form.getFields()) {
    if (field instanceof PDFSignature) continue;
    if (!field.needsAppearancesUpdate()) continue;
    const text = getFieldDisplayText(field);
    if (text !== null && !canStandardFontEncode(latinFont, text)) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronous form writer for callers that pass Latin/WinAnsi values or a
 * pre-embedded `unicodeFont`. Throws `FormAppearanceError` rather than
 * silently keeping stale appearances if non-Latin text lacks a Unicode font.
 */
export function applyFormValuesToPdfLibDoc(
  pdfDoc: PDFDocument,
  formValues?: Record<string, string | boolean>,
  flatten: boolean = false,
  unicodeFont?: PDFFont
): boolean {
  const hasValues = Boolean(formValues && Object.keys(formValues).length > 0);
  if (!hasValues && !flatten) return false;
  if (!pdfDoc.catalog.has(PDFName.of('AcroForm'))) return false;

  const form = pdfDoc.getForm();
  const modified = hasValues && formValues ? applyValuesToFormFields(form, formValues) : false;

  if (modified || flatten) {
    const latinFont = pdfDoc.embedStandardFont(StandardFonts.Helvetica);
    updateFieldAppearancesInternal(pdfDoc, form, latinFont, unicodeFont);
  }

  if (flatten && form.getFields().length > 0) {
    flattenFormSafely(pdfDoc, form);
  }

  return modified;
}

/**
 * Async form writer used by full PDF exports and the save worker. Embeds a
 * subset Unicode font with OpenType Arabic/Persian shaping (disabling
 * multi-char ligatures that reverse in PDF text extractors) whenever any form
 * field contains non-WinAnsi characters, preserves standard WinAnsi Helvetica
 * for Latin fields, fails safely if a Unicode font cannot be loaded/encoded,
 * and flattens without leaving dangling widget references.
 */
export async function applyFormValuesToPdfLibDocAsync(
  pdfDoc: PDFDocument,
  formValues?: Record<string, string | boolean>,
  options: boolean | ApplyFormValuesOptions = false
): Promise<boolean> {
  const opts: ApplyFormValuesOptions =
    typeof options === 'boolean' ? { flatten: options } : options;
  const flatten = Boolean(opts.flatten);
  const hasValues = Boolean(formValues && Object.keys(formValues).length > 0);
  if (!hasValues && !flatten) return false;
  if (!pdfDoc.catalog.has(PDFName.of('AcroForm'))) return false;

  const form = pdfDoc.getForm();
  const modified = hasValues && formValues ? applyValuesToFormFields(form, formValues) : false;

  if (modified || flatten) {
    const latinFont = pdfDoc.embedStandardFont(StandardFonts.Helvetica);
    let unicodeFont = opts.unicodeFont;

    if (!unicodeFont && formNeedsUnicodeFont(form, latinFont)) {
      let fontBytes = opts.unicodeFontBytes;
      if (!fontBytes && opts.getUnicodeFont) {
        try {
          fontBytes = await opts.getUnicodeFont();
        } catch (err: any) {
          throw new FormAppearanceError(
            `Failed to load Unicode font for non-Latin form text: ${err?.message || String(err)}`
          );
        }
      }
      if (!fontBytes || fontBytes.byteLength === 0) {
        throw new FormAppearanceError(
          'Cannot render non-Latin form text because no Unicode font bytes were provided.'
        );
      }
      pdfDoc.registerFontkit(fontkit);
      // Disable multi-character ligatures (rlig/liga) while keeping init/medi/fina/calt/ccmp
      // so Arabic/Persian letters join visually AND Poppler/PDF.js extract exact logical text.
      unicodeFont = await pdfDoc.embedFont(fontBytes, {
        subset: true,
        features: { rlig: false, liga: false },
      });
    }

    updateFieldAppearancesInternal(pdfDoc, form, latinFont, unicodeFont);
  }

  if (flatten && form.getFields().length > 0) {
    flattenFormSafely(pdfDoc, form);
  }

  return modified;
}
