import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSpacebarTogglePen,
  isStylusEraserPointerEvent,
  shouldKeepStylusEraserCursorOnUp,
  classifyTouchPointerDown
} from '../src/input/input-helpers';
import { GestureEngine } from '../src/input/gestures';
import { PalmRejectionEngine } from '../src/input/palm-rejection';

function makeTouchPointer(
  pointerId: number,
  clientX: number,
  clientY: number,
  extras: Partial<PointerEvent> = {}
): PointerEvent {
  return {
    pointerId,
    pointerType: 'touch',
    clientX,
    clientY,
    width: 8,
    height: 8,
    ...extras
  } as PointerEvent;
}

test('resolveSpacebarTogglePen toggles between pen and the previous non-pen tool', () => {
  // Select -> Pen -> Select
  const r1 = resolveSpacebarTogglePen('select', null);
  assert.deepEqual(r1, { nextTool: 'pen', nextPrevTool: 'select' });
  const r2 = resolveSpacebarTogglePen(r1.nextTool, r1.nextPrevTool);
  assert.deepEqual(r2, { nextTool: 'select', nextPrevTool: 'select' });

  // Eraser -> Pen -> Eraser
  const r3 = resolveSpacebarTogglePen('eraser', 'select');
  assert.deepEqual(r3, { nextTool: 'pen', nextPrevTool: 'eraser' });
  const r4 = resolveSpacebarTogglePen(r3.nextTool, r3.nextPrevTool);
  assert.deepEqual(r4, { nextTool: 'eraser', nextPrevTool: 'eraser' });

  // Rectangle -> Pen -> Rectangle
  const r5 = resolveSpacebarTogglePen('rectangle', 'eraser');
  assert.deepEqual(r5, { nextTool: 'pen', nextPrevTool: 'rectangle' });
  const r6 = resolveSpacebarTogglePen(r5.nextTool, r5.nextPrevTool);
  assert.deepEqual(r6, { nextTool: 'rectangle', nextPrevTool: 'rectangle' });

  // Starting on Pen with no prior tool falls back to Select, then back to Pen
  const r7 = resolveSpacebarTogglePen('pen', null);
  assert.deepEqual(r7, { nextTool: 'select', nextPrevTool: 'select' });
  const r8 = resolveSpacebarTogglePen(r7.nextTool, r7.nextPrevTool);
  assert.deepEqual(r8, { nextTool: 'pen', nextPrevTool: 'select' });
});

test('isStylusEraserPointerEvent detects Surface Pen tail, barrel button, and Wayland/Linux eraser pointerType', () => {
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'eraser', buttons: 1, button: 0 }), true);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'pen', buttons: 32, button: 0 }), true);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'pen', buttons: 33, button: 5 }), true);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'pen', buttons: 0, button: 5 }), true);

  // Regular pen tip / mouse / touch should NOT trigger eraser
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'pen', buttons: 1, button: 0 }), false);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'mouse', buttons: 32, button: 5 }), false);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'touch', buttons: 32, button: 5 }), false);

  // Respects user setting toggle
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'eraser', buttons: 1, button: 0 }, false), false);
  assert.equal(isStylusEraserPointerEvent({ pointerType: 'pen', buttons: 32, button: 5 }, false), false);
});

test('shouldKeepStylusEraserCursorOnUp keeps cursor while inverted eraser hovers, clears when barrel button released', () => {
  assert.equal(shouldKeepStylusEraserCursorOnUp({ pointerType: 'eraser', buttons: 0, button: 0 }), true);
  assert.equal(shouldKeepStylusEraserCursorOnUp({ pointerType: 'pen', buttons: 32, button: 5 }), true);
  assert.equal(shouldKeepStylusEraserCursorOnUp({ pointerType: 'pen', buttons: 0, button: 5 }), false);
  assert.equal(shouldKeepStylusEraserCursorOnUp(undefined), false);
  assert.equal(shouldKeepStylusEraserCursorOnUp({ pointerType: 'eraser', buttons: 0 }, false), false);
});

test('classifyTouchPointerDown prioritizes pinch gesture > palm rejection > touch pan > draw', () => {
  assert.equal(
    classifyTouchPointerDown({ palmRejected: true, gestureStarted: true, gestureActive: false, touchPanEnabled: true }),
    'pinch-gesture'
  );
  assert.equal(
    classifyTouchPointerDown({ palmRejected: false, gestureStarted: false, gestureActive: true, touchPanEnabled: false }),
    'pinch-gesture'
  );
  assert.equal(
    classifyTouchPointerDown({ palmRejected: true, gestureStarted: false, gestureActive: false, touchPanEnabled: true }),
    'ignore-palm'
  );
  assert.equal(
    classifyTouchPointerDown({ palmRejected: false, gestureStarted: false, gestureActive: false, touchPanEnabled: true }),
    'touch-pan'
  );
  assert.equal(
    classifyTouchPointerDown({ palmRejected: false, gestureStarted: false, gestureActive: false, touchPanEnabled: false }),
    'draw'
  );
});

test('GestureEngine performs continuous smooth pinch-to-zoom without 4px per-frame stutter and handles 3-to-2 lift cleanly', () => {
  const engine = new GestureEngine();
  const zoomDeltas: number[] = [];
  const pans: Array<{ dx: number; dy: number }> = [];
  const cbs = {
    onPinchZoom: (delta: number) => zoomDeltas.push(delta),
    onPan: (dx: number, dy: number) => pans.push({ dx, dy })
  };

  assert.equal(engine.handlePointerDown(makeTouchPointer(1, 100, 100)), false);
  assert.equal(engine.isGestureActive, false);
  assert.equal(engine.activeTouchCount, 1);

  assert.equal(engine.handlePointerDown(makeTouchPointer(2, 200, 100)), true);
  assert.equal(engine.isGestureActive, true);
  assert.equal(engine.activeTouchCount, 2);

  // Small continuous 2px steps should emit smooth scale deltas after engaging once
  engine.handlePointerMove(makeTouchPointer(2, 203, 100), cbs);
  engine.handlePointerMove(makeTouchPointer(2, 205, 100), cbs);
  engine.handlePointerMove(makeTouchPointer(2, 207, 100), cbs);
  assert.equal(zoomDeltas.length, 3);
  for (const d of zoomDeltas) {
    assert.ok(d > 1.0 && d < 1.1, `Expected smooth zoom-in delta, got ${d}`);
  }

  // Add a 3rd finger and then lift it: remaining 2 fingers should re-anchor without jumping
  engine.handlePointerDown(makeTouchPointer(3, 400, 400));
  assert.equal(engine.activeTouchCount, 3);
  engine.handlePointerUp(makeTouchPointer(3, 400, 400));
  assert.equal(engine.isGestureActive, true);
  assert.equal(engine.activeTouchCount, 2);

  // Lifting 2nd finger ends gesture cleanly
  const ended = engine.handlePointerUp(makeTouchPointer(2, 207, 100));
  assert.equal(ended, true);
  assert.equal(engine.isGestureActive, false);
  assert.equal(engine.activeTouchCount, 1);

  engine.reset();
  assert.equal(engine.activeTouchCount, 0);
  assert.equal(engine.isGestureActive, false);
});

test('PalmRejectionEngine treats both pen and inverted eraser pointerTypes as active stylus input', () => {
  const palm = new PalmRejectionEngine();

  // Touch with normal finger contact allowed when no stylus activity
  assert.equal(palm.registerPointer(makeTouchPointer(1, 50, 50, { width: 10, height: 10 })), false);

  // Large palm geometry rejected
  assert.equal(palm.registerPointer(makeTouchPointer(2, 50, 50, { width: 32, height: 32 })), true);

  // Inverted eraser tail updates stylus timestamp and rejects immediate palm touch
  assert.equal(palm.registerPointer({ pointerType: 'eraser', pointerId: 10 } as PointerEvent), false);
  assert.equal(palm.registerPointer(makeTouchPointer(3, 60, 60, { width: 10, height: 10 })), true);

  palm.reset();
  assert.equal(palm.registerPointer(makeTouchPointer(4, 60, 60, { width: 10, height: 10 })), false);
});
