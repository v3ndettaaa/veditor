import { describe, it, expect, vi } from 'vitest';
import {
  fitStroke,
  resamplePoints,
  rdp,
  resolveHoldAdjustHandle,
  adjustFittedShapeTip,
  adjustFittedShapeWithGuides,
  buildInitialHoldGuides
} from '../src/utils/shape-fit';
import { renderShapeAdjustmentGuides } from '../src/utils/shape-guides';
import type { Point } from '../src/core/types';

function linePts(p0: Point, p1: Point, n = 20, jitter = 0.6): Point[] {
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    pts.push({
      x: p0.x + (p1.x - p0.x) * t + (Math.sin(i * 3.7) * jitter),
      y: p0.y + (p1.y - p0.y) * t + (Math.cos(i * 2.9) * jitter)
    });
  }
  return pts;
}

function circlePts(cx: number, cy: number, r: number, n = 40): Point[] {
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r * 0.98 });
  }
  return pts;
}

function rectPts(x: number, y: number, w: number, h: number, per = 10): Point[] {
  const corners = [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
    { x, y }
  ];
  const pts: Point[] = [];
  for (let s = 0; s < 4; s++) {
    for (let i = 0; i < per; i++) {
      const t = i / per;
      pts.push({
        x: corners[s].x + (corners[s + 1].x - corners[s].x) * t,
        y: corners[s].y + (corners[s + 1].y - corners[s].y) * t
      });
    }
  }
  pts.push({ ...corners[4] });
  return pts;
}

describe('shape-fit', () => {
  it('resamples to N points', () => {
    const out = resamplePoints(linePts({ x: 0, y: 0 }, { x: 100, y: 0 }, 5), 32);
    expect(out).toHaveLength(32);
  });

  it('rdp keeps line endpoints, drops collinear middles', () => {
    const out = rdp(linePts({ x: 0, y: 0 }, { x: 100, y: 0 }, 20, 0.1), 2);
    expect(out.length).toBeLessThanOrEqual(3);
  });

  it('fits a straight drawn line', () => {
    const fit = fitStroke(linePts({ x: 10, y: 10 }, { x: 200, y: 40 }));
    expect(fit?.kind).toBe('line');
  });

  it('fits an arrow with a head hook', () => {
    const shaft = linePts({ x: 10, y: 10 }, { x: 180, y: 10 }, 16, 0.5);
    // Hook back: barb strokes at the end.
    shaft.push({ x: 160, y: 22 }, { x: 150, y: 30 }, { x: 165, y: 12 });
    const fit = fitStroke(shaft);
    expect(fit?.kind).toBe('arrow');
  });

  it('fits a drawn circle to an exact regularized circle', () => {
    const fit = fitStroke(circlePts(100, 100, 60));
    expect(fit?.kind).toBe('ellipse');
    if (fit?.kind === 'ellipse') {
      expect(fit.rx).toBeCloseTo(fit.ry, 5);
    }
  });

  it('fits a drawn rectangle and regularizes near-squares to exact squares', () => {
    const fit = fitStroke(rectPts(20, 20, 160, 100));
    expect(fit?.kind).toBe('rectangle');
    if (fit?.kind === 'rectangle') {
      expect(fit.box.width).toBeGreaterThan(fit.box.height * 1.4);
    }

    const sq = fitStroke(rectPts(40, 40, 112, 100));
    expect(sq?.kind).toBe('rectangle');
    if (sq?.kind === 'rectangle') {
      expect(sq.box.width).toBeCloseTo(sq.box.height, 5);
    }
  });

  it('fits a drawn triangle to polygon', () => {
    const tri: Point[] = [];
    const v = [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }, { x: 100, y: 20 }];
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 12; i++) {
        const t = i / 12;
        tri.push({ x: v[s].x + (v[s + 1].x - v[s].x) * t, y: v[s].y + (v[s + 1].y - v[s].y) * t });
      }
    }
    const fit = fitStroke(tri);
    expect(fit?.kind).toBe('polygon');
  });

  it('resolves a wobbly triangle to a 3-vertex primitive', () => {
    const tri: Point[] = [];
    const v = [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }, { x: 100, y: 20 }];
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 10; i++) {
        const t = i / 10;
        tri.push({
          x: v[s].x + (v[s + 1].x - v[s].x) * t + Math.sin(i * 2.1) * 3,
          y: v[s].y + (v[s + 1].y - v[s].y) * t + Math.cos(i * 1.7) * 3
        });
      }
    }
    const fit = fitStroke(tri);
    expect(fit?.kind).toBe('polygon');
    if (fit?.kind === 'polygon') expect(fit.points.length).toBe(3);
  });

  it('supports live whole-shape dynamic adjustment on recognized lines, rectangles, circles, and triangles', () => {
    const line = { kind: 'line' as const, p0: { x: 10, y: 10 }, p1: { x: 100, y: 40 } };
    const lineHandle = resolveHoldAdjustHandle(line, { x: 102, y: 41 });
    const movedLine = adjustFittedShapeTip(line, lineHandle, { x: 180, y: 95 });
    expect(movedLine.kind).toBe('line');
    if (movedLine.kind === 'line') {
      expect(movedLine.p0).toEqual({ x: 10, y: 10 });
      expect(movedLine.p1).toEqual({ x: 180, y: 95 });
    }

    const rect = { kind: 'rectangle' as const, box: { x: 20, y: 20, width: 80, height: 80 } };
    const rectHandle = resolveHoldAdjustHandle(rect, { x: 99, y: 101 });
    const movedRect = adjustFittedShapeTip(rect, rectHandle, { x: 160, y: 140 });
    expect(movedRect.kind).toBe('rectangle');
    if (movedRect.kind === 'rectangle') {
      expect(movedRect.box).toEqual({ x: 20, y: 20, width: 140, height: 120 });
    }

    // Dragging a vertex of a recognized triangle dynamically transforms the entire polygon
    // around its centroid (scaling & rotating all vertices coherently) while tracking the held vertex.
    const tri = { kind: 'polygon' as const, points: [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }] };
    const triHandle = resolveHoldAdjustHandle(tri, { x: 178, y: 138 });
    const movedTri = adjustFittedShapeTip(tri, triHandle, { x: 220, y: 160 });
    expect(movedTri.kind).toBe('polygon');
    if (movedTri.kind === 'polygon') {
      expect(movedTri.points[1].x).toBeCloseTo(220, 4);
      expect(movedTri.points[1].y).toBeCloseTo(160, 4);
      // Pure radial drag scales all vertices uniformly around centroid (100, 100) by 1.5x
      expect(movedTri.points[0].x).toBeCloseTo(100, 4);
      expect(movedTri.points[0].y).toBeCloseTo(-20, 4);
      expect(movedTri.points[2].x).toBeCloseTo(-20, 4);
      expect(movedTri.points[2].y).toBeCloseTo(160, 4);
      // Geometric centroid stays anchored during whole-shape adjustment
      const origCx = (100 + 180 + 20) / 3;
      const origCy = (20 + 140 + 140) / 3;
      const nextCx = (movedTri.points[0].x + movedTri.points[1].x + movedTri.points[2].x) / 3;
      const nextCy = (movedTri.points[0].y + movedTri.points[1].y + movedTri.points[2].y) / 3;
      expect(nextCx).toBeCloseTo(origCx, 4);
      expect(nextCy).toBeCloseTo(origCy, 4);

      // Rotating the held vertex dynamically rotates every other vertex coherently too
      const rotTri = adjustFittedShapeTip(tri, triHandle, { x: 180, y: 180 });
      expect(rotTri.kind).toBe('polygon');
      if (rotTri.kind === 'polygon') {
        expect(rotTri.points[0].x).not.toBeCloseTo(100, 1);
      }
    }
  });

  it('snaps lines perpendicular (90°) to reference edges and emits perpendicularity & angle guides', () => {
    const line = { kind: 'line' as const, p0: { x: 100, y: 100 }, p1: { x: 100, y: 200 } };
    const handle = resolveHoldAdjustHandle(line, { x: 100, y: 200 });
    // Horizontal reference edge passing through anchor (100, 100)
    const refEdges = [{ a: { x: 20, y: 100 }, b: { x: 220, y: 100 } }];
    // Drag to ~88° (within 4.5° of perpendicular)
    const res = adjustFittedShapeWithGuides(line, handle, { x: 103, y: 210 }, {
      gentleAxisSnap: true,
      referenceEdges: refEdges,
      zoom: 1
    });

    expect(res.shape.kind).toBe('line');
    if (res.shape.kind === 'line') {
      expect(res.shape.p1.x).toBeCloseTo(100, 3);
      expect(res.shape.p1.y).toBeGreaterThan(200);
    }
    expect(res.guides.rightAngles.length).toBeGreaterThanOrEqual(1);
    expect(res.guides.lines.some(l => l.kind === 'perpendicular')).toBe(true);
    expect(res.guides.angleIndicator?.label).toBe('90°');
    expect(res.guides.angleIndicator?.snapped).toBe(true);
  });

  it('snaps near-square rectangles to 1:1 with symmetry and 90° corner guides', () => {
    const rect = { kind: 'rectangle' as const, box: { x: 20, y: 20, width: 100, height: 100 } };
    const handle = resolveHoldAdjustHandle(rect, { x: 120, y: 120 });
    // Drag near square (150 x 146 -> within 6% tolerance)
    const res = adjustFittedShapeWithGuides(rect, handle, { x: 170, y: 166 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(res.shape.kind).toBe('rectangle');
    if (res.shape.kind === 'rectangle') {
      expect(res.shape.box.width).toBeCloseTo(res.shape.box.height, 4);
    }
    expect(res.guides.rightAngles.length).toBeGreaterThanOrEqual(2);
    expect(res.guides.lines.some(l => l.kind === 'symmetry')).toBe(true);
    expect(res.guides.badge?.text).toContain('1:1');
  });

  it('scales and rotates ellipses around center with symmetry axes and renders guides cleanly', () => {
    const oval = { kind: 'ellipse' as const, cx: 100, cy: 100, rx: 80, ry: 40 };
    const handle = resolveHoldAdjustHandle(oval, { x: 180, y: 100 });
    // Drag 45° clockwise and slightly farther from center
    const res = adjustFittedShapeWithGuides(oval, handle, { x: 172, y: 170 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(res.shape.kind).toBe('ellipse');
    if (res.shape.kind === 'ellipse') {
      expect(res.shape.rotation).toBeCloseTo(Math.PI / 4, 3);
      expect(res.shape.rx).toBeGreaterThan(80);
    }
    expect(res.guides.lines.some(l => l.kind === 'symmetry')).toBe(true);
    expect(res.guides.rightAngles.length).toBeGreaterThanOrEqual(1);

    const initGuides = buildInitialHoldGuides(oval, handle);
    expect(initGuides.pivot).toEqual({ x: 100, y: 100 });

    // Smoke-test Canvas2D guide renderer
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      rect: vi.fn(),
      roundRect: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn(() => ({ width: 24 })),
      fillText: vi.fn()
    } as unknown as CanvasRenderingContext2D;

    expect(() => renderShapeAdjustmentGuides(mockCtx, res.guides, 2, 1)).not.toThrow();
  });

  it('rejects dots and tiny scribbles to ink', () => {
    expect(fitStroke([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toBeNull();
    const tiny = linePts({ x: 0, y: 0 }, { x: 5, y: 3 }, 10, 0.2);
    expect(fitStroke(tiny)).toBeNull();
  });

  it('rejects wild scribbles to ink', () => {
    const pts: Point[] = [];
    for (let i = 0; i < 40; i++) {
      pts.push({ x: (i * 37) % 200, y: (i * 53) % 150 });
    }
    expect(fitStroke(pts)).toBeNull();
  });
});
