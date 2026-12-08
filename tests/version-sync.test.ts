import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readRepoFile = (relPath: string): string =>
  readFileSync(resolve(process.cwd(), relPath), 'utf8');

describe('Project version consistency', () => {
  it('keeps package.json version synchronized across every manifest, package recipe, doc, and exporter', () => {
    const rootPkg = JSON.parse(readRepoFile('package.json')) as { version: string };
    const expected = rootPkg.version;
    expect(expected).toMatch(/^\d+\.\d+\.\d+$/);

    const electronPkg = JSON.parse(readRepoFile('electron/package.json')) as { version: string };
    expect(electronPkg.version).toBe(expected);

    const chromeManifest = JSON.parse(readRepoFile('manifest.chrome.json')) as {
      version: string;
      version_name: string;
    };
    expect(chromeManifest.version).toBe(expected);
    expect(chromeManifest.version_name).toBe(expected);

    const firefoxManifest = JSON.parse(readRepoFile('manifest.firefox.json')) as { version: string };
    expect(firefoxManifest.version).toBe(expected);

    const tauriConf = JSON.parse(readRepoFile('src-tauri/tauri.conf.json')) as { version: string };
    expect(tauriConf.version).toBe(expected);

    const cargoToml = readRepoFile('src-tauri/Cargo.toml');
    expect(cargoToml).toContain(`version = "${expected}"`);

    const exportDataTs = readRepoFile('src/io/export-data.ts');
    expect(exportDataTs).toContain(`version: '${expected}'`);

    const popupHtml = readRepoFile('popup.html');
    expect(popupHtml).toContain(`>v${expected}<`);

    const readmeMd = readRepoFile('README.md');
    expect(readmeMd).toContain(`release-v${expected}-`);
    expect(readmeMd).toContain(`Download v${expected}`);
    expect(readmeMd).toContain(`Download for Linux (v${expected})`);
    expect(readmeMd).toContain(`veditor_${expected}_amd64.deb`);
    expect(readmeMd).toContain(`veditor-${expected}-1.x86_64.rpm`);
    expect(readmeMd).toContain(`veditor_${expected}_amd64.AppImage`);

    const chromeStoreMd = readRepoFile('CHROMEWEBSTORE.md');
    expect(chromeStoreMd).toContain(`**Version**: ${expected}`);

    const pkgbuild = readRepoFile('packaging/aur/PKGBUILD');
    expect(pkgbuild).toContain(`pkgver=${expected}`);

    const homebrewRb = readRepoFile('packaging/homebrew/veditor.rb');
    expect(homebrewRb).toContain(`version "${expected}"`);

    const scoopJson = JSON.parse(readRepoFile('packaging/scoop/veditor.json')) as {
      version: string;
      architecture: { '64bit': { url: string } };
    };
    expect(scoopJson.version).toBe(expected);
    expect(scoopJson.architecture['64bit'].url).toContain(`/v${expected}/veditor_${expected}_x64-setup.exe`);

    const wingetYaml = readRepoFile('packaging/winget/v3ndettaaa.VEditor.yaml');
    expect(wingetYaml).toContain(`PackageVersion: ${expected}`);
    expect(wingetYaml).toContain(`/v${expected}/veditor_${expected}_x64-setup.exe`);
  });
});
