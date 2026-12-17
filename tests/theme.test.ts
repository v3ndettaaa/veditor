import { describe, it, expect, afterEach } from 'vitest';
import { store } from '../src/core/store';
import { resolveEffectiveTheme, initAppearanceSync } from '../src/ui/theme';

describe('Automatic / System theme support', () => {
  const g = globalThis as unknown as { window?: any };
  const prevWindow = g.window;

  afterEach(() => {
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
    store.resetSettingsToDefault();
  });

  it('defaults appSettings.theme to system and keeps system on resetSettingsToDefault()', () => {
    store.resetSettingsToDefault();
    expect(store.appSettings.theme).toBe('system');

    store.updateAppSettings({ theme: 'light' });
    expect(store.appSettings.theme).toBe('light');

    store.resetSettingsToDefault();
    expect(store.appSettings.theme).toBe('system');
  });

  it('resolves system theme dynamically against OS prefers-color-scheme', () => {
    expect(resolveEffectiveTheme('dark')).toBe('dark');
    expect(resolveEffectiveTheme('light')).toBe('light');

    g.window = {
      matchMedia: (query: string) => ({
        matches: query.includes('dark'),
      }),
    };
    expect(resolveEffectiveTheme('system')).toBe('dark');

    g.window = {
      matchMedia: () => ({
        matches: false,
      }),
    };
    expect(resolveEffectiveTheme('system')).toBe('light');
  });

  it('defaults numberFont to mono and syncs body.number-font-app when toggled to app', () => {
    store.resetSettingsToDefault();
    expect(store.appSettings.numberFont).toBe('mono');

    if (typeof document !== 'undefined' && document.body) {
      initAppearanceSync();
      expect(document.body.classList.contains('number-font-app')).toBe(false);

      store.updateAppSettings({ numberFont: 'app' });
      expect(document.body.classList.contains('number-font-app')).toBe(true);

      store.resetSettingsToDefault();
      expect(document.body.classList.contains('number-font-app')).toBe(false);
    }
  });
});
