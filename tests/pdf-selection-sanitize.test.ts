import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import { PDFExporter } from '../src/io/export-pdf';
import { parseVEditorStateFromCatalog } from '../src/io/pdf-export-shared';
import {
  decodeStoredAnnotationModel,
  encodeStoredAnnotationModel,
} from '../src/core/native-annotation-model';
import { decodePdfText, encodePdfText } from '../src/core/pdf-hex';
import type { PdfSaveWorkerRequest, PdfSaveWorkerResponse } from '../src/io/pdf-save.worker';
import type {
  Annotation,
  DocumentSession,
  LinkAnnotation,
  StickyNoteAnnotation,
} from '../src/core/types';

function withTempPdf<T>(bytes: Uint8Array, fn: (pdfPath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'veditor-sel-'));
  const pdfPath = join(dir, 'synthetic.pdf');
  try {
    writeFileSync(pdfPath, bytes);
    return fn(pdfPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runQpdfCheck(bytes: Uint8Array): { status: number | null; stdout: string; stderr: string } {
  return withTempPdf(bytes, (pdfPath) => {
    const res = spawnSync('qpdf', ['--check', pdfPath], { encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  });
}

function runPdftotext(bytes: Uint8Array): { status: number | null; stdout: string; stderr: string } {
  return withTempPdf(bytes, (pdfPath) => {
    const res = spawnSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  });
}

/**
 * Exhaustively collects all raw PDF bytes, decoded stream payloads, and decoded
 * PDF strings/hex strings across every indirect object so privacy assertions
 * catch leaks even inside FlateDecode streams or UTF-16BE hex strings.
 */
async function collectAllSearchablePdfText(bytes: Uint8Array): Promise<string> {
  const parts: string[] = [Buffer.from(bytes).toString('latin1')];
  const doc = await PDFDocument.load(bytes);

  const visit = (obj: unknown, seen: Set<unknown>): void => {
    if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
    seen.add(obj);
    if (obj instanceof PDFString || obj instanceof PDFHexString) {
      try {
        parts.push(decodePdfText(obj));
      } catch {
        parts.push(obj.asString());
      }
      return;
    }
    if (obj instanceof PDFName) {
      parts.push(obj.decodeText());
      return;
    }
    if (obj instanceof PDFRawStream) {
      visit(obj.dict, seen);
      try {
        const decoded = obj.dict.get(PDFName.of('Filter'))
          ? decodePDFRawStream(obj).decode()
          : obj.contents;
        parts.push(Buffer.from(decoded).toString('utf8'));
        parts.push(Buffer.from(decoded).toString('latin1'));
      } catch {
        parts.push(Buffer.from(obj.contents).toString('latin1'));
      }
      return;
    }
    if (obj instanceof PDFDict) {
      for (const [k, v] of obj.entries()) {
        visit(k, seen);
        visit(v, seen);
      }
      return;
    }
    if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) {
        visit(obj.get(i), seen);
      }
    }
  };

  const seen = new Set<unknown>();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    visit(obj, seen);
  }
  return parts.join('\n');
}

function createSession(
  fileData: Uint8Array,
  pageCount: number,
  overrides: Partial<DocumentSession> = {}
): DocumentSession {
  return {
    id: 'sel-synthetic-doc',
    name: 'synthetic-selection.pdf',
    fileData,
    pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => ({
      pageIndex: i,
      pageNumber: i + 1,
      width: 500,
      height: 400,
      originalWidth: 500,
      originalHeight: 400,
      rotation: 0,
    })),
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

/**
 * Builds a 3-page synthetic PDF with:
 * - Page 0 (to be omitted): secret text, standalone secret field, secret child
 *   field under shared parent, shared radio widget (/SecretOpt), shared text
 *   widget, and an omitted native sticky note.
 * - Page 1 (selected -> page 0): visible text, kept field, kept child field
 *   under shared parent, shared radio widget (/KeepOpt), shared text widget,
 *   explicit & named links to omitted page 0 and kept page 2, and a Hide action
 *   targeting the omitted field.
 * - Page 2 (selected -> page 1): visible text, kept field.
 */
async function createRichThreePagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p0 = doc.addPage([500, 400]);
  const p1 = doc.addPage([500, 400]);
  const p2 = doc.addPage([500, 400]);

  p0.drawText('SECRET_OMITTED_PAGE_TEXT_000', { x: 40, y: 340, size: 16, font });
  p1.drawText('VISIBLE_KEEP_PAGE_1', { x: 40, y: 340, size: 16, font });
  p2.drawText('VISIBLE_KEEP_PAGE_2', { x: 40, y: 340, size: 16, font });

  const form = doc.getForm();

  // Standalone omitted field on page 0
  const omittedField = form.createTextField('omitted_only_field');
  omittedField.setText('SECRET_OMITTED_FIELD_VAL');
  omittedField.addToPage(p0, { x: 40, y: 260, width: 180, height: 26 });

  // Standalone included fields on pages 1 and 2
  const keepField1 = form.createTextField('keep_field_p1');
  keepField1.setText('KEEP_P1_VAL');
  keepField1.addToPage(p1, { x: 40, y: 260, width: 180, height: 26 });

  const keepField2 = form.createTextField('keep_field_p2');
  keepField2.setText('KEEP_P2_VAL');
  keepField2.addToPage(p2, { x: 40, y: 260, width: 180, height: 26 });

  // Shared multi-page text field (widgets on BOTH omitted page 0 and kept page 1)
  const sharedText = form.createTextField('shared_text');
  sharedText.setText('SHARED_TEXT_VAL');
  sharedText.addToPage(p0, { x: 40, y: 210, width: 160, height: 24 });
  sharedText.addToPage(p1, { x: 40, y: 210, width: 160, height: 24 });

  // Shared multi-page radio group with /Opt, /V, and /DV pointing to omitted page 0 option
  const sharedRadio = form.createRadioGroup('shared_radio');
  sharedRadio.addOptionToPage('SecretOpt', p0, { x: 40, y: 160, width: 20, height: 20 });
  sharedRadio.addOptionToPage('KeepOpt', p1, { x: 40, y: 160, width: 20, height: 20 });
  sharedRadio.select('SecretOpt');
  sharedRadio.acroField.dict.set(
    PDFName.of('Opt'),
    doc.context.obj([PDFString.of('SecretOptLabel'), PDFString.of('KeepOptLabel')])
  );
  sharedRadio.acroField.dict.set(PDFName.of('DV'), PDFName.of('SecretOpt'));

  // Parent field with one omitted child (page 0) and one kept child (page 1)
  const omittedChildRef = doc.context.nextRef();
  const keepChildRef = doc.context.nextRef();
  const parentGroupRef = doc.context.nextRef();

  doc.context.assign(
    omittedChildRef,
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Tx',
      T: PDFString.of('omitted_child'),
      V: PDFString.of('SECRET_CHILD_VAL'),
      Rect: [260, 260, 420, 286],
      P: p0.ref,
      Parent: parentGroupRef,
    })
  );
  doc.context.assign(
    keepChildRef,
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Tx',
      T: PDFString.of('keep_child'),
      V: PDFString.of('KEEP_CHILD_VAL'),
      Rect: [260, 260, 420, 286],
      P: p1.ref,
      Parent: parentGroupRef,
    })
  );
  doc.context.assign(
    parentGroupRef,
    doc.context.obj({
      T: PDFString.of('shared_group'),
      Kids: [omittedChildRef, keepChildRef],
    })
  );
  form.acroForm.dict.lookup(PDFName.of('Fields'), PDFArray).push(parentGroupRef);
  p0.node.addAnnot(omittedChildRef);
  p1.node.addAnnot(keepChildRef);

  // Named destinations in /Catalog /Names /Dests (one to omitted page 0, one to kept page 2)
  const destsTree = doc.context.obj({
    Names: [
      PDFString.of('dest_to_keep_p2'),
      [p2.ref, PDFName.of('XYZ'), 0, 380, null],
      PDFString.of('dest_to_secret_p0'),
      [p0.ref, PDFName.of('XYZ'), 0, 380, null],
    ],
  });
  doc.catalog.set(
    PDFName.of('Names'),
    doc.context.register(doc.context.obj({ Dests: doc.context.register(destsTree) }))
  );

  // Links on kept page 1:
  // 1) Explicit /Dest -> omitted page 0 (must be dropped)
  p1.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [20, 100, 120, 120],
        Dest: [p0.ref, PDFName.of('Fit')],
      })
    )
  );
  // 2) Explicit /A /GoTo -> kept page 2 (must remap to new page 1)
  p1.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [130, 100, 230, 120],
        A: { S: 'GoTo', D: [p2.ref, PDFName.of('XYZ'), 0, 350, null] },
      })
    )
  );
  // 3) Named /Dest -> omitted page 0 (must be dropped)
  p1.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [240, 100, 340, 120],
        Dest: PDFString.of('dest_to_secret_p0'),
      })
    )
  );
  // 4) Named /A /GoTo -> kept page 2 (must resolve & remap to new page 1 without copying /Names)
  p1.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [350, 100, 450, 120],
        A: { S: 'GoTo', D: PDFString.of('dest_to_keep_p2') },
      })
    )
  );
  // 5) /A /Hide targeting omitted field (must be dropped)
  p1.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [20, 60, 120, 80],
        A: { S: 'Hide', T: PDFString.of('omitted_only_field'), H: true },
      })
    )
  );

  // Omitted native sticky note on page 0
  p0.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [300, 100, 330, 130],
        Contents: encodePdfText('SECRET_OMITTED_NOTE'),
        VEditorNative: PDFNumber.of(1),
        VEditorData: encodePdfText(
          JSON.stringify({ id: 'omitted-note-1', pageIndex: 0, type: 'sticky-note', text: 'SECRET_OMITTED_NOTE' })
        ),
      })
    )
  );

  return await doc.save({ useObjectStreams: false });
}

describe('Selected-page privacy, partial AcroForms, link remapping, flatten, and large-note streams', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const veditorLinkToOmitted: LinkAnnotation = {
    id: 'ved-link-to-omitted',
    pageIndex: 1,
    layerId: 'default',
    type: 'link',
    box: { x: 20, y: 20, width: 80, height: 24 },
    label: 'Jump to page 0',
    fontSize: 12,
    targetType: 'page',
    targetPageIndex: 0,
    style: 'subtle',
    color: '#2563eb',
    opacity: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };

  const veditorLinkToKept: LinkAnnotation = {
    id: 'ved-link-to-kept',
    pageIndex: 1,
    layerId: 'default',
    type: 'link',
    box: { x: 120, y: 20, width: 80, height: 24 },
    label: 'Jump to page 2',
    fontSize: 12,
    targetType: 'page',
    targetPageIndex: 2,
    targetOffsetYRatio: 0.25,
    style: 'subtle',
    color: '#2563eb',
    opacity: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };

  const forbiddenSecrets = [
    'SECRET_OMITTED_PAGE_TEXT_000',
    'SECRET_OMITTED_FIELD_VAL',
    'omitted_only_field',
    'SECRET_CHILD_VAL',
    'omitted_child',
    'SecretOpt',
    'SecretOptLabel',
    'SECRET_OMITTED_BOOKMARK',
    'SECRET_OMITTED_NOTE',
    'dest_to_secret_p0',
  ];

  async function verifySelectedCopy(outBytes: Uint8Array): Promise<void> {
    // 1. Structural validity
    const qpdf = runQpdfCheck(outBytes);
    expect(qpdf.status).toBe(0);
    expect(qpdf.stderr).toBe('');

    // 2. Visible text intact on selected pages, omitted page text absent
    const poppler = runPdftotext(outBytes);
    expect(poppler.status).toBe(0);
    expect(poppler.stderr).toBe('');
    expect(poppler.stdout).toContain('VISIBLE_KEEP_PAGE_1');
    expect(poppler.stdout).toContain('VISIBLE_KEEP_PAGE_2');
    expect(poppler.stdout).not.toContain('SECRET_OMITTED_PAGE_TEXT_000');

    // 3. Exhaustive leak check across raw bytes, decoded streams, and decoded strings
    const searchable = await collectAllSearchablePdfText(outBytes);
    for (const secret of forbiddenSecrets) {
      expect(searchable).not.toContain(secret);
    }

    // 4. Page count, partial AcroForm, and radio pruning
    const reopened = await PDFDocument.load(outBytes);
    expect(reopened.getPageCount()).toBe(2);
    expect(reopened.catalog.has(PDFName.of('Names'))).toBe(false);
    expect(reopened.catalog.has(PDFName.of('Dests'))).toBe(false);

    const form = reopened.getForm();
    const fieldNames = new Set(form.getFields().map((f) => f.getName()));
    expect(fieldNames.has('keep_field_p1')).toBe(true);
    expect(fieldNames.has('keep_field_p2')).toBe(true);
    expect(fieldNames.has('shared_text')).toBe(true);
    expect(fieldNames.has('shared_radio')).toBe(true);
    expect(fieldNames.has('shared_group.keep_child')).toBe(true);
    expect(fieldNames.has('omitted_only_field')).toBe(false);
    expect(fieldNames.has('shared_group.omitted_child')).toBe(false);

    expect(form.getTextField('keep_field_p1').getText()).toBe('KEEP_P1_VAL');
    expect(form.getTextField('keep_field_p2').getText()).toBe('KEEP_P2_VAL');
    expect(form.getTextField('shared_text').getText()).toBe('SHARED_TEXT_VAL');
    expect(form.getTextField('shared_text').acroField.getWidgets()).toHaveLength(1);

    const radio = form.getRadioGroup('shared_radio');
    expect(radio.acroField.getWidgets()).toHaveLength(1);
    expect(radio.getSelected()).toBeUndefined();
    expect(radio.acroField.dict.get(PDFName.of('DV'))).toBe(PDFName.of('Off'));

    // 5. Internal links on new page 0: all surviving links must target new page 1
    const newPage0 = reopened.getPage(0);
    const newPage1Ref = reopened.getPage(1).ref;
    const annots = newPage0.node.Annots();
    expect(annots).toBeInstanceOf(PDFArray);

    const linkTargetRefs: PDFRef[] = [];
    for (let i = 0; i < annots!.size(); i++) {
      const d = reopened.context.lookup(annots!.get(i));
      if (!(d instanceof PDFDict)) continue;
      if (d.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText() !== 'Link') continue;
      const dest = reopened.context.lookup(d.get(PDFName.of('Dest')));
      const act = reopened.context.lookup(d.get(PDFName.of('A')));
      if (dest instanceof PDFArray) {
        const ref = dest.get(0);
        expect(ref).toBeInstanceOf(PDFRef);
        linkTargetRefs.push(ref as PDFRef);
      } else if (act instanceof PDFDict) {
        expect(act.lookupMaybe(PDFName.of('S'), PDFName)?.decodeText()).toBe('GoTo');
        const goToDest = reopened.context.lookup(act.get(PDFName.of('D')));
        expect(goToDest).toBeInstanceOf(PDFArray);
        const ref = (goToDest as PDFArray).get(0);
        expect(ref).toBeInstanceOf(PDFRef);
        linkTargetRefs.push(ref as PDFRef);
      } else {
        throw new Error('Unexpected link annotation without valid Dest or GoTo action');
      }
    }
    // 2 native kept links (explicit GoTo + resolved named GoTo) + 1 Veditor kept link = 3
    expect(linkTargetRefs).toHaveLength(3);
    for (const ref of linkTargetRefs) {
      expect(ref).toBe(newPage1Ref);
    }

    // 6. VEditorState remapping & filtering
    const state = parseVEditorStateFromCatalog(reopened.catalog, reopened.context);
    expect(state.userBookmarks).toHaveLength(1);
    expect(state.userBookmarks[0].title).toBe('KEEP_BOOKMARK_P1');
    expect(state.userBookmarks[0].pageIndex).toBe(0);

    const stateLinks = state.compositeAnnotations
      .filter((c) => c.annotation.type === 'link')
      .map((c) => c.annotation as LinkAnnotation);
    expect(stateLinks).toHaveLength(1);
    expect(stateLinks[0].id).toBe('ved-link-to-kept');
    expect(stateLinks[0].pageIndex).toBe(0);
    expect(stateLinks[0].targetPageIndex).toBe(1);

    expect(state.formValues['omitted_only_field']).toBeUndefined();
    expect(state.formValues['shared_group.omitted_child']).toBeUndefined();
    expect(state.formValues['shared_radio']).toBeUndefined();
    expect(state.formValues['keep_field_p1']).toBe('KEEP_P1_VAL');
  }

  it.each(['local', 'worker'] as const)(
    'does not leak omitted page content, named links, or shared form data (%s export) and survives resave',
    async (mode) => {
      const baseBytes = await createRichThreePagePdf();
      const userBookmarks = [
        { id: 'bm-0', title: 'SECRET_OMITTED_BOOKMARK', pageIndex: 0, createdAt: 1000 },
        { id: 'bm-1', title: 'KEEP_BOOKMARK_P1', pageIndex: 1, createdAt: 1000 },
      ];
      const formValues: Record<string, string | boolean> = {
        omitted_only_field: 'SECRET_OMITTED_FIELD_VAL',
        'shared_group.omitted_child': 'SECRET_CHILD_VAL',
        shared_radio: 'SecretOptLabel',
        keep_field_p1: 'KEEP_P1_VAL',
        keep_field_p2: 'KEEP_P2_VAL',
      };
      const annotations: Record<number, Annotation[]> = {
        1: [veditorLinkToOmitted, veditorLinkToKept],
      };

      let selectedBytes: Uint8Array;
      if (mode === 'local') {
        const exporter = new PDFExporter();
        const session = createSession(baseBytes, 3, {
          annotations,
          userBookmarks,
          formValues,
        });
        selectedBytes = await exporter.exportPDF({
          document: session,
          flatten: false,
          dpi: 150,
          pageIndices: [1, 2],
        });
      } else {
        const resp = await runWorkerDirectly({
          fileBytes: baseBytes,
          annotations,
          userBookmarks,
          formValues,
          importedAnnotationIds: [],
          userRotations: {},
          options: {
            flatten: false,
            dpi: 150,
            bakePageRotations: true,
            embedCompositeAnnotations: true,
            isTintExport: false,
            pageIndices: [1, 2],
          },
        });
        expect(resp.type).toBe('done');
        if (resp.type !== 'done') return;
        selectedBytes = resp.bytes;
      }

      await verifySelectedCopy(selectedBytes);

      // Re-save the editable selected-page PDF with updated form values
      const loadedSelected = await PDFDocument.load(selectedBytes);
      const parsedState = parseVEditorStateFromCatalog(loadedSelected.catalog, loadedSelected.context);
      const resavedAnnotations: Record<number, Annotation[]> = {};
      for (const item of parsedState.compositeAnnotations) {
        resavedAnnotations[item.pageIndex] = [...(resavedAnnotations[item.pageIndex] ?? []), item.annotation];
      }
      const nextFormValues: Record<string, string | boolean> = {
        ...parsedState.formValues,
        keep_field_p1: 'EDITED_AFTER_RESAVE',
        shared_radio: 'KeepOptLabel',
      };

      let resavedBytes: Uint8Array;
      if (mode === 'local') {
        const exporter = new PDFExporter();
        const session2 = createSession(selectedBytes, 2, {
          annotations: resavedAnnotations,
          userBookmarks: parsedState.userBookmarks,
          formValues: nextFormValues,
          importedAnnotationIds: parsedState.compositeAnnotations.map((c) => c.annotation.id),
        });
        resavedBytes = await exporter.exportPDF({
          document: session2,
          flatten: false,
          dpi: 150,
        });
      } else {
        const resp2 = await runWorkerDirectly({
          fileBytes: selectedBytes,
          annotations: resavedAnnotations,
          userBookmarks: parsedState.userBookmarks,
          formValues: nextFormValues,
          importedAnnotationIds: parsedState.compositeAnnotations.map((c) => c.annotation.id),
          userRotations: {},
          options: {
            flatten: false,
            dpi: 150,
            bakePageRotations: true,
            embedCompositeAnnotations: true,
            isTintExport: false,
          },
        });
        expect(resp2.type).toBe('done');
        if (resp2.type !== 'done') return;
        resavedBytes = resp2.bytes;
      }

      expect(runQpdfCheck(resavedBytes).status).toBe(0);
      const poppler2 = runPdftotext(resavedBytes);
      expect(poppler2.stderr).toBe('');
      expect(poppler2.stdout).toContain('VISIBLE_KEEP_PAGE_1');
      expect(poppler2.stdout).toContain('VISIBLE_KEEP_PAGE_2');
      expect(poppler2.stdout).toContain('EDITED_AFTER_RESAVE');

      const reopened2 = await PDFDocument.load(resavedBytes);
      const form2 = reopened2.getForm();
      expect(form2.getTextField('keep_field_p1').getText()).toBe('EDITED_AFTER_RESAVE');
      expect(form2.getTextField('keep_field_p2').getText()).toBe('KEEP_P2_VAL');
      expect(form2.getRadioGroup('shared_radio').getSelected()).toBe('KeepOptLabel');

      // Internal link remains remapped to page 1 without duplication
      const state2 = parseVEditorStateFromCatalog(reopened2.catalog, reopened2.context);
      const links2 = state2.compositeAnnotations.filter((c) => c.annotation.type === 'link');
      expect(links2).toHaveLength(1);
      expect((links2[0].annotation as LinkAnnotation).targetPageIndex).toBe(1);
    }
  );

  it('purges orphan deleted note data on full resave and removes AcroForm/VEditorState on Flatten', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p0 = doc.addPage([500, 400]);
    const p1 = doc.addPage([500, 400]);
    p0.drawText('PAGE_ZERO_BASE', { x: 40, y: 340, size: 14, font });
    p1.drawText('PAGE_ONE_BASE', { x: 40, y: 340, size: 14, font });

    const form = doc.getForm();
    const f = form.createTextField('flatten_field');
    f.setText('BEFORE_FLATTEN');
    f.addToPage(p0, { x: 40, y: 260, width: 180, height: 26 });

    // Save a real native Veditor sticky note first so it exists in the PDF
    const orphanNote: StickyNoteAnnotation = {
      id: 'orphan-note-id',
      pageIndex: 0,
      layerId: 'default',
      type: 'sticky-note',
      box: { x: 40, y: 120, width: 180, height: 120 },
      text: 'ORPHAN_DELETED_NOTE_SECRET',
      color: '#fef08a',
      textColor: '#1e293b',
      fontSize: 12,
      fontFamily: 'sans-serif',
      textAlign: 'left',
      author: 'Test',
      strokes: [],
      collapsed: false,
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const initialBytes = await doc.save({ useObjectStreams: false });
    const exporter = new PDFExporter();
    const baseBytes = await exporter.exportPDF({
      document: createSession(initialBytes, 2, {
        annotations: { 0: [orphanNote] },
      }),
      flatten: false,
      dpi: 150,
    });
    expect(await collectAllSearchablePdfText(baseBytes)).toContain('ORPHAN_DELETED_NOTE_SECRET');

    // Case A: Full editable resave after deleting the note -> orphan indirect object must be GC'd
    const resavedAfterDelete = await exporter.exportPDF({
      document: createSession(baseBytes, 2, {
        annotations: {},
        importedAnnotationIds: ['orphan-note-id'],
        formValues: { flatten_field: 'AFTER_DELETE_VAL' },
      }),
      flatten: false,
      dpi: 150,
    });
    expect(runQpdfCheck(resavedAfterDelete).status).toBe(0);
    const searchableEditable = await collectAllSearchablePdfText(resavedAfterDelete);
    expect(searchableEditable).not.toContain('ORPHAN_DELETED_NOTE_SECRET');
    expect(searchableEditable).toContain('AFTER_DELETE_VAL');

    // Case B: Flattened selected-page export -> AcroForm & VEditorState removed, zero orphan/omitted data
    const flattenedSelected = await exporter.exportPDF({
      document: createSession(baseBytes, 2, {
        annotations: {},
        importedAnnotationIds: ['orphan-note-id'],
        formValues: { flatten_field: 'FLATTENED_VISIBLE_VAL' },
      }),
      flatten: true,
      dpi: 150,
      pageIndices: [0],
    });
    expect(runQpdfCheck(flattenedSelected).status).toBe(0);
    const popplerFlat = runPdftotext(flattenedSelected);
    expect(popplerFlat.stderr).toBe('');
    expect(popplerFlat.stdout).toContain('PAGE_ZERO_BASE');
    expect(popplerFlat.stdout).toContain('FLATTENED_VISIBLE_VAL');
    expect(popplerFlat.stdout).not.toContain('PAGE_ONE_BASE');

    const flatDoc = await PDFDocument.load(flattenedSelected);
    expect(flatDoc.getPageCount()).toBe(1);
    expect(flatDoc.catalog.has(PDFName.of('AcroForm'))).toBe(false);
    expect(flatDoc.catalog.has(PDFName.of('VEditorState'))).toBe(false);
    expect(flatDoc.getPage(0).node.Annots()).toBeUndefined();

    const searchableFlat = await collectAllSearchablePdfText(flattenedSelected);
    expect(searchableFlat).not.toContain('ORPHAN_DELETED_NOTE_SECRET');
    expect(searchableFlat).not.toContain('PAGE_ONE_BASE');
  });

  it.each(['local', 'worker'] as const)(
    'retains indirect compressed VEditorData streams and VEditorChunks on large notes and remaps embedded link targets (%s)',
    async (mode) => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const p0 = doc.addPage([500, 400]);
      const p1 = doc.addPage([500, 400]);
      const p2 = doc.addPage([500, 400]);
      p0.drawText('OMITTED_LARGE_NOTE_SECRET', { x: 40, y: 340, size: 14, font });
      p1.drawText('KEPT_LARGE_NOTE_PAGE_1', { x: 40, y: 340, size: 14, font });
      p2.drawText('KEPT_LARGE_NOTE_PAGE_2', { x: 40, y: 340, size: 14, font });

      // Construct a large sticky note (> 256 KiB JSON) so encodeStoredAnnotationModel
      // writes an indirect FlateDecode VEditorData stream + VEditorChunks + VEditorChunkAPs.
      const largeStrokes = Array.from({ length: 12 }, (_, sIdx) => ({
        id: `stroke-${sIdx}`,
        color: '#1e293b',
        strokeWidth: 2,
        points: Array.from({ length: 850 }, (_, pIdx) => ({
          x: 10 + (pIdx % 100) + sIdx * 0.1,
          y: 10 + Math.floor(pIdx / 100) * 5,
          pressure: 0.5,
        })),
      }));

      const largeStickyModel: Record<string, unknown> = {
        id: 'large-chunked-note-1',
        pageIndex: 1,
        layerId: 'default',
        type: 'sticky-note',
        box: { x: 30, y: 40, width: 220, height: 180 },
        text: 'Large handwritten note on page 1',
        color: '#fef08a',
        textColor: '#1e293b',
        fontSize: 12,
        strokes: largeStrokes,
        items: [
          {
            id: 'embedded-link-omitted',
            pageIndex: 1,
            layerId: 'default',
            type: 'link',
            box: { x: 10, y: 10, width: 40, height: 16 },
            targetType: 'page',
            targetPageIndex: 0,
            style: 'subtle',
            color: '#2563eb',
            opacity: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: 'embedded-link-kept',
            pageIndex: 1,
            layerId: 'default',
            type: 'link',
            box: { x: 60, y: 10, width: 40, height: 16 },
            targetType: 'page',
            targetPageIndex: 2,
            style: 'subtle',
            color: '#2563eb',
            opacity: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        collapsed: false,
        opacity: 1,
        createdAt: 1000,
        updatedAt: 1000,
      };

      const chunkedDict = doc.context.obj({
        Type: 'Annot',
        Subtype: 'FreeText',
        Rect: [30, 180, 250, 360],
        VEditorNative: PDFNumber.of(1),
        VEditorId: PDFString.of('large-chunked-note-1'),
      }) as PDFDict;
      const chunkEncodeRes = encodeStoredAnnotationModel(doc.context, chunkedDict, largeStickyModel, undefined, {
        deferBaseWrite: true,
      });
      expect(chunkEncodeRes.format).toBe('sticky-chunked');
      expect(chunkEncodeRes.chunkPlans && chunkEncodeRes.chunkPlans.length).toBeGreaterThan(1);

      const apEntries = chunkEncodeRes.chunkPlans!.map((plan, idx) => {
        const xobj = doc.context.flateStream(`q 0 0 0 RG 1 w ${idx} 0 m ${idx + 5} 5 l S Q\n`, {
          Type: 'XObject',
          Subtype: 'Form',
          FormType: 1,
          BBox: [0, 0, 220, 180],
        });
        return { hash: `ap-${plan.hash}`, ref: doc.context.register(xobj) };
      });
      chunkEncodeRes.finalizeChunkManifest!(apEntries);
      p1.node.addAnnot(doc.context.register(chunkedDict));

      // Also add a large compact-model annotation (non-chunked indirect VEditorData stream)
      const compactModel: Record<string, unknown> = {
        id: 'large-compact-note-2',
        pageIndex: 1,
        layerId: 'default',
        type: 'sticky-note',
        box: { x: 270, y: 40, width: 180, height: 120 },
        text: 'X'.repeat(270 * 1024),
        color: '#dbeafe',
        textColor: '#1e293b',
        fontSize: 12,
        strokes: [],
        items: [
          {
            id: 'compact-link-omitted',
            pageIndex: 1,
            layerId: 'default',
            type: 'link',
            box: { x: 5, y: 5, width: 30, height: 12 },
            targetType: 'page',
            targetPageIndex: 0,
            style: 'subtle',
            color: '#2563eb',
            opacity: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: 'compact-link-kept',
            pageIndex: 1,
            layerId: 'default',
            type: 'link',
            box: { x: 40, y: 5, width: 30, height: 12 },
            targetType: 'page',
            targetPageIndex: 2,
            style: 'subtle',
            color: '#2563eb',
            opacity: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        collapsed: false,
        opacity: 1,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const compactDict = doc.context.obj({
        Type: 'Annot',
        Subtype: 'FreeText',
        Rect: [270, 240, 450, 360],
        VEditorNative: PDFNumber.of(1),
        VEditorId: PDFString.of('large-compact-note-2'),
      }) as PDFDict;
      const compactEncodeRes = encodeStoredAnnotationModel(doc.context, compactDict, compactModel);
      expect(compactEncodeRes.format).toBe('compact-model');
      p1.node.addAnnot(doc.context.register(compactDict));

      const baseBytes = await doc.save({ useObjectStreams: false });

      // Export selected pages [1, 2] without touching the two pre-existing native annotations
      let outBytes: Uint8Array;
      if (mode === 'local') {
        const exporter = new PDFExporter();
        outBytes = await exporter.exportPDF({
          document: createSession(baseBytes, 3),
          flatten: false,
          dpi: 150,
          pageIndices: [1, 2],
        });
      } else {
        const resp = await runWorkerDirectly({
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
            isTintExport: false,
            pageIndices: [1, 2],
          },
        });
        expect(resp.type).toBe('done');
        if (resp.type !== 'done') return;
        outBytes = resp.bytes;
      }

      const qpdf = runQpdfCheck(outBytes);
      expect(qpdf.status).toBe(0);
      expect(qpdf.stderr).toBe('');

      const searchable = await collectAllSearchablePdfText(outBytes);
      expect(searchable).not.toContain('OMITTED_LARGE_NOTE_SECRET');
      expect(searchable).not.toContain('embedded-link-omitted');
      expect(searchable).not.toContain('compact-link-omitted');

      const reopened = await PDFDocument.load(outBytes);
      expect(reopened.getPageCount()).toBe(2);
      const annots = reopened.getPage(0).node.Annots();
      expect(annots).toBeInstanceOf(PDFArray);
      expect(annots!.size()).toBe(2);

      const byId = new Map<string, PDFDict>();
      for (let i = 0; i < annots!.size(); i++) {
        const d = reopened.context.lookup(annots!.get(i));
        expect(d).toBeInstanceOf(PDFDict);
        const id = (d as PDFDict).lookupMaybe(PDFName.of('VEditorId'), PDFString)?.decodeText();
        if (id) byId.set(id, d as PDFDict);
      }

      // 1. Verify chunked sticky note stream, VEditorChunks, VEditorChunkAPs, strokes, and remapped items
      const outChunked = byId.get('large-chunked-note-1')!;
      expect(outChunked).toBeDefined();
      expect(outChunked.get(PDFName.of('VEditorData'))).toBeInstanceOf(PDFRef);
      expect(reopened.context.lookup(outChunked.get(PDFName.of('VEditorData')))).toBeInstanceOf(PDFRawStream);

      const outChunksArr = reopened.context.lookup(outChunked.get(PDFName.of('VEditorChunks')));
      expect(outChunksArr).toBeInstanceOf(PDFArray);
      expect((outChunksArr as PDFArray).size()).toBe(chunkEncodeRes.chunkPlans!.length);
      for (let i = 0; i < (outChunksArr as PDFArray).size(); i++) {
        const ref = (outChunksArr as PDFArray).get(i);
        expect(ref).toBeInstanceOf(PDFRef);
        expect(reopened.context.lookup(ref)).toBeInstanceOf(PDFRawStream);
      }

      const outApArr = reopened.context.lookup(outChunked.get(PDFName.of('VEditorChunkAPs')));
      expect(outApArr).toBeInstanceOf(PDFArray);
      expect((outApArr as PDFArray).size()).toBe(chunkEncodeRes.chunkPlans!.length);

      const decodedChunked = decodeStoredAnnotationModel(outChunked);
      expect(decodedChunked.format).toBe('sticky-chunked');
      const decodedSticky = decodedChunked.data as StickyNoteAnnotation;
      expect(decodedSticky.pageIndex).toBe(0);
      expect(decodedSticky.strokes).toHaveLength(12);
      expect(decodedSticky.strokes[0].points).toHaveLength(850);
      expect(decodedSticky.items).toHaveLength(1);
      expect((decodedSticky.items![0] as LinkAnnotation).id).toBe('embedded-link-kept');
      expect((decodedSticky.items![0] as LinkAnnotation).pageIndex).toBe(0);
      expect((decodedSticky.items![0] as LinkAnnotation).targetPageIndex).toBe(1);

      // 2. Verify compact-model stream and remapped items
      const outCompact = byId.get('large-compact-note-2')!;
      expect(outCompact).toBeDefined();
      expect(outCompact.get(PDFName.of('VEditorData'))).toBeInstanceOf(PDFRef);
      expect(reopened.context.lookup(outCompact.get(PDFName.of('VEditorData')))).toBeInstanceOf(PDFRawStream);

      const decodedCompact = decodeStoredAnnotationModel(outCompact);
      expect(decodedCompact.format).toBe('compact-model');
      const decodedCompactNote = decodedCompact.data as StickyNoteAnnotation;
      expect(decodedCompactNote.pageIndex).toBe(0);
      expect(decodedCompactNote.text.length).toBe(270 * 1024);
      expect(decodedCompactNote.items).toHaveLength(1);
      expect((decodedCompactNote.items![0] as LinkAnnotation).id).toBe('compact-link-kept');
      expect((decodedCompactNote.items![0] as LinkAnnotation).pageIndex).toBe(0);
      expect((decodedCompactNote.items![0] as LinkAnnotation).targetPageIndex).toBe(1);
    }
  );
});
