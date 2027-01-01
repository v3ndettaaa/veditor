import { expect } from '@playwright/test';
import { test, prepareFile, openFile } from './editor.mjs';

test('NOIR follows the color scheme and keeps a separate accent after reopening', async ({ editor: page }) => {
  const root = page.locator('html');
  const accent = () => root.evaluate(el => el.style.getPropertyValue('--accent'));
  await page.locator('#shelf-settings-btn').click();
  await page.locator('[data-set-theme="dark"]').click();
  await page.locator('[data-set-accent="#f43f5e"]').first().click();
  const previous = await accent();
  await page.locator('[data-set-ui-theme="noir"]').click();
  await expect(root).toHaveAttribute('data-ui-theme', 'noir');
  expect(await accent()).toBe('#ecebe6');
  await page.locator('[data-set-theme="light"]').click();
  expect(await accent()).toBe('#191919');
  await page.locator('[data-set-accent="#2563eb"]').click();
  await page.reload();
  await expect(root).toHaveAttribute('data-ui-theme', 'noir');
  expect(await accent()).toBe('#2563eb');
  await page.locator('#shelf-settings-btn').click();
  await page.locator('[data-noir-auto]').click();
  expect(await accent()).toBe('#191919');
  await page.locator('[data-set-ui-theme="default"]').click();
  expect(await accent()).toBe(previous);
  await expect(page.locator('body')).not.toHaveClass(/ui-theme-noir/);
});

test('NOIR preserves page geometry and clears the previous style palette in Persian', async ({ editor: page }) => {
  await page.evaluate(() => localStorage.setItem('veditor_app_settings', JSON.stringify({
    language: 'fa', uiTheme: 'neo-brutalist', neoBrutalistPalette: 'carbon',
  })));
  await page.reload();
  await prepareFile(page, 2);
  await openFile(page);
  const sheet = page.locator('.pdf-page-container').first();
  await expect(sheet).toHaveCSS('transform', 'none');
  const before = await sheet.boundingBox();
  await page.locator('#header-settings-btn').click();
  await page.locator('[data-set-ui-theme="noir"]').click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).not.toHaveAttribute('data-nb-palette');
  await expect(page.locator('[data-setting-key="neo-brutalist-palette"]')).toBeHidden();
  await page.locator('#close-settings-btn').click();
  await expect(page.locator('#settings-overlay')).toBeHidden();
  await expect(page.locator('.toolbar-main-row')).toBeVisible();
  const after = await sheet.boundingBox();
  expect(after.width).toBeCloseTo(before.width);
  expect(after.height).toBeCloseTo(before.height);
});

for (const language of ['en', 'fa']) {
  test(`NOIR hover, keyboard focus, menus and split actions in ${language}`, async ({ editor: page }) => {
    await page.emulateMedia({ reducedMotion: language === 'fa' ? 'reduce' : 'no-preference' });
    await page.evaluate(language => localStorage.setItem('veditor_app_settings', JSON.stringify({
      uiTheme: 'noir', language, theme: language === 'fa' ? 'light' : 'dark',
    })), language);
    await page.reload();

    const folder = page.locator('.shelf-folder-card').first();
    const corners = () => folder.locator('.shelf-folder-visual').evaluate(
      el => getComputedStyle(el, '::before').opacity
    );
    await expect(folder).toBeVisible();
    await expect.poll(corners).toBe('0');
    await folder.hover();
    await expect.poll(corners).toBe('1');
    await page.mouse.move(1, 1);
    await expect.poll(corners).toBe('0');
    await page.keyboard.press('Tab');
    await folder.focus();
    await expect.poll(corners).toBe('1');

    const sort = page.locator('#shelf-header-sort-btn');
    await sort.click();
    await expect(sort).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.shelf-pop-item').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sort).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.shelf-popover')).toHaveCount(0);

    await prepareFile(page, 1);
    await openFile(page);
    const save = page.locator('#header-save-btn');
    const saveAs = page.locator('#header-saveas-btn');
    await expect(save).toBeDisabled();
    await expect(save).toHaveCSS('border-start-end-radius', '0px');
    await expect(saveAs).toHaveCSS('border-start-start-radius', '0px');
    const disabledBg = await save.evaluate(el => getComputedStyle(el).backgroundColor);
    await save.hover();
    await expect(save).toHaveCSS('background-color', disabledBg);

    const tool = page.locator('.toolbar-main-row [data-tool="hand"]').first();
    const before = await tool.boundingBox();
    const color = await tool.evaluate(el => getComputedStyle(el).backgroundColor);
    await tool.hover();
    await expect(tool).not.toHaveCSS('background-color', color);
    expect(await tool.boundingBox()).toEqual(before);
    if (language === 'fa') {
      expect(await tool.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
    }
  });
}
