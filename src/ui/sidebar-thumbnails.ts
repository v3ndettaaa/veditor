/**
 * Bound sidebar work to separate visibility and prefetch windows.
 * Observe cards rather than their contents: content-visibility may skip
 * layout of the latter until a row is close to the viewport.
 */
export function watchSidebarThumbnails(
  root: HTMLElement,
  heavy: boolean,
  busy: () => boolean,
  fill: (card: HTMLElement, signal: AbortSignal, rendered: () => void) => Promise<boolean>
): () => void {
  const visible = new Set<HTMLElement>();
  const nearby = new Set<HTMLElement>();
  // Let asynchronous JPEG encoding and decoding of a finished canvas
  // overlap the next render without building an unbounded pipeline.
  const jobs = new Map<HTMLElement, AbortController>();
  const rendering = new Set<HTMLElement>();
  let stopped = false;
  let frame = 0;
  let retry = 0;
  let settle = 0;
  let fast = false;
  let lastTop = 0;
  let lastTime = performance.now();

  function schedule() {
    if (stopped || jobs.size >= 3 || frame || retry || fast) return;
    // Once stationary, let PDF.js schedule the display frame itself instead
    // of adding a whole extra frame of latency per visible preview.
    if (!settle && available(visible)) {
      retry = window.setTimeout(run, 0);
    } else if (available(visible) || (!settle && available(nearby))) {
      frame = requestAnimationFrame(run);
    }
  }

  function available(cards: Set<HTMLElement>) {
    for (const card of cards) if (!jobs.has(card)) return card;
    return undefined;
  }

  async function run() {
    frame = retry = 0;
    if (stopped || fast) return;
    const card = available(visible) ?? (!settle && available(nearby));
    if (!card) return;
    // Fill one two-column row at rest; serialize scans and prefetches.
    const limit = !heavy && !settle && visible.has(card) ? 2 : 1;
    if (rendering.size >= limit) return;
    if (busy()) {
      retry = window.setTimeout(() => {
        retry = 0;
        schedule();
      }, 60);
      return;
    }
    const controller = new AbortController();
    jobs.set(card, controller);
    rendering.add(card);
    if (rendering.size < limit) schedule();
    const rendered = () => {
      rendering.delete(card);
      schedule();
    };
    try {
      if (await fill(card, controller.signal, rendered)) {
        viewport.unobserve(card);
        lookahead.unobserve(card);
      }
    } catch (error) {
      if (!controller.signal.aborted) console.warn('Sidebar preview failed:', error);
    } finally {
      // A failed page may be retried when it re-enters, never in a tight loop.
      if (!controller.signal.aborted) {
        visible.delete(card);
        nearby.delete(card);
      }
      jobs.delete(card);
      rendered();
    }
  }

  function observe(set: Set<HTMLElement>, margin: number) {
    return new IntersectionObserver(entries => {
      if (stopped) return;
      for (const entry of entries) {
        const card = entry.target as HTMLElement;
        if (entry.isIntersecting) set.add(card);
        else {
          set.delete(card);
          if (set === nearby) jobs.get(card)?.abort();
        }
      }
      schedule();
    }, { root, rootMargin: `${margin}px 0px` });
  }
  const viewport = observe(visible, 0);
  const lookahead = observe(nearby, heavy ? 420 : 840);
  for (const card of root.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]')) {
    if (card.querySelector('img:not([data-stale])')) continue;
    viewport.observe(card);
    lookahead.observe(card);
  }

  function onScroll() {
    const now = performance.now();
    const top = root.scrollTop;
    // Don't start decoding full scans as rows fly past. At reading speed,
    // continue filling visible rows but defer speculative work until idle.
    const elapsed = Math.max(8, Math.min(32, now - lastTime));
    fast = Math.abs(top - lastTop) > 2 * elapsed;
    lastTop = top;
    lastTime = now;
    clearTimeout(settle);
    settle = window.setTimeout(() => {
      fast = false;
      settle = 0;
      schedule();
    }, 75);
    schedule();
  }
  root.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    stopped = true;
    viewport.disconnect();
    lookahead.disconnect();
    root.removeEventListener('scroll', onScroll);
    clearTimeout(settle);
    clearTimeout(retry);
    cancelAnimationFrame(frame);
    for (const job of jobs.values()) job.abort();
  };
}
