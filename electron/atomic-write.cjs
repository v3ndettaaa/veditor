'use strict';

const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const writing = new Set();
const cloneFlags = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function conflict() {
  return failure('CONFLICT', 'PDF changed or was replaced during save');
}

function writeFailure(error) {
  return {
    ok: false, code: error.code || 'WRITE_FAILED',
    conflict: error.code === 'CONFLICT', error: error.message || String(error)
  };
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash;
}

const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].join(':');

// Resolve the parent even for new files. A dangling symlink is not a free name.
async function inspect(path) {
  const entry = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const target = entry ? await fs.realpath(path) : join(await fs.realpath(dirname(path)), basename(path));
  const parent = identity(await fs.stat(dirname(target), { bigint: true }));
  if (!entry) return { existed: false, target, parent };
  const stat = await fs.stat(target, { bigint: true });
  if (!stat.isFile()) throw failure('INVALID_TARGET', 'Expected a regular PDF file');
  return {
    existed: true, target, parent, id: identity(stat),
    size: String(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs),
    mode: Number(stat.mode & 0o777n)
  };
}

function checkState(actual, expected) {
  if (actual.existed !== expected.existed || actual.target !== expected.target ||
      actual.parent !== expected.parent || actual.id !== expected.id ||
      actual.size !== expected.size || actual.mtime !== expected.mtime ||
      actual.ctime !== expected.ctime || actual.mode !== expected.mode) throw conflict();
}

async function checkSource(destination, sourcePath) {
  if (!sourcePath) return;
  const source = await inspect(sourcePath).catch(error => {
    // A disconnected source drive must not prevent recovery to a fresh name.
    if (error.code === 'ENOENT' && !destination.existed) return null;
    throw error;
  });
  if (!source) return;
  if (source.target === destination.target || (source.existed && source.id === destination.id)) {
    throw failure('SAME_FILE', 'Choose a different file for the exported copy');
  }
}

// Capture in the main process as soon as the user confirms the picker.
async function captureDestinationState(path, sourcePath) {
  const state = await inspect(path);
  await checkSource(state, sourcePath);
  if (state.existed) {
    state.revision = (await hashFile(state.target)).digest('hex');
    checkState(await inspect(path), state);
  }
  return state;
}

async function beginWrite(path, expectedRevision, options = {}) {
  const state = await inspect(path);
  const { destinationState, disallowSameFileAs } = options;
  if (destinationState) {
    if (expectedRevision) throw conflict();
    checkState(state, destinationState);
    expectedRevision = destinationState.revision;
  }
  // An unversioned write may only create a new file.
  if (state.existed !== Boolean(expectedRevision)) throw conflict();
  if (state.existed && !/^[0-9a-f]{64}$/.test(expectedRevision)) throw conflict();
  await checkSource(state, disallowSameFileAs);
  if (state.existed) await fs.access(state.target, constants.W_OK);
  const { target } = state;
  if (writing.has(target)) throw failure('EBUSY', 'Another save is in progress');
  writing.add(target);
  return {
    target, mode: state.mode, revision: expectedRevision,
    temp: join(dirname(target), `.veditor-${randomUUID()}.tmp`),
    async verify() {
      await checkSource(state, disallowSameFileAs);
      checkState(await inspect(path), state);
    }
  };
}

// A reflink gives an independent backup even if another process retains a
// writable handle to the previous inode. Node copies when cloning is unavailable.
async function backupOriginal(session, delta) {
  const { target, revision } = session;
  const backup = join(dirname(target), `.${basename(target)}.veditor.bak`);
  const temp = join(dirname(target), `.veditor-bak-${randomUUID()}.tmp`);
  await fs.copyFile(target, temp, cloneFlags);
  try {
    await fs.chmod(temp, 0o600);
    const hash = await hashFile(temp);
    const next = delta && hash.copy().update(delta).digest('hex');
    if (hash.digest('hex') !== revision) throw conflict();
    const file = await fs.open(temp, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await session.verify();
    await fs.rename(temp, backup);
    return next;
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

// Persist directory entries where the volume supports it. A completed rename
// must not be reported as a failed write if directory sync is unavailable.
async function syncDirectory(target) {
  if (process.platform === 'win32') return;
  let dir;
  try {
    dir = await fs.open(dirname(target), 'r');
    await dir.sync();
  } catch (error) {
    console.warn('Could not sync PDF directory:', error.code);
  } finally {
    await dir?.close().catch(() => {});
  }
}

async function publish(session, delta) {
  await session.verify();
  const { target, temp } = session;
  if (!session.revision) {
    // link publishes the fully synced file atomically without replacing a
    // concurrent creation. Never fall back to rename on an unsupported volume.
    try {
      await fs.link(temp, target);
    } catch (error) {
      if (error.code === 'EEXIST') throw conflict();
      throw error;
    }
    await fs.unlink(temp).catch(() => {});
    await syncDirectory(target);
    return;
  }

  const next = await backupOriginal(session, delta);
  await syncDirectory(target);
  // Node has no conditional rename for an existing file. Keep the final
  // identity/metadata check immediately adjacent to the atomic replacement.
  await session.verify();
  await fs.rename(temp, target);
  await syncDirectory(target);
  return next;
}

async function writeAll(file, bytes, position = null) {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.byteLength - offset, position === null ? null : position + offset);
    if (!bytesWritten) throw failure('EIO', 'Short write while staging PDF');
    offset += bytesWritten;
  }
}

async function writePdfAtomically(path, bytes, expectedRevision, options) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const stream = await createAtomicPdfWriteStream(path, expectedRevision, options, buffer.length);
  try {
    await stream.writeChunk(buffer);
    return await stream.commit();
  } finally {
    await stream.abort();
  }
}

async function createAtomicPdfWriteStream(path, expectedRevision, options, expectedSize) {
  const session = await beginWrite(path, expectedRevision, options);
  const { target, mode, temp } = session;
  let file;
  try {
    file = await fs.open(temp, 'wx', 0o600);
  } catch (error) {
    writing.delete(target);
    throw error;
  }

  const hash = createHash('sha256');
  let finished = false;
  let written = 0;
  return {
    async writeChunk(chunk) {
      if (finished) throw new Error('Write stream already closed');
      await writeAll(file, chunk);
      hash.update(chunk);
      written += chunk.byteLength;
    },
    async commit() {
      if (finished) throw new Error('Write stream already closed');
      finished = true;
      try {
        try {
          if (!written || (expectedSize !== undefined && written !== expectedSize) ||
              (await file.stat()).size !== written) throw failure('EIO', 'Incomplete PDF write');
          if (mode !== undefined) await file.chmod(mode);
          await file.sync();
        } finally {
          await file.close();
        }
        await publish(session);
        return { ok: true, revision: hash.digest('hex') };
      } catch (error) {
        await fs.unlink(temp).catch(() => {});
        throw error;
      } finally {
        writing.delete(target);
      }
    },
    async abort() {
      if (finished) return;
      finished = true;
      await file.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      writing.delete(target);
    }
  };
}

// Ordinary Save uses the original revision. Save As verifies the cloned
// source independently of the selected destination's revision.
async function writePdfIncrementally(sourcePath, destPath, deltaBytes, expectedRevision, sourceRevision, options) {
  const copy = !expectedRevision;
  const session = await beginWrite(destPath, expectedRevision,
    copy ? { ...options, disallowSameFileAs: sourcePath } : options);
  const { target, mode, temp } = session;
  let staged = false;
  try {
    const realSource = await fs.realpath(sourcePath).catch(error => {
      if (error.code === 'ENOENT') {
        if (copy) throw failure('SOURCE_CHANGED', 'Source PDF is no longer available');
        throw conflict();
      }
      throw error;
    });
    if (!copy && realSource !== target) throw conflict();
    if (!copy && deltaBytes.byteLength === 0) {
      if ((await hashFile(target)).digest('hex') !== expectedRevision) throw conflict();
      await session.verify();
      return { ok: true, revision: expectedRevision };
    }

    await fs.copyFile(realSource, temp, cloneFlags);
    staged = true;
    await fs.chmod(temp, 0o600);
    if (copy && (!sourceRevision || (await hashFile(temp)).digest('hex') !== sourceRevision)) {
      throw failure('SOURCE_CHANGED', 'Source PDF changed since opening');
    }
    const file = await fs.open(temp, 'r+');
    try {
      const baseSize = (await file.stat()).size;
      const buffer = Buffer.from(deltaBytes.buffer, deltaBytes.byteOffset, deltaBytes.byteLength);
      await writeAll(file, buffer, baseSize);
      if ((await file.stat()).size !== baseSize + buffer.length) throw failure('EIO', 'Incomplete PDF append');
      if (mode !== undefined) await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    const revision = await publish(session, copy ? undefined : deltaBytes);
    return { ok: true, revision };
  } catch (error) {
    if (staged) await fs.unlink(temp).catch(() => {});
    throw error;
  } finally {
    writing.delete(target);
  }
}

module.exports = {
  captureDestinationState, writeFailure,
  writePdfAtomically, createAtomicPdfWriteStream, writePdfIncrementally
};
