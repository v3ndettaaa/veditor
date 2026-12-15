import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_SHORTCUTS,
  TOOL_SLOT_SHORTCUT_ACTIONS,
  getShortcutActionLabel,
  getToolSlotIndex,
  shortcutManager,
} from '../src/input/shortcuts';

describe('Positional toolbar tool shortcuts', () => {
  const prevStorage = (globalThis as any).localStorage;
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    storageMap.clear();
    (globalThis as any).localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    shortcutManager.reset();
  });

  afterEach(() => {
    shortcutManager.reset();
    if (prevStorage === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = prevStorage;
    }
  });

  it('defaults tool1..tool9 to 1..9 and leaves tool10..tool12 unbound', () => {
    expect(TOOL_SLOT_SHORTCUT_ACTIONS).toHaveLength(12);
    expect(DEFAULT_SHORTCUTS.tool1).toBe('1');
    expect(DEFAULT_SHORTCUTS.tool9).toBe('9');
    expect(DEFAULT_SHORTCUTS.tool10).toBe('');
    expect(DEFAULT_SHORTCUTS.tool11).toBe('');
    expect(DEFAULT_SHORTCUTS.tool12).toBe('');
    expect(getToolSlotIndex('tool1')).toBe(0);
    expect(getToolSlotIndex('tool12')).toBe(11);
    expect(getShortcutActionLabel('tool3', 'en')).toBe('Tool 3');
    expect(getShortcutActionLabel('tool3', 'fa')).toBe('ابزار 3');
  });

  it('resolves single-key events to positional slots and ignores modifiers or empty bindings', () => {
    const fakeEvent = (key: string, mods: Partial<KeyboardEvent> = {}) =>
      ({ key, ctrlKey: false, metaKey: false, altKey: false, ...mods }) as KeyboardEvent;

    expect(shortcutManager.actionForEvent(fakeEvent('1'))).toBe('tool1');
    expect(shortcutManager.actionForEvent(fakeEvent('5'))).toBe('tool5');
    expect(shortcutManager.actionForEvent(fakeEvent('0'))).toBeNull();
    expect(shortcutManager.actionForEvent(fakeEvent('1', { ctrlKey: true }))).toBeNull();
    expect(shortcutManager.actionForEvent(fakeEvent(''))).toBeNull();
  });

  it('detects conflicts on non-empty rebinds and allows unbinding multiple slots', () => {
    expect(shortcutManager.set('tool2', '1')).toBe('tool1');
    expect(shortcutManager.set('tool10', 'q')).toBeNull();
    expect(shortcutManager.all().tool10).toBe('q');

    expect(shortcutManager.set('tool10', '')).toBeNull();
    expect(shortcutManager.set('tool11', '')).toBeNull();
    expect(shortcutManager.all().tool10).toBe('');
    expect(shortcutManager.all().tool11).toBe('');
  });

  it('resolves history keys on a Persian layout and lets users clear every binding', () => {
    const z = { key: 'ظ', code: 'KeyZ', ctrlKey: true } as KeyboardEvent;
    const y = { key: 'غ', code: 'KeyY', ctrlKey: true } as KeyboardEvent;
    const shiftZ = { ...z, shiftKey: true } as KeyboardEvent;
    expect(shortcutManager.actionForEvent(z)).toBe('undo');
    expect(shortcutManager.actionForEvent(shiftZ)).toBe('redo');
    expect(shortcutManager.actionForEvent(y)).toBe('redoAlt');
    for (const action of ['undo', 'redo', 'redoAlt'] as const) shortcutManager.set(action, '');
    for (const key of [z, shiftZ, y]) expect(shortcutManager.actionForEvent(key)).toBeNull();
    expect(shortcutManager.set('undo', 'ctrl+y')).toBeNull();
    expect(shortcutManager.actionForEvent(y)).toBe('undo');
  });
});
