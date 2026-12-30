/**
 * Privacy-preserving selected-page PDF builder, AcroForm pruner, internal link
 * sanitizer, and full-export unreachable-object garbage collector.
 *
 * DOM-free so both the Web Worker (`pdf-save.worker.ts`) and in-process
 * (`export-pdf.ts`) export paths run identical sanitization and cleanup.
 */

import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFPage,
  PDFPageLeaf,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { decodePdfText, encodePdfText } from '../core/pdf-hex';
import {
  MAX_ANNOTATION_MODEL_UTF8_BYTES,
  MAX_ANNOTATION_STREAM_BYTES,
  contentHash128,
  decodePdfRawStreamBounded,
} from '../core/native-annotation-model';
import { encryptAndSavePdfDocument } from '../core/pdf-encrypt';
import {
  applyVEditorCatalogState,
  syncVEditorLinkAnnotations,
} from './pdf-export-shared';
import type { Annotation, DocumentSession } from '../core/types';

const OMITTED = Symbol('OMITTED_PDF_OBJECT');
type CopyResult = PDFObject | typeof OMITTED;

const N_A = PDFName.of('A');
const N_AA = PDFName.of('AA');
const N_ACRO_FORM = PDFName.of('AcroForm');
const N_ANNOTS = PDFName.of('Annots');
const N_AP = PDFName.of('AP');
const N_AS = PDFName.of('AS');
const N_B = PDFName.of('B');
const N_CO = PDFName.of('CO');
const N_D = PDFName.of('D');
const N_DA = PDFName.of('DA');
const N_DEST = PDFName.of('Dest');
const N_DESTS = PDFName.of('Dests');
const N_DR = PDFName.of('DR');
const N_DV = PDFName.of('DV');
const N_FF = PDFName.of('Ff');
const N_FIELDS = PDFName.of('Fields');
const N_FT = PDFName.of('FT');
const N_IRT = PDFName.of('IRT');
const N_KIDS = PDFName.of('Kids');
const N_N = PDFName.of('N');
const N_NAMES = PDFName.of('Names');
const N_NEED_APPEARANCES = PDFName.of('NeedAppearances');
const N_NEXT = PDFName.of('Next');
const N_NM = PDFName.of('NM');
const N_OFF = PDFName.of('Off');
const N_OPT = PDFName.of('Opt');
const N_P = PDFName.of('P');
const N_PAGES = PDFName.of('Pages');
const N_PARENT = PDFName.of('Parent');
const N_POPUP = PDFName.of('Popup');
const N_Q = PDFName.of('Q');
const N_S = PDFName.of('S');
const N_SIG_FLAGS = PDFName.of('SigFlags');
const N_STRUCT_PARENT = PDFName.of('StructParent');
const N_STRUCT_PARENTS = PDFName.of('StructParents');
const N_STRUCT_TREE_ROOT = PDFName.of('StructTreeRoot');
const N_SUBTYPE = PDFName.of('Subtype');
const N_T = PDFName.of('T');
const N_TYPE = PDFName.of('Type');
const N_V = PDFName.of('V');
const N_VEDITOR_COMPOSITE = PDFName.of('VEditorComposite');
const N_VEDITOR_DATA = PDFName.of('VEditorData');
const N_VEDITOR_LINK = PDFName.of('VEditorLink');
const N_VEDITOR_NATIVE = PDFName.of('VEditorNative');

const ACRO_RADIO_FLAG = 1 << 15;
const INHERITABLE_PAGE_KEYS = [
  PDFName.of('Resources'),
  PDFName.of('MediaBox'),
  PDFName.of('CropBox'),
  PDFName.of('Rotate'),
] as const;

export interface SelectedPagesCopyOptions {
  flatten: boolean;
  formsModified: boolean;
}

export interface SelectedPagesCopyResult {
  document: PDFDocument;
  /** Fully qualified names of AcroForm fields preserved on the selected pages. */
  includedFormFieldNames: ReadonlySet<string>;
  /**
   * For radio groups that lost one or more widgets on omitted pages, maps the
   * field name to the set of still-valid option values on the included pages.
   */
  allowedRadioValuesByField: ReadonlyMap<string, ReadonlySet<string>>;
  /** True if any preserved AcroForm field was dirty in `srcDoc`. */
  hasDirtyFormFields: boolean;
}

export interface PruneUnreachableObjectsOptions {
  /** Remove unresolved/deleted `/Annots` references (e.g. left by pdf-lib `form.flatten()`). */
  cleanDanglingAnnots?: boolean;
  /** Delete `/AcroForm` from catalog when its `/Fields` array is empty. */
  removeEmptyAcroForm?: boolean;
}

export interface FinalizeAndSerializePdfExportParams {
  pdfDoc: PDFDocument;
  pages: PDFPage[];
  selectedIndices: number[];
  isSelectedPagesExport: boolean;
  annotations: Record<number, Annotation[]>;
  docSnapshot: Pick<DocumentSession, 'userBookmarks' | 'formValues'>;
  compositeStateByPage: Record<number, any[]>;
  flatten: boolean;
  formsModified: boolean;
  password?: string;
  saveOpts: {
    useObjectStreams: boolean;
    updateFieldAppearances: boolean;
    objectsPerTick: number;
  };
}

interface SurvivingWidgetInfo {
  origKidIdx: number;
  srcRef?: PDFRef;
  srcDict: PDFDict;
  origPageIdx: number;
  destRef: PDFRef;
}

interface SurvivingFieldNode {
  kind: 'merged-terminal' | 'parent';
  srcRef?: PDFRef;
  srcDict: PDFDict;
  destRef: PDFRef;
  fqn: string;
  origPageIdx?: number;
  keptWidgets: SurvivingWidgetInfo[];
  keptChildFields: SurvivingFieldNode[];
  prunedOptIndices?: number[];
  resetRadioValueToOff?: boolean;
  resetRadioDefaultValueToOff?: boolean;
  isDirty: boolean;
}

function getDictName(dict: PDFDict, key: PDFName, ctx: PDFContext): string | undefined {
  const raw = ctx.lookup(dict.get(key));
  return raw instanceof PDFName ? raw.decodeText() : undefined;
}

function getNumberEntry(dict: PDFDict, key: PDFName, ctx: PDFContext): number | undefined {
  const raw = ctx.lookup(dict.get(key));
  return raw instanceof PDFNumber ? raw.asNumber() : undefined;
}

function decodeStringOrName(obj: PDFObject): string | undefined {
  if (obj instanceof PDFName) return obj.decodeText();
  if (obj instanceof PDFString || obj instanceof PDFHexString) return decodePdfText(obj);
  return undefined;
}

function getInheritableFieldEntry(
  dict: PDFDict,
  key: PDFName,
  ctx: PDFContext
): PDFObject | undefined {
  let curr: PDFDict | undefined = dict;
  const seen = new Set<PDFDict>();
  while (curr && !seen.has(curr)) {
    seen.add(curr);
    const val = curr.get(key);
    if (val !== undefined) return ctx.lookup(val);
    const parentObj: PDFObject | undefined = ctx.lookup(curr.get(N_PARENT));
    curr = parentObj instanceof PDFDict ? parentObj : undefined;
  }
  return undefined;
}

function getWidgetOnStates(widgetDict: PDFDict, ctx: PDFContext): string[] {
  const ap = ctx.lookup(widgetDict.get(N_AP));
  if (!(ap instanceof PDFDict)) return [];
  const normal = ctx.lookup(ap.get(N_N));
  if (!(normal instanceof PDFDict)) return [];
  const states: string[] = [];
  for (const [key] of normal.entries()) {
    if (key !== N_OFF) states.push(key.decodeText());
  }
  return states;
}

function collectPageTreeNodeRefs(srcDoc: PDFDocument): Set<PDFRef> {
  const refs = new Set<PDFRef>();
  const ctx = srcDoc.context;
  const stack: PDFObject[] = [];
  const rootPagesRef = srcDoc.catalog.get(N_PAGES);
  if (rootPagesRef) stack.push(rootPagesRef);

  const visited = new Set<PDFDict>();
  while (stack.length > 0) {
    const item = stack.pop()!;
    let dict: PDFObject | undefined = item;
    if (item instanceof PDFRef) {
      if (refs.has(item)) continue;
      dict = ctx.lookup(item);
      if (dict instanceof PDFDict && getDictName(dict, N_TYPE, ctx) === 'Pages') {
        refs.add(item);
      } else {
        continue;
      }
    }
    if (!(dict instanceof PDFDict) || visited.has(dict)) continue;
    if (getDictName(dict, N_TYPE, ctx) !== 'Pages') continue;
    visited.add(dict);
    const kids = ctx.lookup(dict.get(N_KIDS));
    if (kids instanceof PDFArray) {
      for (let i = 0; i < kids.size(); i++) stack.push(kids.get(i));
    }
  }
  return refs;
}

/**
 * Resolves named destinations from `/Catalog /Dests` and `/Catalog /Names /Dests`
 * so internal links between included pages can be preserved as explicit destinations
 * while links to omitted pages are dropped without copying document-wide name trees.
 */
function buildSourceNamedDestinationsMap(srcDoc: PDFDocument): Map<string, PDFArray> {
  const map = new Map<string, PDFArray>();
  const ctx = srcDoc.context;

  const extractDestArray = (val: PDFObject | undefined): PDFArray | undefined => {
    const resolved = val ? ctx.lookup(val) : undefined;
    if (resolved instanceof PDFArray) return resolved;
    if (resolved instanceof PDFDict) {
      const d = ctx.lookup(resolved.get(N_D));
      if (d instanceof PDFArray) return d;
    }
    return undefined;
  };

  const destsDict = ctx.lookup(srcDoc.catalog.get(N_DESTS));
  if (destsDict instanceof PDFDict) {
    for (const [k, v] of destsDict.entries()) {
      const arr = extractDestArray(v);
      if (arr) map.set(k.decodeText(), arr);
    }
  }

  const namesDict = ctx.lookup(srcDoc.catalog.get(N_NAMES));
  if (namesDict instanceof PDFDict) {
    const destsTree = ctx.lookup(namesDict.get(N_DESTS));
    if (destsTree instanceof PDFDict) {
      const stack: PDFDict[] = [destsTree];
      const visited = new Set<PDFDict>();
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (visited.has(node)) continue;
        visited.add(node);

        const namesArr = ctx.lookup(node.get(N_NAMES));
        if (namesArr instanceof PDFArray) {
          for (let i = 0; i + 1 < namesArr.size(); i += 2) {
            const keyObj = ctx.lookup(namesArr.get(i));
            const arr = extractDestArray(namesArr.get(i + 1));
            if (!arr || !keyObj) continue;
            const decoded = decodeStringOrName(keyObj);
            if (decoded !== undefined) map.set(decoded, arr);
            if (keyObj instanceof PDFString || keyObj instanceof PDFHexString) {
              map.set(keyObj.asString(), arr);
            }
          }
        }

        const kidsArr = ctx.lookup(node.get(N_KIDS));
        if (kidsArr instanceof PDFArray) {
          for (let i = 0; i < kidsArr.size(); i++) {
            const kid = ctx.lookup(kidsArr.get(i));
            if (kid instanceof PDFDict) stack.push(kid);
          }
        }
      }
    }
  }

  return map;
}

function getSourceFormIfInitialized(pdfDoc: PDFDocument): ReturnType<PDFDocument['getForm']> | undefined {
  try {
    return (pdfDoc as any).formCache?.getValue?.();
  } catch {
    return undefined;
  }
}

/**
 * Isolated object copier that preserves visible page content, fonts, images,
 * and resources while strictly blocking omitted pages, page tree nodes,
 * catalog/info/struct-tree roots, omitted annotations, and omitted form fields.
 */
class SafeSelectedPagesCopier {
  public readonly refMap = new Map<PDFRef, PDFRef>();
  public readonly copiedObjects = new Map<PDFObject, PDFObject>();

  constructor(
    private readonly srcContext: PDFContext,
    private readonly destContext: PDFContext,
    private readonly includedPageRefToNewIndex: ReadonlyMap<PDFRef, number>,
    private readonly origIndexToNewIndex: ReadonlyMap<number, number>,
    private readonly namedDests: ReadonlyMap<string, PDFArray>,
    private readonly forbiddenRefs: Set<PDFRef>,
    private readonly includedFormFieldNames: ReadonlySet<string>,
    private readonly survivingFieldOrWidgetRefs: ReadonlySet<PDFRef>
  ) {}

  public copyObject(obj: PDFObject): CopyResult {
    if (obj instanceof PDFRef) return this.copyRef(obj);
    if (obj instanceof PDFPageLeaf) return OMITTED;
    if (obj instanceof PDFDict) return this.copyGenericDict(obj);
    if (obj instanceof PDFArray) return this.copyArray(obj);
    if (obj instanceof PDFStream) return this.copyStream(obj);
    return obj.clone(this.destContext);
  }

  public copyRef(ref: PDFRef): CopyResult {
    if (this.forbiddenRefs.has(ref)) return OMITTED;
    const mapped = this.refMap.get(ref);
    if (mapped) return mapped;

    const target = this.srcContext.lookup(ref);
    if (!target) return OMITTED;

    if (target instanceof PDFPageLeaf) {
      // Every included page ref is pre-mapped; any other page leaf is omitted.
      this.forbiddenRefs.add(ref);
      return OMITTED;
    }
    if (target instanceof PDFDict) {
      const typeName = getDictName(target, N_TYPE, this.srcContext);
      if (
        typeName === 'Page' ||
        typeName === 'Pages' ||
        typeName === 'Catalog' ||
        typeName === 'StructTreeRoot' ||
        typeName === 'Bead' ||
        typeName === 'Thread'
      ) {
        this.forbiddenRefs.add(ref);
        return OMITTED;
      }
    }

    const newRef = this.destContext.nextRef();
    this.refMap.set(ref, newRef);
    const copiedTarget = this.copyObject(target);
    if (copiedTarget === OMITTED) {
      this.refMap.delete(ref);
      this.forbiddenRefs.add(ref);
      return OMITTED;
    }
    this.destContext.assign(newRef, copiedTarget);
    return newRef;
  }

  /**
   * Copies arbitrary dictionaries (such as `/Resources`, `/Font`, `/XObject`,
   * `/ExtGState`, `/ColorSpace`, etc.) without interpreting resource keys like
   * `/A` or `/Dest` as annotation actions/destinations.
   */
  public copyGenericDict(srcDict: PDFDict): CopyResult {
    const existing = this.copiedObjects.get(srcDict);
    if (existing) return existing;
    const destDict = PDFDict.withContext(this.destContext);
    this.copiedObjects.set(srcDict, destDict);
    for (const [key, val] of srcDict.entries()) {
      const copied = this.copyObject(val);
      if (copied !== OMITTED) destDict.set(key, copied);
    }
    return destDict;
  }

  /**
   * Copies an entry of a PDF annotation or form field dictionary, applying
   * destination/action sanitization where PDF defines `/Dest`, `/A`, `/AA`,
   * and stripping detached `/StructParent(s)` indices.
   */
  public copyAnnotOrFieldEntry(key: PDFName, val: PDFObject): CopyResult {
    if (key === N_STRUCT_PARENT || key === N_STRUCT_PARENTS) return OMITTED;
    if (key === N_DEST) return this.copyDestination(val);
    if (key === N_A) return this.copyAction(val, 0);
    if (key === N_AA) return this.copyAdditionalActions(val, 0);
    return this.copyObject(val);
  }

  public copyArray(srcArr: PDFArray): CopyResult {
    const existing = this.copiedObjects.get(srcArr);
    if (existing) return existing;
    const destArr = PDFArray.withContext(this.destContext);
    this.copiedObjects.set(srcArr, destArr);
    for (let i = 0; i < srcArr.size(); i++) {
      const copied = this.copyObject(srcArr.get(i));
      if (copied !== OMITTED) destArr.push(copied);
    }
    return destArr;
  }

  public copyStream(srcStream: PDFStream): CopyResult {
    const existing = this.copiedObjects.get(srcStream);
    if (existing) return existing;
    const cloned = srcStream.clone(this.destContext);
    this.copiedObjects.set(srcStream, cloned);
    const isXObject = getDictName(srcStream.dict, N_TYPE, this.srcContext) === 'XObject';
    for (const [key, val] of srcStream.dict.entries()) {
      if (isXObject && (key === N_STRUCT_PARENT || key === N_STRUCT_PARENTS)) {
        cloned.dict.delete(key);
        continue;
      }
      const copied = this.copyObject(val);
      if (copied === OMITTED) {
        cloned.dict.delete(key);
      } else {
        cloned.dict.set(key, copied);
      }
    }
    return cloned;
  }

  public copyDestination(destObj: PDFObject): CopyResult {
    let resolved = this.srcContext.lookup(destObj);
    if (!resolved) return OMITTED;

    if (
      resolved instanceof PDFName ||
      resolved instanceof PDFString ||
      resolved instanceof PDFHexString
    ) {
      const decoded = decodeStringOrName(resolved);
      const rawKey =
        resolved instanceof PDFString || resolved instanceof PDFHexString
          ? resolved.asString()
          : undefined;
      const targetArr =
        (decoded !== undefined ? this.namedDests.get(decoded) : undefined) ??
        (rawKey !== undefined ? this.namedDests.get(rawKey) : undefined);
      if (!targetArr) return OMITTED;
      resolved = targetArr;
    }

    if (!(resolved instanceof PDFArray) || resolved.size() === 0) return OMITTED;

    const first = resolved.get(0);
    let mappedPageTarget: PDFObject | undefined;
    if (first instanceof PDFRef) {
      if (!this.includedPageRefToNewIndex.has(first)) return OMITTED;
      mappedPageTarget = this.refMap.get(first);
    } else if (first instanceof PDFNumber) {
      const newIdx = this.origIndexToNewIndex.get(first.asNumber());
      if (newIdx === undefined) return OMITTED;
      mappedPageTarget = PDFNumber.of(newIdx);
    }

    if (!mappedPageTarget) return OMITTED;

    const destArr = PDFArray.withContext(this.destContext);
    destArr.push(mappedPageTarget);
    for (let i = 1; i < resolved.size(); i++) {
      const item = this.copyObject(resolved.get(i));
      if (item !== OMITTED) destArr.push(item);
    }
    return destArr;
  }

  public copyAdditionalActions(aaObj: PDFObject, depth: number): CopyResult {
    if (depth > 8) return OMITTED;
    const dict = this.srcContext.lookup(aaObj);
    if (!(dict instanceof PDFDict)) return OMITTED;

    const out = PDFDict.withContext(this.destContext);
    for (const [key, val] of dict.entries()) {
      const copiedAction = this.copyAction(val, depth + 1);
      if (copiedAction !== OMITTED) out.set(key, copiedAction);
    }
    if (out.entries().length === 0) return OMITTED;
    return aaObj instanceof PDFRef ? this.destContext.register(out) : out;
  }

  private copyNextAction(nextObj: PDFObject, depth: number): CopyResult {
    const resolved = this.srcContext.lookup(nextObj);
    if (!resolved) return OMITTED;
    if (resolved instanceof PDFArray) {
      const out = PDFArray.withContext(this.destContext);
      for (let i = 0; i < resolved.size(); i++) {
        const item = this.copyAction(resolved.get(i), depth + 1);
        if (item !== OMITTED) out.push(item);
      }
      return out.size() > 0 ? out : OMITTED;
    }
    return this.copyAction(resolved, depth + 1);
  }

  private filterFieldTargetList(val: PDFObject): CopyResult {
    const resolved = this.srcContext.lookup(val);
    if (!resolved) return OMITTED;

    const filterSingle = (item: PDFObject): CopyResult => {
      if (item instanceof PDFRef) {
        if (!this.survivingFieldOrWidgetRefs.has(item)) return OMITTED;
        return this.refMap.get(item) ?? OMITTED;
      }
      const text = decodeStringOrName(item);
      return text !== undefined && this.includedFormFieldNames.has(text)
        ? item.clone(this.destContext)
        : OMITTED;
    };

    if (resolved instanceof PDFArray) {
      const out = PDFArray.withContext(this.destContext);
      for (let i = 0; i < resolved.size(); i++) {
        const kept = filterSingle(resolved.get(i));
        if (kept !== OMITTED) out.push(kept);
      }
      return out.size() > 0 ? out : OMITTED;
    }
    return filterSingle(val instanceof PDFRef ? val : resolved);
  }

  public copyAction(actionObj: PDFObject, depth: number): CopyResult {
    if (depth > 16) return OMITTED;
    const dict = this.srcContext.lookup(actionObj);
    if (!(dict instanceof PDFDict)) return OMITTED;

    const subtype = getDictName(dict, N_S, this.srcContext);
    if (subtype === 'Thread') return OMITTED;

    const out = PDFDict.withContext(this.destContext);

    if (subtype === 'GoTo') {
      const rawD = dict.get(N_D);
      if (!rawD) return OMITTED;
      const copiedD = this.copyDestination(rawD);
      if (copiedD === OMITTED) return OMITTED;

      for (const [key, val] of dict.entries()) {
        if (key === N_D) {
          out.set(N_D, copiedD);
        } else if (key === N_NEXT) {
          const next = this.copyNextAction(val, depth + 1);
          if (next !== OMITTED) out.set(N_NEXT, next);
        } else {
          const copied = this.copyObject(val);
          if (copied !== OMITTED) out.set(key, copied);
        }
      }
    } else if (subtype === 'Hide' || subtype === 'ResetForm' || subtype === 'SubmitForm') {
      const targetKey = subtype === 'Hide' ? N_T : N_FIELDS;
      const rawTargets = dict.get(targetKey);
      let filteredTargets: CopyResult | undefined;
      if (rawTargets !== undefined) {
        filteredTargets = this.filterFieldTargetList(rawTargets);
        if (filteredTargets === OMITTED) return OMITTED;
      }

      for (const [key, val] of dict.entries()) {
        if (key === targetKey && filteredTargets && filteredTargets !== OMITTED) {
          out.set(key, filteredTargets);
        } else if (key === N_NEXT) {
          const next = this.copyNextAction(val, depth + 1);
          if (next !== OMITTED) out.set(N_NEXT, next);
        } else {
          const copied = this.copyObject(val);
          if (copied !== OMITTED) out.set(key, copied);
        }
      }
    } else {
      for (const [key, val] of dict.entries()) {
        if (key === N_NEXT) {
          const next = this.copyNextAction(val, depth + 1);
          if (next !== OMITTED) out.set(N_NEXT, next);
        } else {
          const copied = this.copyObject(val);
          if (copied !== OMITTED) out.set(key, copied);
        }
      }
    }

    return actionObj instanceof PDFRef ? this.destContext.register(out) : out;
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function remapVEditorModelObject(
  model: any,
  newPageIdx: number,
  origIndexToNewIndex: ReadonlyMap<number, number>
): boolean {
  if (!model || typeof model !== 'object') return false;
  let changed = false;
  if (model.pageIndex !== newPageIdx) {
    model.pageIndex = newPageIdx;
    changed = true;
  }
  if (Array.isArray(model.items)) {
    const nextItems: any[] = [];
    for (const item of model.items) {
      if (!item || typeof item !== 'object') {
        nextItems.push(item);
        continue;
      }
      if (item.type === 'link' && item.targetType === 'page') {
        const mappedTarget =
          typeof item.targetPageIndex === 'number'
            ? origIndexToNewIndex.get(item.targetPageIndex)
            : undefined;
        if (mappedTarget === undefined) {
          changed = true;
          continue;
        }
        nextItems.push({ ...item, pageIndex: newPageIdx, targetPageIndex: mappedTarget });
        changed = true;
      } else {
        const cloned = Array.isArray(item.items) ? { ...item } : { ...item };
        if (remapVEditorModelObject(cloned, newPageIdx, origIndexToNewIndex)) {
          nextItems.push(cloned);
          changed = true;
        } else {
          nextItems.push(item);
        }
      }
    }
    if (changed) model.items = nextItems;
  }
  return changed;
}

function remapCopiedVEditorAnnotMetadata(
  destDict: PDFDict,
  newPageIdx: number,
  origIndexToNewIndex: ReadonlyMap<number, number>
): void {
  const ctx = destDict.context;
  if (getNumberEntry(destDict, N_VEDITOR_COMPOSITE, ctx) === 1) {
    destDict.set(N_NM, PDFHexString.fromText(`veditor-composite-${newPageIdx}`));
  }
  if (getNumberEntry(destDict, N_VEDITOR_NATIVE, ctx) === 1) {
    const rawData = ctx.lookup(destDict.get(N_VEDITOR_DATA));
    if (rawData instanceof PDFString || rawData instanceof PDFHexString) {
      try {
        const parsed = JSON.parse(decodePdfText(rawData));
        if (remapVEditorModelObject(parsed, newPageIdx, origIndexToNewIndex)) {
          destDict.set(N_VEDITOR_DATA, encodePdfText(JSON.stringify(parsed)));
        }
      } catch {
        // Leave malformed VEditorData untouched
      }
    } else if (rawData instanceof PDFRawStream) {
      try {
        const decodedBytes = decodePdfRawStreamBounded(
          rawData,
          MAX_ANNOTATION_MODEL_UTF8_BYTES,
          MAX_ANNOTATION_STREAM_BYTES
        );
        const parsed = JSON.parse(utf8Decoder.decode(decodedBytes));
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 2) return;

        let changed = false;
        let format: 'compact-model' | 'sticky-chunked' | undefined;
        if (parsed.kind === 'model' && parsed.model && typeof parsed.model === 'object') {
          format = 'compact-model';
          changed = remapVEditorModelObject(parsed.model, newPageIdx, origIndexToNewIndex);
        } else if (
          parsed.kind === 'sticky-chunked' &&
          parsed.base &&
          typeof parsed.base === 'object'
        ) {
          format = 'sticky-chunked';
          changed = remapVEditorModelObject(parsed.base, newPageIdx, origIndexToNewIndex);
        }

        if (changed && format) {
          const nextJson = JSON.stringify(parsed);
          const nextUtf8 = utf8Encoder.encode(nextJson);
          const nextStream = ctx.flateStream(nextUtf8, {
            Type: 'VEditorData',
            VEditorFormat: format,
            VEditorHash: PDFString.of(contentHash128(nextJson)),
          });
          destDict.set(N_VEDITOR_DATA, ctx.register(nextStream));
        }
      } catch {
        // Leave malformed/unreadable VEditorData stream untouched
      }
    }
  }
}

/**
 * Builds a brand-new `PDFDocument` containing ONLY `selectedIndices` from `srcDoc`,
 * guaranteeing that omitted pages, omitted form fields/values, omitted links,
 * article threads, document-wide outlines/names/struct trees, and old `VEditorState`
 * never travel into the exported document, while preserving included visible
 * content/resources, standard AcroForm fields, and remapped internal links.
 */
export async function buildSelectedPagesDocument(
  srcDoc: PDFDocument,
  selectedIndices: readonly number[],
  options: SelectedPagesCopyOptions
): Promise<SelectedPagesCopyResult> {
  await srcDoc.flush();

  const srcContext = srcDoc.context;
  const srcPages = srcDoc.getPages();

  const uniqueSelected: number[] = [];
  const includedPageIndexSet = new Set<number>();
  for (const idx of selectedIndices) {
    if (Number.isInteger(idx) && idx >= 0 && idx < srcPages.length && !includedPageIndexSet.has(idx)) {
      includedPageIndexSet.add(idx);
      uniqueSelected.push(idx);
    }
  }

  const destDoc = await PDFDocument.create();
  const destContext = destDoc.context;

  const includedPageRefToNewIndex = new Map<PDFRef, number>();
  const origIndexToNewIndex = new Map<number, number>();
  const omittedPageRefs = new Set<PDFRef>();

  for (let newIdx = 0; newIdx < uniqueSelected.length; newIdx++) {
    const origIdx = uniqueSelected[newIdx];
    origIndexToNewIndex.set(origIdx, newIdx);
    includedPageRefToNewIndex.set(srcPages[origIdx].ref, newIdx);
  }
  for (let i = 0; i < srcPages.length; i++) {
    if (!includedPageIndexSet.has(i)) omittedPageRefs.add(srcPages[i].ref);
  }

  const annotRefToIncludedPageIdx = new Map<PDFRef, number>();
  const allAnnotRefsOnOmittedPages = new Set<PDFRef>();
  for (let i = 0; i < srcPages.length; i++) {
    const annots = srcPages[i].node.Annots();
    if (!(annots instanceof PDFArray)) continue;
    const isIncluded = includedPageIndexSet.has(i);
    for (let k = 0; k < annots.size(); k++) {
      const item = annots.get(k);
      if (!(item instanceof PDFRef)) continue;
      if (isIncluded) {
        if (!annotRefToIncludedPageIdx.has(item)) annotRefToIncludedPageIdx.set(item, i);
      } else {
        allAnnotRefsOnOmittedPages.add(item);
      }
    }
  }

  const omittedAnnotRefs = new Set<PDFRef>();
  for (const ref of allAnnotRefsOnOmittedPages) {
    if (!annotRefToIncludedPageIdx.has(ref)) omittedAnnotRefs.add(ref);
  }

  const pageTreeNodeRefs = collectPageTreeNodeRefs(srcDoc);
  const namedDests = buildSourceNamedDestinationsMap(srcDoc);

  // Analyze & prune source AcroForm (when editable).
  const includedFormFieldNames = new Set<string>();
  const allowedRadioValuesByField = new Map<string, ReadonlySet<string>>();
  const omittedFieldRefs = new Set<PDFRef>();
  const survivingWidgetRefs = new Set<PDFRef>();
  const survivingFieldOrWidgetRefs = new Set<PDFRef>();
  const survivingTopLevelFields: SurvivingFieldNode[] = [];
  const allSurvivingFieldNodes: SurvivingFieldNode[] = [];
  let srcAcroFormDict: PDFDict | undefined;

  if (!options.flatten) {
    const rawAcroForm = srcContext.lookup(srcDoc.catalog.get(N_ACRO_FORM));
    if (rawAcroForm instanceof PDFDict) {
      srcAcroFormDict = rawAcroForm;
      const srcForm = getSourceFormIfInitialized(srcDoc);
      const rawFields = srcContext.lookup(rawAcroForm.get(N_FIELDS));

      if (rawFields instanceof PDFArray) {
        const visitedFieldRefs = new Set<PDFRef>();

        const analyzeFieldNode = (
          rawNode: PDFObject,
          parentFqn: string
        ): SurvivingFieldNode | null => {
          const srcRef = rawNode instanceof PDFRef ? rawNode : undefined;
          if (srcRef) {
            if (visitedFieldRefs.has(srcRef)) return null;
            visitedFieldRefs.add(srcRef);
          }

          const dict = srcContext.lookup(rawNode);
          if (!(dict instanceof PDFDict)) return null;

          const partialObj = srcContext.lookup(dict.get(N_T));
          const partialName = partialObj ? decodeStringOrName(partialObj) : undefined;
          const fqn = partialName
            ? parentFqn
              ? `${parentFqn}.${partialName}`
              : partialName
            : parentFqn;

          const kidsArr = srcContext.lookup(dict.get(N_KIDS));
          const isDirty = Boolean(srcForm && srcRef && srcForm.fieldIsDirty(srcRef));
          const selfIncludedPageIdx = srcRef ? annotRefToIncludedPageIdx.get(srcRef) : undefined;

          const isMergedOnly =
            !(kidsArr instanceof PDFArray) ||
            kidsArr.size() === 0 ||
            (Boolean(srcRef) && kidsArr.asArray().every((k) => k === srcRef));

          if (isMergedOnly) {
            if (selfIncludedPageIdx !== undefined) {
              const destRef = destContext.nextRef();
              if (fqn) includedFormFieldNames.add(fqn);
              if (srcRef) {
                survivingWidgetRefs.add(srcRef);
                survivingFieldOrWidgetRefs.add(srcRef);
              }
              const node: SurvivingFieldNode = {
                kind: 'merged-terminal',
                srcRef,
                srcDict: dict,
                destRef,
                fqn,
                origPageIdx: selfIncludedPageIdx,
                keptWidgets: [],
                keptChildFields: [],
                isDirty,
              };
              allSurvivingFieldNodes.push(node);
              return node;
            }
            if (srcRef) omittedFieldRefs.add(srcRef);
            return null;
          }

          const keptWidgets: SurvivingWidgetInfo[] = [];
          const keptChildFields: SurvivingFieldNode[] = [];
          let totalWidgetKids = 0;

          for (let k = 0; k < kidsArr.size(); k++) {
            const kidRaw = kidsArr.get(k);
            const kidRef = kidRaw instanceof PDFRef ? kidRaw : undefined;
            if (kidRef && srcRef && kidRef === srcRef) continue;
            const kidDict = srcContext.lookup(kidRaw);
            if (!(kidDict instanceof PDFDict)) {
              if (kidRef) omittedFieldRefs.add(kidRef);
              continue;
            }

            if (kidDict.has(N_T) || kidDict.has(N_KIDS)) {
              const childNode = analyzeFieldNode(kidRaw, fqn);
              if (childNode) keptChildFields.push(childNode);
              else if (kidRef) omittedFieldRefs.add(kidRef);
            } else {
              totalWidgetKids++;
              const widgetPageIdx = kidRef ? annotRefToIncludedPageIdx.get(kidRef) : undefined;
              if (widgetPageIdx !== undefined) {
                const destWidgetRef = destContext.nextRef();
                if (kidRef) {
                  survivingWidgetRefs.add(kidRef);
                  survivingFieldOrWidgetRefs.add(kidRef);
                }
                keptWidgets.push({
                  origKidIdx: k,
                  srcRef: kidRef,
                  srcDict: kidDict,
                  origPageIdx: widgetPageIdx,
                  destRef: destWidgetRef,
                });
              } else if (kidRef) {
                omittedFieldRefs.add(kidRef);
              }
            }
          }

          if (keptWidgets.length === 0 && keptChildFields.length === 0) {
            if (srcRef) omittedFieldRefs.add(srcRef);
            return null;
          }

          const destRef = destContext.nextRef();
          if (srcRef) survivingFieldOrWidgetRefs.add(srcRef);

          let prunedOptIndices: number[] | undefined;
          let resetRadioValueToOff = false;
          let resetRadioDefaultValueToOff = false;

          if (keptWidgets.length > 0) {
            if (fqn) includedFormFieldNames.add(fqn);

            const widgetsWerePruned = totalWidgetKids > keptWidgets.length;
            const ftObj = getInheritableFieldEntry(dict, N_FT, srcContext);
            const ftName = ftObj instanceof PDFName ? ftObj.decodeText() : undefined;
            const ffObj = getInheritableFieldEntry(dict, N_FF, srcContext);
            const ffFlags = ffObj instanceof PDFNumber ? ffObj.asNumber() : 0;
            const isButton = ftName === 'Btn';
            const isRadio = isButton && (ffFlags & ACRO_RADIO_FLAG) !== 0;

            if (widgetsWerePruned && isButton) {
              const optObj = srcContext.lookup(dict.get(N_OPT));
              if (optObj instanceof PDFArray) {
                prunedOptIndices = keptWidgets.map((w) => w.origKidIdx);
              }

              if (isRadio) {
                const survivingOnStates = new Set<string>();
                const survivingAllowedValues = new Set<string>();
                for (const w of keptWidgets) {
                  for (const state of getWidgetOnStates(w.srcDict, srcContext)) {
                    survivingOnStates.add(state);
                    survivingAllowedValues.add(state);
                  }
                }
                if (optObj instanceof PDFArray && prunedOptIndices) {
                  for (const idx of prunedOptIndices) {
                    if (idx < optObj.size()) {
                      const optVal = srcContext.lookup(optObj.get(idx));
                      const decoded = optVal ? decodeStringOrName(optVal) : undefined;
                      if (decoded !== undefined) survivingAllowedValues.add(decoded);
                    }
                  }
                }
                if (fqn) allowedRadioValuesByField.set(fqn, survivingAllowedValues);

                const currV = srcContext.lookup(dict.get(N_V));
                if (currV instanceof PDFName && currV !== N_OFF) {
                  if (!survivingOnStates.has(currV.decodeText())) {
                    resetRadioValueToOff = true;
                  }
                }
                const currDv = srcContext.lookup(dict.get(N_DV));
                if (currDv instanceof PDFName && currDv !== N_OFF) {
                  if (!survivingOnStates.has(currDv.decodeText())) {
                    resetRadioDefaultValueToOff = true;
                  }
                }
              }
            }
          }

          const node: SurvivingFieldNode = {
            kind: 'parent',
            srcRef,
            srcDict: dict,
            destRef,
            fqn,
            keptWidgets,
            keptChildFields,
            prunedOptIndices,
            resetRadioValueToOff,
            resetRadioDefaultValueToOff,
            isDirty,
          };
          allSurvivingFieldNodes.push(node);
          return node;
        };

        for (let i = 0; i < rawFields.size(); i++) {
          const surviving = analyzeFieldNode(rawFields.get(i), '');
          if (surviving) survivingTopLevelFields.push(surviving);
        }
      }
    }
  } else {
    // Flatten mode: block any leftover AcroForm field/widget refs from being pulled via cross-references.
    const rawAcroForm = srcContext.lookup(srcDoc.catalog.get(N_ACRO_FORM));
    if (rawAcroForm instanceof PDFDict) {
      const rawFields = srcContext.lookup(rawAcroForm.get(N_FIELDS));
      if (rawFields instanceof PDFArray) {
        const stack: PDFObject[] = [];
        for (let i = 0; i < rawFields.size(); i++) stack.push(rawFields.get(i));
        const seen = new Set<PDFRef>();
        while (stack.length > 0) {
          const item = stack.pop()!;
          if (item instanceof PDFRef) {
            if (seen.has(item)) continue;
            seen.add(item);
            if (!annotRefToIncludedPageIdx.has(item)) omittedFieldRefs.add(item);
          }
          const d = srcContext.lookup(item);
          if (d instanceof PDFDict) {
            const kids = srcContext.lookup(d.get(N_KIDS));
            if (kids instanceof PDFArray) {
              for (let k = 0; k < kids.size(); k++) stack.push(kids.get(k));
            }
          }
        }
      }
    }
  }

  // Strict firewall of source references that must never cross into destDoc.
  const forbiddenRefs = new Set<PDFRef>();
  for (const r of omittedPageRefs) forbiddenRefs.add(r);
  for (const r of pageTreeNodeRefs) forbiddenRefs.add(r);
  for (const r of omittedAnnotRefs) forbiddenRefs.add(r);
  for (const r of omittedFieldRefs) forbiddenRefs.add(r);

  const srcCatalogRef = srcContext.trailerInfo.Root;
  if (srcCatalogRef instanceof PDFRef) forbiddenRefs.add(srcCatalogRef);
  const srcInfoRef = srcContext.trailerInfo.Info;
  if (srcInfoRef instanceof PDFRef) forbiddenRefs.add(srcInfoRef);
  const srcStructTreeRef = srcDoc.catalog.get(N_STRUCT_TREE_ROOT);
  if (srcStructTreeRef instanceof PDFRef) forbiddenRefs.add(srcStructTreeRef);
  const srcAcroFormRef = srcDoc.catalog.get(N_ACRO_FORM);
  if (srcAcroFormRef instanceof PDFRef) forbiddenRefs.add(srcAcroFormRef);

  const copier = new SafeSelectedPagesCopier(
    srcContext,
    destContext,
    includedPageRefToNewIndex,
    origIndexToNewIndex,
    namedDests,
    forbiddenRefs,
    includedFormFieldNames,
    survivingFieldOrWidgetRefs
  );

  // Pre-allocate destination page refs and surviving AcroForm field/widget refs.
  const destPageRefsByOrigIdx = new Map<number, PDFRef>();
  for (const origIdx of uniqueSelected) {
    const destPageRef = destContext.nextRef();
    copier.refMap.set(srcPages[origIdx].ref, destPageRef);
    destPageRefsByOrigIdx.set(origIdx, destPageRef);
  }
  for (const node of allSurvivingFieldNodes) {
    if (node.srcRef) copier.refMap.set(node.srcRef, node.destRef);
    for (const widget of node.keptWidgets) {
      if (widget.srcRef) copier.refMap.set(widget.srcRef, widget.destRef);
    }
  }

  // Populate surviving AcroForm fields/widgets and attach /AcroForm to destDoc.
  let hasDirtyFormFields = false;
  if (!options.flatten && survivingTopLevelFields.length > 0 && srcAcroFormDict) {
    const fieldSkipKeys = new Set<PDFName>([N_KIDS, N_PARENT, N_P, N_OPT, N_V, N_DV, N_AS]);
    const widgetSkipKeys = new Set<PDFName>([N_PARENT, N_P, N_AS]);

    const populateFieldNode = (node: SurvivingFieldNode, parentDestRef?: PDFRef): void => {
      const destDict = PDFDict.withContext(destContext);
      for (const [key, val] of node.srcDict.entries()) {
        if (fieldSkipKeys.has(key)) continue;
        const copied = copier.copyAnnotOrFieldEntry(key, val);
        if (copied !== OMITTED) destDict.set(key, copied);
      }

      if (parentDestRef) destDict.set(N_PARENT, parentDestRef);

      const rawOpt = node.srcDict.get(N_OPT);
      if (rawOpt !== undefined) {
        if (node.prunedOptIndices) {
          const optArr = srcContext.lookup(rawOpt);
          if (optArr instanceof PDFArray) {
            const nextOpt = PDFArray.withContext(destContext);
            for (const idx of node.prunedOptIndices) {
              if (idx < optArr.size()) {
                const copiedOpt = copier.copyObject(optArr.get(idx));
                if (copiedOpt !== OMITTED) nextOpt.push(copiedOpt);
              }
            }
            if (nextOpt.size() > 0) destDict.set(N_OPT, nextOpt);
          }
        } else {
          const copiedOpt = copier.copyObject(rawOpt);
          if (copiedOpt !== OMITTED) destDict.set(N_OPT, copiedOpt);
        }
      }

      if (node.resetRadioValueToOff) {
        destDict.set(N_V, N_OFF);
        if (node.srcDict.has(N_AS)) destDict.set(N_AS, N_OFF);
      } else {
        const rawV = node.srcDict.get(N_V);
        if (rawV !== undefined) {
          const copiedV = copier.copyObject(rawV);
          if (copiedV !== OMITTED) destDict.set(N_V, copiedV);
        }
        const rawAs = node.srcDict.get(N_AS);
        if (rawAs !== undefined) {
          const copiedAs = copier.copyObject(rawAs);
          if (copiedAs !== OMITTED) destDict.set(N_AS, copiedAs);
        }
      }

      if (node.resetRadioDefaultValueToOff) {
        destDict.set(N_DV, N_OFF);
      } else {
        const rawDv = node.srcDict.get(N_DV);
        if (rawDv !== undefined) {
          const copiedDv = copier.copyObject(rawDv);
          if (copiedDv !== OMITTED) destDict.set(N_DV, copiedDv);
        }
      }

      if (node.kind === 'merged-terminal') {
        if (node.origPageIdx !== undefined) {
          const destPageRef = destPageRefsByOrigIdx.get(node.origPageIdx);
          if (destPageRef) destDict.set(N_P, destPageRef);
        }
      } else {
        const kidsOut = PDFArray.withContext(destContext);
        for (const child of node.keptChildFields) {
          populateFieldNode(child, node.destRef);
          kidsOut.push(child.destRef);
        }
        for (const widget of node.keptWidgets) {
          const destWidgetDict = PDFDict.withContext(destContext);
          for (const [key, val] of widget.srcDict.entries()) {
            if (widgetSkipKeys.has(key)) continue;
            const copied = copier.copyAnnotOrFieldEntry(key, val);
            if (copied !== OMITTED) destWidgetDict.set(key, copied);
          }
          destWidgetDict.set(N_PARENT, node.destRef);
          const widgetPageRef = destPageRefsByOrigIdx.get(widget.origPageIdx);
          if (widgetPageRef) destWidgetDict.set(N_P, widgetPageRef);
          if (node.resetRadioValueToOff) {
            destWidgetDict.set(N_AS, N_OFF);
          } else {
            const rawWidgetAs = widget.srcDict.get(N_AS);
            if (rawWidgetAs !== undefined) {
              const copiedWidgetAs = copier.copyObject(rawWidgetAs);
              if (copiedWidgetAs !== OMITTED) destWidgetDict.set(N_AS, copiedWidgetAs);
            }
          }
          destContext.assign(widget.destRef, destWidgetDict);
          kidsOut.push(widget.destRef);
        }
        destDict.set(N_KIDS, kidsOut);
      }

      destContext.assign(node.destRef, destDict);
    };

    const topFieldsArr = PDFArray.withContext(destContext);
    for (const topNode of survivingTopLevelFields) {
      populateFieldNode(topNode, undefined);
      topFieldsArr.push(topNode.destRef);
    }

    const destAcroFormDict = PDFDict.withContext(destContext);
    destAcroFormDict.set(N_FIELDS, topFieldsArr);

    // Copy standard safe AcroForm entries (omitting /XFA which contains whole-doc form XML).
    for (const safeKey of [N_NEED_APPEARANCES, N_SIG_FLAGS, N_DA, N_Q, N_DR] as const) {
      const raw = srcAcroFormDict.get(safeKey);
      if (raw !== undefined) {
        const copied = copier.copyObject(raw);
        if (copied !== OMITTED) destAcroFormDict.set(safeKey, copied);
      }
    }

    const rawCo = srcContext.lookup(srcAcroFormDict.get(N_CO));
    if (rawCo instanceof PDFArray) {
      const nextCo = PDFArray.withContext(destContext);
      for (let i = 0; i < rawCo.size(); i++) {
        const item = rawCo.get(i);
        if (item instanceof PDFRef && survivingFieldOrWidgetRefs.has(item)) {
          const mapped = copier.refMap.get(item);
          if (mapped) nextCo.push(mapped);
        }
      }
      if (nextCo.size() > 0) destAcroFormDict.set(N_CO, nextCo);
    }

    const destAcroFormRef = destContext.register(destAcroFormDict);
    destDoc.catalog.set(N_ACRO_FORM, destAcroFormRef);

    if (options.formsModified) {
      const dirtyNodes = allSurvivingFieldNodes.filter((n) => n.isDirty);
      if (dirtyNodes.length > 0) {
        const destForm = destDoc.getForm();
        for (const node of dirtyNodes) destForm.markFieldAsDirty(node.destRef);
        hasDirtyFormFields = true;
      }
    }
  }

  // Copy each selected page preserving all visible content/resources while sanitizing /Annots & /AA.
  const pageSkipKeys = new Set<PDFName>([N_PARENT, N_B, N_STRUCT_PARENTS, N_ANNOTS, N_AA]);

  const copyPageAnnotation = (
    rawAnnot: PDFObject,
    newPageIdx: number,
    destPageRef: PDFRef
  ): CopyResult => {
    const srcAnnotRef = rawAnnot instanceof PDFRef ? rawAnnot : undefined;
    const annotDict = srcContext.lookup(rawAnnot);
    if (!(annotDict instanceof PDFDict)) return OMITTED;

    if (getNumberEntry(annotDict, N_VEDITOR_LINK, srcContext) === 1) return OMITTED;

    const rawP = annotDict.get(N_P);
    if (rawP instanceof PDFRef && omittedPageRefs.has(rawP)) return OMITTED;

    const subtype = getDictName(annotDict, N_SUBTYPE, srcContext);

    if (subtype === 'Widget') {
      if (!options.flatten) {
        if (srcAnnotRef && survivingWidgetRefs.has(srcAnnotRef)) {
          return copier.refMap.get(srcAnnotRef) ?? OMITTED;
        }
        if (srcAnnotRef && omittedFieldRefs.has(srcAnnotRef)) return OMITTED;
      }
      const widgetCopy = PDFDict.withContext(destContext);
      for (const [key, val] of annotDict.entries()) {
        if (key === N_P || key === N_PARENT) continue;
        const copied = copier.copyAnnotOrFieldEntry(key, val);
        if (copied !== OMITTED) widgetCopy.set(key, copied);
      }
      widgetCopy.set(N_P, destPageRef);
      if (!options.flatten) {
        const rawParent = annotDict.get(N_PARENT);
        if (rawParent instanceof PDFRef && survivingFieldOrWidgetRefs.has(rawParent)) {
          const mappedParent = copier.refMap.get(rawParent);
          if (mappedParent) widgetCopy.set(N_PARENT, mappedParent);
        }
      }
      return srcAnnotRef ? destContext.register(widgetCopy) : widgetCopy;
    }

    if (subtype === 'Link') {
      let copiedDest: CopyResult | undefined;
      let copiedAction: CopyResult | undefined;

      if (annotDict.has(N_DEST)) {
        copiedDest = copier.copyDestination(annotDict.get(N_DEST)!);
        if (copiedDest === OMITTED) return OMITTED;
      }
      if (annotDict.has(N_A)) {
        copiedAction = copier.copyAction(annotDict.get(N_A)!, 0);
        if (copiedAction === OMITTED) return OMITTED;
      }

      const linkCopy = PDFDict.withContext(destContext);
      for (const [key, val] of annotDict.entries()) {
        if (key === N_DEST || key === N_A || key === N_P) continue;
        const copied = copier.copyAnnotOrFieldEntry(key, val);
        if (copied !== OMITTED) linkCopy.set(key, copied);
      }
      if (copiedDest && copiedDest !== OMITTED) linkCopy.set(N_DEST, copiedDest);
      if (copiedAction && copiedAction !== OMITTED) linkCopy.set(N_A, copiedAction);
      if (annotDict.has(N_P)) linkCopy.set(N_P, destPageRef);

      if (srcAnnotRef) {
        const newLinkRef = destContext.nextRef();
        copier.refMap.set(srcAnnotRef, newLinkRef);
        destContext.assign(newLinkRef, linkCopy);
        return newLinkRef;
      }
      return linkCopy;
    }

    if (srcAnnotRef && copier.refMap.has(srcAnnotRef)) {
      const existingRef = copier.refMap.get(srcAnnotRef)!;
      const existingObj = destContext.lookup(existingRef);
      if (existingObj instanceof PDFDict) {
        remapCopiedVEditorAnnotMetadata(existingObj, newPageIdx, origIndexToNewIndex);
      }
      return existingRef;
    }

    const newAnnotRef = srcAnnotRef ? destContext.nextRef() : undefined;
    if (srcAnnotRef && newAnnotRef) copier.refMap.set(srcAnnotRef, newAnnotRef);

    const annotCopy = PDFDict.withContext(destContext);
    for (const [key, val] of annotDict.entries()) {
      if (key === N_P) {
        annotCopy.set(N_P, destPageRef);
        continue;
      }
      if ((key === N_IRT || key === N_POPUP) && val instanceof PDFRef && omittedAnnotRefs.has(val)) {
        continue;
      }
      const copied = copier.copyAnnotOrFieldEntry(key, val);
      if (copied !== OMITTED) annotCopy.set(key, copied);
    }

    remapCopiedVEditorAnnotMetadata(annotCopy, newPageIdx, origIndexToNewIndex);

    if (newAnnotRef) {
      destContext.assign(newAnnotRef, annotCopy);
      return newAnnotRef;
    }
    return annotCopy;
  };

  for (let newIdx = 0; newIdx < uniqueSelected.length; newIdx++) {
    const origIdx = uniqueSelected[newIdx];
    const srcPage = srcPages[origIdx];
    const destPageRef = destPageRefsByOrigIdx.get(origIdx)!;
    const destLeaf = PDFPageLeaf.fromMapWithContext(new Map(), destContext, true);

    for (const inheritKey of INHERITABLE_PAGE_KEYS) {
      if (!srcPage.node.has(inheritKey)) {
        const inherited = srcPage.node.getInheritableAttribute(inheritKey);
        if (inherited) {
          const copiedInherited = copier.copyObject(inherited);
          if (copiedInherited !== OMITTED) destLeaf.set(inheritKey, copiedInherited);
        }
      }
    }

    for (const [key, val] of srcPage.node.entries()) {
      if (pageSkipKeys.has(key)) continue;
      const copied = copier.copyObject(val);
      if (copied !== OMITTED) destLeaf.set(key, copied);
    }

    const rawPageAa = srcPage.node.get(N_AA);
    if (rawPageAa !== undefined) {
      const copiedAa = copier.copyAdditionalActions(rawPageAa, 0);
      if (copiedAa !== OMITTED) destLeaf.set(N_AA, copiedAa);
    }

    const srcAnnots = srcPage.node.Annots();
    if (srcAnnots instanceof PDFArray && srcAnnots.size() > 0) {
      const destAnnots = PDFArray.withContext(destContext);
      for (let k = 0; k < srcAnnots.size(); k++) {
        const copiedAnnot = copyPageAnnotation(srcAnnots.get(k), newIdx, destPageRef);
        if (copiedAnnot !== OMITTED) destAnnots.push(copiedAnnot);
      }
      if (destAnnots.size() > 0) destLeaf.set(N_ANNOTS, destAnnots);
    }

    destContext.assign(destPageRef, destLeaf);
    const destPage = PDFPage.of(destLeaf, destPageRef, destDoc);
    destDoc.addPage(destPage);
  }

  return {
    document: destDoc,
    includedFormFieldNames,
    allowedRadioValuesByField,
    hasDirtyFormFields,
  };
}

/**
 * Iterative mark-and-sweep GC of unreachable indirect objects in `pdfDoc.context`
 * rooted at the PDF trailer (`Root`, `Info`, `Encrypt`, `ID`), stripping deleted
 * notes, superseded appearance streams, old `/ObjStm` streams, and replaced
 * `VEditorState` indirect objects before full serialization.
 */
export function pruneUnreachablePdfObjects(
  pdfDoc: PDFDocument,
  options: PruneUnreachableObjectsOptions = {}
): number {
  const ctx = pdfDoc.context;
  if (!ctx.trailerInfo.Root) return 0;

  if (options.cleanDanglingAnnots) {
    for (const page of pdfDoc.getPages()) {
      const annots = page.node.Annots();
      if (!(annots instanceof PDFArray)) continue;
      let removedAny = false;
      const kept: PDFObject[] = [];
      for (let i = 0; i < annots.size(); i++) {
        const item = annots.get(i);
        if (item instanceof PDFRef && ctx.lookup(item) === undefined) {
          removedAny = true;
          continue;
        }
        kept.push(item);
      }
      if (removedAny) {
        if (kept.length > 0) page.node.set(N_ANNOTS, ctx.obj(kept));
        else page.node.delete(N_ANNOTS);
      }
    }
  }

  if (options.removeEmptyAcroForm) {
    const rawAcro = ctx.lookup(pdfDoc.catalog.get(N_ACRO_FORM));
    if (rawAcro instanceof PDFDict) {
      const fields = ctx.lookup(rawAcro.get(N_FIELDS));
      if (!fields || (fields instanceof PDFArray && fields.size() === 0)) {
        pdfDoc.catalog.delete(N_ACRO_FORM);
      }
    }
  }

  const reachableRefs = new Set<PDFRef>();
  const visitedContainers = new Set<PDFObject>();
  const stack: PDFObject[] = [];

  for (const val of Object.values(ctx.trailerInfo)) {
    if (val instanceof PDFObject) stack.push(val);
  }
  stack.push(pdfDoc.catalog);

  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr instanceof PDFRef) {
      if (reachableRefs.has(curr)) continue;
      reachableRefs.add(curr);
      const target = ctx.lookup(curr);
      if (target) stack.push(target);
      continue;
    }
    if (curr instanceof PDFDict) {
      if (visitedContainers.has(curr)) continue;
      visitedContainers.add(curr);
      for (const [, value] of curr.entries()) {
        if (
          value instanceof PDFRef ||
          value instanceof PDFDict ||
          value instanceof PDFArray ||
          value instanceof PDFStream
        ) {
          stack.push(value);
        }
      }
      continue;
    }
    if (curr instanceof PDFArray) {
      if (visitedContainers.has(curr)) continue;
      visitedContainers.add(curr);
      for (let i = 0; i < curr.size(); i++) {
        const item = curr.get(i);
        if (
          item instanceof PDFRef ||
          item instanceof PDFDict ||
          item instanceof PDFArray ||
          item instanceof PDFStream
        ) {
          stack.push(item);
        }
      }
      continue;
    }
    if (curr instanceof PDFStream) {
      if (visitedContainers.has(curr)) continue;
      visitedContainers.add(curr);
      stack.push(curr.dict);
    }
  }

  let deletedCount = 0;
  let maxLiveObjNum = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!reachableRefs.has(ref)) {
      ctx.delete(ref);
      deletedCount++;
    } else if (ref.objectNumber > maxLiveObjNum) {
      maxLiveObjNum = ref.objectNumber;
    }
  }

  const ctxInternal = ctx as any;
  if (
    ctxInternal.pushGraphicsStateContentStreamRef instanceof PDFRef &&
    !reachableRefs.has(ctxInternal.pushGraphicsStateContentStreamRef)
  ) {
    ctxInternal.pushGraphicsStateContentStreamRef = undefined;
  }
  if (
    ctxInternal.popGraphicsStateContentStreamRef instanceof PDFRef &&
    !reachableRefs.has(ctxInternal.popGraphicsStateContentStreamRef)
  ) {
    ctxInternal.popGraphicsStateContentStreamRef = undefined;
  }

  if (maxLiveObjNum > 0) ctx.largestObjectNumber = maxLiveObjNum;
  return deletedCount;
}

/**
 * Shared finalization and serialization pipeline for both the Web Worker
 * (`pdf-save.worker.ts`) and in-process (`export-pdf.ts`) PDF export paths.
 */
export async function finalizeAndSerializePdfExport(
  params: FinalizeAndSerializePdfExportParams
): Promise<Uint8Array> {
  const {
    pdfDoc,
    pages,
    selectedIndices,
    isSelectedPagesExport,
    annotations,
    docSnapshot,
    compositeStateByPage,
    flatten,
    formsModified,
    password,
    saveOpts,
  } = params;

  if (isSelectedPagesExport) {
    const selected = await buildSelectedPagesDocument(pdfDoc, selectedIndices, {
      flatten,
      formsModified,
    });
    const selectedDocument = selected.document;

    syncVEditorLinkAnnotations(
      selectedDocument,
      selectedDocument.getPages(),
      selectedIndices,
      annotations
    );
    applyVEditorCatalogState(
      selectedDocument.catalog,
      docSnapshot,
      compositeStateByPage,
      flatten,
      selectedIndices,
      {
        allowedFormFieldNames: selected.includedFormFieldNames,
        allowedRadioValuesByField: selected.allowedRadioValuesByField,
      }
    );

    if (saveOpts.updateFieldAppearances && selected.hasDirtyFormFields && !flatten) {
      selectedDocument.getForm().updateFieldAppearances();
    }
    await selectedDocument.flush();
    pruneUnreachablePdfObjects(selectedDocument, {
      cleanDanglingAnnots: flatten,
      removeEmptyAcroForm: flatten,
    });

    return password
      ? await encryptAndSavePdfDocument(selectedDocument, password)
      : await selectedDocument.save({ ...saveOpts, updateFieldAppearances: false });
  }

  syncVEditorLinkAnnotations(
    pdfDoc,
    pages,
    pages.map((_, idx) => idx),
    annotations
  );
  applyVEditorCatalogState(pdfDoc.catalog, docSnapshot, compositeStateByPage, flatten);

  if (saveOpts.updateFieldAppearances && !flatten) {
    const initializedForm = getSourceFormIfInitialized(pdfDoc);
    if (initializedForm) initializedForm.updateFieldAppearances();
  }
  await pdfDoc.flush();
  pruneUnreachablePdfObjects(pdfDoc, {
    cleanDanglingAnnots: flatten,
    removeEmptyAcroForm: flatten,
  });

  return password
    ? await encryptAndSavePdfDocument(pdfDoc, password)
    : await pdfDoc.save({ ...saveOpts, updateFieldAppearances: false });
}
