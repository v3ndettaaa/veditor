/**
 * Custom Frameless Desktop Window Controls & Studio Tabbar
 *
 * Replaces the native OS titlebar on desktop builds (Electron & Tauri) with a
 * cohesive 3-zone studio appbar combining:
 *  - Brand / Library Home anchor
 *  - Floating-rail horizontal document tab strip with overflow fade masks,
 *    notebook cover tints, unsaved indicators, middle-click close, right-click
 *    context menu, and "+" new tab button
 *  - Full-width drag surface (double-click to maximize/restore)
 *  - Unified right window control cluster: Fullscreen toggle, Minimize,
 *    Maximize/Restore, and Close
 */

import { store } from '../../core/store';
import {
  isDesktop,
  isTauri,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
  closeDesktopWindow,
  isDesktopWindowMaximized,
  onDesktopWindowMaximizedChanged,
  startDesktopWindowDrag
} from '../../core/platform';
import { APP_LOGO_DATA_URL } from '../../utils/app-logo';
import { getIconSvg } from '../../utils/icons';
import { escapeHtml } from '../../utils/html';
import { saveActiveDocument, saveActiveDocumentAs, isDocumentDirty, forgetFileHandle } from '../../io/save';
import { nativeConfirm } from '../../io/native-fs';
import { notebookController } from '../../core/notebook';
import { openContextMenu, type MenuEntry } from './context-menu';
import { initFullscreenSync, isFullscreen, toggleFullscreen } from '../fullscreen';
import { t } from '../i18n';

export class WindowTitlebarComponent {
  private _container: HTMLElement;
  private _onAddTabRequested: () => void;
  private _isMaximized = false;
  private _lastRenderKey = '';
  private _unsubMaximized: (() => void) | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _active = false;

  constructor(container: HTMLElement, onAddTabRequested: () => void) {
    this._container = container;
    this._onAddTabRequested = onAddTabRequested;
    this._active = isDesktop();

    if (!this._active) {
      this._container.style.display = 'none';
      document.body.classList.remove('has-custom-titlebar');
      return;
    }

    initFullscreenSync();
    document.body.classList.add('has-custom-titlebar');
    this._container.style.display = '';

    void isDesktopWindowMaximized().then((max) => {
      this.setMaximizedState(max);
    });
    this._unsubMaximized = onDesktopWindowMaximizedChanged((max) => {
      this.setMaximizedState(max);
    });

    store.subscribe(() => this.render());
    document.addEventListener('fullscreenchange', () => this.render());
    window.addEventListener('veditor:fullscreenchange', () => this.render());
    window.addEventListener('resize', () => this.updateTabOverflowIndicators());

    // Keep auto-hidden fullscreen/focus header revealed while hovering the custom appbar
    this._container.addEventListener('mouseenter', () => {
      if (this.isAutoHideActive()) {
        document.body.classList.add('header-peek');
      }
    });

    // Enable dragging from any non-interactive empty space in the custom titlebar (Tauri v2)
    this._container.addEventListener('mousedown', (e: MouseEvent) => {
      if (!isTauri() || e.button !== 0 || e.detail !== 1) return;
      const target = e.target as HTMLElement | null;
      if (this.isInteractiveTarget(target)) return;
      void startDesktopWindowDrag();
    });

    this._container.addEventListener('dblclick', (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (this.isInteractiveTarget(target)) return;
      void toggleMaximizeDesktopWindow().then((max) => this.setMaximizedState(max));
    });

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this.updateTabOverflowIndicators());
      this._resizeObserver.observe(this._container);
    }

    this.render();
  }

  public destroy(): void {
    this._unsubMaximized?.();
    this._unsubMaximized = null;
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
  }

  private isInteractiveTarget(target: HTMLElement | null): boolean {
    if (!target) return false;
    return Boolean(target.closest('button, a, input, [role="tab"], .wtb-tab, .wtb-window-controls'));
  }

  private isAutoHideActive(): boolean {
    return (
      (document.body.classList.contains('is-fullscreen') &&
        document.body.classList.contains('fullscreen-autohide')) ||
      document.body.classList.contains('focus-mode')
    );
  }

  private setMaximizedState(maximized: boolean): void {
    if (this._isMaximized === maximized) return;
    this._isMaximized = maximized;
    document.body.classList.toggle('is-window-maximized', maximized);
    this.render();
  }

  private safeHexColor(val?: string): string | null {
    if (!val) return null;
    return /^#[0-9a-fA-F]{3,8}$/.test(val.trim()) ? val.trim() : null;
  }

  private renderWinMinimizeIcon(): string {
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true"><line x1="2" y1="6.5" x2="10" y2="6.5"/></svg>`;
  }

  private renderWinMaximizeIcon(maximized: boolean): string {
    if (maximized) {
      return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.8" width="6.2" height="6.2" rx="1.1"/><path d="M4.2 3.8V2.8a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-1"/></svg>`;
    }
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.4"/></svg>`;
  }

  private renderWinCloseIcon(): string {
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><line x1="2.5" y1="2.5" x2="9.5" y2="9.5"/><line x1="9.5" y1="2.5" x2="2.5" y2="9.5"/></svg>`;
  }

  private updateTabOverflowIndicators(): void {
    const shell = this._container.querySelector<HTMLElement>('#wtb-tabbar-shell');
    const tabbar = this._container.querySelector<HTMLElement>('#wtb-tabbar');
    if (!shell || !tabbar) return;
    const maxScroll = Math.max(0, tabbar.scrollWidth - tabbar.clientWidth);
    const hasLeft = tabbar.scrollLeft > 4;
    const hasRight = maxScroll - tabbar.scrollLeft > 4;
    shell.classList.toggle('has-overflow-left', hasLeft);
    shell.classList.toggle('has-overflow-right', hasRight);
  }

  public render(): void {
    if (!this._active) return;

    const activeDoc = store.activeDocument;
    const tabs = store.documentTabs;
    const lang = store.appSettings.language;
    const fa = lang === 'fa';
    const theme = store.appSettings.theme;
    const fullscreen = isFullscreen();

    const renderKey = [
      activeDoc?.id ?? 'library',
      tabs.map(tab => {
        const d = store.openDocuments.get(tab.id);
        return `${tab.id}:${tab.name}:${d?.readOnly ? 1 : 0}:${d?.notebook?.cover?.bgColor ?? ''}:${isDocumentDirty(tab.id) ? 1 : 0}`;
      }).join(','),
      lang,
      theme,
      this._isMaximized ? 1 : 0,
      fullscreen ? 1 : 0
    ].join('|');

    if (renderKey === this._lastRenderKey && this._container.innerHTML !== '') return;
    this._lastRenderKey = renderKey;

    const isLibraryActive = !activeDoc;
    const libraryLabel = fa ? 'کتابخانه' : 'Library';
    const fullscreenLabel = fullscreen
      ? (fa ? 'خروج از تمام‌صفحه (F11)' : 'Exit Fullscreen (F11)')
      : (fa ? 'تمام‌صفحه (F11)' : 'Toggle Fullscreen (F11)');
    const minLabel = fa ? 'کوچک‌کردن' : 'Minimize';
    const maxLabel = this._isMaximized
      ? (fa ? 'بازگردانی اندازه' : 'Restore')
      : (fa ? 'بزرگ‌کردن' : 'Maximize');
    const closeLabel = fa ? 'بستن پنجره' : 'Close';

    const tabsHtml = tabs.map(tab => {
      const isActive = activeDoc?.id === tab.id;
      const docSession = store.openDocuments.get(tab.id);
      const isReadOnly = Boolean(docSession?.readOnly);
      const dirty = !isReadOnly && isDocumentDirty(tab.id);
      const isNotebook = notebookController.isNotebook(docSession ?? null);
      const cover = docSession?.notebook?.cover;
      const coverBg = this.safeHexColor(cover?.bgColor);
      const coverInk = this.safeHexColor(cover?.inkColor) || '#ffffff';
      const cleanName = tab.name.replace(/\.pdf$/i, '');

      return `
        <div class="wtb-tab ${isActive ? 'is-active' : ''}"
             data-wtb-tab-id="${escapeHtml(tab.id)}"
             role="tab"
             tabindex="0"
             aria-selected="${isActive ? 'true' : 'false'}"
             title="${escapeHtml(tab.name)}">
          <span class="wtb-tab-icon ${isNotebook ? 'is-notebook' : ''}"${isNotebook && coverBg ? ` style="--nb-bg:${coverBg};--nb-ink:${coverInk};"` : ''} aria-hidden="true">
            ${getIconSvg(isNotebook ? 'book' : 'fileText', 12, 1.9)}
          </span>
          <span class="wtb-tab-title" dir="auto">${escapeHtml(cleanName)}</span>
          ${isReadOnly ? `<span class="wtb-tab-ro" title="${fa ? 'فقط‌خواندنی' : 'Read-Only'}">${fa ? 'فقط‌خواندنی' : 'RO'}</span>` : ''}
          ${dirty ? `<span class="wtb-tab-dirty" title="${escapeHtml(t('header.unsavedChanges'))}" aria-label="${escapeHtml(t('header.unsavedChanges'))}"></span>` : ''}
          <button type="button"
                  class="wtb-tab-close"
                  data-wtb-close-tab="${escapeHtml(tab.id)}"
                  title="${escapeHtml(t('header.closeTab'))}"
                  aria-label="${escapeHtml(t('header.closeTab'))} ${escapeHtml(cleanName)}">
            ${getIconSvg('close', 11, 2.2)}
          </button>
        </div>
      `;
    }).join('');

    this._container.innerHTML = `
      <div class="wtb-brand-zone">
        <button type="button"
                id="wtb-home-btn"
                class="wtb-home-btn ${isLibraryActive ? 'is-active' : ''} ${tabs.length === 0 ? 'has-label' : ''}"
                title="${escapeHtml(libraryLabel)} — ${escapeHtml(t('appName'))}"
                aria-label="${escapeHtml(libraryLabel)}"
                aria-pressed="${isLibraryActive ? 'true' : 'false'}">
          <img src="${APP_LOGO_DATA_URL}" alt="" class="wtb-brand-icon" decoding="sync" draggable="false" />
          ${tabs.length === 0 || isLibraryActive ? `<span class="wtb-home-label">${escapeHtml(libraryLabel)}</span>` : ''}
        </button>
      </div>

      ${tabs.length > 0 ? `<div class="wtb-divider" aria-hidden="true"></div>` : ''}

      <div class="wtb-tabs-zone">
        ${tabs.length > 0 ? `
          <div class="wtb-tabbar-shell" id="wtb-tabbar-shell">
            <div class="wtb-tabbar" id="wtb-tabbar" role="tablist" aria-label="${escapeHtml(t('header.openDocuments'))}">
              ${tabsHtml}
            </div>
          </div>
        ` : ''}

        <button type="button"
                id="wtb-add-tab-btn"
                class="wtb-add-tab-btn"
                title="${escapeHtml(t('header.openInNewTab'))}"
                aria-label="${escapeHtml(t('header.openInNewTab'))}">
          ${getIconSvg('plus', 14, 2.1)}
        </button>
      </div>

      <div class="wtb-drag-spacer" id="wtb-drag-spacer" data-tauri-drag-region></div>

      <div class="wtb-window-controls" role="group" aria-label="${fa ? 'کنترل‌های پنجره' : 'Window controls'}">
        <button type="button"
                id="wtb-fullscreen-btn"
                class="wtb-win-btn is-fullscreen ${fullscreen ? 'is-active' : ''}"
                title="${escapeHtml(fullscreenLabel)}"
                aria-label="${escapeHtml(fullscreenLabel)}"
                aria-pressed="${fullscreen ? 'true' : 'false'}">
          ${getIconSvg(fullscreen ? 'compress' : 'expand', 13, 1.9)}
        </button>
        <span class="wtb-controls-divider" aria-hidden="true"></span>
        <button type="button" id="wtb-min-btn" class="wtb-win-btn is-minimize" title="${escapeHtml(minLabel)}" aria-label="${escapeHtml(minLabel)}">
          ${this.renderWinMinimizeIcon()}
        </button>
        <button type="button" id="wtb-max-btn" class="wtb-win-btn is-maximize" title="${escapeHtml(maxLabel)}" aria-label="${escapeHtml(maxLabel)}">
          ${this.renderWinMaximizeIcon(this._isMaximized)}
        </button>
        <button type="button" id="wtb-close-btn" class="wtb-win-btn is-close" title="${escapeHtml(closeLabel)}" aria-label="${escapeHtml(closeLabel)}">
          ${this.renderWinCloseIcon()}
        </button>
      </div>
    `;

    this.bindEvents();
    requestAnimationFrame(() => this.updateTabOverflowIndicators());
  }

  private bindEvents(): void {
    // Brand / Library home button
    this._container.querySelector('#wtb-home-btn')?.addEventListener('click', () => {
      store.setActiveDocument(null);
    });

    // Add tab / open library button
    this._container.querySelector('#wtb-add-tab-btn')?.addEventListener('click', () => {
      this._onAddTabRequested();
    });

    // Horizontal wheel scrolling & overflow mask tracking over tab strip
    const tabbar = this._container.querySelector<HTMLElement>('#wtb-tabbar');
    tabbar?.addEventListener('wheel', (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        tabbar.scrollLeft += e.deltaY;
        e.preventDefault();
        this.updateTabOverflowIndicators();
      }
    }, { passive: false });
    tabbar?.addEventListener('scroll', () => {
      this.updateTabOverflowIndicators();
    }, { passive: true });

    // Tab switching, keyboard activation, middle-click close, and context menu
    this._container.querySelectorAll<HTMLElement>('[data-wtb-tab-id]').forEach(tabEl => {
      const tabId = tabEl.getAttribute('data-wtb-tab-id');
      if (!tabId) return;

      tabEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-wtb-close-tab]')) return;
        store.switchDocumentTab(tabId);
      });

      tabEl.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          store.switchDocumentTab(tabId);
        }
      });

      tabEl.addEventListener('auxclick', (e: MouseEvent) => {
        if (e.button === 1) {
          e.preventDefault();
          void this.closeTabWithConfirm(tabId);
        }
      });

      tabEl.addEventListener('contextmenu', (e: MouseEvent) => {
        e.preventDefault();
        this.openTabContextMenu(e, tabId);
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-wtb-close-tab]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tabId = btn.getAttribute('data-wtb-close-tab');
        if (tabId) void this.closeTabWithConfirm(tabId);
      });
    });

    // Keep active tab scrolled smoothly into view
    this._container.querySelector<HTMLElement>('.wtb-tab.is-active')?.scrollIntoView({
      inline: 'nearest',
      block: 'nearest'
    });

    // Fullscreen toggle
    this._container.querySelector('#wtb-fullscreen-btn')?.addEventListener('click', async (e) => {
      (e.currentTarget as HTMLButtonElement).blur();
      await toggleFullscreen();
      this.render();
    });

    // Window controls
    this._container.querySelector('#wtb-min-btn')?.addEventListener('click', () => {
      void minimizeDesktopWindow();
    });

    this._container.querySelector('#wtb-max-btn')?.addEventListener('click', () => {
      void toggleMaximizeDesktopWindow().then((max) => this.setMaximizedState(max));
    });

    this._container.querySelector('#wtb-close-btn')?.addEventListener('click', () => {
      void closeDesktopWindow();
    });
  }

  private openTabContextMenu(e: MouseEvent, tabId: string): void {
    const tabs = store.documentTabs;
    const isActive = store.activeDocument?.id === tabId;
    const docSession = store.openDocuments.get(tabId);
    const isReadOnly = Boolean(docSession?.readOnly);

    const entries: MenuEntry[] = [
      {
        kind: 'action',
        id: 'switch',
        label: t('header.switchToTab'),
        icon: 'fileText',
        disabled: isActive,
        run: () => store.switchDocumentTab(tabId)
      },
      { kind: 'separator' },
      {
        kind: 'action',
        id: 'save',
        label: t('actions.save'),
        icon: 'save',
        disabled: !isActive || isReadOnly,
        run: () => { void saveActiveDocument(); }
      },
      {
        kind: 'action',
        id: 'save-as',
        label: `${t('actions.saveAs')}\u2026`,
        icon: 'saveAll',
        disabled: !isActive || isReadOnly,
        run: () => { void saveActiveDocumentAs(); }
      },
      { kind: 'separator' },
      {
        kind: 'action',
        id: 'close',
        label: t('actions.close'),
        icon: 'close',
        run: () => { void this.closeTabWithConfirm(tabId); }
      },
      {
        kind: 'action',
        id: 'close-others',
        label: t('header.closeOthers'),
        icon: 'close',
        disabled: tabs.length <= 1,
        run: () => { void this.closeTabsWithConfirm(tabs.filter(tb => tb.id !== tabId).map(tb => tb.id)); }
      },
      {
        kind: 'action',
        id: 'close-all',
        label: t('header.closeAll'),
        icon: 'close',
        danger: true,
        run: () => { void this.closeTabsWithConfirm(tabs.map(tb => tb.id)); }
      }
    ];
    openContextMenu(e.clientX, e.clientY, entries);
  }

  private async closeTabWithConfirm(tabId: string): Promise<void> {
    const fa = store.appSettings.language === 'fa';
    const doc = store.openDocuments.get(tabId);
    if (!doc?.readOnly && isDocumentDirty(tabId)) {
      const ok = await nativeConfirm(
        fa
          ? 'این سند دارای تغییرات ذخیره‌نشده است. بدون ذخیره‌سازی بسته شود؟'
          : 'This document has unsaved changes. Close without saving?'
      );
      if (!ok) return;
    }
    forgetFileHandle(tabId);
    store.closeDocumentTab(tabId);
  }

  private async closeTabsWithConfirm(tabIds: string[]): Promise<void> {
    const fa = store.appSettings.language === 'fa';
    const dirtyCount = tabIds.filter(id => !store.openDocuments.get(id)?.readOnly && isDocumentDirty(id)).length;
    if (dirtyCount > 0) {
      const ok = await nativeConfirm(
        fa
          ? `${dirtyCount} سند دارای تغییرات ذخیره‌نشده هستند. بدون ذخیره‌سازی بسته شوند؟`
          : `${dirtyCount} document${dirtyCount > 1 ? 's' : ''} have unsaved changes. Close without saving?`
      );
      if (!ok) return;
    }
    for (const tabId of tabIds) {
      forgetFileHandle(tabId);
      store.closeDocumentTab(tabId);
    }
  }
}
