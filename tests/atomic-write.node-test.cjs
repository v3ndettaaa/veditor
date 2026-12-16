const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { writePdfAtomically, createAtomicPdfWriteStream, writePdfIncrementally } = require('../electron/atomic-write.cjs');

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

test('chunked streaming atomic write computes SHA-256 revision, preserves backup, and rejects stale writes', async t => {
  const { createHash } = require('node:crypto');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-stream-write-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'huge.pdf');
  const backup = join(dir, '.huge.pdf.veditor.bak');
  await fs.writeFile(path, 'initial-content');

  const stream = await createAtomicPdfWriteStream(path, hash('initial-content'));
  await stream.writeChunk(Buffer.from('chunk-1-'));
  await stream.writeChunk(new Uint8Array(Buffer.from('chunk-2')));
  const result = await stream.commit();
  assert.equal(result.ok, true);
  assert.equal(result.revision, hash('chunk-1-chunk-2'));
  assert.equal(await fs.readFile(path, 'utf8'), 'chunk-1-chunk-2');
  assert.equal(await fs.readFile(backup, 'utf8'), 'initial-content');

  const stale = await createAtomicPdfWriteStream(path, hash('initial-content'));
  await stale.writeChunk(Buffer.from('should-fail'));
  await assert.rejects(stale.commit(), /changed/);
  assert.equal(await fs.readFile(path, 'utf8'), 'chunk-1-chunk-2');
  assert.equal(await fs.readFile(backup, 'utf8'), 'initial-content');
  assert.equal((await fs.readdir(dir)).length, 2);
});

test('incremental CoW write appends delta cleanly, verifies revision, preserves backup, and supports Save As copy', async t => {
  const { createHash } = require('node:crypto');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-inc-write-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const srcPath = join(dir, 'large.pdf');
  const backup = join(dir, '.large.pdf.veditor.bak');
  const baseBuf = Buffer.from('%PDF-1.4\nbase-payload-bytes\n%%EOF');
  const deltaBuf = Buffer.from('\nincremental-delta\n%%EOF');
  await fs.writeFile(srcPath, baseBuf);

  // 1. In-place incremental Save with revision check
  const rev0 = hash(baseBuf);
  const res1 = await writePdfIncrementally(srcPath, srcPath, deltaBuf, rev0);
  const expectedCombined = Buffer.concat([baseBuf, deltaBuf]);
  assert.equal(res1.ok, true);
  assert.equal(res1.revision, hash(expectedCombined));
  assert.deepEqual(await fs.readFile(srcPath), expectedCombined);
  assert.deepEqual(await fs.readFile(backup), baseBuf);

  // 2. Empty delta no-op succeeds when revision matches and leaves bytes intact
  const resNoop = await writePdfIncrementally(srcPath, srcPath, new Uint8Array(0), res1.revision);
  assert.equal(resNoop.ok, true);
  assert.equal(resNoop.revision, res1.revision);
  assert.deepEqual(await fs.readFile(srcPath), expectedCombined);

  // 3. Stale revision is rejected without touching file or backup
  await assert.rejects(
    writePdfIncrementally(srcPath, srcPath, Buffer.from('\nstale'), rev0),
    /changed/
  );
  assert.deepEqual(await fs.readFile(srcPath), expectedCombined);
  assert.deepEqual(await fs.readFile(backup), baseBuf);

  // 4. Separate-path Save As copy + append leaves source untouched
  const saveAsPath = join(dir, 'copy.pdf');
  const delta2 = Buffer.from('\nsave-as-delta\n%%EOF');
  const resCopy = await writePdfIncrementally(srcPath, saveAsPath, delta2);
  assert.equal(resCopy.ok, true);
  assert.deepEqual(await fs.readFile(saveAsPath), Buffer.concat([expectedCombined, delta2]));
  assert.deepEqual(await fs.readFile(srcPath), expectedCombined);
});
