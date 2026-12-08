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

  it('repositions only the held last vertex while keeping all other vertices fixed', () => {
    // 1. Line: start stays fixed, dragged end moves
    const line = { kind: 'line' as const, p0: { x: 10, y: 10 }, p1: { x: 100, y: 40 } };
    const lineHandle = resolveHoldAdjustHandle(line, { x: 102, y: 41 });
    const movedLine = adjustFittedShapeTip(line, lineHandle, { x: 180, y: 95 });
    expect(movedLine.kind).toBe('line');
    if (movedLine.kind === 'line') {
      expect(movedLine.p0).toEqual({ x: 10, y: 10 });
      expect(movedLine.p1).toEqual({ x: 180, y: 95 });
    }

    // 2. Triangle: dragging vertex 1 moves ONLY vertex 1; vertices 0 and 2 stay fixed
    const tri = { kind: 'polygon' as const, points: [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }] };
    const triHandle = resolveHoldAdjustHandle(tri, { x: 178, y: 138 });
    const movedTri = adjustFittedShapeTip(tri, triHandle, { x: 223, y: 167 });
    expect(movedTri.kind).toBe('polygon');
    if (movedTri.kind === 'polygon') {
      expect(movedTri.points[0]).toEqual({ x: 100, y: 20 });
      expect(movedTri.points[1]).toEqual({ x: 223, y: 167 });
      expect(movedTri.points[2]).toEqual({ x: 20, y: 140 });
    }

    // 3. Rectangle: dragging one corner repositions ONLY that corner while keeping the other 3 corners fixed
    const rect = { kind: 'rectangle' as const, box: { x: 20, y: 20, width: 100, height: 80 } };
    const rectHandle = resolveHoldAdjustHandle(rect, { x: 119, y: 99 });
    const movedQuad = adjustFittedShapeTip(rect, rectHandle, { x: 155, y: 133 });
    expect(movedQuad.kind).toBe('polygon');
    if (movedQuad.kind === 'polygon') {
      expect(movedQuad.points[0]).toEqual({ x: 20, y: 20 });
      expect(movedQuad.points[1]).toEqual({ x: 120, y: 20 });
      expect(movedQuad.points[2]).toEqual({ x: 155, y: 133 });
      expect(movedQuad.points[3]).toEqual({ x: 20, y: 100 });
    }
  });

  it('emits zero guides when no geometric condition is met and has no permanent initial indicators', () => {
    const tri = { kind: 'polygon' as const, points: [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }] };
    const handle = resolveHoldAdjustHandle(tri, { x: 100, y: 20 });

    const initial = buildInitialHoldGuides(tri, handle);
    expect(initial.lines).toHaveLength(0);
    expect(initial.rightAngles).toHaveLength(0);

    // Drag apex to an arbitrary asymmetric, non-horizontal/vertical, non-90° point
    const res = adjustFittedShapeWithGuides(tri, handle, { x: 137, y: 53 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(res.guides.lines).toHaveLength(0);
    expect(res.guides.rightAngles).toHaveLength(0);
  });

  it('detects straight horizontal/vertical lines and perpendicular reference edges contextually', () => {
    const line = { kind: 'line' as const, p0: { x: 50, y: 100 }, p1: { x: 180, y: 103 } };
    const handle = resolveHoldAdjustHandle(line, { x: 180, y: 103 });

    // Near-horizontal snaps exact horizontal and emits an alignment guide only
    const horiz = adjustFittedShapeWithGuides(line, handle, { x: 200, y: 103 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(horiz.shape.kind).toBe('line');
    if (horiz.shape.kind === 'line') {
      expect(horiz.shape.p1.y).toBeCloseTo(100, 4);
    }
    expect(horiz.guides.lines.some(l => l.kind === 'alignment')).toBe(true);
    expect(horiz.guides.rightAngles).toHaveLength(0);

    // Near 90° to an existing horizontal reference edge snaps perpendicular and shows a right-angle marker
    const refEdges = [{ a: { x: 10, y: 100 }, b: { x: 220, y: 100 } }];
    const perp = adjustFittedShapeWithGuides(line, handle, { x: 52, y: 210 }, {
      gentleAxisSnap: true,
      referenceEdges: refEdges,
      zoom: 1
    });
    expect(perp.shape.kind).toBe('line');
    if (perp.shape.kind === 'line') {
      expect(perp.shape.p1.x).toBeCloseTo(50, 3);
    }
    expect(perp.guides.rightAngles.length).toBe(1);
    expect(perp.guides.rightAngles[0].vertex).toEqual({ x: 50, y: 100 });
  });

  it('detects symmetry axis and interior 90° right angles on triangles and rectangles', () => {
    // 1. Triangle symmetry: dragging apex near perpendicular bisector of base (20,140)-(180,140)
    const tri = { kind: 'polygon' as const, points: [{ x: 120, y: 40 }, { x: 180, y: 140 }, { x: 20, y: 140 }] };
    const apexHandle = resolveHoldAdjustHandle(tri, { x: 120, y: 40 });
    const symTri = adjustFittedShapeWithGuides(tri, apexHandle, { x: 102, y: 30 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(symTri.shape.kind).toBe('polygon');
    if (symTri.shape.kind === 'polygon') {
      expect(symTri.shape.points[0].x).toBeCloseTo(100, 3);
    }
    expect(symTri.guides.lines.some(l => l.kind === 'symmetry')).toBe(true);

    // 2. Triangle interior 90° right angle: dragging apex directly above base vertex (20,140)
    const rightTri = adjustFittedShapeWithGuides(tri, apexHandle, { x: 22, y: 40 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(rightTri.guides.rightAngles.length).toBeGreaterThanOrEqual(1);
    const ra = rightTri.guides.rightAngles.find(m => Math.abs(m.vertex.x - 20) < 1 && Math.abs(m.vertex.y - 140) < 1);
    expect(ra).toBeDefined();
    if (ra) {
      // Interior corner marker at bottom-left (20,140) must point right (+x) and up (-y), inside the triangle
      expect(ra.dirA.x + ra.dirB.x).toBeGreaterThan(0);
      expect(ra.dirA.y + ra.dirB.y).toBeLessThan(0);
    }

    // 3. Rectangle completion: dragging 4th vertex back to align with adjacent corners restores exact rectangle + 90° interior markers + symmetry
    const rect = { kind: 'rectangle' as const, box: { x: 20, y: 20, width: 100, height: 80 } };
    const rectHandle = resolveHoldAdjustHandle(rect, { x: 120, y: 100 });
    const snappedRect = adjustFittedShapeWithGuides(rect, rectHandle, { x: 121, y: 99 }, {
      gentleAxisSnap: true,
      zoom: 1
    });
    expect(snappedRect.shape.kind).toBe('rectangle');
    expect(snappedRect.guides.rightAngles.length).toBe(4);
    expect(snappedRect.guides.lines.some(l => l.kind === 'symmetry')).toBe(true);

    // Smoke-test Canvas2D guide renderer
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn()
    } as unknown as CanvasRenderingContext2D;

    expect(() => renderShapeAdjustmentGuides(mockCtx, snappedRect.guides, 2, 1)).not.toThrow();
    expect(mockCtx.stroke).toHaveBeenCalled();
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
