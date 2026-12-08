/**
 * Pure Toolbar Positioning & Magnetic Edge Snap Geometry
 * Determines whether a dragged toolbar should snap into one of the four defined
 * viewport edge docks ('top' | 'bottom' | 'left' | 'right') or remain freely
 * floating at clamped (x, y) coordinates inside the workspace.
 */

import type { ToolbarDock, ToolbarFloatPos } from '../core/types';

export type ToolbarSnapEdge = 'top' | 'bottom' | 'left' | 'right';

export interface ToolbarDropTarget {
  edge: ToolbarSnapEdge;
  /** True = Integrated Full-Edge Bar; false = Floating Capsule docked to that edge. */
  edgeBar: boolean;
}

export const ALL_TOOLBAR_DROP_TARGETS: readonly ToolbarDropTarget[] = [
  { edge: 'top', edgeBar: true },
  { edge: 'top', edgeBar: false },
  { edge: 'bottom', edgeBar: true },
  { edge: 'bottom', edgeBar: false },
  { edge: 'left', edgeBar: true },
  { edge: 'left', edgeBar: false },
  { edge: 'right', edgeBar: true },
  { edge: 'right', edgeBar: false },
] as const;

export const TOOLBAR_DRAG_THRESHOLD_PX = 5;
export const TOOLBAR_SNAP_EDGE_PX = 54;
export const TOOLBAR_EDGE_BAR_BAND_PX = 40;
export const TOOLBAR_CAPSULE_BAND_PX = 104;
export const TOOLBAR_HEADER_CLEARANCE_PX = 56;
export const TOOLBAR_VIEWPORT_MARGIN_PX = 12;

/** True only when the toolbar is snapped to one of the four viewport edges (never when free-floating). */
export function isToolbarEdgeDocked(dock: ToolbarDock): dock is ToolbarSnapEdge {
  return dock === 'top' || dock === 'bottom' || dock === 'left' || dock === 'right';
}

/** True only when both docked to an edge AND full-edge integrated bar mode is enabled. */
export function isToolbarEdgeBarActive(dock: ToolbarDock, edgeBar?: boolean): boolean {
  return Boolean(edgeBar) && isToolbarEdgeDocked(dock);
}

/**
 * Resolves the persisted toolbar state after a drag drop:
 * - Dropping on an edge target docks to that edge with the chosen presentation
 *   (`edgeBar = false` floating capsule by default, or `true` for integrated full-edge bar).
 * - Dropping in open workspace sets free-floating mode and clears `toolbarEdgeBar`.
 */
export function resolveToolbarStateAfterDrag(
  snapEdge: ToolbarSnapEdge | null,
  clampedFloat: ToolbarFloatPos,
  edgeBar: boolean = false
): { toolbarDock: ToolbarDock; toolbarEdgeBar: boolean; toolbarFloatPos?: ToolbarFloatPos } {
  if (snapEdge) {
    return {
      toolbarDock: snapEdge,
      toolbarEdgeBar: Boolean(edgeBar),
      toolbarFloatPos: undefined
    };
  }
  return {
    toolbarDock: 'float',
    toolbarEdgeBar: false,
    toolbarFloatPos: clampedFloat
  };
}

/**
 * Resolves one of the 8 edge drop targets (4 outer full-edge bar strips + 4 inner
 * floating capsule pills) from pointer coordinates, or `null` when inside open workspace.
 */
export function detectToolbarDropTarget(
  pointerX: number,
  pointerY: number,
  viewportWidth: number,
  viewportHeight: number,
  headerHeight: number = TOOLBAR_HEADER_CLEARANCE_PX,
  edgeBarBand: number = TOOLBAR_EDGE_BAR_BAND_PX,
  capsuleBand: number = TOOLBAR_CAPSULE_BAND_PX
): ToolbarDropTarget | null {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const topOrigin = Math.max(0, headerHeight);

  const candidates: Array<{ edge: ToolbarSnapEdge; dist: number }> = [
    { edge: 'top', dist: pointerY - topOrigin },
    { edge: 'bottom', dist: h - pointerY },
    { edge: 'left', dist: pointerX },
    { edge: 'right', dist: w - pointerX },
  ];

  let bestEdgeBar: { edge: ToolbarSnapEdge; dist: number } | null = null;
  let bestCapsule: { edge: ToolbarSnapEdge; dist: number } | null = null;

  for (const c of candidates) {
    if (c.dist <= edgeBarBand && (!bestEdgeBar || c.dist < bestEdgeBar.dist)) {
      bestEdgeBar = c;
    } else if (c.dist <= capsuleBand && (!bestCapsule || c.dist < bestCapsule.dist)) {
      bestCapsule = c;
    }
  }

  if (bestEdgeBar) return { edge: bestEdgeBar.edge, edgeBar: true };
  if (bestCapsule) return { edge: bestCapsule.edge, edgeBar: false };
  return null;
}

/**
 * Returns the nearest edge dock when the pointer enters one of the four edge snap zones,
 * or `null` when inside open workspace so the toolbar can float freely anywhere.
 */
export function detectToolbarSnapEdge(
  pointerX: number,
  pointerY: number,
  viewportWidth: number,
  viewportHeight: number,
  headerHeight: number = TOOLBAR_HEADER_CLEARANCE_PX,
  threshold: number = TOOLBAR_SNAP_EDGE_PX
): ToolbarSnapEdge | null {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const topOrigin = Math.max(0, headerHeight);

  const candidates: Array<{ edge: ToolbarSnapEdge; dist: number }> = [
    { edge: 'top', dist: pointerY - topOrigin },
    { edge: 'bottom', dist: h - pointerY },
    { edge: 'left', dist: pointerX },
    { edge: 'right', dist: w - pointerX }
  ];

  let best: ToolbarSnapEdge | null = null;
  let bestDist = Infinity;

  for (const c of candidates) {
    if (c.dist <= threshold && c.dist < bestDist) {
      bestDist = c.dist;
      best = c.edge;
    }
  }

  return best;
}

/**
 * Clamps a free-floating toolbar top-left coordinate cleanly inside the visible viewport,
 * keeping clear of the top app header and outer edges.
 */
export function clampToolbarFloatPos(
  x: number,
  y: number,
  barWidth: number,
  barHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  headerHeight: number = TOOLBAR_HEADER_CLEARANCE_PX,
  margin: number = TOOLBAR_VIEWPORT_MARGIN_PX
): ToolbarFloatPos {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const bw = Math.max(40, barWidth);
  const bh = Math.max(36, barHeight);

  const minX = margin;
  const maxX = Math.max(minX, w - bw - margin);
  const minY = Math.max(margin, headerHeight + 8);
  const maxY = Math.max(minY, h - bh - margin);

  return {
    x: Math.round(Math.max(minX, Math.min(maxX, x))),
    y: Math.round(Math.max(minY, Math.min(maxY, y)))
  };
}
