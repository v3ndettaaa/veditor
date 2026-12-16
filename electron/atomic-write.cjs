'use strict';

const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const writing = new Set();

async function stage(target, bytes, mode) {
  const temp = join(dirname(target), `.veditor-${randomUUID()}.tmp`);
  const file = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      if (mode !== undefined) await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    return temp;
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

// Keep one previous version outside the PDF scanner's filename pattern.
async function backupOriginal(target, expectedRevision) {
  const before = await fs.stat(target, { bigint: true });
  // Stream-hash the original read-only first (no 700 MB duplicate write during hashing),
  // then preserve the previous version via zero-copy hardlink (falling back to copyFile).
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  if (hash.digest('hex') !== expectedRevision) {
    throw new Error('PDF changed since opening');
  }
  const mid = await fs.stat(target, { bigint: true });
  if (mid.ino !== before.ino || mid.ctimeNs !== before.ctimeNs || mid.size !== before.size) {
    throw new Error('PDF changed during save');
  }

  const backup = join(dirname(target), `.${basename(target)}.veditor.bak`);
  const tempBackup = join(dirname(target), `.veditor-bak-${randomUUID()}.tmp`);
  try {
    try {
      await fs.link(target, tempBackup);
    } catch {
      await fs.copyFile(target, tempBackup, constants.COPYFILE_FICLONE);
    }
    await fs.rename(tempBackup, backup);
  } catch (error) {
    await fs.unlink(tempBackup).catch(() => {});
    throw error;
  }

  // Note: fs.link updates ctime (nlink count) on POSIX without touching content,
  // so verify inode, mtimeNs, and size after creating the hardlink backup.
  const after = await fs.stat(target, { bigint: true });
  if (after.ino !== before.ino || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
    throw new Error('PDF changed during save');
  }
}

async function resolveTargetAndMode(filePath, expectedRevision) {
  const existing = await fs.lstat(filePath).catch(error => {
    if (error.code !== 'ENOENT' || expectedRevision) throw error;
  });
  const target = existing ? await fs.realpath(filePath) : filePath;
  if (writing.has(target)) throw new Error('Another save is in progress');
  writing.add(target);
  try {
    let mode;
    if (existing) {
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw new Error('Expected a regular PDF file');
      await fs.access(target, constants.W_OK);
      mode = stat.mode & 0o777;
    }
    return { target, mode };
  } catch (error) {
    writing.delete(target);
    throw error;
  }
}

async function writePdfAtomically(path, bytes, expectedRevision) {
  const { target, mode } = await resolveTargetAndMode(path, expectedRevision);
  let temporary;
  try {
    temporary = await stage(target, bytes, mode);
    if (expectedRevision) await backupOriginal(target, expectedRevision);
    await fs.rename(temporary, target);
  } catch (error) {
    if (temporary) await fs.unlink(temporary).catch(() => {});
    throw error;
  } finally {
    writing.delete(target);
  }
}

async function createAtomicPdfWriteStream(path, expectedRevision) {
  const { target, mode } = await resolveTargetAndMode(path, expectedRevision);
  const temp = join(dirname(target), `.veditor-${randomUUID()}.tmp`);
  let file;
  try {
    file = await fs.open(temp, 'wx', 0o600);
  } catch (error) {
    writing.delete(target);
    throw error;
  }

  const hash = createHash('sha256');
  let finished = false;

  const cleanup = async () => {
    if (finished) return;
    finished = true;
    try {
      await file.close();
    } catch {}
    await fs.unlink(temp).catch(() => {});
    writing.delete(target);
  };

  return {
    async writeChunk(chunk) {
      if (finished) throw new Error('Write stream already closed');
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(new Uint8Array(chunk));
      if (buf.length === 0) return;
      hash.update(buf);
      let written = 0;
      while (written < buf.length) {
        const res = await file.write(buf, written, buf.length - written);
        if (!res || res.bytesWritten <= 0) {
          throw new Error('Short write while staging PDF');
        }
        written += res.bytesWritten;
      }
    },
    async commit() {
      if (finished) throw new Error('Write stream already closed');
      finished = true;
      try {
        try {
          if (mode !== undefined) await file.chmod(mode);
          await file.sync();
        } finally {
          await file.close();
        }
        if (expectedRevision) await backupOriginal(target, expectedRevision);
        await fs.rename(temp, target);
        return { ok: true, revision: hash.digest('hex') };
      } catch (error) {
        await fs.unlink(temp).catch(() => {});
        throw error;
      } finally {
        writing.delete(target);
      }
    },
    async abort() {
      await cleanup();
    }
  };
}

async function hashFileSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function backupOriginalAndComputeNextRevision(target, expectedRevision, deltaBuf) {
  const before = await fs.stat(target, { bigint: true });
  const origHash = createHash('sha256');
  const nextHash = createHash('sha256');
  for await (const chunk of createReadStream(target, { highWaterMark: 1024 * 1024 })) {
    origHash.update(chunk);
    nextHash.update(chunk);
  }
  if (origHash.digest('hex') !== expectedRevision) {
    throw new Error('PDF changed since opening');
  }
  const mid = await fs.stat(target, { bigint: true });
  if (mid.ino !== before.ino || mid.ctimeNs !== before.ctimeNs || mid.size !== before.size) {
    throw new Error('PDF changed during save');
  }

  const backup = join(dirname(target), `.${basename(target)}.veditor.bak`);
  const tempBackup = join(dirname(target), `.veditor-bak-${randomUUID()}.tmp`);
  try {
    try {
      await fs.link(target, tempBackup);
    } catch {
      await fs.copyFile(target, tempBackup, constants.COPYFILE_FICLONE);
    }
    await fs.rename(tempBackup, backup);
  } catch (error) {
    await fs.unlink(tempBackup).catch(() => {});
    throw error;
  }

  const after = await fs.stat(target, { bigint: true });
  if (after.ino !== before.ino || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
    throw new Error('PDF changed during save');
  }
  if (deltaBuf.length > 0) {
    nextHash.update(deltaBuf);
  }
  return nextHash.digest('hex');
}

/**
 * Zero-copy / CoW clone + compact tail append for ISO 32000-1 §7.5.6 incremental
 * PDF saves and editable Save As copies. Avoids transferring 500–700 MB over IPC.
 */
async function writePdfIncrementally(sourcePath, destPath, deltaBytes, expectedRevision) {
  const { target, mode } = await resolveTargetAndMode(destPath, expectedRevision);
  let temp;
  try {
    const realSource = await fs.realpath(sourcePath);
    const deltaBuf = Buffer.isBuffer(deltaBytes)
      ? deltaBytes
      : deltaBytes instanceof Uint8Array
        ? Buffer.from(deltaBytes.buffer, deltaBytes.byteOffset, deltaBytes.byteLength)
        : Buffer.from(new Uint8Array(deltaBytes || []));

    if (deltaBuf.length === 0 && realSource === target) {
      const currentRev = await hashFileSha256(target);
      if (expectedRevision && currentRev !== expectedRevision) {
        throw new Error('PDF changed since opening');
      }
      return { ok: true, revision: currentRev };
    }

    temp = join(dirname(target), `.veditor-${randomUUID()}.tmp`);
    try {
      await fs.copyFile(realSource, temp, constants.COPYFILE_FICLONE);
    } catch {
      await fs.copyFile(realSource, temp);
    }

    const file = await fs.open(temp, 'a', mode ?? 0o600);
    try {
      let written = 0;
      while (written < deltaBuf.length) {
        const res = await file.write(deltaBuf, written, deltaBuf.length - written);
        if (!res || res.bytesWritten <= 0) {
          throw new Error('Short write while appending PDF delta');
        }
        written += res.bytesWritten;
      }
      if (mode !== undefined) await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }

    let newRevision;
    if (expectedRevision && realSource === target) {
      newRevision = await backupOriginalAndComputeNextRevision(target, expectedRevision, deltaBuf);
    } else if (expectedRevision) {
      await backupOriginal(target, expectedRevision);
      newRevision = await hashFileSha256(temp);
    }

    await fs.rename(temp, target);
    temp = undefined;

    if (!newRevision && realSource === target) {
      newRevision = await hashFileSha256(target);
    }

    return { ok: true, ...(newRevision ? { revision: newRevision } : {}) };
  } catch (error) {
    if (temp) await fs.unlink(temp).catch(() => {});
    throw error;
  } finally {
    writing.delete(target);
  }
}

module.exports = { writePdfAtomically, createAtomicPdfWriteStream, writePdfIncrementally };
