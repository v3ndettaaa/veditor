/**
 * Annotation Data Exporter & Importer
 * Supports lossless JSON backup/restore (annotations, layers, bookmarks, form values)
 * with atomic validation, safe structural-sharing ID merge, collision handling, and Undo,
 * plus Adobe XFDF export (delegated to `./export-xfdf`).
 */

import { store } from '../core/store';
import { history, type Command } from '../core/history';
import { showAppConfirm } from '../ui/components/app-dialog';
import { tr } from '../ui/i18n';
import { exportDocumentToXfdf } from './export-xfdf';
import type {
  Annotation,
  BoundingBox,
  DocumentSession,
  Layer,
  Point,
  UserBookmarkItem,
} from '../core/types';

export type JsonImportCollisionPolicy = 'keep-newer' | 'keep-existing' | 'overwrite';

export interface JsonImportOptions {
  /** Target document to import into; defaults to `store.activeDocument`. */
  targetDocument?: DocumentSession;
  /** How to resolve items with the same ID/key and differing content. Default: `'keep-newer'`. */
  collisionPolicy?: JsonImportCollisionPolicy;
  /** When true, records an undoable history command if the document changed. Default: `false`. */
  recordHistory?: boolean;
}

export interface JsonImportCounts {
  annotations: number;
  layers: number;
  bookmarks: number;
  formValues: number;
}

export interface JsonImportOutOfRangeCounts {
  annotations: number;
  layers: number;
  bookmarks: number;
}

export interface JsonImportCollisions {
  willOverwrite: JsonImportCounts;
  willKeepExisting: JsonImportCounts;
  totalWillOverwrite: number;
  totalWillKeepExisting: number;
}

/**
 * Delta snapshot covering only collections/pages touched by an import.
 * Untouched pages and immutable annotation objects are shared by reference
 * so multi-MB handwritten notes are never deep-cloned on plan, import, or undo.
 */
interface BackupDelta {
  annotations?: { before: Record<number, Annotation[] | undefined>; after: Record<number, Annotation[] | undefined> };
  layers?: { before: Record<number, Layer[] | undefined>; after: Record<number, Layer[] | undefined> };
  userBookmarks?: { before: UserBookmarkItem[] | undefined; after: UserBookmarkItem[] };
  formValues?: { before: Record<string, string | boolean> | undefined; after: Record<string, string | boolean> };
}

export interface JsonImportResult {
  ok: boolean;
  error?: string;
  changed: boolean;
  added: JsonImportCounts;
  updated: JsonImportCounts;
  skippedDuplicates: JsonImportCounts;
  keptExisting: JsonImportCounts;
  skippedOutOfRange: JsonImportOutOfRangeCounts;
  collisions: JsonImportCollisions;
}

export interface JsonImportPlan extends JsonImportResult {
  targetDocId?: string;
  /** @internal */
  delta?: BackupDelta;
}

interface ValidatedBackupPayload {
  annotations?: Record<number, Annotation[]>;
  layers?: Record<number, Layer[]>;
  userBookmarks?: UserBookmarkItem[];
  formValues?: Record<string, string | boolean>;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_ANNOTATION_TYPES = new Set<string>([
  'pen',
  'highlighter',
  'rectangle',
  'ellipse',
  'line',
  'arrow',
  'polygon',
  'freeform-shape',
  'text',
  'latex',
  'sticky-note',
  'link',
  'stamp',
  'measure-distance',
  'measure-angle',
  'measure-area',
  'signature',
]);

function emptyCounts(): JsonImportCounts {
  return { annotations: 0, layers: 0, bookmarks: 0, formValues: 0 };
}

function sumCounts(c: JsonImportCounts): number {
  return c.annotations + c.layers + c.bookmarks + c.formValues;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidPageKey(key: string): boolean {
  return !FORBIDDEN_KEYS.has(key) && /^(0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key));
}

function isValidPoint(value: unknown): value is Point {
  return isPlainObject(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isValidBox(value: unknown): value is BoundingBox {
  return (
    isPlainObject(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height) &&
    value.width >= 0 &&
    value.height >= 0 &&
    (value.rotation === undefined || isFiniteNumber(value.rotation))
  );
}

function isValidAnnotation(value: unknown, depth = 0): value is Annotation {
  if (depth > 3 || !isPlainObject(value)) return false;
  if (typeof value.id !== 'string' || value.id.trim().length === 0) return false;
  if (typeof value.type !== 'string' || !VALID_ANNOTATION_TYPES.has(value.type)) return false;
  if (!isValidBox(value.box)) return false;
  if (value.pageIndex !== undefined && (!Number.isInteger(value.pageIndex) || (value.pageIndex as number) < 0)) return false;
  if (value.layerId !== undefined && typeof value.layerId !== 'string') return false;
  if (value.opacity !== undefined && !isFiniteNumber(value.opacity)) return false;
  if (value.createdAt !== undefined && !isFiniteNumber(value.createdAt)) return false;
  if (value.updatedAt !== undefined && !isFiniteNumber(value.updatedAt)) return false;
  if (value.rotation !== undefined && !isFiniteNumber(value.rotation)) return false;

  if (value.points !== undefined) {
    if (!Array.isArray(value.points)) return false;
    if (value.type === 'signature') {
      if (!value.points.every((path) => Array.isArray(path) && path.every(isValidPoint))) return false;
    } else if (!value.points.every(isValidPoint)) {
      return false;
    }
  }

  if (value.quadPoints !== undefined) {
    if (
      !Array.isArray(value.quadPoints) ||
      !value.quadPoints.every((q) => Array.isArray(q) && q.length >= 3 && q.every(isValidPoint))
    ) {
      return false;
    }
  }

  if (value.type === 'sticky-note') {
    if (value.strokes !== undefined) {
      if (
        !Array.isArray(value.strokes) ||
        !value.strokes.every((s) => isPlainObject(s) && Array.isArray(s.points) && s.points.every(isValidPoint))
      ) {
        return false;
      }
    }
    if (value.items !== undefined) {
      if (!Array.isArray(value.items) || !value.items.every((it) => isValidAnnotation(it, depth + 1))) {
        return false;
      }
    }
  }

  return true;
}

function isValidLayer(value: unknown): value is Layer {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.name === 'string' &&
    typeof value.visible === 'boolean' &&
    typeof value.locked === 'boolean' &&
    isFiniteNumber(value.opacity) &&
    isFiniteNumber(value.order)
  );
}

function isValidUserBookmark(value: unknown): value is UserBookmarkItem {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.title === 'string' &&
    typeof value.pageIndex === 'number' &&
    Number.isInteger(value.pageIndex) &&
    value.pageIndex >= 0 &&
    isFiniteNumber(value.createdAt) &&
    (value.updatedAt === undefined || isFiniteNumber(value.updatedAt)) &&
    (value.note === undefined || typeof value.note === 'string')
  );
}

/**
 * Validates the freshly `JSON.parse`'d payload atomically in place without re-cloning.
 */
function validateBackupPayload(
  raw: unknown
): { ok: true; payload: ValidatedBackupPayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) return { ok: false, error: 'Backup root must be a JSON object.' };
  if (raw.generator !== undefined && raw.generator !== 'veditor') return { ok: false, error: 'Unsupported backup generator.' };
  if (raw.version !== undefined && typeof raw.version !== 'string') return { ok: false, error: 'Invalid backup version.' };
  if (raw.documentName !== undefined && typeof raw.documentName !== 'string') return { ok: false, error: 'Invalid documentName field.' };
  if (raw.pageCount !== undefined && (!Number.isInteger(raw.pageCount) || (raw.pageCount as number) < 0)) {
    return { ok: false, error: 'Invalid pageCount field.' };
  }
  if (raw.exportedAt !== undefined && !isFiniteNumber(raw.exportedAt)) return { ok: false, error: 'Invalid exportedAt field.' };

  if (
    raw.annotations === undefined &&
    raw.layers === undefined &&
    raw.userBookmarks === undefined &&
    raw.formValues === undefined
  ) {
    return { ok: false, error: 'Backup contains no recognized annotation, layer, bookmark, or form data.' };
  }

  const payload: ValidatedBackupPayload = {};

  if (raw.annotations !== undefined) {
    if (!isPlainObject(raw.annotations)) return { ok: false, error: 'Invalid annotations section.' };
    const annotations: Record<number, Annotation[]> = {};
    for (const key of Object.keys(raw.annotations)) {
      if (!isValidPageKey(key)) return { ok: false, error: `Invalid annotation page index "${key}".` };
      const list = raw.annotations[key];
      if (!Array.isArray(list)) return { ok: false, error: `Annotations for page ${key} must be an array.` };
      const pageIdx = Number(key);
      for (let i = 0; i < list.length; i++) {
        if (!isValidAnnotation(list[i])) {
          return { ok: false, error: `Invalid annotation entry at page ${key}, index ${i}.` };
        }
        (list[i] as Annotation).pageIndex = pageIdx;
      }
      annotations[pageIdx] = list as Annotation[];
    }
    payload.annotations = annotations;
  }

  if (raw.layers !== undefined) {
    if (!isPlainObject(raw.layers)) return { ok: false, error: 'Invalid layers section.' };
    const layers: Record<number, Layer[]> = {};
    for (const key of Object.keys(raw.layers)) {
      if (!isValidPageKey(key)) return { ok: false, error: `Invalid layer page index "${key}".` };
      const list = raw.layers[key];
      if (!Array.isArray(list)) return { ok: false, error: `Layers for page ${key} must be an array.` };
      for (let i = 0; i < list.length; i++) {
        if (!isValidLayer(list[i])) {
          return { ok: false, error: `Invalid layer entry at page ${key}, index ${i}.` };
        }
      }
      layers[Number(key)] = list as Layer[];
    }
    payload.layers = layers;
  }

  if (raw.userBookmarks !== undefined) {
    if (!Array.isArray(raw.userBookmarks)) return { ok: false, error: 'Invalid userBookmarks section.' };
    for (let i = 0; i < raw.userBookmarks.length; i++) {
      if (!isValidUserBookmark(raw.userBookmarks[i])) {
        return { ok: false, error: `Invalid bookmark entry at index ${i}.` };
      }
    }
    payload.userBookmarks = raw.userBookmarks as UserBookmarkItem[];
  }

  if (raw.formValues !== undefined) {
    if (!isPlainObject(raw.formValues)) return { ok: false, error: 'Invalid formValues section.' };
    const formValues: Record<string, string | boolean> = {};
    for (const key of Object.keys(raw.formValues)) {
      if (FORBIDDEN_KEYS.has(key)) return { ok: false, error: `Forbidden formValues key "${key}".` };
      const val = raw.formValues[key];
      if (typeof val !== 'string' && typeof val !== 'boolean') {
        return { ok: false, error: `Invalid form value type for field "${key}".` };
      }
      formValues[key] = val;
    }
    payload.formValues = formValues;
  }

  return { ok: true, payload };
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!canonicalEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
      if (!canonicalEqual(objA[key], objB[key])) return false;
    }
    return true;
  }
  return false;
}

/** Fast-path equality that rejects differing annotations before scanning large stroke arrays. */
function annotationsEqual(a: Annotation, b: Annotation): boolean {
  if (a === b) return true;
  if (
    a.type !== b.type ||
    a.pageIndex !== b.pageIndex ||
    a.updatedAt !== b.updatedAt ||
    a.createdAt !== b.createdAt ||
    a.layerId !== b.layerId ||
    a.opacity !== b.opacity ||
    a.box.x !== b.box.x ||
    a.box.y !== b.box.y ||
    a.box.width !== b.box.width ||
    a.box.height !== b.box.height
  ) {
    return false;
  }
  const ptsA = (a as { points?: unknown[] }).points;
  const ptsB = (b as { points?: unknown[] }).points;
  if (Array.isArray(ptsA) !== Array.isArray(ptsB) || (ptsA && ptsB && ptsA.length !== ptsB.length)) {
    return false;
  }
  if (a.type === 'sticky-note' && b.type === 'sticky-note') {
    if (a.text !== b.text || (a.strokes?.length ?? 0) !== (b.strokes?.length ?? 0)) return false;
  }
  return canonicalEqual(a, b);
}

function itemTimestamp(item: { createdAt?: number; updatedAt?: number }): number {
  const updated = isFiniteNumber(item.updatedAt) ? item.updatedAt : 0;
  const created = isFiniteNumber(item.createdAt) ? item.createdAt : 0;
  return Math.max(updated, created);
}

function resolveLiveDocument(docId: string): DocumentSession | null {
  return (
    store.openDocuments.get(docId) ??
    (store.activeDocument?.id === docId ? store.activeDocument : null)
  );
}

function applyDelta(doc: DocumentSession, delta: BackupDelta, direction: 'after' | 'before'): void {
  if (delta.annotations) {
    const map = direction === 'after' ? delta.annotations.after : delta.annotations.before;
    const next: Record<number, Annotation[]> = { ...(doc.annotations || {}) };
    for (const [key, list] of Object.entries(map)) {
      const pageIdx = Number(key);
      if (list === undefined) delete next[pageIdx];
      else next[pageIdx] = [...list];
    }
    doc.annotations = next;
  }
  if (delta.layers) {
    const map = direction === 'after' ? delta.layers.after : delta.layers.before;
    const next: Record<number, Layer[]> = { ...(doc.layers || {}) };
    for (const [key, list] of Object.entries(map)) {
      const pageIdx = Number(key);
      if (list === undefined) delete next[pageIdx];
      else next[pageIdx] = [...list];
    }
    doc.layers = next;
  }
  if (delta.userBookmarks) {
    const list = direction === 'after' ? delta.userBookmarks.after : delta.userBookmarks.before;
    doc.userBookmarks = list ? [...list] : undefined;
  }
  if (delta.formValues) {
    const vals = direction === 'after' ? delta.formValues.after : delta.formValues.before;
    doc.formValues = vals ? { ...vals } : undefined;
  }
  doc.lastModifiedAt = Date.now();
}

/**
 * Undoable command for importing a JSON backup into a specific document.
 * Stores only shallow page-level deltas so multi-MB ink strokes are never copied.
 */
export class ImportJsonBackupCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  constructor(
    private readonly _docId: string,
    private readonly _delta: BackupDelta,
    description?: string
  ) {
    this.description = description ?? 'Import JSON backup';
  }

  private run(direction: 'after' | 'before'): void {
    const doc = resolveLiveDocument(this._docId);
    if (!doc) return;
    applyDelta(doc, this._delta, direction);
    if (typeof window !== 'undefined' && store.activeDocument?.id === this._docId) {
      (window as any).app?.repaintAllVisibleAnnotations?.();
    }
  }

  execute(): void {
    this.run('after');
  }

  undo(): void {
    this.run('before');
  }
}

function executeCommandForDocument(docId: string, command: Command): void {
  const activeId = store.activeDocument?.id ?? null;
  if (activeId === docId) {
    history.execute(command);
    return;
  }
  history.switchDocument(docId);
  try {
    history.execute(command);
  } finally {
    history.switchDocument(activeId);
  }
}

function failedPlan(error: string): JsonImportPlan {
  return {
    ok: false,
    error,
    changed: false,
    added: emptyCounts(),
    updated: emptyCounts(),
    skippedDuplicates: emptyCounts(),
    keptExisting: emptyCounts(),
    skippedOutOfRange: { annotations: 0, layers: 0, bookmarks: 0 },
    collisions: {
      willOverwrite: emptyCounts(),
      willKeepExisting: emptyCounts(),
      totalWillOverwrite: 0,
      totalWillKeepExisting: 0,
    },
  };
}

export class DataExporter {
  public exportToJSON(targetDoc?: DocumentSession): string {
    const doc = targetDoc ?? store.activeDocument;
    if (!doc) throw new Error('No active document');

    return JSON.stringify(
      {
        version: '12.2.0',
        generator: 'veditor',
        documentName: doc.name,
        pageCount: doc.pageCount,
        exportedAt: Date.now(),
        annotations: doc.annotations || {},
        layers: doc.layers || {},
        userBookmarks: doc.userBookmarks || [],
        formValues: doc.formValues || {},
      },
      null,
      2
    );
  }

  /**
   * Atomically parses, validates, and plans a JSON backup merge against `targetDocument`
   * (or `store.activeDocument`) without mutating the document or deep-cloning untouched data.
   */
  public planImportFromJSON(jsonString: string, options: JsonImportOptions = {}): JsonImportPlan {
    const doc = options.targetDocument ?? store.activeDocument;
    if (!doc) return failedPlan('No active document.');
    if (doc.readOnly) return failedPlan('Target document is read-only.');

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(jsonString);
    } catch {
      return failedPlan('Invalid JSON syntax.');
    }

    const validation = validateBackupPayload(parsedRaw);
    if (!validation.ok) return failedPlan(validation.error);

    const policy: JsonImportCollisionPolicy = options.collisionPolicy ?? 'keep-newer';
    const { payload } = validation;
    const maxPages = doc.pageCount > 0 ? doc.pageCount : Number.POSITIVE_INFINITY;

    const added = emptyCounts();
    const updated = emptyCounts();
    const skippedDuplicates = emptyCounts();
    const keptExisting = emptyCounts();
    const skippedOutOfRange: JsonImportOutOfRangeCounts = { annotations: 0, layers: 0, bookmarks: 0 };
    const delta: BackupDelta = {};

    // 1. Merge annotations by ID (copy-on-write per touched page only).
    if (payload.annotations) {
      const existingMap = doc.annotations || {};
      const existingById = new Map<string, { pageIdx: number; index: number; item: Annotation }>();
      for (const [pageKey, list] of Object.entries(existingMap)) {
        const pageIdx = Number(pageKey);
        if (!Array.isArray(list)) continue;
        for (let idx = 0; idx < list.length; idx++) {
          const item = list[idx];
          if (item?.id && !existingById.has(item.id)) {
            existingById.set(item.id, { pageIdx, index: idx, item });
          }
        }
      }

      const dedupedIncoming = new Map<string, { pageIdx: number; item: Annotation }>();
      for (const [k, list] of Object.entries(payload.annotations).sort((a, b) => Number(a[0]) - Number(b[0]))) {
        const pageIdx = Number(k);
        if (pageIdx >= maxPages) {
          skippedOutOfRange.annotations += list.length;
          continue;
        }
        for (const incoming of list) {
          const prev = dedupedIncoming.get(incoming.id);
          if (!prev || itemTimestamp(incoming) >= itemTimestamp(prev.item)) {
            dedupedIncoming.set(incoming.id, { pageIdx, item: incoming });
          }
        }
      }

      const beforePages: Record<number, Annotation[] | undefined> = {};
      const afterPages: Record<number, Annotation[] | undefined> = {};
      const ensureMutablePage = (pageIdx: number): Annotation[] => {
        if (!(pageIdx in afterPages)) {
          const orig = existingMap[pageIdx];
          beforePages[pageIdx] = orig ? [...orig] : undefined;
          afterPages[pageIdx] = orig ? [...orig] : [];
        }
        return afterPages[pageIdx]!;
      };

      for (const { pageIdx, item: incoming } of dedupedIncoming.values()) {
        const found = existingById.get(incoming.id);
        if (!found) {
          const list = ensureMutablePage(pageIdx);
          list.push(incoming);
          existingById.set(incoming.id, { pageIdx, index: list.length - 1, item: incoming });
          added.annotations++;
          continue;
        }
        if (found.pageIdx === pageIdx && annotationsEqual(found.item, incoming)) {
          skippedDuplicates.annotations++;
          continue;
        }
        const shouldOverwrite =
          policy === 'overwrite' || (policy === 'keep-newer' && itemTimestamp(incoming) > itemTimestamp(found.item));
        if (shouldOverwrite) {
          if (found.pageIdx === pageIdx) {
            const list = ensureMutablePage(pageIdx);
            list[found.index] = incoming;
            found.item = incoming;
          } else {
            const oldList = ensureMutablePage(found.pageIdx);
            const rmIdx = oldList.findIndex((a) => a.id === incoming.id);
            if (rmIdx >= 0) oldList.splice(rmIdx, 1);
            const nextList = ensureMutablePage(pageIdx);
            nextList.push(incoming);
            existingById.set(incoming.id, { pageIdx, index: nextList.length - 1, item: incoming });
          }
          updated.annotations++;
        } else {
          keptExisting.annotations++;
        }
      }

      if (Object.keys(afterPages).length > 0) {
        delta.annotations = { before: beforePages, after: afterPages };
      }
    }

    // 2. Merge layers per page by ID (copy-on-write per touched page only).
    if (payload.layers) {
      const existingLayers = doc.layers || {};
      const beforePages: Record<number, Layer[] | undefined> = {};
      const afterPages: Record<number, Layer[] | undefined> = {};
      const ensureMutableLayerPage = (pageIdx: number): Layer[] => {
        if (!(pageIdx in afterPages)) {
          const orig = existingLayers[pageIdx];
          beforePages[pageIdx] = orig ? [...orig] : undefined;
          afterPages[pageIdx] = orig ? [...orig] : [];
        }
        return afterPages[pageIdx]!;
      };

      for (const [k, incomingList] of Object.entries(payload.layers).sort((a, b) => Number(a[0]) - Number(b[0]))) {
        const pageIdx = Number(k);
        if (pageIdx >= maxPages) {
          skippedOutOfRange.layers += incomingList.length;
          continue;
        }
        const deduped = new Map<string, Layer>();
        for (const layer of incomingList) deduped.set(layer.id, layer);

        const currentList = existingLayers[pageIdx] || [];
        const existingIdxById = new Map<string, number>();
        currentList.forEach((l, i) => {
          if (l?.id && !existingIdxById.has(l.id)) existingIdxById.set(l.id, i);
        });

        for (const incoming of deduped.values()) {
          const existingIdx = existingIdxById.get(incoming.id);
          if (existingIdx === undefined) {
            const list = ensureMutableLayerPage(pageIdx);
            list.push(incoming);
            existingIdxById.set(incoming.id, list.length - 1);
            added.layers++;
            continue;
          }
          const existing = (afterPages[pageIdx] ?? currentList)[existingIdx];
          if (canonicalEqual(existing, incoming)) {
            skippedDuplicates.layers++;
            continue;
          }
          if (policy === 'overwrite') {
            const list = ensureMutableLayerPage(pageIdx);
            list[existingIdx] = incoming;
            updated.layers++;
          } else {
            keptExisting.layers++;
          }
        }
      }

      if (Object.keys(afterPages).length > 0) {
        delta.layers = { before: beforePages, after: afterPages };
      }
    }

    // 3. Merge user bookmarks by ID without dropping existing bookmarks.
    if (payload.userBookmarks) {
      const deduped = new Map<string, UserBookmarkItem>();
      for (const bm of payload.userBookmarks) {
        if (bm.pageIndex >= maxPages) {
          skippedOutOfRange.bookmarks++;
          continue;
        }
        const prev = deduped.get(bm.id);
        if (!prev || itemTimestamp(bm) >= itemTimestamp(prev)) deduped.set(bm.id, bm);
      }

      const origBookmarks = doc.userBookmarks;
      let nextBookmarks: UserBookmarkItem[] | null = null;
      const existingIdxById = new Map<string, number>();
      (origBookmarks || []).forEach((bm, i) => {
        if (bm?.id && !existingIdxById.has(bm.id)) existingIdxById.set(bm.id, i);
      });

      const ensureMutableBookmarks = (): UserBookmarkItem[] => {
        if (!nextBookmarks) nextBookmarks = origBookmarks ? [...origBookmarks] : [];
        return nextBookmarks;
      };

      for (const incoming of deduped.values()) {
        const existingIdx = existingIdxById.get(incoming.id);
        if (existingIdx === undefined) {
          const list = ensureMutableBookmarks();
          list.push(incoming);
          existingIdxById.set(incoming.id, list.length - 1);
          added.bookmarks++;
          continue;
        }
        const existing = (nextBookmarks ?? origBookmarks!)[existingIdx];
        if (canonicalEqual(existing, incoming)) {
          skippedDuplicates.bookmarks++;
          continue;
        }
        const shouldOverwrite =
          policy === 'overwrite' || (policy === 'keep-newer' && itemTimestamp(incoming) > itemTimestamp(existing));
        if (shouldOverwrite) {
          ensureMutableBookmarks()[existingIdx] = incoming;
          updated.bookmarks++;
        } else {
          keptExisting.bookmarks++;
        }
      }

      if (nextBookmarks) {
        delta.userBookmarks = {
          before: origBookmarks ? [...origBookmarks] : undefined,
          after: nextBookmarks,
        };
      }
    }

    // 4. Merge form values per field without silently overwriting existing values.
    if (payload.formValues) {
      const origForm = doc.formValues;
      let nextForm: Record<string, string | boolean> | null = null;
      const ensureMutableForm = (): Record<string, string | boolean> => {
        if (!nextForm) nextForm = { ...(origForm || {}) };
        return nextForm;
      };

      for (const [key, incomingVal] of Object.entries(payload.formValues)) {
        const hasExisting =
          origForm !== undefined &&
          Object.prototype.hasOwnProperty.call(origForm, key) &&
          origForm[key] !== undefined;
        if (!hasExisting) {
          ensureMutableForm()[key] = incomingVal;
          added.formValues++;
        } else if (origForm[key] === incomingVal) {
          skippedDuplicates.formValues++;
        } else if (policy === 'overwrite') {
          ensureMutableForm()[key] = incomingVal;
          updated.formValues++;
        } else {
          keptExisting.formValues++;
        }
      }

      if (nextForm) {
        delta.formValues = {
          before: origForm ? { ...origForm } : undefined,
          after: nextForm,
        };
      }
    }

    const totalUpdated = sumCounts(updated);
    const totalKept = sumCounts(keptExisting);
    const changed = sumCounts(added) > 0 || totalUpdated > 0;

    return {
      ok: true,
      targetDocId: doc.id,
      changed,
      added,
      updated,
      skippedDuplicates,
      keptExisting,
      skippedOutOfRange,
      collisions: {
        willOverwrite: { ...updated },
        willKeepExisting: { ...keptExisting },
        totalWillOverwrite: totalUpdated,
        totalWillKeepExisting: totalKept,
      },
      delta,
    };
  }

  /**
   * Atomically validates and merges a JSON backup into `targetDocument` (or `store.activeDocument`).
   */
  public importFromJSONDetailed(jsonString: string, options: JsonImportOptions = {}): JsonImportResult {
    const doc = options.targetDocument ?? store.activeDocument;
    const plan = this.planImportFromJSON(jsonString, { ...options, targetDocument: doc ?? undefined });
    if (!plan.ok || !doc) {
      const { delta: _d, targetDocId: _id, ...result } = plan;
      return result;
    }

    if (plan.changed && plan.delta) {
      if (options.recordHistory) {
        const total = sumCounts(plan.added) + sumCounts(plan.updated);
        const cmd = new ImportJsonBackupCommand(
          doc.id,
          plan.delta,
          `Import JSON backup (${total} item${total === 1 ? '' : 's'})`
        );
        executeCommandForDocument(doc.id, cmd);
      } else {
        applyDelta(doc, plan.delta, 'after');
      }
    }

    const { delta: _d, targetDocId: _id, ...result } = plan;
    return result;
  }

  public importFromJSON(jsonString: string, options: JsonImportOptions = {}): boolean {
    return this.importFromJSONDetailed(jsonString, options).ok;
  }

  /**
   * Applies an already-validated `JsonImportPlan` without re-parsing JSON.
   */
  public applyPlannedJSONImport(
    plan: JsonImportPlan,
    targetDoc: DocumentSession,
    recordHistory = true
  ): JsonImportResult {
    if (!plan.ok || plan.targetDocId !== targetDoc.id) {
      return failedPlan(plan.error || 'Import plan does not match target document.');
    }
    if (plan.changed && plan.delta) {
      if (recordHistory) {
        const total = sumCounts(plan.added) + sumCounts(plan.updated);
        const cmd = new ImportJsonBackupCommand(
          targetDoc.id,
          plan.delta,
          `Import JSON backup (${total} item${total === 1 ? '' : 's'})`
        );
        executeCommandForDocument(targetDoc.id, cmd);
      } else {
        applyDelta(targetDoc, plan.delta, 'after');
      }
    }
    const { delta: _d, targetDocId: _id, ...result } = plan;
    return result;
  }

  public async confirmJSONImportCollision(opts: {
    documentName: string;
    mode: 'overwrite-newer-from-backup' | 'replace-conflicting-existing';
    collisionCount: number;
  }): Promise<boolean> {
    const count = opts.collisionCount;
    if (opts.mode === 'overwrite-newer-from-backup') {
      return showAppConfirm({
        title: tr('Confirm Backup Merge', 'تأیید ادغام فایل پشتیبان'),
        message: tr(
          `Importing this backup into "${opts.documentName}" will overwrite ${count} existing item${count === 1 ? '' : 's'} with newer versions from the backup. Other items will be kept, and you can undo this action.`,
          `وارد کردن این فایل پشتیبان به «${opts.documentName}» باعث جایگزینی ${count} مورد موجود با نسخهٔ جدیدتر پشتیبان می‌شود. سایر موارد حفظ می‌شوند و می‌توانید این عملیات را واگرد (Undo) کنید.`
        ),
        confirmLabel: tr('Import & Overwrite', 'وارد کردن و جایگزینی'),
        cancelLabel: tr('Cancel', 'انصراف'),
        tone: 'warning',
      });
    }

    return showAppConfirm({
      title: tr('Conflicting Backup Items', 'تعارض در موارد پشتیبان'),
      message: tr(
        `This backup has ${count} item${count === 1 ? '' : 's'} that differ from newer or existing entries in "${opts.documentName}". Replace those conflicting entries with the backup values? Unrelated items will be kept, and you can undo this action.`,
        `این فایل پشتیبان شامل ${count} مورد است که با مقادیر جدیدتر یا فعلی در «${opts.documentName}» تفاوت دارد. آیا موارد متعارض با نسخهٔ پشتیبان جایگزین شوند؟ سایر موارد حفظ می‌شوند و امکان واگرد (Undo) وجود دارد.`
      ),
      confirmLabel: tr('Replace Conflicting', 'جایگزینی موارد متعارض'),
      cancelLabel: tr('Keep Existing', 'حفظ موارد فعلی'),
      tone: 'warning',
    });
  }

  public downloadTextFile(content: string, filename: string, mimeType = 'text/plain;charset=utf-8'): void {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  public exportToXFDF(targetDoc?: DocumentSession): string {
    const doc = targetDoc ?? store.activeDocument;
    if (!doc) throw new Error('No active document');
    return exportDocumentToXfdf(doc);
  }
}

export const dataExporter = new DataExporter();
