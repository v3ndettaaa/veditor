import { PDFFolder, RecentDocItem } from '../core/types';

export type ShelfView = 'home' | 'starred' | 'unfiled' | 'trash' | string;
export type LibraryViewMode = 'grid' | 'list';
export type LibrarySortBy = 'recent' | 'name' | 'pages' | 'custom';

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
  const q = searchQuery.trim().toLowerCase();

  if (activeView === 'trash') {
    list = docs.filter(isTrashedDoc);
  } else {
    const active = docs.filter(d => !isTrashedDoc(d));
    if (activeView === 'home') {
      list = q ? active : active.filter(d => !d.folderId || !validFolderIds.has(d.folderId));
    } else if (activeView === 'starred') {
      list = active.filter(d => Boolean(d.starred));
    } else if (activeView === 'unfiled') {
      list = active.filter(d => !d.folderId || !validFolderIds.has(d.folderId));
    } else {
      list = active.filter(d => d.folderId === activeView);
    }
  }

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
  if (sortBy === 'custom') {
    sorted.sort((a, b) => {
      const oa = typeof a.order === 'number' && Number.isFinite(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
      const ob = typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return b.lastOpenedAt - a.lastOpenedAt;
    });
  } else if (sortBy === 'name') {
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

/**
 * Pure document reorder operation for shelf drag-and-drop.
 * Moves `sourceId` directly before or after `targetId` within `visibleDocIds`,
 * then assigns sequential `order` indices across all documents.
 */
export function reorderShelfDocs(
  docs: readonly RecentDocItem[],
  visibleDocIds: readonly string[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after'
): RecentDocItem[] {
  if (sourceId === targetId) return [...docs];
  const orderedVisible = visibleDocIds.filter(id => id !== sourceId);
  const targetIdx = orderedVisible.indexOf(targetId);
  if (targetIdx === -1) return [...docs];
  const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
  orderedVisible.splice(insertIdx, 0, sourceId);

  const visibleSet = new Set(orderedVisible);
  const remaining = docs
    .filter(d => !visibleSet.has(d.id))
    .sort((a, b) => {
      const oa = typeof a.order === 'number' && Number.isFinite(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
      const ob = typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return b.lastOpenedAt - a.lastOpenedAt;
    })
    .map(d => d.id);

  const fullOrder = [...orderedVisible, ...remaining];
  const rankById = new Map<string, number>();
  fullOrder.forEach((id, idx) => rankById.set(id, idx));

  return docs.map(d => {
    const order = rankById.get(d.id);
    return order !== undefined ? { ...d, order } : { ...d };
  });
}

export type FolderDropPosition = 'before' | 'after' | 'inside';

export interface SidebarFolderTreeNode {
  folder: PDFFolder;
  depth: number;
  hasChildren: boolean;
  isCollapsed: boolean;
}

/** Deterministic sort for folders at the same hierarchy level: explicit `order`, then `createdAt`, then name. */
export function sortFolders(folders: readonly PDFFolder[]): PDFFolder[] {
  return [...folders].sort((a, b) => {
    const oa = typeof a.order === 'number' && Number.isFinite(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
    const ob = typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    const ca = a.createdAt || 0;
    const cb = b.createdAt || 0;
    if (ca !== cb) return ca - cb;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function normalizedParentId(folder: PDFFolder, validIds: ReadonlySet<string>): string | null {
  if (!folder.parentId) return null;
  if (folder.parentId === folder.id) return null;
  return validIds.has(folder.parentId) ? folder.parentId : null;
}

/** Returns ancestor chain from root down to `folderId` (inclusive), cycle-guarded. */
export function getFolderAncestors(folders: readonly PDFFolder[], folderId: string): PDFFolder[] {
  const byId = new Map(folders.map(f => [f.id, f]));
  const validIds = new Set(byId.keys());
  const chain: PDFFolder[] = [];
  const seen = new Set<string>();
  let curr = byId.get(folderId);
  while (curr && !seen.has(curr.id)) {
    seen.add(curr.id);
    chain.unshift(curr);
    const parentId = normalizedParentId(curr, validIds);
    curr = parentId ? byId.get(parentId) : undefined;
  }
  return chain;
}

/** Direct parent folder ID, or null when the folder is root-level (or unknown). */
export function getParentFolderId(folders: readonly PDFFolder[], folderId: string): string | null {
  const validIds = new Set(folders.map(f => f.id));
  const folder = folders.find(f => f.id === folderId);
  if (!folder) return null;
  return normalizedParentId(folder, validIds);
}

export interface FolderBreadcrumb {
  /** Ancestor folders from root down to the direct parent (excludes the current folder). */
  chain: PDFFolder[];
  /** One-level-up navigation target for the Back button; null = Home/root. */
  backTargetId: string | null;
}

/**
 * Single source of truth for the library header path: the full ancestor
 * chain above the current folder plus the Back button's one-level target.
 * Deriving both from the same normalized parent walk keeps the displayed
 * hierarchy and the Back destination consistent at any nesting depth —
 * Back goes to the direct parent, never straight Home (except at root).
 */
export function buildFolderBreadcrumb(
  folders: readonly PDFFolder[],
  folderId: string
): FolderBreadcrumb {
  const ancestors = getFolderAncestors(folders, folderId);
  const exists = ancestors.length > 0 && ancestors[ancestors.length - 1].id === folderId;
  const chain = exists ? ancestors.slice(0, -1) : [];
  return {
    chain,
    backTargetId: chain.length > 0 ? chain[chain.length - 1].id : null
  };
}

/** Returns all descendant folder IDs under `folderId` (excluding `folderId` itself), cycle-guarded. */
export function getFolderDescendantIds(folders: readonly PDFFolder[], folderId: string): Set<string> {
  const result = new Set<string>();
  const childrenByParent = new Map<string, string[]>();
  for (const f of folders) {
    if (!f.parentId || f.parentId === f.id) continue;
    const arr = childrenByParent.get(f.parentId);
    if (arr) arr.push(f.id);
    else childrenByParent.set(f.parentId, [f.id]);
  }

  const stack = [...(childrenByParent.get(folderId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === folderId || result.has(id)) continue;
    result.add(id);
    const kids = childrenByParent.get(id);
    if (kids) {
      for (const kid of kids) stack.push(kid);
    }
  }
  return result;
}

/** Validates whether `sourceId` can be placed under `targetParentId` (`null` = root) without cycles. */
export function canNestFolder(
  folders: readonly PDFFolder[],
  sourceId: string,
  targetParentId: string | null
): boolean {
  if (!folders.some(f => f.id === sourceId)) return false;
  if (targetParentId === null) return true;
  if (sourceId === targetParentId) return false;
  if (!folders.some(f => f.id === targetParentId)) return false;
  const descendants = getFolderDescendantIds(folders, sourceId);
  return !descendants.has(targetParentId);
}

/**
 * Pure folder reorder & reparent operation used by both sidebar and shelf drag-and-drop.
 * - `targetId === null` moves `sourceId` to the root level (at end of root siblings).
 * - `position === 'inside'` nests `sourceId` inside `targetId` (at end of its children).
 * - `position === 'before' | 'after'` moves `sourceId` into `targetId`'s parent level directly
 *   before or after `targetId`, normalizing sequential `order` values for affected sibling groups.
 */
export function reorderOrNestFolder(
  folders: readonly PDFFolder[],
  sourceId: string,
  targetId: string | null,
  position: FolderDropPosition
): PDFFolder[] {
  const validIds = new Set(folders.map(f => f.id));
  const source = folders.find(f => f.id === sourceId);
  if (!source) return [...folders];

  if (targetId === sourceId) return [...folders];

  const target = targetId ? folders.find(f => f.id === targetId) : undefined;
  if (targetId && !target) return [...folders];

  const nextParentId: string | null =
    targetId === null
      ? null
      : position === 'inside'
        ? target!.id
        : normalizedParentId(target!, validIds);

  if (!canNestFolder(folders, sourceId, nextParentId)) {
    return [...folders];
  }

  const prevParentId = normalizedParentId(source, validIds);
  const byId = new Map<string, PDFFolder>(folders.map(f => [f.id, { ...f }]));
  byId.get(sourceId)!.parentId = nextParentId;

  const getSiblings = (parentId: string | null) =>
    sortFolders(
      Array.from(byId.values()).filter(f => {
        if (f.id === sourceId) return false;
        return normalizedParentId(f, validIds) === parentId;
      })
    );

  // Re-index destination sibling list with source inserted at the exact slot
  const destSiblings = getSiblings(nextParentId);
  let insertIdx = destSiblings.length;
  if (target && position !== 'inside') {
    const targetIdx = destSiblings.findIndex(f => f.id === target.id);
    if (targetIdx !== -1) {
      insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
    }
  }
  destSiblings.splice(insertIdx, 0, byId.get(sourceId)!);
  destSiblings.forEach((f, idx) => {
    byId.get(f.id)!.order = idx;
  });

  // Also keep previous parent's siblings cleanly ordered when reparenting across levels
  if (prevParentId !== nextParentId) {
    const oldSiblings = getSiblings(prevParentId);
    oldSiblings.forEach((f, idx) => {
      byId.get(f.id)!.order = idx;
    });
  }

  return sortFolders(Array.from(byId.values()));
}

/** Flattens the nested folder hierarchy into display order for the sidebar tree and move menus. */
export function buildSidebarFolderTree(
  folders: readonly PDFFolder[],
  collapsedIds?: ReadonlySet<string>
): SidebarFolderTreeNode[] {
  const validIds = new Set(folders.map(f => f.id));
  const childrenByParent = new Map<string | null, PDFFolder[]>();

  for (const f of sortFolders(folders)) {
    const p = normalizedParentId(f, validIds);
    const list = childrenByParent.get(p);
    if (list) list.push(f);
    else childrenByParent.set(p, [f]);
  }

  const out: SidebarFolderTreeNode[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, depth: number) => {
    const children = childrenByParent.get(parentId) ?? [];
    for (const folder of children) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      const grandChildren = childrenByParent.get(folder.id) ?? [];
      const hasChildren = grandChildren.length > 0;
      const isCollapsed = hasChildren && Boolean(collapsedIds?.has(folder.id));
      out.push({ folder, depth, hasChildren, isCollapsed });
      if (hasChildren && !isCollapsed) {
        walk(folder.id, depth + 1);
      }
    }
  };

  walk(null, 0);
  return out;
}

/** Counts active documents in `folderId` plus all nested descendant folders. */
export function computeRecursiveFolderCount(
  folderId: string,
  folders: readonly PDFFolder[],
  directCounts: Record<string, number>
): number {
  let total = directCounts[folderId] || 0;
  const descendants = getFolderDescendantIds(folders, folderId);
  for (const descId of descendants) {
    total += directCounts[descId] || 0;
  }
  return total;
}

export function filterVisibleFolders(
  folders: PDFFolder[],
  activeView: ShelfView,
  searchQuery: string
): PDFFolder[] {
  if (activeView === 'starred' || activeView === 'unfiled' || activeView === 'trash') {
    return [];
  }

  const validIds = new Set(folders.map(f => f.id));
  const sorted = sortFolders(folders);
  const q = searchQuery.trim().toLowerCase();

  if (activeView === 'home') {
    if (q) {
      return sorted.filter(f => f.name.toLowerCase().includes(q));
    }
    return sorted.filter(f => normalizedParentId(f, validIds) === null);
  }

  // Inside an active category: show its direct child subfolders
  const children = sorted.filter(f => normalizedParentId(f, validIds) === activeView);
  if (!q) return children;
  return children.filter(f => f.name.toLowerCase().includes(q));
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

export const INTERNAL_SHELF_DRAG_MIME = 'application/x-veditor-shelf';

export type ShelfDragPayload =
  | { kind: 'doc'; id: string }
  | { kind: 'folder'; id: string };

export function serializeShelfDragPayload(payload: ShelfDragPayload): string {
  return `${payload.kind}:${payload.id}`;
}

export function parseShelfDragPayload(raw: string | null | undefined): ShelfDragPayload | null {
  if (!raw) return null;
  if (raw.startsWith('doc:') && raw.length > 4) {
    return { kind: 'doc', id: raw.slice(4) };
  }
  if (raw.startsWith('folder:') && raw.length > 7) {
    return { kind: 'folder', id: raw.slice(7) };
  }
  return null;
}

/**
 * Distinguishes OS / external-app file drags from internal shelf/sidebar drags.
 */
export function isExternalFileDragTypes(
  types: Iterable<string> | ArrayLike<string> | null | undefined,
  hasInternalPayload: boolean
): boolean {
  if (hasInternalPayload) return false;
  if (!types) return false;
  const list = Array.from(types);
  if (list.includes(INTERNAL_SHELF_DRAG_MIME)) return false;
  return list.includes('Files');
}

export function isPdfFileNameOrType(name: string, mimeType?: string): boolean {
  const normalizedMime = (mimeType || '').trim().toLowerCase();
  if (normalizedMime === 'application/pdf') return true;
  return name.trim().toLowerCase().endsWith('.pdf');
}


// Accumulate counts from leaves to roots once per shelf render. A malformed
// cycle cannot keep the traversal running because only leaves are queued.
export function folderStatistics(folders: readonly PDFFolder[], direct: Record<string, number>) {
  const parents = new Map(folders.map(f => [f.id, f.parentId]));
  const totals = new Map(folders.map(f => [f.id, direct[f.id] ?? 0]));
  const children = new Map<string, number>();
  for (const parent of parents.values()) {
    if (parent) children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  const remaining = new Map(children);
  const ready = [...parents.keys()].filter(id => !children.has(id));
  while (ready.length) {
    const id = ready.pop()!;
    const parent = parents.get(id);
    if (!parent || !parents.has(parent)) continue;
    totals.set(parent, totals.get(parent)! + totals.get(id)!);
    const left = remaining.get(parent)! - 1;
    remaining.set(parent, left);
    if (!left) ready.push(parent);
  }
  return { totals, children };
}
