import { afterEach, expect, it, vi } from 'vitest';
import { deviceControls } from '../src/input/device-controls';
import { performAction } from '../src/input/device-actions';
import { defaults } from '../src/input/device-models';
import { describeDevice, selectDevice } from '../src/input/device-discovery';
import type { Device } from '../src/input/device-hid';

vi.mock('../src/core/store', () => ({ store: { activeDocument: { id: 1 } } }));
vi.mock('../src/input/pointer-handler', () => ({ pointerHandler: { isPointerDown: false } }));
vi.mock('../src/input/device-actions', () => ({ performAction: vi.fn() }));

afterEach(() => {
  deviceControls.prefs = defaults();
  deviceControls.watch();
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
  p.bindings = { pad8: { tap: 'redo' }, pen1: { tap: 'undo' }, pen2: { tap: 'eraser' } };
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
  const pointer = (button: number, down: boolean) => {
    const event = Object.assign(new Event(down ? 'pointerdown' : 'pointerup', { cancelable: true }), {
      pointerType: 'pen',
      pointerId: 1,
      button,
      buttons: down ? (button === 2 ? 2 : 4) : 0,
    });
    Object.defineProperty(event, 'target', { value: canvas });
    win.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };
  hid(2);
  pointer(2, true);
  hid(0);
  pointer(2, false);
  pointer(1, true);
  hid(4);
  pointer(1, false);
  hid(0);
  expect(vi.mocked(performAction).mock.calls.map(([action]) => action)).toEqual(['redo', 'undo', 'eraser']);
});
