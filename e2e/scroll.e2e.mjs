import { expect } from '@playwright/test';
import { test, prepareFile, openFile } from './editor.mjs';

for (const readingTint of ['normal', 'sepia']) {
  test(`Cold pages appear during a fling and sharpen at reading speed on ${readingTint} paper`, async ({ editor: page }) => {
    await page.evaluate(readingTint => {
      localStorage.setItem('veditor_app_settings', JSON.stringify({ readingTint, targetDPI: 240 }));
    }, readingTint);
    await page.reload();
    await prepareFile(page, 64);
    await openFile(page);

    const motion = await page.evaluate(async () => {
      const scroller = document.querySelector('#document-scroll-container');
      const target = document.querySelector('.pdf-page-container[data-page-index="32"]');
      const viewport = scroller.getBoundingClientRect();
      const center = () => document.elementFromPoint(
        viewport.left + viewport.width / 2, viewport.top + viewport.height / 2
      )?.closest('.pdf-page-container');
      const frame = () => new Promise(requestAnimationFrame);
      let maxPreviews = 0;
      const seen = new Set();
      scroller.scrollTop += target.getBoundingClientRect().top - viewport.top;
      for (const step of [80, -80]) {
        for (let i = 0; i < 80; i++) {
          scroller.scrollTop += step;
          await frame();
          const shell = center();
          const preview = shell?.querySelector('.scroll-preview');
          if (preview?.width > 0 && !shell.classList.contains('is-page-rendered')) {
            seen.add(shell.dataset.pageIndex);
          }
          maxPreviews = Math.max(maxPreviews, document.querySelectorAll('.scroll-preview').length);
        }
      }

      // Keep moving without triggering the idle timer. A lingering fast
      // state would leave the center page at preview resolution indefinitely.
      let sharpWhileMoving = false;
      for (let i = 0; i < 80; i++) {
        scroller.scrollTop += 8;
        await frame();
        if (center()?.classList.contains('is-page-rendered')) sharpWhileMoving = true;
      }
      return { pages: seen.size, maxPreviews, sharpWhileMoving, index: center()?.dataset.pageIndex };
    });

    expect(motion.pages).toBeGreaterThan(1);
    expect(motion.maxPreviews).toBeLessThanOrEqual(4);
    expect(motion.sharpWhileMoving).toBe(true);
    const sheet = page.locator(`.pdf-page-container[data-page-index="${motion.index}"]`);
    const base = sheet.locator('.pdf-page-canvas:not(.pdf-chunk-canvas)');
    await expect(base).toHaveAttribute('data-reading-tint', readingTint);
    await expect.poll(() => base.evaluate(canvas => canvas.height)).toBeGreaterThan(640);
    const detail = sheet.locator('.pdf-chunk-canvas');
    await expect(detail).toBeVisible();
    await expect(detail).toHaveAttribute('data-reading-tint', readingTint);
    await expect(detail).toHaveAttribute('data-page-index', motion.index);
    await expect.poll(() => detail.evaluate(canvas => canvas.width)).toBeGreaterThan(640);
  });
}
