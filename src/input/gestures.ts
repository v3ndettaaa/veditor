/**
 * Touch Gesture Engine
 * Multi-touch two-finger pinch-to-zoom and two-finger pan.
 */

import { Point } from '../core/types';
import { distance } from '../utils/geometry';

export interface GestureCallbacks {
  onPinchZoom: (scaleDelta: number, center: Point) => void;
  onPan: (dx: number, dy: number) => void;
}

export class GestureEngine {
  private _activeTouches: Map<number, Point> = new Map();
  private _lastDistance: number = 0;
  private _initialDistance: number = 0;
  private _pinchEngaged: boolean = false;
  private _lastMidpoint: Point | null = null;
  private _isGestureActive: boolean = false;

  public handlePointerDown(e: PointerEvent): boolean {
    if (e.pointerType !== 'touch') return false;

    this._activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this._activeTouches.size >= 2) {
      const wasActive = this._isGestureActive;
      this._isGestureActive = true;
      const pts = Array.from(this._activeTouches.values());
      const dist = distance(pts[0], pts[1]);
      this._initialDistance = dist;
      this._lastDistance = dist;
      this._pinchEngaged = false;
      this._lastMidpoint = {
        x: (pts[0].x + pts[1].x) / 2,
        y: (pts[0].y + pts[1].y) / 2
      };
      return !wasActive || true; // Two-finger gesture active, consume event
    }

    return false;
  }

  public handlePointerMove(e: PointerEvent, callbacks: GestureCallbacks): boolean {
    if (!this._activeTouches.has(e.pointerId)) return false;

    this._activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this._isGestureActive && this._activeTouches.size >= 2) {
      const pts = Array.from(this._activeTouches.values());
      const currentDist = distance(pts[0], pts[1]);
      const currentMid: Point = {
        x: (pts[0].x + pts[1].x) / 2,
        y: (pts[0].y + pts[1].y) / 2
      };

      // Require a tiny initial separation delta (2px) once to distinguish pinch from pure pan,
      // then emit continuous smooth frame-by-frame scale factors without deadzone stutter.
      if (!this._pinchEngaged && this._initialDistance > 0 && Math.abs(currentDist - this._initialDistance) >= 2) {
        this._pinchEngaged = true;
      }

      if (this._pinchEngaged && this._lastDistance > 4 && currentDist > 4) {
        const rawFactor = currentDist / this._lastDistance;
        if (Math.abs(rawFactor - 1) > 0.002) {
          const clampedFactor = Math.max(0.5, Math.min(2.0, rawFactor));
          callbacks.onPinchZoom(clampedFactor, currentMid);
          this._lastDistance = currentDist;
        }
      }

      if (this._lastMidpoint) {
        const dx = currentMid.x - this._lastMidpoint.x;
        const dy = currentMid.y - this._lastMidpoint.y;
        if (Math.hypot(dx, dy) > 0.5) {
          callbacks.onPan(dx, dy);
        }
      }

      this._lastMidpoint = currentMid;
      return true; // Gesture consumed
    }

    return false;
  }

  public handlePointerUp(e: PointerEvent): boolean {
    const had = this._activeTouches.delete(e.pointerId);
    const wasActive = this._isGestureActive;
    if (this._activeTouches.size < 2) {
      this._isGestureActive = false;
      this._initialDistance = 0;
      this._lastDistance = 0;
      this._pinchEngaged = false;
      this._lastMidpoint = null;
    } else {
      // Re-anchor remaining two fingers so lifting a 3rd finger doesn't jump.
      const pts = Array.from(this._activeTouches.values());
      const dist = distance(pts[0], pts[1]);
      this._initialDistance = dist;
      this._lastDistance = dist;
      this._lastMidpoint = {
        x: (pts[0].x + pts[1].x) / 2,
        y: (pts[0].y + pts[1].y) / 2
      };
    }
    return had && wasActive;
  }

  public reset(): void {
    this._activeTouches.clear();
    this._isGestureActive = false;
    this._initialDistance = 0;
    this._lastDistance = 0;
    this._pinchEngaged = false;
    this._lastMidpoint = null;
  }

  get activeTouchCount(): number {
    return this._activeTouches.size;
  }

  public hasTouch(pointerId: number): boolean {
    return this._activeTouches.has(pointerId);
  }

  /** Snapshot of currently tracked touch pointerIds (e.g. for palm rejection takeover). */
  public getTouchIds(): number[] {
    return Array.from(this._activeTouches.keys());
  }

  get isGestureActive(): boolean {
    return this._isGestureActive;
  }
}

export const gestureEngine = new GestureEngine();
