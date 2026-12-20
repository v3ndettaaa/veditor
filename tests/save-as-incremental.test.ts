import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { store } from '../src/core/store';
import { pageActions } from '../src/core/page-actions';
import type { Annotation, DocumentSession, HighlighterAnnotation, PenAnnotation } from '../src/core/types';
import { pdfExporter } from '../src/io/export-pdf';
import { parseVEditorStateFromCatalog } from '../src/io/pdf-export-shared';
import type { SaveAsOptions } from '../src/ui/components/save-as-dialog';

let pendingSaveAsOpts: SaveAsOptions | null = null;

vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: (cfg: { onSubmit: (opts: SaveAsOptions) => Promise<void>; onClose: () => void }) => {
    if (!pendingSaveAsOpts) {
      cfg.onClose();
      return;
    }
    void cfg.onSubmit(pendingSaveAsOpts);
  },
}));

import {
  captureSavedSnapshot,
  forgetSavedSnapshot,
  flushPendingSessionSave,
  forgetFileHandle,
  rememberFileHandle,
  saveActiveDocument,
  saveActiveDocumentAs,
} from '../src/io/save';

function makePen(id: string, x = 12): PenAnnotation {
  return {
    id, pageIndex: 0, type: 'pen', layerId: 'default',
    points: [{ x, y: 12, pressure: 0.5 }, { x: x + 20, y: 22, pressure: 0.5 }],
    box: { x, y: 12, width: 20, height: 10 }, color: '#111827', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1,
  };
}

function makeMemoryHandle(name: string, initial: Uint8Array = new Uint8Array(0)) {
  let committed = initial.slice();
  const writables: Array<{ write: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> }> = [];

  const handle: any = {
    name,
    isSameEntry: vi.fn(async (other: any) => other === handle),
    queryPermission: vi.fn(async () => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    getFile: vi.fn(async () => new Blob([committed], { type: 'application/pdf' })),
    createWritable: vi.fn(async () => {
      const staged: Uint8Array[] = [];
      let aborted = false;
      const w = {
        write: vi.fn(async (chunk: Uint8Array | Blob) => {
          if (chunk instanceof Blob) staged.push(new Uint8Array(await chunk.arrayBuffer()));
          else staged.push(chunk.slice());
        }),
        close: vi.fn(async () => {
          if (aborted) return;
          const total = staged.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of staged) {
            merged.set(c, off);
            off += c.byteLength;
          }
          committed = merged;
        }),
        abort: vi.fn(async () => {
          aborted = true;
          staged.length = 0;
        }),
      };
      writables.push(w);
      return w;
    }),
  };

  return { handle, writables, readCommitted: () => committed };
}

async function makeHeavyDoc(id: string): Promise<{ doc: DocumentSession; baseBytes: Uint8Array }> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const pixels = new Uint8Array(10_500_000);
  for (let i = 0; i < pixels.length; i += 4096) pixels[i] = (i >> 12) & 0xff;
  const img = pdf.context.stream(pixels, {
    Type: 'XObject', Subtype: 'Image', Width: 3000, Height: 3500,
    ColorSpace: 'DeviceGray', BitsPerComponent: 8,
  });
  page.node.setXObject(PDFName.of('Scan'), pdf.context.register(img));
  page.node.addContentStream(pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Scan Do Q')));
  const baseBytes = await pdf.save();
  const doc: DocumentSession = {
    id,
    name: 'source.pdf',
    pageCount: 1,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
    bookmarks: [],
    userBookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 100,
    lastSavedAt: 100,
    lastModifiedAt: 100,
    fileData: baseBytes,
  };
  return { doc, baseBytes };
}

function stubBrowserPicker(pickerFn: () => Promise<any>) {
  vi.stubGlobal('document', {
    getElementById: () => null,
    body: { classList: { contains: () => false }, appendChild: () => {}, removeChild: () => {} },
    createElement: () => ({ click: () => {}, href: '', download: '' }),
  });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    showSaveFilePicker: pickerFn,
  });
}

function defaultEditableOpts(filename = 'copy.pdf'): SaveAsOptions {
  return {
    format: 'pdf',
    filename,
    flatten: false,
    dpi: 150,
    darkMode: false,
    readingTint: 'normal',
  };
}

afterEach(() => {
  pendingSaveAsOpts = null;
  store.closeAllDocumentTabs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('exports editable browser Save As incrementally after 3 saves with annotations, highlighter, bookmark, and rotation while keeping original untouched', async () => {
  const { doc, baseBytes } = await makeHeavyDoc('sa-heavy-inc');
  const origFs = makeMemoryHandle('source.pdf', baseBytes);
  const copyFs = makeMemoryHandle('copy.pdf');
  const picker = vi.fn(async () => copyFs.handle);
  stubBrowserPicker(picker);
  const exportSpy = vi.spyOn(pdfExporter, 'exportPDF');

  rememberFileHandle(doc.id, origFs.handle);
  store.setActiveDocument(doc);
  captureSavedSnapshot(doc);

  const hi: HighlighterAnnotation = {
    id: 'hi-1', pageIndex: 0, type: 'highlighter', layerId: 'default',
    points: [{ x: 30, y: 40, pressure: 0.5 }, { x: 100, y: 40, pressure: 0.5 }],
    box: { x: 30, y: 34, width: 70, height: 12 }, color: '#fde047', strokeWidth: 12,
    opacity: 0.4, blendMode: 'multiply', createdAt: 2, updatedAt: 2,
  };
  const txt: Annotation = {
    id: 'txt-1', pageIndex: 0, type: 'text', layerId: 'default',
    box: { x: 40, y: 80, width: 120, height: 24 }, text: 'Keep me editable',
    fontSize: 14, fontFamily: 'sans-serif', color: '#111827',
    textAlign: 'left', opacity: 1, createdAt: 3, updatedAt: 3,
  };

  try {
    // 3 consecutive incremental saves on the original document
    doc.annotations = { 0: [makePen('p1', 10)] };
    doc.lastModifiedAt = 200;
    expect(await saveActiveDocument()).toBe(true);

    doc.annotations[0].push(hi);
    doc.lastModifiedAt = 300;
    expect(await saveActiveDocument()).toBe(true);

    doc.annotations[0].push(txt);
    doc.lastModifiedAt = 400;
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.incrementalDeltas).toHaveLength(3);

    const origSnapshotAfter3 = origFs.readCommitted().slice();

    // Add bookmark + 90-degree page rotation + unsaved pen stroke before Save As
    doc.userBookmarks = [{ id: 'bm-1', title: 'Chapter 1', pageIndex: 0, createdAt: 1 }];
    store.setPageRotationsForDoc(doc.id, { 0: 90 });
    doc.annotations[0].push(makePen('p-unsaved', 60));
    doc.lastModifiedAt = 500;

    pendingSaveAsOpts = defaultEditableOpts('copy.pdf');
    expect(await saveActiveDocumentAs()).toBe(true);

    // Must NOT invoke full pdf-lib worker export!
    expect(exportSpy).not.toHaveBeenCalled();
    expect(picker).toHaveBeenCalledTimes(1);

    // Original file & live session state must remain 100% untouched
    expect(Buffer.from(origFs.readCommitted()).equals(origSnapshotAfter3)).toBe(true);
    expect(doc.fileData).toBe(baseBytes);
    expect(doc.incrementalDeltas).toHaveLength(3);
    expect(doc.name).toBe('source.pdf');
    expect(doc.lastSavedAt).toBe(400);

    // Verify exported copy preserves rotation, annotations, and bookmarks
    const reopened = await PDFDocument.load(copyFs.readCommitted(), { ignoreEncryption: true });
    expect(reopened.getPageCount()).toBe(1);
    expect(reopened.getPage(0).getRotation().angle).toBe(90);
    const annots = reopened.getPage(0).node.Annots();
    expect(annots?.size() ?? 0).toBeGreaterThanOrEqual(4);
    const state = parseVEditorStateFromCatalog(reopened.catalog, reopened.context);
    expect(state.userBookmarks?.some((b) => b.title === 'Chapter 1')).toBe(true);

    await flushPendingSessionSave();
  } finally {
    forgetFileHandle(doc.id);
  }
});

it('rejects overwriting the original file via isSameEntry before touching disk', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  const bytes = await pdf.save();
  const origFs = makeMemoryHandle('same.pdf', bytes);
  const picker = vi.fn(async () => origFs.handle);
  stubBrowserPicker(picker);

  const doc: DocumentSession = {
    id: 'sa-same-entry', name: 'same.pdf', pageCount: 1,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 400, height: 500, originalWidth: 400, originalHeight: 500, rotation: 0 }],
    bookmarks: [], annotations: { 0: [makePen('p1')] }, layers: {}, activePageIndex: 0,
    createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2, fileData: bytes,
  };
  rememberFileHandle(doc.id, origFs.handle);
  store.setActiveDocument(doc);
  try {
    pendingSaveAsOpts = defaultEditableOpts('same.pdf');
    expect(await saveActiveDocumentAs()).toBe(false);
    expect(origFs.handle.createWritable).not.toHaveBeenCalled();
    expect(Buffer.from(origFs.readCommitted()).equals(bytes)).toBe(true);
  } finally {
    forgetFileHandle(doc.id);
  }
});

it('falls back cleanly to full export for flatten, formValues, pageRange, and password without reopening picker', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  pdf.addPage([400, 500]);
  const bytes = await pdf.save();
  const fallbackBytes = bytes.slice();
  const copyFs = makeMemoryHandle('fallback.pdf');
  const picker = vi.fn(async () => copyFs.handle);
  stubBrowserPicker(picker);
  const exportSpy = vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(fallbackBytes);

  const doc: DocumentSession = {
    id: 'sa-fallbacks', name: 'forms.pdf', pageCount: 2,
    pages: [
      { pageIndex: 0, pageNumber: 1, width: 400, height: 500, originalWidth: 400, originalHeight: 500, rotation: 0 },
      { pageIndex: 1, pageNumber: 2, width: 400, height: 500, originalWidth: 400, originalHeight: 500, rotation: 0 },
    ],
    bookmarks: [], annotations: {}, layers: {}, activePageIndex: 0,
    createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2, fileData: bytes,
  };
  store.setActiveDocument(doc);

  // 1. Flatten
  pendingSaveAsOpts = { ...defaultEditableOpts('flat.pdf'), flatten: true };
  expect(await saveActiveDocumentAs()).toBe(true);
  // 2. Password
  pendingSaveAsOpts = { ...defaultEditableOpts('enc.pdf'), password: 'secret' };
  expect(await saveActiveDocumentAs()).toBe(true);
  // 3. Page range
  pendingSaveAsOpts = { ...defaultEditableOpts('p1.pdf'), pageRange: { start: 1, end: 1 } };
  expect(await saveActiveDocumentAs()).toBe(true);
  // 4. Form values (triggers incremental bail-out -> fallback)
  doc.formValues = { field1: 'value1' };
  pendingSaveAsOpts = defaultEditableOpts('forms-copy.pdf');
  expect(await saveActiveDocumentAs()).toBe(true);

  expect(exportSpy).toHaveBeenCalledTimes(4);
  expect(picker).toHaveBeenCalledTimes(4);
  expect(copyFs.handle.createWritable).toHaveBeenCalledTimes(4);
});

it('uses incremental parts on Firefox/Safari download fallback when showSaveFilePicker is unavailable', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]);
  const bytes = await pdf.save();

  vi.stubGlobal('document', {
    getElementById: () => null,
    body: { classList: { contains: () => false }, appendChild: () => {}, removeChild: () => {} },
    createElement: () => ({ click: () => {}, href: '', download: '' }),
  });
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  const exportSpy = vi.spyOn(pdfExporter, 'exportPDF');
  const dlSpy = vi.spyOn(pdfExporter, 'saveToFileWithResult').mockResolvedValue({ handle: null, cancelled: false });

  const doc: DocumentSession = {
    id: 'sa-ff', name: 'ff.pdf', pageCount: 1,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 400, height: 500, originalWidth: 400, originalHeight: 500, rotation: 0 }],
    bookmarks: [], annotations: { 0: [makePen('p1')] }, layers: {}, activePageIndex: 0,
    createdAt: 1, lastSavedAt: 1, lastModifiedAt: 2, fileData: bytes,
  };
  store.setActiveDocument(doc);

  pendingSaveAsOpts = defaultEditableOpts('ff-copy.pdf');
  expect(await saveActiveDocumentAs()).toBe(true);
  expect(exportSpy).not.toHaveBeenCalled();
  expect(dlSpy).toHaveBeenCalledTimes(1);
  expect(Array.isArray(dlSpy.mock.calls[0][0])).toBe(true);
});

it('verifies browser page edits against the saved base and deltas, preserving the original on Save As', async () => {
  const { doc, baseBytes } = await makeHeavyDoc('browser-page-edits');
  const original = makeMemoryHandle('source.pdf', baseBytes);
  const copy = makeMemoryHandle('copy.pdf');
  stubBrowserPicker(async () => copy.handle);
  rememberFileHandle(doc.id, original.handle);
  store.setActiveDocument(doc);
  captureSavedSnapshot(doc);
  try {
    doc.annotations = { 0: [makePen('first')] };
    doc.lastModifiedAt++;
    expect(await saveActiveDocument()).toBe(true);
    expect(doc.diskRevision).toBeUndefined();
    expect(doc.incrementalDeltas).toHaveLength(1);
    const saved = original.readCommitted();
    expect(await pageActions.insertBlankPages(0)).toBe(true);
    pendingSaveAsOpts = defaultEditableOpts('copy.pdf');
    expect(await saveActiveDocumentAs()).toBe(true);
    expect(original.readCommitted()).toBe(saved);
    expect(await saveActiveDocument()).toBe(true);
    for (const handle of [original, copy]) {
      const pdf = await PDFDocument.load(handle.readCommitted());
      expect(pdf.getPageCount()).toBe(2);
      expect(pdf.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
      expect(pdf.getPage(1).node.Annots()?.size()).toBe(1);
    }
  } finally {
    await flushPendingSessionSave();
    forgetFileHandle(doc.id);
    forgetSavedSnapshot(doc.id);
  }
});
