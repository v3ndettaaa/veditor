import { describe, it, expect } from 'vitest';
import { store } from '../src/core/store';
import { DEFAULT_TOOLBAR_ORDER, classifyToolbarDock, toolbarFamily, ToolType } from '../src/core/types';
import {
  ALL_TOOLBAR_DROP_TARGETS,
  detectToolbarDropTarget,
  isToolbarEdgeDocked,
  isToolbarEdgeBarActive,
  resolveToolbarStateAfterDrag
} from '../src/ui/toolbar-dock';

describe('Toolbar layout customization', () => {
  it('keeps built-ins available with only Pan and Select visible after reset', () => {
    store.resetToolbarLayout();
    const layout = store.toolbarLayout;
    expect(layout.map(l => l.id)).toEqual(DEFAULT_TOOLBAR_ORDER);
    expect(layout.filter(l=>l.visible).map(l=>l.id).sort()).toEqual(['hand','select']);
  });

  it('drops unknown ids and appends missing tools on reorder', () => {
    store.setToolbarOrder(['signature', 'pen', 'nope' as ToolType]);
    const ids = store.toolbarLayout.map(l => l.id);
    expect(ids.slice(0, 2)).toEqual(['signature', 'pen']);
    expect(ids).not.toContain('nope');
    // Every known tool still present exactly once.
    expect([...ids].sort()).toEqual([...DEFAULT_TOOLBAR_ORDER].sort());
    store.resetToolbarLayout();
  });

  it('hides tools and filters unknown hidden ids', () => {
    store.setToolbarHidden(['signature', 'ghost' as ToolType]);
    const hidden = store.toolbarLayout.filter(l => !l.visible).map(l => l.id);
    expect(hidden).toEqual(['signature']);
    store.resetToolbarLayout();
  });

  it('remembers the selected dock edge', () => {
    store.updateAppSettings({ toolbarDock: 'left' });
    expect(store.appSettings.toolbarDock).toBe('left');
    store.updateAppSettings({ toolbarDock: 'top' });
  });

  it('classifies drag releases by the nearest window edge', () => {
    expect(classifyToolbarDock(10, 400, 1000, 800)).toBe('left');
    expect(classifyToolbarDock(990, 400, 1000, 800)).toBe('right');
    expect(classifyToolbarDock(500, 10, 1000, 800)).toBe('top');
    expect(classifyToolbarDock(500, 790, 1000, 800)).toBe('bottom');
  });

  it('groups tools into stable families for separators', () => {
    expect(toolbarFamily('select')).toBe('nav');
    expect(toolbarFamily('lasso')).toBe('nav');
    expect(toolbarFamily('pen')).toBe('ink');
    expect(toolbarFamily('rectangle')).toBe('shapes');
    expect(toolbarFamily('signature')).toBe('annotate');
  });

  it('exposes edge-bar mode only when docked to an edge and resets to capsule after dragging', () => {
    expect(isToolbarEdgeDocked('top')).toBe(true);
    expect(isToolbarEdgeDocked('bottom')).toBe(true);
    expect(isToolbarEdgeDocked('left')).toBe(true);
    expect(isToolbarEdgeDocked('right')).toBe(true);
    expect(isToolbarEdgeDocked('float')).toBe(false);

    expect(isToolbarEdgeBarActive('right', true)).toBe(true);
    expect(isToolbarEdgeBarActive('right', false)).toBe(false);
    expect(isToolbarEdgeBarActive('float', true)).toBe(false);

    // Dragging into a snap zone lands in normal floating capsule mode first (edge bar off)
    expect(resolveToolbarStateAfterDrag('right', { x: 100, y: 200 })).toEqual({
      toolbarDock: 'right',
      toolbarEdgeBar: false,
      toolbarFloatPos: undefined
    });

    // Dragging into open workspace floats freely and disables edge bar
    expect(resolveToolbarStateAfterDrag(null, { x: 320, y: 180 })).toEqual({
      toolbarDock: 'float',
      toolbarEdgeBar: false,
      toolbarFloatPos: { x: 320, y: 180 }
    });

    // Dropping on an integrated full-edge bar target preserves edgeBar: true
    expect(resolveToolbarStateAfterDrag('left', { x: 10, y: 200 }, true)).toEqual({
      toolbarDock: 'left',
      toolbarEdgeBar: true,
      toolbarFloatPos: undefined
    });
  });

  it('exposes 8 paired edge drop targets and detects outer edge-bar vs inner capsule bands', () => {
    expect(ALL_TOOLBAR_DROP_TARGETS).toHaveLength(8);
    expect(ALL_TOOLBAR_DROP_TARGETS.filter(t => t.edgeBar)).toHaveLength(4);
    expect(ALL_TOOLBAR_DROP_TARGETS.filter(t => !t.edgeBar)).toHaveLength(4);

    // Outer left strip -> full-edge bar
    expect(detectToolbarDropTarget(12, 400, 1280, 800, 52)).toEqual({ edge: 'left', edgeBar: true });
    // Inner left band -> floating capsule
    expect(detectToolbarDropTarget(70, 400, 1280, 800, 52)).toEqual({ edge: 'left', edgeBar: false });
    // Outer top strip below header -> full-edge bar
    expect(detectToolbarDropTarget(640, 68, 1280, 800, 52)).toEqual({ edge: 'top', edgeBar: true });
    // Inner top band -> floating capsule
    expect(detectToolbarDropTarget(640, 120, 1280, 800, 52)).toEqual({ edge: 'top', edgeBar: false });
    // Open workspace -> free float (null)
    expect(detectToolbarDropTarget(640, 400, 1280, 800, 52)).toBeNull();
  });
});
