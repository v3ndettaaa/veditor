import { expect } from '@playwright/test';
import { test, prepareFile, openFile } from './editor.mjs';

test('editor icon previews match the toolbar and persist across reloads', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"] > svg').first();
  const header = page.locator('#header-settings-btn');
  const original = await header.innerHTML();
  await header.click();
  const cards = page.locator('[data-set-icon-style]');
  await expect(cards).toHaveCount(6);
  for (const style of ['legacy', 'colored', 'ph', 'material-symbols', 'tabler', 'lucide']) {
    const card = page.locator(`[data-set-icon-style="${style}"]`);
    await expect(card.locator('.sg-icon-prev-btn > svg')).toHaveCount(6);
    await card.press('Enter');
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    await expect(card).toBeFocused();
    if (style === 'colored' || style === 'legacy') {
      await expect(pen).toHaveClass(/tool-ink-icon/);
      expect(await pen.evaluate(el => el.classList.contains('is-filled-accent'))).toBe(style === 'legacy');
    } else {
      await expect(pen).toHaveAttribute('data-icon-family', style);
      await expect(card.locator('[data-icon-family]')).toHaveCount(6);
      const path = el => el.querySelector('path').getAttribute('d');
      expect(await pen.evaluate(path)).toBe(await card.locator('svg').first().evaluate(path));
    }
  }
  expect(await header.innerHTML()).toBe(original);
  await page.reload();
  await page.locator('#shelf-settings-btn:visible, #header-settings-btn:visible').first().click();
  await expect(page.locator('[data-set-icon-style="lucide"]')).toHaveAttribute('aria-pressed', 'true');
});

test('tool popovers release input during exit and respect reduced motion', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  const open = page.locator('.toolbar-popover-layer .gn-popover.is-pinned');
  await pen.dblclick();
  await expect(open).toHaveCSS('animation-name', 'gnPopoverOpen');
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await pen.dblclick();
  await expect(open).toHaveCount(1);
  await expect(open).toHaveJSProperty('inert', false);
  await page.mouse.click(10, 10);
  await expect(page.locator('.toolbar-popover-layer .gn-popover')).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pen.dblclick();
  await expect(open).toHaveCSS('animation-name', 'none');
  await pen.click();
  await expect(page.locator('.toolbar-popover-layer .gn-popover')).toHaveCount(0);
});
