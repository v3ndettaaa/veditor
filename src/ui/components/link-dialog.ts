import {
  LinkBorderStyle,
  LinkIconType,
  LinkTargetType,
  LinkVisualStyle
} from '../../core/types';
import { getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import {
  LINK_COLORS,
  LINK_ICONS,
  LINK_STYLES,
  createLinkAnnotation,
  defaultLinkLabel,
  linkTool,
  normalizeLinkUrl
} from '../../annotations/tools/link';

export interface LinkDialogResult {
  targetType: LinkTargetType;
  targetPageIndex?: number;
  targetOffsetYRatio?: number;
  url?: string;
  label: string;
  subtitle?: string;
  style: LinkVisualStyle;
  color: string;
  textColor?: string;
  fillOpacity?: number;
  borderWidth?: number;
  borderStyle?: LinkBorderStyle;
  cornerRadius?: number;
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  icon?: LinkIconType;
  iconPosition?: 'left' | 'right';
  shadow?: boolean;
}

export interface OpenLinkDialogOptions {
  pageCount: number;
  defaultPageIndex?: number;
  initial?: {
    targetType?: LinkTargetType;
    targetPageIndex?: number;
    targetOffsetYRatio?: number;
    url?: string;
    label?: string;
    subtitle?: string;
    style?: LinkVisualStyle;
    color?: string;
    textColor?: string;
    fillOpacity?: number;
    borderWidth?: number;
    borderStyle?: LinkBorderStyle;
    cornerRadius?: number;
    fontSize?: number;
    fontWeight?: 'normal' | 'bold';
    textAlign?: 'left' | 'center' | 'right';
    icon?: LinkIconType;
    iconPosition?: 'left' | 'right';
    shadow?: boolean;
  };
  isEdit?: boolean;
}

function defaultFillOpacityForStyle(style: LinkVisualStyle): number {
  switch (style) {
    case 'solid':
      return 1;
    case 'outline':
      return 0;
    case 'pill':
      return 0.14;
    case 'subtle':
      return 0.08;
    case 'invisible':
      return 0.06;
    case 'button':
    default:
      return 0.12;
  }
}

function defaultBorderWidthForStyle(style: LinkVisualStyle): number {
  switch (style) {
    case 'solid':
      return 0;
    case 'outline':
      return 1.5;
    case 'subtle':
      return 1.25;
    case 'button':
    case 'pill':
    case 'invisible':
    default:
      return 1;
  }
}

function styleDisplayName(style: LinkVisualStyle): string {
  switch (style) {
    case 'button':
      return tr('Button', 'دکمه');
    case 'solid':
      return tr('Solid', 'توپر');
    case 'outline':
      return tr('Outline', 'کادر');
    case 'pill':
      return tr('Pill', 'کپسولی');
    case 'subtle':
      return tr('Subtle', 'زیرخط');
    case 'invisible':
      return tr('Invisible', 'نامرئی');
  }
}

function iconDisplayChip(icon: LinkIconType): { glyph: string; title: string } {
  switch (icon) {
    case 'auto':
      return { glyph: tr('Auto', 'خودکار'), title: tr('Auto icon', 'آیکون خودکار') };
    case 'none':
      return { glyph: tr('None', 'هیچ'), title: tr('No icon', 'بدون آیکون') };
    case 'arrow-right':
      return { glyph: '→', title: tr('Arrow', 'فلش') };
    case 'external':
      return { glyph: '↗', title: tr('External', 'خارجی') };
    case 'bookmark':
      return { glyph: '⚑', title: tr('Bookmark', 'نشانک') };
    case 'star':
      return { glyph: '★', title: tr('Star', 'ستاره') };
    case 'home':
      return { glyph: '⌂', title: tr('Home', 'خانه') };
    case 'info':
      return { glyph: 'ⓘ', title: tr('Info', 'اطلاعات') };
    case 'globe':
      return { glyph: '🌐', title: tr('Web', 'وب') };
    case 'play':
      return { glyph: '▶', title: tr('Play', 'پخش') };
  }
}

export function openLinkDialog(options: OpenLinkDialogOptions): Promise<LinkDialogResult | null> {
  const pageCount = Math.max(1, options.pageCount || 1);
  const init = options.initial ?? {};

  let targetType: LinkTargetType = init.targetType ?? 'page';
  let targetOffsetYRatio: number | undefined = init.targetOffsetYRatio;
  let style: LinkVisualStyle = init.style ?? 'button';
  let color: string = init.color || LINK_COLORS[0];
  let textColor: string | undefined = init.textColor;
  let fillOpacity: number = init.fillOpacity ?? defaultFillOpacityForStyle(style);
  let borderWidth: number = init.borderWidth ?? defaultBorderWidthForStyle(style);
  let borderStyle: LinkBorderStyle = init.borderStyle ?? 'solid';
  let cornerRadius: number = init.cornerRadius ?? 6;
  let fontSize: number = Math.max(8, Math.min(36, init.fontSize ?? 11));
  let fontWeight: 'normal' | 'bold' = init.fontWeight ?? 'bold';
  let textAlign: 'left' | 'center' | 'right' = init.textAlign ?? 'left';
  let icon: LinkIconType = init.icon ?? 'auto';
  let iconPosition: 'left' | 'right' = init.iconPosition ?? 'left';
  let shadow: boolean = Boolean(init.shadow);

  const initialPageOneBased = Math.max(
    1,
    Math.min(pageCount, (init.targetPageIndex ?? options.defaultPageIndex ?? 0) + 1)
  );
  const initialUrl = init.url ?? '';
  const initialLabel = init.label ?? '';
  const initialSubtitle = init.subtitle ?? '';

  const offsetPresetKey = (): 'top' | 'middle' | 'bottom' => {
    const r = targetOffsetYRatio ?? 0;
    if (r >= 0.7) return 'bottom';
    if (r >= 0.3) return 'middle';
    return 'top';
  };

  return new Promise<LinkDialogResult | null>((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    let settled = false;
    const finish = (val: LinkDialogResult | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      resolve(val);
    };

    const safeAttr = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const titleText = options.isEdit
      ? tr('Customize & Edit Link', 'سفارشی‌سازی و ویرایش لینک')
      : tr('Insert Custom Link', 'افزودن دکمه لینک');

    host.innerHTML = `
      <div class="modal-overlay" id="link-dialog-overlay">
        <div class="modal-dialog form-dialog" role="dialog" aria-modal="true" aria-label="${titleText}" style="max-width:510px; width:94vw; max-height:90vh; display:flex; flex-direction:column;">
          <div class="panel-header">
            <span>${getIconSvg('link', 15)} ${titleText}</span>
            <button type="button" id="link-dlg-close" class="icon-btn" title="${tr('Cancel', 'انصراف')}" aria-label="${tr('Cancel', 'انصراف')}">${getIconSvg('close', 14)}</button>
          </div>
          <div class="form-dialog-body" style="overflow-y:auto; padding-bottom:14px;">
            <!-- Live Visual Preview -->
            <div style="display:flex; flex-direction:column; gap:6px; padding:10px 12px; border-radius:10px; background:var(--bg-elevated, #f8fafc); border:1px solid var(--border-color, #e2e8f0); align-items:center;">
              <canvas id="link-dlg-preview" width="380" height="72" style="width:100%; max-width:380px; height:72px; display:block;"></canvas>
              <span style="font-size:10px; opacity:0.62;">${tr('Live Preview', 'پیش‌نمایش زنده')}</span>
            </div>

            <!-- Destination Type -->
            <div class="sg-seg" role="tablist" aria-label="${tr('Link Destination Type', 'نوع مقصد لینک')}">
              <button type="button" class="sg-seg-btn ${targetType === 'page' ? 'is-active' : ''}" data-link-target="page" aria-selected="${targetType === 'page'}">
                ${tr('Internal Page', 'صفحه داخلی')}
              </button>
              <button type="button" class="sg-seg-btn ${targetType === 'url' ? 'is-active' : ''}" data-link-target="url" aria-selected="${targetType === 'url'}">
                ${tr('External URL', 'لینک وب (URL)')}
              </button>
            </div>

            <div id="link-dlg-page-row" style="display:${targetType === 'page' ? 'grid' : 'none'}; grid-template-columns: 1fr 1.2fr; gap:10px; align-items:end;">
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr(`Target Page (1–${pageCount})`, `صفحه مقصد (۱ تا ${pageCount})`)}</span>
                <input id="link-dlg-page" class="field" type="number" min="1" max="${pageCount}" step="1" value="${initialPageOneBased}" />
              </label>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Scroll Anchor', 'موقعیت اسکرول صفحه')}</span>
                <div class="sg-seg">
                  <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'top' ? 'is-active' : ''}" data-link-offset="top">${tr('Top', 'بالا')}</button>
                  <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'middle' ? 'is-active' : ''}" data-link-offset="middle">${tr('Mid', 'وسط')}</button>
                  <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'bottom' ? 'is-active' : ''}" data-link-offset="bottom">${tr('Bot', 'پایین')}</button>
                </div>
              </div>
            </div>

            <div id="link-dlg-url-row" style="display:${targetType === 'url' ? 'block' : 'none'};">
              <label class="form-field">
                <span class="form-label">${tr('Web Address (URL)', 'آدرس اینترنتی (URL)')}</span>
                <input id="link-dlg-url" class="field" type="text" dir="ltr" value="${safeAttr(initialUrl)}" placeholder="https://example.com" autocomplete="off" />
              </label>
            </div>

            <!-- Label & Subtitle -->
            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Label', 'متن دکمه')}</span>
                <input id="link-dlg-label" class="field" type="text" value="${safeAttr(initialLabel)}" placeholder="${tr('Auto if blank', 'خودکار اگر خالی باشد')}" />
              </label>
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Subtitle (optional)', 'زیرنویس (اختیاری)')}</span>
                <input id="link-dlg-subtitle" class="field" type="text" value="${safeAttr(initialSubtitle)}" placeholder="${tr('Secondary note...', 'توضیح کوتاه...')}" />
              </label>
            </div>

            <!-- Visual Style -->
            <div class="form-field">
              <span class="form-label">${tr('Style Preset', 'سبک نمایش')}</span>
              <div style="display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:6px;">
                ${LINK_STYLES.map((st) => `
                  <button type="button" class="sg-seg-btn ${style === st ? 'is-active' : ''}" data-link-style="${st}" style="border-radius:8px; padding:6px 8px; font-size:12px;">
                    ${styleDisplayName(st)}
                  </button>
                `).join('')}
              </div>
            </div>

            <!-- Accent & Text Colors -->
            <div class="form-field">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="form-label">${tr('Accent & Text Color', 'رنگ دکمه و متن')}</span>
                <div style="display:flex; align-items:center; gap:6px;">
                  <label style="display:inline-flex; align-items:center; gap:4px; font-size:11px; cursor:pointer;" title="${tr('Custom accent color', 'رنگ دلخواه دکمه')}">
                    <span>${tr('Accent:', 'اصلی:')}</span>
                    <input type="color" id="link-dlg-custom-color" value="${/^#[0-9a-fA-F]{6}$/.test(color) ? color : '#2563eb'}" style="width:22px; height:20px; border:none; background:none; padding:0; cursor:pointer;" />
                  </label>
                  <label style="display:inline-flex; align-items:center; gap:4px; font-size:11px; cursor:pointer;" title="${tr('Custom text color', 'رنگ متن دلخواه')}">
                    <span>${tr('Text:', 'متن:')}</span>
                    <input type="color" id="link-dlg-text-color" value="${textColor && /^#[0-9a-fA-F]{6}$/.test(textColor) ? textColor : '#ffffff'}" style="width:22px; height:20px; border:none; background:none; padding:0; cursor:pointer;" />
                  </label>
                  <button type="button" id="link-dlg-text-auto" class="header-btn" style="padding:2px 6px; font-size:10px; height:20px;">${tr('Auto Text', 'خودکار')}</button>
                </div>
              </div>
              <div class="sg-swatch-list" style="display:flex; gap:7px; flex-wrap:wrap; padding-top:4px;">
                ${LINK_COLORS.map((c) => `
                  <button
                    type="button"
                    class="sg-accent-swatch ${c.toLowerCase() === color.toLowerCase() ? 'is-selected' : ''}"
                    style="--swatch-color:${c};"
                    data-link-color="${c}"
                    aria-label="${c}"
                  ></button>
                `).join('')}
              </div>
            </div>

            <!-- Icon & Placement -->
            <div style="display:grid; grid-template-columns: 1fr auto; gap:10px; align-items:end;">
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Icon', 'آیکون')}</span>
                <div style="display:flex; flex-wrap:wrap; gap:4px;">
                  ${LINK_ICONS.map((ic) => {
                    const chip = iconDisplayChip(ic);
                    return `
                      <button type="button" class="sg-seg-btn ${icon === ic ? 'is-active' : ''}" data-link-icon="${ic}" title="${chip.title}" style="padding:4px 7px; font-size:11px; min-width:30px; border-radius:7px;">
                        ${chip.glyph}
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Side', 'سمت آیکون')}</span>
                <div class="sg-seg">
                  <button type="button" class="sg-seg-btn ${iconPosition === 'left' ? 'is-active' : ''}" data-link-icon-pos="left">${tr('L', 'چپ')}</button>
                  <button type="button" class="sg-seg-btn ${iconPosition === 'right' ? 'is-active' : ''}" data-link-icon-pos="right">${tr('R', 'راست')}</button>
                </div>
              </div>
            </div>

            <!-- Typography -->
            <div style="display:grid; grid-template-columns: 1fr auto auto; gap:10px; align-items:end;">
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Font Size', 'اندازه فونت')}: <strong id="link-dlg-fontsize-val">${fontSize}px</strong></span>
                <input id="link-dlg-fontsize" type="range" min="8" max="28" step="1" value="${fontSize}" />
              </label>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Weight', 'ضخامت')}</span>
                <div class="sg-seg">
                  <button type="button" class="sg-seg-btn ${fontWeight === 'normal' ? 'is-active' : ''}" data-link-weight="normal">${tr('Reg', 'عادی')}</button>
                  <button type="button" class="sg-seg-btn ${fontWeight === 'bold' ? 'is-active' : ''}" data-link-weight="bold">B</button>
                </div>
              </div>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Align', 'چیدمان')}</span>
                <div class="sg-seg">
                  <button type="button" class="sg-seg-btn ${textAlign === 'left' ? 'is-active' : ''}" data-link-align="left">${tr('L', 'چپ')}</button>
                  <button type="button" class="sg-seg-btn ${textAlign === 'center' ? 'is-active' : ''}" data-link-align="center">${tr('C', 'وسط')}</button>
                  <button type="button" class="sg-seg-btn ${textAlign === 'right' ? 'is-active' : ''}" data-link-align="right">${tr('R', 'راست')}</button>
                </div>
              </div>
            </div>

            <!-- Shape, Border, Opacity & Shadow -->
            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Corner Radius', 'گردی گوشه')}: <strong id="link-dlg-radius-val">${cornerRadius}px</strong></span>
                <input id="link-dlg-radius" type="range" min="0" max="24" step="1" value="${cornerRadius}" />
              </label>
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Fill Strength', 'شدت رنگ پس‌زمینه')}: <strong id="link-dlg-fillalpha-val">${Math.round(fillOpacity * 100)}%</strong></span>
                <input id="link-dlg-fillalpha" type="range" min="0" max="100" step="5" value="${Math.round(fillOpacity * 100)}" />
              </label>
            </div>

            <div style="display:grid; grid-template-columns: 1fr auto auto; gap:10px; align-items:end;">
              <label class="form-field" style="margin:0;">
                <span class="form-label">${tr('Border Width', 'ضخامت کادر')}: <strong id="link-dlg-borderw-val">${borderWidth}px</strong></span>
                <input id="link-dlg-borderw" type="range" min="0" max="5" step="0.5" value="${borderWidth}" />
              </label>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Line', 'خط کادر')}</span>
                <div class="sg-seg">
                  <button type="button" class="sg-seg-btn ${borderStyle === 'solid' ? 'is-active' : ''}" data-link-bstyle="solid">${tr('Solid', 'صاف')}</button>
                  <button type="button" class="sg-seg-btn ${borderStyle === 'dashed' ? 'is-active' : ''}" data-link-bstyle="dashed">${tr('Dash', 'خط‌چین')}</button>
                  <button type="button" class="sg-seg-btn ${borderStyle === 'dotted' ? 'is-active' : ''}" data-link-bstyle="dotted">${tr('Dot', 'نقطه')}</button>
                </div>
              </div>
              <div class="form-field" style="margin:0;">
                <span class="form-label">${tr('Shadow', 'سایه')}</span>
                <button type="button" id="link-dlg-shadow-btn" class="sg-seg-btn ${shadow ? 'is-active' : ''}" style="border-radius:8px; padding:5px 10px;">
                  ${shadow ? tr('On', 'روشن') : tr('Off', 'خاموش')}
                </button>
              </div>
            </div>

            <div id="link-dlg-error" style="display:none; align-items:center; gap:8px; padding:8px 10px; border-radius:8px; background:var(--danger-subtle, rgba(239,68,68,0.12)); color:var(--danger, #ef4444); font-size:12px; font-weight:600;" role="alert"></div>

            <div class="form-actions">
              <button type="button" id="link-dlg-cancel" class="header-btn">${tr('Cancel', 'انصراف')}</button>
              <button type="button" id="link-dlg-submit" class="header-btn primary">${getIconSvg('check', 14)}<span>${options.isEdit ? tr('Save Link', 'ذخیره لینک') : tr('Add Link', 'افزودن لینک')}</span></button>
            </div>
          </div>
        </div>
      </div>
    `;

    const overlay = host.querySelector<HTMLElement>('#link-dialog-overlay');
    const previewCanvas = host.querySelector<HTMLCanvasElement>('#link-dlg-preview');
    const pageRow = host.querySelector<HTMLElement>('#link-dlg-page-row');
    const urlRow = host.querySelector<HTMLElement>('#link-dlg-url-row');
    const pageInput = host.querySelector<HTMLInputElement>('#link-dlg-page');
    const urlInput = host.querySelector<HTMLInputElement>('#link-dlg-url');
    const labelInput = host.querySelector<HTMLInputElement>('#link-dlg-label');
    const subtitleInput = host.querySelector<HTMLInputElement>('#link-dlg-subtitle');
    const customColorInput = host.querySelector<HTMLInputElement>('#link-dlg-custom-color');
    const textColorInput = host.querySelector<HTMLInputElement>('#link-dlg-text-color');
    const fontSizeInput = host.querySelector<HTMLInputElement>('#link-dlg-fontsize');
    const fontSizeVal = host.querySelector<HTMLElement>('#link-dlg-fontsize-val');
    const radiusInput = host.querySelector<HTMLInputElement>('#link-dlg-radius');
    const radiusVal = host.querySelector<HTMLElement>('#link-dlg-radius-val');
    const fillAlphaInput = host.querySelector<HTMLInputElement>('#link-dlg-fillalpha');
    const fillAlphaVal = host.querySelector<HTMLElement>('#link-dlg-fillalpha-val');
    const borderWInput = host.querySelector<HTMLInputElement>('#link-dlg-borderw');
    const borderWVal = host.querySelector<HTMLElement>('#link-dlg-borderw-val');
    const shadowBtn = host.querySelector<HTMLButtonElement>('#link-dlg-shadow-btn');
    const errorBox = host.querySelector<HTMLElement>('#link-dlg-error');

    const updatePreview = () => {
      if (!previewCanvas) return;
      const ctx = previewCanvas.getContext?.('2d');
      if (!ctx) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = 380;
      const cssH = 72;
      if (previewCanvas.width !== cssW * dpr || previewCanvas.height !== cssH * dpr) {
        previewCanvas.width = cssW * dpr;
        previewCanvas.height = cssH * dpr;
      }
      ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);

      const pageNum = Math.max(1, Math.min(pageCount, parseInt((pageInput?.value || '1'), 10) || 1));
      const previewUrl = normalizeLinkUrl(urlInput?.value || '') || 'https://example.com';
      const rawLabel = (labelInput?.value || '').trim();
      const rawSub = (subtitleInput?.value || '').trim();
      const effectiveLabel =
        rawLabel || defaultLinkLabel(targetType, targetType === 'page' ? pageNum - 1 : undefined, previewUrl);

      const boxW = Math.min(340, Math.max(168, Math.round(effectiveLabel.length * fontSize * 0.65 + 48)));
      const boxH = rawSub ? Math.max(44, Math.round(fontSize * 3.2)) : Math.max(28, Math.round(fontSize * 2.3));
      const box = {
        x: Math.round((cssW - boxW) * 0.5),
        y: Math.round((cssH - Math.min(cssH - 8, boxH)) * 0.5),
        width: boxW,
        height: Math.min(cssH - 8, boxH),
      };

      const previewAnn = createLinkAnnotation({
        pageIndex: 0,
        targetType,
        targetPageIndex: pageNum - 1,
        url: previewUrl,
        label: effectiveLabel,
        subtitle: rawSub || undefined,
        style,
        color,
        textColor,
        fillOpacity,
        borderWidth,
        borderStyle,
        cornerRadius,
        fontSize,
        fontWeight,
        textAlign,
        icon,
        iconPosition,
        shadow,
        box,
      });

      linkTool.renderToCanvas(ctx, previewAnn, dpr, style === 'invisible');
    };

    const showErr = (msg: string) => {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.style.display = 'flex';
    };

    const clearErr = () => {
      if (errorBox) errorBox.style.display = 'none';
    };

    host.querySelectorAll<HTMLButtonElement>('[data-link-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkTarget as LinkTargetType;
        if (next !== 'page' && next !== 'url') return;
        targetType = next;
        clearErr();
        host.querySelectorAll<HTMLButtonElement>('[data-link-target]').forEach((b) => {
          const active = b.dataset.linkTarget === targetType;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-selected', String(active));
        });
        if (pageRow) pageRow.style.display = targetType === 'page' ? 'grid' : 'none';
        if (urlRow) urlRow.style.display = targetType === 'url' ? 'block' : 'none';
        updatePreview();
        if (targetType === 'page') pageInput?.focus();
        else urlInput?.focus();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-offset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.linkOffset;
        targetOffsetYRatio = k === 'middle' ? 0.5 : k === 'bottom' ? 0.85 : 0;
        host.querySelectorAll<HTMLButtonElement>('[data-link-offset]').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkStyle as LinkVisualStyle;
        if (!LINK_STYLES.includes(next)) return;
        style = next;
        fillOpacity = defaultFillOpacityForStyle(style);
        borderWidth = defaultBorderWidthForStyle(style);
        if (fillAlphaInput) fillAlphaInput.value = String(Math.round(fillOpacity * 100));
        if (fillAlphaVal) fillAlphaVal.textContent = `${Math.round(fillOpacity * 100)}%`;
        if (borderWInput) borderWInput.value = String(borderWidth);
        if (borderWVal) borderWVal.textContent = `${borderWidth}px`;
        host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkStyle === style);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.linkColor;
        if (!c) return;
        color = c;
        if (customColorInput) customColorInput.value = c;
        host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((b) => {
          b.classList.toggle('is-selected', b.dataset.linkColor === color);
        });
        updatePreview();
      });
    });

    customColorInput?.addEventListener('input', () => {
      color = customColorInput.value;
      host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((b) => {
        b.classList.toggle('is-selected', b.dataset.linkColor?.toLowerCase() === color.toLowerCase());
      });
      updatePreview();
    });

    textColorInput?.addEventListener('input', () => {
      textColor = textColorInput.value;
      updatePreview();
    });

    host.querySelector('#link-dlg-text-auto')?.addEventListener('click', () => {
      textColor = undefined;
      updatePreview();
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-icon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkIcon as LinkIconType;
        if (!LINK_ICONS.includes(next)) return;
        icon = next;
        host.querySelectorAll<HTMLButtonElement>('[data-link-icon]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkIcon === icon);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-icon-pos]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkIconPos === 'right' ? 'right' : 'left';
        iconPosition = next;
        host.querySelectorAll<HTMLButtonElement>('[data-link-icon-pos]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkIconPos === iconPosition);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-weight]').forEach((btn) => {
      btn.addEventListener('click', () => {
        fontWeight = btn.dataset.linkWeight === 'normal' ? 'normal' : 'bold';
        host.querySelectorAll<HTMLButtonElement>('[data-link-weight]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkWeight === fontWeight);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-align]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.linkAlign;
        textAlign = val === 'center' || val === 'right' ? val : 'left';
        host.querySelectorAll<HTMLButtonElement>('[data-link-align]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkAlign === textAlign);
        });
        updatePreview();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-bstyle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.linkBstyle;
        borderStyle = val === 'dashed' || val === 'dotted' ? val : 'solid';
        host.querySelectorAll<HTMLButtonElement>('[data-link-bstyle]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkBstyle === borderStyle);
        });
        updatePreview();
      });
    });

    fontSizeInput?.addEventListener('input', () => {
      fontSize = Math.max(8, Math.min(36, parseInt(fontSizeInput.value, 10) || 11));
      if (fontSizeVal) fontSizeVal.textContent = `${fontSize}px`;
      updatePreview();
    });

    radiusInput?.addEventListener('input', () => {
      cornerRadius = Math.max(0, Math.min(24, parseInt(radiusInput.value, 10) || 0));
      if (radiusVal) radiusVal.textContent = `${cornerRadius}px`;
      updatePreview();
    });

    fillAlphaInput?.addEventListener('input', () => {
      const pct = Math.max(0, Math.min(100, parseInt(fillAlphaInput.value, 10) || 0));
      fillOpacity = pct / 100;
      if (fillAlphaVal) fillAlphaVal.textContent = `${pct}%`;
      updatePreview();
    });

    borderWInput?.addEventListener('input', () => {
      borderWidth = Math.max(0, Math.min(6, parseFloat(borderWInput.value) || 0));
      if (borderWVal) borderWVal.textContent = `${borderWidth}px`;
      updatePreview();
    });

    shadowBtn?.addEventListener('click', () => {
      shadow = !shadow;
      shadowBtn.classList.toggle('is-active', shadow);
      shadowBtn.textContent = shadow ? tr('On', 'روشن') : tr('Off', 'خاموش');
      updatePreview();
    });

    pageInput?.addEventListener('input', updatePreview);
    urlInput?.addEventListener('input', updatePreview);
    labelInput?.addEventListener('input', updatePreview);
    subtitleInput?.addEventListener('input', updatePreview);

    const buildStyleResult = () => ({
      subtitle: (subtitleInput?.value || '').trim() || undefined,
      style,
      color,
      textColor,
      fillOpacity,
      borderWidth,
      borderStyle,
      cornerRadius,
      fontSize,
      fontWeight,
      textAlign,
      icon,
      iconPosition,
      shadow,
    });

    const trySubmit = () => {
      clearErr();
      const rawLabel = (labelInput?.value || '').trim();
      if (targetType === 'page') {
        const num = parseInt((pageInput?.value || '').trim(), 10);
        if (!Number.isFinite(num) || num < 1 || num > pageCount) {
          showErr(tr(`Enter a valid page number between 1 and ${pageCount}.`, `شماره صفحه باید بین ۱ تا ${pageCount} باشد.`));
          pageInput?.focus();
          return;
        }
        const targetPageIndex = num - 1;
        const label = rawLabel || defaultLinkLabel('page', targetPageIndex);
        finish({
          targetType: 'page',
          targetPageIndex,
          targetOffsetYRatio,
          label,
          ...buildStyleResult(),
        });
        return;
      }

      const normalized = normalizeLinkUrl(urlInput?.value || '');
      if (!normalized) {
        showErr(tr('Enter a valid URL (e.g. https://example.com).', 'یک آدرس اینترنتی معتبر وارد کنید (مثلاً https://example.com).'));
        urlInput?.focus();
        return;
      }
      const label = rawLabel || defaultLinkLabel('url', undefined, normalized);
      finish({
        targetType: 'url',
        url: normalized,
        label,
        ...buildStyleResult(),
      });
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      } else if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') {
        e.preventDefault();
        e.stopPropagation();
        trySubmit();
      }
    };
    window.addEventListener('keydown', onKey, true);

    overlay?.addEventListener('click', (e) => {
      if (e.target === overlay) finish(null);
    });
    host.querySelector('#link-dlg-close')?.addEventListener('click', () => finish(null));
    host.querySelector('#link-dlg-cancel')?.addEventListener('click', () => finish(null));
    host.querySelector('#link-dlg-submit')?.addEventListener('click', trySubmit);

    updatePreview();

    setTimeout(() => {
      if (targetType === 'url') urlInput?.focus();
      else pageInput?.focus();
    }, 10);
  });
}
