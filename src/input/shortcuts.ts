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

export type ShortcutAction = (typeof TOOL_SLOT_SHORTCUT_ACTIONS)[number];

const STORAGE_KEY = 'veditor_shortcuts_v2';

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, string> = {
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
};

export function getToolSlotIndex(action: ShortcutAction): number {
  return Number(action.slice(4)) - 1;
}

export function getShortcutActionLabel(
  action: ShortcutAction,
  lang: 'en' | 'fa' = 'en'
): string {
  const num = getToolSlotIndex(action) + 1;
  return lang === 'fa' ? `ابزار ${num}` : `Tool ${num}`;
}

function normalize(key: string): string {
  return key.toLowerCase().replace(/\s+/g, '');
}

class ShortcutManager {
  private bindings: Record<ShortcutAction, string> = { ...DEFAULT_SHORTCUTS };

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      for (const action of TOOL_SLOT_SHORTCUT_ACTIONS) {
        if (typeof saved[action] === 'string') {
          this.bindings[action] = normalize(saved[action]);
        }
      }
    } catch (_) {}
  }

  all(): Readonly<Record<ShortcutAction, string>> {
    return this.bindings;
  }

  actionForEvent(event: KeyboardEvent): ShortcutAction | null {
    if (event.ctrlKey || event.metaKey || event.altKey) return null;
    const key = normalize(event.key === ' ' ? 'space' : event.key);
    if (!key) return null;
    return (
      TOOL_SLOT_SHORTCUT_ACTIONS.find((action) => this.bindings[action] === key) ?? null
    );
  }

  set(action: ShortcutAction, key: string): ShortcutAction | null {
    const normalized = normalize(key);
    if (normalized !== '') {
      const conflict =
        TOOL_SLOT_SHORTCUT_ACTIONS.find(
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
