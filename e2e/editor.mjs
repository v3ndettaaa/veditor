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
      if (!localStorage.getItem('veditor_toolbar_layout')) localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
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

export async function draw(page, steps = 18) {
  const pen = page.locator('[data-tool="pen"]').first();
  if (!(await pen.evaluate(el => el.classList.contains('active')))) await pen.click();
  const box = await page.locator('.pdf-page-canvas').first().boundingBox();
  const x = box.x + box.width * 0.4;
  const y = Math.max(box.y + 125, 300);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 165, y + 40, { steps });
  await page.mouse.up();
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();
}

export async function save(page, originalSize) {
  const pageErrors = [];
  const consoleErrors = [];
  const onPageError = (error) => pageErrors.push(error?.message || String(error));
  const onConsole = (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);

  await page.evaluate(() => {
    window.__veditorSaveErrorToasts = [];
    window.__veditorSaveToastObserver?.disconnect();
    const recordErrorToast = (node) => {
      if (!(node instanceof Element)) return;
      if (node.matches('.toast.is-error')) {
        const text = node.querySelector('.toast-label')?.textContent?.trim() || node.textContent?.trim();
        if (text) window.__veditorSaveErrorToasts.push(text);
      }
      for (const child of node.querySelectorAll('.toast.is-error')) {
        const text = child.querySelector('.toast-label')?.textContent?.trim() || child.textContent?.trim();
        if (text) window.__veditorSaveErrorToasts.push(text);
      }
    };
    const container = document.getElementById('toast-container');
    if (container) {
      recordErrorToast(container);
      const observer = new MutationObserver((records) => {
        for (const rec of records) {
          for (const added of rec.addedNodes) recordErrorToast(added);
        }
      });
      observer.observe(container, { childList: true, subtree: true });
      window.__veditorSaveToastObserver = observer;
    }
  });

  try {
    await page.locator('#header-save-btn').click();
    const deadline = Date.now() + 90_000;
    let lastSize = originalSize;
    while (Date.now() < deadline) {
      const state = await page.evaluate(async () => ({
        size: (await window.fixtureHandle.getFile()).size,
        errorToasts: window.__veditorSaveErrorToasts || [],
        dirty: document.getElementById('header-save-btn')?.classList.contains('is-dirty') ?? null,
        overlayHidden: document.getElementById('pdf-loading-overlay')?.classList.contains('is-hidden') ?? null,
      }));
      lastSize = state.size;
      if (state.size > originalSize) {
        await expect(page.locator('#pdf-loading-overlay')).toHaveClass(/is-hidden/, { timeout: 60_000 });
        return;
      }
      const saveConsoleErrors = consoleErrors.filter((m) => /save failed/i.test(m));
      if (state.errorToasts.length > 0 || saveConsoleErrors.length > 0 || pageErrors.length > 0) {
        throw new Error(
          `Save failed before file grew (size=${state.size}, originalSize=${originalSize}, dirty=${state.dirty}, overlayHidden=${state.overlayHidden}). ` +
          `errorToasts=${JSON.stringify(state.errorToasts)} consoleErrors=${JSON.stringify(saveConsoleErrors)} pageErrors=${JSON.stringify(pageErrors)}`
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalDiag = await page.evaluate(() => ({
      errorToasts: window.__veditorSaveErrorToasts || [],
      dirty: document.getElementById('header-save-btn')?.classList.contains('is-dirty') ?? null,
      overlayHidden: document.getElementById('pdf-loading-overlay')?.classList.contains('is-hidden') ?? null,
    }));
    throw new Error(
      `Save timed out after 90s (size=${lastSize}, originalSize=${originalSize}, dirty=${finalDiag.dirty}, overlayHidden=${finalDiag.overlayHidden}). ` +
      `errorToasts=${JSON.stringify(finalDiag.errorToasts)} consoleErrors=${JSON.stringify(consoleErrors)} pageErrors=${JSON.stringify(pageErrors)}`
    );
  } finally {
    page.off('pageerror', onPageError);
    page.off('console', onConsole);
    await page.evaluate(() => {
      window.__veditorSaveToastObserver?.disconnect();
      delete window.__veditorSaveToastObserver;
      delete window.__veditorSaveErrorToasts;
    }).catch(() => {});
  }
}

export async function openSidebar(page) {
  if (await page.locator('#app-sidebar.collapsed').count()) await page.locator('#header-sidebar-btn').click();
  await expect(page.locator('.thumbnail-card').first()).toBeVisible();
}
