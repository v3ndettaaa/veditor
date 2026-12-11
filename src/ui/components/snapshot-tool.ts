/**
 * Precision Snapshot Marquee Capture Tool & Floating Quick-Action Bar
 *
 * Lets the user drag a marquee region on any PDF/notebook page, fine-tune its
 * edges or drag it to reposition, and immediately:
 * - Copy high-DPI PNG to clipboard
 * - Download crisp PNG file
 * - Paste onto the current page or send directly to any other open PDF / Notebook tab
 * - Optionally include/exclude the active Reading Tint in the captured image
 */

import { store } from '../../core/store';
import { pdfEngine } from '../../core/pdf-engine';
import { annotationEngine } from '../../annotations/engine';
import { renderPageFormValuesToCanvas } from '../../core/pdf-forms';
import { stampTool } from '../../annotations/tools/stamp';
import { history, AddAnnotationCommand } from '../../core/history';
import { viewportManager } from '../../core/viewport';
import {
  createTintedPageCanvas,
  getReadingTintPreset,
  isDarkReadingTint,
  type ReadingTintMode,
} from '../../core/reading-tint';
import { getIconSvg } from '../../utils/icons';
import { escapeHtml } from '../../utils/html';
import { showToast } from './toast';
import { tr } from '../i18n';
import type { BoundingBox } from '../../core/types';

type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';

interface ActiveSnapshotBox {
  pageIndex: number;
  pageContainer: HTMLElement;
  /** Selection box in page points (PDF unscaled space). */
  box: BoundingBox;
  pageWidthPt: number;
  pageHeightPt: number;
}

export let snapshotController: SnapshotController | null = null;

export class SnapshotController {
  private _scrollContainer: HTMLElement;
  private _viewportHost: HTMLElement;
  private _active: ActiveSnapshotBox | null = null;
  private _overlayEl: HTMLElement | null = null;
  private _actionBarEl: HTMLElement;
  private _sendMenuEl: HTMLElement | null = null;
  private _includeTint: boolean = false;
  private _busy: boolean = false;

  private _dragState: {
    mode: 'create' | ResizeHandle;
    pointerId: number;
    pageIndex: number;
    pageContainer: HTMLElement;
    pageRect: DOMRect;
    pageWidthPt: number;
    pageHeightPt: number;
    startPt: { x: number; y: number };
    origBox: BoundingBox;
  } | null = null;

  constructor(scrollContainer: HTMLElement, viewportHost: HTMLElement) {
    snapshotController = this;
    this._scrollContainer = scrollContainer;
    this._viewportHost = viewportHost;

    this._actionBarEl = document.createElement('div');
    this._actionBarEl.id = 'snapshot-action-bar';
    this._actionBarEl.className = 'snapshot-action-bar is-hidden';
    this._viewportHost.appendChild(this._actionBarEl);

    this.bindEvents();
    store.subscribe(() => this.onStoreChange());
  }

  public get hasActiveSelection(): boolean {
    return this._active !== null;
  }

  public clear(): void {
    this._dragState = null;
    this._active = null;
    this.removeOverlayDom();
    this.hideActionBar();
  }

  private onStoreChange(): void {
    const isSnapTool = store.activeTool === 'snapshot' && Boolean(store.activeDocument);
    document.body.classList.toggle('is-snapshot-mode', isSnapTool);
    if (!isSnapTool && (this._active || this._dragState)) {
      this.clear();
      return;
    }
    if (this._active) {
      if (!this._active.pageContainer.isConnected) {
        this.clear();
      } else {
        this.syncOverlayRect();
        this.positionActionBar();
      }
    }
  }

  private bindEvents(): void {
    const onPointerDown = (e: PointerEvent) => {
      if (store.activeTool !== 'snapshot' || !store.activeDocument) return;
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('#snapshot-action-bar')) return;

      // Check if adjusting an existing snapshot box (handle or body drag)
      const handleEl = target.closest<HTMLElement>('[data-snap-handle]');
      if (handleEl && this._active) {
        e.preventDefault();
        e.stopPropagation();
        const mode = handleEl.getAttribute('data-snap-handle') as ResizeHandle;
        const pageRect = this._active.pageContainer.getBoundingClientRect();
        const zoom = Math.max(0.05, store.zoom || 1);
        this._dragState = {
          mode,
          pointerId: e.pointerId,
          pageIndex: this._active.pageIndex,
          pageContainer: this._active.pageContainer,
          pageRect,
          pageWidthPt: this._active.pageWidthPt,
          pageHeightPt: this._active.pageHeightPt,
          startPt: {
            x: (e.clientX - pageRect.left) / zoom,
            y: (e.clientY - pageRect.top) / zoom,
          },
          origBox: { ...this._active.box },
        };
        this.hideActionBar();
        window.addEventListener('pointermove', onPointerMove, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('pointercancel', onPointerUp, true);
        return;
      }

      // Start a brand-new marquee capture on a PDF page container
      const pageContainer = target.closest<HTMLElement>('.pdf-page-container');
      if (!pageContainer) return;
      const pageIndex = parseInt(pageContainer.getAttribute('data-page-index') || '-1', 10);
      if (pageIndex < 0) return;

      e.preventDefault();
      e.stopPropagation();

      const pageRect = pageContainer.getBoundingClientRect();
      const zoom = Math.max(0.05, store.zoom || 1);
      const pageWidthPt = pageRect.width / zoom;
      const pageHeightPt = pageRect.height / zoom;
      const startX = Math.max(0, Math.min(pageWidthPt, (e.clientX - pageRect.left) / zoom));
      const startY = Math.max(0, Math.min(pageHeightPt, (e.clientY - pageRect.top) / zoom));

      // Default tint toggle to match whether a non-normal reading tint is currently active
      this._includeTint = store.readingTint !== 'normal';
      this.hideActionBar();

      this._active = {
        pageIndex,
        pageContainer,
        box: { x: startX, y: startY, width: 1, height: 1 },
        pageWidthPt,
        pageHeightPt,
      };
      this.ensureOverlayDom(pageContainer);
      this.syncOverlayRect();

      this._dragState = {
        mode: 'create',
        pointerId: e.pointerId,
        pageIndex,
        pageContainer,
        pageRect,
        pageWidthPt,
        pageHeightPt,
        startPt: { x: startX, y: startY },
        origBox: { x: startX, y: startY, width: 0, height: 0 },
      };

      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('pointerup', onPointerUp, true);
      window.addEventListener('pointercancel', onPointerUp, true);
    };

    const onPointerMove = (e: PointerEvent) => {
      const ds = this._dragState;
      if (!ds || !this._active || e.pointerId !== ds.pointerId) return;
      e.preventDefault();
      const zoom = Math.max(0.05, store.zoom || 1);
      const curX = Math.max(0, Math.min(ds.pageWidthPt, (e.clientX - ds.pageRect.left) / zoom));
      const curY = Math.max(0, Math.min(ds.pageHeightPt, (e.clientY - ds.pageRect.top) / zoom));

      if (ds.mode === 'create') {
        const x = Math.min(ds.startPt.x, curX);
        const y = Math.min(ds.startPt.y, curY);
        const width = Math.abs(curX - ds.startPt.x);
        const height = Math.abs(curY - ds.startPt.y);
        this._active.box = { x, y, width, height };
      } else if (ds.mode === 'move') {
        const dx = curX - ds.startPt.x;
        const dy = curY - ds.startPt.y;
        const nx = Math.max(0, Math.min(ds.pageWidthPt - ds.origBox.width, ds.origBox.x + dx));
        const ny = Math.max(0, Math.min(ds.pageHeightPt - ds.origBox.height, ds.origBox.y + dy));
        this._active.box = { ...ds.origBox, x: nx, y: ny };
      } else {
        const b = { ...ds.origBox };
        const minSize = 14;
        const dx = curX - ds.startPt.x;
        const dy = curY - ds.startPt.y;

        if (ds.mode.includes('w')) {
          const newLeft = Math.max(0, Math.min(b.x + b.width - minSize, b.x + dx));
          b.width = b.x + b.width - newLeft;
          b.x = newLeft;
        }
        if (ds.mode.includes('e')) {
          b.width = Math.max(minSize, Math.min(ds.pageWidthPt - b.x, b.width + dx));
        }
        if (ds.mode.includes('n')) {
          const newTop = Math.max(0, Math.min(b.y + b.height - minSize, b.y + dy));
          b.height = b.y + b.height - newTop;
          b.y = newTop;
        }
        if (ds.mode.includes('s')) {
          b.height = Math.max(minSize, Math.min(ds.pageHeightPt - b.y, b.height + dy));
        }
        this._active.box = b;
      }

      this.syncOverlayRect();
    };

    const onPointerUp = (e: PointerEvent) => {
      const ds = this._dragState;
      if (!ds || e.pointerId !== ds.pointerId) return;
      this._dragState = null;
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);

      if (!this._active || this._active.box.width < 10 || this._active.box.height < 10) {
        this.clear();
        return;
      }

      this.syncOverlayRect();
      this.renderActionBar();
      this.positionActionBar();
    };

    this._scrollContainer.addEventListener('pointerdown', onPointerDown, true);
    this._scrollContainer.addEventListener(
      'scroll',
      () => {
        if (this._active && !this._dragState) {
          this.positionActionBar();
        }
      },
      { passive: true }
    );

    window.addEventListener('resize', () => {
      if (this._active && !this._dragState) {
        this.positionActionBar();
      }
    });

    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (store.activeTool !== 'snapshot') return;
      if (e.key === 'Escape') {
        if (this._active) {
          e.preventDefault();
          e.stopPropagation();
          this.clear();
        } else {
          store.setActiveTool('select');
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && this._active) {
        e.preventDefault();
        e.stopPropagation();
        void this.copyToClipboard();
      }
    });

    // Close send dropdown if clicking outside
    document.addEventListener('pointerdown', (e: PointerEvent) => {
      if (!this._sendMenuEl || this._sendMenuEl.classList.contains('is-hidden')) return;
      const target = e.target as HTMLElement | null;
      if (target && !this._actionBarEl.contains(target)) {
        this._sendMenuEl.classList.add('is-hidden');
      }
    });
  }

  private ensureOverlayDom(pageContainer: HTMLElement): void {
    this.removeOverlayDom();
    const overlay = document.createElement('div');
    overlay.className = 'snapshot-page-overlay';
    overlay.innerHTML = `
      <div class="snapshot-marquee-box" data-snap-handle="move">
        <span class="snapshot-size-badge" dir="ltr"></span>
        <span class="snapshot-handle is-nw" data-snap-handle="nw"></span>
        <span class="snapshot-handle is-n" data-snap-handle="n"></span>
        <span class="snapshot-handle is-ne" data-snap-handle="ne"></span>
        <span class="snapshot-handle is-e" data-snap-handle="e"></span>
        <span class="snapshot-handle is-se" data-snap-handle="se"></span>
        <span class="snapshot-handle is-s" data-snap-handle="s"></span>
        <span class="snapshot-handle is-sw" data-snap-handle="sw"></span>
        <span class="snapshot-handle is-w" data-snap-handle="w"></span>
      </div>
    `;
    pageContainer.appendChild(overlay);
    this._overlayEl = overlay;
  }

  private removeOverlayDom(): void {
    this._overlayEl?.remove();
    this._overlayEl = null;
  }

  private syncOverlayRect(): void {
    if (!this._overlayEl || !this._active) return;
    const zoom = Math.max(0.05, store.zoom || 1);
    const { x, y, width, height } = this._active.box;
    const boxEl = this._overlayEl.querySelector<HTMLElement>('.snapshot-marquee-box');
    const badgeEl = this._overlayEl.querySelector<HTMLElement>('.snapshot-size-badge');
    if (boxEl) {
      boxEl.style.left = `${(x * zoom).toFixed(1)}px`;
      boxEl.style.top = `${(y * zoom).toFixed(1)}px`;
      boxEl.style.width = `${Math.max(2, width * zoom).toFixed(1)}px`;
      boxEl.style.height = `${Math.max(2, height * zoom).toFixed(1)}px`;
    }
    if (badgeEl) {
      const pxW = Math.round(width * 3); // 216 DPI output preview
      const pxH = Math.round(height * 3);
      badgeEl.textContent = `${Math.round(width)} × ${Math.round(height)} pt · ${pxW}×${pxH}px`;
    }
  }

  private hideActionBar(): void {
    this._actionBarEl.classList.add('is-hidden');
    this._sendMenuEl = null;
  }

  private renderActionBar(): void {
    if (!this._active) {
      this.hideActionBar();
      return;
    }
    const activeDoc = store.activeDocument;
    const otherDocs = Array.from(store.openDocuments.values()).filter(
      (d) => d.id !== activeDoc?.id && !d.readOnly
    );
    const hasTint = store.readingTint !== 'normal';
    const tintPreset = getReadingTintPreset(store.readingTint);

    this._actionBarEl.innerHTML = `
      <div class="snap-bar-inner">
        <button type="button" class="snap-btn snap-btn-primary" id="snap-copy-btn" title="${tr('Copy high-DPI PNG to clipboard (Ctrl+C)', 'کپی تصویر با کیفیت بالا در کلیپ‌بورد (Ctrl+C)')}">
          ${getIconSvg('copy', 14)}
          <span>${tr('Copy', 'کپی')}</span>
        </button>
        <button type="button" class="snap-btn" id="snap-save-btn" title="${tr('Save selected region as PNG', 'ذخیره محدوده انتخابی به صورت PNG')}">
          ${getIconSvg('download', 14)}
          <span>${tr('Save PNG', 'ذخیره PNG')}</span>
        </button>
        <div class="snap-send-wrap">
          <button type="button" class="snap-btn" id="snap-send-btn" title="${tr('Paste on current page or send to another open document / notebook', 'چسباندن روی صفحه یا ارسال به تب/دفترچه دیگر')}">
            ${getIconSvg('imagePlus', 14)}
            <span>${tr('Send to…', 'ارسال به…')}</span>
            ${getIconSvg('chevronDown', 12)}
          </button>
          <div class="snap-send-menu is-hidden" id="snap-send-menu" role="menu">
            ${
              !activeDoc?.readOnly
                ? `
              <button type="button" class="snap-menu-item" data-snap-target="__current__">
                <span class="snap-menu-icon">${getIconSvg('pagePlus', 14)}</span>
                <span class="snap-menu-label">${tr('Paste on Current Page', 'قرار دادن روی همین صفحه')}</span>
              </button>
            `
                : ''
            }
            ${
              otherDocs.length > 0
                ? `
              <div class="snap-menu-sep"></div>
              <div class="snap-menu-head">${tr('Open Tabs & Notebooks', 'تب‌ها و دفترچه‌های باز')}</div>
              ${otherDocs
                .map(
                  (d) => `
                <button type="button" class="snap-menu-item" data-snap-target="${escapeHtml(d.id)}">
                  <span class="snap-menu-icon">${getIconSvg(d.notebook ? 'notebook' : 'fileText', 14)}</span>
                  <span class="snap-menu-label">${escapeHtml(d.name)}</span>
                </button>
              `
                )
                .join('')}
            `
                : ''
            }
          </div>
        </div>
        ${
          hasTint
            ? `
          <div class="snap-bar-sep"></div>
          <button
            type="button"
            class="snap-btn snap-tint-toggle ${this._includeTint ? 'active' : ''}"
            id="snap-tint-btn"
            title="${tr('Include active reading tint in snapshot', 'اعمال رنگ مطالعه فعال روی اسنپ‌شات')}"
          >
            <span class="snap-tint-dot" style="background:${tintPreset.swatchBg};border-color:${tintPreset.swatchFg};"></span>
            <span>${tr(tintPreset.labelEn, tintPreset.labelFa)}</span>
          </button>
        `
            : ''
        }
        <div class="snap-bar-sep"></div>
        <button type="button" class="snap-btn snap-btn-icon" id="snap-close-btn" title="${tr('Cancel (Esc)', 'لغو (Esc)')}">
          ${getIconSvg('close', 14)}
        </button>
      </div>
    `;

    this._actionBarEl.classList.remove('is-hidden');
    this._sendMenuEl = this._actionBarEl.querySelector<HTMLElement>('#snap-send-menu');

    this._actionBarEl.querySelector('#snap-copy-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.copyToClipboard();
    });
    this._actionBarEl.querySelector('#snap-save-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.saveAsPng();
    });
    this._actionBarEl.querySelector('#snap-send-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._sendMenuEl?.classList.toggle('is-hidden');
    });
    this._actionBarEl.querySelectorAll<HTMLButtonElement>('[data-snap-target]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetId = btn.getAttribute('data-snap-target');
        this._sendMenuEl?.classList.add('is-hidden');
        if (targetId === '__current__') {
          void this.pasteIntoDocument(store.activeDocument?.id || '');
        } else if (targetId) {
          void this.pasteIntoDocument(targetId);
        }
      });
    });
    this._actionBarEl.querySelector('#snap-tint-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._includeTint = !this._includeTint;
      this.renderActionBar();
      this.positionActionBar();
    });
    this._actionBarEl.querySelector('#snap-close-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.clear();
    });
  }

  private positionActionBar(): void {
    if (!this._active || this._actionBarEl.classList.contains('is-hidden')) return;
    const hostRect = this._viewportHost.getBoundingClientRect();
    const pageRect = this._active.pageContainer.getBoundingClientRect();
    const zoom = Math.max(0.05, store.zoom || 1);
    const { x, y, width, height } = this._active.box;

    const selLeft = pageRect.left - hostRect.left + x * zoom;
    const selTop = pageRect.top - hostRect.top + y * zoom;
    const selW = width * zoom;
    const selH = height * zoom;

    const barW = this._actionBarEl.offsetWidth || 320;
    const barH = this._actionBarEl.offsetHeight || 42;

    let left = selLeft + selW / 2 - barW / 2;
    left = Math.max(12, Math.min(hostRect.width - barW - 12, left));

    let top = selTop + selH + 12;
    if (top + barH > hostRect.height - 16) {
      top = Math.max(12, selTop - barH - 12);
    }

    this._actionBarEl.style.left = `${Math.round(left)}px`;
    this._actionBarEl.style.top = `${Math.round(top)}px`;
  }

  /**
   * Renders the selected page region at high DPI (216 DPI = 3× PDF points, capped safely)
   * combining the PDF page bitmap, optional Reading Tint, AcroForm values, and committed annotations.
   */
  private async renderCapturedCanvas(): Promise<HTMLCanvasElement | null> {
    if (!this._active || !store.activeDocument) return null;
    const { pageIndex, box } = this._active;
    const doc = store.activeDocument;

    // 3× (216 DPI) crisp capture, scaled down gently only if huge to keep memory instant
    const maxDim = 2600;
    let captureScale = 3.0;
    if (box.width * captureScale > maxDim || box.height * captureScale > maxDim) {
      captureScale = Math.max(1.5, Math.min(maxDim / Math.max(1, box.width), maxDim / Math.max(1, box.height)));
    }

    const effectiveTint: ReadingTintMode = this._includeTint ? store.readingTint : 'normal';
    const rawPage = document.createElement('canvas');
    const totalRotation = store.pageRotations[pageIndex] || 0;
    const rendered = await pdfEngine.renderPageAtScale(pageIndex, rawPage, captureScale, totalRotation);
    if (!rendered || rawPage.width <= 0 || rawPage.height <= 0) {
      return null;
    }

    const sourceCanvas =
      effectiveTint !== 'normal' ? createTintedPageCanvas(rawPage, effectiveTint) : rawPage;

    const fctx = sourceCanvas.getContext('2d');
    if (fctx) {
      await renderPageFormValuesToCanvas(fctx, pageIndex, captureScale);
      const pageAnns = doc.annotations[pageIndex] || [];
      if (pageAnns.length > 0) {
        const layers = doc.layers?.[pageIndex] || [];
        const useDark = isDarkReadingTint(effectiveTint);
        const hlAnns = pageAnns.filter((a) => a.type === 'highlighter');
        const mainAnns = pageAnns.filter((a) => a.type !== 'highlighter');
        annotationEngine.setDarkModeOverride(useDark);
        try {
          if (hlAnns.length > 0) {
            fctx.save();
            fctx.globalCompositeOperation = useDark ? 'screen' : 'multiply';
            annotationEngine.renderCommittedAnnotations(fctx, hlAnns, layers, captureScale);
            fctx.restore();
          }
          if (mainAnns.length > 0) {
            annotationEngine.renderCommittedAnnotations(fctx, mainAnns, layers, captureScale);
          }
        } finally {
          annotationEngine.setDarkModeOverride(null);
        }
      }
    }

    const sx = Math.max(0, Math.round(box.x * captureScale));
    const sy = Math.max(0, Math.round(box.y * captureScale));
    const sw = Math.max(1, Math.min(sourceCanvas.width - sx, Math.round(box.width * captureScale)));
    const sh = Math.max(1, Math.min(sourceCanvas.height - sy, Math.round(box.height * captureScale)));

    const crop = document.createElement('canvas');
    crop.width = sw;
    crop.height = sh;
    const cctx = crop.getContext('2d');
    if (!cctx) return null;
    cctx.fillStyle = getReadingTintPreset(effectiveTint).pageBackdrop;
    cctx.fillRect(0, 0, sw, sh);
    cctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    rawPage.width = 0;
    rawPage.height = 0;
    if (sourceCanvas !== rawPage) {
      sourceCanvas.width = 0;
      sourceCanvas.height = 0;
    }
    return crop;
  }

  private canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
  }

  private async copyToClipboard(): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    try {
      const canvas = await this.renderCapturedCanvas();
      if (!canvas) {
        showToast(tr('Could not capture region', 'خطا در ثبت تصویر محدوده'), 'error');
        return;
      }
      const blob = await this.canvasToBlob(canvas);
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) {
        showToast(tr('Could not encode PNG image', 'خطا در ساخت تصویر PNG'), 'error');
        return;
      }
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast(tr('Snapshot copied to clipboard', 'اسنپ‌شات در کلیپ‌بورد کپی شد'), 'success');
        this.clear();
      } else {
        // Graceful fallback: download if browser blocks clipboard image write
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `snapshot-${Date.now()}.png`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        showToast(tr('Clipboard unavailable — saved PNG instead', 'کلیپ‌بورد در دسترس نبود — فایل PNG ذخیره شد'), 'info');
        this.clear();
      }
    } catch (err) {
      console.error('Snapshot copy failed:', err);
      showToast(tr('Clipboard copy failed — try Save PNG', 'کپی در کلیپ‌بورد ناموفق بود — از ذخیره PNG استفاده کنید'), 'error');
    } finally {
      this._busy = false;
    }
  }

  private async saveAsPng(): Promise<void> {
    if (this._busy || !this._active) return;
    this._busy = true;
    try {
      const pageNum = this._active.pageIndex + 1;
      const docBase = (store.activeDocument?.name || 'Document').replace(/\.pdf$/i, '');
      const canvas = await this.renderCapturedCanvas();
      if (!canvas) return;
      const blob = await this.canvasToBlob(canvas);
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) return;

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${docBase}-p${pageNum}-snapshot.png`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      showToast(tr('Snapshot saved as PNG', 'اسنپ‌شات با فرمت PNG ذخیره شد'), 'success');
      this.clear();
    } finally {
      this._busy = false;
    }
  }

  private async pasteIntoDocument(targetDocId: string): Promise<void> {
    if (this._busy || !this._active || !targetDocId) return;
    const targetDoc = store.openDocuments.get(targetDocId);
    if (!targetDoc || targetDoc.readOnly) return;

    this._busy = true;
    try {
      const sourceBox = { ...this._active.box };
      const sourcePageIndex = this._active.pageIndex;
      const canvas = await this.renderCapturedCanvas();
      if (!canvas) return;
      const dataUrl = canvas.toDataURL('image/png');
      canvas.width = 0;
      canvas.height = 0;

      // Prime image cache for immediate zero-flicker paint
      const img = new Image();
      img.src = dataUrl;
      await new Promise<void>((res) => {
        if (img.complete) res();
        else {
          img.onload = () => res();
          img.onerror = () => res();
        }
      });
      stampTool.primeImage(dataUrl, img);

      const isSameDoc = targetDocId === store.activeDocument?.id;
      if (!isSameDoc) {
        store.switchDocumentTab(targetDocId);
        // Allow active document mount / layout to settle briefly
        await new Promise((r) => window.setTimeout(r, 80));
      }

      const activeDocNow = store.activeDocument;
      if (!activeDocNow) return;
      const destPageIndex = isSameDoc ? sourcePageIndex : (activeDocNow.activePageIndex || 0);
      const pageMeta = activeDocNow.pages?.[destPageIndex];
      const pageW = pageMeta?.width || 612;
      const pageH = pageMeta?.height || 792;

      // Preserve aspect ratio and fit neatly within destination page
      const maxInsertW = pageW * 0.72;
      const maxInsertH = pageH * 0.72;
      const scaleFit = Math.min(1, maxInsertW / Math.max(1, sourceBox.width), maxInsertH / Math.max(1, sourceBox.height));
      const insertW = Math.max(36, sourceBox.width * scaleFit);
      const insertH = Math.max(36, sourceBox.height * scaleFit);

      const centerPt = isSameDoc
        ? {
            x: Math.min(pageW - insertW / 2 - 12, sourceBox.x + sourceBox.width / 2 + 18),
            y: Math.min(pageH - insertH / 2 - 12, sourceBox.y + sourceBox.height / 2 + 18),
          }
        : {
            x: pageW / 2,
            y: pageH / 2,
          };

      const layerId = activeDocNow.layers?.[destPageIndex]?.[0]?.id || 'layer-default';
      const ann = stampTool.createCustomImageStamp(centerPt, destPageIndex, layerId, dataUrl, insertW, insertH);
      history.execute(new AddAnnotationCommand(destPageIndex, ann));
      store.setActiveTool('select');
      store.selectAnnotation(ann.id);
      if (!isSameDoc) {
        viewportManager.scrollToPage(destPageIndex);
      }
      window.app?.repaintAllRenderedAnnotations();
      this.clear();

      showToast(
        isSameDoc
          ? tr('Snapshot pasted onto page', 'اسنپ‌شات روی صفحه قرار گرفت')
          : tr(`Snapshot sent to "${activeDocNow.name}"`, `اسنپ‌شات به «${activeDocNow.name}» ارسال شد`),
        'success'
      );
    } finally {
      this._busy = false;
    }
  }
}
