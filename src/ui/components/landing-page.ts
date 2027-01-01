/**
 * Editorial Document Shelf & Library Workspace Component for veditor
 * Inspired by Noteshelf's calm two-pane stationery library fused with
 * Goodnotes' tactile folder cards, cover starring, and clean inline menus.
 */

import { fullscreenMenu } from './fullscreen-menu';
import { recentOpens } from '../../core/recent-opens';
import { PDFDocument } from 'pdf-lib';
import {
  getRecentDocuments,
  getFolders,
  saveFolder,
  saveFolders,
  deleteFolder,
  assignDocToFolder,
  reorderRecentDocuments,
  deleteRecentDocument,
  renameRecentDocument,
  toggleStarRecentDocument,
  trashRecentDocument,
  restoreRecentDocument,
  emptyTrashDocuments,
  createDocumentId,
  saveDocumentSession,
  findExistingDocByPath,
  clearAllStorage
} from '../../io/storage';
import { rememberFileHandle, revealDocument } from '../../io/save';
import { getNativePathForDroppedFile, nativePickDirectory, nativeConfirm, nativeRevealPath } from '../../io/native-fs';
import { canonicalizeFilePath } from '../../utils/path';
import {
  getStoredLibraryFolderPaths,
  getFailedLibraryFolderPaths,
  setStoredLibraryFolderPaths,
  addStoredLibraryFolderPath,
  removeStoredLibraryFolderPath,
  syncLibraryFolder,
  initLibraryWatcherAutoSync,
  stopBackgroundThumbnailQueue,
  enqueueVisibleThumbnail,
  dequeueHiddenThumbnail,
  setThumbnailScrollPaused,
  SyncLibraryResult
} from '../../io/library-sync';
import { generateSamplePDF } from '../../io/sample-pdf';
import { inscriptionSvg } from '../../io/cover-inscription';
import { buildNotebookPdf, PAPER_PRESETS } from '../../io/notebook';
import {
  hasNotebookCover,
  renderNotebookCoverSvg,
  getDefaultNotebookCover,
  NO_COVER_SPEC
} from '../../io/notebook-covers';
import { notebookController } from '../../core/notebook';
import { getIconSvg } from '../../utils/icons';
import { APP_LOGO_DATA_URL } from '../../utils/app-logo';
import { escapeHtml } from '../../utils/html';
import { PDFFolder, RecentDocItem, NotebookSpec, ThemeMode, DocumentSession } from '../../core/types';
import { NotebookDialogComponent } from './notebook-dialog';
import { store } from '../../core/store';
import { t, tr } from '../i18n';
import { resolveEffectiveTheme } from '../theme';
import { isFullscreen } from '../fullscreen';
import { showToast } from './toast';
import { getElectronBridge, isDesktop } from '../../core/platform';
import { MAX_THUMBNAIL_BYTES } from '../../io/library-preview';
import { addContextMenuShield, openContextMenu, type MenuEntry } from './context-menu';
import {
  ShelfView,
  LibraryViewMode,
  LibrarySortBy,
  FolderDropPosition,
  ShelfDragPayload,
  INTERNAL_SHELF_DRAG_MIME,
  serializeShelfDragPayload,
  parseShelfDragPayload,
  isExternalFileDragTypes,
  isPdfFileNameOrType,
  computeShelfCounts,
  folderStatistics,
  filterAndSortShelfDocs,
  filterVisibleFolders,
  resolveTargetFolderId,
  isTrashedDoc,
  buildSidebarFolderTree,
  buildFolderBreadcrumb,
  canNestFolder,
  getFolderAncestors,
  reorderOrNestFolder,
  reorderShelfDocs,
  sortFolders
} from '../library-state';
import {
  CATEGORY_COLOR_PRESETS,
  CATEGORY_ICON_GROUPS,
  CATEGORY_ICONS,
  CategoryIconEntry,
  CategoryIconGroupId,
  filterCategoryIcons,
  getCategoryIconGroupMeta,
  getCategoryIconMeta
} from '../category-icons';

export interface LandingPageCallbacks {
  onOpenDroppedFile: (file: File, handle: FileSystemFileHandle | null, folder?: string | null) => Promise<void>;
  onOpenFile: (targetFolderId?: string | null) => void;
  /** `notebook` marks the bytes as a generated notebook that can be restyled. */
  onOpenBytes: (
    name: string,
    bytes: Uint8Array,
    notebook?: NotebookSpec,
    targetFolderId?: string | null
  ) => Promise<void>;
  onOpenRecent: (docId: string) => Promise<void>;
}

const VIEW_MODE_STORAGE_KEY = 'veditor_library_view_mode';
const SORT_BY_STORAGE_KEY = 'veditor_library_sort_by';
const SIDEBAR_COLLAPSED_KEY = 'veditor_shelf_sidebar_collapsed';
let hasRunInitialLibrarySync = false;

type PopoverState =
  | { kind: 'doc'; docId: string; x: number; y: number; fromContextMenu?: boolean }
  | { kind: 'folder'; folderId: string; x: number; y: number; fromContextMenu?: boolean }
  | { kind: 'create'; x: number; y: number }
  | { kind: 'sort'; x: number; y: number }
  | null;

type InternalDragPayload = ShelfDragPayload | null;

export class LandingPageComponent {
  private _container: HTMLElement;
  private _callbacks: LandingPageCallbacks;
  private _activeView: ShelfView = 'home';
  private _folders: PDFFolder[] = [];
  private _recentDocs: RecentDocItem[] = [];
  private _searchQuery: string = '';
  private _searchOpen: boolean = false;
  private _viewMode: LibraryViewMode = 'grid';
  private _sortBy: LibrarySortBy = 'recent';
  private _sidebarCollapsed: boolean = false;
  private _mobileDrawerOpen: boolean = false;
  private _categoriesExpanded: boolean = false;
  private _collapsedFolderIds: Set<string> = new Set();
  /** Seed-once flag: category trees start collapsed on a fresh launch. */
  private _collapsedSeeded: boolean = false;
  private _editingDocId: string | null = null;
  private _showCreateFolderModal: boolean = false;
  private _createFolderParentId: string | null = null;
  private _selectedFolderColor: string = '#6366f1';
  private _selectedFolderIcon: string = 'book';
  private _folderIconGroup: CategoryIconGroupId | 'all' = 'all';
  private _folderIconSearch: string = '';
  private _popover: PopoverState = null;
  private _dragPayload: InternalDragPayload = null;
  private _dragDepth: number = 0;
  private _suppressClickUntil: number = 0;
  private _pointerDragGhost: HTMLElement | null = null;
  private _lastLang: 'en' | 'fa' = store.appSettings.language;
  private _lastTheme: ThemeMode = store.appSettings.theme;
  private _lastEffectiveTheme: 'dark' | 'light' = resolveEffectiveTheme(store.appSettings.theme);
  private _hasAnimatedShelf: boolean = false;
  private _onDocKeyDownBound: (e: KeyboardEvent) => void;
  private _onDocPointerDownBound: (e: PointerEvent) => void;
  private _onFullscreenSyncBound: () => void;
  private _unsubStore: (() => void) | null = null;
  private _unsubWatcher: (() => void) | null = null;
  private _isLibrarySyncing: boolean = false;
  private _thumbObserver: IntersectionObserver | null = null;
  private _renderChunkObserver: IntersectionObserver | null = null;
  private _thumbDocById: Map<string, RecentDocItem> = new Map();
  private _thumbScrollTimer: number | null = null;
  private _popoverCloseTimer: number | null = null;
  private _isEmptyingTrash: boolean = false;

  constructor(container: HTMLElement, callbacks: LandingPageCallbacks) {
    this._container = container;
    this._callbacks = callbacks;
    this.loadPreferences();

    if (!this.isCompactHost() && isDesktop()) {
      this._unsubWatcher = initLibraryWatcherAutoSync(() => {
        void this.runBackgroundLibrarySync();
      });
      if (!hasRunInitialLibrarySync && getStoredLibraryFolderPaths().length > 0) {
        hasRunInitialLibrarySync = true;
        queueMicrotask(() => {
          if (this._container.isConnected) {
            void this.runBackgroundLibrarySync();
          }
        });
      }
    }

    this._onDocKeyDownBound = (e: KeyboardEvent) => {
      if (e.key === 'Backspace') {
        if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
            this._popover || this._mobileDrawerOpen) return;

        const back = this._container.querySelector<HTMLButtonElement>('#shelf-back-btn');
        if (!back?.getClientRects().length) return;
        const target = e.target as HTMLElement | null;
        if (target?.isContentEditable || target?.closest?.('input, textarea, select, [role="textbox"]')) return;
        // The Add Tab dialog can itself host the active library.
        const overlays = document.querySelectorAll<HTMLElement>('.modal-overlay, [aria-modal="true"], .context-menu');
        for (const overlay of overlays) {
          if (!overlay.contains(back) && overlay.getClientRects().length) return;
        }
        e.preventDefault();
        back.click();
        return;
      }
      if (e.key === 'Escape') {
        if (this._popover) {
          e.stopPropagation();
          this._popover = null;
          this.renderPopoverDOM();
        } else if (this._mobileDrawerOpen) {
          this._mobileDrawerOpen = false;
          this.syncSidebarClasses();
        }
      }
    };

    this._onDocPointerDownBound = (e: PointerEvent) => {
      if (!this._popover) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('.shelf-popover') ||
        target?.closest('[data-doc-menu]') ||
        target?.closest('[data-folder-menu]') ||
        target?.closest('#shelf-header-add-btn') ||
        target?.closest('#shelf-header-sort-btn')
      ) {
        return;
      }
      this._popover = null;
      this.renderPopoverDOM();
    };

    document.addEventListener('keydown', this._onDocKeyDownBound);
    document.addEventListener('pointerdown', this._onDocPointerDownBound);

    this._unsubStore = store.subscribe(() => {
      if (store.appSettings.language !== this._lastLang) {
        this._lastLang = store.appSettings.language;
        this._lastTheme = store.appSettings.theme;
        this._lastEffectiveTheme = resolveEffectiveTheme(store.appSettings.theme);
        const host = this._container as HTMLElement & { __landingInstance?: LandingPageComponent };
        host.__landingInstance = undefined;
        if (this._container.isConnected && this._container.style.display !== 'none') {
          void this.render();
        }
        return;
      }
      const nextEffectiveTheme = resolveEffectiveTheme(store.appSettings.theme);
      if (store.appSettings.theme !== this._lastTheme || nextEffectiveTheme !== this._lastEffectiveTheme) {
        this._lastTheme = store.appSettings.theme;
        this._lastEffectiveTheme = nextEffectiveTheme;
        if (this._container.isConnected && this._container.querySelector('#shelf-header')) {
          this.renderStageHeader();
        }
      }
    });

    this._onFullscreenSyncBound = () => {
      if (this._container.isConnected && this._container.querySelector('#shelf-header')) {
        this.renderStageHeader();
      }
    };
    document.addEventListener('fullscreenchange', this._onFullscreenSyncBound);
    window.addEventListener('veditor:fullscreenchange', this._onFullscreenSyncBound);
  }

  public destroy(): void {
    this._unsubStore?.();
    this._unsubStore = null;
    this._unsubWatcher?.();
    this._unsubWatcher = null;
    this._thumbObserver?.disconnect();
    this._thumbObserver = null;
    this._renderChunkObserver?.disconnect();
    this._renderChunkObserver = null;
    this._thumbDocById.clear();
    if (this._thumbScrollTimer !== null) {
      window.clearTimeout(this._thumbScrollTimer);
      this._thumbScrollTimer = null;
    }
    if (this._popoverCloseTimer !== null) {
      window.clearTimeout(this._popoverCloseTimer);
      this._popoverCloseTimer = null;
    }
    setThumbnailScrollPaused(false);
    stopBackgroundThumbnailQueue();
    document.removeEventListener('keydown', this._onDocKeyDownBound);
    document.removeEventListener('pointerdown', this._onDocPointerDownBound);
    document.removeEventListener('fullscreenchange', this._onFullscreenSyncBound);
    window.removeEventListener('veditor:fullscreenchange', this._onFullscreenSyncBound);
  }

  private loadPreferences(): void {
    try {
      const savedView = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (savedView === 'grid' || savedView === 'list') {
        this._viewMode = savedView;
      }
      const savedSort = localStorage.getItem(SORT_BY_STORAGE_KEY);
      if (savedSort === 'recent' || savedSort === 'name' || savedSort === 'pages' || savedSort === 'custom') {
        this._sortBy = savedSort;
      }
      const savedCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
      if (savedCollapsed === '1') {
        this._sidebarCollapsed = true;
      }
    } catch (_) {}
  }

  private savePreferences(): void {
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, this._viewMode);
      localStorage.setItem(SORT_BY_STORAGE_KEY, this._sortBy);
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, this._sidebarCollapsed ? '1' : '0');
    } catch (_) {}
  }

  public async render(): Promise<void> {
    try {
      this._folders = await getFolders();
      this._recentDocs = await getRecentDocuments();
    } catch (_) {}

    // If active category was deleted externally, step back to Home
    if (
      this._activeView !== 'home' &&
      this._activeView !== 'starred' &&
      this._activeView !== 'unfiled' &&
      this._activeView !== 'trash' &&
      !this._folders.some(f => f.id === this._activeView)
    ) {
      this._activeView = 'home';
    }

    // Fresh launch: category trees start collapsed (clean initial library).
    // Expansion state is session-local (never persisted), so seeding once
    // per component lifetime yields collapsed-by-default on every launch
    // while manual expand/collapse during the session is preserved.
    if (!this._collapsedSeeded && this._folders.length > 0) {
      this._collapsedSeeded = true;
      const validIds = new Set(this._folders.map(f => f.id));
      for (const f of this._folders) {
        if (f.parentId && f.parentId !== f.id && validIds.has(f.parentId)) {
          this._collapsedFolderIds.add(f.parentId);
        }
      }
    }

    this._lastLang = store.appSettings.language;
    this.ensureShellMounted();
    this.syncSidebarClasses();
    this.renderSidebarContent();
    this.renderStageHeader();
    this.renderStageBody();
    this.renderPopoverDOM();
    this.updateFolderModalDOM();
  }

  private applyThumbnailUpdate(docId: string, thumb: string): void {
    const doc = this._recentDocs.find(d => d.id === docId);
    if (doc) {
      doc.thumbnailDataUrl = thumb;
    }
    const cardEl = this._container.querySelector(`[data-recent-id="${docId}"]`);
    if (cardEl) {
      this._thumbObserver?.unobserve(cardEl);
    }
    if (doc) {
      const docFolder = this._folders.find(f => f.id === doc.folderId);
      const targets: Element[] = [];
      if (cardEl) targets.push(cardEl);
      this._container.querySelectorAll(`[data-open-recent="${docId}"]`).forEach((el) => targets.push(el));
      for (const target of targets) {
        const coverFrame = target.querySelector('.shelf-cover-frame, .shelf-list-thumb, .shelf-recent-thumb');
        const oldArt = coverFrame?.querySelector('.shelf-cover-art');
        if (oldArt) {
          const tempDiv = document.createElement('div');
          tempDiv.innerHTML = this.renderDocumentCover(doc, docFolder);
          const newArt = tempDiv.firstElementChild;
          if (newArt) {
            oldArt.replaceWith(newArt);
          }
        }
      }
    }
  }

  private isCompactHost(): boolean {
    return Boolean(this._container.closest('.add-tab-landing-body'));
  }

  private ensureShellMounted(): void {
    const host = this._container as HTMLElement & { __landingInstance?: LandingPageComponent };
    if (host.__landingInstance === this && this._container.querySelector('.shelf-app')) {
      return;
    }
    host.__landingInstance = this;
    this._hasAnimatedShelf = false;

    const compactClass = this.isCompactHost() ? ' is-compact-host' : '';

    this._container.innerHTML = `
      <div class="shelf-app${compactClass}" id="shelf-app">
        <div class="shelf-drawer-backdrop" id="shelf-drawer-backdrop" aria-hidden="true"></div>

        <!-- Stationary Sidebar Toggle Button (stays anchored while sidebar glides underneath) -->
        <button
          type="button"
          class="shelf-icon-btn shelf-sidebar-toggle-btn"
          id="shelf-sidebar-toggle-btn"
          title="${tr('Toggle sidebar', 'بستن یا باز کردن نوار کناری')}"
          aria-label="${tr('Toggle sidebar', 'بستن یا باز کردن نوار کناری')}"
          aria-expanded="${!this._sidebarCollapsed}"
        >
          ${getIconSvg('sidebar', 18, 1.75)}
        </button>

        <!-- Library Navigation Sidebar -->
        <aside class="shelf-sidebar" id="shelf-sidebar" aria-label="${tr('Library navigation', 'ناوبری کتابخانه')}">
          <div class="shelf-sidebar-top" aria-hidden="true"></div>

          <div class="shelf-brand-row">
            <div
              class="header-logo shelf-brand-unified"
              id="shelf-brand-home-btn"
              role="button"
              tabindex="0"
              aria-label="${escapeHtml(t('appName'))}"
            >
              <span class="header-logo-frame" aria-hidden="true">
                <span class="header-logo-ring"></span>
                <span class="header-logo-sheen"></span>
                <img src="${APP_LOGO_DATA_URL}" alt="" class="header-logo-icon" decoding="sync">
              </span>
              <span class="header-logo-wordmark">${escapeHtml(t('appName'))}</span>
            </div>
            <span class="shelf-brand-wordmark shelf-brand-fallback">${tr('Library', 'کتابخانه')}</span>
          </div>

          <div class="shelf-sidebar-scroll" id="shelf-sidebar-dynamic"></div>
          <div class="shelf-library-footer" id="shelf-library-footer"></div>
        </aside>

        <!-- Right Main Document Shelf Stage -->
        <section class="shelf-stage" aria-label="${tr('Document shelf', 'قفسه اسناد')}">
          <header class="shelf-header" id="shelf-header"></header>

          <div class="shelf-scroll" id="shelf-scroll">
            <div class="shelf-stage-inner" id="shelf-stage-body"></div>
          </div>
        </section>

        <!-- Non-Blocking Floating External Drag & Drop Indicator -->
        <div class="shelf-drop-overlay" id="shelf-drop-overlay" aria-hidden="true">
          <div class="shelf-drop-card">
            <div class="shelf-drop-icon" id="shelf-drop-icon">${getIconSvg('fileUp', 20, 1.85)}</div>
            <div class="shelf-drop-copy">
              <div class="shelf-drop-title" id="shelf-drop-title">${tr('Drop PDF to open', 'فایل PDF را اینجا رها کنید')}</div>
              <div class="shelf-drop-sub" id="shelf-drop-sub">${tr('Or drop directly onto any folder to file it', 'یا مستقیماً روی هر پوشه رها کنید')}</div>
            </div>
          </div>
        </div>

        <!-- Delegated Context Popover Slot -->
        <div id="shelf-popover-slot"></div>

        <!-- Create Category Folder Modal Slot -->
        <div id="landing-folder-modal-slot"></div>
      </div>
    `;

    this.bindShellEvents();
  }

  private syncSidebarClasses(): void {
    const appEl = this._container.querySelector<HTMLElement>('#shelf-app');
    if (!appEl) return;
    appEl.classList.toggle('is-sidebar-collapsed', this._sidebarCollapsed);
    appEl.classList.toggle('is-drawer-open', this._mobileDrawerOpen);
    const toggleBtn = appEl.querySelector<HTMLButtonElement>('#shelf-sidebar-toggle-btn');
    if (toggleBtn) {
      const expanded = this.isNarrowViewport() ? this._mobileDrawerOpen : !this._sidebarCollapsed;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.classList.toggle('is-sidebar-open', expanded);
    }
  }

  private renderSidebarContent(): void {
    const dynamicEl = this._container.querySelector<HTMLElement>('#shelf-sidebar-dynamic');
    if (!dynamicEl) return;

    const counts = computeShelfCounts(this._recentDocs, this._folders);
    const stats = folderStatistics(this._folders, counts.byFolder);

    const tiles: Array<{ id: ShelfView; label: string; icon: string; count: number; tone: string }> = [
      { id: 'home', label: tr('Home', 'خانه'), icon: 'home', count: counts.home, tone: 'home' },
      { id: 'starred', label: tr('Starred', 'ستاره‌دار'), icon: 'star', count: counts.starred, tone: 'starred' },
      { id: 'unfiled', label: tr('Unfiled', 'دسته‌بندی‌نشده'), icon: 'inbox', count: counts.unfiled, tone: 'unfiled' },
      { id: 'trash', label: tr('Trash', 'سطل زباله'), icon: 'trash', count: counts.trash, tone: 'trash' }
    ];

    const treeNodes = buildSidebarFolderTree(this._folders, this._collapsedFolderIds);
    const hasHierarchy = treeNodes.some(n => n.hasChildren || n.depth > 0);

    dynamicEl.innerHTML = `
      <!-- 2x2 Noteshelf Quick-Filter Tiles -->
      <nav class="shelf-tiles" aria-label="${tr('Library views', 'نماهای کتابخانه')}">
        ${tiles.map(t => {
          const active = this._activeView === t.id;
          return `
            <button
              type="button"
              class="shelf-tile is-tone-${t.tone} ${active ? 'is-active' : ''}"
              data-shelf-view="${t.id}"
              data-drop-tile="${t.id}"
              aria-current="${active ? 'page' : 'false'}"
            >
              <span class="shelf-tile-top">
                <span class="shelf-tile-icon">${getIconSvg(t.icon, 17, 1.75)}</span>
                <span class="shelf-tile-count tabular-nums">${t.count > 0 || t.id === 'home' ? t.count : ''}</span>
              </span>
              <span class="shelf-tile-label">${t.label}</span>
            </button>
          `;
        }).join('')}
      </nav>

      <!-- Signature Noteshelf Templates Showcase Banner -->
      <button
        type="button"
        class="shelf-templates-banner"
        id="shelf-templates-btn"
        aria-label="${tr('Open Templates: Papers and Journals', 'باز کردن قالب‌ها: کاغذها و دفترها')}"
      >
        <span class="shelf-templates-fan" aria-hidden="true">
          <span class="shelf-fan-sheet is-left"></span>
          <span class="shelf-fan-sheet is-mid"></span>
          <span class="shelf-fan-sheet is-right"></span>
        </span>
        <span class="shelf-templates-copy">
          <span class="shelf-templates-title">${tr('Templates', 'قالب‌ها')}</span>
          <span class="shelf-templates-sub">${tr('Papers & Journals', 'کاغذها و دفترچه‌ها')}</span>
        </span>
      </button>

      <!-- Collapsible Categories Section -->
      <div class="shelf-categories-block">
        <button
          type="button"
          class="shelf-categories-header ${this._categoriesExpanded ? 'is-expanded' : ''}"
          id="shelf-categories-toggle"
          aria-expanded="${this._categoriesExpanded}"
        >
          <span class="shelf-categories-heading">${tr('Categories', 'دسته‌بندی‌ها')}</span>
          <span class="shelf-categories-chevron">${getIconSvg('chevronDown', 15, 2)}</span>
        </button>

        <div class="shelf-categories-list ${this._categoriesExpanded ? '' : 'is-collapsed'}" role="list">
          ${treeNodes.map(node => {
            const { folder, depth, hasChildren, isCollapsed } = node;
            const active = this._activeView === folder.id;
            const totalCount = stats.totals.get(folder.id) ?? 0;
            const cappedDepth = Math.min(depth, 4);
            return `
              <div
                class="shelf-category-item ${active ? 'is-active' : ''}"
                style="--tree-depth:${cappedDepth};"
                data-sidebar-folder="${escapeHtml(folder.id)}"
                draggable="true"
                role="listitem"
              >
                ${hasHierarchy ? (
                  hasChildren
                    ? `<button
                         type="button"
                         class="shelf-tree-toggle ${isCollapsed ? 'is-collapsed' : ''}"
                         data-toggle-tree="${escapeHtml(folder.id)}"
                         aria-expanded="${!isCollapsed}"
                         aria-label="${escapeHtml(isCollapsed ? tr(`Expand ${folder.name}`, `باز کردن زیرپوشه‌های ${folder.name}`) : tr(`Collapse ${folder.name}`, `بستن زیرپوشه‌های ${folder.name}`))}"
                       >${getIconSvg('chevronDown', 12, 2.2)}</button>`
                    : `<span class="shelf-tree-spacer" aria-hidden="true"></span>`
                ) : ''}
                <button
                  type="button"
                  class="shelf-category-row ${active ? 'is-active' : ''}"
                  data-shelf-view="${escapeHtml(folder.id)}"
                  aria-current="${active ? 'page' : 'false'}"
                >
                  <span class="shelf-category-icon" style="--cat-color:${escapeHtml(folder.color)};">
                    ${getIconSvg(folder.icon || 'folder', 15, 1.85)}
                  </span>
                  <span class="shelf-category-name">${escapeHtml(folder.name)}</span>
                  <span class="shelf-category-count tabular-nums">${totalCount > 0 ? totalCount : ''}</span>
                </button>
              </div>
            `;
          }).join('')}

          <button
            type="button"
            class="shelf-new-category-btn"
            id="open-new-folder-modal-btn"
          >
            <span class="shelf-new-category-icon">${getIconSvg('plusCircle', 16, 1.8)}</span>
            <span>${tr('New Category', 'دسته‌بندی جدید')}</span>
          </button>
        </div>
      </div>
    `;

    this.renderLibraryFooter();

    dynamicEl.querySelectorAll<HTMLButtonElement>('[data-shelf-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextView = btn.getAttribute('data-shelf-view');
        if (nextView) {
          this.setActiveView(nextView);
        }
      });
    });

    dynamicEl.querySelectorAll<HTMLButtonElement>('[data-toggle-tree]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const folderId = btn.getAttribute('data-toggle-tree');
        if (!folderId) return;
        if (this._collapsedFolderIds.has(folderId)) {
          this._collapsedFolderIds.delete(folderId);
        } else {
          this._collapsedFolderIds.add(folderId);
        }
        this.renderSidebarContent();
      });
    });

    // Right-click & Drag-and-Drop on sidebar category items
    dynamicEl.querySelectorAll<HTMLElement>('[data-sidebar-folder]').forEach(item => {
      const folderId = item.getAttribute('data-sidebar-folder');
      if (!folderId) return;

      item.addEventListener('contextmenu', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this._popover = {
          kind: 'folder',
          folderId,
          x: e.clientX,
          y: e.clientY,
          fromContextMenu: true
        };
        this.renderPopoverDOM();
      });

      item.addEventListener('dragstart', (e: DragEvent) => {
        if (this._pointerDragGhost) {
          e.preventDefault();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-toggle-tree]')) {
          e.preventDefault();
          return;
        }
        const payload: ShelfDragPayload = { kind: 'folder', id: folderId };
        this._dragPayload = payload;
        item.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          const serialized = serializeShelfDragPayload(payload);
          e.dataTransfer.setData(INTERNAL_SHELF_DRAG_MIME, serialized);
          e.dataTransfer.setData('text/plain', serialized);
        }
      });

      item.addEventListener('dragend', () => {
        this.clearInternalDragState();
      });

      const sidebarFolderObj = this._folders.find(f => f.id === folderId);
      if (sidebarFolderObj) {
        this.attachPointerDrag(
          item,
          { kind: 'folder', id: folderId },
          sidebarFolderObj.name,
          '[data-toggle-tree]'
        );
      }

      item.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          if (payload.kind === 'doc') {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            this.setDropIndicator(item, 'inside');
            return;
          }
          const pos = this.resolveFolderDropPosition(e, item, folderId, 'vertical');
          if (!pos) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          this.setDropIndicator(item, pos);
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          this.setDropIndicator(item, 'inside');
          const targetFolder = this._folders.find(f => f.id === folderId);
          if (targetFolder) {
            this.showExternalDropOverlay({
              label: targetFolder.name,
              color: targetFolder.color,
              icon: targetFolder.icon || 'folder'
            });
          }
        }
      });

      item.addEventListener('dragleave', (e: DragEvent) => {
        if (!item.contains(e.relatedTarget as Node | null)) {
          this.clearElementDropClasses(item);
          if (this.isExternalFileDrag(e)) {
            this.showExternalDropOverlay(null);
          }
        }
      });

      item.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          const pos = payload.kind === 'folder'
            ? this.resolveFolderDropPosition(e, item, folderId, 'vertical')
            : 'inside';
          this.clearInternalDragState();

          if (payload.kind === 'doc') {
            this.moveDocToFolder(payload.id, folderId);
          } else if (pos) {
            this.applyFolderReorderOrNest(payload.id, folderId, pos);
          }
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();
          this.hideExternalDropOverlay();
          void this.handleExternalFilesDrop(e, folderId, false);
        }
      });
    });

    // Drop targets on sidebar quick-filter tiles (Unfiled / Starred / Trash / Home-to-root)
    dynamicEl.querySelectorAll<HTMLElement>('[data-drop-tile]').forEach(tile => {
      const tileId = tile.getAttribute('data-drop-tile');
      if (!tileId) return;

      tile.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          if (payload.kind === 'doc' && (tileId === 'unfiled' || tileId === 'starred' || tileId === 'trash')) {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            this.setDropIndicator(tile, 'inside');
          } else if (payload.kind === 'folder' && tileId === 'home') {
            const src = this._folders.find(f => f.id === payload.id);
            if (src?.parentId) {
              e.preventDefault();
              e.stopPropagation();
              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
              this.setDropIndicator(tile, 'inside');
            }
          }
          return;
        }

        if (this.isExternalFileDrag(e) && tileId === 'unfiled') {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          this.setDropIndicator(tile, 'inside');
          this.showExternalDropOverlay({
            label: tr('Unfiled', 'دسته‌بندی‌نشده'),
            icon: 'inbox'
          });
        }
      });

      tile.addEventListener('dragleave', (e: DragEvent) => {
        if (!tile.contains(e.relatedTarget as Node | null)) {
          this.clearElementDropClasses(tile);
          if (this.isExternalFileDrag(e)) {
            this.showExternalDropOverlay(null);
          }
        }
      });

      tile.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          const handledDoc = payload.kind === 'doc' && (tileId === 'unfiled' || tileId === 'starred' || tileId === 'trash');
          const handledFolder = payload.kind === 'folder' && tileId === 'home';
          if (!handledDoc && !handledFolder) return;

          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();

          if (payload.kind === 'doc') {
            if (tileId === 'unfiled') {
              this.moveDocToFolder(payload.id, null);
            } else if (tileId === 'starred') {
              const doc = this._recentDocs.find(d => d.id === payload.id);
              if (doc && !doc.starred) this.handleToggleStar(payload.id);
            } else if (tileId === 'trash') {
              this.handleMoveToTrash(payload.id);
            }
          } else if (payload.kind === 'folder' && tileId === 'home') {
            this.applyFolderReorderOrNest(payload.id, null, 'inside');
          }
          return;
        }

        if (this.isExternalFileDrag(e) && tileId === 'unfiled') {
          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();
          this.hideExternalDropOverlay();
          void this.handleExternalFilesDrop(e, null, false);
        }
      });
    });

    // Dropping a nested folder onto the Categories header moves it to root
    const catHeader = dynamicEl.querySelector<HTMLElement>('#shelf-categories-toggle');
    if (catHeader) {
      catHeader.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload?.kind !== 'folder') return;
        const src = this._folders.find(f => f.id === payload.id);
        if (!src?.parentId) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        this.setDropIndicator(catHeader, 'inside');
      });
      catHeader.addEventListener('dragleave', () => {
        this.clearElementDropClasses(catHeader);
      });
      catHeader.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload?.kind !== 'folder') return;
        const srcId = payload.id;
        e.preventDefault();
        e.stopPropagation();
        this.clearInternalDragState();
        this.applyFolderReorderOrNest(srcId, null, 'inside');
      });
    }

    dynamicEl.querySelector('#shelf-templates-btn')?.addEventListener('click', () => {
      this._mobileDrawerOpen = false;
      this.syncSidebarClasses();
      this.openNotebookDialog();
    });

    catHeader?.addEventListener('click', () => {
      this._categoriesExpanded = !this._categoriesExpanded;
      this.renderSidebarContent();
    });

    dynamicEl.querySelector('#open-new-folder-modal-btn')?.addEventListener('click', () => {
      this._mobileDrawerOpen = false;
      this.syncSidebarClasses();
      this.openCreateFolderModal(null);
    });
  }

  private async runBackgroundLibrarySync(): Promise<void> {
    if (store.activeDocument !== null || this._isLibrarySyncing) return;
    if (getStoredLibraryFolderPaths().length === 0) return;
    this._isLibrarySyncing = true;
    this.renderLibraryFooter();
    let changed = false;
    try {
      const res = await syncLibraryFolder();
      changed = res.changed;
    } catch (err) {
      console.warn('Background library sync failed:', err);
    } finally {
      this._isLibrarySyncing = false;
      if (this._container.isConnected && store.activeDocument === null) {
        if (changed) {
          await this.render();
        } else {
          this.renderLibraryFooter();
        }
      }
    }
  }

  private renderLibraryFooter(): void {
    const footerEl = this._container.querySelector<HTMLElement>('#shelf-library-footer');
    if (!footerEl) return;
    if (!isDesktop()) {
      footerEl.hidden = true;
      footerEl.innerHTML = '';
      return;
    }
    footerEl.hidden = false;

    const linkedPaths = getStoredLibraryFolderPaths();
    const hasLinked = linkedPaths.length > 0;
    const failedCanons = getFailedLibraryFolderPaths();
    const counts = computeShelfCounts(this._recentDocs, this._folders);
    const stats = folderStatistics(this._folders, counts.byFolder);

    const folderByCanonPath = new Map<string, PDFFolder>();
    for (const folder of this._folders) {
      const key = canonicalizeFilePath(folder.path);
      if (key && !folderByCanonPath.has(key)) {
        folderByCanonPath.set(key, folder);
      }
    }

    const activeAncestorIds = new Set<string>();
    if (
      this._activeView !== 'home' &&
      this._activeView !== 'starred' &&
      this._activeView !== 'unfiled' &&
      this._activeView !== 'trash'
    ) {
      for (const anc of getFolderAncestors(this._folders, this._activeView)) {
        activeAncestorIds.add(anc.id);
      }
    }

    const hasWarning = linkedPaths.some((dirPath) => {
      const key = canonicalizeFilePath(dirPath) || dirPath;
      return failedCanons.has(key);
    });

    const bodyHtml = hasLinked
      ? `
        <div class="shelf-library-list" role="list">
          ${linkedPaths.map((dirPath) => {
            const name = dirPath.split(/[\\/]/).filter(Boolean).pop() || dirPath;
            const key = canonicalizeFilePath(dirPath) || dirPath;
            const matchedFolder = folderByCanonPath.get(key);
            const isUnavailable = failedCanons.has(key);
            const badgeColor = escapeHtml(matchedFolder?.color || 'var(--accent)');
            const isExactActive = Boolean(matchedFolder && this._activeView === matchedFolder.id);
            const isAncestorActive = Boolean(matchedFolder && !isExactActive && activeAncestorIds.has(matchedFolder.id));
            const totalCount = matchedFolder ? (stats.totals.get(matchedFolder.id) ?? 0) : 0;
            const itemTitle = isUnavailable
              ? `${dirPath} — ${tr('Folder unavailable on disk', 'پوشه روی دیسک در دسترس نیست')}`
              : dirPath;
            return `
              <div
                class="shelf-library-item ${isExactActive ? 'is-active' : ''} ${isAncestorActive ? 'is-active-ancestor' : ''} ${isUnavailable ? 'is-unavailable' : ''}"
                data-linked-item-path="${escapeHtml(dirPath)}"
                role="listitem"
              >
                <button
                  type="button"
                  class="shelf-library-item-main"
                  data-open-linked-path="${escapeHtml(dirPath)}"
                  title="${escapeHtml(itemTitle)}"
                  aria-current="${isExactActive ? 'page' : 'false'}"
                >
                  <span class="shelf-library-item-badge" style="--lib-color:${badgeColor};" aria-hidden="true">
                    ${getIconSvg(isUnavailable ? 'alertTriangle' : (matchedFolder?.icon || 'folder'), 12, 1.9)}
                  </span>
                  <span class="shelf-library-item-copy">
                    <span class="shelf-library-item-name" dir="auto">${escapeHtml(name)}</span>
                    ${isUnavailable ? `<span class="shelf-library-item-status">${tr('Unavailable', 'در دسترس نیست')}</span>` : ''}
                  </span>
                </button>
                <div class="shelf-library-item-end">
                  ${totalCount > 0 && !isUnavailable
                    ? `<span class="shelf-library-item-count tabular-nums" aria-hidden="true">${totalCount}</span>`
                    : ''}
                  <button
                    type="button"
                    class="shelf-library-item-remove"
                    data-remove-linked-path="${escapeHtml(dirPath)}"
                    title="${tr('Disconnect folder', 'قطع اتصال پوشه')}"
                    aria-label="${escapeHtml(tr(`Disconnect ${name}`, `قطع اتصال ${name}`))}"
                  >
                    ${getIconSvg('close', 11, 2.1)}
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `
      : `
        <button
          type="button"
          id="sidebar-choose-library-btn"
          class="shelf-library-empty-btn"
          title="${tr('Choose folders on disk to sync PDFs automatically', 'پوشه‌هایی روی سیستم انتخاب کنید تا PDFها خودکار همگام شوند')}"
        >
          <span class="shelf-library-empty-badge" aria-hidden="true">${getIconSvg('folderPlus', 15, 1.85)}</span>
          <span class="shelf-library-empty-copy">
            <span class="shelf-library-empty-title">${tr('Link Disk Folder', 'اتصال پوشه سیستم')}</span>
            <span class="shelf-library-empty-sub">${tr('Auto-sync local PDFs', 'همگام‌سازی خودکار PDFها')}</span>
          </span>
          <span class="shelf-library-empty-arrow" aria-hidden="true">${getIconSvg('chevronRight', 13, 2)}</span>
        </button>
      `;

    const statusClass = this._isLibrarySyncing
      ? 'is-syncing'
      : (hasLinked ? (hasWarning ? 'is-has-warning' : 'is-linked') : 'is-unlinked');

    footerEl.innerHTML = `
      <div class="shelf-library-dock ${statusClass}">
        <div class="shelf-library-head">
          <span class="shelf-library-title-wrap">
            <span class="shelf-library-dot" aria-hidden="true"></span>
            <span class="shelf-library-title">${tr('Synced Folders', 'پوشه‌های متصل')}</span>
            ${hasLinked ? `<span class="shelf-library-count tabular-nums">${linkedPaths.length}</span>` : ''}
          </span>
          <div class="shelf-library-actions">
            ${hasLinked ? `
              <button
                type="button"
                id="sidebar-add-library-btn"
                class="shelf-library-icon-btn"
                title="${tr('Add Folder…', 'افزودن پوشه…')}"
                aria-label="${tr('Add Folder…', 'افزودن پوشه…')}"
                ${this._isLibrarySyncing ? 'disabled' : ''}
              >
                ${getIconSvg('plus', 13, 2)}
              </button>
              <button
                type="button"
                id="sidebar-sync-library-btn"
                class="shelf-library-icon-btn ${this._isLibrarySyncing ? 'is-spinning' : ''}"
                title="${tr('Sync All Folders', 'همگام‌سازی همه پوشه‌ها')}"
                aria-label="${tr('Sync All Folders', 'همگام‌سازی همه پوشه‌ها')}"
                ${this._isLibrarySyncing ? 'disabled' : ''}
              >
                ${getIconSvg('refresh', 13, 1.9)}
              </button>
            ` : ''}
            <button
              type="button"
              id="sidebar-library-more-btn"
              class="shelf-library-icon-btn"
              title="${tr('Synced folders options', 'گزینه‌های پوشه‌های متصل')}"
              aria-label="${tr('Synced folders options', 'گزینه‌های پوشه‌های متصل')}"
            >
              ${getIconSvg('moreHorizontal', 14, 1.9)}
            </button>
          </div>
        </div>
        ${bodyHtml}
      </div>
    `;

    footerEl.querySelector<HTMLButtonElement>('#sidebar-choose-library-btn')?.addEventListener('click', () => {
      void this.pickAndSyncLibraryFolder();
    });

    footerEl.querySelector<HTMLButtonElement>('#sidebar-add-library-btn')?.addEventListener('click', () => {
      void this.pickAndSyncLibraryFolder();
    });

    footerEl.querySelector<HTMLButtonElement>('#sidebar-sync-library-btn')?.addEventListener('click', () => {
      void this.syncLinkedLibraryFolder();
    });

    const disconnectLinkedFolder = async (dirPath: string): Promise<void> => {
      const remaining = await removeStoredLibraryFolderPath(dirPath);
      if (remaining.length === 0) {
        stopBackgroundThumbnailQueue();
        this._thumbObserver?.disconnect();
        this._thumbObserver = null;
        this._thumbDocById.clear();
      }
      this.renderLibraryFooter();
      showToast(tr('Folder disconnected', 'اتصال پوشه قطع شد'), 'info');
    };

    footerEl.querySelectorAll<HTMLButtonElement>('[data-open-linked-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const dirPath = btn.getAttribute('data-open-linked-path');
        if (!dirPath) return;
        const key = canonicalizeFilePath(dirPath) || dirPath;
        const match = this._folders.find(f => (canonicalizeFilePath(f.path) || f.path) === key);
        if (match) {
          this.setActiveView(match.id);
        } else {
          await this.syncLinkedLibraryFolder();
          const syncedMatch = this._folders.find(f => (canonicalizeFilePath(f.path) || f.path) === key);
          if (syncedMatch) {
            this.setActiveView(syncedMatch.id);
          }
        }
      });
    });

    footerEl.querySelectorAll<HTMLElement>('[data-linked-item-path]').forEach((row) => {
      row.addEventListener('contextmenu', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const dirPath = row.getAttribute('data-linked-item-path');
        if (!dirPath) return;
        const key = canonicalizeFilePath(dirPath) || dirPath;
        const matched = this._folders.find(f => (canonicalizeFilePath(f.path) || f.path) === key);
        const entries: MenuEntry[] = [
          ...(matched ? [{
            kind: 'action' as const,
            id: 'open-linked-folder',
            label: tr('Open in Library', 'باز کردن در کتابخانه'),
            icon: 'folder',
            run: () => { this.setActiveView(matched.id); }
          }] : []),
          {
            kind: 'action',
            id: 'reveal-linked-folder',
            label: tr('Open in File Explorer', 'نمایش در فایل منیجر'),
            icon: 'externalLink',
            run: () => {
              void nativeRevealPath(dirPath).then((ok) => {
                if (!ok) {
                  showToast(tr('Folder could not be opened on disk', 'باز کردن پوشه روی دیسک ممکن نبود'), 'error');
                }
              });
            }
          },
          {
            kind: 'action',
            id: 'sync-linked-now',
            label: tr('Sync All Folders', 'همگام‌سازی همه'),
            icon: 'refresh',
            run: () => { void this.syncLinkedLibraryFolder(); }
          },
          { kind: 'separator' },
          {
            kind: 'action',
            id: 'disconnect-linked-folder',
            label: tr('Disconnect Folder', 'قطع اتصال پوشه'),
            icon: 'close',
            danger: true,
            run: () => { void disconnectLinkedFolder(dirPath); }
          }
        ];
        openContextMenu(e.clientX, e.clientY, entries, { shieldOutside: false, preferAbove: true });
      });
    });

    footerEl.querySelectorAll<HTMLButtonElement>('[data-remove-linked-path]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const dirPath = btn.getAttribute('data-remove-linked-path');
        if (!dirPath) return;
        await disconnectLinkedFolder(dirPath);
      });
    });

    footerEl.querySelector<HTMLButtonElement>('#sidebar-library-more-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.currentTarget as HTMLElement;
      const rect = btn.getBoundingClientRect();
      const currentPaths = getStoredLibraryFolderPaths();
      const entries: MenuEntry[] = [
        {
          kind: 'action',
          id: 'add-folder',
          label: tr('Add Folder…', 'افزودن پوشه…'),
          icon: 'folderPlus',
          run: () => { void this.pickAndSyncLibraryFolder(); }
        },
        ...(currentPaths.length > 0 ? [
          {
            kind: 'action' as const,
            id: 'sync-now',
            label: tr('Sync All Folders', 'همگام‌سازی همه'),
            icon: 'refresh',
            run: () => { void this.syncLinkedLibraryFolder(); }
          },
          {
            kind: 'action' as const,
            id: 'disconnect-all-folders',
            label: currentPaths.length > 1
              ? tr('Disconnect All Folders', 'قطع اتصال همه پوشه‌ها')
              : tr('Disconnect Folder', 'قطع اتصال پوشه'),
            icon: 'close',
            run: async () => {
              stopBackgroundThumbnailQueue();
              this._thumbObserver?.disconnect();
              this._thumbObserver = null;
              this._thumbDocById.clear();
              await setStoredLibraryFolderPaths([]);
              this.renderLibraryFooter();
              showToast(tr('All library folders disconnected', 'اتصال پوشه‌های کتابخانه قطع شد'), 'info');
            }
          }
        ] : []),
        { kind: 'separator' },
        {
          kind: 'action',
          id: 'clear-library',
          label: tr('Clear Library Data', 'پاک کردن داده‌های کتابخانه'),
          icon: 'trash',
          danger: true,
          run: () => { void this.clearAllLibraryData(); }
        }
      ];
      const anchorX = document.documentElement.dir === 'rtl' ? Math.max(8, rect.left) : rect.left;
      openContextMenu(anchorX, rect.top - 6, entries, { shieldOutside: false, preferAbove: true });
    });
  }

  private async pickAndSyncLibraryFolder(): Promise<void> {
    const picked = await nativePickDirectory();
    if (!picked) return;
    const addResult = await addStoredLibraryFolderPath(picked);
    this._isLibrarySyncing = true;
    this.renderLibraryFooter();

    if (addResult.status === 'covered-by-parent') {
      const parentName = addResult.coveredBy?.split(/[\\/]/).filter(Boolean).pop() || addResult.coveredBy || '';
      showToast(
        tr(`Already included under "${parentName}". Syncing…`, `این پوشه زیرمجموعه «${parentName}» است و همگام می‌شود…`),
        'info'
      );
    } else if (addResult.status === 'replaced-children') {
      showToast(
        tr('Parent folder linked. Syncing subfolders…', 'پوشه والد متصل شد و زیرپوشه‌ها ادغام شدند. در حال همگام‌سازی…'),
        'info'
      );
    } else if (addResult.status === 'duplicate') {
      showToast(
        tr('Folder is already linked. Syncing…', 'این پوشه قبلاً متصل شده است. در حال همگام‌سازی…'),
        'info'
      );
    } else {
      showToast(
        tr('Folder linked. Syncing…', 'پوشه متصل شد. در حال همگام‌سازی…'),
        'info'
      );
    }

    let syncResult: SyncLibraryResult = { changed: false, failedPaths: [] };
    try {
      syncResult = await syncLibraryFolder();
    } finally {
      this._isLibrarySyncing = false;
      await this.render();
    }

    if (syncResult.error || syncResult.failedPaths.length > 0) {
      showToast(
        tr('Could not read all files in the selected folder', 'خواندن همه فایل‌های پوشه انتخاب‌شده ممکن نبود'),
        'error'
      );
    } else {
      showToast(tr('Library synced', 'همگام‌سازی کتابخانه انجام شد'), 'success');
    }
  }

  private async syncLinkedLibraryFolder(): Promise<void> {
    const current = getStoredLibraryFolderPaths();
    if (current.length === 0) {
      await this.pickAndSyncLibraryFolder();
      return;
    }
    if (this._isLibrarySyncing) return;
    this._isLibrarySyncing = true;
    this.renderLibraryFooter();
    let res: SyncLibraryResult = { changed: false, failedPaths: [] };
    try {
      res = await syncLibraryFolder();
      if (res.changed) {
        await this.render();
      }
      if (res.error || res.failedPaths.length >= current.length) {
        showToast(tr('Could not read linked folder(s)', 'خواندن پوشه‌های متصل ناموفق بود'), 'error');
      } else if (res.failedPaths.length > 0) {
        showToast(
          tr(
            `Synced, but ${res.failedPaths.length} folder(s) were unavailable`,
            `همگام‌سازی شد، اما ${res.failedPaths.length} پوشه در دسترس نبود`
          ),
          'error'
        );
      } else {
        showToast(tr('Library sync complete', 'همگام‌سازی کتابخانه کامل شد'), 'success');
      }
    } finally {
      this._isLibrarySyncing = false;
      this.renderLibraryFooter();
    }
  }

  private async clearAllLibraryData(): Promise<void> {
    const ok = await nativeConfirm(
      tr('Are you sure you want to delete all books, categories, and library data? This cannot be undone.', 'آیا مطمئن هستید که می‌خواهید تمامی کتاب‌ها، دسته‌بندی‌ها و اطلاعات کتابخانه را پاک کنید؟ این عملیات قابل بازگشت نیست.'),
      tr('Clear Library', 'پاک کردن کتابخانه'),
      { danger: true, confirmLabel: tr('Delete All', 'حذف همه') }
    );
    if (!ok) return;
    stopBackgroundThumbnailQueue();
    await clearAllStorage();
    await setStoredLibraryFolderPaths([]);
    showToast(tr('Library cleared successfully', 'کتابخانه با موفقیت پاک شد'), 'success');
    await this.render();
  }

  private getActiveViewTitle(): string {
    if (this._activeView === 'home') return tr('Home', 'خانه');
    if (this._activeView === 'starred') return tr('Starred', 'ستاره‌دار');
    if (this._activeView === 'unfiled') return tr('Unfiled', 'دسته‌بندی‌نشده');
    if (this._activeView === 'trash') return tr('Trash', 'سطل زباله');
    const folder = this._folders.find(f => f.id === this._activeView);
    return folder ? folder.name : tr('Home', 'خانه');
  }

  private renderStageHeader(): void {
    const headerEl = this._container.querySelector<HTMLElement>('#shelf-header');
    if (!headerEl) return;

    const isCategoryView =
      this._activeView !== 'home' &&
      this._activeView !== 'starred' &&
      this._activeView !== 'unfiled' &&
      this._activeView !== 'trash';
    const activeFolder = isCategoryView ? this._folders.find(f => f.id === this._activeView) : undefined;
    const viewTitle = this.getActiveViewTitle();
    const searchActive = this._searchOpen || this._searchQuery.length > 0;

    // Preserve focus if user is actively typing inside the search input
    const existingSearch = headerEl.querySelector<HTMLInputElement>('#library-search-input');
    const wasSearchFocused = Boolean(existingSearch && document.activeElement === existingSearch);
    const selectionStart = existingSearch?.selectionStart ?? null;
    const selectionEnd = existingSearch?.selectionEnd ?? null;

    const breadcrumb = activeFolder
      ? buildFolderBreadcrumb(this._folders, activeFolder.id)
      : { chain: [] as PDFFolder[], backTargetId: null as string | null };
    const parentAncestors = breadcrumb.chain;
    const backTargetId = breadcrumb.backTargetId;
    const backParentFolder = backTargetId
      ? this._folders.find(f => f.id === backTargetId)
      : undefined;
    const backLabel = backParentFolder ? backParentFolder.name : tr('Home', 'خانه');
    // In nested folder views the breadcrumb IS the title (back button +
    // full path ending in the current folder). The absolutely-positioned
    // center title is hidden then: with deep nesting the long breadcrumb
    // overlapped the centered title, garbling both into a mixed-up mess.
    // Root-level folders keep the center title (their breadcrumb is short).
    headerEl.classList.toggle('has-category-nav', isCategoryView && parentAncestors.length > 0);

    headerEl.innerHTML = `
      <div class="shelf-header-left">
        ${isCategoryView ? `
          <nav class="shelf-breadcrumbs" aria-label="${tr('Folder path', 'مسیر پوشه')}">
            <button
              type="button"
              class="shelf-back-btn"
              id="shelf-back-btn"
              data-crumb-view="${escapeHtml(backTargetId ?? 'home')}"
              aria-label="${escapeHtml(tr(`Back to ${backLabel}`, `بازگشت به ${backLabel}`))}"
              title="${escapeHtml(tr(`Back to ${backLabel}`, `بازگشت به ${backLabel}`))}"
            >
              ${getIconSvg('arrowLeft', 14, 2)}
              <span class="shelf-back-label" dir="auto">${escapeHtml(backLabel)}</span>
            </button>
            ${parentAncestors.length > 0 ? `
              <span class="shelf-crumb-sep" aria-hidden="true">/</span>
              <button
                type="button"
                class="shelf-crumb-btn"
                data-crumb-view="home"
                title="${escapeHtml(tr('Home', 'خانه'))}"
              >
                <span class="shelf-crumb-label" dir="auto">${escapeHtml(tr('Home', 'خانه'))}</span>
              </button>
              ${parentAncestors.map(anc => `
                <span class="shelf-crumb-sep" aria-hidden="true">/</span>
                <button
                  type="button"
                  class="shelf-crumb-btn"
                  data-crumb-view="${escapeHtml(anc.id)}"
                  title="${escapeHtml(anc.name)}"
                >
                  <span class="shelf-crumb-dot" style="background:${escapeHtml(anc.color)};" aria-hidden="true"></span>
                  <span class="shelf-crumb-label" dir="auto">${escapeHtml(anc.name)}</span>
                </button>
              `).join('')}
              <span class="shelf-crumb-sep" aria-hidden="true">/</span>
              <span class="shelf-crumb-current" aria-current="page" title="${escapeHtml(activeFolder?.name ?? '')}">
                <span class="shelf-crumb-dot" style="background:${escapeHtml(activeFolder?.color ?? '')};" aria-hidden="true"></span>
                <span class="shelf-crumb-label" dir="auto">${escapeHtml(activeFolder?.name ?? '')}</span>
              </span>
            ` : ''}
          </nav>
        ` : ''}
      </div>

      <div class="shelf-header-center">
        ${activeFolder ? `
          <span class="shelf-header-folder-dot" style="background:${escapeHtml(activeFolder.color)};" aria-hidden="true"></span>
        ` : ''}
        <h1 class="shelf-header-title" dir="auto">${escapeHtml(viewTitle)}</h1>
      </div>

      <div class="shelf-header-right">
        <div class="shelf-search-shell ${searchActive ? 'is-open' : ''}">
          ${searchActive ? `
            <span class="shelf-search-leading">${getIconSvg('search', 14, 1.85)}</span>
            <input
              type="search"
              id="library-search-input"
              class="shelf-search-input"
              dir="auto"
              placeholder="${tr('Search shelf…', 'جستجو در کتابخانه…')}"
              value="${escapeHtml(this._searchQuery)}"
              aria-label="${tr('Search documents in library', 'جستجوی اسناد در کتابخانه')}"
              autocomplete="off"
              spellcheck="false"
            />
            <button
              type="button"
              id="library-search-close"
              class="shelf-search-close"
              title="${tr('Close search', 'بستن جستجو')}"
              aria-label="${tr('Close search', 'بستن جستجو')}"
            >
              ${getIconSvg('close', 13, 2)}
            </button>
          ` : `
            <button
              type="button"
              class="shelf-icon-btn"
              id="shelf-search-toggle-btn"
              title="${tr('Search documents', 'جستجوی اسناد')}"
              aria-label="${tr('Search documents', 'جستجوی اسناد')}"
            >
              ${getIconSvg('search', 17, 1.85)}
            </button>
          `}
        </div>

        <button
          type="button"
          class="shelf-icon-btn"
          id="shelf-header-add-btn"
          title="${tr('Create or import', 'ساخت یا وارد کردن')}"
          aria-label="${tr('Create or import', 'ساخت یا وارد کردن')}"
          aria-haspopup="menu"
          aria-expanded="${this._popover?.kind === 'create'}"
        >
          ${getIconSvg('plus', 18, 2)}
        </button>

        <button
          type="button"
          class="shelf-icon-btn"
          id="shelf-view-toggle-btn"
          title="${this._viewMode === 'grid' ? tr('Switch to list view', 'تغییر به نمای فهرست') : tr('Switch to shelf view', 'تغییر به نمای قفسه')}"
          aria-label="${this._viewMode === 'grid' ? tr('Switch to list view', 'تغییر به نمای فهرست') : tr('Switch to shelf view', 'تغییر به نمای قفسه')}"
        >
          ${getIconSvg(this._viewMode === 'grid' ? 'listView' : 'gridView', 17, 1.8)}
        </button>

        <button
          type="button"
          class="shelf-icon-btn"
          id="shelf-header-sort-btn"
          title="${tr('Sort options', 'مرتب‌سازی')}"
          aria-label="${tr('Sort options', 'مرتب‌سازی')}"
          aria-haspopup="menu"
          aria-expanded="${this._popover?.kind === 'sort'}"
        >
          ${getIconSvg('sort', 16, 1.85)}
        </button>

        <div class="shelf-header-app-utils">
          <span class="shelf-header-divider" aria-hidden="true"></span>
          <button
            type="button"
            class="shelf-icon-btn"
            id="shelf-palette-btn"
            title="${t('header.commandPaletteTooltip')}"
            aria-label="${t('header.commandPaletteTooltip')}"
          >
            ${getIconSvg('command', 16, 1.85)}
          </button>
          <button
            type="button"
            class="shelf-icon-btn"
            id="shelf-fullscreen-btn"
            title="${t('view.fullscreen')}"
            aria-label="${t('view.fullscreen')}"
            aria-pressed="${isFullscreen() ? 'true' : 'false'}"
          >
            ${getIconSvg(isFullscreen() ? 'compress' : 'expand', 16, 1.85)}
          </button>
          <button
            type="button"
            class="shelf-icon-btn"
            id="shelf-settings-btn"
            title="${t('settings.title')}"
            aria-label="${t('settings.title')}"
          >
            ${getIconSvg('settings', 16, 1.85)}
          </button>
        </div>
      </div>
    `;

    headerEl.querySelectorAll<HTMLButtonElement>('[data-crumb-view]').forEach(btn => {
      const targetView = btn.getAttribute('data-crumb-view');
      if (!targetView) return;

      btn.addEventListener('click', () => {
        this.setActiveView(targetView);
      });

      // Allow dropping docs, folders, or external PDFs onto breadcrumb ancestors
      btn.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          if (payload.kind === 'folder') {
            const nextParent = targetView === 'home' ? null : targetView;
            if (!canNestFolder(this._folders, payload.id, nextParent)) return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          this.setDropIndicator(btn, 'inside');
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          this.setDropIndicator(btn, 'inside');
          const ancestorFolder = targetView === 'home'
            ? undefined
            : this._folders.find(f => f.id === targetView);
          this.showExternalDropOverlay(
            ancestorFolder
              ? { label: ancestorFolder.name, color: ancestorFolder.color, icon: ancestorFolder.icon || 'folder' }
              : { label: tr('Library', 'کتابخانه'), icon: 'home' }
          );
        }
      });

      btn.addEventListener('dragleave', (e: DragEvent) => {
        this.clearElementDropClasses(btn);
        if (this.isExternalFileDrag(e)) {
          this.showExternalDropOverlay(null);
        }
      });

      btn.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();
          if (payload.kind === 'doc') {
            this.moveDocToFolder(payload.id, targetView === 'home' ? null : targetView);
          } else {
            this.applyFolderReorderOrNest(payload.id, targetView === 'home' ? null : targetView, 'inside');
          }
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();
          this.hideExternalDropOverlay();
          void this.handleExternalFilesDrop(e, targetView === 'home' ? null : targetView, false);
        }
      });
    });

    headerEl.querySelector('#shelf-search-toggle-btn')?.addEventListener('click', () => {
      this._searchOpen = true;
      this.renderStageHeader();
      const input = this._container.querySelector<HTMLInputElement>('#library-search-input');
      input?.focus();
    });

    const searchInput = headerEl.querySelector<HTMLInputElement>('#library-search-input');
    if (searchInput) {
      if (wasSearchFocused) {
        searchInput.focus();
        if (selectionStart !== null && selectionEnd !== null) {
          try { searchInput.setSelectionRange(selectionStart, selectionEnd); } catch (_) {}
        }
      }
      searchInput.addEventListener('input', () => {
        this._searchQuery = searchInput.value;
        this.renderStageBody();
      });
      searchInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          this._searchQuery = '';
          this._searchOpen = false;
          this.renderStageHeader();
          this.renderStageBody();
        }
      });
    }

    headerEl.querySelector('#library-search-close')?.addEventListener('click', () => {
      this._searchQuery = '';
      this._searchOpen = false;
      this.renderStageHeader();
      this.renderStageBody();
    });

    headerEl.querySelector('#shelf-header-add-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      this._popover = this._popover?.kind === 'create'
        ? null
        : { kind: 'create', x: rect.right, y: rect.bottom + 6 };
      this.renderPopoverDOM();
    });

    headerEl.querySelector('#shelf-view-toggle-btn')?.addEventListener('click', () => {
      this._viewMode = this._viewMode === 'grid' ? 'list' : 'grid';
      this.savePreferences();
      this.renderStageHeader();
      this.renderStageBody();
    });

    headerEl.querySelector('#shelf-header-sort-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      this._popover = this._popover?.kind === 'sort'
        ? null
        : { kind: 'sort', x: rect.right, y: rect.bottom + 6 };
      this.renderPopoverDOM();
    });

    headerEl.querySelector('#shelf-palette-btn')?.addEventListener('click', () => {
      store.setCommandPaletteOpen(true);
    });

    headerEl.querySelector('#shelf-fullscreen-btn')?.addEventListener('click', (e) => {
      fullscreenMenu(e.currentTarget as HTMLElement);
    });

    headerEl.querySelector('#shelf-settings-btn')?.addEventListener('click', () => {
      store.setSettingsModalOpen(true);
    });
  }

  private renderQuickActionsStrip(): string {
    const activeFolderId = this.getTargetFolderId();
    return `
      <div class="shelf-quick-actions ${this._activeView === 'home' && !this._searchQuery.trim() ? 'is-home' : ''} ${activeFolderId ? 'has-three-actions' : ''}" role="group" aria-label="${tr('Quick actions', 'عملیات سریع')}">
        <button type="button" class="shelf-action-card" id="shelf-new-notebook-btn">
          <span class="shelf-action-badge is-notebook" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <rect x="4" y="3" width="16" height="18" rx="3" fill="currentColor" fill-opacity="0.18"/>
              <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" stroke="currentColor" stroke-width="1.5"/>
              <path d="M8.5 3.5V20.5" stroke="currentColor" stroke-width="1.5"/>
              <path d="M2.75 7.5H5.5M2.75 11.5H5.5M2.75 15.5H5.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              <path d="M11.5 9H16.5M11.5 12.5H15" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            </svg>
          </span>
          <span class="shelf-action-label">${tr('New Notebook', 'دفترچه جدید')}</span>
        </button>

        <button type="button" class="shelf-action-card" id="shelf-import-file-btn">
          <span class="shelf-action-badge is-import" aria-hidden="true">
            ${getIconSvg('download', 19, 1.9)}
          </span>
          <span class="shelf-action-label">${tr('Import File', 'وارد کردن فایل')}</span>
        </button>

        ${activeFolderId ? `
          <button type="button" class="shelf-action-card" id="shelf-new-subfolder-btn">
            <span class="shelf-action-badge is-subfolder" aria-hidden="true">
              ${getIconSvg('folderPlus', 19, 1.9)}
            </span>
            <span class="shelf-action-label">${tr('New Folder', 'پوشه جدید')}</span>
          </button>
        ` : ''}
      </div>
    `;
  }

  private renderFolderCard(folder: PDFFolder, count: number, childFolderCount: number, index: number): string {
    const safeColor = escapeHtml(folder.color || '#8b5cf6');
    const stagger = Math.min(index, 10) * 28;
    const animClass = this._hasAnimatedShelf ? '' : ' is-entering';
    const subParts: string[] = [];
    if (childFolderCount > 0) {
      subParts.push(tr(
        `${childFolderCount} ${childFolderCount === 1 ? 'folder' : 'folders'}`,
        `${childFolderCount} پوشه`
      ));
    }
    if (count > 0) {
      subParts.push(tr(`${count} ${count === 1 ? 'item' : 'items'}`, `${count} مورد`));
    }
    const subLabel = subParts.length > 0 ? subParts.join(' · ') : tr('Empty folder', 'پوشه خالی');

    return `
      <div
        class="shelf-item-card shelf-folder-card${animClass}"
        data-open-folder="${escapeHtml(folder.id)}"
        draggable="true"
        style="--folder-color:${safeColor}; --stagger:${stagger}ms;"
        tabindex="0"
        role="button"
        aria-label="${escapeHtml(tr(`Open folder ${folder.name}`, `باز کردن پوشه ${folder.name}`))}"
      >
        <div class="shelf-folder-visual" aria-hidden="true">
          <svg class="shelf-folder-svg" viewBox="0 0 220 176" fill="none" xmlns="http://www.w3.org/2000/svg">
            <!-- Back Tab Layer -->
            <path
              class="shelf-folder-back"
              d="M12 24C12 15.1634 19.1634 8 28 8H74.5C80.5 8 86 11.2 89.2 16.3L95.8 26.7C98.2 30.5 102.4 32.8 106.9 32.8H192C200.837 32.8 208 39.9634 208 48.8V148C208 159.046 199.046 168 188 168H32C20.9543 168 12 159.046 12 148V24Z"
              fill="var(--folder-back-fill)"
            />
            <!-- Front Flap Layer -->
            <g class="shelf-folder-flap">
              <rect
                x="12"
                y="40"
                width="196"
                height="128"
                rx="19"
                fill="var(--folder-front-fill)"
              />
              <rect
                x="12"
                y="40"
                width="196"
                height="128"
                rx="19"
                fill="url(#folder-sheen-${escapeHtml(folder.id)})"
              />
              <path
                d="M13 59C13 49.0589 21.0589 41 31 41H189C198.941 41 207 49.0589 207 59V60.5C207 50.5589 198.941 42.5 189 42.5H31C21.0589 42.5 13 50.5589 13 60.5V59Z"
                fill="#FFFFFF"
                fill-opacity="0.38"
              />
            </g>
            <defs>
              <linearGradient id="folder-sheen-${escapeHtml(folder.id)}" x1="110" y1="40" x2="110" y2="168" gradientUnits="userSpaceOnUse">
                <stop stop-color="#FFFFFF" stop-opacity="0.24"/>
                <stop offset="0.6" stop-color="#FFFFFF" stop-opacity="0.02"/>
                <stop offset="1" stop-color="#000000" stop-opacity="0.1"/>
              </linearGradient>
            </defs>
          </svg>
          <span class="shelf-folder-emblem">
            ${getIconSvg(folder.icon || 'folder', 28, 1.65)}
          </span>
        </div>

        <div class="shelf-caption">
          <div class="shelf-caption-title-row">
            <span class="shelf-caption-title" dir="auto">${escapeHtml(folder.name)}</span>
            <button
              type="button"
              class="shelf-chevron-btn"
              data-folder-menu="${escapeHtml(folder.id)}"
              title="${tr('Category options', 'گزینه‌های دسته‌بندی')}"
              aria-label="${escapeHtml(tr(`Options for ${folder.name}`, `گزینه‌های ${folder.name}`))}"
            >
              ${getIconSvg('chevronDown', 13, 2.2)}
            </button>
          </div>
          <div class="shelf-caption-sub tabular-nums">
            ${subLabel}
          </div>
        </div>
      </div>
    `;
  }

  private renderDocumentCover(doc: RecentDocItem, folder?: PDFFolder): string {
    const accentColor = folder?.color || '#6366f1';

    // 1. Notebook with an active hardcover: native full-res img for custom covers, razor-sharp vector SVG for built-in covers
    if (doc.notebook && hasNotebookCover(doc.notebook.cover) && doc.notebook.cover) {
      const cover = doc.notebook.cover;
      const isLand = doc.notebook.orientation === 'landscape';
      if (cover.pattern === 'custom-image' && cover.customImageDataUrl) {
        // Keep the photo lazy-loaded even on personalized covers.
        const lettering = inscriptionSvg(cover.inscription, 120, 160);
        return `
          <div class="shelf-cover-art is-book-cover is-custom-photo ${isLand ? 'is-landscape' : ''}">
            <img
              src="${escapeHtml(cover.customImageDataUrl)}"
              alt="${escapeHtml(doc.name)}"
              class="shelf-cover-img is-custom-cover"
              draggable="false"
              loading="lazy"
              decoding="async"
            />
            ${lettering ? `<svg viewBox="0 0 120 160" aria-hidden="true">${lettering}</svg>` : ''}
          </div>
        `;
      }
      return `
        <div class="shelf-cover-art is-book-cover ${isLand ? 'is-landscape' : ''}">
          ${renderNotebookCoverSvg(cover, {
            landscape: isLand,
            compact: true
          })}
        </div>
      `;
    }

    // 2. Real first-page PDF thumbnail
    if (doc.thumbnailDataUrl) {
      return `
        <div class="shelf-cover-art has-thumb">
          <img
            src="${doc.thumbnailDataUrl}"
            alt="${escapeHtml(doc.name)}"
            class="shelf-cover-img"
            draggable="false"
            loading="lazy"
            decoding="async"
          />
        </div>
      `;
    }

    // 3. Notebook without hardcover: authentic ruled / grid / dotted / dark paper preview
    const nbPaper = doc.notebook?.paper;
    const isNotebookByName = /notebook|quick note/i.test(doc.name);
    if (nbPaper || isNotebookByName) {
      const bg = nbPaper?.paperColor || '#fbfaf6';
      const rule = nbPaper?.lineColor || '#d4d0c5';
      const pat = nbPaper?.pattern || 'lined';
      const hasMargin = nbPaper ? Boolean(nbPaper.margin) : true;
      return `
        <div class="shelf-cover-art is-paper-sheet" data-pattern="${pat}"
             style="--sheet-bg:${bg}; --sheet-rule:${rule};">
          ${hasMargin && pat === 'lined' ? '<span class="shelf-paper-margin" aria-hidden="true"></span>' : ''}
        </div>
      `;
    }

    // 4. Clean minimalist editorial PDF sheet before thumbnail generation
    return `
      <div class="shelf-cover-art is-pdf-sheet" style="--sheet-accent:${escapeHtml(accentColor)};">
        <div class="shelf-pdf-lines" aria-hidden="true">
          <span class="shelf-pdf-line is-head"></span>
          <span class="shelf-pdf-line"></span>
          <span class="shelf-pdf-line"></span>
          <span class="shelf-pdf-line is-short"></span>
        </div>
        <span class="shelf-pdf-mark">PDF</span>
      </div>
    `;
  }

  private renderDocumentCard(doc: RecentDocItem, index: number): string {
    const docFolder = this._folders.find(f => f.id === doc.folderId);
    const isEditing = this._editingDocId === doc.id;
    const trashed = isTrashedDoc(doc);
    const cleanName = doc.name.replace(/\.pdf$/i, '');
    const stagger = Math.min(index, 12) * 26;
    const animClass = this._hasAnimatedShelf ? '' : ' is-entering';

    const secondaryParts: string[] = [];
    if (docFolder) {
      secondaryParts.push(escapeHtml(docFolder.name));
    } else if (!trashed) {
      secondaryParts.push(tr('Unfiled', 'دسته‌بندی‌نشده'));
    }
    if (doc.pageCount && doc.pageCount > 0) {
      secondaryParts.push(tr(`${doc.pageCount} ${doc.pageCount === 1 ? 'pg' : 'pgs'}`, `${doc.pageCount} صفحه`));
    }

    return `
      <div
        class="shelf-item-card shelf-doc-card ${trashed ? 'is-trashed' : ''}${animClass}"
        data-recent-id="${escapeHtml(doc.id)}"
        ${!isEditing && !trashed ? 'draggable="true"' : ''}
        style="--stagger:${stagger}ms;"
      >
        <div class="shelf-cover-frame">
          <span class="shelf-book-spine" aria-hidden="true"></span>
          ${this.renderDocumentCover(doc, docFolder)}
          <span class="shelf-cover-sheen" aria-hidden="true"></span>

          ${!trashed ? `
            <button
              type="button"
              class="shelf-star-btn ${doc.starred ? 'is-starred' : ''}"
              data-toggle-star="${escapeHtml(doc.id)}"
              title="${doc.starred ? tr('Remove star', 'حذف ستاره') : tr('Star document', 'ستاره‌دار کردن')}"
              aria-label="${escapeHtml(doc.starred ? tr(`Unstar ${cleanName}`, `حذف ستاره ${cleanName}`) : tr(`Star ${cleanName}`, `ستاره‌دار کردن ${cleanName}`))}"
              aria-pressed="${Boolean(doc.starred)}"
            >
              ${getIconSvg(doc.starred ? 'starFilled' : 'star', 15, 1.85)}
            </button>
          ` : ''}
        </div>

        <div class="shelf-caption">
          ${isEditing ? `
            <input
              type="text"
              class="shelf-rename-input"
              dir="auto"
              data-rename-input="${escapeHtml(doc.id)}"
              value="${escapeHtml(cleanName)}"
              aria-label="${tr('Rename document', 'تغییر نام سند')}"
            />
          ` : `
            <div class="shelf-caption-title-row">
              <span class="shelf-caption-title" dir="auto" data-title-dbl="${escapeHtml(doc.id)}" title="${escapeHtml(doc.name)}">${escapeHtml(cleanName)}</span>
              <button
                type="button"
                class="shelf-chevron-btn"
                data-doc-menu="${escapeHtml(doc.id)}"
                title="${tr('Document options', 'گزینه‌های سند')}"
                aria-label="${escapeHtml(tr(`Options for ${cleanName}`, `گزینه‌های ${cleanName}`))}"
              >
                ${getIconSvg('chevronDown', 13, 2.2)}
              </button>
            </div>
          `}
          <div class="shelf-caption-date tabular-nums">${this.formatShelfDate(trashed && doc.trashedAt ? doc.trashedAt : doc.lastOpenedAt)}</div>
          <div class="shelf-caption-sub">${secondaryParts.join(' &middot; ')}</div>
        </div>
      </div>
    `;
  }

  private renderDocumentListRow(doc: RecentDocItem): string {
    const docFolder = this._folders.find(f => f.id === doc.folderId);
    const isEditing = this._editingDocId === doc.id;
    const trashed = isTrashedDoc(doc);
    const cleanName = doc.name.replace(/\.pdf$/i, '');

    return `
      <div class="shelf-list-row ${trashed ? 'is-trashed' : ''}" data-recent-id="${escapeHtml(doc.id)}" ${!isEditing && !trashed ? 'draggable="true"' : ''} role="listitem">
        <div class="shelf-list-thumb">
          ${this.renderDocumentCover(doc, docFolder)}
        </div>

        <div class="shelf-list-main">
          ${isEditing ? `
            <input
              type="text"
              class="shelf-rename-input is-list"
              dir="auto"
              data-rename-input="${escapeHtml(doc.id)}"
              value="${escapeHtml(cleanName)}"
              aria-label="${tr('Rename document', 'تغییر نام سند')}"
            />
          ` : `
            <div class="shelf-list-title" dir="auto" data-title-dbl="${escapeHtml(doc.id)}" title="${escapeHtml(doc.name)}">${escapeHtml(cleanName)}</div>
          `}
          <div class="shelf-list-meta">
            <span class="tabular-nums">${this.formatShelfDate(trashed && doc.trashedAt ? doc.trashedAt : doc.lastOpenedAt)}</span>
            <span aria-hidden="true">&middot;</span>
            <span dir="auto">${docFolder ? escapeHtml(docFolder.name) : tr('Unfiled', 'دسته‌بندی‌نشده')}</span>
            ${doc.pageCount ? `
              <span aria-hidden="true">&middot;</span>
              <span class="tabular-nums">${tr(`${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}`, `${doc.pageCount} صفحه`)}</span>
            ` : ''}
          </div>
        </div>

        <div class="shelf-list-actions">
          ${trashed ? `
            <button
              type="button"
              class="shelf-inline-pill-btn"
              data-restore-doc="${escapeHtml(doc.id)}"
              aria-label="${escapeHtml(tr(`Restore ${cleanName}`, `بازیابی ${cleanName}`))}"
            >
              ${getIconSvg('restore', 14, 1.9)}
              <span>${tr('Restore', 'بازیابی')}</span>
            </button>
          ` : `
            <button
              type="button"
              class="shelf-list-star-btn ${doc.starred ? 'is-starred' : ''}"
              data-toggle-star="${escapeHtml(doc.id)}"
              title="${doc.starred ? tr('Remove star', 'حذف ستاره') : tr('Star document', 'ستاره‌دار کردن')}"
              aria-label="${escapeHtml(doc.starred ? tr(`Unstar ${cleanName}`, `حذف ستاره ${cleanName}`) : tr(`Star ${cleanName}`, `ستاره‌دار کردن ${cleanName}`))}"
              aria-pressed="${Boolean(doc.starred)}"
            >
              ${getIconSvg(doc.starred ? 'starFilled' : 'star', 15, 1.85)}
            </button>
          `}

          <button
            type="button"
            class="shelf-icon-btn is-sm"
            data-doc-menu="${escapeHtml(doc.id)}"
            title="${tr('Document options', 'گزینه‌های سند')}"
            aria-label="${escapeHtml(tr(`Options for ${cleanName}`, `گزینه‌های ${cleanName}`))}"
          >
            ${getIconSvg('moreHorizontal', 16)}
          </button>
        </div>
      </div>
    `;
  }

  private renderEmptyState(): string {
    const hasSearch = this._searchQuery.trim().length > 0;

    if (hasSearch) {
      return `
        <div class="shelf-empty">
          <div class="shelf-empty-icon">${getIconSvg('search', 24, 1.65)}</div>
          <h2 class="shelf-empty-title">${tr(`No matches for “${escapeHtml(this._searchQuery.trim())}”`, `نتیجه‌ای برای «${escapeHtml(this._searchQuery.trim())}» پیدا نشد`)}</h2>
          <p class="shelf-empty-desc">${tr('Try another keyword or clear your search.', 'عبارت دیگری جستجو کنید یا جستجو را پاک کنید.')}</p>
          <button type="button" class="shelf-empty-btn" id="empty-clear-search-btn">
            ${tr('Clear search', 'پاک کردن جستجو')}
          </button>
        </div>
      `;
    }

    if (this._activeView === 'trash') {
      return `
        <div class="shelf-empty">
          <div class="shelf-empty-icon">${getIconSvg('trash', 24, 1.65)}</div>
          <h2 class="shelf-empty-title">${tr('Trash is empty', 'سطل زباله خالی است')}</h2>
          <p class="shelf-empty-desc">${tr('Documents moved to Trash stay here until you restore or permanently delete them.', 'اسناد حذف‌شده تا زمان بازیابی یا حذف دائمی در اینجا نگهداری می‌شوند.')}</p>
        </div>
      `;
    }

    if (this._activeView === 'starred') {
      return `
        <div class="shelf-empty">
          <div class="shelf-empty-icon">${getIconSvg('star', 24, 1.65)}</div>
          <h2 class="shelf-empty-title">${tr('No starred documents yet', 'هنوز سند ستاره‌داری ندارید')}</h2>
          <p class="shelf-empty-desc">${tr('Tap the star on any cover to pin your favorite notebooks and PDFs here.', 'برای دسترسی سریع، روی ستاره بالای جلد هر سند یا دفترچه کلیک کنید.')}</p>
        </div>
      `;
    }

    if (this._activeView === 'unfiled') {
      return `
        <div class="shelf-empty">
          <div class="shelf-empty-icon">${getIconSvg('inbox', 24, 1.65)}</div>
          <h2 class="shelf-empty-title">${tr('Everything is organized', 'همه اسناد دسته‌بندی شده‌اند')}</h2>
          <p class="shelf-empty-desc">${tr('New documents without a category will appear here.', 'اسناد جدید بدون دسته‌بندی اینجا نمایش داده می‌شوند.')}</p>
        </div>
      `;
    }

    const activeFolder = this._folders.find(f => f.id === this._activeView);
    if (activeFolder) {
      return `
        <div class="shelf-empty">
          <div class="shelf-empty-icon" style="color:${escapeHtml(activeFolder.color)};">${getIconSvg(activeFolder.icon || 'folder', 26, 1.65)}</div>
          <h2 class="shelf-empty-title">${tr(`No documents in ${escapeHtml(activeFolder.name)}`, `سندی در پوشه ${escapeHtml(activeFolder.name)} نیست`)}</h2>
          <p class="shelf-empty-desc">${tr('Create a notebook above or move existing documents into this category.', 'از بالا یک دفترچه بسازید یا اسناد موجود را به این دسته منتقل کنید.')}</p>
        </div>
      `;
    }

    return `
      <div class="shelf-empty">
        <div class="shelf-empty-icon">${getIconSvg('bookOpen', 26, 1.6)}</div>
        <h2 class="shelf-empty-title">${tr('Your shelf is ready', 'قفسه اسناد شما آماده است')}</h2>
        <p class="shelf-empty-desc">${tr('Start a quick note, open a PDF from your device, or drop any file right onto the shelf.', 'یک یادداشت سریع شروع کنید، فایل PDF باز کنید یا فایل را همین‌جا بکشید و رها کنید.')}</p>
        <div class="shelf-empty-actions">
          <button type="button" class="shelf-empty-btn is-primary" id="empty-sample-pdf-btn">
            ${getIconSvg('sparkles', 14, 1.9)}
            <span>${tr('Try sample PDF', 'امتحان فایل نمونه')}</span>
          </button>
        </div>
      </div>
    `;
  }

  private renderStageBody(): void {
    const bodyEl = this._container.querySelector<HTMLElement>('#shelf-stage-body');
    if (!bodyEl) return;

    this._renderChunkObserver?.disconnect();
    this._renderChunkObserver = null;

    const counts = computeShelfCounts(this._recentDocs, this._folders);
    const stats = folderStatistics(this._folders, counts.byFolder);
    const docs = filterAndSortShelfDocs(
      this._recentDocs,
      this._folders,
      this._activeView,
      this._searchQuery,
      this._sortBy
    );
    const visibleFolders = filterVisibleFolders(this._folders, this._activeView, this._searchQuery);

    const topStripHtml = this._activeView === 'trash'
      ? `
        <div class="shelf-trash-bar">
          <span class="shelf-trash-note">
            ${tr('Deleted documents can be restored anytime or permanently cleared.', 'اسناد موجود در سطل زباله قابل بازیابی یا حذف دائمی هستند.')}
          </span>
          ${counts.trash > 0 ? `
            <button type="button" class="shelf-trash-empty-btn" id="shelf-empty-trash-btn">
              ${getIconSvg('trash', 13, 1.9)}
              <span>${tr('Empty Trash', 'خالی کردن سطل زباله')}</span>
            </button>
          ` : ''}
        </div>
      `
      : this.renderQuickActionsStrip();

    const totalItems = visibleFolders.length + docs.length;
    const batchSize = typeof IntersectionObserver === 'undefined' ? totalItems : 48;
    let rendered = 0;
    const renderFolderRow = (folder: PDFFolder) => {
      const count = stats.totals.get(folder.id) ?? 0;
      const childFolderCount = stats.children.get(folder.id) ?? 0;
      const metaParts: string[] = [tr('Category', 'دسته‌بندی')];
      if (childFolderCount > 0) {
        metaParts.push(tr(`${childFolderCount} ${childFolderCount === 1 ? 'folder' : 'folders'}`, `${childFolderCount} پوشه`));
      }
      metaParts.push(count === 0 ? tr('Empty', 'خالی') : tr(`${count} ${count === 1 ? 'item' : 'items'}`, `${count} مورد`));
      return `
        <div class="shelf-list-row is-folder-row" data-open-folder="${escapeHtml(folder.id)}" draggable="true" role="listitem">
          <div class="shelf-list-folder-badge" style="--folder-color:${escapeHtml(folder.color)};">
            ${getIconSvg(folder.icon || 'folder', 18, 1.75)}
          </div>
          <div class="shelf-list-main">
            <div class="shelf-list-title" dir="auto">${escapeHtml(folder.name)}</div>
            <div class="shelf-list-meta tabular-nums">
              ${metaParts.join(' &middot; ')}
            </div>
          </div>
          <div class="shelf-list-actions">
            <button
              type="button"
              class="shelf-icon-btn is-sm"
              data-folder-menu="${escapeHtml(folder.id)}"
              aria-label="${escapeHtml(tr(`Options for ${folder.name}`, `گزینه‌های ${folder.name}`))}"
            >
              ${getIconSvg('moreHorizontal', 16)}
            </button>
          </div>
        </div>
      `;
    };
    // Bound DOM creation for folder-heavy libraries as well as PDF lists.
    const nextBatch = () => {
      const end = Math.min(totalItems, rendered + batchSize);
      const html: string[] = [];
      for (; rendered < end; rendered++) {
        if (rendered < visibleFolders.length) {
          const folder = visibleFolders[rendered];
          html.push(this._viewMode === 'list'
            ? renderFolderRow(folder)
            : this.renderFolderCard(folder, stats.totals.get(folder.id) ?? 0, stats.children.get(folder.id) ?? 0, rendered));
        } else {
          const doc = docs[rendered - visibleFolders.length];
          html.push(this._viewMode === 'list' ? this.renderDocumentListRow(doc) : this.renderDocumentCard(doc, rendered));
        }
      }
      return html.join('');
    };

    const contentHtml = !totalItems ? this.renderEmptyState() : `
        <div ${this._viewMode === 'list' ? 'class="shelf-list" role="list"' : 'class="shelf-grid"'}>
          ${nextBatch()}
        </div>
        ${rendered < totalItems ? '<div class="shelf-load-sentinel" aria-hidden="true"></div>' : ''}
        ${this._viewMode === 'grid' && !docs.length && visibleFolders.length && !this._searchQuery.trim() ? `
          <div class="shelf-subtle-footer-hint">
            <span>${tr('Drop a PDF anywhere on the shelf, or', 'فایل PDF را اینجا رها کنید، یا')}</span>
            <button type="button" class="shelf-text-link-btn" id="empty-sample-pdf-btn">
              ${tr('try the interactive sample PDF', 'فایل نمونه تعاملی را امتحان کنید')}
            </button>
          </div>
        ` : ''}
      `;

    const showRecent = this._activeView === 'home' && !this._searchQuery.trim();
    const recent = showRecent ? recentOpens(this._recentDocs) : [];
    const collapseKey = 'veditor_recents_collapsed';
    let expanded = true;
    try {
      expanded = localStorage.getItem(collapseKey) !== '1';
    } catch {}
    const recentHtml = showRecent
      ? `
        <section class="shelf-recents ${expanded ? 'is-open' : 'is-collapsed'}" aria-label="${tr('Recently opened documents', 'سندهای اخیر')}">
          <div class="shelf-recents-head">
            <button
              type="button"
              class="shelf-recents-toggle"
              data-recents-toggle
              aria-expanded="${expanded}"
            >
              <span class="shelf-recents-icon" aria-hidden="true">${getIconSvg('clock', 15, 1.9)}</span>
              <span class="shelf-recents-title">${tr('Recents', 'اخیرها')}</span>
              ${recent.length > 0 ? `<span class="shelf-recents-count tabular-nums">&middot; ${recent.length}</span>` : ''}
              <span class="shelf-recents-chevron" aria-hidden="true">${getIconSvg('chevronDown', 13, 2.1)}</span>
            </button>
          </div>
          <div class="shelf-recents-collapse">
            <div class="shelf-recents-collapse-inner">
              ${
                recent.length > 0
                  ? `<div class="shelf-recents-rail" role="list">
                      ${recent
                        .map((doc) => {
                          const docFolder = this._folders.find((f) => f.id === doc.folderId);
                          const cleanName = doc.name.replace(/\.pdf$/i, '');
                          const metaParts: string[] = [this.formatShelfDate(doc.lastOpenedAt)];
                          if (doc.pageCount && doc.pageCount > 0) {
                            metaParts.push(
                              tr(
                                `${doc.pageCount} ${doc.pageCount === 1 ? 'pg' : 'pgs'}`,
                                `${doc.pageCount} صفحه`
                              )
                            );
                          } else if (docFolder) {
                            metaParts.push(escapeHtml(docFolder.name));
                          }
                          return `
                            <button
                              type="button"
                              class="shelf-recent-card"
                              role="listitem"
                              data-open-recent="${escapeHtml(doc.id)}"
                              title="${escapeHtml(doc.name)}"
                            >
                              <span class="shelf-recent-thumb">
                                <span class="shelf-book-spine" aria-hidden="true"></span>
                                ${this.renderDocumentCover(doc, docFolder)}
                              </span>
                              <span class="shelf-recent-info">
                                <span class="shelf-recent-title" dir="auto">${escapeHtml(cleanName)}</span>
                                <span class="shelf-recent-meta tabular-nums">${metaParts.join(' &middot; ')}</span>
                              </span>
                            </button>
                          `;
                        })
                        .join('')}
                    </div>`
                  : `<div class="shelf-recents-empty">${tr('Documents you open will appear here for quick access.', 'سندهایی که باز می‌کنید برای دسترسی سریع اینجا نمایش داده می‌شوند.')}</div>`
              }
            </div>
          </div>
        </section>
      `
      : '';
    bodyEl.innerHTML = `
      ${topStripHtml}
      ${recentHtml}
      ${contentHtml}
    `;

    const recentSection = bodyEl.querySelector<HTMLElement>('.shelf-recents');
    const recentToggle = recentSection?.querySelector<HTMLButtonElement>('[data-recents-toggle]');
    recentToggle?.addEventListener('click', () => {
      if (!recentSection) return;
      const nextOpen = recentSection.classList.contains('is-collapsed');
      recentSection.classList.toggle('is-open', nextOpen);
      recentSection.classList.toggle('is-collapsed', !nextOpen);
      recentToggle.setAttribute('aria-expanded', String(nextOpen));
      try {
        localStorage.setItem(collapseKey, nextOpen ? '0' : '1');
      } catch {}
    });
    const recentRail = recentSection?.querySelector<HTMLElement>('.shelf-recents-rail');
    recentRail?.addEventListener(
      'wheel',
      (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && recentRail.scrollWidth > recentRail.clientWidth + 2) {
          e.preventDefault();
          recentRail.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
    recentSection?.querySelectorAll<HTMLButtonElement>('[data-open-recent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        stopBackgroundThumbnailQueue();
        void this._callbacks.onOpenRecent(btn.dataset.openRecent!);
      });
      btn.addEventListener('contextmenu', (e: MouseEvent) => {
        const docId = btn.dataset.openRecent;
        if (!docId) return;
        e.preventDefault();
        e.stopPropagation();
        this._popover = {
          kind: 'doc',
          docId,
          x: e.clientX,
          y: e.clientY,
          fromContextMenu: true,
        };
        this.renderPopoverDOM();
      });
    });
    this._hasAnimatedShelf = true;
    this.bindStageBodyEvents(bodyEl);
    this.observeVisibleThumbnails(bodyEl);

    if (rendered < totalItems) {
      const listOrGridEl = bodyEl.querySelector<HTMLElement>('.shelf-grid, .shelf-list');
      const sentinelEl = bodyEl.querySelector<HTMLElement>('.shelf-load-sentinel');
      const scrollEl = this._container.querySelector<HTMLElement>('#shelf-scroll');
      if (listOrGridEl && sentinelEl && typeof IntersectionObserver !== 'undefined') {
        const appendNextBatch = () => {
          if (!bodyEl.isConnected || !listOrGridEl.isConnected) {
            this._renderChunkObserver?.disconnect();
            this._renderChunkObserver = null;
            return;
          }
          const tempContainer = document.createElement('div');
          tempContainer.innerHTML = nextBatch();
          this.bindShelfItems(tempContainer);
          this.observeThumbnailElements(tempContainer);

          const frag = document.createDocumentFragment();
          while (tempContainer.firstElementChild) {
            frag.appendChild(tempContainer.firstElementChild);
          }
          listOrGridEl.appendChild(frag);

          if (rendered >= totalItems) {
            sentinelEl.remove();
            this._renderChunkObserver?.disconnect();
            this._renderChunkObserver = null;
          }
        };

        this._renderChunkObserver = new IntersectionObserver(
          (entries, observer) => {
            if (observer !== this._renderChunkObserver) return;
            for (const entry of entries) {
              if (entry.isIntersecting) {
                appendNextBatch();
                break;
              }
            }
          },
          {
            root: scrollEl ?? null,
            rootMargin: '600px 0px',
            threshold: 0.01
          }
        );
        this._renderChunkObserver.observe(sentinelEl);
      }
    }
  }

  private observeVisibleThumbnails(bodyEl: HTMLElement): void {
    stopBackgroundThumbnailQueue();
    this._thumbObserver?.disconnect();
    this._thumbObserver = null;
    this._thumbDocById.clear();
    if (typeof IntersectionObserver === 'undefined' || !isDesktop()) return;

    const scrollEl = this._container.querySelector<HTMLElement>('#shelf-scroll');
    const supportsRanges = Boolean(getElectronBridge()?.readPreviewRange);
    for (const d of this._recentDocs) {
      if (d.filePath && !d.thumbnailDataUrl && (supportsRanges || (d.fileSize ?? 0) <= MAX_THUMBNAIL_BYTES)) {
        this._thumbDocById.set(d.id, d);
      }
    }
    if (this._thumbDocById.size === 0) return;

    const visible = new Map<string, Set<Element>>();
    this._thumbObserver = new IntersectionObserver(
      (entries, observer) => {
        if (this._thumbObserver !== observer) return;
        for (const entry of entries) {
          const docId = entry.target.getAttribute('data-recent-id') || entry.target.getAttribute('data-open-recent');
          if (!docId) continue;
          const doc = this._thumbDocById.get(docId);
          if (!doc?.filePath || doc.thumbnailDataUrl) {
            this._thumbObserver?.unobserve(entry.target);
            continue;
          }
          if (entry.isIntersecting) {
            const targets = visible.get(docId) ?? new Set<Element>();
            targets.add(entry.target);
            visible.set(docId, targets);
            enqueueVisibleThumbnail(docId, doc.filePath, (id, thumb) => {
              this.applyThumbnailUpdate(id, thumb);
            });
          } else {
            const targets = visible.get(docId);
            targets?.delete(entry.target);
            if (!targets?.size) {
              visible.delete(docId);
              dequeueHiddenThumbnail(docId);
            }
          }
        }
      },
      {
        root: scrollEl ?? null,
        rootMargin: '220px 0px',
        threshold: 0.01
      }
    );

    this.observeThumbnailElements(bodyEl);
  }

  private observeThumbnailElements(root: ParentNode): void {
    if (!this._thumbObserver || this._thumbDocById.size === 0) return;
    root.querySelectorAll<HTMLElement>('[data-recent-id], [data-open-recent]').forEach((el) => {
      const id = el.dataset.recentId || el.dataset.openRecent;
      if (id && this._thumbDocById.has(id)) {
        this._thumbObserver!.observe(el);
      }
    });
  }

  private renderPopoverDOM(): void {
    const slot = this._container.querySelector<HTMLElement>('#shelf-popover-slot');
    if (!slot) return;

    // These triggers stay mounted while the menu opens and closes.
    this._container.querySelector('#shelf-header-add-btn')?.setAttribute('aria-expanded', String(this._popover?.kind === 'create'));
    this._container.querySelector('#shelf-header-sort-btn')?.setAttribute('aria-expanded', String(this._popover?.kind === 'sort'));
    slot.querySelector('.context-menu-shield')?.remove();
    if (!this._popover) {
      const existing = slot.querySelector<HTMLElement>('#shelf-active-popover');
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (existing && !reducedMotion) {
        if (!existing.classList.contains('is-closing')) {
          existing.classList.add('is-closing');
          existing.style.pointerEvents = 'none';
          if (this._popoverCloseTimer !== null) {
            window.clearTimeout(this._popoverCloseTimer);
          }
          this._popoverCloseTimer = window.setTimeout(() => {
            this._popoverCloseTimer = null;
            if (!this._popover) {
              slot.innerHTML = '';
            }
          }, 135);
        }
        return;
      }
      if (this._popoverCloseTimer !== null) {
        window.clearTimeout(this._popoverCloseTimer);
        this._popoverCloseTimer = null;
      }
      slot.innerHTML = '';
      return;
    }

    if (this._popoverCloseTimer !== null) {
      window.clearTimeout(this._popoverCloseTimer);
      this._popoverCloseTimer = null;
    }

    let menuHtml = '';

    if (this._popover.kind === 'create') {
      const activeFolderId = this.getTargetFolderId();
      menuHtml = `
        <button type="button" class="shelf-pop-item" data-pop-action="new-notebook">
          ${getIconSvg('notebook', 15, 1.85)}
          <span>${tr('New Notebook & Templates', 'دفترچه جدید و قالب‌ها')}</span>
        </button>
        <button type="button" class="shelf-pop-item" data-pop-action="import-file">
          ${getIconSvg('download', 15, 1.85)}
          <span>${tr('Import PDF File', 'وارد کردن فایل PDF')}</span>
        </button>
        <div class="shelf-pop-divider"></div>
        <button type="button" class="shelf-pop-item" data-pop-action="new-category">
          ${getIconSvg('folderPlus', 15, 1.85)}
          <span>${activeFolderId ? tr('New Subfolder', 'زیرپوشه جدید') : tr('New Category', 'دسته‌بندی جدید')}</span>
        </button>
        <button type="button" class="shelf-pop-item" data-pop-action="sample-pdf">
          ${getIconSvg('sparkles', 15, 1.85)}
          <span>${tr('Try Sample PDF', 'امتحان فایل نمونه')}</span>
        </button>
      `;
    } else if (this._popover.kind === 'sort') {
      const options: Array<{ id: LibrarySortBy; label: string }> = [
        { id: 'recent', label: tr('Recently Opened', 'آخرین بازدید') },
        { id: 'custom', label: tr('Custom Order', 'ترتیب دستی') },
        { id: 'name', label: tr('Name (A–Z)', 'نام (الفبایی)') },
        { id: 'pages', label: tr('Page Count', 'تعداد صفحات') }
      ];
      menuHtml = `
        <div class="shelf-pop-section-label">${tr('Sort by', 'مرتب‌سازی بر اساس')}</div>
        ${options.map(opt => `
          <button type="button" class="shelf-pop-item ${this._sortBy === opt.id ? 'is-selected' : ''}" data-pop-sort="${opt.id}">
            <span class="shelf-pop-check">${this._sortBy === opt.id ? getIconSvg('check', 14, 2.2) : ''}</span>
            <span>${opt.label}</span>
          </button>
        `).join('')}
      `;
    } else if (this._popover.kind === 'folder') {
      const targetFolderId = this._popover.folderId;
      const folder = this._folders.find(f => f.id === targetFolderId);
      if (!folder) {
        slot.innerHTML = '';
        return;
      }
      menuHtml = `
        <button type="button" class="shelf-pop-item" data-pop-open-folder="${escapeHtml(folder.id)}">
          ${getIconSvg('folder', 15, 1.85)}
          <span>${tr('Open Category', 'باز کردن دسته‌بندی')}</span>
        </button>
        <button type="button" class="shelf-pop-item" data-pop-new-subfolder="${escapeHtml(folder.id)}">
          ${getIconSvg('folderPlus', 15, 1.85)}
          <span>${tr('New Subfolder', 'ایجاد زیرپوشه')}</span>
        </button>
        ${folder.parentId ? `
          <button type="button" class="shelf-pop-item" data-pop-move-folder-root="${escapeHtml(folder.id)}">
            ${getIconSvg('arrowUp', 15, 1.9)}
            <span>${tr('Move to Root', 'انتقال به سطح اصلی')}</span>
          </button>
        ` : ''}
        <div class="shelf-pop-divider"></div>
        <button type="button" class="shelf-pop-item is-danger" data-pop-delete-folder="${escapeHtml(folder.id)}">
          ${getIconSvg('trash', 15, 1.85)}
          <span>${tr('Delete Category', 'حذف دسته‌بندی')}</span>
        </button>
      `;
    } else if (this._popover.kind === 'doc') {
      const doc = this._recentDocs.find(d => this._popover?.kind === 'doc' && d.id === this._popover.docId);
      if (!doc) {
        slot.innerHTML = '';
        return;
      }
      const trashed = isTrashedDoc(doc);
      if (trashed) {
        menuHtml = `
          <button type="button" class="shelf-pop-item" data-pop-restore="${escapeHtml(doc.id)}">
            ${getIconSvg('restore', 15, 1.9)}
            <span>${tr('Restore to Library', 'بازیابی به کتابخانه')}</span>
          </button>
          <div class="shelf-pop-divider"></div>
          <button type="button" class="shelf-pop-item is-danger" data-pop-delete-forever="${escapeHtml(doc.id)}">
            ${getIconSvg('trash', 15, 1.85)}
            <span>${tr('Delete Permanently', 'حذف دائمی')}</span>
          </button>
        `;
      } else {
        menuHtml = `
          <button type="button" class="shelf-pop-item" data-pop-open-doc="${escapeHtml(doc.id)}">
            ${getIconSvg('bookOpen', 15, 1.85)}
            <span>${tr('Open', 'باز کردن')}</span>
          </button>
          ${isDesktop() && (doc.filePath || doc.notebook) ? `
            <button type="button" class="shelf-pop-item" data-pop-reveal-doc="${escapeHtml(doc.id)}">
              ${getIconSvg('folder', 15, 1.85)}
              <span>${tr('Open in File Explorer', 'نمایش در فایل‌منیجر')}${doc.filePath ? '' : '…'}</span>
            </button>
          ` : ''}
          <button type="button" class="shelf-pop-item" data-pop-star-doc="${escapeHtml(doc.id)}">
            ${getIconSvg(doc.starred ? 'starFilled' : 'star', 15, 1.85)}
            <span>${doc.starred ? tr('Remove Star', 'حذف ستاره') : tr('Add to Starred', 'افزودن به ستاره‌دارها')}</span>
          </button>
          <button type="button" class="shelf-pop-item" data-pop-rename-doc="${escapeHtml(doc.id)}">
            ${getIconSvg('edit', 15, 1.85)}
            <span>${tr('Rename', 'تغییر نام')}</span>
          </button>
          ${doc.notebook ? `
            <button type="button" class="shelf-pop-item" data-pop-edit-notebook="${escapeHtml(doc.id)}">
              ${getIconSvg('notebook', 15, 1.85)}
              <span>${tr('Edit Cover & Paper', 'ویرایش جلد و کاغذ')}</span>
            </button>
          ` : ''}
          <div class="shelf-pop-divider"></div>
          <div class="shelf-pop-section-label">${tr('Move to Category', 'انتقال به دسته‌بندی')}</div>
          <div class="shelf-pop-scroll-list">
            <button type="button" class="shelf-pop-item ${!doc.folderId ? 'is-selected' : ''}" data-pop-move-doc="${escapeHtml(doc.id)}" data-pop-folder-id="">
              <span class="shelf-pop-dot" style="background:var(--text-muted);"></span>
              <span>${tr('Unfiled', 'دسته‌بندی‌نشده')}</span>
              <span class="shelf-pop-trailing">${!doc.folderId ? getIconSvg('check', 13, 2.2) : ''}</span>
            </button>
            ${buildSidebarFolderTree(this._folders).map(({ folder: f, depth }) => {
              const assigned = doc.folderId === f.id;
              const indent = Math.min(depth, 4) * 12;
              return `
                <button type="button" class="shelf-pop-item ${assigned ? 'is-selected' : ''}" style="${indent > 0 ? `padding-inline-start:${10 + indent}px;` : ''}" data-pop-move-doc="${escapeHtml(doc.id)}" data-pop-folder-id="${escapeHtml(f.id)}">
                  <span class="shelf-pop-dot" style="background:${escapeHtml(f.color)};"></span>
                  <span class="shelf-pop-truncate">${escapeHtml(f.name)}</span>
                  <span class="shelf-pop-trailing">${assigned ? getIconSvg('check', 13, 2.2) : ''}</span>
                </button>
              `;
            }).join('')}
          </div>
          <div class="shelf-pop-divider"></div>
          <button type="button" class="shelf-pop-item is-danger" data-pop-trash-doc="${escapeHtml(doc.id)}">
            ${getIconSvg('trash', 15, 1.85)}
            <span>${tr('Move to Trash', 'انتقال به سطل زباله')}</span>
          </button>
        `;
      }
    }

    const reducedMotion = typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
    const deferEntry = !reducedMotion && typeof requestAnimationFrame === 'function';

    slot.innerHTML = `
      <div class="shelf-popover${deferEntry ? ' is-pre-anim' : ''}" role="menu" id="shelf-active-popover">
        ${menuHtml}
      </div>
    `;

    const pop = slot.querySelector<HTMLElement>('#shelf-active-popover');
    if (pop) {
      // Position inside viewport with safe margin clamping
      const pad = 12;
      const popRect = pop.getBoundingClientRect();
      const fromContextMenu =
        (this._popover.kind === 'doc' || this._popover.kind === 'folder') &&
        Boolean(this._popover.fromContextMenu);
      const isRtl = document.documentElement.dir === 'rtl' || document.body.dir === 'rtl';

      let left: number;
      if (fromContextMenu) {
        addContextMenuShield(pop, () => {
          this._popover = null;
          this.renderPopoverDOM();
        });
        left = isRtl ? this._popover.x - popRect.width : this._popover.x;
      } else {
        left = this._popover.x - popRect.width + 20;
        if (left < pad) left = Math.max(pad, this._popover.x - 16);
      }
      if (left + popRect.width > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - popRect.width - pad);
      }
      if (left < pad) left = pad;

      let top = this._popover.y;
      const maxTop = Math.max(pad, window.innerHeight - popRect.height - pad);
      if (top + popRect.height > window.innerHeight - pad) {
        const flippedTop = fromContextMenu
          ? this._popover.y - popRect.height
          : this._popover.y - popRect.height - 32;
        top = Math.min(maxTop, Math.max(pad, flippedTop));
      }
      if (top < pad) top = pad;
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
      this.bindPopoverEvents(pop);
      if (deferEntry) {
        requestAnimationFrame(() => {
          if (!pop.isConnected) return;
          void pop.offsetWidth;
          pop.classList.remove('is-pre-anim');
        });
      }
    }
  }

  private bindPopoverEvents(pop: HTMLElement): void {
    const close = () => {
      this._popover = null;
      this.renderPopoverDOM();
    };

    pop.querySelectorAll<HTMLButtonElement>('[data-pop-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-pop-action');
        close();
        if (action === 'new-notebook') this.openNotebookDialog();
        else if (action === 'import-file') this._callbacks.onOpenFile(this.getTargetFolderId());
        else if (action === 'new-category') {
          this.openCreateFolderModal(this.getTargetFolderId());
        } else if (action === 'sample-pdf') {
          void this.openSamplePdf();
        }
      });
    });

    pop.querySelectorAll<HTMLButtonElement>('[data-pop-sort]').forEach(btn => {
      btn.addEventListener('click', () => {
        const sort = btn.getAttribute('data-pop-sort') as LibrarySortBy;
        if (sort === 'recent' || sort === 'name' || sort === 'pages' || sort === 'custom') {
          this._sortBy = sort;
          this.savePreferences();
          close();
          this.renderStageBody();
        }
      });
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-open-folder]')?.addEventListener('click', (e) => {
      const id = (e.currentTarget as HTMLElement).getAttribute('data-pop-open-folder');
      close();
      if (id) this.setActiveView(id);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-new-subfolder]')?.addEventListener('click', (e) => {
      const parentId = (e.currentTarget as HTMLElement).getAttribute('data-pop-new-subfolder');
      close();
      if (parentId) this.openCreateFolderModal(parentId);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-move-folder-root]')?.addEventListener('click', (e) => {
      const folderId = (e.currentTarget as HTMLElement).getAttribute('data-pop-move-folder-root');
      close();
      if (folderId) this.applyFolderReorderOrNest(folderId, null, 'inside');
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-delete-folder]')?.addEventListener('click', async (e) => {
      const delId = (e.currentTarget as HTMLElement).getAttribute('data-pop-delete-folder');
      close();
      if (!delId) return;
      const removed = this._folders.find(f => f.id === delId);
      const fallbackParentId = removed?.parentId ?? null;
      this._folders = this._folders
        .filter(f => f.id !== delId)
        .map(f => (f.parentId === delId ? { ...f, parentId: fallbackParentId } : f));
      this._recentDocs = this._recentDocs.map(d => d.folderId === delId ? { ...d, folderId: null } : d);
      if (this._activeView === delId) {
        this._activeView = fallbackParentId ?? 'home';
      }
      const deletedCanon = removed?.path ? canonicalizeFilePath(removed.path) : '';
      const linkedMatch = deletedCanon
        ? getStoredLibraryFolderPaths().find((p) => (canonicalizeFilePath(p) || p) === deletedCanon)
        : undefined;
      if (linkedMatch) {
        await removeStoredLibraryFolderPath(linkedMatch);
      }
      this.renderSidebarContent();
      this.renderStageHeader();
      this.renderStageBody();
      await deleteFolder(delId);
      showToast(
        linkedMatch
          ? tr('Category deleted and folder disconnected', 'دسته‌بندی حذف و اتصال پوشه قطع شد')
          : tr('Category deleted', 'دسته‌بندی حذف شد'),
        'info'
      );
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-open-doc]')?.addEventListener('click', async (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-open-doc');
      close();
      if (docId) {
        stopBackgroundThumbnailQueue();
        await this._callbacks.onOpenRecent(docId);
      }
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-reveal-doc]')?.addEventListener('click', (e) => {
      const id = (e.currentTarget as HTMLElement).dataset.popRevealDoc;
      const doc = this._recentDocs.find(item => item.id === id);
      close();
      if (doc) void revealDocument(doc.id, doc.filePath);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-star-doc]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-star-doc');
      close();
      if (docId) this.handleToggleStar(docId);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-rename-doc]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-rename-doc');
      close();
      if (docId) this.startInlineRename(docId);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-edit-notebook]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-edit-notebook');
      close();
      const target = docId ? this._recentDocs.find(d => d.id === docId) : undefined;
      if (target?.notebook) {
        this.openEditNotebookDialog(target);
      }
    });

    pop.querySelectorAll<HTMLButtonElement>('[data-pop-move-doc]').forEach(btn => {
      btn.addEventListener('click', () => {
        const docId = btn.getAttribute('data-pop-move-doc');
        const folderIdRaw = btn.getAttribute('data-pop-folder-id');
        const targetFolderId = folderIdRaw ? folderIdRaw : null;
        close();
        if (!docId) return;
        this._recentDocs = this._recentDocs.map(d =>
          d.id === docId ? { ...d, folderId: targetFolderId } : d
        );
        this.renderSidebarContent();
        this.renderStageBody();
        void assignDocToFolder(docId, targetFolderId);
      });
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-trash-doc]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-trash-doc');
      close();
      if (docId) this.handleMoveToTrash(docId);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-restore]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-restore');
      close();
      if (docId) this.handleRestoreFromTrash(docId);
    });

    pop.querySelector<HTMLButtonElement>('[data-pop-delete-forever]')?.addEventListener('click', (e) => {
      const docId = (e.currentTarget as HTMLElement).getAttribute('data-pop-delete-forever');
      close();
      if (docId) this.handleDeletePermanently(docId);
    });
  }

  private setActiveView(view: ShelfView): void {
    if (this._activeView === view && !this._mobileDrawerOpen) return;
    this._activeView = view;
    // Reveal the active folder in the sidebar tree: expand its ancestors so
    // the highlighted category row is actually visible at any depth.
    if (view !== 'home' && view !== 'starred' && view !== 'unfiled' && view !== 'trash') {
      for (const anc of getFolderAncestors(this._folders, view)) {
        this._collapsedFolderIds.delete(anc.id);
      }
    }
    this._popover = null;
    this._mobileDrawerOpen = false;
    this._hasAnimatedShelf = false;
    this.syncSidebarClasses();
    this.renderSidebarContent();
    this.renderStageHeader();
    this.renderStageBody();
    this.renderPopoverDOM();
  }

  private handleToggleStar(docId: string): void {
    const target = this._recentDocs.find(d => d.id === docId);
    if (!target) return;
    const nextStar = !target.starred;
    const cleanName = target.name.replace(/\.pdf$/i, '');
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    this._recentDocs = this._recentDocs.map(d =>
      d.id === docId ? { ...d, starred: nextStar } : d
    );
    this.renderSidebarContent();
    void toggleStarRecentDocument(docId, nextStar);

    if (nextStar && !reducedMotion) {
      const starTile = this._container.querySelector<HTMLElement>('.shelf-tile.is-tone-starred');
      if (starTile) {
        starTile.classList.remove('is-star-pulse');
        void starTile.offsetWidth;
        starTile.classList.add('is-star-pulse');
        window.setTimeout(() => starTile.classList.remove('is-star-pulse'), 480);
      }
    }

    const starBtns = Array.from(
      this._container.querySelectorAll<HTMLButtonElement>('[data-toggle-star]')
    ).filter(b => b.getAttribute('data-toggle-star') === docId);

    // Removing a star inside the Starred view fades the card out smoothly before re-rendering.
    if (this._activeView === 'starred' && !nextStar) {
      for (const btn of starBtns) {
        btn.innerHTML = getIconSvg('star', 15, 1.85);
        btn.classList.remove('is-starred', 'is-star-animating', 'is-popping');
        btn.classList.add('is-unstar-animating');
        btn.setAttribute('aria-pressed', 'false');
      }
      if (reducedMotion) {
        this.renderStageBody();
        return;
      }
      const leavingCards = Array.from(
        this._container.querySelectorAll<HTMLElement>('.shelf-doc-card, .shelf-list-row')
      ).filter(el => el.getAttribute('data-recent-id') === docId);
      for (const card of leavingCards) {
        card.classList.add('is-leaving-starred');
      }
      window.setTimeout(() => {
        if (this._container.isConnected && this._activeView === 'starred') {
          this.renderStageBody();
        }
      }, 220);
      return;
    }

    if (starBtns.length > 0) {
      const label = nextStar
        ? tr(`Unstar ${cleanName}`, `حذف ستاره ${cleanName}`)
        : tr(`Star ${cleanName}`, `ستاره‌دار کردن ${cleanName}`);
      const title = nextStar ? tr('Remove star', 'حذف ستاره') : tr('Star document', 'ستاره‌دار کردن');

      for (const btn of starBtns) {
        btn.innerHTML = getIconSvg(nextStar ? 'starFilled' : 'star', 15, 1.85);
        btn.classList.toggle('is-starred', nextStar);
        btn.setAttribute('title', title);
        btn.setAttribute('aria-label', label);
        btn.setAttribute('aria-pressed', String(nextStar));

        if (!reducedMotion) {
          btn.classList.remove('is-star-animating', 'is-unstar-animating', 'is-popping');
          void btn.offsetWidth;
          const animClass = nextStar ? 'is-star-animating' : 'is-unstar-animating';
          btn.classList.add(animClass);
          window.setTimeout(
            () => btn.classList.remove(animClass),
            nextStar ? 560 : 280
          );
          if (nextStar) {
            this.spawnStarBurst(btn);
          }
        }
      }
      return;
    }

    this.renderStageBody();
  }

  private spawnStarBurst(anchorEl: HTMLElement): void {
    const rect = anchorEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const burst = document.createElement('div');
    burst.className = 'shelf-star-burst';
    burst.setAttribute('aria-hidden', 'true');
    burst.style.left = `${rect.left + rect.width / 2}px`;
    burst.style.top = `${rect.top + rect.height / 2}px`;

    const ring = document.createElement('span');
    ring.className = 'shelf-star-ring';
    burst.appendChild(ring);

    const angles = [0, 60, 120, 180, 240, 300];
    angles.forEach((deg, idx) => {
      const spark = document.createElement('span');
      spark.className = 'shelf-star-spark';
      spark.style.setProperty('--angle', `${deg}deg`);
      spark.style.setProperty('--dist', idx % 2 === 0 ? '22px' : '17px');
      spark.style.setProperty('--spark-delay', `${(idx % 3) * 22}ms`);
      burst.appendChild(spark);
    });

    document.body.appendChild(burst);
    window.setTimeout(() => {
      burst.remove();
    }, 600);
  }

  private async playEmptyTrashAnimation(bodyEl: HTMLElement): Promise<void> {
    const itemEls = Array.from(
      bodyEl.querySelectorAll<HTMLElement>('.shelf-doc-card.is-trashed, .shelf-list-row.is-trashed')
    );

    const vh = window.innerHeight || 800;
    const vw = window.innerWidth || 1200;
    const visibleItems: Array<{ el: HTMLElement; rect: DOMRect }> = [];
    const overflowItems: HTMLElement[] = [];

    for (const el of itemEls) {
      const r = el.getBoundingClientRect();
      const inView =
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > -40 &&
        r.top < vh + 40 &&
        r.right > -40 &&
        r.left < vw + 40;
      if (inView && visibleItems.length < 14) {
        visibleItems.push({ el, rect: r });
      } else {
        overflowItems.push(el);
      }
    }

    const stage = document.createElement('div');
    stage.className = 'trash-empty-stage';
    stage.setAttribute('aria-hidden', 'true');
    stage.innerHTML = `
      <div class="trash-empty-backdrop"></div>
      <div class="trash-bin-hero">
        <div class="trash-bin-glow"></div>
        <div class="trash-bin-ring"></div>
        <div class="trash-bin-assembly">
          <div class="trash-bin-puffs"></div>
          <div class="trash-bin-lid">
            <svg viewBox="0 0 120 34" width="120" height="34" fill="none" aria-hidden="true">
              <path d="M44 12V7.5C44 5.567 45.567 4 47.5 4H72.5C74.433 4 76 5.567 76 7.5V12" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/>
              <rect x="8" y="12" width="104" height="14" rx="7" class="trash-svg-lid-bar"/>
              <rect x="16" y="14.5" width="88" height="3" rx="1.5" class="trash-svg-highlight"/>
            </svg>
          </div>
          <div class="trash-bin-body">
            <div class="trash-bin-mouth"></div>
            <svg viewBox="0 0 104 98" width="104" height="98" fill="none" aria-hidden="true">
              <path d="M8 6H96L87.5 85.5C86.9 91.4 81.9 96 76 96H28C22.1 96 17.1 91.4 16.5 85.5L8 6Z" class="trash-svg-can"/>
              <path d="M12 10H92" stroke="rgba(255,255,255,0.22)" stroke-width="2" stroke-linecap="round"/>
              <line x1="34" y1="24" x2="36.5" y2="79" class="trash-svg-rib" stroke-width="4" stroke-linecap="round"/>
              <line x1="52" y1="24" x2="52" y2="79" class="trash-svg-rib" stroke-width="4" stroke-linecap="round"/>
              <line x1="70" y1="24" x2="67.5" y2="79" class="trash-svg-rib" stroke-width="4" stroke-linecap="round"/>
            </svg>
          </div>
        </div>
        <div class="trash-bin-caption" dir="auto">${tr('Emptying Trash…', 'در حال خالی کردن سطل زباله…')}</div>
      </div>
    `;
    document.body.appendChild(stage);

    const timers: number[] = [];
    const waitMs = (ms: number) =>
      new Promise<void>((resolve) => {
        const id = window.setTimeout(resolve, ms);
        timers.push(id);
      });

    try {
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      stage.classList.add('is-entering', 'is-lid-open');

      for (const el of overflowItems) {
        el.style.transition = 'opacity 220ms ease, transform 220ms ease';
        el.style.opacity = '0';
        el.style.transform = 'scale(0.88)';
      }

      await waitMs(170);

      const assembly = stage.querySelector<HTMLElement>('.trash-bin-assembly');
      const puffsEl = stage.querySelector<HTMLElement>('.trash-bin-puffs');
      const bodyBox = stage.querySelector<HTMLElement>('.trash-bin-body');
      const captionEl = stage.querySelector<HTMLElement>('.trash-bin-caption');

      const binRect = bodyBox?.getBoundingClientRect();
      const mouthX = binRect && binRect.width > 0 ? binRect.left + binRect.width / 2 : vw / 2;
      const mouthY = binRect && binRect.height > 0 ? binRect.top + 14 : vh / 2 - 20;

      const triggerBinGulp = () => {
        if (assembly && typeof assembly.animate === 'function') {
          assembly.animate(
            [
              { transform: 'scale(1, 1)' },
              { transform: 'scale(1.1, 0.91)', offset: 0.35 },
              { transform: 'scale(0.97, 1.04)', offset: 0.72 },
              { transform: 'scale(1, 1)' }
            ],
            { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          );
        }
        if (puffsEl) {
          for (let p = 0; p < 3; p++) {
            const dot = document.createElement('span');
            dot.className = 'trash-puff-dot';
            const angle = -65 + p * 65 + (Math.random() * 18 - 9);
            const dist = 26 + Math.random() * 16;
            const px = Math.sin((angle * Math.PI) / 180) * dist;
            const py = -Math.cos((angle * Math.PI) / 180) * dist;
            dot.style.setProperty('--px', `${px.toFixed(1)}px`);
            dot.style.setProperty('--py', `${py.toFixed(1)}px`);
            puffsEl.appendChild(dot);
            const rmId = window.setTimeout(() => dot.remove(), 400);
            timers.push(rmId);
          }
        }
      };

      const clonePromises: Promise<unknown>[] = [];
      const maxStagger = Math.min(280, visibleItems.length * 46);
      const stepDelay = visibleItems.length > 1 ? maxStagger / (visibleItems.length - 1) : 0;

      visibleItems.forEach(({ el, rect }, idx) => {
        const cloneWrap = document.createElement('div');
        cloneWrap.className = 'trash-flying-doc';
        cloneWrap.style.left = `${rect.left}px`;
        cloneWrap.style.top = `${rect.top}px`;
        cloneWrap.style.width = `${rect.width}px`;
        cloneWrap.style.height = `${rect.height}px`;

        const visualSource = el.querySelector<HTMLElement>('.shelf-cover-frame') ?? el;
        const cloneInner = visualSource.cloneNode(true) as HTMLElement;
        cloneInner.removeAttribute('id');
        cloneInner.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
        cloneInner.style.margin = '0';
        cloneWrap.appendChild(cloneInner);

        el.style.visibility = 'hidden';
        stage.appendChild(cloneWrap);

        const startX = rect.left + rect.width / 2;
        const startY = rect.top + rect.height / 2;
        const dx = mouthX - startX;
        const dy = mouthY - startY;
        const dist = Math.hypot(dx, dy);
        const arcLift = Math.min(132, Math.max(52, dist * 0.22));
        const tilt = Math.max(-26, Math.min(26, dx * 0.045));
        const delay = Math.round(idx * stepDelay);
        const duration = 450 + (idx % 3) * 32;

        if (typeof cloneWrap.animate === 'function') {
          const anim = cloneWrap.animate(
            [
              {
                transform: 'translate3d(0px, 0px, 0px) scale(1) rotate(0deg)',
                opacity: 1
              },
              {
                transform: `translate3d(${(dx * 0.34).toFixed(1)}px, ${(dy * 0.22 - arcLift).toFixed(1)}px, 0px) scale(0.84) rotate(${(tilt * 0.65).toFixed(1)}deg)`,
                opacity: 1,
                offset: 0.32
              },
              {
                transform: `translate3d(${(dx * 0.94).toFixed(1)}px, ${(dy * 0.88 - 18).toFixed(1)}px, 0px) scale(0.32) rotate(${tilt.toFixed(1)}deg)`,
                opacity: 0.92,
                offset: 0.78
              },
              {
                transform: `translate3d(${dx.toFixed(1)}px, ${(dy + 10).toFixed(1)}px, 0px) scale(0.05) rotate(${(tilt * 1.2).toFixed(1)}deg)`,
                opacity: 0
              }
            ],
            {
              duration,
              delay,
              easing: 'cubic-bezier(0.32, 0.04, 0.26, 1)',
              fill: 'forwards'
            }
          );
          clonePromises.push(anim.finished.catch(() => undefined));
        }

        const gulpId = window.setTimeout(triggerBinGulp, delay + Math.round(duration * 0.76));
        timers.push(gulpId);
      });

      if (clonePromises.length > 0) {
        await Promise.allSettled(clonePromises);
      } else {
        await waitMs(180);
      }

      stage.classList.remove('is-lid-open');
      stage.classList.add('is-done');
      if (captionEl) {
        captionEl.textContent = tr('All clean', 'پاک‌سازی شد');
      }
      await waitMs(280);

      stage.classList.add('is-exiting');
      await waitMs(220);
    } finally {
      for (const id of timers) {
        window.clearTimeout(id);
      }
      stage.remove();
    }
  }

  private handleMoveToTrash(docId: string): void {
    const now = Date.now();
    this._recentDocs = this._recentDocs.map(d =>
      d.id === docId ? { ...d, trashedAt: now } : d
    );
    this.renderSidebarContent();
    this.renderStageBody();
    void trashRecentDocument(docId);
    showToast(tr('Moved to Trash', 'به سطل زباله منتقل شد'), 'info');
  }

  private handleRestoreFromTrash(docId: string): void {
    this._recentDocs = this._recentDocs.map(d =>
      d.id === docId ? { ...d, trashedAt: null } : d
    );
    this.renderSidebarContent();
    this.renderStageBody();
    void restoreRecentDocument(docId);
    showToast(tr('Restored to Library', 'به کتابخانه بازیابی شد'), 'success');
  }

  private handleDeletePermanently(docId: string): void {
    this._recentDocs = this._recentDocs.filter(d => d.id !== docId);
    this.renderSidebarContent();
    this.renderStageBody();
    void deleteRecentDocument(docId);
    showToast(tr('Deleted permanently', 'به‌صورت دائمی حذف شد'), 'info');
  }

  private startInlineRename(docId: string): void {
    this._editingDocId = docId;
    this.renderStageBody();
    const input = this._container.querySelector<HTMLInputElement>(`[data-rename-input="${docId}"]`);
    if (input) {
      input.focus();
      input.select();
    }
  }

  private getTargetFolderId(): string | null {
    return resolveTargetFolderId(this._activeView, this._folders);
  }

  private async openSamplePdf(): Promise<void> {
    const targetFolderId = this.getTargetFolderId();
    try {
      const bytes = await generateSamplePDF();
      await this._callbacks.onOpenBytes('Welcome to veditor.pdf', bytes, undefined, targetFolderId);
    } catch (err) {
      console.error('Error generating sample PDF:', err);
    }
  }

  private isNarrowViewport(): boolean {
    // Match the drawer media query even when the shelf is inside the add-tab dialog.
    return window.matchMedia('(max-width: 860px)').matches;
  }

  private openCreateFolderModal(parentId: string | null): void {
    this._createFolderParentId = parentId && this._folders.some(f => f.id === parentId)
      ? parentId
      : null;
    this._showCreateFolderModal = true;
    this.updateFolderModalDOM();
  }

  private moveDocToFolder(docId: string, targetFolderId: string | null): void {
    const doc = this._recentDocs.find(d => d.id === docId);
    if (!doc || (doc.folderId ?? null) === targetFolderId) return;

    this._recentDocs = this._recentDocs.map(d =>
      d.id === docId ? { ...d, folderId: targetFolderId } : d
    );
    this.renderSidebarContent();
    this.renderStageBody();
    void assignDocToFolder(docId, targetFolderId);

    const targetFolder = targetFolderId ? this._folders.find(f => f.id === targetFolderId) : undefined;
    const label = targetFolder
      ? tr(`Moved to “${targetFolder.name}”`, `به پوشه «${targetFolder.name}» منتقل شد`)
      : tr('Moved to Unfiled', 'به دسته‌بندی‌نشده منتقل شد');
    showToast(label, 'success');
  }

  private applyDocReorder(sourceId: string, targetId: string, position: 'before' | 'after'): void {
    if (sourceId === targetId) return;
    const visibleDocs = filterAndSortShelfDocs(
      this._recentDocs,
      this._folders,
      this._activeView,
      this._searchQuery,
      this._sortBy
    );
    const visibleIds = visibleDocs.map(d => d.id);
    if (!visibleIds.includes(sourceId) || !visibleIds.includes(targetId)) return;

    const next = reorderShelfDocs(this._recentDocs, visibleIds, sourceId, targetId, position);
    this._recentDocs = next;
    if (this._sortBy !== 'custom') {
      this._sortBy = 'custom';
      this.savePreferences();
    }
    this.renderStageBody();

    const orderedIds = [...next]
      .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
      .map(d => d.id);
    void reorderRecentDocuments(orderedIds);
  }

  private applyFolderReorderOrNest(
    sourceId: string,
    targetId: string | null,
    position: FolderDropPosition
  ): void {
    const next = reorderOrNestFolder(this._folders, sourceId, targetId, position);
    const changed =
      next.length === this._folders.length &&
      next.some((f, idx) => {
        const prev = this._folders[idx];
        return !prev || prev.id !== f.id || (prev.parentId ?? null) !== (f.parentId ?? null) || prev.order !== f.order;
      });
    if (!changed) return;

    const prevSource = this._folders.find(f => f.id === sourceId);
    const nextSource = next.find(f => f.id === sourceId);
    const reparented = (prevSource?.parentId ?? null) !== (nextSource?.parentId ?? null);

    if (position === 'inside' && targetId) {
      this._collapsedFolderIds.delete(targetId);
    }

    this._folders = next;
    this.renderSidebarContent();
    this.renderStageHeader();
    this.renderStageBody();
    void saveFolders(next);

    if (reparented && nextSource) {
      if (nextSource.parentId) {
        const parent = next.find(f => f.id === nextSource.parentId);
        if (parent) {
          showToast(
            tr(`Moved “${nextSource.name}” inside “${parent.name}”`, `پوشه «${nextSource.name}» به درون «${parent.name}» منتقل شد`),
            'success'
          );
        }
      } else {
        showToast(
          tr(`Moved “${nextSource.name}” to root`, `پوشه «${nextSource.name}» به سطح اصلی منتقل شد`),
          'success'
        );
      }
    }
  }

  private clearElementDropClasses(el: HTMLElement): void {
    el.classList.remove('is-drop-inside', 'is-drop-before', 'is-drop-after');
  }

  private setDropIndicator(target: HTMLElement, pos: FolderDropPosition): void {
    this._container
      .querySelectorAll<HTMLElement>('.is-drop-inside, .is-drop-before, .is-drop-after')
      .forEach(el => {
        if (el !== target) this.clearElementDropClasses(el);
      });
    target.classList.toggle('is-drop-inside', pos === 'inside');
    target.classList.toggle('is-drop-before', pos === 'before');
    target.classList.toggle('is-drop-after', pos === 'after');
  }

  private resolveInternalDragPayload(e?: DragEvent): ShelfDragPayload | null {
    if (this._dragPayload) return this._dragPayload;
    if (!e?.dataTransfer) return null;
    try {
      const fromMime = parseShelfDragPayload(e.dataTransfer.getData(INTERNAL_SHELF_DRAG_MIME));
      if (fromMime) return fromMime;
    } catch (_) {}
    return null;
  }

  private isExternalFileDrag(e: DragEvent): boolean {
    return isExternalFileDragTypes(e.dataTransfer?.types, this._dragPayload !== null);
  }

  private showExternalDropOverlay(
    target?: { label: string; color?: string; icon?: string } | null
  ): void {
    const dropOverlay = this._container.querySelector<HTMLElement>('#shelf-drop-overlay');
    if (!dropOverlay) return;
    const iconEl = dropOverlay.querySelector<HTMLElement>('#shelf-drop-icon');
    const titleEl = dropOverlay.querySelector<HTMLElement>('#shelf-drop-title');
    const subEl = dropOverlay.querySelector<HTMLElement>('#shelf-drop-sub');

    dropOverlay.classList.add('is-visible');
    if (target) {
      dropOverlay.classList.add('has-folder-target');
      if (target.color) {
        dropOverlay.style.setProperty('--drop-target-color', target.color);
      } else {
        dropOverlay.style.removeProperty('--drop-target-color');
      }
      if (iconEl) iconEl.innerHTML = getIconSvg(target.icon || 'folder', 20, 1.85);
      if (titleEl) {
        titleEl.textContent = tr(
          `Drop PDF into “${target.label}”`,
          `رها کردن PDF در «${target.label}»`
        );
      }
      if (subEl) {
        subEl.textContent = tr(
          'Files will be added straight to this folder',
          'فایل‌ها مستقیماً به این پوشه اضافه می‌شوند'
        );
      }
      return;
    }

    dropOverlay.classList.remove('has-folder-target');
    dropOverlay.style.removeProperty('--drop-target-color');
    const activeFolderId = this.getTargetFolderId();
    const activeFolder = activeFolderId ? this._folders.find(f => f.id === activeFolderId) : undefined;
    if (iconEl) iconEl.innerHTML = getIconSvg('fileUp', 20, 1.85);
    if (activeFolder) {
      if (titleEl) {
        titleEl.textContent = tr(
          `Drop PDF into “${activeFolder.name}”`,
          `رها کردن PDF در «${activeFolder.name}»`
        );
      }
      if (subEl) {
        subEl.textContent = tr(
          'Opens immediately, or hover any subfolder to file it there',
          'بلافاصله باز می‌شود، یا روی هر زیرپوشه رها کنید'
        );
      }
    } else {
      if (titleEl) {
        titleEl.textContent = tr('Drop PDF to open', 'فایل PDF را اینجا رها کنید');
      }
      if (subEl) {
        subEl.textContent = tr(
          'Or drop directly onto any folder to file it',
          'یا مستقیماً روی هر پوشه رها کنید'
        );
      }
    }
  }

  private hideExternalDropOverlay(): void {
    this._dragDepth = 0;
    const dropOverlay = this._container.querySelector<HTMLElement>('#shelf-drop-overlay');
    if (!dropOverlay) return;
    dropOverlay.classList.remove('is-visible', 'has-folder-target');
    dropOverlay.style.removeProperty('--drop-target-color');
  }

  private async handleExternalFilesDrop(
    e: DragEvent,
    targetFolderId: string | null,
    openIfSingle: boolean
  ): Promise<void> {
    const dt = e.dataTransfer;
    if (!dt) return;

    // Capture File objects and FileSystemFileHandle promises synchronously before any await
    // (browsers clear DataTransfer immediately after the drop event tick completes).
    const rawFiles = Array.from(dt.files ?? []);
    const handlePromises: Array<Promise<FileSystemFileHandle | null>> = [];
    if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i] as DataTransferItem & {
          getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
        };
        if (item.kind === 'file' && typeof item.getAsFileSystemHandle === 'function') {
          handlePromises.push(
            item
              .getAsFileSystemHandle()
              .then(entry => (entry && entry.kind === 'file' ? (entry as FileSystemFileHandle) : null))
              .catch(() => null)
          );
        } else {
          handlePromises.push(Promise.resolve(null));
        }
      }
    }

    if (rawFiles.length === 0) return;

    const resolvedHandles = handlePromises.length > 0 ? await Promise.all(handlePromises) : [];
    const pdfEntries: Array<{ file: File; handle: FileSystemFileHandle | null }> = [];
    rawFiles.forEach((file, idx) => {
      if (isPdfFileNameOrType(file.name, file.type)) {
        pdfEntries.push({ file, handle: resolvedHandles[idx] ?? null });
      }
    });

    if (pdfEntries.length === 0) {
      showToast(tr('Only PDF files can be added here', 'فقط فایل‌های PDF قابل افزودن هستند'), 'info');
      return;
    }

    // Dropping a single PDF onto the open shelf stage (not onto a specific folder) opens it right away
    if (openIfSingle && pdfEntries.length === 1) {
      const { file, handle } = pdfEntries[0];
      await this._callbacks.onOpenDroppedFile(file, handle, targetFolderId);
      return;
    }

    // Dropping directly onto a folder card / sidebar category / breadcrumb (or multi-PDF drop)
    // imports each PDF straight into the target folder and keeps the user on the library shelf.
    let importedCount = 0;
    let firstFileName = '';
    for (const { file, handle } of pdfEntries) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.byteLength < 8) continue;
        const nativePath = getNativePathForDroppedFile(file);

        let pageCount = 0;
        try {
          const parsed = await PDFDocument.load(bytes, { ignoreEncryption: true });
          pageCount = parsed.getPageCount();
        } catch (_) {
          // Leave pageCount as 0 if encrypted or non-standard; full parser reads it on open
        }

        const existingMatch = nativePath ? await findExistingDocByPath(nativePath) : {};
        const existingSession = existingMatch.session;
        const existingRecent = existingMatch.recent;
        // A folder drop must not replace the bytes or dirty state of a known file.
        if (existingSession && existingRecent) {
          await assignDocToFolder(existingSession.id, targetFolderId ?? existingRecent.folderId ?? null);
          importedCount++;
          if (!firstFileName) firstFileName = file.name.replace(/\.pdf$/i, '');
          continue;
        }
        const docId = existingSession?.id ?? existingRecent?.id ?? createDocumentId();
        const now = Date.now();
        const session: DocumentSession = {
          id: docId,
          name: file.name,
          fileData: bytes,
          pageCount: pageCount || existingSession?.pageCount || existingRecent?.pageCount || 0,
          pages: existingSession?.pages ?? [],
          bookmarks: existingSession?.bookmarks ?? [],
          annotations: existingSession?.annotations ?? {},
          annotationsInitialized: existingSession?.annotationsInitialized,
          importedAnnotationIds: existingSession?.importedAnnotationIds,
          layers: existingSession?.layers ?? {},
          activePageIndex: existingSession?.activePageIndex ?? 0,
          savedScrollTop: existingSession?.savedScrollTop,
          savedScrollLeft: existingSession?.savedScrollLeft,
          createdAt: existingSession?.createdAt ?? now,
          lastModifiedAt: now,
          lastSavedAt: now,
          notebook: existingSession?.notebook ?? existingRecent?.notebook,
          nativeFilePath: nativePath ?? existingSession?.nativeFilePath ?? existingRecent?.filePath
        };
        await saveDocumentSession(session, {
          includeBytes: true,
          folderId: targetFolderId ?? existingRecent?.folderId ?? null
        });
        if (handle) {
          rememberFileHandle(docId, handle);
        }
        if (!firstFileName) firstFileName = file.name.replace(/\.pdf$/i, '');
        importedCount++;
      } catch (err) {
        console.warn('Could not import dropped PDF:', file.name, err);
      }
    }

    if (importedCount === 0) {
      showToast(tr('Could not import the dropped PDF file', 'وارد کردن فایل PDF انجام نشد'), 'error');
      return;
    }

    this._recentDocs = await getRecentDocuments();
    this.renderSidebarContent();
    this.renderStageBody();

    const targetFolder = targetFolderId ? this._folders.find(f => f.id === targetFolderId) : undefined;
    const destLabel = targetFolder ? targetFolder.name : tr('Library', 'کتابخانه');
    const msg = importedCount === 1
      ? tr(`Added “${firstFileName}” to “${destLabel}”`, `«${firstFileName}» به «${destLabel}» اضافه شد`)
      : tr(`Added ${importedCount} PDFs to “${destLabel}”`, `${importedCount} فایل PDF به «${destLabel}» اضافه شد`);
    showToast(msg, 'success');
  }

  private clearInternalDragState(): void {
    this._dragPayload = null;
    if (this._pointerDragGhost) {
      this._pointerDragGhost.remove();
      this._pointerDragGhost = null;
    }
    this._container
      .querySelectorAll<HTMLElement>('.is-dragging, .is-drop-inside, .is-drop-before, .is-drop-after')
      .forEach(el => {
        el.classList.remove('is-dragging', 'is-drop-inside', 'is-drop-before', 'is-drop-after');
      });
  }

  private resolveDocDropPositionAt(
    clientX: number,
    clientY: number,
    targetEl: HTMLElement,
    axis: 'vertical' | 'horizontal'
  ): 'before' | 'after' {
    const rect = targetEl.getBoundingClientRect();
    let ratio: number;
    if (axis === 'vertical') {
      ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
    } else {
      const raw = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
      const isRtl = document.documentElement.dir === 'rtl' || document.body.dir === 'rtl';
      ratio = isRtl ? 1 - raw : raw;
    }
    return ratio < 0.5 ? 'before' : 'after';
  }

  private resolveFolderDropPositionAt(
    clientX: number,
    clientY: number,
    payload: ShelfDragPayload | null,
    targetEl: HTMLElement,
    targetFolderId: string,
    axis: 'vertical' | 'horizontal'
  ): FolderDropPosition | null {
    if (payload?.kind !== 'folder') return null;
    const sourceId = payload.id;
    if (sourceId === targetFolderId) return null;

    const targetFolder = this._folders.find(f => f.id === targetFolderId);
    if (!targetFolder) return null;

    const canInside = canNestFolder(this._folders, sourceId, targetFolderId);
    const canSibling = canNestFolder(this._folders, sourceId, targetFolder.parentId ?? null);
    if (!canInside && !canSibling) return null;

    const rect = targetEl.getBoundingClientRect();
    let ratio: number;
    if (axis === 'vertical') {
      ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
    } else {
      const raw = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
      const isRtl = document.documentElement.dir === 'rtl' || document.body.dir === 'rtl';
      ratio = isRtl ? 1 - raw : raw;
    }

    if (canInside && canSibling) {
      if (ratio < 0.26) return 'before';
      if (ratio > 0.74) return 'after';
      return 'inside';
    }
    if (canSibling) {
      return ratio < 0.5 ? 'before' : 'after';
    }
    return 'inside';
  }

  private resolveFolderDropPosition(
    e: DragEvent,
    targetEl: HTMLElement,
    targetFolderId: string,
    axis: 'vertical' | 'horizontal'
  ): FolderDropPosition | null {
    return this.resolveFolderDropPositionAt(
      e.clientX,
      e.clientY,
      this.resolveInternalDragPayload(e),
      targetEl,
      targetFolderId,
      axis
    );
  }

  /**
   * Pointer-driven drag-and-drop fallback for Windows Ink stylus and touch devices
   * (where native HTML5 drag-and-drop often fails to engage).
   */
  private attachPointerDrag(
    el: HTMLElement,
    payload: ShelfDragPayload,
    label: string,
    ignoreSelector: string
  ): void {
    el.addEventListener('pointerdown', (downEv: PointerEvent) => {
      if (downEv.pointerType !== 'pen' && downEv.pointerType !== 'touch') return;
      if (downEv.button !== 0) return;
      const target = downEv.target as HTMLElement | null;
      if (target?.closest(ignoreSelector)) return;
      if (payload.kind === 'doc') {
        const doc = this._recentDocs.find(d => d.id === payload.id);
        if (!doc || isTrashedDoc(doc) || this._editingDocId === payload.id) return;
      }

      const startX = downEv.clientX;
      const startY = downEv.clientY;
      const pointerId = downEv.pointerId;
      let dragging = false;
      let activeDrop: {
        kind: 'folder-card' | 'sidebar-folder' | 'doc-card' | 'crumb' | 'tile' | 'root';
        id: string;
        el: HTMLElement;
        pos: FolderDropPosition;
      } | null = null;

      const updateHitTarget = (cx: number, cy: number) => {
        const stack = document.elementsFromPoint(cx, cy) as HTMLElement[];
        let found: typeof activeDrop = null;
        const shelfAxis = this._viewMode === 'list' ? 'vertical' : 'horizontal';

        for (const node of stack) {
          if (node === this._pointerDragGhost || node.closest('.shelf-drag-ghost')) continue;

          const folderCard = node.closest<HTMLElement>('[data-open-folder]');
          if (folderCard && this._container.contains(folderCard)) {
            const fid = folderCard.getAttribute('data-open-folder');
            if (fid) {
              if (payload.kind === 'doc') {
                found = { kind: 'folder-card', id: fid, el: folderCard, pos: 'inside' };
                break;
              }
              const pos = this.resolveFolderDropPositionAt(cx, cy, payload, folderCard, fid, shelfAxis);
              if (pos) {
                found = { kind: 'folder-card', id: fid, el: folderCard, pos };
                break;
              }
            }
          }

          const sidebarFolder = node.closest<HTMLElement>('[data-sidebar-folder]');
          if (sidebarFolder && this._container.contains(sidebarFolder)) {
            const fid = sidebarFolder.getAttribute('data-sidebar-folder');
            if (fid) {
              if (payload.kind === 'doc') {
                found = { kind: 'sidebar-folder', id: fid, el: sidebarFolder, pos: 'inside' };
                break;
              }
              const pos = this.resolveFolderDropPositionAt(cx, cy, payload, sidebarFolder, fid, 'vertical');
              if (pos) {
                found = { kind: 'sidebar-folder', id: fid, el: sidebarFolder, pos };
                break;
              }
            }
          }

          if (payload.kind === 'doc') {
            const docCard = node.closest<HTMLElement>('[data-recent-id]');
            if (docCard && this._container.contains(docCard)) {
              const did = docCard.getAttribute('data-recent-id');
              if (did && did !== payload.id) {
                const docObj = this._recentDocs.find(d => d.id === did);
                if (docObj && !isTrashedDoc(docObj)) {
                  const pos = this.resolveDocDropPositionAt(cx, cy, docCard, shelfAxis);
                  found = { kind: 'doc-card', id: did, el: docCard, pos };
                  break;
                }
              }
            }
          }

          const crumb = node.closest<HTMLElement>('[data-crumb-view]');
          if (crumb && this._container.contains(crumb)) {
            const view = crumb.getAttribute('data-crumb-view');
            if (view) {
              const valid =
                payload.kind === 'doc' ||
                canNestFolder(this._folders, payload.id, view === 'home' ? null : view);
              if (valid) {
                found = { kind: 'crumb', id: view, el: crumb, pos: 'inside' };
                break;
              }
            }
          }

          const tile = node.closest<HTMLElement>('[data-drop-tile]');
          if (tile && this._container.contains(tile)) {
            const tileId = tile.getAttribute('data-drop-tile');
            if (tileId) {
              if (payload.kind === 'doc' && (tileId === 'unfiled' || tileId === 'starred' || tileId === 'trash')) {
                found = { kind: 'tile', id: tileId, el: tile, pos: 'inside' };
                break;
              }
              if (payload.kind === 'folder' && tileId === 'home') {
                const src = this._folders.find(f => f.id === payload.id);
                if (src?.parentId) {
                  found = { kind: 'tile', id: tileId, el: tile, pos: 'inside' };
                  break;
                }
              }
            }
          }

          const rootHeader = node.closest<HTMLElement>('#shelf-categories-root-drop');
          if (rootHeader && this._container.contains(rootHeader) && payload.kind === 'folder') {
            const src = this._folders.find(f => f.id === payload.id);
            if (src?.parentId) {
              found = { kind: 'root', id: 'root', el: rootHeader, pos: 'inside' };
              break;
            }
          }
        }

        activeDrop = found;
        if (found) {
          this.setDropIndicator(found.el, found.pos);
        } else {
          this._container
            .querySelectorAll<HTMLElement>('.is-drop-inside, .is-drop-before, .is-drop-after')
            .forEach(n => this.clearElementDropClasses(n));
        }
      };

      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (!dragging) {
          if (Math.hypot(dx, dy) < 9) return;
          dragging = true;
          this._dragPayload = payload;
          el.classList.add('is-dragging');
          const ghost = document.createElement('div');
          ghost.className = 'shelf-drag-ghost';
          ghost.innerHTML = `${getIconSvg(payload.kind === 'folder' ? 'folder' : 'notebook', 15, 1.9)}<span>${escapeHtml(label)}</span>`;
          document.body.appendChild(ghost);
          this._pointerDragGhost = ghost;
        }
        moveEv.preventDefault();
        if (this._pointerDragGhost) {
          this._pointerDragGhost.style.left = `${Math.round(moveEv.clientX)}px`;
          this._pointerDragGhost.style.top = `${Math.round(moveEv.clientY)}px`;
        }
        updateHitTarget(moveEv.clientX, moveEv.clientY);
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        if (dragging) {
          this._suppressClickUntil = Date.now() + 300;
          this.clearInternalDragState();
        }
      };

      const onUp = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pointerId) return;
        cleanup();
        if (!dragging) return;
        this._suppressClickUntil = Date.now() + 300;
        const drop = activeDrop;
        this.clearInternalDragState();
        if (!drop) return;

        if (drop.kind === 'folder-card' || drop.kind === 'sidebar-folder') {
          if (payload.kind === 'doc') {
            this.moveDocToFolder(payload.id, drop.id);
          } else {
            this.applyFolderReorderOrNest(payload.id, drop.id, drop.pos);
          }
        } else if (drop.kind === 'doc-card' && payload.kind === 'doc') {
          this.applyDocReorder(payload.id, drop.id, drop.pos === 'after' ? 'after' : 'before');
        } else if (drop.kind === 'crumb') {
          const targetFolderId = drop.id === 'home' ? null : drop.id;
          if (payload.kind === 'doc') {
            this.moveDocToFolder(payload.id, targetFolderId);
          } else {
            this.applyFolderReorderOrNest(payload.id, targetFolderId, 'inside');
          }
        } else if (drop.kind === 'tile') {
          if (payload.kind === 'doc') {
            if (drop.id === 'unfiled') {
              this.moveDocToFolder(payload.id, null);
            } else if (drop.id === 'starred') {
              const target = this._recentDocs.find(d => d.id === payload.id);
              if (target && !target.starred) this.handleToggleStar(payload.id);
            } else if (drop.id === 'trash') {
              this.handleMoveToTrash(payload.id);
            }
          } else if (payload.kind === 'folder' && drop.id === 'home') {
            this.applyFolderReorderOrNest(payload.id, null, 'inside');
          }
        } else if (drop.kind === 'root' && payload.kind === 'folder') {
          this.applyFolderReorderOrNest(payload.id, null, 'inside');
        }
      };

      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    });
  }

  private bindShellEvents(): void {
    const appEl = this._container.querySelector<HTMLElement>('#shelf-app');
    const toggleBtn = this._container.querySelector<HTMLButtonElement>('#shelf-sidebar-toggle-btn');
    const backdrop = this._container.querySelector<HTMLElement>('#shelf-drawer-backdrop');

    const brandHomeBtn = this._container.querySelector<HTMLElement>('#shelf-brand-home-btn');

    brandHomeBtn?.addEventListener('click', () => {
      if (this._activeView !== 'home') {
        this.setActiveView('home');
      }
      if (this.isNarrowViewport() && this._mobileDrawerOpen) {
        this._mobileDrawerOpen = false;
        this.syncSidebarClasses();
      }
    });

    brandHomeBtn?.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (this._activeView !== 'home') {
          this.setActiveView('home');
        }
      }
    });

    toggleBtn?.addEventListener('click', () => {
      if (this.isNarrowViewport()) {
        this._mobileDrawerOpen = !this._mobileDrawerOpen;
      } else {
        this._sidebarCollapsed = !this._sidebarCollapsed;
        this.savePreferences();
      }
      this.syncSidebarClasses();
    });

    backdrop?.addEventListener('click', () => {
      this._mobileDrawerOpen = false;
      this.syncSidebarClasses();
    });

    // Full-stage external OS PDF drag and drop (strictly ignores internal shelf/sidebar drags)
    appEl?.addEventListener('dragenter', (e: Event) => {
      const de = e as DragEvent;
      if (!this.isExternalFileDrag(de)) return;
      de.preventDefault();
      this._dragDepth++;
      if (this._dragDepth === 1) {
        this.showExternalDropOverlay(null);
      }
    });

    appEl?.addEventListener('dragover', (e: Event) => {
      const de = e as DragEvent;
      if (!this.isExternalFileDrag(de)) return;
      de.preventDefault();
      if (de.dataTransfer) de.dataTransfer.dropEffect = 'copy';
      const targetEl = de.target as HTMLElement | null;
      if (!targetEl?.closest('[data-open-folder], [data-sidebar-folder], [data-crumb-view], [data-drop-tile="unfiled"]')) {
        this.showExternalDropOverlay(null);
      }
    });

    appEl?.addEventListener('dragleave', (e: Event) => {
      const de = e as DragEvent;
      if (!this.isExternalFileDrag(de)) return;
      this._dragDepth = Math.max(0, this._dragDepth - 1);
      const related = de.relatedTarget as Node | null;
      if (this._dragDepth === 0 || !related || !appEl.contains(related)) {
        this.clearInternalDragState();
        this.hideExternalDropOverlay();
      }
    });

    const scrollEl = this._container.querySelector<HTMLElement>('#shelf-scroll');
    scrollEl?.addEventListener('scroll', () => {
      setThumbnailScrollPaused(true);
      if (this._thumbScrollTimer !== null) {
        window.clearTimeout(this._thumbScrollTimer);
      }
      this._thumbScrollTimer = window.setTimeout(() => {
        this._thumbScrollTimer = null;
        setThumbnailScrollPaused(false);
      }, 180);
    }, { passive: true });

    appEl?.addEventListener('drop', (e: Event) => {
      const de = e as DragEvent;
      if (this.resolveInternalDragPayload(de)) {
        this.clearInternalDragState();
        this.hideExternalDropOverlay();
        return;
      }
      if (!this.isExternalFileDrag(de)) return;
      de.preventDefault();
      de.stopPropagation();
      this.clearInternalDragState();
      this.hideExternalDropOverlay();
      void this.handleExternalFilesDrop(de, this.getTargetFolderId(), true);
    });
  }

  private bindStageBodyEvents(bodyEl: HTMLElement): void {
    bodyEl.querySelector('#shelf-new-notebook-btn')?.addEventListener('click', () => {
      this.openNotebookDialog();
    });

    bodyEl.querySelector('#shelf-import-file-btn')?.addEventListener('click', () => {
      this._callbacks.onOpenFile(this.getTargetFolderId());
    });

    bodyEl.querySelector('#shelf-new-subfolder-btn')?.addEventListener('click', () => {
      this.openCreateFolderModal(this.getTargetFolderId());
    });

    bodyEl.querySelector('#empty-clear-search-btn')?.addEventListener('click', () => {
      this._searchQuery = '';
      this._searchOpen = false;
      this.renderStageHeader();
      this.renderStageBody();
    });

    bodyEl.querySelector('#empty-sample-pdf-btn')?.addEventListener('click', () => {
      void this.openSamplePdf();
    });

    bodyEl.querySelector('#shelf-empty-trash-btn')?.addEventListener('click', async (e) => {
      if (this._isEmptyingTrash) return;
      const trashedCount = this._recentDocs.filter(isTrashedDoc).length;
      if (trashedCount === 0) return;

      const btn = e.currentTarget as HTMLButtonElement | null;
      this._isEmptyingTrash = true;
      if (btn) {
        btn.disabled = true;
        btn.classList.add('is-emptying');
      }

      const persistPromise = emptyTrashDocuments();
      try {
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        if (!reducedMotion) {
          await this.playEmptyTrashAnimation(bodyEl);
        }
        await persistPromise;
        this._recentDocs = this._recentDocs.filter(d => !isTrashedDoc(d));
        this.renderSidebarContent();
        this.renderStageBody();
        showToast(tr('Trash emptied', 'سطل زباله خالی شد'), 'info');
      } catch (err) {
        console.error('Failed to empty trash:', err);
        if (btn && btn.isConnected) {
          btn.disabled = false;
          btn.classList.remove('is-emptying');
        }
        this.renderStageBody();
        showToast(tr('Could not empty trash', 'خالی کردن سطل زباله انجام نشد'), 'error');
      } finally {
        this._isEmptyingTrash = false;
      }
    });

    this.bindShelfItems(bodyEl);
  }

  private bindShelfItems(bodyEl: HTMLElement): void {
    // Folder cards & folder list rows: open, right-click context menu, drag-reorder & drop targets
    const folderDropAxis = this._viewMode === 'list' ? 'vertical' : 'horizontal';
    bodyEl.querySelectorAll<HTMLElement>('[data-open-folder]').forEach(el => {
      const folderId = el.getAttribute('data-open-folder');
      if (!folderId) return;

      const openIt = (e: Event) => {
        if (Date.now() < this._suppressClickUntil) return;
        const target = e.target as HTMLElement;
        if (target.closest('[data-folder-menu]')) return;
        this.setActiveView(folderId);
      };
      el.addEventListener('click', openIt);
      el.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openIt(e);
        }
      });

      el.addEventListener('contextmenu', (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        this._popover = {
          kind: 'folder',
          folderId,
          x: e.clientX,
          y: e.clientY,
          fromContextMenu: true
        };
        this.renderPopoverDOM();
      });

      el.addEventListener('dragstart', (e: DragEvent) => {
        if (this._pointerDragGhost) {
          e.preventDefault();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-folder-menu]')) {
          e.preventDefault();
          return;
        }
        const payload: ShelfDragPayload = { kind: 'folder', id: folderId };
        this._dragPayload = payload;
        el.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          const serialized = serializeShelfDragPayload(payload);
          e.dataTransfer.setData(INTERNAL_SHELF_DRAG_MIME, serialized);
          e.dataTransfer.setData('text/plain', serialized);
        }
      });

      el.addEventListener('dragend', () => {
        this.clearInternalDragState();
      });

      const folderObj = this._folders.find(f => f.id === folderId);
      if (folderObj) {
        this.attachPointerDrag(
          el,
          { kind: 'folder', id: folderId },
          folderObj.name,
          '[data-folder-menu]'
        );
      }

      el.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          if (payload.kind === 'doc') {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            this.setDropIndicator(el, 'inside');
            return;
          }
          const pos = this.resolveFolderDropPosition(e, el, folderId, folderDropAxis);
          if (!pos) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          this.setDropIndicator(el, pos);
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          this.setDropIndicator(el, 'inside');
          const targetFolder = this._folders.find(f => f.id === folderId);
          if (targetFolder) {
            this.showExternalDropOverlay({
              label: targetFolder.name,
              color: targetFolder.color,
              icon: targetFolder.icon || 'folder'
            });
          }
        }
      });

      el.addEventListener('dragleave', (e: DragEvent) => {
        if (!el.contains(e.relatedTarget as Node | null)) {
          this.clearElementDropClasses(el);
          if (this.isExternalFileDrag(e)) {
            this.showExternalDropOverlay(null);
          }
        }
      });

      el.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (payload) {
          e.preventDefault();
          e.stopPropagation();
          const pos = payload.kind === 'folder'
            ? this.resolveFolderDropPosition(e, el, folderId, folderDropAxis)
            : 'inside';
          this.clearInternalDragState();

          if (payload.kind === 'doc') {
            this.moveDocToFolder(payload.id, folderId);
          } else if (pos) {
            this.applyFolderReorderOrNest(payload.id, folderId, pos);
          }
          return;
        }

        if (this.isExternalFileDrag(e)) {
          e.preventDefault();
          e.stopPropagation();
          this.clearInternalDragState();
          this.hideExternalDropOverlay();
          void this.handleExternalFilesDrop(e, folderId, false);
        }
      });
    });

    // Folder chevron popover
    bodyEl.querySelectorAll<HTMLButtonElement>('[data-folder-menu]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const folderId = btn.getAttribute('data-folder-menu');
        if (!folderId) return;
        const rect = btn.getBoundingClientRect();
        this._popover =
          this._popover?.kind === 'folder' && this._popover.folderId === folderId
            ? null
            : { kind: 'folder', folderId, x: rect.right, y: rect.bottom + 6 };
        this.renderPopoverDOM();
      });
    });

    this.bindDocItemsEvents(bodyEl);
  }

  private bindDocItemsEvents(root: ParentNode): void {
    // Inline cover star toggle
    root.querySelectorAll<HTMLButtonElement>('[data-toggle-star]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const docId = btn.getAttribute('data-toggle-star');
        if (docId) {
          this.handleToggleStar(docId);
        }
      });
    });

    // Quick restore button in Trash list mode
    root.querySelectorAll<HTMLButtonElement>('[data-restore-doc]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const docId = btn.getAttribute('data-restore-doc');
        if (docId) this.handleRestoreFromTrash(docId);
      });
    });

    // Document chevron popover
    root.querySelectorAll<HTMLButtonElement>('[data-doc-menu]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const docId = btn.getAttribute('data-doc-menu');
        if (!docId) return;
        const rect = btn.getBoundingClientRect();
        this._popover =
          this._popover?.kind === 'doc' && this._popover.docId === docId
            ? null
            : { kind: 'doc', docId, x: rect.right, y: rect.bottom + 6 };
        this.renderPopoverDOM();
      });
    });

    // Double-click title to rename
    root.querySelectorAll<HTMLElement>('[data-title-dbl]').forEach(el => {
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        const docId = el.getAttribute('data-title-dbl');
        const doc = docId ? this._recentDocs.find(d => d.id === docId) : undefined;
        if (doc && !isTrashedDoc(doc)) {
          this.startInlineRename(doc.id);
        }
      });
    });

    // Commit or cancel inline rename
    root.querySelectorAll<HTMLInputElement>('[data-rename-input]').forEach(input => {
      let committed = false;
      const docId = input.getAttribute('data-rename-input');
      if (!docId) return;

      const commit = () => {
        if (committed) return;
        committed = true;
        const raw = input.value.trim();
        this._editingDocId = null;
        if (raw) {
          const finalName = raw.toLowerCase().endsWith('.pdf') ? raw : `${raw}.pdf`;
          this._recentDocs = this._recentDocs.map(d =>
            d.id === docId ? { ...d, name: finalName } : d
          );
          void renameRecentDocument(docId, finalName);
        }
        this.renderStageBody();
      };

      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          committed = true;
          this._editingDocId = null;
          this.renderStageBody();
        }
      });
      input.addEventListener('blur', () => commit());
    });

    // Document card / row: open, right-click context menu, drag-to-folder, and drag-to-reorder
    const docDropAxis = this._viewMode === 'list' ? 'vertical' : 'horizontal';
    root.querySelectorAll<HTMLElement>('[data-recent-id]').forEach(el => {
      const id = el.getAttribute('data-recent-id');
      if (!id) return;

      el.addEventListener('click', async (e) => {
        if (Date.now() < this._suppressClickUntil) return;
        const target = e.target as HTMLElement;
        if (
          target.closest('[data-toggle-star]') ||
          target.closest('[data-doc-menu]') ||
          target.closest('[data-restore-doc]') ||
          target.closest('[data-rename-input]')
        ) {
          return;
        }
        const doc = this._recentDocs.find(d => d.id === id);
        if (doc && isTrashedDoc(doc)) {
          showToast(tr('Restore this document from Trash to open it', 'برای باز کردن، ابتدا سند را از سطل زباله بازیابی کنید'), 'info');
          return;
        }
        stopBackgroundThumbnailQueue();
        await this._callbacks.onOpenRecent(id);
      });

      el.addEventListener('contextmenu', (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-rename-input]')) return;
        e.preventDefault();
        e.stopPropagation();
        this._popover = {
          kind: 'doc',
          docId: id,
          x: e.clientX,
          y: e.clientY,
          fromContextMenu: true
        };
        this.renderPopoverDOM();
      });

      el.addEventListener('dragstart', (e: DragEvent) => {
        if (this._pointerDragGhost) {
          e.preventDefault();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-toggle-star], [data-doc-menu], [data-restore-doc], [data-rename-input]')) {
          e.preventDefault();
          return;
        }
        const doc = this._recentDocs.find(d => d.id === id);
        if (!doc || isTrashedDoc(doc) || this._editingDocId === id) {
          e.preventDefault();
          return;
        }
        const payload: ShelfDragPayload = { kind: 'doc', id };
        this._dragPayload = payload;
        el.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          const serialized = serializeShelfDragPayload(payload);
          e.dataTransfer.setData(INTERNAL_SHELF_DRAG_MIME, serialized);
          e.dataTransfer.setData('text/plain', serialized);
        }
      });

      el.addEventListener('dragend', () => {
        this.clearInternalDragState();
      });

      el.addEventListener('dragover', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (!payload || payload.kind !== 'doc' || payload.id === id) return;
        const targetDoc = this._recentDocs.find(d => d.id === id);
        if (!targetDoc || isTrashedDoc(targetDoc)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const pos = this.resolveDocDropPositionAt(e.clientX, e.clientY, el, docDropAxis);
        this.setDropIndicator(el, pos);
      });

      el.addEventListener('dragleave', (e: DragEvent) => {
        if (!el.contains(e.relatedTarget as Node | null)) {
          this.clearElementDropClasses(el);
        }
      });

      el.addEventListener('drop', (e: DragEvent) => {
        const payload = this.resolveInternalDragPayload(e);
        if (!payload || payload.kind !== 'doc' || payload.id === id) return;
        const targetDoc = this._recentDocs.find(d => d.id === id);
        if (!targetDoc || isTrashedDoc(targetDoc)) return;
        e.preventDefault();
        e.stopPropagation();
        const pos = this.resolveDocDropPositionAt(e.clientX, e.clientY, el, docDropAxis);
        this.clearInternalDragState();
        this.applyDocReorder(payload.id, id, pos);
      });

      const docObj = this._recentDocs.find(d => d.id === id);
      if (docObj && !isTrashedDoc(docObj)) {
        this.attachPointerDrag(
          el,
          { kind: 'doc', id },
          docObj.name.replace(/\.pdf$/i, ''),
          '[data-toggle-star], [data-doc-menu], [data-restore-doc], [data-rename-input]'
        );
      }
    });
  }

  private renderCategoryIconButton(entry: CategoryIconEntry): string {
    const label = tr(entry.labelEn, entry.labelFa);
    const active = this._selectedFolderIcon === entry.id;
    return `
      <button
        type="button"
        class="cat-icon-tile ${active ? 'is-selected' : ''}"
        data-pick-folder-icon="${escapeHtml(entry.id)}"
        title="${escapeHtml(label)}"
        aria-label="${escapeHtml(label)}"
        aria-pressed="${active ? 'true' : 'false'}"
      >
        ${getIconSvg(entry.id, 19, 1.75)}
      </button>
    `;
  }

  private renderCategoryIconGridMarkup(): string {
    const matches = filterCategoryIcons(this._folderIconSearch, this._folderIconGroup);

    if (matches.length === 0) {
      return `
        <div class="cat-icon-empty">
          <span class="cat-icon-empty-glyph">${getIconSvg('search', 22, 1.6)}</span>
          <p class="cat-icon-empty-title">${tr('No matching icons', 'آیکونی پیدا نشد')}</p>
          <p class="cat-icon-empty-sub">${tr('Try a broader keyword or clear the search filter.', 'عبارت دیگری امتحان کنید یا جستجو را پاک کنید.')}</p>
          <button type="button" class="cat-icon-empty-btn" id="cat-clear-icon-search-btn">
            ${tr('Clear search', 'پاک کردن جستجو')}
          </button>
        </div>
      `;
    }

    const showGrouped = this._folderIconGroup === 'all' && !this._folderIconSearch.trim();
    if (!showGrouped) {
      return `
        <div class="cat-icon-grid">
          ${matches.map(entry => this.renderCategoryIconButton(entry)).join('')}
        </div>
      `;
    }

    return CATEGORY_ICON_GROUPS.map(group => {
      const items = matches.filter(entry => entry.group === group.id);
      if (items.length === 0) return '';
      return `
        <section class="cat-icon-group" aria-label="${escapeHtml(tr(group.labelEn, group.labelFa))}">
          <div class="cat-icon-group-head">
            <span class="cat-icon-group-title">${escapeHtml(tr(group.labelEn, group.labelFa))}</span>
            <span class="cat-icon-group-count tabular-nums">${items.length}</span>
          </div>
          <div class="cat-icon-grid">
            ${items.map(entry => this.renderCategoryIconButton(entry)).join('')}
          </div>
        </section>
      `;
    }).join('');
  }

  private getSelectedIconFooterLabel(): string {
    const meta = getCategoryIconMeta(this._selectedFolderIcon);
    if (!meta) return escapeHtml(this._selectedFolderIcon);
    const groupMeta = getCategoryIconGroupMeta(meta.group);
    const iconName = tr(meta.labelEn, meta.labelFa);
    const groupName = groupMeta ? tr(groupMeta.labelEn, groupMeta.labelFa) : '';
    return groupName
      ? `${escapeHtml(iconName)} <span class="cat-footer-sep" aria-hidden="true">·</span> ${escapeHtml(groupName)}`
      : escapeHtml(iconName);
  }

  private updateFolderModalDOM(): void {
    const slot = this._container.querySelector<HTMLElement>('#landing-folder-modal-slot');
    if (!slot) return;

    if (!this._showCreateFolderModal) {
      slot.innerHTML = '';
      this._folderIconGroup = 'all';
      this._folderIconSearch = '';
      this._createFolderParentId = null;
      return;
    }

    if (slot.querySelector('#new-folder-modal-overlay')) {
      return;
    }

    const parentFolder = this._createFolderParentId
      ? this._folders.find(f => f.id === this._createFolderParentId)
      : undefined;
    const safeColor = escapeHtml(this._selectedFolderColor);
    const isCustomColor = !CATEGORY_COLOR_PRESETS.some(
      c => c.hex.toLowerCase() === this._selectedFolderColor.toLowerCase()
    );

    slot.innerHTML = `
      <div class="modal-overlay cat-modal-overlay" id="new-folder-modal-overlay">
        <div
          class="cat-studio-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cat-modal-heading"
          style="--cat-color:${safeColor};"
        >
          <header class="cat-studio-header">
            <div class="cat-studio-title-block">
              <h2 class="cat-studio-title" id="cat-modal-heading">${parentFolder ? tr('New Subfolder', 'زیرپوشه جدید') : tr('New Category', 'دسته‌بندی جدید')}</h2>
              <span class="cat-studio-subtitle">
                ${parentFolder
                  ? `${tr('Inside', 'درون پوشه')} <strong class="cat-parent-ref"><span class="cat-parent-ref-dot" style="background:${escapeHtml(parentFolder.color)};"></span>${escapeHtml(parentFolder.name)}</strong>`
                  : tr('Organize notebooks and PDFs with a custom folder', 'دفترچه‌ها و فایل‌های PDF را با پوشه اختصاصی مرتب کنید')}
              </span>
            </div>
            <button
              type="button"
              id="close-folder-modal-btn"
              class="shelf-icon-btn is-sm"
              title="${tr('Close', 'بستن')}"
              aria-label="${tr('Close', 'بستن')}"
            >
              ${getIconSvg('close', 16, 1.9)}
            </button>
          </header>

          <div class="cat-studio-body">
            <!-- Left Column: Live Tactile Folder Preview, Name & Color Palette -->
            <aside class="cat-studio-left">
              <div class="cat-preview-stage">
                <div class="cat-preview-glow" aria-hidden="true"></div>
                <div class="cat-preview-folder shelf-folder-card" id="cat-preview-folder" style="--folder-color:${safeColor};">
                  <div class="cat-preview-visual" aria-hidden="true">
                    <svg class="shelf-folder-svg" viewBox="0 0 220 176" fill="none" xmlns="http://www.w3.org/2000/svg">
                      <path
                        class="shelf-folder-back"
                        d="M12 24C12 15.1634 19.1634 8 28 8H74.5C80.5 8 86 11.2 89.2 16.3L95.8 26.7C98.2 30.5 102.4 32.8 106.9 32.8H192C200.837 32.8 208 39.9634 208 48.8V148C208 159.046 199.046 168 188 168H32C20.9543 168 12 159.046 12 148V24Z"
                        fill="var(--folder-back-fill)"
                      />
                      <g class="shelf-folder-flap">
                        <rect x="12" y="40" width="196" height="128" rx="19" fill="var(--folder-front-fill)" />
                        <rect x="12" y="40" width="196" height="128" rx="19" fill="url(#cat-preview-sheen)" />
                        <path
                          d="M13 59C13 49.0589 21.0589 41 31 41H189C198.941 41 207 49.0589 207 59V60.5C207 50.5589 198.941 42.5 189 42.5H31C21.0589 42.5 13 50.5589 13 60.5V59Z"
                          fill="#FFFFFF"
                          fill-opacity="0.38"
                        />
                      </g>
                      <defs>
                        <linearGradient id="cat-preview-sheen" x1="110" y1="40" x2="110" y2="168" gradientUnits="userSpaceOnUse">
                          <stop stop-color="#FFFFFF" stop-opacity="0.24"/>
                          <stop offset="0.6" stop-color="#FFFFFF" stop-opacity="0.02"/>
                          <stop offset="1" stop-color="#000000" stop-opacity="0.1"/>
                        </linearGradient>
                      </defs>
                    </svg>
                    <span class="cat-preview-emblem" id="cat-preview-emblem">
                      ${getIconSvg(this._selectedFolderIcon, 34, 1.65)}
                    </span>
                  </div>
                  <div class="cat-preview-caption is-placeholder" id="cat-preview-name">
                    ${tr('Untitled Category', 'دسته‌بندی بدون نام')}
                  </div>
                </div>

                <div class="cat-sidebar-mini" aria-hidden="true">
                  <span class="cat-sidebar-mini-icon" id="cat-sidebar-mini-icon">
                    ${getIconSvg(this._selectedFolderIcon, 14, 1.85)}
                  </span>
                  <span class="cat-sidebar-mini-name is-placeholder" id="cat-sidebar-mini-name">
                    ${tr('Untitled Category', 'دسته‌بندی بدون نام')}
                  </span>
                  <span class="cat-sidebar-mini-count tabular-nums">0</span>
                </div>
              </div>

              <div class="cat-field">
                <label class="cat-field-label" for="folder-name-input">${tr('Name', 'نام')}</label>
                <input
                  type="text"
                  id="folder-name-input"
                  class="cat-name-input"
                  dir="auto"
                  maxlength="48"
                  placeholder="${tr('e.g. Calculus, Design, Finances', 'مثلاً: ریاضی، طراحی، مالی')}"
                  autocomplete="off"
                  autofocus
                />
              </div>

              <div class="cat-field">
                <div class="cat-field-label-row">
                  <span class="cat-field-label">${tr('Folder Color', 'رنگ پوشه')}</span>
                  <span class="cat-color-hex tabular-nums" id="cat-color-hex">${safeColor.toUpperCase()}</span>
                </div>
                <div class="cat-color-grid">
                  ${CATEGORY_COLOR_PRESETS.map(preset => {
                    const active = preset.hex.toLowerCase() === this._selectedFolderColor.toLowerCase();
                    return `
                      <button
                        type="button"
                        class="cat-color-dot ${active ? 'is-active' : ''}"
                        data-pick-folder-color="${preset.hex}"
                        style="--swatch:${preset.hex};"
                        title="${escapeHtml(tr(preset.nameEn, preset.nameFa))}"
                        aria-label="${escapeHtml(tr(preset.nameEn, preset.nameFa))}"
                        aria-pressed="${active ? 'true' : 'false'}"
                      >
                        <span class="cat-color-check" aria-hidden="true">${getIconSvg('check', 12, 2.8)}</span>
                      </button>
                    `;
                  }).join('')}
                  <label
                    class="cat-color-dot cat-color-custom ${isCustomColor ? 'is-active' : ''}"
                    id="cat-custom-color-label"
                    title="${tr('Custom color', 'رنگ دلخواه')}"
                    aria-label="${tr('Custom color', 'رنگ دلخواه')}"
                  >
                    <input
                      type="color"
                      id="cat-custom-color-input"
                      class="cat-color-native-input"
                      value="${safeColor}"
                    />
                    <span class="cat-color-wheel" aria-hidden="true"></span>
                  </label>
                </div>
              </div>
            </aside>

            <!-- Right Column: Searchable, Organized 72-Icon Picker Studio -->
            <section class="cat-studio-right" aria-label="${tr('Choose category icon', 'انتخاب آیکون دسته‌بندی')}">
              <div class="cat-icon-toolbar">
                <div class="cat-icon-toolbar-head">
                  <span class="cat-field-label">${tr('Icon Library', 'کتابخانه آیکون‌ها')}</span>
                  <span class="cat-icon-total tabular-nums" id="cat-icon-count">
                    ${tr(`${CATEGORY_ICONS.length} icons`, `${CATEGORY_ICONS.length} آیکون`)}
                  </span>
                </div>
                <div class="cat-icon-search-wrap">
                  <span class="cat-icon-search-glyph" aria-hidden="true">${getIconSvg('search', 14, 1.9)}</span>
                  <input
                    type="search"
                    id="cat-icon-search-input"
                    class="cat-icon-search-input"
                    dir="auto"
                    placeholder="${tr('Search icons (math, travel, music, code…)', 'جستجوی آیکون (ریاضی، سفر، موسیقی، کد…)')}"
                    autocomplete="off"
                    spellcheck="false"
                  />
                  <button
                    type="button"
                    id="cat-icon-search-clear"
                    class="cat-icon-search-clear"
                    title="${tr('Clear search', 'پاک کردن جستجو')}"
                    aria-label="${tr('Clear search', 'پاک کردن جستجو')}"
                    hidden
                  >
                    ${getIconSvg('close', 12, 2.2)}
                  </button>
                </div>
              </div>

              <div class="cat-icon-tabs" role="tablist" aria-label="${tr('Icon categories', 'دسته‌بندی آیکون‌ها')}">
                <button
                  type="button"
                  role="tab"
                  class="cat-icon-tab is-active"
                  data-icon-group="all"
                  aria-selected="true"
                >
                  ${tr('All', 'همه')}
                </button>
                ${CATEGORY_ICON_GROUPS.map(group => `
                  <button
                    type="button"
                    role="tab"
                    class="cat-icon-tab"
                    data-icon-group="${group.id}"
                    aria-selected="false"
                  >
                    ${escapeHtml(tr(group.shortEn, group.shortFa))}
                  </button>
                `).join('')}
              </div>

              <div class="cat-icon-scroll" id="cat-icon-scroll">
                ${this.renderCategoryIconGridMarkup()}
              </div>
            </section>
          </div>

          <footer class="cat-studio-footer">
            <div class="cat-footer-selection">
              <span class="cat-footer-icon-preview" id="cat-footer-icon-preview">
                ${getIconSvg(this._selectedFolderIcon, 15, 1.85)}
              </span>
              <span class="cat-footer-meta" id="cat-footer-meta">
                ${this.getSelectedIconFooterLabel()}
              </span>
            </div>
            <div class="cat-footer-actions">
              <button type="button" id="cancel-folder-btn" class="cat-btn cat-btn-ghost">
                ${tr('Cancel', 'انصراف')}
              </button>
              <button type="button" id="submit-folder-btn" class="cat-btn cat-btn-primary">
                <span class="cat-btn-primary-icon" aria-hidden="true">${getIconSvg('folderPlus', 15, 2.1)}</span>
                <span>${parentFolder ? tr('Create Subfolder', 'ایجاد زیرپوشه') : tr('Create Category', 'ایجاد دسته‌بندی')}</span>
              </button>
            </div>
          </footer>
        </div>
      </div>
    `;

    this.bindFolderModalEvents(slot);
    requestAnimationFrame(() => {
      slot.querySelector<HTMLInputElement>('#folder-name-input')?.focus();
    });
  }

  private bindFolderModalEvents(slot: HTMLElement): void {
    const dialog = slot.querySelector<HTMLElement>('.cat-studio-dialog');
    const previewFolder = slot.querySelector<HTMLElement>('#cat-preview-folder');
    const previewEmblem = slot.querySelector<HTMLElement>('#cat-preview-emblem');
    const previewName = slot.querySelector<HTMLElement>('#cat-preview-name');
    const miniIcon = slot.querySelector<HTMLElement>('#cat-sidebar-mini-icon');
    const miniName = slot.querySelector<HTMLElement>('#cat-sidebar-mini-name');
    const footerIconPreview = slot.querySelector<HTMLElement>('#cat-footer-icon-preview');
    const footerMeta = slot.querySelector<HTMLElement>('#cat-footer-meta');
    const colorHexEl = slot.querySelector<HTMLElement>('#cat-color-hex');
    const customColorLabel = slot.querySelector<HTMLElement>('#cat-custom-color-label');
    const customColorInput = slot.querySelector<HTMLInputElement>('#cat-custom-color-input');
    const nameInput = slot.querySelector<HTMLInputElement>('#folder-name-input');
    const iconSearchInput = slot.querySelector<HTMLInputElement>('#cat-icon-search-input');
    const iconSearchClear = slot.querySelector<HTMLButtonElement>('#cat-icon-search-clear');
    const iconScrollEl = slot.querySelector<HTMLElement>('#cat-icon-scroll');
    const iconCountEl = slot.querySelector<HTMLElement>('#cat-icon-count');

    const closeModal = () => {
      this._showCreateFolderModal = false;
      this.updateFolderModalDOM();
    };

    const applyColor = (color: string, fromCustom = false) => {
      this._selectedFolderColor = color;
      dialog?.style.setProperty('--cat-color', color);
      previewFolder?.style.setProperty('--folder-color', color);
      if (colorHexEl) colorHexEl.textContent = color.toUpperCase();
      if (customColorInput && !fromCustom) {
        customColorInput.value = color;
      }

      const matchesPreset = CATEGORY_COLOR_PRESETS.some(
        c => c.hex.toLowerCase() === color.toLowerCase()
      );
      slot.querySelectorAll<HTMLElement>('[data-pick-folder-color]').forEach(s => {
        const active = s.getAttribute('data-pick-folder-color')?.toLowerCase() === color.toLowerCase();
        s.classList.toggle('is-active', active);
        s.setAttribute('aria-pressed', String(active));
      });
      customColorLabel?.classList.toggle('is-active', fromCustom || !matchesPreset);
    };

    const applyIcon = (icon: string) => {
      this._selectedFolderIcon = icon;
      if (previewEmblem) {
        previewEmblem.innerHTML = getIconSvg(icon, 34, 1.65);
        previewEmblem.classList.remove('is-popping');
        void previewEmblem.offsetWidth;
        previewEmblem.classList.add('is-popping');
      }
      if (miniIcon) miniIcon.innerHTML = getIconSvg(icon, 14, 1.85);
      if (footerIconPreview) footerIconPreview.innerHTML = getIconSvg(icon, 15, 1.85);
      if (footerMeta) footerMeta.innerHTML = this.getSelectedIconFooterLabel();

      iconScrollEl?.querySelectorAll<HTMLElement>('[data-pick-folder-icon]').forEach(btn => {
        const active = btn.getAttribute('data-pick-folder-icon') === icon;
        btn.classList.toggle('is-selected', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    };

    const rerenderIconGrid = () => {
      if (!iconScrollEl) return;
      const matches = filterCategoryIcons(this._folderIconSearch, this._folderIconGroup);
      iconScrollEl.innerHTML = this.renderCategoryIconGridMarkup();
      if (iconCountEl) {
        iconCountEl.textContent = tr(`${matches.length} icons`, `${matches.length} آیکون`);
      }
      if (iconSearchClear) {
        iconSearchClear.hidden = this._folderIconSearch.trim().length === 0;
      }
    };

    slot.querySelector('#close-folder-modal-btn')?.addEventListener('click', closeModal);
    slot.querySelector('#cancel-folder-btn')?.addEventListener('click', closeModal);
    slot.querySelector('#new-folder-modal-overlay')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeModal();
    });

    // Live name sync into both Goodnotes folder preview & sidebar mini preview
    nameInput?.addEventListener('input', () => {
      const raw = nameInput.value.trim();
      const display = raw || tr('Untitled Category', 'دسته‌بندی بدون نام');
      const isEmpty = raw.length === 0;
      if (previewName) {
        previewName.textContent = display;
        previewName.classList.toggle('is-placeholder', isEmpty);
      }
      if (miniName) {
        miniName.textContent = display;
        miniName.classList.toggle('is-placeholder', isEmpty);
      }
      nameInput.classList.remove('is-invalid');
    });

    slot.querySelectorAll<HTMLElement>('[data-pick-folder-color]').forEach(swatch => {
      swatch.addEventListener('click', () => {
        const color = swatch.getAttribute('data-pick-folder-color');
        if (color) applyColor(color, false);
      });
    });

    customColorInput?.addEventListener('input', () => {
      if (customColorInput.value) {
        applyColor(customColorInput.value, true);
      }
    });

    // Category icon group tabs
    slot.querySelectorAll<HTMLElement>('[data-icon-group]').forEach(tab => {
      tab.addEventListener('click', () => {
        const group = tab.getAttribute('data-icon-group') as CategoryIconGroupId | 'all' | null;
        if (!group) return;
        this._folderIconGroup = group;
        slot.querySelectorAll<HTMLElement>('[data-icon-group]').forEach(t => {
          const active = t.getAttribute('data-icon-group') === group;
          t.classList.toggle('is-active', active);
          t.setAttribute('aria-selected', String(active));
        });
        rerenderIconGrid();
        if (iconScrollEl) iconScrollEl.scrollTop = 0;
      });
    });

    // Live icon search
    iconSearchInput?.addEventListener('input', () => {
      this._folderIconSearch = iconSearchInput.value;
      rerenderIconGrid();
    });

    iconSearchInput?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        if (this._folderIconSearch) {
          this._folderIconSearch = '';
          iconSearchInput.value = '';
          rerenderIconGrid();
        } else {
          closeModal();
        }
      }
    });

    iconSearchClear?.addEventListener('click', () => {
      this._folderIconSearch = '';
      if (iconSearchInput) {
        iconSearchInput.value = '';
        iconSearchInput.focus();
      }
      rerenderIconGrid();
    });

    // Delegated clicks inside icon grid (icon selection + empty-state clear button)
    iconScrollEl?.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('#cat-clear-icon-search-btn')) {
        this._folderIconSearch = '';
        this._folderIconGroup = 'all';
        if (iconSearchInput) iconSearchInput.value = '';
        slot.querySelectorAll<HTMLElement>('[data-icon-group]').forEach(t => {
          const active = t.getAttribute('data-icon-group') === 'all';
          t.classList.toggle('is-active', active);
          t.setAttribute('aria-selected', String(active));
        });
        rerenderIconGrid();
        iconSearchInput?.focus();
        return;
      }
      const btn = target.closest<HTMLElement>('[data-pick-folder-icon]');
      const icon = btn?.getAttribute('data-pick-folder-icon');
      if (icon) {
        applyIcon(icon);
      }
    });

    const submitFolder = async () => {
      const name = nameInput?.value.trim();
      if (!name) {
        nameInput?.classList.remove('is-invalid');
        void nameInput?.offsetWidth;
        nameInput?.classList.add('is-invalid');
        nameInput?.focus();
        return;
      }

      const parentId = this._createFolderParentId && this._folders.some(f => f.id === this._createFolderParentId)
        ? this._createFolderParentId
        : null;
      const siblingOrders = sortFolders(
        this._folders.filter(f => (f.parentId ?? null) === parentId)
      );
      const nextOrder = siblingOrders.reduce(
        (max, f, idx) => Math.max(max, typeof f.order === 'number' ? f.order + 1 : idx + 1),
        0
      );

      const newFolder: PDFFolder = {
        id: `folder-${Date.now()}`,
        name,
        color: this._selectedFolderColor,
        icon: this._selectedFolderIcon,
        parentId,
        order: nextOrder,
        createdAt: Date.now()
      };

      if (parentId) {
        this._collapsedFolderIds.delete(parentId);
      }

      this._folders.push(newFolder);
      this._showCreateFolderModal = false;
      this._createFolderParentId = null;
      this.updateFolderModalDOM();
      this.renderSidebarContent();
      this.renderStageHeader();
      this.renderStageBody();
      await saveFolder(newFolder);
      showToast(
        parentId
          ? tr(`Created subfolder “${name}”`, `زیرپوشه «${name}» ایجاد شد`)
          : tr(`Created category “${name}”`, `دسته‌بندی «${name}» ایجاد شد`),
        'success'
      );
    };

    slot.querySelector('#submit-folder-btn')?.addEventListener('click', () => {
      void submitFolder();
    });

    nameInput?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        void submitFolder();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    });

    dialog?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    });
  }

  /**
   * Opens the Notebook, Cover & Custom PDF Template studio overlay.
   */
  private openNotebookDialog(initialPresetId?: string): void {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const targetFolderId = this.getTargetFolderId();

    const preset = initialPresetId ? PAPER_PRESETS.find(p => p.id === initialPresetId) : undefined;

    const dialog = new NotebookDialogComponent(host, {
      mode: 'create',
      cover: getDefaultNotebookCover(),
      paper: preset ? { ...preset.paper } : undefined,
      initialTab: 'cover',
      onClose: () => host.remove(),
      onSubmit: async ({ title, cover, paper, pageSize, orientation, pageCount, pdfTemplateId, pdfTemplateName, pdfTemplateBytes }) => {
        try {
          const baseName = title || tr('Untitled Notebook', 'دفتر بدون عنوان');
          const fileName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
          const activeCover = cover.category === 'none' ? NO_COVER_SPEC : cover;
          const bytes = await buildNotebookPdf(paper, pageSize, pageCount, {
            cover: activeCover,
            orientation,
            pdfTemplateBytes: pdfTemplateBytes ?? null
          });
          await this._callbacks.onOpenBytes(
            fileName,
            bytes,
            {
              paper,
              pageSize,
              orientation,
              cover: activeCover,
              ...(pdfTemplateId ? {
                pdfTemplateId,
                pdfTemplateName,
                pdfTemplateBytes: pdfTemplateBytes ?? undefined
              } : {})
            },
            targetFolderId
          );
        } catch (err) {
          console.error('Error generating notebook:', err);
        } finally {
          host.remove();
        }
      }
    });
    dialog.render();
  }

  private openEditNotebookDialog(doc: RecentDocItem): void {
    if (!doc.notebook) return;
    const host = document.createElement('div');
    document.body.appendChild(host);

    const dialog = new NotebookDialogComponent(host, {
      mode: 'edit',
      title: doc.name,
      cover: doc.notebook.cover ?? NO_COVER_SPEC,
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
          const activeCover = cover.category === 'none' ? NO_COVER_SPEC : cover;
          const ok = await notebookController.restyleStoredNotebook(doc.id, {
            title,
            cover: activeCover,
            paper,
            pageSize,
            orientation,
            pdfTemplateId,
            pdfTemplateName,
            pdfTemplateBytes
          });
          if (ok) {
            this._recentDocs = await getRecentDocuments();
            this.renderSidebarContent();
            this.renderStageBody();
            showToast(tr('Notebook cover & style updated', 'جلد و تنظیمات دفترچه به‌روزرسانی شد'), 'success');
          }
        } catch (err: any) {
          showToast(tr(`Could not update notebook: ${err.message}`, `خطا در ویرایش دفترچه: ${err.message}`), 'error');
        } finally {
          host.remove();
        }
      }
    });
    dialog.render();
  }

  private formatShelfDate(timestamp: number): string {
    try {
      const locale = store.appSettings.language === 'fa' ? 'fa-IR' : 'en-US';
      const date = new Date(timestamp);
      return date.toLocaleString(locale, {
        month: 'numeric',
        day: 'numeric',
        year: '2-digit',
        hour: 'numeric',
        minute: '2-digit'
      });
    } catch (_) {
      return '';
    }
  }
}
