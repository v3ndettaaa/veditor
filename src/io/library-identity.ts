import type { DocumentSession, RecentDocItem } from '../core/types';
import { canonicalizeFilePath } from '../utils/path';

function countSessionAnnotations(session?: DocumentSession): number {
  if (!session?.annotations) return 0;
  let total = 0;
  for (const list of Object.values(session.annotations)) {
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

/**
 * Collapses pre-existing duplicate `recent` rows that point to the same canonical path,
 * preferring records backed by an annotated `documents` session and merging useful metadata.
 */
export function deduplicateRecentRecords(
  docs: RecentDocItem[],
  sessionsById: Map<string, DocumentSession>
): {
  keptByCanonicalPath: Map<string, RecentDocItem>;
  duplicateIdsToDelete: string[];
  mergedDirtyDocs: RecentDocItem[];
} {
  const groups = new Map<string, RecentDocItem[]>();
  for (const d of docs) {
    const key = canonicalizeFilePath(d.filePath);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(d);
  }

  const keptByCanonicalPath = new Map<string, RecentDocItem>();
  const duplicateIdsToDelete: string[] = [];
  const mergedDirtyDocs: RecentDocItem[] = [];

  for (const [key, group] of groups.entries()) {
    if (group.length === 1) {
      keptByCanonicalPath.set(key, group[0]);
      continue;
    }

    const sorted = [...group].sort((a, b) => {
      const aAnns = countSessionAnnotations(sessionsById.get(a.id));
      const bAnns = countSessionAnnotations(sessionsById.get(b.id));
      if (aAnns !== bAnns) return bAnns - aAnns;

      const aHasSess = sessionsById.has(a.id) ? 1 : 0;
      const bHasSess = sessionsById.has(b.id) ? 1 : 0;
      if (aHasSess !== bHasSess) return bHasSess - aHasSess;

      const aActive = a.trashedAt ? 0 : 1;
      const bActive = b.trashedAt ? 0 : 1;
      if (aActive !== bActive) return bActive - aActive;

      return (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0);
    });

    const winner = { ...sorted[0] };
    let winnerModified = false;
    for (let i = 1; i < sorted.length; i++) {
      const loser = sorted[i];
      duplicateIdsToDelete.push(loser.id);
      if (loser.starred && !winner.starred) {
        winner.starred = true;
        winnerModified = true;
      }
      if (!winner.thumbnailDataUrl && loser.thumbnailDataUrl) {
        winner.thumbnailDataUrl = loser.thumbnailDataUrl;
        winnerModified = true;
      }
      if (!winner.notebook && loser.notebook) {
        winner.notebook = loser.notebook;
        winnerModified = true;
      }
      if (!winner.folderId && loser.folderId) {
        winner.folderId = loser.folderId;
        winnerModified = true;
      }
      if (!winner.fileSize && loser.fileSize) {
        winner.fileSize = loser.fileSize;
        winnerModified = true;
      }
      if ((loser.pageCount || 1) > (winner.pageCount || 1)) {
        winner.pageCount = loser.pageCount;
        winnerModified = true;
      }
    }
    if (winnerModified) {
      mergedDirtyDocs.push(winner);
    }
    keptByCanonicalPath.set(key, winner);
  }

  return { keptByCanonicalPath, duplicateIdsToDelete, mergedDirtyDocs };
}
