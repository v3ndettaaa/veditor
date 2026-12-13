/**
 * Offline LaTeX Formula Studio Dialog
 *
 * Built on veditor's native `.gn-config-modal-overlay` + `.gn-popover.gn-config-modal-card`
 * design language so fonts, spacing, color pickers, sliders, segmented controls,
 * and footer actions match every other tool modal seamlessly.
 */

import { store } from '../../core/store';
import {
  renderLatexToHtml,
  rasterizeLatexFormula,
  LATEX_SYMBOL_CHIPS,
  LATEX_PRESET_TEMPLATES,
  type LatexSymbolChip,
} from '../../core/latex-renderer';
import { getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import { isDarkReadingTint } from '../../core/reading-tint';
import { resolveEffectiveTheme } from '../theme';

export interface LatexDialogOptions {
  isEdit?: boolean;
  initial?: {
    latex?: string;
    displayMode?: boolean;
    color?: string;
    fontSize?: number;
    backgroundColor?: string;
  };
}

export interface LatexDialogResult {
  latex: string;
  displayMode: boolean;
  color: string;
  fontSize: number;
  backgroundColor: string;
  pngDataUrl: string;
  widthPt: number;
  heightPt: number;
}

const CATEGORIES: ReadonlyArray<{
  id: LatexSymbolChip['category'];
  en: string;
  fa: string;
}> = [
  { id: 'common', en: 'Basic', fa: 'پایه' },
  { id: 'calculus', en: 'Calculus', fa: 'حسابان' },
  { id: 'greek', en: 'Greek', fa: 'یونانی' },
  { id: 'matrix', en: 'Matrices', fa: 'ماتریس' },
  { id: 'relations', en: 'Symbols', fa: 'نمادها' },
];

const INK_SWATCHES: readonly string[] = [
  '#111827',
  '#1d4ed8',
  '#dc2626',
  '#059669',
  '#7c3aed',
  '#d97706',
  '#f8fafc',
];

const BG_SWATCHES: ReadonlyArray<{ value: string; en: string; fa: string; preview: string }> = [
  { value: 'transparent', en: 'Transparent', fa: 'شفاف', preview: 'transparent' },
  { value: 'rgba(255, 255, 255, 0.94)', en: 'White', fa: 'سفید', preview: '#ffffff' },
  { value: 'rgba(254, 249, 195, 0.92)', en: 'Warm', fa: 'کرم', preview: '#fef9c3' },
  { value: 'rgba(15, 23, 42, 0.92)', en: 'Dark', fa: 'تیره', preview: '#0f172a' },
];

function escapeHtmlAttr(str: string): string {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseHexColor(raw: string): string | null {
  const s = (raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toLowerCase();
  }
  return null;
}

function sliderPercent(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
}

function getDefaultInkColor(): string {
  const ts = store.toolSettings;
  if (ts.latexColor) return ts.latexColor;
  return isDarkReadingTint(store.readingTint) ? '#f8fafc' : '#111827';
}

export function openLatexDialog(options: LatexDialogOptions = {}): Promise<LatexDialogResult | null> {
  return new Promise((resolve) => {
    const existing = document.getElementById('latex-studio-backdrop');
    existing?.remove();

    const ts = store.toolSettings;
    let latexValue = options.initial?.latex ?? '';
    let displayMode = options.initial?.displayMode ?? (ts.latexDisplayMode !== false);
    let color = parseHexColor(options.initial?.color || '') || getDefaultInkColor();
    let fontSize = Math.max(12, Math.min(64, Math.round(options.initial?.fontSize ?? ts.latexFontSize ?? 22)));
    let backgroundColor = options.initial?.backgroundColor ?? 'transparent';
    let activeCategory: LatexSymbolChip['category'] = 'common';
    let darkPreviewStage =
      isDarkReadingTint(store.readingTint) ||
      (resolveEffectiveTheme(store.appSettings.theme) === 'dark' &&
        (color.toLowerCase() === '#ffffff' || color.toLowerCase() === '#f8fafc'));
    let isSubmitting = false;
    let settled = false;

    const host = document.createElement('div');
    host.id = 'latex-studio-backdrop';
    document.body.appendChild(host);

    const titleText = options.isEdit
      ? tr('Edit LaTeX Formula', 'ویرایش فرمول LaTeX')
      : tr('Insert LaTeX Formula', 'افزودن فرمول LaTeX');

    const normalizedInkHex = parseHexColor(color) || '#111827';
    const initialBgPickerHex = parseHexColor(backgroundColor) || '#fef9c3';

    host.innerHTML = `
      <div class="gn-config-modal-overlay" id="latex-dialog-overlay">
        <div
          class="gn-popover gn-config-modal-card gn-latex-modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="${escapeHtmlAttr(titleText)}"
        >
          <!-- Native Studio Card Header -->
          <div class="gn-card-header gn-config-modal-head">
            <span class="gn-config-modal-title-wrap">
              <span class="gn-config-modal-icon">${getIconSvg('latex', 15)}</span>
              <span class="gn-card-title">${titleText}</span>
            </span>
            <div class="gn-config-modal-head-right">
              <span class="gn-card-meta" id="latex-dlg-meta"></span>
              <button
                type="button"
                id="latex-close-btn"
                class="icon-btn gn-config-close-btn"
                title="${tr('Cancel', 'انصراف')}"
                aria-label="${tr('Cancel', 'انصراف')}"
              >${getIconSvg('close', 13)}</button>
            </div>
          </div>

          <!-- Pinned Dotted Live Preview Stage -->
          <div class="gn-link-top-chrome gn-latex-top-chrome">
            <div class="gn-preview-stage gn-latex-preview-stage ${darkPreviewStage ? 'is-dark-paper' : ''}" id="latex-preview-stage">
              <button
                type="button"
                class="icon-btn gn-latex-stage-toggle ${darkPreviewStage ? 'is-active' : ''}"
                id="latex-stage-toggle"
                title="${tr('Switch preview paper (slate / charcoal)', 'تغییر پس‌زمینه پیش‌نمایش (خاکستری تیره / زغالی)')}"
                aria-label="${tr('Switch preview paper', 'تغییر پس‌زمینه پیش‌نمایش')}"
              >${getIconSvg(darkPreviewStage ? 'moon' : 'sun', 13)}</button>
              <div class="gn-latex-preview-card" id="latex-preview-card" dir="ltr"></div>
            </div>
          </div>

          <div class="gn-divider"></div>

          <!-- Scrollable Studio Body -->
          <div class="gn-config-modal-body gn-latex-modal-body">
            <!-- Formula Code Section -->
            <div class="gn-section">
              <div class="gn-section-header">
                <span class="gn-section-label">${tr('Formula', 'فرمول')}</span>
                <div class="gn-latex-presets-inline" aria-label="${tr('Examples', 'نمونه‌ها')}">
                  ${LATEX_PRESET_TEMPLATES.map((tpl, idx) => `
                    <button
                      type="button"
                      class="size-pill gn-latex-preset-pill"
                      data-preset-idx="${idx}"
                      title="${escapeHtmlAttr(tpl.latex)}"
                    >${tr(tpl.labelEn, tpl.labelFa)}</button>
                  `).join('')}
                </div>
              </div>
              <textarea
                id="latex-source-input"
                class="gn-link-input gn-latex-textarea"
                dir="ltr"
                spellcheck="false"
                autocomplete="off"
                rows="3"
                placeholder="Type LaTeX here"
              ></textarea>
              <div id="latex-error-banner" class="gn-link-error is-hidden" role="alert"></div>
            </div>

            <div class="gn-divider"></div>

            <!-- Symbol Quick-Insert Palette -->
            <div class="gn-section">
              <div class="sg-segmented gn-link-seg" role="tablist" aria-label="${tr('Symbol categories', 'دسته‌بندی نمادها')}">
                ${CATEGORIES.map((cat) => `
                  <button
                    type="button"
                    role="tab"
                    class="sg-seg-btn ${cat.id === activeCategory ? 'is-active' : ''}"
                    data-cat="${cat.id}"
                    aria-selected="${cat.id === activeCategory}"
                  >${tr(cat.en, cat.fa)}</button>
                `).join('')}
              </div>
              <div class="gn-latex-chip-grid" id="latex-chip-grid" dir="ltr"></div>
            </div>

            <div class="gn-divider"></div>

            <!-- Ink Color Section (Native Swatches + Hex + Custom Color Wheel) -->
            <div class="gn-section">
              <div class="gn-section-header">
                <span class="gn-section-label">${tr('Ink Color', 'رنگ فرمول')}</span>
                <input
                  type="text"
                  id="latex-hex-input"
                  class="hex-type-input"
                  value="${normalizedInkHex}"
                  spellcheck="false"
                  maxlength="7"
                  aria-label="${tr('Ink color hex', 'کد رنگ فرمول')}"
                />
              </div>
              <div class="color-swatches-group gn-swatch-grid gn-link-swatch-grid">
                ${INK_SWATCHES.map((hex) => `
                  <button
                    type="button"
                    class="color-swatch ${hex.toLowerCase() === normalizedInkHex.toLowerCase() ? 'active' : ''}"
                    style="background:${hex};"
                    data-latex-color="${hex}"
                    title="${hex}"
                    aria-label="${hex}"
                  ></button>
                `).join('')}
                <div class="color-picker-wrapper" title="${tr('Custom color', 'رنگ دلخواه')}">
                  <input
                    type="color"
                    id="latex-color-input"
                    class="color-picker-input"
                    value="${normalizedInkHex}"
                    aria-label="${tr('Custom ink color', 'رنگ دلخواه فرمول')}"
                  />
                </div>
              </div>
            </div>

            <div class="gn-divider"></div>

            <!-- Font Size + Layout & Card Background -->
            <div class="gn-section">
              <div class="gn-section-header">
                <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
                <div class="gn-num-badge">
                  <input
                    type="number"
                    id="latex-size-num"
                    class="size-readout size-type-input"
                    min="12"
                    max="64"
                    step="1"
                    value="${fontSize}"
                    aria-label="${tr('Font size', 'اندازه فونت')}"
                  />
                  <span class="gn-unit">pt</span>
                </div>
              </div>
              <div class="gn-slider-wrap">
                <input
                  id="latex-size-slider"
                  type="range"
                  class="gn-range-slider"
                  min="12"
                  max="64"
                  step="1"
                  value="${fontSize}"
                  style="--slider-pct:${sliderPercent(fontSize, 12, 64)}%"
                />
              </div>

              <div class="gn-link-split-row gn-latex-split-row">
                <div class="gn-link-field-col">
                  <span class="gn-link-field-label">${tr('Layout', 'نحوه نمایش')}</span>
                  <div class="sg-segmented gn-link-seg" role="group">
                    <button type="button" class="sg-seg-btn ${displayMode ? 'is-active' : ''}" data-display-mode="display">${tr('Display', 'بلوکی')}</button>
                    <button type="button" class="sg-seg-btn ${!displayMode ? 'is-active' : ''}" data-display-mode="inline">${tr('Inline', 'خطی')}</button>
                  </div>
                </div>
                <div class="gn-link-field-col">
                  <span class="gn-link-field-label">${tr('Background', 'پس‌زمینه')}</span>
                  <div class="color-swatches-group gn-latex-bg-group">
                    ${BG_SWATCHES.map((bg) => `
                      <button
                        type="button"
                        class="color-swatch gn-latex-bg-swatch ${bg.value === backgroundColor ? 'active' : ''} ${bg.value === 'transparent' ? 'is-transparent' : ''}"
                        data-latex-bg="${escapeHtmlAttr(bg.value)}"
                        style="${bg.value === 'transparent' ? '' : `background:${bg.preview};`}"
                        title="${tr(bg.en, bg.fa)}"
                        aria-label="${tr(bg.en, bg.fa)}"
                      ></button>
                    `).join('')}
                    <div class="color-picker-wrapper" title="${tr('Custom background color', 'رنگ پس‌زمینه دلخواه')}">
                      <input
                        type="color"
                        id="latex-bg-color-input"
                        class="color-picker-input"
                        value="${initialBgPickerHex}"
                        aria-label="${tr('Custom background color', 'رنگ پس‌زمینه دلخواه')}"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Native Studio Footer -->
          <div class="gn-config-modal-footer">
            <button type="button" id="latex-cancel-btn" class="sg-secondary-btn">${tr('Cancel', 'انصراف')}</button>
            <button type="button" id="latex-confirm-btn" class="sg-primary-btn">
              ${getIconSvg(options.isEdit ? 'check' : 'plus', 14)}
              <span>${options.isEdit ? tr('Save Formula', 'ذخیره فرمول') : tr('Insert Formula', 'افزودن فرمول')}</span>
            </button>
          </div>
        </div>
      </div>
    `;

    const overlay = host.querySelector<HTMLElement>('#latex-dialog-overlay')!;
    const metaBadge = host.querySelector<HTMLElement>('#latex-dlg-meta')!;
    const textarea = host.querySelector<HTMLTextAreaElement>('#latex-source-input')!;
    const previewStage = host.querySelector<HTMLElement>('#latex-preview-stage')!;
    const previewCard = host.querySelector<HTMLElement>('#latex-preview-card')!;
    const errorBanner = host.querySelector<HTMLElement>('#latex-error-banner')!;
    const chipGrid = host.querySelector<HTMLElement>('#latex-chip-grid')!;
    const sizeSlider = host.querySelector<HTMLInputElement>('#latex-size-slider')!;
    const sizeNum = host.querySelector<HTMLInputElement>('#latex-size-num')!;
    const hexInput = host.querySelector<HTMLInputElement>('#latex-hex-input')!;
    const colorInput = host.querySelector<HTMLInputElement>('#latex-color-input')!;
    const bgColorInput = host.querySelector<HTMLInputElement>('#latex-bg-color-input')!;
    const confirmBtn = host.querySelector<HTMLButtonElement>('#latex-confirm-btn')!;
    const stageToggle = host.querySelector<HTMLButtonElement>('#latex-stage-toggle')!;

    textarea.value = latexValue;

    const cleanup = (result: LatexDialogResult | null, animateCancel: boolean = false) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKeyDown, true);
      if (animateCancel) {
        overlay.classList.add('is-closing');
        window.setTimeout(() => host.remove(), 145);
        resolve(result);
        return;
      }
      host.remove();
      resolve(result);
    };

    const syncInkColorUI = (hex: string) => {
      colorInput.value = hex;
      if (document.activeElement !== hexInput) {
        hexInput.value = hex;
      }
      host.querySelectorAll<HTMLButtonElement>('[data-latex-color]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.latexColor?.toLowerCase() === hex.toLowerCase());
      });
    };

    const syncSizeUI = (val: number) => {
      const clamped = Math.max(12, Math.min(64, Math.round(val)));
      fontSize = clamped;
      sizeSlider.value = String(clamped);
      sizeSlider.style.setProperty('--slider-pct', `${sliderPercent(clamped, 12, 64)}%`);
      if (document.activeElement !== sizeNum) {
        sizeNum.value = String(clamped);
      }
    };

    const renderChips = () => {
      const items = LATEX_SYMBOL_CHIPS.filter((c) => c.category === activeCategory);
      chipGrid.innerHTML = items
        .map((chip, idx) => `
          <button
            type="button"
            class="gn-icon-tile is-compact gn-latex-chip"
            data-chip-idx="${idx}"
            title="${escapeHtmlAttr(tr(chip.titleEn, chip.titleFa))}"
          >${chip.label}</button>
        `)
        .join('');

      chipGrid.querySelectorAll<HTMLButtonElement>('.gn-latex-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-chip-idx'));
          const chip = items[idx];
          if (!chip) return;
          insertSnippet(chip.snippet, chip.cursorOffset);
        });
      });
    };

    const insertSnippet = (snippet: string, cursorOffset?: number) => {
      const start = textarea.selectionStart ?? textarea.value.length;
      const end = textarea.selectionEnd ?? textarea.value.length;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      textarea.value = before + snippet + after;
      latexValue = textarea.value;
      const caret = start + (typeof cursorOffset === 'number' ? cursorOffset : snippet.length);
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
      updatePreview();
    };

    const updatePreview = () => {
      const src = textarea.value;
      latexValue = src;
      const trimmed = src.trim();

      metaBadge.textContent = `${displayMode ? tr('Display', 'بلوکی') : tr('Inline', 'خطی')} · ${fontSize}pt`;

      previewCard.style.color = color;
      previewCard.style.fontSize = `${Math.min(40, Math.max(14, fontSize))}px`;
      if (backgroundColor && backgroundColor !== 'transparent') {
        previewCard.style.backgroundColor = backgroundColor;
        previewCard.classList.add('has-card-bg');
      } else {
        previewCard.style.backgroundColor = 'transparent';
        previewCard.classList.remove('has-card-bg');
      }

      if (!trimmed) {
        previewCard.innerHTML = `<span class="gn-latex-preview-placeholder">${tr('Live formula preview', 'پیش‌نمایش زنده فرمول')}</span>`;
        errorBanner.classList.add('is-hidden');
        confirmBtn.disabled = true;
        return;
      }

      const res = renderLatexToHtml(trimmed, displayMode);
      previewCard.innerHTML = res.html || '';

      if (res.valid) {
        errorBanner.classList.add('is-hidden');
        errorBanner.textContent = '';
        confirmBtn.disabled = false;
      } else {
        errorBanner.classList.remove('is-hidden');
        errorBanner.textContent = `${tr('Syntax error:', 'خطای نگارش:')} ${res.error || tr('Check braces and commands', 'پرانتزها و دستورات را بررسی کنید')}`;
        confirmBtn.disabled = true;
      }
    };

    const submit = async () => {
      if (isSubmitting) return;
      const trimmed = textarea.value.trim();
      if (!trimmed) return;
      const check = renderLatexToHtml(trimmed, displayMode);
      if (!check.valid) return;

      isSubmitting = true;
      confirmBtn.disabled = true;
      const labelSpan = confirmBtn.querySelector('span');
      const prevLabel = labelSpan?.textContent ?? '';
      if (labelSpan) labelSpan.textContent = tr('Rendering...', 'در حال آماده‌سازی...');

      try {
        const raster = await rasterizeLatexFormula({
          latex: trimmed,
          displayMode,
          color,
          fontSize,
          backgroundColor,
        });

        store.updateToolSettings({
          latexColor: color,
          latexFontSize: fontSize,
          latexDisplayMode: displayMode,
        });

        cleanup({
          latex: trimmed,
          displayMode,
          color,
          fontSize,
          backgroundColor,
          pngDataUrl: raster.pngDataUrl,
          widthPt: raster.widthPt,
          heightPt: raster.heightPt,
        });
      } catch (_) {
        isSubmitting = false;
        confirmBtn.disabled = false;
        if (labelSpan) labelSpan.textContent = prevLabel;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup(null, true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void submit();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);

    // Events
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) cleanup(null, true);
    });
    host.querySelector('#latex-close-btn')?.addEventListener('click', () => cleanup(null, true));
    host.querySelector('#latex-cancel-btn')?.addEventListener('click', () => cleanup(null, true));
    confirmBtn.addEventListener('click', () => void submit());

    textarea.addEventListener('input', updatePreview);

    stageToggle.addEventListener('click', () => {
      darkPreviewStage = !darkPreviewStage;
      previewStage.classList.toggle('is-dark-paper', darkPreviewStage);
      stageToggle.classList.toggle('is-active', darkPreviewStage);
      stageToggle.innerHTML = getIconSvg(darkPreviewStage ? 'moon' : 'sun', 13);
    });

    host.querySelectorAll<HTMLButtonElement>('[data-cat]').forEach((tab) => {
      tab.addEventListener('click', () => {
        const cat = tab.getAttribute('data-cat') as LatexSymbolChip['category'] | null;
        if (!cat) return;
        activeCategory = cat;
        host.querySelectorAll<HTMLButtonElement>('[data-cat]').forEach((t) => {
          const isAct = t === tab;
          t.classList.toggle('is-active', isAct);
          t.setAttribute('aria-selected', String(isAct));
        });
        renderChips();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-preset-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-preset-idx'));
        const tpl = LATEX_PRESET_TEMPLATES[idx];
        if (!tpl) return;
        textarea.value = tpl.latex;
        textarea.focus();
        textarea.setSelectionRange(tpl.latex.length, tpl.latex.length);
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-latex-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hex = btn.dataset.latexColor;
        if (!hex) return;
        color = hex;
        syncInkColorUI(hex);
        if (hex.toLowerCase() === '#f8fafc' && !darkPreviewStage) {
          stageToggle.click();
        }
        updatePreview();
      });
    });

    colorInput.addEventListener('input', () => {
      color = colorInput.value;
      syncInkColorUI(color);
      updatePreview();
    });

    hexInput.addEventListener('input', () => {
      const parsed = parseHexColor(hexInput.value);
      if (!parsed) return;
      color = parsed;
      syncInkColorUI(parsed);
      updatePreview();
    });

    sizeSlider.addEventListener('input', () => {
      syncSizeUI(Number(sizeSlider.value) || 22);
      updatePreview();
    });

    sizeNum.addEventListener('input', () => {
      const v = Number(sizeNum.value);
      if (!Number.isFinite(v) || v < 12 || v > 64) return;
      syncSizeUI(v);
      updatePreview();
    });

    sizeNum.addEventListener('blur', () => {
      syncSizeUI(Number(sizeNum.value) || fontSize);
      updatePreview();
    });

    host.querySelectorAll<HTMLButtonElement>('[data-display-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        displayMode = btn.getAttribute('data-display-mode') === 'display';
        host.querySelectorAll<HTMLButtonElement>('[data-display-mode]').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-latex-bg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const bg = btn.getAttribute('data-latex-bg') || 'transparent';
        backgroundColor = bg;
        host.querySelectorAll<HTMLButtonElement>('[data-latex-bg]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        updatePreview();
      });
    });

    bgColorInput.addEventListener('input', () => {
      backgroundColor = bgColorInput.value;
      host.querySelectorAll<HTMLButtonElement>('[data-latex-bg]').forEach((b) => {
        b.classList.remove('active');
      });
      updatePreview();
    });

    renderChips();
    updatePreview();

    requestAnimationFrame(() => {
      textarea.focus();
      if (latexValue) {
        textarea.setSelectionRange(latexValue.length, latexValue.length);
      }
    });
  });
}
