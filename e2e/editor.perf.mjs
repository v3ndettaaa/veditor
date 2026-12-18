import { unlink, writeFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { test, openFile, draw, save, openSidebar } from './editor.mjs';

// Each scan is a separate uncompressed PDF object. Reuse the source pixels
// in the generator to keep fixture creation out of the renderer and timings.
async function stage(page, path, pages, scanned) {
  const pdf = await PDFDocument.create();
  const pixels = new Uint8Array(1024 * 1024);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 31 + (i >> 10)) % 256;
  for (let i = 0; i < pages; i++) {
    const sheet = pdf.addPage([612, 792]);
    if (scanned) {
      const image = pdf.context.stream(pixels, {
        Type: 'XObject', Subtype: 'Image', Width: 1024, Height: 1024,
        ColorSpace: 'DeviceGray', BitsPerComponent: 8,
      });
      sheet.node.setXObject(PDFName.of('Scan'), pdf.context.register(image));
      sheet.node.addContentStream(pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Scan Do Q')));
    }
    sheet.drawText('Page ' + (i + 1), { x: 40, y: 740 });
  }
  const bytes = await pdf.save();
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
