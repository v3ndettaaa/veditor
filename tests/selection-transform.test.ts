import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  selectionManager,
  selectionFrame,
  computeSelectionBoxTransform,
  doesAnnotationCoverBox,
  normalizeDragBox,
  transformAnnotation,
  rotatePoint,
  boxCenter,
  moveAnnotationsInZOrder,
  offsetAnnotation,
  getAnnotationSelectionBox,
  getAnnotationEndpoints,
  moveAnnotationEndpoint,
  getAnnotationVertices,
  moveAnnotationVertex
} from '../src/annotations/selection';
import { store } from '../src/core/store';
import { HighlighterAnnotation, PenAnnotation, ShapeAnnotation, Point } from '../src/core/types';
import { history } from '../src/core/history';
import { PointerHandler } from '../src/input/pointer-handler';
import { computePointsBoundingBox } from '../src/utils/geometry';

vi.mock('../src/ui/components/floating-props', () => ({ floatingPropsBar: null }));

const pen = (id: string, x: number, y: number, w = 100, h = 40): PenAnnotation => ({
  id,
  pageIndex: 0,
  layerId: 'default',
  type: 'pen',
  color: '#000000',
  strokeWidth: 4,
  opacity: 1,
  box: { x, y, width: w, height: h },
  points: [
    { x, y, pressure: 0.5 },
    { x: x + w, y: y + h, pressure: 0.5 }
  ],
  createdAt: 0,
  updatedAt: 0
});

describe('Region selection helpers', () => {
  it('normalizes drag corners into a positive box', () => {
    expect(normalizeDragBox({ x: 50, y: 60 }, { x: 10, y: 20 }))
      .toEqual({ x: 10, y: 20, width: 40, height: 40 });
  });

  it('finds only unlocked intersecting annotations', () => {
    const inside = pen('a', 10, 10);
    const outside = pen('b', 500, 500);
    const locked = { ...pen('c', 12, 12), locked: true };
    const hits = selectionManager.findAnnotationsInRect(
      { x: 0, y: 0, width: 100, height: 100 },
      [inside, outside, locked]
    );
    expect(hits.map(a => a.id)).toEqual(['a']);
  });

  it('lasso-selects ink inside a freehand loop', () => {
    const inside = pen('a', 30, 30, 20, 20);
    const outside = pen('b', 500, 500);
    const loop = [
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }
    ];
    const hits = selectionManager.findAnnotationsInPolygon(loop, [inside, outside]);
    expect(hits.map(a => a.id)).toEqual(['a']);
  });

  it('lasso ignores degenerate loops', () => {
    const inside = pen('a', 10, 10);
    expect(selectionManager.findAnnotationsInPolygon(
      [{ x: 0, y: 0 }, { x: 1, y: 1 }], [inside]
    )).toEqual([]);
    expect(selectionManager.findAnnotationsInPolygon([], [inside])).toEqual([]);
  });

  it('lasso skips locked annotations', () => {
    const locked = { ...pen('c', 12, 12, 20, 20), locked: true };
    const loop = [
      { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }
    ];
    expect(selectionManager.findAnnotationsInPolygon(loop, [locked])).toEqual([]);
  });
});

describe('Annotation transforms', () => {
  it('translates points and box on move without resizing', () => {
    const next = transformAnnotation(
      pen('a', 10, 10),
      { dx: 5, dy: -3, scaleX: 1, scaleY: 1, originX: 10, originY: 10 }
    );
    expect(next.box).toMatchObject({ x: 15, y: 7, width: 100, height: 40 });
    expect(next.points[0]).toMatchObject({ x: 15, y: 7 });
    expect(next.points[1]).toMatchObject({ x: 115, y: 47 });
    expect(next.strokeWidth).toBe(4);
  });

  it('scales box, points and stroke width on resize', () => {
    const next = transformAnnotation(
      pen('a', 10, 10),
      { dx: 0, dy: 0, scaleX: 2, scaleY: 0.5, originX: 10, originY: 10 }
    );
    expect(next.box).toMatchObject({ x: 10, y: 10, width: 200, height: 20 });
    expect(next.points[1]).toMatchObject({ x: 210, y: 30 });
    expect(next.strokeWidth).toBeCloseTo(4 * 1.25, 6);
  });

  it('scales font size for text-like annotations', () => {
    const text: any = {
      id: 'c',
      pageIndex: 0,
      layerId: 'default',
      type: 'text',
      box: { x: 0, y: 0, width: 100, height: 50 },
      text: 'hi',
      fontFamily: 'Inter',
      fontSize: 14,
      color: '#000',
      fillColor: '#fff',
      strokeColor: '#000',
      opacity: 1,
      createdAt: 0,
      updatedAt: 0
    };
    const next = transformAnnotation(text, { dx: 0, dy: 0, scaleX: 2, scaleY: 2, originX: 0, originY: 0 });
    expect(next.fontSize).toBe(28);
  });

  it('hits rotated annotations in their unrotated frame', () => {
    // 100x20 bar rotated 90° about its center: visually vertical.
    const bar = {
      ...pen('r', 0, 10, 100, 0),
      box: { x: 0, y: 0, width: 100, height: 20 },
      rotation: Math.PI / 2
    };
    // Center always hits.
    expect(selectionManager.findAnnotationAtPoint({ x: 50, y: 10 }, [bar])?.id).toBe('r');
    // Top end of the vertical bar (would miss without rotation support).
    expect(selectionManager.findAnnotationAtPoint({ x: 50, y: 55 }, [bar])?.id).toBe('r');
    // Far away still misses.
    expect(selectionManager.findAnnotationAtPoint({ x: 200, y: 200 }, [bar])).toBeNull();
  });

  it('hit-tests rotated selection handles and keeps rotation on transform', () => {
    const box = { x: 0, y: 0, width: 100, height: 20 };
    const c = boxCenter(box);
    // The unrotated NW corner, rotated 90° about the center, still grabs 'nw'.
    const rotatedCorner = rotatePoint({ x: 0, y: 0 }, c, Math.PI / 2);
    expect(selectionManager.hitTestHandles(rotatedCorner, box, 1, Math.PI / 2)).toBe('nw');
    // Move preserves an existing rotation.
    const moved = transformAnnotation(
      { ...pen('a', 0, 0), rotation: 0.5 },
      { dx: 10, dy: 0, scaleX: 1, scaleY: 1, originX: 0, originY: 0 }
    );
    expect(moved.rotation).toBe(0.5);
  });

  it('keeps rotation at a fixed screen distance across zoom levels', () => {
    const box = { x: 0, y: 100, width: 200, height: 100 };
    for (const scale of [0.5, 1, 2, 2.81, 5]) {
      const pin = { x: 100, y: 100 - 28 / scale };
      expect(selectionManager.hitTestHandles(pin, box, scale)).toBe('rot');
      expect(selectionManager.hitTestHandles({ ...pin, y: pin.y - 15 / scale }, box, scale)).toBeNull();
    }
  });

  it('additive (Ctrl-style) selection toggles without clearing', () => {
    store.setSelectedAnnotationIds(['a']);
    store.selectAnnotation('b', true);
    expect([...store.selectedAnnotationIds].sort()).toEqual(['a', 'b']);
    store.selectAnnotation('a', true);
    expect([...store.selectedAnnotationIds]).toEqual(['b']);
    store.clearSelection();
    expect(store.selectedAnnotationIds.size).toBe(0);
  });

  it('rotates points around a pivot correctly', () => {
    const p = rotatePoint({ x: 1, y: 0 }, { x: 0, y: 0 }, Math.PI / 2);
    expect(p.x).toBeCloseTo(0, 9);
    expect(p.y).toBeCloseTo(1, 9);
    // Full circle is identity.
    const q = rotatePoint({ x: 7, y: -3 }, { x: 2, y: 2 }, Math.PI * 2);
    expect(q.x).toBeCloseTo(7, 9);
    expect(q.y).toBeCloseTo(-3, 9);
  });

  it('leaves shape point lists intact when absent', () => {
    const rect: ShapeAnnotation = {
      id: 'r',
      pageIndex: 0,
      layerId: 'default',
      type: 'rectangle',
      box: { x: 0, y: 0, width: 50, height: 50 },
      strokeColor: '#000',
      strokeWidth: 2,
      strokeStyle: 'solid',
      opacity: 1,
      createdAt: 0,
      updatedAt: 0
    };
    const next = transformAnnotation(rect, { dx: 10, dy: 10, scaleX: 1, scaleY: 1, originX: 0, originY: 0 });
    expect(next.box).toMatchObject({ x: 10, y: 10, width: 50, height: 50 });
    expect(next.points).toBeUndefined();
  });
});

describe('Annotation clipboard and z-order helpers', () => {
  it('offsets nested signature strokes without mutating the source', () => {
    const source = {
      ...pen('sig', 10, 20),
      type: 'signature' as const,
      points: [
        [{ x: 10, y: 20, pressure: 0.5 }, { x: 14, y: 24, pressure: 0.5 }],
        [{ x: 20, y: 30, pressure: 0.5 }]
      ]
    };
    const next = offsetAnnotation(source, 5, -2);
    expect(next.box).toMatchObject({ x: 15, y: 18 });
    expect(next.points[0][1]).toMatchObject({ x: 19, y: 22 });
    expect(next.points[1][0]).toMatchObject({ x: 25, y: 28 });
    expect(source.box).toMatchObject({ x: 10, y: 20 });
    expect(source.points[0][1]).toMatchObject({ x: 14, y: 24 });
  });

  it('moves selected annotations to the front or back while preserving their order', () => {
    const annotations = [pen('a', 0, 0), pen('b', 10, 10), pen('c', 20, 20)];
    expect(moveAnnotationsInZOrder(annotations, ['a', 'c'], 'front').map(a => a.id)).toEqual(['b', 'a', 'c']);
    expect(moveAnnotationsInZOrder(annotations, ['b', 'c'], 'back').map(a => a.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('Line and arrow endpoint dragging', () => {
  const line = (rotation = 0): ShapeAnnotation => ({
    id: 'line',
    pageIndex: 0,
    layerId: 'default',
    type: 'line',
    points: [
      { x: 10, y: 10 },
      { x: 110, y: 60 }
    ],
    box: computePointsBoundingBox([
      { x: 10, y: 10 },
      { x: 110, y: 60 }
    ], 2),
    strokeColor: '#000',
    strokeWidth: 2,
    strokeStyle: 'solid',
    outline: true,
    opacity: 1,
    rotation,
    createdAt: 0,
    updatedAt: 0
  });

  it('reports endpoints and hit-tests them before box handles', () => {
    const ann = line();
    expect(getAnnotationEndpoints(ann)).toEqual([{ x: 10, y: 10 }, { x: 110, y: 60 }]);
    expect(getAnnotationEndpoints({ ...pen('p', 0, 0) } as any)).toBeNull();
    expect(selectionManager.hitTestSelection({ x: 11, y: 11 }, [ann], 1)).toBe('start');
    expect(selectionManager.hitTestSelection({ x: 109, y: 59 }, [ann], 1)).toBe('end');
    expect(selectionManager.hitTestSelection({ x: 60, y: 35 }, [ann], 1)).toBe('body');
    expect(selectionManager.hitTestSelection({ x: 11, y: 11 }, [{ ...ann, locked: true }], 1)).toBeNull();
  });

  it('moves only the dragged endpoint and recomputes the box', () => {
    const next = moveAnnotationEndpoint(line(), 'end', { x: 200, y: 20 });
    expect(next.points![0]).toEqual({ x: 10, y: 10 });
    expect(next.points![1]).toEqual({ x: 200, y: 20 });
    expect(next.box).toEqual(computePointsBoundingBox(next.points!, 2));
    expect(next.updatedAt).toBeGreaterThan(0);
  });

  it('bakes rotation into page points when an endpoint moves', () => {
    const rotated = line(Math.PI / 2);
    const center = boxCenter(rotated.box);
    const next = moveAnnotationEndpoint(rotated, 'start', { x: 5, y: 5 });
    expect(next.rotation).toBe(0);
    const expectedAnchor = rotatePoint(rotated.points![1], center, Math.PI / 2);
    expect(next.points![0]).toEqual({ x: 5, y: 5 });
    expect(next.points![1].x).toBeCloseTo(expectedAnchor.x, 8);
    expect(next.points![1].y).toBeCloseTo(expectedAnchor.y, 8);
  });

  it('returns the annotation untouched when the target equals the endpoint', () => {
    const ann = line();
    const next = moveAnnotationEndpoint(ann, 'start', { x: 10, y: 10 });
    expect(next).toBe(ann);
  });
});

describe('Vertex-based shape selection and corner dragging', () => {
  const poly = (): ShapeAnnotation => ({
    id: 'poly1',
    pageIndex: 0,
    layerId: 'default',
    type: 'polygon',
    points: [
      { x: 20, y: 20 },
      { x: 120, y: 30 },
      { x: 70, y: 110 }
    ],
    box: computePointsBoundingBox([
      { x: 20, y: 20 },
      { x: 120, y: 30 },
      { x: 70, y: 110 }
    ], 2),
    strokeColor: '#4f46e5',
    strokeWidth: 2,
    strokeStyle: 'solid',
    outline: true,
    opacity: 1,
    createdAt: 0,
    updatedAt: 0
  });

  const rect = (): ShapeAnnotation => ({
    id: 'rect1',
    pageIndex: 0,
    layerId: 'default',
    type: 'rectangle',
    box: { x: 40, y: 50, width: 100, height: 60 },
    strokeColor: '#4f46e5',
    strokeWidth: 2,
    strokeStyle: 'solid',
    outline: true,
    opacity: 1,
    createdAt: 0,
    updatedAt: 0
  });

  it('keeps visible controls aligned with hit targets at different rotations and zooms', () => {
    const ann = { ...rect(), rotation: Math.PI / 5 };
    for (const zoom of [0.25, 0.5, 1, 2.8, 6]) {
      const frame = selectionFrame(ann.box, zoom, ann);
      for (const grip of frame.grips) {
        const pagePt = rotatePoint(grip, boxCenter(ann.box), ann.rotation);
        expect(selectionManager.hitTestSelection(pagePt, [ann], zoom)).toBe(grip.id);
      }
      expect(selectionManager.hitTestSelection(boxCenter(ann.box), [ann], zoom)).toBe('body');
      if (zoom >= 1) expect(frame.metrics.boxHandleSize * zoom).toBeCloseTo(8.5);
    }
  });

  it('anchors the opposite corner and edge when resizing rotated rectangles', () => {
    const ann = { ...rect(), rotation: Math.PI / 3 };
    const corners = getAnnotationVertices(ann)!;
    const target = { x: corners[2].x + 20, y: corners[2].y + 30 };
    const resized = moveAnnotationVertex(ann, 2, target, true);
    const next = getAnnotationVertices(resized)!;
    expect(next[0].x).toBeCloseTo(corners[0].x);
    expect(next[0].y).toBeCloseTo(corners[0].y);
    expect(next[2].x).toBeCloseTo(target.x);
    expect(next[2].y).toBeCloseTo(target.y);
    const t = computeSelectionBoxTransform(ann.box, 'resize', 'e',
      { x: 140, y: 80 }, { x: 160, y: 80 }, false, ann.rotation);
    const wider = getAnnotationVertices(transformAnnotation(ann, t))!;
    for (const index of [0, 3]) {
      expect(wider[index].x).toBeCloseTo(corners[index].x);
      expect(wider[index].y).toBeCloseTo(corners[index].y);
    }
  });

  it('hit-tests polygon vertices directly and moves individual vertices', () => {
    const p = poly();
    expect(getAnnotationVertices(p)).toEqual([
      { x: 20, y: 20 },
      { x: 120, y: 30 },
      { x: 70, y: 110 }
    ]);
    expect(selectionManager.hitTestSelection({ x: 21, y: 21 }, [p], 1)).toBe('vertex:0');
    expect(selectionManager.hitTestSelection({ x: 119, y: 31 }, [p], 1)).toBe('vertex:1');
    expect(selectionManager.hitTestSelection({ x: 70, y: 109 }, [p], 1)).toBe('vertex:2');
    // Empty corner of bounding box outside the triangle should NOT hit body
    expect(selectionManager.hitTestSelection({ x: 22, y: 108 }, [p], 1)).toBeNull();
    // Inside the triangle hits body
    expect(selectionManager.hitTestSelection({ x: 70, y: 55 }, [p], 1)).toBe('body');

    const moved = moveAnnotationVertex(p, 2, { x: 85, y: 140 }) as ShapeAnnotation;
    expect(moved.points).toEqual([
      { x: 20, y: 20 },
      { x: 120, y: 30 },
      { x: 85, y: 140 }
    ]);
  });

  it('supports both free single-corner movement and 90-degree locked resizing on rectangles', () => {
    const r = rect();
    expect(selectionManager.hitTestSelection({ x: 41, y: 51 }, [r], 1)).toBe('vertex:0');
    expect(selectionManager.hitTestSelection({ x: 139, y: 109 }, [r], 1)).toBe('vertex:2');
    // Edge midpoints stay active for side resizing
    expect(selectionManager.hitTestSelection({ x: 90, y: 50 }, [r], 1)).toBe('n');
    expect(selectionManager.hitTestSelection({ x: 140, y: 80 }, [r], 1)).toBe('e');

    // Free corner drag converts rectangle to a 4-vertex polygon with only that corner moved
    const freeMoved = moveAnnotationVertex(r, 1, { x: 165, y: 35 }, false) as ShapeAnnotation;
    expect(freeMoved.type).toBe('polygon');
    expect(freeMoved.points).toEqual([
      { x: 40, y: 50 },
      { x: 165, y: 35 },
      { x: 140, y: 110 },
      { x: 40, y: 110 }
    ]);

    // 90-degree locked corner drag resizes the rectangle box
    const rectMoved = moveAnnotationVertex(r, 2, { x: 180, y: 130 }, true) as ShapeAnnotation;
    expect(rectMoved.type).toBe('rectangle');
    expect(rectMoved.box).toEqual({ x: 40, y: 50, width: 140, height: 80 });
  });
});


describe('Highlighter selection', () => {
  const mark: HighlighterAnnotation = {
    ...pen('mark', 10, 20, 140, 24), type: 'highlighter', blendMode: 'multiply',
    strokeWidth: 12, points: [{ x: 22, y: 32, pressure: 0.5 }, { x: 138, y: 32, pressure: 0.5 }]
  };

  it('keeps a thin highlight movable and only picks visible handles', () => {
    expect(selectionManager.hitTestSelection({ x: 80, y: 32 }, [mark], 0.5)).toBe('body');
    expect(selectionManager.hitTestSelection({ x: 150, y: 32 }, [mark], 1)).toBe('e');
    expect(selectionManager.hitTestSelection({ x: 80, y: 20 }, [mark], 1)).toBe('n');
    const frame = selectionFrame(mark.box, 0.5, mark);
    expect(frame.grips.map(g => g.id)).toEqual(['nw', 'ne', 'se', 'sw', 'rot']);
    expect(selectionManager.hitTestSelection({ x: 80, y: 20 }, [mark], 0.5)).not.toBe('n');
  });

  it('leaves the center of a small ink dot available to move at low zoom', () => {
    const dot = { ...mark, box: { x: 18, y: 28, width: 8, height: 8 }, points: [mark.points[0]] };
    const frame = selectionFrame(dot.box, 0.25, dot);
    expect(selectionManager.hitTestSelection(mark.points[0], [dot], 0.25)).toBe('body');
    for (const grip of frame.grips) {
      expect(selectionManager.hitTestSelection(grip, [dot], 0.25)).toBe(grip.id);
    }
  });

  it('extends a straight highlight along the text without increasing its thickness', () => {
    const t = { originX: 10, originY: 20, dx: 0, dy: 0, scaleX: 3, scaleY: 1 };
    expect(transformAnnotation(mark, t).strokeWidth).toBe(12);
    expect(transformAnnotation(mark, { ...t, scaleY: 2 }).strokeWidth).toBe(24);
  });

  it('selects native PDF quads in Z order while preserving gaps across lines', () => {
    const quad = (y: number) => [{ x: 0, y }, { x: 1, y }, { x: 0, y: y + 0.3 }, { x: 1, y: y + 0.3 }];
    const pdf = { ...mark, points: [], box: { x: 10, y: 20, width: 140, height: 60 }, quadPoints: [quad(0), quad(0.7)] };
    for (const y of [29, 50, 71]) {
      const hit = y !== 50;
      const point = { x: 45, y };
      expect(selectionManager.findAnnotationAtPoint(point, [pdf])).toBe(hit ? pdf : null);
      expect(selectionManager.hitTestSelection(point, [pdf])).toBe(hit ? 'body' : null);
      const area = { x: 41, y: y - 4, width: 8, height: 8 };
      const loop = [{ x: 41, y: y - 4 }, { x: 49, y: y - 4 }, { x: 49, y: y + 4 }, { x: 41, y: y + 4 }];
      expect(doesAnnotationCoverBox(pdf, area)).toBe(hit);
      expect(selectionManager.findAnnotationsInRect(area, [pdf])).toHaveLength(hit ? 1 : 0);
      expect(selectionManager.findAnnotationsInPolygon(loop, [pdf])).toHaveLength(hit ? 1 : 0);
      const rotated = { ...pdf, rotation: Math.PI / 2 };
      const p = rotatePoint(point, boxCenter(pdf.box), rotated.rotation);
      expect(selectionManager.findAnnotationAtPoint(p, [rotated])).toBe(hit ? rotated : null);
      expect(selectionManager.findAnnotationsInPolygon(
        loop.map(v => rotatePoint(v, boxCenter(pdf.box), rotated.rotation)), [rotated]
      )).toHaveLength(hit ? 1 : 0);
    }
  });
});
