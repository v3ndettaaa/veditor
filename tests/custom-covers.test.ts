import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  customCoverToSpec,
  computeCoverAspectFillRect,
  decodeBase64DataUrl,
  renderNotebookCoverSvg,
  hasNotebookCover
} from '../src/io/notebook-covers';
import { buildNotebookPdf, DEFAULT_PAPER } from '../src/io/notebook';
import type { CustomNotebookCover } from '../src/core/types';

// Valid 1x1 royal-blue PNG data URL
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC';

const SAMPLE_CUSTOM_COVER: CustomNotebookCover = {
  id: 'custom-cover-test-1',
  name: 'Ocean Sunset',
  dataUrl: TINY_PNG_DATA_URL,
  mimeType: 'image/png',
  width: 800,
  height: 1200,
  createdAt: 1700000000000
};

describe('Custom Notebook Covers', () => {
  it('converts CustomNotebookCover into an active custom-image NotebookCoverSpec', () => {
    const spec = customCoverToSpec(SAMPLE_CUSTOM_COVER);
    expect(spec.id).toBe('custom-cover-test-1');
    expect(spec.category).toBe('custom');
    expect(spec.pattern).toBe('custom-image');
    expect(spec.label).toBe('Ocean Sunset');
    expect(spec.labelFa).toBe('Ocean Sunset');
    expect(spec.customImageDataUrl).toBe(TINY_PNG_DATA_URL);
    expect(spec.customImageMime).toBe('image/png');
    expect(hasNotebookCover(spec)).toBe(true);
  });

  it('computes centered aspect-fill rectangles without letterboxing', () => {
    // Wide image on portrait page -> overflows width, exact page height
    const wide = computeCoverAspectFillRect(1600, 800, 600, 800);
    expect(wide.height).toBeCloseTo(800);
    expect(wide.width).toBeCloseTo(1600);
    expect(wide.x).toBeCloseTo(-500);
    expect(wide.y).toBeCloseTo(0);

    // Tall image on landscape page -> exact page width, overflows height
    const tall = computeCoverAspectFillRect(400, 1200, 800, 600);
    expect(tall.width).toBeCloseTo(800);
    expect(tall.height).toBeCloseTo(2400);
    expect(tall.x).toBeCloseTo(0);
    expect(tall.y).toBeCloseTo(-900);

    // Square image on square page -> exact match
    const square = computeCoverAspectFillRect(500, 500, 500, 500);
    expect(square).toEqual({ x: 0, y: 0, width: 500, height: 500 });
  });

  it('decodes base64 image data URLs and rejects invalid strings', () => {
    const decoded = decodeBase64DataUrl(TINY_PNG_DATA_URL);
    expect(decoded).not.toBeNull();
    expect(decoded!.mime).toBe('image/png');
    // PNG magic header bytes: 137 80 78 71
    expect(Array.from(decoded!.bytes.slice(0, 4))).toEqual([137, 80, 78, 71]);

    expect(decodeBase64DataUrl('not-a-data-url')).toBeNull();
    expect(decodeBase64DataUrl('data:text/plain;base64,SGVsbG8=')).toBeNull();
  });

  it('renders a clipped SVG image cover with preserveAspectRatio="xMidYMid slice"', () => {
    const spec = customCoverToSpec(SAMPLE_CUSTOM_COVER);
    const svg = renderNotebookCoverSvg(spec, { title: 'My Journal' });
    expect(svg).toContain('<image');
    expect(svg).toContain('preserveAspectRatio="xMidYMid slice"');
    expect(svg).toContain(TINY_PNG_DATA_URL);
    expect(svg).toContain('clipPath');
  });

  it('embeds a custom PNG cover cleanly as Page 1 in generated notebook PDFs', async () => {
    const spec = customCoverToSpec(SAMPLE_CUSTOM_COVER);
    const pdfBytes = await buildNotebookPdf(DEFAULT_PAPER, 'a4', 2, {
      cover: spec,
      orientation: 'portrait'
    });
    const doc = await PDFDocument.load(pdfBytes);
    // 1 custom cover page + 2 lined paper sheets = 3 pages
    expect(doc.getPageCount()).toBe(3);
  });
});
