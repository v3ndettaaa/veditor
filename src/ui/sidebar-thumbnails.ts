/** The two-column grid has fixed-size rows, even under content-visibility.
 * Measure only on resize and keep a small window of pending cards. */
export function watchSidebarThumbnails(
  root: HTMLElement,
  heavy: boolean,
  busy: () => boolean,
  fill: (card: HTMLElement, signal: AbortSignal, rendered: () => void) => Promise<boolean>
): () => void {
  const cards = root.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]');
  if (!cards.length) return () => {};
  const ready = new WeakSet<HTMLElement>();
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
      if (await fill(card, controller.signal, rendered)) ready.add(card);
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

  let origin = 0;
  let stride = 0;
  let height = 0;
  let first = -1;
  let end = -1;
  function updateWindow(top: number) {
    if (stopped || stride <= 0 || !height) return;
    const startRow = Math.max(0, Math.floor((top - origin) / stride));
    const endRow = Math.ceil((top - origin + height) / stride);
    if (first === startRow && end === endRow) return;
    first = startRow;
    end = endRow;
    const buffer = Math.ceil((heavy ? 420 : 840) / stride);
    visible.clear();
    nearby.clear();
    const from = Math.max(0, first - buffer) * 2;
    const to = Math.min(cards.length, (end + buffer) * 2);
    for (let i = from; i < to; i++) {
      const card = cards[i];
      if (ready.has(card)) continue;
      if (card.querySelector('img:not([data-stale])')) {
        ready.add(card);
        continue;
      }
      const queue = i >= first * 2 && i < end * 2 ? visible : nearby;
      queue.add(card);
    }
    for (const [card, job] of jobs) {
      if (!visible.has(card) && !nearby.has(card)) job.abort();
    }
  }

  // Track the toolbar and selection bar too: they shift the grid's origin.
  const resize = new ResizeObserver(() => {
    if (stopped) return;
    const rect = cards[0].getBoundingClientRect();
    const top = root.scrollTop;
    origin = rect.top - root.getBoundingClientRect().top + top;
    stride = cards.length > 2 ? cards[2].getBoundingClientRect().top - rect.top : rect.height;
    height = root.clientHeight;
    first = -1;
    updateWindow(top);
    schedule();
  });
  resize.observe(root);
  resize.observe(cards[0]);
  for (const child of root.children) resize.observe(child);

  function onScroll() {
    const now = performance.now();
    const top = root.scrollTop;
    // Don't start decoding full scans as rows fly past. At reading speed,
    // continue filling visible rows but defer speculative work until idle.
    const elapsed = Math.max(8, Math.min(32, now - lastTime));
    fast = Math.abs(top - lastTop) > 2 * elapsed;
    lastTop = top;
    lastTime = now;
    updateWindow(top);
    if (!settle) root.classList.add('is-scrolling');
    clearTimeout(settle);
    settle = window.setTimeout(() => {
      fast = false;
      settle = 0;
      root.classList.remove('is-scrolling');
      schedule();
    }, 75);
    schedule();
  }
  root.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    stopped = true;
    root.classList.remove('is-scrolling');
    resize.disconnect();
    root.removeEventListener('scroll', onScroll);
    clearTimeout(settle);
    clearTimeout(retry);
    cancelAnimationFrame(frame);
    for (const job of jobs.values()) job.abort();
  };
}
