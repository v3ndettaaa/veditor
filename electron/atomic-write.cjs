'use strict';

const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const writing = new Set();
const cloneFlags = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;
const UNSUPPORTED_HARDLINK_CODES = new Set([
  'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM', 'EINVAL'
]);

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

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Buffer.from(bytes);
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash;
}

const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].join(':');

function sameLexicalPath(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function narrowGroupMode(mode) {
  const otherBits = mode & 0o007;
  return (mode & 0o700) | ((mode & 0o070) & (otherBits << 3)) | otherBits;
}

function truncateUtf8(str, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function backupCandidates(target) {
  const dir = dirname(target);
  const name = basename(target);
  const full = `.${name}.veditor.bak`;
  const nameHash = createHash('sha256').update(name).digest('hex').slice(0, 16);
  const compact = `.${truncateUtf8(name, 200)}-${nameHash}.veditor.bak`;
  const minimal = `.veditor-${nameHash}.bak`;
  const candidates = [];
  const fullBytes = Buffer.byteLength(full, 'utf8');
  if (fullBytes <= 255) {
    candidates.push(join(dir, full));
  }
  const compactBytes = Buffer.byteLength(compact, 'utf8');
  if (compact !== full && compactBytes <= 255 && (fullBytes > 255 || compactBytes < fullBytes)) {
    candidates.push(join(dir, compact));
  }
  if (minimal !== full && minimal !== compact) {
    candidates.push(join(dir, minimal));
  }
  return candidates;
}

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
    mode: Number(stat.mode & 0o777n),
    ...(process.platform === 'win32' ? {} : { gid: Number(stat.gid) })
  };
}

function checkState(actual, expected) {
  if (actual.existed !== expected.existed || actual.target !== expected.target ||
      actual.parent !== expected.parent || actual.id !== expected.id ||
      actual.size !== expected.size || actual.mtime !== expected.mtime ||
      actual.ctime !== expected.ctime || actual.mode !== expected.mode ||
      actual.gid !== expected.gid) throw conflict();
}

async function checkSource(destination, sourcePath) {
  if (!sourcePath) return;
  if (sameLexicalPath(sourcePath, destination.target)) {
    throw failure('SAME_FILE', 'Choose a different file for the exported copy');
  }
  const source = await inspect(sourcePath).catch(async error => {
    // A missing source folder or disconnected drive must not prevent recovery
    // to a fresh name or an existing destination verified to be a different file.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      if (!destination.existed) return null;
      const currentTarget = await fs.stat(destination.target, { bigint: true }).catch(statError => {
        if (statError.code === 'ENOENT' || statError.code === 'ENOTDIR') throw conflict();
        throw statError;
      });
      if (!currentTarget.isFile() || identity(currentTarget) !== destination.id) {
        throw conflict();
      }
      return null;
    }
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
    path, target, parent: state.parent, mode: state.mode, gid: state.gid, revision: expectedRevision,
    temp: join(dirname(target), `.veditor-${randomUUID()}.tmp`),
    async verify() {
      await checkSource(state, disallowSameFileAs);
      checkState(await inspect(path), state);
    }
  };
}

async function applyTargetPermissions(file, session) {
  const { mode, gid } = session;
  if (mode === undefined) return;
  if (process.platform === 'win32') {
    await file.chmod(mode);
    return;
  }
  let effectiveMode = mode;
  if (gid !== undefined) {
    const tempStat = await file.stat();
    if (tempStat.gid !== gid) {
      let preserved = false;
      try {
        await file.chown(tempStat.uid, gid);
        preserved = (await file.stat()).gid === gid;
      } catch {
        preserved = false;
      }
      if (!preserved) {
        effectiveMode = narrowGroupMode(mode);
      }
    }
  }
  await file.chmod(effectiveMode);
}

async function updateHashFromFileRange(hash, filePath, start, length, expectedHash) {
  if (!length) {
    if (expectedHash && createHash('sha256').digest('hex') !== expectedHash) {
      throw failure('EIO', 'Staged incremental PDF delta mismatch');
    }
    return;
  }
  const verify = expectedHash ? createHash('sha256') : null;
  let read = 0;
  for await (const chunk of createReadStream(filePath, {
    start,
    end: start + length - 1,
    highWaterMark: 1024 * 1024
  })) {
    hash.update(chunk);
    verify?.update(chunk);
    read += chunk.byteLength;
  }
  if (read !== length || (verify && verify.digest('hex') !== expectedHash)) {
    throw failure('EIO', 'Staged incremental PDF delta mismatch');
  }
}

async function renameBackup(temp, target, verify) {
  const candidates = backupCandidates(target);
  let lastError;
  for (const backup of candidates) {
    await verify();
    try {
      await fs.rename(temp, backup);
      return backup;
    } catch (error) {
      if (error.code === 'ENAMETOOLONG') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

// A reflink gives an independent backup even if another process retains a
// writable handle to the previous inode. Node copies when cloning is unavailable.
async function backupOriginal(session, deltaSource) {
  const { target, revision } = session;
  const temp = join(dirname(target), `.veditor-bak-${randomUUID()}.tmp`);
  await fs.copyFile(target, temp, cloneFlags);
  try {
    await fs.chmod(temp, 0o600);
    const hash = await hashFile(temp);
    let next;
    if (deltaSource) {
      const combined = hash.copy();
      if (hash.digest('hex') !== revision) throw conflict();
      if (Buffer.isBuffer(deltaSource) || ArrayBuffer.isView(deltaSource)) {
        combined.update(deltaSource);
      } else {
        await updateHashFromFileRange(
          combined, deltaSource.path, deltaSource.start, deltaSource.length, deltaSource.expectedHash
        );
      }
      next = combined.digest('hex');
    } else if (hash.digest('hex') !== revision) {
      throw conflict();
    }
    const file = await fs.open(temp, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await renameBackup(temp, target, () => session.verify());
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

async function isSameEntryIdentity(entryPath, expectedId) {
  try {
    const st = await fs.lstat(entryPath, { bigint: true });
    return st.isFile() && identity(st) === expectedId;
  } catch {
    return false;
  }
}

async function unlinkIfSameIdentity(entryPath, expectedId, closeBeforeUnlink) {
  if (process.platform !== 'win32') {
    if (await isSameEntryIdentity(entryPath, expectedId)) {
      await fs.unlink(entryPath).catch(() => {});
    }
    await closeBeforeUnlink();
    return;
  }
  const matchesBeforeClose = await isSameEntryIdentity(entryPath, expectedId);
  await closeBeforeUnlink();
  if (matchesBeforeClose && await isSameEntryIdentity(entryPath, expectedId)) {
    await fs.unlink(entryPath).catch(() => {});
  }
}

async function publishNewFileExclusive(session) {
  await session.verify();
  const { path: userPath, target, parent, temp } = session;
  let dest;
  try {
    dest = await fs.open(target, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw conflict();
    if (error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP' || error.code === 'ENOSYS') {
      throw failure('ENOTSUP', 'This volume cannot create a new PDF safely without risking overwrite');
    }
    throw error;
  }

  let createdId;
  let src;
  const closeDest = async () => {
    if (!dest) return;
    const handle = dest;
    dest = null;
    await handle.close().catch(() => {});
  };
  try {
    createdId = identity(await dest.stat({ bigint: true }));
    src = await fs.open(temp, 'r');
    const expectedBytes = (await src.stat()).size;
    const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(64 * 1024, expectedBytes || 1)));
    let copied = 0;
    while (copied < expectedBytes) {
      const toRead = Math.min(buf.length, expectedBytes - copied);
      const { bytesRead } = await src.read(buf, 0, toRead, copied);
      if (!bytesRead) throw failure('EIO', 'Unexpected end of staged PDF');
      await writeAll(dest, buf.subarray(0, bytesRead));
      copied += bytesRead;
    }
    const finalStat = await dest.stat({ bigint: true });
    if (finalStat.size !== BigInt(expectedBytes) || identity(finalStat) !== createdId) {
      throw failure('EIO', 'Incomplete PDF publish');
    }
    await dest.sync();
    // Verify while dest is still open (preventing inode reuse on Unix) that the
    // user path still refers to our created regular file at the same target.
    const published = await inspect(userPath).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw conflict();
      throw error;
    });
    if (!published.existed || published.target !== target ||
        published.parent !== parent || published.id !== createdId ||
        published.size !== String(expectedBytes)) {
      throw conflict();
    }
    await closeDest();
  } catch (error) {
    if (createdId) {
      await unlinkIfSameIdentity(target, createdId, closeDest);
    } else {
      await closeDest();
    }
    throw error;
  } finally {
    await src?.close().catch(() => {});
    await closeDest();
  }
  await fs.unlink(temp).catch(() => {});
  await syncDirectory(target);
}

async function publish(session, deltaSource) {
  await session.verify();
  const { target, temp } = session;
  if (!session.revision) {
    // Prefer hard link: atomic and non-replacing on POSIX/NTFS. On volumes
    // without hard-link support (e.g. FAT32/exFAT/some FUSE mounts), fall back
    // to O_CREAT|O_EXCL copy rather than rename so a concurrent creation is
    // never clobbered.
    try {
      await fs.link(temp, target);
      await fs.unlink(temp).catch(() => {});
      await syncDirectory(target);
      return;
    } catch (error) {
      if (error.code === 'EEXIST') throw conflict();
      if (!UNSUPPORTED_HARDLINK_CODES.has(error.code)) throw error;
    }
    await publishNewFileExclusive(session);
    return;
  }

  const next = await backupOriginal(session, deltaSource);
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
  const buffer = toBuffer(bytes);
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
  const { target, temp } = session;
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
  let abortPromise;
  return {
    async writeChunk(chunk) {
      if (finished) throw new Error('Write stream already closed');
      const bytes = toBuffer(chunk);
      if (expectedSize !== undefined && written + bytes.byteLength > expectedSize) {
        throw failure('EIO', 'PDF write exceeded expected size');
      }
      if (!bytes.byteLength) return;
      await writeAll(file, bytes);
      if (finished) throw new Error('Write stream already closed');
      hash.update(bytes);
      written += bytes.byteLength;
    },
    async commit() {
      if (finished) throw new Error('Write stream already closed');
      finished = true;
      try {
        try {
          if (!written || (expectedSize !== undefined && written !== expectedSize) ||
              (await file.stat()).size !== written) throw failure('EIO', 'Incomplete PDF write');
          await applyTargetPermissions(file, session);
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
    abort() {
      if (abortPromise) return abortPromise;
      if (finished) return Promise.resolve();
      finished = true;
      abortPromise = (async () => {
        await file.close().catch(() => {});
        await fs.unlink(temp).catch(() => {});
        writing.delete(target);
      })();
      return abortPromise;
    }
  };
}

// Ordinary Save uses the original revision. Save As verifies the cloned
// source independently of the selected destination's revision.
async function createAtomicPdfIncrementalWriteStream(
  sourcePath, destPath, expectedRevision, sourceRevision, options, expectedDeltaSize
) {
  if (expectedDeltaSize !== undefined && (!Number.isSafeInteger(expectedDeltaSize) || expectedDeltaSize < 0)) {
    throw failure('EINVAL', 'Invalid incremental delta size');
  }
  const copy = !expectedRevision;
  const session = await beginWrite(destPath, expectedRevision,
    copy ? { ...options, disallowSameFileAs: sourcePath } : options);
  const { target, temp } = session;
  let staged = false;
  let file;
  try {
    const realSource = await fs.realpath(sourcePath).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        if (copy) throw failure('SOURCE_CHANGED', 'Source PDF is no longer available');
        throw conflict();
      }
      throw error;
    });
    if (!copy && realSource !== target) throw conflict();

    if (!copy && expectedDeltaSize === 0) {
      let finished = false;
      let abortPromise;
      return {
        noop: true,
        async writeChunk(chunk) {
          if (finished) throw new Error('Write stream already closed');
          if (toBuffer(chunk).byteLength > 0) {
            throw failure('EIO', 'Unexpected delta bytes for empty incremental save');
          }
        },
        async commit() {
          if (finished) throw new Error('Write stream already closed');
          finished = true;
          try {
            if ((await hashFile(target)).digest('hex') !== expectedRevision) throw conflict();
            await session.verify();
            return { ok: true, revision: expectedRevision };
          } finally {
            writing.delete(target);
          }
        },
        abort() {
          if (abortPromise) return abortPromise;
          if (finished) return Promise.resolve();
          finished = true;
          abortPromise = Promise.resolve().then(() => {
            writing.delete(target);
          });
          return abortPromise;
        }
      };
    }

    await fs.copyFile(realSource, temp, cloneFlags);
    staged = true;
    await fs.chmod(temp, 0o600);
    if (copy && (!sourceRevision || (await hashFile(temp)).digest('hex') !== sourceRevision)) {
      throw failure('SOURCE_CHANGED', 'Source PDF changed since opening');
    }
    file = await fs.open(temp, 'r+');
    const baseSize = (await file.stat()).size;
    const deltaHash = createHash('sha256');
    let finished = false;
    let written = 0;
    let abortPromise;
    return {
      async writeChunk(chunk) {
        if (finished) throw new Error('Write stream already closed');
        const bytes = toBuffer(chunk);
        if (expectedDeltaSize !== undefined && written + bytes.byteLength > expectedDeltaSize) {
          throw failure('EIO', 'Incremental PDF delta exceeded expected size');
        }
        if (!bytes.byteLength) return;
        await writeAll(file, bytes, baseSize + written);
        if (finished) throw new Error('Write stream already closed');
        deltaHash.update(bytes);
        written += bytes.byteLength;
      },
      async commit() {
        if (finished) throw new Error('Write stream already closed');
        finished = true;
        try {
          try {
            if ((expectedDeltaSize !== undefined && written !== expectedDeltaSize) ||
                (await file.stat()).size !== baseSize + written) {
              throw failure('EIO', 'Incomplete PDF append');
            }
            await applyTargetPermissions(file, session);
            await file.sync();
          } finally {
            await file.close();
          }
          const deltaSource = copy
            ? undefined
            : { path: temp, start: baseSize, length: written, expectedHash: deltaHash.digest('hex') };
          const revision = await publish(session, deltaSource);
          return { ok: true, revision };
        } catch (error) {
          await fs.unlink(temp).catch(() => {});
          throw error;
        } finally {
          writing.delete(target);
        }
      },
      abort() {
        if (abortPromise) return abortPromise;
        if (finished) return Promise.resolve();
        finished = true;
        abortPromise = (async () => {
          await file.close().catch(() => {});
          await fs.unlink(temp).catch(() => {});
          writing.delete(target);
        })();
        return abortPromise;
      }
    };
  } catch (error) {
    await file?.close().catch(() => {});
    if (staged) await fs.unlink(temp).catch(() => {});
    writing.delete(target);
    throw error;
  }
}

async function writePdfIncrementally(sourcePath, destPath, deltaBytes, expectedRevision, sourceRevision, options) {
  const buffer = toBuffer(deltaBytes);
  const stream = await createAtomicPdfIncrementalWriteStream(
    sourcePath, destPath, expectedRevision, sourceRevision, options, buffer.length
  );
  try {
    if (buffer.length > 0) await stream.writeChunk(buffer);
    return await stream.commit();
  } finally {
    await stream.abort();
  }
}

function isMainFrameDocumentNavigation(details, _url, legacyIsInPlace, legacyIsMainFrame) {
  const isMainFrame = typeof details?.isMainFrame === 'boolean'
    ? details.isMainFrame
    : Boolean(legacyIsMainFrame);
  const isSameDocument = typeof details?.isSameDocument === 'boolean'
    ? details.isSameDocument
    : Boolean(legacyIsInPlace);
  return isMainFrame && !isSameDocument;
}

function createAtomicWriteSessionRegistry() {
  const active = new Map();
  const pendingAborts = new Set();

  function trackAbort(stream) {
    const p = Promise.resolve()
      .then(() => stream.abort())
      .catch(error => console.warn('PDF write cleanup failed:', error))
      .finally(() => pendingAborts.delete(p));
    pendingAborts.add(p);
    return p;
  }

  function isSenderGone(sender) {
    if (!sender) return false;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return true;
    if (typeof sender.isCrashed === 'function' && sender.isCrashed()) return true;
    return false;
  }

  async function begin(sender, createStream) {
    if (isSenderGone(sender)) return { ok: false, error: 'Renderer unavailable' };

    let abandoned = false;
    let settled = false;
    let stream;
    let writeId;
    let resolveInFlight;
    let inFlightPromise;

    const finishInFlight = () => {
      settled = true;
      if (resolveInFlight) {
        const resolveFn = resolveInFlight;
        resolveInFlight = undefined;
        resolveFn();
      }
    };

    const detach = () => {
      if (writeId) active.delete(writeId);
      if (!sender) return;
      sender.off('destroyed', abandon);
      sender.off('render-process-gone', abandon);
      sender.off('did-start-navigation', onStartNavigation);
      sender.off('did-navigate', abandon);
      sender.off('dom-ready', abandon);
    };
    const abandon = () => {
      abandoned = true;
      detach();
      if (stream) {
        trackAbort(stream);
      } else if (!settled && !inFlightPromise) {
        inFlightPromise = new Promise(resolveFn => {
          resolveInFlight = resolveFn;
        });
        pendingAborts.add(inFlightPromise);
        inFlightPromise.finally(() => pendingAborts.delete(inFlightPromise));
      }
    };
    const onStartNavigation = (details, url, isInPlace, isMainFrame) => {
      if (isMainFrameDocumentNavigation(details, url, isInPlace, isMainFrame)) {
        abandon();
      }
    };

    if (sender) {
      sender.once('destroyed', abandon);
      sender.once('render-process-gone', abandon);
      sender.on('did-start-navigation', onStartNavigation);
      sender.once('did-navigate', abandon);
      sender.once('dom-ready', abandon);
    }

    try {
      while (pendingAborts.size > 0) {
        const toWait = [...pendingAborts].filter(p => p !== inFlightPromise);
        if (!toWait.length) break;
        await Promise.allSettled(toWait);
        if (abandoned || isSenderGone(sender)) {
          detach();
          return { ok: false, error: 'Renderer unavailable' };
        }
      }
      if (abandoned || isSenderGone(sender)) {
        detach();
        return { ok: false, error: 'Renderer unavailable' };
      }

      stream = await createStream();

      if (abandoned || isSenderGone(sender)) {
        detach();
        await trackAbort(stream);
        return { ok: false, error: 'Renderer unavailable' };
      }

      if (stream.noop) {
        detach();
        return await stream.commit();
      }

      writeId = randomUUID();
      active.set(writeId, { stream, detach, sender });
      return { ok: true, writeId };
    } catch (err) {
      detach();
      if (stream) await trackAbort(stream);
      throw err;
    } finally {
      finishInFlight();
    }
  }

  async function writeChunk(writeId, chunk, sender) {
    const entry = active.get(writeId);
    if (!entry || (sender && entry.sender && entry.sender !== sender)) return false;
    try {
      await entry.stream.writeChunk(chunk);
      return true;
    } catch (err) {
      console.warn('fs:write-chunk failed:', err);
      entry.detach();
      await trackAbort(entry.stream);
      return writeFailure(err);
    }
  }

  async function commit(writeId, sender) {
    const entry = active.get(writeId);
    if (!entry || (sender && entry.sender && entry.sender !== sender)) {
      return { ok: false, error: 'Unknown write session' };
    }
    entry.detach();
    try {
      return await entry.stream.commit();
    } catch (err) {
      console.warn('fs:write-commit failed:', err);
      return writeFailure(err);
    }
  }

  async function abort(writeId, sender) {
    const entry = active.get(writeId);
    if (!entry || (sender && entry.sender && entry.sender !== sender)) return true;
    entry.detach();
    await trackAbort(entry.stream);
    return true;
  }

  async function abortAll() {
    for (const entry of [...active.values()]) {
      entry.detach();
      trackAbort(entry.stream);
    }
    if (pendingAborts.size > 0) {
      await Promise.allSettled([...pendingAborts]);
    }
  }

  return {
    begin,
    writeChunk,
    commit,
    abort,
    abortAll,
    get size() { return active.size; }
  };
}

module.exports = {
  backupCandidates,
  captureDestinationState,
  createAtomicPdfIncrementalWriteStream,
  createAtomicPdfWriteStream,
  createAtomicWriteSessionRegistry,
  narrowGroupMode,
  writeFailure,
  writePdfAtomically,
  writePdfIncrementally
};
