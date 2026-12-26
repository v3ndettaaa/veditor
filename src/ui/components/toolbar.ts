/**
 * Floating & Dockable Toolbar Component with Goodnotes-Inspired Popover Cards
 * Clicking a tool reveals its vertical configuration card with a live visual
 * preview stage, icon-first mode tiles, smooth filled sliders, and toggle switches.
 * In-place DOM updates ensure clicking swatches, sliders, or tiles never closes the popup.
 */

import { inkPreview, syncInkPreview, pressureRow } from './ink-preview';
import { penModeMarkup, bindPenModes, syncPenModes } from './pen-modes';
import { setupToolLibrary, syncGroupFaces } from './tool-library';
import { showToast } from './toast';
import { store } from '../../core/store';
import { history, DeleteAnnotationsCommand, ModifyAnnotationCommand } from '../../core/history';
import { editorToolIcon, getIconSvg, renderInkToolIconSvg, renderShapeToolIconSvg } from '../../utils/icons';
import { t, tr } from '../i18n';
import { ToolType, ShapeToolType, isShapeTool, ShapeToolSettings, EraserMode, ToolbarDock, ToolIconStyle, ToolOptionKey, SEGMENT_TOOLS } from '../../core/types';
import { enhanceRangeSliders, isSliderDragging } from '../slider-scrub';
import { COLOR_PICKER_POPOVER_ID, openCustomColorPickerForInput } from './color-picker';
import {
  ALL_TOOLBAR_DROP_TARGETS,
  TOOLBAR_DRAG_THRESHOLD_PX,
  ToolbarDropTarget,
  detectToolbarDropTarget,
  clampToolbarFloatPos,
  isToolbarEdgeDocked,
  isToolbarEdgeBarActive,
  resolveToolbarStateAfterDrag
} from '../toolbar-dock';
import { APP_FONT_OPTIONS, resolveAnnotationFontCss, resolveAnnotationFontFamily } from '../../core/fonts';
import {
  CustomToolbarSlot,
  getSlotMicroBadge,
  getSlotPrimaryColor,
} from '../../core/toolbar-slots';

/** Short labels for tools, reused by Settings → Toolbar. */
export const TOOL_SHORT_LABELS: Record<string, string> = {
  select: 'Select',
  lasso: 'Lasso',
  hand: 'Hand',
  pen: 'Pen',
  highlighter: 'Highlighter',
  eraser: 'Eraser',
  rectangle: 'Rectangle',
  ellipse: 'Ellipse',
  line: 'Line',
  arrow: 'Arrow',
  polygon: 'Polygon',
  text: 'Text',
  'sticky-note': 'Note',
  latex: 'LaTeX Formula',
  link: 'Link',
  stamp: 'Stamp',
  'measure-distance': 'Measure',
  'finger-draw': 'Draw with Finger',
  ruler: 'Virtual Ruler',
  snapshot: 'Snapshot',
  signature: 'Signature',
  scratchpad: 'Scratchpad'
};

export const TOOL_SHORT_LABELS_FA: Record<string, string> = {
  select: 'انتخاب',
  lasso: 'کمندی',
  hand: 'دست (جابه‌جایی)',
  pen: 'قلم',
  highlighter: 'هایلایتر',
  eraser: 'پاک‌کن',
  rectangle: 'مستطیل',
  ellipse: 'بیضی و دایره',
  line: 'خط مستقیم',
  arrow: 'پیکان',
  polygon: 'چندضلعی',
  text: 'جعبه متن',
  'sticky-note': 'یادداشت چسبان',
  latex: 'فرمول LaTeX',
  link: 'لینک',
  stamp: 'مهر و برچسب',
  'measure-distance': 'اندازه‌گیری',
  'finger-draw': 'ترسیم با انگشت',
  ruler: 'خط‌کش مجازی',
  snapshot: 'اسنپ‌شات (برش تصویر)',
  signature: 'امضا',
  scratchpad: 'چرک‌نویس شناور'
};

export function getToolShortLabel(id: string, lang?: 'en' | 'fa'): string {
  const effLang = lang ?? (store.appSettings.language === 'fa' ? 'fa' : 'en');
  if (effLang === 'fa') {
    return TOOL_SHORT_LABELS_FA[id] ?? TOOL_SHORT_LABELS[id] ?? id;
  }
  return TOOL_SHORT_LABELS[id] ?? id;
}

const TOOL_ICON_MAP: Record<string, string> = {
  select: 'select',
  lasso: 'lasso',
  hand: 'hand',
  pen: 'pen',
  highlighter: 'highlighter',
  eraser: 'eraser',
  rectangle: 'rectangle',
  ellipse: 'ellipse',
  line: 'line',
  arrow: 'arrow',
  polygon: 'polygon',
  text: 'text',
  'sticky-note': 'sticky-note',
  latex: 'latex',
  link: 'link',
  stamp: 'stamp',
  'measure-distance': 'measure',
  'finger-draw': 'fingerDraw',
  ruler: 'ruler',
  snapshot: 'snapshot',
  signature: 'signature',
  scratchpad: 'scratchpad',
};

const POPOVER_TOOLS = new Set<string>([
  'pen',
  'highlighter',
  'eraser',
  'rectangle',
  'ellipse',
  'line',
  'arrow',
  'polygon',
  'text',
  'sticky-note',
  'stamp',
  'measure-distance',
]);

/** Display name for a custom toolbar slot (falls back to numbered tool name like "Pen 2"). */
export function getCustomSlotDisplayName(
  slot: CustomToolbarSlot,
  allSlots: CustomToolbarSlot[] = store.customToolbarSlots
): string {
  if (slot.label && slot.label.trim()) return slot.label.trim();
  const base = getToolShortLabel(slot.tool);
  const siblings = allSlots.filter(s => s.tool === slot.tool);
  const idx = siblings.findIndex(s => s.id === slot.id);
  const num = idx >= 0 ? idx + 2 : 2;
  return `${base} ${num}`;
}

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Parses free-typed numeric input, falling back when empty/invalid. */
function clampTypedNumber(raw: string, min: number, max: number, fallback: number): number {
  const n = parseFloat(String(raw ?? '').trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sliderPercent(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
}

/**
 * Built-in swatches for `groupKey` (e.g. "pen"), minus any the user removed
 * from that specific picker. Every swatch — default or custom — can be
 * right-clicked off; `data-remove-key` tells the shared handler which list
 * (the group's hidden-defaults, or the shared custom palette) to update.
 */
function renderDefaultSwatches(groupKey: string, dataAttr: string, swatchClass: string, colors: string[], activeColor: string, extraStyle: string = ''): string {
  const removed = new Set(store.appSettings.removedDefaultColors);
  return colors
    .filter(c => !removed.has(`${groupKey}:${c}`))
    .map(c => `
      <button type="button" class="color-swatch ${swatchClass} ${activeColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}"
              style="background-color:${c};${extraStyle}" data-${dataAttr}="${c}" data-remove-key="default:${groupKey}:${c}"
              title="${c} \u2014 right-click to remove" aria-label="${c}"
              aria-pressed="${activeColor.toLowerCase() === c.toLowerCase()}"></button>
    `).join('');
}

/**
 * Extra swatches for the user's own saved colors (`appSettings.customPalette`),
 * shared by every pen/highlighter/shape/text color picker so "my colors"
 * follow the user across tools instead of being siloed or re-typed each time.
 */
function renderCustomPaletteSwatches(dataAttr: string, swatchClass: string, activeColor: string): string {
  return store.appSettings.customPalette.map(c => `
    <button type="button" class="color-swatch ${swatchClass} custom-palette-swatch" style="background-color:${c};"
            data-${dataAttr}="${c}" data-remove-key="custom:${c}"
            title="${c} \u2014 right-click to remove from My Colors" aria-label="${c}"
            aria-pressed="${activeColor.toLowerCase() === c.toLowerCase()}"></button>
  `).join('');
}

/** "+" affordance that opens a native color picker (seeded at the tool's current color) and saves the chosen color into the shared custom palette. */
function renderAddToPaletteButton(seed: string = '#000000'): string {
  const safeSeed = /^#[0-9a-fA-F]{6}$/.test(seed) ? seed : '#000000';
  return `
    <button type="button" class="color-swatch add-to-palette-btn" data-add-palette-trigger title="Pick a color to save to My Colors">+</button>
    <input type="color" class="add-to-palette-input" data-add-palette-input value="${safeSeed}" style="position:absolute; width:1px; height:1px; opacity:0; pointer-events:none;">
  `;
}

/** Validates free-typed hex colors (`#rrggbb`, `#rgb`, with/without `#`). */
function parseHexColor(raw: string): string | null {
  let h = String(raw ?? '').trim().toLowerCase();
  if (!h) return null;
  if (h[0] !== '#') h = '#' + h;
  if (/^#[0-9a-f]{3}$/.test(h)) {
    h = '#' + h.slice(1).split('').map(c => c + c).join('');
  }
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
}

function shapePreviewStrokeWidth(width: number): number {
  return Math.max(1.5, Math.min(6.5, 1.2 + width * 0.22));
}

function shapeDashArray(style: string, width: number): string {
  const sw = shapePreviewStrokeWidth(width);
  if (style === 'dashed') return `${(sw * 1.45).toFixed(1)} ${(sw * 1.85).toFixed(1)}`;
  if (style === 'dotted') return `0.1 ${(sw * 1.95).toFixed(1)}`;
  return 'none';
}

export class ToolbarComponent {
  private _container: HTMLElement;
  private _lastActiveTool: ToolType | null = null;
  private _lastActiveSlotId: string | null = null;
  private _lastSelectedCount: number = 0;
  private _lastActiveDocId: string | null = null;
  private _lastHasDoc: boolean = false;
  private _lastLayoutKey: string = '';
  private _lastDock: ToolbarDock | null = null;
  private _lastEdgeBar: boolean = false;
  private _lastFloatKey: string = '';
  private _lastLang: string = '';
  private _lastToolIconStyle: ToolIconStyle = 'colored';
  private _lastReadOnly: boolean = false;
  private _pinnedKey: string | null = null;
  private _activatingButton = false;
  private _closingPopover: Animation | null = null;
  private _lastToolClick: { key: string; time: number } | null = null;
  private static readonly POPOVER_DBLCLICK_MS = 400;
  private _renderSeq: number = 0;
  private _hostedPopover: { card: HTMLElement; wrapper: HTMLElement; homeParent: HTMLElement } | null = null;
  private _scrollResizeObserver: ResizeObserver | null = null;
  private _scrollAnchorRaf: number | null = null;
  private _settleTimer: number | null = null;

  constructor(container: HTMLElement) {
    this._container = container;
    store.subscribe(() => this.onStoreUpdate());
    this.render();

    // Capture before the canvas, PDF forms, touch gestures and mapped pen buttons.
    window.addEventListener('pointerdown', (e) => {
      if (!this._pinnedKey || isSliderDragging() || !(e.target instanceof Element)) return;
      const viewport = e.target.closest<HTMLElement>('#document-scroll-container');
      if (!viewport) return;
      e.preventDefault();
      e.stopPropagation();
      // Keep the release and compatibility click off the underlying page too.
      try {
        viewport.setPointerCapture(e.pointerId);
      } catch { /* Synthetic tip transitions may have no native pointer. */ }
      this._lastToolClick = null;
      this.unpinAll();
      viewport.focus({ preventScroll: true });
    }, true);

    // Clicking anywhere outside the toolbar closes pinned cards
    document.addEventListener('pointerdown', (e) => {
      if (isSliderDragging()) return;
      const target = e.target as Element | null;
      if (target?.closest?.(`#${COLOR_PICKER_POPOVER_ID}`)) return;
      if (!this._container.contains(e.target as Node)) {
        this._lastToolClick = null;
        this.unpinAll();
      }
    });

    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !this._pinnedKey || e.defaultPrevented || isSliderDragging()) return;
      if (document.getElementById(COLOR_PICKER_POPOVER_ID)) return;
      this._lastToolClick = null;
      this.unpinAll();
    });

    window.addEventListener('resize', () => {
      if (store.appSettings.toolbarDock === 'float') {
        this.applyFloatingPosition();
      }
      this.scheduleScrollAnchorSync();
      if (this._pinnedKey) {
        const wrapper = this._container.querySelector<HTMLElement>(`.tool-btn-wrapper[data-wrapper-key="${this._pinnedKey}"]`);
        if (wrapper) this.positionPopover(wrapper);
      }
    });
  }

  private getStructuralLayoutKey(): string {
    return store.toolbarGroupRevision + ':' + store.toolbarProfileName + ':' + store.textOnlySelection + JSON.stringify(
      store.toolbarLayout.map(l => ({
        id: l.id,
        visible: l.visible,
        label: l.customSlot?.label ?? '',
      }))
    );
  }

  private onStoreUpdate(): void {
    const activeDocId = store.activeDocument?.id ?? null;
    const docChanged = activeDocId !== this._lastActiveDocId;
    const hasDoc = activeDocId !== null;
    const activeTool = store.activeTool;
    const activeSlotId = store.activeToolbarSlotId;
    const selectedCount = store.selectedAnnotationIds.size;
    const layoutKey = this.getStructuralLayoutKey();
    const dock = store.appSettings.toolbarDock;
    const edgeBar = isToolbarEdgeBarActive(dock, store.appSettings.toolbarEdgeBar);
    const floatKey = dock === 'float' ? JSON.stringify(store.appSettings.toolbarFloatPos ?? null) : '';
    const lang = store.appSettings.language;
    const toolIconStyle = store.appSettings.toolIconStyle ?? 'colored';
    const readOnly = store.isActiveDocumentReadOnly;

    if (docChanged) {
      this._lastActiveDocId = activeDocId;
      this._activatingButton = false;
      this._lastToolClick = null;
      this.unpinAll(false);
    }

    const isStructuralChange =
      hasDoc !== this._lastHasDoc ||
      readOnly !== this._lastReadOnly ||
      selectedCount !== this._lastSelectedCount ||
      layoutKey !== this._lastLayoutKey ||
      dock !== this._lastDock ||
      edgeBar !== this._lastEdgeBar ||
      floatKey !== this._lastFloatKey ||
      lang !== this._lastLang ||
      toolIconStyle !== this._lastToolIconStyle;

    if (!isSliderDragging() && isStructuralChange) {
      this._lastHasDoc = hasDoc;
      this._lastReadOnly = readOnly;
      this._lastActiveTool = activeTool;
      this._lastActiveSlotId = activeSlotId;
      this._lastSelectedCount = selectedCount;
      this._lastLayoutKey = layoutKey;
      this._lastDock = dock;
      this._lastEdgeBar = edgeBar;
      this._lastFloatKey = floatKey;
      this._lastLang = lang;
      this._lastToolIconStyle = toolIconStyle;
      this.render();
    } else if (
      !isSliderDragging() &&
      hasDoc &&
      (docChanged || activeTool !== this._lastActiveTool || activeSlotId !== this._lastActiveSlotId)
    ) {
      this.syncActiveToolInPlace(activeTool, activeSlotId);
    } else {
      this.updateIndicators();
    }
  }

  /**
   * Switches the active tool/slot indicator in-place so clicking any tool while
   * the toolbar is scrolled never tears down `.toolbar-scroll-area` or resets
   * its scroll offset back to the top.
   */
  private syncActiveToolInPlace(activeTool: ToolType, activeSlotId: string | null): void {
    this._lastActiveTool = activeTool;
    this._lastActiveSlotId = activeSlotId;

    const isMeasureActive =
      activeTool === 'measure-distance' ||
      activeTool === 'measure-area' ||
      activeTool === 'measure-angle';

    this._container.querySelectorAll<HTMLElement>('.toolbar-main-row .tool-btn').forEach(btn => {
      const slotId = btn.getAttribute('data-slot-id');
      if (slotId) {
        btn.classList.toggle('active', slotId === activeSlotId);
        return;
      }
      const rawTool = btn.getAttribute('data-tool');
      if (rawTool === 'finger-draw') return;
      if (rawTool === 'ruler') {
        btn.classList.toggle('active', store.rulerOpen);
        return;
      }
      const isMatch = !activeSlotId && (
        (rawTool === activeTool && !store.textOnlySelection) ||
        (rawTool === 'text-select' && store.textOnlySelection) ||
        (rawTool === 'measure-distance' && isMeasureActive)
      );
      btn.classList.toggle('active', isMatch);
    });

    syncGroupFaces(this._container);
    // Tool switched without a click (shortcut/canvas): drop any focus ring
    // stranded on a now-inactive button — the highlight must follow the
    // active tool, not whichever button was last clicked.
    const focusedBtn = this._container.querySelector<HTMLElement>('.tool-btn:focus');
    if (focusedBtn && !focusedBtn.classList.contains('active')) {
      focusedBtn.blur();
    }

    if (!this._activatingButton && this._pinnedKey) {
      this.unpinAll();
    }

    this._container.querySelectorAll<HTMLElement>('.tool-btn-wrapper.is-pinned').forEach(el => {
      if (el.getAttribute('data-wrapper-key') !== this._pinnedKey) {
        el.classList.remove('is-pinned');
      }
    });

    if (this._pinnedKey && !store.isActiveDocumentReadOnly) {
      const wrapper = this._container.querySelector<HTMLElement>(
        `.tool-btn-wrapper[data-wrapper-key="${this._pinnedKey}"]`
      );
      if (wrapper) {
        wrapper.classList.add('is-pinned');
        this.positionPopover(wrapper);
        const expectedKey = this._pinnedKey;
        requestAnimationFrame(() => {
          if (this._pinnedKey === expectedKey && wrapper.isConnected) {
            this.positionPopover(wrapper);
          }
        });
      }
    }

    this.updateIndicators();
  }

  private syncPopoverTitle(card: HTMLElement, wrapper: HTMLElement | null): void {
    const titleEl = card.querySelector<HTMLElement>('.gn-card-title');
    if (!titleEl) return;
    if (!titleEl.dataset.defaultTitle) {
      titleEl.dataset.defaultTitle = titleEl.textContent || '';
    }
    const slotId = wrapper?.dataset.slotId;
    let nameBar = card.querySelector<HTMLElement>('.gn-slot-name-bar');
    if (slotId) {
      const slot = store.getCustomToolbarSlot(slotId);
      if (slot) {
        const displayName = getCustomSlotDisplayName(slot);
        titleEl.textContent = displayName;
        if (!nameBar) {
          const header = card.querySelector<HTMLElement>('.gn-card-header');
          if (header) {
            nameBar = document.createElement('div');
            nameBar.className = 'gn-slot-name-bar';
            nameBar.innerHTML = `
              <label class="gn-slot-name-label">${tr('Name', 'نام')}</label>
              <input type="text" class="gn-slot-name-input" maxlength="40" placeholder="${tr('Custom tool name', 'نام دلخواه ابزار')}" aria-label="${tr('Custom tool name', 'نام دلخواه ابزار')}" />
            `;
            header.insertAdjacentElement('afterend', nameBar);
            const input = nameBar.querySelector<HTMLInputElement>('.gn-slot-name-input');
            input?.addEventListener('click', (e) => e.stopPropagation());
            input?.addEventListener('keydown', (e) => {
              e.stopPropagation();
              if (e.key === 'Enter' || e.key === 'Escape') {
                input.blur();
              }
            });
            input?.addEventListener('input', () => {
              const activeId = nameBar?.dataset.boundSlotId;
              if (!activeId) return;
              const val = input.value.trim();
              store.updateCustomToolbarSlot(activeId, { label: val });
              const refreshed = store.getCustomToolbarSlot(activeId);
              if (refreshed) {
                const nextName = getCustomSlotDisplayName(refreshed);
                titleEl.textContent = nextName;
                const btn = this._container.querySelector<HTMLElement>(
                  `.tool-btn-wrapper[data-wrapper-key="${activeId}"] > .tool-btn`
                );
                if (btn) {
                  btn.setAttribute('title', nextName);
                  btn.setAttribute('aria-label', nextName);
                }
              }
            });
          }
        }
        if (nameBar) {
          nameBar.hidden = false;
          nameBar.dataset.boundSlotId = slotId;
          const input = nameBar.querySelector<HTMLInputElement>('.gn-slot-name-input');
          if (input && document.activeElement !== input) {
            input.value = slot.label || '';
            input.placeholder = displayName;
          }
        }
        return;
      }
    }
    titleEl.textContent = titleEl.dataset.defaultTitle;
    if (nameBar) {
      nameBar.hidden = true;
      delete nameBar.dataset.boundSlotId;
    }
  }

  private restoreHostedPopover(): void {
    this._closingPopover?.cancel();
    this._closingPopover = null;
    if (!this._hostedPopover) return;
    const { card, homeParent } = this._hostedPopover;
    card.inert = false;
    card.classList.remove('is-pinned', 'is-slider-dragging');
    card.removeAttribute('data-popover-side');
    card.style.position = '';
    card.style.top = '';
    card.style.bottom = '';
    card.style.left = '';
    card.style.right = '';
    this.syncPopoverTitle(card, null);
    const bank = this._container.querySelector<HTMLElement>('.toolbar-popover-bank');
    if (homeParent.isConnected && card.parentElement !== homeParent) {
      homeParent.appendChild(card);
    } else if (bank && card.parentElement !== bank) {
      bank.appendChild(card);
    }
    this._hostedPopover = null;
  }

  private unpinAll(animate = true): void {
    if (this._pinnedKey) {
      this._pinnedKey = null;
      this._container.querySelectorAll('.tool-btn-wrapper.is-pinned').forEach(el => {
        el.classList.remove('is-pinned');
      });
    }
    const card = this._hostedPopover?.card;
    if (!animate || !card || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.restoreHostedPopover();
      return;
    }
    if (this._closingPopover) return;
    // Keep the positioned card in its layer during exit, but release all input immediately.
    card.inert = true;
    const current = getComputedStyle(card);
    const from = { opacity: current.opacity, transform: current.transform };
    card.classList.remove('is-pinned', 'is-slider-dragging');
    const exit = card.animate([from, { opacity: 0, transform: 'var(--popover-offset) scale(.97)' }],
      { duration: 150, easing: 'ease-in', fill: 'both' });
    this._closingPopover = exit;
    exit.onfinish = () => {
      if (this._closingPopover === exit) this.restoreHostedPopover();
    };
  }

  private applyFloatingPosition(): void {
    const dock = store.appSettings.toolbarDock;
    if (dock !== 'float') {
      this._container.style.left = '';
      this._container.style.top = '';
      this._container.style.right = '';
      this._container.style.bottom = '';
      this._container.style.transform = '';
      return;
    }
    const pos = store.appSettings.toolbarFloatPos;
    const headerHeight = document.querySelector<HTMLElement>('.app-header')?.getBoundingClientRect().bottom || 52;
    const fallbackX = Math.max(16, Math.round((window.innerWidth - (this._container.offsetWidth || 620)) / 2));
    const fallbackY = Math.max(headerHeight + 10, 76);
    const bw = this._container.offsetWidth || 620;
    const bh = this._container.offsetHeight || 52;
    const clamped = clampToolbarFloatPos(
      pos?.x ?? fallbackX,
      pos?.y ?? fallbackY,
      bw,
      bh,
      window.innerWidth,
      window.innerHeight,
      headerHeight
    );
    this._container.style.left = `${clamped.x}px`;
    this._container.style.top = `${clamped.y}px`;
    this._container.style.right = 'auto';
    this._container.style.bottom = 'auto';
    this._container.style.transform = 'none';
  }

  /**
   * Anchors the Goodnotes vertical popover card directly to its trigger button
   * while clamping horizontally/vertically so it never clips off the screen.
   */
  private positionPopover(wrapper: HTMLElement): void {
    if (this._closingPopover) this.restoreHostedPopover();
    const canonicalTool = wrapper.dataset.wrapperTool;
    const card =
      this._hostedPopover?.wrapper === wrapper
        ? this._hostedPopover.card
        : (canonicalTool
            ? this._container.querySelector<HTMLElement>(`.tool-hover-card[data-popover-for="${canonicalTool}"]`)
            : null) || wrapper.querySelector<HTMLElement>('.tool-hover-card');
    const btn = wrapper.querySelector<HTMLElement>('.tool-btn');
    const row = this._container.querySelector<HTMLElement>('.toolbar-main-row');
    if (!card || !btn || !row) return;

    this.syncPopoverTitle(card, wrapper);

    const dock = store.appSettings.toolbarDock;
    const layer = this._container.querySelector<HTMLElement>('.toolbar-popover-layer');
    // Always hoist open popovers into the viewport-fixed layer so they anchor on
    // exact whole CSS pixels and never inherit subpixel offsets from centered toolbars.
    const shouldHoist = Boolean(layer);

    if (shouldHoist && layer) {
      if (this._hostedPopover && this._hostedPopover.wrapper !== wrapper) {
        this.restoreHostedPopover();
      }
      const homeParent =
        this._hostedPopover?.wrapper === wrapper
          ? this._hostedPopover.homeParent
          : (card.parentElement || this._container.querySelector<HTMLElement>('.toolbar-popover-bank') || wrapper);
      if (card.parentElement !== layer) {
        layer.appendChild(card);
      }
      this._hostedPopover = { card, wrapper, homeParent };
      const wrapperKey = wrapper.dataset.wrapperKey || wrapper.dataset.wrapperTool;
      if (wrapper.classList.contains('is-pinned') || (wrapperKey && this._pinnedKey === wrapperKey)) {
        card.classList.add('is-pinned');
      }
    } else if (this._hostedPopover?.wrapper === wrapper) {
      this.restoreHostedPopover();
    }

    if (canonicalTool && isShapeTool(canonicalTool)) {
      this.updateShapeCardIndicators(card, canonicalTool, wrapper.dataset.slotId ?? null);
    }

    const rowRect = row.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const cardWidth = card.offsetWidth || 316;
    const cardHeight = card.offsetHeight || 380;

    if (dock === 'left' || dock === 'right') {
      card.removeAttribute('data-popover-side');
      // Viewport-fixed anchoring inside .toolbar-popover-layer (sibling outside
      // .toolbar-main-row) escapes both overflow-y scrolling and backdrop-filter
      // containing blocks so side popovers are never clipped in capsule or edge-bar mode.
      card.style.position = 'fixed';
      card.style.bottom = 'auto';
      const btnCenterY = btnRect.top + btnRect.height / 2;
      const minTop = 10;
      const maxTop = Math.max(minTop, window.innerHeight - cardHeight - 10);
      const topPx = Math.max(minTop, Math.min(maxTop, btnCenterY - 44));
      card.style.top = `${Math.round(topPx)}px`;
      if (dock === 'left') {
        card.style.left = `${Math.round(rowRect.right + 12)}px`;
        card.style.right = 'auto';
      } else {
        card.style.right = `${Math.round(window.innerWidth - rowRect.left + 12)}px`;
        card.style.left = 'auto';
      }
      const arrowY = Math.max(18, Math.min(cardHeight - 18, btnCenterY - topPx));
      card.style.setProperty('--gn-arrow-pos', `${Math.round(arrowY)}px`);
      return;
    }

    if (shouldHoist) {
      card.style.position = 'fixed';
      const btnCenterX = btnRect.left + btnRect.width / 2;
      const minLeft = 10;
      const maxLeft = Math.max(minLeft, window.innerWidth - cardWidth - 10);
      const leftPx = Math.max(minLeft, Math.min(maxLeft, btnCenterX - cardWidth / 2));
      card.style.left = `${Math.round(leftPx)}px`;
      card.style.right = 'auto';

      if (dock === 'float') {
        const fitsBelow = rowRect.bottom + 12 + cardHeight <= window.innerHeight - 10;
        const fitsAbove = rowRect.top - 12 - cardHeight >= 60;
        const side = !fitsBelow && fitsAbove ? 'above' : 'below';
        card.dataset.popoverSide = side;
        if (side === 'above') {
          card.style.top = 'auto';
          card.style.bottom = `${Math.round(window.innerHeight - rowRect.top + 12)}px`;
        } else {
          card.style.top = `${Math.round(rowRect.bottom + 12)}px`;
          card.style.bottom = 'auto';
        }
      } else if (dock === 'bottom') {
        card.removeAttribute('data-popover-side');
        card.style.top = 'auto';
        card.style.bottom = `${Math.round(window.innerHeight - rowRect.top + 12)}px`;
      } else {
        card.removeAttribute('data-popover-side');
        card.style.top = `${Math.round(rowRect.bottom + 12)}px`;
        card.style.bottom = 'auto';
      }
      const arrowX = Math.max(22, Math.min(cardWidth - 22, btnCenterX - leftPx));
      card.style.setProperty('--gn-arrow-pos', `${Math.round(arrowX)}px`);
      return;
    }

    card.style.position = '';
    card.style.bottom = '';
    if (dock === 'float') {
      const fitsBelow = rowRect.bottom + 12 + cardHeight <= window.innerHeight - 10;
      const fitsAbove = rowRect.top - 12 - cardHeight >= 60;
      const side = !fitsBelow && fitsAbove ? 'above' : 'below';
      card.dataset.popoverSide = side;
    } else {
      card.removeAttribute('data-popover-side');
    }

    const btnCenterX = (btnRect.left - rowRect.left) + btnRect.width / 2;
    let leftPx = btnCenterX - cardWidth / 2;
    const minLeft = 10 - rowRect.left;
    const maxLeft = window.innerWidth - cardWidth - 10 - rowRect.left;
    leftPx = Math.max(minLeft, Math.min(maxLeft, leftPx));

    card.style.left = `${Math.round(leftPx)}px`;
    card.style.right = 'auto';
    card.style.top = '';
    const arrowX = Math.max(22, Math.min(cardWidth - 22, btnCenterX - leftPx));
    card.style.setProperty('--gn-arrow-pos', `${Math.round(arrowX)}px`);
  }

  private renderCustomSlotWrapper(
    slot: CustomToolbarSlot,
    allSlots: CustomToolbarSlot[],
    activeSlotId: string | null
  ): string {
    const isActive = activeSlotId === slot.id;
    const isPinned = this._pinnedKey === slot.id;
    const displayName = getCustomSlotDisplayName(slot, allSlots);
    const iconName = TOOL_ICON_MAP[slot.tool] ?? 'pen';
    const toolIconStyle = store.appSettings.toolIconStyle;
    const isShape = isShapeTool(slot.tool);
    const isInk = slot.tool === 'pen' || slot.tool === 'highlighter';
    const primaryColor = isShape ? null : getSlotPrimaryColor(slot);
    const iconHtml = isShape
      ? renderShapeToolIconSvg(slot.tool as ShapeToolType, store.getEffectiveShapeSettings(slot.tool as ShapeToolType, slot.id), 18)
      : isInk
        ? renderInkToolIconSvg(slot.tool as 'pen' | 'highlighter', primaryColor ?? undefined, 18, 2, toolIconStyle)
        : editorToolIcon(iconName, toolIconStyle);
    const showColorDot = !isShape && !isInk && Boolean(primaryColor);
    const badge = getSlotMicroBadge(slot);
    const hasPopover = POPOVER_TOOLS.has(slot.tool);

    return `
      <div class="tool-btn-wrapper is-custom-slot ${isInk ? 'is-ink-slot' : ''} ${isPinned ? 'is-pinned' : ''}"
           data-wrapper-key="${slot.id}"
           data-wrapper-tool="${slot.tool}"
           data-slot-id="${slot.id}">
        <button class="tool-btn ${hasPopover ? 'has-popover' : ''} ${isActive ? 'active' : ''}"
                data-tool="${slot.tool}"
                data-slot-id="${slot.id}"
                title="${escapeHtmlAttr(displayName)}"
                aria-label="${escapeHtmlAttr(displayName)}">
          ${iconHtml}
          ${showColorDot ? `<span class="tool-color-dot custom-slot-dot" style="background-color:${primaryColor};"></span>` : ''}
          ${badge ? `<span class="tool-slot-badge ${isInk ? 'is-ink-badge' : ''}">${escapeHtmlAttr(badge)}</span>` : ''}
          ${hasPopover ? `<span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>` : ''}
        </button>
      </div>
    `;
  }

  public render(): void {
    this._renderSeq++;
    this.restoreHostedPopover();
    const prevScrollArea = this._container.querySelector<HTMLElement>('.toolbar-scroll-area');
    const prevScrollTop = prevScrollArea?.scrollTop ?? 0;
    const prevScrollLeft = prevScrollArea?.scrollLeft ?? 0;
    const dock = store.appSettings.toolbarDock;
    const isEdgeDocked = isToolbarEdgeDocked(dock);
    const isEdgeBar = isToolbarEdgeBarActive(dock, store.appSettings.toolbarEdgeBar);

    this._container.dataset.dock = dock;
    this._container.dataset.edgeBar = isEdgeBar ? 'true' : 'false';
    document.body.dataset.toolbarDock = dock;

    if (!store.activeDocument) {
      document.body.dataset.toolbarEdgeBar = 'false';
      this._container.style.display = 'none';
      return;
    }
    document.body.dataset.toolbarEdgeBar = isEdgeBar ? 'true' : 'false';
    this._container.style.display = '';

    const activeTool = store.activeTool;
    const activeSlotId = store.activeToolbarSlotId;
    const customSlots = store.customToolbarSlots.map(
      slot => store.getEffectiveCustomToolbarSlot(slot.id) ?? slot
    );
    const s = store.toolSettings;
    const builtinS = store.getBuiltinToolSettings();
    const selectedIds = Array.from(store.selectedAnnotationIds);

    const readOnly = store.isActiveDocumentReadOnly;
    this._container.classList.toggle('is-read-only', readOnly);
    if (readOnly && this._pinnedKey) {
      this.unpinAll();
    }
    this._lastActiveDocId = store.activeDocument?.id ?? null;
    this._lastReadOnly = readOnly;
    this._lastActiveTool = activeTool;
    this._lastActiveSlotId = activeSlotId;
    this._lastSelectedCount = selectedIds.length;
    this._lastLayoutKey = this.getStructuralLayoutKey();
    this._lastDock = dock;
    this._lastEdgeBar = isEdgeBar;
    this._lastFloatKey = dock === 'float'
      ? JSON.stringify(store.appSettings.toolbarFloatPos ?? null)
      : '';
    this._lastLang = store.appSettings.language;
    const toolIconStyle = store.appSettings.toolIconStyle ?? 'colored';
    const toolIcon = (name: string) => editorToolIcon(name, toolIconStyle);
    this._lastToolIconStyle = toolIconStyle;

    const handleTitle = isEdgeDocked
      ? (isEdgeBar
          ? tr('Drag to reposition · Click to detach to floating capsule', 'بکشید برای جابه‌جایی · کلیک برای بازگشت به حالت کپسولی')
          : tr('Drag to reposition · Click to attach as full-edge bar', 'بکشید برای جابه‌جایی · کلیک برای چسباندن به لبه صفحه'))
      : tr('Drag to move anywhere or drop on an edge target', 'بکشید تا نوار ابزار را جابه‌جا کنید یا به لبه‌ها بچسبانید');
    const scrollStartTitle = tr('Scroll to beginning of toolbar', 'رفتن به ابتدای نوار ابزار');
    const scrollEndTitle = tr('Scroll to end of toolbar', 'رفتن به انتهای نوار ابزار');

    const penColors = ['#000000', '#ffffff', '#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6'];
    const penWidths = [1, 2, 4, 8, 14];

    const hlColors = ['#fef08a', '#86efac', '#f472b6', '#7dd3fc', '#fdba74', '#d8b4fe'];
    const hlWidths = [10, 20, 32, 48];

    const textColors = ['#000000', '#ffffff', '#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6'];
    const textSizes = [12, 14, 18, 24, 32, 48];

    const hlOpacityPct = Math.round((s.highlighterOpacity ?? 0.45) * 100);

    this._container.innerHTML = `
      <div class="toolbar-main-row">
        <button type="button" class="toolbar-drag-handle ${isEdgeBar ? 'is-edge-active' : ''}" title="${escapeHtmlAttr(handleTitle)}" aria-label="${escapeHtmlAttr(handleTitle)}" ${isEdgeDocked ? `aria-pressed="${isEdgeBar}"` : ''}>
          ${getIconSvg('moreVertical', 14)}
        </button>

        <div class="toolbar-fixed-nav" role="group" aria-label="${tr('Navigation tools', 'ابزارهای ناوبری')}"></div>

        <button type="button"
                class="toolbar-separator toolbar-scroll-anchor"
                data-scroll-anchor="start"
                data-anchor-active="false"
                tabindex="-1"
                aria-hidden="true"
                disabled
                title="${escapeHtmlAttr(scrollStartTitle)}"
                aria-label="${escapeHtmlAttr(scrollStartTitle)}">
          <span class="toolbar-anchor-hinge" aria-hidden="true">
            <span class="toolbar-anchor-arm toolbar-anchor-arm-a"></span>
            <span class="toolbar-anchor-arm toolbar-anchor-arm-b"></span>
          </span>
        </button>

        <div class="toolbar-scroll-area">
        <!-- Selection Tool -->
        <div class="tool-btn-wrapper ${this._pinnedKey === 'select' ? 'is-pinned' : ''}" data-wrapper-key="select" data-wrapper-tool="select">
          <button class="tool-btn ${activeTool === 'select' && !store.textOnlySelection ? 'active' : ''}" data-tool="select" title="${t('tools.select')}">
            ${toolIcon('select')}
          </button>
          ${selectedIds.length > 0 ? `
            <div class="tool-hover-card gn-popover gn-popover-compact" data-popover-for="select">
              <div class="gn-popover-arrow"></div>
              <div class="gn-card-header">
                <span class="gn-card-title">${selectedIds.length} ${tr('Selected', 'مورد انتخاب‌شده')}</span>
              </div>
              <div class="gn-section">
                <button id="del-selected-btn" class="danger-btn" style="width:100%;">
                  ${getIconSvg('trash', 14)} ${tr('Delete Selected', 'حذف موارد انتخابی')}
                </button>
              </div>
            </div>
          ` : ''}
        </div>

        <!-- Hand / Pan Tool -->
        <button class="tool-btn ${!activeSlotId && activeTool === 'hand' ? 'active' : ''}" data-tool="hand" title="${t('tools.hand')}" style="cursor:grab;">
          ${toolIcon('hand')}
        </button>

        <!-- Lasso Select Tool -->
        <button class="tool-btn ${!activeSlotId && activeTool === 'lasso' ? 'active' : ''}" data-tool="lasso" title="${t('tools.lasso')}">
          ${toolIcon('lasso')}
        </button>

        <div class="toolbar-separator"></div>

        <!-- Drawing & Ink Group -->
        <div class="toolbar-group">
          <!-- Pen with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'pen' ? 'is-pinned' : ''}" data-wrapper-key="pen" data-wrapper-tool="pen">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'pen' ? 'active' : ''}" data-tool="pen" title="${t('tools.pen')}">
              ${renderInkToolIconSvg('pen', builtinS.penColor, 18, 2, toolIconStyle)}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="pen">
              <div class="gn-popover-arrow"></div>

              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.pen')}</span>
                <span class="gn-card-meta pen-meta-badge">${s.penWidth}px</span>
              </div>

              ${inkPreview('pen')}
              ${penModeMarkup(s)}

              <!-- Cursor Mode Visual Icon Tiles (replaces plain text buttons) -->
              <div class="gn-section">
                <div class="gn-tile-grid cols-4" role="group" aria-label="${tr('Drawing cursor', 'نشانگر قلم')}">
                  <button type="button" class="gn-icon-tile mode-toggle-btn cursor-toggle-btn ${(s.drawingCursor || 'pen') === 'pen' ? 'active' : ''}" data-drawing-cursor="pen" title="${tr('Stylus Pen Cursor', 'نشانگر قلم')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorPen', 20)}</span>
                    <span class="gn-tile-label">${tr('Pen', 'قلم')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn cursor-toggle-btn ${s.drawingCursor === 'dot' ? 'active' : ''}" data-drawing-cursor="dot" title="${tr('Precision Dot Cursor', 'نشانگر نقطه‌ای دقیق')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorDot', 20)}</span>
                    <span class="gn-tile-label">${tr('Dot', 'نقطه')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn cursor-toggle-btn ${s.drawingCursor === 'circle' ? 'active' : ''}" data-drawing-cursor="circle" title="${tr('Brush Circle Cursor', 'نشانگر دایره‌ای')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCircle', 20)}</span>
                    <span class="gn-tile-label">${tr('Circle', 'دایره')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn cursor-toggle-btn ${s.drawingCursor === 'crosshair' ? 'active' : ''}" data-drawing-cursor="crosshair" title="${tr('Crosshair Cursor', 'نشانگر به‌علاوه')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCrosshair', 20)}</span>
                    <span class="gn-tile-label">${tr('Cross', 'به‌علاوه')}</span>
                  </button>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Stroke Size: Quick Dots + Editable Input + Smooth Slider -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Stroke Size', 'ضخامت قلم')}</span>
                  <div class="gn-size-header-controls">
                    <div class="size-pills-group gn-dots-strip">
                      ${penWidths.map(w => `
                        <button type="button" class="size-pill pen-pill gn-dot-btn ${s.penWidth === w ? 'active' : ''}" data-pen-width="${w}" title="${w}px">
                          <span class="size-dot" style="width:${Math.min(14, Math.max(3.5, w * 1.15))}px; height:${Math.min(14, Math.max(3.5, w * 1.15))}px;"></span>
                        </button>
                      `).join('')}
                    </div>
                    <div class="gn-num-badge">
                      <input type="number" id="hover-pen-width-input" class="size-readout size-type-input pen-readout"
                             min="1" max="50" step="1" value="${s.penWidth}" title="${tr('Type any width (1-50px)', 'وارد کردن ضخامت (۱ تا ۵۰ پیکسل)')}" aria-label="${tr('Pen width', 'ضخامت قلم')}">
                      <span class="gn-unit">px</span>
                    </div>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" id="hover-pen-width-slider" class="gn-range-slider pen-width-slider"
                         min="1" max="50" step="1" value="${s.penWidth}"
                         style="--slider-pct:${sliderPercent(s.penWidth, 1, 50)}%" aria-label="${tr('Pen width slider', 'نوار ضخامت قلم')}">
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Ink Colors -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Ink Color', 'رنگ جوهر')}</span>
                  <input type="text" id="hover-pen-color-hex" class="hex-type-input" value="${s.penColor}"
                         spellcheck="false" maxlength="7" title="${tr('Type any hex color, e.g. #4f46e5', 'کد هگز رنگ را وارد کنید')}" aria-label="${tr('Pen color hex', 'کد رنگ قلم')}">
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  ${renderDefaultSwatches('pen', 'pen-color', 'pen-swatch', penColors, s.penColor)}
                  ${renderCustomPaletteSwatches('pen-color', 'pen-swatch', s.penColor)}
                  ${renderAddToPaletteButton(s.penColor)}
                  <div class="color-picker-wrapper" title="${tr('Custom color picker', 'انتخاب رنگ دلخواه')}">
                    <input type="color" id="hover-pen-color-picker" class="color-picker-input" value="${s.penColor}">
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Highlighter with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'highlighter' ? 'is-pinned' : ''}" data-wrapper-key="highlighter" data-wrapper-tool="highlighter">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'highlighter' ? 'active' : ''}" data-tool="highlighter" title="${t('tools.highlighter')}">
              ${renderInkToolIconSvg('highlighter', builtinS.highlighterColor, 18, 2, toolIconStyle)}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="highlighter">
              <div class="gn-popover-arrow"></div>

              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.highlighter')}</span>
                <span class="gn-card-meta hl-meta-badge">${s.highlighterWidth}px · ${hlOpacityPct}%</span>
              </div>

              ${inkPreview('highlighter')}

              <!-- Tip Shape Visual Cards -->
              <div class="gn-section">
                <div class="gn-tile-grid cols-3" role="group" aria-label="${tr('Highlighter tip shape', 'شکل نوک هایلایتر')}">
                  <button type="button" class="gn-icon-tile mode-toggle-btn hl-tip-btn ${(s.highlighterTipShape || 'round') === 'round' ? 'active' : ''}" data-hl-tip="round" title="${tr('Round Marker Tip', 'نوک گرد')}">
                    <span class="gn-tile-icon">${getIconSvg('tipRound', 22)}</span>
                    <span class="gn-tile-label">${tr('Round Tip', 'نوک گرد')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn hl-tip-btn ${s.highlighterTipShape === 'chisel' ? 'active' : ''}" data-hl-tip="chisel" title="${tr('Chisel Marker Tip', 'نوک تخت (ماژیکی)')}">
                    <span class="gn-tile-icon">${getIconSvg('tipChisel', 22)}</span>
                    <span class="gn-tile-label">${tr('Chisel Tip', 'نوک مورب')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn hl-tip-btn ${s.highlighterTipShape === 'rectangle' ? 'active' : ''}" data-hl-tip="rectangle" title="${tr('Rectangular Marker Tip', 'نوک مستطیلی')}">
                    <span class="gn-tile-icon">${getIconSvg('tipRectangle', 22)}</span>
                    <span class="gn-tile-label">${tr('Rectangle', 'مستطیلی')}</span>
                  </button>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Stroke Width Slider + Dots -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Width', 'ضخامت')}</span>
                  <div class="gn-size-header-controls">
                    <div class="size-pills-group gn-dots-strip">
                      ${hlWidths.map(w => `
                        <button type="button" class="size-pill hl-pill gn-dot-btn ${s.highlighterWidth === w ? 'active' : ''}" data-hl-width="${w}" title="${w}px">
                          <span class="size-dot" style="width:${Math.min(14, Math.max(5, w * 0.28))}px; height:${Math.min(14, Math.max(5, w * 0.28))}px;"></span>
                        </button>
                      `).join('')}
                    </div>
                    <div class="gn-num-badge">
                      <input type="number" id="hover-hl-width-input" class="size-readout size-type-input hl-readout"
                             min="2" max="100" step="1" value="${s.highlighterWidth}" title="${tr('Type any width (2-100px)', 'وارد کردن ضخامت (۲ تا ۱۰۰ پیکسل)')}" aria-label="${tr('Highlighter width', 'ضخامت هایلایتر')}">
                      <span class="gn-unit">px</span>
                    </div>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" id="hover-hl-width-slider" class="gn-range-slider hl-width-slider"
                         min="2" max="100" step="1" value="${s.highlighterWidth}"
                         style="--slider-pct:${sliderPercent(s.highlighterWidth, 2, 100)}%" aria-label="${tr('Highlighter width slider', 'نوار ضخامت هایلایتر')}">
                </div>
              </div>

              <!-- Opacity Notched Slider + Presets -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Opacity', 'شفافیت')}</span>
                  <div class="gn-size-header-controls">
                    <div class="size-pills-group">
                      ${[0.25, 0.45, 0.7].map(op => `
                        <button type="button" class="size-pill hl-op-pill ${Math.abs((s.highlighterOpacity ?? 0.45) - op) < 0.05 ? 'active' : ''}" data-hl-opacity="${op}">${Math.round(op * 100)}%</button>
                      `).join('')}
                    </div>
                    <div class="gn-num-badge">
                      <input type="number" id="hover-hl-opacity-input" class="size-readout size-type-input hl-op-readout"
                             min="10" max="90" step="5" value="${hlOpacityPct}" title="${tr('Type opacity (10-90%)', 'شفافیت (۱۰ تا ۹۰٪)')}" aria-label="${tr('Highlighter opacity', 'شفافیت هایلایتر')}">
                      <span class="gn-unit">%</span>
                    </div>
                  </div>
                </div>
                <div class="gn-slider-wrap gn-slider-notched">
                  <input type="range" id="hover-hl-opacity-slider" class="gn-range-slider hl-opacity-slider"
                         min="10" max="90" step="5" value="${hlOpacityPct}"
                         style="--slider-pct:${sliderPercent(hlOpacityPct, 10, 90)}%" aria-label="${tr('Highlighter opacity slider', 'نوار شفافیت هایلایتر')}">
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Tint Color Swatches -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Tint Color', 'رنگ هایلایتر')}</span>
                  <input type="text" id="hover-hl-color-hex" class="hex-type-input" value="${/^#[0-9a-fA-F]{6}$/.test(s.highlighterColor) ? s.highlighterColor : '#fef08a'}"
                         spellcheck="false" maxlength="7" title="${tr('Type any hex color, e.g. #fef08a', 'کد هگز رنگ را وارد کنید')}" aria-label="${tr('Highlighter color hex', 'کد رنگ هایلایتر')}">
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  ${renderDefaultSwatches('highlighter', 'hl-color', 'hl-swatch', hlColors, s.highlighterColor, ' opacity:0.9;')}
                  ${renderCustomPaletteSwatches('hl-color', 'hl-swatch', s.highlighterColor)}
                  ${renderAddToPaletteButton(s.highlighterColor)}
                  <div class="color-picker-wrapper" title="${tr('Custom highlighter color', 'رنگ دلخواه هایلایتر')}">
                    <input type="color" id="hover-hl-color-picker" class="color-picker-input" value="${/^#[0-9a-fA-F]{6}$/.test(s.highlighterColor) ? s.highlighterColor : '#fef08a'}">
                  </div>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Cursor Tiles & Straight-Line Switch -->
              <div class="gn-section">
                <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Cursor & Settings', 'نشانگر و تنظیمات')}</span>
                <div class="gn-tile-grid cols-4" style="margin-bottom:8px;">
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn hl-cursor-btn ${(s.highlighterCursor || 'rectangle') === 'rectangle' ? 'active' : ''}" data-hl-cursor="rectangle" title="${tr('Rectangle Cursor', 'نشانگر مستطیلی')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorRect', 17)}</span>
                    <span class="gn-tile-label">${tr('Rect', 'مستطیل')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn hl-cursor-btn ${s.highlighterCursor === 'chisel' ? 'active' : ''}" data-hl-cursor="chisel" title="${tr('Chisel Cursor', 'نشانگر ماژیکی')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorChisel', 17)}</span>
                    <span class="gn-tile-label">${tr('Chisel', 'تخت')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn hl-cursor-btn ${s.highlighterCursor === 'circle' ? 'active' : ''}" data-hl-cursor="circle" title="${tr('Circle Cursor', 'نشانگر دایره‌ای')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCircle', 17)}</span>
                    <span class="gn-tile-label">${tr('Circle', 'دایره')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn hl-cursor-btn ${s.highlighterCursor === 'crosshair' ? 'active' : ''}" data-hl-cursor="crosshair" title="${tr('Crosshair Cursor', 'نشانگر به‌علاوه')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCrosshair', 17)}</span>
                    <span class="gn-tile-label">${tr('Cross', 'به‌علاوه')}</span>
                  </button>
                </div>

                <!-- Goodnotes Toggle Switch Row for Straight Line -->
                ${pressureRow()}
              <button type="button" class="gn-setting-row" data-hl-straight-toggle aria-pressed="${!!s.highlighterStraightLine}">
                  <span class="gn-setting-label">
                    ${getIconSvg('lineStraight', 16)}
                    <span>${tr('Draw Straight Line', 'رسم خط مستقیم خودکار')}</span>
                  </span>
                  <span class="gn-switch ${s.highlighterStraightLine ? 'is-on' : ''}">
                    <span class="gn-switch-thumb"></span>
                  </span>
                </button>
              </div>
            </div>
          </div>

          <!-- Eraser with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'eraser' ? 'is-pinned' : ''}" data-wrapper-key="eraser" data-wrapper-tool="eraser">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'eraser' ? 'active' : ''}" data-tool="eraser" title="${t('tools.eraser')}">
              ${toolIcon('eraser')}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="eraser">
              <div class="gn-popover-arrow"></div>

              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.eraser')}</span>
                <span class="gn-card-meta eraser-meta-badge">${s.eraserWidth}px</span>
              </div>

              <!-- Live Eraser Preview Stage -->
              <div class="gn-preview-stage">
                <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
                  <path d="M 34 44 C 92 70, 168 16, 226 36" stroke="currentColor" stroke-opacity="0.25" stroke-width="4" stroke-dasharray="5 5" stroke-linecap="round"/>
                  <circle class="gn-eraser-preview-circle" cx="130" cy="34" r="${Math.min(26, Math.max(5, s.eraserWidth * 0.42))}"
                          fill="var(--danger-subtle)" stroke="var(--danger)" stroke-width="1.75"/>
                </svg>
              </div>

              <!-- Eraser Mode Visual Icon Cards -->
              <div class="gn-section">
                <div class="gn-tile-grid cols-3" role="group" aria-label="${tr('Eraser mode', 'حالت پاک‌کن')}">
                  <button type="button" class="gn-icon-tile mode-toggle-btn eraser-mode-btn ${s.eraserMode === 'stroke' ? 'active' : ''}" data-eraser-mode="stroke" title="${tr('Erase Entire Stroke', 'پاک کردن کل خط')}">
                    <span class="gn-tile-icon">${getIconSvg('eraserStroke', 22)}</span>
                    <span class="gn-tile-label">${tr('Stroke', 'خط کامل')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn eraser-mode-btn ${s.eraserMode === 'object' ? 'active' : ''}" data-eraser-mode="object" title="${tr('Erase Whole Object', 'پاک کردن کل شیء')}">
                    <span class="gn-tile-icon">${getIconSvg('eraserObject', 22)}</span>
                    <span class="gn-tile-label">${tr('Object', 'شیء')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn eraser-mode-btn ${s.eraserMode === 'pixel' ? 'active' : ''}" data-eraser-mode="pixel" title="${tr('Precision Pixel Eraser', 'پاک‌کن نقطه‌ای و دقیق')}">
                    <span class="gn-tile-icon">${getIconSvg('eraserPixel', 22)}</span>
                    <span class="gn-tile-label">${tr('Pixel', 'نقطه‌ای')}</span>
                  </button>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Eraser Size Dots + Smooth Slider -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Eraser Size', 'اندازه پاک‌کن')}</span>
                  <div class="gn-size-header-controls">
                    <div class="size-pills-group gn-dots-strip">
                      ${[
                        { w: 10, r: 5, label: tr('Small (10px)', 'کوچک (۱۰px)') },
                        { w: 24, r: 8.5, label: tr('Medium (24px)', 'متوسط (۲۴px)') },
                        { w: 48, r: 12.5, label: tr('Large (48px)', 'بزرگ (۴۸px)') }
                      ].map(item => `
                        <button type="button" class="size-pill eraser-pill gn-dot-btn ${s.eraserWidth === item.w ? 'active' : ''}" data-eraser-width="${item.w}" title="${item.label}">
                          <span class="size-dot" style="width:${item.r}px; height:${item.r}px;"></span>
                        </button>
                      `).join('')}
                    </div>
                    <div class="gn-num-badge">
                      <input type="number" id="hover-eraser-width-input" class="size-readout size-type-input eraser-readout"
                             min="4" max="120" step="1" value="${s.eraserWidth}" title="${tr('Type any width (4-120px)', 'وارد کردن اندازه (۴ تا ۱۲۰ پیکسل)')}" aria-label="${tr('Eraser width', 'اندازه پاک‌کن')}">
                      <span class="gn-unit">px</span>
                    </div>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" id="hover-eraser-width-slider" class="gn-range-slider eraser-width-slider"
                         min="4" max="120" step="1" value="${s.eraserWidth}"
                         style="--slider-pct:${sliderPercent(s.eraserWidth, 4, 120)}%" aria-label="${tr('Eraser width slider', 'نوار اندازه پاک‌کن')}">
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Eraser Cursor Selector -->
              <div class="gn-section">
                <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Cursor', 'شکل نشانگر')}</span>
                <div class="gn-tile-grid cols-4">
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn eraser-cursor-btn ${(s.eraserCursor || 'circle') === 'circle' ? 'active' : ''}" data-eraser-cursor="circle" title="${tr('Circle Size Cursor', 'نشانگر دایره‌ای')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCircle', 17)}</span>
                    <span class="gn-tile-label">${tr('Circle', 'دایره')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn eraser-cursor-btn ${s.eraserCursor === 'dot' ? 'active' : ''}" data-eraser-cursor="dot" title="${tr('Precision Dot Cursor', 'نشانگر نقطه‌ای')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorDot', 17)}</span>
                    <span class="gn-tile-label">${tr('Dot', 'نقطه')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn eraser-cursor-btn ${s.eraserCursor === 'crosshair' ? 'active' : ''}" data-eraser-cursor="crosshair" title="${tr('Crosshair Cursor', 'نشانگر به‌علاوه')}">
                    <span class="gn-tile-icon">${getIconSvg('cursorCrosshair', 17)}</span>
                    <span class="gn-tile-label">${tr('Cross', 'به‌علاوه')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn eraser-cursor-btn ${s.eraserCursor === 'eraser' ? 'active' : ''}" data-eraser-cursor="eraser" title="${tr('Eraser Icon Cursor', 'آیکون پاک‌کن')}">
                    <span class="gn-tile-icon">${getIconSvg('eraser', 17)}</span>
                    <span class="gn-tile-label">${tr('Icon', 'آیکون')}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="toolbar-separator"></div>

        <!-- Shapes Group -->
        <div class="toolbar-group">
          ${(['rectangle', 'ellipse', 'line', 'arrow', 'polygon'] as const).map(shapeTool => {
            const builtinShapeS = store.getShapeToolSettings(shapeTool);
            const cardSlotId = activeSlotId && store.getCustomToolbarSlot(activeSlotId)?.tool === shapeTool ? activeSlotId : null;
            const cardShapeS = store.getEffectiveShapeSettings(shapeTool, cardSlotId);
            const shapeTitle = shapeTool === 'polygon' ? `${t('tools.polygon')} (G)` : t(`tools.${shapeTool}`);
            return `
          <div class="tool-btn-wrapper ${this._pinnedKey === shapeTool ? 'is-pinned' : ''}" data-wrapper-key="${shapeTool}" data-wrapper-tool="${shapeTool}">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === shapeTool ? 'active' : ''}" data-tool="${shapeTool}" title="${shapeTitle}">
              ${renderShapeToolIconSvg(shapeTool, builtinShapeS, 18)}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover gn-popover-shape" data-popover-for="${shapeTool}">
              ${this.renderShapeHoverCard(cardShapeS, shapeTool)}
            </div>
          </div>`;
          }).join('')}
        </div>

        <div class="toolbar-separator"></div>

        <!-- Annotation & Media Group -->
        <div class="toolbar-group">
          <!-- Text Tool with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'text' ? 'is-pinned' : ''}" data-wrapper-key="text" data-wrapper-tool="text">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'text' ? 'active' : ''}" data-tool="text" title="${t('tools.text')}">
              ${toolIcon('text')}
              <span class="tool-color-dot text-dot" style="background-color:${builtinS.textColor};"></span>
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="text">
              <div class="gn-popover-arrow"></div>

              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.text')}</span>
                <span class="gn-card-meta text-meta-badge">${s.fontSize}px</span>
              </div>

              <!-- Live Typography Preview Stage -->
              <div class="gn-preview-stage gn-text-preview-stage">
                <span class="gn-text-preview-sample"
                      style="color:${s.textColor}; font-family:${resolveAnnotationFontCss(s.fontFamily)}; font-size:${Math.min(34, Math.max(12, s.fontSize))}px;">
                  Aa متن نمونه
                </span>
              </div>

              <!-- Font Family Icon Cards -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Font', 'فونت متن')}</span>
                </div>
                <div class="gn-tile-grid cols-2" role="group" aria-label="${tr('Font family', 'نوع فونت')}">
                  ${APP_FONT_OPTIONS.map(opt => {
                    const activeFam = resolveAnnotationFontFamily(s.fontFamily);
                    const isActive = activeFam.toLowerCase() === opt.id.toLowerCase();
                    return `
                      <button type="button" class="gn-icon-tile is-compact mode-toggle-btn font-fam-btn ${isActive ? 'active' : ''}" data-font-fam="${opt.id}">
                        <span class="gn-font-glyph" style="font-family:${opt.cssFamily};">${opt.glyph}</span>
                        <span class="gn-tile-label">${tr(opt.labelEn, opt.labelFa)}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Font Size Presets + Slider -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
                  <div class="gn-num-badge">
                    <input type="number" id="hover-font-size-input" class="size-readout size-type-input"
                           min="6" max="144" step="1" value="${s.fontSize}" title="${tr('Type any size (6-144px)', 'وارد کردن اندازه فونت (۶ تا ۱۴۴)')}" aria-label="${tr('Font size', 'اندازه فونت')}">
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-preset-grid cols-6">
                  ${textSizes.map(sz => `
                    <button type="button" class="size-pill text-pill ${s.fontSize === sz ? 'active' : ''}" data-font-size="${sz}">${sz}</button>
                  `).join('')}
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" id="hover-font-size-slider" class="gn-range-slider font-size-slider"
                         min="6" max="144" step="1" value="${s.fontSize}"
                         style="--slider-pct:${sliderPercent(s.fontSize, 6, 144)}%" aria-label="${tr('Font size slider', 'نوار اندازه فونت')}">
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Text Color Swatches -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Text Color', 'رنگ متن')}</span>
                  <input type="text" id="hover-text-color-hex" class="hex-type-input" value="${s.textColor}"
                         spellcheck="false" maxlength="7" title="${tr('Type any hex color', 'کد هگز رنگ متن')}" aria-label="${tr('Text color hex', 'کد رنگ متن')}">
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  ${renderDefaultSwatches('text', 'text-color', 'text-swatch', textColors, s.textColor)}
                  ${renderCustomPaletteSwatches('text-color', 'text-swatch', s.textColor)}
                  ${renderAddToPaletteButton(s.textColor)}
                  <div class="color-picker-wrapper" title="${tr('Custom text color', 'انتخاب رنگ دلخواه متن')}">
                    <input type="color" id="hover-text-color-picker" class="color-picker-input" value="${s.textColor}">
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Sticky Note Tool with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'sticky-note' ? 'is-pinned' : ''}" data-wrapper-key="sticky-note" data-wrapper-tool="sticky-note">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'sticky-note' ? 'active' : ''}" data-tool="sticky-note" title="${t('tools.stickyNote')}">
              ${toolIcon('sticky-note')}
              <span class="tool-color-dot note-dot" style="background-color:${builtinS.noteColor || '#ebd09e'};"></span>
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="sticky-note">
              <div class="gn-popover-arrow"></div>

              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.stickyNote')}</span>
                <span class="gn-card-meta note-meta-badge">${s.noteFontSize || 24}px</span>
              </div>

              <!-- Live Sticky Note Mini Card Preview -->
              <div class="gn-preview-stage" style="height:76px; padding:6px;">
                <div class="gn-note-preview-card"
                     style="width:168px; height:60px; border-radius:8px; background:${s.noteColor || '#ebd09e'}; border:1.5px solid rgba(59,47,30,0.22); padding:6px 10px; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 3px 10px rgba(0,0,0,0.16);">
                  <span class="gn-note-preview-text"
                        style="color:${s.noteTextColor || '#3b2f1e'}; font-family:${resolveAnnotationFontCss(s.fontFamily)}; font-size:${Math.min(18, Math.max(11, Math.round((s.noteFontSize || 24) * 0.65)))}px; font-weight:500; line-height:1.2; overflow:hidden; white-space:nowrap; text-overflow:ellipsis;"></span>
                </div>
              </div>

              <!-- Paper Background Color Swatches -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Note Paper Color', 'رنگ کاغذ یادداشت')}</span>
                  <input type="text" id="hover-note-color-hex" class="hex-type-input" value="${s.noteColor || '#ebd09e'}"
                         spellcheck="false" maxlength="7" title="${tr('Type any hex paper color', 'کد رنگ کاغذ یادداشت')}" aria-label="${tr('Note paper color hex', 'کد رنگ کاغذ')}">
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  ${renderDefaultSwatches('sticky-note', 'note-color', 'note-swatch', ['#ebd09e', '#fef08a', '#bbf7d0', '#bae6fd', '#fbcfe8', '#e9d5ff', '#fed7aa'], s.noteColor || '#ebd09e')}
                  ${renderCustomPaletteSwatches('note-color', 'note-swatch', s.noteColor || '#ebd09e')}
                  ${renderAddToPaletteButton(s.noteColor || '#ebd09e')}
                  <div class="color-picker-wrapper" title="${tr('Custom note paper color', 'رنگ دلخواه کاغذ یادداشت')}">
                    <input type="color" id="hover-note-color-picker" class="color-picker-input" value="${s.noteColor || '#ebd09e'}">
                  </div>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Text & Ink Color Swatches -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Text & Ink Color', 'رنگ متن و دست‌خط')}</span>
                  <div class="color-picker-wrapper" title="${tr('Custom text & ink color', 'رنگ دلخواه متن و دست‌خط')}" style="width:22px; height:22px;">
                    <input type="color" id="hover-note-textcolor-picker" class="color-picker-input" value="${s.noteTextColor || '#3b2f1e'}">
                  </div>
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  ${['#3b2f1e', '#0f172a', '#1e3a8a', '#065f46', '#991b1b', '#581c87'].map(c => `
                    <button type="button" class="color-swatch ${(s.noteTextColor || '#3b2f1e').toLowerCase() === c ? 'active' : ''}"
                            style="background-color:${c};" data-note-textcolor="${c}" title="${c}"></button>
                  `).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Note Font Family -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Note Font', 'فونت یادداشت')}</span>
                </div>
                <div class="gn-tile-grid cols-2" role="group" aria-label="${tr('Sticky note font family', 'نوع فونت یادداشت')}">
                  ${APP_FONT_OPTIONS.map(opt => {
                    const activeFam = resolveAnnotationFontFamily(s.fontFamily);
                    const isActive = activeFam.toLowerCase() === opt.id.toLowerCase();
                    return `
                      <button type="button" class="gn-icon-tile is-compact mode-toggle-btn font-fam-btn ${isActive ? 'active' : ''}" data-font-fam="${opt.id}">
                        <span class="gn-font-glyph" style="font-family:${opt.cssFamily};">${opt.glyph}</span>
                        <span class="gn-tile-label">${tr(opt.labelEn, opt.labelFa)}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Note Font Size -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
                  <div class="gn-num-badge">
                    <input type="number" id="hover-note-fontsize-input" class="size-readout size-type-input"
                           min="10" max="96" step="1" value="${s.noteFontSize || 24}" title="${tr('Font size (10-96px)', 'اندازه فونت (۱۰ تا ۹۶)')}" aria-label="${tr('Note font size', 'اندازه فونت یادداشت')}">
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" id="hover-note-fontsize-slider" class="gn-range-slider"
                         min="10" max="72" step="1" value="${s.noteFontSize || 24}"
                         style="--slider-pct:${sliderPercent(s.noteFontSize || 24, 10, 72)}%" aria-label="${tr('Note font size slider', 'نوار اندازه فونت یادداشت')}">
                </div>
              </div>
            </div>
          </div>

          <!-- Link Button Tool -->
          <button class="tool-btn ${!activeSlotId && activeTool === 'link' ? 'active' : ''}" data-tool="link" title="${t('tools.link')}">
            ${toolIcon('link')}
          </button>

          <!-- Stamp with Goodnotes Popover Card -->
          <div class="tool-btn-wrapper ${this._pinnedKey === 'stamp' ? 'is-pinned' : ''}" data-wrapper-key="stamp" data-wrapper-tool="stamp">
            <button class="tool-btn has-popover ${!activeSlotId && activeTool === 'stamp' ? 'active' : ''}" data-tool="stamp" title="${t('tools.stamp')}">
              ${toolIcon('stamp')}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="stamp">
              <div class="gn-popover-arrow"></div>
              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.stamp')}</span>
              </div>
              <div class="gn-preview-stage">
                <span class="gn-stamp-preview-badge" data-stamp-preview="${s.stampPreset || 'APPROVED'}">
                  ${(s.stampPreset || 'APPROVED').replace('_', ' ')}
                </span>
              </div>
              <div class="gn-section">
                <div class="gn-tile-grid cols-2">
                  ${['APPROVED', 'CONFIDENTIAL', 'DRAFT', 'SIGN_HERE', 'PAID', 'VOID'].map(st => `
                    <button type="button" class="gn-stamp-tile mode-toggle-btn ${(s.stampPreset || 'APPROVED') === st ? 'active' : ''}" data-stamp-choice="${st}" data-stamp-variant="${st}">
                      ${st.replace('_', ' ')}
                    </button>
                  `).join('')}
                </div>
              </div>
              <div class="gn-divider"></div>
              <div class="gn-section">
                <button type="button" id="stamp-upload-image-btn" class="secondary-btn" style="width:100%; justify-content:center; gap:8px; min-height:36px; font-size:12.5px; font-weight:600;" data-insert-custom-image title="${tr('Insert PNG, JPG, WebP, or SVG image onto page', 'افزودن تصویر دلخواه (PNG, JPG, WebP, SVG) روی صفحه')}">
                  ${getIconSvg('imagePlus', 16)}
                  <span>${tr('Insert Image from Device…', 'افزودن تصویر از دستگاه…')}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Measure with Goodnotes Popover Card -->
          ${(() => {
            const isMeasureActive = activeTool === 'measure-distance' || activeTool === 'measure-area' || activeTool === 'measure-angle';
            const curMeasureMode = isMeasureActive ? activeTool : (s.measureMode || 'measure-distance');
            const scaleVal = Number((s.measureScale ?? 1).toFixed(4));
            return `
          <div class="tool-btn-wrapper ${this._pinnedKey === 'measure-distance' ? 'is-pinned' : ''}" data-wrapper-key="measure-distance" data-wrapper-tool="measure-distance">
            <button class="tool-btn has-popover ${!activeSlotId && isMeasureActive ? 'active' : ''}" data-tool="measure-distance" title="${t('tools.measure')}">
              ${toolIcon('measure')}
              <span class="tool-chevron">${getIconSvg('chevronDown', 9, 2.5)}</span>
            </button>
            <div class="tool-hover-card gn-popover" data-popover-for="measure-distance">
              <div class="gn-popover-arrow"></div>
              <div class="gn-card-header">
                <span class="gn-card-title">${t('tools.measure')}</span>
                <span class="gn-card-meta measure-meta-badge">${curMeasureMode === 'measure-angle' ? 'deg (°)' : (curMeasureMode === 'measure-area' ? `${s.measureUnit}²` : s.measureUnit)}</span>
              </div>
              <div class="gn-preview-stage" style="height:58px;">
                ${this.renderMeasurePreviewSvg(curMeasureMode, s.measureUnit, s.measureScale)}
              </div>

              <!-- Measurement Mode Tiles: Distance / Area / Angle -->
              <div class="gn-section">
                <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Measurement Mode', 'حالت اندازه‌گیری')}</span>
                <div class="gn-tile-grid cols-3" role="group" aria-label="${tr('Measurement mode', 'حالت اندازه‌گیری')}">
                  <button type="button" class="gn-icon-tile mode-toggle-btn measure-mode-btn ${curMeasureMode === 'measure-distance' ? 'active' : ''}" data-measure-mode="measure-distance" title="${tr('Measure Distance (drag from start to end)', 'اندازه‌گیری فاصله (کشیدن از ابتدا تا انتها)')}">
                    <span class="gn-tile-icon">${getIconSvg('measureDistance', 20)}</span>
                    <span class="gn-tile-label">${tr('Distance', 'فاصله')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn measure-mode-btn ${curMeasureMode === 'measure-area' ? 'active' : ''}" data-measure-mode="measure-area" title="${tr('Measure Polygon Area (click vertices, double-click or Enter to finish)', 'اندازه‌گیری مساحت (کلیک روی رئوس، دابل‌کلیک برای پایان)')}">
                    <span class="gn-tile-icon">${getIconSvg('measureArea', 20)}</span>
                    <span class="gn-tile-label">${tr('Area', 'مساحت')}</span>
                  </button>
                  <button type="button" class="gn-icon-tile mode-toggle-btn measure-mode-btn ${curMeasureMode === 'measure-angle' ? 'active' : ''}" data-measure-mode="measure-angle" title="${tr('Measure 3-Point Angle (click start ray, vertex, end ray)', 'اندازه‌گیری زاویه ۳ نقطه‌ای (کلیک روی ضلع اول، رأس، ضلع دوم)')}">
                    <span class="gn-tile-icon">${getIconSvg('measureAngle', 20)}</span>
                    <span class="gn-tile-label">${tr('Angle', 'زاویه')}</span>
                  </button>
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Measurement Unit Selector -->
              <div class="gn-section">
                <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Measurement Unit', 'واحد اندازه‌گیری')}</span>
                <div class="gn-unit-grid">
                  ${['mm', 'cm', 'm', 'in', 'ft', 'pt', 'px'].map(u => `
                    <button type="button" class="size-pill measure-pill ${s.measureUnit === u ? 'active' : ''}" data-measure-unit="${u}">${u}</button>
                  `).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <!-- Scale & Calibration -->
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Scale Calibration (per pt)', 'مقیاس کالیبراسیون (هر pt)')}</span>
                  <div class="gn-num-badge">
                    <input type="number" id="hover-measure-scale-input" class="size-readout size-type-input measure-scale-readout"
                           min="0.001" max="10000" step="0.05" value="${scaleVal}" title="${tr('Units per PDF point (e.g. 0.3528 for 1:1 mm)', 'مقدار واحد به ازای هر پوینت PDF')}" aria-label="${tr('Measurement scale factor', 'ضریب مقیاس اندازه‌گیری')}">
                    <span class="gn-unit">×</span>
                  </div>
                </div>
                <div class="size-pills-group" style="display:flex; gap:6px; margin-top:6px;">
                  ${[
                    { label: '1:1', val: 0.3528, tip: tr('1:1 Actual Size (1 pt = 0.3528 mm)', 'اندازه واقعی ۱:۱') },
                    { label: '1:1 (pt/px)', val: 1, tip: tr('1.0× Raw Points', 'ضریب ۱ برابر') },
                    { label: '1:50', val: 17.64, tip: tr('Architectural 1:50 scale', 'مقیاس نقشه‌کشی ۱:۵۰') },
                    { label: '1:100', val: 35.28, tip: tr('Architectural 1:100 scale', 'مقیاس نقشه‌کشی ۱:۱۰۰') }
                  ].map(preset => `
                    <button type="button" class="size-pill measure-scale-pill ${Math.abs((s.measureScale ?? 1) - preset.val) < 0.01 ? 'active' : ''}" style="flex:1;" data-measure-scale="${preset.val}" title="${preset.tip}">${preset.label}</button>
                  `).join('')}
                </div>
              </div>
            </div>
          </div>
            `;
          })()}

          <!-- Offline LaTeX Formula Tool -->
          <button class="tool-btn ${!activeSlotId && activeTool === 'latex' ? 'active' : ''}" id="toolbar-latex-btn" data-tool="latex" title="${tr('LaTeX Formula (offline KaTeX)', 'فرمول ریاضی LaTeX (آفلاین)')}">
            ${toolIcon('latex')}
          </button>

          <button type="button" class="tool-btn ${s.touchPanEnabled === false ? 'active' : ''}" data-tool="finger-draw"
            aria-pressed="${s.touchPanEnabled === false}" title="${getToolShortLabel('finger-draw')}">
            ${toolIcon('fingerDraw')}
          </button>

          <!-- Virtual Drafting Ruler Overlay Toggle -->
          <button class="tool-btn ${store.rulerOpen ? 'active' : ''}" id="toolbar-ruler-btn" data-tool="ruler" title="${tr('Virtual Ruler (magnetic edge snapping)', 'خط‌کش مجازی (آهنربایی برای قلم و خط)')}">
            ${toolIcon('ruler')}
          </button>

          <!-- Snapshot Area Capture Tool -->
          <button class="tool-btn ${!activeSlotId && activeTool === 'snapshot' ? 'active' : ''}" id="toolbar-snapshot-btn" data-tool="snapshot" title="${tr('Snapshot Area Capture', 'اسنپ‌شات (برش و ارسال تصویر صفحه)')}">
            ${toolIcon('snapshot')}
          </button>

          <!-- Signature Pad Trigger -->
          <button class="tool-btn ${!activeSlotId && activeTool === 'signature' ? 'active' : ''}" id="toolbar-signature-btn" data-tool="signature" title="${t('tools.signature')}">
            ${toolIcon('signature')}
          </button>

          <!-- Floating Scratchpad -->
          <button class="tool-btn ${!activeSlotId && activeTool === 'scratchpad' ? 'active' : ''}" data-tool="scratchpad" title="${t('tools.scratchpad')}">
            ${toolIcon('scratchpad')}
          </button>
        </div>

        ${customSlots.map(slot => this.renderCustomSlotWrapper(slot, customSlots, activeSlotId)).join('')}
        </div>

        <button type="button"
                class="toolbar-separator toolbar-scroll-anchor"
                data-scroll-anchor="end"
                data-anchor-active="false"
                tabindex="-1"
                aria-hidden="true"
                disabled
                title="${escapeHtmlAttr(scrollEndTitle)}"
                aria-label="${escapeHtmlAttr(scrollEndTitle)}">
          <span class="toolbar-anchor-hinge" aria-hidden="true">
            <span class="toolbar-anchor-arm toolbar-anchor-arm-a"></span>
            <span class="toolbar-anchor-arm toolbar-anchor-arm-b"></span>
          </span>
        </button>
      </div>
      <div class="toolbar-popover-layer"></div>
      <div class="toolbar-popover-bank" hidden></div>
    `;

    this.bindEvents(s);
    bindPenModes(this._container);
    this._container.querySelector('[data-hl-pressure]')?.addEventListener('click', () => {
      store.updateToolSettings({ highlighterPressureEnabled: store.toolSettings.highlighterPressureEnabled === false });
    });
    syncInkPreview(this._container, s, 'highlighter');
    this.applyCustomLayout();
    const row=this._container.querySelector<HTMLElement>('.toolbar-main-row');
    if(row)setupToolLibrary(row,getToolShortLabel,TOOL_ICON_MAP);

    const nextScrollArea = this._container.querySelector<HTMLElement>('.toolbar-scroll-area');
    if (nextScrollArea && (prevScrollTop !== 0 || prevScrollLeft !== 0)) {
      if (prevScrollTop !== 0) nextScrollArea.scrollTop = prevScrollTop;
      if (prevScrollLeft !== 0) nextScrollArea.scrollLeft = prevScrollLeft;
    }

    if (store.isActiveDocumentReadOnly) {
      this._container.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach(btn => {
        const rawTool = btn.getAttribute('data-tool');
        const isAllowed = !btn.hasAttribute('data-slot-id') && (rawTool === 'select' || rawTool === 'text-select' || rawTool === 'hand');
        if (!isAllowed) {
          btn.disabled = true;
          btn.setAttribute('aria-disabled', 'true');
          btn.classList.add('is-readonly-disabled');
        }
      });
    }

    if (this._pinnedKey) {
      const wrapper = this._container.querySelector<HTMLElement>(`.tool-btn-wrapper[data-wrapper-key="${this._pinnedKey}"]`);
      if (wrapper) {
        this.positionPopover(wrapper);
        const expectedKey = this._pinnedKey;
        requestAnimationFrame(() => {
          if (this._pinnedKey === expectedKey && wrapper.isConnected) {
            this.positionPopover(wrapper);
          }
        });
      }
    }
  }

  /**
   * Reorders / hides toolbar buttons per the user's saved layout WITHOUT
   * re-templating: navigation tools (Select, Hand, Lasso) stay fixed before
   * the first dynamic separator/scroll anchor, while all remaining tools flow
   * inside `.toolbar-scroll-area` with no intermediate dividers.
   */
  private applyCustomLayout(): void {
    const row = this._container.querySelector('.toolbar-main-row');
    const fixedNav = row?.querySelector<HTMLElement>('.toolbar-fixed-nav');
    const scrollArea = row?.querySelector<HTMLElement>('.toolbar-scroll-area');
    const bank = this._container.querySelector<HTMLElement>('.toolbar-popover-bank');
    if (!row || !scrollArea) return;
    const layout = store.toolbarLayout;

    const byId = new Map<string, HTMLElement>();
    for (const el of this.toolElements()) {
      const id = this.toolIdOf(el);
      if (id && !byId.has(id)) byId.set(id, el);
    }

    const shown = layout.filter(l => l.visible || l.id === 'lasso');
    const shownIds = new Set(shown.map(l => l.id));

    // Always hoist canonical popover cards into .toolbar-popover-bank (which is hidden
    // outside .toolbar-scroll-area) so:
    // 1. Custom slots of hidden built-in tools keep a live, bound popover card.
    // 2. Invisible 320px-wide .tool-hover-card elements inside .tl-stack wrappers never
    //    inflate .toolbar-scroll-area scrollWidth/scrollHeight with trailing empty space.
    if (bank) {
      for (const el of byId.values()) {
        const card = el.querySelector<HTMLElement>('.tool-hover-card[data-popover-for]');
        if (card) bank.appendChild(card);
      }
      if (this._hostedPopover && this._hostedPopover.homeParent !== bank) {
        this._hostedPopover.homeParent = bank;
      }
    }

    if (fixedNav) fixedNav.innerHTML = '';
    scrollArea.innerHTML = '';

    const FIXED_NAV_IDS = new Set<string>(['select', 'hand', 'lasso']);
    let fixedCount = 0;

    for (const item of shown) {
      const el = byId.get(item.id);
      if (!el) continue;
      if (fixedNav && !item.customSlot && FIXED_NAV_IDS.has(item.id)) {
        fixedNav.appendChild(el);
        fixedCount++;
      } else {
        scrollArea.appendChild(el);
      }
    }

    if (fixedNav) {
      const hand=fixedNav.querySelector<HTMLElement>('[data-tool="hand"]');
      if(hand)fixedNav.prepend(hand);
      fixedNav.hidden = fixedCount === 0;
    }

    this.scheduleScrollAnchorSync();
  }

  private scheduleScrollAnchorSync(): void {
    if (this._scrollAnchorRaf !== null) {
      cancelAnimationFrame(this._scrollAnchorRaf);
    }
    this._scrollAnchorRaf = requestAnimationFrame(() => {
      this._scrollAnchorRaf = null;
      this.syncScrollAnchors();
    });
  }

  private syncScrollAnchors(): void {
    const scrollArea = this._container.querySelector<HTMLElement>('.toolbar-scroll-area');
    const startBtn = this._container.querySelector<HTMLButtonElement>('[data-scroll-anchor="start"]');
    const endBtn = this._container.querySelector<HTMLButtonElement>('[data-scroll-anchor="end"]');
    const fixedNav = this._container.querySelector<HTMLElement>('.toolbar-fixed-nav');
    if (!scrollArea || !startBtn || !endBtn) return;

    const dock = this._container.dataset.dock || store.appSettings.toolbarDock;
    const isVertical = dock === 'left' || dock === 'right';
    const EPS = 2;

    let canScrollStart = false;
    let canScrollEnd = false;
    let hasOverflow = false;

    if (isVertical) {
      const maxScroll = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
      hasOverflow = maxScroll > EPS;
      if (hasOverflow) {
        canScrollStart = scrollArea.scrollTop > EPS;
        canScrollEnd = scrollArea.scrollTop < maxScroll - EPS;
      }
    } else {
      const maxScroll = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
      hasOverflow = maxScroll > EPS;
      if (hasOverflow) {
        const offset = Math.abs(scrollArea.scrollLeft);
        canScrollStart = offset > EPS;
        canScrollEnd = offset < maxScroll - EPS;
      }
    }

    const applyAnchorState = (btn: HTMLButtonElement, active: boolean) => {
      const prev = btn.dataset.anchorActive === 'true';
      if (prev !== active) {
        btn.dataset.anchorActive = active ? 'true' : 'false';
      }
      btn.disabled = !active;
      btn.tabIndex = active ? 0 : -1;
      btn.setAttribute('aria-hidden', active ? 'false' : 'true');
    };

    const hasFixedNav = Boolean(fixedNav && !fixedNav.hidden);
    startBtn.classList.toggle('is-leading-empty', !hasFixedNav && !canScrollStart);
    this._container.classList.toggle('has-scroll-overflow', hasOverflow);

    applyAnchorState(startBtn, canScrollStart);
    applyAnchorState(endBtn, canScrollEnd);
  }

  private triggerLayoutSettle(): void {
    if (this._settleTimer !== null) {
      window.clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    this._container.classList.remove('is-layout-settling');
    void this._container.offsetWidth;
    this._container.classList.add('is-layout-settling');
    this._settleTimer = window.setTimeout(() => {
      this._settleTimer = null;
      this._container.classList.remove('is-layout-settling');
    }, 320);
  }

  private updateInkIconElement(
    btn: HTMLElement | null,
    tool: 'pen' | 'highlighter',
    color: string | undefined
  ): void {
    if (!btn) return;
    const oldSvg = btn.querySelector<SVGElement>(':scope > svg');
    if (oldSvg) {
      const iconStyle = store.appSettings.toolIconStyle;
      oldSvg.outerHTML = renderInkToolIconSvg(tool, color, 18, 2, iconStyle);
    }
  }

  /** Top-level tool elements: hover-card wrappers + standalone buttons. */
  private toolElements(): HTMLElement[] {
    const els: HTMLElement[] = [];
    this._container.querySelectorAll('.toolbar-main-row [data-wrapper-key]').forEach(w => {
      els.push(w as HTMLElement);
    });
    this._container.querySelectorAll('.toolbar-main-row .tool-btn[data-tool]').forEach(b => {
      const btn = b as HTMLElement;
      if (!btn.closest('[data-wrapper-key]')) els.push(btn);
    });
    return els;
  }

  private toolIdOf(el: HTMLElement): string | null {
    if (el.hasAttribute('data-wrapper-key')) {
      return el.getAttribute('data-wrapper-key');
    }
    if (el.classList.contains('tool-btn')) {
      return el.getAttribute('data-slot-id') || el.getAttribute('data-tool');
    }
    return null;
  }

  private updateIndicators(): void {
    const s = store.toolSettings;
    const builtinS = store.getBuiltinToolSettings();
    const fingerBtn = this._container.querySelector<HTMLButtonElement>('[data-tool="finger-draw"]');
    const drawing = s.touchPanEnabled === false;
    if (fingerBtn && fingerBtn.getAttribute('aria-pressed') !== String(drawing)) {
      fingerBtn.classList.toggle('active', drawing);
      fingerBtn.setAttribute('aria-pressed', String(drawing));
    }
    const rulerBtn = this._container.querySelector<HTMLElement>('.tool-btn[data-tool="ruler"]');
    if (rulerBtn) rulerBtn.classList.toggle('active', store.rulerOpen);

    // 0. Live Indicator Dot, Shape SVG & Micro Badge across Custom Slots
    this._container.querySelectorAll<HTMLElement>('.tool-btn-wrapper.is-custom-slot').forEach(slotWrapper => {
      const slotId = slotWrapper.dataset.slotId;
      if (!slotId) return;
      const slot = store.getEffectiveCustomToolbarSlot(slotId);
      if (!slot) return;
      if (isShapeTool(slot.tool)) {
        const btn = slotWrapper.querySelector<HTMLElement>(':scope > .tool-btn');
        this.updateShapeIconElement(
          btn,
          slot.tool,
          store.getEffectiveShapeSettings(slot.tool, slot.id)
        );
      } else if (slot.tool === 'pen' || slot.tool === 'highlighter') {
        const btn = slotWrapper.querySelector<HTMLElement>(':scope > .tool-btn');
        this.updateInkIconElement(btn, slot.tool, getSlotPrimaryColor(slot) ?? undefined);
      } else {
        const slotDot = slotWrapper.querySelector<HTMLElement>('.custom-slot-dot');
        const primaryColor = getSlotPrimaryColor(slot);
        if (slotDot && primaryColor) {
          slotDot.style.backgroundColor = primaryColor;
          slotDot.style.opacity = '1';
        }
      }
      const slotBadge = slotWrapper.querySelector<HTMLElement>('.tool-slot-badge');
      const badgeText = getSlotMicroBadge(slot);
      if (slotBadge && badgeText !== null) {
        slotBadge.textContent = badgeText;
      }
    });

    // 1. Pen Indicators + live stroke preview
    const penBtn = this._container.querySelector<HTMLElement>('.tool-btn-wrapper[data-wrapper-key="pen"] > .tool-btn');
    this.updateInkIconElement(penBtn, 'pen', builtinS.penColor);

    const penMeta = this._container.querySelector<HTMLElement>('.pen-meta-badge');
    if (penMeta) penMeta.textContent = `${s.penWidth}px`;

    syncPenModes(this._container, s);

    this._container.querySelectorAll('[data-pen-color]').forEach(el => {
      const c = el.getAttribute('data-pen-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === s.penColor.toLowerCase());
    });

    const penPicker = this._container.querySelector<HTMLInputElement>('#hover-pen-color-picker');
    if (penPicker && penPicker.value !== s.penColor) penPicker.value = s.penColor;

    this._container.querySelectorAll('[data-pen-width]').forEach(el => {
      const w = parseInt(el.getAttribute('data-pen-width') || '0', 10);
      el.classList.toggle('active', w === s.penWidth);
    });

    const penReadout = this._container.querySelector<HTMLInputElement>('.pen-readout');
    if (penReadout && document.activeElement !== penReadout) penReadout.value = String(s.penWidth);

    const penSlider = this._container.querySelector<HTMLInputElement>('#hover-pen-width-slider');
    if (penSlider) {
      if (document.activeElement !== penSlider && penSlider.dataset.dragging !== '1') penSlider.value = String(s.penWidth);
      penSlider.style.setProperty('--slider-pct', `${sliderPercent(s.penWidth, 1, 50)}%`);
    }

    this._container.querySelectorAll<HTMLInputElement>('.hex-type-input#hover-pen-color-hex').forEach(el => {
      if (document.activeElement !== el && el.value !== s.penColor) el.value = s.penColor;
    });

    this._container.querySelectorAll('[data-drawing-cursor]').forEach(el => {
      const cur = el.getAttribute('data-drawing-cursor');
      el.classList.toggle('active', cur === (s.drawingCursor || 'pen'));
    });

    // 2. Highlighter Indicators + live stroke preview
    const hlBtn = this._container.querySelector<HTMLElement>('.tool-btn-wrapper[data-wrapper-key="highlighter"] > .tool-btn');
    this.updateInkIconElement(hlBtn, 'highlighter', builtinS.highlighterColor);

    const hlOpPct = Math.round((s.highlighterOpacity ?? 0.45) * 100);
    const hlMeta = this._container.querySelector<HTMLElement>('.hl-meta-badge');
    if (hlMeta) hlMeta.textContent = `${s.highlighterWidth}px · ${hlOpPct}%`;

    syncInkPreview(this._container, s, 'highlighter');

    this._container.querySelectorAll('[data-hl-color]').forEach(el => {
      const c = el.getAttribute('data-hl-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === s.highlighterColor.toLowerCase());
    });

    const safeHlHex = /^#[0-9a-fA-F]{6}$/.test(s.highlighterColor) ? s.highlighterColor : '#fef08a';
    const hlPicker = this._container.querySelector<HTMLInputElement>('#hover-hl-color-picker');
    if (hlPicker && hlPicker.value !== safeHlHex) hlPicker.value = safeHlHex;

    this._container.querySelectorAll('[data-hl-width]').forEach(el => {
      const w = parseInt(el.getAttribute('data-hl-width') || '0', 10);
      el.classList.toggle('active', w === s.highlighterWidth);
    });

    const hlReadout = this._container.querySelector<HTMLInputElement>('.hl-readout');
    if (hlReadout && document.activeElement !== hlReadout) hlReadout.value = String(s.highlighterWidth);

    const hlWidthSlider = this._container.querySelector<HTMLInputElement>('#hover-hl-width-slider');
    if (hlWidthSlider) {
      if (document.activeElement !== hlWidthSlider && hlWidthSlider.dataset.dragging !== '1') hlWidthSlider.value = String(s.highlighterWidth);
      hlWidthSlider.style.setProperty('--slider-pct', `${sliderPercent(s.highlighterWidth, 2, 100)}%`);
    }

    const hlHex = this._container.querySelector<HTMLInputElement>('#hover-hl-color-hex');
    if (hlHex && document.activeElement !== hlHex && hlHex.value !== safeHlHex) hlHex.value = safeHlHex;

    const hlStraightToggle = this._container.querySelector<HTMLElement>('[data-hl-straight-toggle]');
    if (hlStraightToggle) {
      hlStraightToggle.setAttribute('aria-pressed', String(!!s.highlighterStraightLine));
      hlStraightToggle.querySelector('.gn-switch')?.classList.toggle('is-on', !!s.highlighterStraightLine);
    }

    this._container.querySelectorAll('[data-hl-tip]').forEach(el => {
      const tip = el.getAttribute('data-hl-tip');
      el.classList.toggle('active', tip === (s.highlighterTipShape || 'round'));
    });

    this._container.querySelectorAll('[data-hl-opacity]').forEach(el => {
      const op = parseFloat(el.getAttribute('data-hl-opacity') || '0.45');
      el.classList.toggle('active', Math.abs((s.highlighterOpacity ?? 0.45) - op) < 0.05);
    });

    const hlOpReadout = this._container.querySelector<HTMLInputElement>('.hl-op-readout');
    if (hlOpReadout && document.activeElement !== hlOpReadout) {
      hlOpReadout.value = String(hlOpPct);
    }

    const hlOpSlider = this._container.querySelector<HTMLInputElement>('#hover-hl-opacity-slider');
    if (hlOpSlider) {
      if (document.activeElement !== hlOpSlider && hlOpSlider.dataset.dragging !== '1') hlOpSlider.value = String(hlOpPct);
      hlOpSlider.style.setProperty('--slider-pct', `${sliderPercent(hlOpPct, 10, 90)}%`);
    }

    this._container.querySelectorAll('[data-hl-cursor]').forEach(el => {
      const cur = el.getAttribute('data-hl-cursor');
      el.classList.toggle('active', cur === (s.highlighterCursor || 'rectangle'));
    });

    // 3. Eraser Indicators + Live Preview
    const eraserMeta = this._container.querySelector<HTMLElement>('.eraser-meta-badge');
    if (eraserMeta) eraserMeta.textContent = `${s.eraserWidth}px`;

    const eraserCircle = this._container.querySelector<SVGCircleElement>('.gn-eraser-preview-circle');
    if (eraserCircle) {
      eraserCircle.setAttribute('r', String(Math.min(26, Math.max(5, s.eraserWidth * 0.42))));
    }

    this._container.querySelectorAll('[data-eraser-mode]').forEach(el => {
      const m = el.getAttribute('data-eraser-mode');
      el.classList.toggle('active', m === s.eraserMode);
    });

    this._container.querySelectorAll('[data-eraser-width]').forEach(el => {
      const w = parseInt(el.getAttribute('data-eraser-width') || '0', 10);
      el.classList.toggle('active', w === s.eraserWidth);
    });

    const eraserReadout = this._container.querySelector<HTMLInputElement>('.eraser-readout');
    if (eraserReadout && document.activeElement !== eraserReadout) eraserReadout.value = String(s.eraserWidth);

    const eraserSlider = this._container.querySelector<HTMLInputElement>('#hover-eraser-width-slider');
    if (eraserSlider) {
      if (document.activeElement !== eraserSlider && eraserSlider.dataset.dragging !== '1') eraserSlider.value = String(s.eraserWidth);
      eraserSlider.style.setProperty('--slider-pct', `${sliderPercent(s.eraserWidth, 4, 120)}%`);
    }

    this._container.querySelectorAll('[data-eraser-cursor]').forEach(el => {
      const cur = el.getAttribute('data-eraser-cursor');
      el.classList.toggle('active', cur === (s.eraserCursor || 'circle'));
    });

    // 4. Independent Shape Indicators: each built-in shape button icon & card uses its own persisted settings
    for (const shapeTool of ['rectangle', 'ellipse', 'line', 'arrow', 'polygon'] as const) {
      const btn = this._container.querySelector<HTMLElement>(
        `.tool-btn-wrapper[data-wrapper-key="${shapeTool}"] > .tool-btn`
      );
      this.updateShapeIconElement(btn, shapeTool, store.getShapeToolSettings(shapeTool));

      const card = this._container.querySelector<HTMLElement>(`.tool-hover-card[data-popover-for="${shapeTool}"]`);
      if (card) {
        const hostedSlotId = this._hostedPopover?.card === card
          ? (this._hostedPopover.wrapper.dataset.slotId ?? null)
          : (store.activeToolbarSlotId && store.getCustomToolbarSlot(store.activeToolbarSlotId)?.tool === shapeTool
              ? store.activeToolbarSlotId
              : null);
        this.updateShapeCardIndicators(card, shapeTool, hostedSlotId);
      }
    }

    // 5. Text Indicators + Live Typography Preview
    const textDot = this._container.querySelector<HTMLElement>('.text-dot');
    if (textDot) textDot.style.backgroundColor = builtinS.textColor;

    const textMeta = this._container.querySelector<HTMLElement>('.text-meta-badge');
    if (textMeta) textMeta.textContent = `${s.fontSize}px`;

    const textSample = this._container.querySelector<HTMLElement>('.gn-text-preview-sample');
    if (textSample) {
      textSample.style.color = s.textColor;
      textSample.style.fontFamily = resolveAnnotationFontCss(s.fontFamily);
      textSample.style.fontSize = `${Math.min(34, Math.max(12, s.fontSize))}px`;
    }

    this._container.querySelectorAll('[data-text-color]').forEach(el => {
      const c = el.getAttribute('data-text-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === s.textColor.toLowerCase());
    });

    const textPicker = this._container.querySelector<HTMLInputElement>('#hover-text-color-picker');
    if (textPicker && textPicker.value !== s.textColor) textPicker.value = s.textColor;

    const textHex = this._container.querySelector<HTMLInputElement>('#hover-text-color-hex');
    if (textHex && document.activeElement !== textHex && textHex.value !== s.textColor) textHex.value = s.textColor;

    const fontInput = this._container.querySelector<HTMLInputElement>('#hover-font-size-input');
    if (fontInput && document.activeElement !== fontInput && fontInput.value !== String(s.fontSize)) {
      fontInput.value = String(s.fontSize);
    }

    const fontSlider = this._container.querySelector<HTMLInputElement>('#hover-font-size-slider');
    if (fontSlider) {
      if (document.activeElement !== fontSlider && fontSlider.dataset.dragging !== '1') fontSlider.value = String(s.fontSize);
      fontSlider.style.setProperty('--slider-pct', `${sliderPercent(s.fontSize, 6, 144)}%`);
    }

    this._container.querySelectorAll('[data-font-size]').forEach(el => {
      const sz = parseInt(el.getAttribute('data-font-size') || '0', 10);
      el.classList.toggle('active', sz === s.fontSize);
    });

    this._container.querySelectorAll('[data-font-fam]').forEach(el => {
      const fam = el.getAttribute('data-font-fam');
      const activeFam = resolveAnnotationFontFamily(s.fontFamily);
      el.classList.toggle('active', !!fam && activeFam.toLowerCase() === fam.toLowerCase());
    });

    // 5b. Sticky Note Indicators + Live Preview
    const noteCol = s.noteColor || '#ebd09e';
    const noteTxtCol = s.noteTextColor || '#3b2f1e';
    const noteFs = s.noteFontSize || 24;
    const noteAuth = s.noteAuthor || '';

    const noteDot = this._container.querySelector<HTMLElement>('.note-dot');
    if (noteDot) noteDot.style.backgroundColor = builtinS.noteColor || '#ebd09e';

    const noteMeta = this._container.querySelector<HTMLElement>('.note-meta-badge');
    if (noteMeta) noteMeta.textContent = `${noteFs}px`;

    const notePreviewCard = this._container.querySelector<HTMLElement>('.gn-note-preview-card');
    if (notePreviewCard) notePreviewCard.style.background = noteCol;

    const notePreviewText = this._container.querySelector<HTMLElement>('.gn-note-preview-text');
    if (notePreviewText) {
      notePreviewText.style.color = noteTxtCol;
      notePreviewText.style.fontFamily = resolveAnnotationFontCss(s.fontFamily);
      notePreviewText.style.fontSize = `${Math.min(18, Math.max(11, Math.round(noteFs * 0.65)))}px`;
    }

    const notePreviewAuthor = this._container.querySelector<HTMLElement>('.gn-note-preview-author');
    if (notePreviewAuthor) {
      notePreviewAuthor.style.color = noteTxtCol;
      notePreviewAuthor.textContent = noteAuth || ' ';
    }

    this._container.querySelectorAll('[data-note-color]').forEach(el => {
      const c = el.getAttribute('data-note-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === noteCol.toLowerCase());
    });

    this._container.querySelectorAll('[data-note-textcolor]').forEach(el => {
      const c = el.getAttribute('data-note-textcolor');
      el.classList.toggle('active', !!c && c.toLowerCase() === noteTxtCol.toLowerCase());
    });

    const notePicker = this._container.querySelector<HTMLInputElement>('#hover-note-color-picker');
    if (notePicker && notePicker.value !== noteCol) notePicker.value = noteCol;

    const noteHex = this._container.querySelector<HTMLInputElement>('#hover-note-color-hex');
    if (noteHex && document.activeElement !== noteHex && noteHex.value !== noteCol) noteHex.value = noteCol;

    const noteTextPicker = this._container.querySelector<HTMLInputElement>('#hover-note-textcolor-picker');
    if (noteTextPicker && noteTextPicker.value !== noteTxtCol) noteTextPicker.value = noteTxtCol;

    const noteFsInput = this._container.querySelector<HTMLInputElement>('#hover-note-fontsize-input');
    if (noteFsInput && document.activeElement !== noteFsInput && noteFsInput.value !== String(noteFs)) {
      noteFsInput.value = String(noteFs);
    }

    const noteFsSlider = this._container.querySelector<HTMLInputElement>('#hover-note-fontsize-slider');
    if (noteFsSlider) {
      if (document.activeElement !== noteFsSlider && noteFsSlider.dataset.dragging !== '1') noteFsSlider.value = String(noteFs);
      noteFsSlider.style.setProperty('--slider-pct', `${sliderPercent(noteFs, 10, 72)}%`);
    }

    const noteAuthorInput = this._container.querySelector<HTMLInputElement>('#hover-note-author-input');
    if (noteAuthorInput && document.activeElement !== noteAuthorInput && noteAuthorInput.value !== noteAuth) {
      noteAuthorInput.value = noteAuth;
    }

    // 6. Stamp Indicators
    const stampPreview = this._container.querySelector<HTMLElement>('.gn-stamp-preview-badge');
    if (stampPreview) {
      const preset = s.stampPreset || 'APPROVED';
      stampPreview.textContent = preset.replace('_', ' ');
      stampPreview.setAttribute('data-stamp-preview', preset);
    }
    this._container.querySelectorAll('[data-stamp-choice]').forEach(el => {
      const st = el.getAttribute('data-stamp-choice');
      el.classList.toggle('active', st === (s.stampPreset || 'APPROVED'));
    });

    // 7. Measure Indicators
    const activeTool = store.activeTool;
    const isMeasureActive = activeTool === 'measure-distance' || activeTool === 'measure-area' || activeTool === 'measure-angle';
    const curMeasureMode = isMeasureActive ? activeTool : (s.measureMode || 'measure-distance');
    const measureMeta = this._container.querySelector<HTMLElement>('.measure-meta-badge');
    if (measureMeta) {
      measureMeta.textContent = curMeasureMode === 'measure-angle' ? 'deg (°)' : (curMeasureMode === 'measure-area' ? `${s.measureUnit}²` : s.measureUnit);
    }
    const measureStage =
      this._container.querySelector<HTMLElement>('[data-popover-for="measure-distance"] .gn-preview-stage') ||
      this._container.querySelector<HTMLElement>('[data-wrapper-tool="measure-distance"] .gn-preview-stage');
    if (measureStage) {
      measureStage.innerHTML = this.renderMeasurePreviewSvg(curMeasureMode, s.measureUnit, s.measureScale);
    }

    this._container.querySelectorAll('[data-measure-mode]').forEach(el => {
      const m = el.getAttribute('data-measure-mode');
      el.classList.toggle('active', m === curMeasureMode);
    });

    this._container.querySelectorAll('[data-measure-unit]').forEach(el => {
      const u = el.getAttribute('data-measure-unit');
      el.classList.toggle('active', u === s.measureUnit);
    });

    const scaleInput = this._container.querySelector<HTMLInputElement>('#hover-measure-scale-input');
    if (scaleInput && document.activeElement !== scaleInput) {
      scaleInput.value = String(Number((s.measureScale ?? 1).toFixed(4)));
    }

    this._container.querySelectorAll('[data-measure-scale]').forEach(el => {
      const val = parseFloat(el.getAttribute('data-measure-scale') || '1');
      el.classList.toggle('active', Math.abs((s.measureScale ?? 1) - val) < 0.01);
    });
  }

  private renderMeasurePreviewSvg(mode: string, unit: string, scale: number = 1): string {
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (mode === 'measure-angle') {
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 58" fill="none" aria-hidden="true">
          <path d="M 74 46 L 160 12" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
          <path d="M 74 46 L 196 46" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
          <path d="M 112 46 A 38 38 0 0 0 109 32" stroke="var(--accent)" stroke-width="1.75" fill="var(--accent-subtle)"/>
          <circle cx="74" cy="46" r="3" fill="var(--accent)"/>
          <text x="142" y="34" text-anchor="middle" fill="var(--text-primary)" font-size="11" font-weight="600" class="gn-measure-preview-text">42.5°</text>
        </svg>
      `;
    }
    if (mode === 'measure-area') {
      const sampleArea = (2500 * safeScale * safeScale).toFixed(1);
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 58" fill="none" aria-hidden="true">
          <polygon points="64,12 192,15 180,48 56,44" fill="var(--accent-subtle)" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round"/>
          <circle cx="64" cy="12" r="2.5" fill="var(--accent)"/>
          <circle cx="192" cy="15" r="2.5" fill="var(--accent)"/>
          <circle cx="180" cy="48" r="2.5" fill="var(--accent)"/>
          <circle cx="56" cy="44" r="2.5" fill="var(--accent)"/>
          <text x="125" y="34" text-anchor="middle" fill="var(--text-primary)" font-size="11" font-weight="600" class="gn-measure-preview-text">${sampleArea} ${unit}²</text>
        </svg>
      `;
    }
    const sampleDist = (100 * safeScale).toFixed(1);
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 58" fill="none" aria-hidden="true">
        <line x1="40" y1="34" x2="220" y2="34" stroke="var(--accent)" stroke-width="2"/>
        <line x1="40" y1="26" x2="40" y2="42" stroke="var(--accent)" stroke-width="2"/>
        <line x1="220" y1="26" x2="220" y2="42" stroke="var(--accent)" stroke-width="2"/>
        <text x="130" y="24" text-anchor="middle" fill="var(--text-primary)" font-size="11" font-weight="600" class="gn-measure-preview-text">${sampleDist} ${unit}</text>
      </svg>
    `;
  }

  private resolveShapeCardTarget(
    el: Element
  ): { shapeTool: ShapeToolType; slotId: string | null } | null {
    const card = el.closest<HTMLElement>('.tool-hover-card[data-popover-for]');
    const shapeTool = card?.dataset.popoverFor;
    if (!shapeTool || !isShapeTool(shapeTool)) return null;
    if (this._hostedPopover?.card === card) {
      return { shapeTool, slotId: this._hostedPopover.wrapper.dataset.slotId ?? null };
    }
    const activeSlot = store.activeToolbarSlotId
      ? store.getCustomToolbarSlot(store.activeToolbarSlotId)
      : undefined;
    const slotId = activeSlot && activeSlot.tool === shapeTool ? activeSlot.id : null;
    return { shapeTool, slotId };
  }

  private updateShapeIconElement(
    btn: HTMLElement | null,
    shapeTool: ShapeToolType,
    settings: ShapeToolSettings
  ): void {
    if (!btn) return;
    const oldSvg = btn.querySelector<SVGElement>(':scope > svg');
    if (oldSvg) {
      oldSvg.outerHTML = renderShapeToolIconSvg(shapeTool, settings, 18);
    }
  }

  private updateShapeCardIndicators(
    card: HTMLElement,
    shapeTool: ShapeToolType,
    slotId: string | null
  ): void {
    const s = store.getEffectiveShapeSettings(shapeTool, slotId);

    const meta = card.querySelector<HTMLElement>('.shape-meta-badge');
    if (meta) meta.textContent = `${s.shapeWidth}px`;

    const dashArr = shapeDashArray(s.shapeStyle || 'solid', s.shapeWidth);
    const highlightOn = Boolean(s.shapeHighlightMode) && shapeTool !== 'line' && shapeTool !== 'arrow';
    const showOutline = !highlightOn && s.shapeOutline !== false;
    const strokeCol = showOutline ? s.shapeColor : 'none';
    const fillCol = highlightOn
      ? (s.shapeFillColor === 'transparent' ? s.shapeColor : s.shapeFillColor)
      : (s.shapeFillColor === 'transparent' ? 'none' : s.shapeFillColor);
    const fillOp = highlightOn
      ? Math.max(0.15, Math.min(0.95, s.shapeFillOpacity ?? 0.35))
      : (s.shapeFillOpacity ?? 1);
    const previewSw = shapePreviewStrokeWidth(s.shapeWidth);
    const cornerRad = Math.max(0, Math.round(s.shapeCornerRadius ?? 0));

    card.querySelectorAll<SVGElement>('.gn-shape-preview-el').forEach(el => {
      const kind = el.getAttribute('data-preview-shape');
      if (kind === 'line' || kind === 'arrow') {
        el.setAttribute('stroke', s.shapeColor);
      } else {
        el.setAttribute('stroke', strokeCol);
        el.setAttribute('fill', fillCol);
        el.setAttribute('fill-opacity', String(fillOp));
      }
      if (kind === 'rectangle') {
        const isSquare = Boolean(s.rectangleSquareMode);
        el.setAttribute('x', isSquare ? '108' : '68');
        el.setAttribute('y', isSquare ? '11' : '13');
        el.setAttribute('width', isSquare ? '44' : '124');
        el.setAttribute('height', isSquare ? '44' : '40');
        el.setAttribute('rx', String(Math.min(20, cornerRad)));
      }
      if (kind === 'ellipse') {
        const isCircle = Boolean(s.ellipseCircleMode);
        el.setAttribute('rx', isCircle ? '22' : '60');
        el.setAttribute('ry', isCircle ? '22' : '21');
      }
      el.setAttribute('stroke-width', String(previewSw));
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', (kind === 'rectangle' || kind === 'polygon') && cornerRad === 0 ? 'miter' : 'round');
      if (dashArr === 'none') el.removeAttribute('stroke-dasharray');
      else el.setAttribute('stroke-dasharray', dashArr);
    });

    card.querySelectorAll<HTMLElement>('[data-rectangle-mode]').forEach(el => {
      const isSquare = Boolean(s.rectangleSquareMode);
      const active = el.getAttribute('data-rectangle-mode') === (isSquare ? 'square' : 'rectangle');
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', String(active));
    });

    card.querySelectorAll<HTMLElement>('[data-ellipse-mode]').forEach(el => {
      const isCircle = Boolean(s.ellipseCircleMode);
      const active = el.getAttribute('data-ellipse-mode') === (isCircle ? 'circle' : 'ellipse');
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', String(active));
    });

    card.querySelectorAll<SVGElement>('.gn-shape-preview-arrow-head').forEach(el => {
      el.setAttribute('stroke', s.shapeColor);
      el.setAttribute('stroke-width', String(previewSw));
    });

    card.querySelectorAll('[data-shape-color]').forEach(el => {
      const c = el.getAttribute('data-shape-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === s.shapeColor.toLowerCase());
    });

    const colorPicker = card.querySelector<HTMLInputElement>('.shape-color-picker');
    if (colorPicker && colorPicker.value !== s.shapeColor) colorPicker.value = s.shapeColor;

    card.querySelectorAll('[data-shape-width]').forEach(el => {
      const w = parseFloat(el.getAttribute('data-shape-width') || '0');
      el.classList.toggle('active', w === s.shapeWidth);
    });

    const widthSlider = card.querySelector<HTMLInputElement>('.shape-width-slider');
    if (widthSlider) {
      if (document.activeElement !== widthSlider && widthSlider.dataset.dragging !== '1') {
        widthSlider.value = String(s.shapeWidth);
      }
      widthSlider.style.setProperty('--slider-pct', `${sliderPercent(s.shapeWidth, 0.5, 40)}%`);
    }

    card.querySelectorAll('[data-shape-style]').forEach(el => {
      const st = el.getAttribute('data-shape-style');
      el.classList.toggle('active', st === s.shapeStyle);
    });

    card.querySelectorAll<HTMLElement>('[data-shape-highlight-toggle]').forEach(btn => {
      const on = Boolean(s.shapeHighlightMode);
      btn.setAttribute('aria-pressed', String(on));
      btn.querySelector('.gn-switch')?.classList.toggle('is-on', on);
    });

    card.querySelectorAll<HTMLElement>('[data-shape-opt]').forEach(el => {
      const key = el.getAttribute('data-shape-opt') as ToolOptionKey | null;
      if (!key) return;
      const slot = slotId ? store.getEffectiveCustomToolbarSlot(slotId) : undefined;
      const isOn = slot && slot.tool === shapeTool && slot.options?.[key] !== undefined
        ? slot.options[key] === true
        : store.toolOption(shapeTool, key);
      el.classList.toggle('active', isOn);
      el.setAttribute('aria-pressed', String(isOn));
      el.querySelector('.gn-switch')?.classList.toggle('is-on', isOn);
    });

    card.querySelectorAll('[data-shape-fill="transparent"]').forEach(el => {
      el.classList.toggle('active', s.shapeFillColor === 'transparent');
    });

    card.querySelectorAll('[data-shape-fill-color]').forEach(el => {
      const c = el.getAttribute('data-shape-fill-color');
      el.classList.toggle('active', !!c && c.toLowerCase() === s.shapeFillColor.toLowerCase());
    });

    const fillPicker = card.querySelector<HTMLInputElement>('.shape-fill-picker');
    if (fillPicker && s.shapeFillColor !== 'transparent' && fillPicker.value !== s.shapeFillColor) {
      fillPicker.value = s.shapeFillColor;
    }

    const widthInput = card.querySelector<HTMLInputElement>('.shape-width-input');
    if (widthInput && document.activeElement !== widthInput && widthInput.value !== String(s.shapeWidth)) {
      widthInput.value = String(s.shapeWidth);
    }

    const strokeHex = card.querySelector<HTMLInputElement>('.shape-stroke-hex');
    if (strokeHex && document.activeElement !== strokeHex && strokeHex.value !== s.shapeColor) {
      strokeHex.value = s.shapeColor;
    }

    const fillHex = card.querySelector<HTMLInputElement>('.shape-fill-hex');
    if (fillHex) {
      const shown = s.shapeFillColor === 'transparent' ? '' : s.shapeFillColor;
      if (document.activeElement !== fillHex && fillHex.value !== shown) {
        fillHex.value = shown;
      }
    }

    const fillOpPct = Math.round((s.shapeFillOpacity ?? 1) * 100);
    const fillOpSlider = card.querySelector<HTMLInputElement>('.shape-fill-opacity-slider');
    if (fillOpSlider) {
      if (document.activeElement !== fillOpSlider && fillOpSlider.dataset.dragging !== '1') {
        fillOpSlider.value = String(fillOpPct);
      }
      fillOpSlider.style.setProperty('--slider-pct', `${sliderPercent(fillOpPct, 0, 100)}%`);
    }

    const fillOpInput = card.querySelector<HTMLInputElement>('.shape-fill-opacity-input');
    if (fillOpInput && document.activeElement !== fillOpInput && fillOpInput.value !== String(fillOpPct)) {
      fillOpInput.value = String(fillOpPct);
    }

    const radSlider = card.querySelector<HTMLInputElement>('.shape-corner-radius-slider');
    if (radSlider) {
      if (document.activeElement !== radSlider && radSlider.dataset.dragging !== '1') {
        radSlider.value = String(cornerRad);
      }
      radSlider.style.setProperty('--slider-pct', `${sliderPercent(cornerRad, 0, 48)}%`);
    }

    const radInput = card.querySelector<HTMLInputElement>('.shape-corner-radius-input');
    if (radInput && document.activeElement !== radInput && radInput.value !== String(cornerRad)) {
      radInput.value = String(cornerRad);
    }
  }

  private renderShapePreviewSvg(s: ShapeToolSettings, shapeType: string): string {
    const highlightOn = Boolean(s.shapeHighlightMode) && shapeType !== 'line' && shapeType !== 'arrow';
    const showOutline = !highlightOn && s.shapeOutline !== false;
    const strokeCol = (shapeType === 'line' || shapeType === 'arrow')
      ? s.shapeColor
      : (showOutline ? s.shapeColor : 'none');
    const fillCol = highlightOn
      ? (s.shapeFillColor === 'transparent' ? s.shapeColor : s.shapeFillColor)
      : (s.shapeFillColor === 'transparent' ? 'none' : s.shapeFillColor);
    const fillOp = highlightOn
      ? Math.max(0.15, Math.min(0.95, s.shapeFillOpacity ?? 0.35))
      : (s.shapeFillOpacity ?? 1);
    const sw = shapePreviewStrokeWidth(s.shapeWidth);
    const dash = shapeDashArray(s.shapeStyle || 'solid', s.shapeWidth);
    const dashAttr = dash === 'none' ? '' : `stroke-dasharray="${dash}"`;

    const cornerRad = Math.max(0, Math.round(s.shapeCornerRadius ?? 0));
    const joinAttr = cornerRad === 0 ? 'miter' : 'round';

    if (shapeType === 'rectangle') {
      const isSquare = Boolean(s.rectangleSquareMode);
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
          <rect class="gn-shape-preview-el gn-rect-preview-el" data-preview-shape="rectangle"
                x="${isSquare ? 108 : 68}" y="${isSquare ? 11 : 13}" width="${isSquare ? 44 : 124}" height="${isSquare ? 44 : 40}" rx="${Math.min(20, cornerRad)}"
                stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="${joinAttr}" ${dashAttr}/>
        </svg>
      `;
    }
    if (shapeType === 'ellipse') {
      const isCircle = Boolean(s.ellipseCircleMode);
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
          <ellipse class="gn-shape-preview-el gn-ellipse-preview-el" data-preview-shape="ellipse"
                   cx="130" cy="33" rx="${isCircle ? 22 : 60}" ry="${isCircle ? 22 : 21}"
                   stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" ${dashAttr}/>
        </svg>
      `;
    }
    if (shapeType === 'line') {
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
          <line class="gn-shape-preview-el" data-preview-shape="line"
                x1="40" y1="46" x2="220" y2="20"
                stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" ${dashAttr}/>
        </svg>
      `;
    }
    if (shapeType === 'arrow') {
      return `
        <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
          <line class="gn-shape-preview-el" data-preview-shape="arrow"
                x1="42" y1="45" x2="214" y2="21"
                stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" ${dashAttr}/>
          <polyline class="gn-shape-preview-arrow-head"
                    points="204 16 216 21 206 31"
                    stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        </svg>
      `;
    }
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
        <polygon class="gn-shape-preview-el" data-preview-shape="polygon"
                 points="130,10 184,26 164,55 96,55 76,26"
                 stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="${joinAttr}" ${dashAttr}/>
      </svg>
    `;
  }

  private renderShapeHoverCard(s: ShapeToolSettings, shapeType: string): string {
    const shapeColors = ['#ef4444', '#3b82f6', '#10b981', '#000000', '#ffffff', '#f59e0b', '#8b5cf6'];
    const strokeWidths = [1, 2, 4, 8];
    const hasClosedArea = shapeType === 'rectangle' || shapeType === 'ellipse' || shapeType === 'polygon' || shapeType === 'freeform-shape';
    const hasCorners = shapeType === 'rectangle' || shapeType === 'polygon' || shapeType === 'freeform-shape';
    const cornerRad = Math.max(0, Math.round(s.shapeCornerRadius ?? 0));
    const fillOpPct = Math.round((s.shapeFillOpacity ?? 1) * 100);
    const isSegment = SEGMENT_TOOLS.includes(shapeType as ToolType);
    const titleLabel = getToolShortLabel(shapeType);

    return `
      <div class="gn-popover-arrow"></div>

      <div class="gn-card-header">
        <span class="gn-card-title">${titleLabel}</span>
        <span class="gn-card-meta shape-meta-badge">${s.shapeWidth}px</span>
      </div>

      <!-- Live SVG Shape Preview Stage -->
      <div class="gn-preview-stage">
        ${this.renderShapePreviewSvg(s, shapeType)}
      </div>

      ${shapeType === 'rectangle' ? `
        <div class="gn-section">
          <div class="gn-tile-grid cols-2" role="group" aria-label="${tr('Shape mode', 'حالت شکل')}">
            <button type="button" class="gn-icon-tile mode-toggle-btn ${!s.rectangleSquareMode ? 'active' : ''}" data-rectangle-mode="rectangle" aria-pressed="${!s.rectangleSquareMode}" title="${tr('Free rectangle proportions', 'مستطیل با ابعاد آزاد')}">
              <span class="gn-tile-icon">${getIconSvg('rectFree', 20)}</span>
              <span class="gn-tile-label">${tr('Rectangle', 'مستطیل')}</span>
            </button>
            <button type="button" class="gn-icon-tile mode-toggle-btn ${s.rectangleSquareMode ? 'active' : ''}" data-rectangle-mode="square" aria-pressed="${Boolean(s.rectangleSquareMode)}" title="${tr('Constrain width and height to a perfect square while drawing', 'قفل نسبت ۱:۱ برای رسم مربع کامل')}">
              <span class="gn-tile-icon">${getIconSvg('rectSquare', 20)}</span>
              <span class="gn-tile-label">${tr('Square', 'مربع')}</span>
            </button>
          </div>
        </div>
        <div class="gn-divider"></div>
      ` : ''}

      ${shapeType === 'ellipse' ? `
        <div class="gn-section">
          <div class="gn-tile-grid cols-2" role="group" aria-label="${tr('Shape mode', 'حالت شکل')}">
            <button type="button" class="gn-icon-tile mode-toggle-btn ${!s.ellipseCircleMode ? 'active' : ''}" data-ellipse-mode="ellipse" aria-pressed="${!s.ellipseCircleMode}" title="${tr('Free ellipse proportions', 'بیضی با ابعاد آزاد')}">
              <span class="gn-tile-icon">${getIconSvg('ellipseOval', 20)}</span>
              <span class="gn-tile-label">${tr('Ellipse', 'بیضی')}</span>
            </button>
            <button type="button" class="gn-icon-tile mode-toggle-btn ${s.ellipseCircleMode ? 'active' : ''}" data-ellipse-mode="circle" aria-pressed="${Boolean(s.ellipseCircleMode)}" title="${tr('Constrain width and height to a perfect circle while drawing', 'قفل نسبت ۱:۱ برای رسم دایره کامل')}">
              <span class="gn-tile-icon">${getIconSvg('ellipseCircle', 20)}</span>
              <span class="gn-tile-label">${tr('Circle', 'دایره')}</span>
            </button>
          </div>
        </div>
        <div class="gn-divider"></div>
      ` : ''}

      <!-- Line Style Visual Icon Cards -->
      <div class="gn-section">
        <div class="gn-tile-grid cols-3" role="group" aria-label="${tr('Stroke style', 'نوع خط دور')}">
          <button type="button" class="gn-icon-tile mode-toggle-btn ${s.shapeStyle === 'solid' ? 'active' : ''}" data-shape-style="solid" title="${tr('Solid Line', 'خط ممتد')}">
            <span class="gn-tile-icon">${getIconSvg('styleSolid', 20)}</span>
            <span class="gn-tile-label">${tr('Solid', 'ممتد')}</span>
          </button>
          <button type="button" class="gn-icon-tile mode-toggle-btn ${s.shapeStyle === 'dashed' ? 'active' : ''}" data-shape-style="dashed" title="${tr('Dashed Line', 'خط‌چین')}">
            <span class="gn-tile-icon">${getIconSvg('styleDashed', 20)}</span>
            <span class="gn-tile-label">${tr('Dashed', 'خط‌چین')}</span>
          </button>
          <button type="button" class="gn-icon-tile mode-toggle-btn ${s.shapeStyle === 'dotted' ? 'active' : ''}" data-shape-style="dotted" title="${tr('Dotted Line', 'نقطه‌چین')}">
            <span class="gn-tile-icon">${getIconSvg('styleDotted', 20)}</span>
            <span class="gn-tile-label">${tr('Dotted', 'نقطه‌چین')}</span>
          </button>
        </div>
      </div>

      <div class="gn-divider"></div>

      <!-- Stroke Width Dots + Input + Smooth Slider -->
      <div class="gn-section">
        <div class="gn-section-header">
          <span class="gn-section-label">${tr('Stroke Width', 'ضخامت خط')}</span>
          <div class="gn-size-header-controls">
            <div class="size-pills-group gn-dots-strip">
              ${strokeWidths.map(w => `
                <button type="button" class="size-pill shape-pill gn-dot-btn ${s.shapeWidth === w ? 'active' : ''}" data-shape-width="${w}" title="${w}px">
                  <span class="size-dot" style="width:${Math.min(13, Math.max(3.5, w * 1.35))}px; height:${Math.min(13, Math.max(3.5, w * 1.35))}px;"></span>
                </button>
              `).join('')}
            </div>
            <div class="gn-num-badge">
              <input type="number" class="size-readout size-type-input shape-width-input"
                     min="0.5" max="40" step="0.5" value="${s.shapeWidth}" title="${tr('Type any width (0.5-40px)', 'وارد کردن ضخامت خط (۰.۵ تا ۴۰)')}" aria-label="${tr('Shape stroke width', 'ضخامت خط شکل')}">
              <span class="gn-unit">px</span>
            </div>
          </div>
        </div>
        <div class="gn-slider-wrap">
          <input type="range" class="gn-range-slider shape-width-slider"
                 min="0.5" max="40" step="0.5" value="${s.shapeWidth}"
                 style="--slider-pct:${sliderPercent(s.shapeWidth, 0.5, 40)}%" aria-label="${tr('Shape stroke width slider', 'نوار ضخامت خط شکل')}">
        </div>
      </div>

      ${hasCorners ? `
        <div class="gn-divider"></div>
        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Corner Radius', 'گردی گوشه‌ها')}</span>
            <div class="gn-size-header-controls">
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input shape-corner-radius-input"
                       min="0" max="48" step="1" value="${cornerRad}" title="${tr('Corner radius (0 = sharp, up to 48px)', 'شعاع گردی گوشه (۰ = تیز، تا ۴۸ پیکسل)')}" aria-label="${tr('Shape corner radius', 'گردی گوشه شکل')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider shape-corner-radius-slider"
                   min="0" max="48" step="1" value="${cornerRad}"
                   style="--slider-pct:${sliderPercent(cornerRad, 0, 48)}%" aria-label="${tr('Shape corner radius slider', 'نوار گردی گوشه شکل')}">
          </div>
        </div>
      ` : ''}

      <div class="gn-divider"></div>

      <!-- Stroke Color Swatches -->
      <div class="gn-section">
        <div class="gn-section-header">
          <span class="gn-section-label">${tr('Stroke Color', 'رنگ خط دور')}</span>
          <input type="text" class="hex-type-input shape-stroke-hex" value="${s.shapeColor}"
                 spellcheck="false" maxlength="7" title="${tr('Type any hex color', 'کد هگز رنگ خط دور')}" aria-label="${tr('Shape stroke color hex', 'کد رنگ خط شکل')}">
        </div>
        <div class="color-swatches-group gn-swatch-grid">
          ${renderDefaultSwatches('shape', 'shape-color', 'shape-swatch', shapeColors, s.shapeColor)}
          ${renderCustomPaletteSwatches('shape-color', 'shape-swatch', s.shapeColor)}
          ${renderAddToPaletteButton(s.shapeColor)}
          <div class="color-picker-wrapper" title="${tr('Custom stroke color', 'رنگ دلخواه خط دور')}">
            <input type="color" class="color-picker-input shape-color-picker" value="${s.shapeColor}">
          </div>
        </div>
      </div>

      ${hasClosedArea ? `
        <div class="gn-divider"></div>
        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Fill Color', 'رنگ داخل شکل')}</span>
            <input type="text" class="hex-type-input shape-fill-hex" value="${s.shapeFillColor === 'transparent' ? '' : s.shapeFillColor}"
                   spellcheck="false" maxlength="7" placeholder="${tr('None', 'بی‌رنگ')}" title="${tr('Type any hex fill color, empty = none', 'کد رنگ داخل شکل (خالی = بی‌رنگ)')}" aria-label="${tr('Shape fill color hex', 'کد رنگ داخل شکل')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            <button type="button" class="color-swatch gn-nofill-swatch ${s.shapeFillColor === 'transparent' ? 'active' : ''}" data-shape-fill="transparent" title="${tr('No Fill (Transparent)', 'بدون رنگ داخلی (شفاف)')}">
              ${getIconSvg('noFill', 14)}
            </button>
            ${renderDefaultSwatches('shape-fill', 'shape-fill-color', 'shape-fill-swatch', shapeColors, s.shapeFillColor)}
            ${renderCustomPaletteSwatches('shape-fill-color', 'shape-fill-swatch', s.shapeFillColor)}
            ${renderAddToPaletteButton(s.shapeFillColor === 'transparent' ? '#ffffff' : s.shapeFillColor)}
            <div class="color-picker-wrapper" title="${tr('Custom Fill Color', 'رنگ دلخواه داخل شکل')}">
              <input type="color" class="color-picker-input shape-fill-picker" value="${s.shapeFillColor === 'transparent' ? '#ffffff' : s.shapeFillColor}">
            </div>
          </div>
          <div class="gn-section-header gn-fill-opacity-header">
            <span class="gn-section-label">${tr('Fill Opacity', 'شفافیت داخل شکل')}</span>
            <div class="gn-size-header-controls">
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input shape-fill-opacity-input"
                       min="0" max="100" step="1" value="${fillOpPct}" title="${tr('Fill opacity (0-100%)', 'شفافیت داخل شکل (۰ تا ۱۰۰٪)')}" aria-label="${tr('Shape fill opacity percentage', 'درصد شفافیت داخل شکل')}">
                <span class="gn-unit">%</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider shape-fill-opacity-slider"
                   min="0" max="100" step="1" value="${fillOpPct}"
                   style="--slider-pct:${sliderPercent(fillOpPct, 0, 100)}%" aria-label="${tr('Shape fill opacity slider', 'نوار شفافیت داخل شکل')}">
          </div>
        </div>
      ` : ''}

      ${(hasClosedArea || isSegment) ? `
        <div class="gn-divider"></div>
        <div class="gn-section gn-settings-list">
          <span class="gn-section-label" style="margin-bottom:4px; display:block;">${tr('Settings', 'تنظیمات')}</span>
          ${hasClosedArea ? `
            <button type="button" class="gn-setting-row" data-shape-highlight-toggle aria-pressed="${Boolean(s.shapeHighlightMode)}"
                    title="${tr('Hide shape border and render interior fill like a translucent highlighter', 'حذف حاشیه شکل و هایلایت شفاف داخل آن')}">
              <span class="gn-setting-label">
                ${getIconSvg('highlighter', 15)}
                <span>${tr('Highlight Mode', 'حالت هایلایتر')}</span>
              </span>
              <span class="gn-switch ${s.shapeHighlightMode ? 'is-on' : ''}">
                <span class="gn-switch-thumb"></span>
              </span>
            </button>
          ` : ''}
          ${isSegment ? `
            <button type="button" class="gn-setting-row shape-opt-btn ${store.toolOption(shapeType as ToolType, 'snapAngle15') ? 'active' : ''}"
                    data-shape-opt="snapAngle15" aria-pressed="${store.toolOption(shapeType as ToolType, 'snapAngle15')}"
                    title="${tr('Constrain this tool\'s segments to 15° increments (Shift always does)', 'قفل شدن زاویه خطوط روی مضرب‌های ۱۵ درجه')}">
              <span class="gn-setting-label">
                ${getIconSvg('snapAngle', 15)}
                <span>${tr('Snap to 15° Angles', 'قفل زاویه روی ۱۵ درجه')}</span>
              </span>
              <span class="gn-switch ${store.toolOption(shapeType as ToolType, 'snapAngle15') ? 'is-on' : ''}">
                <span class="gn-switch-thumb"></span>
              </span>
            </button>
            <button type="button" class="gn-setting-row shape-opt-btn ${store.toolOption(shapeType as ToolType, 'connectLines') ? 'active' : ''}"
                    data-shape-opt="connectLines" aria-pressed="${store.toolOption(shapeType as ToolType, 'connectLines')}"
                    title="${tr('Merge this line with a coincident endpoint into one continuous path', 'اتصال خودکار انتهای خطوط منطبق به یکدیگر')}">
              <span class="gn-setting-label">
                ${getIconSvg('connectNodes', 15)}
                <span>${tr('Connect Endpoints', 'اتصال خودکار سرِ خطوط')}</span>
              </span>
              <span class="gn-switch ${store.toolOption(shapeType as ToolType, 'connectLines') ? 'is-on' : ''}">
                <span class="gn-switch-thumb"></span>
              </span>
            </button>
          ` : ''}
        </div>
      ` : ''}
    `;
  }

  private bindEvents(s: typeof store.toolSettings) {
    // Keep hosted popovers aligned & dynamic scroll anchors synced
    const mainRow = this._container.querySelector<HTMLElement>('.toolbar-main-row');
    const scrollArea = this._container.querySelector<HTMLElement>('.toolbar-scroll-area');
    scrollArea?.addEventListener('scroll', () => {
      this.syncScrollAnchors();
      if (!this._pinnedKey) return;
      const wrapper = this._container.querySelector<HTMLElement>(`.tool-btn-wrapper[data-wrapper-key="${this._pinnedKey}"]`);
      if (wrapper) this.positionPopover(wrapper);
    }, { passive: true });

    if (this._scrollResizeObserver) {
      this._scrollResizeObserver.disconnect();
      this._scrollResizeObserver = null;
    }
    if (scrollArea && typeof ResizeObserver !== 'undefined') {
      this._scrollResizeObserver = new ResizeObserver(() => this.scheduleScrollAnchorSync());
      this._scrollResizeObserver.observe(scrollArea);
      if (mainRow) this._scrollResizeObserver.observe(mainRow);
    }

    this._container.querySelectorAll<HTMLButtonElement>('.toolbar-scroll-anchor').forEach(anchorBtn => {
      anchorBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!scrollArea || anchorBtn.dataset.anchorActive !== 'true') return;
        const dir = anchorBtn.dataset.scrollAnchor;
        const dock = this._container.dataset.dock || store.appSettings.toolbarDock;
        const isVertical = dock === 'left' || dock === 'right';
        const scrollToEdge = (behavior: ScrollBehavior) => {
          if (isVertical) {
            const maxY = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
            scrollArea.scrollTo({ top: dir === 'start' ? 0 : maxY, behavior });
          } else {
            const isRtl = getComputedStyle(scrollArea).direction === 'rtl';
            const maxX = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
            scrollArea.scrollTo({ left: dir === 'start' ? 0 : (isRtl ? -maxX : maxX), behavior });
          }
        };
        scrollToEdge('smooth');
        scrollArea.addEventListener('scrollend', () => {
          if (dir === 'end') {
            if (isVertical) {
              const maxY = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
              if (maxY - scrollArea.scrollTop > 0.5 && maxY - scrollArea.scrollTop <= 24) {
                scrollArea.scrollTop = maxY;
              }
            } else {
              const maxX = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
              const offset = Math.abs(scrollArea.scrollLeft);
              if (maxX - offset > 0.5 && maxX - offset <= 24) {
                const isRtl = getComputedStyle(scrollArea).direction === 'rtl';
                scrollArea.scrollLeft = isRtl ? -maxX : maxX;
              }
            }
          }
          this.syncScrollAnchors();
        }, { once: true });
      });
    });

    // Tool buttons: single-click switches tools cleanly without interrupting immersion;
    // double-click (mouse, touch, or stylus) opens the tool's configuration popover.
    // On Surface/touchscreens inside scrollable toolbars, WebView2 can cancel a tap
    // into scroll if the finger pad shifts a few pixels; guard against false cancels.
    this._container.querySelectorAll<HTMLElement>('.tool-btn').forEach(btn => {
      const activateToolBtn = (fromPointer: boolean = false) => {
        const rawTool = btn.getAttribute('data-tool') as ToolType;
        if (!rawTool) return;

        // Pointer activation must not leave keyboard focus (and its
        // :focus-visible ring) stranded on this button — after a later
        // shortcut switch (e.g. Spacebar Toggle Pan) the ring would keep
        // highlighting the previously clicked tool. Keyboard activation
        // (Enter/Space, click detail 0) keeps focus for Tab navigation.
        if (fromPointer) {
          // Pen drivers may send PageUp/PageDown to the focused element.
          document.getElementById('document-scroll-container')?.focus({ preventScroll: true });
          if (document.activeElement === btn) btn.blur();
        }

        const slotId = btn.getAttribute('data-slot-id');
        if (rawTool === 'finger-draw') {
          this.unpinAll();
          const enableDrawing = store.toolSettings.touchPanEnabled !== false;
          store.updateToolSettings({ touchPanEnabled: !enableDrawing });
          if (enableDrawing && (store.activeTool === 'hand' || store.activeTool === 'select')) {
            showToast(tr('Choose a drawing tool to draw with your finger.', 'برای ترسیم با انگشت، یکی از ابزارهای رسم را انتخاب کنید.'));
          }
          return;
        }
        if (rawTool === 'ruler') {
          this.unpinAll();
          store.toggleRuler();
          this.updateIndicators();
          return;
        }
        if (store.isActiveDocumentReadOnly && (slotId || (rawTool !== 'select' && rawTool !== 'hand' && rawTool !== 'snapshot'))) {
          return;
        }
        const wrapperKey = slotId || rawTool;
        const tool = rawTool === 'measure-distance'
          ? (store.toolSettings.measureMode || 'measure-distance')
          : rawTool;

        const now = performance.now();
        const wasPinned = this._pinnedKey === wrapperKey;
        const singleClickOpensPopover = store.appSettings.toolbarPopoverTrigger === 'single-click';
        const hasPopover =
          tool !== 'signature' &&
          tool !== 'scratchpad' &&
          tool !== 'latex' &&
          tool !== 'snapshot' &&
          (POPOVER_TOOLS.has(rawTool) || (rawTool === 'select' && store.selectedAnnotationIds.size > 0));
        const isDoubleClick =
          !wasPinned &&
          this._lastToolClick !== null &&
          this._lastToolClick.key === wrapperKey &&
          now - this._lastToolClick.time <= ToolbarComponent.POPOVER_DBLCLICK_MS;

        this.unpinAll();

        if (wasPinned) {
          // Single-clicking an already-open popover button cleanly dismisses it
          this._lastToolClick = null;
        } else if (
          hasPopover &&
          !store.isActiveDocumentReadOnly &&
          (singleClickOpensPopover || isDoubleClick)
        ) {
          this._lastToolClick = null;
          this._pinnedKey = wrapperKey;
        } else {
          this._lastToolClick = hasPopover ? { key: wrapperKey, time: now } : null;
        }

        const shouldPinNow = this._pinnedKey === wrapperKey;
        const seqBefore = this._renderSeq;
        this._activatingButton = true;
        try {
          if (slotId) store.activateToolbarSlot(slotId);
          else store.setActiveTool(tool);
        } finally {
          this._activatingButton = false;
        }

        if (tool === 'signature') {
          this._lastToolClick = null;
          store.setSignatureModalOpen(true);
          return;
        }

        if (tool === 'scratchpad') {
          this._lastToolClick = null;
          store.setScratchpadOpen(true);
          return;
        }

        // If store activation did NOT trigger a full re-render (e.g. clicking or double-clicking
        // the already-active tool), update popover pinning directly.
        if (this._renderSeq === seqBefore) {
          const liveWrapper = this._container.querySelector<HTMLElement>(`.tool-btn-wrapper[data-wrapper-key="${wrapperKey}"]`);
          if (liveWrapper && shouldPinNow && !store.isActiveDocumentReadOnly) {
            liveWrapper.classList.add('is-pinned');
            this.positionPopover(liveWrapper);
          }
          this.updateIndicators();
        }
      };

      let touchTap: { token: number; pointerId: number; x: number; y: number; sl: number; st: number } | null = null;
      let tapSeq = 0;
      let lastTouchToken = 0;
      let handledTouchToken = 0;
      let fallbackActivatedToken = 0;

      btn.addEventListener('pointerdown', (e: PointerEvent) => {
        if (e.pointerType !== 'touch' || e.button !== 0) {
          touchTap = null;
          return;
        }
        const token = ++tapSeq;
        lastTouchToken = token;
        touchTap = {
          token,
          pointerId: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          sl: scrollArea?.scrollLeft ?? 0,
          st: scrollArea?.scrollTop ?? 0
        };
      });

      btn.addEventListener('pointercancel', (e: PointerEvent) => {
        if (e.pointerType !== 'touch' || !touchTap || touchTap.pointerId !== e.pointerId) return;
        const tap = touchTap;
        touchTap = null;
        const moved = Math.hypot(e.clientX - tap.x, e.clientY - tap.y);
        const scrolled =
          Math.abs((scrollArea?.scrollLeft ?? tap.sl) - tap.sl) +
          Math.abs((scrollArea?.scrollTop ?? tap.st) - tap.st);
        if (moved < 10 && scrolled < 4 && btn.isConnected && handledTouchToken !== tap.token) {
          handledTouchToken = tap.token;
          fallbackActivatedToken = tap.token;
          activateToolBtn(true);
        }
      });

      btn.addEventListener('pointerup', (e: PointerEvent) => {
        if (e.pointerType !== 'touch' || !touchTap || touchTap.pointerId !== e.pointerId) return;
        const tap = touchTap;
        touchTap = null;
        const moved = Math.hypot(e.clientX - tap.x, e.clientY - tap.y);
        const scrolled =
          Math.abs((scrollArea?.scrollLeft ?? tap.sl) - tap.sl) +
          Math.abs((scrollArea?.scrollTop ?? tap.st) - tap.st);
        if (moved < 12 && scrolled < 4) {
          // If WebView2 drops the synthetic click after pointerup, complete the tap.
          window.setTimeout(() => {
            if (!btn.isConnected || handledTouchToken === tap.token) return;
            handledTouchToken = tap.token;
            fallbackActivatedToken = tap.token;
            activateToolBtn(true);
          }, 48);
        }
      });

      btn.addEventListener('click', (e) => {
        touchTap = null;
        if (fallbackActivatedToken !== 0 && fallbackActivatedToken === lastTouchToken) {
          fallbackActivatedToken = 0;
          return;
        }
        handledTouchToken = lastTouchToken;
        fallbackActivatedToken = 0;
        // detail > 0 = real pointer click (blur focus ring); detail 0 =
        // keyboard-generated click (keep focus for Tab navigation).
        activateToolBtn(e.detail > 0);
      });
    });

    // Pen listeners
    this._container.querySelectorAll('[data-pen-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-pen-color');
        if (color) {
          store.updateToolSettings({ penColor: color });
          this.updateIndicators();
        }
      });
    });

    const penPicker = this._container.querySelector<HTMLInputElement>('#hover-pen-color-picker');
    penPicker?.addEventListener('input', (e) => {
      const color = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ penColor: color });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-pen-width]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const w = parseInt(el.getAttribute('data-pen-width') || '2', 10);
        store.updateToolSettings({ penWidth: w });
        this.updateIndicators();
      });
    });

    const penSlider = this._container.querySelector<HTMLInputElement>('#hover-pen-width-slider');
    penSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const w = parseInt((e.target as HTMLInputElement).value || '2', 10);
      store.updateToolSettings({ penWidth: w });
      this.updateIndicators();
    });

    // Drawing Cursor listener
    this._container.querySelectorAll('[data-drawing-cursor]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const cursor = el.getAttribute('data-drawing-cursor') as any;
        if (cursor) {
          store.updateToolSettings({ drawingCursor: cursor });
          this.updateIndicators();
        }
      });
    });

    // Highlighter listeners
    this._container.querySelectorAll('[data-hl-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-hl-color');
        if (color) {
          store.updateToolSettings({ highlighterColor: color });
          this.updateIndicators();
        }
      });
    });

    const hlPicker = this._container.querySelector<HTMLInputElement>('#hover-hl-color-picker');
    hlPicker?.addEventListener('input', (e) => {
      const color = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ highlighterColor: color });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-hl-width]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const w = parseInt(el.getAttribute('data-hl-width') || '20', 10);
        store.updateToolSettings({ highlighterWidth: w });
        this.updateIndicators();
      });
    });

    const hlWidthSlider = this._container.querySelector<HTMLInputElement>('#hover-hl-width-slider');
    hlWidthSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const w = parseInt((e.target as HTMLInputElement).value || '20', 10);
      store.updateToolSettings({ highlighterWidth: w });
      this.updateIndicators();
    });

    const hlOpSlider = this._container.querySelector<HTMLInputElement>('#hover-hl-opacity-slider');
    hlOpSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const pct = parseInt((e.target as HTMLInputElement).value || '45', 10);
      store.updateToolSettings({ highlighterOpacity: pct / 100 });
      this.updateIndicators();
    });

    this._container.querySelector('[data-hl-straight-toggle]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      store.updateToolSettings({ highlighterStraightLine: !store.toolSettings.highlighterStraightLine });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-hl-tip]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const tip = el.getAttribute('data-hl-tip');
        if (tip === 'round' || tip === 'chisel' || tip === 'rectangle') {
          store.updateToolSettings({ highlighterTipShape: tip });
          this.updateIndicators();
        }
      });
    });

    this._container.querySelectorAll('[data-hl-opacity]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const op = parseFloat(el.getAttribute('data-hl-opacity') || '0.45');
        store.updateToolSettings({ highlighterOpacity: op });
        this.updateIndicators();
      });
    });

    this._container.querySelectorAll('[data-hl-cursor]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = el.getAttribute('data-hl-cursor') as any;
        if (cur) {
          store.updateToolSettings({ highlighterCursor: cur });
          this.updateIndicators();
        }
      });
    });

    // Eraser listeners
    this._container.querySelectorAll('[data-eraser-mode]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = el.getAttribute('data-eraser-mode') as EraserMode;
        if (mode) {
          store.updateToolSettings({ eraserMode: mode });
          this.updateIndicators();
        }
      });
    });

    this._container.querySelectorAll('[data-eraser-width]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const w = parseInt(el.getAttribute('data-eraser-width') || '24', 10);
        store.updateToolSettings({ eraserWidth: w });
        this.updateIndicators();
      });
    });

    const eraserSlider = this._container.querySelector<HTMLInputElement>('#hover-eraser-width-slider');
    eraserSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const w = parseInt((e.target as HTMLInputElement).value || '24', 10);
      store.updateToolSettings({ eraserWidth: w });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-eraser-cursor]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = el.getAttribute('data-eraser-cursor') as any;
        if (cur) {
          store.updateToolSettings({ eraserCursor: cur });
          this.updateIndicators();
        }
      });
    });

    // Free-typed numeric + hex inputs (Enter/blur commits, Escape reverts)
    this._container.querySelectorAll<HTMLElement>('.gn-num-badge').forEach(badge => {
      badge.addEventListener('click', (e) => {
        e.stopPropagation();
        const inp = badge.querySelector<HTMLInputElement>('input');
        if (inp && document.activeElement !== inp) {
          inp.focus();
          inp.select();
        }
      });
    });

    const bindTyped = (selector: string, commit: (el: HTMLInputElement) => void) => {
      this._container.querySelectorAll<HTMLInputElement>(selector).forEach(el => {
        el.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(el);
            el.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            this.updateIndicators();
            el.blur();
          }
        });
        el.addEventListener('focus', () => el.select());
        el.addEventListener('change', () => commit(el));
        el.addEventListener('blur', () => commit(el));
      });
    };

    bindTyped('#hover-pen-width-input', (el) => {
      const w = Math.round(clampTypedNumber(el.value, 1, 50, store.toolSettings.penWidth));
      if (w !== store.toolSettings.penWidth) {
        store.updateToolSettings({ penWidth: w });
        this.updateIndicators();
      } else {
        el.value = String(w);
      }
    });

    bindTyped('#hover-hl-width-input', (el) => {
      const w = Math.round(clampTypedNumber(el.value, 2, 100, store.toolSettings.highlighterWidth));
      if (w !== store.toolSettings.highlighterWidth) {
        store.updateToolSettings({ highlighterWidth: w });
        this.updateIndicators();
      } else {
        el.value = String(w);
      }
    });

    bindTyped('#hover-hl-opacity-input', (el) => {
      const pct = Math.round(clampTypedNumber(el.value, 10, 90, Math.round((store.toolSettings.highlighterOpacity ?? 0.45) * 100)));
      const op = pct / 100;
      if (Math.abs((store.toolSettings.highlighterOpacity ?? 0.45) - op) >= 0.01) {
        store.updateToolSettings({ highlighterOpacity: op });
        this.updateIndicators();
      } else {
        el.value = String(pct);
      }
    });

    bindTyped('#hover-eraser-width-input', (el) => {
      const w = Math.round(clampTypedNumber(el.value, 4, 120, store.toolSettings.eraserWidth));
      if (w !== store.toolSettings.eraserWidth) {
        store.updateToolSettings({ eraserWidth: w });
        this.updateIndicators();
      } else {
        el.value = String(w);
      }
    });

    bindTyped('.shape-width-input', (el) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const cur = store.getEffectiveShapeSettings(target.shapeTool, target.slotId);
      const w = Math.round(clampTypedNumber(el.value, 0.5, 40, cur.shapeWidth) * 2) / 2;
      if (w !== cur.shapeWidth) {
        applyShapeWidth(el, w);
      } else {
        el.value = String(w);
      }
    });

    bindTyped('.shape-corner-radius-input', (el) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const cur = store.getEffectiveShapeSettings(target.shapeTool, target.slotId);
      const curRadius = cur.shapeCornerRadius ?? 0;
      const r = Math.round(clampTypedNumber(el.value, 0, 48, curRadius));
      if (r !== curRadius) {
        applyShapeCornerRadius(el, r);
      } else {
        el.value = String(r);
      }
    });

    bindTyped('#hover-font-size-input', (el) => {
      const sz = Math.round(clampTypedNumber(el.value, 6, 144, store.toolSettings.fontSize));
      if (sz !== store.toolSettings.fontSize) {
        store.updateToolSettings({ fontSize: sz });
        this.updateIndicators();
      } else {
        el.value = String(sz);
      }
    });

    const bindHex = (selector: string, get: () => string, set: (hex: string) => void) => {
      bindTyped(selector, (el) => {
        const current = get();
        const parsed = parseHexColor(el.value);
        if (parsed && parsed !== current.toLowerCase()) {
          set(parsed);
          this.updateIndicators();
        } else {
          el.value = current;
        }
      });
    };

    bindHex('#hover-pen-color-hex', () => store.toolSettings.penColor, (hex) => store.updateToolSettings({ penColor: hex }));
    bindHex('#hover-hl-color-hex', () => store.toolSettings.highlighterColor, (hex) => store.updateToolSettings({ highlighterColor: hex }));
    bindHex('#hover-text-color-hex', () => store.toolSettings.textColor, (hex) => store.updateToolSettings({ textColor: hex }));

    bindTyped('.shape-stroke-hex', (el) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const current = store.getEffectiveShapeSettings(target.shapeTool, target.slotId).shapeColor;
      const parsed = parseHexColor(el.value);
      if (parsed && parsed !== current.toLowerCase()) {
        applyShapeColor(el, parsed);
      } else {
        el.value = current;
      }
    });

    bindTyped('.shape-fill-hex', (el) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const current = store.getEffectiveShapeSettings(target.shapeTool, target.slotId).shapeFillColor;
      const raw = el.value.trim();
      if (raw === '') {
        if (current !== 'transparent') {
          applyShapeFill(el, 'transparent');
        }
        el.value = '';
        return;
      }
      const parsed = parseHexColor(raw);
      if (parsed && parsed !== current.toLowerCase()) {
        applyShapeFill(el, parsed);
      } else {
        el.value = current === 'transparent' ? '' : current;
      }
    });

    // Shapes listeners (scoped per individual shape tool & custom slot)
    const applyShapeColor = (el: Element, color: string) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      store.updateShapeToolSettings(target.shapeTool, { shapeColor: color }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (store.selectedAnnotationIds.has(ann.id) && 'strokeColor' in ann) {
              const prev = { ...ann };
              const next = { ...ann, strokeColor: color };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeWidth = (el: Element, w: number) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      store.updateShapeToolSettings(target.shapeTool, { shapeWidth: w }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (store.selectedAnnotationIds.has(ann.id) && 'strokeWidth' in ann) {
              const prev = { ...ann };
              const next = { ...ann, strokeWidth: w };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeStyle = (el: Element, st: 'solid' | 'dashed' | 'dotted') => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      store.updateShapeToolSettings(target.shapeTool, { shapeStyle: st }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (store.selectedAnnotationIds.has(ann.id) && 'strokeStyle' in ann) {
              const prev = { ...ann };
              const next = { ...ann, strokeStyle: st };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeHighlightMode = (el: Element, on: boolean) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const cur = store.getEffectiveShapeSettings(target.shapeTool, target.slotId);
      if (on) {
        const nextFillColor = cur.shapeFillColor === 'transparent'
          ? (cur.shapeColor || '#fef08a')
          : cur.shapeFillColor;
        const curOp = cur.shapeFillOpacity ?? 1.0;
        const nextFillOpacity = (curOp >= 0.85 || curOp <= 0.05) ? 0.35 : curOp;
        store.updateShapeToolSettings(
          target.shapeTool,
          {
            shapeHighlightMode: true,
            shapeOutline: false,
            shapeFillColor: nextFillColor,
            shapeFillOpacity: nextFillOpacity,
          },
          target.slotId
        );
      } else {
        store.updateShapeToolSettings(
          target.shapeTool,
          { shapeHighlightMode: false, shapeOutline: true },
          target.slotId
        );
      }
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (
              store.selectedAnnotationIds.has(ann.id) &&
              (ann.type === 'rectangle' || ann.type === 'ellipse' || ann.type === 'polygon' || ann.type === 'freeform-shape')
            ) {
              const prev = { ...ann };
              const next = on
                ? {
                    ...ann,
                    highlightMode: true,
                    outline: false,
                    fillColor: (!ann.fillColor || ann.fillColor === 'transparent')
                      ? (ann.strokeColor || '#fef08a')
                      : ann.fillColor,
                    fillOpacity: ((ann.fillOpacity ?? 1.0) >= 0.85 || (ann.fillOpacity ?? 1.0) <= 0.05)
                      ? 0.35
                      : ann.fillOpacity,
                  }
                : { ...ann, highlightMode: false, outline: true };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeFill = (el: Element, color: string) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const cur = store.getEffectiveShapeSettings(target.shapeTool, target.slotId);
      const nextFillOp = (color !== 'transparent' && (cur.shapeFillOpacity ?? 1) === 0)
        ? (cur.shapeHighlightMode ? 0.35 : 1.0)
        : (cur.shapeFillOpacity ?? 1.0);
      store.updateShapeToolSettings(target.shapeTool, { shapeFillColor: color, shapeFillOpacity: nextFillOp }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (store.selectedAnnotationIds.has(ann.id) && 'fillColor' in ann) {
              const prev = { ...ann };
              const next = { ...ann, fillColor: color, fillOpacity: nextFillOp };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeFillOpacity = (el: Element, opacity: number) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const clamped = Math.max(0, Math.min(1, opacity));
      store.updateShapeToolSettings(target.shapeTool, { shapeFillOpacity: clamped }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (store.selectedAnnotationIds.has(ann.id) && 'fillColor' in ann) {
              const prev = { ...ann };
              const next = { ...ann, fillOpacity: clamped };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    const applyShapeCornerRadius = (el: Element, radius: number) => {
      const target = this.resolveShapeCardTarget(el);
      if (!target) return;
      const clamped = Math.max(0, Math.min(48, Math.round(radius)));
      store.updateShapeToolSettings(target.shapeTool, { shapeCornerRadius: clamped }, target.slotId);
      this.updateIndicators();

      const doc = store.activeDocument;
      if (doc && store.selectedAnnotationIds.size > 0) {
        for (const pageIdx in doc.annotations) {
          doc.annotations[pageIdx].forEach(ann => {
            if (
              store.selectedAnnotationIds.has(ann.id) &&
              (ann.type === 'rectangle' || ann.type === 'polygon' || ann.type === 'freeform-shape')
            ) {
              const prev = { ...ann };
              const next = { ...ann, cornerRadius: clamped };
              history.execute(new ModifyAnnotationCommand(parseInt(pageIdx, 10), prev, next));
            }
          });
        }
        store.setActivePageIndex(store.activePageIndex);
      }
    };

    this._container.querySelectorAll('[data-shape-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-shape-color');
        if (color) applyShapeColor(el, color);
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-color-picker').forEach(picker => {
      const handleColor = (e: Event) => {
        const input = e.target as HTMLInputElement;
        applyShapeColor(input, input.value);
      };
      picker.addEventListener('input', handleColor);
      picker.addEventListener('change', handleColor);
    });

    this._container.querySelectorAll('[data-shape-width]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const w = parseFloat(el.getAttribute('data-shape-width') || '2');
        applyShapeWidth(el, w);
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-width-slider').forEach(slider => {
      slider.addEventListener('input', (e) => {
        e.stopPropagation();
        const input = e.target as HTMLInputElement;
        const w = parseFloat(input.value || '2');
        applyShapeWidth(input, w);
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-corner-radius-slider').forEach(slider => {
      slider.addEventListener('input', (e) => {
        e.stopPropagation();
        const input = e.target as HTMLInputElement;
        const r = parseFloat(input.value || '0');
        if (Number.isFinite(r)) {
          applyShapeCornerRadius(input, r);
        }
      });
    });

    this._container.querySelectorAll('[data-rectangle-mode]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = el.getAttribute('data-rectangle-mode');
        const target = this.resolveShapeCardTarget(el);
        if (!target || target.shapeTool !== 'rectangle') return;
        store.updateShapeToolSettings('rectangle', { rectangleSquareMode: mode === 'square' }, target.slotId);
        this.updateIndicators();
      });
    });

    this._container.querySelectorAll('[data-ellipse-mode]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = el.getAttribute('data-ellipse-mode');
        const target = this.resolveShapeCardTarget(el);
        if (!target || target.shapeTool !== 'ellipse') return;
        store.updateShapeToolSettings('ellipse', { ellipseCircleMode: mode === 'circle' }, target.slotId);
        this.updateIndicators();
      });
    });

    this._container.querySelectorAll('[data-shape-style]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const st = el.getAttribute('data-shape-style') as any;
        if (st) applyShapeStyle(el, st);
      });
    });

    this._container.querySelectorAll('[data-shape-highlight-toggle]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const target = this.resolveShapeCardTarget(el);
        if (!target) return;
        const cur = store.getEffectiveShapeSettings(target.shapeTool, target.slotId);
        applyShapeHighlightMode(el, !cur.shapeHighlightMode);
      });
    });

    this._container.querySelectorAll('[data-shape-opt]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = el.getAttribute('data-shape-opt') as ToolOptionKey | null;
        const target = this.resolveShapeCardTarget(el);
        if (!key || !target) return;
        if (target.slotId) {
          const slot = store.getEffectiveCustomToolbarSlot(target.slotId);
          if (slot && slot.tool === target.shapeTool) {
            const cur = slot.options?.[key] ?? store.toolOption(target.shapeTool, key);
            store.setCustomSlotOption(target.slotId, key, !cur);
            this.updateIndicators();
            return;
          }
        }
        store.setToolOption(target.shapeTool, key, !store.toolOption(target.shapeTool, key));
        this.updateIndicators();
      });
    });

    this._container.querySelectorAll('[data-shape-fill="transparent"]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        applyShapeFill(el, 'transparent');
      });
    });

    this._container.querySelectorAll('[data-shape-fill-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-shape-fill-color');
        if (color) applyShapeFill(el, color);
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-fill-picker').forEach(picker => {
      const handleFill = (e: Event) => {
        const input = e.target as HTMLInputElement;
        applyShapeFill(input, input.value);
      };
      picker.addEventListener('input', handleFill);
      picker.addEventListener('change', handleFill);
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-fill-opacity-slider').forEach(slider => {
      slider.addEventListener('input', (e) => {
        e.stopPropagation();
        const input = e.target as HTMLInputElement;
        const pct = parseFloat(input.value || '100');
        if (Number.isFinite(pct)) {
          applyShapeFillOpacity(input, Math.max(0, Math.min(100, pct)) / 100);
        }
      });
    });

    this._container.querySelectorAll<HTMLInputElement>('.shape-fill-opacity-input').forEach(input => {
      const commitPct = (e: Event) => {
        e.stopPropagation();
        const el = e.target as HTMLInputElement;
        const raw = parseFloat(el.value);
        if (Number.isFinite(raw)) {
          const clamped = Math.max(0, Math.min(100, Math.round(raw)));
          applyShapeFillOpacity(el, clamped / 100);
        }
      };
      input.addEventListener('input', commitPct);
      input.addEventListener('change', commitPct);
    });

    // Text listeners
    this._container.querySelectorAll('[data-text-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-text-color');
        if (color) {
          store.updateToolSettings({ textColor: color });
          this.updateIndicators();
        }
      });
    });

    const textPicker = this._container.querySelector<HTMLInputElement>('#hover-text-color-picker');
    textPicker?.addEventListener('input', (e) => {
      const color = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ textColor: color });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-font-size]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const sz = parseInt(el.getAttribute('data-font-size') || '16', 10);
        store.updateToolSettings({ fontSize: sz });
        this.updateIndicators();
      });
    });

    const fontSlider = this._container.querySelector<HTMLInputElement>('#hover-font-size-slider');
    fontSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const sz = parseInt((e.target as HTMLInputElement).value || '16', 10);
      store.updateToolSettings({ fontSize: sz });
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-font-fam]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const fam = el.getAttribute('data-font-fam');
        if (fam) {
          store.updateToolSettings({ fontFamily: fam });
          this.updateIndicators();
        }
      });
    });

    // Sticky Note listeners
    this._container.querySelectorAll('[data-note-color]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-note-color');
        if (color) {
          store.updateToolSettings({ noteColor: color });
          this.updateIndicators();
        }
      });
    });

    const noteColorPicker = this._container.querySelector<HTMLInputElement>('#hover-note-color-picker');
    noteColorPicker?.addEventListener('input', (e) => {
      const color = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ noteColor: color });
      this.updateIndicators();
    });

    const noteColorHex = this._container.querySelector<HTMLInputElement>('#hover-note-color-hex');
    noteColorHex?.addEventListener('change', (e) => {
      const parsed = parseHexColor((e.target as HTMLInputElement).value);
      if (parsed) {
        store.updateToolSettings({ noteColor: parsed });
      }
      this.updateIndicators();
    });

    this._container.querySelectorAll('[data-note-textcolor]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = el.getAttribute('data-note-textcolor');
        if (color) {
          store.updateToolSettings({ noteTextColor: color });
          this.updateIndicators();
        }
      });
    });

    const noteTextColorPicker = this._container.querySelector<HTMLInputElement>('#hover-note-textcolor-picker');
    noteTextColorPicker?.addEventListener('input', (e) => {
      const color = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ noteTextColor: color });
      this.updateIndicators();
    });

    const noteFsSlider = this._container.querySelector<HTMLInputElement>('#hover-note-fontsize-slider');
    noteFsSlider?.addEventListener('input', (e) => {
      e.stopPropagation();
      const sz = parseInt((e.target as HTMLInputElement).value || '24', 10);
      store.updateToolSettings({ noteFontSize: sz });
      this.updateIndicators();
    });

    const noteFsInput = this._container.querySelector<HTMLInputElement>('#hover-note-fontsize-input');
    noteFsInput?.addEventListener('change', (e) => {
      e.stopPropagation();
      const sz = clampTypedNumber((e.target as HTMLInputElement).value, 10, 96, store.toolSettings.noteFontSize || 24);
      store.updateToolSettings({ noteFontSize: Math.round(sz) });
      this.updateIndicators();
    });

    const noteAuthorInput = this._container.querySelector<HTMLInputElement>('#hover-note-author-input');
    noteAuthorInput?.addEventListener('input', (e) => {
      e.stopPropagation();
      const author = (e.target as HTMLInputElement).value;
      store.updateToolSettings({ noteAuthor: author });
      this.updateIndicators();
    });

    // Stamp listeners
    this._container.querySelectorAll('[data-stamp-choice]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const st = el.getAttribute('data-stamp-choice');
        if (st) {
          store.updateToolSettings({ stampPreset: st });
          if (!store.activeToolbarSlotId) {
            store.setActiveTool('stamp');
          }
          this.updateIndicators();
        }
      });
    });

    this._container.querySelector('[data-insert-custom-image]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.unpinAll();
      (window as any).app?.promptInsertImage?.();
    });

    // Measure listeners
    this._container.querySelectorAll('[data-measure-mode]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = el.getAttribute('data-measure-mode') as 'measure-distance' | 'measure-area' | 'measure-angle' | null;
        if (mode) {
          store.updateToolSettings({ measureMode: mode });
          if (store.activeToolbarSlotId) {
            store.activateToolbarSlot(store.activeToolbarSlotId);
          } else {
            store.setActiveTool(mode);
          }
          this.updateIndicators();
        }
      });
    });

    this._container.querySelectorAll('[data-measure-unit]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const u = el.getAttribute('data-measure-unit') as any;
        if (u) {
          store.updateToolSettings({ measureUnit: u });
          this.updateIndicators();
        }
      });
    });

    this._container.querySelectorAll('[data-measure-scale]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const sc = parseFloat(el.getAttribute('data-measure-scale') || '1');
        if (Number.isFinite(sc) && sc > 0) {
          store.updateToolSettings({ measureScale: sc });
          this.updateIndicators();
        }
      });
    });

    bindTyped('#hover-measure-scale-input', (el) => {
      const sc = clampTypedNumber(el.value, 0.001, 10000, store.toolSettings.measureScale ?? 1);
      if (Math.abs(sc - (store.toolSettings.measureScale ?? 1)) > 1e-6) {
        store.updateToolSettings({ measureScale: sc });
        this.updateIndicators();
      } else {
        el.value = String(Number(sc.toFixed(4)));
      }
    });

    // Delete selected
    this._container.querySelector('#del-selected-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const doc = store.activeDocument;
      const selectedIds = Array.from(store.selectedAnnotationIds);
      if (!doc || selectedIds.length === 0) return;
      for (const pageIdx in doc.annotations) {
        const anns = doc.annotations[pageIdx].filter(a => selectedIds.includes(a.id));
        if (anns.length > 0) {
          history.execute(new DeleteAnnotationsCommand(parseInt(pageIdx, 10), anns));
        }
      }
      store.clearSelection();
    });

    // My Colors: "+" opens our custom color picker whose choice is saved to
    // the shared palette; right-click on ANY swatch removes it.
    this._container.querySelectorAll<HTMLElement>('[data-add-palette-trigger]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const input = btn.parentElement?.querySelector<HTMLInputElement>('[data-add-palette-input]')
          ?? btn.nextElementSibling as HTMLInputElement | null;
        if (!input) return;
        openCustomColorPickerForInput(input, btn, {
          commitOnly: true,
          title: tr('Add to My Colors', 'افزودن به رنگ‌های من'),
        });
      });
    });
    this._container.querySelectorAll<HTMLInputElement>('[data-add-palette-input]').forEach(input => {
      input.addEventListener('change', () => {
        const color = input.value;
        if (!color) return;
        const current = store.appSettings.customPalette;
        if (current.some(c => c.toLowerCase() === color.toLowerCase())) return;
        store.updateAppSettings({ customPalette: [...current, color].slice(-24) });
        this.render();
      });
    });
    this._container.querySelectorAll<HTMLElement>('[data-remove-key]').forEach(swatch => {
      swatch.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = swatch.getAttribute('data-remove-key');
        if (!key) return;
        if (key.startsWith('custom:')) {
          const color = key.slice('custom:'.length);
          store.updateAppSettings({
            customPalette: store.appSettings.customPalette.filter(c => c.toLowerCase() !== color.toLowerCase())
          });
        } else if (key.startsWith('default:')) {
          const entry = key.slice('default:'.length);
          if (entry.indexOf(':') < 0) return;
          const current = store.appSettings.removedDefaultColors;
          if (current.includes(entry)) return;
          store.updateAppSettings({ removedDefaultColors: [...current, entry] });
        } else {
          return;
        }
        this.render();
      });
    });

    enhanceRangeSliders(this._container);
    this.applyFloatingPosition();
    this.bindDockDrag();
  }

  /**
   * Unified three-dot handle controller:
   * - Simple click (movement < TOOLBAR_DRAG_THRESHOLD_PX): toggles the existing
   *   `toolbarEdgeBar` presentation between Integrated Full-Edge Bar and Floating Capsule
   *   when docked to Top, Bottom, Left, or Right.
   * - Drag (movement >= TOOLBAR_DRAG_THRESHOLD_PX): follows the pointer 1:1 and reveals
   *   all 8 visual drop targets (4 flush Full-Edge Bar targets + 4 inset Floating Capsule
   *   targets on Top, Bottom, Left, and Right). Dropping outside all 8 targets preserves
   *   the existing free-floating positioning and coordinate logic.
   */
  private bindDockDrag(): void {
    const handle = this._container.querySelector<HTMLElement>('.toolbar-drag-handle');
    if (!handle) return;

    const headerEl = document.querySelector<HTMLElement>('.app-header');

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startY = e.clientY;
      const startDock = store.appSettings.toolbarDock;
      const startEdgeBar = isToolbarEdgeBarActive(startDock, store.appSettings.toolbarEdgeBar);
      const startFloatPos = store.appSettings.toolbarFloatPos;
      const headerHeight = headerEl?.getBoundingClientRect().bottom || 52;
      const startRect = this._container.getBoundingClientRect();

      let dragging = false;
      let grabOffsetX = startX - startRect.left;
      let grabOffsetY = startY - startRect.top;
      let overlay: HTMLElement | null = null;
      let targetEls: HTMLElement[] = [];

      const beginDrag = () => {
        if (dragging) return;
        dragging = true;
        this.unpinAll();

        this._container.dataset.edgeBar = 'false';
        document.body.dataset.toolbarEdgeBar = 'false';
        if (startDock === 'left' || startDock === 'right' || startEdgeBar) {
          this._container.dataset.dock = 'float';
          const newRect = this._container.getBoundingClientRect();
          const handleRect = handle.getBoundingClientRect();
          grabOffsetX = (handleRect.left - newRect.left) + handleRect.width / 2;
          grabOffsetY = (handleRect.top - newRect.top) + handleRect.height / 2;
        } else {
          this._container.dataset.dock = 'float';
        }

        this._container.classList.add('is-dragging');
        document.body.classList.add('is-toolbar-dragging');

        overlay = document.createElement('div');
        overlay.id = 'toolbar-drop-overlay';
        overlay.className = 'toolbar-drop-overlay';
        overlay.style.setProperty('--toolbar-header-bottom', `${Math.round(headerHeight)}px`);
        overlay.setAttribute('aria-hidden', 'true');
        overlay.innerHTML = ALL_TOOLBAR_DROP_TARGETS.map(tSpec => `
          <div class="toolbar-drop-target is-${tSpec.edgeBar ? 'edge-bar' : 'capsule'}"
               data-edge="${tSpec.edge}"
               data-edge-bar="${tSpec.edgeBar ? 'true' : 'false'}"></div>
        `).join('');
        document.body.appendChild(overlay);
        targetEls = Array.from(overlay.querySelectorAll<HTMLElement>('.toolbar-drop-target'));
        requestAnimationFrame(() => overlay?.classList.add('is-visible'));
      };

      const hitTestTarget = (clientX: number, clientY: number): ToolbarDropTarget | null => {
        for (const el of targetEls) {
          const r = el.getBoundingClientRect();
          if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
            return {
              edge: el.dataset.edge as ToolbarDropTarget['edge'],
              edgeBar: el.dataset.edgeBar === 'true',
            };
          }
        }
        return detectToolbarDropTarget(
          clientX,
          clientY,
          window.innerWidth,
          window.innerHeight,
          headerHeight
        );
      };

      const moveBarTo = (clientX: number, clientY: number) => {
        const bw = this._container.offsetWidth || 620;
        const bh = this._container.offsetHeight || 52;
        const clamped = clampToolbarFloatPos(
          clientX - grabOffsetX,
          clientY - grabOffsetY,
          bw,
          bh,
          window.innerWidth,
          window.innerHeight,
          headerHeight,
          6
        );
        this._container.style.left = `${clamped.x}px`;
        this._container.style.top = `${clamped.y}px`;
        this._container.style.right = 'auto';
        this._container.style.bottom = 'auto';
        this._container.style.transform = 'none';

        const activeTarget = hitTestTarget(clientX, clientY);
        for (const el of targetEls) {
          const isMatch = Boolean(
            activeTarget &&
            el.dataset.edge === activeTarget.edge &&
            (el.dataset.edgeBar === 'true') === activeTarget.edgeBar
          );
          el.classList.toggle('is-active', isMatch);
        }
        return { clamped, activeTarget };
      };

      const dismissOverlay = () => {
        const el = overlay;
        overlay = null;
        targetEls = [];
        if (!el) return;
        el.classList.remove('is-visible');
        window.setTimeout(() => el.remove(), 180);
      };

      try {
        handle.setPointerCapture(e.pointerId);
      } catch (_) {}

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId && ev.pointerType !== 'mouse') return;
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < TOOLBAR_DRAG_THRESHOLD_PX) {
            return;
          }
          beginDrag();
        }
        moveBarTo(ev.clientX, ev.clientY);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          finish(null, false);
        }
      };

      let finished = false;
      const finish = (ev: PointerEvent | null, commit: boolean) => {
        if (finished) return;
        finished = true;
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        try {
          if (handle.hasPointerCapture?.(e.pointerId)) {
            handle.releasePointerCapture(e.pointerId);
          }
        } catch (_) {}

        if (!dragging) {
          // Simple click below drag threshold: execute the exact existing edge-bar toggle when docked.
          if (commit && isToolbarEdgeDocked(startDock)) {
            this.unpinAll();
            const next = !isToolbarEdgeBarActive(startDock, store.appSettings.toolbarEdgeBar);
            this.triggerLayoutSettle();
            store.updateAppSettings({ toolbarEdgeBar: next });
            requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
          }
          return;
        }

        this._container.classList.remove('is-dragging');
        document.body.classList.remove('is-toolbar-dragging');

        if (commit && ev) {
          const { clamped, activeTarget } = moveBarTo(ev.clientX, ev.clientY);
          dismissOverlay();
          this.triggerLayoutSettle();
          store.updateAppSettings(
            resolveToolbarStateAfterDrag(
              activeTarget?.edge ?? null,
              clamped,
              activeTarget?.edgeBar ?? false
            )
          );
          requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
          return;
        }

        dismissOverlay();
        // Cancelled: revert cleanly
        this._container.dataset.dock = startDock;
        this._container.dataset.edgeBar = startEdgeBar ? 'true' : 'false';
        document.body.dataset.toolbarEdgeBar = startEdgeBar ? 'true' : 'false';
        if (startDock === 'float' && startFloatPos) {
          this.applyFloatingPosition();
        } else {
          this._container.style.left = '';
          this._container.style.top = '';
          this._container.style.right = '';
          this._container.style.bottom = '';
          this._container.style.transform = '';
        }
        this.scheduleScrollAnchorSync();
      };

      const onUp = (ev: PointerEvent) => finish(ev, true);
      const onCancel = () => finish(null, false);

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    });
  }
}
