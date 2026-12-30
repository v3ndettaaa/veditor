/**
 * Annotation Properties Inspector Panel
 * Goodnotes-inspired visual inspector for adjusting colors, stroke widths,
 * opacities, outline toggles, and alignment of selected annotations.
 */

import { store } from '../../core/store';
import { history, BulkModifyCommand, DeleteAnnotationsCommand } from '../../core/history';
import { selectionManager } from '../../annotations/selection';
import { normalizeHighlighterColor } from '../../annotations/spline';
import { getIconSvg } from '../../utils/icons';
import { t, tr } from '../i18n';
import { Annotation, DocumentSession, ShapeToolType, isShapeTool } from '../../core/types';
import { plainValueEqual } from '../../core/sticky-note-history';
import { textTool } from '../../annotations/tools/text';
import { stickyNoteTool } from '../../annotations/tools/sticky-note';
import { enhanceRangeSliders, isSliderDragging } from '../slider-scrub';
import { APP_FONT_OPTIONS, resolveAnnotationFontFamily } from '../../core/fonts';

/** Validates free-typed hex colors (`#rrggbb`, `#rgb`, with/without `#`). */
function parseHexInput(raw: string): string | null {
  let h = String(raw ?? '').trim().toLowerCase();
  if (!h) return null;
  if (h[0] !== '#') h = '#' + h;
  if (/^#[0-9a-f]{3}$/.test(h)) {
    h = '#' + h.slice(1).split('').map(c => c + c).join('');
  }
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
}

function sliderPercent(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
}

export interface PropertiesAnnotationTarget {
  readonly id: string;
  readonly pageIndex: number;
}

export type PropertiesOriginDocRef = DocumentSession | WeakRef<DocumentSession> | null;

function resolveOriginDoc(originDoc: PropertiesOriginDocRef): DocumentSession | null {
  const doc = originDoc instanceof WeakRef ? (originDoc.deref() ?? null) : originDoc;
  if (!doc || store.activeDocument !== doc) return null;
  return doc;
}

export function resolveLiveAnnotation(
  originDoc: PropertiesOriginDocRef,
  pageIndex: number,
  id: string
): Annotation | null {
  const doc = resolveOriginDoc(originDoc);
  if (!doc) return null;
  const list = doc.annotations[pageIndex];
  if (!Array.isArray(list)) return null;
  return list.find((a) => a.id === id) ?? null;
}

function hasAnnotationFieldChanges(prev: Annotation, next: Annotation): boolean {
  if (prev === next) return false;
  if (prev.id !== next.id || prev.type !== next.type) return true;
  const a = prev as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    if (key === 'updatedAt') continue;
    if (!plainValueEqual(a[key], b[key])) return true;
  }
  for (const key of Object.keys(b)) {
    if (key === 'updatedAt' || key in a) continue;
    if (!plainValueEqual(a[key], b[key])) return true;
  }
  return false;
}

export function executeBatchModifyTargets(
  originDoc: PropertiesOriginDocRef,
  targets: ReadonlyArray<PropertiesAnnotationTarget>,
  mutator: (ann: Annotation) => Annotation | null
): boolean {
  const doc = resolveOriginDoc(originDoc);
  if (!doc) return false;
  const byPage = new Map<number, Array<{ prev: Annotation; next: Annotation }>>();
  for (const target of targets) {
    const live = resolveLiveAnnotation(doc, target.pageIndex, target.id);
    if (!live) continue;
    const next = mutator(live);
    if (!next || !hasAnnotationFieldChanges(live, next)) continue;
    const pagePairs = byPage.get(target.pageIndex) ?? [];
    pagePairs.push({ prev: { ...live }, next });
    byPage.set(target.pageIndex, pagePairs);
  }
  let executed = false;
  for (const [pageIdx, pairs] of byPage.entries()) {
    if (pairs.length > 0) {
      history.execute(new BulkModifyCommand(pageIdx, pairs));
      executed = true;
    }
  }
  return executed;
}

interface PropertiesPanelDefaults {
  readonly strokeCol: string;
  readonly widthVal: number;
  readonly widthMax: number;
  readonly isTextAnn: boolean;
  readonly initialOpacity: number;
}

export class PropertiesPanelComponent {
  private _container: HTMLElement;
  private _lastSelectedKey: string | null = null;
  private _renderedDocId: string | null = null;
  private _renderEpoch: number = 0;
  private _unsubs: Array<() => void> = [];

  constructor(container: HTMLElement) {
    this._container = container;
    this._unsubs.push(store.subscribe(() => this.render()));
    if (typeof store.onBeforeDocumentChange === 'function') {
      this._unsubs.push(
        store.onBeforeDocumentChange((_outgoingDoc, nextDocId) => {
          if (this._renderedDocId !== nextDocId || this.hasMountedControls()) {
            this._container.classList.add('collapsed');
            this.clearControls();
          }
        })
      );
    }
    if (typeof store.onTabClosed === 'function') {
      this._unsubs.push(
        store.onTabClosed((tabId) => {
          if (this._renderedDocId === tabId || !store.activeDocument) {
            this._container.classList.add('collapsed');
            this.clearControls();
          }
        })
      );
    }
    this.render();
  }

  private hasMountedControls(): boolean {
    if (typeof this._container.hasChildNodes === 'function') {
      return this._container.hasChildNodes();
    }
    return this._container.innerHTML !== '';
  }

  private clearControls(): void {
    this._renderEpoch++;
    this._lastSelectedKey = null;
    this._renderedDocId = null;
    if (!this.hasMountedControls()) return;
    if (typeof this._container.replaceChildren === 'function') {
      this._container.replaceChildren();
    } else {
      this._container.innerHTML = '';
    }
  }

  public destroy(): void {
    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];
    this._container.classList.add('collapsed');
    this.clearControls();
  }

  public render(): void {
    const isOpen = store.propertiesPanelOpen;
    const selectedIds = Array.from(store.selectedAnnotationIds);

    if (!isOpen || selectedIds.length === 0) {
      this._container.classList.add('collapsed');
      this.clearControls();
      return;
    }

    const doc = store.activeDocument;
    if (!doc) {
      this._container.classList.add('collapsed');
      this.clearControls();
      return;
    }

    const selectedAnnotations: Annotation[] = [];
    const selectedTargets: PropertiesAnnotationTarget[] = [];
    for (const [pageKey, list] of Object.entries(doc.annotations)) {
      const pageIdx = Number(pageKey);
      for (const ann of list) {
        if (store.selectedAnnotationIds.has(ann.id)) {
          selectedAnnotations.push(ann);
          selectedTargets.push({
            id: ann.id,
            pageIndex: Number.isFinite(pageIdx) ? pageIdx : ann.pageIndex
          });
        }
      }
    }

    if (selectedAnnotations.length === 0) {
      this._container.classList.add('collapsed');
      this.clearControls();
      return;
    }

    this._container.classList.remove('collapsed');

    // Never rebuild while the user is actively interacting with a slider or input
    // for the same document and selection.
    const selectedKey = `${doc.id}:${selectedIds.slice().sort().join(',')}`;
    const activeEl = document.activeElement as HTMLElement | null;
    const userIsEditing = !!activeEl && this._container.contains(activeEl) &&
      ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName);
    const draggingSlider = isSliderDragging() || Boolean(this._container.querySelector('input[data-dragging="1"]'));
    if (
      (userIsEditing || draggingSlider) &&
      this._renderedDocId === doc.id &&
      selectedKey === this._lastSelectedKey &&
      this._container.querySelector('#prop-width-val, #prop-color-picker')
    ) {
      return;
    }
    const renderEpoch = ++this._renderEpoch;
    this._lastSelectedKey = selectedKey;
    this._renderedDocId = doc.id;

    const firstAnn = selectedAnnotations[0];
    const hasShape = selectedAnnotations.some(ann =>
      'fillColor' in ann || ann.type === 'rectangle' || ann.type === 'ellipse' ||
      ann.type === 'polygon' || ann.type === 'freeform-shape'
    );
    const firstFillColor = (firstAnn as any).fillColor || 'transparent';
    const hasOutlineToggle = selectedAnnotations.some(ann =>
      ann.type === 'rectangle' || ann.type === 'ellipse' ||
      ann.type === 'polygon' || ann.type === 'freeform-shape'
    );
    const hasCornerRadius = selectedAnnotations.some(ann =>
      ann.type === 'rectangle' || ann.type === 'polygon' || ann.type === 'freeform-shape'
    );
    const cornerRadiusVal = Math.max(0, Math.min(48, Math.round(Number.isFinite((firstAnn as any).cornerRadius) ? (firstAnn as any).cornerRadius : 0)));
    const firstHighlightMode = (firstAnn as any).highlightMode === true;
    const strokeCol = (firstAnn as any).color || (firstAnn as any).strokeColor || '#4f46e5';
    const isTextAnn = 'fontSize' in firstAnn;
    const isStickyNote = firstAnn.type === 'sticky-note';
    const widthVal = Number((firstAnn as any).strokeWidth || (firstAnn as any).fontSize || 3);
    const widthMax = isTextAnn ? 120 : 60;
    const opacityPct = Math.round((firstAnn.opacity ?? 1) * 100);

    this._container.innerHTML = `
      <div class="panel-header">
        <span>${t('properties.title')} <span class="badge is-accent">${selectedAnnotations.length}</span></span>
        <button id="close-props-btn" class="icon-btn" title="${tr('Clear selection', 'لغو انتخاب')}" aria-label="${tr('Clear selection', 'لغو انتخاب')}">
          ${getIconSvg('close', 14)}
        </button>
      </div>

      <div class="panel-body">
        <!-- Live Preview Stage -->
        <div class="gn-preview-stage" style="height:56px;">
          <svg class="gn-preview-svg" viewBox="0 0 220 56" fill="none" aria-hidden="true">
            <path id="prop-live-preview-path" d="M 24 38 C 76 62, 144 10, 196 32"
                  stroke="${strokeCol}"
                  stroke-opacity="${firstAnn.opacity ?? 1}"
                  stroke-width="${Math.min(22, Math.max(1.8, widthVal * (isTextAnn ? 0.25 : 1)))}"
                  stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </div>

        <!-- Stroke Color Picker -->
        <div class="prop-group">
          <div class="prop-label-row">
            <span class="prop-label">${hasShape ? tr('Stroke Color', 'رنگ کادر شکل') : t('properties.color')}</span>
            <input type="text" class="prop-color-value prop-hex-input" id="prop-color-val"
                   value="${strokeCol}"
                   spellcheck="false" maxlength="7" title="${tr('Type any hex color', 'کد رنگ هگزادسیمال را وارد کنید')}" aria-label="${tr('Stroke color hex', 'کد رنگ خط')}">
          </div>
          <div class="prop-color-row">
            <div class="color-picker-wrapper is-lg" title="${t('properties.color')}">
              <input type="color" id="prop-color-picker" class="color-picker-input" value="${strokeCol}">
            </div>
            <div class="color-swatches-group" style="flex-wrap:wrap;">
              ${['#000000', '#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6'].map(c => `
                <button type="button" class="color-swatch ${strokeCol.toLowerCase() === c ? 'active' : ''}"
                        style="background-color:${c};" data-prop-quick-color="${c}" title="${c}"></button>
              `).join('')}
            </div>
          </div>
        </div>

        <!-- Fill Color & Fill Opacity (if shape selected) -->
        ${hasShape ? `
          <div class="prop-group">
            <div class="prop-label-row">
              <span class="prop-label">${tr('Fill Color', 'رنگ داخل شکل')}</span>
              <input type="text" class="prop-color-value prop-hex-input" id="prop-fill-val"
                     value="${firstFillColor === 'transparent' ? '' : firstFillColor}"
                     placeholder="${tr('None', 'بی‌رنگ')}" spellcheck="false" maxlength="7"
                     title="${tr('Type any hex fill color, empty = none', 'کد رنگ داخل شکل (خالی = بی‌رنگ)')}" aria-label="${tr('Fill color hex', 'کد رنگ داخل شکل')}">
            </div>
            <div class="prop-color-row">
              <button id="prop-no-fill-btn" class="color-swatch gn-nofill-swatch ${firstFillColor === 'transparent' ? 'active' : ''}" title="${tr('No Fill', 'بدون رنگ داخلی')}">
                ${getIconSvg('noFill', 14)}
              </button>
              <div class="color-picker-wrapper is-lg" title="${tr('Fill Color', 'رنگ داخل شکل')}">
                <input type="color" id="prop-fill-picker" class="color-picker-input" value="${firstFillColor === 'transparent' ? '#ffffff' : firstFillColor}">
              </div>
              <div class="color-swatches-group" style="flex-wrap:wrap;">
                ${['#ef4444', '#3b82f6', '#10b981', '#fef08a', '#f59e0b'].map(c => `
                  <button type="button" class="color-swatch ${firstFillColor.toLowerCase() === c ? 'active' : ''}"
                          style="background-color:${c};" data-prop-quick-fill="${c}" title="${c}"></button>
                `).join('')}
              </div>
            </div>
            <div class="prop-label-row" style="margin-top: 10px;">
              <span class="prop-label">${tr('Fill Opacity', 'شفافیت داخل شکل')}</span>
              <div class="gn-num-badge">
                <input type="number" class="prop-value prop-num-input" id="prop-fill-opacity-val"
                       min="0" max="100" step="1" value="${Math.round(((firstAnn as any).fillOpacity ?? 1) * 100)}"
                       title="${tr('Fill opacity (0-100%, outline stays solid)', 'شفافیت داخل شکل (۰ تا ۱۰۰٪، کادر ثابت می‌ماند)')}" aria-label="${tr('Fill opacity percentage', 'درصد شفافیت داخل شکل')}">
                <span class="gn-unit">%</span>
              </div>
            </div>
            <div class="gn-slider-wrap">
              <input type="range" id="prop-fill-opacity-slider" class="gn-range-slider"
                     min="0" max="100" step="1" value="${Math.round(((firstAnn as any).fillOpacity ?? 1) * 100)}"
                     style="--slider-pct:${sliderPercent(Math.round(((firstAnn as any).fillOpacity ?? 1) * 100), 0, 100)}%"
                     aria-label="${tr('Fill opacity slider', 'شفافیت داخل شکل')}">
            </div>
          </div>
        ` : ''}

        <!-- Stroke Width / Font Size Slider + Input -->
        <div class="prop-group">
          <div class="prop-label-row">
            <span class="prop-label">${isTextAnn ? tr('Font Size', 'اندازه قلم') : t('properties.strokeWidth')}</span>
            <div class="gn-num-badge">
              <input type="number" class="prop-value prop-num-input" id="prop-width-val"
                     min="0.5" max="120" step="0.5" value="${widthVal}"
                     title="${tr('Type any size', 'اندازه را وارد کنید')}" aria-label="${t('properties.strokeWidth')}">
              <span class="gn-unit">px</span>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" id="prop-width-slider" class="gn-range-slider"
                   min="0.5" max="${widthMax}" step="0.5" value="${Math.min(widthMax, widthVal)}"
                   style="--slider-pct:${sliderPercent(Math.min(widthMax, widthVal), 0.5, widthMax)}%"
                   aria-label="${t('properties.strokeWidth')}">
          </div>
        </div>

        ${isTextAnn ? `
          <div class="prop-group">
            <span class="prop-label">${tr('Font Family', 'فونت متن')}</span>
            <div class="gn-tile-grid cols-2" role="group" aria-label="${tr('Font family', 'فونت متن')}">
              ${APP_FONT_OPTIONS.map(opt => {
                const activeFam = resolveAnnotationFontFamily((firstAnn as any).fontFamily);
                const isActive = activeFam.toLowerCase() === opt.id.toLowerCase();
                return `
                  <button type="button" class="gn-icon-tile is-compact ${isActive ? 'active' : ''}" data-prop-font-fam="${opt.id}">
                    <span class="gn-font-glyph" style="font-family:${opt.cssFamily};">${opt.glyph}</span>
                    <span class="gn-tile-label">${tr(opt.labelEn, opt.labelFa)}</span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}

        ${hasCornerRadius ? `
          <div class="prop-group">
            <div class="prop-label-row">
              <span class="prop-label">${tr('Corner Radius', 'گردی گوشه‌ها')}</span>
              <div class="gn-num-badge">
                <input type="number" class="prop-value prop-num-input" id="prop-corner-radius-val"
                       min="0" max="48" step="1" value="${cornerRadiusVal}"
                       title="${tr('Corner radius (0 = sharp, up to 48px)', 'گردی گوشه‌ها (۰ = تیز، تا ۴۸ پیکسل)')}" aria-label="${tr('Corner radius', 'گردی گوشه‌ها')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
            <div class="gn-slider-wrap">
              <input type="range" id="prop-corner-radius-slider" class="gn-range-slider"
                     min="0" max="48" step="1" value="${cornerRadiusVal}"
                     style="--slider-pct:${sliderPercent(cornerRadiusVal, 0, 48)}%"
                     aria-label="${tr('Corner radius slider', 'شعاع گردی گوشه‌ها')}">
            </div>
          </div>
        ` : ''}

        <!-- Opacity Slider + Input -->
        <div class="prop-group">
          <div class="prop-label-row">
            <span class="prop-label">${t('properties.opacity')}</span>
            <div class="gn-num-badge">
              <input type="number" class="prop-value prop-num-input" id="prop-opacity-val"
                     min="1" max="100" step="1" value="${opacityPct}"
                     title="${tr('Type any opacity (1-100%)', 'درصد شفافیت را وارد کنید (۱ تا ۱۰۰٪)')}" aria-label="${t('properties.opacity')}">
              <span class="gn-unit">%</span>
            </div>
          </div>
          <div class="gn-slider-wrap gn-slider-notched">
            <input type="range" id="prop-opacity-slider" class="gn-range-slider"
                   min="5" max="100" step="1" value="${opacityPct}"
                   style="--slider-pct:${sliderPercent(opacityPct, 5, 100)}%"
                   aria-label="${t('properties.opacity')}">
          </div>
        </div>

        <!-- Highlight Mode Switch -->
        ${hasOutlineToggle ? `
          <div class="prop-group">
            <button type="button" class="gn-setting-row" id="prop-highlight-switch" aria-pressed="${firstHighlightMode}"
                    title="${tr('Remove shape border and render interior fill like a translucent highlighter', 'حذف کادر دور شکل و تبدیل رنگ داخلی به هایلایتر شفاف')}">
              <span class="gn-setting-label">
                ${getIconSvg('highlighter', 15)}
                <span>${tr('Highlight Mode', 'حالت هایلایتر')}</span>
              </span>
              <span class="gn-switch ${firstHighlightMode ? 'is-on' : ''}">
                <span class="gn-switch-thumb"></span>
              </span>
            </button>
          </div>
        ` : ''}

        <!-- Alignment (if multi-select) -->
        ${selectedAnnotations.length > 1 ? `
          <div class="prop-group">
            <span class="prop-label">${tr('Alignment', 'ترازبندی')}</span>
            <div class="gn-tile-grid cols-3">
              <button type="button" class="gn-icon-tile is-compact" data-align="left" title="${tr('Align Left', 'تراز به چپ')}">
                <span class="gn-tile-icon">${getIconSvg('alignLeft', 18)}</span>
                <span class="gn-tile-label">${tr('Left', 'چپ')}</span>
              </button>
              <button type="button" class="gn-icon-tile is-compact" data-align="center" title="${tr('Align Center', 'تراز به وسط')}">
                <span class="gn-tile-icon">${getIconSvg('alignCenter', 18)}</span>
                <span class="gn-tile-label">${tr('Center', 'وسط')}</span>
              </button>
              <button type="button" class="gn-icon-tile is-compact" data-align="right" title="${tr('Align Right', 'تراز به راست')}">
                <span class="gn-tile-icon">${getIconSvg('alignRight', 18)}</span>
                <span class="gn-tile-label">${tr('Right', 'راست')}</span>
              </button>
            </div>
          </div>
        ` : ''}

        ${isStickyNote ? `
          <div class="prop-group">
            <div class="prop-label-row">
              <span class="prop-label">${tr('Text & Ink Color', 'رنگ متن و دست‌خط')}</span>
              <input type="color" id="prop-note-textcolor" class="color-picker-input"
                     style="width:28px; height:28px; border-radius:6px; cursor:pointer;"
                     value="${(firstAnn as any).textColor || '#3b2f1e'}">
            </div>
          </div>
          <div class="prop-group" style="display:flex; gap:8px;">
            <button type="button" id="prop-note-collapse-btn" class="gn-setting-row" style="flex:1; justify-content:center;">
              ${getIconSvg((firstAnn as any).collapsed ? 'expand' : 'compress', 14)}
              <span>${(firstAnn as any).collapsed ? tr('Expand Note', 'باز کردن یادداشت') : tr('Collapse Note', 'جمع کردن یادداشت')}</span>
            </button>
            ${((firstAnn as any).strokes?.length ?? 0) > 0 ? `
              <button type="button" id="prop-note-clear-ink-btn" class="gn-setting-row" style="flex:1; justify-content:center;">
                ${getIconSvg('eraser', 14)}
                <span>${tr('Clear Ink', 'پاک کردن دست‌خط')}</span>
              </button>
            ` : ''}
          </div>
        ` : ''}

        <!-- Actions -->
        <div class="prop-group prop-actions">
          <button id="prop-delete-btn" class="danger-btn" style="width:100%;">
            ${getIconSvg('trash', 14)} ${t('properties.delete')}
          </button>
        </div>
      </div>
    `;

    this.attachHandlers(new WeakRef(doc), selectedTargets, renderEpoch, {
      strokeCol,
      widthVal,
      widthMax,
      isTextAnn,
      initialOpacity: firstAnn.opacity ?? 1,
    });
  }

  private attachHandlers(
    originDocRef: WeakRef<DocumentSession>,
    selectedTargets: ReadonlyArray<PropertiesAnnotationTarget>,
    renderEpoch: number,
    defaults: PropertiesPanelDefaults
  ): void {
    const { strokeCol, widthVal, widthMax, isTextAnn, initialOpacity } = defaults;

    enhanceRangeSliders(this._container);

    const isCurrentRender = (): boolean => this._renderEpoch === renderEpoch;
    const getOriginDoc = (): DocumentSession | null =>
      isCurrentRender() ? resolveOriginDoc(originDocRef) : null;

    this._container.querySelector('#close-props-btn')?.addEventListener('click', () => {
      if (!isCurrentRender()) return;
      store.clearSelection();
    });

    this._container.querySelectorAll<HTMLElement>('.gn-num-badge').forEach(badge => {
      badge.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!isCurrentRender()) return;
        const inp = badge.querySelector<HTMLInputElement>('input');
        if (inp && document.activeElement !== inp) {
          inp.focus();
          inp.select();
        }
      });
    });

    const syncHexInput = (selector: string, val: string) => {
      const el = this._container.querySelector<HTMLInputElement>(selector);
      if (el && document.activeElement !== el && el.value !== val) el.value = val;
    };

    const updateLivePreview = (color?: string, width?: number, opacity?: number) => {
      const path = this._container.querySelector<SVGPathElement>('#prop-live-preview-path');
      if (!path) return;
      if (color) path.setAttribute('stroke', color);
      if (width !== undefined) {
        path.setAttribute('stroke-width', String(Math.min(22, Math.max(1.8, width * (isTextAnn ? 0.25 : 1)))));
      }
      if (opacity !== undefined) {
        path.setAttribute('stroke-opacity', String(opacity));
      }
    };

    const resolveLiveSelected = (): Annotation[] => {
      const doc = getOriginDoc();
      if (!doc) return [];
      const liveList: Annotation[] = [];
      for (const target of selectedTargets) {
        const live = resolveLiveAnnotation(doc, target.pageIndex, target.id);
        if (live) liveList.push(live);
      }
      return liveList;
    };

    const resolveLiveFirst = (): Annotation | null => {
      const doc = getOriginDoc();
      if (!doc) return null;
      const firstTarget = selectedTargets[0];
      return firstTarget ? resolveLiveAnnotation(doc, firstTarget.pageIndex, firstTarget.id) : null;
    };

    const executeBatchModify = (mutator: (ann: Annotation) => Annotation | null): boolean => {
      const doc = getOriginDoc();
      if (!doc) return false;
      return executeBatchModifyTargets(doc, selectedTargets, mutator);
    };

    const applyStrokeColor = (val: string) => {
      if (!getOriginDoc()) return;
      updateLivePreview(val);
      executeBatchModify(ann => {
        const next = { ...ann };
        if ('color' in next) (next as any).color = val;
        if ('strokeColor' in next) (next as any).strokeColor = val;
        return next;
      });
      store.setActivePageIndex(store.activePageIndex);
    };

    const colorPicker = this._container.querySelector('#prop-color-picker') as HTMLInputElement;
    colorPicker?.addEventListener('input', () => {
      const val = colorPicker.value;
      syncHexInput('#prop-color-val', val);
      applyStrokeColor(val);
    });

    this._container.querySelectorAll('[data-prop-quick-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-prop-quick-color');
        if (val) {
          syncHexInput('#prop-color-val', val);
          if (colorPicker) colorPicker.value = val;
          applyStrokeColor(val);
        }
      });
    });

    const colorHex = this._container.querySelector<HTMLInputElement>('#prop-color-val');
    const commitColorHex = () => {
      if (!colorHex) return;
      const liveFirst = resolveLiveFirst();
      if (!liveFirst) return;
      const parsed = parseHexInput(colorHex.value);
      const current = String((liveFirst as any).color || (liveFirst as any).strokeColor || '#4f46e5');
      if (parsed) {
        applyStrokeColor(parsed);
        colorHex.value = parsed;
        if (colorPicker) colorPicker.value = parsed;
      } else {
        colorHex.value = current;
      }
    };
    colorHex?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitColorHex(); colorHex.blur(); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        const liveFirst = resolveLiveFirst();
        colorHex.value = String((liveFirst as any)?.color || (liveFirst as any)?.strokeColor || strokeCol);
        colorHex.blur();
      }
    });
    colorHex?.addEventListener('focus', () => colorHex.select());
    colorHex?.addEventListener('blur', () => commitColorHex());

    // Fill picker & No-Fill button
    const fillPicker = this._container.querySelector('#prop-fill-picker') as HTMLInputElement;
    const onFillChange = (val: string) => {
      if (!getOriginDoc()) return;
      syncHexInput('#prop-fill-val', val === 'transparent' ? '' : val);
      const noFillBtn = this._container.querySelector('#prop-no-fill-btn');
      noFillBtn?.classList.toggle('active', val === 'transparent');

      executeBatchModify(ann => {
        if ('fillColor' in ann) {
          return { ...ann, fillColor: val };
        }
        return null;
      });
      store.setActivePageIndex(store.activePageIndex);
    };

    const fillHex = this._container.querySelector<HTMLInputElement>('#prop-fill-val');
    const commitFillHex = () => {
      if (!fillHex) return;
      const liveFirst = resolveLiveFirst();
      if (!liveFirst) return;
      const liveFillColor = (liveFirst as any).fillColor || 'transparent';
      const raw = fillHex.value.trim();
      if (raw === '') {
        onFillChange('transparent');
        fillHex.value = '';
        return;
      }
      const parsed = parseHexInput(raw);
      if (parsed) {
        onFillChange(parsed);
        fillHex.value = parsed;
      } else {
        fillHex.value = liveFillColor === 'transparent' ? '' : liveFillColor;
      }
    };
    fillHex?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitFillHex(); fillHex.blur(); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        const liveFirst = resolveLiveFirst();
        const liveFillColor = (liveFirst as any)?.fillColor || 'transparent';
        fillHex.value = liveFillColor === 'transparent' ? '' : liveFillColor;
        fillHex.blur();
      }
    });
    fillHex?.addEventListener('focus', () => fillHex.select());
    fillHex?.addEventListener('blur', () => commitFillHex());

    fillPicker?.addEventListener('input', () => onFillChange(fillPicker.value));
    fillPicker?.addEventListener('change', () => onFillChange(fillPicker.value));

    this._container.querySelectorAll('[data-prop-quick-fill]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-prop-quick-fill');
        if (val) {
          if (fillPicker) fillPicker.value = val;
          onFillChange(val);
        }
      });
    });

    this._container.querySelector('#prop-no-fill-btn')?.addEventListener('click', () => {
      onFillChange('transparent');
    });

    const fillOpNum = this._container.querySelector<HTMLInputElement>('#prop-fill-opacity-val');
    const fillOpSlider = this._container.querySelector<HTMLInputElement>('#prop-fill-opacity-slider');
    const applyFillOpacity = (pctRaw: number) => {
      if (!getOriginDoc()) return;
      const pct = Math.max(0, Math.min(100, Math.round(pctRaw)));
      const fillOp = pct / 100;
      if (fillOpSlider && document.activeElement !== fillOpSlider) fillOpSlider.value = String(pct);
      if (fillOpSlider) fillOpSlider.style.setProperty('--slider-pct', `${sliderPercent(pct, 0, 100)}%`);
      if (fillOpNum && document.activeElement !== fillOpNum) fillOpNum.value = String(pct);
      const touchedShapeTypes = new Set<ShapeToolType>();
      executeBatchModify(ann => {
        if ('fillColor' in ann || ann.type === 'rectangle' || ann.type === 'ellipse' || ann.type === 'polygon' || ann.type === 'freeform-shape') {
          if (isShapeTool(ann.type)) touchedShapeTypes.add(ann.type);
          const prev = { ...ann } as any;
          const shapeDefaults = isShapeTool(ann.type) ? store.getShapeToolSettings(ann.type) : store.toolSettings;
          const nextFillColor = (!prev.fillColor || prev.fillColor === 'transparent') && pct > 0
            ? (shapeDefaults.shapeFillColor !== 'transparent' ? shapeDefaults.shapeFillColor : (prev.strokeColor || '#6366f1'))
            : prev.fillColor;
          return { ...prev, fillColor: pct === 0 ? 'transparent' : nextFillColor, fillOpacity: fillOp };
        }
        return null;
      });
      for (const st of touchedShapeTypes) {
        store.updateShapeToolSettings(st, { shapeFillOpacity: fillOp });
      }
      store.setActivePageIndex(store.activePageIndex);
    };
    fillOpSlider?.addEventListener('input', () => {
      const val = parseFloat(fillOpSlider.value || '100');
      if (Number.isFinite(val)) applyFillOpacity(val);
    });
    fillOpNum?.addEventListener('input', () => {
      const val = parseFloat(fillOpNum.value);
      if (Number.isFinite(val)) applyFillOpacity(val);
    });
    fillOpNum?.addEventListener('change', () => {
      const val = parseFloat(fillOpNum.value);
      if (Number.isFinite(val)) applyFillOpacity(val);
    });

    const applyStrokeWidth = (val: number) => {
      if (!getOriginDoc()) return;
      updateLivePreview(undefined, val);
      executeBatchModify(ann => {
        if ('strokeWidth' in ann) {
          return { ...ann, strokeWidth: val };
        } else if ('fontSize' in ann) {
          const a = ann as any;
          const nf = Math.max(8, Math.min(120, val));
          const measured = textTool.measureTextBox(
            a.text || '',
            nf,
            resolveAnnotationFontFamily(a.fontFamily),
            a.padding ?? 8,
            a.fontWeight,
            a.fontStyle
          );
          return {
            ...ann,
            fontSize: nf,
            box: {
              x: a.box.x,
              y: a.box.y,
              width: measured.width,
              height: measured.height
            }
          };
        }
        return null;
      });
      store.setActivePageIndex(store.activePageIndex);
    };

    const applyOpacity = (val: number) => {
      if (!getOriginDoc()) return;
      updateLivePreview(undefined, undefined, val);
      executeBatchModify(ann => {
        const next = { ...ann, opacity: val };
        if (ann.type === 'highlighter') {
          (next as any).color = normalizeHighlighterColor((ann as any).color, val);
        }
        return next;
      });
      store.setActivePageIndex(store.activePageIndex);
    };

    // Width slider & input sync
    const widthNum = this._container.querySelector<HTMLInputElement>('#prop-width-val');
    const widthSlider = this._container.querySelector<HTMLInputElement>('#prop-width-slider');
    widthSlider?.addEventListener('input', () => {
      const val = parseFloat(widthSlider.value || '3');
      widthSlider.style.setProperty('--slider-pct', `${sliderPercent(val, 0.5, widthMax)}%`);
      if (widthNum) widthNum.value = String(val);
      applyStrokeWidth(val);
    });

    const commitWidthNum = () => {
      if (!widthNum) return;
      const liveFirst = resolveLiveFirst();
      if (!liveFirst) return;
      const fallback = Number((liveFirst as any).strokeWidth || (liveFirst as any).fontSize) || 3;
      const n = parseFloat(widthNum.value);
      const val = Number.isFinite(n) ? Math.min(120, Math.max(0.5, n)) : fallback;
      widthNum.value = String(val);
      if (widthSlider) {
        widthSlider.value = String(Math.min(widthMax, val));
        widthSlider.style.setProperty('--slider-pct', `${sliderPercent(Math.min(widthMax, val), 0.5, widthMax)}%`);
      }
      applyStrokeWidth(val);
    };
    widthNum?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitWidthNum(); widthNum.blur(); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        const liveFirst = resolveLiveFirst();
        widthNum.value = String((liveFirst as any)?.strokeWidth || (liveFirst as any)?.fontSize || widthVal);
        widthNum.blur();
      }
    });
    widthNum?.addEventListener('focus', () => widthNum.select());
    widthNum?.addEventListener('change', () => commitWidthNum());
    widthNum?.addEventListener('blur', () => commitWidthNum());

    // Corner Radius slider & input sync
    const cornerRadNum = this._container.querySelector<HTMLInputElement>('#prop-corner-radius-val');
    const cornerRadSlider = this._container.querySelector<HTMLInputElement>('#prop-corner-radius-slider');
    const applyCornerRadius = (rawVal: number) => {
      if (!getOriginDoc()) return;
      const r = Math.max(0, Math.min(48, Math.round(rawVal)));
      if (cornerRadSlider && document.activeElement !== cornerRadSlider) cornerRadSlider.value = String(r);
      if (cornerRadSlider) cornerRadSlider.style.setProperty('--slider-pct', `${sliderPercent(r, 0, 48)}%`);
      if (cornerRadNum && document.activeElement !== cornerRadNum) cornerRadNum.value = String(r);
      const touchedShapeTypes = new Set<ShapeToolType>();
      executeBatchModify(ann => {
        if (ann.type === 'rectangle' || ann.type === 'polygon' || ann.type === 'freeform-shape') {
          touchedShapeTypes.add(ann.type);
          return { ...ann, cornerRadius: r };
        }
        return null;
      });
      for (const st of touchedShapeTypes) {
        store.updateShapeToolSettings(st, { shapeCornerRadius: r });
      }
      store.setActivePageIndex(store.activePageIndex);
    };
    cornerRadSlider?.addEventListener('input', () => {
      const val = parseFloat(cornerRadSlider.value || '0');
      if (Number.isFinite(val)) applyCornerRadius(val);
    });
    cornerRadNum?.addEventListener('input', () => {
      const val = parseFloat(cornerRadNum.value);
      if (Number.isFinite(val)) applyCornerRadius(val);
    });
    cornerRadNum?.addEventListener('change', () => {
      const val = parseFloat(cornerRadNum.value);
      if (Number.isFinite(val)) applyCornerRadius(val);
    });

    // Opacity slider & input sync
    const opacityNum = this._container.querySelector<HTMLInputElement>('#prop-opacity-val');
    const opacitySlider = this._container.querySelector<HTMLInputElement>('#prop-opacity-slider');
    opacitySlider?.addEventListener('input', () => {
      const pct = Math.round(parseFloat(opacitySlider.value || '100'));
      opacitySlider.style.setProperty('--slider-pct', `${sliderPercent(pct, 5, 100)}%`);
      if (opacityNum) opacityNum.value = String(pct);
      applyOpacity(pct / 100);
    });

    const commitOpacityNum = () => {
      if (!opacityNum) return;
      const liveFirst = resolveLiveFirst();
      if (!liveFirst) return;
      const fallback = Math.round((liveFirst.opacity ?? 1) * 100);
      const n = parseFloat(opacityNum.value);
      const pct = Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : fallback;
      opacityNum.value = String(pct);
      if (opacitySlider) {
        opacitySlider.value = String(Math.max(5, pct));
        opacitySlider.style.setProperty('--slider-pct', `${sliderPercent(Math.max(5, pct), 5, 100)}%`);
      }
      applyOpacity(pct / 100);
    };
    opacityNum?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitOpacityNum(); opacityNum.blur(); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        const liveFirst = resolveLiveFirst();
        opacityNum.value = String(Math.round((liveFirst?.opacity ?? initialOpacity) * 100));
        opacityNum.blur();
      }
    });
    opacityNum?.addEventListener('focus', () => opacityNum.select());
    opacityNum?.addEventListener('change', () => commitOpacityNum());
    opacityNum?.addEventListener('blur', () => commitOpacityNum());

    // Highlight Mode switch (replaces Shape Border toggle for closed shapes)
    const highlightSwitch = this._container.querySelector<HTMLElement>('#prop-highlight-switch');
    highlightSwitch?.addEventListener('click', () => {
      if (!getOriginDoc()) return;
      const liveFirst = resolveLiveFirst();
      const currentlyOn = liveFirst
        ? (liveFirst as any).highlightMode === true
        : highlightSwitch.getAttribute('aria-pressed') === 'true';
      const nextOn = !currentlyOn;
      highlightSwitch.setAttribute('aria-pressed', String(nextOn));
      highlightSwitch.querySelector('.gn-switch')?.classList.toggle('is-on', nextOn);
      executeBatchModify(ann => {
        if (ann.type === 'rectangle' || ann.type === 'ellipse' || ann.type === 'polygon' ||
            ann.type === 'freeform-shape') {
          const a = ann as any;
          if (nextOn) {
            const nextFill = (!a.fillColor || a.fillColor === 'transparent')
              ? (a.strokeColor || '#fef08a')
              : a.fillColor;
            const curOp = a.fillOpacity ?? 1.0;
            const nextOp = (curOp >= 0.85 || curOp <= 0.05) ? 0.35 : curOp;
            return { ...ann, highlightMode: true, outline: false, fillColor: nextFill, fillOpacity: nextOp };
          }
          return { ...ann, highlightMode: false, outline: true };
        }
        return null;
      });
      store.setActivePageIndex(store.activePageIndex);
    });

    // Delete button (grouped by pageIndex so multi-page selections delete cleanly)
    this._container.querySelector('#prop-delete-btn')?.addEventListener('click', () => {
      const liveSelected = resolveLiveSelected();
      if (liveSelected.length === 0) return;
      const byPage = new Map<number, Annotation[]>();
      for (const ann of liveSelected) {
        const list = byPage.get(ann.pageIndex) ?? [];
        list.push(ann);
        byPage.set(ann.pageIndex, list);
      }
      for (const [pageIdx, list] of byPage.entries()) {
        if (list.length > 0) {
          history.execute(new DeleteAnnotationsCommand(pageIdx, list));
        }
      }
      store.clearSelection();
      store.setActivePageIndex(liveSelected[0].pageIndex);
    });

    // Align buttons
    this._container.querySelectorAll('[data-align]').forEach(btn => {
      btn.addEventListener('click', () => {
        const liveSelected = resolveLiveSelected();
        if (liveSelected.length === 0) return;
        const alignType = btn.getAttribute('data-align') as any;
        const aligned = selectionManager.alignAnnotations(liveSelected, alignType);
        const alignedById = new Map(aligned.map(a => [a.id, a]));
        executeBatchModify(ann => alignedById.get(ann.id) ?? null);
        store.setActivePageIndex(store.activePageIndex);
      });
    });

    // Sticky Note specific controls
    const noteTextColInput = this._container.querySelector<HTMLInputElement>('#prop-note-textcolor');
    noteTextColInput?.addEventListener('input', () => {
      if (!getOriginDoc()) return;
      const val = noteTextColInput.value;
      executeBatchModify(ann => {
        if (ann.type === 'sticky-note') {
          return { ...ann, textColor: val, updatedAt: Date.now() };
        }
        return null;
      });
      store.updateToolSettings({ noteTextColor: val });
      store.setActivePageIndex(store.activePageIndex);
    });

    const noteAuthorInput = this._container.querySelector<HTMLInputElement>('#prop-note-author');
    noteAuthorInput?.addEventListener('change', () => {
      if (!getOriginDoc()) return;
      const val = noteAuthorInput.value;
      executeBatchModify(ann => {
        if (ann.type === 'sticky-note') {
          return { ...ann, author: val, updatedAt: Date.now() };
        }
        return null;
      });
      store.updateToolSettings({ noteAuthor: val });
      store.setActivePageIndex(store.activePageIndex);
    });

    this._container.querySelector('#prop-note-collapse-btn')?.addEventListener('click', () => {
      const liveDoc = getOriginDoc();
      if (!liveDoc) return;
      let anyCollapsed = false;
      executeBatchModify(ann => {
        if (ann.type === 'sticky-note') {
          const pageMeta = liveDoc.pages?.[ann.pageIndex];
          const rot = (((store.pageRotations?.[ann.pageIndex] ?? pageMeta?.rotation ?? 0) % 360) + 360) % 360;
          const swapped = rot === 90 || rot === 270;
          const pageW = pageMeta ? (swapped ? pageMeta.height : pageMeta.width) : 0;
          const pageH = pageMeta ? (swapped ? pageMeta.width : pageMeta.height) : 0;
          const next = ann.collapsed
            ? stickyNoteTool.expandStickyNoteForPage(ann, pageW, pageH)
            : stickyNoteTool.collapseStickyNote(ann);
          if (next.collapsed) anyCollapsed = true;
          return next;
        }
        return null;
      });
      if (anyCollapsed) {
        store.setActiveTool('select');
      }
      store.setActivePageIndex(store.activePageIndex);
    });

    // Text / Sticky Note font family tiles
    this._container.querySelectorAll<HTMLElement>('[data-prop-font-fam]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!getOriginDoc()) return;
        const nextFam = btn.getAttribute('data-prop-font-fam');
        if (!nextFam) return;
        this._container.querySelectorAll<HTMLElement>('[data-prop-font-fam]').forEach(el => {
          el.classList.toggle('active', el === btn);
        });
        executeBatchModify(ann => {
          if (ann.type === 'sticky-note') {
            return { ...ann, fontFamily: nextFam, updatedAt: Date.now() };
          }
          if (ann.type === 'text') {
            const measured = textTool.measureTextBox(
              ann.text || '',
              ann.fontSize || 16,
              nextFam,
              ann.padding ?? 8,
              ann.fontWeight,
              ann.fontStyle
            );
            return {
              ...ann,
              fontFamily: nextFam,
              box: {
                x: ann.box.x,
                y: ann.box.y,
                width: measured.width,
                height: measured.height
              },
              updatedAt: Date.now()
            };
          }
          if ('fontFamily' in ann) {
            return { ...ann, fontFamily: nextFam };
          }
          return null;
        });
        store.updateToolSettings({ fontFamily: nextFam });
        store.setActivePageIndex(store.activePageIndex);
      });
    });

    this._container.querySelector('#prop-note-clear-ink-btn')?.addEventListener('click', () => {
      if (!getOriginDoc()) return;
      executeBatchModify(ann => {
        if (ann.type === 'sticky-note' && (ann.strokes?.length ?? 0) > 0) {
          return { ...ann, strokes: [], updatedAt: Date.now() };
        }
        return null;
      });
      store.setActivePageIndex(store.activePageIndex);
    });
  }
}
