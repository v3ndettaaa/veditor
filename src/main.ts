/**
 * veditor - World-Class PDF Editor & Annotator
 * Main Application Bootstrap
 */

import 'katex/dist/katex.min.css';
import { store } from './core/store';
import { hasPendingMarkup, placePendingMarkup } from './ui/components/markup-placement';
import { viewBudget } from './core/view-memory';
import { pdfEngine } from './core/pdf-engine';
import { getWordOrMathRangeAtPoint } from './core/pdf-text-layout';
import {
  viewportManager,
  rotatedPageSize,
  computeWheelZoomFactor,
  computePlaceholderShellRange,
  classifyScrollFastMode,
  stepZoomGestureTransform,
  computeZoomCommitTarget,
  computeAnimatedZoomStep,
  SinglePageEdgeScroller,
  routeToolbarWheel,
  ZoomGestureTransformState,
  type AnimatedZoomOptions
} from './core/viewport';
import { annotationEngine, isHighlighterLayerAnnotation } from './annotations/engine';
import { getAnalyticalAA2DContext, warmInkPipeline, isScratchChunkReusable } from './annotations/ink-engine';
import { deviceControls } from './input/device-controls';
import { pointerHandler } from './input/pointer-handler';
import { HeaderComponent } from './ui/components/header';
import { ToolbarComponent } from './ui/components/toolbar';
import { SidePanelsComponent, sidePanelsInstance } from './ui/components/side-panels';
import { PropertiesPanelComponent } from './ui/components/properties-panel';
import { ViewControlsComponent } from './ui/components/view-controls';
import { HistoryControlsComponent } from './ui/components/history-controls';
import { ScratchpadComponent } from './ui/components/scratchpad';
import { CommandPaletteComponent } from './ui/components/command-palette';
import { ShortcutsModalComponent } from './ui/components/shortcuts-modal';
import { SettingsModalComponent } from './ui/components/settings-modal';
import { SignatureDialogComponent } from './ui/components/signature-dialog';
import { FloatingPropsBarComponent, floatingPropsBar } from './ui/components/floating-props';
import { VirtualRulerComponent } from './ui/components/virtual-ruler';
import { SnapshotController } from './ui/components/snapshot-tool';
import { AnnotationContextMenu } from './ui/components/context-menu';
import { installCustomColorPickerInterceptor } from './ui/components/color-picker';
import { showToast } from './ui/components/toast';
import { showGitHubStarPrompt } from './ui/components/github-star-prompt';
import {
  loadStarPromptState,
  recordStarPromptDocOpened,
  recordStarPromptInteraction,
  recordStarPromptUsage,
  shouldShowStarPrompt
} from './core/github-star-prompt';
import { updateNotificationController } from './ui/components/update-banner';
import { resolveNativeOpen, reconcileAnnotations } from './io/pdf-revision';
import {
  getDocumentSession,
  getDocumentSessionMetadata,
  getDocumentWriteEpoch,
  inspectDocumentSessionAvailability,
  createDocumentId,
  saveDocumentSession,
  updateRecentThumbnail,
  findExistingDocByPath,
  flushDocPosition,
  setPersistenceErrorHandler,
  getRecentDocument,
  getRecentDocuments
} from './io/storage';
import { encodeThumbnail } from './utils/thumbnail';
import { stopBackgroundThumbnailQueue } from './io/library-sync';
import { canonicalizeFilePath } from './utils/path';
import {
  saveActiveDocument,
  saveActiveDocumentAs,
  forgetFileHandle,
  rememberFileHandle,
  isDocumentDirty,
  flushPendingSessionSave,
  waitForActiveSaves,
  captureSavedSnapshot,
  discardDocumentChanges,
  wasDocumentDiscarded,
  clearDiscardedFlag,
  forgetSavedSnapshot
} from './io/save';
import {
  autoRecover,
  computeSnapshotSignature,
  type AutoRecoverSnapshot
} from './io/autorecover';
import { dataExporter } from './io/export-data';
import { normalizePdfBytes } from './utils/pdf-header';
import { openPrintDialog } from './ui/components/print-dialog';
import { promptPdfPassword } from './ui/components/password-dialog';
import { isPdfPasswordError } from './core/print-utils';
import { getPageFormFields, mountPageFormFields, clearFormFieldsCache } from './core/pdf-forms';
import {
  selectionManager,
  transformAnnotation,
  doesAnnotationCoverBox,
  cloneAnnotation,
  offsetAnnotation,
  getAnnotationSelectionBox,
  embedAnnotationsInStickyNote,
  makeSelectionAnnotationId,
  appendTextToStickyNote,
  wrapPlainTextForTextBox
} from './annotations/selection';
import { mergeBoundingBoxes } from './utils/geometry';
import { resolveInteractiveCanvasDpr, resolveChunkBaseAnnotationDpr } from './utils/dpi';
import { getIconSvg } from './utils/icons';
import { escapeHtml } from './utils/html';
import { t, tr } from './ui/i18n';
import { LandingPageComponent } from './ui/components/landing-page';
import { isExternalFileDragTypes } from './ui/library-state';
import { initAppearanceSync } from './ui/theme';
import {
  drawingCursorValue,
  buildFloatingToolCursorSpec,
  buildDrawingCursorSignature,
  shouldUseFloatingToolCursor,
  isWritingCursorTool,
  onCrossCursorAssetReady,
  bumpCursorReapplyEpoch
} from './ui/cursor';
import { showUnsavedCloseDialog, showAutoRecoverDialog } from './ui/components/app-dialog';
import { history, AddAnnotationCommand, BulkAddAnnotationsCommand, DeleteAnnotationsCommand, ModifyAnnotationCommand, BulkModifyCommand } from './core/history';
import { clearAllUndoSpill } from './core/undo-spill';
import { stampTool } from './annotations/tools/stamp';
import { signatureTool } from './annotations/tools/signature';
import { textTool } from './annotations/tools/text';
import { resolveAnnotationFontFamily, preloadBundledPersianFonts } from './core/fonts';
import { bidiIsolate } from './utils/bidi';
import { stickyNoteTool, findExpandedStickyNoteTarget, getStickyNoteContentRect, hitTestStickyNoteEmbeddedItem } from './annotations/tools/sticky-note';
import { normalizeLinkUrl } from './annotations/tools/link';
import { openLinkDialog } from './ui/components/link-dialog';
import { openLatexDialog } from './ui/components/latex-dialog';
import { duplicateSelectedAnnotations } from './annotations/duplicate';
import { Annotation, BoundingBox, DocumentSession, LatexAnnotation, LinkAnnotation, NotebookSpec, Point, StickyNoteAnnotation, ToolType, MIN_ZOOM, MAX_ZOOM, RecentDocItem, normalizePageRotations } from './core/types';
import { notebookController } from './core/notebook';
import { onPageStructureChanged } from './core/page-ops';
import { gestureEngine } from './input/gestures';
import { palmRejection } from './input/palm-rejection';
import { classifyTouchPointerDown, resolveSpacebarTogglePan } from './input/input-helpers';
import {
  getAdjacentTabId,
  getToolSlotIndex,
  isTabShortcutAction,
  shortcutManager,
  shortcutComboFromEvent,
} from './input/shortcuts';
import { getElectronBridge, isDesktop, isElectron, isTauri, openExternalUrl, isAllowedExternalUrl } from './core/platform';
import {
  nativePickPdfPath,
  readNativePdf,
  nativeReadFile,
  onNativeOpenFilePath,
  onWindowCloseRequested,
  takeStartupFilePath,
  nativeConfirm,
  getNativePathForDroppedFile
} from './io/native-fs';


declare global {
  interface Window {
    app?: VeditorApp;
  }
}

export const MAX_STASH_PIXELS = viewBudget.stashPixels;
export const MAX_STASHED_TABS = viewBudget.stashTabs;

export interface PageDomStashPage {
  container: HTMLElement;
  pdfCanvas: HTMLCanvasElement;
  chunkCanvas?: HTMLCanvasElement;
  hlCanvas: HTMLCanvasElement;
  hlChunkCanvas?: HTMLCanvasElement;
  annotCanvas: HTMLCanvasElement;
  annotChunkCanvas?: HTMLCanvasElement;
  scratchCanvas: HTMLCanvasElement;
  scratchChunkCanvas?: HTMLCanvasElement;
  linkLayer?: HTMLElement;
  linksLoadedKey?: string;
  geomKey?: string;
  needsRaster?: boolean;
  needsRepaint?: boolean;
  annotBaseDirty?: boolean;
  hlBaseDirty?: boolean;
}

export interface PageDomStashEntry {
  sig: string;
  rendered: Map<number, PageDomStashPage>;
  shells: Map<number, HTMLElement>;
}

function collectPageCanvases(p: PageDomStashPage): Set<HTMLCanvasElement> {
  const canvases = new Set<HTMLCanvasElement>();
  for (const c of [
    p.pdfCanvas, p.chunkCanvas, p.hlCanvas, p.hlChunkCanvas,
    p.annotCanvas, p.annotChunkCanvas, p.scratchCanvas, p.scratchChunkCanvas
  ]) {
    if (c) canvases.add(c);
  }
  const containerCanvases = p.container?.querySelectorAll?.('canvas');
  if (containerCanvases) {
    for (const c of Array.from(containerCanvases)) {
      canvases.add(c);
    }
  }
  return canvases;
}

function releasePageCanvases(p: PageDomStashPage): void {
  for (const c of collectPageCanvases(p)) {
    c.width = 0;
    c.height = 0;
  }
}

function releasePageTransientScratchCanvases(p: PageDomStashPage): void {
  if (p.scratchCanvas) {
    if (p.scratchCanvas.width > 0 || p.scratchCanvas.height > 0) {
      p.scratchCanvas.width = 0;
      p.scratchCanvas.height = 0;
    }
    if (p.scratchCanvas.dataset) delete p.scratchCanvas.dataset.gpuPrimed;
  }
  if (p.scratchChunkCanvas) {
    if (p.scratchChunkCanvas.width > 0 || p.scratchChunkCanvas.height > 0) {
      p.scratchChunkCanvas.width = 0;
      p.scratchChunkCanvas.height = 0;
    }
    if (p.scratchChunkCanvas.style) p.scratchChunkCanvas.style.display = 'none';
    if (p.scratchChunkCanvas.dataset) delete p.scratchChunkCanvas.dataset.gpuPrimed;
  }
}

function releasePageChunkCanvases(p: PageDomStashPage): void {
  let droppedAnnotChunk = false;
  if (p.chunkCanvas) {
    if (p.chunkCanvas.width > 0 || p.chunkCanvas.height > 0) {
      p.chunkCanvas.width = 0;
      p.chunkCanvas.height = 0;
    }
    if (p.chunkCanvas.style) p.chunkCanvas.style.display = 'none';
    if (p.chunkCanvas.dataset) delete p.chunkCanvas.dataset.chunkKey;
  }
  if (p.annotChunkCanvas) {
    if (p.annotChunkCanvas.style?.display === 'block' || p.annotChunkCanvas.width > 1 || p.annotChunkCanvas.height > 1) {
      droppedAnnotChunk = true;
    }
    if (p.annotChunkCanvas.width > 0 || p.annotChunkCanvas.height > 0) {
      p.annotChunkCanvas.width = 0;
      p.annotChunkCanvas.height = 0;
    }
    if (p.annotChunkCanvas.style) p.annotChunkCanvas.style.display = 'none';
    if (p.annotChunkCanvas.dataset) delete p.annotChunkCanvas.dataset.annotKey;
  }
  if (p.hlChunkCanvas) {
    if (p.hlChunkCanvas.style?.display === 'block' || p.hlChunkCanvas.width > 1 || p.hlChunkCanvas.height > 1) {
      droppedAnnotChunk = true;
    }
    if (p.hlChunkCanvas.width > 0 || p.hlChunkCanvas.height > 0) {
      p.hlChunkCanvas.width = 0;
      p.hlChunkCanvas.height = 0;
    }
    if (p.hlChunkCanvas.style) p.hlChunkCanvas.style.display = 'none';
    if (p.hlChunkCanvas.dataset) delete p.hlChunkCanvas.dataset.hlKey;
  }
  if (droppedAnnotChunk) {
    if (p.annotCanvas?.style) {
      p.annotCanvas.style.clipPath = '';
      p.annotCanvas.style.opacity = '';
    }
    if (p.hlCanvas?.style) {
      p.hlCanvas.style.clipPath = '';
      p.hlCanvas.style.opacity = '';
    }
    p.needsRepaint = true;
  }
}

export function countStashEntryPixels(entry: PageDomStashEntry): number {
  const seen = new Set<HTMLCanvasElement>();
  let total = 0;
  for (const p of entry.rendered.values()) {
    for (const c of collectPageCanvases(p)) {
      if (seen.has(c)) continue;
      seen.add(c);
      if (c.width > 0 && c.height > 0) total += c.width * c.height;
    }
  }
  for (const shell of entry.shells.values()) {
    const shellCanvases = shell?.querySelectorAll?.('canvas');
    if (!shellCanvases) continue;
    for (const c of Array.from(shellCanvases)) {
      if (seen.has(c)) continue;
      seen.add(c);
      if (c.width > 0 && c.height > 0) total += c.width * c.height;
    }
  }
  return total;
}

export function countPageDomStashPixels(stash: Map<string, PageDomStashEntry>): number {
  let total = 0;
  for (const entry of stash.values()) {
    total += countStashEntryPixels(entry);
  }
  return total;
}

export function destroyPageDomStashEntryHelper(entry: PageDomStashEntry): void {
  const seen = new Set<HTMLCanvasElement>();
  for (const p of entry.rendered.values()) {
    for (const c of collectPageCanvases(p)) {
      if (seen.has(c)) continue;
      seen.add(c);
      c.width = 0;
      c.height = 0;
    }
  }
  for (const shell of entry.shells.values()) {
    const shellCanvases = shell?.querySelectorAll?.('canvas');
    if (!shellCanvases) continue;
    for (const c of Array.from(shellCanvases)) {
      if (seen.has(c)) continue;
      seen.add(c);
      c.width = 0;
      c.height = 0;
    }
  }
  entry.rendered.clear();
  entry.shells.clear();
}

/**
 * Enforces both the LRU tab count cap and a strict pixel cap across all
 * stashed inactive tabs (including when only a single large tab remains).
 * Preserves instant reactivation by dropping transient scratch/chunk surfaces
 * and farthest off-screen pages before ever evicting the active page(s).
 */
export function enforcePageDomStashBudget(
  stash: Map<string, PageDomStashEntry>,
  getAnchorPageIndex: (docId: string) => number,
  maxTabs: number = MAX_STASHED_TABS,
  maxPixels: number = MAX_STASH_PIXELS
): void {
  for (const entry of stash.values()) {
    for (const p of entry.rendered.values()) {
      releasePageTransientScratchCanvases(p);
    }
  }

  while (stash.size > maxTabs) {
    const oldest = stash.keys().next().value;
    if (oldest === undefined) break;
    const entry = stash.get(oldest);
    stash.delete(oldest);
    if (entry) destroyPageDomStashEntryHelper(entry);
  }

  let totalPixels = countPageDomStashPixels(stash);
  while (stash.size > 1 && totalPixels > maxPixels) {
    const oldest = stash.keys().next().value;
    if (oldest === undefined) break;
    const entry = stash.get(oldest);
    stash.delete(oldest);
    if (entry) {
      totalPixels -= countStashEntryPixels(entry);
      destroyPageDomStashEntryHelper(entry);
    }
  }

  if (totalPixels <= maxPixels || stash.size === 0) return;

  // Hard cap enforcement for the single remaining stashed tab:
  const lastDocId = stash.keys().next().value;
  if (lastDocId === undefined) return;
  const lastEntry = stash.get(lastDocId);
  if (!lastEntry) return;

  // Stage 1: Drop high-DPI viewport chunk canvases (rebuilt cleanly on reactivation).
  for (const p of lastEntry.rendered.values()) {
    releasePageChunkCanvases(p);
  }
  totalPixels = countStashEntryPixels(lastEntry);
  if (totalPixels <= maxPixels) return;

  // Stage 2: Evict off-screen rendered pages farthest from the tab's active page first.
  const anchorPage = getAnchorPageIndex(lastDocId);
  const sortedPages = Array.from(lastEntry.rendered.keys()).sort(
    (a, b) => Math.abs(b - anchorPage) - Math.abs(a - anchorPage)
  );
  for (const pageIndex of sortedPages) {
    if (totalPixels <= maxPixels) break;
    const p = lastEntry.rendered.get(pageIndex);
    if (!p) continue;
    releasePageCanvases(p);
    p.container?.classList?.remove('is-page-rendered');
    for (const el of [
      p.pdfCanvas, p.chunkCanvas, p.hlCanvas, p.hlChunkCanvas,
      p.annotCanvas, p.annotChunkCanvas, p.scratchCanvas, p.scratchChunkCanvas, p.linkLayer
    ]) {
      if (el && el.parentNode === p.container) {
        p.container.removeChild(el);
      }
    }
    lastEntry.rendered.delete(pageIndex);
    totalPixels = countStashEntryPixels(lastEntry);
  }

  // Stage 3: If even a single page exceeded the cap (or no rendered pages remain),
  // evict the stash entry completely so reactivation mounts fresh.
  if (lastEntry.rendered.size === 0 || totalPixels > maxPixels) {
    stash.delete(lastDocId);
    destroyPageDomStashEntryHelper(lastEntry);
  }
}

class VeditorApp {
  private _scrollContainer: HTMLElement;
  private _pagesWrapper: HTMLElement;
  private _emptyStateView: HTMLElement;
  private _fileInput: HTMLInputElement;
  private _renderedPages: Map<number, {
    container: HTMLElement;
    pdfCanvas: HTMLCanvasElement;
    chunkCanvas?: HTMLCanvasElement;
    hlCanvas: HTMLCanvasElement;
    hlChunkCanvas?: HTMLCanvasElement;
    annotCanvas: HTMLCanvasElement;
    annotChunkCanvas?: HTMLCanvasElement;
    scratchCanvas: HTMLCanvasElement;
    scratchChunkCanvas?: HTMLCanvasElement;
    linkLayer?: HTMLElement;
    linksLoadedKey?: string;
    /**
     * Signature of the layout that produced this element's current size
     * (zoom | render dpr | page rotation). A change means every backing store
     * was resized — and therefore blanked — so both the PDF raster and the
     * annotation layers have to be regenerated before the page is shown again.
     */
    geomKey?: string;
    /** PDF raster is stale (geometry changed) and must be re-rendered. */
    needsRaster?: boolean;
    /** Annotation/pattern layers were blanked by a resize and need a repaint. */
    needsRepaint?: boolean;
    /** Lightweight full-page base annotation preview needs a quiet background refresh. */
    annotBaseDirty?: boolean;
    /** Lightweight full-page base highlighter preview needs a quiet background refresh. */
    hlBaseDirty?: boolean;
  }> = new Map();
  /** Lightweight zero-VRAM placeholder page shells kept mounted ahead of fast scrolls. */
  private _shellLayout?: ReturnType<typeof viewportManager.getAllLayouts>;
  private _shellCenter = -1;
  private _pageShells: Map<number, HTMLElement> = new Map();
  private _placeholderShellTemplate: HTMLElement | null = null;
  /**
   * Detached rendered-page DOM per inactive tab (LRU, max 4 docs). Switching
   * away detaches the outgoing document's containers/canvases WITHOUT
   * zeroing their backing stores; switching back reattaches them verbatim
   * when the geometry signature still matches — no teardown, remount, PDF
   * re-blit, or annotation repaint on the switch path.
   */
  private _pageDomStash: Map<string, PageDomStashEntry> = new Map();
  private _postOpenTasks: Map<string, Set<{ timerId: number; flushOnClose?: () => void }>> = new Map();
  private _dimUpdateTimer: number | null = null;

  private _lastZoom: number = 1.0;
  private _lastDocId: string | null = null;
  private _lastViewMode: string = 'continuous';
  private _lastRotationSig: string = '';
  /**
   * `fileData` reference at the last page-structure apply. Page ops that change
   * the bytes always install a fresh `Uint8Array`, so identity inequality is an
   * exact "the PDF was rewritten" test — a record-only change (page rotation)
   * then skips both the engine reload and the full IndexedDB re-save.
   */
  private _structureBytes: { doc: DocumentSession; bytes: Uint8Array } | null = null;
  /** Generation token: concurrent tab switches invalidate stale async work. */
  private _docSwitchSeq: number = 0;
  /** Document ID currently in-flight for a tab switch (prevents re-entrant store.notify skips). */
  private _switchingToDocId: string | null = null;
  /** Guards against duplicate background session recoveries for the same docId. */
  private _reloadingDocIds: Set<string> = new Set();

  private _zoomCommitTimer: number | null = null;
  private _chunkUpdateTimer: number | null = null;
  private _lastFastScrollTime = 0;
  private _isFastScrolling: boolean = false;
  private _fastScrollStreak: number = 0;
  private _slowScrollStreak: number = 0;
  private _isScrollingActive: boolean = false;
  private _scrollIdleTimer: number | null = null;
  private _scrollMountRafId: number | null = null;
  private _suppressChunkUpdateInRender: boolean = false;
  private _starPromptTimerId: number | null = null;
  private _lastStarInteractionAt: number = 0;
  private _annotBaseSyncTimer: number | null = null;
  private _pendingBaseAnnotSyncPages: Set<number> = new Set();
  private _lastScrollTop: number = 0;
  private _lastScrollLeft: number = 0;
  private _lastScrollTime: number = 0;
  private _previewRafId: number | null = null;
  private _previewPendingFactor: number = 1;
  private _previewPendingCenter: { x: number; y: number } | null = null;
  private _isZoomGestureActive: boolean = false;
  private _zoomGestureState: ZoomGestureTransformState | null = null;
  private _zoomGestureScrollLeft: number = 0;
  private _zoomGestureScrollTop: number = 0;
  private _zoomGestureRect: { left: number; top: number; width: number; height: number } | null = null;
  private _zoomGestureLastFocal: { x: number; y: number } | null = null;
  private _zoomGestureTargets: Array<{ container: HTMLElement; left: number; top: number; promoted: boolean }> = [];
  private _zoomAnimRafId: number | null = null;
  private _zoomAnimStartZoom: number = 1;
  private _zoomAnimCurrentZoom: number = 1;
  private _zoomAnimTargetZoom: number = 1;
  private _zoomAnimAlignScrollLeft: boolean = false;
  private _viewModeTransitionTimer: number | null = null;
  private _singlePageEdgeScroller: SinglePageEdgeScroller = new SinglePageEdgeScroller();
  /** Most recently drawn page whose scratchpad backing store stays pooled to avoid per-stroke Cairo allocations. */
  private _warmScratchPageIndex: number = -1;
  private _lastCanvasActivity = 0;
  private _deferredChunkRefresh = false;
  private _scratchPrewarmTimer: number | null = null;
  /** Memoized cursor signature & string to avoid regenerating SVG data-URI cursors on unrelated store.notify() calls. */
  private _lastCursorSig: string = '';
  private _lastCursorValue: string = '';
  /**
   * 0ms GPU floating tool cursor overlay (`#veditor-tool-cursor`).
   * Used for Eraser on all platforms (prevents missing eraser ring on Wayland)
   * and for Pen/Highlighter on Electron (prevents
   * Wayland/Hyprland from reverting custom SVG cursors to the OS arrow).
   */
  private _floatingCursorEl: HTMLDivElement | null = null;
  private _floatingCursorSig: string = '';
  private _floatingCursorHotspotX: number = 0;
  private _floatingCursorHotspotY: number = 0;
  private _floatingCursorLastClient: { x: number; y: number } | null = null;
  private _floatingCursorVisible: boolean = false;
  /** Shared rAF coalescer for unpressed pointermove hover work (240–1000Hz Linux mice). */
  private _hoverRafId: number | null = null;
  private _pendingHover: {
    event: PointerEvent;
    pageIndex: number;
    canvas: HTMLCanvasElement;
  } | null = null;

  /**
   * Hand-tool pan drag: pointer id + grab point + scroll origin. While set,
   * moves scroll the document instead of drawing anything.
   */
  private _handPan: {
    pointerId: number;
    startX: number;
    startY: number;
    scrollL: number;
    scrollT: number;
    canvas: HTMLElement;
    isTouchPan?: boolean;
    pageIndex?: number;
    moved?: boolean;
    startedAt?: number;
    lastX?: number;
    lastY?: number;
    lastMoveAt?: number;
    vx?: number;
    vy?: number;
  } | null = null;
  private _touchPanRafId: number | null = null;
  private _touchPanPendingScroll: { left: number; top: number } | null = null;
  private _touchKineticRafId: number | null = null;
  private _postPinchIgnoredTouchIds: Set<number> = new Set();
  private _twoFingerPanPendingDelta: { dx: number; dy: number } | null = null;
  private _twoFingerPanRafId: number | null = null;
  /** Remembered non-hand tool + custom slot for Spacebar Toggle Pan (or held Space temporary hand). */
  private _spacePrevTool: ToolType | null = null;
  private _spacePrevSlotId: string | null = null;
  private _spacePrevTextOnly: boolean = false;
  private _spaceHoldActive: boolean = false;

  private switchAdjacentDocumentTab(delta: 1 | -1): boolean {
    const targetId = getAdjacentTabId(
      store.documentTabs,
      store.activeDocument?.id ?? null,
      delta
    );
    if (!targetId) return false;
    store.switchDocumentTab(targetId);
    return true;
  }

  private activateToolOrSlot(tool: ToolType, slotId: string | null, textOnly = false): void {
    if (slotId && store.getCustomToolbarSlot(slotId)) {
      store.activateToolbarSlot(slotId);
    } else {
      store.setActiveTool(tool, textOnly);
    }
  }

  /**
   * Resolves any active temporary Spacebar hold-hand override BEFORE the
   * outgoing tab's tool state is captured, and clears remembered toggle-pan
   * state so stale keyups or toggle memory never affect the destination tab.
   */
  private finalizeSpaceOverrideBeforeDocChange(): void {
    const wasHold = this._spaceHoldActive;
    const prevTool = this._spacePrevTool;
    const prevSlotId = this._spacePrevSlotId;
    const prevTextOnly = this._spacePrevTextOnly;
    this._spaceHoldActive = false;
    this._spacePrevTool = null;
    this._spacePrevSlotId = null;
    this._spacePrevTextOnly = false;
    if (wasHold && prevTool && store.activeTool === 'hand') {
      this.activateToolOrSlot(prevTool, prevSlotId, prevTextOnly);
    }
  }
  /** Last hand-tool press, for manual double-press quick-select detection. */
  private _lastHandTap: { time: number; x: number; y: number } | null = null;
  /** Most recent pointer coordinates over a rendered PDF page canvas. */
  private _lastCanvasPointer: { pageIndex: number; point: Point; inside: boolean } | null = null;
  /** Timestamp of an internal Ctrl+C/Ctrl+X triggered right before the browser's copy/cut event. */
  private _pendingInternalClipboardAt: number = 0;
  /** Optional category folderId remembered while the fallback <input type="file"> picker is open. */
  private _pendingImportFolderId: string | null = null;
  private _lastAutoRecoverKey: string = '';

  private syncAutoRecoverConfig(): void {
    const enabled = store.appSettings.autoRecoverEnabled !== false;
    const intervalMinutes = store.appSettings.autoRecoverIntervalMinutes ?? 5;
    const key = `${enabled ? 1 : 0}:${intervalMinutes}`;
    if (key === this._lastAutoRecoverKey) return;
    this._lastAutoRecoverKey = key;
    autoRecover.configure({ enabled, intervalMinutes });
  }

  private cloneRecoveryData<T>(val: T): T {
    try {
      return structuredClone(val);
    } catch {
      return JSON.parse(JSON.stringify(val));
    }
  }

  private async restoreAutoRecoverSnapshot(snapshot: AutoRecoverSnapshot): Promise<boolean> {
    const targetCanon = snapshot.nativeFilePath ? canonicalizeFilePath(snapshot.nativeFilePath) : '';
    let docId: string | null = store.openDocuments.has(snapshot.docId) ? snapshot.docId : null;
    if (!docId && targetCanon) {
      for (const openDoc of store.openDocuments.values()) {
        if (!openDoc.readOnly && canonicalizeFilePath(openDoc.nativeFilePath) === targetCanon) {
          docId = openDoc.id;
          break;
        }
      }
    }

    if (!docId && snapshot.nativeFilePath && isDesktop()) {
      docId = await this.openNativeFile(snapshot.nativeFilePath);
    }

    if (!docId) {
      const availability = await inspectDocumentSessionAvailability(snapshot.docId);
      if (availability.byteLength >= 8) {
        await this.openRecentById(snapshot.docId);
        docId = store.activeDocument?.id ?? null;
      }
    }

    const doc = docId
      ? (store.openDocuments.get(docId) ??
        (store.activeDocument?.id === docId ? store.activeDocument : undefined))
      : undefined;

    if (!doc) {
      const fallbackJson = JSON.stringify(
        {
          app: 'veditor',
          recoveredAt: new Date(snapshot.savedAt).toISOString(),
          docName: snapshot.docName,
          annotations: snapshot.annotations
        },
        null,
        2
      );
      const baseName = snapshot.docName.replace(/\.pdf$/i, '') || 'recovered';
      dataExporter.downloadTextFile(
        fallbackJson,
        `${baseName}-recovered-annotations.json`,
        'application/json'
      );
      await autoRecover.deleteSnapshot(snapshot.docId);
      showToast(
        tr(
          `Original PDF for ${bidiIsolate(snapshot.docName)} was unavailable; downloaded annotations JSON instead.`,
          `فایل اصلی ${bidiIsolate(snapshot.docName)} در دسترس نبود؛ نسخه JSON یادداشت‌ها دانلود شد.`
        ),
        'info'
      );
      return false;
    }

    // Apply recovered annotations/state onto the opened document while keeping
    // the clean disk baseline captured in loadPDF intact for Discard / Safe Save.
    doc.annotations = this.cloneRecoveryData(snapshot.annotations || {});
    doc.annotationsInitialized = true;
    if (snapshot.userBookmarks) {
      doc.userBookmarks = this.cloneRecoveryData(snapshot.userBookmarks);
    }
    if (snapshot.formValues) {
      doc.formValues = this.cloneRecoveryData(snapshot.formValues);
    }
    if (snapshot.layers) {
      doc.layers = this.cloneRecoveryData(snapshot.layers);
    }
    const hasRotations =
      Boolean(snapshot.pageRotations && Object.keys(snapshot.pageRotations).length > 0);
    if (hasRotations && snapshot.pageRotations) {
      store.setPageRotationsForDoc(doc.id, snapshot.pageRotations);
    }
    if (doc.pageCount > 0) {
      const clampedPage = Math.max(0, Math.min(doc.pageCount - 1, snapshot.activePageIndex || 0));
      doc.activePageIndex = clampedPage;
      store.setActivePageIndex(clampedPage);
      if (hasRotations) {
        viewportManager.updateLayout(true);
      }
      if (clampedPage > 0) {
        viewportManager.scrollToPage(clampedPage, { behavior: 'auto' });
      }
    }
    doc.lastModifiedAt = Math.max(Date.now(), (doc.lastSavedAt ?? doc.createdAt ?? 0) + 1);
    autoRecover.markSnapshotSignature(
      doc.id,
      computeSnapshotSignature(doc, store.getPageRotationsForDoc(doc.id))
    );
    if (doc.id !== snapshot.docId) {
      await autoRecover.deleteSnapshot(snapshot.docId);
    }
    store.notify();
    this.repaintAllRenderedAnnotations();
    return true;
  }

  private async checkAndPromptAutoRecover(): Promise<void> {
    try {
      const snapshots = await autoRecover.listRecoverableSnapshots();
      if (snapshots.length === 0) return;

      const result = await showAutoRecoverDialog(snapshots);
      if (result.action === 'later') {
        return;
      }
      if (result.action === 'discard') {
        await autoRecover.clearAllSnapshots();
        showToast(tr('Recovery snapshots discarded', 'نسخه‌های بازیابی حذف شدند'), 'info');
        return;
      }

      const selectedSet = new Set(result.selectedDocIds);
      let restoredCount = 0;
      for (const snap of snapshots) {
        if (!selectedSet.has(snap.docId)) {
          await autoRecover.deleteSnapshot(snap.docId);
          continue;
        }
        const restored = await this.restoreAutoRecoverSnapshot(snap);
        if (restored) restoredCount++;
      }

      if (restoredCount > 0) {
        showToast(
          tr(
            'Recovered unsaved annotations. Press Ctrl+S to save changes to the PDF.',
            'یادداشت‌های ذخیره‌نشده بازیابی شدند. برای ثبت در PDF کلیدهای Ctrl+S را بزنید.'
          ),
          'success'
        );
      }
    } catch (err) {
      console.warn('AutoRecover check failed:', err);
    }
  }
  private _annotationMenu = new AnnotationContextMenu();
  /** Timestamp of recent primary stylus pen activity to suppress OS press-and-hold contextmenu. */
  private _lastPrimaryPenAt: number = 0;
  /** Set when pointer leaves window/writing area or window blurs so re-entry forces fresh OS cursor IPC. */
  private _cursorNeedsReapply: boolean = false;
  private _cursorReapplyRafId: number | null = null;
  private _cursorReapplyTimerId: number | null = null;
  /** Tracks last pointerType seen inside the writing area to detect mouse/pen/eraser switches. */
  private _lastWritingPointerType: string = '';
  /** Timestamp of the most recent stylus pointer event inside the writing area. */
  private _lastPenHoverAt: number = 0;
  /** Timestamp of last forceReapplyCanvasCursors call to coalesce rapid re-entry events. */
  private _lastCursorReapplyAt: number = 0;
  /** Generation counter to cancel stale deferred text/link/Tier-2 preload work. */
  private _visibleRenderGen: number = 0;

  constructor() {
    this._scrollContainer = document.getElementById('document-scroll-container') as HTMLElement;
    this._pagesWrapper = document.getElementById('document-pages-wrapper') as HTMLElement;
    this._scrollContainer.style.overflowAnchor = 'none';
    this._scrollContainer.style.scrollBehavior = 'auto';
    this._emptyStateView = document.getElementById('empty-state-view') as HTMLElement;

    // Create hidden file input for opening PDFs
    this._fileInput = document.createElement('input');
    this._fileInput.type = 'file';
    this._fileInput.accept = 'application/pdf';
    this._fileInput.style.display = 'none';
    document.body.appendChild(this._fileInput);
    window.app = this;

    this.init();
  }

  private setupTabCleanup() {
    store.onBeforeDocumentChange(() => {
      this.finalizeSpaceOverrideBeforeDocChange();
    });

    // Clean up cached PDF documents and history when a tab is closed
    store.onTabClosed((tabId, closedDoc) => {
      if (this._structureBytes?.doc.id === tabId) this._structureBytes = null;
      this.destroyPageDomStash(tabId);
      pdfEngine.unloadDoc(tabId);
      clearFormFieldsCache(tabId);
      history.removeDocument(tabId);
      const wasDiscarded = wasDocumentDiscarded(tabId);
      if (wasDiscarded) {
        clearDiscardedFlag(tabId);
      }
      this.cancelPostOpenTasks(tabId, !wasDiscarded);
      if (closedDoc) {
        void flushDocPosition(closedDoc);
      }
      forgetFileHandle(tabId);
      forgetSavedSnapshot(tabId);
      if (!closedDoc?.readOnly) {
        void autoRecover.deleteSnapshot(tabId);
      }
      // Nothing left open: the landing page is about to show. Reset the
      // scroll container so it doesn't inherit a bottom-scrolled offset
      // from whatever document was just closed.
      if (store.openDocuments.size === 0) {
        this._scrollContainer.scrollTop = 0;
        this._scrollContainer.scrollLeft = 0;
      }
    });
  }

  private async init() {
    // 0. Kill the native browser/OS context menu everywhere. Components that
    //    want a right-click menu (canvas pages, thumbnails, tabs, library
    //    items) build their own themed one via openContextMenu() and call
    //    preventDefault() themselves; this is just the fallback for every
    //    other surface (empty chrome, header, body) that doesn't.
    document.addEventListener('contextmenu', (e) => e.preventDefault());
    void clearAllUndoSpill();
    installCustomColorPickerInterceptor();
    void preloadBundledPersianFonts().then(() => {
      this.repaintAllRenderedAnnotations();
    });
    stampTool.onImageLoaded(() => this.repaintAllRenderedAnnotations());
    signatureTool.onImageLoaded(() => this.repaintAllRenderedAnnotations());
    // 0b. In Tauri desktop (especially Windows WebView2), `<a target="_blank">` does not open
    //     the OS default browser automatically; intercept external links and invoke native open.
    if (isTauri()) {
      document.addEventListener('click', (e) => {
        if (e.defaultPrevented) return;
        const target = e.target;
        if (!(target instanceof Element)) return;
        const anchor = target.closest<HTMLAnchorElement>('a[href]');
        if (!anchor) return;
        const href = anchor.getAttribute('href') || '';
        if (isAllowedExternalUrl(href)) {
          e.preventDefault();
          void openExternalUrl(href);
        }
      });
    }

    const markWindowCursorDirty = (clearLastPos: boolean) => {
      this._cursorNeedsReapply = true;
      this.cancelPendingHover();
      if (this._cursorReapplyRafId !== null) window.cancelAnimationFrame(this._cursorReapplyRafId);
      this._cursorReapplyRafId = null;
      if (this._cursorReapplyTimerId !== null) window.clearTimeout(this._cursorReapplyTimerId);
      this._cursorReapplyTimerId = null;
      this.hideFloatingToolCursor();
      if (clearLastPos) {
        this._floatingCursorLastClient = null;
        this._lastWritingPointerType = '';
        this._lastPenHoverAt = 0;
      }
    };

    const resetTransientTouchState = () => {
      pointerHandler.finishInterruptedPen();
      this._postPinchIgnoredTouchIds.clear();
      this._singlePageEdgeScroller.reset();
      this.cancelTouchKineticScroll();
      this.cancelTouchPanRaf();
      gestureEngine.reset();
      palmRejection.reset();
      this.endHandPan();
      if (this._isZoomGestureActive) {
        this.commitZoomPreview();
      }
    };

    window.addEventListener('blur', () => {
      store.clearInternalClipboardPreference();
      markWindowCursorDirty(false);
      resetTransientTouchState();
    });
    const restoreWindowCursor = () => {
      if (document.hidden) return;
      if (this._deferredChunkRefresh) this.scheduleChunkUpdate();
      this.refreshIdleInkSurface(store.activePageIndex);
      this.forceReapplyCanvasCursors(false);
    };
    window.addEventListener('focus', restoreWindowCursor);
    window.addEventListener('pageshow', restoreWindowCursor);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        markWindowCursorDirty(false);
        resetTransientTouchState();
      } else {
        restoreWindowCursor();
      }
    });
    document.documentElement.addEventListener('mouseleave', () => {
      markWindowCursorDirty(true);
    });
    document.documentElement.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'touch') {
        markWindowCursorDirty(true);
      }
      if ((e.pointerType === 'pen' || e.pointerType === 'eraser') && store.toolSettings.palmRejectionEnabled) {
        palmRejection.registerPointer(e);
      }
    });
    document.documentElement.addEventListener('mouseenter', () => {
      this.forceReapplyCanvasCursors(false);
    });
    document.documentElement.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'touch') {
        this.forceReapplyCanvasCursors(false);
      }
    });
    getElectronBridge()?.onWindowFocused?.(restoreWindowCursor);
    window.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') {
        this._cursorNeedsReapply = true;
        this._lastWritingPointerType = 'touch';
        this.hideFloatingToolCursor();
        return;
      }
      this._floatingCursorLastClient = { x: e.clientX, y: e.clientY };
      if (!store.activeDocument || this._handPan) {
        this.hideFloatingToolCursor();
        return;
      }
      if (this.isTargetInPdfWritingArea(e.target, e.clientX, e.clientY)) {
        const now = performance.now();
        const isStylusPointer = e.pointerType === 'pen' || e.pointerType === 'eraser';
        const pointerTypeSwitched =
          Boolean(this._lastWritingPointerType) &&
          this._lastWritingPointerType !== e.pointerType;
        const stylusProximityGap =
          isStylusPointer &&
          this._lastPenHoverAt > 0 &&
          now - this._lastPenHoverAt > 300;
        this._lastWritingPointerType = e.pointerType;
        if (isStylusPointer) {
          this._lastPenHoverAt = now;
          if (store.toolSettings.palmRejectionEnabled) {
            palmRejection.registerPointer(e);
          }
        }
        const scratchTarget =
          e.target instanceof HTMLCanvasElement && e.target.classList.contains('scratchpad-canvas')
            ? e.target
            : undefined;
        if (this._cursorNeedsReapply || pointerTypeSwitched || stylusProximityGap) {
          this.forceReapplyCanvasCursors(true);
        }
        const isStylusEraser = pointerHandler.isStylusEraserEvent(e);
        if (scratchTarget && !pointerHandler.isPointerDown) {
          const effTool: ToolType = isStylusEraser ? 'eraser' : store.activeTool;
          const floating = shouldUseFloatingToolCursor(effTool, store.toolSettings.drawingCursor || 'pen', isElectron(), store.zoom || 1);
          // A native cursor follows the pointer without any DOM or SVG updates.
          if (!floating && !this._floatingCursorVisible && !document.body.classList.contains('writing-cursor-locked')) return;
          if (floating && scratchTarget.style.cursor !== 'none') {
            scratchTarget.style.cursor = 'none';
          }
        }
        this.updateFloatingToolCursor(e.clientX, e.clientY, true, isStylusEraser, scratchTarget);
      } else {
        this._cursorNeedsReapply = true;
        if (this._floatingCursorVisible && !pointerHandler.isPointerDown) {
          this.hideFloatingToolCursor();
        }
      }
    }, { passive: true, capture: true });

    // 1. Reflect saved theme, accent, density, direction & focus mode onto the
    //    document, and keep them in sync for the rest of the session.
    initAppearanceSync();

    // 1b. Tag Linux desktop/WebKitGTK environments so CSS can disable expensive
    //     per-frame backdrop-filter blurs over the scrolling canvas.
    //     Exclude Chromium Electron so GPU compositor layer promotion stays active.
    if (typeof navigator !== 'undefined' && !isElectron()) {
      const ua = `${navigator.userAgent || ''} ${navigator.platform || ''}`;
      if (/Linux/i.test(ua) && !/Android/i.test(ua)) {
        document.documentElement.classList.add('platform-linux');
      }
    }
    if (isDesktop()) {
      document.documentElement.classList.add('platform-desktop');
    }
    if (isElectron()) {
      document.documentElement.classList.add('platform-electron');
    }
    this.initFloatingToolCursor();
    onCrossCursorAssetReady(() => {
      this.updateCanvasCursors(true);
    });
    setPersistenceErrorHandler((msg) => {
      showToast(msg, 'error');
    });

    // 2. Initialize Components
    new HeaderComponent(
      document.getElementById('app-header') as HTMLElement,
      () => void this.requestOpenFile(),
      () => this.openAddTabLanding()
    );
    new ToolbarComponent(
      document.getElementById('app-floating-toolbar') as HTMLElement
    );
    new SidePanelsComponent(document.getElementById('app-sidebar') as HTMLElement);
    new PropertiesPanelComponent(document.getElementById('app-properties-panel') as HTMLElement);
    new ViewControlsComponent(document.getElementById('app-view-controls') as HTMLElement);
    const historyControlsEl = document.getElementById('app-history-controls');
    if (historyControlsEl) {
      new HistoryControlsComponent(historyControlsEl);
    }
    new ScratchpadComponent(document.getElementById('app-scratchpad') as HTMLElement);
    const viewportHost = document.getElementById('app-viewport-container') as HTMLElement;
    new FloatingPropsBarComponent(viewportHost);
    new VirtualRulerComponent(viewportHost);
    new SnapshotController(this._scrollContainer, viewportHost);

    const pp = document.getElementById('app-properties-panel');
    if (pp) pp.style.display = 'none';

    if (!store.activeDocument) {
      const tb = document.getElementById('app-floating-toolbar');
      if (tb) tb.style.display = 'none';
      const vc = document.getElementById('app-view-controls');
      if (vc) vc.style.display = 'none';
      if (historyControlsEl) historyControlsEl.style.display = 'none';
    }

    const modalContainer = (document.getElementById('modal-container') || document.body) as HTMLElement;
    const commandPaletteEl = document.getElementById('command-palette-container') || modalContainer;
    const shortcutsModalEl = document.getElementById('shortcuts-modal-container') || modalContainer;
    const settingsModalEl = document.getElementById('settings-modal-container') || modalContainer;
    const signatureModalEl = document.getElementById('signature-modal-container') || modalContainer;

    new CommandPaletteComponent(commandPaletteEl);
    new ShortcutsModalComponent(shortcutsModalEl);
    deviceControls.init();
    new SettingsModalComponent(settingsModalEl);
    new SignatureDialogComponent(signatureModalEl);

    // 3. Initialize Viewport Manager
    viewportManager.init(
      this._scrollContainer,
      this._pagesWrapper,
      (visibleIndices) => this.renderVisiblePages(visibleIndices)
    );
    viewportManager.setAnimatedZoomHandler((targetZoom, opts) => this.animateZoomTo(targetZoom, opts));
    viewportManager.setImmediateScrollListener((scrollTop, viewH) => {
      if (this._isZoomGestureActive || store.isDocSwitching || store.isZoomAdjusting) return;
      const doc = store.activeDocument;
      if (!doc) return;
      // For <=240-page docs all shells are already mounted on layout; only
      // slide the shell pool on scroll for huge PDFs or incomplete pools.
      if (doc.pageCount > 240 || this._pageShells.size < doc.pageCount) {
        const centerPage = viewportManager.findCenterPageForScroll(scrollTop, viewH);
        this.syncPlaceholderShells(centerPage);
      }
    });

    // Clear active selection / PDF text selection when clicking on the outer viewport background outside pages
    this._scrollContainer.addEventListener('pointerdown', (e) => {
      this._previewJob?.abort();
      this.stopMotionPreviews();
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        (target === this._scrollContainer || target === this._pagesWrapper) &&
        (store.selectedAnnotationIds.size > 0 || store.textSelection)
      ) {
        store.clearSelection();
        store.setTextSelection(null);
        this.repaintAllRenderedAnnotations();
      }
    });

    // Background dimension fills (true page sizes arriving after first paint)
    // correct the layout so mixed-size docs stop overlapping. Defer while actively
    // scrolling/coasting so layout recalculation never stalls or snaps momentum.
    pdfEngine.onDimensionsUpdated((docId) => {
      const applyDims = () => {
        this._dimUpdateTimer = null;
        if (store.activeDocument?.id !== docId) return;
        if (store.isDocSwitching) return;
        if (
          pointerHandler.isPointerDown ||
          this._isFastScrolling ||
          this._isScrollingActive ||
          this._isZoomGestureActive ||
          this._scrollContainer.dataset.kineticScrolling === '1'
        ) {
          if (this._dimUpdateTimer !== null) window.clearTimeout(this._dimUpdateTimer);
          this._dimUpdateTimer = window.setTimeout(applyDims, 160);
          return;
        }
        // Preserve the page under the viewport even when earlier placeholder
        // heights change. Restore before handleScroll can persist a stale page.
        const scroller = this._scrollContainer;
        const top = scroller.scrollTop;
        const left = scroller.scrollLeft;
        const index = viewportManager.findCenterPageForScroll(top, scroller.clientHeight);
        const before = viewportManager.getLayout(index);
        viewportManager.updateLayout(true, { deferMount: true });
        const after = viewportManager.getLayout(index);
        scroller.scrollTop = before && after ? top + after.top - before.top : top;
        scroller.scrollLeft = left;
        viewportManager.handleScroll(true);
      };
      if (this._dimUpdateTimer !== null) {
        window.clearTimeout(this._dimUpdateTimer);
        this._dimUpdateTimer = null;
      }
      applyDims();
    });

    // Rebuilding a notebook replaces its PDF bytes, so invalidate mounted pages
    // in place without tearing down active containers/scratchpads mid-stroke.
    notebookController.init(() => {
      const count = store.activeDocument?.pageCount ?? 0;
      if (count === 0) {
        this.clearRenderedPages();
      } else {
        this.invalidateRenderedPagesInPlace(count);
      }
      viewportManager.updateLayout(true);
    });

    // A page operation rewrites the bytes and renumbers every page, so the
    // cached pdf.js proxy is worthless and every mounted element is stale.
    // This runs for undo/redo as well, since PageOpsCommand restores snapshots
    // through the same path.
    onPageStructureChanged((doc) => {
      void this.reloadPageStructure(doc);
    });

    // 4. Setup Drag & Drop and File Select
    this.setupFileHandling();

    // 5. Setup Zoom, Wheel & Navigation
    this.setupZoomAndNavigation();

    // 6. Setup Keyboard Shortcuts
    this.setupGlobalShortcuts();

    // 6b. Paste images copied outside the editor straight onto the page.
    this.setupClipboardImagePaste();

    // Register tab cleanup BEFORE any document can open or restore so closing
    // a tab at any point during startup never leaks per-tab state or caches.
    this.setupTabCleanup();

    // 7a. Register desktop close guard BEFORE awaiting session restore so
    //     clicking Close or Alt+F4 immediately after launch always uses our custom dialog.
    if (isDesktop()) {
      void onWindowCloseRequested(() => this.confirmAppClose());
      onNativeOpenFilePath((path) => { void this.openNativeFile(path); });
    }

    if (__SAVE_BENCH_DIR__) {
      const { runSaveBenchmark } = await import('../scripts/native-save-benchmark');
      await runSaveBenchmark(path => this.openNativeFile(path), () => {
        store.subscribe(() => { void this.handleStoreUpdate(); });
        return id => this.openDocumentReadOnly(id);
      });
      return;
    }

    // 7. Restore the last active document
    await this.restoreActiveSession();

    // 7b. Resume a file double-clicked via the registered file association
    if (isDesktop()) {
      void takeStartupFilePath().then((path) => {
        if (path && !store.activeDocument) void this.openNativeFile(path);
      });
    }

    // 7c. Non-blocking startup update check (can be disabled in Settings → About for 100% offline use).
    updateNotificationController.start();

    // 7d. Configure lightweight annotation-only AutoRecover & check for crash recovery snapshots.
    autoRecover.setDocumentsProvider(() => store.openDocuments.values());
    autoRecover.setRotationsProvider((docId) => store.getPageRotationsForDoc(docId));
    autoRecover.setDirtyPredicate((docId) => isDocumentDirty(docId));
    autoRecover.setBusyPredicate(
      () =>
        pointerHandler.isPointerDown ||
        this._isFastScrolling ||
        this._isScrollingActive ||
        this._isZoomGestureActive ||
        this._scrollContainer.dataset.kineticScrolling === '1'
    );
    autoRecover.setErrorHandler(() => {
      showToast(
        tr(
          'AutoRecover could not write backup snapshot (check disk space or permissions).',
          'امکان ذخیره نسخه پشتیبان AutoRecover نبود (فضای دیسک یا دسترسی را بررسی کنید).'
        ),
        'info'
      );
    });
    this.syncAutoRecoverConfig();
    void this.checkAndPromptAutoRecover();

    // 9. Track document interactions for prompts and flush lightweight scroll
    //    position when the tab hides or unloads (auto-save is disabled).
    history.onChange(() => {
      const now = Date.now();
      if (now - this._lastStarInteractionAt >= 5000) {
        this._lastStarInteractionAt = now;
        recordStarPromptInteraction();
      }
    });
    this.startStarPromptTracker();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (store.activeDocument) void flushDocPosition(store.activeDocument);
      }
    });
    const flushAllOnUnload = () => {
      for (const doc of store.openDocuments.values()) {
        void flushDocPosition(doc);
      }
    };
    window.addEventListener('pagehide', flushAllOnUnload);
    window.addEventListener('beforeunload', flushAllOnUnload);

    // 10. Subscribe to document/page changes
    store.subscribe(() => {
      this.handleStoreUpdate();
      this.syncJumpBackPill();
    });

    this.initJumpBackPill();
    viewportManager.onJumpHistoryChanged(() => {
      this.syncJumpBackPill();
    });

    this.renderEmptyState();
  }

  private _jumpBackPill: HTMLElement | null = null;

  private initJumpBackPill(): void {
    const host = document.getElementById('app-viewport-container') || document.body;
    const pill = document.createElement('div');
    pill.id = 'jump-back-pill';
    pill.className = 'jump-back-pill is-hidden';
    pill.setAttribute('role', 'status');
    pill.innerHTML = `
      <button type="button" class="jump-back-main-btn" id="jump-back-main-btn">
        <span class="jump-back-icon">${getIconSvg('arrowLeft', 14)}</span>
        <span class="jump-back-label" id="jump-back-label"></span>
      </button>
      <button type="button" class="jump-back-dismiss-btn" id="jump-back-dismiss-btn" aria-label="Dismiss">
        ${getIconSvg('close', 12)}
      </button>
    `;
    host.appendChild(pill);
    this._jumpBackPill = pill;

    pill.querySelector('#jump-back-main-btn')?.addEventListener('click', () => {
      viewportManager.popAndRestoreJump();
    });
    pill.querySelector('#jump-back-dismiss-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      viewportManager.dismissLatestJump();
    });
  }

  private syncJumpBackPill(): void {
    const pill = this._jumpBackPill;
    if (!pill) return;
    const entry = viewportManager.getLatestJump();
    if (!entry || !store.activeDocument) {
      pill.classList.add('is-hidden');
      return;
    }
    const pageNum = entry.fromPageIndex + 1;
    const labelEl = pill.querySelector<HTMLElement>('#jump-back-label');
    const mainBtn = pill.querySelector<HTMLButtonElement>('#jump-back-main-btn');
    if (labelEl) {
      labelEl.textContent = tr(`Back to Page ${pageNum}`, `بازگشت به صفحه ${pageNum}`);
    }
    if (mainBtn) {
      mainBtn.title = tr(
        `Return to Page ${pageNum} (Alt + Left Arrow)`,
        `بازگشت به مکان قبلی در صفحه ${pageNum} (Alt + فلش چپ)`
      );
    }
    pill.classList.remove('is-hidden');
  }

  private _landingPage: LandingPageComponent | null = null;

  private renderEmptyState() {
    if (store.activeDocument) {
      document.body.classList.remove('is-landing-unified-header');
      this._emptyStateView.classList.add('is-leaving');
      this._emptyStateView.style.display = 'none';
      this._scrollContainer.classList.add('viewport-active-enter');
      return;
    }

    document.body.classList.toggle('is-landing-unified-header', !isDesktop() && store.documentTabs.length === 0);
    document.body.classList.remove('writing-cursor-locked');
    this.hideFloatingToolCursor();
    this._scrollContainer.classList.remove('viewport-active-enter');
    this._emptyStateView.classList.remove('is-leaving');
    this._emptyStateView.style.display = 'flex';
    if (!this._landingPage) {
      this._landingPage = new LandingPageComponent(this._emptyStateView, {
        onOpenFile: (targetFolderId?: string | null) => {
          void this.requestOpenFile(targetFolderId);
        },
        onOpenDroppedFile: async (file, handle, folder) => {
          await this.openDroppedPdf(file, handle, folder);
        },
        onOpenBytes: async (name, bytes, notebook, folder) => {
          await this.loadPDF(name, bytes, undefined, notebook, { fromLibrary: true }, undefined, folder);
        },
        onOpenRecent: async (docId: string) => {
          await this.openRecentById(docId);
        }
      });
    }
    void this._landingPage.render();
  }

  /** Give the loading overlay a chance to paint before CPU-heavy parsing.
   * Hidden or occluded webviews can throttle animation frames for seconds. */
  private yieldBeforePdfParse(): Promise<void> {
    return new Promise(resolve => {
      if (document.hidden || typeof requestAnimationFrame !== 'function') {
        window.setTimeout(resolve, 0);
        return;
      }
      const timeout = window.setTimeout(() => {
        cancelAnimationFrame(frame);
        resolve();
      }, 32);
      const frame = requestAnimationFrame(() => {
        window.clearTimeout(timeout);
        window.setTimeout(resolve, 0);
      });
    });
  }

  private startStarPromptTracker(): void {
    if (this._starPromptTimerId !== null) return;
    this._starPromptTimerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      recordStarPromptUsage(15_000);
      this.maybeShowGitHubStarPrompt();
    }, 15_000);
  }

  private maybeShowGitHubStarPrompt(): void {
    if (!shouldShowStarPrompt(loadStarPromptState())) return;
    if (
      pointerHandler.isPointerDown ||
      this._isZoomGestureActive ||
      this._isScrollingActive ||
      this._isFastScrolling ||
      this._handPan
    ) {
      return;
    }
    const loadingOverlay = document.getElementById('pdf-loading-overlay');
    if (loadingOverlay && !loadingOverlay.classList.contains('is-hidden')) {
      return;
    }
    if (document.querySelector('.modal-overlay, .inline-text-editor, .sticky-note-editor')) {
      return;
    }
    void showGitHubStarPrompt();
  }

  private async openRecentById(docId: string): Promise<void> {
    if (store.openDocuments.has(docId)) {
      await this.handleAlreadyOpenDocument(docId);
      return;
    }

    const libraryStatus = tr('Loading PDF from library…', 'در حال خواندن فایل از حافظه…');
    this.showPdfLoading('…', libraryStatus, 8);
    const recentDoc = await getRecentDocument(docId);
    if (recentDoc?.filePath && isDesktop()) {
      await this.openNativeFile(recentDoc.filePath);
      return;
    }

    this.showPdfLoading(recentDoc?.name || 'Document.pdf', libraryStatus, 10);

    let session: DocumentSession | undefined;
    try {
      await flushPendingSessionSave();
      if (isDesktop()) {
        const meta = await getDocumentSessionMetadata(docId);
        if (meta?.nativeFilePath) {
          await this.openNativeFile(meta.nativeFilePath);
          return;
        }
      }
      session = await getDocumentSession(docId);
      const diskPath = recentDoc?.filePath || session?.nativeFilePath;
      if (diskPath && isDesktop()) {
        await this.openNativeFile(diskPath);
        return;
      }
    } catch (err) {
      this.hidePdfLoading();
      throw err;
    }
    const fileBytes = session?.fileData;
    if (!fileBytes || fileBytes.byteLength < 8) {
      this.hidePdfLoading();
      showToast(tr('PDF is unavailable', 'فایل PDF در دسترس نیست'), 'error');
      void this._landingPage?.render();
      return;
    }

    const rawName = session?.name || recentDoc?.name || 'Document.pdf';
    const docName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
    const notebook = session?.notebook || recentDoc?.notebook;
    const targetFolderId = recentDoc?.folderId || null;

    const loadedId = await this.loadPDF(
      docName,
      fileBytes,
      docId,
      notebook,
      {
        diskRevision: session?.diskRevision,
        lastModifiedAt: session?.lastModifiedAt,
        lastSavedAt: session?.lastSavedAt,
        activePageIndex: session?.activePageIndex || 0,
        savedScrollTop: session?.savedScrollTop,
        savedScrollLeft: session?.savedScrollLeft,
        annotations: session?.annotations,
        annotationsInitialized: session?.annotationsInitialized,
        importedAnnotationIds: session?.importedAnnotationIds,
        userBookmarks: session?.userBookmarks,
        formValues: session?.formValues,
        pageRotations: session?.pageRotations,
        fromLibrary: true
      },
      undefined,
      targetFolderId
    );

    if (!loadedId) {
      void this._landingPage?.render();
    }
  }

  /**
   * In-app alert modal shown when opening a notebook/PDF that is already open in a tab.
   * Offers continuing in the current active session or opening a Read-Only view of the PDF.
   */
  private promptAlreadyOpenDocument(docId: string): Promise<'continue' | 'readonly' | 'cancel'> {
    const openDoc = store.openDocuments.get(docId);
    const docName = (openDoc?.name || 'Document').replace(/\.pdf$/i, '');
    const isFa = store.appSettings.language === 'fa';

    return new Promise((resolve) => {
      const existing = document.getElementById('already-open-doc-overlay');
      existing?.remove();

      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.id = 'already-open-doc-overlay';
      overlay.innerHTML = `
        <div class="already-open-dialog" role="alertdialog" aria-modal="true" aria-labelledby="already-open-title" aria-describedby="already-open-desc">
          <div class="already-open-body">
            <div class="already-open-head">
              <span class="already-open-icon" aria-hidden="true">${getIconSvg('bookOpen', 19, 1.9)}</span>
              <div style="min-width:0;">
                <h2 id="already-open-title" class="already-open-title">${isFa ? 'این دفترچه هم‌اکنون باز است' : 'Notebook Already Open'}</h2>
                <p class="already-open-docname">${escapeHtml(docName)}</p>
              </div>
            </div>
            <p id="already-open-desc" class="already-open-desc">
              ${isFa
                ? 'این سند در یک تب دیگر باز است. آیا می‌خواهید در جلسه فعلی ادامه دهید یا یک نمای فقط‌خواندنی از پی‌دی‌اف باز کنید؟'
                : 'This notebook is already open in another tab. Would you like to continue in your current session or open a Read-Only view of the PDF?'}
            </p>
          </div>
          <div class="already-open-actions">
            <div class="already-open-btn-row">
              <button type="button" id="already-open-continue-btn" class="primary-btn">
                ${isFa ? 'ادامه در جلسه فعلی' : 'Continue Session'}
              </button>
              <button type="button" id="already-open-readonly-btn" class="secondary-btn">
                ${isFa ? 'باز کردن فقط‌خواندنی' : 'Open Read-Only'}
              </button>
            </div>
            <button type="button" id="already-open-cancel-btn" class="already-open-cancel-btn">
              ${isFa ? 'انصراف' : 'Cancel'}
            </button>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);

      let settled = false;
      const finish = (choice: 'continue' | 'readonly' | 'cancel') => {
        if (settled) return;
        settled = true;
        window.removeEventListener('keydown', onKeyDown, true);
        overlay.remove();
        resolve(choice);
      };

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish('cancel');
        }
      };

      window.addEventListener('keydown', onKeyDown, true);
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) finish('cancel');
      });
      overlay.querySelector('#already-open-continue-btn')?.addEventListener('click', () => finish('continue'));
      overlay.querySelector('#already-open-readonly-btn')?.addEventListener('click', () => finish('readonly'));
      overlay.querySelector('#already-open-cancel-btn')?.addEventListener('click', () => finish('cancel'));
      requestAnimationFrame(() => {
        overlay.querySelector<HTMLButtonElement>('#already-open-continue-btn')?.focus();
      });
    });
  }

  private async openDocumentReadOnly(docId: string): Promise<void> {
    const liveDoc = store.openDocuments.get(docId);
    const stored = (!liveDoc?.fileData || liveDoc.fileData.byteLength < 8)
      ? await getDocumentSession(docId)
      : undefined;
    const bytes = liveDoc?.fileData && liveDoc.fileData.byteLength >= 8 ? liveDoc.fileData : stored?.fileData;
    const name = liveDoc?.name ?? stored?.name;
    if (!bytes || bytes.byteLength < 8 || !name) {
      showToast(tr('Could not open a Read-Only copy of this PDF', 'باز کردن نسخه فقط‌خواندنی این PDF انجام نشد'), 'error');
      return;
    }

    const cloneData = <T>(val: T): T => {
      try {
        return structuredClone(val);
      } catch {
        return JSON.parse(JSON.stringify(val));
      }
    };

    const readOnlyId = `readonly:${docId}:${Date.now()}`;
    await this.loadPDF(
      name,
      // Page operations replace the immutable base. Only the editable state
      // below needs a private snapshot for the read-only tab.
      bytes,
      readOnlyId,
      liveDoc?.notebook ?? stored?.notebook,
      {
        activePageIndex: liveDoc?.activePageIndex ?? stored?.activePageIndex ?? 0,
        savedScrollTop: liveDoc?.savedScrollTop ?? stored?.savedScrollTop,
        savedScrollLeft: liveDoc?.savedScrollLeft ?? stored?.savedScrollLeft,
        annotations: cloneData(liveDoc?.annotations ?? stored?.annotations ?? {}),
        annotationsInitialized: true,
        importedAnnotationIds: (liveDoc?.importedAnnotationIds ?? stored?.importedAnnotationIds)?.slice(),
        userBookmarks: cloneData(liveDoc?.userBookmarks ?? stored?.userBookmarks ?? []),
        formValues: cloneData(liveDoc?.formValues ?? stored?.formValues ?? {}),
        pageRotations: normalizePageRotations(liveDoc ? store.getPageRotationsForDoc(docId) : stored?.pageRotations),
        readOnly: true,
        sourceDocId: docId
      }
    );
  }

  private async handleAlreadyOpenDocument(docId: string): Promise<void> {
    const choice = await this.promptAlreadyOpenDocument(docId);
    if (choice === 'continue') {
      store.switchDocumentTab(docId);
    } else if (choice === 'readonly') {
      await this.openDocumentReadOnly(docId);
    }
  }

  /**
   * Opens the full landing page (recents, folders, sample, notebook, file
   * picker) in a modal so the tab-strip "+" offers every entry point.
   * Hosted on <body> because the header re-renders on every store change and
   * would tear a nested dialog down mid-interaction.
   */
  private openAddTabLanding(): void {
    if (document.getElementById('add-tab-overlay')) return;

    const isFaLang = store.appSettings.language === 'fa';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'add-tab-overlay';
    overlay.innerHTML = `
      <div class="modal-dialog add-tab-dialog" role="dialog" aria-modal="true" aria-label="${isFaLang ? 'تب جدید' : 'Add tab'}">
        <div class="panel-header">
          <span>${isFaLang ? 'باز کردن سند یا دفتر جدید' : 'Add tab'}</span>
          <button id="close-add-tab-btn" class="icon-btn" title="${isFaLang ? 'بستن' : 'Close'}" aria-label="${isFaLang ? 'بستن' : 'Close'}">✕</button>
        </div>
        <div id="add-tab-landing" class="add-tab-landing-body"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    let landing: LandingPageComponent | null = null;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    const close = () => {
      window.removeEventListener('keydown', onEsc);
      landing?.destroy();
      landing = null;
      overlay.classList.add('is-closing');
      window.setTimeout(() => overlay.remove(), 150);
    };
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    overlay.querySelector('#close-add-tab-btn')?.addEventListener('click', close);
    window.addEventListener('keydown', onEsc);

    const host = overlay.querySelector('#add-tab-landing') as HTMLElement;
    landing = new LandingPageComponent(host, {
      onOpenFile: (targetFolderId?: string | null) => {
        void this.requestOpenFile(targetFolderId);
      },
      onOpenDroppedFile: async (file, handle, folder) => {
        close();
        await this.openDroppedPdf(file, handle, folder);
      },
      onOpenBytes: async (name, bytes, notebook, folder) => {
        close();
        await this.loadPDF(name, bytes, undefined, notebook, { fromLibrary: true }, undefined, folder);
      },
      onOpenRecent: async (docId: string) => {
        close();
        await this.openRecentById(docId);
      }
    });
    void landing.render();
  }

  public async requestOpenFile(targetFolderId?: string | null): Promise<void> {
    const resolvedFolderId = targetFolderId ?? null;
    if (isDesktop()) {
      const picked = await nativePickPdfPath();
      if (picked) {
        (document.getElementById('close-add-tab-btn') as HTMLButtonElement | null)?.click();
        await this.openNativeFile(picked, resolvedFolderId);
      }
      return;
    }
    if ('showOpenFilePicker' in window) {
      try {
        const [handle] = await (window as any).showOpenFilePicker({
          types: [
            {
              description: 'PDF Documents (*.pdf)',
              accept: { 'application/pdf': ['.pdf'] }
            }
          ],
          multiple: false
        });
        if (handle) {
          const file = await handle.getFile();
          (document.getElementById('close-add-tab-btn') as HTMLButtonElement | null)?.click();
          const isFa = store.appSettings.language === 'fa';
          this.showPdfLoading(
            file.name,
            isFa ? 'در حال خواندن فایل پی‌دی‌اف…' : 'Reading PDF file…',
            12,
            '1 / 3'
          );
          let bytes: Uint8Array;
          try {
            bytes = new Uint8Array(await file.arrayBuffer());
          } catch (readErr) {
            this.hidePdfLoading();
            throw readErr;
          }
          const docId = await this.loadPDF(
            file.name,
            bytes,
            undefined,
            undefined,
            undefined,
            undefined,
            resolvedFolderId
          );
          if (docId) {
            rememberFileHandle(docId, handle);
          }
          return;
        }
      } catch (err: any) {
        if (err.name === 'AbortError') return;
        console.warn('showOpenFilePicker failed, falling back to file input:', err);
      }
    }
    this._pendingImportFolderId = resolvedFolderId;
    this._fileInput.click();
  }

  private readonly nativeOpens = new Map<string, Promise<string | null>>();

  /**
   * Opens a PDF by its absolute disk path (desktop only): the native file
   * picker, a double-clicked file association, or a second app launch
   * forwarded through the single-instance handler. Reopening a path that
   * already has a session resumes its last page/scroll instead of starting
   * a disconnected duplicate tab.
   */
  private async openNativeFile(
    path: string,
    targetFolderId?: string | null
  ): Promise<string | null> {
    const canonTarget = canonicalizeFilePath(path);
    const pending = this.nativeOpens.get(canonTarget);
    if (pending) return pending;
    const opening = this.loadNativePath(path, canonTarget, targetFolderId).catch(error => {
      console.error('Could not open native PDF safely', error);
      showToast(tr('Could not open the PDF safely. Check the file and available storage.',
        'باز کردن امن فایل ممکن نشد. فایل و فضای ذخیره‌سازی را بررسی کنید.'), 'error');
      return null;
    }).finally(() => this.nativeOpens.delete(canonTarget));
    this.nativeOpens.set(canonTarget, opening);
    return opening;
  }

  private async loadNativePath(
    path: string, canonTarget: string, targetFolderId?: string | null
  ): Promise<string | null> {
    for (const doc of store.openDocuments.values()) {
      if (!doc.readOnly && canonicalizeFilePath(doc.nativeFilePath) === canonTarget && canonTarget) {
        this.hidePdfLoading();
        await this.handleAlreadyOpenDocument(doc.id);
        return doc.id;
      }
    }
    const name = path.split(/[\\/]/).pop() || 'document.pdf';
    const isFa = store.appSettings.language === 'fa';
    this.showPdfLoading(
      name,
      isFa ? 'در حال خواندن فایل پی‌دی‌اف…' : 'Reading PDF file…',
      12,
      '1 / 3'
    );
    stopBackgroundThumbnailQueue();
    let progress = 12;
    try {
      const [{ session: stored, recent: existingRecent }, { bytes: disk, revision: diskRevision }] = await Promise.all([
        flushPendingSessionSave().then(() => findExistingDocByPath(path, { omitCleanPdfBytes: true })),
        readNativePdf(path, (loaded, total) => {
          const next = 12 + Math.floor(15 * loaded / total);
          if (next <= progress) return;
          progress = next;
          this.showPdfLoading(name, isFa ? 'در حال خواندن فایل پی‌دی‌اف…' : 'Reading PDF file…', next);
        })
      ]);
      let effectiveStored = stored;
      if (!disk && stored && (!stored.fileData || stored.fileData.byteLength === 0)) {
        effectiveStored = (await getDocumentSession(stored.id)) ?? stored;
      }
      const { bytes, resume: existing, recovery, revision } = await resolveNativeOpen(disk, effectiveStored, diskRevision);
      if (recovery) {
        const label = tr('Recovered', 'بازیابی‌شده');
        await saveDocumentSession({
          ...recovery, id: createDocumentId(), name: `${label} - ${recovery.name}`,
        }, { includeBytes: true, rethrowOnError: true });
      }
      const resolvedDocId = effectiveStored?.id ?? existingRecent?.id;
      const resolvedFolderId = targetFolderId !== undefined ? targetFolderId : (existingRecent?.folderId ?? null);
      const loadedId = await this.loadPDF(
        name, bytes, resolvedDocId, existing?.notebook ?? (!effectiveStored ? existingRecent?.notebook : undefined),
        {
          diskRevision: revision,
          openedFromDisk: Boolean(disk),
          activePageIndex: existing?.activePageIndex,
          savedScrollTop: existing?.savedScrollTop,
          savedScrollLeft: existing?.savedScrollLeft,
          annotations: existing?.annotations,
          annotationsInitialized: existing?.annotationsInitialized,
          importedAnnotationIds: existing?.importedAnnotationIds,
          userBookmarks: existing?.userBookmarks,
          formValues: existing?.formValues,
          pageRotations: existing?.pageRotations,
          lastModifiedAt: existing?.lastModifiedAt,
          lastSavedAt: existing?.lastSavedAt,
          fromLibrary: Boolean(resolvedDocId)
        }, path, resolvedFolderId
      );
      if (recovery) {
        showToast(tr('The PDF changed. Previous notes are in a separate Recovered library entry.',
          'فایل تغییر کرده است. یادداشت‌های قبلی در کتابخانه با عنوان «بازیابی‌شده» نگه داشته شدند.'), 'info');
      } else if (!disk) {
        showToast(tr('Opened cached copy. Use Save As to save elsewhere.',
          'نسخه محلی باز شد. برای ذخیره در مسیر دیگری از «ذخیره با نام دیگر» استفاده کنید.'), 'info');
      }
      return loadedId;
    } catch (err) {
      progress = 100;
      this.hidePdfLoading();
      throw err;
    }
  }

  private async openDroppedPdf(file: File, handle: FileSystemFileHandle | null, folder?: string | null) {
    const path = getNativePathForDroppedFile(file);
    let id: string | null;
    if (path && isDesktop()) {
      id = await this.openNativeFile(path, folder);
    } else {
      this.showPdfLoading(file.name, tr('Reading PDF file…', 'در حال خواندن فایل پی‌دی‌اف…'), 12);
      try {
        id = await this.loadPDF(file.name, new Uint8Array(await file.arrayBuffer()), undefined, undefined, undefined, undefined, folder);
      } catch (error) {
        this.hidePdfLoading();
        showToast(`Error opening PDF: ${error}`, 'error');
        return;
      }
    }
    if (id && handle) rememberFileHandle(id, handle);
  }

  private setupFileHandling() {
    this._fileInput.addEventListener('change', async () => {
      const targetFolderId = this._pendingImportFolderId;
      this._pendingImportFolderId = null;
      if (this._fileInput.files && this._fileInput.files[0]) {
        const file = this._fileInput.files[0];
        // A pick from the add-tab landing dismisses it via its own closer
        // (keeps the Escape listener cleanup intact).
        (document.getElementById('close-add-tab-btn') as HTMLButtonElement | null)?.click();
        const isFa = store.appSettings.language === 'fa';
        this.showPdfLoading(
          file.name,
          isFa ? 'در حال خواندن فایل پی‌دی‌اف…' : 'Reading PDF file…',
          12,
          '1 / 3'
        );
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await this.loadPDF(
            file.name,
            bytes,
            undefined,
            undefined,
            undefined,
            undefined,
            targetFolderId
          );
        } catch (err: any) {
          this.hidePdfLoading();
          showToast(`Error opening PDF: ${err?.message || err}`, 'error');
        }
      }
      // Reset so picking the same file twice still fires change.
      this._fileInput.value = '';
    });

    // Window Drag & Drop (only handle external OS file drags outside shelf/sidebar)
    window.addEventListener('dragover', (e) => {
      // Never overwrite dropEffect set by internal shelf/sidebar drop targets;
      // clobbering 'move' with 'copy' causes browsers to reject internal drops.
      if (e.defaultPrevented) return;
      if (!isExternalFileDragTypes(e.dataTransfer?.types, false)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('drop', async (e) => {
      // Drops inside the editor sidebar or landing library shelf are handled locally.
      if (e.defaultPrevented) return;
      if ((e.target as HTMLElement | null)?.closest('#app-sidebar, #shelf-app')) {
        return;
      }
      if (!isExternalFileDragTypes(e.dataTransfer?.types, false)) return;
      e.preventDefault();
      let fileHandle: FileSystemFileHandle | null = null;
      if (e.dataTransfer?.items && e.dataTransfer.items.length > 0) {
        const item = e.dataTransfer.items[0];
        if (typeof (item as any).getAsFileSystemHandle === 'function') {
          try {
            const entry = await (item as any).getAsFileSystemHandle();
            if (entry && entry.kind === 'file') {
              fileHandle = entry as FileSystemFileHandle;
            }
          } catch {
            // Ignore handle error and fallback to standard File
          }
        }
      }

      if (e.dataTransfer?.files && e.dataTransfer.files[0]) {
        const file = e.dataTransfer.files[0];
        if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
          await this.openDroppedPdf(file, fileHandle);
        } else if (
          store.activeDocument &&
          (file.type.startsWith('image/') || /\.(png|jpe?g|webp|svg|gif)$/i.test(file.name))
        ) {
          const targetEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-page-index]');
          const droppedPageIdx = targetEl ? parseInt(targetEl.dataset.pageIndex || '-1', 10) : store.activePageIndex;
          const validPageIdx = Number.isFinite(droppedPageIdx) && droppedPageIdx >= 0 ? droppedPageIdx : store.activePageIndex;
          const pageRecord = this._renderedPages.get(validPageIdx);
          const dropPt = pageRecord
            ? pointerHandler.pagePointForEvent(e as unknown as PointerEvent, pageRecord.scratchCanvas)
            : undefined;
          await this.insertImageFile(file, validPageIdx, dropPt);
        }
      }
    });
  }

  private loadingHideTimer?: number;

  private showPdfLoading(
    filename: string,
    statusText: string = 'Parsing document structure…',
    progressPct: number = 25,
    stepLabel: string = '1 / 3'
  ): void {
    const overlay = document.getElementById('pdf-loading-overlay');
    window.clearTimeout(this.loadingHideTimer);
    const titleEl = document.getElementById('pdf-loading-filename');
    const statusEl = document.getElementById('pdf-loading-status');
    const barEl = document.getElementById('pdf-loading-progress-bar');
    const pctEl = document.getElementById('pdf-loading-pct');
    const stepEl = document.getElementById('pdf-loading-step-badge');
    const clamped = Math.max(5, Math.min(100, Math.round(progressPct)));
    if (titleEl) titleEl.textContent = filename;
    if (statusEl && statusEl.textContent !== statusText) {
      statusEl.textContent = statusText;
      statusEl.classList.remove('is-swapping');
      void statusEl.offsetWidth;
      statusEl.classList.add('is-swapping');
    }
    if (barEl) barEl.style.width = `${clamped}%`;
    if (pctEl) pctEl.textContent = `${clamped}%`;
    if (stepEl) stepEl.textContent = stepLabel;
    if (overlay) {
      overlay.classList.remove('is-hidden');
    }
  }

  private hidePdfLoading(): void {
    const overlay = document.getElementById('pdf-loading-overlay');
    if (overlay) {
      overlay.classList.add('is-hidden');
    }
  }

  /**
   * Validates that a byte buffer contains the standard `%PDF-` header signature
   * within the first 1024 bytes (ISO 32000-1 Annex H.3.1).
   */
  private hasValidPdfHeader(bytes: Uint8Array): boolean {
    return normalizePdfBytes(bytes) !== null;
  }

  public async loadPDF(
    name: string,
    bytes: Uint8Array,
    existingDocId?: string,
    notebook?: NotebookSpec,
    initialState?: {
      diskRevision?: string;
      openedFromDisk?: boolean;
      lastModifiedAt?: number;
      lastSavedAt?: number;
      activePageIndex?: number;
      savedScrollTop?: number;
      savedScrollLeft?: number;
      annotations?: DocumentSession['annotations'];
      annotationsInitialized?: boolean;
      importedAnnotationIds?: string[];
      userBookmarks?: DocumentSession['userBookmarks'];
      formValues?: DocumentSession['formValues'];
      pageRotations?: DocumentSession['pageRotations'];
      readOnly?: boolean;
      sourceDocId?: string;
      fromLibrary?: boolean;
    },
    nativeFilePath?: string,
    targetFolderId?: string | null
  ): Promise<string | null> {
    stopBackgroundThumbnailQueue();
    const isFa = store.appSettings.language === 'fa';
    let loadingOverlayActive = false;
    let cleanupDocId: string | null = null;
    let loadedIntoEngine = false;
    let capturedSnapshot = false;
    try {
      const masterBytes = bytes;
      if (!this.hasValidPdfHeader(masterBytes)) {
        throw new Error(
          isFa
            ? 'فایل انتخاب‌شده یک پی‌دی‌اف معتبر نیست.'
            : 'The selected file is not a valid PDF document.'
        );
      }

      // Keep the overlay visible until PDF.js actually requests a password.
      loadingOverlayActive = true;
      this.showPdfLoading(
        name,
        isFa ? 'در حال بررسی و خواندن ساختار پی‌دی‌اف…' : 'Reading & validating PDF structure…',
        28,
        '1 / 3'
      );
      showToast(`Loading ${bidiIsolate(name)}…`, 'progress');
      await this.yieldBeforePdfParse();

      const isReadOnly = Boolean(initialState?.readOnly);
      let resolvedExistingDocId = existingDocId;
      let matchedSession: DocumentSession | undefined;
      let matchedRecent: RecentDocItem | undefined;
      if (!resolvedExistingDocId && nativeFilePath && initialState?.openedFromDisk === undefined && !isReadOnly) {
        const match = await findExistingDocByPath(nativeFilePath);
        matchedSession = match.session;
        matchedRecent = match.recent;
        resolvedExistingDocId = matchedSession?.id ?? matchedRecent?.id;
      }

      const docId = resolvedExistingDocId || createDocumentId();
      cleanupDocId = docId;
      let loadedMeta: Awaited<ReturnType<typeof pdfEngine.loadFromBytes>> | null = null;
      let passwordAttempt: string | undefined = undefined;

      try {
        loadedMeta = await pdfEngine.loadFromBytes(masterBytes, docId, Boolean(nativeFilePath), undefined);
        loadedIntoEngine = true;
      } catch (initialErr: any) {
        if (!isPdfPasswordError(initialErr)) throw initialErr;

        if (loadingOverlayActive) {
          this.hidePdfLoading();
          loadingOverlayActive = false;
        }

        const entered = await promptPdfPassword(name, {
          onVerify: async (candidate) => {
            try {
              loadedMeta = await pdfEngine.loadFromBytes(masterBytes, docId, Boolean(nativeFilePath), candidate);
              loadedIntoEngine = true;
              passwordAttempt = candidate;
              return true;
            } catch (verifyErr: any) {
              if (isPdfPasswordError(verifyErr)) {
                return false;
              }
              throw verifyErr;
            }
          }
        });

        if (entered === null || !loadedMeta) {
          showToast(isFa ? 'باز کردن پی‌دی‌اف رمزدار لغو شد' : 'Password-protected PDF cancelled', 'info');
          return null;
        }
      }

      const { pageCount, pages, bookmarks } = loadedMeta;
      if (!pageCount || pageCount <= 0) {
        throw new Error(isFa ? 'این فایل پی‌دی‌اف فاقد صفحه قابل نمایش است.' : 'PDF document contains 0 readable pages.');
      }

      if (!loadingOverlayActive) {
        loadingOverlayActive = true;
        showToast(`Loading ${bidiIsolate(name)}…`, 'progress');
      }
      this.showPdfLoading(
        name,
        isFa ? 'در حال بارگذاری یادداشت‌ها و فهرست…' : 'Loading annotations & outline…',
        66,
        '2 / 3'
      );

      const existingSession = resolvedExistingDocId ? (store.openDocuments.get(resolvedExistingDocId) ?? matchedSession) : null;
      const baseAnnotations = existingSession?.annotations || initialState?.annotations;
      const initialized = existingSession?.annotationsInitialized ?? initialState?.annotationsInitialized ??
        Object.values(baseAnnotations ?? {}).some(list => list.length > 0);
      const shouldImport = Boolean(nativeFilePath) || !baseAnnotations || !initialized;
      const native = shouldImport
        ? await pdfEngine.extractNativeAnnotations(masterBytes, passwordAttempt, true)
        : [];
      const modified = existingSession?.lastModifiedAt ?? initialState?.lastModifiedAt ?? 0;
      const saved = existingSession?.lastSavedAt ?? initialState?.lastSavedAt ?? modified;
      const baseline = existingSession?.importedAnnotationIds ?? initialState?.importedAnnotationIds;
      const { annotations: importedAnnotations, importedAnnotationIds } = reconcileAnnotations(
        baseAnnotations ?? {}, native, !shouldImport || (initialized && modified > saved) ? baseline : undefined
      );
      const extractedUserBookmarks = shouldImport ? pdfEngine.getLastExtractedUserBookmarks() : [];
      const extractedFormValues = shouldImport ? pdfEngine.getLastExtractedFormValues() : {};
      const existingOrInitialBookmarks = existingSession?.userBookmarks?.length
        ? existingSession.userBookmarks
        : initialState?.userBookmarks?.length
          ? initialState.userBookmarks
          : extractedUserBookmarks;
      const existingOrInitialFormValues = existingSession?.formValues && Object.keys(existingSession.formValues).length > 0
        ? existingSession.formValues
        : initialState?.formValues && Object.keys(initialState.formValues).length > 0
          ? initialState.formValues
          : extractedFormValues;
      const liveExistingSession = resolvedExistingDocId ? store.openDocuments.get(resolvedExistingDocId) : undefined;
      const initialPageRotations = normalizePageRotations(
        liveExistingSession
          ? store.getPageRotationsForDoc(liveExistingSession.id)
          : (initialState?.pageRotations ?? matchedSession?.pageRotations)
      );

      const session: DocumentSession = {
        id: docId,
        name,
        fileData: masterBytes,
        pageCount,
        pages,
        bookmarks,
        userBookmarks: existingOrInitialBookmarks,
        formValues: existingOrInitialFormValues,
        annotations: importedAnnotations,
        annotationsInitialized: true,
        importedAnnotationIds,
        layers: existingSession?.layers ?? {},
        activePageIndex: initialState?.activePageIndex ?? existingSession?.activePageIndex ?? 0,
        savedScrollTop: initialState?.savedScrollTop ?? existingSession?.savedScrollTop,
        savedScrollLeft: initialState?.savedScrollLeft ?? existingSession?.savedScrollLeft,
        createdAt: existingSession?.createdAt ?? Date.now(),
        lastModifiedAt: initialState?.lastModifiedAt ?? Date.now(),
        lastSavedAt: initialState?.lastSavedAt ?? initialState?.lastModifiedAt ?? Date.now(),
        diskRevision: initialState?.diskRevision,
        notebook: notebook ?? matchedRecent?.notebook,
        nativeFilePath: isReadOnly ? undefined : (nativeFilePath ?? existingSession?.nativeFilePath ?? matchedRecent?.filePath),
        ...(initialPageRotations ? { pageRotations: initialPageRotations } : {}),
        ...(initialState?.fromLibrary || existingSession?.fromLibrary || matchedRecent ? { fromLibrary: true } : {}),
        ...(isReadOnly ? { readOnly: true, sourceDocId: initialState?.sourceDocId } : {})
      };
      if (!isReadOnly) {
        captureSavedSnapshot(session);
        capturedSnapshot = true;
        const persistFolderId = targetFolderId ?? matchedRecent?.folderId;
        const isHugeNativeFromDisk = Boolean(
          initialState?.openedFromDisk &&
          session.nativeFilePath &&
          masterBytes.byteLength > 40 * 1024 * 1024
        );
        const openEpoch = getDocumentWriteEpoch(docId);
        const persistSessionPayload = {
          includeBytes: !isHugeNativeFromDisk && (!resolvedExistingDocId || !(existingSession?.fileData && existingSession.fileData.byteLength > 0)),
          fileSize: masterBytes.byteLength,
          openedFromDisk: initialState?.openedFromDisk,
          expectedEpoch: openEpoch,
          ...(persistFolderId ? { folderId: persistFolderId } : {})
        };
        if (notebook && !resolvedExistingDocId) {
          // A new notebook has no other copy. Persist its cover and PDF before
          // exposing the editor so an immediate reload cannot lose the notebook.
          await saveDocumentSession(session, persistSessionPayload);
        } else if (isHugeNativeFromDisk && (targetFolderId !== undefined || matchedRecent?.trashedAt)) {
          // Metadata-only (0 PDF bytes) write completes immediately so explicit
          // folder assignment or un-trashing cannot be skipped by an early save.
          void saveDocumentSession(session, persistSessionPayload);
        } else {
          // Keep the existing deferred write for large PDFs and reopened documents.
          this.schedulePostOpenIdleWork(
            docId,
            () => saveDocumentSession(session, persistSessionPayload),
            650,
            2400,
            { flushOnClose: true }
          );
        }
      }

      this.showPdfLoading(
        name,
        isFa ? `در حال آماده‌سازی ${pageCount} صفحه…` : `Rendering ${pageCount} pages…`,
        94,
        '3 / 3'
      );

      this._lastDocId = docId;
      history.switchDocument(docId);
      // Suppress scroll tracking while the fresh layout builds so the initial
      // handleScroll can't clobber the restored position.
      store.beginDocSwitch();
      try {
        this.resetZoomPreviewState();
        this._scrollContainer.scrollTop = 0;
        this._scrollContainer.scrollLeft = 0;
        viewportManager.clearVisible();
        this.destroyPageDomStash(docId);
        this.clearRenderedPages();

        // Register document and compute target default zoom BEFORE the layout pass
        // so pages rasterize once at their true zoom without a 1.0 -> fitWidth blur jump.
        store.setActiveDocument(session);
        this.renderEmptyState();
        this.applyDefaultZoomMode();
        this._lastZoom = store.zoom;
        viewportManager.updateLayout(true);

        if (typeof session.savedScrollTop === 'number' && session.savedScrollTop > 0) {
          this._scrollContainer.scrollTo({ top: session.savedScrollTop, left: session.savedScrollLeft ?? 0, behavior: 'auto' });
        } else if (session.activePageIndex > 0) {
          viewportManager.scrollToPage(session.activePageIndex, { behavior: 'auto' });
        }
      } finally {
        store.endDocSwitch();
        this.updateCanvasCursors();
        viewportManager.handleScroll(true);
      }

      this.showPdfLoading(
        name,
        isFa ? 'آماده نمایش!' : 'Ready!',
        100,
        '3 / 3'
      );

      // Capture crisp HiDPI first-page cover thumbnail off the critical initial-scroll path.
      if (!isReadOnly) {
        this.schedulePostOpenIdleWork(
          docId,
          async () => {
            try {
              if (store.activeDocument?.id !== docId) return;
              const cachedThumb = pdfEngine.thumbnailFromCache(0, 540, 720);
              const thumbCanvas = cachedThumb ?? await pdfEngine.renderThumbnail(0, 540, 720);
              if (thumbCanvas) {
                try {
                  const dataUrl = await encodeThumbnail(thumbCanvas, 0.88);
                  if (dataUrl) {
                    await updateRecentThumbnail(docId, dataUrl);
                  }
                } finally {
                  if (!cachedThumb) {
                    thumbCanvas.width = 0;
                    thumbCanvas.height = 0;
                  }
                }
              }
            } catch (_) {}
          },
          1100,
          4000
        );
      }

      showToast(
        isReadOnly
          ? `${bidiIsolate(name)} (${isFa ? 'فقط‌خواندنی' : 'Read-Only'}, ${pageCount} ${isFa ? 'صفحه' : 'pages'})`
          : `${bidiIsolate(name)} loaded (${pageCount} pages)`,
        'success'
      );
      recordStarPromptDocOpened();
      return docId;
    } catch (err: any) {
      store.endDocSwitch();
      if (cleanupDocId && !store.openDocuments.has(cleanupDocId)) {
        this.cancelPostOpenTasks(cleanupDocId, false);
        if (loadedIntoEngine) pdfEngine.unloadDoc(cleanupDocId);
        if (capturedSnapshot) forgetSavedSnapshot(cleanupDocId);
      }
      console.error('Error opening PDF:', err);
      showToast(`Error opening PDF: ${err.message}`, 'error');
      return null;
    } finally {
      // A subsequent open cancels this delayed fade.
      this.loadingHideTimer = window.setTimeout(() => {
        this.hidePdfLoading();
      }, 150);
    }
  }

  private cancelPostOpenTasks(docId: string, flushDeferredPersist: boolean): void {
    const tasks = this._postOpenTasks.get(docId);
    if (!tasks) return;
    this._postOpenTasks.delete(docId);
    for (const task of tasks) {
      window.clearTimeout(task.timerId);
      if (flushDeferredPersist && task.flushOnClose) {
        try {
          task.flushOnClose();
        } catch (_) {}
      }
    }
  }

  private schedulePostOpenIdleWork(
    docId: string,
    fn: () => void | Promise<void>,
    delayMs: number,
    maxWaitMs: number,
    opts?: { flushOnClose?: boolean }
  ): void {
    const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let bucket = this._postOpenTasks.get(docId);
    if (!bucket) {
      bucket = new Set();
      this._postOpenTasks.set(docId, bucket);
    }
    const task: { timerId: number; flushOnClose?: () => void } = {
      timerId: 0,
      ...(opts?.flushOnClose ? { flushOnClose: () => { void fn(); } } : {})
    };
    const cleanupTask = () => {
      const set = this._postOpenTasks.get(docId);
      if (!set) return;
      set.delete(task);
      if (set.size === 0) this._postOpenTasks.delete(docId);
    };
    const poll = () => {
      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startAt;
      const busy =
        this._isScrollingActive ||
        this._isFastScrolling ||
        this._isZoomGestureActive ||
        pointerHandler.isPointerDown ||
        pdfEngine.isDisplayRenderBusy;
      if (busy && elapsed < maxWaitMs) {
        task.timerId = window.setTimeout(poll, 220);
        return;
      }
      cleanupTask();
      void fn();
    };
    task.timerId = window.setTimeout(poll, delayMs);
    bucket.add(task);
  }

  private createPlaceholderShell(pageIndex: number, docId: string): HTMLElement {
    if (!this._placeholderShellTemplate) {
      const template = document.createElement('div');
      template.className = 'pdf-page-container';
      const placeholder = document.createElement('div');
      placeholder.className = 'pdf-page-placeholder';
      placeholder.setAttribute('aria-hidden', 'true');
      placeholder.innerHTML =
        '<div class="pdf-ph-sheet">' +
          '<div class="pdf-ph-header">' +
            '<div class="pdf-ph-kicker"></div>' +
            '<div class="pdf-ph-title"></div>' +
          '</div>' +
          '<div class="pdf-ph-lines">' +
            '<div class="pdf-ph-line"></div>' +
            '<div class="pdf-ph-line pdf-ph-line-md"></div>' +
            '<div class="pdf-ph-line pdf-ph-line-lg"></div>' +
            '<div class="pdf-ph-line pdf-ph-line-sm"></div>' +
          '</div>' +
          '<div class="pdf-ph-block"></div>' +
          '<div class="pdf-ph-lines">' +
            '<div class="pdf-ph-line pdf-ph-line-lg"></div>' +
            '<div class="pdf-ph-line"></div>' +
            '<div class="pdf-ph-line pdf-ph-line-sm"></div>' +
          '</div>' +
          '<span class="pdf-ph-num"></span>' +
        '</div>';
      template.appendChild(placeholder);
      this._placeholderShellTemplate = template;
    }

    const container = this._placeholderShellTemplate.cloneNode(true) as HTMLElement;
    container.dataset.pageIndex = String(pageIndex);
    container.dataset.docId = docId;
    const numEl = container.querySelector('.pdf-ph-num');
    if (numEl) numEl.textContent = String(pageIndex + 1);
    return container;
  }

  /**
   * Keeps lightweight zero-VRAM `.pdf-page-placeholder` shells pre-mounted and
   * positioned ahead of the viewport so fast scrolling glides over designed
   * loading pages instead of exposing empty dark backdrop / black blinks.
   */
  private syncPlaceholderShells(centerPage: number): void {
    const doc = store.activeDocument;
    if (!doc || store.isDocSwitching || this._isZoomGestureActive) return;
    const docId = doc.id;

    const layoutsNow = viewportManager.getAllLayouts();
    // Slide the 100-page shell buffer in small batches. Layout replacement
    // invalidates geometry even when the document and page are unchanged.
    const sameLayout = this._shellLayout === layoutsNow;
    if (sameLayout && this._pageShells.get(centerPage)?.dataset.docId === docId &&
        (doc.pageCount <= 240 || Math.abs(centerPage - this._shellCenter) < 8)) return;
    this._shellLayout = layoutsNow;
    this._shellCenter = centerPage;

    let targetIndices: number[];
    let keepSet: Set<number> | null = null;
    if (store.viewMode === 'single') {
      const layouts = viewportManager.getAllLayouts();
      targetIndices = layouts.map(l => l.pageIndex);
      keepSet = new Set(targetIndices);
    } else {
      const { start, end } = computePlaceholderShellRange(centerPage, doc.pageCount, 100);
      targetIndices = [];
      for (let i = start; i <= end; i++) targetIndices.push(i);
      keepSet = null;
      // Prune shells outside [start, end] unless actively rendered
      for (const [pageIndex, shell] of Array.from(this._pageShells.entries())) {
        if ((pageIndex < start || pageIndex > end || shell.dataset.docId !== docId) && !this._renderedPages.has(pageIndex)) {
          if (shell.parentNode === this._pagesWrapper) {
            this._pagesWrapper.removeChild(shell);
          }
          this._pageShells.delete(pageIndex);
        }
      }
    }

    if (keepSet) {
      for (const [pageIndex, shell] of Array.from(this._pageShells.entries())) {
        if ((!keepSet.has(pageIndex) || shell.dataset.docId !== docId) && !this._renderedPages.has(pageIndex)) {
          if (shell.parentNode === this._pagesWrapper) {
            this._pagesWrapper.removeChild(shell);
          }
          this._pageShells.delete(pageIndex);
        }
      }
    }

    for (const pageIndex of targetIndices) {
      const layout = viewportManager.getLayout(pageIndex);
      if (!layout) continue;
      let shell = this._pageShells.get(pageIndex);
      if (sameLayout && shell?.dataset.docId === docId) continue;
      if (shell && shell.dataset.docId !== docId && !this._renderedPages.has(pageIndex)) {
        if (shell.parentNode === this._pagesWrapper) {
          this._pagesWrapper.removeChild(shell);
        }
        this._pageShells.delete(pageIndex);
        shell = undefined;
      }
      if (!shell) {
        const rendered = this._renderedPages.get(pageIndex);
        if (rendered && rendered.container.dataset.docId === docId) {
          shell = rendered.container;
          if (shell.parentNode !== this._pagesWrapper) {
            this._pagesWrapper.appendChild(shell);
          }
        } else {
          shell = this.createPlaceholderShell(pageIndex, docId);
          this._pagesWrapper.appendChild(shell);
        }
        this._pageShells.set(pageIndex, shell);
      }
      const topPx = `${layout.top}px`;
      const leftPx = `${layout.left}px`;
      const widthPx = `${layout.width}px`;
      const heightPx = `${layout.height}px`;
      if (shell.style.top !== topPx) shell.style.top = topPx;
      if (shell.style.left !== leftPx) shell.style.left = leftPx;
      if (shell.style.width !== widthPx) shell.style.width = widthPx;
      if (shell.style.height !== heightPx) shell.style.height = heightPx;
    }
  }

  private _previewJob?: AbortController;
  private _scrollPreviews = new Map<number, HTMLCanvasElement>();
  private _scrollDirection = 1;
  private _kineticPreviewCenter?: number;
  private _motionJob?: { index: number; rotation: number; controller: AbortController };
  private _motionTargets = new Set<number>();
  private _motionRaf?: number;

  private stopMotionPreviews(): void {
    this._kineticPreviewCenter = undefined;
    this._motionTargets.clear();
    this._motionJob?.controller.abort();
    if (this._motionRaf !== undefined) window.cancelAnimationFrame(this._motionRaf);
    this._motionRaf = undefined;
  }

  private clearScrollPreviews(keep?: ReadonlySet<number>): void {
    for (const [index, canvas] of this._scrollPreviews) {
      if (keep?.has(index) && canvas.isConnected &&
          canvas.dataset.rotation === String(store.pageRotations[index] || 0) &&
          canvas.dataset.readingTint === store.readingTint &&
          !canvas.parentElement?.classList.contains('is-page-rendered')) continue;
      canvas.remove();
      canvas.width = canvas.height = 0;
      this._scrollPreviews.delete(index);
    }
  }

  /** Returns false only when this shell still needs a bitmap. */
  private paintScrollPreview(index: number): boolean {
    const shell = this._pageShells.get(index);
    if (!shell || shell.dataset.docId !== pdfEngine.currentDocId || shell.classList.contains('is-page-rendered') ||
        this._scrollPreviews.has(index) || this._scrollPreviews.size >= 4) return true;
    if (!pdfEngine.hasCachedBitmap(index)) return false;
    const preview = document.createElement('canvas');
    const rotation = store.pageRotations[index] || 0;
    if (!pdfEngine.paintScrollPreview(index, preview, rotation)) return false;
    preview.dataset.rotation = String(rotation);
    preview.className = 'scroll-preview';
    preview.setAttribute('aria-hidden', 'true');
    shell.appendChild(preview);
    this._scrollPreviews.set(index, preview);
    return true;
  }

  private showScrollPreviews(indices: Iterable<number>, center: number): void {
    const doc = store.activeDocument;
    if (!doc || doc.id !== pdfEngine.currentDocId) {
      this.stopMotionPreviews();
      this.clearScrollPreviews();
      return;
    }
    // At low zoom many pages may fit. Keep work nearest the center first.
    const targets = new Set([center]);
    for (const index of indices) {
      if (targets.size >= 4) break;
      if (index >= 0 && index < doc.pageCount) targets.add(index);
    }
    if (store.viewMode !== 'single') {
      for (let step = 1; step <= 2 && targets.size < 4; step++) {
        const index = center + step * this._scrollDirection;
        if (index >= 0 && index < doc.pageCount) targets.add(index);
      }
    }
    this.clearScrollPreviews(targets);
    this._motionTargets.clear();
    const job = this._motionJob;
    if (job && (!targets.has(job.index) || (store.pageRotations[job.index] || 0) !== job.rotation)) {
      job.controller.abort();
    }
    for (const index of targets) {
      if (job?.index === index && !job.controller.signal.aborted) continue;
      if (!this.paintScrollPreview(index)) this._motionTargets.add(index);
    }
    this.scheduleMotionPreview();
  }

  // Keep a single decode in flight across scroll events. A fresh viewport
  // replaces the pending list instead of building a backlog during a fling.
  private scheduleMotionPreview(): void {
    if (this._motionJob || this._motionRaf !== undefined || !this._motionTargets.size) return;
    this._motionRaf = window.requestAnimationFrame(async () => {
      this._motionRaf = undefined;
      const doc = store.activeDocument;
      if (!doc || doc.id !== pdfEngine.currentDocId || store.isDocSwitching || store.isZoomAdjusting ||
          this._isZoomGestureActive || pointerHandler.isPointerDown || document.hidden ||
          (!this._isFastScrolling && this._scrollContainer.dataset.kineticScrolling !== '1')) return;
      const index = this._motionTargets.values().next().value;
      if (index === undefined) return;
      this._motionTargets.delete(index);
      const rotation = store.pageRotations[index] || 0;
      const controller = new AbortController();
      this._motionJob = { index, rotation, controller };
      try {
        await pdfEngine.warmScrollPreview(index, controller.signal, rotation);
        if (!controller.signal.aborted && doc === store.activeDocument && doc.id === pdfEngine.currentDocId &&
            rotation === (store.pageRotations[index] || 0)) this.paintScrollPreview(index);
      } catch {
        // The normal full-resolution pass handles page errors after the fling.
      } finally {
        this._motionJob = undefined;
        this.scheduleMotionPreview();
      }
    });
  }

  private warmNearbyPages(docId: string, first: number, last: number, count: number): void {
    if (!Number.isFinite(first) || store.viewMode === 'single') return;
    const job = this._previewJob = new AbortController();
    const warm = async () => {
      for (let step = 1; step <= viewBudget.previewAhead; step++) {
        for (const index of [last + step, first - step]) {
          if (job.signal.aborted || document.hidden || this._isScrollingActive || this._isZoomGestureActive ||
              pointerHandler.isPointerDown || pdfEngine.currentDocId !== docId) return;
          if (index < 0 || index >= count) continue;
          await pdfEngine.warmScrollPreview(index, job.signal, store.pageRotations[index] || 0);
          await new Promise<void>(resolve => window.setTimeout(resolve, 50));
        }
      }
    };
    const timer = window.setTimeout(() => void warm().catch(() => {}), 400);
    job.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  }

  private clearTransientPageTimersAndRefs(): void {
    this._previewJob?.abort();
    this.stopMotionPreviews();
    this.clearScrollPreviews();
    if (this._scrollIdleTimer !== null) window.clearTimeout(this._scrollIdleTimer);
    if (this._chunkUpdateTimer !== null) window.clearTimeout(this._chunkUpdateTimer);
    this._scrollIdleTimer = this._chunkUpdateTimer = null;
    this._isScrollingActive = this._isFastScrolling = false;
    this._fastScrollStreak = this._slowScrollStreak = 0;
    pointerHandler.clearHover();
    if (this._scrollMountRafId !== null) {
      window.cancelAnimationFrame(this._scrollMountRafId);
      this._scrollMountRafId = null;
    }
    if (this._annotBaseSyncTimer !== null) {
      window.clearTimeout(this._annotBaseSyncTimer);
      this._annotBaseSyncTimer = null;
    }
    this._pendingBaseAnnotSyncPages.clear();
    if (this._scratchPrewarmTimer !== null) {
      window.clearTimeout(this._scratchPrewarmTimer);
      this._scratchPrewarmTimer = null;
    }
    if (this._dimUpdateTimer !== null) {
      window.clearTimeout(this._dimUpdateTimer);
      this._dimUpdateTimer = null;
    }
    if (this._coveredLinksTimers.size > 0) {
      for (const id of this._coveredLinksTimers.values()) {
        window.clearTimeout(id);
      }
      this._coveredLinksTimers.clear();
    }
    this.cancelPendingHover();
    this.endHandPan(false);
  }

  private clearRenderedPages() {
    this._visibleRenderGen++;
    this.clearTransientPageTimersAndRefs();
    for (const [pageIndex, p] of this._renderedPages) {
      pdfEngine.cancelPageRender(pageIndex);
      releasePageCanvases(p);
      if (p.container.parentNode === this._pagesWrapper) {
        this._pagesWrapper.removeChild(p.container);
      }
    }
    this._renderedPages.clear();
    for (const shell of this._pageShells.values()) {
      if (shell.parentNode === this._pagesWrapper) {
        this._pagesWrapper.removeChild(shell);
      }
    }
    this._shellLayout = undefined;
    this._pageShells.clear();
    this._warmScratchPageIndex = -1;
  }

  /**
   * Geometry signature under which stashed page DOM remains valid: zoom,
   * view mode, render DPI, dark-mode invert, page count, and per-page
   * rotations. Any change means backing stores were sized for other
   * geometry, so the stash must be destroyed and pages remounted fresh.
   */
  private pageStashSignature(
    docId: string,
    zoomOverride?: number,
    viewModeOverride?: string
  ): string {
    const doc =
      store.openDocuments.get(docId) ??
      (store.activeDocument?.id === docId ? store.activeDocument : null);
    const rots = store.getPageRotationsForDoc(docId);
    const rotSig = Object.keys(rots)
      .sort()
      .map(k => `${k}:${rots[Number(k)]}`)
      .join(',');
    const zoom = zoomOverride ?? store.zoom;
    const viewMode = viewModeOverride ?? store.viewMode;
    return [
      zoom.toFixed(4),
      viewMode,
      store.appSettings.targetDPI ?? 0,
      store.readingTint,
      doc?.pageCount ?? 0,
      rotSig
    ].join('|');
  }

  private destroyPageDomStashEntry(entry: PageDomStashEntry): void {
    destroyPageDomStashEntryHelper(entry);
  }

  private destroyPageDomStash(docId: string): void {
    const entry = this._pageDomStash.get(docId);
    if (!entry) return;
    this._pageDomStash.delete(docId);
    this.destroyPageDomStashEntry(entry);
  }

  /**
   * Detaches the live rendered-page DOM into the per-tab stash WITHOUT
   * zeroing visible raster/annotation backing stores, so a later switch back
   * restores already-painted pages as-is while releasing transient scratch
   * canvases and strictly enforcing the MAX_STASH_PIXELS cap.
   */
  private stashLivePageDom(
    docId: string | null,
    zoomOverride?: number,
    viewModeOverride?: string
  ): void {
    this.clearTransientPageTimersAndRefs();
    if (!docId) return;
    if (this._renderedPages.size === 0 && this._pageShells.size === 0) return;
    const rendered = new Map<number, PageDomStashPage>();
    const shells = new Map<number, HTMLElement>();
    for (const [pageIndex, p] of this._renderedPages) {
      // Inactive tabs never need live-stroke scratchpad backing stores.
      releasePageTransientScratchCanvases(p);
      rendered.set(pageIndex, p);
      if (p.container.parentNode === this._pagesWrapper) {
        this._pagesWrapper.removeChild(p.container);
      }
    }
    for (const [pageIndex, shell] of this._pageShells) {
      shells.set(pageIndex, shell);
      if (shell.parentNode === this._pagesWrapper) {
        this._pagesWrapper.removeChild(shell);
      }
    }
    this._renderedPages.clear();
    this._shellLayout = undefined;
    this._pageShells.clear();
    this._warmScratchPageIndex = -1;
    const prev = this._pageDomStash.get(docId);
    if (prev) this.destroyPageDomStashEntry(prev);
    this._pageDomStash.delete(docId);
    this._pageDomStash.set(docId, {
      sig: this.pageStashSignature(docId, zoomOverride, viewModeOverride),
      rendered,
      shells
    });
    enforcePageDomStashBudget(
      this._pageDomStash,
      (id) => store.openDocuments.get(id)?.activePageIndex ?? 0,
      MAX_STASHED_TABS,
      MAX_STASH_PIXELS
    );
  }

  /**
   * Reattaches a stashed document's page DOM when its geometry signature
   * still matches the current one. Returns false (destroying the stash)
   * on mismatch so the caller falls back to a fresh mount.
   */
  private restorePageDomStash(docId: string): boolean {
    const entry = this._pageDomStash.get(docId);
    if (!entry) return false;
    this._pageDomStash.delete(docId);
    if (entry.sig !== this.pageStashSignature(docId)) {
      this.destroyPageDomStashEntry(entry);
      return false;
    }
    for (const [pageIndex, p] of entry.rendered) {
      const hasDocBitmap =
        p.pdfCanvas.width > 1 &&
        p.pdfCanvas.height > 1 &&
        p.pdfCanvas.dataset.rendered === '1' &&
        p.pdfCanvas.dataset.docId === docId;
      const tintMatches = p.pdfCanvas.dataset.readingTint === store.readingTint;
      if (!hasDocBitmap) {
        // Stashed mid-render (or with a cancelled render): force re-raster on restore
        // so returning to this tab never strands a permanent white canvas.
        p.needsRaster = true;
        p.container.classList.remove('is-page-rendered');
      } else {
        if (!tintMatches) {
          p.needsRaster = true;
        }
        // Ensure .is-page-rendered is present if the 1-frame reveal RAF fired
        // while the container was detached from the DOM during stash.
        p.container.classList.add('is-page-rendered');
      }
      if (
        p.chunkCanvas &&
        p.chunkCanvas.style.display === 'block' &&
        (p.chunkCanvas.width <= 1 ||
          p.chunkCanvas.height <= 1 ||
          p.chunkCanvas.dataset.readingTint !== store.readingTint)
      ) {
        p.chunkCanvas.style.display = 'none';
        delete p.chunkCanvas.dataset.chunkKey;
      }
      this._renderedPages.set(pageIndex, p);
      this._pageShells.set(pageIndex, p.container);
      this._pagesWrapper.appendChild(p.container);
    }
    for (const [pageIndex, shell] of entry.shells) {
      if (!this._renderedPages.has(pageIndex)) {
        this._pageShells.set(pageIndex, shell);
        if (shell.parentNode !== this._pagesWrapper) {
          this._pagesWrapper.appendChild(shell);
        }
      }
    }
    return true;
  }

  /**
   * Marks mounted pages as needing fresh geometry, raster, and link hotspots
   * WITHOUT removing their DOM containers or clearing their painted canvas
   * bitmaps, eliminating the blank-screen flash during sidebar page operations.
   * Only containers for page indices >= `newPageCount` (after page deletion)
   * are unmounted.
   */
  private invalidateRenderedPagesInPlace(newPageCount: number): void {
    for (const [pageIndex, p] of Array.from(this._renderedPages.entries())) {
      pdfEngine.cancelPageRender(pageIndex);
      if (pageIndex >= newPageCount) {
        p.pdfCanvas.width = 0; p.pdfCanvas.height = 0;
        if (p.chunkCanvas) { p.chunkCanvas.width = 0; p.chunkCanvas.height = 0; }
        p.hlCanvas.width = 0; p.hlCanvas.height = 0;
        if (p.hlChunkCanvas) { p.hlChunkCanvas.width = 0; p.hlChunkCanvas.height = 0; }
        p.annotCanvas.width = 0; p.annotCanvas.height = 0;
        if (p.annotChunkCanvas) { p.annotChunkCanvas.width = 0; p.annotChunkCanvas.height = 0; }
        p.scratchCanvas.width = 0; p.scratchCanvas.height = 0;
        if (p.scratchChunkCanvas) { p.scratchChunkCanvas.width = 0; p.scratchChunkCanvas.height = 0; }
        if (p.container.parentNode === this._pagesWrapper) {
          this._pagesWrapper.removeChild(p.container);
        }
        this._renderedPages.delete(pageIndex);
        this._pageShells.delete(pageIndex);
      } else {
        p.geomKey = undefined;
        p.linksLoadedKey = undefined;
        p.needsRaster = true;
        p.needsRepaint = true;
        p.annotBaseDirty = true;
        p.hlBaseDirty = true;
      }
    }
    for (const [pageIndex, shell] of Array.from(this._pageShells.entries())) {
      if (pageIndex >= newPageCount) {
        if (shell.parentNode === this._pagesWrapper) {
          this._pagesWrapper.removeChild(shell);
        }
        this._pageShells.delete(pageIndex);
      }
    }
    if (this._warmScratchPageIndex >= newPageCount) {
      this._warmScratchPageIndex = -1;
    }
  }

  /**
   * Public hook invoked by save/reload helpers when `pdfEngine` swaps in fresh bytes
   * for the active document so stale canvas caches and links re-rasterize cleanly.
   */
  public invalidateAfterEngineReload(docId: string, pageCount: number): void {
    if (store.activeDocument?.id !== docId) return;
    this.invalidateRenderedPagesInPlace(pageCount);
  }

  /**
   * Updates the active document in place after a page operation changed its bytes
   * or rotation, keeping existing rendered page canvases visible until the
   * double-buffered replacement frame is blitted.
   */
  private async reloadPageStructure(doc: DocumentSession): Promise<void> {
    if (store.activeDocument?.id !== doc.id) return;

    const bytes = doc.fileData;
    const previous = this._structureBytes;
    const bytesChanged = !previous || previous.doc !== doc || previous.bytes !== bytes;
    this._structureBytes = bytes ? { doc, bytes } : null;

    this.resetZoomPreviewState();
    if (bytesChanged) {
      try {
        // Atomic hot-swap: parses the new PDF bytes before replacing the live proxy
        if (bytes) await pdfEngine.loadFromBytes(bytes, doc.id, true);
      } catch (err) {
        console.error('Could not reload the document after a page operation:', err);
      }
      if (store.activeDocument?.id !== doc.id) return;
    }

    this.invalidateRenderedPagesInPlace(doc.pageCount);
    viewportManager.updateLayout(true);

    const target = Math.max(0, Math.min(doc.pageCount - 1, store.activePageIndex));
    const onScreen = viewportManager.getOnScreenPages();
    if (!onScreen.has(target)) {
      viewportManager.scrollToPage(target, { behavior: 'auto' });
    }

    if (bytesChanged) {
      void saveDocumentSession(doc, { includeBytes: true }).catch(err => {
        console.warn('Could not persist the page operation:', err);
      });
    }

    sidePanelsInstance?.refreshAfterStructureReload();
    store.notify();
  }

  private async handleStoreUpdate() {
    pointerHandler.clearSelectionHover();
    this.syncAutoRecoverConfig();
    const floatingToolbar = document.getElementById('app-floating-toolbar');
    const viewControls = document.getElementById('app-view-controls');
    const historyControls = document.getElementById('app-history-controls');
    const propertiesPanel = document.getElementById('app-properties-panel');

    if (!store.activeDocument) {
      if (floatingToolbar) floatingToolbar.style.display = 'none';
      if (viewControls) viewControls.style.display = 'none';
      if (historyControls) historyControls.style.display = 'none';
      if (propertiesPanel) propertiesPanel.style.display = 'none';

      // This listener runs on every store change, so only rebuild the landing
      // page when a document is actually closed. Rebuilding unconditionally
      // discarded the landing page's own state (open dialogs, folder filter)
      // and re-queried IndexedDB on unrelated updates such as theme changes.
      if (this._lastDocId !== null || this._switchingToDocId !== null) {
        const previousDoc = this._lastDocId ? store.openDocuments.get(this._lastDocId) : undefined;
        if (previousDoc) {
          if (this._renderedPages.size > 0) {
            previousDoc.savedScrollTop = this._scrollContainer.scrollTop;
            previousDoc.savedScrollLeft = this._scrollContainer.scrollLeft;
          }
        }
        this._docSwitchSeq++;
        this._switchingToDocId = null;
        store.endDocSwitch();
        const prevZoom = this._lastZoom;
        const prevViewMode = this._lastViewMode;
        this._lastDocId = null;
        this.resetZoomPreviewState();
        history.switchDocument(null);
        // Keep the outgoing document's painted pages stashed so reopening
        // it from the landing page restores instantly (tab stays open). If
        // the document was actually closed, destroy the live pages instead.
        if (previousDoc) {
          this.stashLivePageDom(previousDoc.id, prevZoom, prevViewMode);
        } else {
          this.clearRenderedPages();
        }
        viewportManager.updateLayout(true);
        this._scrollContainer.scrollTop = 0;
        this.renderEmptyState();
      }
      return;
    }

    if (floatingToolbar) floatingToolbar.style.display = '';
    if (viewControls) viewControls.style.display = '';
    // The inspector never opens on creation because selection does not touch
    // this flag; it appears only for explicit actions such as Properties.
    if (propertiesPanel) {
      propertiesPanel.style.display = store.propertiesPanelOpen ? '' : 'none';
    }

    this._emptyStateView.style.display = 'none';

    // If zoom, document or viewMode changed, trigger full viewport re-layout
    const targetDoc = store.activeDocument;
    if (this._switchingToDocId !== null) {
      // A tab switch is still awaiting async loadFromBytes: ignore re-entrant
      // notifications for that SAME destination doc, while letting a switch
      // to a DIFFERENT doc supersede the in-flight switch cleanly.
      if (targetDoc.id === this._switchingToDocId) {
        return;
      }
    }
    const zoomChanged = Math.abs(store.zoom - this._lastZoom) > 0.001;
    const docChanged =
      targetDoc.id !== this._lastDocId ||
      (this._switchingToDocId !== null && targetDoc.id !== this._switchingToDocId);
    const viewModeChanged = store.viewMode !== this._lastViewMode;

    if (docChanged) {
      const mySeq = ++this._docSwitchSeq;
      this._switchingToDocId = targetDoc.id;
      // scrollContainer still holds the OUTGOING doc position if pages were mounted:
      // snapshot it into the outgoing session before we lose it.
      const outgoingDocId = this._lastDocId;
      const prevDoc = this._lastDocId ? store.openDocuments.get(this._lastDocId) : undefined;
      if (prevDoc) {
        if (this._renderedPages.size > 0) {
          prevDoc.savedScrollTop = this._scrollContainer.scrollTop;
          prevDoc.savedScrollLeft = this._scrollContainer.scrollLeft;
        }
      }
      const targetPage = store.activePageIndex;
      const targetScrollTop = targetDoc.savedScrollTop;
      const targetScrollLeft = targetDoc.savedScrollLeft ?? 0;

      // Capture outgoing tab's actual zoom/viewMode before updating _lastZoom/_lastViewMode
      // so the outgoing DOM stash records the geometry its canvases were rendered at.
      const prevZoom = this._lastZoom;
      const prevViewMode = this._lastViewMode;
      history.switchDocument(targetDoc.id);

      this._visibleRenderGen++;
      if (prevDoc && prevDoc.id !== targetDoc.id) {
        this.stashLivePageDom(prevDoc.id, prevZoom, prevViewMode);
      } else if (outgoingDocId && outgoingDocId !== targetDoc.id) {
        this.clearRenderedPages();
      }

      let restoredStash = false;
      store.beginDocSwitch();
      try {
        this.cancelTouchKineticScroll();
        this.resetZoomPreviewState();
        if (this._scrollIdleTimer !== null) {
          window.clearTimeout(this._scrollIdleTimer);
          this._scrollIdleTimer = null;
        }
        this._isScrollingActive = false;
        this._singlePageEdgeScroller.reset();
        // Reset scroll synchronously BEFORE layout so handleScroll can't map
        // the stale offset onto the new document's page rects.
        this._scrollContainer.scrollTop = 0;
        this._scrollContainer.scrollLeft = 0;
        viewportManager.clearVisible();

        // Instant switch: synchronously activate the cached pdfEngine
        // session when possible; only uncached documents pay the async load.
        const engineCached = pdfEngine.activateCachedDocument(targetDoc.id);
        if (!engineCached) {
          let loadBytes = targetDoc.fileData;
          if ((!loadBytes || loadBytes.byteLength < 8) && targetDoc.nativeFilePath) {
            const diskBytes = await nativeReadFile(targetDoc.nativeFilePath);
            if (store.openDocuments.get(targetDoc.id) !== targetDoc) return;
            if (diskBytes && diskBytes.byteLength >= 8) {
              targetDoc.fileData = diskBytes;
              loadBytes = diskBytes;
            }
          }
          if (loadBytes && loadBytes.byteLength >= 8) {
            await pdfEngine.loadFromBytes(loadBytes, targetDoc.id);
          }
        }
        if (mySeq !== this._docSwitchSeq) return; // superseded by newer switch
        if (store.activeDocument?.id !== targetDoc.id) return;

        // Commit _lastDocId ONLY once pdfEngine & activeDocument match for this sequence.
        this._lastDocId = targetDoc.id;
        this._lastZoom = store.zoom;
        this._lastViewMode = store.viewMode;
        try {
          const rots = store.pageRotations;
          this._lastRotationSig = Object.keys(rots).sort().map(k => `${k}:${rots[Number(k)]}`).join(',');
        } catch (_) { this._lastRotationSig = ''; }

        restoredStash = this.restorePageDomStash(targetDoc.id);
        if (!restoredStash) {
          this.clearRenderedPages();
        }
        viewportManager.updateLayout(true, { deferMount: true });
        if (typeof targetScrollTop === 'number' && targetScrollTop > 0) {
          this._scrollContainer.scrollTo({ top: targetScrollTop, left: targetScrollLeft, behavior: 'auto' });
        } else if (targetPage > 0) {
          viewportManager.scrollToPage(targetPage, { behavior: 'auto' });
        } else {
          this._scrollContainer.scrollTop = 0;
        }
      } catch (switchErr) {
        console.error('Error switching documents:', switchErr);
      } finally {
        if (mySeq === this._docSwitchSeq) {
          this._switchingToDocId = null;
          store.endDocSwitch();
          this.updateCanvasCursors();
          // One sync pass so center-page tracking matches the restored offset.
          viewportManager.handleScroll(true);
        }
      }
      return;
    }

    // Rotation changes alter page boxes; detect via signature since the
    // rotate buttons already call updateLayout explicitly (this is the safety net).
    let rotationSig = '';
    try {
      const rots = store.pageRotations;
      rotationSig = Object.keys(rots).sort().map(k => `${k}:${rots[Number(k)]}`).join(',');
    } catch (_) {}
    const rotationChanged = rotationSig !== this._lastRotationSig;

    if (zoomChanged || viewModeChanged || rotationChanged) {
      this._lastZoom = store.zoom;
      this._lastViewMode = store.viewMode;
      this._lastRotationSig = rotationSig;
      if (viewModeChanged) {
        const doc = store.activeDocument;
        const prevActivePage = store.activePageIndex;
        // Capture current page + intra-page vertical scroll ratio BEFORE tearing
        // down the old layout so toggling Single / Two-Page / Continuous keeps
        // the user right where they were reading instead of jumping to page 1.
        const anchor = viewportManager.captureScrollAnchor();
        const targetPage = Math.max(0, Math.min((doc?.pageCount ?? 1) - 1, anchor.pageIndex));

        store.beginDocSwitch();
        try {
          this.cancelTouchKineticScroll();
          this.resetZoomPreviewState();
          if (this._scrollIdleTimer !== null) {
            window.clearTimeout(this._scrollIdleTimer);
            this._scrollIdleTimer = null;
          }
          this._isScrollingActive = false;
          this._singlePageEdgeScroller.reset();
          viewportManager.clearVisible();
          this.clearRenderedPages();
          this.triggerViewModeTransition();

          // Ensure single-page layout builds the preserved page rather than page 0.
          store.setActivePageIndex(targetPage);
          viewportManager.updateLayout(true, { deferMount: true });

          const newLayout = viewportManager.getLayout(targetPage);
          if (newLayout) {
            const offsetPx = anchor.offsetYRatio > 0
              ? Math.max(0, Math.min(Math.max(0, newLayout.height - 40), anchor.offsetYRatio * newLayout.height))
              : 0;
            const restoredTop = Math.max(0, newLayout.top + offsetPx - 20);
            this._scrollContainer.scrollTop = restoredTop;
            this._scrollContainer.scrollLeft = 0;
            if (doc) {
              doc.savedScrollTop = restoredTop;
              doc.savedScrollLeft = 0;
            }
          } else {
            this._scrollContainer.scrollTop = 0;
            this._scrollContainer.scrollLeft = 0;
          }
        } finally {
          store.endDocSwitch();
        }

        if (!this._isZoomGestureActive) {
          this.updateCanvasCursors();
        }
        viewportManager.handleScroll(true);
        if (store.activePageIndex !== prevActivePage) {
          store.notify();
        }
        return;
      } else if (rotationChanged) {
        this.resetZoomPreviewState();
        this.invalidateRenderedPagesInPlace(store.activeDocument.pageCount);
      }
      // The size-indicating cursors are drawn at the on-screen brush size, so
      // they have to be refreshed on zoom as well as on tool changes. Defer
      // SVG cursor regeneration until commitZoomPreview() finishes a gesture.
      if (!this._isZoomGestureActive) {
        this.updateCanvasCursors();
      }
      viewportManager.updateLayout(true);
      return;
    }
    this._lastRotationSig = rotationSig;

    // O(1) incremental ink/highlighter commit fast path: stamp ONLY the newly added
    // stroke onto the target page's active annotation canvas without clearing or
    // repainting any other annotations or mounted pages!
    const changeHint = store.lastChangeHint;
    if (changeHint?.kind === 'incremental-annotation') {
      if (this.stampAnnotationIncremental(changeHint.pageIndex, changeHint.annotation)) {
        this.scheduleCoveredLinksUpdate(changeHint.pageIndex);
        return;
      }
    }

    // Update drawing cursors
    this.updateCanvasCursors();

    // Saving and editing brush settings leave existing page pixels intact.
    if (changeHint?.kind === 'ui-only') return;

    // Repaint all visible canvases
    for (const [pageIndex, p] of this._renderedPages) {
      this.repaintPageAnnotations(pageIndex, p);
    }
  }

  private cancelZoomAnimation(): void {
    if (this._zoomAnimRafId !== null) {
      window.cancelAnimationFrame(this._zoomAnimRafId);
      this._zoomAnimRafId = null;
    }
    this._zoomAnimAlignScrollLeft = false;
  }

  private triggerViewModeTransition(): void {
    const wrapper = this._pagesWrapper;
    if (!wrapper) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    if (this._viewModeTransitionTimer !== null) {
      window.clearTimeout(this._viewModeTransitionTimer);
      this._viewModeTransitionTimer = null;
    }
    wrapper.classList.remove('viewport-mode-transition');
    void wrapper.offsetWidth;
    wrapper.classList.add('viewport-mode-transition');
    this._viewModeTransitionTimer = window.setTimeout(() => {
      this._viewModeTransitionTimer = null;
      wrapper.classList.remove('viewport-mode-transition');
    }, 240);
  }

  private ensureZoomGestureSession(): void {
    if (this._isZoomGestureActive && this._zoomGestureState && this._zoomGestureRect) return;
    this.stopMotionPreviews();
    const rect = this._scrollContainer.getBoundingClientRect();
    this._isZoomGestureActive = true;
    this._zoomGestureScrollLeft = this._scrollContainer.scrollLeft;
    this._zoomGestureScrollTop = this._scrollContainer.scrollTop;
    this._zoomGestureRect = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height
    };
    this._zoomGestureState = {
      baseZoom: store.zoom,
      scale: 1,
      panX: 0,
      panY: 0
    };
    this._pagesWrapper.classList.add('is-zoom-previewing');

    const centerPage = viewportManager.findCenterPageForScroll(
      this._zoomGestureScrollTop,
      this._scrollContainer.clientHeight
    );
    const targets: Array<{ container: HTMLElement; left: number; top: number; promoted: boolean }> = [];
    const seen = new Set<number>();

    for (const [pageIndex, p] of this._renderedPages) {
      const layout = viewportManager.getLayout(pageIndex);
      if (!layout) continue;
      seen.add(pageIndex);
      p.container.style.transformOrigin = '0 0';
      p.container.classList.add('is-zoom-target');
      targets.push({ container: p.container, left: layout.left, top: layout.top, promoted: true });
    }
    for (const [pageIndex, shell] of this._pageShells) {
      if (seen.has(pageIndex) || Math.abs(pageIndex - centerPage) > 16) continue;
      const layout = viewportManager.getLayout(pageIndex);
      if (!layout) continue;
      shell.style.transformOrigin = '0 0';
      targets.push({ container: shell, left: layout.left, top: layout.top, promoted: false });
    }
    this._zoomGestureTargets = targets;
  }

  /**
   * Smoothly animates between fit/zoom modes (Fit to Width, Fit to Page, Fit to Height,
   * toolbar zoom steppers) using GPU transforms and commits crisp PDF layout once done.
   */
  public animateZoomTo(targetZoom: number, opts?: AnimatedZoomOptions): boolean {
    if (!store.activeDocument || !this._scrollContainer) return false;
    if (store.isDocSwitching || pointerHandler.isPointerDown || this._handPan) return false;
    if (this._renderedPages.size === 0) return false;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return false;
    }

    const clampedTarget = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
    const activeVisualZoom =
      this._isZoomGestureActive && this._zoomGestureState
        ? this._zoomGestureState.baseZoom * this._zoomGestureState.scale
        : store.zoom;
    if (!Number.isFinite(clampedTarget) || Math.abs(clampedTarget - activeVisualZoom) < 0.002) {
      return false;
    }

    if (this._zoomCommitTimer !== null) {
      window.clearTimeout(this._zoomCommitTimer);
      this._zoomCommitTimer = null;
    }
    if (this._previewRafId !== null) {
      window.cancelAnimationFrame(this._previewRafId);
      this._previewRafId = null;
      this._previewPendingFactor = 1;
      this._previewPendingCenter = null;
    }
    this.cancelZoomAnimation();

    this.ensureZoomGestureSession();
    const state = this._zoomGestureState;
    if (!state) return false;

    const fx = opts?.focal && Number.isFinite(opts.focal.x)
      ? opts.focal.x
      : this._scrollContainer.clientWidth / 2;
    const fy = opts?.focal && Number.isFinite(opts.focal.y)
      ? opts.focal.y
      : this._scrollContainer.clientHeight / 2;

    this._zoomGestureLastFocal = { x: fx, y: fy };
    this._zoomAnimStartZoom = state.baseZoom * state.scale;
    this._zoomAnimCurrentZoom = this._zoomAnimStartZoom;
    this._zoomAnimTargetZoom = clampedTarget;
    this._zoomAnimAlignScrollLeft = Boolean(opts?.alignScrollLeft);

    const durationMs = Math.max(80, Math.min(400, opts?.durationMs ?? 210));
    const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

    const tick = (now: number) => {
      if (!store.activeDocument || store.isDocSwitching || !this._isZoomGestureActive || !this._zoomGestureState) {
        this._zoomAnimRafId = null;
        return;
      }
      const elapsed = Math.max(0, now - startTime);
      const t = Math.min(1, elapsed / durationMs);
      const nextZoom = computeAnimatedZoomStep(this._zoomAnimStartZoom, this._zoomAnimTargetZoom, t);
      const factor = nextZoom / Math.max(1e-6, this._zoomAnimCurrentZoom);
      this._zoomAnimCurrentZoom = nextZoom;

      this._zoomGestureState = stepZoomGestureTransform(
        this._zoomGestureState,
        factor,
        fx,
        fy,
        this._zoomGestureScrollLeft,
        this._zoomGestureScrollTop,
        MIN_ZOOM,
        MAX_ZOOM
      );
      this.applyZoomGestureTransforms();
      const expandLabel = document.getElementById('view-expand-label');
      if (expandLabel && this._zoomGestureState) {
        expandLabel.textContent = `${Math.round(this._zoomGestureState.baseZoom * this._zoomGestureState.scale * 100)}%`;
      }

      if (t < 1) {
        this._zoomAnimRafId = window.requestAnimationFrame(tick);
      } else {
        this._zoomAnimRafId = null;
        const alignLeft = this._zoomAnimAlignScrollLeft;
        this._zoomAnimAlignScrollLeft = false;
        this.commitZoomPreview();
        if (alignLeft && this._scrollContainer) {
          this._scrollContainer.scrollLeft = 0;
        }
      }
    };

    this._zoomAnimRafId = window.requestAnimationFrame(tick);
    return true;
  }

  private previewZoomBy(factor: number, centerClient: { x: number; y: number }): void {
    if (!store.activeDocument) return;
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.cancelZoomAnimation();

    if (pdfEngine.isCurrentDocHeavy) {
      pdfEngine.noteUserScrolling(180);
      pdfEngine.deferDisplayRendering();
    }
    this._previewPendingFactor *= factor;
    this._previewPendingCenter = { x: centerClient.x, y: centerClient.y };
    if (this._previewRafId === null) {
      this._previewRafId = window.requestAnimationFrame(() => this.flushPreviewZoom());
    }
    this.scheduleZoomCommit();
  }

  /**
   * Applies the active GPU-composited affine zoom transform to nearby page
   * containers with ZERO layout reflows, ZERO store notifications, and ZERO
   * canvas backing-store reallocations.
   */
  private applyZoomGestureTransforms(): void {
    const state = this._zoomGestureState;
    if (!state) return;
    const s = state.scale;
    const px = state.panX;
    const py = state.panY;
    const sm1 = s - 1;
    for (let i = 0; i < this._zoomGestureTargets.length; i++) {
      const target = this._zoomGestureTargets[i];
      const tx = sm1 * target.left + px;
      const ty = sm1 * target.top + py;
      target.container.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${s})`;
    }
    const zoomInput = document.getElementById('view-zoom-input') as HTMLInputElement | null;
    if (zoomInput && document.activeElement !== zoomInput) {
      zoomInput.value = `${Math.round(state.baseZoom * s * 100)}%`;
    }
  }

  private clearZoomGestureTargetTransforms(): void {
    for (let i = 0; i < this._zoomGestureTargets.length; i++) {
      const target = this._zoomGestureTargets[i];
      target.container.style.transform = '';
      target.container.style.transformOrigin = '';
      if (target.promoted) {
        target.container.classList.remove('is-zoom-target');
      }
    }
    this._zoomGestureTargets = [];
    this._zoomGestureState = null;
    this._zoomGestureRect = null;
    this._zoomGestureLastFocal = null;
    if (this._pagesWrapper) {
      this._pagesWrapper.classList.remove('is-zoom-previewing');
      this._pagesWrapper.style.transform = '';
      this._pagesWrapper.style.transformOrigin = '';
    }
  }

  /**
   * Phase 1 of Two-Phase Live Zoom: pure GPU-composited `translate3d + scale`
   * directly on mounted page containers (zero `store.setZoom`, zero
   * `updateLayout`, zero `scrollHeight` forced reflow, zero canvas resizing).
   */
  private flushPreviewZoom(): void {
    this._previewRafId = null;
    const factor = this._previewPendingFactor;
    const center = this._previewPendingCenter;
    this._previewPendingFactor = 1;
    this._previewPendingCenter = null;
    if (!store.activeDocument || !center || pointerHandler.isPointerDown || this._handPan) return;

    if (!this._isZoomGestureActive || !this._zoomGestureState || !this._zoomGestureRect) {
      this.stopMotionPreviews();
      const rect = this._scrollContainer.getBoundingClientRect();
      this._isZoomGestureActive = true;
      this._zoomGestureScrollLeft = this._scrollContainer.scrollLeft;
      this._zoomGestureScrollTop = this._scrollContainer.scrollTop;
      this._zoomGestureRect = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height
      };
      this._zoomGestureState = {
        baseZoom: store.zoom,
        scale: 1,
        panX: 0,
        panY: 0
      };
      this._pagesWrapper.classList.add('is-zoom-previewing');

      // Snapshot nearby mounted containers (rendered pages + nearby shells)
      // so zooming out reveals neighboring pages cleanly in lockstep.
      const centerPage = viewportManager.findCenterPageForScroll(
        this._zoomGestureScrollTop,
        this._scrollContainer.clientHeight
      );
      const targets: Array<{ container: HTMLElement; left: number; top: number; promoted: boolean }> = [];
      const seen = new Set<number>();

      for (const [pageIndex, p] of this._renderedPages) {
        const layout = viewportManager.getLayout(pageIndex);
        if (!layout) continue;
        seen.add(pageIndex);
        p.container.style.transformOrigin = '0 0';
        p.container.classList.add('is-zoom-target');
        targets.push({ container: p.container, left: layout.left, top: layout.top, promoted: true });
      }
      for (const [pageIndex, shell] of this._pageShells) {
        if (seen.has(pageIndex) || Math.abs(pageIndex - centerPage) > 16) continue;
        const layout = viewportManager.getLayout(pageIndex);
        if (!layout) continue;
        shell.style.transformOrigin = '0 0';
        targets.push({ container: shell, left: layout.left, top: layout.top, promoted: false });
      }
      this._zoomGestureTargets = targets;
    }

    const fx = center.x - this._zoomGestureRect.left;
    const fy = center.y - this._zoomGestureRect.top;
    this._zoomGestureLastFocal = { x: fx, y: fy };
    this._zoomGestureState = stepZoomGestureTransform(
      this._zoomGestureState,
      factor,
      fx,
      fy,
      this._zoomGestureScrollLeft,
      this._zoomGestureScrollTop,
      MIN_ZOOM,
      MAX_ZOOM
    );
    this.applyZoomGestureTransforms();
  }

  private scheduleZoomCommit(): void {
    // Touch pinches commit on finger lift, even after a pause.
    if (gestureEngine.isGestureActive) return;
    if (this._zoomCommitTimer !== null) window.clearTimeout(this._zoomCommitTimer);
    // Spaced wheel ticks can arrive more than 65 ms apart on both runtimes.
    // Keep one preview across the burst; modifier release still commits immediately.
    const commitDelayMs = pdfEngine.isCurrentDocHeavy ? 165 : 120;
    this._zoomCommitTimer = window.setTimeout(() => this.commitZoomPreview(), commitDelayMs);
  }

  /** Drops any in-flight pinch/trackpad preview so a tab switch starts 1:1. */
  private resetZoomPreviewState(): void {
    this.cancelZoomAnimation();
    if (this._zoomCommitTimer !== null) {
      window.clearTimeout(this._zoomCommitTimer);
      this._zoomCommitTimer = null;
    }
    if (this._chunkUpdateTimer !== null) {
      window.clearTimeout(this._chunkUpdateTimer);
      this._chunkUpdateTimer = null;
    }
    this._isFastScrolling = false;
    this._fastScrollStreak = 0;
    if (this._previewRafId !== null) {
      window.cancelAnimationFrame(this._previewRafId);
      this._previewRafId = null;
    }
    this._previewPendingFactor = 1;
    this._previewPendingCenter = null;
    this._isZoomGestureActive = false;
    this.clearZoomGestureTargetTransforms();
    viewportManager.setPreviewScale(1);
  }

  // Image-heavy pages benefit from starting the tile decode immediately.
  private shouldDeferZoomRaster(): boolean {
    const doc = store.activeDocument;
    const bytes = pdfEngine.currentDocByteLength || doc?.fileData?.byteLength || 0;
    return !doc || bytes <= Math.max(1, doc.pageCount) * 350 * 1024;
  }

  /**
   * Phase 2 of Two-Phase Live Zoom: exits GPU preview mode and executes ONE
   * atomic layout + focal-locked scroll commit + crisp PDF & High-DPI chunk render.
   */
  private commitZoomPreview(): void {
    this.cancelZoomAnimation();
    if (this._zoomCommitTimer !== null) {
      window.clearTimeout(this._zoomCommitTimer);
      this._zoomCommitTimer = null;
    }
    if (this._previewRafId !== null) {
      window.cancelAnimationFrame(this._previewRafId);
      this._previewRafId = null;
      this.flushPreviewZoom();
    }
    if (!this._isZoomGestureActive) {
      return;
    }
    if (this._chunkUpdateTimer !== null) {
      window.clearTimeout(this._chunkUpdateTimer);
      this._chunkUpdateTimer = null;
    }
    this._isFastScrolling = false;
    this._fastScrollStreak = 0;

    const gestureState = this._zoomGestureState;
    const gestureScrollLeft = this._zoomGestureScrollLeft;
    const gestureScrollTop = this._zoomGestureScrollTop;
    const lastFocal = this._zoomGestureLastFocal || {
      x: (this._zoomGestureRect?.width ?? this._scrollContainer.clientWidth) / 2,
      y: (this._zoomGestureRect?.height ?? this._scrollContainer.clientHeight) / 2
    };

    this._isZoomGestureActive = false;
    this.clearZoomGestureTargetTransforms();

    if (gestureState && store.activeDocument) {
      const target = computeZoomCommitTarget(
        gestureState,
        lastFocal.x,
        lastFocal.y,
        gestureScrollLeft,
        gestureScrollTop
      );
      this._suppressChunkUpdateInRender = true;
      try {
        viewportManager.commitZoomAtContentPoint(
          target.finalZoom,
          { x: target.baseContentX, y: target.baseContentY },
          lastFocal
        );
      } finally {
        this._suppressChunkUpdateInRender = false;
      }
    } else {
      viewportManager.handleScroll(true);
    }

    // Sync scroll tracking baseline so the zoom's own focal scroll jump never
    // trips fast-scroll deferral when async scroll events arrive after commit.
    if (this._scrollContainer) {
      this._lastScrollTop = this._scrollContainer.scrollTop;
      this._lastScrollLeft = this._scrollContainer.scrollLeft;
      this._lastScrollTime = performance.now();
    }
    this.updateCanvasCursors();
    // Keep the scaled PDF visible through the first post-gesture paint.
    // Align ink immediately and refresh the sharp PDF tile once input settles.
    if (this.shouldDeferZoomRaster()) this.scheduleChunkUpdate(45);
    else this.updateVisiblePageChunks(true, true);
    if (isElectron() && store.activeDocument) {
      this.scheduleScratchpadPrewarm(store.activePageIndex, 180);
    }
  }

  private scheduleChunkUpdate(delayMs: number = 85): void {
    if (this._chunkUpdateTimer !== null) {
      window.clearTimeout(this._chunkUpdateTimer);
    }
    this._chunkUpdateTimer = window.setTimeout(() => {
      this._chunkUpdateTimer = null;
      // Preserve pending scroll work across pen contact without moving the live layer.
      if (pointerHandler.isPointerDown) {
        this._deferredChunkRefresh = true;
        return;
      }
      this._deferredChunkRefresh = false;
      this.updateVisiblePageChunks(true, false);
    }, delayMs);
  }

  /**
   * Returns true if the given chunk canvas already covers the currently visible
   * viewport portion of `container` with at least `marginPx` safety margin.
   * Prevents redundant chunk shifts and repaints on small scroll increments.
   */
  private doesChunkCoverViewport(
    chunk: HTMLCanvasElement | undefined,
    _container: HTMLElement,
    layout: { top: number; left: number; width: number; height: number },
    marginPx: number = 32
  ): boolean {
    if (!chunk || chunk.style.display !== 'block' || chunk.width <= 1 || chunk.height <= 1) return false;
    if (!this._scrollContainer) return false;
    const baseZoom = parseFloat(chunk.dataset.baseZoom || '0');
    if (Math.abs(baseZoom - store.zoom) > 0.0005) return false;

    const cx = parseFloat(chunk.dataset.baseLeft || '0');
    const cy = parseFloat(chunk.dataset.baseTop || '0');
    const cw = parseFloat(chunk.dataset.baseWidth || '0');
    const ch = parseFloat(chunk.dataset.baseHeight || '0');
    if (cw <= 8 || ch <= 8) return false;

    const viewW = this._scrollContainer.clientWidth;
    const viewH = this._scrollContainer.clientHeight;
    if (viewW <= 0 || viewH <= 0 || layout.width <= 0 || layout.height <= 0) {
      return false;
    }

    const relLeft = this._scrollContainer.scrollLeft - layout.left;
    const relTop = this._scrollContainer.scrollTop - layout.top;

    const visX0 = Math.max(0, relLeft);
    const visY0 = Math.max(0, relTop);
    const visX1 = Math.min(layout.width, relLeft + viewW);
    const visY1 = Math.min(layout.height, relTop + viewH);
    if (visX1 <= visX0 || visY1 <= visY0) return false;

    const reqX0 = Math.max(0, visX0 - marginPx);
    const reqY0 = Math.max(0, visY0 - marginPx);
    const reqX1 = Math.min(layout.width, visX1 + marginPx);
    const reqY1 = Math.min(layout.height, visY1 + marginPx);

    return (
      cx <= reqX0 + 2 &&
      cy <= reqY0 + 2 &&
      cx + cw >= reqX1 - 2 &&
      cy + ch >= reqY1 - 2
    );
  }

  /**
   * Computes a CONSTANT-SIZE viewport chunk rectangle (padded by 192 CSS px)
   * for a visible page container using pure scroll/layout arithmetic (zero
   * getBoundingClientRect() synchronous layout reflows during scroll).
   */
  private computePageViewportChunkRect(
    _container: HTMLElement,
    layout: { top: number; left: number; width: number; height: number }
  ): { x: number; y: number; width: number; height: number } | null {
    if (!this._scrollContainer) return null;
    const pad = 256;
    const pageW = Math.max(1, Math.ceil(layout.width));
    const pageH = Math.max(1, Math.ceil(layout.height));

    const viewW = this._scrollContainer.clientWidth;
    const viewH = this._scrollContainer.clientHeight;
    if (viewW <= 0 || viewH <= 0) return null;
    const relLeft = this._scrollContainer.scrollLeft - layout.left;
    const relTop = this._scrollContainer.scrollTop - layout.top;

    // First verify the page actually intersects the visible viewport
    const visX0 = Math.max(0, relLeft);
    const visY0 = Math.max(0, relTop);
    const visX1 = Math.min(pageW, relLeft + viewW);
    const visY1 = Math.min(pageH, relTop + viewH);
    if (visX1 - visX0 <= 4 || visY1 - visY0 <= 4) {
      return null;
    }

    // Constant window dimensions independent of scroll offset
    const cw = Math.min(pageW, Math.ceil(viewW + pad * 2));
    const ch = Math.min(pageH, Math.ceil(viewH + pad * 2));
    if (cw <= 8 || ch <= 8) return null;

    const maxX = Math.max(0, pageW - cw);
    const maxY = Math.max(0, pageH - ch);
    const rawX = Math.round((relLeft - pad) / 16) * 16;
    const rawY = Math.round((relTop - pad) / 16) * 16;
    const ix0 = Math.max(0, Math.min(maxX, rawX));
    const iy0 = Math.max(0, Math.min(maxY, rawY));

    return { x: ix0, y: iy0, width: cw, height: ch };
  }

  // The compositor may reveal more of a page before JS receives scroll.
  // Show the warm full-page image outside the detail layer only. A hole
  // avoids counting translucent strokes twice, including at high zoom.
  private exposeChunkSurround(pageIndex: number, p: {
    annotCanvas: HTMLCanvasElement; hlCanvas: HTMLCanvasElement;
    annotChunkCanvas?: HTMLCanvasElement; annotBaseDirty?: boolean; hlBaseDirty?: boolean;
  }): void {
    const chunk = p.annotChunkCanvas;
    if (!chunk || chunk.style.display !== 'block') return;
    const { baseLeft, baseTop, baseWidth, baseHeight } = chunk.dataset;
    const layout = viewportManager.getLayout(pageIndex);
    if (!layout?.width || !layout.height) return;
    const x = 100 * Number(baseLeft) / layout.width;
    const y = 100 * Number(baseTop) / layout.height;
    const right = x + 100 * Number(baseWidth) / layout.width;
    const bottom = y + 100 * Number(baseHeight) / layout.height;
    const mask = `polygon(evenodd, 0 0,100% 0,100% 100%,0 100%,0 0,${x}% ${y}%,${right}% ${y}%,${right}% ${bottom}%,${x}% ${bottom}%,${x}% ${y}%)`;
    const reveal = (canvas: HTMLCanvasElement, dirty?: boolean) => {
      if (dirty || canvas.width <= 1 || canvas.height <= 1) return;
      canvas.style.clipPath = mask;
      if (canvas.style.clipPath) canvas.style.opacity = '';
    };
    reveal(p.annotCanvas, p.annotBaseDirty);
    reveal(p.hlCanvas, p.hlBaseDirty);
  }

  private setAnnotationLayerVisibility(
    p: {
      hlCanvas: HTMLCanvasElement;
      hlChunkCanvas?: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotChunkCanvas?: HTMLCanvasElement;
    },
    mode: 'chunk' | 'base'
  ): void {
    if (mode === 'base') {
      if (p.annotCanvas.style.clipPath) p.annotCanvas.style.clipPath = '';
      if (p.hlCanvas.style.clipPath) p.hlCanvas.style.clipPath = '';
    }
    if (mode === 'chunk') {
      if (p.annotCanvas.style.opacity !== '0') {
        p.annotCanvas.style.opacity = '0';
      }
      if (p.annotChunkCanvas && p.annotChunkCanvas.style.display !== 'block') {
        p.annotChunkCanvas.style.display = 'block';
      }
      if (p.hlCanvas.style.opacity !== '0') {
        p.hlCanvas.style.opacity = '0';
      }
      if (p.hlChunkCanvas && p.hlChunkCanvas.style.display !== 'block') {
        p.hlChunkCanvas.style.display = 'block';
      }
    } else {
      if (p.annotChunkCanvas && p.annotChunkCanvas.style.display !== 'none') {
        p.annotChunkCanvas.style.display = 'none';
      }
      if (p.annotCanvas.style.opacity !== '') {
        p.annotCanvas.style.opacity = '';
      }
      if (p.hlChunkCanvas && p.hlChunkCanvas.style.display !== 'none') {
        p.hlChunkCanvas.style.display = 'none';
      }
      if (p.hlCanvas.style.opacity !== '') {
        p.hlCanvas.style.opacity = '';
      }
    }
  }

  /**
   * Schedules a quiet background refresh of the lightweight full-page base
   * annotation preview (`annotCanvas`) underneath an active High-DPI chunk so
   * scrolling past the chunk edge never shows stale or missing strokes.
   */
  private scheduleBaseAnnotationSync(pageIndex: number, delayMs: number = 150): void {
    this._pendingBaseAnnotSyncPages.add(pageIndex);
    if (this._annotBaseSyncTimer !== null) return;
    this._annotBaseSyncTimer = window.setTimeout(() => {
      this._annotBaseSyncTimer = null;
      if (!store.activeDocument || store.isDocSwitching) return;
      if (
        pointerHandler.isPointerDown ||
        this._isZoomGestureActive ||
        this._isFastScrolling ||
        this._scrollContainer?.dataset.kineticScrolling === '1'
      ) {
        // The detail tile can still cover the viewport when motion ends.
        // In that case geometry won't change to trigger another preview.
        const nextIdx = this._pendingBaseAnnotSyncPages.values().next().value;
        if (typeof nextIdx === 'number') this.scheduleBaseAnnotationSync(nextIdx, 180);
        return;
      }
      const pagesToSync = Array.from(this._pendingBaseAnnotSyncPages);
      this._pendingBaseAnnotSyncPages.clear();
      for (const idx of pagesToSync) {
        const p = this._renderedPages.get(idx);
        if (!p || (!p.annotBaseDirty && !p.hlBaseDirty)) continue;
        const rot = store.pageRotations[idx] || 0;
        const useChunk = pdfEngine.needsViewportChunk(idx, store.zoom, rot);
        this.paintBaseAnnotationCanvas(idx, p, useChunk, null);
        if (useChunk) this.exposeChunkSurround(idx, p);
      }
    }, delayMs);
  }

  /** Switch to the full preview before a fast pan reaches the edge of a detail tile. */
  private syncAnnotationFallbackDuringFastScroll(): void {
    if (this._isZoomGestureActive || store.isDocSwitching || store.isZoomAdjusting) return;
    if (!store.activeDocument || !this._scrollContainer) return;

    pdfEngine.deferDisplayRendering();
    const top = this._scrollContainer.scrollTop;
    const bottom = top + this._scrollContainer.clientHeight;
    for (const [pageIndex, p] of this._renderedPages) {
      if (pointerHandler.isPointerDown && pageIndex === pointerHandler.activePageIndex) {
        continue;
      }
      const layout = viewportManager.getLayout(pageIndex);
      if (!layout || layout.top > bottom || layout.top + layout.height < top) continue;

      const chunkActive = Boolean(
        p.annotChunkCanvas &&
        p.annotChunkCanvas.style.display === 'block' &&
        p.annotChunkCanvas.width > 1
      );
      if (chunkActive) {
        if (!this.doesChunkCoverViewport(p.annotChunkCanvas, p.container, layout, 96)) {
          if (
            (this.pageNeedsAnnotationCanvas(pageIndex) && (p.annotBaseDirty || p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1)) ||
            (this.pageNeedsHighlighterCanvas(pageIndex) && (p.hlBaseDirty || p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1))
          ) {
            this.paintBaseAnnotationCanvas(pageIndex, p, true, null);
          }
          this.setAnnotationLayerVisibility(p, 'base');
        }
      } else if (p.annotCanvas.style.opacity === '0' || p.hlCanvas.style.opacity === '0') {
        if (
          (this.pageNeedsAnnotationCanvas(pageIndex) && (p.annotBaseDirty || p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1)) ||
          (this.pageNeedsHighlighterCanvas(pageIndex) && (p.hlBaseDirty || p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1))
        ) {
          const rot = store.pageRotations[pageIndex] || 0;
          this.paintBaseAnnotationCanvas(pageIndex, p, pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot), null);
        }
        this.setAnnotationLayerVisibility(p, 'base');
      }
    }
  }

  /**
   * High-DPI Viewport Chunk coordinator: for any visible page at high zoom
   * (where the full-page base canvas hits the VRAM budget cap), computes the
   * exact intersection of the page with the scroll container's viewport and
   * renders ONLY that visible rectangle at 100% native DPI.
   */
  private updateVisiblePageChunks(renderPdfRaster: boolean = true, forceUpdate: boolean = false): void {
    if (this._isZoomGestureActive || store.isDocSwitching || store.isZoomAdjusting) return;
    if (this._isFastScrolling && !forceUpdate) {
      this.syncAnnotationFallbackDuringFastScroll();
      return;
    }
    if (isElectron() && pointerHandler.isPointerDown) return;
    const doc = store.activeDocument;
    if (!doc || !this._scrollContainer) return;

    for (const [pageIndex, p] of this._renderedPages) {
      // Never shift or resize the active page's chunk while a stroke is in flight
      if (pointerHandler.isPointerDown && pageIndex === pointerHandler.activePageIndex) {
        continue;
      }

      const chunkCanvas = p.chunkCanvas;
      if (!chunkCanvas) continue;
      const layout = viewportManager.getLayout(pageIndex);
      const rot = store.pageRotations[pageIndex] || 0;
      if (!layout || !pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot)) {
        // A scroll alone cannot invalidate a full-page backing store.
        if (!renderPdfRaster && !forceUpdate && chunkCanvas.style.display === 'none' &&
            !p.annotBaseDirty && !p.hlBaseDirty) continue;
        pdfEngine.cancelPageChunkRender(pageIndex);
        if (chunkCanvas.style.display !== 'none') {
          chunkCanvas.style.display = 'none';
          chunkCanvas.width = 0;
          chunkCanvas.height = 0;
          delete chunkCanvas.dataset.chunkKey;
        }
        if (p.annotChunkCanvas && p.annotChunkCanvas.style.display !== 'none') {
          p.annotChunkCanvas.style.display = 'none';
          p.annotChunkCanvas.width = 0;
          p.annotChunkCanvas.height = 0;
          delete p.annotChunkCanvas.dataset.annotKey;
        }
        if (p.hlChunkCanvas && p.hlChunkCanvas.style.display !== 'none') {
          p.hlChunkCanvas.style.display = 'none';
          p.hlChunkCanvas.width = 0;
          p.hlChunkCanvas.height = 0;
          delete p.hlChunkCanvas.dataset.hlKey;
        }
        if (p.scratchChunkCanvas && p.scratchChunkCanvas.style.display !== 'none') {
          p.scratchChunkCanvas.style.display = 'none';
          p.scratchChunkCanvas.width = 0;
          p.scratchChunkCanvas.height = 0;
          delete p.scratchChunkCanvas.dataset.gpuPrimed;
        }
        const needsAnnot = Boolean(layout && this.pageNeedsAnnotationCanvas(pageIndex));
        const needsHl = Boolean(layout && this.pageNeedsHighlighterCanvas(pageIndex));
        const wasAnnotZero = p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1;
        const wasHlZero = p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1;
        if (layout && !needsAnnot && !needsHl) {
          if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
            p.annotCanvas.width = 0;
            p.annotCanvas.height = 0;
          }
          if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
            p.hlCanvas.width = 0;
            p.hlCanvas.height = 0;
          }
          p.annotBaseDirty = false;
          p.hlBaseDirty = false;
          this.setAnnotationLayerVisibility(p, 'base');
          continue;
        }
        if (layout) {
          const dpr = resolveInteractiveCanvasDpr(layout.width, layout.height);
          const w = Math.max(1, Math.round(layout.width * dpr));
          const h = Math.max(1, Math.round(layout.height * dpr));
          const annotMismatch = needsAnnot
            ? (p.annotCanvas.width !== w || p.annotCanvas.height !== h || p.annotCanvas.style.opacity !== '' || p.annotBaseDirty)
            : (p.annotCanvas.width > 0 || p.annotCanvas.height > 0);
          const hlMismatch = needsHl
            ? (p.hlCanvas.width !== w || p.hlCanvas.height !== h || p.hlCanvas.style.opacity !== '' || p.hlBaseDirty)
            : (p.hlCanvas.width > 0 || p.hlCanvas.height > 0);
          if ((!this._isFastScrolling || wasAnnotZero || wasHlZero) && (annotMismatch || hlMismatch)) {
            this.setAnnotationLayerVisibility(p, 'base');
            this.paintBaseAnnotationCanvas(pageIndex, p, false, null);
          } else {
            this.setAnnotationLayerVisibility(p, 'base');
          }
        }
        continue;
      }

      const chunkRect = this.computePageViewportChunkRect(p.container, layout);
      if (!chunkRect) {
        // Retain edge tiles during motion so reversing doesn't recreate them.
        if (this._isScrollingActive && !forceUpdate) continue;
        pdfEngine.cancelPageChunkRender(pageIndex);
        if (chunkCanvas.style.display !== 'none') {
          chunkCanvas.style.display = 'none';
          chunkCanvas.width = 0;
          chunkCanvas.height = 0;
          delete chunkCanvas.dataset.chunkKey;
        }
        if (p.annotChunkCanvas && p.annotChunkCanvas.style.display !== 'none') {
          p.annotChunkCanvas.style.display = 'none';
          p.annotChunkCanvas.width = 0;
          p.annotChunkCanvas.height = 0;
          delete p.annotChunkCanvas.dataset.annotKey;
        }
        if (p.hlChunkCanvas && p.hlChunkCanvas.style.display !== 'none') {
          p.hlChunkCanvas.style.display = 'none';
          p.hlChunkCanvas.width = 0;
          p.hlChunkCanvas.height = 0;
          delete p.hlChunkCanvas.dataset.hlKey;
        }
        if (p.scratchChunkCanvas && p.scratchChunkCanvas.style.display !== 'none') {
          p.scratchChunkCanvas.style.display = 'none';
          p.scratchChunkCanvas.width = 0;
          p.scratchChunkCanvas.height = 0;
          delete p.scratchChunkCanvas.dataset.gpuPrimed;
        }
        // Keep the lightweight full-page annotation preview visible and warm on
        // off-screen mounted pages so scrolling back onto them shows notes on frame 0.
        this.setAnnotationLayerVisibility(p, 'base');
        if (
          ((this.pageNeedsAnnotationCanvas(pageIndex) && (p.annotBaseDirty || p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1)) ||
            (this.pageNeedsHighlighterCanvas(pageIndex) && (p.hlBaseDirty || p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1))) &&
          !this._isFastScrolling
        ) {
          this.paintBaseAnnotationCanvas(pageIndex, p, true, null);
        }
        continue;
      }

      const annotMissing =
        !p.annotChunkCanvas ||
        p.annotChunkCanvas.style.display !== 'block' ||
        p.annotChunkCanvas.width <= 1 ||
        p.annotChunkCanvas.height <= 1 ||
        (this.pageNeedsHighlighterCanvas(pageIndex) && (
          !p.hlChunkCanvas ||
          p.hlChunkCanvas.style.display !== 'block' ||
          p.hlChunkCanvas.width <= 1 ||
          p.hlChunkCanvas.height <= 1
        ));

      if (this._isFastScrolling && !forceUpdate && !annotMissing) {
        continue;
      }

      const annotCovered = !forceUpdate && this.doesChunkCoverViewport(p.annotChunkCanvas, p.container, layout, 80);
      if (!annotCovered || annotMissing) {
        this.updateAnnotationChunkGeometry(pageIndex, p, chunkRect);
      }

      if (renderPdfRaster && (!this._isFastScrolling || forceUpdate)) {
        const pdfCovered = !forceUpdate && this.doesChunkCoverViewport(chunkCanvas, p.container, layout, 32);
        if (!pdfCovered) {
          void pdfEngine.renderPageChunkToCanvas(pageIndex, chunkCanvas, store.zoom, rot, chunkRect, tile => {
            tile.className = chunkCanvas.className;
            tile.dataset.pageIndex = String(pageIndex);
            tile.dataset.docId = doc.id;
            chunkCanvas.replaceWith(tile);
            p.chunkCanvas = tile;
          });
        }
      }
    }
  }

  /**
   * Synchronously re-blits every mounted PDF page canvas for the current Dark/Light state
   * and refreshes High-DPI viewport chunks so Dark Mode uses pre-baked pixels with zero CSS filter lag.
   */
  public refreshPdfDarkMode(): void {
    const activeTint = store.readingTint;
    for (const [pageIndex, p] of this._renderedPages) {
      const rot = store.pageRotations[pageIndex] || 0;
      const didBlit = pdfEngine.refreshRenderedCanvasTheme(
        pageIndex,
        p.pdfCanvas,
        activeTint,
        store.zoom,
        rot
      );
      if (!didBlit && p.pdfCanvas.width > 1 && p.pdfCanvas.height > 1) {
        void pdfEngine.renderPageToCanvas(pageIndex, p.pdfCanvas, store.zoom, rot);
      }
      if (p.chunkCanvas) {
        delete p.chunkCanvas.dataset.chunkKey;
      }
      if (this.pageNeedsHighlighterCanvas(pageIndex)) {
        if (p.hlChunkCanvas) {
          delete p.hlChunkCanvas.dataset.hlKey;
        }
        this.repaintPageAnnotations(pageIndex, p);
      }
    }
    this.updateVisiblePageChunks(true, true);
    this.updateCanvasCursors(true);
  }

  private positionChunk(canvas: HTMLCanvasElement, rect: BoundingBox): void {
    canvas.style.left = `${rect.x}px`;
    canvas.style.top = `${rect.y}px`;
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
    canvas.style.display = 'block';
    canvas.dataset.baseZoom = String(store.zoom);
    canvas.dataset.baseLeft = canvas.dataset.offsetX = String(rect.x);
    canvas.dataset.baseTop = canvas.dataset.offsetY = String(rect.y);
    canvas.dataset.baseWidth = String(rect.width);
    canvas.dataset.baseHeight = String(rect.height);
  }

  /**
   * High-DPI Vector Annotation & Scratchpad Chunk: positions and sizes the
   * viewport-clipped annotation and scratchpad canvases at 100% native display
   * DPI so handwriting, shapes, and text remain razor-sharp at up to 800% zoom.
   */
  private updateAnnotationChunkGeometry(
    pageIndex: number,
    p: {
      hlCanvas: HTMLCanvasElement;
      hlChunkCanvas?: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotChunkCanvas?: HTMLCanvasElement;
      scratchCanvas: HTMLCanvasElement;
      scratchChunkCanvas?: HTMLCanvasElement;
    },
    chunkRect: BoundingBox
  ): void {
    const annotChunk = p.annotChunkCanvas;
    const hlChunk = p.hlChunkCanvas;
    const scratchChunk = p.scratchChunkCanvas;
    if (!annotChunk || !scratchChunk) return;

    const nativeDpr = resolveInteractiveCanvasDpr(
      chunkRect.width,
      chunkRect.height
    );
    const pw = Math.max(1, Math.round(chunkRect.width * nativeDpr));
    const ph = Math.max(1, Math.round(chunkRect.height * nativeDpr));

    const needsHl = this.pageNeedsHighlighterCanvas(pageIndex);
    const isStrokeOnPage = pointerHandler.isPointerDown && pageIndex === pointerHandler.activePageIndex;
    const targets: HTMLCanvasElement[] = [annotChunk];
    if (hlChunk && needsHl) targets.push(hlChunk);
    if (!isStrokeOnPage) targets.push(scratchChunk);

    for (const c of targets) {
      this.positionChunk(c, chunkRect);
    }

    if (hlChunk && !needsHl) {
      if (hlChunk.style.display !== 'none') hlChunk.style.display = 'none';
      if (hlChunk.width > 0 || hlChunk.height > 0) {
        hlChunk.width = 0;
        hlChunk.height = 0;
        delete hlChunk.dataset.hlKey;
      }
    }

    if (!isStrokeOnPage) {
      const needScratch =
        pointerHandler.isPolygonActiveOnPage(pageIndex) ||
        pageIndex === this._warmScratchPageIndex;
      if (needScratch) {
        if (scratchChunk.width !== pw || scratchChunk.height !== ph) {
          scratchChunk.width = pw;
          scratchChunk.height = ph;
          delete scratchChunk.dataset.gpuPrimed;
        }
        this.primeScratchCanvasSurface(scratchChunk);
      } else if (scratchChunk.width > 1 || scratchChunk.height > 1) {
        scratchChunk.width = 0;
        scratchChunk.height = 0;
        delete scratchChunk.dataset.gpuPrimed;
      }
      if (p.scratchCanvas.width > 1 || p.scratchCanvas.height > 1) {
        p.scratchCanvas.width = 0;
        p.scratchCanvas.height = 0;
        delete p.scratchCanvas.dataset.gpuPrimed;
      }
    }

    // Only expose clean previews outside the high-resolution rectangle.
    this.setAnnotationLayerVisibility(p, 'chunk');
    this.exposeChunkSurround(pageIndex, p);
    if (!this.pageNeedsAnnotationCanvas(pageIndex)) {
      if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
        p.annotCanvas.width = 0;
        p.annotCanvas.height = 0;
      }
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered) rendered.annotBaseDirty = false;
    } else {
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered && (rendered.annotBaseDirty || p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1)) {
        rendered.annotBaseDirty = true;
        this.scheduleBaseAnnotationSync(pageIndex, 140);
      }
    }
    if (!needsHl) {
      if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
        p.hlCanvas.width = 0;
        p.hlCanvas.height = 0;
      }
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered) rendered.hlBaseDirty = false;
    } else {
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered && (rendered.hlBaseDirty || p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1)) {
        rendered.hlBaseDirty = true;
        this.scheduleBaseAnnotationSync(pageIndex, 140);
      }
    }

    const annotKey = `${store.zoom.toFixed(4)}|${chunkRect.x},${chunkRect.y},${pw},${ph}`;
    const sizeChanged = annotChunk.width !== pw || annotChunk.height !== ph;
    if (sizeChanged) {
      annotChunk.width = pw;
      annotChunk.height = ph;
    }
    const hlNeedsSync = Boolean(
      hlChunk && needsHl && (hlChunk.width !== pw || hlChunk.height !== ph || hlChunk.dataset.hlKey !== annotKey)
    );
    if (hlChunk && needsHl && (hlChunk.width !== pw || hlChunk.height !== ph)) {
      hlChunk.width = pw;
      hlChunk.height = ph;
    }
    if (sizeChanged || annotChunk.dataset.annotKey !== annotKey || hlNeedsSync) {
      annotChunk.dataset.annotKey = annotKey;
      if (hlChunk && needsHl) hlChunk.dataset.hlKey = annotKey;
      this.repaintAnnotationChunk(pageIndex, p);
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered) {
        rendered.needsRepaint = false;
      }
    }
  }

  /** A display can blank without suspending the process or hiding the window. */
  private refreshIdleInkSurface(pageIndex: number): void {
    if (pointerHandler.isPointerDown || pointerHandler.isPolygonActiveOnPage(pageIndex) ||
        (store.activeTool !== 'pen' && store.activeTool !== 'highlighter')) return;
    const page = this._renderedPages.get(pageIndex);
    if (!page) return;
    delete page.scratchCanvas.dataset.gpuPrimed;
    if (page.scratchChunkCanvas) delete page.scratchChunkCanvas.dataset.gpuPrimed;
    this.scheduleScratchpadPrewarm(pageIndex, 0);
  }

  /** A cold start only needs the live overlay. Rebuild PDF detail and old ink after input. */
  private prepareColdScratchChunk(canvas: HTMLCanvasElement, rect: BoundingBox): void {
    this.positionChunk(canvas, rect);
    const dpr = resolveInteractiveCanvasDpr(rect.width, rect.height);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      delete canvas.dataset.gpuPrimed;
    }
    this.primeScratchCanvasSurface(canvas);
    this._deferredChunkRefresh = true;
    this.scheduleChunkUpdate(180);
  }

  /** Allocate the surface before contact, while the page is idle. */
  private primeScratchCanvasSurface(canvas: HTMLCanvasElement): void {
    if (canvas.width <= 1 || canvas.height <= 1 || canvas.dataset.gpuPrimed === '1') return;
    const ctx = getAnalyticalAA2DContext(canvas);
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.004)';
    ctx.fillRect(0, 0, 1, 1);
    ctx.clearRect(0, 0, 1, 1);
    ctx.restore();
    canvas.dataset.gpuPrimed = '1';
  }

  /**
   * Aligns `scratchChunkCanvas` to an already-valid `annotChunkCanvas` without
   * tearing down or repainting existing annotations on `pointerdown` / prewarm.
   */
  private syncScratchChunkFromAnnotChunk(
    annotChunk: HTMLCanvasElement,
    scratchChunk: HTMLCanvasElement
  ): void {
    scratchChunk.style.left = annotChunk.style.left;
    scratchChunk.style.top = annotChunk.style.top;
    scratchChunk.style.width = annotChunk.style.width;
    scratchChunk.style.height = annotChunk.style.height;
    scratchChunk.style.display = 'block';
    scratchChunk.dataset.baseZoom = annotChunk.dataset.baseZoom || String(store.zoom);
    scratchChunk.dataset.baseLeft = annotChunk.dataset.baseLeft || '0';
    scratchChunk.dataset.baseTop = annotChunk.dataset.baseTop || '0';
    scratchChunk.dataset.baseWidth = annotChunk.dataset.baseWidth || '0';
    scratchChunk.dataset.baseHeight = annotChunk.dataset.baseHeight || '0';
    scratchChunk.dataset.offsetX = annotChunk.dataset.offsetX || '0';
    scratchChunk.dataset.offsetY = annotChunk.dataset.offsetY || '0';
    if (scratchChunk.width !== annotChunk.width || scratchChunk.height !== annotChunk.height) {
      scratchChunk.width = annotChunk.width;
      scratchChunk.height = annotChunk.height;
      delete scratchChunk.dataset.gpuPrimed;
    }
    this.primeScratchCanvasSurface(scratchChunk);
  }

  /** True when the active scratchpad is already sized, aligned and ready. */
  private isScratchpadWarmForPage(pageIndex: number): boolean {
    if (pageIndex < 0 || this._warmScratchPageIndex !== pageIndex) return false;
    const p = this._renderedPages.get(pageIndex);
    const layout = viewportManager.getLayout(pageIndex);
    if (!p || !layout) return false;
    const rot = store.pageRotations[pageIndex] || 0;
    if (pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot)) {
      const sc = p.scratchChunkCanvas;
      if (!sc || sc.dataset.gpuPrimed !== '1') return false;
      return isScratchChunkReusable({
        displayBlock: sc.style.display === 'block',
        pixelWidth: sc.width,
        pixelHeight: sc.height,
        baseZoom: parseFloat(sc.dataset.baseZoom || '0'),
        currentZoom: store.zoom,
        coversViewport: this.doesChunkCoverViewport(sc, p.container, layout, 8)
      });
    }
    const dpr = resolveInteractiveCanvasDpr(layout.width, layout.height);
    const w = Math.max(1, Math.round(layout.width * dpr));
    const h = Math.max(1, Math.round(layout.height * dpr));
    return (
      p.scratchCanvas.width === w &&
      p.scratchCanvas.height === h &&
      p.scratchCanvas.dataset.gpuPrimed === '1'
    );
  }

  /** Prepare the active page's scratchpad during idle time or hover. */
  private scheduleScratchpadPrewarm(pageIndex: number, delayMs: number = 80): void {
    if (pageIndex < 0) return;
    if (this.isScratchpadWarmForPage(pageIndex)) return;
    if (this._scratchPrewarmTimer !== null) {
      window.clearTimeout(this._scratchPrewarmTimer);
      this._scratchPrewarmTimer = null;
    }
    const runPrewarm = () => {
      this._scratchPrewarmTimer = null;
      if (document.hidden || this._isZoomGestureActive || this._isFastScrolling || pointerHandler.isPointerDown) return;
      warmInkPipeline();
      const p = this._renderedPages.get(pageIndex);
      const layout = viewportManager.getLayout(pageIndex);
      if (!p || !layout) return;
      const rot = store.pageRotations[pageIndex] || 0;
      const prevWarm = this._warmScratchPageIndex;
      this._warmScratchPageIndex = pageIndex;
      if (prevWarm !== -1 && prevWarm !== pageIndex && !pointerHandler.isPolygonActiveOnPage(prevWarm)) {
        const prevPage = this._renderedPages.get(prevWarm);
        if (prevPage) {
          if (prevPage.scratchCanvas.width > 1 || prevPage.scratchCanvas.height > 1) {
            prevPage.scratchCanvas.width = 1;
            prevPage.scratchCanvas.height = 1;
            delete prevPage.scratchCanvas.dataset.gpuPrimed;
          }
          if (prevPage.scratchChunkCanvas && (prevPage.scratchChunkCanvas.width > 1 || prevPage.scratchChunkCanvas.height > 1)) {
            prevPage.scratchChunkCanvas.width = 1;
            prevPage.scratchChunkCanvas.height = 1;
            delete prevPage.scratchChunkCanvas.dataset.gpuPrimed;
          }
        }
      }
      if (pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot)) {
        if (
          p.annotChunkCanvas &&
          p.scratchChunkCanvas &&
          p.annotChunkCanvas.style.display === 'block' &&
          p.annotChunkCanvas.width > 1 &&
          Math.abs(parseFloat(p.annotChunkCanvas.dataset.baseZoom || '0') - store.zoom) <= 0.0005 &&
          this.doesChunkCoverViewport(p.annotChunkCanvas, p.container, layout, 8)
        ) {
          this.syncScratchChunkFromAnnotChunk(p.annotChunkCanvas, p.scratchChunkCanvas);
          return;
        }
        const chunkRect = this.computePageViewportChunkRect(p.container, layout);
        if (chunkRect && p.scratchChunkCanvas) {
          this.prepareColdScratchChunk(p.scratchChunkCanvas, chunkRect);
        }
        return;
      }
      const dpr = resolveInteractiveCanvasDpr(layout.width, layout.height);
      const w = Math.max(1, Math.round(layout.width * dpr));
      const h = Math.max(1, Math.round(layout.height * dpr));
      if (p.scratchCanvas.width !== w || p.scratchCanvas.height !== h) {
        p.scratchCanvas.width = w;
        p.scratchCanvas.height = h;
        delete p.scratchCanvas.dataset.gpuPrimed;
      }
      this.primeScratchCanvasSurface(p.scratchCanvas);
    };

    if (delayMs <= 0) {
      this._scratchPrewarmTimer = window.setTimeout(runPrewarm, 0);
    } else {
      this._scratchPrewarmTimer = window.setTimeout(runPrewarm, delayMs);
    }
  }

  /**
   * Synchronously prepares the active page's scratchpad backing store and
   * High-DPI Viewport Chunk right on `pointerdown` before `pointerHandler`
   * starts a stroke. Reuses any chunk that already covers the viewport so a
   * small scroll never triggers texture reallocation or PDF re-rasterization.
   */
  private preparePageForPointerDown(pageIndex: number): void {
    if (this._scratchPrewarmTimer !== null) {
      window.clearTimeout(this._scratchPrewarmTimer);
      this._scratchPrewarmTimer = null;
    }
    const prevWarm = this._warmScratchPageIndex;
    this._warmScratchPageIndex = pageIndex;
    if (prevWarm !== -1 && prevWarm !== pageIndex && !pointerHandler.isPolygonActiveOnPage(prevWarm)) {
      const teardownPrev = () => {
        if (prevWarm === this._warmScratchPageIndex || pointerHandler.isPolygonActiveOnPage(prevWarm)) return;
        const prevPage = this._renderedPages.get(prevWarm);
        if (prevPage) {
          if (prevPage.scratchCanvas.width > 1 || prevPage.scratchCanvas.height > 1) {
            prevPage.scratchCanvas.width = 1;
            prevPage.scratchCanvas.height = 1;
            delete prevPage.scratchCanvas.dataset.gpuPrimed;
          }
          if (prevPage.scratchChunkCanvas && (prevPage.scratchChunkCanvas.width > 1 || prevPage.scratchChunkCanvas.height > 1)) {
            prevPage.scratchChunkCanvas.width = 1;
            prevPage.scratchChunkCanvas.height = 1;
            delete prevPage.scratchChunkCanvas.dataset.gpuPrimed;
          }
        }
      };
      if (isElectron()) {
        window.setTimeout(() => {
          if (!pointerHandler.isPointerDown) teardownPrev();
        }, 0);
      } else {
        teardownPrev();
      }
    }
    const p = this._renderedPages.get(pageIndex);
    const layout = viewportManager.getLayout(pageIndex);
    if (!p || !layout) return;

    const rot = store.pageRotations[pageIndex] || 0;
    if (pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot)) {
      const sc = p.scratchChunkCanvas;
      const chunkReady = Boolean(
        sc &&
        isScratchChunkReusable({
          displayBlock: sc.style.display === 'block',
          pixelWidth: sc.width,
          pixelHeight: sc.height,
          baseZoom: parseFloat(sc.dataset.baseZoom || '0'),
          currentZoom: store.zoom,
          coversViewport: this.doesChunkCoverViewport(sc, p.container, layout, 8)
        })
      );
      if (chunkReady) {
        return;
      }

      // Fast path: if `annotChunkCanvas` already covers the viewport, clone its
      // geometry onto `scratchChunkCanvas` without repainting annotations or PDF.
      if (
        p.annotChunkCanvas &&
        sc &&
        p.annotChunkCanvas.style.display === 'block' &&
        p.annotChunkCanvas.width > 1 &&
        Math.abs(parseFloat(p.annotChunkCanvas.dataset.baseZoom || '0') - store.zoom) <= 0.0005 &&
        this.doesChunkCoverViewport(p.annotChunkCanvas, p.container, layout, 8)
      ) {
        this.syncScratchChunkFromAnnotChunk(p.annotChunkCanvas, sc);
        return;
      }

      const chunkRect = this.computePageViewportChunkRect(p.container, layout);
      if (chunkRect && sc) {
        this.prepareColdScratchChunk(sc, chunkRect);
        return;
      }
    }

    if (p.scratchChunkCanvas && p.scratchChunkCanvas.style.display !== 'none') {
      p.scratchChunkCanvas.style.display = 'none';
      p.scratchChunkCanvas.width = 1;
      p.scratchChunkCanvas.height = 1;
      delete p.scratchChunkCanvas.dataset.gpuPrimed;
    }
    const dpr = resolveInteractiveCanvasDpr(layout.width, layout.height);
    const w = Math.max(1, Math.round(layout.width * dpr));
    const h = Math.max(1, Math.round(layout.height * dpr));
    if (p.scratchCanvas.width !== w || p.scratchCanvas.height !== h) {
      p.scratchCanvas.width = w;
      p.scratchCanvas.height = h;
      delete p.scratchCanvas.dataset.gpuPrimed;
      if (isElectron()) {
        this.primeScratchCanvasSurface(p.scratchCanvas);
      }
    }
    if (p.scratchCanvas.dataset.offsetX) delete p.scratchCanvas.dataset.offsetX;
    if (p.scratchCanvas.dataset.offsetY) delete p.scratchCanvas.dataset.offsetY;
  }

  /**
   * Keeps the active page's scratchpad pooled between consecutive strokes so
   * WebKitGTK never pays per-stroke Cairo surface allocation lag, and collapses
   * scratchpads on inactive pages.
   */
  private releasePageScratchpad(pageIndex: number): void {
    if (this._deferredChunkRefresh && !pointerHandler.isPointerDown) {
      this.scheduleChunkUpdate();
    }
    if (pageIndex === this._warmScratchPageIndex || pointerHandler.isPolygonActiveOnPage(pageIndex)) return;
    const p = this._renderedPages.get(pageIndex);
    if (!p) return;
    if (p.scratchCanvas.width !== 1 || p.scratchCanvas.height !== 1) {
      p.scratchCanvas.width = 1;
      p.scratchCanvas.height = 1;
      delete p.scratchCanvas.dataset.gpuPrimed;
    }
    if (p.scratchChunkCanvas && (p.scratchChunkCanvas.width !== 1 || p.scratchChunkCanvas.height !== 1)) {
      p.scratchChunkCanvas.width = 1;
      p.scratchChunkCanvas.height = 1;
      delete p.scratchChunkCanvas.dataset.gpuPrimed;
    }
  }

  private repaintAnnotationChunk(
    pageIndex: number,
    p: {
      hlCanvas: HTMLCanvasElement;
      hlChunkCanvas?: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotChunkCanvas?: HTMLCanvasElement;
    },
    dirtyPageBox?: { x: number; y: number; width: number; height: number } | null
  ): void {
    const chunk = p.annotChunkCanvas;
    if (!chunk || chunk.style.display !== 'block' || chunk.width <= 1 || chunk.height <= 1) return;
    const baseW = parseFloat(chunk.dataset.baseWidth || '') || parseFloat(chunk.style.width) || chunk.width;
    const baseZoom = parseFloat(chunk.dataset.baseZoom || '') || store.zoom;
    const dpr = baseW > 0 ? chunk.width / baseW : 1;
    const scale = baseZoom * dpr;
    const ox = parseFloat(chunk.dataset.offsetX || '0');
    const oy = parseFloat(chunk.dataset.offsetY || '0');

    const ctx = getAnalyticalAA2DContext(chunk);
    if (!ctx) return;

    const dragIds = pointerHandler.getSelectDragExcludedIds(pageIndex);
    const layout = viewportManager.getLayout(pageIndex);
    const fullW = layout ? Math.round((layout.width / Math.max(store.zoom, 0.0001)) * scale) : chunk.width;
    const fullH = layout ? Math.round((layout.height / Math.max(store.zoom, 0.0001)) * scale) : chunk.height;

    const hlChunk = p.hlChunkCanvas;
    const needsHl = this.pageNeedsHighlighterCanvas(pageIndex);
    const hlCtx = hlChunk && needsHl && hlChunk.style.display === 'block' && hlChunk.width > 1 && hlChunk.height > 1
      ? getAnalyticalAA2DContext(hlChunk)
      : null;
    if (hlChunk && !needsHl && (hlChunk.width > 0 || hlChunk.height > 0)) {
      hlChunk.width = 0;
      hlChunk.height = 0;
      delete hlChunk.dataset.hlKey;
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    if (dirtyPageBox && (store.selectedAnnotationIds.size === 0 || (isElectron() && Boolean(dragIds && dragIds.size > 0)))) {
      const dx = Math.max(0, Math.floor(dirtyPageBox.x * scale - ox * dpr) - 6);
      const dy = Math.max(0, Math.floor(dirtyPageBox.y * scale - oy * dpr) - 6);
      const dr = Math.min(chunk.width, Math.ceil((dirtyPageBox.x + dirtyPageBox.width) * scale - ox * dpr) + 6);
      const db = Math.min(chunk.height, Math.ceil((dirtyPageBox.y + dirtyPageBox.height) * scale - oy * dpr) + 6);
      const dw = dr - dx;
      const dh = db - dy;
      if (dw <= 0 || dh <= 0) {
        ctx.restore();
        return;
      }
      ctx.beginPath();
      ctx.rect(dx, dy, dw, dh);
      ctx.clip();
      ctx.clearRect(dx, dy, dw, dh);
      ctx.translate(-ox * dpr, -oy * dpr);
      annotationEngine.renderBackgroundPattern(
        ctx,
        fullW,
        fullH,
        notebookController.isNotebook() ? 'none' : store.appSettings.backgroundPattern,
        scale
      );
      annotationEngine.renderAnnotationsToCanvas(ctx, pageIndex, scale, dragIds, dirtyPageBox, 'non-highlighter');
      ctx.restore();

      if (hlCtx && hlChunk) {
        hlCtx.save();
        hlCtx.setTransform(1, 0, 0, 1, 0, 0);
        hlCtx.beginPath();
        hlCtx.rect(dx, dy, dw, dh);
        hlCtx.clip();
        hlCtx.clearRect(dx, dy, dw, dh);
        hlCtx.translate(-ox * dpr, -oy * dpr);
        annotationEngine.renderAnnotationsToCanvas(hlCtx, pageIndex, scale, dragIds, dirtyPageBox, 'highlighter-only');
        hlCtx.restore();
      }
      return;
    }

    ctx.clearRect(0, 0, chunk.width, chunk.height);
    // Commit a 1x1 imperceptible pixel so Blink/Skia's deferred Canvas2D swapchain
    // never discards an empty full-canvas clearRect and recycles a stale ghost frame.
    ctx.fillStyle = 'rgba(0, 0, 0, 0.004)';
    ctx.fillRect(0, 0, 1, 1);

    ctx.translate(-ox * dpr, -oy * dpr);

    annotationEngine.renderBackgroundPattern(
      ctx,
      fullW,
      fullH,
      notebookController.isNotebook() ? 'none' : store.appSettings.backgroundPattern,
      scale
    );

    const baseH = parseFloat(chunk.dataset.baseHeight || '') || parseFloat(chunk.style.height) || chunk.height;
    const chunkCullBox = baseZoom > 0 && baseW > 0 && baseH > 0
      ? {
          x: ox / baseZoom - 32,
          y: oy / baseZoom - 32,
          width: baseW / baseZoom + 64,
          height: baseH / baseZoom + 64
        }
      : null;

    annotationEngine.renderAnnotationsToCanvas(ctx, pageIndex, scale, dragIds, chunkCullBox, 'non-highlighter');

    if (hlCtx && hlChunk) {
      hlCtx.save();
      hlCtx.setTransform(1, 0, 0, 1, 0, 0);
      hlCtx.clearRect(0, 0, hlChunk.width, hlChunk.height);
      hlCtx.translate(-ox * dpr, -oy * dpr);
      annotationEngine.renderAnnotationsToCanvas(hlCtx, pageIndex, scale, dragIds, chunkCullBox, 'highlighter-only');
      hlCtx.restore();
    }

    // During a lifted drag, the scratchpad canvas paints the dragged items & selection handles on top.
    if (!dragIds || dragIds.size === 0) {
      const doc = store.activeDocument;
      if (doc) {
        const pageAnns = doc.annotations[pageIndex] || [];
        const selected = pageAnns.filter(a => store.selectedAnnotationIds.has(a.id));
        if (selected.length > 0) {
          selectionManager.render(ctx, selected, scale, store.zoom);
        }
      }
    }

    ctx.restore();
    if (!pointerHandler.isPointerDown) {
      this.updateCoveredLinksOnPage(pageIndex);
    }
  }

  /** Applies Settings → default zoom for brand-new documents. */
  private applyDefaultZoomMode(): void {
    const mode = store.appSettings.defaultZoomMode;
    if (mode === 'fitWidth') viewportManager.fitToWidth();
    else if (mode === 'fitPage') viewportManager.fitToPage();
    else if (mode === '100%') store.setZoom(1.0);
    else if (mode === '125%') store.setZoom(1.25);
    else if (mode === '150%') store.setZoom(1.5);
    // 'lastUsed' keeps the current global zoom.
  }

  /**
   * Immediate focal-anchored zoom step (double-click): keeps the clicked point
   * stable via scroll compensation. Single store commit → single layout pass.
   */
  private zoomAtPoint(factor: number, client: { x: number; y: number }): void {
    if (!store.activeDocument) return;
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.commitZoomPreview();
    if (pointerHandler.isPointerDown || this._handPan) return;
    const rect = this._scrollContainer.getBoundingClientRect();
    viewportManager.zoomByFactor(factor, { x: client.x - rect.left, y: client.y - rect.top });
  }

  private setupZoomAndNavigation() {
    // Wheel zoom: Ctrl + Wheel (or trackpad pinch to zoom). Feeds the lag-free
    // preview; the real zoom commits once the gesture pauses.
    const processDocumentWheel = (e: WheelEvent): boolean => {
      this._previewJob?.abort();
      // A missed touch release can leave a stale pan anchored at page one.
      // A new wheel sequence owns the viewport from its current offset.
      if (this._handPan?.isTouchPan) {
        this.cancelTouchPanRaf();
        this.endHandPan(false);
        gestureEngine.reset();
      }
      this.cancelTouchKineticScroll();
      if (e.ctrlKey || e.metaKey) {
        this._singlePageEdgeScroller.reset();
        const factor = computeWheelZoomFactor(e.deltaY, e.deltaMode);
        this.previewZoomBy(factor, { x: e.clientX, y: e.clientY });
        return true;
      }
      if (this._isZoomGestureActive) {
        this.commitZoomPreview();
      }
      pdfEngine.noteUserScrolling(140);
      if (store.zoom > 2.2) {
        pdfEngine.deferDisplayRendering();
      }
      if (this._scratchPrewarmTimer !== null) {
        window.clearTimeout(this._scratchPrewarmTimer);
        this._scratchPrewarmTimer = null;
      }
      const doc = store.activeDocument;
      if (
        store.viewMode === 'single' &&
        doc &&
        !store.isDocSwitching &&
        !pointerHandler.isPointerDown &&
        !this._handPan &&
        !this._isZoomGestureActive
      ) {
        const targetEl = e.target instanceof Element ? e.target : null;
        if (targetEl?.closest('.modal-overlay, .sticky-note-editor, .inline-text-editor, textarea, select')) {
          return false;
        }
        const decision = this._singlePageEdgeScroller.evaluateWheel({
          now: performance.now(),
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          deltaMode: e.deltaMode,
          scrollTop: this._scrollContainer.scrollTop,
          scrollHeight: this._scrollContainer.scrollHeight,
          clientHeight: this._scrollContainer.clientHeight,
          activePageIndex: store.activePageIndex,
          pageCount: doc.pageCount
        });
        if (decision.action === 'swallow') return true;
        if (decision.action === 'flip' && typeof decision.targetPage === 'number') {
          window.dispatchEvent(new CustomEvent('veditor:cancel-kinetic-scroll'));
          viewportManager.scrollToPage(decision.targetPage, {
            behavior: 'auto',
            scrollToBottom: decision.direction === -1
          });
          return true;
        }
      }
      return false;
    };
    const handleDocumentWheel = (e: WheelEvent) => {
      if (processDocumentWheel(e)) e.preventDefault();
    };
    this._scrollContainer.addEventListener('wheel', handleDocumentWheel, { passive: false });

    // A tablet can send wheel input to the window after focus changes. The
    // page root never scrolls, so this fallback doesn't need to block native
    // scrolling in unrelated descendants (especially the thumbnail sidebar).
    const forwardWheel = (e: WheelEvent) => {
      if (!store.activeDocument || store.isDocSwitching || store.settingsModalOpen ||
          e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
          !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (document.querySelector('.modal-overlay,.latex-modal-backdrop')) return;
      if (e.currentTarget !== window && e.cancelable) e.preventDefault();
      if (processDocumentWheel(e)) return;
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? this._scrollContainer.clientHeight : 1;
      this._scrollContainer.scrollBy({ top: e.deltaY * unit, behavior: 'instant' });
    };
    window.addEventListener('wheel', e => {
      const target = e.target;
      if (target === window || target === document || target === document.body || target === document.documentElement) {
        forwardWheel(e);
      }
    }, { passive: true });
    document.getElementById('app-viewport-container')?.addEventListener('wheel', e => {
      const target = e.target;
      if (!(target instanceof Element) || !e.cancelable ||
          (target !== e.currentTarget && !target.closest('#app-view-controls,#app-history-controls')) ||
          target.closest('input,textarea,select,[contenteditable],.context-menu,.modal-overlay')) return;
      forwardWheel(e);
    }, { passive: false });
    document.getElementById('app-floating-toolbar')?.addEventListener('wheel', (event) => {
      if (store.activeDocument && !store.isDocSwitching) {
        routeToolbarWheel(event, this._scrollContainer, handleDocumentWheel);
      }
    }, { passive: false });

    // Instant finger-lift commit for WebKitGTK trackpad pinch gestures
    this._scrollContainer.addEventListener('gestureend', () => {
      if (this._isZoomGestureActive) {
        this.commitZoomPreview();
      }
    });

    // Instant commit when releasing Ctrl/Meta after a Ctrl+Wheel zoom gesture
    window.addEventListener('keyup', (e) => {
      // A quick release can precede the first preview frame.
      if ((e.key === 'Control' || e.key === 'Meta') && (this._isZoomGestureActive || this._zoomCommitTimer !== null)) {
        this.commitZoomPreview();
      }
    });

    // Surface / Tablet Touch Gesture Coordinator (capture phase on scroll container):
    // Handles 2-finger pinch-to-zoom & 2-finger pan seamlessly even when fingers span
    // across two pages or the grey margin, plus rejects accidental palm touches before
    // they can draw or pan, and cleans up tracked touch pointers on window pointerup.
    const isInteractiveTouchTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(
        el.closest(
          'button, input, textarea, select, option, label, summary, a, [role="button"], [contenteditable="true"], .modal-overlay, .floating-toolbar, .floating-view-controls, .floating-history-controls, .floating-props-bar, .app-sidebar, .side-panel, .app-properties-panel, .inline-text-editor, .sticky-note-editor, .sticky-note-popup, .pdf-form-field, .pdf-link-hotspot, .context-menu, .empty-state-view, #jump-back-pill'
        )
      );
    };

    const isOnScrollContainerScrollbar = (e: PointerEvent): boolean => {
      if (e.target !== this._scrollContainer) return false;
      const rect = this._scrollContainer.getBoundingClientRect();
      return (
        e.clientX >= rect.left + this._scrollContainer.clientWidth ||
        e.clientY >= rect.top + this._scrollContainer.clientHeight
      );
    };

    this._scrollContainer.addEventListener('pointerdown', (e) => {
      if (!store.activeDocument) return;
      if (e.pointerType === 'pen' || e.pointerType === 'eraser') {
        if (store.toolSettings.palmRejectionEnabled) {
          palmRejection.registerPointer(e);
        }
        // Pen priority: a pressed stylus wins over any touch contact that
        // landed first (resting palm/fingers may already be panning or even
        // drawing). Revert any brief pre-pen wrist-settle pan jitter, latch
        // those touch ids as palms for their whole lifetime, cancel any
        // touch-driven stroke, and drop touch pan/gesture cleanly.
        const penPressed =
          e.button === 0 || e.button === 5 || (e.buttons & 1) !== 0 || (e.buttons & 32) !== 0;
        if (this._handPan?.isTouchPan) {
          this.revertPrePenTouchPanIfJitter(performance.now());
          if (store.toolSettings.palmRejectionEnabled) {
            palmRejection.rejectTouchIds([this._handPan.pointerId]);
          }
          this.endHandPan(false);
        }
        if (penPressed) {
          if (store.toolSettings.palmRejectionEnabled) {
            palmRejection.rejectTouchIds(gestureEngine.getTouchIds());
          }
          if (pointerHandler.activePointerType === 'touch') {
            pointerHandler.cancelActiveStroke();
            this.repaintAllRenderedAnnotations();
          }
        }
        if (gestureEngine.activeTouchCount > 0) {
          gestureEngine.reset();
        }
        return;
      }
      if (e.pointerType !== 'touch') return;
      this.cancelTouchKineticScroll();
      if (isInteractiveTouchTarget(e.target) || isOnScrollContainerScrollbar(e)) return;

      if (this._postPinchIgnoredTouchIds.has(e.pointerId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const palmRejected =
        store.toolSettings.palmRejectionEnabled &&
        !gestureEngine.isGestureActive &&
        palmRejection.registerPointer(e);

      if (palmRejected) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const gestureStarted = gestureEngine.handlePointerDown(e);
      if (gestureStarted || gestureEngine.isGestureActive) {
        const activePage = pointerHandler.activePageIndex;
        const hadLiftedDrag = activePage >= 0 && Boolean(pointerHandler.getSelectDragExcludedIds(activePage));
        pointerHandler.cancelActiveStroke();
        if (hadLiftedDrag) this.repaintAllRenderedAnnotations();
        this.endHandPan(false);
        this.hideFloatingToolCursor();
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // If the user starts a 1-finger drag directly on the grey margin/gutter outside a page canvas,
      // allow smooth touch panning there too.
      const targetEl = e.target as HTMLElement | null;
      const onCanvas = Boolean(targetEl?.classList?.contains('scratchpad-canvas'));
      if (!onCanvas && store.toolSettings.touchPanEnabled !== false) {
        this.commitZoomPreview();
        e.preventDefault();
        try {
          this._scrollContainer.setPointerCapture(e.pointerId);
        } catch (_) {}
        const now = performance.now();
        this._handPan = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          scrollL: this._scrollContainer.scrollLeft,
          scrollT: this._scrollContainer.scrollTop,
          canvas: this._scrollContainer,
          isTouchPan: true,
          moved: false,
          startedAt: now,
          lastX: e.clientX,
          lastY: e.clientY,
          lastMoveAt: now,
          vx: 0,
          vy: 0
        };
      }
    }, { capture: true });

    // Feed every stylus move (hover + pressed) into palm rejection so the
    // hover/activity windows stay live, and clear any brief pre-pen palm pan.
    this._scrollContainer.addEventListener('pointermove', (e) => {
      if (
        (e.pointerType === 'pen' || e.pointerType === 'eraser') &&
        store.toolSettings.palmRejectionEnabled &&
        store.activeDocument
      ) {
        palmRejection.registerPointer(e);
        if (this._handPan?.isTouchPan) {
          this.revertPrePenTouchPanIfJitter(performance.now());
          palmRejection.rejectTouchIds([this._handPan.pointerId]);
          this.endHandPan(false);
        }
      }
    }, { capture: true });

    // Window-level capture for 2-finger pinch/pan moves so fingers drifting over
    // toolbars or viewport edges never drop a mid-gesture move.
    window.addEventListener('pointermove', (e) => {
      if (!store.activeDocument || e.pointerType !== 'touch') return;
      if (store.toolSettings.palmRejectionEnabled && palmRejection.isTouchRejected(e.pointerId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (this._postPinchIgnoredTouchIds.has(e.pointerId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (gestureEngine.hasTouch(e.pointerId) && (gestureEngine.isGestureActive || gestureEngine.activeTouchCount >= 2)) {
        this.hideFloatingToolCursor();
        const consumed = gestureEngine.handlePointerMove(e, this.gestureCallbacks());
        if (consumed || gestureEngine.isGestureActive) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    }, { capture: true });

    this._scrollContainer.addEventListener('pointermove', (e) => {
      if (!store.activeDocument || e.pointerType !== 'touch') return;
      if (this._handPan && this._handPan.isTouchPan && e.pointerId === this._handPan.pointerId && this._handPan.canvas === this._scrollContainer) {
        e.preventDefault();
        this.applyHandPanMove(e.clientX, e.clientY, e.pointerId);
      }
    }, { capture: true });

    const handleGlobalTouchEnd = (e: PointerEvent) => {
      if (e.pointerType === 'pen' || e.pointerType === 'eraser') {
        if (store.toolSettings.palmRejectionEnabled) {
          palmRejection.registerPointer(e);
        }
        return;
      }
      if (e.pointerType !== 'touch') return;
      if (store.toolSettings.palmRejectionEnabled) {
        palmRejection.registerPointer(e);
      }
      if (this._postPinchIgnoredTouchIds.delete(e.pointerId)) {
        gestureEngine.handlePointerUp(e);
        return;
      }
      const wasTracked = gestureEngine.hasTouch(e.pointerId);
      const wasGesture = gestureEngine.isGestureActive;
      if (wasTracked) {
        gestureEngine.handlePointerUp(e);
        if (wasGesture) {
          if (!gestureEngine.isGestureActive) {
            for (const remainingId of gestureEngine.getTouchIds()) {
              this._postPinchIgnoredTouchIds.add(remainingId);
            }
            this.commitZoomPreview();
          }
          if (this._handPan && this._handPan.isTouchPan && e.pointerId === this._handPan.pointerId) {
            this.endHandPan(false);
          }
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (this._handPan && this._handPan.isTouchPan && e.pointerId === this._handPan.pointerId) {
        if (
          this._handPan.canvas === this._scrollContainer ||
          e.type === 'pointercancel' ||
          !this._handPan.canvas.isConnected ||
          e.target !== this._handPan.canvas
        ) {
          this.endHandPan(e.type === 'pointerup');
        }
      }
    };
    window.addEventListener('pointerup', handleGlobalTouchEnd, { capture: true });
    window.addEventListener('pointercancel', handleGlobalTouchEnd, { capture: true });
    window.addEventListener('veditor:cancel-kinetic-scroll', () => {
      this.cancelTouchKineticScroll();
    });

    // Refresh High-DPI Viewport Chunk when panning/scrolling at high zoom:
    // deadzone hysteresis avoids reallocating or repainting chunks while the
    // visible screen stays inside the padded chunk window, and fast-scroll
    // detection pauses heavy canvas allocations so lightweight placeholder
    // pages glide by smoothly with zero black GPU tile flashes.
    this._scrollContainer.addEventListener('scroll', () => {
      this._previewJob?.abort();
      if (this._scratchPrewarmTimer !== null) {
        window.clearTimeout(this._scratchPrewarmTimer);
        this._scratchPrewarmTimer = null;
      }
      if (!this._isZoomGestureActive && store.activeDocument) {
        this._isScrollingActive = true;
        if (this._scrollIdleTimer !== null) {
          window.clearTimeout(this._scrollIdleTimer);
        }
        // A slow frame can let the timeout expire before the next queued
        // scroll event. Let the browser dispatch it before mounting canvases.
        const idleTimer = window.setTimeout(() => {
          window.requestAnimationFrame(() => {
            if (this._scrollIdleTimer !== idleTimer) return;
            this._scrollIdleTimer = null;
            this._isScrollingActive = false;
            this._fastScrollStreak = 0;
            this._slowScrollStreak = 0;
            this._isFastScrolling = false;
            if (this._scrollContainer.dataset.kineticScrolling === '1') return;
            if (store.activeDocument && !store.isDocSwitching && !this._isZoomGestureActive) {
              viewportManager.handleScroll(true);
            }
          });
        }, 85);
        this._scrollIdleTimer = idleTimer;

        const st = this._scrollContainer.scrollTop;
        const dy = st - this._lastScrollTop;
        const reversed = dy !== 0 && Math.sign(dy) !== this._scrollDirection;
        if (dy) this._scrollDirection = Math.sign(dy);
        this._lastScrollTop = st;
        if (isElectron() && this._scrollContainer.dataset.kineticScrolling === '1') {
          this._isFastScrolling = true;
          if (!store.isDocSwitching && !store.isZoomAdjusting) {
            const center = viewportManager.findCenterPageForScroll(
              st, this._scrollContainer.clientHeight
            );
            if (center !== this._kineticPreviewCenter || reversed) {
              this._kineticPreviewCenter = center;
              this.syncPlaceholderShells(center);
              this.showScrollPreviews([center + this._scrollDirection, center - this._scrollDirection], center);
            }
          }
          this.syncAnnotationFallbackDuringFastScroll();
          return;
        }

        const now = performance.now();
        const sl = this._scrollContainer.scrollLeft;
        const dt = Math.max(1, now - this._lastScrollTime);
        const dist = Math.abs(dy) + Math.abs(sl - this._lastScrollLeft);
        this._lastScrollLeft = sl;
        this._lastScrollTime = now;

        // Ignore focal-anchored programmatic scroll jumps triggered by zoom itself
        if (viewportManager.isProgrammaticScroll()) {
          if (!pdfEngine.isCurrentDocHeavy) this.updateVisiblePageChunks(false, false);
          this.scheduleChunkUpdate(50);
          return;
        }

        pdfEngine.noteUserScrolling(140);

        // Fast/kinetic scroll detection: defer heavy canvas mounts, GPU teardowns,
        // and PDF.js renders only during genuine fast flings or kinetic coasting
        // (never on single mouse-wheel ticks or reading-speed scrolls), while
        // keeping already-painted base annotations visible with 0ms fallback.
        const isKineticCoast = this._scrollContainer.dataset.kineticScrolling === '1';
        const scrollClass = classifyScrollFastMode({
          distPx: dist,
          dtMs: dt,
          isKineticCoast,
          fastStreak: this._fastScrollStreak
        });
        this._fastScrollStreak = scrollClass.nextFastStreak;
        const speed = dist / dt;
        if (scrollClass.isFast) {
          this._lastFastScrollTime = now;
          if (!this._isFastScrolling || reversed) viewportManager.invalidateVisiblePages();
          this._slowScrollStreak = 0;
          this._isFastScrolling = true;
          this.syncAnnotationFallbackDuringFastScroll();
        } else if (this._isFastScrolling) {
          // Resume sharp pages as a fling slows to reading speed, even when
          // a trackpad keeps sending events and never reaches the idle timer.
          const canExitFast = now - this._lastFastScrollTime >= 65 && dist <= 24 && speed <= 1.35;
          this._slowScrollStreak = canExitFast ? this._slowScrollStreak + 1 : 0;
          if (this._slowScrollStreak >= 2) {
            this._isFastScrolling = false;
            this._slowScrollStreak = 0;
            viewportManager.invalidateVisiblePages();
            this.scheduleChunkUpdate(120);
          } else {
            this.syncAnnotationFallbackDuringFastScroll();
          }
        } else {
          this._slowScrollStreak = 0;
          if (store.zoom > 1.35) {
            this.syncAnnotationFallbackDuringFastScroll();
          }
          this.scheduleChunkUpdate(120);
        }
      }
    }, { passive: true });

    if (isElectron()) {
      this._scrollContainer.addEventListener('veditor:kinetic-scroll-end', () => {
        this._isFastScrolling = false;
        this._fastScrollStreak = 0;
        this._slowScrollStreak = 0;
        if (store.activeDocument && !store.isDocSwitching && !this._isZoomGestureActive) {
          window.requestAnimationFrame(() => {
            if (
              this._scrollContainer.dataset.kineticScrolling === '1' ||
              this._isFastScrolling ||
              !store.activeDocument ||
              store.isDocSwitching ||
              this._isZoomGestureActive
            ) {
              return;
            }
            viewportManager.handleScroll(true);
            this.scheduleChunkUpdate(60);
            this.scheduleScratchpadPrewarm(store.activePageIndex, 200);
          });
        }
      });
    }

    // Keyboard shortcuts for zoom
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          viewportManager.zoomByFactor(1.2);
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          viewportManager.zoomByFactor(1 / 1.2);
        } else if (e.key === '0') {
          e.preventDefault();
          viewportManager.fitToWidth();
        }
      }
    });

    // Window & Viewport resize
    window.addEventListener('resize', () => {
      viewportManager.updateLayout(true);
    });

    if (typeof ResizeObserver !== 'undefined' && this._scrollContainer) {
      let resizeRafId: number | null = null;
      let lastObservedWidth = 0;
      let lastObservedHeight = 0;
      const resizeObserver = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (rect) {
          const w = Math.round(rect.width);
          const h = Math.round(rect.height);
          if (w === lastObservedWidth && h === lastObservedHeight) return;
          lastObservedWidth = w;
          lastObservedHeight = h;
        }
        if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = null;
          viewportManager.updateLayout(false);
        });
      });
      resizeObserver.observe(this._scrollContainer);
    }
  }

  /**
   * Virtualization: Mounts and renders visible + preload buffer pages into the scroll container.
   * On-screen pages are rendered first with immediate priority, followed by preload buffer pages
   * (`store.appSettings.maxRenderBufferPages`: 1, 3, or 5 pages ahead/behind) so scrolling never
   * reveals a blank white page.
   */
  private async renderVisiblePages(visibleIndices: number[]) {
    if (this._scrollMountRafId !== null) {
      window.cancelAnimationFrame(this._scrollMountRafId);
      this._scrollMountRafId = null;
    }
    // During a tab-switch rebuild the layout is torn down; mounting now would
    // place old-doc pages at new-doc tops. The post-switch updateLayout does
    // the one true mount pass. Same for focal-anchored zoom steps.
    if (store.isDocSwitching || store.isZoomAdjusting) return;
    this._previewJob?.abort();
    const renderGen = ++this._visibleRenderGen;
    const doc = store.activeDocument;
    if (!doc) return;
    const docId = doc.id;

    // Guarantee pdfEngine's live proxy matches the active tab before rastering.
    // If an overlapping load or eviction desynchronized pdfEngine, re-activate
    // from cache synchronously or recover from doc.fileData without stranding white pages.
    if (pdfEngine.currentDocId !== docId) {
      const activated = pdfEngine.activateCachedDocument(docId);
      if (!activated) {
        if (!this._reloadingDocIds.has(docId)) {
          this._reloadingDocIds.add(docId);
          void (async () => {
            try {
              let bytesToLoad = doc.fileData;
              if ((!bytesToLoad || bytesToLoad.byteLength < 8) && doc.nativeFilePath) {
                const diskBytes = await nativeReadFile(doc.nativeFilePath);
                if (store.openDocuments.get(docId) !== doc) return;
                if (diskBytes && diskBytes.byteLength >= 8) {
                  doc.fileData = diskBytes;
                  bytesToLoad = diskBytes;
                }
              }
              if (bytesToLoad && bytesToLoad.byteLength >= 8) {
                await pdfEngine.loadFromBytes(bytesToLoad, docId);
              }
            } catch (err) {
              console.warn('Could not recover cached PDF session on tab switch:', err);
            } finally {
              this._reloadingDocIds.delete(docId);
              if (store.activeDocument?.id === docId && !store.isDocSwitching) {
                viewportManager.handleScroll(true);
              }
            }
          })();
        }
        return;
      }
    }

    const onScreenSet = viewportManager.getOnScreenPages();
    if (pdfEngine.isCurrentDocHeavy && onScreenSet.size) {
      // Keep at most one adjacent page on each side. Decoding a distant
      // scan can evict the current page from the three-page PDF.js cache.
      visibleIndices = visibleIndices.filter(i =>
        onScreenSet.has(i) || onScreenSet.has(i - 1) || onScreenSet.has(i + 1));
    }

    // Keep lightweight zero-VRAM placeholder shells mounted and positioned
    // ahead of the viewport so fast scrolls always glide over designed pages.
    this.syncPlaceholderShells(visibleIndices[0] ?? store.activePageIndex);

    // PIPE_4: Cancel in-flight render tasks for pages outside the visible + preload window
    pdfEngine.cancelOutdatedRenderTasks(new Set(visibleIndices));

    // Keep full-size backing stores off the fling path.
    if (this._isFastScrolling || this._scrollContainer.dataset.kineticScrolling === '1') {
      this.showScrollPreviews(visibleIndices.filter(i => onScreenSet.has(i)), visibleIndices[0] ?? store.activePageIndex);
      return;
    }
    this.stopMotionPreviews();
    this.clearScrollPreviews(onScreenSet);
    for (const index of onScreenSet) {
      if (!pdfEngine.hasFullResBitmap(index, store.pageRotations[index] || 0)) this.paintScrollPreview(index);
    }

    // PIPE_3: VRAM Pool Guard - Retain pages within the preload window + 1 warm margin.
    // Evicted pages downgrade cleanly back to their lightweight placeholder shell
    // (0 canvases, 0 VRAM) instead of removing the page container from the DOM.
    // During active scrolling, defer canvas teardowns until scroll settles unless
    // the rendered pool grows significantly beyond the target window.
    const bufferPages = pdfEngine.isCurrentDocHeavy ? 1 : Math.max(1, Math.min(8, store.appSettings.maxRenderBufferPages || 3));
    const maxKeepDistance = store.zoom > 2.4 ? 1 : Math.max(1, Math.min(3, Math.ceil(bufferPages / 2)));
    const shouldDeferEviction =
      this._isScrollingActive && this._renderedPages.size <= (pdfEngine.isCurrentDocHeavy ? onScreenSet.size + 3 : bufferPages * 2 + 8);
    if (!shouldDeferEviction) {
      for (const [pageIndex, p] of this._renderedPages) {
        if (store.activeDocument?.id !== docId || store.isDocSwitching) return;
        let minDistance = Infinity;
        for (const v of visibleIndices) {
          const d = Math.abs(pageIndex - v);
          if (d < minDistance) minDistance = d;
        }

        if (minDistance > maxKeepDistance && p.scratchCanvas !== this._handPan?.canvas &&
            !(pointerHandler.isPointerDown && pageIndex === store.activePageIndex)) {
          pdfEngine.cancelPageRender(pageIndex);
          // Explicitly collapse backing stores to 0x0 to release VRAM buffers immediately
          p.pdfCanvas.width = 0; p.pdfCanvas.height = 0;
          if (p.chunkCanvas) {
            p.chunkCanvas.width = 0; p.chunkCanvas.height = 0;
          }
          p.hlCanvas.width = 0; p.hlCanvas.height = 0;
          if (p.hlChunkCanvas) {
            p.hlChunkCanvas.width = 0; p.hlChunkCanvas.height = 0;
          }
          p.annotCanvas.width = 0; p.annotCanvas.height = 0;
          if (p.annotChunkCanvas) {
            p.annotChunkCanvas.width = 0; p.annotChunkCanvas.height = 0;
          }
          p.scratchCanvas.width = 0; p.scratchCanvas.height = 0;
          if (p.scratchChunkCanvas) {
            p.scratchChunkCanvas.width = 0; p.scratchChunkCanvas.height = 0;
          }

          // Strip canvas/link layers and revert container to its placeholder shell
          p.container.classList.remove('is-page-rendered');
          for (const el of [p.pdfCanvas, p.chunkCanvas, p.hlCanvas, p.hlChunkCanvas, p.annotCanvas, p.annotChunkCanvas, p.scratchCanvas, p.scratchChunkCanvas, p.linkLayer]) {
            if (el && el.parentNode === p.container) {
              p.container.removeChild(el);
            }
          }
          if (!this._pageShells.has(pageIndex) && p.container.parentNode === this._pagesWrapper) {
            this._pagesWrapper.removeChild(p.container);
          }
          this._renderedPages.delete(pageIndex);
        }
      }
    }

    const docStillCurrent = () => store.activeDocument?.id === docId && !store.isDocSwitching;
    const visibleSet = new Set(visibleIndices);
    let minOnScreenIdx = Infinity;
    let maxOnScreenIdx = -Infinity;
    for (const idx of onScreenSet) {
      if (idx < minOnScreenIdx) minOnScreenIdx = idx;
      if (idx > maxOnScreenIdx) maxOnScreenIdx = idx;
    }

    if (!this._isScrollingActive && !this._isZoomGestureActive) {
      this.warmNearbyPages(docId, minOnScreenIdx, maxOnScreenIdx, doc.pageCount);
    }

    // 2. Mount: upgrade placeholder shells for visible + preload pages with canvas stacks.
    // While actively slow-scrolling, stagger to at most 1 brand-new page per frame so
    // the main thread never stalls mid-scroll, continuing on the next rAF if more remain.
    let mountedAnyPage = false;
    let mountedNewCount = 0;
    let hasMoreOnScreenToMount = false;
    for (const pageIndex of visibleIndices) {
      if (!docStillCurrent()) return;
      if (!viewportManager.getLayout(pageIndex)) continue;

      let pageElements = this._renderedPages.get(pageIndex);
      // Stale container from a previous document (same index, different doc):
      // never reuse — remount so dataset guards + geometry stay correct.
      if (pageElements && pageElements.container.dataset.docId !== undefined && pageElements.container.dataset.docId !== docId) {
        pdfEngine.cancelPageRender(pageIndex);
        releasePageCanvases(pageElements);
        if (pageElements.container.parentNode === this._pagesWrapper) {
          this._pagesWrapper.removeChild(pageElements.container);
        }
        this._renderedPages.delete(pageIndex);
        this._pageShells.delete(pageIndex);
        pageElements = undefined;
      }

      if (!pageElements) {
        if (this._isScrollingActive && !onScreenSet.has(pageIndex)) {
          // While scrolling normally, still warm up immediately adjacent (±1)
          // pages whose PDF bitmap is already cached or that carry annotations
          // so entering the next loaded page never pops notes in late. Uncached
          // PDF.js worker renders remain deferred via `deferredTier2`.
          const isImmediateNeighbor =
            Number.isFinite(minOnScreenIdx) &&
            pageIndex >= minOnScreenIdx - 1 &&
            pageIndex <= maxOnScreenIdx + 1;
          const canWarmCheaply =
            isImmediateNeighbor &&
            (pdfEngine.hasCachedBitmap(pageIndex) ||
              this.pageNeedsAnnotationCanvas(pageIndex) ||
              this.pageNeedsHighlighterCanvas(pageIndex));
          if (!canWarmCheaply) {
            continue;
          }
        }
        if (this._isScrollingActive && mountedNewCount >= 1) {
          if (onScreenSet.has(pageIndex)) {
            hasMoreOnScreenToMount = true;
          }
          continue;
        }
        let container = this._pageShells.get(pageIndex);
        if (container && container.dataset.docId !== docId) {
          if (container.parentNode === this._pagesWrapper) {
            this._pagesWrapper.removeChild(container);
          }
          container = undefined;
        }
        if (!container) {
          container = this.createPlaceholderShell(pageIndex, docId);
          this._pagesWrapper.appendChild(container);
          this._pageShells.set(pageIndex, container);
        }

        const pdfCanvas = document.createElement('canvas');
        pdfCanvas.width = 0; pdfCanvas.height = 0;
        pdfCanvas.className = 'pdf-page-canvas';
        pdfCanvas.dataset.pageIndex = String(pageIndex);
        pdfCanvas.dataset.docId = docId;

        const chunkCanvas = document.createElement('canvas');
        chunkCanvas.width = 0; chunkCanvas.height = 0;
        chunkCanvas.className = 'pdf-page-canvas pdf-chunk-canvas';
        chunkCanvas.dataset.pageIndex = String(pageIndex);
        chunkCanvas.dataset.docId = docId;

        const hlCanvas = document.createElement('canvas');
        hlCanvas.width = 0; hlCanvas.height = 0;
        hlCanvas.className = 'annotation-canvas highlighter-canvas';

        const hlChunkCanvas = document.createElement('canvas');
        hlChunkCanvas.width = 0; hlChunkCanvas.height = 0;
        hlChunkCanvas.className = 'annotation-canvas hl-chunk-canvas';

        const annotCanvas = document.createElement('canvas');
        annotCanvas.width = 0; annotCanvas.height = 0;
        annotCanvas.className = 'annotation-canvas';

        const annotChunkCanvas = document.createElement('canvas');
        annotChunkCanvas.width = 0; annotChunkCanvas.height = 0;
        annotChunkCanvas.className = 'annotation-canvas annot-chunk-canvas';

        const scratchCanvas = document.createElement('canvas');
        scratchCanvas.width = 0; scratchCanvas.height = 0;
        scratchCanvas.className = 'scratchpad-canvas';
        scratchCanvas.style.cursor = drawingCursorValue(
          store.activeTool,
          store.toolSettings.drawingCursor || 'pen',
          store.zoom
        );

        const scratchChunkCanvas = document.createElement('canvas');
        scratchChunkCanvas.width = 0; scratchChunkCanvas.height = 0;
        scratchChunkCanvas.className = 'scratch-chunk-canvas';
        (scratchCanvas as HTMLCanvasElement & { _chunkCanvas?: HTMLCanvasElement })._chunkCanvas = scratchChunkCanvas;

        const linkLayer = document.createElement('div');
        linkLayer.className = 'pdf-link-layer';

        container.appendChild(pdfCanvas);
        container.appendChild(chunkCanvas);
        container.appendChild(hlCanvas);
        container.appendChild(hlChunkCanvas);
        container.appendChild(annotCanvas);
        container.appendChild(annotChunkCanvas);
        container.appendChild(scratchCanvas);
        container.appendChild(scratchChunkCanvas);
        container.appendChild(linkLayer);

        pageElements = {
          container,
          pdfCanvas,
          chunkCanvas,
          hlCanvas,
          hlChunkCanvas,
          annotCanvas,
          annotChunkCanvas,
          scratchCanvas,
          scratchChunkCanvas,
          linkLayer
        };
        this._renderedPages.set(pageIndex, pageElements);

        // Bind Pointer Events to scratchpad canvas
        this.bindPointerEvents(scratchCanvas, pageIndex);
        mountedAnyPage = true;
        mountedNewCount++;
      }
    }

    if (hasMoreOnScreenToMount && this._isScrollingActive && !this._isFastScrolling) {
      this._scrollMountRafId = window.requestAnimationFrame(() => {
        this._scrollMountRafId = null;
        if (
          !this._isFastScrolling &&
          !this._isZoomGestureActive &&
          this._scrollContainer.dataset.kineticScrolling !== '1' &&
          store.activeDocument?.id === docId &&
          !store.isDocSwitching
        ) {
          viewportManager.handleScroll(true);
        }
      });
    }

    // 3. Geometry pass over EVERY mounted page.
    for (const [pageIndex, p] of Array.from(this._renderedPages.entries())) {
      if (!docStillCurrent()) return;
      const layout = viewportManager.getLayout(pageIndex);
      if (!layout) {
        pdfEngine.cancelPageRender(pageIndex);
        releasePageCanvases(p);
        if (p.container.parentNode === this._pagesWrapper) {
          this._pagesWrapper.removeChild(p.container);
        }
        this._renderedPages.delete(pageIndex);
        this._pageShells.delete(pageIndex);
        continue;
      }
      this.applyPageGeometry(pageIndex, p, layout, docId);
    }
    if (
      mountedAnyPage &&
      (this._floatingCursorVisible ||
        shouldUseFloatingToolCursor(
          store.activeTool,
          store.toolSettings.drawingCursor || 'pen',
          isElectron(),
          store.zoom
        ))
    ) {
      this.syncFloatingToolCursorAppearance();
    }

    // While an interactive wheel/pinch zoom gesture is in flight, existing
    // canvas bitmaps are GPU-transformed with zero re-raster or canvas clearing;
    // commitZoomPreview() runs the crisp pass once settled.
    if (this._isZoomGestureActive) {
      return;
    }

    // Align ink in this pass so a zoom commit does not paint it twice.
    if (this._suppressChunkUpdateInRender) {
      if (this.shouldDeferZoomRaster()) this.updateVisiblePageChunks(false, true);
    } else if (this._isScrollingActive) {
      this.scheduleChunkUpdate(110);
    } else if (this._scrollPreviews.size) {
      // Prioritize the first full page after a fling. Avoid allocating
      // the high-DPI detail tile in the very same frame as the base raster.
      this.updateVisiblePageChunks(false, false);
      this.scheduleChunkUpdate(90);
    } else {
      this.updateVisiblePageChunks(true, false);
    }

    // 4a. Tier 1 Priority Render: Pages currently on-screen get 100% PDF.js worker
    // bandwidth before any off-screen preload pages start. During active scrolling,
    // limit concurrent uncached renders to 1 at a time and queue remaining on-screen
    // pages sequentially so the compositor stays at full frame rate.
    const onScreenRenderPromises: Promise<void>[] = [];
    const deferredOnScreen: number[] = [];
    const onScreenTextAndLinkPages: number[] = [];
    for (const pageIndex of visibleIndices) {
      if (!docStillCurrent()) return;
      if (!onScreenSet.has(pageIndex)) continue;
      const p = this._renderedPages.get(pageIndex);
      if (!p) continue;

      if (p.needsRaster) {
        const rot = store.pageRotations[pageIndex] || 0;
        const useChunk = pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot);
        // When zoomed into High-DPI chunk mode and a base bitmap is already cached,
        // skip the redundant low-res full-page raster so the PDF.js worker finishes
        // the crisp visible viewport chunk with zero worker contention.
        if (
          !useChunk ||
          !pdfEngine.hasFullResBitmap(pageIndex, rot) ||
          p.pdfCanvas.width <= 300 ||
          p.pdfCanvas.dataset.rendered !== '1' ||
          p.pdfCanvas.dataset.docId !== docId ||
          p.pdfCanvas.dataset.readingTint !== store.readingTint
        ) {
          const blitted =
            pdfEngine.hasExactCachedBitmap(pageIndex, store.zoom, rot) &&
            pdfEngine.blitCachedPreview(pageIndex, p.pdfCanvas, store.zoom, rot);
          if (blitted) {
            p.needsRaster = false;
          } else if ((this._isScrollingActive || pdfEngine.isCurrentDocHeavy) && onScreenRenderPromises.length >= 1) {
            deferredOnScreen.push(pageIndex);
          } else {
            p.needsRaster = false;
            onScreenRenderPromises.push(
              pdfEngine
                .renderPageToCanvas(pageIndex, p.pdfCanvas, store.zoom, rot)
                .finally(() => {
                  // If the render was cancelled or aborted before painting, keep
                  // needsRaster=true so returning to this page/tab always retries.
                  if (
                    p.pdfCanvas.dataset.rendered !== '1' ||
                    p.pdfCanvas.width <= 1 ||
                    p.pdfCanvas.height <= 1
                  ) {
                    p.needsRaster = true;
                  }
                })
            );
          }
        } else {
          p.needsRaster = false;
        }
      }
      onScreenTextAndLinkPages.push(pageIndex);
      if (p.needsRepaint) {
        p.needsRepaint = false;
        this.repaintPageAnnotations(pageIndex, p);
      }
    }

    // 4b. Tier 2 Preload Buffer Render: Cached preload pages blit synchronously in <1ms;
    // uncached preload pages wait until all Tier 1 on-screen renders finish and render
    // sequentially one at a time so scrolling/writing never stalls on worker contention.
    const deferredTier2: number[] = [];
    for (const pageIndex of visibleIndices) {
      if (!docStillCurrent()) return;
      if (onScreenSet.has(pageIndex)) continue;
      const p = this._renderedPages.get(pageIndex);
      if (!p) continue;

      if (p.needsRaster) {
        const rot = store.pageRotations[pageIndex] || 0;
        if (
          pdfEngine.hasExactCachedBitmap(pageIndex, store.zoom, rot) &&
          pdfEngine.blitCachedPreview(pageIndex, p.pdfCanvas, store.zoom, rot)
        ) {
          p.needsRaster = false;
        } else {
          deferredTier2.push(pageIndex);
        }
      }
      if (p.needsRepaint) {
        p.needsRepaint = false;
        this.repaintPageAnnotations(pageIndex, p);
      }
    }

    const scheduleDeferredTextAndLinks = () => {
      if (onScreenTextAndLinkPages.length === 0) return;
      const runTextAndLinks = () => {
        if (
          renderGen !== this._visibleRenderGen ||
          !docStillCurrent() ||
          this._isFastScrolling ||
          this._isScrollingActive ||
          this._isZoomGestureActive
        ) {
          return;
        }
        if (pointerHandler.isPointerDown) {
          window.setTimeout(runTextAndLinks, 220);
          return;
        }
        for (const pageIndex of onScreenTextAndLinkPages) {
          const p = this._renderedPages.get(pageIndex);
          if (!p) continue;
          void pdfEngine.getPageTextLayout(pageIndex);
          void this.populatePageLinks(pageIndex, p, docId);
        }
      };
      window.setTimeout(runTextAndLinks, pdfEngine.isCurrentDocHeavy ? 350 : 180);
    };

    const runTier2Sequential = async () => {
      for (const pageIndex of deferredTier2) {
        if (
          renderGen !== this._visibleRenderGen ||
          !docStillCurrent() ||
          this._isFastScrolling ||
          this._isScrollingActive ||
          this._isZoomGestureActive ||
          pointerHandler.isPointerDown
        ) {
          return;
        }
        const p = this._renderedPages.get(pageIndex);
        if (!p || !p.needsRaster) continue;
        p.needsRaster = false;
        const rot = store.pageRotations[pageIndex] || 0;
        await pdfEngine.renderPageToCanvas(pageIndex, p.pdfCanvas, store.zoom, rot);
        if (
          p.pdfCanvas.dataset.rendered !== '1' ||
          p.pdfCanvas.width <= 1 ||
          p.pdfCanvas.height <= 1
        ) {
          p.needsRaster = true;
        }
        if (renderGen !== this._visibleRenderGen || !docStillCurrent()) return;
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      }
    };

    const runDeferredOnScreenThenTier2 = async () => {
      for (const pageIndex of deferredOnScreen) {
        if (
          renderGen !== this._visibleRenderGen ||
          !docStillCurrent() ||
          this._isFastScrolling ||
          this._isZoomGestureActive
        ) {
          return;
        }
        const p = this._renderedPages.get(pageIndex);
        if (!p || !p.needsRaster) continue;
        p.needsRaster = false;
        const rot = store.pageRotations[pageIndex] || 0;
        await pdfEngine.renderPageToCanvas(pageIndex, p.pdfCanvas, store.zoom, rot);
        if (
          p.pdfCanvas.dataset.rendered !== '1' ||
          p.pdfCanvas.width <= 1 ||
          p.pdfCanvas.height <= 1
        ) {
          p.needsRaster = true;
        }
        if (renderGen !== this._visibleRenderGen || !docStillCurrent()) return;
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      }
      await runTier2Sequential();
    };

    if (onScreenRenderPromises.length === 0) {
      scheduleDeferredTextAndLinks();
      if (deferredOnScreen.length > 0 || deferredTier2.length > 0) {
        void runDeferredOnScreenThenTier2();
      }
    } else {
      void Promise.allSettled(onScreenRenderPromises).then(() => {
        if (renderGen !== this._visibleRenderGen || !docStillCurrent()) return;
        scheduleDeferredTextAndLinks();
        if (deferredOnScreen.length > 0 || deferredTier2.length > 0) {
          void runDeferredOnScreenThenTier2();
        }
      });
    }

    // 4c. Any remaining retained warm pages whose backing store was resized
    for (const [pageIndex, p] of Array.from(this._renderedPages.entries())) {
      if (!docStillCurrent()) return;
      if (visibleSet.has(pageIndex)) continue;
      if (p.needsRepaint) {
        p.needsRepaint = false;
        this.repaintPageAnnotations(pageIndex, p);
      }
    }

    // Lazily pre-warm the active visible page's scratchpad on idle so first pen stroke has 0ms stall
    if (!this._isScrollingActive) {
      const prewarmTarget = onScreenSet.has(store.activePageIndex)
        ? store.activePageIndex
        : (visibleIndices.find(idx => onScreenSet.has(idx)) ?? -1);
      if (prewarmTarget >= 0) {
        this.scheduleScratchpadPrewarm(prewarmTarget, 260);
      }
    }
  }

  /**
   * Positions and sizes one mounted page from its viewport layout rect, and
   * flags the layers for regeneration when anything actually changed.
   */
  private applyPageGeometry(
    pageIndex: number,
    p: {
      container: HTMLElement;
      pdfCanvas: HTMLCanvasElement;
      chunkCanvas?: HTMLCanvasElement;
      hlCanvas: HTMLCanvasElement;
      hlChunkCanvas?: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotChunkCanvas?: HTMLCanvasElement;
      scratchCanvas: HTMLCanvasElement;
      scratchChunkCanvas?: HTMLCanvasElement;
      geomKey?: string;
      needsRaster?: boolean;
      needsRepaint?: boolean;
      annotBaseDirty?: boolean;
      hlBaseDirty?: boolean;
    },
    layout: { top: number; left: number; width: number; height: number },
    docId: string
  ): void {
    const dpr = resolveInteractiveCanvasDpr(
      layout.width,
      layout.height
    );
    const rot = store.pageRotations[pageIndex] || 0;
    const geomKey = `${store.zoom.toFixed(4)}|${dpr.toFixed(4)}|${rot}`;

    p.container.dataset.docId = docId;
    p.container.style.top = `${layout.top}px`;
    p.container.style.left = `${layout.left}px`;
    p.container.style.width = `${layout.width}px`;
    p.container.style.height = `${layout.height}px`;

    p.pdfCanvas.dataset.pageIndex = String(pageIndex);
    p.pdfCanvas.dataset.docId = docId;
    p.pdfCanvas.style.width = `${layout.width}px`;
    p.pdfCanvas.style.height = `${layout.height}px`;

    // Scale any active High-DPI Viewport Chunks proportionally with the page
    // so they stay locked to their page region while zooming before the new chunk renders.
    for (const chunk of [p.chunkCanvas, p.hlChunkCanvas, p.annotChunkCanvas, p.scratchChunkCanvas]) {
      if (chunk && chunk.style.display === 'block') {
        const baseZoom = parseFloat(chunk.dataset.baseZoom || '0');
        if (baseZoom > 0) {
          const ratio = store.zoom / baseZoom;
          const bl = parseFloat(chunk.dataset.baseLeft || '0');
          const bt = parseFloat(chunk.dataset.baseTop || '0');
          const bw = parseFloat(chunk.dataset.baseWidth || '0');
          const bh = parseFloat(chunk.dataset.baseHeight || '0');
          chunk.style.left = `${bl * ratio}px`;
          chunk.style.top = `${bt * ratio}px`;
          chunk.style.width = `${bw * ratio}px`;
          chunk.style.height = `${bh * ratio}px`;
        }
      }
    }

    // ALWAYS update CSS width/height on annotation and scratchpad canvases so
    // they cover 100% of the page even when the pixel backing store hits the
    // adaptive VRAM ceiling!
    p.hlCanvas.style.width = `${layout.width}px`;
    p.hlCanvas.style.height = `${layout.height}px`;
    p.annotCanvas.style.width = `${layout.width}px`;
    p.annotCanvas.style.height = `${layout.height}px`;
    p.scratchCanvas.style.width = `${layout.width}px`;
    p.scratchCanvas.style.height = `${layout.height}px`;

    // During an active wheel/pinch zoom gesture, keep the existing canvas
    // backing stores intact (CSS stretches them smoothly with zero flicker)
    // unless this is a brand-new uninitialized page.
    if (this._isZoomGestureActive && p.geomKey !== undefined) {
      return;
    }

    const useChunk = pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot);
    const w = Math.max(1, Math.round(layout.width * dpr));
    const h = Math.max(1, Math.round(layout.height * dpr));
    const needsAnnot = this.pageNeedsAnnotationCanvas(pageIndex);
    const needsHl = this.pageNeedsHighlighterCanvas(pageIndex);

    if (!useChunk) {
      if (!this._isFastScrolling || p.annotCanvas.width <= 1 || p.annotCanvas.height <= 1) {
        if (needsAnnot) {
          if (p.annotCanvas.width !== w || p.annotCanvas.height !== h) {
            p.annotCanvas.width = w;
            p.annotCanvas.height = h;
            p.needsRepaint = true;
          }
        } else if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
          p.annotCanvas.width = 0;
          p.annotCanvas.height = 0;
          p.annotBaseDirty = false;
        }
        if (p.annotCanvas.style.opacity !== '') {
          p.annotCanvas.style.opacity = '';
        }
      }
      if (!this._isFastScrolling || p.hlCanvas.width <= 1 || p.hlCanvas.height <= 1) {
        if (needsHl) {
          if (p.hlCanvas.width !== w || p.hlCanvas.height !== h) {
            p.hlCanvas.width = w;
            p.hlCanvas.height = h;
            p.needsRepaint = true;
          }
        } else if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
          p.hlCanvas.width = 0;
          p.hlCanvas.height = 0;
          p.hlBaseDirty = false;
        }
        if (p.hlCanvas.style.opacity !== '') {
          p.hlCanvas.style.opacity = '';
        }
      }
    } else {
      // High-DPI chunk mode: keep a lightweight full-page annotation preview
      // pre-painted on annotated pages (off-screen & behind active chunks) so
      // scrolling into a loaded page or across a chunk edge shows notes on frame 0.
      const baseDpr = resolveChunkBaseAnnotationDpr(layout.width, layout.height);
      const lw = Math.max(1, Math.round(layout.width * baseDpr));
      const lh = Math.max(1, Math.round(layout.height * baseDpr));
      const chunkVisible = Boolean(p.annotChunkCanvas && p.annotChunkCanvas.style.display === 'block' && p.annotChunkCanvas.width > 1);

      if (!needsAnnot) {
        if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
          p.annotCanvas.width = 0;
          p.annotCanvas.height = 0;
        }
        p.annotBaseDirty = false;
      } else if (chunkVisible) {
        if (p.annotCanvas.width !== lw || p.annotCanvas.height !== lh || p.geomKey !== geomKey) {
          p.annotBaseDirty = true;
        }
      } else {
        if (p.annotCanvas.width !== lw || p.annotCanvas.height !== lh) {
          p.annotCanvas.width = lw;
          p.annotCanvas.height = lh;
          p.needsRepaint = true;
          p.annotBaseDirty = true;
        }
        if (p.annotCanvas.style.opacity !== '') {
          p.annotCanvas.style.opacity = '';
        }
      }

      if (!needsHl) {
        if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
          p.hlCanvas.width = 0;
          p.hlCanvas.height = 0;
        }
        p.hlBaseDirty = false;
      } else if (chunkVisible) {
        if (p.hlCanvas.width !== lw || p.hlCanvas.height !== lh || p.geomKey !== geomKey) {
          p.hlBaseDirty = true;
        }
      } else {
        if (p.hlCanvas.width !== lw || p.hlCanvas.height !== lh) {
          p.hlCanvas.width = lw;
          p.hlCanvas.height = lh;
          p.needsRepaint = true;
          p.hlBaseDirty = true;
        }
        if (p.hlCanvas.style.opacity !== '') {
          p.hlCanvas.style.opacity = '';
        }
      }
    }

    // Keep idle scratchpad backing stores at 0x0 on non-active pages to save VRAM,
    // while keeping the most recently drawn page's scratchpad pooled for 0ms pen latency.
    const isStrokeOnPage = pointerHandler.isPointerDown && pageIndex === pointerHandler.activePageIndex;
    if (!isStrokeOnPage && !pointerHandler.isPolygonActiveOnPage(pageIndex) && pageIndex !== this._warmScratchPageIndex) {
      if (p.scratchCanvas.width > 1 || p.scratchCanvas.height > 1) {
        p.scratchCanvas.width = 0;
        p.scratchCanvas.height = 0;
        delete p.scratchCanvas.dataset.gpuPrimed;
      }
    }

    if (p.geomKey !== geomKey) {
      p.geomKey = geomKey;
      p.needsRaster = true;
      p.needsRepaint = true;
      p.annotBaseDirty = true;
      p.hlBaseDirty = true;
    }

    // Self-healing invariant: any mounted page whose PDF canvas is blank,
    // mismatched in docId/tint, or missing its reveal class is healed immediately
    // so tab switches and cancelled renders can never leave permanent white pages.
    const hasDocBitmap =
      p.pdfCanvas.width > 1 &&
      p.pdfCanvas.height > 1 &&
      p.pdfCanvas.dataset.rendered === '1' &&
      p.pdfCanvas.dataset.docId === docId;
    const tintMatches = p.pdfCanvas.dataset.readingTint === store.readingTint;
    if (!hasDocBitmap) {
      p.needsRaster = true;
      p.container.classList.remove('is-page-rendered');
    } else {
      if (!tintMatches) {
        p.needsRaster = true;
      }
      if (!p.container.classList.contains('is-page-rendered')) {
        p.container.classList.add('is-page-rendered');
      }
    }
  }

  private _coveredLinksTimers = new Map<number, number>();

  /** Debounces link-occlusion DOM checks after rapid strokes so pointerup stays sub-millisecond. */
  private scheduleCoveredLinksUpdate(pageIndex: number): void {
    const existing = this._coveredLinksTimers.get(pageIndex);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const id = window.setTimeout(() => {
      this._coveredLinksTimers.delete(pageIndex);
      if (pointerHandler.isPointerDown) {
        this.scheduleCoveredLinksUpdate(pageIndex);
        return;
      }
      this.updateCoveredLinksOnPage(pageIndex);
    }, 260);
    this._coveredLinksTimers.set(pageIndex, id);
  }

  /**
   * O(1) incremental stroke commit: stamps a single newly committed pen or
   * highlighter annotation directly onto the target page's active annotation
   * or dedicated highlighter canvas without clearing or redrawing existing items.
   */
  private stampAnnotationIncremental(pageIndex: number, ann: Annotation): boolean {
    if (store.selectedAnnotationIds.size > 0) return false;
    const p = this._renderedPages.get(pageIndex);
    if (!p) return false;

    const isHl = isHighlighterLayerAnnotation(ann);
    const baseCanvas = isHl ? p.hlCanvas : p.annotCanvas;
    const chunk = isHl ? p.hlChunkCanvas : p.annotChunkCanvas;
    const refChunk = p.annotChunkCanvas;

    // If a high-DPI viewport chunk session is active on this page, ensure the highlighter
    // chunk exists and matches annotChunk geometry before stamping the first highlighter stroke.
    if (isHl && refChunk && refChunk.style.display === 'block' && refChunk.width > 1 && chunk && chunk.width <= 1) {
      chunk.style.left = refChunk.style.left;
      chunk.style.top = refChunk.style.top;
      chunk.style.width = refChunk.style.width;
      chunk.style.height = refChunk.style.height;
      chunk.style.display = 'block';
      chunk.dataset.baseZoom = refChunk.dataset.baseZoom || String(store.zoom);
      chunk.dataset.baseLeft = refChunk.dataset.baseLeft || '0';
      chunk.dataset.baseTop = refChunk.dataset.baseTop || '0';
      chunk.dataset.baseWidth = refChunk.dataset.baseWidth || '0';
      chunk.dataset.baseHeight = refChunk.dataset.baseHeight || '0';
      chunk.dataset.offsetX = refChunk.dataset.offsetX || '0';
      chunk.dataset.offsetY = refChunk.dataset.offsetY || '0';
      chunk.dataset.hlKey = refChunk.dataset.annotKey || '';
      chunk.width = refChunk.width;
      chunk.height = refChunk.height;
    }

    if (chunk && chunk.style.display === 'block' && chunk.width > 1 && chunk.height > 1) {
      const baseW = parseFloat(chunk.dataset.baseWidth || '') || parseFloat(chunk.style.width) || chunk.width;
      const baseZoom = parseFloat(chunk.dataset.baseZoom || '') || store.zoom;
      const dpr = baseW > 0 ? chunk.width / baseW : 1;
      const scale = baseZoom * dpr;
      const ox = parseFloat(chunk.dataset.offsetX || '0');
      const oy = parseFloat(chunk.dataset.offsetY || '0');
      const ctx = getAnalyticalAA2DContext(chunk);
      if (!ctx) return false;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.translate(-ox * dpr, -oy * dpr);
      annotationEngine.stampSingleAnnotation(ctx, ann, scale);
      ctx.restore();

      // Keep the lightweight full-page fallback preview in sync at O(1) cost so
      // newly drawn strokes stay visible immediately if the user fast-scrolls.
      const baseDirty = isHl ? p.hlBaseDirty : p.annotBaseDirty;
      if (baseCanvas.width > 1 && baseCanvas.height > 1 && !baseDirty) {
        const layout = viewportManager.getLayout(pageIndex);
        const cssW = layout ? layout.width : (parseFloat(baseCanvas.style.width) || baseCanvas.width);
        const basePageW = cssW / Math.max(store.zoom, 0.0001);
        const baseScale = basePageW > 0 ? baseCanvas.width / basePageW : scale;
        const baseCtx = getAnalyticalAA2DContext(baseCanvas);
        if (baseCtx) {
          baseCtx.save();
          baseCtx.setTransform(1, 0, 0, 1, 0, 0);
          annotationEngine.stampSingleAnnotation(baseCtx, ann, baseScale);
          baseCtx.restore();
        }
      } else {
        if (isHl) p.hlBaseDirty = true;
        else p.annotBaseDirty = true;
        this.scheduleBaseAnnotationSync(pageIndex, 140);
      }
      return true;
    }

    // The hidden detail tile missed this stamp, even if we return to its exact position.
    if (refChunk) delete refChunk.dataset.annotKey;

    // Lazily allocate the dedicated highlighter base canvas on the first highlighter stroke on this page
    if (isHl && (baseCanvas.width <= 1 || baseCanvas.height <= 1)) {
      const layout = viewportManager.getLayout(pageIndex);
      if (layout) {
        const dpr = resolveInteractiveCanvasDpr(layout.width, layout.height);
        baseCanvas.width = Math.max(1, Math.round(layout.width * dpr));
        baseCanvas.height = Math.max(1, Math.round(layout.height * dpr));
      }
    }

    if (baseCanvas.width <= 1 || baseCanvas.height <= 1) return false;
    const layout = viewportManager.getLayout(pageIndex);
    const cssW = layout ? layout.width : (parseFloat(baseCanvas.style.width) || baseCanvas.width);
    const baseW = cssW / Math.max(store.zoom, 0.0001);
    const scale = baseW > 0 && baseCanvas.width > 1
      ? baseCanvas.width / baseW
      : store.zoom * resolveInteractiveCanvasDpr(cssW, layout ? layout.height : baseCanvas.height);

    const annCtx = getAnalyticalAA2DContext(baseCanvas);
    if (!annCtx) return false;
    annCtx.save();
    annCtx.setTransform(1, 0, 0, 1, 0, 0);
    annotationEngine.stampSingleAnnotation(annCtx, ann, scale);
    annCtx.restore();
    return true;
  }

  private pageNeedsHighlighterCanvas(pageIndex: number): boolean {
    const doc = store.activeDocument;
    if (!doc) return false;
    const pageAnns = doc.annotations?.[pageIndex];
    return Boolean(pageAnns && pageAnns.some(a => isHighlighterLayerAnnotation(a)));
  }

  private pageNeedsAnnotationCanvas(pageIndex: number): boolean {
    const doc = store.activeDocument;
    if (!doc) return false;
    if (!notebookController.isNotebook() && store.appSettings.backgroundPattern !== 'none') {
      return true;
    }
    const pageAnns = doc.annotations?.[pageIndex];
    if (pageAnns && pageAnns.some(a => !isHighlighterLayerAnnotation(a))) {
      return true;
    }
    if (store.textSelection?.pageIndex === pageIndex) {
      return true;
    }
    if (store.searchMatches.some((m) => m.pageIndex === pageIndex)) {
      return true;
    }
    return false;
  }

  private paintBaseAnnotationCanvas(
    pageIndex: number,
    p: {
      hlCanvas: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotBaseDirty?: boolean;
      hlBaseDirty?: boolean;
    },
    lightweight: boolean,
    dirtyPageBox?: { x: number; y: number; width: number; height: number } | null
  ): void {
    const layout = viewportManager.getLayout(pageIndex);
    const needsAnnot = this.pageNeedsAnnotationCanvas(pageIndex);
    const needsHl = this.pageNeedsHighlighterCanvas(pageIndex);
    const dragIds = pointerHandler.getSelectDragExcludedIds(pageIndex);

    // 1. Dedicated Highlighter Layer (composited over PDF raster via multiply / screen CSS blend)
    if (!needsHl) {
      if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
        p.hlCanvas.width = 0;
        p.hlCanvas.height = 0;
      }
      p.hlBaseDirty = false;
    } else {
      let hlResized = false;
      if (layout) {
        const dpr = lightweight
          ? resolveChunkBaseAnnotationDpr(layout.width, layout.height)
          : resolveInteractiveCanvasDpr(layout.width, layout.height);
        const targetW = Math.max(1, Math.round(layout.width * dpr));
        const targetH = Math.max(1, Math.round(layout.height * dpr));
        if (p.hlCanvas.width !== targetW || p.hlCanvas.height !== targetH) {
          p.hlCanvas.width = targetW;
          p.hlCanvas.height = targetH;
          hlResized = true;
        }
      }
      const cssW = layout ? layout.width : (parseFloat(p.hlCanvas.style.width) || p.hlCanvas.width);
      const baseW = cssW / Math.max(store.zoom, 0.0001);
      const hlScale = baseW > 0 && p.hlCanvas.width > 1
        ? p.hlCanvas.width / baseW
        : store.zoom * resolveInteractiveCanvasDpr(cssW, layout ? layout.height : p.hlCanvas.height);
      const hlCtx = getAnalyticalAA2DContext(p.hlCanvas);
      if (hlCtx && p.hlCanvas.width > 1 && p.hlCanvas.height > 1) {
        if (!hlResized && dirtyPageBox && (store.selectedAnnotationIds.size === 0 || (isElectron() && Boolean(dragIds && dragIds.size > 0)))) {
          const dx = Math.max(0, Math.floor(dirtyPageBox.x * hlScale) - 6);
          const dy = Math.max(0, Math.floor(dirtyPageBox.y * hlScale) - 6);
          const dr = Math.min(p.hlCanvas.width, Math.ceil((dirtyPageBox.x + dirtyPageBox.width) * hlScale) + 6);
          const db = Math.min(p.hlCanvas.height, Math.ceil((dirtyPageBox.y + dirtyPageBox.height) * hlScale) + 6);
          const dw = dr - dx;
          const dh = db - dy;
          if (dw > 0 && dh > 0) {
            hlCtx.save();
            hlCtx.setTransform(1, 0, 0, 1, 0, 0);
            hlCtx.beginPath();
            hlCtx.rect(dx, dy, dw, dh);
            hlCtx.clip();
            hlCtx.clearRect(dx, dy, dw, dh);
            annotationEngine.renderAnnotationsToCanvas(hlCtx, pageIndex, hlScale, dragIds, dirtyPageBox, 'highlighter-only');
            hlCtx.restore();
          }
        } else {
          hlCtx.clearRect(0, 0, p.hlCanvas.width, p.hlCanvas.height);
          annotationEngine.renderAnnotationsToCanvas(hlCtx, pageIndex, hlScale, dragIds, null, 'highlighter-only');
        }
      }
      p.hlBaseDirty = false;
    }

    // 2. Non-highlighter Annotation Layer (paper pattern, pen, text, shapes, sticky notes, selection UI)
    if (!needsAnnot) {
      if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
        p.annotCanvas.width = 0;
        p.annotCanvas.height = 0;
      }
      p.annotBaseDirty = false;
      return;
    }

    let resized = false;
    if (layout) {
      const dpr = lightweight
        ? resolveChunkBaseAnnotationDpr(layout.width, layout.height)
        : resolveInteractiveCanvasDpr(layout.width, layout.height);
      const targetW = Math.max(1, Math.round(layout.width * dpr));
      const targetH = Math.max(1, Math.round(layout.height * dpr));
      if (p.annotCanvas.width !== targetW || p.annotCanvas.height !== targetH) {
        p.annotCanvas.width = targetW;
        p.annotCanvas.height = targetH;
        resized = true;
      }
    }

    const cssW = layout ? layout.width : (parseFloat(p.annotCanvas.style.width) || p.annotCanvas.width);
    const baseW = cssW / Math.max(store.zoom, 0.0001);
    const scale = baseW > 0 && p.annotCanvas.width > 1
      ? p.annotCanvas.width / baseW
      : store.zoom * resolveInteractiveCanvasDpr(cssW, layout ? layout.height : p.annotCanvas.height);

    const annCtx = getAnalyticalAA2DContext(p.annotCanvas);
    if (annCtx && p.annotCanvas.width > 1 && p.annotCanvas.height > 1) {
      if (!resized && dirtyPageBox && (store.selectedAnnotationIds.size === 0 || (isElectron() && Boolean(dragIds && dragIds.size > 0)))) {
        const dx = Math.max(0, Math.floor(dirtyPageBox.x * scale) - 6);
        const dy = Math.max(0, Math.floor(dirtyPageBox.y * scale) - 6);
        const dr = Math.min(p.annotCanvas.width, Math.ceil((dirtyPageBox.x + dirtyPageBox.width) * scale) + 6);
        const db = Math.min(p.annotCanvas.height, Math.ceil((dirtyPageBox.y + dirtyPageBox.height) * scale) + 6);
        const dw = dr - dx;
        const dh = db - dy;
        if (dw > 0 && dh > 0) {
          annCtx.save();
          annCtx.setTransform(1, 0, 0, 1, 0, 0);
          annCtx.beginPath();
          annCtx.rect(dx, dy, dw, dh);
          annCtx.clip();
          annCtx.clearRect(dx, dy, dw, dh);
          annotationEngine.renderBackgroundPattern(
            annCtx,
            p.annotCanvas.width,
            p.annotCanvas.height,
            notebookController.isNotebook() ? 'none' : store.appSettings.backgroundPattern,
            scale
          );
          annotationEngine.renderAnnotationsToCanvas(annCtx, pageIndex, scale, dragIds, dirtyPageBox, 'non-highlighter');
          annCtx.restore();
        }
        p.annotBaseDirty = false;
        return;
      }

      annCtx.clearRect(0, 0, p.annotCanvas.width, p.annotCanvas.height);
      annCtx.fillStyle = 'rgba(0, 0, 0, 0.004)';
      annCtx.fillRect(0, 0, 1, 1);

      // 1. Background paper pattern (consolidated onto the single overlay canvas)
      annotationEngine.renderBackgroundPattern(
        annCtx,
        p.annotCanvas.width,
        p.annotCanvas.height,
        notebookController.isNotebook() ? 'none' : store.appSettings.backgroundPattern,
        scale
      );

      // 2. Committed non-highlighter Annotations (excluding items temporarily lifted onto scratchCanvas during drag)
      annotationEngine.renderAnnotationsToCanvas(annCtx, pageIndex, scale, dragIds, null, 'non-highlighter');

      // Render selection handles when not lifted onto scratchCanvas
      if (!dragIds || dragIds.size === 0) {
        const doc = store.activeDocument;
        if (doc) {
          const pageAnns = doc.annotations[pageIndex] || [];
          const selected = pageAnns.filter(a => store.selectedAnnotationIds.has(a.id));
          if (selected.length > 0) {
            selectionManager.render(annCtx, selected, scale, store.zoom);
          }
        }
      }
    }
    p.annotBaseDirty = false;
  }

  private repaintPageAnnotations(
    pageIndex: number,
    p: {
      hlCanvas: HTMLCanvasElement;
      hlChunkCanvas?: HTMLCanvasElement;
      annotCanvas: HTMLCanvasElement;
      annotChunkCanvas?: HTMLCanvasElement;
      scratchCanvas: HTMLCanvasElement;
      annotBaseDirty?: boolean;
      hlBaseDirty?: boolean;
    },
    dirtyPageBox?: { x: number; y: number; width: number; height: number } | null
  ) {
    // When the High-DPI Viewport Annotation Chunk is active, repaint the sharp
    // chunk immediately and defer the lightweight base fallback refresh to idle
    // so live drawing/dragging stays zero-overhead while scrolling stays instant.
    if (p.annotChunkCanvas && p.annotChunkCanvas.style.display === 'block' && p.annotChunkCanvas.width > 1) {
      if (this.pageNeedsHighlighterCanvas(pageIndex) && p.hlChunkCanvas && p.hlChunkCanvas.width <= 1) {
        p.hlChunkCanvas.style.left = p.annotChunkCanvas.style.left;
        p.hlChunkCanvas.style.top = p.annotChunkCanvas.style.top;
        p.hlChunkCanvas.style.width = p.annotChunkCanvas.style.width;
        p.hlChunkCanvas.style.height = p.annotChunkCanvas.style.height;
        p.hlChunkCanvas.style.display = 'block';
        p.hlChunkCanvas.dataset.baseZoom = p.annotChunkCanvas.dataset.baseZoom || String(store.zoom);
        p.hlChunkCanvas.dataset.baseLeft = p.annotChunkCanvas.dataset.baseLeft || '0';
        p.hlChunkCanvas.dataset.baseTop = p.annotChunkCanvas.dataset.baseTop || '0';
        p.hlChunkCanvas.dataset.baseWidth = p.annotChunkCanvas.dataset.baseWidth || '0';
        p.hlChunkCanvas.dataset.baseHeight = p.annotChunkCanvas.dataset.baseHeight || '0';
        p.hlChunkCanvas.dataset.offsetX = p.annotChunkCanvas.dataset.offsetX || '0';
        p.hlChunkCanvas.dataset.offsetY = p.annotChunkCanvas.dataset.offsetY || '0';
        p.hlChunkCanvas.dataset.hlKey = p.annotChunkCanvas.dataset.annotKey || '';
        p.hlChunkCanvas.width = p.annotChunkCanvas.width;
        p.hlChunkCanvas.height = p.annotChunkCanvas.height;
      }
      this.setAnnotationLayerVisibility(p, 'chunk');
      this.repaintAnnotationChunk(pageIndex, p, dirtyPageBox);
      if (!this.pageNeedsAnnotationCanvas(pageIndex)) {
        if (p.annotCanvas.width > 0 || p.annotCanvas.height > 0) {
          p.annotCanvas.width = 0;
          p.annotCanvas.height = 0;
        }
        p.annotBaseDirty = false;
      } else {
        p.annotBaseDirty = true;
        this.scheduleBaseAnnotationSync(pageIndex, 160);
      }
      if (!this.pageNeedsHighlighterCanvas(pageIndex)) {
        if (p.hlCanvas.width > 0 || p.hlCanvas.height > 0) {
          p.hlCanvas.width = 0;
          p.hlCanvas.height = 0;
        }
        p.hlBaseDirty = false;
      } else {
        p.hlBaseDirty = true;
        this.scheduleBaseAnnotationSync(pageIndex, 160);
      }
      return;
    }

    const rot = store.pageRotations[pageIndex] || 0;
    const useChunk = pdfEngine.needsViewportChunk(pageIndex, store.zoom, rot);
    // Edits made while the detail layer is hidden invalidate its cached pixels.
    if (p.annotChunkCanvas) delete p.annotChunkCanvas.dataset.annotKey;
    this.setAnnotationLayerVisibility(p, 'base');
    this.paintBaseAnnotationCanvas(pageIndex, p, useChunk, dirtyPageBox);
    if (!pointerHandler.isPointerDown) {
      this.updateCoveredLinksOnPage(pageIndex);
    }
  }

  private gestureCallbacks() {
    return {
      onPinchZoom: (scaleDelta: number, center: { x: number; y: number }) =>
        this.previewZoomBy(scaleDelta, center),
      onPan: (dx: number, dy: number) => {
        if (this._isZoomGestureActive && this._zoomGestureState) {
          // Accumulate into the live state object and apply transforms once
          // per animation frame instead of restyling every page container on
          // every raw pointermove (up to 240Hz during a pinch).
          this._zoomGestureState.panX += dx;
          this._zoomGestureState.panY += dy;
          if (this._previewRafId === null) {
            const lf = this._zoomGestureLastFocal;
            const gr = this._zoomGestureRect;
            this._previewPendingFactor = 1;
            this._previewPendingCenter =
              lf && gr ? { x: gr.left + lf.x, y: gr.top + lf.y } : null;
            this._previewRafId = window.requestAnimationFrame(() => this.flushPreviewZoom());
          }
          this.scheduleZoomCommit();
          return;
        }
        if (!this._twoFingerPanPendingDelta) {
          this._twoFingerPanPendingDelta = { dx, dy };
        } else {
          this._twoFingerPanPendingDelta.dx += dx;
          this._twoFingerPanPendingDelta.dy += dy;
        }
        if (this._twoFingerPanRafId === null) {
          this._twoFingerPanRafId = window.requestAnimationFrame(() => {
            this._twoFingerPanRafId = null;
            const d = this._twoFingerPanPendingDelta;
            this._twoFingerPanPendingDelta = null;
            if (!d) return;
            this._scrollContainer.scrollLeft -= d.dx;
            this._scrollContainer.scrollTop -= d.dy;
            const doc = store.activeDocument;
            if (
              store.viewMode === 'single' &&
              doc &&
              !store.isDocSwitching &&
              !this._isZoomGestureActive
            ) {
              const decision = this._singlePageEdgeScroller.evaluateWheel({
                now: performance.now(),
                deltaX: -d.dx,
                deltaY: -d.dy,
                deltaMode: 0,
                source: 'pan',
                scrollTop: this._scrollContainer.scrollTop,
                scrollHeight: this._scrollContainer.scrollHeight,
                clientHeight: this._scrollContainer.clientHeight,
                activePageIndex: store.activePageIndex,
                pageCount: doc.pageCount
              });
              if (decision.action === 'flip' && typeof decision.targetPage === 'number') {
                window.dispatchEvent(new CustomEvent('veditor:cancel-kinetic-scroll'));
                viewportManager.scrollToPage(decision.targetPage, {
                  behavior: 'auto',
                  scrollToBottom: decision.direction === -1
                });
              }
            }
          });
        }
      }
    };
  }

  private bindPointerEvents(canvas: HTMLCanvasElement, pageIndex: number) {
    const onRepaint = (dirtyPageBox?: { x: number; y: number; width: number; height: number } | null) => {
      const pageEls = this._renderedPages.get(pageIndex);
      if (pageEls) this.repaintPageAnnotations(pageIndex, pageEls, dirtyPageBox);
    };

    // Suppress the browser's middle-click autoscroll affordance; the app pans.
    canvas.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });
    canvas.addEventListener('auxclick', (e) => {
      if (e.button === 1) e.preventDefault();
    });

    // Allocate the scratchpad on hover before the first stroke.
    canvas.addEventListener('pointerenter', (e) => {
      if (!pointerHandler.isPointerDown) {
        pointerHandler.syncStylusEraserCursor(e, canvas);
      }
      if (this._isFastScrolling || this._isZoomGestureActive || pointerHandler.isPointerDown) return;
      const tool = store.activeTool;
      if (tool !== 'hand') {
        this.scheduleScratchpadPrewarm(pageIndex, 0);
      }
    });

    canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') {
        const now = performance.now();
        const isStylus = e.pointerType === 'pen' || e.pointerType === 'eraser';
        const typeChanged =
          Boolean(this._lastWritingPointerType) &&
          this._lastWritingPointerType !== e.pointerType;
        const penGap = isStylus && this._lastPenHoverAt > 0 && now - this._lastPenHoverAt > 300;
        this._lastWritingPointerType = e.pointerType;
        if (isStylus) this._lastPenHoverAt = now;
        if (this._cursorNeedsReapply || typeChanged || penGap) {
          this.forceReapplyCanvasCursors(true);
        }
      }
      if (e.pointerType === 'pen' && (e.button === 0 || (e.buttons & 1) !== 0 || pointerHandler.isPointerDown)) {
        this._lastPrimaryPenAt = performance.now();
        pdfEngine.deferDisplayRendering();
      }
      // A pending zoom preview leaves the wrapper CSS-scaled, so page
      // coordinates derived from bounding rects would be wrong — flush the
      // real zoom first so draw / pan / marquee all start 1:1.
      this.commitZoomPreview();
      // Surface / Tablet touch handling:
      // - Two-finger pinch-zoom/pan is coordinated at `_scrollContainer` capture phase;
      // - Single-finger touch pans the page when `touchPanEnabled` is on (while stylus & mouse draw).
      if (e.pointerType === 'touch') {
        const touchAction = classifyTouchPointerDown({
          palmRejected: store.toolSettings.palmRejectionEnabled && palmRejection.isTouchRejected(e.pointerId),
          gestureStarted: false,
          gestureActive: gestureEngine.isGestureActive,
          touchPanEnabled: store.toolSettings.touchPanEnabled !== false
        });
        if (touchAction === 'pinch-gesture' || touchAction === 'ignore-palm') {
          e.preventDefault();
          return;
        }
        if (touchAction === 'touch-pan' && !hasPendingMarkup()) {
          e.preventDefault();
          try {
            canvas.setPointerCapture(e.pointerId);
          } catch (_) {}
          const now = performance.now();
          this._handPan = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            scrollL: this._scrollContainer.scrollLeft,
            scrollT: this._scrollContainer.scrollTop,
            canvas,
            isTouchPan: true,
            pageIndex,
            moved: false,
            startedAt: now,
            lastX: e.clientX,
            lastY: e.clientY,
            lastMoveAt: now,
            vx: 0,
            vy: 0
          };
          this.hideFloatingToolCursor();
          return;
        }
      }
      // Middle-click pans in every tool. Mouse strokes start only on the
      // primary button; alternate buttons are reserved for menus and pans.
      if (e.pointerType === 'mouse' && e.button === 1) {
        e.preventDefault();
        if (this._scratchPrewarmTimer !== null) {
          window.clearTimeout(this._scratchPrewarmTimer);
          this._scratchPrewarmTimer = null;
        }
        if (this._chunkUpdateTimer !== null) {
          window.clearTimeout(this._chunkUpdateTimer);
          this._chunkUpdateTimer = null;
        }
        pdfEngine.noteUserScrolling(180);
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch (_) {}
        this._handPan = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          scrollL: this._scrollContainer.scrollLeft,
          scrollT: this._scrollContainer.scrollTop,
          canvas
        };
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (hasPendingMarkup() && placePendingMarkup(e, pageIndex, pointerHandler.pagePointForEvent(e, canvas), onRepaint)) return;
      // Hand tool: drag pans the page like a trackpad — never draws (except stylus eraser button/tail).
      if (store.activeTool === 'hand' && !pointerHandler.isStylusEraserEvent(e)) {
        // Double-press quick-select. Detected manually on pointerdown because
        // `dblclick` is unreliable here: canceled pointerdowns and touch
        // double-taps don't produce it consistently across browsers.
        const now = performance.now();
        const lastTap = this._lastHandTap;
        this._lastHandTap = { time: now, x: e.clientX, y: e.clientY };
        if (
          lastTap &&
          now - lastTap.time < 400 &&
          Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 25
        ) {
          const point = pointerHandler.pagePointForEvent(e, canvas);
          const hit = selectionManager.findAnnotationAtPoint(
            point, store.activeDocument?.annotations[pageIndex] || []
          );
          if (hit) {
            this._lastHandTap = null;
            store.setActiveTool('select');
            store.selectAnnotation(hit.id);
            onRepaint();
            return;
          }
        }
        e.preventDefault();
        if (this._scratchPrewarmTimer !== null) {
          window.clearTimeout(this._scratchPrewarmTimer);
          this._scratchPrewarmTimer = null;
        }
        if (this._chunkUpdateTimer !== null) {
          window.clearTimeout(this._chunkUpdateTimer);
          this._chunkUpdateTimer = null;
        }
        pdfEngine.noteUserScrolling(180);
        if (store.selectedAnnotationIds.size > 0 || store.textSelection) {
          store.clearSelection();
          store.setTextSelection(null);
          onRepaint();
        }
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch (_) {}
        this._handPan = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          scrollL: this._scrollContainer.scrollLeft,
          scrollT: this._scrollContainer.scrollTop,
          canvas
        };
        canvas.style.cursor = 'grabbing';
        this.hideFloatingToolCursor();
        return;
      }
      this.cancelPendingHover();
      if (e.pointerType !== 'touch') {
        this.updateFloatingToolCursor(e.clientX, e.clientY, true, pointerHandler.isStylusEraserEvent(e), canvas);
      } else {
        this.hideFloatingToolCursor();
      }
      e.preventDefault();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (_) {}
      // Synchronously align the High-DPI Viewport Chunk and allocate the
      // scratchpad backing store BEFORE pointerHandler starts the stroke.
      this.preparePageForPointerDown(pageIndex);
      pointerHandler.handlePointerDown(e, pageIndex, canvas, onRepaint);
    });

    canvas.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'touch') {
        const isStylus = e.pointerType === 'pen' || e.pointerType === 'eraser';
        const typeChanged =
          Boolean(this._lastWritingPointerType) &&
          this._lastWritingPointerType !== e.pointerType;
        if (this._cursorNeedsReapply || typeChanged || e.relatedTarget === null) {
          this.forceReapplyCanvasCursors(true);
        }
        this._lastWritingPointerType = e.pointerType;
        if (isStylus) this._lastPenHoverAt = performance.now();
        this.updateFloatingToolCursor(e.clientX, e.clientY, true, pointerHandler.isStylusEraserEvent(e), canvas);
      } else {
        this._cursorNeedsReapply = true;
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      const now = performance.now();
      if (!e.buttons && now - this._lastCanvasActivity > 30_000) this.refreshIdleInkSurface(pageIndex);
      this._lastCanvasActivity = now;
      if (e.pointerType === 'pen' && (e.button === 0 || (e.buttons & 1) !== 0 || pointerHandler.isPointerDown)) {
        this._lastPrimaryPenAt = performance.now();
        if (pointerHandler.isPointerDown) pdfEngine.deferDisplayRendering();
      }
      // While a two-finger gesture is active, moves only zoom/pan — never draw.
      if (e.pointerType === 'touch') {
        this.hideFloatingToolCursor();
        // Latched palm: never pan or draw with this contact again.
        if (store.toolSettings.palmRejectionEnabled && palmRejection.isTouchRejected(e.pointerId)) {
          e.preventDefault();
          return;
        }
        if (gestureEngine.isGestureActive) {
          e.preventDefault();
          return;
        }
      }
      if (this._handPan && e.pointerId === this._handPan.pointerId) {
        e.preventDefault();
        this.applyHandPanMove(e.clientX, e.clientY, e.pointerId);
        return;
      }
      if (!pointerHandler.isPointerDown) {
        if (isElectron() || isWritingCursorTool(store.activeTool) || pointerHandler.isStylusEraserEvent(e)) {
          if (
            (store.activeTool === 'polygon' || store.activeTool === 'measure-area' || store.activeTool === 'measure-angle') &&
            pointerHandler.isPolygonActiveOnPage(pageIndex)
          ) {
            if (
              shouldUseFloatingToolCursor(
                store.activeTool,
                store.toolSettings.drawingCursor || 'pen',
                isElectron(),
                store.zoom
              ) &&
              canvas.style.cursor !== 'none'
            ) {
              canvas.style.cursor = 'none';
              this.updateFloatingToolCursor(e.clientX, e.clientY, true, pointerHandler.isStylusEraserEvent(e), canvas);
            }
            const p = this._renderedPages.get(pageIndex);
            const scratchReady = Boolean(
              p && (p.scratchCanvas.width > 1 || (p.scratchChunkCanvas && p.scratchChunkCanvas.width > 1))
            );
            if (!scratchReady) {
              this.preparePageForPointerDown(pageIndex);
            }
            pointerHandler.handlePointerMove(e, pageIndex, canvas, onRepaint);
            return;
          }
          // Coalesce unpressed hover hit-testing/cursor updates to 1x per frame
          // so high-polling Linux mice (240–1000Hz) never flood the main thread.
          this._pendingHover = { event: e, pageIndex, canvas };
          if (this._hoverRafId === null) {
            this._hoverRafId = window.requestAnimationFrame(() => {
              this._hoverRafId = null;
              const pending = this._pendingHover;
              this._pendingHover = null;
              if (!pending || pointerHandler.isPointerDown || !pending.canvas.isConnected) return;
              const hoverPt = pointerHandler.pagePointForEvent(pending.event, pending.canvas);
              this._lastCanvasPointer = {
                pageIndex: pending.pageIndex,
                point: hoverPt,
                inside: true
              };
              pointerHandler.handleHover(pending.event, pending.pageIndex, pending.canvas, hoverPt);
              if (!isWritingCursorTool(store.activeTool)) this.syncFloatingCursorVisibilityForCanvas(pending.canvas);
            });
          }
          return;
        }
        const hoverPt = pointerHandler.pagePointForEvent(e, canvas);
        this._lastCanvasPointer = {
          pageIndex,
          point: hoverPt,
          inside: true
        };
        pointerHandler.handleHover(e, pageIndex, canvas, hoverPt);
        this.syncFloatingCursorVisibilityForCanvas(canvas);
        // Polygon vertices are placed on click, so its elastic edge must also
        // receive unpressed moves. `handlePointerMove` returns immediately for
        // every other inactive tool.
        if (
          (store.activeTool === 'polygon' || store.activeTool === 'measure-area' || store.activeTool === 'measure-angle') &&
          pointerHandler.isPolygonActiveOnPage(pageIndex)
        ) {
          this.preparePageForPointerDown(pageIndex);
        }
        pointerHandler.handlePointerMove(e, pageIndex, canvas, onRepaint);
        return;
      }
      e.preventDefault();
      pointerHandler.handlePointerMove(e, pageIndex, canvas, onRepaint);
    });

    canvas.addEventListener('pointerleave', (e) => {
      this.cancelPendingHover();
      if (!this.isTargetInPdfWritingArea(e.relatedTarget, e.clientX, e.clientY)) {
        this._cursorNeedsReapply = true;
        this.hideFloatingToolCursor();
      }
      if (this._lastCanvasPointer?.pageIndex === pageIndex) {
        this._lastCanvasPointer.inside = false;
      }
      pointerHandler.clearHover(pageIndex);
      floatingPropsBar?.setHoverState(false);
    });

    canvas.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'pen' || e.pointerType === 'eraser') {
        if (store.toolSettings.palmRejectionEnabled) {
          palmRejection.registerPointer(e);
        }
        if (e.pointerType === 'pen' && (e.button === 0 || (e.buttons & 1) !== 0 || pointerHandler.isPointerDown)) {
          this._lastPrimaryPenAt = performance.now();
        }
      }
      if (e.pointerType === 'touch' && gestureEngine.isGestureActive) {
        e.preventDefault();
        return;
      }
      if (this._handPan && e.pointerId === this._handPan.pointerId) {
        const finishedPan = this._handPan;
        e.preventDefault();
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch (_) {}
        this.endHandPan(true);
        // Click (without dragging) on Hand tool follows a custom LinkAnnotation.
        if (!finishedPan.isTouchPan && !finishedPan.moved && store.activeTool === 'hand') {
          const point = pointerHandler.pagePointForEvent(e, canvas);
          const hit = selectionManager.findAnnotationAtPoint(
            point,
            store.activeDocument?.annotations[pageIndex] || []
          );
          if (hit?.type === 'link') {
            this.followLinkAnnotation(hit);
            return;
          }
        }
        // Tap (without dragging) on Select tool still selects/deselects annotations cleanly.
        if (finishedPan.isTouchPan && !finishedPan.moved && store.activeTool === 'select') {
          const point = pointerHandler.pagePointForEvent(e, canvas);
          const hit = selectionManager.findAnnotationAtPoint(
            point,
            store.activeDocument?.annotations[pageIndex] || []
          );
          if (hit) {
            store.selectAnnotation(hit.id);
          } else {
            store.clearSelection();
          }
          onRepaint();
        }
        return;
      }
      e.preventDefault();
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
      pointerHandler.handlePointerUp(e, pageIndex, canvas, onRepaint);
      if (isElectron() && pointerHandler.isPolygonActiveOnPage(pageIndex)) {
        return;
      }
      this.releasePageScratchpad(pageIndex);
      this.scheduleCoveredLinksUpdate(pageIndex);
      // A notebook grows once the stroke is committed, so there is always
      // blank paper below what you just wrote.
      void notebookController.autoExtend(pageIndex);
      if (this._cursorNeedsReapply) {
        this.forceReapplyCanvasCursors(true);
      }
      if (e.pointerType !== 'touch') {
        this.updateFloatingToolCursor(e.clientX, e.clientY, true, pointerHandler.isStylusEraserEvent(e), canvas);
      } else {
        this.hideFloatingToolCursor();
      }
    });

    canvas.addEventListener('pointercancel', (e) => {
      if (e.pointerType === 'pen' || e.pointerType === 'eraser') {
        if (store.toolSettings.palmRejectionEnabled) {
          palmRejection.registerPointer(e);
        }
        if (e.pointerType === 'pen') {
          this._lastPrimaryPenAt = performance.now();
        }
      }
      this._cursorNeedsReapply = true;
      this.cancelPendingHover();
      this.hideFloatingToolCursor();
      if (e.pointerType === 'touch' && gestureEngine.isGestureActive) {
        e.preventDefault();
        return;
      }
      if (this._handPan && e.pointerId === this._handPan.pointerId) {
        e.preventDefault();
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch (_) {}
        this.endHandPan(false);
        return;
      }
      e.preventDefault();
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
      pointerHandler.handlePointerUp(e, pageIndex, canvas, onRepaint);
      this.releasePageScratchpad(pageIndex);
    });

    canvas.addEventListener('dblclick', (e) => {
      e.preventDefault();
      const finished = pointerHandler.finishPolygon(pageIndex, 'layer-default', onRepaint, canvas);
      if (finished) {
        this.releasePageScratchpad(pageIndex);
        return;
      }

      // Double-clicking a TextAnnotation, StickyNoteAnnotation, LinkAnnotation, or LatexAnnotation
      if (store.activeTool === 'select' || store.activeTool === 'hand' || store.activeTool === 'text' || store.activeTool === 'sticky-note' || store.activeTool === 'link' || store.activeTool === 'latex') {
        const point = pointerHandler.pagePointForEvent(e, canvas);
        const hit = selectionManager.findAnnotationAtPoint(
          point, store.activeDocument?.annotations[pageIndex] || []
        );
        if (hit && hit.type === 'latex') {
          store.setActiveTool('select');
          store.selectAnnotation(hit.id);
          void this.editLatexAnnotation(hit);
          return;
        }
        if (hit && hit.type === 'link' && (store.activeTool === 'select' || store.activeTool === 'link')) {
          store.setActiveTool('select');
          store.selectAnnotation(hit.id);
          void this.editLinkAnnotation(hit);
          return;
        }
        if (hit && hit.type === 'text') {
          store.setActiveTool('select');
          store.selectAnnotation(hit.id);
          pointerHandler.editExistingTextAnnotation(hit, pageIndex, canvas, onRepaint);
          return;
        }
        if (hit && hit.type === 'sticky-note') {
          store.setActiveTool('select');
          store.selectAnnotation(hit.id);
          if (hit.collapsed) {
            const pageMeta = store.activeDocument?.pages?.[pageIndex];
            const rot = (((store.pageRotations?.[pageIndex] ?? pageMeta?.rotation ?? 0) % 360) + 360) % 360;
            const swapped = rot === 90 || rot === 270;
            const pageW = pageMeta ? (swapped ? pageMeta.height : pageMeta.width) : (canvas.clientWidth / (store.zoom || 1));
            const pageH = pageMeta ? (swapped ? pageMeta.width : pageMeta.height) : (canvas.clientHeight / (store.zoom || 1));
            const expanded = stickyNoteTool.expandStickyNoteForPage(hit, pageW, pageH);
            history.execute(new ModifyAnnotationCommand(pageIndex, hit, expanded));
            onRepaint();
          } else {
            const embeddedHit = hitTestStickyNoteEmbeddedItem(hit, point);
            if (embeddedHit && embeddedHit.type === 'text') {
              pointerHandler.editEmbeddedTextInStickyNote(hit, embeddedHit, pageIndex, canvas, onRepaint);
            } else {
              const localY = point.y - hit.box.y;
              if (localY <= 40 || localY >= hit.box.height - 34) {
                const collapsed = stickyNoteTool.collapseStickyNote(hit);
                history.execute(new ModifyAnnotationCommand(pageIndex, hit, collapsed));
                onRepaint();
              } else {
                pointerHandler.editExistingStickyNote(hit, pageIndex, canvas, onRepaint);
              }
            }
          }
          return;
        }
        if (hit && store.activeTool === 'hand') {
          store.setActiveTool('select');
          store.selectAnnotation(hit.id);
          onRepaint();
          return;
        }
        // Double-clicking on PDF text in Select mode selects the clicked word or connected math expression
        if (!hit && store.activeTool === 'select') {
          void (async () => {
            const layout = pdfEngine.getCachedPageTextLayout(pageIndex) ?? await pdfEngine.getPageTextLayout(pageIndex);
            if (!layout) return;
            const sel = getWordOrMathRangeAtPoint(layout, point.x, point.y);
            if (sel && sel.text.trim().length > 0) {
              store.setTextSelection(sel);
              floatingPropsBar?.showForTextSelection();
              onRepaint();
            }
          })();
          return;
        }
      }

      if (store.activeTool !== 'hand') return;
      // Toggle: zoomed out → 200% at click; zoomed in → fit width.
      this.commitZoomPreview();
      if (pointerHandler.isPointerDown || this._handPan) return;
      // Toggle: zoomed out (at or below fit width) → zoom in; zoomed in → fit width.
      const doc = store.activeDocument;
      const activePage = doc?.pages[pageIndex] || doc?.pages[0];
      const baseW = activePage ? rotatedPageSize(activePage, store.pageRotations[pageIndex] || 0).width : 595;
      const containerW = this._scrollContainer.clientWidth - 64;
      const fitWidthZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, containerW / baseW));
      if (store.zoom <= fitWidthZoom + 0.05) {
        const targetZoom = Math.max(2.0, fitWidthZoom * 1.5);
        this.zoomAtPoint(targetZoom / Math.max(store.zoom, MIN_ZOOM), { x: e.clientX, y: e.clientY });
      } else {
        const rect = this._scrollContainer.getBoundingClientRect();
        viewportManager.fitToWidth({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      }
    });

    canvas.addEventListener('contextmenu', (e) => {
      const pType = (e as MouseEvent & { pointerType?: string }).pointerType || '';
      const recentPen = performance.now() - this._lastPrimaryPenAt < 800;
      if (
        pointerHandler.isPointerDown ||
        pType === 'touch' ||
        (pType === 'pen' && (e.button === 0 || recentPen || isWritingCursorTool(store.activeTool))) ||
        recentPen
      ) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!store.activeDocument) return;
      // A pending zoom preview must settle first so hit-testing uses layout
      // coordinates rather than CSS-transformed visual coordinates.
      this.commitZoomPreview();
      const handled = this._annotationMenu.handleCanvasContextMenu(e, {
        pageIndex,
        point: pointerHandler.pagePointForEvent(e, canvas),
        onRepaint: (pi: number) => {
          const els = this._renderedPages.get(pi);
          if (els) this.repaintPageAnnotations(pi, els);
        }
      });
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
  }

  private maybeFlipSinglePageOnHandPan(dx: number, dy: number, pointerId: number): boolean {
    const pan = this._handPan;
    const doc = store.activeDocument;
    if (
      !pan ||
      store.viewMode !== 'single' ||
      !doc ||
      store.isDocSwitching ||
      this._isZoomGestureActive
    ) {
      return false;
    }

    const decision = this._singlePageEdgeScroller.evaluatePan({
      now: performance.now(),
      deltaX: dx,
      deltaY: dy,
      startScrollTop: pan.scrollT,
      desiredScrollTop: pan.scrollT - dy,
      scrollHeight: this._scrollContainer.scrollHeight,
      clientHeight: this._scrollContainer.clientHeight,
      activePageIndex: store.activePageIndex,
      pageCount: doc.pageCount
    });
    if (decision.action !== 'flip' || typeof decision.targetPage !== 'number') {
      return false;
    }

    try {
      pan.canvas.releasePointerCapture(pointerId);
    } catch (_) {}
    this.endHandPan(false);
    window.dispatchEvent(new CustomEvent('veditor:cancel-kinetic-scroll'));
    viewportManager.scrollToPage(decision.targetPage, {
      behavior: 'auto',
      scrollToBottom: decision.direction === -1
    });
    return true;
  }

  private cancelTouchPanRaf(): void {
    if (this._touchPanRafId !== null) {
      window.cancelAnimationFrame(this._touchPanRafId);
      this._touchPanRafId = null;
    }
    this._touchPanPendingScroll = null;
    if (this._twoFingerPanRafId !== null) {
      window.cancelAnimationFrame(this._twoFingerPanRafId);
      this._twoFingerPanRafId = null;
    }
    this._twoFingerPanPendingDelta = null;
  }

  private cancelTouchKineticScroll(): void {
    if (this._touchKineticRafId !== null) {
      window.cancelAnimationFrame(this._touchKineticRafId);
      this._touchKineticRafId = null;
    }
    if (this._scrollContainer.dataset.kineticScrolling === '1') {
      delete this._scrollContainer.dataset.kineticScrolling;
    }
  }

  private revertPrePenTouchPanIfJitter(now: number): void {
    const pan = this._handPan;
    if (!pan || !pan.isTouchPan) return;
    const elapsed = now - (pan.startedAt ?? now);
    const shifted = Math.hypot(
      this._scrollContainer.scrollLeft - pan.scrollL,
      this._scrollContainer.scrollTop - pan.scrollT
    );
    if (elapsed < 220 && shifted < 28) {
      this.cancelTouchPanRaf();
      this._scrollContainer.scrollLeft = pan.scrollL;
      this._scrollContainer.scrollTop = pan.scrollT;
    }
  }

  private applyHandPanMove(clientX: number, clientY: number, pointerId: number): void {
    const pan = this._handPan;
    if (!pan) return;
    const dx = clientX - pan.startX;
    const dy = clientY - pan.startY;
    const dist = Math.hypot(dx, dy);

    if (pan.isTouchPan) {
      if (!pan.moved && dist < 6) {
        return;
      }
      pan.moved = true;
      const now = performance.now();
      const dt = Math.max(1, now - (pan.lastMoveAt ?? now));
      if (pan.lastX !== undefined && pan.lastY !== undefined && dt <= 90) {
        const instVx = Math.max(-3.2, Math.min(3.2, (clientX - pan.lastX) / dt));
        const instVy = Math.max(-3.2, Math.min(3.2, (clientY - pan.lastY) / dt));
        pan.vx = (pan.vx ?? 0) * 0.45 + instVx * 0.55;
        pan.vy = (pan.vy ?? 0) * 0.45 + instVy * 0.55;
      }
      pan.lastX = clientX;
      pan.lastY = clientY;
      pan.lastMoveAt = now;

      if (this.maybeFlipSinglePageOnHandPan(dx, dy, pointerId)) {
        return;
      }

      this._touchPanPendingScroll = { left: pan.scrollL - dx, top: pan.scrollT - dy };
      if (this._touchPanRafId === null) {
        this._touchPanRafId = window.requestAnimationFrame(() => {
          this._touchPanRafId = null;
          const next = this._touchPanPendingScroll;
          this._touchPanPendingScroll = null;
          if (!next) return;
          this._scrollContainer.scrollLeft = next.left;
          this._scrollContainer.scrollTop = next.top;
        });
      }
      return;
    }

    if (dist > 4) pan.moved = true;
    if (this.maybeFlipSinglePageOnHandPan(dx, dy, pointerId)) {
      return;
    }
    this._touchPanPendingScroll = { left: pan.scrollL - dx, top: pan.scrollT - dy };
    if (this._touchPanRafId === null) {
      this._touchPanRafId = window.requestAnimationFrame(() => {
        this._touchPanRafId = null;
        const next = this._touchPanPendingScroll;
        this._touchPanPendingScroll = null;
        if (!next) return;
        this._scrollContainer.scrollLeft = next.left;
        this._scrollContainer.scrollTop = next.top;
      });
    }
  }

  private startTouchKineticScroll(vxPxPerMs: number, vyPxPerMs: number): void {
    this.cancelTouchKineticScroll();
    if (store.appSettings.smoothScroll === false) return;
    if (Math.hypot(vxPxPerMs, vyPxPerMs) < 0.14) return;
    let vx = vxPxPerMs;
    let vy = vyPxPerMs;
    let lastTs = performance.now();
    this._scrollContainer.dataset.kineticScrolling = '1';

    const step = (ts: number) => {
      const dt = Math.min(34, Math.max(1, ts - lastTs));
      lastTs = ts;
      if (!store.activeDocument || store.isDocSwitching || this._isZoomGestureActive) {
        this.cancelTouchKineticScroll();
        return;
      }
      const prevLeft = this._scrollContainer.scrollLeft;
      const prevTop = this._scrollContainer.scrollTop;
      this._scrollContainer.scrollLeft = prevLeft - vx * dt;
      this._scrollContainer.scrollTop = prevTop - vy * dt;

      const decay = Math.pow(0.92, dt / 16.67);
      vx *= decay;
      vy *= decay;

      const moved =
        Math.abs(this._scrollContainer.scrollLeft - prevLeft) > 0.25 ||
        Math.abs(this._scrollContainer.scrollTop - prevTop) > 0.25;
      if (!moved || Math.hypot(vx, vy) < 0.03) {
        this.cancelTouchKineticScroll();
        if (store.activeDocument && !store.isDocSwitching && !this._isZoomGestureActive) {
          viewportManager.handleScroll(true);
          this.updateVisiblePageChunks(true, false);
        }
        return;
      }
      this._touchKineticRafId = window.requestAnimationFrame(step);
    };
    this._touchKineticRafId = window.requestAnimationFrame(step);
  }

  private endHandPan(allowKinetic: boolean = false): void {
    const pan = this._handPan;
    if (!pan) return;
    this._handPan = null;
    if (this._touchPanPendingScroll) {
      this._scrollContainer.scrollLeft = this._touchPanPendingScroll.left;
      this._scrollContainer.scrollTop = this._touchPanPendingScroll.top;
    }
    this.cancelTouchPanRaf();
    try {
      if (pan.canvas.hasPointerCapture?.(pan.pointerId)) {
        pan.canvas.releasePointerCapture(pan.pointerId);
      }
    } catch (_) {}
    if (pan.isTouchPan) {
      if (
        allowKinetic &&
        pan.moved &&
        store.viewMode !== 'single' &&
        pan.lastMoveAt !== undefined &&
        performance.now() - pan.lastMoveAt < 85
      ) {
        this.startTouchKineticScroll(pan.vx ?? 0, pan.vy ?? 0);
      }
      return;
    }
    this._cursorNeedsReapply = true;
    this.forceReapplyCanvasCursors(true);
  }

  /**
   * Zooms the view to fit a marquee-selected region.
   */
  public zoomToRect(pageIndex: number, rect: { x: number; y: number; width: number; height: number }): void {
    const doc = store.activeDocument;
    if (!doc) return;

    const availW = Math.max(50, this._scrollContainer.clientWidth - 48);
    const availH = Math.max(50, this._scrollContainer.clientHeight - 48);
    const rectW = Math.max(8, rect.width * store.zoom);
    const rectH = Math.max(8, rect.height * store.zoom);
    const targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, store.zoom * Math.min(availW / rectW, availH / rectH)));

    // Suppress the intermediate pass: layout rebuilds under the guard, then
    // one anchored mount pass runs after the correction below.
    store.beginZoomAdjust();
    try {
      store.setZoom(targetZoom);
    } finally {
      store.endZoomAdjust();
    }

    const layout = viewportManager.getLayout(pageIndex);
    if (layout) {
      const cx = layout.left + (rect.x + rect.width / 2) * targetZoom;
      const cy = layout.top + (rect.y + rect.height / 2) * targetZoom;
      // Instant anchor: smooth would animate through intermediates and walk
      // activePageIndex across pages via handleScroll (lag + wrong page).
      this._scrollContainer.scrollTo({
        left: Math.max(0, cx - this._scrollContainer.clientWidth / 2),
        top: Math.max(0, cy - this._scrollContainer.clientHeight / 2),
        behavior: 'auto'
      });
      store.setActivePageIndex(pageIndex);
      viewportManager.handleScroll(true);
    } else {
      viewportManager.handleScroll(true);
    }
  }

  private async populatePageLinks(
    pageIndex: number,
    p: { linkLayer?: HTMLElement; linksLoadedKey?: string },
    docId: string
  ): Promise<void> {
    const layer = p.linkLayer;
    if (!layer) return;
    const rot = ((store.pageRotations[pageIndex] || 0) % 360 + 360) % 360;
    const key = `${docId}:${pageIndex}:${rot}`;
    if (p.linksLoadedKey === key) return;
    p.linksLoadedKey = key;

    const [links, formFields] = await Promise.all([
      pdfEngine.getPageLinks(pageIndex, rot),
      getPageFormFields(pageIndex, rot)
    ]);
    if (!layer.isConnected || store.activeDocument?.id !== docId) return;
    layer.innerHTML = '';

    for (const link of links) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pdf-link-hotspot';
      btn.dataset.nx = String(link.nx);
      btn.dataset.ny = String(link.ny);
      btn.dataset.nw = String(link.nw);
      btn.dataset.nh = String(link.nh);
      btn.style.left = `${(link.nx * 100).toFixed(3)}%`;
      btn.style.top = `${(link.ny * 100).toFixed(3)}%`;
      btn.style.width = `${(link.nw * 100).toFixed(3)}%`;
      btn.style.height = `${(link.nh * 100).toFixed(3)}%`;

      if (link.destPageIndex !== undefined) {
        const targetPageNum = link.destPageIndex + 1;
        const tip = tr(`Go to Page ${targetPageNum}`, `رفتن به صفحه ${targetPageNum}`);
        btn.title = tip;
        btn.dataset.linkBadge = tr(`Page ${targetPageNum}`, `صفحه ${targetPageNum}`);
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          viewportManager.navigateWithJumpHistory(link.destPageIndex!, {
            offsetYRatio: link.destOffsetYRatio
          });
        });
      } else if (link.url) {
        btn.title = link.url;
        btn.dataset.linkBadge = link.url.replace(/^https?:\/\//i, '').slice(0, 36);
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          void openExternalUrl(link.url!);
        });
      }
      layer.appendChild(btn);
    }

    if (formFields.length > 0) {
      mountPageFormFields(layer, pageIndex, formFields, () => {});
    }

    this.updateCoveredLinksOnPage(pageIndex, p);
  }

  /**
   * Disables click/hover interaction on any PDF link hotspot that lies beneath
   * an annotation's visible geometry on `pageIndex`.
   */
  private updateCoveredLinksOnPage(
    pageIndex: number,
    p?: { linkLayer?: HTMLElement }
  ): void {
    const pageEls = p ?? this._renderedPages.get(pageIndex);
    const layer = pageEls?.linkLayer;
    const doc = store.activeDocument;
    if (!layer || !doc) return;

    const hotspots = layer.querySelectorAll<HTMLButtonElement>('.pdf-link-hotspot');
    if (hotspots.length === 0) return;

    const anns = doc.annotations?.[pageIndex] || [];
    const pageLayers = doc.layers?.[pageIndex] || [];
    const hiddenLayerIds = new Set(pageLayers.filter(l => !l.visible).map(l => l.id));
    const activeAnns = anns.filter(a => !hiddenLayerIds.has(a.layerId));

    const page = doc.pages?.[pageIndex];
    const rotSize = page
      ? rotatedPageSize(page, store.pageRotations[pageIndex] || 0)
      : { width: 612, height: 792 };

    hotspots.forEach((btn) => {
      const nx = parseFloat(btn.dataset.nx || '0');
      const ny = parseFloat(btn.dataset.ny || '0');
      const nw = parseFloat(btn.dataset.nw || '0');
      const nh = parseFloat(btn.dataset.nh || '0');
      const linkBox = {
        x: nx * rotSize.width,
        y: ny * rotSize.height,
        width: nw * rotSize.width,
        height: nh * rotSize.height
      };
      const covered = activeAnns.some(ann => doesAnnotationCoverBox(ann, linkBox));
      btn.classList.toggle('is-covered-by-annotation', covered);
      if (covered) {
        btn.tabIndex = -1;
        btn.setAttribute('aria-disabled', 'true');
      } else {
        btn.tabIndex = 0;
        btn.removeAttribute('aria-disabled');
      }
    });
  }

  private invalidateAndReapplyCanvasCursors(): void {
    if (this._handPan) return;
    // Blink/Ozone-Wayland deduplicates identical inline cursor strings at frame
    // commit, so toggling briefly to another string and back in the same JS turn
    // emits zero OS SetCursor IPCs. Flipping the 1px-imperceptible cursor epoch
    // produces a genuinely distinct CSS `url(...)` value so Chromium/Wayland/X11
    // always sends a fresh SetCursor IPC (notably on zwp_tablet_tool_v2 proximity_in).
    if (store.activeDocument && isWritingCursorTool(store.activeTool)) {
      bumpCursorReapplyEpoch();
    }
    this.updateCanvasCursors(true);
  }

  private forceReapplyCanvasCursors(clearNeedsReapply = true): void {
    if (this._handPan) return;
    const now = performance.now();
    const wasDirty = this._cursorNeedsReapply;
    if (clearNeedsReapply) this._cursorNeedsReapply = false;
    if (now - this._lastCursorReapplyAt < 16) return;
    if (!wasDirty && now - this._lastCursorReapplyAt < 60) return;
    this._lastCursorReapplyAt = now;
    if (this._cursorReapplyRafId !== null) window.cancelAnimationFrame(this._cursorReapplyRafId);
    if (this._cursorReapplyTimerId !== null) window.clearTimeout(this._cursorReapplyTimerId);
    // A hidden workspace may suspend rAF. Reassert synchronously, on the next
    // compositor frame, and once more after Wayland surface/tablet-tool remap
    // settles so no stale arrow cursor ever survives proximity_in or workspace switch.
    this.invalidateAndReapplyCanvasCursors();
    // A delayed reset must not overwrite the resize/rotate cursor set by a newer hover.
    const retry = () => {
      if (this._handPan || store.activeTool === 'select' || store.activeTool === 'lasso') return;
      this.invalidateAndReapplyCanvasCursors();
    };
    this._cursorReapplyRafId = window.requestAnimationFrame(() => {
      this._cursorReapplyRafId = null;
      retry();
    });
    this._cursorReapplyTimerId = window.setTimeout(() => {
      this._cursorReapplyTimerId = null;
      if (!document.hidden) retry();
    }, 140);
  }

  public updateCanvasCursors(force: boolean = false): void {
    const linksInteractive = store.activeTool === 'select' || store.activeTool === 'hand';
    document.body.classList.toggle('pdf-links-interactive', linksInteractive);

    const ts = store.toolSettings;
    const cursorStyle = ts.drawingCursor || 'pen';
    const sig = buildDrawingCursorSignature(
      store.activeTool,
      store.zoom,
      ts,
      store.activeToolbarSlotId
    );
    if (force || sig !== this._lastCursorSig || !this._lastCursorValue) {
      this._lastCursorSig = sig;
      this._lastCursorValue = drawingCursorValue(
        store.activeTool,
        cursorStyle,
        store.zoom
      );
    }
    const cursor = this._lastCursorValue;
    // Keep the tool visible across scroll-container margins, gaps, and virtualized pages.
    const surfaceCursor = store.activeDocument && isWritingCursorTool(store.activeTool) ? cursor : '';
    if (this._scrollContainer.style.cursor !== surfaceCursor) this._scrollContainer.style.cursor = surfaceCursor;
    if (this._pagesWrapper.style.cursor !== surfaceCursor) this._pagesWrapper.style.cursor = surfaceCursor;
    for (const [, p] of this._renderedPages) {
      if (pointerHandler.isStylusEraserCursorCanvas(p.scratchCanvas)) continue;
      if (force || p.scratchCanvas.style.cursor !== cursor) {
        p.scratchCanvas.style.cursor = cursor;
      }
    }
    if (
      (store.activeTool === 'pen' || store.activeTool === 'highlighter') &&
      !this._isFastScrolling &&
      !this._isZoomGestureActive &&
      !pointerHandler.isPointerDown &&
      this._renderedPages.has(store.activePageIndex)
    ) {
      this.scheduleScratchpadPrewarm(store.activePageIndex, 0);
    }
    this.syncFloatingToolCursorAppearance();
  }

  private cancelPendingHover(): void {
    if (this._hoverRafId !== null) {
      window.cancelAnimationFrame(this._hoverRafId);
      this._hoverRafId = null;
    }
    this._pendingHover = null;
  }

  private initFloatingToolCursor(): void {
    if (this._floatingCursorEl) return;
    const el = document.createElement('div');
    el.id = 'veditor-tool-cursor';
    el.setAttribute('aria-hidden', 'true');
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.zIndex = '99999';
    el.style.pointerEvents = 'none';
    el.style.display = 'none';
    el.style.willChange = 'transform';
    el.style.lineHeight = '0';
    document.body.appendChild(el);
    this._floatingCursorEl = el;
  }

  private isTargetInPdfWritingArea(
    target: EventTarget | null,
    clientX?: number,
    clientY?: number
  ): boolean {
    if (!store.activeDocument || !(target instanceof Element)) return false;
    if (target instanceof HTMLCanvasElement && target.classList.contains('scratchpad-canvas')) return true;
    // Never override normal cursors over toolbars, modals, menus, sidebars, or active text editors.
    if (
      target.closest(
        '#app-header, #app-sidebar, #app-floating-toolbar, #app-view-controls, #app-history-controls, #app-properties-panel, #app-scratchpad, .floating-props-bar, .modal-overlay, .context-menu, .inline-text-editor, .sticky-note-editor, .pdf-form-field, input, textarea, select, button'
      )
    ) {
      return false;
    }
    const inPages = Boolean(target.closest('.document-pages-wrapper, .pdf-page-container'));
    if (inPages) return true;
    if (target === this._scrollContainer && typeof clientX === 'number' && typeof clientY === 'number') {
      const rect = this._scrollContainer.getBoundingClientRect();
      // Exclude native scrollbars along the edges of the scroll container
      const insideClientX = clientX >= rect.left && clientX < rect.left + this._scrollContainer.clientWidth;
      const insideClientY = clientY >= rect.top && clientY < rect.top + this._scrollContainer.clientHeight;
      return insideClientX && insideClientY;
    }
    return false;
  }

  private syncFloatingToolCursorAppearance(
    forceStylusEraser: boolean = false,
    targetCanvas?: HTMLCanvasElement
  ): boolean {
    if (!this._floatingCursorEl) this.initFloatingToolCursor();
    const el = this._floatingCursorEl;
    if (!el) return false;

    const effectiveTool: ToolType = forceStylusEraser ? 'eraser' : store.activeTool;
    const spec = store.activeDocument
      ? buildFloatingToolCursorSpec(
          effectiveTool,
          store.toolSettings.drawingCursor || 'pen',
          store.zoom || 1
        )
      : null;

    const hasOverrideCursor = Boolean(spec && targetCanvas && targetCanvas.style.cursor !== 'none');
    const lockWritingCursor = Boolean(spec && !this._handPan && !hasOverrideCursor);
    document.body.classList.toggle('writing-cursor-locked', lockWritingCursor);

    if (!spec || this._handPan || hasOverrideCursor) {
      if (this._floatingCursorVisible) {
        this._floatingCursorVisible = false;
        el.style.display = 'none';
      }
      return false;
    }

    if (spec.sig !== this._floatingCursorSig) {
      this._floatingCursorSig = spec.sig;
      this._floatingCursorHotspotX = spec.hotspotX;
      this._floatingCursorHotspotY = spec.hotspotY;
      el.innerHTML = spec.svg;
    }

    // When invoked from updateCanvasCursors(), scroll, focus, or page mount while
    // the pointer is stationary over the PDF writing area, verify the pointer is
    // inside the writing area and show/reposition immediately so the OS arrow never appears.
    if (!targetCanvas && this._floatingCursorLastClient) {
      const { x, y } = this._floatingCursorLastClient;
      const elUnder = !pointerHandler.isPointerDown
        ? document.elementFromPoint(x, y)
        : null;
      const overWritingArea =
        pointerHandler.isPointerDown ||
        this.isTargetInPdfWritingArea(elUnder, x, y);
      if (overWritingArea) {
        if (!this._floatingCursorVisible) {
          this._floatingCursorVisible = true;
          el.style.display = 'block';
        }
        const tx = Math.round(x - this._floatingCursorHotspotX);
        const ty = Math.round(y - this._floatingCursorHotspotY);
        el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      } else if (this._floatingCursorVisible) {
        this._floatingCursorVisible = false;
        el.style.display = 'none';
      }
    }
    return true;
  }

  private syncFloatingCursorVisibilityForCanvas(canvas: HTMLCanvasElement): void {
    if (canvas.style.cursor !== 'none') {
      document.body.classList.remove('writing-cursor-locked');
      this.hideFloatingToolCursor();
      return;
    }
    if (this._floatingCursorLastClient) {
      this.updateFloatingToolCursor(
        this._floatingCursorLastClient.x,
        this._floatingCursorLastClient.y,
        true,
        pointerHandler.isStylusEraserCursorCanvas(canvas),
        canvas
      );
    }
  }

  private updateFloatingToolCursor(
    clientX: number,
    clientY: number,
    visible: boolean,
    forceStylusEraser: boolean = false,
    targetCanvas?: HTMLCanvasElement
  ): void {
    this._floatingCursorLastClient = { x: clientX, y: clientY };
    const shouldShow =
      visible && this.syncFloatingToolCursorAppearance(forceStylusEraser, targetCanvas);
    const el = this._floatingCursorEl;
    if (!el) return;
    if (!shouldShow) {
      if (this._floatingCursorVisible) {
        this._floatingCursorVisible = false;
        el.style.display = 'none';
      }
      return;
    }
    if (!this._floatingCursorVisible) {
      this._floatingCursorVisible = true;
      el.style.display = 'block';
    }
    const tx = Math.round(clientX - this._floatingCursorHotspotX);
    const ty = Math.round(clientY - this._floatingCursorHotspotY);
    el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
  }

  private hideFloatingToolCursor(): void {
    if (!this._floatingCursorEl) return;
    if (this._floatingCursorVisible) {
      this._floatingCursorVisible = false;
      this._floatingCursorEl.style.display = 'none';
    }
  }

  public repaintAllRenderedAnnotations(): void {
    for (const [pageIndex, p] of this._renderedPages) {
      this.repaintPageAnnotations(pageIndex, p);
    }
  }

  /** Duplicates the current selection offset by 12pt (one undo step per page). */
  public duplicateSelection(): void {
    if (duplicateSelectedAnnotations().length > 0) {
      this.repaintAllRenderedAnnotations();
    }
  }

  /**
   * Resolves whether a paste or image insertion targets an expanded Sticky Note
   * (actively inline-edited note, explicitly clicked/hovered note, or selected note).
   */
  private resolveStickyNotePasteTarget(
    targetPageIndex?: number,
    explicitPoint?: Point | null
  ): { pageIndex: number; note: StickyNoteAnnotation; anchorPoint?: Point | null } | null {
    const doc = store.activeDocument;
    if (!doc) return null;

    const editing = pointerHandler.editingStickyNote;
    if (editing && (targetPageIndex === undefined || editing.pageIndex === targetPageIndex)) {
      const editAnns = doc.annotations[editing.pageIndex] || [];
      const editedNote = findExpandedStickyNoteTarget(editAnns, { editingNoteId: editing.noteId });
      if (editedNote) {
        return { pageIndex: editing.pageIndex, note: editedNote, anchorPoint: explicitPoint ?? null };
      }
    }

    if (explicitPoint) {
      const pageIdx = Math.max(0, Math.min(doc.pageCount - 1, targetPageIndex ?? store.activePageIndex));
      const pageAnns = doc.annotations[pageIdx] || [];
      const hitNote = findExpandedStickyNoteTarget(pageAnns, {
        point: explicitPoint,
        allowSelectedFallback: false
      });
      return hitNote ? { pageIndex: pageIdx, note: hitNote, anchorPoint: explicitPoint } : null;
    }

    const hover = this._lastCanvasPointer;
    if (hover?.inside && (targetPageIndex === undefined || hover.pageIndex === targetPageIndex)) {
      const hoverAnns = doc.annotations[hover.pageIndex] || [];
      const hoveredNote = findExpandedStickyNoteTarget(hoverAnns, {
        point: hover.point,
        allowSelectedFallback: false
      });
      if (hoveredNote) {
        return { pageIndex: hover.pageIndex, note: hoveredNote, anchorPoint: hover.point };
      }
    }

    const primaryPage = Math.max(0, Math.min(doc.pageCount - 1, targetPageIndex ?? store.activePageIndex));
    const primaryNote = findExpandedStickyNoteTarget(doc.annotations[primaryPage] || [], {
      selectedIds: store.selectedAnnotationIds,
      allowSelectedFallback: true
    });
    if (primaryNote) {
      return { pageIndex: primaryPage, note: primaryNote, anchorPoint: null };
    }

    if (targetPageIndex === undefined && store.selectedAnnotationIds.size > 0) {
      for (const [key, list] of Object.entries(doc.annotations)) {
        const idx = Number(key);
        if (!Number.isFinite(idx) || idx === primaryPage || !Array.isArray(list)) continue;
        const selectedNote = findExpandedStickyNoteTarget(list, {
          selectedIds: store.selectedAnnotationIds,
          allowSelectedFallback: true
        });
        if (selectedNote) {
          return { pageIndex: idx, note: selectedNote, anchorPoint: null };
        }
      }
    }

    return null;
  }

  private getSelectedAnnotationsForClipboard(): { pageIndex: number; items: Annotation[] } | null {
    const doc = store.activeDocument;
    if (!doc || store.selectedAnnotationIds.size === 0) return null;
    const activePage = store.activePageIndex;
    const activeItems = (doc.annotations[activePage] || []).filter(a => store.selectedAnnotationIds.has(a.id));
    if (activeItems.length > 0) {
      return { pageIndex: activePage, items: activeItems };
    }
    for (const [key, list] of Object.entries(doc.annotations)) {
      const idx = Number(key);
      if (!Number.isFinite(idx) || !Array.isArray(list)) continue;
      const items = list.filter(a => store.selectedAnnotationIds.has(a.id));
      if (items.length > 0) {
        return { pageIndex: idx, items };
      }
    }
    return null;
  }

  private copySelectedAnnotationsToClipboard(showFeedback: boolean = true): boolean {
    const found = this.getSelectedAnnotationsForClipboard();
    if (!found) return false;
    store.setClipboard(found.items.map(cloneAnnotation));
    if (showFeedback) {
      showToast(
        found.items.length > 1
          ? tr(`${found.items.length} annotations copied`, `${found.items.length} مورد کپی شد`)
          : tr('Annotation copied', 'مورد کپی شد'),
        'success'
      );
    }
    return true;
  }

  private cutSelectedAnnotationsToClipboard(showFeedback: boolean = true): boolean {
    const found = this.getSelectedAnnotationsForClipboard();
    if (!found) return false;
    store.setClipboard(found.items.map(cloneAnnotation));
    history.execute(new DeleteAnnotationsCommand(found.pageIndex, found.items.map(cloneAnnotation)));
    store.clearSelection();
    this.repaintAllRenderedAnnotations();
    if (showFeedback) {
      showToast(
        found.items.length > 1
          ? tr(`${found.items.length} annotations cut`, `${found.items.length} مورد برش داده شد`)
          : tr('Annotation cut', 'مورد برش داده شد'),
        'success'
      );
    }
    return true;
  }

  private pasteAnnotationsFromClipboard(): boolean {
    const doc = store.activeDocument;
    const source = store.clipboardAnnotations;
    if (!doc || source.length === 0) return false;

    const containsStickyNote = source.some(a => a.type === 'sticky-note');
    const stickyTarget = !containsStickyNote ? this.resolveStickyNotePasteTarget() : null;

    if (stickyTarget) {
      const { updatedNote, insertedItems } = embedAnnotationsInStickyNote(
        stickyTarget.note,
        source,
        stickyTarget.anchorPoint
      );
      if (insertedItems.length > 0) {
        history.execute(new ModifyAnnotationCommand(stickyTarget.pageIndex, stickyTarget.note, updatedNote));
        const editingSameNote = pointerHandler.editingStickyNote?.noteId === stickyTarget.note.id;
        if (!editingSameNote) {
          store.setActiveTool('select');
          store.selectAnnotation(stickyTarget.note.id);
        }
        this.repaintAllRenderedAnnotations();
        showToast(
          insertedItems.length > 1
            ? tr(`${insertedItems.length} items pasted into sticky note`, `${insertedItems.length} مورد داخل یادداشت چسبان قرار گرفت`)
            : tr('Pasted into sticky note', 'داخل یادداشت چسبان قرار گرفت'),
          'success'
        );
        return true;
      }
    }

    const pageIndex = Math.max(
      0,
      Math.min(
        doc.pageCount - 1,
        this._lastCanvasPointer?.inside ? this._lastCanvasPointer.pageIndex : store.activePageIndex
      )
    );
    const page = doc.pages?.[pageIndex];
    const rotSize = page ? rotatedPageSize(page, store.pageRotations[pageIndex] || 0) : { width: 612, height: 792 };
    const zoom = Math.max(store.zoom || 1, 0.1);
    let targetCenter: Point = { x: rotSize.width / 2, y: rotSize.height / 2 };

    if (this._lastCanvasPointer?.inside && this._lastCanvasPointer.pageIndex === pageIndex) {
      targetCenter = this._lastCanvasPointer.point;
    } else {
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered?.container?.isConnected) {
        const scRect = this._scrollContainer.getBoundingClientRect();
        const pgRect = rendered.container.getBoundingClientRect();
        if (scRect.width > 0 && scRect.height > 0 && pgRect.width > 0 && pgRect.height > 0) {
          const visLeft = Math.max(0, scRect.left - pgRect.left);
          const visTop = Math.max(0, scRect.top - pgRect.top);
          const visRight = Math.min(pgRect.width, scRect.right - pgRect.left);
          const visBottom = Math.min(pgRect.height, scRect.bottom - pgRect.top);
          if (visRight - visLeft > 20 && visBottom - visTop > 20) {
            targetCenter = {
              x: ((visLeft + visRight) / 2) / zoom,
              y: ((visTop + visBottom) / 2) / zoom
            };
          }
        }
      }
    }

    const sourceBox = mergeBoundingBoxes(source.map(getAnnotationSelectionBox));
    const dx = targetCenter.x - (sourceBox.x + sourceBox.width / 2);
    const dy = targetCenter.y - (sourceBox.y + sourceBox.height / 2);
    const now = Date.now();
    const clones = source.map(item => {
      const next = offsetAnnotation(item, dx, dy);
      next.id = makeSelectionAnnotationId();
      next.pageIndex = pageIndex;
      next.createdAt = now;
      next.updatedAt = now;
      return next;
    });

    history.execute(new BulkAddAnnotationsCommand(pageIndex, clones));
    store.setActiveTool('select');
    store.setSelectedAnnotationIds(clones.map(a => a.id));
    this.repaintAllRenderedAnnotations();
    showToast(
      clones.length > 1
        ? tr(`${clones.length} annotations pasted`, `${clones.length} مورد قرار گرفت`)
        : tr('Annotation pasted', 'مورد قرار گرفت'),
      'success'
    );
    return true;
  }

  private pasteTextToPageOrStickyNote(rawText: string): boolean {
    const doc = store.activeDocument;
    if (!doc) return false;
    const cleaned = (rawText || '').replace(/\r\n/g, '\n');
    if (!cleaned.trim()) return false;

    const stickyTarget = this.resolveStickyNotePasteTarget();
    if (stickyTarget) {
      const updated = appendTextToStickyNote(stickyTarget.note, cleaned);
      if (updated) {
        history.execute(new ModifyAnnotationCommand(stickyTarget.pageIndex, stickyTarget.note, updated));
        const editingSameNote = pointerHandler.editingStickyNote?.noteId === stickyTarget.note.id;
        if (!editingSameNote) {
          store.setActiveTool('select');
          store.selectAnnotation(stickyTarget.note.id);
        }
        this.repaintAllRenderedAnnotations();
        showToast(tr('Text pasted into sticky note', 'متن داخل یادداشت چسبان قرار گرفت'), 'success');
        return true;
      }
    }

    const pageIndex = Math.max(
      0,
      Math.min(
        doc.pageCount - 1,
        this._lastCanvasPointer?.inside ? this._lastCanvasPointer.pageIndex : store.activePageIndex
      )
    );
    const page = doc.pages?.[pageIndex];
    const rotSize = page ? rotatedPageSize(page, store.pageRotations[pageIndex] || 0) : { width: 612, height: 792 };
    const zoom = Math.max(store.zoom || 1, 0.1);
    let anchor: Point = { x: rotSize.width / 2 - 110, y: rotSize.height / 2 - 24 };

    if (this._lastCanvasPointer?.inside && this._lastCanvasPointer.pageIndex === pageIndex) {
      anchor = this._lastCanvasPointer.point;
    } else {
      const rendered = this._renderedPages.get(pageIndex);
      if (rendered?.container?.isConnected) {
        const scRect = this._scrollContainer.getBoundingClientRect();
        const pgRect = rendered.container.getBoundingClientRect();
        if (scRect.width > 0 && scRect.height > 0 && pgRect.width > 0 && pgRect.height > 0) {
          const visLeft = Math.max(0, scRect.left - pgRect.left);
          const visTop = Math.max(0, scRect.top - pgRect.top);
          const visRight = Math.min(pgRect.width, scRect.right - pgRect.left);
          const visBottom = Math.min(pgRect.height, scRect.bottom - pgRect.top);
          if (visRight - visLeft > 20 && visBottom - visTop > 20) {
            anchor = {
              x: ((visLeft + visRight) / 2) / zoom - 90,
              y: ((visTop + visBottom) / 2) / zoom - 20
            };
          }
        }
      }
    }

    const wrapped = wrapPlainTextForTextBox(cleaned);
    const tSettings = store.toolSettings;
    const textAnn = textTool.createTextAnnotation(
      {
        x: Math.max(12, Math.min(rotSize.width - 80, anchor.x)),
        y: Math.max(12, Math.min(rotSize.height - 40, anchor.y))
      },
      pageIndex,
      'layer-default',
      wrapped,
      tSettings.fontSize || 16,
      resolveAnnotationFontFamily(tSettings.fontFamily),
      tSettings.textColor || '#111827',
      tSettings.textBgColor || 'transparent',
      tSettings.textAlign || 'left'
    );
    history.execute(new AddAnnotationCommand(pageIndex, textAnn));
    store.setActiveTool('select');
    store.selectAnnotation(textAnn.id);
    this.repaintAllRenderedAnnotations();
    showToast(tr('Text pasted onto page', 'متن روی صفحه قرار گرفت'), 'success');
    return true;
  }

  /**
   * System & internal clipboard → page or expanded Sticky Note:
   * handles pasting images, plain text, and annotations copied with Ctrl+C/Ctrl+X.
   */
  private setupClipboardImagePaste() {
    window.addEventListener('copy', (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) {
        store.clearInternalClipboardPreference();
        return;
      }
      if (!store.activeDocument) return;
      if (store.textSelection?.text) {
        store.setClipboardText(store.textSelection.text);
        return;
      }
      const domSel = window.getSelection()?.toString() || '';
      if (domSel.trim().length > 0) {
        store.setClipboardText(domSel);
        return;
      }
      const recentlyHandled = performance.now() - this._pendingInternalClipboardAt < 100;
      if (recentlyHandled || this.copySelectedAnnotationsToClipboard(false)) {
        this._pendingInternalClipboardAt = 0;
        e.clipboardData?.setData('application/x-veditor-clipboard', '1');
        e.clipboardData?.setData('text/plain', '');
        e.preventDefault();
      }
    });

    window.addEventListener('cut', (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) {
        store.clearInternalClipboardPreference();
        return;
      }
      if (!store.activeDocument || store.textSelection?.text) return;
      const recentlyHandled = performance.now() - this._pendingInternalClipboardAt < 100;
      if (recentlyHandled || this.cutSelectedAnnotationsToClipboard(false)) {
        this._pendingInternalClipboardAt = 0;
        e.clipboardData?.setData('application/x-veditor-clipboard', '1');
        e.clipboardData?.setData('text/plain', '');
        e.preventDefault();
      }
    });

    window.addEventListener('paste', (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInTextField = Boolean(
        target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      );
      if (!store.activeDocument) return;

      const hasInternalMarker = Boolean(e.clipboardData?.types?.includes('application/x-veditor-clipboard'));
      const editingSticky = pointerHandler.editingStickyNote;
      const items = e.clipboardData?.items;

      if (hasInternalMarker && (!isInTextField || editingSticky !== null) && store.clipboardAnnotations.length > 0) {
        e.preventDefault();
        this.pasteAnnotationsFromClipboard();
        return;
      }

      if (items && (!isInTextField || editingSticky !== null)) {
        for (const item of items) {
          if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          store.clearInternalClipboardPreference();

          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = typeof reader.result === 'string' ? reader.result : '';
            if (!dataUrl) return;
            const probe = new Image();
            probe.onload = () => {
              stampTool.primeImage(dataUrl, probe);
              this.insertPastedImage(dataUrl, probe.naturalWidth, probe.naturalHeight);
            };
            probe.onerror = () => showToast(tr('Could not read pasted image', 'امکان خواندن تصویر الصاق‌شده نبود'), 'error');
            probe.src = dataUrl;
          };
          reader.readAsDataURL(file);
          return; // First image wins; ignore other clipboard flavors.
        }
      }

      // Text fields (including sticky-note inline editor without an image/internal object) keep native text paste behavior.
      if (isInTextField) return;

      const plainText = e.clipboardData?.getData('text/plain') || '';
      if (!hasInternalMarker && plainText.trim().length > 0) {
        e.preventDefault();
        this.pasteTextToPageOrStickyNote(plainText);
        return;
      }

      if (store.preferInternalClipboard && store.clipboardAnnotations.length > 0) {
        e.preventDefault();
        this.pasteAnnotationsFromClipboard();
        return;
      }

      if (!store.preferInternalClipboard && store.clipboardText.trim().length > 0) {
        e.preventDefault();
        this.pasteTextToPageOrStickyNote(store.clipboardText);
        return;
      }

      if (store.clipboardAnnotations.length > 0) {
        e.preventDefault();
        this.pasteAnnotationsFromClipboard();
      }
    });
  }

  /** Opens a file picker to insert an image from the user's device onto the active page. */
  public promptInsertImage(): void {
    if (!store.activeDocument) {
      showToast(tr('Open a PDF document first', 'ابتدا یک سند پی‌دی‌اف باز کنید'), 'info');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/svg+xml,image/gif';
    input.style.display = 'none';
    document.body.appendChild(input);

    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      await this.insertImageFile(file);
    });

    input.click();
  }

  /** Reads an image File and places it as a resizable image stamp on the target page (or inside an expanded Sticky Note). */
  public async insertImageFile(
    file: File,
    pageIndex: number = store.activePageIndex,
    dropPoint?: { x: number; y: number }
  ): Promise<void> {
    if (!store.activeDocument) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error('Failed to read image file'));
        reader.readAsDataURL(file);
      });
      if (!dataUrl) return;
      const dims = await new Promise<{ w: number; h: number }>((resolve, reject) => {
        const probe = new Image();
        probe.onload = () => {
          stampTool.primeImage(dataUrl, probe);
          resolve({ w: probe.naturalWidth || 240, h: probe.naturalHeight || 160 });
        };
        probe.onerror = () => reject(new Error('Invalid image format'));
        probe.src = dataUrl;
      });
      this.insertPastedImage(dataUrl, dims.w, dims.h, pageIndex, dropPoint, file.name);
    } catch {
      showToast(tr('Could not load selected image', 'امکان بارگذاری تصویر انتخاب‌شده وجود نداشت'), 'error');
    }
  }

  /**
   * Places a pasted or picked image inside a targeted expanded Sticky Note (if any),
   * or at the user's visible viewport center on the page, scaled proportionally.
   */
  private insertPastedImage(
    dataUrl: string,
    pixelWidth: number,
    pixelHeight: number,
    targetPageIndex?: number,
    centerPoint?: { x: number; y: number },
    label?: string
  ): void {
    const doc = store.activeDocument;
    if (!doc) return;

    const safePixW = Math.max(1, pixelWidth);
    const safePixH = Math.max(1, pixelHeight);

    const stickyTarget = this.resolveStickyNotePasteTarget(targetPageIndex, centerPoint);
    if (stickyTarget) {
      const contentRect = getStickyNoteContentRect(stickyTarget.note);
      const rawStamp = stampTool.createCustomImageStamp(
        {
          x: contentRect.x + contentRect.width / 2,
          y: contentRect.y + contentRect.height / 2
        },
        stickyTarget.pageIndex,
        stickyTarget.note.layerId,
        dataUrl,
        safePixW * 0.75,
        safePixH * 0.75
      );
      if (label) {
        rawStamp.presetKey = label.replace(/\.[^.]+$/, '');
      }
      const { updatedNote, insertedItems } = embedAnnotationsInStickyNote(
        stickyTarget.note,
        [rawStamp],
        stickyTarget.anchorPoint
      );
      if (insertedItems.length > 0) {
        history.execute(new ModifyAnnotationCommand(stickyTarget.pageIndex, stickyTarget.note, updatedNote));
        const editingSameNote = pointerHandler.editingStickyNote?.noteId === stickyTarget.note.id;
        if (!editingSameNote) {
          store.setActiveTool('select');
          store.selectAnnotation(stickyTarget.note.id);
        }
        this.repaintAllRenderedAnnotations();
        showToast(tr('Image pasted into sticky note', 'تصویر داخل یادداشت چسبان قرار گرفت'), 'success');
        return;
      }
    }

    const pageIndex = Math.max(0, Math.min(doc.pageCount - 1, targetPageIndex ?? store.activePageIndex));
    const page = doc.pages?.[pageIndex];
    const rotSize = page ? rotatedPageSize(page, store.pageRotations[pageIndex] || 0) : { width: 612, height: 792 };
    const pageWidth = rotSize.width;
    const pageHeight = rotSize.height;
    const zoom = Math.max(store.zoom || 1, 0.1);

    // Determine visible region of the target page inside the scroll viewport
    let visCenter: { x: number; y: number } = { x: pageWidth / 2, y: pageHeight / 2 };
    let visAvailW = pageWidth;
    let visAvailH = pageHeight;

    const rendered = this._renderedPages.get(pageIndex);
    if (rendered?.container?.isConnected) {
      const scRect = this._scrollContainer.getBoundingClientRect();
      const pgRect = rendered.container.getBoundingClientRect();
      if (scRect.width > 0 && scRect.height > 0 && pgRect.width > 0 && pgRect.height > 0) {
        const visLeft = Math.max(0, scRect.left - pgRect.left);
        const visTop = Math.max(0, scRect.top - pgRect.top);
        const visRight = Math.min(pgRect.width, scRect.right - pgRect.left);
        const visBottom = Math.min(pgRect.height, scRect.bottom - pgRect.top);
        if (visRight - visLeft > 20 && visBottom - visTop > 20) {
          visCenter = {
            x: Math.max(20, Math.min(pageWidth - 20, ((visLeft + visRight) / 2) / zoom)),
            y: Math.max(20, Math.min(pageHeight - 20, ((visTop + visBottom) / 2) / zoom))
          };
          visAvailW = (visRight - visLeft) / zoom;
          visAvailH = (visBottom - visTop) / zoom;
        }
      }
    }

    // Scale image proportionally to fit comfortably (~45%) inside the currently visible viewport region
    let width = safePixW * 0.75;
    let height = safePixH * 0.75;
    const targetMaxW = Math.max(48, Math.min(pageWidth * 0.85, visAvailW * 0.48));
    const targetMaxH = Math.max(48, Math.min(pageHeight * 0.85, visAvailH * 0.48));
    const fit = Math.min(1, targetMaxW / width, targetMaxH / height);
    width *= fit;
    height *= fit;

    const pt = centerPoint || visCenter;
    const annotation = stampTool.createCustomImageStamp(
      pt,
      pageIndex,
      'layer-default',
      dataUrl,
      width,
      height
    );
    if (label) {
      annotation.presetKey = label.replace(/\.[^.]+$/, '');
    }
    history.execute(new AddAnnotationCommand(pageIndex, annotation));
    store.setActiveTool('select');
    store.selectAnnotation(annotation.id);
    this.repaintAllRenderedAnnotations();
    showToast(tr('Image inserted onto page', 'تصویر روی صفحه قرار گرفت'), 'success');
  }

  public followLinkAnnotation(ann: LinkAnnotation): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (ann.targetType === 'page' && typeof ann.targetPageIndex === 'number') {
      const targetIdx = Math.max(0, Math.min(doc.pageCount - 1, Math.floor(ann.targetPageIndex)));
      viewportManager.navigateWithJumpHistory(targetIdx, {
        offsetYRatio: ann.targetOffsetYRatio
      });
      return;
    }
    if (ann.targetType === 'url' && ann.url) {
      const safeUrl = normalizeLinkUrl(ann.url);
      if (!safeUrl) return;
      const a = document.createElement('a');
      a.href = safeUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  public async editLinkAnnotation(ann: LinkAnnotation): Promise<void> {
    const doc = store.activeDocument;
    if (!doc || doc.readOnly) return;
    const res = await openLinkDialog({
      pageCount: doc.pageCount,
      defaultPageIndex: ann.targetPageIndex ?? ann.pageIndex,
      isEdit: true,
      initial: {
        targetType: ann.targetType,
        targetPageIndex: ann.targetPageIndex,
        targetOffsetYRatio: ann.targetOffsetYRatio,
        url: ann.url,
        label: ann.label,
        subtitle: ann.subtitle,
        style: ann.style,
        color: ann.color,
        textColor: ann.textColor,
        fillOpacity: ann.fillOpacity,
        borderWidth: ann.borderWidth,
        borderStyle: ann.borderStyle,
        cornerRadius: ann.cornerRadius,
        fontSize: ann.fontSize,
        fontWeight: ann.fontWeight,
        textAlign: ann.textAlign,
        icon: ann.icon,
        iconPosition: ann.iconPosition,
        customIconEmoji: ann.customIconEmoji,
        customIconDataUrl: ann.customIconDataUrl,
        shadow: ann.shadow
      }
    });
    if (!res) return;
    store.updateToolSettings({
      linkColor: res.color,
      linkStyle: res.style,
      linkFontSize: res.fontSize,
      linkTextColor: res.textColor,
      linkFillOpacity: res.fillOpacity,
      linkBorderWidth: res.borderWidth,
      linkBorderStyle: res.borderStyle,
      linkCornerRadius: res.cornerRadius,
      linkFontWeight: res.fontWeight,
      linkTextAlign: res.textAlign,
      linkIcon: res.icon,
      linkIconPosition: res.iconPosition,
      linkCustomIconEmoji: res.customIconEmoji,
      linkCustomIconDataUrl: res.customIconDataUrl,
      linkShadow: res.shadow
    });
    const next: LinkAnnotation = {
      ...ann,
      targetType: res.targetType,
      targetPageIndex: res.targetType === 'page' ? res.targetPageIndex : undefined,
      targetOffsetYRatio: res.targetType === 'page' ? res.targetOffsetYRatio : undefined,
      url: res.targetType === 'url' ? res.url : undefined,
      label: res.label,
      subtitle: res.subtitle,
      style: res.style,
      color: res.color,
      textColor: res.textColor,
      fillOpacity: res.fillOpacity,
      borderWidth: res.borderWidth,
      borderStyle: res.borderStyle,
      cornerRadius: res.cornerRadius,
      fontSize: res.fontSize ?? ann.fontSize ?? 11,
      fontWeight: res.fontWeight,
      textAlign: res.textAlign,
      icon: res.icon,
      iconPosition: res.iconPosition,
      customIconEmoji: res.customIconEmoji,
      customIconDataUrl: res.customIconDataUrl,
      shadow: res.shadow,
      updatedAt: Date.now()
    };
    history.execute(new ModifyAnnotationCommand(ann.pageIndex, ann, next));
    this.repaintAllRenderedAnnotations();
  }

  public async createLatexAnnotationAt(pt: Point, pageIndex: number): Promise<void> {
    const doc = store.activeDocument;
    if (!doc || doc.readOnly) return;
    const res = await openLatexDialog({ isEdit: false });
    if (!res) return;

    const pageMeta = doc.pages?.[pageIndex];
    const rot = (((store.pageRotations?.[pageIndex] ?? pageMeta?.rotation ?? 0) % 360) + 360) % 360;
    const swapped = rot === 90 || rot === 270;
    const pageW = pageMeta ? (swapped ? pageMeta.height : pageMeta.width) : 612;
    const pageH = pageMeta ? (swapped ? pageMeta.width : pageMeta.height) : 792;

    const w = Math.min(pageW * 0.85, Math.max(36, res.widthPt));
    const aspect = res.widthPt > 0 ? res.heightPt / res.widthPt : 0.45;
    const h = Math.max(24, w * aspect);
    const x = Math.max(8, Math.min(pageW - w - 8, pt.x - w / 2));
    const y = Math.max(8, Math.min(pageH - h - 8, pt.y - h / 2));

    const now = Date.now();
    const ann: LatexAnnotation = {
      id: `ann_${Math.random().toString(36).slice(2, 10)}`,
      type: 'latex',
      pageIndex,
      layerId: 'layer-default',
      box: { x, y, width: w, height: h },
      latex: res.latex,
      displayMode: res.displayMode,
      color: res.color,
      fontSize: res.fontSize,
      backgroundColor: res.backgroundColor,
      pngDataUrl: res.pngDataUrl,
      opacity: 1.0,
      createdAt: now,
      updatedAt: now,
    };

    annotationEngine.primeLatexImage(res.pngDataUrl);
    history.execute(new AddAnnotationCommand(pageIndex, ann));
    store.setActiveTool('select');
    store.selectAnnotation(ann.id);
    this.repaintAllRenderedAnnotations();
  }

  public async editLatexAnnotation(ann: LatexAnnotation): Promise<void> {
    const doc = store.activeDocument;
    if (!doc || doc.readOnly) return;
    const res = await openLatexDialog({
      isEdit: true,
      initial: {
        latex: ann.latex,
        displayMode: ann.displayMode,
        color: ann.color,
        fontSize: ann.fontSize,
        backgroundColor: ann.backgroundColor,
      },
    });
    if (!res) return;

    // Preserve user center point while adapting box to new formula aspect/dimensions
    const cx = ann.box.x + ann.box.width / 2;
    const cy = ann.box.y + ann.box.height / 2;
    const w = Math.max(32, res.widthPt);
    const h = Math.max(22, res.heightPt);
    const next: LatexAnnotation = {
      ...ann,
      latex: res.latex,
      displayMode: res.displayMode,
      color: res.color,
      fontSize: res.fontSize,
      backgroundColor: res.backgroundColor,
      pngDataUrl: res.pngDataUrl,
      box: {
        x: Math.max(4, cx - w / 2),
        y: Math.max(4, cy - h / 2),
        width: w,
        height: h,
      },
      updatedAt: Date.now(),
    };

    annotationEngine.primeLatexImage(res.pngDataUrl);
    history.execute(new ModifyAnnotationCommand(ann.pageIndex, ann, next));
    this.repaintAllRenderedAnnotations();
  }

  private setupGlobalShortcuts() {
    // When Spacebar is configured to 'hold-hand', releasing Space restores the previous tool.
    window.addEventListener('keyup', (e) => {
      if (
        e.key === ' ' &&
        store.toolSettings.spacebarBehavior === 'hold-hand' &&
        this._spaceHoldActive &&
        this._spacePrevTool
      ) {
        const prev = this._spacePrevTool;
        const prevSlotId = this._spacePrevSlotId;
        const prevTextOnly = this._spacePrevTextOnly;
        this._spaceHoldActive = false;
        this._spacePrevTool = null;
        this._spacePrevSlotId = null;
        this._spacePrevTextOnly = false;
        // If the user picked another tool mid-hold, don't override it.
        if (store.activeTool === 'hand') this.activateToolOrSlot(prev, prevSlotId, prevTextOnly);
      }
    }, { capture: true });

    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;

      // Pressing Escape anywhere immediately aborts/resets active search & highlights
      // and clears any PDF text selection, even if focus is inside the search input.
      if (e.key === 'Escape') {
        const modalOpenNow =
          store.settingsModalOpen ||
          store.shortcutsModalOpen ||
          store.signatureModalOpen ||
          store.commandPaletteOpen ||
          !!document.querySelector('.modal-overlay, .latex-modal-backdrop');
        if (modalOpenNow) {
          return;
        }
        const hadSearch = Boolean(store.searchQuery || store.searchMatches.length > 0);
        const hadTextSel = Boolean(store.textSelection);
        if (hadSearch) {
          sidePanelsInstance?.cancelAndResetSearch();
        }
        if (hadTextSel) {
          store.setTextSelection(null);
        }
        if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) {
          if (target.id === 'doc-search-input') {
            target.blur();
          }
          if (hadSearch || hadTextSel) {
            this.repaintAllRenderedAnnotations();
          }
          return;
        }
        // Mid-drag marquee/lasso first, then polygons/selection & virtual ruler.
        if (pointerHandler.cancelLasso()) { this.repaintAllRenderedAnnotations(); return; }
        pointerHandler.cancelPolygon();
        if (store.selectedAnnotationIds.size > 0) {
          store.clearSelection();
        }
        if (store.rulerOpen) {
          store.setRulerOpen(false);
        }
        this.repaintAllRenderedAnnotations();
        return;
      }

      // Ignore canvas/tool shortcuts whenever a modal dialog or overlay is open
      // (e.g. Settings -> Keyboard Shortcuts rebinding, Signature Pad, Print, Save As, LaTeX).
      const hasOpenModal =
        store.settingsModalOpen ||
        store.shortcutsModalOpen ||
        store.signatureModalOpen ||
        store.commandPaletteOpen ||
        !!document.querySelector('.modal-overlay, .latex-modal-backdrop');
      if (hasOpenModal) {
        return;
      }

      // Don't trigger tool shortcuts when typing in inputs or contenteditable elements
      if (target && (target.matches?.('textarea,select,input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=color])') || target.isContentEditable)) {
        return;
      }

      if (e.isComposing || e.defaultPrevented) return;
      const shortcutAction = shortcutManager.actionForEvent(e);
      if (shortcutAction === 'undo' || shortcutAction === 'redo' || shortcutAction === 'redoAlt') {
        if (!store.activeDocument || store.isActiveDocumentReadOnly) return;
        e.preventDefault();
        if (shortcutAction === 'undo') history.undo();
        else history.redo();
        this.repaintAllRenderedAnnotations();
        return;
      }

      // Universal + configurable open PDF tab switching shortcuts
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === 'Tab' || e.code === 'Tab') {
          if (this.switchAdjacentDocumentTab(e.shiftKey ? -1 : 1)) {
            e.preventDefault();
            return;
          }
        } else if (e.key === 'PageDown' || e.key === 'PageUp' || e.code === 'PageDown' || e.code === 'PageUp') {
          const isNext = e.key === 'PageDown' || e.code === 'PageDown';
          if (this.switchAdjacentDocumentTab(isNext ? 1 : -1)) {
            e.preventDefault();
            return;
          }
        }
      } else if (
        !e.altKey &&
        store.viewMode === 'single' &&
        store.activeDocument &&
        (e.key === 'PageDown' || e.key === 'PageUp' || e.code === 'PageDown' || e.code === 'PageUp')
      ) {
        const isNext = e.key === 'PageDown' || e.code === 'PageDown';
        const doc = store.activeDocument;
        const maxScrollTop = Math.max(0, this._scrollContainer.scrollHeight - this._scrollContainer.clientHeight);
        if (isNext && this._scrollContainer.scrollTop >= maxScrollTop - 2.5 && store.activePageIndex < doc.pageCount - 1) {
          e.preventDefault();
          this._singlePageEdgeScroller.markFlip(performance.now());
          viewportManager.scrollToPage(store.activePageIndex + 1, { behavior: 'auto' });
          return;
        }
        if (!isNext && this._scrollContainer.scrollTop <= 2.5 && store.activePageIndex > 0) {
          e.preventDefault();
          this._singlePageEdgeScroller.markFlip(performance.now());
          viewportManager.scrollToPage(store.activePageIndex - 1, { behavior: 'auto', scrollToBottom: true });
          return;
        }
      }

      if (shortcutAction && isTabShortcutAction(shortcutAction)) {
        e.preventDefault();
        this.switchAdjacentDocumentTab(shortcutAction === 'nextTab' ? 1 : -1);
        return;
      }

      // Spacebar quick action:
      // - Default ('toggle-pan'): tap Space to switch to Hand (Pan) and tap again to return to previous tool.
      // - Optional ('hold-hand'): hold Space for temporary Hand pan, release to restore.
      if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (e.repeat) return;
        if (store.toolSettings.spacebarBehavior === 'hold-hand') {
          if (store.activeTool !== 'hand' && this._spacePrevTool === null) {
            this._spacePrevTool = store.activeTool;
            this._spacePrevSlotId = store.activeToolbarSlotId;
            this._spacePrevTextOnly = store.textOnlySelection;
            this._spaceHoldActive = true;
            store.setActiveTool('hand');
          }
        } else {
          const prevTextOnly = this._spacePrevTextOnly;
          const enteringHand = store.activeTool !== 'hand';
          const { nextTool, nextPrevTool, nextSlotId, nextPrevSlotId } = resolveSpacebarTogglePan(
            store.activeTool,
            this._spacePrevTool,
            store.activeToolbarSlotId,
            this._spacePrevSlotId
          );
          this._spaceHoldActive = false;
          this._spacePrevTool = nextPrevTool;
          this._spacePrevSlotId = nextPrevSlotId;
          this._spacePrevTextOnly = enteringHand ? store.textOnlySelection : false;
          this.activateToolOrSlot(nextTool, nextSlotId, !enteringHand && prevTextOnly);
        }
        return;
      }

      if (e.key === 'Enter') {
        const activeScratch = this._renderedPages.get(store.activePageIndex)?.scratchCanvas ?? null;
        const handled = pointerHandler.finishPolygon(
          store.activePageIndex,
          'layer-default',
          () => {
            this.repaintAllRenderedAnnotations();
          },
          activeScratch
        );
        if (handled) {
          e.preventDefault();
          return;
        }
      }

      // Handle Ctrl / Cmd modifier shortcuts
      if (e.ctrlKey || e.metaKey) {
        const key = shortcutComboFromEvent(e).split('+').pop() || e.key.toLowerCase();
        if (key === 'c') {
          if (store.textSelection?.text) {
            e.preventDefault();
            store.setClipboardText(store.textSelection.text);
            void navigator.clipboard?.writeText(store.textSelection.text).then(() => {
              showToast(tr('Copied text to clipboard', 'متن در کلیپ‌بورد کپی شد'), 'info');
            }).catch(() => {});
            return;
          }
          if (this.copySelectedAnnotationsToClipboard(true)) {
            this._pendingInternalClipboardAt = performance.now();
            // Do not preventDefault here so the browser also fires `copy` synchronously,
            // allowing `e.clipboardData.setData(...)` to replace any stale OS image.
            return;
          }
        } else if (key === 'x') {
          if (store.isActiveDocumentReadOnly) return;
          if (this.cutSelectedAnnotationsToClipboard(true)) {
            this._pendingInternalClipboardAt = performance.now();
            return;
          }
        } else if (key === 'o') {
          e.preventDefault();
          void this.requestOpenFile();
          return;
        } else if (key === 's') {
          e.preventDefault();
          if (store.isActiveDocumentReadOnly) return;
          if (e.shiftKey) {
            void saveActiveDocumentAs();
          } else {
            void saveActiveDocument();
          }
          recordStarPromptInteraction();
          return;
        } else if (key === 'p') {
          e.preventDefault();
          if (store.activeDocument) {
            openPrintDialog();
          }
          return;
        } else if (key === 'd') {
          e.preventDefault();
          if (store.isActiveDocumentReadOnly) return;
          this.duplicateSelection();
          return;
        } else if (key === 'w') {
          e.preventDefault();
          const activeDoc = store.activeDocument;
          if (activeDoc) {
            if (isDocumentDirty(activeDoc.id)) {
              nativeConfirm(
                tr('This document has unsaved changes. Close without saving?', 'این سند تغییرات ذخیره‌نشده دارد. بدون ذخیره‌سازی بسته شود؟'),
                tr('Unsaved changes', 'تغییرات ذخیره‌نشده')
              ).then(async ok => {
                if (ok) {
                  await discardDocumentChanges(activeDoc.id);
                  store.closeDocumentTab(activeDoc.id);
                }
              });
            } else {
              store.closeDocumentTab(activeDoc.id);
            }
          }
          return;
        }
        return;
      }

      if (e.altKey) {
        if (e.key === 'ArrowLeft') {
          if (viewportManager.popAndRestoreJump()) {
            e.preventDefault();
          }
        }
        return;
      }

      // Tool keys resolve through the positional toolbar slot shortcut registry (shortcutManager)
      if (shortcutAction) {
        const visibleTools = store.toolbarLayout.filter((item) => item.visible);
        const item = visibleTools[getToolSlotIndex(shortcutAction)];
        if (item) {
          e.preventDefault();
          if (item.customSlot) {
            store.activateToolbarSlot(item.id);
          } else if (item.tool === 'signature') {
            store.setSignatureModalOpen(true);
          } else if (item.tool === 'scratchpad') {
            store.setActiveTool('scratchpad');
            store.setScratchpadOpen(true);
          } else {
            store.setActiveTool(item.tool);
          }
          return;
        }
      }

      const key = e.key.toLowerCase();

      // Arrow keys always operate on one clear target: current selection or document scroll
      if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
        e.preventDefault();
        const selectedIds = store.selectedAnnotationIds;
        const doc = store.activeDocument;
        const distance = e.shiftKey ? 10 : 1;
        const dx = key === 'arrowleft' ? -distance : key === 'arrowright' ? distance : 0;
        const dy = key === 'arrowup' ? -distance : key === 'arrowdown' ? distance : 0;
        if (doc && !doc.readOnly && selectedIds.size > 0) {
          for (const [pageKey, annotations] of Object.entries(doc.annotations)) {
            const pairs = annotations
              .filter(annotation => selectedIds.has(annotation.id) && !annotation.locked)
              .map(annotation => ({
                prev: annotation,
                next: transformAnnotation(annotation, {
                  dx, dy, scaleX: 1, scaleY: 1, originX: 0, originY: 0
                })
              }));
            if (pairs.length) history.execute(new BulkModifyCommand(Number(pageKey), pairs));
          }
          this.repaintAllRenderedAnnotations();
        } else {
          if (store.viewMode === 'single' && doc && dy !== 0 && dx === 0) {
            const maxScrollTop = Math.max(0, this._scrollContainer.scrollHeight - this._scrollContainer.clientHeight);
            if (dy > 0 && this._scrollContainer.scrollTop >= maxScrollTop - 2.5 && store.activePageIndex < doc.pageCount - 1) {
              this._singlePageEdgeScroller.markFlip(performance.now());
              viewportManager.scrollToPage(store.activePageIndex + 1, { behavior: 'auto' });
              return;
            }
            if (dy < 0 && this._scrollContainer.scrollTop <= 2.5 && store.activePageIndex > 0) {
              this._singlePageEdgeScroller.markFlip(performance.now());
              viewportManager.scrollToPage(store.activePageIndex - 1, { behavior: 'auto', scrollToBottom: true });
              return;
            }
          }
          this._scrollContainer.scrollBy({ left: dx * 32, top: dy * 32, behavior: 'auto' });
        }
        return;
      }

      // Delete / Backspace removes the current selection (all pages).
      if (key === 'delete' || key === 'backspace') {
        const selectedIds = Array.from(store.selectedAnnotationIds);
        const doc = store.activeDocument;
        if (doc && !doc.readOnly && selectedIds.length > 0) {
          e.preventDefault();
          for (const pageIdx in doc.annotations) {
            const anns = doc.annotations[pageIdx].filter(a => selectedIds.includes(a.id));
            if (anns.length > 0) {
              history.execute(new DeleteAnnotationsCommand(parseInt(pageIdx, 10), anns));
            }
          }
          store.clearSelection();
          this.repaintAllRenderedAnnotations();
        }
        return;
      }

      // Non-tool shortcuts
      if (key === 'k') store.setSignatureModalOpen(true);
      else if (key === 'n') {
        store.setActiveTool('scratchpad');
        store.setScratchpadOpen(true);
      }
      else if (key === 'f') store.toggleFocusMode();
      else if (key === '?') store.setShortcutsModalOpen(true);
      else if (key === '0') viewportManager.fitToWidth();
    }, { capture: true });
  }

  /**
   * Desktop window-close gate: flushes every open document's last-known
   * position, then asks before quitting if anything is unsaved. Returning
   * false cancels the OS close request.
   */
  private _closeConfirmInFlight = false;

  private async confirmAppClose(): Promise<boolean> {
    if (this._closeConfirmInFlight) return false;
    this._closeConfirmInFlight = true;
    try {
      for (const doc of store.openDocuments.values()) {
        await flushDocPosition(doc);
      }
      const dirty = [...store.openDocuments.values()].filter(doc => isDocumentDirty(doc.id));
      if (dirty.length === 0) {
        await waitForActiveSaves();
        await flushPendingSessionSave();
        await autoRecover.clearAllSnapshots();
        return true;
      }

      const choice = await showUnsavedCloseDialog(dirty.map(d => d.name));
      if (choice === 'cancel') return false;
      if (choice === 'discard') {
        for (const doc of dirty) {
          await discardDocumentChanges(doc.id);
        }
        await flushPendingSessionSave();
        await autoRecover.clearAllSnapshots();
        return true;
      }

      // Save each dirty document before closing; cancel close if the user cancels a save dialog or saving fails.
      const prevActiveId = store.activeDocument?.id ?? null;
      for (const doc of dirty) {
        if (store.activeDocument?.id !== doc.id) {
          store.switchDocumentTab(doc.id);
        }
        await saveActiveDocument();
        if (isDocumentDirty(doc.id)) {
          if (prevActiveId && store.openDocuments.has(prevActiveId) && store.activeDocument?.id !== prevActiveId) {
            store.switchDocumentTab(prevActiveId);
          }
          return false;
        }
      }
      await waitForActiveSaves();
      await flushPendingSessionSave();
      await autoRecover.clearAllSnapshots();
      return true;
    } finally {
      this._closeConfirmInFlight = false;
    }
  }

  private async restoreActiveSession() {
    let savedSessionId: string | null = null;
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        savedSessionId = sessionStorage.getItem('veditor:active-doc-id');
      }
    } catch (_) {}

    if (savedSessionId) {
      const availability = await inspectDocumentSessionAvailability(savedSessionId);
      if (availability.nativeFilePath || (availability.headerBytes && this.hasValidPdfHeader(availability.headerBytes))) {
        await this.openRecentById(savedSessionId);
      } else {
        // Never delete a saved IndexedDB document/annotation session just because active-tab
        // byte reload couldn't run here — clear only the active-tab pointer.
        try {
          if (typeof window !== 'undefined' && window.sessionStorage) {
            sessionStorage.removeItem('veditor:active-doc-id');
          }
        } catch (_) {}
      }
    }
  }
}

// Bootstrap application when ready
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      try {
        window.app = new VeditorApp();
      } catch (e: unknown) {
        const err = e instanceof Error ? e : new Error(String(e));
        console.error('FAILED TO INIT VEDITOR APP:', err);
        Object.assign(window, { __appError: err.message + '\n' + err.stack });
      }
    });
  } else if (document.getElementById('document-scroll-container')) {
    try {
      window.app = new VeditorApp();
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      console.error('FAILED TO INIT VEDITOR APP:', err);
      Object.assign(window, { __appError: err.message + '\n' + err.stack });
    }
  }
}
