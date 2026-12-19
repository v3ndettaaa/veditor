import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const closeListeners = new Set<(tabId: string) => void>();
  const subscribeListeners = new Set<() => void>();
  return {
    sidebarOpen: true,
    activeSidebarTab: 'thumbnails' as const,
    activeDocument: null as null | { id: string; pageCount: number; bookmarks: []; userBookmarks: []; annotations: Record<number, []> },
    closeListeners,
    subscribeListeners,
    emitClose(tabId: string) {
      for (const listener of closeListeners) listener(tabId);
    },
  };
});

vi.mock('../src/core/store', () => ({
  store: {
    get sidebarOpen() { return state.sidebarOpen; },
    get activeSidebarTab() { return state.activeSidebarTab; },
    get activeDocument() { return state.activeDocument; },
    appSettings: { language: 'en' },
    searchMatches: [],
    searchQuery: '',
    selectedAnnotationIds: new Set<string>(),
    subscribe: (fn: () => void) => {
      state.subscribeListeners.add(fn);
      return () => state.subscribeListeners.delete(fn);
    },
    onTabClosed: (fn: (tabId: string) => void) => {
      state.closeListeners.add(fn);
      return () => state.closeListeners.delete(fn);
    },
    clearSearchResults: vi.fn(),
  },
}));

vi.mock('../src/core/page-ops', () => ({ onPageStructureChanged: vi.fn() }));
vi.mock('../src/core/history', () => ({ history: { historyList: [] }, DeleteAnnotationsCommand: class {} }));
vi.mock('../src/core/viewport', () => ({ viewportManager: {} }));
vi.mock('../src/core/pdf-engine', () => ({ pdfEngine: { isCurrentDocHeavy: false, interactionActive: false, isDisplayRenderBusy: false } }));
vi.mock('../src/core/page-actions', () => ({ pageActions: {} }));
vi.mock('../src/ui/sidebar-thumbnails', () => ({ watchSidebarThumbnails: vi.fn(() => () => {}) }));
vi.mock('../src/ui/components/context-menu', () => ({ openContextMenu: vi.fn() }));
vi.mock('../src/ui/components/crop-dialog', () => ({ cropDialog: {} }));
vi.mock('../src/ui/components/toast', () => ({ showToast: vi.fn() }));

import { SidePanelsComponent } from '../src/ui/components/side-panels';

function createContainerStub() {
  const classes = new Set<string>(['collapsed']);
  const attrs = new Map<string, string>();
  const replaceChildren = vi.fn();
  const container = {
    inert: true,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    replaceChildren,
    hasChildNodes: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  return { container, classes, attrs, replaceChildren };
}

afterEach(() => {
  state.closeListeners.clear();
  state.subscribeListeners.clear();
  state.sidebarOpen = true;
  state.activeDocument = null;
  vi.unstubAllGlobals();
});

describe('SidePanelsComponent cleanup lifecycle', () => {
  it('evicts only the closed tab thumbnail caches and anchor state on tab close', () => {
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('window', { cancelAnimationFrame, clearTimeout: vi.fn() });
    const { container } = createContainerStub();
    const panel = new SidePanelsComponent(container) as any;

    panel._thumbnailCache.set('doc-a:0:0', 'data:a0');
    panel._thumbnailCache.set('doc-a:1:2', 'data:a2');
    panel._thumbnailCache.set('doc-b:0:0', 'data:b0');
    panel._prevThumbnailByPage.set('doc-a:0', 'data:a0');
    panel._prevThumbnailByPage.set('doc-b:0', 'data:b0');
    panel._anchorDocId = 'doc-a';
    panel._pageAnchor = 3;
    panel._selectionMode = true;

    state.emitClose('doc-a');

    expect(Array.from(panel._thumbnailCache.keys())).toEqual(['doc-b:0:0']);
    expect(Array.from(panel._prevThumbnailByPage.keys())).toEqual(['doc-b:0']);
    expect(panel._anchorDocId).toBeNull();
    expect(panel._pageAnchor).toBeNull();
    expect(panel._selectionMode).toBe(false);

    // Closing a different tab preserves active anchor state for doc-b.
    panel._anchorDocId = 'doc-b';
    panel._pageAnchor = 1;
    panel._selectionMode = true;
    state.emitClose('doc-c');
    expect(panel._anchorDocId).toBe('doc-b');
    expect(panel._pageAnchor).toBe(1);
    expect(panel._selectionMode).toBe(true);
  });

  it('preserves sidebar DOM and caches when merely collapsing while a document is open', () => {
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('window', { cancelAnimationFrame, clearTimeout: vi.fn() });
    const { container, classes, replaceChildren } = createContainerStub();
    state.activeDocument = { id: 'doc-a', pageCount: 2, bookmarks: [], userBookmarks: [], annotations: {} };
    state.sidebarOpen = false;
    const panel = new SidePanelsComponent(container) as any;

    panel._thumbnailCache.set('doc-a:0:0', 'data:a0');
    panel._prevThumbnailByPage.set('doc-a:0', 'data:a0');
    panel._lastRenderKey = 'keep-me';

    panel.render();

    expect(classes.has('collapsed')).toBe(true);
    expect(replaceChildren).not.toHaveBeenCalled();
    expect(panel._thumbnailCache.size).toBe(1);
    expect(panel._prevThumbnailByPage.size).toBe(1);
    expect(panel._lastRenderKey).toBe('keep-me');
  });

  it('clears DOM, caches, timers, rAF, and internal state when the last document closes', () => {
    const cancelAnimationFrame = vi.fn();
    const clearTimeout = vi.fn();
    vi.stubGlobal('window', { cancelAnimationFrame, clearTimeout });
    const { container, classes, attrs, replaceChildren } = createContainerStub();
    state.activeDocument = null;
    state.sidebarOpen = true;
    const panel = new SidePanelsComponent(container) as any;
    replaceChildren.mockClear();
    classes.delete('collapsed');
    container.inert = false;

    panel._thumbnailCache.set('doc-a:0:0', 'data:a0');
    panel._prevThumbnailByPage.set('doc-a:0', 'data:a0');
    panel._docSwitchRenderRafId = 42;
    panel._searchDebounceTimer = 99;
    panel._searchToken = 5;
    panel._lastRenderKey = 'old-key';
    panel._lastRenderedTab = 'thumbnails';
    panel._lastActivePageIndex = 7;
    panel._anchorDocId = 'doc-a';
    panel._pageAnchor = 2;
    panel._selectionMode = true;

    panel.render();

    expect(classes.has('collapsed')).toBe(true);
    expect(attrs.get('aria-hidden')).toBe('true');
    expect(container.inert).toBe(true);
    expect(replaceChildren).toHaveBeenCalledTimes(1);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(42);
    expect(clearTimeout).toHaveBeenCalledWith(99);
    expect(panel._docSwitchRenderRafId).toBeNull();
    expect(panel._searchDebounceTimer).toBeNull();
    expect(panel._searchToken).toBe(6);
    expect(panel._thumbnailCache.size).toBe(0);
    expect(panel._prevThumbnailByPage.size).toBe(0);
    expect(panel._lastRenderKey).toBe('');
    expect(panel._lastRenderedTab).toBe('');
    expect(panel._lastActivePageIndex).toBe(-1);
    expect(panel._anchorDocId).toBeNull();
    expect(panel._pageAnchor).toBeNull();
    expect(panel._selectionMode).toBe(false);
  });
});
