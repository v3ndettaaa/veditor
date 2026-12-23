import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readStyle(name: string): string {
  return readFileSync(resolve(process.cwd(), 'src/ui/styles', name), 'utf8');
}

function readSource(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const match = css.match(re);
  return match ? match[1] : '';
}

describe('Unified tactile hover tokens & stylesheet hygiene', () => {
  it('resolves shared motion and theme-specific hover tokens in both themes', () => {
    const tokens = readStyle('tokens.css');
    const shared = extractRuleBody(tokens, ':root');
    const darkBlock = tokens.slice(tokens.indexOf('body.theme-dark, :root'), tokens.indexOf('body.theme-light'));
    const lightBlock = tokens.slice(tokens.indexOf('body.theme-light'));

    const styles = ['main', 'components', 'device-settings', 'tool-library', 'landing', 'markup-library']
      .map(name => readStyle(`${name}.css`)).join('\n');
    const used = new Set(styles.match(/(?<=var\()--hover-[\w-]+/g));
    expect(used.has('--hover-wash')).toBe(true);
    for (const token of used) {
      if (shared.includes(`${token}:`)) continue;
      expect(darkBlock).toContain(`${token}:`);
      expect(lightBlock).toContain(`${token}:`);
    }
    expect(styles).not.toMatch(/--hover-(sheen|specular)/);
  });

  it('removes harsh blue/accent border-color and flat opacity-only hovers across components.css', () => {
    const css = readStyle('components.css');

    const selectedBtnHover = extractRuleBody(css, '.secondary-btn.is-selected:hover:not(:disabled)');
    expect(selectedBtnHover).toContain('var(--accent)');
    expect(selectedBtnHover).not.toContain('border-color:');

    const neutralHoverSelectors = [
      '.sg-search-result:hover',
      '.sg-search-chip:hover',
      '.sc-row:hover .sc-row-icon',
      '.nb-pdf-empty-card:hover:not(:disabled)',
      '.nb-pdf-empty-card:hover:not(:disabled) .nb-pdf-sheet-front',
      '.nb-custom-cover-empty:hover:not(:disabled) .nb-custom-cover-emblem',
      '.nb-pdf-empty-card:hover:not(:disabled) .nb-pdf-empty-cta',
      '.nb-pdf-add-tile:hover:not(:disabled) .nb-pdf-add-sheet',
      '.thumbnail-add-card:hover',
      '.crop-preset-btn:hover',
      '.print-theme-card:hover',
      '.gn-latex-chip:hover'
    ];

    for (const sel of neutralHoverSelectors) {
      const body = extractRuleBody(css, sel);
      expect(body, `Expected rule for ${sel}`).not.toBe('');
      expect(body, `${sel} should not use --accent or #2596f3 on hover`).not.toMatch(/--accent|#2596f3/);
    }

    const aboutDlBody = extractRuleBody(css, '.about-update-download-link:hover');
    expect(aboutDlBody).not.toContain('opacity: 0.9');
    expect(aboutDlBody).toContain('var(--accent-hover)');
  });

  it('removes blue/accent hover borders across device-settings.css and main.css', () => {
    const deviceCss = readStyle('device-settings.css');
    const mainCss = readStyle('main.css');

    expect(extractRuleBody(deviceCss, '.dc-panel .dc-combo:hover')).toContain('--hover-rim-strong');
    expect(extractRuleBody(deviceCss, '.dc-panel .dc-source button:hover')).not.toContain('--accent-glow');

    for (const sel of [
      '.header-logo:hover .header-logo-frame',
      '.header-docs-trigger:hover .header-docs-count',
      '.doc-tab-add:hover',
      '.document-tabs-bar .header-docs-trigger:hover',
      '.header-save-group .header-save-secondary:hover svg',
      '.color-swatch.add-to-palette-btn:hover',
      '.fp-highlight-swatch:hover',
      '.vr-rotate-handle:hover .vr-rotate-knob',
      '.vr-angle-pill:hover'
    ]) {
      const body = extractRuleBody(mainCss, sel);
      expect(body, `Expected rule for ${sel} in main.css`).not.toBe('');
      expect(body, `${sel} should not use --accent on hover`).not.toContain('--accent');
    }

    // In-PDF hyperlink hotspot intentionally retains accent feedback
    expect(extractRuleBody(mainCss, '.pdf-link-hotspot:hover,\n.pdf-link-hotspot:focus-visible')).toContain('--accent');
  });

  it('upgrades shelf-trash-empty-btn hover and shelf-tile hover in landing.css', () => {
    const landingCss = readStyle('landing.css');
    const trashBtnHover = extractRuleBody(landingCss, '.shelf-trash-empty-btn:hover:not(:disabled)');
    expect(trashBtnHover).toContain('--hover-danger-bg');
    expect(trashBtnHover).toContain('--hover-danger-rim');
    expect(trashBtnHover).not.toContain('opacity: 0.88');

    const tileHover = extractRuleBody(landingCss, '.shelf-tile:hover:not(.is-active)');
    expect(tileHover).toContain('--hover-rim');
    expect(tileHover).not.toContain('gradient');
  });
});

describe('Empty Trash & Star animations wiring', () => {
  it('defines Empty Trash vortex stage and Star sparkle keyframes in landing.css', () => {
    const landingCss = readStyle('landing.css');
    for (const cls of [
      '.trash-empty-stage',
      '.trash-bin-hero',
      '.trash-bin-lid',
      '.trash-bin-body',
      '.trash-bin-mouth',
      '.trash-flying-doc',
      '.trash-puff-dot',
      '.shelf-star-btn.is-star-animating',
      '.shelf-star-btn.is-unstar-animating',
      '.shelf-star-burst',
      '.shelf-star-ring',
      '.shelf-star-spark',
      '.shelf-doc-card.is-leaving-starred',
      '.shelf-tile.is-tone-starred.is-star-pulse'
    ]) {
      expect(landingCss).toContain(cls);
    }
    expect(landingCss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('implements in-place star animation, spawnStarBurst, and playEmptyTrashAnimation in landing-page.ts', () => {
    const ts = readSource('src/ui/components/landing-page.ts');
    expect(ts).toContain('private _isEmptyingTrash: boolean = false;');
    expect(ts).toContain('private spawnStarBurst(anchorEl: HTMLElement): void');
    expect(ts).toContain('private async playEmptyTrashAnimation(bodyEl: HTMLElement): Promise<void>');
    expect(ts).toContain("btn.classList.add(animClass)");
    expect(ts).toContain("this._activeView === 'starred' && !nextStar");
    expect(ts).toContain('this.playEmptyTrashAnimation(bodyEl)');
  });
});

describe('Number font token, Synced Folders dock, and pre-anim guard', () => {
  it('defines --font-num and body.number-font-app in tokens.css', () => {
    const tokens = readStyle('tokens.css');
    expect(tokens).toContain('--font-num: var(--font-mono);');
    expect(tokens).toContain('body.number-font-app');
    expect(tokens).toContain('--font-num: var(--font-family);');
  });

  it('uses .shelf-library-dock in landing.css and .is-pre-anim guard across entry components', () => {
    const landingCss = readStyle('landing.css');
    const componentsCss = readStyle('components.css');
    expect(landingCss).toContain('.shelf-library-dock');
    expect(landingCss).toContain('.shelf-library-item');
    expect(landingCss).toContain('.shelf-library-empty-btn');
    expect(landingCss).toContain('.shelf-library-item.is-unavailable');
    expect(landingCss).toContain('.shelf-library-dock.is-has-warning .shelf-library-dot');
    expect(landingCss).toContain('.shelf-library-icon-btn:focus-visible');
    expect(componentsCss).toContain('.is-pre-anim');

    for (const rel of [
      'src/ui/components/settings-modal.ts',
      'src/ui/components/command-palette.ts',
      'src/ui/components/context-menu.ts',
      'src/ui/components/landing-page.ts'
    ]) {
      expect(readSource(rel)).toContain('is-pre-anim');
    }
  });
});
