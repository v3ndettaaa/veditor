/**
 * Palm Rejection Heuristics Engine
 * Eliminates accidental palm/wrist resting artifacts during stylus drawing
 * without falsely rejecting normal human fingertip touches on Surface/tablet screens.
 *
 * Classification is LATCHED per contact: once a touch pointerId is judged a
 * palm (pen active/hovering/recent, or oversized contact geometry), it stays
 * rejected for its entire lifetime until pointerup/cancel. Previously the
 * verdict was recomputed per event, so a palm resting through the post-stroke
 * cooldown could flip to "accepted" mid-contact and start panning/drawing
 * while the stylus was still moving. Pen priority is likewise enforced by
 * callers marking already-down touch ids as rejected the moment a pressed
 * pen goes down (see `rejectTouchIds`).
 */

export class PalmRejectionEngine {
  private _lastPenActivityTime: number = 0;
  private _lastPenHoverTime: number = 0;
  private _activeStylusPointerIds: Set<number> = new Set();
  /** Stylus ids currently over the surface (hovering or pressed). */
  private _penPresentIds: Set<number> = new Set();
  /** Touch pointerIds classified as palm, rejected until they lift. */
  private _rejectedTouchIds: Set<number> = new Set();
  private _penActiveThresholdMs: number = 650; // Reject touches within 650ms of active pen stroke
  private _penHoverThresholdMs: number = 320;  // Reject resting palm while pen hovers above PDF
  // Windows HID / Surface touchscreens commonly report normal adult fingertips at
  // ~18–42 CSS px across depending on DPI scaling; real palm/wrist contacts are >= 48px
  // or cover a wide contact area (> 1800 px^2).
  private _maxTouchContactSize: number = 48;
  private _maxTouchContactArea: number = 1800;

  public registerPointer(e: PointerEvent): boolean {
    const isStylus = e.pointerType === 'pen' || e.pointerType === 'eraser';
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : -1;

    if (isStylus) {
      const now = Date.now();
      if (e.type === 'pointerup' || e.type === 'pointercancel') {
        if (pointerId >= 0) {
          this._activeStylusPointerIds.delete(pointerId);
          this._penPresentIds.delete(pointerId);
        }
        this._lastPenActivityTime = now;
        this._lastPenHoverTime = now;
        return false;
      }
      if (e.type === 'pointerleave' || e.type === 'pointerout') {
        if (pointerId >= 0 && !this._activeStylusPointerIds.has(pointerId)) {
          this._penPresentIds.delete(pointerId);
        }
        return false; // Not a palm, legitimate stylus input
      }
      const isPressed =
        e.type === 'pointerdown' ||
        (typeof e.buttons === 'number' && e.buttons > 0);
      if (pointerId >= 0) this._penPresentIds.add(pointerId);
      if (isPressed) {
        if (pointerId >= 0) this._activeStylusPointerIds.add(pointerId);
        this._lastPenActivityTime = now;
      } else {
        // Some drivers return to hover without sending a tip-up event.
        if (e.buttons === 0 && e.type === 'pointermove') this._activeStylusPointerIds.delete(pointerId);
        // Hover move/enter: refresh the hover window so a palm landing while
        // the pen merely hovers (not drawing) is still rejected. Callers must
        // feed pen moves here; down/up alone left hover stale after ~320ms.
        this._lastPenHoverTime = now;
      }
      return false; // Not a palm, legitimate stylus input
    }

    if (e.pointerType === 'touch') {
      const now = Date.now();

      if (e.type === 'pointerup' || e.type === 'pointercancel') {
        if (pointerId >= 0) this._rejectedTouchIds.delete(pointerId);
        return false;
      }

      // Latched palm: remains rejected for the whole contact lifetime, even
      // after the post-stroke cooldown expires while the palm still rests.
      if (pointerId >= 0 && this._rejectedTouchIds.has(pointerId)) {
        return true;
      }

      // A missed proximity-out must not suppress all later touch scrolling.
      // Keep pressed tips and previously rejected palms latched.
      if (!this._activeStylusPointerIds.size && now - this._lastPenHoverTime > 2000) {
        this._penPresentIds.clear();
      }
      let rejected = false;

      // Rule 1a: Reject any touch while the stylus is actively pressed OR hovering above the digitizer
      if (this._activeStylusPointerIds.size > 0 || this._penPresentIds.size > 0) {
        rejected = true;
      // Rule 1b: Reject touch if pen was recently active or hovering over the writing area
      } else if (
        now - this._lastPenActivityTime < this._penActiveThresholdMs ||
        now - this._lastPenHoverTime < this._penHoverThresholdMs
      ) {
        rejected = true; // Palm rejected!
      // Rule 2: Large contact geometry rejection (palm/wrist width, height, or area)
      } else {
        const hasW = typeof e.width === 'number' && Number.isFinite(e.width) && e.width > 0;
        const hasH = typeof e.height === 'number' && Number.isFinite(e.height) && e.height > 0;
        if (
          (hasW && e.width > this._maxTouchContactSize) ||
          (hasH && e.height > this._maxTouchContactSize) ||
          (hasW && hasH && e.width * e.height > this._maxTouchContactArea)
        ) {
          rejected = true; // Palm rejected!
        }
      }

      if (rejected && pointerId >= 0) {
        this._rejectedTouchIds.add(pointerId);
      }
      return rejected;
    }

    return false; // Allowed input
  }

  /** True when this touch contact has been latched as a palm (until it lifts). */
  public isTouchRejected(pointerId: number): boolean {
    return this._rejectedTouchIds.has(pointerId);
  }

  /**
   * Force-reject the given already-down touch contacts for their lifetime.
   * Used the instant a pressed pen goes down so a hand that landed moments
   * earlier (and may have started a pan/draw) can never interfere again.
   */
  public rejectTouchIds(pointerIds: Iterable<number>): void {
    for (const id of pointerIds) {
      if (typeof id === 'number' && id >= 0) this._rejectedTouchIds.add(id);
    }
  }

  /** True while any stylus is pressed or hovering over the surface. */
  public hasActivePen(): boolean {
    return this._activeStylusPointerIds.size > 0 || this._penPresentIds.size > 0;
  }

  public reset() {
    this._lastPenActivityTime = 0;
    this._lastPenHoverTime = 0;
    this._activeStylusPointerIds.clear();
    this._penPresentIds.clear();
    this._rejectedTouchIds.clear();
  }
}

export const palmRejection = new PalmRejectionEngine();
