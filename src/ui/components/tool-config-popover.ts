/**
 * Custom Tool Configuration Popover Modal
 *
 * Reuses the exact Goodnotes-style toolbar popover visuals, live SVG/typography
 * previews, sliders, tiles, color swatches, and toggle switches so users
 * configure a brand-new custom toolbar tool inside the exact same familiar UI
 * — plus a dedicated Tool Name input at the top of every tool modal.
 */

import { inkPreview, syncInkPreview, pressureRow } from './ink-preview';
import { penModeMarkup, bindPenModes, syncPenModes } from './pen-modes';
import { store } from '../../core/store';
import { editorToolIcon, getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import {
  EraserMode,
  SEGMENT_TOOLS,
  ToolOptionKey,
  ToolSettings,
  ToolType,
} from '../../core/types';
import {
  APP_FONT_OPTIONS,
  resolveAnnotationFontCss,
  resolveAnnotationFontFamily,
} from '../../core/fonts';
import {
  extractToolOptionsSnapshot,
  extractToolSettingsSnapshot,
  suggestNextColorForTool,
} from '../../core/toolbar-slots';
import { getToolShortLabel } from './toolbar';

export interface CustomToolModalResult {
  label: string;
  settings: Partial<ToolSettings>;
  options?: Partial<Record<ToolOptionKey, boolean>>;
}

export interface CustomToolModalCallbacks {
  onConfirm: (result: CustomToolModalResult) => void;
  onCancel?: () => void;
}

export interface CustomToolModalInitial {
  label?: string;
  settings?: Partial<ToolSettings>;
  options?: Partial<Record<ToolOptionKey, boolean>>;
  confirmLabel?: string;
}

const MODAL_OVERLAY_ID = 'gn-custom-tool-modal-overlay';

const PEN_COLORS = ['#ef4444', '#3b82f6', '#10b981', '#000000', '#f59e0b', '#8b5cf6', '#ec4899'];
const HL_COLORS = ['#fef08a', '#86efac', '#f472b6', '#7dd3fc', '#fdba74', '#d8b4fe'];
const SHAPE_COLORS = ['#ef4444', '#3b82f6', '#10b981', '#000000', '#ffffff', '#f59e0b', '#8b5cf6'];
const TEXT_COLORS = ['#111827', '#ef4444', '#2563eb', '#10b981', '#7c3aed', '#ffffff'];
const NOTE_PAPER_COLORS = ['#ebd09e', '#fef08a', '#bbf7d0', '#bae6fd', '#fbcfe8', '#e9d5ff', '#fed7aa'];
const NOTE_INK_COLORS = ['#3b2f1e', '#0f172a', '#1e3a8a', '#065f46', '#991b1b', '#581c87'];
const STAMP_PRESETS = ['APPROVED', 'CONFIDENTIAL', 'DRAFT', 'SIGN_HERE', 'PAID', 'VOID'];
const MEASURE_UNITS = ['mm', 'cm', 'm', 'in', 'ft', 'pt', 'px'] as const;

const TOOL_ICON_MAP: Record<string, string> = {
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
  stamp: 'stamp',
  'measure-distance': 'measure',
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sliderPercent(val: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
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

function shapePreviewStrokeWidth(w: number): number {
  return Math.min(18, Math.max(1.2, w * 1.1));
}

function shapeDashArray(style: string, w: number): string {
  const sw = shapePreviewStrokeWidth(w);
  if (style === 'dashed') return `${Math.max(6, sw * 2.8)} ${Math.max(4, sw * 1.8)}`;
  if (style === 'dotted') return `1.2 ${Math.max(4, sw * 2.1)}`;
  return 'none';
}

function renderMeasurePreviewSvg(mode: string, unit: string, scale: number): string {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (mode === 'measure-angle') {
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 58" fill="none" aria-hidden="true">
        <line x1="78" y1="46" x2="200" y2="46" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
        <line x1="78" y1="46" x2="164" y2="10" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
        <path d="M 116 46 A 38 38 0 0 0 112 31" stroke="var(--accent)" stroke-width="1.75" fill="none"/>
        <circle cx="78" cy="46" r="3" fill="var(--accent)"/>
        <text x="150" y="37" fill="var(--text-primary)" font-size="11" font-weight="600" class="gn-measure-preview-text">24.0°</text>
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

function renderShapePreviewSvg(s: ToolSettings, shapeType: ToolType): string {
  const highlightOn = Boolean(s.shapeHighlightMode) && shapeType !== 'line' && shapeType !== 'arrow';
  const showOutline = !highlightOn && s.shapeOutline !== false;
  const strokeCol =
    shapeType === 'line' || shapeType === 'arrow'
      ? s.shapeColor
      : showOutline
        ? s.shapeColor
        : 'none';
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
        <rect class="gn-shape-preview-el gn-rect-preview-el" x="${isSquare ? 108 : 68}" y="${isSquare ? 11 : 13}" width="${isSquare ? 44 : 124}" height="${isSquare ? 44 : 40}" rx="${Math.min(20, cornerRad)}"
              stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="${joinAttr}" ${dashAttr}/>
      </svg>
    `;
  }
  if (shapeType === 'ellipse') {
    const isCircle = Boolean(s.ellipseCircleMode);
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
        <ellipse class="gn-shape-preview-el gn-ellipse-preview-el" cx="130" cy="33" rx="${isCircle ? 22 : 60}" ry="${isCircle ? 22 : 21}"
                 stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" ${dashAttr}/>
      </svg>
    `;
  }
  if (shapeType === 'line') {
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
        <line class="gn-shape-preview-el" x1="40" y1="46" x2="220" y2="20"
              stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" ${dashAttr}/>
      </svg>
    `;
  }
  if (shapeType === 'arrow') {
    return `
      <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
        <line class="gn-shape-preview-el" x1="42" y1="45" x2="214" y2="21"
              stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" ${dashAttr}/>
        <polyline class="gn-shape-preview-arrow-head" points="204 16 216 21 206 31"
                  stroke="${strokeCol}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      </svg>
    `;
  }
  return `
    <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
      <polygon class="gn-shape-preview-el" points="130,10 184,26 164,55 96,55 76,26"
               stroke="${strokeCol}" fill="${fillCol}" fill-opacity="${fillOp}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="${joinAttr}" ${dashAttr}/>
    </svg>
  `;
}

function renderSwatches(
  colors: string[],
  activeColor: string,
  dataAttr: string,
  extraStyle = ''
): string {
  const customPalette = store.appSettings.customPalette || [];
  const allColors = [...colors];
  for (const c of customPalette) {
    if (!allColors.some((x) => x.toLowerCase() === c.toLowerCase())) {
      allColors.push(c);
    }
  }
  return allColors
    .map((c) => {
      const active = activeColor.toLowerCase() === c.toLowerCase();
      const border = c.toLowerCase() === '#ffffff' ? 'border: 1.5px solid var(--border-strong);' : '';
      return `<button type="button" class="color-swatch ${active ? 'active' : ''}" style="background-color:${c};${border}${extraStyle}" ${dataAttr}="${c}" title="${c}" aria-label="${c}"></button>`;
    })
    .join('');
}

export function isCustomToolConfigModalOpen(): boolean {
  return Boolean(document.getElementById(MODAL_OVERLAY_ID));
}

export function closeCustomToolConfigModal(): void {
  const existing = document.getElementById(MODAL_OVERLAY_ID);
  if (existing) {
    existing.remove();
  }
}

/**
 * Opens a Goodnotes-style popover modal for configuring & naming a new custom toolbar tool.
 */
export function openCustomToolConfigModal(
  tool: ToolType,
  callbacks: CustomToolModalCallbacks,
  initial?: CustomToolModalInitial
): void {
  closeCustomToolConfigModal();

  const base = store.getBuiltinToolSettings();
  const draft: ToolSettings = {
    ...base,
    ...(initial?.settings ?? {}),
    snapAngle15: {
      ...(base.snapAngle15 || {}),
      ...(initial?.settings?.snapAngle15 || {}),
    },
    connectLines: {
      ...(base.connectLines || {}),
      ...(initial?.settings?.connectLines || {}),
    },
  };
  if (initial?.options?.snapAngle15 !== undefined) {
    draft.snapAngle15 = { ...(draft.snapAngle15 || {}), [tool]: initial.options.snapAngle15 };
  }
  if (initial?.options?.connectLines !== undefined) {
    draft.connectLines = { ...(draft.connectLines || {}), [tool]: initial.options.connectLines };
  }

  // Pre-seed a fresh color suggestion only when creating a brand-new custom preset
  if (!initial) {
    const baseColor =
      tool === 'pen'
        ? base.penColor
        : tool === 'highlighter'
          ? base.highlighterColor
          : tool === 'text'
            ? base.textColor
            : tool === 'sticky-note'
              ? base.noteColor
              : base.shapeColor;
    const suggested = suggestNextColorForTool(tool, store.customToolbarSlots, baseColor);
    if (suggested) {
      if (tool === 'pen') draft.penColor = suggested;
      else if (tool === 'highlighter') draft.highlighterColor = suggested;
      else if (tool === 'text') draft.textColor = suggested;
      else if (tool === 'sticky-note') draft.noteColor = suggested;
      else if (
        tool === 'rectangle' ||
        tool === 'ellipse' ||
        tool === 'line' ||
        tool === 'arrow' ||
        tool === 'polygon'
      ) {
        draft.shapeColor = suggested;
      }
    }
  }

  let draftLabel = initial?.label ?? '';
  const confirmButtonLabel = initial?.confirmLabel || tr('Add to Toolbar', 'افزودن به نوار ابزار');
  const confirmButtonIcon = initial ? 'check' : 'plus';
  const toolLabel = getToolShortLabel(tool);

  const overlay = document.createElement('div');
  overlay.id = MODAL_OVERLAY_ID;
  overlay.className = 'gn-config-modal-overlay tool-preset-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', tr(`Configure ${toolLabel}`, `تنظیم ${toolLabel}`));

  const getMetaBadge = (): string => {
    switch (tool) {
      case 'pen':
        return `${draft.penWidth}px`;
      case 'highlighter':
        return `${draft.highlighterWidth}px · ${Math.round((draft.highlighterOpacity ?? 0.45) * 100)}%`;
      case 'eraser':
        return `${draft.eraserWidth}px`;
      case 'rectangle':
      case 'ellipse':
      case 'line':
      case 'arrow':
      case 'polygon':
        return `${draft.shapeWidth}px`;
      case 'text':
        return `${draft.fontSize}px`;
      case 'sticky-note':
        return `${draft.noteFontSize || 24}px`;
      case 'stamp':
        return (draft.stampPreset || 'APPROVED').replace('_', ' ');
      case 'measure-distance': {
        const mode = draft.measureMode || 'measure-distance';
        return mode === 'measure-angle'
          ? 'deg (°)'
          : mode === 'measure-area'
            ? `${draft.measureUnit}²`
            : draft.measureUnit;
      }
      default:
        return '';
    }
  };

  const renderToolSpecificBody = (): string => {

    if (tool === 'pen') {
      const penWidths = [1, 2, 4, 8];
      return `
        ${inkPreview('pen')}
              ${penModeMarkup(draft)}

        <div class="gn-section">
          <div class="gn-tile-grid cols-4" role="group" aria-label="${tr('Drawing cursor', 'نشانگر قلم')}">
            ${([
              { id: 'pen', icon: 'cursorPen', label: tr('Pen', 'قلم') },
              { id: 'dot', icon: 'cursorDot', label: tr('Dot', 'نقطه') },
              { id: 'circle', icon: 'cursorCircle', label: tr('Circle', 'دایره') },
              { id: 'crosshair', icon: 'cursorCrosshair', label: tr('Cross', 'به‌علاوه') },
            ] as const)
              .map(
                (c) => `
                  <button type="button" class="gn-icon-tile mode-toggle-btn ${(draft.drawingCursor || 'pen') === c.id ? 'active' : ''}" data-m-drawing-cursor="${c.id}">
                    <span class="gn-tile-icon">${getIconSvg(c.icon, 20)}</span>
                    <span class="gn-tile-label">${c.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Stroke Size', 'ضخامت قلم')}</span>
            <div class="gn-size-header-controls">
              <div class="size-pills-group gn-dots-strip">
                ${penWidths
                  .map(
                    (w) => `
                      <button type="button" class="size-pill gn-dot-btn ${draft.penWidth === w ? 'active' : ''}" data-m-pen-width="${w}" title="${w}px">
                        <span class="size-dot" style="width:${Math.min(14, Math.max(3.5, w * 1.15))}px; height:${Math.min(14, Math.max(3.5, w * 1.15))}px;"></span>
                      </button>
                    `
                  )
                  .join('')}
              </div>
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input" data-m-pen-width-input min="1" max="50" step="1" value="${draft.penWidth}" aria-label="${tr('Pen width', 'ضخامت قلم')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-pen-width-slider min="1" max="50" step="1" value="${draft.penWidth}" style="--slider-pct:${sliderPercent(draft.penWidth, 1, 50)}%" aria-label="${tr('Pen width slider', 'نوار ضخامت قلم')}">
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Ink Color', 'رنگ جوهر')}</span>
            <input type="text" class="hex-type-input" data-m-pen-hex value="${draft.penColor}" spellcheck="false" maxlength="7" aria-label="${tr('Pen color hex', 'کد رنگ قلم')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${renderSwatches(PEN_COLORS, draft.penColor, 'data-m-pen-color')}
            <div class="color-picker-wrapper" title="${tr('Custom color picker', 'انتخاب رنگ دلخواه')}">
              <input type="color" class="color-picker-input" data-m-pen-picker value="${parseHexColor(draft.penColor) || '#ef4444'}">
            </div>
          </div>
        </div>
      `;
    }

    if (tool === 'highlighter') {
      const hlWidths = [12, 20, 32, 48];
      const opPct = Math.round((draft.highlighterOpacity ?? 0.45) * 100);
      const safeColor = parseHexColor(draft.highlighterColor) || '#fef08a';
      return `
        ${inkPreview('highlighter')}

        <div class="gn-section">
          <div class="gn-tile-grid cols-3">
            <button type="button" class="gn-icon-tile mode-toggle-btn ${(draft.highlighterTipShape || 'round') === 'round' ? 'active' : ''}" data-m-hl-tip="round">
              <span class="gn-tile-icon">${getIconSvg('tipRound', 22)}</span>
              <span class="gn-tile-label">${tr('Round Tip', 'نوک گرد')}</span>
            </button>
            <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.highlighterTipShape === 'chisel' ? 'active' : ''}" data-m-hl-tip="chisel">
              <span class="gn-tile-icon">${getIconSvg('tipChisel', 22)}</span>
              <span class="gn-tile-label">${tr('Chisel Tip', 'نوک مورب')}</span>
            </button>
            <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.highlighterTipShape === 'rectangle' ? 'active' : ''}" data-m-hl-tip="rectangle">
              <span class="gn-tile-icon">${getIconSvg('tipRectangle', 22)}</span>
              <span class="gn-tile-label">${tr('Rectangle', 'مستطیلی')}</span>
            </button>
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Width', 'ضخامت')}</span>
            <div class="gn-size-header-controls">
              <div class="size-pills-group gn-dots-strip">
                ${hlWidths
                  .map(
                    (w) => `
                      <button type="button" class="size-pill gn-dot-btn ${draft.highlighterWidth === w ? 'active' : ''}" data-m-hl-width="${w}" title="${w}px">
                        <span class="size-dot" style="width:${Math.min(14, Math.max(5, w * 0.28))}px; height:${Math.min(14, Math.max(5, w * 0.28))}px;"></span>
                      </button>
                    `
                  )
                  .join('')}
              </div>
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input" data-m-hl-width-input min="2" max="100" step="1" value="${draft.highlighterWidth}" aria-label="${tr('Highlighter width', 'ضخامت هایلایتر')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-hl-width-slider min="2" max="100" step="1" value="${draft.highlighterWidth}" style="--slider-pct:${sliderPercent(draft.highlighterWidth, 2, 100)}%" aria-label="${tr('Highlighter width slider', 'نوار ضخامت هایلایتر')}">
          </div>
        </div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Opacity', 'شفافیت')}</span>
            <div class="gn-size-header-controls">
              <div class="size-pills-group">
                ${[0.25, 0.45, 0.7]
                  .map(
                    (op) => `
                      <button type="button" class="size-pill ${Math.abs((draft.highlighterOpacity ?? 0.45) - op) < 0.05 ? 'active' : ''}" data-m-hl-opacity="${op}">${Math.round(op * 100)}%</button>
                    `
                  )
                  .join('')}
              </div>
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input" data-m-hl-opacity-input min="10" max="90" step="5" value="${opPct}" aria-label="${tr('Highlighter opacity', 'شفافیت هایلایتر')}">
                <span class="gn-unit">%</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap gn-slider-notched">
            <input type="range" class="gn-range-slider" data-m-hl-opacity-slider min="10" max="90" step="5" value="${opPct}" style="--slider-pct:${sliderPercent(opPct, 10, 90)}%" aria-label="${tr('Highlighter opacity slider', 'نوار شفافیت هایلایتر')}">
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Tint Color', 'رنگ هایلایتر')}</span>
            <input type="text" class="hex-type-input" data-m-hl-hex value="${safeColor}" spellcheck="false" maxlength="7" aria-label="${tr('Highlighter color hex', 'کد رنگ هایلایتر')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${renderSwatches(HL_COLORS, draft.highlighterColor, 'data-m-hl-color', ' opacity:0.9;')}
            <div class="color-picker-wrapper" title="${tr('Custom highlighter color', 'رنگ دلخواه هایلایتر')}">
              <input type="color" class="color-picker-input" data-m-hl-picker value="${safeColor}">
            </div>
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Cursor & Settings', 'نشانگر و تنظیمات')}</span>
          <div class="gn-tile-grid cols-4" style="margin-bottom:8px;">
            ${([
              { id: 'rectangle', icon: 'cursorRect', label: tr('Rect', 'مستطیل') },
              { id: 'chisel', icon: 'cursorChisel', label: tr('Chisel', 'تخت') },
              { id: 'circle', icon: 'cursorCircle', label: tr('Circle', 'دایره') },
              { id: 'crosshair', icon: 'cursorCrosshair', label: tr('Cross', 'به‌علاوه') },
            ] as const)
              .map(
                (c) => `
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn ${(draft.highlighterCursor || 'rectangle') === c.id ? 'active' : ''}" data-m-hl-cursor="${c.id}">
                    <span class="gn-tile-icon">${getIconSvg(c.icon, 17)}</span>
                    <span class="gn-tile-label">${c.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
          ${pressureRow()}
              <button type="button" class="gn-setting-row" data-m-hl-straight aria-pressed="${!!draft.highlighterStraightLine}">
            <span class="gn-setting-label">
              ${getIconSvg('lineStraight', 16)}
              <span>${tr('Draw Straight Line', 'رسم خط مستقیم خودکار')}</span>
            </span>
            <span class="gn-switch ${draft.highlighterStraightLine ? 'is-on' : ''}">
              <span class="gn-switch-thumb"></span>
            </span>
          </button>
        </div>
      `;
    }

    if (tool === 'eraser') {
      return `
        <div class="gn-preview-stage">
          <svg class="gn-preview-svg" viewBox="0 0 260 66" fill="none" aria-hidden="true">
            <path d="M 34 44 C 92 70, 168 16, 226 36" stroke="currentColor" stroke-opacity="0.25" stroke-width="4" stroke-dasharray="5 5" stroke-linecap="round"/>
            <circle class="gn-eraser-preview-circle" cx="130" cy="34" r="${Math.min(26, Math.max(5, draft.eraserWidth * 0.42))}"
                    fill="var(--danger-subtle)" stroke="var(--danger)" stroke-width="1.75"/>
          </svg>
        </div>

        <div class="gn-section">
          <div class="gn-tile-grid cols-3">
            ${([
              { id: 'stroke', icon: 'eraserStroke', label: tr('Stroke', 'خط کامل') },
              { id: 'object', icon: 'eraserObject', label: tr('Object', 'شیء') },
              { id: 'pixel', icon: 'eraserPixel', label: tr('Pixel', 'نقطه‌ای') },
            ] as const)
              .map(
                (m) => `
                  <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.eraserMode === m.id ? 'active' : ''}" data-m-eraser-mode="${m.id}">
                    <span class="gn-tile-icon">${getIconSvg(m.icon, 22)}</span>
                    <span class="gn-tile-label">${m.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Eraser Size', 'اندازه پاک‌کن')}</span>
            <div class="gn-size-header-controls">
              <div class="size-pills-group gn-dots-strip">
                ${[
                  { w: 10, r: 5 },
                  { w: 24, r: 8.5 },
                  { w: 48, r: 12.5 },
                ]
                  .map(
                    (it) => `
                      <button type="button" class="size-pill gn-dot-btn ${draft.eraserWidth === it.w ? 'active' : ''}" data-m-eraser-width="${it.w}" title="${it.w}px">
                        <span class="size-dot" style="width:${it.r}px; height:${it.r}px;"></span>
                      </button>
                    `
                  )
                  .join('')}
              </div>
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input" data-m-eraser-width-input min="4" max="120" step="1" value="${draft.eraserWidth}" aria-label="${tr('Eraser width', 'اندازه پاک‌کن')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-eraser-width-slider min="4" max="120" step="1" value="${draft.eraserWidth}" style="--slider-pct:${sliderPercent(draft.eraserWidth, 4, 120)}%" aria-label="${tr('Eraser width slider', 'نوار اندازه پاک‌کن')}">
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Cursor', 'شکل نشانگر')}</span>
          <div class="gn-tile-grid cols-4">
            ${([
              { id: 'circle', icon: 'cursorCircle', label: tr('Circle', 'دایره') },
              { id: 'dot', icon: 'cursorDot', label: tr('Dot', 'نقطه') },
              { id: 'crosshair', icon: 'cursorCrosshair', label: tr('Cross', 'به‌علاوه') },
              { id: 'eraser', icon: 'eraser', label: tr('Icon', 'آیکون') },
            ] as const)
              .map(
                (c) => `
                  <button type="button" class="gn-icon-tile is-compact mode-toggle-btn ${(draft.eraserCursor || 'circle') === c.id ? 'active' : ''}" data-m-eraser-cursor="${c.id}">
                    <span class="gn-tile-icon">${getIconSvg(c.icon, 17)}</span>
                    <span class="gn-tile-label">${c.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>
      `;
    }

    if (
      tool === 'rectangle' ||
      tool === 'ellipse' ||
      tool === 'line' ||
      tool === 'arrow' ||
      tool === 'polygon'
    ) {
      const strokeWidths = [1, 2, 4, 8];
      const hasClosedArea = tool === 'rectangle' || tool === 'ellipse' || tool === 'polygon';
      const hasCorners = tool === 'rectangle' || tool === 'polygon';
      const isSegment = SEGMENT_TOOLS.includes(tool);
      const cornerRad = Math.max(0, Math.round(draft.shapeCornerRadius ?? 0));
      const fillOpPct = Math.round((draft.shapeFillOpacity ?? 1) * 100);
      const snapOn = draft.snapAngle15?.[tool] === true;
      const connectOn = draft.connectLines?.[tool] === true;

      return `
        <div class="gn-preview-stage" data-m-shape-stage>
          ${renderShapePreviewSvg(draft, tool)}
        </div>

        ${tool === 'rectangle' ? `
          <div class="gn-section">
            <div class="gn-tile-grid cols-2">
              <button type="button" class="gn-icon-tile mode-toggle-btn ${!draft.rectangleSquareMode ? 'active' : ''}" data-m-rect-mode="rectangle" aria-pressed="${!draft.rectangleSquareMode}">
                <span class="gn-tile-icon">${getIconSvg('rectFree', 20)}</span>
                <span class="gn-tile-label">${tr('Rectangle', 'مستطیل')}</span>
              </button>
              <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.rectangleSquareMode ? 'active' : ''}" data-m-rect-mode="square" aria-pressed="${Boolean(draft.rectangleSquareMode)}">
                <span class="gn-tile-icon">${getIconSvg('rectSquare', 20)}</span>
                <span class="gn-tile-label">${tr('Square', 'مربع')}</span>
              </button>
            </div>
          </div>
          <div class="gn-divider"></div>
        ` : ''}

        ${tool === 'ellipse' ? `
          <div class="gn-section">
            <div class="gn-tile-grid cols-2">
              <button type="button" class="gn-icon-tile mode-toggle-btn ${!draft.ellipseCircleMode ? 'active' : ''}" data-m-ellipse-mode="ellipse" aria-pressed="${!draft.ellipseCircleMode}">
                <span class="gn-tile-icon">${getIconSvg('ellipseOval', 20)}</span>
                <span class="gn-tile-label">${tr('Ellipse', 'بیضی')}</span>
              </button>
              <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.ellipseCircleMode ? 'active' : ''}" data-m-ellipse-mode="circle" aria-pressed="${Boolean(draft.ellipseCircleMode)}">
                <span class="gn-tile-icon">${getIconSvg('ellipseCircle', 20)}</span>
                <span class="gn-tile-label">${tr('Circle', 'دایره')}</span>
              </button>
            </div>
          </div>
          <div class="gn-divider"></div>
        ` : ''}

        <div class="gn-section">
          <div class="gn-tile-grid cols-3">
            ${([
              { id: 'solid', icon: 'styleSolid', label: tr('Solid', 'ممتد') },
              { id: 'dashed', icon: 'styleDashed', label: tr('Dashed', 'خط‌چین') },
              { id: 'dotted', icon: 'styleDotted', label: tr('Dotted', 'نقطه‌چین') },
            ] as const)
              .map(
                (st) => `
                  <button type="button" class="gn-icon-tile mode-toggle-btn ${draft.shapeStyle === st.id ? 'active' : ''}" data-m-shape-style="${st.id}">
                    <span class="gn-tile-icon">${getIconSvg(st.icon, 20)}</span>
                    <span class="gn-tile-label">${st.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Stroke Width', 'ضخامت خط')}</span>
            <div class="gn-size-header-controls">
              <div class="size-pills-group gn-dots-strip">
                ${strokeWidths
                  .map(
                    (w) => `
                      <button type="button" class="size-pill gn-dot-btn ${draft.shapeWidth === w ? 'active' : ''}" data-m-shape-width="${w}" title="${w}px">
                        <span class="size-dot" style="width:${Math.min(13, Math.max(3.5, w * 1.35))}px; height:${Math.min(13, Math.max(3.5, w * 1.35))}px;"></span>
                      </button>
                    `
                  )
                  .join('')}
              </div>
              <div class="gn-num-badge">
                <input type="number" class="size-readout size-type-input" data-m-shape-width-input min="0.5" max="40" step="0.5" value="${draft.shapeWidth}" aria-label="${tr('Shape stroke width', 'ضخامت خط شکل')}">
                <span class="gn-unit">px</span>
              </div>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-shape-width-slider min="0.5" max="40" step="0.5" value="${draft.shapeWidth}" style="--slider-pct:${sliderPercent(draft.shapeWidth, 0.5, 40)}%" aria-label="${tr('Shape stroke width slider', 'نوار ضخامت خط شکل')}">
          </div>
        </div>

        ${
          hasCorners
            ? `
              <div class="gn-divider"></div>
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Corner Radius', 'گردی گوشه‌ها')}</span>
                  <div class="gn-num-badge">
                    <input type="number" class="size-readout size-type-input" data-m-corner-input min="0" max="48" step="1" value="${cornerRad}" aria-label="${tr('Shape corner radius', 'گردی گوشه شکل')}">
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" class="gn-range-slider" data-m-corner-slider min="0" max="48" step="1" value="${cornerRad}" style="--slider-pct:${sliderPercent(cornerRad, 0, 48)}%" aria-label="${tr('Shape corner radius slider', 'نوار گردی گوشه شکل')}">
                </div>
              </div>
            `
            : ''
        }

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Stroke Color', 'رنگ خط دور')}</span>
            <input type="text" class="hex-type-input" data-m-shape-stroke-hex value="${draft.shapeColor}" spellcheck="false" maxlength="7" aria-label="${tr('Shape stroke color hex', 'کد رنگ خط شکل')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${renderSwatches(SHAPE_COLORS, draft.shapeColor, 'data-m-shape-color')}
            <div class="color-picker-wrapper" title="${tr('Custom stroke color', 'رنگ دلخواه خط دور')}">
              <input type="color" class="color-picker-input" data-m-shape-color-picker value="${parseHexColor(draft.shapeColor) || '#ef4444'}">
            </div>
          </div>
        </div>

        ${
          hasClosedArea
            ? `
              <div class="gn-divider"></div>
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Fill Color', 'رنگ داخل شکل')}</span>
                  <input type="text" class="hex-type-input" data-m-shape-fill-hex value="${draft.shapeFillColor === 'transparent' ? '' : draft.shapeFillColor}" spellcheck="false" maxlength="7" placeholder="${tr('None', 'بی‌رنگ')}" aria-label="${tr('Shape fill color hex', 'کد رنگ داخل شکل')}">
                </div>
                <div class="color-swatches-group gn-swatch-grid">
                  <button type="button" class="color-swatch gn-nofill-swatch ${draft.shapeFillColor === 'transparent' ? 'active' : ''}" data-m-shape-fill="transparent" title="${tr('No Fill (Transparent)', 'بدون رنگ داخلی')}">
                    ${getIconSvg('noFill', 14)}
                  </button>
                  ${renderSwatches(SHAPE_COLORS, draft.shapeFillColor, 'data-m-shape-fill')}
                  <div class="color-picker-wrapper" title="${tr('Custom Fill Color', 'رنگ دلخواه داخل شکل')}">
                    <input type="color" class="color-picker-input" data-m-shape-fill-picker value="${draft.shapeFillColor === 'transparent' ? '#ffffff' : parseHexColor(draft.shapeFillColor) || '#ffffff'}">
                  </div>
                </div>
                <div class="gn-section-header gn-fill-opacity-header">
                  <span class="gn-section-label">${tr('Fill Opacity', 'شفافیت داخل شکل')}</span>
                  <div class="gn-num-badge">
                    <input type="number" class="size-readout size-type-input" data-m-fill-op-input min="0" max="100" step="1" value="${fillOpPct}" aria-label="${tr('Fill opacity', 'شفافیت داخل شکل')}">
                    <span class="gn-unit">%</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input type="range" class="gn-range-slider" data-m-fill-op-slider min="0" max="100" step="1" value="${fillOpPct}" style="--slider-pct:${sliderPercent(fillOpPct, 0, 100)}%" aria-label="${tr('Fill opacity slider', 'نوار شفافیت داخل شکل')}">
                </div>
              </div>
            `
            : ''
        }

        ${
          hasClosedArea || isSegment
            ? `
              <div class="gn-divider"></div>
              <div class="gn-section gn-settings-list">
                <span class="gn-section-label" style="margin-bottom:4px; display:block;">${tr('Settings', 'تنظیمات')}</span>
                ${
                  hasClosedArea
                    ? `
                      <button type="button" class="gn-setting-row" data-m-shape-highlight aria-pressed="${Boolean(draft.shapeHighlightMode)}"
                              title="${tr('Hide shape border and render interior fill like a translucent highlighter', 'حذف حاشیه شکل و هایلایت شفاف داخل آن')}">
                        <span class="gn-setting-label">
                          ${getIconSvg('highlighter', 15)}
                          <span>${tr('Highlight Mode', 'حالت هایلایتر')}</span>
                        </span>
                        <span class="gn-switch ${draft.shapeHighlightMode ? 'is-on' : ''}">
                          <span class="gn-switch-thumb"></span>
                        </span>
                      </button>
                    `
                    : ''
                }
                ${
                  isSegment
                    ? `
                      <button type="button" class="gn-setting-row" data-m-shape-opt="snapAngle15" aria-pressed="${snapOn}">
                        <span class="gn-setting-label">
                          ${getIconSvg('snapAngle', 15)}
                          <span>${tr('Snap to 15° Angles', 'قفل زاویه روی ۱۵ درجه')}</span>
                        </span>
                        <span class="gn-switch ${snapOn ? 'is-on' : ''}">
                          <span class="gn-switch-thumb"></span>
                        </span>
                      </button>
                      <button type="button" class="gn-setting-row" data-m-shape-opt="connectLines" aria-pressed="${connectOn}">
                        <span class="gn-setting-label">
                          ${getIconSvg('connectNodes', 15)}
                          <span>${tr('Connect Endpoints', 'اتصال خودکار سرِ خطوط')}</span>
                        </span>
                        <span class="gn-switch ${connectOn ? 'is-on' : ''}">
                          <span class="gn-switch-thumb"></span>
                        </span>
                      </button>
                    `
                    : ''
                }
              </div>
            `
            : ''
        }
      `;
    }

    if (tool === 'text') {
      const textSizes = [12, 16, 20, 24, 32, 48];
      const activeFam = resolveAnnotationFontFamily(draft.fontFamily);
      return `
        <div class="gn-preview-stage gn-text-preview-stage">
          <span class="gn-text-preview-sample"
                style="color:${draft.textColor}; font-family:${resolveAnnotationFontCss(draft.fontFamily)}; font-size:${Math.min(34, Math.max(12, draft.fontSize))}px;">
            Aa متن نمونه
          </span>
        </div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Font', 'فونت متن')}</span>
          </div>
          <div class="gn-tile-grid cols-2">
            ${APP_FONT_OPTIONS.map((opt) => {
              const isActive = activeFam.toLowerCase() === opt.id.toLowerCase();
              return `
                <button type="button" class="gn-icon-tile is-compact mode-toggle-btn ${isActive ? 'active' : ''}" data-m-font-fam="${opt.id}">
                  <span class="gn-font-glyph" style="font-family:${opt.cssFamily};">${opt.glyph}</span>
                  <span class="gn-tile-label">${tr(opt.labelEn, opt.labelFa)}</span>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
            <div class="gn-num-badge">
              <input type="number" class="size-readout size-type-input" data-m-font-size-input min="6" max="144" step="1" value="${draft.fontSize}" aria-label="${tr('Font size', 'اندازه فونت')}">
              <span class="gn-unit">px</span>
            </div>
          </div>
          <div class="gn-preset-grid cols-6">
            ${textSizes
              .map(
                (sz) => `
                  <button type="button" class="size-pill ${draft.fontSize === sz ? 'active' : ''}" data-m-font-size="${sz}">${sz}</button>
                `
              )
              .join('')}
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-font-size-slider min="6" max="144" step="1" value="${draft.fontSize}" style="--slider-pct:${sliderPercent(draft.fontSize, 6, 144)}%" aria-label="${tr('Font size slider', 'نوار اندازه فونت')}">
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Text Color', 'رنگ متن')}</span>
            <input type="text" class="hex-type-input" data-m-text-hex value="${draft.textColor}" spellcheck="false" maxlength="7" aria-label="${tr('Text color hex', 'کد رنگ متن')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${renderSwatches(TEXT_COLORS, draft.textColor, 'data-m-text-color')}
            <div class="color-picker-wrapper" title="${tr('Custom text color', 'انتخاب رنگ دلخواه متن')}">
              <input type="color" class="color-picker-input" data-m-text-picker value="${parseHexColor(draft.textColor) || '#111827'}">
            </div>
          </div>
        </div>
      `;
    }

    if (tool === 'sticky-note') {
      const noteCol = draft.noteColor || '#ebd09e';
      const inkCol = draft.noteTextColor || '#3b2f1e';
      const noteFs = draft.noteFontSize || 24;
      const activeFam = resolveAnnotationFontFamily(draft.fontFamily);
      return `
        <div class="gn-preview-stage" style="height:76px; padding:6px;">
          <div class="gn-note-preview-card"
               style="width:168px; height:60px; border-radius:8px; background:${noteCol}; border:1.5px solid rgba(59,47,30,0.22); padding:6px 10px; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 3px 10px rgba(0,0,0,0.16);">
            <span class="gn-note-preview-text"
                  style="color:${inkCol}; font-family:${resolveAnnotationFontCss(draft.fontFamily)}; font-size:${Math.min(18, Math.max(11, Math.round(noteFs * 0.65)))}px; font-weight:500; line-height:1.2; overflow:hidden; white-space:nowrap; text-overflow:ellipsis;">${tr('Sample note…', 'نمونه یادداشت…')}</span>
          </div>
        </div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Note Paper Color', 'رنگ کاغذ یادداشت')}</span>
            <input type="text" class="hex-type-input" data-m-note-hex value="${noteCol}" spellcheck="false" maxlength="7" aria-label="${tr('Note paper color hex', 'کد رنگ کاغذ')}">
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${renderSwatches(NOTE_PAPER_COLORS, noteCol, 'data-m-note-color')}
            <div class="color-picker-wrapper" title="${tr('Custom note paper color', 'رنگ دلخواه کاغذ یادداشت')}">
              <input type="color" class="color-picker-input" data-m-note-picker value="${parseHexColor(noteCol) || '#ebd09e'}">
            </div>
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Text & Ink Color', 'رنگ متن و دست‌خط')}</span>
            <div class="color-picker-wrapper" style="width:22px; height:22px;" title="${tr('Custom text & ink color', 'رنگ دلخواه متن و دست‌خط')}">
              <input type="color" class="color-picker-input" data-m-note-ink-picker value="${parseHexColor(inkCol) || '#3b2f1e'}">
            </div>
          </div>
          <div class="color-swatches-group gn-swatch-grid">
            ${NOTE_INK_COLORS.map(
              (c) => `
                <button type="button" class="color-swatch ${inkCol.toLowerCase() === c ? 'active' : ''}" style="background-color:${c};" data-m-note-ink="${c}" title="${c}"></button>
              `
            ).join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Note Font', 'فونت یادداشت')}</span>
          </div>
          <div class="gn-tile-grid cols-2">
            ${APP_FONT_OPTIONS.map((opt) => {
              const isActive = activeFam.toLowerCase() === opt.id.toLowerCase();
              return `
                <button type="button" class="gn-icon-tile is-compact mode-toggle-btn ${isActive ? 'active' : ''}" data-m-font-fam="${opt.id}">
                  <span class="gn-font-glyph" style="font-family:${opt.cssFamily};">${opt.glyph}</span>
                  <span class="gn-tile-label">${tr(opt.labelEn, opt.labelFa)}</span>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
            <div class="gn-num-badge">
              <input type="number" class="size-readout size-type-input" data-m-note-fs-input min="10" max="72" step="1" value="${noteFs}" aria-label="${tr('Note font size', 'اندازه فونت یادداشت')}">
              <span class="gn-unit">px</span>
            </div>
          </div>
          <div class="gn-slider-wrap">
            <input type="range" class="gn-range-slider" data-m-note-fs-slider min="10" max="72" step="1" value="${noteFs}" style="--slider-pct:${sliderPercent(noteFs, 10, 72)}%" aria-label="${tr('Note font size slider', 'نوار اندازه فونت یادداشت')}">
          </div>
        </div>
      `;
    }

    if (tool === 'stamp') {
      const preset = draft.stampPreset || 'APPROVED';
      return `
        <div class="gn-preview-stage">
          <span class="gn-stamp-preview-badge" data-stamp-preview="${preset}">${preset.replace('_', ' ')}</span>
        </div>
        <div class="gn-section">
          <div class="gn-tile-grid cols-2">
            ${STAMP_PRESETS.map(
              (st) => `
                <button type="button" class="gn-stamp-tile mode-toggle-btn ${preset === st ? 'active' : ''}" data-m-stamp="${st}" data-stamp-variant="${st}">
                  ${st.replace('_', ' ')}
                </button>
              `
            ).join('')}
          </div>
        </div>
      `;
    }

    if (tool === 'measure-distance') {
      const curMode = draft.measureMode || 'measure-distance';
      const scaleVal = Number((draft.measureScale ?? 1).toFixed(4));
      return `
        <div class="gn-preview-stage" style="height:58px;" data-m-measure-stage>
          ${renderMeasurePreviewSvg(curMode, draft.measureUnit, draft.measureScale)}
        </div>

        <div class="gn-section">
          <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Measurement Mode', 'حالت اندازه‌گیری')}</span>
          <div class="gn-tile-grid cols-3">
            ${([
              { id: 'measure-distance', icon: 'measureDistance', label: tr('Distance', 'فاصله') },
              { id: 'measure-area', icon: 'measureArea', label: tr('Area', 'مساحت') },
              { id: 'measure-angle', icon: 'measureAngle', label: tr('Angle', 'زاویه') },
            ] as const)
              .map(
                (m) => `
                  <button type="button" class="gn-icon-tile mode-toggle-btn ${curMode === m.id ? 'active' : ''}" data-m-measure-mode="${m.id}">
                    <span class="gn-tile-icon">${getIconSvg(m.icon, 20)}</span>
                    <span class="gn-tile-label">${m.label}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <span class="gn-section-label" style="margin-bottom:6px; display:block;">${tr('Measurement Unit', 'واحد اندازه‌گیری')}</span>
          <div class="gn-unit-grid">
            ${MEASURE_UNITS.map(
              (u) => `
                <button type="button" class="size-pill ${draft.measureUnit === u ? 'active' : ''}" data-m-measure-unit="${u}">${u}</button>
              `
            ).join('')}
          </div>
        </div>

        <div class="gn-divider"></div>

        <div class="gn-section">
          <div class="gn-section-header">
            <span class="gn-section-label">${tr('Scale Calibration (per pt)', 'مقیاس کالیبراسیون (هر pt)')}</span>
            <div class="gn-num-badge">
              <input type="number" class="size-readout size-type-input" data-m-measure-scale-input min="0.001" max="10000" step="0.05" value="${scaleVal}" aria-label="${tr('Measurement scale factor', 'ضریب مقیاس اندازه‌گیری')}">
              <span class="gn-unit">×</span>
            </div>
          </div>
          <div class="size-pills-group" style="display:flex; gap:6px; margin-top:6px;">
            ${[
              { label: '1:1', val: 0.3528 },
              { label: '1:1 (pt/px)', val: 1 },
              { label: '1:50', val: 17.64 },
              { label: '1:100', val: 35.28 },
            ]
              .map(
                (p) => `
                  <button type="button" class="size-pill ${Math.abs((draft.measureScale ?? 1) - p.val) < 0.01 ? 'active' : ''}" style="flex:1;" data-m-measure-scale="${p.val}">${p.label}</button>
                `
              )
              .join('')}
          </div>
        </div>
      `;
    }

    return '';
  };

  const cleanupAndClose = (wasCancelled: boolean) => {
    window.removeEventListener('keydown', onEsc, true);
    overlay.inert = true;
    overlay.classList.add('is-closing');
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) overlay.remove();
    else window.setTimeout(() => overlay.remove(), 150);
    if (wasCancelled) callbacks.onCancel?.();
  };

  const commitConfirm = () => {
    const settings = extractToolSettingsSnapshot(tool, draft, false);
    const options = extractToolOptionsSnapshot(tool, draft);
    window.removeEventListener('keydown', onEsc, true);
    overlay.remove();
    callbacks.onConfirm({
      label: draftLabel.trim(),
      settings,
      ...(options ? { options } : {}),
    });
  };

  const onEsc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanupAndClose(true);
    }
  };

  const renderModal = (focusName = false) => {
    const scrollEl = overlay.querySelector<HTMLElement>('.gn-config-modal-body');
    const prevScroll = scrollEl?.scrollTop ?? 0;

    overlay.innerHTML = `
      <div class="gn-popover gn-config-modal-card" data-tool-config="${tool}">
        <div class="gn-card-header gn-config-modal-head">
          <span class="gn-config-modal-title-wrap">
            <span class="gn-config-modal-icon">${editorToolIcon(TOOL_ICON_MAP[tool] ?? 'pen', store.appSettings.toolIconStyle, 15)}</span>
            <span class="gn-card-title">${escapeHtml(toolLabel)}</span>
          </span>
          <div class="gn-config-modal-head-right">
            <span class="gn-card-meta" data-m-meta-badge>${escapeHtml(getMetaBadge())}</span>
            <button type="button" class="icon-btn gn-config-close-btn" data-m-close aria-label="${tr('Close', 'بستن')}">
              ${getIconSvg('close', 13)}
            </button>
          </div>
        </div>

        <div class="gn-name-field">
          <label class="gn-name-label" for="gn-custom-tool-name-input">${tr('Tool Name', 'نام ابزار')}</label>
          <input
            type="text"
            id="gn-custom-tool-name-input"
            class="gn-name-input"
            maxlength="40"
            value="${escapeHtml(draftLabel)}"
            placeholder="${escapeHtml(tr(`e.g. Custom ${toolLabel}`, `مثلاً ${toolLabel} دلخواه`))}"
          />
        </div>

        <div class="gn-divider"></div>

        <div class="gn-config-modal-body">
          ${renderToolSpecificBody()}
        </div>

        <div class="gn-config-modal-footer">
          <button type="button" class="sg-secondary-btn" data-m-cancel>${tr('Cancel', 'انصراف')}</button>
          <button type="button" class="sg-primary-btn" id="gn-custom-tool-add-btn">
            ${getIconSvg(confirmButtonIcon, 14)}
            <span>${escapeHtml(confirmButtonLabel)}</span>
          </button>
        </div>
      </div>
    `;

    const nextScrollEl = overlay.querySelector<HTMLElement>('.gn-config-modal-body');
    if (nextScrollEl && prevScroll > 0) nextScrollEl.scrollTop = prevScroll;

    bindModalControls();
    if (tool === 'pen') {
      bindPenModes(overlay, () => draft, patch => {
        Object.assign(draft, patch);
        syncLivePreviewAndMeta();
      });
    } else if (tool === 'highlighter') {
      syncInkPreview(overlay, draft, tool);
    }

    if (focusName) {
      const nameInput = overlay.querySelector<HTMLInputElement>('#gn-custom-tool-name-input');
      nameInput?.focus();
    }
  };

  const syncLivePreviewAndMeta = () => {
    const badge = overlay.querySelector<HTMLElement>('[data-m-meta-badge]');
    if (badge) badge.textContent = getMetaBadge();

    if (tool === 'pen') {
      syncPenModes(overlay, draft);
      const hex = overlay.querySelector<HTMLInputElement>('[data-m-pen-hex]');
      if (hex && document.activeElement !== hex) hex.value = draft.penColor;
      const picker = overlay.querySelector<HTMLInputElement>('[data-m-pen-picker]');
      if (picker && parseHexColor(draft.penColor)) picker.value = parseHexColor(draft.penColor)!;
      const num = overlay.querySelector<HTMLInputElement>('[data-m-pen-width-input]');
      if (num && document.activeElement !== num) num.value = String(draft.penWidth);
      const slider = overlay.querySelector<HTMLInputElement>('[data-m-pen-width-slider]');
      if (slider) {
        slider.value = String(draft.penWidth);
        slider.style.setProperty('--slider-pct', `${sliderPercent(draft.penWidth, 1, 50)}%`);
      }
      overlay.querySelectorAll<HTMLElement>('[data-m-pen-width]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mPenWidth) === draft.penWidth);
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-pen-color]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mPenColor || '').toLowerCase() === draft.penColor.toLowerCase());
      });
    } else if (tool === 'highlighter') {
      syncInkPreview(overlay, draft, 'highlighter');
      const opPct = Math.round((draft.highlighterOpacity ?? 0.45) * 100);
      const wNum = overlay.querySelector<HTMLInputElement>('[data-m-hl-width-input]');
      if (wNum && document.activeElement !== wNum) wNum.value = String(draft.highlighterWidth);
      const wSlider = overlay.querySelector<HTMLInputElement>('[data-m-hl-width-slider]');
      if (wSlider) {
        wSlider.value = String(draft.highlighterWidth);
        wSlider.style.setProperty('--slider-pct', `${sliderPercent(draft.highlighterWidth, 2, 100)}%`);
      }
      const oNum = overlay.querySelector<HTMLInputElement>('[data-m-hl-opacity-input]');
      if (oNum && document.activeElement !== oNum) oNum.value = String(opPct);
      const oSlider = overlay.querySelector<HTMLInputElement>('[data-m-hl-opacity-slider]');
      if (oSlider) {
        oSlider.value = String(opPct);
        oSlider.style.setProperty('--slider-pct', `${sliderPercent(opPct, 10, 90)}%`);
      }
      const hex = overlay.querySelector<HTMLInputElement>('[data-m-hl-hex]');
      if (hex && document.activeElement !== hex) hex.value = draft.highlighterColor;
      const picker = overlay.querySelector<HTMLInputElement>('[data-m-hl-picker]');
      if (picker && parseHexColor(draft.highlighterColor)) picker.value = parseHexColor(draft.highlighterColor)!;
      overlay.querySelectorAll<HTMLElement>('[data-m-hl-width]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mHlWidth) === draft.highlighterWidth);
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-hl-opacity]').forEach((b) => {
        b.classList.toggle('active', Math.abs(Number(b.dataset.mHlOpacity) - (draft.highlighterOpacity ?? 0.45)) < 0.05);
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-hl-color]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mHlColor || '').toLowerCase() === draft.highlighterColor.toLowerCase());
      });
    } else if (tool === 'eraser') {
      const c = overlay.querySelector<SVGCircleElement>('.gn-eraser-preview-circle');
      if (c) c.setAttribute('r', String(Math.min(26, Math.max(5, draft.eraserWidth * 0.42))));
      const wNum = overlay.querySelector<HTMLInputElement>('[data-m-eraser-width-input]');
      if (wNum && document.activeElement !== wNum) wNum.value = String(draft.eraserWidth);
      const wSlider = overlay.querySelector<HTMLInputElement>('[data-m-eraser-width-slider]');
      if (wSlider) {
        wSlider.value = String(draft.eraserWidth);
        wSlider.style.setProperty('--slider-pct', `${sliderPercent(draft.eraserWidth, 4, 120)}%`);
      }
      overlay.querySelectorAll<HTMLElement>('[data-m-eraser-width]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mEraserWidth) === draft.eraserWidth);
      });
    } else if (
      tool === 'rectangle' ||
      tool === 'ellipse' ||
      tool === 'line' ||
      tool === 'arrow' ||
      tool === 'polygon'
    ) {
      const stage = overlay.querySelector<HTMLElement>('[data-m-shape-stage]');
      if (stage) stage.innerHTML = renderShapePreviewSvg(draft, tool);
      const wNum = overlay.querySelector<HTMLInputElement>('[data-m-shape-width-input]');
      if (wNum && document.activeElement !== wNum) wNum.value = String(draft.shapeWidth);
      const wSlider = overlay.querySelector<HTMLInputElement>('[data-m-shape-width-slider]');
      if (wSlider) {
        wSlider.value = String(draft.shapeWidth);
        wSlider.style.setProperty('--slider-pct', `${sliderPercent(draft.shapeWidth, 0.5, 40)}%`);
      }
      const cNum = overlay.querySelector<HTMLInputElement>('[data-m-corner-input]');
      const cornerRad = Math.max(0, Math.round(draft.shapeCornerRadius ?? 0));
      if (cNum && document.activeElement !== cNum) cNum.value = String(cornerRad);
      const cSlider = overlay.querySelector<HTMLInputElement>('[data-m-corner-slider]');
      if (cSlider) {
        cSlider.value = String(cornerRad);
        cSlider.style.setProperty('--slider-pct', `${sliderPercent(cornerRad, 0, 48)}%`);
      }
      const opPct = Math.round((draft.shapeFillOpacity ?? 1) * 100);
      const fNum = overlay.querySelector<HTMLInputElement>('[data-m-fill-op-input]');
      if (fNum && document.activeElement !== fNum) fNum.value = String(opPct);
      const fSlider = overlay.querySelector<HTMLInputElement>('[data-m-fill-op-slider]');
      if (fSlider) {
        fSlider.value = String(opPct);
        fSlider.style.setProperty('--slider-pct', `${sliderPercent(opPct, 0, 100)}%`);
      }
      const sHex = overlay.querySelector<HTMLInputElement>('[data-m-shape-stroke-hex]');
      if (sHex && document.activeElement !== sHex) sHex.value = draft.shapeColor;
      const sPicker = overlay.querySelector<HTMLInputElement>('[data-m-shape-color-picker]');
      if (sPicker && parseHexColor(draft.shapeColor)) sPicker.value = parseHexColor(draft.shapeColor)!;
      const fHex = overlay.querySelector<HTMLInputElement>('[data-m-shape-fill-hex]');
      if (fHex && document.activeElement !== fHex) {
        fHex.value = draft.shapeFillColor === 'transparent' ? '' : draft.shapeFillColor;
      }
      overlay.querySelectorAll<HTMLElement>('[data-m-shape-width]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mShapeWidth) === draft.shapeWidth);
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-shape-color]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mShapeColor || '').toLowerCase() === draft.shapeColor.toLowerCase());
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-shape-fill]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mShapeFill || '').toLowerCase() === draft.shapeFillColor.toLowerCase());
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-rect-mode]').forEach((b) => {
        const active = b.dataset.mRectMode === (draft.rectangleSquareMode ? 'square' : 'rectangle');
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-ellipse-mode]').forEach((b) => {
        const active = b.dataset.mEllipseMode === (draft.ellipseCircleMode ? 'circle' : 'ellipse');
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
    } else if (tool === 'text') {
      const sample = overlay.querySelector<HTMLElement>('.gn-text-preview-sample');
      if (sample) {
        sample.style.color = draft.textColor;
        sample.style.fontFamily = resolveAnnotationFontCss(draft.fontFamily);
        sample.style.fontSize = `${Math.min(34, Math.max(12, draft.fontSize))}px`;
      }
      const num = overlay.querySelector<HTMLInputElement>('[data-m-font-size-input]');
      if (num && document.activeElement !== num) num.value = String(draft.fontSize);
      const slider = overlay.querySelector<HTMLInputElement>('[data-m-font-size-slider]');
      if (slider) {
        slider.value = String(draft.fontSize);
        slider.style.setProperty('--slider-pct', `${sliderPercent(draft.fontSize, 6, 144)}%`);
      }
      const hex = overlay.querySelector<HTMLInputElement>('[data-m-text-hex]');
      if (hex && document.activeElement !== hex) hex.value = draft.textColor;
      const picker = overlay.querySelector<HTMLInputElement>('[data-m-text-picker]');
      if (picker && parseHexColor(draft.textColor)) picker.value = parseHexColor(draft.textColor)!;
      overlay.querySelectorAll<HTMLElement>('[data-m-font-size]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.mFontSize) === draft.fontSize);
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-text-color]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mTextColor || '').toLowerCase() === draft.textColor.toLowerCase());
      });
    } else if (tool === 'sticky-note') {
      const noteCol = draft.noteColor || '#ebd09e';
      const inkCol = draft.noteTextColor || '#3b2f1e';
      const noteFs = draft.noteFontSize || 24;
      const card = overlay.querySelector<HTMLElement>('.gn-note-preview-card');
      const txt = overlay.querySelector<HTMLElement>('.gn-note-preview-text');
      if (card) card.style.background = noteCol;
      if (txt) {
        txt.style.color = inkCol;
        txt.style.fontFamily = resolveAnnotationFontCss(draft.fontFamily);
        txt.style.fontSize = `${Math.min(18, Math.max(11, Math.round(noteFs * 0.65)))}px`;
      }
      const hex = overlay.querySelector<HTMLInputElement>('[data-m-note-hex]');
      if (hex && document.activeElement !== hex) hex.value = noteCol;
      const num = overlay.querySelector<HTMLInputElement>('[data-m-note-fs-input]');
      if (num && document.activeElement !== num) num.value = String(noteFs);
      const slider = overlay.querySelector<HTMLInputElement>('[data-m-note-fs-slider]');
      if (slider) {
        slider.value = String(noteFs);
        slider.style.setProperty('--slider-pct', `${sliderPercent(noteFs, 10, 72)}%`);
      }
      overlay.querySelectorAll<HTMLElement>('[data-m-note-color]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mNoteColor || '').toLowerCase() === noteCol.toLowerCase());
      });
      overlay.querySelectorAll<HTMLElement>('[data-m-note-ink]').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mNoteInk || '').toLowerCase() === inkCol.toLowerCase());
      });
    } else if (tool === 'measure-distance') {
      const stage = overlay.querySelector<HTMLElement>('[data-m-measure-stage]');
      if (stage) {
        stage.innerHTML = renderMeasurePreviewSvg(
          draft.measureMode || 'measure-distance',
          draft.measureUnit,
          draft.measureScale
        );
      }
      const scInput = overlay.querySelector<HTMLInputElement>('[data-m-measure-scale-input]');
      if (scInput && document.activeElement !== scInput) {
        scInput.value = String(Number((draft.measureScale ?? 1).toFixed(4)));
      }
    }
  };

  const bindModalControls = () => {
    overlay.querySelector('[data-m-close]')?.addEventListener('click', () => cleanupAndClose(true));
    overlay.querySelector('[data-m-cancel]')?.addEventListener('click', () => cleanupAndClose(true));
    overlay.querySelector('#gn-custom-tool-add-btn')?.addEventListener('click', () => commitConfirm());

    const nameInput = overlay.querySelector<HTMLInputElement>('#gn-custom-tool-name-input');
    nameInput?.addEventListener('input', () => {
      draftLabel = nameInput.value;
    });
    nameInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitConfirm();
      }
    });

    // Pen controls
    overlay.querySelectorAll<HTMLElement>('[data-m-drawing-cursor]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cur = btn.dataset.mDrawingCursor as ToolSettings['drawingCursor'];
        if (!cur) return;
        draft.drawingCursor = cur;
        overlay.querySelectorAll<HTMLElement>('[data-m-drawing-cursor]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-pen-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.penWidth = Number(btn.dataset.mPenWidth) || 3;
        syncLivePreviewAndMeta();
      });
    });
    const penWidthInput = overlay.querySelector<HTMLInputElement>('[data-m-pen-width-input]');
    penWidthInput?.addEventListener('input', () => {
      const v = parseInt(penWidthInput.value, 10);
      if (Number.isFinite(v)) {
        draft.penWidth = Math.max(1, Math.min(50, v));
        syncLivePreviewAndMeta();
      }
    });
    const penWidthSlider = overlay.querySelector<HTMLInputElement>('[data-m-pen-width-slider]');
    penWidthSlider?.addEventListener('input', () => {
      draft.penWidth = Math.max(1, Math.min(50, parseInt(penWidthSlider.value, 10) || 3));
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-pen-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mPenColor) {
          draft.penColor = btn.dataset.mPenColor;
          syncLivePreviewAndMeta();
        }
      });
    });
    const penPicker = overlay.querySelector<HTMLInputElement>('[data-m-pen-picker]');
    penPicker?.addEventListener('input', () => {
      draft.penColor = penPicker.value;
      syncLivePreviewAndMeta();
    });
    const penHex = overlay.querySelector<HTMLInputElement>('[data-m-pen-hex]');
    penHex?.addEventListener('change', () => {
      const parsed = parseHexColor(penHex.value);
      if (parsed) draft.penColor = parsed;
      syncLivePreviewAndMeta();
    });

    overlay.querySelector('[data-hl-pressure]')?.addEventListener('click', () => {
      draft.highlighterPressureEnabled = draft.highlighterPressureEnabled === false;
      syncLivePreviewAndMeta();
    });
    // Highlighter controls
    overlay.querySelectorAll<HTMLElement>('[data-m-hl-tip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tip = btn.dataset.mHlTip;
        draft.highlighterTipShape = tip === 'chisel' || tip === 'rectangle' ? tip : 'round';
        overlay.querySelectorAll<HTMLElement>('[data-m-hl-tip]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-hl-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.highlighterWidth = Number(btn.dataset.mHlWidth) || 20;
        syncLivePreviewAndMeta();
      });
    });
    const hlWInput = overlay.querySelector<HTMLInputElement>('[data-m-hl-width-input]');
    hlWInput?.addEventListener('input', () => {
      const v = parseInt(hlWInput.value, 10);
      if (Number.isFinite(v)) {
        draft.highlighterWidth = Math.max(2, Math.min(100, v));
        syncLivePreviewAndMeta();
      }
    });
    const hlWSlider = overlay.querySelector<HTMLInputElement>('[data-m-hl-width-slider]');
    hlWSlider?.addEventListener('input', () => {
      draft.highlighterWidth = Math.max(2, Math.min(100, parseInt(hlWSlider.value, 10) || 20));
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-hl-opacity]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.highlighterOpacity = Number(btn.dataset.mHlOpacity) || 0.45;
        syncLivePreviewAndMeta();
      });
    });
    const hlOpInput = overlay.querySelector<HTMLInputElement>('[data-m-hl-opacity-input]');
    hlOpInput?.addEventListener('input', () => {
      const v = parseInt(hlOpInput.value, 10);
      if (Number.isFinite(v)) {
        draft.highlighterOpacity = Math.max(10, Math.min(90, v)) / 100;
        syncLivePreviewAndMeta();
      }
    });
    const hlOpSlider = overlay.querySelector<HTMLInputElement>('[data-m-hl-opacity-slider]');
    hlOpSlider?.addEventListener('input', () => {
      draft.highlighterOpacity = Math.max(10, Math.min(90, parseInt(hlOpSlider.value, 10) || 45)) / 100;
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-hl-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mHlColor) {
          draft.highlighterColor = btn.dataset.mHlColor;
          syncLivePreviewAndMeta();
        }
      });
    });
    const hlPicker = overlay.querySelector<HTMLInputElement>('[data-m-hl-picker]');
    hlPicker?.addEventListener('input', () => {
      draft.highlighterColor = hlPicker.value;
      syncLivePreviewAndMeta();
    });
    const hlHex = overlay.querySelector<HTMLInputElement>('[data-m-hl-hex]');
    hlHex?.addEventListener('change', () => {
      const parsed = parseHexColor(hlHex.value);
      if (parsed) draft.highlighterColor = parsed;
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-hl-cursor]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cur = btn.dataset.mHlCursor as ToolSettings['highlighterCursor'];
        if (!cur) return;
        draft.highlighterCursor = cur;
        overlay.querySelectorAll<HTMLElement>('[data-m-hl-cursor]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });
    overlay.querySelector<HTMLElement>('[data-m-hl-straight]')?.addEventListener('click', (e) => {
      draft.highlighterStraightLine = !draft.highlighterStraightLine;
      const row = e.currentTarget as HTMLElement;
      row.setAttribute('aria-pressed', String(!!draft.highlighterStraightLine));
      row.querySelector('.gn-switch')?.classList.toggle('is-on', !!draft.highlighterStraightLine);
    });

    // Eraser controls
    overlay.querySelectorAll<HTMLElement>('[data-m-eraser-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mEraserMode as EraserMode;
        if (!mode) return;
        draft.eraserMode = mode;
        overlay.querySelectorAll<HTMLElement>('[data-m-eraser-mode]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-eraser-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.eraserWidth = Number(btn.dataset.mEraserWidth) || 24;
        syncLivePreviewAndMeta();
      });
    });
    const erWInput = overlay.querySelector<HTMLInputElement>('[data-m-eraser-width-input]');
    erWInput?.addEventListener('input', () => {
      const v = parseInt(erWInput.value, 10);
      if (Number.isFinite(v)) {
        draft.eraserWidth = Math.max(4, Math.min(120, v));
        syncLivePreviewAndMeta();
      }
    });
    const erWSlider = overlay.querySelector<HTMLInputElement>('[data-m-eraser-width-slider]');
    erWSlider?.addEventListener('input', () => {
      draft.eraserWidth = Math.max(4, Math.min(120, parseInt(erWSlider.value, 10) || 24));
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-eraser-cursor]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cur = btn.dataset.mEraserCursor as ToolSettings['eraserCursor'];
        if (!cur) return;
        draft.eraserCursor = cur;
        overlay.querySelectorAll<HTMLElement>('[data-m-eraser-cursor]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });

    // Shape controls
    overlay.querySelectorAll<HTMLElement>('[data-m-shape-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = btn.dataset.mShapeStyle as ToolSettings['shapeStyle'];
        if (!st) return;
        draft.shapeStyle = st;
        overlay.querySelectorAll<HTMLElement>('[data-m-shape-style]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-shape-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.shapeWidth = Number(btn.dataset.mShapeWidth) || 2;
        syncLivePreviewAndMeta();
      });
    });
    const shWInput = overlay.querySelector<HTMLInputElement>('[data-m-shape-width-input]');
    shWInput?.addEventListener('input', () => {
      const v = parseFloat(shWInput.value);
      if (Number.isFinite(v)) {
        draft.shapeWidth = Math.max(0.5, Math.min(40, v));
        syncLivePreviewAndMeta();
      }
    });
    const shWSlider = overlay.querySelector<HTMLInputElement>('[data-m-shape-width-slider]');
    shWSlider?.addEventListener('input', () => {
      draft.shapeWidth = Math.max(0.5, Math.min(40, parseFloat(shWSlider.value) || 2));
      syncLivePreviewAndMeta();
    });
    const cInput = overlay.querySelector<HTMLInputElement>('[data-m-corner-input]');
    cInput?.addEventListener('input', () => {
      const v = parseInt(cInput.value, 10);
      if (Number.isFinite(v)) {
        draft.shapeCornerRadius = Math.max(0, Math.min(48, v));
        syncLivePreviewAndMeta();
      }
    });
    const cSlider = overlay.querySelector<HTMLInputElement>('[data-m-corner-slider]');
    cSlider?.addEventListener('input', () => {
      draft.shapeCornerRadius = Math.max(0, Math.min(48, parseInt(cSlider.value, 10) || 0));
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-shape-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mShapeColor) {
          draft.shapeColor = btn.dataset.mShapeColor;
          syncLivePreviewAndMeta();
        }
      });
    });
    const shColPicker = overlay.querySelector<HTMLInputElement>('[data-m-shape-color-picker]');
    shColPicker?.addEventListener('input', () => {
      draft.shapeColor = shColPicker.value;
      syncLivePreviewAndMeta();
    });
    const shStrokeHex = overlay.querySelector<HTMLInputElement>('[data-m-shape-stroke-hex]');
    shStrokeHex?.addEventListener('change', () => {
      const parsed = parseHexColor(shStrokeHex.value);
      if (parsed) draft.shapeColor = parsed;
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-shape-fill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mShapeFill) {
          draft.shapeFillColor = btn.dataset.mShapeFill;
          syncLivePreviewAndMeta();
        }
      });
    });
    const shFillPicker = overlay.querySelector<HTMLInputElement>('[data-m-shape-fill-picker]');
    shFillPicker?.addEventListener('input', () => {
      draft.shapeFillColor = shFillPicker.value;
      syncLivePreviewAndMeta();
    });
    const shFillHex = overlay.querySelector<HTMLInputElement>('[data-m-shape-fill-hex]');
    shFillHex?.addEventListener('change', () => {
      const raw = shFillHex.value.trim();
      if (!raw) {
        draft.shapeFillColor = 'transparent';
      } else {
        const parsed = parseHexColor(raw);
        if (parsed) draft.shapeFillColor = parsed;
      }
      syncLivePreviewAndMeta();
    });
    const fOpInput = overlay.querySelector<HTMLInputElement>('[data-m-fill-op-input]');
    fOpInput?.addEventListener('input', () => {
      const v = parseInt(fOpInput.value, 10);
      if (Number.isFinite(v)) {
        draft.shapeFillOpacity = Math.max(0, Math.min(100, v)) / 100;
        syncLivePreviewAndMeta();
      }
    });
    const fOpSlider = overlay.querySelector<HTMLInputElement>('[data-m-fill-op-slider]');
    fOpSlider?.addEventListener('input', () => {
      draft.shapeFillOpacity = Math.max(0, Math.min(100, parseInt(fOpSlider.value, 10) || 100)) / 100;
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-rect-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.rectangleSquareMode = btn.dataset.mRectMode === 'square';
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-ellipse-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.ellipseCircleMode = btn.dataset.mEllipseMode === 'circle';
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelector<HTMLElement>('[data-m-shape-highlight]')?.addEventListener('click', (e) => {
      const nextOn = !draft.shapeHighlightMode;
      if (nextOn) {
        draft.shapeHighlightMode = true;
        draft.shapeOutline = false;
        if (draft.shapeFillColor === 'transparent') {
          draft.shapeFillColor = draft.shapeColor || '#fef08a';
        }
        const curOp = draft.shapeFillOpacity ?? 1;
        if (curOp >= 0.85 || curOp <= 0.05) {
          draft.shapeFillOpacity = 0.35;
        }
      } else {
        draft.shapeHighlightMode = false;
        draft.shapeOutline = true;
      }
      const row = e.currentTarget as HTMLElement;
      row.setAttribute('aria-pressed', String(nextOn));
      row.querySelector('.gn-switch')?.classList.toggle('is-on', nextOn);
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-shape-opt]').forEach((row) => {
      row.addEventListener('click', () => {
        const key = row.dataset.mShapeOpt as ToolOptionKey;
        if (!key) return;
        const map = { ...(draft[key] || {}) };
        const nextVal = !(map[tool] === true);
        map[tool] = nextVal;
        draft[key] = map;
        row.setAttribute('aria-pressed', String(nextVal));
        row.querySelector('.gn-switch')?.classList.toggle('is-on', nextVal);
      });
    });

    // Text & Note font family
    overlay.querySelectorAll<HTMLElement>('[data-m-font-fam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mFontFam) {
          draft.fontFamily = btn.dataset.mFontFam;
          overlay.querySelectorAll<HTMLElement>('[data-m-font-fam]').forEach((b) => {
            b.classList.toggle('active', b === btn);
          });
          syncLivePreviewAndMeta();
        }
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-font-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        draft.fontSize = Number(btn.dataset.mFontSize) || 16;
        syncLivePreviewAndMeta();
      });
    });
    const fsInput = overlay.querySelector<HTMLInputElement>('[data-m-font-size-input]');
    fsInput?.addEventListener('input', () => {
      const v = parseInt(fsInput.value, 10);
      if (Number.isFinite(v)) {
        draft.fontSize = Math.max(6, Math.min(144, v));
        syncLivePreviewAndMeta();
      }
    });
    const fsSlider = overlay.querySelector<HTMLInputElement>('[data-m-font-size-slider]');
    fsSlider?.addEventListener('input', () => {
      draft.fontSize = Math.max(6, Math.min(144, parseInt(fsSlider.value, 10) || 16));
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-text-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mTextColor) {
          draft.textColor = btn.dataset.mTextColor;
          syncLivePreviewAndMeta();
        }
      });
    });
    const textPicker = overlay.querySelector<HTMLInputElement>('[data-m-text-picker]');
    textPicker?.addEventListener('input', () => {
      draft.textColor = textPicker.value;
      syncLivePreviewAndMeta();
    });
    const textHex = overlay.querySelector<HTMLInputElement>('[data-m-text-hex]');
    textHex?.addEventListener('change', () => {
      const parsed = parseHexColor(textHex.value);
      if (parsed) draft.textColor = parsed;
      syncLivePreviewAndMeta();
    });

    // Sticky note controls
    overlay.querySelectorAll<HTMLElement>('[data-m-note-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mNoteColor) {
          draft.noteColor = btn.dataset.mNoteColor;
          syncLivePreviewAndMeta();
        }
      });
    });
    const notePicker = overlay.querySelector<HTMLInputElement>('[data-m-note-picker]');
    notePicker?.addEventListener('input', () => {
      draft.noteColor = notePicker.value;
      syncLivePreviewAndMeta();
    });
    const noteHex = overlay.querySelector<HTMLInputElement>('[data-m-note-hex]');
    noteHex?.addEventListener('change', () => {
      const parsed = parseHexColor(noteHex.value);
      if (parsed) draft.noteColor = parsed;
      syncLivePreviewAndMeta();
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-note-ink]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mNoteInk) {
          draft.noteTextColor = btn.dataset.mNoteInk;
          syncLivePreviewAndMeta();
        }
      });
    });
    const noteInkPicker = overlay.querySelector<HTMLInputElement>('[data-m-note-ink-picker]');
    noteInkPicker?.addEventListener('input', () => {
      draft.noteTextColor = noteInkPicker.value;
      syncLivePreviewAndMeta();
    });
    const noteFsInput = overlay.querySelector<HTMLInputElement>('[data-m-note-fs-input]');
    noteFsInput?.addEventListener('input', () => {
      const v = parseInt(noteFsInput.value, 10);
      if (Number.isFinite(v)) {
        draft.noteFontSize = Math.max(10, Math.min(72, v));
        syncLivePreviewAndMeta();
      }
    });
    const noteFsSlider = overlay.querySelector<HTMLInputElement>('[data-m-note-fs-slider]');
    noteFsSlider?.addEventListener('input', () => {
      draft.noteFontSize = Math.max(10, Math.min(72, parseInt(noteFsSlider.value, 10) || 24));
      syncLivePreviewAndMeta();
    });

    // Stamp controls
    overlay.querySelectorAll<HTMLElement>('[data-m-stamp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mStamp) {
          draft.stampPreset = btn.dataset.mStamp;
          renderModal(false);
        }
      });
    });

    // Measure controls
    overlay.querySelectorAll<HTMLElement>('[data-m-measure-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mMeasureMode as ToolSettings['measureMode'];
        if (!mode) return;
        draft.measureMode = mode;
        overlay.querySelectorAll<HTMLElement>('[data-m-measure-mode]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-measure-unit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const unit = btn.dataset.mMeasureUnit as ToolSettings['measureUnit'];
        if (!unit) return;
        draft.measureUnit = unit;
        overlay.querySelectorAll<HTMLElement>('[data-m-measure-unit]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        syncLivePreviewAndMeta();
      });
    });
    overlay.querySelectorAll<HTMLElement>('[data-m-measure-scale]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sc = parseFloat(btn.dataset.mMeasureScale || '1');
        if (Number.isFinite(sc) && sc > 0) {
          draft.measureScale = sc;
          overlay.querySelectorAll<HTMLElement>('[data-m-measure-scale]').forEach((b) => {
            b.classList.toggle('active', b === btn);
          });
          syncLivePreviewAndMeta();
        }
      });
    });
    const mScaleInput = overlay.querySelector<HTMLInputElement>('[data-m-measure-scale-input]');
    mScaleInput?.addEventListener('input', () => {
      const sc = parseFloat(mScaleInput.value);
      if (Number.isFinite(sc) && sc > 0) {
        draft.measureScale = Math.max(0.001, Math.min(10000, sc));
        syncLivePreviewAndMeta();
      }
    });
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      cleanupAndClose(true);
    }
  });

  document.body.appendChild(overlay);
  window.addEventListener('keydown', onEsc, true);
  renderModal(true);
}
