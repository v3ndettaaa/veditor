import { expect } from '@playwright/test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { test, prepareFile, openFile, draw, save, openSidebar } from './editor.mjs';

for (const language of ['en', 'fa']) {
  test('Library sidebar opens on the correct side in ' + language, async ({ editor: page }) => {
    await page.evaluate(language => localStorage.setItem('veditor_app_settings', JSON.stringify({ language })), language);
    await page.reload();
    const toggle = page.locator('#shelf-sidebar-toggle-btn');
    const sidebar = page.locator('.shelf-sidebar');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const edge = () => sidebar.evaluate((el, rtl) => {
      const rect = el.getBoundingClientRect();
      return rtl ? innerWidth - rect.right : rect.left;
    }, language === 'fa');
    await expect.poll(edge).toBeCloseTo(0, 0);
    await toggle.click();
    await expect.poll(edge).toBeLessThan(-200);
    await toggle.click();
    await expect.poll(edge).toBeCloseTo(0, 0);
  });
}

test('Pen strokes can be undone and redone with shortcuts', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  await draw(page);
  await page.keyboard.press('Control+z');
  await expect(page.locator('#floating-undo-btn')).toBeDisabled();
  await expect(page.locator('#floating-redo-btn')).toBeEnabled();
  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();
  await expect(page.locator('#floating-redo-btn')).toBeDisabled();
});

test('Saved ink survives a PDF round trip', async ({ editor: page }) => {
  const size = await prepareFile(page);
  await openFile(page);
  await draw(page);
  await save(page, size);
  const bytes = await page.evaluate(async () =>
    Array.from(new Uint8Array(await (await window.fixtureHandle.getFile()).arrayBuffer())));
  const saved = await PDFDocument.load(Uint8Array.from(bytes));
  expect(saved.getPageCount()).toBe(3);
  const annotations = saved.getPage(0).node.Annots();
  const ink = annotations.asArray().map(ref => saved.context.lookup(ref))
    .filter(dict => dict.get(PDFName.of('Subtype')) === PDFName.of('Ink'));
  expect(ink).toHaveLength(1);
  expect(ink[0].lookup(PDFName.of('InkList')).size()).toBeGreaterThan(0);

  // A fresh context prevents the editor from restoring cached annotations.
  const reader = await page.context().browser().newPage();
  try {
    const origin = new URL(page.url()).origin;
    await reader.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await reader.goto(page.url());
    await reader.locator('input[type=file][accept="application/pdf"]').first().setInputFiles({
      name: 'reopened.pdf', mimeType: 'application/pdf', buffer: Buffer.from(bytes),
    });
    await expect(reader.locator('.doc-tab-title').first()).toContainText('reopened.pdf');
    await expect(reader.locator('.pdf-page-canvas').first()).toBeVisible();
    // Only the ink layer should have nontransparent pixels on this fixture.
    await reader.waitForFunction(() => {
      for (const canvas of document.querySelectorAll('.pdf-page-container .annotation-canvas')) {
        if (!canvas.width || !canvas.height) continue;
        const sample = document.createElement('canvas');
        sample.width = sample.height = 256;
        const ctx = sample.getContext('2d');
        ctx.drawImage(canvas, 0, 0, 256, 256);
        if (ctx.getImageData(0, 0, 256, 256).data.some(value => value !== 0)) return true;
      }
      return false;
    }, null, { timeout: 10000 });
  } finally {
    await reader.close();
  }
});

test('Thumbnail navigation selects the requested page', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  await openSidebar(page);
  const third = page.locator('.thumbnail-card[data-page="2"]');
  await third.click();
  await expect(third).toHaveClass(/is-active/);
  await expect(page.locator('.pdf-page-canvas[data-page-index="2"]').first()).toBeInViewport();
});
