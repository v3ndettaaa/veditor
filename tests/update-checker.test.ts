import { describe, it, expect } from 'vitest';
import {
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

  it('parses GitHub release API responses with a mocked fetch', async () => {
    const mockFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v6.2.0',
          name: 'veditor 6.2.0',
          html_url: 'https://github.com/v3ndettaaa/veditor/releases/tag/v6.2.0',
          published_at: '2026-12-01T00:00:00Z'
        })
      }) as Response) as unknown as typeof fetch;

    const result = await checkLatestGitHubRelease({
      fetchImpl: mockFetch,
      currentVersionOverride: '6.1.0'
    });

    expect(result.currentVersion).toBe('6.1.0');
    expect(result.latestVersion).toBe('6.2.0');
    expect(result.releaseName).toBe('veditor 6.2.0');
    expect(result.releaseUrl).toBe('https://github.com/v3ndettaaa/veditor/releases/tag/v6.2.0');
    expect(result.isUpdateAvailable).toBe(true);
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
});
