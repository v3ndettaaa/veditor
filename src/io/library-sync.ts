import { DocumentSession, PDFFolder, RecentDocItem } from '../core/types';
import { store } from '../core/store';
import { nativeBuildFileTree, nativeSetLibraryWatcherPath, onNativeLibraryFsEvent, nativeReadFile, FileNode } from './native-fs';
import {
  getFolders,
  saveFolders,
  getRecentDocuments,
  getAllDocumentSessions,
  saveRecentDocumentsBatch,
  deleteDuplicateRecentIds,
  updateDocumentSessionPath,
  updateRecentThumbnail,
  getStorageSafe
} from './storage';
import { renderPdfTemplateThumbnail } from './pdf-templates';
import { canonicalizeFilePath, extractNormalizedFilename, isPathInsideRoot } from '../utils/path';

const LIBRARY_PATH_STORAGE_KEY = 'veditor_library_folder_path';
const MAX_THUMBNAIL_BYTES = 20 * 1024 * 1024;

const FOLDER_PALETTE = [
  '#3b82f6', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#8b5cf6', // purple
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#f97316', // orange
  '#6366f1', // indigo
  '#14b8a6', // teal
  '#eab308'  // yellow
];

export function getStoredLibraryFolderPath(): string | null {
  const storage = getStorageSafe();
  if (!storage) return null;
  return storage.getItem(LIBRARY_PATH_STORAGE_KEY) || null;
}

export async function setStoredLibraryFolderPath(path: string | null): Promise<boolean> {
  const storage = getStorageSafe();
  if (storage) {
    if (path) storage.setItem(LIBRARY_PATH_STORAGE_KEY, path);
    else storage.removeItem(LIBRARY_PATH_STORAGE_KEY);
  }
  await nativeSetLibraryWatcherPath(path);
  return true;
}

export interface SyncOptions {
  onStatus?: (statusText: string, syncing: boolean) => void;
}

interface VisibleThumbJob {
  docId: string;
  filePath: string;
  onReady: (docId: string, thumb: string) => void;
}

let isSyncRunning = false;
let activeSyncPromise: Promise<{ changed: boolean }> | null = null;
let pendingResyncRequested = false;
let stopThumbnailQueue = false;
let isThumbnailQueueRunning = false;
let isScrollPaused = false;
const failedThumbnailPaths = new Set<string>();
const visibleThumbQueue = new Map<string, VisibleThumbJob>();

export function stopBackgroundThumbnailQueue(): void {
  stopThumbnailQueue = true;
  visibleThumbQueue.clear();
}

export function isLibrarySyncRunning(): boolean {
  return isSyncRunning;
}

export function setThumbnailScrollPaused(paused: boolean): void {
  isScrollPaused = paused;
  if (!paused && visibleThumbQueue.size > 0 && !isThumbnailQueueRunning) {
    void drainVisibleThumbnailQueue();
  }
}

export function enqueueVisibleThumbnail(
  docId: string,
  filePath: string,
  onReady: (docId: string, thumb: string) => void
): void {
  if (!docId || !filePath || failedThumbnailPaths.has(filePath)) return;
  if (store.activeDocument !== null) return;
  // Re-insert so most recently visible items sit at the tail (LIFO priority).
  visibleThumbQueue.delete(docId);
  visibleThumbQueue.set(docId, { docId, filePath, onReady });
  if (!isThumbnailQueueRunning && !isScrollPaused) {
    void drainVisibleThumbnailQueue();
  }
}

export function dequeueHiddenThumbnail(docId: string): void {
  visibleThumbQueue.delete(docId);
}

function yieldFrameAndIdle(delayMs: number): Promise<void> {
  return new Promise(resolve => {
    window.setTimeout(() => {
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === 'function') {
        ric(() => resolve(), { timeout: 300 });
      } else if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        resolve();
      }
    }, delayMs);
  });
}

/**
 * Viewport-first serial thumbnail worker:
 * Decodes strictly 1 visible book cover at a time (most recently visible first),
 * pauses while the user is actively scrolling, stops when a PDF opens, and
 * skips oversized/broken files so large libraries stay 100% responsive.
 */
async function drainVisibleThumbnailQueue(): Promise<void> {
  if (isThumbnailQueueRunning) return;
  if (store.activeDocument !== null) return;

  stopThumbnailQueue = false;
  isThumbnailQueueRunning = true;

  try {
    while (visibleThumbQueue.size > 0) {
      if (stopThumbnailQueue || store.activeDocument !== null || !getStoredLibraryFolderPath()) {
        if (!getStoredLibraryFolderPath()) stopBackgroundThumbnailQueue();
        break;
      }

      while (isScrollPaused && !stopThumbnailQueue && store.activeDocument === null && getStoredLibraryFolderPath()) {
        await new Promise(r => setTimeout(r, 90));
      }
      if (stopThumbnailQueue || store.activeDocument !== null || !getStoredLibraryFolderPath()) {
        if (!getStoredLibraryFolderPath()) stopBackgroundThumbnailQueue();
        break;
      }

      // Pop the most recently intersected card (tail of insertion-ordered Map).
      let nextJob: VisibleThumbJob | undefined;
      for (const job of visibleThumbQueue.values()) {
        nextJob = job;
      }
      if (!nextJob) break;
      visibleThumbQueue.delete(nextJob.docId);

      if (failedThumbnailPaths.has(nextJob.filePath)) continue;

      await yieldFrameAndIdle(40);
      if (stopThumbnailQueue || store.activeDocument !== null || isScrollPaused) {
        if (isScrollPaused && !stopThumbnailQueue && store.activeDocument === null) {
          visibleThumbQueue.set(nextJob.docId, nextJob);
          continue;
        }
        break;
      }

      try {
        const bytes = await nativeReadFile(nextJob.filePath);
        if (stopThumbnailQueue || store.activeDocument !== null || !getStoredLibraryFolderPath()) break;

        if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_THUMBNAIL_BYTES) {
          failedThumbnailPaths.add(nextJob.filePath);
          continue;
        }

        const thumb = await renderPdfTemplateThumbnail(bytes, 200, {
          quality: 0.78,
          skipClone: true
        });
        if (thumb && !stopThumbnailQueue) {
          await updateRecentThumbnail(nextJob.docId, thumb);
          nextJob.onReady(nextJob.docId, thumb);
        }
      } catch (err) {
        failedThumbnailPaths.add(nextJob.filePath);
        console.warn('Could not generate cover thumbnail for:', nextJob.filePath, err);
      }
    }
  } finally {
    isThumbnailQueueRunning = false;
  }
}

function countSessionAnnotations(session?: DocumentSession): number {
  if (!session?.annotations) return 0;
  let total = 0;
  for (const list of Object.values(session.annotations)) {
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

/**
 * Collapses pre-existing duplicate `recent` rows that point to the same canonical path,
 * preferring records backed by an annotated `documents` session and merging useful metadata.
 */
export function deduplicateRecentRecords(
  docs: RecentDocItem[],
  sessionsById: Map<string, DocumentSession>
): {
  keptByCanonicalPath: Map<string, RecentDocItem>;
  duplicateIdsToDelete: string[];
  mergedDirtyDocs: RecentDocItem[];
} {
  const groups = new Map<string, RecentDocItem[]>();
  for (const d of docs) {
    const key = canonicalizeFilePath(d.filePath);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(d);
  }

  const keptByCanonicalPath = new Map<string, RecentDocItem>();
  const duplicateIdsToDelete: string[] = [];
  const mergedDirtyDocs: RecentDocItem[] = [];

  for (const [key, group] of groups.entries()) {
    if (group.length === 1) {
      keptByCanonicalPath.set(key, group[0]);
      continue;
    }

    const sorted = [...group].sort((a, b) => {
      const aAnns = countSessionAnnotations(sessionsById.get(a.id));
      const bAnns = countSessionAnnotations(sessionsById.get(b.id));
      if (aAnns !== bAnns) return bAnns - aAnns;

      const aHasSess = sessionsById.has(a.id) ? 1 : 0;
      const bHasSess = sessionsById.has(b.id) ? 1 : 0;
      if (aHasSess !== bHasSess) return bHasSess - aHasSess;

      const aActive = a.trashedAt ? 0 : 1;
      const bActive = b.trashedAt ? 0 : 1;
      if (aActive !== bActive) return bActive - aActive;

      return (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0);
    });

    const winner = { ...sorted[0] };
    let winnerModified = false;
    for (let i = 1; i < sorted.length; i++) {
      const loser = sorted[i];
      duplicateIdsToDelete.push(loser.id);
      if (loser.starred && !winner.starred) {
        winner.starred = true;
        winnerModified = true;
      }
      if (!winner.thumbnailDataUrl && loser.thumbnailDataUrl) {
        winner.thumbnailDataUrl = loser.thumbnailDataUrl;
        winnerModified = true;
      }
      if (!winner.notebook && loser.notebook) {
        winner.notebook = loser.notebook;
        winnerModified = true;
      }
      if (!winner.folderId && loser.folderId) {
        winner.folderId = loser.folderId;
        winnerModified = true;
      }
      if (!winner.fileSize && loser.fileSize) {
        winner.fileSize = loser.fileSize;
        winnerModified = true;
      }
      if ((loser.pageCount || 1) > (winner.pageCount || 1)) {
        winner.pageCount = loser.pageCount;
        winnerModified = true;
      }
    }
    if (winnerModified) {
      mergedDirtyDocs.push(winner);
    }
    keptByCanonicalPath.set(key, winner);
  }

  return { keptByCanonicalPath, duplicateIdsToDelete, mergedDirtyDocs };
}

/**
 * Lightweight, instant, idempotent library synchronization:
 * Uses canonical path identity, collapses any pre-existing duplicate entries,
 * relinks moved/renamed PDFs inside the library root, and coalesces
 * concurrent sync calls cleanly so repeated scans never create duplicates.
 */
export async function syncLibraryFolder(options?: SyncOptions): Promise<{ changed: boolean }> {
  const rootPath = getStoredLibraryFolderPath();
  if (!rootPath) return { changed: false };

  if (activeSyncPromise) {
    pendingResyncRequested = true;
    return await activeSyncPromise;
  }

  const runOnce = async (): Promise<{ changed: boolean }> => {
    isSyncRunning = true;
    options?.onStatus?.('Scanning library folder...', true);

    try {
      const tree = await nativeBuildFileTree(rootPath);
      if (!tree) {
        options?.onStatus?.('Library scan failed', false);
        return { changed: false };
      }

      const [existingFolders, existingDocs, allSessions] = await Promise.all([
        getFolders(),
        getRecentDocuments(),
        getAllDocumentSessions()
      ]);

      const sessionsById = new Map<string, DocumentSession>();
      const sessionByCanonicalPath = new Map<string, DocumentSession>();
      for (const s of allSessions) {
        sessionsById.set(s.id, s);
        const sKey = canonicalizeFilePath(s.nativeFilePath);
        if (sKey && !sessionByCanonicalPath.has(sKey)) {
          sessionByCanonicalPath.set(sKey, s);
        }
      }

      const folderMapByPath = new Map<string, PDFFolder>();
      for (const f of existingFolders) {
        const key = canonicalizeFilePath(f.path);
        if (key && !folderMapByPath.has(key)) {
          folderMapByPath.set(key, f);
        }
      }

      const {
        keptByCanonicalPath: docMapByPath,
        duplicateIdsToDelete,
        mergedDirtyDocs
      } = deduplicateRecentRecords(existingDocs, sessionsById);

      // Reconcile any orphan `documents` session that points to a canonical path missing from `recent`
      for (const [canonPath, sess] of sessionByCanonicalPath.entries()) {
        if (!docMapByPath.has(canonPath) && sess.nativeFilePath) {
          const recovered: RecentDocItem = {
            id: sess.id,
            name: sess.name.replace(/\.[^/.]+$/, ''),
            filePath: sess.nativeFilePath,
            folderId: null,
            lastOpenedAt: sess.lastModifiedAt || sess.lastSavedAt || sess.createdAt || Date.now(),
            pageCount: sess.pageCount || 1,
            thumbnailDataUrl: '',
            notebook: sess.notebook,
            starred: false
          };
          docMapByPath.set(canonPath, recovered);
        }
      }

      const updatedFolders: PDFFolder[] = [...existingFolders];
      const dirtyDocsMap = new Map<string, RecentDocItem>();
      for (const d of mergedDirtyDocs) {
        dirtyDocsMap.set(d.id, d);
      }
      let foldersChanged = false;

      interface ScannedPdfEntry {
        node: FileNode;
        canonicalPath: string;
        parentFolderId: string | null;
      }
      const unmatchedDiskPdfs: ScannedPdfEntry[] = [];
      const seenCanonicalPaths = new Set<string>();

      const processNode = (node: FileNode, parentFolderId: string | null) => {
        if (node.isDirectory) {
          const folderKey = canonicalizeFilePath(node.path);
          let folder = folderKey ? folderMapByPath.get(folderKey) : undefined;
          if (!folder) {
            const colorIndex = updatedFolders.length % FOLDER_PALETTE.length;
            folder = {
              id: 'folder_' + Math.random().toString(36).substring(2, 11),
              name: node.name,
              color: FOLDER_PALETTE[colorIndex],
              icon: 'folder',
              createdAt: Date.now(),
              parentId: parentFolderId,
              order: updatedFolders.filter(f => f.parentId === parentFolderId).length,
              path: node.path
            };
            updatedFolders.push(folder);
            if (folderKey) folderMapByPath.set(folderKey, folder);
            foldersChanged = true;
          } else {
            if (folder.name !== node.name) {
              folder.name = node.name;
              foldersChanged = true;
            }
            if (folder.parentId !== parentFolderId) {
              folder.parentId = parentFolderId;
              foldersChanged = true;
            }
            if (folder.path !== node.path) {
              folder.path = node.path;
              foldersChanged = true;
            }
          }

          if (node.children && folder) {
            for (const child of node.children) {
              processNode(child, folder.id);
            }
          }
        } else if (node.name.toLowerCase().endsWith('.pdf')) {
          const fileKey = canonicalizeFilePath(node.path);
          if (!fileKey) return;
          seenCanonicalPaths.add(fileKey);
          const doc = docMapByPath.get(fileKey);

          if (!doc) {
            unmatchedDiskPdfs.push({ node, canonicalPath: fileKey, parentFolderId });
          } else {
            let docDirty = false;
            if (doc.folderId !== parentFolderId) {
              doc.folderId = parentFolderId;
              docDirty = true;
            }
            const baseName = node.name.replace(/\.[^/.]+$/, '');
            if (!doc.name || doc.name === node.name) {
              doc.name = baseName;
              docDirty = true;
            }
            if (typeof node.size === 'number' && node.size > 0 && doc.fileSize !== node.size) {
              doc.fileSize = node.size;
              docDirty = true;
            }
            if (doc.filePath !== node.path) {
              doc.filePath = node.path;
              docDirty = true;
            }
            if (docDirty) {
              dirtyDocsMap.set(doc.id, doc);
            }
          }
        }
      };

      // Add the selected library root folder itself as a Category folder,
      // with all its subfolders and PDFs nested inside it.
      processNode(tree, null);

      // Reconcile moved or renamed PDFs within the library root so moving/renaming
      // preserves existing annotations and never spawns duplicate notebook cards.
      if (unmatchedDiskPdfs.length > 0) {
        const missingExistingDocs: Array<{ key: string; doc: RecentDocItem }> = [];
        for (const [canonKey, doc] of docMapByPath.entries()) {
          if (!seenCanonicalPaths.has(canonKey) && isPathInsideRoot(doc.filePath, rootPath) && !doc.trashedAt) {
            missingExistingDocs.push({ key: canonKey, doc });
          }
        }

        const matchedOldKeys = new Set<string>();
        const pathUpdates: Array<Promise<void>> = [];

        const diskByFilename = new Map<string, ScannedPdfEntry[]>();
        for (const entry of unmatchedDiskPdfs) {
          const fname = extractNormalizedFilename(entry.node.path);
          const arr = diskByFilename.get(fname) ?? [];
          arr.push(entry);
          diskByFilename.set(fname, arr);
        }

        for (const entry of unmatchedDiskPdfs) {
          const entryFileName = extractNormalizedFilename(entry.node.path);
          const entrySize = entry.node.size;

          let candidateMatch: { key: string; doc: RecentDocItem } | undefined;

          // 1. Unique normalized filename (+ optional size match) -> likely moved to another subfolder
          const missingWithSameName = missingExistingDocs.filter(
            (m) => !matchedOldKeys.has(m.key) && extractNormalizedFilename(m.doc.filePath || '') === entryFileName
          );
          if (
            missingWithSameName.length === 1 &&
            (diskByFilename.get(entryFileName)?.length ?? 0) === 1 &&
            (!entrySize || !missingWithSameName[0].doc.fileSize || missingWithSameName[0].doc.fileSize === entrySize)
          ) {
            candidateMatch = missingWithSameName[0];
          }

          // 2. Exact unique byte size match inside library -> likely renamed file
          if (!candidateMatch && typeof entrySize === 'number' && entrySize > 0) {
            const diskSameSizeCount = unmatchedDiskPdfs.filter((u) => u.node.size === entrySize).length;
            const missingSameSize = missingExistingDocs.filter(
              (m) => !matchedOldKeys.has(m.key) && m.doc.fileSize === entrySize
            );
            if (diskSameSizeCount === 1 && missingSameSize.length === 1) {
              candidateMatch = missingSameSize[0];
            }
          }

          if (candidateMatch) {
            matchedOldKeys.add(candidateMatch.key);
            const movedDoc = candidateMatch.doc;
            docMapByPath.delete(candidateMatch.key);
            movedDoc.filePath = entry.node.path;
            movedDoc.folderId = entry.parentFolderId;
            movedDoc.name = entry.node.name.replace(/\.[^/.]+$/, '');
            if (typeof entrySize === 'number' && entrySize > 0) {
              movedDoc.fileSize = entrySize;
            }
            docMapByPath.set(entry.canonicalPath, movedDoc);
            dirtyDocsMap.set(movedDoc.id, movedDoc);
            if (sessionsById.has(movedDoc.id)) {
              pathUpdates.push(updateDocumentSessionPath(movedDoc.id, entry.node.path, entry.node.name));
            }
          } else {
            const newDoc: RecentDocItem = {
              id: 'doc_' + Math.random().toString(36).substring(2, 11),
              name: entry.node.name.replace(/\.[^/.]+$/, ''),
              filePath: entry.node.path,
              folderId: entry.parentFolderId,
              lastOpenedAt: Date.now(),
              pageCount: 1,
              thumbnailDataUrl: '',
              starred: false,
              ...(typeof entrySize === 'number' && entrySize > 0 ? { fileSize: entrySize } : {})
            };
            docMapByPath.set(entry.canonicalPath, newDoc);
            dirtyDocsMap.set(newDoc.id, newDoc);
          }
        }

        if (pathUpdates.length > 0) {
          await Promise.all(pathUpdates);
        }
      }

      if (duplicateIdsToDelete.length > 0) {
        await deleteDuplicateRecentIds(duplicateIdsToDelete);
      }
      if (foldersChanged) {
        await saveFolders(updatedFolders);
      }
      const dirtyDocs = Array.from(dirtyDocsMap.values());
      if (dirtyDocs.length > 0) {
        await saveRecentDocumentsBatch(dirtyDocs);
      }

      const changed = foldersChanged || dirtyDocs.length > 0 || duplicateIdsToDelete.length > 0;
      options?.onStatus?.('Library synced successfully', false);
      return { changed };
    } catch (err) {
      console.error('Library synchronization error:', err);
      options?.onStatus?.('Sync failed: ' + (err instanceof Error ? err.message : String(err)), false);
      return { changed: false };
    } finally {
      isSyncRunning = false;
    }
  };

  let overallChanged = false;
  activeSyncPromise = (async () => {
    try {
      do {
        pendingResyncRequested = false;
        const res = await runOnce();
        if (res.changed) overallChanged = true;
      } while (pendingResyncRequested);
      return { changed: overallChanged };
    } finally {
      activeSyncPromise = null;
      pendingResyncRequested = false;
    }
  })();

  return await activeSyncPromise;
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

export function initLibraryWatcherAutoSync(onTriggerSync: () => void): () => void {
  const rootPath = getStoredLibraryFolderPath();
  if (rootPath) {
    void nativeSetLibraryWatcherPath(rootPath);
  }

  const unlisten = onNativeLibraryFsEvent(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      onTriggerSync();
    }, 1500);
  });

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    unlisten();
  };
}
