import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Annotation } from '../core/types';

export interface MarkupEntry {
  id: string;
  name: string;
  category: string;
  created: number;
  preview: string;
}

// Keep the catalog small even when a saved selection includes high-resolution
// images. Changes to the catalog and its payload commit together.
interface MarkupDB extends DBSchema {
  catalog: { key: string; value: MarkupEntry };
  items: { key: string; value: Annotation[] };
}

let connection: Promise<IDBPDatabase<MarkupDB>> | undefined;
function database() {
  return connection ??= openDB<MarkupDB>('veditor-markups', 1, {
    upgrade(db) {
      db.createObjectStore('catalog', { keyPath: 'id' });
      db.createObjectStore('items');
    },
    terminated() { connection = undefined; },
  }).catch(error => {
    connection = undefined;
    throw error;
  });
}

export async function listMarkups() {
  const entries = await (await database()).getAll('catalog');
  return entries.sort((a, b) => b.created - a.created);
}

export async function readMarkup(id: string) {
  return (await database()).get('items', id);
}

export async function saveMarkup(entry: MarkupEntry, items: Annotation[]) {
  const tx = (await database()).transaction(['catalog', 'items'], 'readwrite');
  await Promise.all([
    tx.objectStore('items').add(items, entry.id),
    tx.objectStore('catalog').add(entry),
    tx.done,
  ]);
}

export async function updateMarkup(id: string, name: string, category: string) {
  const tx = (await database()).transaction('catalog', 'readwrite');
  const current = await tx.store.get(id);
  if (!current) throw new Error('Markup no longer exists');
  await Promise.all([tx.store.put({ ...current, name, category }), tx.done]);
}

export async function deleteMarkup(id: string) {
  const tx = (await database()).transaction(['catalog', 'items'], 'readwrite');
  await Promise.all([
    tx.objectStore('catalog').delete(id),
    tx.objectStore('items').delete(id),
    tx.done,
  ]);
}
