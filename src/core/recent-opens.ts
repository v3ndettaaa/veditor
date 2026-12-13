import type { RecentDocItem } from './types';

const key = 'veditor_recent_opens_v1';
function load(): string[] | null {
  try {
    const ids = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(ids)) return ids.filter((id) => typeof id === 'string');
  } catch {
    /* Session without storage */
  }
  return null;
}

// Autosave and folder scans also write the library's lastOpenedAt. Keep
// real opens independent so background work cannot displace an open book.
export function recordOpen(id: string) {
  try {
    const ids = load() ?? [];
    localStorage.setItem(key, JSON.stringify([id, ...ids.filter((x) => x !== id)].slice(0, 40)));
  } catch {
    /* The library remains usable without local storage. */
  }
}

export function recentOpens(docs: RecentDocItem[]) {
  let ids = load();
  const available = new Map(docs.filter((d) => !d.trashedAt).map((d) => [d.id, d]));
  if (!ids) {
    ids = [...available.values()]
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, 10)
      .map((d) => d.id);
    try {
      localStorage.setItem(key, JSON.stringify(ids));
    } catch {
      /* optional */
    }
  }
  return ids.flatMap((id) => available.get(id) ?? []).slice(0, 10);
}
