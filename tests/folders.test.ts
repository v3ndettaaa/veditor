import { describe, it, expect, beforeEach } from 'vitest';
import { getFolders, saveFolder, saveFolders, deleteFolder, resetFoldersCache } from '../src/io/storage';
import { PDFFolder } from '../src/core/types';

describe('PDF Folder Categorization System', () => {
  beforeEach(() => {
    resetFoldersCache();
  });

  it('returns default folders when no folders exist', async () => {
    const folders = await getFolders();
    expect(folders.length).toBeGreaterThanOrEqual(3);
    expect(folders.some(f => f.name.includes('Work'))).toBe(true);
    expect(folders.some(f => f.name.includes('Study'))).toBe(true);
    expect(folders.some(f => f.name.includes('Starred'))).toBe(true);
  });

  it('adds a new folder with custom color and icon', async () => {
    const newFolder: PDFFolder = {
      id: 'folder-custom-1',
      name: 'Financial Invoices',
      color: '#10b981',
      icon: 'tag',
      createdAt: Date.now()
    };

    await saveFolder(newFolder);
    const folders = await getFolders();
    const found = folders.find(f => f.id === 'folder-custom-1');
    expect(found).toBeDefined();
    expect(found?.name).toBe('Financial Invoices');
    expect(found?.color).toBe('#10b981');
    expect(found?.icon).toBe('tag');
  });

  it('updates an existing folder', async () => {
    const folder: PDFFolder = {
      id: 'folder-update-test',
      name: 'Old Name',
      color: '#3b82f6',
      icon: 'folder',
      createdAt: Date.now()
    };

    await saveFolder(folder);
    folder.name = 'Renamed Category';
    folder.color = '#ef4444';
    await saveFolder(folder);

    const folders = await getFolders();
    const updated = folders.find(f => f.id === 'folder-update-test');
    expect(updated?.name).toBe('Renamed Category');
    expect(updated?.color).toBe('#ef4444');
  });

  it('deletes a folder properly and reparents nested child folders to grandparent', async () => {
    const parent: PDFFolder = {
      id: 'folder-parent-del',
      name: 'Parent',
      color: '#f59e0b',
      icon: 'folder',
      parentId: null,
      createdAt: Date.now()
    };
    const child: PDFFolder = {
      id: 'folder-child-kept',
      name: 'Child',
      color: '#8b5cf6',
      icon: 'book',
      parentId: 'folder-parent-del',
      createdAt: Date.now() + 1
    };

    await saveFolder(parent);
    await saveFolder(child);
    let folders = await getFolders();
    expect(folders.some(f => f.id === 'folder-parent-del')).toBe(true);
    expect(folders.find(f => f.id === 'folder-child-kept')?.parentId).toBe('folder-parent-del');

    await deleteFolder('folder-parent-del');
    folders = await getFolders();
    expect(folders.some(f => f.id === 'folder-parent-del')).toBe(false);
    const keptChild = folders.find(f => f.id === 'folder-child-kept');
    expect(keptChild).toBeDefined();
    expect(keptChild?.parentId ?? null).toBeNull();
  });

  it('persists batch folder order and parentId updates via saveFolders', async () => {
    const folders = await getFolders();
    const reordered = folders.map((f, idx) => ({ ...f, order: folders.length - idx }));
    await saveFolders(reordered);

    const reloaded = await getFolders();
    for (const expected of reordered) {
      expect(reloaded.find(f => f.id === expected.id)?.order).toBe(expected.order);
    }
  });
});
