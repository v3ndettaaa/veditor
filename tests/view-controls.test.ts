import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Bottom-right vertical view controls panel', () => {
  it('uses a compact vertical rectangular container in main.css', () => {
    const mainCss = readFileSync(resolve(process.cwd(), 'src/ui/styles/main.css'), 'utf8');
    const blockMatch = mainCss.match(/\.floating-view-controls\s*\{[^}]*\}/);
    expect(blockMatch).not.toBeNull();
    const block = blockMatch![0];
    expect(block).toContain('flex-direction: column');
    expect(block).toContain('width: 214px');
    expect(block).toContain('border-radius: 16px');
    expect(block).not.toContain('border-radius: var(--radius-full)');
  });

  it('preserves every viewing, zoom, page jump, rotation, and OLED toggle control ID', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/ui/components/view-controls.ts'), 'utf8');
    const requiredIds = [
      'view-expand-btn',
      'view-expand-label',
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
      'view-rotate-ccw',
      'view-rotate-cw',
      'view-rotate-badge',
      'view-invert-doc',
      'view-collapse-btn'
    ];
    for (const id of requiredIds) {
      expect(src).toContain(`id="${id}"`);
    }
  });
});
