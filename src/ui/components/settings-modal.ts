/**
 * Studio Preferences Modal Component
 * Unified split-rail preferences dialog with grouped navigation, live visual
 * controls, SVG pressure curve calibration, helpful switch notes, and Esc close.
 */

import { mountDeviceSettings } from './device-settings';
import { store, clampAutoRecoverIntervalMinutes } from '../../core/store';
import { getIconSvg } from '../../utils/icons';
import { APP_LOGO_DATA_URL } from '../../utils/app-logo';
import { t, tr } from '../i18n';
import {
  AppSettings,
  ThemeMode,
  LanguageMode,
  BackgroundPattern,
  ToolSettings,
  isShapeTool,
  isToolIconStyle,
  isUIThemeId,
  isNeoBrutalistPaletteId,
} from '../../core/types';
import { DEFAULT_GUIDES_SETTINGS, type GuidesSettings } from '../../core/guides-config';
import { pdfEngine } from '../../core/pdf-engine';
import { viewportManager } from '../../core/viewport';
import { clearAllStorage } from '../../io/storage';
import { getToolShortLabel, getCustomSlotDisplayName } from './toolbar';
import {
  shortcutManager,
  getShortcutActionLabel,
  isToolSlotAction,
  shortcutComboFromEvent,
  formatShortcutKeyLabel,
  type ShortcutAction,
} from '../../input/shortcuts';
import { getAppVersion } from '../../core/app-version';
import {
  checkLatestGitHubRelease,
  GITHUB_RELEASES_PAGE_URL,
  type ReleaseCheckResult,
} from '../../core/update-checker';
import { autoUpdaterController, type UpdateProgressInfo } from '../../core/auto-updater';
import { isAllowedExternalUrl, isDesktop, isTauri, openExternalUrl } from '../../core/platform';
import { escapeHtml } from '../../utils/html';
import { showToast } from './toast';
import { nativeConfirm, nativeSetDefaultPdfOpener } from '../../io/native-fs';
import {
  getSlotPrimaryColor,
  suggestNextColorForTool,
} from '../../core/toolbar-slots';
import { moveGroup, selectionIds } from '../../core/toolbar-groups';
import {
  closeCustomToolConfigModal,
  isCustomToolConfigModalOpen,
  openCustomToolConfigModal,
} from './tool-config-popover';
import {
  closeToolLibraryModal,
  isToolLibraryModalOpen,
  openToolLibraryModal,
} from './tool-library-modal';
import {
  type SettingsTab,
  type ToolbarComposerState,
  getTabHeaderMeta,
  renderSettingsNav,
  renderSettingsSearchResults,
  renderTabPane,
} from './settings-templates';
import {
  countMatchesByTab,
  searchSettings,
  type SettingsSearchItem,
  type SettingsSearchResult,
} from './settings-search';

const VALID_TABS: SettingsTab[] = [
  'appearance',
  'toolbar',
  'input',
  'devices',
  'guides',
  'shortcuts',
  'viewer',
  'performance',
  'storage',
  'language',
  'about',
];

export class SettingsModalComponent {
  private _container: HTMLElement;
  private _disposeDevices?: () => void;
  private _activeTab: SettingsTab = 'appearance';
  private _lastRenderKey: string | null = null;
  private _renderedLanguage: string | null = null;
  private _activeRebindCleanup: (() => void) | null = null;
  private _escHandler: ((e: KeyboardEvent) => void) | null = null;
  private _toolbarComposer: ToolbarComposerState = {
    renamingSlotId: null,
    groupingSourceId: null,
    profileAction: null,
    profileError: null,
    hiddenPresetsOpen: false,
  };
  private _dragCleanup: (() => void) | null = null;
  private _updaterUnsubscribe: (() => void) | null = null;
  private _searchQuery: string = '';
  private _searchResults: SettingsSearchResult[] = [];
  private _searchFocusedIndex: number = 0;
  private _highlightTimer: number | null = null;

  constructor(container: HTMLElement) {
    this._container = container;
    store.subscribe(() => this.render());
  }

  private refreshToolbarTabInPlace(): void {
    this._dragCleanup?.();
    this._dragCleanup = null;
    const content = this._container.querySelector<HTMLElement>('.settings-content');
    if (!content) return;
    const prevScroll = content.scrollTop;
    this._lastRenderKey = this.computeRenderKey();
    content.innerHTML = this.renderCurrentTab();
    content.scrollTop = prevScroll;
    this.bindContentEvents();
  }

  private computeRenderKey(): string {
    const app = store.appSettings;
    const tools = store.toolSettings;
    return JSON.stringify({
      tab: this._activeTab,
      app,
      toolbar: store.toolbarLayout,
      toolbarProfileName: store.toolbarProfileName,
      toolbarProfileNames: store.toolbarProfileNames,
      toolbarGroups: store.toolbarGroups,
      toolbarGroupRevision: store.toolbarGroupRevision,
      toolbarComposer: this._activeTab === 'toolbar' ? this._toolbarComposer : null,
      highlighterPressureEnabled: tools.highlighterPressureEnabled,
      mousePressureSimulation: tools.mousePressureSimulation,
      pressureCurve: tools.pressureCurve,
      pressureStrength: tools.pressureStrength,
      strokeSmoothing: tools.strokeSmoothing,
      palmRejectionEnabled: tools.palmRejectionEnabled,
      stylusInvertedEraserEnabled: tools.stylusInvertedEraserEnabled,
      touchPanEnabled: tools.touchPanEnabled !== false,
      spacebarBehavior: tools.spacebarBehavior === 'hold-hand' ? 'hold-hand' : 'toggle-pan',
      drawingCursor: tools.drawingCursor,
    });
  }

  private detachEscHandler(): void {
    if (this._escHandler) {
      window.removeEventListener('keydown', this._escHandler);
      this._escHandler = null;
    }
  }

  private attachEscHandler(): void {
    this.detachEscHandler();
    this._escHandler = (e: KeyboardEvent) => {
      if (!store.settingsModalOpen) return;
      if (this._activeRebindCleanup || isCustomToolConfigModalOpen() || isToolLibraryModalOpen()) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        if (this._searchQuery.trim() !== '') {
          const searchInput = this._container.querySelector<HTMLInputElement>('#settings-search-input');
          if (searchInput) searchInput.value = '';
          this.applySearchQuery('');
          searchInput?.blur();
          return;
        }
        store.setSettingsModalOpen(false);
        return;
      }

      const activeTag = (document.activeElement as HTMLElement | null)?.tagName || '';
      const inEditable =
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        (document.activeElement as HTMLElement | null)?.isContentEditable === true;

      if ((e.key === '/' && !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) {
        const searchInput = this._container.querySelector<HTMLInputElement>('#settings-search-input');
        if (searchInput) {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
      }
    };
    window.addEventListener('keydown', this._escHandler);
  }

  private clearNavSearchBadges(): void {
    this._container.querySelectorAll<HTMLElement>('[data-tab-badge]').forEach((badge) => {
      badge.hidden = true;
      badge.textContent = '';
    });
    this._container.querySelectorAll<HTMLElement>('.settings-tab-btn').forEach((btn) => {
      btn.classList.remove('is-search-dim');
    });
  }

  private syncNavSearchBadges(counts: Partial<Record<SettingsTab, number>>): void {
    this._container.querySelectorAll<HTMLElement>('.settings-tab-btn').forEach((btn) => {
      const tab = btn.getAttribute('data-tab') as SettingsTab | null;
      const badge = tab ? btn.querySelector<HTMLElement>(`[data-tab-badge="${tab}"]`) : null;
      const count = tab ? counts[tab] ?? 0 : 0;
      if (badge) {
        if (count > 0) {
          badge.textContent = String(count);
          badge.hidden = false;
        } else {
          badge.textContent = '';
          badge.hidden = true;
        }
      }
      btn.classList.toggle('is-search-dim', count === 0);
    });
  }

  private applySearchQuery(raw: string): void {
    this._searchQuery = raw;
    const trimmed = raw.trim();
    const kbdHint = this._container.querySelector<HTMLElement>('#settings-search-kbd');
    const clearBtn = this._container.querySelector<HTMLButtonElement>('#settings-search-clear');
    if (kbdHint) kbdHint.hidden = trimmed.length > 0;
    if (clearBtn) clearBtn.hidden = trimmed.length === 0;

    const content = this._container.querySelector<HTMLElement>('.settings-content');
    const titleEl = this._container.querySelector<HTMLElement>('.sg-stage-title');
    const subEl = this._container.querySelector<HTMLElement>('.sg-stage-subtitle');
    const headEl = this._container.querySelector<HTMLElement>('.sg-stage-head');

    if (!trimmed) {
      this._searchResults = [];
      this._searchFocusedIndex = 0;
      this.clearNavSearchBadges();
      this.updateStageHeader();
      if (content) {
        content.innerHTML = this.renderCurrentTab();
        content.scrollTop = 0;
      }
      this.bindContentEvents();
      return;
    }

    const lang = store.appSettings.language === 'fa' ? 'fa' : 'en';
    this._searchResults = searchSettings(trimmed, lang, shortcutManager.all(), store.toolbarLayout);
    this._searchFocusedIndex = 0;

    const counts = countMatchesByTab(this._searchResults);
    this.syncNavSearchBadges(counts);

    if (headEl) headEl.classList.add('is-compact');
    if (titleEl) titleEl.textContent = tr('Search Results', 'نتایج جستجو');
    if (subEl) {
      subEl.textContent =
        this._searchResults.length === 0
          ? tr(`No matches for "${trimmed}"`, `موردی برای «${trimmed}» پیدا نشد`)
          : tr(
              `${this._searchResults.length} matching setting${this._searchResults.length === 1 ? '' : 's'} · Press Enter to open`,
              `${this._searchResults.length} تنظیم مرتبط یافت شد · برای باز کردن Enter بزنید`
            );
    }

    if (content) {
      this._disposeDevices?.();
      this._disposeDevices = undefined;
      content.innerHTML = renderSettingsSearchResults(trimmed, this._searchResults, this._searchFocusedIndex);
      content.scrollTop = 0;
      this.bindSearchResultEvents(content);
    }
  }

  private updateFocusedSearchItemDom(): void {
    const content = this._container.querySelector<HTMLElement>('.settings-content');
    if (!content) return;
    let activeBtn: HTMLElement | null = null;
    content.querySelectorAll<HTMLElement>('.sg-search-result').forEach((btn) => {
      const idx = parseInt(btn.getAttribute('data-search-index') || '-1', 10);
      const isFocused = idx === this._searchFocusedIndex;
      btn.classList.toggle('is-focused', isFocused);
      btn.setAttribute('aria-selected', String(isFocused));
      if (isFocused) activeBtn = btn;
    });
    if (activeBtn) {
      (activeBtn as HTMLElement).scrollIntoView?.({ block: 'nearest' });
    }
  }

  private bindSearchResultEvents(content: HTMLElement): void {
    content.querySelectorAll<HTMLButtonElement>('.sg-search-result').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-search-index') || '-1', 10);
        const res = this._searchResults[idx];
        if (res) {
          this.jumpToSearchResult(res.item);
        }
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-search-chip]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const q = chip.getAttribute('data-search-chip') || '';
        const input = this._container.querySelector<HTMLInputElement>('#settings-search-input');
        if (input) {
          input.value = q;
          input.focus();
        }
        this.applySearchQuery(q);
      });
    });
  }

  private jumpToSearchResult(item: SettingsSearchItem): void {
    const searchInput = this._container.querySelector<HTMLInputElement>('#settings-search-input');
    if (searchInput) {
      searchInput.value = '';
      try { searchInput.blur(); } catch (_) {}
    }
    this._searchQuery = '';
    this._searchResults = [];
    this._searchFocusedIndex = 0;
    const kbdHint = this._container.querySelector<HTMLElement>('#settings-search-kbd');
    const clearBtn = this._container.querySelector<HTMLButtonElement>('#settings-search-clear');
    if (kbdHint) kbdHint.hidden = false;
    if (clearBtn) clearBtn.hidden = true;
    this.clearNavSearchBadges();

    this.switchTab(item.tab, true);

    const content = this._container.querySelector<HTMLElement>('.settings-content');
    if (!content) return;
    const selector = item.shortcutAction
      ? `[data-rebind="${item.shortcutAction}"]`
      : `[data-setting-key="${item.id}"]`;
    const target = content.querySelector<HTMLElement>(selector);
    if (!target) return;

    content.querySelectorAll('.sg-target-flash').forEach((el) => el.classList.remove('sg-target-flash'));
    if (this._highlightTimer !== null) {
      window.clearTimeout(this._highlightTimer);
      this._highlightTimer = null;
    }

    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    void target.offsetWidth;
    target.classList.add('sg-target-flash');
    this._highlightTimer = window.setTimeout(() => {
      target.classList.remove('sg-target-flash');
      this._highlightTimer = null;
    }, 1650);
  }

  private updateStageHeader(): void {
    const meta = getTabHeaderMeta(this._activeTab);
    const titleEl = this._container.querySelector<HTMLElement>('.sg-stage-title');
    const subEl = this._container.querySelector<HTMLElement>('.sg-stage-subtitle');
    const headEl = this._container.querySelector<HTMLElement>('.sg-stage-head');
    if (titleEl) titleEl.textContent = meta.title;
    if (subEl) subEl.textContent = meta.subtitle;
    if (headEl) headEl.classList.toggle('is-compact', this._activeTab === 'about');
  }

  /**
   * Instant tab switch with NO overlay rebuild so the dialog entrance
   * animation never flickers or replays.
   */
  private switchTab(tab: SettingsTab, forceRestore: boolean = false): void {
    const wasSearching = this._searchQuery.trim().length > 0;
    if (tab === this._activeTab && !wasSearching && !forceRestore) return;
    if (wasSearching) {
      this._searchQuery = '';
      this._searchResults = [];
      this._searchFocusedIndex = 0;
      const searchInput = this._container.querySelector<HTMLInputElement>('#settings-search-input');
      if (searchInput) searchInput.value = '';
      const kbdHint = this._container.querySelector<HTMLElement>('#settings-search-kbd');
      const clearBtn = this._container.querySelector<HTMLButtonElement>('#settings-search-clear');
      if (kbdHint) kbdHint.hidden = false;
      if (clearBtn) clearBtn.hidden = true;
      this.clearNavSearchBadges();
    }
    this._activeRebindCleanup?.();
    this._activeRebindCleanup = null;
    this._dragCleanup?.();
    this._dragCleanup = null;
    this._updaterUnsubscribe?.();
    this._updaterUnsubscribe = null;
    try {
      (document.activeElement as HTMLElement | null)?.blur?.();
    } catch (_) {}
    this._activeTab = tab;
    if (tab !== 'toolbar') {
      this._toolbarComposer.renamingSlotId = null;
      this._toolbarComposer.groupingSourceId = null;
      this._toolbarComposer.profileAction = null;
      this._toolbarComposer.profileError = null;
    }
    this._lastRenderKey = this.computeRenderKey();

    this._container.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
      const active = btn.getAttribute('data-tab') === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-current', active ? 'page' : 'false');
    });

    this.updateStageHeader();

    const content = this._container.querySelector<HTMLElement>('.settings-content');
    if (content) {
      content.classList.remove('settings-tab-enter');
      void content.offsetWidth;
      content.classList.add('settings-tab-enter');
      content.innerHTML = this.renderCurrentTab();
      content.scrollTop = 0;
    }
    this.bindContentEvents();
  }

  private renderCurrentTab(): string {
    return renderTabPane(
      this._activeTab,
      store.appSettings,
      store.toolSettings,
      store.toolbarLayout,
      shortcutManager.all(),
      this._toolbarComposer
    );
  }

  public render(): void {
    if (!store.settingsModalOpen) {
      this._disposeDevices?.();
      this._disposeDevices = undefined;
      this._activeRebindCleanup?.();
      this._activeRebindCleanup = null;
      this._dragCleanup?.();
      this._dragCleanup = null;
      this._updaterUnsubscribe?.();
      this._updaterUnsubscribe = null;
      if (this._highlightTimer !== null) {
        window.clearTimeout(this._highlightTimer);
        this._highlightTimer = null;
      }
      this._searchQuery = '';
      this._searchResults = [];
      this._searchFocusedIndex = 0;
      this._toolbarComposer.renamingSlotId = null;
      this._toolbarComposer.groupingSourceId = null;
      this._toolbarComposer.profileAction = null;
      this._toolbarComposer.profileError = null;
      closeCustomToolConfigModal();
      closeToolLibraryModal();
      this.detachEscHandler();
      const overlay = this._container.querySelector<HTMLElement>('#settings-overlay');
      if (overlay && !overlay.classList.contains('is-closing')) {
        overlay.classList.remove('is-entering');
        overlay.classList.add('is-closing');
        window.setTimeout(() => {
          if (!store.settingsModalOpen) {
            this._container.innerHTML = '';
          }
        }, 170);
      } else if (!overlay) {
        this._container.innerHTML = '';
      }
      this._lastRenderKey = null;
      this._renderedLanguage = null;
      return;
    }

    if (store.settingsTabRequest) {
      const req = store.settingsTabRequest as SettingsTab;
      store.settingsTabRequest = null;
      if (VALID_TABS.includes(req)) this._activeTab = req;
    }

    const app = store.appSettings;
    const renderKey = this.computeRenderKey();
    if (renderKey === this._lastRenderKey && this._container.innerHTML !== '') {
      return;
    }

    const activeEl = document.activeElement as HTMLElement | null;
    const userIsEditing =
      !!activeEl &&
      this._container.contains(activeEl) &&
      ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName) &&
      (activeEl as HTMLInputElement).type !== 'checkbox';
    if (userIsEditing && this._container.innerHTML !== '') {
      return;
    }

    const existingOverlay = this._container.querySelector<HTMLElement>('#settings-overlay');
    if (existingOverlay) {
      existingOverlay.classList.remove('is-closing');
    }

    if (existingOverlay && this._renderedLanguage === app.language) {
      this._lastRenderKey = renderKey;
      const content = this._container.querySelector<HTMLElement>('.settings-content');
      const prevScroll = content?.scrollTop ?? 0;
      this._container.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
        const active = btn.getAttribute('data-tab') === this._activeTab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-current', active ? 'page' : 'false');
      });
      this.updateStageHeader();
      if (content) {
        content.innerHTML = this.renderCurrentTab();
        content.scrollTop = prevScroll;
      }
      this.bindContentEvents();
      return;
    }

    this._lastRenderKey = renderKey;
    this._renderedLanguage = app.language;
    const isFreshOpen = !existingOverlay;
    const reducedMotion = typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
    const deferEntry = isFreshOpen && !reducedMotion && typeof requestAnimationFrame === 'function';
    const prevScroll = this._container.querySelector<HTMLElement>('.settings-content')?.scrollTop ?? 0;
    const headerMeta = getTabHeaderMeta(this._activeTab);

    this._container.innerHTML = `
      <div class="modal-overlay${deferEntry ? ' is-pre-anim' : (isFreshOpen ? ' is-entering' : '')}" id="settings-overlay">
        <div class="modal-dialog settings-dialog" role="dialog" aria-modal="true" aria-label="${t('settings.title')}">
          <div class="settings-body">
            <!-- Left Navigation Rail -->
            <aside class="settings-nav" aria-label="${tr('Settings sections', 'بخش‌های تنظیمات')}">
              <div class="sg-rail-brand">
                <img src="${APP_LOGO_DATA_URL}" alt="" class="sg-rail-emblem" width="26" height="26" decoding="sync" aria-hidden="true" />
                <div class="sg-rail-brand-text">
                  <span class="sg-rail-title">${t('settings.title')}</span>
                  <span class="sg-rail-app">${t('appName')}</span>
                </div>
              </div>
              <div class="sg-rail-search">
                <span class="sg-search-icon" aria-hidden="true">${getIconSvg('search', 14)}</span>
                <input
                  type="search"
                  id="settings-search-input"
                  class="sg-search-input"
                  dir="auto"
                  placeholder="${tr('Search settings…', 'جستجوی تنظیمات…')}"
                  aria-label="${tr('Search settings', 'جستجوی تنظیمات')}"
                  autocomplete="off"
                  spellcheck="false"
                  value=""
                />
                <kbd class="sg-search-kbd" id="settings-search-kbd" aria-hidden="true">/</kbd>
                <button
                  type="button"
                  id="settings-search-clear"
                  class="sg-search-clear"
                  title="${tr('Clear search', 'پاک کردن جستجو')}"
                  aria-label="${tr('Clear search', 'پاک کردن جستجو')}"
                  hidden
                >
                  ${getIconSvg('close', 12)}
                </button>
              </div>
              <nav class="sg-rail-scroll">
                ${renderSettingsNav(this._activeTab)}
              </nav>
            </aside>

            <!-- Right Content Stage -->
            <div class="sg-stage">
              <header class="sg-stage-head ${this._activeTab === 'about' ? 'is-compact' : ''}">
                <div class="sg-stage-titles">
                  <h2 class="sg-stage-title">${headerMeta.title}</h2>
                  <p class="sg-stage-subtitle">${headerMeta.subtitle}</p>
                </div>
                <div class="sg-stage-close-wrap">
                  <kbd class="sg-esc-hint" aria-hidden="true">Esc</kbd>
                  <button
                    type="button"
                    id="close-settings-btn"
                    class="icon-btn sg-close-btn"
                    title="${t('actions.close')}"
                    aria-label="${t('actions.close')}"
                  >
                    ${getIconSvg('close', 14)}
                  </button>
                </div>
              </header>

              <div class="settings-content">
                ${this.renderCurrentTab()}
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    this.bindEvents();
    this.attachEscHandler();
    if (isFreshOpen) {
      const mountedOverlay = this._container.querySelector<HTMLElement>('#settings-overlay');
      if (mountedOverlay) {
        if (deferEntry) {
          requestAnimationFrame(() => {
            if (!mountedOverlay.isConnected) return;
            void mountedOverlay.offsetWidth;
            mountedOverlay.classList.remove('is-pre-anim');
            mountedOverlay.classList.add('is-entering');
            window.setTimeout(() => {
              if (mountedOverlay.isConnected) {
                mountedOverlay.classList.remove('is-entering');
              }
            }, 700);
          });
        } else {
          window.setTimeout(() => {
            if (mountedOverlay.isConnected) {
              mountedOverlay.classList.remove('is-entering');
            }
          }, 700);
        }
      }
    }
    const content = this._container.querySelector<HTMLElement>('.settings-content');
    if (content && prevScroll > 0) content.scrollTop = prevScroll;
  }

  private bindEvents(): void {
    this.bindShellEvents();
    this.bindContentEvents();
  }

  /** Overlay, close button, tab nav — bound once per dialog mount. */
  private bindShellEvents(): void {
    const overlay = this._container.querySelector('#settings-overlay');
    overlay?.addEventListener('click', (e) => {
      if (e.target === overlay) store.setSettingsModalOpen(false);
    });

    this._container.querySelector('#close-settings-btn')?.addEventListener('click', () => {
      store.setSettingsModalOpen(false);
    });

    this._container.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab') as SettingsTab | null;
        if (tab) this.switchTab(tab);
      });
    });

    const searchInput = this._container.querySelector<HTMLInputElement>('#settings-search-input');
    const searchClear = this._container.querySelector<HTMLButtonElement>('#settings-search-clear');

    searchInput?.addEventListener('input', () => {
      this.applySearchQuery(searchInput.value);
    });

    searchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && this._searchResults.length > 0) {
        e.preventDefault();
        this._searchFocusedIndex = (this._searchFocusedIndex + 1) % this._searchResults.length;
        this.updateFocusedSearchItemDom();
      } else if (e.key === 'ArrowUp' && this._searchResults.length > 0) {
        e.preventDefault();
        this._searchFocusedIndex =
          (this._searchFocusedIndex - 1 + this._searchResults.length) % this._searchResults.length;
        this.updateFocusedSearchItemDom();
      } else if (e.key === 'Enter' && this._searchResults.length > 0) {
        e.preventDefault();
        const target = this._searchResults[this._searchFocusedIndex] ?? this._searchResults[0];
        if (target) this.jumpToSearchResult(target.item);
      }
    });

    searchClear?.addEventListener('click', () => {
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      this.applySearchQuery('');
    });
  }

  /** Controls inside the content pane — rebound after every content swap. */
  private bindContentEvents(): void {
    this._disposeDevices?.();
    const devices = this._container.querySelector<HTMLElement>('#device-controls');
    this._disposeDevices = devices ? mountDeviceSettings(devices) : undefined;
    this._updaterUnsubscribe?.();
    this._updaterUnsubscribe = null;

    if (isTauri()) {
      this._container
        .querySelectorAll<HTMLAnchorElement>('.settings-content a[href]')
        .forEach((anchor) => {
          anchor.addEventListener('click', (e) => {
            const href = anchor.getAttribute('href') || '';
            if (isAllowedExternalUrl(href)) {
              e.preventDefault();
              e.stopPropagation();
              void openExternalUrl(href);
            }
          });
        });
    }

    // Interface Style (UI theme) cards
    this._container.querySelectorAll<HTMLElement>('[data-set-ui-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uiTheme = btn.getAttribute('data-set-ui-theme');
        if (isUIThemeId(uiTheme)) {
          store.updateAppSettings({ uiTheme });
          this._container.querySelector<HTMLElement>(`[data-set-ui-theme="${uiTheme}"]`)?.focus({ preventScroll: true });
        }
      });
    });

    // Neo-Brutalist color palette cards
    this._container.querySelectorAll<HTMLElement>('[data-set-nb-palette]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const palette = btn.getAttribute('data-set-nb-palette');
        if (isNeoBrutalistPaletteId(palette)) {
          store.updateAppSettings({ neoBrutalistPalette: palette });
          this._container.querySelector<HTMLElement>(`[data-set-nb-palette="${palette}"]`)?.focus({ preventScroll: true });
        }
      });
    });

    // Theme cards
    this._container.querySelectorAll<HTMLElement>('[data-set-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const theme = btn.getAttribute('data-set-theme') as ThemeMode | null;
        if (theme) store.updateAppSettings({ theme });
      });
    });

    // Accent color swatches
    this._container.querySelectorAll<HTMLElement>('[data-set-accent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const accent = btn.getAttribute('data-set-accent');
        if (accent) {
          if (store.appSettings.uiTheme === 'noir') {
            store.updateAppSettings({ noirAccent: btn.hasAttribute('data-noir-auto') ? undefined : accent });
            return;
          }
          const patch: Partial<AppSettings> = { accentColor: accent };
          if (store.appSettings.uiTheme === 'neo-brutalist') {
            patch.neoBrutalistPalette = 'custom';
          }
          store.updateAppSettings(patch);
        }
      });
    });

    // Custom accent color picker
    const customAccent = this._container.querySelector<HTMLInputElement>('#custom-accent-picker');
    const accentHexEl = this._container.querySelector<HTMLElement>('#accent-hex-display');
    customAccent?.addEventListener('input', () => {
      if (accentHexEl) accentHexEl.textContent = customAccent.value.toUpperCase();
      const swatchWrap = customAccent.parentElement;
      if (swatchWrap) swatchWrap.style.background = customAccent.value;
      if (store.appSettings.uiTheme === 'noir') {
        store.updateAppSettings({ noirAccent: customAccent.value });
        return;
      }
      const patch: Partial<AppSettings> = { accentColor: customAccent.value };
      if (store.appSettings.uiTheme === 'neo-brutalist') {
        patch.neoBrutalistPalette = 'custom';
      }
      store.updateAppSettings(patch);
    });

    // Paper background pattern tiles
    this._container.querySelectorAll<HTMLElement>('[data-set-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pattern = btn.getAttribute('data-set-pattern') as BackgroundPattern | null;
        if (pattern) store.updateAppSettings({ backgroundPattern: pattern });
      });
    });

    // UI Density segmented buttons
    this._container.querySelectorAll<HTMLElement>('[data-set-density]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const density = btn.getAttribute('data-set-density') as 'comfortable' | 'compact' | null;
        if (density) store.updateAppSettings({ uiDensity: density });
      });
    });

    // Number font segmented buttons (Monospace vs App Font)
    this._container.querySelectorAll<HTMLElement>('[data-set-number-font]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const numberFont = btn.getAttribute('data-set-number-font') as AppSettings['numberFont'] | null;
        if (numberFont === 'mono' || numberFont === 'app') {
          store.updateAppSettings({ numberFont });
        }
      });
    });

    // Header tab display mode (Auto side-by-side / Always pull-down menu)
    this._container.querySelectorAll<HTMLElement>('[data-set-tab-display]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-set-tab-display') as AppSettings['tabDisplayMode'] | null;
        if (mode === 'auto' || mode === 'dropdown') {
          store.updateAppSettings({ tabDisplayMode: mode });
        }
      });
    });

    // The appearance panel is re-rendered synchronously when the preference changes.
    this._container.querySelectorAll<HTMLElement>('[data-set-icon-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const style = btn.dataset.setIconStyle;
        if (isToolIconStyle(style)) {
          store.updateAppSettings({ toolIconStyle: style });
          this._container.querySelector<HTMLElement>(`[data-set-icon-style="${style}"]`)?.focus({ preventScroll: true });
        }
      });
    });

    // Desktop window controls visibility mode (Auto / Show / Hide)
    this._container.querySelectorAll<HTMLElement>('[data-set-window-controls]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-set-window-controls') as AppSettings['windowControlsMode'] | null;
        if (mode === 'auto' || mode === 'show' || mode === 'hide') {
          store.updateAppSettings({ windowControlsMode: mode });
        }
      });
    });

    // Guides & Snapping individual toggles
    this._container.querySelectorAll<HTMLInputElement>('[data-guide-toggle]').forEach((input) => {
      input.addEventListener('change', () => {
        const key = input.getAttribute('data-guide-toggle') as keyof GuidesSettings | null;
        if (!key || key === 'smartSnapStrength') return;
        store.updateGuidesSettings({ [key]: input.checked } as Partial<GuidesSettings>);
      });
    });

    // Guides & Snapping magnetic snap radius
    this._container.querySelectorAll<HTMLElement>('[data-guide-strength]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const strength = btn.getAttribute('data-guide-strength') as GuidesSettings['smartSnapStrength'] | null;
        if (strength === 'off' || strength === 'subtle' || strength === 'balanced' || strength === 'strong') {
          store.updateGuidesSettings({ smartSnapStrength: strength });
        }
      });
    });

    // Reset Guides to Defaults
    const resetGuidesBtn = this._container.querySelector<HTMLButtonElement>('#reset-guides-btn');
    resetGuidesBtn?.addEventListener('click', () => {
      store.updateGuidesSettings({ ...DEFAULT_GUIDES_SETTINGS });
      showToast(
        tr('Guides & snapping reset to defaults', 'تنظیمات خطوط راهنما به حالت پیش‌فرض بازگشت'),
        'info'
      );
    });

    // Toolbar Profiles (switch, clone/new, rename, import JSON, export JSON, delete)
    this._container.querySelectorAll<HTMLElement>('[data-profile-switch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-profile-switch');
        if (!name || name === store.toolbarProfileName) return;
        this._toolbarComposer.renamingSlotId = null;
        this._toolbarComposer.groupingSourceId = null;
        this._toolbarComposer.profileAction = null;
        this._toolbarComposer.profileError = null;
        store.switchToolbarProfile(name);
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-profile-op]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const op = btn.getAttribute('data-profile-op');
        if (!op) return;
        this._toolbarComposer.profileError = null;

        if (op === 'export') {
          this._toolbarComposer.profileAction = null;
          const link = document.createElement('a');
          link.href = URL.createObjectURL(
            new Blob([store.exportToolbarProfile()], { type: 'application/json' })
          );
          link.download = store.toolbarProfileName.replace(/[^\p{L}\d_-]/gu, '_') + '.json';
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
          showToast(tr('Toolbar profile exported', 'خروجی پروفایل نوار ابزار ذخیره شد'), 'success');
          this.refreshToolbarTabInPlace();
          return;
        }

        if (op === 'import') {
          this._toolbarComposer.profileAction = null;
          const file = document.createElement('input');
          file.type = 'file';
          file.accept = '.json,application/json';
          file.onchange = async () => {
            const f = file.files?.[0];
            if (!f) return;
            try {
              if (f.size > 1_000_000) throw new Error('File too large');
              const raw = await f.text();
              store.importToolbarProfile(raw);
              this._toolbarComposer.profileError = null;
              showToast(
                tr(
                  `Imported profile “${store.toolbarProfileName}”`,
                  `پروفایل «${store.toolbarProfileName}» وارد شد`
                ),
                'success'
              );
            } catch {
              this._toolbarComposer.profileError = tr(
                'Invalid profile file or unsupported tools.',
                'فایل پروفایل نامعتبر است یا ابزار ناشناخته دارد.'
              );
              this.refreshToolbarTabInPlace();
            }
          };
          file.click();
          return;
        }

        if (op === 'clone' || op === 'rename' || op === 'delete') {
          this._toolbarComposer.profileAction =
            this._toolbarComposer.profileAction === op ? null : op;
          this.refreshToolbarTabInPlace();
          const input = this._container.querySelector<HTMLInputElement>('#sg-profile-name-input');
          if (input) {
            input.focus();
            if (op === 'rename') input.select();
          }
        }
      });
    });

    const profileCancelBtn = this._container.querySelector<HTMLButtonElement>('[data-profile-cancel]');
    profileCancelBtn?.addEventListener('click', () => {
      this._toolbarComposer.profileAction = null;
      this._toolbarComposer.profileError = null;
      this.refreshToolbarTabInPlace();
    });

    const profileNameInput = this._container.querySelector<HTMLInputElement>('#sg-profile-name-input');
    profileNameInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this._toolbarComposer.profileAction = null;
        this._toolbarComposer.profileError = null;
        this.refreshToolbarTabInPlace();
      }
    });

    const profileForm = this._container.querySelector<HTMLFormElement>('#sg-profile-form');
    profileForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const op = this._toolbarComposer.profileAction;
      if (!op) return;
      try {
        if (op === 'delete') {
          const names = store.toolbarProfileNames;
          if (names.length <= 1) return;
          const deletedName = names[0];
          this._toolbarComposer.profileAction = null;
          this._toolbarComposer.profileError = null;
          this._toolbarComposer.renamingSlotId = null;
          this._toolbarComposer.groupingSourceId = null;
          store.switchToolbarProfile(names[1], true);
          showToast(
            tr(`Deleted profile “${deletedName}”`, `پروفایل «${deletedName}» حذف شد`),
            'info'
          );
          return;
        }

        const value = profileNameInput?.value.trim() ?? '';
        if (op === 'rename') {
          store.renameToolbarProfile(value);
          this._toolbarComposer.profileAction = null;
          this._toolbarComposer.profileError = null;
          showToast(
            tr(`Renamed profile to “${store.toolbarProfileName}”`, `نام پروفایل به «${store.toolbarProfileName}» تغییر یافت`),
            'success'
          );
        } else if (op === 'clone') {
          store.cloneToolbarProfile(value);
          this._toolbarComposer.profileAction = null;
          this._toolbarComposer.profileError = null;
          showToast(
            tr(`Created profile “${store.toolbarProfileName}”`, `پروفایل «${store.toolbarProfileName}» ساخته شد`),
            'success'
          );
        }
      } catch {
        this._toolbarComposer.profileError = tr(
          'Please enter a unique non-empty profile name.',
          'لطفاً نامی یکتا و غیرخالی وارد کنید.'
        );
        this.refreshToolbarTabInPlace();
        this._container.querySelector<HTMLInputElement>('#sg-profile-name-input')?.focus();
      }
    });

    // Open the shared studio Tool Library modal from Settings '+' button
    this._container.querySelectorAll<HTMLElement>('[data-open-tool-library]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._toolbarComposer.groupingSourceId = null;
        openToolLibraryModal({
          anchor: btn,
          onChanged: () => this.refreshToolbarTabInPlace(),
        });
      });
    });

    // Drag-and-drop reordering in Active Toolbar Tools
    this.bindToolbarListDragReorder();

    // Quick-duplicate any configurable active tool row
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-duplicate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sourceId = btn.getAttribute('data-toolbar-duplicate');
        if (!sourceId) return;
        const entry = store.toolbarLayout.find((l) => l.id === sourceId);
        if (!entry) return;
        const base = store.getBuiltinToolSettings();
        const sourceColor = entry.customSlot
          ? getSlotPrimaryColor(entry.customSlot) ?? undefined
          : entry.tool === 'pen'
            ? base.penColor
            : entry.tool === 'highlighter'
              ? base.highlighterColor
              : entry.tool === 'text'
                ? base.textColor
                : entry.tool === 'sticky-note'
                  ? base.noteColor
                  : isShapeTool(entry.tool)
                    ? store.getShapeToolSettings(entry.tool).shapeColor
                    : base.shapeColor;
        const nextColor = suggestNextColorForTool(entry.tool, store.customToolbarSlots, sourceColor);
        const colorOverride: Partial<ToolSettings> = {};
        if (nextColor) {
          if (entry.tool === 'pen') colorOverride.penColor = nextColor;
          else if (entry.tool === 'highlighter') colorOverride.highlighterColor = nextColor;
          else if (entry.tool === 'text') colorOverride.textColor = nextColor;
          else if (entry.tool === 'sticky-note') colorOverride.noteColor = nextColor;
          else if (
            entry.tool === 'rectangle' ||
            entry.tool === 'ellipse' ||
            entry.tool === 'line' ||
            entry.tool === 'arrow' ||
            entry.tool === 'polygon'
          ) {
            colorOverride.shapeColor = nextColor;
          }
        }
        const created = store.addCustomToolbarSlot(entry.tool, {
          settings: {
            ...(entry.customSlot?.settings ?? {}),
            ...colorOverride,
          },
          options: entry.customSlot?.options ? { ...entry.customSlot.options } : undefined,
        });
        const shownName = getCustomSlotDisplayName(created);
        showToast(
          tr(`Added “${shownName}” to toolbar`, `ابزار «${shownName}» به نوار ابزار اضافه شد`),
          'success'
        );
      });
    });

    // Inline rename for custom toolbar slots
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-rename]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-rename');
        if (!id) return;
        this._toolbarComposer.renamingSlotId = id;
        this.refreshToolbarTabInPlace();
        const input = this._container.querySelector<HTMLInputElement>(`[data-rename-input="${id}"]`);
        if (input) {
          input.focus();
          input.select();
        }
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('[data-rename-input]').forEach((input) => {
      let committed = false;
      const commit = (save: boolean) => {
        if (committed) return;
        committed = true;
        const id = input.getAttribute('data-rename-input');
        this._toolbarComposer.renamingSlotId = null;
        if (save && id) {
          store.updateCustomToolbarSlot(id, { label: input.value.trim() });
        }
        this.refreshToolbarTabInPlace();
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commit(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          commit(false);
        }
      });
      input.addEventListener('blur', () => commit(true));
    });

    // Remove active tool from toolbar (with Undo for built-ins, tuck back for selection variants)
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-remove');
        if (!id) return;
        if (selectionIds.includes(id)) {
          if (id !== 'select') {
            store.setToolbarGroups(moveGroup(store.toolbarGroups, id, 'select', 'join', true));
          }
          return;
        }
        const slot = store.getCustomToolbarSlot(id);
        if (slot) {
          const name = getCustomSlotDisplayName(slot);
          if (this._toolbarComposer.renamingSlotId === id) {
            this._toolbarComposer.renamingSlotId = null;
          }
          store.removeCustomToolbarSlot(id);
          showToast(tr(`Removed “${name}”`, `ابزار «${name}» حذف شد`), 'info');
          return;
        }
        const profile = store.toolbarProfileName;
        if (store.activeToolbarSlotId === id || (!store.activeToolbarSlotId && store.activeTool === id)) {
          store.setActiveTool('hand');
        }
        const hidden = store.toolbarLayout.filter((l) => !l.visible).map((l) => l.id);
        store.setToolbarHidden([...hidden, id]);
        showToast(tr('Removed from toolbar', 'از نوار ابزار حذف شد'), 'info', 4500, {
          label: tr('Undo', 'برگرداندن'),
          onClick: () => {
            if (store.toolbarProfileName === profile) {
              store.setToolbarHidden(
                store.toolbarLayout.filter((t) => !t.visible && t.id !== id).map((t) => t.id)
              );
            }
          },
        });
      });
    });

    // Edit an existing custom preset's visual settings & label in the config modal
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-edit');
        if (!id) return;
        const slot = store.getCustomToolbarSlot(id);
        if (!slot) return;
        this._toolbarComposer.groupingSourceId = null;
        openCustomToolConfigModal(
          slot.tool,
          {
            onConfirm: ({ label, settings, options }) => {
              store.updateCustomToolbarSlot(id, {
                label,
                settings,
                ...(options ? { options } : {}),
              });
              const updated = store.getCustomToolbarSlot(id);
              const shownName = updated ? getCustomSlotDisplayName(updated) : label;
              showToast(
                tr(`Updated “${shownName}”`, `تنظیمات «${shownName}» ذخیره شد`),
                'success'
              );
              this.refreshToolbarTabInPlace();
            },
          },
          {
            label: slot.label,
            settings: slot.settings,
            options: slot.options,
            confirmLabel: tr('Save Changes', 'ذخیره تغییرات'),
          }
        );
      });
    });

    // Click-to-group inline picker for active toolbar rows
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-group-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sourceId = btn.getAttribute('data-toolbar-group-toggle');
        if (!sourceId) return;
        this._toolbarComposer.renamingSlotId = null;
        this._toolbarComposer.groupingSourceId =
          this._toolbarComposer.groupingSourceId === sourceId ? null : sourceId;
        this.refreshToolbarTabInPlace();
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-toolbar-group-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._toolbarComposer.groupingSourceId = null;
        this.refreshToolbarTabInPlace();
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-toolbar-group-into]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-toolbar-group-into');
        const sourceId =
          btn.getAttribute('data-toolbar-group-source') || this._toolbarComposer.groupingSourceId;
        if (!sourceId || !targetId || sourceId === targetId) return;
        this._toolbarComposer.groupingSourceId = null;
        store.setToolbarGroups(moveGroup(store.toolbarGroups, sourceId, targetId, 'join'));
        showToast(tr('Tools grouped together', 'ابزارها در یک گروه قرار گرفتند'), 'success');
      });
    });

    // Remove an entire stacked group from the toolbar
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-remove-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const leadId = btn.getAttribute('data-toolbar-remove-group');
        if (!leadId) return;
        const [, ...rest] = store.toolbarGroups;
        const group = rest.find((g) => g[0] === leadId);
        if (!group || group.length === 0) return;

        if (this._toolbarComposer.groupingSourceId === leadId) {
          this._toolbarComposer.groupingSourceId = null;
        }

        const builtinsToHide: string[] = [];
        for (const memberId of [...group]) {
          if (selectionIds.includes(memberId)) {
            if (memberId !== 'select') {
              store.setToolbarGroups(moveGroup(store.toolbarGroups, memberId, 'select', 'join', true));
            }
            continue;
          }
          if (store.getCustomToolbarSlot(memberId)) {
            if (this._toolbarComposer.renamingSlotId === memberId) {
              this._toolbarComposer.renamingSlotId = null;
            }
            store.removeCustomToolbarSlot(memberId);
          } else {
            builtinsToHide.push(memberId);
          }
        }

        if (builtinsToHide.length > 0) {
          const activeSlot = store.activeToolbarSlotId || store.activeTool;
          if (builtinsToHide.includes(activeSlot)) {
            store.setActiveTool('hand');
          }
          const hidden = store.toolbarLayout.filter((l) => !l.visible).map((l) => l.id);
          store.setToolbarHidden([...new Set([...hidden, ...builtinsToHide])]);
        }

        showToast(tr('Removed group from toolbar', 'گروه از نوار ابزار حذف شد'), 'info');
      });
    });

    // Detach a single tool from a stacked group (or from Select stack)
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-detach]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const memberId = btn.getAttribute('data-toolbar-detach');
        if (!memberId) return;
        this._toolbarComposer.groupingSourceId = null;
        const [nav, ...rest] = store.toolbarGroups;
        if (nav.includes(memberId)) {
          if (memberId === 'select') return;
          store.setToolbarGroups([nav.filter((id) => id !== memberId), [memberId], ...rest]);
          return;
        }
        const idx = rest.findIndex((g) => g.includes(memberId));
        if (idx === -1 || rest[idx].length <= 1) return;
        const nextRest = [...rest];
        nextRest.splice(idx, 1, rest[idx].filter((id) => id !== memberId), [memberId]);
        store.setToolbarGroups([nav, ...nextRest]);
      });
    });

    // Ungroup an entire stack back into individual tools
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-ungroup]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const leadId = btn.getAttribute('data-toolbar-ungroup');
        if (!leadId) return;
        this._toolbarComposer.groupingSourceId = null;
        const [nav, ...rest] = store.toolbarGroups;
        const idx = rest.findIndex((g) => g[0] === leadId);
        if (idx === -1 || rest[idx].length <= 1) return;
        const nextRest = [...rest];
        nextRest.splice(idx, 1, ...rest[idx].map((id) => [id]));
        store.setToolbarGroups([nav, ...nextRest]);
      });
    });

    // Hidden Custom Presets drawer (state-preserved, never collapses on toggle)
    this._container.querySelector<HTMLElement>('[data-toggle-hidden-presets]')?.addEventListener('click', () => {
      this._toolbarComposer.hiddenPresetsOpen = !this._toolbarComposer.hiddenPresetsOpen;
      this.refreshToolbarTabInPlace();
    });

    this._container.querySelectorAll<HTMLElement>('[data-toolbar-restore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-restore');
        if (!id) return;
        store.appendToolbarTool(id);
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-toolbar-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-delete');
        if (!id) return;
        const slot = store.getCustomToolbarSlot(id);
        const name = slot ? getCustomSlotDisplayName(slot) : '';
        if (this._toolbarComposer.renamingSlotId === id) {
          this._toolbarComposer.renamingSlotId = null;
        }
        store.removeCustomToolbarSlot(id);
        if (name) {
          showToast(tr(`Removed “${name}”`, `ابزار «${name}» حذف شد`), 'info');
        }
      });
    });

    // Active toolbar groups reorder up/down
    const moveToolbarGroup = (leadId: string, dir: -1 | 1) => {
      const [nav, ...rest] = store.toolbarGroups;
      const idx = rest.findIndex((g) => g[0] === leadId);
      const swapWith = idx + dir;
      if (idx === -1 || swapWith < 0 || swapWith >= rest.length) return;
      const nextRest = [...rest];
      [nextRest[idx], nextRest[swapWith]] = [nextRest[swapWith], nextRest[idx]];
      store.setToolbarGroups([nav, ...nextRest]);
    };
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-up]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-up');
        if (id) moveToolbarGroup(id, -1);
      });
    });
    this._container.querySelectorAll<HTMLElement>('[data-toolbar-down]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-toolbar-down');
        if (id) moveToolbarGroup(id, 1);
      });
    });
    this._container.querySelector('#toolbar-layout-reset-btn')?.addEventListener('click', () => {
      this._toolbarComposer.renamingSlotId = null;
      this._toolbarComposer.groupingSourceId = null;
      store.resetToolbarLayout();
      showToast(tr('Profile reset to Hand and Select', 'پروفایل به حالت پایه بازنشانی شد'), 'success');
    });

    // Toolbar dock edge diagrams
    this._container.querySelectorAll<HTMLElement>('[data-set-dock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dock = btn.getAttribute('data-set-dock') as AppSettings['toolbarDock'] | null;
        if (dock === 'top' || dock === 'bottom' || dock === 'left' || dock === 'right') {
          store.updateAppSettings({ toolbarDock: dock });
          requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
        }
      });
    });

    const toolbarEdgeBarToggle = this._container.querySelector<HTMLInputElement>('#toolbar-edge-bar-toggle');
    toolbarEdgeBarToggle?.addEventListener('change', () => {
      store.updateAppSettings({ toolbarEdgeBar: toolbarEdgeBarToggle.checked });
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    });

    // Tool popover click trigger (double-click vs single-click)
    this._container.querySelectorAll<HTMLElement>('[data-set-popover-trigger]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const trigger = btn.getAttribute('data-set-popover-trigger') as AppSettings['toolbarPopoverTrigger'] | null;
        if (trigger === 'double-click' || trigger === 'single-click') {
          store.updateAppSettings({ toolbarPopoverTrigger: trigger });
        }
      });
    });

    // Pen & Input switches
    const pressureToggle = this._container.querySelector<HTMLInputElement>('#highlighter-pressure-toggle');
    pressureToggle?.addEventListener('change', () => {
      store.updateToolSettings({ highlighterPressureEnabled: pressureToggle.checked });
    });

    const mousePressureToggle = this._container.querySelector<HTMLInputElement>('#mouse-pressure-toggle');
    mousePressureToggle?.addEventListener('change', () => {
      store.updateToolSettings({ mousePressureSimulation: mousePressureToggle.checked });
    });

    this._container.querySelectorAll<HTMLElement>('[data-set-curve]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const curve = btn.getAttribute('data-set-curve') as 'linear' | 'soft' | 'firm' | 'exponential' | null;
        if (curve) store.updateToolSettings({ pressureCurve: curve });
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-set-pressure-strength]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const strength = btn.getAttribute('data-set-pressure-strength') as 'light' | 'balanced' | 'strong' | null;
        if (strength) store.updateToolSettings({ pressureStrength: strength });
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-set-smoothing]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const smoothing = btn.getAttribute('data-set-smoothing') as 'none' | 'subtle' | 'medium' | 'high' | null;
        if (smoothing) store.updateToolSettings({ strokeSmoothing: smoothing });
      });
    });

    const touchPanToggle = this._container.querySelector<HTMLInputElement>('#touch-pan-toggle');
    touchPanToggle?.addEventListener('change', () => {
      store.updateToolSettings({ touchPanEnabled: touchPanToggle.checked });
    });

    const palmToggle = this._container.querySelector<HTMLInputElement>('#palm-toggle');
    palmToggle?.addEventListener('change', () => {
      store.updateToolSettings({ palmRejectionEnabled: palmToggle.checked });
    });

    const invertedEraserToggle = this._container.querySelector<HTMLInputElement>('#inverted-eraser-toggle');
    invertedEraserToggle?.addEventListener('change', () => {
      store.updateToolSettings({ stylusInvertedEraserEnabled: invertedEraserToggle.checked });
    });

    this._container.querySelectorAll<HTMLElement>('[data-set-spacebar]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-set-spacebar') as 'toggle-pan' | 'hold-hand' | null;
        if (mode === 'toggle-pan' || mode === 'hold-hand') {
          store.updateToolSettings({ spacebarBehavior: mode });
        }
      });
    });

    // Viewer & Reading: OS Default PDF Opener
    const setDefaultPdfBtn = this._container.querySelector<HTMLButtonElement>('#set-default-pdf-btn');
    const defaultPdfStatus = this._container.querySelector<HTMLElement>('#default-pdf-status');
    setDefaultPdfBtn?.addEventListener('click', async () => {
      if (setDefaultPdfBtn.disabled) return;
      setDefaultPdfBtn.disabled = true;
      if (defaultPdfStatus) {
        defaultPdfStatus.className = 'about-update-status is-visible';
        defaultPdfStatus.textContent = tr('Configuring system PDF association…', 'در حال ثبت ودیتور به‌عنوان برنامه پیش‌فرض PDF…');
      }
      try {
        const res = await nativeSetDefaultPdfOpener();
        if (res.ok && res.os === 'linux') {
          const msg = tr(
            'veditor is now registered as your default PDF opener on Linux (with app icon & Open With entry).',
            'ودیتور همراه با آیکون و ورودی Open With به‌عنوان برنامه پیش‌فرض PDF در لینوکس ثبت شد.'
          );
          if (defaultPdfStatus) {
            defaultPdfStatus.className = 'about-update-status is-visible is-up-to-date';
            defaultPdfStatus.textContent = msg;
          }
          showToast(msg, 'success');
        } else if (res.ok && res.os === 'windows') {
          const msg = tr(
            'veditor is registered for .pdf files. Select veditor in Windows Default Apps to finalize.',
            'ودیتور برای فایل‌های PDF ثبت شد؛ برای تأیید نهایی در صفحه بازشده ویندوز، veditor را انتخاب کنید.'
          );
          if (defaultPdfStatus) {
            defaultPdfStatus.className = 'about-update-status is-visible is-up-to-date';
            defaultPdfStatus.textContent = msg;
          }
          showToast(msg, 'info');
        } else if (res.os === 'web') {
          const msg = tr(
            'Default PDF registration requires the veditor desktop app (Linux or Windows).',
            'تنظیم برنامه پیش‌فرض سیستم‌عامل در نسخه دسکتاپ ودیتور (لینوکس یا ویندوز) فعال است.'
          );
          if (defaultPdfStatus) {
            defaultPdfStatus.className = 'about-update-status is-visible';
            defaultPdfStatus.textContent = msg;
          }
          showToast(msg, 'info');
        } else {
          const msg = res.message || tr('Could not update system PDF association.', 'تغییر برنامه پیش‌فرض PDF با خطا مواجه شد.');
          if (defaultPdfStatus) {
            defaultPdfStatus.className = 'about-update-status is-visible is-error';
            defaultPdfStatus.textContent = msg;
          }
          showToast(msg, 'error');
        }
      } catch {
        const msg = tr('Could not update system PDF association.', 'تغییر برنامه پیش‌فرض PDF با خطا مواجه شد.');
        if (defaultPdfStatus) {
          defaultPdfStatus.className = 'about-update-status is-visible is-error';
          defaultPdfStatus.textContent = msg;
        }
        showToast(msg, 'error');
      } finally {
        setDefaultPdfBtn.disabled = false;
      }
    });

    // Viewer & Reading visual controls
    this._container.querySelectorAll<HTMLElement>('[data-set-view-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-set-view-mode') as AppSettings['defaultViewMode'] | null;
        if (mode) {
          store.updateAppSettings({ defaultViewMode: mode });
          store.setViewMode(mode);
        }
      });
    });

    this._container.querySelectorAll<HTMLElement>('[data-set-zoom-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-set-zoom-preset') as AppSettings['defaultZoomMode'] | null;
        if (!val) return;
        store.updateAppSettings({ defaultZoomMode: val });
        if (val === 'fitWidth') viewportManager.fitToWidth();
        else if (val === 'fitPage') viewportManager.fitToPage();
        else if (val === '100%') store.setZoom(1.0);
        else if (val === '125%') store.setZoom(1.25);
        else if (val === '150%') store.setZoom(1.5);
      });
    });

    const shadowsToggle = this._container.querySelector<HTMLInputElement>('#shadows-toggle');
    shadowsToggle?.addEventListener('change', () => {
      store.updateAppSettings({ showPageShadows: shadowsToggle.checked });
    });

    const smoothScrollToggle = this._container.querySelector<HTMLInputElement>('#smooth-scroll-toggle');
    smoothScrollToggle?.addEventListener('change', () => {
      store.updateAppSettings({ smoothScroll: smoothScrollToggle.checked });
    });

    this._container.querySelectorAll<HTMLInputElement>('[data-fullscreen-autohide-toggle]').forEach((toggle) => {
      toggle.addEventListener('change', () => {
        store.updateAppSettings({ autoHideHeaderInFullscreen: toggle.checked });
      });
    });

    // Performance DPI + presets
    const targetDpiInput = this._container.querySelector<HTMLInputElement>('#target-dpi-input');
    let dpiDebounce: number | null = null;
    const commitTargetDpi = () => {
      if (!targetDpiInput) return;
      if (dpiDebounce !== null) {
        window.clearTimeout(dpiDebounce);
        dpiDebounce = null;
      }
      const raw = parseInt(targetDpiInput.value, 10);
      const dpi = Number.isFinite(raw) ? Math.max(72, Math.min(600, raw)) : 150;
      targetDpiInput.value = String(dpi);
      store.updateAppSettings({ targetDPI: dpi });
      viewportManager.updateLayout(true);
    };
    targetDpiInput?.addEventListener('input', () => {
      if (dpiDebounce !== null) window.clearTimeout(dpiDebounce);
      dpiDebounce = window.setTimeout(() => {
        dpiDebounce = null;
        commitTargetDpi();
      }, 350);
    });
    targetDpiInput?.addEventListener('change', commitTargetDpi);
    targetDpiInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitTargetDpi();
      }
    });
    this._container.querySelectorAll<HTMLElement>('[data-dpi-preset]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const dpi = parseInt(chip.dataset.dpiPreset || '', 10);
        if (!Number.isFinite(dpi) || !targetDpiInput) return;
        targetDpiInput.value = String(dpi);
        commitTargetDpi();
      });
    });

    // Performance preload buffer cards
    this._container.querySelectorAll<HTMLElement>('[data-set-preload]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pages = parseInt(btn.getAttribute('data-set-preload') || '', 10);
        if (Number.isFinite(pages)) {
          store.updateAppSettings({ maxRenderBufferPages: pages });
          viewportManager.handleScroll(true);
        }
      });
    });

    // Flush cache
    this._container.querySelector('#flush-cache-btn')?.addEventListener('click', () => {
      pdfEngine.destroy();
      viewportManager.updateLayout(true);
      showToast(tr('Render caches flushed and memory reclaimed!', 'کش رندر پاک‌سازی و حافظه آزاد شد!'), 'success');
    });

    // AutoRecover crash protection controls
    const autoRecoverToggle = this._container.querySelector<HTMLInputElement>('#autorecover-enabled-toggle');
    autoRecoverToggle?.addEventListener('change', () => {
      store.updateAppSettings({ autoRecoverEnabled: autoRecoverToggle.checked });
    });

    const autoRecoverInput = this._container.querySelector<HTMLInputElement>('#autorecover-interval-input');
    const commitAutoRecoverInterval = () => {
      if (!autoRecoverInput) return;
      const mins = clampAutoRecoverIntervalMinutes(autoRecoverInput.value);
      autoRecoverInput.value = String(mins);
      store.updateAppSettings({ autoRecoverIntervalMinutes: mins });
    };
    autoRecoverInput?.addEventListener('change', commitAutoRecoverInterval);
    autoRecoverInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitAutoRecoverInterval();
      }
    });
    this._container.querySelectorAll<HTMLElement>('[data-autorecover-preset]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const mins = clampAutoRecoverIntervalMinutes(chip.dataset.autorecoverPreset);
        if (autoRecoverInput) autoRecoverInput.value = String(mins);
        store.updateAppSettings({ autoRecoverIntervalMinutes: mins });
      });
    });

    // Reset preferences
    this._container.querySelector('#reset-settings-btn')?.addEventListener('click', async () => {
      const ok = await nativeConfirm(
        tr(
          'Reset all application preferences to default values?',
          'آیا تمام تنظیمات برنامه به مقادیر پیش‌فرض بازگردانده شوند؟'
        )
      );
      if (ok) {
        store.resetSettingsToDefault();
        showToast(tr('Settings reset to defaults', 'تنظیمات به حالت پیش‌فرض بازگشت'), 'success');
      }
    });

    // Clear local storage
    this._container.querySelector('#clear-local-db-btn')?.addEventListener('click', async () => {
      const ok = await nativeConfirm(
        tr(
          'Clear all recent documents, cached annotations, and offline database storage? This cannot be undone.',
          'آیا تمام لیست فایل‌های اخیر و حافظه پنهان یادداشت‌ها پاک شود؟ این عمل قابل بازگشت نیست.'
        )
      );
      if (ok) {
        await clearAllStorage();
        store.resetSettingsToDefault();
        showToast(
          tr('All offline document caches and settings have been cleared!', 'تمامی حافظه‌های پنهان و تنظیمات پاک شدند!'),
          'success'
        );
        window.location.reload();
      }
    });

    // Language specimen cards
    this._container.querySelectorAll<HTMLElement>('[data-set-lang]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lang = btn.getAttribute('data-set-lang') as LanguageMode | null;
        if (lang) store.updateAppSettings({ language: lang });
      });
    });

    // About shortcuts button
    this._container.querySelector('#about-shortcuts-btn')?.addEventListener('click', () => {
      store.setSettingsModalOpen(false);
      store.setShortcutsModalOpen(true);
    });

    // About runtime version + copy
    const versionEl = this._container.querySelector('#about-version-text');
    const copyVersionBtn = this._container.querySelector<HTMLButtonElement>('#about-copy-version-btn');
    let resolvedVersion = '';
    const platformLabel = isDesktop()
      ? tr('Desktop App', 'نسخه دسکتاپ')
      : tr('Preview', 'پیش‌نمایش');
    if (versionEl) {
      void getAppVersion().then((version) => {
        resolvedVersion = version.replace(/^v/i, '').trim();
        versionEl.textContent = `v${resolvedVersion}`;
      });
    }
    copyVersionBtn?.addEventListener('click', async () => {
      const ver = resolvedVersion || (await getAppVersion()).replace(/^v/i, '').trim();
      const summary = `veditor v${ver} (${platformLabel})`;
      try {
        await navigator.clipboard.writeText(summary);
      } catch (_) {
        const ta = document.createElement('textarea');
        ta.value = summary;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
        } catch (_) {}
        ta.remove();
      }
      copyVersionBtn.classList.add('is-copied');
      copyVersionBtn.innerHTML = getIconSvg('check', 12);
      showToast(tr(`Copied ${summary}`, `مشخصات نسخه کپی شد: v${ver}`), 'success');
      window.setTimeout(() => {
        if (copyVersionBtn.isConnected) {
          copyVersionBtn.classList.remove('is-copied');
          copyVersionBtn.innerHTML = getIconSvg('copy', 12);
        }
      }, 1600);
    });

    // About startup auto-update check switch (offline mode toggle)
    const autoUpdateToggle = this._container.querySelector<HTMLInputElement>('#auto-update-check-toggle');
    autoUpdateToggle?.addEventListener('change', () => {
      store.updateAppSettings({ checkUpdatesOnStartup: autoUpdateToggle.checked });
    });

    // About manual update checker
    const checkUpdatesBtn = this._container.querySelector<HTMLButtonElement>('#check-updates-btn');
    const updateStatusBox = this._container.querySelector<HTMLElement>('#update-status-box');
    const renderAvailableState = (result: ReleaseCheckResult) => {
      if (!updateStatusBox || !updateStatusBox.isConnected) return;
      updateStatusBox.className = 'about-update-status is-visible is-update-available';
      updateStatusBox.innerHTML = `
        <span>${tr(`New version available: v${escapeHtml(result.latestVersion)}`, `نسخه جدید منتشر شده است: v${escapeHtml(result.latestVersion)}`)}</span>
        <button type="button" class="about-update-download-link" id="settings-update-now-btn" style="background:var(--accent-color,#4f46e5);color:#fff;border:none;border-radius:4px;padding:4px 10px;cursor:pointer;font-weight:500;">
          <span>${tr('Update Now', 'بروزرسانی')}</span>
        </button>
      `;
      updateStatusBox.querySelector('#settings-update-now-btn')?.addEventListener('click', () => {
        startDownloadFlow(result);
      });
    };

    const renderUpdaterProgress = (result: ReleaseCheckResult, info: UpdateProgressInfo) => {
      if (!updateStatusBox || !updateStatusBox.isConnected) return;
      if (info.state === 'idle') {
        renderAvailableState(result);
        return;
      }
      if (info.state === 'restarting') {
        updateStatusBox.className = 'about-update-status is-visible is-up-to-date';
        updateStatusBox.textContent = `${info.statusText || tr('Installer launched.', 'نصب‌کننده اجرا شد.')} (100%)`;
        return;
      }
      if (
        info.state === 'downloading' ||
        info.state === 'verifying' ||
        info.state === 'applying'
      ) {
        updateStatusBox.className = 'about-update-status is-visible';
        const pct = Math.max(0, Math.min(100, Math.round(info.percent)));
        updateStatusBox.innerHTML = `
          <span>${escapeHtml(info.statusText || tr('Downloading update…', 'در حال دانلود بروزرسانی…'))} (${pct}%)</span>
          <button type="button" class="about-update-download-link" id="settings-update-cancel-btn" style="border:none;background:transparent;cursor:pointer;text-decoration:underline;">
            ${tr('Cancel', 'لغو')}
          </button>
        `;
        updateStatusBox.querySelector('#settings-update-cancel-btn')?.addEventListener('click', () => {
          this._updaterUnsubscribe?.();
          this._updaterUnsubscribe = null;
          autoUpdaterController.reset();
          renderAvailableState(result);
        });
        return;
      }
      if (info.state === 'error') {
        updateStatusBox.className = 'about-update-status is-visible is-error';
        const safeErr = escapeHtml(
          info.errorMsg || tr('Could not connect to GitHub servers.', 'امکان اتصال به سرورهای گیت‌هاب وجود نداشت.')
        );
        updateStatusBox.innerHTML = `
          <span>${safeErr}</span>
          <button type="button" class="about-update-download-link" id="settings-update-retry-btn" style="background:var(--accent-color,#4f46e5);color:#fff;border:none;border-radius:4px;padding:3px 9px;cursor:pointer;font-weight:500;">
            ${tr('Retry', 'تلاش مجدد')}
          </button>
          <button type="button" class="about-update-download-link" id="settings-update-manual-btn" style="background:transparent;border:none;cursor:pointer;">
            <span>${tr('Open Releases Page', 'مشاهده صفحه نسخه‌ها')}</span>
            ${getIconSvg('externalLink', 12)}
          </button>
        `;
        updateStatusBox.querySelector('#settings-update-retry-btn')?.addEventListener('click', () => {
          void autoUpdaterController.startUpdate(result);
        });
        updateStatusBox.querySelector('#settings-update-manual-btn')?.addEventListener('click', () => {
          void openExternalUrl(result.releaseUrl || GITHUB_RELEASES_PAGE_URL);
        });
      }
    };

    const startDownloadFlow = (result: ReleaseCheckResult) => {
      this._updaterUnsubscribe?.();
      this._updaterUnsubscribe = autoUpdaterController.subscribe((info) => {
        renderUpdaterProgress(result, info);
      });
      void autoUpdaterController.startUpdate(result);
    };

    checkUpdatesBtn?.addEventListener('click', async () => {
      if (!updateStatusBox || checkUpdatesBtn.disabled) return;
      this._updaterUnsubscribe?.();
      this._updaterUnsubscribe = null;
      checkUpdatesBtn.disabled = true;
      checkUpdatesBtn.classList.add('is-checking');
      updateStatusBox.className = 'about-update-status is-visible';
      updateStatusBox.textContent = tr('Checking GitHub releases…', 'در حال بررسی آخرین نسخه در گیت‌هاب…');

      try {
        const result = await checkLatestGitHubRelease({ timeoutMs: 5000 });
        if (!updateStatusBox.isConnected) return;

        if (result.isUpdateAvailable) {
          renderAvailableState(result);
        } else {
          updateStatusBox.className = 'about-update-status is-visible is-up-to-date';
          updateStatusBox.textContent = tr(
            `You are running the latest version (v${result.currentVersion}).`,
            `شما از آخرین نسخه برنامه (v${result.currentVersion}) استفاده می‌کنید.`
          );
        }
      } catch (err) {
        if (!updateStatusBox.isConnected) return;
        updateStatusBox.className = 'about-update-status is-visible is-error';
        const reason =
          err instanceof Error && /timed?\s*out/i.test(err.message)
            ? tr('Could not connect to GitHub servers (timed out).', 'اتصال به سرورهای گیت‌هاب برقرار نشد (زمان اتصال به پایان رسید).')
            : tr('Could not reach GitHub Releases.', 'امکان ارتباط با گیت‌هاب وجود نداشت.');
        updateStatusBox.innerHTML = `
          <span>${escapeHtml(reason)}</span>
          <button type="button" class="about-update-download-link" id="settings-open-releases-btn" style="background:transparent;border:none;cursor:pointer;">
            <span>${tr('Open Releases Page', 'مشاهده صفحه نسخه‌ها')}</span>
            ${getIconSvg('externalLink', 12)}
          </button>
        `;
        updateStatusBox.querySelector('#settings-open-releases-btn')?.addEventListener('click', () => {
          void openExternalUrl('https://github.com/v3ndettaaa/veditor/releases');
        });
      } finally {
        checkUpdatesBtn.disabled = false;
        checkUpdatesBtn.classList.remove('is-checking');
      }
    });

    // Keyboard shortcut rebinding
    const refreshShortcutsPane = (conflictMsg = '') => {
      this._activeRebindCleanup?.();
      this._activeRebindCleanup = null;
      const content = this._container.querySelector('.settings-content');
      if (content) {
        const scroll = content.scrollTop;
        content.innerHTML = this.renderCurrentTab();
        this.bindContentEvents();
        content.scrollTop = scroll;
        const hint = this._container.querySelector<HTMLElement>('#shortcut-conflict');
        if (hint && conflictMsg) {
          hint.innerHTML = `${getIconSvg('info', 14)}<span>${conflictMsg}</span>`;
          hint.classList.add('is-visible');
        }
      }
    };

    this._container.querySelectorAll<HTMLElement>('[data-rebind]').forEach((row) => {
      const bound = row.dataset.rebind as ShortcutAction;
      if (shortcutManager.all()[bound]) {
        const wrap = document.createElement('div');
        wrap.className = 'sc-binding';
        row.replaceWith(wrap);
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'sc-clear';
        clear.title = tr('Clear shortcut', 'پاک کردن میانبر');
        clear.setAttribute('aria-label', clear.title + ' · ' + getShortcutActionLabel(bound, store.appSettings.language));
        clear.innerHTML = getIconSvg('close', 13);
        clear.addEventListener('click', () => {
          shortcutManager.set(bound, '');
          refreshShortcutsPane();
        });
        wrap.append(row, clear);
      }
      row.addEventListener('click', () => {
        const action = row.getAttribute('data-rebind') as ShortcutAction | null;
        if (!action) return;

        this._activeRebindCleanup?.();
        this._activeRebindCleanup = null;
        this._container.querySelectorAll('.sc-row.is-listening').forEach((el) => {
          el.classList.remove('is-listening');
        });

        row.classList.add('is-listening');
        const kbd = row.querySelector<HTMLElement>('.sc-keycap');
        const prevText = kbd?.textContent ?? '';
        if (kbd) kbd.textContent = tr('Press key…', 'کلیدی بزنید…');

        const conflictHint = this._container.querySelector<HTMLElement>('#shortcut-conflict');
        if (conflictHint) {
          conflictHint.innerHTML = '';
          conflictHint.classList.remove('is-visible');
        }

        const detach = () => {
          window.removeEventListener('keydown', onKey, true);
          row.classList.remove('is-listening');
          if (kbd && kbd.textContent === tr('Press key…', 'کلیدی بزنید…')) {
            kbd.textContent = prevText;
          }
        };

        const onKey = (e: KeyboardEvent) => {
          e.preventDefault();
          e.stopPropagation();
          if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
          detach();
          this._activeRebindCleanup = null;

          if (e.key === 'Escape') {
            refreshShortcutsPane();
            return;
          }

          if (e.key === 'Backspace' || e.key === 'Delete') {
            shortcutManager.set(action, '');
            refreshShortcutsPane();
            return;
          }

          if (!isToolSlotAction(action)) {
            const combo = shortcutComboFromEvent(e);
            if (!combo) {
              refreshShortcutsPane();
              return;
            }
            const conflict = shortcutManager.set(action, combo);
            if (conflict) {
              const keyLabel = formatShortcutKeyLabel(combo);
              const conflictLabel = getShortcutActionLabel(conflict, store.appSettings.language);
              refreshShortcutsPane(
                tr(
                  `“${keyLabel}” is already assigned to ${conflictLabel}.`,
                  `کلید «${keyLabel}» قبلاً برای «${conflictLabel}» ثبت شده است.`
                )
              );
              return;
            }
            refreshShortcutsPane();
            return;
          }

          if (e.ctrlKey || e.metaKey || e.altKey) {
            refreshShortcutsPane(
              tr(
                'Tool shortcuts must be a single key without Ctrl, Alt, or Cmd.',
                'میانبر ابزارها باید یک کلید تکی بدون Ctrl، Alt یا Cmd باشد.'
              )
            );
            return;
          }

          const conflict = shortcutManager.set(action, shortcutComboFromEvent(e).replace(/^shift\+/, ''));
          if (conflict) {
            const keyLabel = formatShortcutKeyLabel(e.key === ' ' ? 'space' : e.key);
            const conflictLabel = getShortcutActionLabel(conflict, store.appSettings.language);
            refreshShortcutsPane(
              tr(
                `“${keyLabel}” is already assigned to ${conflictLabel}.`,
                `کلید «${keyLabel}» قبلاً برای ابزار «${conflictLabel}» ثبت شده است.`
              )
            );
            return;
          }
          refreshShortcutsPane();
        };

        this._activeRebindCleanup = detach;
        window.addEventListener('keydown', onKey, true);
      });
    });

    this._container.querySelector('#shortcuts-reset-btn')?.addEventListener('click', () => {
      shortcutManager.reset();
      refreshShortcutsPane();
      showToast(tr('Keyboard shortcuts reset to defaults', 'کلیدهای میانبر بازنشانی شدند'), 'success');
    });
  }

  /**
   * Smooth pointer-based drag-and-drop reordering for Settings → Toolbar → Visible Tools & Order.
   * Supports dragging any row up or down to any slot with a live drop indicator and edge auto-scroll.
   */
  private bindToolbarListDragReorder(): void {
    this._dragCleanup?.();
    this._dragCleanup = null;

    const listEl = this._container.querySelector<HTMLElement>('#toolbar-list');
    if (!listEl) return;

    const scrollContainer = this._container.querySelector<HTMLElement>('.settings-content');
    let activeAbort: (() => void) | null = null;

    const onPointerDown = (downEvent: PointerEvent) => {
      if (downEvent.button !== 0) return;
      const rawTarget = downEvent.target as HTMLElement | null;
      if (!rawTarget) return;

      // Ignore clicks on interactive controls inside the row (buttons, switches, inline rename input).
      if (rawTarget.closest('button, input, label, select, textarea, a, .sg-tool-actions, .setting-switch')) {
        return;
      }

      const sourceRow = rawTarget.closest<HTMLElement>('.sg-tool-row[data-toolbar-row]');
      if (!sourceRow || !listEl.contains(sourceRow)) return;
      if (sourceRow.querySelector('[data-rename-input]')) return;

      const draggedId = sourceRow.getAttribute('data-toolbar-row');
      if (!draggedId) return;

      const pointerId = downEvent.pointerId;
      const startX = downEvent.clientX;
      const startY = downEvent.clientY;
      const sourceRect = sourceRow.getBoundingClientRect();
      const offsetY = startY - sourceRect.top;

      let dragging = false;
      let ghost: HTMLElement | null = null;
      let indicator: HTMLElement | null = null;
      let targetIndex = -1;
      let mergeTargetId: string | null = null;
      let lastClientY = startY;
      let autoScrollRaf = 0;

      const otherRows = Array.from(
        listEl.querySelectorAll<HTMLElement>('.sg-tool-row[data-toolbar-row]')
      ).filter((r) => r !== sourceRow);

      const clearMergeHighlight = () => {
        otherRows.forEach((r) => r.classList.remove('is-merge-target'));
        ghost?.classList.remove('is-merging');
      };

      const updateDropPosition = (clientY: number) => {
        if (!indicator || otherRows.length === 0) return;

        // Check center band of any row first: dropping on the center merges into a stack
        let foundMergeRow: HTMLElement | null = null;
        for (const row of otherRows) {
          const rect = row.getBoundingClientRect();
          if (clientY >= rect.top && clientY <= rect.bottom) {
            const ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
            if (ratio >= 0.26 && ratio <= 0.74) {
              foundMergeRow = row;
            }
            break;
          }
        }

        if (foundMergeRow) {
          mergeTargetId = foundMergeRow.getAttribute('data-toolbar-row');
          targetIndex = -1;
          otherRows.forEach((r) => r.classList.toggle('is-merge-target', r === foundMergeRow));
          ghost?.classList.add('is-merging');
          indicator.style.opacity = '0';
          return;
        }

        mergeTargetId = null;
        clearMergeHighlight();
        indicator.style.opacity = '1';

        let nextIdx = otherRows.length;
        let indicatorTop = 0;

        for (let i = 0; i < otherRows.length; i++) {
          const row = otherRows[i];
          const rect = row.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          if (clientY < midY) {
            nextIdx = i;
            indicatorTop = row.offsetTop;
            break;
          }
        }

        if (nextIdx === otherRows.length) {
          const last = otherRows[otherRows.length - 1];
          indicatorTop = last.offsetTop + last.offsetHeight;
        }

        targetIndex = nextIdx;
        indicator.style.transform = `translate3d(0, ${Math.max(0, indicatorTop - 1)}px, 0)`;
      };

      const updateGhostPosition = (clientY: number) => {
        if (!ghost) return;
        const clampedY = Math.max(8, Math.min(window.innerHeight - sourceRect.height - 8, clientY - offsetY));
        ghost.style.transform = `translate3d(${Math.round(sourceRect.left)}px, ${Math.round(clampedY)}px, 0)`;
      };

      const tickAutoScroll = () => {
        autoScrollRaf = 0;
        if (!dragging || !scrollContainer) return;
        const box = scrollContainer.getBoundingClientRect();
        const edgeZone = 52;
        let delta = 0;
        if (lastClientY < box.top + edgeZone) {
          const ratio = Math.max(0, (box.top + edgeZone - lastClientY) / edgeZone);
          delta = -Math.ceil(4 + ratio * 12);
        } else if (lastClientY > box.bottom - edgeZone) {
          const ratio = Math.max(0, (lastClientY - (box.bottom - edgeZone)) / edgeZone);
          delta = Math.ceil(4 + ratio * 12);
        }
        if (delta !== 0) {
          const prevTop = scrollContainer.scrollTop;
          scrollContainer.scrollTop += delta;
          if (scrollContainer.scrollTop !== prevTop) {
            updateDropPosition(lastClientY);
          }
          autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
        }
      };

      const startDrag = (clientY: number) => {
        dragging = true;
        document.body.classList.add('is-toolbar-reordering');
        listEl.classList.add('is-dragging');
        sourceRow.classList.add('is-drag-source');

        ghost = sourceRow.cloneNode(true) as HTMLElement;
        ghost.classList.remove('is-drag-source');
        ghost.classList.add('sg-tool-row-ghost');
        ghost.style.width = `${Math.round(sourceRect.width)}px`;
        ghost.style.height = `${Math.round(sourceRect.height)}px`;
        ghost.setAttribute('aria-hidden', 'true');
        document.body.appendChild(ghost);

        indicator = document.createElement('div');
        indicator.className = 'sg-drop-indicator';
        indicator.setAttribute('aria-hidden', 'true');
        listEl.appendChild(indicator);

        updateGhostPosition(clientY);
        updateDropPosition(clientY);
      };

      const finish = (commit: boolean) => {
        if (autoScrollRaf) {
          window.cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = 0;
        }
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('pointerup', onPointerUp, true);
        window.removeEventListener('pointercancel', onPointerCancel, true);
        window.removeEventListener('keydown', onDragEsc, true);
        activeAbort = null;

        document.body.classList.remove('is-toolbar-reordering');
        listEl.classList.remove('is-dragging');
        sourceRow.classList.remove('is-drag-source');
        clearMergeHighlight();
        ghost?.remove();
        ghost = null;
        indicator?.remove();
        indicator = null;

        if (commit && dragging && mergeTargetId) {
          this._toolbarComposer.groupingSourceId = null;
          store.setToolbarGroups(moveGroup(store.toolbarGroups, draggedId, mergeTargetId, 'join'));
          showToast(tr('Tools grouped together', 'ابزارها در یک گروه قرار گرفتند'), 'success');
          return;
        }

        if (commit && dragging && targetIndex >= 0) {
          const [nav, ...rest] = store.toolbarGroups;
          const fromIdx = rest.findIndex((g) => g[0] === draggedId);
          if (fromIdx !== -1) {
            const nextRest = [...rest];
            const [moved] = nextRest.splice(fromIdx, 1);
            const clampedTarget = Math.max(0, Math.min(nextRest.length, targetIndex));
            nextRest.splice(clampedTarget, 0, moved);
            const changed = nextRest.some((g, idx) => g[0] !== rest[idx]?.[0]);
            if (changed) {
              store.setToolbarGroups([nav, ...nextRest]);
            }
          }
        }
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        lastClientY = moveEvent.clientY;

        if (!dragging) {
          const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
          if (dist < 4) return;
          startDrag(moveEvent.clientY);
        }

        moveEvent.preventDefault();
        updateGhostPosition(moveEvent.clientY);
        updateDropPosition(moveEvent.clientY);

        if (!autoScrollRaf && scrollContainer) {
          const box = scrollContainer.getBoundingClientRect();
          if (lastClientY < box.top + 52 || lastClientY > box.bottom - 52) {
            autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
          }
        }
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        finish(true);
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        finish(false);
      };

      const onDragEsc = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape' && dragging) {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          finish(false);
        }
      };

      activeAbort = () => finish(false);
      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('pointerup', onPointerUp, true);
      window.addEventListener('pointercancel', onPointerCancel, true);
      window.addEventListener('keydown', onDragEsc, true);
    };

    listEl.addEventListener('pointerdown', onPointerDown);
    this._dragCleanup = () => {
      activeAbort?.();
      listEl.removeEventListener('pointerdown', onPointerDown);
    };
  }
}
