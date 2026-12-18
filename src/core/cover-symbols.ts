// The same 24-unit paths are used for buttons, inline SVG and Canvas Path2D.
// Only store the stable ID in a notebook, never arbitrary SVG markup.
export const COVER_ICONS = [
  {
    id: 'book', en: 'Open book', fa: 'کتاب', tint: '#5676e5',
    path: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14M6 9h2m8 0h2'
  },
  {
    id: 'atom', en: 'Atom', fa: 'اتم', tint: '#8758d9',
    path: 'M4.6 4.6a10.5 4.4 45 1 0 14.8 14.8A10.5 4.4 45 1 0 4.6 4.6Zm0 14.8a10.5 4.4 -45 1 0 14.8-14.8A10.5 4.4 -45 1 0 4.6 19.4ZM11.5 12a.5.5 0 1 0 1 0 .5.5 0 1 0-1 0'
  },
  {
    id: 'flask', en: 'Chemistry', fa: 'شیمی', tint: '#099aa8',
    path: 'M8 3h8m-6 0v6L3.8 18.3Q2.2 21 5.5 21h13q3.3 0 1.7-2.7L14 9V3M7 14q2-1.6 5 0t5 0'
  },
  {
    id: 'leaf', en: 'Leaf', fa: 'برگ', tint: '#259466',
    path: 'M20.5 3c-3 2-7.5 1-12 3.5C3 9.5 3 15 6 18s9.3 3.1 12.3-2.8C20 12 20.5 7 20.5 3ZM3 21l12-11m-5 5h4'
  },
  {
    id: 'globe', en: 'Globe', fa: 'کرهٔ زمین', tint: '#2a88c7',
    path: 'M2.5 12a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0ZM12 2.5c-5.8 5-5.8 14 0 19 5.8-5 5.8-14 0-19ZM3 12h18'
  },
  {
    id: 'code', en: 'Code', fa: 'برنامه‌نویسی', tint: '#5464bd',
    path: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16'
  },
  {
    id: 'music', en: 'Music', fa: 'موسیقی', tint: '#b04fc1',
    path: 'M9 18V6l12-3v12M9 10l12-3M9 18a3 2.7 0 1 1-6 0 3 2.7 0 1 1 6 0Zm12-3a3 2.7 0 1 1-6 0 3 2.7 0 1 1 6 0Z'
  },
  {
    id: 'palette', en: 'Art', fa: 'هنر', tint: '#d46b36',
    path: 'M12 2.5a9.5 9.5 0 1 0 0 19q3 0 2-3-1.2-3.5 2.5-3.5h1.2q4 0 4-4.1C21.7 6.1 17 2.5 12 2.5ZM7 10h.6M11 7h.6M16 8.5h.6M7.5 15h.6'
  },
  {
    id: 'star', en: 'Star', fa: 'ستاره', tint: '#c48a16',
    path: 'm12 2 3.1 6.4 7 1-5.1 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5.1-5 7-1Z'
  },
  {
    id: 'heart', en: 'Heart', fa: 'قلب', tint: '#d94f74',
    path: 'M12 21 3.9 13A5.9 5.9 0 0 1 12 4.5 5.9 5.9 0 0 1 20.1 13Z'
  }
] as const;

export type CoverSymbol =
  | { kind: 'icon'; id: typeof COVER_ICONS[number]['id'] }
  | { kind: 'emoji'; value: string };

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;

export function isCoverEmoji(text: string): boolean {
  if (typeof text !== 'string' || !text || text.length > 64) return false;
  if (/^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20e3)$/u.test(text)) return true;
  if (!/^\p{Extended_Pictographic}/u.test(text)) return false;
  // A family, a flag or an emoji with a skin tone can span several code points.
  if (segmenter) return segmenter.segment(text)[Symbol.iterator]().next().value?.segment === text;
  return /^\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200d\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*$/u.test(text);
}

export function coverIconPath(symbol?: CoverSymbol): string | undefined {
  return symbol?.kind === 'icon' ? COVER_ICONS.find(icon => icon.id === symbol.id)?.path : undefined;
}
