/**
 * Save / Save As service.
 * Save writes annotation changes back into the opened PDF (same document);
 * Save As prompts for a new file/location.
 */

import { PDFDocument, degrees } from 'pdf-lib';
import { store } from '../core/store';
import { pdfEngine } from '../core/pdf-engine';
import { viewportManager } from '../core/viewport';
import { pdfExporter } from './export-pdf';
import type { PDFExportOptions } from './export-pdf';
import { imageExporter } from './export-image';
import { dataExporter } from './export-data';
import { buildZipBlob } from './zip';
import {
  saveDocumentSession,
  cancelPendingAutoSave,
  getDocumentSession,
  savePersistedFileHandle,
  getPersistedFileHandle
} from './storage';
import { showToast } from '../ui/components/toast';
import { openSaveAsDialog, type SaveAsOptions } from '../ui/components/save-as-dialog';
import { isDesktop } from '../core/platform';
import { isPdfDisplayedDark } from './save-policy';
import type { Annotation, DocumentSession, NotebookSpec, PageInfo, UserBookmarkItem } from '../core/types';
import { nativeSaveAsDialog, nativeWriteFile } from './native-fs';
import { tr } from '../ui/i18n';

interface SavedDocumentSnapshot {
  importedAnnotationIds?: string[];
  annotations: Record<number, Annotation[]>;
  userBookmarks: UserBookmarkItem[];
  formValues: Record<string, string | boolean>;
  pages: PageInfo[];
  pageCount: number;
  notebook?: NotebookSpec;
  name: string;
  fileData: Uint8Array;
  lastSavedAt: number;
}

const fileHandles = new Map<string, any>();
const activeSavesByDocId = new Set<string>();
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

/**
 * Records a clean baseline snapshot of the document at open or after a successful Save,
 * so discarding unsaved changes rolls back IndexedDB and in-memory state cleanly.
 */
export function captureSavedSnapshot(doc: DocumentSession): void {
  if (!doc || doc.readOnly || !doc.fileData) return;
  discardedDocIds.delete(doc.id);
  const cleanTimestamp = doc.lastSavedAt ?? doc.createdAt ?? Date.now();
  savedSnapshots.set(doc.id, {
    importedAnnotationIds: doc.importedAnnotationIds,
    annotations: cloneSnapshotData(doc.annotations || {}),
    userBookmarks: cloneSnapshotData(doc.userBookmarks || []),
    formValues: cloneSnapshotData(doc.formValues || {}),
    pages: cloneSnapshotData(doc.pages || []),
    pageCount: doc.pageCount,
    notebook: doc.notebook ? cloneSnapshotData(doc.notebook) : undefined,
    name: doc.name,
    fileData: doc.fileData,
    lastSavedAt: cleanTimestamp
  });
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
  cancelPendingAutoSave(docId);
  // Wait for any in-flight save/autosave of this doc to finish so we don't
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
  doc.importedAnnotationIds = snapshot.importedAnnotationIds;
  doc.lastSavedAt = snapshot.lastSavedAt;
  doc.lastModifiedAt = snapshot.lastSavedAt;
  doc.activePageIndex = Math.min(Math.max(0, doc.activePageIndex || 0), Math.max(0, snapshot.pageCount - 1));

  try {
    await saveDocumentSession(doc, { includeBytes: true, rethrowOnError: true });
    savedSnapshots.delete(docId);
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
  if (titleEl) titleEl.textContent = filename;
  if (statusEl) statusEl.textContent = statusText;
  if (barEl) barEl.style.width = `${clamped}%`;
  if (pctEl) pctEl.textContent = `${clamped}%`;
  if (stepEl) stepEl.textContent = stepLabel;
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
      requestAnimationFrame(() => setTimeout(resolve, 0));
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

function persistSessionInBackground(doc: any): void {
  if (doc?.id) cancelPendingAutoSave(doc.id);
  pendingSessionPersist = pendingSessionPersist
    .catch(() => {})
    .then(() => saveDocumentSession(doc, { includeBytes: true, rethrowOnError: true }))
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
  const pdfDoc = await PDFDocument.load(baseBytes, { ignoreEncryption: true, updateMetadata: false });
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
  return await pdfDoc.save({ useObjectStreams: false, updateFieldAppearances: false });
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
    pageRotations: opts?.pageRotations
  });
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

function snapshotForExport(doc: DocumentSession): DocumentSession {
  return {
    ...doc,
    annotations: cloneSnapshotData(doc.annotations),
    formValues: cloneSnapshotData(doc.formValues ?? {}),
    userBookmarks: cloneSnapshotData(doc.userBookmarks ?? []),
  };
}

function savedAnnotationIds(snapshot: DocumentSession): string[] {
  return Object.values(snapshot.annotations).flatMap(list => list.map(ann => ann.id));
}

function acceptSavedBytes(doc: DocumentSession, snapshot: DocumentSession, bytes: Uint8Array): void {
  doc.fileData = bytes;
  doc.importedAnnotationIds = savedAnnotationIds(snapshot);
  doc.lastSavedAt = snapshot.lastModifiedAt;
  captureSavedSnapshot({ ...snapshot, name: doc.name, fileData: bytes,
    importedAnnotationIds: doc.importedAnnotationIds, lastSavedAt: doc.lastSavedAt });
}

async function writeHandle(handle: any, bytes: Uint8Array): Promise<boolean> {
  try {
    const perm = await handle.queryPermission?.({ mode: 'readwrite' });
    if (perm === 'denied') return false;
    if (perm !== 'granted') {
      const req = await handle.requestPermission?.({ mode: 'readwrite' });
      if (req !== 'granted') return false;
    }
    const writable = await handle.createWritable();
    await writable.write(bytes as any);
    await writable.close();
    return true;
  } catch (e: any) {
    if (e?.name === 'AbortError') return false;
    console.warn('File handle write failed:', e);
    return false;
  }
}

/**
 * Silent handle write for background auto-save: ONLY writes if readwrite
 * permission is already granted so auto-save never interrupts with a prompt.
 */
async function writeHandleSilent(handle: any, bytes: Uint8Array): Promise<boolean> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const perm = await handle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') return false;
    }
    const writable = await handle.createWritable();
    await writable.write(bytes as any);
    await writable.close();
    return true;
  } catch (e) {
    console.warn('Silent file handle auto-save failed:', e);
    return false;
  }
}

/**
 * Silent background auto-save to disk for documents with an already-authorized
 * destination (desktop `nativeFilePath` or pre-granted browser File System Access
 * handle). Never opens dialogs, never clobbers newer edits made mid-export, and
 * clears the dirty state once disk bytes match `doc.lastModifiedAt`.
 */
export async function autoSaveDocumentToDisk(doc: DocumentSession): Promise<boolean> {
  if (!doc?.fileData) return false;
  if (activeSavesByDocId.has(doc.id)) return false;

  const isDirty = (doc.lastModifiedAt ?? 0) > (doc.lastSavedAt ?? doc.createdAt ?? 0);
  if (!isDirty) return false;

  // Snapshot rotations synchronously before any `await` (e.g. during tab close).
  const rotations = { ...store.getPageRotationsForDoc(doc.id) };

  let desktopPath = isDesktop() ? doc.nativeFilePath : undefined;
  if (isDesktop() && !desktopPath) {
    const stored = await getDocumentSession(doc.id);
    if (stored?.nativeFilePath) {
      desktopPath = stored.nativeFilePath;
      doc.nativeFilePath = desktopPath;
    }
  }
  let browserHandle = !desktopPath ? fileHandles.get(doc.id) : undefined;
  if (!desktopPath && !browserHandle) {
    const persisted = await getPersistedFileHandle(doc.id);
    if (persisted) {
      fileHandles.set(doc.id, persisted);
      browserHandle = persisted;
    }
  }
  if (!desktopPath && !browserHandle) return false;

  // On browser handles, verify permission up front before doing PDF export work.
  if (browserHandle && typeof browserHandle.queryPermission === 'function') {
    try {
      const perm = await browserHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') return false;
    } catch {
      return false;
    }
  }

  if (activeSavesByDocId.has(doc.id)) return false;
  activeSavesByDocId.add(doc.id);
  try {
    const snapshot = snapshotForExport(doc);
    const sessionBytes = await buildSavedBytes({
      document: snapshot,
      pageRotations: rotations,
      flatten: false,
      embedCompositeAnnotations: true,
      bakePageRotations: false
    });
    const diskBytes = hasUserPageRotations(rotations)
      ? await bakeRotationsIntoBytes(sessionBytes, rotations)
      : sessionBytes;

    let wrote = false;
    if (desktopPath) {
      wrote = await nativeWriteFile(desktopPath, diskBytes);
    } else if (browserHandle) {
      wrote = await writeHandleSilent(browserHandle, diskBytes);
    }

    if (!wrote) {
      if (desktopPath) {
        showToast(
          tr('Auto-save could not write to disk; annotations are preserved in your local session.', 'ذخیره خودکار روی دیسک انجام نشد؛ یادداشت‌ها در نشست محلی حفظ شده‌اند.'),
          'error'
        );
      }
      return false;
    }

    acceptSavedBytes(doc, snapshot, sessionBytes);
    await saveDocumentSession(doc, { includeBytes: true });
    store.notify();
    return true;
  } catch (err) {
    console.warn('Silent auto-save to disk failed:', err);
    if (desktopPath) {
      showToast(
        tr('Auto-save failed; previous saved file was kept intact.', 'ذخیره خودکار ناموفق بود؛ فایل قبلی دست‌نخورده باقی ماند.'),
        'error'
      );
    }
    return false;
  } finally {
    activeSavesByDocId.delete(doc.id);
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
  if (activeSavesByDocId.has(doc.id)) {
    return false;
  }

  activeSavesByDocId.add(doc.id);
  try {
    // 1. Resolve target destination first so cancelling the dialog leaves state untouched
    let desktopPath = doc.nativeFilePath;
    const storedSession = (!desktopPath || !doc.fromLibrary)
      ? await getDocumentSession(doc.id).catch(() => undefined)
      : undefined;
    if (!desktopPath && storedSession?.nativeFilePath) {
      desktopPath = storedSession.nativeFilePath;
      doc.nativeFilePath = desktopPath;
    }
    let browserHandle = fileHandles.get(doc.id);
    if (!desktopPath && !browserHandle) {
      const persisted = await getPersistedFileHandle(doc.id);
      if (persisted) {
        fileHandles.set(doc.id, persisted);
        browserHandle = persisted;
      }
    }
    const isLibraryManagedOnly =
      !desktopPath && !browserHandle && Boolean(doc.notebook || doc.fromLibrary || storedSession);

    if (isDesktop()) {
      if (!desktopPath && !isLibraryManagedOnly) {
        const filename = doc.name.endsWith('.pdf') ? doc.name : `${doc.name}.pdf`;
        desktopPath = (await nativeSaveAsDialog(filename)) ?? undefined;
        if (!desktopPath) {
          showToast(tr('Save cancelled', 'ذخیره‌سازی لغو شد'), 'info');
          return false;
        }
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
        if (browserHandle) {
          rememberFileHandle(doc.id, browserHandle);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          showToast(tr('Save cancelled', 'ذخیره‌سازی لغو شد'), 'info');
          return false;
        }
      }
    }

    showToast(tr('Saving…', 'در حال ذخیره…'), 'progress');
    showSaveLoadingOverlay(
      doc.name,
      tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
      35,
      '1 / 2'
    );
    await yieldForPaint();

    // Build session bytes ONCE (un-flattened, un-rotated); if pages are rotated,
    // apply /Rotate metadata in a fast ~5ms pass instead of rebuilding everything twice.
    const rotations = { ...store.getPageRotationsForDoc(doc.id) };
    const snapshot = snapshotForExport(doc);
    const sessionBytes = await buildSavedBytes({
      document: snapshot,
      pageRotations: rotations,
      flatten: false,
      embedCompositeAnnotations: true,
      bakePageRotations: false
    });
    const diskBytes = hasUserPageRotations(rotations)
      ? await bakeRotationsIntoBytes(sessionBytes, rotations)
      : sessionBytes;

    showSaveLoadingOverlay(
      doc.name,
      tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
      82,
      '2 / 2'
    );
    await yieldForPaint();

    if (isLibraryManagedOnly) {
      cancelPendingAutoSave(doc.id);
      await flushPendingSessionSave();
      await saveDocumentSession({
        ...snapshot, fileData: sessionBytes, lastSavedAt: snapshot.lastModifiedAt,
        importedAnnotationIds: savedAnnotationIds(snapshot)
      }, { includeBytes: true, rethrowOnError: true });
    } else if (isDesktop() && desktopPath) {
      if (!await nativeWriteFile(desktopPath, diskBytes)) {
        throw new Error(tr('Could not write to the original file', 'نوشتن در فایل اصلی انجام نشد'));
      }
      doc.nativeFilePath = desktopPath;
      doc.name = desktopPath.split(/[\/]/).pop() || doc.name;
    } else if (browserHandle) {
      if (!await writeHandle(browserHandle, diskBytes)) {
        throw new Error(tr('Could not write to the original file', 'نوشتن در فایل اصلی انجام نشد'));
      }
    } else {
      const result = await pdfExporter.saveToFileWithResult(diskBytes, doc.name);
      if (result.cancelled) return false;
    }
    acceptSavedBytes(doc, snapshot, sessionBytes);
    if (!isLibraryManagedOnly || doc.lastModifiedAt !== snapshot.lastModifiedAt) persistSessionInBackground(doc);
    showToast(isLibraryManagedOnly ? tr('Saved to Library', 'در کتابخانه ذخیره شد') : tr('Saved', 'ذخیره شد'), 'success');
    store.notify();
    return true;
  } catch (e: any) {
    console.error('Save failed:', e);
    showToast(tr(`Save failed: ${e.message}`, `خطا در ذخیره‌سازی: ${e.message}`), 'error');
    return false;
  } finally {
    hideSaveLoadingOverlay();
    activeSavesByDocId.delete(doc.id);
  }
}

/** Writes exported bytes to disk, native path first, browser picker/download otherwise. */
async function writeExportedBytes(
  bytes: Uint8Array,
  suggestedFilename: string
): Promise<{ chosenName: string; nativeFilePath?: string; handle?: any; cancelled: boolean }> {
  if (isDesktop()) {
    const path = await nativeSaveAsDialog(suggestedFilename);
    if (!path) return { chosenName: suggestedFilename, cancelled: true };
    showSaveLoadingOverlay(
      path.split(/[\\/]/).pop() || suggestedFilename,
      tr('Writing file to disk…', 'در حال نوشتن فایل روی دیسک…'),
      82,
      '2 / 2'
    );
    await yieldForPaint();
    const wrote = await nativeWriteFile(path, bytes);
    if (!wrote) {
      showToast(tr('Could not write the file to disk', 'امکان نوشتن فایل روی دیسک نبود'), 'error');
      return { chosenName: suggestedFilename, cancelled: true };
    }
    return { chosenName: path.split(/[\\/]/).pop() || suggestedFilename, nativeFilePath: path, cancelled: false };
  }
  const { handle, cancelled } = await pdfExporter.saveToFileWithResult(bytes, suggestedFilename);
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

          showToast(tr('Preparing Save As…', 'در حال آماده‌سازی فایل…'), 'progress');
          showSaveLoadingOverlay(
            opts.filename,
            tr('Preparing PDF with annotations…', 'در حال آماده‌سازی و ذخیره PDF…'),
            35,
            '1 / 2'
          );
          await yieldForPaint();
          const diskBytes = await buildSavedBytes({
            document: snapshotForExport(doc),
            dpi: opts.dpi,
            flatten: opts.flatten,
            darkMode: opts.darkMode === true,
            readingTint: opts.readingTint,
            pageRange: opts.pageRange,
            pageIndices: opts.pageIndices,
            embedCompositeAnnotations: true,
            bakePageRotations: true,
            password: opts.password
          });
          hideSaveLoadingOverlay();
          const result = await writeExportedBytes(diskBytes, opts.filename);
          if (result.cancelled) {
            resolve(false);
            return;
          }
          const chosenName = result.chosenName;
          const isPartialPageExport = Boolean(opts.pageRange || opts.pageIndices?.length);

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
          resolve(true);
        } catch (e: any) {
          console.error('Save As failed:', e);
          showToast(tr(`Save As failed: ${e.message}`, `خطا در ذخیره با نام جدید: ${e.message}`), 'error');
          resolve(false);
        } finally {
          hideSaveLoadingOverlay();
        }
      }
    });
  });
}

// Keep helper exported/available for any future full-document reload paths
export { refreshEngineFromSavedBytes, viewportManager };
