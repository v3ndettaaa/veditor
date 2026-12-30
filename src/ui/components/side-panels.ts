/**
 * Collapsible Side Panels Component
 * Manages Page Thumbnails, Document Outline/Bookmarks, Search, and Action History.
 */

import { watchSidebarThumbnails } from '../sidebar-thumbnails';
import { encodeThumbnail } from '../../utils/thumbnail';
import { store } from '../../core/store';
import { history, DeleteAnnotationsCommand } from '../../core/history';
import { viewportManager } from '../../core/viewport';
import { pdfEngine } from '../../core/pdf-engine';
import { pageActions } from '../../core/page-actions';
import { onPageStructureChanged } from '../../core/page-ops';
import { Annotation, DocumentSession, PDFBookmarkItem, SidebarTab } from '../../core/types';
import { getIconSvg } from '../../utils/icons';
import { escapeHtml } from '../../utils/html';
import { t, tr } from '../i18n';
import { openContextMenu, MenuEntry } from './context-menu';
import { cropDialog } from './crop-dialog';
import { showToast } from './toast';
import { findMatchesInPageLayout, PdfSearchMatch } from '../../core/pdf-text-layout';
import {
  AnnotationFilterCategory,
  describeAnnotationItem,
  buildAnnotationsMarkdownSummary
} from '../../core/annotations-summary';

export {
  type AnnotationFilterCategory,
  describeAnnotationItem,
  buildAnnotationsMarkdownSummary
};

export const VIRTUAL_THUMBNAIL_THRESHOLD = 40;
export const MAX_THUMBNAIL_CACHE_ENTRIES = 160;
export const MAX_PREV_THUMBNAIL_ENTRIES = 80;

export let sidePanelsInstance: SidePanelsComponent | null = null;

export class SidePanelsComponent {
  private _container: HTMLElement;
  /**
   * Rendered page previews as data URLs, keyed by
   * `${docId}:${structureRevision}:${pageIndex}`.
   */
  private _thumbnailCache: Map<string, string> = new Map();
  /**
   * Last rendered thumbnail per `${docId}:${pageIndex}` used as an instant placeholder
   * during page structure reloads so thumbnails update in-place without flashing blank.
   */
  private _prevThumbnailByPage: Map<string, string> = new Map();
  /** Zoom never changes sidebar output — skip full rebuilds on zoom-only notifies. */
  private _lastRenderKey: string = '';
  private _lastRenderedTab: string = '';
  /**
   * Anchor for shift-click page ranges. Held on the component rather than in
   * the click handler's closure because selecting re-renders the list.
   */
  private _pageAnchor: number | null = null;
  /** Document the anchor belongs to; page indices are document-scoped. */
  private _anchorDocId: string | null = null;
  /**
   * Bumped on every page-structure change.
   */
  private _structureRevision = 0;
  /** Last page whose thumbnail was scrolled into view (avoids re-scrolling). */
  private _lastActivePageIndex: number = -1;
  private _stopThumbnails?: () => void;
  private _stopThumbnailDrag?: () => void;
  /** Monotonic token to cancel stale in-flight searches immediately. */
  private _searchToken = 0;
  private _searchDebounceTimer: number | null = null;
  private _annotationFilter: AnnotationFilterCategory = 'all';
  private _selectionMode = false;
  private _docSwitchRenderRafId: number | null = null;
  private _isVirtualized = false;
  private _mountedCards: Map<number, HTMLElement> = new Map();
  private _virtualStride = 0;
  private _virtualOrigin = 0;
  private _virtualRowGap = 16;
  private _pinnedDragCard: HTMLElement | null = null;
  private _pinnedDragIdx: number | null = null;

  constructor(container: HTMLElement) {
    sidePanelsInstance = this;
    this._container = container;
    store.subscribe(() => this.render());
    store.onTabClosed((tabId) => this.clearDocumentResources(tabId));
    onPageStructureChanged(() => {
      this._thumbnailCache.clear();
      this._structureRevision++;
      this._lastRenderKey = '';
    });
    this.render();
  }

  private resetVirtualState(): void {
    this._isVirtualized = false;
    this._mountedCards.clear();
    this._virtualStride = 0;
    this._virtualOrigin = 0;
    this._pinnedDragCard = null;
    this._pinnedDragIdx = null;
  }

  private getThumbnailCacheEntry(key: string): string | undefined {
    const val = this._thumbnailCache.get(key);
    if (val !== undefined) {
      this._thumbnailCache.delete(key);
      this._thumbnailCache.set(key, val);
    }
    return val;
  }

  private setThumbnailCacheEntry(key: string, value: string): void {
    if (this._thumbnailCache.has(key)) {
      this._thumbnailCache.delete(key);
    }
    this._thumbnailCache.set(key, value);
    while (this._thumbnailCache.size > MAX_THUMBNAIL_CACHE_ENTRIES) {
      const oldestKey = this._thumbnailCache.keys().next().value;
      if (oldestKey === undefined) break;
      this._thumbnailCache.delete(oldestKey);
    }
  }

  private setPrevThumbnailEntry(key: string, value: string): void {
    if (this._prevThumbnailByPage.has(key)) {
      this._prevThumbnailByPage.delete(key);
    }
    this._prevThumbnailByPage.set(key, value);
    while (this._prevThumbnailByPage.size > MAX_PREV_THUMBNAIL_ENTRIES) {
      const oldestKey = this._prevThumbnailByPage.keys().next().value;
      if (oldestKey === undefined) break;
      this._prevThumbnailByPage.delete(oldestKey);
    }
  }

  private releaseCardImages(root: ParentNode | null | undefined): void {
    if (!root || typeof (root as HTMLElement).querySelectorAll !== 'function') return;
    const imgs = (root as HTMLElement).querySelectorAll<HTMLImageElement>('img');
    for (const img of imgs) {
      if (typeof img.removeAttribute === 'function') img.removeAttribute('src');
      else if ('src' in img) img.src = '';
    }
  }

  /**
   * Releases cached thumbnail data URLs and selection anchor state for a closed document.
   */
  public clearDocumentResources(docId: string): void {
    const prefix = `${docId}:`;
    for (const key of this._thumbnailCache.keys()) {
      if (key.startsWith(prefix)) this._thumbnailCache.delete(key);
    }
    for (const key of this._prevThumbnailByPage.keys()) {
      if (key.startsWith(prefix)) this._prevThumbnailByPage.delete(key);
    }
    if (this._anchorDocId === docId) {
      this._anchorDocId = null;
      this._pageAnchor = null;
      this._selectionMode = false;
      this.resetVirtualState();
    }
  }

  /**
   * Called by main.ts after `pdfEngine.loadFromBytes(..., true)` has finished hot-swapping
   * the updated PDF document in memory, ensuring thumbnails re-rasterize from the new PDF.
   */
  public refreshAfterStructureReload(): void {
    this._thumbnailCache.clear();
    this._structureRevision++;
    this._lastRenderKey = '';
    this.render();
  }

  /**
   * Immediately cancels any in-flight search, clears the search input and results,
   * removes all yellow canvas highlights, and repaints the viewport.
   */
  public cancelAndResetSearch(): boolean {
    const hadSearch =
      store.searchMatches.length > 0 ||
      store.searchQuery.length > 0 ||
      this._searchDebounceTimer !== null;

    this._searchToken++;
    if (this._searchDebounceTimer !== null) {
      window.clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }

    const searchInput = this._container.querySelector<HTMLInputElement>('#pdf-search-input');
    const hadInputText = Boolean(searchInput && searchInput.value.length > 0);
    if (searchInput) {
      searchInput.value = '';
      searchInput.blur();
    }

    store.clearSearchResults();
    this.renderSearchResultsList();
    window.app?.repaintAllRenderedAnnotations();
    return hadSearch || hadInputText;
  }

  public render(): void {
    const isOpen = store.sidebarOpen;
    const activeTab = store.activeSidebarTab;
    const doc = store.activeDocument;

    // Auto-collapse sidebar whenever sidebarOpen is false OR there is no active PDF document.
    // Checking this FIRST avoids scanning all annotations/bookmarks on every pen stroke when closed!
    if (!isOpen || !doc) {
      if (!this._container.classList.contains('collapsed')) {
        this._container.classList.add('collapsed');
        this._container.setAttribute('aria-hidden', 'true');
        (this._container as HTMLElement & { inert: boolean }).inert = true;
      }
      this._stopThumbnails?.();
      this._stopThumbnails = undefined;
      this._stopThumbnailDrag?.();
      this._stopThumbnailDrag = undefined;
      if (!doc) {
        if (this._docSwitchRenderRafId !== null) {
          window.cancelAnimationFrame(this._docSwitchRenderRafId);
          this._docSwitchRenderRafId = null;
        }
        this._searchToken++;
        if (this._searchDebounceTimer !== null) {
          window.clearTimeout(this._searchDebounceTimer);
          this._searchDebounceTimer = null;
        }
        this._thumbnailCache.clear();
        this._prevThumbnailByPage.clear();
        this.resetVirtualState();
        this.releaseCardImages(this._container);
        this._container.replaceChildren();
        this._lastRenderKey = '';
        this._lastRenderedTab = '';
        this._lastActivePageIndex = -1;
        this._anchorDocId = null;
        this._pageAnchor = null;
        this._selectionMode = false;
      }
      return;
    }

    const userBmSig = (doc.userBookmarks || [])
      .map(b => `${b.id}:${b.pageIndex}:${b.title}:${b.note || ''}`)
      .join(',');
    const outlineSig = `${doc.bookmarks?.length ?? 0}:${userBmSig}`;
    const historySig = activeTab === 'history' ? String(history.historyList.length) : '0';
    const annotSig = activeTab === 'annotations'
      ? `${this._annotationFilter}:` + Object.entries(doc.annotations || {})
          .map(([k, list]) => `${k}:${(list || []).map(a => `${a.id}:${a.updatedAt}`).join(',')}`)
          .join(';')
      : '0';

    const renderKey = [
      activeTab,
      doc.id,
      doc.pageCount,
      this._structureRevision,
      outlineSig,
      historySig,
      annotSig,
      this._selectionMode ? '1' : '0',
      store.appSettings.language
    ].join('|');

    const wasCollapsed = this._container.classList.contains('collapsed');
    this._container.classList.remove('collapsed');
    this._container.removeAttribute('aria-hidden');
    (this._container as HTMLElement & { inert: boolean }).inert = false;

    if (renderKey === this._lastRenderKey && this._container.hasChildNodes()) {
      if (activeTab === 'thumbnails') {
        this.syncPageSelection();
        this.syncPageBadges();
      } else if (activeTab === 'outline') this.syncOutlineState();
      else if (activeTab === 'annotations') this.syncAnnotationSelection();
      if (activeTab === 'search') {
        this.syncActiveSearchCard();
      } else if (activeTab === 'thumbnails' && (wasCollapsed || !this._stopThumbnails)) {
        const contentArea = this._container.querySelector<HTMLElement>('#sidebar-tab-content');
        if (contentArea) {
          this.fillThumbnails(contentArea, doc.id, this._structureRevision);
        }
      }
      return;
    }

    this._stopThumbnails?.();
    this._stopThumbnails = undefined;
    this._stopThumbnailDrag?.();
    this._stopThumbnailDrag = undefined;
    // Defer sidebar DOM rebuild across a document switch to the next animation
    // frame so switching PDF tabs never pays thumbnail creation synchronously.
    if (this._anchorDocId !== null && this._anchorDocId !== doc.id && this._container.hasChildNodes()) {
      this._anchorDocId = doc.id;
      this._pageAnchor = null;
      this._selectionMode = false;
      if (this._docSwitchRenderRafId === null) {
        this._docSwitchRenderRafId = window.requestAnimationFrame(() => {
          this._docSwitchRenderRafId = null;
          this.render();
        });
      }
      return;
    }
    this._lastRenderKey = renderKey;

    if (this._anchorDocId !== (doc?.id ?? null)) {
      this._anchorDocId = doc?.id ?? null;
      this._pageAnchor = null;
      this._selectionMode = false;
    }

    const lang = store.appSettings.language;
    const tabTitleMap: Record<SidebarTab, string> = {
      thumbnails: t('sidebar.thumbnails'),
      outline: t('sidebar.outline'),
      annotations: lang === 'fa' ? 'حاشیه‌نویسی‌ها و هایلایت‌ها' : 'Annotations & Highlights',
      search: t('sidebar.search'),
      history: t('sidebar.history')
    };
    const tabIcons = { thumbnails: 'gridView', outline: 'bookmark', annotations: 'annotations', search: 'search', history: 'history' } as const;
    const tabs = Object.keys(tabTitleMap) as SidebarTab[];
    const previousIndex = tabs.findIndex(tab => tab === this._lastRenderedTab);
    const direction = lang === 'fa' ? -1 : 1;
    const delta = previousIndex < 0 || wasCollapsed ? 0 : direction * (tabs.indexOf(activeTab) - previousIndex);
    this._container.classList.toggle('sidebar-tab-enter', delta !== 0);
    this._container.style.setProperty('--tab-delta', String(delta));
    this._lastRenderedTab = activeTab;
    const activeTabTitle = tabTitleMap[activeTab] || t('sidebar.thumbnails');
    let activeTabBadge = '';
    if (activeTab === 'thumbnails') {
      activeTabBadge = `<span class="badge">${doc.pages.length}</span>`;
    } else if (activeTab === 'outline') {
      const totalBm = (doc.bookmarks?.length || 0) + (doc.userBookmarks?.length || 0);
      if (totalBm > 0) activeTabBadge = `<span class="badge">${totalBm}</span>`;
    } else if (activeTab === 'annotations') {
      const totalAnn = Object.values(doc.annotations || {}).reduce((acc, list) => acc + (Array.isArray(list) ? list.length : 0), 0);
      if (totalAnn > 0) activeTabBadge = `<span class="badge">${totalAnn}</span>`;
    } else if (activeTab === 'history') {
      const hLen = history.historyList.length;
      if (hLen > 0) activeTabBadge = `<span class="badge">${hLen}</span>`;
    }

    const previousList = this._container.querySelector<HTMLElement>('#thumbnail-list');
    const previousTop = previousList?.dataset.docId === doc.id && this._lastActivePageIndex === store.activePageIndex
      ? previousList.parentElement?.scrollTop : undefined;

    const selectModeLabel = lang === 'fa' ? 'حالت انتخاب چند صفحه' : 'Multi-select pages';
    this._container.innerHTML = `
      <div class="sidebar-header">
        <button type="button"
                class="sidebar-select-toggle ${this._selectionMode ? 'is-active' : ''}"
                id="sidebar-select-toggle"
                aria-pressed="${this._selectionMode ? 'true' : 'false'}"
                title="${escapeHtml(selectModeLabel)}"
                aria-label="${escapeHtml(selectModeLabel)}">
          ${getIconSvg('checkCircle', 18, 1.8)}
        </button>
        <div class="sidebar-tabs-nav" role="tablist" aria-label="${tr('Document sidebar', 'نوار کناری سند')}">
          ${tabs.map(tab => `
            <button type="button" id="sidebar-tab-${tab}" class="sidebar-tab-btn ${activeTab === tab ? 'active' : ''}"
                    data-tab="${tab}" role="tab" aria-selected="${activeTab === tab}" aria-controls="sidebar-tab-content"
                    tabindex="${activeTab === tab ? 0 : -1}" title="${escapeHtml(tabTitleMap[tab])}" aria-label="${escapeHtml(tabTitleMap[tab])}">
              <span class="sidebar-tab-icon">${getIconSvg(tabIcons[tab], 17)}</span>
            </button>
          `).join('')}
        </div>
        <button type="button" class="sidebar-close-btn" id="sidebar-close-btn" title="${lang === 'fa' ? 'بستن نوار کناری' : 'Close Sidebar'}" aria-label="${lang === 'fa' ? 'بستن نوار کناری' : 'Close Sidebar'}">
          ${getIconSvg('close', 14)}
        </button>
      </div>
      <div class="sidebar-active-tab-bar">
        <span class="sidebar-active-tab-title">${escapeHtml(activeTabTitle)}</span>
        ${activeTabBadge}
      </div>

      <div class="sidebar-content" id="sidebar-tab-content" role="tabpanel" aria-labelledby="sidebar-tab-${activeTab}"></div>
    `;

    this._container.querySelector('#sidebar-select-toggle')?.addEventListener('click', () => {
      this._selectionMode = !this._selectionMode;
      if (this._selectionMode && store.activeSidebarTab !== 'thumbnails') {
        store.setSidebarTab('thumbnails');
        return;
      }
      if (!this._selectionMode && doc) {
        store.setSelectedPageIndices([]);
      }
      this._lastRenderKey = '';
      this.render();
    });

    // Tab switcher events
    this._container.querySelectorAll<HTMLButtonElement>('.sidebar-tab-btn').forEach((el, index) => {
      el.addEventListener('click', () => store.setSidebarTab(tabs[index]));
      el.addEventListener('keydown', event => {
        const step = event.key === 'ArrowRight' ? direction : event.key === 'ArrowLeft' ? -direction : 0;
        if (!step && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        event.stopPropagation();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + step + tabs.length) % tabs.length;
        store.setSidebarTab(tabs[next]);
        this._container.querySelector<HTMLButtonElement>(`#sidebar-tab-${tabs[next]}`)?.focus({ preventScroll: true });
      });
    });

    this._container.querySelector('#sidebar-close-btn')?.addEventListener('click', () => {
      store.toggleSidebar();
    });

    const contentArea = this._container.querySelector('#sidebar-tab-content') as HTMLElement;
    if (contentArea) {
      this.renderTabContent(contentArea, activeTab);
    }
    if (activeTab === 'thumbnails' && previousTop !== undefined) {
      contentArea.scrollTop = previousTop;
    } else {
      this._lastActivePageIndex = -1;
    }
    this.syncPageSelection();
    this.syncOutlineState();
  }

  private syncOutlineState(): void {
    const lang = store.appSettings.language;
    const curPage = store.activePageIndex + 1;

    const addBtnLabel = this._container.querySelector<HTMLElement>('#add-page-bookmark-btn span');
    if (addBtnLabel) {
      const nextText = lang === 'fa' ? `صفحهٔ ${curPage}` : `Page ${curPage}`;
      if (addBtnLabel.textContent !== nextText) {
        addBtnLabel.textContent = nextText;
      }
    }

    this._container.querySelectorAll<HTMLElement>('.bookmark-item[data-bookmark-page]').forEach(item => {
      const pageIdx = parseInt(item.getAttribute('data-bookmark-page') || '-1', 10);
      const isCurrent = pageIdx === store.activePageIndex;
      if (item.classList.contains('is-current') !== isCurrent) {
        item.classList.toggle('is-current', isCurrent);
      }
    });
  }

  private syncAnnotationSelection(): void {
    this._container.querySelectorAll<HTMLElement>('.annot-card[data-annot-jump-id]').forEach(card => {
      const id = card.getAttribute('data-annot-jump-id') || '';
      const isCurrent = id.length > 0 && store.selectedAnnotationIds.has(id);
      if (card.classList.contains('is-current') !== isCurrent) {
        card.classList.toggle('is-current', isCurrent);
      }
    });
  }

  private syncPageSelection(): void {
    const doc = store.activeDocument;
    const selected = store.selectedPageIndices;
    const active = store.activePageIndex;
    const effective = store.effectivePageSelection();
    const lang = store.appSettings.language;
    let activeCard: HTMLElement | null = null;
    this._container.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]').forEach(card => {
      const idx = parseInt(card.dataset.page || '-1', 10);

      const isSelected = selected.has(idx);
      if (card.classList.contains('is-selected') !== isSelected) {
        card.classList.toggle('is-selected', isSelected);
        card.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      }

      const isActive = idx === active;
      if (card.classList.contains('is-active') !== isActive) {
        card.classList.toggle('is-active', isActive);
        card.setAttribute('aria-current', isActive ? 'true' : 'false');
      }

      const img = card.querySelector<HTMLImageElement>('[data-thumb-frame] img');
      if (img) {
        const rot = ((store.pageRotations[idx] || 0) % 360 + 360) % 360;
        const nextTransform = rot ? `rotate(${rot}deg)` : '';
        if (img.style.transform !== nextTransform) {
          img.style.transform = nextTransform;
        }
      }

      if (isActive) activeCard = card;
    });

    // Keep the top Extract button label synced with the number of selected pages
    const extractBtnLabel = this._container.querySelector<HTMLElement>('#sidebar-extract-pdf-btn span');
    if (extractBtnLabel) {
      extractBtnLabel.textContent = effective.length > 1
        ? `${tr('Extract', 'استخراج')} (${effective.length})`
        : tr('Extract', 'استخراج');
    }

    // Keep the multi-select toggle & contextual selection bar synced
    const selectToggleBtn = this._container.querySelector<HTMLElement>('#sidebar-select-toggle');
    if (selectToggleBtn) {
      selectToggleBtn.classList.toggle('is-active', this._selectionMode);
      selectToggleBtn.setAttribute('aria-pressed', this._selectionMode ? 'true' : 'false');
    }

    const selectionBar = this._container.querySelector<HTMLElement>('#sidebar-selection-bar');
    if (selectionBar) {
      const showBar = this._selectionMode || selected.size > 1;
      selectionBar.classList.toggle('is-hidden', !showBar);
      const countEl = selectionBar.querySelector<HTMLElement>('.sidebar-select-count');
      if (countEl) {
        const count = selected.size > 0 ? selected.size : (this._selectionMode ? 0 : effective.length);
        countEl.innerHTML = lang === 'fa'
          ? `<span class="sidebar-select-count-num tabular-nums">${count}</span> انتخاب‌شده`
          : `<span class="sidebar-select-count-num tabular-nums">${count}</span> selected`;
      }
      const deleteBtn = selectionBar.querySelector<HTMLButtonElement>('#sidebar-sel-delete-btn');
      if (deleteBtn && doc) {
        deleteBtn.disabled = effective.length === 0 || effective.length >= doc.pageCount;
      }
      const dupBtn = selectionBar.querySelector<HTMLButtonElement>('#sidebar-sel-duplicate-btn');
      if (dupBtn) dupBtn.disabled = selected.size === 0 && !doc;
      const rotBtn = selectionBar.querySelector<HTMLButtonElement>('#sidebar-sel-rotate-btn');
      if (rotBtn) rotBtn.disabled = selected.size === 0 && !doc;
    }

    const thumbList = this._container.querySelector<HTMLElement>('#thumbnail-list');
    if (thumbList) {
      thumbList.classList.toggle('is-selection-mode', this._selectionMode);
      thumbList.classList.toggle('has-multi-select', selected.size > 1);
    }

    if (this._lastActivePageIndex !== active) {
      if (activeCard) {
        (activeCard as HTMLElement).scrollIntoView({ block: 'nearest' });
      } else if (this._isVirtualized && this._virtualStride > 0 && active >= 0) {
        const contentArea = this._container.querySelector<HTMLElement>('#sidebar-tab-content');
        if (contentArea && contentArea.clientHeight > 0) {
          const targetRow = Math.floor(active / 2);
          const rowTop = this._virtualOrigin + targetRow * this._virtualStride;
          const rowBottom = rowTop + this._virtualStride;
          const viewTop = contentArea.scrollTop;
          const viewBottom = viewTop + contentArea.clientHeight;
          if (rowTop < viewTop) {
            contentArea.scrollTop = Math.max(0, rowTop);
          } else if (rowBottom > viewBottom) {
            contentArea.scrollTop = Math.max(0, rowBottom - contentArea.clientHeight);
          }
        }
      }
    }
    this._lastActivePageIndex = active;
  }

  /**
   * Opens a file picker to merge one or more external PDF files at `atIndex`
   * (defaults to right after the currently selected/active page).
   */
  public promptMergeExternalPdf(atIndex?: number): void {
    const doc = store.activeDocument;
    if (!doc || doc.notebook) return;
    const selection = store.effectivePageSelection();
    const targetIdx = atIndex !== undefined
      ? Math.max(0, Math.min(doc.pageCount, atIndex))
      : (selection.length > 0 ? selection[selection.length - 1] + 1 : (store.activePageIndex || 0) + 1);

    const tempInput = document.createElement('input');
    tempInput.type = 'file';
    tempInput.accept = 'application/pdf,.pdf';
    tempInput.multiple = true;
    tempInput.style.display = 'none';
    document.body.appendChild(tempInput);

    tempInput.addEventListener('change', async () => {
      const files = Array.from(tempInput.files || []).filter(
        f => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
      );
      tempInput.remove();
      if (files.length === 0) return;
      await this.mergeDroppedOrPickedFiles(files, targetIdx);
    });

    tempInput.click();
  }

  private async mergeDroppedOrPickedFiles(files: File[], insertAt: number): Promise<void> {
    const doc = store.activeDocument;
    if (!doc || doc.notebook || files.length === 0) return;
    if (pageActions.isBusy) return;

    try {
      const buffers: Uint8Array[] = [];
      for (const file of files) {
        const ab = await file.arrayBuffer();
        if (ab.byteLength > 0) {
          buffers.push(new Uint8Array(ab));
        }
      }
      if (buffers.length === 0) return;
      const inserted = await pageActions.mergeExternalPdfBytes(insertAt, buffers);
      if (inserted > 0) {
        showToast(t('sidebar.pages.merged', { count: inserted }), 'success');
      } else {
        showToast(t('sidebar.pages.failed'), 'error');
      }
    } catch (err) {
      console.error('Could not merge external PDF files:', err);
      showToast(t('sidebar.pages.failed'), 'error');
    }
  }

  private syncPageBadges(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    this._container.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]').forEach(card => {
      const idx = parseInt(card.dataset.page || '-1', 10);
      const frame = card.querySelector<HTMLElement>('[data-thumb-frame]');
      if (!frame) return;
      const count = doc.annotations[idx]?.length || 0;
      const badge = frame.querySelector<HTMLElement>('.thumbnail-badge');
      if (count === 0) {
        badge?.remove();
      } else if (badge) {
        if (badge.textContent !== String(count)) badge.textContent = String(count);
      } else {
        const el = document.createElement('span');
        el.className = 'thumbnail-badge';
        el.textContent = String(count);
        frame.appendChild(el);
      }
    });
  }

  private renderOutlineTreeHtml(items: PDFBookmarkItem[], depth = 0): string {
    const isFa = store.appSettings.language === 'fa';
    return items.map((item) => {
      const hasPage = typeof item.pageIndex === 'number' && Number.isFinite(item.pageIndex);
      const hasChildren = Boolean(item.items && item.items.length > 0);
      const padStart = 10 + Math.min(depth, 5) * 14;
      const isCurrent = hasPage && item.pageIndex === store.activePageIndex;
      return `
        <div class="outline-tree-node">
          <button type="button"
                  class="list-card is-interactive bookmark-item ${isCurrent ? 'is-current' : ''}"
                  style="padding-inline-start:${padStart}px;"
                  ${hasPage ? `data-bookmark-page="${item.pageIndex}"` : 'disabled'}>
            <span class="list-card-icon">${getIconSvg(hasChildren ? 'bookOpen' : 'book', 13)}</span>
            <span class="list-card-title bookmark-item-title" dir="auto">${escapeHtml(item.title || (isFa ? 'بخش بدون عنوان' : 'Untitled section'))}</span>
            ${hasPage ? `<span class="bookmark-page-pill">${item.pageIndex! + 1}</span>` : ''}
          </button>
          ${hasChildren ? `<div class="outline-tree-children">${this.renderOutlineTreeHtml(item.items!, depth + 1)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  private localizeHistoryDescription(desc: string, lang: 'en' | 'fa'): string {
    if (lang !== 'fa') return desc;
    return desc
      .replace(/^Delete (\d+) annotation\(s\) on page (\d+)$/, 'حذف $1 مورد از صفحهٔ $2')
      .replace(/^Transform (\d+) annotation\(s\) on page (\d+)$/, 'تغییر $1 مورد در صفحهٔ $2')
      .replace(/^Paste (\d+) annotation\(s\) on page (\d+)$/, 'چسباندن $1 مورد در صفحهٔ $2')
      .replace(/^Reorder (\d+) annotation\(s\) on page (\d+)$/, 'تغییر ترتیب $1 مورد در صفحهٔ $2')
      .replace(/ to page (\d+)$/, ' به صفحهٔ $1')
      .replace(/^Add\s+(.+)$/i, 'افزودن $1')
      .replace(/^Modify\s+(.+)$/i, 'ویرایش $1')
      .replace(/^Delete\s+(\d+)\s+annotations?$/i, 'حذف $1 مورد')
      .replace(/^Move\s+\/\s+Transform\s+annotations?$/i, 'جابه‌جایی و تغییر اندازه')
      .replace(/^Slice\s+stroke$/i, 'برش خط با پاک‌کن')
      .replace(/\bpen\b/gi, ' دست‌خط')
      .replace(/\bhighlighter\b/gi, ' هایلایت')
      .replace(/\brectangle\b/gi, ' مستطیل')
      .replace(/\bellipse\b/gi, ' دایره/بیضی')
      .replace(/\bline\b/gi, ' خط')
      .replace(/\barrow\b/gi, ' پیکان')
      .replace(/\bpolygon\b/gi, ' چندضلعی')
      .replace(/\bfreeform-shape\b/gi, ' شکل آزاد')
      .replace(/\btext\b/gi, ' کادر متن')
      .replace(/\bsticky-note\b/gi, ' یادداشت چسبان')
      .replace(/\bstamp\b/gi, ' مهر/تصویر')
      .replace(/\bsignature\b/gi, ' امضا');
  }

  private renderTabContent(el: HTMLElement, tab: string) {
    const doc = store.activeDocument;
    const lang = store.appSettings.language;

    if (!doc) {
      el.innerHTML = `<div class="empty-note">${lang === 'fa' ? 'هیچ سندی باز نیست' : 'No document active'}</div>`;
      return;
    }

    if (tab === 'thumbnails') {
      const selected = store.selectedPageIndices;
      const effective = store.effectivePageSelection();
      const isNotebook = !!doc.notebook;
      const bookmarkedPages = new Set((doc.userBookmarks || []).map(b => b.pageIndex));
      const showSelectionBar = this._selectionMode || selected.size > 1;
      const selCount = selected.size > 0 ? selected.size : (this._selectionMode ? 0 : effective.length);

      this.resetVirtualState();
      this._isVirtualized = doc.pageCount > VIRTUAL_THUMBNAIL_THRESHOLD;

      el.innerHTML = `
        <div class="sidebar-pages-toolbar">
          <button type="button" class="sidebar-page-action-btn" id="sidebar-merge-pdf-btn" ${isNotebook ? 'disabled' : ''} title="${escapeHtml(tr('Merge external PDF file(s) into this document (or drag & drop PDF here)', 'ادغام فایل پی‌دی‌اف خارجی در این سند (یا رها کردن فایل در اینجا)'))}">
            ${getIconSvg('merge', 13)}
            <span>${tr('Merge', 'ادغام')}</span>
          </button>
          <button type="button" class="sidebar-page-action-btn" id="sidebar-extract-pdf-btn" title="${escapeHtml(tr('Extract selected page(s) as a standalone PDF file', 'استخراج صفحات انتخاب‌شده به‌صورت فایل پی‌دی‌اف مجزا'))}">
            ${getIconSvg('extract', 13)}
            <span>${tr('Extract', 'استخراج')}</span>
          </button>
          <button type="button" class="sidebar-page-action-btn" id="sidebar-crop-pdf-btn" ${isNotebook ? 'disabled' : ''} title="${escapeHtml(tr('Crop page margins', 'برش حاشیه صفحات'))}">
            ${getIconSvg('crop', 13)}
            <span>${tr('Crop', 'برش')}</span>
          </button>
        </div>
        <div class="sidebar-selection-bar ${showSelectionBar ? '' : 'is-hidden'}" id="sidebar-selection-bar">
          <span class="sidebar-select-count">${lang === 'fa' ? `<span class="sidebar-select-count-num tabular-nums">${selCount}</span> انتخاب‌شده` : `<span class="sidebar-select-count-num tabular-nums">${selCount}</span> selected`}</span>
          <div class="sidebar-select-actions">
            <button type="button" class="sidebar-sel-btn" id="sidebar-sel-all-btn" title="${escapeHtml(t('sidebar.pages.selectAll'))}">
              ${tr('All', 'همه')}
            </button>
            <button type="button" class="sidebar-sel-btn is-icon" id="sidebar-sel-duplicate-btn" title="${escapeHtml(t('sidebar.pages.duplicate'))}" aria-label="${escapeHtml(t('sidebar.pages.duplicate'))}">
              ${getIconSvg('copy', 12)}
            </button>
            <button type="button" class="sidebar-sel-btn is-icon" id="sidebar-sel-rotate-btn" title="${escapeHtml(t('sidebar.pages.rotateCw'))}" aria-label="${escapeHtml(t('sidebar.pages.rotateCw'))}">
              ${getIconSvg('rotate', 12)}
            </button>
            <button type="button" class="sidebar-sel-btn is-icon is-danger" id="sidebar-sel-delete-btn" ${effective.length === 0 || effective.length >= doc.pageCount ? 'disabled' : ''} title="${escapeHtml(t('sidebar.pages.delete'))}" aria-label="${escapeHtml(t('sidebar.pages.delete'))}">
              ${getIconSvg('trash', 12)}
            </button>
            <button type="button" class="sidebar-sel-btn is-done" id="sidebar-sel-done-btn">
              ${tr('Done', 'تایید')}
            </button>
          </div>
        </div>
        <div class="thumbnail-list ${this._selectionMode ? 'is-selection-mode' : ''} ${selected.size > 1 ? 'has-multi-select' : ''}" id="thumbnail-list" data-doc-id="${escapeHtml(doc.id)}" data-total-pages="${doc.pageCount}" tabindex="0" role="listbox" aria-multiselectable="true">
          <div class="thumbnail-drop-indicator" id="thumbnail-drop-indicator" aria-hidden="true"></div>
          ${this._isVirtualized
            ? ''
            : doc.pages.map((_p, idx) => this.buildThumbnailCardHtml(doc, idx, bookmarkedPages, selected, lang)).join('') + this.buildAddPageSlotHtml()}
        </div>
      `;

      el.querySelector('#sidebar-merge-pdf-btn')?.addEventListener('click', () => {
        this.promptMergeExternalPdf();
      });
      el.querySelector('#sidebar-extract-pdf-btn')?.addEventListener('click', () => {
        const sel = store.effectivePageSelection();
        void this.runPageAction(async () => {
          const ok = await pageActions.extractPagesToFile(sel);
          if (ok) showToast(t('sidebar.pages.extracted', { count: sel.length }), 'success');
          return ok;
        });
      });
      el.querySelector('#sidebar-crop-pdf-btn')?.addEventListener('click', () => {
        void cropDialog.open(store.activePageIndex);
      });

      // Multi-select action bar listeners
      el.querySelector('#sidebar-sel-all-btn')?.addEventListener('click', () => {
        if (store.selectedPageIndices.size >= doc.pageCount) {
          store.setSelectedPageIndices([]);
        } else {
          const all: number[] = [];
          for (let i = 0; i < doc.pageCount; i++) all.push(i);
          store.setSelectedPageIndices(all);
        }
      });
      el.querySelector('#sidebar-sel-duplicate-btn')?.addEventListener('click', () => {
        const sel = store.effectivePageSelection();
        if (sel.length === 0) return;
        void this.runPageAction(() => pageActions.duplicatePages(sel));
      });
      el.querySelector('#sidebar-sel-rotate-btn')?.addEventListener('click', () => {
        const sel = store.effectivePageSelection();
        if (sel.length === 0) return;
        void this.runPageAction(() => pageActions.rotatePages(sel, 90));
      });
      el.querySelector('#sidebar-sel-delete-btn')?.addEventListener('click', () => {
        const sel = store.effectivePageSelection();
        if (sel.length === 0 || sel.length >= doc.pageCount) return;
        void this.runPageAction(async () => {
          const ok = await pageActions.deletePages(sel);
          if (ok) {
            showToast(sel.length > 1
              ? t('sidebar.pages.deletedMany', { count: sel.length })
              : t('sidebar.pages.deleted'), 'success');
          }
          return ok;
        });
      });
      el.querySelector('#sidebar-sel-done-btn')?.addEventListener('click', () => {
        this._selectionMode = false;
        store.setSelectedPageIndices([]);
        this._lastRenderKey = '';
        this.render();
      });

      const list = el.querySelector<HTMLElement>('#thumbnail-list');
      if (list) this.bindThumbnailList(list, doc);
      this.fillThumbnails(el, doc.id, this._structureRevision);
    } else if (tab === 'outline') {
      const userBookmarks = doc.userBookmarks || [];
      const pdfOutline = doc.bookmarks || [];
      const curPage = store.activePageIndex + 1;

      el.innerHTML = `
        <div class="panel-stack">
          <div class="bookmark-add-stack">
            <div class="bookmark-add-box">
              <label class="bookmark-field">
                ${getIconSvg('text', 15)}
                <input type="text" id="custom-bookmark-input" class="field bookmark-add-input" dir="auto"
                       placeholder="${lang === 'fa' ? 'عنوان نشانک…' : 'Bookmark title…'}"
                       aria-label="${lang === 'fa' ? 'عنوان نشانک' : 'Bookmark title'}">
              </label>
              <button type="button" class="bookmark-add-btn" id="add-page-bookmark-btn" title="${lang === 'fa' ? 'نشانه‌گذاری صفحه فعلی' : 'Bookmark current page'}">
                ${getIconSvg('bookmarkPlus', 14)}
                <span>${lang === 'fa' ? `صفحهٔ ${curPage}` : `Page ${curPage}`}</span>
              </button>
            </div>
            <label class="bookmark-field">
              ${getIconSvg('stickyNote', 15)}
              <input type="text" id="custom-bookmark-note-input" class="field bookmark-note-input" dir="auto"
                     placeholder="${lang === 'fa' ? 'یادداشت کوتاه (اختیاری)…' : 'Note (optional)…'}"
                     aria-label="${lang === 'fa' ? 'یادداشت نشانک' : 'Bookmark note'}">
            </label>
          </div>

          ${userBookmarks.length > 0 ? `
            <div class="sidebar-section-bar" style="margin-top:4px;">
              <span class="sidebar-section-label">${lang === 'fa' ? 'نشانک‌های من' : 'Saved Bookmarks'}</span>
              <span class="badge">${userBookmarks.length}</span>
            </div>
            <div class="panel-stack">
              ${userBookmarks.map(ub => `
                <div class="bookmark-card-wrapper" data-bookmark-wrapper="${escapeHtml(ub.id)}">
                  <div class="list-card is-interactive bookmark-item ${ub.pageIndex === store.activePageIndex ? 'is-current' : ''}"
                       data-bookmark-page="${ub.pageIndex}">
                    <span class="list-card-icon">${getIconSvg('bookmarkFilled', 13)}</span>
                    <div class="bookmark-item-body">
                      <span class="list-card-title bookmark-item-title" dir="auto">${escapeHtml(ub.title)}</span>
                      ${ub.note ? `<div class="bookmark-note-preview" dir="auto">${escapeHtml(ub.note)}</div>` : ''}
                    </div>
                    <span class="bookmark-page-pill">${ub.pageIndex + 1}</span>
                    <button type="button" class="bookmark-edit-btn" data-edit-bookmark="${escapeHtml(ub.id)}" title="${lang === 'fa' ? 'ویرایش عنوان و یادداشت' : 'Edit title & note'}" aria-label="${lang === 'fa' ? 'ویرایش نشانک' : 'Edit bookmark'}">
                      ${getIconSvg('pen', 11)}
                    </button>
                    <button type="button" class="bookmark-delete-btn" data-remove-bookmark="${escapeHtml(ub.id)}" title="${lang === 'fa' ? 'حذف نشانک' : 'Remove bookmark'}" aria-label="${lang === 'fa' ? 'حذف نشانک' : 'Remove bookmark'}">
                      ${getIconSvg('close', 11)}
                    </button>
                  </div>
                  <div class="bookmark-inline-editor is-hidden" data-bookmark-editor="${escapeHtml(ub.id)}">
                    <input type="text" class="field bookmark-edit-title-input" data-edit-bm-title="${escapeHtml(ub.id)}" dir="auto"
                           value="${escapeHtml(ub.title)}"
                           placeholder="${lang === 'fa' ? 'عنوان نشانک…' : 'Bookmark title…'}">
                    <textarea class="field bookmark-edit-note-input" data-edit-bm-note="${escapeHtml(ub.id)}" dir="auto" rows="2"
                              placeholder="${lang === 'fa' ? 'یادداشت برای این نشانک…' : 'Note for this bookmark…'}">${escapeHtml(ub.note || '')}</textarea>
                    <div class="bookmark-inline-editor-actions">
                      <button type="button" class="secondary-btn is-compact" data-cancel-bm="${escapeHtml(ub.id)}">${lang === 'fa' ? 'انصراف' : 'Cancel'}</button>
                      <button type="button" class="primary-btn is-compact" data-save-bm="${escapeHtml(ub.id)}">${lang === 'fa' ? 'ذخیره' : 'Save'}</button>
                    </div>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : ''}

          ${pdfOutline.length > 0 ? `
            <div class="sidebar-section-bar" style="margin-top:${userBookmarks.length > 0 ? '8px' : '2px'};">
              <span class="sidebar-section-label">${lang === 'fa' ? 'فهرست مطالب کتاب' : 'Document Outline'}</span>
              <span class="badge">${pdfOutline.length}</span>
            </div>
            <div class="panel-stack outline-tree-root">
              ${this.renderOutlineTreeHtml(pdfOutline, 0)}
            </div>
          ` : userBookmarks.length === 0 ? `
            <div class="sidebar-section-bar" style="margin-top:2px;">
              <span class="sidebar-section-label">${lang === 'fa' ? 'فهرست مطالب کتاب' : 'Document Outline'}</span>
            </div>
            <div class="sidebar-empty-state">
              <div class="sidebar-empty-icon">${getIconSvg('bookOpen', 22)}</div>
              <div class="sidebar-empty-title">${lang === 'fa' ? 'فهرستی در این پی‌دی‌اف ثبت نشده است' : 'No table of contents in this PDF'}</div>
              <div class="sidebar-empty-sub">${lang === 'fa' ? 'می‌توانید از دکمه بالا برای نشانه‌گذاری صفحات دلخواه استفاده کنید.' : 'Use the button above to bookmark any page for quick access.'}</div>
            </div>
          ` : ''}
        </div>
      `;

      const bookmarkInput = el.querySelector<HTMLInputElement>('#custom-bookmark-input');
      const bookmarkNoteInput = el.querySelector<HTMLInputElement>('#custom-bookmark-note-input');
      const addBookmarkBtn = el.querySelector<HTMLButtonElement>('#add-page-bookmark-btn');
      const handleAddBookmark = () => {
        const pageIdx = store.activePageIndex;
        const customTitle = bookmarkInput?.value.trim() || `${lang === 'fa' ? 'صفحه' : 'Page'} ${pageIdx + 1}`;
        const customNote = bookmarkNoteInput?.value.trim() || undefined;
        store.addUserBookmark(pageIdx, customTitle, customNote);
        showToast(lang === 'fa' ? `صفحه ${pageIdx + 1} نشانه‌گذاری شد` : `Bookmarked Page ${pageIdx + 1}`, 'success');
      };

      addBookmarkBtn?.addEventListener('click', handleAddBookmark);
      bookmarkInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleAddBookmark();
        }
      });
      bookmarkNoteInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleAddBookmark();
        }
      });

      el.querySelectorAll<HTMLElement>('[data-edit-bookmark]').forEach((editBtn) => {
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const bmId = editBtn.getAttribute('data-edit-bookmark');
          if (!bmId) return;
          const editor = el.querySelector<HTMLElement>(`[data-bookmark-editor="${CSS.escape(bmId)}"]`);
          if (!editor) return;
          const isHidden = editor.classList.toggle('is-hidden');
          if (!isHidden) {
            const noteInput = editor.querySelector<HTMLTextAreaElement>(`[data-edit-bm-note="${CSS.escape(bmId)}"]`);
            noteInput?.focus();
          }
        });
      });

      el.querySelectorAll<HTMLElement>('[data-cancel-bm]').forEach((cancelBtn) => {
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const bmId = cancelBtn.getAttribute('data-cancel-bm');
          if (!bmId) return;
          const editor = el.querySelector<HTMLElement>(`[data-bookmark-editor="${CSS.escape(bmId)}"]`);
          editor?.classList.add('is-hidden');
        });
      });

      el.querySelectorAll<HTMLElement>('[data-save-bm]').forEach((saveBtn) => {
        saveBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const bmId = saveBtn.getAttribute('data-save-bm');
          if (!bmId) return;
          const titleField = el.querySelector<HTMLInputElement>(`[data-edit-bm-title="${CSS.escape(bmId)}"]`);
          const noteField = el.querySelector<HTMLTextAreaElement>(`[data-edit-bm-note="${CSS.escape(bmId)}"]`);
          store.updateUserBookmark(bmId, {
            title: titleField?.value.trim() || undefined,
            note: noteField?.value.trim() ?? ''
          });
          showToast(lang === 'fa' ? 'نشانک بروزرسانی شد' : 'Bookmark updated', 'success');
        });
      });

      el.querySelectorAll<HTMLElement>('[data-remove-bookmark]').forEach((delBtn) => {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const bmId = delBtn.getAttribute('data-remove-bookmark');
          if (bmId) {
            store.removeUserBookmark(bmId);
          }
        });
      });

      el.querySelectorAll<HTMLElement>('[data-bookmark-page]').forEach((itemEl) => {
        itemEl.addEventListener('click', (e) => {
          const target = e.target as HTMLElement;
          if (target.closest('[data-remove-bookmark]') || target.closest('[data-edit-bookmark]')) return;
          const pageIdx = parseInt(itemEl.getAttribute('data-bookmark-page') || '-1', 10);
          if (Number.isFinite(pageIdx) && pageIdx >= 0 && pageIdx < doc.pageCount) {
            viewportManager.navigateWithJumpHistory(pageIdx);
          }
        });
      });
    } else if (tab === 'search') {
      el.innerHTML = `
        <div class="panel-stack">
          <div class="sidebar-search-box">
            <span class="sidebar-search-icon">${getIconSvg('search', 14)}</span>
            <input type="search" id="pdf-search-input" class="sidebar-search-input" dir="auto"
                   value="${escapeHtml(store.searchQuery)}"
                   placeholder="${lang === 'fa' ? 'جستجو در سند…' : 'Search document…'}"
                   aria-label="${lang === 'fa' ? 'جستجوی متن در سند' : 'Search text in document'}">
            <span id="search-status-bar" class="sidebar-search-count"></span>
            <div class="sidebar-search-actions">
              <button type="button" class="sidebar-search-nav-btn" id="pdf-search-prev" title="${lang === 'fa' ? 'نتیجه قبلی (Shift+Enter)' : 'Previous match (Shift+Enter)'}" aria-label="${lang === 'fa' ? 'نتیجه قبلی' : 'Previous match'}">
                ${getIconSvg('chevronUp', 14)}
              </button>
              <button type="button" class="sidebar-search-nav-btn" id="pdf-search-next" title="${lang === 'fa' ? 'نتیجه بعدی (Enter)' : 'Next match (Enter)'}" aria-label="${lang === 'fa' ? 'نتیجه بعدی' : 'Next match'}">
                ${getIconSvg('chevronDown', 14)}
              </button>
              <button type="button" class="sidebar-search-nav-btn is-clear" id="pdf-search-clear" title="${lang === 'fa' ? 'پاک کردن جستجو (Esc)' : 'Clear search (Esc)'}" aria-label="${lang === 'fa' ? 'پاک کردن جستجو' : 'Clear search'}">
                ${getIconSvg('close', 13)}
              </button>
            </div>
          </div>
          <div id="search-results-list" class="panel-stack search-results-container"></div>
        </div>
      `;

      const searchInput = el.querySelector<HTMLInputElement>('#pdf-search-input');
      const prevBtn = el.querySelector<HTMLButtonElement>('#pdf-search-prev');
      const nextBtn = el.querySelector<HTMLButtonElement>('#pdf-search-next');
      const clearBtn = el.querySelector<HTMLButtonElement>('#pdf-search-clear');

      this.renderSearchResultsList();

      const triggerSearch = (rawQuery: string, autoJumpFirst: boolean) => {
        void this.executeConcurrentSearch(doc, rawQuery, autoJumpFirst);
      };

      searchInput?.addEventListener('input', () => {
        if (this._searchDebounceTimer !== null) {
          window.clearTimeout(this._searchDebounceTimer);
          this._searchDebounceTimer = null;
        }
        const val = searchInput.value.trim();
        if (!val) {
          this._searchToken++;
          store.clearSearchResults();
          this.renderSearchResultsList();
          window.app?.repaintAllRenderedAnnotations();
          return;
        }
        this._searchDebounceTimer = window.setTimeout(() => {
          this._searchDebounceTimer = null;
          triggerSearch(val, true);
        }, 120);
      });

      searchInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.cancelAndResetSearch();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (this._searchDebounceTimer !== null) {
            window.clearTimeout(this._searchDebounceTimer);
            this._searchDebounceTimer = null;
          }
          const val = searchInput.value.trim();
          if (!val) return;
          if (val.toLowerCase() === store.searchQuery.toLowerCase() && store.searchMatches.length > 0) {
            const delta = e.shiftKey ? -1 : 1;
            const nextIdx = (store.activeSearchMatchIndex + delta + store.searchMatches.length) % store.searchMatches.length;
            this.jumpToSearchMatch(nextIdx);
          } else {
            triggerSearch(val, true);
          }
        }
      });

      prevBtn?.addEventListener('click', () => {
        if (store.searchMatches.length === 0) return;
        const nextIdx = (store.activeSearchMatchIndex - 1 + store.searchMatches.length) % store.searchMatches.length;
        this.jumpToSearchMatch(nextIdx);
      });

      nextBtn?.addEventListener('click', () => {
        if (store.searchMatches.length === 0) return;
        const nextIdx = (store.activeSearchMatchIndex + 1) % store.searchMatches.length;
        this.jumpToSearchMatch(nextIdx);
      });

      clearBtn?.addEventListener('click', () => {
        this.cancelAndResetSearch();
      });
    } else if (tab === 'annotations') {
      const filter = this._annotationFilter;
      const filterChips: Array<{ id: AnnotationFilterCategory; label: string }> = [
        { id: 'all', label: lang === 'fa' ? 'همه' : 'All' },
        { id: 'ink', label: lang === 'fa' ? 'قلم' : 'Ink' },
        { id: 'text', label: lang === 'fa' ? 'یادداشت' : 'Notes' },
        { id: 'shapes', label: lang === 'fa' ? 'اشکال' : 'Shapes' }
      ];

      const pageGroups: Array<{ pageIndex: number; items: Array<{ ann: Annotation; info: ReturnType<typeof describeAnnotationItem> }> }> = [];
      let totalMatching = 0;

      const sortedPages = Object.keys(doc.annotations || {})
        .map(Number)
        .filter((idx) => Number.isFinite(idx) && Array.isArray(doc.annotations[idx]) && doc.annotations[idx].length > 0)
        .sort((a, b) => a - b);

      for (const pageIdx of sortedPages) {
        const rawList = doc.annotations[pageIdx] || [];
        const filtered = rawList
          .map((ann) => ({ ann, info: describeAnnotationItem(ann, lang) }))
          .filter((entry) => filter === 'all' || entry.info.category === filter);
        if (filtered.length > 0) {
          pageGroups.push({ pageIndex: pageIdx, items: filtered });
          totalMatching += filtered.length;
        }
      }

      el.innerHTML = `
        <div class="panel-stack">
          <div class="annot-filter-bar" role="tablist" aria-label="${lang === 'fa' ? 'فیلتر حاشیه‌نویسی‌ها' : 'Filter annotations'}">
            ${filterChips.map((chip) => `
              <button type="button"
                      class="annot-filter-tab ${filter === chip.id ? 'is-active' : ''}"
                      data-annot-filter="${chip.id}"
                      role="tab"
                      aria-selected="${filter === chip.id ? 'true' : 'false'}">
                ${escapeHtml(chip.label)}
              </button>
            `).join('')}
          </div>

          <div class="annot-actions-bar">
            <button type="button" class="annot-util-btn" id="sidebar-copy-annots-md">
              ${getIconSvg('copy', 12)}
              <span>${lang === 'fa' ? 'کپی خلاصه' : 'Copy Summary'}</span>
            </button>
            <button type="button" class="annot-util-btn" id="sidebar-export-annots-md">
              ${getIconSvg('fileDown', 12)}
              <span>${lang === 'fa' ? 'خروجی <bdi dir="ltr">.md</bdi>' : 'Export .md'}</span>
            </button>
          </div>

          ${totalMatching === 0 ? `
            <div class="sidebar-empty-state">
              <div class="sidebar-empty-icon">${getIconSvg('annotations', 22)}</div>
              <div class="sidebar-empty-title">${lang === 'fa' ? 'موردی در این دسته‌بندی یافت نشد' : 'No annotations in this view'}</div>
              <div class="sidebar-empty-sub">${lang === 'fa' ? 'با ابزارهای هایلایت، یادداشت، متن یا اندازه‌گیری روی صفحات علامت‌گذاری کنید.' : 'Use Highlighter, Sticky Notes, Shapes, or Measure tools on any page to see them listed here.'}</div>
            </div>
          ` : pageGroups.map((group) => `
            <div class="sidebar-section-bar annot-page-bar">
              <span class="sidebar-section-label">${lang === 'fa' ? `صفحه ${group.pageIndex + 1}` : `Page ${group.pageIndex + 1}`}</span>
              <span class="annot-page-count tabular-nums">${group.items.length}</span>
            </div>
            <div class="annot-card-list">
              ${group.items.map(({ ann, info }) => {
                const isSelected = store.selectedAnnotationIds.has(ann.id);
                return `
                  <div class="list-card is-interactive annot-card ${isSelected ? 'is-current' : ''}"
                       data-annot-jump-page="${ann.pageIndex}"
                       data-annot-jump-id="${escapeHtml(ann.id)}">
                    <span class="annot-card-swatch" style="background:${escapeHtml(info.color)};"></span>
                    <span class="annot-card-icon">${getIconSvg(info.icon as any, 15)}</span>
                    <div class="annot-card-body">
                      <span class="annot-card-title" dir="auto">${escapeHtml(info.title)}</span>
                      <div class="annot-card-sub tabular-nums" dir="auto">${escapeHtml(info.subtitle)}</div>
                    </div>
                    <button type="button" class="bookmark-delete-btn annot-card-delete"
                            data-delete-annot-page="${ann.pageIndex}"
                            data-delete-annot-id="${escapeHtml(ann.id)}"
                            title="${lang === 'fa' ? 'حذف این مورد' : 'Delete annotation'}"
                            aria-label="${lang === 'fa' ? 'حذف این مورد' : 'Delete annotation'}">
                      ${getIconSvg('trash', 12)}
                    </button>
                  </div>
                `;
              }).join('')}
            </div>
          `).join('')}
        </div>
      `;

      el.querySelectorAll<HTMLButtonElement>('[data-annot-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextFilter = btn.getAttribute('data-annot-filter') as AnnotationFilterCategory;
          if (nextFilter && nextFilter !== this._annotationFilter) {
            this._annotationFilter = nextFilter;
            this._lastRenderKey = '';
            this.render();
          }
        });
      });

      el.querySelector('#sidebar-copy-annots-md')?.addEventListener('click', async () => {
        const md = buildAnnotationsMarkdownSummary(doc, lang);
        try {
          await navigator.clipboard.writeText(md);
          showToast(lang === 'fa' ? 'خلاصه حاشیه‌نویسی‌ها در کلیپ‌بورد کپی شد' : 'Markdown summary copied to clipboard', 'success');
        } catch {
          showToast(lang === 'fa' ? 'امکان کپی در کلیپ‌بورد وجود ندارد' : 'Clipboard copy unavailable', 'error');
        }
      });

      el.querySelector('#sidebar-export-annots-md')?.addEventListener('click', () => {
        const md = buildAnnotationsMarkdownSummary(doc, lang);
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const baseName = (doc.name || 'document').replace(/\.pdf$/i, '');
        a.download = `${baseName}-notes.md`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        showToast(lang === 'fa' ? 'فایل خلاصه Markdown دانلود شد' : 'Markdown summary exported', 'success');
      });

      el.querySelectorAll<HTMLElement>('[data-annot-jump-id]').forEach((card) => {
        card.addEventListener('click', (e) => {
          if ((e.target as HTMLElement).closest('[data-delete-annot-id]')) return;
          const pageIdx = parseInt(card.getAttribute('data-annot-jump-page') || '-1', 10);
          const annId = card.getAttribute('data-annot-jump-id') || '';
          if (pageIdx >= 0 && pageIdx < doc.pageCount) {
            viewportManager.navigateWithJumpHistory(pageIdx);
            if (annId) {
              store.selectAnnotation(annId);
              window.app?.repaintAllRenderedAnnotations();
            }
          }
        });
      });

      el.querySelectorAll<HTMLButtonElement>('[data-delete-annot-id]').forEach((delBtn) => {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const pageIdx = parseInt(delBtn.getAttribute('data-delete-annot-page') || '-1', 10);
          const annId = delBtn.getAttribute('data-delete-annot-id') || '';
          const pageAnns = doc.annotations[pageIdx] || [];
          const target = pageAnns.find((a) => a.id === annId);
          if (target) {
            history.execute(new DeleteAnnotationsCommand(pageIdx, [target]));
            window.app?.repaintAllRenderedAnnotations();
          }
        });
      });
    } else if (tab === 'history') {
      const historyItems = history.historyList;
      if (historyItems.length === 0) {
        el.innerHTML = `
          <div class="sidebar-empty-state">
            <div class="sidebar-empty-icon">${getIconSvg('history', 22)}</div>
            <div class="sidebar-empty-title">${lang === 'fa' ? 'هنوز تغییری ثبت نشده است' : 'No actions recorded yet'}</div>
            <div class="sidebar-empty-sub">${lang === 'fa' ? 'تغییرات و یادداشت‌های شما در اینجا نمایش داده می‌شوند.' : 'Your annotation edits and page actions will appear here.'}</div>
          </div>
        `;
      } else {
        el.innerHTML = `
          <div class="panel-stack">
            ${historyItems.slice().reverse().map(h => `
              <div class="list-card history-item-card ${h.isCurrent ? 'is-current' : ''}">
                <span class="list-card-icon">${getIconSvg('clock', 13)}</span>
                <div style="flex:1; min-width:0;">
                  <div class="list-card-title" dir="auto">${escapeHtml(this.localizeHistoryDescription(h.description, lang))}</div>
                  <span class="list-card-meta">${new Date(h.timestamp).toLocaleTimeString()}</span>
                </div>
              </div>
            `).join('')}
          </div>
        `;
      }
    }
  }

  private buildThumbnailCardHtml(
    doc: DocumentSession,
    idx: number,
    bookmarkedPages: Set<number>,
    selected: Set<number>,
    lang: string
  ): string {
    const isActive = idx === store.activePageIndex;
    const isSelected = selected.has(idx);
    const annotCount = doc.annotations[idx]?.length || 0;
    const isBookmarked = bookmarkedPages.has(idx);
    const cachedSrc = this.getThumbnailCacheEntry(`${doc.id}:${this._structureRevision}:${idx}`);
    const fallbackSrc = cachedSrc || this._prevThumbnailByPage.get(`${doc.id}:${idx}`);
    const isStale = !cachedSrc && Boolean(fallbackSrc);
    const rot = ((store.pageRotations[idx] || 0) % 360 + 360) % 360;
    const rotStyle = rot ? ` style="transform: rotate(${rot}deg);"` : '';
    const bmTitle = isBookmarked
      ? (lang === 'fa' ? 'حذف نشانک صفحه' : 'Remove page bookmark')
      : (lang === 'fa' ? 'نشانه‌گذاری صفحه' : 'Bookmark this page');
    const moreTitle = lang === 'fa' ? 'عملیات صفحه' : 'Page options';
    return `
      <div class="thumbnail-card ${isActive ? 'is-active' : ''} ${isSelected ? 'is-selected' : ''}"
           data-page="${idx}" role="option" tabindex="0" draggable="true"
           aria-current="${isActive ? 'true' : 'false'}"
           aria-selected="${isSelected ? 'true' : 'false'}"
           title="${escapeHtml(t('sidebar.pages.goTo', { page: idx + 1 }))}">
        <div class="thumbnail-frame ${fallbackSrc ? '' : 'is-loading'}" data-thumb-frame="${idx}">
          ${fallbackSrc ? `<img src="${fallbackSrc}" ${isStale ? 'data-stale="true"' : ''} decoding="async" draggable="false" alt="Page ${idx + 1} preview"${rotStyle}>` : ''}
          ${annotCount > 0 ? `<span class="thumbnail-badge">${annotCount}</span>` : ''}
          <button type="button"
                  class="thumbnail-bookmark-btn ${isBookmarked ? 'is-bookmarked' : ''}"
                  data-thumb-bookmark="${idx}"
                  aria-pressed="${isBookmarked ? 'true' : 'false'}"
                  title="${escapeHtml(bmTitle)}"
                  aria-label="${escapeHtml(bmTitle)}">
            ${getIconSvg(isBookmarked ? 'bookmarkFilled' : 'bookmark', 14, 1.85)}
          </button>
          <span class="thumbnail-check-indicator" aria-hidden="true">${getIconSvg('check', 11, 2.8)}</span>
        </div>
        <div class="thumbnail-footer">
          <span class="thumbnail-label">${idx + 1}</span>
          <button type="button"
                  class="thumbnail-more-btn"
                  data-thumb-more="${idx}"
                  title="${escapeHtml(moreTitle)}"
                  aria-label="${escapeHtml(moreTitle)}">
            ${getIconSvg('moreHorizontal', 15)}
          </button>
        </div>
      </div>
    `;
  }

  private buildAddPageSlotHtml(): string {
    return `
      <div class="thumbnail-add-slot">
        <button type="button" class="thumbnail-add-card" id="thumbnail-add-page-btn"
                title="${escapeHtml(tr('Add blank page at end', 'افزودن صفحه خالی در انتها'))}"
                aria-label="${escapeHtml(tr('Add page', 'افزودن صفحه'))}">
          <span class="thumbnail-add-icon">${getIconSvg('plus', 18, 1.8)}</span>
          <span class="thumbnail-add-text">${tr('Add page', 'افزودن صفحه')}</span>
        </button>
      </div>
    `;
  }

  private syncVirtualThumbnailRange(
    list: HTMLElement,
    doc: DocumentSession,
    startRow: number,
    endRow: number,
    stride: number,
    _rowGap: number
  ): Map<number, HTMLElement> {
    const totalRows = Math.ceil((doc.pageCount + 1) / 2);
    const clampedStart = Math.max(0, Math.min(totalRows, startRow));
    const clampedEnd = Math.max(clampedStart, Math.min(totalRows, endRow));
    const fromPage = clampedStart * 2;
    const toPage = Math.min(doc.pageCount, clampedEnd * 2);

    list.style.paddingTop = `${Math.round(clampedStart * stride)}px`;
    list.style.paddingBottom = `${Math.round(Math.max(0, totalRows - clampedEnd) * stride)}px`;

    // Remove cards that left the virtual window, keeping any active HTML5 drag source pinned.
    for (const [idx, card] of this._mountedCards) {
      if (idx < fromPage || idx >= toPage) {
        if (this._pinnedDragIdx === idx && this._pinnedDragCard === card) {
          card.classList.add('is-drag-pinned');
          this._mountedCards.delete(idx);
        } else {
          this.releaseCardImages(card);
          card.remove();
          this._mountedCards.delete(idx);
        }
      }
    }

    const bookmarkedPages = new Set((doc.userBookmarks || []).map(b => b.pageIndex));
    const selected = store.selectedPageIndices;
    const lang = store.appSettings.language;
    const indicator = list.querySelector<HTMLElement>('#thumbnail-drop-indicator');
    let anchor: Element | null = indicator;

    for (let idx = fromPage; idx < toPage; idx++) {
      let card = this._mountedCards.get(idx);
      if (!card && this._pinnedDragIdx === idx && this._pinnedDragCard) {
        card = this._pinnedDragCard;
        card.classList.remove('is-drag-pinned');
        this._mountedCards.set(idx, card);
      }
      if (!card) {
        const tpl = document.createElement('template');
        tpl.innerHTML = this.buildThumbnailCardHtml(doc, idx, bookmarkedPages, selected, lang).trim();
        card = tpl.content.firstElementChild as HTMLElement;
        this._mountedCards.set(idx, card);
      }
      const expectedNext = anchor ? anchor.nextElementSibling : list.firstElementChild;
      if (expectedNext !== card) {
        if (anchor && typeof (anchor as Element).after === 'function') {
          anchor.after(card);
        } else if (expectedNext) {
          list.insertBefore(card, expectedNext);
        } else {
          list.appendChild(card);
        }
      }
      anchor = card;
    }

    const shouldShowAddSlot = clampedEnd * 2 > doc.pageCount;
    const existingAddSlot = list.querySelector<HTMLElement>('.thumbnail-add-slot');
    if (shouldShowAddSlot && !existingAddSlot) {
      const tpl = document.createElement('template');
      tpl.innerHTML = this.buildAddPageSlotHtml().trim();
      const slot = tpl.content.firstElementChild as HTMLElement;
      list.appendChild(slot);
    } else if (!shouldShowAddSlot && existingAddSlot) {
      existingAddSlot.remove();
    }

    return this._mountedCards;
  }

  private bindThumbnailList(list: HTMLElement, doc: DocumentSession): void {
    let dragging: number[] = [];
    let dropInsertIndex: number | null = null;
    let dragRafId: number | null = null;
    let autoScrollRafId: number | null = null;
    let autoScrollVelocity = 0;
    let lastClientX = 0;
    let lastClientY = 0;

    const indicator = list.querySelector<HTMLElement>('#thumbnail-drop-indicator');
    const scrollParent = list.closest<HTMLElement>('#sidebar-tab-content') || list.parentElement;

    const getVisibleCards = (): HTMLElement[] =>
      Array.from(list.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]:not(.is-drag-pinned)'));

    const selectionFor = (idx: number): number[] => {
      const effective = store.effectivePageSelection(idx);
      return effective.includes(idx) && effective.length > 0 ? effective : [idx];
    };

    const cleanupPinnedDragCard = () => {
      if (this._pinnedDragCard && this._pinnedDragIdx !== null) {
        this._pinnedDragCard.classList.remove('is-drag-pinned');
        if (!this._mountedCards.has(this._pinnedDragIdx)) {
          this._pinnedDragCard.remove();
        }
      }
      this._pinnedDragCard = null;
      this._pinnedDragIdx = null;
    };

    const stopAutoScroll = () => {
      autoScrollVelocity = 0;
      if (autoScrollRafId !== null) {
        cancelAnimationFrame(autoScrollRafId);
        autoScrollRafId = null;
      }
    };

    const hideDropIndicator = () => {
      stopAutoScroll();
      if (dragRafId !== null) {
        cancelAnimationFrame(dragRafId);
        dragRafId = null;
      }
      dropInsertIndex = null;
      list.classList.remove('is-external-file-drag');
      for (const c of list.querySelectorAll<HTMLElement>('.thumbnail-card.is-drop-target')) {
        c.classList.remove('is-drop-target');
      }
      if (indicator) {
        indicator.classList.remove('is-visible');
      }
    };

    const updateIndicatorPosition = (clientX: number, clientY: number) => {
      const cards = getVisibleCards();
      if (!indicator || cards.length === 0) return;
      const listRect = list.getBoundingClientRect();
      const isRtl = document.documentElement.dir === 'rtl';

      // Find the mounted card in the 2-column grid closest to (clientX, clientY)
      let bestCard = cards[0];
      let bestScore = Infinity;
      for (let i = 0; i < cards.length; i++) {
        const r = cards[i].getBoundingClientRect();
        const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
        const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
        const score = dy * 4 + dx;
        if (score < bestScore) {
          bestScore = score;
          bestCard = cards[i];
        }
      }

      const rect = bestCard.getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      const targetPageIdx = parseInt(bestCard.dataset.page || '0', 10);

      // Determine whether insertion is BEFORE or AFTER `targetPageIdx`
      const insertBefore = isRtl ? clientX > midX : clientX < midX;
      dropInsertIndex = insertBefore ? targetPageIdx : targetPageIdx + 1;

      for (let i = 0; i < cards.length; i++) {
        cards[i].classList.toggle('is-drop-target', cards[i] === bestCard);
      }

      // Position the vertical insertion bar on the single target card's left or right edge
      const cardTop = rect.top - listRect.top;
      const cardLeft = rect.left - listRect.left;
      const placeOnLeftEdge = isRtl ? !insertBefore : insertBefore;
      const edgeX = placeOnLeftEdge
        ? Math.max(2, cardLeft - 6)
        : Math.min(listRect.width - 6, cardLeft + rect.width + 2);

      indicator.style.height = `${Math.round(rect.height)}px`;
      indicator.style.transform = `translate3d(${Math.round(edgeX)}px, ${Math.round(cardTop)}px, 0)`;
      indicator.dataset.dropSlot = String(dropInsertIndex + 1);
      if (!indicator.classList.contains('is-visible')) {
        indicator.classList.add('is-visible');
      }
    };

    const tickAutoScroll = () => {
      if (!scrollParent || !list.isConnected || autoScrollVelocity === 0) {
        autoScrollVelocity = 0;
        autoScrollRafId = null;
        return;
      }
      scrollParent.scrollTop += autoScrollVelocity;
      updateIndicatorPosition(lastClientX, lastClientY);
      autoScrollRafId = requestAnimationFrame(tickAutoScroll);
    };

    this._stopThumbnailDrag?.();
    this._stopThumbnailDrag = () => {
      dragging = [];
      cleanupPinnedDragCard();
      hideDropIndicator();
    };

    const hasExternalFiles = (dt: DataTransfer | null): boolean => {
      if (!dt || dragging.length > 0) return false;
      const types = Array.from(dt.types || []);
      return types.includes('Files');
    };

    const selectCard = (idx: number, e: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }) => {
      if (e.shiftKey) {
        const anchor = this._pageAnchor ?? store.activePageIndex;
        const from = Math.min(anchor, idx);
        const to = Math.max(anchor, idx);
        const range: number[] = [];
        for (let i = from; i <= to; i++) range.push(i);
        store.setSelectedPageIndices(range);
        return;
      }
      if (this._selectionMode || e.ctrlKey || e.metaKey) {
        this._pageAnchor = idx;
        store.togglePageIndex(idx);
        return;
      }
      this._pageAnchor = idx;
      store.setSelectedPageIndices([idx]);
      viewportManager.scrollToPage(idx);
    };

    // Delegated click handler (works seamlessly for both static and virtualized cards + add button).
    list.addEventListener('click', (e) => {
      const targetEl = e.target as HTMLElement | null;
      if (!targetEl) return;

      if (targetEl.closest('#thumbnail-add-page-btn')) {
        void this.runPageAction(async () => {
          const ok = await pageActions.insertBlankPages(doc.pageCount, 1);
          if (ok) showToast(t('sidebar.pages.blankInserted'), 'success');
          return ok;
        });
        return;
      }

      const bookmarkBtn = targetEl.closest<HTMLButtonElement>('[data-thumb-bookmark]');
      if (bookmarkBtn) {
        e.preventDefault();
        e.stopPropagation();
        const idx = parseInt(bookmarkBtn.dataset.thumbBookmark || '0', 10);
        const lang = store.appSettings.language;
        const existing = (doc.userBookmarks || []).filter(b => b.pageIndex === idx);
        if (existing.length > 0) {
          for (const bm of existing) store.removeUserBookmark(bm.id);
          showToast(lang === 'fa' ? `نشانک صفحه ${idx + 1} حذف شد` : `Bookmark removed from Page ${idx + 1}`, 'info');
        } else {
          const title = lang === 'fa' ? `صفحه ${idx + 1}` : `Page ${idx + 1}`;
          store.addUserBookmark(idx, title);
          showToast(lang === 'fa' ? `صفحه ${idx + 1} نشانه‌گذاری شد` : `Bookmarked Page ${idx + 1}`, 'success');
        }
        return;
      }

      const moreBtn = targetEl.closest<HTMLButtonElement>('[data-thumb-more]');
      if (moreBtn) {
        e.preventDefault();
        e.stopPropagation();
        const idx = parseInt(moreBtn.dataset.thumbMore || '0', 10);
        const effective = store.effectivePageSelection();
        if (!effective.includes(idx)) {
          this._pageAnchor = idx;
          store.setSelectedPageIndices([idx]);
        } else if (store.selectedPageIndices.size === 0) {
          store.setSelectedPageIndices([idx]);
        }
        const rect = moreBtn.getBoundingClientRect();
        this.openPageMenu(rect.left + rect.width / 2, rect.bottom + 4, idx);
        return;
      }

      const card = targetEl.closest<HTMLElement>('.thumbnail-card[data-page]');
      if (!card) return;
      const idx = parseInt(card.dataset.page || '0', 10);
      selectCard(idx, e);
    });

    list.addEventListener('contextmenu', (e) => {
      const card = (e.target as HTMLElement | null)?.closest<HTMLElement>('.thumbnail-card[data-page]');
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(card.dataset.page || '0', 10);
      const effective = store.effectivePageSelection();
      if (!effective.includes(idx)) {
        this._pageAnchor = idx;
        store.setSelectedPageIndices([idx]);
      } else if (store.selectedPageIndices.size === 0) {
        store.setSelectedPageIndices([idx]);
      }
      this.openPageMenu(e.clientX, e.clientY, idx);
    });

    list.addEventListener('dragstart', (e) => {
      const card = (e.target as HTMLElement | null)?.closest<HTMLElement>('.thumbnail-card[data-page]');
      if (!card) return;
      const idx = parseInt(card.dataset.page || '0', 10);
      dragging = selectionFor(idx);
      this._pinnedDragIdx = idx;
      this._pinnedDragCard = card;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
      }
      const dragSet = new Set(dragging);
      for (const c of list.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]')) {
        if (dragSet.has(parseInt(c.dataset.page || '-1', 10))) {
          c.classList.add('is-dragging');
        }
      }
    });

    list.addEventListener('dragend', () => {
      for (const c of list.querySelectorAll<HTMLElement>('.thumbnail-card.is-dragging')) {
        c.classList.remove('is-dragging');
      }
      dragging = [];
      cleanupPinnedDragCard();
      hideDropIndicator();
    });

    list.addEventListener('dragover', (e) => {
      const isExternal = hasExternalFiles(e.dataTransfer);
      if (dragging.length === 0 && !isExternal) return;
      if (isExternal && doc.notebook) return;

      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = isExternal ? 'copy' : 'move';
      }
      list.classList.toggle('is-external-file-drag', isExternal);
      lastClientX = e.clientX;
      lastClientY = e.clientY;

      if (scrollParent) {
        const spRect = scrollParent.getBoundingClientRect();
        const edgeThreshold = 48;
        if (e.clientY < spRect.top + edgeThreshold) {
          const ratio = Math.min(1, (spRect.top + edgeThreshold - e.clientY) / edgeThreshold);
          autoScrollVelocity = -Math.ceil(ratio * 10);
        } else if (e.clientY > spRect.bottom - edgeThreshold) {
          const ratio = Math.min(1, (e.clientY - (spRect.bottom - edgeThreshold)) / edgeThreshold);
          autoScrollVelocity = Math.ceil(ratio * 10);
        } else {
          autoScrollVelocity = 0;
        }
        if (autoScrollVelocity !== 0 && autoScrollRafId === null) {
          autoScrollRafId = requestAnimationFrame(tickAutoScroll);
        }
      }

      if (dragRafId === null) {
        dragRafId = requestAnimationFrame(() => {
          dragRafId = null;
          updateIndicatorPosition(lastClientX, lastClientY);
        });
      }
    });

    list.addEventListener('dragleave', (e) => {
      const related = e.relatedTarget as Node | null;
      if (!related || !list.contains(related)) {
        hideDropIndicator();
      }
    });

    list.addEventListener('drop', (e) => {
      const isExternal = hasExternalFiles(e.dataTransfer);
      if (dragging.length === 0 && !isExternal) return;

      e.preventDefault();
      e.stopPropagation();

      updateIndicatorPosition(e.clientX, e.clientY);
      const targetIndex = dropInsertIndex ?? doc.pageCount;
      const moving = dragging;
      dragging = [];
      for (const c of list.querySelectorAll<HTMLElement>('.thumbnail-card.is-dragging')) {
        c.classList.remove('is-dragging');
      }
      cleanupPinnedDragCard();
      hideDropIndicator();

      if (isExternal && e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        const pdfFiles = Array.from(e.dataTransfer.files).filter(
          f => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
        );
        if (pdfFiles.length > 0) {
          void this.mergeDroppedOrPickedFiles(pdfFiles, targetIndex);
        }
        return;
      }

      if (moving.length === 0) return;
      if (moving.length === 1 && (targetIndex === moving[0] || targetIndex === moving[0] + 1)) {
        return;
      }
      void this.runPageAction(() => pageActions.movePages(moving, targetIndex));
    });

    list.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target && target.tagName === 'INPUT') return;
      if (target && target.classList.contains('thumbnail-card') && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        e.stopPropagation();
        const idx = parseInt(target.dataset.page || '0', 10);
        selectCard(idx, e);
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const current = store.effectivePageSelection();

      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      if (mod && e.key.toLowerCase() === 'a') {
        handled();
        const all: number[] = [];
        for (let i = 0; i < doc.pageCount; i++) all.push(i);
        store.setSelectedPageIndices(all);
        return;
      }
      if (mod && e.key.toLowerCase() === 'c') {
        handled();
        void this.runPageAction(async () => {
          const ok = await pageActions.copyPages(current);
          if (ok) showToast(t('sidebar.pages.copied', { count: current.length }), 'success');
          return ok;
        });
        return;
      }
      if (mod && e.key.toLowerCase() === 'x') {
        handled();
        void this.runPageAction(async () => {
          const ok = await pageActions.cutPages(current);
          if (ok) showToast(t('sidebar.pages.cutDone'), 'success');
          return ok;
        });
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        handled();
        const clip = store.pageClipboard;
        if (!clip) return;
        const at = current[current.length - 1];
        void this.runPageAction(async () => {
          const ok = await pageActions.pastePages(at, 'after');
          if (ok) showToast(t('sidebar.pages.pasted', { count: clip.pageCount }), 'success');
          return ok;
        });
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        handled();
        if (current.length === 0 || current.length >= doc.pageCount) return;
        void this.runPageAction(async () => {
          const ok = await pageActions.deletePages(current);
          if (ok) {
            showToast(current.length > 1
              ? t('sidebar.pages.deletedMany', { count: current.length })
              : t('sidebar.pages.deleted'), 'success');
          }
          return ok;
        });
      }
    });
  }

  private async runPageAction(run: () => Promise<boolean>): Promise<void> {
    const doc = store.activeDocument;
    if (!doc) return;
    if (pageActions.isBusy) return;
    let ok = false;
    try {
      ok = await run();
    } catch (err) {
      console.error('Page action failed:', err);
    }
    if (!ok) showToast(t('sidebar.pages.failed'), 'error');
  }

  private openPageMenu(x: number, y: number, pageIndex: number): void {
    const doc = store.activeDocument;
    if (!doc) return;
    const selection = store.effectivePageSelection(pageIndex);
    const many = selection.length > 1;
    const clip = store.pageClipboard;
    const notebook = !!doc.notebook;

    const entries: MenuEntry[] = [
      { kind: 'action', id: 'page-copy', label: t('sidebar.pages.copy'), icon: 'copy', shortcut: 'Ctrl+C',
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.copyPages(selection);
          if (ok) showToast(t('sidebar.pages.copied', { count: selection.length }), 'success');
          return ok;
        }); } },
      { kind: 'action', id: 'page-cut', label: t('sidebar.pages.cut'), icon: 'cut', shortcut: 'Ctrl+X',
        disabled: notebook,
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.cutPages(selection);
          if (ok) showToast(t('sidebar.pages.cutDone'), 'success');
          return ok;
        }); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-paste-before', label: t('sidebar.pages.pasteBefore'), icon: 'clipboard',
        disabled: !pageActions.canPaste('before', selection[0]),
        run: () => { void this.runPageAction(async () => {
          const at = selection[0];
          const ok = await pageActions.pastePages(at, 'before');
          if (ok) showToast(t('sidebar.pages.pasted', { count: clip?.pageCount ?? 0 }), 'success');
          return ok;
        }); } },
      { kind: 'action', id: 'page-paste-after', label: t('sidebar.pages.pasteAfter'), icon: 'clipboard',
        disabled: !pageActions.canPaste('after', selection[selection.length - 1]),
        run: () => { void this.runPageAction(async () => {
          const at = selection[selection.length - 1];
          const ok = await pageActions.pastePages(at, 'after');
          if (ok) showToast(t('sidebar.pages.pasted', { count: clip?.pageCount ?? 0 }), 'success');
          return ok;
        }); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-merge-before', label: t('sidebar.pages.mergeBefore'), icon: 'merge',
        disabled: notebook,
        run: () => { this.promptMergeExternalPdf(selection[0]); } },
      { kind: 'action', id: 'page-merge-after', label: t('sidebar.pages.mergeAfter'), icon: 'merge',
        disabled: notebook,
        run: () => { this.promptMergeExternalPdf(selection[selection.length - 1] + 1); } },
      { kind: 'action', id: 'page-extract', label: many
          ? t('sidebar.pages.extractMany', { count: selection.length })
          : t('sidebar.pages.extract'),
        icon: 'extract',
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.extractPagesToFile(selection);
          if (ok) showToast(t('sidebar.pages.extracted', { count: selection.length }), 'success');
          return ok;
        }); } },
      { kind: 'action', id: 'page-crop', label: t('sidebar.pages.crop'), icon: 'crop',
        disabled: notebook,
        run: () => { void cropDialog.open(selection[0]); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-duplicate', label: t('sidebar.pages.duplicate'), icon: 'plus',
        run: () => { void this.runPageAction(() => pageActions.duplicatePages(selection)); } },
      { kind: 'action', id: 'page-blank-before', label: t('sidebar.pages.insertBlankBefore'), icon: 'pagePlus',
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.insertBlankPages(selection[0], 1);
          if (ok) showToast(t('sidebar.pages.blankInserted'), 'success');
          return ok;
        }); } },
      { kind: 'action', id: 'page-blank-after', label: t('sidebar.pages.insertBlankAfter'), icon: 'pagePlus',
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.insertBlankPages(selection[selection.length - 1] + 1, 1);
          if (ok) showToast(t('sidebar.pages.blankInserted'), 'success');
          return ok;
        }); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-up', label: t('sidebar.pages.moveUp'), icon: 'arrowUp',
        disabled: notebook || selection[0] === 0,
        run: () => { void this.runPageAction(() => pageActions.movePages(selection, selection[0] - 1)); } },
      { kind: 'action', id: 'page-down', label: t('sidebar.pages.moveDown'), icon: 'arrowDown',
        disabled: notebook || selection[selection.length - 1] >= doc.pageCount - 1,
        run: () => { void this.runPageAction(() => pageActions.movePages(selection, selection[selection.length - 1] + 2)); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-rotate-cw', label: t('sidebar.pages.rotateCw'), icon: 'rotate',
        run: () => { void this.runPageAction(() => pageActions.rotatePages(selection, 90)); } },
      { kind: 'action', id: 'page-rotate-ccw', label: t('sidebar.pages.rotateCcw'), icon: 'rotate',
        run: () => { void this.runPageAction(() => pageActions.rotatePages(selection, -90)); } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-select-all', label: t('sidebar.pages.selectAll'), icon: 'select', shortcut: 'Ctrl+A',
        disabled: doc.pageCount === 0,
        run: () => {
          const all: number[] = [];
          for (let i = 0; i < doc.pageCount; i++) all.push(i);
          store.setSelectedPageIndices(all);
        } },
      { kind: 'separator' },
      { kind: 'action', id: 'page-delete', label: many
          ? t('sidebar.pages.deleteMany', { count: selection.length })
          : t('sidebar.pages.delete'),
        icon: 'trash', danger: true, shortcut: 'Del',
        disabled: selection.length === 0 || selection.length >= doc.pageCount,
        run: () => { void this.runPageAction(async () => {
          const ok = await pageActions.deletePages(selection);
          if (ok) {
            showToast(many
              ? t('sidebar.pages.deletedMany', { count: selection.length })
              : t('sidebar.pages.deleted'), 'success');
          }
          return ok;
        }); } }
    ];

    openContextMenu(x, y, entries);
  }

  private fillThumbnails(el: HTMLElement, docId: string, revision: number): void {
    this._stopThumbnails?.();
    const doc = store.activeDocument;
    const list = el.querySelector<HTMLElement>('#thumbnail-list');
    const virtual = this._isVirtualized && doc && doc.id === docId && list
      ? {
          list,
          totalPages: doc.pageCount,
          syncRange: (startRow: number, endRow: number, stride: number, rowGap: number) =>
            this.syncVirtualThumbnailRange(list, doc, startRow, endRow, stride, rowGap),
          onMetrics: (origin: number, stride: number, rowGap: number) => {
            this._virtualOrigin = origin;
            this._virtualStride = stride;
            this._virtualRowGap = rowGap;
          },
        }
      : undefined;

    this._stopThumbnails = watchSidebarThumbnails(
      el, pdfEngine.isCurrentDocHeavy, () => pdfEngine.interactionActive || pdfEngine.isDisplayRenderBusy,
      async (card, signal, rendered) => {
        const idx = Number(card.dataset.page);
        const frame = card.querySelector<HTMLElement>('[data-thumb-frame]');
        const active = () => !signal.aborted && card.isConnected && store.sidebarOpen &&
          store.activeDocument?.id === docId && this._structureRevision === revision;
        if (!frame || !active()) return false;
        const key = `${docId}:${revision}:${idx}`;
        let src = this.getThumbnailCacheEntry(key);
        if (!src) {
          const canvas = pdfEngine.thumbnailFromCache(idx) ??
            await pdfEngine.renderThumbnail(idx, undefined, undefined, signal);
          rendered();
          if (!canvas) return false;
          try {
            if (!active()) return false;
            src = await encodeThumbnail(canvas, 0.80);
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
          if (!src || !active()) return false;
          this.setThumbnailCacheEntry(key, src);
          this.setPrevThumbnailEntry(`${docId}:${idx}`, src);
        }

        // Keep a stale preview in place until its replacement is decoded.
        const img = new Image();
        img.decoding = 'async';
        img.draggable = false;
        img.alt = `Page ${idx + 1} preview`;
        img.src = src;
        const previous = frame.querySelector('img');
        if (typeof img.decode === 'function') {
          await img.decode().catch(() => {});
        }
        if (!active()) return false;
        const rot = ((store.pageRotations[idx] || 0) % 360 + 360) % 360;
        if (rot) img.style.transform = `rotate(${rot}deg)`;
        if (previous) previous.replaceWith(img);
        else {
          // Avoid starting a separate opacity animation for every passing row.
          if (!el.classList.contains('is-scrolling')) img.className = 'thumb-img-enter';
          frame.prepend(img);
        }
        frame.classList.remove('is-loading');
        return true;
      },
      virtual
    );
  }

  private async executeConcurrentSearch(
    doc: DocumentSession,
    rawQuery: string,
    autoJumpFirst: boolean
  ): Promise<void> {
    const query = rawQuery.trim();
    const token = ++this._searchToken;
    const statusBar = this._container.querySelector<HTMLElement>('#search-status-bar');

    if (!query) {
      store.clearSearchResults();
      this.renderSearchResultsList();
      window.app?.repaintAllRenderedAnnotations();
      return;
    }

    if (statusBar) statusBar.textContent = '…';

    const allMatches: PdfSearchMatch[] = [];
    const totalPages = doc.pages.length;
    const batchSize = 8;
    let jumpedToFirst = false;

    for (let batchStart = 0; batchStart < totalPages; batchStart += batchSize) {
      if (token !== this._searchToken || store.activeDocument?.id !== doc.id) return;
      const batchEnd = Math.min(totalPages, batchStart + batchSize);
      const batchPromises: Promise<PdfSearchMatch[]>[] = [];

      for (let pageIdx = batchStart; pageIdx < batchEnd; pageIdx++) {
        batchPromises.push(
          pdfEngine.getPageTextLayout(pageIdx).then((layout) => {
            if (!layout) return [];
            return findMatchesInPageLayout(layout, query);
          })
        );
      }

      const batchResults = await Promise.all(batchPromises);
      if (token !== this._searchToken || store.activeDocument?.id !== doc.id) return;

      let addedInBatch = false;
      for (const pageMatches of batchResults) {
        if (pageMatches.length > 0) {
          allMatches.push(...pageMatches);
          addedInBatch = true;
        }
      }

      if (addedInBatch) {
        const activeIdx = allMatches.length > 0 ? Math.max(0, store.activeSearchMatchIndex) : -1;
        store.setSearchResults(query, [...allMatches], activeIdx);
        this.renderSearchResultsList();
        window.app?.repaintAllRenderedAnnotations();

        if (autoJumpFirst && !jumpedToFirst && allMatches.length > 0) {
          jumpedToFirst = true;
          this.jumpToSearchMatch(0);
        }
      }
    }

    if (token !== this._searchToken || store.activeDocument?.id !== doc.id) return;

    if (allMatches.length === 0) {
      store.setSearchResults(query, [], -1);
      this.renderSearchResultsList();
      window.app?.repaintAllRenderedAnnotations();
    } else {
      this.renderSearchResultsList();
    }
  }

  private jumpToSearchMatch(matchIndex: number): void {
    const matches = store.searchMatches;
    if (matchIndex < 0 || matchIndex >= matches.length) return;
    const match = matches[matchIndex];
    store.setActiveSearchMatchIndex(matchIndex);

    viewportManager.scrollToPage(match.pageIndex);
    const scroller = document.getElementById('document-scroll-container');
    const layout = viewportManager.getLayout(match.pageIndex);
    if (scroller && layout) {
      const zoom = store.zoom;
      const targetCenterY = layout.top + (match.bounds.y + match.bounds.height / 2) * zoom;
      const desiredTop = Math.max(0, targetCenterY - scroller.clientHeight * 0.42);
      scroller.scrollTop = desiredTop;
    }

    this.syncActiveSearchCard();
    window.app?.repaintAllRenderedAnnotations();
  }

  private syncActiveSearchCard(): void {
    const activeIdx = store.activeSearchMatchIndex;
    const matches = store.searchMatches;
    const statusBar = this._container.querySelector<HTMLElement>('#search-status-bar');
    if (statusBar) {
      if (!store.searchQuery) {
        statusBar.textContent = '';
        statusBar.classList.remove('has-matches', 'no-matches');
      } else if (matches.length === 0) {
        statusBar.textContent = '0/0';
        statusBar.classList.add('no-matches');
        statusBar.classList.remove('has-matches');
      } else {
        statusBar.textContent = `${activeIdx + 1}/${matches.length}`;
        statusBar.classList.add('has-matches');
        statusBar.classList.remove('no-matches');
      }
    }

    const cards = this._container.querySelectorAll<HTMLElement>('.search-result-card[data-match-index]');
    cards.forEach((card) => {
      const idx = parseInt(card.dataset.matchIndex || '-1', 10);
      const isCurrent = idx === activeIdx;
      card.classList.toggle('is-current', isCurrent);
      if (isCurrent) {
        card.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  private renderSearchResultsList(): void {
    const resultsList = this._container.querySelector<HTMLElement>('#search-results-list');
    const statusBar = this._container.querySelector<HTMLElement>('#search-status-bar');
    const lang = store.appSettings.language;
    if (!resultsList) return;

    const query = store.searchQuery;
    const matches = store.searchMatches;
    const activeIdx = store.activeSearchMatchIndex;

    if (!query) {
      if (statusBar) {
        statusBar.textContent = '';
        statusBar.classList.remove('has-matches', 'no-matches');
      }
      resultsList.innerHTML = `
        <div class="sidebar-empty-state">
          <div class="sidebar-empty-icon">${getIconSvg('search', 22)}</div>
          <div class="sidebar-empty-title">${lang === 'fa' ? 'جستجو در تمام صفحات' : 'Search across all pages'}</div>
          <div class="sidebar-empty-sub">${lang === 'fa' ? 'عبارت مورد نظر را در کادر بالا بنویسید تا تمام نتایج هایلایت شوند.' : 'Type a word or phrase above to highlight and jump to matches.'}</div>
        </div>
      `;
      return;
    }

    if (matches.length === 0) {
      if (statusBar) {
        statusBar.textContent = '0/0';
        statusBar.classList.add('no-matches');
        statusBar.classList.remove('has-matches');
      }
      resultsList.innerHTML = `
        <div class="sidebar-empty-state">
          <div class="sidebar-empty-icon">${getIconSvg('search', 22)}</div>
          <div class="sidebar-empty-title">${lang === 'fa' ? 'نتیجه‌ای یافت نشد' : 'No matches found'}</div>
          <div class="sidebar-empty-sub">${lang === 'fa' ? 'عبارت دیگری را امتحان کنید.' : 'Try searching for a different keyword.'}</div>
        </div>
      `;
      return;
    }

    if (statusBar) {
      statusBar.textContent = `${activeIdx + 1}/${matches.length}`;
      statusBar.classList.add('has-matches');
      statusBar.classList.remove('no-matches');
    }

    resultsList.innerHTML = matches.map((m, idx) => `
      <button type="button" class="list-card is-interactive search-result-card ${idx === activeIdx ? 'is-current' : ''}"
           data-match-index="${idx}" data-page="${m.pageIndex}">
        <span class="search-result-header">
          <span class="search-result-page">${lang === 'fa' ? `صفحه ${m.pageIndex + 1}` : `Page ${m.pageIndex + 1}`}</span>
          <span class="search-result-index">#${idx + 1}</span>
        </span>
        <span class="search-result-snippet" dir="auto">
          ${escapeHtml(m.snippetPre)}<mark class="search-result-mark">${escapeHtml(m.snippetMatch)}</mark>${escapeHtml(m.snippetPost)}
        </span>
      </button>
    `).join('');

    resultsList.querySelectorAll<HTMLElement>('.search-result-card').forEach((card) => {
      card.addEventListener('click', () => {
        const idx = parseInt(card.dataset.matchIndex || '0', 10);
        this.jumpToSearchMatch(idx);
      });
    });
  }
}
