/**
 * Cross-platform Fullscreen controller.
 * Unifies standard browser Fullscreen API and Tauri v2 native window fullscreen
 * so fullscreen toggles and auto-hide header work identically in Web, Extension,
 * and Desktop AppImage builds.
 */

import { getElectronBridge, isDesktop } from '../core/platform';

let inWindow = false;
export function enterWindowFullscreen() {
  if (isFullscreen()) return;
  inWindow = true;
  document.body.classList.add('window-fullscreen');
  setFullscreenBodyState(true);
}
let cachedDesktopFullscreen = false;
let fullscreenSyncInitialized = false;
let togglePending = false;
let fullscreenSyncAbortController: AbortController | null = null;

function setFullscreenBodyState(active: boolean): void {
  if (!active) {
    inWindow = false;
    document.body?.classList.remove('window-fullscreen');
  }
  cachedDesktopFullscreen = active;
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('is-fullscreen', active);
    document.body.classList.remove('header-peek');
    if (active) {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && activeEl.closest?.('#app-header')) {
        activeEl.blur();
      }
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('veditor:fullscreenchange', { detail: { fullscreen: active } }));
  }
}

export function isFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const domFs = Boolean(
    document.fullscreenElement ||
    (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement
  );
  return domFs || cachedDesktopFullscreen;
}

export function initFullscreenSync(): void {
  if (fullscreenSyncInitialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  fullscreenSyncInitialized = true;
  fullscreenSyncAbortController = new AbortController();
  const { signal } = fullscreenSyncAbortController;

  window.addEventListener(
    'keydown',
    (e) => {
      if (
        e.key === 'F11' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        !e.repeat &&
        !e.defaultPrevented
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void toggleFullscreen();
        return;
      }
      if (
        e.key !== 'Escape' ||
        !isFullscreen() ||
        document.querySelector('dialog[open],.modal-overlay,.annotation-context-menu:not(.is-closing)')
      )
        return;
      if (inWindow || isDesktop()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void toggleFullscreen();
      }
    },
    { capture: true, signal }
  );

  const syncDomFs = () => {
    const domFs = Boolean(
      document.fullscreenElement ||
      (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement
    );
    if (domFs) {
      setFullscreenBodyState(true);
    } else if (!isDesktop()) {
      setFullscreenBodyState(false);
    }
  };

  document.addEventListener('fullscreenchange', syncDomFs, { signal });
  document.addEventListener('webkitfullscreenchange', syncDomFs, { signal });

  // Setup top-edge hover reveal for auto-hidden header in fullscreen / focus mode
  let hideTimer: number | null = null;
  const clearHideTimer = () => {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const isHeaderAutoHideActive = () =>
    document.body.classList.contains('is-fullscreen') || document.body.classList.contains('focus-mode');

  const revealHeader = () => {
    clearHideTimer();
    if (isHeaderAutoHideActive()) {
      document.body.classList.add('header-peek');
    }
  };

  const scheduleHideHeader = () => {
    clearHideTimer();
    hideTimer = window.setTimeout(() => {
      const header = document.getElementById('app-header');
      const docsMenuOpen = Boolean(header?.querySelector('.header-docs-menu.is-open'));
      if (docsMenuOpen) return;
      document.body.classList.remove('header-peek');
    }, 150);
  };

  const onPointerOrMouseMove = (e: MouseEvent) => {
    if (!isHeaderAutoHideActive()) return;

    if (e.clientY <= 8) {
      revealHeader();
    } else if (document.body.classList.contains('header-peek')) {
      const header = document.getElementById('app-header');
      const headerBottom = header ? Math.max(48, header.getBoundingClientRect().bottom) : 48;
      const docsMenu = header?.querySelector<HTMLElement>('.header-docs-menu.is-open');
      const menuBottom = docsMenu ? docsMenu.getBoundingClientRect().bottom : headerBottom;
      if (e.clientY > Math.max(headerBottom, menuBottom) + 8) {
        scheduleHideHeader();
      } else {
        clearHideTimer();
      }
    }
  };

  window.addEventListener('mousemove', onPointerOrMouseMove, { passive: true, signal });
  window.addEventListener('pointermove', onPointerOrMouseMove, { passive: true, signal });

  const electron = getElectronBridge();
  if (electron) {
    void electron
      .isFullscreen()
      .then((initial) => {
        if (initial) setFullscreenBodyState(true);
      })
      .catch(() => {});
    const unsubElectron = electron.onFullscreenChanged((fs) => {
      const domFs = Boolean(document.fullscreenElement);
      setFullscreenBodyState(fs || domFs || inWindow);
    });
    if (typeof unsubElectron === 'function') {
      signal.addEventListener('abort', unsubElectron, { once: true });
    }
  } else if (isDesktop()) {
    import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        const initial = await win.isFullscreen().catch(() => false);
        if (initial) setFullscreenBodyState(true);
        await win.onResized(async () => {
          const fs = await win.isFullscreen().catch(() => false);
          const domFs = Boolean(document.fullscreenElement);
          setFullscreenBodyState(fs || domFs || inWindow);
        });
      })
      .catch(() => {});
  }
}

export async function toggleFullscreen(): Promise<void> {
  if (inWindow) {
    setFullscreenBodyState(false);
    return;
  }
  if (togglePending) return;
  togglePending = true;
  try {
    if (typeof document === 'undefined') return;

    const electron = getElectronBridge();
    if (electron) {
      try {
        const current = await electron.isFullscreen();
        await electron.setFullscreen(!current);
        setFullscreenBodyState(!current);
        return;
      } catch {
        // Fall back to DOM fullscreen API below if Electron window API fails
      }
    } else if (isDesktop()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const current = await win.isFullscreen();
        await win.setFullscreen(!current);
        setFullscreenBodyState(!current);
        return;
      } catch {
        // Fall back to DOM fullscreen API below if Tauri window API fails
      }
    }

    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void> | void;
      webkitFullscreenElement?: Element | null;
      webkitFullscreenEnabled?: boolean;
    };
    const root = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };

    const withTimeout = (maybePromise: Promise<void> | void, ms = 600): Promise<void> =>
      Promise.race([
        Promise.resolve(maybePromise),
        new Promise<void>((resolve) => setTimeout(resolve, ms)),
      ]);

    try {
      if (isFullscreen()) {
        if (document.exitFullscreen) {
          await withTimeout(document.exitFullscreen());
        } else if (doc.webkitExitFullscreen) {
          await withTimeout(doc.webkitExitFullscreen());
        }
        setFullscreenBodyState(false);
      } else {
        const domAllowed = doc.fullscreenEnabled !== false && doc.webkitFullscreenEnabled !== false;
        if (domAllowed && root.requestFullscreen) {
          await withTimeout(root.requestFullscreen());
        } else if (domAllowed && root.webkitRequestFullscreen) {
          await withTimeout(root.webkitRequestFullscreen());
        }
        if (document.fullscreenElement || doc.webkitFullscreenElement) {
          setFullscreenBodyState(true);
        } else {
          // Headless webviews / sandboxed frames may silently ignore or block native DOM fullscreen;
          // fall back to in-window fullscreen so F11 still works reliably.
          enterWindowFullscreen();
        }
      }
    } catch (err) {
      console.warn('Fullscreen toggle failed, falling back to in-window fullscreen:', err);
      if (!isFullscreen()) {
        enterWindowFullscreen();
      } else {
        setFullscreenBodyState(false);
      }
    }
  } finally {
    togglePending = false;
  }
}

export function __resetFullscreenForTests(): void {
  fullscreenSyncAbortController?.abort();
  fullscreenSyncAbortController = null;
  inWindow = false;
  cachedDesktopFullscreen = false;
  fullscreenSyncInitialized = false;
  togglePending = false;
}
