import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import pkg from '../package.json' with { type: 'json' };

const dir = await mkdtemp(join(tmpdir(), 'veditor-test-'));
const pdf = await PDFDocument.create();
pdf.addPage().drawText('Windows Electron test');
const path = join(dir, 'test document.pdf');
await writeFile(path, await pdf.save());

const editor = await _electron.launch({
  executablePath: resolve('dist/electron/win-unpacked/veditor.exe'),
  args: [`--user-data-dir=${join(dir, 'profile')}`, path],
  timeout: 60000
});
try {
  const page = await editor.firstWindow({ timeout: 30000 });
  page.on('pageerror', err => console.error(err));
  await page.locator('.pdf-page-canvas').first().waitFor({ state: 'visible', timeout: 45000 });
  assert.match(await page.locator('.doc-tab-title').first().innerText(), /test document/);
  const info = await page.evaluate(async () => {
    const bridge = window.__VEDITOR_ELECTRON__;
    return [bridge.platform, bridge.arch, await bridge.getVersion()];
  });
  assert.deepEqual(info, ['win32', 'x64', pkg.version]);
  console.log('Opened test document in packaged Electron', info);
} finally {
  await editor.evaluate(({ app }) => app.exit(0)).catch(() => {});
}
