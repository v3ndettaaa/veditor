import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import type { DocumentSession, PenAnnotation } from '../src/core/types';
import type { SaveAsOptions } from '../src/ui/components/save-as-dialog';

interface MockPageConfig {
  width: number;
  height: number;
  rotate: number;
  renderDelayMs?: number;
  onBeforeRender?: () => void | Promise<void>;
  failRender?: boolean;
}

const mocks = vi.hoisted(() => ({
  pagesByDocKey: new Map<string, MockPageConfig[]>(),
  nextDocKey: 'default',
  viewportCalls: [] as Array<{ docKey: string; pageIndex: number; scale: number; rotation: number }>,
  renderCalls: [] as Array<{ docKey: string; pageIndex: number; width: number; height: number; rotation: number }>,
  dialogSubmitOptions: null as SaveAsOptions | null,
  toasts: [] as Array<{ message: string; type?: string }>
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  AnnotationMode: { ENABLE: 1 },
  getDocument: () => {
    const docKey = mocks.nextDocKey;
    const configs = mocks.pagesByDocKey.get(docKey) ?? [{ width: 400, height: 600, rotate: 0 }];
    const pdfDocProxy = {
      numPages: configs.length,
      getPage: async (pageNum: number) => {
        const pageIndex = pageNum - 1;
        const cfg = configs[pageIndex];
        if (!cfg) throw new Error(`Missing page ${pageNum}`);
        return {
          rotate: cfg.rotate,
          getViewport: ({ scale = 1, rotation }: { scale?: number; rotation?: number } = {}) => {
            const resolvedRot = rotation === undefined
              ? (((cfg.rotate % 360) + 360) % 360)
              : (((rotation % 360) + 360) % 360);
            mocks.viewportCalls.push({ docKey, pageIndex, scale, rotation: resolvedRot });
            const swapped = resolvedRot === 90 || resolvedRot === 270;
            return {
              width: (swapped ? cfg.height : cfg.width) * scale,
              height: (swapped ? cfg.width : cfg.height) * scale,
              rotation: resolvedRot
            };
          },
          getAnnotations: async () => [],
          render: ({ viewport }: { viewport: { width: number; height: number; rotation: number } }) => {
            const promise = (async () => {
              if (cfg.onBeforeRender) await cfg.onBeforeRender();
              if (cfg.renderDelayMs) {
                await new Promise((r) => setTimeout(r, cfg.renderDelayMs));
              }
              mocks.renderCalls.push({
                docKey,
                pageIndex,
                width: Math.floor(viewport.width),
                height: Math.floor(viewport.height),
                rotation: viewport.rotation
              });
              if (cfg.failRender) {
                throw new Error('Simulated PDF.js render failure');
              }
            })();
            return { promise };
          },
          cleanup: vi.fn()
        };
      },
      getOutline: async () => []
    };
    return {
      promise: Promise.resolve(pdfDocProxy),
      destroy: async () => {}
    };
  }
}));

vi.mock('../src/ui/components/save-as-dialog', () => ({
  openSaveAsDialog: (opts: { onSubmit: (result: SaveAsOptions) => Promise<void> | void; onClose?: () => void }) => {
    if (mocks.dialogSubmitOptions) {
      void opts.onSubmit(mocks.dialogSubmitOptions);
    } else {
      opts.onClose?.();
    }
  }
}));

vi.mock('../src/ui/components/toast', () => ({
  showToast: (message: string, type?: string) => {
    mocks.toasts.push({ message, type });
  }
}));

import { PDFEngine, pdfEngine } from '../src/core/pdf-engine';
import { store } from '../src/core/store';
import { annotationEngine } from '../src/annotations/engine';
import {
  ImageExporter,
  imageExporter,
  MAX_IMAGE_EXPORT_DIMENSION,
  MAX_IMAGE_EXPORT_PIXELS,
  resolveImageExportScale
} from '../src/io/export-image';
import { pdfExporter } from '../src/io/export-pdf';
import { saveActiveDocumentAs } from '../src/io/save';
import {
  buildZipArchive,
  buildZipBlob,
  crc32,
  decryptZipCryptoEntry,
  ZipBlobBuilder
} from '../src/io/zip';

interface ParsedZipEntry {
  name: string;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  payload: Uint8Array;
}

function parseZipEntries(bytes: Uint8Array): { entries: ParsedZipEntry[]; eocdCount: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = bytes.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const eocdCount = view.getUint16(eocdOffset + 8, true);
  expect(view.getUint16(eocdOffset + 10, true)).toBe(eocdCount);

  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  expect(centralOffset + centralSize).toBe(eocdOffset);

  const entries: ParsedZipEntry[] = [];
  const decoder = new TextDecoder();
  let cPos = centralOffset;
  for (let i = 0; i < eocdCount; i++) {
    expect(view.getUint32(cPos, true)).toBe(0x02014b50);
    const flags = view.getUint16(cPos + 8, true);
    const crc = view.getUint32(cPos + 16, true);
    const compressedSize = view.getUint32(cPos + 20, true);
    const uncompressedSize = view.getUint32(cPos + 24, true);
    const nameLen = view.getUint16(cPos + 28, true);
    const extraLen = view.getUint16(cPos + 30, true);
    const commentLen = view.getUint16(cPos + 32, true);
    const localOffset = view.getUint32(cPos + 42, true);
    const name = decoder.decode(bytes.subarray(cPos + 46, cPos + 46 + nameLen));

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    expect(view.getUint32(localOffset + 14, true)).toBe(crc);
    expect(view.getUint32(localOffset + 18, true)).toBe(compressedSize);
    expect(view.getUint32(localOffset + 22, true)).toBe(uncompressedSize);

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = bytes.slice(dataStart, dataStart + compressedSize);
    entries.push({ name, flags, crc, compressedSize, uncompressedSize, payload });
    cPos += 46 + nameLen + extraLen + commentLen;
  }

  return { entries, eocdCount };
}

function createFakeCanvas(options?: {
  contextLost?: boolean;
  noContext?: boolean;
  failToBlob?: boolean;
  jpegPayload?: Uint8Array;
  onRotate?: (radians: number) => void;
}) {
  const canvas: any = {
    width: 0,
    height: 0,
    dataset: {},
    style: {},
    _rotations: [] as number[],
    getContext: () => {
      if (options?.noContext) return null;
      return {
        fillStyle: '#ffffff',
        filter: 'none',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        imageSmoothingEnabled: true,
        isContextLost: () => Boolean(options?.contextLost),
        fillRect: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        scale: vi.fn(),
        translate: vi.fn(),
        rotate: vi.fn((rad: number) => {
          canvas._rotations.push(rad);
          options?.onRotate?.(rad);
        }),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        fill: vi.fn(),
        fillText: vi.fn(),
        strokeRect: vi.fn(),
        measureText: () => ({ width: 20 })
      };
    },
    toBlob: (cb: (blob: Blob | null) => void, mimeType?: string) => {
      if (options?.failToBlob) {
        cb(null);
        return;
      }
      if (options?.jpegPayload) {
        cb(new Blob([options.jpegPayload as BlobPart], { type: mimeType || 'image/jpeg' }));
        return;
      }
      const tag = `IMG:${canvas.width}x${canvas.height}:${mimeType || 'image/png'}`;
      cb(new Blob([new TextEncoder().encode(tag)], { type: mimeType || 'image/png' }));
    }
  };
  return canvas as HTMLCanvasElement & { _rotations: number[] };
}

async function createRealPdfBytes(pageSpecs: Array<{ width: number; height: number; rotate?: number }>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const spec of pageSpecs) {
    const page = doc.addPage([spec.width, spec.height]);
    if (spec.rotate) {
      page.setRotation(degrees(spec.rotate));
    }
  }
  return doc.save();
}

function makeMinimalJpegBytes(): Uint8Array {
  // Minimal valid 1x1 baseline JPEG accepted by pdf-lib's embedJpg()
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
    0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
    0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d,
    0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f,
    0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
    0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, 0xff, 0xc4, 0x00, 0x14,
    0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0x00, 0xff, 0xd9
  ]);
}

function makeDocSession(
  id: string,
  name: string,
  pages: Array<{ width: number; height: number; rotation?: number }>,
  fileData: Uint8Array = new Uint8Array([0x25, 0x50, 0x44, 0x46])
): DocumentSession {
  return {
    id,
    name,
    fileData,
    pageCount: pages.length,
    pages: pages.map((p, idx) => ({
      pageIndex: idx,
      pageNumber: idx + 1,
      width: p.width,
      height: p.height,
      originalWidth: p.width,
      originalHeight: p.height,
      rotation: p.rotation ?? 0
    })),
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    createdAt: 1000,
    lastModifiedAt: 1000
  };
}

describe('P2 PNG/JPEG, Rotation, and Incremental ZIP Export', () => {
  let previousDoc: DocumentSession | null;

  beforeEach(() => {
    previousDoc = store.activeDocument;
    mocks.pagesByDocKey.clear();
    mocks.nextDocKey = 'default';
    mocks.viewportCalls.length = 0;
    mocks.renderCalls.length = 0;
    mocks.dialogSubmitOptions = null;
    mocks.toasts.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    store.setPageRotationsForDoc('doc-rot-cap', {});
    store.setPageRotationsForDoc('doc-zip-ok', {});
    store.setActiveDocument(previousDoc);
    await pdfEngine.destroy();
  });

  describe('PDFEngine.renderPageAtScale', () => {
    it.each([
      { nativeRot: 0, userRot: 0, expectedRot: 0, expectedW: 400, expectedH: 600 },
      { nativeRot: 90, userRot: 0, expectedRot: 90, expectedW: 600, expectedH: 400 },
      { nativeRot: 180, userRot: 0, expectedRot: 180, expectedW: 400, expectedH: 600 },
      { nativeRot: 270, userRot: 0, expectedRot: 270, expectedW: 600, expectedH: 400 },
      { nativeRot: 0, userRot: 90, expectedRot: 90, expectedW: 600, expectedH: 400 },
      { nativeRot: 90, userRot: 90, expectedRot: 180, expectedW: 400, expectedH: 600 },
      { nativeRot: 90, userRot: 180, expectedRot: 270, expectedW: 600, expectedH: 400 },
      { nativeRot: 90, userRot: 270, expectedRot: 0, expectedW: 400, expectedH: 600 },
      { nativeRot: 270, userRot: 90, expectedRot: 0, expectedW: 400, expectedH: 600 },
      { nativeRot: 180, userRot: -90, expectedRot: 90, expectedW: 600, expectedH: 400 }
    ])(
      'combines native rotation ($nativeRot) + user rotation ($userRot) -> $expectedRot ($expectedW x $expectedH)',
      async ({ nativeRot, userRot, expectedRot, expectedW, expectedH }) => {
        const engine = new PDFEngine();
        const bytes = await createRealPdfBytes([{ width: 400, height: 600, rotate: nativeRot }]);
        mocks.nextDocKey = `rot-${nativeRot}-${userRot}`;
        mocks.pagesByDocKey.set(mocks.nextDocKey, [{ width: 400, height: 600, rotate: nativeRot }]);
        await engine.loadFromBytes(bytes, 'doc-rot');
        mocks.viewportCalls.length = 0;

        const canvas = createFakeCanvas();
        const ok = await engine.renderPageAtScale(0, canvas, 2, userRot, 'doc-rot');

        expect(ok).toBe(true);
        expect(canvas.width).toBe(expectedW * 2);
        expect(canvas.height).toBe(expectedH * 2);
        expect(mocks.viewportCalls[mocks.viewportCalls.length - 1]).toMatchObject({
          scale: 2,
          rotation: expectedRot
        });
        await engine.destroy();
      }
    );

    it('returns false and resets canvas when PDF.js rendering fails or context is unavailable', async () => {
      const engine = new PDFEngine();
      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }]);
      mocks.nextDocKey = 'fail-doc';
      mocks.pagesByDocKey.set('fail-doc', [{ width: 400, height: 600, rotate: 0, failRender: true }]);
      await engine.loadFromBytes(bytes, 'doc-fail');

      const canvas = createFakeCanvas();
      const ok = await engine.renderPageAtScale(0, canvas, 1, 0, 'doc-fail');
      expect(ok).toBe(false);
      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);

      mocks.pagesByDocKey.set('fail-doc', [{ width: 400, height: 600, rotate: 0 }]);
      await engine.loadFromBytes(bytes, 'doc-fail', true);
      const lostCanvas = createFakeCanvas({ contextLost: true });
      expect(await engine.renderPageAtScale(0, lostCanvas, 1, 0, 'doc-fail')).toBe(false);
      expect(lostCanvas.width).toBe(0);
      expect(lostCanvas.height).toBe(0);

      const noCtxCanvas = createFakeCanvas({ noContext: true });
      expect(await engine.renderPageAtScale(0, noCtxCanvas, 1, 0, 'doc-fail')).toBe(false);

      await engine.destroy();
    });

    it('guards against cross-document renders before and during an in-flight render', async () => {
      const engine = new PDFEngine();
      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }]);

      mocks.nextDocKey = 'doc-a';
      mocks.pagesByDocKey.set('doc-a', [{ width: 400, height: 600, rotate: 0 }]);
      await engine.loadFromBytes(bytes, 'doc-a');

      mocks.nextDocKey = 'doc-b';
      mocks.pagesByDocKey.set('doc-b', [{ width: 500, height: 700, rotate: 0 }]);
      await engine.loadFromBytes(bytes, 'doc-b');

      // Engine currently holds doc-b; requesting doc-a must fail without rendering
      mocks.renderCalls.length = 0;
      const canvasMismatch = createFakeCanvas();
      expect(await engine.renderPageAtScale(0, canvasMismatch, 1, 0, 'doc-a')).toBe(false);
      expect(mocks.renderCalls).toHaveLength(0);

      // Now switch from doc-a to doc-b mid-render
      mocks.nextDocKey = 'doc-a-slow';
      mocks.pagesByDocKey.set('doc-a-slow', [
        {
          width: 400,
          height: 600,
          rotate: 0,
          onBeforeRender: () => {
            engine.activateCachedDocument('doc-b');
          }
        }
      ]);
      await engine.loadFromBytes(bytes, 'doc-a', true);

      const canvasSwitched = createFakeCanvas();
      const ok = await engine.renderPageAtScale(0, canvasSwitched, 1, 0, 'doc-a');
      expect(ok).toBe(false);
      expect(canvasSwitched.width).toBe(0);
      expect(canvasSwitched.height).toBe(0);

      await engine.destroy();
    });

    it('does not silently fail non-image callers like print/crop on large viewports', async () => {
      const engine = new PDFEngine();
      const bytes = await createRealPdfBytes([{ width: 3000, height: 3000 }]);
      mocks.nextDocKey = 'large-direct';
      mocks.pagesByDocKey.set('large-direct', [{ width: 3000, height: 3000, rotate: 0 }]);
      await engine.loadFromBytes(bytes, 'doc-large');

      const canvas = createFakeCanvas();
      const ok = await engine.renderPageAtScale(0, canvas, 3, 0);
      expect(ok).toBe(true);
      expect(canvas.width).toBe(9000);
      expect(canvas.height).toBe(9000);

      await engine.destroy();
    });

    it('preserves downstream tinted PDF export alignment for native + user rotations', async () => {
      const jpegBytes = makeMinimalJpegBytes();
      const createdCanvases: Array<HTMLCanvasElement & { _rotations: number[] }> = [];
      vi.stubGlobal('document', {
        createElement: (tag: string) => {
          if (tag === 'canvas') {
            const c = createFakeCanvas({ jpegPayload: jpegBytes });
            createdCanvases.push(c);
            return c;
          }
          return {};
        }
      });

      // Case 1: native /Rotate 90, userRot 0 -> render at 90 (600x400), counter-rotate by -90 back to 400x600
      const bytesNat90 = await createRealPdfBytes([{ width: 400, height: 600, rotate: 90 }]);
      mocks.nextDocKey = 'tinted-nat90';
      mocks.pagesByDocKey.set('tinted-nat90', [{ width: 400, height: 600, rotate: 90 }]);
      await pdfEngine.loadFromBytes(bytesNat90, 'doc-tinted-1');
      mocks.renderCalls.length = 0;

      const doc1 = makeDocSession('doc-tinted-1', 'rotated.pdf', [{ width: 600, height: 400, rotation: 90 }], bytesNat90);
      const out1 = await pdfExporter.exportPDF({
        document: doc1,
        flatten: false,
        dpi: 72,
        readingTint: 'sepia',
        pageRotations: { 0: 0 }
      });

      expect(mocks.renderCalls).toHaveLength(1);
      expect(mocks.renderCalls[0]).toMatchObject({ width: 600, height: 400, rotation: 90 });
      // orientCanvasForPdfPage receives 600x400 tintedCanvas and counter-rotates -90deg -> 400x600
      const oriented1 = createdCanvases[createdCanvases.length - 1];
      expect(oriented1.width).toBe(400);
      expect(oriented1.height).toBe(600);
      expect(oriented1._rotations[0]).toBeCloseTo(-Math.PI / 2, 5);
      const parsed1 = await PDFDocument.load(out1);
      expect(parsed1.getPage(0).getRotation().angle).toBe(90);

      // Case 2: native /Rotate 90 + userRot 90 -> render at 180 (400x600), counter-rotate by -180 -> 400x600
      createdCanvases.length = 0;
      mocks.renderCalls.length = 0;
      const out2 = await pdfExporter.exportPDF({
        document: doc1,
        flatten: false,
        dpi: 72,
        readingTint: 'sepia',
        pageRotations: { 0: 90 }
      });

      expect(mocks.renderCalls).toHaveLength(1);
      expect(mocks.renderCalls[0]).toMatchObject({ width: 400, height: 600, rotation: 180 });
      const oriented2 = createdCanvases[createdCanvases.length - 1];
      expect(oriented2.width).toBe(400);
      expect(oriented2.height).toBe(600);
      expect(oriented2._rotations[0]).toBeCloseTo(-Math.PI, 5);
      const parsed2 = await PDFDocument.load(out2);
      expect(parsed2.getPage(0).getRotation().angle).toBe(180);
    });
  });

  describe('ImageExporter & resolveImageExportScale', () => {
    it('preserves full 600 DPI on standard A4/Letter and smoothly caps oversized pages', () => {
      const dpi600 = 600 / 72;
      expect(resolveImageExportScale(595, 842, dpi600)).toBeCloseTo(dpi600, 6);
      expect(resolveImageExportScale(612, 792, dpi600)).toBeCloseTo(dpi600, 6);

      // Huge 4000x6000pt scan at 600 DPI must be capped within dimension and pixel budgets
      const cappedScan = resolveImageExportScale(4000, 6000, dpi600);
      expect(cappedScan).toBeLessThan(dpi600);
      expect(Math.floor(4000 * cappedScan)).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_DIMENSION);
      expect(Math.floor(6000 * cappedScan)).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_DIMENSION);
      expect(Math.floor(4000 * cappedScan) * Math.floor(6000 * cappedScan)).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_PIXELS);

      // Extreme 50000x50000pt page must still stay strictly within budget and > 0
      const cappedExtreme = resolveImageExportScale(50000, 50000, dpi600);
      expect(Math.floor(50000 * cappedExtreme)).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_DIMENSION);
      expect(Math.floor(50000 * cappedExtreme) * Math.floor(50000 * cappedExtreme)).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_PIXELS);
      expect(cappedExtreme).toBeGreaterThan(0);
    });

    it('rejects when renderPageAtScale fails instead of returning a blank image', async () => {
      const createdCanvases: HTMLCanvasElement[] = [];
      vi.stubGlobal('document', {
        createElement: () => {
          const c = createFakeCanvas();
          createdCanvases.push(c);
          return c;
        }
      });

      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }]);
      mocks.nextDocKey = 'img-fail';
      mocks.pagesByDocKey.set('img-fail', [{ width: 400, height: 600, rotate: 0, failRender: true }]);
      await pdfEngine.loadFromBytes(bytes, 'doc-img-fail');

      const doc = makeDocSession('doc-img-fail', 'broken.pdf', [{ width: 400, height: 600 }], bytes);
      store.setActiveDocument(doc);

      const exporter = new ImageExporter();
      await expect(exporter.exportPageToImage(0, { format: 'png', dpi: 150 })).rejects.toThrow(
        /Failed to render page 1/
      );
      expect(createdCanvases[0].width).toBe(0);
      expect(createdCanvases[0].height).toBe(0);
    });

    it('exports native + user rotated pages with capped scale aligned between PDF and annotations, then frees canvases', async () => {
      const createdCanvases: HTMLCanvasElement[] = [];
      vi.stubGlobal('document', {
        createElement: () => {
          const c = createFakeCanvas();
          createdCanvases.push(c);
          return c;
        }
      });

      const bytes = await createRealPdfBytes([{ width: 4000, height: 6000, rotate: 90 }]);
      mocks.nextDocKey = 'img-rot-cap';
      mocks.pagesByDocKey.set('img-rot-cap', [{ width: 4000, height: 6000, rotate: 90 }]);
      await pdfEngine.loadFromBytes(bytes, 'doc-rot-cap');

      const doc = makeDocSession(
        'doc-rot-cap',
        'scan.pdf',
        [{ width: 6000, height: 4000, rotation: 90 }],
        bytes
      );
      doc.annotations[0] = [
        {
          id: 'pen-cap',
          pageIndex: 0,
          layerId: 'default',
          type: 'pen',
          box: { x: 10, y: 10, width: 40, height: 40 },
          points: [{ x: 10, y: 10 }, { x: 50, y: 50 }],
          color: '#111111',
          strokeWidth: 2,
          opacity: 1,
          createdAt: 1,
          updatedAt: 1
        } as PenAnnotation
      ];
      store.setActiveDocument(doc);
      store.setPageRotationsForDoc('doc-rot-cap', { 0: 90 }); // Native 90 + user 90 = 180 (4000x6000 upright)

      const renderScaleSpy = vi.spyOn(pdfEngine, 'renderPageAtScale');
      const annotSpy = vi.spyOn(annotationEngine, 'renderCommittedAnnotations').mockImplementation(() => {});

      const exporter = new ImageExporter();
      const blob = await exporter.exportPageToImage(0, {
        format: 'jpeg',
        dpi: 600,
        readingTint: 'sepia'
      });

      expect(blob.type).toBe('image/jpeg');
      expect(renderScaleSpy).toHaveBeenCalledTimes(1);
      const passedScale = renderScaleSpy.mock.calls[0][2];
      const passedUserRot = renderScaleSpy.mock.calls[0][3];
      const passedDocId = renderScaleSpy.mock.calls[0][4];

      expect(passedUserRot).toBe(90);
      expect(passedDocId).toBe('doc-rot-cap');
      expect(passedScale).toBeLessThan(600 / 72);
      expect(annotSpy).toHaveBeenCalledWith(expect.anything(), doc.annotations[0], [], passedScale);

      // Verify exact combined rotation 180 was passed to PDF.js and dimensions match capped 4000x6000
      const lastRender = mocks.renderCalls[mocks.renderCalls.length - 1];
      expect(lastRender.rotation).toBe(180);
      expect(lastRender.width).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_DIMENSION);
      expect(lastRender.height).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_DIMENSION);
      expect(lastRender.width * lastRender.height).toBeLessThanOrEqual(MAX_IMAGE_EXPORT_PIXELS);

      // Verify both rawCanvas and tintedCanvas were released after export
      expect(createdCanvases.length).toBeGreaterThanOrEqual(2);
      for (const c of createdCanvases) {
        expect(c.width).toBe(0);
        expect(c.height).toBe(0);
      }
    });

    it('rejects cross-document image exports before and during rendering', async () => {
      vi.stubGlobal('document', {
        createElement: () => createFakeCanvas()
      });

      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }]);
      mocks.nextDocKey = 'cross-a';
      mocks.pagesByDocKey.set('cross-a', [{ width: 400, height: 600, rotate: 0 }]);
      await pdfEngine.loadFromBytes(bytes, 'doc-a');

      const docA = makeDocSession('doc-a', 'a.pdf', [{ width: 400, height: 600 }], bytes);
      const docB = makeDocSession('doc-b', 'b.pdf', [{ width: 400, height: 600 }], bytes);
      store.setActiveDocument(docB);

      const exporter = new ImageExporter();
      // store has doc-b, pdfEngine still has doc-a
      await expect(exporter.exportPageToImage(0, { format: 'png', dpi: 150 })).rejects.toThrow(
        /does not match/
      );

      // Explicit documentId mismatch
      store.setActiveDocument(docA);
      await expect(
        exporter.exportPageToImage(0, { format: 'png', dpi: 150, documentId: 'doc-b' })
      ).rejects.toThrow(/Active document changed/);

      // Mid-render active document switch
      mocks.nextDocKey = 'cross-mid';
      mocks.pagesByDocKey.set('cross-mid', [
        {
          width: 400,
          height: 600,
          rotate: 0,
          onBeforeRender: () => {
            store.setActiveDocument(docB);
          }
        }
      ]);
      await pdfEngine.loadFromBytes(bytes, 'doc-a', true);
      store.setActiveDocument(docA);

      await expect(
        exporter.exportPageToImage(0, { format: 'png', dpi: 150, documentId: 'doc-a' })
      ).rejects.toThrow(/Active document changed/);
    });
  });

  describe('ZipBlobBuilder & buildZipBlob', () => {
    it('matches buildZipArchive byte-for-byte for unencrypted archives', async () => {
      const fixedDate = new Date(2026, 5, 15, 12, 30, 10);
      const entries = [
        { name: 'doc-page-1.png', data: new TextEncoder().encode('PNG-PAGE-1-DATA'), modifiedAt: fixedDate },
        { name: 'فصل-۲/doc-page-2.jpg', data: new TextEncoder().encode('JPG-PAGE-2-PAYLOAD'), modifiedAt: fixedDate },
        { name: '../unsafe//empty.png', data: new Uint8Array(0), modifiedAt: fixedDate }
      ];

      const archiveBytes = buildZipArchive(entries);
      const fromBuildZipBlob = new Uint8Array(await buildZipBlob(entries).arrayBuffer());

      const builder = new ZipBlobBuilder(undefined, { now: fixedDate });
      for (const e of entries) {
        await builder.addBlobEntry(e.name, new Blob([e.data]), e.modifiedAt);
      }
      const fromBuilder = new Uint8Array(await builder.finalize().arrayBuffer());

      expect(Array.from(fromBuildZipBlob)).toEqual(Array.from(archiveBytes));
      expect(Array.from(fromBuilder)).toEqual(Array.from(archiveBytes));
    });

    it('streams multi-chunk blobs via slices for CRC-32 and ZipCrypto encryption without changing encryption format', async () => {
      // > 2 MiB payload to exercise both 256 KiB slice reading and 2 MiB encrypted blob flushing
      const largeBytes = new Uint8Array(2_300_000);
      for (let i = 0; i < largeBytes.length; i++) {
        largeBytes[i] = (i * 31 + 17) & 0xff;
      }
      const smallBytes = new TextEncoder().encode('second-page-jpeg');

      const largeBlob = new Blob([largeBytes], { type: 'image/png' });
      const sliceSpy = vi.spyOn(largeBlob, 'slice');
      const fullArrayBufferSpy = vi.spyOn(largeBlob, 'arrayBuffer');

      // 1. Unencrypted incremental builder
      const plainBuilder = new ZipBlobBuilder();
      await plainBuilder.addBlobEntry('page-1.png', largeBlob);
      await plainBuilder.addBlobEntry('page-2.jpg', new Blob([smallBytes], { type: 'image/jpeg' }));
      expect(sliceSpy.mock.calls.length).toBeGreaterThanOrEqual(9);
      expect(fullArrayBufferSpy).not.toHaveBeenCalled();

      const plainZipBytes = new Uint8Array(await plainBuilder.finalize().arrayBuffer());
      const parsedPlain = parseZipEntries(plainZipBytes);
      expect(parsedPlain.eocdCount).toBe(2);
      expect(parsedPlain.entries[0].name).toBe('page-1.png');
      expect(parsedPlain.entries[0].crc).toBe(crc32(largeBytes));
      expect(parsedPlain.entries[0].payload.byteLength).toBe(largeBytes.byteLength);
      expect(Buffer.compare(parsedPlain.entries[0].payload, largeBytes)).toBe(0);
      expect(Buffer.compare(parsedPlain.entries[1].payload, smallBytes)).toBe(0);

      // 2. Password-encrypted incremental builder (including empty entry)
      sliceSpy.mockClear();
      fullArrayBufferSpy.mockClear();
      const encBuilder = new ZipBlobBuilder('P@ssword!42');
      await encBuilder.addBlobEntry('page-1.png', largeBlob);
      await encBuilder.addBlobEntry('empty.png', new Blob([]));
      expect(sliceSpy.mock.calls.length).toBeGreaterThanOrEqual(18); // CRC pass + encrypt pass
      expect(fullArrayBufferSpy).not.toHaveBeenCalled();

      const encZipBytes = new Uint8Array(await encBuilder.finalize().arrayBuffer());
      const parsedEnc = parseZipEntries(encZipBytes);
      expect(parsedEnc.eocdCount).toBe(2);
      expect((parsedEnc.entries[0].flags & 0x0001) !== 0).toBe(true);
      expect(parsedEnc.entries[0].compressedSize).toBe(largeBytes.byteLength + 12);
      expect(parsedEnc.entries[0].uncompressedSize).toBe(largeBytes.byteLength);

      expect(() =>
        decryptZipCryptoEntry(parsedEnc.entries[0].payload, parsedEnc.entries[0].crc, 'wrong')
      ).toThrow(/Invalid ZIP password/);
      const decryptedLarge = decryptZipCryptoEntry(
        parsedEnc.entries[0].payload,
        parsedEnc.entries[0].crc,
        'P@ssword!42'
      );
      expect(Buffer.compare(decryptedLarge, largeBytes)).toBe(0);

      const decryptedEmpty = decryptZipCryptoEntry(
        parsedEnc.entries[1].payload,
        parsedEnc.entries[1].crc,
        'P@ssword!42'
      );
      expect(decryptedEmpty.byteLength).toBe(0);
    });

    it('enforces finalized/clear lifecycle and opt-in maxTotalBytes without arbitrary low defaults', async () => {
      const capped = new ZipBlobBuilder(undefined, { maxTotalBytes: 120 });
      await expect(
        capped.addBlobEntry('big.png', new Blob([new Uint8Array(200)]))
      ).rejects.toThrow(/exceeds maximum size limit/);
      expect(capped.entryCount).toBe(0);

      capped.clear();
      expect(() => capped.addEntry({ name: 'a.png', data: new Uint8Array([1]) })).toThrow(/already been finalized/);

      const builder = new ZipBlobBuilder();
      builder.addEntry({ name: 'a.png', data: new Uint8Array([1, 2, 3]) });
      const blob = builder.finalize();
      expect(blob.type).toBe('application/zip');
      expect(() => builder.finalize()).toThrow(/already been finalized/);
    });
  });

  describe('saveActiveDocumentAs PNG/JPEG branch', () => {
    beforeEach(() => {
      vi.stubGlobal('document', {
        body: { classList: { contains: () => false } },
        getElementById: () => null,
        createElement: () => createFakeCanvas()
      });
    });

    it('fails explicitly on invalid pageIndices or pageRange instead of silently exporting active page', async () => {
      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }, { width: 400, height: 600 }]);
      const doc = makeDocSession('doc-sel', 'selection.pdf', [{ width: 400, height: 600 }, { width: 400, height: 600 }], bytes);
      store.setActiveDocument(doc);

      const exportSpy = vi.spyOn(imageExporter, 'exportPageToImage');
      const downloadSpy = vi.spyOn(imageExporter, 'downloadImage').mockImplementation(() => {});

      const invalidCases: SaveAsOptions[] = [
        { format: 'png', filename: 'out.png', dpi: 150, flatten: false, pageIndices: [] },
        { format: 'png', filename: 'out.png', dpi: 150, flatten: false, pageIndices: [5] },
        { format: 'jpeg', filename: 'out.jpg', dpi: 150, flatten: false, pageIndices: [-1] },
        { format: 'png', filename: 'out.png', dpi: 150, flatten: false, pageRange: { start: 3, end: 4 } },
        { format: 'png', filename: 'out.png', dpi: 150, flatten: false, pageRange: { start: 2, end: 1 } }
      ];

      for (const opts of invalidCases) {
        mocks.dialogSubmitOptions = opts;
        const ok = await saveActiveDocumentAs();
        expect(ok).toBe(false);
      }

      expect(exportSpy).not.toHaveBeenCalled();
      expect(downloadSpy).not.toHaveBeenCalled();
    });

    it('surfaces render failure and does not download a blank image', async () => {
      const bytes = await createRealPdfBytes([{ width: 400, height: 600 }]);
      mocks.nextDocKey = 'save-fail';
      mocks.pagesByDocKey.set('save-fail', [{ width: 400, height: 600, rotate: 0, failRender: true }]);
      await pdfEngine.loadFromBytes(bytes, 'doc-save-fail');

      const doc = makeDocSession('doc-save-fail', 'fail.pdf', [{ width: 400, height: 600 }], bytes);
      store.setActiveDocument(doc);

      const downloadSpy = vi.spyOn(imageExporter, 'downloadImage').mockImplementation(() => {});
      mocks.dialogSubmitOptions = {
        format: 'png',
        filename: 'fail.png',
        dpi: 150,
        flatten: false,
        pageIndices: [0]
      };

      const ok = await saveActiveDocumentAs();
      expect(ok).toBe(false);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(mocks.toasts.some((t) => t.type === 'error')).toBe(true);
    });

    it('aborts multipage ZIP export without downloading when active document switches mid-export', async () => {
      const bytes = await createRealPdfBytes([
        { width: 400, height: 600 },
        { width: 400, height: 600 },
        { width: 400, height: 600 }
      ]);
      const docA = makeDocSession(
        'doc-multi-a',
        'multi.pdf',
        [{ width: 400, height: 600 }, { width: 400, height: 600 }, { width: 400, height: 600 }],
        bytes
      );
      const docB = makeDocSession('doc-multi-b', 'other.pdf', [{ width: 400, height: 600 }], bytes);
      store.setActiveDocument(docA);

      const exportedPages: number[] = [];
      vi.spyOn(imageExporter, 'exportPageToImage').mockImplementation(async (pageIdx, opts) => {
        exportedPages.push(pageIdx);
        expect(typeof opts === 'object' && opts.documentId).toBe('doc-multi-a');
        if (pageIdx === 1) {
          store.setActiveDocument(docB);
        }
        return new Blob([new TextEncoder().encode(`page-${pageIdx}`)], { type: 'image/png' });
      });
      const downloadSpy = vi.spyOn(imageExporter, 'downloadImage').mockImplementation(() => {});

      mocks.dialogSubmitOptions = {
        format: 'png',
        filename: 'multi.png',
        dpi: 150,
        flatten: false
      };

      const ok = await saveActiveDocumentAs();
      expect(ok).toBe(false);
      expect(exportedPages).toEqual([0, 1]);
      expect(downloadSpy).not.toHaveBeenCalled();
    });

    it('bundles multipage PNG and encrypted JPEG exports into valid incremental ZIP blobs', async () => {
      const bytes = await createRealPdfBytes([
        { width: 400, height: 600, rotate: 90 },
        { width: 400, height: 600, rotate: 0 }
      ]);
      mocks.nextDocKey = 'save-zip-ok';
      mocks.pagesByDocKey.set('save-zip-ok', [
        { width: 400, height: 600, rotate: 90 },
        { width: 400, height: 600, rotate: 0 }
      ]);
      await pdfEngine.loadFromBytes(bytes, 'doc-zip-ok');

      const doc = makeDocSession(
        'doc-zip-ok',
        'book.pdf',
        [{ width: 600, height: 400, rotation: 90 }, { width: 400, height: 600, rotation: 0 }],
        bytes
      );
      store.setActiveDocument(doc);
      store.setPageRotationsForDoc('doc-zip-ok', { 0: 90 }); // page 0: native 90 + user 90 = 180 (400x600)

      const downloads: Array<{ blob: Blob; filename: string }> = [];
      vi.spyOn(imageExporter, 'downloadImage').mockImplementation((blob, filename) => {
        downloads.push({ blob, filename });
      });

      // 1. Unencrypted multi-page PNG ZIP
      mocks.dialogSubmitOptions = {
        format: 'png',
        filename: 'book.png',
        dpi: 72,
        flatten: false
      };
      expect(await saveActiveDocumentAs()).toBe(true);
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename).toBe('book-png-pages.zip');

      const pngZipBytes = new Uint8Array(await downloads[0].blob.arrayBuffer());
      const parsedPng = parseZipEntries(pngZipBytes);
      expect(parsedPng.eocdCount).toBe(2);
      expect(parsedPng.entries.map((e) => e.name)).toEqual(['book-page-1.png', 'book-page-2.png']);
      expect(new TextDecoder().decode(parsedPng.entries[0].payload)).toBe('IMG:400x600:image/png');
      expect(new TextDecoder().decode(parsedPng.entries[1].payload)).toBe('IMG:400x600:image/png');

      // 2. Password-encrypted multi-page JPEG ZIP
      downloads.length = 0;
      mocks.dialogSubmitOptions = {
        format: 'jpeg',
        filename: 'book.jpg',
        dpi: 72,
        flatten: false,
        password: 'ZipSecret!99'
      };
      expect(await saveActiveDocumentAs()).toBe(true);
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename).toBe('book-jpg-pages.zip');

      const jpgZipBytes = new Uint8Array(await downloads[0].blob.arrayBuffer());
      const parsedJpg = parseZipEntries(jpgZipBytes);
      expect(parsedJpg.eocdCount).toBe(2);
      expect(parsedJpg.entries.map((e) => e.name)).toEqual(['book-page-1.jpg', 'book-page-2.jpg']);
      for (const entry of parsedJpg.entries) {
        expect((entry.flags & 0x0001) !== 0).toBe(true);
        const decrypted = decryptZipCryptoEntry(entry.payload, entry.crc, 'ZipSecret!99');
        expect(new TextDecoder().decode(decrypted)).toBe('IMG:400x600:image/jpeg');
      }
    });
  });
});
