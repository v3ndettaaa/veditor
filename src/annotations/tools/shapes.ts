/**
 * Shapes Annotation Tool
 * Supports Rectangle, Ellipse, Line, Arrow, Polygon, and Freeform shapes.
 */

import { Point, ShapeAnnotation, ToolType, BoundingBox } from '../../core/types';
import { computePointsBoundingBox, traceRoundedPolygon, fillLineRibbon, computeArrowHeadGeometry, drawArrowHead } from '../../utils/geometry';
import { SHAPE_CORNER_RADIUS } from '../engine';
import { resolveHighlighterPaint } from '../highlighter-color';

export type ConstrainedShapeType = 'rectangle' | 'ellipse' | 'line' | 'arrow' | 'polygon' | 'freeform-shape';

/**
 * Constrains a drag point to a regular shape while Shift is held:
 * - rectangle / ellipse: equal sides (square / circle), growing from the drag
 *   start and preserving the drag direction per axis;
 * - line / arrow: angle snapped to 15° increments, length preserved;
 * - polygon / freeform: unconstrained.
 *
 * Pure function so the geometry is unit-testable.
 */
export function constrainShapePoint(
  type: ConstrainedShapeType,
  start: Point,
  current: Point
): Point {
  const dx = current.x - start.x;
  const dy = current.y - start.y;

  if (type === 'rectangle' || type === 'ellipse') {
    if (dx === 0 && dy === 0) return { ...current };
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    const sx = dx === 0 ? 1 : Math.sign(dx);
    const sy = dy === 0 ? 1 : Math.sign(dy);
    return {
      x: start.x + sx * side,
      y: start.y + sy * side
    };
  }

  if (type === 'line' || type === 'arrow') {
    return snapPointTo15(start, current);
  }

  return { ...current };
}

/** Snaps `current` to the nearest 15° ray from `anchor`, preserving length. */
export function snapPointTo15(anchor: Point, current: Point): Point {
  const dx = current.x - anchor.x;
  const dy = current.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return { ...current };
  const step = Math.PI / 12; // 15°
  const snapped = Math.round(Math.atan2(dy, dx) / step) * step;
  return {
    x: anchor.x + len * Math.cos(snapped),
    y: anchor.y + len * Math.sin(snapped)
  };
}

export class ShapesTool {
  private _startPoint: Point | null = null;
  private _currentPoint: Point | null = null;
  private _polygonPoints: Point[] = [];
  private _pageIndex: number = 0;
  private _type: 'rectangle' | 'ellipse' | 'line' | 'arrow' | 'polygon' | 'freeform-shape' = 'rectangle';
  private _strokeColor: string = '#ef4444';
  private _fillColor: string = 'transparent';
  private _fillOpacity: number = 1.0;
  private _strokeWidth: number = 2;
  private _outline: boolean = true;
  private _highlightMode: boolean = false;
  private _strokeStyle: 'solid' | 'dashed' | 'dotted' = 'solid';
  private _cornerRadius: number = SHAPE_CORNER_RADIUS;
  /** True while Shift is held: preview and finish a regular shape. */
  private _constrain: boolean = false;
  /** True while 15° angle snapping is active (Shift or the tool's Snap-15° option). */
  private _snapAngle: boolean = false;

  public start(
    point: Point,
    pageIndex: number,
    type: 'rectangle' | 'ellipse' | 'line' | 'arrow' | 'polygon' | 'freeform-shape',
    strokeColor: string,
    fillColor: string,
    strokeWidth: number,
    strokeStyle: 'solid' | 'dashed' | 'dotted',
    outline: boolean = true,
    fillOpacity: number = 1.0,
    cornerRadius: number = SHAPE_CORNER_RADIUS,
    highlightMode: boolean = false
  ) {
    this._startPoint = point;
    this._currentPoint = point;
    this._pageIndex = pageIndex;
    this._type = type;
    this._strokeColor = strokeColor;
    this._fillColor = fillColor;
    this._fillOpacity = Math.max(0, Math.min(1, fillOpacity));
    this._strokeWidth = strokeWidth;
    this._outline = outline;
    this._highlightMode = highlightMode;
    this._strokeStyle = strokeStyle;
    this._cornerRadius = Math.max(0, Number.isFinite(cornerRadius) ? cornerRadius : SHAPE_CORNER_RADIUS);
    this._constrain = false;
    this._snapAngle = false;

    if (type === 'polygon' || type === 'freeform-shape') {
      this._polygonPoints.push(point);
    }
  }

  public isHighlightMode(): boolean {
    return this._highlightMode && this._type !== 'line' && this._type !== 'arrow';
  }

  public getPolygonPoints(): readonly Point[] {
    return this._polygonPoints;
  }

  public move(point: Point, constrain: boolean = false, snapAngle: boolean = false): void {
    this._currentPoint = point;
    // Rectangle/ellipse only square up for Shift; line/arrow snap for Shift
    // OR the tool's Snap-15° option; polygon/freeform snap their elastic segment.
    this._constrain = constrain &&
      (this._type === 'rectangle' || this._type === 'ellipse' ||
       this._type === 'line' || this._type === 'arrow');
    this._snapAngle = snapAngle;
    if (this._type === 'freeform-shape') {
      this._polygonPoints.push(point);
    }
  }

  /** Current drag point with the active constraint applied. */
  private effectiveCurrent(): Point | null {
    if (!this._startPoint || !this._currentPoint) return null;
    if (this._type === 'polygon' || this._type === 'freeform-shape') {
      if (!this._snapAngle) return this._currentPoint;
      const anchor = this._polygonPoints.length > 0
        ? this._polygonPoints[this._polygonPoints.length - 1]
        : this._startPoint;
      return snapPointTo15(anchor, this._currentPoint);
    }
    if (!this._constrain && !this._snapAngle) return this._currentPoint;
    if (this._type === 'line' || this._type === 'arrow') {
      return snapPointTo15(this._startPoint, this._currentPoint);
    }
    if (this._constrain) {
      return constrainShapePoint(this._type, this._startPoint, this._currentPoint);
    }
    return this._currentPoint;
  }

  public isPolygonActive(): boolean {
    return this._type === 'polygon' && this._polygonPoints.length > 0;
  }

  /** Page the in-progress shape belongs to; the hover elastic uses this to
   *  refuse to draw on a neighbouring page's canvas. */
  public get activePageIndex(): number {
    return this._pageIndex;
  }

  public getPolygonPointCount(): number {
    return this._polygonPoints.length;
  }

  public addPolygonVertex(point: Point): boolean {
    // Apply 15° snapping relative to the previous vertex when enabled.
    const placed = this._snapAngle && this._polygonPoints.length > 0
      ? snapPointTo15(this._polygonPoints[this._polygonPoints.length - 1], point)
      : point;
    if (this._polygonPoints.length >= 3) {
      const p0 = this._polygonPoints[0];
      const distToStart = Math.hypot(placed.x - p0.x, placed.y - p0.y);
      if (distToStart < 14) {
        // User clicked near start point: signal to close polygon
        return true;
      }
    }
    // Ignore a duplicate vertex from the second click of a double-click.
    const last = this._polygonPoints[this._polygonPoints.length - 1];
    if (last && Math.hypot(placed.x - last.x, placed.y - last.y) < 3) {
      return false;
    }
    this._polygonPoints.push(placed);
    this._currentPoint = placed;
    return false;
  }

  /** Page-space bounding box of the live shape/polygon preview (including vertex handles). */
  public getLiveBoundingBox(): BoundingBox | null {
    const cp = this.effectiveCurrent();
    if (!this._startPoint || !cp) return null;
    const pad = Math.max(18, this._strokeWidth * 2 + 12);
    if (this._type === 'polygon' || this._type === 'freeform-shape') {
      const pts = this._polygonPoints.length > 0 ? [...this._polygonPoints, cp] : [this._startPoint, cp];
      return computePointsBoundingBox(pts, pad);
    }
    return computePointsBoundingBox([this._startPoint, cp], pad);
  }

  public renderScratchpad(ctx: CanvasRenderingContext2D, scale: number): void {
    const cp = this.effectiveCurrent();
    if (!this._startPoint || !cp) return;

    ctx.save();
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;
    this.applyStyle(ctx);

    const sp = this._startPoint;
    const highlightMode = this.isHighlightMode();

    // Lines and arrows are pure stroke; closed shapes honor Highlight Mode / outline toggle.
    const outline = highlightMode ? false : (this._outline || this._type === 'line' || this._type === 'arrow');
    const hlPaint = highlightMode
      ? resolveHighlighterPaint(
          (this._fillColor && this._fillColor !== 'transparent') ? this._fillColor : (this._strokeColor || '#fef08a'),
          Math.max(0.05, Math.min(0.95, this._fillOpacity ?? 0.35)),
          {
            darkMode: typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('invert-pdf-document')),
            blendMode: 'multiply'
          }
        )
      : null;
    const hasFill = highlightMode || Boolean(this._fillColor && this._fillColor !== 'transparent' && this._fillOpacity > 0);
    const fillInterior = () => {
      if (!hasFill) return;
      if (hlPaint) {
        ctx.save();
        ctx.fillStyle = hlPaint.rgbaColor;
        ctx.fill();
        ctx.restore();
        return;
      }
      ctx.save();
      ctx.globalAlpha *= this._fillOpacity;
      ctx.fillStyle = this._fillColor;
      ctx.fill();
      ctx.restore();
    };

    if (this._type === 'rectangle') {
      const x = Math.min(sp.x, cp.x);
      const y = Math.min(sp.y, cp.y);
      const w = Math.abs(cp.x - sp.x);
      const h = Math.abs(cp.y - sp.y);
      // Preview with the same rounded/sharp corners the committed shape will have.
      const r = Math.max(0, Math.min(this._cornerRadius, w / 2, h / 2));
      ctx.lineJoin = r === 0 ? 'miter' : 'round';
      ctx.beginPath();
      traceRoundedPolygon(ctx, [
        { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }
      ], r, true);
      fillInterior();
      if (outline) ctx.stroke();
    } else if (this._type === 'ellipse') {
      const cx = (sp.x + cp.x) / 2;
      const cy = (sp.y + cp.y) / 2;
      const rx = Math.abs(cp.x - sp.x) / 2;
      const ry = Math.abs(cp.y - sp.y) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      fillInterior();
      if (outline) ctx.stroke();
    } else if (this._type === 'line') {
      ctx.fillStyle = this._strokeColor;
      if (this._strokeStyle === 'dashed' || this._strokeStyle === 'dotted') {
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.lineTo(cp.x, cp.y);
        ctx.stroke();
      } else {
        fillLineRibbon(ctx, sp.x, sp.y, cp.x, cp.y, this._strokeWidth);
      }
    } else if (this._type === 'arrow') {
      const dx = cp.x - sp.x;
      const dy = cp.y - sp.y;
      const len = Math.hypot(dx, dy);
      const arrowGeom = len > 0.001
        ? computeArrowHeadGeometry(sp, cp, this._strokeWidth)
        : null;
      const shaftEnd = arrowGeom ? arrowGeom.shaftEnd : cp;
      ctx.fillStyle = this._strokeColor;
      if (this._strokeStyle === 'dashed' || this._strokeStyle === 'dotted') {
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.lineTo(shaftEnd.x, shaftEnd.y);
        ctx.stroke();
      } else {
        fillLineRibbon(ctx, sp.x, sp.y, shaftEnd.x, shaftEnd.y, this._strokeWidth);
      }
      if (len > 0.001) {
        drawArrowHead(ctx, sp, cp, this._strokeWidth, this._strokeColor);
      }
    } else if (this._type === 'polygon') {
      if (this._polygonPoints.length > 0) {
        const previewPts = cp ? [...this._polygonPoints, cp] : [...this._polygonPoints];
        ctx.lineJoin = this._cornerRadius === 0 ? 'miter' : 'round';
        ctx.beginPath();
        traceRoundedPolygon(ctx, previewPts, this._cornerRadius, highlightMode && previewPts.length >= 3);
        if (highlightMode) {
          if (previewPts.length >= 3) {
            fillInterior();
          } else if (hlPaint) {
            ctx.save();
            ctx.strokeStyle = hlPaint.opaqueColor;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([4, 4]);
            ctx.stroke();
            ctx.restore();
          }
        } else {
          fillInterior();
          if (outline) ctx.stroke();
        }

        // If hovering near start point (closing threshold), highlight start point
        if (cp && this._polygonPoints.length >= 3) {
          const p0 = this._polygonPoints[0];
          if (Math.hypot(cp.x - p0.x, cp.y - p0.y) < 14) {
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.arc(p0.x, p0.y, 8, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(34, 197, 94, 0.4)';
            ctx.fill();
            ctx.strokeStyle = '#22c55e';
            ctx.lineWidth = 2;
            ctx.stroke();
          }
        }
      }
    } else if (this._type === 'freeform-shape') {
      if (this._polygonPoints.length > 1) {
        ctx.lineJoin = this._cornerRadius === 0 ? 'miter' : 'round';
        ctx.beginPath();
        traceRoundedPolygon(ctx, this._polygonPoints, this._cornerRadius, true);
        fillInterior();
        if (outline) ctx.stroke();
      }
    }

    ctx.restore();
  }

  public finish(layerId: string): ShapeAnnotation | null {
    if (this._type === 'polygon') {
      if (this._polygonPoints.length < 3) {
        this.reset();
        return null;
      }
    } else if (!this._startPoint || !this._currentPoint) {
      return null;
    }

    let box: BoundingBox;
    let points: Point[] | undefined;

    // Finish what was previewed: the Shift-constrained point when active.
    const end = this.effectiveCurrent() ?? this._currentPoint;

    if (this._type === 'rectangle' || this._type === 'ellipse') {
      const x = Math.min(this._startPoint!.x, end!.x);
      const y = Math.min(this._startPoint!.y, end!.y);
      const w = Math.max(4, Math.abs(end!.x - this._startPoint!.x));
      const h = Math.max(4, Math.abs(end!.y - this._startPoint!.y));
      box = { x, y, width: w, height: h };
    } else if (this._type === 'line' || this._type === 'arrow') {
      points = [this._startPoint!, end!];
      box = computePointsBoundingBox(points, this._strokeWidth);
    } else {
      points = [...this._polygonPoints];
      box = computePointsBoundingBox(points, this._strokeWidth);
    }

    const highlightMode = this.isHighlightMode();
    const annotation: ShapeAnnotation = {
      id: Math.random().toString(36).substring(2, 9),
      pageIndex: this._pageIndex,
      layerId,
      type: this._type,
      box,
      strokeColor: this._strokeColor,
      fillColor: this._fillColor,
      fillOpacity: this._fillOpacity,
      strokeWidth: this._strokeWidth,
      outline: highlightMode ? false : this._outline,
      ...(highlightMode ? { highlightMode: true } : {}),
      strokeStyle: this._strokeStyle,
      ...(this._type === 'rectangle' || this._type === 'polygon' || this._type === 'freeform-shape'
        ? { cornerRadius: this._cornerRadius }
        : {}),
      points,
      arrowEnd: this._type === 'arrow',
      opacity: 1.0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    this.reset();
    return annotation;
  }

  public reset() {
    this._startPoint = null;
    this._currentPoint = null;
    this._polygonPoints = [];
    this._constrain = false;
    this._highlightMode = false;
  }

  private applyStyle(ctx: CanvasRenderingContext2D) {
    ctx.strokeStyle = this._strokeColor;
    ctx.fillStyle = this._fillColor;
    const w = Math.max(1, this._strokeWidth || 2);
    ctx.lineWidth = w;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (this._strokeStyle === 'dashed') {
      ctx.setLineDash([Math.max(8, w * 2.0), Math.max(6, w * 1.55)]);
    } else if (this._strokeStyle === 'dotted') {
      ctx.setLineDash([0.1, Math.max(5, w * 1.85)]);
    } else {
      ctx.setLineDash([]);
    }
  }

  private drawArrow(ctx: CanvasRenderingContext2D, from: Point, to: Point) {
    const geom = computeArrowHeadGeometry(from, to, this._strokeWidth);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(geom.shaftEnd.x, geom.shaftEnd.y);
    ctx.stroke();
    drawArrowHead(ctx, from, to, this._strokeWidth, this._strokeColor);
  }
}

export const shapesTool = new ShapesTool();
