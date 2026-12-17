import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockRecentStore = new Map<string, any>();
let transactionCount = 0;

vi.mock('idb', () => ({
  openDB: async () => ({
    async getAll(storeName: string) {
      if (storeName === 'recent') return Array.from(mockRecentStore.values());
      return [];
    },
    async get(storeName: string, key: string) {
      if (storeName === 'recent') return mockRecentStore.get(key);
      return undefined;
    },
    async put(storeName: string, val: any) {
      if (storeName === 'recent') mockRecentStore.set(val.id, val);
    },
    async clear(storeName: string) {
      if (storeName === 'recent') mockRecentStore.clear();
    },
    transaction(storeName: string, mode?: string) {
      if (mode !== 'readonly') {
        transactionCount++;
      }
      return {
        store: {
          async put(val: any) {
            if (storeName === 'recent') mockRecentStore.set(val.id, val);
          },
          async openCursor() {
            return null;
          }
        },
        done: Promise.resolve()
      };
    }
  })
}));

import {
  getFolders,
  getRecentDocuments,
  saveRecentDocumentsBatch,
  resetFoldersCache
} from '../src/io/storage';
import {
  syncLibraryFolder,
  setStoredLibraryFolderPath,
  getStoredLibraryFolderPath,
  getStoredLibraryFolderPaths,
  addStoredLibraryFolderPath,
  removeStoredLibraryFolderPath,
  setStoredLibraryFolderPaths
} from '../src/io/library-sync';

describe('Batched Library Storage & Root Category Sync', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    mockRecentStore.clear();
    transactionCount = 0;
    resetFoldersCache();

    const memStorage = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
        removeItem: (k: string) => { memStorage.delete(k); }
      },
      __VEDITOR_ELECTRON__: {
        isElectron: true,
        platform: 'linux',
        setLibraryPath: async () => ({ ok: true }),
        setLibraryPaths: async () => ({ ok: true }),
        buildFileTree: async (rootPath: string) => ({
          id: rootPath,
          name: rootPath.split('/').filter(Boolean).pop() || 'Folder',
          path: rootPath,
          isDirectory: true,
          children: [
            {
              id: `${rootPath}/root-book.pdf`,
              name: 'root-book.pdf',
              path: `${rootPath}/root-book.pdf`,
              isDirectory: false
            },
            {
              id: `${rootPath}/Physics`,
              name: 'Physics',
              path: `${rootPath}/Physics`,
              isDirectory: true,
              children: [
                {
                  id: `${rootPath}/Physics/mechanics.pdf`,
                  name: 'mechanics.pdf',
                  path: `${rootPath}/Physics/mechanics.pdf`,
                  isDirectory: false
                }
              ]
            }
          ]
        })
      }
    };
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('persists multiple recent documents in a single IndexedDB transaction', async () => {
    await saveRecentDocumentsBatch([
      { id: 'batch-1', name: 'Algebra', pageCount: 12, lastOpenedAt: 1000, folderId: 'cat-1' },
      { id: 'batch-2', name: 'Calculus', pageCount: 24, lastOpenedAt: 2000, folderId: 'cat-1' },
      { id: 'batch-3', name: 'Geometry', pageCount: 18, lastOpenedAt: 3000, folderId: 'cat-2' }
    ]);

    expect(transactionCount).toBe(1);
    const docs = await getRecentDocuments();
    expect(docs.map(d => d.id).sort()).toEqual(['batch-1', 'batch-2', 'batch-3']);
  });

  it('adds the selected library folder itself into Categories with all subfolders and books nested inside', async () => {
    await setStoredLibraryFolderPath('/home/user/MyBooks');
    const result = await syncLibraryFolder();
    expect(result.changed).toBe(true);
    expect(transactionCount).toBe(1);

    const folders = await getFolders();
    const rootCat = folders.find(f => f.path === '/home/user/MyBooks');
    const subCat = folders.find(f => f.path === '/home/user/MyBooks/Physics');
    expect(rootCat).toBeDefined();
    expect(rootCat?.name).toBe('MyBooks');
    expect(rootCat?.parentId ?? null).toBeNull();
    expect(subCat).toBeDefined();
    expect(subCat?.parentId).toBe(rootCat?.id);

    const docs = await getRecentDocuments();
    const rootDoc = docs.find(d => d.filePath === '/home/user/MyBooks/root-book.pdf');
    const nestedDoc = docs.find(d => d.filePath === '/home/user/MyBooks/Physics/mechanics.pdf');
    expect(rootDoc?.folderId).toBe(rootCat?.id);
    expect(nestedDoc?.folderId).toBe(subCat?.id);

    await setStoredLibraryFolderPath(null);
    expect(getStoredLibraryFolderPath()).toBeNull();
  });

  it('supports adding, syncing, and removing multiple library folders simultaneously', async () => {
    const first = await addStoredLibraryFolderPath('/home/user/MyBooks');
    expect(first.added).toBe(true);
    expect(first.paths).toEqual(['/home/user/MyBooks']);

    const dup = await addStoredLibraryFolderPath('/home/user/MyBooks');
    expect(dup.added).toBe(false);

    const second = await addStoredLibraryFolderPath('/home/user/CourseNotes');
    expect(second.added).toBe(true);
    expect(second.paths).toEqual(['/home/user/MyBooks', '/home/user/CourseNotes']);

    const res = await syncLibraryFolder();
    expect(res.changed).toBe(true);

    const folders = await getFolders();
    const catA = folders.find(f => f.path === '/home/user/MyBooks');
    const catB = folders.find(f => f.path === '/home/user/CourseNotes');
    expect(catA?.name).toBe('MyBooks');
    expect(catB?.name).toBe('CourseNotes');

    const docs = await getRecentDocuments();
    expect(docs.some(d => d.filePath === '/home/user/MyBooks/root-book.pdf')).toBe(true);
    expect(docs.some(d => d.filePath === '/home/user/CourseNotes/root-book.pdf')).toBe(true);

    const afterRemove = await removeStoredLibraryFolderPath('/home/user/MyBooks');
    expect(afterRemove).toEqual(['/home/user/CourseNotes']);
    expect(getStoredLibraryFolderPaths()).toEqual(['/home/user/CourseNotes']);
    expect(getStoredLibraryFolderPath()).toBe('/home/user/CourseNotes');

    await setStoredLibraryFolderPaths([]);
    expect(getStoredLibraryFolderPaths()).toEqual([]);
  });
});
