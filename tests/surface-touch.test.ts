import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PalmRejectionEngine } from '../src/input/palm-rejection';
import { GestureEngine } from '../src/input/gestures';
import { classifyTouchPointerDown } from '../src/input/input-helpers';

function makePointer(
  overrides: Partial<PointerEvent> & { pointerId: number; pointerType: string }
): PointerEvent {
  return {
    type: 'pointerdown',
    clientX: 100,
    clientY: 100,
    width: 32,
    height: 32,
    buttons: 1,
    ...overrides
  } as PointerEvent;
}

describe('Surface Touch, Pinch Zoom, Toolbar Tap & Palm Rejection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('PalmRejectionEngine accepts normal fingertip sizes and rejects oversized palm/wrist contacts', () => {
    const palm = new PalmRejectionEngine();

    expect(palm.registerPointer(makePointer({ pointerId: 1, pointerType: 'touch', width: 24, height: 24 }))).toBe(false);
    expect(palm.registerPointer(makePointer({ pointerId: 2, pointerType: 'touch', width: 38, height: 42 }))).toBe(false);

    // Resting palm / wrist contact (> 48px or area > 1800 px^2) is rejected
    expect(palm.registerPointer(makePointer({ pointerId: 3, pointerType: 'touch', width: 45, height: 45 }))).toBe(true);
    expect(palm.registerPointer(makePointer({ pointerId: 4, pointerType: 'touch', width: 52, height: 32 }))).toBe(true);
    expect(palm.registerPointer(makePointer({ pointerId: 5, pointerType: 'touch', width: 32, height: 56 }))).toBe(true);
  });

  it.each([30, 42, 44, 52])('accepts a %i px fingertip in Draw with Finger mode', (size) => {
    const palm = new PalmRejectionEngine();
    const touch = makePointer({ pointerId: 1, pointerType: 'touch', width: size, height: size });
    expect(palm.registerPointer(touch, 'draw')).toBe(false);
    expect(palm.isTouchRejected(1)).toBe(false);
  });

  it('keeps a rejected pan contact blocked until lift even if finger drawing is enabled', () => {
    const palm = new PalmRejectionEngine();
    const touch = makePointer({ pointerId: 1, pointerType: 'touch', width: 52, height: 52 });
    expect(palm.registerPointer(touch, 'pan')).toBe(true);
    expect(palm.registerPointer(makePointer({ ...touch, type: 'pointermove' }), 'draw')).toBe(true);
    palm.registerPointer(makePointer({ ...touch, type: 'pointercancel' }));
    expect(palm.registerPointer(touch, 'draw')).toBe(false);
  });

  it('preserves pen priority and cooldown for large touches in Draw with Finger mode', () => {
    const palm = new PalmRejectionEngine();
    const pen = makePointer({ pointerId: 1, pointerType: 'pen' });
    const touch = (pointerId: number) => makePointer({ pointerId, pointerType: 'touch', width: 52, height: 52 });
    palm.registerPointer(makePointer({ ...pen, type: 'pointermove', buttons: 0 }));
    expect(palm.registerPointer(touch(2), 'draw')).toBe(true);
    palm.registerPointer(pen);
    vi.advanceTimersByTime(2500);
    expect(palm.registerPointer(touch(3), 'draw')).toBe(true);
    palm.registerPointer(makePointer({ ...pen, type: 'pointerup', buttons: 0 }));
    expect(palm.registerPointer(touch(4), 'draw')).toBe(true);
    vi.advanceTimersByTime(700);
    expect(palm.isTouchRejected(4)).toBe(true);
    expect(palm.registerPointer(touch(5), 'draw')).toBe(false);
  });

  it('recovers from missed pen-up and proximity-out without releasing a resting palm', () => {
    const palm = new PalmRejectionEngine();
    palm.registerPointer(makePointer({ pointerId: 10, pointerType: 'pen', type: 'pointerdown', buttons: 1 }));
    vi.advanceTimersByTime(2500);
    expect(palm.registerPointer(makePointer({ pointerId: 11, pointerType: 'touch' }))).toBe(true);
    palm.registerPointer(makePointer({ pointerId: 10, pointerType: 'pen', type: 'pointermove', buttons: 0 }));
    vi.advanceTimersByTime(2500);
    expect(palm.registerPointer(makePointer({ pointerId: 11, pointerType: 'touch', type: 'pointermove' }))).toBe(true);
    expect(palm.registerPointer(makePointer({ pointerId: 12, pointerType: 'touch' }))).toBe(false);
  });

  it('PalmRejectionEngine rejects touch while stylus hovers stationary and releases after pointerleave + cooldown', () => {
    const palm = new PalmRejectionEngine();

    // Hovering stylus blocks resting palm touch even if stationary
    expect(palm.registerPointer(makePointer({
      pointerId: 10,
      pointerType: 'pen',
      type: 'pointermove',
      buttons: 0
    }))).toBe(false);
    expect(palm.registerPointer(makePointer({ pointerId: 11, pointerType: 'touch', width: 28, height: 28 }))).toBe(true);

    // Stationary hovering stylus still rejects after 350ms while pen remains present
    vi.advanceTimersByTime(350);
    expect(palm.registerPointer(makePointer({ pointerId: 12, pointerType: 'touch', width: 28, height: 28 }))).toBe(true);

    // Stylus leaves digitizer hover range; after hover cooldown elapses, touch works again
    expect(palm.registerPointer(makePointer({
      pointerId: 10,
      pointerType: 'pen',
      type: 'pointerleave',
      buttons: 0
    }))).toBe(false);
    vi.advanceTimersByTime(350);
    expect(palm.registerPointer(makePointer({ pointerId: 121, pointerType: 'touch', width: 28, height: 28 }))).toBe(false);

    // Active stylus press blocks touch even beyond 1s while nib is down
    expect(palm.registerPointer(makePointer({
      pointerId: 13,
      pointerType: 'pen',
      type: 'pointerdown',
      buttons: 1
    }))).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(palm.registerPointer(makePointer({ pointerId: 14, pointerType: 'touch', width: 16, height: 16 }))).toBe(true);

    // Lifting stylus starts 650ms cooldown, after which touch panning works again
    expect(palm.registerPointer(makePointer({
      pointerId: 13,
      pointerType: 'pen',
      type: 'pointerup',
      buttons: 0
    }))).toBe(false);
    expect(palm.registerPointer(makePointer({ pointerId: 15, pointerType: 'touch', width: 16, height: 16 }))).toBe(true);

    vi.advanceTimersByTime(700);
    expect(palm.registerPointer(makePointer({ pointerId: 16, pointerType: 'touch', width: 16, height: 16 }))).toBe(false);
  });

  it('GestureEngine tracks touch IDs accurately and supports smooth 2-finger pinch & pan', () => {
    const engine = new GestureEngine();
    const zooms: number[] = [];
    const pans: Array<{ dx: number; dy: number }> = [];

    expect(engine.handlePointerDown(makePointer({ pointerId: 101, pointerType: 'touch', clientX: 100, clientY: 100 }))).toBe(false);
    expect(engine.hasTouch(101)).toBe(true);
    expect(engine.hasTouch(999)).toBe(false);
    expect(engine.isGestureActive).toBe(false);

    expect(engine.handlePointerDown(makePointer({ pointerId: 102, pointerType: 'touch', clientX: 200, clientY: 100 }))).toBe(true);
    expect(engine.hasTouch(102)).toBe(true);
    expect(engine.isGestureActive).toBe(true);

    engine.handlePointerMove(
      makePointer({ pointerId: 102, pointerType: 'touch', type: 'pointermove', clientX: 220, clientY: 110 }),
      {
        onPinchZoom: (d) => zooms.push(d),
        onPan: (dx, dy) => pans.push({ dx, dy })
      }
    );

    expect(zooms.length).toBe(1);
    expect(zooms[0]).toBeGreaterThan(1.1);
    expect(pans.length).toBe(1);
    expect(pans[0].dx).toBe(10);
    expect(pans[0].dy).toBe(5);

    engine.handlePointerUp(makePointer({ pointerId: 102, pointerType: 'touch', type: 'pointerup' }));
    expect(engine.hasTouch(102)).toBe(false);
    expect(engine.isGestureActive).toBe(false);

    engine.reset();
    expect(engine.hasTouch(101)).toBe(false);
    expect(engine.activeTouchCount).toBe(0);
  });

  it('classifyTouchPointerDown routes single touch to touch-pan rather than drawing tools', () => {
    expect(classifyTouchPointerDown({
      palmRejected: false,
      gestureStarted: false,
      gestureActive: false,
      touchPanEnabled: true
    })).toBe('touch-pan');
  });

  it('guards drawing handler, CSS touch-action, Tauri drag region, and toolbar touch taps', () => {
    const pointerHandlerSrc = readFileSync(resolve(__dirname, '../src/input/pointer-handler.ts'), 'utf8');
    const mainSrc = readFileSync(resolve(__dirname, '../src/main.ts'), 'utf8');
    const cssSrc = readFileSync(resolve(__dirname, '../src/ui/styles/main.css'), 'utf8');
    const toolbarSrc = readFileSync(resolve(__dirname, '../src/ui/components/toolbar.ts'), 'utf8');

    // Finger touch never draws when touchPanEnabled is on
    expect(pointerHandlerSrc).toMatch(/if\s*\(e\.pointerType\s*===\s*'touch'\s*&&\s*tSettings\.touchPanEnabled\s*!==\s*false\)\s*\{\s*return;\s*\}/);

    // Touch coordinator releases pointer capture when transitioning from 1-finger pan to pinch
    expect(mainSrc).toContain('pan.canvas.releasePointerCapture(pan.pointerId)');
    // Global touch end only swallows events belonging to an active pinch gesture
    expect(mainSrc).toContain('const wasTracked = gestureEngine.hasTouch(e.pointerId);');
    expect(mainSrc).toContain('if (wasTracked) {');
    expect(mainSrc).toContain('if (wasGesture) {');

    // Scroll container disables native browser touch gestures while UI buttons use manipulation
    expect(cssSrc).toMatch(/\.document-scroll-container\s*\{[\s\S]*touch-action:\s*none/);
    expect(cssSrc).toContain('touch-action: manipulation;');
    expect(cssSrc).toMatch(/\.app-header[\s\S]*-webkit-app-region:\s*no-drag/);

    // Toolbar supports touch tap fallback without suppressing fast double-taps
    expect(toolbarSrc).toContain('fallbackActivatedToken');
    expect(toolbarSrc).toContain('handledTouchToken');
  });
});
