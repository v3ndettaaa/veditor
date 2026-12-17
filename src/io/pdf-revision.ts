import type { Annotation, DocumentSession } from '../core/types';

// Size and mtime can both stay unchanged when another PDF editor saves a file.
// Hash the actual disk bytes, which can differ from the unrotated session PDF.
export async function pdfRevision(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function originalRevision(session: DocumentSession): Promise<string | undefined> {
  if (session.diskRevision) return session.diskRevision;
  if (session.fileData?.length) {
    if (session.incrementalDeltas?.length) {
      let total = session.fileData.byteLength;
      for (const d of session.incrementalDeltas) total += d.byteLength;
      const merged = new Uint8Array(total);
      merged.set(session.fileData, 0);
      let off = session.fileData.byteLength;
      for (const d of session.incrementalDeltas) {
        merged.set(d, off);
        off += d.byteLength;
      }
      return pdfRevision(merged);
    }
    return pdfRevision(session.fileData);
  }
  return undefined;
}

export class PdfConflict extends Error {}

export async function verifyOriginal(session: DocumentSession, current: Uint8Array | null): Promise<void> {
  if (!current?.length || await originalRevision(session) !== await pdfRevision(current)) {
    throw new PdfConflict();
  }
}

export function needsRecovery(session: DocumentSession): boolean {
  return session.lastModifiedAt > (session.lastSavedAt ?? session.createdAt) ||
    Object.values(session.annotations).some(list => list.length > 0) ||
    !!session.userBookmarks?.length || !!Object.keys(session.formValues ?? {}).length;
}

/** Never apply a cached deletion list or annotations to a different PDF. */
export async function resolveNativeOpen(
  disk: Uint8Array | null,
  session?: DocumentSession,
  diskRevision?: string,
) {
  const cached = session?.fileData;
  if (!disk) {
    if (!session || !cached?.length) throw new Error('PDF unavailable');
    return { bytes: cached, resume: session, revision: await originalRevision(session), recovery: undefined };
  }
  const revision = diskRevision ?? await pdfRevision(disk);
  if (!session || revision === await originalRevision(session)) {
    // Structural edits (for example deleting a page) may exist only in the draft.
    const dirty = session && session.lastModifiedAt > (session.lastSavedAt ?? session.createdAt);
    const bytes = dirty && cached?.length ? cached : disk;
    return { bytes, resume: session, revision, recovery: undefined };
  }
  // Old large-file sessions may contain only an overlay. Keep it separate
  // from the live path even when the previous base PDF is unavailable.
  const recovery = needsRecovery(session) ? {
    ...session, nativeFilePath: undefined, diskRevision: undefined,
    fileData: cached?.length ? cached : disk,
    fromLibrary: true,
  } : undefined;
  return { bytes: disk, resume: undefined, revision, recovery };
}

/** A clean cache can be incomplete. Only an unsaved draft can contain
 * intentional deletions that are not yet reflected in the backing PDF. */
export function reconcileAnnotations(
  cached: DocumentSession['annotations'],
  native: Array<{ pageIndex: number; annotation: Annotation }>,
  pendingBaseline?: readonly string[],
) {
  const annotations: DocumentSession['annotations'] = {};
  const seen = new Map<number, Set<string>>();
  const baseline = new Set(pendingBaseline);
  for (const [page, list] of Object.entries(cached)) {
    const index = Number(page);
    annotations[index] = list.slice();
    seen.set(index, new Set(list.map(item => item.id)));
    for (const item of list) baseline.add(item.id);
  }
  const previouslyLoaded = new Set(pendingBaseline);
  for (const { pageIndex, annotation } of native) {
    const ids = seen.get(pageIndex) ?? new Set<string>();
    if (ids.has(annotation.id) || previouslyLoaded.has(annotation.id)) continue;
    ids.add(annotation.id);
    seen.set(pageIndex, ids);
    baseline.add(annotation.id);
    (annotations[pageIndex] ??= []).push(annotation);
  }
  return { annotations, importedAnnotationIds: [...baseline] };
}
