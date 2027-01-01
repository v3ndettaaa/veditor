import { afterEach, expect, it, vi } from 'vitest';
import { PDFEngine } from '../src/core/pdf-engine';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(background = 255) {
  const pixels = new Uint8ClampedArray(64 * 64 * 4).fill(background);
  const read = vi.fn(() => ({ data: pixels }));
  const makeCanvas = () => {
    const ctx = { save() {}, restore() {}, fillRect() {}, drawImage: vi.fn(), getImageData: read };
    return { width: 0, height: 0, isConnected: true, dataset: {} as DOMStringMap, getContext: () => ctx };
  };
  vi.stubGlobal('document', { createElement: makeCanvas });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const engine = new PDFEngine();
  const page = {
    objs: new Map<string, unknown>(),
    getViewport: () => ({ width: 200, height: 300, rotation: 0 }),
    render: vi.fn(() => ({ promise: Promise.resolve() })),
    cleanup: vi.fn()
  };
  Object.assign(engine, { _pdfDoc: {}, _currentDocIsHeavy: true, _pageCache: new Map([[0, page]]) });
  const canvas = makeCanvas();
  const render = () => engine.renderPageToCanvas(0, canvas as unknown as HTMLCanvasElement);
  return { page, engine, canvas, render, read, pixels };
}

it.each([0, 255])('retries a failed scan on a uniform %i background before caching', async color => {
  const { page, canvas, render, engine } = setup(color);
  page.objs.set('img_p0_1', null);
  page.cleanup.mockImplementation(() => page.objs.clear());
  await render();
  expect(page.render).toHaveBeenCalledTimes(2);
  expect(canvas.dataset.rendered).toBe('1');
  expect(engine.hasExactCachedBitmap(0, 1)).toBe(true);
});

it('keeps persistent decode failures retryable', async () => {
  const { page, canvas, render, engine } = setup();
  page.objs.set('img_p0_1', null);
  await render();
  expect(canvas.dataset.renderError).toBe('1');
  expect(engine.hasExactCachedBitmap(0, 1)).toBe(false);
});

it('does not read pixels or retry intentional blank pages', async () => {
  const { page, read, render } = setup();
  await render();
  expect(read).not.toHaveBeenCalled();
  expect(page.render).toHaveBeenCalledTimes(1);
});

it('keeps visible content when only a logo fails', async () => {
  const { page, pixels, render, canvas } = setup();
  page.objs.set('img_p0_1', null);
  pixels[40] = 0;
  await render();
  expect(page.render).toHaveBeenCalledTimes(1);
  expect(canvas.dataset.rendered).toBe('1');
});

it('keeps a cancelled full-page render retryable when a scroll preview exists', async () => {
  const { engine, page, render, canvas } = setup();
  await engine.warmScrollPreview(0, new AbortController().signal);
  expect(engine.hasCachedBitmap(0)).toBe(true);
  page.render.mockImplementationOnce(() => ({ promise: Promise.reject({ name: 'RenderingCancelledException' }) }));
  await render();
  expect(canvas.dataset.rendered).toBeUndefined();
  expect(canvas.getContext().drawImage).not.toHaveBeenCalled();
  expect(engine.hasExactCachedBitmap(0, 1)).toBe(false);
  await render();
  expect(canvas.dataset.rendered).toBe('1');
  expect(engine.hasExactCachedBitmap(0, 1)).toBe(true);
});

it('does not publish the first strip when a later strip is cancelled', async () => {
  const { page, render, engine, canvas } = setup();
  page.getViewport = () => ({ width: 4000, height: 6000, rotation: 0 });
  page.render.mockImplementationOnce(() => ({ promise: Promise.resolve() }))
    .mockImplementationOnce(() => ({ promise: Promise.reject({ name: 'RenderingCancelledException' }) }));
  await render();
  expect(page.render).toHaveBeenCalledTimes(2);
  expect(canvas.getContext().drawImage).not.toHaveBeenCalled();
  expect(canvas.dataset.rendered).toBeUndefined();
  expect(engine.hasExactCachedBitmap(0, 1)).toBe(false);
});
