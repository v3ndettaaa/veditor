import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Annotation,
  DocumentSession,
  LatexAnnotation,
  PenAnnotation,
  ShapeAnnotation,
  StickyNoteAnnotation,
} from '../src/core/types';
import type { LatexRasterResult } from '../src/core/latex-renderer';

const latexMocks = vi.hoisted(() => ({
  rasterizeLatexFormula: vi.fn<(opts: any) => Promise<LatexRasterResult>>(),
  primeLatexImage: vi.fn<(pngDataUrl: string) => void>(),
  repaintAllRenderedAnnotations: vi.fn<() => void>(),
}));

vi.mock('../src/core/latex-renderer', () => ({
  rasterizeLatexFormula: (...args: any[]) => latexMocks.rasterizeLatexFormula(args[0]),
}));

vi.mock('../src/annotations/engine', () => ({
  annotationEngine: {
    primeLatexImage: (url: string) => latexMocks.primeLatexImage(url),
    clearLatexImageCache: vi.fn(),
  },
}));

vi.mock('../src/ui/components/markup-library', () => ({
  addToMarkupLibrary: vi.fn(),
}));

vi.mock('../src/ui/components/toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('../src/input/pointer-handler', () => ({
  pointerHandler: {
    isPointerDown: false,
    rectCornerLockMode: true,
    setRectCornerLockMode: vi.fn(),
    editExistingTextAnnotation: vi.fn(),
    editExistingStickyNote: vi.fn(),
  },
}));

import { store } from '../src/core/store';
import { history } from '../src/core/history';
import {
  PropertiesPanelComponent,
  executeBatchModifyTargets,
  resolveLiveAnnotation as resolvePanelLiveAnnotation,
} from '../src/ui/components/properties-panel';
import {
  FloatingPropsBarComponent,
  resolveLiveAnnotation as resolveFloatingLiveAnnotation,
  resolveLiveAnnotations as resolveFloatingLiveAnnotations,
} from '../src/ui/components/floating-props';

// ---------------------------------------------------------------------------
// Minimal HTML-parsing DOM harness for real component handler execution in Node
// ---------------------------------------------------------------------------

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = '') {
    for (const cls of initial.split(/\s+/).filter(Boolean)) this.set.add(cls);
  }
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    if (force === true) {
      this.set.add(name);
      return true;
    }
    if (force === false) {
      this.set.delete(name);
      return false;
    }
    if (this.set.has(name)) {
      this.set.delete(name);
      return false;
    }
    this.set.add(name);
    return true;
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

class FakeStyle {
  private props = new Map<string, string>();
  public left = '';
  public top = '';
  public opacity = '';
  public backgroundColor = '';
  public display = '';
  setProperty(k: string, v: string) {
    this.props.set(k, String(v));
  }
  getPropertyValue(k: string): string {
    return this.props.get(k) ?? '';
  }
}

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'path', 'meta', 'link']);

class FakeElement {
  public readonly tagName: string;
  public id = '';
  public type = '';
  public min = '';
  public max = '';
  public step = '';
  public value = '';
  public offsetWidth = 340;
  public scrollLeft = 0;
  public scrollTop = 0;
  public parentElement: FakeElement | null = null;
  public children: FakeElement[] = [];
  public classList: FakeClassList = new FakeClassList();
  public style: FakeStyle = new FakeStyle();
  public dataset: Record<string, string> = {};
  public attributes = new Map<string, string>();
  public listeners = new Map<string, Array<(e: any) => void>>();
  private _rawHtml = '';
  private _doc: FakeDocument;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this._doc = doc;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList = new FakeClassList(val);
    this.attributes.set('class', val);
  }

  get innerHTML(): string {
    return this._rawHtml;
  }
  set innerHTML(html: string) {
    this.replaceChildren();
    this._rawHtml = html;
    if (!html) return;
    parseHtmlInto(this, html, this._doc);
  }

  hasChildNodes(): boolean {
    return this.children.length > 0;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    const active = this._doc.activeElement;
    if (active && this.contains(active) && active !== this) {
      // Simulate browser blur when removing a focused descendant.
      this._doc.activeElement = null;
      active.dispatchEvent({ type: 'blur', target: active, stopPropagation() {}, preventDefault() {} });
    }
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this._rawHtml = '';
    for (const n of nodes) this.appendChild(n);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  contains(other: unknown): boolean {
    if (!(other instanceof FakeElement)) return false;
    let cur: FakeElement | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
    if (name === 'id') this.id = val;
    else if (name === 'class') this.classList = new FakeClassList(val);
    else if (name === 'type') this.type = val;
    else if (name === 'min') this.min = val;
    else if (name === 'max') this.max = val;
    else if (name === 'step') this.step = val;
    else if (name === 'value') this.value = val;
    else if (name.startsWith('data-')) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      this.dataset[camel] = val;
    }
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.classList.toString() || null;
    if (name.startsWith('data-')) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      if (camel in this.dataset) return this.dataset[camel];
    }
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (e: any) => void): void {
    let list = this.listeners.get(type);
    if (!list) {
      list = [];
      this.listeners.set(type, list);
    }
    list.push(fn);
  }

  removeEventListener(type: string, fn: (e: any) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(event: {
    type: string;
    target?: FakeElement;
    key?: string;
    stopPropagation?: () => void;
    preventDefault?: () => void;
  }): boolean {
    const ev = {
      ...event,
      target: event.target ?? this,
      stopPropagation: event.stopPropagation ?? (() => {}),
      preventDefault: event.preventDefault ?? (() => {}),
    };
    const list = this.listeners.get(ev.type);
    if (list) {
      for (const fn of list.slice()) fn(ev);
    }
    return true;
  }

  focus(): void {
    this._doc.activeElement = this;
    this.dispatchEvent({ type: 'focus', target: this });
  }

  blur(): void {
    if (this._doc.activeElement === this) {
      this._doc.activeElement = null;
    }
    this.dispatchEvent({ type: 'blur', target: this });
  }

  select(): void {}

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchesSimpleSelector(this, part));
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  // Handle basic compound selectors: tag#id.cls1.cls2[attr="val"][attr2]
  let rem = selector.trim();
  if (!rem) return false;

  const tagMatch = rem.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }

  while (rem.length > 0) {
    if (rem[0] === '#') {
      const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      if (el.id !== m[1]) return false;
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '.') {
      const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      if (!el.classList.contains(m[1])) return false;
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '[') {
      const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
      if (!m) return false;
      const actual = el.getAttribute(m[1]);
      if (m[2] !== undefined) {
        if (actual !== m[2]) return false;
      } else if (actual === null) {
        return false;
      }
      rem = rem.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function parseHtmlInto(root: FakeElement, html: string, doc: FakeDocument): void {
  const stack: FakeElement[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const [, closeTag, openTag, rawAttrs, selfClosing] = match;
    if (closeTag) {
      const upper = closeTag.toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === upper) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (!openTag) continue;
    const el = new FakeElement(openTag, doc);
    if (rawAttrs) {
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const attrName = am[1];
        const attrVal = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(attrName, attrVal);
      }
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing && !VOID_TAGS.has(openTag.toLowerCase())) {
      stack.push(el);
    }
  }
}

class FakeDocument {
  public activeElement: FakeElement | null = null;
  public documentElement = { dir: 'ltr' };
  public body: FakeElement;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  getElementById(id: string): FakeElement | null {
    return this.body.querySelector(`#${id}`);
  }

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector);
  }
}

// ---------------------------------------------------------------------------
// Helpers & fixtures
// ---------------------------------------------------------------------------

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDoc(
  id: string,
  annotations: Annotation[] = [],
  fileData: Uint8Array = new Uint8Array([0x25, 0x50, 0x44, 0x46])
): DocumentSession {
  const now = 1_000;
  return {
    id,
    name: `${id}.pdf`,
    fileData,
    pageCount: 1,
    pages: [
      {
        pageIndex: 0,
        pageNumber: 1,
        width: 612,
        height: 792,
        originalWidth: 612,
        originalHeight: 792,
        rotation: 0,
      },
    ],
    bookmarks: [],
    annotations: { 0: annotations },
    annotationsInitialized: true,
    layers: {},
    activePageIndex: 0,
    createdAt: now,
    lastModifiedAt: now,
    lastSavedAt: now,
  };
}

function makePen(id = 'pen-1', opacity = 1): PenAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'pen',
    box: { x: 20, y: 30, width: 80, height: 40 },
    points: [
      { x: 20, y: 30, pressure: 0.5 },
      { x: 100, y: 70, pressure: 0.5 },
    ],
    color: '#111827',
    strokeWidth: 3,
    opacity,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makeRect(id = 'rect-1'): ShapeAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'rectangle',
    box: { x: 40, y: 50, width: 120, height: 80 },
    strokeColor: '#ef4444',
    fillColor: 'transparent',
    fillOpacity: 1,
    strokeWidth: 2,
    strokeStyle: 'solid',
    outline: true,
    opacity: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makeStickyNote(id = 'note-1', textColor = '#3b2f1e'): StickyNoteAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'sticky-note',
    box: { x: 60, y: 60, width: 200, height: 180 },
    text: 'Hello note',
    color: '#fef08a',
    textColor,
    fontSize: 18,
    fontFamily: 'Manrope',
    textAlign: 'left',
    author: 'Tester',
    strokes: [],
    opacity: 1,
    collapsed: false,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makeLatex(id = 'latex-1', color = '#111827', fontSize = 22): LatexAnnotation {
  return {
    id,
    pageIndex: 0,
    layerId: 'default',
    type: 'latex',
    box: { x: 100, y: 120, width: 140, height: 48 },
    latex: 'E = mc^2',
    displayMode: true,
    color,
    fontSize,
    pngDataUrl: 'data:image/png;base64,INITIAL',
    opacity: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function findStrongReference(root: unknown, targets: ReadonlySet<unknown>): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || (typeof cur !== 'object' && typeof cur !== 'function')) continue;
    if (targets.has(cur)) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (cur instanceof WeakMap || cur instanceof WeakSet || cur instanceof WeakRef) continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    if (cur instanceof Map) {
      for (const [k, v] of cur.entries()) {
        stack.push(k, v);
      }
      continue;
    }
    if (cur instanceof Set) {
      for (const v of cur.values()) stack.push(v);
      continue;
    }
    for (const key of Object.keys(cur as Record<string, unknown>)) {
      stack.push((cur as Record<string, unknown>)[key]);
    }
  }
  return false;
}

function fireInput(el: FakeElement, nextValue: string): void {
  el.value = nextValue;
  el.dispatchEvent({ type: 'input', target: el });
}

function fireClick(el: FakeElement): void {
  el.dispatchEvent({ type: 'click', target: el });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Stale selected annotation & closed-session hygiene in PropertiesPanel and FloatingPropsBar', () => {
  let fakeDoc: FakeDocument;
  let activePanels: PropertiesPanelComponent[];
  let activeBars: FloatingPropsBarComponent[];

  beforeEach(() => {
    activePanels = [];
    activeBars = [];
    latexMocks.rasterizeLatexFormula.mockReset();
    latexMocks.primeLatexImage.mockReset();
    latexMocks.repaintAllRenderedAnnotations.mockReset();

    fakeDoc = new FakeDocument();
    const fakeWindow: any = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      app: {
        repaintAllRenderedAnnotations: latexMocks.repaintAllRenderedAnnotations,
      },
    };
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWindow);

    store.closeAllDocumentTabs();
    store.resetSettingsToDefault();
    store.setPropertiesPanelOpen(true);
    history.clear();
  });

  afterEach(() => {
    for (const panel of activePanels) panel.destroy();
    for (const bar of activeBars) bar.destroy();
    store.closeAllDocumentTabs();
    history.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mountPanel(): { panel: PropertiesPanelComponent; container: FakeElement } {
    const container = fakeDoc.createElement('aside');
    fakeDoc.body.appendChild(container);
    const panel = new PropertiesPanelComponent(container as unknown as HTMLElement);
    activePanels.push(panel);
    return { panel, container };
  }

  function mountFloatingBar(): { bar: FloatingPropsBarComponent; container: FakeElement } {
    const parent = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(parent);
    const bar = new FloatingPropsBarComponent(parent as unknown as HTMLElement);
    activeBars.push(bar);
    const container = parent.querySelector('#floating-props-bar')!;
    return { bar, container };
  }

  describe('PropertiesPanelComponent continuous input & undo/redo', () => {
    it('handles opacity 100 -> 40 -> 100 while slider stays focused without rebuilding DOM', () => {
      const doc = makeDoc('doc-prop-op', [makePen('pen-1', 1)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('pen-1');

      const { container } = mountPanel();
      const slider = container.querySelector('#prop-opacity-slider')!;
      expect(slider).toBeTruthy();

      // Keep focus on slider so render() skips DOM rebuild during continuous drag.
      slider.focus();
      slider.dataset.dragging = '1';

      fireInput(slider, '40');
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      expect(container.querySelector('#prop-opacity-slider')).toBe(slider);

      // Returning to 100 must compute delta from live 0.4 -> 1.0, not stale 1.0 -> 1.0.
      fireInput(slider, '100');
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);
      expect(container.querySelector('#prop-opacity-slider')).toBe(slider);

      // Undo/redo must step cleanly 1.0 -> 0.4 -> 1.0 -> 0.4 -> 1.0.
      history.undo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      history.undo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);
      expect(history.canUndo).toBe(false);

      history.redo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      history.redo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);
    });

    it('handles transparent fill -> 50 -> 0 cleanly with accurate undo/redo', () => {
      const doc = makeDoc('doc-prop-fill', [makeRect('rect-1')]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('rect-1');

      const { container } = mountPanel();
      const fillSlider = container.querySelector('#prop-fill-opacity-slider')!;
      expect(fillSlider).toBeTruthy();

      fillSlider.focus();
      fillSlider.dataset.dragging = '1';

      // Step 1: transparent -> 50% fill using stroke fallback color (#ef4444)
      fireInput(fillSlider, '50');
      let live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);
      expect(container.querySelector('#prop-fill-opacity-slider')).toBe(fillSlider);

      // Step 2: 50% -> 0% must restore fillColor to 'transparent' (stale snapshot would miss fillColor delta)
      fireInput(fillSlider, '0');
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(0);

      // Undo #1 -> 50% filled
      history.undo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);

      // Undo #2 -> initial transparent state
      history.undo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(1);
      expect(history.canUndo).toBe(false);

      // Redo #1 -> 50% filled, Redo #2 -> 0% transparent
      history.redo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);

      history.redo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(0);
    });

    it('handles sticky note text color A -> B -> A continuously with accurate undo/redo', () => {
      const colorA = '#3b2f1e';
      const colorB = '#dc2626';
      const doc = makeDoc('doc-prop-sticky', [makeStickyNote('note-1', colorA)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('note-1');

      const { container } = mountPanel();
      const picker = container.querySelector('#prop-note-textcolor')!;
      expect(picker).toBeTruthy();

      picker.focus();

      fireInput(picker, colorB);
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);
      expect(container.querySelector('#prop-note-textcolor')).toBe(picker);

      fireInput(picker, colorA);
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);

      history.undo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);

      history.undo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);
      expect(history.canUndo).toBe(false);

      history.redo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);

      history.redo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);
    });
  });

  describe('FloatingPropsBarComponent continuous input & undo/redo', () => {
    it('handles opacity 100 -> 40 -> 100 while slider stays focused without rebuilding DOM', () => {
      const doc = makeDoc('doc-fp-op', [makePen('pen-1', 1)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('pen-1');

      const { bar, container } = mountFloatingBar();
      bar.show();

      const slider = container.querySelector('#fp-opacity-slider')!;
      expect(slider).toBeTruthy();
      slider.focus();
      slider.dataset.dragging = '1';

      fireInput(slider, '40');
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      expect(container.querySelector('#fp-opacity-slider')).toBe(slider);

      fireInput(slider, '100');
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);

      history.undo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      history.undo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);
      expect(history.canUndo).toBe(false);

      history.redo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(0.4, 5);
      history.redo();
      expect((doc.annotations[0][0] as PenAnnotation).opacity).toBeCloseTo(1.0, 5);
    });

    it('handles transparent fill -> 50 -> 0 cleanly with accurate undo/redo', () => {
      const doc = makeDoc('doc-fp-fill', [makeRect('rect-1')]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('rect-1');

      const { bar, container } = mountFloatingBar();
      bar.show();

      const fillSlider = container.querySelector('#fp-fill-opacity-slider')!;
      expect(fillSlider).toBeTruthy();
      fillSlider.focus();
      fillSlider.dataset.dragging = '1';

      fireInput(fillSlider, '50');
      let live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);
      expect(container.querySelector('#fp-fill-opacity-slider')).toBe(fillSlider);

      fireInput(fillSlider, '0');
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(0);

      history.undo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);

      history.undo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(1);

      history.redo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('#ef4444');
      expect(live.fillOpacity).toBeCloseTo(0.5, 5);

      history.redo();
      live = doc.annotations[0][0] as ShapeAnnotation;
      expect(live.fillColor).toBe('transparent');
      expect(live.fillOpacity).toBe(0);
    });

    it('handles sticky note text color A -> B -> A continuously without detaching picker', () => {
      const colorA = '#3b2f1e';
      const colorB = '#2563eb';
      const doc = makeDoc('doc-fp-sticky', [makeStickyNote('note-1', colorA)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('note-1');

      const { bar, container } = mountFloatingBar();
      bar.show();

      const picker = container.querySelector('#fp-note-textcolor-picker')!;
      expect(picker).toBeTruthy();
      picker.focus();

      fireInput(picker, colorB);
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);
      expect(container.querySelector('#fp-note-textcolor-picker')).toBe(picker);

      fireInput(picker, colorA);
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);

      history.undo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);

      history.undo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);
      expect(history.canUndo).toBe(false);

      history.redo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorB);

      history.redo();
      expect((doc.annotations[0][0] as StickyNoteAnnotation).textColor).toBe(colorA);
    });
  });

  describe('Asynchronous LaTeX formula updates', () => {
    it('handles sequential async LaTeX color A -> B -> A with accurate undo/redo', async () => {
      const colorA = '#111827';
      const colorB = '#ef4444';
      const doc = makeDoc('doc-latex-aba', [makeLatex('latex-1', colorA, 22)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('latex-1');

      const rasterToB = makeDeferred<LatexRasterResult>();
      const rasterToA = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula
        .mockReturnValueOnce(rasterToB.promise)
        .mockReturnValueOnce(rasterToA.promise);

      const { bar, container } = mountFloatingBar();
      bar.show();

      const picker = container.querySelector('#fp-color-picker')!;
      picker.focus();

      // Step 1: A -> B
      fireInput(picker, colorB);
      rasterToB.resolve({
        pngDataUrl: 'data:image/png;base64,COLOR_B',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      let live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe(colorB);
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_B');

      // Step 2: B -> A from the same focused picker
      fireInput(picker, colorA);
      rasterToA.resolve({
        pngDataUrl: 'data:image/png;base64,COLOR_A_2',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe(colorA);
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_A_2');

      history.undo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe(colorB);
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_B');

      history.undo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe(colorA);
      expect(live.pngDataUrl).toBe('data:image/png;base64,INITIAL');

      history.redo();
      expect((doc.annotations[0][0] as LatexAnnotation).color).toBe(colorB);
      history.redo();
      expect((doc.annotations[0][0] as LatexAnnotation).color).toBe(colorA);
    });

    it('drops out-of-order stale rasterizations and preserves undo/redo for the winning update', async () => {
      const doc = makeDoc('doc-latex-order', [makeLatex('latex-1', '#111827', 22)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('latex-1');

      const firstRaster = makeDeferred<LatexRasterResult>();
      const secondRaster = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula
        .mockReturnValueOnce(firstRaster.promise)
        .mockReturnValueOnce(secondRaster.promise);

      const { bar, container } = mountFloatingBar();
      bar.show();

      const picker = container.querySelector('#fp-color-picker')!;
      picker.focus();

      // Kick off B (#ef4444), then C (#10b981) before B resolves.
      fireInput(picker, '#ef4444');
      fireInput(picker, '#10b981');
      expect(latexMocks.rasterizeLatexFormula).toHaveBeenCalledTimes(2);

      // Resolve newer C first.
      secondRaster.resolve({
        pngDataUrl: 'data:image/png;base64,COLOR_C',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      let live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe('#10b981');
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_C');

      // Resolve older B afterwards: must be ignored.
      firstRaster.resolve({
        pngDataUrl: 'data:image/png;base64,COLOR_B_STALE',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe('#10b981');
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_C');

      // Single undo restores the initial formula color & PNG.
      history.undo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe('#111827');
      expect(live.pngDataUrl).toBe('data:image/png;base64,INITIAL');
      expect(history.canUndo).toBe(false);

      history.redo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.color).toBe('#10b981');
      expect(live.pngDataUrl).toBe('data:image/png;base64,COLOR_C');
    });

    it('preserves unrelated concurrent edits (opacity) when async fontSize update commits and undoes', async () => {
      const doc = makeDoc('doc-latex-concurrent', [makeLatex('latex-1', '#111827', 22)]);
      store.setActiveDocument(doc);
      history.switchDocument(doc.id);
      store.selectAnnotation('latex-1');

      const sizeRaster = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula.mockReturnValueOnce(sizeRaster.promise);

      const { bar, container } = mountFloatingBar();
      bar.show();

      const incBtn = container.querySelector('#fp-width-inc')!;
      fireClick(incBtn);
      expect(latexMocks.rasterizeLatexFormula).toHaveBeenCalledTimes(1);

      // While fontSize rasterization is pending, change opacity via slider.
      const opSlider = container.querySelector('#fp-opacity-slider')!;
      opSlider.focus();
      fireInput(opSlider, '50');
      expect((doc.annotations[0][0] as LatexAnnotation).opacity).toBeCloseTo(0.5, 5);

      // Now finish async fontSize rasterization.
      sizeRaster.resolve({
        pngDataUrl: 'data:image/png;base64,SIZE_24',
        widthPt: 160,
        heightPt: 54,
      });
      await flushMicrotasks();

      let live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.fontSize).toBe(24);
      expect(live.pngDataUrl).toBe('data:image/png;base64,SIZE_24');
      expect(live.opacity).toBeCloseTo(0.5, 5);

      // Undoing the fontSize edit restores 22 + INITIAL PNG without clobbering opacity 0.5.
      history.undo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.fontSize).toBe(22);
      expect(live.pngDataUrl).toBe('data:image/png;base64,INITIAL');
      expect(live.opacity).toBeCloseTo(0.5, 5);

      // Undoing opacity restores 1.0.
      history.undo();
      live = doc.annotations[0][0] as LatexAnnotation;
      expect(live.opacity).toBeCloseTo(1.0, 5);
    });

    it('ignores in-flight LaTeX rasterization if the formula text changed concurrently or the session switched', async () => {
      const docA = makeDoc('doc-latex-a', [makeLatex('latex-1', '#111827', 22)]);
      const docB = makeDoc('doc-latex-b', [makeLatex('latex-1', '#111827', 22)]);
      store.setActiveDocument(docA);
      history.switchDocument(docA.id);
      store.selectAnnotation('latex-1');

      const rasterA = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula.mockReturnValueOnce(rasterA.promise);

      const { bar, container } = mountFloatingBar();
      bar.show();

      const swatch = container.querySelector('[data-fp-color="#f43f5e"]')!;
      fireClick(swatch);
      expect(latexMocks.rasterizeLatexFormula).toHaveBeenCalledTimes(1);

      // Switch to docB (which even has a same-id latex annotation) before rasterA settles.
      store.setActiveDocument(docB);
      history.switchDocument(docB.id);

      rasterA.resolve({
        pngDataUrl: 'data:image/png;base64,LATE_A',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      // Neither docA nor docB should be mutated, and docB history stays empty.
      expect((docA.annotations[0][0] as LatexAnnotation).color).toBe('#111827');
      expect((docA.annotations[0][0] as LatexAnnotation).pngDataUrl).toBe('data:image/png;base64,INITIAL');
      expect((docB.annotations[0][0] as LatexAnnotation).color).toBe('#111827');
      expect((docB.annotations[0][0] as LatexAnnotation).pngDataUrl).toBe('data:image/png;base64,INITIAL');
      expect(history.canUndo).toBe(false);

      // Also verify concurrent raster-affecting edit on the same doc cancels the pending raster.
      store.selectAnnotation('latex-1');
      bar.show();
      const rasterB = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula.mockReturnValueOnce(rasterB.promise);
      const swatchB = container.querySelector('[data-fp-color="#10b981"]')!;
      fireClick(swatchB);

      // External formula edit changes `latex` before rasterB finishes.
      (docB.annotations[0][0] as LatexAnnotation).latex = 'a^2 + b^2 = c^2';

      rasterB.resolve({
        pngDataUrl: 'data:image/png;base64,STALE_FORMULA',
        widthPt: 140,
        heightPt: 48,
      });
      await flushMicrotasks();

      expect((docB.annotations[0][0] as LatexAnnotation).color).toBe('#111827');
      expect((docB.annotations[0][0] as LatexAnnotation).pngDataUrl).toBe('data:image/png;base64,INITIAL');
      expect(history.canUndo).toBe(false);
    });
  });

  describe('Stale session guards, active DOM teardown & closed-document memory hygiene', () => {
    it('blocks stale-session helper calls and detached control events across doc switch and selection clear', () => {
      const docA = makeDoc('doc-stale-a', [makePen('shared-id', 1)]);
      const docB = makeDoc('doc-stale-b', [makePen('shared-id', 1)]);
      store.setActiveDocument(docA);
      history.switchDocument(docA.id);
      store.selectAnnotation('shared-id');

      const { container: panelEl } = mountPanel();
      const { bar, container: barEl } = mountFloatingBar();
      bar.show();

      // Grab references to mounted controls from docA before switching.
      const oldPanelSlider = panelEl.querySelector('#prop-opacity-slider')!;
      const oldBarSlider = barEl.querySelector('#fp-opacity-slider')!;
      expect(oldPanelSlider).toBeTruthy();
      expect(oldBarSlider).toBeTruthy();

      // Simulate active drag state when document switches to docB.
      oldPanelSlider.focus();
      oldPanelSlider.dataset.dragging = '1';
      oldBarSlider.dataset.dragging = '1';
      (bar as any)._isDraggingSlider = true;

      store.setActiveDocument(docB);
      history.switchDocument(docB.id);

      // Both containers must have dropped docA controls immediately, even mid-drag.
      expect(panelEl.hasChildNodes()).toBe(false);
      expect(panelEl.classList.contains('collapsed')).toBe(true);
      expect(barEl.hasChildNodes()).toBe(false);
      expect(barEl.classList.contains('is-hidden')).toBe(true);

      // Exported helpers must reject stale originDoc.
      expect(resolvePanelLiveAnnotation(docA, 0, 'shared-id')).toBeNull();
      expect(resolveFloatingLiveAnnotation(docA, 0, 'shared-id')).toBeNull();
      expect(resolveFloatingLiveAnnotations(docA, [{ id: 'shared-id', pageIndex: 0 }])).toEqual([]);
      expect(
        executeBatchModifyTargets(docA, [{ id: 'shared-id', pageIndex: 0 }], (a) => ({
          ...a,
          opacity: 0.2,
        }))
      ).toBe(false);

      // Firing lingering events on old detached controls must mutate neither docA nor docB.
      fireInput(oldPanelSlider, '25');
      fireInput(oldBarSlider, '25');
      expect((docA.annotations[0][0] as PenAnnotation).opacity).toBe(1);
      expect((docB.annotations[0][0] as PenAnnotation).opacity).toBe(1);
      expect(history.canUndo).toBe(false);

      // Even on the same doc, clearing selection invalidates detached controls immediately.
      store.selectAnnotation('shared-id');
      bar.show();
      const docBPanelSlider = panelEl.querySelector('#prop-opacity-slider')!;
      const docBBarSlider = barEl.querySelector('#fp-opacity-slider')!;
      docBPanelSlider.focus();
      docBPanelSlider.dataset.dragging = '1';

      store.clearSelection();
      expect(panelEl.hasChildNodes()).toBe(false);
      expect(barEl.hasChildNodes()).toBe(false);

      fireInput(docBPanelSlider, '30');
      fireInput(docBBarSlider, '30');
      expect((docB.annotations[0][0] as PenAnnotation).opacity).toBe(1);
      expect(history.canUndo).toBe(false);
    });

    it('drops controls on collapse/hide and retains zero strong references to closed documents or bytes', () => {
      vi.useFakeTimers();

      const bigBytes = new Uint8Array(64 * 1024);
      bigBytes[0] = 0x25;
      const pen = makePen('pen-close', 1);
      const latex = makeLatex('latex-close', '#111827', 22);
      const closedDoc = makeDoc('doc-to-close', [pen, latex], bigBytes);

      store.setActiveDocument(closedDoc);
      history.switchDocument(closedDoc.id);
      store.selectAnnotation('pen-close');

      const { panel, container: panelEl } = mountPanel();
      const { bar, container: barEl } = mountFloatingBar();
      bar.show();

      expect(panelEl.hasChildNodes()).toBe(true);
      expect(barEl.hasChildNodes()).toBe(true);

      // Queue a hover hide timeout and also verify collapsing/hiding drops DOM immediately.
      bar.setHoverState(false);
      expect((bar as any)._hoverTimeout).not.toBeNull();

      // Hide both UI surfaces BEFORE closing the document (reproduces the already-hidden leak).
      store.setPropertiesPanelOpen(false);
      bar.hideImmediate();

      expect(panelEl.classList.contains('collapsed')).toBe(true);
      expect(panelEl.hasChildNodes()).toBe(false);
      expect(barEl.classList.contains('is-hidden')).toBe(true);
      expect(barEl.hasChildNodes()).toBe(false);
      expect((bar as any)._hoverTimeout).toBeNull();

      // Also test closing while visible AND with an unresolved async LaTeX rasterization in flight.
      store.setPropertiesPanelOpen(true);
      store.selectAnnotation('latex-close');
      bar.show();
      const hungRaster = makeDeferred<LatexRasterResult>();
      latexMocks.rasterizeLatexFormula.mockReturnValueOnce(hungRaster.promise);
      const colorBtn = barEl.querySelector('[data-fp-color="#6366f1"]')!;
      fireClick(colorBtn);

      // Now close the document tab while controls were mounted & async rasterization is pending.
      store.closeDocumentTab(closedDoc.id);

      expect(panelEl.hasChildNodes()).toBe(false);
      expect(panelEl.classList.contains('collapsed')).toBe(true);
      expect(barEl.hasChildNodes()).toBe(false);
      expect(barEl.classList.contains('is-hidden')).toBe(true);

      // Verify neither component nor its DOM container holds any strong reference to the closed doc,
      // its raw PDF bytes, or its annotations.
      const forbiddenRefs = new Set<unknown>([closedDoc, bigBytes, pen, latex]);
      expect(findStrongReference(panel, forbiddenRefs)).toBe(false);
      expect(findStrongReference(panelEl, forbiddenRefs)).toBe(false);
      expect(findStrongReference(bar, forbiddenRefs)).toBe(false);
      expect(findStrongReference(barEl, forbiddenRefs)).toBe(false);

      // Even if a queued timer fires after close, nothing resurrects or mutates closedDoc.
      vi.runAllTimers();
      expect(barEl.hasChildNodes()).toBe(false);
      expect(panelEl.hasChildNodes()).toBe(false);
    });

    it('prevents teardown blur on focused numeric input from committing stale values on doc switch', () => {
      const docA = makeDoc('doc-blur-a', [makePen('pen-1', 1)]);
      const docB = makeDoc('doc-blur-b', [makePen('pen-1', 1)]);
      store.setActiveDocument(docA);
      history.switchDocument(docA.id);
      store.selectAnnotation('pen-1');

      const { container: panelEl } = mountPanel();
      const opNum = panelEl.querySelector('#prop-opacity-val')!;
      expect(opNum).toBeTruthy();

      // User starts typing a new opacity but switches documents before pressing Enter.
      opNum.focus();
      opNum.value = '35';

      // replaceChildren() during onBeforeDocumentChange blurs opNum synchronously;
      // the renderEpoch bump must suppress committing 35 to either doc.
      store.setActiveDocument(docB);
      history.switchDocument(docB.id);

      expect((docA.annotations[0][0] as PenAnnotation).opacity).toBe(1);
      expect((docB.annotations[0][0] as PenAnnotation).opacity).toBe(1);
      expect(history.canUndo).toBe(false);
      expect(panelEl.hasChildNodes()).toBe(false);
    });

    it('allows closed DocumentSession and its bytes to be garbage-collected when --expose-gc is enabled', async () => {
      const { panel, container: panelEl } = mountPanel();
      const { bar, container: barEl } = mountFloatingBar();

      // Run in a separate synchronous frame so the async test generator cannot retain locals.
      const openInteractAndClose = (): {
        docRef: WeakRef<DocumentSession>;
        bytesRef: WeakRef<Uint8Array>;
      } => {
        const bytes = new Uint8Array(128 * 1024);
        const doc = makeDoc('doc-gc-check', [makePen('pen-gc', 1), makeLatex('latex-gc', '#111827', 22)], bytes);
        const docRef = new WeakRef(doc);
        const bytesRef = new WeakRef(bytes);

        store.setActiveDocument(doc);
        history.switchDocument(doc.id);
        store.selectAnnotation('pen-gc');
        bar.show();

        // Hide while still open, then reopen with LaTeX and start a pending rasterization, then close.
        store.setPropertiesPanelOpen(false);
        bar.hideImmediate();

        store.setPropertiesPanelOpen(true);
        store.selectAnnotation('latex-gc');
        bar.show();
        const pending = makeDeferred<LatexRasterResult>();
        latexMocks.rasterizeLatexFormula.mockReturnValueOnce(pending.promise);
        fireClick(barEl.querySelector('[data-fp-color="#6366f1"]')!);

        store.closeDocumentTab(doc.id);
        history.removeDocument(doc.id);
        // Clear mock call history so vi.fn() args do not hold anything either.
        latexMocks.rasterizeLatexFormula.mockClear();
        return { docRef, bytesRef };
      };

      const { docRef, bytesRef } = openInteractAndClose();

      expect(panelEl.hasChildNodes()).toBe(false);
      expect(barEl.hasChildNodes()).toBe(false);

      const gc = (globalThis as { gc?: () => void }).gc;
      if (typeof gc === 'function') {
        for (let i = 0; i < 6; i++) {
          gc();
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(docRef.deref()).toBeUndefined();
        expect(bytesRef.deref()).toBeUndefined();
      } else {
        // Without --expose-gc, still verify component & DOM containers retain no reference.
        const derefedDoc = docRef.deref();
        const derefedBytes = bytesRef.deref();
        if (derefedDoc && derefedBytes) {
          const forbidden = new Set<unknown>([derefedDoc, derefedBytes]);
          expect(findStrongReference(panel, forbidden)).toBe(false);
          expect(findStrongReference(panelEl, forbidden)).toBe(false);
          expect(findStrongReference(bar, forbidden)).toBe(false);
          expect(findStrongReference(barEl, forbidden)).toBe(false);
        }
      }
    });
  });
});
