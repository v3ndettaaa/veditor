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
}

/**
 * Pure state transition for Spacebar "Toggle Pan" mode:
 * - When on any non-hand tool, switches to `'hand'` (Pan) and remembers that tool.
 * - When already on `'hand'`, switches back to the remembered previous tool
 *   (or `'select'` if the user started on `'hand'` with no prior tool yet).
 */
export function resolveSpacebarTogglePan(
  activeTool: ToolType,
  prevNonHandTool: ToolType | null
): SpacebarToggleResult {
  if (activeTool !== 'hand') {
    return {
      nextTool: 'hand',
      nextPrevTool: activeTool
    };
  }
  const restoreTool: ToolType =
    prevNonHandTool && prevNonHandTool !== 'hand' ? prevNonHandTool : 'select';
  return {
    nextTool: restoreTool,
    nextPrevTool: restoreTool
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
 * 2. Palm/wrist touches (near recent stylus input or oversized contact geometry)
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
