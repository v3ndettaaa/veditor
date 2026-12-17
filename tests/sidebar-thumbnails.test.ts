import { afterEach, expect, it, vi } from 'vitest';
import { watchSidebarThumbnails } from '../src/ui/sidebar-thumbnails';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function sidebar() {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const cards = Array.from({ length: 5 }, (_, index) => ({
    index, querySelector: () => index === 4 ? {} : null
  } as unknown as HTMLElement));
  const root = Object.assign(new EventTarget(), { scrollTop: 0, querySelectorAll: () => cards }) as unknown as HTMLElement;
  const observers: Observer[] = [];
  class Observer {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
    constructor(private callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
      expect(options.root).toBe(root);
      observers.push(this);
    }
    update(indices: number[], isIntersecting = true) {
      this.callback(indices.map(i => ({ target: cards[i], isIntersecting } as unknown as IntersectionObserverEntry)),
        this as unknown as IntersectionObserver);
    }
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  return { cards, root, observers };
}

it('skips cached cards, discards fast-scroll misses and prioritizes the destination over prefetch', async () => {
  const { root, cards, observers } = sidebar();
  const fill = vi.fn(async (_card: HTMLElement) => true);
  const stop = watchSidebarThumbnails(root, false, () => false, fill);
  const [visible, nearby] = observers;
  expect(visible.observe).toHaveBeenCalledTimes(4);
  nearby.update([0, 1, 2]);
  visible.update([0]);
  root.scrollTop = 900;
  root.dispatchEvent(new Event('scroll'));
  visible.update([0], false);
  nearby.update([0], false);
  visible.update([2]);
  await vi.advanceTimersByTimeAsync(60);
  expect(fill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60);
  expect(fill.mock.calls.map(([card]) => card)).toEqual([cards[2], cards[1]]);
  stop();
  expect(visible.disconnect).toHaveBeenCalledOnce();
  expect(nearby.disconnect).toHaveBeenCalledOnce();
});

it('serializes heavy renders and cancels offscreen and detached work', async () => {
  const { root, observers } = sidebar();
  let busy = true;
  const fill = vi.fn((_card: HTMLElement, signal: AbortSignal) =>
    new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false))));
  const stop = watchSidebarThumbnails(root, true, () => busy, fill);
  const [visible, nearby] = observers;
  visible.update([0, 1]);
  nearby.update([0, 1]);
  await vi.advanceTimersByTimeAsync(80);
  expect(fill).not.toHaveBeenCalled();
  busy = false;
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledOnce();
  visible.update([0], false);
  nearby.update([0], false);
  expect(fill.mock.calls[0][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(30);
  expect(fill).toHaveBeenCalledTimes(2);
  stop();
  expect(fill.mock.calls[1][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(fill).toHaveBeenCalledTimes(2);
});

it('shows visible previews during slow scrolling and waits for idle before prefetching', async () => {
  const { root, cards, observers } = sidebar();
  const fill = vi.fn(async (_card: HTMLElement) => true);
  const stop = watchSidebarThumbnails(root, true, () => false, fill);
  const [visible, nearby] = observers;
  root.scrollTop = 6;
  root.dispatchEvent(new Event('scroll'));
  nearby.update([1, 2]);
  visible.update([2]);
  await vi.advanceTimersByTimeAsync(40);
  expect(fill.mock.calls.map(([card]) => card)).toEqual([cards[2]]);
  await vi.advanceTimersByTimeAsync(70);
  expect(fill.mock.calls.map(([card]) => card)).toEqual([cards[2], cards[1]]);
  stop();
});
