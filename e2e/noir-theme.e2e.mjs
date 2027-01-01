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

    const anchors = page.locator('.toolbar-main-row .toolbar-scroll-anchor');
    await expect(anchors).toHaveCount(2);
    for (const anchor of await anchors.all()) {
      await expect(anchor).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }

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

test('NOIR dialog styling follows live style changes without leaking into Studio', async ({ editor: page }) => {
  const changeStyle = async style => {
    await page.locator('#shelf-settings-btn').click();
    await page.locator(`[data-set-ui-theme="${style}"]`).click();
    await page.locator('#close-settings-btn').click();
    await expect(page.locator('#settings-overlay')).toBeHidden();
  };
  const notebook = async () => {
    await page.locator('#shelf-new-notebook-btn').click();
    const header = page.locator('.nb-studio-topbar');
    await expect(header).toBeVisible();
    const styles = await header.evaluate(el => ({
      background: getComputedStyle(el).backgroundImage,
      buttonRadius: getComputedStyle(document.getElementById('nb-submit')).borderRadius,
      loadingArt: getComputedStyle(document.querySelector('.pdf-loading-art')).filter,
    }));
    await page.locator('#nb-close').click();
    await expect(header).toBeHidden();
    return styles;
  };

  const original = await notebook();
  await changeStyle('noir');
  const noir = await notebook();
  expect(noir.background).toContain('repeating-linear-gradient');
  expect(noir.buttonRadius).toBe('4px');
  expect(noir.loadingArt).toContain('grayscale(1)');
  await page.locator('#shelf-header-add-btn').click();
  await page.locator('[data-pop-action="new-category"]').click();
  await expect(page.locator('.cat-btn-primary')).toHaveCSS('background-image', 'none');
  const colors = page.locator('.cat-color-dot');
  const first = await colors.first().evaluate(el => getComputedStyle(el).backgroundColor);
  await expect(colors.nth(1)).not.toHaveCSS('background-color', first);
  await page.locator('#cancel-folder-btn').click();
  await changeStyle('default');
  expect(await notebook()).toEqual(original);
});

for (const [language, theme] of [['en', 'dark'], ['fa', 'light']]) {
  test(`NOIR keeps export controls legible in ${language} / ${theme}`, async ({ editor: page }) => {
    await page.evaluate(settings => localStorage.setItem('veditor_app_settings', JSON.stringify(settings)), {
      language, theme, uiTheme: 'noir',
    });
    await page.reload();
    await prepareFile(page, 2);
    await openFile(page);
    await page.locator('#header-saveas-btn').click();
    await expect(page.locator('.saveas-header')).toHaveCSS('background-image', /repeating-linear-gradient/);
    await page.locator('#saveas-flatten-group').click();
    await expect(page.locator('#saveas-flatten')).toBeChecked();
    const action = page.locator('#saveas-submit');
    const [fill, ink] = await action.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.color];
    });
    expect(ink).not.toBe(fill);
    const track = page.locator('#saveas-flatten + .saveas-switch-track');
    await expect(track).toHaveCSS('background-color', fill);
    await expect.poll(() => track.evaluate(el => getComputedStyle(el, '::after').backgroundColor)).toBe(ink);
    await page.locator('#saveas-close').click();
    await page.locator('#header-print-btn').click();
    await expect(page.locator('.print-theme-dialog')).toHaveCSS('border-radius', '12px');
    await expect(page.locator('#print-choice-submit')).toHaveCSS('color', ink);
    await page.locator('#print-theme-close').click();
    await expect(page.locator('#print-theme-overlay')).toBeHidden();
  });
}
