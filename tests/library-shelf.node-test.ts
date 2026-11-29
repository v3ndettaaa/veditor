import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeShelfCounts,
  filterAndSortShelfDocs,
  filterVisibleFolders,
  resolveTargetFolderId
} from '../src/ui/library-state';
import type { PDFFolder, RecentDocItem } from '../src/core/types';

const FOLDERS: PDFFolder[] = [
  { id: 'f-books', name: 'Books', color: '#8b5cf6', icon: 'book', createdAt: 1 },
  { id: 'f-work', name: 'Work', color: '#3b82f6', icon: 'briefcase', createdAt: 2 }
];

const DOCS: RecentDocItem[] = [
  { id: 'd1', name: 'Cornell Ruled 1.pdf', pageCount: 12, lastOpenedAt: 300, folderId: 'f-books', starred: true },
  { id: 'd2', name: 'Meeting Notes.pdf', pageCount: 4, lastOpenedAt: 500, folderId: 'f-work', starred: false },
  { id: 'd3', name: 'Quick Draft.pdf', pageCount: 2, lastOpenedAt: 400, folderId: null, starred: true },
  { id: 'd4', name: 'Old Syllabus.pdf', pageCount: 28, lastOpenedAt: 100, folderId: 'f-books', starred: true, trashedAt: 999 },
  { id: 'd5', name: 'Orphaned Doc.pdf', pageCount: 7, lastOpenedAt: 200, folderId: 'deleted-folder', starred: false }
];

test('computeShelfCounts isolates trashed docs from Home, Starred, Unfiled, and Category counts', () => {
  const counts = computeShelfCounts(DOCS, FOLDERS);
  assert.equal(counts.home, 4);
  assert.equal(counts.starred, 2); // d1, d3 (d4 is trashed)
  assert.equal(counts.unfiled, 2); // d3 (null) + d5 (deleted folder id)
  assert.equal(counts.trash, 1); // d4
  assert.equal(counts.byFolder['f-books'], 1); // d1 only (d4 is trashed)
  assert.equal(counts.byFolder['f-work'], 1); // d2
});

test('filterAndSortShelfDocs filters accurately across Home, Starred, Unfiled, Trash, and Category views', () => {
  const home = filterAndSortShelfDocs(DOCS, FOLDERS, 'home', '', 'recent');
  assert.deepEqual(home.map(d => d.id), ['d2', 'd3', 'd1', 'd5']);

  const starred = filterAndSortShelfDocs(DOCS, FOLDERS, 'starred', '', 'recent');
  assert.deepEqual(starred.map(d => d.id), ['d3', 'd1']);

  const unfiled = filterAndSortShelfDocs(DOCS, FOLDERS, 'unfiled', '', 'recent');
  assert.deepEqual(unfiled.map(d => d.id), ['d3', 'd5']);

  const books = filterAndSortShelfDocs(DOCS, FOLDERS, 'f-books', '', 'recent');
  assert.deepEqual(books.map(d => d.id), ['d1']);

  const trash = filterAndSortShelfDocs(DOCS, FOLDERS, 'trash', '', 'recent');
  assert.deepEqual(trash.map(d => d.id), ['d4']);
});

test('filterAndSortShelfDocs matches document and folder names and respects Name and Pages sort orders', () => {
  const byFolderQuery = filterAndSortShelfDocs(DOCS, FOLDERS, 'home', 'books', 'recent');
  assert.deepEqual(byFolderQuery.map(d => d.id), ['d1']);

  const byName = filterAndSortShelfDocs(DOCS, FOLDERS, 'home', '', 'name');
  assert.deepEqual(byName.map(d => d.id), ['d1', 'd2', 'd5', 'd3']);

  const byPages = filterAndSortShelfDocs(DOCS, FOLDERS, 'home', '', 'pages');
  assert.deepEqual(byPages.map(d => d.id), ['d1', 'd5', 'd2', 'd3']);
});

test('filterVisibleFolders shows Goodnotes folder cards only on Home and filters by search query', () => {
  assert.equal(filterVisibleFolders(FOLDERS, 'home', '').length, 2);
  assert.deepEqual(filterVisibleFolders(FOLDERS, 'home', 'wor').map(f => f.id), ['f-work']);
  assert.equal(filterVisibleFolders(FOLDERS, 'starred', '').length, 0);
  assert.equal(filterVisibleFolders(FOLDERS, 'trash', '').length, 0);
  assert.equal(filterVisibleFolders(FOLDERS, 'f-books', '').length, 0);
});

test('resolveTargetFolderId resolves active category IDs and returns null for non-category views', () => {
  assert.equal(resolveTargetFolderId('home', FOLDERS), null);
  assert.equal(resolveTargetFolderId('starred', FOLDERS), null);
  assert.equal(resolveTargetFolderId('unfiled', FOLDERS), null);
  assert.equal(resolveTargetFolderId('trash', FOLDERS), null);
  assert.equal(resolveTargetFolderId('missing-folder', FOLDERS), null);
  assert.equal(resolveTargetFolderId('f-books', FOLDERS), 'f-books');
  assert.equal(resolveTargetFolderId('f-work', FOLDERS), 'f-work');
});
