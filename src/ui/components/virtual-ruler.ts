/**
 * Virtual Drafting Ruler Component
 * Translucent acrylic straightedge with calibrated real-world ticks (cm / in / pt),
 * drag-to-move, dual-end rotation handles, dual-end length resize handles,
 * mousewheel micro-rotation, magnetic angle detents, and magnetic edge projection
 * for Pen, Highlighter, Line, and Arrow strokes.
 */

import { store } from '../../core/store';
import { getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import {
  RULER_MAX_LENGTH,
  RULER_MIN_LENGTH,
  angleDegFromCenter,
  computeResizedRulerGeometry,
  computeRulerTicks,
  formatRulerDistance,
  normalizeAngleDeg,
  projectPointToRulerEdge,
  snapRulerAngle,
  type RulerEdge,
  type RulerProjectionResult,
  type RulerUnit,
} from '../../utils/ruler-geometry';

const SVG_NS = 'http://www.w3.org/2000/svg';
const UNIT_CYCLE: readonly RulerUnit[] = ['cm', 'in', 'pt'];
const DEFAULT_LENGTH = 560;
const DEFAULT_THICKNESS = 68;

export let virtualRulerInstance: VirtualRulerComponent | null = null;

export class VirtualRulerComponent {
  private _host: HTMLElement;
  private _el: HTMLElement;
  private _ticksSvg: SVGSVGElement | null = null;
  private _angleReadoutEl: HTMLElement | null = null;
  private _distanceBadgeEl: HTMLElement | null = null;
  private _unitBtnEl: HTMLButtonElement | null = null;
  private _snapBtnEl: HTMLButtonElement | null = null;

  private _cx: number = 0;
  private _cy: number = 0;
  private _length: number = DEFAULT_LENGTH;
  private _thickness: number = DEFAULT_THICKNESS;
  private _angleDeg: number = 0;
  private _unit: RulerUnit = 'cm';
  private _positioned: boolean = false;
  private _lastZoomRendered: number = -1;
  private _lastUnitRendered: RulerUnit | null = null;
  private _lastLengthRendered: number = -1;
  private _activeEdge: RulerEdge | null = null;

  private _dragMode: 'move' | 'rotate' | 'resize-left' | 'resize-right' | null = null;
  private _dragPointerId: number = -1;
  private _dragStartClientX: number = 0;
  private _dragStartClientY: number = 0;
  private _dragOriginCx: number = 0;
  private _dragOriginCy: number = 0;
  private _dragOriginLength: number = DEFAULT_LENGTH;
  private _rotateStartPointerAngle: number = 0;
  private _rotateStartRulerAngle: number = 0;

  constructor(host: HTMLElement) {
    virtualRulerInstance = this;
    this._host = host;

    this._el = document.createElement('div');
    this._el.id = 'virtual-ruler-overlay';
    this._el.className = 'virtual-ruler is-hidden';
    this._el.hidden = true;
    this._el.setAttribute('role', 'region');
    this._el.setAttribute('aria-label', tr('Virtual Drafting Ruler', 'خط‌کش مجازی'));
    this._el.innerHTML = this.buildMarkup();
    this._host.appendChild(this._el);

    this._ticksSvg = this._el.querySelector<SVGSVGElement>('.vr-ticks-svg');
    this._angleReadoutEl = this._el.querySelector<HTMLElement>('.vr-angle-value');
    this._distanceBadgeEl = this._el.querySelector<HTMLElement>('.vr-distance-pill');
    this._unitBtnEl = this._el.querySelector<HTMLButtonElement>('#vr-unit-btn');
    this._snapBtnEl = this._el.querySelector<HTMLButtonElement>('#vr-snap-btn');

    this.bindEvents();
    store.subscribe(() => this.syncFromStore());
    this.syncFromStore();
  }

  public get isVisible(): boolean {
    return store.rulerOpen && Boolean(store.activeDocument);
  }

  public get unit(): RulerUnit {
    return this._unit;
  }

  public get length(): number {
    return this._length;
  }

  private buildMarkup(): string {
    return `
      <div class="vr-edge-highlight vr-edge-top" aria-hidden="true"></div>
      <div class="vr-edge-highlight vr-edge-bottom" aria-hidden="true"></div>
      <svg class="vr-ticks-svg" xmlns="${SVG_NS}" aria-hidden="true"></svg>

      <div
        class="vr-resize-handle vr-resize-left"
        data-vr-resize="left"
        title="${tr('Drag to resize ruler length', 'برای تغییر طول خط‌کش بکشید')}"
        aria-label="${tr('Resize ruler from left edge', 'تغییر طول خط‌کش از سمت چپ')}"
      ><span class="vr-resize-grip" aria-hidden="true"></span></div>

      <button
        type="button"
        class="vr-rotate-handle vr-rotate-left"
        data-vr-rotate="left"
        title="${tr('Drag to rotate ruler (Hold Alt for free angle)', 'برای چرخاندن خط‌کش بکشید (Alt برای زاویه آزاد)')}"
        aria-label="${tr('Rotate ruler from left end', 'چرخش خط‌کش از سمت چپ')}"
      >
        <span class="vr-rotate-knob">${getIconSvg('rotate', 12)}</span>
      </button>

      <div class="vr-center-hud" dir="ltr">
        <button
          type="button"
          class="vr-angle-pill"
          id="vr-angle-reset-btn"
          title="${tr('Double-click to toggle 0° / 90° · Scroll on ruler to rotate', 'دوبار کلیک برای ۰° / ۹۰° · اسکرول روی خط‌کش برای چرخش')}"
        >
          <span class="vr-angle-value">0.0°</span>
        </button>
        <span class="vr-distance-pill is-empty" aria-live="polite"></span>
        <div class="vr-hud-actions">
          <button
            type="button"
            class="vr-hud-btn vr-unit-btn"
            id="vr-unit-btn"
            title="${tr('Switch unit (cm / in / pt)', 'تغییر واحد (سانتی‌متر / اینچ / پوینت)')}"
          >cm</button>
          <button
            type="button"
            class="vr-hud-btn"
            id="vr-rot90-btn"
            title="${tr('Rotate +90°', 'چرخش ۹۰ درجه')}"
          >${getIconSvg('rotate', 12)}</button>
          <button
            type="button"
            class="vr-hud-btn"
            id="vr-snap-btn"
            title="${tr('Toggle magnetic angle detents', 'روشن/خاموش کردن قفل زاویه خط‌کش')}"
          >${getIconSvg('magnet', 12)}</button>
          <button
            type="button"
            class="vr-hud-btn is-close"
            id="vr-close-btn"
            title="${tr('Hide ruler (Esc)', 'بستن خط‌کش (Esc)')}"
          >${getIconSvg('close', 12)}</button>
        </div>
      </div>

      <button
        type="button"
        class="vr-rotate-handle vr-rotate-right"
        data-vr-rotate="right"
        title="${tr('Drag to rotate ruler (Hold Alt for free angle)', 'برای چرخاندن خط‌کش بکشید (Alt برای زاویه آزاد)')}"
        aria-label="${tr('Rotate ruler from right end', 'چرخش خط‌کش از سمت راست')}"
      >
        <span class="vr-rotate-knob">${getIconSvg('rotate', 12)}</span>
      </button>

      <div
        class="vr-resize-handle vr-resize-right"
        data-vr-resize="right"
        title="${tr('Drag to resize ruler length', 'برای تغییر طول خط‌کش بکشید')}"
        aria-label="${tr('Resize ruler from right edge', 'تغییر طول خط‌کش از سمت راست')}"
      ><span class="vr-resize-grip" aria-hidden="true"></span></div>
    `;
  }

  private getMaxRulerLength(): number {
    const rect = this._host.getBoundingClientRect();
    const w = Math.max(320, rect.width || window.innerWidth || 1200);
    const h = Math.max(240, rect.height || window.innerHeight || 800);
    return Math.max(RULER_MAX_LENGTH, Math.round(Math.hypot(w, h) * 1.5));
  }

  private ensureInitialPosition(): void {
    const rect = this._host.getBoundingClientRect();
    const w = Math.max(320, rect.width || window.innerWidth);
    const h = Math.max(240, rect.height || window.innerHeight);
    if (!this._positioned) {
      this._length = Math.max(320, Math.min(DEFAULT_LENGTH, Math.round(w * 0.62)));
      this._cx = Math.round(w * 0.5);
      this._cy = Math.round(h * 0.5);
      this._positioned = true;
    } else {
      this._length = Math.max(RULER_MIN_LENGTH, Math.min(this.getMaxRulerLength(), this._length));
      this.clampCenterToHost();
    }
  }

  private clampCenterToHost(): void {
    const rect = this._host.getBoundingClientRect();
    const w = Math.max(200, rect.width || window.innerWidth);
    const h = Math.max(200, rect.height || window.innerHeight);
    const pad = 44;
    this._cx = Math.max(pad, Math.min(w - pad, this._cx));
    this._cy = Math.max(pad, Math.min(h - pad, this._cy));
  }

  private syncFromStore(): void {
    const visible = this.isVisible;
    this._el.classList.toggle('is-hidden', !visible);
    this._el.hidden = !visible;
    if (!visible) {
      this.clearActiveDrawingTrace();
      return;
    }

    this.ensureInitialPosition();
    this.applyTransform();
    this.renderTicksIfNeeded();

    const gs = store.guidesSettings;
    const snapActive = gs.enabled && gs.rulerAngleSnap;
    this._snapBtnEl?.classList.toggle('is-active', snapActive);
    this._snapBtnEl?.setAttribute('aria-pressed', String(snapActive));
    if (this._unitBtnEl) this._unitBtnEl.textContent = this._unit;
    if (this._angleReadoutEl) {
      const display = Math.abs(this._angleDeg) < 0.05 ? 0 : this._angleDeg;
      this._angleReadoutEl.textContent = `${display.toFixed(1)}°`;
    }
  }

  private applyTransform(): void {
    this._el.style.width = `${this._length}px`;
    this._el.style.height = `${this._thickness}px`;
    const left = this._cx - this._length / 2;
    const top = this._cy - this._thickness / 2;
    this._el.style.transform = `translate3d(${left.toFixed(1)}px, ${top.toFixed(1)}px, 0) rotate(${this._angleDeg.toFixed(2)}deg)`;
    if (this._angleReadoutEl) {
      const display = Math.abs(this._angleDeg) < 0.05 ? 0 : this._angleDeg;
      this._angleReadoutEl.textContent = `${display.toFixed(1)}°`;
    }
  }

  private renderTicksIfNeeded(): void {
    if (!this._ticksSvg) return;
    const zoom = Math.max(0.15, store.zoom || 1);
    if (
      Math.abs(zoom - this._lastZoomRendered) < 0.002 &&
      this._unit === this._lastUnitRendered &&
      this._length === this._lastLengthRendered
    ) {
      return;
    }
    this._lastZoomRendered = zoom;
    this._lastUnitRendered = this._unit;
    this._lastLengthRendered = this._length;

    const h = this._thickness;
    const ticks = computeRulerTicks(this._length, zoom, this._unit, 26);

    this._ticksSvg.setAttribute('width', String(this._length));
    this._ticksSvg.setAttribute('height', String(h));
    this._ticksSvg.setAttribute('viewBox', `0 0 ${this._length} ${h}`);
    this._ticksSvg.setAttribute('preserveAspectRatio', 'none');

    // Build SVG elements with explicit SVG namespace so ticks render reliably across all browsers
    const frag = document.createDocumentFragment();
    const hudAvoidRadius = this._length < 360 ? 96 : 114;

    for (let i = 0; i < ticks.length; i++) {
      const tk = ticks[i];
      const xStr = tk.offsetPx.toFixed(2);
      const len = tk.kind === 'major' ? 14 : tk.kind === 'medium' ? 9 : 5.5;
      const strokeOpacity = tk.kind === 'major' ? '0.84' : tk.kind === 'medium' ? '0.56' : '0.36';
      const strokeWidth = tk.kind === 'major' ? '1.35' : tk.kind === 'medium' ? '1.05' : '0.9';

      const topLine = document.createElementNS(SVG_NS, 'line');
      topLine.setAttribute('class', `vr-tick vr-tick-${tk.kind}`);
      topLine.setAttribute('x1', xStr);
      topLine.setAttribute('y1', '0');
      topLine.setAttribute('x2', xStr);
      topLine.setAttribute('y2', String(len));
      topLine.setAttribute('stroke', 'currentColor');
      topLine.setAttribute('stroke-opacity', strokeOpacity);
      topLine.setAttribute('stroke-width', strokeWidth);
      frag.appendChild(topLine);

      const bottomLine = document.createElementNS(SVG_NS, 'line');
      bottomLine.setAttribute('class', `vr-tick vr-tick-${tk.kind}`);
      bottomLine.setAttribute('x1', xStr);
      bottomLine.setAttribute('y1', String(h));
      bottomLine.setAttribute('x2', xStr);
      bottomLine.setAttribute('y2', String(h - len));
      bottomLine.setAttribute('stroke', 'currentColor');
      bottomLine.setAttribute('stroke-opacity', strokeOpacity);
      bottomLine.setAttribute('stroke-width', strokeWidth);
      frag.appendChild(bottomLine);

      if (tk.label !== undefined) {
        const distFromCenter = Math.abs(tk.offsetPx - this._length / 2);
        if (distFromCenter > hudAvoidRadius && tk.offsetPx > 34 && tk.offsetPx < this._length - 34) {
          const textEl = document.createElementNS(SVG_NS, 'text');
          textEl.setAttribute('class', 'vr-tick-label');
          textEl.setAttribute('x', xStr);
          textEl.setAttribute('y', '24');
          textEl.setAttribute('text-anchor', 'middle');
          textEl.setAttribute('fill', 'currentColor');
          textEl.setAttribute('fill-opacity', '0.78');
          textEl.textContent = tk.label;
          frag.appendChild(textEl);
        }
      }
    }

    this._ticksSvg.replaceChildren(frag);
  }

  private bindEvents(): void {
    const onPointerMove = (e: PointerEvent) => {
      if (!this._dragMode || e.pointerId !== this._dragPointerId) return;
      e.preventDefault();
      if (this._dragMode === 'move') {
        const dx = e.clientX - this._dragStartClientX;
        const dy = e.clientY - this._dragStartClientY;
        this._cx = this._dragOriginCx + dx;
        this._cy = this._dragOriginCy + dy;
        this.clampCenterToHost();
        this.applyTransform();
      } else if (this._dragMode === 'rotate') {
        const hostRect = this._host.getBoundingClientRect();
        const centerClientX = hostRect.left + this._cx;
        const centerClientY = hostRect.top + this._cy;
        const curAngle = angleDegFromCenter(centerClientX, centerClientY, e.clientX, e.clientY);
        const delta = curAngle - this._rotateStartPointerAngle;
        const rawNext = this._rotateStartRulerAngle + delta;
        const gs = store.guidesSettings;
        const snapEnabled = gs.enabled && gs.rulerAngleSnap;
        this._angleDeg = snapRulerAngle(rawNext, snapEnabled, e.altKey);
        this.applyTransform();
      } else if (this._dragMode === 'resize-left' || this._dragMode === 'resize-right') {
        const dx = e.clientX - this._dragStartClientX;
        const dy = e.clientY - this._dragStartClientY;
        const side = this._dragMode === 'resize-left' ? 'left' : 'right';
        const next = computeResizedRulerGeometry(
          {
            cx: this._dragOriginCx,
            cy: this._dragOriginCy,
            length: this._dragOriginLength,
            angleDeg: this._angleDeg,
          },
          side,
          dx,
          dy,
          RULER_MIN_LENGTH,
          this.getMaxRulerLength()
        );
        this._cx = next.cx;
        this._cy = next.cy;
        this._length = next.length;
        this.applyTransform();
        this.renderTicksIfNeeded();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!this._dragMode || e.pointerId !== this._dragPointerId) return;
      this._dragMode = null;
      this._dragPointerId = -1;
      this._el.classList.remove('is-dragging', 'is-rotating', 'is-resizing');
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
    };

    // Drag body to move, end knobs to rotate, or outer edges to resize length.
    // Stop propagation on HUD buttons WITHOUT preventDefault so clicks fire cleanly
    // and never leak down into the PDF viewport pointer handler.
    this._el.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('.vr-center-hud')) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      this._dragPointerId = e.pointerId;
      const resizeHandle = target?.closest<HTMLElement>('[data-vr-resize]');
      const rotHandle = target?.closest<HTMLElement>('[data-vr-rotate]');

      if (resizeHandle) {
        const side = resizeHandle.getAttribute('data-vr-resize');
        this._dragMode = side === 'left' ? 'resize-left' : 'resize-right';
        this._el.classList.add('is-resizing');
        this._dragStartClientX = e.clientX;
        this._dragStartClientY = e.clientY;
        this._dragOriginCx = this._cx;
        this._dragOriginCy = this._cy;
        this._dragOriginLength = this._length;
      } else if (rotHandle) {
        this._dragMode = 'rotate';
        this._el.classList.add('is-rotating');
        const hostRect = this._host.getBoundingClientRect();
        const centerClientX = hostRect.left + this._cx;
        const centerClientY = hostRect.top + this._cy;
        this._rotateStartPointerAngle = angleDegFromCenter(centerClientX, centerClientY, e.clientX, e.clientY);
        this._rotateStartRulerAngle = this._angleDeg;
      } else {
        this._dragMode = 'move';
        this._el.classList.add('is-dragging');
        this._dragStartClientX = e.clientX;
        this._dragStartClientY = e.clientY;
        this._dragOriginCx = this._cx;
        this._dragOriginCy = this._cy;
      }

      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('pointerup', onPointerUp, true);
      window.addEventListener('pointercancel', onPointerUp, true);
    });

    // Mousewheel over ruler rotates smoothly (±1°, or ±5° with Shift)
    this._el.addEventListener(
      'wheel',
      (e: WheelEvent) => {
        if (!this.isVisible) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 5 : 1;
        const dir = e.deltaY > 0 ? 1 : -1;
        this._angleDeg = normalizeAngleDeg(Math.round((this._angleDeg + dir * step) * 10) / 10);
        this.applyTransform();
      },
      { passive: false }
    );

    // Double-click angle pill toggles 0° / 90°
    this._el.querySelector('#vr-angle-reset-btn')?.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._angleDeg = Math.abs(this._angleDeg) < 1 ? 90 : 0;
      this.applyTransform();
    });

    // Unit switcher
    this._unitBtnEl?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const idx = UNIT_CYCLE.indexOf(this._unit);
      this._unit = UNIT_CYCLE[(idx + 1) % UNIT_CYCLE.length];
      if (this._unitBtnEl) this._unitBtnEl.textContent = this._unit;
      this.renderTicksIfNeeded();
    });

    // Quick +90° rotate
    this._el.querySelector('#vr-rot90-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._angleDeg = normalizeAngleDeg(Math.round(this._angleDeg / 90) * 90 + 90);
      this.applyTransform();
    });

    // Toggle magnetic angle detents
    this._snapBtnEl?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const gs = store.guidesSettings;
      store.updateGuidesSettings({
        enabled: true,
        rulerAngleSnap: !gs.rulerAngleSnap,
      });
    });

    // Close button
    this._el.querySelector('#vr-close-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      store.setRulerOpen(false);
    });

    window.addEventListener('resize', () => {
      if (this.isVisible) {
        this.clampCenterToHost();
        this.applyTransform();
      }
    });
  }

  /**
   * Projects a viewport client point `(clientX, clientY)` onto the ruler's top or bottom edge
   * when the ruler is visible and `rulerEdgeSnap` is enabled.
   */
  public snapClientPoint(
    clientX: number,
    clientY: number,
    lockedEdge: RulerEdge | null = null,
    strokePaddingPx: number = 0
  ): RulerProjectionResult {
    if (!this.isVisible) {
      return { snapped: false, edge: null, x: clientX, y: clientY, alongPx: 0, perpPx: 0 };
    }
    const gs = store.guidesSettings;
    if (!gs.enabled || !gs.rulerEdgeSnap) {
      return { snapped: false, edge: null, x: clientX, y: clientY, alongPx: 0, perpPx: 0 };
    }

    const hostRect = this._host.getBoundingClientRect();
    const rulerClient = {
      cx: hostRect.left + this._cx,
      cy: hostRect.top + this._cy,
      length: this._length,
      thickness: this._thickness,
      angleDeg: this._angleDeg,
    };

    return projectPointToRulerEdge(
      clientX,
      clientY,
      rulerClient,
      20,
      lockedEdge,
      strokePaddingPx
    );
  }

  /** Highlights the active drawing edge and shows live traced stroke distance on the ruler HUD. */
  public setActiveDrawingTrace(edge: RulerEdge | null, distanceCssPx?: number): void {
    if (this._activeEdge !== edge) {
      this._activeEdge = edge;
      this._el.classList.toggle('is-edge-top-active', edge === 'top');
      this._el.classList.toggle('is-edge-bottom-active', edge === 'bottom');
    }
    if (!this._distanceBadgeEl) return;
    if (edge && typeof distanceCssPx === 'number' && distanceCssPx > 1) {
      this._distanceBadgeEl.textContent = formatRulerDistance(distanceCssPx, store.zoom || 1, this._unit);
      this._distanceBadgeEl.classList.remove('is-empty');
    } else {
      this._distanceBadgeEl.textContent = '';
      this._distanceBadgeEl.classList.add('is-empty');
    }
  }

  public clearActiveDrawingTrace(): void {
    this.setActiveDrawingTrace(null);
  }
}
