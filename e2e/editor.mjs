import { expect, test as base } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

export const test = base.extend({
  editor: async ({ page, baseURL }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === baseURL ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      // Use a real writable file, isolated to this test's browser context.
      window.showOpenFilePicker = async () => [window.fixtureHandle];
      localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
        order: ['hand', 'pen'], hidden: ['lasso'], customSlots: [],
      }));
    });
    await page.goto('/');
    await expect(page.locator('#shelf-import-file-btn')).toBeVisible();
    await use(page);
    expect(errors).toEqual([]);
  },
});

export async function prepareFile(page, count = 3) {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < count; i++) {
    pdf.addPage([612, 792]).drawText('Page ' + (i + 1), { x: 40, y: 740 });
  }
  const buffer = Buffer.from(await pdf.save());
  await page.evaluate(async bytes => {
    const root = await navigator.storage.getDirectory();
    window.fixtureHandle = await root.getFileHandle('sample.pdf', { create: true });
    const writable = await window.fixtureHandle.createWritable();
    await writable.write(new Uint8Array(bytes));
    await writable.close();
  }, Array.from(buffer));
  return buffer.length;
}

export async function openFile(page) {
  await page.locator('#shelf-import-file-btn').click();
  await page.waitForFunction(() =>
    document.querySelector('.pdf-page-canvas')?.width > 300 &&
    document.querySelector('#pdf-loading-overlay').classList.contains('is-hidden'));
  await expect(page.locator('.doc-tab-title').first()).toContainText('sample.pdf');
}

export async function draw(page) {
  const pen = page.locator('[data-tool="pen"]').first();
  if (!(await pen.evaluate(el => el.classList.contains('active')))) await pen.click();
  const box = await page.locator('.pdf-page-canvas').first().boundingBox();
  const x = box.x + box.width * 0.4;
  const y = Math.max(box.y + 125, 300);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 165, y + 40, { steps: 18 });
  await page.mouse.up();
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();
}

export async function save(page, originalSize) {
  await page.locator('#header-save-btn').click();
  await expect.poll(() => page.evaluate(async () =>
    (await window.fixtureHandle.getFile()).size), { timeout: 90_000, intervals: [50] }
  ).toBeGreaterThan(originalSize);
  await expect(page.locator('#pdf-loading-overlay')).toHaveClass(/is-hidden/, { timeout: 60_000 });
}

export async function openSidebar(page) {
  if (await page.locator('#app-sidebar.collapsed').count()) await page.locator('#header-sidebar-btn').click();
  await expect(page.locator('.thumbnail-card').first()).toBeVisible();
}
