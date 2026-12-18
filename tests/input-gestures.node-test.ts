import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSpacebarTogglePan,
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

test('resolveSpacebarTogglePan toggles between hand (pan) and the previous non-hand tool or custom slot', () => {
  // Pen -> Hand (Pan) -> Pen
  const r1 = resolveSpacebarTogglePan('pen', null);
  assert.deepEqual(r1, { nextTool: 'hand', nextPrevTool: 'pen', nextSlotId: null, nextPrevSlotId: null });
  const r2 = resolveSpacebarTogglePan(r1.nextTool, r1.nextPrevTool, r1.nextSlotId, r1.nextPrevSlotId);
  assert.deepEqual(r2, { nextTool: 'pen', nextPrevTool: 'pen', nextSlotId: null, nextPrevSlotId: null });

  // Eraser -> Hand (Pan) -> Eraser
  const r3 = resolveSpacebarTogglePan('eraser', 'pen');
  assert.deepEqual(r3, { nextTool: 'hand', nextPrevTool: 'eraser', nextSlotId: null, nextPrevSlotId: null });
  const r4 = resolveSpacebarTogglePan(r3.nextTool, r3.nextPrevTool, r3.nextSlotId, r3.nextPrevSlotId);
  assert.deepEqual(r4, { nextTool: 'eraser', nextPrevTool: 'eraser', nextSlotId: null, nextPrevSlotId: null });

  // Custom slot (e.g. pen2) -> Hand (Pan) -> pen2 (restores custom slotId)
  const rSlot1 = resolveSpacebarTogglePan('pen', null, 'slot_pen_2', null);
  assert.deepEqual(rSlot1, {
    nextTool: 'hand',
    nextPrevTool: 'pen',
    nextSlotId: null,
    nextPrevSlotId: 'slot_pen_2'
  });
  const rSlot2 = resolveSpacebarTogglePan(
    rSlot1.nextTool,
    rSlot1.nextPrevTool,
    rSlot1.nextSlotId,
    rSlot1.nextPrevSlotId
  );
  assert.deepEqual(rSlot2, {
    nextTool: 'pen',
    nextPrevTool: 'pen',
    nextSlotId: 'slot_pen_2',
    nextPrevSlotId: 'slot_pen_2'
  });

  // Rectangle -> Hand (Pan) -> Rectangle
  const r5 = resolveSpacebarTogglePan('rectangle', 'eraser');
  assert.deepEqual(r5, { nextTool: 'hand', nextPrevTool: 'rectangle', nextSlotId: null, nextPrevSlotId: null });
  const r6 = resolveSpacebarTogglePan(r5.nextTool, r5.nextPrevTool, r5.nextSlotId, r5.nextPrevSlotId);
  assert.deepEqual(r6, { nextTool: 'rectangle', nextPrevTool: 'rectangle', nextSlotId: null, nextPrevSlotId: null });

  // Starting on Hand with no prior tool falls back to Select, then back to Hand
  const r7 = resolveSpacebarTogglePan('hand', null);
  assert.deepEqual(r7, { nextTool: 'select', nextPrevTool: 'select', nextSlotId: null, nextPrevSlotId: null });
  const r8 = resolveSpacebarTogglePan(r7.nextTool, r7.nextPrevTool, r7.nextSlotId, r7.nextPrevSlotId);
  assert.deepEqual(r8, { nextTool: 'hand', nextPrevTool: 'select', nextSlotId: null, nextPrevSlotId: null });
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

test('PalmRejectionEngine allows Surface fingertips across driver scales and tracks stylus press/hover', () => {
  const palm = new PalmRejectionEngine();

  // Normal human fingertip contacts (including 32px–44px Surface HID sizes) allowed when no stylus activity
  assert.equal(palm.registerPointer(makeTouchPointer(1, 50, 50, { width: 10, height: 10 })), false);
  assert.equal(palm.registerPointer(makeTouchPointer(2, 50, 50, { width: 32, height: 32 })), false);
  assert.equal(palm.registerPointer(makeTouchPointer(3, 50, 50, { width: 44, height: 42 })), false);

  // Large contact geometry alone cannot distinguish a fingertip from a palm.
  assert.equal(palm.registerPointer(makeTouchPointer(4, 50, 50, { width: 64, height: 64 })), false);

  // Stylus hover (buttons === 0) rejects resting palm touch
  assert.equal(
    palm.registerPointer({ pointerType: 'pen', type: 'pointermove', buttons: 0, pointerId: 10 } as PointerEvent),
    false
  );
  assert.equal(palm.registerPointer(makeTouchPointer(5, 60, 60, { width: 28, height: 28 })), true);

  palm.reset();
  assert.equal(palm.registerPointer(makeTouchPointer(6, 60, 60, { width: 28, height: 28 })), false);

  // Active stylus press blocks touch until pointerup + cooldown
  assert.equal(
    palm.registerPointer({ pointerType: 'eraser', type: 'pointerdown', buttons: 1, pointerId: 11 } as PointerEvent),
    false
  );
  assert.equal(palm.registerPointer(makeTouchPointer(7, 60, 60, { width: 10, height: 10 })), true);
  assert.equal(
    palm.registerPointer({ pointerType: 'eraser', type: 'pointerup', buttons: 0, pointerId: 11 } as PointerEvent),
    false
  );
  assert.equal(palm.registerPointer(makeTouchPointer(8, 60, 60, { width: 10, height: 10 })), true);

  palm.reset();
  assert.equal(palm.registerPointer(makeTouchPointer(9, 60, 60, { width: 10, height: 10 })), false);
});

