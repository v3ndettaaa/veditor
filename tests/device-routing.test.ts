import { afterEach, expect, it, vi } from 'vitest';
import { deviceControls } from '../src/input/device-controls';
import { performAction } from '../src/input/device-actions';
import { defaults } from '../src/input/device-models';
import { describeDevice, selectDevice } from '../src/input/device-discovery';
import type { Device } from '../src/input/device-hid';

const pointerState = vi.hoisted(() => ({ isPointerDown: false }));
vi.mock('../src/core/store', () => ({ store: { activeDocument: { id: 1 } } }));
vi.mock('../src/input/pointer-handler', () => ({ pointerHandler: pointerState }));
vi.mock('../src/input/device-actions', () => ({ performAction: vi.fn() }));

afterEach(() => {
  pointerState.isPointerDown = false;
  deviceControls.prefs = defaults();
  deviceControls.watch();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('runs assigned Linux keys and consumes each physical pen switch once across HID and pointer events', async () => {
  let pad: (key: number, down: boolean) => void = () => {};
  const watchHuionPad = vi.fn();
  const win = Object.assign(new EventTarget(), {
    __VEDITOR_ELECTRON__: {
      isElectron: true,
      platform: 'linux',
      watchHuionPad,
      onHuionPad: (receive: typeof pad) => {
        pad = receive;
        return () => {};
      },
    },
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { hasFocus: () => true, querySelector: () => null });
  class Canvas extends EventTarget {
    closest(selector: string) {
      return selector.includes('.pdf-page-container') ? this : null;
    }
  }
  vi.stubGlobal('Element', Canvas);
  const canvas = new Canvas();
  const pen = Object.assign(new EventTarget(), {
    productName: 'Huion TabletH610x',
    vendorId: 0x256c,
    productId: 0x64,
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
  vi.stubGlobal('navigator', { hid: Object.assign(new EventTarget(), { getDevices: async () => [pen] }) });
  const p = selectDevice(deviceControls.prefs, describeDevice([pen as unknown as Device], 'tablet'));
  // H610X on Linux reports the upper rocker as pen:2.
  p.bindings = { pad8: { tap: 'redo' }, pen1: { tap: 'eraser' }, pen2: { tap: 'undo' } };
  deviceControls.watch();
  await Promise.resolve();
  expect(watchHuionPad).toHaveBeenCalledWith(true);
  pad(8, true);
  pad(8, false);
  const hid = (value: number) =>
    pen.dispatchEvent(
      Object.assign(new Event('inputreport'), {
        reportId: 8,
        data: new DataView(Uint8Array.of(value).buffer),
      })
    );
  const pointer = (button: number, down: boolean, consumed = false) => {
    const event = Object.assign(new Event(down ? 'pointerdown' : 'pointerup', { cancelable: true }), {
      pointerType: 'pen',
      pointerId: 1,
      button,
      buttons: down ? (button === 2 ? 2 : button === 5 ? 32 : 4) : 0,
    });
    Object.defineProperty(event, 'target', { value: canvas });
    if (down && consumed) event.preventDefault();
    win.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(down || !consumed);
  };
  // A contact consumed by a tool popover must not start a mapped gesture.
  pointer(2, true, true);
  pointer(2, false, true);
  expect(performAction).toHaveBeenCalledTimes(1);
  hid(2);
  pointer(2, true);
  hid(0);
  pointer(2, false);
  pointer(1, true);
  hid(4);
  pointer(1, false);
  hid(0);
  expect(vi.mocked(performAction).mock.calls.map(([action]) => action)).toEqual(['redo', 'undo', 'eraser']);

  // Mapped barrel buttons and pad keys also work while writing (isPointerDown === true)
  // and hold-only gestures fire immediately without waiting 380ms.
  vi.useFakeTimers();
  const release = vi.fn();
  vi.mocked(performAction).mockClear().mockReturnValueOnce(release);
  p.bindings = { pen2: { hold: 'highlighter' }, pen1: { tap: 'undo' }, pad1: { tap: 'redo' } };
  deviceControls.watch();
  pointerState.isPointerDown = true;
  pad(-2, true);
  pointer(2, true);
  pointer(2, false);
  expect(performAction).toHaveBeenCalledWith('highlighter', true);
  const context = Object.assign(new Event('contextmenu', { cancelable: true }), {
    button: 2,
    pointerType: 'mouse',
  });
  Object.defineProperty(context, 'target', { value: canvas });
  win.dispatchEvent(context);
  expect(context.defaultPrevented).toBe(true);
  pad(-2, false);
  expect(release).toHaveBeenCalledOnce();
  for (const buttons of [4, 4, 0]) {
    const move = Object.assign(new Event('pointermove'), {
      button: -1,
      pointerType: 'pen',
      pointerId: 1,
      buttons,
    });
    Object.defineProperty(move, 'target', { value: canvas });
    win.dispatchEvent(move);
  }
  pad(1, true);
  pad(1, false);
  expect(vi.mocked(performAction).mock.calls).toEqual([
    ['highlighter', true],
    ['undo', false],
    ['redo', false],
  ]);
  pointer(5, true);
  pointer(5, false);
  expect(performAction).toHaveBeenCalledTimes(4);
  expect(performAction).toHaveBeenLastCalledWith('highlighter', true);
  const received = vi.fn();
  deviceControls.watch({ learning: false, receive: received, cancel: vi.fn() });
  pad(-1, true);
  pointerMonitor(1, true);
  pointerMonitor(1, false);
  pad(-1, false);
  expect(received.mock.calls).toEqual([['pen:1']]);
  function pointerMonitor(button: number, down: boolean) {
    const e = Object.assign(new Event(down ? 'pointerdown' : 'pointerup'), {
      pointerType: 'pen',
      pointerId: 1,
      button,
      buttons: down ? 4 : 0,
    });
    win.dispatchEvent(e);
  }
});

it('handles hover barrel buttons, contextmenu suppression, and Linux pad keys on non-H610X tablets (e.g. H640P)', async () => {
  let pad: (key: number, down: boolean) => void = () => {};
  const win = Object.assign(new EventTarget(), {
    __VEDITOR_ELECTRON__: {
      isElectron: true,
      platform: 'linux',
      watchHuionPad: vi.fn(),
      onHuionPad: (receive: typeof pad) => {
        pad = receive;
        return () => {};
      },
    },
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { hasFocus: () => true, querySelector: () => null });
  class Canvas extends EventTarget {
    closest(selector: string) {
      return selector.includes('.pdf-page-container') ? this : null;
    }
  }
  vi.stubGlobal('Element', Canvas);
  const canvas = new Canvas();
  vi.stubGlobal('navigator', { hid: Object.assign(new EventTarget(), { getDevices: async () => [] }) });

  const h640 = deviceControls.prefs.profiles.push({
    model: 'H640P',
    name: '',
    layout: { keys: 6, edge: 'left', barrel: 2, eraser: false, dpi: false },
    bindings: { pen1: { tap: 'undo' }, pen2: { tap: 'eraser' }, pad2: { tap: 'redo' } },
  }) - 1;
  deviceControls.prefs.active.tablet = h640;
  deviceControls.prefs.kind = 'tablet';
  vi.mocked(performAction).mockClear();
  deviceControls.watch();
  await Promise.resolve();

  pad(2, true);
  pad(2, false);

  for (const buttons of [2, 0, 4, 0]) {
    const move = Object.assign(new Event('pointermove', { cancelable: true }), {
      button: -1,
      pointerType: 'pen',
      pointerId: 7,
      buttons,
    });
    Object.defineProperty(move, 'target', { value: canvas });
    win.dispatchEvent(move);
  }

  const context = Object.assign(new Event('contextmenu', { cancelable: true }), {
    button: 2,
    pointerType: 'pen',
  });
  Object.defineProperty(context, 'target', { value: canvas });
  win.dispatchEvent(context);
  expect(context.defaultPrevented).toBe(true);
  expect(vi.mocked(performAction).mock.calls.map(([a]) => a)).toEqual(['redo', 'undo', 'eraser']);
});

it('routes native frame keys through discovered HID bindings and cancels holds on disconnect', () => {
  let pad = (_key: number, _down: boolean) => {};
  const win = Object.assign(new EventTarget(), {
    __VEDITOR_ELECTRON__: {
      isElectron: true, platform: 'linux', watchHuionPad: vi.fn(),
      onHuionPad: (fn: typeof pad) => { pad = fn; return () => {}; },
    },
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { hasFocus: () => true, querySelector: () => null });
  vi.stubGlobal('navigator', {});
  const p = deviceControls.prefs.profiles[0];
  p.hardware = { id: 'pad', interfaces: [], name: 'Pad', known: true, layout: p.layout, sources: { pad2: 'hid:pad:3:1' } };
  p.bindings.pad2 = { hold: 'highlighter' };
  const release = vi.fn();
  vi.mocked(performAction).mockClear().mockReturnValueOnce(release);
  deviceControls.watch();
  pad(2, true);
  pad(2, true);
  expect(performAction).toHaveBeenCalledExactlyOnceWith('highlighter', true);
  pad(0, false);
  expect(release).toHaveBeenCalledOnce();
});

it('captures assigned wheel actions in the viewport without blocking sidebar input', () => {
  const win = new EventTarget();
  const viewport = new EventTarget();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', {
    getElementById: (id: string) => id === 'app-viewport-container' ? viewport : null,
    querySelector: () => null,
  });
  class Canvas {
    closest(selector: string) {
      return selector.includes('.pdf-page-container') ? this : null;
    }
  }
  vi.stubGlobal('Element', Canvas);
  const listen = vi.spyOn(win, 'addEventListener');
  deviceControls.prefs.profiles[deviceControls.prefs.active.mouse].bindings.down = { tap: 'undo' };
  vi.mocked(performAction).mockClear();
  deviceControls.watch();
  expect(listen.mock.calls.some(([type]) => type === 'wheel')).toBe(false);
  const event = Object.assign(new Event('wheel', { cancelable: true }), { deltaY: 10 });
  Object.defineProperty(event, 'target', { value: new Canvas() });
  viewport.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(performAction).toHaveBeenCalledExactlyOnceWith('undo', false);
});
