/**
 * Floating View & Page Settings Component
 * Always-visible bottom-corner trigger pill (#view-expand-btn) that opens
 * a Drawboard-inspired Page Settings popover (.vc-popover) directly above it.
 * When open, the trigger pill stays anchored in place with a flipped chevron
 * acting as the close anchor.
 */

import { store } from '../../core/store';
import { viewportManager } from '../../core/viewport';
import { pageActions } from '../../core/page-actions';
import { getIconSvg } from '../../utils/icons';
import { showToast } from './toast';
import { t, tr } from '../i18n';
import {
  READING_TINT_MODES,
  READING_TINT_PRESETS,
  applyReadingTintBodyClasses,
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from '../../core/reading-tint';

type ActiveFitKind = 'page' | 'width' | 'height' | null;

const ICON_SINGLE_PAGE = `
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M6.5 3.5h11a1.5 1.5 0 0 1 1.5 1.5v10.2a1.5 1.5 0 0 1-.44 1.06l-3.8 3.8a1.5 1.5 0 0 1-1.06.44H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z" fill="currentColor" opacity="0.92"/>
    <path d="M14 20.5v-4.2a.8.8 0 0 1 .8-.8H19" fill="none" stroke="var(--vc-tile-active-bg, #0f1318)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
`;

const ICON_TWO_PAGES = `
  <svg width="24" height="20" viewBox="0 0 28 24" fill="none" aria-hidden="true">
    <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h6.7a1.3 1.3 0 0 1 1.3 1.3v12.1a1.2 1.2 0 0 1-.35.85l-2.4 2.4a1.2 1.2 0 0 1-.85.35H4.5A1.5 1.5 0 0 1 3 18.5v-14Z" fill="currentColor" opacity="0.9"/>
    <path d="M9.1 20v-2.7a.7.7 0 0 1 .7-.7h2.7" stroke="var(--vc-tile-active-bg, #0f1318)" stroke-width="1.5" stroke-linecap="round"/>
    <path d="M15.5 4.3A1.3 1.3 0 0 1 16.8 3h6.7A1.5 1.5 0 0 1 25 4.5v14a1.5 1.5 0 0 1-1.5 1.5h-4.4a1.2 1.2 0 0 1-.85-.35l-2.4-2.4a1.2 1.2 0 0 1-.35-.85V4.3Z" fill="currentColor" opacity="0.9"/>
    <path d="M18.9 20v-2.7a.7.7 0 0 0-.7-.7h-2.7" stroke="var(--vc-tile-active-bg, #0f1318)" stroke-width="1.5" stroke-linecap="round"/>
  </svg>
`;

const ICON_FIT_PAGE = `
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="15 4 20 4 20 9"/>
    <polyline points="9 20 4 20 4 15"/>
    <line x1="20" y1="4" x2="14" y2="10"/>
    <line x1="4" y1="20" x2="10" y2="14"/>
  </svg>
`;

const ICON_FIT_WIDTH = `
  <svg width="18" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="8 8 4 12 8 16"/>
    <polyline points="16 8 20 12 16 16"/>
    <line x1="4" y1="12" x2="10" y2="12"/>
    <line x1="14" y1="12" x2="20" y2="12"/>
  </svg>
`;

const ICON_FIT_HEIGHT = `
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="8 8 12 4 16 8"/>
    <polyline points="8 16 12 20 16 16"/>
    <line x1="12" y1="4" x2="12" y2="10"/>
    <line x1="12" y1="14" x2="12" y2="20"/>
  </svg>
`;

const ICON_CONTINUOUS = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M6.5 2.5h11a1.3 1.3 0 0 1 1.3 1.3v6.8a1.2 1.2 0 0 1-.35.85l-2 2a1.2 1.2 0 0 1-.85.35H6.5a1.3 1.3 0 0 1-1.3-1.3V3.8a1.3 1.3 0 0 1 1.3-1.3Z" fill="currentColor"/>
    <rect x="5.2" y="16.2" width="13.6" height="5.3" rx="1.2" fill="currentColor" opacity="0.62"/>
  </svg>
`;

const ICON_INVERT_DROP = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 2.8C12 2.8 6 9.6 6 14.2a6 6 0 0 0 12 0C18 9.6 12 2.8 12 2.8Z"/>
    <path d="M12 3.4v16.8a5.6 5.6 0 0 1-5.6-5.9c0-4 5.6-10.9 5.6-10.9Z" fill="currentColor" stroke="none"/>
  </svg>
`;

const ICON_PILL_PAGE = `
  <svg width="12" height="13" viewBox="0 0 16 18" fill="none" aria-hidden="true">
    <path d="M2.5 1.5h11A1.5 1.5 0 0 1 15 3v9.2a1.3 1.3 0 0 1-.38.92l-3 3a1.3 1.3 0 0 1-.92.38H2.5A1.5 1.5 0 0 1 1 15V3a1.5 1.5 0 0 1 1.5-1.5Z" fill="currentColor"/>
    <path d="M10.5 16.5v-3.2a.6.6 0 0 1 .6-.6h3.4" stroke="var(--bg-surface)" stroke-width="1.5" stroke-linecap="round"/>
  </svg>
`;

const ICON_SWITCH_CHECK = `
  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="2.5 6.2 5 8.7 9.6 3.5"/>
  </svg>
`;

export class ViewControlsComponent {
  private _container: HTMLElement;
  private _invertDocument: boolean = false;
  private _readingTint: ReadingTintMode = 'normal';
  private _activeFit: ActiveFitKind = null;
  private _isInitialized: boolean = false;
  /** Document the bound listeners / clamped totals belong to. */
  private _boundDocId: string | null = null;
  /** Language the current DOM was built for. */
  private _lastLang: 'en' | 'fa' = store.appSettings.language;
  /** Set while Enter commits, so the ensuing blur doesn't commit twice. */
  private _enterCommitted: boolean = false;
  /** True while collapse animation is running on the popover. */
  private _isCollapsing: boolean = false;
  private _collapseTimer: number | null = null;
  private _animTimer: number | null = null;

  constructor(container: HTMLElement) {
    this._container = container;
    store.subscribe(() => this.render());

    // Collapse on outside pointerdown so input blur-commits still run first.
    document.addEventListener('pointerdown', (e) => {
      if (store.viewControlsCollapsed || !store.activeDocument || this._isCollapsing) return;
      if (!this._container.contains(e.target as Node)) {
        this.triggerCollapse();
      }
    });

    // Collapse cleanly on Escape when focus isn't inside an active text input in the menu.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (store.viewControlsCollapsed || !store.activeDocument || this._isCollapsing) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement && this._container.contains(active)) return;
      this.triggerCollapse();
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
    const popover = this._container.querySelector<HTMLElement>('.vc-popover');
    const triggerBtn = this._container.querySelector<HTMLElement>('#view-expand-btn');
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || !popover) {
      store.setViewControlsCollapsed(true);
      return;
    }
    this._isCollapsing = true;
    popover.classList.remove('is-opening');
    popover.classList.add('is-closing');
    // Flip the trigger pill chevron immediately so it feels ultra responsive.
    triggerBtn?.classList.remove('is-open');
    triggerBtn?.setAttribute('aria-expanded', 'false');
    this.clearAnimTimers();
    this._collapseTimer = window.setTimeout(() => {
      this._collapseTimer = null;
      this._isCollapsing = false;
      popover.classList.remove('is-closing');
      store.setViewControlsCollapsed(true);
    }, 150);
  }

  private triggerExpand(): void {
    this.clearAnimTimers();
    this._isCollapsing = false;
    store.setViewControlsCollapsed(false);
    const popover = this._container.querySelector<HTMLElement>('.vc-popover');
    if (popover) {
      popover.classList.remove('is-closing', 'is-opening');
      void popover.offsetWidth;
      popover.classList.add('is-opening');
      this._animTimer = window.setTimeout(() => {
        this._animTimer = null;
        popover.classList.remove('is-opening');
      }, 260);
    }
  }

  private resolveFitHighlight(): ActiveFitKind {
    if (this._activeFit === 'page' || this._activeFit === 'width' || this._activeFit === 'height') {
      return this._activeFit;
    }
    return null;
  }

  public render(): void {
    const doc = store.activeDocument;
    if (!doc) {
      this.clearAnimTimers();
      this._isCollapsing = false;
      this._activeFit = null;
      this._container.style.display = 'none';
      this._container.classList.remove('is-collapsed', 'is-open');
      this._isInitialized = false;
      this._boundDocId = null;
      return;
    }

    // A new / switched document or language change invalidates cached DOM/tooltips
    if ((this._boundDocId !== null && this._boundDocId !== doc.id) || this._lastLang !== store.appSettings.language) {
      this.clearAnimTimers();
      this._isCollapsing = false;
      this._activeFit = null;
      this._isInitialized = false;
      this._lastLang = store.appSettings.language;
    }

    this._readingTint = store.readingTint;
    this._invertDocument = isDarkReadingTint(this._readingTint);
    applyReadingTintBodyClasses(this._readingTint);

    this._container.style.display = 'flex';
    const zoomPct = Math.round(store.zoom * 100);
    const currentPage = store.activePageIndex + 1;
    const totalPages = doc.pageCount;
    const currentRot = store.pageRotations[store.activePageIndex] || 0;
    const viewMode = store.viewMode;
    const isTwoPage = viewMode === 'two-page';
    const isContinuous = viewMode !== 'single';
    const activeFit = this.resolveFitHighlight();
    const isOpen = !store.viewControlsCollapsed;

    this._container.classList.toggle('is-collapsed', !isOpen);
    this._container.classList.toggle('is-open', isOpen);

    // Build shell once per document/language so the trigger pill stays mounted
    // and its chevron animates smoothly 180deg without disappearing or jumping.
    if (this._isInitialized && this._container.querySelector('#view-expand-btn')) {
      this.syncTrigger(zoomPct, isOpen && !this._isCollapsing);
      const popover = this._container.querySelector<HTMLElement>('.vc-popover');
      if (popover) {
        if (!this._isCollapsing) {
          popover.hidden = !isOpen;
        }
        if (isOpen || this._isCollapsing) {
          this.updatePopoverState(currentPage, totalPages, zoomPct, currentRot, isTwoPage, isContinuous, activeFit);
        }
      }
      return;
    }

    const pageInputWidth = Math.min(36, Math.max(18, String(currentPage).length * 7.5 + 4));
    const clampedSliderZoom = Math.max(25, Math.min(400, zoomPct));
    const zoomSliderPct = Math.round(((clampedSliderZoom - 25) / (400 - 25)) * 100);

    this._container.innerHTML = `
      <div class="vc-popover" role="dialog" aria-label="${tr('Page settings', 'تنظیمات صفحه')}" ${isOpen ? '' : 'hidden'}>
        <div class="vc-header">
          <span class="vc-title">${tr('Page settings', 'تنظیمات صفحه')}</span>
          <div class="vc-header-actions">
            <button type="button" id="view-reset-btn" class="vc-reset-btn" title="${tr('Reset view to defaults', 'بازنشانی نمای صفحه')}">
              ${tr('Reset', 'بازنشانی')}
            </button>
            <button type="button" id="view-collapse-btn" class="view-btn view-collapse-btn vc-min-btn" title="${tr('Close view menu', 'بستن منوی نمایش')}" aria-label="${tr('Close view menu', 'بستن منوی نمایش')}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
        </div>

        <div class="vc-tile-group is-cols-2" role="group" aria-label="${tr('Page layout', 'چیدمان صفحه')}">
          <button type="button" id="view-mode-single" class="vc-tile ${!isTwoPage ? 'is-active' : ''}" aria-pressed="${!isTwoPage}" title="${tr('Single page layout', 'نمایش تک‌صفحه‌ای')}">
            <span class="vc-tile-icon">${ICON_SINGLE_PAGE}</span>
            <span class="vc-tile-label">${tr('Single page', 'تک‌صفحه‌ای')}</span>
          </button>
          <button type="button" id="view-mode-two-page" class="vc-tile ${isTwoPage ? 'is-active' : ''}" aria-pressed="${isTwoPage}" title="${t('view.twoPage')}">
            <span class="vc-tile-icon">${ICON_TWO_PAGES}</span>
            <span class="vc-tile-label">${tr('Two pages', 'دوصفحه‌ای')}</span>
          </button>
        </div>

        <div class="vc-tile-group is-cols-3" role="group" aria-label="${tr('Zoom fit mode', 'حالت اندازه صفحه')}">
          <button type="button" id="view-fit-page" class="vc-tile is-compact ${activeFit === 'page' ? 'is-active' : ''}" aria-pressed="${activeFit === 'page'}" title="${t('view.fitPage')}">
            <span class="vc-tile-icon">${ICON_FIT_PAGE}</span>
            <span class="vc-tile-label">${tr('Fit to page', 'کل صفحه')}</span>
          </button>
          <button type="button" id="view-fit-width" class="vc-tile is-compact ${activeFit === 'width' ? 'is-active' : ''}" aria-pressed="${activeFit === 'width'}" title="${t('view.fitWidth')} (0)">
            <span class="vc-tile-icon">${ICON_FIT_WIDTH}</span>
            <span class="vc-tile-label">${tr('Fit to width', 'عرض صفحه')}</span>
          </button>
          <button type="button" id="view-fit-height" class="vc-tile is-compact ${activeFit === 'height' ? 'is-active' : ''}" aria-pressed="${activeFit === 'height'}" title="${tr('Fit to height', 'ارتفاع صفحه')}">
            <span class="vc-tile-icon">${ICON_FIT_HEIGHT}</span>
            <span class="vc-tile-label">${tr('Fit to height', 'ارتفاع')}</span>
          </button>
        </div>

        <div class="vc-switches">
          <button type="button" id="view-continuous-toggle" class="vc-switch-row ${isContinuous ? 'is-on' : ''}" role="switch" aria-checked="${isContinuous}">
            <span class="vc-switch-lead">
              <span class="vc-switch-icon">${ICON_CONTINUOUS}</span>
              <span class="vc-switch-label">${tr('Continuous scrolling', 'پیمایش پیوسته')}</span>
            </span>
            <span class="vc-switch-track" aria-hidden="true">
              <span class="vc-switch-thumb">${ICON_SWITCH_CHECK}</span>
            </span>
          </button>
        </div>

        <div class="vc-tint-section" role="radiogroup" aria-label="${tr('Reading tint', 'رنگ مطالعه صفحه')}">
          <div class="vc-tint-head">
            <span class="vc-tint-heading">${ICON_INVERT_DROP} <span>${tr('Reading tint', 'رنگ مطالعه')}</span></span>
            <span id="vc-tint-active-name" class="vc-tint-active-name">${tr(READING_TINT_PRESETS[this._readingTint].labelEn, READING_TINT_PRESETS[this._readingTint].labelFa)}</span>
          </div>
          <div class="vc-tint-grid">
            ${READING_TINT_MODES.map((mode) => {
              const preset = READING_TINT_PRESETS[mode];
              const isSelected = this._readingTint === mode;
              const btnId = mode === 'oled-dark' ? 'id="view-invert-doc"' : `id="view-tint-${mode}"`;
              const fullLabel = tr(preset.labelEn, preset.labelFa);
              return `
                <button
                  type="button"
                  ${btnId}
                  class="vc-tint-btn ${mode === 'oled-dark' ? 'view-invert-btn' : ''} ${isSelected ? 'is-active active' : ''}"
                  data-reading-tint="${mode}"
                  role="radio"
                  aria-checked="${isSelected}"
                  aria-label="${fullLabel}"
                  title="${fullLabel}"
                  style="--swatch-bg:${preset.swatchBg};--swatch-fg:${preset.swatchFg};"
                >
                  <span class="vc-tint-check" aria-hidden="true">${ICON_SWITCH_CHECK}</span>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="vc-divider" aria-hidden="true"></div>

        <div class="vc-zoom-strip" dir="ltr">
          <button type="button" id="view-zoom-out" class="view-btn vc-step-btn" title="${tr('Zoom Out (Ctrl -)', 'کوچک‌نمایی (Ctrl -)')}" aria-label="${tr('Zoom Out', 'کوچک‌نمایی')}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>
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
          <button type="button" id="view-zoom-in" class="view-btn vc-step-btn" title="${tr('Zoom In (Ctrl +)', 'بزرگ‌نمایی (Ctrl +)')}" aria-label="${tr('Zoom In', 'بزرگ‌نمایی')}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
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

        <div class="vc-nav-row">
          <div class="vc-page-cluster" dir="ltr">
            <button type="button" id="view-prev-page" class="view-btn vc-icon-btn" ${currentPage <= 1 ? 'disabled' : ''} title="${tr('Previous Page', 'صفحه قبل')}" aria-label="${tr('Previous Page', 'صفحه قبل')}">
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

            <button type="button" id="view-next-page" class="view-btn vc-icon-btn" ${currentPage >= totalPages ? 'disabled' : ''} title="${tr('Next Page', 'صفحه بعد')}" aria-label="${tr('Next Page', 'صفحه بعد')}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          </div>

          <div class="vc-rot-pair" dir="ltr">
            <button type="button" id="view-rotate-ccw" class="view-btn vc-tool-btn" title="${tr('Rotate 90° Counter-Clockwise (Shift+Click for all)', 'چرخش ۹۰ درجه پادساعت‌گرد (Shift+کلیک برای همه)')}" aria-label="${tr('Rotate Counter-Clockwise', 'چرخش پادساعت‌گرد')}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
            </button>

            <button type="button" id="view-rotate-cw" class="view-btn vc-tool-btn" title="${tr('Rotate 90° Clockwise (Shift+Click for all)', 'چرخش ۹۰ درجه ساعت‌گرد (Shift+کلیک برای همه)')}" aria-label="${tr('Rotate Clockwise', 'چرخش ساعت‌گرد')}">
              ${getIconSvg('rotate', 13)}
              <span id="view-rotate-badge" class="view-rotate-badge" style="${currentRot === 0 ? 'display:none;' : ''}">${currentRot}°</span>
            </button>
          </div>
        </div>
      </div>

      <button
        id="view-expand-btn"
        class="view-btn view-expand-pill-btn vc-trigger-pill ${isOpen ? 'is-open' : ''}"
        type="button"
        aria-expanded="${isOpen ? 'true' : 'false'}"
        aria-haspopup="dialog"
        title="${isOpen ? tr('Close page settings', 'بستن تنظیمات صفحه') : tr('Page settings & view controls', 'تنظیمات صفحه و کنترل‌های نمایش')}"
      >
        <span class="view-expand-chevron" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
        </span>
        <span class="view-expand-icon" aria-hidden="true">${ICON_PILL_PAGE}</span>
        <span id="view-expand-label" class="view-expand-label tabular-nums">${zoomPct}%</span>
      </button>
    `;

    this.bindEvents();
    this._isInitialized = true;
    this._boundDocId = doc.id;
  }

  private syncTrigger(zoomPct: number, isOpen: boolean): void {
    const btn = this._container.querySelector<HTMLButtonElement>('#view-expand-btn');
    const label = this._container.querySelector<HTMLElement>('#view-expand-label');
    if (label) {
      label.textContent = `${zoomPct}%`;
    }
    if (btn) {
      btn.classList.toggle('is-open', isOpen);
      btn.classList.toggle('has-reading-tint', this._readingTint !== 'normal');
      btn.style.setProperty('--vc-active-tint-swatch', READING_TINT_PRESETS[this._readingTint].swatchBg);
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      btn.title = isOpen
        ? tr('Close page settings', 'بستن تنظیمات صفحه')
        : tr('Page settings & view controls', 'تنظیمات صفحه و کنترل‌های نمایش');
    }
  }

  private updatePopoverState(
    currentPage: number,
    totalPages: number,
    zoomPct: number,
    currentRot: number,
    isTwoPage: boolean,
    isContinuous: boolean,
    activeFit: ActiveFitKind
  ): void {
    const pageInput = this._container.querySelector<HTMLInputElement>('#view-page-input');
    const totalPagesSpan = this._container.querySelector<HTMLElement>('#view-total-pages');
    const prevBtn = this._container.querySelector<HTMLButtonElement>('#view-prev-page');
    const nextBtn = this._container.querySelector<HTMLButtonElement>('#view-next-page');
    const rotBadge = this._container.querySelector<HTMLElement>('#view-rotate-badge');
    const invertBtn = this._container.querySelector<HTMLElement>('#view-invert-doc');
    const contBtn = this._container.querySelector<HTMLElement>('#view-continuous-toggle');
    const singleBtn = this._container.querySelector<HTMLElement>('#view-mode-single');
    const twoPageBtn = this._container.querySelector<HTMLElement>('#view-mode-two-page');
    const fitPageBtn = this._container.querySelector<HTMLElement>('#view-fit-page');
    const fitWidthBtn = this._container.querySelector<HTMLElement>('#view-fit-width');
    const fitHeightBtn = this._container.querySelector<HTMLElement>('#view-fit-height');

    if (singleBtn) {
      singleBtn.classList.toggle('is-active', !isTwoPage);
      singleBtn.setAttribute('aria-pressed', String(!isTwoPage));
    }
    if (twoPageBtn) {
      twoPageBtn.classList.toggle('is-active', isTwoPage);
      twoPageBtn.setAttribute('aria-pressed', String(isTwoPage));
    }
    if (fitPageBtn) {
      fitPageBtn.classList.toggle('is-active', activeFit === 'page');
      fitPageBtn.setAttribute('aria-pressed', String(activeFit === 'page'));
    }
    if (fitWidthBtn) {
      fitWidthBtn.classList.toggle('is-active', activeFit === 'width');
      fitWidthBtn.setAttribute('aria-pressed', String(activeFit === 'width'));
    }
    if (fitHeightBtn) {
      fitHeightBtn.classList.toggle('is-active', activeFit === 'height');
      fitHeightBtn.setAttribute('aria-pressed', String(activeFit === 'height'));
    }
    if (contBtn) {
      contBtn.classList.toggle('is-on', isContinuous);
      contBtn.setAttribute('aria-checked', String(isContinuous));
    }
    if (invertBtn) {
      const isOled = this._readingTint === 'oled-dark';
      invertBtn.classList.toggle('active', isOled);
      invertBtn.classList.toggle('is-active', isOled);
      invertBtn.setAttribute('aria-checked', String(isOled));
    }
    this._container.querySelectorAll<HTMLButtonElement>('[data-reading-tint]').forEach((el) => {
      const mode = el.getAttribute('data-reading-tint') as ReadingTintMode | null;
      const isSelected = mode === this._readingTint;
      el.classList.toggle('is-active', isSelected);
      el.classList.toggle('active', isSelected);
      el.setAttribute('aria-checked', String(isSelected));
    });
    const tintNameEl = this._container.querySelector<HTMLElement>('#vc-tint-active-name');
    if (tintNameEl) {
      const preset = READING_TINT_PRESETS[this._readingTint];
      tintNameEl.textContent = tr(preset.labelEn, preset.labelFa);
    }

    if (pageInput && document.activeElement !== pageInput) {
      pageInput.value = String(currentPage);
      const pageInputWidth = Math.min(36, Math.max(18, String(currentPage).length * 7.5 + 4));
      pageInput.style.width = `${pageInputWidth}px`;
    }

    if (totalPagesSpan) {
      totalPagesSpan.textContent = String(totalPages);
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
  }

  private bindEvents(): void {
    // Persistent toggle pill (chevron up = open, flipped down = close)
    this._container.querySelector('#view-expand-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (store.viewControlsCollapsed || this._isCollapsing) {
        this.triggerExpand();
      } else {
        this.triggerCollapse();
      }
    });

    const pageInput = this._container.querySelector<HTMLInputElement>('#view-page-input');
    const liveTotalPages = () => store.activeDocument?.pageCount ?? 1;

    const commitPageJump = () => {
      if (!pageInput) return;
      const total = liveTotalPages();
      const raw = pageInput.value.trim();
      const num = parseInt(raw, 10);
      if (!isNaN(num)) {
        const clamped = Math.max(1, Math.min(total, num));
        pageInput.value = String(clamped);
        viewportManager.navigateWithJumpHistory(clamped - 1);
      } else {
        pageInput.value = String(store.activePageIndex + 1);
      }
    };

    if (pageInput) {
      let edited = false;
      pageInput.addEventListener('input', () => { edited = true; });
      pageInput.addEventListener('focus', () => {
        edited = false;
        pageInput.select();
      });

      pageInput.addEventListener('blur', () => {
        if (this._enterCommitted) {
          this._enterCommitted = false;
          return;
        }
        // Scrolling can change the active page while the field keeps focus.
        // Never navigate back to a stale number the user did not edit.
        if (!edited) pageInput.value = String(store.activePageIndex + 1);
        else if (pageInput.value.trim() !== String(store.activePageIndex + 1)) {
          commitPageJump();
        }
      });

      pageInput.addEventListener('keydown', (e: KeyboardEvent) => {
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
        this._activeFit = null;
        store.setZoom(clamped / 100);
      }
      zoomInput.value = `${Math.round(store.zoom * 100)}%`;
    };

    if (zoomInput) {
      let edited = false;
      zoomInput.addEventListener('input', () => { edited = true; });
      zoomInput.addEventListener('focus', () => {
        edited = false;
        zoomInput.select();
      });
      zoomInput.addEventListener('blur', () => {
        if (!edited) zoomInput.value = `${Math.round(store.zoom * 100)}%`;
        else if (zoomInput.value.trim() !== `${Math.round(store.zoom * 100)}%`) {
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

    // Page layout tiles
    this._container.querySelector('#view-mode-single')?.addEventListener('click', () => {
      if (store.viewMode === 'two-page') {
        store.setViewMode('continuous');
      }
    });

    this._container.querySelector('#view-mode-two-page')?.addEventListener('click', () => {
      store.setViewMode('two-page');
    });

    // Fit & Zoom preset tiles
    this._container.querySelector('#view-fit-page')?.addEventListener('click', () => {
      this._activeFit = 'page';
      viewportManager.fitToPage();
      this.render();
    });

    this._container.querySelector('#view-fit-width')?.addEventListener('click', () => {
      this._activeFit = 'width';
      viewportManager.fitToWidth();
      this.render();
    });

    this._container.querySelector('#view-fit-height')?.addEventListener('click', () => {
      this._activeFit = 'height';
      viewportManager.fitToHeight();
      this.render();
    });

    // Toggle switches
    this._container.querySelector('#view-continuous-toggle')?.addEventListener('click', () => {
      const next = store.viewMode === 'single' ? 'continuous' : 'single';
      store.setViewMode(next);
    });

    const applyReadingTint = (nextTint: ReadingTintMode) => {
      const resolved = normalizeReadingTint(nextTint);
      this._readingTint = resolved;
      this._invertDocument = isDarkReadingTint(resolved);
      applyReadingTintBodyClasses(resolved);
      store.setReadingTint(resolved);
      (window as any).app?.refreshPdfDarkMode?.();
    };

    const setTintHeaderLabel = (mode: ReadingTintMode) => {
      const tintNameEl = this._container.querySelector<HTMLElement>('#vc-tint-active-name');
      if (!tintNameEl) return;
      const preset = READING_TINT_PRESETS[mode];
      tintNameEl.textContent = tr(preset.labelEn, preset.labelFa);
    };

    this._container.querySelectorAll<HTMLButtonElement>('[data-reading-tint]').forEach((btn) => {
      btn.addEventListener('mouseenter', () => {
        const mode = btn.getAttribute('data-reading-tint') as ReadingTintMode | null;
        if (mode) setTintHeaderLabel(mode);
      });
      btn.addEventListener('mouseleave', () => setTintHeaderLabel(this._readingTint));
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-reading-tint') as ReadingTintMode | null;
        if (!mode) return;
        // Clicking the currently active non-normal tint toggles cleanly back to Normal
        const next: ReadingTintMode = mode === this._readingTint && mode !== 'normal' ? 'normal' : mode;
        applyReadingTint(next);
      });
    });

    // Zoom slider & steppers
    const zoomSlider = this._container.querySelector<HTMLInputElement>('#view-zoom-slider');
    if (zoomSlider) {
      zoomSlider.addEventListener('input', () => {
        const val = Math.max(25, Math.min(400, parseFloat(zoomSlider.value) || 100));
        this._activeFit = null;
        const sliderPct = Math.round(((val - 25) / (400 - 25)) * 100);
        zoomSlider.style.setProperty('--slider-pct', `${sliderPct}%`);
        if (zoomInput && document.activeElement !== zoomInput) {
          zoomInput.value = `${Math.round(val)}%`;
        }
        store.setZoom(val / 100);
      });
    }

    this._container.querySelector('#view-zoom-in')?.addEventListener('click', () => {
      this._activeFit = null;
      viewportManager.animateZoomByFactor(1.15);
    });

    this._container.querySelector('#view-zoom-out')?.addEventListener('click', () => {
      this._activeFit = null;
      viewportManager.animateZoomByFactor(1 / 1.15);
    });

    // Page navigation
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

    // Rotation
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

    // Reset view settings
    this._container.querySelector('#view-reset-btn')?.addEventListener('click', () => {
      this._activeFit = 'width';
      store.setViewMode('continuous');
      if (this._readingTint !== 'normal' || this._invertDocument) {
        this._readingTint = 'normal';
        this._invertDocument = false;
        applyReadingTintBodyClasses('normal');
        store.setReadingTint('normal');
        (window as any).app?.refreshPdfDarkMode?.();
      }
      viewportManager.fitToWidth();
      this.render();
      showToast(tr('View settings reset', 'تنظیمات نمایش بازنشانی شد'), 'info');
    });

    // Header close button
    this._container.querySelector('#view-collapse-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.triggerCollapse();
    });
  }
}
