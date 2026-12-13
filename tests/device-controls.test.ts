import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeControls,
  controls,
  defaults,
  matchModel,
  models,
  profile,
  readPrefs,
} from '../src/input/device-models';
import { DeviceGestures } from '../src/input/device-gestures';
import { buttonBits, ButtonReader, deviceId } from '../src/input/device-hid';
import { deviceDrawing } from '../src/ui/components/device-drawing';

describe('Device identification and layouts', () => {
  it('does not guess models from ambiguous USB IDs', () => {
    const shared = { vendorId: 0x256c, productId: 0x006d, productName: 'HUION tablet' };
    expect(matchModel(shared)).toBeUndefined();
    expect(matchModel({ ...shared, productName: 'Huion Tablet_H640P Pad' })?.keys).toBe(6);
    expect(matchModel({ ...shared, productName: 'H420X' })).toBeUndefined();
    expect(matchModel({ vendorId: 0x056a, productId: 0x037a, productName: '' })?.keys).toBe(0);
    expect(matchModel({ vendorId: 0x28bd, productId: 0x0905, productName: '' })?.keys).toBe(8);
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
