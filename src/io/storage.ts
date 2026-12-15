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
  CustomNotebookCover
} from '../core/types';
import { store } from '../core/store';
import { deduplicateRecentRecords } from './library-identity';
import { needsRecovery } from './pdf-revision';
import { canonicalizeFilePath } from '../utils/path';

// Chromium rejects large inline IndexedDB records (~127 MiB). A Blob keeps
// the payload outside the serialized metadata, in the same atomic record.
type StoredSession = DocumentSession & { pdfBlob?: Blob };

function storePdfBytes(session: DocumentSession, data: Uint8Array | Blob | undefined = session.fileData): StoredSession {
  if (data instanceof Blob) return { ...session, fileData: undefined, pdfBlob: data };
  if (data && data.byteLength > 64 * 1024 * 1024) {
    const pdfBlob = new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
    return { ...session, fileData: undefined, pdfBlob };
  }
  return { ...session, fileData: data };
}

async function restorePdfBytes(record: StoredSession): Promise<DocumentSession> {
  if (!record.pdfBlob) return record;
  const { pdfBlob, ...session } = record;
  return { ...session, fileData: new Uint8Array(await pdfBlob.arrayBuffer()) };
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
}

let dbPromise: Promise<IDBPDatabase<VeditorDB>> | null = null;

function getDB() {
  if (!dbPromise) {
    dbPromise = openDB<VeditorDB>('veditor-db', 4, {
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

export async function openDocumentSession(name: string, fileData: Uint8Array, folderId?: string | null, existingId?: string): Promise<string> {
  const id = existingId || createDocumentId();

  await enqueueIdbWrite(async () => {
    try {
      const db = await getDB();
      const session: DocumentSession = {
        id,
        name,
        // Note: idb structured-clones on put; no extra JS copy needed here.
        fileData,
        pageCount: 0,
        pages: [],
        bookmarks: [],
        annotations: {},
        layers: {},
        activePageIndex: 0,
        createdAt: Date.now(),
        lastModifiedAt: Date.now()
      };

      await db.put('documents', storePdfBytes(session));
      await db.put('recent', {
        id,
        name,
        pageCount: 0,
        lastOpenedAt: Date.now(),
        folderId: folderId || null
      });
    } catch (err) {
      console.warn('Could not persist document to IndexedDB (continuing in-memory):', err);
    }
  });

  return id;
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

function writeStoredPosition(doc: DocumentSession): void {
  try {
    const storage = getStorageSafe();
    if (!storage) return;
    storage.setItem(DOC_POS_PREFIX + doc.id, JSON.stringify({
      activePageIndex: doc.activePageIndex || 0,
      savedScrollTop: doc.savedScrollTop ?? 0,
      savedScrollLeft: doc.savedScrollLeft ?? 0,
      savedZoom: doc.savedZoom
    }));
  } catch (_) {}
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
    const { pdfBlob: _blob, fileData: _bytes, ...metadata } = cursor.value;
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
    const [allMetaDocs, allRecent] = await Promise.all([
      readDocumentMetadataCursor(db),
      db.getAll('recent')
    ]);

    const byId = new Map(allMetaDocs.map(doc => [doc.id, doc]));
    const matchingRecent = deduplicateRecentRecords(allRecent, byId).keptByCanonicalPath.get(targetKey);
    // Do not reopen an orphaned duplicate in preference to the shelf's winner.
    const matchingId = matchingRecent
      ? (byId.has(matchingRecent.id) ? matchingRecent.id : undefined)
      : allMetaDocs.find(d => canonicalizeFilePath(d.nativeFilePath) === targetKey)?.id;

    const matchingDoc = matchingId ? await db.get('documents', matchingId) : undefined;
    let session: DocumentSession | undefined;
    if (matchingDoc) {
      const isCleanWithDiskRevision = Boolean(
        opts?.omitCleanPdfBytes &&
        matchingDoc.diskRevision &&
        (matchingDoc.lastModifiedAt ?? 0) <= (matchingDoc.lastSavedAt ?? matchingDoc.createdAt ?? 0)
      );
      if (isCleanWithDiskRevision) {
        const { pdfBlob: _blob, fileData: _bytes, ...lightSession } = matchingDoc;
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

export async function saveDocumentSession(
  session: DocumentSession,
  opts?: { includeBytes?: boolean; folderId?: string | null; fileSize?: number; rethrowOnError?: boolean }
): Promise<void> {
  if (session.readOnly) return;
  if (typeof indexedDB === 'undefined') return;
  return enqueueIdbWrite(async () => {
    try {
      const db = await getDB();
      let fileData: Uint8Array | Blob | undefined = session.fileData;
      const existing = await db.get('documents', session.id).catch(() => undefined);
      const existingRecent = await db.get('recent', session.id).catch(() => undefined);

      if (!opts?.includeBytes && (existing?.pdfBlob || existing?.fileData?.byteLength)) {
        // Autosave / metadata path: preserve already stored PDF bytes so annotation saves stay cheap.
        fileData = existing.pdfBlob ?? existing.fileData;
      }
      const byteLength = fileData instanceof Blob ? fileData.size : fileData?.byteLength;
      const resolvedNativeFilePath =
        session.nativeFilePath ?? existing?.nativeFilePath ?? existingRecent?.filePath;
      // Avoid duplicating massive (>40MB) native disk PDFs into IndexedDB on clean opens
      // or during annotation/metadata autosaves (`includeBytes !== true`);
      // openRecentById reloads bytes directly from `nativeFilePath`.
      const isHugeNativeFile = Boolean(resolvedNativeFilePath && byteLength && byteLength > 40 * 1024 * 1024);
      const isClean = (session.lastModifiedAt ?? 0) <= (session.lastSavedAt ?? session.createdAt ?? 0);
      const persistFileData =
        isHugeNativeFile && (isClean || !opts?.includeBytes)
          ? new Uint8Array(0)
          : fileData;

      // Never replace previously persisted non-empty annotations with an uninitialized empty map
      const incomingHasAnns = hasAnyAnnotations(session.annotations);
      const existingHasAnns = hasAnyAnnotations(existing?.annotations);
      const initialized =
        session.annotationsInitialized === true ||
        incomingHasAnns;
      const safeAnnotations =
        !initialized && existingHasAnns && existing?.annotations
          ? existing.annotations
          : session.annotations;

      const cleanSession = storePdfBytes({
        ...session,
        annotations: safeAnnotations,
        annotationsInitialized: initialized || Boolean(existing?.annotationsInitialized),
        nativeFilePath: resolvedNativeFilePath
      }, persistFileData);

      const resolvedFolderId =
        opts?.folderId !== undefined
          ? opts.folderId
          : (existingRecent?.folderId || null);
      const resolvedTrashedAt =
        opts?.folderId ? null : (existingRecent?.trashedAt ?? null);
      const resolvedRecentFilePath = resolvedNativeFilePath ?? existingRecent?.filePath;
      const resolvedFileSize =
        opts?.fileSize ??
        existingRecent?.fileSize ??
        (byteLength || undefined);

      const recent = {
        id: session.id,
        name: session.name,
        pageCount: session.pageCount,
        lastOpenedAt: Date.now(),
        folderId: resolvedFolderId,
        thumbnailDataUrl: existingRecent?.thumbnailDataUrl,
        notebook: stripHeavyNotebookSpec(session.notebook ?? existingRecent?.notebook),
        starred: existingRecent?.starred ?? false,
        trashedAt: resolvedTrashedAt,
        order: existingRecent?.order,
        ...(resolvedRecentFilePath ? { filePath: resolvedRecentFilePath } : {}),
        ...(typeof resolvedFileSize === 'number' && resolvedFileSize > 0 ? { fileSize: resolvedFileSize } : {})
      };
      const tx = db.transaction(['documents', 'recent'], 'readwrite');
      await Promise.all([
        tx.done,
        tx.objectStore('documents').put(cleanSession),
        tx.objectStore('recent').put(recent)
      ]);
    } catch (err) {
      reportPersistenceFailure('Could not auto-save document to IndexedDB', err);
      if (opts?.rethrowOnError) {
        throw err;
      }
    }
  });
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
    const db = await getDB();
    return await db.get('recent', id);
  } catch (err) {
    return undefined;
  }
}

export async function getRecentDocuments(): Promise<RecentDocItem[]> {
  try {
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
  try {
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
    const db = await getDB();
    const all = await db.getAll('recent');
    const storage = getStorageSafe();
    for (const item of all) {
      if (item.trashedAt) {
        if (storage) {
          try { storage.removeItem(DOC_POS_PREFIX + item.id); } catch (_) {}
        }
        await db.delete('recent', item.id);
        await db.delete('documents', item.id);
      }
    }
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

// Stroke-aware Auto-save scheduler:
// 1. Tracks the exact modified document ID(s) so switching tabs never drops an
//    outgoing document's save or corrupts the newly active tab.
// 2. Honors `store.appSettings.autoSaveIntervalMs` as a bounded trailing delay
//    (instead of an infinite-reset debounce), so continuous writing still
//    commits reliably on schedule without ever running mid-stroke.
// 3. Never overwrites `doc.lastModifiedAt`, so a delayed auto-save cannot
//    falsely re-dirty a document that was just manually saved.
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let autoSaveIdleHandle: number | null = null;
let autoSaveInFlight: Promise<void> = Promise.resolve();

/** Reopening a just-closed tab must see the completed close-time snapshot. */
export async function waitForPendingAutoSave(): Promise<void> {
  await autoSaveInFlight;
  await idbWriteQueue;
}
const pendingAutoSaveDocIds = new Set<string>();
let shouldPauseAutoSave: () => boolean = () => false;
let autoSaveDiskWriter: ((doc: DocumentSession) => Promise<boolean>) | null = null;

export const MIN_AUTO_SAVE_DELAY_MS = 1000;
export const MAX_AUTO_SAVE_DELAY_MS = 60000;
export const DEFAULT_AUTO_SAVE_DELAY_MS = 15000;

/** Clamps the configured auto-save interval into a safe operational range. */
export function resolveAutoSaveDelayMs(configuredMs?: number): number {
  if (typeof configuredMs !== 'number' || !Number.isFinite(configuredMs) || configuredMs <= 0) {
    return DEFAULT_AUTO_SAVE_DELAY_MS;
  }
  return Math.max(MIN_AUTO_SAVE_DELAY_MS, Math.min(MAX_AUTO_SAVE_DELAY_MS, Math.round(configuredMs)));
}

export function setAutoSavePausePredicate(predicate: () => boolean): void {
  shouldPauseAutoSave = predicate;
}

/**
 * Registers an optional silent disk writer (e.g. Electron native file path or
 * pre-authorized File System Access handle) invoked during auto-save after
 * the IndexedDB session snapshot is secured.
 */
export function setAutoSaveDiskWriter(writer: ((doc: DocumentSession) => Promise<boolean>) | null): void {
  autoSaveDiskWriter = writer;
}

function clearAutoSaveHandles(): void {
  if (autoSaveTimer !== null) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  if (autoSaveIdleHandle !== null && typeof window !== 'undefined' && 'cancelIdleCallback' in window) {
    (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(autoSaveIdleHandle);
    autoSaveIdleHandle = null;
  }
}

async function persistPendingDocs(targetDocId?: string, sessionOverride?: DocumentSession): Promise<void> {
  const isOverrideDirty = Boolean(
    sessionOverride &&
    !sessionOverride.readOnly &&
    (sessionOverride.lastModifiedAt ?? 0) > (sessionOverride.lastSavedAt ?? sessionOverride.createdAt ?? 0)
  );
  const ids = targetDocId
    ? ((pendingAutoSaveDocIds.has(targetDocId) || (sessionOverride?.id === targetDocId && isOverrideDirty)) ? [targetDocId] : [])
    : Array.from(pendingAutoSaveDocIds);

  if (ids.length === 0) return;

  for (const id of ids) {
    pendingAutoSaveDocIds.delete(id);
    const doc =
      (sessionOverride && sessionOverride.id === id ? sessionOverride : undefined) ??
      store.openDocuments.get(id) ??
      (store.activeDocument?.id === id ? store.activeDocument : undefined);
    if (!doc || doc.readOnly) continue;

    const snapshotModifiedAt = doc.lastModifiedAt ?? 0;

    // 1. Always commit lightweight session + annotations to IndexedDB immediately.
    try {
      await saveDocumentSession(doc, { includeBytes: false, rethrowOnError: true });
    } catch (err) {
      // Re-queue so edits are not dropped if IndexedDB recovers; failure was already reported.
      if (store.openDocuments.has(id)) {
        pendingAutoSaveDocIds.add(id);
      }
      continue;
    }

    // 2. When the document has an already-authorized disk destination (desktop file path
    //    or granted File System Access handle), silently write updated PDF bytes to disk
    //    without ever popping up a dialog.
    if (autoSaveDiskWriter && doc.fileData) {
      try {
        await autoSaveDiskWriter(doc);
      } catch (err) {
        reportPersistenceFailure('Silent disk auto-save failed (IndexedDB copy is safe)', err);
      }
    }

    // 3. If the user made new edits while this auto-save was running, re-queue cleanly
    //    so trailing strokes are never left behind.
    if ((doc.lastModifiedAt ?? 0) > snapshotModifiedAt && store.openDocuments.has(id)) {
      pendingAutoSaveDocIds.add(id);
      scheduleAutoSaveTimer(resolveAutoSaveDelayMs(store.appSettings.autoSaveIntervalMs));
    }
  }
}

function scheduleAutoSaveTimer(delayMs: number): void {
  if (autoSaveTimer !== null || autoSaveIdleHandle !== null) return;
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    if (pendingAutoSaveDocIds.size === 0) return;
    if (shouldPauseAutoSave()) {
      // Stylus/pointer is currently down — retry shortly once the stroke finishes.
      scheduleAutoSaveTimer(400);
      return;
    }
    const runFlush = () => {
      autoSaveIdleHandle = null;
      if (pendingAutoSaveDocIds.size === 0) return;
      if (shouldPauseAutoSave()) {
        scheduleAutoSaveTimer(400);
        return;
      }
      autoSaveInFlight = autoSaveInFlight
        .catch(() => {})
        .then(() => persistPendingDocs());
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      autoSaveIdleHandle = (window as unknown as {
        requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
      }).requestIdleCallback(runFlush, { timeout: 600 });
    } else {
      runFlush();
    }
  }, delayMs);
}

/** Reschedules any pending auto-save timer immediately when the user changes cadence in Settings. */
export function reschedulePendingAutoSave(): void {
  if (pendingAutoSaveDocIds.size === 0) return;
  clearAutoSaveHandles();
  scheduleAutoSaveTimer(resolveAutoSaveDelayMs(store.appSettings.autoSaveIntervalMs));
}

export function triggerAutoSave(docId?: string): void {
  const targetId = docId ?? store.activeDocument?.id;
  if (!targetId) return;
  const doc = store.openDocuments.get(targetId) ?? (store.activeDocument?.id === targetId ? store.activeDocument : undefined);
  if (doc?.readOnly) return;
  pendingAutoSaveDocIds.add(targetId);
  const delayMs = resolveAutoSaveDelayMs(store.appSettings.autoSaveIntervalMs);
  scheduleAutoSaveTimer(delayMs);
}

/**
 * Immediately commits any pending auto-saved session(s) to IndexedDB and disk.
 * Call on tab switch, tab close, app hide, and window close so recent edits
 * are never stranded in an un-fired timer.
 */
export function flushAutoSave(docId?: string, sessionOverride?: DocumentSession): Promise<void> {
  if (!docId) {
    clearAutoSaveHandles();
  } else if (pendingAutoSaveDocIds.size === 1 && pendingAutoSaveDocIds.has(docId)) {
    clearAutoSaveHandles();
  }
  autoSaveInFlight = autoSaveInFlight
    .catch(() => {})
    .then(() => persistPendingDocs(docId, sessionOverride));
  return autoSaveInFlight;
}

/** Cancels a queued auto-save for a document that was just explicitly saved or discarded. */
export function cancelPendingAutoSave(docId?: string): void {
  if (docId) {
    pendingAutoSaveDocIds.delete(docId);
    if (pendingAutoSaveDocIds.size === 0) {
      clearAutoSaveHandles();
    }
  } else {
    pendingAutoSaveDocIds.clear();
    clearAutoSaveHandles();
  }
}

/** Returns whether any auto-save write is currently queued (useful for diagnostics/tests). */
export function hasPendingAutoSave(docId?: string): boolean {
  return docId ? pendingAutoSaveDocIds.has(docId) : pendingAutoSaveDocIds.size > 0;
}

/**
 * Debounced "where was I" persistence: reading page + scrolling doesn't
 * rewrite the (potentially huge) PDF bytes, only the lightweight position
 * fields, so it's cheap enough to run on every scroll/page change and
 * survive a crash or force-quit, not just a clean Save.
 */
const positionSaveTimers = new Map<string, any>();

export function persistDocPosition(doc: DocumentSession): void {
  if (doc.readOnly) return;
  const existing = positionSaveTimers.get(doc.id);
  if (existing) clearTimeout(existing);
  positionSaveTimers.set(doc.id, setTimeout(() => {
    positionSaveTimers.delete(doc.id);
    writeStoredPosition(doc);
  }, 400));
}

/** Immediately flushes any pending position save for `doc` (tab close / app exit). */
export async function flushDocPosition(doc: DocumentSession): Promise<void> {
  if (doc.readOnly) return;
  const existing = positionSaveTimers.get(doc.id);
  if (existing) {
    clearTimeout(existing);
    positionSaveTimers.delete(doc.id);
  }
  writeStoredPosition(doc);
}

export async function clearAllStorage(): Promise<void> {
  try {
    cancelPendingAutoSave();
    const db = await getDB();
    await db.clear('documents');
    await db.clear('recent');
    await db.clear('signatures');
    await db.clear('versions');
    await db.clear('pdfTemplates');
    await db.clear('customCovers');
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
