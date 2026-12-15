import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeControls,
  controls,
  defaults,
  matchModel,
  models,
  profile,
  readPrefs,
  sourceOf,
  swapPenInputs,
} from '../src/input/device-models';
import { DeviceGestures } from '../src/input/device-gestures';
import { buttonBits, ButtonReader, deviceId, type Device } from '../src/input/device-hid';
import { describeDevice, selectDevice } from '../src/input/device-discovery';
import { deviceDrawing } from '../src/ui/components/device-drawing';

describe('Device identification and layouts', () => {
  it('does not guess models from ambiguous USB IDs', () => {
    const shared = { vendorId: 0x256c, productId: 0x006d, productName: 'HUION tablet' };
    expect(matchModel(shared)).toBeUndefined();
    expect(matchModel({ ...shared, productName: 'Huion Tablet_H640P Pad' })?.keys).toBe(6);
    expect(matchModel({ ...shared, productName: 'H420X' })?.id).toBe('H420X');
    expect(matchModel({ ...shared, productName: 'H420XL' })).toBeUndefined();
    expect(matchModel({ vendorId: 0x056a, productId: 0x037a, productName: '' })?.keys).toBe(0);
    expect(matchModel({ vendorId: 0x28bd, productId: 0x0905, productName: '' })?.keys).toBe(8);
  });

  function huion(productName: string, usages: number[] = []) {
    return {
      vendorId: 0x256c,
      productId: 0x0064,
      productName,
      collections: [
        {
          inputReports: [{ reportId: 3, items: [{ reportSize: 1, reportCount: usages.length, usages }] }],
        },
      ],
    } as unknown as Device;
  }

  it.each(['Huion TabletH610x', 'Huion TabletH610x (256c:0064)', 'HUION_T212', 'HUION_T229'])(
    'identifies %s even behind a mouse interface',
    (productName) => {
      const d = describeDevice([huion('Mouse'), huion(productName, [0xd0045])], 'mouse');
      expect(d.model.id).toBe('H610X');
      expect(d.hardware.name).toBe(productName);
      expect(d.hardware.layout).toMatchObject({ keys: 8, edge: 'left', barrel: 2, eraser: false });
      expect(d.hardware.interfaces).toHaveLength(2);
    }
  );

  it('uses only declared switches and pad keys for unidentified Huion tablets', () => {
    const d = describeDevice(
      [huion('Huion Tablet', [0xd0042, 0xd0044]), huion('Pad', [0x90001, 0x90002])],
      'tablet'
    );
    expect(d.hardware.known).toBe(false);
    expect(d.hardware.layout).toMatchObject({ keys: 2, barrel: 1 });
    expect(d.hardware.sources.pad2).toBe('hid:' + deviceId(huion('Pad')) + ':3:1');
    expect(describeDevice([huion('Huion Tablet')], 'tablet').hardware.layout).toMatchObject({
      keys: 0,
      barrel: 0,
    });
  });

  it('keeps learned inputs across reload and re-detection without sharing profiles by PID', () => {
    const prefs = defaults();
    const tablet = describeDevice([huion('Huion TabletH610x')], 'tablet');
    const p = selectDevice(prefs, tablet);
    p.bindings.pad8 = { source: 'key:k', tap: 'undo' };
    p.layout.barrel = 1;
    const saved = readPrefs(JSON.stringify(prefs));
    const second = selectDevice(saved, describeDevice([huion('Huion TabletH640p')], 'tablet'));
    expect(second.layout.keys).toBe(6);
    expect(second.bindings).toEqual({});
    expect(selectDevice(saved, tablet)).toEqual(p);
    expect(saved.profiles).toHaveLength(4);
  });

  it.each(models)('draws every selectable control exactly once for $name', (model) => {
    const list = controls(model.kind, model);
    const drawing = deviceDrawing(model.kind, profile(model), list, list[0].id);
    const ids = Array.from(drawing.matchAll(/data-control="([^"]+)"/g), (m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(list.map((c) => c.id).sort());
    if (model.kind === 'tablet') expect(ids.filter((id) => id.startsWith('pad'))).toHaveLength(model.keys);
  });

  it('does not leak hidden or inactive profile bindings', () => {
    const prefs = defaults();
    prefs.profiles[0].bindings.pad6 = { source: 'key:k', tap: 'undo' };
    prefs.profiles[1].bindings.middle = { tap: 'redo' };
    const active = () =>
      activeControls(readPrefs(JSON.stringify(prefs)))
        .filter((a) => a.binding)
        .map((a) => a.source);
    expect(active()).toEqual(['key:k', 'mouse:1']);
    prefs.profiles[0].layout.keys = 4;
    expect(active()).toEqual(['mouse:1']);
    prefs.profiles[0].layout.keys = 6;
    prefs.active.tablet = prefs.profiles.push(profile(models[1])) - 1;
    expect(active()).toEqual(['mouse:1']);
  });

  it('recovers safely from invalid stored layouts', () => {
    const prefs = defaults();
    prefs.profiles[0].layout.keys = 99999;
    expect(readPrefs(JSON.stringify(prefs))).toEqual(defaults());
    expect(readPrefs('{')).toEqual(defaults());
  });
});

describe('Device gestures', () => {
  const binding = { tap: 'undo', double: 'redo', hold: 'eraser' };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());
  it('does not delay a single assignment or repeat on key repeat', () => {
    const g = new DeviceGestures(),
      fire = vi.fn();
    g.down('a', { tap: 'undo' }, fire);
    g.down('a', { tap: 'undo' }, fire);
    expect(fire).toHaveBeenCalledWith('undo', false);
    g.up('a');
    expect(fire).toHaveBeenCalledTimes(1);
  });
  it('resolves double taps without firing the first action, separately per button', () => {
    const g = new DeviceGestures(),
      fire = vi.fn();
    for (const id of ['a', 'b', 'a']) {
      g.down(id, binding, fire);
      g.up(id);
    }
    expect(fire.mock.calls).toEqual([['redo', false]]);
    vi.advanceTimersByTime(300);
    expect(fire.mock.calls).toEqual([
      ['redo', false],
      ['undo', false],
    ]);
  });
  it('fires hold-only gestures immediately without a 380ms delay while keeping combined hold at 380ms', () => {
    const g = new DeviceGestures();
    const release = vi.fn();
    const fire = vi.fn(() => release);
    g.down('hold-only', { hold: 'eraser' }, fire);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledWith('eraser', true);
    g.up('hold-only');
    expect(release).toHaveBeenCalledTimes(1);

    const fire2 = vi.fn(() => release);
    g.down('combo', { tap: 'undo', hold: 'eraser' }, fire2);
    expect(fire2).not.toHaveBeenCalled();
    vi.advanceTimersByTime(380);
    expect(fire2).toHaveBeenCalledWith('eraser', true);
  });

  it('restores held tools on blur and cancels pending taps', () => {
    const g = new DeviceGestures(),
      release = vi.fn(),
      fire = vi.fn(() => release);
    g.down('pen', binding, fire);
    vi.advanceTimersByTime(400);
    expect(fire).toHaveBeenCalledWith('eraser', true);
    g.down('other', binding, fire);
    g.up('other');
    g.cancel();
    vi.runAllTimers();
    expect(release).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });
});

describe('Permissioned HID button input', () => {
  afterEach(() => vi.unstubAllGlobals());
  const item = { reportSize: 1, reportCount: 2, isArray: false, isConstant: false, usageMinimum: 0x90001 };
  it('uses the Linux rocker order for each tablet and exposes native frame keys', () => {
    vi.stubGlobal('window', {
      __VEDITOR_ELECTRON__: { isElectron: true, platform: 'linux', watchHuionPad: vi.fn() },
    });
    for (const modelId of ['H610X', 'H640P', 'CTL-4100']) {
      const p = profile(models.find((m) => m.id === modelId)!);
      const list = controls('tablet', p.layout);
      const pen1 = list.find((c) => c.id === 'pen1')!;
      const pen2 = list.find((c) => c.id === 'pen2')!;
      expect(sourceOf(p, pen1)).toBe(modelId === 'H610X' ? 'pen:1' : 'pen:2');
      expect(sourceOf(p, pen2)).toBe(modelId === 'H610X' ? 'pen:2' : 'pen:1');
      p.bindings.pen1 = { source: 'pen:2' };
      expect(sourceOf(p, pen1)).toBe('pen:2');
      expect(sourceOf(p, pen2)).toBe('pen:1');
      const keys = list.filter((c) => c.id.startsWith('pad'));
      expect(keys.map((c) => sourceOf(p, c))).toEqual(
        Array.from({ length: keys.length }, (_, i) => 'huion:' + (i + 1))
      );
    }
    const h610 = profile(models.find((m) => m.id === 'H610X')!);
    h610.bindings.pad1 = { source: 'key:ctrl+z' };
    const h610Keys = controls('tablet', h610.layout).filter((c) => c.id.startsWith('pad'));
    expect(sourceOf(h610, h610Keys[0])).toBe('key:ctrl+z');
    expect(sourceOf(profile(models[0]), h610Keys[0])).toBe('huion:1');
  });

  it('routes the two Linux H610X switches to pointer bindings without binding tip contact', async () => {
    const d = Object.assign(new EventTarget(), {
      vendorId: 0x256c,
      productId: 0x64,
      productName: 'Huion TabletH610x',
      opened: true,
      close: async () => {},
      collections: [
        {
          inputReports: [
            { reportId: 8, items: [{ reportSize: 1, reportCount: 3, usages: [0xd0042, 0xd0044, 0xd0046] }] },
          ],
        },
      ],
    });
    const api = Object.assign(new EventTarget(), { getDevices: async () => [d] });
    vi.stubGlobal('navigator', { hid: api });
    const emit = vi.fn(),
      reader = new ButtonReader(emit);
    reader.sync(new Set([deviceId(d)]));
    await Promise.resolve();
    for (const value of [1, 0, 2, 2, 0, 4, 0])
      d.dispatchEvent(
        Object.assign(new Event('inputreport'), {
          reportId: 8,
          data: new DataView(Uint8Array.of(value).buffer),
        })
      );
    expect(emit.mock.calls).toEqual([
      ['pen:2', true],
      ['pen:2', false],
      ['pen:1', true],
      ['pen:1', false],
    ]);
    reader.sync(new Set());
  });

  it('skips axes, padding and unrelated usage pages', () => {
    expect(
      buttonBits([
        { ...item, reportSize: 16 },
        { ...item, isConstant: true },
        { ...item, usageMinimum: 0x70001 },
        item,
      ])
    ).toEqual([36, 37]);
  });
  it('reads only selected devices, filters unchanged reports and releases held buttons on disconnect', async () => {
    const api = Object.assign(new EventTarget(), { getDevices: vi.fn() });
    const d = Object.assign(new EventTarget(), {
      productName: 'Pad',
      vendorId: 1,
      productId: 2,
      open: vi.fn(),
      close: vi.fn(async () => {}),
      collections: [{ children: [], inputReports: [{ reportId: 4, items: [item] }] }],
    });
    api.getDevices.mockResolvedValue([d]);
    vi.stubGlobal('navigator', { hid: api });
    const emit = vi.fn(),
      reader = new ButtonReader(emit);
    reader.sync(new Set());
    expect(api.getDevices).not.toHaveBeenCalled();
    reader.sync(new Set([deviceId(d)]));
    await vi.waitFor(() => expect(d.open).toHaveBeenCalledTimes(1));
    for (const value of [1, 1, 3, 2])
      d.dispatchEvent(
        Object.assign(new Event('inputreport'), {
          reportId: 4,
          data: new DataView(Uint8Array.of(value).buffer),
        })
      );
    api.dispatchEvent(Object.assign(new Event('disconnect'), { device: d }));
    expect(emit.mock.calls.map(([source, down]) => [source.slice(-1), down])).toEqual([
      ['0', true],
      ['1', true],
      ['0', false],
      ['1', false],
    ]);
    expect(d.close).toHaveBeenCalledOnce();
  });
});

it('swaps rocker inputs reversibly without moving tool actions', () => {
  const p = profile(models.find(m => m.id === 'H610X')!);
  p.bindings = { pen1: { hold: 'highlighter' }, pen2: { tap: 'undo' } };
  swapPenInputs(p);
  expect(p.bindings.pen1).toEqual({ hold: 'highlighter', source: 'pen:1' });
  expect(p.bindings.pen2).toEqual({ tap: 'undo', source: 'pen:2' });
  swapPenInputs(p);
  expect(p.bindings.pen1.source).toBe('pen:2');
  expect(p.bindings.pen2.source).toBe('pen:1');
});
