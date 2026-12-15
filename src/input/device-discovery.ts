import { deviceId, reportsOf, hidSource, type Device } from './device-hid';
import {
  matchModel,
  models,
  profile,
  type DeviceKind,
  type Hardware,
  type Model,
  type Preferences,
} from './device-models';

export interface Discovery {
  hardware: Hardware;
  model: Model;
}

function isMouse(d: Device) {
  return d.collections?.some((c) => c.usagePage === 1 && c.usage === 2) || /\bmouse\b/i.test(d.productName);
}
function isPen(d: Device) {
  return (
    d.collections?.some((c) => c.usagePage === 13 && [1, 2, 0x20].includes(c.usage ?? 0)) ||
    /pen|tablet|stylus|digitizer|wacom|huion/i.test(d.productName)
  );
}

export function describeDevice(devices: Device[], fallback: DeviceKind): Discovery {
  // requestDevice may return several interfaces for one physical device.
  // Its first interface is often a generic mouse or a keyboard.
  const named = devices.find((d) => matchModel(d)?.kind === 'tablet') ?? devices.find((d) => matchModel(d));
  const primary = named ?? devices.find(isPen) ?? devices.find(isMouse) ?? devices[0];
  const known = matchModel(primary);
  const kind = known?.kind ?? (isPen(primary) ? 'tablet' : isMouse(primary) ? 'mouse' : fallback);
  const model = known ?? models.find((m) => m.id === kind)!;
  const layout = profile(model).layout;
  const sources: Record<string, string> = {};
  const switches = new Set<number>();
  const pad = new Map<number, string>();
  let mouseCount = 0,
    ambiguous = false;
  for (const device of devices) {
    for (const [reportId, fields] of reportsOf(device)) {
      // Pad reports often include digitizer status bits alongside Button usages.
      const penReport = fields.some(f => f.usage === 0xd0042);
      for (const { usage, bit } of fields) {
        if (usage === 0xd0044 || usage === 0xd005a) switches.add(usage);
        if (penReport && usage === 0xd0046) switches.add(0xd005a);
        if (!known && kind === 'tablet' && usage === 0xd0045) layout.eraser = true;
        if (usage >>> 16 !== 9 || penReport) continue;
        const n = usage & 0xffff;
        if (kind === 'mouse') {
          mouseCount = Math.max(mouseCount, n);
          continue;
        }
        if ((isMouse(device) && !device.collections.some(c => c.usagePage === 13)) || n < 1 || n > 24) continue;
        if (pad.has(n)) ambiguous = true;
        pad.set(n, hidSource(device, reportId, bit));
      }
    }
  }
  if (!known) {
    // Incomplete descriptors are common. Start with only reported controls,
    // never another tablet's six keys or a guessed pair of side switches.
    layout.keys = kind === 'mouse' ? Math.max(0, Math.min(24, mouseCount - 3)) : ambiguous ? 0 : pad.size;
    layout.barrel = kind === 'tablet' ? switches.size : 0;
  }
  if (kind === 'tablet' && !ambiguous && pad.size === layout.keys) {
    for (let i = 1; i <= layout.keys; i++) {
      if (!pad.has(i)) {
        ambiguous = true;
        break;
      }
    }
    if (!ambiguous) for (const [n, source] of pad) sources['pad' + n] = source;
  }
  // Keep pen tip and side switches on Pointer Events when available so
  // mapping a press can suppress the native context menu/drawing action.
  if (!known && switches.has(0xd005a) && !switches.has(0xd0044)) sources.pen1 = 'pen:1';
  const label = primary.productName?.trim() || devices.find((d) => d.productName?.trim())?.productName?.trim();
  const code = [primary.vendorId, primary.productId].map((n) => n.toString(16).padStart(4, '0')).join(':');
  const hardware: Hardware = {
    id: deviceId(primary),
    name: label || known?.name || 'HID ' + code,
    interfaces: [...new Set(devices.map(deviceId))],
    known: !!known,
    sources,
    layout,
  };
  return { hardware, model };
}

export function selectDevice(prefs: Preferences, detected: Discovery) {
  const { model, hardware } = detected;
  const active = prefs.active[model.kind];
  // Preserve learned gestures and layout corrections on re-detection.
  let index =
    prefs.profiles[active].hardware?.id === hardware.id
      ? active
      : prefs.profiles.findIndex((p) => p.hardware?.id === hardware.id);
  if (index < 0 && hardware.known) {
    const current = prefs.profiles[active];
    index =
      current.model === model.id && !current.hardware
        ? active
        : prefs.profiles.findIndex((p) => p.model === model.id && !p.hardware);
  }
  if (index < 0) {
    const fresh = profile(model);
    fresh.layout = { ...hardware.layout };
    index = prefs.profiles.push(fresh) - 1;
  }
  const p = prefs.profiles[index];
  if (p.hardware && p.model === model.id) {
    const prev = p.hardware.layout;
    if (p.layout.keys === prev.keys) p.layout.keys = hardware.layout.keys;
    if (p.layout.barrel === prev.barrel) p.layout.barrel = hardware.layout.barrel;
    if (p.layout.eraser === prev.eraser) p.layout.eraser = hardware.layout.eraser;
  }
  p.hardware = hardware;
  prefs.active[model.kind] = index;
  prefs.kind = model.kind;
  return p;
}
