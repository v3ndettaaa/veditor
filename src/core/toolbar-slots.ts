/**
 * Pure, framework-free logic for unlimited custom toolbar tool slots.
 *
 * Each custom slot stores its own independent subset of ToolSettings (plus
 * per-tool drawing options for segment shapes) and can be ordered, toggled,
 * renamed, or deleted freely alongside built-in toolbar tools.
 */

import {
  DEFAULT_TOOLBAR_ORDER,
  SEGMENT_TOOLS,
  ToolOptionKey,
  ToolSettings,
  ToolType,
  toolbarFamily,
} from './types';

export const CUSTOM_SLOT_PREFIX = 'slot_';

export interface CustomToolbarSlot {
  /** Unique persistent ID prefixed with `slot_`. */
  id: string;
  /** Underlying functional tool type. */
  tool: ToolType;
  /** Optional custom display name (empty falls back to numbered tool label). */
  label: string;
  /** Independent saved ToolSettings values owned by this slot. */
  settings: Partial<ToolSettings>;
  /** Independent per-tool segment options (snapAngle15, connectLines). */
  options?: Partial<Record<ToolOptionKey, boolean>>;
  /** Creation timestamp in ms. */
  createdAt: number;
}

export interface PersistedToolbarState {
  activeId?: string;
  workingSlots?: Record<string, Pick<CustomToolbarSlot, 'settings' | 'options'>>;
  order: string[];
  hidden: string[];
  customSlots: CustomToolbarSlot[];
  builtinSnapshots: Record<string, {
    settings: Partial<ToolSettings>;
    options?: Partial<Record<ToolOptionKey, boolean>>;
  }>;
}

/** Tools that carry customizable per-slot settings and appear in the Add Tool studio picker. */
export const CONFIGURABLE_CUSTOM_TOOLS: ToolType[] = [
  'pen',
  'highlighter',
  'eraser',
  'rectangle',
  'ellipse',
  'line',
  'arrow',
  'polygon',
  'text',
  'sticky-note',
  'stamp',
  'measure-distance',
];

export function hasTouchInput(): boolean {
  return typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;
}

const BUILTIN_SET = new Set<string>(DEFAULT_TOOLBAR_ORDER);

export function isCustomToolbarSlotId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(CUSTOM_SLOT_PREFIX);
}

/**
 * Canonical settings group key for built-in snapshot isolation.
 * Every shape tool maintains its own independent group; measurement modes share `measure*` keys.
 */
export function getToolSettingsGroup(tool: ToolType): string {
  if (tool === 'measure-distance' || tool === 'measure-area' || tool === 'measure-angle') {
    return 'measure';
  }
  return tool;
}

/** ToolSettings keys owned by a given tool type. */
export function getToolSettingKeys(tool: ToolType): Array<keyof ToolSettings> {
  switch (tool) {
    case 'pen':
      return ['penColor', 'penWidth', 'penOpacity','penMode','penPresets','drawingCursor'];
    case 'highlighter':
      return [
        'highlighterColor',
        'highlighterWidth',
        'highlighterOpacity',
        'highlighterBlendMode',
        'highlighterStraightLine',
        'highlighterPressureEnabled',
        'highlighterTipShape',
        'highlighterCursor',
      ];
    case 'eraser':
      return ['eraserMode', 'eraserWidth', 'eraserCursor'];
    case 'rectangle':
      return [
        'shapeColor',
        'shapeFillColor',
        'shapeFillOpacity',
        'shapeWidth',
        'shapeOutline',
        'shapeHighlightMode',
        'shapeStyle',
        'shapeCornerRadius',
        'rectangleSquareMode',
      ];
    case 'polygon':
    case 'freeform-shape':
      return [
        'shapeColor',
        'shapeFillColor',
        'shapeFillOpacity',
        'shapeWidth',
        'shapeOutline',
        'shapeHighlightMode',
        'shapeStyle',
        'shapeCornerRadius',
      ];
    case 'ellipse':
      return [
        'shapeColor',
        'shapeFillColor',
        'shapeFillOpacity',
        'shapeWidth',
        'shapeOutline',
        'shapeHighlightMode',
        'shapeStyle',
        'ellipseCircleMode',
      ];
    case 'line':
    case 'arrow':
      return ['shapeColor', 'shapeWidth', 'shapeStyle'];
    case 'text':
      return ['textColor', 'textBgColor', 'fontSize', 'fontFamily', 'textAlign'];
    case 'sticky-note':
      return ['noteColor', 'noteTextColor', 'noteFontSize', 'noteAuthor', 'fontFamily'];
    case 'link':
      return ['linkColor', 'linkStyle'];
    case 'stamp':
      return ['stampPreset'];
    case 'measure-distance':
    case 'measure-area':
    case 'measure-angle':
      return ['measureMode', 'measureUnit', 'measureScale'];
    default:
      return [];
  }
}

/** All ToolSettings keys for a tool's built-in snapshot group (covers full shape/measure set). */
export function getGroupSettingKeys(group: string): Array<keyof ToolSettings> {
  if (group === 'shape') {
    return [
      'shapeColor',
      'shapeFillColor',
      'shapeFillOpacity',
      'shapeWidth',
      'shapeOutline',
      'shapeHighlightMode',
      'shapeStyle',
      'shapeCornerRadius',
      'rectangleSquareMode',
      'ellipseCircleMode',
    ];
  }
  if (group === 'measure') {
    return ['measureMode', 'measureUnit', 'measureScale'];
  }
  return getToolSettingKeys(group as ToolType);
}

/** Extracts only the ToolSettings fields owned by `tool` (or its snapshot group). */
export function extractToolSettingsSnapshot(
  tool: ToolType,
  source: ToolSettings,
  useGroupKeys: boolean = false
): Partial<ToolSettings> {
  const keys = useGroupKeys
    ? getGroupSettingKeys(getToolSettingsGroup(tool))
    : getToolSettingKeys(tool);
  const out: Partial<ToolSettings> = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      (out as Record<string, unknown>)[key] = source[key];
    }
  }
  return out;
}

/** Extracts per-tool segment drawing options (`snapAngle15`, `connectLines`) if applicable. */
export function extractToolOptionsSnapshot(
  tool: ToolType,
  source: ToolSettings
): Partial<Record<ToolOptionKey, boolean>> | undefined {
  if (!SEGMENT_TOOLS.includes(tool)) return undefined;
  return {
    snapAngle15: source.snapAngle15?.[tool] === true,
    connectLines: source.connectLines?.[tool] === true,
  };
}

/** Returns a safe unique ID for a new custom toolbar slot. */
export function generateCustomSlotId(
  tool: ToolType,
  existingIds: Iterable<string>
): string {
  const used = new Set(existingIds);
  const safeTool = tool.replace(/[^a-z0-9]/gi, '');
  let attempt = 0;
  while (attempt < 1000) {
    const stamp = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 7);
    const id = `${CUSTOM_SLOT_PREFIX}${safeTool}_${stamp}_${rand}`;
    if (!used.has(id)) return id;
    attempt++;
  }
  return `${CUSTOM_SLOT_PREFIX}${safeTool}_${Date.now()}_${used.size + 1}`;
}

/** Suggests a clean default color rotation when adding multiple slots of the same color tool. */
const PEN_COLOR_ROTATION = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#000000', '#ec4899'];
const HL_COLOR_ROTATION = ['#fef08a', '#86efac', '#f472b6', '#7dd3fc', '#fdba74', '#d8b4fe'];
const NOTE_COLOR_ROTATION = ['#ebd09e', '#fef08a', '#bbf7d0', '#bfdbfe', '#fbcfe8', '#ddd6fe'];

export function suggestNextColorForTool(
  tool: ToolType,
  existingSlots: CustomToolbarSlot[],
  currentBaseColor?: string
): string | null {
  let palette: string[] | null = null;
  if (tool === 'pen' || tool === 'rectangle' || tool === 'ellipse' || tool === 'line' || tool === 'arrow' || tool === 'polygon' || tool === 'text') {
    palette = PEN_COLOR_ROTATION;
  } else if (tool === 'highlighter') {
    palette = HL_COLOR_ROTATION;
  } else if (tool === 'sticky-note') {
    palette = NOTE_COLOR_ROTATION;
  }
  if (!palette) return null;

  const usedColors = new Set<string>();
  if (currentBaseColor) usedColors.add(currentBaseColor.toLowerCase());
  for (const slot of existingSlots) {
    if (slot.tool !== tool) continue;
    const c = getSlotPrimaryColor(slot);
    if (c) usedColors.add(c.toLowerCase());
  }
  for (const candidate of palette) {
    if (!usedColors.has(candidate.toLowerCase())) return candidate;
  }
  const sameCount = existingSlots.filter((s) => s.tool === tool).length;
  return palette[sameCount % palette.length];
}

/** Creates a new CustomToolbarSlot seeded from `baseSettings` plus any explicit overrides. */
export function createCustomToolbarSlot(
  tool: ToolType,
  existingSlots: CustomToolbarSlot[],
  baseSettings: ToolSettings,
  overrides?: {
    label?: string;
    settings?: Partial<ToolSettings>;
    options?: Partial<Record<ToolOptionKey, boolean>>;
  }
): CustomToolbarSlot {
  const id = generateCustomSlotId(tool, existingSlots.map((s) => s.id));
  const snapshot = extractToolSettingsSnapshot(tool, baseSettings, false);
  const mergedSettings: Partial<ToolSettings> = {
    ...snapshot,
    ...(overrides?.settings ?? {}),
  };
  const baseOpts = extractToolOptionsSnapshot(tool, baseSettings);
  const mergedOpts =
    baseOpts || overrides?.options
      ? { ...(baseOpts ?? {}), ...(overrides?.options ?? {}) }
      : undefined;

  return {
    id,
    tool,
    label: (overrides?.label ?? '').trim(),
    settings: mergedSettings,
    ...(mergedOpts ? { options: mergedOpts } : {}),
    createdAt: Date.now(),
  };
}

/** Inserts a newly added custom slot right after the last existing slot of the same tool (or the built-in tool). */
export function insertSlotInOrder(
  order: string[],
  tool: ToolType,
  newSlotId: string,
  slotsById: Map<string, CustomToolbarSlot>
): string[] {
  const next = order.filter((id) => id !== newSlotId);
  let insertAfterIdx = -1;
  for (let i = 0; i < next.length; i++) {
    const id = next[i];
    if (id === tool) {
      insertAfterIdx = i;
    } else {
      const slot = slotsById.get(id);
      if (slot && slot.tool === tool) {
        insertAfterIdx = i;
      }
    }
  }
  if (insertAfterIdx >= 0) {
    next.splice(insertAfterIdx + 1, 0, newSlotId);
  } else {
    next.push(newSlotId);
  }
  return next;
}

/** Normalizes toolbar order against built-in tools + existing custom slots (deduped, unknowns dropped, missing appended). */
export function normalizeToolbarOrder(
  order: string[],
  customSlotIds: string[]
): string[] {
  const known = new Set<string>([...DEFAULT_TOOLBAR_ORDER, ...customSlotIds]);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const id of order) {
    if (known.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of DEFAULT_TOOLBAR_ORDER) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of customSlotIds) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Reorders a toolbar ID array by moving `draggedId` to `targetIndex`
 * (0-based insertion slot in the resulting array). Returns a new array.
 */
export function reorderToolbarIds(
  ids: string[],
  draggedId: string,
  targetIndex: number
): string[] {
  const fromIdx = ids.indexOf(draggedId);
  if (fromIdx === -1) return [...ids];
  const clampedTarget = Math.max(0, Math.min(ids.length - 1, Math.round(targetIndex)));
  if (fromIdx === clampedTarget) return [...ids];
  const next = [...ids];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(clampedTarget, 0, moved);
  return next;
}

/** Resolves the visual separator family for any built-in tool or custom slot. */
export function resolveToolbarItemFamily(
  id: string,
  slotsById: Map<string, CustomToolbarSlot>
): string {
  const slot = slotsById.get(id);
  const tool: ToolType = slot ? slot.tool : (id as ToolType);
  return toolbarFamily(tool);
}

/** Primary swatch color for a custom slot (for live toolbar dot + Settings preview). */
export function getSlotPrimaryColor(slot: CustomToolbarSlot): string | null {
  const s = slot.settings;
  switch (slot.tool) {
    case 'pen':
      return s.penColor || null;
    case 'highlighter':
      return s.highlighterColor || null;
    case 'rectangle':
    case 'ellipse':
    case 'line':
    case 'arrow':
    case 'polygon':
    case 'freeform-shape':
      return s.shapeColor || null;
    case 'text':
      return s.textColor || null;
    case 'sticky-note':
      return s.noteColor || null;
    case 'link':
      return s.linkColor || null;
    default:
      return null;
  }
}

/** Compact 1–3 character badge for distinguishing multiple slots of the same tool on the toolbar. */
export function getSlotMicroBadge(slot: CustomToolbarSlot): string | null {
  const s = slot.settings;
  switch (slot.tool) {
    case 'pen':
      return s.penWidth !== undefined ? String(s.penWidth) : null;
    case 'highlighter':
      return s.highlighterWidth !== undefined ? String(s.highlighterWidth) : null;
    case 'eraser':
      return s.eraserWidth !== undefined ? String(s.eraserWidth) : null;
    case 'rectangle':
    case 'ellipse':
    case 'line':
    case 'arrow':
    case 'polygon':
    case 'freeform-shape':
      return s.shapeWidth !== undefined ? String(s.shapeWidth) : null;
    case 'text':
      return s.fontSize !== undefined ? String(s.fontSize) : null;
    case 'sticky-note':
      return s.noteFontSize !== undefined ? String(s.noteFontSize) : null;
    case 'stamp':
      return s.stampPreset ? s.stampPreset.slice(0, 2).toUpperCase() : null;
    case 'measure-distance':
    case 'measure-area':
    case 'measure-angle':
      return s.measureUnit || null;
    default:
      return null;
  }
}

/** Quiet, unboxed tabular summary string for Settings → Toolbar rows. */
export function formatSlotSummary(
  slot: CustomToolbarSlot,
  lang: 'en' | 'fa' = 'en'
): string {
  const s = slot.settings;
  const parts: string[] = [];
  switch (slot.tool) {
    case 'pen':
      if (s.penWidth !== undefined) parts.push(`${s.penWidth}px`);
      if (s.penColor) parts.push(s.penColor.toUpperCase());
      break;
    case 'highlighter':
      if (s.highlighterWidth !== undefined) parts.push(`${s.highlighterWidth}px`);
      if (s.highlighterOpacity !== undefined) parts.push(`${Math.round(s.highlighterOpacity * 100)}%`);
      if (s.highlighterColor) parts.push(s.highlighterColor.toUpperCase());
      break;
    case 'eraser': {
      const modeLabel =
        s.eraserMode === 'object'
          ? (lang === 'fa' ? 'شیء' : 'Object')
          : s.eraserMode === 'pixel'
            ? (lang === 'fa' ? 'پیکسلی' : 'Pixel')
            : (lang === 'fa' ? 'خطی' : 'Stroke');
      parts.push(modeLabel);
      if (s.eraserWidth !== undefined) parts.push(`${s.eraserWidth}px`);
      break;
    }
    case 'rectangle':
    case 'ellipse':
    case 'line':
    case 'arrow':
    case 'polygon':
    case 'freeform-shape':
      if (slot.tool === 'rectangle' && s.rectangleSquareMode) {
        parts.push(lang === 'fa' ? 'مربع' : 'Square');
      }
      if (slot.tool === 'ellipse' && s.ellipseCircleMode) {
        parts.push(lang === 'fa' ? 'دایره' : 'Circle');
      }
      if (
        (slot.tool === 'rectangle' || slot.tool === 'ellipse' || slot.tool === 'polygon' || slot.tool === 'freeform-shape') &&
        s.shapeHighlightMode
      ) {
        parts.push(lang === 'fa' ? 'هایلایت' : 'Highlight');
      }
      if (s.shapeWidth !== undefined) parts.push(`${s.shapeWidth}px`);
      if (s.shapeStyle && s.shapeStyle !== 'solid') {
        parts.push(
          s.shapeStyle === 'dashed'
            ? (lang === 'fa' ? 'خط‌چین' : 'Dashed')
            : (lang === 'fa' ? 'نقطه‌چین' : 'Dotted')
        );
      }
      if (s.shapeColor) parts.push(s.shapeColor.toUpperCase());
      break;
    case 'text':
      if (s.fontSize !== undefined) parts.push(`${s.fontSize}px`);
      if (s.textColor) parts.push(s.textColor.toUpperCase());
      break;
    case 'sticky-note':
      if (s.noteFontSize !== undefined) parts.push(`${s.noteFontSize}px`);
      if (s.noteColor) parts.push(s.noteColor.toUpperCase());
      break;
    case 'stamp':
      if (s.stampPreset) parts.push(s.stampPreset.replace('_', ' '));
      break;
    case 'measure-distance':
    case 'measure-area':
    case 'measure-angle':
      if (s.measureMode) {
        const mLabel =
          s.measureMode === 'measure-area'
            ? (lang === 'fa' ? 'مساحت' : 'Area')
            : s.measureMode === 'measure-angle'
              ? (lang === 'fa' ? 'زاویه' : 'Angle')
              : (lang === 'fa' ? 'فاصله' : 'Distance');
        parts.push(mLabel);
      }
      if (s.measureUnit) parts.push(s.measureUnit);
      break;
    default:
      break;
  }
  return parts.join(' · ');
}

/** Validates & hydrates persisted toolbar JSON (backward compatible with legacy `{ order, hidden }`). */
export function parsePersistedToolbarState(raw: string | null): PersistedToolbarState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedToolbarState>;
    const rawSlots = Array.isArray(parsed.customSlots) ? parsed.customSlots : [];
    const customSlots: CustomToolbarSlot[] = [];
    const seenSlotIds = new Set<string>();

    for (const item of rawSlots) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.id !== 'string' ||
        !isCustomToolbarSlotId(item.id) ||
        seenSlotIds.has(item.id) ||
        typeof item.tool !== 'string' ||
        !BUILTIN_SET.has(item.tool)
      ) {
        continue;
      }
      seenSlotIds.add(item.id);
      customSlots.push({
        id: item.id,
        tool: item.tool as ToolType,
        label: typeof item.label === 'string' ? item.label.trim() : '',
        settings: item.settings && typeof item.settings === 'object' ? { ...item.settings } : {},
        ...(item.options && typeof item.options === 'object' ? { options: { ...item.options } } : {}),
        createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      });
    }

    const customIds = customSlots.map((s) => s.id);
    const known = new Set<string>([...DEFAULT_TOOLBAR_ORDER, ...customIds]);
    const order = Array.isArray(parsed.order)
      ? normalizeToolbarOrder(parsed.order.filter((x): x is string => typeof x === 'string'), customIds)
      : normalizeToolbarOrder([...DEFAULT_TOOLBAR_ORDER], customIds);
    const hidden = Array.isArray(parsed.hidden)
      ? [...new Set(parsed.hidden.filter((x): x is string => typeof x === 'string' && known.has(x)))]
      : [];

    // Older profiles have no visibility preference for the finger toggle.
    if (Array.isArray(parsed.order) && !parsed.order.includes('finger-draw') &&
        !hasTouchInput() && !hidden.includes('finger-draw')) {
      hidden.push('finger-draw');
    }

    const builtinSnapshots: PersistedToolbarState['builtinSnapshots'] = {};
    if (parsed.builtinSnapshots && typeof parsed.builtinSnapshots === 'object') {
      for (const [k, v] of Object.entries(parsed.builtinSnapshots)) {
        if (v && typeof v === 'object' && v.settings && typeof v.settings === 'object') {
          builtinSnapshots[k] = {
            settings: { ...v.settings },
            ...(v.options && typeof v.options === 'object' ? { options: { ...v.options } } : {}),
          };
        }
      }
    }

    const workingSlots: NonNullable<PersistedToolbarState['workingSlots']> = {};
    for (const { id, tool } of customSlots) {
      const edit = parsed.workingSlots?.[id];
      if (!edit?.settings || typeof edit.settings !== 'object') continue;
      const settings = Object.fromEntries(getToolSettingKeys(tool)
        .filter(key => Object.hasOwn(edit.settings, key)).map(key => [key, edit.settings[key]]));
      workingSlots[id] = { settings, ...(edit.options ? { options: edit.options } : {}) };
    }
    return {
      order, hidden, customSlots, builtinSnapshots,
      ...(typeof parsed.activeId === 'string' && known.has(parsed.activeId) ? { activeId: parsed.activeId } : {}),
      ...(Object.keys(workingSlots).length ? { workingSlots } : {}),
    };
  } catch {
    return null;
  }
}
