import { expect } from '@playwright/test';
import { test, prepareFile, openFile } from './editor.mjs';

test.use({ deviceScaleFactor: 2 });

test('selection controls follow a resized rectangle and a highlighter stroke', async ({ editor: page }) => {
  await page.evaluate(() => {
    localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
      order: ['hand', 'select', 'rectangle', 'highlighter'], hidden: ['lasso'], customSlots: []
    }));
    localStorage.setItem('veditor_tool_settings', JSON.stringify({
      highlighterPressureEnabled: false, highlighterWidth: 12, highlighterStraightLine: true
    }));
  });
  await page.reload();
  await prepareFile(page, 1);
  await openFile(page);
  const tool = name => page.locator(`.toolbar-main-row [data-tool="${name}"]`).first();
  const canvas = page.locator('.pdf-page-container .scratchpad-canvas').first();
  const grip = page.locator('.selection-hover.is-grip');
  const drag = async (x, y, endX, endY) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 10 });
    await page.mouse.up();
  };
  await tool('rectangle').click();
  await drag(450, 300, 690, 420);
  await tool('select').click();
  await page.mouse.click(550, 360);
  await page.mouse.move(695, 425);
  await expect(grip).toBeVisible();
  await expect(canvas).toHaveCSS('cursor', 'nwse-resize');
  await drag(695, 425, 745, 465);
  await page.mouse.move(745, 466);
  await expect(grip).toBeVisible();
  await expect(canvas).toHaveCSS('cursor', 'nwse-resize');
  await page.mouse.move(595, 267);
  await expect(canvas).toHaveCSS('cursor', 'grab');
  await tool('highlighter').click();
  await expect(grip).toHaveCount(0);
  await drag(460, 555, 720, 555);
  await tool('select').click();
  await page.mouse.click(560, 555);
  await page.mouse.move(590, 555);
  await expect(canvas).toHaveCSS('cursor', 'move');
  const zoom = (await page.locator('.pdf-page-canvas').first().boundingBox()).width / 612;
  await page.mouse.move(720 + 12 * zoom, 555);
  await expect(grip).toBeVisible();
  await expect(canvas).toHaveCSS('cursor', 'ew-resize');
});
