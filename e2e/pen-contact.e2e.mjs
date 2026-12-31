import { expect } from '@playwright/test';
import { test, prepareFile, openFile } from './editor.mjs';

test('pen paints each batch before a frame and ignores movement after lift', async ({ editor: page }) => {
  await prepareFile(page, 1);
  await openFile(page);
  await page.locator('.toolbar-main-row [data-tool="pen"]').first().click();
  const result = await page.evaluate(() => {
    const target = document.querySelector('.pdf-page-container .scratchpad-canvas');
    const event = (type, x, pressure) => new PointerEvent(type, {
      pointerType: 'pen', pointerId: 42, isPrimary: true, bubbles: true, cancelable: true,
      clientX: x, clientY: 380, pressure, buttons: type === 'pointerup' ? 0 : 1,
      button: type === 'pointermove' ? -1 : 0
    });
    const hasInk = (x, live) => {
      const chunk = document.querySelector(live ? '.scratch-chunk-canvas' : '.annot-chunk-canvas');
      const canvas = chunk?.width > 1 && chunk.style.display === 'block' ? chunk : live ? target :
        document.querySelector('.pdf-page-container .annotation-canvas:not(.highlighter-canvas,.hl-chunk-canvas,.annot-chunk-canvas)');
      const rect = canvas.getBoundingClientRect();
      const px = Math.round((x - rect.left) * canvas.width / rect.width);
      const py = Math.round((380 - rect.top) * canvas.height / rect.height);
      return canvas.getContext('2d').getImageData(px - 1, py - 1, 3, 3).data.some((v, i) => i % 4 === 3 && v > 30);
    };

    // All events run in one task. No animation frame can deliver a pending paint.
    target.dispatchEvent(event('pointerdown', 450, 0.5));
    target.dispatchEvent(event('pointermove', 510, 0.55));
    target.dispatchEvent(event('pointermove', 570, 0.6));
    const secondBatch = hasInk(569, true);
    const batch = event('pointermove', 700, 0);
    Object.defineProperty(batch, 'getCoalescedEvents', { value: () => [
      event('pointermove', 630, 0.5), event('pointermove', 700, 0)
    ] });
    target.dispatchEvent(batch);
    const lastContact = hasInk(629, true);
    target.dispatchEvent(event('pointermove', 750, 0.1));
    const hover = hasInk(715, true);
    target.dispatchEvent(event('pointerup', 780, 0));
    return { secondBatch, lastContact, hover, end: hasInk(629, false), extra: hasInk(715, false) };
  });
  expect(result).toEqual({ secondBatch: true, lastContact: true, hover: false, end: true, extra: false });
});
