import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { store } from '../src/core/store';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import { flushPendingSessionSave, forgetFileHandle, saveActiveDocument } from '../src/io/save';
import { pdfRevision, resolveNativeOpen, reconcileAnnotations } from '../src/io/pdf-revision';
import {
  findExistingDocByPath, getDocumentSession, getRecentDocuments, saveDocumentSession,
} from '../src/io/storage';
import { syncLibraryFolder, setStoredLibraryFolderPath } from '../src/io/library-sync';

const path = '/books/notes.pdf';
function dot(id: string): PenAnnotation {
  return {
    id, pageIndex: 0, type: 'pen', layerId: 'default', points: [{ x: 10, y: 10, pressure: 0.5 }],
    box: { x: 10, y: 10, width: 1, height: 1 }, color: '#000000', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1,
  };
}

async function makeSession(id: string): Promise<DocumentSession> {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  const fileData = await pdf.save();
  return {
    id, name: 'notes.pdf', pageCount: 1, pages: [], bookmarks: [], annotations: { 0: [dot('a')] },
    layers: {}, activePageIndex: 0, createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2,
    nativeFilePath: path, fromLibrary: true, fileData, diskRevision: await pdfRevision(fileData),
  };
}

function desktop(bridge: object) {
  const memory = new Map<string, string>();
  vi.stubGlobal('document', { getElementById: () => null });
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
    },
    __VEDITOR_ELECTRON__: { isElectron: true, platform: 'linux', ...bridge },
  });
}

afterEach(() => {
  store.closeAllDocumentTabs();
  vi.unstubAllGlobals();
});

it('does not mix an old overlay or deletion list into a changed disk file', async () => {
  const cached = await makeSession('stale');
  cached.importedAnnotationIds = ['deleted'];
  const disk = cached.fileData!.slice();
  disk[7] ^= 1;
  const opened = await resolveNativeOpen(disk, cached);
  expect(opened.bytes).toBe(disk);
  expect(opened.resume).toBeUndefined();
  expect(opened.recovery?.nativeFilePath).toBeUndefined();
  expect(opened.recovery?.fileData).toEqual(cached.fileData);
  expect(opened.recovery?.annotations).toEqual(cached.annotations);
  expect((await resolveNativeOpen(cached.fileData!, cached)).resume).toBe(cached);
});

it('refuses a stale manual save without clearing dirty state', async () => {
  const doc = await makeSession('manual');
  const external = doc.fileData!.slice();
  external[7] ^= 1;
  const writeFile = vi.fn();
  desktop({ readFile: async () => external, writeFile });
  store.setActiveDocument(doc);
  expect(await saveActiveDocument()).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  expect(doc.lastSavedAt).toBe(1);
  expect(doc.annotations[0]).toHaveLength(1);
});

it('retains the same path identity across scans and detaches other annotated sessions', async () => {
  const first = await makeSession('a-duplicate');
  const winner = await makeSession('z-winner');
  winner.annotations[0].push(dot('b'));
  const entry = { id: path, name: 'notes.pdf', path, isDirectory: false };
  desktop({
    setLibraryPath: async () => ({ ok: true }),
    buildFileTree: async () => ({
      id: '/books', name: 'books', path: '/books', isDirectory: true,
      children: [entry, { ...entry, path: '/books/./notes.pdf' }],
    }),
  });
  await saveDocumentSession(first, { includeBytes: true, rethrowOnError: true });
  await saveDocumentSession(winner, { includeBytes: true, rethrowOnError: true });
  await setStoredLibraryFolderPath('/books');
  try {
    await Promise.all([syncLibraryFolder(), syncLibraryFolder()]);
    await syncLibraryFolder();
    const records = (await getRecentDocuments()).filter(d => d.filePath === path);
    expect(records.map(d => d.id)).toEqual([winner.id]);
    expect((await findExistingDocByPath(path)).session?.id).toBe(winner.id);
    const recovery = await getDocumentSession(first.id);
    expect(recovery?.nativeFilePath).toBeUndefined();
    expect(recovery?.annotations[0]).toHaveLength(1);
  } finally {
    await setStoredLibraryFolderPath(null);
  }
});

it('round-trips 500 dots and an external comment through ten save and reopen cycles', async () => {
  let doc = await makeSession('repeat');
  doc.nativeFilePath = '/other/repeat.pdf';
  const base = await PDFDocument.load(doc.fileData!);
  const { PDFName, PDFString, PDFDict } = await import('pdf-lib');
  const comment = base.context.obj({
    Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 40, 40], Contents: PDFString.of('external'),
  });
  base.getPage(0).node.set(PDFName.of('Annots'), base.context.obj([base.context.register(comment)]));
  let disk = await base.save();
  doc.fileData = disk;
  doc.diskRevision = await pdfRevision(disk);
  desktop({
    readFile: async () => disk,
    writeFile: async (_: string, bytes: Uint8Array) => { disk = bytes.slice(); return true; },
  });
  doc.annotations[0] = [];
  for (let cycle = 0; cycle < 10; cycle++) {
    for (let n = 0; n < 50; n++) {
      const pen = dot(`dot-${cycle}-${n}`);
      pen.points[0].x += n * 6;
      pen.points[0].y += cycle * 10;
      doc.annotations[0].push(pen);
    }
    doc.lastModifiedAt++;
    store.setActiveDocument(doc);
    expect(await saveActiveDocument()).toBe(true);
    await flushPendingSessionSave();
    const parsed = await PDFDocument.load(disk);
    const annots = parsed.getPage(0).node.Annots()!;
    expect(annots.size()).toBe((cycle + 1) * 50 + 1);
    expect(annots.lookup(0, PDFDict).toString()).toBe(comment.toString());
    const cached = await getDocumentSession(doc.id);
    const opened = await resolveNativeOpen(disk, cached);
    expect(opened.recovery).toBeUndefined();
    expect(opened.resume?.annotations[0]).toHaveLength(annots.size() - 1);
    doc = { ...opened.resume!, fileData: opened.bytes };
  }
}, 30000);

it('restores a 90% incomplete clean cache and respects deletions in a dirty draft', () => {
  const native = Array.from({ length: 100 }, (_, i) => ({ pageIndex: 0, annotation: dot(String(i)) }));
  const partial = { 0: native.slice(0, 10).map(item => item.annotation) };
  const clean = reconcileAnnotations(partial, native);
  expect(clean.annotations[0]).toHaveLength(100);
  expect(partial[0]).toHaveLength(10);
  const draft = reconcileAnnotations(partial, native, clean.importedAnnotationIds);
  expect(draft.annotations[0]).toHaveLength(10);
  expect(draft.importedAnnotationIds).toHaveLength(100);
});

it('deduplicates repeated manual saves without a second file transfer', async () => {
  const doc = await makeSession('overlap');
  const readFile = vi.fn();
  const writeFile = vi.fn(async () => true);
  desktop({ verifiesPdfRevision: true, readFile, writeFile });
  store.setActiveDocument(doc);
  expect(await Promise.all([saveActiveDocument(), saveActiveDocument()])).toEqual([true, true]);
  expect(writeFile).toHaveBeenCalledOnce();
  expect(writeFile.mock.calls[0]).toHaveLength(3);
  expect(readFile).not.toHaveBeenCalled();
  expect(doc.lastSavedAt).toBe(doc.lastModifiedAt);
});

it('moves tabs without changing the active document or dropping edits', async () => {
  const first = await makeSession('first');
  const second = await makeSession('second');
  store.setActiveDocument(first);
  store.setActiveDocument(second);
  store.moveDocumentTab('first', 'second');
  store.moveDocumentTab('missing', 'first');
  expect(store.documentTabs.map(tab => tab.id)).toEqual(['second', 'first']);
  expect(store.activeDocument).toBe(second);
  expect(store.openDocuments.get('first')).toBe(first);
});

it('picks the path before reading and reuses the streamed revision for conflict detection', async () => {
  const { nativePickPdfPath, readNativePdf } = await import('../src/io/native-fs');
  const session = await makeSession('streamed');
  const disk = session.fileData!.slice();
  disk[7] ^= 1;
  const revision = await pdfRevision(disk);
  const readPdfChunk = vi.fn(async (_path: string, id?: string) => id
    ? { size: disk.length, chunk: disk.subarray(4), revision }
    : { size: disk.length, chunk: disk.subarray(0, 4), id: 'second' });
  desktop({ openPdfDialog: async () => ({ path }), readPdfChunk });
  expect(await nativePickPdfPath()).toBe(path);
  expect(readPdfChunk).not.toHaveBeenCalled();
  const progress = vi.fn();
  const file = await readNativePdf(path, progress);
  expect(file.bytes).toEqual(disk);
  expect(progress.mock.calls).toEqual([[4, disk.length], [disk.length, disk.length]]);
  const digest = vi.spyOn(crypto.subtle, 'digest');
  try {
    const result = await resolveNativeOpen(file.bytes, session, file.revision);
    expect(result.recovery?.annotations).toEqual(session.annotations);
    expect(result.resume).toBeUndefined();
    expect(digest).not.toHaveBeenCalled();
  } finally {
    digest.mockRestore();
  }
});

it('looks up only matching shelf sessions and still ranks duplicate paths by annotations', async () => {
  const first = await makeSession('lookup-first');
  first.nativeFilePath = '/lookup/./notes.pdf';
  const second = await makeSession('lookup-second');
  second.nativeFilePath = '/lookup/notes.pdf';
  second.annotations[0].push(dot('b'));
  await saveDocumentSession(first, { includeBytes: true, rethrowOnError: true });
  const cursor = vi.spyOn(IDBObjectStore.prototype, 'openCursor');
  try {
    expect((await findExistingDocByPath(second.nativeFilePath)).session?.id).toBe(first.id);
    await saveDocumentSession(second, { includeBytes: true, rethrowOnError: true });
    const result = await findExistingDocByPath(first.nativeFilePath);
    expect(result.recent?.id).toBe(second.id);
    expect(result.session?.fileData).toEqual(second.fileData);
    expect(cursor).not.toHaveBeenCalled();
  } finally {
    cursor.mockRestore();
  }
});

it('assembles streamed bytes between the initial and verified final IPC chunks', async () => {
  const { readNativePdf } = await import('../src/io/native-fs');
  const readPdfChunk = vi.fn(async (_path: string, id?: string) => id
    ? { size: 7, chunk: Uint8Array.of(6, 7), revision: 'complete' }
    : { size: 7, chunk: Uint8Array.of(1), id: 'opaque', stream: true });
  const closePdfRead = vi.fn(async () => {});
  desktop({ readPdfChunk, closePdfRead });
  Object.assign(window, { location: { protocol: 'app:' } });
  const fetchStream = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(2, 3, 4));
      controller.enqueue(Uint8Array.of(5));
      controller.close();
    }
  })));
  vi.stubGlobal('fetch', fetchStream);
  const progress = vi.fn();
  const result = await readNativePdf(path, progress);
  expect(result).toEqual({ bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7), revision: 'complete' });
  expect(fetchStream).toHaveBeenCalledWith('/_pdf/stream', expect.objectContaining({
    headers: { 'X-Veditor-Read': 'opaque' }
  }));
  expect(progress.mock.calls).toEqual([[1, 7], [4, 7], [5, 7], [7, 7]]);
  expect(readPdfChunk).toHaveBeenCalledTimes(2);
  expect(closePdfRead).not.toHaveBeenCalled();

  fetchStream.mockRejectedValueOnce(new Error('Interrupted'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await readNativePdf(path)).toEqual({ bytes: null });
    expect(closePdfRead).toHaveBeenCalledWith('opaque');
    fetchStream.mockResolvedValueOnce(new Response(Uint8Array.of(2)));
    expect(await readNativePdf(path)).toEqual({ bytes: null });
  } finally {
    warn.mockRestore();
  }
});
