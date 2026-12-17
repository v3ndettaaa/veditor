'use strict';

const { open } = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');

const CHUNK_SIZE = 4 * 1024 * 1024;

// Pull one chunk per IPC request. Keep a single descriptor so a rename cannot
// splice two different PDFs together. Hash exactly the bytes sent to the editor.
function createPdfReader() {
  const pending = new Map();

  async function close(id) {
    const state = pending.get(id);
    if (!state) return;
    pending.delete(id);
    clearTimeout(state.timeout);
    await state.file.close();
  }

  async function read(path, id) {
    let state;
    if (id) {
      state = pending.get(id);
      if (!state) throw new Error('Expired PDF read');
      pending.delete(id);
      clearTimeout(state.timeout);
    } else {
      if (typeof path !== 'string' || !path) throw new Error('Invalid PDF path');
      id = randomUUID();
      state = { hash: createHash('sha256'), offset: 0, file: await open(path, 'r') };
    }
    try {
      if (!state.stat) {
        state.stat = await state.file.stat();
        if (!state.stat.isFile() || !state.stat.size) throw new Error('Invalid PDF file');
      }
      const { size, mtimeMs } = state.stat;
      const bytes = new Uint8Array(Math.min(CHUNK_SIZE, size - state.offset));
      const { bytesRead } = await state.file.read(bytes);
      if (!bytesRead) throw new Error('Unexpected end of PDF');
      const chunk = bytes.subarray(0, bytesRead);
      state.offset += bytesRead;
      state.hash.update(chunk);
      if (state.offset === size) {
        const end = await state.file.stat();
        if (end.size !== size || end.mtimeMs !== mtimeMs) throw new Error('PDF changed during read');
        return { size, chunk, revision: state.hash.digest('hex') };
      }
      // Also reclaim abandoned reads after a renderer reload or crash.
      state.timeout = setTimeout(() => close(id).catch(console.warn), 60000);
      state.timeout.unref();
      pending.set(id, state);
      return { size, chunk, id };
    } finally {
      if (!pending.has(id)) await state.file.close();
    }
  }

  return { read, close };
}

module.exports = { createPdfReader };

// Stateless, bounded reads for cover previews. No descriptor survives a
// canceled job. Reject changes between requests instead of mixing revisions.
async function readPreviewRange(path, offset, length, expectedMtime) {
  if (typeof path !== 'string' || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length < 1 || length > 512 * 1024) {
    throw new Error('Invalid preview range');
  }
  const file = await open(path, 'r');
  try {
    const { size, mtimeMs } = await file.stat();
    if (!size || offset >= size || (expectedMtime !== undefined && mtimeMs !== expectedMtime)) {
      throw new Error('Preview source unavailable or changed');
    }
    const bytes = new Uint8Array(Math.min(size - offset, length));
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, offset + filled);
      if (!bytesRead) throw new Error('Incomplete preview read');
      filled += bytesRead;
    }
    return { bytes, size, mtimeMs };
  } finally {
    await file.close();
  }
}

module.exports.readPreviewRange = readPreviewRange;
