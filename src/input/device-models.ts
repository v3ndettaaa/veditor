import { getElectronBridge } from '../core/platform';
export type DeviceKind = 'tablet' | 'mouse';
export type Edge = 'left' | 'right' | 'top';
export interface Layout {
  keys: number;
  edge: Edge;
  barrel: number;
  eraser: boolean;
  dpi: boolean;
}
export interface Model extends Layout {
  id: string;
  name: string;
  kind: DeviceKind;
  vendor?: number;
  products?: number[];
}
function tablet(
  id: string,
  name: string,
  keys: number,
  edge: Edge,
  vendor?: number,
  ...products: number[]
): Model {
  return { id, name, keys, edge, vendor, products, kind: 'tablet', barrel: 2, eraser: false, dpi: false };
}
function mouse(
  id: string,
  name: string,
  keys: number,
  dpi = false,
  vendor?: number,
  ...products: number[]
): Model {
  return { id, name, keys, dpi, vendor, products, edge: 'left', barrel: 0, eraser: false, kind: 'mouse' };
}

// Pad key counts, edges and USB IDs cross-checked against linuxwacom/libwacom.
// Huion shares product IDs across models. Only match explicit model names there.
export const models: Model[] = [
  tablet('tablet', 'Custom tablet', 6, 'left'),
  tablet('stylus', 'Stylus', 0, 'left'),
  tablet('CTL-4100', 'Wacom Intuos S · CTL-4100', 4, 'top', 0x056a, 0x374),
  tablet('CTL-4100WL', 'Wacom Intuos S · CTL-4100WL', 4, 'top', 0x056a, 0x376, 0x377, 0x3c5, 0x3c6),
  tablet('CTL-6100', 'Wacom Intuos M · CTL-6100', 4, 'top', 0x056a, 0x375),
  tablet('CTL-6100WL', 'Wacom Intuos M · CTL-6100WL', 4, 'top', 0x056a, 0x378, 0x379, 0x3c7, 0x3c8),
  tablet('CTL-472', 'One by Wacom S · CTL-472', 0, 'left', 0x056a, 0x37a),
  tablet('CTL-672', 'One by Wacom M · CTL-672', 0, 'left', 0x056a, 0x37b),
  tablet('H420', 'Huion H420', 3, 'left', 0x256c),
  tablet('H420X', 'Huion Inspiroy H420X', 0, 'left', 0x256c),
  tablet('H430P', 'Huion Inspiroy H430P', 4, 'top', 0x256c),
  tablet('HS64', 'Huion HS64', 4, 'top', 0x256c),
  tablet('H610X', 'Huion Inspiroy H610X', 8, 'left', 0x256c),
  tablet('H1060P', 'Huion H1060P', 12, 'left', 0x256c),
  tablet('GS1331', 'Huion Kamvas 13 · GS1331', 8, 'left', 0x256c),
  tablet('GS1562', 'Huion Kamvas 16 · GS1562', 10, 'left', 0x256c),
  tablet('CT1060', 'XP-Pen Deco Fun L · CT1060', 0, 'left', 0x28bd, 0x932),
  tablet('H640P', 'Huion H640P', 6, 'left', 0x256c),
  tablet('H950P', 'Huion H950P', 8, 'left', 0x256c),
  tablet('deco01v2', 'XP-Pen Deco 01 V2', 8, 'left', 0x28bd, 0x905),
  tablet('mini4', 'XP-Pen Deco mini4', 6, 'left', 0x28bd, 0x929),
  tablet('mini7', 'XP-Pen Deco mini7', 8, 'left', 0x28bd, 0x928),
  tablet('decoL', 'XP-Pen Deco L', 8, 'left', 0x28bd, 0x935),
  mouse('mouse', 'Custom mouse', 2),
  mouse('standard', 'Standard mouse', 0),
  mouse('G203', 'Logitech G203 LIGHTSYNC', 2, true, 0x046d, 0xc092),
];

export interface Identity {
  vendorId: number;
  productId: number;
  productName: string;
}
export function matchModel(device: Identity): Model | undefined {
  // Several receivers expose one PID for multiple variants. Prefer a
  // complete model token, never a substring (e.g. H420 inside H420X).
  const name = (device.productName || '')
    .normalize('NFKC')
    .replace(/(tablet|inspiroy|huion)(?=[a-z]+[0-9])/gi, '$1 ')
    .replace(/HUION[_ -]T(?:212|229)\b/i, 'H610X')
    .replace(/\bH[ _-]+(?=\d)/gi, 'H');
  const vendor = device.vendorId;
  const candidates = models.filter(
    (m) => m.vendor !== undefined && (m.vendor === vendor || (vendor === 0x2d1f && m.vendor === 0x056a))
  );
  const explicit = candidates.filter((m) => {
    const pattern = m.id
      .replace('-', '[ _-]?')
      .replace('deco01v2', 'deco[ _-]?01[ _-]?v2')
      .replace('decoL', 'deco[ _-]?l')
      .replace('mini', 'mini[ _-]?');
    return new RegExp('(?:^|[^a-z0-9])' + pattern + '(?![a-z0-9])', 'i').test(name);
  });
  if (explicit.length) return explicit.length === 1 ? explicit[0] : undefined;
  return candidates.find((m) => m.products?.includes(device.productId));
}

export interface Control {
  id: string;
  en: string;
  fa: string;
  source?: string;
}
export function controls(kind: DeviceKind, layout: Layout): Control[] {
  const result: Control[] = [];
  const add = (id: string, en: string, fa: string, source?: string) => result.push({ id, en, fa, source });
  if (kind === 'mouse') {
    add('left', 'Left click', 'کلیک چپ', 'mouse:0');
    add('right', 'Right click', 'کلیک راست', 'mouse:2');
    add('middle', 'Wheel click', 'کلیک چرخ', 'mouse:1');
    add('up', 'Scroll up', 'اسکرول بالا', 'wheel:up');
    add('down', 'Scroll down', 'اسکرول پایین', 'wheel:down');
    if (layout.dpi) add('dpi', 'DPI button', 'دکمهٔ DPI');
    for (let i = 1; i <= layout.keys; i++) {
      add('side' + i, 'Side ' + i, 'کناری ' + i, i <= 2 ? 'mouse:' + (i + 2) : undefined);
    }
  } else {
    add('tip', 'Pen tip', 'نوک قلم', 'pen:0');
    for (let i = 1; i <= layout.barrel; i++) {
      const en = layout.barrel === 2 ? (i === 1 ? 'Pen 1 (Lower)' : 'Pen 2 (Upper)') : 'Pen ' + i;
      const fa = layout.barrel === 2 ? (i === 1 ? 'قلم ۱ (پایین)' : 'قلم ۲ (بالا)') : 'قلم ' + i;
      add('pen' + i, en, fa, ['pen:2', 'pen:1'][i - 1]);
    }
    if (layout.eraser) add('tail', 'Eraser end', 'ته قلم', 'pen:5');
    for (let i = 1; i <= layout.keys; i++) add('pad' + i, 'Pad ' + i, 'صفحه ' + i);
  }
  return result;
}

export type Gesture = 'tap' | 'double' | 'hold';
export interface Binding {
  source?: string;
  tap?: string;
  double?: string;
  hold?: string;
}
export interface Hardware {
  id: string;
  name: string;
  interfaces: string[];
  sources: Record<string, string>;
  layout: Layout;
  known: boolean;
}
export interface Profile {
  hardware?: Hardware;
  model: string;
  name: string;
  layout: Layout;
  bindings: Record<string, Binding>;
}
export interface Preferences {
  profiles: Profile[];
  active: Record<DeviceKind, number>;
  kind: DeviceKind;
}
export function profile(model: Model, name = ''): Profile {
  const { keys, edge, barrel, eraser, dpi } = model;
  return { model: model.id, name, layout: { keys, edge, barrel, eraser, dpi }, bindings: {} };
}
export function defaults(): Preferences {
  return {
    profiles: [profile(models[0]), profile(models.find((m) => m.id === 'mouse')!)],
    active: { tablet: 0, mouse: 1 },
    kind: 'tablet',
  };
}
export function sourceOf(p: Profile, c: Control) {
  const learned = p.bindings[c.id]?.source;
  // Profiles saved before the Linux barrel switches used pointer names
  // can still carry the raw report-8 bit for the same physical switch.
  if (p.model === 'H610X' && learned && p.hardware?.interfaces.some((id) => learned === 'hid:' + id + ':8:1'))
    return 'pen:2';
  // Keep raw HID, evdev and Pointer Event identities stable. Apply the
  // physical rocker order only when the user has not calibrated it.
  if ((c.id === 'pen1' || c.id === 'pen2') && !learned && !p.hardware?.sources[c.id]) {
    const other = p.bindings[c.id === 'pen1' ? 'pen2' : 'pen1']?.source;
    if (other === 'pen:1') return 'pen:2';
    if (other === 'pen:2') return 'pen:1';
    const reversed = p.model === 'H610X' && getElectronBridge()?.platform === 'linux';
    return (c.id === 'pen1') !== reversed ? 'pen:2' : 'pen:1';
  }
  const padMatch = /^pad(\d+)$/.exec(c.id);
  if (
    padMatch &&
    Number(padMatch[1]) >= 1 &&
    Number(padMatch[1]) <= 24 &&
    !learned &&
    !p.hardware?.sources[c.id] && p.model !== 'stylus'
  ) {
    const bridge = getElectronBridge();
    if (bridge?.platform === 'linux' && bridge.watchHuionPad) return 'huion:' + padMatch[1];
  }
  return learned ?? p.hardware?.sources[c.id] ?? c.source ?? '';
}
/** Swap physical switches without moving their tap, double or hold actions. */
export function swapPenInputs(p: Profile) {
  const buttons = controls('tablet', p.layout).filter(c => c.id === 'pen1' || c.id === 'pen2');
  if (buttons.length !== 2) return;
  const [lower, upper] = buttons.map(c => sourceOf(p, c));
  (p.bindings.pen1 ??= {}).source = upper;
  (p.bindings.pen2 ??= {}).source = lower;
}

export function mapped(b?: Binding) {
  return !!(b?.tap || b?.double || b?.hold);
}
export function activeControls(prefs: Preferences) {
  return (['tablet', 'mouse'] as const).flatMap((kind) => {
    const p = prefs.profiles[prefs.active[kind]];
    return controls(kind, p.layout).map((c) => ({ p, c, source: sourceOf(p, c), binding: p.bindings[c.id] }));
  });
}
export function readPrefs(raw: string | null): Preferences {
  try {
    const prefs: Preferences = JSON.parse(raw || 'null');
    if (!['tablet', 'mouse'].includes(prefs.kind) || !Array.isArray(prefs.profiles)) return defaults();
    for (const p of prefs.profiles) {
      const h = p.hardware;
      if (
        h &&
        (typeof h.name !== 'string' ||
          typeof h.id !== 'string' ||
          !Array.isArray(h.interfaces) ||
          !h.interfaces.every((i) => typeof i === 'string') ||
          !h.sources ||
          !Object.values(h.sources).every((v) => typeof v === 'string') ||
          !h.layout ||
          !Number.isInteger(h.layout.keys) ||
          h.layout.keys < 0 ||
          h.layout.keys > 24 ||
          !Number.isInteger(h.layout.barrel) ||
          h.layout.barrel < 0 ||
          h.layout.barrel > 4)
      )
        delete p.hardware;
      const layout = p.layout;
      if (
        !models.some((m) => m.id === p.model) ||
        typeof p.name !== 'string' ||
        !Number.isInteger(layout.keys) ||
        layout.keys < 0 ||
        layout.keys > 24 ||
        !Number.isInteger(layout.barrel) ||
        layout.barrel < 0 ||
        layout.barrel > 4 ||
        !['left', 'right', 'top'].includes(layout.edge) ||
        !p.bindings ||
        !Object.values(p.bindings).every(
          (b) => b && typeof b === 'object' && Object.values(b).every((v) => typeof v === 'string')
        )
      )
        return defaults();
    }
    for (const kind of ['tablet', 'mouse'] as const) {
      const active = prefs.profiles[prefs.active[kind]];
      if (!models.some((m) => m.kind === kind && m.id === active.model)) return defaults();
    }
    return prefs;
  } catch {
    return defaults();
  }
}
