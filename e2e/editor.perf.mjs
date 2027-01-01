import { unlink, writeFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { makePdfFixture } from '../scripts/pdf-fixture.mjs';
import { test, openFile, draw, save, openSidebar } from './editor.mjs';

async function stage(page, path, pages, scanned) {
  const bytes = await makePdfFixture(pages, scanned);
  await writeFile(path, bytes);
  try {
    const input = await page.evaluateHandle(() => {
      const el = document.createElement('input');
      el.type = 'file';
      return document.body.appendChild(el);
    });
    await input.setInputFiles(path);
    await input.evaluate(async el => {
      const root = await navigator.storage.getDirectory();
      window.fixtureHandle = await root.getFileHandle('sample.pdf', { create: true });
      await el.files[0].stream().pipeTo(await window.fixtureHandle.createWritable());
      el.remove();
    });
  } finally {
    await unlink(path);
  }
  return bytes.length;
}

async function measure(page, action) {
  await page.evaluate(() => {
    const start = performance.now();
    const frames = [];
    let previous = start;
    let peak = 0;
    let id;
    function tick() {
      const now = performance.now();
      frames.push(now - previous);
      previous = now;
      peak = Math.max(peak, performance.memory.usedJSHeapSize);
      id = requestAnimationFrame(tick);
    }
    id = requestAnimationFrame(tick);
    window.finishSample = () => {
      cancelAnimationFrame(id);
      tick();
      cancelAnimationFrame(id);
      frames.sort((a, b) => a - b);
      return {
        elapsedMs: Math.round(previous - start),
        p95FrameGapMs: Math.round(frames[Math.ceil(frames.length * 0.95) - 1]),
        maxFrameGapMs: Math.round(frames.at(-1)),
        peakJsHeapMiB: Math.round(peak / 1048576),
      };
    };
  });
  await action();
  return page.evaluate(() => window.finishSample());
}

for (const [name, pages, scanned] of [['text', 700, false], ['scan', 256, true]]) {
  test(name + ' PDF benchmark', async ({ editor: page }, info) => {
    const bytes = await stage(page, info.outputPath('sample.pdf'), pages, scanned);
    const metrics = {};
    metrics.open = await measure(page, () => openFile(page));
    metrics.ink = await measure(page, () => draw(page));
    metrics.save = await measure(page, () => save(page, bytes));
    await page.locator('[data-tool="hand"]').first().click();
    await page.mouse.move(620, 430);

    async function wheel(zoom = false) {
      if (zoom) await page.keyboard.down('Control');
      for (let i = 0; i < 24; i++) await page.mouse.wheel(0, zoom ? (i < 12 ? -10 : 10) : 76);
      if (zoom) await page.keyboard.up('Control');
      // Include the final wheel event and deferred rendering in the sample.
      await page.waitForTimeout(300);
    }

    const scroll = page.locator('#document-scroll-container');
    const initial = await scroll.evaluate(el => el.scrollTop);
    metrics.scroll = await measure(page, () => wheel());
    expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(initial);
    // Equal in/out inputs should enter preview and then return to a settled view.
    await page.evaluate(() => {
      const wrapper = document.querySelector('.document-pages-wrapper');
      window.previewCount = 0;
      window.observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.oldValue?.includes('is-zoom-previewing')) window.previewCount++;
        }
      });
      window.observer.observe(wrapper, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    });
    metrics.zoom = await measure(page, () => wheel(true));
    await expect(page.locator('.document-pages-wrapper')).not.toHaveClass(/is-zoom-previewing/);
    metrics.zoom.previewExits = await page.evaluate(() => {
      window.observer.disconnect();
      return window.previewCount;
    });
    expect(metrics.zoom.previewExits).toBeGreaterThan(0);

    // Cross the preload boundary, then reverse without an idle pause.
    // A short wheel burst alone only exercises pages that were already hot.
    metrics.fling = await measure(page, () => scroll.evaluate(async el => {
      for (const step of [85, -85]) {
        for (let frame = 0; frame < 180; frame++) {
          el.scrollTop += step;
          await new Promise(requestAnimationFrame);
        }
      }
    }));
    await page.waitForTimeout(500);
    await openSidebar(page);
    const sidebar = page.locator('#sidebar-tab-content');
    await sidebar.hover();
    const top = await sidebar.evaluate(el => el.scrollTop);
    metrics.sidebar = await measure(page, () => wheel());
    expect(await sidebar.evaluate(el => el.scrollTop)).toBeGreaterThan(top);

    const report = { name, pages, bytes, browser: page.context().browser().version(), metrics };
    console.table(metrics);
    await writeFile(info.outputPath('metrics.json'), JSON.stringify(report, null, 2));
  });
}
