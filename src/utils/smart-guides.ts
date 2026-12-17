/**
 * Smart Object Guidelines & Multi-Selection Alignment Engine
 *
 * Designed to stay clean and restrained: emits at most 1 vertical alignment line,
 * 1 horizontal alignment line, and 1 equal-spacing dimension callout at a time so
 * the canvas never fills with noisy intersecting lines.
 */

import type { Annotation, BoundingBox } from '../core/types';
import {
  DEFAULT_GUIDES_SETTINGS,
  resolveSmartSnapConfig,
  type GuidesSettings,
} from '../core/guides-config';

export type SmartGuideKind = 'page' | 'edge' | 'center' | 'spacing';

export interface SmartGuideLine {
  orientation: 'vertical' | 'horizontal';
  /** Coordinate along the perpendicular axis (x for vertical, y for horizontal) in page points. */
  position: number;
  /** Start and end extent along the line's axis in page points. */
  start: number;
  end: number;
  kind: SmartGuideKind;
}

export interface SmartSpacingGuide {
  orientation: 'horizontal' | 'vertical';
  /** Each segment represents one equal gap span between neighboring boxes. */
  segments: Array<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }>;
  gapPt: number;
}

export interface SmartGuidesResult {
  /** Snapped delta to apply to the moving box (0,0 when snap is disabled or bypassed). */
  snapDx: number;
  snapDy: number;
  lines: SmartGuideLine[];
  spacing: SmartSpacingGuide[];
}

export function emptySmartGuides(): SmartGuidesResult {
  return { snapDx: 0, snapDy: 0, lines: [], spacing: [] };
}

interface AxisCandidate {
  targetCoord: number;
  delta: number;
  absDelta: number;
  kind: 'page' | 'edge' | 'center';
  spanStart: number;
  spanEnd: number;
  priority: number; // Lower is preferred on ties
}

const PAGE_MARGIN_PT = 36; // Standard 0.5in margin

function isVisibleSibling(ann: Annotation, excludeIds: Set<string>): boolean {
  if (excludeIds.has(ann.id)) return false;
  if (!ann.box || !Number.isFinite(ann.box.x) || !Number.isFinite(ann.box.y)) return false;
  if (ann.box.width < 1 && ann.box.height < 1) return false;
  return true;
}

const MAX_SMART_GUIDE_SIBLINGS = 60;

function collectClosestSiblingBoxes(
  movingBox: BoundingBox,
  siblings: readonly Annotation[],
  excludeIds: Set<string>,
  maxCount: number = MAX_SMART_GUIDE_SIBLINGS
): BoundingBox[] {
  const candidates: BoundingBox[] = [];
  for (let i = 0; i < siblings.length; i++) {
    if (isVisibleSibling(siblings[i], excludeIds)) {
      candidates.push(siblings[i].box);
    }
  }
  if (candidates.length <= maxCount) return candidates;

  const mCx = movingBox.x + movingBox.width * 0.5;
  const mCy = movingBox.y + movingBox.height * 0.5;
  return candidates
    .map((box) => {
      const dx = box.x + box.width * 0.5 - mCx;
      const dy = box.y + box.height * 0.5 - mCy;
      return { box, distSq: dx * dx + dy * dy };
    })
    .sort((a, b) => a.distSq - b.distSq)
    .slice(0, maxCount)
    .map((item) => item.box);
}

/**
 * Computes restrained Smart Guidelines and magnetic snap offsets while moving a box.
 */
export function computeSmartMoveGuides(
  movingBox: BoundingBox,
  siblings: readonly Annotation[],
  excludeIds: Set<string>,
  pageSize: { width: number; height: number },
  zoom: number,
  guidesConfig: GuidesSettings = DEFAULT_GUIDES_SETTINGS,
  bypassSnap: boolean = false
): SmartGuidesResult {
  if (!guidesConfig.enabled || bypassSnap) {
    return emptySmartGuides();
  }

  const anyEnabled =
    guidesConfig.smartPageCenter ||
    guidesConfig.smartObjectEdges ||
    guidesConfig.smartObjectCenters ||
    guidesConfig.smartEqualSpacing;
  if (!anyEnabled) {
    return emptySmartGuides();
  }

  const safeZoom = Math.max(0.15, zoom || 1);
  const { thresholdPx, applySnap } = resolveSmartSnapConfig(guidesConfig.smartSnapStrength);
  const thresholdPt = thresholdPx / safeZoom;

  const mLeft = movingBox.x;
  const mRight = movingBox.x + movingBox.width;
  const mCx = movingBox.x + movingBox.width / 2;
  const mTop = movingBox.y;
  const mBottom = movingBox.y + movingBox.height;
  const mCy = movingBox.y + movingBox.height / 2;

  const xCandidates: AxisCandidate[] = [];
  const yCandidates: AxisCandidate[] = [];

  const considerX = (
    targetCoord: number,
    movingCoord: number,
    kind: 'page' | 'edge' | 'center',
    spanStart: number,
    spanEnd: number,
    priority: number
  ) => {
    const delta = targetCoord - movingCoord;
    const absDelta = Math.abs(delta);
    if (absDelta <= thresholdPt) {
      xCandidates.push({ targetCoord, delta, absDelta, kind, spanStart, spanEnd, priority });
    }
  };

  const considerY = (
    targetCoord: number,
    movingCoord: number,
    kind: 'page' | 'edge' | 'center',
    spanStart: number,
    spanEnd: number,
    priority: number
  ) => {
    const delta = targetCoord - movingCoord;
    const absDelta = Math.abs(delta);
    if (absDelta <= thresholdPt) {
      yCandidates.push({ targetCoord, delta, absDelta, kind, spanStart, spanEnd, priority });
    }
  };

  // 1. Page center & standard margins
  if (guidesConfig.smartPageCenter && pageSize.width > 0 && pageSize.height > 0) {
    const pageCx = pageSize.width / 2;
    const pageCy = pageSize.height / 2;
    considerX(pageCx, mCx, 'page', 0, pageSize.height, 0);
    considerY(pageCy, mCy, 'page', 0, pageSize.width, 0);

    if (pageSize.width > PAGE_MARGIN_PT * 3) {
      considerX(PAGE_MARGIN_PT, mLeft, 'page', 0, pageSize.height, 2);
      considerX(pageSize.width - PAGE_MARGIN_PT, mRight, 'page', 0, pageSize.height, 2);
    }
    if (pageSize.height > PAGE_MARGIN_PT * 3) {
      considerY(PAGE_MARGIN_PT, mTop, 'page', 0, pageSize.width, 2);
      considerY(pageSize.height - PAGE_MARGIN_PT, mBottom, 'page', 0, pageSize.width, 2);
    }
  }

  const validSiblings = collectClosestSiblingBoxes(movingBox, siblings, excludeIds);

  // 2. Sibling edge & center alignment
  if (guidesConfig.smartObjectEdges || guidesConfig.smartObjectCenters) {
    for (let i = 0; i < validSiblings.length; i++) {
      const b = validSiblings[i];
      const bLeft = b.x;
      const bRight = b.x + b.width;
      const bCx = b.x + b.width / 2;
      const bTop = b.y;
      const bBottom = b.y + b.height;
      const bCy = b.y + b.height / 2;

      const ySpanStart = Math.min(mTop, bTop);
      const ySpanEnd = Math.max(mBottom, bBottom);
      const xSpanStart = Math.min(mLeft, bLeft);
      const xSpanEnd = Math.max(mRight, bRight);

      if (guidesConfig.smartObjectCenters) {
        considerX(bCx, mCx, 'center', ySpanStart, ySpanEnd, 1);
        considerY(bCy, mCy, 'center', xSpanStart, xSpanEnd, 1);
      }

      if (guidesConfig.smartObjectEdges) {
        considerX(bLeft, mLeft, 'edge', ySpanStart, ySpanEnd, 1);
        considerX(bRight, mRight, 'edge', ySpanStart, ySpanEnd, 1);
        considerX(bRight, mLeft, 'edge', ySpanStart, ySpanEnd, 2);
        considerX(bLeft, mRight, 'edge', ySpanStart, ySpanEnd, 2);

        considerY(bTop, mTop, 'edge', xSpanStart, xSpanEnd, 1);
        considerY(bBottom, mBottom, 'edge', xSpanStart, xSpanEnd, 1);
        considerY(bBottom, mTop, 'edge', xSpanStart, xSpanEnd, 2);
        considerY(bTop, mBottom, 'edge', xSpanStart, xSpanEnd, 2);
      }
    }
  }

  const pickBest = (list: AxisCandidate[]): AxisCandidate | null => {
    if (list.length === 0) return null;
    let best = list[0];
    for (let i = 1; i < list.length; i++) {
      const c = list[i];
      if (c.absDelta < best.absDelta - 0.35 || (Math.abs(c.absDelta - best.absDelta) <= 0.35 && c.priority < best.priority)) {
        best = c;
      }
    }
    return best;
  };

  const bestX = pickBest(xCandidates);
  const bestY = pickBest(yCandidates);

  let snapDx = bestX && applySnap ? bestX.delta : 0;
  let snapDy = bestY && applySnap ? bestY.delta : 0;

  const lines: SmartGuideLine[] = [];
  if (bestX) {
    lines.push({
      orientation: 'vertical',
      position: bestX.targetCoord,
      start: bestX.spanStart,
      end: bestX.spanEnd,
      kind: bestX.kind,
    });
  }
  if (bestY) {
    lines.push({
      orientation: 'horizontal',
      position: bestY.targetCoord,
      start: bestY.spanStart,
      end: bestY.spanEnd,
      kind: bestY.kind,
    });
  }

  // 3. Equal Spacing (at most 1 crisp callout, only if horizontal or vertical axis isn't already busy)
  const spacing: SmartSpacingGuide[] = [];
  if (guidesConfig.smartEqualSpacing && validSiblings.length >= 2) {
    const snappedBox: BoundingBox = {
      x: movingBox.x + snapDx,
      y: movingBox.y + snapDy,
      width: movingBox.width,
      height: movingBox.height,
    };

    // Check horizontal midpoint equal-spacing (object centered between a left and right neighbor)
    const hSpace = findHorizontalEqualSpacing(snappedBox, validSiblings, thresholdPt, !bestX);
    if (hSpace) {
      if (!bestX && applySnap) snapDx += hSpace.delta;
      spacing.push(hSpace.guide);
    } else {
      const vSpace = findVerticalEqualSpacing(snappedBox, validSiblings, thresholdPt, !bestY);
      if (vSpace) {
        if (!bestY && applySnap) snapDy += vSpace.delta;
        spacing.push(vSpace.guide);
      }
    }
  }

  return { snapDx, snapDy, lines, spacing };
}

function boxesOverlapY(a: BoundingBox, b: BoundingBox): boolean {
  return Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y) - 8;
}

function boxesOverlapX(a: BoundingBox, b: BoundingBox): boolean {
  return Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) - 8;
}

function findHorizontalEqualSpacing(
  moving: BoundingBox,
  siblings: readonly BoundingBox[],
  thresholdPt: number,
  allowSnap: boolean
): { delta: number; guide: SmartSpacingGuide } | null {
  const row = siblings.filter((b) => boxesOverlapY(moving, b));
  if (row.length < 2) return null;

  const leftNeighbors = row.filter((b) => b.x + b.width <= moving.x + thresholdPt).sort((a, b) => (b.x + b.width) - (a.x + a.width));
  const rightNeighbors = row.filter((b) => b.x >= moving.x + moving.width - thresholdPt).sort((a, b) => a.x - b.x);

  // Case A: Moving box sits cleanly between a left and right neighbor
  if (leftNeighbors.length > 0 && rightNeighbors.length > 0) {
    const L = leftNeighbors[0];
    const R = rightNeighbors[0];
    const totalFree = R.x - (L.x + L.width) - moving.width;
    if (totalFree >= 6) {
      const targetGap = totalFree / 2;
      const targetX = L.x + L.width + targetGap;
      const delta = targetX - moving.x;
      if (Math.abs(delta) <= thresholdPt) {
        const mx = allowSnap ? targetX : moving.x;
        const midY = moving.y + moving.height / 2;
        return {
          delta,
          guide: {
            orientation: 'horizontal',
            gapPt: Math.round(targetGap),
            segments: [
              { x1: L.x + L.width, y1: midY, x2: mx, y2: midY },
              { x1: mx + moving.width, y1: midY, x2: R.x, y2: midY },
            ],
          },
        };
      }
    }
  }

  // Case B: Moving box sits to the right of two consecutive neighbors with matching gap
  if (leftNeighbors.length >= 2) {
    const L1 = leftNeighbors[0];
    const L2 = leftNeighbors[1];
    const refGap = L1.x - (L2.x + L2.width);
    if (refGap >= 4) {
      const targetX = L1.x + L1.width + refGap;
      const delta = targetX - moving.x;
      if (Math.abs(delta) <= thresholdPt) {
        const mx = allowSnap ? targetX : moving.x;
        const midY = moving.y + moving.height / 2;
        return {
          delta,
          guide: {
            orientation: 'horizontal',
            gapPt: Math.round(refGap),
            segments: [
              { x1: L2.x + L2.width, y1: midY, x2: L1.x, y2: midY },
              { x1: L1.x + L1.width, y1: midY, x2: mx, y2: midY },
            ],
          },
        };
      }
    }
  }

  return null;
}

function findVerticalEqualSpacing(
  moving: BoundingBox,
  siblings: readonly BoundingBox[],
  thresholdPt: number,
  allowSnap: boolean
): { delta: number; guide: SmartSpacingGuide } | null {
  const col = siblings.filter((b) => boxesOverlapX(moving, b));
  if (col.length < 2) return null;

  const topNeighbors = col.filter((b) => b.y + b.height <= moving.y + thresholdPt).sort((a, b) => (b.y + b.height) - (a.y + a.height));
  const bottomNeighbors = col.filter((b) => b.y >= moving.y + moving.height - thresholdPt).sort((a, b) => a.y - b.y);

  if (topNeighbors.length > 0 && bottomNeighbors.length > 0) {
    const T = topNeighbors[0];
    const B = bottomNeighbors[0];
    const totalFree = B.y - (T.y + T.height) - moving.height;
    if (totalFree >= 6) {
      const targetGap = totalFree / 2;
      const targetY = T.y + T.height + targetGap;
      const delta = targetY - moving.y;
      if (Math.abs(delta) <= thresholdPt) {
        const my = allowSnap ? targetY : moving.y;
        const midX = moving.x + moving.width / 2;
        return {
          delta,
          guide: {
            orientation: 'vertical',
            gapPt: Math.round(targetGap),
            segments: [
              { x1: midX, y1: T.y + T.height, x2: midX, y2: my },
              { x1: midX, y1: my + moving.height, x2: midX, y2: B.y },
            ],
          },
        };
      }
    }
  }

  if (topNeighbors.length >= 2) {
    const T1 = topNeighbors[0];
    const T2 = topNeighbors[1];
    const refGap = T1.y - (T2.y + T2.height);
    if (refGap >= 4) {
      const targetY = T1.y + T1.height + refGap;
      const delta = targetY - moving.y;
      if (Math.abs(delta) <= thresholdPt) {
        const my = allowSnap ? targetY : moving.y;
        const midX = moving.x + moving.width / 2;
        return {
          delta,
          guide: {
            orientation: 'vertical',
            gapPt: Math.round(refGap),
            segments: [
              { x1: midX, y1: T2.y + T2.height, x2: midX, y2: T1.y },
              { x1: midX, y1: T1.y + T1.height, x2: midX, y2: my },
            ],
          },
        };
      }
    }
  }

  return null;
}

/**
 * Computes restrained Smart Guidelines while resizing one edge/corner of an annotation box.
 */
export function computeSmartResizeGuides(
  resizedBox: BoundingBox,
  handle: string,
  siblings: readonly Annotation[],
  excludeIds: Set<string>,
  pageSize: { width: number; height: number },
  zoom: number,
  guidesConfig: GuidesSettings = DEFAULT_GUIDES_SETTINGS,
  bypassSnap: boolean = false
): { box: BoundingBox; guides: SmartGuidesResult } {
  if (!guidesConfig.enabled || bypassSnap || (!guidesConfig.smartPageCenter && !guidesConfig.smartObjectEdges && !guidesConfig.smartObjectCenters)) {
    return { box: resizedBox, guides: emptySmartGuides() };
  }

  const safeZoom = Math.max(0.15, zoom || 1);
  const { thresholdPx, applySnap } = resolveSmartSnapConfig(guidesConfig.smartSnapStrength);
  const thresholdPt = thresholdPx / safeZoom;

  const movesLeft = handle.includes('w');
  const movesRight = handle.includes('e');
  const movesTop = handle.includes('n');
  const movesBottom = handle.includes('s');

  const box = { ...resizedBox };
  const lines: SmartGuideLine[] = [];

  const validSiblings = collectClosestSiblingBoxes(resizedBox, siblings, excludeIds);

  // Horizontal edge snap (left or right)
  if (movesLeft || movesRight) {
    const activeCoord = movesLeft ? box.x : box.x + box.width;
    let best: { target: number; dist: number; kind: 'page' | 'edge'; start: number; end: number } | null = null;

    const testX = (target: number, kind: 'page' | 'edge', start: number, end: number) => {
      const dist = Math.abs(target - activeCoord);
      if (dist <= thresholdPt && (!best || dist < best.dist)) {
        best = { target, dist, kind, start, end };
      }
    };

    if (guidesConfig.smartPageCenter && pageSize.width > 0) {
      testX(pageSize.width / 2, 'page', 0, pageSize.height);
      if (pageSize.width > PAGE_MARGIN_PT * 3) {
        testX(PAGE_MARGIN_PT, 'page', 0, pageSize.height);
        testX(pageSize.width - PAGE_MARGIN_PT, 'page', 0, pageSize.height);
      }
    }
    if (guidesConfig.smartObjectEdges) {
      for (const b of validSiblings) {
        const s = Math.min(box.y, b.y);
        const e = Math.max(box.y + box.height, b.y + b.height);
        testX(b.x, 'edge', s, e);
        testX(b.x + b.width, 'edge', s, e);
      }
    }

    if (best) {
      const bHit = best as { target: number; dist: number; kind: 'page' | 'edge'; start: number; end: number };
      if (applySnap) {
        if (movesLeft) {
          const right = box.x + box.width;
          if (right - bHit.target >= 8) {
            box.x = bHit.target;
            box.width = right - bHit.target;
          }
        } else if (movesRight) {
          if (bHit.target - box.x >= 8) {
            box.width = bHit.target - box.x;
          }
        }
      }
      lines.push({
        orientation: 'vertical',
        position: bHit.target,
        start: bHit.start,
        end: bHit.end,
        kind: bHit.kind,
      });
    }
  }

  // Vertical edge snap (top or bottom)
  if (movesTop || movesBottom) {
    const activeCoord = movesTop ? box.y : box.y + box.height;
    let best: { target: number; dist: number; kind: 'page' | 'edge'; start: number; end: number } | null = null;

    const testY = (target: number, kind: 'page' | 'edge', start: number, end: number) => {
      const dist = Math.abs(target - activeCoord);
      if (dist <= thresholdPt && (!best || dist < best.dist)) {
        best = { target, dist, kind, start, end };
      }
    };

    if (guidesConfig.smartPageCenter && pageSize.height > 0) {
      testY(pageSize.height / 2, 'page', 0, pageSize.width);
      if (pageSize.height > PAGE_MARGIN_PT * 3) {
        testY(PAGE_MARGIN_PT, 'page', 0, pageSize.width);
        testY(pageSize.height - PAGE_MARGIN_PT, 'page', 0, pageSize.width);
      }
    }
    if (guidesConfig.smartObjectEdges) {
      for (const b of validSiblings) {
        const s = Math.min(box.x, b.x);
        const e = Math.max(box.x + box.width, b.x + b.width);
        testY(b.y, 'edge', s, e);
        testY(b.y + b.height, 'edge', s, e);
      }
    }

    if (best) {
      const bHit = best as { target: number; dist: number; kind: 'page' | 'edge'; start: number; end: number };
      if (applySnap) {
        if (movesTop) {
          const bottom = box.y + box.height;
          if (bottom - bHit.target >= 8) {
            box.y = bHit.target;
            box.height = bottom - bHit.target;
          }
        } else if (movesBottom) {
          if (bHit.target - box.y >= 8) {
            box.height = bHit.target - box.y;
          }
        }
      }
      lines.push({
        orientation: 'horizontal',
        position: bHit.target,
        start: bHit.start,
        end: bHit.end,
        kind: bHit.kind,
      });
    }
  }

  return {
    box,
    guides: { snapDx: 0, snapDy: 0, lines, spacing: [] },
  };
}

/**
 * Renders restrained, screen-constant Smart Guidelines onto a scratchpad/overlay canvas.
 */
export function renderSmartGuides(
  ctx: CanvasRenderingContext2D,
  guides: SmartGuidesResult | null | undefined,
  renderScale: number,
  zoom: number
): void {
  if (!guides || (guides.lines.length === 0 && guides.spacing.length === 0)) return;

  const safeZoom = Math.max(0.1, zoom || 1);
  const invZoom = 1 / safeZoom;

  ctx.save();
  ctx.scale(renderScale, renderScale);
  ctx.lineCap = 'round';

  // 1. Alignment lines (pink/rose for object alignment, subtle indigo for page guides)
  for (const line of guides.lines) {
    const color = line.kind === 'page' ? '#6366f1' : '#ec4899';
    const x1 = line.orientation === 'vertical' ? line.position : line.start;
    const y1 = line.orientation === 'vertical' ? line.start : line.position;
    const x2 = line.orientation === 'vertical' ? line.position : line.end;
    const y2 = line.orientation === 'vertical' ? line.end : line.position;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    if (line.kind === 'page') {
      ctx.setLineDash([4.5 * invZoom, 3.5 * invZoom]);
    } else {
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.lineWidth = 2.1 * invZoom;
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.05 * invZoom;
    ctx.globalAlpha = 0.9;
    ctx.stroke();

    // Small crisp end-ticks for object alignment lines
    if (line.kind !== 'page') {
      const tick = 3 * invZoom;
      ctx.setLineDash([]);
      ctx.beginPath();
      if (line.orientation === 'vertical') {
        ctx.moveTo(x1 - tick, y1);
        ctx.lineTo(x1 + tick, y1);
        ctx.moveTo(x2 - tick, y2);
        ctx.lineTo(x2 + tick, y2);
      } else {
        ctx.moveTo(x1, y1 - tick);
        ctx.lineTo(x1, y1 + tick);
        ctx.moveTo(x2, y2 - tick);
        ctx.lineTo(x2, y2 + tick);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Equal-spacing segments + compact gap badge
  for (const sp of guides.spacing) {
    const color = '#f43f5e';
    const cap = 4 * invZoom;

    ctx.save();
    ctx.setLineDash([]);
    for (const seg of sp.segments) {
      ctx.beginPath();
      ctx.moveTo(seg.x1, seg.y1);
      ctx.lineTo(seg.x2, seg.y2);
      if (sp.orientation === 'horizontal') {
        ctx.moveTo(seg.x1, seg.y1 - cap);
        ctx.lineTo(seg.x1, seg.y1 + cap);
        ctx.moveTo(seg.x2, seg.y2 - cap);
        ctx.lineTo(seg.x2, seg.y2 + cap);
      } else {
        ctx.moveTo(seg.x1 - cap, seg.y1);
        ctx.lineTo(seg.x1 + cap, seg.y1);
        ctx.moveTo(seg.x2 - cap, seg.y2);
        ctx.lineTo(seg.x2 + cap, seg.y2);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.lineWidth = 2.2 * invZoom;
      ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.15 * invZoom;
      ctx.stroke();

      // Compact gap label in center of each segment
      const label = `${sp.gapPt}`;
      const mx = (seg.x1 + seg.x2) / 2;
      const my = (seg.y1 + seg.y2) / 2;
      const fontSize = 9.5 * invZoom;
      ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
      const tw = ctx.measureText(label).width;
      const padX = 4 * invZoom;
      const padY = 2.5 * invZoom;
      const bw = tw + padX * 2;
      const bh = fontSize + padY * 2;
      const bx = mx - bw / 2;
      const by = my - bh / 2;
      const r = 3 * invZoom;

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, r);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, mx, my + 0.4 * invZoom);
    }
    ctx.restore();
  }

  ctx.restore();
}

export type MultiAlignAction =
  | 'left'
  | 'center-x'
  | 'right'
  | 'top'
  | 'center-y'
  | 'bottom'
  | 'distribute-x'
  | 'distribute-y';

/**
 * Computes per-annotation `(dx, dy)` translation offsets for multi-selection align & distribute.
 */
export function computeMultiAlignDeltas(
  annotations: readonly Annotation[],
  action: MultiAlignAction
): Map<string, { dx: number; dy: number }> {
  const deltas = new Map<string, { dx: number; dy: number }>();
  if (annotations.length < 2) return deltas;

  const minX = Math.min(...annotations.map((a) => a.box.x));
  const maxX = Math.max(...annotations.map((a) => a.box.x + a.box.width));
  const minY = Math.min(...annotations.map((a) => a.box.y));
  const maxY = Math.max(...annotations.map((a) => a.box.y + a.box.height));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  if (action === 'distribute-x') {
    if (annotations.length < 3) return deltas;
    const sorted = [...annotations].sort((a, b) => a.box.x - b.box.x);
    const totalW = sorted.reduce((acc, a) => acc + a.box.width, 0);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const span = last.box.x + last.box.width - first.box.x;
    const gap = (span - totalW) / (sorted.length - 1);
    let cursor = first.box.x;
    for (const ann of sorted) {
      const dx = cursor - ann.box.x;
      if (Math.abs(dx) > 0.01) deltas.set(ann.id, { dx, dy: 0 });
      cursor += ann.box.width + gap;
    }
    return deltas;
  }

  if (action === 'distribute-y') {
    if (annotations.length < 3) return deltas;
    const sorted = [...annotations].sort((a, b) => a.box.y - b.box.y);
    const totalH = sorted.reduce((acc, a) => acc + a.box.height, 0);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const span = last.box.y + last.box.height - first.box.y;
    const gap = (span - totalH) / (sorted.length - 1);
    let cursor = first.box.y;
    for (const ann of sorted) {
      const dy = cursor - ann.box.y;
      if (Math.abs(dy) > 0.01) deltas.set(ann.id, { dx: 0, dy });
      cursor += ann.box.height + gap;
    }
    return deltas;
  }

  for (const ann of annotations) {
    let dx = 0;
    let dy = 0;
    switch (action) {
      case 'left':
        dx = minX - ann.box.x;
        break;
      case 'center-x':
        dx = midX - (ann.box.x + ann.box.width / 2);
        break;
      case 'right':
        dx = maxX - (ann.box.x + ann.box.width);
        break;
      case 'top':
        dy = minY - ann.box.y;
        break;
      case 'center-y':
        dy = midY - (ann.box.y + ann.box.height / 2);
        break;
      case 'bottom':
        dy = maxY - (ann.box.y + ann.box.height);
        break;
    }
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
      deltas.set(ann.id, { dx, dy });
    }
  }
  return deltas;
}
