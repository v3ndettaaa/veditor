import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePdfFixture } from './pdf-fixture.mjs';

const dir = await mkdtemp(join(process.env.VEDITOR_BENCH_DIR || tmpdir(), 'veditor-save-'));
console.log(dir);
for (const [name, pages, scanned] of [['control', 3, false], ['text', 700, false], ['scan', 680, true]]) {
  if (process.argv.includes('--smoke') && name !== 'control') continue;
  const bytes = await makePdfFixture(pages, scanned);
  await writeFile(join(dir, name + '.pdf'), bytes, { flag: 'wx' });
  console.log(name, pages, 'pages', bytes.length, 'bytes');
}
