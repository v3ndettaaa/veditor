import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import {
  AutoRecoverManager,
  type AutoRecoverBackend,
  buildAutoRecoverSnapshot,
  computeSnapshotSignature,
  validateAutoRecoverSnapshot
} from '../src/io/autorecover';
import { clampAutoRecoverIntervalMinutes, store } from '../src/core/store';

const require = createRequire(import.meta.url);
const { createAutoRecoverStore } = require('../electron/autorecover-store.cjs') as {
  createAutoRecoverStore: (baseDir: string) => {
    writeSnapshot: (
      docId: string,
      jsonText: string,
      options?: { beforeCommit?: (tmpPath: string, finalPath: string, file: unknown) => Promise<void> | void }
    ) => Promise<{ ok: boolean }>;
    listSnapshots: () => Promise<any[]>;
    deleteSnapshot: (docId: string) => Promise<boolean>;
    clearAll: () => Promise<boolean>;
  };
};

function makePenAnnotation(id: string, updatedAt = 1000): PenAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'pen',
    box: { x: 10, y: 20, width: 50, height: 30 },
    createdAt: updatedAt,
    updatedAt,
    opacity: 1,
    color: '#4f46e5',
    strokeWidth: 3,
    points: [
      { x: 10, y: 20, pressure: 0.5 },
      { x: 60, y: 50, pressure: 0.7 }
    ]
  };
}

function makeDocSession(overrides: Partial<DocumentSession> = {}): DocumentSession {
  return {
    id: 'doc-test-1',
    name: 'Lecture Notes.pdf',
    fileData: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
    pageCount: 5,
    pages: [],
    bookmarks: [],
    annotations: {
      0: [makePenAnnotation('ann-1', 2000)]
    },
    layers: {},
    activePageIndex: 2,
    createdAt: 1000,
    lastModifiedAt: 2000,
    lastSavedAt: 1000,
    ...overrides
  };
}

function createMemoryBackend() {
  const rows = new Map<string, string>();
  const writes: Array<{ docId: string; jsonText: string; savedAt: number }> = [];
  let shouldThrowOnWrite = false;

  const backend: AutoRecoverBackend = {
    async write(docId, jsonText, savedAt) {
      if (shouldThrowOnWrite) {
        throw new Error('ENOSPC: no space left on device');
      }
      rows.set(docId, jsonText);
      writes.push({ docId, jsonText, savedAt });
    },
    async list() {
      return Array.from(rows.values());
    },
    async delete(docId) {
      rows.delete(docId);
    },
    async clearAll() {
      rows.clear();
    }
  };

  return {
    backend,
    rows,
    writes,
    setThrowOnWrite(flag: boolean) {
      shouldThrowOnWrite = flag;
    }
  };
}

describe('Electron atomic AutoRecover disk store', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-ar-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes snapshots atomically with zero leftover .tmp files and avoids path traversal', async () => {
    const arStore = createAutoRecoverStore(tmpDir);
    const evilId = '../../../etc/passwd';
    const snap = buildAutoRecoverSnapshot(makeDocSession({ id: evilId }));

    await arStore.writeSnapshot(evilId, JSON.stringify(snap));

    const files = fs.readdirSync(tmpDir);
    expect(files.length).toBe(1);
    expect(files[0].endsWith('.snapshot.json')).toBe(true);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);

    const listed = await arStore.listSnapshots();
    expect(listed).toHaveLength(1);
    expect(listed[0].docId).toBe(evilId);
    expect(listed[0].annotationCount).toBe(1);
  });

  it('preserves the previous valid snapshot if an in-flight write aborts mid-way', async () => {
    const arStore = createAutoRecoverStore(tmpDir);
    const first = buildAutoRecoverSnapshot(makeDocSession({ id: 'doc-a', lastModifiedAt: 2000 }), {}, 2000);
    await arStore.writeSnapshot('doc-a', JSON.stringify(first));

    const second = buildAutoRecoverSnapshot(
      makeDocSession({
        id: 'doc-a',
        lastModifiedAt: 5000,
        annotations: { 0: [makePenAnnotation('ann-1', 2000), makePenAnnotation('ann-2', 5000)] }
      }),
      {},
      5000
    );

    await expect(
      arStore.writeSnapshot('doc-a', JSON.stringify(second), {
        beforeCommit: async (_tmpPath, _finalPath, file: any) => {
          await file.writeFile('{"version":1,"truncated":', 'utf8');
          throw new Error('Simulated crash during write');
        }
      })
    ).rejects.toThrow('Simulated crash during write');

    const files = fs.readdirSync(tmpDir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);

    const listed = await arStore.listSnapshots();
    expect(listed).toHaveLength(1);
    expect(listed[0].savedAt).toBe(2000);
    expect(listed[0].annotationCount).toBe(1);
  });

  it('cleans up corrupt snapshot files and orphan .tmp files on list, and supports delete/clearAll', async () => {
    const arStore = createAutoRecoverStore(tmpDir);
    const valid = buildAutoRecoverSnapshot(makeDocSession({ id: 'doc-ok' }), {}, 3000);
    await arStore.writeSnapshot('doc-ok', JSON.stringify(valid));

    fs.writeFileSync(path.join(tmpDir, 'corrupt.snapshot.json'), '{not-valid-json', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.veditor-ar-orphan.tmp'), 'partial', 'utf8');

    const listed = await arStore.listSnapshots();
    expect(listed).toHaveLength(1);
    expect(listed[0].docId).toBe('doc-ok');

    const remainingAfterList = fs.readdirSync(tmpDir);
    expect(remainingAfterList).toHaveLength(1);
    expect(remainingAfterList[0].endsWith('.snapshot.json')).toBe(true);

    await arStore.deleteSnapshot('doc-ok');
    expect(await arStore.listSnapshots()).toEqual([]);

    await arStore.writeSnapshot('doc-ok', JSON.stringify(valid));
    await arStore.clearAll();
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });
});

describe('AutoRecoverManager behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never serializes PDF fileData/pdfBlob and only snapshots dirty writable documents', async () => {
    const mem = createMemoryBackend();
    const manager = new AutoRecoverManager(mem.backend);

    const dirtyDoc = makeDocSession({ id: 'dirty-1', lastModifiedAt: 5000, lastSavedAt: 1000 });
    const cleanDoc = makeDocSession({ id: 'clean-1', lastModifiedAt: 1000, lastSavedAt: 1000 });
    const readOnlyDoc = makeDocSession({ id: 'ro-1', readOnly: true, lastModifiedAt: 5000, lastSavedAt: 1000 });

    manager.setDocumentsProvider(() => [dirtyDoc, cleanDoc, readOnlyDoc]);
    manager.setDirtyPredicate((id) => {
      if (id === 'dirty-1') return true;
      if (id === 'ro-1') return true;
      return false;
    });
    manager.setRotationsProvider(() => ({ 0: 90 }));

    await manager.runSnapshotCycle();

    expect(mem.writes).toHaveLength(1);
    expect(mem.writes[0].docId).toBe('dirty-1');

    const parsed = JSON.parse(mem.writes[0].jsonText);
    expect(parsed).not.toHaveProperty('fileData');
    expect(parsed).not.toHaveProperty('pdfBlob');
    expect(parsed.pageRotations).toEqual({ 0: 90 });

    const validated = validateAutoRecoverSnapshot(mem.writes[0].jsonText);
    expect(validated?.docId).toBe('dirty-1');
    expect(validated?.annotationCount).toBe(1);

    // Calling again without changes skips I/O
    await manager.runSnapshotCycle();
    expect(mem.writes).toHaveLength(1);

    // Adding a new stroke updates signature and writes again
    dirtyDoc.annotations[0].push(makePenAnnotation('ann-2', 6000));
    dirtyDoc.lastModifiedAt = 6000;
    await manager.runSnapshotCycle();
    expect(mem.writes).toHaveLength(2);
  });

  it('defers snapshot capture while inking/scrolling is active so input never stalls', async () => {
    const mem = createMemoryBackend();
    const manager = new AutoRecoverManager(mem.backend);
    const dirtyDoc = makeDocSession({ id: 'ink-doc', lastModifiedAt: 4000, lastSavedAt: 1000 });

    let busy = true;
    manager.setDocumentsProvider(() => [dirtyDoc]);
    manager.setDirtyPredicate(() => true);
    manager.setBusyPredicate(() => busy);
    manager.configure({ enabled: true, intervalMinutes: 1 });

    // Interval fires at 1 minute while user is mid-stroke
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mem.writes).toHaveLength(0);

    // Stylus lifts; deferred retry writes shortly after
    busy = false;
    await vi.advanceTimersByTimeAsync(1500);
    expect(mem.writes).toHaveLength(1);

    manager.stop();
  });

  it('applies interval changes immediately and handles write failures gracefully without crashing', async () => {
    const mem = createMemoryBackend();
    const manager = new AutoRecoverManager(mem.backend);
    const dirtyDoc = makeDocSession({ id: 'cfg-doc', lastModifiedAt: 3000, lastSavedAt: 1000 });
    const errors: unknown[] = [];

    manager.setDocumentsProvider(() => [dirtyDoc]);
    manager.setDirtyPredicate(() => true);
    manager.setErrorHandler((err) => errors.push(err));
    manager.configure({ enabled: true, intervalMinutes: 10 });

    // 2 minutes is before 10m interval -> no write yet
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(mem.writes).toHaveLength(0);

    // User changes interval to 1 minute -> takes effect immediately
    manager.configure({ enabled: true, intervalMinutes: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mem.writes).toHaveLength(1);

    // Simulate disk error -> non-fatal and triggers error handler
    mem.setThrowOnWrite(true);
    dirtyDoc.lastModifiedAt = 9000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toHaveLength(1);

    // Recovery after disk error + clean delete
    mem.setThrowOnWrite(false);
    await manager.runSnapshotCycle();
    expect(mem.writes).toHaveLength(2);
    expect(await manager.listRecoverableSnapshots()).toHaveLength(1);

    await manager.deleteSnapshot('cfg-doc');
    expect(await manager.listRecoverableSnapshots()).toHaveLength(0);

    const sig = computeSnapshotSignature(dirtyDoc);
    manager.markSnapshotSignature('cfg-doc', sig);
    manager.stop();
  });
});

describe('AutoRecover settings in store', () => {
  afterEach(() => {
    store.resetSettingsToDefault();
  });

  it('clamps interval minutes cleanly to 1..30 and preserves defaults on reset', () => {
    expect(clampAutoRecoverIntervalMinutes(0)).toBe(1);
    expect(clampAutoRecoverIntervalMinutes(-10)).toBe(1);
    expect(clampAutoRecoverIntervalMinutes(45)).toBe(30);
    expect(clampAutoRecoverIntervalMinutes(7.6)).toBe(8);
    expect(clampAutoRecoverIntervalMinutes('invalid')).toBe(5);

    expect(store.appSettings.autoRecoverEnabled).toBe(true);
    expect(store.appSettings.autoRecoverIntervalMinutes).toBe(5);

    store.updateAppSettings({ autoRecoverEnabled: false, autoRecoverIntervalMinutes: 99 });
    expect(store.appSettings.autoRecoverEnabled).toBe(false);
    expect(store.appSettings.autoRecoverIntervalMinutes).toBe(30);

    store.resetSettingsToDefault();
    expect(store.appSettings.autoRecoverEnabled).toBe(true);
    expect(store.appSettings.autoRecoverIntervalMinutes).toBe(5);
  });
});
