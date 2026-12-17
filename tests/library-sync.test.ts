import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockRecentStore = new Map<string, any>();
const mockDocumentStore = new Map<string, any>();
const mockHandleStore = new Map<string, any>();
let transactionCount = 0;

function getMockStore(name: string): Map<string, any> {
  if (name === 'documents') return mockDocumentStore;
  if (name === 'fileHandles') return mockHandleStore;
  return mockRecentStore;
}

vi.mock('idb', () => ({
  openDB: async () => ({
    async getAll(storeName: string) {
      return Array.from(getMockStore(storeName).values());
    },
    async get(storeName: string, key: string) {
      return getMockStore(storeName).get(key);
    },
    async put(storeName: string, val: any) {
      getMockStore(storeName).set(val.id, val);
    },
    async clear(storeName: string) {
      getMockStore(storeName).clear();
    },
    transaction(storeName: string | string[], mode?: string) {
      if (mode !== 'readonly') {
        transactionCount++;
      }
      const makeObjectStore = (name: string) => ({
        async get(key: string) {
          return getMockStore(name).get(key);
        },
        async put(val: any) {
          getMockStore(name).set(val.id, val);
        },
        async delete(key: string) {
          getMockStore(name).delete(key);
        },
        async openCursor() {
          const values = Array.from(getMockStore(name).values());
          let index = 0;
          const nextCursor = async (): Promise<any> => {
            if (index >= values.length) return null;
            const value = values[index++];
            return { value, continue: nextCursor };
          };
          return await nextCursor();
        }
      });
      const defaultName = Array.isArray(storeName) ? storeName[0] : storeName;
      return {
        store: makeObjectStore(defaultName),
        objectStore: (name: string) => makeObjectStore(name),
        done: Promise.resolve()
      };
    }
  })
}));

import {
  getFolders,
  getRecentDocuments,
  saveDocumentSession,
  saveRecentDocumentsBatch,
  toggleStarRecentDocument,
  resetFoldersCache
} from '../src/io/storage';
import {
  syncLibraryFolder,
  setStoredLibraryFolderPath,
  getStoredLibraryFolderPath,
  getStoredLibraryFolderPaths,
  getFailedLibraryFolderPaths,
  addStoredLibraryFolderPath,
  removeStoredLibraryFolderPath,
  setStoredLibraryFolderPaths
} from '../src/io/library-sync';

describe('Batched Library Storage & Root Category Sync', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;

  beforeEach(() => {
    mockRecentStore.clear();
    mockDocumentStore.clear();
    mockHandleStore.clear();
    transactionCount = 0;
    resetFoldersCache();
    (globalThis as Record<string, unknown>).indexedDB = {};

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
    if (originalIndexedDb === undefined) {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    } else {
      (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDb;
    }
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

  it('prevents overlapping parent/child library paths cleanly', async () => {
    const parentAdd = await addStoredLibraryFolderPath('/home/user/Books');
    expect(parentAdd.added).toBe(true);
    expect(parentAdd.status).toBe('added');

    const childAdd = await addStoredLibraryFolderPath('/home/user/Books/Physics');
    expect(childAdd.added).toBe(false);
    expect(childAdd.status).toBe('covered-by-parent');
    expect(childAdd.coveredBy).toBe('/home/user/Books');
    expect(getStoredLibraryFolderPaths()).toEqual(['/home/user/Books']);

    await setStoredLibraryFolderPaths(['/home/user/Library/Math', '/home/user/Notes']);
    expect(getStoredLibraryFolderPaths()).toEqual(['/home/user/Library/Math', '/home/user/Notes']);

    const upgradeParent = await addStoredLibraryFolderPath('/home/user/Library');
    expect(upgradeParent.added).toBe(true);
    expect(upgradeParent.status).toBe('replaced-children');
    expect(upgradeParent.replacedPaths).toEqual(['/home/user/Library/Math']);
    expect(getStoredLibraryFolderPaths()).toEqual(['/home/user/Notes', '/home/user/Library']);

    await setStoredLibraryFolderPaths([]);
  });

  it('tracks unavailable folders on sync failure and clears them once restored or disconnected', async () => {
    let available = false;
    (window as any).__VEDITOR_ELECTRON__.buildFileTree = async (rootPath: string) => {
      if (rootPath === '/mnt/external' && !available) return null;
      return {
        id: rootPath,
        name: rootPath.split('/').filter(Boolean).pop() || 'Folder',
        path: rootPath,
        isDirectory: true,
        children: []
      };
    };

    await setStoredLibraryFolderPaths(['/mnt/external', '/home/user/Local']);
    const partialRes = await syncLibraryFolder();
    expect(partialRes.failedPaths).toEqual(['/mnt/external']);
    expect(getFailedLibraryFolderPaths().has('/mnt/external')).toBe(true);
    expect(getFailedLibraryFolderPaths().has('/home/user/Local')).toBe(false);

    available = true;
    const recoveredRes = await syncLibraryFolder();
    expect(recoveredRes.failedPaths).toEqual([]);
    expect(getFailedLibraryFolderPaths().size).toBe(0);

    await setStoredLibraryFolderPaths([]);
  });

  it('prunes deleted unannotated disk PDFs and empty deleted subfolders while preserving starred and annotated docs', async () => {
    let includeDeleted = true;
    (window as any).__VEDITOR_ELECTRON__.buildFileTree = async (rootPath: string) => ({
      id: rootPath,
      name: 'Books',
      path: rootPath,
      isDirectory: true,
      children: [
        {
          id: `${rootPath}/keep.pdf`,
          name: 'keep.pdf',
          path: `${rootPath}/keep.pdf`,
          isDirectory: false,
          size: 100
        },
        ...(includeDeleted
          ? [
              {
                id: `${rootPath}/TempDir`,
                name: 'TempDir',
                path: `${rootPath}/TempDir`,
                isDirectory: true,
                children: [
                  {
                    id: `${rootPath}/TempDir/ephemeral.pdf`,
                    name: 'ephemeral.pdf',
                    path: `${rootPath}/TempDir/ephemeral.pdf`,
                    isDirectory: false,
                    size: 200
                  },
                  {
                    id: `${rootPath}/TempDir/starred.pdf`,
                    name: 'starred.pdf',
                    path: `${rootPath}/TempDir/starred.pdf`,
                    isDirectory: false,
                    size: 300
                  },
                  {
                    id: `${rootPath}/TempDir/annotated.pdf`,
                    name: 'annotated.pdf',
                    path: `${rootPath}/TempDir/annotated.pdf`,
                    isDirectory: false,
                    size: 400
                  }
                ]
              },
              {
                id: `${rootPath}/EmptySoon`,
                name: 'EmptySoon',
                path: `${rootPath}/EmptySoon`,
                isDirectory: true,
                children: [
                  {
                    id: `${rootPath}/EmptySoon/gone.pdf`,
                    name: 'gone.pdf',
                    path: `${rootPath}/EmptySoon/gone.pdf`,
                    isDirectory: false,
                    size: 500
                  }
                ]
              }
            ]
          : [])
      ]
    });

    await setStoredLibraryFolderPath('/home/user/Books');
    await syncLibraryFolder();

    let docs = await getRecentDocuments();
    const starredDoc = docs.find((d) => d.filePath === '/home/user/Books/TempDir/starred.pdf')!;
    const annotatedDoc = docs.find((d) => d.filePath === '/home/user/Books/TempDir/annotated.pdf')!;
    expect(starredDoc).toBeDefined();
    expect(annotatedDoc).toBeDefined();

    await toggleStarRecentDocument(starredDoc.id, true);
    await saveDocumentSession(
      {
        id: annotatedDoc.id,
        name: 'annotated.pdf',
        pageCount: 1,
        pages: [],
        bookmarks: [],
        annotations: {},
        layers: {},
        activePageIndex: 0,
        createdAt: 1,
        lastSavedAt: 1,
        lastModifiedAt: 2,
        nativeFilePath: annotatedDoc.filePath,
        fromLibrary: true
      },
      { includeBytes: false }
    );

    includeDeleted = false;
    const afterDeleteRes = await syncLibraryFolder();
    expect(afterDeleteRes.changed).toBe(true);

    docs = await getRecentDocuments();
    expect(docs.some((d) => d.filePath === '/home/user/Books/keep.pdf')).toBe(true);
    expect(docs.some((d) => d.filePath === '/home/user/Books/TempDir/ephemeral.pdf')).toBe(false);
    expect(docs.some((d) => d.filePath === '/home/user/Books/EmptySoon/gone.pdf')).toBe(false);
    expect(docs.some((d) => d.id === starredDoc.id)).toBe(true);
    expect(docs.some((d) => d.id === annotatedDoc.id)).toBe(true);

    const folders = await getFolders();
    expect(folders.some((f) => f.path === '/home/user/Books/EmptySoon')).toBe(false);
    expect(folders.some((f) => f.path === '/home/user/Books/TempDir')).toBe(true);

    await setStoredLibraryFolderPath(null);
  });
});
