const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { writePdfAtomically } = require('../electron/atomic-write.cjs');

test('failed PDF replacement leaves the original intact and cleans up the temporary file', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-write-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'notes.pdf');
  await writePdfAtomically(path, Buffer.from('original'));
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('rename failed'); });
  await assert.rejects(writePdfAtomically(path, Buffer.from('new')), /rename failed/);
  assert.equal(await fs.readFile(path, 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(dir), ['notes.pdf']);
  rename.mock.restore();
  await writePdfAtomically(path, Buffer.from('new'));
  assert.equal(await fs.readFile(path, 'utf8'), 'new');
});
