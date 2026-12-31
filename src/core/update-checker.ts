/**
 * App Update Checker & Semver Comparison Service
 *
 * Checks GitHub Releases (`v3ndettaaa/veditor`) when enabled. Pure comparison
 * and gating helpers are decoupled so both the Settings → About manual check
 * and the non-blocking startup notification banner share one tested source of truth.
 */

import { getAppVersion } from './app-version';
import { getElectronBridge, isTauri } from './platform';

export const GITHUB_RELEASES_API_URL = 'https://api.github.com/repos/v3ndettaaa/veditor/releases/latest';
export const GITHUB_RELEASES_PAGE_URL = 'https://github.com/v3ndettaaa/veditor/releases/latest';
export const DISMISSED_UPDATE_VERSION_KEY = 'veditor_dismissed_update_version';

export interface ReleaseAssetInfo {
  name: string;
  browserDownloadUrl: string;
  size: number;
  contentType?: string;
}

export interface ReleaseCheckResult {
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  releaseName: string;
  releaseNotes?: string;
  publishedAt?: string;
  isUpdateAvailable: boolean;
  assets?: ReleaseAssetInfo[];
}

// The release workflow puts Persian translations in a GitHub disclosure.
export function releaseNoteItems(body: string | undefined, language: 'en' | 'fa'): string[] {
  // Older releases contain only the bilingual lists without markers.
  const notes = body?.match(/<!-- veditor:notes -->([\s\S]*?)<!-- \/veditor:notes -->/)?.[1];
  const text = (notes ?? body)?.trim();
  if (!text || text.startsWith('See the assets below to download and install veditor')) return [];
  const translation = /<details>\s*<summary>فارسی<\/summary>\s*<div dir="rtl">([\s\S]*?)<\/div>\s*<\/details>/i;
  const persian = text.match(translation)?.[1].trim();
  const english = text.replace(translation, '').trim();
  const selected = language === 'fa' && persian ? persian : english || persian || '';
  return selected.split(/\r?\n/).map(line => {
    const item = line.trim().replace(/^[-*] +/, '');
    return notes ? item.replace(/^\*\*(.+?)\*\*/, '$1') : item;
  }).filter(Boolean);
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

function parseReleaseAssets(rawAssets: unknown): ReleaseAssetInfo[] {
  if (!Array.isArray(rawAssets)) return [];
  const out: ReleaseAssetInfo[] = [];
  for (const item of rawAssets) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name : '';
    const browserDownloadUrl =
      typeof rec.browserDownloadUrl === 'string'
        ? rec.browserDownloadUrl
        : typeof rec.browser_download_url === 'string'
        ? rec.browser_download_url
        : '';
    if (!name || !browserDownloadUrl) continue;
    out.push({
      name,
      browserDownloadUrl,
      size: Number(rec.size) || 0,
      contentType:
        typeof rec.contentType === 'string'
          ? rec.contentType
          : typeof rec.content_type === 'string'
          ? rec.content_type
          : undefined,
    });
  }
  return out;
}

function buildReleaseResult(
  raw: Record<string, unknown>,
  currentVersion: string
): ReleaseCheckResult {
  const rawTag =
    typeof raw.tag_name === 'string'
      ? raw.tag_name
      : typeof raw.tagName === 'string'
      ? raw.tagName
      : '';
  const latestVersion = normalizeVersion(rawTag);
  if (!latestVersion) {
    throw new Error('No release tag');
  }
  const releaseUrl = String(raw.html_url || raw.htmlUrl || GITHUB_RELEASES_PAGE_URL);
  const releaseName = String(raw.name || `v${latestVersion}`).trim();
  const publishedAt =
    typeof raw.published_at === 'string'
      ? raw.published_at
      : typeof raw.publishedAt === 'string'
      ? raw.publishedAt
      : undefined;
  const assets = parseReleaseAssets(raw.assets);
  return {
    currentVersion,
    latestVersion,
    releaseUrl,
    releaseName,
    releaseNotes: typeof raw.body === 'string' ? raw.body.trim() : undefined,
    publishedAt,
    isUpdateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    ...(assets.length > 0 ? { assets } : {}),
  };
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      try {
        onTimeout?.();
      } catch (_) {}
      reject(new Error('Could not connect to GitHub servers (timed out).'));
    }, timeoutMs);

    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function fetchReleaseViaBrowser(
  fetchFn: typeof fetch,
  timeoutMs: number,
  currentVersion: string
): Promise<ReleaseCheckResult> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const work = (async () => {
    const res = await fetchFn(GITHUB_RELEASES_API_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    return buildReleaseResult(data || {}, currentVersion);
  })();

  return raceWithTimeout(work, timeoutMs, () => controller?.abort());
}

export async function checkLatestGitHubRelease(opts?: {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  currentVersionOverride?: string;
}): Promise<ReleaseCheckResult> {
  const timeoutMs = Math.max(1000, opts?.timeoutMs ?? 5000);
  const currentVersion = normalizeVersion(
    opts?.currentVersionOverride ?? (await getAppVersion())
  );

  // Explicit custom fetchImpl (e.g. unit tests) bypasses native desktop bridges
  if (opts?.fetchImpl) {
    return fetchReleaseViaBrowser(opts.fetchImpl, timeoutMs, currentVersion);
  }

  // Electron desktop: use main-process net.fetch (system proxy, User-Agent, redirect fallback)
  const electron = getElectronBridge();
  if (electron?.updaterCheckLatest) {
    const data = await raceWithTimeout(
      electron.updaterCheckLatest(timeoutMs),
      timeoutMs + 750
    );
    return buildReleaseResult((data || {}) as unknown as Record<string, unknown>, currentVersion);
  }

  // Tauri desktop: use native Rust HTTP check (bypasses WebView2 CORS/TLS/rate-limit hangs),
  // falling back to WebView fetch only if the native curl binary cannot be started.
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const rawJson = await raceWithTimeout(
        invoke<string>('native_check_github_release', { timeoutMs }),
        timeoutMs + 750
      );
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      return buildReleaseResult(parsed || {}, currentVersion);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('Failed to start network process')) {
        throw err instanceof Error ? err : new Error(msg);
      }
    }
  }

  return fetchReleaseViaBrowser(fetch, timeoutMs, currentVersion);
}
