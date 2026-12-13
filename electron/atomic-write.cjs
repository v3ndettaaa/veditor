'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { dirname, join } = require('node:path');
const { randomUUID } = require('node:crypto');

// Keep the old PDF intact until all bytes are on disk. A sibling temporary
// file keeps rename on the same filesystem, including for symlink targets.
async function writePdfAtomically(path, bytes) {
  let target = path;
  let mode = 0o600;
  const existing = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    target = await fs.realpath(path);
    const stat = await fs.stat(target);
    if (!stat.isFile()) throw new Error('Expected a regular PDF file');
    await fs.access(target, constants.W_OK);
    mode = stat.mode & 0o777;
  }

  const temporary = join(dirname(target), `.veditor-${randomUUID()}.tmp`);
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      if (existing) await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

module.exports = { writePdfAtomically };
