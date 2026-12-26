/**
 * Custom Studio Color Picker Popover
 * Replaces browser default `<input type="color">` dialogs with an integrated,
 * responsive 2D saturation/brightness + hue spectrum picker with live preview,
 * hex editing, optional screen eyedropper, and shared palette integration.
 */

import { store } from '../../core/store';
import { tr } from '../i18n';
import { consumeDocumentPageContact } from '../popover-dismiss';

export const COLOR_PICKER_POPOVER_ID = 'veditor-color-picker-popover';

const CURATED_STUDIO_SWATCHES = [
  '#0f172a', '#ef4444', '#f97316', '#facc15',
  '#22c55e', '#0ea5e9', '#3b82f6', '#6366f1',
  '#a855f7', '#ec4899', '#64748b', '#ffffff',
];

export interface CustomColorPickerOptions {
  anchor: HTMLElement;
  initialColor: string;
  title?: string;
  /** When true, onPreview is not emitted while dragging; only onApply fires when confirmed. */
  commitOnly?: boolean;
  onPreview?: (hex: string) => void;
  onApply?: (hex: string) => void;
  onCancel?: (initialHex: string) => void;
}

export function normalizeHexColor(raw: string): string | null {
  let h = String(raw ?? '').trim().toLowerCase();
  if (!h) return null;
  if (h[0] !== '#') h = `#${h}`;
  if (/^#[0-9a-f]{3}$/.test(h)) {
    h = `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  } else if (/^#[0-9a-f]{8}$/.test(h)) {
    h = h.slice(0, 7);
  }
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const norm = normalizeHexColor(hex) || '#000000';
  return {
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16),
  };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const toHex = (v: number) => clampByte(v).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = Math.max(0, Math.min(255, r)) / 255;
  const gn = Math.max(0, Math.min(255, g)) / 255;
  const bn = Math.max(0, Math.min(255, b)) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d > 1e-6) {
    if (max === rn) {
      h = ((gn - bn) / d) % 6;
    } else if (max === gn) {
      h = (bn - rn) / d + 2;
    } else {
      h = (rn - gn) / d + 4;
    }
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max <= 1e-6 ? 0 : d / max;
  return { h, s, v: max };
}

export function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const val = Math.max(0, Math.min(1, v));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;

  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hue < 60) {
    rp = c; gp = x; bp = 0;
  } else if (hue < 120) {
    rp = x; gp = c; bp = 0;
  } else if (hue < 180) {
    rp = 0; gp = c; bp = x;
  } else if (hue < 240) {
    rp = 0; gp = x; bp = c;
  } else if (hue < 300) {
    rp = x; gp = 0; bp = c;
  } else {
    rp = c; gp = 0; bp = x;
  }

  return {
    r: Math.round((rp + m) * 255),
    g: Math.round((gp + m) * 255),
    b: Math.round((bp + m) * 255),
  };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const { r, g, b } = hsvToRgb(h, s, v);
  return rgbToHex(r, g, b);
}

let activePickerCleanup: (() => void) | null = null;
let interceptorInstalled = false;

export function closeCustomColorPicker(): void {
  if (activePickerCleanup) {
    const fn = activePickerCleanup;
    activePickerCleanup = null;
    fn();
  }
}

function positionPopoverNearAnchor(popover: HTMLElement, anchor: HTMLElement): void {
  const margin = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rect = anchor.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const pw = popRect.width || 256;
  const ph = popRect.height || 340;

  let left = rect.left;
  let top = rect.bottom + 8;

  if (left + pw > vw - margin) {
    left = Math.max(margin, vw - pw - margin);
  }
  if (left < margin) {
    left = margin;
  }

  if (top + ph > vh - margin) {
    const aboveTop = rect.top - ph - 8;
    if (aboveTop >= margin) {
      top = aboveTop;
    } else if (rect.right + pw + 10 <= vw - margin) {
      left = rect.right + 10;
      top = Math.max(margin, Math.min(vh - ph - margin, rect.top));
    } else if (rect.left - pw - 10 >= margin) {
      left = rect.left - pw - 10;
      top = Math.max(margin, Math.min(vh - ph - margin, rect.top));
    } else {
      top = Math.max(margin, vh - ph - margin);
    }
  }

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

export function openCustomColorPicker(opts: CustomColorPickerOptions): void {
  if (typeof document === 'undefined') return;
  closeCustomColorPicker();

  const initialHex = normalizeHexColor(opts.initialColor) || '#4f46e5';
  const initRgb = hexToRgb(initialHex);
  const initHsv = rgbToHsv(initRgb.r, initRgb.g, initRgb.b);

  let hue = initHsv.h;
  let sat = initHsv.s;
  let val = initHsv.v;
  let currentHex = initialHex;
  let settled = false;

  const hasEyeDropper = typeof window !== 'undefined' && 'EyeDropper' in window;
  const userPalette = (store.appSettings.customPalette || []).slice(0, 12);

  const popover = document.createElement('div');
  popover.id = COLOR_PICKER_POPOVER_ID;
  popover.className = 'vcp-popover';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-modal', 'false');
  popover.setAttribute('aria-label', opts.title || tr('Custom Color Picker', 'انتخابگر رنگ سفارشی'));

  popover.innerHTML = `
    <div class="vcp-sv-area" data-vcp-sv style="background-color: ${hsvToHex(hue, 1, 1)};">
      <div class="vcp-sv-white"></div>
      <div class="vcp-sv-black"></div>
      <div class="vcp-sv-thumb" data-vcp-sv-thumb></div>
    </div>

    <div class="vcp-hue-row" dir="ltr">
      <div class="vcp-hue-bar" data-vcp-hue>
        <div class="vcp-hue-thumb" data-vcp-hue-thumb></div>
      </div>
    </div>

    <div class="vcp-controls" dir="ltr">
      <button type="button" class="vcp-preview-split" data-vcp-revert title="${tr('Click to restore previous color', 'کلیک برای بازگردانی رنگ قبلی')}">
        <span class="vcp-preview-old" style="background:${initialHex};"></span>
        <span class="vcp-preview-new" data-vcp-preview-new style="background:${currentHex};"></span>
      </button>
      <div class="vcp-hex-wrap">
        <input type="text" class="vcp-hex-input tabular-nums" data-vcp-hex maxlength="9" value="${currentHex.toUpperCase()}" aria-label="${tr('Hex color code', 'کد هگز رنگ')}">
      </div>
      ${hasEyeDropper ? `
        <button type="button" class="vcp-icon-btn" data-vcp-eyedropper title="${tr('Pick color from screen', 'نمونه‌برداری رنگ از صفحه')}" aria-label="${tr('Eyedropper', 'قطره‌چکان')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/></svg>
        </button>
      ` : ''}
      <button type="button" class="vcp-icon-btn" data-vcp-save-swatch title="${tr('Save to My Colors', 'ذخیره در رنگ‌های من')}" aria-label="${tr('Save to My Colors', 'ذخیره در رنگ‌های من')}">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      </button>
    </div>

    <div class="vcp-swatches" dir="ltr">
      ${CURATED_STUDIO_SWATCHES.map(hex => `
        <button type="button" class="vcp-swatch" data-vcp-swatch="${hex}" style="background:${hex};" title="${hex.toUpperCase()}"></button>
      `).join('')}
      ${userPalette.map(hex => `
        <button type="button" class="vcp-swatch is-custom" data-vcp-swatch="${hex}" style="background:${hex};" title="${hex.toUpperCase()}"></button>
      `).join('')}
    </div>

    <div class="vcp-footer">
      <button type="button" class="vcp-btn vcp-btn-ghost" data-vcp-cancel>${tr('Cancel', 'انصراف')}</button>
      <button type="button" class="vcp-btn vcp-btn-primary" data-vcp-apply>${tr('Apply', 'اعمال')}</button>
    </div>
  `;

  document.body.appendChild(popover);
  positionPopoverNearAnchor(popover, opts.anchor);

  const svArea = popover.querySelector<HTMLElement>('[data-vcp-sv]')!;
  const svThumb = popover.querySelector<HTMLElement>('[data-vcp-sv-thumb]')!;
  const hueBar = popover.querySelector<HTMLElement>('[data-vcp-hue]')!;
  const hueThumb = popover.querySelector<HTMLElement>('[data-vcp-hue-thumb]')!;
  const previewNew = popover.querySelector<HTMLElement>('[data-vcp-preview-new]')!;
  const hexInput = popover.querySelector<HTMLInputElement>('[data-vcp-hex]')!;

  const syncVisuals = (emitPreview: boolean) => {
    currentHex = hsvToHex(hue, sat, val);
    svArea.style.backgroundColor = hsvToHex(hue, 1, 1);
    svThumb.style.left = `${(sat * 100).toFixed(2)}%`;
    svThumb.style.top = `${((1 - val) * 100).toFixed(2)}%`;
    hueThumb.style.left = `${((hue / 360) * 100).toFixed(2)}%`;
    previewNew.style.background = currentHex;
    if (document.activeElement !== hexInput) {
      hexInput.value = currentHex.toUpperCase();
    }
    popover.querySelectorAll<HTMLElement>('[data-vcp-swatch]').forEach((sw) => {
      sw.classList.toggle('is-active', (sw.dataset.vcpSwatch || '').toLowerCase() === currentHex.toLowerCase());
    });
    if (emitPreview && !opts.commitOnly) {
      opts.onPreview?.(currentHex);
    }
  };

  syncVisuals(false);

  const setFromHex = (hex: string, emitPreview: boolean) => {
    const norm = normalizeHexColor(hex);
    if (!norm) return;
    const rgb = hexToRgb(norm);
    const nextHsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    if (nextHsv.s > 0.001) {
      hue = nextHsv.h;
    }
    sat = nextHsv.s;
    val = nextHsv.v;
    syncVisuals(emitPreview);
  };

  const cleanup = () => {
    window.removeEventListener('pointerdown', onOutsidePointerDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onViewportChange);
    popover.remove();
  };

  const commitAndClose = () => {
    if (settled) return;
    settled = true;
    if (activePickerCleanup === cleanup) activePickerCleanup = null;
    cleanup();
    opts.onApply?.(currentHex);
  };

  const cancelAndClose = () => {
    if (settled) return;
    settled = true;
    if (activePickerCleanup === cleanup) activePickerCleanup = null;
    cleanup();
    if (!opts.commitOnly && currentHex !== initialHex) {
      opts.onCancel?.(initialHex);
    }
  };

  activePickerCleanup = () => {
    if (!settled) {
      settled = true;
      popover.remove();
      window.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
    }
  };

  const onOutsidePointerDown = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (target && popover.contains(target)) return;
    consumeDocumentPageContact(e);
    if (currentHex !== initialHex || opts.commitOnly === false) {
      commitAndClose();
    } else {
      cancelAndClose();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelAndClose();
    } else if (e.key === 'Enter' && document.activeElement !== hexInput) {
      e.preventDefault();
      e.stopPropagation();
      commitAndClose();
    }
  };

  const onViewportChange = () => {
    if (popover.isConnected && opts.anchor.isConnected) {
      positionPopoverNearAnchor(popover, opts.anchor);
    } else {
      cancelAndClose();
    }
  };

  window.addEventListener('pointerdown', onOutsidePointerDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onViewportChange);

  // Stop pointerdown inside popover from bubbling up to external close listeners
  popover.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
  });

  // 2D SV dragging
  const updateSvFromPointer = (clientX: number, clientY: number) => {
    const rect = svArea.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    sat = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    val = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
    syncVisuals(true);
  };

  svArea.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    svArea.setPointerCapture?.(e.pointerId);
    updateSvFromPointer(e.clientX, e.clientY);
  });
  svArea.addEventListener('pointermove', (e) => {
    if (e.buttons === 0 && !svArea.hasPointerCapture?.(e.pointerId)) return;
    if (e.buttons & 1 || e.pointerType !== 'mouse') {
      updateSvFromPointer(e.clientX, e.clientY);
    }
  });

  // Hue spectrum dragging
  const updateHueFromPointer = (clientX: number) => {
    const rect = hueBar.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    hue = Math.min(359.9, ratio * 360);
    syncVisuals(true);
  };

  hueBar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    hueBar.setPointerCapture?.(e.pointerId);
    updateHueFromPointer(e.clientX);
  });
  hueBar.addEventListener('pointermove', (e) => {
    if (e.buttons === 0 && !hueBar.hasPointerCapture?.(e.pointerId)) return;
    if (e.buttons & 1 || e.pointerType !== 'mouse') {
      updateHueFromPointer(e.clientX);
    }
  });

  // Hex input
  hexInput.addEventListener('input', () => {
    const parsed = normalizeHexColor(hexInput.value);
    if (parsed) {
      setFromHex(parsed, true);
    }
  });
  hexInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      const parsed = normalizeHexColor(hexInput.value);
      if (parsed) setFromHex(parsed, !opts.commitOnly);
      commitAndClose();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelAndClose();
    }
  });

  popover.querySelector('[data-vcp-revert]')?.addEventListener('click', () => {
    setFromHex(initialHex, true);
  });

  popover.querySelectorAll<HTMLElement>('[data-vcp-swatch]').forEach((sw) => {
    sw.addEventListener('click', () => {
      const hex = sw.dataset.vcpSwatch;
      if (hex) {
        setFromHex(hex, true);
      }
    });
    sw.addEventListener('dblclick', () => {
      const hex = sw.dataset.vcpSwatch;
      if (hex) {
        setFromHex(hex, true);
        commitAndClose();
      }
    });
  });

  popover.querySelector('[data-vcp-save-swatch]')?.addEventListener('click', () => {
    const current = store.appSettings.customPalette || [];
    if (!current.some((c) => c.toLowerCase() === currentHex.toLowerCase())) {
      store.updateAppSettings({ customPalette: [...current, currentHex].slice(-24) });
    }
  });

  popover.querySelector('[data-vcp-eyedropper]')?.addEventListener('click', async () => {
    try {
      const EyeDropperCtor = (window as any).EyeDropper;
      if (!EyeDropperCtor) return;
      const eyeDropper = new EyeDropperCtor();
      const res = await eyeDropper.open();
      if (res?.sRGBHex) {
        setFromHex(res.sRGBHex, true);
      }
    } catch {
      // User aborted EyeDropper
    }
  });

  popover.querySelector('[data-vcp-cancel]')?.addEventListener('click', cancelAndClose);
  popover.querySelector('[data-vcp-apply]')?.addEventListener('click', commitAndClose);
}

/**
 * Resolves a live `<input type="color">` (and optional custom anchor element)
 * and synchronizes `input.value`, `input` events, and `change` events seamlessly.
 */
export function openCustomColorPickerForInput(
  input: HTMLInputElement,
  anchorEl?: HTMLElement | null,
  extraOpts?: { commitOnly?: boolean; title?: string }
): void {
  const anchor =
    anchorEl ||
    input.closest<HTMLElement>('.color-picker-wrap, .props-color-bubble-wrap, .sg-custom-swatch, .swatch-label, label') ||
    input;
  const initialColor = normalizeHexColor(input.value) || '#4f46e5';

  const setInputColor = (hex: string, eventType: 'input' | 'change') => {
    const targetInput = input.isConnected
      ? input
      : (input.id ? document.getElementById(input.id) as HTMLInputElement | null : null);
    if (!targetInput) return;
    targetInput.value = hex;
    targetInput.dispatchEvent(new Event(eventType, { bubbles: true }));
  };

  openCustomColorPicker({
    anchor,
    initialColor,
    title: extraOpts?.title || input.getAttribute('aria-label') || input.title || undefined,
    commitOnly: extraOpts?.commitOnly,
    onPreview: (hex) => setInputColor(hex, 'input'),
    onApply: (hex) => {
      if (extraOpts?.commitOnly) {
        setInputColor(hex, 'change');
      } else {
        setInputColor(hex, 'input');
        setInputColor(hex, 'change');
      }
    },
    onCancel: (prevHex) => setInputColor(prevHex, 'input'),
  });
}

/**
 * Globally intercepts clicks & keyboard activations on `<input type="color">`
 * elements so the entire application uses our studio color picker instead of the
 * OS/browser native color dialog.
 */
export function installCustomColorPickerInterceptor(): void {
  if (typeof document === 'undefined' || interceptorInstalled) return;
  interceptorInstalled = true;

  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      const colorInput =
        target instanceof HTMLInputElement && target.type === 'color'
          ? target
          : target?.closest<HTMLInputElement>('input[type="color"]') ?? null;
      if (!colorInput || colorInput.hasAttribute('data-native-color-picker')) return;
      e.preventDefault();
      e.stopPropagation();
      openCustomColorPickerForInput(colorInput);
    },
    true
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as Element | null;
      if (!(target instanceof HTMLInputElement) || target.type !== 'color') return;
      if (target.hasAttribute('data-native-color-picker')) return;
      e.preventDefault();
      e.stopPropagation();
      openCustomColorPickerForInput(target);
    },
    true
  );
}
