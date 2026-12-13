import type { Identity } from './device-models';

// WebHID is optional (notably absent on Safari, Firefox and some webviews).
// Only use declared one-bit buttons. Never interpret arbitrary vendor data,
// keyboard reports, coordinates or pressure as a button.
interface Item {
  reportSize: number;
  reportCount: number;
  isConstant: boolean;
  isArray: boolean;
  usages?: number[];
  usageMinimum?: number;
}
interface Collection {
  children: Collection[];
  inputReports: { reportId: number; items: Item[] }[];
}
interface Device extends Identity, EventTarget {
  opened: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  collections: Collection[];
}
interface Hid extends EventTarget {
  requestDevice(options: { filters: { usagePage: number; usage?: number }[] }): Promise<Device[]>;
  getDevices(): Promise<Device[]>;
}
export function hidApi() {
  return (navigator as Navigator & { hid?: Hid }).hid;
}
export function deviceId(d: Identity) {
  return [d.vendorId, d.productId, encodeURIComponent(d.productName)].join(':');
}
export function buttonBits(items: Item[]) {
  const bits: number[] = [];
  let offset = 0;
  for (const item of items) {
    if (!item.isConstant && !item.isArray && item.reportSize === 1) {
      for (let i = 0; i < item.reportCount; i++) {
        const usage = item.usages?.[i] ?? (item.usageMinimum ?? 0) + i;
        if (usage >>> 16 === 9 || [0xd0042, 0xd0044, 0xd0045, 0xd005a].includes(usage)) bits.push(offset + i);
      }
    }
    offset += item.reportSize * item.reportCount;
  }
  return bits;
}

export class ButtonReader {
  private handlers = new Map<Device, EventListener>();
  private pending = new Set<Device>();
  private down = new Map<Device, Set<string>>();
  private wanted = new Set<string>();
  constructor(private emit: (source: string, down: boolean, cancelled?: boolean) => void) {}

  private disconnect = (event: Event) => this.close((event as Event & { device: Device }).device);
  private connect = (event: Event) => {
    const device = (event as Event & { device: Device }).device;
    if (this.wanted.has(deviceId(device))) void this.open(device).catch(() => {});
  };

  sync(ids: Set<string>) {
    this.wanted = ids;
    const api = hidApi();
    if (!api) return;
    for (const device of this.handlers.keys()) if (!ids.has(deviceId(device))) this.close(device);
    api.removeEventListener('connect', this.connect);
    api.removeEventListener('disconnect', this.disconnect);
    if (!ids.size) return;
    api.addEventListener('connect', this.connect);
    api.addEventListener('disconnect', this.disconnect);
    void api
      .getDevices()
      .then((devices) => {
        for (const device of devices) {
          if (this.wanted.has(deviceId(device))) void this.open(device).catch(() => {});
        }
      })
      .catch(() => {});
  }

  private close(device: Device) {
    const listener = this.handlers.get(device);
    if (!listener) return;
    device.removeEventListener('inputreport', listener);
    this.handlers.delete(device);
    for (const source of this.down.get(device) ?? []) this.emit(source, false, true);
    this.down.delete(device);
    void device.close().catch(() => {});
  }

  private async open(device: Device) {
    if (this.handlers.has(device) || this.pending.has(device)) return;
    const reports = new Map<number, number[]>();
    function collect(collection: Collection) {
      for (const report of collection.inputReports) {
        const bits = buttonBits(report.items);
        if (bits.length) reports.set(report.reportId, bits);
      }
      collection.children.forEach(collect);
    }
    device.collections.forEach(collect);
    if (!reports.size) return;
    this.pending.add(device);
    try {
      if (!device.opened) await device.open();
      const id = deviceId(device);
      if (!this.wanted.has(id)) {
        await device.close();
        return;
      }
      const pressed = new Set<string>();
      this.down.set(device, pressed);
      const listener = (event: Event) => {
        const { reportId, data } = event as Event & { reportId: number; data: DataView };
        for (const bit of reports.get(reportId) ?? []) {
          if (bit >> 3 >= data.byteLength) continue;
          const down = !!(data.getUint8(bit >> 3) & (1 << (bit % 8)));
          const source = 'hid:' + id + ':' + reportId + ':' + bit;
          if (pressed.has(source) === down) continue;
          if (down) pressed.add(source);
          else pressed.delete(source);
          this.emit(source, down);
        }
      };
      device.addEventListener('inputreport', listener);
      this.handlers.set(device, listener);
    } finally {
      this.pending.delete(device);
    }
  }
}
