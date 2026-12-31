import type { HighlighterAnnotation, Point } from '../core/types';

/** PDF highlights may store corners in Z order. Return the same perimeter for paint and picking. */
export function highlightQuads({ box, quadPoints }: HighlighterAnnotation): Point[][] {
  return (quadPoints ?? []).filter(quad => quad.length >= 3).map(quad => {
    const cx = quad.reduce((sum, p) => sum + p.x, 0) / quad.length;
    const cy = quad.reduce((sum, p) => sum + p.y, 0) / quad.length;
    return [...quad]
      .sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx))
      .map(p => ({ x: box.x + p.x * box.width, y: box.y + p.y * box.height }));
  });
}
