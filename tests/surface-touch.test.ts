import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PalmRejectionEngine } from '../src/input/palm-rejection';
import { GestureEngine } from '../src/input/gestures';
import {
  classifyTouchPointerDown,
  isActiveStrokeMoveEvent,
  StrokeContact,
  STROKE_CONTACT_BUTTON_MASK,
} from '../src/input/input-helpers';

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

  it.each([30, 42, 44, 52, 64])('routes a %i px finger to pan, draw and pinch without pen activity', size => {
    const palm = new PalmRejectionEngine();
    const gestures = new GestureEngine();
    const down = (pointerId: number, touchPanEnabled: boolean) => {
      const touch = makePointer({ pointerId, pointerType: 'touch', width: size, height: size, clientX: 100 * pointerId });
      const palmRejected = palm.registerPointer(touch);
      return classifyTouchPointerDown({
        palmRejected,
        gestureStarted: !palmRejected && gestures.handlePointerDown(touch),
        gestureActive: gestures.isGestureActive,
        touchPanEnabled
      });
    };
    for (const pan of [true, false]) {
      expect(down(1, pan)).toBe(pan ? 'touch-pan' : 'draw');
      expect(down(2, pan)).toBe('pinch-gesture');
      gestures.reset();
    }
  });

  it('keeps a rejected contact blocked until cancellation and then allows pointer ID reuse', () => {
    const palm = new PalmRejectionEngine();
    const touch = makePointer({ pointerId: 1, pointerType: 'touch', width: 52, height: 52 });
    palm.rejectTouchIds([touch.pointerId]);
    expect(palm.registerPointer(makePointer({ ...touch, type: 'pointermove' }))).toBe(true);
    palm.registerPointer(makePointer({ ...touch, type: 'pointercancel' }));
    expect(palm.registerPointer(touch)).toBe(false);
  });

  it('preserves pen priority and cooldown for large touches in both modes', () => {
    const palm = new PalmRejectionEngine();
    const pen = makePointer({ pointerId: 1, pointerType: 'pen' });
    const touch = (pointerId: number) => makePointer({ pointerId, pointerType: 'touch', width: 52, height: 52 });
    palm.registerPointer(makePointer({ ...pen, type: 'pointermove', buttons: 0 }));
    expect(palm.registerPointer(touch(2))).toBe(true);
    palm.registerPointer(pen);
    vi.advanceTimersByTime(2500);
    expect(palm.registerPointer(touch(3))).toBe(true);
    palm.registerPointer(makePointer({ ...pen, type: 'pointerup', buttons: 0 }));
    expect(palm.registerPointer(touch(4))).toBe(true);
    vi.advanceTimersByTime(700);
    expect(palm.isTouchRejected(4)).toBe(true);
    expect(palm.registerPointer(touch(5))).toBe(false);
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

  it('rejects lift-off hover or zero-pressure stylus move events after contact breaks', () => {
    expect(STROKE_CONTACT_BUTTON_MASK).toBe(33);
    expect(isActiveStrokeMoveEvent({ pointerType: 'pen', buttons: 1, pressure: 0.4 }, 1, true)).toBe(true);
    expect(isActiveStrokeMoveEvent({ pointerType: 'pen', buttons: 0, pressure: 0.4 }, 1, true)).toBe(false);
    expect(isActiveStrokeMoveEvent({ pointerType: 'pen', buttons: 1, pressure: 0 }, 1, true)).toBe(false);
    expect(isActiveStrokeMoveEvent({ pointerType: 'mouse', buttons: 1, pressure: 0 }, 1, false)).toBe(true);
    expect(isActiveStrokeMoveEvent({ pointerType: 'mouse', buttons: 0, pressure: 0 }, 1, false)).toBe(false);
    expect(isActiveStrokeMoveEvent({ pointerType: 'pen', buttons: 32, pressure: 0.5 }, 32, true)).toBe(true);
    expect(isActiveStrokeMoveEvent({ pointerType: 'pen', buttons: 0, pressure: 0.5 }, 32, true)).toBe(false);
    // Synthetic events without buttons still pass when contactMask is 0
    expect(isActiveStrokeMoveEvent({ pointerType: 'mouse' }, 0, false)).toBe(true);
  });
});

describe('Stroke contact lifetime', () => {
  it('ignores pressure rebounds until the next stroke and supports pressureless pens', () => {
    const contact = new StrokeContact();
    const pen = { pointerType: 'pen', buttons: 1, pressure: 0.3 };
    contact.begin(pen);
    expect(contact.accept(pen)).toBe(true);
    expect(contact.accept({ ...pen, pressure: 0 })).toBe(false);
    expect(contact.accept(pen)).toBe(false);
    contact.begin({ ...pen, pressure: 0 });
    expect(contact.accept({ ...pen, pressure: 0 })).toBe(true);
    expect(contact.accept(pen)).toBe(true);
    expect(contact.accept({ ...pen, buttons: 0 })).toBe(false);
    expect(contact.accept(pen)).toBe(false);
    contact.begin(pen);
    expect(contact.accept(pen)).toBe(true);
  });
});
