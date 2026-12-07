import { describe, it, expect, afterEach } from 'vitest';
import { store } from '../src/core/store';
import { resolveEffectiveTheme } from '../src/ui/theme';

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
});
