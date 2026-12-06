import { describe, it, expect } from 'vitest';
import {
  fitStroke,
  resamplePoints,
  rdp,
  resolveHoldAdjustHandle,
  adjustFittedShapeTip
} from '../src/utils/shape-fit';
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

  it('supports live tip dragging on recognized lines, rectangles, circles, and triangles', () => {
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

    const tri = { kind: 'polygon' as const, points: [{ x: 100, y: 20 }, { x: 180, y: 140 }, { x: 20, y: 140 }] };
    const triHandle = resolveHoldAdjustHandle(tri, { x: 178, y: 138 });
    const movedTri = adjustFittedShapeTip(tri, triHandle, { x: 220, y: 160 });
    expect(movedTri.kind).toBe('polygon');
    if (movedTri.kind === 'polygon') {
      expect(movedTri.points[1]).toEqual({ x: 220, y: 160 });
      expect(movedTri.points[0]).toEqual({ x: 100, y: 20 });
    }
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
