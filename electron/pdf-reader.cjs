'use strict';

const { open } = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');

const CHUNK_SIZE = 4 * 1024 * 1024;
// The first and last IPC messages are copied across the desktop bridge.
// Leave the bulk of large files to the streaming pipe.
const STREAM_EDGE = 64 * 1024;
const STREAM_BLOCK = 1024 * 1024;
const STREAM_THRESHOLD = 16 * 1024 * 1024;

async function readBlock(state, length) {
  const bytes = new Uint8Array(length);
  const { bytesRead } = await state.file.read(bytes);
  if (!bytesRead) throw new Error('Unexpected end of PDF');
  return bytes.subarray(0, bytesRead);
}

// One descriptor prevents a rename from splicing two different PDFs together.
// Hash exactly the bytes sent to the editor.
function createPdfReader() {
  const pending = new Map();

  function park(id, state) {
    // Reclaim abandoned reads after a renderer reload or crash.
    state.timeout = setTimeout(() => close(id).catch(console.warn), 60000);
    state.timeout.unref();
    pending.set(id, state);
  }

  async function close(id) {
    const state = pending.get(id);
    if (!state) return;
    pending.delete(id);
    clearTimeout(state.timeout);
    state.controller?.error(new Error('PDF read closed'));
    await state.file.close();
  }

  async function read(path, id) {
    let state;
    if (id) {
      state = pending.get(id);
      if (!state || state.controller) throw new Error('Expired PDF read');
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
      const stream = state.offset === 0 && size >= STREAM_THRESHOLD;
      const chunk = await readBlock(state, Math.min(stream ? STREAM_EDGE : CHUNK_SIZE, size - state.offset));
      state.offset += chunk.length;
      state.hash.update(chunk);
      if (state.offset === size) {
        const end = await state.file.stat();
        if (end.size !== size || end.mtimeMs !== mtimeMs) throw new Error('PDF changed during read');
        return { size, chunk, revision: state.hash.digest('hex') };
      }
      park(id, state);
      return { size, chunk, id, stream };
    } finally {
      if (!pending.has(id)) await state.file.close();
    }
  }

  // Send the bulk of a large PDF through Chromium's streaming data pipe.
  // Keep the tail on IPC so only a completed, stat-checked read returns a revision.
  function stream(id) {
    const state = pending.get(id);
    if (!state || state.controller || state.stat.size - state.offset <= STREAM_EDGE) {
      return new Response(null, { status: 404 });
    }
    state.timeout.refresh();
    const end = state.stat.size - STREAM_EDGE;
    const length = end - state.offset;
    const readNext = () => readBlock(state, Math.min(STREAM_BLOCK, end - state.offset));
    let next;
    const body = new ReadableStream({
      start(controller) {
        state.controller = controller;
      },
      async pull(controller) {
        try {
          const chunk = await (next ?? readNext());
          if (!pending.has(id)) return;
          state.offset += chunk.length;
          // Overlap one disk read with hashing and delivery. Observe rejection
          // even if cancelled before the next pull awaits the original promise.
          if (state.offset < end) {
            next = readNext();
            next.catch(() => {});
          }
          state.hash.update(chunk);
          state.timeout.refresh();
          controller.enqueue(chunk);
          if (state.offset === end) {
            next = undefined;
            state.controller = undefined;
            controller.close();
          }
        } catch (error) {
          state.controller = undefined;
          await close(id);
          throw error;
        }
      },
      cancel: () => close(id)
    });
    return new Response(body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(length),
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin'
      }
    });
  }

  return { read, close, stream };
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
