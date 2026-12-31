/**
 * Save / Save As service.
 * Save writes annotation changes back into the opened PDF (same document);
 * Save As prompts for a new file/location.
 */

import { store } from '../core/store';
import { PageOpsCommand } from '../core/history';
import { pdfEngine } from '../core/pdf-engine';
import { viewportManager } from '../core/viewport';
import { pdfExporter, loadUnicodeFont } from './export-pdf';
import type { PDFExportOptions } from './export-pdf';
import { buildNormalizedNativeAnnotationsMap, collectCompositeAnnotationsByPage, type PreRenderedCompositeStamp } from './pdf-export-shared';
import { buildIncrementalPdfUpdate } from './pdf-incremental';
import { imageExporter } from './export-image';
import { dataExporter } from './export-data';
import { buildZipBlob, ZipBlobBuilder } from './zip';
import {
  saveDocumentSession,
  getDocumentSession,
  getDocumentSessionMetadata,
  savePersistedFileHandle,
  getPersistedFileHandle
} from './storage';
import { autoRecover } from './autorecover';
import { showToast } from '../ui/components/toast';
import { showFileRecoveryDialog } from '../ui/components/app-dialog';
import { openSaveAsDialog, type SaveAsOptions } from '../ui/components/save-as-dialog';
import { getElectronBridge, isDesktop, isTauri } from '../core/platform';
import { isPdfDisplayedDark, samePdfBase } from './save-policy';
import { normalizePageRotations, type Annotation, type DocumentSession, type NotebookSpec, type PageInfo, type UserBookmarkItem } from '../core/types';
import { pdfRevision, pdfRevisionFromBlob, pdfRevisionParts, originalRevision, verifyOriginal, verifyOriginalBlob, PdfConflict } from './pdf-revision';
import {
  DestinationCaptureError,
  nativeSaveAsDialog,
  nativeRevealPath,
  type NativeWriteResult,
  nativeWriteFileIncremental,
  supportsNativeIncrementalSave,
  nativeWriteFileWithRevision,
  nativeReadFile,
  type NativeDestinationState,
} from './native-fs';
import { createSaveProfile, type TauriSaveProfile } from './tauri-save-profile';
import { tr } from '../ui/i18n';

class NativeRecoveryError extends Error {
  constructor(message: string, readonly recoveryPath: string) {
    super(message);
  }
}

function throwNativeWriteFailure(
  fallbackMessage: string,
  res: NativeWriteResult
): never {
  if (res.error) console.warn('Native write rejected:', res.error);
  if (res.recoveryPath) {
    throw new NativeRecoveryError(
      tr(
        `${fallbackMessage}. Automatic rollback could not restore the original PDF, so it was kept safe at the path below. Copy or open the file before closing this dialog.`,
        `${fallbackMessage}. بازگردانی خودکار فایل اصلی انجام نشد و نسخهٔ اصلی در مسیر زیر حفظ شده است. پیش از بستن این پنجره، مسیر را کپی یا فایل را باز کنید.`
      ),
      res.recoveryPath
    );
  }
  throw new Error(formatWriteError(res.code) ?? fallbackMessage);
}

async function showRecoveryDialog(message: string, recoveryPath: string): Promise<void> {
  hideSaveLoadingOverlay();
  await showFileRecoveryDialog({
    title: tr('Original File Recovery Required', 'نیاز به بازیابی فایل اصلی'),
    message,
    recoveryPath,
    onShowFile: async () => {
      try {
        const ok = await nativeRevealPath(recoveryPath);
        if (!ok) {
          showToast(tr('Could not open the file location.', 'باز کردن پوشهٔ فایل انجام نشد.'), 'error');
        }
      } catch (err) {
        console.warn('Could not reveal recovery file:', err);
        showToast(tr('Could not open the file location.', 'باز کردن پوشهٔ فایل انجام نشد.'), 'error');
      }
    }
  });
}
export async function showNativeRecoveryDialog(message: string, recoveryPath: string): Promise<void> {
  await showRecoveryDialog(message, recoveryPath);
}

export function formatWriteError(code?: string): string | undefined {
  switch (code) {
    case 'SAME_FILE':
      return tr('Choose a different file for the exported copy.', 'برای نسخهٔ خروجی فایل دیگری انتخاب کنید.');
    case 'CONFLICT':
      return tr('The destination changed. Choose another file.', 'فایل مقصد تغییر کرده است. فایل دیگری انتخاب کنید.');
    case 'EDQUOT':
    case 'ENOSPC':
      return tr('Not enough disk space. Free some space and try again.', 'فضای دیسک کافی نیست. مقداری فضا آزاد کنید و دوباره تلاش کنید.');
    case 'EBUSY':
    case 'EROFS':
    case 'EACCES':
    case 'EPERM':
      return tr('The file is busy or not writable. Choose another location.', 'فایل در حال استفاده است یا امکان نوشتن وجود ندارد. مسیر دیگری انتخاب کنید.');
    case 'ENOTSUP':
    case 'EOPNOTSUPP':
      return tr('This volume cannot save the file safely. Choose another drive.', 'ذخیرهٔ امن روی این درایو امکان‌پذیر نیست. درایو دیگری انتخاب کنید.');
  }
}

export function formatDestinationCaptureError(error?: DestinationCaptureError): string {
  return formatWriteError(error?.code) ?? tr(
    'Could not verify the selected destination file (it may be locked, read-only, or unavailable). Please try again.',
    'امکان بررسی فایل مقصد انتخاب‌شده نبود (ممکن است قفل، فقط-خواندنی یا در دسترس نباشد). لطفاً دوباره تلاش کنید.'
  );
}

interface SavedDocumentSnapshot {
  canAppend: boolean;
  diskRevision?: string;
  importedAnnotationIds?: string[];
  annotations: Record<number, Annotation[]>;
  userBookmarks: UserBookmarkItem[];
  formValues: Record<string, string | boolean>;
  pages: PageInfo[];
  pageCount: number;
  pageRotations?: Record<number, number>;
  notebook?: NotebookSpec;
  name: string;
  fileData: Uint8Array;
  incrementalDeltas?: Uint8Array[];
  persistedFileData?: Uint8Array;
  persistedPageRotations?: Record<number, number>;
  persistedBakedRotations?: Record<number, number>;
  persistedImportedAnnotationIds?: string[];
  lastSavedAt: number;
}

interface SaveStateSignature {
  lastModifiedAt: number;
  fileData: Uint8Array | undefined;
  deltasLength: number;
  lastDelta: Uint8Array | undefined;
  pageCount: number;
  name: string;
  contentHashHi: number;
  contentHashLo: number;
}

interface ActiveManualSave {
  doc: DocumentSession;
  settled: Promise<void>;
  initialSignature: SaveStateSignature;
  inFlightSignature: SaveStateSignature | null;
  currentPass: Promise<boolean>;
  queuedPass: {
    promise: Promise<boolean>;
    resolve: (ok: boolean) => void;
    requestedSignature: SaveStateSignature;
  } | null;
  discarded: boolean;
  handleSuperseded: boolean;
}

interface BrowserDestinationState {
  existed: boolean;
  size: number;
  revision?: string;
}

const fileHandles = new Map<string, any>();
const activeSavesByDocId = new Set<string>();
const manualWrites = new Map<string, ActiveManualSave>();
const savedSnapshots = new Map<string, SavedDocumentSnapshot>();
const discardedDocIds = new Set<string>();
const discardPendingDocIds = new Set<string>();
let pendingSessionPersist: Promise<void> = Promise.resolve();

function isLiveDocumentSession(doc: DocumentSession | null | undefined): boolean {
  if (!doc) return false;
  return store.openDocuments.get(doc.id) === doc || store.activeDocument === doc;
}

function hasOtherLiveDocumentSession(doc: DocumentSession): boolean {
  const openDoc = store.openDocuments.get(doc.id);
  if (openDoc && openDoc !== doc) return true;
  if (store.activeDocument?.id === doc.id && store.activeDocument !== doc) return true;
  return false;
}

// Always release per-tab save snapshots and file handles when a tab closes,
// even in headless/isolated store flows without VeditorApp mounted.
store.onTabClosed((tabId, closedDoc) => {
  fileHandles.delete(tabId);
  savedSnapshots.delete(tabId);
  const active = manualWrites.get(tabId);
  if (active && closedDoc && active.doc !== closedDoc) {
    active.handleSuperseded = true;
  }
});

function cloneSnapshotData<T>(val: T): T {
  try {
    return structuredClone(val);
  } catch {
    return JSON.parse(JSON.stringify(val));
  }
}

function cloneNotebookSpecPreservingTemplateBytes(notebook?: NotebookSpec): NotebookSpec | undefined {
  if (!notebook) return undefined;
  if (!notebook.pdfTemplateBytes) return cloneSnapshotData(notebook);
  const { pdfTemplateBytes, ...rest } = notebook;
  return { ...cloneSnapshotData(rest), pdfTemplateBytes };
}

const HEAVY_INCREMENTAL_BYTES = 10 * 1024 * 1024;
const STREAM_WRITE_CHUNK_BYTES = 32 * 1024 * 1024;

function subtractPageRotations(
  live: Record<number, number> | undefined,
  baked: Record<number, number> | undefined
): Record<number, number> | undefined {
  if (!baked) return normalizePageRotations(live);
  const diff: Record<number, number> = {};
  const keys = new Set([
    ...Object.keys(live ?? {}),
    ...Object.keys(baked),
  ]);
  for (const key of keys) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const liveDeg = live?.[idx] ?? 0;
    const bakedDeg = baked[idx] ?? 0;
    const delta = (((liveDeg - bakedDeg) % 360) + 360) % 360;
    if (delta !== 0) diff[idx] = delta;
  }
  return Object.keys(diff).length > 0 ? diff : undefined;
}

const HASH_FLOAT_BUF = new ArrayBuffer(8);
const HASH_FLOAT_VIEW = new DataView(HASH_FLOAT_BUF);

function mixHash(state: [number, number], v: number): void {
  const x = v | 0;
  state[0] = Math.imul(state[0] ^ x, 0x01000193) >>> 0;
  state[1] = Math.imul((state[1] + x + 0x9e3779b9) | 0, 0x85ebca6b) >>> 0;
}

function hashString(str: string, state: [number, number]): void {
  mixHash(state, 0x53);
  mixHash(state, str.length);
  for (let i = 0; i < str.length; i++) {
    mixHash(state, str.charCodeAt(i));
  }
}

function hashValue(val: unknown, state: [number, number], depth = 0): void {
  if (depth > 32) {
    mixHash(state, 0x7f);
    return;
  }
  if (val === null) { mixHash(state, 1); return; }
  if (val === undefined) { mixHash(state, 2); return; }
  const t = typeof val;
  if (t === 'boolean') { mixHash(state, val ? 3 : 4); return; }
  if (t === 'number') {
    mixHash(state, 5);
    const num = val as number;
    if (Number.isNaN(num)) {
      mixHash(state, 0x7fc00000);
    } else {
      HASH_FLOAT_VIEW.setFloat64(0, num === 0 ? 0 : num, true);
      mixHash(state, HASH_FLOAT_VIEW.getUint32(0, true));
      mixHash(state, HASH_FLOAT_VIEW.getUint32(4, true));
    }
    return;
  }
  if (t === 'string') { hashString(val as string, state); return; }
  if (Array.isArray(val)) {
    mixHash(state, 6);
    mixHash(state, val.length);
    for (let i = 0; i < val.length; i++) {
      hashValue(val[i], state, depth + 1);
    }
    mixHash(state, 7);
    return;
  }
  if (ArrayBuffer.isView(val)) {
    const view = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    mixHash(state, 8);
    mixHash(state, view.byteLength);
    for (let i = 0; i < view.byteLength; i++) mixHash(state, view[i]);
    mixHash(state, 9);
    return;
  }
  if (t === 'object') {
    const obj = val as Record<string, unknown>;
    mixHash(state, 10);
    for (const k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      const v = obj[k];
      if (v === undefined) continue;
      hashString(k, state);
      hashValue(v, state, depth + 1);
    }
    mixHash(state, 11);
  }
}

function hashSortedRecord(rec: Record<string | number, unknown> | undefined, state: [number, number]): void {
  mixHash(state, 12);
  if (!rec) return;
  const keys = Object.keys(rec).sort();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = rec[k];
    if (v === undefined) continue;
    hashString(k, state);
    hashValue(v, state, 1);
  }
  mixHash(state, 13);
}

function hashAnnotationsMap(annotations: Record<number, Annotation[]> | undefined, state: [number, number]): void {
  mixHash(state, 14);
  if (!annotations) return;
  const pages = Object.keys(annotations).sort((a, b) => Number(a) - Number(b));
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const list = annotations[Number(p)];
    if (!Array.isArray(list) || list.length === 0) continue;
    hashString(p, state);
    hashValue(list, state, 1);
  }
  mixHash(state, 15);
}

function captureSaveSignature(
  doc: DocumentSession,
  rotations?: Record<number, number>
): SaveStateSignature {
  const normRot = normalizePageRotations(
    rotations ?? (store.openDocuments.get(doc.id) === doc ? store.getPageRotationsForDoc(doc.id) : doc.pageRotations)
  );
  const state: [number, number] = [0x811c9dc5, 0x9e3779b9];
  hashSortedRecord(normRot, state);
  hashAnnotationsMap(doc.annotations, state);
  hashValue(doc.userBookmarks?.length ? doc.userBookmarks : null, state);
  hashSortedRecord(doc.formValues, state);
  const deltas = doc.incrementalDeltas;
  return {
    lastModifiedAt: doc.lastModifiedAt ?? 0,
    fileData: doc.fileData,
    deltasLength: deltas?.length ?? 0,
    lastDelta: deltas?.length ? deltas[deltas.length - 1] : undefined,
    pageCount: doc.pageCount,
    name: doc.name,
    contentHashHi: state[0],
    contentHashLo: state[1],
  };
}

// The content was rechecked when accepting the write. Only the file identity
// and revision chain changed in the synchronous commit that followed.
function completedSignature(doc: DocumentSession, checked: SaveStateSignature): SaveStateSignature {
  return {
    ...checked,
    fileData: doc.fileData,
    name: doc.name,
    deltasLength: doc.incrementalDeltas?.length ?? 0,
    lastDelta: doc.incrementalDeltas?.at(-1),
  };
}

function sameSaveSignature(a: SaveStateSignature, b: SaveStateSignature): boolean {
  return (
    a.lastModifiedAt === b.lastModifiedAt &&
    a.fileData === b.fileData &&
    a.deltasLength === b.deltasLength &&
    a.lastDelta === b.lastDelta &&
    a.pageCount === b.pageCount &&
    a.name === b.name &&
    a.contentHashHi === b.contentHashHi &&
    a.contentHashLo === b.contentHashLo
  );
}

function sameSaveContent(a: SaveStateSignature, b: SaveStateSignature): boolean {
  return (
    a.pageCount === b.pageCount &&
    a.contentHashHi === b.contentHashHi &&
    a.contentHashLo === b.contentHashLo
  );
}

function unionAnnotationIds(existing?: readonly string[], current?: readonly string[]): string[] {
  const merged = new Set<string>();
  if (existing) {
    for (const id of existing) merged.add(id);
  }
  if (current) {
    for (const id of current) merged.add(id);
  }
  return [...merged];
}

interface PersistedSnapshotOverrides {
  fileData?: Uint8Array;
  pageRotations?: Record<number, number>;
  bakedRotations?: Record<number, number>;
  importedAnnotationIds?: string[];
}

function storeSavedSnapshot(
  doc: DocumentSession,
  canAppend: boolean,
  rotations?: Record<number, number>,
  persisted?: PersistedSnapshotOverrides,
  detached?: DocumentSession
): void {
  if (!doc || doc.readOnly || !doc.fileData) return;
  if (!discardPendingDocIds.has(doc.id)) {
    discardedDocIds.delete(doc.id);
  }
  const cleanTimestamp = doc.lastSavedAt ?? doc.createdAt ?? Date.now();
  const normalizedRotations = normalizePageRotations(
    rotations ?? (store.openDocuments.get(doc.id) === doc ? store.getPageRotationsForDoc(doc.id) : doc.pageRotations)
  );
  savedSnapshots.set(doc.id, {
    canAppend,
    diskRevision: doc.diskRevision,
    importedAnnotationIds: doc.importedAnnotationIds?.slice(),
    annotations: detached?.annotations ?? cloneSnapshotData(doc.annotations || {}),
    userBookmarks: detached?.userBookmarks ?? cloneSnapshotData(doc.userBookmarks || []),
    formValues: detached?.formValues ?? cloneSnapshotData(doc.formValues || {}),
    pages: cloneSnapshotData(doc.pages || []),
    pageCount: doc.pageCount,
    pageRotations: normalizedRotations,
    notebook: cloneNotebookSpecPreservingTemplateBytes(doc.notebook),
    name: doc.name,
    fileData: doc.fileData,
    incrementalDeltas: doc.incrementalDeltas?.slice(),
    persistedFileData: persisted?.fileData,
    persistedPageRotations: persisted ? normalizePageRotations(persisted.pageRotations) : normalizedRotations,
    persistedBakedRotations: normalizePageRotations(persisted?.bakedRotations),
    persistedImportedAnnotationIds: persisted?.importedAnnotationIds?.slice(),
    lastSavedAt: cleanTimestamp
  });
}

/**
 * Records a clean baseline snapshot of the document at open or after a successful Save,
 * so discarding unsaved changes rolls back IndexedDB and in-memory state cleanly.
 */
export function captureSavedSnapshot(
  doc: DocumentSession,
  // A reopened dirty draft may already contain unsaved page operations.
  canAppend = doc.lastModifiedAt <= (doc.lastSavedAt ?? doc.createdAt)
): void {
  const active = doc ? manualWrites.get(doc.id) : undefined;
  if (active && active.doc !== doc) {
    active.handleSuperseded = true;
  }
  storeSavedSnapshot(doc, canAppend);
}

function canAppendToSavedPdf(snapshot: DocumentSession): boolean {
  const saved = savedSnapshots.get(snapshot.id);
  return Boolean(saved?.canAppend && saved.diskRevision === snapshot.diskRevision &&
    samePdfBase(saved, snapshot));
}

// A structural draft contains the desired output, not the original bytes
// against which to check for external edits. Large browser saves intentionally
// keep byte parts instead of a diskRevision.
function originalForVerification(snapshot: DocumentSession): DocumentSession {
  const saved = savedSnapshots.get(snapshot.id);
  if (snapshot.diskRevision || !saved || saved.diskRevision ||
      saved.lastSavedAt !== (snapshot.lastSavedAt ?? snapshot.createdAt)) return snapshot;
  return { ...snapshot, fileData: saved.fileData, incrementalDeltas: saved.incrementalDeltas };
}

export function forgetSavedSnapshot(docId: string): void {
  savedSnapshots.delete(docId);
}

export function hasSavedSnapshot(docId: string): boolean {
  return savedSnapshots.has(docId);
}

export function wasDocumentDiscarded(docId: string): boolean {
  return discardedDocIds.has(docId);
}

export function clearDiscardedFlag(docId: string): void {
  discardedDocIds.delete(docId);
}

/**
 * Discards all unsaved edits for `docId`: cancels pending autosave timers,
 * reverts in-memory state + IndexedDB back to the last explicitly saved snapshot,
 * and marks the doc discarded so tab-close handlers never re-flush dirty state.
 */
export async function discardDocumentChanges(docId: string): Promise<boolean> {
  discardedDocIds.add(docId);
  discardPendingDocIds.add(docId);
  try {
    // Cancel any queued follow-up save before waiting for the current write pass
    // so discarded edits are never flushed to disk.
    const activeSave = manualWrites.get(docId);
    if (activeSave) {
      activeSave.discarded = true;
    }
    if (activeSave?.queuedPass) {
      const queued = activeSave.queuedPass;
      activeSave.queuedPass = null;
      queued.resolve(false);
    }
    if (activeSave) {
      await activeSave.settled;
    }
    // Wait for any in-flight save of this doc to finish so we don't
    // mutate annotations mid-export or leave a stale write overriding the revert.
    while (activeSavesByDocId.has(docId)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    pendingBackgroundPersists.delete(docId);
    await pendingSessionPersist.catch(() => {});

    const snapshot = savedSnapshots.get(docId);
    const doc =
      store.openDocuments.get(docId) ??
      (store.activeDocument?.id === docId ? store.activeDocument : undefined);

    if (!snapshot || !doc) {
      return false;
    }

    const revertedAnnotations = cloneSnapshotData(snapshot.annotations);
    const revertedBookmarks = cloneSnapshotData(snapshot.userBookmarks);
    const revertedFormValues = cloneSnapshotData(snapshot.formValues);
    const revertedPages = cloneSnapshotData(snapshot.pages);
    const revertedNotebook = cloneNotebookSpecPreservingTemplateBytes(snapshot.notebook);
    const revertedRotations = normalizePageRotations(snapshot.pageRotations);

    doc.annotations = revertedAnnotations;
    doc.userBookmarks = revertedBookmarks;
    doc.formValues = revertedFormValues;
    doc.pages = revertedPages;
    doc.pageCount = snapshot.pageCount;
    doc.notebook = revertedNotebook;
    doc.name = snapshot.name;
    doc.fileData = snapshot.fileData;
    doc.incrementalDeltas = snapshot.incrementalDeltas?.slice();
    doc.diskRevision = snapshot.diskRevision;
    doc.importedAnnotationIds = snapshot.importedAnnotationIds?.slice();
    doc.lastSavedAt = snapshot.lastSavedAt;
    doc.lastModifiedAt = snapshot.lastSavedAt;
    doc.activePageIndex = Math.min(Math.max(0, doc.activePageIndex || 0), Math.max(0, snapshot.pageCount - 1));
    store.setPageRotationsForDoc(docId, revertedRotations ?? {});
    if (revertedRotations) doc.pageRotations = { ...revertedRotations };
    else delete doc.pageRotations;

    try {
      pendingBackgroundPersists.delete(docId);
      const revertedForIdb: DocumentSession = {
        ...doc,
        fileData: snapshot.persistedFileData ?? doc.fileData,
        incrementalDeltas: snapshot.persistedFileData ? undefined : doc.incrementalDeltas?.slice(),
        importedAnnotationIds: snapshot.persistedImportedAnnotationIds ?? doc.importedAnnotationIds,
        pageRotations: snapshot.persistedPageRotations,
      };
      if (!revertedForIdb.pageRotations) delete revertedForIdb.pageRotations;
      await saveDocumentSession(revertedForIdb, {
        includeBytes: true,
        bakedPageRotations: snapshot.persistedBakedRotations ?? null,
        rethrowOnError: true,
      });
      savedSnapshots.delete(docId);
      await autoRecover.deleteSnapshot(docId);
      return true;
    } catch (err) {
      console.warn('Could not revert IndexedDB session cleanly during discard:', err);
      return false;
    }
  } finally {
    discardPendingDocIds.delete(docId);
  }
}

function showSaveLoadingOverlay(
  filename: string,
  statusText: string,
  progressPct: number,
  stepLabel: string
): void {
  if (typeof document === 'undefined') return;
  const overlay = document.getElementById('pdf-loading-overlay');
  const titleEl = document.getElementById('pdf-loading-filename');
  const statusEl = document.getElementById('pdf-loading-status');
  const barEl = document.getElementById('pdf-loading-progress-bar');
  const pctEl = document.getElementById('pdf-loading-pct');
  const stepEl = document.getElementById('pdf-loading-step-badge');
  const clamped = Math.max(5, Math.min(100, Math.round(progressPct)));
  if (titleEl && titleEl.textContent !== filename) titleEl.textContent = filename;
  if (statusEl && statusEl.textContent !== statusText) {
    statusEl.textContent = statusText;
    if (!statusEl.classList.contains('is-swapping')) {
      statusEl.classList.add('is-swapping');
      statusEl.addEventListener('animationend', () => statusEl.classList.remove('is-swapping'), { once: true });
    }
  }
  if (barEl) barEl.style.width = `${clamped}%`;
  if (pctEl && pctEl.textContent !== `${clamped}%`) pctEl.textContent = `${clamped}%`;
  if (stepEl && stepEl.textContent !== stepLabel) stepEl.textContent = stepLabel;
  if (overlay) {
    overlay.classList.remove('is-hidden');
  }
}

function hideSaveLoadingOverlay(): void {
  if (typeof document === 'undefined') return;
  const overlay = document.getElementById('pdf-loading-overlay');
  if (overlay) {
    overlay.classList.add('is-hidden');
  }
}

function yieldForPaint(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      // Hidden workspaces suspend animation frames. A save must still finish.
      const timeout = setTimeout(resolve, 100);
      requestAnimationFrame(() => {
        clearTimeout(timeout);
        setTimeout(resolve, 0);
      });
    });
  }
  return Promise.resolve();
}

/**
 * Waits for any in-flight background IndexedDB session persistence to finish
 * (called before desktop app close so nothing is ever lost).
 */
export function flushPendingSessionSave(): Promise<void> {
  return pendingSessionPersist;
}

/**
 * Waits for any active manual save queue(s) to finish before closing the app.
 */
export async function waitForActiveSaves(docId?: string): Promise<void> {
  if (docId) {
    while (true) {
      const active = manualWrites.get(docId);
      if (!active) return;
      await active.settled;
    }
  }
  while (manualWrites.size > 0) {
    await Promise.all([...manualWrites.values()].map((entry) => entry.settled));
  }
}

interface PendingBackgroundPersistEntry {
  snapshot: DocumentSession;
  includeBytes: boolean;
  bakedPageRotations?: Record<number, number> | null;
}

interface BackgroundPersistOverrides {
  fileData?: Uint8Array;
  incrementalDeltas?: Uint8Array[];
  importedAnnotationIds?: string[];
  pageRotations?: Record<number, number>;
  bakedPageRotations?: Record<number, number> | null;
  includeBytes?: boolean;
}

const pendingBackgroundPersists = new Map<string, PendingBackgroundPersistEntry>();

function persistSessionInBackground(doc: DocumentSession, overrides?: BackgroundPersistOverrides, detached?: DocumentSession): void {
  if (!doc || discardPendingDocIds.has(doc.id)) return;
  const docId = doc.id;
  // If this tab was closed and a new session with the same docId was reopened,
  // do not overwrite the reopened session's IndexedDB record with stale data.
  if (hasOtherLiveDocumentSession(doc)) return;
  const targetFileData = overrides?.fileData ?? doc.fileData;
  const isHugeNative = Boolean(doc?.nativeFilePath && (targetFileData?.byteLength ?? 0) > 40 * 1024 * 1024);
  const includeBytes = overrides?.includeBytes ?? !isHugeNative;
  const liveRotations = isLiveDocumentSession(doc)
    ? store.getPageRotationsForDoc(docId)
    : doc.pageRotations;
  const resolvedRotations = overrides && 'pageRotations' in overrides
    ? normalizePageRotations(overrides.pageRotations)
    : normalizePageRotations(liveRotations);
  const snapshot = snapshotForExport(doc, resolvedRotations, detached);
  if (overrides?.fileData !== undefined) {
    snapshot.fileData = overrides.fileData;
  }
  if (overrides && 'incrementalDeltas' in overrides) {
    snapshot.incrementalDeltas = overrides.incrementalDeltas?.slice();
  }
  if (overrides?.importedAnnotationIds !== undefined) {
    snapshot.importedAnnotationIds = overrides.importedAnnotationIds.slice();
  }
  const bakedPageRotations = overrides?.bakedPageRotations === null
    ? null
    : normalizePageRotations(overrides?.bakedPageRotations);
  const existing = pendingBackgroundPersists.get(docId);
  if (existing) {
    existing.snapshot = snapshot;
    existing.includeBytes = existing.includeBytes || includeBytes;
    existing.bakedPageRotations = bakedPageRotations;
    return;
  }
  pendingBackgroundPersists.set(docId, { snapshot, includeBytes, bakedPageRotations });
  pendingSessionPersist = pendingSessionPersist
    .catch(() => {})
    .then(async () => {
      const entry = pendingBackgroundPersists.get(docId);
      if (!entry) return;
      pendingBackgroundPersists.delete(docId);
      if (discardPendingDocIds.has(docId) || discardedDocIds.has(docId)) return;
      await saveDocumentSession(entry.snapshot, {
        includeBytes: entry.includeBytes,
        bakedPageRotations: entry.bakedPageRotations,
        rethrowOnError: true,
      });
    })
    .catch((err) => {
      console.warn('Background session persist failed:', err);
      showToast(
        tr('Could not save session locally (storage full or unavailable)', 'ذخیره محلی نشست با خطا مواجه شد'),
        'error'
      );
    });
}

export function rememberFileHandle(docId: string, handle: any): void {
  if (handle) {
    const active = manualWrites.get(docId);
    if (active && !isLiveDocumentSession(active.doc)) {
      active.handleSuperseded = true;
    }
    fileHandles.set(docId, handle);
    void savePersistedFileHandle(docId, handle);
  }
}

export function forgetFileHandle(docId: string): void {
  const active = manualWrites.get(docId);
  if (active && !isLiveDocumentSession(active.doc)) {
    active.handleSuperseded = true;
  }
  fileHandles.delete(docId);
}

function persistCompletedBrowserHandle(
  doc: DocumentSession,
  handle: any,
  isHandleSuperseded?: () => boolean
): void {
  if (isLiveDocumentSession(doc)) {
    rememberFileHandle(doc.id, handle);
    return;
  }
  if (hasOtherLiveDocumentSession(doc) || isHandleSuperseded?.()) {
    return;
  }
  void savePersistedFileHandle(doc.id, handle);
}

export function hasFileHandle(docId: string): boolean {
  return fileHandles.has(docId);
}

/** Dirty when edits happened after the last successful Save/load. */
export function isDocumentDirty(docId: string): boolean {
  const doc = store.openDocuments.get(docId) ?? (store.activeDocument?.id === docId ? store.activeDocument : null);
  if (!doc || doc.readOnly) return false;
  return (doc.lastModifiedAt ?? 0) > (doc.lastSavedAt ?? doc.createdAt ?? 0);
}

function hasUserPageRotations(rotations: Record<number, number> = store.pageRotations): boolean {
  for (const rot of Object.values(rotations)) {
    if (((rot || 0) % 360 + 360) % 360 !== 0) {
      return true;
    }
  }
  return false;
}

async function buildSavedBytes(opts?: Partial<PDFExportOptions>): Promise<Uint8Array> {
  return pdfExporter.exportPDF({
    flatten: opts?.flatten ?? false,
    dpi: opts?.dpi ?? 150,
    pageRange: opts?.pageRange,
    pageIndices: opts?.pageIndices,
    darkMode: opts?.darkMode === true,
    readingTint: opts?.readingTint,
    embedCompositeAnnotations: opts?.embedCompositeAnnotations ?? true,
    bakePageRotations: opts?.bakePageRotations ?? true,
    password: opts?.password,
    document: opts?.document,
    pageRotations: opts?.pageRotations,
    onProgress: opts?.onProgress,
    onRotatedCopy: opts?.onRotatedCopy,
  });
}

function mergeDeltaBytes(base: Uint8Array, deltas: readonly Uint8Array[] | undefined, newDelta: Uint8Array): Uint8Array {
  let total = base.byteLength + newDelta.byteLength;
  if (deltas) {
    for (let i = 0; i < deltas.length; i++) total += deltas[i].byteLength;
  }
  const merged = new Uint8Array(total);
  merged.set(base, 0);
  let off = base.byteLength;
  if (deltas) {
    for (let i = 0; i < deltas.length; i++) {
      merged.set(deltas[i], off);
      off += deltas[i].byteLength;
    }
  }
  merged.set(newDelta, off);
  return merged;
}

async function tryBuildIncrementalDelta(
  snapshot: DocumentSession,
  rotations: Record<number, number>,
  opts: {
    previousAnnotations?: Record<number, Annotation[]>;
    bakePageRotations: boolean;
    dpi: 72 | 150 | 300 | 600;
  }
): Promise<{ deltaBytes: Uint8Array; baseSize: number } | null> {
  try {
    if (!snapshot.fileData || snapshot.fileData.byteLength < 32) return null;
    const fallbackIds = new Set<string>();
    buildNormalizedNativeAnnotationsMap(snapshot.annotations, fallbackIds);
    const pageIndices = Object.keys(snapshot.annotations)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n < snapshot.pageCount);
    const compByPage = collectCompositeAnnotationsByPage(snapshot.annotations, pageIndices, fallbackIds);
    const pagesNeedingStampRender: number[] = [];
    for (const pIdx of pageIndices) {
      const items = (compByPage[pIdx] || []).filter(
        (a) => a.type !== 'latex' && !(a.type === 'link' && a.style === 'invisible')
      );
      if (items.length > 0) {
        if (!opts.previousAnnotations) {
          pagesNeedingStampRender.push(pIdx);
        } else if (JSON.stringify(snapshot.annotations[pIdx] ?? []) !== JSON.stringify(opts.previousAnnotations[pIdx] ?? [])) {
          pagesNeedingStampRender.push(pIdx);
        }
      }
    }
    let preRenderedComposites: Map<number, PreRenderedCompositeStamp> | undefined;
    if (pagesNeedingStampRender.length > 0) {
      preRenderedComposites = await pdfExporter.preRenderCompositeStampsForPages(
        snapshot,
        snapshot.annotations,
        pagesNeedingStampRender,
        rotations,
        opts.bakePageRotations,
        opts.dpi
      );
    }
    const result = await buildIncrementalPdfUpdate({
      document: snapshot,
      previousAnnotations: opts.previousAnnotations,
      pageRotations: rotations,
      bakePageRotations: opts.bakePageRotations,
      dpi: opts.dpi,
      embedCompositeAnnotations: true,
      preRenderedComposites,
      loadUnicodeFont,
    });
    if (!result) return null;
    const baseSize = (snapshot.incrementalDeltas ?? []).reduce(
      (size, part) => size + part.byteLength, snapshot.fileData.byteLength
    );
    if (!Number.isSafeInteger(result.newTotalBytes) ||
        baseSize + result.deltaBytes.byteLength !== result.newTotalBytes) return null;
    const electron = getElectronBridge();
    if (electron && typeof electron.writeFileIncrementalBegin !== 'function' &&
        result.deltaBytes.byteLength > 16 * 1024 * 1024) {
      return null;
    }
    return { deltaBytes: result.deltaBytes, baseSize };
  } catch (err) {
    console.warn('Incremental PDF update skipped; falling back to full save:', err);
    return null;
  }
}

async function refreshEngineFromSavedBytes(docId: string, bytes: Uint8Array): Promise<void> {
  // Atomic hot-swap so cached proxies/bitmaps match the saved file without blanking the viewport.
  const meta = await pdfEngine.loadFromBytes(bytes.slice(0), docId, true);
  const doc = store.openDocuments.get(docId) ?? store.activeDocument;
  if (doc && doc.id === docId) {
    doc.pageCount = meta.pageCount;
    doc.pages = meta.pages;
    doc.bookmarks = meta.bookmarks;
  }
  // Ensure rendered page caches are invalidated so pages re-rasterize cleanly
  (window as any)?.app?.invalidateAfterEngineReload?.(docId, meta.pageCount);
}

function reportRestoreFailure(): void {
  showToast(tr(
    'Could not restore the page data for Undo or Redo. The PDF was not saved.',
    'بازیابی صفحات برای واگرد یا انجام دوباره ممکن نشد. فایل ذخیره نشد.'
  ), 'error');
}

// Reuse only content already detached from the live editor. Metadata (including
// the PDF base, revision and file handle) must always come from the current doc.
function snapshotForExport(doc: DocumentSession, rotations?: Record<number, number>, detached?: DocumentSession): DocumentSession {
  const normalizedRotations = normalizePageRotations(rotations);
  const snapshot: DocumentSession = {
    ...doc,
    incrementalDeltas: doc.incrementalDeltas?.slice(),
    annotations: detached?.annotations ?? cloneSnapshotData(doc.annotations),
    formValues: detached?.formValues ?? cloneSnapshotData(doc.formValues ?? {}),
    userBookmarks: detached?.userBookmarks ?? cloneSnapshotData(doc.userBookmarks ?? []),
  };
  if (normalizedRotations) snapshot.pageRotations = normalizedRotations;
  else delete snapshot.pageRotations;
  return snapshot;
}

function savedAnnotationIds(snapshot: DocumentSession): string[] {
  return Object.values(snapshot.annotations).flatMap(list => list.map(ann => ann.id));
}

function acceptSavedBytes(
  doc: DocumentSession,
  snapshot: DocumentSession,
  bytes: Uint8Array,
  revision?: string,
  {
    deltas,
    canAppend = true,
    snapshotSig,
    rotations,
    importedAnnotationIds: overrideImportedIds,
    persisted,
  }: {
    deltas?: Uint8Array[];
    canAppend?: boolean;
    snapshotSig?: SaveStateSignature;
    rotations?: Record<number, number>;
    importedAnnotationIds?: string[];
    persisted?: PersistedSnapshotOverrides;
  } = {}
): boolean {
  // A page edit, annotation edit, rotation, or undo may have changed the live
  // document while the writer was running. Advance the disk baseline without
  // dropping newer edits or losing dirty state (even within the same ms).
  const unchangedBase = samePdfBase(doc, snapshot);
  const liveSig = snapshotSig ? captureSaveSignature(doc) : undefined;
  const unchangedContent =
    unchangedBase &&
    (!snapshotSig || !liveSig || (sameSaveContent(liveSig, snapshotSig) && doc.lastModifiedAt === snapshot.lastModifiedAt));
  const importedAnnotationIds = overrideImportedIds ?? savedAnnotationIds(snapshot);
  doc.diskRevision = revision;
  doc.lastSavedAt = snapshot.lastModifiedAt;
  if (unchangedBase) {
    doc.fileData = bytes;
    doc.incrementalDeltas = deltas;
    doc.importedAnnotationIds = importedAnnotationIds;
  }
  if (!unchangedContent) {
    doc.lastModifiedAt = Math.max(doc.lastModifiedAt, doc.lastSavedAt + 1);
  }
  // Only retain an in-memory snapshot or clear AutoRecover when `doc` is still
  // the live open session; a tab closed (or reopened with the same id) during
  // an in-flight save must not leak bytes into `savedSnapshots` or clobber the
  // reopened session.
  if (isLiveDocumentSession(doc)) {
    storeSavedSnapshot(
      {
        ...snapshot,
        diskRevision: revision,
        name: doc.name,
        fileData: bytes,
        incrementalDeltas: deltas,
        importedAnnotationIds,
        lastSavedAt: doc.lastSavedAt,
      },
      canAppend,
      rotations,
      persisted,
      snapshot
    );
    if (doc.lastModifiedAt <= doc.lastSavedAt) void autoRecover.deleteSnapshot(doc.id);
  }
  return unchangedContent;
}

function acceptIncrementalSave(
  doc: DocumentSession,
  snapshot: DocumentSession,
  deltaBytes: Uint8Array,
  revision?: string,
  snapshotSig?: SaveStateSignature
): boolean {
  const base = snapshot.fileData!;
  if (base.byteLength > HEAVY_INCREMENTAL_BYTES) {
    const parts = deltaBytes.byteLength
      ? [...(snapshot.incrementalDeltas ?? []), deltaBytes]
      : snapshot.incrementalDeltas;
    return acceptSavedBytes(doc, snapshot, base, revision, { deltas: parts, snapshotSig });
  } else {
    const bytes = deltaBytes.byteLength || snapshot.incrementalDeltas?.length
      ? mergeDeltaBytes(base, snapshot.incrementalDeltas, deltaBytes)
      : base;
    return acceptSavedBytes(doc, snapshot, bytes, revision, { snapshotSig });
  }
}

async function captureBrowserDestinationState(
  handle: FileSystemFileHandle
): Promise<BrowserDestinationState> {
  if (typeof handle?.getFile !== 'function') {
    throw new DestinationCaptureError('Selected destination handle cannot be verified');
  }
  try {
    const file = await handle.getFile();
    if (!file) {
      throw new DestinationCaptureError('Selected destination file could not be read');
    }
    const size = typeof file.size === 'number' ? file.size : 0;
    if (size === 0) {
      return { existed: false, size: 0 };
    }
    const revision = await pdfRevisionFromBlob(file);
    return { existed: true, size, revision };
  } catch (err: any) {
    if (err instanceof DestinationCaptureError) throw err;
    if (err?.name === 'NotFoundError') {
      return { existed: false, size: 0 };
    }
    throw new DestinationCaptureError(err instanceof Error ? err.message : String(err));
  }
}

async function verifyBrowserDestinationState(
  handle: FileSystemFileHandle,
  expected: BrowserDestinationState
): Promise<void> {
  let current: Blob | null = null;
  try {
    current = await handle.getFile();
  } catch (err: any) {
    if (err?.name === 'NotFoundError') {
      if (!expected.existed) return;
      throw new PdfConflict();
    }
    throw new PdfConflict();
  }
  const size = current?.size ?? 0;
  if (!expected.existed) {
    if (size !== 0) throw new PdfConflict();
    return;
  }
  if (!current || size !== expected.size || !expected.revision) {
    throw new PdfConflict();
  }
  const actualRevision = await pdfRevisionFromBlob(current);
  if (actualRevision !== expected.revision) {
    throw new PdfConflict();
  }
}

function reportConflict(): void {
  showToast(tr(
    'The PDF changed or is unavailable. Use Save As with another name to keep your edits.',
    'فایل تغییر کرده یا در دسترس نیست. برای حفظ تغییرات، «ذخیره با نام دیگر» را انتخاب کنید.'
  ), 'error');
}

function nativeVerifiesRevision(): boolean {
  const electron = getElectronBridge();
  return electron ? Boolean(electron.verifiesPdfRevision) : isTauri();
}

async function writeOriginal(
  path: string,
  snapshot: DocumentSession,
  bytes: Uint8Array,
  onProgress?: (fraction: number) => void,
  profile?: TauriSaveProfile
): Promise<NativeWriteResult> {
  const revision = await originalRevision(snapshot);
  // Electron and Tauri verify the original during atomic backup. Avoid
  // reading it across IPC again unless a failed write needs diagnosis.
  const checkedWrite = Boolean(revision && nativeVerifiesRevision());
  if (!checkedWrite) await verifyOriginal(snapshot, await nativeReadFile(path));
  const res = await nativeWriteFileWithRevision(path, bytes, revision, onProgress, undefined, profile);
  if (!res.ok) {
    if (res.recoveryPath) return res;
    if (res.conflict) throw new PdfConflict();
    if (checkedWrite && !res.code) await verifyOriginal(snapshot, await nativeReadFile(path));
  }
  return res;
}

async function writeHandle(
  handle: FileSystemFileHandle,
  data: Uint8Array | Blob | readonly Uint8Array[],
  original?: DocumentSession,
  destination?: BrowserDestinationState
): Promise<void> {
  const expectedPromise = original?.diskRevision ? Promise.resolve(original.diskRevision) : undefined;
  const writable = await handle.createWritable();
  try {
    if (Array.isArray(data)) {
      for (const part of data) {
        for (let off = 0; off < part.byteLength; off += STREAM_WRITE_CHUNK_BYTES) {
          const slice = part.subarray(off, Math.min(part.byteLength, off + STREAM_WRITE_CHUNK_BYTES));
          await writable.write(slice as Uint8Array<ArrayBuffer>);
        }
      }
    } else {
      await writable.write(data as any);
    }
    // The browser stages data until close(). Recheck just before committing.
    if (original) {
      const current = await handle.getFile();
      await verifyOriginalBlob(original, current, expectedPromise);
    } else if (destination) {
      await verifyBrowserDestinationState(handle, destination);
    }
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

/**
 * Save: writes writings directly into the same PDF that was opened.
 * Retains and writes through the disk file handle without creating copies.
 */
export async function saveActiveDocument(): Promise<boolean> {
  const doc = store.activeDocument;
  if (!doc?.fileData) {
    showToast(tr('No PDF document loaded to save', 'هیچ سند PDF برای ذخیره باز نیست'), 'error');
    return false;
  }
  return saveLiveDocument(doc);
}

async function saveLiveDocument(doc: DocumentSession): Promise<boolean> {
  const docId = doc.id;
  if (!doc.fileData || !isLiveDocumentSession(doc) || discardPendingDocIds.has(docId)) {
    return false;
  }

  while (true) {
    const active = manualWrites.get(docId);
    if (!active) break;

    if (active.doc !== doc) {
      // A previous session with the same docId was closed while its write was
      // still finishing. Serialize behind it while keeping the originally
      // requested live session (never re-resolving store.activeDocument).
      active.handleSuperseded = true;
      await active.settled;
      if (
        active.discarded ||
        discardPendingDocIds.has(docId) ||
        discardedDocIds.has(docId) ||
        !isLiveDocumentSession(doc) ||
        !doc.fileData
      ) {
        return false;
      }
      continue;
    }

    const nowSig = captureSaveSignature(doc);
    const baseline = active.inFlightSignature ?? active.initialSignature;
    if (!active.queuedPass && sameSaveSignature(nowSig, baseline)) {
      return active.currentPass;
    }
    if (!active.queuedPass) {
      let resolveQueued!: (ok: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        resolveQueued = resolve;
      });
      active.queuedPass = { promise, resolve: resolveQueued, requestedSignature: nowSig };
    } else {
      active.queuedPass.requestedSignature = nowSig;
    }
    return active.queuedPass.promise;
  }

  const nowSig = captureSaveSignature(doc);

  let resolveFirst!: (ok: boolean) => void;
  const firstPassPromise = new Promise<boolean>((resolve) => {
    resolveFirst = resolve;
  });
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const entry: ActiveManualSave = {
    doc,
    settled,
    initialSignature: nowSig,
    inFlightSignature: null,
    currentPass: firstPassPromise,
    queuedPass: null,
    discarded: false,
    handleSuperseded: false,
  };
  manualWrites.set(docId, entry);
  activeSavesByDocId.add(docId);

  void (async () => {
    let resolveCurrent: ((ok: boolean) => void) | null = resolveFirst;
    try {
      while (true) {
        let completedSig: SaveStateSignature | null = null;
        const ok = await saveRequestedDocument(
          doc,
          (snapSig) => { entry.inFlightSignature = snapSig; },
          (postSaveSig) => { completedSig = postSaveSig; },
          () => entry.handleSuperseded
        );
        resolveCurrent?.(ok);
        resolveCurrent = null;

        const queued = entry.queuedPass;
        if (!queued) break;
        entry.queuedPass = null;

        const isDocGone =
          entry.discarded ||
          discardPendingDocIds.has(docId) ||
          discardedDocIds.has(docId) ||
          !isLiveDocumentSession(doc);
        if (!ok || isDocGone) {
          queued.resolve(false);
          break;
        }

        const liveAfterPass = captureSaveSignature(doc);
        const stillHasChanges =
          isDocumentDirty(docId) ||
          (completedSig !== null && !sameSaveSignature(liveAfterPass, completedSig));
        if (!stillHasChanges) {
          queued.resolve(true);
          break;
        }

        entry.currentPass = queued.promise;
        entry.initialSignature = liveAfterPass;
        entry.inFlightSignature = null;
        resolveCurrent = queued.resolve;
      }
    } catch {
      resolveCurrent?.(false);
      resolveCurrent = null;
      entry.queuedPass?.resolve(false);
      entry.queuedPass = null;
    } finally {
      if (manualWrites.get(docId) === entry) {
        manualWrites.delete(docId);
      }
      activeSavesByDocId.delete(docId);
      resolveSettled();
    }
  })();

  return firstPassPromise;
}

async function saveRequestedDocument(
  doc: DocumentSession,
  onSnapshotCaptured?: (sig: SaveStateSignature) => void,
  onCompleted?: (sig: SaveStateSignature) => void,
  isHandleSuperseded?: () => boolean
): Promise<boolean> {
  showToast(tr('Saving…', 'در حال ذخیره…'), 'progress');
  if (doc.nativeFilePath) {
    showSaveLoadingOverlay(doc.name, tr('Preparing document…', 'در حال آماده‌سازی سند…'), 8, '1 / 2');
  }
  const profile = createSaveProfile('save');
  try {
    // 1. Resolve target destination first so cancelling the dialog leaves state untouched
    let desktopPath = doc.nativeFilePath;
    let desktopDestinationState: NativeDestinationState | undefined;
    let browserHandle = fileHandles.get(doc.id);
    let browserDestinationState: BrowserDestinationState | undefined;
    if (!desktopPath && !browserHandle) {
      const persisted = await getPersistedFileHandle(doc.id);
      if (persisted) {
        if (isLiveDocumentSession(doc)) {
          fileHandles.set(doc.id, persisted);
        }
        browserHandle = persisted;
      }
    }
    const storedSession = !desktopPath && !browserHandle
      ? await getDocumentSessionMetadata(doc.id).catch(() => undefined)
      : undefined;
    if (!desktopPath && storedSession?.nativeFilePath) {
      desktopPath = storedSession.nativeFilePath;
      doc.nativeFilePath = desktopPath;
    }
    const existingDestination = Boolean(desktopPath || browserHandle);
    const isLibraryManagedOnly =
      !desktopPath && !browserHandle && Boolean(doc.notebook || doc.fromLibrary || storedSession);

    if (isDesktop()) {
      if (!desktopPath && !isLibraryManagedOnly) {
        const filename = doc.name.endsWith('.pdf') ? doc.name : `${doc.name}.pdf`;
        const picked = await nativeSaveAsDialog(filename, undefined, profile);
        if (!picked) {
          showToast(tr('Save cancelled', 'ذخیره‌سازی لغو شد'), 'info');
          return false;
        }
        desktopPath = picked.path;
        desktopDestinationState = picked.destinationState;
      }
    } else if (!browserHandle && !isLibraryManagedOnly && typeof window !== 'undefined' && 'showSaveFilePicker' in window) {
      try {
        const filename = doc.name.endsWith('.pdf') ? doc.name : `${doc.name}.pdf`;
        browserHandle = await (window as any).showSaveFilePicker({
          suggestedName: filename,
          types: [{
            description: 'PDF Document',
            accept: { 'application/pdf': ['.pdf'] }
          }]
        });
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          showToast(tr('Save cancelled', 'ذخیره‌سازی لغو شد'), 'info');
          return false;
        }
      }
      if (browserHandle) {
        browserDestinationState = await captureBrowserDestinationState(browserHandle);
      }
    }

    if (profile && desktopPath) {
      profile.existing = desktopDestinationState?.existed ?? existingDestination;
      profile.phase('prepare');
    }
    const restore = PageOpsCommand.pendingRestore(doc);
    if (restore && !await restore) {
      reportRestoreFailure();
      return false;
    }
    const normalizedRotations = normalizePageRotations(
      isLiveDocumentSession(doc) ? store.getPageRotationsForDoc(doc.id) : doc.pageRotations
    );
    const rotations = normalizedRotations ? { ...normalizedRotations } : {};
    const snapshot = snapshotForExport(doc, normalizedRotations);
    const snapshotSig = captureSaveSignature(doc, rotations);
    onSnapshotCaptured?.(snapshotSig);
    const original = existingDestination ? originalForVerification(snapshot) : undefined;
    const hasRotations = hasUserPageRotations(rotations);
    const canTryIncremental =
      !isLibraryManagedOnly &&
      !hasRotations && canAppendToSavedPdf(snapshot) &&
      (isDesktop()
        ? Boolean(existingDestination && desktopPath && snapshot.nativeFilePath === desktopPath && supportsNativeIncrementalSave())
        : Boolean(browserHandle));

    if (canTryIncremental) {
      if (doc.nativeFilePath) await yieldForPaint();
      profile?.phase('delta');
      const incremental = await tryBuildIncrementalDelta(snapshot, rotations, {
        previousAnnotations: savedSnapshots.get(doc.id)?.annotations,
        bakePageRotations: false,
        dpi: 150,
      });

      if (incremental) {
        if (isDesktop() && desktopPath && snapshot.nativeFilePath) {
          const revision = await originalRevision(snapshot);
          if (!revision) throw new PdfConflict();
          if (!nativeVerifiesRevision()) {
            await verifyOriginal(snapshot, await nativeReadFile(desktopPath));
          }
          showSaveLoadingOverlay(doc.name, tr('Writing changes to disk…', 'در حال ثبت سریع تغییرات روی دیسک…'), 78, '2 / 2');
          const incRes = await nativeWriteFileIncremental({
            sourcePath: desktopPath,
            sourceRevision: revision,
            baseSize: incremental.baseSize,
            deltaBytes: incremental.deltaBytes
          }, profile);
          if (!incRes.ok) {
            if (incRes.conflict && !incRes.recoveryPath) throw new PdfConflict();
            throwNativeWriteFailure(tr('Could not write to the original file', 'نوشتن در فایل اصلی انجام نشد'), incRes);
          }
          const finalRevision = incRes.revision ?? await pdfRevisionParts([
            snapshot.fileData!,
            ...(snapshot.incrementalDeltas ?? []),
            incremental.deltaBytes,
          ]);
          doc.nativeFilePath = desktopPath;
          doc.name = desktopPath.split(/[\\/]/).pop() || doc.name;
          const unchanged = acceptIncrementalSave(doc, snapshot, incremental.deltaBytes, finalRevision, snapshotSig);
          onCompleted?.(unchanged ? completedSignature(doc, snapshotSig) : captureSaveSignature(doc));
          persistSessionInBackground(doc, { bakedPageRotations: null }, unchanged ? snapshot : undefined);
          showToast(tr('Saved', 'ذخیره شد'), 'success');
          store.notify({ kind: 'ui-only' });
          profile?.finish(true);
          return true;
        } else if (browserHandle) {
          const mode = { mode: 'readwrite' };
          if (
            (await browserHandle.queryPermission(mode)) !== 'granted' &&
            (await browserHandle.requestPermission(mode)) !== 'granted'
          ) {
            return false;
          }
          showSaveLoadingOverlay(doc.name, tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'), 78, '2 / 2');
          const parts: Uint8Array[] = [
            snapshot.fileData!,
            ...(snapshot.incrementalDeltas ?? []),
            ...(incremental.deltaBytes.byteLength > 0 ? [incremental.deltaBytes] : []),
          ];
          await writeHandle(
            browserHandle,
            parts,
            original,
            existingDestination ? undefined : browserDestinationState
          );
          if (!existingDestination) {
            persistCompletedBrowserHandle(doc, browserHandle, isHandleSuperseded);
          }
          const isHeavyBrowser = snapshot.fileData!.byteLength > HEAVY_INCREMENTAL_BYTES;
          const finalRev = isHeavyBrowser
            ? undefined
            : incremental.deltaBytes.byteLength === 0 && existingDestination && snapshot.diskRevision
              ? snapshot.diskRevision
              : await pdfRevisionParts(parts);
          const unchanged = acceptIncrementalSave(doc, snapshot, incremental.deltaBytes, finalRev, snapshotSig);
          onCompleted?.(unchanged ? completedSignature(doc, snapshotSig) : captureSaveSignature(doc));
          persistSessionInBackground(doc, { bakedPageRotations: null }, unchanged ? snapshot : undefined);
          showToast(tr('Saved', 'ذخیره شد'), 'success');
          store.notify({ kind: 'ui-only' });
          return true;
        }
      }
    }

    showSaveLoadingOverlay(
      doc.name,
      tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
      18,
      '1 / 2'
    );
    await yieldForPaint();

    // Full off-main-thread Web Worker serialization fallback (rotations, LaTeX, form values, library-only, encrypted/anomalous PDFs).
    const isRotatedDiskSave = hasRotations && !isLibraryManagedOnly;
    const isRotatedLibrarySave = hasRotations && isLibraryManagedOnly;
    if (desktopPath) profile?.phase('export');

    let sessionBytes: Uint8Array;
    let sessionDeltas: Uint8Array[] | undefined;
    let diskBytes: Uint8Array;

    if (isRotatedLibrarySave) {
      // Keep Library-only PDF bytes unrotated and persist user rotations in DocumentSession
      // so reopening restores the exact angle without corrupting unrotated coordinates or double-baking.
      sessionBytes = snapshot.fileData!;
      sessionDeltas = snapshot.incrementalDeltas?.slice();
      diskBytes = sessionBytes;
    } else if (isRotatedDiskSave) {
      // Export the rotated disk PDF through the exact same bakePageRotations=true pipeline
      // as Save As so ink, native annotations, and composite stamps share one coordinate frame.
      diskBytes = await buildSavedBytes({
        // The export fallback may materialize deltas in place. Keep the baseline intact.
        document: { ...snapshot },
        pageRotations: rotations,
        flatten: false,
        embedCompositeAnnotations: true,
        bakePageRotations: true,
        onProgress: (pct) => {
          const mapped = 18 + Math.round((pct / 100) * 44);
          showSaveLoadingOverlay(
            doc.name,
            tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
            mapped,
            '1 / 2'
          );
        },
      });
      // Keep the live in-memory session base unrotated so store.pageRotations stays active
      // without double-baking on subsequent saves, Save As, or rotation undo.
      sessionBytes = snapshot.fileData!;
      sessionDeltas = snapshot.incrementalDeltas?.slice();
    } else {
      sessionBytes = await buildSavedBytes({
        // The export fallback may materialize deltas in place. Keep the baseline intact.
        document: { ...snapshot },
        pageRotations: rotations,
        flatten: false,
        embedCompositeAnnotations: true,
        bakePageRotations: false,
        onProgress: (pct) => {
          const mapped = 18 + Math.round((pct / 100) * 44);
          showSaveLoadingOverlay(
            doc.name,
            tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
            mapped,
            '1 / 2'
          );
        },
      });
      diskBytes = sessionBytes;
    }
    if (desktopPath) profile?.phase('beforeWrite');

    showSaveLoadingOverlay(
      doc.name,
      tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
      62,
      '2 / 2'
    );
    await yieldForPaint();

    const snapshotAnnIds = savedAnnotationIds(snapshot);
    const liveImportedIds = (isRotatedDiskSave || isRotatedLibrarySave)
      ? unionAnnotationIds(snapshot.importedAnnotationIds, snapshotAnnIds)
      : snapshotAnnIds;

    let revision: string | undefined;
    if (isLibraryManagedOnly) {
      pendingBackgroundPersists.delete(doc.id);
      await flushPendingSessionSave();
      const librarySessionToSave: DocumentSession = {
        ...snapshot,
        fileData: sessionBytes,
        incrementalDeltas: sessionDeltas,
        lastSavedAt: snapshot.lastModifiedAt,
        annotationsInitialized: true,
        importedAnnotationIds: liveImportedIds,
        pageRotations: normalizedRotations,
      };
      if (!librarySessionToSave.pageRotations) delete librarySessionToSave.pageRotations;
      await saveDocumentSession(librarySessionToSave, {
        includeBytes: true,
        bakedPageRotations: null,
        rethrowOnError: true,
      });
    } else if (isDesktop() && desktopPath) {
      const onWriteProgress = (fraction: number) => {
        showSaveLoadingOverlay(
          doc.name,
          tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
          62 + Math.round(fraction * 34),
          '2 / 2'
        );
      };
      const res = original
        ? await writeOriginal(desktopPath, original, diskBytes, onWriteProgress, profile)
        : await nativeWriteFileWithRevision(
            desktopPath,
            diskBytes,
            undefined,
            onWriteProgress,
            desktopDestinationState ? { destinationState: desktopDestinationState } : undefined,
            profile
          );
      if (!res.ok) {
        if (res.conflict) throw new PdfConflict();
        throwNativeWriteFailure(
          tr('Could not write to the original file', 'نوشتن در فایل اصلی انجام نشد'),
          res
        );
      }
      revision = res.revision ?? (await pdfRevision(diskBytes));
      doc.nativeFilePath = desktopPath;
      doc.name = desktopPath.split(/[\\/]/).pop() || doc.name;
    } else if (browserHandle) {
      const mode = { mode: 'readwrite' };
      if (await browserHandle.queryPermission(mode) !== 'granted' &&
          await browserHandle.requestPermission(mode) !== 'granted') return false;
      await writeHandle(
        browserHandle,
        diskBytes,
        original,
        existingDestination ? undefined : browserDestinationState
      );
      if (!existingDestination) {
        persistCompletedBrowserHandle(doc, browserHandle, isHandleSuperseded);
      }
      revision = await pdfRevision(diskBytes);
    } else {
      const result = await pdfExporter.saveToFileWithResult(diskBytes, doc.name);
      if (result.cancelled) return false;
      revision = await pdfRevision(diskBytes);
    }

    const isHugeNativeDiskBytes = Boolean(
      doc.nativeFilePath &&
      diskBytes.byteLength > 40 * 1024 * 1024 &&
      sessionBytes.byteLength > 40 * 1024 * 1024
    );
    const persistedOverrides: PersistedSnapshotOverrides | undefined = isRotatedDiskSave
      ? {
          // Huge (>40MB) native PDFs drop stored bytes on clean/discard persist and reload from disk;
          // avoid retaining a duplicate 40MB+ rotated buffer in savedSnapshots for the tab's lifetime.
          fileData: isHugeNativeDiskBytes ? undefined : diskBytes,
          pageRotations: undefined,
          bakedRotations: normalizedRotations,
          importedAnnotationIds: snapshotAnnIds,
        }
      : undefined;

    // A rotated disk copy has different offsets than the unrotated session.
    acceptSavedBytes(doc, snapshot, sessionBytes, revision, {
      deltas: sessionDeltas,
      canAppend: !isRotatedDiskSave && !isRotatedLibrarySave,
      snapshotSig,
      rotations: normalizedRotations,
      importedAnnotationIds: liveImportedIds,
      persisted: persistedOverrides,
    });
    onCompleted?.(captureSaveSignature(doc));

    if (!isLibraryManagedOnly || doc.lastModifiedAt !== snapshot.lastModifiedAt) {
      if (isRotatedDiskSave) {
        const liveRotations = normalizePageRotations(
          isLiveDocumentSession(doc) ? store.getPageRotationsForDoc(doc.id) : doc.pageRotations
        );
        const hasNewerEdits =
          doc.lastModifiedAt !== snapshot.lastModifiedAt ||
          !samePdfBase(doc, snapshot) ||
          JSON.stringify(liveRotations ?? {}) !== JSON.stringify(normalizedRotations ?? {});
        if (!hasNewerEdits) {
          persistSessionInBackground(doc, {
            fileData: isHugeNativeDiskBytes ? sessionBytes : diskBytes,
            incrementalDeltas: undefined,
            importedAnnotationIds: snapshotAnnIds,
            pageRotations: undefined,
            bakedPageRotations: normalizedRotations,
            ...(isHugeNativeDiskBytes ? { includeBytes: false } : {}),
          });
        } else {
          const isHugeNative = Boolean(
            doc.nativeFilePath &&
            doc.fileData &&
            doc.fileData.byteLength > 40 * 1024 * 1024 &&
            samePdfBase(doc, snapshot)
          );
          persistSessionInBackground(doc, isHugeNative
            ? {
                pageRotations: subtractPageRotations(liveRotations, normalizedRotations),
                bakedPageRotations: normalizedRotations,
              }
            : {
                pageRotations: liveRotations,
                bakedPageRotations: null,
                includeBytes: true,
              });
        }
      } else {
        persistSessionInBackground(doc, { bakedPageRotations: null });
      }
    }
    showToast(isLibraryManagedOnly ? tr('Saved to Library', 'در کتابخانه ذخیره شد') : tr('Saved', 'ذخیره شد'), 'success');
    store.notify({ kind: 'ui-only' });
    profile?.finish(true);
    return true;
  } catch (e: any) {
    profile?.finish(false);
    if (e instanceof PdfConflict) { reportConflict(); return false; }
    if (e instanceof DestinationCaptureError) {
      showToast(formatDestinationCaptureError(e), 'error');
      return false;
    }
    console.error('Save failed:', e);
    if (e instanceof NativeRecoveryError) {
      await showRecoveryDialog(e.message, e.recoveryPath);
      return false;
    }
    showToast(tr(`Save failed: ${e.message}`, `خطا در ذخیره‌سازی: ${e.message}`), 'error');
    return false;
  } finally {
    profile?.finish(false);
    hideSaveLoadingOverlay();
  }
}

async function writeDesktopCopy(
  path: string,
  bytes: Uint8Array,
  name: string,
  disallowSameFileAs?: string,
  destinationState?: NativeDestinationState,
  profile?: TauriSaveProfile
): Promise<void> {
  const status = tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…');
  showSaveLoadingOverlay(name, status, 72, '2 / 2');
  await yieldForPaint();
  const options =
    disallowSameFileAs || destinationState
      ? {
          ...(disallowSameFileAs ? { disallowSameFileAs } : {}),
          ...(destinationState ? { destinationState } : {})
        }
      : undefined;
  const result = await nativeWriteFileWithRevision(
    path,
    bytes,
    undefined,
    fraction => {
      showSaveLoadingOverlay(name, status, 72 + fraction * 26, '2 / 2');
    },
    options,
    profile
  );
  if (!result.ok) {
    if (result.conflict) throw new PdfConflict();
    throwNativeWriteFailure(
      tr('Could not write the file to disk', 'امکان نوشتن فایل روی دیسک نبود'),
      result
    );
  }
}

// Library notebooks can live entirely in IndexedDB. Export an editable copy
// only after the user chooses a destination, preserving the library association.
async function exportNotebookCopy(doc: DocumentSession): Promise<string | null> {
  const name = /\.pdf$/i.test(doc.name) ? doc.name : doc.name + '.pdf';
  const picked = await nativeSaveAsDialog(name);
  if (!picked) return null;
  const { path, destinationState } = picked;
  const status = tr('Saving a PDF copy…', 'در حال ذخیرهٔ کپی PDF…');
  try {
    showSaveLoadingOverlay(name, status, 10, '1 / 2');
    await yieldForPaint();
    const bytes = await buildSavedBytes({
      document: snapshotForExport(doc),
      pageRotations: { ...store.getPageRotationsForDoc(doc.id) },
      onProgress: pct => showSaveLoadingOverlay(name, status, 10 + pct * 0.6, '1 / 2'),
    });
    await writeDesktopCopy(path, bytes, name, undefined, destinationState);
    return path;
  } finally {
    hideSaveLoadingOverlay();
  }
}

export async function revealDocument(docId: string, filePath?: string): Promise<void> {
  try {
    const live = store.openDocuments.get(docId);
    const doc = live ?? (filePath ? undefined : await getDocumentSession(docId));
    let path = doc?.nativeFilePath ?? filePath;
    if (!path) {
      if (!doc?.fileData?.length) throw new Error('Missing notebook data');
      const copy = await exportNotebookCopy(doc);
      if (!copy) return;
      path = copy;
    }
    if (!await nativeRevealPath(path)) throw new Error('Reveal failed');
  } catch (error) {
    if (error instanceof NativeRecoveryError) {
      await showRecoveryDialog(error.message, error.recoveryPath);
      return;
    }
    if (error instanceof PdfConflict) {
      reportConflict();
      return;
    }
    if (error instanceof DestinationCaptureError) {
      showToast(formatDestinationCaptureError(error), 'error');
      return;
    }
    console.warn('Could not reveal document', error);
    showToast(tr('Could not show the file in its folder.', 'نمایش فایل در پوشه انجام نشد.'), 'error');
  }
}

/** Writes exported bytes to disk, native path first, browser picker/download otherwise. */
async function writeExportedBytes(
  bytes: Uint8Array,
  suggestedFilename: string,
  source: DocumentSession
): Promise<{ chosenName: string; nativeFilePath?: string; handle?: any; cancelled: boolean }> {
  if (isDesktop()) {
    const picked = await nativeSaveAsDialog(suggestedFilename, source.nativeFilePath);
    if (!picked) return { chosenName: suggestedFilename, cancelled: true };
    const { path, destinationState } = picked;
    showSaveLoadingOverlay(
      path.split(/[\\/]/).pop() || suggestedFilename,
      tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
      82,
      '2 / 2'
    );
    await yieldForPaint();
    const writeOptions =
      source.nativeFilePath || destinationState
        ? {
            ...(source.nativeFilePath ? { disallowSameFileAs: source.nativeFilePath } : {}),
            ...(destinationState ? { destinationState } : {})
          }
        : undefined;
    const res = await nativeWriteFileWithRevision(
      path,
      bytes,
      undefined,
      undefined,
      writeOptions
    );
    if (!res.ok) {
      if (res.error) console.warn('Native export write rejected:', res.error);
      if (res.recoveryPath) {
        await showRecoveryDialog(
          tr(
            'Could not write the exported file. Automatic rollback could not restore the existing destination PDF, so it was kept safe at the path below. Copy or open the file before closing this dialog.',
            'امکان نوشتن فایل خروجی نبود. بازگردانی خودکار فایل مقصد قبلی انجام نشد و نسخهٔ اصلی در مسیر زیر حفظ شده است. پیش از بستن این پنجره، مسیر را کپی یا فایل را باز کنید.'
          ),
          res.recoveryPath
        );
      } else {
        showToast(formatWriteError(res.code) ?? tr('Could not write the file to disk', 'امکان نوشتن فایل روی دیسک نبود'), 'error');
      }
      return { chosenName: suggestedFilename, cancelled: true };
    }
    return { chosenName: path.split(/[\\/]/).pop() || suggestedFilename, nativeFilePath: path, cancelled: false };
  }
  const original = fileHandles.get(source.id) ?? await getPersistedFileHandle(source.id);
  const { handle, cancelled } = await pdfExporter.saveToFileWithResult(bytes, suggestedFilename, original);
  if (cancelled) return { chosenName: suggestedFilename, cancelled: true };
  return { chosenName: (handle as any)?.name || suggestedFilename, handle, cancelled: false };
}

/**
 * Prompts the user to pick a `.json` annotation backup file and imports
 * annotations, layers, bookmarks, and form values into the bound document
 * with atomic validation, collision confirmation, and Undo support.
 */
export function promptImportAnnotationsJson(): void {
  const initialDoc = store.activeDocument;
  if (!initialDoc) {
    showToast(tr('Open a PDF document before importing annotations', 'ابتدا یک سند PDF باز کنید'), 'error');
    return;
  }
  if (initialDoc.readOnly) {
    showToast(tr('Cannot import annotations into a read-only document', 'امکان وارد کردن حاشیه‌نویسی در سند فقط-خواندنی وجود ندارد'), 'error');
    return;
  }

  const targetDocId = initialDoc.id;
  // Hold a weak reference to initialDoc so cancelling a file picker in runtimes
  // that omit the `cancel` event can never retain a closed DocumentSession/fileData.
  const initialDocRef = typeof WeakRef === 'function' ? new WeakRef(initialDoc) : null;
  const fallbackInitialDoc = initialDocRef ? null : initialDoc;
  const resolveTargetDoc = () => {
    const expected = initialDocRef ? initialDocRef.deref() : fallbackInitialDoc;
    if (!expected) return null;
    const live =
      store.openDocuments.get(targetDocId) ??
      (store.activeDocument?.id === targetDocId ? store.activeDocument : null);
    return live === expected && !live.readOnly ? live : null;
  };

  document.getElementById?.('veditor-import-json-input')?.remove();
  const input = document.createElement('input');
  input.id = 'veditor-import-json-input';
  input.type = 'file';
  input.accept = '.json,application/json';
  input.style.display = 'none';
  document.body.appendChild(input);

  input.addEventListener('cancel', () => {
    input.remove();
  });

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try {
      const text = await file.text();
      let targetDoc = resolveTargetDoc();
      if (!targetDoc) {
        showToast(
          tr('Import cancelled because the target document is no longer open', 'وارد کردن لغو شد زیرا سند مقصد دیگر باز نیست'),
          'error'
        );
        return;
      }

      let policy: 'keep-newer' | 'keep-existing' | 'overwrite' = 'keep-newer';
      let plan = dataExporter.planImportFromJSON(text, {
        targetDocument: targetDoc,
        collisionPolicy: policy,
      });
      if (!plan.ok) {
        showToast(tr('Invalid annotations JSON file', 'فایل JSON حاشیه‌نویسی نامعتبر است'), 'error');
        return;
      }

      if (plan.collisions.totalWillOverwrite > 0) {
        const confirmed = await dataExporter.confirmJSONImportCollision({
          documentName: targetDoc.name,
          mode: 'overwrite-newer-from-backup',
          collisionCount: plan.collisions.totalWillOverwrite,
        });
        if (!confirmed) {
          showToast(tr('Import cancelled', 'وارد کردن لغو شد'), 'info');
          return;
        }
        targetDoc = resolveTargetDoc();
        if (!targetDoc) {
          showToast(
            tr('Import cancelled because the target document is no longer open', 'وارد کردن لغو شد زیرا سند مقصد دیگر باز نیست'),
            'error'
          );
          return;
        }
        plan = dataExporter.planImportFromJSON(text, {
          targetDocument: targetDoc,
          collisionPolicy: policy,
        });
        if (!plan.ok) {
          showToast(tr('Invalid annotations JSON file', 'فایل JSON حاشیه‌نویسی نامعتبر است'), 'error');
          return;
        }
      } else if (!plan.changed && plan.collisions.totalWillKeepExisting > 0) {
        const confirmed = await dataExporter.confirmJSONImportCollision({
          documentName: targetDoc.name,
          mode: 'replace-conflicting-existing',
          collisionCount: plan.collisions.totalWillKeepExisting,
        });
        if (!confirmed) {
          showToast(
            tr('Kept existing newer items; nothing was overwritten', 'موارد جدیدتر فعلی حفظ شدند و تغییری اعمال نشد'),
            'info'
          );
          return;
        }
        targetDoc = resolveTargetDoc();
        if (!targetDoc) {
          showToast(
            tr('Import cancelled because the target document is no longer open', 'وارد کردن لغو شد زیرا سند مقصد دیگر باز نیست'),
            'error'
          );
          return;
        }
        policy = 'overwrite';
        plan = dataExporter.planImportFromJSON(text, {
          targetDocument: targetDoc,
          collisionPolicy: policy,
        });
        if (!plan.ok) {
          showToast(tr('Invalid annotations JSON file', 'فایل JSON حاشیه‌نویسی نامعتبر است'), 'error');
          return;
        }
      }

      if (!plan.changed) {
        const outOfRange =
          plan.skippedOutOfRange.annotations +
          plan.skippedOutOfRange.layers +
          plan.skippedOutOfRange.bookmarks;
        showToast(
          outOfRange > 0
            ? tr(
                `No matching pages to import (${outOfRange} item${outOfRange === 1 ? '' : 's'} outside this document's page range)`,
                `صفحهٔ متناظری برای وارد کردن وجود نداشت (${outOfRange} مورد خارج از محدودهٔ صفحات سند است)`
              )
            : tr(
                'All items in this backup are already in the document',
                'همهٔ موارد این فایل پشتیبان هم‌اکنون در سند موجود هستند'
              ),
          'info'
        );
        return;
      }

      const result = dataExporter.applyPlannedJSONImport(plan, targetDoc, true);
      if (!result.ok) {
        showToast(tr('Invalid annotations JSON file', 'فایل JSON حاشیه‌نویسی نامعتبر است'), 'error');
        return;
      }
      if (result.changed) {
        await saveDocumentSession(targetDoc, { includeBytes: false });
        store.notify();
        if (store.activeDocument?.id === targetDoc.id) {
          (window as any).app?.repaintAllVisibleAnnotations?.();
        }
        const preserved = result.collisions.totalWillKeepExisting;
        showToast(
          preserved > 0
            ? tr(
                `Annotations imported safely (${preserved} existing conflicting item${preserved === 1 ? '' : 's'} preserved)`,
                `حاشیه‌نویسی‌ها با موفقیت وارد شدند (${preserved} مورد متعارض فعلی حفظ شد)`
              )
            : tr('Annotations imported successfully', 'حاشیه‌نویسی‌ها با موفقیت وارد شدند'),
          'success'
        );
      }
    } catch (err: any) {
      showToast(tr(`Import failed: ${err?.message || err}`, `خطا در وارد کردن: ${err?.message || err}`), 'error');
    }
  });

  input.click();
}

/**
 * Save As & Export: opens the unified options dialog (format, name, quality, pages),
 * then exports as PDF, PNG, JPEG, XFDF, or JSON.
 */
export async function saveActiveDocumentAs(): Promise<boolean> {
  const doc = store.activeDocument;
  if (!doc?.fileData) {
    showToast(tr('No PDF document loaded to save', 'هیچ سند PDF برای ذخیره باز نیست'), 'error');
    return false;
  }
  const suggested = doc.name.endsWith('.pdf') ? doc.name : `${doc.name}.pdf`;
  const pageCount = doc.pageCount;
  const supportsPicker = isDesktop() || (typeof window !== 'undefined' && 'showSaveFilePicker' in window);

  return new Promise<boolean>((resolve) => {
    openSaveAsDialog({
      defaultFilename: suggested,
      pageCount,
      activePageIndex: store.activePageIndex,
      selectedPageIndices: [...store.selectedPageIndices],
      supportsPicker,
      displayedDark: isPdfDisplayedDark(
        store.appSettings.invertDocumentOled,
        document.body.classList.contains('invert-pdf-document')
      ),
      displayedReadingTint: store.readingTint,
      onImportJson: () => promptImportAnnotationsJson(),
      onClose: () => resolve(false),
      onSubmit: async (opts: SaveAsOptions) => {
        let profile: TauriSaveProfile | undefined;
        try {
          if (opts.format === 'xfdf') {
            const xml = dataExporter.exportToXFDF();
            if (opts.password) {
              const xfdfBytes = new TextEncoder().encode(xml);
              const baseName = opts.filename.replace(/\.xfdf$/i, '') || 'annotations';
              const zipBlob = buildZipBlob([{ name: opts.filename, data: xfdfBytes }], opts.password);
              imageExporter.downloadImage(zipBlob, `${baseName}-xfdf.zip`);
              showToast(tr(`Exported password-protected XFDF ZIP`, `فایل XFDF رمزگذاری‌شده در ZIP ذخیره شد`), 'success');
            } else {
              dataExporter.downloadTextFile(xml, opts.filename, 'application/vnd.adobe.xfdf');
              showToast(tr(`Exported XFDF as ${opts.filename}`, `فایل XFDF با نام ${opts.filename} ذخیره شد`), 'success');
            }
            resolve(true);
            return;
          }

          if (opts.format === 'json') {
            const json = dataExporter.exportToJSON();
            dataExporter.downloadTextFile(json, opts.filename, 'application/json');
            showToast(tr(`Exported JSON backup as ${opts.filename}`, `فایل پشتیبان JSON با نام ${opts.filename} ذخیره شد`), 'success');
            resolve(true);
            return;
          }

          if (opts.format === 'png' || opts.format === 'jpeg') {
            const exportDocId = doc.id;
            const assertSameExportDoc = (): void => {
              if (store.activeDocument?.id !== exportDocId) {
                throw new Error(
                  tr(
                    'Active document changed during image export. Export cancelled.',
                    'سند فعال هنگام خروجی تصویر تغییر کرد. عملیات لغو شد.'
                  )
                );
              }
              if (pdfEngine.currentDocId !== null && pdfEngine.currentDocId !== exportDocId) {
                throw new Error(
                  tr(
                    'Active PDF document does not match the document being exported.',
                    'سند فعال PDF با سند در حال خروجی تطابق ندارد.'
                  )
                );
              }
            };

            assertSameExportDoc();
            showToast(tr('Rendering high-DPI image…', 'در حال رندر تصویر با کیفیت بالا…'), 'progress');

            let targetPages: number[] = [];
            if (opts.pageIndices !== undefined) {
              if (
                !Array.isArray(opts.pageIndices) ||
                opts.pageIndices.length === 0 ||
                opts.pageIndices.some((p) => !Number.isInteger(p) || p < 0 || p >= doc.pageCount)
              ) {
                throw new Error(
                  tr(
                    'Invalid page selection for image export.',
                    'انتخاب صفحات برای خروجی تصویر نامعتبر است.'
                  )
                );
              }
              targetPages = [...new Set(opts.pageIndices)];
            } else if (opts.pageRange !== undefined) {
              const { start, end } = opts.pageRange;
              if (
                !Number.isInteger(start) ||
                !Number.isInteger(end) ||
                start < 1 ||
                end < start ||
                end > doc.pageCount
              ) {
                throw new Error(
                  tr(
                    'Invalid page range for image export.',
                    'بازهٔ صفحات برای خروجی تصویر نامعتبر است.'
                  )
                );
              }
              for (let p = start - 1; p <= end - 1; p++) {
                targetPages.push(p);
              }
            } else {
              targetPages = Array.from({ length: doc.pageCount }, (_, i) => i);
            }
            if (targetPages.length === 0) {
              throw new Error(
                tr(
                  'No pages available to export.',
                  'هیچ صفحه‌ای برای خروجی وجود ندارد.'
                )
              );
            }

            const baseName = opts.filename.replace(/\.(png|jpe?g|zip)$/i, '') || 'document';
            const ext = opts.format === 'png' ? 'png' : 'jpg';
            const darkMode = opts.darkMode === true;
            const readingTint = opts.readingTint ?? (darkMode ? 'oled-dark' : 'normal');

            if (targetPages.length === 1 && !opts.password) {
              assertSameExportDoc();
              const blob = await imageExporter.exportPageToImage(targetPages[0], {
                format: opts.format,
                dpi: opts.dpi,
                quality: 0.92,
                includeAnnotations: true,
                darkMode,
                readingTint,
                documentId: exportDocId
              });
              assertSameExportDoc();
              imageExporter.downloadImage(blob, `${baseName}.${ext}`);
            } else {
              const zipBuilder = new ZipBlobBuilder(opts.password);
              const padDigits = String(doc.pageCount).length;
              try {
                for (let idx = 0; idx < targetPages.length; idx++) {
                  const pageIdx = targetPages[idx];
                  assertSameExportDoc();
                  const blob = await imageExporter.exportPageToImage(pageIdx, {
                    format: opts.format,
                    dpi: opts.dpi,
                    quality: 0.92,
                    includeAnnotations: true,
                    darkMode,
                    readingTint,
                    documentId: exportDocId
                  });
                  assertSameExportDoc();
                  const pageLabel = String(pageIdx + 1).padStart(padDigits, '0');
                  const entryName = targetPages.length === 1
                    ? `${baseName}.${ext}`
                    : `${baseName}-page-${pageLabel}.${ext}`;
                  await zipBuilder.addBlobEntry(entryName, blob);
                }
                assertSameExportDoc();
                const zipBlob = zipBuilder.finalize();
                const zipName = targetPages.length === 1
                  ? `${baseName}-${ext}.zip`
                  : `${baseName}-${ext}-pages.zip`;
                imageExporter.downloadImage(zipBlob, zipName);
              } catch (err) {
                zipBuilder.clear();
                throw err;
              }
            }

            showToast(
              opts.password
                ? tr(`Exported password-protected ZIP (${opts.format.toUpperCase()})`, `فایل ZIP رمزگذاری‌شده (${opts.format.toUpperCase()}) ذخیره شد`)
                : targetPages.length > 1
                  ? tr(`Bundled ${targetPages.length} pages into ZIP (${opts.format.toUpperCase()})`, `${targetPages.length} صفحه با فرمت ${opts.format.toUpperCase()} در یک فایل ZIP ذخیره شد`)
                  : tr(`Exported ${targetPages.length} page as ${opts.format.toUpperCase()}`, `${targetPages.length} صفحه با فرمت ${opts.format.toUpperCase()} ذخیره شد`),
              'success'
            );
            resolve(true);
            return;
          }

          const isPartialPageExport = Boolean(opts.pageRange || opts.pageIndices?.length);
          const isSimpleEditablePdf =
            !opts.flatten &&
            !opts.password &&
            !isPartialPageExport &&
            !opts.darkMode &&
            (!opts.readingTint || opts.readingTint === 'normal');

          const sourcePath = doc.nativeFilePath;
          let chosenDesktopPath: string | undefined;
          let chosenDestinationState: NativeDestinationState | undefined;
          let chosenBrowserHandle: FileSystemFileHandle | undefined;
          let chosenBrowserDestination: BrowserDestinationState | undefined;
          if (isDesktop()) {
            if (isSimpleEditablePdf) profile = createSaveProfile('saveAs');
            const picked = await nativeSaveAsDialog(opts.filename, sourcePath, profile);
            if (!picked) {
              resolve(false);
              return;
            }
            chosenDestinationState = picked.destinationState;
            chosenDesktopPath = picked.path;
            if (profile) {
              profile.existing = picked.destinationState?.existed;
              profile.phase('prepare');
            }
          } else if (typeof window !== 'undefined' && 'showSaveFilePicker' in window) {
            const filename = opts.filename.endsWith('.pdf') ? opts.filename : `${opts.filename}.pdf`;
            try {
              const handle = await (window as any).showSaveFilePicker({
                suggestedName: filename,
                types: [{
                  description: 'PDF Document',
                  accept: { 'application/pdf': ['.pdf'] }
                }]
              });
              const original = fileHandles.get(doc.id) ?? await getPersistedFileHandle(doc.id);
              if (original && typeof handle?.isSameEntry === 'function' && await handle.isSameEntry(original)) {
                throw new Error(tr('Choose a different file for the exported copy.', 'برای نسخه خروجی فایل دیگری انتخاب کنید.'));
              }
              chosenBrowserHandle = handle;
              chosenBrowserDestination = await captureBrowserDestinationState(handle);
            } catch (err: any) {
              if (err?.name === 'AbortError') {
                resolve(false);
                return;
              }
              throw err;
            }
          }

          const restore = PageOpsCommand.pendingRestore(doc);
          if (restore && !await restore) {
            reportRestoreFailure();
            resolve(false);
            return;
          }
          const snapshot = snapshotForExport(doc);
          const rotations = { ...store.getPageRotationsForDoc(doc.id) };

          // Preserve the picker-time destination even when the source has changed.
          if (
            isSimpleEditablePdf &&
            isDesktop() &&
            chosenDesktopPath &&
            chosenDestinationState && sourcePath && snapshot.nativeFilePath === sourcePath &&
            supportsNativeIncrementalSave() &&
            (!isTauri() || !hasUserPageRotations(rotations)) &&
            canAppendToSavedPdf(snapshot)
          ) {
            const chosenName = chosenDesktopPath.split(/[\\/]/).pop() || opts.filename;
            showSaveLoadingOverlay(chosenName, tr('Preparing document…', 'در حال آماده‌سازی سند…'), 10, '1 / 2');
            await yieldForPaint();
            profile?.phase('delta');
            const incremental = await tryBuildIncrementalDelta(snapshot, rotations, {
              bakePageRotations: true,
              dpi: opts.dpi,
            });
            if (incremental) {
              showSaveLoadingOverlay(chosenName, tr('Saving copy…', 'در حال ذخیره نسخه جدید…'), 72, '2 / 2');
              const sourceRevision = await originalRevision(snapshot);
              if (!sourceRevision) throw new PdfConflict();
              const incRes = await nativeWriteFileIncremental({
                sourcePath,
                sourceRevision,
                baseSize: incremental.baseSize,
                deltaBytes: incremental.deltaBytes,
                copy: { path: chosenDesktopPath, destinationState: chosenDestinationState }
              }, profile);
              // A stale source can still be exported from memory. All other
              // writer failures must stop here, including destination conflicts.
              if (!incRes.ok && (incRes.code !== 'SOURCE_CHANGED' || incRes.conflict || incRes.recoveryPath)) {
                throwNativeWriteFailure(tr('Could not write the file to disk', 'امکان نوشتن فایل روی دیسک نبود'), incRes);
              }
              if (incRes.ok) {
                showToast(tr(`Saved copy as ${chosenName}`, `نسخه جدید با نام ${chosenName} ذخیره شد`), 'success');
                profile?.finish(true);
                resolve(true);
                return;
              }
            }
          }

          // Fast ISO 32000-1 incremental + chunked streaming write for editable Save As in browser
          if (isSimpleEditablePdf && !isDesktop() && (!savedSnapshots.has(doc.id) || canAppendToSavedPdf(snapshot))) {
            const chosenName = (chosenBrowserHandle as any)?.name || opts.filename;
            showSaveLoadingOverlay(chosenName, tr('Preparing document…', 'در حال آماده‌سازی سند…'), 10, '1 / 2');
            await yieldForPaint();
            const incremental = await tryBuildIncrementalDelta(snapshot, rotations, {
              bakePageRotations: true,
              dpi: opts.dpi,
            });
            if (incremental) {
              const parts: Uint8Array[] = [
                snapshot.fileData!,
                ...(snapshot.incrementalDeltas ?? []),
                ...(incremental.deltaBytes.byteLength > 0 ? [incremental.deltaBytes] : []),
              ];
              if (chosenBrowserHandle) {
                showSaveLoadingOverlay(chosenName, tr('Saving copy…', 'در حال ذخیره نسخه جدید…'), 72, '2 / 2');
                await writeHandle(chosenBrowserHandle, parts, undefined, chosenBrowserDestination);
              } else {
                hideSaveLoadingOverlay();
                const res = await pdfExporter.saveToFileWithResult(parts, opts.filename);
                if (res.cancelled) {
                  resolve(false);
                  return;
                }
              }
              showToast(tr(`Saved copy as ${chosenName}`, `نسخه جدید با نام ${chosenName} ذخیره شد`), 'success');
              resolve(true);
              return;
            }
          }

          showToast(tr('Preparing Save As…', 'در حال آماده‌سازی فایل…'), 'progress');
          showSaveLoadingOverlay(
            opts.filename,
            tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
            14,
            '1 / 2'
          );
          await yieldForPaint();

          profile?.phase('export');
          const diskBytes = await buildSavedBytes({
            document: snapshot,
            pageRotations: rotations,
            dpi: opts.dpi,
            flatten: opts.flatten,
            darkMode: opts.darkMode === true,
            readingTint: opts.readingTint,
            pageRange: opts.pageRange,
            pageIndices: opts.pageIndices,
            embedCompositeAnnotations: true,
            bakePageRotations: true,
            password: opts.password,
            onProgress: (pct) => {
              const mapped = 14 + Math.round((pct / 100) * 54);
              showSaveLoadingOverlay(
                opts.filename,
                tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
                mapped,
                '1 / 2'
              );
            },
          });

          profile?.phase('beforeWrite');
          let chosenName = opts.filename;
          if (isDesktop()) {
            const targetPath = chosenDesktopPath!;
            chosenName = targetPath.split(/[\\/]/).pop() || opts.filename;
            await writeDesktopCopy(
              targetPath,
              diskBytes,
              chosenName,
              sourcePath,
              chosenDestinationState,
              profile
            );
          } else if (chosenBrowserHandle) {
            chosenName = (chosenBrowserHandle as any)?.name || opts.filename;
            showSaveLoadingOverlay(chosenName, tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'), 78, '2 / 2');
            await writeHandle(chosenBrowserHandle, [diskBytes], undefined, chosenBrowserDestination);
          } else {
            hideSaveLoadingOverlay();
            const result = await writeExportedBytes(diskBytes, opts.filename, doc);
            if (result.cancelled) {
              resolve(false);
              return;
            }
            chosenName = result.chosenName;
          }

          // Preserve the open document's original Library/file association when exporting a separate copy via Save As
          if (isPartialPageExport || opts.flatten || opts.darkMode || (opts.readingTint && opts.readingTint !== 'normal') || opts.password) {
            const label = isPartialPageExport
              ? tr(`Saved selected pages as ${chosenName}`, `صفحات انتخابی با نام ${chosenName} ذخیره شد`)
              : opts.flatten
                ? tr(`Saved flattened copy as ${chosenName}`, `نسخه Flatten شده با نام ${chosenName} ذخیره شد`)
                : tr(`Saved copy as ${chosenName}`, `نسخه جدید با نام ${chosenName} ذخیره شد`);
            showToast(label, 'success');
            resolve(true);
            return;
          }

          showToast(tr(`Saved copy as ${chosenName}`, `نسخه جدید با نام ${chosenName} ذخیره شد`), 'success');
          profile?.finish(true);
          resolve(true);
        } catch (e: any) {
          profile?.finish(false);
          if (e instanceof PdfConflict) {
            reportConflict();
            resolve(false);
            return;
          }
          if (e instanceof DestinationCaptureError) {
            showToast(formatDestinationCaptureError(e), 'error');
            resolve(false);
            return;
          }
          console.error('Save As failed:', e);
          if (e instanceof NativeRecoveryError) {
            await showRecoveryDialog(e.message, e.recoveryPath);
          } else {
            showToast(tr(`Save As failed: ${e.message}`, `خطا در ذخیره با نام جدید: ${e.message}`), 'error');
          }
          resolve(false);
        } finally {
          profile?.finish(false);
          hideSaveLoadingOverlay();
        }
      }
    });
  });
}

// Keep helper exported/available for any future full-document reload paths
export { refreshEngineFromSavedBytes, viewportManager };
