/**
 * App Update Checker & Semver Comparison Service
 *
 * Checks GitHub Releases (`v3ndettaaa/veditor`) when enabled. Pure comparison
 * and gating helpers are decoupled so both the Settings → About manual check
 * and the non-blocking startup notification banner share one tested source of truth.
 */

import { getAppVersion } from './app-version';

export const GITHUB_RELEASES_API_URL = 'https://api.github.com/repos/v3ndettaaa/veditor/releases/latest';
export const GITHUB_RELEASES_PAGE_URL = 'https://github.com/v3ndettaaa/veditor/releases/latest';
export const DISMISSED_UPDATE_VERSION_KEY = 'veditor_dismissed_update_version';

export interface ReleaseCheckResult {
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  releaseName: string;
  publishedAt?: string;
  isUpdateAvailable: boolean;
}

export function normalizeVersion(raw: string): string {
  return String(raw || '').trim().replace(/^v/i, '').trim();
}

/**
 * Compares two semantic version strings (`major.minor.patch`).
 * Returns `> 0` if `a > b`, `< 0` if `a < b`, and `0` if equal.
 */
export function compareSemver(a: string, b: string): number {
  const na = normalizeVersion(a);
  const nb = normalizeVersion(b);
  const pa = na.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = nb.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function shouldNotifyForUpdate(opts: {
  enabled: boolean;
  currentVersion: string;
  latestVersion: string;
  dismissedVersion?: string | null;
}): boolean {
  if (!opts.enabled) return false;
  const current = normalizeVersion(opts.currentVersion);
  const latest = normalizeVersion(opts.latestVersion);
  if (!current || !latest) return false;
  if (compareSemver(latest, current) <= 0) return false;
  if (opts.dismissedVersion && normalizeVersion(opts.dismissedVersion) === latest) {
    return false;
  }
  return true;
}

export function getDismissedUpdateVersion(): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY);
    }
  } catch (_) {}
  return null;
}

export function dismissUpdateVersion(version: string): void {
  const clean = normalizeVersion(version);
  if (!clean) return;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, clean);
    }
  } catch (_) {}
}

export function clearDismissedUpdateVersion(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      localStorage.removeItem(DISMISSED_UPDATE_VERSION_KEY);
    }
  } catch (_) {}
}

export async function checkLatestGitHubRelease(opts?: {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  currentVersionOverride?: string;
}): Promise<ReleaseCheckResult> {
  const timeoutMs = opts?.timeoutMs ?? 6500;
  const fetchFn = opts?.fetchImpl ?? fetch;
  const currentVersion = normalizeVersion(
    opts?.currentVersionOverride ?? (await getAppVersion())
  );

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer =
    controller && typeof window !== 'undefined'
      ? window.setTimeout(() => controller.abort(), timeoutMs)
      : null;

  try {
    const res = await fetchFn(GITHUB_RELEASES_API_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const latestVersion = normalizeVersion(data?.tag_name || '');
    if (!latestVersion) {
      throw new Error('No release tag');
    }
    const releaseUrl = String(data?.html_url || GITHUB_RELEASES_PAGE_URL);
    const releaseName = String(data?.name || `v${latestVersion}`).trim();
    const publishedAt = typeof data?.published_at === 'string' ? data.published_at : undefined;
    return {
      currentVersion,
      latestVersion,
      releaseUrl,
      releaseName,
      publishedAt,
      isUpdateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    };
  } finally {
    if (timer !== null && typeof window !== 'undefined') {
      window.clearTimeout(timer);
    }
  }
}
