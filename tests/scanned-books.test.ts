import 'fake-indexeddb/auto';
import { resolve } from 'node:path';
import { openDB } from 'idb';
import { PDFDocument } from 'pdf-lib';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, expect, it, vi } from 'vitest';
import { pdfResourceOptions } from '../src/core/pdf-assets';
import { getDocumentSession, getAllDocumentSessions, saveDocumentSession } from '../src/io/storage';

afterEach(() => vi.unstubAllGlobals());

it.each(['app://veditor/', 'tauri://localhost/', 'http://tauri.localhost/'])(
  'loads offline PDF resources from the desktop origin %s',
  origin => {
    vi.stubGlobal('window', { location: { href: origin + 'index.html' } });
    expect(pdfResourceOptions()).toEqual({
      cMapUrl: origin + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: origin + 'standard_fonts/',
      wasmUrl: origin + 'wasm/'
    });
  }
);

// Two synthetic 64x64 scans with a black left half and a white right half.
// The images are encoded once so tests don't need an external encoder.
const scans = [
  ['JPXDecode', 8, 'AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAQAAAAEAAAQcHAAAAAAAPY29scgEAAAAAABEAAAC5anAyY/9P/1EAKQAAAAAAQAAAAEAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAAAAAQcBAf9SAAwAAAABAAUEBAAA/1wAI0J3IHbwdvB2wG8AbwBu4GdQZ1BnaFAFUAVQR1fTV9NXYv9kACUAAUNyZWF0ZWQgYnkgT3BlbkpQRUcgdmVyc2lvbiAyLjUuNP+QAAoAAAAAACgAAf+Tz5QgCVAJhcfAGAy9yMJAFyJ+bMIwIW3xgID/2Q=='],
  ['JBIG2Decode', 1, 'AAAAATAAAQAAABMAAABAAAAAQAAAAAAAAAAAAAAAAAAAAiYAAQAAADAAAABAAAAAQAAAAAAAAAAAAAEmoNX///////////////////////////////gAgAgAAAADMQABAAAAAA==']
] as const;

it('decodes both scan formats offline with WebAssembly disabled', async () => {
  const base = resolve('node_modules/pdfjs-dist') + '/';
  const pdf = await PDFDocument.create();
  for (const [Filter, BitsPerComponent, data] of scans) {
    const page = pdf.addPage([64, 64]);
    const image = pdf.context.stream(Buffer.from(data, 'base64'), {
      Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64,
      ColorSpace: 'DeviceGray', BitsPerComponent, Filter
    });
    page.node.setXObject(pdf.context.obj('Scan'), pdf.context.register(image));
    page.node.addContentStream(pdf.context.register(pdf.context.stream('64 0 0 64 0 0 cm /Scan Do')));
  }
  const task = getDocument({ data: await pdf.save(), ...pdfResourceOptions(base), useWasm: false });
  try {
    const doc = await task.promise;
    for (let n = 1; n <= scans.length; n++) {
      const page = await doc.getPage(n);
      const ops = await page.getOperatorList();
      const [id] = ops.argsArray[ops.fnArray.indexOf(OPS.paintImageXObject)];
      const image = await new Promise<{ data: Uint8Array }>(done => page.objs.get(id, done));
      expect(image.data[0]).toBe(0);
      expect(image.data.at(-1)).toBe(255);
    }
  } finally {
    await task.destroy();
  }
});

it('preserves a large stored PDF across metadata saves and replaces it on explicit byte updates', async () => {
  const id = 'large-scan';
  const fileData = new Uint8Array(64 * 1024 * 1024 + 1);
  fileData.set([37, 80, 68, 70]);
  fileData[fileData.length - 1] = 123;
  const session = {
    id, name: 'scan.pdf', fileData, pageCount: 500, pages: [], bookmarks: [],
    annotations: {}, layers: {}, activePageIndex: 0, createdAt: 1, lastModifiedAt: 1
  };
  await saveDocumentSession(session, { includeBytes: true, rethrowOnError: true });
  const db = await openDB('veditor-db');
  try {
    const stored = await db.get('documents', id);
    expect(stored.pdfBlob.size).toBe(fileData.length);
    expect(stored.fileData).toBeUndefined();
    const [metadata] = await getAllDocumentSessions({ metadataOnly: true });
    expect(metadata).not.toHaveProperty('pdfBlob');
    const changed = { ...metadata, name: 'renamed.pdf', fileData: new Uint8Array([5, 6]) };
    await saveDocumentSession(changed, { rethrowOnError: true });
    const reopened = await getDocumentSession(id);
    expect(reopened?.name).toBe(changed.name);
    expect(reopened?.fileData?.length).toBe(fileData.length);
    expect(reopened?.fileData?.at(-1)).toBe(123);
    await saveDocumentSession(changed, { includeBytes: true, rethrowOnError: true });
    expect((await getDocumentSession(id))?.fileData).toEqual(changed.fileData);
  } finally {
    db.close();
  }
});
