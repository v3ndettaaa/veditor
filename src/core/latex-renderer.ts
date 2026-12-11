/**
 * Offline LaTeX Formula Renderer powered by bundled KaTeX
 *
 * - Renders live DOM previews synchronously via `katex.renderToString`.
 * - Rasterizes formulas to ultra-crisp 4x transparent PNG data URLs locally by
 *   inlining KaTeX's bundled `.woff2` fonts from the local app stylesheet into
 *   an isolated SVG `<foreignObject>` (zero network calls, zero canvas taint).
 * - Provides a clean Canvas2D fallback if DOM/SVG rasterization is unavailable.
 */

import katex from 'katex';

export interface LatexRenderOptions {
  latex: string;
  displayMode: boolean;
  color: string;
  fontSize: number;
  backgroundColor?: string;
  padding?: number;
}

export interface LatexRasterResult {
  pngDataUrl: string;
  /** Natural rendered dimensions in PDF page points (72 pt/in). */
  widthPt: number;
  heightPt: number;
}

export interface LatexValidationResult {
  valid: boolean;
  html: string;
  error?: string;
}

export interface LatexSymbolChip {
  label: string;
  snippet: string;
  /** Cursor offset from start of inserted snippet (optional). */
  cursorOffset?: number;
  category: 'common' | 'calculus' | 'greek' | 'matrix' | 'relations';
  titleEn: string;
  titleFa: string;
}

export const LATEX_SYMBOL_CHIPS: readonly LatexSymbolChip[] = [
  // Common
  { label: 'a/b', snippet: '\\frac{a}{b}', cursorOffset: 6, category: 'common', titleEn: 'Fraction', titleFa: 'کسر' },
  { label: '√x', snippet: '\\sqrt{x}', cursorOffset: 6, category: 'common', titleEn: 'Square root', titleFa: 'رادیکال' },
  { label: 'ⁿ√x', snippet: '\\sqrt[n]{x}', cursorOffset: 6, category: 'common', titleEn: 'Nth root', titleFa: 'ریشه nام' },
  { label: 'xⁿ', snippet: 'x^{n}', cursorOffset: 3, category: 'common', titleEn: 'Superscript / Power', titleFa: 'توان' },
  { label: 'xᵢ', snippet: 'x_{i}', cursorOffset: 3, category: 'common', titleEn: 'Subscript', titleFa: 'اندیس' },
  { label: '( )', snippet: '\\left(  \\right)', cursorOffset: 7, category: 'common', titleEn: 'Auto-sized parentheses', titleFa: 'پرانتز هوشمند' },
  { label: '|x|', snippet: '\\left| x \\right|', cursorOffset: 7, category: 'common', titleEn: 'Absolute value', titleFa: 'قدر مطلق' },
  { label: 'x̄', snippet: '\\vec{v}', cursorOffset: 5, category: 'common', titleEn: 'Vector arrow', titleFa: 'بردار' },

  // Calculus & Series
  { label: '∫', snippet: '\\int_{a}^{b} f(x)\\,dx', cursorOffset: 6, category: 'calculus', titleEn: 'Definite integral', titleFa: 'انتگرال معین' },
  { label: '∮', snippet: '\\oint_{C} ', cursorOffset: 10, category: 'calculus', titleEn: 'Contour integral', titleFa: 'انتگرال بسته' },
  { label: '∑', snippet: '\\sum_{i=1}^{n} ', cursorOffset: 15, category: 'calculus', titleEn: 'Summation', titleFa: 'مجموع (سیگما)' },
  { label: '∏', snippet: '\\prod_{i=1}^{n} ', cursorOffset: 16, category: 'calculus', titleEn: 'Product', titleFa: 'حاصل‌ضرب' },
  { label: 'lim', snippet: '\\lim_{x \\to \\infty} ', cursorOffset: 20, category: 'calculus', titleEn: 'Limit', titleFa: 'حد' },
  { label: 'd/dx', snippet: '\\frac{d}{dx}', cursorOffset: 12, category: 'calculus', titleEn: 'Derivative', titleFa: 'مشتق' },
  { label: '∂/∂x', snippet: '\\frac{\\partial f}{\\partial x}', cursorOffset: 15, category: 'calculus', titleEn: 'Partial derivative', titleFa: 'مشتق جزئی' },
  { label: '∞', snippet: '\\infty', category: 'calculus', titleEn: 'Infinity', titleFa: 'بی‌نهایت' },

  // Greek
  { label: 'α', snippet: '\\alpha', category: 'greek', titleEn: 'Alpha', titleFa: 'آلفا' },
  { label: 'β', snippet: '\\beta', category: 'greek', titleEn: 'Beta', titleFa: 'بتا' },
  { label: 'γ', snippet: '\\gamma', category: 'greek', titleEn: 'Gamma', titleFa: 'گاما' },
  { label: 'θ', snippet: '\\theta', category: 'greek', titleEn: 'Theta', titleFa: 'تتا' },
  { label: 'λ', snippet: '\\lambda', category: 'greek', titleEn: 'Lambda', titleFa: 'لاندا' },
  { label: 'π', snippet: '\\pi', category: 'greek', titleEn: 'Pi', titleFa: 'پی' },
  { label: 'σ', snippet: '\\sigma', category: 'greek', titleEn: 'Sigma', titleFa: 'سیگما' },
  { label: 'ω', snippet: '\\omega', category: 'greek', titleEn: 'Omega', titleFa: 'امگا' },
  { label: 'Δ', snippet: '\\Delta', category: 'greek', titleEn: 'Delta', titleFa: 'دلتا' },
  { label: 'Ω', snippet: '\\Omega', category: 'greek', titleEn: 'Capital Omega', titleFa: 'امگای بزرگ' },

  // Matrices & Cases
  {
    label: '[2×2]',
    snippet: '\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}',
    cursorOffset: 16,
    category: 'matrix',
    titleEn: '2×2 Matrix',
    titleFa: 'ماتریس ۲×۲',
  },
  {
    label: '[3×3]',
    snippet: '\\begin{bmatrix}\na & b & c \\\\\nd & e & f \\\\\ng & h & i\n\\end{bmatrix}',
    cursorOffset: 16,
    category: 'matrix',
    titleEn: '3×3 Bracket Matrix',
    titleFa: 'ماتریس ۳×۳',
  },
  {
    label: '{cases',
    snippet: '\\begin{cases}\nx & x \\ge 0 \\\\\n-x & x < 0\n\\end{cases}',
    cursorOffset: 14,
    category: 'matrix',
    titleEn: 'Piecewise cases',
    titleFa: 'تابع چندضابطه‌ای',
  },
  {
    label: 'det',
    snippet: '\\begin{vmatrix}\na & b \\\\\nc & d\n\\end{vmatrix}',
    cursorOffset: 16,
    category: 'matrix',
    titleEn: 'Determinant',
    titleFa: 'دترمینان',
  },

  // Relations & Logic
  { label: '±', snippet: '\\pm ', category: 'relations', titleEn: 'Plus-minus', titleFa: 'مثبت‌منفی' },
  { label: '×', snippet: '\\times ', category: 'relations', titleEn: 'Multiply', titleFa: 'ضرب' },
  { label: '·', snippet: '\\cdot ', category: 'relations', titleEn: 'Dot product', titleFa: 'ضرب نقطه‌ای' },
  { label: '≤', snippet: '\\le ', category: 'relations', titleEn: 'Less than or equal', titleFa: 'کوچک‌تر مساوی' },
  { label: '≥', snippet: '\\ge ', category: 'relations', titleEn: 'Greater than or equal', titleFa: 'بزرگ‌تر مساوی' },
  { label: '≠', snippet: '\\neq ', category: 'relations', titleEn: 'Not equal', titleFa: 'نامساوی' },
  { label: '≈', snippet: '\\approx ', category: 'relations', titleEn: 'Approximately', titleFa: 'تقریباً مساوی' },
  { label: '⇒', snippet: '\\Rightarrow ', category: 'relations', titleEn: 'Implies', titleFa: 'نتیجه می‌دهد' },
  { label: '∈', snippet: '\\in ', category: 'relations', titleEn: 'Element of', titleFa: 'عضو مجموعه' },
  { label: 'ℝ', snippet: '\\mathbb{R}', category: 'relations', titleEn: 'Real numbers', titleFa: 'اعداد حقیقی' },
];

export const LATEX_PRESET_TEMPLATES: readonly { labelEn: string; labelFa: string; latex: string }[] = [
  { labelEn: 'Quadratic', labelFa: 'درجه دو', latex: 'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' },
  { labelEn: 'Gaussian', labelFa: 'انتگرال گوسی', latex: '\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}' },
  { labelEn: 'Euler', labelFa: 'اتحاد اویلر', latex: 'e^{i\\pi} + 1 = 0' },
  { labelEn: 'Taylor', labelFa: 'سری تیلور', latex: 'f(x) = \\sum_{n=0}^{\\infty} \\frac{f^{(n)}(a)}{n!}(x-a)^n' },
];

/**
 * Validates and renders LaTeX to HTML synchronously via bundled KaTeX.
 */
export function renderLatexToHtml(latex: string, displayMode: boolean = true): LatexValidationResult {
  const source = (latex || '').trim();
  if (!source) {
    return { valid: false, html: '', error: 'Empty formula' };
  }
  try {
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      output: 'html',
      trust: false,
    });
    return { valid: true, html };
  } catch (err) {
    const fallbackHtml = katex.renderToString(source, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      output: 'html',
      trust: false,
    });
    const message = err instanceof Error ? err.message.replace(/^KaTeX parse error:\s*/i, '') : 'Invalid LaTeX syntax';
    return { valid: false, html: fallbackHtml, error: message };
  }
}

/**
 * Normalizes a LaTeX expression into a clean, single-line string suitable for
 * embedding as an invisible selectable/searchable PDF text layer (`3 Tr`) and
 * PDF annotation `/Contents`. Preserves full copy-paste fidelity while stripping
 * control characters and excess whitespace.
 */
export function latexToSelectableText(latex: string): string {
  return (latex || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
}

let cachedInlinedKatexCssPromise: Promise<string> | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Collects KaTeX CSS rules from local loaded stylesheets and inlines referenced
 * local `.woff2` font files as base64 data URIs ONCE per session so SVG foreignObject
 * rasterization is 100% offline, crisp, and never taints Canvas2D.
 */
async function getInlinedKatexCss(): Promise<string> {
  if (cachedInlinedKatexCssPromise) return cachedInlinedKatexCssPromise;

  cachedInlinedKatexCssPromise = (async () => {
    if (typeof document === 'undefined') return '';
    const collectedChunks: string[] = [];
    const fontUrlMap = new Map<string, string>();

    const sheets = Array.from(document.styleSheets || []);
    for (const sheet of sheets) {
      let rules: CSSRuleList | null = null;
      try {
        rules = sheet.cssRules;
      } catch (_) {
        continue;
      }
      if (!rules) continue;
      let isKatexSheet = false;
      for (let i = 0; i < rules.length; i++) {
        const text = rules[i].cssText || '';
        if (text.includes('.katex') || text.includes('KaTeX_')) {
          isKatexSheet = true;
          break;
        }
      }
      if (!isKatexSheet) continue;

      const baseHref = sheet.href || (typeof window !== 'undefined' ? window.location.href : '');
      for (let i = 0; i < rules.length; i++) {
        const cssText = rules[i].cssText || '';
        if (cssText.includes('.katex') || cssText.includes('KaTeX_')) {
          collectedChunks.push(cssText);
          // Collect local woff2 font URLs to inline
          const urlMatches = cssText.matchAll(/url\((['"]?)([^'")]+)\1\)/g);
          for (const match of urlMatches) {
            const rawUrl = match[2];
            if (!rawUrl || rawUrl.startsWith('data:')) continue;
            // Prioritize woff2 for compact, universally supported embedding
            if (rawUrl.includes('.woff2') || !rawUrl.includes('.ttf')) {
              try {
                const absUrl = baseHref ? new URL(rawUrl, baseHref).href : rawUrl;
                fontUrlMap.set(rawUrl, absUrl);
              } catch (_) {
                fontUrlMap.set(rawUrl, rawUrl);
              }
            }
          }
        }
      }
    }

    let css = collectedChunks.join('\n');
    if (!css) return '';

    // Fetch local bundled fonts in parallel and inline as base64 data URIs
    const replacements = await Promise.all(
      Array.from(fontUrlMap.entries()).map(async ([rawUrl, absUrl]) => {
        try {
          const resp = await fetch(absUrl);
          if (!resp.ok) return null;
          const buf = await resp.arrayBuffer();
          const mime = rawUrl.includes('.woff2')
            ? 'font/woff2'
            : rawUrl.includes('.woff')
              ? 'font/woff'
              : 'font/ttf';
          const dataUri = `data:${mime};base64,${arrayBufferToBase64(buf)}`;
          return { rawUrl, dataUri };
        } catch (_) {
          return null;
        }
      })
    );

    for (const rep of replacements) {
      if (!rep) continue;
      css = css.split(`url("${rep.rawUrl}")`).join(`url("${rep.dataUri}")`);
      css = css.split(`url('${rep.rawUrl}')`).join(`url("${rep.dataUri}")`);
      css = css.split(`url(${rep.rawUrl})`).join(`url("${rep.dataUri}")`);
    }

    return css;
  })();

  return cachedInlinedKatexCssPromise;
}

/**
 * Fallback Canvas2D renderer for environments without SVG foreignObject support.
 */
function rasterizeFallbackCanvas(opts: LatexRenderOptions): LatexRasterResult {
  const pad = opts.padding ?? 8;
  const fontSize = Math.max(10, opts.fontSize || 20);
  const text = (opts.latex || '').trim() || 'f(x)';
  const scale = 3;

  if (typeof document === 'undefined') {
    return {
      pngDataUrl: '',
      widthPt: Math.max(48, text.length * fontSize * 0.6 + pad * 2),
      heightPt: fontSize * 1.6 + pad * 2,
    };
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { pngDataUrl: '', widthPt: 100, heightPt: 40 };
  }
  ctx.font = `italic ${fontSize}px Georgia, "Times New Roman", serif`;
  const measured = ctx.measureText(text);
  const widthPt = Math.max(36, Math.ceil(measured.width) + pad * 2);
  const heightPt = Math.max(28, Math.ceil(fontSize * 1.55) + pad * 2);

  canvas.width = Math.ceil(widthPt * scale);
  canvas.height = Math.ceil(heightPt * scale);
  ctx.scale(scale, scale);

  if (opts.backgroundColor && opts.backgroundColor !== 'transparent') {
    ctx.fillStyle = opts.backgroundColor;
    ctx.beginPath();
    ctx.roundRect(0, 0, widthPt, heightPt, 6);
    ctx.fill();
  }

  ctx.fillStyle = opts.color || '#111827';
  ctx.font = `italic ${fontSize}px Georgia, "Times New Roman", serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pad, heightPt / 2);

  return {
    pngDataUrl: canvas.toDataURL('image/png'),
    widthPt,
    heightPt,
  };
}

/**
 * Renders a LaTeX formula into a crisp high-DPI PNG data URL with exact PDF-point dimensions.
 * Fully offline: uses locally bundled KaTeX HTML + inlined local `.woff2` fonts.
 */
export async function rasterizeLatexFormula(opts: LatexRenderOptions): Promise<LatexRasterResult> {
  if (typeof document === 'undefined') {
    return rasterizeFallbackCanvas(opts);
  }

  const { html } = renderLatexToHtml(opts.latex, opts.displayMode);
  if (!html) {
    return rasterizeFallbackCanvas(opts);
  }

  const fontSize = Math.max(10, Math.min(96, opts.fontSize || 22));
  const pad = Math.max(2, opts.padding ?? 8);
  const color = opts.color || '#111827';
  const bg = opts.backgroundColor && opts.backgroundColor !== 'transparent' ? opts.backgroundColor : 'transparent';

  // 1. Measure exact rendered formula bounding box in an offscreen DOM host
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '-99999px';
  host.style.visibility = 'hidden';
  host.style.pointerEvents = 'none';
  host.style.display = 'inline-block';
  host.style.whiteSpace = 'nowrap';
  host.style.fontSize = `${fontSize}px`;
  host.style.lineHeight = '1.25';
  host.style.padding = `${pad}px`;
  host.style.color = color;
  host.style.boxSizing = 'border-box';
  host.innerHTML = html;
  document.body.appendChild(host);

  let widthPt = 80;
  let heightPt = 36;
  try {
    const rect = host.getBoundingClientRect();
    // Add generous 4px breathing room so tall integrals/superscripts never clip
    widthPt = Math.max(28, Math.ceil(rect.width) + 6);
    heightPt = Math.max(24, Math.ceil(rect.height) + 6);
  } finally {
    host.remove();
  }

  try {
    const katexCss = await getInlinedKatexCss();
    const bgCss = bg !== 'transparent' ? `background:${bg};border-radius:6px;` : 'background:transparent;';

    // Wrap HTML in valid XHTML namespace inside SVG <foreignObject>
    const svgMarkup = `
      <svg xmlns="http://www.w3.org/2000/svg" width="${widthPt}" height="${heightPt}" viewBox="0 0 ${widthPt} ${heightPt}">
        <defs>
          <style type="text/css"><![CDATA[
            ${katexCss}
            .ve-latex-root {
              margin: 0;
              width: ${widthPt}px;
              height: ${heightPt}px;
              display: flex;
              align-items: center;
              justify-content: center;
              box-sizing: border-box;
              padding: ${pad}px;
              color: ${color};
              font-size: ${fontSize}px;
              line-height: 1.25;
              ${bgCss}
            }
            .ve-latex-root .katex-display {
              margin: 0 !important;
            }
          ]]></style>
        </defs>
        <foreignObject x="0" y="0" width="${widthPt}" height="${heightPt}">
          <div xmlns="http://www.w3.org/1999/xhtml" class="ve-latex-root">${html}</div>
        </foreignObject>
      </svg>
    `.trim();

    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = (err) => reject(err);
      el.src = svgDataUrl;
    });

    // Rasterize at 4x scale (288 DPI equivalent) for razor-sharp zoom & PDF printing
    const rasterScale = 4;
    const maxDim = 2400;
    const clampedScale = Math.min(
      rasterScale,
      maxDim / Math.max(1, widthPt),
      maxDim / Math.max(1, heightPt)
    );
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(widthPt * clampedScale));
    canvas.height = Math.max(1, Math.round(heightPt * clampedScale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return rasterizeFallbackCanvas(opts);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const pngDataUrl = canvas.toDataURL('image/png');
    return { pngDataUrl, widthPt, heightPt };
  } catch (_) {
    return rasterizeFallbackCanvas(opts);
  }
}
