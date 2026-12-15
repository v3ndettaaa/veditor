import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { store } from '../src/core/store';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import { autoSaveDocumentToDisk, forgetFileHandle, rememberFileHandle, saveActiveDocument } from '../src/io/save';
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

it.each(['manual', 'automatic'])('refuses a stale %s save without clearing dirty state', async mode => {
  const doc = await makeSession(mode);
  const external = doc.fileData!.slice();
  external[7] ^= 1;
  const writeFile = vi.fn();
  desktop({ readFile: async () => external, writeFile });
  store.setActiveDocument(doc);
  expect(await (mode === 'manual' ? saveActiveDocument() : autoSaveDocumentToDisk(doc))).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  expect(doc.lastSavedAt).toBe(1);
  expect(doc.annotations[0]).toHaveLength(1);
});

it('aborts a staged browser write if the source changed', async () => {
  const doc = await makeSession('browser-conflict');
  delete doc.nativeFilePath;
  desktop({});
  const close = vi.fn(), abort = vi.fn(async () => {});
  rememberFileHandle(doc.id, {
    queryPermission: async () => 'granted', getFile: async () => new Blob(['modified']),
    createWritable: async () => ({ write: async () => {}, close, abort }),
  });
  try {
    expect(await autoSaveDocumentToDisk(doc)).toBe(false);
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  } finally {
    forgetFileHandle(doc.id);
  }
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
    expect(await autoSaveDocumentToDisk(doc)).toBe(true);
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

it('joins a pending autosave on repeated manual saves without a second file transfer', async () => {
  const doc = await makeSession('overlap');
  const readFile = vi.fn();
  const writeFile = vi.fn(async () => true);
  desktop({ verifiesPdfRevision: true, readFile, writeFile });
  store.setActiveDocument(doc);
  const automatic = autoSaveDocumentToDisk(doc);
  expect(await Promise.all([automatic, saveActiveDocument(), saveActiveDocument()])).toEqual([true, true, true]);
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
