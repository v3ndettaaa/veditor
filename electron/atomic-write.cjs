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
  // Stream the original into the staged backup and check its revision in
  // the same pass. Do not retain a second full PDF in Electron's main process.
  const hash = createHash('sha256');
  async function* originalChunks() {
    for await (const chunk of createReadStream(target, { highWaterMark: 1024 * 1024 })) {
      hash.update(chunk);
      yield chunk;
    }
  }
  const backup = join(dirname(target), `.${basename(target)}.veditor.bak`);
  const temp = await stage(backup, originalChunks());
  try {
    if (hash.digest('hex') !== expectedRevision) throw new Error('PDF changed since opening');
    await fs.rename(temp, backup);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
  const after = await fs.stat(target, { bigint: true });
  if (after.ino !== before.ino || after.ctimeNs !== before.ctimeNs || after.size !== before.size) {
    throw new Error('PDF changed during save');
  }
}

async function writePdfAtomically(path, bytes, expectedRevision) {
  const existing = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT' || expectedRevision) throw error;
  });
  const target = existing ? await fs.realpath(path) : path;
  if (writing.has(target)) throw new Error('Another save is in progress');
  writing.add(target);
  let temporary;
  try {
    let mode;
    if (existing) {
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw new Error('Expected a regular PDF file');
      await fs.access(target, constants.W_OK);
      mode = stat.mode & 0o777;
    }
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

module.exports = { writePdfAtomically };
