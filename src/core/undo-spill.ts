/**
 * Ephemeral Undo/Redo Blob Spill Store
 *
 * Keeps page-operation undo/redo unlimited without holding gigabytes of
 * historical PDF byte buffers in V8 RAM. Buffers exceeding the RAM budget
 * are spilled to an isolated IndexedDB store (`veditor-undo-spill`) as Blobs
 * and hydrated back on demand.
 */

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const DEFAULT_UNDO_RAM_BUDGET_BYTES = 128 * 1024 * 1024;
const SPILL_DB_NAME = 'veditor-undo-spill';
const SPILL_STORE_NAME = 'blobs';

export interface UndoSpillBackend {
  put(id: string, docId: string, bytes: Uint8Array): Promise<boolean>;
  get(id: string): Promise<Uint8Array | null>;
  deleteMany(ids: readonly string[]): Promise<void>;
  deleteByDoc(docId: string): Promise<void>;
  clearAll(): Promise<void>;
}

interface UndoSpillDB extends DBSchema {
  blobs: {
    key: string;
    value: {
      id: string;
      docId: string;
      blob: Blob;
    };
    indexes: {
      'by-doc': string;
    };
  };
}

let spillDbPromise: Promise<IDBPDatabase<UndoSpillDB>> | null = null;

function getSpillDB(): Promise<IDBPDatabase<UndoSpillDB>> | null {
  if (typeof indexedDB === 'undefined') return null;
  if (!spillDbPromise) {
    spillDbPromise = openDB<UndoSpillDB>(SPILL_DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(SPILL_STORE_NAME)) {
          const store = db.createObjectStore(SPILL_STORE_NAME, { keyPath: 'id' });
          store.createIndex('by-doc', 'docId');
        }
      }
    }).catch((err) => {
      spillDbPromise = null;
      throw err;
    });
  }
  return spillDbPromise;
}

const idbSpillBackend: UndoSpillBackend = {
  async put(id, docId, bytes) {
    try {
      const dbPromise = getSpillDB();
      if (!dbPromise || typeof Blob === 'undefined') return false;
      const db = await dbPromise;
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
      await db.put(SPILL_STORE_NAME, { id, docId, blob });
      return true;
    } catch {
      return false;
    }
  },

  async get(id) {
    try {
      const dbPromise = getSpillDB();
      if (!dbPromise) return null;
      const db = await dbPromise;
      const record = await db.get(SPILL_STORE_NAME, id);
      if (!record?.blob) return null;
      return new Uint8Array(await record.blob.arrayBuffer());
    } catch {
      return null;
    }
  },

  async deleteMany(ids) {
    if (ids.length === 0) return;
    try {
      const dbPromise = getSpillDB();
      if (!dbPromise) return;
      const db = await dbPromise;
      const tx = db.transaction(SPILL_STORE_NAME, 'readwrite');
      for (const id of ids) {
        void tx.store.delete(id);
      }
      await tx.done;
    } catch {
      // Ignore cleanup failures in restricted/private environments.
    }
  },

  async deleteByDoc(docId) {
    if (!docId) return;
    try {
      const dbPromise = getSpillDB();
      if (!dbPromise) return;
      const db = await dbPromise;
      const tx = db.transaction(SPILL_STORE_NAME, 'readwrite');
      const index = tx.store.index('by-doc');
      let cursor = await index.openCursor(docId);
      while (cursor) {
        void cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.done;
    } catch {
      // Ignore cleanup failures.
    }
  },

  async clearAll() {
    try {
      const dbPromise = getSpillDB();
      if (!dbPromise) return;
      const db = await dbPromise;
      await db.clear(SPILL_STORE_NAME);
    } catch {
      // Ignore cleanup failures.
    }
  }
};

let activeBackend: UndoSpillBackend = idbSpillBackend;
let spillCounter = 0;

export function setUndoSpillBackendForTests(backend: UndoSpillBackend | null): void {
  activeBackend = backend ?? idbSpillBackend;
}

export function createSpillId(docId: string): string {
  spillCounter += 1;
  return `spill:${docId || 'doc'}:${Date.now()}:${spillCounter}`;
}

export function putUndoSpillBytes(id: string, docId: string, bytes: Uint8Array): Promise<boolean> {
  return activeBackend.put(id, docId, bytes);
}

export function getUndoSpillBytes(id: string): Promise<Uint8Array | null> {
  return activeBackend.get(id);
}

export function deleteUndoSpillIds(ids: readonly string[]): Promise<void> {
  return activeBackend.deleteMany(ids);
}

export function deleteUndoSpillForDoc(docId: string): Promise<void> {
  return activeBackend.deleteByDoc(docId);
}

export function clearAllUndoSpill(): Promise<void> {
  return activeBackend.clearAll();
}
