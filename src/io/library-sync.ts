import { PDFFolder, RecentDocItem } from '../core/types';
import { store } from '../core/store';
import { nativeBuildFileTree, nativeSetLibraryWatcherPath, onNativeLibraryFsEvent, nativeReadFile, FileNode } from './native-fs';
import { getFolders, saveFolders, getRecentDocuments, saveRecentDocumentsBatch, updateRecentThumbnail, getStorageSafe } from './storage';
import { renderPdfTemplateThumbnail } from './pdf-templates';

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

/**
 * Lightweight, instant library synchronization:
 * Rapidly indexes directory hierarchy and book records into IndexedDB
 * without decoding PDFs upfront. Visible covers are decoded lazily on demand
 * by the IntersectionObserver viewport queue.
 */
export async function syncLibraryFolder(options?: SyncOptions): Promise<{ changed: boolean }> {
  const rootPath = getStoredLibraryFolderPath();
  if (!rootPath) return { changed: false };

  if (isSyncRunning) return { changed: false };
  isSyncRunning = true;

  options?.onStatus?.('Scanning library folder...', true);

  try {
    const tree = await nativeBuildFileTree(rootPath);
    if (!tree) {
      options?.onStatus?.('Library scan failed', false);
      return { changed: false };
    }

    const existingFolders = await getFolders();
    const existingDocs = await getRecentDocuments();

    const folderMapByPath = new Map<string, PDFFolder>();
    for (const f of existingFolders) {
      if (f.path) folderMapByPath.set(f.path, f);
    }

    const docMapByPath = new Map<string, RecentDocItem>();
    for (const d of existingDocs) {
      if (d.filePath) docMapByPath.set(d.filePath, d);
    }

    const updatedFolders: PDFFolder[] = [...existingFolders];
    const dirtyDocs: RecentDocItem[] = [];
    let foldersChanged = false;

    const processNode = (node: FileNode, parentFolderId: string | null) => {
      if (node.isDirectory) {
        let folder = folderMapByPath.get(node.path);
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
          folderMapByPath.set(node.path, folder);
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
        }

        if (node.children && folder) {
          for (const child of node.children) {
            processNode(child, folder.id);
          }
        }
      } else if (node.name.toLowerCase().endsWith('.pdf')) {
        let doc = docMapByPath.get(node.path);
        const now = Date.now();

        if (!doc) {
          doc = {
            id: 'doc_' + Math.random().toString(36).substring(2, 11),
            name: node.name.replace(/\.[^/.]+$/, ''),
            filePath: node.path,
            folderId: parentFolderId,
            lastOpenedAt: now,
            pageCount: 1,
            thumbnailDataUrl: '',
            starred: false
          };
          docMapByPath.set(node.path, doc);
          dirtyDocs.push(doc);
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
          if (docDirty) {
            dirtyDocs.push(doc);
          }
        }
      }
    };

    // Add the selected library root folder itself as a Category folder,
    // with all its subfolders and PDFs nested inside it.
    processNode(tree, null);

    if (foldersChanged) {
      await saveFolders(updatedFolders);
    }
    if (dirtyDocs.length > 0) {
      await saveRecentDocumentsBatch(dirtyDocs);
    }

    const changed = foldersChanged || dirtyDocs.length > 0;
    options?.onStatus?.('Library synced successfully', false);
    return { changed };
  } catch (err) {
    console.error('Library synchronization error:', err);
    options?.onStatus?.('Sync failed: ' + (err instanceof Error ? err.message : String(err)), false);
    return { changed: false };
  } finally {
    isSyncRunning = false;
  }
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
