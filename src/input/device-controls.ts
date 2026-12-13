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
function available() {
  return (
    store.activeDocument &&
    !store.isDocSwitching &&
    !store.settingsModalOpen &&
    !store.signatureModalOpen &&
    !store.shortcutsModalOpen &&
    !store.commandPaletteOpen &&
    !pointerHandler.isPointerDown &&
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
  private unwatchPad?: () => void;
  private syncPad(enabled: boolean) {
    const bridge = getElectronBridge();
    if (bridge?.platform !== 'linux' || !bridge.onHuionPad || !bridge.watchHuionPad) return;
    if (enabled === !!this.unwatchPad) return;
    this.unwatchPad?.();
    this.unwatchPad = undefined;
    this.padReady = undefined;
    if (enabled) {
      this.unwatchPad = bridge.onHuionPad((key, down) => {
        if (key === 0) {
          for (let i = 1; i <= 8; i++) this.gestures.up('huion:' + i, true);
          this.padReady = down;
          this.monitor?.padStatus?.(down);
          return;
        }
        const source = 'huion:' + key;
        if (!down) this.gestures.up(source);
        else if (document.hasFocus()) this.press(source);
      });
    }
    bridge.watchHuionPad(enabled);
  }
  private gestures = new DeviceGestures();
  private bindings = new Map<string, Binding>();
  private events?: AbortController;
  private monitor?: Monitor;
  private reader = new ButtonReader((source, down, cancelled) => {
    if (!down) this.gestures.up(source, cancelled);
    else if (document.hasFocus()) this.press(source);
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
    if (!binding || !available()) return false;
    const doc = store.activeDocument;
    this.gestures.down(source, binding, (action, temporary) => {
      if (doc === store.activeDocument && available()) return performAction(action, temporary);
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
    const h610 = tablet.model === 'H610X';
    if (h610 && (this.bindings.has('pen:1') || this.bindings.has('pen:2'))) {
      for (const id of tablet.hardware?.interfaces ?? []) ids.add(id);
    }
    this.syncPad(
      h610 &&
        ((!!this.monitor && this.prefs.kind === 'tablet') ||
          [...this.bindings.keys()].some((s) => s.startsWith('huion:')))
    );
    pointerHandler.mappedEraserButton = this.bindings.has('pen:5');
    this.reader.sync(ids);
    if (!this.bindings.size && !this.monitor) return;

    this.events = new AbortController();
    const opts = { capture: true, signal: this.events.signal };
    const onCanvas = (e: Event) =>
      e.target instanceof Element &&
      !!e.target.closest('.pdf-page-container,#scratchpad-canvas') &&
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
      const pointer = (e: PointerEvent) => {
        if (e.button < 0 || e.pointerType === 'touch') return;
        // While a mapped barrel button is held the browser reports tip contact
        // as a chord, not a new pointerdown. Route just the two transitions
        // through the normal canvas handlers so drawing and pan still work.
        if (e.type === 'pointerup' && e.button === 0) this.tipContacts.delete(e.pointerId);
        if (
          e.type === 'pointermove' &&
          e.button === 0 &&
          !this.monitor &&
          !this.bindings.has(e.pointerType + ':0') &&
          e.target instanceof HTMLCanvasElement
        ) {
          const touching = !!(e.buttons & 1);
          const sidePressed =
            this.pointers.size && [1, 2, 3, 4, 5].some((n) => this.pointers.has(e.pointerId + ':' + n));
          if ((touching && sidePressed && onCanvas(e)) || (!touching && this.tipContacts.has(e.pointerId))) {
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
        const id = e.pointerId + ':' + e.button;
        // Pointer Events deliver extra button transitions as pointermove.
        const mask = [1, 4, 2, 8, 16, 32][e.button] ?? 0;
        if (e.type === 'pointerup' || (e.type === 'pointermove' && !(e.buttons & mask))) {
          const source = this.pointers.get(id);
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
        } else if (!onCanvas(e)) return;
        const source = e.pointerType === 'eraser' ? 'pen:5' : e.pointerType + ':' + e.button;
        if (this.press(source)) {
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
          for (const [id, source] of this.pointers)
            if (id.startsWith(e.pointerId + ':')) {
              this.gestures.up(source, true);
              this.pointers.delete(id);
            }
        },
        opts
      );
      for (const type of ['contextmenu', 'auxclick', 'click'] as const) {
        window.addEventListener(
          type,
          (e) => {
            if (this.monitor || !onCanvas(e) || (e as PointerEvent).pointerType === 'touch') return;
            const kind = (e as PointerEvent).pointerType || 'mouse';
            if (this.bindings.has(kind + ':' + e.button)) consume(e);
          },
          opts
        );
      }
    }
    if (this.monitor || this.bindings.has('wheel:up') || this.bindings.has('wheel:down')) {
      window.addEventListener(
        'wheel',
        (e) => {
          if (
            !e.deltaY ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey ||
            e.altKey ||
            !(onCanvas(e) || (this.monitor && e.target instanceof Element && e.target.closest('.dc-stage')))
          )
            return;
          const source = e.deltaY < 0 ? 'wheel:up' : 'wheel:down';
          if (this.press(source)) {
            consume(e);
            this.gestures.up(source);
          }
        },
        { ...opts, passive: false }
      );
    }
  }
}
export const deviceControls = new DeviceControls();
