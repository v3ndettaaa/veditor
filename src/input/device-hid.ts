import { matchModel, type Identity } from './device-models';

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
  usagePage?: number;
  usage?: number;
  children: Collection[];
  inputReports: { reportId: number; items: Item[] }[];
}
export interface Device extends Identity, EventTarget {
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
export function buttonFields(items: Item[]) {
  const fields: { bit: number; usage: number }[] = [];
  let offset = 0;
  for (const item of items) {
    if (!item.isConstant && !item.isArray && item.reportSize === 1) {
      for (let i = 0; i < item.reportCount; i++) {
        const usage = item.usages?.[i] ?? (item.usageMinimum ?? 0) + i;
        if (usage >>> 16 === 9 || [0xd0042, 0xd0044, 0xd0045, 0xd0046, 0xd005a].includes(usage))
          fields.push({ bit: offset + i, usage });
      }
    }
    offset += item.reportSize * item.reportCount;
  }
  return fields;
}
export function buttonBits(items: Item[]) {
  return buttonFields(items).map((f) => f.bit);
}
export function reportsOf(device: Device) {
  const reports = new Map<number, ReturnType<typeof buttonFields>>();
  function collect(collection: Collection) {
    for (const report of collection.inputReports ?? []) {
      const fields = buttonFields(report.items);
      // Top-level reports include nested fields. Don't replace their offsets
      // with offsets relative to a child collection.
      if (fields.length && !reports.has(report.reportId)) reports.set(report.reportId, fields);
    }
    for (const child of collection.children ?? []) collect(child);
  }
  for (const collection of device.collections ?? []) collect(collection);
  return reports;
}
export function hidSource(device: Device, reportId: number, bit: number) {
  return 'hid:' + deviceId(device) + ':' + reportId + ':' + bit;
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
    const reports = reportsOf(device);
    if (!reports.size) return;
    // hid-uclogic uses Tablet Pick for the second barrel switch. Use
    // pointer names for both paths so a learned press also consumes the
    // matching canvas event instead of invoking the default tool.
    const h610 = matchModel(device)?.id === 'H610X';
    const inputs = new Map<number, { bit: number; source: string }[]>();
    for (const [reportId, fields] of reports) {
      const stylus = h610 && fields.some((f) => f.usage === 0xd0042);
      inputs.set(
        reportId,
        fields.map(({ bit, usage }) => {
          let source = hidSource(device, reportId, bit);
          if (stylus && usage === 0xd0044) source = 'pen:2';
          if (stylus && (usage === 0xd0046 || usage === 0xd005a)) source = 'pen:1';
          if (stylus && usage === 0xd0042) source = 'pen:0';
          return { bit, source };
        })
      );
    }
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
        for (const { bit, source } of inputs.get(reportId) ?? []) {
          if (bit >> 3 >= data.byteLength) continue;
          const down = !!(data.getUint8(bit >> 3) & (1 << (bit % 8)));
          if (source === 'pen:0') continue; // tip must remain canvas-local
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
