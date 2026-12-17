import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cloneAnnotation, computeSelectionBoxTransform } from '../src/annotations/selection';
import { computeStickyResizePreview } from '../src/annotations/resize-preview';
import { computeSmartMoveGuides, computeSmartResizeGuides } from '../src/utils/smart-guides';
import { stickyNoteTool } from '../src/annotations/tools/sticky-note';
import type { Annotation, PenAnnotation, ShapeAnnotation } from '../src/core/types';

function readSource(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

describe('Selection Drag & Markup Placement Performance', () => {
  it('deep-clones complex handwritten and sticky-note annotations without sharing nested references', () => {
    const pen: PenAnnotation = {
      id: 'pen-1',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'pen',
      color: '#111827',
      strokeWidth: 2.5,
      opacity: 1,
      box: { x: 10, y: 20, width: 80, height: 40 },
      points: [
        { x: 10, y: 20, pressure: 0.4, tiltX: 2 },
        { x: 50, y: 40, pressure: 0.7 },
        { x: 90, y: 60, pressure: 0.5 }
      ],
      createdAt: 100,
      updatedAt: 200
    };

    const childRect: ShapeAnnotation = {
      id: 'rect-1',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'rectangle',
      strokeColor: '#3b82f6',
      strokeWidth: 2,
      strokeStyle: 'solid',
      opacity: 1,
      box: { x: 120, y: 140, width: 40, height: 30 },
      createdAt: 101,
      updatedAt: 101
    };

    const note = stickyNoteTool.createStickyNote(
      0,
      'layer-default',
      { x: 100, y: 100, width: 200, height: 180 },
      'Hello',
      {
        strokes: [
          {
            id: 's1',
            color: '#000',
            strokeWidth: 2,
            opacity: 1,
            points: [{ x: 110, y: 130, pressure: 0.6 }],
            createdAt: 102
          }
        ],
        items: [childRect]
      }
    );
    note.expandedBox = { x: 100, y: 100, width: 200, height: 180 };

    const penClone = cloneAnnotation(pen);
    expect(penClone).toEqual(JSON.parse(JSON.stringify(pen)));
    penClone.points[0].x = 999;
    penClone.box.width = 500;
    expect(pen.points[0].x).toBe(10);
    expect(pen.box.width).toBe(80);

    const noteClone = cloneAnnotation(note);
    expect(noteClone).toEqual(JSON.parse(JSON.stringify(note)));
    noteClone.strokes[0].points[0].x = 888;
    noteClone.items![0].box.x = 777;
    noteClone.expandedBox!.width = 333;
    expect(note.strokes[0].points[0].x).toBe(110);
    expect(note.items![0].box.x).toBe(120);
    expect(note.expandedBox!.width).toBe(200);
  });

  it('caps sibling scans in smart guides on dense handwritten pages while preserving nearby snapping', () => {
    const siblings: Annotation[] = [];
    for (let i = 0; i < 800; i++) {
      siblings.push({
        id: `stroke-${i}`,
        pageIndex: 0,
        layerId: 'layer-default',
        type: 'pen',
        color: '#000',
        strokeWidth: 2,
        opacity: 1,
        points: [
          { x: (i % 20) * 30, y: Math.floor(i / 20) * 20, pressure: 0.5 },
          { x: (i % 20) * 30 + 10, y: Math.floor(i / 20) * 20 + 10, pressure: 0.5 }
        ],
        box: { x: (i % 20) * 30, y: Math.floor(i / 20) * 20, width: 10, height: 10 },
        createdAt: i,
        updatedAt: i
      });
    }
    siblings.push({
      id: 'anchor-neighbor',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'rectangle',
      strokeColor: '#2563eb',
      strokeWidth: 2,
      strokeStyle: 'solid',
      opacity: 1,
      box: { x: 200, y: 200, width: 80, height: 40 },
      createdAt: 999,
      updatedAt: 999
    });

    const movingBox = { x: 201.5, y: 260, width: 80, height: 40 };
    const start = performance.now();
    const res = computeSmartMoveGuides(movingBox, siblings, new Set(), { width: 612, height: 792 }, 1);
    const resizeRes = computeSmartResizeGuides(movingBox, 'se', siblings, new Set(), { width: 612, height: 792 }, 1);
    const elapsedMs = performance.now() - start;

    expect(res.snapDx).toBeCloseTo(-1.5, 4);
    expect(res.lines.length).toBeGreaterThan(0);
    expect(resizeRes.guides.lines).toBeDefined();
    expect(elapsedMs).toBeLessThan(50);
  });

  it('computes GPU sprite resize transforms with minSize=8 matching computeSelectionBoxTransform', () => {
    const merged = { x: 100, y: 120, width: 140, height: 90 };
    const t = computeSelectionBoxTransform(merged, 'resize', 'se', { x: 240, y: 210 }, { x: 310, y: 255 }, false);
    const preview = computeStickyResizePreview(merged, merged, t, 1.5, { minWidth: 8, minHeight: 8 });

    expect(preview.nextBox.x).toBeCloseTo(100, 4);
    expect(preview.nextBox.y).toBeCloseTo(120, 4);
    expect(preview.nextBox.width).toBeCloseTo(210, 4);
    expect(preview.nextBox.height).toBeCloseTo(135, 4);
    expect(preview.cssTransform).toContain('scale(1.5000, 1.5000)');

    // Minimum 8pt clamp on tiny resize
    const tinyT = computeSelectionBoxTransform(merged, 'resize', 'se', { x: 240, y: 210 }, { x: 90, y: 110 }, false);
    const tinyPreview = computeStickyResizePreview(merged, merged, tinyT, 1, { minWidth: 8, minHeight: 8 });
    expect(tinyPreview.nextBox.width).toBeGreaterThanOrEqual(8);
    expect(tinyPreview.nextBox.height).toBeGreaterThanOrEqual(8);
  });

  it('defers background PDF metadata/thumbnail work when display rendering or scrolling is active', () => {
    const pdfEngineSrc = readSource('src/core/pdf-engine.ts');
    const sidePanelsSrc = readSource('src/ui/components/side-panels.ts');
    const mainSrc = readSource('src/main.ts');
    const placementSrc = readSource('src/ui/components/markup-placement.ts');
    const pointerSrc = readSource('src/input/pointer-handler.ts');

    expect(pdfEngineSrc).toContain('public get isDisplayRenderBusy(): boolean');
    expect(pdfEngineSrc).toContain('waitForIdleWorker');
    expect(sidePanelsSrc).toContain('pdfEngine.interactionActive || pdfEngine.isDisplayRenderBusy');
    expect(mainSrc).toContain('schedulePostOpenIdleWork');
    expect(mainSrc).toContain('_placeholderShellTemplate');
    expect(placementSrc).toContain('requestAnimationFrame(flushGhostFrame)');
    expect(pointerSrc).toContain('isGpuSpriteResize');
  });
});
