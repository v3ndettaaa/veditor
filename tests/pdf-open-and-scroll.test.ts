import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import { PDFContext, PDFDocument, PDFHexString, PDFObjectParser } from 'pdf-lib';
import { decodePdfText } from '../src/core/pdf-hex';
import * as pdfjsLib from 'pdfjs-dist';
import { resolve } from 'node:path';
import {
  bytesMayContainAnnotationsOrVEditorState,
  bytesMayContainEditablePdfLibState,
  cachePageProxyLru,
  classifyPdfAnnotationScan,
  scanLargePdf,
  HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES,
  MemoryPDFDataRangeTransport,
  PDFEngine
} from '../src/core/pdf-engine';
import { pdfResourceOptions } from '../src/core/pdf-assets';
import { getDocumentSession, saveDocumentSession } from '../src/io/storage';

describe('PDF hex tokens during incremental opening', () => {
  it('stops at the first terminator and never reads beyond a sliced window', () => {
    const data = new TextEncoder().encode('prefix<FEFF' + '0041'.repeat(65536) + '><42>');
    const parse = (end: number) => PDFObjectParser.forBytes(data.subarray(6, end), PDFContext.create());
    expect(() => parse(data.length - 5).parseObject()).toThrow();
    const parser = parse(data.length);
    const note = parser.parseObject() as PDFHexString;
    expect(decodePdfText(note, 65536)).toBe('A'.repeat(65536));
    expect(() => decodePdfText(note, 65535)).toThrow(/exceeds maximum/);
    expect(decodePdfText(parser.parseObject() as PDFHexString)).toBe('B');
  });

  it('accepts PDF whitespace and pads an odd last digit', () => {
    expect(decodePdfText(PDFHexString.of('FE FF\n0041'))).toBe('A');
    expect(decodePdfText(PDFHexString.of('FEFF004'))).toBe('@');
  });
});

describe('Fast PDF annotation scan classification', () => {
  it.each(['/AcroForm', '/Ink', '/Annots', 'VEditor'])('recognizes a trailing %s after binary data', token => {
    const data = new TextEncoder().encode('/ObjStm\u0000\u00ff/V' + token);
    expect(classifyPdfAnnotationScan(data.subarray(0, -1))).toBe('objstm-only');
    expect(classifyPdfAnnotationScan(data)).toBe('direct');
  });

  it('distinguishes clean, objstm-only, and directly annotated buffers', () => {
    const enc = new TextEncoder();
    const clean = enc.encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
    const objStmOnly = enc.encode('%PDF-1.7\n1 0 obj << /Type /ObjStm /N 10 >> endobj\n%%EOF');
    const annots = enc.encode('%PDF-1.7\n1 0 obj << /Type /ObjStm >> endobj\n2 0 obj << /Annots [3 0 R] >> endobj\n%%EOF');
    const veditorState = enc.encode('%PDF-1.7\n1 0 obj << /VEditorState <7b7d> >> endobj\n%%EOF');

    expect(classifyPdfAnnotationScan(clean)).toBe('none');
    expect(classifyPdfAnnotationScan(objStmOnly)).toBe('objstm-only');
    expect(classifyPdfAnnotationScan(annots)).toBe('direct');
    expect(classifyPdfAnnotationScan(veditorState)).toBe('direct');

    // Backward-compatible boolean helper still returns true for objstm-only and direct
    expect(bytesMayContainAnnotationsOrVEditorState(clean)).toBe(false);
    expect(bytesMayContainAnnotationsOrVEditorState(objStmOnly)).toBe(true);
    expect(bytesMayContainAnnotationsOrVEditorState(annots)).toBe(true);
  });

  it('skips PDFDocument.load on heavy (>15MB) /ObjStm-only scan PDFs during extractNativeAnnotations', async () => {
    const engine = new PDFEngine();
    const loadSpy = vi.spyOn(PDFDocument, 'load');
    try {
      const heavyBytes = new Uint8Array(16 * 1024 * 1024);
      const header = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /ObjStm >> endobj\n');
      heavyBytes.set(header, 0);

      const extracted = await engine.extractNativeAnnotations(heavyBytes);
      expect(extracted).toEqual([]);
      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      loadSpy.mockRestore();
      engine.destroy();
    }
  });
});

describe('MemoryPDFDataRangeTransport and LRU page cache', () => {
  it('uses a >25 MiB threshold and serves clamped byte slices cleanly until aborted', () => {
    expect(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES).toBe(25 * 1024 * 1024);

    const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const transport = new MemoryPDFDataRangeTransport(payload);
    const received: Array<{ begin: number; bytes: number[] }> = [];
    transport.onDataRange = (begin, chunk) => {
      received.push({ begin, bytes: chunk ? Array.from(chunk) : [] });
    };

    transport.requestDataRange(1, 4);
    transport.requestDataRange(-5, 99);

    expect(transport.rangeRequests).toBe(2);
    expect(transport.totalBytesServed).toBe(3 + 6);
    expect(received).toEqual([
      { begin: 1, bytes: [20, 30, 40] },
      { begin: 0, bytes: [10, 20, 30, 40, 50, 60] }
    ]);

    transport.abort();
    transport.requestDataRange(0, 2);
    expect(transport.rangeRequests).toBe(2);
    expect(payload.byteLength).toBe(6);
  });

  it('loads multi-page PDF via MemoryPDFDataRangeTransport without detaching source bytes', async () => {
    const base = resolve('node_modules/pdfjs-dist') + '/';
    const prevWorker = (globalThis as any).pdfjsWorker;
    (globalThis as any).pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.mjs');

    const doc = await PDFDocument.create();
    for (let i = 0; i < 4; i++) {
      const page = doc.addPage([600, 800]);
      page.drawText(`RangePage-${i + 1}`, { x: 48, y: 720 });
    }
    const bytes = new Uint8Array(await doc.save());
    const transport = new MemoryPDFDataRangeTransport(bytes);
    const task = pdfjsLib.getDocument({
      range: transport,
      rangeChunkSize: 512,
      disableAutoFetch: true,
      disableStream: true,
      ...pdfResourceOptions(base),
      useWasm: false,
      verbosity: 0
    });

    try {
      const pdf = await task.promise;
      expect(pdf.numPages).toBe(4);
      const p1 = await pdf.getPage(1);
      const p4 = await pdf.getPage(4);
      const t1 = (await p1.getTextContent()).items.map((it: any) => it.str).join('');
      const t4 = (await p4.getTextContent()).items.map((it: any) => it.str).join('');
      expect(t1).toContain('RangePage-1');
      expect(t4).toContain('RangePage-4');
      expect(transport.rangeRequests).toBeGreaterThan(0);
      expect(bytes.byteLength).toBeGreaterThan(0);
    } finally {
      await task.destroy();
      if (prevWorker === undefined) delete (globalThis as any).pdfjsWorker;
      else (globalThis as any).pdfjsWorker = prevWorker;
      vi.unstubAllGlobals();
    }
  });

  it('maintains bounded LRU page cache order and skips evicting busy pages', () => {
    const cache = new Map<number, any>();
    const cleanups: number[] = [];
    const mkPage = (idx: number) => ({
      cleanup: () => {
        cleanups.push(idx);
      }
    });

    cachePageProxyLru(cache, 0, mkPage(0), 3);
    cachePageProxyLru(cache, 1, mkPage(1), 3);
    cachePageProxyLru(cache, 2, mkPage(2), 3);
    expect(Array.from(cache.keys())).toEqual([0, 1, 2]);

    // Touch page 0 so page 1 becomes least recently used
    cachePageProxyLru(cache, 0, cache.get(0), 3);
    expect(Array.from(cache.keys())).toEqual([1, 2, 0]);
    expect(cleanups).toEqual([]);

    // Mark page 1 busy -> page 2 should be evicted instead when page 3 arrives
    cachePageProxyLru(cache, 3, mkPage(3), 3, (idx) => idx === 1);
    expect(Array.from(cache.keys())).toEqual([1, 0, 3]);
    expect(cleanups).toEqual([2]);

    // When nothing is busy, inserting page 4 evicts oldest (page 1)
    cachePageProxyLru(cache, 4, mkPage(4), 3);
    expect(Array.from(cache.keys())).toEqual([0, 3, 4]);
    expect(cleanups).toEqual([2, 1]);
  });

  it('skips pdf-lib parsing on >40 MiB PDFs containing only TOC /Annots links', () => {
    const enc = new TextEncoder();
    const linkOnly = enc.encode('%PDF-1.7\n1 0 obj << /Annots [2 0 R] /Subtype /Link >> endobj\n%%EOF');
    const withInk = enc.encode('%PDF-1.7\n1 0 obj << /Annots [2 0 R] /Subtype /Ink >> endobj\n%%EOF');
    const withVEditor = enc.encode('%PDF-1.7\n1 0 obj << /VEditorState <7b7d> >> endobj\n%%EOF');
    const withHighlight = enc.encode('%PDF-1.7\n1 0 obj << /Subtype /Highlight >> endobj\n%%EOF');

    expect(bytesMayContainEditablePdfLibState(linkOnly)).toBe(false);
    expect(bytesMayContainEditablePdfLibState(withInk)).toBe(true);
    expect(bytesMayContainEditablePdfLibState(withVEditor)).toBe(true);
    expect(bytesMayContainEditablePdfLibState(withHighlight)).toBe(true);
  });

  it('omits >40 MiB native-disk PDF bytes in IndexedDB during annotation autosaves while keeping annotations', async () => {
    const id = 'huge-native-doc';
    const fileData = new Uint8Array(41 * 1024 * 1024);
    fileData.set([37, 80, 68, 70]);
    const session = {
      id,
      name: 'huge.pdf',
      nativeFilePath: '/tmp/huge.pdf',
      diskRevision: 'rev-1',
      fileData,
      pageCount: 100,
      pages: [],
      bookmarks: [],
      annotations: {
        0: [{ id: 'a1', type: 'pen', color: '#000', width: 2, opacity: 1, points: [{ x: 1, y: 1 }] }] as any,
      },
      annotationsInitialized: true,
      layers: {},
      activePageIndex: 0,
      createdAt: 10,
      lastModifiedAt: 20,
      lastSavedAt: 10,
    };

    await saveDocumentSession(session, { includeBytes: false, rethrowOnError: true });
    const db = await openDB('veditor-db');
    try {
      const stored = await db.get('documents', id);
      expect(stored.pdfBlob).toBeUndefined();
      expect(stored.fileData?.byteLength ?? 0).toBe(0);
      const reopened = await getDocumentSession(id);
      expect(reopened?.annotations?.[0]?.length).toBe(1);
    } finally {
      db.close();
    }
  });
});

it('finds editable names crossing large PDF scan boundaries', async () => {
  const block = 4 * 1024 * 1024;
  const bytes = new Uint8Array(block + 64);
  expect(await scanLargePdf(bytes)).toBe(false);
  bytes.set(new TextEncoder().encode('/StrikeOut'), block - 3);
  expect(await scanLargePdf(bytes)).toBe(true);
});

it('releases thumbnail-only scan resources without expanding the heavy viewport cache', async () => {
  const engine = new PDFEngine();
  const page = {
    getViewport: () => ({ width: 600, height: 800 }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup: vi.fn(),
  };
  Object.assign(engine, { _currentDocIsHeavy: true, _pdfDoc: { getPage: async () => page } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ fillRect: vi.fn() }) }) });
  try {
    expect(await engine.renderThumbnail(4)).toBeTruthy();
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(engine['_pageCache'].size).toBe(0);
    engine['_pageCache'].set(4, page as unknown as pdfjsLib.PDFPageProxy);
    expect(await engine.renderThumbnail(4)).toBeTruthy();
    expect(page.cleanup).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('publishes the native card on immediate shelf reads and restores it only on explicit reopen', async () => {
  const { getRecentDocuments, trashRecentDocument } = await import('../src/io/storage');
  const { recentOpens, recordOpen } = await import('../src/core/recent-opens');
  const { filterAndSortShelfDocs } = await import('../src/ui/library-state');
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  });
  try {
    const id = 'large-book';
    const session = {
      id, name: 'book.pdf', nativeFilePath: '/books/book.pdf', diskRevision: 'sha',
      fileData: new Uint8Array(41 * 1024 * 1024), pageCount: 700,
      pages: [], bookmarks: [], annotations: {}, layers: {}, activePageIndex: 0,
      createdAt: 1, lastModifiedAt: 1, lastSavedAt: 1
    };
    const saving = saveDocumentSession(session, { openedFromDisk: true, rethrowOnError: true });
    recordOpen(id);
    const docs = await getRecentDocuments();
    await saving;
    expect(recentOpens(docs)[0]).toMatchObject({ id, pageCount: 700, filePath: session.nativeFilePath });
    expect((await getDocumentSession(id))?.fileData?.length).toBe(0);
    await trashRecentDocument(id);
    await saveDocumentSession(session);
    expect(recentOpens(await getRecentDocuments())).toEqual([]);
    await saveDocumentSession(session, { openedFromDisk: true });
    const restored = await getRecentDocuments();
    expect(recentOpens(restored)[0].id).toBe(id);
    expect(filterAndSortShelfDocs(restored, [], 'home', '', 'recent').filter(d => d.id === id)).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('imports ink from its original sparse page without visiting every page in PDF.js', async () => {
  const { PDFName, PDFString } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 12; i++) pdf.addPage();
  // Exercise range-based ink extraction on a large, stripped render copy.
  pdf.context.register(pdf.context.stream(new Uint8Array(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES)));
  const ink = pdf.context.obj({
    Type: 'Annot', Subtype: 'Ink', NM: PDFString.of('last-ink'),
    InkList: [[10, 12, 24, 26]], Rect: [0, 0, 40, 40],
  });
  pdf.getPage(11).node.set(PDFName.of('Annots'), pdf.context.obj([pdf.context.register(ink)]));
  const bytes = await pdf.save({ useObjectStreams: false });
  const engine = new PDFEngine();
  try {
    await engine.loadFromBytes(bytes, 'sparse-ink');
    const spy = vi.spyOn(engine, 'extractNativeInkStrokes');
    const result = await engine.extractNativeAnnotations(bytes, undefined, true);
    expect(bytes.length).toBeGreaterThan(HEAVY_RANGE_TRANSPORT_THRESHOLD_BYTES);
    expect(spy.mock.calls[0][6]).toEqual([11]);
    expect(result).toMatchObject([{ pageIndex: 11, annotation: { id: 'last-ink', type: 'pen' } }]);
  } finally {
    engine.destroy();
  }
});

it('keeps a disk-backed card when a session cannot be persisted and reports the failed draft', async () => {
  const { getRecentDocument } = await import('../src/io/storage');
  const id = 'failed-session';
  const session = {
    id, name: 'on-disk.pdf', nativeFilePath: '/books/on-disk.pdf', pageCount: 700,
    fileData: new Uint8Array(10), pages: [], bookmarks: [], annotations: {},
    layers: {}, activePageIndex: 0, createdAt: 1, lastModifiedAt: 1,
    uncloneable: () => {}
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(saveDocumentSession(session, { openedFromDisk: true, rethrowOnError: true })).rejects.toThrow();
    expect(await getDocumentSession(id)).toBeUndefined();
    expect(await getRecentDocument(id)).toMatchObject({ filePath: session.nativeFilePath, id });
  } finally {
    warn.mockRestore();
  }
});

it.each([true, false])('uses an in-memory display delta without rewriting a large PDF (object streams %s)', async useObjectStreams => {
  const { PDFName, PDFString } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  page.drawText('Original page content');
  const ink = pdf.context.register(pdf.context.obj({
    Type: 'Annot', Subtype: 'Ink', NM: PDFString.of('ink-1'),
    InkList: [[10, 12, 24, 26]], Rect: [0, 0, 40, 40],
  }));
  const link = pdf.context.register(pdf.context.obj({
    Type: 'Annot', Subtype: 'Link', Rect: [12, 15, 20, 25],
    A: { S: 'URI', URI: PDFString.of('https://example.org') }
  }));
  const square = pdf.context.register(pdf.context.obj({
    Type: 'Annot', Subtype: 'Square', NM: PDFString.of('square-1'), Rect: [30, 40, 90, 60]
  }));
  page.node.set(PDFName.of('Annots'), pdf.context.register(pdf.context.obj([ink, link, square])));
  pdf.catalog.set(PDFName.of('VEditorState'), PDFString.of(JSON.stringify({
    userBookmarks: [{ id: 'mark', title: 'First', pageIndex: 0 }]
  })));
  pdf.context.register(pdf.context.stream(new Uint8Array(41 * 1024 * 1024)));
  const data = await pdf.save({ useObjectStreams });
  const original = await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>);
  const load = vi.spyOn(PDFDocument, 'load');
  const save = vi.spyOn(PDFDocument.prototype, 'save');
  const engine = new PDFEngine();
  try {
    await engine.loadFromBytes(data, 'indexed');
    const annotations = await engine.extractNativeAnnotations(data, undefined, true);
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(annotations).toMatchObject([
      { pageIndex: 0, annotation: { id: 'ink-1' } },
      { pageIndex: 0, annotation: { id: 'square-1' } }
    ]);
    expect(engine.getLastExtractedUserBookmarks()[0].id).toBe('mark');
    const displayed = await engine['_pdfDoc']!.getPage(1);
    expect((await displayed.getAnnotations()).map(a => a.subtype)).toEqual(['Link']);
    expect((await displayed.getTextContent()).items).toMatchObject([{ str: 'Original page content' }]);
    expect(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)).toEqual(original);
  } finally {
    engine.destroy();
    load.mockRestore();
    save.mockRestore();
  }
});

it('returns exact bytes for worker requests across the display delta boundary', () => {
  const original = new Uint8Array([1, 2, 3]);
  const delta = new Uint8Array([4, 5]);
  const range = new MemoryPDFDataRangeTransport(original, delta);
  const received: number[][] = [];
  range.onDataRange = (_, bytes) => received.push(Array.from(bytes!));
  range.requestDataRange(1, 4);
  range.requestDataRange(3, 7);
  range.requestDataRange(0, 2);
  expect(received).toEqual([[2, 3, 4], [4, 5], [1, 2]]);
});

it('cancels a sidebar render without touching the document render for the same page', async () => {
  const engine = new PDFEngine();
  const controller = new AbortController();
  let finish!: () => void;
  const promise = new Promise<void>(resolve => { finish = resolve; });
  const task = { promise, cancel: vi.fn(() => finish()) };
  const display = { cancel: vi.fn() };
  const page = {
    getViewport: () => ({ width: 600, height: 800 }),
    render: vi.fn(() => task),
    cleanup: vi.fn(),
  };
  Object.assign(engine, { _currentDocIsHeavy: true, _pdfDoc: { getPage: async () => page } });
  engine['_activeRenderTasks'].set(4, display);
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ fillRect: vi.fn() }) }) });
  try {
    const preview = engine.renderThumbnail(4, undefined, undefined, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(task.cancel).toHaveBeenCalledOnce();
    expect(await preview).toBeNull();
    expect(display.cancel).not.toHaveBeenCalled();
    expect(page.cleanup).not.toHaveBeenCalled();
    expect(await engine.renderThumbnail(4, undefined, undefined, controller.signal)).toBeNull();
    expect(page.render).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not cache a closed PDF if a new tab reuses its ID while it loads', async () => {
  const engine = new PDFEngine();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  const closed = engine.loadFromBytes(bytes, 'reopened');
  engine.unloadDoc('reopened');
  const reopened = engine.loadFromBytes(bytes, 'reopened');
  try {
    await expect(closed).rejects.toMatchObject({ name: 'AbortError' });
    await expect(reopened).resolves.toMatchObject({ pageCount: 1 });
    expect(engine.activateCachedDocument('reopened')).toBe(true);
    engine.unloadDoc('reopened');
    expect(engine.activateCachedDocument('reopened')).toBe(false);
    expect(engine['pendingLoads'].size).toBe(0);
    expect(bytes.byteLength).toBeGreaterThan(0);
  } finally {
    engine.destroy();
  }
});

it('destroys the late PDF.js task when the tab closes during first-page measurement', async () => {
  const engine = new PDFEngine();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  await engine.loadFromBytes(bytes, 'kept');
  const prototype = Object.getPrototypeOf(engine['_pdfDoc']!) as pdfjsLib.PDFDocumentProxy;
  const getPage = prototype.getPage;
  let task: pdfjsLib.PDFDocumentLoadingTask | undefined;
  const page = vi.spyOn(prototype, 'getPage').mockImplementationOnce(function (
    this: pdfjsLib.PDFDocumentProxy, pageNumber: number
  ) {
    task = this.loadingTask;
    engine.unloadDoc('closed');
    return getPage.call(this, pageNumber);
  });
  try {
    await expect(engine.loadFromBytes(bytes, 'closed')).rejects.toMatchObject({ name: 'AbortError' });
    expect(task?.destroyed).toBe(true);
    expect(engine.activateCachedDocument('closed')).toBe(false);
    expect(engine.currentDocId).toBe('kept');
  } finally {
    page.mockRestore();
    engine.destroy();
  }
});
