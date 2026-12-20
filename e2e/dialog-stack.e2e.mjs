import { expect, test } from '@playwright/test';
import { build as viteBuild } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let cachedBundle = null;
async function getDialogBundle() {
  if (cachedBundle) return cachedBundle;
  const result = await viteBuild({
    root: rootDir,
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.join(rootDir, 'src/ui/components/app-dialog.ts'),
        formats: ['iife'],
        name: '__appDialog',
        fileName: () => 'app-dialog.js'
      },
      rollupOptions: { external: [] }
    }
  });
  const outputs = Array.isArray(result) ? result : [result];
  const jsChunk = outputs.flatMap((o) => o.output || []).find((c) => c.type === 'chunk');
  if (!jsChunk) throw new Error('Failed to bundle app-dialog.ts for Chromium test');
  cachedBundle = jsChunk.code;
  return cachedBundle;
}

test('Stacked recovery dialog blocks keyboard events on underlying confirm dialog and restores focus', async ({ page }) => {
  const bundleCode = await getDialogBundle();
  await page.setContent(`<!doctype html><html><body></body></html>`);
  await page.addScriptTag({
    content: `
      ${bundleCode}
      window.__dialogState = { confirmResult: null, showFileCalls: 0, recoveryClosed: false };
    `
  });

  await page.evaluate(() => {
    const { showAppConfirm, showFileRecoveryDialog } = window.__appDialog;
    void showAppConfirm({
      title: 'Confirm Action',
      message: 'Underlying confirmation dialog',
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel'
    }).then((res) => {
      window.__dialogState.confirmResult = res;
    });
  });

  const confirmOverlay = page.locator('.app-dialog-overlay').first();
  await expect(confirmOverlay).toBeVisible();
  await expect(confirmOverlay.locator('[data-dialog-action="confirm"]')).toBeFocused();

  await page.evaluate(() => {
    const { showFileRecoveryDialog } = window.__appDialog;
    void showFileRecoveryDialog({
      title: 'Original File Recovery Required',
      message: 'Automatic rollback failed.',
      recoveryPath: 'C:\\Users\\test\\.veditor-rpl-1.tmp',
      onShowFile: () => {
        window.__dialogState.showFileCalls += 1;
      }
    }).then(() => {
      window.__dialogState.recoveryClosed = true;
    });
  });

  const recoveryOverlay = page.locator('.app-dialog-overlay').nth(1);
  await expect(recoveryOverlay).toBeVisible();
  await expect(confirmOverlay).toHaveAttribute('aria-hidden', 'true');

  // Exact reviewer repro: focus Show File and press Enter.
  const showFileBtn = recoveryOverlay.locator('[data-dialog-action="show-file"]');
  await showFileBtn.focus();
  await expect(showFileBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(80);

  let state = await page.evaluate(() => window.__dialogState);
  expect(state.confirmResult).toBeNull();
  expect(state.showFileCalls).toBe(1);
  expect(state.recoveryClosed).toBe(false);

  // Escape and backdrop clicks must not dismiss either dialog.
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await page.waitForTimeout(80);

  state = await page.evaluate(() => window.__dialogState);
  expect(state.confirmResult).toBeNull();
  expect(state.recoveryClosed).toBe(false);

  // Tab trap keeps focus strictly inside the topmost recovery dialog.
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    const insideTop = await recoveryOverlay.evaluate((el) => el.contains(document.activeElement));
    expect(insideTop).toBe(true);
  }

  // Acknowledge recovery dialog; confirm dialog must become accessible & regain focus.
  await recoveryOverlay.locator('[data-dialog-action="confirm"]').click();
  await expect(recoveryOverlay).toHaveCount(0);
  await expect(confirmOverlay).not.toHaveAttribute('aria-hidden', 'true');

  const focusRestored = await confirmOverlay.evaluate((el) => el.contains(document.activeElement));
  expect(focusRestored).toBe(true);

  state = await page.evaluate(() => window.__dialogState);
  expect(state.recoveryClosed).toBe(true);
  expect(state.confirmResult).toBeNull();

  // Underlying confirm dialog now handles keyboard normally.
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__dialogState.confirmResult)).toBe(true);
});
