import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import { PDFEngine, pdfEngine } from '../src/core/pdf-engine';
import { store } from '../src/core/store';
import type { DocumentSession } from '../src/core/types';
import { ImageExporter } from '../src/io/export-image';

function createMatrix(a = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
  return {
    a,
    b,
    c,
    d,
    e,
    f,
    invertSelf() {
      const det = this.a * this.d - this.b * this.c;
      if (!det) {
        this.a = 1;
        this.b = 0;
        this.c = 0;
        this.d = 1;
        this.e = 0;
        this.f = 0;
        return this;
      }
      const na = this.d / det;
      const nb = -this.b / det;
      const nc = -this.c / det;
      const nd = this.a / det;
      const ne = (this.c * this.f - this.d * this.e) / det;
      const nf = (this.b * this.e - this.a * this.f) / det;
      this.a = na;
      this.b = nb;
      this.c = nc;
      this.d = nd;
      this.e = ne;
      this.f = nf;
      return this;
    }
  };
}

function makeCanvas() {
  let matrix = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const ctx: any = {
    fillStyle: '#ffffff',
    strokeStyle: '#000000',
    filter: 'none',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    font: '10px sans-serif',
    fillRect: vi.fn(),
    save: vi.fn(() => {
      stack.push(matrix.slice());
    }),
    restore: vi.fn(() => {
      matrix = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    }),
    scale: vi.fn((sx: number, sy: number) => {
      const [a, b, c, d, e, f] = matrix;
      matrix = [a * sx, b * sx, c * sy, d * sy, e, f];
    }),
    translate: vi.fn((tx: number, ty: number) => {
      const [a, b, c, d, e, f] = matrix;
      matrix = [a, b, c, d, a * tx + c * ty + e, b * tx + d * ty + f];
    }),
    transform: vi.fn((m11: number, m12: number, m21: number, m22: number, dx: number, dy: number) => {
      const [a, b, c, d, e, f] = matrix;
      matrix = [
        a * m11 + c * m12,
        b * m11 + d * m12,
        a * m21 + c * m22,
        b * m21 + d * m22,
        a * dx + c * dy + e,
        b * dx + d * dy + f
      ];
    }),
    setTransform: vi.fn((a: number, b: number, c: number, d: number, e: number, f: number) => {
      matrix = [a, b, c, d, e, f];
    }),
    resetTransform: vi.fn(() => {
      matrix = [1, 0, 0, 1, 0, 0];
    }),
    getTransform: vi.fn(() => createMatrix(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5])),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    isContextLost: () => false
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (cb: (blob: Blob | null) => void, mimeType?: string) => {
      const tag = `IMG:${canvas.width}x${canvas.height}:${mimeType || 'image/png'}`;
      cb(new Blob([new TextEncoder().encode(tag)], { type: mimeType || 'image/png' }));
    }
  } as unknown as HTMLCanvasElement;
  ctx.canvas = canvas;
  return canvas;
}

describe('PDFEngine.renderPageAtScale with real pdfjs-dist rotation geometry', () => {
  let engine: PDFEngine | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    store.setPageRotationsForDoc('real-rot-export', {});
    store.setActiveDocument(null);
    await pdfEngine.destroy();
    if (engine) {
      await engine.destroy();
      engine = null;
    }
  });

  it('swaps canvas dimensions for a real PDF with native /Rotate 90 and combines user rotation', async () => {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([400, 600]);
    page.setRotation(degrees(90));
    const bytes = await pdfDoc.save();

    engine = new PDFEngine();
    const meta = await engine.loadFromBytes(bytes, 'real-rot-doc');
    expect(meta.pages[0].rotation).toBe(90);
    expect(Math.round(meta.pages[0].width)).toBe(600);
    expect(Math.round(meta.pages[0].height)).toBe(400);

    // Native /Rotate 90 + user rotation 0 -> total 90 -> landscape 600x400 (at scale 1.5 -> 900x600)
    const cNativeOnly = makeCanvas();
    expect(await engine.renderPageAtScale(0, cNativeOnly, 1.5, 0, 'real-rot-doc')).toBe(true);
    expect(cNativeOnly.width).toBe(900);
    expect(cNativeOnly.height).toBe(600);

    // Native /Rotate 90 + user rotation 90 -> total 180 -> portrait 400x600 (at scale 1.5 -> 600x900)
    const cCombined180 = makeCanvas();
    expect(await engine.renderPageAtScale(0, cCombined180, 1.5, 90, 'real-rot-doc')).toBe(true);
    expect(cCombined180.width).toBe(600);
    expect(cCombined180.height).toBe(900);

    // Native /Rotate 90 + user rotation 180 -> total 270 -> landscape 600x400 (at scale 1 -> 600x400)
    const cCombined270 = makeCanvas();
    expect(await engine.renderPageAtScale(0, cCombined270, 1, 180, 'real-rot-doc')).toBe(true);
    expect(cCombined270.width).toBe(600);
    expect(cCombined270.height).toBe(400);

    // Native /Rotate 90 + user rotation 270 -> total 0 -> portrait 400x600 (at scale 1 -> 400x600)
    const cCombined0 = makeCanvas();
    expect(await engine.renderPageAtScale(0, cCombined0, 1, 270, 'real-rot-doc')).toBe(true);
    expect(cCombined0.width).toBe(400);
    expect(cCombined0.height).toBe(600);
  });

  it('exports natively rotated real PDF pages with exact rotated image dimensions and validates page indices', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => (tag === 'canvas' ? makeCanvas() : {})
    });

    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([400, 600]);
    page.setRotation(degrees(90));
    const bytes = await pdfDoc.save();

    const meta = await pdfEngine.loadFromBytes(bytes, 'real-rot-export');
    const doc: DocumentSession = {
      id: 'real-rot-export',
      name: 'rotated-real.pdf',
      fileData: bytes,
      pageCount: meta.pageCount,
      pages: meta.pages,
      bookmarks: meta.bookmarks,
      annotations: {},
      layers: {},
      activePageIndex: 0,
      createdAt: 1000,
      lastModifiedAt: 1000
    };
    store.setActiveDocument(doc);

    const exporter = new ImageExporter();

    // Native /Rotate 90 + user rotation 0 at 72 DPI -> 600x400 landscape
    const nativeBlob = await exporter.exportPageToImage(0, {
      format: 'png',
      dpi: 72,
      includeAnnotations: false,
      documentId: 'real-rot-export'
    });
    expect(await nativeBlob.text()).toBe('IMG:600x400:image/png');

    // Native /Rotate 90 + user rotation 90 at 150 DPI -> portrait 400x600 scaled by 150/72 (833x1250)
    store.setPageRotationsForDoc('real-rot-export', { 0: 90 });
    const combinedBlob = await exporter.exportPageToImage(0, {
      format: 'jpeg',
      dpi: 150,
      includeAnnotations: false,
      documentId: 'real-rot-export'
    });
    expect(await combinedBlob.text()).toBe('IMG:833x1250:image/jpeg');

    // Selected page validation rejects invalid page indices
    await expect(exporter.exportPageToImage(-1, { format: 'png', dpi: 72 })).rejects.toThrow(/not found/i);
    await expect(exporter.exportPageToImage(1, { format: 'png', dpi: 72 })).rejects.toThrow(/not found/i);
  });
});
