import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { CONFIGURABLE_CUSTOM_TOOLS, createCustomToolbarSlot } from '../src/core/toolbar-slots';
import { store } from '../src/core/store';
import { initialHidden, readToolbarProfiles, importProfile, exportProfile } from '../src/core/toolbar-profiles';
import { changeMode, modeOf, highlighterPressure } from '../src/core/pen-modes';
import { recentOpens, recordOpen } from '../src/core/recent-opens';
import { PenTool } from '../src/annotations/tools/pen';
import { syncNativeInkAnnotations, extractNativeInkMetaMap } from '../src/core/native-ink';
import { flattenVectorAnnotationsToPage, getPageBoxMetrics } from '../src/core/pdf-flatten';
import { pdfNib } from '../src/annotations/calligraphy';

afterEach(() => vi.unstubAllGlobals());
describe('Tool library profiles', () => {
  it('round trips all supported preset types', () => {
    const customSlots = CONFIGURABLE_CUSTOM_TOOLS.map((tool) =>
      createCustomToolbarSlot(tool, [], { ...store.toolSettings, highlighterTipShape: 'rectangle' })
    );
    const tools = customSlots.map((s) => s.id);
    expect(importProfile(JSON.stringify({ name: 'All', tools, customSlots })).layout.customSlots).toEqual(
      customSlots
    );
  });
  it('migrates legacy order, hidden tools and named presets', () => {
    const profiles = readToolbarProfiles(
      JSON.stringify({
        order: ['slot_blue', 'pen', 'hand'],
        hidden: ['eraser'],
        customSlots: [{ id: 'slot_blue', tool: 'pen', label: 'آبی', settings: { penColor: '#2020ff' } }],
      })
    )!;
    expect(profiles[0].name).toBe('Default');
    expect(profiles[0].layout.order.slice(0, 3)).toEqual(['slot_blue', 'pen', 'hand']);
    expect(profiles[0].layout.hidden).toEqual(['eraser', 'finger-draw']);
    const restored = importProfile(exportProfile(profiles[0]));
    expect(restored.layout.customSlots).toEqual(profiles[0].layout.customSlots);
    expect(restored.layout.hidden).toContain('eraser');
  });
  it('defaults finger drawing controls to touch devices and respects explicit visibility', () => {
    for (const maxTouchPoints of [0, 5]) {
      vi.stubGlobal('navigator', { maxTouchPoints });
      const hidden = (order: string[], hidden: string[]) =>
        readToolbarProfiles(JSON.stringify({ order, hidden }))![0].layout.hidden;
      expect(initialHidden().includes('finger-draw')).toBe(maxTouchPoints === 0);
      expect(hidden(['hand'], []).includes('finger-draw')).toBe(maxTouchPoints === 0);
      expect(hidden(['hand', 'finger-draw'], [])).toEqual([]);
      expect(hidden(['hand', 'finger-draw'], ['finger-draw'])).toEqual(['finger-draw']);
    }
  });
  it('keeps profile edits separate through clone, export, import and reload', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
    };
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    store.resetToolbarLayout();
    store.appendToolbarTool('pen');
    store.cloneToolbarProfile('Study');
    store.appendToolbarTool('highlighter');
    store.setToolbarOrder(['highlighter', 'pen']);
    store.setToolbarHidden([...store.toolbarLayout.filter((i) => !i.visible).map((i) => i.id), 'pen']);
    const slot = store.addCustomToolbarSlot('pen', { settings: { penMode: 'calligraphy', penWidth: 11 } });
    store.renameToolbarProfile('Notes');
    const exported = store.exportToolbarProfile();
    store.switchToolbarProfile('Default');
    expect(store.toolbarLayout.some((t) => t.visible && t.id === 'pen')).toBe(true);
    expect(store.toolbarLayout.some((t) => t.visible && t.id === 'highlighter')).toBe(false);
    store.importToolbarProfile(exported);
    expect(store.toolbarProfileName).toBe('Notes (2)');
    expect(store.getCustomToolbarSlot(slot.id)?.settings.penWidth).toBe(11);
    expect(store.toolbarLayout.find((t) => t.id === 'pen')?.visible).toBe(false);
    expect(readToolbarProfiles(storage.getItem('veditor_toolbar_layout'))?.map((p) => p.name)).toEqual([
      'Notes (2)',
      'Notes',
      'Default',
    ]);
    store.switchToolbarProfile('Notes', true);
    store.switchToolbarProfile('Default', true);
    expect(store.toolbarProfileNames).toEqual(['Default']);
  });
  it.each([{ penColor: 3 }, { penWidth: '3' }, { penPresets: { basic: { width: 5, opacity: 2 } } }, null, []])(
    'rejects invalid custom settings %j',
    (settings) => {
      const profile = {
        name: 'Imported',
        tools: ['slot_1'],
        customSlots: [{ id: 'slot_1', tool: 'pen', settings }],
      };
      expect(() => importProfile(JSON.stringify(profile))).toThrow();
    }
  );
  it.each([
    { tools: ['pen'] },
    { name: 'A', tools: ['bogus'] },
    { name: 'A', tools: ['pen', 'pen'] },
    {
      name: 'A',
      tools: ['slot_1'],
      customSlots: [{ id: 'slot_1', tool: 'pen', settings: { penMode: 'invalid' } }],
    },
  ])('rejects malformed profiles', (input) => {
    expect(() => importProfile(JSON.stringify(input))).toThrow();
  });
});

it('migrates the old pressure toggle without coupling pen and highlighter preferences', () => {
  const legacy = {
    ...store.toolSettings,
    pressureSensitivityEnabled: false,
    highlighterPressureEnabled: undefined,
    penMode: undefined,
  };
  expect(modeOf(legacy)).toBe('basic');
  expect(highlighterPressure(legacy)).toBe(false);
  const pen = { ...legacy, ...changeMode(legacy, 'pressure') };
  expect(modeOf(pen)).toBe('pressure');
  expect(highlighterPressure(pen)).toBe(false);
  const marker = { ...legacy, highlighterPressureEnabled: true };
  expect(highlighterPressure(marker)).toBe(true);
  expect(modeOf(marker)).toBe('basic');
});

it('keeps width and opacity per mode and records a fixed width stroke', () => {
  const settings = { ...store.toolSettings, penMode: 'pressure' as const, penWidth: 6, penOpacity: 0.7 };
  const basic = { ...settings, ...changeMode(settings, 'basic'), penWidth: 4, penOpacity: 0.4 };
  const nib = { ...basic, ...changeMode(basic, 'calligraphy') };
  expect(changeMode(nib, 'pressure')).toMatchObject({ penWidth: 6, penOpacity: 0.7 });
  expect(changeMode(nib, 'basic')).toMatchObject({ penWidth: 4, penOpacity: 0.4 });
  const pen = new PenTool();
  pen.start({ x: 1, y: 2, pressure: 0 }, 0, '#123456', 4, 'linear', true, 'balanced', 'none', 'basic', 0.4);
  pen.move({ x: 25, y: 2, pressure: 1 });
  expect(pen.finish('ink')).toMatchObject({ pressureEnabled: false, opacity: 0.4, strokeWidth: 4 });
});

it('preserves angled ink as vectors in both PDF modes, including single taps', async () => {
  const pen = new PenTool();
  pen.start(
    { x: 30, y: 50, pressure: 0.2 },
    0,
    '#123456',
    14,
    'linear',
    true,
    'balanced',
    'none',
    'calligraphy',
    0.4
  );
  const tap = pen.finish('ink')!;
  const dot = pdfNib(tap.points, 14, (x, y) => [x, y]);
  expect(dot).toContain('h\nf');
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  expect(syncNativeInkAnnotations(doc, { 0: [tap] })).toBe(true);
  const restored = await PDFDocument.load(await doc.save());
  expect(extractNativeInkMetaMap(restored).get(tap.id)).toMatchObject({
    calligraphy: true,
    tool: 'pen',
    opacity: 0.4,
  });
  expect(syncNativeInkAnnotations(restored, { 0: [tap] })).toBe(false);
  expect(flattenVectorAnnotationsToPage(doc, page, [tap], getPageBoxMetrics(page))).toBe(true);
});

it('orders recent opens, caps at ten and excludes trashed and missing documents', () => {
  let raw: string | null = null;
  vi.stubGlobal('localStorage', {
    getItem: () => raw,
    setItem: (_: string, v: string) => {
      raw = v;
    },
  });
  const docs = Array.from({ length: 14 }, (_, i) => ({
    id: String(i),
    name: 'book',
    pageCount: 1,
    lastOpenedAt: i,
    trashedAt: i === 13 ? 23 : null,
  }));
  expect(recentOpens(docs)).toHaveLength(10);
  for (const id of ['3', '4', '3', 'missing', '13']) recordOpen(id);
  expect(
    recentOpens(docs)
      .slice(0, 3)
      .map((d) => d.id)
  ).toEqual(['3', '4', '12']);
});
