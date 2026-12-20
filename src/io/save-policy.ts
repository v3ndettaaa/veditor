/**
 * Standalone policy helpers for save behavior, kept dependency-light so
 * policy regressions can be tested without DOM/export infrastructure.
 */

/**
 * True when the viewer is currently displaying the document with the dark
 * inversion filter. Used ONLY by Save As to preselect the theme choice —
 * never by regular Save.
 */
export function isPdfDisplayedDark(invertDocumentOled: boolean, hasBodyClass: boolean): boolean {
  return Boolean(invertDocumentOled) || Boolean(hasBodyClass);
}

interface PdfBase {
  fileData?: Uint8Array;
  incrementalDeltas?: readonly Uint8Array[];
}

/**
 * PDF offsets are relative to the exact base used to build the update.
 * Page operations and history replace immutable buffers, even for moves
 * that preserve the page count. Compare references, not PDF contents.
 */
export function samePdfBase(a: PdfBase, b: PdfBase): boolean {
  if (!a.fileData || a.fileData !== b.fileData) return false;
  const left = a.incrementalDeltas ?? [];
  const right = b.incrementalDeltas ?? [];
  return left.length === right.length && left.every((part, i) => part === right[i]);
}
