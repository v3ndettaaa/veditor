import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  SETTINGS_SEARCH_CATALOG,
  countMatchesByTab,
  highlightSearchMatch,
  normalizeSearchText,
  searchSettings,
} from '../src/ui/components/settings-search';
import { DEFAULT_SHORTCUTS } from '../src/input/shortcuts';

describe('Settings Search Engine', () => {
  it('supports bilingual English & Persian queries across tabs regardless of active UI language', () => {
    expect(searchSettings('dark', 'en')[0]?.item.id).toBe('theme');
    expect(searchSettings('دارک', 'fa')[0]?.item.id).toBe('theme');
    expect(searchSettings('dark', 'fa')[0]?.item.id).toBe('theme');

    expect(searchSettings('تم سیستم', 'fa').some((r) => r.item.id === 'theme')).toBe(true);
    expect(searchSettings('NOIR', 'en')[0]?.item.id).toBe('ui-theme');
    expect(searchSettings('نوار', 'fa')[0]?.item.id).toBe('toolbar-edge-bar');
    expect(searchSettings('نوآر', 'fa')[0]?.item.id).toBe('ui-theme');
    expect(searchSettings('neo-brutalist', 'en')[0]?.item.id).toBe('ui-theme');
    expect(searchSettings('نئوبروتالیست', 'fa').some((r) => r.item.id === 'ui-theme')).toBe(true);
    expect(searchSettings('matcha', 'en').some((r) => r.item.id === 'neo-brutalist-palette')).toBe(true);
    expect(searchSettings('پالت', 'fa').some((r) => r.item.id === 'neo-brutalist-palette')).toBe(true);
    expect(searchSettings('dpi', 'en').some((r) => r.item.id === 'render-dpi')).toBe(true);
    expect(searchSettings('فشار قلم', 'fa').some((r) => r.item.id === 'pressure-sensitivity')).toBe(true);
    expect(searchSettings('palm', 'en').some((r) => r.item.id === 'palm-rejection')).toBe(true);
    expect(searchSettings('پاک‌کن', 'fa').some((r) => r.item.id === 'inverted-eraser')).toBe(true);
    expect(searchSettings('reset preferences', 'en').some((r) => r.item.id === 'reset-preferences')).toBe(true);
  });

  it('normalizes Arabic/Persian characters and ZWNJ transparently', () => {
    expect(normalizeSearchText('پاک‌کن كلاسیک ي')).toBe('پاک کن کلاسیک ی');
    // Searching without ZWNJ matches entries authored with ZWNJ and vice versa
    const withZwnj = searchSettings('پاک‌کن', 'fa').map((r) => r.item.id);
    const withSpace = searchSettings('پاک کن', 'fa').map((r) => r.item.id);
    const joined = searchSettings('پاککن', 'fa').map((r) => r.item.id);
    expect(withZwnj).toContain('inverted-eraser');
    expect(withSpace).toContain('inverted-eraser');
    expect(joined).toContain('inverted-eraser');
  });

  it('indexes dynamic keyboard shortcuts by position, keycap, and active tool', () => {
    const resByKey = searchSettings('1', 'en', DEFAULT_SHORTCUTS, [
      { id: 'select', tool: 'select', visible: true },
      { id: 'pen', tool: 'pen', visible: true },
    ]);
    expect(resByKey.some((r) => r.item.shortcutAction === 'tool1')).toBe(true);

    const resByTool = searchSettings('pen', 'en', DEFAULT_SHORTCUTS, [
      { id: 'select', tool: 'select', visible: true },
      { id: 'pen', tool: 'pen', visible: true },
    ]);
    expect(resByTool.some((r) => r.item.shortcutAction === 'tool2')).toBe(true);
  });

  it('counts matches per tab accurately', () => {
    const results = searchSettings('fullscreen', 'en');
    const counts = countMatchesByTab(results);
    expect(counts.appearance).toBeGreaterThanOrEqual(1);
    expect(counts.viewer).toBeGreaterThanOrEqual(1);
  });

  it('escapes HTML safely and wraps matched tokens in highlight marks', () => {
    const escaped = highlightSearchMatch('<script>alert("xss")</script> Dark Theme', 'dark');
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('&lt;script&gt;');
    expect(escaped).toContain('<mark class="sg-search-hl">Dark</mark>');

    const faHighlighted = highlightSearchMatch('پوسته و نورپردازی', 'پوسته');
    expect(faHighlighted).toBe('<mark class="sg-search-hl">پوسته</mark> و نورپردازی');
  });

  it('every catalog setting id maps to an existing data-setting-key anchor in settings-templates.ts', () => {
    const tplPath = path.resolve(process.cwd(), 'src/ui/components/settings-templates.ts');
    const source = fs.readFileSync(tplPath, 'utf8');
    const anchorIds = new Set<string>();
    const reAttr = /data-setting-key="([^"]+)"/g;
    const reSwitch = /settingKey:\s*'([^']+)'/g;
    let m: RegExpExecArray | null;
    while ((m = reAttr.exec(source)) !== null) anchorIds.add(m[1]);
    while ((m = reSwitch.exec(source)) !== null) anchorIds.add(m[1]);

    const missing = SETTINGS_SEARCH_CATALOG.filter((item) => !anchorIds.has(item.id)).map((i) => i.id);
    expect(missing).toEqual([]);
  });
});
