import { expect } from '@playwright/test';
import { test, prepareFile, openFile, openSidebar } from './editor.mjs';

for (const theme of ['dark', 'light']) {
  test(`hover preserves button shapes, ink colors and disabled states in ${theme} mode`, async ({ editor: page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(theme => localStorage.setItem('veditor_app_settings', JSON.stringify({
      theme, language: theme === 'light' ? 'fa' : 'en'
    })), theme);
    await page.reload();
    await expect(page.locator('body')).toHaveClass(new RegExp(`theme-${theme}`));
    await prepareFile(page, 1);
    await openFile(page);

    const hover = async (selector, change = 'background-color') => {
      const button = page.locator(selector).first();
      const read = el => {
        const s = getComputedStyle(el);
        return { radius: s.borderRadius, 'background-color': s.backgroundColor, image: s.backgroundImage,
          'box-shadow': s.boxShadow, border: s.borderColor, color: s.color };
      };
      const before = await button.evaluate(read);
      await button.hover();
      if (change) await expect(button).not.toHaveCSS(change, before[change]);
      const after = await button.evaluate(read);
      expect(after.radius).toBe(before.radius);
      expect(after.image).toBe('none');
      return { before, after };
    };

    await hover('.doc-tab-add');
    await hover('#header-saveas-btn');
    const save = await hover('#header-save-btn:disabled', null);
    expect(save.after).toEqual(save.before);

    await openSidebar(page);
    const close = await hover('.sidebar-close-btn');
    expect(parseFloat(close.after.radius)).toBeGreaterThanOrEqual(15);
    await page.locator('.sidebar-close-btn').click();
    await page.locator('.toolbar-main-row [data-tool="pen"]').first().dblclick();
    const swatch = await hover('.is-pinned .color-swatch:not(.active)', 'box-shadow');
    expect(swatch.after.radius).toBe('50%');
    expect(swatch.after['background-color']).toBe(swatch.before['background-color']);
  });
}

test('hover motion follows the pointer without moving toolbar targets and respects reduced motion', async ({ editor: page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await prepareFile(page, 1);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  const glyph = pen.locator(':scope > svg');
  const hand = page.locator('.toolbar-main-row [data-tool="hand"]').first();
  await hand.hover();
  const bounds = await pen.boundingBox();
  await pen.hover();
  await expect(glyph).toHaveCSS('translate', '0px -2px');
  expect(await pen.boundingBox()).toEqual(bounds);
  await hand.hover();
  await pen.hover();
  await hand.hover();
  await expect(glyph).toHaveCSS('translate', 'none');
  await expect(glyph).toHaveCSS('rotate', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pen.hover();
  await expect(glyph).toHaveCSS('translate', 'none');
  await expect(glyph).toHaveCSS('rotate', 'none');
  expect(await pen.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
});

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
