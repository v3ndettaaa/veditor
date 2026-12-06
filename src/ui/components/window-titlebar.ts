/**
 * Custom Frameless Desktop Window Controls & Integrated Tabbar
 *
 * Replaces the native OS titlebar on desktop builds (Electron & Tauri) with a
 * cohesive themed top chrome combining:
 *  - Brand / Library Home button
 *  - Horizontal multi-document Tabbar (with notebook cover tints, read-only badge,
 *    unsaved dot, middle-click close, right-click tab menu, and "+" new tab button)
 *  - Native window drag region (double-click to maximize/restore)
 *  - Themed Minimize, Maximize/Restore, and Close window controls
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
import { t } from '../i18n';

export class WindowTitlebarComponent {
  private _container: HTMLElement;
  private _onAddTabRequested: () => void;
  private _isMaximized = false;
  private _lastRenderKey = '';
  private _unsubMaximized: (() => void) | null = null;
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

    this.render();
  }

  public destroy(): void {
    this._unsubMaximized?.();
    this._unsubMaximized = null;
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
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><line x1="2" y1="6.5" x2="10" y2="6.5"/></svg>`;
  }

  private renderWinMaximizeIcon(maximized: boolean): string {
    if (maximized) {
      return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.8" width="6.2" height="6.2" rx="1"/><path d="M4.2 3.8V2.8a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-1"/></svg>`;
    }
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2"/></svg>`;
  }

  private renderWinCloseIcon(): string {
    return `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true"><line x1="2.5" y1="2.5" x2="9.5" y2="9.5"/><line x1="9.5" y1="2.5" x2="2.5" y2="9.5"/></svg>`;
  }

  public render(): void {
    if (!this._active) return;

    const activeDoc = store.activeDocument;
    const tabs = store.documentTabs;
    const lang = store.appSettings.language;
    const fa = lang === 'fa';
    const theme = store.appSettings.theme;

    const renderKey = [
      activeDoc?.id ?? 'library',
      tabs.map(tab => {
        const d = store.openDocuments.get(tab.id);
        return `${tab.id}:${tab.name}:${d?.readOnly ? 1 : 0}:${d?.notebook?.cover?.bgColor ?? ''}:${isDocumentDirty(tab.id) ? 1 : 0}`;
      }).join(','),
      lang,
      theme,
      this._isMaximized ? 1 : 0
    ].join('|');

    if (renderKey === this._lastRenderKey && this._container.innerHTML !== '') return;
    this._lastRenderKey = renderKey;

    const isLibraryActive = !activeDoc;
    const libraryLabel = fa ? 'کتابخانه' : 'Library';
    const minLabel = fa ? 'کوچک‌کردن' : 'Minimize';
    const maxLabel = this._isMaximized
      ? (fa ? 'بازگردانی اندازه' : 'Restore')
      : (fa ? 'بزرگ‌کردن' : 'Maximize');
    const closeLabel = fa ? 'بستن پنجره' : 'Close';

    const tabsHtml = tabs.length > 0
      ? tabs.map(tab => {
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
              <span class="wtb-tab-title">${escapeHtml(cleanName)}</span>
              ${isReadOnly ? `<span class="wtb-tab-ro" title="${fa ? 'فقط‌خواندنی' : 'Read-Only'}">${fa ? 'فقط‌خواندنی' : 'RO'}</span>` : ''}
              ${dirty ? `<span class="wtb-tab-dirty" title="${escapeHtml(t('header.unsavedChanges'))}" aria-label="${escapeHtml(t('header.unsavedChanges'))}"></span>` : ''}
              <button type="button"
                      class="wtb-tab-close"
                      data-wtb-close-tab="${escapeHtml(tab.id)}"
                      title="${escapeHtml(t('header.closeTab'))}"
                      aria-label="${escapeHtml(t('header.closeTab'))} ${escapeHtml(cleanName)}">
                ${getIconSvg('close', 11, 2.1)}
              </button>
            </div>
          `;
        }).join('')
      : `
        <div class="wtb-tab is-active is-library-tab" role="tab" aria-selected="true" title="${escapeHtml(libraryLabel)}">
          <span class="wtb-tab-icon" aria-hidden="true">
            ${getIconSvg('home', 12, 1.9)}
          </span>
          <span class="wtb-tab-title">${escapeHtml(libraryLabel)}</span>
        </div>
      `;

    this._container.innerHTML = `
      <div class="wtb-left">
        <button type="button"
                id="wtb-home-btn"
                class="wtb-home-btn ${isLibraryActive ? 'is-active' : ''}"
                title="${escapeHtml(libraryLabel)} (${escapeHtml(t('appName'))})"
                aria-label="${escapeHtml(libraryLabel)}">
          <img src="${APP_LOGO_DATA_URL}" alt="" class="wtb-brand-icon" decoding="sync" draggable="false" />
        </button>

        <div class="wtb-tabbar" id="wtb-tabbar" role="tablist" aria-label="${escapeHtml(t('header.openDocuments'))}">
          ${tabsHtml}
        </div>

        <button type="button"
                id="wtb-add-tab-btn"
                class="wtb-add-tab-btn"
                title="${escapeHtml(t('header.openInNewTab'))}"
                aria-label="${escapeHtml(t('header.openInNewTab'))}">
          ${getIconSvg('plus', 13, 2.1)}
        </button>
      </div>

      <div class="wtb-drag-spacer" id="wtb-drag-spacer" data-tauri-drag-region></div>

      <div class="wtb-window-controls" role="group" aria-label="${fa ? 'کنترل‌های پنجره' : 'Window controls'}">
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

    // Horizontal wheel scrolling over tab strip
    const tabbar = this._container.querySelector<HTMLElement>('#wtb-tabbar');
    tabbar?.addEventListener('wheel', (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        tabbar.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });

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

    // Drag spacer: double-click maximizes/restores; Tauri needs explicit startDragging on mousedown
    const dragSpacer = this._container.querySelector<HTMLElement>('#wtb-drag-spacer');
    dragSpacer?.addEventListener('dblclick', () => {
      void toggleMaximizeDesktopWindow().then((max) => this.setMaximizedState(max));
    });
    if (isTauri()) {
      dragSpacer?.addEventListener('mousedown', (e: MouseEvent) => {
        if (e.button === 0 && e.detail === 1) {
          void startDesktopWindowDrag();
        }
      });
    }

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
