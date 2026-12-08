/**
 * Bidirectional (BiDi) text helpers for mixed Persian (RTL) and English (LTR)
 * filenames, labels, toasts, and dynamic UI strings.
 */

export const RTL_TEXT_REGEX = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

const FSI = '\u2068';
const PDI = '\u2069';

/** Returns true when `text` contains at least one RTL script character (Persian/Arabic/Hebrew). */
export function containsRtl(text: string | null | undefined): boolean {
  if (!text) return false;
  return RTL_TEXT_REGEX.test(text);
}

/**
 * Wraps dynamic user text (such as a document filename or folder name) in Unicode
 * First-Strong Isolate marks (`U+2068` ... `U+2069`) so RTL names do not scramble
 * surrounding English UI messages (and LTR names stay intact inside Persian messages).
 */
export function bidiIsolate(text: string): string {
  if (!text) return text;
  if (text.startsWith(FSI) && text.endsWith(PDI)) return text;
  return `${FSI}${text}${PDI}`;
}
