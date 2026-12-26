/**
 * Consumes a pointer contact targeting the document viewport so dismissing an
 * open popover or dropdown returns focus to the page without drawing,
 * scrolling, activating PDF links/forms, or triggering mapped stylus buttons.
 */
export function consumeDocumentPageContact(e: PointerEvent): boolean {
  if (!(e.target instanceof Element)) return false;
  const viewport = e.target.closest<HTMLElement>('#document-scroll-container');
  if (!viewport) return false;
  e.preventDefault();
  e.stopPropagation();
  try {
    viewport.setPointerCapture(e.pointerId);
  } catch {
    /* Synthetic tip transitions may have no native pointer. */
  }
  viewport.focus({ preventScroll: true });
  return true;
}
