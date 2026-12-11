import { describe, expect, it } from 'vitest';
import {
  READING_TINT_MODES,
  READING_TINT_PRESETS,
  isDarkReadingTint,
  normalizeReadingTint,
  resolveActiveReadingTint,
} from '../src/core/reading-tint';
import {
  DEFAULT_GUIDES_SETTINGS,
  normalizeGuidesSettings,
  resolveSmartSnapConfig,
} from '../src/core/guides-config';
import {
  computeSmartMoveGuides,
  computeSmartResizeGuides,
  computeMultiAlignDeltas,
} from '../src/utils/smart-guides';
import fs from 'node:fs';
import path from 'node:path';
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFStream } from 'pdf-lib';
import {
  normalizeAngleDeg,
  snapRulerAngle,
  projectPointToRulerEdge,
  formatRulerDistance,
  computeRulerTicks,
  computeResizedRulerGeometry,
  RULER_MIN_LENGTH,
  RULER_MAX_LENGTH,
} from '../src/utils/ruler-geometry';
import {
  renderLatexToHtml,
  latexToSelectableText,
  LATEX_SYMBOL_CHIPS,
  LATEX_PRESET_TEMPLATES,
} from '../src/core/latex-renderer';
import { PDFExporter } from '../src/io/export-pdf';
import type { Annotation, DocumentSession, LatexAnnotation } from '../src/core/types';

function makeRect(id: string, x: number, y: number, width: number, height: number): Annotation {
  return {
    id,
    type: 'rectangle',
    pageIndex: 0,
    layerId: 'layer-default',
    box: { x, y, width, height },
    strokeColor: '#2563eb',
    fillColor: 'transparent',
    strokeWidth: 2,
    strokeStyle: 'solid',
    opacity: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Reading Tints presets & helpers', () => {
  it('defines all 5 requested presets in order with bilingual labels', () => {
    expect(READING_TINT_MODES).toEqual(['normal', 'sepia', 'cream', 'soft-dark', 'oled-dark']);
    for (const mode of READING_TINT_MODES) {
      const p = READING_TINT_PRESETS[mode];
      expect(p.id).toBe(mode);
      expect(p.labelEn.length).toBeGreaterThan(0);
      expect(p.labelFa.length).toBeGreaterThan(0);
    }
  });

  it('classifies dark reading tints and normalizes legacy values cleanly', () => {
    expect(isDarkReadingTint('normal')).toBe(false);
    expect(isDarkReadingTint('sepia')).toBe(false);
    expect(isDarkReadingTint('cream')).toBe(false);
    expect(isDarkReadingTint('soft-dark')).toBe(true);
    expect(isDarkReadingTint('oled-dark')).toBe(true);

    expect(normalizeReadingTint('sepia')).toBe('sepia');
    expect(normalizeReadingTint('unknown-mode')).toBe('normal');
    expect(resolveActiveReadingTint(undefined, true)).toBe('oled-dark');
    expect(resolveActiveReadingTint('cream', true)).toBe('cream');
  });
});

describe('Guides & Snapping configuration', () => {
  it('normalizes partial guide settings and resolves magnetic snap strengths cleanly', () => {
    const offMaster = normalizeGuidesSettings({ enabled: false, smartPageCenter: true });
    expect(offMaster.enabled).toBe(false);
    expect(offMaster.smartPageCenter).toBe(true);

    const custom = normalizeGuidesSettings({ enabled: true, smartEqualSpacing: false, smartSnapStrength: 'strong' });
    expect(custom.smartEqualSpacing).toBe(false);
    expect(custom.smartSnapStrength).toBe('strong');
    expect(custom.rulerEdgeSnap).toBe(true);

    const offCfg = resolveSmartSnapConfig('off');
    const subtleCfg = resolveSmartSnapConfig('subtle');
    const balancedCfg = resolveSmartSnapConfig('balanced');
    const strongCfg = resolveSmartSnapConfig('strong');
    expect(offCfg.applySnap).toBe(false);
    expect(subtleCfg.applySnap).toBe(true);
    expect(subtleCfg.thresholdPx).toBeLessThan(balancedCfg.thresholdPx);
    expect(balancedCfg.thresholdPx).toBeLessThan(strongCfg.thresholdPx);
  });
});

describe('Smart Object Guidelines & Multi-Align Engine', () => {
  it('snaps moving object to page horizontal & vertical center and respects Alt bypass and Master Switch', () => {
    const moving = { x: 248, y: 348, width: 100, height: 100 }; // center (298, 398) near (300, 400)
    const snapped = computeSmartMoveGuides(moving, [], new Set(), { width: 600, height: 800 }, 1, DEFAULT_GUIDES_SETTINGS, false);
    expect(snapped.snapDx).toBeCloseTo(2, 5);
    expect(snapped.snapDy).toBeCloseTo(2, 5);
    expect(snapped.lines.length).toBeGreaterThanOrEqual(1);
    expect(snapped.lines.length).toBeLessThanOrEqual(2);

    const bypassed = computeSmartMoveGuides(moving, [], new Set(), { width: 600, height: 800 }, 1, DEFAULT_GUIDES_SETTINGS, true);
    expect(bypassed.snapDx).toBe(0);
    expect(bypassed.snapDy).toBe(0);
    expect(bypassed.lines).toHaveLength(0);

    const masterOff = computeSmartMoveGuides(moving, [], new Set(), { width: 600, height: 800 }, 1, { ...DEFAULT_GUIDES_SETTINGS, enabled: false }, false);
    expect(masterOff.snapDx).toBe(0);
    expect(masterOff.lines).toHaveLength(0);
  });

  it('snaps moving object to sibling edges and detects equal spacing cleanly', () => {
    const a = makeRect('a', 40, 100, 80, 60);  // right = 120
    const b = makeRect('b', 160, 100, 80, 60); // gap = 40, right = 240
    // Place moving box near x = 282 (gap = 42, within threshold of 40) and y = 102 (near top 100)
    const moving = { x: 282, y: 102, width: 80, height: 60 };
    const res = computeSmartMoveGuides(moving, [a, b], new Set(), { width: 600, height: 800 }, 1, DEFAULT_GUIDES_SETTINGS, false);
    expect(res.snapDx).toBeCloseTo(-2, 4);
    expect(res.snapDy).toBeCloseTo(-2, 4);
    expect(res.spacing.length).toBeGreaterThanOrEqual(1);
  });

  it('snaps resizing edges to sibling edges', () => {
    const sibling = makeRect('s', 200, 50, 100, 60); // right = 300
    const box = { x: 100, y: 150, width: 198, height: 80 }; // right = 298 -> snap +2 to 300
    const res = computeSmartResizeGuides(box, 'e', [sibling], new Set(), { width: 600, height: 800 }, 1, DEFAULT_GUIDES_SETTINGS, false);
    expect(res.box.width).toBeCloseTo(200, 4);
    expect(res.guides.lines.length).toBeGreaterThanOrEqual(1);
  });

  it('computes exact multi-selection alignment & horizontal distribution deltas', () => {
    const a = makeRect('a', 10, 20, 40, 40);
    const b = makeRect('b', 120, 50, 40, 40);
    const c = makeRect('c', 210, 90, 40, 40);

    const alignLeft = computeMultiAlignDeltas([a, b, c], 'left');
    expect(alignLeft.get('a')?.dx ?? 0).toBe(0);
    expect(alignLeft.get('b')?.dx).toBe(-110);
    expect(alignLeft.get('c')?.dx).toBe(-200);

    // Span 10..250 = 240, total widths = 120, free = 120 -> 2 equal gaps of 60 -> b.x should be 10 + 40 + 60 = 110
    const distX = computeMultiAlignDeltas([a, b, c], 'distribute-x');
    expect(distX.get('b')?.dx).toBeCloseTo(-10, 5);
  });
});

describe('Virtual Ruler geometry & magnetic snapping', () => {
  it('normalizes angles and snaps to 15-degree magnetic detents unless bypassed', () => {
    expect(normalizeAngleDeg(190)).toBe(-170);
    expect(normalizeAngleDeg(-180)).toBe(180);

    expect(snapRulerAngle(43.8, true, false)).toBe(45);
    expect(snapRulerAngle(89.1, true, false)).toBe(90);
    expect(snapRulerAngle(43.8, true, true)).toBeCloseTo(43.8, 5);
    expect(snapRulerAngle(43.8, false, false)).toBeCloseTo(43.8, 5);
  });

  it('projects near-edge pointer coordinates onto the ruler straightedge', () => {
    const ruler = {
      cx: 400,
      cy: 300,
      angleDeg: 0,
      length: 500,
      thickness: 64,
    };
    // Top edge sits at y = 300 - 32 = 268. Point at (450, 260) is 8px outside -> snaps to (450, 268)
    const snap = projectPointToRulerEdge(450, 260, ruler, 24, null);
    expect(snap.snapped).toBe(true);
    expect(snap.edge).toBe('top');
    expect(snap.x).toBeCloseTo(450, 4);
    expect(snap.y).toBeCloseTo(268, 4);

    // Far point does not snap
    const far = projectPointToRulerEdge(450, 120, ruler, 24, null);
    expect(far.snapped).toBe(false);
  });

  it('formats distances accurately in cm, in, and pt and builds calibrated ticks', () => {
    expect(formatRulerDistance(72, 1.0, 'in')).toBe('1.00 in');
    expect(formatRulerDistance(72, 1.0, 'pt')).toBe('72 pt');
    expect(formatRulerDistance(72 / 2.54, 1.0, 'cm')).toBe('1.0 cm');

    const ticks = computeRulerTicks(400, 1.0, 'cm');
    expect(ticks.length).toBeGreaterThan(10);
    expect(ticks.some((tk) => tk.kind === 'major' && tk.label === '0')).toBe(true);
  });
  it('resizes ruler smoothly from either end while anchoring the opposite end', () => {
    const origin = { cx: 400, cy: 300, length: 500, angleDeg: 0 };
    // Right end dragged +100px -> length becomes 600, left end stays at 400 - 250 = 150
    const right = computeResizedRulerGeometry(origin, 'right', 100, 0);
    expect(right.length).toBe(600);
    expect(right.cx - right.length / 2).toBeCloseTo(150, 4);
    expect(right.cy).toBeCloseTo(300, 4);

    // Left end dragged -80px -> length becomes 580, right end stays at 400 + 250 = 650
    const left = computeResizedRulerGeometry(origin, 'left', -80, 0);
    expect(left.length).toBe(580);
    expect(left.cx + left.length / 2).toBeCloseTo(650, 4);

    // Clamps to min and max bounds
    expect(computeResizedRulerGeometry(origin, 'right', -9999, 0).length).toBe(RULER_MIN_LENGTH);
    expect(computeResizedRulerGeometry(origin, 'right', 9999, 0).length).toBe(RULER_MAX_LENGTH);

    // Works cleanly at 90° rotation (vertical ruler dragged downward along +Y)
    const vertical = computeResizedRulerGeometry({ cx: 400, cy: 300, length: 500, angleDeg: 90 }, 'right', 0, 100);
    expect(vertical.length).toBe(600);
    expect(vertical.cx).toBeCloseTo(400, 4);
    expect(vertical.cy).toBeCloseTo(350, 4);
  });

  it('keeps virtual ruler hidden by default and strictly below modal overlays in CSS', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/ui/styles/main.css'), 'utf8');
    expect(css).toMatch(/\.virtual-ruler\.is-hidden[\s\S]*?display:\s*none\s*!important/);
    const rulerMatch = css.match(/\.virtual-ruler\s*\{[\s\S]*?z-index:\s*(\d+)/);
    const modalMatch = css.match(/\.modal-overlay\s*\{[\s\S]*?z-index:\s*(\d+)/);
    expect(rulerMatch).not.toBeNull();
    expect(modalMatch).not.toBeNull();
    expect(Number(rulerMatch![1])).toBeLessThan(Number(modalMatch![1]));
  });
});

describe('Offline LaTeX renderer (KaTeX) & selectable PDF export', () => {
  it('renders valid formulas synchronously to KaTeX HTML', () => {
    const res = renderLatexToHtml('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', true);
    expect(res.valid).toBe(true);
    expect(res.html).toContain('katex');
    expect(res.error).toBeUndefined();
  });

  it('reports invalid syntax gracefully without throwing', () => {
    const res = renderLatexToHtml('\\frac{1}{', true);
    expect(res.valid).toBe(false);
    expect(typeof res.error).toBe('string');
    expect(res.error!.length).toBeGreaterThan(0);
  });

  it('normalizes formulas into clean selectable PDF text strings', () => {
    expect(latexToSelectableText('  x = \\frac{1}{2}\n + y  ')).toBe('x = \\frac{1}{2} + y');
  });

  it('ships complete symbol chips and preset templates', () => {
    expect(LATEX_SYMBOL_CHIPS.length).toBeGreaterThanOrEqual(25);
    expect(LATEX_PRESET_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    for (const tpl of LATEX_PRESET_TEMPLATES) {
      expect(renderLatexToHtml(tpl.latex, true).valid).toBe(true);
    }
  });

  it('embeds invisible selectable PDF text for LaTeX formulas in both non-flattened and flattened exports without duplicating on re-save', async () => {
    const basePdf = await PDFDocument.create();
    basePdf.addPage([612, 792]);
    const baseBytes = await basePdf.save();

    const latexAnn: LatexAnnotation = {
      id: 'ltx-1',
      type: 'latex',
      pageIndex: 0,
      layerId: 'layer-default',
      latex: 'E = mc^2',
      displayMode: true,
      color: '#111827',
      fontSize: 22,
      backgroundColor: 'transparent',
      box: { x: 100, y: 120, width: 140, height: 42 },
      opacity: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const makeSession = (fileData: Uint8Array): DocumentSession => ({
      id: 'doc-latex-test',
      name: 'formula.pdf',
      fileData,
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: { 0: [latexAnn] },
      layers: { 0: [{ id: 'layer-default', name: 'Default', visible: true, locked: false, opacity: 1, order: 0 }] },
      activePageIndex: 0,
      createdAt: 1,
      lastModifiedAt: Date.now(),
    });

    const countLatexTextStreams = async (bytes: Uint8Array): Promise<number> => {
      const loaded = await PDFDocument.load(bytes);
      const page = loaded.getPages()[0];
      const raw = page.node.get(PDFName.of('Contents'));
      if (!raw) return 0;
      const resolved = loaded.context.lookup(raw);
      const items = resolved instanceof PDFArray
        ? Array.from({ length: resolved.size() }, (_, idx) => resolved.get(idx))
        : [raw];
      let count = 0;
      for (const item of items) {
        const st = loaded.context.lookup(item);
        if (st instanceof PDFStream && st.dict.lookupMaybe(PDFName.of('VEditorLatexText'), PDFNumber)?.asNumber() === 1) {
          count++;
        }
      }
      return count;
    };

    const exporter = new PDFExporter();

    // 1. Non-flattened export embeds exactly 1 selectable LaTeX text stream
    const nonFlat1 = await exporter.exportPDF({
      flatten: false,
      dpi: 150,
      document: makeSession(baseBytes),
      pageRotations: {},
    });
    expect(await countLatexTextStreams(nonFlat1)).toBe(1);

    // 2. Re-saving the exported PDF strips the previous stream and keeps exactly 1 (zero duplication)
    const nonFlat2 = await exporter.exportPDF({
      flatten: false,
      dpi: 150,
      document: makeSession(nonFlat1),
      pageRotations: {},
    });
    expect(await countLatexTextStreams(nonFlat2)).toBe(1);

    // 3. Flattened export also embeds the selectable LaTeX text stream
    const flatBytes = await exporter.exportPDF({
      flatten: true,
      dpi: 150,
      document: makeSession(baseBytes),
      pageRotations: {},
    });
    expect(await countLatexTextStreams(flatBytes)).toBe(1);
  });
});

