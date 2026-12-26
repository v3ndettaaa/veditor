/**
 * Save / Save As service.
 * Save writes annotation changes back into the opened PDF (same document);
 * Save As prompts for a new file/location.
 */

import { PDFDocument, ParseSpeeds, degrees } from 'pdf-lib';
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
import { buildZipBlob } from './zip';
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
import type { Annotation, DocumentSession, NotebookSpec, PageInfo, UserBookmarkItem } from '../core/types';
import { pdfRevision, pdfRevisionParts, originalRevision, verifyOriginal, verifyOriginalBlob, PdfConflict } from './pdf-revision';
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
  notebook?: NotebookSpec;
  name: string;
  fileData: Uint8Array;
  incrementalDeltas?: Uint8Array[];
  lastSavedAt: number;
}

const fileHandles = new Map<string, any>();
const activeSavesByDocId = new Set<string>();
const manualWrites = new Map<string, Promise<boolean>>();
const savedSnapshots = new Map<string, SavedDocumentSnapshot>();
const discardedDocIds = new Set<string>();
let pendingSessionPersist: Promise<void> = Promise.resolve();

function cloneSnapshotData<T>(val: T): T {
  try {
    return structuredClone(val);
  } catch {
    return JSON.parse(JSON.stringify(val));
  }
}

const HEAVY_INCREMENTAL_BYTES = 10 * 1024 * 1024;
const STREAM_WRITE_CHUNK_BYTES = 32 * 1024 * 1024;

/**
 * Records a clean baseline snapshot of the document at open or after a successful Save,
 * so discarding unsaved changes rolls back IndexedDB and in-memory state cleanly.
 */
export function captureSavedSnapshot(
  doc: DocumentSession,
  // A reopened dirty draft may already contain unsaved page operations.
  canAppend = doc.lastModifiedAt <= (doc.lastSavedAt ?? doc.createdAt)
): void {
  if (!doc || doc.readOnly || !doc.fileData) return;
  discardedDocIds.delete(doc.id);
  const cleanTimestamp = doc.lastSavedAt ?? doc.createdAt ?? Date.now();
  savedSnapshots.set(doc.id, {
    canAppend,
    diskRevision: doc.diskRevision,
    importedAnnotationIds: doc.importedAnnotationIds,
    annotations: cloneSnapshotData(doc.annotations || {}),
    userBookmarks: cloneSnapshotData(doc.userBookmarks || []),
    formValues: cloneSnapshotData(doc.formValues || {}),
    pages: cloneSnapshotData(doc.pages || []),
    pageCount: doc.pageCount,
    notebook: doc.notebook ? cloneSnapshotData(doc.notebook) : undefined,
    name: doc.name,
    fileData: doc.fileData,
    incrementalDeltas: doc.incrementalDeltas?.slice(),
    lastSavedAt: cleanTimestamp
  });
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
  // Wait for any in-flight save of this doc to finish so we don't
  // mutate annotations mid-export or leave a stale write overriding the revert.
  while (activeSavesByDocId.has(docId)) {
    await new Promise((r) => setTimeout(r, 25));
  }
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
  const revertedNotebook = snapshot.notebook ? cloneSnapshotData(snapshot.notebook) : undefined;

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
  doc.importedAnnotationIds = snapshot.importedAnnotationIds;
  doc.lastSavedAt = snapshot.lastSavedAt;
  doc.lastModifiedAt = snapshot.lastSavedAt;
  doc.activePageIndex = Math.min(Math.max(0, doc.activePageIndex || 0), Math.max(0, snapshot.pageCount - 1));

  try {
    pendingBackgroundPersists.delete(docId);
    await saveDocumentSession(doc, { includeBytes: true, rethrowOnError: true });
    savedSnapshots.delete(docId);
    await autoRecover.deleteSnapshot(docId);
    return true;
  } catch (err) {
    console.warn('Could not revert IndexedDB session cleanly during discard:', err);
    return false;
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

const pendingBackgroundPersists = new Map<string, { snapshot: DocumentSession; includeBytes: boolean }>();

function persistSessionInBackground(doc: any): void {
  const isHugeNative = Boolean(doc?.nativeFilePath && doc?.fileData?.byteLength > 40 * 1024 * 1024);
  const includeBytes = !isHugeNative;
  const snapshot = snapshotForExport(doc);
  const existing = pendingBackgroundPersists.get(doc.id);
  if (existing) {
    existing.snapshot = snapshot;
    existing.includeBytes = existing.includeBytes || includeBytes;
    return;
  }
  pendingBackgroundPersists.set(doc.id, { snapshot, includeBytes });
  pendingSessionPersist = pendingSessionPersist
    .catch(() => {})
    .then(async () => {
      const entry = pendingBackgroundPersists.get(doc.id);
      if (!entry) return;
      pendingBackgroundPersists.delete(doc.id);
      await saveDocumentSession(entry.snapshot, { includeBytes: entry.includeBytes, rethrowOnError: true });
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
    fileHandles.set(docId, handle);
    void savePersistedFileHandle(docId, handle);
  }
}

export function forgetFileHandle(docId: string): void {
  fileHandles.delete(docId);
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

/**
 * Fast metadata-only rotation pass on already-built PDF bytes so rotated saves
 * never pay for a second full annotation sync + image encode pass.
 */
async function bakeRotationsIntoBytes(
  baseBytes: Uint8Array,
  rotations: Record<number, number> = store.pageRotations
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(baseBytes, {
    ignoreEncryption: true,
    updateMetadata: false,
    parseSpeed: ParseSpeeds.Fastest
  });
  const pdfPages = pdfDoc.getPages();
  let modified = false;
  for (let idx = 0; idx < pdfPages.length; idx++) {
    const userRot = ((rotations[idx] || 0) % 360 + 360) % 360;
    if (userRot !== 0) {
      const nativeRot = ((pdfPages[idx].getRotation().angle % 360) + 360) % 360;
      pdfPages[idx].setRotation(degrees((nativeRot + userRot) % 360));
      modified = true;
    }
  }
  if (!modified) return baseBytes;
  return await pdfDoc.save({ useObjectStreams: false, updateFieldAppearances: false, objectsPerTick: 2500 });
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

function snapshotForExport(doc: DocumentSession): DocumentSession {
  return {
    ...doc,
    incrementalDeltas: doc.incrementalDeltas?.slice(),
    annotations: cloneSnapshotData(doc.annotations),
    formValues: cloneSnapshotData(doc.formValues ?? {}),
    userBookmarks: cloneSnapshotData(doc.userBookmarks ?? []),
  };
}

function savedAnnotationIds(snapshot: DocumentSession): string[] {
  return Object.values(snapshot.annotations).flatMap(list => list.map(ann => ann.id));
}

function acceptSavedBytes(
  doc: DocumentSession,
  snapshot: DocumentSession,
  bytes: Uint8Array,
  revision?: string,
  { deltas, canAppend = true }: { deltas?: Uint8Array[]; canAppend?: boolean } = {}
): void {
  // A page edit or undo may have replaced the live PDF while the writer
  // was running. Advance the disk baseline without replacing newer edits.
  const unchangedBase = samePdfBase(doc, snapshot);
  const importedAnnotationIds = savedAnnotationIds(snapshot);
  doc.diskRevision = revision;
  doc.lastSavedAt = snapshot.lastModifiedAt;
  if (unchangedBase) {
    doc.fileData = bytes;
    doc.incrementalDeltas = deltas;
    doc.importedAnnotationIds = importedAnnotationIds;
  } else {
    doc.lastModifiedAt = Math.max(doc.lastModifiedAt, doc.lastSavedAt + 1);
  }
  captureSavedSnapshot({
    ...snapshot, diskRevision: revision, name: doc.name, fileData: bytes,
    incrementalDeltas: deltas, importedAnnotationIds, lastSavedAt: doc.lastSavedAt
  }, canAppend);
  if (doc.lastModifiedAt <= doc.lastSavedAt) void autoRecover.deleteSnapshot(doc.id);
}

function acceptIncrementalSave(
  doc: DocumentSession,
  snapshot: DocumentSession,
  deltaBytes: Uint8Array,
  revision?: string
): void {
  const base = snapshot.fileData!;
  if (base.byteLength > HEAVY_INCREMENTAL_BYTES) {
    const parts = deltaBytes.byteLength
      ? [...(snapshot.incrementalDeltas ?? []), deltaBytes]
      : snapshot.incrementalDeltas;
    acceptSavedBytes(doc, snapshot, base, revision, { deltas: parts });
  } else {
    const bytes = deltaBytes.byteLength || snapshot.incrementalDeltas?.length
      ? mergeDeltaBytes(base, snapshot.incrementalDeltas, deltaBytes)
      : base;
    acceptSavedBytes(doc, snapshot, bytes, revision);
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
  original?: DocumentSession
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
  const pending = manualWrites.get(doc.id);
  if (pending) return pending;
  const write = saveRequestedDocument(doc);
  manualWrites.set(doc.id, write);
  try {
    return await write;
  } finally {
    manualWrites.delete(doc.id);
  }
}

async function saveRequestedDocument(doc: DocumentSession): Promise<boolean> {
  showToast(tr('Saving…', 'در حال ذخیره…'), 'progress');
  if (doc.nativeFilePath) {
    showSaveLoadingOverlay(doc.name, tr('Preparing document…', 'در حال آماده‌سازی سند…'), 8, '1 / 2');
  }
  const profile = createSaveProfile('save');
  activeSavesByDocId.add(doc.id);
  try {
    // 1. Resolve target destination first so cancelling the dialog leaves state untouched
    let desktopPath = doc.nativeFilePath;
    let desktopDestinationState: NativeDestinationState | undefined;
    let browserHandle = fileHandles.get(doc.id);
    if (!desktopPath && !browserHandle) {
      const persisted = await getPersistedFileHandle(doc.id);
      if (persisted) {
        fileHandles.set(doc.id, persisted);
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
    const rotations = { ...store.getPageRotationsForDoc(doc.id) };
    const snapshot = snapshotForExport(doc);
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
          acceptIncrementalSave(doc, snapshot, incremental.deltaBytes, finalRevision);
          persistSessionInBackground(doc);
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
          await writeHandle(browserHandle, parts, existingDestination ? snapshot : undefined);
          if (!existingDestination) rememberFileHandle(doc.id, browserHandle);
          const isHeavyBrowser = snapshot.fileData!.byteLength > HEAVY_INCREMENTAL_BYTES;
          const finalRev = isHeavyBrowser
            ? undefined
            : incremental.deltaBytes.byteLength === 0 && existingDestination && snapshot.diskRevision
              ? snapshot.diskRevision
              : await pdfRevisionParts(parts);
          acceptIncrementalSave(doc, snapshot, incremental.deltaBytes, finalRev);
          persistSessionInBackground(doc);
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
    const needsRotatedCopy = hasRotations && !isLibraryManagedOnly;
    let rotatedCopy: Uint8Array | undefined;
    if (desktopPath) profile?.phase('export');
    const sessionBytes = await buildSavedBytes({
      onRotatedCopy: needsRotatedCopy ? bytes => { rotatedCopy = bytes; } : undefined,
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
    const diskBytes = needsRotatedCopy
      ? rotatedCopy ?? await bakeRotationsIntoBytes(sessionBytes, rotations)
      : sessionBytes;
    if (desktopPath) profile?.phase('beforeWrite');

    showSaveLoadingOverlay(
      doc.name,
      tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
      62,
      '2 / 2'
    );
    await yieldForPaint();

    let revision: string | undefined;
    if (isLibraryManagedOnly) {
      pendingBackgroundPersists.delete(doc.id);
      await flushPendingSessionSave();
      await saveDocumentSession({
        ...snapshot, fileData: sessionBytes, lastSavedAt: snapshot.lastModifiedAt,
        importedAnnotationIds: savedAnnotationIds(snapshot)
      }, { includeBytes: true, rethrowOnError: true });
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
      await writeHandle(browserHandle, diskBytes, original);
      if (!existingDestination) rememberFileHandle(doc.id, browserHandle);
      revision = await pdfRevision(diskBytes);
    } else {
      const result = await pdfExporter.saveToFileWithResult(diskBytes, doc.name);
      if (result.cancelled) return false;
      revision = await pdfRevision(diskBytes);
    }
    // A rotated disk copy has different offsets than the unrotated session.
    acceptSavedBytes(doc, snapshot, sessionBytes, revision, { canAppend: !needsRotatedCopy });
    if (!isLibraryManagedOnly || doc.lastModifiedAt !== snapshot.lastModifiedAt) persistSessionInBackground(doc);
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
    activeSavesByDocId.delete(doc.id);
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
 * annotations & layers into the currently active document.
 */
export function promptImportAnnotationsJson(): void {
  const doc = store.activeDocument;
  if (!doc) {
    showToast(tr('Open a PDF document before importing annotations', 'ابتدا یک سند PDF باز کنید'), 'error');
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.style.display = 'none';
  document.body.appendChild(input);

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try {
      const text = await file.text();
      const ok = dataExporter.importFromJSON(text);
      if (ok) {
        const now = Date.now();
        doc.lastModifiedAt = now;
        await saveDocumentSession(doc, { includeBytes: false });
        store.notify();
        (window as any).app?.repaintAllVisibleAnnotations?.();
        showToast(tr('Annotations imported successfully', 'حاشیه‌نویسی‌ها با موفقیت وارد شدند'), 'success');
      } else {
        showToast(tr('Invalid annotations JSON file', 'فایل JSON حاشیه‌نویسی نامعتبر است'), 'error');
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
            showToast(tr('Rendering high-DPI image…', 'در حال رندر تصویر با کیفیت بالا…'), 'progress');
            let targetPages: number[] = [];
            if (opts.pageIndices && opts.pageIndices.length > 0) {
              targetPages = opts.pageIndices;
            } else if (opts.pageRange) {
              for (let p = opts.pageRange.start - 1; p <= opts.pageRange.end - 1; p++) {
                if (p >= 0 && p < doc.pageCount) targetPages.push(p);
              }
            } else {
              targetPages = Array.from({ length: doc.pageCount }, (_, i) => i);
            }
            if (targetPages.length === 0) targetPages = [store.activePageIndex];

            const baseName = opts.filename.replace(/\.(png|jpe?g|zip)$/i, '') || 'document';
            const ext = opts.format === 'png' ? 'png' : 'jpg';
            const darkMode = opts.darkMode === true;
            const readingTint = opts.readingTint ?? (darkMode ? 'oled-dark' : 'normal');

            if (targetPages.length === 1 && !opts.password) {
              const blob = await imageExporter.exportPageToImage(targetPages[0], {
                format: opts.format,
                dpi: opts.dpi,
                quality: 0.92,
                includeAnnotations: true,
                darkMode,
                readingTint
              });
              imageExporter.downloadImage(blob, `${baseName}.${ext}`);
            } else {
              const zipEntries: Array<{ name: string; data: Uint8Array }> = [];
              const padDigits = String(doc.pageCount).length;
              for (const pageIdx of targetPages) {
                const blob = await imageExporter.exportPageToImage(pageIdx, {
                  format: opts.format,
                  dpi: opts.dpi,
                  quality: 0.92,
                  includeAnnotations: true,
                  darkMode,
                  readingTint
                });
                const buf = new Uint8Array(await blob.arrayBuffer());
                const pageLabel = String(pageIdx + 1).padStart(padDigits, '0');
                const entryName = targetPages.length === 1
                  ? `${baseName}.${ext}`
                  : `${baseName}-page-${pageLabel}.${ext}`;
                zipEntries.push({ name: entryName, data: buf });
              }
              const zipBlob = buildZipBlob(zipEntries, opts.password);
              const zipName = targetPages.length === 1
                ? `${baseName}-${ext}.zip`
                : `${baseName}-${ext}-pages.zip`;
              imageExporter.downloadImage(zipBlob, zipName);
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
                await writeHandle(chosenBrowserHandle, parts);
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
            await writeHandle(chosenBrowserHandle, [diskBytes]);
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
