export const TOOL_SLOT_SHORTCUT_ACTIONS = [
  'tool1',
  'tool2',
  'tool3',
  'tool4',
  'tool5',
  'tool6',
  'tool7',
  'tool8',
  'tool9',
  'tool10',
  'tool11',
  'tool12',
] as const;

export const TAB_SHORTCUT_ACTIONS = ['prevTab', 'nextTab'] as const;

export const HISTORY_SHORTCUT_ACTIONS = ['undo', 'redo', 'redoAlt'] as const;

export const ALL_SHORTCUT_ACTIONS = [
  ...HISTORY_SHORTCUT_ACTIONS,
  ...TOOL_SLOT_SHORTCUT_ACTIONS,
  ...TAB_SHORTCUT_ACTIONS,
] as const;

export type ToolSlotShortcutAction = (typeof TOOL_SLOT_SHORTCUT_ACTIONS)[number];
export type TabShortcutAction = (typeof TAB_SHORTCUT_ACTIONS)[number];
export type ShortcutAction = (typeof ALL_SHORTCUT_ACTIONS)[number];

const STORAGE_KEY = 'veditor_shortcuts_v2';

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, string> = {
  undo: 'ctrl+z',
  redo: 'ctrl+shift+z',
  redoAlt: 'ctrl+y',
  tool1: '1',
  tool2: '2',
  tool3: '3',
  tool4: '4',
  tool5: '5',
  tool6: '6',
  tool7: '7',
  tool8: '8',
  tool9: '9',
  tool10: '',
  tool11: '',
  tool12: '',
  prevTab: 'alt+[',
  nextTab: 'alt+]',
};

export function isToolSlotAction(action: ShortcutAction): action is ToolSlotShortcutAction {
  return action.startsWith('tool');
}

export function isTabShortcutAction(action: ShortcutAction): action is TabShortcutAction {
  return action === 'prevTab' || action === 'nextTab';
}

export function getToolSlotIndex(action: ShortcutAction): number {
  return isToolSlotAction(action) ? Number(action.slice(4)) - 1 : -1;
}

export function getShortcutActionLabel(
  action: ShortcutAction,
  lang: 'en' | 'fa' = 'en'
): string {
  if (action === 'undo') return lang === 'fa' ? 'واگرد' : 'Undo';
  if (action === 'redo') return lang === 'fa' ? 'ازنو' : 'Redo';
  if (action === 'redoAlt') return lang === 'fa' ? 'ازنو (جایگزین)' : 'Redo (alternate)';
  if (action === 'prevTab') {
    return lang === 'fa' ? 'تب PDF قبلی' : 'Previous PDF Tab';
  }
  if (action === 'nextTab') {
    return lang === 'fa' ? 'تب PDF بعدی' : 'Next PDF Tab';
  }
  const num = getToolSlotIndex(action) + 1;
  return lang === 'fa' ? `ابزار ${num}` : `Tool ${num}`;
}

const CODE_KEY_FALLBACK: Record<string, string> = {
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Tab: 'tab',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Space: 'space',
};

function normalizeBaseKey(rawKey: string, code?: string): string {
  if (!rawKey && !code) return '';
  if (rawKey === ' ') return 'space';
  const trimmed = rawKey.toLowerCase().replace(/\s+/g, '');
  if (trimmed === 'pageup' || trimmed === 'pagedown' || trimmed === 'tab' || trimmed === 'space') {
    return trimmed;
  }
  if (code) {
    if (code.startsWith('Key') && code.length === 4) {
      // Fall back to physical Latin letter when OS layout produces non-ASCII chars (e.g. Persian layout)
      if (!/^[a-z0-9]$/i.test(trimmed)) {
        return code.slice(3).toLowerCase();
      }
    }
    if (code.startsWith('Digit') && code.length === 6 && !/^[0-9]$/.test(trimmed)) {
      return code.slice(5);
    }
    if (CODE_KEY_FALLBACK[code] && !/^[\x21-\x7e]$/.test(trimmed)) {
      return CODE_KEY_FALLBACK[code];
    }
  }
  return trimmed;
}

export function normalizeShortcutBinding(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split('+').filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];

  const mods = new Set<string>();
  const key = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (p === 'ctrl' || p === 'control' || p === 'cmd' || p === 'meta' || p === 'command') {
      mods.add('ctrl');
    } else if (p === 'alt' || p === 'option') {
      mods.add('alt');
    } else if (p === 'shift') {
      mods.add('shift');
    }
  }
  const ordered: string[] = [];
  if (mods.has('ctrl')) ordered.push('ctrl');
  if (mods.has('alt')) ordered.push('alt');
  if (mods.has('shift')) ordered.push('shift');
  ordered.push(key);
  return ordered.join('+');
}

export function shortcutComboFromEvent(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>
): string {
  const baseKey = normalizeBaseKey(event.key, event.code);
  if (!baseKey || ['shift', 'control', 'alt', 'meta'].includes(baseKey)) return '';
  const mods: string[] = [];
  if (event.ctrlKey || event.metaKey) mods.push('ctrl');
  if (event.altKey) mods.push('alt');
  if (event.shiftKey) mods.push('shift');
  return mods.length > 0 ? `${mods.join('+')}+${baseKey}` : baseKey;
}

export function formatShortcutKeyLabel(binding: string): string {
  const norm = normalizeShortcutBinding(binding);
  if (!norm) return '—';
  const parts = norm.split('+');
  return parts
    .map((p) => {
      if (p === 'ctrl') return 'Ctrl';
      if (p === 'alt') return 'Alt';
      if (p === 'shift') return 'Shift';
      if (p === 'space') return 'Space';
      if (p === 'tab') return 'Tab';
      if (p === 'pageup') return 'PgUp';
      if (p === 'pagedown') return 'PgDn';
      if (p === 'arrowleft') return '←';
      if (p === 'arrowright') return '→';
      if (p === 'arrowup') return '↑';
      if (p === 'arrowdown') return '↓';
      return p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1);
    })
    .join(' + ');
}

/**
 * Resolves the target tab ID when cycling open document tabs cleanly with wrap-around.
 * Returns `null` when fewer than 2 tabs are open.
 */
export function getAdjacentTabId(
  tabs: ReadonlyArray<{ id: string }>,
  activeId: string | null,
  delta: 1 | -1
): string | null {
  if (tabs.length < 2) return null;
  const currentIdx = activeId ? tabs.findIndex((t) => t.id === activeId) : -1;
  if (currentIdx === -1) {
    return delta > 0 ? tabs[0].id : tabs[tabs.length - 1].id;
  }
  const nextIdx = (currentIdx + delta + tabs.length) % tabs.length;
  return tabs[nextIdx]?.id ?? null;
}

class ShortcutManager {
  private bindings: Record<ShortcutAction, string> = { ...DEFAULT_SHORTCUTS };

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      for (const action of ALL_SHORTCUT_ACTIONS) {
        if (typeof saved[action] === 'string') {
          this.bindings[action] = normalizeShortcutBinding(saved[action]);
        }
      }
    } catch (_) {}
  }

  all(): Readonly<Record<ShortcutAction, string>> {
    return this.bindings;
  }

  actionForEvent(event: KeyboardEvent): ShortcutAction | null {
    const hasModifier = Boolean(event.ctrlKey || event.metaKey || event.altKey);
    if (hasModifier) {
      const combo = shortcutComboFromEvent(event);
      if (!combo) return null;
      return (
        ALL_SHORTCUT_ACTIONS.find(
          (action) => !isToolSlotAction(action) && this.bindings[action] === combo
        ) ?? null
      );
    }
    const key = normalizeBaseKey(event.key === ' ' ? 'space' : event.key, event.code);
    if (!key) return null;
    if (event.shiftKey) {
      const shiftCombo = shortcutComboFromEvent(event);
      const shiftMatch = ALL_SHORTCUT_ACTIONS.find(
        (action) => !isToolSlotAction(action) && this.bindings[action] === shiftCombo
      );
      if (shiftMatch) return shiftMatch;
    }
    return (
      ALL_SHORTCUT_ACTIONS.find((action) => this.bindings[action] === key) ?? null
    );
  }

  set(action: ShortcutAction, key: string): ShortcutAction | null {
    const normalized = normalizeShortcutBinding(key);
    if (normalized !== '') {
      const conflict =
        ALL_SHORTCUT_ACTIONS.find(
          (other) => other !== action && this.bindings[other] === normalized
        ) ?? null;
      if (conflict) return conflict;
    }
    this.bindings[action] = normalized;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.bindings));
    return null;
  }

  reset(): void {
    this.bindings = { ...DEFAULT_SHORTCUTS };
    localStorage.removeItem(STORAGE_KEY);
  }
}

export const shortcutManager = new ShortcutManager();
