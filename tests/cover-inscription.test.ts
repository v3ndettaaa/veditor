import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { COVER_ICONS, isCoverEmoji } from '../src/core/cover-symbols';
import { getDocumentSession, getRecentDocument, saveDocumentSession } from '../src/io/storage';
import { DEFAULT_PAPER } from '../src/io/notebook';
import { DEFAULT_INSCRIPTION, inscriptionLayout, inscriptionSvg } from '../src/io/cover-inscription';
import { getDefaultNotebookCover, NO_COVER_SPEC, renderNotebookCoverSvg } from '../src/io/notebook-covers';

describe('Notebook cover lettering', () => {
  const inscription = { ...DEFAULT_INSCRIPTION, text: 'زیست‌شناسی ۲', symbol: { kind: 'icon', id: 'leaf' } as const };

  it('keeps Persian, joined characters and the selected icon in compact library covers', () => {
    const cover = { ...getDefaultNotebookCover(), inscription };
    const svg = renderNotebookCoverSvg(cover, { compact: true });
    expect(svg).toContain(inscription.text);
    expect(svg).toContain(COVER_ICONS.find(icon => icon.id === 'leaf')!.path);
    expect(svg).toContain('direction="rtl"');
    expect(getDefaultNotebookCover().inscription).toBeUndefined();
    expect(renderNotebookCoverSvg({ ...NO_COVER_SPEC, inscription })).not.toContain(inscription.text);
  });

  it('renders every standalone icon in a centered square without adding text', () => {
    expect(new Set(COVER_ICONS.map(icon => icon.id)).size).toBe(COVER_ICONS.length);
    for (const { id, path } of COVER_ICONS) {
      const value = { ...DEFAULT_INSCRIPTION, symbol: { kind: 'icon', id } as const };
      const layout = inscriptionLayout(value, 120, 160);
      expect(layout.iconX).toBe(layout.x);
      expect(layout.w).toBe(layout.h);
      const svg = inscriptionSvg(value, 120, 160);
      expect(svg).toContain(`<path d="${path}"`);
      expect(svg).not.toContain('<text');
    }
  });

  it('places the icon on the leading side of the title for either script', () => {
    const rtl = inscriptionLayout(inscription, 120, 160);
    const ltr = inscriptionLayout({ ...inscription, text: 'Botany' }, 120, 160);
    expect(rtl.iconX - rtl.iconSize / 2).toBeGreaterThan(rtl.textX);
    expect(ltr.iconX + ltr.iconSize / 2).toBeLessThan(ltr.textX);
  });

  it('ignores unknown icon IDs without losing the title', () => {
    const symbol = JSON.parse('{"kind":"icon","id":"<script>"}');
    const svg = inscriptionSvg({ ...inscription, symbol }, 120, 160);
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('<path');
    expect(svg).toContain(inscription.text);
  });

  it('accepts one complete emoji and keeps it independent of the title', () => {
    for (const value of ['📚', '👩🏽‍🔬', '👨‍👩‍👧‍👦', '🇮🇷', '1️⃣', '❤️']) {
      expect(isCoverEmoji(value)).toBe(true);
      const symbol = { kind: 'emoji', value } as const;
      const layout = inscriptionLayout({ ...inscription, symbol }, 120, 160);
      expect(layout.text).toBe(`${value} ${inscription.text}`);
      expect(layout.path).toBeUndefined();
      expect(inscriptionSvg({ ...DEFAULT_INSCRIPTION, symbol }, 120, 160)).toContain(value);
    }
    for (const value of ['', 'a', '1', 'A🌱', '🌱📚', '🇮']) expect(isCoverEmoji(value)).toBe(false);
  });

  it('stores the lettering with the notebook and library card independently of its filename', async () => {
    const id = 'inscribed-notebook';
    const cover = { ...getDefaultNotebookCover(), inscription };
    await saveDocumentSession({
      id, name: 'Bio.pdf', fileData: new Uint8Array([37, 80, 68, 70]), pageCount: 2,
      pages: [], bookmarks: [], annotations: {}, layers: {}, activePageIndex: 0,
      createdAt: 1, lastModifiedAt: 1, lastSavedAt: 1,
      notebook: { cover, paper: DEFAULT_PAPER, pageSize: 'letter' }
    }, { includeBytes: true, rethrowOnError: true });
    const doc = await getDocumentSession(id);
    expect(doc?.name).toBe('Bio.pdf');
    expect(doc?.notebook?.cover?.inscription).toEqual(inscription);
    expect((await getRecentDocument(id))?.notebook?.cover?.inscription).toEqual(inscription);
  });

  it('escapes user strings and never treats stored colors as markup', () => {
    const svg = inscriptionSvg({ ...inscription, text: 'A & B</text><script>', color: '" onload="bad' }, 120, 160);
    expect(svg).toContain('A &amp; B&lt;/text&gt;&lt;script&gt;');
    expect(svg).not.toContain('onload');
    expect(svg).toContain('direction="ltr"');
    expect(inscriptionSvg({ ...DEFAULT_INSCRIPTION, text: '  ' }, 120, 160)).toBe('');
    expect(inscriptionSvg({ ...inscription, text: '  ' }, 120, 160)).toContain('<path');
  });

  it.each([[120, 160], [160, 120], [595, 842], [1000, 300]])('fits a long line within a %i × %i cover', (w, h) => {
    const text = 'W'.repeat(48);
    for (const position of ['top', 'middle', 'bottom'] as const) {
      const layout = inscriptionLayout({ ...inscription, text, position, size: 'large' }, w, h);
      expect(layout.text).toBe(text);
      expect(layout.x - layout.w / 2).toBeGreaterThan(w * 0.085);
      expect(layout.x + layout.w / 2).toBeLessThan(w);
      expect(layout.y - layout.h / 2).toBeGreaterThan(0);
      expect(layout.y + layout.h / 2).toBeLessThan(h);
    }
  });

  it('respects position, size and optional contrasting background', () => {
    const top = inscriptionLayout({ ...inscription, text: '🌱', size: 'large', position: 'top' }, 120, 160);
    const bottom = inscriptionLayout({ ...inscription, size: 'small', position: 'bottom', backdrop: false }, 120, 160);
    expect(top.y).toBeLessThan(bottom.y);
    expect(top.font).toBeGreaterThan(bottom.font);
    expect(bottom.paper).toBeNull();
    expect(inscriptionLayout({ ...inscription, color: '#ffffff' }, 120, 160).paper).not.toBe(top.paper);
  });
});
