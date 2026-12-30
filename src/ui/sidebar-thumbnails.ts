export interface VirtualThumbnailWindow {
  list: HTMLElement;
  totalPages: number;
  rowGap?: number;
  syncRange: (startRow: number, endRow: number, stride: number, rowGap: number) => Map<number, HTMLElement>;
  onMetrics?: (origin: number, stride: number, rowGap: number) => void;
}

/** The two-column grid has fixed-size rows, even under content-visibility.
 * Measure only on resize and keep a small window of pending cards.
 * When `virtual` is supplied, only visible + overscan rows are mounted in the DOM. */
export function watchSidebarThumbnails(
  root: HTMLElement,
  heavy: boolean,
  busy: () => boolean,
  fill: (card: HTMLElement, signal: AbortSignal, rendered: () => void) => Promise<boolean>,
  virtual?: VirtualThumbnailWindow
): () => void {
  const staticCards = virtual ? null : root.querySelectorAll<HTMLElement>('.thumbnail-card[data-page]');
  if (!virtual && (!staticCards || !staticCards.length)) return () => {};
  if (virtual && virtual.totalPages <= 0) return () => {};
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
  let rowGap = virtual?.rowGap ?? 16;
  let height = 0;
  let first = -1;
  let end = -1;
  let mountedFirst = -1;
  let mountedEnd = -1;
  let lastMounted: Map<number, HTMLElement> = new Map();
  const totalRows = virtual ? Math.ceil((virtual.totalPages + 1) / 2) : 0;

  function readRowGap(): number {
    if (!virtual) return 16;
    if (typeof virtual.rowGap === 'number' && Number.isFinite(virtual.rowGap) && virtual.rowGap >= 0) {
      return virtual.rowGap;
    }
    if (typeof getComputedStyle === 'function') {
      const parsed = parseFloat(getComputedStyle(virtual.list).rowGap);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return 16;
  }

  function enqueueCard(card: HTMLElement | undefined, isVis: boolean): void {
    if (!card || ready.has(card)) return;
    if (card.querySelector('img:not([data-stale])')) {
      ready.add(card);
      return;
    }
    (isVis ? visible : nearby).add(card);
  }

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

    if (virtual) {
      const mountBuffer = Math.max(buffer + 1, 6);
      const nextMountFirst = Math.max(0, startRow - mountBuffer);
      const nextMountEnd = Math.min(totalRows, endRow + mountBuffer);
      if (nextMountFirst !== mountedFirst || nextMountEnd !== mountedEnd) {
        mountedFirst = nextMountFirst;
        mountedEnd = nextMountEnd;
        lastMounted = virtual.syncRange(mountedFirst, mountedEnd, stride, rowGap);
      }
      const from = Math.max(0, first - buffer) * 2;
      const to = Math.min(virtual.totalPages, (end + buffer) * 2);
      for (let i = from; i < to; i++) {
        enqueueCard(lastMounted.get(i), i >= first * 2 && i < end * 2);
      }
    } else if (staticCards) {
      const from = Math.max(0, first - buffer) * 2;
      const to = Math.min(staticCards.length, (end + buffer) * 2);
      for (let i = from; i < to; i++) {
        enqueueCard(staticCards[i], i >= first * 2 && i < end * 2);
      }
    }

    for (const [card, job] of jobs) {
      if (!visible.has(card) && (fast || !nearby.has(card))) job.abort();
    }
  }

  function measure(): void {
    if (stopped) return;
    const top = root.scrollTop;
    const rootTop = root.getBoundingClientRect().top;
    if (virtual) {
      rowGap = readRowGap();
      origin = virtual.list.getBoundingClientRect().top - rootTop + top;
      // Ensure at least the first row is mounted so we can read exact card height.
      if (lastMounted.size === 0) {
        const probeStride = stride > 0 ? stride : 200;
        lastMounted = virtual.syncRange(0, Math.min(totalRows, 2), probeStride, rowGap);
        mountedFirst = 0;
        mountedEnd = Math.min(totalRows, 2);
      }
      let nextStride = 0;
      for (const [idx, card] of lastMounted) {
        const nextRowCard = lastMounted.get(idx + 2);
        if (nextRowCard) {
          const delta = nextRowCard.getBoundingClientRect().top - card.getBoundingClientRect().top;
          if (delta > 10) {
            nextStride = delta;
            break;
          }
        }
      }
      if (nextStride <= 0) {
        const sampleCard = lastMounted.values().next().value;
        if (sampleCard) {
          const h = sampleCard.getBoundingClientRect().height;
          if (h > 10) nextStride = h + rowGap;
        }
      }
      if (nextStride > 0 && Math.abs(nextStride - stride) > 0.5) {
        stride = nextStride;
        mountedFirst = -1;
        mountedEnd = -1;
      }
      virtual.onMetrics?.(origin, stride, rowGap);
    } else if (staticCards) {
      const rect = staticCards[0].getBoundingClientRect();
      origin = rect.top - rootTop + top;
      stride = staticCards.length > 2 ? staticCards[2].getBoundingClientRect().top - rect.top : rect.height;
    }
    height = root.clientHeight;
    first = -1;
    updateWindow(top);
    schedule();
  }

  // Track the toolbar and selection bar too: they shift the grid's origin.
  const resize = new ResizeObserver(measure);
  resize.observe(root);
  if (virtual) {
    for (const child of root.children) {
      if (child !== virtual.list) resize.observe(child);
    }
  } else if (staticCards) {
    resize.observe(staticCards[0]);
    for (const child of root.children) resize.observe(child);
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
    updateWindow(top);
    if (fast) {
      for (const [card, job] of jobs) {
        if (!visible.has(card)) job.abort();
      }
    }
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
    jobs.clear();
    visible.clear();
    nearby.clear();
    rendering.clear();
    lastMounted = new Map();
  };
}
