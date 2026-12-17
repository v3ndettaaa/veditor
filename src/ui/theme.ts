/**
 * Appearance application - the single owner of the document-level presentation
 * state (theme, accent hue, density, language direction and page chrome).
 *
 * Every control that changes appearance routes through `applyAppearance` so the
 * classes stay consistent. Assigning `body.className` directly from individual
 * components used to drop whichever flags that component did not know about.
 */

import { store } from '../core/store';
import { AppSettings, ThemeMode } from '../core/types';
import { applyReadingTintBodyClasses, resolveActiveReadingTint } from '../core/reading-tint';

export const DEFAULT_ACCENT = '#6366f1';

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

  root.style.setProperty('--accent', settings.accentColor || DEFAULT_ACCENT);

  root.setAttribute('dir', settings.language === 'fa' ? 'rtl' : 'ltr');
  root.setAttribute('lang', settings.language);

  body.classList.remove(...OWNED_CLASSES);
  body.classList.add(`theme-${effectiveTheme}`);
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

/**
 * One-shot variant for surfaces that never mutate settings, such as the browser
 * action popup. The popup shares an origin with the editor, so the store has
 * already restored the same persisted theme and accent from localStorage.
 */
export function applySavedAppearance(): void {
  applyAppearance(store.appSettings);
}
