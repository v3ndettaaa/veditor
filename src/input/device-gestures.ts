import type { Binding } from './device-models';

type Fire = (action: string, temporary: boolean) => void | (() => void);
interface Press {
  timer?: ReturnType<typeof setTimeout>;
  held?: boolean;
  second: boolean;
  release?: void | (() => void);
  binding: Binding;
  fire: Fire;
}

// Simple actions fire on down with no delay. Only disambiguate when a
// second gesture is assigned to that same physical button.
export class DeviceGestures {
  private pressed = new Map<string, Press>();
  private pending = new Map<string, ReturnType<typeof setTimeout>>();

  down(id: string, binding: Binding, fire: Fire) {
    if (this.pressed.has(id)) return;
    const second = this.pending.has(id);
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    const press: Press = { binding, fire, second };
    this.pressed.set(id, press);
    if (binding.hold) {
      const hold = binding.hold;
      if (!binding.tap && !binding.double) {
        press.held = true;
        press.release = fire(hold, true);
      } else {
        press.timer = setTimeout(() => {
          press.held = true;
          press.release = fire(hold, true);
        }, 380);
      }
    } else if (!binding.double && binding.tap) fire(binding.tap, false);
  }

  up(id: string, cancel = false) {
    const press = this.pressed.get(id);
    if (!press) return;
    this.pressed.delete(id);
    clearTimeout(press.timer);
    press.release?.();
    if (cancel || press.held) return;
    const { tap, double, hold } = press.binding;
    if (double && press.second) press.fire(double, false);
    else if (double) {
      this.pending.set(
        id,
        setTimeout(() => {
          this.pending.delete(id);
          if (tap) press.fire(tap, false);
        }, 280)
      );
    } else if (hold && tap) press.fire(tap, false);
  }

  cancel() {
    for (const id of [...this.pressed.keys()].reverse()) this.up(id, true);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }
}
