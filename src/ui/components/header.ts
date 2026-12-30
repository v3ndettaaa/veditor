/**
 * Top Application Header Component
 * Multi-document dropdown menu, quick actions, export buttons, and system settings.
 */

import { fullscreenMenu } from './fullscreen-menu';
import { store } from '../../core/store';
import { getIconSvg } from '../../utils/icons';
import { APP_LOGO_DATA_URL } from '../../utils/app-logo';
import { escapeHtml } from '../../utils/html';
import {
  saveActiveDocument,
  saveActiveDocumentAs,
  revealDocument,
  isDocumentDirty,
  forgetFileHandle,
  discardDocumentChanges
} from '../../io/save';
import { openPrintDialog } from './print-dialog';
import { isFullscreen, initFullscreenSync } from '../fullscreen';
import { showToast } from './toast';
import { t, tr } from '../i18n';
import { consumeDocumentPageContact } from '../popover-dismiss';
import { resolveEffectiveTheme } from '../theme';
import { notebookController } from '../../core/notebook';
import { NotebookDialogComponent } from './notebook-dialog';
import { nativeConfirm } from '../../io/native-fs';
import { openContextMenu, type MenuEntry } from './context-menu';
import {
  isDesktop,
  isTauri,
  detectTilingWM,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
  closeDesktopWindow,
  isDesktopWindowMaximized,
  onDesktopWindowMaximizedChanged,
  startDesktopWindowDrag
} from '../../core/platform';

export class HeaderComponent {
  private _container: HTMLElement;
  private _onOpenFileRequested: () => void;
  private _onAddTabRequested: () => void;
  /** Zoom never changes header output — skip full rebuilds on zoom-only notifies. */
  private _lastRenderKey: string = '';
  private _isFullscreen = false;
  private _dropdownOpen = false;
  private _isDesktop = false;
  private _isTilingWM = false;
  private _isMaximized = false;
  private _unsubMaximized: (() => void) | null = null;
  private _resizeTimer: number | null = null;
  private _onWindowResizeBound: (() => void) | null = null;
  private _cleanupFns: Array<() => void> = [];
  private _destroyed = false;
  private _knownTabIds = new Set<string>();

  constructor(
    container: HTMLElement,
    onOpenFileRequested: () => void,
    onAddTabRequested?: () => void
  ) {
    this._container = container;
    this._onOpenFileRequested = onOpenFileRequested;
    // The "+" button opens the full landing (recents, folders, new file)
    // instead of jumping straight to the file picker.
    this._onAddTabRequested = onAddTabRequested ?? onOpenFileRequested;
    initFullscreenSync();
    const onRender = () => this.render();
    this._cleanupFns.push(store.subscribe(onRender));
    document.addEventListener('fullscreenchange', onRender);
    this._cleanupFns.push(() => document.removeEventListener('fullscreenchange', onRender));
    window.addEventListener('veditor:fullscreenchange', onRender);
    this._cleanupFns.push(() => window.removeEventListener('veditor:fullscreenchange', onRender));

    // Keep header revealed while hovering directly over the header or hover zone,
    // and hide it again when the pointer leaves the header in fullscreen / focus mode.
    const isAutoHideActive = () =>
      (document.body.classList.contains('is-fullscreen') &&
        document.body.classList.contains('fullscreen-autohide')) ||
      document.body.classList.contains('focus-mode');

    const onContainerMouseEnter = () => {
      if (isAutoHideActive()) {
        document.body.classList.add('header-peek');
      }
    };
    const onContainerMouseLeave = (e: MouseEvent) => {
      if (this._dropdownOpen) return;
      if (e.clientY <= 6) return;
      if (isAutoHideActive()) {
        document.body.classList.remove('header-peek');
      }
    };
    this._container.addEventListener('mouseenter', onContainerMouseEnter);
    this._container.addEventListener('mouseleave', onContainerMouseLeave);
    this._cleanupFns.push(() => {
      this._container.removeEventListener('mouseenter', onContainerMouseEnter);
      this._container.removeEventListener('mouseleave', onContainerMouseLeave);
    });
    const hoverZone = document.getElementById('header-hover-zone');
    if (hoverZone) {
      const onHoverZoneEnter = () => {
        if (isAutoHideActive()) {
          document.body.classList.add('header-peek');
        }
      };
      hoverZone.addEventListener('mouseenter', onHoverZoneEnter);
      this._cleanupFns.push(() => hoverZone.removeEventListener('mouseenter', onHoverZoneEnter));
    }

    // Consume the first contact on the PDF viewport so closing the documents menu never draws underneath.
    const onWindowPointerDownCapture = (e: PointerEvent) => {
      if (!this._dropdownOpen) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('.header-docs-dropdown-wrap')) return;
      if (!consumeDocumentPageContact(e)) return;
      this.setDropdownOpen(false);
    };
    window.addEventListener('pointerdown', onWindowPointerDownCapture, true);
    this._cleanupFns.push(() => window.removeEventListener('pointerdown', onWindowPointerDownCapture, true));

    // Close the open documents dropdown when clicking outside or pressing Escape
    const onDocumentPointerDown = (e: PointerEvent) => {
      if (!this._dropdownOpen) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('.header-docs-dropdown-wrap')) return;
      this.setDropdownOpen(false);
    };
    const onDocumentKeyDown = (e: KeyboardEvent) => {
      if (!this._dropdownOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.setDropdownOpen(false);
        this._container.querySelector<HTMLElement>('#header-docs-dropdown-btn')?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.moveFocusedItem(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.moveFocusedItem(-1);
      } else if (e.key === 'Enter' && this._focusedTabIndex >= 0) {
        const items = Array.from(
          this._container.querySelectorAll<HTMLElement>('.header-docs-item:not(.is-hidden)')
        );
        const focused = items[this._focusedTabIndex];
        const tabId = focused?.getAttribute('data-tab-id');
        if (tabId) {
          e.preventDefault();
          this.setDropdownOpen(false);
          store.switchDocumentTab(tabId);
        }
      }
    };
    document.addEventListener('pointerdown', onDocumentPointerDown);
    document.addEventListener('keydown', onDocumentKeyDown);
    this._cleanupFns.push(() => {
      document.removeEventListener('pointerdown', onDocumentPointerDown);
      document.removeEventListener('keydown', onDocumentKeyDown);
    });

    this._isDesktop = isDesktop();
    document.body.classList.toggle('has-custom-titlebar', this._isDesktop);

    if (this._isDesktop) {
      void detectTilingWM().then((tiling) => {
        if (this._destroyed) return;
        if (this._isTilingWM !== tiling) {
          this._isTilingWM = tiling;
          this.render();
        }
      });
      void isDesktopWindowMaximized().then((max) => {
        if (this._destroyed) return;
        this.setMaximizedState(max);
      });
      this._unsubMaximized = onDesktopWindowMaximizedChanged((max) => {
        if (this._destroyed) return;
        this.setMaximizedState(max);
      });

      const isInteractiveHeaderTarget = (target: HTMLElement | null): boolean =>
        Boolean(
          target?.closest(
            'button, a, input, [role="button"], [role="option"], .header-logo, .header-docs-dropdown-wrap, .header-win-controls, .doc-tab, .header-docs-item, .document-tabs-bar'
          )
        );

      // Drag frameless window from any empty space in the header (Tauri v2)
      const onHeaderMouseDown = (e: MouseEvent) => {
        if (!isTauri() || e.button !== 0 || e.detail !== 1) return;
        if (isInteractiveHeaderTarget(e.target as HTMLElement | null)) return;
        void startDesktopWindowDrag();
      };
      // Double-click empty header space to maximize / restore
      const onHeaderDblClick = (e: MouseEvent) => {
        if (isInteractiveHeaderTarget(e.target as HTMLElement | null)) return;
        void toggleMaximizeDesktopWindow().then((max) => {
          if (!this._destroyed) this.setMaximizedState(max);
        });
      };
      this._container.addEventListener('mousedown', onHeaderMouseDown);
      this._container.addEventListener('dblclick', onHeaderDblClick);
      this._cleanupFns.push(() => {
        this._container.removeEventListener('mousedown', onHeaderMouseDown);
        this._container.removeEventListener('dblclick', onHeaderDblClick);
      });
    }

    this._onWindowResizeBound = () => {
      if (this._destroyed) return;
      if (this._resizeTimer !== null) window.clearTimeout(this._resizeTimer);
      this._resizeTimer = window.setTimeout(() => {
        this._resizeTimer = null;
        if (!this._destroyed) this.render();
      }, 90);
    };
    window.addEventListener('resize', this._onWindowResizeBound);

    this.render();
  }

  public destroy(): void {
    this._destroyed = true;
    this._unsubMaximized?.();
    this._unsubMaximized = null;
    if (this._onWindowResizeBound) {
      window.removeEventListener('resize', this._onWindowResizeBound);
      this._onWindowResizeBound = null;
    }
    if (this._resizeTimer !== null) {
      window.clearTimeout(this._resizeTimer);
      this._resizeTimer = null;
    }
    for (const cleanup of this._cleanupFns.splice(0)) {
      cleanup();
    }
    this._knownTabIds.clear();
  }

  private setMaximizedState(maximized: boolean): void {
    if (this._isMaximized === maximized) return;
    this._isMaximized = maximized;
    document.body.classList.toggle('is-window-maximized', maximized);
    this.render();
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

  private _focusedTabIndex = -1;

  private setDropdownOpen(open: boolean): void {
    this._dropdownOpen = open;
    const menu = this._container.querySelector<HTMLElement>('#header-docs-menu');
    const trigger = this._container.querySelector<HTMLElement>('#header-docs-dropdown-btn');
    const shell = this._container.querySelector<HTMLElement>('.header-docs-shell');
    if (menu) {
      menu.classList.toggle('is-open', open);
      menu.setAttribute('aria-hidden', open ? 'false' : 'true');
    }
    if (shell) {
      shell.classList.toggle('is-open', open);
    }
    if (trigger) {
      trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      trigger.classList.toggle('is-open', open);
    }
    if (open) {
      this._focusedTabIndex = -1;
      const filterInput = this._container.querySelector<HTMLInputElement>('#header-docs-filter');
      if (filterInput) {
        filterInput.value = '';
        this.applyDocsFilter('');
        requestAnimationFrame(() => filterInput.focus());
      }
    } else {
      this.clearFocusedItem();
    }
  }

  private clearFocusedItem(): void {
    this._focusedTabIndex = -1;
    this._container.querySelectorAll('.header-docs-item.is-kb-focus').forEach(el => {
      el.classList.remove('is-kb-focus');
    });
  }

  private moveFocusedItem(delta: number): void {
    const items = Array.from(
      this._container.querySelectorAll<HTMLElement>('.header-docs-item:not(.is-hidden)')
    );
    if (items.length === 0) return;

    if (this._focusedTabIndex < 0) {
      const activeIdx = items.findIndex(el => el.classList.contains('active'));
      this._focusedTabIndex = activeIdx >= 0 ? activeIdx : 0;
    } else {
      this._focusedTabIndex = (this._focusedTabIndex + delta + items.length) % items.length;
    }

    items.forEach((el, idx) => {
      el.classList.toggle('is-kb-focus', idx === this._focusedTabIndex);
    });
    items[this._focusedTabIndex]?.scrollIntoView({ block: 'nearest' });
  }

  private applyDocsFilter(query: string): void {
    const normalized = query.trim().toLowerCase();
    const items = this._container.querySelectorAll<HTMLElement>('.header-docs-item');
    let visibleCount = 0;
    items.forEach(item => {
      const name = (item.getAttribute('data-tab-name') || '').toLowerCase();
      const match = !normalized || name.includes(normalized);
      item.classList.toggle('is-hidden', !match);
      if (match) visibleCount++;
    });
    const emptyEl = this._container.querySelector<HTMLElement>('#header-docs-empty');
    if (emptyEl) {
      emptyEl.hidden = visibleCount > 0;
    }
    this.clearFocusedItem();
  }

  private formatByteSize(bytes?: number): string {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private safeHexColor(val?: string): string | null {
    if (!val) return null;
    return /^#[0-9a-fA-F]{3,8}$/.test(val.trim()) ? val.trim() : null;
  }

  public render(): void {
    const activeDoc = store.activeDocument;
    const tabs = store.documentTabs;
    const lang = store.appSettings.language;
    const fa = lang === 'fa';
    const theme = store.appSettings.theme;
    const effectiveTheme = resolveEffectiveTheme(theme);
    const isNotebook = notebookController.isNotebook(activeDoc);
    const fullscreen = isFullscreen();

    const winControlsMode = store.appSettings.windowControlsMode || 'auto';
    const showWindowControls =
      this._isDesktop &&
      (winControlsMode === 'show'
        ? true
        : winControlsMode === 'hide'
          ? false
          : !this._isTilingWM);
    document.body.classList.toggle('has-window-controls', showWindowControls);

    const isUnifiedLanding = !showWindowControls && !activeDoc && tabs.length === 0;
    document.body.classList.toggle('is-landing-unified-header', isUnifiedLanding);

    if (tabs.length === 0 && this._dropdownOpen) {
      this._dropdownOpen = false;
    }

    const activeReadOnly = Boolean(activeDoc?.readOnly);

    const tabDisplayMode: 'auto' | 'dropdown' =
      store.appSettings.tabDisplayMode === 'dropdown' ? 'dropdown' : 'auto';
    const maxInlineTabs =
      typeof window !== 'undefined' && window.innerWidth >= 1360 ? 4 : 3;
    const useGarageMenu =
      tabs.length > 0 &&
      (tabDisplayMode === 'dropdown' || tabs.length > maxInlineTabs || (window.innerWidth < 880 && tabs.length > 1));

    // NOTE: no annotation-count scan here — the header never renders counts,
    // and summing every annotation of every tab on every store notify was a
    // measurable chunk of tab-switch / stroke-commit latency.
    const renderKey = [
      activeDoc?.id ?? '',
      activeReadOnly ? 1 : 0,
      tabs.map(t => {
        const d = store.openDocuments.get(t.id);
        return `${t.id}:${t.name}:${d?.pageCount ?? 0}:${d?.activePageIndex ?? 0}:${d?.notebook?.cover?.id ?? ''}:${d?.readOnly ? 1 : 0}:${isDocumentDirty(t.id) ? 1 : 0}`;
      }).join(','),
      tabDisplayMode,
      useGarageMenu ? 1 : 0,
      lang, theme, effectiveTheme, isNotebook ? 1 : 0, fullscreen ? 1 : 0, this._isMaximized ? 1 : 0, showWindowControls ? 1 : 0
    ].join('|');
    if (renderKey === this._lastRenderKey && this._container.innerHTML !== '') return;
    this._lastRenderKey = renderKey;
    this._isFullscreen = fullscreen;

    const activeTabName = activeDoc?.name || tabs[0]?.name || t('header.documents');
    const activeDirty = activeDoc && !activeReadOnly ? isDocumentDirty(activeDoc.id) : false;
    const activeCover = activeDoc?.notebook?.cover;
    const activeCoverBg = this.safeHexColor(activeCover?.bgColor);
    const activeCoverInk = this.safeHexColor(activeCover?.inkColor) || '#ffffff';

    this._container.innerHTML = `
      <div class="header-left">
        <button id="header-sidebar-btn" class="header-btn" title="${t('header.toggleSidebar')}" ${!activeDoc ? 'style="display:none;"' : ''}>
          ${getIconSvg('sidebar')}
        </button>

        <div class="header-logo" id="header-logo-btn" role="button" tabindex="0" aria-label="${escapeHtml(t('appName'))}">
          <span class="header-logo-frame" aria-hidden="true">
            <span class="header-logo-ring"></span>
            <img src="${APP_LOGO_DATA_URL}" alt="" class="header-logo-icon" decoding="sync">
          </span>
          <span class="header-logo-wordmark">${t('appName')}</span>
        </div>

        <div class="document-tabs-bar${tabs.length === 0 ? ' is-empty' : ''}${useGarageMenu ? ' is-garage-mode' : ''}" data-tab-display="${tabDisplayMode}">
          ${!useGarageMenu ? `
            <div class="header-visible-tabs">
              ${tabs.map(tab => {
                const isActive = activeDoc?.id === tab.id;
                const isNewTab = !this._knownTabIds.has(tab.id);
                const dirty = isDocumentDirty(tab.id);
                const docSession = store.openDocuments.get(tab.id);
                const tabIsNotebook = notebookController.isNotebook(docSession ?? null);
                const cover = docSession?.notebook?.cover;
                const coverBg = this.safeHexColor(cover?.bgColor);
                const coverInk = this.safeHexColor(cover?.inkColor) || '#ffffff';
                const thumbStyle = tabIsNotebook && coverBg
                  ? ` style="--nb-bg:${coverBg};--nb-ink:${coverInk};"`
                  : '';
                return `
                  <div class="doc-tab header-tab-pill ${isActive ? 'active' : ''}${isNewTab ? ' is-entering' : ''}"
                       data-tab-id="${escapeHtml(tab.id)}"
                       data-tab-name="${escapeHtml(tab.name)}"
                       role="tab"
                       aria-selected="${isActive ? 'true' : 'false'}"
                       title="${escapeHtml(tab.name)}">
                    <span class="header-docs-thumb ${tabIsNotebook ? 'is-notebook' : 'is-pdf'}"${thumbStyle} aria-hidden="true">
                      ${getIconSvg(tabIsNotebook ? 'book' : 'fileText', 10, 1.85)}
                    </span>
                    <span class="doc-tab-title" dir="auto">${escapeHtml(tab.name)}</span>
                    ${dirty ? `<span class="header-docs-unsaved" title="${t('header.unsavedChanges')}"></span>` : ''}
                    <button type="button" class="doc-tab-close" data-close-tab="${escapeHtml(tab.id)}" title="${t('header.closeTab')}" aria-label="${t('header.closeTab')} ${escapeHtml(tab.name)}">
                      ${getIconSvg('close', 11, 2)}
                    </button>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `
            <div class="header-docs-dropdown-wrap ${this._dropdownOpen ? 'is-open' : ''}">
              <button type="button"
                      id="header-docs-dropdown-btn"
                      class="header-docs-trigger ${this._dropdownOpen ? 'is-open' : ''}"
                      aria-haspopup="listbox"
                      aria-expanded="${this._dropdownOpen ? 'true' : 'false'}"
                      title="${escapeHtml(activeTabName)}">
                <span class="header-docs-thumb ${isNotebook ? 'is-notebook' : 'is-pdf'}"${isNotebook && activeCoverBg ? ` style="--nb-bg:${activeCoverBg};--nb-ink:${activeCoverInk};"` : ''} aria-hidden="true">
                  ${getIconSvg(isNotebook ? 'book' : 'fileText', 10, 1.85)}
                </span>
                <span class="doc-tab-title" dir="auto">${escapeHtml(activeTabName)}</span>
                ${activeDirty ? `<span class="header-docs-unsaved" title="${t('header.unsavedChanges')}"></span>` : ''}
                <span class="header-docs-count tabular-nums">${tabs.length}</span>
                <span class="header-docs-chevron">${getIconSvg('chevronDown', 12, 2)}</span>
              </button>

              <div id="header-docs-menu"
                   class="header-docs-menu ${this._dropdownOpen ? 'is-open' : ''}"
                   role="listbox"
                   aria-label="${t('header.openDocuments')}"
                   aria-hidden="${this._dropdownOpen ? 'false' : 'true'}">
                <div class="header-docs-menu-header">
                  <span class="header-docs-menu-title">${t('header.openDocuments')}</span>
                  <div class="header-docs-menu-head-actions">
                    ${tabs.length > 1 ? `
                      <button type="button" id="header-docs-close-others" class="header-docs-menu-action-btn" title="${t('header.closeOthers')}">
                        ${t('header.closeOthers')}
                      </button>
                    ` : ''}
                    <span class="header-docs-menu-count tabular-nums">${tabs.length}</span>
                  </div>
                </div>
                ${tabs.length > 4 ? `
                  <div class="header-docs-search-wrap">
                    <span class="header-docs-search-icon" aria-hidden="true">${getIconSvg('search', 13, 1.9)}</span>
                    <input
                      type="text"
                      id="header-docs-filter"
                      class="header-docs-search-input"
                      placeholder="${fa ? 'جستجو در اسناد باز…' : 'Filter open documents…'}"
                      autocomplete="off"
                    />
                  </div>
                ` : ''}
                <div class="header-docs-menu-list">
                  ${tabs.map(tab => {
                    const isActive = activeDoc?.id === tab.id;
                    const dirty = isDocumentDirty(tab.id);
                    const docSession = store.openDocuments.get(tab.id);
                    const tabIsNotebook = notebookController.isNotebook(docSession ?? null);
                    const cover = docSession?.notebook?.cover;
                    const coverBg = this.safeHexColor(cover?.bgColor);
                    const coverInk = this.safeHexColor(cover?.inkColor) || '#ffffff';
                    const thumbStyle = tabIsNotebook && coverBg
                      ? ` style="--nb-bg:${coverBg};--nb-ink:${coverInk};"`
                      : '';
                    const pageInfo = docSession
                      ? (fa ? `${docSession.pageCount} صفحه` : `${docSession.pageCount}p`)
                      : '';
                    return `
                      <div class="doc-tab header-docs-item ${isActive ? 'active' : ''}"
                           data-tab-id="${escapeHtml(tab.id)}"
                           data-tab-name="${escapeHtml(tab.name)}"
                           role="option"
                           aria-selected="${isActive ? 'true' : 'false'}"
                           title="${escapeHtml(tab.name)}">
                        <span class="header-docs-thumb ${tabIsNotebook ? 'is-notebook' : 'is-pdf'}"${thumbStyle} aria-hidden="true">
                          ${getIconSvg(tabIsNotebook ? 'book' : 'fileText', 12, 1.8)}
                        </span>
                        <div class="header-docs-item-info">
                          <div class="header-docs-item-title-row">
                            <span class="doc-tab-title" dir="auto">${escapeHtml(tab.name)}</span>
                            ${dirty ? `<span class="header-docs-unsaved" title="${t('header.unsavedChanges')}"></span>` : ''}
                          </div>
                          ${pageInfo ? `<div class="header-docs-item-meta"><span>${pageInfo}</span></div>` : ''}
                        </div>
                        <div class="header-docs-item-actions">
                          ${isActive ? `<span class="header-docs-active-check" aria-hidden="true">${getIconSvg('check', 13, 2.2)}</span>` : ''}
                          <button type="button" class="doc-tab-close" data-close-tab="${escapeHtml(tab.id)}" title="${t('header.closeTab')}" aria-label="${t('header.closeTab')} ${escapeHtml(tab.name)}">
                            ${getIconSvg('close', 11, 2)}
                          </button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                  <div id="header-docs-empty" class="header-docs-empty" hidden>
                    ${fa ? 'سندی با این نام پیدا نشد' : 'No matching open documents'}
                  </div>
                </div>
              </div>
            </div>
          `}

          <button type="button" id="header-add-tab-btn" class="doc-tab-add" title="${t('header.openInNewTab')}" aria-label="${t('header.openInNewTab')}">
            ${getIconSvg('plus', 14, 2)}
          </button>
        </div>
      </div>

      <div class="header-drag-region" data-tauri-drag-region></div>

      <div class="header-right">
        ${isNotebook && !activeReadOnly ? `
          <button id="header-paper-btn" class="header-btn" title="${t('notebook.paperTitle')}">
            ${getIconSvg('paper', 15)}
            <span>${t('notebook.paperBtn')}</span>
          </button>
          <button id="header-add-page-btn" class="header-btn" title="${t('notebook.addPageTitle')}">
            ${getIconSvg('plus', 15)}
            <span>${t('notebook.addPage')}</span>
          </button>
          <div class="toolbar-separator" style="height:20px;"></div>
        ` : ''}

        <div class="header-save-group" ${!activeDoc || activeReadOnly ? 'style="display:none;"' : ''}>
          <button id="header-save-btn"
                  class="header-btn header-save-primary ${activeDirty ? 'is-dirty' : 'is-clean'}"
                  ${!activeDirty ? 'disabled aria-disabled="true"' : ''}
                  title="${activeDirty ? t('header.saveTooltip') : (fa ? 'تغییر ذخیره‌نشده‌ای وجود ندارد' : 'No unsaved changes')}">
            ${getIconSvg('save', 14, 1.85)}
            <span>${t('actions.save')}</span>
          </button>

          <button id="header-saveas-btn" class="header-btn header-save-secondary" title="${t('header.saveAsTooltip')}">
            ${getIconSvg('fileDown', 14, 1.85)}
            <span>${t('actions.saveAs')}</span>
          </button>
        </div>

        <button id="header-print-btn" class="header-btn" ${!activeDoc ? 'style="display:none;"' : ''} title="${fa ? 'چاپ سند (Ctrl+P)' : 'Print Document (Ctrl+P)'}">
          ${getIconSvg('printer', 15)}
        </button>

        <div class="toolbar-separator" style="height:20px; ${!activeDoc ? 'display:none;' : ''}"></div>

        <button id="header-palette-btn" class="header-btn" title="${t('header.commandPaletteTooltip')}">
          ${getIconSvg('command', 16)}
        </button>

        <button id="header-fullscreen-btn" class="header-btn ${fullscreen ? 'is-active' : ''}" title="${t('view.fullscreen')}" aria-pressed="${fullscreen ? 'true' : 'false'}">
          ${getIconSvg(fullscreen ? 'compress' : 'expand', 16)}
        </button>

        <button id="header-settings-btn" class="header-btn" title="${t('settings.title')}">
          ${getIconSvg('settings', 16)}
        </button>

        ${showWindowControls ? `
          <span class="header-win-divider" aria-hidden="true"></span>
          <div class="header-win-controls" role="group" aria-label="${fa ? 'کنترل‌های پنجره' : 'Window controls'}">
            <button type="button" id="header-win-min-btn" class="header-win-btn is-minimize" title="${fa ? 'کوچک‌کردن' : 'Minimize'}" aria-label="${fa ? 'کوچک‌کردن' : 'Minimize'}">
              ${this.renderWinMinimizeIcon()}
            </button>
            <button type="button" id="header-win-max-btn" class="header-win-btn is-maximize" title="${this._isMaximized ? (fa ? 'بازگردانی اندازه' : 'Restore') : (fa ? 'بزرگ‌کردن' : 'Maximize')}" aria-label="${this._isMaximized ? (fa ? 'بازگردانی اندازه' : 'Restore') : (fa ? 'بزرگ‌کردن' : 'Maximize')}">
              ${this.renderWinMaximizeIcon(this._isMaximized)}
            </button>
            <button type="button" id="header-win-close-btn" class="header-win-btn is-close" title="${fa ? 'بستن پنجره' : 'Close'}" aria-label="${fa ? 'بستن پنجره' : 'Close'}">
              ${this.renderWinCloseIcon()}
            </button>
          </div>
        ` : ''}
      </div>
    `;

    this._knownTabIds = new Set(tabs.map(t => t.id));

    // Events
    this._container.querySelector('#header-sidebar-btn')?.addEventListener('click', () => {
      store.toggleSidebar();
    });

    const logoBtn = this._container.querySelector<HTMLElement>('#header-logo-btn');
    logoBtn?.addEventListener('click', () => {
      this._dropdownOpen = false;
      store.setActiveDocument(null);
    });
    logoBtn?.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this._dropdownOpen = false;
        store.setActiveDocument(null);
      }
    });

    this._container.querySelector('#header-paper-btn')?.addEventListener('click', () => {
      this.openPaperDialog();
    });

    this._container.querySelector('#header-add-page-btn')?.addEventListener('click', async () => {
      if (notebookController.atPageLimit()) {
        showToast(fa ? 'این دفترچه به حداکثر تعداد صفحات رسیده است.' : 'This notebook has reached its page limit.', 'error');
        return;
      }
      const added = await notebookController.addPages(1);
      if (added) {
        showToast(
          fa ? `صفحه ${store.activeDocument?.pageCount} اضافه شد` : `Page ${store.activeDocument?.pageCount} added`,
          'success'
        );
      }
    });

    this._container.querySelector('#header-save-btn')?.addEventListener('click', async () => {
      if (!store.activeDocument || !isDocumentDirty(store.activeDocument.id)) return;
      await saveActiveDocument();
    });

    this._container.querySelector('#header-saveas-btn')?.addEventListener('click', async () => {
      if (!store.activeDocument) return;
      await saveActiveDocumentAs();
    });

    this._container.querySelector('#header-print-btn')?.addEventListener('click', () => {
      if (!store.activeDocument) return;
      openPrintDialog();
    });

    this._container.querySelector('#header-palette-btn')?.addEventListener('click', () => {
      store.setCommandPaletteOpen(true);
    });

    this._container.querySelector('#header-fullscreen-btn')?.addEventListener('click', (e) => {
      fullscreenMenu(e.currentTarget as HTMLElement);
    });

    this._container.querySelector('#header-settings-btn')?.addEventListener('click', () => {
      store.setSettingsModalOpen(true);
    });

    if (showWindowControls) {
      this._container.querySelector('#header-win-min-btn')?.addEventListener('click', () => {
        void minimizeDesktopWindow();
      });
      this._container.querySelector('#header-win-max-btn')?.addEventListener('click', () => {
        void toggleMaximizeDesktopWindow().then((max) => this.setMaximizedState(max));
      });
      this._container.querySelector('#header-win-close-btn')?.addEventListener('click', () => {
        void closeDesktopWindow();
      });
    }

    // Open Documents Dropdown toggle
    this._container.querySelector('#header-docs-dropdown-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setDropdownOpen(!this._dropdownOpen);
    });

    // Use stable IDs so reordering never activates or reloads a document.
    const tabType = 'application/x-veditor-document-tab';
    const rows = this._container.querySelectorAll<HTMLElement>('[data-tab-id]');
    const resetDrag = () => rows.forEach(row => row.classList.remove('tab-moving', 'tab-drop'));
    rows.forEach(row => {
      row.draggable = tabs.length > 1;
      row.addEventListener('dragstart', e => {
        if (!e.dataTransfer || !row.dataset.tabId) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(tabType, row.dataset.tabId);
        row.classList.add('tab-moving');
      });
      row.addEventListener('dragover', e => {
        if (!e.dataTransfer?.types.includes(tabType)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        row.classList.add('tab-drop');
      });
      row.addEventListener('dragleave', e => {
        if (!row.contains(e.relatedTarget as Node | null)) row.classList.remove('tab-drop');
      });
      row.addEventListener('drop', e => {
        const id = e.dataTransfer?.getData(tabType);
        if (!id || !row.dataset.tabId) return;
        e.preventDefault();
        resetDrag();
        store.moveDocumentTab(id, row.dataset.tabId);
      });
      row.addEventListener('dragend', resetDrag);
    });

    // Tab item click events inside dropdown
    this._container.querySelectorAll('[data-tab-id]').forEach(tabEl => {
      tabEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-close-tab]')) return;
        const tabId = tabEl.getAttribute('data-tab-id');
        this.setDropdownOpen(false);
        if (tabId) {
          store.switchDocumentTab(tabId);
        }
      });
    });

    this._container.querySelectorAll('[data-close-tab]').forEach(closeEl => {
      closeEl.addEventListener('click', async (e) => {
        e.stopPropagation();
        const tabId = closeEl.getAttribute('data-close-tab');
        if (!tabId) return;
        await this.closeTabWithConfirm(tabId);
      });
    });

    this._container.querySelector('#header-docs-close-others')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const currentId = store.activeDocument?.id;
      if (!currentId) return;
      this.setDropdownOpen(false);
      void this.closeTabsWithConfirm(tabs.filter(t => t.id !== currentId).map(t => t.id));
    });

    this._container.querySelector('#header-docs-close-all')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setDropdownOpen(false);
      void this.closeTabsWithConfirm(tabs.map(t => t.id));
    });

    this._container.querySelectorAll<HTMLElement>('[data-tab-id]').forEach(tabEl => {
      tabEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const tabId = tabEl.getAttribute('data-tab-id');
        if (tabId) this.openTabContextMenu(e as MouseEvent, tabId);
      });
    });

    this._container.querySelector<HTMLInputElement>('#header-docs-filter')?.addEventListener('input', (e) => {
      const val = (e.currentTarget as HTMLInputElement).value;
      this.applyDocsFilter(val);
    });

    this._container.querySelector('#header-add-tab-btn')?.addEventListener('click', () => {
      this.setDropdownOpen(false);
      this._onAddTabRequested();
    });
  }

  /** Themed right-click menu for a document tab: close/close others/close all, save, save as. */
  private openTabContextMenu(e: MouseEvent, tabId: string): void {
    const tabs = store.documentTabs;
    const isActive = store.activeDocument?.id === tabId;
    const entries: MenuEntry[] = [
      {
        kind: 'action', id: 'switch', label: t('header.switchToTab'), icon: 'fileText', disabled: isActive,
        run: () => store.switchDocumentTab(tabId)
      },
      { kind: 'separator' },
      {
        kind: 'action', id: 'save', label: t('actions.save'), icon: 'save', disabled: !isActive,
        run: () => { void saveActiveDocument(); }
      },
      {
        kind: 'action', id: 'save-as', label: `${t('actions.saveAs')}\u2026`, icon: 'saveAll', disabled: !isActive,
        run: () => { void saveActiveDocumentAs(); }
      },
      { kind: 'separator' },
      {
        kind: 'action', id: 'close', label: t('actions.close'), icon: 'close',
        run: () => { void this.closeTabWithConfirm(tabId); }
      },
      {
        kind: 'action', id: 'close-others', label: t('header.closeOthers'), icon: 'close', disabled: tabs.length <= 1,
        run: () => { void this.closeTabsWithConfirm(tabs.filter(t => t.id !== tabId).map(t => t.id)); }
      },
      {
        kind: 'action', id: 'close-all', label: t('header.closeAll'), icon: 'close', danger: true,
        run: () => { void this.closeTabsWithConfirm(tabs.map(t => t.id)); }
      }
    ];
    const doc = store.openDocuments.get(tabId);
    if (isDesktop() && (doc?.nativeFilePath || doc?.notebook)) {
      entries.splice(1, 0, {
        kind: 'action', id: 'reveal', icon: 'folder',
        label: tr('Open in File Explorer', 'نمایش در فایل‌منیجر') + (doc.nativeFilePath ? '' : '…'),
        run: () => { void revealDocument(tabId, doc.nativeFilePath); }
      });
    }
    openContextMenu(e.clientX, e.clientY, entries);
  }

  private async closeTabWithConfirm(tabId: string): Promise<void> {
    const fa = store.appSettings.language === 'fa';
    if (isDocumentDirty(tabId)) {
      const ok = await nativeConfirm(
        fa
          ? 'این سند دارای تغییرات ذخیره‌نشده است. بدون ذخیره‌سازی بسته شود؟'
          : 'This document has unsaved changes. Close without saving?'
      );
      if (!ok) return;
      await discardDocumentChanges(tabId);
    }
    store.closeDocumentTab(tabId);
  }

  private async closeTabsWithConfirm(tabIds: string[]): Promise<void> {
    const fa = store.appSettings.language === 'fa';
    const dirtyIds = tabIds.filter(isDocumentDirty);
    if (dirtyIds.length > 0) {
      const ok = await nativeConfirm(
        fa
          ? `${dirtyIds.length} سند دارای تغییرات ذخیره‌نشده هستند. بدون ذخیره‌سازی بسته شوند؟`
          : `${dirtyIds.length} document${dirtyIds.length > 1 ? 's' : ''} have unsaved changes. Close without saving?`
      );
      if (!ok) return;
      for (const dirtyId of dirtyIds) {
        await discardDocumentChanges(dirtyId);
      }
    }
    for (const tabId of tabIds) {
      store.closeDocumentTab(tabId);
    }
  }

  /**
   * Hosted on the body rather than inside the header, which re-renders on every
   * store change and would otherwise tear the dialog down mid-edit.
   */
  private openPaperDialog(): void {
    const doc = store.activeDocument;
    if (!doc?.notebook) return;
    const fa = store.appSettings.language === 'fa';

    const host = document.createElement('div');
    document.body.appendChild(host);

    const dialog = new NotebookDialogComponent(host, {
      mode: 'edit',
      title: doc.name,
      cover: doc.notebook.cover,
      paper: doc.notebook.paper,
      pageSize: doc.notebook.pageSize,
      orientation: doc.notebook.orientation ?? 'portrait',
      pdfTemplateId: doc.notebook.pdfTemplateId ?? null,
      pdfTemplateName: doc.notebook.pdfTemplateName,
      pdfTemplateBytes: doc.notebook.pdfTemplateBytes ?? null,
      initialTab: 'cover',
      onClose: () => host.remove(),
      onSubmit: async ({ title, cover, paper, pageSize, orientation, pdfTemplateId, pdfTemplateName, pdfTemplateBytes }) => {
        try {
          showToast(fa ? 'در حال اعمال تنظیمات دفترچه…' : 'Updating notebook style…', 'progress');
          await notebookController.restyle({
            title,
            cover,
            paper,
            pageSize,
            orientation,
            pdfTemplateId,
            pdfTemplateName,
            pdfTemplateBytes
          });
          showToast(fa ? 'جلد و کاغذ دفترچه به‌روزرسانی شد' : 'Notebook style updated', 'success');
        } catch (err: any) {
          showToast(fa ? `خطا در اعمال تنظیمات: ${err.message}` : `Could not update notebook: ${err.message}`, 'error');
        } finally {
          host.remove();
        }
      }
    });
    dialog.render();
  }
}
