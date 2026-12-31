/**
 * Pure input-handling helpers for Spacebar tool toggling, Surface/tablet
 * touch-pan vs. palm-rejection classification, and stylus back-end eraser
 * detection across Windows Ink, Linux/Wayland, and browser Pointer Events.
 */

import type { ToolType } from '../core/types';

export type SpacebarBehavior = 'toggle-pan' | 'hold-hand';

export interface SpacebarToggleResult {
  nextTool: ToolType;
  nextPrevTool: ToolType | null;
  nextSlotId: string | null;
  nextPrevSlotId: string | null;
}

/**
 * Pure state transition for Spacebar "Toggle Pan" mode:
 * - When on any non-hand tool, switches to `'hand'` (Pan) and remembers that tool + custom slot ID.
 * - When already on `'hand'`, switches back to the remembered previous tool + custom slot ID
 *   (or `'select'` if the user started on `'hand'` with no prior tool yet).
 */
export function resolveSpacebarTogglePan(
  activeTool: ToolType,
  prevNonHandTool: ToolType | null,
  activeSlotId: string | null = null,
  prevNonHandSlotId: string | null = null
): SpacebarToggleResult {
  if (activeTool !== 'hand') {
    return {
      nextTool: 'hand',
      nextPrevTool: activeTool,
      nextSlotId: null,
      nextPrevSlotId: activeSlotId
    };
  }
  const restoreTool: ToolType =
    prevNonHandTool && prevNonHandTool !== 'hand' ? prevNonHandTool : 'select';
  const restoreSlotId: string | null =
    prevNonHandTool && prevNonHandTool !== 'hand' ? prevNonHandSlotId : null;
  return {
    nextTool: restoreTool,
    nextPrevTool: restoreTool,
    nextSlotId: restoreSlotId,
    nextPrevSlotId: restoreSlotId
  };
}

export interface StylusPointerLike {
  pointerType?: string;
  buttons?: number;
  button?: number;
}

/**
 * Detects whether a pointer event comes from a stylus's inverted eraser tail
 * or barrel eraser button across Windows Ink (Surface Pen), Linux X11/Wayland,
 * and standard Pointer Events Level 2/3 implementations:
 * - `pointerType === 'eraser'` (some Linux/Wayland & Chromium/Firefox drivers)
 * - `pointerType === 'pen'` with bit 5 (`buttons & 32`) or `button === 5`
 */
export function isStylusEraserPointerEvent(
  e: StylusPointerLike,
  enabled: boolean = true
): boolean {
  if (!enabled) return false;
  if (e.pointerType === 'eraser') return true;
  if (e.pointerType === 'pen') {
    const buttons = typeof e.buttons === 'number' ? e.buttons : 0;
    return (buttons & 32) !== 0 || e.button === 5;
  }
  return false;
}

/**
 * On `pointerup`, `e.button === 5` can report the button that was just released,
 * so keep the eraser cursor only while the stylus eraser tail/button remains
 * actively hovered/engaged (`pointerType === 'eraser'` or `(buttons & 32) !== 0`).
 */
export function shouldKeepStylusEraserCursorOnUp(
  e: StylusPointerLike | undefined,
  enabled: boolean = true
): boolean {
  if (!enabled || !e) return false;
  if (e.pointerType === 'eraser') return true;
  if (e.pointerType === 'pen') {
    const buttons = typeof e.buttons === 'number' ? e.buttons : 0;
    return (buttons & 32) !== 0;
  }
  return false;
}

export type TouchPointerAction = 'ignore-palm' | 'pinch-gesture' | 'touch-pan' | 'draw';

/**
 * Classifies how a single or multi-finger `touch` pointerdown on the PDF canvas
 * should be handled on Surface / tablet touchscreens:
 * 1. Two-finger gesture always takes precedence for pinch-to-zoom & 2-finger pan.
 * 2. Palm/wrist touches (active or recent stylus input)
 *    are ignored completely so they neither draw ink nor jerk the scroll position.
 * 3. With `touchPanEnabled` on, a single finger pans the page smoothly while the
 *    stylus draws; when disabled, single-finger touch draws with the active tool.
 */
export function classifyTouchPointerDown(opts: {
  palmRejected: boolean;
  gestureStarted: boolean;
  gestureActive: boolean;
  touchPanEnabled: boolean;
}): TouchPointerAction {
  if (opts.gestureStarted || opts.gestureActive) {
    return 'pinch-gesture';
  }
  if (opts.palmRejected) {
    return 'ignore-palm';
  }
  if (opts.touchPanEnabled) {
    return 'touch-pan';
  }
  return 'draw';
}

/** Primary contact bitmask for stroke ownership: primary tip / left mouse (1) or inverted stylus eraser (32). */
export const STROKE_CONTACT_BUTTON_MASK = 33;

export interface StrokeMoveContactLike {
  pointerType?: string;
  buttons?: number;
  pressure?: number;
}

/**
 * Returns false once the physical nib or mouse button that started a stroke has
 * lifted off the surface, preventing trailing lift-off hover or zero-pressure
 * samples in `pointermove` / `getCoalescedEvents()` from extending the tail.
 */
export function isActiveStrokeMoveEvent(
  ev: StrokeMoveContactLike,
  contactMask: number,
  hadStylusPressure: boolean
): boolean {
  if (contactMask !== 0 && typeof ev.buttons === 'number' && (ev.buttons & contactMask) === 0) {
    return false;
  }
  if (
    hadStylusPressure &&
    (ev.pointerType === 'pen' || ev.pointerType === 'eraser') &&
    typeof ev.pressure === 'number' &&
    ev.pressure <= 0
  ) {
    return false;
  }
  return true;
}

/** A lift can precede pointerup by several batches. Only a new press starts another stroke. */
export class StrokeContact {
  private mask = 0;
  private hadPressure = false;
  private ended = false;

  public begin(event: StrokeMoveContactLike): void {
    this.mask = (event.buttons ?? 0) & STROKE_CONTACT_BUTTON_MASK;
    this.hadPressure = false;
    this.ended = false;
    this.observePressure(event);
  }

  private observePressure(event: StrokeMoveContactLike): void {
    if ((event.pointerType === 'pen' || event.pointerType === 'eraser') && (event.pressure ?? 0) > 0) {
      this.hadPressure = true;
    }
  }

  public accept(event: StrokeMoveContactLike, ink = true): boolean {
    if (this.ended) return false;
    if (!isActiveStrokeMoveEvent(event, this.mask, this.hadPressure)) {
      if (ink) this.ended = true;
      return false;
    }
    this.observePressure(event);
    return true;
  }
}
