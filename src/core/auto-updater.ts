/**
 * In-App Auto-Updater Controller & Release Asset Selector
 *
 * Handles safe release asset matching across runtime platforms (Linux AppImage/deb,
 * Windows NSIS/MSI), trusted GitHub URL allowlisting, SHA-256 integrity
 * verification, strict connection timeouts, and reactive UI state management.
 */

import {
  checkLatestGitHubRelease,
  type ReleaseAssetInfo,
  type ReleaseCheckResult,
} from './update-checker';
import {
  detectUserOs,
  getElectronBridge,
  isDesktop,
  isTauri,
  openExternalUrl,
} from './platform';

export type { ReleaseAssetInfo };

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'restarting'
  | 'error';

export interface UpdateProgressInfo {
  state: UpdateState;
  percent: number;
  bytesReceived: number;
  totalBytes: number;
  statusText: string;
  errorMsg?: string;
  release?: ReleaseCheckResult | null;
}

const TRUSTED_GITHUB_DOMAINS = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
];

const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

export function isTrustedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    const isAllowed = TRUSTED_GITHUB_DOMAINS.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
    if (!isAllowed) return false;
    // Block loopback or private IP ranges in hostnames
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.startsWith('10.') ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('172.16.')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function parseSha256SumsText(text: string, targetAssetName: string): string | null {
  const lines = String(text || '').split(/\r?\n/);
  const cleanTarget = targetAssetName.trim().toLowerCase();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      const hash = parts[0].trim().toLowerCase();
      const filename = parts.slice(1).join(' ').trim().replace(/^[*]/, '').toLowerCase();
      if (filename === cleanTarget || filename.endsWith(`/${cleanTarget}`)) {
        if (/^[0-9a-f]{64}$/.test(hash)) {
          return hash;
        }
      }
    }
  }
  return null;
}

function detectArchHint(): 'arm64' | 'x64' {
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { userAgentData?: { architecture?: string } };
    const arch = `${nav.userAgentData?.architecture || ''} ${navigator.userAgent || ''} ${navigator.platform || ''}`.toLowerCase();
    if (arch.includes('arm64') || arch.includes('aarch64') || arch.includes('arm')) {
      return 'arm64';
    }
  }
  return 'x64';
}

export function selectReleaseAsset(
  assets: ReleaseAssetInfo[],
  platform: 'linux' | 'windows' = 'linux',
  archHint: 'arm64' | 'x64' = detectArchHint(),
  linuxPkgHint?: 'appimage' | 'deb'
): ReleaseAssetInfo | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  // Windows ARM64 ships as MSI only. An x64 Setup must never outrank it,
  // even when release assets arrive at different times.
  if (platform === 'windows') {
    const architecture = archHint === 'arm64'
      ? /(?:^|[_.-])(?:arm64|aarch64)(?=[_.-])/i
      : /(?:^|[_.-])(?:x64|x86_64|amd64)(?=[_.-])/i;
    const compatible = assets.filter(asset => architecture.test(asset.name));
    return compatible.find(asset => /setup\.exe$/i.test(asset.name))
      ?? compatible.find(asset => /\.exe$/i.test(asset.name))
      ?? compatible.find(asset => /\.msi$/i.test(asset.name))
      ?? null;
  }

  const targetExts = linuxPkgHint === 'deb' ? ['.deb', '.appimage'] : ['.appimage', '.deb'];

  for (const ext of targetExts) {
    const matches = assets.filter((a) => a.name.toLowerCase().endsWith(ext));
    if (matches.length === 0) continue;
    if (matches.length === 1) return matches[0];

    const archTokens = archHint === 'arm64' ? ['aarch64', 'arm64'] : ['x64', 'x86_64', 'amd64'];
    const archMatch = matches.find((a) =>
      archTokens.some((tok) => a.name.toLowerCase().includes(tok))
    );
    if (archMatch) return archMatch;

    return matches[0];
  }
  return null;
}

class AutoUpdaterController {
  private _state: UpdateState = 'idle';
  private _progress: UpdateProgressInfo = {
    state: 'idle',
    percent: 0,
    bytesReceived: 0,
    totalBytes: 0,
    statusText: '',
    release: null,
  };
  private _listeners = new Set<(info: UpdateProgressInfo) => void>();
  private _activeRunId = 0;
  private _activeCleanup: (() => void) | null = null;

  public get state(): UpdateState {
    return this._state;
  }

  public get progress(): UpdateProgressInfo {
    return { ...this._progress };
  }

  public subscribe(listener: (info: UpdateProgressInfo) => void): () => void {
    this._listeners.add(listener);
    listener(this.progress);
    return () => this._listeners.delete(listener);
  }

  private setState(state: UpdateState, patch: Partial<UpdateProgressInfo> = {}): void {
    this._state = state;
    this._progress = {
      ...this._progress,
      state,
      ...patch,
    };
    for (const l of this._listeners) {
      try {
        l(this.progress);
      } catch (_) {}
    }
  }

  public reset(): void {
    this._activeRunId += 1;
    this._activeCleanup?.();
    this._activeCleanup = null;
    this._state = 'idle';
    this._progress = {
      state: 'idle',
      percent: 0,
      bytesReceived: 0,
      totalBytes: 0,
      statusText: '',
      errorMsg: undefined,
      release: null,
    };
    for (const l of this._listeners) {
      try {
        l(this.progress);
      } catch (_) {}
    }
  }

  public async startUpdate(
    release: ReleaseCheckResult,
    opts?: { connectTimeoutMs?: number }
  ): Promise<void> {
    if (
      this._state === 'downloading' ||
      this._state === 'verifying' ||
      this._state === 'applying'
    ) {
      return;
    }

    const connectTimeoutMs = Math.max(1000, opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    const runId = ++this._activeRunId;
    this._activeCleanup?.();
    this._activeCleanup = null;

    const isRunActive = () => this._activeRunId === runId;

    this.setState('downloading', {
      percent: 2,
      bytesReceived: 0,
      totalBytes: 0,
      statusText: 'Connecting to GitHub servers…',
      errorMsg: undefined,
      release,
    });

    // Non-native environments cannot self-install binaries; open official release page safely.
    if (!isDesktop()) {
      const opened = await openExternalUrl(release.releaseUrl);
      if (!isRunActive()) return;
      if (!opened) {
        this.setState('error', {
          errorMsg: 'Could not open the GitHub Releases page.',
          statusText: 'Failed to open release page',
        });
        return;
      }
      this.reset();
      return;
    }

    let connectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let nativeUnlisten: (() => void) | null = null;
    let hasReceivedDownloadData = false;
    let rejectConnectTimeout: ((err: Error) => void) | null = null;

    const clearConnectTimer = () => {
      if (connectTimer !== null) {
        globalThis.clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const markConnected = () => {
      hasReceivedDownloadData = true;
      clearConnectTimer();
    };

    const cleanupRun = () => {
      clearConnectTimer();
      try {
        nativeUnlisten?.();
      } catch (_) {}
      nativeUnlisten = null;
    };
    this._activeCleanup = cleanupRun;

    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectConnectTimeout = reject;
    });

    connectTimer = globalThis.setTimeout(() => {
      connectTimer = null;
      if (!isRunActive() || hasReceivedDownloadData) return;
      rejectConnectTimeout?.(new Error('Could not connect to GitHub servers (timed out).'));
    }, connectTimeoutMs + 1000);

    try {
      // Ensure downloadable assets list is present (redirect fallback omits assets)
      let effectiveRelease = release;
      if (!effectiveRelease.assets || effectiveRelease.assets.length === 0) {
        const refreshed = await Promise.race([
          checkLatestGitHubRelease({
            timeoutMs: Math.min(connectTimeoutMs, 5000),
            currentVersionOverride: release.currentVersion,
          }),
          timeoutPromise,
        ]);
        if (!isRunActive()) return;
        effectiveRelease = refreshed;
      }

      const assets = effectiveRelease.assets ?? [];
      if (assets.length === 0) {
        throw new Error(
          'Could not fetch installer package list from GitHub. Use Manual Download below.'
        );
      }

      const targetOs = detectUserOs();
      if (targetOs === 'unknown') throw new Error('Unsupported operating system for automatic updates.');
      const electron = getElectronBridge();
      let archHint: 'arm64' | 'x64' = detectArchHint();
      let linuxPkgHint: 'appimage' | 'deb' | undefined;
      if (electron) {
        if (electron.arch === 'arm64' || electron.arch === 'aarch64') {
          archHint = 'arm64';
        } else if (electron.arch) {
          archHint = 'x64';
        }
        if (targetOs === 'linux') {
          linuxPkgHint = electron.isAppImage ? 'appimage' : 'deb';
        }
      } else if (isTauri()) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const nativeArch = await invoke<string>('native_get_arch');
          if (nativeArch === 'aarch64' || nativeArch === 'arm64') {
            archHint = 'arm64';
          } else if (nativeArch) {
            archHint = 'x64';
          }
        } catch {
          // Fall back to navigator hint
        }
      }
      const asset = selectReleaseAsset(assets, targetOs, archHint, linuxPkgHint);
      if (!asset || !isTrustedUpdateUrl(asset.browserDownloadUrl)) {
        throw new Error('No trusted installer package found for this platform.');
      }

      if (electron && typeof electron.updaterDownloadAndApply === 'function') {
        if (typeof electron.onUpdaterProgress === 'function') {
          nativeUnlisten = electron.onUpdaterProgress((info) => {
            if (!isRunActive()) return;
            if (
              info.bytesReceived > 0 ||
              info.state === 'verifying' ||
              info.state === 'applying'
            ) {
              markConnected();
            }
            if (info.state === 'error') {
              this.setState('error', {
                errorMsg: info.errorMsg || 'Update failed.',
                statusText: 'Update failed',
                release: effectiveRelease,
              });
              return;
            }
            this.setState(info.state, {
              percent: Math.max(2, Math.min(100, Math.round(info.percent))),
              bytesReceived: info.bytesReceived || 0,
              totalBytes: info.totalBytes || asset.size || 0,
              statusText: info.statusText || 'Downloading update package…',
              release: effectiveRelease,
            });
          });
        }

        const res = await Promise.race([
          electron.updaterDownloadAndApply({
            releaseUrl: effectiveRelease.releaseUrl,
            assetUrl: asset.browserDownloadUrl,
            assetName: asset.name,
            timeoutMs: connectTimeoutMs,
          }),
          timeoutPromise,
        ]);
        if (!isRunActive()) return;
        markConnected();
        if (res && res.ok) {
          this.setState('restarting', {
            percent: 100,
            statusText:
              res.action === 'relaunched'
                ? 'Applying update and restarting…'
                : 'Installer launched — follow setup to complete the update.',
            release: effectiveRelease,
          });
          return;
        }
        throw new Error(res?.error || 'Could not download update from GitHub.');
      }

      if (isTauri()) {
        const [{ invoke }, { listen }] = await Promise.all([
          import('@tauri-apps/api/core'),
          import('@tauri-apps/api/event'),
        ]);
        if (!isRunActive()) return;

        nativeUnlisten = await listen<{
          state: 'downloading' | 'applying';
          bytesReceived: number;
          statusText: string;
        }>('veditor://update-progress', (event) => {
          if (!isRunActive()) return;
          const payload = event.payload;
          if (!payload) return;
          if (payload.bytesReceived > 0 || payload.state === 'applying') {
            markConnected();
          }
          const totalBytes = asset.size || 0;
          const pct =
            payload.state === 'applying'
              ? 96
              : totalBytes > 0
              ? Math.min(
                  94,
                  Math.max(8, Math.round((payload.bytesReceived / totalBytes) * 88) + 5)
                )
              : 45;
          this.setState(payload.state === 'applying' ? 'applying' : 'downloading', {
            percent: pct,
            bytesReceived: payload.bytesReceived || 0,
            totalBytes,
            statusText: payload.statusText || 'Downloading update package…',
            release: effectiveRelease,
          });
        });

        await Promise.race([
          invoke<string>('native_download_and_install_update', {
            url: asset.browserDownloadUrl,
            fileName: asset.name,
            timeoutMs: connectTimeoutMs,
          }),
          timeoutPromise,
        ]);
        if (!isRunActive()) return;
        markConnected();
        this.setState('restarting', {
          percent: 100,
          bytesReceived: asset.size || this._progress.bytesReceived,
          totalBytes: asset.size || this._progress.totalBytes,
          statusText: 'Installer launched — follow setup to complete the update.',
          release: effectiveRelease,
        });
        return;
      }

      const opened = await openExternalUrl(effectiveRelease.releaseUrl);
      if (!isRunActive()) return;
      if (!opened) {
        throw new Error('Could not open the GitHub Releases page.');
      }
      this.reset();
    } catch (err) {
      if (!isRunActive()) return;
      const msg =
        err instanceof Error ? err.message : String(err || 'Could not connect to GitHub servers.');
      this.setState('error', {
        errorMsg: msg || 'Could not connect to GitHub servers.',
        statusText: 'Update failed',
      });
    } finally {
      cleanupRun();
      if (this._activeCleanup === cleanupRun) {
        this._activeCleanup = null;
      }
    }
  }
}

export const autoUpdaterController = new AutoUpdaterController();
