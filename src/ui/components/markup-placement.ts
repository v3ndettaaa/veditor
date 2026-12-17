import { instantiateMarkup, markupBounds } from '../../annotations/markup';
import { BulkAddAnnotationsCommand, history } from '../../core/history';
import { store } from '../../core/store';
import type { Annotation, Point } from '../../core/types';
import { rotatedPageSize } from '../../core/viewport';
import { tr } from '../i18n';
import { showToast } from './toast';

interface Placement {
  items: Annotation[];
  cancel: () => void;
  signal: AbortSignal;
}

let pending: Placement | undefined;

export function beginMarkupPlacement(items: Annotation[], preview: HTMLImageElement) {
  pending?.cancel();
  const doc = store.activeDocument;
  if (!doc || doc.readOnly || store.isDocSwitching) return;
  const tool = store.activeTool;
  const controller = new AbortController();
  const { signal } = controller;
  const hint = document.createElement('button');
  hint.className = 'markup-place-hint';
  hint.textContent = tr('Click the page to place  ·  Cancel', 'برای درج روی صفحه بزنید  ·  لغو');
  const ghost = preview.cloneNode() as HTMLImageElement;
  ghost.className = 'markup-ghost';
  ghost.alt = '';
  ghost.hidden = true;
  document.body.append(hint, ghost);
  const bounds = markupBounds(items);
  let ghostRafId = 0;
  const cancel = () => {
    if (ghostRafId) {
      cancelAnimationFrame(ghostRafId);
      ghostRafId = 0;
    }
    controller.abort();
    unsubscribe();
    hint.remove();
    ghost.remove();
    pending = undefined;
  };
  const unsubscribe = store.subscribe(() => {
    if (doc !== store.activeDocument || doc.readOnly || store.isDocSwitching || store.activeTool !== tool) cancel();
  });
  pending = { items, cancel, signal };
  hint.onclick = cancel;
  window.addEventListener('blur', cancel, { signal });
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  }, { signal, capture: true });
  window.addEventListener('pointerdown', event => {
    if (event.button === 2 || !(event.target instanceof HTMLCanvasElement && event.target.matches('.scratchpad-canvas'))) cancel();
  }, { signal, capture: true });
  let lastZoom = 0;
  let lastHidden = true;
  let pendingX = 0;
  let pendingY = 0;
  let pendingVisible = false;
  const flushGhostFrame = () => {
    ghostRafId = 0;
    if (signal.aborted) return;
    if (lastHidden !== !pendingVisible) {
      lastHidden = !pendingVisible;
      ghost.hidden = lastHidden;
    }
    if (!pendingVisible) return;
    const zoom = store.zoom;
    if (zoom !== lastZoom) {
      ghost.style.width = Math.max(4, bounds.width * zoom) + 'px';
      ghost.style.height = Math.max(4, bounds.height * zoom) + 'px';
      lastZoom = zoom;
    }
    ghost.style.transform = `translate3d(${pendingX}px,${pendingY}px,0) translate(-50%,-50%)`;
  };
  window.addEventListener('pointermove', event => {
    const canvas = event.target;
    pendingVisible = event.pointerType !== 'touch' && canvas instanceof HTMLCanvasElement && canvas.matches('.scratchpad-canvas');
    pendingX = event.clientX;
    pendingY = event.clientY;
    if (!ghostRafId) {
      ghostRafId = requestAnimationFrame(flushGhostFrame);
    }
  }, { signal, passive: true });
}

export function hasPendingMarkup() { return !!pending; }

// Called after the editor's palm and pinch filters, before any tool can start a stroke.
export function placePendingMarkup(event: PointerEvent, pageIndex: number, center: Point, repaint: () => void) {
  const placement = pending;
  if (!placement || event.button !== 0) return false;
  event.preventDefault();
  const commit = () => {
    if (pending !== placement) return;
    placement.cancel();
    const doc = store.activeDocument;
    const page = doc?.pages[pageIndex];
    if (!doc || doc.readOnly || !page || store.isDocSwitching) return;
    try {
      const size = rotatedPageSize(page, store.pageRotations[pageIndex] || 0);
      const copies = instantiateMarkup(placement.items, pageIndex, center, size);
      history.execute(new BulkAddAnnotationsCommand(pageIndex, copies, 'Place markup'));
      store.setActiveTool('select');
      store.setSelectedAnnotationIds(copies.map(a => a.id));
      repaint();
    } catch {
      showToast(tr('Could not place this markup.', 'درج نشانه انجام نشد.'), 'error');
    }
  };
  if (event.pointerType === 'touch') {
    // Wait for a single tap so the first contact of a pinch cannot add ink.
    const cleanup = new AbortController();
    const options = { capture: true, signal: cleanup.signal };
    const stop = () => cleanup.abort();
    placement.signal.addEventListener('abort', stop, { signal: cleanup.signal });
    window.addEventListener('pointerdown', stop, options);
    window.addEventListener('pointercancel', stop, options);
    window.addEventListener('pointerup', up => {
      stop();
      if (up.pointerId === event.pointerId && Math.hypot(up.clientX - event.clientX, up.clientY - event.clientY) < 10) commit();
    }, options);
  } else {
    commit();
  }
  return true;
}
