import { describe, it, expect } from 'vitest';
import { store } from '../src/core/store';
import { DEFAULT_TOOLBAR_ORDER, classifyToolbarDock, toolbarFamily, ToolType } from '../src/core/types';
import {
  isToolbarEdgeDocked,
  isToolbarEdgeBarActive,
  resolveToolbarStateAfterDrag
} from '../src/ui/toolbar-dock';

describe('Toolbar layout customization', () => {
  it('defaults to every known tool visible in default order', () => {
    store.resetToolbarLayout();
    const layout = store.toolbarLayout;
    expect(layout.map(l => l.id)).toEqual(DEFAULT_TOOLBAR_ORDER);
    expect(layout.every(l => l.visible)).toBe(true);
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
  });
});
