import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCustomToolbarSlot,
  formatSlotSummary,
  getSlotMicroBadge,
  getSlotPrimaryColor,
  insertSlotInOrder,
  isCustomToolbarSlotId,
  normalizeToolbarOrder,
  parsePersistedToolbarState,
  resolveToolbarItemFamily,
  suggestNextColorForTool,
} from '../src/core/toolbar-slots';
import { DEFAULT_TOOLBAR_ORDER, ToolSettings } from '../src/core/types';
import { store } from '../src/core/store';

function makeBaseSettings(): ToolSettings {
  return {
    penColor: '#4f46e5',
    penWidth: 3,
    highlighterColor: '#fef08a',
    highlighterWidth: 20,
    highlighterBlendMode: 'source-over',
    eraserMode: 'stroke',
    eraserWidth: 24,
    eraserCursor: 'circle',
    shapeColor: '#ef4444',
    shapeFillColor: 'transparent',
    shapeFillOpacity: 1.0,
    shapeWidth: 2,
    shapeOutline: true,
    shapeStyle: 'solid',
    shapeCornerRadius: 0,
    textColor: '#111827',
    textBgColor: 'transparent',
    fontSize: 16,
    fontFamily: 'Vazirmatn',
    textAlign: 'left',
    measureMode: 'measure-distance',
    measureUnit: 'mm',
    measureScale: 1.0,
    pressureSensitivityEnabled: true,
    mousePressureSimulation: false,
    pressureCurve: 'linear',
    pressureStrength: 'balanced',
    strokeSmoothing: 'medium',
    palmRejectionEnabled: true,
    stylusInvertedEraserEnabled: true,
    touchPanEnabled: true,
    spacebarBehavior: 'toggle-pan',
    drawingCursor: 'pen',
    highlighterStraightLine: false,
    highlighterTipShape: 'round',
    highlighterOpacity: 0.45,
    highlighterCursor: 'rectangle',
    stampPreset: 'APPROVED',
    noteColor: '#ebd09e',
    noteTextColor: '#3b2f1e',
    noteFontSize: 24,
    noteAuthor: '',
    snapAngle15: {},
    connectLines: {},
  };
}

test('unlimited custom slots generate unique IDs and smart color suggestions', () => {
  const base = makeBaseSettings();
  const slots = [];
  const ids = new Set<string>();

  for (let i = 0; i < 15; i++) {
    const color = suggestNextColorForTool('pen', slots, base.penColor) ?? '#ef4444';
    const slot = createCustomToolbarSlot('pen', slots, base, {
      label: `Pen #${i + 1}`,
      settings: { penColor: color, penWidth: i + 1 },
    });
    assert.ok(isCustomToolbarSlotId(slot.id), 'slot id should have custom prefix');
    assert.ok(!ids.has(slot.id), 'slot id must be unique');
    ids.add(slot.id);
    slots.push(slot);
  }

  assert.equal(slots.length, 15);
  assert.equal(getSlotPrimaryColor(slots[0]), '#ef4444');
  assert.equal(getSlotMicroBadge(slots[0]), '1');
  assert.equal(formatSlotSummary(slots[0], 'en'), '1px · #EF4444');
  assert.equal(getSlotPrimaryColor(slots[1]), '#3b82f6');
});

test('insertSlotInOrder places custom slots next to sibling tool and preserves family grouping', () => {
  const base = makeBaseSettings();
  const penSlot = createCustomToolbarSlot('pen', [], base, {
    label: 'Red Pen',
    settings: { penColor: '#ef4444', penWidth: 4 },
  });
  const map = new Map([[penSlot.id, penSlot]]);
  const order = insertSlotInOrder([...DEFAULT_TOOLBAR_ORDER], 'pen', penSlot.id, map);

  const penIdx = order.indexOf('pen');
  assert.equal(order[penIdx + 1], penSlot.id);
  assert.equal(resolveToolbarItemFamily(penSlot.id, map), resolveToolbarItemFamily('pen', map));

  const normalized = normalizeToolbarOrder(['invalid_id', penSlot.id, 'pen'], [penSlot.id]);
  assert.equal(normalized[0], penSlot.id);
  assert.equal(normalized[1], 'pen');
  assert.ok(!normalized.includes('invalid_id'));
  assert.equal(normalized.length, DEFAULT_TOOLBAR_ORDER.length + 1);
});

test('parsePersistedToolbarState round-trips custom slots and handles legacy layouts', () => {
  const base = makeBaseSettings();
  const hlSlot = createCustomToolbarSlot('highlighter', [], base, {
    label: 'Green Marker',
    settings: { highlighterColor: '#86efac', highlighterWidth: 32, highlighterOpacity: 0.5 },
  });
  const payload = JSON.stringify({
    order: [hlSlot.id, ...DEFAULT_TOOLBAR_ORDER],
    hidden: ['scratchpad'],
    customSlots: [hlSlot, { id: 'bad_id', tool: 'pen' }],
    builtinSnapshots: { pen: { settings: { penColor: '#111111', penWidth: 2 } } },
  });

  const parsed = parsePersistedToolbarState(payload);
  assert.ok(parsed);
  assert.equal(parsed.customSlots.length, 1);
  assert.equal(parsed.customSlots[0].id, hlSlot.id);
  assert.equal(parsed.customSlots[0].label, 'Green Marker');
  assert.equal(parsed.customSlots[0].settings.highlighterColor, '#86efac');
  assert.equal(parsed.order[0], hlSlot.id);
  assert.deepEqual(parsed.hidden, ['scratchpad']);
  assert.equal(parsed.builtinSnapshots.pen?.settings.penColor, '#111111');

  // Legacy layout without customSlots
  const legacy = parsePersistedToolbarState(JSON.stringify({ order: ['pen', 'select'], hidden: ['lasso'] }));
  assert.ok(legacy);
  assert.equal(legacy.customSlots.length, 0);
  assert.equal(legacy.order[0], 'pen');
  // Legacy desktop layouts keep the newer touch-only control hidden.
  assert.deepEqual(legacy.hidden, ['lasso', 'finger-draw']);
});

test('store isolates settings across multiple custom slots and built-in tools, and cleans up on delete', () => {
  store.resetToolbarLayout();
  store.setActiveTool('pen');
  store.updateToolSettings({ penColor: '#4f46e5', penWidth: 3 });

  const redPen = store.addCustomToolbarSlot('pen', {
    label: 'Red Grading',
    settings: { penColor: '#ef4444', penWidth: 6 },
  });
  const greenPen = store.addCustomToolbarSlot('pen', {
    label: 'Green Notes',
    settings: { penColor: '#10b981', penWidth: 2 },
  });

  // Activate Red Grading and modify its width
  store.activateToolbarSlot(redPen.id);
  assert.equal(store.activeToolbarSlotId, redPen.id);
  assert.equal(store.activeTool, 'pen');
  assert.equal(store.toolSettings.penColor, '#ef4444');
  assert.equal(store.toolSettings.penWidth, 6);

  store.updateToolSettings({ penWidth: 9 });
  assert.equal(store.getCustomToolbarSlot(redPen.id)?.settings.penWidth, 9);
  assert.equal(store.getBuiltinToolSettings().penColor, '#4f46e5');
  assert.equal(store.getBuiltinToolSettings().penWidth, 3);

  // Switch to Green Notes — must load its independent values
  store.activateToolbarSlot(greenPen.id);
  assert.equal(store.toolSettings.penColor, '#10b981');
  assert.equal(store.toolSettings.penWidth, 2);

  // Switch back to built-in Pen — must restore built-in baseline
  store.setActiveTool('pen');
  assert.equal(store.activeToolbarSlotId, null);
  assert.equal(store.toolSettings.penColor, '#4f46e5');
  assert.equal(store.toolSettings.penWidth, 3);

  // Rename and reorder custom slot
  store.updateCustomToolbarSlot(redPen.id, { label: 'Crimson Marker' });
  assert.equal(store.getCustomToolbarSlot(redPen.id)?.label, 'Crimson Marker');

  const ids = store.toolbarLayout.map((i) => i.id);
  const moved = [redPen.id, ...ids.filter((id) => id !== redPen.id)];
  store.setToolbarOrder(moved);
  assert.equal(store.toolbarLayout[0].id, redPen.id);

  // Deleting active custom slot restores built-in settings cleanly
  store.activateToolbarSlot(redPen.id);
  assert.equal(store.toolSettings.penWidth, 9);
  store.removeCustomToolbarSlot(redPen.id);
  assert.equal(store.activeToolbarSlotId, null);
  assert.equal(store.toolSettings.penColor, '#4f46e5');
  assert.equal(store.toolSettings.penWidth, 3);
  assert.equal(store.getCustomToolbarSlot(redPen.id), undefined);

  // Clean up
  store.resetToolbarLayout();
  assert.equal(store.customToolbarSlots.length, 0);
});

test('reorderToolbarIds moves items up, down, to boundaries, and handles invalid/no-op moves', async () => {
  const { reorderToolbarIds } = await import('../src/core/toolbar-slots');
  const ids = ['select', 'pen', 'slot_pen_1', 'highlighter', 'eraser'];

  // Move down
  assert.deepEqual(reorderToolbarIds(ids, 'pen', 3), ['select', 'slot_pen_1', 'highlighter', 'pen', 'eraser']);
  // Move up to top
  assert.deepEqual(reorderToolbarIds(ids, 'eraser', 0), ['eraser', 'select', 'pen', 'slot_pen_1', 'highlighter']);
  // Clamp beyond bounds
  assert.deepEqual(reorderToolbarIds(ids, 'select', 99), ['pen', 'slot_pen_1', 'highlighter', 'eraser', 'select']);
  // No-op & unknown id
  assert.deepEqual(reorderToolbarIds(ids, 'pen', 1), ids);
  assert.deepEqual(reorderToolbarIds(ids, 'missing', 2), ids);
});

test('live edits while writing persist for sticky-note fontFamily, segment options, and measure mode without leaking', () => {
  store.resetToolbarLayout();
  store.setActiveTool('sticky-note');
  store.updateToolSettings({ fontFamily: 'Vazirmatn', noteColor: '#ebd09e' });

  const customNote = store.addCustomToolbarSlot('sticky-note', {
    label: 'Lecture Note',
    settings: { noteColor: '#bbf7d0', fontFamily: 'Vazirmatn' },
  });
  store.activateToolbarSlot(customNote.id);
  store.updateToolSettings({ fontFamily: 'JetBrains Mono', noteFontSize: 18 });

  assert.equal(store.getCustomToolbarSlot(customNote.id)?.settings.fontFamily, 'JetBrains Mono');
  assert.equal(store.getCustomToolbarSlot(customNote.id)?.settings.noteFontSize, 18);
  assert.equal(store.getBuiltinToolSettings().fontFamily, 'Vazirmatn');

  // Segment options on custom line slot
  const customLine = store.addCustomToolbarSlot('line', {
    label: 'Snapped Line',
    settings: { shapeColor: '#3b82f6', shapeWidth: 4 },
  });
  store.activateToolbarSlot(customLine.id);
  store.setToolOption('line', 'snapAngle15', true);
  store.setToolOption('line', 'connectLines', true);
  assert.equal(store.getCustomToolbarSlot(customLine.id)?.options?.snapAngle15, true);
  assert.equal(store.getCustomToolbarSlot(customLine.id)?.options?.connectLines, true);

  // Switch back to built-in line — options must stay isolated
  store.setActiveTool('line');
  assert.equal(store.toolOption('line', 'snapAngle15'), false);

  // Measure mode live edit persists on custom measure slot
  const customMeasure = store.addCustomToolbarSlot('measure-distance', {
    label: 'Area Tool',
    settings: { measureMode: 'measure-distance', measureUnit: 'cm' },
  });
  store.activateToolbarSlot(customMeasure.id);
  store.updateToolSettings({ measureMode: 'measure-area', measureUnit: 'm' });
  assert.equal(store.getCustomToolbarSlot(customMeasure.id)?.settings.measureMode, 'measure-area');
  assert.equal(store.getCustomToolbarSlot(customMeasure.id)?.settings.measureUnit, 'm');

  store.resetToolbarLayout();
});

