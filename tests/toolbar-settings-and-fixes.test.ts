import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { store } from '../src/core/store';
import { renderTabPane } from '../src/ui/components/settings-templates';
import { shortcutManager } from '../src/input/shortcuts';

describe('Settings Toolbar tab synchronization & regression fixes', () => {
  afterEach(() => {
    // Reset to clean Default profile after each test
    while (store.toolbarProfileNames.length > 1) {
      store.switchToolbarProfile(store.toolbarProfileNames[1], true);
    }
    if (store.toolbarProfileName !== 'Default') {
      store.renameToolbarProfile('Default');
    }
    store.resetToolbarLayout();
  });

  it('renders Toolbar Profiles, + Tool Library trigger, and zero legacy hidden defaults on a fresh profile', () => {
    store.resetToolbarLayout();
    const html = renderTabPane(
      'toolbar',
      store.appSettings,
      store.toolSettings,
      store.toolbarLayout,
      shortcutManager.all(),
      { renamingSlotId: null, profileAction: null, profileError: null, hiddenPresetsOpen: false }
    );

    // 1. Toolbar Profiles section present
    expect(html).toContain('data-setting-key="toolbar-profiles"');
    expect(html).toContain('data-profile-switch="Default"');
    expect(html).toContain('data-profile-op="clone"');
    expect(html).toContain('data-profile-op="rename"');
    expect(html).toContain('data-profile-op="import"');
    expect(html).toContain('data-profile-op="export"');

    // 2. Replaces inline Tool Library grid with a clean '+' button opening the shared Tool Library modal
    expect(html).toContain('data-open-tool-library');
    expect(html).toContain('sg-toolbar-add-btn');
    expect(html).not.toContain('sg-library-panel');

    // 3. No collapsing <details> wrapper around Active Toolbar Tools
    expect(html).not.toContain('<details class="sg-section sg-advanced-tools"');

    // 4. Fresh profile has ONLY Hand & Select pinned — zero legacy hidden rows in #toolbar-list
    expect(html).not.toContain('data-toolbar-row="pen"');
    expect(html).not.toContain('data-toolbar-row="highlighter"');
    expect(html).not.toContain('data-toolbar-row="eraser"');
    expect(html).not.toContain('data-toolbar-visible=');
    expect(html).toContain('sg-toolbar-empty');
  });

  it('lists only active tools and renders grouped tool stacks with detach & ungroup controls', () => {
    store.resetToolbarLayout();
    store.appendToolbarTool('pen');
    store.appendToolbarTool('highlighter');
    store.appendToolbarTool('ruler');

    // Group pen + highlighter into a stack while keeping ruler standalone
    const [nav] = store.toolbarGroups;
    store.setToolbarGroups([nav, ['pen', 'highlighter'], ['ruler']]);

    const html = renderTabPane(
      'toolbar',
      store.appSettings,
      store.toolSettings,
      store.toolbarLayout,
      shortcutManager.all()
    );

    // Active stack row + standalone ruler row present
    expect(html).toContain('data-toolbar-row="pen"');
    expect(html).toContain('data-toolbar-ungroup="pen"');
    expect(html).toContain('data-toolbar-detach="pen"');
    expect(html).toContain('data-toolbar-detach="highlighter"');
    expect(html).toContain('data-toolbar-row="ruler"');

    // Hidden legacy tools remain absent from #toolbar-list
    expect(html).not.toContain('data-toolbar-row="polygon"');
    expect(html).not.toContain('data-toolbar-row="stamp"');
    expect(html).not.toContain('data-toolbar-row="eraser"');
  });

  it('keeps book right-click Move to Category scrollable so Move to Trash never clips off-screen', () => {
    const landingTs = readFileSync(resolve('src/ui/components/landing-page.ts'), 'utf8');
    const landingCss = readFileSync(resolve('src/ui/styles/landing.css'), 'utf8');

    const scrollStart = landingTs.indexOf('<div class="shelf-pop-scroll-list">');
    const trashIndex = landingTs.indexOf('data-pop-trash-doc=');
    expect(scrollStart).toBeGreaterThan(-1);
    expect(trashIndex).toBeGreaterThan(scrollStart);

    // Ensure Move to Trash sits outside the closed scroll container
    const between = landingTs.slice(scrollStart, trashIndex);
    expect(between).toContain('</div>');

    // CSS bounds popover height and scrolls the category list
    expect(landingCss).toMatch(/\.shelf-popover\s*\{[^}]*max-height:\s*calc\(100vh\s*-\s*24px\)/s);
    expect(landingCss).toMatch(/\.shelf-pop-scroll-list\s*\{[^}]*overflow-y:\s*auto/s);
  });

  it('hoists all tool hover cards into .toolbar-popover-bank so .toolbar-scroll-area has no trailing blank space', () => {
    const toolbarTs = readFileSync(resolve('src/ui/components/toolbar.ts'), 'utf8');
    const applyStart = toolbarTs.indexOf('private applyCustomLayout(');
    const applyEnd = toolbarTs.indexOf('private scheduleScrollAnchorSync(');
    expect(applyStart).toBeGreaterThan(-1);
    expect(applyEnd).toBeGreaterThan(applyStart);

    const body = toolbarTs.slice(applyStart, applyEnd);
    expect(body).toContain('for (const el of byId.values())');
    expect(body).not.toContain('if (!shownIds.has(id))');
  });

  it('supports editing custom presets, click-to-group picker, group removal, and detaching selection variants in Settings Toolbar', () => {
    store.resetToolbarLayout();
    const customPen = store.addCustomToolbarSlot('pen', {
      label: 'Red Ink',
      settings: { penColor: '#ef4444', penWidth: 3 },
    });
    store.appendToolbarTool('highlighter');

    const html = renderTabPane(
      'toolbar',
      store.appSettings,
      store.toolSettings,
      store.toolbarLayout,
      shortcutManager.all(),
      {
        renamingSlotId: null,
        groupingSourceId: customPen.id,
        profileAction: null,
        profileError: null,
        hiddenPresetsOpen: false,
      }
    );

    // Custom preset edit + inline group picker targeting highlighter
    expect(html).toContain(`data-toolbar-edit="${customPen.id}"`);
    expect(html).toContain(`data-toolbar-group-toggle="${customPen.id}"`);
    expect(html).toContain(`data-group-picker-for="${customPen.id}"`);
    expect(html).toContain('data-toolbar-group-into="highlighter"');

    // Selection variants (lasso & text-select) can be detached from Always Pinned Select
    expect(html).toContain('data-toolbar-detach="lasso"');
    expect(html).toContain('data-toolbar-detach="text-select"');

    // Stacked group exposes remove-group control
    const [nav] = store.toolbarGroups;
    store.setToolbarGroups([nav, [customPen.id, 'highlighter']]);
    const stackedHtml = renderTabPane(
      'toolbar',
      store.appSettings,
      store.toolSettings,
      store.toolbarLayout,
      shortcutManager.all()
    );
    expect(stackedHtml).toContain(`data-toolbar-remove-group="${customPen.id}"`);
  });

  it('renders the redesigned Recents shelf with real covers and smooth grid collapse on the landing page', () => {
    const landingTs = readFileSync(resolve('src/ui/components/landing-page.ts'), 'utf8');
    const landingCss = readFileSync(resolve('src/ui/styles/landing.css'), 'utf8');

    expect(landingTs).toContain('class="shelf-recents');
    expect(landingTs).toContain('class="shelf-recents-rail"');
    expect(landingTs).toContain('class="shelf-recent-thumb"');
    expect(landingTs).not.toContain('<details class="tl-recent"');

    expect(landingCss).toContain('.shelf-recents-collapse');
    expect(landingCss).toContain('grid-template-rows: 1fr');
    expect(landingCss).toContain('.shelf-recent-card');
  });

  it('uses two-stage profile morph, jump-free drag ghost card, exact rounded join hover, and shared Tool Library modal', () => {
    const tlTs = readFileSync(resolve('src/ui/components/tool-library.ts'), 'utf8');
    const modalTs = readFileSync(resolve('src/ui/components/tool-library-modal.ts'), 'utf8');
    const settingsModalTs = readFileSync(resolve('src/ui/components/settings-modal.ts'), 'utf8');
    const tlCss = readFileSync(resolve('src/ui/styles/tool-library.css'), 'utf8');
    const mainCss = readFileSync(resolve('src/ui/styles/main.css'), 'utf8');

    // Profile button uses CSS grid 0fr -> 1fr + delayed text fade so text never wipes letter-by-letter
    expect(tlTs).toContain('class="tl-profile-reveal"');
    expect(tlCss).toMatch(/\.tl-profile-reveal\s*\{[^}]*grid-template-columns:\s*0fr/s);
    expect(tlCss).toMatch(/\.tl-trigger\.tl-profile:is\([^)]*:hover[^)]*\)\s+\.tl-profile-reveal\s*\{[^}]*grid-template-columns:\s*1fr/s);
    expect(tlCss).toMatch(/opacity\s+145ms\s+ease-out\s+65ms/);

    // Jump-free drag ghost: .tl-ghost only translates, .tl-ghost-card scales independently
    expect(tlTs).toContain('translate3d(');
    expect(tlTs).toContain('tl-ghost-card');
    expect(tlTs).toContain('tl-ghost-badge');
    expect(tlCss).toMatch(/\.tl-ghost\.is-joining\s+\.tl-ghost-card\s*\{[^}]*transform:\s*scale\(0\.86\)/s);
    expect(tlCss).not.toMatch(/\.tl-ghost\s*\{[^}]*\bscale:/s);

    // Exact rounded icon target on join (applied to .tool-btn, not a wide/clipped rectangle on .tl-stack)
    expect(tlCss).toContain(".tl-stack[data-drop='join'] > .tool-btn");
    expect(mainCss).toMatch(/\.toolbar-scroll-area\s*\{[^}]*padding-block:\s*4px/s);

    // Shared Tool Library modal used by both main toolbar '+' and Settings '+'
    expect(tlTs).toContain('openToolLibraryModal(');
    expect(settingsModalTs).toContain('openToolLibraryModal(');
    for (const tool of ['pen', 'highlighter', 'eraser', 'rectangle', 'sticky-note', 'latex', 'link', 'ruler', 'snapshot', 'signature', 'scratchpad']) {
      expect(modalTs).toContain(`'${tool}'`);
    }

    // Studio glass + button (no solid loud accent fill) & calm neutral tool hover
    expect(tlCss).not.toMatch(/\.tl-trigger\.tl-add\s*\{[^}]*background:\s*var\(--accent\)/s);
    expect(mainCss).not.toMatch(/\.tool-btn:hover\s*\{[^}]*background:\s*var\(--accent/s);
  });
});

