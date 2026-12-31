import { expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { test } from './editor.mjs';

async function prepareAndOpenPdf(page, filename) {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText(`Document ${filename}`, { x: 40, y: 740 });
  const buffer = Buffer.from(await pdf.save());
  await page.evaluate(
    async ({ name, bytes }) => {
      const root = await navigator.storage.getDirectory();
      window.fixtureHandle = await root.getFileHandle(name, { create: true });
      const writable = await window.fixtureHandle.createWritable();
      await writable.write(new Uint8Array(bytes));
      await writable.close();
    },
    { name: filename, bytes: Array.from(buffer) }
  );

  // Use the landing-page import button if visible; otherwise click "+" to open the new-tab shelf overlay
  const visibleImportBtn = page.locator('#shelf-import-file-btn:visible').first();
  if ((await visibleImportBtn.count()) === 0) {
    await page.locator('#header-add-tab-btn').click();
    await expect(visibleImportBtn).toBeVisible();
  }
  await visibleImportBtn.click();

  await page.waitForFunction(
    (name) =>
      Array.from(document.querySelectorAll('.doc-tab-title')).some((el) =>
        (el.textContent || '').includes(name)
      ) &&
      document.querySelector('.pdf-page-canvas')?.width > 300 &&
      document.querySelector('#pdf-loading-overlay')?.classList.contains('is-hidden'),
    filename
  );
}

async function clickTab(page, filename) {
  const tab = page.locator('.doc-tab').filter({ hasText: filename }).first();
  await tab.click();
  await expect(tab).toHaveClass(/active/);
}

test('Per-tab tool state synchronizes toolbar, indicators, cursor, drawing, popups, read-only views, and Space hold-hand', async ({
  editor: page,
}) => {
  // Show pen, highlighter, eraser, select, hand on toolbar and configure Spacebar hold-hand
  await page.evaluate(() => {
    localStorage.setItem(
      'veditor_toolbar_layout',
      JSON.stringify({
        order: ['hand', 'select', 'pen', 'highlighter', 'eraser'],
        hidden: ['lasso'],
        customSlots: [],
      })
    );
    localStorage.setItem(
      'veditor_tool_settings',
      JSON.stringify({ spacebarBehavior: 'hold-hand' })
    );
  });
  await page.reload();
  await expect(page.locator('#shelf-import-file-btn')).toBeVisible();

  // Open Tab A and open Pen popover via double-click, set Blue #2563eb & width 2
  await prepareAndOpenPdf(page, 'tab-a.pdf');
  const penBtn = page.locator('.toolbar-main-row .tool-btn[data-tool="pen"]').first();
  const hlBtn = page.locator('.toolbar-main-row .tool-btn[data-tool="highlighter"]').first();
  await penBtn.dblclick();
  await expect(penBtn).toHaveClass(/active/);
  await expect(page.locator('.tool-btn-wrapper[data-wrapper-key="pen"].is-pinned')).toBeVisible();
  await page.locator('#hover-pen-color-hex').fill('#2563eb');
  await page.locator('#hover-pen-color-hex').dispatchEvent('change');
  await page.locator('.pen-readout').fill('2');
  await page.locator('.pen-readout').dispatchEvent('change');
  await expect(page.locator('.pen-meta-badge')).toHaveText('2px');

  // Keep popover open intentionally before switching to Tab B to verify tab switch closes it and never opens popups
  await prepareAndOpenPdf(page, 'tab-b.pdf');
  await expect(page.locator('.tool-btn-wrapper.is-pinned')).toHaveCount(0);

  // On Tab B: Pen starts with clean defaults (not Tab A's 2px / #2563eb), then set Red #ef4444, width 6
  await penBtn.dblclick();
  await expect(page.locator('.tool-btn-wrapper[data-wrapper-key="pen"].is-pinned')).toBeVisible();
  await expect(page.locator('.pen-meta-badge')).toHaveText('3px');
  await page.locator('#hover-pen-color-hex').fill('#ef4444');
  await page.locator('#hover-pen-color-hex').dispatchEvent('change');
  await page.locator('.pen-readout').fill('6');
  await page.locator('.pen-readout').dispatchEvent('change');
  await expect(page.locator('.pen-meta-badge')).toHaveText('6px');
  await page.mouse.click(10, 10);
  await expect(page.locator('.tool-btn-wrapper.is-pinned')).toHaveCount(0);

  // Switch back to Tab A -> toolbar button active, NO popover opened, indicator shows 2px & #2563eb, cursor synced
  await clickTab(page, 'tab-a.pdf');
  await expect(penBtn).toHaveClass(/active/);
  await expect(page.locator('.tool-btn-wrapper.is-pinned')).toHaveCount(0);
  await expect(page.locator('.pen-meta-badge')).toHaveText('2px');
  await expect(page.locator('#hover-pen-color-hex')).toHaveValue('#2563eb');
  const cursorA = await page
    .locator('#document-scroll-container')
    .evaluate((el) => el.style.cursor || getComputedStyle(el).cursor);
  expect(cursorA).toContain('url(');

  // Draw a stroke on Tab A after restoration and verify undo is enabled
  const boxA = await page.locator('.pdf-page-canvas').first().boundingBox();
  const drawX = boxA.x + boxA.width * 0.4;
  const drawY = Math.max(boxA.y + 125, 300);
  await page.mouse.move(drawX, drawY);
  await page.mouse.down();
  await page.mouse.move(drawX + 140, drawY + 35, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();

  // Switch to Tab B -> Highlighter, draw, switch back to Tab A -> Pen 2px #2563eb still intact
  await clickTab(page, 'tab-b.pdf');
  await expect(penBtn).toHaveClass(/active/);
  await expect(page.locator('.pen-meta-badge')).toHaveText('6px');
  await expect(page.locator('#hover-pen-color-hex')).toHaveValue('#ef4444');
  await hlBtn.click();
  await expect(hlBtn).toHaveClass(/active/);

  await clickTab(page, 'tab-a.pdf');
  await expect(penBtn).toHaveClass(/active/);
  await expect(hlBtn).not.toHaveClass(/active/);
  await expect(page.locator('.tool-btn-wrapper.is-pinned')).toHaveCount(0);

  // Read-only view round trip: open a read-only view of Tab A, verify it uses Select, return to Tab A -> Pen preserved!
  const tabADocId = await page.evaluate(() => document.querySelector('.doc-tab.active')?.getAttribute('data-tab-id'));
  expect(tabADocId).toBeTruthy();
  await page.evaluate((id) => window.app.openDocumentReadOnly(id), tabADocId);
  await expect(page.locator('.doc-tab.active')).toContainText('tab-a.pdf');
  await expect(page.locator('.toolbar-main-row .tool-btn[data-tool="select"]').first()).toHaveClass(/active/);
  await expect(penBtn).toBeDisabled();

  // Return to editable Tab A -> Pen active & enabled, NOT reset to Select!
  await page.locator(`.doc-tab[data-tab-id="${tabADocId}"]`).click();
  await expect(penBtn).toBeEnabled();
  await expect(penBtn).toHaveClass(/active/);
  await expect(page.locator('.pen-meta-badge')).toHaveText('2px');

  // Temporary Space hold-hand override across tab switch + stale keyup on destination tab
  await page.keyboard.down(' ');
  await expect(page.locator('.toolbar-main-row .tool-btn[data-tool="hand"]').first()).toHaveClass(/active/);
  // Switch to Tab B while holding Space
  await clickTab(page, 'tab-b.pdf');
  // Release Space on Tab B (stale keyup must NOT overwrite Tab B's Highlighter)
  await page.keyboard.up(' ');
  await expect(hlBtn).toHaveClass(/active/);
  // Return to Tab A -> Pen must be restored (NOT temporary Hand)
  await clickTab(page, 'tab-a.pdf');
  await expect(penBtn).toHaveClass(/active/);
  await expect(page.locator('.pen-meta-badge')).toHaveText('2px');
});

test('Custom shape slot options and badges stay synchronized and independent per tab', async ({
  editor: page,
}) => {
  await page.evaluate(() => {
    localStorage.setItem(
      'veditor_toolbar_layout',
      JSON.stringify({
        order: ['hand', 'select', 'slot_line_x', 'slot_pen_x', 'line', 'pen'],
        hidden: ['lasso'],
        customSlots: [
          {
            id: 'slot_line_x',
            tool: 'line',
            label: 'Custom Line',
            settings: { shapeColor: '#2563eb', shapeWidth: 3 },
            options: { snapAngle15: false, connectLines: false },
          },
          {
            id: 'slot_pen_x',
            tool: 'pen',
            label: 'Custom Pen',
            settings: { penColor: '#10b981', penWidth: 4 },
          },
        ],
      })
    );
  });
  await page.reload();

  await prepareAndOpenPdf(page, 'slot-a.pdf');
  const lineSlotBtn = page.locator('.tool-btn[data-slot-id="slot_line_x"]').first();
  const penSlotBtn = page.locator('.tool-btn[data-slot-id="slot_pen_x"]').first();
  const penSlotBadge = page.locator('.tool-btn-wrapper[data-slot-id="slot_pen_x"] .tool-slot-badge').first();

  // Tab A: toggle snapAngle15 and connectLines on custom line slot -> indicators must immediately update
  await lineSlotBtn.dblclick();
  const snapToggle = page.locator('[data-shape-opt="snapAngle15"]:visible').first();
  const connectToggle = page.locator('[data-shape-opt="connectLines"]:visible').first();
  await expect(snapToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(connectToggle).toHaveAttribute('aria-pressed', 'false');
  await snapToggle.click();
  await expect(snapToggle).toHaveAttribute('aria-pressed', 'true');
  await connectToggle.click();
  await expect(connectToggle).toHaveAttribute('aria-pressed', 'true');

  // Also set custom pen slot width to 2 on Tab A, then switch back to custom line slot so custom pen is INACTIVE
  await penSlotBtn.dblclick();
  await page.locator('.pen-readout').fill('2');
  await page.locator('.pen-readout').dispatchEvent('change');
  await expect(penSlotBadge).toHaveText('2');
  await lineSlotBtn.click();

  // Open Tab B: custom line slot must start at false/false and inactive custom pen slot badge must show preset 4
  await prepareAndOpenPdf(page, 'slot-b.pdf');
  await expect(penSlotBadge).toHaveText('4');
  await lineSlotBtn.dblclick();
  await expect(page.locator('[data-shape-opt="snapAngle15"]:visible').first()).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-shape-opt="connectLines"]:visible').first()).toHaveAttribute('aria-pressed', 'false');
  await page.mouse.click(10, 10);

  // Return to Tab A: inactive custom pen slot badge must restore to 2, and custom line slot toggles to true/true
  await clickTab(page, 'slot-a.pdf');
  await expect(penSlotBadge).toHaveText('2');
  await lineSlotBtn.dblclick();
  await expect(page.locator('[data-shape-opt="snapAngle15"]:visible').first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-shape-opt="connectLines"]:visible').first()).toHaveAttribute('aria-pressed', 'true');
});

test('pen thickness survives closing the editor and reopening in a fresh page', async ({ editor: page }) => {
  await prepareAndOpenPdf(page, 'before.pdf');
  await page.locator('.toolbar-main-row .tool-btn[data-tool="pen"]').first().dblclick();
  await page.locator('.pen-readout').fill('7');
  await page.locator('.pen-readout').dispatchEvent('change');
  await expect(page.locator('.pen-meta-badge')).toHaveText('7px');
  const url = page.url();
  await page.close();
  const next = await page.context().newPage();
  try {
    await next.addInitScript(() => { window.showOpenFilePicker = async () => [window.fixtureHandle]; });
    await next.goto(url);
    await prepareAndOpenPdf(next, 'after.pdf');
    await expect(next.locator('.pen-meta-badge')).toHaveText('7px');
  } finally {
    await next.close();
  }
});
