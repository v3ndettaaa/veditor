'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const SNAPSHOT_SUFFIX = '.snapshot.json';
const TEMP_PREFIX = '.veditor-ar-';

function hashDocKey(docId) {
  return createHash('sha256').update(String(docId)).digest('hex').slice(0, 32);
}

function isValidSnapshotShape(parsed) {
  return Boolean(
    parsed &&
      typeof parsed === 'object' &&
      parsed.version === 1 &&
      typeof parsed.docId === 'string' &&
      parsed.docId.length > 0 &&
      typeof parsed.savedAt === 'number' &&
      Number.isFinite(parsed.savedAt) &&
      parsed.annotations &&
      typeof parsed.annotations === 'object'
  );
}

async function bestEffortDirSync(dirPath) {
  let handle;
  try {
    handle = await fsp.open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems (e.g. Windows).
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

/**
 * Atomic, crash-consistent disk store for annotation-only AutoRecover snapshots.
 */
function createAutoRecoverStore(baseDir) {
  const queues = new Map();

  function enqueueDoc(docId, task) {
    const key = String(docId);
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tail = next.catch(() => {});
    queues.set(key, tail);
    tail.finally(() => {
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    });
    return next;
  }

  async function writeSnapshot(docId, jsonText, options) {
    if (typeof docId !== 'string' || !docId) {
      throw new Error('Invalid docId for AutoRecover snapshot');
    }
    if (typeof jsonText !== 'string' || !jsonText) {
      throw new Error('Invalid payload for AutoRecover snapshot');
    }

    return enqueueDoc(docId, async () => {
      const key = hashDocKey(docId);
      const finalPath = path.join(baseDir, `${key}${SNAPSHOT_SUFFIX}`);
      const tempPath = path.join(baseDir, `${TEMP_PREFIX}${key}-${randomUUID()}.tmp`);

      await fsp.mkdir(baseDir, { recursive: true, mode: 0o700 });

      let file;
      try {
        file = await fsp.open(tempPath, 'wx', 0o600);
        try {
          if (typeof options?.beforeCommit === 'function') {
            await options.beforeCommit(tempPath, finalPath, file);
          }
          await file.writeFile(jsonText, 'utf8');
          await file.sync();
        } finally {
          await file.close();
          file = undefined;
        }
        await fsp.rename(tempPath, finalPath);
        await bestEffortDirSync(baseDir);
        return { ok: true };
      } catch (err) {
        await fsp.unlink(tempPath).catch(() => {});
        throw err;
      }
    });
  }

  async function listSnapshots() {
    let entries;
    try {
      entries = await fsp.readdir(baseDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }

    const snapshots = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(baseDir, entry.name);
      if (entry.name.startsWith(TEMP_PREFIX) && entry.name.endsWith('.tmp')) {
        await fsp.unlink(fullPath).catch(() => {});
        continue;
      }
      if (!entry.name.endsWith(SNAPSHOT_SUFFIX)) continue;

      try {
        const raw = await fsp.readFile(fullPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!isValidSnapshotShape(parsed)) {
          await fsp.unlink(fullPath).catch(() => {});
          continue;
        }
        snapshots.push(parsed);
      } catch {
        // Corrupt or truncated snapshot -> discard cleanly without crashing startup.
        await fsp.unlink(fullPath).catch(() => {});
      }
    }

    snapshots.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return snapshots;
  }

  async function deleteSnapshot(docId) {
    if (typeof docId !== 'string' || !docId) return false;
    return enqueueDoc(docId, async () => {
      const key = hashDocKey(docId);
      const finalPath = path.join(baseDir, `${key}${SNAPSHOT_SUFFIX}`);
      try {
        await fsp.unlink(finalPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      return true;
    });
  }

  async function clearAll() {
    let entries;
    try {
      entries = await fsp.readdir(baseDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      throw err;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (
        entry.name.endsWith(SNAPSHOT_SUFFIX) ||
        (entry.name.startsWith(TEMP_PREFIX) && entry.name.endsWith('.tmp'))
      ) {
        await fsp.unlink(path.join(baseDir, entry.name)).catch(() => {});
      }
    }
    return true;
  }

  return {
    writeSnapshot,
    listSnapshots,
    deleteSnapshot,
    clearAll
  };
}

module.exports = { createAutoRecoverStore };
