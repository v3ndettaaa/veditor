import {
  LinkBorderStyle,
  LinkIconType,
  LinkTargetType,
  LinkVisualStyle,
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
  normalizeLinkUrl,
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
  customIconEmoji?: string;
  customIconDataUrl?: string;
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
    customIconEmoji?: string;
    customIconDataUrl?: string;
    shadow?: boolean;
  };
  isEdit?: boolean;
}

function escapeHtml(s: string): string {
  return (s || '')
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

function renderIconTileMeta(icon: LinkIconType): { svg: string; label: string; title: string } {
  const s = 'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  switch (icon) {
    case 'auto':
      return {
        svg: `<svg ${s}><path d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8z"/><path d="M19 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/></svg>`,
        label: tr('Auto', 'خودکار'),
        title: tr('Auto icon based on destination', 'انتخاب خودکار آیکون'),
      };
    case 'none':
      return {
        svg: `<svg ${s}><circle cx="12" cy="12" r="8"/><line x1="6.3" y1="6.3" x2="17.7" y2="17.7"/></svg>`,
        label: tr('None', 'هیچ'),
        title: tr('No icon', 'بدون آیکون'),
      };
    case 'arrow-right':
      return {
        svg: `<svg ${s}><line x1="5" y1="12" x2="19" y2="12"/><polyline points="13 6 19 12 13 18"/></svg>`,
        label: tr('Arrow', 'فلش'),
        title: tr('Right arrow', 'فلش'),
      };
    case 'external':
      return {
        svg: `<svg ${s}><line x1="7" y1="17" x2="17" y2="7"/><polyline points="9 7 17 7 17 15"/></svg>`,
        label: tr('Open', 'خارجی'),
        title: tr('External link arrow', 'لینک خارجی'),
      };
    case 'bookmark':
      return {
        svg: `<svg ${s}><path d="M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17l-6-4-6 4V4z"/></svg>`,
        label: tr('Mark', 'نشانک'),
        title: tr('Bookmark', 'نشانک'),
      };
    case 'star':
      return {
        svg: `<svg ${s}><polygon points="12 3 14.9 8.9 21.4 9.8 16.7 14.4 17.8 20.9 12 17.8 6.2 20.9 7.3 14.4 2.6 9.8 9.1 8.9 12 3"/></svg>`,
        label: tr('Star', 'ستاره'),
        title: tr('Star', 'ستاره'),
      };
    case 'home':
      return {
        svg: `<svg ${s}><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/></svg>`,
        label: tr('Home', 'خانه'),
        title: tr('Home', 'صفحه اول / خانه'),
      };
    case 'info':
      return {
        svg: `<svg ${s}><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="11"/><circle cx="12" cy="8" r="0.8" fill="currentColor"/></svg>`,
        label: tr('Info', 'اطلاع'),
        title: tr('Info badge', 'اطلاعات'),
      };
    case 'globe':
      return {
        svg: `<svg ${s}><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><ellipse cx="12" cy="12" rx="4" ry="9"/></svg>`,
        label: tr('Web', 'وب'),
        title: tr('Website globe', 'وب'),
      };
    case 'play':
      return {
        svg: `<svg ${s}><polygon points="7 5 19 12 7 19 7 5" fill="currentColor"/></svg>`,
        label: tr('Play', 'پخش'),
        title: tr('Play / Action', 'پخش / اجرا'),
      };
    case 'file':
      return {
        svg: `<svg ${s}><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="14 3 14 9 20 9"/></svg>`,
        label: tr('Doc', 'سند'),
        title: tr('Document / File', 'سند / فایل'),
      };
    case 'pin':
      return {
        svg: `<svg ${s}><path d="M12 21s-6-5.7-6-10a6 6 0 1 1 12 0c0 4.3-6 10-6 10z"/><circle cx="12" cy="11" r="2"/></svg>`,
        label: tr('Pin', 'پین'),
        title: tr('Pin / Location', 'پین / نشانه'),
      };
    case 'check':
      return {
        svg: `<svg ${s}><polyline points="20 6 9 17 4 12"/></svg>`,
        label: tr('Check', 'تیک'),
        title: tr('Checkmark', 'تیک'),
      };
    case 'mail':
      return {
        svg: `<svg ${s}><rect x="3" y="5" width="18" height="14" rx="2"/><polyline points="3 7 12 13 21 7"/></svg>`,
        label: tr('Mail', 'ایمیل'),
        title: tr('Email / Contact', 'ایمیل'),
      };
    case 'heart':
      return {
        svg: `<svg ${s}><path d="M20.8 7.6a5.2 5.2 0 0 0-7.4 0L12 9l-1.4-1.4a5.2 5.2 0 0 0-7.4 7.4L12 21l8.8-6a5.2 5.2 0 0 0 0-7.4z"/></svg>`,
        label: tr('Heart', 'قلب'),
        title: tr('Favorite / Heart', 'علاقه‌مندی'),
      };
    case 'book':
      return {
        svg: `<svg ${s}><path d="M2 4h7a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H2z"/><path d="M22 4h-7a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h8z"/></svg>`,
        label: tr('Book', 'کتاب'),
        title: tr('Book / Chapter', 'کتاب / فصل'),
      };
    case 'link':
      return {
        svg: `<svg ${s}><path d="M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7-7l-1.4 1.4"/><path d="M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7 7l1.4-1.4"/></svg>`,
        label: tr('Chain', 'پیوند'),
        title: tr('Link chain', 'زنجیره لینک'),
      };
    case 'bolt':
      return {
        svg: `<svg ${s}><polygon points="13 2 4 14 12 14 11 22 20 10 12 10 13 2"/></svg>`,
        label: tr('Bolt', 'صاعقه'),
        title: tr('Quick action / Bolt', 'اقدام سریع'),
      };
    case 'target':
      return {
        svg: `<svg ${s}><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>`,
        label: tr('Goal', 'هدف'),
        title: tr('Target / Reference', 'هدف / مرجع'),
      };
    case 'bulb':
      return {
        svg: `<svg ${s}><path d="M9 18h6"/><path d="M10 21h4"/><path d="M15 14c1.2-1 2-2.6 2-4.3a5 5 0 1 0-10 0c0 1.7.8 3.3 2 4.3.6.5 1 1.2 1 2h4c0-.8.4-1.5 1-2z"/></svg>`,
        label: tr('Idea', 'ایده'),
        title: tr('Tip / Idea', 'نکته / ایده'),
      };
    case 'custom':
      return {
        svg: `<svg ${s}><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>`,
        label: tr('Custom', 'دلخواه'),
        title: tr('Custom icon', 'آیکون دلخواه'),
      };
  }
}

async function encodeCustomIconFile(file: File): Promise<string | null> {
  if (!file || file.size > 2 * 1024 * 1024) return null;
  const rawDataUrl = await new Promise<string | null>((res) => {
    const reader = new FileReader();
    reader.onload = () => res(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => res(null);
    reader.readAsDataURL(file);
  });
  if (!rawDataUrl) return null;
  if (file.type === 'image/svg+xml' && rawDataUrl.length <= 24000) {
    return rawDataUrl;
  }
  return new Promise<string | null>((res) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 64;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(16, Math.round((img.naturalWidth || maxDim) * scale));
      const h = Math.max(16, Math.round((img.naturalHeight || maxDim) * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const cx = c.getContext('2d');
      if (!cx) {
        res(rawDataUrl);
        return;
      }
      cx.clearRect(0, 0, w, h);
      cx.drawImage(img, 0, 0, w, h);
      try {
        res(c.toDataURL('image/png'));
      } catch {
        res(rawDataUrl);
      }
    };
    img.onerror = () => res(null);
    img.src = rawDataUrl;
  });
}

export function openLinkDialog(options: OpenLinkDialogOptions): Promise<LinkDialogResult | null> {
  const pageCount = Math.max(1, options.pageCount || 1);
  const init = options.initial ?? {};

  let activeSectionTab: 'basic' | 'advanced' = 'basic';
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
  let customIconEmoji: string | undefined = init.customIconEmoji;
  let customIconDataUrl: string | undefined = init.customIconDataUrl;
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
    const closeAndResolve = (val: LinkDialogResult | null, animateCancel: boolean = false) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      if (animateCancel) {
        const ov = host.querySelector('#link-dialog-overlay');
        if (ov) {
          ov.classList.add('is-closing');
          window.setTimeout(() => host.remove(), 145);
          resolve(val);
          return;
        }
      }
      host.remove();
      resolve(val);
    };

    const titleText = options.isEdit
      ? tr('Edit Link', 'ویرایش لینک')
      : tr('Insert Link', 'افزودن لینک');
    const normalizedColorHex = parseHexColor(color) || '#2563eb';
    const initialFillPct = Math.round(fillOpacity * 100);

    host.innerHTML = `
      <div class="gn-config-modal-overlay" id="link-dialog-overlay">
        <div
          class="gn-popover gn-config-modal-card gn-link-modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="${escapeHtml(titleText)}"
          style="--link-preview-accent:${normalizedColorHex};"
        >
          <!-- Studio Card Header -->
          <div class="gn-card-header gn-config-modal-head">
            <span class="gn-config-modal-title-wrap">
              <span class="gn-config-modal-icon">${getIconSvg('link', 15)}</span>
              <span class="gn-card-title">${titleText}</span>
            </span>
            <div class="gn-config-modal-head-right">
              <span class="gn-card-meta" id="link-dlg-meta"></span>
              <button
                type="button"
                id="link-dlg-close"
                class="icon-btn gn-config-close-btn"
                title="${tr('Cancel', 'انصراف')}"
                aria-label="${tr('Cancel', 'انصراف')}"
              >${getIconSvg('close', 13)}</button>
            </div>
          </div>

          <!-- Pinned Dotted Live Preview Stage + Studio Tab Switcher -->
          <div class="gn-link-top-chrome">
            <div class="gn-preview-stage gn-link-preview-stage">
              <canvas id="link-dlg-preview" class="gn-link-preview-canvas" width="356" height="76"></canvas>
            </div>
            <div class="sg-segmented gn-link-seg" role="tablist" aria-label="${tr('Link settings tabs', 'تب‌های تنظیمات لینک')}">
              <button
                type="button"
                role="tab"
                class="sg-seg-btn is-active"
                data-link-modal-tab="basic"
                aria-selected="true"
              >${tr('Content & Style', 'محتوا و سبک')}</button>
              <button
                type="button"
                role="tab"
                class="sg-seg-btn"
                data-link-modal-tab="advanced"
                aria-selected="false"
              >${tr('Customize', 'سفارشی‌سازی')}</button>
            </div>
          </div>

          <div class="gn-divider"></div>

          <!-- Scrollable Studio Body -->
          <div class="gn-config-modal-body gn-link-modal-body">
            <!-- Tab 1: Destination, Labels, Style & Accent Color -->
            <div id="link-tab-basic" class="gn-link-tab-pane">
              <div class="gn-section">
                <div class="sg-segmented gn-link-seg" role="tablist" aria-label="${tr('Destination type', 'نوع مقصد')}">
                  <button
                    type="button"
                    class="sg-seg-btn ${targetType === 'page' ? 'is-active' : ''}"
                    data-link-target="page"
                    aria-selected="${targetType === 'page'}"
                  >${tr('Internal Page', 'صفحه داخلی')}</button>
                  <button
                    type="button"
                    class="sg-seg-btn ${targetType === 'url' ? 'is-active' : ''}"
                    data-link-target="url"
                    aria-selected="${targetType === 'url'}"
                  >${tr('External URL', 'لینک وب')}</button>
                </div>

                <div id="link-dlg-page-row" class="gn-link-page-grid ${targetType === 'page' ? '' : 'is-hidden'}">
                  <label class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr(`Page (1–${pageCount})`, `صفحه (۱ تا ${pageCount})`)}</span>
                    <input
                      id="link-dlg-page"
                      class="gn-link-input"
                      type="number"
                      min="1"
                      max="${pageCount}"
                      step="1"
                      value="${initialPageOneBased}"
                    />
                  </label>
                  <div class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr('Scroll Anchor', 'جایگاه صفحه')}</span>
                    <div class="sg-segmented gn-link-seg">
                      <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'top' ? 'is-active' : ''}" data-link-offset="top">${tr('Top', 'بالا')}</button>
                      <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'middle' ? 'is-active' : ''}" data-link-offset="middle">${tr('Mid', 'وسط')}</button>
                      <button type="button" class="sg-seg-btn ${offsetPresetKey() === 'bottom' ? 'is-active' : ''}" data-link-offset="bottom">${tr('Bot', 'پایین')}</button>
                    </div>
                  </div>
                </div>

                <div id="link-dlg-url-row" class="gn-link-field-col ${targetType === 'url' ? '' : 'is-hidden'}">
                  <span class="gn-link-field-label">${tr('Web Address (URL)', 'آدرس اینترنتی (URL)')}</span>
                  <input
                    id="link-dlg-url"
                    class="gn-link-input"
                    type="text"
                    dir="ltr"
                    value="${escapeHtml(initialUrl)}"
                    placeholder="https://example.com"
                    autocomplete="off"
                  />
                </div>

                <div class="gn-link-two-col">
                  <label class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr('Label', 'متن دکمه')}</span>
                    <input
                      id="link-dlg-label"
                      class="gn-link-input"
                      type="text"
                      dir="auto"
                      value="${escapeHtml(initialLabel)}"
                      placeholder="${tr('Auto if blank', 'خودکار')}"
                    />
                  </label>
                  <label class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr('Subtitle', 'زیرنویس')}</span>
                    <input
                      id="link-dlg-subtitle"
                      class="gn-link-input"
                      type="text"
                      dir="auto"
                      value="${escapeHtml(initialSubtitle)}"
                      placeholder="${tr('Optional note', 'اختیاری')}"
                    />
                  </label>
                </div>
              </div>

              <div class="gn-divider"></div>

              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Style Preset', 'سبک نمایش')}</span>
                </div>
                <div class="gn-link-style-grid">
                  ${LINK_STYLES.map((st) => `
                    <button
                      type="button"
                      class="gn-icon-tile gn-link-style-tile ${style === st ? 'active' : ''}"
                      data-link-style="${st}"
                    >
                      <span class="gn-link-style-thumb is-${st}" aria-hidden="true"><span></span></span>
                      <span class="gn-tile-label">${styleDisplayName(st)}</span>
                    </button>
                  `).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Icon', 'آیکون')}</span>
                  <button type="button" id="link-dlg-more-icons" class="gn-link-more-btn">
                    ${tr('More & Custom →', 'آیکون‌های بیشتر و دلخواه ←')}
                  </button>
                </div>
                <div class="gn-link-quick-icons">
                  ${(['auto', 'none', 'bookmark', 'star', 'pin', 'home'] as const).map((ic) => {
                    const meta = renderIconTileMeta(ic);
                    return `
                      <button
                        type="button"
                        class="gn-icon-tile is-compact ${icon === ic ? 'active' : ''}"
                        data-link-icon="${ic}"
                        title="${escapeHtml(meta.title)}"
                      >
                        <span class="gn-tile-icon">${meta.svg}</span>
                        <span class="gn-tile-label">${meta.label}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>

              <div class="gn-divider"></div>

              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Accent Color', 'رنگ اصلی')}</span>
                  <input
                    type="text"
                    id="link-dlg-accent-hex"
                    class="hex-type-input"
                    value="${normalizedColorHex}"
                    spellcheck="false"
                    maxlength="7"
                    aria-label="${tr('Accent color hex', 'کد رنگ')}"
                  />
                </div>
                <div class="color-swatches-group gn-swatch-grid gn-link-swatch-grid">
                  ${LINK_COLORS.map((c) => `
                    <button
                      type="button"
                      class="color-swatch ${c.toLowerCase() === color.toLowerCase() ? 'active' : ''}"
                      style="background:${c};"
                      data-link-color="${c}"
                      aria-label="${c}"
                    ></button>
                  `).join('')}
                  <div class="color-picker-wrapper" title="${tr('Custom accent color', 'رنگ دلخواه')}">
                    <input
                      type="color"
                      id="link-dlg-custom-color"
                      class="color-picker-input"
                      value="${normalizedColorHex}"
                    />
                  </div>
                </div>
              </div>
            </div>

            <!-- Tab 2: Icon, Typography, Shape & Border -->
            <div id="link-tab-advanced" class="gn-link-tab-pane is-hidden">
              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Icon & Side', 'آیکون و جهت')}</span>
                  <div class="sg-segmented gn-link-mini-seg">
                    <button type="button" class="sg-seg-btn ${iconPosition === 'left' ? 'is-active' : ''}" data-link-icon-pos="left">${tr('Left', 'چپ')}</button>
                    <button type="button" class="sg-seg-btn ${iconPosition === 'right' ? 'is-active' : ''}" data-link-icon-pos="right">${tr('Right', 'راست')}</button>
                  </div>
                </div>
                <div class="gn-link-icon-grid">
                  ${LINK_ICONS.map((ic) => {
                    const meta = renderIconTileMeta(ic);
                    return `
                      <button
                        type="button"
                        class="gn-icon-tile is-compact ${icon === ic ? 'active' : ''}"
                        data-link-icon="${ic}"
                        title="${escapeHtml(meta.title)}"
                      >
                        <span class="gn-tile-icon">${meta.svg}</span>
                        <span class="gn-tile-label">${meta.label}</span>
                      </button>
                    `;
                  }).join('')}
                </div>

                <!-- Custom Uploaded Image / SVG Icon -->
                <div class="gn-link-upload-row">
                  <input
                    type="file"
                    id="link-dlg-icon-file"
                    accept="image/png,image/svg+xml,image/webp,image/jpeg"
                    class="is-hidden"
                  />
                  <button type="button" id="link-dlg-upload-icon-btn" class="sg-secondary-btn gn-link-upload-btn ${icon === 'custom' && customIconDataUrl ? 'active' : ''}">
                    ${getIconSvg('image', 13)}
                    <span>${tr('Upload Custom Icon (PNG / SVG)', 'آپلود آیکون دلخواه (PNG / SVG)')}</span>
                  </button>
                  <div id="link-dlg-custom-thumb-wrap" class="gn-link-custom-thumb-wrap ${customIconDataUrl ? '' : 'is-hidden'}">
                    <img id="link-dlg-custom-thumb" class="gn-link-custom-thumb" src="${escapeHtml(customIconDataUrl || '')}" alt="" />
                    <button type="button" id="link-dlg-clear-upload-btn" class="icon-btn gn-link-clear-upload" title="${tr('Remove custom icon', 'حذف آیکون دلخواه')}" aria-label="${tr('Remove custom icon', 'حذف آیکون دلخواه')}">
                      ${getIconSvg('close', 11)}
                    </button>
                  </div>
                </div>
              </div>

              <div class="gn-divider"></div>

              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Font Size', 'اندازه فونت')}</span>
                  <div class="gn-num-badge">
                    <input
                      type="number"
                      id="link-dlg-fontsize-num"
                      class="size-readout size-type-input"
                      min="8"
                      max="28"
                      step="1"
                      value="${fontSize}"
                      aria-label="${tr('Font size', 'اندازه فونت')}"
                    />
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input
                    id="link-dlg-fontsize"
                    type="range"
                    class="gn-range-slider"
                    min="8"
                    max="28"
                    step="1"
                    value="${fontSize}"
                    style="--slider-pct:${sliderPercent(fontSize, 8, 28)}%"
                  />
                </div>

                <div class="gn-link-split-row">
                  <div class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr('Weight', 'ضخامت')}</span>
                    <div class="sg-segmented gn-link-seg">
                      <button type="button" class="sg-seg-btn ${fontWeight === 'normal' ? 'is-active' : ''}" data-link-weight="normal">${tr('Regular', 'عادی')}</button>
                      <button type="button" class="sg-seg-btn ${fontWeight === 'bold' ? 'is-active' : ''}" data-link-weight="bold">${tr('Bold', 'ضخیم')}</button>
                    </div>
                  </div>
                  <div class="gn-link-field-col">
                    <span class="gn-link-field-label">${tr('Alignment', 'چیدمان')}</span>
                    <div class="sg-segmented gn-link-seg">
                      <button type="button" class="sg-seg-btn ${textAlign === 'left' ? 'is-active' : ''}" data-link-align="left">${tr('L', 'چپ')}</button>
                      <button type="button" class="sg-seg-btn ${textAlign === 'center' ? 'is-active' : ''}" data-link-align="center">${tr('C', 'وسط')}</button>
                      <button type="button" class="sg-seg-btn ${textAlign === 'right' ? 'is-active' : ''}" data-link-align="right">${tr('R', 'راست')}</button>
                    </div>
                  </div>
                </div>

                <div class="gn-section-header gn-link-text-color-row">
                  <span class="gn-section-label">${tr('Text Color', 'رنگ متن')}</span>
                  <div class="gn-size-header-controls">
                    <button
                      type="button"
                      id="link-dlg-text-auto"
                      class="size-pill gn-link-auto-pill ${!textColor ? 'active' : ''}"
                    >${tr('Auto', 'خودکار')}</button>
                    <div class="color-picker-wrapper" title="${tr('Custom text color', 'رنگ دلخواه متن')}">
                      <input
                        type="color"
                        id="link-dlg-text-color"
                        class="color-picker-input"
                        value="${parseHexColor(textColor || '') || '#ffffff'}"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div class="gn-divider"></div>

              <div class="gn-section">
                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Corner Radius', 'گردی گوشه‌ها')}</span>
                  <div class="gn-num-badge">
                    <input
                      type="number"
                      id="link-dlg-radius-num"
                      class="size-readout size-type-input"
                      min="0"
                      max="24"
                      step="1"
                      value="${cornerRadius}"
                      aria-label="${tr('Corner radius', 'گردی گوشه')}"
                    />
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input
                    id="link-dlg-radius"
                    type="range"
                    class="gn-range-slider"
                    min="0"
                    max="24"
                    step="1"
                    value="${cornerRadius}"
                    style="--slider-pct:${sliderPercent(cornerRadius, 0, 24)}%"
                  />
                </div>

                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Fill Strength', 'شدت پس‌زمینه')}</span>
                  <div class="gn-num-badge">
                    <input
                      type="number"
                      id="link-dlg-fillalpha-num"
                      class="size-readout size-type-input"
                      min="0"
                      max="100"
                      step="5"
                      value="${initialFillPct}"
                      aria-label="${tr('Fill strength', 'شدت پس‌زمینه')}"
                    />
                    <span class="gn-unit">%</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input
                    id="link-dlg-fillalpha"
                    type="range"
                    class="gn-range-slider"
                    min="0"
                    max="100"
                    step="5"
                    value="${initialFillPct}"
                    style="--slider-pct:${sliderPercent(initialFillPct, 0, 100)}%"
                  />
                </div>

                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Border Width', 'ضخامت کادر')}</span>
                  <div class="gn-num-badge">
                    <input
                      type="number"
                      id="link-dlg-borderw-num"
                      class="size-readout size-type-input"
                      min="0"
                      max="5"
                      step="0.5"
                      value="${borderWidth}"
                      aria-label="${tr('Border width', 'ضخامت کادر')}"
                    />
                    <span class="gn-unit">px</span>
                  </div>
                </div>
                <div class="gn-slider-wrap">
                  <input
                    id="link-dlg-borderw"
                    type="range"
                    class="gn-range-slider"
                    min="0"
                    max="5"
                    step="0.5"
                    value="${borderWidth}"
                    style="--slider-pct:${sliderPercent(borderWidth, 0, 5)}%"
                  />
                </div>

                <div class="gn-section-header">
                  <span class="gn-section-label">${tr('Border Style', 'نوع خط کادر')}</span>
                </div>
                <div class="gn-tile-grid cols-3">
                  ${([
                    { id: 'solid', icon: 'styleSolid', label: tr('Solid', 'ممتد') },
                    { id: 'dashed', icon: 'styleDashed', label: tr('Dashed', 'خط‌چین') },
                    { id: 'dotted', icon: 'styleDotted', label: tr('Dotted', 'نقطه‌چین') },
                  ] as const)
                    .map(
                      (bs) => `
                        <button
                          type="button"
                          class="gn-icon-tile is-compact ${borderStyle === bs.id ? 'active' : ''}"
                          data-link-bstyle="${bs.id}"
                        >
                          <span class="gn-tile-icon">${getIconSvg(bs.icon, 18)}</span>
                          <span class="gn-tile-label">${bs.label}</span>
                        </button>
                      `
                    )
                    .join('')}
                </div>

                <div class="gn-link-switch-row">
                  <div class="gn-link-switch-copy">
                    <span class="gn-section-label">${tr('Drop Shadow', 'سایه نرم دکمه')}</span>
                    <span class="gn-link-switch-hint">${tr('Subtle elevation under link card', 'ایجاد عمق و برجستگی ظریف زیر دکمه')}</span>
                  </div>
                  <label class="setting-switch" aria-label="${tr('Drop Shadow', 'سایه نرم دکمه')}">
                    <input type="checkbox" id="link-dlg-shadow-toggle" ${shadow ? 'checked' : ''} />
                    <span class="switch-slider"></span>
                  </label>
                </div>
              </div>
            </div>

            <div id="link-dlg-error" class="gn-link-error is-hidden" role="alert"></div>
          </div>

          <!-- Studio Footer -->
          <div class="gn-config-modal-footer">
            <button type="button" id="link-dlg-cancel" class="sg-secondary-btn">${tr('Cancel', 'انصراف')}</button>
            <button type="button" id="link-dlg-submit" class="sg-primary-btn">
              ${getIconSvg(options.isEdit ? 'check' : 'plus', 14)}
              <span>${options.isEdit ? tr('Save Link', 'ذخیره لینک') : tr('Add Link', 'افزودن لینک')}</span>
            </button>
          </div>
        </div>
      </div>
    `;

    const overlay = host.querySelector<HTMLElement>('#link-dialog-overlay');
    const card = host.querySelector<HTMLElement>('.gn-link-modal-card');
    const metaBadge = host.querySelector<HTMLElement>('#link-dlg-meta');
    const previewCanvas = host.querySelector<HTMLCanvasElement>('#link-dlg-preview');
    const basicPane = host.querySelector<HTMLElement>('#link-tab-basic');
    const advPane = host.querySelector<HTMLElement>('#link-tab-advanced');
    const pageRow = host.querySelector<HTMLElement>('#link-dlg-page-row');
    const urlRow = host.querySelector<HTMLElement>('#link-dlg-url-row');
    const pageInput = host.querySelector<HTMLInputElement>('#link-dlg-page');
    const urlInput = host.querySelector<HTMLInputElement>('#link-dlg-url');
    const labelInput = host.querySelector<HTMLInputElement>('#link-dlg-label');
    const subtitleInput = host.querySelector<HTMLInputElement>('#link-dlg-subtitle');
    const accentHexInput = host.querySelector<HTMLInputElement>('#link-dlg-accent-hex');
    const customColorInput = host.querySelector<HTMLInputElement>('#link-dlg-custom-color');
    const textAutoBtn = host.querySelector<HTMLButtonElement>('#link-dlg-text-auto');
    const textColorInput = host.querySelector<HTMLInputElement>('#link-dlg-text-color');
    const fontSizeSlider = host.querySelector<HTMLInputElement>('#link-dlg-fontsize');
    const fontSizeNum = host.querySelector<HTMLInputElement>('#link-dlg-fontsize-num');
    const radiusSlider = host.querySelector<HTMLInputElement>('#link-dlg-radius');
    const radiusNum = host.querySelector<HTMLInputElement>('#link-dlg-radius-num');
    const fillAlphaSlider = host.querySelector<HTMLInputElement>('#link-dlg-fillalpha');
    const fillAlphaNum = host.querySelector<HTMLInputElement>('#link-dlg-fillalpha-num');
    const borderWSlider = host.querySelector<HTMLInputElement>('#link-dlg-borderw');
    const borderWNum = host.querySelector<HTMLInputElement>('#link-dlg-borderw-num');
    const shadowToggle = host.querySelector<HTMLInputElement>('#link-dlg-shadow-toggle');
    const iconFileInput = host.querySelector<HTMLInputElement>('#link-dlg-icon-file');
    const uploadIconBtn = host.querySelector<HTMLButtonElement>('#link-dlg-upload-icon-btn');
    const customThumbWrap = host.querySelector<HTMLElement>('#link-dlg-custom-thumb-wrap');
    const customThumbImg = host.querySelector<HTMLImageElement>('#link-dlg-custom-thumb');
    const clearUploadBtn = host.querySelector<HTMLButtonElement>('#link-dlg-clear-upload-btn');
    const errorBox = host.querySelector<HTMLElement>('#link-dlg-error');

    const switchModalTab = (tab: 'basic' | 'advanced') => {
      activeSectionTab = tab;
      host.querySelectorAll<HTMLButtonElement>('[data-link-modal-tab]').forEach((b) => {
        const active = b.dataset.linkModalTab === tab;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      basicPane?.classList.toggle('is-hidden', tab !== 'basic');
      advPane?.classList.toggle('is-hidden', tab !== 'advanced');
      const bodyEl = host.querySelector<HTMLElement>('.gn-link-modal-body');
      if (bodyEl) bodyEl.scrollTop = 0;
    };

    const syncSliderControl = (
      slider: HTMLInputElement | null,
      num: HTMLInputElement | null,
      val: number,
      min: number,
      max: number
    ) => {
      if (slider) {
        slider.value = String(val);
        slider.style.setProperty('--slider-pct', `${sliderPercent(val, min, max)}%`);
      }
      if (num && document.activeElement !== num) {
        num.value = String(val);
      }
    };

    const syncColorUI = (hex: string) => {
      card?.style.setProperty('--link-preview-accent', hex);
      if (customColorInput) customColorInput.value = hex;
      if (accentHexInput && document.activeElement !== accentHexInput) accentHexInput.value = hex;
      host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((b) => {
        b.classList.toggle('active', b.dataset.linkColor?.toLowerCase() === hex.toLowerCase());
      });
    };

    const updatePreviewAndMeta = () => {
      const pageNum = Math.max(1, Math.min(pageCount, parseInt(pageInput?.value || '1', 10) || 1));
      if (metaBadge) {
        const destStr = targetType === 'page'
          ? tr(`Page ${pageNum}`, `صفحه ${pageNum}`)
          : tr('URL', 'لینک وب');
        metaBadge.textContent = `${destStr} · ${styleDisplayName(style)}`;
      }

      if (!previewCanvas) return;
      const ctx = previewCanvas.getContext?.('2d');
      if (!ctx) return;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = 356;
      const cssH = 76;
      if (previewCanvas.width !== cssW * dpr || previewCanvas.height !== cssH * dpr) {
        previewCanvas.width = cssW * dpr;
        previewCanvas.height = cssH * dpr;
      }
      ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);

      const previewUrl = normalizeLinkUrl(urlInput?.value || '') || 'https://example.com';
      const rawLabel = (labelInput?.value || '').trim();
      const rawSub = (subtitleInput?.value || '').trim();
      const effectiveLabel =
        rawLabel || defaultLinkLabel(targetType, targetType === 'page' ? pageNum - 1 : undefined, previewUrl);

      const longest = rawSub.length > effectiveLabel.length ? rawSub : effectiveLabel;
      const boxW = Math.min(324, Math.max(168, Math.round(longest.length * fontSize * 0.65 + 52)));
      const boxH = rawSub ? Math.max(46, Math.round(fontSize * 3.25)) : Math.max(28, Math.round(fontSize * 2.3));
      const finalH = Math.min(cssH - 10, boxH);
      const box = {
        x: Math.round((cssW - boxW) * 0.5),
        y: Math.round((cssH - finalH) * 0.5),
        width: boxW,
        height: finalH,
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
        customIconEmoji,
        customIconDataUrl,
        shadow,
        box,
      });

      linkTool.renderToCanvas(ctx, previewAnn, dpr, style === 'invisible');
    };

    const showErr = (msg: string) => {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.classList.remove('is-hidden');
    };

    const clearErr = () => {
      errorBox?.classList.add('is-hidden');
    };

    // Modal tab switching
    host.querySelectorAll<HTMLButtonElement>('[data-link-modal-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkModalTab === 'advanced' ? 'advanced' : 'basic';
        switchModalTab(next);
      });
    });

    // Destination type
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
        pageRow?.classList.toggle('is-hidden', targetType !== 'page');
        urlRow?.classList.toggle('is-hidden', targetType !== 'url');
        updatePreviewAndMeta();
        if (targetType === 'page') pageInput?.focus();
        else urlInput?.focus();
      });
    });

    // Page scroll anchor
    host.querySelectorAll<HTMLButtonElement>('[data-link-offset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.linkOffset;
        targetOffsetYRatio = k === 'middle' ? 0.5 : k === 'bottom' ? 0.85 : 0;
        host.querySelectorAll<HTMLButtonElement>('[data-link-offset]').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
      });
    });

    // Style preset tiles
    host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkStyle as LinkVisualStyle;
        if (!LINK_STYLES.includes(next)) return;
        style = next;
        fillOpacity = defaultFillOpacityForStyle(style);
        borderWidth = defaultBorderWidthForStyle(style);
        syncSliderControl(fillAlphaSlider, fillAlphaNum, Math.round(fillOpacity * 100), 0, 100);
        syncSliderControl(borderWSlider, borderWNum, borderWidth, 0, 5);
        host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((b) => {
          b.classList.toggle('active', b.dataset.linkStyle === style);
        });
        updatePreviewAndMeta();
      });
    });

    // Accent color swatches + picker + hex input
    host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.linkColor;
        if (!c) return;
        color = c;
        syncColorUI(c);
        updatePreviewAndMeta();
      });
    });

    customColorInput?.addEventListener('input', () => {
      color = customColorInput.value;
      syncColorUI(color);
      updatePreviewAndMeta();
    });

    accentHexInput?.addEventListener('input', () => {
      const parsed = parseHexColor(accentHexInput.value);
      if (!parsed) return;
      color = parsed;
      syncColorUI(parsed);
      updatePreviewAndMeta();
    });

    // Text color picker + Auto pill
    textColorInput?.addEventListener('input', () => {
      textColor = textColorInput.value;
      textAutoBtn?.classList.remove('active');
      updatePreviewAndMeta();
    });

    textAutoBtn?.addEventListener('click', () => {
      textColor = undefined;
      textAutoBtn.classList.add('active');
      updatePreviewAndMeta();
    });

    const syncIconSelectionUI = () => {
      host.querySelectorAll<HTMLButtonElement>('[data-link-icon]').forEach((b) => {
        b.classList.toggle('active', b.dataset.linkIcon === icon);
      });
      uploadIconBtn?.classList.toggle('active', icon === 'custom' && Boolean(customIconDataUrl));
      if (customThumbWrap) {
        customThumbWrap.classList.toggle('is-hidden', !customIconDataUrl);
      }
      if (customThumbImg && customIconDataUrl) {
        customThumbImg.src = customIconDataUrl;
      }
    };

    host.querySelector('#link-dlg-more-icons')?.addEventListener('click', () => {
      switchModalTab('advanced');
    });

    // Icon picker & position
    host.querySelectorAll<HTMLButtonElement>('[data-link-icon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkIcon as Exclude<LinkIconType, 'custom'>;
        if (!LINK_ICONS.includes(next)) return;
        icon = next;
        customIconEmoji = undefined;
        syncIconSelectionUI();
        updatePreviewAndMeta();
      });
    });

    uploadIconBtn?.addEventListener('click', () => {
      iconFileInput?.click();
    });

    iconFileInput?.addEventListener('change', () => {
      const file = iconFileInput.files?.[0];
      if (!file) return;
      void encodeCustomIconFile(file).then((encoded) => {
        if (!encoded) {
          showErr(tr('Could not load image (max 2MB PNG/SVG/WebP).', 'فایل تصویر معتبر نیست (حداکثر ۲ مگابایت PNG/SVG).'));
          return;
        }
        clearErr();
        icon = 'custom';
        customIconDataUrl = encoded;
        customIconEmoji = undefined;
        syncIconSelectionUI();
        updatePreviewAndMeta();
        // Re-render once decoded in case Image.onload finishes asynchronously
        window.setTimeout(updatePreviewAndMeta, 60);
      });
      iconFileInput.value = '';
    });

    clearUploadBtn?.addEventListener('click', () => {
      customIconDataUrl = undefined;
      if (icon === 'custom' && !customIconEmoji) {
        icon = 'auto';
      }
      syncIconSelectionUI();
      updatePreviewAndMeta();
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-icon-pos]').forEach((btn) => {
      btn.addEventListener('click', () => {
        iconPosition = btn.dataset.linkIconPos === 'right' ? 'right' : 'left';
        host.querySelectorAll<HTMLButtonElement>('[data-link-icon-pos]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkIconPos === iconPosition);
        });
        updatePreviewAndMeta();
      });
    });

    // Weight, align, border style
    host.querySelectorAll<HTMLButtonElement>('[data-link-weight]').forEach((btn) => {
      btn.addEventListener('click', () => {
        fontWeight = btn.dataset.linkWeight === 'normal' ? 'normal' : 'bold';
        host.querySelectorAll<HTMLButtonElement>('[data-link-weight]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkWeight === fontWeight);
        });
        updatePreviewAndMeta();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-align]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.linkAlign;
        textAlign = val === 'center' || val === 'right' ? val : 'left';
        host.querySelectorAll<HTMLButtonElement>('[data-link-align]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkAlign === textAlign);
        });
        updatePreviewAndMeta();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-bstyle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.linkBstyle;
        borderStyle = val === 'dashed' || val === 'dotted' ? val : 'solid';
        host.querySelectorAll<HTMLButtonElement>('[data-link-bstyle]').forEach((b) => {
          b.classList.toggle('active', b.dataset.linkBstyle === borderStyle);
        });
        updatePreviewAndMeta();
      });
    });

    // Bidirectional sliders + number badges
    const setFontSize = (raw: number) => {
      fontSize = Math.max(8, Math.min(28, Math.round(raw) || 11));
      syncSliderControl(fontSizeSlider, fontSizeNum, fontSize, 8, 28);
      updatePreviewAndMeta();
    };
    fontSizeSlider?.addEventListener('input', () => setFontSize(parseFloat(fontSizeSlider.value)));
    fontSizeNum?.addEventListener('input', () => {
      const v = parseFloat(fontSizeNum.value);
      if (Number.isFinite(v) && v >= 8) setFontSize(v);
    });

    const setRadius = (raw: number) => {
      cornerRadius = Math.max(0, Math.min(24, Math.round(raw) || 0));
      syncSliderControl(radiusSlider, radiusNum, cornerRadius, 0, 24);
      updatePreviewAndMeta();
    };
    radiusSlider?.addEventListener('input', () => setRadius(parseFloat(radiusSlider.value)));
    radiusNum?.addEventListener('input', () => {
      const v = parseFloat(radiusNum.value);
      if (Number.isFinite(v)) setRadius(v);
    });

    const setFillPct = (raw: number) => {
      const pct = Math.max(0, Math.min(100, Math.round(raw) || 0));
      fillOpacity = pct / 100;
      syncSliderControl(fillAlphaSlider, fillAlphaNum, pct, 0, 100);
      updatePreviewAndMeta();
    };
    fillAlphaSlider?.addEventListener('input', () => setFillPct(parseFloat(fillAlphaSlider.value)));
    fillAlphaNum?.addEventListener('input', () => {
      const v = parseFloat(fillAlphaNum.value);
      if (Number.isFinite(v)) setFillPct(v);
    });

    const setBorderW = (raw: number) => {
      borderWidth = Math.max(0, Math.min(5, Math.round(raw * 2) / 2 || 0));
      syncSliderControl(borderWSlider, borderWNum, borderWidth, 0, 5);
      updatePreviewAndMeta();
    };
    borderWSlider?.addEventListener('input', () => setBorderW(parseFloat(borderWSlider.value)));
    borderWNum?.addEventListener('input', () => {
      const v = parseFloat(borderWNum.value);
      if (Number.isFinite(v)) setBorderW(v);
    });

    shadowToggle?.addEventListener('change', () => {
      shadow = shadowToggle.checked;
      updatePreviewAndMeta();
    });

    pageInput?.addEventListener('input', updatePreviewAndMeta);
    urlInput?.addEventListener('input', updatePreviewAndMeta);
    labelInput?.addEventListener('input', updatePreviewAndMeta);
    subtitleInput?.addEventListener('input', updatePreviewAndMeta);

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
      customIconEmoji: icon === 'custom' && !customIconDataUrl ? customIconEmoji : undefined,
      customIconDataUrl: icon === 'custom' ? customIconDataUrl : undefined,
      shadow,
    });

    const trySubmit = () => {
      clearErr();
      const rawLabel = (labelInput?.value || '').trim();
      if (targetType === 'page') {
        const num = parseInt((pageInput?.value || '').trim(), 10);
        if (!Number.isFinite(num) || num < 1 || num > pageCount) {
          if (activeSectionTab !== 'basic') switchModalTab('basic');
          showErr(tr(`Enter a valid page number between 1 and ${pageCount}.`, `شماره صفحه باید بین ۱ تا ${pageCount} باشد.`));
          pageInput?.focus();
          return;
        }
        const targetPageIndex = num - 1;
        const label = rawLabel || defaultLinkLabel('page', targetPageIndex);
        closeAndResolve({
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
        if (activeSectionTab !== 'basic') switchModalTab('basic');
        showErr(tr('Enter a valid URL (e.g. https://example.com).', 'یک آدرس اینترنتی معتبر وارد کنید (مثلاً https://example.com).'));
        urlInput?.focus();
        return;
      }
      const label = rawLabel || defaultLinkLabel('url', undefined, normalized);
      closeAndResolve({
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
        closeAndResolve(null, true);
      } else if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') {
        e.preventDefault();
        e.stopPropagation();
        trySubmit();
      }
    };
    window.addEventListener('keydown', onKey, true);

    overlay?.addEventListener('click', (e) => {
      if (e.target === overlay) closeAndResolve(null, true);
    });
    host.querySelector('#link-dlg-close')?.addEventListener('click', () => closeAndResolve(null, true));
    host.querySelector('#link-dlg-cancel')?.addEventListener('click', () => closeAndResolve(null, true));
    host.querySelector('#link-dlg-submit')?.addEventListener('click', trySubmit);

    updatePreviewAndMeta();

    setTimeout(() => {
      if (targetType === 'url') urlInput?.focus();
      else pageInput?.focus();
    }, 10);
  });
}
