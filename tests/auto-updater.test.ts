import { describe, it, expect } from 'vitest';
import { isTrustedUpdateUrl, parseSha256SumsText, selectReleaseAsset } from '../src/core/auto-updater';

describe('Auto-Updater Security & Asset Matching', () => {
  it('allows trusted GitHub release URLs and rejects non-HTTPS or untrusted hosts', () => {
    expect(isTrustedUpdateUrl('https://github.com/v3ndettaaa/veditor/releases/download/v7.0.0/veditor.AppImage')).toBe(true);
    expect(isTrustedUpdateUrl('https://objects.githubusercontent.com/github-releases/release.AppImage')).toBe(true);
    expect(isTrustedUpdateUrl('http://github.com/v3ndettaaa/veditor/releases/download/v7.0.0/veditor.AppImage')).toBe(false);
    expect(isTrustedUpdateUrl('https://malicious.com/veditor.AppImage')).toBe(false);
    expect(isTrustedUpdateUrl('https://localhost/veditor.AppImage')).toBe(false);
    expect(isTrustedUpdateUrl('https://127.0.0.1/veditor.AppImage')).toBe(false);
  });

  it('parses SHA256SUMS text correctly for target asset names', () => {
    const sums = `
      e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  veditor-electron-7.0.0-linux-x64.AppImage
      a1b2c3d4e5f678901234567890abcdef1234567890abcdef1234567890abcdef  veditor-electron-7.0.0-linux-x64.deb
    `;
    expect(parseSha256SumsText(sums, 'veditor-electron-7.0.0-linux-x64.AppImage')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    expect(parseSha256SumsText(sums, 'nonexistent.AppImage')).toBeNull();
  });

  it('selects correct release assets based on platform', () => {
    const assets = [
      { name: 'veditor-windows-setup.exe', browserDownloadUrl: 'https://github.com/.../exe', size: 50000 },
      { name: 'veditor-electron-7.0.0-linux-x64.AppImage', browserDownloadUrl: 'https://github.com/.../AppImage', size: 85000 },
      { name: 'veditor_7.0.0_amd64.deb', browserDownloadUrl: 'https://github.com/.../deb', size: 80000 }
    ];
    const selectedLinux = selectReleaseAsset(assets, 'linux');
    expect(selectedLinux?.name).toBe('veditor-electron-7.0.0-linux-x64.AppImage');
  });
});
