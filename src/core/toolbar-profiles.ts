import { toolbarGroups } from './toolbar-groups';
import { DEFAULT_TOOLBAR_ORDER } from './types';
import {
  CONFIGURABLE_CUSTOM_TOOLS,
  getToolSettingKeys,
  hasTouchInput,
  parsePersistedToolbarState,
  type PersistedToolbarState,
} from './toolbar-slots';

export interface ToolbarProfile {
  name: string;
  layout: PersistedToolbarState;
  groups?: string[][];
}
export const pinnedTools = ['hand', 'select'];
export const initialHidden = () =>
  DEFAULT_TOOLBAR_ORDER.filter((id) => !pinnedTools.includes(id) && !(id === 'finger-draw' && hasTouchInput()));

export function profileName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60)
    throw Error('Invalid profile name');
  return value.trim();
}

// Keep the original layout fields at the root for existing backups and older clients.
export function readToolbarProfiles(raw: string | null) {
  const current = parsePersistedToolbarState(raw);
  if (!current || !raw) return;
  const { name, others, groups } = JSON.parse(raw);
  const profiles: ToolbarProfile[] = [
    { name: typeof name === 'string' && name.trim() ? name : 'Default', layout: current, groups },
  ];
  if (Array.isArray(others))
    for (const entry of others) {
      if (typeof entry?.name !== 'string' || !entry.name.trim() || profiles.some((p) => p.name === entry.name))
        continue;
      const layout = parsePersistedToolbarState(JSON.stringify(entry.layout));
      if (layout) profiles.push({ name: entry.name, layout, groups: entry.groups });
    }
  return profiles;
}

export function exportProfile({ name, layout, groups }: ToolbarProfile) {
  return JSON.stringify(
    {
      version: 1,
      groups,
      name,
      tools: layout.order.filter((id) => !layout.hidden.includes(id)),
      customSlots: layout.customSlots.filter((slot) => !layout.hidden.includes(slot.id)),
    },
    null,
    2
  );
}

const choices: Record<string, string[]> = {
  drawingCursor: ['pen', 'dot', 'circle', 'crosshair'],
  highlighterCursor: ['rectangle', 'chisel', 'circle', 'crosshair', 'dot'],
  highlighterBlendMode: ['multiply', 'source-over'],
  highlighterTipShape: ['round', 'chisel', 'rectangle'],
  eraserCursor: ['circle', 'dot', 'crosshair', 'eraser'],
  eraserMode: ['stroke', 'object', 'pixel'],
  shapeStyle: ['solid', 'dotted', 'dashed'],
  textAlign: ['left', 'center', 'right'],
  penMode: ['basic', 'pressure', 'calligraphy'],
  measureUnit: ['mm', 'cm', 'm', 'in', 'ft', 'pt', 'px'],
  measureMode: ['measure-distance', 'measure-area', 'measure-angle'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validSetting(key: string, value: unknown): boolean {
  if (key === 'penPresets') {
    return (
      isRecord(value) &&
      Object.entries(value).every(
        ([mode, preset]) =>
          choices.penMode.includes(mode) &&
          isRecord(preset) &&
          Object.keys(preset).length === 2 &&
          validSetting('penWidth', preset.width) &&
          validSetting('penOpacity', preset.opacity)
      )
    );
  }
  if (choices[key]) return typeof value === 'string' && choices[key].includes(value);
  if (key.endsWith('Opacity'))
    return typeof value === 'number' && value >= (key === 'penOpacity' ? 0.05 : 0) && value <= 1;
  if (key.endsWith('Width') || key.endsWith('Size') || key === 'shapeCornerRadius' || key === 'measureScale') {
    return (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (key === 'shapeCornerRadius' ? value >= 0 : value > 0) &&
      (key === 'measureScale' || value <= 1000)
    );
  }
  if (key.endsWith('Color'))
    return typeof value === 'string' && /^(?:#[\da-f]{3,8}|transparent|rgba?\([\d.,%\s]+\))$/i.test(value);
  if (['noteAuthor', 'stampPreset', 'fontFamily'].includes(key))
    return typeof value === 'string' && value.length <= 200 && !/[<>";&\\]/.test(value);
  return typeof value === 'boolean';
}

export function importProfile(raw: string): ToolbarProfile {
  const invalid = (): never => {
    throw Error('Invalid toolbar profile');
  };
  if (raw.length > 1_000_000) invalid();
  const data = JSON.parse(raw);
  const name = profileName(data.name);
  if (
    (data.version !== undefined && data.version !== 1) ||
    !Array.isArray(data.tools) ||
    !Array.isArray(data.customSlots ?? []) ||
    new Set(data.tools).size !== data.tools.length
  )
    invalid();
  for (const slot of data.customSlots ?? []) {
    if (!isRecord(slot) || !isRecord(slot.settings) || (slot.options !== undefined && !isRecord(slot.options)))
      invalid();
  }
  const order = data.tools.map((id: unknown) => (id === 'pan' ? 'hand' : id));
  const parsed =
    parsePersistedToolbarState(JSON.stringify({ order, customSlots: data.customSlots })) ?? invalid();
  const known = new Set(parsed.order);
  if (
    parsed.customSlots.length !== (data.customSlots?.length ?? 0) ||
    order.some((id: unknown) => typeof id !== 'string' || !known.has(id)) ||
    new Set(order).size !== order.length
  )
    invalid();
  for (const slot of parsed.customSlots) {
    if (
      !/^slot_[\w-]+$/.test(slot.id) ||
      !order.includes(slot.id) ||
      !CONFIGURABLE_CUSTOM_TOOLS.includes(slot.tool)
    )
      invalid();
    const keys = new Set<string>(getToolSettingKeys(slot.tool));
    for (const [key, value] of Object.entries(slot.settings)) {
      if (!keys.has(key) || !validSetting(key, value)) invalid();
    }
    if (
      slot.options &&
      Object.entries(slot.options).some(
        ([k, v]) => !['snapAngle15', 'connectLines'].includes(k) || typeof v !== 'boolean'
      )
    )
      invalid();
  }
  const visible = new Set(order);
  parsed.hidden = parsed.order.filter((id) => !pinnedTools.includes(id) && !visible.has(id));
  const groups = toolbarGroups(order, data.groups, true);
  return { name, layout: parsed, groups };
}
