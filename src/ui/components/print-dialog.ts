/**
 * Print Preview Studio & Zero-Lag Print Engine
 * Browser-grade split-pane preview studio with live sheet thumbnails, N-up layout (1 / 2 / 4),
 * Color / Grayscale / Dark modes, custom page ranges, annotation toggle, and async Blob printing.
 */

import { PDFDocument } from 'pdf-lib';
import { store } from '../../core/store';
import { pdfEngine } from '../../core/pdf-engine';
import { annotationEngine } from '../../annotations/engine';
import { renderPageFormValuesToCanvas } from '../../core/pdf-forms';
import { pdfExporter } from '../../io/export-pdf';
import { getIconSvg } from '../../utils/icons';
import { showToast } from './toast';
import { tr } from '../i18n';
import {
  READING_TINT_MODES,
  READING_TINT_PRESETS,
  createTintedPageCanvas,
  getReadingTintPreset,
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from '../../core/reading-tint';

import {
  parsePrintPageRange,
  groupPagesIntoSheets,
  buildPrintPageCss,
  type PrintPagesPerSheet
} from '../../core/print-utils';

export { parsePrintPageRange, groupPagesIntoSheets, type PrintPagesPerSheet };
export type PrintColorMode = 'color' | 'grayscale' | 'dark';

export interface PrintOptions {
  pageIndices: number[];
  includeAnnotations: boolean;
  dpi: 150 | 300;
  colorMode: PrintColorMode;
  readingTint?: ReadingTintMode;
  pagesPerSheet: PrintPagesPerSheet;
}

export interface RenderedSheetAsset {
  url: string;
  isObjectUrl: boolean;
  pngBytes: Uint8Array;
  width: number;
  height: number;
}

export interface ExecutePrintResult {
  opened: boolean;
  blockedBySandbox?: boolean;
  sheets: RenderedSheetAsset[];
  releaseSheets: () => void;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function canvasToPngAsset(canvas: HTMLCanvasElement): Promise<RenderedSheetAsset> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (blob) {
          const pngBytes = new Uint8Array(await blob.arrayBuffer());
          resolve({
            url: URL.createObjectURL(blob),
            isObjectUrl: true,
            pngBytes,
            width: canvas.width,
            height: canvas.height
          });
        } else {
          try {
            const dataUrl = canvas.toDataURL('image/png');
            const b64 = dataUrl.split(',')[1] || '';
            const bin = atob(b64);
            const pngBytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) pngBytes[i] = bin.charCodeAt(i);
            resolve({
              url: dataUrl,
              isObjectUrl: false,
              pngBytes,
              width: canvas.width,
              height: canvas.height
            });
          } catch (err) {
            reject(err);
          }
        }
      },
      'image/png'
    );
  });
}

async function renderSinglePrintPageCanvas(
  pageIdx: number,
  scale: number,
  includeAnnotations: boolean,
  colorMode: PrintColorMode,
  readingTint?: ReadingTintMode
): Promise<HTMLCanvasElement> {
  const userRot = store.pageRotations[pageIdx] || 0;
  const baseCanvas = document.createElement('canvas');
  await pdfEngine.renderPageAtScale(pageIdx, baseCanvas, scale, userRot);

  const effectiveTint: ReadingTintMode = readingTint
    ? normalizeReadingTint(readingTint)
    : (colorMode === 'dark' ? 'oled-dark' : 'normal');
  const isDarkCanvas = isDarkReadingTint(effectiveTint);

  let working = createTintedPageCanvas(baseCanvas, effectiveTint);

  if (includeAnnotations) {
    const ctx = working.getContext('2d');
    const doc = store.activeDocument;
    if (ctx && doc) {
      const anns = doc.annotations[pageIdx] || [];
      const layers = doc.layers[pageIdx] || [];
      if (anns.length > 0) {
        annotationEngine.setDarkModeOverride(isDarkCanvas);
        try {
          if (isDarkCanvas) {
            annotationEngine.renderAnnotationsToCanvas(ctx, pageIdx, scale, null, null, 'non-highlighter');
            ctx.save();
            ctx.globalCompositeOperation = 'screen';
            annotationEngine.renderAnnotationsToCanvas(ctx, pageIdx, scale, null, null, 'highlighter-only');
            ctx.restore();
          } else {
            annotationEngine.renderCommittedAnnotations(ctx, anns, layers, scale);
          }
        } finally {
          annotationEngine.setDarkModeOverride(null);
        }
      }
      await renderPageFormValuesToCanvas(ctx, pageIdx, scale, userRot);
    }
  }

  if (colorMode === 'grayscale') {
    const grayCanvas = document.createElement('canvas');
    grayCanvas.width = working.width;
    grayCanvas.height = working.height;
    const gctx = grayCanvas.getContext('2d');
    if (gctx) {
      gctx.filter = 'grayscale(1)';
      gctx.drawImage(working, 0, 0);
      gctx.filter = 'none';
      working = grayCanvas;
    }
  }

  return working;
}

async function composeSheetCanvas(
  sheetPages: number[],
  scale: number,
  pagesPerSheet: PrintPagesPerSheet,
  includeAnnotations: boolean,
  colorMode: PrintColorMode,
  readingTint?: ReadingTintMode
): Promise<HTMLCanvasElement> {
  if (pagesPerSheet === 1) {
    return renderSinglePrintPageCanvas(sheetPages[0], scale, includeAnnotations, colorMode, readingTint);
  }

  const pageCanvases: HTMLCanvasElement[] = [];
  for (let i = 0; i < sheetPages.length; i++) {
    pageCanvases.push(await renderSinglePrintPageCanvas(sheetPages[i], scale, includeAnnotations, colorMode, readingTint));
    if (i > 0 && i % 4 === 0) await nextAnimationFrame();
  }

  const refW = Math.max(1, pageCanvases[0]?.width || 800);
  const refH = Math.max(1, pageCanvases[0]?.height || 1035);
  const cols = 2;
  const rows = pagesPerSheet === 4 ? 2 : 1;
  const gap = Math.round(refW * 0.035);
  const margin = Math.round(refW * 0.045);

  const cellW = refW;
  const cellH = refH;
  const sheetW = margin * 2 + cols * cellW + (cols - 1) * gap;
  const sheetH = margin * 2 + rows * cellH + (rows - 1) * gap;

  const sheetCanvas = document.createElement('canvas');
  sheetCanvas.width = sheetW;
  sheetCanvas.height = sheetH;
  const sctx = sheetCanvas.getContext('2d');
  if (!sctx) return pageCanvases[0];

  const effectiveTint: ReadingTintMode = readingTint
    ? normalizeReadingTint(readingTint)
    : colorMode === 'dark'
      ? 'oled-dark'
      : 'normal';
  sctx.fillStyle = getReadingTintPreset(effectiveTint).pageBackdrop;
  sctx.fillRect(0, 0, sheetW, sheetH);

  pageCanvases.forEach((pCanvas, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const slotX = margin + col * (cellW + gap);
    const slotY = margin + row * (cellH + gap);
    const fit = Math.min(cellW / Math.max(1, pCanvas.width), cellH / Math.max(1, pCanvas.height));
    const drawW = pCanvas.width * fit;
    const drawH = pCanvas.height * fit;
    const drawX = slotX + (cellW - drawW) / 2;
    const drawY = slotY + (cellH - drawH) / 2;
    sctx.drawImage(pCanvas, drawX, drawY, drawW, drawH);
    pCanvas.width = 0;
    pCanvas.height = 0;
  });

  return sheetCanvas;
}

/** Builds a downloadable PDF byte buffer from formatted sheet assets. */
export async function buildPrintablePdfBytesFromSheets(
  sheets: RenderedSheetAsset[]
): Promise<Uint8Array | null> {
  if (sheets.length === 0) return null;
  const outDoc = await PDFDocument.create();
  for (const s of sheets) {
    const embedded = await outDoc.embedPng(s.pngBytes);
    const scalePt = 72 / 150;
    const wPt = Math.max(100, s.width * scalePt);
    const hPt = Math.max(100, s.height * scalePt);
    const page = outDoc.addPage([wPt, hPt]);
    page.drawImage(embedded, { x: 0, y: 0, width: wPt, height: hPt });
  }
  return outDoc.save();
}

function triggerBlobDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes as any], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Builds and triggers a downloadable PDF directly without async picker gesture expiration. */
export async function downloadPrintablePdfFromSheets(
  sheets: RenderedSheetAsset[],
  docName: string,
  prebuiltBytes?: Uint8Array | null
): Promise<void> {
  const pdfBytes = prebuiltBytes && prebuiltBytes.length > 0
    ? prebuiltBytes
    : await buildPrintablePdfBytesFromSheets(sheets);
  if (!pdfBytes || pdfBytes.length === 0) {
    throw new Error('No printable pages available');
  }
  const baseName = (docName || 'Document').replace(/\.pdf$/i, '');
  const filename = `${baseName}-printable.pdf`;
  const inSubframe = typeof window !== 'undefined' && window.self !== window.top;
  if (inSubframe || !('showSaveFilePicker' in window) || prebuiltBytes === undefined) {
    triggerBlobDownload(pdfBytes, filename);
    return;
  }
  await pdfExporter.saveToFile(pdfBytes, filename);
}

function removePrintDom(): void {
  document.getElementById('veditor-print-root')?.remove();
  document.getElementById('veditor-print-page-style')?.remove();
}

/**
 * Renders requested sheets into `#veditor-print-root` paired with `@media print` CSS,
 * calls `window.print()` directly (preserving main-window printer dialogs across Chrome,
 * Edge, Firefox, Safari, and extension tabs), and verifies `beforeprint` activation.
 */
export async function executeDocumentPrint(opts: PrintOptions): Promise<ExecutePrintResult> {
  const doc = store.activeDocument;
  const noopRelease = () => {};
  if (!doc || opts.pageIndices.length === 0) {
    return { opened: false, sheets: [], releaseSheets: noopRelease };
  }

  const sheetsSpec = groupPagesIntoSheets(opts.pageIndices, opts.pagesPerSheet);
  const rawScale = opts.dpi / 72;
  const effectiveScale = opts.pagesPerSheet === 4
    ? rawScale * 0.65
    : opts.pagesPerSheet === 2
      ? rawScale * 0.82
      : rawScale;

  const sheetAssets: RenderedSheetAsset[] = [];
  for (let i = 0; i < sheetsSpec.length; i++) {
    if (i > 0 && i % 4 === 0) await nextAnimationFrame();
    const sheetCanvas = await composeSheetCanvas(
      sheetsSpec[i],
      effectiveScale,
      opts.pagesPerSheet,
      opts.includeAnnotations,
      opts.colorMode,
      opts.readingTint
    );
    const asset = await canvasToPngAsset(sheetCanvas);
    sheetCanvas.width = 0;
    sheetCanvas.height = 0;
    sheetAssets.push(asset);
  }

  let released = false;
  const releaseSheets = () => {
    if (released) return;
    released = true;
    removePrintDom();
    for (const asset of sheetAssets) {
      if (asset.isObjectUrl) URL.revokeObjectURL(asset.url);
    }
  };

  if (sheetAssets.length === 0) {
    return { opened: false, sheets: [], releaseSheets };
  }

  removePrintDom();

  const isLandscape = opts.pagesPerSheet === 2;
  const styleEl = document.createElement('style');
  styleEl.id = 'veditor-print-page-style';
  styleEl.textContent = buildPrintPageCss(isLandscape, opts.colorMode === 'dark');
  document.head.appendChild(styleEl);

  const printRoot = document.createElement('div');
  printRoot.id = 'veditor-print-root';
  printRoot.setAttribute('aria-hidden', 'true');
  for (const asset of sheetAssets) {
    const sheetDiv = document.createElement('div');
    sheetDiv.className = 'veditor-print-sheet';
    const img = document.createElement('img');
    img.src = asset.url;
    img.alt = '';
    sheetDiv.appendChild(img);
    printRoot.appendChild(sheetDiv);
  }
  document.body.appendChild(printRoot);

  const imgs = Array.from(printRoot.querySelectorAll('img'));
  await Promise.all(
    imgs.map(async (img) => {
      if (!img.complete) {
        await new Promise<void>((res) => {
          img.onload = () => res();
          img.onerror = () => res();
        });
      }
      if (typeof img.decode === 'function') {
        await img.decode().catch(() => {});
      }
    })
  );

  let beforePrintFired = false;
  let afterPrintFired = false;
  const onBeforePrint = () => {
    beforePrintFired = true;
  };
  const onAfterPrint = () => {
    afterPrintFired = true;
    window.removeEventListener('beforeprint', onBeforePrint);
    releaseSheets();
  };
  window.addEventListener('beforeprint', onBeforePrint, { once: true });
  window.addEventListener('afterprint', onAfterPrint, { once: true });

  let printThrew = false;
  try {
    window.focus?.();
    window.print();
  } catch (err) {
    printThrew = true;
    console.warn('window.print() threw:', err);
  }

  if (!beforePrintFired && !printThrew) {
    await new Promise<void>(r => setTimeout(r, 120));
  }

  if (printThrew || !beforePrintFired) {
    window.removeEventListener('beforeprint', onBeforePrint);
    window.removeEventListener('afterprint', onAfterPrint);
    removePrintDom();
    return {
      opened: false,
      blockedBySandbox: true,
      sheets: sheetAssets,
      releaseSheets
    };
  }

  if (!afterPrintFired) {
    window.setTimeout(() => {
      releaseSheets();
    }, 60_000);
  }

  return {
    opened: true,
    sheets: sheetAssets,
    releaseSheets
  };
}

let printInFlight = false;

/** Shows a clean recovery modal when the browser/iframe blocks window.print(), pre-baking PDF bytes so download is instant. */
function showPrintFallbackModal(docName: string, sheets: RenderedSheetAsset[], releaseSheets: () => void): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let closed = false;
  let prebuiltBytes: Uint8Array | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKey, true);
    releaseSheets();
    const overlay = host.querySelector<HTMLElement>('.modal-overlay');
    if (overlay) {
      overlay.classList.add('is-closing');
      window.setTimeout(() => host.remove(), 165);
    } else {
      host.remove();
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    }
  };
  window.addEventListener('keydown', onKey, true);

  host.innerHTML = `
    <div class="modal-overlay" id="print-fallback-overlay">
      <div class="modal-dialog form-dialog print-theme-dialog" role="dialog" aria-modal="true" aria-label="${tr('Print Recovery', 'نسخه آماده چاپ')}">
        <div class="panel-header">
          <span>${getIconSvg('printer', 15)} ${tr('Download Print-Ready PDF', 'دانلود نسخه آماده چاپ (PDF)')}</span>
          <button type="button" id="print-fallback-close" class="icon-btn" aria-label="${tr('Close', 'بستن')}">${getIconSvg('close', 14)}</button>
        </div>
        <div class="form-dialog-body">
          <div class="print-sandbox-notice" role="alert">
            <div class="print-sandbox-notice-msg">
              ${getIconSvg('alertTriangle', 15)}
              <span>${tr(
                'Your browser or embedded preview frame blocked the system print dialog. Download the print-ready PDF file directly to print it.',
                'مرورگر یا قاب پیش‌نمایش اجازه باز شدن پنجره چاپ سیستم را نداد. نسخه آماده چاپ (PDF) را دانلود و چاپ کنید.'
              )}</span>
            </div>
          </div>
          <div class="form-actions">
            <button type="button" id="print-fallback-cancel" class="header-btn">${tr('Cancel', 'بستن')}</button>
            <button type="button" id="print-fallback-pdf-btn" class="header-btn primary">
              ${getIconSvg('download', 14)}
              <span id="print-fallback-btn-label">${tr('Preparing PDF…', 'در حال آماده‌سازی PDF…')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  const btn = host.querySelector<HTMLButtonElement>('#print-fallback-pdf-btn');
  const btnLabel = host.querySelector<HTMLElement>('#print-fallback-btn-label');
  if (btn) btn.disabled = true;

  void buildPrintablePdfBytesFromSheets(sheets)
    .then((bytes) => {
      if (closed) return;
      prebuiltBytes = bytes;
      if (btn) btn.disabled = !bytes;
      if (btnLabel) btnLabel.textContent = tr('Download Print-Ready PDF', 'دانلود نسخه آماده چاپ (PDF)');
    })
    .catch(() => {
      if (closed) return;
      if (btn) btn.disabled = false;
      if (btnLabel) btnLabel.textContent = tr('Download Print-Ready PDF', 'دانلود نسخه آماده چاپ (PDF)');
    });

  host.querySelector('#print-fallback-close')?.addEventListener('click', cleanup);
  host.querySelector('#print-fallback-cancel')?.addEventListener('click', cleanup);
  host.querySelector('#print-fallback-overlay')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'print-fallback-overlay') cleanup();
  });

  btn?.addEventListener('click', async () => {
    try {
      if (prebuiltBytes && prebuiltBytes.length > 0) {
        const baseName = (docName || 'Document').replace(/\.pdf$/i, '');
        triggerBlobDownload(prebuiltBytes, `${baseName}-printable.pdf`);
      } else {
        await downloadPrintablePdfFromSheets(sheets, docName);
      }
      showToast(tr('Print-ready PDF saved', 'نسخه آماده چاپ (PDF) ذخیره شد'), 'success');
      cleanup();
    } catch (err: any) {
      showToast(tr(`Export failed: ${err?.message || err}`, `خطا در خروجی: ${err?.message || err}`), 'error');
    }
  });
}

async function runDirectBrowserPrint(
  docName: string,
  pageCount: number,
  colorMode: PrintColorMode,
  readingTint: ReadingTintMode = 'normal'
): Promise<void> {
  if (printInFlight) return;
  printInFlight = true;
  showToast(tr('Preparing print sheets…', 'در حال آماده‌سازی صفحات برای چاپ…'), 'progress');
  try {
    const pageIndices = Array.from({ length: pageCount }, (_, i) => i);
    const result = await executeDocumentPrint({
      pageIndices,
      includeAnnotations: true,
      dpi: 150,
      colorMode,
      readingTint,
      pagesPerSheet: 1
    });
    if (result.opened) {
      showToast(tr('Print dialog ready', 'پنجره چاپ آماده شد'), 'success');
    } else if (result.blockedBySandbox) {
      showPrintFallbackModal(docName, result.sheets, result.releaseSheets);
    }
  } catch (err: any) {
    showToast(tr(`Print failed: ${err?.message || err}`, `خطا در چاپ: ${err?.message || err}`), 'error');
  } finally {
    printInFlight = false;
  }
}

/**
 * Triggers printing with optional Reading Tint selection (Normal, Sepia, Soft Cream,
 * Soft Dark, OLED Dark) and optional Grayscale mode before invoking system print.
 */
export function openPrintDialog(): void {
  const doc = store.activeDocument;
  if (!doc) {
    showToast(tr('Open a PDF document before printing', 'ابتدا یک سند PDF باز کنید'), 'error');
    return;
  }
  if (printInFlight) return;

  const activeTint = store.readingTint;
  let applyTint = false;
  let selectedTint: ReadingTintMode = activeTint !== 'normal' ? activeTint : 'sepia';
  let grayscale = false;

  const host = document.createElement('div');
  document.body.appendChild(host);
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKey, true);
    const overlay = host.querySelector<HTMLElement>('.modal-overlay');
    if (overlay) {
      overlay.classList.add('is-closing');
      window.setTimeout(() => host.remove(), 165);
    } else {
      host.remove();
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    }
  };
  window.addEventListener('keydown', onKey, true);

  const activePreset = READING_TINT_PRESETS[activeTint];
  const descText = activeTint !== 'normal'
    ? tr(
        `Reading tint "${activePreset.labelEn}" is currently active. Original crisp white paper is used by default; enable the switch below if you want to include a reading tint in print.`,
        `رنگ مطالعه «${activePreset.labelFa}» هم‌اکنون فعال است. به صورت پیش‌فرض کاغذ سفید اصلی چاپ می‌شود؛ در صورت تمایل تیک زیر را برای اعمال رنگ مطالعه فعال کنید.`
      )
    : tr(
        'Choose your print appearance before opening the system print dialog:',
        'پیش از باز شدن پنجره چاپ سیستم، ظاهر صفحات چاپی را تنظیم کنید:'
      );

  host.innerHTML = `
    <div class="modal-overlay" id="print-theme-overlay">
      <div class="modal-dialog form-dialog print-theme-dialog" role="dialog" aria-modal="true" aria-label="${tr('Print Appearance', 'حالت چاپ صفحات')}">
        <div class="print-dialog-head">
          <div class="print-dialog-icon" aria-hidden="true">${getIconSvg('printer', 20)}</div>
          <div class="print-dialog-head-copy">
            <h3 class="print-dialog-title">${tr('Print Appearance', 'حالت چاپ صفحات')}</h3>
            <p class="print-theme-desc">${descText}</p>
          </div>
          <button type="button" id="print-theme-close" class="print-dialog-close" title="${tr('Close', 'بستن')}" aria-label="${tr('Close', 'بستن')}">${getIconSvg('close', 14)}</button>
        </div>

        <div class="form-dialog-body print-theme-body">
          <div class="print-preview-strip" id="print-preview-strip" aria-hidden="true">
            <div class="print-preview-sheet" id="print-preview-sheet" style="--pv-bg:#ffffff;--pv-ink:#1e293b;">
              <div class="print-preview-sheet-hero"></div>
              <div class="print-preview-sheet-line is-w1"></div>
              <div class="print-preview-sheet-line is-w2"></div>
              <div class="print-preview-sheet-line is-w3"></div>
            </div>
            <div class="print-preview-meta">
              <span class="print-preview-label">${tr('Output preview', 'پیش‌نمایش خروجی')}</span>
              <span class="print-preview-value" id="print-preview-summary">${tr('Original crisp white · Color', 'کاغذ سفید اصلی · رنگی')}</span>
            </div>
          </div>

          <div class="print-options-stack">
            <div class="print-option-group">
              <label class="saveas-toggle-row print-tint-toggle-row" for="print-apply-tint-toggle">
                <span class="saveas-toggle-copy">
                  <span class="saveas-toggle-title">${tr('Apply reading tint when printing', 'اعمال رنگ مطالعه هنگام چاپ')}</span>
                  <span class="saveas-toggle-desc">${tr('Optional: print with Sepia, Soft Cream, Soft Dark, or OLED Dark paper tone', 'اختیاری: چاپ صفحات با رنگ سپیا، کرم، دارک ملایم یا OLED معکوس')}</span>
                </span>
                <span class="saveas-switch">
                  <input id="print-apply-tint-toggle" type="checkbox" role="switch" />
                  <span class="saveas-switch-track" aria-hidden="true"></span>
                </span>
              </label>

              <div class="saveas-tint-picker print-tint-picker" id="print-tint-rail" hidden>
                <div class="saveas-tint-meta-row">
                  <span class="saveas-tint-meta-label">${tr('Paper tone', 'رنگ صفحه')}</span>
                  <span class="saveas-tint-active-name" id="print-tint-active-name">${tr(READING_TINT_PRESETS[selectedTint].labelEn, READING_TINT_PRESETS[selectedTint].labelFa)}</span>
                </div>
                <div class="saveas-tint-rail print-tint-rail" role="radiogroup" aria-label="${tr('Reading tint', 'رنگ مطالعه')}">
                  ${READING_TINT_MODES.map((mode) => {
                    const preset = READING_TINT_PRESETS[mode];
                    const isSelected = selectedTint === mode;
                    const fullLabel = tr(preset.labelEn, preset.labelFa);
                    return `
                      <button
                        type="button"
                        role="radio"
                        aria-checked="${isSelected ? 'true' : 'false'}"
                        aria-label="${fullLabel}"
                        title="${fullLabel}"
                        class="saveas-tint-btn ${isSelected ? 'active' : ''}"
                        data-print-tint="${mode}"
                        style="--swatch-bg:${preset.swatchBg};--swatch-fg:${preset.swatchFg};"
                      >
                        <span class="saveas-tint-check" aria-hidden="true">${getIconSvg('check', 12)}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>
            </div>

            <label class="saveas-toggle-row print-tint-toggle-row" for="print-grayscale-toggle">
              <span class="saveas-toggle-copy">
                <span class="saveas-toggle-title">${tr('Grayscale (Black & White)', 'چاپ سیاه‌وسفید (Grayscale)')}</span>
                <span class="saveas-toggle-desc">${tr('Saves color ink while keeping crisp text and diagrams', 'صرفه‌جویی در جوهر رنگی با حفظ وضوح متن و نمودارها')}</span>
              </span>
              <span class="saveas-switch">
                <input id="print-grayscale-toggle" type="checkbox" role="switch" />
                <span class="saveas-switch-track" aria-hidden="true"></span>
              </span>
            </label>
          </div>
        </div>

        <div class="print-dialog-footer">
          <button type="button" id="print-theme-cancel" class="app-dialog-btn is-secondary">${tr('Cancel', 'انصراف')}</button>
          <button type="button" id="print-choice-submit" class="app-dialog-btn is-primary">
            ${getIconSvg('printer', 15)}
            <span>${tr('Print Document', 'چاپ سند')}</span>
          </button>
        </div>
      </div>
    </div>
  `;

  const tintToggle = host.querySelector<HTMLInputElement>('#print-apply-tint-toggle');
  const tintRail = host.querySelector<HTMLElement>('#print-tint-rail');
  const tintActiveName = host.querySelector<HTMLElement>('#print-tint-active-name');
  const grayToggle = host.querySelector<HTMLInputElement>('#print-grayscale-toggle');
  const previewSheet = host.querySelector<HTMLElement>('#print-preview-sheet');
  const previewSummary = host.querySelector<HTMLElement>('#print-preview-summary');

  const syncPrintPreview = (modeOverride?: ReadingTintMode) => {
    const effectiveMode: ReadingTintMode = applyTint ? (modeOverride ?? selectedTint) : 'normal';
    const preset = READING_TINT_PRESETS[effectiveMode];
    if (previewSheet) {
      previewSheet.style.setProperty('--pv-bg', effectiveMode === 'normal' ? '#ffffff' : preset.swatchBg);
      previewSheet.style.setProperty('--pv-ink', effectiveMode === 'normal' ? '#1e293b' : preset.swatchFg);
      previewSheet.classList.toggle('is-grayscale', grayscale);
    }
    if (previewSummary) {
      const toneLabel =
        effectiveMode === 'normal'
          ? tr('Original crisp white', 'کاغذ سفید اصلی')
          : tr(preset.labelEn, preset.labelFa);
      const colorLabel = grayscale ? tr('Grayscale', 'سیاه‌وسفید') : tr('Color', 'رنگی');
      previewSummary.textContent = `${toneLabel} · ${colorLabel}`;
    }
  };

  const updatePrintTintLabel = (mode: ReadingTintMode) => {
    if (!tintActiveName) return;
    const preset = READING_TINT_PRESETS[mode];
    tintActiveName.textContent = tr(preset.labelEn, preset.labelFa);
  };

  syncPrintPreview();

  tintToggle?.addEventListener('change', () => {
    applyTint = tintToggle.checked;
    if (tintRail) tintRail.hidden = !applyTint;
    syncPrintPreview();
  });

  host.querySelectorAll<HTMLButtonElement>('[data-print-tint]').forEach((btn) => {
    btn.addEventListener('mouseenter', () => {
      const mode = btn.getAttribute('data-print-tint') as ReadingTintMode | null;
      if (mode) {
        updatePrintTintLabel(mode);
        syncPrintPreview(mode);
      }
    });
    btn.addEventListener('mouseleave', () => {
      updatePrintTintLabel(selectedTint);
      syncPrintPreview();
    });
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-print-tint') as ReadingTintMode | null;
      if (!mode) return;
      selectedTint = mode;
      applyTint = mode !== 'normal';
      if (tintToggle) tintToggle.checked = applyTint;
      host.querySelectorAll<HTMLButtonElement>('[data-print-tint]').forEach((el) => {
        const isSel = el.getAttribute('data-print-tint') === mode;
        el.classList.toggle('active', isSel);
        el.setAttribute('aria-checked', isSel ? 'true' : 'false');
      });
      updatePrintTintLabel(mode);
      syncPrintPreview();
    });
  });

  grayToggle?.addEventListener('change', () => {
    grayscale = grayToggle.checked;
    syncPrintPreview();
  });

  host.querySelector('#print-theme-close')?.addEventListener('click', cleanup);
  host.querySelector('#print-theme-cancel')?.addEventListener('click', cleanup);
  host.querySelector('#print-theme-overlay')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'print-theme-overlay') cleanup();
  });

  host.querySelector('#print-choice-submit')?.addEventListener('click', () => {
    const finalTint: ReadingTintMode = applyTint ? selectedTint : 'normal';
    const finalColorMode: PrintColorMode = grayscale
      ? 'grayscale'
      : (isDarkReadingTint(finalTint) ? 'dark' : 'color');
    cleanup();
    void runDirectBrowserPrint(doc.name, doc.pageCount, finalColorMode, finalTint);
  });
}

