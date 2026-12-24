import { expect } from '@playwright/test';
import { test, prepareFile, openFile, openSidebar } from './editor.mjs';

test('selects Neo-Brutalist style & palettes in Settings, persists across reload, and preserves PDF geometry and Number Font toggle', async ({ editor: page }) => {
  await prepareFile(page, 2);
  await openFile(page);

  // Wait for initial fit-to-width zoom animation to settle before measuring PDF geometry
  const pdfPage = page.locator('.pdf-page-container').first();
  await expect(pdfPage).toBeVisible();
  await expect
    .poll(() => pdfPage.evaluate((el) => getComputedStyle(el).transform))
    .toBe('none');
  const defaultBox = await pdfPage.boundingBox();
  expect(defaultBox).not.toBeNull();

  // Open Settings -> Appearance and switch to Neo-Brutalist
  await page.locator('#header-settings-btn').click();
  const nbCard = page.locator('[data-set-ui-theme="neo-brutalist"]');
  await expect(nbCard).toBeVisible();
  await nbCard.click();

  await expect(page.locator('html')).toHaveAttribute('data-ui-theme', 'neo-brutalist');
  await expect(page.locator('html')).toHaveAttribute('data-nb-palette', 'classic');
  await expect(page.locator('body')).toHaveClass(/ui-theme-neo-brutalist/);

  // Palette picker appears when Neo-Brutalist is selected
  const paletteCards = page.locator('[data-set-nb-palette]');
  await expect(paletteCards).toHaveCount(6);
  await page.locator('[data-set-nb-palette="matcha"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-nb-palette', 'matcha');

  // Verify Number Font option still toggles body.number-font-app & updates --font-num
  await page.locator('[data-set-number-font="app"]').click();
  await expect(page.locator('body')).toHaveClass(/number-font-app/);
  const appNumFont = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--font-num').trim());
  await page.locator('[data-set-number-font="mono"]').click();
  await expect(page.locator('body')).not.toHaveClass(/number-font-app/);
  const monoNumFont = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--font-num').trim());
  expect(appNumFont).not.toBe(monoNumFont);

  // Close settings and verify Neo-Brutalist chrome (zero glass blur, crisp 2px border, preserved PDF page geometry)
  await page.locator('#close-settings-btn').click();
  const headerStyles = await page.locator('#app-header').evaluate((el) => {
    const s = getComputedStyle(el);
    return { backdropFilter: s.backdropFilter, borderBottomWidth: s.borderBottomWidth };
  });
  expect(headerStyles.backdropFilter).toBe('none');
  expect(headerStyles.borderBottomWidth).toBe('2px');

  const toolbarStyles = await page.locator('.toolbar-main-row').evaluate((el) => {
    const s = getComputedStyle(el);
    return { backdropFilter: s.backdropFilter, borderTopWidth: s.borderTopWidth, boxShadow: s.boxShadow };
  });
  expect(toolbarStyles.backdropFilter).toBe('none');
  expect(toolbarStyles.borderTopWidth).toBe('2px');
  expect(toolbarStyles.boxShadow).not.toBe('none');

  // PDF page inner coordinate geometry must stay unchanged (outline never shifts box dimensions)
  await expect
    .poll(() => pdfPage.evaluate((el) => getComputedStyle(el).transform))
    .toBe('none');
  const nbBorderWidth = await pdfPage.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(nbBorderWidth).toBe('0px');
  const nbBox = await pdfPage.boundingBox();
  expect(nbBox).not.toBeNull();
  expect(Math.abs(nbBox.width - defaultBox.width)).toBeLessThan(1);
  expect(Math.abs(nbBox.height - defaultBox.height)).toBeLessThan(1);

  // Sidebar works cleanly in Neo-Brutalist
  await openSidebar(page);
  const sidebarBorder = await page.locator('#app-sidebar').evaluate((el) => getComputedStyle(el).borderRightWidth);
  expect(sidebarBorder).toBe('2px');

  // Reload and confirm persistence
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-ui-theme', 'neo-brutalist');
  await expect(page.locator('html')).toHaveAttribute('data-nb-palette', 'matcha');

  // Switch back to Default Studio and confirm clean reset
  await page.locator('#shelf-settings-btn:visible, #header-settings-btn:visible').first().click();
  await page.locator('[data-set-ui-theme="default"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-ui-theme', 'default');
  await expect(page.locator('body')).toHaveClass(/ui-theme-default/);
  await expect(page.locator('[data-setting-key="neo-brutalist-palette"]')).toBeHidden();
});
