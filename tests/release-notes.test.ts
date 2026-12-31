import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { releaseNoteItems } from '../src/core/update-checker';

function render(names: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'veditor-notes-'));
  try {
    writeFileSync(join(cwd, 'package.json'), '{"version":"1.2.3"}');
    writeFileSync(join(cwd, 'CHANGELOG.md'), [
      '## [1.2.3]', '### English', '- Faster in 1.2.3. Try it.', '### فارسی', '- سریع‌تر شد. امتحان کنید.'
    ].join('\n'));
    writeFileSync(join(cwd, 'files.json'), JSON.stringify([
      ...names.map(name => ({ name, state: 'uploaded', size: 1572864 })),
      { name: 'veditor_1.2.3_x64_en-US.msi', state: 'starter', size: 0 }
    ]));
    return execFileSync(process.execPath, [resolve('scripts/release-notes.mjs'), 'files.json'], { cwd, encoding: 'utf8' });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it('keeps release artwork, downloads and formatting out of the in-app notes', () => {
  const body = render(['veditor_1.2.3_x64-setup.exe']);
  expect(body).toContain('**Faster in 1.2.3.** Try it.');
  expect(body).toContain('/releases/download/v1.2.3/veditor_1.2.3_x64-setup.exe');
  expect(body).toContain('1.5 MiB');
  expect(body).not.toContain('.AppImage');
  expect(body).not.toContain('.msi');
  expect(releaseNoteItems(body, 'en')).toEqual(['Faster in 1.2.3. Try it.']);
  expect(releaseNoteItems(body, 'fa')).toEqual(['سریع‌تر شد. امتحان کنید.']);
});

it('links only completed packages for the current version on Linux-only runs', () => {
  const image = 'veditor-electron-1.2.3-linux-x86_64.AppImage';
  const body = render([image, image + '.zsync', 'veditor-electron-1.2.3-linux-amd64.deb', 'veditor_1.2.2_x64-setup.exe']);
  expect(body).toContain(image + '.zsync');
  expect(body).toContain('amd64.deb');
  expect(body).not.toContain('Windows');
  expect(render([])).not.toContain('/releases/download/');
});
