import { PDFFolder, RecentDocItem } from '../core/types';

export type ShelfView = 'home' | 'starred' | 'unfiled' | 'trash' | string;
export type LibraryViewMode = 'grid' | 'list';
export type LibrarySortBy = 'recent' | 'name' | 'pages';

export interface ShelfCounts {
  home: number;
  starred: number;
  unfiled: number;
  trash: number;
  byFolder: Record<string, number>;
}

export function isTrashedDoc(doc: RecentDocItem): boolean {
  return typeof doc.trashedAt === 'number' && doc.trashedAt > 0;
}

export function computeShelfCounts(docs: RecentDocItem[], folders: PDFFolder[]): ShelfCounts {
  const byFolder: Record<string, number> = {};
  const validFolderIds = new Set<string>();
  for (const folder of folders) {
    byFolder[folder.id] = 0;
    validFolderIds.add(folder.id);
  }

  let home = 0;
  let starred = 0;
  let unfiled = 0;
  let trash = 0;

  for (const doc of docs) {
    if (isTrashedDoc(doc)) {
      trash++;
      continue;
    }

    home++;
    if (doc.starred) starred++;

    const folderId = doc.folderId;
    if (folderId && validFolderIds.has(folderId)) {
      byFolder[folderId] = (byFolder[folderId] || 0) + 1;
    } else {
      unfiled++;
    }
  }

  return { home, starred, unfiled, trash, byFolder };
}

export function filterAndSortShelfDocs(
  docs: RecentDocItem[],
  folders: PDFFolder[],
  activeView: ShelfView,
  searchQuery: string,
  sortBy: LibrarySortBy
): RecentDocItem[] {
  const validFolderIds = new Set(folders.map(f => f.id));
  let list: RecentDocItem[];

  if (activeView === 'trash') {
    list = docs.filter(isTrashedDoc);
  } else {
    const active = docs.filter(d => !isTrashedDoc(d));
    if (activeView === 'home') {
      list = active;
    } else if (activeView === 'starred') {
      list = active.filter(d => Boolean(d.starred));
    } else if (activeView === 'unfiled') {
      list = active.filter(d => !d.folderId || !validFolderIds.has(d.folderId));
    } else {
      list = active.filter(d => d.folderId === activeView);
    }
  }

  const q = searchQuery.trim().toLowerCase();
  if (q) {
    const folderNames = new Map(folders.map(f => [f.id, f.name.toLowerCase()]));
    list = list.filter(doc => {
      if (doc.name.toLowerCase().includes(q)) return true;
      if (doc.folderId) {
        const fname = folderNames.get(doc.folderId);
        if (fname && fname.includes(q)) return true;
      }
      return false;
    });
  }

  const sorted = [...list];
  if (sortBy === 'name') {
    sorted.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  } else if (sortBy === 'pages') {
    sorted.sort((a, b) => (b.pageCount || 0) - (a.pageCount || 0) || b.lastOpenedAt - a.lastOpenedAt);
  } else if (activeView === 'trash') {
    sorted.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0) || b.lastOpenedAt - a.lastOpenedAt);
  } else {
    sorted.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  }

  return sorted;
}

export function filterVisibleFolders(
  folders: PDFFolder[],
  activeView: ShelfView,
  searchQuery: string
): PDFFolder[] {
  if (activeView !== 'home') return [];
  const q = searchQuery.trim().toLowerCase();
  if (!q) return folders;
  return folders.filter(f => f.name.toLowerCase().includes(q));
}

export function resolveTargetFolderId(
  activeView: ShelfView,
  folders: readonly PDFFolder[]
): string | null {
  if (
    activeView === 'home' ||
    activeView === 'starred' ||
    activeView === 'unfiled' ||
    activeView === 'trash'
  ) {
    return null;
  }
  return folders.some(f => f.id === activeView) ? activeView : null;
}
