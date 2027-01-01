/**
 * Appearance application - the single owner of the document-level presentation
 * state (theme, accent hue, density, language direction and page chrome).
 *
 * Every control that changes appearance routes through `applyAppearance` so the
 * classes stay consistent. Assigning `body.className` directly from individual
 * components used to drop whichever flags that component did not know about.
 */

import { getHexRelativeLuminance } from '../utils/icons';
import { store } from '../core/store';
import {
  AppSettings,
  ThemeMode,
  UI_THEMES,
  UIThemeId,
  isUIThemeId,
  NeoBrutalistPaletteId,
  isNeoBrutalistPaletteId,
} from '../core/types';
import { applyReadingTintBodyClasses, resolveActiveReadingTint } from '../core/reading-tint';

export const DEFAULT_ACCENT = '#6366f1';

export interface UIThemeDefinition {
  id: UIThemeId;
  nameEn: string;
  nameFa: string;
  captionEn: string;
  captionFa: string;
}

/**
 * Registry of all selectable UI visual styles. Adding a future theme only
 * requires registering its metadata here + adding a scoped theme stylesheet.
 */
export const UI_THEME_REGISTRY: readonly UIThemeDefinition[] = [
  {
    id: 'default',
    nameEn: 'Default Studio',
    nameFa: 'استودیو پیش‌فرض',
    captionEn: 'Minimal obsidian & crisp daylight paper',
    captionFa: 'مینیمال مدرن با تاریک عمیق و روشن کاغذی',
  },
  {
    id: 'neo-brutalist',
    nameEn: 'Neo-Brutalist',
    nameFa: 'نئوبروتالیست',
    captionEn: 'Bold ink frames, hard shadows & vivid color blocks',
    captionFa: 'قاب‌های ضخیم جوهری، سایه‌های تخت و بلوک‌های رنگی',
  },
  {
    id: 'noir',
    nameEn: 'NOIR',
    nameFa: 'نوآر',
    captionEn: 'Silver light, deep shadows & film grain',
    captionFa: 'نور نقره‌ای، سایه‌های عمیق و بافت فیلم',
  },
] as const;

export function noirAccent(mode: 'dark' | 'light'): string {
  return mode === 'dark' ? '#ecebe6' : '#191919';
}

export interface NeoBrutalistPaletteDefinition {
  id: NeoBrutalistPaletteId;
  nameEn: string;
  nameFa: string;
  captionEn: string;
  captionFa: string;
  /** 4-color swatch preview [backdrop, card, accentShadow, tileHighlight] for Light & Dark */
  swatchesLight: readonly [string, string, string, string];
  swatchesDark: readonly [string, string, string, string];
}

export const NEO_BRUTALIST_PALETTE_REGISTRY: readonly NeoBrutalistPaletteDefinition[] = [
  {
    id: 'classic',
    nameEn: 'Classic Brut',
    nameFa: 'بروتال کلاسیک',
    captionEn: 'Slate dots · Amber & acid-lime plates',
    captionFa: 'آبی نقطه‌دار · سایه نارنجی و لیموئی',
    swatchesLight: ['#4E7D9E', '#F2EFE6', '#E0861E', '#F0D926'],
    swatchesDark: ['#244F6F', '#515A6D', '#C8F228', '#60E0F8'],
  },
  {
    id: 'matcha',
    nameEn: 'Matcha Tangerine',
    nameFa: 'ماچا نارنگی',
    captionEn: 'Botanical sage · Warm tangerine punch',
    captionFa: 'سبز مریم‌گلی · سایه نارنگی پرانرژی',
    swatchesLight: ['#517A66', '#F6F2E7', '#EE5D2C', '#FFD43B'],
    swatchesDark: ['#1E4740', '#45514D', '#FF7B33', '#83F29D'],
  },
  {
    id: 'carbon',
    nameEn: 'Carbon Slate',
    nameFa: 'کربن تیره',
    captionEn: 'Deep matte graphite · Smoked teal plates',
    captionFa: 'گرافیت تیره مات · سایه فیروزه‌ای دودی',
    swatchesLight: ['#444B59', '#ECEEF2', '#3D98A8', '#E8C547'],
    swatchesDark: ['#15181F', '#20242E', '#52B8C8', '#E8C547'],
  },
  {
    id: 'cobalt',
    nameEn: 'Blueprint Gold',
    nameFa: 'آبی نقشه',
    captionEn: 'Drafting cobalt · Signal yellow plates',
    captionFa: 'آبی مهندسی · سایه زرد سیگنالی',
    swatchesLight: ['#38619B', '#F5F3EC', '#F2C811', '#5EA8FF'],
    swatchesDark: ['#1A355E', '#414F68', '#FFE033', '#63C5FF'],
  },
  {
    id: 'paper',
    nameEn: 'Swiss Ink',
    nameFa: 'جوهر سوئیسی',
    captionEn: 'Architectural mono · High-contrast ink',
    captionFa: 'معماری تک‌رنگ · کنتراست جوهری خالص',
    swatchesLight: ['#B6BBC4', '#FAF8F3', '#181A20', '#F5D62E'],
    swatchesDark: ['#242830', '#444A58', '#E8ECF4', '#F7DE3A'],
  },
  {
    id: 'custom',
    nameEn: 'Custom Accent',
    nameFa: 'رنگ شاخص دلخواه',
    captionEn: 'Driven by your Accent Brand Color',
    captionFa: 'هماهنگ با رنگ شاخص انتخابی شما',
    swatchesLight: ['#527996', '#F4F1E8', 'var(--accent)', '#F0D926'],
    swatchesDark: ['#274B66', '#4B5466', 'var(--accent)', '#60E0F8'],
  },
] as const;

export function resolveUITheme(uiTheme?: UIThemeId | string): UIThemeId {
  return isUIThemeId(uiTheme) ? uiTheme : 'default';
}

export function resolveNeoBrutalistPalette(palette?: NeoBrutalistPaletteId | string): NeoBrutalistPaletteId {
  return isNeoBrutalistPaletteId(palette) ? palette : 'classic';
}

let systemMediaListenerAttached = false;

/**
 * Resolves `'system'` to the active OS color scheme (`'dark'` or `'light'`),
 * or returns explicit `'dark'` / `'light'` directly.
 */
export function resolveEffectiveTheme(theme: ThemeMode): 'dark' | 'light' {
  if (theme === 'dark' || theme === 'light') return theme;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

/** Body classes owned by `applyAppearance`; anything else on body is preserved. */
const OWNED_CLASSES = [
  'theme-dark',
  'theme-light',
  ...UI_THEMES.map((id) => `ui-theme-${id}`),
  'density-compact',
  'number-font-app',
  'no-page-shadows',
  'focus-mode',
  'fullscreen-autohide'
];

export interface AppearanceOverrides {
  focusMode?: boolean;
}

/**
 * Reflects the saved settings onto <html> and <body>.
 *
 * The accent is set on the document element as an inline custom property. The
 * theme blocks in tokens.css intentionally never declare `--accent`, so this
 * override cascades into the whole document and all accent-derived tokens
 * (hover, subtle, glow, border, gradient) recompute from it.
 */
function applyAppearance(settings: AppSettings, overrides: AppearanceOverrides = {}): void {
  const root = document.documentElement;
  const body = document.body;
  const effectiveTheme = resolveEffectiveTheme(settings.theme);
  const uiTheme = resolveUITheme(settings.uiTheme);
  const nbPalette = resolveNeoBrutalistPalette(settings.neoBrutalistPalette);

  const accent = uiTheme === 'noir'
    ? settings.noirAccent || noirAccent(effectiveTheme)
    : settings.accentColor || DEFAULT_ACCENT;
  root.style.setProperty('--accent', accent);
  if (uiTheme === 'noir') {
    root.style.setProperty('--noir-on-accent', (getHexRelativeLuminance(accent) ?? 0) > 0.18 ? '#000' : '#fff');
  } else {
    root.style.removeProperty('--noir-on-accent');
  }

  root.setAttribute('dir', settings.language === 'fa' ? 'rtl' : 'ltr');
  root.setAttribute('lang', settings.language);
  root.setAttribute('data-ui-theme', uiTheme);
  if (uiTheme === 'neo-brutalist') {
    root.setAttribute('data-nb-palette', nbPalette);
  } else {
    root.removeAttribute('data-nb-palette');
  }

  body.classList.remove(...OWNED_CLASSES);
  body.classList.add(`theme-${effectiveTheme}`, `ui-theme-${uiTheme}`);
  if (settings.uiDensity === 'compact') body.classList.add('density-compact');
  if (settings.numberFont === 'app') body.classList.add('number-font-app');
  if (!settings.showPageShadows) body.classList.add('no-page-shadows');
  if (overrides.focusMode) body.classList.add('focus-mode');
  if (settings.autoHideHeaderInFullscreen !== false) {
    body.classList.add('fullscreen-autohide');
  } else {
    body.classList.remove('header-peek');
  }
  applyReadingTintBodyClasses(resolveActiveReadingTint(settings.readingTint, settings.invertDocumentOled));
}

/**
 * Reflects the store onto the document once, then on every store change
 * and OS dark/light mode change when `theme === 'system'`.
 */
export function initAppearanceSync(): void {
  const sync = () => applyAppearance(store.appSettings, { focusMode: store.focusMode });
  sync();
  store.subscribe(sync);

  if (!systemMediaListenerAttached && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    systemMediaListenerAttached = true;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (store.appSettings.theme === 'system') {
        sync();
        store.notify();
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onSystemChange);
    } else if (typeof (mql as MediaQueryList).addListener === 'function') {
      (mql as MediaQueryList).addListener(onSystemChange);
    }
  }
}
