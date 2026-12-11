import { PDFFolder, RecentDocItem } from '../core/types';
import { store } from '../core/store';
import { nativeBuildFileTree, nativeSetLibraryWatcherPath, onNativeLibraryFsEvent, nativeReadFile, FileNode } from './native-fs';
import { getFolders, saveFolders, getRecentDocuments, saveRecentDocument, updateRecentThumbnail, getStorageSafe } from './storage';
import { renderPdfTemplateThumbnail } from './pdf-templates';

const LIBRARY_PATH_STORAGE_KEY = 'veditor_library_folder_path';
const MAX_THUMBNAIL_BYTES = 20 * 1024 * 1024;
const MAX_THUMBNAILS_PER_BATCH = 16;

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
  onThumbnailReady?: (docId: string, thumbnailDataUrl: string) => void;
}

let isSyncRunning = false;
let stopThumbnailQueue = false;
let isThumbnailQueueRunning = false;
const failedThumbnailPaths = new Set<string>();

export function stopBackgroundThumbnailQueue(): void {
  stopThumbnailQueue = true;
}

export function isLibrarySyncRunning(): boolean {
  return isSyncRunning;
}

function yieldForIdle(delayMs: number): Promise<void> {
  return new Promise(resolve => {
    window.setTimeout(() => {
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === 'function') {
        ric(() => resolve(), { timeout: 600 });
      } else {
        resolve();
      }
    }, delayMs);
  });
}

/**
 * Lazy background thumbnail processor: processes one PDF at a time during idle
 * frames, stops immediately when a document is opened, and caps per-run work.
 */
async function processBackgroundThumbnails(
  pendingDocs: Array<{ id: string; filePath: string }>,
  onThumbnailReady?: (docId: string, thumb: string) => void
): Promise<void> {
  if (isThumbnailQueueRunning) {
    stopThumbnailQueue = true;
    while (isThumbnailQueueRunning) {
      await new Promise(r => setTimeout(r, 40));
    }
  }

  if (store.activeDocument !== null) return;

  stopThumbnailQueue = false;
  isThumbnailQueueRunning = true;

  try {
    let processed = 0;
    for (const item of pendingDocs) {
      if (stopThumbnailQueue || store.activeDocument !== null) break;
      if (failedThumbnailPaths.has(item.filePath)) continue;
      if (processed >= MAX_THUMBNAILS_PER_BATCH) break;

      await yieldForIdle(250);
      if (stopThumbnailQueue || store.activeDocument !== null) break;

      try {
        const bytes = await nativeReadFile(item.filePath);
        if (stopThumbnailQueue || store.activeDocument !== null) break;

        if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_THUMBNAIL_BYTES) {
          failedThumbnailPaths.add(item.filePath);
          continue;
        }

        const thumb = await renderPdfTemplateThumbnail(bytes, 240);
        if (thumb && !stopThumbnailQueue) {
          await updateRecentThumbnail(item.id, thumb);
          onThumbnailReady?.(item.id, thumb);
        }
        processed++;
      } catch (err) {
        failedThumbnailPaths.add(item.filePath);
        console.warn('Could not generate background thumbnail for:', item.filePath, err);
      }
    }
  } finally {
    isThumbnailQueueRunning = false;
  }
}

/**
 * Lightweight, incremental library synchronization:
 * Only persists folders and documents that actually changed, and lazily generates
 * cover thumbnails while idle on the landing page.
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
    const docsNeedingThumbnail: Array<{ id: string; filePath: string }> = [];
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
          if (!failedThumbnailPaths.has(node.path)) {
            docsNeedingThumbnail.push({ id: doc.id, filePath: node.path });
          }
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
          if (!doc.thumbnailDataUrl && !failedThumbnailPaths.has(node.path)) {
            docsNeedingThumbnail.push({ id: doc.id, filePath: node.path });
          }
        }
      }
    };

    if (tree.children) {
      for (const child of tree.children) {
        processNode(child, null);
      }
    }

    if (foldersChanged) {
      await saveFolders(updatedFolders);
    }
    for (const d of dirtyDocs) {
      await saveRecentDocument(d);
    }

    const changed = foldersChanged || dirtyDocs.length > 0;
    options?.onStatus?.('Library synced successfully', false);

    if (docsNeedingThumbnail.length > 0 && store.activeDocument === null) {
      void processBackgroundThumbnails(docsNeedingThumbnail, options?.onThumbnailReady);
    }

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
