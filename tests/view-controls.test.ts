import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Bottom-right Page Settings view controls panel', () => {
  it('uses a compact vertical rectangular popover above a persistent trigger pill in main.css', () => {
    const mainCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/main.css'), 'utf8');
    const blockMatch = mainCss.match(/\.vc-popover\s*\{[^}]*\}/);
    expect(blockMatch).not.toBeNull();
    const block = blockMatch![0];
    expect(block).toContain('flex-direction: column');
    expect(block).toContain('width: 284px');
    expect(block).toContain('border-radius: 16px');
    expect(block).not.toContain('border-radius: var(--radius-full)');
    expect(mainCss).toContain('.vc-trigger-pill.is-open .view-expand-chevron');
    expect(mainCss).toContain('transform: rotate(180deg)');
  });

  it('starts collapsed by default in store.ts', () => {
    const storeSrc = readFileSync(resolve(process.cwd(), 'src/core/store.ts'), 'utf8');
    expect(storeSrc).toContain('_viewControlsCollapsed: boolean = true;');
  });

  it('removes the theme toggle button from the appbar headers', () => {
    const headerSrc = readFileSync(resolve(process.cwd(), 'src/ui/components/header.ts'), 'utf8');
    const landingSrc = readFileSync(resolve(process.cwd(), 'src/ui/components/landing-page.ts'), 'utf8');
    expect(headerSrc).not.toContain('id="header-theme-btn"');
    expect(landingSrc).not.toContain('id="shelf-theme-btn"');
  });

  it('preserves every viewing, zoom, page jump, rotation, and OLED toggle control ID plus new Page Settings controls', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/ui/components/view-controls.ts'), 'utf8');
    const requiredIds = [
      'view-expand-btn',
      'view-expand-label',
      'view-mode-single',
      'view-mode-two-page',
      'view-page-input',
      'view-total-pages',
      'view-prev-page',
      'view-next-page',
      'view-zoom-in',
      'view-zoom-input',
      'view-zoom-slider',
      'view-zoom-out',
      'view-fit-width',
      'view-fit-page',
      'view-fit-height',
      'view-continuous-toggle',
      'view-rotate-ccw',
      'view-rotate-cw',
      'view-rotate-badge',
      'view-invert-doc',
      'view-reset-btn',
      'view-collapse-btn'
    ];
    for (const id of requiredIds) {
      expect(src).toContain(`id="${id}"`);
    }
    expect(src).not.toContain('id="view-zoom-100"');
    expect(src).toContain('vc-tile-group is-cols-3');
    expect(src).not.toContain('id="view-set-default-btn"');
    expect(src).not.toContain('id="view-progress-fill"');
  });
});
