import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  applyFormValuesToPdfLibDoc,
  applyFormValuesToPdfLibDocAsync,
} from '../src/core/pdf-forms-writer';
import {
  EncryptedInputPdfError,
  FormAppearanceError,
  isEncryptedInputPdfError,
  isFormAppearanceError,
} from '../src/core/pdf-export-validation';
import { encryptAndSavePdfDocument } from '../src/core/pdf-encrypt';
import { pdfEngine } from '../src/core/pdf-engine';
import { PDFExporter } from '../src/io/export-pdf';
import type { PdfSaveWorkerRequest, PdfSaveWorkerResponse } from '../src/io/pdf-save.worker';
import type {
  Annotation,
  DocumentSession,
  MeasurementAnnotation,
  PenAnnotation,
  SignatureAnnotation,
  StampAnnotation,
} from '../src/core/types';

const VAZIRMATN_WOFF_BYTES = new Uint8Array(
  readFileSync(
    resolve(process.cwd(), 'node_modules/@fontsource/vazirmatn/files/vazirmatn-arabic-400-normal.woff')
  )
);

// Minimal valid 2x2 red opaque PNG (synthetic test fixture)
const SYNTHETIC_PNG_BYTES = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==',
    'base64'
  )
);
const SYNTHETIC_PNG_DATA_URL = `data:image/png;base64,${Buffer.from(SYNTHETIC_PNG_BYTES).toString('base64')}`;

// Minimal valid 2x2 warm-sepia baseline JPEG (synthetic tinted page background)
const SYNTHETIC_TINT_JPG_BYTES = new Uint8Array(
  Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD9IKKKK+fPQP/Z',
    'base64'
  )
);

function withTempPdf<T>(bytes: Uint8Array, fn: (pdfPath: string, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'veditor-audit-'));
  const pdfPath = join(dir, 'synthetic.pdf');
  try {
    writeFileSync(pdfPath, bytes);
    return fn(pdfPath, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runQpdfCheck(bytes: Uint8Array, password?: string): { status: number | null; stdout: string; stderr: string } {
  return withTempPdf(bytes, (pdfPath) => {
    const args = ['--check'];
    if (password) args.push(`--password=${password}`);
    args.push(pdfPath);
    const res = spawnSync('qpdf', args, { encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  });
}

function runPdftotext(bytes: Uint8Array, password?: string): { status: number | null; stdout: string; stderr: string } {
  return withTempPdf(bytes, (pdfPath) => {
    const args: string[] = [];
    if (password) args.push('-upw', password);
    args.push(pdfPath, '-');
    const res = spawnSync('pdftotext', args, { encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  });
}

function renderFirstPagePng(bytes: Uint8Array): { status: number | null; stderr: string; pngBytes: Uint8Array } {
  return withTempPdf(bytes, (pdfPath, dir) => {
    const prefix = join(dir, 'page');
    const res = spawnSync('pdftoppm', ['-png', '-r', '72', '-f', '1', '-l', '1', pdfPath, prefix], {
      encoding: 'utf8',
    });
    const pngPath = `${prefix}-1.png`;
    const pngBytes = new Uint8Array(readFileSync(pngPath));
    return { status: res.status, stderr: res.stderr || '', pngBytes };
  });
}

async function extractPdfJsText(bytes: Uint8Array, password?: string): Promise<string> {
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(bytes),
    disableWorker: true,
    ...(password ? { password } : {}),
  } as any);
  const doc = await task.promise;
  try {
    const page = await doc.getPage(1);
    const tc = await page.getTextContent();
    return tc.items.map((it: any) => ('str' in it ? it.str : '')).join('');
  } finally {
    await task.destroy();
  }
}

async function createSyntheticFormPdf(initialValue = 'OLD', multiline = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([450, 300]);
  const form = doc.getForm();
  const field = form.createTextField('greeting');
  if (multiline) field.enableMultiline();
  field.setText(initialValue);
  field.addToPage(page, { x: 40, y: 180, width: 260, height: multiline ? 70 : 32 });
  return await doc.save();
}

function createSession(
  fileData: Uint8Array,
  overrides: Partial<DocumentSession> = {}
): DocumentSession {
  return {
    id: 'audit-synthetic-doc',
    name: 'synthetic.pdf',
    fileData,
    pageCount: 1,
    pages: [{ pageIndex: 0, pageNumber: 1, width: 450, height: 300, originalWidth: 450, originalHeight: 300, rotation: 0 }],
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 1000,
    lastModifiedAt: 1000,
    ...overrides,
  };
}

async function runWorkerDirectly(req: PdfSaveWorkerRequest): Promise<PdfSaveWorkerResponse> {
  const responses: PdfSaveWorkerResponse[] = [];
  const fakeSelf = {
    onmessage: null as ((ev: MessageEvent<PdfSaveWorkerRequest>) => Promise<void> | void) | null,
    postMessage: (msg: PdfSaveWorkerResponse) => {
      responses.push(msg);
    },
  };
  const prevSelf = (globalThis as any).self;
  (globalThis as any).self = fakeSelf;
  vi.resetModules();
  try {
    await import('../src/io/pdf-save.worker');
    if (!fakeSelf.onmessage) throw new Error('Worker did not register onmessage handler');
    await fakeSelf.onmessage({ data: req } as MessageEvent<PdfSaveWorkerRequest>);
  } finally {
    (globalThis as any).self = prevSelf;
  }
  const finalMsg = [...responses].reverse().find((m) => m.type === 'done' || m.type === 'error');
  if (!finalMsg) throw new Error('Worker produced no terminal message');
  return finalMsg;
}

function mockUnicodeFontFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => VAZIRMATN_WOFF_BYTES.buffer.slice(
        VAZIRMATN_WOFF_BYTES.byteOffset,
        VAZIRMATN_WOFF_BYTES.byteOffset + VAZIRMATN_WOFF_BYTES.byteLength
      ),
    }))
  );
}

describe('Veditor Audit Sections 5, 6, and 8', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // SECTION 5: Persian & Latin Form Handling (Editable, Flattened, Poppler)
  // =========================================================================
  describe('Section 5 — Persian & Latin form rendering and safe flattening', () => {
    it.each([false, true])(
      'replaces OLD with Persian "سلام" cleanly without stale text or invalid widget refs (flatten=%s)',
      async (flatten) => {
        const baseBytes = await createSyntheticFormPdf('OLD');
        const pdfDoc = await PDFDocument.load(baseBytes);

        const modified = await applyFormValuesToPdfLibDocAsync(
          pdfDoc,
          { greeting: 'سلام' },
          { flatten, unicodeFontBytes: VAZIRMATN_WOFF_BYTES }
        );
        expect(modified).toBe(true);

        const outBytes = await pdfDoc.save({
          useObjectStreams: false,
          updateFieldAppearances: modified && !flatten,
        });

        // Independent validator: qpdf --check must succeed cleanly
        const qpdf = runQpdfCheck(outBytes);
        expect(qpdf.status).toBe(0);
        expect(qpdf.stderr).toBe('');

        // Poppler pdftotext: must extract "سلام", never stale "OLD", and emit ZERO warnings
        const poppler = runPdftotext(outBytes);
        expect(poppler.status).toBe(0);
        expect(poppler.stderr).toBe('');
        expect(poppler.stdout).toContain('سلام');
        expect(poppler.stdout).not.toContain('OLD');

        // pdf.js text extraction (flattened content stream) and editable field value check
        const reopened = await PDFDocument.load(outBytes);
        if (flatten) {
          expect(reopened.catalog.has(PDFName.of('AcroForm'))).toBe(false);
          expect(reopened.getPage(0).node.Annots()).toBeUndefined();
          const pdfjsText = await extractPdfJsText(outBytes);
          expect(pdfjsText).toContain('سلام');
          expect(pdfjsText).not.toContain('OLD');
        } else {
          const field = reopened.getForm().getTextField('greeting');
          expect(field.getText()).toBe('سلام');
          const widget = field.acroField.getWidgets()[0];
          const apRef = widget.getNormalAppearance();
          expect(apRef).toBeInstanceOf(PDFRef);
          const apStream = reopened.context.lookup(apRef!) as PDFStream;
          const fonts = apStream.dict.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('Font'), PDFDict);
          const fontDict = reopened.context.lookup(fonts.get(PDFName.of('VEdFormU')), PDFDict);
          expect(fontDict.lookup(PDFName.of('Subtype'), PDFName).decodeText()).toBe('Type0');
        }
      }
    );

    it('renders mixed Persian + Persian digits + Latin + ASCII digits and multiline Persian cleanly', async () => {
      const baseBytes = await createSyntheticFormPdf('OLD', true);
      const pdfDoc = await PDFDocument.load(baseBytes);

      const value = 'سلام ۱۲۳\nتست 2026 ABC';
      await applyFormValuesToPdfLibDocAsync(
        pdfDoc,
        { greeting: value },
        { flatten: true, unicodeFontBytes: VAZIRMATN_WOFF_BYTES }
      );
      const outBytes = await pdfDoc.save({ useObjectStreams: false });

      const qpdf = runQpdfCheck(outBytes);
      expect(qpdf.status).toBe(0);

      const poppler = runPdftotext(outBytes);
      expect(poppler.status).toBe(0);
      expect(poppler.stderr).toBe('');
      expect(poppler.stdout).toContain('سلام');
      expect(poppler.stdout).toContain('۱۲۳');
      expect(poppler.stdout).toContain('تست');
      expect(poppler.stdout).toContain('2026');
      expect(poppler.stdout).toContain('ABC');
      expect(poppler.stdout).not.toContain('OLD');
    });

    it.each([false, true])(
      'preserves standard Latin rendering (OLD -> NEW) with zero Poppler warnings (flatten=%s)',
      async (flatten) => {
        const baseBytes = await createSyntheticFormPdf('OLD');
        const pdfDoc = await PDFDocument.load(baseBytes);

        const modified = await applyFormValuesToPdfLibDocAsync(
          pdfDoc,
          { greeting: 'NEW' },
          { flatten }
        );
        expect(modified).toBe(true);

        const outBytes = await pdfDoc.save({
          useObjectStreams: false,
          updateFieldAppearances: modified && !flatten,
        });

        const qpdf = runQpdfCheck(outBytes);
        expect(qpdf.status).toBe(0);

        const poppler = runPdftotext(outBytes);
        expect(poppler.status).toBe(0);
        expect(poppler.stderr).toBe('');
        expect(poppler.stdout).toContain('NEW');
        expect(poppler.stdout).not.toContain('OLD');

        // Pure Latin must not embed unnecessary Type0 Unicode fonts
        const reopened = await PDFDocument.load(outBytes);
        const type0Fonts = reopened.context
          .enumerateIndirectObjects()
          .filter(([, obj]) => obj instanceof PDFDict && obj.get(PDFName.of('Subtype')) === PDFName.of('Type0'));
        expect(type0Fonts).toHaveLength(0);
      }
    );

    it('fails safely with FormAppearanceError when Persian text has no Unicode font (never keeps stale OLD)', async () => {
      const baseBytes = await createSyntheticFormPdf('OLD');

      // Async path without Unicode font bytes or loader
      const doc1 = await PDFDocument.load(baseBytes);
      await expect(
        applyFormValuesToPdfLibDocAsync(doc1, { greeting: 'سلام' }, { flatten: true })
      ).rejects.toThrow(FormAppearanceError);

      // Async path with failing loader
      const doc2 = await PDFDocument.load(baseBytes);
      await expect(
        applyFormValuesToPdfLibDocAsync(doc2, { greeting: 'سلام' }, {
          flatten: false,
          getUnicodeFont: async () => {
            throw new Error('font asset unavailable');
          },
        })
      ).rejects.toThrow(FormAppearanceError);

      // Sync path without pre-embedded Unicode font
      const doc3 = await PDFDocument.load(baseBytes);
      expect(() => applyFormValuesToPdfLibDoc(doc3, { greeting: 'سلام' }, true)).toThrow(FormAppearanceError);
    });

    it('preserves existing PDFSignature and unchanged field appearance streams untouched', async () => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([450, 300]);
      const form = doc.getForm();

      const unchanged = form.createTextField('unchanged_field');
      unchanged.setText('KeepMe');
      unchanged.addToPage(page, { x: 40, y: 220, width: 160, height: 28 });

      const editable = form.createTextField('persian_field');
      editable.setText('OLD');
      editable.addToPage(page, { x: 40, y: 160, width: 160, height: 28 });

      // Add a synthetic digital signature field with a sentinel appearance stream
      const sigApStream = doc.context.flateStream('q 0 0 1 rg 0 0 100 30 re f Q\n', {
        Type: 'XObject',
        Subtype: 'Form',
        FormType: 1,
        BBox: [0, 0, 100, 30],
      });
      const sigApRef = doc.context.register(sigApStream);
      const sigDict = doc.context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Sig',
        T: PDFString.of('doc_signature'),
        Rect: [40, 80, 140, 110],
        P: page.ref,
        AP: { N: sigApRef },
      });
      const sigRef = doc.context.register(sigDict);
      const fieldsArr = form.acroForm.dict.lookup(PDFName.of('Fields'), PDFArray);
      fieldsArr.push(sigRef);
      page.node.addAnnot(sigRef);

      const initialBytes = await doc.save();
      const loaded = await PDFDocument.load(initialBytes);
      const origUnchangedAp = loaded
        .getForm()
        .getTextField('unchanged_field')
        .acroField.getWidgets()[0]
        .getNormalAppearance();
      const origUnchangedBytes = (loaded.context.lookup(origUnchangedAp!) as PDFRawStream).contents.slice();

      await applyFormValuesToPdfLibDocAsync(
        loaded,
        { unchanged_field: 'KeepMe', persian_field: 'سلام', doc_signature: 'should-ignore' },
        { flatten: false, unicodeFontBytes: VAZIRMATN_WOFF_BYTES }
      );
      const outBytes = await loaded.save({ useObjectStreams: false, updateFieldAppearances: true });

      const reopened = await PDFDocument.load(outBytes);
      const afterUnchangedAp = reopened
        .getForm()
        .getTextField('unchanged_field')
        .acroField.getWidgets()[0]
        .getNormalAppearance();
      const afterUnchangedBytes = (reopened.context.lookup(afterUnchangedAp!) as PDFRawStream).contents;
      expect(Buffer.from(afterUnchangedBytes)).toEqual(Buffer.from(origUnchangedBytes));

      // Signature field AP stream preserved verbatim
      const reopenedSig = reopened.getForm().getSignature('doc_signature');
      const reopenedSigAp = reopened.context.lookup(
        reopenedSig.acroField.getWidgets()[0].getNormalAppearance()!
      ) as PDFRawStream;
      expect(new TextDecoder().decode(decodePDFRawStream(reopenedSigAp).decode())).toContain('0 0 1 rg');

      // Persian field updated cleanly
      expect(reopened.getForm().getTextField('persian_field').getText()).toBe('سلام');
      const poppler = runPdftotext(outBytes);
      expect(poppler.stderr).toBe('');
      expect(poppler.stdout).toContain('سلام');
      expect(poppler.stdout).toContain('KeepMe');
    });

    it.each([false, true])(
      'handles Persian forms through pdf-save.worker.ts directly (flatten=%s)',
      async (flatten) => {
        const baseBytes = await createSyntheticFormPdf('OLD');
        const msg = await runWorkerDirectly({
          fileBytes: baseBytes,
          annotations: {},
          userBookmarks: [],
          formValues: { greeting: 'سلام' },
          importedAnnotationIds: [],
          userRotations: {},
          options: {
            flatten,
            dpi: 150,
            bakePageRotations: true,
            embedCompositeAnnotations: true,
            isTintExport: false,
          },
          unicodeFontBytes: VAZIRMATN_WOFF_BYTES,
        });
        expect(msg.type).toBe('done');
        if (msg.type !== 'done') return;

        const qpdf = runQpdfCheck(msg.bytes);
        expect(qpdf.status).toBe(0);

        const poppler = runPdftotext(msg.bytes);
        expect(poppler.status).toBe(0);
        expect(poppler.stderr).toBe('');
        expect(poppler.stdout).toContain('سلام');
        expect(poppler.stdout).not.toContain('OLD');
      }
    );

    it('exports Persian forms via PDFExporter.exportPDF using mocked browser fetch', async () => {
      mockUnicodeFontFetch();
      const baseBytes = await createSyntheticFormPdf('OLD');
      const exporter = new PDFExporter();
      const doc = createSession(baseBytes, { formValues: { greeting: 'سلام' } });

      const outBytes = await exporter.exportPDF({ document: doc, flatten: true, dpi: 150 });
      const poppler = runPdftotext(outBytes);
      expect(poppler.status).toBe(0);
      expect(poppler.stderr).toBe('');
      expect(poppler.stdout).toContain('سلام');
      expect(poppler.stdout).not.toContain('OLD');
    });
  });

  // =========================================================================
  // SECTION 6: Password-Protected Input PDFs & Legitimate Encrypted Exports
  // =========================================================================
  describe('Section 6 — Password-protected inputs fail safely; encrypted exports stay functional', () => {
    async function createEncryptedInputPdf(password: string): Promise<Uint8Array> {
      const doc = await PDFDocument.create();
      const page = doc.addPage([400, 300]);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      page.drawText('Protected Base Text', { x: 40, y: 200, size: 16, font });
      return await encryptAndSavePdfDocument(doc, password);
    }

    const penStroke: PenAnnotation = {
      id: 'pen-sec6-1',
      pageIndex: 0,
      layerId: 'default',
      type: 'pen',
      box: { x: 40, y: 60, width: 100, height: 40 },
      points: [
        { x: 40, y: 60, pressure: 0.5 },
        { x: 140, y: 100, pressure: 0.8 },
      ],
      color: '#ef4444',
      strokeWidth: 3,
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    it('rejects password-protected input PDFs before mutation or writing in exportPDF and worker', async () => {
      const encryptedBytes = await createEncryptedInputPdf('secret-pw');
      const originalSnapshot = new Uint8Array(encryptedBytes);

      // Baseline sanity check: synthetic encrypted input itself is valid in qpdf
      expect(runQpdfCheck(encryptedBytes, 'secret-pw').status).toBe(0);

      const exporter = new PDFExporter();
      const doc = createSession(encryptedBytes, { annotations: { 0: [penStroke] } });

      // Editable export fails safely
      await expect(exporter.exportPDF({ document: doc, flatten: false, dpi: 150 })).rejects.toThrow(
        EncryptedInputPdfError
      );
      // Flattened export fails safely
      await expect(exporter.exportPDF({ document: doc, flatten: true, dpi: 150 })).rejects.toThrow(
        EncryptedInputPdfError
      );
      // Selected-page export fails safely (never silently drops /Encrypt)
      await expect(
        exporter.exportPDF({ document: doc, flatten: false, dpi: 150, pageIndices: [0] })
      ).rejects.toThrow(EncryptedInputPdfError);
      // Re-encrypting an already-encrypted input also fails safely (never double-encrypts)
      await expect(
        exporter.exportPDF({ document: doc, flatten: false, dpi: 150, password: 'new-password' })
      ).rejects.toThrow(EncryptedInputPdfError);

      // Direct worker invocation also rejects cleanly with structured error code
      const workerMsg = await runWorkerDirectly({
        fileBytes: encryptedBytes,
        annotations: { 0: [penStroke] },
        userBookmarks: [],
        formValues: {},
        importedAnnotationIds: [],
        userRotations: {},
        options: {
          flatten: false,
          dpi: 150,
          bakePageRotations: true,
          embedCompositeAnnotations: true,
          isTintExport: false,
        },
      });
      expect(workerMsg.type).toBe('error');
      if (workerMsg.type === 'error') {
        expect(workerMsg.code).toBe('ENCRYPTED_INPUT_PDF');
        expect(workerMsg.message).toMatch(/password-protected|encrypted/i);
      }

      // Original input bytes remain untouched
      expect(Buffer.from(doc.fileData!)).toEqual(Buffer.from(originalSnapshot));
      expect(isEncryptedInputPdfError(new EncryptedInputPdfError())).toBe(true);
      expect(isFormAppearanceError(new FormAppearanceError('test'))).toBe(true);
    });

    it('does not falsely reject unencrypted PDFs whose content contains literal "/Encrypt" text', async () => {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 300]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('Documentation mentioning /Encrypt dictionary', { x: 30, y: 200, size: 12, font });
      const bytes = await src.save();

      const exporter = new PDFExporter();
      const outBytes = await exporter.exportPDF({
        document: createSession(bytes, { annotations: { 0: [penStroke] } }),
        flatten: false,
        dpi: 150,
      });

      expect(runQpdfCheck(outBytes).status).toBe(0);
    });

    it('keeps legitimate password-protected exports of unencrypted inputs functional', async () => {
      mockUnicodeFontFetch();
      const baseBytes = await createSyntheticFormPdf('OLD');
      const exporter = new PDFExporter();
      const doc = createSession(baseBytes, {
        annotations: { 0: [penStroke] },
        formValues: { greeting: 'سلام' },
      });

      const encryptedOut = await exporter.exportPDF({
        document: doc,
        flatten: false,
        dpi: 150,
        password: 'export-user-pw',
      });

      // Output must actually be encrypted
      await expect(PDFDocument.load(encryptedOut, { ignoreEncryption: false })).rejects.toThrow(/encrypted/i);

      // Independent qpdf & Poppler verification with the valid password
      const qpdf = runQpdfCheck(encryptedOut, 'export-user-pw');
      expect(qpdf.status).toBe(0);
      expect(qpdf.stderr).toBe('');

      const poppler = runPdftotext(encryptedOut, 'export-user-pw');
      expect(poppler.status).toBe(0);
      expect(poppler.stderr).toBe('');
      expect(poppler.stdout).toContain('سلام');
    });
  });

  // =========================================================================
  // SECTION 8: Tinted Editable PDFs — Signature, Custom Stamp, Measurements
  // =========================================================================
  describe('Section 8 — Tinted editable PDFs display signature, custom stamp, and measurements', () => {
    const signatureAnn: SignatureAnnotation = {
      id: 'sig-tint-1',
      pageIndex: 0,
      layerId: 'default',
      type: 'signature',
      box: { x: 40, y: 50, width: 160, height: 60 },
      points: [
        [
          { x: 10, y: 30, pressure: 0.6 },
          { x: 60, y: 10, pressure: 0.8 },
          { x: 140, y: 45, pressure: 0.7 },
        ],
      ],
      color: '#1e293b',
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const customStampAnn: StampAnnotation = {
      id: 'stamp-custom-tint-1',
      pageIndex: 0,
      layerId: 'default',
      type: 'stamp',
      stampType: 'custom',
      imageUrl: SYNTHETIC_PNG_DATA_URL,
      box: { x: 240, y: 50, width: 90, height: 90 },
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const distanceMeasureAnn: MeasurementAnnotation = {
      id: 'measure-dist-tint-1',
      pageIndex: 0,
      layerId: 'default',
      type: 'measure-distance',
      box: { x: 50, y: 180, width: 180, height: 30 },
      points: [
        { x: 50, y: 195 },
        { x: 230, y: 195 },
      ],
      color: '#e11d48',
      strokeWidth: 2,
      scaleRatio: 1,
      unit: 'mm',
      measuredValue: 180,
      label: '180 mm',
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const areaMeasureAnn: MeasurementAnnotation = {
      id: 'measure-area-tint-1',
      pageIndex: 0,
      layerId: 'default',
      type: 'measure-area',
      box: { x: 260, y: 160, width: 120, height: 90 },
      points: [
        { x: 260, y: 160 },
        { x: 380, y: 160 },
        { x: 380, y: 250 },
        { x: 260, y: 250 },
      ],
      color: '#2563eb',
      strokeWidth: 2,
      scaleRatio: 1,
      unit: 'cm',
      measuredValue: 10.8,
      label: '10.8 cm²',
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const compositeSet: Annotation[] = [
      signatureAnn,
      customStampAnn,
      distanceMeasureAnn,
      areaMeasureAnn,
    ];

    it('embeds visible composite /Stamp annotations on tinted editable worker exports (both pre-rendered and fallback)', async () => {
      const src = await PDFDocument.create();
      src.addPage([450, 300]);
      const baseBytes = await src.save();

      // Baseline tinted page WITHOUT annotations
      const emptyTintRes = await runWorkerDirectly({
        fileBytes: baseBytes,
        annotations: {},
        userBookmarks: [],
        formValues: {},
        importedAnnotationIds: [],
        userRotations: {},
        options: {
          flatten: false,
          dpi: 150,
          bakePageRotations: true,
          embedCompositeAnnotations: true,
          isTintExport: true,
        },
        preRenderedTints: [{ pageIndex: 0, jpgBytes: SYNTHETIC_TINT_JPG_BYTES }],
      });
      expect(emptyTintRes.type).toBe('done');
      if (emptyTintRes.type !== 'done') return;
      const emptyPng = renderFirstPagePng(emptyTintRes.bytes);
      expect(emptyPng.status).toBe(0);

      // Case A: Tinted editable WITH preRenderedComposites (browser worker path)
      const withPreRendered = await runWorkerDirectly({
        fileBytes: baseBytes,
        annotations: { 0: compositeSet },
        userBookmarks: [],
        formValues: {},
        importedAnnotationIds: [],
        userRotations: {},
        options: {
          flatten: false,
          dpi: 150,
          bakePageRotations: true,
          embedCompositeAnnotations: true,
          isTintExport: true,
        },
        preRenderedTints: [{ pageIndex: 0, jpgBytes: SYNTHETIC_TINT_JPG_BYTES }],
        preRenderedComposites: [
          {
            pageIndex: 0,
            compHash: 'synthetic-comp-hash',
            cropRect: { x: 30, y: 40, width: 370, height: 220 },
            pngBytes: SYNTHETIC_PNG_BYTES,
          },
        ],
      });
      expect(withPreRendered.type).toBe('done');
      if (withPreRendered.type !== 'done') return;

      expect(runQpdfCheck(withPreRendered.bytes).status).toBe(0);
      const preRenderedDoc = await PDFDocument.load(withPreRendered.bytes);
      const preAnnots = preRenderedDoc.getPage(0).node.Annots();
      expect(preAnnots).toBeInstanceOf(PDFArray);
      expect(preAnnots!.size()).toBeGreaterThanOrEqual(1);
      const preStampDict = preAnnots!.lookup(0, PDFDict);
      expect(preStampDict.lookup(PDFName.of('Subtype'), PDFName).decodeText()).toBe('Stamp');
      expect(preStampDict.lookup(PDFName.of('VEditorComposite'), PDFNumber).asNumber()).toBe(1);
      expect(preRenderedDoc.catalog.has(PDFName.of('VEditorState'))).toBe(true);

      const prePng = renderFirstPagePng(withPreRendered.bytes);
      expect(prePng.status).toBe(0);
      expect(prePng.stderr).toBe('');
      expect(Buffer.from(prePng.pngBytes).equals(Buffer.from(emptyPng.pngBytes))).toBe(false);

      // Case B: Tinted editable WITHOUT preRenderedComposites (DOM-free fallback in worker)
      const fallbackRes = await runWorkerDirectly({
        fileBytes: baseBytes,
        annotations: { 0: compositeSet },
        userBookmarks: [],
        formValues: {},
        importedAnnotationIds: [],
        userRotations: {},
        options: {
          flatten: false,
          dpi: 150,
          bakePageRotations: true,
          embedCompositeAnnotations: true,
          isTintExport: true,
        },
        preRenderedTints: [{ pageIndex: 0, jpgBytes: SYNTHETIC_TINT_JPG_BYTES }],
      });
      expect(fallbackRes.type).toBe('done');
      if (fallbackRes.type !== 'done') return;

      expect(runQpdfCheck(fallbackRes.bytes).status).toBe(0);
      const fallbackDoc = await PDFDocument.load(fallbackRes.bytes);
      const fbAnnots = fallbackDoc.getPage(0).node.Annots();
      expect(fbAnnots).toBeInstanceOf(PDFArray);
      expect(fbAnnots!.size()).toBeGreaterThanOrEqual(1);
      const fbStamp = fbAnnots!.lookup(0, PDFDict);
      expect(fbStamp.lookup(PDFName.of('Subtype'), PDFName).decodeText()).toBe('Stamp');
      expect(fbStamp.lookup(PDFName.of('VEditorComposite'), PDFNumber).asNumber()).toBe(1);

      // Verify the AP stream contains signature strokes, custom stamp image XObject, and measurement labels
      const apDict = fbStamp.lookup(PDFName.of('AP'), PDFDict);
      const apStream = fallbackDoc.context.lookup(apDict.get(PDFName.of('N'))) as PDFRawStream;
      const apOps = new TextDecoder().decode(decodePDFRawStream(apStream).decode());
      expect(apOps).toMatch(/(^|\n)S\n/);
      expect(apOps).toContain('/Im0 Do');
      expect(apOps).toContain(' Tj\n');

      // Poppler renders visible difference on top of tinted background with zero warnings
      const fbPng = renderFirstPagePng(fallbackRes.bytes);
      expect(fbPng.status).toBe(0);
      expect(fbPng.stderr).toBe('');
      expect(Buffer.from(fbPng.pngBytes).equals(Buffer.from(emptyPng.pngBytes))).toBe(false);

      // Poppler pdftotext also extracts the measurement labels from the Stamp AP
      const poppler = runPdftotext(fallbackRes.bytes);
      expect(poppler.stderr).toBe('');
      expect(poppler.stdout).toContain('180 mm');
    });

    it('exportPDF pre-renders BOTH preRenderedTints AND preRenderedComposites for tinted editable PDFs', async () => {
      const src = await PDFDocument.create();
      src.addPage([450, 300]);
      const baseBytes = await src.save();

      // Stub a minimal browser DOM + Worker so exportPDF executes its exact pre-render branching
      const makeMockCanvas = () => {
        const ctx: Record<string, any> = {
          save: vi.fn(),
          restore: vi.fn(),
          scale: vi.fn(),
          translate: vi.fn(),
          rotate: vi.fn(),
          clearRect: vi.fn(),
          fillRect: vi.fn(),
          drawImage: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          quadraticCurveTo: vi.fn(),
          bezierCurveTo: vi.fn(),
          arc: vi.fn(),
          rect: vi.fn(),
          roundRect: vi.fn(),
          closePath: vi.fn(),
          stroke: vi.fn(),
          fill: vi.fn(),
          setLineDash: vi.fn(),
          fillText: vi.fn(),
          measureText: vi.fn(() => ({ width: 40 })),
          createImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
          getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
          putImageData: vi.fn(),
        };
        return {
          width: 450,
          height: 300,
          getContext: () => ctx,
          toBlob: (cb: (b: Blob | null) => void, type?: string) => {
            const payload = type === 'image/jpeg' ? SYNTHETIC_TINT_JPG_BYTES : SYNTHETIC_PNG_BYTES;
            cb(new Blob([payload], { type: type || 'image/png' }));
          },
        };
      };

      vi.stubGlobal('document', {
        createElement: () => makeMockCanvas(),
        body: { classList: { contains: () => false } },
      });

      class FakeImage {
        public complete = true;
        public naturalWidth = 2;
        public naturalHeight = 2;
        public onload: (() => void) | null = null;
        public onerror: (() => void) | null = null;
        private _src = '';
        public get src() {
          return this._src;
        }
        public set src(v: string) {
          this._src = v;
          if (this.onload) queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('Image', FakeImage as any);

      let capturedPayload: PdfSaveWorkerRequest | null = null;
      class FakeWorker {
        public onmessage: ((ev: MessageEvent<PdfSaveWorkerResponse>) => void) | null = null;
        public onerror: ((ev: any) => void) | null = null;
        public postMessage(payload: PdfSaveWorkerRequest) {
          capturedPayload = payload;
          runWorkerDirectly(payload).then((resp) => {
            this.onmessage?.({ data: resp } as MessageEvent<PdfSaveWorkerResponse>);
          });
        }
        public terminate() {}
      }
      vi.stubGlobal('Worker', FakeWorker as any);

      vi.spyOn(pdfEngine, 'renderPageAtScale').mockImplementation(async (_idx, canvas) => {
        canvas.width = 450;
        canvas.height = 300;
        return true;
      });

      const exporter = new PDFExporter();
      const doc = createSession(baseBytes, { annotations: { 0: compositeSet } });
      const outBytes = await exporter.exportPDF({
        document: doc,
        flatten: false,
        dpi: 150,
        readingTint: 'sepia',
        embedCompositeAnnotations: true,
      });

      expect(capturedPayload).not.toBeNull();
      expect(capturedPayload!.options.isTintExport).toBe(true);
      expect(capturedPayload!.options.flatten).toBe(false);
      expect(capturedPayload!.preRenderedTints).toHaveLength(1);
      // Previously empty due to `if (exportTint !== 'normal') ... else if (embedCompositeAnnotations)`
      expect(capturedPayload!.preRenderedComposites).toHaveLength(1);
      expect(capturedPayload!.preRenderedComposites![0].pageIndex).toBe(0);

      const outDoc = await PDFDocument.load(outBytes);
      const annots = outDoc.getPage(0).node.Annots();
      expect(annots).toBeInstanceOf(PDFArray);
      expect(annots!.size()).toBeGreaterThanOrEqual(1);
      expect(annots!.lookup(0, PDFDict).lookup(PDFName.of('VEditorComposite'), PDFNumber).asNumber()).toBe(1);
      expect(runQpdfCheck(outBytes).status).toBe(0);
    });
  });
});
