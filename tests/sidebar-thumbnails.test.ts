import { afterEach, expect, it, vi } from 'vitest';
import { watchSidebarThumbnails } from '../src/ui/sidebar-thumbnails';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function sidebar(count = 700) {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const cached = new Set<number>();
  const reads = vi.fn((index: number) => cached.has(index) ? {} : null);
  const classes = new Set<string>();
  const root = Object.assign(new EventTarget(), {
    scrollTop: 0, clientHeight: 180, children: [],
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
    querySelectorAll: () => cards,
    getBoundingClientRect: () => ({ top: 100 })
  }) as unknown as HTMLElement;
  let toolbar = 0;
  const measure = vi.fn((index: number) => ({
    top: 100 + toolbar + Math.floor(index / 2) * 200 - root.scrollTop, height: 184
  }));
  const cards = Array.from({ length: count }, (_, index) => ({
    getBoundingClientRect: () => measure(index), querySelector: () => reads(index)
  } as unknown as HTMLElement));
  const disconnect = vi.fn();
  let resize: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { resize = cb; }
    observe() {}
    disconnect = disconnect;
  });
  function scroll(top: number) {
    root.scrollTop = top;
    root.dispatchEvent(new Event('scroll'));
  }
  return { root, cards, cached, reads, measure, scroll, classes, disconnect,
    layout: (offset = 0) => { toolbar = offset; resize(); } };
}

it('skips cached cards and bounds work to the destination even after skipping hundreds of pages', async () => {
  const { root, cards, cached, reads, measure, scroll, layout, classes, disconnect } = sidebar();
  const fill = vi.fn(async (_card: HTMLElement) => true);
  cached.add(600);
  const stop = watchSidebarThumbnails(root, false, () => false, fill);
  layout();
  measure.mockClear();
  scroll(60000);
  await vi.advanceTimersByTimeAsync(60);
  expect(fill).not.toHaveBeenCalled();
  expect(classes.has('is-scrolling')).toBe(true);
  await vi.advanceTimersByTimeAsync(60);
  expect(fill.mock.calls[0][0]).toBe(cards[601]);
  expect(fill.mock.calls[1][0]).not.toBe(cards[600]);
  expect(classes.size).toBe(0);
  expect(measure).not.toHaveBeenCalled();
  expect(reads.mock.calls.length).toBeLessThan(40);
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
});

it('serializes heavy renders and cancels offscreen and detached work', async () => {
  const { root, layout, scroll } = sidebar();
  let busy = true;
  const fill = vi.fn((_card: HTMLElement, signal: AbortSignal) =>
    new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false))));
  const stop = watchSidebarThumbnails(root, true, () => busy, fill);
  layout();
  await vi.advanceTimersByTimeAsync(80);
  expect(fill).not.toHaveBeenCalled();
  busy = false;
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledOnce();
  scroll(1800);
  expect(fill.mock.calls[0][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledTimes(2);
  stop();
  expect(fill.mock.calls[1][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledTimes(2);
});

it('shows visible previews during slow scrolling and waits for idle before prefetching', async () => {
  const { root, cards, cached, layout, scroll } = sidebar(3);
  const fill = vi.fn(async (_card: HTMLElement) => true);
  cached.add(0);
  const stop = watchSidebarThumbnails(root, true, () => false, fill);
  layout();
  scroll(6);
  await vi.advanceTimersByTimeAsync(40);
  expect(fill.mock.calls.map(([card]) => card)).toEqual([cards[1]]);
  await vi.advanceTimersByTimeAsync(70);
  expect(fill.mock.calls.map(([card]) => card)).toEqual([cards[1], cards[2]]);
  stop();
});

it('remeasures when the selection bar shifts the grid and renders a partial last row', async () => {
  const { root, cards, layout } = sidebar(101);
  const fill = vi.fn(async (_card: HTMLElement) => true);
  root.scrollTop = 10210;
  const stop = watchSidebarThumbnails(root, false, () => false, fill);
  layout();
  layout(200);
  await vi.advanceTimersByTimeAsync(18);
  expect(fill.mock.calls[0][0]).toBe(cards[100]);
  stop();
});

it('aborts in-flight off-screen nearby prefetch jobs when fast scrolling starts', async () => {
  const { root, cards, cached, layout, scroll } = sidebar(40);
  // Mark rows 0 and 1 as already cached so idle prefetch picks off-screen card 4.
  for (let i = 0; i < 4; i++) cached.add(i);
  const fill = vi.fn((_card: HTMLElement, signal: AbortSignal) =>
    new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false))));
  const stop = watchSidebarThumbnails(root, true, () => false, fill);
  layout();
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledOnce();
  expect(fill.mock.calls[0][0]).toBe(cards[4]);
  expect(fill.mock.calls[0][1].aborted).toBe(false);

  // Fast scroll (100px / 32ms > 2 px/ms) keeping card 4 off-screen must abort speculative nearby work.
  scroll(100);
  expect(fill.mock.calls[0][1].aborted).toBe(true);
  stop();
});
