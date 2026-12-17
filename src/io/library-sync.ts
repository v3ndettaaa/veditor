import { DocumentSession, PDFFolder, RecentDocItem } from '../core/types';
import { deduplicateRecentRecords } from './library-identity';
export { deduplicateRecentRecords } from './library-identity';
import { originalRevision, pdfRevision } from './pdf-revision';
import { store } from '../core/store';
import { nativeBuildFileTree, nativeSetLibraryWatcherPaths, onNativeLibraryFsEvent, nativeReadFile, FileNode } from './native-fs';
import {
  getFolders,
  saveFolders,
  getRecentDocuments,
  getAllDocumentSessions,
  getDocumentSession,
  saveRecentDocumentsBatch,
  deleteDuplicateRecentIds,
  updateDocumentSessionPath,
  updateRecentThumbnail,
  getStorageSafe
} from './storage';
import { renderLibraryPreview } from './library-preview';
import { createSaveCheckpoint } from './save-scheduling';
import { canonicalizeFilePath, extractNormalizedFilename, isPathInsideRoot } from '../utils/path';

const LIBRARY_PATH_STORAGE_KEY = 'veditor_library_folder_path';
const LIBRARY_PATHS_STORAGE_KEY = 'veditor_library_folder_paths';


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

function collapseNestedFolderPaths(paths: string[]): string[] {
  const unique: Array<{ raw: string; canon: string }> = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const canon = canonicalizeFilePath(trimmed) || trimmed;
    if (seen.has(canon)) continue;
    seen.add(canon);
    unique.push({ raw: trimmed, canon });
  }
  return unique
    .filter((entry) =>
      !unique.some((other) => other.canon !== entry.canon && isPathInsideRoot(entry.canon, other.canon))
    )
    .map((entry) => entry.raw);
}

const failedLibraryCanonicalPaths = new Set<string>();

export function getFailedLibraryFolderPaths(): ReadonlySet<string> {
  return failedLibraryCanonicalPaths;
}

export function getStoredLibraryFolderPaths(): string[] {
  const storage = getStorageSafe();
  if (!storage) return [];
  const rawList = storage.getItem(LIBRARY_PATHS_STORAGE_KEY);
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        return collapseNestedFolderPaths(parsed.filter((item): item is string => typeof item === 'string'));
      }
    } catch {
      // Fall back to legacy single-folder key if corrupted.
    }
  }
  const legacy = storage.getItem(LIBRARY_PATH_STORAGE_KEY);
  return legacy ? collapseNestedFolderPaths([legacy]) : [];
}

export function getStoredLibraryFolderPath(): string | null {
  return getStoredLibraryFolderPaths()[0] ?? null;
}

export async function setStoredLibraryFolderPaths(paths: string[]): Promise<boolean> {
  const uniquePaths = collapseNestedFolderPaths(paths);
  if (uniquePaths.length === 0) {
    stopBackgroundThumbnailQueue();
    failedThumbnailPaths.clear();
    failedLibraryCanonicalPaths.clear();
  } else {
    const activeCanons = new Set(uniquePaths.map((p) => canonicalizeFilePath(p) || p));
    for (const canon of Array.from(failedLibraryCanonicalPaths)) {
      if (!activeCanons.has(canon)) {
        failedLibraryCanonicalPaths.delete(canon);
      }
    }
  }
  const storage = getStorageSafe();
  if (storage) {
    if (uniquePaths.length > 0) {
      storage.setItem(LIBRARY_PATHS_STORAGE_KEY, JSON.stringify(uniquePaths));
      storage.setItem(LIBRARY_PATH_STORAGE_KEY, uniquePaths[0]);
    } else {
      storage.removeItem(LIBRARY_PATHS_STORAGE_KEY);
      storage.removeItem(LIBRARY_PATH_STORAGE_KEY);
    }
  }
  await nativeSetLibraryWatcherPaths(uniquePaths);
  return true;
}

export type AddLibraryFolderStatus = 'added' | 'duplicate' | 'covered-by-parent' | 'replaced-children';

export async function addStoredLibraryFolderPath(path: string): Promise<{
  added: boolean;
  paths: string[];
  status: AddLibraryFolderStatus;
  coveredBy?: string;
  replacedPaths?: string[];
}> {
  const trimmed = path.trim();
  const current = getStoredLibraryFolderPaths();
  if (!trimmed) {
    return { added: false, paths: current, status: 'duplicate' };
  }
  const key = canonicalizeFilePath(trimmed) || trimmed;
  const exactMatch = current.find((p) => (canonicalizeFilePath(p) || p) === key);
  if (exactMatch) {
    return { added: false, paths: current, status: 'duplicate' };
  }
  const coveringParent = current.find((p) => isPathInsideRoot(trimmed, p));
  if (coveringParent) {
    return {
      added: false,
      paths: current,
      status: 'covered-by-parent',
      coveredBy: coveringParent
    };
  }
  const coveredChildren = current.filter((p) => isPathInsideRoot(p, trimmed));
  const next = coveredChildren.length > 0
    ? [...current.filter((p) => !isPathInsideRoot(p, trimmed)), trimmed]
    : [...current, trimmed];
  await setStoredLibraryFolderPaths(next);
  if (coveredChildren.length > 0) {
    return {
      added: true,
      paths: next,
      status: 'replaced-children',
      replacedPaths: coveredChildren
    };
  }
  return { added: true, paths: next, status: 'added' };
}

function cancelThumbnailsForRoot(rootPath: string): void {
  if (activeCover && isPathInsideRoot(activeCover.job.filePath, rootPath)) {
    activeCover.controller.abort();
  }
  for (const [docId, job] of Array.from(visibleThumbQueue.entries())) {
    if (isPathInsideRoot(job.filePath, rootPath)) {
      visibleThumbQueue.delete(docId);
    }
  }
  for (const fp of Array.from(failedThumbnailPaths)) {
    if (isPathInsideRoot(fp, rootPath)) {
      failedThumbnailPaths.delete(fp);
    }
  }
}

export async function removeStoredLibraryFolderPath(path: string): Promise<string[]> {
  const key = canonicalizeFilePath(path) || path.trim();
  const next = getStoredLibraryFolderPaths().filter(p => (canonicalizeFilePath(p) || p) !== key);
  cancelThumbnailsForRoot(path);
  failedLibraryCanonicalPaths.delete(key);
  await setStoredLibraryFolderPaths(next);
  return next;
}

export async function setStoredLibraryFolderPath(path: string | null): Promise<boolean> {
  return await setStoredLibraryFolderPaths(path ? [path] : []);
}

export interface SyncOptions {
  onStatus?: (statusText: string, syncing: boolean) => void;
}

interface VisibleThumbJob {
  docId: string;
  filePath: string;
  onReady: (docId: string, thumb: string) => void;
}

export interface SyncLibraryResult {
  changed: boolean;
  failedPaths: string[];
  error?: string;
}

let isSyncRunning = false;
let activeSyncPromise: Promise<SyncLibraryResult> | null = null;
let pendingResyncRequested = false;
let activeCover: { job: VisibleThumbJob; controller: AbortController } | undefined;
let isThumbnailQueueRunning = false;
let isScrollPaused = false;
const failedThumbnailPaths = new Set<string>();
const visibleThumbQueue = new Map<string, VisibleThumbJob>();

export function stopBackgroundThumbnailQueue(): void {
  activeCover?.controller.abort();
  visibleThumbQueue.clear();
}

export function isLibrarySyncRunning(): boolean {
  return isSyncRunning;
}

export function setThumbnailScrollPaused(paused: boolean): void {
  isScrollPaused = paused;
  if (paused && activeCover && !activeCover.controller.signal.aborted) {
    visibleThumbQueue.set(activeCover.job.docId, activeCover.job);
    activeCover.controller.abort();
  }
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
  if (activeCover?.job.docId === docId && !activeCover.controller.signal.aborted) return;
  visibleThumbQueue.set(docId, { docId, filePath, onReady });
  if (!isThumbnailQueueRunning && !isScrollPaused) {
    void drainVisibleThumbnailQueue();
  }
}

export function dequeueHiddenThumbnail(docId: string): void {
  if (activeCover?.job.docId === docId) activeCover.controller.abort();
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

// Keep queued jobs cancelable until the idle callback actually runs. A new
// shelf may enqueue work while the previous cover is still shutting down.
async function drainVisibleThumbnailQueue(): Promise<void> {
  if (isThumbnailQueueRunning || isScrollPaused) return;
  isThumbnailQueueRunning = true;
  try {
    while (visibleThumbQueue.size && !isScrollPaused) {
      await yieldFrameAndIdle(0);
      if (isScrollPaused) break;
      if (store.activeDocument || getStoredLibraryFolderPaths().length === 0) {
        stopBackgroundThumbnailQueue();
        break;
      }
      const job = visibleThumbQueue.values().next().value;
      if (!job) break;
      visibleThumbQueue.delete(job.docId);
      const controller = new AbortController();
      const { signal } = controller;
      activeCover = { job, controller };
      try {
        const thumb = await renderLibraryPreview(job.filePath, signal);
        if (signal.aborted || store.activeDocument) continue;
        if (!thumb) {
          failedThumbnailPaths.add(job.filePath);
          continue;
        }
        await updateRecentThumbnail(job.docId, thumb);
        if (!signal.aborted && !store.activeDocument) job.onReady(job.docId, thumb);
      } catch (err) {
        if (!signal.aborted) {
          failedThumbnailPaths.add(job.filePath);
          console.warn('Could not generate cover thumbnail:', job.filePath, err);
        }
      } finally {
        activeCover = undefined;
      }
    }
  } finally {
    isThumbnailQueueRunning = false;
  }
}

/**
 * Lightweight, instant, idempotent library synchronization:
 * Uses canonical path identity, collapses any pre-existing duplicate entries,
 * relinks moved/renamed PDFs inside the library root, and coalesces
 * concurrent sync calls cleanly so repeated scans never create duplicates.
 */
export async function syncLibraryFolder(options?: SyncOptions): Promise<SyncLibraryResult> {
  const rootPaths = getStoredLibraryFolderPaths();
  if (rootPaths.length === 0) return { changed: false, failedPaths: [] };

  if (activeSyncPromise) {
    pendingResyncRequested = true;
    return await activeSyncPromise;
  }

  const runOnce = async (): Promise<SyncLibraryResult> => {
    isSyncRunning = true;
    options?.onStatus?.('Scanning library folders...', true);

    try {
      const trees = await Promise.all(rootPaths.map(async (rootPath) => ({
        rootPath,
        tree: await nativeBuildFileTree(rootPath)
      })));
      const scannedRoots: Array<{ rootPath: string; tree: FileNode }> = [];
      const failedPaths: string[] = [];
      for (const item of trees) {
        const canon = canonicalizeFilePath(item.rootPath) || item.rootPath;
        if (item.tree) {
          failedLibraryCanonicalPaths.delete(canon);
          scannedRoots.push({ rootPath: item.rootPath, tree: item.tree });
        } else {
          failedLibraryCanonicalPaths.add(canon);
          failedPaths.push(item.rootPath);
        }
      }
      if (scannedRoots.length === 0) {
        options?.onStatus?.('Library scan failed', false);
        return { changed: false, failedPaths, error: 'Library scan failed' };
      }

      const [existingFolders, existingDocs, allSessions] = await Promise.all([
        getFolders(),
        getRecentDocuments(),
        getAllDocumentSessions({ metadataOnly: true })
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

      const dirtyDocsMap = new Map<string, RecentDocItem>();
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
          dirtyDocsMap.set(sess.id, recovered);
        }
      }

      const updatedFolders: PDFFolder[] = [...existingFolders];
      const siblingCounts = new Map<string | null, number>();
      function adjustSiblings(parent: string | null, delta: number) {
        siblingCounts.set(parent, (siblingCounts.get(parent) ?? 0) + delta);
      }
      for (const folder of existingFolders) adjustSiblings(folder.parentId ?? null, 1);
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
      const seenFolderCanonicalPaths = new Set<string>();

      const checkpoint = createSaveCheckpoint();
      let visited = 0;
      const processNode = async (node: FileNode, parentFolderId: string | null): Promise<void> => {
        if (++visited % 128 === 0) await checkpoint();
        if (node.isDirectory) {
          const folderKey = canonicalizeFilePath(node.path);
          if (folderKey) seenFolderCanonicalPaths.add(folderKey);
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
              order: siblingCounts.get(parentFolderId) ?? 0,
              path: node.path
            };
            adjustSiblings(parentFolderId, 1);
            updatedFolders.push(folder);
            if (folderKey) folderMapByPath.set(folderKey, folder);
            foldersChanged = true;
          } else {
            if (folder.name !== node.name) {
              folder.name = node.name;
              foldersChanged = true;
            }
            if (folder.parentId !== parentFolderId) {
              adjustSiblings(folder.parentId ?? null, -1);
              adjustSiblings(parentFolderId, 1);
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
              await processNode(child, folder.id);
            }
          }
        } else if (node.name.toLowerCase().endsWith('.pdf')) {
          const fileKey = canonicalizeFilePath(node.path);
          if (!fileKey || seenCanonicalPaths.has(fileKey)) return;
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

      // Add each selected library root folder itself as a Category folder,
      // with all its subfolders and PDFs nested inside it.
      for (const { tree } of scannedRoots) {
        await processNode(tree, null);
      }

      // Reconcile moved or renamed PDFs within the library roots so moving/renaming
      // preserves existing annotations and never spawns duplicate notebook cards.
      if (unmatchedDiskPdfs.length > 0) {
        type Missing = { key: string; doc: RecentDocItem };
        const missingByName = new Map<string, Set<Missing>>();
        const missingBySize = new Map<number, Set<Missing>>();
        for (const [key, doc] of docMapByPath) {
          const inAnyRoot = scannedRoots.some(({ rootPath }) => isPathInsideRoot(doc.filePath, rootPath));
          if (seenCanonicalPaths.has(key) || !inAnyRoot || doc.trashedAt) continue;
          const item = { key, doc };
          const name = extractNormalizedFilename(doc.filePath || '');
          const names = missingByName.get(name) ?? new Set<Missing>();
          missingByName.set(name, names.add(item));
          if (doc.fileSize) {
            const sizes = missingBySize.get(doc.fileSize) ?? new Set<Missing>();
            missingBySize.set(doc.fileSize, sizes.add(item));
          }
        }

        const pathUpdates: Array<Promise<void>> = [];
        const diskNames = new Map<string, number>();
        const diskSizes = new Map<number, number>();
        for (const { node } of unmatchedDiskPdfs) {
          const name = extractNormalizedFilename(node.path);
          diskNames.set(name, (diskNames.get(name) ?? 0) + 1);
          if (node.size) diskSizes.set(node.size, (diskSizes.get(node.size) ?? 0) + 1);
        }

        for (const entry of unmatchedDiskPdfs) {
          if (++visited % 128 === 0) await checkpoint();
          const entryFileName = extractNormalizedFilename(entry.node.path);
          const entrySize = entry.node.size;

          let candidateMatch: Missing | undefined;
          const names = missingByName.get(entryFileName);
          if (names?.size === 1 && diskNames.get(entryFileName) === 1) {
            const match = names.values().next().value!;
            if (!entrySize || !match.doc.fileSize || match.doc.fileSize === entrySize) candidateMatch = match;
          }
          if (!candidateMatch && entrySize && entrySize > 0 && diskSizes.get(entrySize) === 1) {
            const sizes = missingBySize.get(entrySize);
            if (sizes?.size === 1) candidateMatch = sizes.values().next().value;
          }

          // A filename or byte count alone cannot identify an annotated PDF.
          if (candidateMatch && sessionsById.has(candidateMatch.doc.id)) {
            const prior = sessionsById.get(candidateMatch.doc.id)!;
            // Only hydrate a large PDF for a legacy move candidate without a saved hash.
            const source = prior.diskRevision ? prior : await getDocumentSession(prior.id);
            const previous = source && await originalRevision(source);
            const bytes = previous && await nativeReadFile(entry.node.path);
            if (!bytes || await pdfRevision(bytes) !== previous) candidateMatch = undefined;
          }
          if (candidateMatch) {
            const movedDoc = candidateMatch.doc;
            missingByName.get(extractNormalizedFilename(movedDoc.filePath || ''))?.delete(candidateMatch);
            if (movedDoc.fileSize) missingBySize.get(movedDoc.fileSize)?.delete(candidateMatch);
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

      // Safely remove ghost cards for deleted unannotated PDFs inside successfully scanned roots,
      // while preserving anything starred, trashed, annotated (with a saved session), notebook, or open.
      const staleIdsToDelete: string[] = [];
      for (const [key, doc] of Array.from(docMapByPath.entries())) {
        if (seenCanonicalPaths.has(key)) continue;
        const inScannedRoot = scannedRoots.some(({ rootPath }) => isPathInsideRoot(doc.filePath, rootPath));
        if (!inScannedRoot) continue;
        if (
          sessionsById.has(doc.id) ||
          doc.starred ||
          doc.trashedAt ||
          doc.notebook ||
          store.openDocuments.has(doc.id)
        ) {
          continue;
        }
        staleIdsToDelete.push(doc.id);
        docMapByPath.delete(key);
        dirtyDocsMap.delete(doc.id);
      }

      const allIdsToDelete = duplicateIdsToDelete.concat(staleIdsToDelete);
      if (allIdsToDelete.length > 0) {
        await deleteDuplicateRecentIds(allIdsToDelete);
      }

      // Prune deleted empty subfolders strictly inside successfully scanned roots.
      const deletedIdSet = new Set(allIdsToDelete);
      const referencedFolderIds = new Set<string>();
      for (const doc of docMapByPath.values()) {
        if (doc.folderId) referencedFolderIds.add(doc.folderId);
      }
      for (const doc of existingDocs) {
        if (deletedIdSet.has(doc.id)) continue;
        if (doc.folderId) referencedFolderIds.add(doc.folderId);
      }
      const scannedRootCanons = scannedRoots.map(({ rootPath }) => canonicalizeFilePath(rootPath) || rootPath);
      let prunedAnyFolder = false;
      do {
        prunedAnyFolder = false;
        const parentIdsInUse = new Set<string>();
        for (const f of updatedFolders) {
          if (f.parentId) parentIdsInUse.add(f.parentId);
        }
        for (let i = updatedFolders.length - 1; i >= 0; i--) {
          const folder = updatedFolders[i];
          if (!folder.path) continue;
          const folderKey = canonicalizeFilePath(folder.path);
          if (!folderKey || seenFolderCanonicalPaths.has(folderKey)) continue;
          const strictlyInsideScannedRoot = scannedRootCanons.some(
            (rootCanon) => folderKey !== rootCanon && isPathInsideRoot(folderKey, rootCanon)
          );
          if (!strictlyInsideScannedRoot) continue;
          if (referencedFolderIds.has(folder.id) || parentIdsInUse.has(folder.id)) continue;
          updatedFolders.splice(i, 1);
          prunedAnyFolder = true;
          foldersChanged = true;
        }
      } while (prunedAnyFolder);

      if (foldersChanged) {
        await saveFolders(updatedFolders);
      }
      const dirtyDocs = Array.from(dirtyDocsMap.values());
      if (dirtyDocs.length > 0) {
        // Yield between transactions without leaving a live IDB transaction idle.
        for (let start = 0; start < dirtyDocs.length; start += 256) {
          await saveRecentDocumentsBatch(dirtyDocs.slice(start, start + 256));
          await checkpoint();
        }
      }

      const changed = foldersChanged || dirtyDocs.length > 0 || allIdsToDelete.length > 0;
      options?.onStatus?.(
        failedPaths.length > 0 ? 'Library synced with unavailable folder(s)' : 'Library synced successfully',
        false
      );
      return { changed, failedPaths };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('Library synchronization error:', err);
      options?.onStatus?.('Sync failed: ' + errorMsg, false);
      return { changed: false, failedPaths: [...rootPaths], error: errorMsg };
    } finally {
      isSyncRunning = false;
    }
  };

  let overallChanged = false;
  let lastResult: SyncLibraryResult = { changed: false, failedPaths: [] };
  activeSyncPromise = (async () => {
    try {
      do {
        pendingResyncRequested = false;
        const res = await runOnce();
        if (res.changed) overallChanged = true;
        lastResult = {
          changed: overallChanged,
          failedPaths: res.failedPaths,
          ...(res.error ? { error: res.error } : {})
        };
      } while (pendingResyncRequested);
      return lastResult;
    } finally {
      activeSyncPromise = null;
      pendingResyncRequested = false;
    }
  })();

  return await activeSyncPromise;
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

export function initLibraryWatcherAutoSync(onTriggerSync: () => void): () => void {
  const rootPaths = getStoredLibraryFolderPaths();
  if (rootPaths.length > 0) {
    void nativeSetLibraryWatcherPaths(rootPaths);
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
