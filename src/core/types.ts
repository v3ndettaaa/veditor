/**
 * Core Type Definitions for veditor
 */

import type { CoverSymbol } from './cover-symbols';
import type { ReadingTintMode } from './reading-tint';
import type { GuidesSettings } from './guides-config';

export type { ReadingTintMode } from './reading-tint';
export type { GuidesSettings, SmartSnapStrength } from './guides-config';

export type ToolType =
  | 'select'
  | 'lasso'
  | 'hand'
  | 'pen'
  | 'highlighter'
  | 'eraser'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'polygon'
  | 'freeform-shape'
  | 'text'
  | 'latex'
  | 'sticky-note'
  | 'link'
  | 'stamp'
  | 'measure-distance'
  | 'measure-angle'
  | 'measure-area'
  | 'signature'
  | 'snapshot'
  | 'finger-draw'
  | 'ruler'
  | 'scratchpad';

export type ShapeToolType =
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'polygon'
  | 'freeform-shape';

export const SHAPE_TOOLS: readonly ShapeToolType[] = [
  'rectangle',
  'ellipse',
  'line',
  'arrow',
  'polygon',
  'freeform-shape',
] as const;

export function isShapeTool(tool: ToolType | string): tool is ShapeToolType {
  return (
    tool === 'rectangle' ||
    tool === 'ellipse' ||
    tool === 'line' ||
    tool === 'arrow' ||
    tool === 'polygon' ||
    tool === 'freeform-shape'
  );
}

export interface ShapeToolSettings {
  shapeColor: string;
  shapeFillColor: string;
  shapeFillOpacity: number;
  shapeWidth: number;
  shapeOutline: boolean;
  /** When true on closed shapes, hides border and composites interior fill as a highlighter. */
  shapeHighlightMode?: boolean;
  shapeStyle: 'solid' | 'dashed' | 'dotted';
  shapeCornerRadius: number;
  /** When true on the rectangle tool, constrains drawn shapes to a 1:1 square. */
  rectangleSquareMode?: boolean;
  /** When true on the ellipse tool, constrains drawn shapes to a 1:1 circle. */
  ellipseCircleMode?: boolean;
}

export type EraserMode = 'stroke' | 'object' | 'pixel';

export type ViewMode = 'continuous' | 'single' | 'two-page';

export type ThemeMode = 'dark' | 'light' | 'system';

/** Selectable top-level UI visual styles. `'default'` preserves the classic Studio theme. */
export const UI_THEMES = ['default', 'neo-brutalist', 'noir'] as const;
export type UIThemeId = typeof UI_THEMES[number];
export function isUIThemeId(value: unknown): value is UIThemeId {
  return UI_THEMES.some((id) => id === value);
}

/** Curated color palettes for the Neo-Brutalist UI theme (`'custom'` derives from `accentColor`). */
export const NEO_BRUTALIST_PALETTES = [
  'classic',
  'matcha',
  'carbon',
  'cobalt',
  'paper',
  'custom',
] as const;
export type NeoBrutalistPaletteId = typeof NEO_BRUTALIST_PALETTES[number];
export function isNeoBrutalistPaletteId(value: unknown): value is NeoBrutalistPaletteId {
  return NEO_BRUTALIST_PALETTES.some((id) => id === value);
}

export type LanguageMode = 'en' | 'fa';

export type BackgroundPattern = 'none' | 'grid' | 'dots' | 'isometric' | 'lined';

export interface Point {
  x: number;
  y: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  time?: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number; // radians
}

export interface Layer {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  order: number;
}

export interface BaseAnnotation {
  id: string;
  pageIndex: number;
  layerId: string;
  type: ToolType;
  box: BoundingBox;
  createdAt: number;
  updatedAt: number;
  opacity: number;
  blendMode?: GlobalCompositeOperation;
  locked?: boolean;
  /**
   * Rotation in radians about the BOX CENTER. The stored box stays unrotated;
   * renderers rotate at paint time, so move/resize math keeps working in the
   * unrotated frame. Undefined/0 = unrotated.
   */
  rotation?: number;
}

export interface StrokePoint extends Point {
  pressure: number;
  tiltX?: number;
  tiltY?: number;
}

export interface PenAnnotation extends BaseAnnotation {
  penMode?: PenMode;
  type: 'pen';
  points: StrokePoint[];
  color: string;
  strokeWidth: number;
  smoothing?: boolean;
  strokeSmoothing?: 'none' | 'subtle' | 'medium' | 'high';
  taper?: boolean;
  pressureEnabled?: boolean;
  pressureCurve?: 'linear' | 'soft' | 'firm' | 'exponential';
  pressureStrength?: 'light' | 'balanced' | 'strong';
  /** True when points were causally filtered during live streaming (skip double-smoothing on commit). */
  preSmoothed?: boolean;
}

export type HighlighterTip = 'chisel' | 'round' | 'rectangle';

export interface HighlighterAnnotation extends BaseAnnotation {
  type: 'highlighter';
  points: StrokePoint[];
  color: string;
  strokeWidth: number;
  blendMode: 'multiply' | 'source-over';
  straightLine?: boolean;
  quadPoints?: Point[][];
  tipShape?: HighlighterTip;
  pressureEnabled?: boolean;
  pressureCurve?: 'linear' | 'soft' | 'firm' | 'exponential';
  pressureStrength?: 'light' | 'balanced' | 'strong';
  strokeSmoothing?: 'none' | 'subtle' | 'medium' | 'high';
  preSmoothed?: boolean;
}

export interface ShapeAnnotation extends BaseAnnotation {
  type: 'rectangle' | 'ellipse' | 'line' | 'arrow' | 'polygon' | 'freeform-shape';
  strokeColor: string;
  fillColor?: string;
  /** Independent interior fill opacity (0..1). Outline stroke stays at annotation.opacity. */
  fillOpacity?: number;
  strokeWidth: number;
  /** False = fill-only shape with no outline stroke (ignored by line/arrow). */
  outline?: boolean;
  /** True = borderless translucent highlighter fill blended behind/across PDF text (closed shapes only). */
  highlightMode?: boolean;
  strokeStyle: 'solid' | 'dashed' | 'dotted';
  /** Optional radius in page points. Zero preserves legacy square corners. */
  cornerRadius?: number;
  points?: Point[]; // for polygon, line, arrow, freeform
  arrowStart?: boolean;
  arrowEnd?: boolean;
}

export interface TextAnnotation extends BaseAnnotation {
  type: 'text';
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight?: string | number;
  fontStyle?: 'normal' | 'italic';
  color: string;
  backgroundColor?: string;
  borderColor?: string;
  textAlign: 'left' | 'center' | 'right';
  padding?: number;
}

export interface StampAnnotation extends BaseAnnotation {
  type: 'stamp';
  stampType: 'preset' | 'custom';
  presetKey?: string; // e.g., 'APPROVED', 'CONFIDENTIAL'
  imageUrl?: string;
  svgData?: string;
  color?: string;
}

export interface MeasurementAnnotation extends BaseAnnotation {
  type: 'measure-distance' | 'measure-angle' | 'measure-area';
  points: Point[];
  unit: 'mm' | 'cm' | 'm' | 'in' | 'ft' | 'pt' | 'px';
  scaleRatio: number; // e.g., 1 px = 0.5 mm
  color: string;
  strokeWidth: number;
  measuredValue: number; // formatted value
  label: string;
}

export interface SignatureAnnotation extends BaseAnnotation {
  type: 'signature';
  points?: StrokePoint[][];
  svgData?: string;
  pngDataUrl?: string;
  color: string;
}

export interface StickyNoteStroke {
  id: string;
  tool?: 'pen' | 'highlighter';
  points: StrokePoint[];
  color: string;
  strokeWidth: number;
  opacity?: number;
  pressureEnabled?: boolean;
  pressureCurve?: 'linear' | 'soft' | 'firm' | 'exponential';
  pressureStrength?: 'light' | 'balanced' | 'strong';
  strokeSmoothing?: 'none' | 'subtle' | 'medium' | 'high' | 'light' | 'heavy';
  smoothing?: 'none' | 'subtle' | 'medium' | 'high' | 'light' | 'heavy';
  blendMode?: 'multiply' | 'source-over';
  tipShape?: HighlighterTip;
  straightLine?: boolean;
  /** Creation timestamp so strokes and embedded items render in chronological order. */
  createdAt?: number;
  /** True when points were causally filtered during live streaming. */
  preSmoothed?: boolean;
}

export interface StickyNoteAnnotation extends BaseAnnotation {
  type: 'sticky-note';
  /** Sticky note card background paper color (e.g. '#fef08a'). */
  color: string;
  /** Typed text inside the sticky note. */
  text: string;
  /** Text color inside the sticky note (e.g. '#3b2f1e'). */
  textColor: string;
  fontSize: number;
  fontFamily: string;
  fontWeight?: 'normal' | 'bold' | string | number;
  fontStyle?: 'normal' | 'italic';
  textAlign: 'left' | 'center' | 'right';
  listStyle?: 'none' | 'bullet' | 'number';
  /** Configurable author signature displayed at the bottom-left of the note card. */
  author: string;
  /** True when minimized into a compact folded-corner sticky note icon. */
  collapsed: boolean;
  /** Independent width of the collapsed icon (defaults to 38). */
  iconWidth?: number;
  /** Independent height of the collapsed icon (defaults to 38). */
  iconHeight?: number;
  /** Preserved collapsed icon X anchor when smart-expanded near right page edge. */
  anchorX?: number;
  /** Preserved collapsed icon Y anchor when smart-expanded near bottom page edge. */
  anchorY?: number;
  /** Preserved full card dimensions while collapsed so expanding restores exact size. */
  expandedBox?: BoundingBox;
  /** Freehand pen & highlighter strokes drawn inside the sticky note card (in page coordinates). */
  strokes: StickyNoteStroke[];
  /** Embedded shapes & text annotations drawn inside the sticky note board (in page coordinates). */
  items?: Annotation[];
}

export type LinkTargetType = 'page' | 'url';

export type LinkVisualStyle = 'button' | 'solid' | 'outline' | 'pill' | 'subtle' | 'invisible';

export type LinkIconType =
  | 'auto'
  | 'none'
  | 'arrow-right'
  | 'external'
  | 'bookmark'
  | 'star'
  | 'home'
  | 'info'
  | 'globe'
  | 'play'
  | 'file'
  | 'pin'
  | 'check'
  | 'mail'
  | 'heart'
  | 'book'
  | 'link'
  | 'bolt'
  | 'target'
  | 'bulb'
  | 'custom';

export type LinkBorderStyle = 'solid' | 'dashed' | 'dotted';

export interface LinkAnnotation extends BaseAnnotation {
  type: 'link';
  targetType: LinkTargetType;
  targetPageIndex?: number;
  targetOffsetYRatio?: number;
  url?: string;
  label: string;
  style: LinkVisualStyle;
  color: string;
  fontSize: number;
  textColor?: string;
  fillColor?: string;
  fillOpacity?: number;
  borderWidth?: number;
  borderStyle?: LinkBorderStyle;
  cornerRadius?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  icon?: LinkIconType;
  iconPosition?: 'left' | 'right';
  customIconEmoji?: string;
  customIconDataUrl?: string;
  shadow?: boolean;
  subtitle?: string;
}

export interface LatexAnnotation extends BaseAnnotation {
  type: 'latex';
  /** Raw LaTeX source expression for lossless re-editing. */
  latex: string;
  /** True for centered display-math layout (`$$...$$`), false for compact inline math. */
  displayMode: boolean;
  color: string;
  fontSize: number;
  backgroundColor?: string;
  padding?: number;
  /** Cached high-DPI transparent PNG rendered locally via KaTeX for 120fps canvas & PDF export. */
  pngDataUrl?: string;
}

export type Annotation =
  | PenAnnotation
  | HighlighterAnnotation
  | ShapeAnnotation
  | TextAnnotation
  | LatexAnnotation
  | StickyNoteAnnotation
  | LinkAnnotation
  | StampAnnotation
  | MeasurementAnnotation
  | SignatureAnnotation;

export interface PageInfo {
  pageIndex: number;
  pageNumber: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  rotation: number; // 0, 90, 180, 270
}

export interface PDFBookmarkItem {
  title: string;
  dest?: any;
  pageIndex?: number;
  items?: PDFBookmarkItem[];
}

export interface UserBookmarkItem {
  id: string;
  title: string;
  pageIndex: number;
  note?: string;
  createdAt: number;
  updatedAt?: number;
}

export interface PageCropMargins {
  /** Normalized inset (0..0.45) from each visual edge of the page. */
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PDFLinkItem {
  id: string;
  pageIndex?: number;
  /** Normalized [0..1] rectangle relative to the rotated page viewport. */
  nx: number;
  ny: number;
  nw: number;
  nh: number;
  /** External web/mailto URL if this is an external link. */
  url?: string;
  /** Zero-based destination page index if this is an internal document link. */
  destPageIndex?: number;
  /** Normalized vertical landing position (0..1) on the destination page. */
  destOffsetYRatio?: number;
  /** Tooltip label shown on hover. */
  title?: string;
}

export interface JumpHistoryItem {
  docId: string;
  fromPageIndex: number;
  scrollTop: number;
  scrollLeft: number;
  targetPageIndex: number;
  timestamp: number;
}

export type PaperPattern =
  | 'blank'
  | 'lined'
  | 'grid'
  | 'dots'
  | 'isometric'
  | 'cornell'
  | 'two-column'
  | 'three-column'
  | 'weekly'
  | 'checklist';

/** How a notebook's paper looks. Drawn into the PDF, so it exports as seen. */
export interface PaperStyle {
  pattern: PaperPattern;
  /** Gap between rules, dots or grid lines, in points. */
  spacing: number;
  /** Colour of the rules/dots. */
  lineColor: string;
  /** Colour of the sheet itself. */
  paperColor: string;
  /** Draw a vertical margin rule near the binding edge. */
  margin: boolean;
}

/** Global zoom bounds (low floor fits oversized 4000x6000pt scan pages; high cap supports marquee zoom). */
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

/** Default toolbar button order (undo/redo stay pinned separately). */
export const DEFAULT_TOOLBAR_ORDER: ToolType[] = [
  'select', 'lasso', 'hand',
  'finger-draw', 'pen', 'highlighter', 'eraser',
  'rectangle', 'ellipse', 'line', 'arrow', 'polygon',
  'text', 'latex', 'sticky-note', 'link', 'stamp', 'measure-distance', 'signature', 'snapshot', 'ruler', 'scratchpad'
];

/** Visual family per toolbar tool; separators render between families. */
export function toolbarFamily(id: ToolType): string {
  if (id === 'select' || id === 'lasso' || id === 'hand') return 'nav';
  if (id === 'pen' || id === 'highlighter' || id === 'eraser') return 'ink';
  if (id === 'rectangle' || id === 'ellipse' || id === 'line' || id === 'arrow' || id === 'polygon') return 'shapes';
  return 'annotate';
}

/**
 * Tools that draw multi-segment geometry and therefore honour the Snap-15° and
 * Connect-lines options. Single-box shapes (rectangle/ellipse) are axis-aligned
 * and have nothing to constrain or chain.
 */
export const SEGMENT_TOOLS: ToolType[] = ['line', 'arrow', 'polygon', 'freeform-shape'];

/** Per-tool toggles surfaced in the shape hover cards rather than Settings. */
export type ToolOptionKey = 'snapAngle15' | 'connectLines';

export const PAGE_SIZES = {
  letter: { label: 'Letter', width: 612, height: 792 },
  a4: { label: 'A4', width: 595, height: 842 },
  a5: { label: 'A5', width: 420, height: 595 },
  square: { label: 'Square', width: 720, height: 720 },
  wide: { label: 'Wide', width: 1024, height: 640 }
} as const;

export type PageSizeName = keyof typeof PAGE_SIZES;

export type NotebookOrientation = 'portrait' | 'landscape';

export type NotebookCoverCategory = 'none' | 'simple' | 'solid' | 'textured' | 'custom';

export type NotebookCoverPattern =
  | 'none'
  | 'simple-ruled'
  | 'solid-band'
  | 'linen'
  | 'blueprint'
  | 'dot-foil'
  | 'terrazzo'
  | 'custom-image';

export interface CoverInscription {
  symbol?: CoverSymbol;
  text: string;
  position: 'top' | 'middle' | 'bottom';
  size: 'small' | 'medium' | 'large';
  color: string;
  backdrop: boolean;
}

export interface NotebookCoverSpec {
  /** Personal lettering belongs to this notebook, never to the shared cover catalog. */
  inscription?: CoverInscription;
  id: string;
  category: NotebookCoverCategory;
  label: string;
  labelFa: string;
  bgColor: string;
  accentColor: string;
  spineColor?: string;
  /** Built-in templates only. Older notebooks have a left spine. */
  spineSide?: 'left' | 'right';
  inkColor?: string;
  pattern: NotebookCoverPattern;
  /** Embedded PNG/JPEG data URL when `pattern === 'custom-image'`. */
  customImageDataUrl?: string;
  customImageMime?: 'image/png' | 'image/jpeg';
}

export interface CustomNotebookCover {
  id: string;
  name: string;
  dataUrl: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  createdAt: number;
}

/**
 * Resolves exact PDF page point dimensions for a notebook page size and orientation.
 */
export function resolveNotebookPageDimensions(
  pageSize: PageSizeName,
  orientation: NotebookOrientation = 'portrait'
): { width: number; height: number } {
  const base = PAGE_SIZES[pageSize] ?? PAGE_SIZES.letter;
  if (base.width === base.height) {
    return { width: base.width, height: base.height };
  }
  const longSide = Math.max(base.width, base.height);
  const shortSide = Math.min(base.width, base.height);
  if (orientation === 'landscape') {
    return { width: longSide, height: shortSide };
  }
  return { width: shortSide, height: longSide };
}

/**
 * A user-imported PDF stored locally in IndexedDB so its page(s) can be reused
 * as the background template for any number of notebooks.
 */
export interface CustomPdfTemplate {
  id: string;
  name: string;
  pdfBytes: Uint8Array;
  /** Native PDF point width of Page 1. */
  width: number;
  /** Native PDF point height of Page 1. */
  height: number;
  /** Total pages inside the source template PDF. */
  pageCount: number;
  /** Rendered data URL thumbnail of Page 1 for instant gallery preview. */
  thumbnailDataUrl: string;
  createdAt: number;
}

/**
 * Marks a document as an app-generated notebook rather than an imported file.
 * Its bytes are fully derived from this spec plus its page count, so it can be
 * re-styled or extended by rebuilding them.
 */
export interface NotebookSpec {
  paper: PaperStyle;
  pageSize: PageSizeName;
  orientation?: NotebookOrientation;
  cover?: NotebookCoverSpec | null;
  /** When set, each notebook paper page stamps this imported PDF template. */
  pdfTemplateId?: string | null;
  /** Display name snapshot of the active PDF template. */
  pdfTemplateName?: string;
  /** Embedded copy of the template PDF bytes so extending/restyling survives template deletion. */
  pdfTemplateBytes?: Uint8Array;
}

export interface DocumentSession {
  id: string;
  name: string;
  /** Immutable PDF base shared with snapshots and read-only tabs. Replace it on
   * edits. Never mutate it in place or transfer its backing buffer to a worker. */
  fileData?: Uint8Array;
  pageCount: number;
  pages: PageInfo[];
  bookmarks: PDFBookmarkItem[];
  userBookmarks?: UserBookmarkItem[];
  annotations: Record<number, Annotation[]>; // pageIndex -> annotations
  layers: Record<number, Layer[]>;           // pageIndex -> layers
  /** Interactive AcroForm field values keyed by PDF field name or widget id. */
  formValues?: Record<string, string | boolean>;
  activePageIndex: number;
  /** Exact pixel scroll offsets for per-tab restore (layout space, CSS px). */
  savedScrollTop?: number;
  savedScrollLeft?: number;
  /** Per-tab zoom level restored when switching back to this document. */
  savedZoom?: number;
  createdAt: number;
  lastModifiedAt: number;
  /** Last time Save wrote bytes to IDB/disk. Absent = never saved (dirty). */
  lastSavedAt?: number;
  /** Present only for generated notebooks; see NotebookSpec. */
  notebook?: NotebookSpec;
  /**
   * Absolute on-disk path this session was opened from (desktop only).
   * Lets re-opening the same file — via the file picker, a double-click
   * file association, or the second-instance handoff — resume the same
   * session (last page, scroll position, unsaved annotations) instead of
   * starting a second, disconnected tab, and lets Save write straight back
   * to this path without a dialog.
   */
  nativeFilePath?: string;
  /** True when the document is opened from or stored in the built-in Library (IndexedDB). */
  fromLibrary?: boolean;
  /** True when opened as a non-editable read-only view alongside an active session. */
  readOnly?: boolean;
  /** Original document ID when this session is a read-only view of an open document. */
  sourceDocId?: string;
  /** True once native/embedded annotations have been resolved or user-edited for this session. */
  annotationsInitialized?: boolean;
  /** IDs actually loaded from the backing PDF. Absence alone is not proof of deletion. */
  importedAnnotationIds?: string[];
  /** SHA-256 of the last PDF opened from or successfully written to disk. */
  diskRevision?: string;
  /**
   * Appended ISO 32000-1 incremental PDF update deltas stacked onto `fileData`
   * in memory so large native files avoid full multi-hundred-MB reallocations.
   */
  incrementalDeltas?: Uint8Array[];
  /**
   * Persisted unbaked user page rotations (degrees: 90, 180, 270) applied on
   * top of `fileData`'s native `/Rotate`. Omitted when empty or already baked.
   */
  pageRotations?: Record<number, number>;
}

/**
 * Normalizes a page rotation map to non-negative integer page indices with
 * non-zero clockwise angles in `{90, 180, 270}` (or any non-zero mod 360).
 * Returns `undefined` when no pages are rotated.
 */
export function normalizePageRotations(
  rotations?: Record<number, number>
): Record<number, number> | undefined {
  if (!rotations || typeof rotations !== 'object') return undefined;
  const clean: Record<number, number> = {};
  for (const [key, value] of Object.entries(rotations)) {
    const idx = Number(key);
    const deg = ((Number(value) || 0) % 360 + 360) % 360;
    if (Number.isInteger(idx) && idx >= 0 && deg !== 0) {
      clean[idx] = deg;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Pages copied or cut from the thumbnail list, kept as a standalone PDF so they
 * can be pasted into a different document (or the same one, repeatedly).
 */
export interface PageClipboard {
  bytes: Uint8Array;
  pageCount: number;
  /** Point size of the first copied page, used for blank-page insertion too. */
  width: number;
  height: number;
  sourceName: string;
}

export type DrawingCursorType = 'pen' | 'dot' | 'circle' | 'crosshair';
export type EraserCursorType = 'circle' | 'dot' | 'crosshair' | 'eraser';

export type ToolbarDock = 'top' | 'bottom' | 'left' | 'right' | 'float';

/** Header document-tab presentation: side-by-side pills collapsing into a pull-down menu when crowded, or always pull-down menu. */
export type TabDisplayMode = 'auto' | 'dropdown';

/** Toolbar tool icon rendering style: direct colored vector icons or legacy monochrome icons with a bottom color bar. */
export const TOOL_ICON_STYLES = ['colored', 'legacy', 'lucide', 'ph', 'material-symbols', 'tabler'] as const;
export type ToolIconStyle = typeof TOOL_ICON_STYLES[number];
export function isToolIconStyle(value: unknown): value is ToolIconStyle {
  return TOOL_ICON_STYLES.some(style => style === value);
}

export interface ToolbarFloatPos {
  x: number;
  y: number;
}

/**
 * Returns the window edge nearest a toolbar drag release, so a dropped bar
 * docks to the flank the user was aiming at.
 */
export function classifyToolbarDock(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  viewportHeight: number
): 'top' | 'bottom' | 'left' | 'right' {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const distances = {
    left: clientX,
    right: w - clientX,
    top: clientY,
    bottom: h - clientY
  };
  let best: 'top' | 'bottom' | 'left' | 'right' = 'top';
  let bestDistance = distances.top;
  (Object.keys(distances) as Array<'top' | 'bottom' | 'left' | 'right'>).forEach(edge => {
    if (distances[edge] < bestDistance) {
      best = edge;
      bestDistance = distances[edge];
    }
  });
  return best;
}

export type SidebarTab = 'thumbnails' | 'outline' | 'annotations' | 'search' | 'history';

export type MeasureModeType = 'measure-distance' | 'measure-area' | 'measure-angle';

export type PenMode='basic'|'pressure'|'calligraphy';
export interface ToolSettings {
  penMode?: PenMode;
  penOpacity?: number;
  penPresets?: Partial<Record<PenMode,{width:number;opacity:number}>>;
  penColor: string;
  penWidth: number;
  highlighterColor: string;
  highlighterWidth: number;
  highlighterBlendMode: 'multiply' | 'source-over';
  highlighterStraightLine: boolean;
  highlighterTipShape: HighlighterTip;
  highlighterOpacity: number;
  highlighterCursor: 'rectangle' | 'chisel' | 'circle' | 'crosshair' | 'dot';
  eraserMode: EraserMode;
  eraserWidth: number;
  eraserCursor?: EraserCursorType;
  shapeColor: string;
  shapeFillColor: string;
  shapeFillOpacity: number;
  shapeWidth: number;
  shapeOutline: boolean;
  /** When true on closed shapes, hides border and composites interior fill as a highlighter. */
  shapeHighlightMode?: boolean;
  shapeStyle: 'solid' | 'dashed' | 'dotted';
  shapeCornerRadius: number;
  /** When true on the rectangle tool, constrains drawn shapes to a 1:1 square. */
  rectangleSquareMode?: boolean;
  /** When true on the ellipse tool, constrains drawn shapes to a 1:1 circle. */
  ellipseCircleMode?: boolean;
  /** Independent persisted settings for each shape tool (rectangle, ellipse, line, arrow, polygon, freeform-shape). */
  shapeToolSettings?: Partial<Record<ShapeToolType, Partial<ShapeToolSettings>>>;
  textColor: string;
  textBgColor: string;
  fontSize: number;
  fontFamily: string;
  textAlign: 'left' | 'center' | 'right';
  measureMode?: MeasureModeType;
  measureUnit: 'mm' | 'cm' | 'm' | 'in' | 'ft' | 'pt' | 'px';
  measureScale: number; // calibrated scale
  /** Legacy preference used when restoring layouts from before pen modes. */
  pressureSensitivityEnabled?: boolean;
  highlighterPressureEnabled?: boolean;
  mousePressureSimulation: boolean;    // simulate pressure with mouse velocity
  pressureCurve: 'linear' | 'soft' | 'firm' | 'exponential';
  pressureStrength: 'light' | 'balanced' | 'strong';
  strokeSmoothing: 'none' | 'subtle' | 'medium' | 'high';
  palmRejectionEnabled: boolean;
  stylusInvertedEraserEnabled: boolean;
  /** Single-finger touch drags pan/scroll the page instead of drawing (stylus & mouse still draw). */
  touchPanEnabled?: boolean;
  /** Spacebar shortcut behavior: toggle between Pen and previous tool, or hold to temporarily pan. */
  spacebarBehavior?: 'toggle-pan' | 'hold-hand';
  drawingCursor: DrawingCursorType;
  stampPreset: string;
  noteColor: string;
  noteTextColor: string;
  noteFontSize: number;
  noteAuthor: string;
  linkColor?: string;
  linkStyle?: LinkVisualStyle;
  linkFontSize?: number;
  linkTextColor?: string;
  linkFillOpacity?: number;
  linkBorderWidth?: number;
  linkBorderStyle?: LinkBorderStyle;
  linkCornerRadius?: number;
  linkFontWeight?: 'normal' | 'bold';
  linkTextAlign?: 'left' | 'center' | 'right';
  linkIcon?: LinkIconType;
  linkIconPosition?: 'left' | 'right';
  linkCustomIconEmoji?: string;
  linkCustomIconDataUrl?: string;
  linkShadow?: boolean;
  latexColor?: string;
  latexFontSize?: number;
  latexDisplayMode?: boolean;
  latexBgColor?: string;
  /**
   * Per-tool: constrain the tool's segments to 15° increments. Lives here (and
   * not in AppSettings) because it is a drawing option of the shape tools, so
   * it is surfaced in their hover cards and is only meaningful for SEGMENT_TOOLS.
   */
  snapAngle15: Partial<Record<ToolType, boolean>>;
  /** Per-tool: merge coincident line endpoints into a continuous path. */
  connectLines: Partial<Record<ToolType, boolean>>;
}

export interface AppSettings {
  theme: ThemeMode;
  uiTheme?: UIThemeId;
  /** Optional spot color. Unset follows NOIR's silver/ink color scheme. */
  noirAccent?: string;
  /** Color palette used when `uiTheme === 'neo-brutalist'`. */
  neoBrutalistPalette?: NeoBrutalistPaletteId;
  accentColor: string;
  language: LanguageMode;
  backgroundPattern: BackgroundPattern;
  autoSaveIntervalMs?: number;
  autoRecoverEnabled: boolean;
  autoRecoverIntervalMinutes: number;
  hardwareAcceleration: boolean;
  maxRenderBufferPages: number;
  showPageShadows: boolean;
  defaultZoomMode: 'fitWidth' | 'fitPage' | '100%' | '125%' | '150%' | 'lastUsed';
  defaultViewMode: 'continuous' | 'single' | 'two-page';
  uiDensity: 'comfortable' | 'compact';
  numberFont?: 'mono' | 'app';
  smoothScroll: boolean;
  invertDocumentOled: boolean;
  /** Document paper reading tint: normal, sepia, soft cream, soft dark, or OLED dark. */
  readingTint?: ReadingTintMode;
  /** Granular switches for Smart Object Guidelines, existing shape/drawing guides, and Ruler guides. */
  guides?: GuidesSettings;
  /** Whether the top tab/header bar auto-hides in Fullscreen mode and reveals on top-edge hover. */
  autoHideHeaderInFullscreen: boolean;
  /**
   * Canvas render resolution in DPI (PDF point grid is 72). Replaces the
   * legacy boolean `retinaRendering`: 72 = 1x, 144 = 2x, etc. When unset the
   * system DPI (72 * devicePixelRatio) is used.
   */
  targetDPI: number;
  /** Which window edge the floating toolbar is docked to, or 'float' when positioned freely. */
  toolbarDock: ToolbarDock;
  /** When true (and docked to an edge), merges the toolbar into a full-edge integrated bar instead of a floating capsule. */
  toolbarEdgeBar?: boolean;
  /** Saved viewport coordinates when toolbarDock === 'float'. */
  toolbarFloatPos?: ToolbarFloatPos;
  /** Whether clicking a toolbar tool opens its settings popover on double-click (default) or single-click. */
  toolbarPopoverTrigger?: 'double-click' | 'single-click';
  /** Desktop window control buttons (Min/Max/Close) visibility: 'auto' hides on Hyprland & tiling WMs. */
  windowControlsMode?: 'auto' | 'show' | 'hide';
  /** How open-document tabs are rendered in the header (persisted). */
  tabDisplayMode?: TabDisplayMode;
  /** How pen, highlighter, and shape icons are rendered in the toolbar ('colored' dynamic icons or 'legacy' monochrome icons with color bar). */
  toolIconStyle?: ToolIconStyle;
  /**
   * User-added colors, offered as extra swatches after the built-in set on
   * every pen/highlighter/shape/text color picker so a personal palette
   * carries across tools and sessions instead of being re-typed each time.
   */
  customPalette: string[];
  /**
   * Built-in swatches the user removed, as `"${group}:${color}"` entries
   * (e.g. `"pen:#000000"`) — the group keeps removal scoped to the picker it
   * was removed from instead of hiding that color everywhere it happens to
   * also appear as a default.
   */
  removedDefaultColors: string[];
  /** Check GitHub Releases automatically on startup and show a sleek in-app update banner. Set false for 100% offline usage. */
  checkUpdatesOnStartup?: boolean;
}

export interface PDFFolder {
  id: string;
  name: string;
  color: string;
  icon: string;
  createdAt: number;
  /** Optional parent folder ID for nested categories (null/undefined = root level). */
  parentId?: string | null;
  /** Persistent manual sort order within sibling folders. */
  order?: number;
  path?: string;
}

export interface RecentDocItem {
  id: string;
  name: string;
  pageCount: number;
  lastOpenedAt: number;
  folderId?: string | null;
  thumbnailDataUrl?: string;
  notebook?: NotebookSpec;
  starred?: boolean;
  trashedAt?: number | null;
  /** Persistent manual sort order for shelf drag-and-drop reordering. */
  order?: number;
  filePath?: string;
  /** Byte size from last library scan to help match moved/renamed files without duplicating entries. */
  fileSize?: number;
}

