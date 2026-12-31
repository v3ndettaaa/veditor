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

for (const [readingTint, blend] of [['normal', 'multiply'], ['oled-dark', 'screen']]) {
  for (const straight of [false, true]) {
    test(`Rectangle highlight matches after release on ${readingTint} paper (straight: ${straight})`, async ({ editor: page }) => {
      await page.evaluate(({ readingTint, straight }) => {
        localStorage.setItem('veditor_app_settings', JSON.stringify({ readingTint }));
        localStorage.setItem('veditor_tool_settings', JSON.stringify({
          highlighterTipShape: 'rectangle', highlighterStraightLine: straight,
          highlighterPressureEnabled: false, highlighterWidth: 24,
        }));
        localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
          order: ['hand', 'highlighter'], hidden: ['lasso'], customSlots: [],
        }));
      }, { readingTint, straight });
      await page.reload();
      await prepareFile(page, 1);
      await openFile(page);
      await page.locator('.toolbar-main-row [data-tool="highlighter"]').first().click();
      const sheet = page.locator('.pdf-page-container.is-page-rendered').first();
      const box = await sheet.boundingBox();
      const x = Math.round(box.x + box.width * 0.4);
      const y = Math.round(Math.max(box.y + 125, 300));
      const capture = () => page.screenshot({ clip: { x: x - 24, y: y - 36, width: 140, height: 110 } });
      const beforeStart = () => page.screenshot({ clip: { x: x - 8, y: y - 3, width: 6, height: 6 } });
      const blank = await capture();
      const margin = straight && await beforeStart();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 180, y + (straight ? 0 : 66), { steps: 12 });
      const live = await capture();
      expect(live.equals(blank)).toBe(false);
      await page.mouse.up();
      await expect(page.locator('#floating-undo-btn')).toBeEnabled();
      expect((await capture()).equals(live)).toBe(true);
      if (straight) expect((await beforeStart()).equals(margin)).toBe(true);
    });
  }
  test(`Live PDF highlights match the committed layer on ${readingTint} paper`, async ({ editor: page }) => {
    await page.evaluate(readingTint => {
      localStorage.setItem('veditor_app_settings', JSON.stringify({ readingTint }));
      localStorage.setItem('veditor_tool_settings', JSON.stringify({ highlighterBlendMode: 'source-over' }));
      localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
        order: ['hand', 'highlighter'], hidden: ['lasso'], customSlots: [],
      }));
    }, readingTint);
    await page.reload();
    await prepareFile(page, 1);
    await openFile(page);
    await page.locator('.toolbar-main-row [data-tool="highlighter"]').first().click();
    const sheet = page.locator('.pdf-page-container.is-page-rendered').first();
    const live = sheet.locator('.scratchpad-canvas, .scratch-chunk-canvas:visible');
    const activeBlend = () => live.evaluateAll(canvases =>
      canvases.map(canvas => getComputedStyle(canvas).mixBlendMode).filter(mode => mode !== 'normal'));
    const box = await sheet.boundingBox();
    const x = box.x + box.width * 0.4;
    const y = Math.max(box.y + 125, 300);
    await page.mouse.move(x, y);
    await page.mouse.down();
    expect(await activeBlend()).toEqual([blend]);
    await page.mouse.move(x + 160, y, { steps: 8 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    expect(await activeBlend()).toEqual([blend]);
    await page.mouse.up();
    await expect(page.locator('#floating-undo-btn')).toBeEnabled();
    await expect(sheet.locator('.highlighter-canvas')).toHaveCSS('mix-blend-mode', blend);
    expect(await activeBlend()).toEqual([]);
  });
}

test('Wheel zoom stays in preview across spaced ticks and commits on release or idle', async ({ editor: page }) => {
  const start = Date.UTC(2026, 0, 1);
  await page.clock.install({ time: start });
  await page.reload();
  await prepareFile(page);
  await openFile(page);
  await page.clock.pauseAt(start + 60_000);
  const scroll = page.locator('#document-scroll-container');
  const wrapper = page.locator('.document-pages-wrapper');
  const first = page.locator('.pdf-page-container[data-page-index="0"]');
  const width = () => first.evaluate(el => el.offsetWidth);
  const preview = () => wrapper.evaluate(el => el.classList.contains('is-zoom-previewing'));
  const wheel = deltaY => scroll.dispatchEvent('wheel', { ctrlKey: true, deltaY, clientX: 620, clientY: 430 });
  const initial = await width();
  await page.keyboard.down('Control');
  await wheel(-10);
  await page.clock.runFor(80);
  expect(await preview()).toBe(true);
  expect(await width()).toBe(initial);
  await wheel(-10);
  await page.keyboard.up('Control');
  expect(await preview()).toBe(false);
  expect(await width()).toBeGreaterThan(initial);

  // A trackpad pinch can send Ctrl+wheel without a corresponding keyup.
  await wheel(20);
  await page.clock.runFor(200);
  expect(await preview()).toBe(false);
  expect(await width()).toBe(initial);

  // Release before the first animation frame.
  await page.keyboard.down('Control');
  await wheel(-10);
  await page.keyboard.up('Control');
  expect(await width()).toBeGreaterThan(initial);
});

test('Pen strokes can be undone and redone with shortcuts', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  // Stay below the eight-point draw-and-hold threshold. A snapped shape has two undo steps.
  await draw(page, 4);
  await page.keyboard.press('Control+z');
  await expect(page.locator('#floating-undo-btn')).toBeDisabled();
  await expect(page.locator('#floating-redo-btn')).toBeEnabled();
  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();
  await expect(page.locator('#floating-redo-btn')).toBeDisabled();
});

test('save, refocus, tool changes and a new pen contact reuse the ink already on the page', async ({ editor: page }) => {
  const size = await prepareFile(page, 1);
  await openFile(page);
  await draw(page);
  const chunk = page.locator('.pdf-page-container .annot-chunk-canvas:visible').first();
  const canvas = await chunk.count() ? chunk : page.locator('.pdf-page-container .annotation-canvas:not(.highlighter-canvas, .hl-chunk-canvas, .annot-chunk-canvas)').first();
  await canvas.evaluate(el => {
    const ctx = el.getContext('2d');
    const clear = ctx.clearRect.bind(ctx);
    el.dataset.clears = '0';
    ctx.clearRect = (...args) => {
      el.dataset.clears = String(Number(el.dataset.clears) + 1);
      clear(...args);
    };
  });
  await save(page, size);
  await expect(page.locator('#header-save-btn')).toHaveClass(/is-clean/);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
  await page.locator('.toolbar-main-row [data-tool="hand"]').first().click();
  await page.locator('.toolbar-main-row [data-tool="pen"]').first().click();
  await page.mouse.move(700, 480);
  await page.mouse.down();
  await page.mouse.move(805, 500, { steps: 4 });
  await page.mouse.up();
  await expect(canvas).toHaveAttribute('data-clears', '0');
  await expect(page.locator('#header-save-btn')).toHaveClass(/is-dirty/);
  await page.locator('#floating-undo-btn').click();
  await expect(canvas).not.toHaveAttribute('data-clears', '0');
});

async function setInkTestZoom(page, percent) {
  const trigger = page.locator('#view-expand-btn');
  const popover = page.locator('#app-view-controls .vc-popover');
  const input = page.locator('#view-zoom-input');
  await trigger.click();
  await expect(popover).toBeVisible();
  // fill() alone does not wait for the opening animation to settle.
  await expect(popover).not.toHaveClass(/is-opening/);
  await input.click();
  await expect(input).toBeFocused();
  await input.fill(String(percent));
  await expect(input).toHaveValue(String(percent));
  await input.press('Enter');
  await expect(trigger).toHaveText(`${percent}%`);
  await trigger.click();
  await expect(popover).toBeHidden();
  await expect(page.locator('.annot-chunk-canvas').first())
    .toHaveAttribute('data-base-zoom', String(percent / 100));
}

for (const [width, zoom] of [[3], [50], [50, 600]]) {
  test(`live pressure ink matches the final tip at width ${width}, zoom ${zoom ?? 'fit'}`, async ({ editor: page }) => {
    await page.evaluate(penWidth => localStorage.setItem('veditor_tool_settings', JSON.stringify({
      penWidth, penMode: 'pressure', strokeSmoothing: 'none',
    })), width);
    await page.reload();
    await prepareFile(page, 1);
    await openFile(page);
    if (zoom) await setInkTestZoom(page, zoom);
    await page.locator('.toolbar-main-row [data-tool="pen"]').first().click();
    const cdp = await page.context().newCDPSession(page);
    const point = (type, x, y, force) => cdp.send('Input.dispatchMouseEvent', {
      type, x, y, force, pointerType: 'pen', button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
    });
    await point('mousePressed', 500, 360, 0.3);
    await point('mouseMoved', 650, 360, 0.8);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await point('mouseMoved', 650, 510, 0.5);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bounds = live => page.evaluate(live => {
      const chunk = document.querySelector(live ? '.scratch-chunk-canvas' : '.annot-chunk-canvas');
      const canvas = chunk?.width > 1 && chunk.style.display === 'block' ? chunk : document.querySelector(live
        ? '.pdf-page-container .scratchpad-canvas'
        : '.pdf-page-container .annotation-canvas:not(.highlighter-canvas,.hl-chunk-canvas,.annot-chunk-canvas)');
      const { width, height } = canvas;
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, width, height).data;
      let bottom = 0, count = 0, corner = 0;
      const rect = canvas.getBoundingClientRect();
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] < 128) continue;
        const x = rect.left + (i >> 2) % width * rect.width / width;
        const y = rect.top + Math.floor((i >> 2) / width) * rect.height / height;
        bottom = Math.max(bottom, y);
        if (x >= 642 && y <= 368) corner++;
        count++;
      }
      return { bottom, count, corner };
    }, live);
    const live = await bounds(true);
    await point('mouseReleased', 650, 510, 0);
    const final = await bounds(false);
    expect(live.count).toBeGreaterThan(width * 200);
    expect(live.bottom).toBeGreaterThanOrEqual(509);
    expect(Math.abs(live.bottom - final.bottom)).toBeLessThanOrEqual(1);
    expect(Math.abs(live.corner - final.corner)).toBeLessThan(10);
    expect(Math.abs(live.count - final.count)).toBeLessThan(final.count * 0.03);
    expect((await bounds(true)).count).toBe(0);
  });
}

test('stylus lift-off events with zero buttons or zero pressure never extend the stroke tail', async ({ editor: page }) => {
  await page.evaluate(() => localStorage.setItem('veditor_tool_settings', JSON.stringify({
    penWidth: 6, penMode: 'pressure', strokeSmoothing: 'subtle',
  })));
  await page.reload();
  await prepareFile(page, 1);
  await openFile(page);
  await page.locator('.toolbar-main-row [data-tool="pen"]').first().click();
  const cdp = await page.context().newCDPSession(page);
  const point = (type, x, y, force, buttons) => {
    const b = buttons ?? (type === 'mouseReleased' ? 0 : 1);
    return cdp.send('Input.dispatchMouseEvent', {
      type, x, y, force, pointerType: 'pen', button: type === 'mouseMoved' && b === 0 ? 'none' : 'left',
      buttons: b, clickCount: 1,
    });
  };

  await point('mousePressed', 460, 380, 0.5, 1);
  for (let i = 1; i <= 8; i++) {
    await point('mouseMoved', 460 + i * 20, 380, 0.55, 1);
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const maxInkX = live => page.evaluate(live => {
    const chunk = document.querySelector(live ? '.scratch-chunk-canvas' : '.annot-chunk-canvas');
    const canvas = chunk?.width > 1 && chunk.style.display === 'block' ? chunk : document.querySelector(live
      ? '.pdf-page-container .scratchpad-canvas'
      : '.pdf-page-container .annotation-canvas:not(.highlighter-canvas,.hl-chunk-canvas,.annot-chunk-canvas)');
    const { width, height } = canvas;
    const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const rect = canvas.getBoundingClientRect();
    let maxX = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 40) continue;
      const x = rect.left + ((i >> 2) % width) * rect.width / width;
      if (x > maxX) maxX = x;
    }
    return maxX;
  }, live);

  const liveEnd = await maxInkX(true);
  // Simulate trailing tablet lift-off events with zero buttons and zero pressure before pointerup.
  await point('mouseMoved', 680, 380, 0.3, 0);
  await point('mouseMoved', 700, 380, 0, 1);
  await point('mouseReleased', 700, 380, 0, 0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const finalEnd = await maxInkX(false);
  expect(Math.abs(finalEnd - liveEnd)).toBeLessThanOrEqual(1);
});

test('pen contact after scrolling at high zoom moves only the live layer until release', async ({ editor: page }) => {
  await prepareFile(page, 1);
  await openFile(page);
  await draw(page);
  await setInkTestZoom(page, 600);
  const chunk = page.locator('.annot-chunk-canvas').first();
  const { before, during, live } = await page.evaluate(() => {
    const scroll = document.querySelector('#document-scroll-container');
    const canvas = document.querySelector('.scratchpad-canvas');
    const detail = document.querySelector('.annot-chunk-canvas');
    const before = detail.dataset.offsetY;
    // Touch down in the same turn, before the delayed viewport update.
    scroll.scrollTop = Number(before) > 1200 ? 0 : scroll.scrollHeight;
    const fire = type => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 77, isPrimary: true,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.7, clientX: 580, clientY: 400,
    }));
    fire('pointerdown');
    const live = document.querySelector('.scratch-chunk-canvas').dataset.offsetY;
    const during = detail.dataset.offsetY;
    fire('pointerup');
    return { before, during, live };
  });
  expect(live).not.toBe(before);
  expect(during).toBe(before);
  await expect(chunk).toHaveAttribute('data-offset-y', live);
  await expect.poll(() => chunk.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.getContext('2d').getImageData(
      (580 - box.left) * el.width / box.width, (400 - box.top) * el.height / box.height, 1, 1
    ).data[3];
  })).toBeGreaterThan(0);
});

test('PDF parsing can start and finish while animation frames are suspended', async ({ editor: page }) => {
  await prepareFile(page);
  await page.evaluate(() => {
    window.restoreFrames = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
    document.getElementById('shelf-import-file-btn').click();
  });
  try {
    await page.waitForFunction(() =>
      parseInt(document.getElementById('pdf-loading-pct').textContent, 10) > 28,
      undefined, { polling: 50, timeout: 5000 });
  } finally {
    await page.evaluate(() => {
      window.requestAnimationFrame = window.restoreFrames;
      delete window.restoreFrames;
    });
  }
  await expect(page.locator('.doc-tab-title').first()).toContainText('sample.pdf');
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

async function countIdbStore(page, storeName) {
  return page.evaluate(async (name) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('veditor-db');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(name, 'readonly');
        const req = tx.objectStore(name).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }, storeName);
}

test('AutoRecover restores unsaved ink after unexpected close and clears snapshot after Save', async ({ editor: page }) => {
  const baseURL = new URL(page.url()).origin;
  await page.addInitScript(() => {
    window.__arIntervals = [];
    const origSetInterval = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (typeof fn === 'function' && Number(ms) >= 60_000) {
        window.__arIntervals.push(fn);
      }
      return origSetInterval(fn, ms, ...args);
    };
  });
  await page.goto('/');
  await expect(page.locator('#shelf-import-file-btn')).toBeVisible();

  const origSize = await prepareFile(page);
  await openFile(page);
  await draw(page);
  await save(page, origSize);
  await expect.poll(() => countIdbStore(page, 'documents'), { timeout: 10_000 }).toBeGreaterThan(0);
  const sizeAfterSave1 = await page.evaluate(async () => (await window.fixtureHandle.getFile()).size);

  // Draw unsaved stroke B and trigger the real AutoRecover cycle callback
  await draw(page);
  await page.evaluate(async () => {
    for (const fn of window.__arIntervals) {
      await fn();
    }
  });
  await expect.poll(() => countIdbStore(page, 'autorecover'), { timeout: 10_000 }).toBe(1);

  // Simulate abrupt close without saving
  const context = page.context();
  await page.close();

  const recoveredPage = await context.newPage();
  const errors = [];
  recoveredPage.on('pageerror', (e) => errors.push(e.message));
  await recoveredPage.route('**/*', (route) => {
    const u = new URL(route.request().url());
    return u.origin === baseURL ? route.continue() : route.abort();
  });
  await recoveredPage.evaluate(() => {});
  await recoveredPage.addInitScript(() => {
    localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
      order: ['hand', 'pen'], hidden: ['lasso'], customSlots: [],
    }));
  });
  await recoveredPage.goto(baseURL);
  await recoveredPage.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    window.fixtureHandle = await root.getFileHandle('sample.pdf');
  });

  const dialog = recoveredPage.locator('.app-dialog.is-autorecover');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog).toContainText('sample.pdf');
  await dialog.locator('[data-dialog-action="restore"]').click();

  await recoveredPage.waitForFunction(() =>
    document.querySelector('.pdf-page-canvas')?.width > 300 &&
    document.querySelector('#pdf-loading-overlay').classList.contains('is-hidden'));
  await expect(recoveredPage.locator('#header-save-btn')).toHaveClass(/is-dirty/);

  // Save recovered stroke B and verify snapshot is cleared
  await save(recoveredPage, sizeAfterSave1);
  await expect.poll(() => countIdbStore(recoveredPage, 'autorecover'), { timeout: 10_000 }).toBe(0);

  // Reload and confirm sample.pdf reopens cleanly and AutoRecover dialog does NOT reappear
  await recoveredPage.reload();
  await expect(recoveredPage.locator('.doc-tab-title').first()).toContainText('sample.pdf');
  await expect(recoveredPage.locator('#header-save-btn')).toHaveClass(/is-clean/);
  await recoveredPage.waitForTimeout(400);
  await expect(recoveredPage.locator('.app-dialog.is-autorecover')).toHaveCount(0);
  expect(errors).toEqual([]);
  await recoveredPage.close();
});

test('Reopening from Recent preserves persisted handle and supports subsequent incremental Save', async ({ editor: page }) => {
  const baseURL = new URL(page.url()).origin;
  const origSize = await prepareFile(page);
  await openFile(page);
  await draw(page);
  await save(page, origSize);
  await expect.poll(() => countIdbStore(page, 'recent'), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => countIdbStore(page, 'documents'), { timeout: 10_000 }).toBeGreaterThan(0);
  const sizeAfterSave1 = await page.evaluate(async () => (await window.fixtureHandle.getFile()).size);

  const context = page.context();
  await page.close();

  const nextPage = await context.newPage();
  const errors = [];
  nextPage.on('pageerror', (e) => errors.push(e.message));
  await nextPage.route('**/*', (route) => {
    const u = new URL(route.request().url());
    return u.origin === baseURL ? route.continue() : route.abort();
  });
  await nextPage.addInitScript(() => {
    localStorage.setItem('veditor_toolbar_layout', JSON.stringify({
      order: ['hand', 'pen'], hidden: ['lasso'], customSlots: [],
    }));
  });
  await nextPage.goto(baseURL);
  await nextPage.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    window.fixtureHandle = await root.getFileHandle('sample.pdf');
  });

  const card = nextPage.locator('.shelf-doc-card, .shelf-recent-card').filter({ hasText: 'sample' }).first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.click();

  await nextPage.waitForFunction(() =>
    document.querySelector('.pdf-page-canvas')?.width > 300 &&
    document.querySelector('#pdf-loading-overlay').classList.contains('is-hidden'),
    { timeout: 15_000 });
  await expect(nextPage.locator('.doc-tab-title').first()).toContainText('sample.pdf');
  await expect(nextPage.locator('#header-save-btn')).toHaveClass(/is-clean/);

  await draw(nextPage);
  await expect(nextPage.locator('#header-save-btn')).toHaveClass(/is-dirty/);
  await save(nextPage, sizeAfterSave1);
  expect(errors).toEqual([]);
  await nextPage.close();
});

test('Editable browser Save As exports incrementally without modifying original or clearing dirty state', async ({ editor: page }) => {
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    window.saveAsHandle = await root.getFileHandle('copy.pdf', { create: true });
    window.showSaveFilePicker = async () => window.saveAsHandle;
  });
  const origSize = await prepareFile(page);
  await openFile(page);

  // Save #1 & Save #2 consecutively
  await draw(page);
  await save(page, origSize);
  const sizeAfter1 = await page.evaluate(async () => (await window.fixtureHandle.getFile()).size);
  await draw(page);
  await save(page, sizeAfter1);

  const origBeforeSaveAs = await page.evaluate(async () => {
    const f = await window.fixtureHandle.getFile();
    return Array.from(new Uint8Array(await f.arrayBuffer()));
  });

  // Draw unsaved stroke #3, then export via Save As (default editable PDF)
  await draw(page);
  await expect(page.locator('#header-save-btn')).toHaveClass(/is-dirty/);
  await page.locator('#header-saveas-btn').click();
  await page.locator('#saveas-submit').waitFor({ state: 'visible' });
  await page.locator('#saveas-submit').click();

  await expect.poll(() => page.evaluate(async () => (await window.saveAsHandle.getFile()).size), { timeout: 15_000 }).toBeGreaterThan(origBeforeSaveAs.length);
  await expect(page.locator('#pdf-loading-overlay')).toHaveClass(/is-hidden/, { timeout: 15_000 });

  // Original file must remain byte-for-byte unchanged and Save button must stay dirty
  const origAfterSaveAs = await page.evaluate(async () => {
    const f = await window.fixtureHandle.getFile();
    return Array.from(new Uint8Array(await f.arrayBuffer()));
  });
  expect(origAfterSaveAs).toEqual(origBeforeSaveAs);
  await expect(page.locator('#header-save-btn')).toHaveClass(/is-dirty/);

  // Exported copy must be a valid PDF containing all 3 ink annotations
  const copyBytes = await page.evaluate(async () => {
    const f = await window.saveAsHandle.getFile();
    return Array.from(new Uint8Array(await f.arrayBuffer()));
  });
  const parsed = await PDFDocument.load(Uint8Array.from(copyBytes));
  expect(parsed.getPageCount()).toBe(3);
  const annots = parsed.getPage(0).node.Annots();
  const ink = annots.asArray().map((ref) => parsed.context.lookup(ref))
    .filter((d) => d.get(PDFName.of('Subtype')) === PDFName.of('Ink'));
  expect(ink).toHaveLength(3);
});

test('Saving after a thumbnail deletion writes the new page count to disk', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  await openSidebar(page);
  await expect(page.locator('.thumbnail-card')).toHaveCount(3);
  await page.locator('#sidebar-select-toggle').click();
  await expect(page.locator('.thumbnail-card.is-active')).toHaveAttribute('data-page', '0');
  await page.locator('#sidebar-sel-delete-btn').click();
  await expect(page.locator('.thumbnail-card')).toHaveCount(2);
  const saveButton = page.locator('#header-save-btn');
  await expect(saveButton).toHaveClass(/is-dirty/);
  await saveButton.click();
  await expect(saveButton).not.toHaveClass(/is-dirty/);
  const bytes = await page.evaluate(async () =>
    Array.from(new Uint8Array(await (await window.fixtureHandle.getFile()).arrayBuffer())));
  const saved = await PDFDocument.load(Uint8Array.from(bytes));
  expect(saved.getPageCount()).toBe(2);
});

test('Backspace leaves a library folder but edits search text normally', async ({ editor: page }) => {
  await page.locator('[data-open-folder]').first().click();
  const back = page.locator('#shelf-back-btn');
  await expect(back).toBeVisible();
  await page.locator('#shelf-search-toggle-btn').click();
  const search = page.locator('#library-search-input');
  await search.fill('ab');
  await search.press('Backspace');
  await expect(search).toHaveValue('a');
  await expect(back).toBeVisible();
  await search.press('Escape');
  await back.focus();
  await page.keyboard.press('Shift+Backspace');
  await expect(back).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(back).toHaveCount(0);
  await expect(page.locator('#shelf-new-notebook-btn')).toBeVisible();
});

for (const language of ['en', 'fa']) {
  test('Cover direction follows ' + language + ' and can be reversed', async ({ editor: page }) => {
    await page.evaluate(language => localStorage.setItem('veditor_app_settings', JSON.stringify({
      language, theme: language === 'fa' ? 'dark' : 'light',
    })), language);
    await page.reload();
    await page.locator('#shelf-new-notebook-btn').click();
    const flip = page.locator('#nb-flip-cover');
    const mirror = page.locator('#nb-rail-cover-art g[transform*="scale(-1 1)"]');
    await expect(flip).not.toBeChecked();
    await expect(mirror).toHaveCount(language === 'fa' ? 1 : 0);
    await page.locator('#nb-cover-text').fill('Notebook');
    await flip.check();
    await expect(mirror).toHaveCount(language === 'fa' ? 0 : 1);
    await expect(page.locator('#nb-rail-cover-art [data-cover-inscription]')).toContainText('Notebook');
    await expect(mirror.locator('text')).toHaveCount(0);
  });
}

test('A read-only tab shares the PDF base and leaves the editable tab and its ink usable', async ({ editor: page }) => {
  const size = await prepareFile(page);
  await page.evaluate(() => {
    const app = window.app;
    const load = app.loadPDF.bind(app);
    app.loadPDF = async (...args) => {
      if (args[4]?.readOnly) {
        window.sharedPdf = args[1] === window.originalPdf;
      } else {
        window.originalPdf = args[1];
      }
      return load(...args);
    };
  });
  await openFile(page);
  await draw(page, 4);
  const id = await page.locator('.doc-tab.active[data-tab-id]').first().getAttribute('data-tab-id');
  await page.evaluate(id => window.app.openDocumentReadOnly(id), id);
  await expect(page.locator('.doc-tab.active[data-tab-id^="readonly:"]').first()).toBeVisible();
  expect(await page.evaluate(() => window.sharedPdf)).toBe(true);
  await page.locator('.doc-tab.active [data-close-tab]').first().click();
  await expect(page.locator('.doc-tab.active').first()).toHaveAttribute('data-tab-id', id);
  await expect(page.locator('#floating-undo-btn')).toBeEnabled();
  await save(page, size);
  const saved = await PDFDocument.load(Uint8Array.from(await page.evaluate(async () =>
    Array.from(new Uint8Array(await (await window.fixtureHandle.getFile()).arrayBuffer())))));
  const ink = saved.getPage(0).node.Annots().asArray().map(ref => saved.context.lookup(ref))
    .filter(dict => dict.get(PDFName.of('Subtype')) === PDFName.of('Ink'));
  expect(ink).toHaveLength(1);
});
