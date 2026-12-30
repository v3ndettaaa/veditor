import type { NativeDestinationState, NativeWriteOptions, NativeWriteResult } from '../io/native-fs';

/** Detect native shell capabilities in Electron, Tauri and the test harness. */
export interface ElectronFileNode {
  id: string;
  name: string;
  path: string;
  isDirectory: boolean;
  children?: ElectronFileNode[];
}

export interface ElectronDirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export type UserOsType = 'linux' | 'windows' | 'unknown';

export interface DefaultPdfOpenerResult {
  ok: boolean;
  os: 'linux' | 'windows' | 'web';
  needsSystemConfirm?: boolean;
  message?: string;
}

export interface ElectronBridge {
  readonly isElectron: true;
  readonly verifiesPdfRevision?: boolean;
  readonly platform: string;
  readonly arch?: string;
  readonly isAppImage?: boolean;
  watchHuionPad?(enabled: boolean): void;
  onHuionPad?(callback: (key: number, down: boolean, reason?: 'denied' | 'missing' | 'unavailable') => void): () => void;
  getVersion(): Promise<string>;
  takeStartupFile(): Promise<string | null>;
  setDefaultPdfOpener?(): Promise<DefaultPdfOpenerResult>;
  isTilingWM?(): Promise<boolean>;
  openPdfDialog(): Promise<{ path: string } | null>;
  readPreviewRange?(path: string, offset: number, length: number, mtimeMs?: number):
    Promise<{ bytes: Uint8Array; size: number; mtimeMs: number }>;
  readPdfChunk?(path: string, id?: string): Promise<{
    size: number; chunk: Uint8Array; id?: string; revision?: string; stream?: boolean;
  }>;
  closePdfRead?(id: string): Promise<void>;
  savePdfDialog(suggestedName: string, sourcePath?: string): Promise<
    { path: string; destinationState: NativeDestinationState } | { error: string; code?: string } | null
  >;
  confirmDialog(message: string, title?: string): Promise<boolean>;
  pickDirectory(): Promise<string | null>;
  readFile(filePath: string, maxBytes?: number): Promise<Uint8Array | null>;
  writeFile(filePath: string, bytes: Uint8Array, expectedRevision?: string, options?: NativeWriteOptions): Promise<boolean>;
  writeFileBegin?(filePath: string, expectedRevision?: string, options?: NativeWriteOptions,
    expectedSize?: number): Promise<NativeWriteResult & { writeId?: string }>;
  writeFileIncrementalBegin?(
    sourcePath: string,
    destPath: string,
    expectedRevision?: string,
    sourceRevision?: string,
    options?: NativeWriteOptions,
    expectedDeltaSize?: number
  ): Promise<NativeWriteResult & { writeId?: string }>;
  writeFileChunk?(writeId: string, chunk: Uint8Array): Promise<boolean | NativeWriteResult>;
  writeFileCommit?(writeId: string): Promise<NativeWriteResult>;
  writeFileAbort?(writeId: string): Promise<boolean>;
  writeFileIncremental?(
    sourcePath: string,
    destPath: string,
    deltaBytes: Uint8Array,
    expectedRevision?: string,
    sourceRevision?: string,
    options?: NativeWriteOptions
  ): Promise<NativeWriteResult>;
  readDir(dirPath: string): Promise<ElectronDirEntry[]>;
  buildFileTree(rootPath: string): Promise<ElectronFileNode | null>;
  renameFile(oldPath: string, newPath: string): Promise<boolean>;
  removeFile(targetPath: string): Promise<boolean>;
  revealPath(targetPath: string): Promise<boolean>;
  getPathForFile?(file: File): string;
  isFullscreen(): Promise<boolean>;
  setFullscreen(active: boolean): Promise<boolean>;
  minimizeWindow?(): Promise<void>;
  toggleMaximizeWindow?(): Promise<boolean>;
  isMaximized?(): Promise<boolean>;
  closeWindow(): Promise<void>;
  forceCloseWindow(): Promise<void>;
  onFullscreenChanged(callback: (isFullscreen: boolean) => void): () => void;
  onMaximizedChanged?(callback: (isMaximized: boolean) => void): () => void;
  onWindowFocused?(callback: () => void): () => void;
  onOpenFilePath(callback: (filePath: string) => void): () => void;
  onCloseRequested(callback: () => Promise<boolean>): () => void;
  updaterCheckLatest?(timeoutMs?: number): Promise<{
    tagName: string;
    body?: string;
    name?: string;
    htmlUrl?: string;
    publishedAt?: string;
    assets?: Array<{ name: string; browserDownloadUrl: string; size: number; contentType?: string }>;
  }>;
  updaterDownloadAndApply?(payload: {
    releaseUrl: string;
    assetUrl?: string;
    assetName?: string;
    sha256?: string | null;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; error?: string; action?: string }>;
  onUpdaterProgress?(callback: (info: {
    state: 'downloading' | 'verifying' | 'applying' | 'restarting' | 'error';
    percent: number;
    bytesReceived: number;
    totalBytes: number;
    statusText: string;
    errorMsg?: string;
  }) => void): () => void;
  setLibraryPath?(folderPath: string | null): Promise<{ ok: boolean; error?: string }>;
  setLibraryPaths?(folderPaths: string[]): Promise<{ ok: boolean; error?: string }>;
  getLibraryPath?(): Promise<string | null>;
  getLibraryPaths?(): Promise<string[]>;
  onLibraryFsEvent?(callback: (payload: { eventType: string; filePath: string }) => void): () => void;
  autoRecoverWrite?(docId: string, jsonText: string): Promise<{ ok: boolean; error?: string }>;
  autoRecoverList?(): Promise<unknown[]>;
  autoRecoverDelete?(docId: string): Promise<boolean>;
  autoRecoverClearAll?(): Promise<boolean>;
}

declare global {
  interface Window {
    __VEDITOR_ELECTRON__?: ElectronBridge;
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isElectron(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__VEDITOR_ELECTRON__?.isElectron);
}

export function getElectronBridge(): ElectronBridge | null {
  if (typeof window === 'undefined') return null;
  return window.__VEDITOR_ELECTRON__?.isElectron ? window.__VEDITOR_ELECTRON__ : null;
}

export function isDesktop(): boolean {
  return isTauri() || isElectron();
}

export function detectUserOs(): UserOsType {
  const electronPlatform = getElectronBridge()?.platform;
  if (electronPlatform === 'linux') return 'linux';
  if (electronPlatform === 'win32') return 'windows';

  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const raw = `${nav.userAgentData?.platform || ''} ${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    if (/\bwin(?:dows|32|64)/.test(raw)) return 'windows';
    if (raw.includes('linux') || raw.includes('x11')) return 'linux';
  }
  return 'unknown';
}

let _tilingWmPromise: Promise<boolean> | null = null;

/**
 * Detects whether the desktop app is running inside a Linux tiling window
 * manager (Hyprland, Sway, i3, Niri, River, bspwm, Awesome, dwm, etc.) where
 * traditional Min/Max/Close window buttons are redundant.
 * Always resolves to `false` on Windows and in the test harness.
 */
export function detectTilingWM(): Promise<boolean> {
  if (_tilingWmPromise) return _tilingWmPromise;
  _tilingWmPromise = (async () => {
    if (detectUserOs() !== 'linux') return false;
    const electron = getElectronBridge();
    if (electron?.isTilingWM) {
      try {
        return Boolean(await electron.isTilingWM());
      } catch {
        return false;
      }
    }
    if (isTauri()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        return Boolean(await invoke<boolean>('is_tiling_wm'));
      } catch {
        return false;
      }
    }
    return false;
  })();
  return _tilingWmPromise;
}

export async function minimizeDesktopWindow(): Promise<void> {
  const electron = getElectronBridge();
  if (electron?.minimizeWindow) {
    await electron.minimizeWindow();
    return;
  }
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().minimize();
    } catch (err) {
      console.warn('Tauri minimize failed:', err);
    }
  }
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron?.toggleMaximizeWindow) {
    return Boolean(await electron.toggleMaximizeWindow());
  }
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      await win.toggleMaximize();
      return await win.isMaximized();
    } catch (err) {
      console.warn('Tauri toggleMaximize failed:', err);
    }
  }
  return false;
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron?.isMaximized) {
    try {
      return Boolean(await electron.isMaximized());
    } catch {
      return false;
    }
  }
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      return await getCurrentWindow().isMaximized();
    } catch {
      return false;
    }
  }
  return false;
}

let _desktopCloseRequestHandler: (() => Promise<void>) | null = null;

export function registerDesktopCloseRequestHandler(handler: () => Promise<void>): void {
  _desktopCloseRequestHandler = handler;
}

export async function closeDesktopWindow(): Promise<void> {
  if (_desktopCloseRequestHandler) {
    await _desktopCloseRequestHandler();
    return;
  }
  const electron = getElectronBridge();
  if (electron) {
    await electron.closeWindow();
    return;
  }
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
    } catch (err) {
      console.warn('Tauri close failed:', err);
    }
  }
}

export async function startDesktopWindowDrag(): Promise<void> {
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().startDragging();
    } catch {
      // Ignore if drag cannot start
    }
  }
}

export function onDesktopWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void {
  const electron = getElectronBridge();
  if (electron?.onMaximizedChanged) {
    return electron.onMaximizedChanged(callback);
  }
  if (isTauri()) {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        if (disposed) return;
        const win = getCurrentWindow();
        unlisten = await win.onResized(async () => {
          const max = await win.isMaximized().catch(() => false);
          callback(Boolean(max));
        });
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }
  return () => {};
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export async function openExternalUrl(rawUrl: string): Promise<boolean> {
  const trimmed = String(rawUrl || '').trim();
  if (!isAllowedExternalUrl(trimmed)) return false;

  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_external_url', { url: trimmed });
      return true;
    } catch (err) {
      console.warn('Tauri open_external_url failed:', err);
      return false;
    }
  }

  try {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
    return true;
  } catch {
    return false;
  }
}


