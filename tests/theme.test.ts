import { describe, it, expect, afterEach } from 'vitest';
import { store } from '../src/core/store';
import {
  resolveEffectiveTheme,
  resolveUITheme,
  resolveNeoBrutalistPalette,
  UI_THEME_REGISTRY,
  NEO_BRUTALIST_PALETTE_REGISTRY,
  initAppearanceSync,
} from '../src/ui/theme';
import { isUIThemeId, isNeoBrutalistPaletteId } from '../src/core/types';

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

  it('defaults uiTheme to default and neoBrutalistPalette to classic, validates values, and resets cleanly', () => {
    store.resetSettingsToDefault();
    expect(store.appSettings.uiTheme).toBe('default');
    expect(store.appSettings.neoBrutalistPalette).toBe('classic');
    expect(UI_THEME_REGISTRY.map((d) => d.id)).toEqual(['default', 'neo-brutalist', 'noir']);
    expect(NEO_BRUTALIST_PALETTE_REGISTRY.length).toBe(6);

    expect(isUIThemeId('neo-brutalist')).toBe(true);
    expect(isUIThemeId('unknown-style')).toBe(false);
    expect(resolveUITheme('unknown-style')).toBe('default');
    expect(isNeoBrutalistPaletteId('matcha')).toBe(true);
    expect(isNeoBrutalistPaletteId('nope')).toBe(false);
    expect(resolveNeoBrutalistPalette('nope')).toBe('classic');

    store.updateAppSettings({ uiTheme: 'neo-brutalist', neoBrutalistPalette: 'carbon' });
    expect(store.appSettings.uiTheme).toBe('neo-brutalist');
    expect(store.appSettings.neoBrutalistPalette).toBe('carbon');

    // Removed or invalid palette IDs safely fall back to defaults
    expect(isNeoBrutalistPaletteId('bubblegum')).toBe(false);
    expect(resolveNeoBrutalistPalette('bubblegum')).toBe('classic');
    store.updateAppSettings({ uiTheme: 'bogus' as any, neoBrutalistPalette: 'bogus' as any });
    expect(store.appSettings.uiTheme).toBe('default');
    expect(store.appSettings.neoBrutalistPalette).toBe('classic');

    store.updateAppSettings({ uiTheme: 'neo-brutalist', neoBrutalistPalette: 'cobalt' });
    store.resetSettingsToDefault();
    expect(store.appSettings.uiTheme).toBe('default');
    expect(store.appSettings.neoBrutalistPalette).toBe('classic');
  });
});
