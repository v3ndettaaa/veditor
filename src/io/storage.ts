/**
 * IndexedDB & Local Storage Manager
 * Persistent auto-save, recent files list, and version history.
 */

import { openDB, DBSchema, IDBPDatabase } from 'idb';
import {
  DocumentSession,
  PDFFolder,
  RecentDocItem,
  NotebookSpec,
  CustomPdfTemplate,
  CustomNotebookCover,
  normalizePageRotations
} from '../core/types';
import { store } from '../core/store';
import { deduplicateRecentRecords } from './library-identity';
import { needsRecovery } from './pdf-revision';
import { canonicalizeFilePath } from '../utils/path';

// Chromium rejects large inline IndexedDB records (~127 MiB). A Blob keeps
// the payload outside the serialized metadata, in the same atomic record.
type StoredSession = DocumentSession & {
  pdfBlob?: Blob;
  /** Internal: user rotations already baked into this record's stored/disk PDF bytes. */
  _bakedPageRotations?: Record<number, number>;
};

function stripStoredSessionInternals(record: StoredSession): DocumentSession {
  const { pdfBlob: _blob, _bakedPageRotations: _baked, ...session } = record;
  const normalized = normalizePageRotations(session.pageRotations);
  if (normalized) session.pageRotations = normalized;
  else delete session.pageRotations;
  return session;
}

function storePdfBytes(
  session: DocumentSession & { _bakedPageRotations?: Record<number, number> },
  data: Uint8Array | Blob | undefined = session.fileData
): StoredSession {
  const { incrementalDeltas: deltas, ...rest } = session;
  if (data instanceof Blob) return { ...rest, fileData: undefined, pdfBlob: data };
  if (deltas && deltas.length > 0 && data?.byteLength) {
    const parts = [data as Uint8Array<ArrayBuffer>, ...deltas.map((d) => d as Uint8Array<ArrayBuffer>)];
    const pdfBlob = new Blob(parts, { type: 'application/pdf' });
    return { ...rest, fileData: undefined, pdfBlob };
  }
  if (data && data.byteLength > 64 * 1024 * 1024) {
    const pdfBlob = new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
    return { ...rest, fileData: undefined, pdfBlob };
  }
  return { ...rest, fileData: data };
}

async function restorePdfBytes(record: StoredSession): Promise<DocumentSession> {
  const session = stripStoredSessionInternals(record);
  if (!record.pdfBlob) return session;
  return { ...session, fileData: new Uint8Array(await record.pdfBlob.arrayBuffer()) };
}

interface VeditorDB extends DBSchema {
  documents: {
    key: string;
    value: StoredSession;
  };
  recent: {
    key: string;
    value: {
      id: string;
      name: string;
      pageCount: number;
      lastOpenedAt: number;
      folderId?: string | null;
      thumbnailDataUrl?: string;
      notebook?: NotebookSpec;
      starred?: boolean;
      trashedAt?: number | null;
      order?: number;
      filePath?: string;
      fileSize?: number;
    };
  };
  signatures: {
    key: string;
    value: {
      id: string;
      name: string;
      dataUrl: string;
      createdAt: number;
    };
  };
  versions: {
    key: string;
    value: {
      id: string;
      docId: string;
      timestamp: number;
      description: string;
      annotations: any;
    };
  };
  pdfTemplates: {
    key: string;
    value: CustomPdfTemplate;
  };
  customCovers: {
    key: string;
    value: CustomNotebookCover;
  };
  fileHandles: {
    key: string;
    value: { docId: string; handle: any };
  };
  autorecover: {
    key: string;
    value: { docId: string; payload: string; savedAt: number };
  };
}

let dbPromise: Promise<IDBPDatabase<VeditorDB>> | null = null;

function getDB() {
  if (!dbPromise) {
    dbPromise = openDB<VeditorDB>('veditor-db', 5, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('documents')) {
          db.createObjectStore('documents', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('recent')) {
          db.createObjectStore('recent', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('signatures')) {
          db.createObjectStore('signatures', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('versions')) {
          db.createObjectStore('versions', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('pdfTemplates')) {
          db.createObjectStore('pdfTemplates', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('customCovers')) {
          db.createObjectStore('customCovers', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('fileHandles')) {
          db.createObjectStore('fileHandles', { keyPath: 'docId' });
        }
        if (!db.objectStoreNames.contains('autorecover')) {
          db.createObjectStore('autorecover', { keyPath: 'docId' });
        }
      }
    });
  }
  return dbPromise;
}

/** Strips embedded PDF template bytes when writing lightweight metadata to `recent`. */
export function stripHeavyNotebookSpec(notebook?: NotebookSpec): NotebookSpec | undefined {
  if (!notebook) return undefined;
  if (!notebook.pdfTemplateBytes) return notebook;
  const { pdfTemplateBytes: _omit, ...light } = notebook;
  return light;
}

export function createDocumentId(): string {
  return `doc-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
}

let idbWriteQueue: Promise<void> = Promise.resolve();
let persistenceErrorHandler: ((message: string, err?: unknown) => void) | null = null;

export function setPersistenceErrorHandler(
  handler: ((message: string, err?: unknown) => void) | null
): void {
  persistenceErrorHandler = handler;
}

function reportPersistenceFailure(message: string, err?: unknown): void {
  console.warn(message, err);
  try {
    persistenceErrorHandler?.(message, err);
  } catch (_) {}
}

function enqueueIdbWrite(task: () => Promise<void>): Promise<void> {
  const next = idbWriteQueue.catch(() => {}).then(task);
  idbWriteQueue = next.catch(() => {});
  return next;
}

/**
 * Finds an existing session by its native on-disk path (desktop only), so
 * opening the same file twice resumes it instead of creating a duplicate.
 */
const DOC_POS_PREFIX = 'veditor:doc-pos:';

function readStoredPosition(docId: string): { activePageIndex?: number; savedScrollTop?: number; savedScrollLeft?: number; savedZoom?: number } | null {
  try {
    const storage = getStorageSafe();
    if (!storage) return null;
    const raw = storage.getItem(DOC_POS_PREFIX + docId);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

interface StoredDocPositionSnapshot {
  id: string;
  activePageIndex: number;
  savedScrollTop: number;
  savedScrollLeft: number;
  savedZoom?: number;
}

function writeStoredPositionSnapshot(pos: StoredDocPositionSnapshot): void {
  try {
    const storage = getStorageSafe();
    if (!storage) return;
    storage.setItem(DOC_POS_PREFIX + pos.id, JSON.stringify({
      activePageIndex: pos.activePageIndex,
      savedScrollTop: pos.savedScrollTop,
      savedScrollLeft: pos.savedScrollLeft,
      savedZoom: pos.savedZoom
    }));
  } catch (_) {}
}

function writeStoredPosition(doc: DocumentSession): void {
  writeStoredPositionSnapshot({
    id: doc.id,
    activePageIndex: doc.activePageIndex || 0,
    savedScrollTop: doc.savedScrollTop ?? 0,
    savedScrollLeft: doc.savedScrollLeft ?? 0,
    savedZoom: doc.savedZoom
  });
}

function applyStoredPosition(session: DocumentSession | undefined): DocumentSession | undefined {
  if (!session) return undefined;
  const pos = readStoredPosition(session.id);
  if (pos) {
    if (typeof pos.activePageIndex === 'number') session.activePageIndex = pos.activePageIndex;
    if (typeof pos.savedScrollTop === 'number') session.savedScrollTop = pos.savedScrollTop;
    if (typeof pos.savedScrollLeft === 'number') session.savedScrollLeft = pos.savedScrollLeft;
    if (typeof pos.savedZoom === 'number') session.savedZoom = pos.savedZoom;
  }
  return session;
}

async function readDocumentMetadataCursor(db: IDBPDatabase<VeditorDB>): Promise<DocumentSession[]> {
  const tx = db.transaction('documents', 'readonly');
  const metas: DocumentSession[] = [];
  let cursor = await tx.store.openCursor();
  while (cursor) {
    const { pdfBlob: _blob, fileData: _bytes, _bakedPageRotations: _baked, ...metadata } = cursor.value;
    const normalized = normalizePageRotations(metadata.pageRotations);
    if (normalized) metadata.pageRotations = normalized;
    else delete metadata.pageRotations;
    metas.push(metadata);
    cursor = await cursor.continue();
  }
  await tx.done;
  return metas;
}

export async function findExistingDocByPath(
  path: string,
  opts?: { omitCleanPdfBytes?: boolean }
): Promise<{
  session?: DocumentSession;
  recent?: RecentDocItem;
}> {
  const targetKey = canonicalizeFilePath(path);
  if (!targetKey) return {};
  try {
    const db = await getDB();
    await idbWriteQueue;
    const tx = db.transaction(['recent', 'documents'], 'readonly');
    const candidates = (await tx.objectStore('recent').getAll())
      .filter(row => canonicalizeFilePath(row.filePath) === targetKey);
    const documents = tx.objectStore('documents');
    let matchingRecent: RecentDocItem | undefined = candidates[0];
    let matchingDoc: StoredSession | undefined;

    if (matchingRecent) {
      // A document cursor also deserializes inline PDFs, even when we only
      // need a path. Read just the shelf entry, ranking duplicates as before.
      if (candidates.length > 1) {
        const byId = new Map<string, DocumentSession>();
        for (const row of candidates) {
          const record = await documents.get(row.id);
          if (!record) continue;
          const { pdfBlob: _blob, fileData: _bytes, ...metadata } = record;
          byId.set(row.id, metadata);
        }
        matchingRecent = deduplicateRecentRecords(candidates, byId).keptByCanonicalPath.get(targetKey);
      }
      if (matchingRecent) matchingDoc = await documents.get(matchingRecent.id);
    } else {
      // Older sessions can exist without a recent entry. Preserve recovery
      // for those files without keeping the rest of the library in memory.
      let cursor = await documents.openCursor();
      while (cursor) {
        if (canonicalizeFilePath(cursor.value.nativeFilePath) === targetKey) {
          matchingDoc = cursor.value;
          break;
        }
        cursor = await cursor.continue();
      }
    }
    await tx.done;
    let session: DocumentSession | undefined;
    if (matchingDoc) {
      const isCleanWithDiskRevision = Boolean(
        opts?.omitCleanPdfBytes &&
        matchingDoc.diskRevision &&
        (matchingDoc.lastModifiedAt ?? 0) <= (matchingDoc.lastSavedAt ?? matchingDoc.createdAt ?? 0)
      );
      if (isCleanWithDiskRevision) {
        const { pdfBlob: _blob, fileData: _bytes, _bakedPageRotations: _baked, ...lightSession } = matchingDoc;
        const normalized = normalizePageRotations(lightSession.pageRotations);
        if (normalized) lightSession.pageRotations = normalized;
        else delete lightSession.pageRotations;
        session = applyStoredPosition({ ...lightSession, fileData: undefined });
      } else {
        session = applyStoredPosition(await restorePdfBytes(matchingDoc));
      }
    }

    return {
      session,
      recent: matchingRecent
    };
  } catch (err) {
    console.warn('Could not look up document by path:', err);
    throw err;
  }
}

export async function getDocumentSessionByPath(path: string): Promise<DocumentSession | undefined> {
  const { session } = await findExistingDocByPath(path);
  return session;
}

export async function getDocumentSession(id: string): Promise<DocumentSession | undefined> {
  try {
    const db = await getDB();
    const record = await db.get('documents', id);
    return record && applyStoredPosition(await restorePdfBytes(record));
  } catch (err) {
    console.warn('Could not get document from IndexedDB:', err);
    return undefined;
  }
}

export async function getDocumentSessionMetadata(id: string): Promise<DocumentSession | undefined> {
  try {
    const db = await getDB();
    const record = await db.get('documents', id);
    if (!record) return undefined;
    const { pdfBlob: _blob, fileData: _bytes, _bakedPageRotations: _baked, ...metadata } = record;
    const normalized = normalizePageRotations(metadata.pageRotations);
    if (normalized) metadata.pageRotations = normalized;
    else delete metadata.pageRotations;
    return applyStoredPosition(metadata);
  } catch (err) {
    console.warn('Could not get document metadata from IndexedDB:', err);
    return undefined;
  }
}

export interface DocumentSessionAvailability {
  exists: boolean;
  nativeFilePath?: string;
  byteLength: number;
  headerBytes?: Uint8Array;
}

export async function inspectDocumentSessionAvailability(id: string): Promise<DocumentSessionAvailability> {
  try {
    const db = await getDB();
    const record = await db.get('documents', id);
    if (!record) return { exists: false, byteLength: 0 };
    const headerScanLimit = 1029; // PDF spec §7.5.2 (1024-byte header offset + 5-byte "%PDF-")
    if (record.pdfBlob) {
      const byteLength = record.pdfBlob.size;
      const headerBytes = byteLength > 0
        ? new Uint8Array(await record.pdfBlob.slice(0, Math.min(byteLength, headerScanLimit)).arrayBuffer())
        : undefined;
      return {
        exists: true,
        nativeFilePath: record.nativeFilePath,
        byteLength,
        headerBytes
      };
    }
    const byteLength = record.fileData?.byteLength ?? 0;
    const headerBytes = byteLength > 0
      ? record.fileData!.subarray(0, Math.min(byteLength, headerScanLimit))
      : undefined;
    return {
      exists: true,
      nativeFilePath: record.nativeFilePath,
      byteLength,
      headerBytes
    };
  } catch (err) {
    console.warn('Could not inspect document availability in IndexedDB:', err);
    return { exists: false, byteLength: 0 };
  }
}

export async function getAllDocumentSessions(opts?: { metadataOnly?: boolean }): Promise<DocumentSession[]> {
  try {
    const db = await getDB();
    if (opts?.metadataOnly) return await readDocumentMetadataCursor(db);
    const records = await db.getAll('documents');
    return await Promise.all(records.map(restorePdfBytes));
  } catch (err) {
    console.warn('Could not list document sessions from IndexedDB:', err);
    return [];
  }
}

function hasAnyAnnotations(annotations?: DocumentSession['annotations']): boolean {
  if (!annotations) return false;
  for (const list of Object.values(annotations)) {
    if (Array.isArray(list) && list.length > 0) return true;
  }
  return false;
}

type SaveSessionOpts = {
  includeBytes?: boolean;
  openedFromDisk?: boolean;
  folderId?: string | null;
  fileSize?: number;
  rethrowOnError?: boolean;
  expectedEpoch?: number;
  bakedPageRotations?: Record<number, number> | null;
};

interface PendingSessionWrite {
  session: DocumentSession;
  fromLiveDoc: boolean;
  preservedPendingBytes?: boolean;
  opts: Omit<SaveSessionOpts, 'rethrowOnError' | 'expectedEpoch'>;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void; rethrowOnError: boolean }>;
}

const docWriteEpoch = new Map<string, number>();
const pendingSessionWrites = new Map<string, PendingSessionWrite>();

export function getDocumentWriteEpoch(docId: string): number {
  return docWriteEpoch.get(docId) ?? 0;
}

function bumpDocumentWriteEpoch(docId: string): number {
  const next = (docWriteEpoch.get(docId) ?? 0) + 1;
  docWriteEpoch.set(docId, next);
  return next;
}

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

function cloneSessionForPersist(session: DocumentSession): {
  cloned: DocumentSession;
  fromLiveDoc: boolean;
} {
  const fromLiveDoc = store.openDocuments.get(session.id) === session;
  const pageRotations = normalizePageRotations(
    fromLiveDoc ? store.getPageRotationsForDoc(session.id) : session.pageRotations
  );
  const cloned: DocumentSession = {
    ...session,
    ...(session.incrementalDeltas ? { incrementalDeltas: session.incrementalDeltas.slice() } : {}),
  };
  if (pageRotations) cloned.pageRotations = pageRotations;
  else delete cloned.pageRotations;
  return { cloned, fromLiveDoc };
}

function mergeSaveSessionOpts(
  prev: Omit<SaveSessionOpts, 'rethrowOnError' | 'expectedEpoch'>,
  next?: SaveSessionOpts
): Omit<SaveSessionOpts, 'rethrowOnError' | 'expectedEpoch'> {
  const nextBaked =
    next?.bakedPageRotations === null
      ? null
      : next?.bakedPageRotations !== undefined
        ? (normalizePageRotations(next.bakedPageRotations) ?? null)
        : undefined;
  return {
    includeBytes: Boolean(prev.includeBytes || next?.includeBytes),
    openedFromDisk: Boolean(prev.openedFromDisk || next?.openedFromDisk),
    folderId: next?.folderId !== undefined ? next.folderId : prev.folderId,
    fileSize: next?.fileSize ?? prev.fileSize,
    bakedPageRotations:
      nextBaked !== undefined
        ? nextBaked
        : next?.includeBytes
          ? null
          : prev.bakedPageRotations
  };
}

function cancelPendingSessionWrite(docId: string): void {
  bumpDocumentWriteEpoch(docId);
  const pending = pendingSessionWrites.get(docId);
  if (!pending) return;
  pendingSessionWrites.delete(docId);
  for (const waiter of pending.waiters) {
    waiter.resolve();
  }
}

export async function saveDocumentSession(
  session: DocumentSession,
  opts?: SaveSessionOpts
): Promise<void> {
  if (session.readOnly) return;
  if (typeof indexedDB === 'undefined') return;
  const docId = session.id;
  if (opts?.expectedEpoch !== undefined && getDocumentWriteEpoch(docId) !== opts.expectedEpoch) {
    return;
  }
  bumpDocumentWriteEpoch(docId);

  let resolveWaiter!: () => void;
  let rejectWaiter!: (err: unknown) => void;
  const waiterPromise = new Promise<void>((resolve, reject) => {
    resolveWaiter = resolve;
    rejectWaiter = reject;
  });
  const waiter = {
    resolve: resolveWaiter,
    reject: rejectWaiter,
    rethrowOnError: Boolean(opts?.rethrowOnError)
  };

  const { cloned, fromLiveDoc } = cloneSessionForPersist(session);
  const existingPending = pendingSessionWrites.get(docId);
  if (existingPending) {
    const preserveBakedBytes = Boolean(
      existingPending.opts.includeBytes &&
      existingPending.opts.bakedPageRotations &&
      !opts?.includeBytes
    );
    if (preserveBakedBytes) {
      cloned.fileData = existingPending.session.fileData;
      cloned.incrementalDeltas = existingPending.session.incrementalDeltas?.slice();
    }
    existingPending.session = cloned;
    existingPending.fromLiveDoc = fromLiveDoc;
    existingPending.preservedPendingBytes =
      preserveBakedBytes || (Boolean(existingPending.preservedPendingBytes) && !opts?.includeBytes);
    existingPending.opts = mergeSaveSessionOpts(existingPending.opts, opts);
    existingPending.waiters.push(waiter);
    return waiterPromise;
  }

  pendingSessionWrites.set(docId, {
    session: cloned,
    fromLiveDoc,
    preservedPendingBytes: false,
    opts: {
      includeBytes: opts?.includeBytes,
      openedFromDisk: opts?.openedFromDisk,
      folderId: opts?.folderId,
      fileSize: opts?.fileSize,
      bakedPageRotations:
        opts?.bakedPageRotations === null
          ? null
          : opts?.bakedPageRotations !== undefined
            ? (normalizePageRotations(opts.bakedPageRotations) ?? null)
            : undefined
    },
    waiters: [waiter]
  });

  void enqueueIdbWrite(async () => {
    const current = pendingSessionWrites.get(docId);
    if (!current) return;
    pendingSessionWrites.delete(docId);
    const currentSession = current.session;
    const currentOpts = current.opts;
    try {
      const db = await getDB();
      let fileData: Uint8Array | Blob | undefined = currentSession.fileData;
      const existing = await db.get('documents', currentSession.id).catch(() => undefined);
      const existingRecent = await db.get('recent', currentSession.id).catch(() => undefined);
      const existingHasBytes = Boolean(existing?.pdfBlob?.size || existing?.fileData?.byteLength);
      const reusedExistingBytes = !currentOpts.includeBytes && Boolean(existing?.pdfBlob || existing?.fileData?.byteLength);

      if (reusedExistingBytes && existing) {
        // Autosave / metadata path: preserve already stored PDF bytes so annotation saves stay cheap.
        fileData = existing.pdfBlob ?? existing.fileData;
      }
      const byteLength = fileData instanceof Blob ? fileData.size : fileData?.byteLength;
      const resolvedNativeFilePath =
        currentSession.nativeFilePath ?? existing?.nativeFilePath ?? existingRecent?.filePath;
      // Avoid duplicating massive (>40MB) native disk PDFs into IndexedDB on clean opens
      // or during annotation/metadata autosaves (`includeBytes !== true`) unless a dirty
      // structural draft already has bytes stored; openRecentById reloads bytes from disk.
      const isHugeNativeFile = Boolean(resolvedNativeFilePath && byteLength && byteLength > 40 * 1024 * 1024);
      const isClean = (currentSession.lastModifiedAt ?? 0) <= (currentSession.lastSavedAt ?? currentSession.createdAt ?? 0);
      const droppedHugeNativeBytes = isHugeNativeFile && (isClean || (!currentOpts.includeBytes && !existingHasBytes));
      const persistFileData = droppedHugeNativeBytes
        ? new Uint8Array(0)
        : fileData;

      // Never replace previously persisted non-empty annotations with an uninitialized empty map
      const incomingHasAnns = hasAnyAnnotations(currentSession.annotations);
      const existingHasAnns = hasAnyAnnotations(existing?.annotations);
      const initialized =
        currentSession.annotationsInitialized === true ||
        incomingHasAnns;
      const safeAnnotations =
        !initialized && existingHasAnns && existing?.annotations
          ? existing.annotations
          : currentSession.annotations;

      const usesBakedBytes =
        reusedExistingBytes || droppedHugeNativeBytes || Boolean(current.preservedPendingBytes);
      const resolvedBakedRotations =
        currentOpts.bakedPageRotations === null
          ? undefined
          : currentOpts.bakedPageRotations !== undefined
            ? normalizePageRotations(currentOpts.bakedPageRotations)
            : usesBakedBytes
              ? normalizePageRotations(existing?._bakedPageRotations)
              : undefined;
      const resolvedPageRotations =
        current.fromLiveDoc && resolvedBakedRotations && usesBakedBytes
          ? subtractPageRotations(currentSession.pageRotations, resolvedBakedRotations)
          : normalizePageRotations(currentSession.pageRotations);

      const cleanSession = storePdfBytes({
        ...currentSession,
        annotations: safeAnnotations,
        annotationsInitialized: initialized || Boolean(existing?.annotationsInitialized),
        nativeFilePath: resolvedNativeFilePath,
        ...(resolvedPageRotations ? { pageRotations: resolvedPageRotations } : {}),
        ...(resolvedBakedRotations ? { _bakedPageRotations: resolvedBakedRotations } : {})
      }, persistFileData);
      if (!resolvedPageRotations) delete cleanSession.pageRotations;
      if (!resolvedBakedRotations) delete cleanSession._bakedPageRotations;

      const resolvedFolderId =
        currentOpts.folderId !== undefined
          ? currentOpts.folderId
          : (existingRecent?.folderId || null);
      const resolvedTrashedAt =
        currentOpts.openedFromDisk || currentOpts.folderId ? null : (existingRecent?.trashedAt ?? null);
      const resolvedRecentFilePath = resolvedNativeFilePath ?? existingRecent?.filePath;
      const resolvedFileSize =
        currentOpts.fileSize ??
        existingRecent?.fileSize ??
        (byteLength || undefined);

      const recent = {
        id: currentSession.id,
        name: currentSession.name,
        pageCount: currentSession.pageCount,
        lastOpenedAt: Date.now(),
        folderId: resolvedFolderId,
        thumbnailDataUrl: existingRecent?.thumbnailDataUrl,
        notebook: stripHeavyNotebookSpec(currentSession.notebook ?? existingRecent?.notebook),
        starred: existingRecent?.starred ?? false,
        trashedAt: resolvedTrashedAt,
        order: existingRecent?.order,
        ...(resolvedRecentFilePath ? { filePath: resolvedRecentFilePath } : {}),
        ...(typeof resolvedFileSize === 'number' && resolvedFileSize > 0 ? { fileSize: resolvedFileSize } : {})
      };
      const tx = db.transaction(['documents', 'recent'], 'readwrite');
      try {
        await Promise.all([
          tx.done,
          tx.objectStore('documents').put(cleanSession),
          tx.objectStore('recent').put(recent)
        ]);
      } catch (error) {
        // A disk-backed card remains usable even if the full session exceeds
        // storage limits. Never claim the draft was saved or replace it.
        try { tx.abort(); } catch { /* already finished */ }
        await tx.done.catch(() => {});
        if (currentOpts.openedFromDisk && resolvedRecentFilePath && !existingRecent) {
          await db.add('recent', recent).catch(() => {});
        }
        throw error;
      }
      for (const w of current.waiters) {
        w.resolve();
      }
    } catch (err) {
      reportPersistenceFailure('Could not auto-save document to IndexedDB', err);
      for (const w of current.waiters) {
        if (w.rethrowOnError) w.reject(err);
        else w.resolve();
      }
    }
  });

  return waiterPromise;
}

/* --------------------------------------------------------------------------
 * Custom PDF Templates (IndexedDB `pdfTemplates` store)
 * -------------------------------------------------------------------------- */

export async function getPdfTemplates(): Promise<CustomPdfTemplate[]> {
  try {
    const db = await getDB();
    const all = await db.getAll('pdfTemplates');
    return all.sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    console.warn('Could not load PDF templates from IndexedDB:', err);
    return [];
  }
}

export async function getPdfTemplate(id: string): Promise<CustomPdfTemplate | undefined> {
  try {
    const db = await getDB();
    return await db.get('pdfTemplates', id);
  } catch (err) {
    console.warn('Could not load PDF template:', err);
    return undefined;
  }
}

export async function savePdfTemplate(template: CustomPdfTemplate): Promise<void> {
  const db = await getDB();
  await db.put('pdfTemplates', template);
}

export async function renamePdfTemplate(id: string, newName: string): Promise<CustomPdfTemplate | null> {
  const trimmed = newName.trim().slice(0, 64);
  if (!trimmed) return null;
  try {
    const db = await getDB();
    const existing = await db.get('pdfTemplates', id);
    if (!existing) return null;
    const updated: CustomPdfTemplate = { ...existing, name: trimmed };
    await db.put('pdfTemplates', updated);
    return updated;
  } catch (err) {
    console.warn('Could not rename PDF template:', err);
    return null;
  }
}

export async function deletePdfTemplate(id: string): Promise<void> {
  try {
    const db = await getDB();
    await db.delete('pdfTemplates', id);
  } catch (err) {
    console.warn('Could not delete PDF template:', err);
  }
}

/* --------------------------------------------------------------------------
 * Custom Notebook Covers (IndexedDB `customCovers` store)
 * -------------------------------------------------------------------------- */

export async function getCustomCovers(): Promise<CustomNotebookCover[]> {
  try {
    const db = await getDB();
    const all = await db.getAll('customCovers');
    return all.sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    console.warn('Could not load custom notebook covers from IndexedDB:', err);
    return [];
  }
}

export async function saveCustomCover(cover: CustomNotebookCover): Promise<void> {
  const db = await getDB();
  await db.put('customCovers', cover);
}

export async function renameCustomCover(id: string, newName: string): Promise<CustomNotebookCover | null> {
  const trimmed = newName.trim().slice(0, 64);
  if (!trimmed) return null;
  try {
    const db = await getDB();
    const existing = await db.get('customCovers', id);
    if (!existing) return null;
    const updated: CustomNotebookCover = { ...existing, name: trimmed };
    await db.put('customCovers', updated);
    return updated;
  } catch (err) {
    console.warn('Could not rename custom cover:', err);
    return null;
  }
}

export async function deleteCustomCover(id: string): Promise<void> {
  try {
    const db = await getDB();
    await db.delete('customCovers', id);
  } catch (err) {
    console.warn('Could not delete custom cover:', err);
  }
}

export async function updateRecentThumbnail(docId: string, thumbnailDataUrl: string): Promise<void> {
  try {
    await idbWriteQueue;
    const db = await getDB();
    const existing = await db.get('recent', docId);
    if (existing) {
      existing.thumbnailDataUrl = thumbnailDataUrl;
      await db.put('recent', existing);
    }
  } catch (err) {
    console.warn('Could not update recent thumbnail:', err);
  }
}

export async function renameRecentDocument(docId: string, newName: string): Promise<void> {
  const trimmed = newName.trim();
  if (!trimmed) return;
  try {
    const db = await getDB();
    const recent = await db.get('recent', docId);
    if (recent) {
      recent.name = trimmed;
      await db.put('recent', recent);
    }
    const doc = await db.get('documents', docId);
    if (doc) {
      doc.name = trimmed;
      await db.put('documents', doc);
    }
    const openDoc = store.openDocuments.get(docId);
    if (openDoc) {
      openDoc.name = trimmed;
      store.notify();
    }
  } catch (err) {
    console.warn('Could not rename document:', err);
  }
}

export async function getRecentDocument(id: string): Promise<RecentDocItem | undefined> {
  try {
    await idbWriteQueue;
    const db = await getDB();
    return await db.get('recent', id);
  } catch (err) {
    return undefined;
  }
}

export async function getRecentDocuments(): Promise<RecentDocItem[]> {
  try {
    await idbWriteQueue;
    const db = await getDB();
    const all = await db.getAll('recent');
    return all.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  } catch (err) {
    return [];
  }
}

export async function saveRecentDocument(doc: RecentDocItem): Promise<void> {
  try {
    const db = await getDB();
    await db.put('recent', doc);
  } catch (err) {
    console.warn('Could not save recent document:', err);
  }
}

/** Persists multiple recent documents in a single IndexedDB write transaction. */
export async function saveRecentDocumentsBatch(docs: RecentDocItem[]): Promise<void> {
  if (docs.length === 0) return;
  try {
    const db = await getDB();
    const tx = db.transaction('recent', 'readwrite');
    await Promise.all(docs.map((doc) => tx.store.put(doc)));
    await tx.done;
  } catch (err) {
    console.warn('Could not save recent documents batch:', err);
  }
}

export async function deleteRecentDocument(docId: string): Promise<void> {
  cancelPendingSessionWrite(docId);
  cancelDocPositionTimer(docId);
  try {
    await enqueueIdbWrite(async () => {
      const storage = getStorageSafe();
      if (storage) {
        try { storage.removeItem(DOC_POS_PREFIX + docId); } catch (_) {}
      }
      const db = await getDB();
      await db.delete('recent', docId);
      await db.delete('documents', docId);
      try {
        await db.delete('fileHandles', docId);
      } catch (_) {}
      try {
        await db.delete('autorecover', docId);
      } catch (_) {}
    });
  } catch (err) {
    console.warn('Could not delete recent document:', err);
  }
}

/** Remove redundant cards without discarding a separate draft or letting it
 * compete with the canonical file on subsequent opens. */
export async function deleteDuplicateRecentIds(docIds: string[]): Promise<void> {
  if (!docIds.length) return;
  await enqueueIdbWrite(async () => {
    const db = await getDB();
    const tx = db.transaction(['recent', 'documents', 'fileHandles'], 'readwrite');
    const recent = tx.objectStore('recent');
    const documents = tx.objectStore('documents');
    for (const id of docIds) {
      if (store.openDocuments.has(id)) continue;
      const session = await documents.get(id);
      if (session && needsRecovery(session)) {
        // If a large file has no stored base, keep its session intact.
        if (!session.fileData?.length && !session.pdfBlob?.size) {
          await recent.delete(id);
          continue;
        }
        const name = `Recovered - ${session.name}`;
        await documents.put({ ...session, name, nativeFilePath: undefined, diskRevision: undefined, fromLibrary: true });
        await recent.put({ id, name, pageCount: session.pageCount, lastOpenedAt: session.lastModifiedAt });
      } else {
        cancelPendingSessionWrite(id);
        cancelDocPositionTimer(id);
        await recent.delete(id);
        await documents.delete(id);
      }
      await tx.objectStore('fileHandles').delete(id);
    }
    await tx.done;
  });
}

/** Updates the stored nativeFilePath on an existing document session when a synced file is moved/renamed. */
export async function updateDocumentSessionPath(docId: string, newPath: string, newName?: string): Promise<void> {
  if (!docId || !newPath) return;
  return enqueueIdbWrite(async () => {
    try {
      const db = await getDB();
      const existing = await db.get('documents', docId).catch(() => undefined);
      if (!existing) return;
      existing.nativeFilePath = newPath;
      if (newName) existing.name = newName;
      await db.put('documents', existing);
    } catch (err) {
      console.warn('Could not update document session path:', err);
    }
  });
}

export async function savePersistedFileHandle(docId: string, handle: any): Promise<void> {
  if (!docId || !handle) return;
  try {
    const db = await getDB();
    await db.put('fileHandles', { docId, handle });
  } catch (_) {
    // Handles or IndexedDB may not be structured-cloneable in all test/browser environments.
  }
}

export async function getPersistedFileHandle(docId: string): Promise<any | undefined> {
  if (!docId) return undefined;
  try {
    const db = await getDB();
    const record = await db.get('fileHandles', docId);
    return record?.handle;
  } catch {
    return undefined;
  }
}

export async function deletePersistedFileHandle(docId: string): Promise<void> {
  if (!docId) return;
  try {
    const db = await getDB();
    await db.delete('fileHandles', docId);
  } catch (_) {}
}

export async function toggleStarRecentDocument(docId: string, starred: boolean): Promise<void> {
  try {
    const db = await getDB();
    const recent = await db.get('recent', docId);
    if (recent) {
      recent.starred = starred;
      await db.put('recent', recent);
    }
  } catch (err) {
    console.warn('Could not update document star state:', err);
  }
}

export async function trashRecentDocument(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const recent = await db.get('recent', docId);
    if (recent) {
      recent.trashedAt = Date.now();
      await db.put('recent', recent);
    }
  } catch (err) {
    console.warn('Could not move document to trash:', err);
  }
}

export async function restoreRecentDocument(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const recent = await db.get('recent', docId);
    if (recent) {
      recent.trashedAt = null;
      await db.put('recent', recent);
    }
  } catch (err) {
    console.warn('Could not restore document from trash:', err);
  }
}

export async function emptyTrashDocuments(): Promise<void> {
  try {
    await enqueueIdbWrite(async () => {
      const db = await getDB();
      const all = await db.getAll('recent');
      const storage = getStorageSafe();
      for (const item of all) {
        if (item.trashedAt) {
          cancelPendingSessionWrite(item.id);
          cancelDocPositionTimer(item.id);
          if (storage) {
            try { storage.removeItem(DOC_POS_PREFIX + item.id); } catch (_) {}
          }
          await db.delete('recent', item.id);
          await db.delete('documents', item.id);
          try {
            await db.delete('fileHandles', item.id);
          } catch (_) {}
          try {
            await db.delete('autorecover', item.id);
          } catch (_) {}
        }
      }
    });
  } catch (err) {
    console.warn('Could not empty trash:', err);
  }
}

const FOLDERS_STORAGE_KEY = 'veditor_pdf_folders';

export const DEFAULT_FOLDERS: PDFFolder[] = [
  { id: 'folder-work', name: 'Work & Projects', color: '#3b82f6', icon: 'briefcase', createdAt: 1 },
  { id: 'folder-study', name: 'Study & Notes', color: '#10b981', icon: 'book', createdAt: 2 },
  { id: 'folder-starred', name: 'Important & Starred', color: '#f59e0b', icon: 'star', createdAt: 3 }
];

let _memoryFolders: PDFFolder[] | null = null;

export function getStorageSafe(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      // Test read/write to ensure it does not throw
      const testKey = '__veditor_test__';
      localStorage.setItem(testKey, '1');
      localStorage.removeItem(testKey);
      return localStorage;
    }
  } catch (_) {}
  return null;
}

export function resetFoldersCache(folders?: PDFFolder[]) {
  _memoryFolders = folders ? [...folders] : null;
  const storage = getStorageSafe();
  if (storage) {
    try {
      storage.removeItem(FOLDERS_STORAGE_KEY);
    } catch (_) {}
  }
}

export async function getFolders(): Promise<PDFFolder[]> {
  try {
    const storage = getStorageSafe();
    if (storage) {
      const raw = storage.getItem(FOLDERS_STORAGE_KEY);
      if (!raw) {
        storage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(DEFAULT_FOLDERS));
        return [...DEFAULT_FOLDERS];
      }
      return JSON.parse(raw);
    }
  } catch (e) {}

  if (!_memoryFolders) {
    _memoryFolders = [...DEFAULT_FOLDERS];
  }
  return [..._memoryFolders];
}

export async function saveFolder(folder: PDFFolder): Promise<void> {
  try {
    const folders = await getFolders();
    const existingIdx = folders.findIndex(f => f.id === folder.id);
    if (existingIdx >= 0) {
      folders[existingIdx] = folder;
    } else {
      folders.push(folder);
    }
    _memoryFolders = [...folders];
    const storage = getStorageSafe();
    if (storage) {
      storage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(folders));
    }
  } catch (e) {
    console.warn('Could not save folder:', e);
  }
}

export async function saveFolders(folders: PDFFolder[]): Promise<void> {
  try {
    _memoryFolders = folders.map(f => ({ ...f }));
    const storage = getStorageSafe();
    if (storage) {
      storage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(_memoryFolders));
    }
  } catch (e) {
    console.warn('Could not save folders:', e);
  }
}

export async function deleteFolder(folderId: string): Promise<void> {
  try {
    const current = await getFolders();
    const removed = current.find(f => f.id === folderId);
    const fallbackParentId = removed?.parentId ?? null;
    const folders = current
      .filter(f => f.id !== folderId)
      .map(f => (f.parentId === folderId ? { ...f, parentId: fallbackParentId } : f));
    _memoryFolders = [...folders];
    const storage = getStorageSafe();
    if (storage) {
      storage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(folders));
    }

    // Unassign documents that were in this folder
    const db = await getDB();
    const recent = await db.getAll('recent');
    for (const doc of recent) {
      if (doc.folderId === folderId) {
        doc.folderId = null;
        await db.put('recent', doc);
      }
    }
  } catch (e) {
    console.warn('Could not delete folder:', e);
  }
}

export async function assignDocToFolder(docId: string, folderId: string | null): Promise<void> {
  try {
    const db = await getDB();
    const doc = await db.get('recent', docId);
    if (doc) {
      doc.folderId = folderId;
      await db.put('recent', doc);
    }
  } catch (e) {
    console.warn('Could not assign document to folder:', e);
  }
}

export async function reorderRecentDocuments(orderedIds: string[]): Promise<void> {
  if (orderedIds.length === 0) return;
  try {
    const db = await getDB();
    const orderById = new Map<string, number>();
    orderedIds.forEach((id, idx) => orderById.set(id, idx));
    const all = await db.getAll('recent');
    for (const item of all) {
      const nextOrder = orderById.get(item.id);
      if (nextOrder !== undefined && item.order !== nextOrder) {
        item.order = nextOrder;
        await db.put('recent', item);
      }
    }
  } catch (e) {
    console.warn('Could not persist recent document order:', e);
  }
}

export async function idbWriteAutoRecoverSnapshot(
  docId: string,
  payload: string,
  savedAt: number
): Promise<void> {
  if (!docId || !payload) return;
  await enqueueIdbWrite(async () => {
    const db = await getDB();
    await db.put('autorecover', { docId, payload, savedAt });
  });
}

export async function idbListAutoRecoverSnapshots(): Promise<string[]> {
  try {
    const db = await getDB();
    const rows = await db.getAll('autorecover');
    rows.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return rows.map((row) => row.payload).filter((p) => typeof p === 'string' && p.length > 0);
  } catch (e) {
    console.warn('Could not list AutoRecover snapshots from IndexedDB:', e);
    return [];
  }
}

export async function idbDeleteAutoRecoverSnapshot(docId: string): Promise<void> {
  if (!docId) return;
  try {
    await enqueueIdbWrite(async () => {
      const db = await getDB();
      await db.delete('autorecover', docId);
    });
  } catch (e) {
    console.warn('Could not delete AutoRecover snapshot from IndexedDB:', e);
  }
}

export async function idbClearAutoRecoverSnapshots(): Promise<void> {
  try {
    await enqueueIdbWrite(async () => {
      const db = await getDB();
      await db.clear('autorecover');
    });
  } catch (e) {
    console.warn('Could not clear AutoRecover snapshots from IndexedDB:', e);
  }
}

/**
 * Debounced "where was I" persistence: reading page + scrolling doesn't
 * rewrite the (potentially huge) PDF bytes, only the lightweight position
 * fields, so it's cheap enough to run on every scroll/page change and
 * survive a crash or force-quit, not just a clean Save.
 */
const positionSaveTimers = new Map<string, any>();

function cancelDocPositionTimer(docId: string): void {
  const existing = positionSaveTimers.get(docId);
  if (existing) {
    clearTimeout(existing);
    positionSaveTimers.delete(docId);
  }
}

export function persistDocPosition(doc: DocumentSession): void {
  if (doc.readOnly) return;
  const docId = doc.id;
  // Snapshot only primitive position fields so the debounce timer never pins a closed DocumentSession/fileData.
  const snapshot: StoredDocPositionSnapshot = {
    id: docId,
    activePageIndex: doc.activePageIndex || 0,
    savedScrollTop: doc.savedScrollTop ?? 0,
    savedScrollLeft: doc.savedScrollLeft ?? 0,
    savedZoom: doc.savedZoom
  };
  cancelDocPositionTimer(docId);
  positionSaveTimers.set(docId, setTimeout(() => {
    positionSaveTimers.delete(docId);
    writeStoredPositionSnapshot(snapshot);
  }, 400));
}

/** Immediately flushes any pending position save for `doc` (tab close / app exit). */
export async function flushDocPosition(doc: DocumentSession): Promise<void> {
  if (doc.readOnly) return;
  cancelDocPositionTimer(doc.id);
  writeStoredPosition(doc);
}

export async function clearAllStorage(): Promise<void> {
  for (const timer of positionSaveTimers.values()) {
    clearTimeout(timer);
  }
  positionSaveTimers.clear();
  for (const docId of Array.from(pendingSessionWrites.keys())) {
    cancelPendingSessionWrite(docId);
  }
  try {
    const db = await getDB();
    await db.clear('documents');
    await db.clear('recent');
    await db.clear('signatures');
    await db.clear('versions');
    await db.clear('pdfTemplates');
    await db.clear('customCovers');
    await db.clear('fileHandles');
    await db.clear('autorecover');
    const storage = getStorageSafe();
    if (storage) {
      storage.removeItem(FOLDERS_STORAGE_KEY);
      storage.removeItem('veditor_tool_settings');
      storage.removeItem('veditor_app_settings');
    }
    _memoryFolders = null;
  } catch (e) {
    console.warn('Could not clear storage:', e);
  }
}
