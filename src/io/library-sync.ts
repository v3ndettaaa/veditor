import { PDFFolder, RecentDocItem } from '../core/types';
import { nativeBuildFileTree, nativeSetLibraryWatcherPath, onNativeLibraryFsEvent, nativeReadFile, FileNode } from './native-fs';
import { getFolders, saveFolders, getRecentDocuments, saveRecentDocument, updateRecentThumbnail, getStorageSafe } from './storage';
import { renderPdfTemplateThumbnail } from './pdf-templates';

const LIBRARY_PATH_STORAGE_KEY = 'veditor_library_folder_path';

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

export function stopBackgroundThumbnailQueue(): void {
  stopThumbnailQueue = true;
}

/**
 * Lazy background thumbnail processor: processes one PDF at a time with yielding
 * to ensure zero UI lag, low CPU, and minimal memory usage.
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

  stopThumbnailQueue = false;
  isThumbnailQueueRunning = true;

  try {
    for (const item of pendingDocs) {
      if (stopThumbnailQueue) break;

      // Yield event loop between files so the UI remains 100% fluid at 60/120fps
      await new Promise(r => setTimeout(r, 70));
      if (stopThumbnailQueue) break;

      try {
        const bytes = await nativeReadFile(item.filePath);
        if (stopThumbnailQueue) break;

        // Skip massive files (> 35MB) in background queue to prevent memory spikes
        if (bytes && bytes.byteLength > 0 && bytes.byteLength <= 35 * 1024 * 1024) {
          const thumb = await renderPdfTemplateThumbnail(bytes, 240);
          if (thumb && !stopThumbnailQueue) {
            await updateRecentThumbnail(item.id, thumb);
            onThumbnailReady?.(item.id, thumb);
          }
        }
      } catch (err) {
        console.warn('Could not generate background thumbnail for:', item.filePath, err);
      }
    }
  } finally {
    isThumbnailQueueRunning = false;
  }
}

/**
 * Lightweight, instant library synchronization:
 * Rapidly indexes directory hierarchy and book records without blocking the UI,
 * then lazily generates book cover thumbnails in the background.
 */
export async function syncLibraryFolder(options?: SyncOptions): Promise<void> {
  const rootPath = getStoredLibraryFolderPath();
  if (!rootPath) return;

  if (isSyncRunning) return;
  isSyncRunning = true;

  options?.onStatus?.('Scanning library folder...', true);

  try {
    const tree = await nativeBuildFileTree(rootPath);
    if (!tree) {
      options?.onStatus?.('Library scan failed', false);
      return;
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
    const updatedDocs: RecentDocItem[] = [...existingDocs];
    const docsNeedingThumbnail: Array<{ id: string; filePath: string }> = [];

    // Pure metadata tree crawl (sub-millisecond speed)
    async function processNode(node: FileNode, parentFolderId: string | null) {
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
        } else {
          if (folder.name !== node.name) {
            folder.name = node.name;
          }
          if (folder.parentId !== parentFolderId) {
            folder.parentId = parentFolderId;
          }
        }

        if (node.children && folder) {
          for (const child of node.children) {
            await processNode(child, folder.id);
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
          updatedDocs.push(doc);
          docMapByPath.set(node.path, doc);
          docsNeedingThumbnail.push({ id: doc.id, filePath: node.path });
        } else {
          if (doc.folderId !== parentFolderId) {
            doc.folderId = parentFolderId;
          }
          const baseName = node.name.replace(/\.[^/.]+$/, '');
          if (!doc.name || doc.name === node.name) {
            doc.name = baseName;
          }
          if (!doc.thumbnailDataUrl) {
            docsNeedingThumbnail.push({ id: doc.id, filePath: node.path });
          }
        }
      }
    }

    if (tree.children) {
      for (const child of tree.children) {
        await processNode(child, null);
      }
    }

    await saveFolders(updatedFolders);
    for (const d of updatedDocs) {
      await saveRecentDocument(d);
    }

    options?.onStatus?.('Library synced successfully', false);

    // Launch lazy background thumbnail generation without blocking import
    if (docsNeedingThumbnail.length > 0) {
      void processBackgroundThumbnails(docsNeedingThumbnail, options?.onThumbnailReady);
    }
  } catch (err) {
    console.error('Library synchronization error:', err);
    options?.onStatus?.('Sync failed: ' + (err instanceof Error ? err.message : String(err)), false);
  } finally {
    isSyncRunning = false;
  }
}

let debounceTimer: any = null;

export function initLibraryWatcherAutoSync(onTriggerSync: () => void): () => void {
  const rootPath = getStoredLibraryFolderPath();
  if (rootPath) {
    void nativeSetLibraryWatcherPath(rootPath);
  }

  const unlisten = onNativeLibraryFsEvent(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      onTriggerSync();
    }, 1500);
  });

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    unlisten();
  };
}
