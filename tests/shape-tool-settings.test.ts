import { beforeEach, describe, it, expect } from 'vitest';
import { store } from '../src/core/store';
import { renderShapeToolIconSvg } from '../src/utils/icons';
import { getToolSettingsGroup } from '../src/core/toolbar-slots';

describe('Independent per-shape tool settings & live shape icons', () => {
  beforeEach(() => {
    store.resetSettingsToDefault();
    store.resetToolbarLayout();
    store.setActiveTool('pen');
  });

  it('keeps stroke color, width, and style completely isolated per shape tool', () => {
    store.updateShapeToolSettings('line', {
      shapeColor: '#3b82f6',
      shapeWidth: 5,
      shapeStyle: 'dashed',
    });
    store.updateShapeToolSettings('arrow', {
      shapeColor: '#10b981',
      shapeWidth: 3.5,
      shapeStyle: 'dotted',
    });
    store.updateShapeToolSettings('rectangle', {
      shapeColor: '#8b5cf6',
      shapeWidth: 4,
      shapeCornerRadius: 12,
    });

    const lineS = store.getShapeToolSettings('line');
    const arrowS = store.getShapeToolSettings('arrow');
    const rectS = store.getShapeToolSettings('rectangle');
    const ellipseS = store.getShapeToolSettings('ellipse');
    const polyS = store.getShapeToolSettings('polygon');

    expect(lineS.shapeColor).toBe('#3b82f6');
    expect(lineS.shapeWidth).toBe(5);
    expect(lineS.shapeStyle).toBe('dashed');

    expect(arrowS.shapeColor).toBe('#10b981');
    expect(arrowS.shapeWidth).toBe(3.5);
    expect(arrowS.shapeStyle).toBe('dotted');

    expect(rectS.shapeColor).toBe('#8b5cf6');
    expect(rectS.shapeWidth).toBe(4);
    expect(rectS.shapeCornerRadius).toBe(12);

    expect(ellipseS.shapeColor).toBe('#ef4444');
    expect(ellipseS.shapeWidth).toBe(2);
    expect(ellipseS.shapeStyle).toBe('solid');
    expect(polyS.shapeColor).toBe('#ef4444');
  });

  it('keeps fill color, fill opacity, outline, and corner radius isolated across closed shapes', () => {
    store.updateShapeToolSettings('rectangle', {
      shapeFillColor: '#3b82f6',
      shapeFillOpacity: 0.45,
      shapeOutline: false,
      shapeCornerRadius: 14,
    });
    store.updateShapeToolSettings('ellipse', {
      shapeFillColor: '#10b981',
      shapeFillOpacity: 0.8,
      shapeOutline: true,
    });

    const rectS = store.getShapeToolSettings('rectangle');
    const ellipseS = store.getShapeToolSettings('ellipse');
    const polyS = store.getShapeToolSettings('polygon');

    expect(rectS.shapeFillColor).toBe('#3b82f6');
    expect(rectS.shapeFillOpacity).toBe(0.45);
    expect(rectS.shapeOutline).toBe(false);
    expect(rectS.shapeCornerRadius).toBe(14);

    expect(ellipseS.shapeFillColor).toBe('#10b981');
    expect(ellipseS.shapeFillOpacity).toBe(0.8);
    expect(ellipseS.shapeOutline).toBe(true);

    expect(polyS.shapeFillColor).toBe('transparent');
    expect(polyS.shapeFillOpacity).toBe(1);
    expect(polyS.shapeOutline).toBe(true);
    expect(polyS.shapeCornerRadius).toBe(0);
  });

  it('restores each shape tool settings into store.toolSettings on setActiveTool switches', () => {
    store.updateShapeToolSettings('line', { shapeColor: '#2563eb', shapeWidth: 6 });
    store.updateShapeToolSettings('rectangle', {
      shapeColor: '#16a34a',
      shapeFillColor: '#bbf7d0',
      shapeFillOpacity: 0.55,
    });
    store.updateShapeToolSettings('ellipse', {
      shapeColor: '#f59e0b',
      shapeFillColor: 'transparent',
    });

    store.setActiveTool('line');
    expect(store.toolSettings.shapeColor).toBe('#2563eb');
    expect(store.toolSettings.shapeWidth).toBe(6);

    store.setActiveTool('rectangle');
    expect(store.toolSettings.shapeColor).toBe('#16a34a');
    expect(store.toolSettings.shapeFillColor).toBe('#bbf7d0');
    expect(store.toolSettings.shapeFillOpacity).toBe(0.55);

    store.setActiveTool('ellipse');
    expect(store.toolSettings.shapeColor).toBe('#f59e0b');
    expect(store.toolSettings.shapeFillColor).toBe('transparent');
  });

  it('isolates custom shape slots from built-in shapes and uses unique settings groups per shape', () => {
    expect(getToolSettingsGroup('rectangle')).toBe('rectangle');
    expect(getToolSettingsGroup('line')).toBe('line');
    expect(getToolSettingsGroup('arrow')).toBe('arrow');

    store.updateShapeToolSettings('rectangle', {
      shapeColor: '#ef4444',
      shapeFillColor: '#fecaca',
      shapeFillOpacity: 0.4,
    });

    const blueRectSlot = store.addCustomToolbarSlot('rectangle', {
      label: 'Blue Box',
      settings: {
        shapeColor: '#2563eb',
        shapeFillColor: '#93c5fd',
        shapeFillOpacity: 0.65,
      },
    });

    store.activateToolbarSlot(blueRectSlot.id);
    expect(store.getActiveShapeSettings('rectangle').shapeColor).toBe('#2563eb');
    expect(store.getActiveShapeSettings('rectangle').shapeFillColor).toBe('#93c5fd');

    store.updateShapeToolSettings('rectangle', { shapeFillOpacity: 0.25 }, blueRectSlot.id);
    expect(store.getEffectiveShapeSettings('rectangle', blueRectSlot.id).shapeFillOpacity).toBe(0.25);

    // Built-in rectangle and built-in line remain completely untouched
    expect(store.getShapeToolSettings('rectangle').shapeColor).toBe('#ef4444');
    expect(store.getShapeToolSettings('rectangle').shapeFillOpacity).toBe(0.4);
    expect(store.getShapeToolSettings('line').shapeColor).toBe('#ef4444');

    store.resetSettingsToDefault();
    expect(store.getShapeToolSettings('rectangle').shapeFillColor).toBe('transparent');
    expect(store.getShapeToolSettings('line').shapeColor).toBe('#ef4444');
  });

  it('renders live shape tool SVGs showing stroke color, fill color, fill opacity, style, and fallback when empty', () => {
    const filledRect = renderShapeToolIconSvg('rectangle', {
      shapeColor: '#22c55e',
      shapeFillColor: '#1d4ed8',
      shapeFillOpacity: 0.65,
      shapeOutline: true,
      shapeCornerRadius: 16,
    });
    expect(filledRect).toContain('class="tool-shape-icon"');
    expect(filledRect).toContain('stroke="#22c55e"');
    expect(filledRect).toContain('fill="#1d4ed8"');
    expect(filledRect).toContain('fill-opacity="0.65"');
    expect(filledRect).toContain('rx="4.0"');

    const fillOnlyEllipse = renderShapeToolIconSvg('ellipse', {
      shapeColor: '#22c55e',
      shapeFillColor: '#8b5cf6',
      shapeFillOpacity: 0.5,
      shapeOutline: false,
    });
    expect(fillOnlyEllipse).toContain('fill="#8b5cf6"');
    expect(fillOnlyEllipse).toContain('fill-opacity="0.5"');
    expect(fillOnlyEllipse).toContain('stroke="none"');

    const emptyNoOutlinePoly = renderShapeToolIconSvg('polygon', {
      shapeColor: '#ef4444',
      shapeFillColor: 'transparent',
      shapeFillOpacity: 0,
      shapeOutline: false,
    });
    expect(emptyNoOutlinePoly).toContain('fill="none"');
    expect(emptyNoOutlinePoly).toContain('stroke="currentColor"');
    expect(emptyNoOutlinePoly).toContain('stroke-dasharray="2.5 2"');

    const dashedLine = renderShapeToolIconSvg('line', {
      shapeColor: '#0ea5e9',
      shapeStyle: 'dashed',
    });
    expect(dashedLine).toContain('stroke="#0ea5e9"');
    expect(dashedLine).toContain('stroke-dasharray="3.2 2.2"');

    const dottedArrow = renderShapeToolIconSvg('arrow', {
      shapeColor: '#f59e0b',
      shapeStyle: 'dotted',
    });
    expect(dottedArrow).toContain('stroke="#f59e0b"');
    expect(dottedArrow).toContain('stroke-dasharray="0.6 3.2"');
  });
});
