import { getElectronBridge } from '../core/platform';
import { store } from '../core/store';
import { pointerHandler } from './pointer-handler';
import { shortcutComboFromEvent } from './shortcuts';
import { ButtonReader } from './device-hid';
import { activeControls, defaults, mapped, readPrefs, type Preferences, type Binding } from './device-models';
import { DeviceGestures } from './device-gestures';
import { performAction } from './device-actions';

const storageKey = 'veditor_device_controls_v1';
const editable = 'input,textarea,select,[contenteditable="true"],.inline-text-editor,.sticky-note-editor';
function available(allowWhileWriting = false) {
  return (
    store.activeDocument &&
    !store.isDocSwitching &&
    !store.settingsModalOpen &&
    !store.signatureModalOpen &&
    !store.shortcutsModalOpen &&
    !store.commandPaletteOpen &&
    (allowWhileWriting || !pointerHandler.isPointerDown) &&
    !document.activeElement?.closest(editable) &&
    !document.querySelector('.modal-overlay,.latex-modal-backdrop')
  );
}
function consume(e: Event) {
  if (e.cancelable) e.preventDefault();
  e.stopImmediatePropagation();
}
interface Monitor {
  learning: boolean;
  receive(source: string): void;
  cancel(): void;
  devices?: string[];
  padStatus?(ready: boolean): void;
}

class DeviceControls {
  prefs = defaults();
  padReady?: boolean;
  padIssue?: 'denied' | 'missing' | 'unavailable';
  private unwatchPad?: () => void;
  private syncPad(enabled: boolean) {
    const bridge = getElectronBridge();
    if (bridge?.platform !== 'linux' || !bridge.onHuionPad || !bridge.watchHuionPad) return;
    if (enabled === !!this.unwatchPad) return;
    this.unwatchPad?.();
    this.unwatchPad = undefined;
    this.padReady = undefined;
    this.padIssue = undefined;
    if (enabled) {
      this.unwatchPad = bridge.onHuionPad((key, down, reason) => {
        if (key === -3) {
          if (!down) for (const source of ['pen:1', 'pen:2']) this.switchEvent(source, 'linux', false, true);
          return;
        }
        if (key === -1 || key === -2) {
          this.switchEvent('pen:' + -key, 'linux', down);
          return;
        }
        if (key === 0) {
          for (const source of this.held.keys()) {
            if (!source.startsWith('pen:')) this.switchEvent(source, 'linux', false, true);
          }
          this.padReady = down;
          this.padIssue = down ? undefined : reason;
          this.monitor?.padStatus?.(down);
          return;
        }
        // A discovered HID pad can also be reported by the native Linux reader.
        const profile = this.prefs.profiles[this.prefs.active.tablet];
        const control = 'pad' + key;
        const source = profile.hardware?.sources[control] && !profile.bindings[control]?.source
          ? profile.hardware.sources[control] : 'huion:' + key;
        this.switchEvent(source, 'linux', down);
      });
    }
    bridge.watchHuionPad(enabled);
  }
  private gestures = new DeviceGestures();
  private bindings = new Map<string, Binding>();
  private events?: AbortController;
  private monitor?: Monitor;
  // One physical switch may be reported by three paths. Keep a hold active
  // until the last reporting path releases it, including during calibration.
  private held = new Map<string, Set<string>>();
  private switchEvent(source: string, channel: string, down: boolean, cancelled = false) {
    const channels = this.held.get(source);
    if (!down) {
      if (channels?.delete(channel) && !channels.size) {
        this.held.delete(source);
        this.gestures.up(source, cancelled);
      }
      return false;
    }
    if (channels) {
      channels.add(channel);
      return this.monitor ? this.monitor.learning : this.bindings.has(source);
    }
    if (!document.hasFocus()) return false;
    const handled = this.press(source);
    if (handled || this.monitor) this.held.set(source, new Set([channel]));
    return handled;
  }
  private reader = new ButtonReader((source, down, cancelled) => {
    this.switchEvent(source, 'hid', down, cancelled);
  });
  private keys = new Map<string, string>();
  private pointers = new Map<string, string>();
  private tipContacts = new Set<number>();

  init() {
    try {
      this.prefs = readPrefs(localStorage.getItem(storageKey));
    } catch {
      /* Private browsing */
    }
    this.refresh();
  }

  save() {
    this.refresh();
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.prefs));
      return true;
    } catch {
      return false;
    }
  }

  watch(monitor?: Monitor) {
    this.monitor = monitor;
    this.refresh();
  }

  private clear = () => {
    this.gestures.cancel();
    this.held.clear();
    this.keys.clear();
    this.pointers.clear();
    this.tipContacts.clear();
  };

  private press(source: string) {
    if (this.monitor) {
      const learning = this.monitor.learning;
      this.monitor.receive(source);
      return learning;
    }
    const binding = this.bindings.get(source);
    const allowWhileWriting = source !== 'pen:0' && source !== 'mouse:0';
    if (!binding || !available(allowWhileWriting)) return false;
    const doc = store.activeDocument;
    this.gestures.down(source, binding, (action, temporary) => {
      if (doc === store.activeDocument && available(allowWhileWriting)) return performAction(action, temporary);
    });
    return true;
  }

  private refresh() {
    this.events?.abort();
    this.clear();
    this.bindings.clear();
    const ids = new Set<string>();
    const conflicts = new Set<string>();
    for (const { source, binding } of activeControls(this.prefs)) {
      if (!source || !mapped(binding)) continue;
      // Two profiles can become active together after a model switch.
      // Never silently run the wrong command for an ambiguous input.
      if (this.bindings.has(source)) conflicts.add(source);
      this.bindings.set(source, binding);
      if (source.startsWith('hid:')) ids.add(source.split(':').slice(1, -2).join(':'));
    }
    for (const source of conflicts) this.bindings.delete(source);
    for (const id of this.monitor?.devices ?? []) ids.add(id);
    const tablet = this.prefs.profiles[this.prefs.active.tablet];
    if (this.bindings.has('pen:1') || this.bindings.has('pen:2') || this.bindings.has('pen:5')) {
      for (const id of tablet.hardware?.interfaces ?? []) ids.add(id);
    }
    this.syncPad(
      (!!this.monitor && this.prefs.kind === 'tablet') ||
        this.bindings.has('pen:1') ||
        this.bindings.has('pen:2') ||
        this.bindings.has('pen:5') ||
        [...this.bindings.keys()].some((s) => s.startsWith('huion:') || s.startsWith('hid:'))
    );
    const mapEraserSwitchTo =
      !tablet.layout.eraser &&
      !this.bindings.has('pen:5') &&
      tablet.bindings.pen1?.source !== 'pen:5' &&
      tablet.bindings.pen2?.source !== 'pen:5'
        ? this.bindings.has('pen:2')
          ? 2
          : this.bindings.has('pen:1')
            ? 1
            : 0
        : 0;
    pointerHandler.mappedEraserButton =
      this.bindings.has('pen:5') || mapEraserSwitchTo !== 0;
    this.reader.sync(ids);
    if (!this.bindings.size && !this.monitor) return;

    this.events = new AbortController();
    const opts = { capture: true, signal: this.events.signal };
    const onCanvas = (e: Event, allowContainer = false) =>
      e.target instanceof Element &&
      !!e.target.closest(
        allowContainer
          ? '.pdf-page-container,#scratchpad-canvas,#document-scroll-container'
          : '.pdf-page-container,#scratchpad-canvas'
      ) &&
      !e.target.closest(editable);
    window.addEventListener('blur', this.clear, opts);
    const sources = [...this.bindings.keys()];
    if (this.monitor || sources.some((s) => s.startsWith('key:'))) {
      window.addEventListener(
        'keydown',
        (e) => {
          if (e.isComposing) return;
          if (this.monitor?.learning && (e.key === 'Escape' || e.key === 'Tab')) {
            consume(e);
            this.monitor.cancel();
            return;
          }
          if (
            this.monitor &&
            !this.monitor.learning &&
            document.activeElement?.closest('input,textarea,[contenteditable]')
          )
            return;
          if (e.repeat) {
            if (this.keys.has(e.code)) consume(e);
            return;
          }
          const combo = shortcutComboFromEvent(e);
          if (!combo || e.key === 'Escape') return;
          const source = 'key:' + combo;
          if (this.press(source)) {
            consume(e);
            this.keys.set(e.code, source);
          }
        },
        opts
      );
      window.addEventListener(
        'keyup',
        (e) => {
          const source = this.keys.get(e.code);
          if (!source) return;
          this.keys.delete(e.code);
          consume(e);
          this.gestures.up(source);
        },
        opts
      );
    }
    if (this.monitor || sources.some((s) => s.startsWith('mouse:') || s.startsWith('pen:'))) {
      let lastRightPen = -Infinity;
      const pointer = (e: PointerEvent) => {
        if (e.type === 'pointerdown' && e.defaultPrevented) return;
        // Track the tip independently of barrel buttons. Drivers may report
        // tip transitions as button=-1 while a barrel switch stays down.
        const pen = e.pointerType === 'pen';
        const hadTip = this.tipContacts.has(e.pointerId);
        if (pen && e.type === 'pointerdown' && e.button === 0) this.tipContacts.add(e.pointerId);
        if (pen && e.type === 'pointerup') this.tipContacts.delete(e.pointerId);
        // Some compositors/drivers report hover barrel switches only in the buttons mask.
        if (e.pointerType === 'pen' && e.type === 'pointermove' && e.button < 0) {
          const activeMask = (mapEraserSwitchTo || this.bindings.has('pen:5') ? 32 : 0) | 6;
          if (!(e.buttons & activeMask) && !this.held.size && (!hadTip || (e.buttons & 1))) return;
          const checks: Array<[number, boolean]> = [
            [1, !!(e.buttons & (mapEraserSwitchTo === 1 ? 36 : 4))],
            [2, !!(e.buttons & (mapEraserSwitchTo === 2 ? 34 : 2))],
          ];
          if (this.bindings.has('pen:5') && !mapEraserSwitchTo) {
            checks.push([5, !!(e.buttons & 32)]);
          }
          for (const [button, down] of checks) {
            const id = e.pointerId + ':' + button;
            const source = 'pen:' + button;
            if (down === !!this.held.get(source)?.has(id)) continue;
            if (down && !this.monitor && !onCanvas(e, true)) continue;
            if (this.switchEvent(source, id, down)) {
              this.pointers.set(id, source);
              if (button === 2) lastRightPen = performance.now();
            } else if (!down) this.pointers.delete(id);
          }
          if (hadTip === !!(e.buttons & 1) || this.monitor) return;
        }
        if (e.pointerType === 'touch') return;
        // While a mapped barrel button is held the browser reports tip contact
        // as a chord, not a new pointerdown. Route just the two transitions
        // through the normal canvas handlers so drawing and pan still work.
        if (e.type === 'pointerup' && e.button === 0) this.tipContacts.delete(e.pointerId);
        if (
          e.type === 'pointermove' &&
          (e.button === 0 || (pen && e.button < 0)) &&
          !this.monitor &&
          !this.bindings.has(e.pointerType + ':0') &&
          typeof HTMLCanvasElement !== 'undefined' && e.target instanceof HTMLCanvasElement
        ) {
          const touching = !!(e.buttons & 1);
          const sidePressed = (pen && ['pen:1', 'pen:2', 'pen:5'].some(s => this.held.has(s))) ||
            this.pointers.size && [1, 2, 3, 4, 5].some((n) => this.pointers.has(e.pointerId + ':' + n));
          if ((touching && !hadTip && sidePressed && onCanvas(e)) || (!touching && this.tipContacts.has(e.pointerId))) {
            if (touching) this.tipContacts.add(e.pointerId);
            else this.tipContacts.delete(e.pointerId);
            consume(e);
            e.target.dispatchEvent(
              new PointerEvent(touching ? 'pointerdown' : 'pointerup', {
                bubbles: true,
                cancelable: true,
                pointerId: e.pointerId,
                pointerType: e.pointerType,
                isPrimary: e.isPrimary,
                button: 0,
                buttons: touching ? 1 : 0,
                clientX: e.clientX,
                clientY: e.clientY,
                pressure: e.pressure,
                tiltX: e.tiltX,
                tiltY: e.tiltY,
                shiftKey: e.shiftKey,
                ctrlKey: e.ctrlKey,
                altKey: e.altKey,
                metaKey: e.metaKey,
              })
            );
            return;
          }
        }
        if (e.button < 0) return;
        // Some drivers expose a barrel rocker as button 5 when there is no inverted eraser.
        // Explicitly learned pen:5 inputs still take priority.
        const button =
          mapEraserSwitchTo && e.pointerType === 'pen' && e.button === 5 ? mapEraserSwitchTo : e.button;
        const id = e.pointerId + ':' + button;
        // Pointer Events deliver extra button transitions as pointermove.
        const mask = [1, 4, 2, 8, 16, 32][e.button] ?? 0;
        if (e.type === 'pointerup' || (e.type === 'pointermove' && !(e.buttons & mask))) {
          const source = this.pointers.get(id);
          if (e.pointerType === 'pen' && (button === 1 || button === 2 || button === 5)) {
            this.switchEvent('pen:' + button, id, false);
            if (source) {
              if (button === 2) lastRightPen = performance.now();
              this.pointers.delete(id);
              consume(e);
            }
            return;
          }
          if (source) {
            this.pointers.delete(id);
            consume(e);
            this.gestures.up(source);
          }
          return;
        }
        if (this.monitor) {
          const sideButton = e.pointerType === 'pen' && e.button > 0;
          if (!this.monitor.learning && !sideButton && !(e.target as Element)?.closest?.('.dc-stage')) return;
          if (
            this.monitor.learning &&
            !sideButton &&
            (!(e.target instanceof Element) ||
              !e.target.closest('.dc-stage') ||
              e.target.closest('[data-dc-cancel]'))
          )
            return;
        } else if (!onCanvas(e, e.pointerType === 'pen' && e.button !== 0)) return;
        const source = e.pointerType === 'eraser' ? 'pen:5' : e.pointerType + ':' + button;
        const barrel = source === 'pen:1' || source === 'pen:2' || source === 'pen:5';
        if (barrel ? this.switchEvent(source, id, true) : this.press(source)) {
          if (source === 'pen:2') lastRightPen = performance.now();
          consume(e);
          this.pointers.set(id, source);
        }
      };
      window.addEventListener('pointerdown', pointer, opts);
      window.addEventListener('pointerup', pointer, opts);
      window.addEventListener('pointermove', pointer, opts);
      window.addEventListener(
        'pointercancel',
        (e) => {
          this.tipContacts.delete(e.pointerId);
          for (const button of [1, 2, 5])
            this.switchEvent('pen:' + button, e.pointerId + ':' + button, false, true);
          for (const [id, source] of this.pointers)
            if (id.startsWith(e.pointerId + ':')) {
              if (!this.held.has(source)) this.gestures.up(source, true);
              this.pointers.delete(id);
            }
        },
        opts
      );
      for (const type of ['contextmenu', 'auxclick', 'click'] as const) {
        window.addEventListener(
          type,
          (e) => {
            if (this.monitor || (e as PointerEvent).pointerType === 'touch') return;
            const kind = (e as PointerEvent).pointerType || 'mouse';
            const allowContainer = kind === 'pen' || type === 'contextmenu';
            if (!onCanvas(e, allowContainer)) return;
            if (
              type === 'contextmenu' &&
              this.bindings.has('pen:2') &&
              (this.held.has('pen:2') || performance.now() - lastRightPen < 300)
            )
              return consume(e);
            if (this.bindings.has(kind + ':' + e.button)) consume(e);
          },
          opts
        );
      }
    }
    if (this.monitor || this.bindings.has('wheel:up') || this.bindings.has('wheel:down')) {
      // Only device setup needs to capture outside the document and scratchpad.
      const onWheel = (e: WheelEvent) => {
        if (
          !e.deltaY || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey ||
          !(onCanvas(e) || (this.monitor && e.target instanceof Element && e.target.closest('.dc-stage')))
        ) return;
        const source = e.deltaY < 0 ? 'wheel:up' : 'wheel:down';
        if (this.press(source)) {
          consume(e);
          this.gestures.up(source);
        }
      };
      const wheelOptions = { ...opts, passive: false };
      if (this.monitor) window.addEventListener('wheel', onWheel, wheelOptions);
      else document.getElementById('app-viewport-container')?.addEventListener('wheel', onWheel, wheelOptions);
    }
  }
}
export const deviceControls = new DeviceControls();
