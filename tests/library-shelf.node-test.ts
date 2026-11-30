import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSidebarFolderTree,
  canNestFolder,
  computeRecursiveFolderCount,
  computeShelfCounts,
  filterAndSortShelfDocs,
  filterVisibleFolders,
  getFolderAncestors,
  getFolderDescendantIds,
  INTERNAL_SHELF_DRAG_MIME,
  isExternalFileDragTypes,
  isPdfFileNameOrType,
  parseShelfDragPayload,
  reorderOrNestFolder,
  resolveTargetFolderId,
  serializeShelfDragPayload,
  sortFolders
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

test('filterVisibleFolders shows root folders on Home and direct subfolders inside active categories', () => {
  assert.equal(filterVisibleFolders(FOLDERS, 'home', '').length, 2);
  assert.deepEqual(filterVisibleFolders(FOLDERS, 'home', 'wor').map(f => f.id), ['f-work']);
  assert.equal(filterVisibleFolders(FOLDERS, 'starred', '').length, 0);
  assert.equal(filterVisibleFolders(FOLDERS, 'trash', '').length, 0);
  assert.equal(filterVisibleFolders(FOLDERS, 'f-books', '').length, 0);

  const nested: PDFFolder[] = [
    { id: 'root-a', name: 'Study', color: '#3b82f6', icon: 'book', createdAt: 1, order: 0 },
    { id: 'root-b', name: 'Work', color: '#10b981', icon: 'briefcase', createdAt: 2, order: 1 },
    { id: 'sub-math', name: 'Calculus', color: '#8b5cf6', icon: 'folder', parentId: 'root-a', createdAt: 3, order: 0 },
    { id: 'sub-leaf', name: 'Exams', color: '#f59e0b', icon: 'folder', parentId: 'sub-math', createdAt: 4, order: 0 }
  ];

  // Home without search shows only root folders
  assert.deepEqual(filterVisibleFolders(nested, 'home', '').map(f => f.id), ['root-a', 'root-b']);
  // Home with search finds nested folders too
  assert.deepEqual(filterVisibleFolders(nested, 'home', 'exam').map(f => f.id), ['sub-leaf']);
  // Inside Study shows direct child Calculus, not grandchild Exams
  assert.deepEqual(filterVisibleFolders(nested, 'root-a', '').map(f => f.id), ['sub-math']);
  // Inside Calculus shows direct child Exams
  assert.deepEqual(filterVisibleFolders(nested, 'sub-math', '').map(f => f.id), ['sub-leaf']);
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

test('nested folder helpers compute ancestors, descendants, cycle guards, sidebar tree, and recursive counts', () => {
  const treeFolders: PDFFolder[] = [
    { id: 'a', name: 'A', color: '#3b82f6', icon: 'folder', createdAt: 1, order: 0 },
    { id: 'b', name: 'B', color: '#10b981', icon: 'folder', createdAt: 2, order: 1 },
    { id: 'a1', name: 'A1', color: '#8b5cf6', icon: 'folder', parentId: 'a', createdAt: 3, order: 0 },
    { id: 'a2', name: 'A2', color: '#f59e0b', icon: 'folder', parentId: 'a', createdAt: 4, order: 1 },
    { id: 'a1x', name: 'A1X', color: '#ef4444', icon: 'folder', parentId: 'a1', createdAt: 5, order: 0 }
  ];

  // Ancestors from root down to leaf
  assert.deepEqual(getFolderAncestors(treeFolders, 'a1x').map(f => f.id), ['a', 'a1', 'a1x']);

  // Descendants
  const descA = getFolderDescendantIds(treeFolders, 'a');
  assert.deepEqual([...descA].sort(), ['a1', 'a1x', 'a2']);

  // Cycle guard prevents nesting into self or any descendant
  assert.equal(canNestFolder(treeFolders, 'a', 'a'), false);
  assert.equal(canNestFolder(treeFolders, 'a', 'a1'), false);
  assert.equal(canNestFolder(treeFolders, 'a', 'a1x'), false);
  assert.equal(canNestFolder(treeFolders, 'a', 'b'), true);
  assert.equal(canNestFolder(treeFolders, 'a1x', null), true);

  // Sidebar tree respects collapsed state
  const fullTree = buildSidebarFolderTree(treeFolders);
  assert.deepEqual(
    fullTree.map(n => `${n.folder.id}:${n.depth}`),
    ['a:0', 'a1:1', 'a1x:2', 'a2:1', 'b:0']
  );

  const collapsedTree = buildSidebarFolderTree(treeFolders, new Set(['a1']));
  assert.deepEqual(
    collapsedTree.map(n => `${n.folder.id}:${n.depth}:${n.isCollapsed}`),
    ['a:0:false', 'a1:1:true', 'a2:1:false', 'b:0:false']
  );

  // Recursive document count sums direct + descendant folder docs
  const direct = { a: 1, a1: 2, a1x: 3, a2: 4, b: 5 };
  assert.equal(computeRecursiveFolderCount('a', treeFolders, direct), 10);
  assert.equal(computeRecursiveFolderCount('a1', treeFolders, direct), 5);
  assert.equal(computeRecursiveFolderCount('b', treeFolders, direct), 5);
});

test('reorderOrNestFolder handles sibling reordering, nesting inside, un-nesting to root, and blocks cycles', () => {
  const initial: PDFFolder[] = [
    { id: 'f1', name: 'One', color: '#111111', icon: 'folder', createdAt: 1, order: 0 },
    { id: 'f2', name: 'Two', color: '#222222', icon: 'folder', createdAt: 2, order: 1 },
    { id: 'f3', name: 'Three', color: '#333333', icon: 'folder', createdAt: 3, order: 2 }
  ];

  // Move f3 before f1
  const reordered = reorderOrNestFolder(initial, 'f3', 'f1', 'before');
  assert.deepEqual(sortFolders(reordered).map(f => f.id), ['f3', 'f1', 'f2']);

  // Nest f2 inside f3
  const nested = reorderOrNestFolder(reordered, 'f2', 'f3', 'inside');
  const f2AfterNest = nested.find(f => f.id === 'f2')!;
  assert.equal(f2AfterNest.parentId, 'f3');

  // Attempting to nest f3 inside its own child f2 is a no-op
  const blocked = reorderOrNestFolder(nested, 'f3', 'f2', 'inside');
  assert.equal(blocked.find(f => f.id === 'f3')!.parentId ?? null, null);

  // Un-nest f2 back to root
  const unnested = reorderOrNestFolder(nested, 'f2', null, 'after');
  assert.equal(unnested.find(f => f.id === 'f2')!.parentId ?? null, null);
  assert.deepEqual(
    filterVisibleFolders(unnested, 'home', '').map(f => f.id),
    ['f3', 'f1', 'f2']
  );
});

test('shelf drag payload serialization, external file drag detection, and PDF matching work reliably', () => {
  const docRaw = serializeShelfDragPayload({ kind: 'doc', id: 'doc-123' });
  assert.equal(docRaw, 'doc:doc-123');
  assert.deepEqual(parseShelfDragPayload(docRaw), { kind: 'doc', id: 'doc-123' });

  const folderRaw = serializeShelfDragPayload({ kind: 'folder', id: 'fld-9' });
  assert.deepEqual(parseShelfDragPayload(folderRaw), { kind: 'folder', id: 'fld-9' });
  assert.equal(parseShelfDragPayload(''), null);
  assert.equal(parseShelfDragPayload('unknown:1'), null);

  // External file drag from OS vs internal shelf drag
  assert.equal(isExternalFileDragTypes(['Files'], false), true);
  assert.equal(isExternalFileDragTypes(['Files', 'text/uri-list'], false), true);
  assert.equal(isExternalFileDragTypes(['Files'], true), false);
  assert.equal(isExternalFileDragTypes(['Files', INTERNAL_SHELF_DRAG_MIME], false), false);
  assert.equal(isExternalFileDragTypes(['text/plain'], false), false);

  // PDF matching by extension or MIME type
  assert.equal(isPdfFileNameOrType('Report.PDF', ''), true);
  assert.equal(isPdfFileNameOrType('scan', 'application/pdf'), true);
  assert.equal(isPdfFileNameOrType('photo.png', 'image/png'), false);
});


