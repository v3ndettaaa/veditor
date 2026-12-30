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

const { EventEmitter } = require('node:events');
const {
  backupCandidates,
  createAtomicPdfIncrementalWriteStream,
  createAtomicWriteSessionRegistry,
  narrowGroupMode
} = require('../electron/atomic-write.cjs');

test('narrowGroupMode never widens group access beyond original group and other bits', () => {
  assert.equal(narrowGroupMode(0o660), 0o600);
  assert.equal(narrowGroupMode(0o664), 0o644);
  assert.equal(narrowGroupMode(0o640), 0o600);
  assert.equal(narrowGroupMode(0o644), 0o644);
  assert.equal(narrowGroupMode(0o604), 0o604);
  assert.equal(narrowGroupMode(0o666), 0o666);
  assert.equal(narrowGroupMode(0o620), 0o600);
  assert.equal(narrowGroupMode(0o675), 0o655);
});

test('Unix save preserves supplementary group and mode on both full and incremental writes', {
  skip: process.platform === 'win32' || typeof process.getgroups !== 'function' ||
    !process.getgroups().some(g => g !== process.getegid())
}, async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-unix-group-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'shared.pdf');
  const altGid = process.getgroups().find(g => g !== process.getegid());
  await fs.writeFile(target, 'base-content');
  await fs.chown(target, process.geteuid(), altGid);
  await fs.chmod(target, 0o660);

  const fullRes = await writePdfAtomically(target, Buffer.from('full-update'), digest('base-content'));
  const stFull = await fs.stat(target);
  assert.equal(stFull.gid, altGid);
  assert.equal(stFull.mode & 0o777, 0o660);
  assert.equal((await fs.stat(join(dir, '.shared.pdf.veditor.bak'))).mode & 0o777, 0o600);

  const incStream = await createAtomicPdfIncrementalWriteStream(
    target, target, fullRes.revision, undefined, undefined, 6
  );
  await incStream.writeChunk(Buffer.from('+delta'));
  await incStream.commit();
  const stInc = await fs.stat(target);
  assert.equal(stInc.gid, altGid);
  assert.equal(stInc.mode & 0o777, 0o660);
  assert.equal(await fs.readFile(target, 'utf8'), 'full-update+delta');
});

test('Unix save narrows group bits instead of widening when original gid cannot be preserved', {
  skip: process.platform === 'win32'
}, async t => {
  for (const [origMode, expectedMode] of [[0o660, 0o600], [0o664, 0o644], [0o640, 0o600], [0o604, 0o604]]) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-unix-narrow-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const target = join(dir, 'group.pdf');
    await fs.writeFile(target, 'base');
    await fs.chmod(target, origMode);
    const foreignGid = process.getegid() + 12345;

    const realStat = fs.stat;
    const realOpen = fs.open;
    const statMock = t.mock.method(fs, 'stat', async (p, opts) => {
      const st = await realStat(p, opts);
      if (p === target) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          gid: opts?.bigint ? BigInt(foreignGid) : foreignGid
        });
      }
      return st;
    });
    const openMock = t.mock.method(fs, 'open', async (p, flags, mode) => {
      const fh = await realOpen(p, flags, mode);
      const origChown = fh.chown.bind(fh);
      fh.chown = async (uid, gid) => {
        if (gid === foreignGid) throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
        return origChown(uid, gid);
      };
      return fh;
    });

    try {
      const res = await writePdfAtomically(target, Buffer.from('updated'), digest('base'));
      const afterFull = await realStat(target);
      assert.equal(afterFull.mode & 0o777, expectedMode, `full write mode ${origMode.toString(8)}`);

      // Also verify incremental path narrows identically when chown silently fails to change gid.
      await fs.chmod(target, origMode);
      openMock.mock.restore();
      const silentOpen = t.mock.method(fs, 'open', async (p, flags, mode) => {
        const fh = await realOpen(p, flags, mode);
        fh.chown = async () => {};
        return fh;
      });
      try {
        await writePdfIncrementally(target, target, Buffer.from('+inc'), res.revision);
        const afterInc = await realStat(target);
        assert.equal(afterInc.mode & 0o777, expectedMode, `incremental write mode ${origMode.toString(8)}`);
      } finally {
        silentOpen.mock.restore();
      }
    } finally {
      statMock.mock.restore();
      openMock.mock.restore();
    }
  }
});

test('Save As recovers when source folder is missing and existing target is verified different', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'veditor-missing-src-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const srcDir = join(root, 'removable');
  const destDir = join(root, 'local');
  await fs.mkdir(srcDir);
  await fs.mkdir(destDir);
  const src = join(srcDir, 'open.pdf');
  const dest = join(destDir, 'existing.pdf');
  const backup = join(destDir, '.existing.pdf.veditor.bak');
  await fs.writeFile(src, 'source-bytes');
  await fs.writeFile(dest, 'old-destination');
  await fs.rm(srcDir, { recursive: true, force: true });

  const state = await captureDestinationState(dest, src);
  assert.equal(state.existed, true);
  assert.equal(state.revision, digest('old-destination'));

  // Incremental Save As reports SOURCE_CHANGED (not ENOENT) so caller falls back cleanly.
  await assert.rejects(
    writePdfIncrementally(src, dest, Buffer.from('+ink'), undefined, digest('source-bytes'), {
      destinationState: state, disallowSameFileAs: src
    }),
    { code: 'SOURCE_CHANGED' }
  );

  // Full Save As from memory succeeds and backs up existing destination.
  await writePdfAtomically(dest, Buffer.from('rescued-from-memory'), undefined, {
    destinationState: state, disallowSameFileAs: src
  });
  assert.equal(await fs.readFile(dest, 'utf8'), 'rescued-from-memory');
  assert.equal(await fs.readFile(backup, 'utf8'), 'old-destination');

  // External modification of destination while source folder is missing still triggers CONFLICT.
  const state2 = await captureDestinationState(dest, src);
  await fs.writeFile(dest, 'external-edit');
  await assert.rejects(
    writePdfAtomically(dest, Buffer.from('should-fail'), undefined, {
      destinationState: state2, disallowSameFileAs: src
    }),
    { code: 'CONFLICT' }
  );
  assert.equal(await fs.readFile(dest, 'utf8'), 'external-edit');

  // If source folder reappears and points to the destination before commit, SAME_FILE still blocks it.
  const state3 = await captureDestinationState(dest, src);
  const stream = await createAtomicPdfWriteStream(dest, undefined, {
    destinationState: state3, disallowSameFileAs: src
  });
  await stream.writeChunk(Buffer.from('blocked'));
  await fs.mkdir(srcDir);
  await fs.link(dest, src);
  await assert.rejects(stream.commit(), { code: 'SAME_FILE' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'external-edit');

  // Non-missing source errors (e.g. EACCES) still fail closed.
  const realLstat = fs.lstat;
  const lstatMock = t.mock.method(fs, 'lstat', async (p, opts) => {
    if (p === src) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return realLstat(p, opts);
  });
  try {
    await assert.rejects(captureDestinationState(dest, src), { code: 'EACCES' });
  } finally {
    lstatMock.mock.restore();
  }
});

test('unsupported hard-link volumes publish safely without clobbering and report clear errors', async t => {
  for (const linkCode of ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EINVAL', 'EXDEV']) {
    const dir = await fs.mkdtemp(join(tmpdir(), `veditor-nolink-${linkCode}-`));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const src = join(dir, 'source.pdf');
    const dest = join(dir, 'new-copy.pdf');
    const incDest = join(dir, 'new-inc.pdf');
    await fs.writeFile(src, 'base-pdf');

    const linkMock = t.mock.method(fs, 'link', async () => {
      throw Object.assign(new Error(`link ${linkCode}`), { code: linkCode });
    });
    try {
      const res = await writePdfAtomically(dest, Buffer.from('created-without-hardlink'));
      assert.equal(res.ok, true);
      assert.equal(res.revision, digest('created-without-hardlink'));
      assert.equal(await fs.readFile(dest, 'utf8'), 'created-without-hardlink');

      const incRes = await writePdfIncrementally(src, incDest, Buffer.from('+delta'), undefined, digest('base-pdf'));
      assert.equal(incRes.ok, true);
      assert.equal(await fs.readFile(incDest, 'utf8'), 'base-pdf+delta');
      assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
    } finally {
      linkMock.mock.restore();
    }
  }

  // Concurrent creation before exclusive fallback open throws CONFLICT and preserves external file.
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-nolink-race-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = join(dir, 'race.pdf');
  const linkRace = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
  });
  const realOpen = fs.open;
  const openRace = t.mock.method(fs, 'open', async (p, flags, mode) => {
    if (p === dest && flags === 'wx') {
      await fs.writeFile(dest, 'concurrent-winner');
    }
    return realOpen(p, flags, mode);
  });
  try {
    await assert.rejects(writePdfAtomically(dest, Buffer.from('loser')), { code: 'CONFLICT' });
    assert.equal(await fs.readFile(dest, 'utf8'), 'concurrent-winner');
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    openRace.mock.restore();
    linkRace.mock.restore();
  }

  // Volume supporting neither link nor O_EXCL reports clear ENOTSUP error and cleans up temp.
  const unsupDest = join(dir, 'unsupported.pdf');
  const linkUnsup = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
  });
  const openUnsup = t.mock.method(fs, 'open', async (p, flags, mode) => {
    if (p === unsupDest && flags === 'wx') {
      throw Object.assign(new Error('Not implemented'), { code: 'ENOSYS' });
    }
    return realOpen(p, flags, mode);
  });
  try {
    await assert.rejects(writePdfAtomically(unsupDest, Buffer.from('data')), {
      code: 'ENOTSUP',
      message: /cannot create a new PDF safely/i
    });
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    openUnsup.mock.restore();
    linkUnsup.mock.restore();
  }
});

test('exclusive new-file publish never deletes a swapped newer file on error and never succeeds if swapped', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-swap-fail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1. Target swapped during copy AND write fails -> newer file survives intact!
  const destFail = join(dir, 'swapped-on-fail.pdf');
  const newerTemp = join(dir, 'newer.bin');
  const linkMock = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
  });
  const realOpen = fs.open;
  const openFailMock = t.mock.method(fs, 'open', async (p, flags, mode) => {
    const fh = await realOpen(p, flags, mode);
    if (p === destFail && flags === 'wx') {
      fh.write = async () => {
        await fs.writeFile(newerTemp, 'unrelated-newer-file');
        await fs.rename(newerTemp, destFail);
        throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
      };
    }
    return fh;
  });
  try {
    await assert.rejects(writePdfAtomically(destFail, Buffer.from('our-content')), { code: 'ENOSPC' });
    assert.equal(await fs.readFile(destFail, 'utf8'), 'unrelated-newer-file');
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    openFailMock.mock.restore();
  }

  // 2. Target swapped before sync completes (no write error) -> fails with CONFLICT and keeps newer file!
  const destSwap = join(dir, 'swapped-no-err.pdf');
  const openSwapMock = t.mock.method(fs, 'open', async (p, flags, mode) => {
    const fh = await realOpen(p, flags, mode);
    if (p === destSwap && flags === 'wx') {
      const origSync = fh.sync.bind(fh);
      fh.sync = async () => {
        await origSync();
        await fs.writeFile(newerTemp, 'swapped-before-finish');
        await fs.rename(newerTemp, destSwap);
      };
    }
    return fh;
  });
  try {
    await assert.rejects(writePdfAtomically(destSwap, Buffer.from('our-content')), { code: 'CONFLICT' });
    assert.equal(await fs.readFile(destSwap, 'utf8'), 'swapped-before-finish');
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    openSwapMock.mock.restore();
  }

  // 3. Genuine copy error WITHOUT target swap cleans up our own partial file cleanly.
  const destClean = join(dir, 'partial-cleanup.pdf');
  const openErrMock = t.mock.method(fs, 'open', async (p, flags, mode) => {
    const fh = await realOpen(p, flags, mode);
    if (p === destClean && flags === 'wx') {
      fh.write = async () => {
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      };
    }
    return fh;
  });
  try {
    await assert.rejects(writePdfAtomically(destClean, Buffer.from('our-content')), { code: 'ENOSPC' });
    await assert.rejects(fs.lstat(destClean), { code: 'ENOENT' });
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    openErrMock.mock.restore();
    linkMock.mock.restore();
  }
});

test('long filenames and short NAME_MAX volumes create deterministic collision-safe backups', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-long-bak-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 244-byte ASCII filename (would overflow 255 bytes with .<name>.veditor.bak)
  const nameA = `${'a'.repeat(239)}1.pdf`;
  const nameB = `${'a'.repeat(239)}2.pdf`;
  assert.equal(Buffer.byteLength(nameA, 'utf8'), 244);
  const pathA = join(dir, nameA);
  const pathB = join(dir, nameB);
  await fs.writeFile(pathA, 'orig-A');
  await fs.writeFile(pathB, 'orig-B');

  const resA1 = await writePdfAtomically(pathA, Buffer.from('v2-A'), digest('orig-A'));
  await writePdfAtomically(pathB, Buffer.from('v2-B'), digest('orig-B'));
  assert.equal(await fs.readFile(pathA, 'utf8'), 'v2-A');
  assert.equal(await fs.readFile(pathB, 'utf8'), 'v2-B');

  const [bakA] = backupCandidates(pathA);
  const [bakB] = backupCandidates(pathB);
  assert.notEqual(bakA, bakB);
  assert.ok(Buffer.byteLength(require('node:path').basename(bakA), 'utf8') <= 255);
  assert.equal(await fs.readFile(bakA, 'utf8'), 'orig-A');
  assert.equal(await fs.readFile(bakB, 'utf8'), 'orig-B');

  // Second save (incremental) reuses deterministic backup path instead of creating duplicates.
  await writePdfIncrementally(pathA, pathA, Buffer.from('+inc'), resA1.revision);
  assert.equal(await fs.readFile(pathA, 'utf8'), 'v2-A+inc');
  assert.equal(await fs.readFile(bakA, 'utf8'), 'v2-A');

  // Multi-byte UTF-8 filename (~248 bytes, Persian)
  const utf8Name = `${'ج'.repeat(122)}.pdf`;
  assert.equal(Buffer.byteLength(utf8Name, 'utf8'), 248);
  const utf8Path = join(dir, utf8Name);
  await fs.writeFile(utf8Path, 'utf8-orig');
  await writePdfAtomically(utf8Path, Buffer.from('utf8-new'), digest('utf8-orig'));
  assert.equal(await fs.readFile(utf8Path, 'utf8'), 'utf8-new');
  assert.equal(await fs.readFile(backupCandidates(utf8Path)[0], 'utf8'), 'utf8-orig');

  // Simulated short NAME_MAX (e.g. eCryptfs) falls back to minimal .veditor-<hash>.bak on ENAMETOOLONG.
  const shortLimitPath = join(dir, `${'b'.repeat(70)}.pdf`);
  await fs.writeFile(shortLimitPath, 'short-orig');
  const realRename = fs.rename;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    const base = require('node:path').basename(to);
    if (to !== shortLimitPath && Buffer.byteLength(base, 'utf8') > 64) {
      throw Object.assign(new Error('File name too long'), { code: 'ENAMETOOLONG' });
    }
    return realRename(from, to);
  });
  try {
    await writePdfAtomically(shortLimitPath, Buffer.from('short-new'), digest('short-orig'));
    assert.equal(await fs.readFile(shortLimitPath, 'utf8'), 'short-new');
    const minimalBak = backupCandidates(shortLimitPath).at(-1);
    assert.ok(Buffer.byteLength(require('node:path').basename(minimalBak), 'utf8') <= 32);
    assert.equal(await fs.readFile(minimalBak, 'utf8'), 'short-orig');
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    renameMock.mock.restore();
  }

  // If even minimal backup rename fails with ENAMETOOLONG, fail cleanly and keep original intact.
  const allFailMock = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('File name too long'), { code: 'ENAMETOOLONG' });
  });
  try {
    await assert.rejects(
      writePdfAtomically(shortLimitPath, Buffer.from('never-written'), digest('short-new')),
      { code: 'ENAMETOOLONG' }
    );
    assert.equal(await fs.readFile(shortLimitPath, 'utf8'), 'short-new');
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  } finally {
    allFailMock.mock.restore();
  }
});

test('chunked incremental write stream handles multi-chunk deltas, verification, errors and cleanup', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-chunked-inc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const src = join(dir, 'book.pdf');
  const copy = join(dir, 'copy.pdf');
  const backup = join(dir, '.book.pdf.veditor.bak');
  const base = Buffer.from('%PDF-1.7\nbase-body\n%%EOF');
  await fs.writeFile(src, base);

  // 1. Multi-chunk in-place incremental write (> 4 MiB delta across 3 chunks)
  const chunk1 = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const chunk2 = Buffer.alloc(2 * 1024 * 1024, 0x42);
  const chunk3 = Buffer.from('\n%%EOF-tail-17-bytes');
  const fullDelta = Buffer.concat([chunk1, chunk2, chunk3]);
  const stream = await createAtomicPdfIncrementalWriteStream(
    src, src, digest(base), undefined, undefined, fullDelta.length
  );
  await stream.writeChunk(chunk1);
  await stream.writeChunk(chunk2);
  await stream.writeChunk(chunk3);
  const committed = await stream.commit();
  const expectedCombined = Buffer.concat([base, fullDelta]);
  assert.equal(committed.ok, true);
  assert.equal(committed.revision, digest(expectedCombined));
  assert.deepEqual(await fs.readFile(src), expectedCombined);
  assert.deepEqual(await fs.readFile(backup), base);

  // 2. Empty-delta in-place noop stream succeeds without creating temp files
  const noop = await createAtomicPdfIncrementalWriteStream(
    src, src, committed.revision, undefined, undefined, 0
  );
  assert.equal(noop.noop, true);
  assert.deepEqual(await noop.commit(), { ok: true, revision: committed.revision });

  // 3. Multi-chunk Save As copy leaves source untouched
  const copyDelta1 = Buffer.from('\ncopy-part-1');
  const copyDelta2 = Buffer.from('\ncopy-part-2');
  const copyStream = await createAtomicPdfIncrementalWriteStream(
    src, copy, undefined, committed.revision, undefined, copyDelta1.length + copyDelta2.length
  );
  await copyStream.writeChunk(copyDelta1);
  await copyStream.writeChunk(copyDelta2);
  const copyRes = await copyStream.commit();
  assert.equal(copyRes.ok, true);
  assert.deepEqual(await fs.readFile(copy), Buffer.concat([expectedCombined, copyDelta1, copyDelta2]));
  assert.deepEqual(await fs.readFile(src), expectedCombined);

  // 4. Overflow chunk and partial commit both fail cleanly, preserve original/backup, and release lock
  const overflow = await createAtomicPdfIncrementalWriteStream(
    src, src, committed.revision, undefined, undefined, 4
  );
  await assert.rejects(overflow.writeChunk(Buffer.from('12345')), { code: 'EIO' });
  await overflow.abort();

  const partial = await createAtomicPdfIncrementalWriteStream(
    src, src, committed.revision, undefined, undefined, 10
  );
  await partial.writeChunk(Buffer.from('1234'));
  await assert.rejects(partial.commit(), { code: 'EIO' });
  assert.deepEqual(await fs.readFile(src), expectedCombined);
  assert.deepEqual(await fs.readFile(backup), base);
  assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
});

test('write session registry cleans up locks, temp files and listeners on reload and navigation during async begin', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'veditor-reload-cleanup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'doc.pdf');
  await fs.writeFile(target, 'v0');

  function makeMockSender() {
    const emitter = new EventEmitter();
    emitter.destroyed = false;
    emitter.crashed = false;
    emitter.isDestroyed = () => emitter.destroyed;
    emitter.isCrashed = () => emitter.crashed;
    return emitter;
  }

  const registry = createAtomicWriteSessionRegistry();
  const sender = makeMockSender();

  // 1. Same-document and subframe navigations must NOT abort an active write session.
  const started1 = await registry.begin(sender, () =>
    createAtomicPdfWriteStream(target, digest('v0'), undefined, 2)
  );
  assert.equal(started1.ok, true);
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  assert.equal(await registry.writeChunk(started1.writeId, Buffer.from('v1'), sender), true);
  const res1 = await registry.commit(started1.writeId, sender);
  assert.equal(res1.ok, true);
  assert.equal(await fs.readFile(target, 'utf8'), 'v1');
  assert.equal(registry.size, 0);
  for (const ev of ['destroyed', 'render-process-gone', 'did-start-navigation', 'did-navigate', 'dom-ready']) {
    assert.equal(sender.listenerCount(ev), 0, `leaked listener for ${ev}`);
  }

  // 2. Main-frame reload (did-start-navigation / did-navigate / dom-ready) releases lock and cleans temp file.
  let currentRev = res1.revision;
  for (const trigger of [
    s => s.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
    s => s.emit('did-navigate', {}, 'app://veditor/index.html'),
    s => s.emit('dom-ready')
  ]) {
    const opened = await registry.begin(sender, () =>
      createAtomicPdfWriteStream(target, currentRev, undefined, 10)
    );
    assert.equal(opened.ok, true);
    assert.equal(await registry.writeChunk(opened.writeId, Buffer.from('part'), sender), true);
    trigger(sender);
    assert.equal(registry.size, 0);
    // Stale writeId must fail cleanly.
    assert.equal(await registry.writeChunk(opened.writeId, Buffer.from('more'), sender), false);
    assert.equal((await registry.commit(opened.writeId, sender)).ok, false);
    // Immediate new write after reload awaits cleanup and succeeds without EBUSY.
    const nextContent = `after-${currentRev.slice(0, 6)}`;
    const next = await registry.begin(sender, () =>
      createAtomicPdfWriteStream(target, currentRev, undefined, nextContent.length)
    );
    assert.equal(next.ok, true);
    assert.equal(await registry.writeChunk(next.writeId, Buffer.from(nextContent), sender), true);
    const committed = await registry.commit(next.writeId, sender);
    assert.equal(committed.ok, true);
    currentRev = committed.revision;
    assert.equal(await fs.readFile(target, 'utf8'), nextContent);
    assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  }

  // 3. Navigation occurring DURING async begin aborts the created stream and unblocks post-reload begin.
  let releaseCreate;
  const createEntered = new Promise(r => { releaseCreate = r; });
  let continueCreate;
  const gate = new Promise(r => { continueCreate = r; });

  const slowBeginPromise = registry.begin(sender, async () => {
    const stream = await createAtomicPdfIncrementalWriteStream(
      target, target, currentRev, undefined, undefined, 5
    );
    releaseCreate();
    await gate;
    return stream;
  });

  await createEntered;
  // Reload fires BEFORE slowBeginPromise resolves!
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });

  // Newly reloaded renderer immediately starts a new save on the same target.
  const postReloadBeginPromise = registry.begin(sender, () =>
    createAtomicPdfIncrementalWriteStream(target, target, currentRev, undefined, undefined, 4)
  );

  // Now let the abandoned async begin finish creating its stream.
  continueCreate();

  const slowRes = await slowBeginPromise;
  assert.equal(slowRes.ok, false);
  assert.match(slowRes.error, /Renderer unavailable/);

  const postReloadRes = await postReloadBeginPromise;
  assert.equal(postReloadRes.ok, true, `Expected post-reload begin to succeed, got: ${JSON.stringify(postReloadRes)}`);
  assert.equal(await registry.writeChunk(postReloadRes.writeId, Buffer.from('+ok!'), sender), true);
  const finalCommit = await registry.commit(postReloadRes.writeId, sender);
  assert.equal(finalCommit.ok, true);
  assert.equal(registry.size, 0);
  assert.deepEqual((await fs.readdir(dir)).filter(p => p.endsWith('.tmp')), []);
  for (const ev of ['destroyed', 'render-process-gone', 'did-start-navigation', 'did-navigate', 'dom-ready']) {
    assert.equal(sender.listenerCount(ev), 0, `leaked listener for ${ev}`);
  }
});
