import type { Annotation, BoundingBox, Point } from '../core/types';
import { mergeBoundingBoxes } from '../utils/geometry';
import { getAnnotationSelectionBox, makeSelectionAnnotationId, offsetAnnotation, transformAnnotation } from './selection';

export function markupBounds(items: Annotation[]): BoundingBox {
  return mergeBoundingBoxes(items.map(item => {
    const b = getAnnotationSelectionBox(item);
    const cos = Math.abs(Math.cos(item.rotation || 0));
    const sin = Math.abs(Math.sin(item.rotation || 0));
    const width = b.width * cos + b.height * sin;
    const height = b.height * cos + b.width * sin;
    return { x: b.x + (b.width - width) / 2, y: b.y + (b.height - height) / 2, width, height };
  }));
}

export function canSaveMarkup(items: Annotation[]): boolean {
  return items.length > 0 && items.every(a => {
    if (a.pageIndex !== items[0].pageIndex || (a.type === 'link' && a.targetType === 'page')) return false;
    if (a.type === 'stamp' && a.stampType === 'custom' && !a.imageUrl?.startsWith('data:image/')) return false;
    if (a.type === 'sticky-note' && a.items?.length && !canSaveMarkup(a.items)) return false;
    return [a.box.x, a.box.y, a.box.width, a.box.height].every(Number.isFinite);
  });
}

// Embedded note contents use page coordinates too. Preserve their chronological
// order while replacing every identity, including nested strokes.
function rebind(a: Annotation, page: number, dx: number, dy: number) {
  a.id = makeSelectionAnnotationId();
  a.pageIndex = page;
  a.layerId = 'layer-default';
  delete a.locked;
  if (a.type === 'sticky-note') {
    if (a.expandedBox) {
      a.expandedBox.x += dx;
      a.expandedBox.y += dy;
    }
    for (const stroke of a.strokes) stroke.id = makeSelectionAnnotationId();
    for (const child of a.items ?? []) rebind(child, page, dx, dy);
  }
}

export function instantiateMarkup(items: Annotation[], page: number, center: Point, size?: { width: number; height: number }) {
  if (!canSaveMarkup(items)) throw new Error('Unsupported markup selection');
  const bounds = markupBounds(items);
  const start = (target: number, length: number, limit?: number) => {
    const origin = target - length / 2;
    if (limit === undefined) return origin;
    return Math.max(0, Math.min(origin, limit - length));
  };
  // A selection from a poster can exceed an entire notebook page. Fit it as
  // one unit so individual components are never stranded outside the page.
  const scale = size
    ? Math.min(1, size.width / Math.max(1, bounds.width), size.height / Math.max(1, bounds.height))
    : 1;
  const x = start(center.x, bounds.width * scale, size?.width);
  const y = start(center.y, bounds.height * scale, size?.height);
  const dx = x - bounds.x;
  const dy = y - bounds.y;
  const now = Date.now();
  return items.map(item => {
    const copy = offsetAnnotation(item, dx, dy);
    rebind(copy, page, dx, dy);
    const placed = scale === 1 ? copy : transformAnnotation(copy, {
      originX: x, originY: y, scaleX: scale, scaleY: scale, dx: 0, dy: 0,
    });
    placed.createdAt = placed.updatedAt = now;
    return placed;
  });
}
