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

test('a stale window cannot overwrite a newer PDF or rotate away its backup', async t => {
  const { createHash } = require('node:crypto');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-revisions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'book.pdf');
  const backup = join(dir, '.book.pdf.veditor.bak');
  await fs.writeFile(path, 'one');
  await writePdfAtomically(path, 'two', hash('one'));
  await assert.rejects(writePdfAtomically(path, 'bad', hash('one')), /changed/);
  assert.equal(await fs.readFile(path, 'utf8'), 'two');
  assert.equal(await fs.readFile(backup, 'utf8'), 'one');
  await writePdfAtomically(path, 'new', hash('two'));
  assert.equal(await fs.readFile(backup, 'utf8'), 'two');
  assert.equal((await fs.readdir(dir)).length, 2);
});
