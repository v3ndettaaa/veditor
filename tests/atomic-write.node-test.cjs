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
  const originalRename = fs.rename;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path) throw new Error('rename failed');
    return originalRename(from, to);
  });
  await assert.rejects(writePdfAtomically(path, Buffer.from('new'), digest('original')), /rename failed/);
  assert.equal(await fs.readFile(path, 'utf8'), 'original');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['.notes.pdf.veditor.bak', 'notes.pdf']);
  assert.equal(await fs.readFile(join(dir, '.notes.pdf.veditor.bak'), 'utf8'), 'original');
  rename.mock.restore();
  await writePdfAtomically(path, Buffer.from('new'), digest('original'));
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
  const resCopy = await writePdfIncrementally(srcPath, saveAsPath, delta2, undefined, res1.revision);
  assert.equal(resCopy.ok, true);
  assert.deepEqual(await fs.readFile(saveAsPath), Buffer.concat([expectedCombined, delta2]));
  assert.deepEqual(await fs.readFile(srcPath), expectedCombined);
});

const { captureDestinationState } = require('../electron/atomic-write.cjs');
const digest = data => require('node:crypto').createHash('sha256').update(data).digest('hex');

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-destination-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const src = join(dir, 'source.pdf');
  const dest = join(dir, 'copy.pdf');
  const backup = join(dir, '.copy.pdf.veditor.bak');
  await fs.writeFile(src, 'base');
  return { dir, src, dest, backup };
}

for (const kind of ['incremental', 'stream']) {
  async function saveCopy(src, dest, state) {
    const options = { disallowSameFileAs: src, destinationState: state };
    if (kind === 'incremental') {
      return writePdfIncrementally(src, dest, Buffer.from('+ink'), undefined, digest('base'), options);
    }
    const stream = await createAtomicPdfWriteStream(dest, undefined, options);
    await stream.writeChunk(Buffer.from('base+ink'));
    return stream.commit();
  }

  test(kind + ' rejects aliases of the open document', async t => {
    const { dir, src, dest } = await fixture(t);
    await fs.link(src, dest);
    const paths = [dest];
    if (process.platform !== 'win32') {
      await fs.symlink(src, join(dir, 'alias.pdf'));
      await fs.symlink(dir, join(dir, 'alias-dir'));
      paths.push(join(dir, 'alias.pdf'), join(dir, 'alias-dir', 'source.pdf'));
    }
    for (const path of paths) {
      await assert.rejects(saveCopy(src, path, await captureDestinationState(path)), { code: 'SAME_FILE' });
      assert.equal(await fs.readFile(src, 'utf8'), 'base');
    }
    assert.equal((await fs.stat(src)).nlink, 2);
  });

  test(kind + ' rejects a destination replaced between selection and preparation, even with identical bytes', async t => {
    const { dir, src, dest } = await fixture(t);
    await fs.writeFile(dest, 'one');
    const state = await captureDestinationState(dest);
    await fs.rename(dest, join(dir, 'old.pdf'));
    await fs.writeFile(dest, 'one');
    await assert.rejects(saveCopy(src, dest, state), { code: 'CONFLICT' });
    assert.equal(await fs.readFile(dest, 'utf8'), 'one');
  });

  test(kind + ' preserves an independent backup of the selected destination', async t => {
    const { src, dest, backup } = await fixture(t);
    await fs.writeFile(dest, 'old');
    const handle = await fs.open(dest, 'r+');
    try {
      await saveCopy(src, dest, await captureDestinationState(dest));
      await handle.write('new');
    } finally {
      await handle.close();
    }
    assert.equal(await fs.readFile(dest, 'utf8'), 'base+ink');
    assert.equal(await fs.readFile(backup, 'utf8'), 'old');
    assert.equal(await fs.readFile(src, 'utf8'), 'base');
  });

  for (const change of ['modify', 'replace', 'create']) {
    test(kind + ' detects concurrent destination ' + change, async t => {
      const { dir, src, dest, backup } = await fixture(t);
      if (change !== 'create') await fs.writeFile(dest, 'old');
      await fs.writeFile(backup, 'previous');
      const state = await captureDestinationState(dest);
      const inject = async () => {
        if (change === 'replace') await fs.rename(dest, join(dir, 'old.pdf'));
        await fs.writeFile(dest, 'external');
      };
      if (kind === 'incremental') {
        const copy = fs.copyFile;
        const hook = t.mock.method(fs, 'copyFile', async (...args) => {
          await copy(...args);
          await inject();
        }, { times: 1 });
        await assert.rejects(saveCopy(src, dest, state), { code: 'CONFLICT' });
        assert.ok(hook.mock.callCount() > 0);
      } else {
        const stream = await createAtomicPdfWriteStream(dest, undefined, {
          disallowSameFileAs: src, destinationState: state
        });
        await stream.writeChunk(Buffer.from('data'));
        await inject();
        await assert.rejects(stream.commit(), { code: 'CONFLICT' });
      }
      assert.equal(await fs.readFile(dest, 'utf8'), 'external');
      assert.equal(await fs.readFile(backup, 'utf8'), 'previous');
      assert.equal(await fs.readFile(src, 'utf8'), 'base');
      assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
    });
  }
}

test('stream refuses a concurrent creation even at publication', async t => {
  const { dest } = await fixture(t);
  const stream = await createAtomicPdfWriteStream(dest);
  await stream.writeChunk(Buffer.from('new'));
  await fs.writeFile(dest, 'external');
  await assert.rejects(stream.commit(), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'external');
});

test('publication refuses to overwrite a file created after the last check', async t => {
  const { dest } = await fixture(t);
  const link = fs.link;
  t.mock.method(fs, 'link', async (temp, target) => {
    await fs.writeFile(target, 'external', { flag: 'wx' });
    return link(temp, target);
  });
  await assert.rejects(writePdfAtomically(dest, 'copy'), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'external');
});

test('backup failure preserves the destination and previous backup and releases the lock', async t => {
  const { dir, dest, backup } = await fixture(t);
  await fs.writeFile(dest, 'old');
  await fs.writeFile(backup, 'previous');
  const clone = t.mock.method(fs, 'copyFile', async () => {
    throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(writePdfAtomically(dest, 'new', digest('old')), { code: 'ENOSPC' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'old');
  assert.equal(await fs.readFile(backup, 'utf8'), 'previous');
  assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  clone.mock.restore();
  await writePdfAtomically(dest, 'retry', digest('old'));
  assert.equal(await fs.readFile(dest, 'utf8'), 'retry');
});

test('empty, aborted and incomplete streams preserve the original and release the lock', async t => {
  const { src, dir } = await fixture(t);
  for (const action of ['empty', 'abort', 'partial']) {
    const stream = await createAtomicPdfWriteStream(src, digest('base'), undefined, 100);
    await assert.rejects(createAtomicPdfWriteStream(src, digest('base')), { code: 'EBUSY' });
    if (action !== 'empty') await stream.writeChunk(Buffer.from('partial'));
    if (action === 'abort') await stream.abort();
    else await assert.rejects(stream.commit(), { code: 'EIO' });
    assert.equal(await fs.readFile(src, 'utf8'), 'base');
    assert.deepEqual(await fs.readdir(dir), ['source.pdf']);
  }
});

test('a late edit after backup publication prevents replacement', async t => {
  const { dest, backup } = await fixture(t);
  await fs.writeFile(dest, 'old');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === backup) await fs.writeFile(dest, 'external');
  });
  await assert.rejects(writePdfAtomically(dest, 'new', digest('old')), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'external');
  assert.equal(await fs.readFile(backup, 'utf8'), 'old');
});

test('abrupt process termination before replacement leaves the original and a verified backup', {
  skip: process.platform === 'win32'
}, async t => {
  const { src, dir } = await fixture(t);
  const { spawnSync } = require('node:child_process');
  const writer = require.resolve('../electron/atomic-write.cjs');
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs/promises');
    const { writePdfAtomically } = require(process.argv[1]);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === process.argv[2]) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    writePdfAtomically(process.argv[2], 'new content', process.argv[3]);
  `, writer, src, digest('base')], { timeout: 10000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  assert.equal(await fs.readFile(src, 'utf8'), 'base');
  assert.equal(await fs.readFile(join(dir, '.source.pdf.veditor.bak'), 'utf8'), 'base');
});
