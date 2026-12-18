import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bidiIsolate, containsRtl } from '../src/utils/bidi';
import { preloadBundledPersianFonts, resolveAnnotationFontCss } from '../src/core/fonts';

describe('BiDi isolation and bundled Vazirmatn font fallback', () => {
  it('detects RTL scripts and isolates filenames without double-wrapping', () => {
    expect(containsRtl('خیلی سبز.pdf')).toBe(true);
    expect(containsRtl('notes.pdf')).toBe(false);
    expect(containsRtl('')).toBe(false);

    const isolatedFa = bidiIsolate('خیلی سبز.pdf');
    expect(isolatedFa).toBe('\u2068خیلی سبز.pdf\u2069');
    expect(bidiIsolate(isolatedFa)).toBe(isolatedFa);

    const isolatedEn = bidiIsolate('chapter-1.pdf');
    expect(isolatedEn).toBe('\u2068chapter-1.pdf\u2069');
    expect(bidiIsolate('')).toBe('');
  });

  it('includes bundled Vazirmatn across English UI and Canvas font tokens', () => {
    expect(resolveAnnotationFontCss('Manrope')).toContain('"Vazirmatn"');
    expect(resolveAnnotationFontCss('Plus Jakarta Sans')).toContain('"Vazirmatn"');
    expect(resolveAnnotationFontCss('JetBrains Mono')).toContain('"Vazirmatn"');

    const tokensCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/tokens.css'), 'utf8');
    expect(tokensCss).toMatch(/--font-en:\s*[^;]*Vazirmatn/);
    expect(tokensCss).toMatch(/--font-display-en:\s*[^;]*Vazirmatn/);
    expect(tokensCss).toMatch(/--font-editorial-en:\s*[^;]*Vazirmatn/);
    expect(tokensCss).toMatch(/--font-mono:\s*[^;]*Vazirmatn/);

    const rtlCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/rtl.css'), 'utf8');
    expect(rtlCss).toContain('.doc-tab-title:dir(rtl)');
    expect(rtlCss).toContain('.toast-label:dir(rtl)');
    expect(rtlCss).toContain('.shelf-caption-title:dir(rtl)');
    expect(rtlCss).not.toMatch(/\[dir="rtl"\]\s*\.header-left\s*\{[^}]*row-reverse/s);
  });

  it('restores RTL on the library without reversing PDF scroll coordinates', () => {
    const main = readFileSync(resolve(process.cwd(), 'src/ui/styles/main.css'), 'utf8');
    const rtl = readFileSync(resolve(process.cwd(), 'src/ui/styles/rtl.css'), 'utf8');
    expect(main).toMatch(/^\.document-scroll-container\s*\{[^}]*direction:\s*ltr;/m);
    expect(rtl).toMatch(/\[dir="rtl"\] \.shelf-app\s*\{[^}]*direction:\s*rtl;/);
  });

  it('preloadBundledPersianFonts resolves cleanly when document.fonts is unavailable', async () => {
    await expect(preloadBundledPersianFonts()).resolves.toBeUndefined();
  });
});
