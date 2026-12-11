import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PalmRejectionEngine } from '../src/input/palm-rejection';
import { GestureEngine } from '../src/input/gestures';
import { buildFolderBreadcrumb, getParentFolderId } from '../src/ui/library-state';
import { renderInkToolIconSvg } from '../src/utils/icons';
import { bytesMayContainAnnotationsOrVEditorState } from '../src/core/pdf-engine';
import { store } from '../src/core/store';
import { MIN_ZOOM } from '../src/core/types';
import type { PDFFolder, DocumentSession } from '../src/core/types';

function makePointer(
  overrides: Partial<PointerEvent> & { pointerId: number; pointerType: string }
): PointerEvent {
  return {
    type: 'pointerdown',
    clientX: 100,
    clientY: 100,
    width: 32,
    height: 32,
    buttons: 1,
    ...overrides
  } as PointerEvent;
}

function folder(id: string, parentId: string | null): PDFFolder {
  return { id, name: id, color: '#6366f1', icon: 'folder', createdAt: 1, parentId };
}

describe('Palm rejection latching & pen priority', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a palm contact rejected for its whole lifetime, past the cooldown', () => {
    const palm = new PalmRejectionEngine();
    // Pen stroke ends, palm lands inside the cooldown window.
    palm.registerPointer(makePointer({ pointerId: 1, pointerType: 'pen', type: 'pointerup', buttons: 0 }));
    expect(palm.registerPointer(makePointer({ pointerId: 2, pointerType: 'touch', width: 30, height: 30 }))).toBe(true);
    // Cooldown expires while the SAME contact still rests/moves: still rejected.
    vi.advanceTimersByTime(2000);
    expect(palm.registerPointer(makePointer({ pointerId: 2, pointerType: 'touch', type: 'pointermove', width: 30, height: 30 }))).toBe(true);
    expect(palm.isTouchRejected(2)).toBe(true);
    //chart After it lifts, the latch clears and a fresh touch is accepted.
    palm.registerPointer(makePointer({ pointerId: 2, pointerType: 'touch', type: 'pointerup', buttons: 0 }));
    expect(palm.isTouchRejected(2)).toBe(false);
    expect(palm.registerPointer(makePointer({ pointerId: 3, pointerType: 'touch', width: 30, height: 30 }))).toBe(false);
  });

  it('rejectTouchIds force-rejects already-down touches (palm landed before pen)', () => {
    const palm = new PalmRejectionEngine();
    // Palm touches first, no pen activity yet: accepted at classification time.
    expect(palm.registerPointer(makePointer({ pointerId: 7, pointerType: 'touch' }))).toBe(false);
    // Pen goes down afterwards: caller latches the resting touch as a palm.
    palm.rejectTouchIds([7]);
    expect(palm.isTouchRejected(7)).toBe(true);
    expect(palm.registerPointer(makePointer({ pointerId: 7, pointerType: 'touch', type: 'pointermove' }))).toBe(true);
  });

  it('pen hover moves refresh the hover window', () => {
    const palm = new PalmRejectionEngine();
    const hover = (id: number) =>
      palm.registerPointer(makePointer({ pointerId: id, pointerType: 'pen', type: 'pointermove', buttons: 0 }));
    hover(10);
    vi.advanceTimersByTime(300);
    hover(10); // refresh before the 320ms window lapses
    vi.advanceTimersByTime(300);
    // 600ms after first hover but only 300ms after the refresh: still rejected.
    expect(palm.registerPointer(makePointer({ pointerId: 11, pointerType: 'touch', width: 28, height: 28 }))).toBe(true);
  });

  it('GestureEngine exposes tracked touch ids for takeover rejection', () => {
    const engine = new GestureEngine();
    engine.handlePointerDown(makePointer({ pointerId: 201, pointerType: 'touch' }));
    engine.handlePointerDown(makePointer({ pointerId: 202, pointerType: 'touch', clientX: 200 }));
    expect(engine.getTouchIds().sort()).toEqual([201, 202]);
    engine.handlePointerUp(makePointer({ pointerId: 201, pointerType: 'touch', type: 'pointerup' }));
    expect(engine.getTouchIds()).toEqual([202]);
  });
});

describe('Folder breadcrumb & one-level back navigation', () => {
  const folders = [
    folder('a', null),
    folder('b', 'a'),
    folder('c', 'b'),
    folder('d', 'c')
  ];

  it('builds the full ancestor chain and one-level back target at depth', () => {
    const crumb = buildFolderBreadcrumb(folders, 'd');
    expect(crumb.chain.map(f => f.id)).toEqual(['a', 'b', 'c']);
    expect(crumb.backTargetId).toBe('c');
    expect(getParentFolderId(folders, 'd')).toBe('c');
  });

  it('root-level folder backs to Home (null), not to itself', () => {
    const crumb = buildFolderBreadcrumb(folders, 'a');
    expect(crumb.chain).toEqual([]);
    expect(crumb.backTargetId).toBeNull();
    expect(getParentFolderId(folders, 'a')).toBeNull();
  });

  it('orphaned folders (missing parent) degrade to root without stale segments', () => {
    const orphan = [folder('x', 'missing-parent')];
    const crumb = buildFolderBreadcrumb(orphan, 'x');
    expect(crumb.chain).toEqual([]);
    expect(crumb.backTargetId).toBeNull();
  });

  it('cyclic parent links terminate and stay consistent', () => {
    const cyclic = [folder('p', 'q'), folder('q', 'p')];
    const crumb = buildFolderBreadcrumb(cyclic, 'p');
    expect(crumb.chain.map(f => f.id)).toEqual(['q']);
    expect(crumb.backTargetId).toBe('q');
  });

  it('unknown folder id yields an empty breadcrumb', () => {
    const crumb = buildFolderBreadcrumb(folders, 'nope');
    expect(crumb.chain).toEqual([]);
    expect(crumb.backTargetId).toBeNull();
  });
});

describe('Pen & highlighter outline-only exact-color icon rendering', () => {
  it('renders outline-only strokes in the exact selected color without filling the interior', () => {
    for (const color of ['#000000', '#ffffff', '#fef08a', '#808080', '#4f46e5', '#ef4444']) {
      const svg = renderInkToolIconSvg('pen', color, 18);
      expect(svg).toContain('fill="none"');
      expect(svg).toContain(`stroke="${color}"`);
      expect(svg).not.toContain(`fill="${color}"`);
      expect(svg).not.toContain('--ink-line-on-dark');
      expect(svg).not.toContain('--ink-line-on-light');
    }
  });

  it('highlighter stays outline-only in its exact color and adds contrast outline when light', () => {
    const svg = renderInkToolIconSvg('highlighter', '#fef08a', 18);
    expect(svg).toContain('stroke="#fef08a"');
    expect(svg).not.toContain('fill="#fef08a"');
    expect(svg).toContain('is-light-ink');
    expect(svg).toContain('ink-icon-contrast-outline');
  });

  it('preserves is-dark-ink class for very dark colors while keeping exact stroke color in SVG', () => {
    const black = renderInkToolIconSvg('pen', '#000000', 18);
    expect(black).toContain('is-dark-ink');
    expect(black).toContain('stroke="#000000"');
    expect(black).not.toContain('fill="#000000"');
  });

  it('mid-tones have neither extreme contrast class and stay outline-only', () => {
    for (const color of ['#808080', '#4f46e5', '#ef4444', '#2563eb']) {
      const svg = renderInkToolIconSvg('pen', color, 18);
      expect(svg).toContain(`stroke="${color}"`);
      expect(svg).not.toContain(`fill="${color}"`);
      expect(svg).not.toContain('is-dark-ink');
      expect(svg).not.toContain('is-light-ink');
    }
  });
});

describe('Large scan PDF zoom floor and fast annotation pre-scan', () => {
  it('supports zooming far enough out to fit 4000x6000pt scan pages', () => {
    expect(MIN_ZOOM).toBeLessThanOrEqual(0.1);
  });

  it('skips pdf-lib pre-parse when clean PDF bytes have no annotation/VEditor markers', () => {
    const clean = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
    expect(bytesMayContainAnnotationsOrVEditorState(clean)).toBe(false);
    const annotated = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Annots [2 0 R] >> endobj\n%%EOF');
    expect(bytesMayContainAnnotationsOrVEditorState(annotated)).toBe(true);
  });
});

describe('Per-document zoom preservation & tab display setting (store)', () => {
  const makeDoc = (id: string): DocumentSession =>
    ({
      id,
      name: `${id}.pdf`,
      pageCount: 3,
      pages: [],
      bookmarks: [],
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 1,
      lastModifiedAt: 1
    }) as unknown as DocumentSession;

  it('restores each tab’s own zoom level when switching away and back', () => {
    const a = makeDoc('zoom-doc-a');
    const b = makeDoc('zoom-doc-b');
    store.setActiveDocument(a);
    store.setZoom(1.5);
    store.setActiveDocument(b);
    store.setZoom(2.25);
    store.switchDocumentTab('zoom-doc-a');
    expect(store.zoom).toBe(1.5);
    store.switchDocumentTab('zoom-doc-b');
    expect(store.zoom).toBe(2.25);
    store.setActiveDocument(null);
  });

  it('persists the tab display mode selection (auto / dropdown)', () => {
    store.updateAppSettings({ tabDisplayMode: 'dropdown' });
    expect(store.appSettings.tabDisplayMode).toBe('dropdown');
    store.updateAppSettings({ tabDisplayMode: 'auto' });
    expect(store.appSettings.tabDisplayMode).toBe('auto');
  });
});

describe('Wiring guards (source-level)', () => {
  const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

  it('tab bar: single-click area is excluded from Tauri window drag', () => {
    const header = read('../src/ui/components/header.ts');
    expect(header).toContain('.doc-tab, .header-docs-item, .document-tabs-bar');
  });

  it('tab bar: no full annotation scan on the header render-key path', () => {
    const header = read('../src/ui/components/header.ts');
    expect(header).not.toContain('Object.values(d.annotations)');
  });

  it('pdf switching: sync cached activation + DOM stash + deferred mount are wired', () => {
    const main = read('../src/main.ts');
    expect(main).toContain('pdfEngine.activateCachedDocument(targetDoc.id)');
    expect(main).toContain('stashLivePageDom');
    expect(main).toContain('restorePageDomStash');
    expect(main).toContain("updateLayout(true, { deferMount: true })");
    const engine = read('../src/core/pdf-engine.ts');
    expect(engine).toContain('activateCachedDocument');
    expect(engine).toContain('_activationSeq');
  });

  it('touch: zoom commit never arms mid-pinch; pen-down latches resting touches', () => {
    const main = read('../src/main.ts');
    expect(main).toContain('if (gestureEngine.isGestureActive) return;');
    expect(main).toContain('palmRejection.rejectTouchIds(gestureEngine.getTouchIds())');
    const handler = read('../src/input/pointer-handler.ts');
    expect(handler).toContain('isStrokeOwnerEvent');
    expect(handler).toContain("this._activePointerType === 'touch'");
  });

  it('library: categories collapsed by default; back target is the parent folder', () => {
    const landing = read('../src/ui/components/landing-page.ts');
    expect(landing).toContain('_categoriesExpanded: boolean = false');
    expect(landing).toContain('buildFolderBreadcrumb');
    expect(landing).toContain('data-crumb-view="${escapeHtml(backTargetId ?? \'home\')}"');
  });

  it('library header: centered title never overlaps the nested breadcrumb', () => {
    const landing = read('../src/ui/components/landing-page.ts');
    expect(landing).toContain("headerEl.classList.toggle('has-category-nav', isCategoryView && parentAncestors.length > 0)");
    const css = read('../src/ui/styles/landing.css');
    expect(css).toContain('.shelf-header.has-category-nav .shelf-header-center');
    // Folder names render bidi-correctly in both languages.
    expect(landing).toContain('<span class="shelf-crumb-label" dir="auto">');
    expect(landing).toContain('<h1 class="shelf-header-title" dir="auto">');
  });

  it('toolbar: pointer activation blurs focus so no ring strands on switch', () => {
    const toolbar = read('../src/ui/components/toolbar.ts');
    // Pointer-clicked tool buttons drop focus (no lingering :focus-visible ring).
    expect(toolbar).toContain('if (fromPointer && document.activeElement === btn) btn.blur();');
    expect(toolbar).toContain('activateToolBtn(e.detail > 0)');
    // Shortcut-driven tool switches also drop focus from inactive buttons.
    expect(toolbar).toContain("this._container.querySelector<HTMLElement>('.tool-btn:focus')");
    expect(toolbar).toContain("focusedBtn.classList.contains('active')");
  });

  it('settings: tab display preview cards are wired to the store', () => {
    const templates = read('../src/ui/components/settings-templates.ts');
    expect(templates).toContain('data-set-tab-display="auto"');
    expect(templates).toContain('data-set-tab-display="dropdown"');
    const modal = read('../src/ui/components/settings-modal.ts');
    expect(modal).toContain("store.updateAppSettings({ tabDisplayMode: mode })");
  });
});
