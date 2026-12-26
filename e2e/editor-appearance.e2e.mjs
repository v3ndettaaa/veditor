import { expect } from '@playwright/test';
import { test, prepareFile, openFile, openSidebar } from './editor.mjs';

for (const theme of ['dark', 'light']) {
  test(`hover preserves button shapes, ink colors and disabled states in ${theme} mode`, async ({ editor: page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(theme => localStorage.setItem('veditor_app_settings', JSON.stringify({
      theme, language: theme === 'light' ? 'fa' : 'en'
    })), theme);
    await page.reload();
    await expect(page.locator('body')).toHaveClass(new RegExp(`theme-${theme}`));
    await prepareFile(page, 1);
    await openFile(page);

    const hover = async (selector, change = 'background-color') => {
      const button = page.locator(selector).first();
      const read = el => {
        const s = getComputedStyle(el);
        return { radius: s.borderRadius, 'background-color': s.backgroundColor, image: s.backgroundImage,
          'box-shadow': s.boxShadow, border: s.borderColor, color: s.color };
      };
      const before = await button.evaluate(read);
      await button.hover();
      if (change) await expect(button).not.toHaveCSS(change, before[change]);
      const after = await button.evaluate(read);
      expect(after.radius).toBe(before.radius);
      expect(after.image).toBe('none');
      return { before, after };
    };

    await hover('.doc-tab-add');
    await hover('#header-saveas-btn');
    const save = await hover('#header-save-btn:disabled', null);
    expect(save.after).toEqual(save.before);

    await openSidebar(page);
    const close = await hover('.sidebar-close-btn');
    expect(parseFloat(close.after.radius)).toBeGreaterThanOrEqual(15);
    await page.locator('.sidebar-close-btn').click();
    await page.locator('.toolbar-main-row [data-tool="pen"]').first().dblclick();
    const swatch = await hover('.is-pinned .color-swatch:not(.active)', 'box-shadow');
    expect(swatch.after.radius).toBe('50%');
    expect(swatch.after['background-color']).toBe(swatch.before['background-color']);
  });
}

test('hover animates only the tool surface and respects reduced motion', async ({ editor: page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await prepareFile(page, 1);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  const glyph = pen.locator(':scope > svg');
  const hand = page.locator('.toolbar-main-row [data-tool="hand"]').first();
  await hand.hover();
  const bounds = await pen.boundingBox();
  await pen.hover();
  await expect.poll(() => pen.evaluate(el => getComputedStyle(el, '::before').opacity)).toBe('1');
  await expect(glyph).toHaveCSS('translate', 'none');
  await expect(glyph).toHaveCSS('rotate', 'none');
  expect(await pen.boundingBox()).toEqual(bounds);
  await hand.hover();
  await pen.hover();
  await hand.hover();
  await expect(glyph).toHaveCSS('translate', 'none');
  await expect(glyph).toHaveCSS('rotate', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pen.hover();
  await expect(glyph).toHaveCSS('translate', 'none');
  await expect(glyph).toHaveCSS('rotate', 'none');
  expect(await pen.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
});

for (const language of ['en', 'fa']) {
  test(`sidebar tabs, multi-select alignment and bookmark contrast in ${language}`, async ({ editor: page }) => {
    await page.evaluate(language => localStorage.setItem('veditor_app_settings', JSON.stringify({
      language, theme: language === 'en' ? 'dark' : 'light', uiDensity: 'compact', accentColor: '#db5445',
    })), language);
    await page.reload();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await prepareFile(page, 2);
    await openFile(page);
    await openSidebar(page);
    const toggle = page.locator('#sidebar-select-toggle');
    await toggle.hover();
    await expect(toggle).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const offset = await toggle.evaluate(el => {
      const button = el.getBoundingClientRect();
      const icon = el.querySelector('svg').getBoundingClientRect();
      return [icon.x - button.x + (icon.width - button.width) / 2, icon.y - button.y + (icon.height - button.height) / 2];
    });
    expect(offset).toEqual([0, 0]);
    const bookmark = page.locator('.thumbnail-bookmark-btn').first();
    await expect(bookmark).toHaveCSS('opacity', '1');
    await expect(bookmark).toHaveCSS('background-color', /^rgb\(/);
    await bookmark.click();
    await expect(bookmark).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#sidebar-tab-thumbnails').press(language === 'en' ? 'ArrowRight' : 'ArrowLeft');
    await expect(page.locator('#sidebar-tab-outline')).toBeFocused();
    await expect(page.locator('.bookmark-item')).toHaveCount(1);
    await expect(page.locator('#sidebar-tab-content')).toHaveCSS('animation-name', 'sidebarReveal');
    await expect(page.locator('#app-sidebar')).toHaveCSS('--tab-delta', language === 'fa' ? '-1' : '1');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('#sidebar-tab-annotations').hover();
    for (const id of ['outline', 'annotations']) {
      const tab = page.locator(`#sidebar-tab-${id}`);
      const shape = await tab.evaluate(el => {
        const surface = getComputedStyle(el, '::before');
        return [parseFloat(surface.width), parseFloat(surface.height), el.clientWidth];
      });
      expect(shape[0]).toBe(shape[1]);
      expect(shape[0]).toBeLessThan(shape[2]);
    }
    const title = page.locator('#custom-bookmark-input');
    const restingBorder = await title.evaluate(el => getComputedStyle(el).borderColor);
    await title.click();
    await expect(title).toHaveCSS('outline-style', 'none');
    await expect(title).not.toHaveCSS('border-color', restingBorder);
    await title.press('Tab');
    await expect(page.locator('#add-page-bookmark-btn')).toBeFocused();
    for (const tab of ['annotations', 'search', 'history']) {
      await page.locator(`#sidebar-tab-${tab}`).click();
      await expect(page.locator(`#sidebar-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('#sidebar-tab-content')).toHaveCSS('animation-name', 'none');
    }
    await toggle.click();
    await expect(page.locator('.thumbnail-list')).toHaveClass(/is-selection-mode/);
  });
}

test('zoom trigger keeps just the chevron and percentage, and profile actions have equal size', async ({ editor: page }) => {
  await prepareFile(page, 1);
  await openFile(page);
  const trigger = page.locator('#view-expand-btn');
  await expect(trigger.locator('svg')).toHaveCount(1);
  await expect(trigger.locator('.view-expand-chevron svg')).toBeVisible();
  await expect(trigger).toHaveText(/^\s*\d+%\s*$/);
  await trigger.click();
  await expect(page.locator('#view-zoom-input')).toBeVisible();
  await trigger.click();
  await page.locator('#header-settings-btn').click();
  await page.locator('.settings-tab-btn[data-tab="toolbar"]').click();
  await page.locator('[data-profile-op="rename"]').click();
  await expect(page.locator('#sg-profile-name-input')).toBeFocused();
  const actions = page.locator('#sg-profile-form button');
  await expect(actions).toHaveCount(2);
  const [save, cancel] = await actions.evaluateAll(buttons => buttons.map(b => [b.offsetWidth, b.offsetHeight]));
  expect(save).toEqual(cancel);
  await page.locator('[data-profile-cancel]').click();
  await expect(page.locator('#sg-profile-form')).toHaveCount(0);
});

test('editor icon previews match the toolbar and persist across reloads', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"] > svg').first();
  const header = page.locator('#header-settings-btn');
  const original = await header.innerHTML();
  await header.click();
  const cards = page.locator('[data-set-icon-style]');
  await expect(cards).toHaveCount(6);
  for (const style of ['legacy', 'colored', 'ph', 'material-symbols', 'tabler', 'lucide']) {
    const card = page.locator(`[data-set-icon-style="${style}"]`);
    await expect(card.locator('.sg-icon-prev-btn > svg')).toHaveCount(6);
    await card.press('Enter');
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    await expect(card).toBeFocused();
    if (style === 'colored' || style === 'legacy') {
      await expect(pen).toHaveClass(/tool-ink-icon/);
      expect(await pen.evaluate(el => el.classList.contains('is-filled-accent'))).toBe(style === 'legacy');
    } else {
      await expect(pen).toHaveAttribute('data-icon-family', style);
      await expect(card.locator('[data-icon-family]')).toHaveCount(6);
      const path = el => el.querySelector('path').getAttribute('d');
      expect(await pen.evaluate(path)).toBe(await card.locator('svg').first().evaluate(path));
    }
  }
  expect(await header.innerHTML()).toBe(original);
  await page.reload();
  await page.locator('#shelf-settings-btn:visible, #header-settings-btn:visible').first().click();
  await expect(page.locator('[data-set-icon-style="lucide"]')).toHaveAttribute('aria-pressed', 'true');
});

test('the first page contact dismisses a pinned brush without drawing or editing the PDF', async ({ editor: page }) => {
  await prepareFile(page, 1);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  const card = page.locator('.toolbar-popover-layer .gn-popover.is-pinned');
  const undo = page.locator('#floating-undo-btn');
  const canvas = page.locator('.pdf-page-container .scratchpad-canvas').first();
  const box = await canvas.boundingBox();
  const x = Math.round(box.x + box.width * 0.66);
  const y = 550;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  for (const pointerType of ['mouse', 'pen', 'touch']) {
    await pen.dblclick();
    await expect(card).toBeVisible();
    await card.locator('#hover-pen-width-input').focus();
    if (pointerType === 'touch') {
      const scroll = page.locator('#document-scroll-container');
      const top = await scroll.evaluate(el => el.scrollTop);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 90 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      expect(await scroll.evaluate(el => el.scrollTop)).toBe(top);
    } else {
      for (const type of ['mousePressed', 'mouseMoved', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', {
          type, pointerType, x: type === 'mousePressed' ? x : x + 36, y,
          button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
        });
      }
    }
    await expect(card).toHaveCount(0);
    await expect(page.locator('#document-scroll-container')).toBeFocused();
    await expect(undo).toBeDisabled();
    await expect(page.locator('#header-save-btn')).toHaveClass(/is-clean/);
  }
  // A click targeting an interactive PDF element must also be consumed.
  await pen.dblclick();
  await expect(card).toBeVisible();
  await canvas.evaluate(el => {
    const link = document.createElement('button');
    link.id = 'test-link';
    link.style.cssText = 'position:fixed;top:510px;left:620px;width:60px;height:40px;z-index:20';
    link.onclick = () => link.dataset.followed = 'yes';
    el.parentElement.append(link);
  });
  const link = page.locator('#test-link');
  await link.click();
  await expect(card).toHaveCount(0);
  await expect(link).not.toHaveAttribute('data-followed', 'yes');
  await link.click();
  await expect(link).toHaveAttribute('data-followed', 'yes');
  await link.evaluate(el => el.remove());
  await page.mouse.click(x, y);
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(undo).toBeDisabled();
});

test('tool popovers release input during exit and respect reduced motion', async ({ editor: page }) => {
  await prepareFile(page);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  const open = page.locator('.toolbar-popover-layer .gn-popover.is-pinned');
  await pen.dblclick();
  await expect(open).toHaveCSS('animation-name', 'gnPopoverOpen');
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await pen.dblclick();
  await expect(open).toHaveCount(1);
  await expect(open).toHaveJSProperty('inert', false);
  await page.mouse.click(10, 10);
  await expect(page.locator('.toolbar-popover-layer .gn-popover')).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pen.dblclick();
  await expect(open).toHaveCSS('animation-name', 'none');
  await pen.click();
  await expect(page.locator('.toolbar-popover-layer .gn-popover')).toHaveCount(0);
});

test('the first page contact dismisses view controls and fullscreen menu without drawing', async ({ editor: page }) => {
  await prepareFile(page, 1);
  await openFile(page);
  const pen = page.locator('.toolbar-main-row [data-tool="pen"]').first();
  await pen.click();
  const undo = page.locator('#floating-undo-btn');
  const canvas = page.locator('.pdf-page-container .scratchpad-canvas').first();
  const box = await canvas.boundingBox();
  const x = Math.round(box.x + box.width * 0.66);
  const y = 520;

  // 1. View controls popover: typing a zoom value and clicking the PDF commits zoom, closes menu, and draws nothing.
  await page.locator('#view-expand-btn').click();
  await expect(page.locator('#app-view-controls .vc-popover')).toBeVisible();
  await page.locator('#view-zoom-input').fill('150');
  await page.mouse.click(x, y);
  await expect(page.locator('#app-view-controls .vc-popover')).toBeHidden();
  await expect(page.locator('#document-scroll-container')).toBeFocused();
  await expect(page.locator('#view-expand-btn')).toContainText('150%');
  await expect(undo).toBeDisabled();
  await expect(page.locator('#header-save-btn')).toHaveClass(/is-clean/);

  // 2. Fullscreen menu (non-shielded context menu): clicking the PDF only closes the menu without drawing.
  const fsBtn = page.locator('#header-fullscreen-btn');
  if (await fsBtn.isVisible()) {
    await fsBtn.click();
    await expect(page.locator('.annotation-context-menu')).toBeVisible();
    await page.mouse.click(x, y);
    await expect(page.locator('.annotation-context-menu')).toHaveCount(0);
    await expect(page.locator('#document-scroll-container')).toBeFocused();
    await expect(undo).toBeDisabled();
    await expect(page.locator('#header-save-btn')).toHaveClass(/is-clean/);
  }

  // Next click draws normally.
  await page.mouse.click(x, y);
  await expect(undo).toBeEnabled();
});
