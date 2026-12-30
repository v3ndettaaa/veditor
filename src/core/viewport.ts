/**
 * Virtualized Viewport Coordinator
 * Enables 60fps scrolling across 500+ page documents with zero memory bloat.
 */

import { store } from './store';
import { JumpHistoryItem, PageInfo, ViewMode, MIN_ZOOM, MAX_ZOOM } from './types';
import { persistDocPosition } from '../io/storage';
import { isElectron } from './platform';

// The floating toolbar is a sibling of the document, so native wheel
// scrolling over a tool cannot bubble to the document scroll container.
export function routeToolbarWheel(
  event: WheelEvent,
  container: HTMLElement,
  handleDocumentWheel: (event: WheelEvent) => void
): void {
  if (event.defaultPrevented || !event.cancelable || event.ctrlKey || event.metaKey ||
      event.shiftKey || event.altKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest('.toolbar-main-row') ||
      target.closest('.gn-popover, .tool-hover-card, input, textarea, select, [contenteditable]')) return;

  handleDocumentWheel(event);
  if (event.defaultPrevented) return; // A single-page flip consumed this notch.
  event.preventDefault();
  const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? container.clientHeight : 1;
  container.scrollBy({ top: event.deltaY * unit, behavior: 'instant' });
}

/** Horizontal breathing room (left + right combined) reserved by Fit Width. */
export const FIT_WIDTH_PADDING = 16;

export interface ViewportPageRect {
  pageIndex: number;
  top: number;
  height: number;
  width: number;
  left: number;
}

/**
 * Page dimensions with the user's rotation applied (90°/270° swap w/h).
 * `PageInfo` widths already include the PDF's native rotation, so only the
 * user rotation is considered here. Pure helper, unit-tested.
 */
export function rotatedPageSize(
  page: Pick<PageInfo, 'originalWidth' | 'originalHeight'>,
  userRotationDeg: number
): { width: number; height: number } {
  const swapped = ((userRotationDeg % 180) + 180) % 180 !== 0;
  return swapped
    ? { width: page.originalHeight, height: page.originalWidth }
    : { width: page.originalWidth, height: page.originalHeight };
}

/**
 * Normalizes `WheelEvent.deltaY` across pixel, line (`deltaMode === 1`), and
 * page (`deltaMode === 2`) modes and clamps extreme trackpad/X11/Wayland
 * libinput spikes so a single wheel notch cannot jump zoom wildly.
 */
export function normalizeWheelDeltaY(deltaY: number, deltaMode: number = 0): number {
  if (!Number.isFinite(deltaY)) return 0;
  let px = deltaY;
  if (deltaMode === 1) px *= 20;
  else if (deltaMode === 2) px *= 320;
  return Math.max(-160, Math.min(160, px));
}

/**
 * Computes the multiplicative zoom step for a `ctrl+wheel` / touchpad pinch
 * event. Non-Electron platforms keep the exact `exp(-normDeltaY * 0.0035)`
 * response; Electron Linux uses a single continuous `0.0055` curve with a
 * safe `±50px` per-event clamp (eliminating both discontinuity cliffs and
 * sudden Wayland/libinput zoom explosions while matching the default zoom sensitivity).
 */
export function computeWheelZoomFactor(
  deltaY: number,
  deltaMode: number = 0,
  electron: boolean = isElectron()
): number {
  const normDeltaY = normalizeWheelDeltaY(deltaY, deltaMode);
  if (!electron) {
    return Math.exp(-normDeltaY * 0.0035);
  }
  const clampedDelta = Math.max(-50, Math.min(50, normDeltaY));
  return Math.exp(-clampedDelta * 0.0055);
}

/**
 * Computes the inclusive page-index range `[start, end]` that should keep
 * lightweight zero-VRAM placeholder shells mounted in the DOM so even extreme
 * compositor-thread fast scrolling never outruns the DOM into an empty dark void.
 */
export function computePlaceholderShellRange(
  centerPage: number,
  pageCount: number,
  radius: number = 80
): { start: number; end: number } {
  if (pageCount <= 0) return { start: 0, end: -1 };
  if (pageCount <= 240) return { start: 0, end: pageCount - 1 };
  const clampedCenter = Math.max(0, Math.min(pageCount - 1, Math.floor(centerPage)));
  const safeRadius = Math.max(8, Math.floor(radius));
  return {
    start: Math.max(0, clampedCenter - safeRadius),
    end: Math.min(pageCount - 1, clampedCenter + safeRadius)
  };
}

/**
 * Pixel lead-in margin above and below the viewport used to promote approaching
 * pages into the immediate on-screen set before their first pixel enters view,
 * ensuring cached pages and annotations are already painted with zero pop-in.
 */
export function computeOnScreenLeadMargin(viewHeight: number): number {
  if (!Number.isFinite(viewHeight) || viewHeight <= 0) return 240;
  return Math.max(240, Math.min(480, Math.round(viewHeight * 0.35)));
}

/**
 * Classifies whether a scroll event represents sustained fast/fling scrolling
 * (where heavy PDF.js worker renders and canvas teardowns should be deferred)
 * versus normal mouse-wheel or reading-speed scrolling (where pages and
 * annotations should mount and update immediately with zero settle delay).
 */
export function classifyScrollFastMode(params: {
  distPx: number;
  dtMs: number;
  isKineticCoast: boolean;
  fastStreak: number;
}): { isFast: boolean; nextFastStreak: number } {
  const { distPx, dtMs, isKineticCoast, fastStreak } = params;
  if (isKineticCoast) {
    return { isFast: true, nextFastStreak: Math.max(2, fastStreak + 1) };
  }
  const safeDt = Math.max(1, Number.isFinite(dtMs) ? dtMs : 16);
  const safeDist = Math.max(0, Number.isFinite(distPx) ? distPx : 0);
  const velocity = safeDist / safeDt;

  // A long frame inflates dt during a fling. Avoid treating the resulting
  // large step as a stop and starting a full render in the middle of motion.
  if (safeDist > 170 || (fastStreak >= 2 && safeDist >= 90)) {
    return { isFast: true, nextFastStreak: fastStreak + 1 };
  }

  // Track consecutive rapid scroll events while ignoring isolated single
  // mouse-wheel notches (~100-120px) and gentle trackpad reading scrolls.
  const isRapidTick = safeDt < 90 && velocity > 1.35 && safeDist > 24;
  if (isRapidTick) {
    const nextStreak = fastStreak + 1;
    return {
      isFast: nextStreak >= 2,
      nextFastStreak: nextStreak
    };
  }

  return { isFast: false, nextFastStreak: 0 };
}

export interface ZoomGestureTransformState {
  baseZoom: number;
  scale: number;
  panX: number;
  panY: number;
}

/**
 * Advances a GPU-composited affine zoom preview `(scale, panX, panY)` by
 * multiplicative `factor` around viewport focal point `(focalX, focalY)` while
 * holding the exact content pixel under the cursor stationary (0.000px drift).
 */
export function stepZoomGestureTransform(
  state: ZoomGestureTransformState,
  factor: number,
  focalX: number,
  focalY: number,
  scrollLeft: number,
  scrollTop: number,
  minZoom: number = MIN_ZOOM,
  maxZoom: number = MAX_ZOOM
): ZoomGestureTransformState {
  if (!Number.isFinite(factor) || factor <= 0 || state.baseZoom <= 0 || state.scale <= 0) {
    return state;
  }
  const targetZoom = Math.max(minZoom, Math.min(maxZoom, state.baseZoom * state.scale * factor));
  const nextScale = targetZoom / state.baseZoom;
  const step = nextScale / state.scale;
  const fx = scrollLeft + focalX;
  const fy = scrollTop + focalY;
  return {
    baseZoom: state.baseZoom,
    scale: nextScale,
    panX: fx - (fx - state.panX) * step,
    panY: fy - (fy - state.panY) * step
  };
}

/**
 * Inverts a GPU-composited zoom gesture state to recover the exact pre-zoom
 * content-space coordinate currently sitting beneath `(focalX, focalY)`, so
 * committing the real layout produces a 0.000px seamless handoff.
 */
export function computeZoomCommitTarget(
  state: ZoomGestureTransformState,
  focalX: number,
  focalY: number,
  scrollLeft: number,
  scrollTop: number
): { finalZoom: number; baseContentX: number; baseContentY: number } {
  const s = Math.max(1e-6, state.scale);
  return {
    finalZoom: state.baseZoom * s,
    baseContentX: (scrollLeft + focalX - state.panX) / s,
    baseContentY: (scrollTop + focalY - state.panY) / s
  };
}

export interface AnimatedZoomOptions {
  focal?: { x: number; y: number };
  durationMs?: number;
  alignScrollLeft?: boolean;
}

export type AnimatedZoomHandler = (
  targetZoom: number,
  opts?: AnimatedZoomOptions
) => boolean;

/** Standard cubic ease-out curve clamped to `[0, 1]`. */
export function easeOutCubic(t: number): number {
  if (!Number.isFinite(t)) return 1;
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

/**
 * Interpolates zoom exponentially during an animated fit/zoom transition so
 * equal time steps correspond to uniform visual magnification speed.
 */
export function computeAnimatedZoomStep(
  startZoom: number,
  targetZoom: number,
  progress: number
): number {
  const safeStart = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, startZoom || 1));
  const safeTarget = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom || 1));
  const eased = easeOutCubic(progress);
  if (Math.abs(safeTarget - safeStart) < 1e-6) return safeTarget;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, safeStart * Math.pow(safeTarget / safeStart, eased)));
}

export interface SinglePageWheelEvalInput {
  now: number;
  deltaX: number;
  deltaY: number;
  deltaMode?: number;
  source?: 'wheel' | 'pan';
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  activePageIndex: number;
  pageCount: number;
}

export interface SinglePagePanEvalInput {
  now: number;
  deltaX: number;
  deltaY: number;
  startScrollTop: number;
  desiredScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  activePageIndex: number;
  pageCount: number;
}

export interface SinglePageWheelEvalResult {
  action: 'none' | 'swallow' | 'flip';
  targetPage?: number;
  direction?: 1 | -1;
}

const SINGLE_PAGE_EDGE_EPS_PX = 2.5;
const SINGLE_PAGE_GESTURE_PAUSE_MS = 115;
const SINGLE_PAGE_FLIP_COOLDOWN_MS = 320;
const SINGLE_PAGE_TRACKPAD_THRESHOLD_PX = 40;
const SINGLE_PAGE_PAN_EDGE_THRESHOLD_PX = 40;
const SINGLE_PAGE_PAN_OVERSHOOT_THRESHOLD_PX = 72;

/**
 * Coordinates mouse-wheel, trackpad, and pan-drag boundary page turns when
 * continuous scrolling is turned off (`viewMode === 'single'`). Prevents
 * single swipes from skipping past the bottom of tall pages or flipping
 * multiple pages during post-flick inertia, while allowing immediate 1-notch
 * mouse-wheel or deliberate pan page turns at the page edge.
 */
export class SinglePageEdgeScroller {
  private _lastWheelAt = 0;
  private _lastBlockedScrollAt = -Infinity;
  private _lastFlipAt = -Infinity;
  private _overscrollAccum = 0;
  private _overscrollDir: -1 | 0 | 1 = 0;
  private _inPostFlipInertia = false;
  private _lastTailAbsDelta = 0;
  private _edgeStreamLocked = false;

  public reset(): void {
    this._lastWheelAt = 0;
    this._lastBlockedScrollAt = -Infinity;
    this._lastFlipAt = -Infinity;
    this._overscrollAccum = 0;
    this._overscrollDir = 0;
    this._inPostFlipInertia = false;
    this._lastTailAbsDelta = 0;
    this._edgeStreamLocked = false;
  }

  public markFlip(now: number): void {
    this._lastFlipAt = now;
    this._inPostFlipInertia = true;
    this._overscrollAccum = 0;
    this._edgeStreamLocked = false;
  }

  public evaluatePan(input: SinglePagePanEvalInput): SinglePageWheelEvalResult {
    if (input.now - this._lastFlipAt < SINGLE_PAGE_FLIP_COOLDOWN_MS) {
      return { action: 'none' };
    }
    if (!Number.isFinite(input.deltaY) || Math.abs(input.deltaY) < 1) {
      return { action: 'none' };
    }
    if (Math.abs(input.deltaX) > Math.abs(input.deltaY) * 1.25) {
      return { action: 'none' };
    }

    const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
    const pageFits = maxScrollTop <= SINGLE_PAGE_EDGE_EPS_PX;

    let dir: 1 | -1 | 0 = 0;
    let overscroll = 0;
    let startedNearEdge = false;

    if (input.desiredScrollTop > maxScrollTop && input.deltaY < 0) {
      dir = 1;
      overscroll = input.desiredScrollTop - maxScrollTop;
      startedNearEdge = pageFits || input.startScrollTop >= maxScrollTop - 8;
    } else if (input.desiredScrollTop < 0 && input.deltaY > 0) {
      dir = -1;
      overscroll = -input.desiredScrollTop;
      startedNearEdge = pageFits || input.startScrollTop <= 8;
    } else {
      return { action: 'none' };
    }

    const targetPage = input.activePageIndex + dir;
    if (targetPage < 0 || targetPage >= input.pageCount) {
      return { action: 'none' };
    }

    const threshold = startedNearEdge
      ? SINGLE_PAGE_PAN_EDGE_THRESHOLD_PX
      : SINGLE_PAGE_PAN_OVERSHOOT_THRESHOLD_PX;
    if (overscroll < threshold) {
      return { action: 'none' };
    }

    this.markFlip(input.now);
    return { action: 'flip', targetPage, direction: dir };
  }

  public evaluateWheel(input: SinglePageWheelEvalInput): SinglePageWheelEvalResult {
    const deltaMode = input.deltaMode ?? 0;
    const rawScale =
      deltaMode === 1 ? 32 : deltaMode === 2 ? Math.max(240, input.clientHeight || 600) : 1;
    const dy = input.deltaY * rawScale;
    const dx = input.deltaX * (deltaMode === 1 ? 32 : 1);

    if (!Number.isFinite(dy) || Math.abs(dy) < 0.5) {
      return { action: 'none' };
    }
    if (Math.abs(dx) > Math.abs(dy) * 1.25) {
      return { action: 'none' };
    }

    const dir: 1 | -1 = dy > 0 ? 1 : -1;
    const targetPage = input.activePageIndex + dir;
    if (targetPage < 0 || targetPage >= input.pageCount) {
      this._overscrollAccum = 0;
      this._overscrollDir = 0;
      return { action: 'none' };
    }

    const now = input.now;
    const gap = this._lastWheelAt > 0 ? now - this._lastWheelAt : Infinity;
    this._lastWheelAt = now;

    const absDelta = Math.abs(dy);
    const isDiscreteTick =
      input.source !== 'pan' && (deltaMode !== 0 || (absDelta >= 44 && gap >= 45));

    if (this._inPostFlipInertia) {
      if (gap > SINGLE_PAGE_GESTURE_PAUSE_MS) {
        this._inPostFlipInertia = false;
      } else if (
        now - this._lastFlipAt >= SINGLE_PAGE_FLIP_COOLDOWN_MS &&
        (isDiscreteTick || absDelta > Math.max(24, this._lastTailAbsDelta * 1.55))
      ) {
        this._inPostFlipInertia = false;
      } else {
        this._lastTailAbsDelta = absDelta;
        return { action: 'swallow' };
      }
    } else if (now - this._lastFlipAt < SINGLE_PAGE_FLIP_COOLDOWN_MS) {
      this._lastTailAbsDelta = absDelta;
      return { action: 'swallow' };
    }

    const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
    const pageFits = maxScrollTop <= SINGLE_PAGE_EDGE_EPS_PX;
    const atTargetEdge =
      pageFits ||
      (dir > 0
        ? input.scrollTop >= maxScrollTop - SINGLE_PAGE_EDGE_EPS_PX
        : input.scrollTop <= SINGLE_PAGE_EDGE_EPS_PX);

    if (this._overscrollDir !== 0 && this._overscrollDir !== dir) {
      this._overscrollAccum = 0;
      this._edgeStreamLocked = false;
    }
    this._overscrollDir = dir;

    if (!atTargetEdge) {
      this._lastBlockedScrollAt = now;
      this._overscrollAccum = 0;
      this._edgeStreamLocked = false;
      return { action: 'none' };
    }

    if (gap > SINGLE_PAGE_GESTURE_PAUSE_MS) {
      this._edgeStreamLocked = false;
      this._overscrollAccum = 0;
    } else if (
      !pageFits &&
      !isDiscreteTick &&
      (this._edgeStreamLocked || now - this._lastBlockedScrollAt < 130)
    ) {
      // Same trackpad swipe just hit the page boundary: stop cleanly at the
      // bottom/top of this page so the user can read it before another swipe flips.
      this._edgeStreamLocked = true;
      return { action: 'none' };
    }

    if (isDiscreteTick) {
      this.markFlip(now);
      this._lastTailAbsDelta = absDelta;
      return { action: 'flip', targetPage, direction: dir };
    }

    this._overscrollAccum += absDelta;
    if (this._overscrollAccum >= SINGLE_PAGE_TRACKPAD_THRESHOLD_PX) {
      this.markFlip(now);
      this._lastTailAbsDelta = absDelta;
      return { action: 'flip', targetPage, direction: dir };
    }

    return { action: 'none' };
  }
}

// Rows have monotonic tops, but facing pages can have different heights.
// Include one complete row on each side for nearest-center tie breaking.
export function layoutWindow(layouts: readonly ViewportPageRect[], top: number, bottom: number) {
  function upperBound(y: number) {
    let lo = 0, hi = layouts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (layouts[mid].top <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  return { start: Math.max(0, upperBound(top) - 4), end: Math.min(layouts.length, upperBound(bottom) + 2) };
}

export class ViewportManager {
  private _scrollContainer: HTMLElement | null = null;
  private _pagesWrapper: HTMLElement | null = null;
  private _visiblePages: Set<number> = new Set();
  private _onScreenPages: Set<number> = new Set();
  private _pageLayouts: ViewportPageRect[] = [];
  private _onVisiblePagesChange: ((visibleIndices: number[]) => void) | null = null;
  private _onScrollImmediate: ((scrollTop: number, viewH: number) => void) | null = null;
  private _previewScale: number = 1;
  private _scrollRafId: number | null = null;
  /**
   * Latched mathematical page anchor `(pageIndex, offsetX, offsetY)` in
   * normalized `[0, 1]` page space. Preserved across consecutive zoom steps
   * at the same focal point so browser scroll clamping (`scrollTop = 0` or
   * centered margins when a page is narrower than the viewport) never causes
   * cumulative anchor drift when zooming in and zooming back out.
   */
  private _zoomAnchor: {
    docId: string;
    pageIndex: number;
    offsetX: number;
    offsetY: number;
    focalX: number;
    focalY: number;
    timestamp: number;
  } | null = null;
  private _ignoreNextScrollAnchorReset: boolean = false;
  private _programmaticScrollUntil: number = 0;
  private _programmaticPageLock: { pageIndex: number; expiresAt: number } | null = null;
  private _activePageTimer: number | null = null;
  private _animatedZoomHandler: AnimatedZoomHandler | null = null;
  private _listenersAbort: AbortController | null = null;

  /** Drops jump history and zoom anchor entries belonging to a closed document. */
  public clearDocumentState(docId: string): void {
    if (!docId) return;
    if (this._zoomAnchor?.docId === docId) {
      this._zoomAnchor = null;
    }
    const prevLen = this._jumpHistory.length;
    if (prevLen > 0) {
      this._jumpHistory = this._jumpHistory.filter((item) => item.docId !== docId);
      if (this._jumpHistory.length !== prevLen) {
        this.emitJumpHistoryChanged();
      }
    }
  }

  public setAnimatedZoomHandler(handler: AnimatedZoomHandler | null): void {
    this._animatedZoomHandler = handler;
  }

  public setPreviewScale(scale: number): void {
    this._previewScale = scale > 0 && Number.isFinite(scale) ? scale : 1;
  }

  public clearZoomAnchor(): void {
    this._zoomAnchor = null;
  }

  /** True right after a focal-anchored zoom updates scrollLeft/scrollTop programmatically. */
  public isProgrammaticScroll(): boolean {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return now < this._programmaticScrollUntil;
  }

  public setImmediateScrollListener(cb: ((scrollTop: number, viewH: number) => void) | null): void {
    this._onScrollImmediate = cb;
  }

  public init(
    scrollContainer: HTMLElement,
    pagesWrapper: HTMLElement,
    onVisiblePagesChange: (visibleIndices: number[]) => void
  ) {
    this._listenersAbort?.abort();
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._listenersAbort = ac;
    const listenerOpts: AddEventListenerOptions = ac ? { passive: true, signal: ac.signal } : { passive: true };

    this._scrollContainer = scrollContainer;
    this._pagesWrapper = pagesWrapper;
    this._onVisiblePagesChange = onVisiblePagesChange;

    const clearPageLock = () => {
      this._programmaticPageLock = null;
    };
    this._scrollContainer.addEventListener('wheel', clearPageLock, listenerOpts);
    this._scrollContainer.addEventListener('touchstart', clearPageLock, listenerOpts);

    this._scrollContainer.addEventListener('scroll', () => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!store.isZoomAdjusting && !this._ignoreNextScrollAnchorReset && now >= this._programmaticScrollUntil) {
        this._zoomAnchor = null;
      }
      this._ignoreNextScrollAnchorReset = false;
      if (this._onScrollImmediate && this._scrollContainer) {
        this._onScrollImmediate(this._scrollContainer.scrollTop, this._scrollContainer.clientHeight);
      }
      this.scheduleScrollCheck();
    }, listenerOpts);
    window.addEventListener('resize', () => {
      this._zoomAnchor = null;
      this.updateLayout();
    }, listenerOpts);
  }

  private scheduleScrollCheck(): void {
    if (isElectron() && this._scrollContainer?.dataset.kineticScrolling === '1') {
      return;
    }
    if (this._scrollRafId !== null) return;
    this._scrollRafId = requestAnimationFrame(() => {
      this._scrollRafId = null;
      if (isElectron() && this._scrollContainer?.dataset.kineticScrolling === '1') {
        return;
      }
      this.handleScroll();
    });
  }

  /** Request a mount pass on the next scroll frame without committing the active page. */
  public invalidateVisiblePages(): void {
    this._visiblePages.clear();
  }

  /** Drops visible-set tracking (tab switch / mode change needs a clean pass). */
  public clearVisible(): void {
    if (this._scrollRafId !== null) {
      cancelAnimationFrame(this._scrollRafId);
      this._scrollRafId = null;
    }
    if (this._activePageTimer !== null) {
      clearTimeout(this._activePageTimer);
      this._activePageTimer = null;
    }
    this._programmaticPageLock = null;
    this._visiblePages.clear();
    this._onScreenPages.clear();
    this._zoomAnchor = null;
  }

  /**
   * Captures the currently viewed page and normalized vertical scroll ratio
   * (0..0.95 within that page) from the live layout before a view-mode change
   * rebuilds geometry, so switching between Single Page, Two-Page, and
   * Continuous Scrolling preserves the user's exact reading position.
   */
  public captureScrollAnchor(): { pageIndex: number; offsetYRatio: number } {
    const doc = store.activeDocument;
    const maxPage = Math.max(0, (doc?.pageCount ?? 1) - 1);
    const fallbackPage = Math.max(0, Math.min(maxPage, store.activePageIndex || 0));

    if (!this._scrollContainer || this._pageLayouts.length === 0) {
      return { pageIndex: fallbackPage, offsetYRatio: 0 };
    }

    const scrollTop = this._scrollContainer.scrollTop / this._previewScale;
    const viewH = this._scrollContainer.clientHeight / this._previewScale;
    const viewportCenterY = scrollTop + viewH / 2;

    let bestLayout = this._pageLayouts[0];
    let minDistanceToCenter = Infinity;

    for (const layout of this._pageLayouts) {
      const pageCenterY = layout.top + layout.height / 2;
      const dist = Math.abs(pageCenterY - viewportCenterY);
      if (
        dist < minDistanceToCenter - 1 ||
        (Math.abs(dist - minDistanceToCenter) <= 1 && layout.pageIndex === fallbackPage)
      ) {
        minDistanceToCenter = dist;
        bestLayout = layout;
      }
    }

    const pageIndex = Math.max(0, Math.min(maxPage, bestLayout.pageIndex));
    if (bestLayout.height <= 0) {
      return { pageIndex, offsetYRatio: 0 };
    }

    // Match scrollToPage()'s 20px top margin so sitting at the top of a page
    // captures offsetYRatio = 0 and restores pixel-for-pixel.
    const rawOffset = scrollTop + 20 - bestLayout.top;
    const offsetYRatio = Math.max(0, Math.min(0.95, rawOffset / bestLayout.height));
    return { pageIndex, offsetYRatio };
  }

  /** Pages directly intersecting the user's visible viewport (highest render priority). */
  public getOnScreenPages(): ReadonlySet<number> {
    return this._onScreenPages;
  }

  /**
   * Recalculates page dimensions and positions based on zoom, viewMode, and container size.
   */
  public updateLayout(force = true, opts?: { deferMount?: boolean }) {
    if (this._activePageTimer !== null) {
      clearTimeout(this._activePageTimer);
      this._activePageTimer = null;
    }
    const doc = store.activeDocument;
    if (!this._scrollContainer || !this._pagesWrapper) return;
    if (!doc) {
      if (this._scrollRafId !== null) {
        cancelAnimationFrame(this._scrollRafId);
        this._scrollRafId = null;
      }
      this._pageLayouts = [];
      this._visiblePages.clear();
      this._onScreenPages.clear();
      this._previewScale = 1;
      this._zoomAnchor = null;
      this._pagesWrapper.style.width = '';
      this._pagesWrapper.style.height = '';
      this._pagesWrapper.style.minWidth = '';
      this._pagesWrapper.style.transform = '';
      this._pagesWrapper.style.transformOrigin = '';
      this._scrollContainer.scrollLeft = 0;
      return;
    }

    const zoom = store.zoom;
    const viewMode = store.viewMode;
    const containerWidth = Math.max(300, this._scrollContainer.clientWidth);
    const pageSpacing = 24;

    this._pageLayouts = [];
    let currentTop = 20;
    let maxContentWidth = containerWidth;

    if (viewMode === 'continuous') {
      for (let i = 0; i < doc.pages.length; i++) {
        const page = doc.pages[i];
        const { width: baseW, height: baseH } = rotatedPageSize(page, store.pageRotations[i] || 0);

        const scaledW = baseW * zoom;
        const scaledH = baseH * zoom;
        if (scaledW + FIT_WIDTH_PADDING > maxContentWidth) {
          maxContentWidth = scaledW + FIT_WIDTH_PADDING;
        }

        const left = Math.max(FIT_WIDTH_PADDING / 2, Math.floor((containerWidth - scaledW) / 2));

        this._pageLayouts.push({
          pageIndex: i,
          top: currentTop,
          left,
          width: scaledW,
          height: scaledH
        });

        currentTop += scaledH + pageSpacing;
      }

      this._pagesWrapper.style.height = `${currentTop + 60}px`;
      this._pagesWrapper.style.width = `${maxContentWidth}px`;
      this._pagesWrapper.style.minWidth = '100%';
    } else if (viewMode === 'single') {
      const activeIdx = Math.min(doc.pages.length - 1, Math.max(0, store.activePageIndex));
      const page = doc.pages[activeIdx];
      const { width: baseW, height: baseH } = rotatedPageSize(page, store.pageRotations[activeIdx] || 0);

      const scaledW = baseW * zoom;
      const scaledH = baseH * zoom;
      maxContentWidth = Math.max(containerWidth, scaledW + FIT_WIDTH_PADDING);
      const left = Math.max(FIT_WIDTH_PADDING / 2, Math.floor((containerWidth - scaledW) / 2));

      this._pageLayouts.push({
        pageIndex: activeIdx,
        top: 20,
        left,
        width: scaledW,
        height: scaledH
      });

      this._pagesWrapper.style.height = `${scaledH + 60}px`;
      this._pagesWrapper.style.width = `${maxContentWidth}px`;
      this._pagesWrapper.style.minWidth = '100%';
    } else if (viewMode === 'two-page') {
      // Facing spreads: 2 pages side-by-side (rotation-aware so rotated
      // pages keep their own box instead of overflowing their neighbour).
      for (let i = 0; i < doc.pages.length; i += 2) {
        const page1 = doc.pages[i];
        const page2 = i + 1 < doc.pages.length ? doc.pages[i + 1] : null;

        const s1 = rotatedPageSize(page1, store.pageRotations[i] || 0);
        const w1 = s1.width * zoom;
        const h1 = s1.height * zoom;

        const s2 = page2 ? rotatedPageSize(page2, store.pageRotations[i + 1] || 0) : null;
        const w2 = s2 ? s2.width * zoom : 0;
        const h2 = s2 ? s2.height * zoom : 0;

        const rowW = w1 + (page2 ? w2 + 16 : 0);
        const rowH = Math.max(h1, h2);
        if (rowW + FIT_WIDTH_PADDING > maxContentWidth) {
          maxContentWidth = rowW + FIT_WIDTH_PADDING;
        }
        const startLeft = Math.max(FIT_WIDTH_PADDING / 2, Math.floor((containerWidth - rowW) / 2));

        this._pageLayouts.push({
          pageIndex: i,
          top: currentTop,
          left: startLeft,
          width: w1,
          height: h1
        });

        if (page2) {
          this._pageLayouts.push({
            pageIndex: i + 1,
            top: currentTop,
            left: startLeft + w1 + 16,
            width: w2,
            height: h2
          });
        }

        currentTop += rowH + pageSpacing;
      }

      this._pagesWrapper.style.height = `${currentTop + 60}px`;
      this._pagesWrapper.style.width = `${maxContentWidth}px`;
      this._pagesWrapper.style.minWidth = '100%';
    }

    // Tab switches restore the saved scroll offset between layout and the
    // mount pass; deferring here avoids mounting pages at scrollTop=0 and
    // then immediately remounting at the restored offset (double mount).
    if (!opts?.deferMount) {
      this.handleScroll(force);
    }
  }

  /**
   * Virtualization check on scroll: identifies pages currently on-screen
   * plus `store.appSettings.maxRenderBufferPages` (1, 3, or 5) preload pages
   * ahead and behind so scrolling into adjacent pages is instantaneous.
   */
  public handleScroll(force = false) {
    if (!this._scrollContainer || this._pageLayouts.length === 0) return;

    // Map scroller space back into layout space when a zoom preview is active.
    const rawTop = this._scrollContainer.scrollTop;
    const scrollTop = rawTop / this._previewScale;
    const viewH = this._scrollContainer.clientHeight / this._previewScale;
    const bufferPages = Math.max(1, Math.min(8, store.appSettings.maxRenderBufferPages || 3));

    // Immediate on-screen window (plus generous lead-in so approaching pages are already hot)
    const onScreenMargin = computeOnScreenLeadMargin(viewH);
    const newOnScreen = new Set<number>();
    const newVisible = new Set<number>();
    let centerPage = 0;
    let minDistanceToCenter = Infinity;
    const viewportCenterY = scrollTop + viewH / 2;

    // Pixel lookahead proportional to configured preload buffer pages
    const firstPageH = this._pageLayouts[0]?.height || viewH || 800;
    const preloadPx = store.zoom > 2.4
      ? Math.max(viewH * 0.65, firstPageH * Math.min(2, bufferPages * 0.65))
      : Math.max(viewH * bufferPages * 0.85, firstPageH * bufferPages);

    let minOnScreenIdx = Infinity;
    let maxOnScreenIdx = -Infinity;

    const extent = Math.max(preloadPx, onScreenMargin);
    const range = layoutWindow(this._pageLayouts, scrollTop - extent, scrollTop + viewH + extent);
    for (let i = range.start; i < range.end; i++) {
      const layout = this._pageLayouts[i];
      const pageBottom = layout.top + layout.height;
      if (pageBottom >= scrollTop - onScreenMargin && layout.top <= scrollTop + viewH + onScreenMargin) {
        newOnScreen.add(layout.pageIndex);
        newVisible.add(layout.pageIndex);
        if (layout.pageIndex < minOnScreenIdx) minOnScreenIdx = layout.pageIndex;
        if (layout.pageIndex > maxOnScreenIdx) maxOnScreenIdx = layout.pageIndex;
      } else if (pageBottom >= scrollTop - preloadPx && layout.top <= scrollTop + viewH + preloadPx) {
        newVisible.add(layout.pageIndex);
      }

      const pageCenterY = layout.top + layout.height / 2;
      const dist = Math.abs(pageCenterY - viewportCenterY);
      if (
        dist < minDistanceToCenter - 1 ||
        (Math.abs(dist - minDistanceToCenter) <= 1 && layout.pageIndex === store.activePageIndex)
      ) {
        minDistanceToCenter = dist;
        centerPage = layout.pageIndex;
      }
    }

    if (newOnScreen.size === 0) {
      newOnScreen.add(centerPage);
      newVisible.add(centerPage);
      minOnScreenIdx = centerPage;
      maxOnScreenIdx = centerPage;
    }

    // Guarantee exact N-page count preload ahead and behind in continuous / two-page layouts
    if (store.viewMode !== 'single' && Number.isFinite(minOnScreenIdx) && Number.isFinite(maxOnScreenIdx)) {
      const maxExistingPage = this._pageLayouts[this._pageLayouts.length - 1]?.pageIndex ?? 0;
      const maxIndexRadius = store.zoom > 2.4 ? Math.min(2, bufferPages) : bufferPages;
      const startPreload = Math.max(0, minOnScreenIdx - maxIndexRadius);
      const endPreload = Math.min(maxExistingPage, maxOnScreenIdx + maxIndexRadius);
      for (let index = startPreload; index <= endPreload; index++) {
        if (this.getLayout(index)) newVisible.add(index);
      }
    }

    // Order visibleIndices so on-screen pages come FIRST (sorted by distance to viewport center),
    // followed by preload buffer pages sorted by proximity to the viewport center.
    const sortedVisible = Array.from(newVisible).sort((a, b) => {
      const aOn = newOnScreen.has(a) ? 0 : 1;
      const bOn = newOnScreen.has(b) ? 0 : 1;
      if (aOn !== bOn) return aOn - bOn;
      return Math.abs(a - centerPage) - Math.abs(b - centerPage);
    });

    // During a focal-anchored zoom step the scroll correction lands after the
    // layout pass; the intermediate pass must not mount, persist, or page-flip.
    if (store.isZoomAdjusting) return;

    // Persist exact scroll offset per-document for instant tab restore.
    // Skipped while a tab switch rebuild is in flight (stale offset would
    // clobber the just-restored page before scrollToPage runs).
    const doc = store.activeDocument;
    if (doc && !store.isDocSwitching) {
      doc.savedScrollTop = rawTop;
      doc.savedScrollLeft = this._scrollContainer.scrollLeft;
      persistDocPosition(doc);
    }

    // Update active page index based on scroll position (debounced on active scroll frames
    // so crossing page boundaries mid-scroll never forces subscriber re-renders on mount frames).
    // While a programmatic smooth scrollToPage() is animating, hold the target page active
    // so Next/Prev buttons and the page input don't flicker backward through intermediate pages.
    if (this._programmaticPageLock) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (centerPage === this._programmaticPageLock.pageIndex || now >= this._programmaticPageLock.expiresAt) {
        this._programmaticPageLock = null;
      }
    }
    const isPageLocked = this._programmaticPageLock !== null;
    // A reversal can return to the current page before the old target commits.
    if (this._activePageTimer !== null) {
      clearTimeout(this._activePageTimer);
      this._activePageTimer = null;
    }
    if (!store.isDocSwitching && !isPageLocked && centerPage !== store.activePageIndex && store.viewMode !== 'single') {
      if (force) {
        store.setActivePageIndex(centerPage);
      } else {
        const targetPage = centerPage;
        this._activePageTimer = setTimeout(() => {
          this._activePageTimer = null;
          if (this._programmaticPageLock || this._scrollContainer?.scrollTop !== rawTop) return;
          if (!store.isDocSwitching && store.viewMode !== 'single' && targetPage !== store.activePageIndex) {
            store.setActivePageIndex(targetPage);
          }
        }, 75) as unknown as number;
      }
    }

    // Check if visible or on-screen set changed
    let changed = newVisible.size !== this._visiblePages.size || newOnScreen.size !== this._onScreenPages.size;
    if (!changed) {
      for (const idx of newVisible) {
        if (!this._visiblePages.has(idx)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      for (const idx of newOnScreen) {
        if (!this._onScreenPages.has(idx)) {
          changed = true;
          break;
        }
      }
    }

    this._onScreenPages = newOnScreen;
    if (changed || force) {
      this._visiblePages = new Set(sortedVisible);
      this._onVisiblePagesChange?.(sortedVisible);
    }
  }

  private _jumpHistory: JumpHistoryItem[] = [];
  private _jumpListeners: Set<() => void> = new Set();

  public onJumpHistoryChanged(cb: () => void): () => void {
    this._jumpListeners.add(cb);
    return () => this._jumpListeners.delete(cb);
  }

  private emitJumpHistoryChanged(): void {
    for (const cb of this._jumpListeners) {
      try { cb(); } catch (_) {}
    }
  }

  /** Returns the most recent jump entry for the active document, if any. */
  public getLatestJump(): JumpHistoryItem | null {
    const docId = store.activeDocument?.id;
    if (!docId) return null;
    for (let i = this._jumpHistory.length - 1; i >= 0; i--) {
      if (this._jumpHistory[i].docId === docId) {
        return this._jumpHistory[i];
      }
    }
    return null;
  }

  /** Removes the latest jump entry for the active document without scrolling. */
  public dismissLatestJump(): void {
    const docId = store.activeDocument?.id;
    if (!docId) return;
    for (let i = this._jumpHistory.length - 1; i >= 0; i--) {
      if (this._jumpHistory[i].docId === docId) {
        this._jumpHistory.splice(i, 1);
        this.emitJumpHistoryChanged();
        return;
      }
    }
  }

  /**
   * Records the current scroll position & page on the Jump History stack,
   * scrolls to `targetPageIndex` (with an optional normalized vertical offset),
   * and triggers a 1s landing flash on the destination page.
   */
  public navigateWithJumpHistory(
    targetPageIndex: number,
    opts?: { offsetYRatio?: number; behavior?: ScrollBehavior }
  ): void {
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return;

    const clampedTarget = Math.max(0, Math.min(doc.pageCount - 1, Math.floor(targetPageIndex)));
    const fromPageIndex = store.activePageIndex || 0;
    const scrollTop = this._scrollContainer.scrollTop;
    const scrollLeft = this._scrollContainer.scrollLeft;

    if (fromPageIndex !== clampedTarget || (opts?.offsetYRatio !== undefined && opts.offsetYRatio > 0.05)) {
      this._jumpHistory.push({
        docId: doc.id,
        fromPageIndex,
        scrollTop,
        scrollLeft,
        targetPageIndex: clampedTarget,
        timestamp: Date.now()
      });
      if (this._jumpHistory.length > 25) {
        this._jumpHistory.shift();
      }
      this.emitJumpHistoryChanged();
    }

    this.scrollToPage(clampedTarget, {
      behavior: opts?.behavior,
      offsetYRatio: opts?.offsetYRatio
    });
    this.flashDestinationPage(clampedTarget);
  }

  /**
   * Pops the most recent jump for the active document and restores its exact
   * pre-jump scroll position and active page.
   */
  public popAndRestoreJump(): boolean {
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return false;

    let foundIdx = -1;
    for (let i = this._jumpHistory.length - 1; i >= 0; i--) {
      if (this._jumpHistory[i].docId === doc.id) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx === -1) return false;

    const [entry] = this._jumpHistory.splice(foundIdx, 1);
    this.emitJumpHistoryChanged();

    const targetPage = Math.max(0, Math.min(doc.pageCount - 1, entry.fromPageIndex));
    if (store.viewMode === 'single') {
      store.setActivePageIndex(targetPage);
      this.updateLayout(true);
    }

    const behavior: ScrollBehavior = store.appSettings.smoothScroll !== false ? 'smooth' : 'auto';
    this._scrollContainer.scrollTo({
      top: Math.max(0, entry.scrollTop),
      left: Math.max(0, entry.scrollLeft),
      behavior
    });
    store.setActivePageIndex(targetPage);
    this.flashDestinationPage(targetPage);
    return true;
  }

  private flashDestinationPage(pageIndex: number): void {
    setTimeout(() => {
      const container = this._pagesWrapper?.querySelector<HTMLElement>(
        `.pdf-page-container[data-page-index="${pageIndex}"]`
      );
      if (!container) return;
      container.classList.remove('pdf-jump-target-flash');
      void container.offsetWidth;
      container.classList.add('pdf-jump-target-flash');
      setTimeout(() => {
        container.classList.remove('pdf-jump-target-flash');
      }, 1050);
    }, 80);
  }

  public scrollToPage(
    pageIndex: number,
    opts?: { behavior?: ScrollBehavior; offsetYRatio?: number; scrollToBottom?: boolean }
  ) {
    if (!this._scrollContainer) return;
    this._zoomAnchor = null;
    const doc = store.activeDocument;
    if (doc) {
      pageIndex = Math.max(0, Math.min(doc.pageCount - 1, Math.floor(pageIndex)));
    }
    const behavior = opts?.behavior
      ?? (store.appSettings.smoothScroll !== false ? 'smooth' : 'auto');
    let layout = this._pageLayouts.find(p => p.pageIndex === pageIndex);
    if (!layout) {
      // Single / two-page modes only lay out the active spread, so a jump
      // target has no layout yet: activate it first, then lay out and scroll.
      if (store.viewMode === 'single' && !opts?.scrollToBottom && !opts?.offsetYRatio && behavior === 'auto') {
        this._scrollContainer.scrollTop = 0;
      }
      store.setActivePageIndex(pageIndex);
      this.updateLayout(true);
      layout = this._pageLayouts.find(p => p.pageIndex === pageIndex);
    }
    if (layout) {
      const offsetPx = opts?.offsetYRatio && Number.isFinite(opts.offsetYRatio)
        ? Math.max(0, Math.min(layout.height - 40, opts.offsetYRatio * layout.height))
        : 0;
      const targetTop = opts?.scrollToBottom
        ? Math.max(0, this._scrollContainer.scrollHeight - this._scrollContainer.clientHeight)
        : Math.max(0, layout.top + offsetPx - 20);
      if (this._activePageTimer !== null) {
        clearTimeout(this._activePageTimer);
        this._activePageTimer = null;
      }
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this._programmaticPageLock = {
        pageIndex,
        expiresAt: now + (behavior === 'smooth' ? 950 : 220)
      };
      this._scrollContainer.scrollTo({
        top: targetTop,
        behavior
      });
      store.setActivePageIndex(pageIndex);
      if (opts?.scrollToBottom) {
        this.handleScroll(true);
      }
      if (store.viewMode === 'single') {
        const container = this._pagesWrapper?.querySelector<HTMLElement>(
          `.pdf-page-container[data-page-index="${pageIndex}"]`
        );
        if (container) {
          container.classList.remove('page-flip-enter');
          void container.offsetWidth;
          container.classList.add('page-flip-enter');
        }
      }
    }
  }

  public getLayout(pageIndex: number): ViewportPageRect | undefined {
    // Continuous and facing layouts use document order. Single mode stores one page.
    const layout = this._pageLayouts[this._pageLayouts.length === 1 ? 0 : pageIndex];
    return layout?.pageIndex === pageIndex ? layout : undefined;
  }

  public getAllLayouts(): readonly ViewportPageRect[] {
    return this._pageLayouts;
  }

  public findCenterPageForScroll(scrollTop: number, viewH: number): number {
    const layouts = this._pageLayouts;
    if (layouts.length === 0) return 0;
    const centerY = scrollTop + viewH * 0.5;
    // Binary search on monotonic top coordinates for O(log N) lookup on 500+ page PDFs
    let lo = 0;
    let hi = layouts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const l = layouts[mid];
      if (l.top + l.height < centerY) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return layouts[lo]?.pageIndex ?? 0;
  }

  public fitToWidth(focal?: { x: number; y: number }, opts?: { animate?: boolean }): void {
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return;
    const activeIdx = Math.min(doc.pages.length - 1, Math.max(0, store.activePageIndex || 0));
    const activePage = doc.pages[activeIdx] || doc.pages[0];
    if (!activePage) return;

    let baseW = rotatedPageSize(activePage, store.pageRotations[activeIdx] || 0).width;
    let extraGap = 0;
    if (store.viewMode === 'two-page') {
      const spreadStart = activeIdx - (activeIdx % 2);
      const p1 = doc.pages[spreadStart];
      const p2 = spreadStart + 1 < doc.pages.length ? doc.pages[spreadStart + 1] : null;
      if (p1) {
        baseW = rotatedPageSize(p1, store.pageRotations[spreadStart] || 0).width;
        if (p2) {
          baseW += rotatedPageSize(p2, store.pageRotations[spreadStart + 1] || 0).width;
          extraGap = 16;
        }
      }
    }

    const containerW = Math.max(120, this._scrollContainer.clientWidth - FIT_WIDTH_PADDING - extraGap);
    const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, containerW / baseW));
    if (this._pageLayouts.length === 0 || store.isDocSwitching) {
      store.setZoom(targetZoom);
      return;
    }
    if (
      opts?.animate !== false &&
      this._animatedZoomHandler?.(targetZoom, { focal, alignScrollLeft: !focal })
    ) {
      return;
    }
    this.zoomByFactor(targetZoom / store.zoom, focal);
    if (!focal && this._scrollContainer) {
      this._scrollContainer.scrollLeft = 0;
    }
  }

  public fitToPage(opts?: { animate?: boolean }) {
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return;
    const activePage = doc.pages[store.activePageIndex || 0] || doc.pages[0];
    if (!activePage) return;
    const { width: baseW, height: baseH } = rotatedPageSize(activePage, store.pageRotations[store.activePageIndex || 0] || 0);
    const containerW = this._scrollContainer.clientWidth - 64;
    const containerH = this._scrollContainer.clientHeight - 80;
    const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.min(containerW / baseW, containerH / baseH)));
    if (this._pageLayouts.length === 0 || store.isDocSwitching) {
      store.setZoom(targetZoom);
      return;
    }
    if (opts?.animate !== false && this._animatedZoomHandler?.(targetZoom)) {
      return;
    }
    this.zoomByFactor(targetZoom / store.zoom);
  }

  public fitToHeight(opts?: { animate?: boolean }) {
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return;
    const activeIdx = Math.min(doc.pages.length - 1, Math.max(0, store.activePageIndex || 0));
    const activePage = doc.pages[activeIdx] || doc.pages[0];
    if (!activePage) return;
    const { height: baseH } = rotatedPageSize(activePage, store.pageRotations[activeIdx] || 0);
    const containerH = Math.max(120, this._scrollContainer.clientHeight - 64);
    const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, containerH / baseH));
    if (this._pageLayouts.length === 0 || store.isDocSwitching) {
      store.setZoom(targetZoom);
      return;
    }
    if (opts?.animate !== false && this._animatedZoomHandler?.(targetZoom)) {
      return;
    }
    this.zoomByFactor(targetZoom / store.zoom);
  }

  public animateZoomByFactor(
    factor: number,
    focal?: { x: number; y: number },
    durationMs: number = 170
  ): void {
    const doc = store.activeDocument;
    if (!this._scrollContainer || !doc || !Number.isFinite(factor) || factor <= 0) return;
    const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, store.zoom * factor));
    if (this._animatedZoomHandler?.(targetZoom, { focal, durationMs })) {
      return;
    }
    this.zoomByFactor(factor, focal);
  }

  /**
   * Zooms by `factor` anchored to an optional focal point in scroller-space
   * (defaults to the viewport center), latching the normalized `(pageIndex, u, v)`
   * coordinate across consecutive zoom ticks at the same focal point so browser
   * scroll clamping never causes drift when zooming in and back out.
   */
  public zoomByFactor(factor: number, focal?: { x: number; y: number }): void {
    const doc = store.activeDocument;
    if (!this._scrollContainer || !doc || !Number.isFinite(factor) || factor <= 0) return;
    const oldZoom = store.zoom;
    const newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldZoom * factor));
    if (newZoom === oldZoom) return;
    const cx = focal ? focal.x : this._scrollContainer.clientWidth / 2;
    const cy = focal ? focal.y : this._scrollContainer.clientHeight / 2;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const canReuseAnchor =
      this._zoomAnchor !== null &&
      this._zoomAnchor.docId === doc.id &&
      Math.hypot(cx - this._zoomAnchor.focalX, cy - this._zoomAnchor.focalY) <= 10 &&
      now - this._zoomAnchor.timestamp < 5000 &&
      this.getLayout(this._zoomAnchor.pageIndex) !== undefined;

    let anchorPageIndex: number;
    let offsetX: number;
    let offsetY: number;

    if (canReuseAnchor && this._zoomAnchor) {
      anchorPageIndex = this._zoomAnchor.pageIndex;
      offsetX = this._zoomAnchor.offsetX;
      offsetY = this._zoomAnchor.offsetY;
      this._zoomAnchor.focalX = cx;
      this._zoomAnchor.focalY = cy;
      this._zoomAnchor.timestamp = now;
    } else {
      const contentX = this._scrollContainer.scrollLeft + cx;
      const contentY = this._scrollContainer.scrollTop + cy;
      let anchor: ViewportPageRect | undefined;
      let nearestDistance = Infinity;
      for (const layout of this._pageLayouts) {
        if (layout.width <= 0 || layout.height <= 0) continue;
        const dx = Math.max(layout.left - contentX, 0, contentX - layout.left - layout.width);
        const dy = Math.max(layout.top - contentY, 0, contentY - layout.top - layout.height);
        const distance = dx * dx + dy * dy;
        if (distance < nearestDistance) {
          anchor = layout;
          nearestDistance = distance;
        }
      }
      if (!anchor) {
        store.setZoom(newZoom);
        return;
      }
      anchorPageIndex = anchor.pageIndex;
      offsetX = (contentX - anchor.left) / anchor.width;
      offsetY = (contentY - anchor.top) / anchor.height;
      this._zoomAnchor = {
        docId: doc.id,
        pageIndex: anchorPageIndex,
        offsetX,
        offsetY,
        focalX: cx,
        focalY: cy,
        timestamp: now
      };
    }

    const oldLayouts = this._pageLayouts;
    store.beginZoomAdjust();
    try {
      store.setZoom(newZoom);
      if (this._pageLayouts === oldLayouts) this.updateLayout();
      const layout = this.getLayout(anchorPageIndex);
      if (layout) {
        // Flush updated wrapper scroll dimensions so WebKitGTK does not clamp
        // scrollLeft/scrollTop against the pre-zoom scrollHeight/scrollWidth.
        void (this._scrollContainer as unknown as { scrollHeight?: number }).scrollHeight;
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._programmaticScrollUntil = nowMs + 120;
        this._ignoreNextScrollAnchorReset = true;
        this._scrollContainer.scrollLeft = layout.left + offsetX * layout.width - cx;
        this._scrollContainer.scrollTop = layout.top + offsetY * layout.height - cy;
      }
    } finally {
      store.endZoomAdjust();
    }
    this.handleScroll(true);
  }

  /**
   * Commits a GPU-composited live zoom gesture in ONE atomic layout + scroll
   * pass so the exact pre-zoom content coordinate `baseContentPoint` stays
   * pinned to viewport coordinate `focal` with 0.000px visual jump.
   */
  public commitZoomAtContentPoint(
    targetZoom: number,
    baseContentPoint: { x: number; y: number },
    focal: { x: number; y: number }
  ): void {
    const doc = store.activeDocument;
    if (!this._scrollContainer || !doc || !Number.isFinite(targetZoom) || targetZoom <= 0) return;
    const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
    const cx = Number.isFinite(focal.x) ? focal.x : this._scrollContainer.clientWidth / 2;
    const cy = Number.isFinite(focal.y) ? focal.y : this._scrollContainer.clientHeight / 2;

    let anchor: ViewportPageRect | undefined;
    let nearestDistance = Infinity;
    for (const layout of this._pageLayouts) {
      if (layout.width <= 0 || layout.height <= 0) continue;
      const dx = Math.max(layout.left - baseContentPoint.x, 0, baseContentPoint.x - layout.left - layout.width);
      const dy = Math.max(layout.top - baseContentPoint.y, 0, baseContentPoint.y - layout.top - layout.height);
      const dist = dx * dx + dy * dy;
      if (dist < nearestDistance) {
        anchor = layout;
        nearestDistance = dist;
      }
    }

    if (!anchor) {
      store.setZoom(clampedZoom);
      return;
    }

    const anchorPageIndex = anchor.pageIndex;
    const offsetX = (baseContentPoint.x - anchor.left) / anchor.width;
    const offsetY = (baseContentPoint.y - anchor.top) / anchor.height;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._zoomAnchor = {
      docId: doc.id,
      pageIndex: anchorPageIndex,
      offsetX,
      offsetY,
      focalX: cx,
      focalY: cy,
      timestamp: now
    };

    const oldLayouts = this._pageLayouts;
    store.beginZoomAdjust();
    try {
      store.setZoom(clampedZoom);
      if (this._pageLayouts === oldLayouts) this.updateLayout();
      const layout = this.getLayout(anchorPageIndex);
      if (layout) {
        void (this._scrollContainer as unknown as { scrollHeight?: number }).scrollHeight;
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._programmaticScrollUntil = nowMs + 140;
        this._ignoreNextScrollAnchorReset = true;
        this._scrollContainer.scrollLeft = layout.left + offsetX * layout.width - cx;
        this._scrollContainer.scrollTop = layout.top + offsetY * layout.height - cy;
      }
    } finally {
      store.endZoomAdjust();
    }
    this.handleScroll(true);
  }
}

export const viewportManager = new ViewportManager();

if (typeof store?.onTabClosed === 'function') {
  store.onTabClosed((docId) => viewportManager.clearDocumentState(docId));
}
