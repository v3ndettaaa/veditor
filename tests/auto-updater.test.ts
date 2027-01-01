import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  autoUpdaterController,
  isTrustedUpdateUrl,
  parseSha256SumsText,
  selectReleaseAsset
} from '../src/core/auto-updater';
import { isAllowedExternalUrl, openExternalUrl } from '../src/core/platform';
import type { ReleaseCheckResult } from '../src/core/update-checker';

describe('Auto-Updater Security & Asset Matching', () => {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  let prevWindow: Record<string, unknown> | undefined;

  beforeEach(() => {
    prevWindow = g.window;
    g.window = { open: vi.fn() };
    autoUpdaterController.reset();
  });

  afterEach(() => {
    autoUpdaterController.reset();
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
    vi.restoreAllMocks();
  });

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

  it('selects correct release assets based on platform and architecture', () => {
    const assets = [
      { name: 'veditor_7.1.0_x64_en-US.msi', browserDownloadUrl: 'https://github.com/.../msi', size: 40000 },
      { name: 'veditor_7.1.0_x64-setup.exe', browserDownloadUrl: 'https://github.com/.../exe', size: 50000 },
      { name: 'veditor-electron-7.0.0-linux-x64.AppImage', browserDownloadUrl: 'https://github.com/.../AppImage', size: 85000 },
      { name: 'veditor_7.0.0_amd64.deb', browserDownloadUrl: 'https://github.com/.../deb', size: 80000 },
    ];
    expect(selectReleaseAsset(assets, 'linux')?.name).toBe('veditor-electron-7.0.0-linux-x64.AppImage');
    expect(selectReleaseAsset(assets, 'linux', 'x64', 'appimage')?.name).toBe('veditor-electron-7.0.0-linux-x64.AppImage');
    expect(selectReleaseAsset(assets, 'linux', 'x64', 'deb')?.name).toBe('veditor_7.0.0_amd64.deb');
    expect(selectReleaseAsset(assets, 'windows', 'x64')?.name).toBe('veditor_7.1.0_x64-setup.exe');
  });

  it('matches Windows architecture before preferring Setup, including partial releases', () => {
    const asset = (name: string) => ({ name, browserDownloadUrl: 'https://github.com/.../download', size: 80000 });
    const setup = asset('veditor_1.2.3_x64-setup.exe');
    const msi = asset('veditor_1.2.3_x64_en-US.msi');
    const arm = asset('veditor_1.2.3_arm64_en-US.msi');
    for (const files of [[setup, msi, arm], [arm, msi, setup]]) {
      expect(selectReleaseAsset(files, 'windows', 'arm64')).toBe(arm);
      expect(selectReleaseAsset(files, 'windows', 'x64')).toBe(setup);
    }
    expect(selectReleaseAsset([arm, msi], 'windows', 'x64')).toBe(msi);
    expect(selectReleaseAsset([arm], 'windows', 'x64')).toBeNull();
    expect(selectReleaseAsset([setup, msi], 'windows', 'arm64')).toBeNull();
    expect(selectReleaseAsset([asset('veditor_arm64_en-US.msi.sig')], 'windows', 'arm64')).toBeNull();
    const alias = asset('veditor-AARCH64.MSI');
    expect(selectReleaseAsset([setup, alias], 'windows', 'arm64')).toBe(alias);
  });

  it('never substitutes another platform’s package when the installer is missing', () => {
    const asset = { browserDownloadUrl: 'https://github.com/.../download', size: 80000 };
    expect(selectReleaseAsset([{ ...asset, name: 'veditor.deb' }], 'windows')).toBeNull();
    expect(selectReleaseAsset([{ ...asset, name: 'veditor.exe' }], 'linux')).toBeNull();
    expect(selectReleaseAsset([{ ...asset, name: 'SHA256SUMS' }], 'windows')).toBeNull();
  });

  it('transitions to error state if desktop GitHub download hangs while connecting', async () => {
    vi.useFakeTimers();
    try {
      g.window!.__VEDITOR_ELECTRON__ = {
        isElectron: true,
        platform: 'win32',
        updaterDownloadAndApply: () => new Promise(() => {})
      };

      const release: ReleaseCheckResult = {
        currentVersion: '7.0.0',
        latestVersion: '7.1.0',
        releaseUrl: 'https://github.com/v3ndettaaa/veditor/releases/tag/v7.1.0',
        releaseName: 'veditor 7.1.0',
        isUpdateAvailable: true,
        assets: [
          {
            name: 'veditor_7.1.0_x64-setup.exe',
            browserDownloadUrl:
              'https://github.com/v3ndettaaa/veditor/releases/download/v7.1.0/veditor_7.1.0_x64-setup.exe',
            size: 40_000_000
          }
        ]
      };

      const updatePromise = autoUpdaterController.startUpdate(release, { connectTimeoutMs: 1200 });
      expect(autoUpdaterController.state).toBe('downloading');

      await vi.advanceTimersByTimeAsync(2300);
      await updatePromise;

      expect(autoUpdaterController.state).toBe('error');
      expect(autoUpdaterController.progress.errorMsg).toMatch(/timed out/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates external URLs safely before opening', async () => {
    expect(isAllowedExternalUrl('https://github.com/v3ndettaaa/veditor')).toBe(true);
    expect(isAllowedExternalUrl('http://example.com')).toBe(true);
    expect(isAllowedExternalUrl('mailto:test@example.com')).toBe(true);
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedExternalUrl('https://github.com\nbad')).toBe(false);

    const openSpy = vi.fn();
    g.window!.open = openSpy;
    expect(await openExternalUrl('javascript:alert(1)')).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    expect(await openExternalUrl('https://github.com/v3ndettaaa/veditor')).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      'https://github.com/v3ndettaaa/veditor',
      '_blank',
      'noopener,noreferrer'
    );
  });
});
