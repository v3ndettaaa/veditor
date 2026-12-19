import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchSidebarThumbnails } from '../src/ui/sidebar-thumbnails';

const mockState = vi.hoisted(() => ({
  activeDocument: null as any,
  activePageIndex: 0,
  selectedPageIndices: new Set<number>(),
  userBookmarks: [] as Array<{ id: string; pageIndex: number; title: string }>,
  movePages: vi.fn(async (..._args: any[]) => true),
  scrollToPage: vi.fn(),
  addBookmark: vi.fn((pageIndex: number, title: string) => {
    mockState.userBookmarks.push({ id: `bm-${pageIndex}`, pageIndex, title });
  }),
  removeBookmark: vi.fn((id: string) => {
    mockState.userBookmarks = mockState.userBookmarks.filter(b => b.id !== id);
  }),
}));

vi.mock('../src/core/store', () => ({
  store: {
    get sidebarOpen() { return true; },
    get activeSidebarTab() { return 'thumbnails'; },
    get activeDocument() { return mockState.activeDocument; },
    get activePageIndex() { return mockState.activePageIndex; },
    get selectedPageIndices() { return mockState.selectedPageIndices; },
    pageRotations: {} as Record<number, number>,
    appSettings: { language: 'en' },
    searchMatches: [],
    searchQuery: '',
    selectedAnnotationIds: new Set<string>(),
    pageClipboard: null,
    subscribe: vi.fn(() => () => {}),
    onTabClosed: vi.fn(() => () => {}),
    clearSearchResults: vi.fn(),
    effectivePageSelection: (fallback?: number) => {
      if (mockState.selectedPageIndices.size > 0) {
        return Array.from(mockState.selectedPageIndices).sort((a, b) => a - b);
      }
      return fallback !== undefined ? [fallback] : [mockState.activePageIndex];
    },
    setSelectedPageIndices: (indices: number[]) => {
      mockState.selectedPageIndices = new Set(indices);
    },
    togglePageIndex: (idx: number) => {
      if (mockState.selectedPageIndices.has(idx)) mockState.selectedPageIndices.delete(idx);
      else mockState.selectedPageIndices.add(idx);
    },
    addUserBookmark: (pageIndex: number, title: string) => mockState.addBookmark(pageIndex, title),
    removeUserBookmark: (id: string) => mockState.removeBookmark(id),
  },
}));
vi.mock('../src/core/page-ops', () => ({ onPageStructureChanged: vi.fn() }));
vi.mock('../src/core/history', () => ({ history: { historyList: [] }, DeleteAnnotationsCommand: class {} }));
vi.mock('../src/core/viewport', () => ({
  viewportManager: { scrollToPage: (...args: any[]) => mockState.scrollToPage(...args) },
}));
vi.mock('../src/core/pdf-engine', () => ({
  pdfEngine: { isCurrentDocHeavy: false, interactionActive: false, isDisplayRenderBusy: false },
}));
vi.mock('../src/core/page-actions', () => ({
  pageActions: { isBusy: false, movePages: (...args: any[]) => mockState.movePages(...args) },
}));
vi.mock('../src/ui/components/context-menu', () => ({ openContextMenu: vi.fn() }));
vi.mock('../src/ui/components/crop-dialog', () => ({ cropDialog: {} }));
vi.mock('../src/ui/components/toast', () => ({ showToast: vi.fn() }));

import { SidePanelsComponent, VIRTUAL_THUMBNAIL_THRESHOLD } from '../src/ui/components/side-panels';

afterEach(() => {
  mockState.activeDocument = null;
  mockState.activePageIndex = 0;
  mockState.selectedPageIndices.clear();
  mockState.userBookmarks = [];
  mockState.movePages.mockClear();
  mockState.scrollToPage.mockClear();
  mockState.addBookmark.mockClear();
  mockState.removeBookmark.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createVirtualHarness(totalPages = 2000, stride = 200, rowGap = 16, clientHeight = 600) {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);

  const cached = new Set<number>();
  const mounted = new Map<number, HTMLElement>();
  const syncCalls: Array<{ startRow: number; endRow: number; stride: number }> = [];

  const list = {
    getBoundingClientRect: () => ({ top: 100 - root.scrollTop, height: 0 }),
  } as unknown as HTMLElement;

  const root = Object.assign(new EventTarget(), {
    scrollTop: 0,
    clientHeight,
    children: [list],
    classList: { add: vi.fn(), remove: vi.fn() },
    getBoundingClientRect: () => ({ top: 100 }),
  }) as unknown as HTMLElement;

  let resizeCb: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { resizeCb = cb; }
    observe() {}
    disconnect() {}
  });

  const makeCard = (idx: number) => ({
    dataset: { page: String(idx) },
    getBoundingClientRect: () => ({
      top: 100 + Math.floor(idx / 2) * stride - root.scrollTop,
      height: stride - rowGap,
    }),
    querySelector: () => (cached.has(idx) ? {} : null),
  } as unknown as HTMLElement);

  const syncRange = vi.fn((startRow: number, endRow: number, s: number) => {
    syncCalls.push({ startRow, endRow, stride: s });
    const from = startRow * 2;
    const to = Math.min(totalPages, endRow * 2);
    for (const k of Array.from(mounted.keys())) {
      if (k < from || k >= to) mounted.delete(k);
    }
    for (let i = from; i < to; i++) {
      if (!mounted.has(i)) mounted.set(i, makeCard(i));
    }
    return mounted;
  });

  const metrics: Array<[number, number, number]> = [];
  const fill = vi.fn(async (_card: HTMLElement) => true);
  const stop = watchSidebarThumbnails(root, false, () => false, fill, {
    list,
    totalPages,
    rowGap,
    syncRange,
    onMetrics: (o, s, g) => metrics.push([o, s, g]),
  });

  return {
    root,
    mounted,
    cached,
    syncCalls,
    fill,
    metrics,
    layout: () => resizeCb(),
    scroll: (top: number) => {
      root.scrollTop = top;
      root.dispatchEvent(new Event('scroll'));
    },
    stop,
  };
}

/** Minimal DOM node factory supporting `syncVirtualThumbnailRange` and delegated events. */
function makeElement(tag: string, attrs: Record<string, string> = {}) {
  const listeners = new Map<string, Array<(e: any) => void>>();
  const classes = new Set<string>((attrs.class || '').split(/\s+/).filter(Boolean));
  const dataset: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dataset[camel] = v;
    }
  }
  const el: any = {
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    children: [] as any[],
    parentElement: null as any,
    style: {} as Record<string, string>,
    dataset,
    _html: '',
    classList: {
      add: (...cs: string[]) => cs.forEach(c => classes.add(c)),
      remove: (...cs: string[]) => cs.forEach(c => classes.delete(c)),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, force?: boolean) => {
        const next = force ?? !classes.has(c);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
    },
    setAttribute: (k: string, v: string) => {
      if (k === 'id') el.id = v;
      if (k === 'class') {
        classes.clear();
        v.split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
      }
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = v;
      }
    },
    getAttribute: (k: string) => {
      if (k === 'id') return el.id;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return dataset[camel] ?? null;
      }
      return null;
    },
    appendChild(child: any) {
      if (child.parentElement) child.remove();
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child: any, ref: any) {
      if (child.parentElement) child.remove();
      child.parentElement = el;
      const idx = el.children.indexOf(ref);
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      return child;
    },
    after(node: any) {
      const p = el.parentElement;
      if (!p) return;
      if (node.parentElement) node.remove();
      node.parentElement = p;
      const idx = p.children.indexOf(el);
      p.children.splice(idx + 1, 0, node);
    },
    remove() {
      const p = el.parentElement;
      if (!p) return;
      const idx = p.children.indexOf(el);
      if (idx >= 0) p.children.splice(idx, 1);
      el.parentElement = null;
    },
    get firstElementChild() { return el.children[0] ?? null; },
    get nextElementSibling() {
      const p = el.parentElement;
      if (!p) return null;
      const idx = p.children.indexOf(el);
      return p.children[idx + 1] ?? null;
    },
    contains(other: any) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel: string) {
      if (sel === '#sidebar-tab-content') return el.id === 'sidebar-tab-content';
      if (sel === '#thumbnail-add-page-btn') return el.id === 'thumbnail-add-page-btn';
      if (sel === '#thumbnail-drop-indicator') return el.id === 'thumbnail-drop-indicator';
      if (sel === '.thumbnail-add-slot') return classes.has('thumbnail-add-slot');
      if (sel === '.thumbnail-card.is-drop-target') return classes.has('thumbnail-card') && classes.has('is-drop-target');
      if (sel === '.thumbnail-card.is-dragging') return classes.has('thumbnail-card') && classes.has('is-dragging');
      if (sel === '.thumbnail-card[data-page]') return classes.has('thumbnail-card') && dataset.page !== undefined;
      if (sel === '.thumbnail-card[data-page]:not(.is-drag-pinned)') {
        return classes.has('thumbnail-card') && dataset.page !== undefined && !classes.has('is-drag-pinned');
      }
      if (sel === '[data-thumb-bookmark]') return dataset.thumbBookmark !== undefined;
      if (sel === '[data-thumb-more]') return dataset.thumbMore !== undefined;
      return false;
    },
    closest(sel: string) {
      let cur: any = el;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel: string) {
      const out: any[] = [];
      const walk = (node: any) => {
        for (const c of node.children) {
          if (c.matches?.(sel)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel: string) {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    addEventListener(type: string, fn: (e: any) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(fn);
    },
    dispatch(type: string, event: any = {}) {
      const e = {
        type,
        target: event.target ?? el,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        ...event,
      };
      for (const fn of listeners.get(type) || []) fn(e);
      return e;
    },
    getBoundingClientRect() {
      return el._rect ?? { left: 0, top: 0, right: 120, bottom: 180, width: 120, height: 180 };
    },
  };
  return el;
}

function stubMinimalDocument() {
  vi.stubGlobal('document', {
    documentElement: { dir: 'ltr' },
    createElement(tag: string) {
      if (tag === 'template') {
        const tpl: any = {
          _html: '',
          content: { firstElementChild: null as any },
          set innerHTML(html: string) {
            tpl._html = html;
            const isAddSlot = html.includes('thumbnail-add-slot');
            if (isAddSlot) {
              const slot = makeElement('div', { class: 'thumbnail-add-slot' });
              slot.appendChild(makeElement('button', { id: 'thumbnail-add-page-btn' }));
              tpl.content.firstElementChild = slot;
            } else {
              const pageMatch = html.match(/data-page="(\d+)"/);
              const idx = pageMatch ? pageMatch[1] : '0';
              const isSelected = html.includes('thumbnail-card ') && html.includes('is-selected');
              const isBookmarked = html.includes('is-bookmarked');
              const card = makeElement('div', {
                class: `thumbnail-card${isSelected ? ' is-selected' : ''}`,
                'data-page': idx,
              });
              card._html = html;
              const frame = makeElement('div', {
                class: html.includes('is-loading') ? 'thumbnail-frame is-loading' : 'thumbnail-frame',
                'data-thumb-frame': idx,
              });
              const bmBtn = makeElement('button', {
                class: `thumbnail-bookmark-btn${isBookmarked ? ' is-bookmarked' : ''}`,
                'data-thumb-bookmark': idx,
              });
              frame.appendChild(bmBtn);
              card.appendChild(frame);
              tpl.content.firstElementChild = card;
            }
          },
          get innerHTML() { return tpl._html; },
        };
        return tpl;
      }
      return makeElement(tag);
    },
  });
}

describe('Virtual sidebar thumbnail window', () => {
  it('mounts only a bounded window of cards for a 2000-page document and jumps cleanly to far pages', async () => {
    const h = createVirtualHarness(2000, 200, 16, 600);
    h.layout();
    // Initial window is tiny compared to 2000 pages
    expect(h.mounted.size).toBeLessThan(40);
    expect(h.mounted.has(0)).toBe(true);
    expect(h.mounted.has(1500)).toBe(false);
    expect(h.metrics.at(-1)?.[1]).toBe(200);

    // Jump straight to page 1500 (row 750)
    h.scroll(750 * 200);
    expect(h.mounted.has(1500)).toBe(true);
    expect(h.mounted.has(0)).toBe(false);
    expect(h.mounted.size).toBeLessThan(40);

    // Cached card is skipped without calling fill()
    h.cached.add(1500);
    h.scroll(751 * 200);
    await vi.advanceTimersByTimeAsync(120);
    const filledPages = h.fill.mock.calls.map(([c]) => Number(c.dataset.page));
    expect(filledPages).not.toContain(1500);
    h.stop();
  });

  it('preserves mounted nodes, exact total padding height, cached images, and end add-slot', () => {
    stubMinimalDocument();
    vi.stubGlobal('window', { cancelAnimationFrame: vi.fn(), clearTimeout: vi.fn() });
    const container = makeElement('aside', { id: 'app-sidebar' });
    container.replaceChildren = vi.fn();
    container.hasChildNodes = () => true;
    const panel = new SidePanelsComponent(container) as any;

    const totalPages = 700;
    expect(totalPages).toBeGreaterThan(VIRTUAL_THUMBNAIL_THRESHOLD);
    const totalRows = Math.ceil((totalPages + 1) / 2); // 351 rows
    const stride = 200;
    const doc: any = {
      id: 'doc-700',
      pageCount: totalPages,
      pages: Array.from({ length: totalPages }, () => ({})),
      bookmarks: [],
      userBookmarks: [{ id: 'bm-5', pageIndex: 5, title: 'Page 6' }],
      annotations: { 4: [{ id: 'a1' }] },
    };

    panel._thumbnailCache.set('doc-700:0:5', 'data:image/jpeg;base64,CACHED5');
    panel._isVirtualized = true;
    mockState.activeDocument = doc;

    const list = makeElement('div', { id: 'thumbnail-list', class: 'thumbnail-list' });
    list.appendChild(makeElement('div', { id: 'thumbnail-drop-indicator' }));

    // Mount rows 0..8
    const map1 = panel.syncVirtualThumbnailRange(list, doc, 0, 8, stride, 16);
    expect(map1.size).toBe(16);
    expect(list.style.paddingTop).toBe('0px');
    expect(list.style.paddingBottom).toBe(`${(totalRows - 8) * stride}px`);
    expect(list.querySelector('.thumbnail-add-slot')).toBeNull();
    // Cached + bookmarked card 5 renders immediately with cached img & is-bookmarked
    const card5 = map1.get(5)!;
    expect(card5._html).toContain('data:image/jpeg;base64,CACHED5');
    expect(card5._html).toContain('is-bookmarked');
    expect(card5._html).not.toContain('is-loading');

    // Small scroll to rows 1..9 preserves card 5's exact DOM node identity
    const map2 = panel.syncVirtualThumbnailRange(list, doc, 1, 9, stride, 16);
    expect(map2.get(5)).toBe(card5);
    expect(map2.has(0)).toBe(false);
    expect(map2.has(17)).toBe(true);
    expect(list.style.paddingTop).toBe(`${stride}px`);
    expect(list.style.paddingBottom).toBe(`${(totalRows - 9) * stride}px`);

    // Scroll to the end row: .thumbnail-add-slot mounts with paddingBottom === 0
    const mapEnd = panel.syncVirtualThumbnailRange(list, doc, totalRows - 6, totalRows, stride, 16);
    expect(list.style.paddingBottom).toBe('0px');
    expect(list.querySelector('.thumbnail-add-slot')).not.toBeNull();
    expect(mapEnd.has(totalPages - 1)).toBe(true);
  });

  it('pins active drag source card when scrolled out of virtual window and computes exact dataset.page drop index', () => {
    stubMinimalDocument();
    vi.stubGlobal('window', { cancelAnimationFrame: vi.fn(), clearTimeout: vi.fn() });
    const container = makeElement('aside', { id: 'app-sidebar' });
    container.replaceChildren = vi.fn();
    container.hasChildNodes = () => true;
    const panel = new SidePanelsComponent(container) as any;

    const totalPages = 700;
    const doc: any = {
      id: 'doc-dnd',
      pageCount: totalPages,
      pages: Array.from({ length: totalPages }, () => ({})),
      bookmarks: [],
      userBookmarks: [],
      annotations: {},
    };
    panel._isVirtualized = true;
    mockState.activeDocument = doc;

    const list = makeElement('div', { id: 'thumbnail-list', class: 'thumbnail-list' });
    list._rect = { left: 0, top: 0, right: 260, bottom: 70000, width: 260, height: 70000 };
    list.appendChild(makeElement('div', { id: 'thumbnail-drop-indicator' }));
    panel.bindThumbnailList(list, doc);

    // Mount rows 0..4 and start dragging page 2
    const m1 = panel.syncVirtualThumbnailRange(list, doc, 0, 4, 200, 16);
    const card2 = m1.get(2)!;
    list.dispatch('dragstart', { target: card2, dataTransfer: { setData: vi.fn(), effectAllowed: '' } });
    expect(panel._pinnedDragIdx).toBe(2);
    expect(panel._pinnedDragCard).toBe(card2);

    // Auto-scroll far down to rows 200..204 (pages 400..407): page 2 stays pinned in DOM, invisible
    const m2 = panel.syncVirtualThumbnailRange(list, doc, 200, 204, 200, 16);
    expect(m2.has(2)).toBe(false);
    expect(card2.parentElement).toBe(list);
    expect(card2.classList.contains('is-drag-pinned')).toBe(true);

    // Position cards 400 and 401 side-by-side and drop on the RIGHT half of page 401 -> insert at 402
    const card400 = m2.get(400)!;
    const card401 = m2.get(401)!;
    card400._rect = { left: 10, top: 100, right: 120, bottom: 280, width: 110, height: 180 };
    card401._rect = { left: 140, top: 100, right: 250, bottom: 280, width: 110, height: 180 };
    list.dispatch('drop', {
      clientX: 230,
      clientY: 160,
      dataTransfer: { types: ['text/plain'], files: [] },
    });

    expect(mockState.movePages).toHaveBeenCalledWith([2], 402);
    // Pinned source card is cleaned up after drop
    expect(panel._pinnedDragCard).toBeNull();
    expect(panel._pinnedDragIdx).toBeNull();
    expect(card2.parentElement).toBeNull();
  });

  it('supports Shift-range selection, Ctrl toggle, bookmark toggle, and auto-scroll to off-screen active page', () => {
    stubMinimalDocument();
    vi.stubGlobal('window', { cancelAnimationFrame: vi.fn(), clearTimeout: vi.fn() });
    const contentArea = makeElement('div', { id: 'sidebar-tab-content' });
    contentArea.scrollTop = 0;
    contentArea.clientHeight = 600;
    const container = makeElement('aside', { id: 'app-sidebar' });
    container.replaceChildren = vi.fn();
    container.hasChildNodes = () => true;
    container.appendChild(contentArea);
    const panel = new SidePanelsComponent(container) as any;

    const totalPages = 500;
    const doc: any = {
      id: 'doc-sel',
      pageCount: totalPages,
      pages: Array.from({ length: totalPages }, () => ({})),
      bookmarks: [],
      userBookmarks: mockState.userBookmarks,
      annotations: {},
    };
    panel._isVirtualized = true;
    mockState.activeDocument = doc;
    panel._virtualOrigin = 60;
    panel._virtualStride = 200;

    const list = makeElement('div', { id: 'thumbnail-list', class: 'thumbnail-list' });
    list.appendChild(makeElement('div', { id: 'thumbnail-drop-indicator' }));
    contentArea.appendChild(list);
    panel.bindThumbnailList(list, doc);

    const mounted = panel.syncVirtualThumbnailRange(list, doc, 0, 5, 200, 16);

    // Normal click sets anchor and navigates
    list.dispatch('click', { target: mounted.get(1) });
    expect(mockState.scrollToPage).toHaveBeenCalledWith(1);
    expect(Array.from(mockState.selectedPageIndices)).toEqual([1]);

    // Shift-click selects range [1..4]
    list.dispatch('click', { target: mounted.get(4), shiftKey: true });
    expect(Array.from(mockState.selectedPageIndices)).toEqual([1, 2, 3, 4]);

    // Ctrl-click toggles single page off
    list.dispatch('click', { target: mounted.get(2), ctrlKey: true });
    expect(mockState.selectedPageIndices.has(2)).toBe(false);
    expect(mockState.selectedPageIndices.has(4)).toBe(true);

    // Bookmark toggle on page 3
    const bmBtn = mounted.get(3)!.querySelector('[data-thumb-bookmark]');
    list.dispatch('click', { target: bmBtn });
    expect(mockState.addBookmark).toHaveBeenCalledWith(3, 'Page 4');
    // Scrolling away and back keeps bookmark state from doc.userBookmarks
    panel.syncVirtualThumbnailRange(list, doc, 100, 104, 200, 16);
    const remounted = panel.syncVirtualThumbnailRange(list, doc, 0, 5, 200, 16);
    expect(remounted.get(3)!._html).toContain('is-bookmarked');

    // Off-screen active page auto-scrolls contentArea mathematically
    mockState.activePageIndex = 200; // row 100 -> rowTop = 60 + 20000 = 20060
    panel._lastActivePageIndex = 0;
    panel.syncPageSelection();
    expect(contentArea.scrollTop).toBe(20060 + 200 - 600);
  });
});
