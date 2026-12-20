import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteRecentDocument,
  emptyTrashDocuments,
  getDocumentSession,
  getDocumentWriteEpoch,
  getPersistedFileHandle,
  getRecentDocument,
  idbListAutoRecoverSnapshots,
  idbWriteAutoRecoverSnapshot,
  inspectDocumentSessionAvailability,
  saveDocumentSession,
  savePersistedFileHandle,
  trashRecentDocument
} from '../src/io/storage';
import { store } from '../src/core/store';
import { discardDocumentChanges, flushPendingSessionSave, saveActiveDocument } from '../src/io/save';
import { pdfExporter } from '../src/io/export-pdf';
import type { DocumentSession } from '../src/core/types';

function makePdfBytes(size: number, tag = 7): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]); // %PDF-1.7
  if (size > 8) bytes[size - 1] = tag;
  return bytes;
}

function makeSession(overrides: Partial<DocumentSession> = {}): DocumentSession {
  const now = 1000;
  return {
    id: `p1-doc-${Math.random().toString(36).slice(2, 9)}`,
    name: 'sample.pdf',
    fileData: makePdfBytes(16),
    pageCount: 2,
    pages: [
      { pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 },
      { pageIndex: 1, pageNumber: 2, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }
    ],
    bookmarks: [],
    annotations: {},
    annotationsInitialized: true,
    layers: {},
    activePageIndex: 0,
    createdAt: now,
    lastModifiedAt: now,
    lastSavedAt: now,
    ...overrides
  };
}

function makeStroke(id: string) {
  return {
    id,
    type: 'pen',
    color: '#111111',
    strokeWidth: 2,
    opacity: 1,
    points: [{ x: 10, y: 10 }, { x: 40, y: 40 }],
    box: { x: 10, y: 10, width: 30, height: 30 },
    createdAt: 10,
    updatedAt: 10
  } as any;
}

describe('IndexedDB Priority 1 hardening', () => {
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    storageMap.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storageMap.set(key, value); },
      removeItem: (key: string) => { storageMap.delete(key); }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('stores 0 PDF bytes for dirty huge native file when includeBytes=false and no structural draft exists', async () => {
    const doc = makeSession({
      id: 'p1-huge-early-draw',
      nativeFilePath: '/books/huge.pdf',
      diskRevision: 'rev-1',
      fileData: makePdfBytes(41 * 1024 * 1024, 11),
      annotations: { 0: [makeStroke('s1')] },
      lastSavedAt: 1000,
      lastModifiedAt: 1500
    });

    await saveDocumentSession(doc, {
      includeBytes: false,
      openedFromDisk: true,
      fileSize: doc.fileData!.byteLength,
      rethrowOnError: true
    });

    const db = await openDB('veditor-db');
    try {
      const stored = await db.get('documents', doc.id);
      expect(stored.pdfBlob).toBeUndefined();
      expect(stored.fileData?.byteLength ?? 0).toBe(0);
    } finally {
      db.close();
    }

    const recent = await getRecentDocument(doc.id);
    expect(recent?.filePath).toBe('/books/huge.pdf');
    expect(recent?.fileSize).toBe(41 * 1024 * 1024);

    const reopened = await getDocumentSession(doc.id);
    expect(reopened?.annotations?.[0]?.[0]?.id).toBe('s1');
  });

  it('preserves dirty structural draft bytes on subsequent includeBytes=false save and clears them once clean', async () => {
    const size = 41 * 1024 * 1024;
    const structuralBytes = makePdfBytes(size, 99);
    const doc = makeSession({
      id: 'p1-huge-structural',
      nativeFilePath: '/books/structural.pdf',
      diskRevision: 'rev-1',
      fileData: structuralBytes,
      pageCount: 1,
      pages: [
        { pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }
      ],
      lastSavedAt: 1000,
      lastModifiedAt: 2000
    });

    // 1. Structural page delete/reorder persists full bytes while dirty
    await saveDocumentSession(doc, { includeBytes: true, rethrowOnError: true });

    // 2. Subsequent annotation/metadata write (includeBytes=false, still dirty) MUST keep those draft bytes
    await saveDocumentSession(
      {
        ...doc,
        annotations: { 0: [makeStroke('after-delete')] },
        lastModifiedAt: 2500
      },
      { includeBytes: false, rethrowOnError: true }
    );

    const afterMeta = await getDocumentSession(doc.id);
    expect(afterMeta?.fileData?.byteLength).toBe(size);
    expect(afterMeta?.fileData?.at(-1)).toBe(99);
    expect(afterMeta?.annotations?.[0]?.[0]?.id).toBe('after-delete');

    // 3. Once clean (saved or discarded), stored PDF bytes are cleared back to 0
    await saveDocumentSession(
      {
        ...doc,
        annotations: { 0: [makeStroke('after-delete')] },
        lastSavedAt: 3000,
        lastModifiedAt: 3000
      },
      { includeBytes: false, rethrowOnError: true }
    );

    const db = await openDB('veditor-db');
    try {
      const stored = await db.get('documents', doc.id);
      expect(stored.pdfBlob).toBeUndefined();
      expect(stored.fileData?.byteLength ?? 0).toBe(0);
    } finally {
      db.close();
    }
  });

  it('skips stale writes whose expectedEpoch is outdated after a newer save or delete', async () => {
    const id = 'p1-epoch-guard';
    const initialEpoch = getDocumentWriteEpoch(id);

    // Newer save advances epoch
    await saveDocumentSession(
      makeSession({ id, name: 'newer.pdf', annotations: { 0: [makeStroke('new-stroke')] }, lastModifiedAt: 2000 }),
      { includeBytes: true, rethrowOnError: true }
    );
    expect(getDocumentWriteEpoch(id)).toBeGreaterThan(initialEpoch);

    // Delayed post-open write carrying stale initialEpoch must be skipped
    await saveDocumentSession(
      makeSession({ id, name: 'stale.pdf', annotations: {}, lastModifiedAt: 1000 }),
      { includeBytes: true, expectedEpoch: initialEpoch, rethrowOnError: true }
    );

    const afterStale = await getDocumentSession(id);
    expect(afterStale?.name).toBe('newer.pdf');
    expect(afterStale?.annotations?.[0]?.[0]?.id).toBe('new-stroke');

    // Delete advances epoch and prevents stale resurrection
    const epochBeforeDelete = getDocumentWriteEpoch(id);
    await deleteRecentDocument(id);
    expect(getDocumentWriteEpoch(id)).toBeGreaterThan(epochBeforeDelete);

    await saveDocumentSession(
      makeSession({ id, name: 'resurrected.pdf', lastModifiedAt: 1500 }),
      { includeBytes: true, expectedEpoch: epochBeforeDelete, rethrowOnError: true }
    );
    expect(await getDocumentSession(id)).toBeUndefined();
    expect(await getRecentDocument(id)).toBeUndefined();
  });

  it('coalesces overlapping saveDocumentSession calls per doc while merging opts and resolving all waiters', async () => {
    const id = 'p1-coalesce-idb';
    const bytesV1 = makePdfBytes(32, 42);
    const s1 = makeSession({ id, name: 'v1.pdf', fileData: bytesV1, annotations: { 0: [makeStroke('s1')] }, lastModifiedAt: 100 });
    const s2 = makeSession({ id, name: 'v2.pdf', fileData: makePdfBytes(16, 1), annotations: { 0: [makeStroke('s2')] }, lastModifiedAt: 200 });
    const s3 = makeSession({ id, name: 'v3.pdf', fileData: makePdfBytes(64, 77), annotations: { 0: [makeStroke('s3')] }, lastModifiedAt: 300 });

    const p1 = saveDocumentSession(s1, { includeBytes: true, openedFromDisk: true, folderId: 'folder-a', fileSize: 100, rethrowOnError: true });
    const p2 = saveDocumentSession(s2, { includeBytes: false, folderId: 'folder-b', rethrowOnError: true });
    const p3 = saveDocumentSession(s3, { includeBytes: false, rethrowOnError: true });

    await Promise.all([p1, p2, p3]);

    const stored = await getDocumentSession(id);
    expect(stored?.name).toBe('v3.pdf');
    expect(stored?.annotations?.[0]?.[0]?.id).toBe('s3');
    // Merged includeBytes from p1 ensured s3's bytes replaced instead of keeping stale bytes
    expect(stored?.fileData?.byteLength).toBe(64);
    expect(stored?.fileData?.at(-1)).toBe(77);

    const recent = await getRecentDocument(id);
    expect(recent?.folderId).toBe('folder-b');
    expect(recent?.fileSize).toBe(100);
  });

  it('coalesces rapid background persists and cancels stale background writes on discard', async () => {
    const id = 'p1-coalesce-save';
    const doc = makeSession({
      id,
      name: 'library.pdf',
      fromLibrary: true,
      fileData: makePdfBytes(24, 1),
      annotations: { 0: [makeStroke('base')] },
      lastSavedAt: 1000,
      lastModifiedAt: 1000
    });
    store.setActiveDocument(doc);
    vi.stubGlobal('document', { getElementById: () => null });
    vi.stubGlobal('window', {
      __VEDITOR_ELECTRON__: {
        isElectron: true,
        platform: 'linux',
        readFile: async () => doc.fileData,
        writeFile: async () => true
      }
    });
    vi.spyOn(pdfExporter, 'exportPDF').mockImplementation(async () => makePdfBytes(24, 5));

    // Seed initial snapshot & native path so persistSessionInBackground runs
    doc.nativeFilePath = '/tmp/p1-coalesce-save.pdf';
    doc.lastModifiedAt = 1100;
    await saveActiveDocument();
    doc.annotations[0].push(makeStroke('second'));
    doc.lastModifiedAt = 1200;
    await saveActiveDocument();
    await flushPendingSessionSave();

    const saved = await getDocumentSession(id);
    expect(saved?.annotations?.[0]?.map((a) => a.id)).toEqual(['base', 'second']);

    // Verify discard cancels any queued stale background persist before flushing
    doc.annotations[0].push(makeStroke('unsaved-then-discarded'));
    doc.lastModifiedAt = 1300;
    const reverted = await discardDocumentChanges(id);
    expect(reverted).toBe(true);
    await flushPendingSessionSave();
    const afterDiscard = await getDocumentSession(id);
    expect(afterDiscard?.annotations?.[0]?.map((a) => a.id)).toEqual(['base', 'second']);
  });

  it('inspectDocumentSessionAvailability reads only <= 1029 header bytes from a 65 MiB pdfBlob', async () => {
    const id = 'p1-inspect-large';
    const fullSize = 65 * 1024 * 1024;
    const bigBytes = makePdfBytes(fullSize, 55);
    await saveDocumentSession(
      makeSession({ id, name: 'big.pdf', fileData: bigBytes }),
      { includeBytes: true, rethrowOnError: true }
    );

    const origArrayBuffer = Blob.prototype.arrayBuffer;
    const fullReads: number[] = [];
    const sliceReads: number[] = [];
    vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function (this: Blob) {
      if (this.size > 1029) fullReads.push(this.size);
      else sliceReads.push(this.size);
      return origArrayBuffer.call(this);
    });

    const availability = await inspectDocumentSessionAvailability(id);
    expect(availability.exists).toBe(true);
    expect(availability.byteLength).toBe(fullSize);
    expect(availability.headerBytes?.byteLength).toBe(1029);
    expect(Array.from(availability.headerBytes!.subarray(0, 5))).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(fullReads).toEqual([]);
    expect(sliceReads).toEqual([1029]);
  });

  it('cleans up fileHandles, autorecover, and localStorage position on deleteRecentDocument and emptyTrashDocuments', async () => {
    const trashedId = 'p1-trashed';
    const deletedId = 'p1-deleted';
    const keptId = 'p1-kept-notebook';

    for (const id of [trashedId, deletedId, keptId]) {
      await saveDocumentSession(
        makeSession({
          id,
          name: `${id}.pdf`,
          ...(id === keptId
            ? {
                notebook: {
                  paper: { pattern: 'lined', paperColor: '#fff', lineColor: '#ccc', spacing: 24, margin: false },
                  pageSize: 'a4',
                  orientation: 'portrait'
                }
              }
            : {})
        }),
        { includeBytes: true, rethrowOnError: true }
      );
      await savePersistedFileHandle(id, { kind: 'file', name: `${id}.pdf` });
      await idbWriteAutoRecoverSnapshot(id, JSON.stringify({ docId: id, savedAt: 100 }), 100);
      storageMap.set(`veditor:doc-pos:${id}`, JSON.stringify({ activePageIndex: 1 }));
    }

    await trashRecentDocument(trashedId);
    await emptyTrashDocuments();
    await deleteRecentDocument(deletedId);

    for (const id of [trashedId, deletedId]) {
      expect(await getRecentDocument(id)).toBeUndefined();
      expect(await getDocumentSession(id)).toBeUndefined();
      expect(await getPersistedFileHandle(id)).toBeUndefined();
      expect(storageMap.has(`veditor:doc-pos:${id}`)).toBe(false);
    }

    const remainingSnapshots = await idbListAutoRecoverSnapshots();
    expect(remainingSnapshots).toHaveLength(1);
    expect(JSON.parse(remainingSnapshots[0]).docId).toBe(keptId);

    expect(await getRecentDocument(keptId)).toBeDefined();
    expect(await getDocumentSession(keptId)).toBeDefined();
    expect(await getPersistedFileHandle(keptId)).toBeDefined();
    expect(storageMap.has(`veditor:doc-pos:${keptId}`)).toBe(true);
  });
});
