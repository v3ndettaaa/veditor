import { describe, it, expect } from 'vitest';
import {
  releaseNoteItems,
  normalizeVersion,
  compareSemver,
  shouldNotifyForUpdate,
  checkLatestGitHubRelease
} from '../src/core/update-checker';

describe('Update Checker & Offline Gate', () => {
  it('normalizes version tags cleanly', () => {
    expect(normalizeVersion('v6.2.0')).toBe('6.2.0');
    expect(normalizeVersion(' V6.1.3 ')).toBe('6.1.3');
    expect(normalizeVersion('6.1.0')).toBe('6.1.0');
    expect(normalizeVersion('')).toBe('');
  });

  it('compares semver strings accurately across major, minor, and patch segments', () => {
    expect(compareSemver('6.2.0', '6.1.0')).toBeGreaterThan(0);
    expect(compareSemver('v7.0.0', '6.9.9')).toBeGreaterThan(0);
    expect(compareSemver('6.1.1', '6.1.0')).toBeGreaterThan(0);
    expect(compareSemver('6.1.0', 'v6.1.0')).toBe(0);
    expect(compareSemver('6.0.9', '6.1.0')).toBeLessThan(0);
    expect(compareSemver('5.9.9', '6.0.0')).toBeLessThan(0);
  });

  it('gates notifications based on offline toggle, version diff, and dismissed version', () => {
    // Offline mode (disabled) never notifies
    expect(
      shouldNotifyForUpdate({
        enabled: false,
        currentVersion: '6.1.0',
        latestVersion: '6.2.0',
        dismissedVersion: null
      })
    ).toBe(false);

    // Same or older version never notifies
    expect(
      shouldNotifyForUpdate({
        enabled: true,
        currentVersion: '6.1.0',
        latestVersion: '6.1.0',
        dismissedVersion: null
      })
    ).toBe(false);
    expect(
      shouldNotifyForUpdate({
        enabled: true,
        currentVersion: '6.2.0',
        latestVersion: '6.1.5',
        dismissedVersion: null
      })
    ).toBe(false);

    // Newer version notifies when enabled and not dismissed
    expect(
      shouldNotifyForUpdate({
        enabled: true,
        currentVersion: '6.1.0',
        latestVersion: 'v6.2.0',
        dismissedVersion: null
      })
    ).toBe(true);

    // Dismissed version suppresses notification for that exact version, not a newer one
    expect(
      shouldNotifyForUpdate({
        enabled: true,
        currentVersion: '6.1.0',
        latestVersion: '6.2.0',
        dismissedVersion: 'v6.2.0'
      })
    ).toBe(false);
    expect(
      shouldNotifyForUpdate({
        enabled: true,
        currentVersion: '6.1.0',
        latestVersion: '6.3.0',
        dismissedVersion: '6.2.0'
      })
    ).toBe(true);
  });

  it('parses GitHub release API responses including downloadable assets', async () => {
    const mockFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v6.2.0',
          body: '- Faster saves',
          name: 'veditor 6.2.0',
          html_url: 'https://github.com/v3ndettaaa/veditor/releases/tag/v6.2.0',
          published_at: '2026-12-01T00:00:00Z',
          assets: [
            {
              name: 'veditor_6.2.0_x64-setup.exe',
              browser_download_url:
                'https://github.com/v3ndettaaa/veditor/releases/download/v6.2.0/veditor_6.2.0_x64-setup.exe',
              size: 12345678,
              content_type: 'application/x-msdos-program'
            }
          ]
        })
      }) as Response) as unknown as typeof fetch;

    const result = await checkLatestGitHubRelease({
      fetchImpl: mockFetch,
      currentVersionOverride: '6.1.0'
    });

    expect(result.currentVersion).toBe('6.1.0');
    expect(result.latestVersion).toBe('6.2.0');
    expect(result.releaseNotes).toBe('- Faster saves');
    expect(result.releaseName).toBe('veditor 6.2.0');
    expect(result.releaseUrl).toBe('https://github.com/v3ndettaaa/veditor/releases/tag/v6.2.0');
    expect(result.isUpdateAvailable).toBe(true);
    expect(result.assets).toHaveLength(1);
    expect(result.assets?.[0]?.name).toBe('veditor_6.2.0_x64-setup.exe');
    expect(result.assets?.[0]?.size).toBe(12345678);
  });

  it('throws on non-OK HTTP status from GitHub Releases API', async () => {
    const failingFetch = (async () =>
      ({
        ok: false,
        status: 403,
        json: async () => ({})
      }) as Response) as unknown as typeof fetch;

    await expect(
      checkLatestGitHubRelease({
        fetchImpl: failingFetch,
        currentVersionOverride: '6.1.0'
      })
    ).rejects.toThrow('HTTP 403');
  });

  it('rejects cleanly when GitHub connection hangs past timeoutMs', async () => {
    const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('Aborted'));
        });
      })) as unknown as typeof fetch;

    await expect(
      checkLatestGitHubRelease({
        fetchImpl: hangingFetch,
        timeoutMs: 1000,
        currentVersionOverride: '6.1.0'
      })
    ).rejects.toThrow(/timed out|Aborted/i);
  });
});

describe('Update banner release notes', () => {
  it('selects the translated list from GitHub release Markdown', () => {
    const body = '- Faster saves\r\n<details>\r\n<summary>فارسی</summary>\r\n<div dir="rtl">\r\n- ذخیرهٔ سریع‌تر\r\n</div>\r\n</details>';
    expect(releaseNoteItems(body, 'en')).toEqual(['Faster saves']);
    expect(releaseNoteItems(body, 'fa')).toEqual(['ذخیرهٔ سریع‌تر']);
  });

  it('falls back to English and skips generic download instructions', () => {
    expect(releaseNoteItems('- Faster saves', 'fa')).toEqual(['Faster saves']);
    expect(releaseNoteItems(undefined, 'fa')).toEqual([]);
    expect(releaseNoteItems('See the assets below to download and install veditor for Windows', 'en')).toEqual([]);
  });
});
