/**
 * Master Canvas & Annotation Engine
 * Coordinates multi-layer rendering, background paper patterns, and tool dispatching.
 */

import { paintNib } from './calligraphy';
import { Annotation, BackgroundPattern, BoundingBox, ShapeAnnotation, PenAnnotation, LatexAnnotation } from '../core/types';
import { rasterizeLatexFormula } from '../core/latex-renderer';

/**
 * Returns true when a closed shape annotation renders in Highlight Mode
 * (borderless translucent fill composited on the highlighter layer).
 */
export function isShapeHighlightMode(
  ann: Pick<ShapeAnnotation, 'type' | 'highlightMode'>
): boolean {
  if (ann.type === 'line' || ann.type === 'arrow') return false;
  return ann.highlightMode === true;
}

/**
 * Returns true when an annotation belongs on the dedicated `.highlighter-canvas`
 * layer (multiply in light mode, screen in dark OLED mode).
 */
export function isHighlighterLayerAnnotation(ann: Annotation): boolean {
  if (ann.type === 'highlighter') return true;
  if (
    ann.type === 'rectangle' ||
    ann.type === 'ellipse' ||
    ann.type === 'polygon' ||
    ann.type === 'freeform-shape'
  ) {
    return ann.highlightMode === true;
  }
  return false;
}

/**
 * Whether a shape paints its outline stroke. Lines and arrows ARE their
 * outline; Highlight Mode closed shapes suppress their outline border.
 * Pure helper, unit-tested.
 */
export function shapeHasOutline(ann: Pick<ShapeAnnotation, 'type' | 'outline' | 'highlightMode'>): boolean {
  if (ann.type === 'line' || ann.type === 'arrow') return true;
  if (ann.highlightMode === true) return false;
  return ann.outline !== false;
}
import { store } from '../core/store';
import { resolveEffectiveTheme } from '../ui/theme';
import { traceRoundedPolygon, fillLineRibbon, computeArrowHeadGeometry, drawArrowHead } from '../utils/geometry';

/** Default fillet radius (page pt) for shape corners; ~”a little radius”. */
export const SHAPE_CORNER_RADIUS = 0.75;
import { renderSmoothStroke } from './spline';
import { resolveHighlighterPaint } from './highlighter-color';
import { textTool } from './tools/text';
import { stickyNoteTool } from './tools/sticky-note';
import { linkTool } from './tools/link';
import { stampTool } from './tools/stamp';
import { measureTool } from './tools/measure';
import { signatureTool } from './tools/signature';

export class AnnotationEngine {
  /**
   * Renders background paper patterns (grid, dots, isometric, lined).
   */
  public renderBackgroundPattern(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    pattern: BackgroundPattern,
    scale: number = 1.0,
    gridSize: number = 24
  ): void {
    if (pattern === 'none') return;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.scale(scale, scale);

    const step = gridSize;
    const isDark = resolveEffectiveTheme(store.appSettings.theme) === 'dark';
    const strokeColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';

    ctx.strokeStyle = strokeColor;
    ctx.fillStyle = strokeColor;
    ctx.lineWidth = 1;

    if (pattern === 'grid') {
      ctx.beginPath();
      for (let x = 0; x <= width / scale; x += step) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height / scale);
      }
      for (let y = 0; y <= height / scale; y += step) {
        ctx.moveTo(0, y);
        ctx.lineTo(width / scale, y);
      }
      ctx.stroke();
    } else if (pattern === 'dots') {
      for (let x = step; x < width / scale; x += step) {
        for (let y = step; y < height / scale; y += step) {
          ctx.beginPath();
          ctx.arc(x, y, 1.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (pattern === 'lined') {
      ctx.beginPath();
      for (let y = step * 1.5; y < height / scale; y += step) {
        ctx.moveTo(0, y);
        ctx.lineTo(width / scale, y);
      }
      ctx.stroke();
    } else if (pattern === 'isometric') {
      ctx.beginPath();
      const h = step * Math.sin(Math.PI / 3);
      for (let y = 0; y < height / scale; y += h) {
        ctx.moveTo(0, y);
        ctx.lineTo(width / scale, y);
      }
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * Renders all committed annotations onto the page's annotation canvas.
   */
  private _editingAnnotationId: string | null = null;
  private _darkModeOverride: boolean | null = null;
  private _latexImageCache: Map<string, HTMLImageElement> = new Map();
  private _latexRerasterizing: Set<string> = new Set();
  private _latexCacheGeneration = 0;
  private static readonly MAX_LATEX_IMAGE_CACHE = 96;

  private setLatexCacheEntry(key: string, img: HTMLImageElement): void {
    if (this._latexImageCache.has(key)) {
      this._latexImageCache.delete(key);
    }
    this._latexImageCache.set(key, img);
    while (this._latexImageCache.size > AnnotationEngine.MAX_LATEX_IMAGE_CACHE) {
      const oldestKey = this._latexImageCache.keys().next().value;
      if (!oldestKey) break;
      const evicted = this._latexImageCache.get(oldestKey);
      this._latexImageCache.delete(oldestKey);
      if (evicted) {
        evicted.onload = null;
        evicted.src = '';
      }
    }
  }

  /** Releases all cached LaTeX raster images and invalidates in-flight rerasterizations. */
  public clearLatexImageCache(): void {
    this._latexCacheGeneration++;
    for (const img of this._latexImageCache.values()) {
      img.onload = null;
      img.src = '';
    }
    this._latexImageCache.clear();
    this._latexRerasterizing.clear();
  }

  public primeLatexImage(pngDataUrl: string): void {
    if (!pngDataUrl || typeof Image === 'undefined') return;
    const existing = this._latexImageCache.get(pngDataUrl);
    if (existing) {
      this.setLatexCacheEntry(pngDataUrl, existing);
      return;
    }
    const img = new Image();
    img.onload = () => {
      window.app?.repaintAllRenderedAnnotations?.();
    };
    img.src = pngDataUrl;
    this.setLatexCacheEntry(pngDataUrl, img);
  }

  public setEditingAnnotationId(id: string | null): void {
    this._editingAnnotationId = id;
  }

  public get editingAnnotationId(): string | null {
    return this._editingAnnotationId;
  }

  public setDarkModeOverride(darkMode: boolean | null): void {
    this._darkModeOverride = darkMode;
  }

  private resolveHighlightDarkMode(): boolean {
    if (this._darkModeOverride !== null) return this._darkModeOverride;
    return typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('invert-pdf-document'));
  }

  /**
   * Stamps a single annotation with its exact opacity and blend mode onto `ctx`
   * without clearing existing pixels — used by O(1) incremental stroke commits.
   */
  public stampSingleAnnotation(
    ctx: CanvasRenderingContext2D,
    ann: Annotation,
    scale: number = 1.0
  ): void {
    const onHlLayer = isHighlighterLayerAnnotation(ann);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    // Calibrated highlighter ink already carries its compositing alpha in RGBA;
    // applying `opacity` again would double-fade it (and diverge from live preview).
    ctx.globalAlpha = onHlLayer ? 1.0 : (ann.opacity ?? 1.0);
    if (ann.blendMode && !onHlLayer) {
      ctx.globalCompositeOperation = ann.blendMode;
    }
    this.renderSingleAnnotation(ctx, ann, scale);
    ctx.restore();
  }

  public renderCommittedAnnotations(
    ctx: CanvasRenderingContext2D,
    annotations: Annotation[],
    layers: any[],
    scale: number = 1.0
  ): void {
    for (const ann of annotations) {
      if (this._editingAnnotationId && ann.id === this._editingAnnotationId && ann.type !== 'sticky-note') continue;
      this.stampSingleAnnotation(ctx, ann, scale);
    }
  }

  public renderAnnotationsToCanvas(
    ctx: CanvasRenderingContext2D,
    pageIndex: number,
    scale: number = 1.0,
    excludeIds?: Set<string> | null,
    cullBox?: BoundingBox | null,
    filterMode: 'all' | 'highlighter-only' | 'non-highlighter' = 'all'
  ): void {
    const doc = store.activeDocument;
    if (!doc) return;

    ctx.imageSmoothingEnabled = true;
    // Layers were removed as a user-facing feature. Every stored annotation
    // renders so legacy documents cannot lose content to orphan layer state.
    const visibleAnnotations = doc.annotations[pageIndex] || [];

    for (const ann of visibleAnnotations) {
      const onHlLayer = isHighlighterLayerAnnotation(ann);
      if (filterMode === 'highlighter-only' && !onHlLayer) continue;
      if (filterMode === 'non-highlighter' && onHlLayer) continue;
      if (excludeIds && excludeIds.has(ann.id)) continue;
      if (this._editingAnnotationId && ann.id === this._editingAnnotationId && ann.type !== 'sticky-note') continue;
      if (cullBox && ann.box) {
        const b = ann.box;
        const rotPad = ann.rotation ? Math.hypot(b.width, b.height) * 0.5 : 0;
        const pad = Math.max(24, ((ann as { strokeWidth?: number }).strokeWidth || 4) * 2) + rotPad;
        if (
          b.x + b.width + pad < cullBox.x ||
          b.x - pad > cullBox.x + cullBox.width ||
          b.y + b.height + pad < cullBox.y ||
          b.y - pad > cullBox.y + cullBox.height
        ) {
          continue;
        }
      }
      ctx.save();
      // Calibrated highlighter ink already carries its compositing alpha in RGBA;
      // applying `opacity` again would double-fade it (and diverge from live preview).
      ctx.globalAlpha = onHlLayer ? 1.0 : (ann.opacity ?? 1.0);
      if (ann.blendMode && !onHlLayer) {
        ctx.globalCompositeOperation = ann.blendMode;
      }

      this.renderSingleAnnotation(ctx, ann, scale);
      ctx.restore();
    }

    if (filterMode === 'highlighter-only') {
      return;
    }

    // Paint sidebar search matches in translucent yellow (active match emphasized)
    const searchMatches = store.searchMatches;
    if (searchMatches.length > 0) {
      const activeIdx = store.activeSearchMatchIndex;
      ctx.save();
      ctx.scale(scale, scale);
      for (let i = 0; i < searchMatches.length; i++) {
        const match = searchMatches[i];
        if (match.pageIndex !== pageIndex) continue;
        const isActive = i === activeIdx;
        ctx.fillStyle = isActive ? 'rgba(250, 204, 21, 0.62)' : 'rgba(253, 224, 71, 0.42)';
        ctx.strokeStyle = isActive ? 'rgba(202, 138, 4, 0.95)' : 'rgba(234, 179, 8, 0.45)';
        ctx.lineWidth = isActive ? 1.5 : 0.8;
        for (const r of match.rects) {
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(r.x - 1, r.y - 0.5, r.width + 2, r.height + 1, 2);
          } else {
            ctx.rect(r.x - 1, r.y - 0.5, r.width + 2, r.height + 1);
          }
          ctx.fill();
          if (isActive) ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Paint active Select-tool PDF text selection in translucent blue
    const textSelection = store.textSelection;
    if (textSelection && textSelection.pageIndex === pageIndex && textSelection.rects.length > 0) {
      ctx.save();
      ctx.scale(scale, scale);
      ctx.fillStyle = 'rgba(59, 130, 246, 0.28)';
      for (const r of textSelection.rects) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') {
          ctx.roundRect(r.x - 0.5, r.y, r.width + 1, r.height, 1.5);
        } else {
          ctx.rect(r.x - 0.5, r.y, r.width + 1, r.height);
        }
        ctx.fill();
      }
      ctx.restore();
    }
  }

  /**
   * Dispatches rendering of a single annotation to its specific renderer,
   * rotating about the box center when `ann.rotation` is set. All per-type
   * renderers (and therefore export, which reuses them) stay untouched.
   */
  public renderSingleAnnotation(
    ctx: CanvasRenderingContext2D,
    ann: Annotation,
    scale: number = 1.0
  ): void {
    const rotation = ann.rotation || 0;
    if (!rotation) {
      this.renderUnrotated(ctx, ann, scale);
      return;
    }
    ctx.save();
    ctx.scale(scale, scale);
    const cx = ann.box.x + ann.box.width / 2;
    const cy = ann.box.y + ann.box.height / 2;
    ctx.translate(cx, cy);
    ctx.rotate(rotation);
    ctx.translate(-cx, -cy);
    // Already in page units: inner renderers must not scale again.
    this.renderUnrotated(ctx, ann, 1);
    ctx.restore();
  }

  private renderUnrotated(
    ctx: CanvasRenderingContext2D,
    ann: Annotation,
    scale: number = 1.0
  ): void {
    switch (ann.type) {
      case 'pen': {
        const penAnn = ann as PenAnnotation;
        ctx.save();
        ctx.scale(scale, scale);
        if(penAnn.penMode==='calligraphy')paintNib(ctx,penAnn.points,penAnn.strokeWidth,penAnn.color);
        else renderSmoothStroke(
          ctx,
          penAnn.points,
          penAnn.color,
          penAnn.strokeWidth,
          penAnn.pressureCurve || 'linear',
          false,
          penAnn.pressureEnabled !== false,
          penAnn.pressureStrength || 'balanced',
          'round',
          penAnn.strokeSmoothing || 'subtle',
          penAnn.preSmoothed === true
        );
        ctx.restore();
        break;
      }

      case 'highlighter': {
        const isDarkHl = this.resolveHighlightDarkMode();
        const hlBlend = ann.blendMode === 'source-over' ? 'source-over' : 'multiply';
        ctx.save();
        ctx.scale(scale, scale);
        if (ann.quadPoints) {
          const quadPaint = resolveHighlighterPaint(ann.color, ann.opacity ?? 0.3, {
            darkMode: isDarkHl,
            blendMode: hlBlend
          });
          ctx.fillStyle = quadPaint.rgbaColor;
          ctx.beginPath();
          for (const quad of ann.quadPoints) {
            const cx = quad.reduce((sum, p) => sum + p.x, 0) / quad.length;
            const cy = quad.reduce((sum, p) => sum + p.y, 0) / quad.length;
            const ordered = [...quad].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
            ordered.forEach((p, index) => {
              const x = ann.box.x + p.x * ann.box.width;
              const y = ann.box.y + p.y * ann.box.height;
              if (index === 0) ctx.moveTo(x, y);
              else ctx.lineTo(x, y);
            });
            ctx.closePath();
          }
          ctx.fill();
        } else {
          renderSmoothStroke(
            ctx,
            ann.points,
            ann.color,
            ann.strokeWidth,
            ann.pressureCurve || 'linear',
            true,
            ann.pressureEnabled !== false,
            ann.pressureStrength || 'balanced',
            ann.tipShape || 'round',
            ann.strokeSmoothing || 'subtle',
            ann.preSmoothed === true,
            isDarkHl,
            hlBlend
          );
        }
        ctx.restore();
        break;
      }

      case 'rectangle':
      case 'ellipse':
      case 'line':
      case 'arrow':
      case 'polygon':
      case 'freeform-shape':
        this.renderShapeAnnotation(ctx, ann, scale);
        break;

      case 'text':
        textTool.renderToCanvas(ctx, ann, scale);
        break;

      case 'sticky-note':
        stickyNoteTool.renderToCanvas(ctx, ann, scale, this._editingAnnotationId === ann.id);
        break;

      case 'link':
        linkTool.renderToCanvas(ctx, ann, scale, store.selectedAnnotationIds.has(ann.id));
        break;

      case 'stamp':
        stampTool.renderToCanvas(ctx, ann, scale);
        break;

      case 'measure-distance':
      case 'measure-angle':
      case 'measure-area':
        measureTool.renderToCanvas(ctx, ann, scale);
        break;

      case 'signature':
        signatureTool.renderToCanvas(ctx, ann, scale);
        break;

      case 'latex':
        this.renderLatexAnnotation(ctx, ann, scale);
        break;
    }
  }

  private renderLatexAnnotation(ctx: CanvasRenderingContext2D, ann: LatexAnnotation, scale: number): void {
    const b = ann.box;
    if (!b || b.width <= 0 || b.height <= 0) return;

    ctx.save();
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const src = ann.pngDataUrl;
    if (src && typeof Image !== 'undefined') {
      let img = this._latexImageCache.get(src);
      if (img) {
        this.setLatexCacheEntry(src, img);
      } else {
        img = new Image();
        img.onload = () => {
          window.app?.repaintAllRenderedAnnotations?.();
        };
        img.src = src;
        this.setLatexCacheEntry(src, img);
      }

      if (img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, b.x, b.y, b.width, b.height);
        ctx.restore();
        return;
      }
    } else if (ann.latex && !this._latexRerasterizing.has(ann.id) && typeof document !== 'undefined') {
      // Self-heal formulas imported without cached PNG data URL
      const gen = this._latexCacheGeneration;
      this._latexRerasterizing.add(ann.id);
      void rasterizeLatexFormula({
        latex: ann.latex,
        displayMode: ann.displayMode !== false,
        color: ann.color || '#111827',
        fontSize: ann.fontSize || 22,
        backgroundColor: ann.backgroundColor,
      }).then((res) => {
        if (gen !== this._latexCacheGeneration) return;
        if (res.pngDataUrl) {
          ann.pngDataUrl = res.pngDataUrl;
          this.primeLatexImage(res.pngDataUrl);
          window.app?.repaintAllRenderedAnnotations?.();
        }
      }).finally(() => {
        this._latexRerasterizing.delete(ann.id);
      });
    }

    // Crisp fallback preview while decoding or in non-DOM test environments
    if (ann.backgroundColor && ann.backgroundColor !== 'transparent') {
      ctx.fillStyle = ann.backgroundColor;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(b.x, b.y, b.width, b.height, 6);
      } else {
        ctx.rect(b.x, b.y, b.width, b.height);
      }
      ctx.fill();
    }
    ctx.fillStyle = ann.color || '#111827';
    ctx.font = `italic ${Math.max(10, Math.min(32, ann.fontSize || 18))}px Georgia, "Times New Roman", serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(ann.latex || 'f(x)', b.x + b.width / 2, b.y + b.height / 2, Math.max(20, b.width - 8));
    ctx.restore();
  }

  private renderShapeAnnotation(ctx: CanvasRenderingContext2D, ann: any, scale: number) {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;

    ctx.strokeStyle = ann.strokeColor;
    ctx.fillStyle = ann.fillColor || 'transparent';
    ctx.lineWidth = ann.strokeWidth;
    // Shapes made from recognition or the polygon tool share this renderer;
    // a round join prevents a sharp miter spike at every connected corner.
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const w = Math.max(1, ann.strokeWidth || 2);
    if (ann.strokeStyle === 'dashed') {
      ctx.setLineDash([Math.max(8, w * 2.0), Math.max(6, w * 1.55)]);
    } else if (ann.strokeStyle === 'dotted') {
      ctx.setLineDash([0.1, Math.max(5, w * 1.85)]);
    } else {
      ctx.setLineDash([]);
    }

    const b = ann.box;
    const highlightMode = isShapeHighlightMode(ann);
    const outline = shapeHasOutline(ann);
    const fillAlpha = Math.max(0, Math.min(1, ann.fillOpacity ?? 1));
    const hasFill = highlightMode || Boolean(ann.fillColor && ann.fillColor !== 'transparent' && fillAlpha > 0);
    const fillInterior = () => {
      if (!hasFill) return;
      if (highlightMode) {
        const hlBase = (ann.fillColor && ann.fillColor !== 'transparent') ? ann.fillColor : (ann.strokeColor || '#fef08a');
        const rawAlpha = Math.max(0.05, Math.min(0.95, (ann.fillOpacity ?? 0.35) * (ann.opacity ?? 1.0)));
        const hlPaint = resolveHighlighterPaint(hlBase, rawAlpha, {
          darkMode: this.resolveHighlightDarkMode(),
          blendMode: 'multiply'
        });
        ctx.save();
        ctx.fillStyle = hlPaint.rgbaColor;
        ctx.fill();
        ctx.restore();
        return;
      }
      ctx.save();
      ctx.globalAlpha *= fillAlpha;
      ctx.fillStyle = ann.fillColor;
      ctx.fill();
      ctx.restore();
    };

    if (ann.type === 'rectangle') {
      const radius = Math.max(0, Math.min(
        Number.isFinite(ann.cornerRadius) ? ann.cornerRadius : SHAPE_CORNER_RADIUS,
        b.width / 2,
        b.height / 2
      ));
      ctx.lineJoin = radius === 0 ? 'miter' : 'round';
      ctx.miterLimit = 4;
      ctx.beginPath();
      if (radius > 0) {
        // `roundRect` is not available in older WebViews.
        if (typeof ctx.roundRect === 'function') {
          ctx.roundRect(b.x, b.y, b.width, b.height, radius);
        } else {
          ctx.moveTo(b.x + radius, b.y);
          ctx.arcTo(b.x + b.width, b.y, b.x + b.width, b.y + b.height, radius);
          ctx.arcTo(b.x + b.width, b.y + b.height, b.x, b.y + b.height, radius);
          ctx.arcTo(b.x, b.y + b.height, b.x, b.y, radius);
          ctx.arcTo(b.x, b.y, b.x + b.width, b.y, radius);
          ctx.closePath();
        }
      } else {
        ctx.rect(b.x, b.y, b.width, b.height);
      }
      fillInterior();
      if (outline) ctx.stroke();
    } else if (ann.type === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(
        b.x + b.width / 2,
        b.y + b.height / 2,
        Math.max(1, b.width / 2),
        Math.max(1, b.height / 2),
        0,
        0,
        Math.PI * 2
      );
      fillInterior();
      if (outline) ctx.stroke();
    } else if ((ann.type === 'line' || ann.type === 'arrow') && ann.points?.length >= 2) {
      const pts = ann.points;
      const isArrow = ann.type === 'arrow';
      const arrowGeom = isArrow
        ? computeArrowHeadGeometry(pts[pts.length - 2], pts[pts.length - 1], w)
        : null;
      ctx.fillStyle = ann.strokeColor;
      if (ann.strokeStyle === 'dashed' || ann.strokeStyle === 'dotted') {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          const endPt = isArrow && i === pts.length - 1 && arrowGeom ? arrowGeom.shaftEnd : pts[i];
          ctx.lineTo(endPt.x, endPt.y);
        }
        ctx.stroke();
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          const endPt = isArrow && i === pts.length - 2 && arrowGeom ? arrowGeom.shaftEnd : pts[i + 1];
          fillLineRibbon(ctx, pts[i].x, pts[i].y, endPt.x, endPt.y, w);
        }
      }

      if (isArrow) {
        drawArrowHead(ctx, pts[pts.length - 2], pts[pts.length - 1], w, ann.strokeColor);
      }
    } else if (ann.points && ann.points.length > 1) {
      // Polygons and recognized freeform shapes get filleted corners so they
      // match the rounded look of rectangles; square corners stay available
      // through cornerRadius: 0.
      const closed = ann.type === 'freeform-shape' || ann.type === 'polygon';
      const radius = Math.max(0, Number.isFinite(ann.cornerRadius) ? ann.cornerRadius : SHAPE_CORNER_RADIUS);
      ctx.lineJoin = radius === 0 ? 'miter' : 'round';
      ctx.miterLimit = 4;
      ctx.beginPath();
      traceRoundedPolygon(ctx, ann.points, radius, closed);
      fillInterior();
      if (outline) ctx.stroke();
    }

    ctx.restore();
  }
}

export const annotationEngine = new AnnotationEngine();

if (typeof store?.onTabClosed === 'function') {
  store.onTabClosed(() => {
    if (!store.openDocuments || store.openDocuments.size === 0) {
      annotationEngine.clearLatexImageCache();
    }
  });
}
