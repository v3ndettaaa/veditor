/**
 * Floating View & Zoom Controls Component
 * Page navigation with interactive page-jump input field,
 * zoom presets, multi-angle rotation, and OLED dark document inversion.
 */

import { store } from '../../core/store';
import { viewportManager } from '../../core/viewport';
import { pageActions } from '../../core/page-actions';
import { getIconSvg } from '../../utils/icons';
import { t, tr } from '../i18n';

export class ViewControlsComponent {
  private _container: HTMLElement;
  private _invertDocument: boolean = false;
  private _isInitialized: boolean = false;
  /** Collapsed state the current DOM was built for. */
  private _collapsedRendered: boolean = false;
  /** Document the bound listeners / clamped totals belong to. */
  private _boundDocId: string | null = null;
  /** Language the current DOM was built for. */
  private _lastLang: 'en' | 'fa' = store.appSettings.language;
  /** Set while Enter commits, so the ensuing blur doesn't commit twice. */
  private _enterCommitted: boolean = false;
  /** True while collapse tuck-in animation is running before swapping to pill DOM. */
  private _isCollapsing: boolean = false;
  private _collapseTimer: number | null = null;
  private _animTimer: number | null = null;
  private _pendingExpandAnim: boolean = false;
  private _pendingPillSettleAnim: boolean = false;

  constructor(container: HTMLElement) {
    this._container = container;
    store.subscribe(() => this.render());
    // Collapse on outside tap (toolbar pinned-card pattern): pointerdown so
    // input blur-commits still run first.
    document.addEventListener('pointerdown', (e) => {
      if (store.viewControlsCollapsed || !store.activeDocument || this._isCollapsing) return;
      if (!this._container.contains(e.target as Node)) {
        this.triggerCollapse();
      }
    });
    this.render();
  }

  private clearAnimTimers(): void {
    if (this._collapseTimer !== null) {
      window.clearTimeout(this._collapseTimer);
      this._collapseTimer = null;
    }
    if (this._animTimer !== null) {
      window.clearTimeout(this._animTimer);
      this._animTimer = null;
    }
  }

  private triggerCollapse(): void {
    if (store.viewControlsCollapsed || this._isCollapsing) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      this._pendingPillSettleAnim = false;
      store.setViewControlsCollapsed(true);
      return;
    }
    this._isCollapsing = true;
    this._container.classList.remove('is-expanding', 'is-pill-settling');
    this._container.classList.add('is-collapsing');
    this.clearAnimTimers();
    this._collapseTimer = window.setTimeout(() => {
      this._collapseTimer = null;
      this._isCollapsing = false;
      this._container.classList.remove('is-collapsing');
      this._pendingPillSettleAnim = true;
      store.setViewControlsCollapsed(true);
    }, 150);
  }

  public render(): void {
    const doc = store.activeDocument;
    if (!doc) {
      this.clearAnimTimers();
      this._isCollapsing = false;
      this._pendingExpandAnim = false;
      this._pendingPillSettleAnim = false;
      this._container.style.display = 'none';
      this._container.classList.remove('is-collapsed', 'is-expanding', 'is-collapsing', 'is-pill-settling');
      this._isInitialized = false;
      this._collapsedRendered = false;
      this._boundDocId = null;
      return;
    }

    // A new / switched document or language change invalidates cached DOM/tooltips
    if ((this._boundDocId !== null && this._boundDocId !== doc.id) || this._lastLang !== store.appSettings.language) {
      this.clearAnimTimers();
      this._isCollapsing = false;
      this._container.classList.remove('is-expanding', 'is-collapsing', 'is-pill-settling');
      this._isInitialized = false;
      this._lastLang = store.appSettings.language;
    }

    this._invertDocument = typeof store.appSettings.invertDocumentOled === 'boolean'
      ? store.appSettings.invertDocumentOled
      : document.body.classList.contains('invert-pdf-document');
    document.body.classList.toggle('invert-pdf-document', this._invertDocument);

    this._container.style.display = 'flex';
    const zoomPct = Math.round(store.zoom * 100);
    const currentPage = store.activePageIndex + 1;
    const totalPages = doc.pageCount;
    const currentRot = store.pageRotations[store.activePageIndex] || 0;

    // Collapsed: ultra-clean pill showing only the live zoom percentage; tap to expand.
    if (store.viewControlsCollapsed) {
      this._container.classList.add('is-collapsed');
      if (this._collapsedRendered && this._isInitialized) {
        const label = this._container.querySelector<HTMLElement>('#view-expand-label');
        if (label) label.textContent = `${zoomPct}%`;
        return;
      }
      this._container.innerHTML = `
        <button id="view-expand-btn" class="view-btn view-expand-pill-btn" aria-expanded="false" title="${tr('Expand view controls', 'باز کردن کنترل‌های نمایش')}">
          <span id="view-expand-label" class="view-expand-label tabular-nums">${zoomPct}%</span>
        </button>
      `;
      if (this._pendingPillSettleAnim) {
        this._pendingPillSettleAnim = false;
        this._container.classList.add('is-pill-settling');
        this.clearAnimTimers();
        this._animTimer = window.setTimeout(() => {
          this._animTimer = null;
          this._container.classList.remove('is-pill-settling');
        }, 230);
      }
      this._container.querySelector('#view-expand-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.clearAnimTimers();
        this._isCollapsing = false;
        this._pendingExpandAnim = true;
        this._container.classList.remove('is-collapsing', 'is-pill-settling');
        store.setViewControlsCollapsed(false);
      });
      this._isInitialized = true;
      this._collapsedRendered = true;
      this._boundDocId = doc.id;
      return;
    }
    this._container.classList.remove('is-collapsed', 'is-pill-settling');

    // If already initialized in DOM, update selectively to avoid interrupting active user typing
    if (this._isInitialized && this._collapsedRendered === false &&
        this._container.querySelector('#view-page-input')) {
      this.updateState(currentPage, totalPages, zoomPct, currentRot);
      return;
    }
    this._collapsedRendered = false;

    const pageInputWidth = Math.min(36, Math.max(18, String(currentPage).length * 7.5 + 4));
    const pagePct = totalPages > 1 ? Math.round(((currentPage - 1) / (totalPages - 1)) * 100) : 100;
    const clampedSliderZoom = Math.max(25, Math.min(400, zoomPct));
    const zoomSliderPct = Math.round(((clampedSliderZoom - 25) / (400 - 25)) * 100);

    this._container.innerHTML = `
      <div class="vc-top-bar">
        <span class="vc-top-spacer" aria-hidden="true"></span>

        <div class="vc-page-cluster" dir="ltr">
          <button id="view-prev-page" class="view-btn vc-icon-btn" ${currentPage <= 1 ? 'disabled' : ''} title="${tr('Previous Page', 'صفحه قبل')}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          </button>

          <div class="view-page-jump-box" dir="ltr">
            <input
              id="view-page-input"
              class="view-page-input tabular-nums"
              type="text"
              inputmode="numeric"
              pattern="[0-9]*"
              value="${currentPage}"
              title="${tr(`Type page number and press Enter to jump (1-${totalPages})`, `شماره صفحه را وارد کرده و کلید Enter را بزنید (۱ تا ${totalPages})`)}"
              aria-label="${tr('Current page number', 'شماره صفحه فعلی')}"
              style="width: ${pageInputWidth}px;"
            />
            <span class="view-page-slash" aria-hidden="true">/</span>
            <span id="view-total-pages" class="view-total-pages tabular-nums">${totalPages}</span>
          </div>

          <button id="view-next-page" class="view-btn vc-icon-btn" ${currentPage >= totalPages ? 'disabled' : ''} title="${tr('Next Page', 'صفحه بعد')}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>

        <button id="view-collapse-btn" class="view-btn view-collapse-btn vc-min-btn" title="${tr('Minimize', 'کوچک کردن')}" aria-label="${tr('Minimize view controls', 'کوچک کردن کنترل‌های نمایش')}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
      </div>

      <div class="vc-progress-track" aria-hidden="true">
        <span id="view-progress-fill" class="vc-progress-fill" style="width: ${pagePct}%;"></span>
      </div>

      <div class="vc-zoom-block">
        <div class="vc-zoom-head">
          <span class="vc-section-label">${tr('Zoom', 'بزرگ‌نمایی')}</span>
          <input
            id="view-zoom-input"
            class="view-zoom-text view-zoom-input tabular-nums"
            type="text"
            inputmode="decimal"
            value="${zoomPct}%"
            title="${tr('Type zoom % (20-800) and press Enter', 'درصد بزرگ‌نمایی (۲۰ تا ۸۰۰) را وارد کرده و Enter بزنید')}"
            aria-label="${tr('Zoom percent', 'درصد بزرگ‌نمایی')}"
          />
        </div>

        <div class="vc-zoom-slider-row" dir="ltr">
          <button id="view-zoom-out" class="view-btn vc-step-btn" title="${tr('Zoom Out (Ctrl -)', 'کوچک‌نمایی (Ctrl -)')}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>

          <input
            id="view-zoom-slider"
            class="vc-zoom-slider"
            type="range"
            min="25"
            max="400"
            step="5"
            value="${clampedSliderZoom}"
            style="--slider-pct: ${zoomSliderPct}%;"
            aria-label="${tr('Zoom level', 'میزان بزرگ‌نمایی')}"
          />

          <button id="view-zoom-in" class="view-btn vc-step-btn" title="${tr('Zoom In (Ctrl +)', 'بزرگ‌نمایی (Ctrl +)')}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
        </div>

        <div class="vc-fit-row">
          <button id="view-fit-width" class="view-btn vc-pill-btn" title="${t('view.fitWidth')} (0)">
            ${getIconSvg('fitWidth', 13)}
            <span>${tr('Fit Width', 'عرض صفحه')}</span>
          </button>

          <button id="view-fit-page" class="view-btn vc-pill-btn" title="${t('view.fitPage')}">
            ${getIconSvg('fitPage', 13)}
            <span>${tr('Fit Page', 'کل صفحه')}</span>
          </button>
        </div>
      </div>

      <div class="vc-bottom-row">
        <div class="vc-rot-pair" dir="ltr">
          <button id="view-rotate-ccw" class="view-btn vc-tool-btn" title="${tr('Rotate 90° Counter-Clockwise', 'چرخش ۹۰ درجه پادساعت‌گرد')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
          </button>

          <button id="view-rotate-cw" class="view-btn vc-tool-btn" title="${tr('Rotate 90° Clockwise (Shift+Click to rotate all)', 'چرخش ۹۰ درجه ساعت‌گرد (Shift+کلیک برای چرخش همه صفحات)')}">
            ${getIconSvg('rotate', 14)}
            <span id="view-rotate-badge" class="view-rotate-badge" style="${currentRot === 0 ? 'display:none;' : ''}">${currentRot}°</span>
          </button>
        </div>

        <button id="view-invert-doc" class="view-btn view-invert-btn vc-dark-btn ${this._invertDocument ? 'active' : ''}" title="${tr('Toggle Dark OLED Document Reading Mode', 'حالت مطالعه تاریک OLED برای صفحات سند')}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>
          <span>${tr('Dark Page', 'صفحه تاریک')}</span>
        </button>
      </div>
    `;

    this.bindEvents();
    this._isInitialized = true;
    this._boundDocId = doc.id;

    if (this._pendingExpandAnim) {
      this._pendingExpandAnim = false;
      this._container.classList.remove('is-expanding');
      void this._container.offsetWidth;
      this._container.classList.add('is-expanding');
      this.clearAnimTimers();
      this._animTimer = window.setTimeout(() => {
        this._animTimer = null;
        this._container.classList.remove('is-expanding');
      }, 340);
    }
  }

  private updateState(currentPage: number, totalPages: number, zoomPct: number, currentRot: number): void {
    const pageInput = this._container.querySelector<HTMLInputElement>('#view-page-input');
    const totalPagesSpan = this._container.querySelector<HTMLElement>('#view-total-pages');
    const prevBtn = this._container.querySelector<HTMLButtonElement>('#view-prev-page');
    const nextBtn = this._container.querySelector<HTMLButtonElement>('#view-next-page');
    const rotBadge = this._container.querySelector<HTMLElement>('#view-rotate-badge');
    const invertBtn = this._container.querySelector<HTMLElement>('#view-invert-doc');

    // Only update input value if user is not actively typing/focused in it
    if (pageInput && document.activeElement !== pageInput) {
      pageInput.value = String(currentPage);
      const pageInputWidth = Math.min(36, Math.max(18, String(currentPage).length * 7.5 + 4));
      pageInput.style.width = `${pageInputWidth}px`;
    }

    if (totalPagesSpan) {
      totalPagesSpan.textContent = String(totalPages);
    }

    const progressFill = this._container.querySelector<HTMLElement>('#view-progress-fill');
    if (progressFill) {
      const pagePct = totalPages > 1 ? Math.round(((currentPage - 1) / (totalPages - 1)) * 100) : 100;
      progressFill.style.width = `${pagePct}%`;
    }

    if (prevBtn) {
      prevBtn.disabled = currentPage <= 1;
    }

    if (nextBtn) {
      nextBtn.disabled = currentPage >= totalPages;
    }

    const zoomInput = this._container.querySelector<HTMLInputElement>('#view-zoom-input');
    if (zoomInput && document.activeElement !== zoomInput) {
      zoomInput.value = `${zoomPct}%`;
    }

    const zoomSlider = this._container.querySelector<HTMLInputElement>('#view-zoom-slider');
    if (zoomSlider) {
      const clamped = Math.max(25, Math.min(400, zoomPct));
      zoomSlider.value = String(clamped);
      const sliderPct = Math.round(((clamped - 25) / (400 - 25)) * 100);
      zoomSlider.style.setProperty('--slider-pct', `${sliderPct}%`);
    }

    if (rotBadge) {
      rotBadge.textContent = `${currentRot}°`;
      rotBadge.style.display = currentRot === 0 ? 'none' : 'block';
    }

    if (invertBtn) {
      invertBtn.classList.toggle('active', this._invertDocument);
    }
  }

  private bindEvents(): void {
    const pageInput = this._container.querySelector<HTMLInputElement>('#view-page-input');
    // Page totals come from the LIVE document, never a bind-time closure
    // (stale totals after tab switches clamped jumps to the wrong page).
    const liveTotalPages = () => store.activeDocument?.pageCount ?? 1;

    const commitPageJump = () => {
      if (!pageInput) return;
      const total = liveTotalPages();
      const raw = pageInput.value.trim();
      const num = parseInt(raw, 10);
      if (!isNaN(num)) {
        const clamped = Math.max(1, Math.min(total, num));
        pageInput.value = String(clamped);
        // navigateWithJumpHistory records the pre-jump position so the user can
        // return to their previous page with one click on the Back pill.
        viewportManager.navigateWithJumpHistory(clamped - 1);
      } else {
        pageInput.value = String(store.activePageIndex + 1);
      }
    };

    if (pageInput) {
      pageInput.addEventListener('focus', () => {
        pageInput.select();
        pageInput.style.borderColor = 'var(--accent)';
        pageInput.style.boxShadow = '0 0 0 2px var(--accent-subtle)';
      });

      pageInput.addEventListener('blur', () => {
        pageInput.style.borderColor = 'var(--border-medium)';
        pageInput.style.boxShadow = 'none';
        // Enter already committed; skip so the jump isn't issued twice.
        if (this._enterCommitted) {
          this._enterCommitted = false;
          return;
        }
        // Clicking away with an unchanged value is not a jump.
        if (pageInput.value.trim() !== String(store.activePageIndex + 1)) {
          commitPageJump();
        }
      });

      pageInput.addEventListener('keydown', (e: KeyboardEvent) => {
        // Prevent triggering document tool shortcuts (p, e, v, 0, etc.)
        e.stopPropagation();

        if (e.key === 'Enter') {
          e.preventDefault();
          this._enterCommitted = true;
          commitPageJump();
          pageInput.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this._enterCommitted = true;
          pageInput.value = String(store.activePageIndex + 1);
          pageInput.blur();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (store.activePageIndex > 0) {
            viewportManager.scrollToPage(store.activePageIndex - 1);
          }
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (store.activePageIndex < liveTotalPages() - 1) {
            viewportManager.scrollToPage(store.activePageIndex + 1);
          }
        }
      });
    }

    const zoomInput = this._container.querySelector<HTMLInputElement>('#view-zoom-input');
    const commitZoom = () => {
      if (!zoomInput) return;
      const num = parseFloat(zoomInput.value.replace('%', '').trim());
      if (!isNaN(num)) {
        const clamped = Math.max(20, Math.min(800, num));
        // Single commit: setZoom's notify path does the one layout + render.
        store.setZoom(clamped / 100);
      }
      zoomInput.value = `${Math.round(store.zoom * 100)}%`;
    };

    if (zoomInput) {
      zoomInput.addEventListener('focus', () => {
        zoomInput.select();
        zoomInput.style.borderColor = 'var(--accent)';
      });
      zoomInput.addEventListener('blur', () => {
        zoomInput.style.borderColor = 'transparent';
        if (zoomInput.value.trim() !== `${Math.round(store.zoom * 100)}%`) {
          commitZoom();
        }
      });
      zoomInput.addEventListener('keydown', (e: KeyboardEvent) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commitZoom();
          zoomInput.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          zoomInput.value = `${Math.round(store.zoom * 100)}%`;
          zoomInput.blur();
        }
      });
    }

    this._container.querySelector('#view-prev-page')?.addEventListener('click', () => {
      if (store.activePageIndex > 0) {
        viewportManager.scrollToPage(store.activePageIndex - 1);
      }
    });

    this._container.querySelector('#view-next-page')?.addEventListener('click', () => {
      const total = store.activeDocument?.pageCount ?? 1;
      if (store.activePageIndex < total - 1) {
        viewportManager.scrollToPage(store.activePageIndex + 1);
      }
    });

    const zoomSlider = this._container.querySelector<HTMLInputElement>('#view-zoom-slider');
    if (zoomSlider) {
      zoomSlider.addEventListener('input', () => {
        const val = Math.max(25, Math.min(400, parseFloat(zoomSlider.value) || 100));
        const sliderPct = Math.round(((val - 25) / (400 - 25)) * 100);
        zoomSlider.style.setProperty('--slider-pct', `${sliderPct}%`);
        if (zoomInput && document.activeElement !== zoomInput) {
          zoomInput.value = `${Math.round(val)}%`;
        }
        store.setZoom(val / 100);
      });
    }

    this._container.querySelector('#view-zoom-in')?.addEventListener('click', () => {
      // Anchored to the viewport center so the visible content doesn't drift.
      viewportManager.zoomByFactor(1.15);
    });

    this._container.querySelector('#view-zoom-out')?.addEventListener('click', () => {
      viewportManager.zoomByFactor(1 / 1.15);
    });

    this._container.querySelector('#view-fit-width')?.addEventListener('click', () => {
      viewportManager.fitToWidth();
    });

    this._container.querySelector('#view-fit-page')?.addEventListener('click', () => {
      viewportManager.fitToPage();
    });

    this._container.querySelector('#view-rotate-cw')?.addEventListener('click', (e) => {
      const doc = store.activeDocument;
      if (!doc) return;
      const indices = (e as MouseEvent).shiftKey
        ? Array.from({ length: doc.pageCount }, (_, i) => i)
        : [store.activePageIndex];
      void pageActions.rotatePages(indices, 90).then(() => store.notify());
    });

    this._container.querySelector('#view-rotate-ccw')?.addEventListener('click', (e) => {
      const doc = store.activeDocument;
      if (!doc) return;
      const indices = (e as MouseEvent).shiftKey
        ? Array.from({ length: doc.pageCount }, (_, i) => i)
        : [store.activePageIndex];
      void pageActions.rotatePages(indices, -90).then(() => store.notify());
    });

    this._container.querySelector('#view-invert-doc')?.addEventListener('click', () => {
      this._invertDocument = !this._invertDocument;
      document.body.classList.toggle('invert-pdf-document', this._invertDocument);
      store.updateAppSettings({ invertDocumentOled: this._invertDocument });
      const invertBtn = this._container.querySelector<HTMLElement>('#view-invert-doc');
      invertBtn?.classList.toggle('active', this._invertDocument);
      (window as any).app?.refreshPdfDarkMode?.();
    });

    this._container.querySelector('#view-collapse-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.triggerCollapse();
    });
  }
}
