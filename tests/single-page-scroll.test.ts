import { describe, it, expect } from 'vitest';
import { SinglePageEdgeScroller } from '../src/core/viewport';

describe('Single-Page Scroll Boundary Navigation', () => {
  it('flips to next page on downward wheel notch when page fits in viewport', () => {
    const scroller = new SinglePageEdgeScroller();
    const res = scroller.evaluateWheel({
      now: 1000,
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 700,
      activePageIndex: 0,
      pageCount: 5
    });
    expect(res).toEqual({ action: 'flip', targetPage: 1, direction: 1 });
  });

  it('scrolls normally through a tall page and flips on the next notch once at bottom', () => {
    const scroller = new SinglePageEdgeScroller();

    // Still above the bottom edge -> let browser scroll inside the page
    const mid = scroller.evaluateWheel({
      now: 1000,
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
      scrollTop: 350,
      scrollHeight: 1200,
      clientHeight: 700,
      activePageIndex: 0,
      pageCount: 5
    });
    expect(mid.action).toBe('none');

    // Now sitting at the bottom edge (scrollTop = 500 = scrollHeight - clientHeight)
    const atBottom = scroller.evaluateWheel({
      now: 1180,
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
      scrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 700,
      activePageIndex: 0,
      pageCount: 5
    });
    expect(atBottom).toEqual({ action: 'flip', targetPage: 1, direction: 1 });
  });

  it('stops a single trackpad swipe cleanly at the bottom before flipping on the next swipe, and absorbs post-flip inertia', () => {
    const scroller = new SinglePageEdgeScroller();

    // Active trackpad swipe scrolls inside the page
    expect(
      scroller.evaluateWheel({
        now: 1000,
        deltaX: 0,
        deltaY: 22,
        deltaMode: 0,
        scrollTop: 480,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 5
      }).action
    ).toBe('none');

    // Same continuous swipe hits bottom 16ms later -> stops at bottom so user can read it
    expect(
      scroller.evaluateWheel({
        now: 1016,
        deltaX: 0,
        deltaY: 22,
        deltaMode: 0,
        scrollTop: 500,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 5
      }).action
    ).toBe('none');

    // User pauses briefly (> 115ms) and swipes down again -> accumulates and flips once
    const firstPush = scroller.evaluateWheel({
      now: 1200,
      deltaX: 0,
      deltaY: 24,
      deltaMode: 0,
      scrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 700,
      activePageIndex: 0,
      pageCount: 5
    });
    expect(firstPush.action).toBe('none');

    const flip = scroller.evaluateWheel({
      now: 1216,
      deltaX: 0,
      deltaY: 24,
      deltaMode: 0,
      scrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 700,
      activePageIndex: 0,
      pageCount: 5
    });
    expect(flip).toEqual({ action: 'flip', targetPage: 1, direction: 1 });

    // Trailing inertial events right after flip on new page are swallowed instead of double-flipping
    const inertia = scroller.evaluateWheel({
      now: 1248,
      deltaX: 0,
      deltaY: 30,
      deltaMode: 0,
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 700,
      activePageIndex: 1,
      pageCount: 5
    });
    expect(inertia.action).toBe('swallow');
  });

  it('flips backward when scrolling up at the top edge and respects document bounds and horizontal scroll', () => {
    const scroller = new SinglePageEdgeScroller();

    // Horizontal pan should not flip pages
    expect(
      scroller.evaluateWheel({
        now: 1000,
        deltaX: 100,
        deltaY: 10,
        deltaMode: 0,
        scrollTop: 0,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 3
      }).action
    ).toBe('none');

    // Scrolling up at top of page 1 flips back to page 0
    expect(
      scroller.evaluateWheel({
        now: 1200,
        deltaX: 0,
        deltaY: -100,
        deltaMode: 0,
        scrollTop: 0,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 3
      })
    ).toEqual({ action: 'flip', targetPage: 0, direction: -1 });

    // Already on page 0 -> scrolling up cannot go below 0
    expect(
      scroller.evaluateWheel({
        now: 2000,
        deltaX: 0,
        deltaY: -100,
        deltaMode: 0,
        scrollTop: 0,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 3
      }).action
    ).toBe('none');

    // Already on last page -> scrolling down cannot exceed pageCount - 1
    expect(
      scroller.evaluateWheel({
        now: 2500,
        deltaX: 0,
        deltaY: 100,
        deltaMode: 0,
        scrollTop: 500,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 2,
        pageCount: 3
      }).action
    ).toBe('none');
  });

  it('flips pages when panning past the bottom or top edge on fitting and tall pages', () => {
    const scroller = new SinglePageEdgeScroller();

    // Small drag upward on fitting page stays put
    expect(
      scroller.evaluatePan({
        now: 1000,
        deltaX: 0,
        deltaY: -24,
        startScrollTop: 0,
        desiredScrollTop: 24,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 4
      }).action
    ).toBe('none');

    // Dragging upward >= 40px past bottom on fitting page flips to next page
    expect(
      scroller.evaluatePan({
        now: 1020,
        deltaX: 4,
        deltaY: -44,
        startScrollTop: 0,
        desiredScrollTop: 44,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 4
      })
    ).toEqual({ action: 'flip', targetPage: 1, direction: 1 });

    // Cooldown prevents immediate double-flip on continuing move
    expect(
      scroller.evaluatePan({
        now: 1120,
        deltaX: 0,
        deltaY: -90,
        startScrollTop: 0,
        desiredScrollTop: 90,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 4
      }).action
    ).toBe('none');

    // Tall page: panning from middle stops gracefully near bottom (overscroll < 72px)
    expect(
      scroller.evaluatePan({
        now: 1600,
        deltaX: 0,
        deltaY: -340,
        startScrollTop: 200,
        desiredScrollTop: 540,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 4
      }).action
    ).toBe('none');

    // Starting pan near bottom (500) and dragging 42px past bottom flips next
    expect(
      scroller.evaluatePan({
        now: 2000,
        deltaX: 0,
        deltaY: -42,
        startScrollTop: 500,
        desiredScrollTop: 542,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 4
      })
    ).toEqual({ action: 'flip', targetPage: 2, direction: 1 });

    // Panning down (deltaY > 0) from top edge flips back to previous page
    expect(
      scroller.evaluatePan({
        now: 2600,
        deltaX: 0,
        deltaY: 45,
        startScrollTop: 0,
        desiredScrollTop: -45,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 2,
        pageCount: 4
      })
    ).toEqual({ action: 'flip', targetPage: 1, direction: -1 });
  });

  it('respects horizontal pan dominance, bounds, and 2-finger continuous pan behavior', () => {
    const scroller = new SinglePageEdgeScroller();

    // Horizontal pan should not flip vertically
    expect(
      scroller.evaluatePan({
        now: 1000,
        deltaX: 90,
        deltaY: -50,
        startScrollTop: 0,
        desiredScrollTop: 50,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 1,
        pageCount: 3
      }).action
    ).toBe('none');

    // Document bounds: top of first page and bottom of last page cannot flip out of range
    expect(
      scroller.evaluatePan({
        now: 1200,
        deltaX: 0,
        deltaY: 80,
        startScrollTop: 0,
        desiredScrollTop: -80,
        scrollHeight: 600,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 3
      }).action
    ).toBe('none');

    expect(
      scroller.evaluatePan({
        now: 1400,
        deltaX: 0,
        deltaY: -80,
        startScrollTop: 500,
        desiredScrollTop: 580,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 2,
        pageCount: 3
      }).action
    ).toBe('none');

    // 2-finger gesture pan (`source: 'pan'`) on tall page reaching bottom stops first instead of discrete-tick flipping
    expect(
      scroller.evaluateWheel({
        now: 2000,
        deltaX: 0,
        deltaY: 20,
        source: 'pan',
        scrollTop: 485,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 3
      }).action
    ).toBe('none');

    expect(
      scroller.evaluateWheel({
        now: 2016,
        deltaX: 0,
        deltaY: 50,
        source: 'pan',
        scrollTop: 500,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 3
      }).action
    ).toBe('none');

    // After pause at bottom, 2-finger pan >= 40px flips once
    expect(
      scroller.evaluateWheel({
        now: 2250,
        deltaX: 0,
        deltaY: 45,
        source: 'pan',
        scrollTop: 500,
        scrollHeight: 1200,
        clientHeight: 700,
        activePageIndex: 0,
        pageCount: 3
      })
    ).toEqual({ action: 'flip', targetPage: 1, direction: 1 });
  });
});
