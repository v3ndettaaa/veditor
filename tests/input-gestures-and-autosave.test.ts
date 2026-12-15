/**
 * Integration tests for Linux/Electron shape corner magnifier loupe availability.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Linux/Electron Shape Corner Magnifier Loupe', () => {
  it('does not disable renderHandleLoupe under Electron/Linux during corner & vertex drags', () => {
    const pointerHandlerSrc = readFileSync(
      resolve(__dirname, '../src/input/pointer-handler.ts'),
      'utf8'
    );

    // Ensure renderHandleLoupe is NOT gated off by !isElectron() when starting or moving corner handles
    expect(pointerHandlerSrc).not.toMatch(/!isElectron\(\)[\s\S]{0,120}renderHandleLoupe/);
    expect(pointerHandlerSrc).toContain('this.renderHandleLoupe(c, scratchCanvas, pageIndex, targetPt, rs)');
  });
});
