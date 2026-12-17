import { afterEach, expect, it, vi } from 'vitest';
import { addContextMenuShield } from '../src/ui/components/context-menu';

afterEach(() => vi.unstubAllGlobals());

function openMenu() {
  const target = Object.assign(new EventTarget(), { setAttribute: vi.fn() });
  vi.stubGlobal('document', { createElement: () => target });
  const before = vi.fn();
  const dismiss = vi.fn();
  const shield = addContextMenuShield({ before } as unknown as HTMLElement, dismiss);
  expect(before).toHaveBeenCalledWith(shield);
  const press = (pointerType: string, button = 0) =>
    shield.dispatchEvent(Object.assign(new Event('pointerdown', { cancelable: true }), { pointerType, button }));
  return { shield, dismiss, press };
}

it.each(['mouse', 'pen'])('consumes the outside %s press and dismisses the menu', (type) => {
  const { press, dismiss } = openMenu();
  expect(press(type)).toBe(false);
  expect(dismiss).toHaveBeenCalledOnce();
});

it('leaves secondary presses available to open another native contextmenu event', () => {
  const { press, dismiss } = openMenu();
  expect(press('mouse', 2)).toBe(true);
  expect(dismiss).toHaveBeenCalledOnce();
});

it('keeps the shield until touchstart and prevents a compatibility click', () => {
  const { shield, press, dismiss } = openMenu();
  expect(press('touch')).toBe(false);
  expect(dismiss).not.toHaveBeenCalled();
  expect(shield.dispatchEvent(new Event('touchstart', { cancelable: true }))).toBe(false);
  shield.dispatchEvent(new Event('pointerup'));
  expect(dismiss).toHaveBeenCalledOnce();
});

it('dismisses on release in pointer-only touch environments', () => {
  const { shield, press, dismiss } = openMenu();
  press('touch');
  shield.dispatchEvent(new Event('pointerup'));
  expect(dismiss).toHaveBeenCalledOnce();
});
