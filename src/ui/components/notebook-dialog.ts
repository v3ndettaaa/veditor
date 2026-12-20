/**
 * Notebook Studio Dialog (Create & Edit Cover + Paper).
 *
 * Goodnotes-inspired split-pane studio:
 * - Left rail: Title input, Cover preview card (active focus frame), Paper preview card
 * - Right top bar: Page size selector, Paper tone selector (on Paper tab),
 *   Portrait/Landscape orientation toggle, Close
 * - Right main pane:
 *   - Cover tab: Categorized Cover gallery (Common, Simple, Solid, Textured + No cover)
 *   - Paper tab: Categorized Paper Template gallery (Essentials, Writing papers, Planner)
 *     tinted live by Paper Tone + full Customize section preserving all existing controls
 *     (Pattern, Spacing, Paper/Rule colors, Margin rule, Starting pages)
 * - Footer: Cancel & Create Notebook / Save Changes
 */

import { bindCoverSymbolPicker, coverSymbolPicker } from './cover-symbol-picker';
import { DEFAULT_INSCRIPTION, inscriptionSvg } from '../../io/cover-inscription';
import { getIconSvg } from '../../utils/icons';
import {
  PaperStyle,
  PaperPattern,
  PageSizeName,
  NotebookOrientation,
  NotebookCoverSpec,
  CoverInscription,
  CustomNotebookCover,
  CustomPdfTemplate,
  PAGE_SIZES,
  resolveNotebookPageDimensions
} from '../../core/types';
import {
  PAPER_TONES,
  PAPER_TEMPLATES,
  PaperToneId,
  PaperTemplateSpec,
  DEFAULT_PAPER,
  SPACING_MIN,
  SPACING_MAX,
  getPaperToneById,
  inferPaperToneId,
  paperStyleForTemplate,
  findMatchingPaperTemplate
} from '../../io/notebook';
import {
  NO_COVER_SPEC,
  hasNotebookCover,
  getCommonCovers,
  getCoversByCategory,
  getDefaultNotebookCover,
  getNotebookCoverById,
  getCoverDisplayName,
  customCoverToSpec,
  createCustomCoverFromImageFile,
  renderNotebookCoverSvg
} from '../../io/notebook-covers';
import {
  getCustomCovers,
  saveCustomCover,
  renameCustomCover,
  deleteCustomCover,
  getPdfTemplates,
  savePdfTemplate,
  renamePdfTemplate,
  deletePdfTemplate
} from '../../io/storage';
import { createPdfTemplateFromBytes } from '../../io/pdf-templates';
import { nativeOpenPdfDialog } from '../../io/native-fs';
import { isDesktop } from '../../core/platform';
import { showToast } from './toast';
import { drawPaperPreview } from '../paper-preview';
import { t, isFa } from '../i18n';
import { enhanceRangeSliders } from '../slider-scrub';

/** All paper patterns exposed in the Customize controls (`id` matches `notebook.patterns.<id>`). */
const PATTERNS: { id: PaperPattern; icon: string }[] = [
  { id: 'blank', icon: 'blankPage' },
  { id: 'lined', icon: 'linedPage' },
  { id: 'grid', icon: 'gridPage' },
  { id: 'dots', icon: 'dotsPage' },
  { id: 'isometric', icon: 'isoPage' },
  { id: 'cornell', icon: 'linedPage' },
  { id: 'two-column', icon: 'linedPage' },
  { id: 'three-column', icon: 'linedPage' },
  { id: 'weekly', icon: 'gridPage' },
  { id: 'checklist', icon: 'linedPage' }
];

export interface NotebookDialogResult {
  title: string;
  cover: NotebookCoverSpec;
  paper: PaperStyle;
  pageSize: PageSizeName;
  orientation: NotebookOrientation;
  pageCount: number;
  pdfTemplateId: string | null;
  pdfTemplateName?: string;
  pdfTemplateBytes?: Uint8Array | null;
}

export interface NotebookDialogOptions {
  mode: 'create' | 'edit';
  title?: string;
  cover?: NotebookCoverSpec | null;
  paper?: PaperStyle;
  pageSize?: PageSizeName;
  orientation?: NotebookOrientation;
  pdfTemplateId?: string | null;
  pdfTemplateName?: string;
  pdfTemplateBytes?: Uint8Array | null;
  initialTab?: 'cover' | 'paper';
  onSubmit: (result: NotebookDialogResult) => void | Promise<void>;
  onClose?: () => void;
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class NotebookDialogComponent {
  private _container: HTMLElement;
  private _opts: NotebookDialogOptions;
  private _title: string;
  private _cover: NotebookCoverSpec;
  private _rightSpine: boolean;
  private _inscription: CoverInscription;
  private _paper: PaperStyle;
  private _paperTone: PaperToneId;
  private _activeTemplateId: string | null;
  private _customCovers: CustomNotebookCover[] = [];
  private _renamingCoverId: string | null = null;
  private _importingCover = false;
  private _pdfTemplates: CustomPdfTemplate[] = [];
  private _activePdfTemplateId: string | null;
  private _activePdfTemplateName: string | undefined;
  private _activePdfTemplateBytes: Uint8Array | null;
  private _renamingTemplateId: string | null = null;
  private _importingPdf = false;
  private _destroyed = false;
  private _pageSize: PageSizeName;
  private _orientation: NotebookOrientation;
  private _activeTab: 'cover' | 'paper';
  private _pageCount = 4;
  private _busy = false;
  private _onKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private _onResize: (() => void) | null = null;

  constructor(container: HTMLElement, opts: NotebookDialogOptions) {
    this._container = container;
    this._opts = opts;
    this._title = (opts.title ?? '').replace(/\.pdf$/i, '');
    const editingTemplate = opts.mode === 'edit' && hasNotebookCover(opts.cover) && opts.cover?.pattern !== 'custom-image';
    this._rightSpine = editingTemplate ? opts.cover?.spineSide === 'right' : isFa();
    this._inscription = { ...DEFAULT_INSCRIPTION, ...opts.cover?.inscription };
    if (opts.cover !== undefined) {
      if (!opts.cover) {
        this._cover = NO_COVER_SPEC;
      } else if (
        opts.cover.category === 'custom' ||
        opts.cover.pattern === 'custom-image' ||
        Boolean(opts.cover.customImageDataUrl)
      ) {
        this._cover = { ...opts.cover };
        delete this._cover.inscription;
      } else {
        this._cover = getNotebookCoverById(opts.cover.id);
      }
    } else {
      this._cover = opts.mode === 'create' ? getDefaultNotebookCover() : NO_COVER_SPEC;
    }
    this._paper = { ...DEFAULT_PAPER, ...(opts.paper ?? {}) };
    this._paperTone = inferPaperToneId(this._paper.paperColor);
    this._activePdfTemplateId = opts.pdfTemplateId ?? null;
    this._activePdfTemplateName = opts.pdfTemplateName;
    this._activePdfTemplateBytes = opts.pdfTemplateBytes ?? null;
    this._activeTemplateId = this._activePdfTemplateId
      ? null
      : (findMatchingPaperTemplate(this._paper)?.id ?? null);
    this._pageSize = opts.pageSize ?? 'letter';
    this._orientation = opts.orientation ?? 'portrait';
    this._activeTab = opts.initialTab ?? 'cover';
  }

  public render(): void {
    if (this._container.querySelector('#notebook-overlay')) {
      this.syncControls();
      this.paint();
      return;
    }

    const isEdit = this._opts.mode === 'edit';
    const fa = isFa();
    const lang: 'en' | 'fa' = fa ? 'fa' : 'en';
    const p = this._paper;

    const commonCovers = getCommonCovers();
    const simpleCovers = getCoversByCategory('simple');
    const solidCovers = getCoversByCategory('solid');
    const texturedCovers = getCoversByCategory('textured');

    const essentialTemplates = PAPER_TEMPLATES.filter(tpl => tpl.category === 'essentials');
    const writingTemplates = PAPER_TEMPLATES.filter(tpl => tpl.category === 'writing');
    const plannerTemplates = PAPER_TEMPLATES.filter(tpl => tpl.category === 'planner');

    const renderCoverSection = (sectionId: string, heading: string, covers: NotebookCoverSpec[]) => `
      <section class="nb-cover-section" data-nb-section="${sectionId}">
        <button type="button" class="nb-section-toggle" data-nb-toggle-section="${sectionId}" aria-expanded="true">
          <span class="nb-section-chevron" aria-hidden="true">▾</span>
          <span>${heading}</span>
        </button>
        <div class="nb-cover-grid" data-nb-section-body="${sectionId}">
          ${covers.map(c => {
            const selected = this._cover.id === c.id;
            const label = getCoverDisplayName(c, lang);
            return `
              <button type="button"
                      class="nb-cover-tile ${selected ? 'is-selected' : ''} ${c.category === 'none' ? 'is-no-cover' : ''}"
                      data-nb-cover="${c.id}"
                      aria-pressed="${selected}"
                      aria-label="${escapeAttr(label)}">
                <span class="nb-cover-frame">
                  ${renderNotebookCoverSvg(this.orientCover(c), { landscape: this._orientation === 'landscape', compact: true })}
                </span>
                <span class="nb-cover-label">${escapeAttr(label)}</span>
              </button>
            `;
          }).join('')}
        </div>
      </section>
    `;

    const renderPaperSection = (sectionId: string, heading: string, templates: PaperTemplateSpec[]) => `
      <section class="nb-cover-section" data-nb-section="${sectionId}">
        <button type="button" class="nb-section-toggle" data-nb-toggle-section="${sectionId}" aria-expanded="true">
          <span class="nb-section-chevron" aria-hidden="true">▾</span>
          <span>${heading}</span>
        </button>
        <div class="nb-cover-grid nb-paper-grid" data-nb-section-body="${sectionId}">
          ${templates.map(tpl => {
            const selected = this._activeTemplateId === tpl.id;
            const label = fa ? tpl.labelFa : tpl.label;
            return `
              <button type="button"
                      class="nb-cover-tile nb-paper-tile ${selected ? 'is-selected' : ''}"
                      data-nb-paper-tpl="${tpl.id}"
                      aria-pressed="${selected}"
                      aria-label="${escapeAttr(label)}">
                <span class="nb-cover-frame nb-paper-frame">
                  <canvas class="nb-paper-tile-canvas" data-nb-tpl-canvas="${tpl.id}"></canvas>
                </span>
                <span class="nb-cover-label">${escapeAttr(label)}</span>
              </button>
            `;
          }).join('')}
        </div>
      </section>
    `;

    this._container.innerHTML = `
      <div class="modal-overlay" id="notebook-overlay">
        <div class="modal-dialog notebook-dialog is-studio" role="dialog" aria-modal="true"
             aria-label="${isEdit ? t('notebook.editTitle') : t('notebook.new')}">

          <div class="nb-studio-layout">
            <!-- Left Preview Rail (Title + Cover + Paper) -->
            <aside class="nb-studio-rail">
              <div class="nb-rail-field">
                <label class="nb-rail-heading" for="nb-title">${t('notebook.titleLabel')}</label>
                <input type="text"
                       id="nb-title"
                       class="field nb-title-input"
                       dir="auto"
                       value="${escapeAttr(this._title)}"
                       placeholder="${escapeAttr(t('notebook.untitledPlaceholder'))}"
                       maxlength="80"
                       autocomplete="off" />
              </div>

              <div class="nb-rail-group">
                <span class="nb-rail-heading">${t('notebook.coverLabel')}</span>
                <button type="button"
                        class="nb-rail-card ${this._activeTab === 'cover' ? 'is-active' : ''}"
                        data-nb-tab="cover"
                        aria-pressed="${this._activeTab === 'cover'}">
                  <span class="nb-rail-art nb-rail-cover-art" id="nb-rail-cover-art">
                    ${renderNotebookCoverSvg(this.selectedCover(), { landscape: this._orientation === 'landscape', compact: true })}
                  </span>
                  <span class="nb-rail-card-label" id="nb-rail-cover-name">
                    ${escapeAttr(getCoverDisplayName(this._cover, lang))}
                  </span>
                </button>
              </div>

              <div class="nb-rail-group">
                <span class="nb-rail-heading">${t('notebook.paperLabel')}</span>
                <button type="button"
                        class="nb-rail-card ${this._activeTab === 'paper' ? 'is-active' : ''}"
                        data-nb-tab="paper"
                        aria-pressed="${this._activeTab === 'paper'}">
                  <span class="nb-rail-art nb-rail-paper-art">
                    <canvas id="nb-preview" class="paper-preview nb-rail-paper-canvas"></canvas>
                    <img id="nb-rail-pdf-preview" class="nb-rail-pdf-img" alt="" hidden />
                    <span id="nb-rail-pdf-fallback" class="nb-rail-pdf-fallback" hidden aria-hidden="true">
                      ${getIconSvg('fileText', 24, 1.6)}
                    </span>
                  </span>
                  <span class="nb-rail-card-label" id="nb-rail-paper-name">
                    ${escapeAttr(this.getPaperLabel())}
                  </span>
                </button>
              </div>
            </aside>

            <!-- Right Content Area -->
            <div class="nb-studio-main">
              <header class="nb-studio-topbar">
                <div class="nb-topbar-controls">
                  <label class="nb-size-select-wrap" id="nb-size-wrap">
                    <span class="nb-size-icon" aria-hidden="true">${getIconSvg('blankPage', 14)}</span>
                    <select id="nb-page-size" class="nb-topbar-select" aria-label="${t('notebook.pageSize')}">
                      ${(Object.keys(PAGE_SIZES) as PageSizeName[]).map(key => `
                        <option value="${key}" ${this._pageSize === key ? 'selected' : ''}>
                          ${PAGE_SIZES[key].label}
                        </option>
                      `).join('')}
                    </select>
                  </label>

                  <label class="nb-size-select-wrap nb-tone-select-wrap" id="nb-tone-wrap" ${this._activeTab === 'paper' ? '' : 'hidden'}>
                    <select id="nb-paper-tone" class="nb-topbar-select" aria-label="${t('notebook.paperTone')}">
                      ${PAPER_TONES.map(tone => `
                        <option value="${tone.id}" ${this._paperTone === tone.id ? 'selected' : ''}>
                          ${escapeAttr(fa ? tone.labelFa : tone.label)}
                        </option>
                      `).join('')}
                    </select>
                  </label>

                  <div class="nb-orient-group" id="nb-orient-group" role="group" aria-label="${fa ? 'جهت صفحه' : 'Orientation'}">
                    <button type="button"
                            class="nb-orient-btn ${this._orientation === 'portrait' ? 'is-active' : ''}"
                            data-nb-orientation="portrait"
                            aria-pressed="${this._orientation === 'portrait'}"
                            title="${t('notebook.portrait')}"
                            aria-label="${t('notebook.portrait')}">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="3.5" y="1.75" width="9" height="12.5" rx="1.6"/>
                        <line x1="6" y1="5" x2="10" y2="5"/>
                      </svg>
                    </button>
                    <button type="button"
                            class="nb-orient-btn ${this._orientation === 'landscape' ? 'is-active' : ''}"
                            data-nb-orientation="landscape"
                            aria-pressed="${this._orientation === 'landscape'}"
                            title="${t('notebook.landscape')}"
                            aria-label="${t('notebook.landscape')}">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="1.75" y="3.5" width="12.5" height="9" rx="1.6"/>
                        <line x1="5" y1="6" x2="5" y2="10"/>
                      </svg>
                    </button>
                  </div>

                  <div class="nb-pdf-native-info" id="nb-pdf-native-info" hidden>
                    <span class="nb-size-icon" aria-hidden="true">${getIconSvg('fileText', 14, 1.85)}</span>
                    <span class="nb-pdf-native-text" id="nb-pdf-native-text"></span>
                  </div>
                </div>

                <button type="button" id="nb-close" class="icon-btn is-small" title="${t('notebook.cancel')}" aria-label="${t('notebook.cancel')}">
                  ${getIconSvg('close', 14)}
                </button>
              </header>

              <div class="nb-studio-scroll">
                <!-- Cover Gallery Pane -->
                <div class="nb-pane nb-pane-cover" id="nb-pane-cover" ${this._activeTab === 'cover' ? '' : 'hidden'}>
                  <section id="nb-lettering" class="nb-cover-section" aria-labelledby="nb-lettering-label">
                    <label class="nb-rail-heading" id="nb-lettering-label" for="nb-cover-text">
                      ${fa ? 'طرح جلد' : 'Cover design'}
                    </label>
                    <div class="nb-lettering-row">
                      <div class="nb-lettering-field">
                        <input id="nb-cover-text" class="field nb-title-input" type="text" dir="auto"
                               maxlength="48" autocomplete="off" value="${escapeAttr(this._inscription.text)}"
                               placeholder="${fa ? 'نوشتهٔ روی جلد (اختیاری)' : 'Cover text (optional)'}" />
                        <button type="button" class="icon-btn is-small" id="nb-clear-text"
                                aria-label="${fa ? 'پاک کردن نوشته' : 'Clear cover text'}">${getIconSvg('close', 14)}</button>
                      </div>
                    </div>
                    ${coverSymbolPicker(fa)}
                    <div class="nb-lettering-row" id="nb-lettering-options" hidden>
                      <label class="nb-size-select-wrap">
                        <select id="nb-text-position" class="nb-topbar-select" aria-label="${fa ? 'جای طرح' : 'Position'}">
                          <option value="top">${fa ? 'بالا' : 'Top'}</option>
                          <option value="middle">${fa ? 'وسط' : 'Middle'}</option>
                          <option value="bottom">${fa ? 'پایین' : 'Bottom'}</option>
                        </select>
                      </label>
                      <label class="nb-size-select-wrap">
                        <select id="nb-text-size" class="nb-topbar-select" aria-label="${fa ? 'اندازهٔ طرح' : 'Size'}">
                          <option value="small">${fa ? 'کوچک' : 'Small'}</option>
                          <option value="medium">${fa ? 'متوسط' : 'Medium'}</option>
                          <option value="large">${fa ? 'بزرگ' : 'Large'}</option>
                        </select>
                      </label>
                      <label class="nb-text-color">
                        <input type="color" id="nb-text-color" />
                        ${fa ? 'رنگ' : 'Color'}
                      </label>
                      <label class="notebook-check">
                        <input type="checkbox" id="nb-text-backdrop" />
                        ${fa ? 'پس‌زمینه' : 'Background'}
                      </label>
                    </div>
                  </section>

                  <label class="notebook-check">
                    <input type="checkbox" id="nb-flip-cover" ${this._rightSpine !== fa ? 'checked' : ''}>
                    <span>${fa ? 'تغییر جهت عطف قالب‌های جلد' : 'Flip cover templates'}</span>
                  </label>
                  <!-- Custom Image Covers Section -->
                  <section class="nb-cover-section nb-pdf-section nb-custom-cover-section" id="nb-custom-cover-section" data-nb-section="cover-custom">
                    <div class="nb-pdf-section-header">
                      <button type="button" class="nb-section-toggle" data-nb-toggle-section="cover-custom" aria-expanded="true">
                        <span class="nb-section-chevron" aria-hidden="true">▾</span>
                        <span>${fa ? 'کاورهای سفارشی' : 'Custom Covers'}</span>
                        <span class="nb-pdf-count" id="nb-custom-cover-count" hidden></span>
                      </button>
                      <span class="nb-pdf-drop-hint" id="nb-custom-cover-drop-hint" hidden>
                        ${fa ? 'تصویر را اینجا رها کنید' : 'Drop an image anywhere here'}
                      </span>
                      <input type="file" id="nb-custom-cover-input" accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/*" hidden />
                    </div>
                    <div class="nb-pdf-section-body" id="nb-custom-covers-body" data-nb-section-body="cover-custom">
                      ${this.renderCustomCoversMarkup()}
                    </div>
                  </section>

                  ${renderCoverSection('common', t('notebook.commonCovers'), commonCovers)}
                  ${renderCoverSection('simple', t('notebook.simpleCovers'), simpleCovers)}
                  ${renderCoverSection('solid', t('notebook.solidCovers'), solidCovers)}
                  ${renderCoverSection('textured', t('notebook.texturedCovers'), texturedCovers)}
                </div>

                <!-- Paper Template Gallery + Full Customization Controls -->
                <div class="nb-pane nb-pane-paper-gallery" id="nb-pane-paper" ${this._activeTab === 'paper' ? '' : 'hidden'}>
                  <!-- Custom PDF Templates Section -->
                  <section class="nb-cover-section nb-pdf-section" id="nb-pdf-section" data-nb-section="paper-pdf-templates">
                    <div class="nb-pdf-section-header">
                      <button type="button" class="nb-section-toggle" data-nb-toggle-section="paper-pdf-templates" aria-expanded="true">
                        <span class="nb-section-chevron" aria-hidden="true">▾</span>
                        <span>${fa ? 'قالب‌های PDF' : 'PDF Templates'}</span>
                        <span class="nb-pdf-count" id="nb-pdf-count" hidden></span>
                      </button>
                      <span class="nb-pdf-drop-hint" id="nb-pdf-drop-hint" hidden>
                        ${fa ? 'برای افزودن، PDF را رها کنید' : 'Drop PDF anywhere here'}
                      </span>
                      <input type="file" id="nb-pdf-template-input" accept="application/pdf,.pdf" hidden />
                    </div>
                    <div class="nb-pdf-section-body" id="nb-pdf-templates-body" data-nb-section-body="paper-pdf-templates">
                      ${this.renderPdfTemplatesMarkup()}
                    </div>
                  </section>

                  ${renderPaperSection('paper-essentials', t('notebook.paperEssentials'), essentialTemplates)}
                  ${renderPaperSection('paper-writing', t('notebook.paperWriting'), writingTemplates)}
                  ${renderPaperSection('paper-planner', t('notebook.paperPlanner'), plannerTemplates)}

                  <section class="nb-cover-section nb-customize-section" data-nb-section="paper-customize">
                    <div class="nb-customize-header">
                      <button type="button" class="nb-section-toggle" data-nb-toggle-section="paper-customize" aria-expanded="true">
                        <span class="nb-section-chevron" aria-hidden="true">▾</span>
                        <span>${t('notebook.paperCustomize')}</span>
                      </button>
                      <span class="notebook-preview-caption" id="nb-preview-caption"></span>
                    </div>

                    <div class="nb-customize-body" data-nb-section-body="paper-customize">
                      <div class="nb-pdf-active-banner" id="nb-pdf-active-banner" hidden>
                        <div class="nb-pdf-active-info">
                          <span class="nb-pdf-active-icon" aria-hidden="true">${getIconSvg('fileText', 15, 1.9)}</span>
                          <span class="nb-pdf-active-text" id="nb-pdf-active-text"></span>
                        </div>
                        <button type="button" class="nb-pdf-clear-btn" id="nb-pdf-clear-btn">
                          ${fa ? 'استفاده از کاغذ استاندارد' : 'Use standard paper'}
                        </button>
                      </div>

                      <div class="nb-procedural-controls" id="nb-procedural-controls">
                        <div class="form-field">
                          <span class="form-label">${t('notebook.pattern')}</span>
                          <div class="chip-row">
                            ${PATTERNS.map(pat => `
                              <button type="button"
                                      class="secondary-btn is-compact ${p.pattern === pat.id ? 'is-selected' : ''}"
                                      data-nb-pattern="${pat.id}" aria-pressed="${p.pattern === pat.id}">
                                ${getIconSvg(pat.icon, 13)} ${t('notebook.patterns.' + pat.id)}
                              </button>
                            `).join('')}
                          </div>
                        </div>

                        <div class="nb-customize-grid">
                          <div class="form-field" id="nb-spacing-field" ${p.pattern === 'blank' ? 'hidden' : ''}>
                            <div class="prop-label-row">
                              <span class="form-label">${t('notebook.spacing')}</span>
                              <span class="prop-value" id="nb-spacing-out">${p.spacing}pt</span>
                            </div>
                            <input type="range" id="nb-spacing" class="prop-slider"
                                   min="${SPACING_MIN}" max="${SPACING_MAX}" value="${p.spacing}"
                                   aria-label="${t('notebook.spacing')}">
                          </div>

                          <div class="notebook-color-row">
                            <div class="form-field">
                              <span class="form-label">${t('notebook.paperColor')}</span>
                              <div class="chip-row">
                                <input type="color" id="nb-paper-color" class="swatch-input"
                                       value="${p.paperColor}" aria-label="${t('notebook.paperColor')}">
                                <code class="prop-color-value" id="nb-paper-out">${p.paperColor}</code>
                              </div>
                            </div>
                            <div class="form-field" id="nb-rule-color-field" ${p.pattern === 'blank' ? 'hidden' : ''}>
                              <span class="form-label">${t('notebook.ruleColor')}</span>
                              <div class="chip-row">
                                <input type="color" id="nb-line-color" class="swatch-input"
                                       value="${p.lineColor}" aria-label="${t('notebook.ruleColor')}">
                                <code class="prop-color-value" id="nb-line-out">${p.lineColor}</code>
                              </div>
                            </div>
                          </div>
                        </div>

                        <label class="notebook-check" id="nb-margin-field" ${p.pattern === 'lined' ? '' : 'hidden'}>
                          <input type="checkbox" id="nb-margin" ${p.margin ? 'checked' : ''}>
                          <span>${t('notebook.marginRule')}</span>
                        </label>
                      </div>

                      ${isEdit ? `
                        <p class="empty-note is-inline">${t('notebook.restyleHint')}</p>
                      ` : `
                        <div class="form-field">
                          <div class="prop-label-row">
                            <span class="form-label">${t('notebook.startingPages')}</span>
                            <span class="prop-value" id="nb-pages-out">${this._pageCount}</span>
                          </div>
                          <input type="range" id="nb-pages" class="prop-slider"
                                 min="1" max="20" value="${this._pageCount}"
                                 aria-label="${t('notebook.startingPages')}">
                          <p class="empty-note is-inline">${t('notebook.autoExtendHint')}</p>
                        </div>
                      `}
                    </div>
                  </section>
                </div>
              </div>
            </div>
          </div>

          <footer class="nb-studio-footer">
            <button type="button" id="nb-cancel" class="secondary-btn nb-footer-cancel">${t('notebook.cancel')}</button>
            <button type="button" id="nb-submit" class="primary-btn nb-footer-submit">
              ${isEdit ? t('notebook.apply') : t('notebook.create')}
            </button>
          </footer>
        </div>
      </div>
    `;

    this.bind();
    enhanceRangeSliders(this._container);
    this.syncControls();
    this.paint();
    void this.loadCustomCovers();
    void this.loadPdfTemplates();
  }

  public destroy(): void {
    this._destroyed = true;
    if (this._onKeyDown) {
      window.removeEventListener('keydown', this._onKeyDown);
      this._onKeyDown = null;
    }
    if (this._onResize) {
      window.removeEventListener('resize', this._onResize);
      this._onResize = null;
    }
    const overlay = this._container.querySelector<HTMLElement>('#notebook-overlay');
    if (overlay && !overlay.classList.contains('is-closing')) {
      overlay.classList.add('is-closing');
      const container = this._container;
      window.setTimeout(() => {
        if (container.contains(overlay)) {
          container.innerHTML = '';
        }
      }, 165);
    } else if (!overlay) {
      this._container.innerHTML = '';
    }
  }

  private resolveCoverSpec(id: string): NotebookCoverSpec {
    const custom = this._customCovers.find(item => item.id === id);
    if (custom) return customCoverToSpec(custom);
    if (this._cover.id === id) return this._cover;
    return getNotebookCoverById(id);
  }

  private async loadCustomCovers(): Promise<void> {
    const list = await getCustomCovers();
    if (this._destroyed) return;
    const merged = new Map<string, CustomNotebookCover>();
    for (const item of this._customCovers) merged.set(item.id, item);
    for (const item of list) {
      if (!merged.has(item.id)) merged.set(item.id, item);
    }
    this._customCovers = Array.from(merged.values()).sort((a, b) => b.createdAt - a.createdAt);
    const matched = this._customCovers.find(item => item.id === this._cover.id);
    if (matched) {
      this._cover = customCoverToSpec(matched);
    }
    this.refreshCustomCoversSection();
    this.syncControls();
  }

  private renderCustomCoversMarkup(): string {
    const fa = isFa();
    const isLand = this._orientation === 'landscape';

    if (this._customCovers.length === 0) {
      return `
        <button type="button"
                class="nb-pdf-empty-card nb-custom-cover-empty ${this._importingCover ? 'is-busy' : ''}"
                id="nb-custom-cover-dropzone"
                data-nb-custom-cover-add
                ${this._importingCover ? 'disabled' : ''}>
          <span class="nb-custom-cover-emblem" aria-hidden="true">
            ${getIconSvg('imagePlus', 22, 1.85)}
          </span>
          <span class="nb-pdf-empty-copy">
            <span class="nb-pdf-empty-title">${fa ? 'افزودن تصویر دلخواه به‌عنوان کاور دفترچه' : 'Add your own image as a notebook cover'}</span>
            <span class="nb-pdf-empty-sub">${fa ? 'تصویر را اینجا رها کنید یا کلیک کنید (PNG، JPG، WebP)' : 'Drop an image here or click to browse (PNG, JPG, WebP).'}</span>
          </span>
          <span class="nb-pdf-empty-cta">
            ${getIconSvg('plus', 13, 2.2)}
            <span>${this._importingCover
              ? (fa ? 'در حال افزودن…' : 'Uploading…')
              : (fa ? 'انتخاب تصویر' : 'Choose Image')}</span>
          </span>
        </button>
      `;
    }

    return `
      <div class="nb-cover-grid nb-pdf-template-grid" id="nb-custom-cover-dropzone">
        ${this._customCovers.map(cov => {
          const spec = customCoverToSpec(cov);
          const selected = this._cover.id === cov.id;
          const isRenaming = this._renamingCoverId === cov.id;
          return `
            <div class="nb-pdf-tpl-item ${selected ? 'is-selected' : ''} ${isRenaming ? 'is-renaming' : ''}" data-nb-custom-cover-item="${escapeAttr(cov.id)}">
              <div class="nb-pdf-tpl-actions">
                <button type="button"
                        class="nb-pdf-tpl-action"
                        data-nb-custom-cover-rename="${escapeAttr(cov.id)}"
                        title="${fa ? 'تغییر نام' : 'Rename'}"
                        aria-label="${fa ? `تغییر نام ${escapeAttr(cov.name)}` : `Rename ${escapeAttr(cov.name)}`}">
                  ${getIconSvg('edit', 11, 2)}
                </button>
                <button type="button"
                        class="nb-pdf-tpl-action is-danger"
                        data-nb-custom-cover-delete="${escapeAttr(cov.id)}"
                        title="${fa ? 'حذف کاور' : 'Delete cover'}"
                        aria-label="${fa ? `حذف ${escapeAttr(cov.name)}` : `Delete ${escapeAttr(cov.name)}`}">
                  ${getIconSvg('trash', 11, 2)}
                </button>
              </div>
              <button type="button"
                      class="nb-cover-tile nb-pdf-tpl-btn ${selected ? 'is-selected' : ''}"
                      data-nb-cover="${escapeAttr(cov.id)}"
                      data-nb-custom-cover="${escapeAttr(cov.id)}"
                      aria-pressed="${selected}"
                      title="${escapeAttr(cov.name)}"
                      aria-label="${escapeAttr(cov.name)}">
                <span class="nb-cover-frame">
                  ${renderNotebookCoverSvg(spec, { landscape: isLand, compact: true })}
                </span>
                ${isRenaming ? '' : `<span class="nb-cover-label nb-pdf-label" title="${escapeAttr(cov.name)}">${escapeAttr(cov.name)}</span>`}
              </button>
              ${isRenaming ? `
                <input type="text"
                       class="nb-pdf-rename-input"
                       dir="auto"
                       data-nb-custom-cover-rename-input="${escapeAttr(cov.id)}"
                       value="${escapeAttr(cov.name)}"
                       maxlength="48"
                       aria-label="${fa ? 'نام جدید کاور' : 'New cover name'}" />
              ` : ''}
            </div>
          `;
        }).join('')}

        <button type="button"
                class="nb-cover-tile nb-pdf-add-tile ${this._importingCover ? 'is-busy' : ''}"
                data-nb-custom-cover-add
                ${this._importingCover ? 'disabled' : ''}
                aria-label="${fa ? 'افزودن کاور سفارشی' : 'Add custom cover'}">
          <span class="nb-cover-frame nb-pdf-add-frame">
            <span class="nb-pdf-add-sheet" aria-hidden="true">
              <span class="nb-pdf-add-plus">${getIconSvg('imagePlus', 17, 2)}</span>
            </span>
          </span>
          <span class="nb-cover-label">${this._importingCover ? (fa ? 'در حال افزودن…' : 'Uploading…') : (fa ? 'افزودن تصویر' : 'Add Image')}</span>
        </button>
      </div>
    `;
  }

  private refreshCustomCoversSection(): void {
    const body = this._container.querySelector<HTMLElement>('#nb-custom-covers-body');
    if (body) {
      body.innerHTML = this.renderCustomCoversMarkup();
      this.bindCustomCoverEvents();
    }
    const countEl = this._container.querySelector<HTMLElement>('#nb-custom-cover-count');
    if (countEl) {
      if (this._customCovers.length > 0) {
        countEl.textContent = `· ${this._customCovers.length}`;
        countEl.hidden = false;
      } else {
        countEl.hidden = true;
      }
    }
    const dropHint = this._container.querySelector<HTMLElement>('#nb-custom-cover-drop-hint');
    if (dropHint) {
      dropHint.hidden = this._customCovers.length === 0;
    }
  }

  private async importCustomCoverFile(file: File): Promise<void> {
    if (this._importingCover) return;
    const fa = isFa();
    this._importingCover = true;
    this.refreshCustomCoversSection();
    try {
      const custom = await createCustomCoverFromImageFile(file);
      await saveCustomCover(custom);
      if (this._destroyed) return;
      this._customCovers = [custom, ...this._customCovers.filter(item => item.id !== custom.id)];
      this._cover = customCoverToSpec(custom);
      this._renamingCoverId = null;
      this.refreshCustomCoversSection();
      this.syncControls();
      showToast(
        fa ? `کاور «${custom.name}» اضافه شد` : `Added custom cover "${custom.name}"`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || (fa ? 'خطا در خواندن فایل تصویر' : 'Could not import cover image');
      showToast(msg, 'error');
    } finally {
      this._importingCover = false;
      if (!this._destroyed) {
        this.refreshCustomCoversSection();
      }
    }
  }

  private bindCustomCoverEvents(): void {
    const body = this._container.querySelector<HTMLElement>('#nb-custom-covers-body');
    if (!body) return;

    body.querySelectorAll<HTMLElement>('[data-nb-custom-cover-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (this._importingCover) return;
        const input = this._container.querySelector<HTMLInputElement>('#nb-custom-cover-input');
        if (input) {
          input.value = '';
          input.click();
        }
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-custom-cover]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.nbCustomCover;
        if (!id) return;
        this._cover = this.resolveCoverSpec(id);
        this.syncControls();
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-custom-cover-rename]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.nbCustomCoverRename;
        if (!id) return;
        this._renamingCoverId = id;
        this.refreshCustomCoversSection();
        const input = this._container.querySelector<HTMLInputElement>(`[data-nb-custom-cover-rename-input="${CSS.escape(id)}"]`);
        if (input) {
          input.focus();
          input.select();
        }
      });
    });

    body.querySelectorAll<HTMLInputElement>('[data-nb-custom-cover-rename-input]').forEach(input => {
      const id = input.dataset.nbCustomCoverRenameInput;
      if (!id) return;
      let committed = false;

      const commit = async () => {
        if (committed) return;
        committed = true;
        const trimmed = input.value.trim();
        this._renamingCoverId = null;
        if (trimmed) {
          const updated = await renameCustomCover(id, trimmed);
          if (updated && !this._destroyed) {
            this._customCovers = this._customCovers.map(c => (c.id === id ? updated : c));
            if (this._cover.id === id) {
              this._cover = customCoverToSpec(updated);
            }
          }
        }
        if (!this._destroyed) {
          this.refreshCustomCoversSection();
          this.syncControls();
        }
      };

      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          void commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          committed = true;
          this._renamingCoverId = null;
          this.refreshCustomCoversSection();
        }
      });
      input.addEventListener('blur', () => {
        void commit();
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-custom-cover-delete]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.nbCustomCoverDelete;
        if (!id) return;
        const target = this._customCovers.find(item => item.id === id);
        await deleteCustomCover(id);
        if (this._destroyed) return;
        this._customCovers = this._customCovers.filter(item => item.id !== id);
        if (this._renamingCoverId === id) {
          this._renamingCoverId = null;
        }
        if (this._cover.id === id) {
          this._cover = getDefaultNotebookCover();
        }
        this.refreshCustomCoversSection();
        this.syncControls();
        if (target) {
          showToast(
            isFa() ? `کاور «${target.name}» حذف شد` : `Removed cover "${target.name}"`,
            'info'
          );
        }
      });
    });
  }

  private getActivePdfTemplate(): CustomPdfTemplate | null {
    if (!this._activePdfTemplateId) return null;
    return this._pdfTemplates.find(tpl => tpl.id === this._activePdfTemplateId) ?? null;
  }

  private async loadPdfTemplates(): Promise<void> {
    const list = await getPdfTemplates();
    if (this._destroyed) return;
    this._pdfTemplates = list;
    if (this._activePdfTemplateId) {
      const matched = list.find(item => item.id === this._activePdfTemplateId);
      if (matched) {
        this._activePdfTemplateName = matched.name;
        this._activePdfTemplateBytes = matched.pdfBytes;
      }
    }
    this.refreshPdfTemplatesSection();
    this.syncControls();
    this.paint();
  }

  private renderPdfTemplatesMarkup(): string {
    const fa = isFa();

    if (this._pdfTemplates.length === 0) {
      return `
        <button type="button"
                class="nb-pdf-empty-card ${this._importingPdf ? 'is-busy' : ''}"
                id="nb-pdf-dropzone"
                data-nb-pdf-add
                ${this._importingPdf ? 'disabled' : ''}>
          <span class="nb-pdf-empty-emblem" aria-hidden="true">
            <span class="nb-pdf-sheet-back"></span>
            <span class="nb-pdf-sheet-front">
              <span class="nb-pdf-sheet-fold"></span>
              <span class="nb-pdf-sheet-lines">
                <span></span>
                <span></span>
                <span></span>
              </span>
            </span>
            <span class="nb-pdf-sheet-badge">${getIconSvg('plus', 10, 2.6)}</span>
          </span>
          <span class="nb-pdf-empty-copy">
            <span class="nb-pdf-empty-title">${fa ? 'افزودن فایل PDF به‌عنوان قالب صفحه' : 'Add a PDF as a page template'}</span>
            <span class="nb-pdf-empty-sub">${fa ? 'فایل را اینجا رها کنید یا کلیک کنید — اندازه و طرح صفحه اصلی دقیقاً حفظ می‌شود.' : 'Drop a PDF here or click to browse — preserves exact original page size.'}</span>
          </span>
          <span class="nb-pdf-empty-cta">
            ${getIconSvg('plus', 13, 2.2)}
            <span>${this._importingPdf
              ? (fa ? 'در حال افزودن…' : 'Importing…')
              : (fa ? 'انتخاب PDF' : 'Choose PDF')}</span>
          </span>
        </button>
      `;
    }

    return `
      <div class="nb-cover-grid nb-pdf-template-grid" id="nb-pdf-dropzone">
        ${this._pdfTemplates.map(tpl => {
          const selected = this._activePdfTemplateId === tpl.id;
          const isRenaming = this._renamingTemplateId === tpl.id;
          const isLandscape = tpl.width > tpl.height;
          const dimHint = `${tpl.width}×${tpl.height} pt`;
          return `
            <div class="nb-pdf-tpl-item ${selected ? 'is-selected' : ''} ${isRenaming ? 'is-renaming' : ''}" data-nb-pdf-item="${escapeAttr(tpl.id)}">
              <div class="nb-pdf-tpl-actions">
                <button type="button"
                        class="nb-pdf-tpl-action"
                        data-nb-pdf-rename="${escapeAttr(tpl.id)}"
                        title="${fa ? 'تغییر نام' : 'Rename'}"
                        aria-label="${fa ? `تغییر نام ${escapeAttr(tpl.name)}` : `Rename ${escapeAttr(tpl.name)}`}">
                  ${getIconSvg('edit', 11, 2)}
                </button>
                <button type="button"
                        class="nb-pdf-tpl-action is-danger"
                        data-nb-pdf-delete="${escapeAttr(tpl.id)}"
                        title="${fa ? 'حذف قالب' : 'Delete template'}"
                        aria-label="${fa ? `حذف ${escapeAttr(tpl.name)}` : `Delete ${escapeAttr(tpl.name)}`}">
                  ${getIconSvg('trash', 11, 2)}
                </button>
              </div>
              <button type="button"
                      class="nb-cover-tile nb-paper-tile nb-pdf-tpl-btn ${selected ? 'is-selected' : ''}"
                      data-nb-pdf-tpl="${escapeAttr(tpl.id)}"
                      aria-pressed="${selected}"
                      title="${escapeAttr(`${tpl.name} · ${dimHint}`)}"
                      aria-label="${escapeAttr(tpl.name)}">
                <span class="nb-cover-frame nb-paper-frame nb-pdf-frame ${isLandscape ? 'is-landscape' : ''}">
                  ${tpl.thumbnailDataUrl
                    ? `<img class="nb-pdf-thumb-img" src="${tpl.thumbnailDataUrl}" alt="" loading="lazy" />`
                    : `<span class="nb-pdf-thumb-fallback" aria-hidden="true">${getIconSvg('fileText', 22, 1.6)}</span>`
                  }
                  ${tpl.pageCount > 1
                    ? `<span class="nb-pdf-pages-tag" title="${fa ? `${tpl.pageCount} صفحه` : `${tpl.pageCount} pages`}">${tpl.pageCount}p</span>`
                    : ''
                  }
                </span>
                ${isRenaming ? '' : `<span class="nb-cover-label nb-pdf-label" title="${escapeAttr(tpl.name)}">${escapeAttr(tpl.name)}</span>`}
              </button>
              ${isRenaming ? `
                <input type="text"
                       class="nb-pdf-rename-input"
                       dir="auto"
                       data-nb-pdf-rename-input="${escapeAttr(tpl.id)}"
                       value="${escapeAttr(tpl.name)}"
                       maxlength="64"
                       aria-label="${fa ? 'نام جدید قالب' : 'New template name'}" />
              ` : ''}
            </div>
          `;
        }).join('')}

        <button type="button"
                class="nb-cover-tile nb-pdf-add-tile ${this._importingPdf ? 'is-busy' : ''}"
                data-nb-pdf-add
                ${this._importingPdf ? 'disabled' : ''}
                aria-label="${fa ? 'افزودن قالب PDF' : 'Add PDF template'}">
          <span class="nb-cover-frame nb-pdf-add-frame">
            <span class="nb-pdf-add-sheet" aria-hidden="true">
              <span class="nb-pdf-add-plus">${getIconSvg('plus', 17, 2.2)}</span>
            </span>
          </span>
          <span class="nb-cover-label">${this._importingPdf ? (fa ? 'در حال افزودن…' : 'Importing…') : (fa ? 'افزودن PDF' : 'Add PDF')}</span>
        </button>
      </div>
    `;
  }

  private refreshPdfTemplatesSection(): void {
    const body = this._container.querySelector<HTMLElement>('#nb-pdf-templates-body');
    if (body) {
      body.innerHTML = this.renderPdfTemplatesMarkup();
      this.bindPdfTemplateEvents();
    }
    const countEl = this._container.querySelector<HTMLElement>('#nb-pdf-count');
    if (countEl) {
      if (this._pdfTemplates.length > 0) {
        countEl.textContent = `· ${this._pdfTemplates.length}`;
        countEl.hidden = false;
      } else {
        countEl.hidden = true;
      }
    }
    const dropHint = this._container.querySelector<HTMLElement>('#nb-pdf-drop-hint');
    if (dropHint) {
      dropHint.hidden = this._pdfTemplates.length === 0;
    }
  }

  private selectPdfTemplate(tpl: CustomPdfTemplate): void {
    this._activePdfTemplateId = tpl.id;
    this._activePdfTemplateName = tpl.name;
    this._activePdfTemplateBytes = tpl.pdfBytes;
    this._activeTemplateId = null;
    this._renamingTemplateId = null;

    // Auto-align orientation to the template's natural aspect ratio
    const naturalOrientation: NotebookOrientation = tpl.width > tpl.height ? 'landscape' : 'portrait';
    if (this._orientation !== naturalOrientation) {
      this._orientation = naturalOrientation;
      this.refreshCoverPreviews();
    }

    this.refreshPdfTemplatesSection();
    this.syncControls();
    this.paint();
  }

  private clearPdfTemplateSelection(): void {
    this._activePdfTemplateId = null;
    this._activePdfTemplateName = undefined;
    this._activePdfTemplateBytes = null;
    this._activeTemplateId = findMatchingPaperTemplate(this._paper)?.id ?? null;
    this.refreshPdfTemplatesSection();
    this.syncControls();
    this.paint();
  }

  private async importPdfTemplateBytes(filename: string, bytes: Uint8Array): Promise<void> {
    if (this._importingPdf) return;
    const fa = isFa();
    this._importingPdf = true;
    this.refreshPdfTemplatesSection();
    try {
      const tpl = await createPdfTemplateFromBytes(filename, bytes);
      await savePdfTemplate(tpl);
      if (this._destroyed) return;
      this._pdfTemplates = [tpl, ...this._pdfTemplates.filter(item => item.id !== tpl.id)];
      this.selectPdfTemplate(tpl);
      showToast(
        fa ? `قالب «${tpl.name}» اضافه شد` : `Added PDF template "${tpl.name}"`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || (fa ? 'خطا در خواندن فایل PDF' : 'Could not import PDF template');
      showToast(msg, 'error');
    } finally {
      this._importingPdf = false;
      if (!this._destroyed) {
        this.refreshPdfTemplatesSection();
      }
    }
  }

  private async triggerImportPdfPicker(): Promise<void> {
    if (this._importingPdf) return;
    if (isDesktop()) {
      const picked = await nativeOpenPdfDialog();
      if (picked) {
        await this.importPdfTemplateBytes(picked.path, picked.bytes);
      }
      return;
    }
    const input = this._container.querySelector<HTMLInputElement>('#nb-pdf-template-input');
    if (input) {
      input.value = '';
      input.click();
    }
  }

  private bindPdfTemplateEvents(): void {
    const body = this._container.querySelector<HTMLElement>('#nb-pdf-templates-body');
    if (!body) return;

    body.querySelectorAll<HTMLElement>('[data-nb-pdf-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        void this.triggerImportPdfPicker();
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-pdf-tpl]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.nbPdfTpl;
        const tpl = this._pdfTemplates.find(item => item.id === id);
        if (tpl) this.selectPdfTemplate(tpl);
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-pdf-rename]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.nbPdfRename;
        if (!id) return;
        this._renamingTemplateId = id;
        this.refreshPdfTemplatesSection();
        const input = this._container.querySelector<HTMLInputElement>(`[data-nb-pdf-rename-input="${CSS.escape(id)}"]`);
        if (input) {
          input.focus();
          input.select();
        }
      });
    });

    body.querySelectorAll<HTMLInputElement>('[data-nb-pdf-rename-input]').forEach(input => {
      const id = input.dataset.nbPdfRenameInput;
      if (!id) return;
      let committed = false;

      const commit = async () => {
        if (committed) return;
        committed = true;
        const trimmed = input.value.trim();
        this._renamingTemplateId = null;
        if (trimmed) {
          const updated = await renamePdfTemplate(id, trimmed);
          if (updated && !this._destroyed) {
            this._pdfTemplates = this._pdfTemplates.map(t => (t.id === id ? updated : t));
            if (this._activePdfTemplateId === id) {
              this._activePdfTemplateName = updated.name;
            }
          }
        }
        if (!this._destroyed) {
          this.refreshPdfTemplatesSection();
          this.syncControls();
        }
      };

      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          void commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          committed = true;
          this._renamingTemplateId = null;
          this.refreshPdfTemplatesSection();
        }
      });
      input.addEventListener('blur', () => {
        void commit();
      });
    });

    body.querySelectorAll<HTMLElement>('[data-nb-pdf-delete]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.nbPdfDelete;
        if (!id) return;
        const target = this._pdfTemplates.find(item => item.id === id);
        await deletePdfTemplate(id);
        if (this._destroyed) return;
        this._pdfTemplates = this._pdfTemplates.filter(item => item.id !== id);
        if (this._renamingTemplateId === id) {
          this._renamingTemplateId = null;
        }
        if (this._activePdfTemplateId === id) {
          this.clearPdfTemplateSelection();
        } else {
          this.refreshPdfTemplatesSection();
          this.syncControls();
        }
        if (target) {
          showToast(
            isFa() ? `قالب «${target.name}» حذف شد` : `Removed template "${target.name}"`,
            'info'
          );
        }
      });
    });
  }

  private getPaperLabel(): string {
    if (this._activePdfTemplateId) {
      const tpl = this.getActivePdfTemplate();
      return tpl?.name || this._activePdfTemplateName || (isFa() ? 'قالب PDF' : 'PDF Template');
    }
    const fa = isFa();
    if (this._activeTemplateId) {
      const tpl = PAPER_TEMPLATES.find(item => item.id === this._activeTemplateId);
      if (tpl) return fa ? tpl.labelFa : tpl.label;
    }
    const matched = findMatchingPaperTemplate(this._paper);
    if (matched) return fa ? matched.labelFa : matched.label;
    return t(`notebook.patterns.${this._paper.pattern}`);
  }

  private paint(): void {
    const railCanvas = this._container.querySelector<HTMLCanvasElement>('#nb-preview');
    const railPdfImg = this._container.querySelector<HTMLImageElement>('#nb-rail-pdf-preview');
    const railPdfFallback = this._container.querySelector<HTMLElement>('#nb-rail-pdf-fallback');
    const activePdf = this.getActivePdfTemplate();

    if (this._activePdfTemplateId) {
      if (railCanvas) railCanvas.hidden = true;
      if (activePdf?.thumbnailDataUrl && railPdfImg) {
        railPdfImg.src = activePdf.thumbnailDataUrl;
        railPdfImg.hidden = false;
        if (railPdfFallback) railPdfFallback.hidden = true;
      } else {
        if (railPdfImg) railPdfImg.hidden = true;
        if (railPdfFallback) railPdfFallback.hidden = false;
      }
    } else {
      if (railPdfImg) railPdfImg.hidden = true;
      if (railPdfFallback) railPdfFallback.hidden = true;
      if (railCanvas) {
        railCanvas.hidden = false;
        drawPaperPreview(railCanvas, this._paper, this._pageSize, this._orientation);
      }
    }

    if (this._activeTab === 'paper') {
      this.paintPaperGalleryThumbnails();
    }
  }

  /** Paints every paper template tile using the active paper tone, size, and orientation. */
  private paintPaperGalleryThumbnails(): void {
    const tone = getPaperToneById(this._paperTone);
    this._container.querySelectorAll<HTMLCanvasElement>('[data-nb-tpl-canvas]').forEach(canvas => {
      const tplId = canvas.dataset.nbTplCanvas;
      const tpl = PAPER_TEMPLATES.find(item => item.id === tplId);
      if (!tpl) return;
      const style = paperStyleForTemplate(tpl, tone);
      drawPaperPreview(canvas, style, this._pageSize, this._orientation);
    });
  }

  private refreshCoverPreviews(): void {
    const lang: 'en' | 'fa' = isFa() ? 'fa' : 'en';
    const isLand = this._orientation === 'landscape';

    const railArt = this._container.querySelector<HTMLElement>('#nb-rail-cover-art');
    if (railArt) {
      railArt.innerHTML = renderNotebookCoverSvg(this.selectedCover(), { landscape: isLand, compact: true });
    }
    const railName = this._container.querySelector<HTMLElement>('#nb-rail-cover-name');
    if (railName) {
      railName.textContent = getCoverDisplayName(this._cover, lang);
    }

    this._container.querySelectorAll<HTMLElement>('[data-nb-cover]').forEach(btn => {
      const id = btn.dataset.nbCover || 'none';
      const active = id === this._cover.id;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', String(active));
      const frame = btn.querySelector<HTMLElement>('.nb-cover-frame');
      if (frame) {
        const cov = this.resolveCoverSpec(id);
        frame.innerHTML = renderNotebookCoverSvg(this.orientCover(cov), { landscape: isLand, compact: true });
      }
    });
  }

  /** Synchronizes all UI states in place without flashing or rebuilding the modal DOM. */
  private syncControls(): void {
    const p = this._paper;
    const fa = isFa();
    const hasPdfTemplate = Boolean(this._activePdfTemplateId);
    const q = <T extends HTMLElement>(sel: string) => this._container.querySelector<T>(sel);

    // Tabs (Cover / Paper)
    this._container.querySelectorAll<HTMLElement>('[data-nb-tab]').forEach(btn => {
      const active = btn.dataset.nbTab === this._activeTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const coverPane = q('#nb-pane-cover');
    const paperPane = q('#nb-pane-paper');
    if (coverPane) coverPane.hidden = this._activeTab !== 'cover';
    if (paperPane) paperPane.hidden = this._activeTab !== 'paper';

    const activeTpl = this.getActivePdfTemplate();
    const sizeWrap = q('#nb-size-wrap');
    if (sizeWrap) sizeWrap.hidden = hasPdfTemplate;
    const toneWrap = q('#nb-tone-wrap');
    if (toneWrap) toneWrap.hidden = this._activeTab !== 'paper' || hasPdfTemplate;
    const orientGroup = q('#nb-orient-group');
    if (orientGroup) orientGroup.hidden = hasPdfTemplate;

    const nativeInfo = q('#nb-pdf-native-info');
    const nativeText = q('#nb-pdf-native-text');
    if (nativeInfo) nativeInfo.hidden = !hasPdfTemplate;
    if (hasPdfTemplate && nativeText) {
      if (activeTpl) {
        nativeText.textContent = fa
          ? `اندازه اصلی PDF · ${activeTpl.width}×${activeTpl.height} pt`
          : `Original PDF · ${activeTpl.width}×${activeTpl.height} pt`;
      } else {
        nativeText.textContent = fa ? 'اندازه اصلی PDF' : 'Original PDF size';
      }
    }

    const toneSelect = q<HTMLSelectElement>('#nb-paper-tone');
    if (toneSelect && toneSelect.value !== this._paperTone) {
      toneSelect.value = this._paperTone;
    }

    // Orientation buttons
    this._container.querySelectorAll<HTMLElement>('[data-nb-orientation]').forEach(btn => {
      const active = btn.dataset.nbOrientation === this._orientation;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const lettering = q('#nb-lettering');
    if (lettering) lettering.hidden = !hasNotebookCover(this._cover);
    // Cover highlight & SVG sync
    const lang: 'en' | 'fa' = fa ? 'fa' : 'en';
    this._container.querySelectorAll<HTMLElement>('[data-nb-cover]').forEach(btn => {
      const active = btn.dataset.nbCover === this._cover.id;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    this._container.querySelectorAll<HTMLElement>('[data-nb-custom-cover-item]').forEach(item => {
      item.classList.toggle('is-selected', item.dataset.nbCustomCoverItem === this._cover.id);
    });
    const railArt = q('#nb-rail-cover-art');
    if (railArt) {
      railArt.innerHTML = renderNotebookCoverSvg(this.selectedCover(), {
        landscape: this._orientation === 'landscape',
        compact: true
      });
    }
    const railCoverName = q('#nb-rail-cover-name');
    if (railCoverName) railCoverName.textContent = getCoverDisplayName(this._cover, lang);
    const railPaperName = q('#nb-rail-paper-name');
    if (railPaperName) railPaperName.textContent = this.getPaperLabel();

    // Paper template tiles
    this._container.querySelectorAll<HTMLElement>('[data-nb-paper-tpl]').forEach(btn => {
      const active = !hasPdfTemplate && btn.dataset.nbPaperTpl === this._activeTemplateId;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Active PDF template banner vs procedural customization controls
    const pdfBanner = q('#nb-pdf-active-banner');
    const pdfBannerText = q('#nb-pdf-active-text');
    const proceduralControls = q('#nb-procedural-controls');
    if (pdfBanner) pdfBanner.hidden = !hasPdfTemplate;
    if (proceduralControls) proceduralControls.hidden = hasPdfTemplate;
    if (hasPdfTemplate && pdfBannerText) {
      const activeTpl = this.getActivePdfTemplate();
      const tplName = activeTpl?.name || this._activePdfTemplateName || (fa ? 'قالب PDF' : 'PDF Template');
      const pagesMeta = activeTpl && activeTpl.pageCount > 1
        ? (fa ? ` · ${activeTpl.pageCount} صفحه` : ` · ${activeTpl.pageCount} pages`)
        : '';
      pdfBannerText.textContent = fa
        ? `قالب فعال PDF: ${tplName}${pagesMeta}`
        : `Active PDF template: ${tplName}${pagesMeta}`;
    }

    // Paper patterns in Customize section
    this._container.querySelectorAll<HTMLElement>('[data-nb-pattern]').forEach(btn => {
      const active = !hasPdfTemplate && btn.dataset.nbPattern === p.pattern;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const isBlank = p.pattern === 'blank';
    const spacingField = q('#nb-spacing-field');
    if (spacingField) spacingField.hidden = isBlank;

    const ruleColorField = q('#nb-rule-color-field');
    if (ruleColorField) ruleColorField.hidden = isBlank;

    const marginField = q('#nb-margin-field');
    if (marginField) marginField.hidden = p.pattern !== 'lined';

    const spacingInput = q<HTMLInputElement>('#nb-spacing');
    if (spacingInput) {
      if (document.activeElement !== spacingInput && spacingInput.dataset.dragging !== '1') {
        spacingInput.value = String(p.spacing);
      }
      const spPct = Math.max(0, Math.min(100, ((p.spacing - SPACING_MIN) / (SPACING_MAX - SPACING_MIN)) * 100));
      spacingInput.style.setProperty('--slider-pct', `${spPct}%`);
    }
    const pagesInput = q<HTMLInputElement>('#nb-pages');
    if (pagesInput) {
      const pgPct = Math.max(0, Math.min(100, ((this._pageCount - 1) / 19) * 100));
      pagesInput.style.setProperty('--slider-pct', `${pgPct}%`);
    }
    const spacingOut = q('#nb-spacing-out');
    if (spacingOut) spacingOut.textContent = `${p.spacing}pt`;

    const paperColorInput = q<HTMLInputElement>('#nb-paper-color');
    if (paperColorInput && document.activeElement !== paperColorInput) {
      paperColorInput.value = p.paperColor;
    }
    const paperOut = q('#nb-paper-out');
    if (paperOut) paperOut.textContent = p.paperColor;

    const lineColorInput = q<HTMLInputElement>('#nb-line-color');
    if (lineColorInput && document.activeElement !== lineColorInput) {
      lineColorInput.value = p.lineColor;
    }
    const lineOut = q('#nb-line-out');
    if (lineOut) lineOut.textContent = p.lineColor;

    const marginInput = q<HTMLInputElement>('#nb-margin');
    if (marginInput) marginInput.checked = Boolean(p.margin);

    const pageSizeSelect = q<HTMLSelectElement>('#nb-page-size');
    if (pageSizeSelect && pageSizeSelect.value !== this._pageSize) {
      pageSizeSelect.value = this._pageSize;
    }

    const caption = q('#nb-preview-caption');
    if (caption) {
      if (hasPdfTemplate) {
        const activePdf = this.getActivePdfTemplate();
        caption.innerHTML = activePdf
          ? `${fa ? 'اندازه اصلی PDF' : 'Original PDF'} &middot; ${activePdf.width}&times;${activePdf.height} pt`
          : (fa ? 'اندازه اصلی PDF' : 'Original PDF');
      } else {
        const dims = resolveNotebookPageDimensions(this._pageSize, this._orientation);
        const sz = PAGE_SIZES[this._pageSize];
        caption.innerHTML = `${sz.label} &middot; ${dims.width}&times;${dims.height} pt`;
      }
    }
  }

  private updatePaper(patch: Partial<PaperStyle>, explicitTemplateId?: string | null): void {
    const wasPdf = Boolean(this._activePdfTemplateId);
    this._activePdfTemplateId = null;
    this._activePdfTemplateName = undefined;
    this._activePdfTemplateBytes = null;
    this._paper = { ...this._paper, ...patch };
    if (patch.paperColor) {
      this._paperTone = inferPaperToneId(this._paper.paperColor);
    }
    if (explicitTemplateId !== undefined) {
      this._activeTemplateId = explicitTemplateId;
    } else {
      this._activeTemplateId = findMatchingPaperTemplate(this._paper)?.id ?? null;
    }
    if (wasPdf) {
      this.refreshPdfTemplatesSection();
    }
    this.syncControls();
    this.paint();
  }

  private close(): void {
    this.destroy();
    this._opts.onClose?.();
  }

  // Keep the draft independent of the selected catalog entry, including while
  // switching covers or loading custom images asynchronously.
  private orientCover(cover: NotebookCoverSpec): NotebookCoverSpec {
    if (!hasNotebookCover(cover) || cover.pattern === 'custom-image') return cover;
    return { ...cover, spineSide: this._rightSpine ? 'right' : 'left' };
  }

  private selectedCover(): NotebookCoverSpec {
    const cover = { ...this.orientCover(this._cover) };
    const text = this._inscription.text.trim();
    if ((text || this._inscription.symbol) && hasNotebookCover(cover)) cover.inscription = { ...this._inscription, text };
    else delete cover.inscription;
    return cover;
  }

  private bindInscription(): void {
    const q = <T extends HTMLElement>(id: string) => this._container.querySelector<T>(id)!;
    const input = q<HTMLInputElement>('#nb-cover-text');
    const clear = q<HTMLButtonElement>('#nb-clear-text');
    const options = q('#nb-lettering-options');
    const position = q<HTMLSelectElement>('#nb-text-position');
    const size = q<HTMLSelectElement>('#nb-text-size');
    const color = q<HTMLInputElement>('#nb-text-color');
    const backdrop = q<HTMLInputElement>('#nb-text-backdrop');
    const draft = this._inscription;
    position.value = draft.position;
    size.value = draft.size;
    color.value = draft.color;
    backdrop.checked = draft.backdrop;

    const update = () => {
      draft.text = input.value;
      draft.size = size.value as CoverInscription['size'];
      draft.position = position.value as CoverInscription['position'];
      draft.color = color.value;
      draft.backdrop = backdrop.checked;
      options.hidden = !draft.text.trim() && !draft.symbol;
      color.closest('label')!.hidden = !draft.text.trim() && draft.symbol?.kind === 'emoji';
      clear.hidden = !draft.text;
      // Only repaint the lettering, keeping any large custom image intact.
      const svg = q<HTMLElement>('#nb-rail-cover-art').querySelector('svg');
      const layer = svg?.querySelector('[data-cover-inscription]');
      if (svg && layer) {
        const { width, height } = svg.viewBox.baseVal;
        layer.innerHTML = inscriptionSvg(draft, width, height, this._rightSpine && this._cover.pattern !== 'custom-image');
      }
    };
    q('#nb-lettering').addEventListener('input', update);
    input.addEventListener('keydown', e => e.stopPropagation());
    clear.addEventListener('click', () => {
      input.value = '';
      update();
      input.focus();
    });
    bindCoverSymbolPicker(q('#notebook-overlay'), draft.symbol, symbol => {
      if (symbol) draft.symbol = symbol;
      else delete draft.symbol;
      update();
    });
    update();
  }

  private bind(): void {
    this.bindInscription();
    const q = <T extends HTMLElement>(sel: string) => this._container.querySelector<T>(sel);

    q('#nb-close')?.addEventListener('click', () => this.close());
    q('#nb-cancel')?.addEventListener('click', () => this.close());
    q('#notebook-overlay')?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).id === 'notebook-overlay') this.close();
    });

    this._onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (this._renamingCoverId) {
          e.preventDefault();
          this._renamingCoverId = null;
          this.refreshCustomCoversSection();
          return;
        }
        if (this._renamingTemplateId) {
          e.preventDefault();
          this._renamingTemplateId = null;
          this.refreshPdfTemplatesSection();
          return;
        }
        e.preventDefault();
        this.close();
      }
    };
    window.addEventListener('keydown', this._onKeyDown);

    // Custom Cover Image upload + drag-and-drop
    const coverInput = q<HTMLInputElement>('#nb-custom-cover-input');
    coverInput?.addEventListener('change', async () => {
      const file = coverInput.files?.[0];
      coverInput.value = '';
      if (!file) return;
      await this.importCustomCoverFile(file);
    });
    const customCoverSection = q('#nb-custom-cover-section');
    if (customCoverSection) {
      customCoverSection.addEventListener('dragover', (e) => {
        e.preventDefault();
        customCoverSection.classList.add('is-drag-over');
      });
      customCoverSection.addEventListener('dragleave', (e) => {
        if (!customCoverSection.contains(e.relatedTarget as Node | null)) {
          customCoverSection.classList.remove('is-drag-over');
        }
      });
      customCoverSection.addEventListener('drop', async (e) => {
        e.preventDefault();
        customCoverSection.classList.remove('is-drag-over');
        const file = Array.from(e.dataTransfer?.files ?? []).find(
          f => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(f.name)
        );
        if (!file) {
          showToast(isFa() ? 'لطفاً یک فایل تصویر انتخاب کنید' : 'Please drop an image file', 'error');
          return;
        }
        await this.importCustomCoverFile(file);
      });
    }
    this.bindCustomCoverEvents();

    // Custom PDF Templates drag-and-drop + clear
    q('#nb-pdf-clear-btn')?.addEventListener('click', () => {
      this.clearPdfTemplateSelection();
    });
    const pdfInput = q<HTMLInputElement>('#nb-pdf-template-input');
    pdfInput?.addEventListener('change', async () => {
      const file = pdfInput.files?.[0];
      pdfInput.value = '';
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      await this.importPdfTemplateBytes(file.name, bytes);
    });
    const pdfSection = q('#nb-pdf-section');
    if (pdfSection) {
      pdfSection.addEventListener('dragover', (e) => {
        e.preventDefault();
        pdfSection.classList.add('is-drag-over');
      });
      pdfSection.addEventListener('dragleave', (e) => {
        if (!pdfSection.contains(e.relatedTarget as Node | null)) {
          pdfSection.classList.remove('is-drag-over');
        }
      });
      pdfSection.addEventListener('drop', async (e) => {
        e.preventDefault();
        pdfSection.classList.remove('is-drag-over');
        const file = Array.from(e.dataTransfer?.files ?? []).find(
          f => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
        );
        if (!file) {
          showToast(isFa() ? 'لطفاً یک فایل PDF انتخاب کنید' : 'Please drop a PDF file', 'error');
          return;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        await this.importPdfTemplateBytes(file.name, bytes);
      });
    }
    this.bindPdfTemplateEvents();

    // Title input
    const titleInput = q<HTMLInputElement>('#nb-title');
    titleInput?.addEventListener('input', () => {
      this._title = titleInput.value;
    });
    titleInput?.addEventListener('keydown', (e) => {
      e.stopPropagation();
    });

    // Rail tab switcher (Cover <-> Paper)
    this._container.querySelectorAll<HTMLElement>('[data-nb-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.nbTab as 'cover' | 'paper';
        if (nextTab === 'cover' || nextTab === 'paper') {
          this._activeTab = nextTab;
          this.syncControls();
          this.paint();
        }
      });
    });

    const flip = this._container.querySelector<HTMLInputElement>('#nb-flip-cover');
    flip?.addEventListener('change', () => {
      this._rightSpine = flip.checked !== isFa();
      this.refreshCoverPreviews();
    });

    // Collapsible sections (Cover & Paper galleries + Customize)
    this._container.querySelectorAll<HTMLElement>('[data-nb-toggle-section]').forEach(btn => {
      btn.addEventListener('click', () => {
        const secId = btn.dataset.nbToggleSection;
        if (!secId) return;
        const body = this._container.querySelector<HTMLElement>(`[data-nb-section-body="${secId}"]`);
        if (!body) return;
        const expanded = btn.getAttribute('aria-expanded') !== 'false';
        btn.setAttribute('aria-expanded', String(!expanded));
        body.hidden = expanded;
        const chev = btn.querySelector('.nb-section-chevron');
        if (chev) chev.textContent = expanded ? '▸' : '▾';
        if (!expanded && secId.startsWith('paper-')) {
          this.paintPaperGalleryThumbnails();
        }
      });
    });

    // Built-in cover tile selection
    this._container.querySelectorAll<HTMLElement>('[data-nb-cover]:not([data-nb-custom-cover])').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.nbCover || 'none';
        this._cover = this.resolveCoverSpec(id);
        this.syncControls();
      });
    });

    // Paper template tile selection
    this._container.querySelectorAll<HTMLElement>('[data-nb-paper-tpl]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tplId = btn.dataset.nbPaperTpl;
        const tpl = PAPER_TEMPLATES.find(item => item.id === tplId);
        if (!tpl) return;
        const tone = getPaperToneById(this._paperTone);
        this.updatePaper(paperStyleForTemplate(tpl, tone), tpl.id);
      });
    });

    // Paper tone dropdown (White Paper / Yellow Paper / Warm Paper / Dark Paper)
    q<HTMLSelectElement>('#nb-paper-tone')?.addEventListener('change', (e) => {
      const toneId = (e.target as HTMLSelectElement).value as PaperToneId;
      const tone = getPaperToneById(toneId);
      this._paperTone = tone.id;
      this.updatePaper(
        { paperColor: tone.paperColor, lineColor: tone.lineColor },
        this._activeTemplateId
      );
    });

    // Orientation buttons
    this._container.querySelectorAll<HTMLElement>('[data-nb-orientation]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ori = btn.dataset.nbOrientation as NotebookOrientation;
        if (ori === 'portrait' || ori === 'landscape') {
          this._orientation = ori;
          this.syncControls();
          this.refreshCoverPreviews();
          this.paint();
        }
      });
    });

    // Customize pattern chips
    this._container.querySelectorAll<HTMLElement>('[data-nb-pattern]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.updatePaper({ pattern: btn.dataset.nbPattern as PaperPattern });
      });
    });

    const spacing = q<HTMLInputElement>('#nb-spacing');
    spacing?.addEventListener('input', () => {
      const out = q('#nb-spacing-out');
      if (out) out.textContent = `${spacing.value}pt`;
      this.updatePaper({ spacing: Number(spacing.value) });
    });

    const paperColor = q<HTMLInputElement>('#nb-paper-color');
    paperColor?.addEventListener('input', () => {
      const out = q('#nb-paper-out');
      if (out) out.textContent = paperColor.value;
      this.updatePaper({ paperColor: paperColor.value });
    });

    const lineColor = q<HTMLInputElement>('#nb-line-color');
    lineColor?.addEventListener('input', () => {
      const out = q('#nb-line-out');
      if (out) out.textContent = lineColor.value;
      this.updatePaper({ lineColor: lineColor.value });
    });

    q<HTMLInputElement>('#nb-margin')?.addEventListener('change', (e) => {
      this.updatePaper({ margin: (e.target as HTMLInputElement).checked });
    });

    q<HTMLSelectElement>('#nb-page-size')?.addEventListener('change', (e) => {
      this._pageSize = (e.target as HTMLSelectElement).value as PageSizeName;
      this.syncControls();
      this.paint();
    });

    const pages = q<HTMLInputElement>('#nb-pages');
    pages?.addEventListener('input', () => {
      this._pageCount = Number(pages.value);
      const pgPct = Math.max(0, Math.min(100, ((this._pageCount - 1) / 19) * 100));
      pages.style.setProperty('--slider-pct', `${pgPct}%`);
      const out = q('#nb-pages-out');
      if (out) out.textContent = pages.value;
    });

    const submit = q<HTMLButtonElement>('#nb-submit');
    submit?.addEventListener('click', async () => {
      if (this._busy) return;
      this._busy = true;
      submit.disabled = true;
      try {
        const activePdf = this.getActivePdfTemplate();
        await this._opts.onSubmit({
          title: this._title.trim(),
          cover: this.selectedCover(),
          paper: { ...this._paper },
          pageSize: this._pageSize,
          orientation: this._orientation,
          pageCount: this._pageCount,
          pdfTemplateId: this._activePdfTemplateId,
          pdfTemplateName: this._activePdfTemplateId
            ? (activePdf?.name || this._activePdfTemplateName)
            : undefined,
          pdfTemplateBytes: this._activePdfTemplateId
            ? (activePdf?.pdfBytes ?? this._activePdfTemplateBytes)
            : null
        });
        this.destroy();
      } finally {
        this._busy = false;
      }
    });

    this._onResize = () => this.paint();
    window.addEventListener('resize', this._onResize);
  }
}
