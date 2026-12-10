/**
 * Palm Rejection Heuristics Engine
 * Eliminates accidental palm/wrist resting artifacts during stylus drawing
 * without falsely rejecting normal human fingertip touches on Surface/tablet screens.
 */

export class PalmRejectionEngine {
  private _lastPenActivityTime: number = 0;
  private _lastPenHoverTime: number = 0;
  private _activeStylusPointerIds: Set<number> = new Set();
  private _penActiveThresholdMs: number = 650; // Reject touches within 650ms of active pen stroke
  private _penHoverThresholdMs: number = 320;  // Reject resting palm while pen hovers above PDF
  // Windows HID / Surface touchscreens commonly report normal adult fingertips at
  // ~24–48 CSS px across depending on DPI scaling; real palm/wrist contacts are >= 56px.
  private _maxTouchContactSize: number = 56;

  public registerPointer(e: PointerEvent): boolean {
    const isStylus = e.pointerType === 'pen' || e.pointerType === 'eraser';

    if (isStylus) {
      const now = Date.now();
      const pointerId = typeof e.pointerId === 'number' ? e.pointerId : -1;
      if (e.type === 'pointerup' || e.type === 'pointercancel') {
        if (pointerId >= 0) this._activeStylusPointerIds.delete(pointerId);
        this._lastPenActivityTime = now;
        this._lastPenHoverTime = now;
        return false;
      }
      const isPressed =
        e.type === 'pointerdown' ||
        (typeof e.buttons === 'number' && e.buttons > 0);
      if (isPressed) {
        if (pointerId >= 0) this._activeStylusPointerIds.add(pointerId);
        this._lastPenActivityTime = now;
      } else {
        this._lastPenHoverTime = now;
      }
      return false; // Not a palm, legitimate stylus input
    }

    if (e.pointerType === 'touch') {
      const now = Date.now();

      // Rule 1a: Reject any PDF touch while the stylus nib/eraser is actively pressed
      if (this._activeStylusPointerIds.size > 0) {
        return true;
      }

      // Rule 1b: Reject touch if pen was actively used or is hovering over the writing area
      if (
        now - this._lastPenActivityTime < this._penActiveThresholdMs ||
        now - this._lastPenHoverTime < this._penHoverThresholdMs
      ) {
        return true; // Palm rejected!
      }

      // Rule 2: Large contact geometry rejection (palm/wrist contact)
      if (
        (typeof e.width === 'number' && Number.isFinite(e.width) && e.width > this._maxTouchContactSize) ||
        (typeof e.height === 'number' && Number.isFinite(e.height) && e.height > this._maxTouchContactSize)
      ) {
        return true; // Palm rejected!
      }
    }

    return false; // Allowed input
  }

  public reset() {
    this._lastPenActivityTime = 0;
    this._lastPenHoverTime = 0;
    this._activeStylusPointerIds.clear();
  }
}

export const palmRejection = new PalmRejectionEngine();

