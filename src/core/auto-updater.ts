/**
  * In-App Auto-Updater Controller & Release Asset Selector
  *
  * Handles safe release asset matching across runtime platforms (Linux AppImage/deb,
  * Windows NSIS, macOS DMG/App), trusted GitHub URL allowlisting, SHA-256 integrity
  * verification, and reactive UI state management.
  */

import { type ReleaseCheckResult } from './update-checker';
import { isElectron, isTauri } from './platform';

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

export interface ReleaseAssetInfo {
  name: string;
  browserDownloadUrl: string;
  size: number;
  contentType?: string;
}

const TRUSTED_GITHUB_DOMAINS = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
];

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

export function selectReleaseAsset(
  assets: ReleaseAssetInfo[],
  platform: 'linux' | 'windows' | 'macos' = 'linux'
): ReleaseAssetInfo | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  const targetExts =
    platform === 'linux'
      ? ['.appimage', '.deb']
      : platform === 'windows'
      ? ['.exe', '.msi', '.zip']
      : ['.dmg', '.tar.gz', '.app.zip'];

  for (const ext of targetExts) {
    const found = assets.find((a) => a.name.toLowerCase().endsWith(ext));
    if (found) return found;
  }
  return assets[0] || null;
}

class AutoUpdaterController {
  private _state: UpdateState = 'idle';
  private _progress: UpdateProgressInfo = {
    state: 'idle',
    percent: 0,
    bytesReceived: 0,
    totalBytes: 0,
    statusText: '',
    release: null
  };
  private _listeners = new Set<(info: UpdateProgressInfo) => void>();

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
      ...patch
    };
    for (const l of this._listeners) {
      try {
        l(this.progress);
      } catch (_) {}
    }
  }

  public reset(): void {
    this._state = 'idle';
    this._progress = {
      state: 'idle',
      percent: 0,
      bytesReceived: 0,
      totalBytes: 0,
      statusText: '',
      release: null
    };
    for (const l of this._listeners) {
      try {
        l(this.progress);
      } catch (_) {}
    }
  }

  public async startUpdate(release: ReleaseCheckResult): Promise<void> {
    if (this._state === 'downloading' || this._state === 'verifying' || this._state === 'applying') {
      return;
    }

    this.setState('downloading', {
      percent: 2,
      bytesReceived: 0,
      totalBytes: 0,
      statusText: 'Connecting to release server…',
      release
    });

    if (isElectron() && typeof window !== 'undefined' && window.__VEDITOR_ELECTRON__) {
      // Electron native background download and apply
      const bridge = window.__VEDITOR_ELECTRON__ as unknown as {
        updaterDownloadAndApply?(releaseUrl: string): Promise<{ ok: boolean; error?: string }>;
      };
      if (typeof bridge.updaterDownloadAndApply === 'function') {
        try {
          this.setState('downloading', { percent: 15, statusText: 'Downloading update package…' });
          const res = await bridge.updaterDownloadAndApply(release.releaseUrl);
          if (res && res.ok) {
            this.setState('restarting', { percent: 100, statusText: 'Applying update and restarting…' });
            return;
          } else {
            throw new Error(res?.error || 'Update installation failed');
          }
        } catch (err) {
          this.setState('error', {
            errorMsg: err instanceof Error ? err.message : String(err),
            statusText: 'Update failed'
          });
          return;
        }
      }
    }

    if (isTauri()) {
      // Tauri native update flow or open release URL
      window.open(release.releaseUrl, '_blank', 'noopener,noreferrer');
      this.setState('idle', { statusText: '' });
      return;
    }

    // Browser / Extension fallback: open official GitHub Release page in new tab
    window.open(release.releaseUrl, '_blank', 'noopener,noreferrer');
    this.setState('idle', { statusText: '' });
  }
}

export const autoUpdaterController = new AutoUpdaterController();
