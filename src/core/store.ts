/**
 * Central Reactive State Management Store for veditor
 * Ultra-fast event-driven store with zero framework overhead.
 */

import { toolbarGroups, selectionIds } from './toolbar-groups';
import { highlighterPressure } from './pen-modes';
import { recordOpen } from './recent-opens';
import { initialHidden, pinnedTools, profileName, readToolbarProfiles, importProfile, exportProfile, type ToolbarProfile } from './toolbar-profiles';
import {
  ToolType,
  isToolIconStyle,
  isUIThemeId,
  isNeoBrutalistPaletteId,
  ShapeToolType,
  SHAPE_TOOLS,
  ShapeToolSettings,
  isShapeTool,
  ViewMode,
  ThemeMode,
  LanguageMode,
  BackgroundPattern,
  DocumentSession,
  ToolSettings,
  AppSettings,
  Annotation,
  Layer,
  SidebarTab,
  ToolOptionKey,
  SEGMENT_TOOLS,
  PageClipboard,
  MIN_ZOOM,
  MAX_ZOOM,
  DEFAULT_TOOLBAR_ORDER,
  normalizePageRotations
} from './types';
import type { PdfSearchMatch, PdfTextSelection } from './pdf-text-layout';
import { getSystemDpi } from '../utils/dpi';
import { pruneUnsupportedAnnotations } from '../annotations/migrate';
import { DEFAULT_APP_FONT } from './fonts';
import {
  isDarkReadingTint,
  normalizeReadingTint,
  type ReadingTintMode,
} from './reading-tint';
import {
  DEFAULT_GUIDES_SETTINGS,
  normalizeGuidesSettings,
  type GuidesSettings,
} from './guides-config';

import {
  CustomToolbarSlot,
  createCustomToolbarSlot,
  extractToolOptionsSnapshot,
  extractToolSettingsSnapshot,
  getGroupSettingKeys,
  getToolSettingKeys,
  getToolSettingsGroup,
  insertSlotInOrder,
  isCustomToolbarSlotId,
  normalizeToolbarOrder,

} from './toolbar-slots';

export interface ToolbarLayoutItem {
  id: string;
  tool: ToolType;
  visible: boolean;
  customSlot?: CustomToolbarSlot;
}

const TOOLBAR_LAYOUT_KEY = 'veditor_toolbar_layout';

const DEFAULT_SHAPE_TOOL_SETTINGS: ShapeToolSettings = {
  shapeColor: '#ef4444',
  shapeFillColor: 'transparent',
  shapeFillOpacity: 1.0,
  shapeWidth: 2,
  shapeOutline: true,
  shapeHighlightMode: false,
  shapeStyle: 'solid',
  shapeCornerRadius: 0,
  rectangleSquareMode: false,
  ellipseCircleMode: false,
};

const SHAPE_SETTING_KEYS: ReadonlyArray<keyof ShapeToolSettings> = [
  'shapeColor',
  'shapeFillColor',
  'shapeFillOpacity',
  'shapeWidth',
  'shapeOutline',
  'shapeHighlightMode',
  'shapeStyle',
  'shapeCornerRadius',
  'rectangleSquareMode',
  'ellipseCircleMode',
];

function extractShapePatch(source: Partial<ToolSettings> | undefined): Partial<ShapeToolSettings> {
  const out: Partial<ShapeToolSettings> = {};
  if (!source) return out;
  for (const key of SHAPE_SETTING_KEYS) {
    if (source[key] !== undefined) {
      (out as Record<string, unknown>)[key] = source[key];
    }
  }
  return out;
}

function createDefaultShapeToolSettingsMap(
  seed: Partial<ShapeToolSettings> = DEFAULT_SHAPE_TOOL_SETTINGS
): Record<ShapeToolType, ShapeToolSettings> {
  const base: ShapeToolSettings = { ...DEFAULT_SHAPE_TOOL_SETTINGS, ...extractShapePatch(seed) };
  const map = {} as Record<ShapeToolType, ShapeToolSettings>;
  for (const tool of SHAPE_TOOLS) {
    map[tool] = { ...base };
  }
  return map;
}

const GLOBAL_INPUT_TOOL_SETTING_KEYS: ReadonlyArray<keyof ToolSettings> = [
  'palmRejectionEnabled',
  'stylusInvertedEraserEnabled',
  'touchPanEnabled',
  'spacebarBehavior',
];

type BuiltinToolSnapshotMap = Record<
  string,
  {
    settings: Partial<ToolSettings>;
    options?: Partial<Record<ToolOptionKey, boolean>>;
  }
>;

type TabSlotOverride = {
  settings: Partial<ToolSettings>;
  options?: Partial<Record<ToolOptionKey, boolean>>;
};

type TabSlotOverrideMap = Record<string, TabSlotOverride>;

export interface TabToolState {
  activeTool: ToolType;
  activeToolbarSlotId: string | null;
  textOnlySelection: boolean;
  toolSettings: ToolSettings;
  builtinToolSnapshots: BuiltinToolSnapshotMap;
  slotOverrides: TabSlotOverrideMap;
}

function createDefaultToolSettings(): ToolSettings {
  return {
    penColor: '#4f46e5',
    penWidth: 3,
    penOpacity: 1,
    penMode: 'pressure',
    penPresets: {},
    highlighterColor: '#fef08a',
    highlighterWidth: 20,
    highlighterBlendMode: 'multiply',
    highlighterStraightLine: false,
    highlighterTipShape: 'round',
    highlighterOpacity: 0.3,
    highlighterCursor: 'rectangle',
    eraserMode: 'stroke',
    eraserWidth: 24,
    eraserCursor: 'circle',
    shapeColor: '#ef4444',
    shapeFillColor: 'transparent',
    shapeFillOpacity: 1.0,
    shapeWidth: 2,
    shapeOutline: true,
    shapeHighlightMode: false,
    shapeStyle: 'solid',
    shapeCornerRadius: 0,
    rectangleSquareMode: false,
    ellipseCircleMode: false,
    shapeToolSettings: createDefaultShapeToolSettingsMap(),
    textColor: '#111827',
    textBgColor: 'transparent',
    fontSize: 16,
    fontFamily: DEFAULT_APP_FONT,
    textAlign: 'left',
    measureMode: 'measure-distance',
    measureUnit: 'mm',
    measureScale: 1.0,
    highlighterPressureEnabled: true,
    mousePressureSimulation: true,
    pressureCurve: 'linear',
    pressureStrength: 'balanced',
    strokeSmoothing: 'subtle',
    palmRejectionEnabled: true,
    stylusInvertedEraserEnabled: true,
    touchPanEnabled: true,
    spacebarBehavior: 'toggle-pan',
    drawingCursor: 'pen',
    stampPreset: 'APPROVED',
    noteColor: '#ebd09e',
    noteTextColor: '#3b2f1e',
    noteFontSize: 24,
    noteAuthor: '',
    linkColor: '#2563eb',
    linkStyle: 'button',
    linkFontSize: 11,
    linkBorderWidth: 1,
    linkBorderStyle: 'solid',
    linkCornerRadius: 6,
    linkFontWeight: 'bold',
    linkTextAlign: 'left',
    linkIcon: 'auto',
    linkIconPosition: 'left',
    linkShadow: false,
    latexColor: '#111827',
    latexFontSize: 22,
    latexDisplayMode: true,
    latexBgColor: 'transparent',
    snapAngle15: {},
    connectLines: {},
  };
}

function cloneToolSettings(src: ToolSettings): ToolSettings {
  return structuredClone(src);
}

function applySnapshotsToToolSettings(
  toolSettings: ToolSettings,
  snapshots: BuiltinToolSnapshotMap
): void {
  for (const [group, snap] of Object.entries(snapshots)) {
    Object.assign(toolSettings, structuredClone(snap.settings));
    if (snap.options) {
      const nextSnap15 = { ...toolSettings.snapAngle15 };
      const nextConnect = { ...toolSettings.connectLines };
      for (const segTool of SEGMENT_TOOLS) {
        if (getToolSettingsGroup(segTool) === group) {
          if (snap.options.snapAngle15 !== undefined) nextSnap15[segTool] = snap.options.snapAngle15;
          if (snap.options.connectLines !== undefined) nextConnect[segTool] = snap.options.connectLines;
        }
      }
      toolSettings.snapAngle15 = nextSnap15;
      toolSettings.connectLines = nextConnect;
    }
  }
}

export type StoreChangeHint = { kind: 'ui-only' } | {
  kind: 'incremental-annotation';
  pageIndex: number;
  annotation: Annotation;
};

export const DEFAULT_AUTORECOVER_INTERVAL_MINUTES = 5;
export const MIN_AUTORECOVER_INTERVAL_MINUTES = 1;
export const MAX_AUTORECOVER_INTERVAL_MINUTES = 30;

export function clampAutoRecoverIntervalMinutes(value: unknown): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return DEFAULT_AUTORECOVER_INTERVAL_MINUTES;
  return Math.max(
    MIN_AUTORECOVER_INTERVAL_MINUTES,
    Math.min(MAX_AUTORECOVER_INTERVAL_MINUTES, Math.round(num))
  );
}

export type StoreListener = () => void;

class StateStore {
  // Document State
  private _activeDocument: DocumentSession | null = null;
  private _documentTabs: Array<{ id: string; name: string }> = [];
  private _openDocuments: Map<string, DocumentSession> = new Map();
  private _closeTabListeners: Set<(tabId: string, closedDoc?: DocumentSession) => void> = new Set();
  private _beforeDocumentChangeListeners: Set<(outgoingDoc: DocumentSession | null, nextDocId: string | null) => void> = new Set();

  // Navigation & Viewport State
  private _zoom: number = 1.0;
  private _viewMode: ViewMode = 'continuous';
  private _activePageIndex: number = 0;
  /** Per-document user rotations: docId -> (pageIndex -> degrees). */
  private _pageRotationsByDoc: Map<string, Record<number, number>> = new Map();
  /**
   * True while main.ts is rebuilding layout for a tab switch. Viewport scroll
   * tracking must not overwrite the restored page in this window.
   */
  private _docSwitching: boolean = false;
  /**
   * True while a focal-anchored zoom step (double-click, marquee) is applying
   * its scroll correction. Suppresses the intermediate scroll pass so one
   * layout + mount pass happens instead of two.
   */
  private _zoomAdjusting: boolean = false;

  // Tool State
  private _activeTool: ToolType = 'pen';
  private _defaultActiveTool: ToolType = 'pen';
  private _toolSettings: ToolSettings = createDefaultToolSettings();
  private _defaultToolSettings: ToolSettings = createDefaultToolSettings();
  /** Independent per-tab tool state keyed by tab/document session ID (in-memory only). */
  private _tabToolStates: Map<string, TabToolState> = new Map();

  // App Settings
  private _appSettings: AppSettings = {
    theme: 'system',
    uiTheme: 'default',
    neoBrutalistPalette: 'classic',
    accentColor: '#6366f1',
    language: 'en',
    backgroundPattern: 'none',
    autoRecoverEnabled: true,
    autoRecoverIntervalMinutes: DEFAULT_AUTORECOVER_INTERVAL_MINUTES,
    hardwareAcceleration: true,
    maxRenderBufferPages: 2,
    showPageShadows: true,
    defaultZoomMode: 'fitWidth',
    defaultViewMode: 'continuous',
    uiDensity: 'comfortable',
    numberFont: 'mono',
    smoothScroll: true,
    invertDocumentOled: false,
    readingTint: 'normal',
    guides: { ...DEFAULT_GUIDES_SETTINGS },
    autoHideHeaderInFullscreen: true,
    targetDPI: 150,
    toolbarDock: 'top',
    toolbarEdgeBar: false,
    toolbarPopoverTrigger: 'double-click',
    windowControlsMode: 'auto',
    tabDisplayMode: 'auto',
    toolIconStyle: 'colored',
    customPalette: [],
    removedDefaultColors: [],
    checkUpdatesOnStartup: true
  };

  // Selection & Clipboard State
  private _selectedAnnotationIds: Set<string> = new Set();
  private _clipboardAnnotations: Annotation[] = [];
  private _clipboardText: string = '';
  private _preferInternalClipboard: boolean = false;
  /** Pages highlighted in the thumbnail list; cleared on document switch. */
  private _selectedPageIndices: Set<number> = new Set();
  private _pageClipboard: PageClipboard | null = null;
  /**
   * When true, programmatic selection (annotation creation/recognition) must
   * not surface contextual panels (floating props bar / inspector). Set while
   * the app selects a freshly created annotation so creation stays
   * non-intrusive; cleared immediately after.
   */
  private _suppressAutoPanels: boolean = false;

  // Search & PDF Text Selection State
  private _searchMatches: PdfSearchMatch[] = [];
  private _activeSearchMatchIndex: number = -1;
  private _searchQuery: string = '';
  private _textSelection: PdfTextSelection | null = null;

  // Toolbar customization
  private _toolbarOrder: string[] = [...DEFAULT_TOOLBAR_ORDER];
  private _toolbarHidden: string[] = initialHidden();
  private _customToolbarSlots: CustomToolbarSlot[] = [];
  private _activeToolbarSlotId: string | null = null;
  private _tabSlotOverrides: TabSlotOverrideMap = {};
  // Restart preferences are separate from both shared presets and live tabs.
  private _workingSlots: TabSlotOverrideMap = {};
  private _startupSlots: TabSlotOverrideMap = {};
  private _lastToolId?: string;
  private _startupSlotId: string | null = null;
  private _savedTools = createDefaultToolSettings();
  private _builtinToolSnapshots: BuiltinToolSnapshotMap = {};

  // UI Panels State
  private _sidebarOpen: boolean = false;
  private _activeSidebarTab: SidebarTab = 'thumbnails';
  private _propertiesPanelOpen: boolean = false;
  private _focusMode: boolean = false;
  private _viewControlsCollapsed: boolean = true;
  private _commandPaletteOpen: boolean = false;
  private _shortcutsModalOpen: boolean = false;
  private _settingsModalOpen: boolean = false;
  private _signatureModalOpen: boolean = false;
  private _scratchpadOpen: boolean = false;
  private _scratchpadMinimized: boolean = false;
  private _rulerOpen: boolean = false;

  // Listeners
  private _listeners: Set<StoreListener> = new Set();
  private _lastChangeHint: StoreChangeHint | null = null;

  constructor() {
    // Load persisted settings from localStorage if available
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const savedTools = localStorage.getItem('veditor_tool_settings');
        if (savedTools) {
          const parsedTools = JSON.parse(savedTools) as Partial<ToolSettings>;
          const legacyShapeSeed = extractShapePatch(parsedTools);
          const normalizedShapes = createDefaultShapeToolSettingsMap(legacyShapeSeed);
          if (parsedTools.shapeToolSettings && typeof parsedTools.shapeToolSettings === 'object') {
            for (const shapeTool of SHAPE_TOOLS) {
              const savedPerShape = parsedTools.shapeToolSettings[shapeTool];
              if (savedPerShape && typeof savedPerShape === 'object') {
                normalizedShapes[shapeTool] = {
                  ...normalizedShapes[shapeTool],
                  ...extractShapePatch(savedPerShape),
                };
              }
            }
          }
          this._toolSettings = {
            ...this._toolSettings,
            ...parsedTools,
            highlighterPressureEnabled: highlighterPressure(parsedTools),
            penMode:
              parsedTools.penMode ?? (parsedTools.pressureSensitivityEnabled === false ? 'basic' : 'pressure'),
            shapeToolSettings: normalizedShapes,
          };
          if (this._toolSettings.noteAuthor === 'Kia Gh') {
            this._toolSettings.noteAuthor = '';
          }
        }
        const savedApp = localStorage.getItem('veditor_app_settings');
        if (savedApp) {
          const parsed = JSON.parse(savedApp) as Record<string, unknown>;
          // Migrate the retired `retinaRendering` boolean to `targetDPI`.
          if (parsed.targetDPI === undefined && parsed.retinaRendering !== undefined) {
            parsed.targetDPI = parsed.retinaRendering === false ? 72 : getSystemDpi();
          }
          delete parsed.retinaRendering;
          // Migrate the retired global snap/connect flags to per-tool options.
          if (parsed.snapAngle15 !== undefined || parsed.connectLines !== undefined) {
            const legacySnap = parsed.snapAngle15 === true;
            const legacyConnect = parsed.connectLines === true;
            const snap = { ...this._toolSettings.snapAngle15 };
            const connect = { ...this._toolSettings.connectLines };
            for (const tool of SEGMENT_TOOLS) {
              if (snap[tool] === undefined) snap[tool] = legacySnap;
              if (connect[tool] === undefined) connect[tool] = legacyConnect;
            }
            this._toolSettings = { ...this._toolSettings, snapAngle15: snap, connectLines: connect };
            delete parsed.snapAngle15;
            delete parsed.connectLines;
          }
          this._appSettings = { ...this._appSettings, ...parsed } as AppSettings;
          this._appSettings.autoRecoverEnabled =
            typeof this._appSettings.autoRecoverEnabled === 'boolean'
              ? this._appSettings.autoRecoverEnabled
              : true;
          this._appSettings.autoRecoverIntervalMinutes = clampAutoRecoverIntervalMinutes(
            this._appSettings.autoRecoverIntervalMinutes
          );
          this._appSettings.readingTint = normalizeReadingTint(
            this._appSettings.readingTint,
            Boolean(this._appSettings.invertDocumentOled)
          );
          this._appSettings.invertDocumentOled = isDarkReadingTint(this._appSettings.readingTint);
          this._appSettings.guides = normalizeGuidesSettings(this._appSettings.guides);
          if (
            this._appSettings.tabDisplayMode !== 'auto' &&
            this._appSettings.tabDisplayMode !== 'dropdown'
          ) {
            this._appSettings.tabDisplayMode = 'auto';
          }
          if (!isToolIconStyle(this._appSettings.toolIconStyle)) {
            this._appSettings.toolIconStyle = 'colored';
          }
          if (!isUIThemeId(this._appSettings.uiTheme)) {
            this._appSettings.uiTheme = 'default';
          }
          if (typeof this._appSettings.noirAccent !== 'string' || !/^#[a-f0-9]{6}$/i.test(this._appSettings.noirAccent)) {
            delete this._appSettings.noirAccent;
          }
          if (!isNeoBrutalistPaletteId(this._appSettings.neoBrutalistPalette)) {
            this._appSettings.neoBrutalistPalette = 'classic';
          }
        }
      }
    } catch (e) {
      console.warn('Failed to load settings from localStorage:', e);
    }

    // Load persisted toolbar layout + custom tool slots (unknown ids dropped, new tools appended).
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const savedLayout = localStorage.getItem(TOOLBAR_LAYOUT_KEY);
        const profiles = readToolbarProfiles(savedLayout);
        if (profiles) {
          this.loadProfile(profiles[0]);
          this._otherProfiles = profiles.slice(1);
        }
      }
    } catch (e) {
      console.warn('Failed to load toolbar layout from localStorage:', e);
    }
    const last = this.toolbarLayout.find(item => item.visible && item.id === this._lastToolId);
    if (last) {
      this._activeTool = last.tool;
      this._startupSlotId = last.customSlot?.id ?? null;
    } else if (this._toolbarHidden.includes(this._activeTool)) this._activeTool = 'hand';
    this._savedTools = cloneToolSettings(this._toolSettings);
    this._defaultActiveTool = this._activeTool;
    this._defaultToolSettings = cloneToolSettings(this._toolSettings);
  }

  public subscribe(listener: StoreListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /**
   * Broadcast to subscribers. Public because `HistoryManager` mutates
   * document state through its own undo stack and then has to announce it;
   * every mutator on this class calls it too.
   *
   * Callers reached from inside a listener must make sure their own work is
   * idempotent, or the notification loops back on itself.
   */
  public get lastChangeHint(): StoreChangeHint | null {
    return this._lastChangeHint;
  }

  public notify(hint?: StoreChangeHint) {
    const prevHint = this._lastChangeHint;
    this._lastChangeHint = hint ?? null;
    try {
      for (const listener of this._listeners) {
        try {
          listener();
        } catch (err) {
          console.error('Error in store listener:', err);
        }
      }
    } finally {
      this._lastChangeHint = prevHint;
    }
  }

  // Getters
  get activeDocument() { return this._activeDocument; }
  get isActiveDocumentReadOnly(): boolean { return Boolean(this._activeDocument?.readOnly); }
  get documentTabs() { return this._documentTabs; }
  get openDocuments() { return this._openDocuments; }
  get zoom() { return this._zoom; }
  get viewMode() { return this._viewMode; }
  get activePageIndex() { return this._activePageIndex; }
  /** Rotations for the currently active document (empty when none). */
  get pageRotations(): Record<number, number> {
    if (!this._activeDocument) return {};
    let rec = this._pageRotationsByDoc.get(this._activeDocument.id);
    if (!rec) {
      rec = {};
      this._pageRotationsByDoc.set(this._activeDocument.id, rec);
    }
    return rec;
  }
  get isDocSwitching() { return this._docSwitching; }
  public beginDocSwitch() { this._docSwitching = true; }
  public endDocSwitch() { this._docSwitching = false; }
  get isZoomAdjusting() { return this._zoomAdjusting; }
  public beginZoomAdjust() { this._zoomAdjusting = true; }
  public endZoomAdjust() { this._zoomAdjusting = false; }
  get activeTool() { return this._activeTool; }
  get activeToolbarSlotId() { return this._activeToolbarSlotId; }
  get customToolbarSlots(): CustomToolbarSlot[] { return this._customToolbarSlots; }
  public getCustomToolbarSlot(id: string): CustomToolbarSlot | undefined {
    return this._customToolbarSlots.find((s) => s.id === id);
  }
  /**
   * Returns a custom toolbar slot merged with the active tab's working
   * overrides (if any), keeping global preset definitions untouched.
   */
  public getEffectiveCustomToolbarSlot(id: string): CustomToolbarSlot | undefined {
    const slot = this.getCustomToolbarSlot(id);
    if (!slot || !this._activeDocument) return slot;
    const ov = this._tabSlotOverrides[id];
    if (!ov) return slot;
    return {
      ...slot,
      settings: { ...slot.settings, ...ov.settings },
      ...(slot.options || ov.options ? { options: { ...(slot.options ?? {}), ...(ov.options ?? {}) } } : {}),
    };
  }
  get toolSettings() { return this._toolSettings; }
  /**
   * Returns built-in tool settings (unaffected by an active custom toolbar slot)
   * so built-in toolbar indicators always reflect their own independent settings.
   */
  public getBuiltinToolSettings(): ToolSettings {
    if (!this._activeToolbarSlotId) return this._toolSettings;
    const preservedShapeMap = this._toolSettings.shapeToolSettings;
    const merged: ToolSettings = { ...this._toolSettings };
    for (const snap of Object.values(this._builtinToolSnapshots)) {
      Object.assign(merged, snap.settings);
    }
    merged.shapeToolSettings = preservedShapeMap;
    return merged;
  }

  /**
   * Returns a built-in shape tool's independent settings (unaffected by other
   * shapes or by an active custom toolbar slot).
   */
  public getShapeToolSettings(shapeTool: ShapeToolType): ShapeToolSettings {
    const saved = this._toolSettings.shapeToolSettings?.[shapeTool];
    const snap = this._builtinToolSnapshots[shapeTool]?.settings;
    return {
      ...DEFAULT_SHAPE_TOOL_SETTINGS,
      ...extractShapePatch(saved),
      ...extractShapePatch(snap),
    };
  }

  /**
   * Returns effective settings for a shape tool or a specific custom slot of
   * that shape tool.
   */
  public getEffectiveShapeSettings(
    shapeTool: ShapeToolType,
    slotId?: string | null
  ): ShapeToolSettings {
    const base = this.getShapeToolSettings(shapeTool);
    if (slotId) {
      const slot = this.getEffectiveCustomToolbarSlot(slotId);
      if (slot && slot.tool === shapeTool) {
        return { ...base, ...extractShapePatch(slot.settings) };
      }
    }
    return base;
  }

  /**
   * Returns active drawing settings for a given shape tool (respecting the
   * currently active custom toolbar slot when it matches `shapeTool`).
   */
  public getActiveShapeSettings(shapeTool: ShapeToolType): ShapeToolSettings {
    if (this._activeToolbarSlotId) {
      const slot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
      if (slot && slot.tool === shapeTool) {
        return this.getEffectiveShapeSettings(shapeTool, slot.id);
      }
    }
    return this.getShapeToolSettings(shapeTool);
  }

  /**
   * Updates settings for a single shape tool (or a specific custom shape slot)
   * without affecting any other shape tool.
   */
  public updateShapeToolSettings(
    shapeTool: ShapeToolType,
    patch: Partial<ShapeToolSettings>,
    slotId?: string | null
  ): void {
    const cleanPatch = extractShapePatch(patch);
    if (Object.keys(cleanPatch).length === 0) return;

    const targetSlot = slotId ? this.getCustomToolbarSlot(slotId) : undefined;
    if (targetSlot && targetSlot.tool === shapeTool) {
      if (this._activeDocument) {
        const prevOv = this._tabSlotOverrides[targetSlot.id];
        this._tabSlotOverrides[targetSlot.id] = {
          settings: { ...(prevOv?.settings ?? {}), ...cleanPatch },
          ...(prevOv?.options ? { options: { ...prevOv.options } } : {}),
        };
        if (this._activeToolbarSlotId === targetSlot.id) {
          this._toolSettings = { ...this._toolSettings, ...cleanPatch };
        }
        this.rememberSlot(targetSlot.id, { settings: cleanPatch });
        this.notify();
        return;
      }
      this.updateCustomToolbarSlot(targetSlot.id, { settings: cleanPatch });
      return;
    }

    const nextForShape: ShapeToolSettings = {
      ...this.getShapeToolSettings(shapeTool),
      ...cleanPatch,
    };
    const nextMap: Partial<Record<ShapeToolType, Partial<ShapeToolSettings>>> = {
      ...(this._toolSettings.shapeToolSettings ?? createDefaultShapeToolSettingsMap()),
      [shapeTool]: nextForShape,
    };
    const mirrorActive = !this._activeToolbarSlotId && this._activeTool === shapeTool;
    this._toolSettings = {
      ...this._toolSettings,
      ...(mirrorActive ? cleanPatch : {}),
      shapeToolSettings: nextMap,
    };
    if (this._builtinToolSnapshots[shapeTool]) {
      this._builtinToolSnapshots[shapeTool] = {
        ...this._builtinToolSnapshots[shapeTool],
        settings: {
          ...this._builtinToolSnapshots[shapeTool].settings,
          ...cleanPatch,
        },
      };
    }
    this.persistToolSettingsSafe(cleanPatch, shapeTool);
    if (!this._activeDocument) {
      this._defaultToolSettings = cloneToolSettings(this.getBuiltinToolSettings());
    }
    if (this._customToolbarSlots.length > 0) {
      this.persistToolbarLayout();
    }
    this.notify();
  }
  get appSettings() { return this._appSettings; }
  get selectedAnnotationIds() { return this._selectedAnnotationIds; }
  /** Selected annotations in document paint order, independent of selection order. */
  get selectedAnnotations(): Annotation[] {
    const items: Annotation[] = [];
    if (!this._activeDocument || !this._selectedAnnotationIds.size) return items;
    for (const page in this._activeDocument.annotations) {
      for (const item of this._activeDocument.annotations[page]) {
        if (this._selectedAnnotationIds.has(item.id)) items.push(item);
      }
      if (items.length === this._selectedAnnotationIds.size) break;
    }
    return items;
  }
  get clipboardAnnotations() { return this._clipboardAnnotations; }
  get clipboardText() { return this._clipboardText; }
  get preferInternalClipboard() { return this._preferInternalClipboard; }
  /**
   * Per-tool drawing option (`snapAngle15` / `connectLines`). Defaults to off
   * for any tool the user has not toggled.
   */
  public toolOption(tool: ToolType, key: ToolOptionKey): boolean {
    const g = this.guidesSettings;
    if (!g.enabled) return false;
    const explicit = this._toolSettings[key]?.[tool];
    if (explicit !== undefined) return explicit === true;
    return key === 'snapAngle15' ? g.defaultSnapAngle15 : g.defaultConnectLines;
  }
  /** Persists a per-tool drawing option through the normal settings save path. */
  public setToolOption(tool: ToolType, key: ToolOptionKey, value: boolean): void {
    const next = { ...(this._toolSettings[key] || {}), [tool]: value };
    this.updateToolSettings({ [key]: next } as Partial<ToolSettings>);
  }

  /**
   * Updates a segment option (`snapAngle15` / `connectLines`) for a custom
   * toolbar slot. When a document tab is open, keeps the change scoped to the
   * active tab's working configuration instead of mutating the shared preset.
   */
  public setCustomSlotOption(slotId: string, key: ToolOptionKey, value: boolean): void {
    const slot = this.getCustomToolbarSlot(slotId);
    if (!slot || !SEGMENT_TOOLS.includes(slot.tool)) return;
    if (this._activeDocument) {
      const prevOv = this._tabSlotOverrides[slotId];
      this._tabSlotOverrides[slotId] = {
        settings: { ...(prevOv?.settings ?? {}) },
        options: { ...(prevOv?.options ?? {}), [key]: value },
      };
      if (this._activeToolbarSlotId === slotId) {
        const next = { ...(this._toolSettings[key] || {}), [slot.tool]: value };
        this._toolSettings = { ...this._toolSettings, [key]: next } as ToolSettings;
      }
      this.rememberSlot(slotId, { settings: {}, options: { [key]: value } });
      this.notify();
      return;
    }
    this.updateCustomToolbarSlot(slotId, { options: { [key]: value } });
    if (this._activeToolbarSlotId === slotId) {
      this.setToolOption(slot.tool, key, value);
    }
  }
  get readingTint(): ReadingTintMode {
    return normalizeReadingTint(this._appSettings.readingTint, this._appSettings.invertDocumentOled);
  }
  get guidesSettings(): GuidesSettings {
    return normalizeGuidesSettings(this._appSettings.guides);
  }
  get suppressAutoPanels() { return this._suppressAutoPanels; }
  public setSuppressAutoPanels(value: boolean) { this._suppressAutoPanels = value; }
  get searchMatches() { return this._searchMatches; }
  get activeSearchMatchIndex() { return this._activeSearchMatchIndex; }
  get searchQuery() { return this._searchQuery; }
  get textSelection() { return this._textSelection; }
  get sidebarOpen() { return this._sidebarOpen; }
  get activeSidebarTab() { return this._activeSidebarTab; }
  get propertiesPanelOpen() { return this._propertiesPanelOpen; }
  get focusMode() { return this._focusMode; }
  get viewControlsCollapsed() { return this._viewControlsCollapsed; }
  get commandPaletteOpen() { return this._commandPaletteOpen; }
  get shortcutsModalOpen() { return this._shortcutsModalOpen; }
  get settingsModalOpen() { return this._settingsModalOpen; }
  get signatureModalOpen() { return this._signatureModalOpen; }
  get scratchpadOpen() { return this._scratchpadOpen; }
  get scratchpadMinimized() { return this._scratchpadMinimized; }
  get rulerOpen() { return this._rulerOpen; }

  // Setters & Actions
  public onTabClosed(listener: (tabId: string, closedDoc?: DocumentSession) => void) {
    this._closeTabListeners.add(listener);
    return () => this._closeTabListeners.delete(listener);
  }

  /**
   * Fires synchronously BEFORE the active document changes (tab switch, open,
   * close, landing page, or close-all) while the outgoing document and its
   * history context are still active.
   */
  public onBeforeDocumentChange(
    listener: (outgoingDoc: DocumentSession | null, nextDocId: string | null) => void
  ) {
    this._beforeDocumentChangeListeners.add(listener);
    return () => this._beforeDocumentChangeListeners.delete(listener);
  }

  private notifyBeforeDocumentChange(nextDocId: string | null): void {
    const outgoingDoc = this._activeDocument;
    for (const listener of this._beforeDocumentChangeListeners) {
      try {
        listener(outgoingDoc, nextDocId);
      } catch (e) {
        console.error('Error in beforeDocumentChange listener:', e);
      }
    }
  }

  private persistActiveSessionId(docId: string | null): void {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        if (docId) {
          sessionStorage.setItem('veditor:active-doc-id', docId);
        } else {
          sessionStorage.removeItem('veditor:active-doc-id');
        }
      }
    } catch (_) {}
  }

  private saveActiveTabToolState(): void {
    const id = this._activeDocument?.id;
    if (!id) return;
    this._tabToolStates.set(id, {
      activeTool: this._activeTool,
      activeToolbarSlotId: this._activeToolbarSlotId,
      textOnlySelection: this.textOnlySelection,
      toolSettings: cloneToolSettings(this._toolSettings),
      builtinToolSnapshots: structuredClone(this._builtinToolSnapshots),
      slotOverrides: structuredClone(this._tabSlotOverrides),
    });
  }

  private createDefaultTabToolState(readOnly: boolean): TabToolState {
    const toolSettings = cloneToolSettings(this._defaultToolSettings);
    const activeTool: ToolType = readOnly
      ? 'select'
      : this._toolbarHidden.includes(this._defaultActiveTool)
        ? 'hand'
        : this._defaultActiveTool;
    if (isShapeTool(activeTool)) {
      const shapeSettings = toolSettings.shapeToolSettings?.[activeTool];
      if (shapeSettings) {
        Object.assign(toolSettings, extractShapePatch(shapeSettings));
      }
    }
    return {
      activeTool,
      activeToolbarSlotId: readOnly || !this._activeDocument || this._toolbarHidden.includes(this._startupSlotId ?? '')
        ? null : this._startupSlotId,
      textOnlySelection: false,
      toolSettings,
      builtinToolSnapshots: {},
      slotOverrides: structuredClone(this._startupSlots),
    };
  }

  private layerCustomSlotSettings(slot: CustomToolbarSlot): {
    toolSettings: ToolSettings;
    activeTool: ToolType;
  } {
    const shapeBaseline = isShapeTool(slot.tool) ? this.getShapeToolSettings(slot.tool) : {};
    const nextSettings: ToolSettings = {
      ...this._toolSettings,
      ...shapeBaseline,
      ...structuredClone(slot.settings),
    };
    if (slot.options && SEGMENT_TOOLS.includes(slot.tool)) {
      nextSettings.snapAngle15 = {
        ...nextSettings.snapAngle15,
        ...(slot.options.snapAngle15 !== undefined ? { [slot.tool]: slot.options.snapAngle15 } : {}),
      };
      nextSettings.connectLines = {
        ...nextSettings.connectLines,
        ...(slot.options.connectLines !== undefined ? { [slot.tool]: slot.options.connectLines } : {}),
      };
    }
    const activeTool: ToolType =
      slot.tool === 'measure-distance'
        ? (slot.settings.measureMode || 'measure-distance')
        : slot.tool;
    return { toolSettings: nextSettings, activeTool };
  }

  private applyTabToolState(state: TabToolState, readOnly: boolean): void {
    this._toolSettings = cloneToolSettings(state.toolSettings);
    this._builtinToolSnapshots = structuredClone(state.builtinToolSnapshots);
    this._tabSlotOverrides = structuredClone(state.slotOverrides);
    this._activeTool = state.activeTool;
    this._activeToolbarSlotId = state.activeToolbarSlotId;
    this.textOnlySelection = state.textOnlySelection;

    if (readOnly) {
      if (this._activeToolbarSlotId !== null) {
        const prevSlot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
        this._activeToolbarSlotId = null;
        if (prevSlot) this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(prevSlot.tool));
      }
      if (this._activeTool !== 'select' && this._activeTool !== 'hand') {
        this._activeTool = 'select';
        this.textOnlySelection = false;
      }
      return;
    }

    if (this._activeToolbarSlotId !== null) {
      const slot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
      if (!slot) {
        this._activeToolbarSlotId = null;
        this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(this._activeTool));
      } else {
        // Reconcile any explicit shared preset edits with this tab's local working
        // overrides while preserving built-in snapshots and local overrides.
        const effectiveSlot = this.getEffectiveCustomToolbarSlot(slot.id) ?? slot;
        if (!this._builtinToolSnapshots[getToolSettingsGroup(slot.tool)]) this.captureBuiltinSnapshotForGroup(slot.tool);
        this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(slot.tool));
        const { toolSettings, activeTool } = this.layerCustomSlotSettings(effectiveSlot);
        this._toolSettings = toolSettings;
        this._activeTool = activeTool;
      }
    } else if (isShapeTool(this._activeTool)) {
      const shapeSettings = this.getShapeToolSettings(this._activeTool);
      this._toolSettings = { ...this._toolSettings, ...shapeSettings };
    }
  }

  private restoreTabToolState(doc: DocumentSession | null): void {
    if (!doc) {
      this.applyTabToolState(this.createDefaultTabToolState(false), false);
      return;
    }
    let state = this._tabToolStates.get(doc.id);
    if (!state) {
      state = this.createDefaultTabToolState(Boolean(doc.readOnly));
      this._tabToolStates.set(doc.id, state);
    }
    this.applyTabToolState(state, Boolean(doc.readOnly));
  }

  private syncGlobalInputPrefsAcrossTabs(partial: Partial<ToolSettings>): void {
    const globalPatch: Partial<ToolSettings> = {};
    let hasGlobal = false;
    for (const key of GLOBAL_INPUT_TOOL_SETTING_KEYS) {
      if (partial[key] !== undefined) {
        (globalPatch as Record<string, unknown>)[key] = partial[key];
        hasGlobal = true;
      }
    }
    if (!hasGlobal) return;
    this._defaultToolSettings = { ...this._defaultToolSettings, ...globalPatch };
    for (const tabState of this._tabToolStates.values()) {
      tabState.toolSettings = { ...tabState.toolSettings, ...globalPatch };
    }
  }

  public setActiveDocument(doc: DocumentSession | null) {
    const prevDocId = this._activeDocument?.id ?? null;
    const nextDocId = doc?.id ?? null;
    if (prevDocId !== nextDocId) {
      this.notifyBeforeDocumentChange(nextDocId);
    }
    if (this._activeDocument && prevDocId) {
      this._activeDocument.activePageIndex = this._activePageIndex;
      this._activeDocument.savedZoom = this._zoom;
      this._openDocuments.set(prevDocId, this._activeDocument);
      if (prevDocId !== nextDocId) {
        this.saveActiveTabToolState();
      }
    }

    this._activeDocument = doc;
    if (doc) {
      if (!doc.readOnly) recordOpen(doc.id);
      pruneUnsupportedAnnotations(doc);
      const existingDoc = this._openDocuments.get(doc.id);
      this._openDocuments.set(doc.id, doc);
      if (doc.pageRotations !== undefined) {
        if (existingDoc !== doc || !this._pageRotationsByDoc.has(doc.id)) {
          this.setPageRotationsForDoc(doc.id, doc.pageRotations);
        }
      } else if (existingDoc && existingDoc !== doc) {
        this._pageRotationsByDoc.delete(doc.id);
      }
      if (!this._documentTabs.some(t => t.id === doc.id)) {
        this._documentTabs.push({ id: doc.id, name: doc.name });
      }
      this._activePageIndex = doc.activePageIndex || 0;
      // Per-tab zoom restore: returning to a document brings back its own
      // zoom level instead of whatever the previously active tab used.
      if (typeof doc.savedZoom === 'number' && Number.isFinite(doc.savedZoom)) {
        this._zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, doc.savedZoom));
      }
      if (prevDocId !== nextDocId) {
        this.restoreTabToolState(doc);
      } else if (doc.readOnly) {
        if (this._activeToolbarSlotId !== null) {
          const prevSlot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
          this._activeToolbarSlotId = null;
          if (prevSlot) this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(prevSlot.tool));
        }
        if (this._activeTool !== 'select' && this._activeTool !== 'hand') {
          this._activeTool = 'select';
          this.textOnlySelection = false;
        }
      }
      if (!doc.readOnly) {
        this.persistActiveSessionId(doc.id);
      }
    } else {
      this._sidebarOpen = false;
      this.persistActiveSessionId(null);
      if (prevDocId !== null) {
        this.restoreTabToolState(null);
      }
    }
    this._viewControlsCollapsed = true;
    this._selectedAnnotationIds.clear();
    // Page indices are document-scoped; keeping them across a switch would
    // highlight unrelated pages in the next document.
    this._selectedPageIndices.clear();
    this._searchMatches = [];
    this._activeSearchMatchIndex = -1;
    this._searchQuery = '';
    this._textSelection = null;
    this.notify();
  }

  public addUserBookmark(pageIndex: number, title?: string, note?: string) {
    if (!this._activeDocument || this._activeDocument.readOnly) return;
    const list = [...(this._activeDocument.userBookmarks || [])];
    const cleanTitle = (title || '').trim() || `Page ${pageIndex + 1}`;
    const cleanNote = (note || '').trim();
    const existingIdx = list.findIndex(b => b.pageIndex === pageIndex && b.title === cleanTitle);
    const now = Date.now();
    if (existingIdx >= 0) {
      if (cleanNote && list[existingIdx].note !== cleanNote) {
        list[existingIdx] = { ...list[existingIdx], note: cleanNote, updatedAt: now };
        this._activeDocument.userBookmarks = list;
        this._activeDocument.lastModifiedAt = now;
        this._openDocuments.set(this._activeDocument.id, this._activeDocument);
        this.notify();
      }
      return;
    }
    list.push({
      id: `bm_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      title: cleanTitle,
      pageIndex,
      ...(cleanNote ? { note: cleanNote } : {}),
      createdAt: now,
      updatedAt: now
    });
    list.sort((a, b) => a.pageIndex - b.pageIndex || a.createdAt - b.createdAt);
    this._activeDocument.userBookmarks = list;
    this._activeDocument.lastModifiedAt = now;
    this._openDocuments.set(this._activeDocument.id, this._activeDocument);
    this.notify();
  }

  public updateUserBookmark(bookmarkId: string, patch: { title?: string; note?: string }) {
    if (!this._activeDocument || this._activeDocument.readOnly || !this._activeDocument.userBookmarks) return;
    const now = Date.now();
    let changed = false;
    this._activeDocument.userBookmarks = this._activeDocument.userBookmarks.map((bm) => {
      if (bm.id !== bookmarkId) return bm;
      const nextTitle = patch.title !== undefined ? (patch.title.trim() || bm.title) : bm.title;
      const nextNote = patch.note !== undefined ? patch.note.trim() : (bm.note || '');
      if (nextTitle === bm.title && nextNote === (bm.note || '')) return bm;
      changed = true;
      const updated = { ...bm, title: nextTitle, updatedAt: now };
      if (nextNote) {
        updated.note = nextNote;
      } else {
        delete updated.note;
      }
      return updated;
    });
    if (changed) {
      this._activeDocument.lastModifiedAt = now;
      this._openDocuments.set(this._activeDocument.id, this._activeDocument);
      this.notify();
    }
  }

  public removeUserBookmark(bookmarkId: string) {
    if (!this._activeDocument || this._activeDocument.readOnly || !this._activeDocument.userBookmarks) return;
    const prevLen = this._activeDocument.userBookmarks.length;
    this._activeDocument.userBookmarks = this._activeDocument.userBookmarks.filter(b => b.id !== bookmarkId);
    if (this._activeDocument.userBookmarks.length !== prevLen) {
      this._activeDocument.lastModifiedAt = Date.now();
    }
    this._openDocuments.set(this._activeDocument.id, this._activeDocument);
    this.notify();
  }

  public moveDocumentTab(sourceId: string, targetId: string) {
    const from = this._documentTabs.findIndex(tab => tab.id === sourceId);
    const to = this._documentTabs.findIndex(tab => tab.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const tabs = [...this._documentTabs];
    tabs.splice(to, 0, ...tabs.splice(from, 1));
    this._documentTabs = tabs;
    this.notify();
  }

  public switchDocumentTab(tabId: string) {
    if (this._activeDocument?.id === tabId) return;
    const targetDoc = this._openDocuments.get(tabId);
    if (!targetDoc) return;

    this.notifyBeforeDocumentChange(targetDoc.id);

    if (this._activeDocument) {
      this._activeDocument.activePageIndex = this._activePageIndex;
      this._activeDocument.savedZoom = this._zoom;
      this._openDocuments.set(this._activeDocument.id, this._activeDocument);
      this.saveActiveTabToolState();
    }

    this._activeDocument = targetDoc;
    if (!targetDoc.readOnly) recordOpen(tabId);
    this._activePageIndex = targetDoc.activePageIndex || 0;
    if (typeof targetDoc.savedZoom === 'number' && Number.isFinite(targetDoc.savedZoom)) {
      this._zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetDoc.savedZoom));
    }
    this.restoreTabToolState(targetDoc);
    if (!targetDoc.readOnly) {
      this.persistActiveSessionId(targetDoc.id);
    }
    this._selectedAnnotationIds.clear();
    this._selectedPageIndices.clear();
    this._searchMatches = [];
    this._activeSearchMatchIndex = -1;
    this._searchQuery = '';
    this._textSelection = null;
    this.notify();
  }

  public closeDocumentTab(tabId: string) {
    const isClosingActive = this._activeDocument?.id === tabId;
    if (isClosingActive) {
      const remaining = this._documentTabs.filter(t => t.id !== tabId);
      const nextDocId = remaining.length > 0 ? remaining[remaining.length - 1].id : null;
      this.notifyBeforeDocumentChange(nextDocId);
    }

    const closedDoc = this._openDocuments.get(tabId);
    this._documentTabs = this._documentTabs.filter(t => t.id !== tabId);
    this._openDocuments.delete(tabId);

    // Notify listeners BEFORE deleting per-doc rotations so tab-close autosave
    // flushes still capture any unsaved page rotations for `closedDoc`.
    for (const listener of this._closeTabListeners) {
      try {
        listener(tabId, closedDoc);
      } catch (e) {
        console.error('Error in closeTab listener:', e);
      }
    }
    this._pageRotationsByDoc.delete(tabId);
    this._tabToolStates.delete(tabId);

    if (isClosingActive) {
      if (this._documentTabs.length > 0) {
        const nextTab = this._documentTabs[this._documentTabs.length - 1];
        const nextDoc = this._openDocuments.get(nextTab.id) || null;
        this._activeDocument = nextDoc;
        this._activePageIndex = nextDoc?.activePageIndex || 0;
        if (nextDoc && typeof nextDoc.savedZoom === 'number' && Number.isFinite(nextDoc.savedZoom)) {
          this._zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextDoc.savedZoom));
        }
        this.restoreTabToolState(nextDoc);
        if (!nextDoc?.readOnly) {
          this.persistActiveSessionId(nextDoc?.id || null);
        }
      } else {
        this._activeDocument = null;
        this._activePageIndex = 0;
        this._sidebarOpen = false;
        this.persistActiveSessionId(null);
        this.restoreTabToolState(null);
      }
    }
    this._selectedAnnotationIds.clear();
    this._selectedPageIndices.clear();
    this._searchMatches = [];
    this._activeSearchMatchIndex = -1;
    this._searchQuery = '';
    this._textSelection = null;
    this.notify();
  }

  public closeAllDocumentTabs() {
    if (this._activeDocument) {
      this.notifyBeforeDocumentChange(null);
    }
    const closedEntries = Array.from(this._openDocuments.entries());
    this._documentTabs = [];
    this._openDocuments.clear();
    this._activeDocument = null;
    this._activePageIndex = 0;
    this._sidebarOpen = false;
    // Notify listeners BEFORE deleting per-doc rotations (matching closeDocumentTab)
    // while ensuring openDocuments/activeDocument already reflect the closed state.
    for (const [id, doc] of closedEntries) {
      for (const listener of this._closeTabListeners) {
        try {
          listener(id, doc);
        } catch (e) {
          console.error('Error in closeTab listener:', e);
        }
      }
    }
    this._pageRotationsByDoc.clear();
    this._tabToolStates.clear();
    this._selectedAnnotationIds.clear();
    this._selectedPageIndices.clear();
    this._searchMatches = [];
    this._activeSearchMatchIndex = -1;
    this._searchQuery = '';
    this._textSelection = null;
    this.persistActiveSessionId(null);
    this.restoreTabToolState(null);
    this.notify();
  }

  public setZoom(zoom: number) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    if (this._zoom !== clamped) {
      this._zoom = clamped;
      if (this._activeDocument) this._activeDocument.savedZoom = clamped;
      this.notify();
    }
  }

  public setViewMode(mode: ViewMode) {
    if (this._viewMode !== mode) {
      this._viewMode = mode;
      this.notify();
    }
  }

  public setActivePageIndex(index: number) {
    if (this._activePageIndex !== index) {
      this._activePageIndex = index;
      if (this._activeDocument) {
        this._activeDocument.activePageIndex = index;
      }
      // During a tab-switch layout rebuild, scroll tracking must stay silent
      // or the stale scrollTop clobbers the just-restored page.
      if (!this._docSwitching && !this._zoomAdjusting) {
        this.notify();
      }
    }
  }

  public getPageRotationsForDoc(docId: string): Record<number, number> {
    return this._pageRotationsByDoc.get(docId) ?? {};
  }

  public setPageRotationsForDoc(docId: string, rotations: Record<number, number>): void {
    const clean = normalizePageRotations(rotations);
    if (clean) {
      this._pageRotationsByDoc.set(docId, clean);
    } else {
      this._pageRotationsByDoc.delete(docId);
    }
    const openDoc = this._openDocuments.get(docId);
    if (openDoc) {
      if (clean) openDoc.pageRotations = { ...clean };
      else delete openDoc.pageRotations;
    }
  }

  public rotatePage(pageIndex: number, deltaDeg = 90) {
    const rotations = this.pageRotations;
    const current = rotations[pageIndex] || 0;
    // Normalize to [0,360) so -90 becomes 270 (consistent badge + geometry).
    rotations[pageIndex] = ((current + deltaDeg) % 360 + 360) % 360;
    if (this._activeDocument) {
      const normalized = normalizePageRotations(rotations);
      if (normalized) this._activeDocument.pageRotations = normalized;
      else delete this._activeDocument.pageRotations;
      this._activeDocument.lastModifiedAt = Date.now();
    }
    this.notify();
  }

  /** Rotates every page of the active document in a single update (one layout). */
  public rotateAllPages(deltaDeg = 90) {
    const doc = this._activeDocument;
    if (!doc) return;
    const rotations = this.pageRotations;
    for (let i = 0; i < doc.pageCount; i++) {
      const current = rotations[i] || 0;
      rotations[i] = ((current + deltaDeg) % 360 + 360) % 360;
    }
    const normalized = normalizePageRotations(rotations);
    if (normalized) doc.pageRotations = normalized;
    else delete doc.pageRotations;
    doc.lastModifiedAt = Date.now();
    this.notify();
  }

  private captureBuiltinSnapshotForGroup(tool: ToolType): void {
    const group = getToolSettingsGroup(tool);
    const sourceForGroup: ToolSettings = isShapeTool(tool)
      ? { ...this._toolSettings, ...this.getShapeToolSettings(tool) }
      : this._toolSettings;
    const settings = extractToolSettingsSnapshot(tool, sourceForGroup, true);
    const options = extractToolOptionsSnapshot(tool, this._toolSettings);
    this._builtinToolSnapshots[group] = {
      settings: { ...(this._builtinToolSnapshots[group]?.settings ?? {}), ...settings },
      ...(options ? { options: { ...(this._builtinToolSnapshots[group]?.options ?? {}), ...options } } : {}),
    };
  }

  private restoreBuiltinSnapshotForGroup(group: string): void {
    const snap = this._builtinToolSnapshots[group];
    if (!snap) return;
    this._toolSettings = { ...this._toolSettings, ...snap.settings };
    if (snap.options) {
      const nextSnap15 = { ...this._toolSettings.snapAngle15 };
      const nextConnect = { ...this._toolSettings.connectLines };
      for (const segTool of SEGMENT_TOOLS) {
        if (getToolSettingsGroup(segTool) === group) {
          if (snap.options.snapAngle15 !== undefined) nextSnap15[segTool] = snap.options.snapAngle15;
          if (snap.options.connectLines !== undefined) nextConnect[segTool] = snap.options.connectLines;
        }
      }
      this._toolSettings = {
        ...this._toolSettings,
        snapAngle15: nextSnap15,
        connectLines: nextConnect,
      };
    }
  }

  private rememberSlot(id: string, edit: TabSlotOverride): void {
    const prev = this._workingSlots[id];
    this._workingSlots[id] = {
      settings: { ...prev?.settings, ...edit.settings },
      ...(prev?.options || edit.options ? { options: { ...prev?.options, ...edit.options } } : {}),
    };
    this.persistToolbarLayout();
  }

  private rememberActiveTool(): void {
    if (this._activeDocument?.readOnly) return;
    const id = this._activeToolbarSlotId ?? this._activeTool;
    if (id === this._lastToolId || !this._toolbarOrder.includes(id) || this._toolbarHidden.includes(id)) return;
    this._lastToolId = id;
    this.persistToolbarLayout();
  }

  private persistToolSettingsSafe(patch: Partial<ToolSettings>, shape?: ShapeToolType): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        // A tab can still have old values for tools edited in another tab.
        // Persist only the changed fields so those other edits survive.
        const next = { ...this._savedTools, ...patch };
        if (shape) {
          const map = this._savedTools.shapeToolSettings;
          next.shapeToolSettings = { ...map, [shape]: { ...map?.[shape], ...extractShapePatch(patch) } };
        }
        localStorage.setItem('veditor_tool_settings', JSON.stringify(next));
        this._savedTools = next;
      }
    } catch (e) {
      console.warn('Failed to persist tool settings:', e);
    }
  }

  public setActiveTool(tool: ToolType, textOnly = false) {
    if (this._activeDocument?.readOnly && tool !== 'select' && tool !== 'hand') {
      return;
    }
    const hadSelection = this._selectedAnnotationIds.size > 0 || this._textSelection !== null;
    const textSelection = tool === 'select' && textOnly;
    let changed = this.textOnlySelection !== textSelection;
    this.textOnlySelection = textSelection;
    if (this._activeToolbarSlotId !== null) {
      const prevSlot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
      this._activeToolbarSlotId = null;
      if (prevSlot) {
        this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(prevSlot.tool));
      }
      changed = true;
    }

    if (isShapeTool(tool)) {
      const shapeSettings = this.getShapeToolSettings(tool);
      const needsSync = SHAPE_SETTING_KEYS.some(
        (key) => this._toolSettings[key] !== shapeSettings[key]
      );
      if (needsSync) {
        this._toolSettings = { ...this._toolSettings, ...shapeSettings };
        changed = true;
      }
    }

    if (tool === 'measure-distance' || tool === 'measure-area' || tool === 'measure-angle') {
      if (this._toolSettings.measureMode !== tool) {
        this._toolSettings = { ...this._toolSettings, measureMode: tool };
        if (this._builtinToolSnapshots.measure) {
          this._builtinToolSnapshots.measure.settings.measureMode = tool;
        }
        changed = true;
      }
    }
    if (this._activeTool !== tool) {
      this._activeTool = tool;
      if (tool !== 'select') {
        this._selectedAnnotationIds.clear();
        this._textSelection = null;
      }
      changed = true;
    }
    if (!this._activeDocument) {
      this._defaultActiveTool = this._activeTool;
    }
    if (changed) {
      this.rememberActiveTool();
      this.notify(hadSelection ? undefined : { kind: 'ui-only' });
    }
  }

  /**
   * Activates a persistent custom toolbar slot, applying its saved independent
   * settings without overwriting the built-in tool's baseline settings.
   */
  public activateToolbarSlot(slotId: string): void {
    if (this._activeDocument?.readOnly) return;
    const slot = this.getCustomToolbarSlot(slotId);
    if (!slot) return;

    const hadSelection = this._selectedAnnotationIds.size > 0 || this._textSelection !== null;
    const targetGroup = getToolSettingsGroup(slot.tool);
    if (this._activeToolbarSlotId === null) {
      // Preserve built-in settings for the target group before applying custom slot values
      this.captureBuiltinSnapshotForGroup(slot.tool);
    } else if (this._activeToolbarSlotId !== slotId) {
      const prevSlot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
      if (prevSlot) {
        const prevGroup = getToolSettingsGroup(prevSlot.tool);
        this.restoreBuiltinSnapshotForGroup(prevGroup);
      }
      if (!this._builtinToolSnapshots[targetGroup]) {
        this.captureBuiltinSnapshotForGroup(slot.tool);
      }
    }

    // Start from built-in defaults for this group, then layer the effective
    // slot configuration (shared preset + this tab's working overrides, if any).
    this.restoreBuiltinSnapshotForGroup(targetGroup);
    const effectiveSlot = this.getEffectiveCustomToolbarSlot(slot.id) ?? slot;
    const { toolSettings: nextSettings, activeTool: resolvedTool } =
      this.layerCustomSlotSettings(effectiveSlot);

    this._toolSettings = nextSettings;
    this.textOnlySelection = false;
    this._activeToolbarSlotId = slot.id;
    this._activeTool = resolvedTool;
    if (resolvedTool !== 'select') {
      this._selectedAnnotationIds.clear();
      this._textSelection = null;
    }
    this.rememberActiveTool();
    this.notify(hadSelection ? undefined : { kind: 'ui-only' });
  }

  public updateToolSettings(partial: Partial<ToolSettings>) {
    this._toolSettings = { ...this._toolSettings, ...partial };

    const activeSlot = this._activeToolbarSlotId
      ? this.getCustomToolbarSlot(this._activeToolbarSlotId)
      : undefined;

    if (activeSlot) {
      const ownedKeys = new Set<keyof ToolSettings>(getToolSettingKeys(activeSlot.tool));
      const edit: TabSlotOverride = { settings: {} };
      let slotMutated = false;
      const prevTabOverride = this._tabSlotOverrides[activeSlot.id];
      const nextSlotSettings: Partial<ToolSettings> = this._activeDocument
        ? { ...(prevTabOverride?.settings ?? {}) }
        : { ...activeSlot.settings };
      const nextSlotOptions: Partial<Record<ToolOptionKey, boolean>> | undefined = this._activeDocument
        ? (prevTabOverride?.options ? { ...prevTabOverride.options } : undefined)
        : (activeSlot.options ? { ...activeSlot.options } : undefined);
      let updatedOptions = nextSlotOptions;
      const builtinPatch: Partial<ToolSettings> = {};

      for (const [rawKey, val] of Object.entries(partial) as Array<[keyof ToolSettings, unknown]>) {
        if (ownedKeys.has(rawKey)) {
          (nextSlotSettings as Record<string, unknown>)[rawKey] = val;
          (edit.settings as Record<string, unknown>)[rawKey] = val;
          slotMutated = true;
        } else if (rawKey === 'snapAngle15' || rawKey === 'connectLines') {
          if (SEGMENT_TOOLS.includes(activeSlot.tool)) {
            const map = val as Partial<Record<ToolType, boolean>> | undefined;
            if (map && map[activeSlot.tool] !== undefined) {
              edit.options = { ...edit.options, [rawKey]: map[activeSlot.tool] === true };
              updatedOptions = {
                ...(updatedOptions ?? {}),
                [rawKey]: map[activeSlot.tool] === true,
              };
              slotMutated = true;
            }
          }
        } else {
          (builtinPatch as Record<string, unknown>)[rawKey] = val;
        }
      }

      if (slotMutated) {
        if (this._activeDocument) {
          this._tabSlotOverrides[activeSlot.id] = {
            settings: nextSlotSettings,
            ...(updatedOptions ? { options: updatedOptions } : {}),
          };
          this.rememberSlot(activeSlot.id, edit);
        } else {
          this.updateCustomToolbarSlot(activeSlot.id, edit);
        }
      }
      if (Object.keys(builtinPatch).length > 0) {
        // Also update built-in snapshots for any non-owned keys if they belong to another group
        for (const [group, snap] of Object.entries(this._builtinToolSnapshots)) {
          const groupKeys = new Set(getGroupSettingKeys(group));
          for (const [k, v] of Object.entries(builtinPatch) as Array<[keyof ToolSettings, unknown]>) {
            if (groupKeys.has(k)) {
              (snap.settings as Record<string, unknown>)[k] = v;
            }
          }
        }
        this.persistToolSettingsSafe(builtinPatch);
      }
    } else {
      // Built-in tool is active: isolate shape setting updates to the active shape tool only
      const shapePatch = extractShapePatch(partial);
      const hasShapePatch = Object.keys(shapePatch).length > 0;
      if (hasShapePatch && isShapeTool(this._activeTool)) {
        const nextForActive: ShapeToolSettings = {
          ...this.getShapeToolSettings(this._activeTool),
          ...shapePatch,
        };
        this._toolSettings = {
          ...this._toolSettings,
          shapeToolSettings: {
            ...(this._toolSettings.shapeToolSettings ?? createDefaultShapeToolSettingsMap()),
            [this._activeTool]: nextForActive,
          },
        };
      }
      // Keep matching built-in snapshots synchronized (never leak one shape's edits into another shape's snapshot)
      for (const [group, snap] of Object.entries(this._builtinToolSnapshots)) {
        const groupKeys = new Set(getGroupSettingKeys(group));
        const isDifferentShapeGroup = isShapeTool(group) && isShapeTool(this._activeTool) && group !== this._activeTool;
        if (isDifferentShapeGroup) continue;
        for (const [k, v] of Object.entries(partial) as Array<[keyof ToolSettings, unknown]>) {
          if (groupKeys.has(k)) {
            (snap.settings as Record<string, unknown>)[k] = v;
          }
        }
      }
      this.persistToolSettingsSafe(partial, isShapeTool(this._activeTool) ? this._activeTool : undefined);
      if (this._customToolbarSlots.length > 0) {
        this.persistToolbarLayout();
      }
    }
    this.syncGlobalInputPrefsAcrossTabs(partial);
    if (!this._activeDocument) {
      this._defaultToolSettings = cloneToolSettings(this.getBuiltinToolSettings());
    }
    this.notify({ kind: 'ui-only' });
  }

  public updateAppSettings(partial: Partial<AppSettings>) {
    const next: AppSettings = { ...this._appSettings, ...partial };
    if (partial.autoRecoverEnabled !== undefined) {
      next.autoRecoverEnabled = typeof partial.autoRecoverEnabled === 'boolean' ? partial.autoRecoverEnabled : true;
    }
    if (partial.autoRecoverIntervalMinutes !== undefined) {
      next.autoRecoverIntervalMinutes = clampAutoRecoverIntervalMinutes(partial.autoRecoverIntervalMinutes);
    }
    if (partial.readingTint !== undefined) {
      next.readingTint = normalizeReadingTint(partial.readingTint);
      next.invertDocumentOled = isDarkReadingTint(next.readingTint);
    } else if (partial.invertDocumentOled !== undefined) {
      next.readingTint = partial.invertDocumentOled ? 'oled-dark' : 'normal';
    }
    if (partial.guides !== undefined) {
      next.guides = normalizeGuidesSettings({ ...this.guidesSettings, ...partial.guides });
    }
    if (partial.uiTheme !== undefined && !isUIThemeId(partial.uiTheme)) {
      next.uiTheme = 'default';
    }
    if (partial.neoBrutalistPalette !== undefined && !isNeoBrutalistPaletteId(partial.neoBrutalistPalette)) {
      next.neoBrutalistPalette = 'classic';
    }
    this._appSettings = next;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.setItem('veditor_app_settings', JSON.stringify(this._appSettings));
      }
    } catch (e) {
      console.warn('Failed to persist app settings:', e);
    }
    this.notify();
  }

  public updateGuidesSettings(partial: Partial<GuidesSettings>) {
    // When the user explicitly toggles default line snapping in Settings, clear
    // stale per-tool overrides so the Settings switch immediately governs Line & Arrow.
    const toolPatch: Partial<ToolSettings> = {};
    if (partial.defaultSnapAngle15 !== undefined) {
      toolPatch.snapAngle15 = {};
    }
    if (partial.defaultConnectLines !== undefined) {
      toolPatch.connectLines = {};
    }
    if (Object.keys(toolPatch).length > 0) {
      this._toolSettings = { ...this._toolSettings, ...toolPatch };
      this._defaultToolSettings = { ...this._defaultToolSettings, ...toolPatch };
      for (const tabState of this._tabToolStates.values()) {
        tabState.toolSettings = { ...tabState.toolSettings, ...toolPatch };
      }
      this.persistToolSettingsSafe(toolPatch);
    }
    this.updateAppSettings({
      guides: normalizeGuidesSettings({ ...this.guidesSettings, ...partial }),
    });
  }

  public setReadingTint(tint: ReadingTintMode) {
    this.updateAppSettings({ readingTint: normalizeReadingTint(tint) });
  }

  public resetSettingsToDefault() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.removeItem('veditor_tool_settings');
        localStorage.removeItem('veditor_app_settings');
      }
    } catch (e) {
      console.warn('Failed to clear settings from localStorage:', e);
    }
    this._toolSettings = createDefaultToolSettings();
    this._savedTools = createDefaultToolSettings();
    this._startupSlots = {};
    this._workingSlots = {};
    this._startupSlotId = null;
    this._activeToolbarSlotId = null;
    this._lastToolId = undefined;
    this._defaultToolSettings = createDefaultToolSettings();
    this._defaultActiveTool = this._toolbarHidden.includes('pen') ? 'hand' : 'pen';
    this._builtinToolSnapshots = {};
    this._tabSlotOverrides = {};
    this._tabToolStates.clear();
    this.persistToolbarLayout();
    if (this._activeDocument) {
      this.saveActiveTabToolState();
    }
    this._appSettings = {
      theme: 'system',
      uiTheme: 'default',
      neoBrutalistPalette: 'classic',
      accentColor: '#6366f1',
      language: 'en',
      backgroundPattern: 'none',
      autoRecoverEnabled: true,
      autoRecoverIntervalMinutes: DEFAULT_AUTORECOVER_INTERVAL_MINUTES,
      hardwareAcceleration: true,
      maxRenderBufferPages: 3,
      showPageShadows: true,
      defaultZoomMode: 'fitWidth',
      defaultViewMode: 'continuous',
      uiDensity: 'comfortable',
      numberFont: 'mono',
      smoothScroll: true,
      invertDocumentOled: false,
      readingTint: 'normal',
      guides: { ...DEFAULT_GUIDES_SETTINGS },
      autoHideHeaderInFullscreen: true,
      targetDPI: 150,
      toolbarDock: 'top',
      toolbarFloatPos: undefined,
      toolbarPopoverTrigger: 'double-click',
      windowControlsMode: 'auto',
      tabDisplayMode: 'auto',
      toolIconStyle: 'colored',
      customPalette: [],
      removedDefaultColors: [],
      checkUpdatesOnStartup: true
    };
    this.notify();
  }

  // Selection
  public setSelectedAnnotationIds(ids: string[]) {
    this._selectedAnnotationIds = new Set(ids);
    this.notify();
  }

  public selectAnnotation(id: string, multiSelect = false) {
    if (multiSelect) {
      if (this._selectedAnnotationIds.has(id)) {
        this._selectedAnnotationIds.delete(id);
      } else {
        this._selectedAnnotationIds.add(id);
      }
    } else {
      this._selectedAnnotationIds = new Set([id]);
    }
    this.notify();
  }

  public clearSelection() {
    if (this._selectedAnnotationIds.size > 0) {
      this._selectedAnnotationIds.clear();
      this.notify();
    }
  }

  public setSearchResults(query: string, matches: PdfSearchMatch[], activeIndex: number = matches.length > 0 ? 0 : -1) {
    this._searchQuery = query;
    this._searchMatches = matches;
    this._activeSearchMatchIndex = activeIndex;
    this.notify();
  }

  public setActiveSearchMatchIndex(index: number) {
    const clamped = this._searchMatches.length === 0
      ? -1
      : Math.max(0, Math.min(this._searchMatches.length - 1, index));
    if (this._activeSearchMatchIndex !== clamped) {
      this._activeSearchMatchIndex = clamped;
      this.notify();
    }
  }

  public clearSearchResults() {
    if (this._searchMatches.length > 0 || this._searchQuery !== '' || this._activeSearchMatchIndex !== -1) {
      this._searchMatches = [];
      this._activeSearchMatchIndex = -1;
      this._searchQuery = '';
      this.notify();
    }
  }

  public setTextSelection(selection: PdfTextSelection | null) {
    if (this._textSelection === null && selection === null) return;
    this._textSelection = selection;
    if (selection && this._selectedAnnotationIds.size > 0) {
      this._selectedAnnotationIds.clear();
    }
    this.notify();
  }

  public setClipboard(annotations: Annotation[]) {
    this._clipboardAnnotations = [...annotations];
    if (annotations.length > 0) {
      this._clipboardText = '';
      this._preferInternalClipboard = true;
    } else {
      this._preferInternalClipboard = false;
    }
  }

  public setClipboardText(text: string) {
    const cleaned = (text || '').replace(/\r\n/g, '\n');
    this._clipboardText = cleaned;
    if (cleaned.trim().length > 0) {
      this._clipboardAnnotations = [];
      this._preferInternalClipboard = false;
    }
  }

  public clearInternalClipboardPreference() {
    this._preferInternalClipboard = false;
  }

  // Page selection & clipboard (thumbnail list)

  get selectedPageIndices() { return this._selectedPageIndices; }

  get pageClipboard() { return this._pageClipboard; }

  public setPageClipboard(clipboard: PageClipboard | null) {
    this._pageClipboard = clipboard;
    this.notify();
  }

  /** Replaces the page selection; a missing set clears it. */
  public setSelectedPageIndices(indices: Iterable<number>) {
    this._selectedPageIndices = new Set(indices);
    this.notify();
  }

  /**
   * Ctrl-style toggling for thumbnail clicks. Anchoring is left to the caller:
   * shift-range needs the previous anchor, which only the click handler knows.
   * When starting a multi-selection with Ctrl+Click while `_selectedPageIndices`
   * is empty, the currently active (visually highlighted) page is included first.
   */
  public togglePageIndex(index: number) {
    if (this._selectedPageIndices.size === 0 && this._activeDocument) {
      if (
        this._activePageIndex >= 0 &&
        this._activePageIndex < this._activeDocument.pageCount &&
        this._activePageIndex !== index
      ) {
        this._selectedPageIndices.add(this._activePageIndex);
      }
    }
    if (this._selectedPageIndices.has(index)) this._selectedPageIndices.delete(index);
    else this._selectedPageIndices.add(index);
    this.notify();
  }

  /**
   * Selection used by the page menu and keyboard shortcuts: an explicit
   * selection wins, otherwise the page under the cursor, otherwise the page
   * currently on screen.
   */
  public effectivePageSelection(preferred?: number): number[] {
    if (this._selectedPageIndices.size > 0) {
      return [...this._selectedPageIndices].sort((a, b) => a - b);
    }
    const doc = this._activeDocument;
    if (!doc) return [];
    const fallback = preferred ?? this._activePageIndex;
    return fallback >= 0 && fallback < doc.pageCount ? [fallback] : [];
  }

  // Toolbar customization
  public textOnlySelection = false;
  private _groups?: string[][];
  private _groupRevision = 0;
  get toolbarGroupRevision() { return this._groupRevision; }

  get toolbarGroups() {
    const hidden = new Set(this._toolbarHidden);
    return toolbarGroups(this._toolbarOrder.filter(id => !hidden.has(id)), this._groups);
  }

  public setToolbarGroups(groups: string[][]) {
    const visible = this.toolbarLayout.filter(t => t.visible).map(t => t.id);
    this._groups = toolbarGroups(visible, groups, true);
    const order = this._groups.flat().filter(id => !selectionIds.includes(id));
    const moved = new Set(order);
    let index = 0;
    this._toolbarOrder = this._toolbarOrder.map(id => moved.has(id) ? order[index++] : id);
    this._groupRevision++;
    this.persistToolbarLayout();
    this.notify();
  }

  private _profileName = 'Default';
  private _otherProfiles: ToolbarProfile[] = [];
  get toolbarProfileName() {
    return this._profileName;
  }
  get toolbarProfileNames() {
    return [this._profileName, ...this._otherProfiles.map((p) => p.name)];
  }
  private currentProfile(): ToolbarProfile {
    return {
      name: this._profileName,
      groups: this.toolbarGroups,
      layout: {
        activeId: this._lastToolId,
        workingSlots: this._workingSlots,
        order: this._toolbarOrder,
        hidden: this._toolbarHidden,
        customSlots: this._customToolbarSlots,
        builtinSnapshots: this._builtinToolSnapshots,
      },
    };
  }
  private loadProfile({ name, layout, groups }: ToolbarProfile) {
    this._groups = groups;
    this._profileName = name;
    this._lastToolId = layout.activeId;
    this._startupSlotId = null;
    this._workingSlots = layout.workingSlots ?? {};
    this._startupSlots = structuredClone(this._workingSlots);
    this._toolbarOrder = layout.order;
    this._toolbarHidden = layout.hidden.filter((id) => !pinnedTools.includes(id));
    if (!this._toolbarHidden.includes('lasso')) this._toolbarHidden.push('lasso');
    this._customToolbarSlots = layout.customSlots;
    this._builtinToolSnapshots = layout.builtinSnapshots;
  }
  private uniqueProfileName(name: string) {
    const next = profileName(name);
    if (this.toolbarProfileNames.includes(next)) throw Error('Duplicate profile');
    return next;
  }
  public renameToolbarProfile(name: string) {
    if (name.trim() === this._profileName) return;
    this._profileName = this.uniqueProfileName(name);
    this.persistToolbarLayout();
    this.notify();
  }
  public cloneToolbarProfile(name: string) {
    const next = this.uniqueProfileName(name);
    this._otherProfiles.push(structuredClone(this.currentProfile()));
    // Clone the shared presets, not this document's temporary edits.
    this._workingSlots = {};
    this._startupSlots = {};
    this._startupSlotId = null;
    this._profileName = next;
    this.persistToolbarLayout();
    this.notify();
  }
  public exportToolbarProfile() {
    return exportProfile(this.currentProfile());
  }
  public importToolbarProfile(raw: string) {
    const next = importProfile(raw);
    const base = next.name.slice(0, 52);
    for (let i = 2; this.toolbarProfileNames.includes(next.name); i++) next.name = base + ' (' + i + ')';
    this._otherProfiles.push(next);
    this.switchToolbarProfile(next.name);
  }
  public switchToolbarProfile(name: string, removeCurrent = false) {
    const index = this._otherProfiles.findIndex((p) => p.name === name);
    if (index < 0) return;
    const [next] = this._otherProfiles.splice(index, 1);
    if (!removeCurrent) this._otherProfiles.push(this.currentProfile());
    this._toolSettings = this.getBuiltinToolSettings();
    this._activeToolbarSlotId = null;
    this._activeTool = 'hand';
    this._selectedAnnotationIds.clear();
    this._textSelection = null;
    this.textOnlySelection = false;
    this._tabSlotOverrides = {};
    for (const tabState of this._tabToolStates.values()) {
      if (tabState.activeToolbarSlotId !== null) {
        applySnapshotsToToolSettings(tabState.toolSettings, tabState.builtinToolSnapshots);
        tabState.activeToolbarSlotId = null;
      }
      tabState.slotOverrides = {};
    }
    this.loadProfile(next);
    this._tabSlotOverrides = structuredClone(this._startupSlots);
    for (const tabState of this._tabToolStates.values()) {
      tabState.slotOverrides = structuredClone(this._startupSlots);
    }
    this.persistToolbarLayout();
    this.notify();
  }
  public appendToolbarTool(id: string) {
    if (!this._toolbarOrder.includes(id) || pinnedTools.includes(id)) return;
    this._toolbarOrder = [...this._toolbarOrder.filter((t) => t !== id), id];
    this._toolbarHidden = this._toolbarHidden.filter((t) => t !== id);
    this.persistToolbarLayout();
    this.notify();
  }

  /** Ordered toolbar tools (built-in + unlimited custom slots) with visibility. */
  get toolbarLayout(): ToolbarLayoutItem[] {
    const hidden = new Set(this._toolbarHidden);
    const slotMap = new Map(this._customToolbarSlots.map((s) => [s.id, s]));
    const items: ToolbarLayoutItem[] = [];
    for (const id of this._toolbarOrder) {
      const slot = slotMap.get(id);
      if (slot) {
        items.push({ id: slot.id, tool: slot.tool, visible: !hidden.has(slot.id), customSlot: slot });
      } else if (!isCustomToolbarSlotId(id)) {
        items.push({ id, tool: id as ToolType, visible: !hidden.has(id) });
      }
    }
    return items;
  }

  private persistToolbarLayout() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.setItem(
          TOOLBAR_LAYOUT_KEY,
          JSON.stringify({
            name: this._profileName,
            others: this._otherProfiles,
            groups: this.toolbarGroups,
            activeId: this._lastToolId,
            workingSlots: this._workingSlots,
            order: this._toolbarOrder,
            hidden: this._toolbarHidden,
            customSlots: this._customToolbarSlots,
            builtinSnapshots: this._builtinToolSnapshots,
          })
        );
      }
    } catch (e) {
      console.warn('Failed to persist toolbar layout:', e);
    }
  }

  public setToolbarOrder(ids: string[]) {
    const customIds = this._customToolbarSlots.map((s) => s.id);
    this._toolbarOrder = normalizeToolbarOrder(ids, customIds);
    if (this._groups) {
      const [nav, ...rest] = this.toolbarGroups;
      const rank = (group: string[]) => this._toolbarOrder.indexOf(group[0]);
      this._groups = [nav, ...rest.sort((a, b) => rank(a) - rank(b))];
      this._groupRevision++;
    }
    this.persistToolbarLayout();
    this.notify();
  }

  public setToolbarHidden(ids: string[]) {
    const known = new Set<string>([...DEFAULT_TOOLBAR_ORDER, ...this._customToolbarSlots.map((s) => s.id)]);
    this._toolbarHidden = [...new Set(ids.filter((id) => known.has(id) && !pinnedTools.includes(id)))];
    if (this._toolbarHidden.includes(this._activeToolbarSlotId ?? this._activeTool)) {
      this.setActiveTool('hand');
    }
    this.persistToolbarLayout();
    this.notify();
  }

  /** Creates and persists a brand-new custom toolbar slot (unlimited count). */
  public addCustomToolbarSlot(
    tool: ToolType,
    overrides?: {
      label?: string;
      settings?: Partial<ToolSettings>;
      options?: Partial<Record<ToolOptionKey, boolean>>;
    }
  ): CustomToolbarSlot {
    const builtinSettings = this.getBuiltinToolSettings();
    const baseSettings: ToolSettings = isShapeTool(tool)
      ? { ...builtinSettings, ...this.getShapeToolSettings(tool) }
      : builtinSettings;
    const group = getToolSettingsGroup(tool);
    if (!this._builtinToolSnapshots[group]) {
      const snapSettings = extractToolSettingsSnapshot(tool, baseSettings, true);
      const snapOpts = extractToolOptionsSnapshot(tool, baseSettings);
      this._builtinToolSnapshots[group] = {
        settings: snapSettings,
        ...(snapOpts ? { options: snapOpts } : {}),
      };
    }

    const slot = createCustomToolbarSlot(tool, this._customToolbarSlots, baseSettings, overrides);
    this._customToolbarSlots = [...this._customToolbarSlots, slot];
    const slotMap = new Map(this._customToolbarSlots.map((s) => [s.id, s]));
    this._toolbarOrder = insertSlotInOrder(this._toolbarOrder, tool, slot.id, slotMap);
    this.persistToolbarLayout();
    this.notify();
    return slot;
  }

  /** Updates a custom slot's label or saved settings and persists immediately. */
  public updateCustomToolbarSlot(
    slotId: string,
    patch: {
      label?: string;
      settings?: Partial<ToolSettings>;
      options?: Partial<Record<ToolOptionKey, boolean>>;
    }
  ): void {
    const idx = this._customToolbarSlots.findIndex((s) => s.id === slotId);
    if (idx === -1) return;
    const prev = this._customToolbarSlots[idx];
    const updated: CustomToolbarSlot = {
      ...prev,
      ...(patch.label !== undefined ? { label: patch.label.trim() } : {}),
      ...(patch.settings ? { settings: { ...prev.settings, ...patch.settings } } : {}),
      ...(patch.options ? { options: { ...(prev.options ?? {}), ...patch.options } } : {}),
    };
    const nextList = [...this._customToolbarSlots];
    nextList[idx] = updated;
    this._customToolbarSlots = nextList;

    // If this custom slot is explicitly edited via shared preset management,
    // clear matching keys from the active tab's working override and mirror live.
    for (const overrides of [this._tabSlotOverrides, this._workingSlots, this._startupSlots]) {
      const ov = overrides[slotId];
      if (!ov) continue;
      if (patch.settings) {
        for (const k of Object.keys(patch.settings) as Array<keyof ToolSettings>) {
          delete ov.settings[k];
        }
      }
      if (patch.options && ov.options) {
        for (const k of Object.keys(patch.options) as ToolOptionKey[]) {
          delete ov.options[k];
        }
      }
    }
    if (this._activeToolbarSlotId === slotId) {
      if (patch.settings) {
        this._toolSettings = { ...this._toolSettings, ...patch.settings };
        if (updated.tool === 'measure-distance' && patch.settings.measureMode) {
          this._activeTool = patch.settings.measureMode;
        }
      }
      if (patch.options && SEGMENT_TOOLS.includes(updated.tool)) {
        this._toolSettings = {
          ...this._toolSettings,
          ...(patch.options.snapAngle15 !== undefined
            ? { snapAngle15: { ...this._toolSettings.snapAngle15, [updated.tool]: patch.options.snapAngle15 } }
            : {}),
          ...(patch.options.connectLines !== undefined
            ? { connectLines: { ...this._toolSettings.connectLines, [updated.tool]: patch.options.connectLines } }
            : {}),
        };
      }
    }
    this.persistToolbarLayout();
    this.notify();
  }

  /** Deletes a custom toolbar slot permanently and cleans up active selection if needed. */
  public removeCustomToolbarSlot(slotId: string): void {
    const target = this.getCustomToolbarSlot(slotId);
    if (!target) return;

    if (this._activeToolbarSlotId === slotId) {
      this._activeToolbarSlotId = null;
      this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(target.tool));
    }
    delete this._tabSlotOverrides[slotId];
    delete this._workingSlots[slotId];
    delete this._startupSlots[slotId];
    if (this._startupSlotId === slotId) this._startupSlotId = null;
    for (const tabState of this._tabToolStates.values()) {
      delete tabState.slotOverrides[slotId];
    }

    this._customToolbarSlots = this._customToolbarSlots.filter((s) => s.id !== slotId);
    this._toolbarOrder = this._toolbarOrder.filter((id) => id !== slotId);
    this._toolbarHidden = this._toolbarHidden.filter((id) => id !== slotId);
    this.persistToolbarLayout();
    this.notify();
  }

  public resetToolbarLayout() {
    if (this._activeToolbarSlotId !== null) {
      const prevSlot = this.getCustomToolbarSlot(this._activeToolbarSlotId);
      this._activeToolbarSlotId = null;
      if (prevSlot) {
        this.restoreBuiltinSnapshotForGroup(getToolSettingsGroup(prevSlot.tool));
      }
    }
    this._workingSlots = {};
    this._startupSlots = {};
    this._startupSlotId = null;
    this._lastToolId = 'hand';
    this._customToolbarSlots = [];
    this._toolbarOrder = [...DEFAULT_TOOLBAR_ORDER];
    this._groups = undefined;
    this._groupRevision++;
    this._toolbarHidden = initialHidden();
    this._activeTool = 'hand';
    this._defaultActiveTool = 'hand';
    this.textOnlySelection = false;
    this._builtinToolSnapshots = {};
    this._tabSlotOverrides = {};
    for (const tabState of this._tabToolStates.values()) {
      if (tabState.activeToolbarSlotId !== null) {
        applySnapshotsToToolSettings(tabState.toolSettings, tabState.builtinToolSnapshots);
      }
      tabState.activeToolbarSlotId = null;
      tabState.builtinToolSnapshots = {};
      tabState.slotOverrides = {};
    }
    this.persistToolbarLayout();
    this.notify();
  }

  // UI Panels

  /**
   * No `tab`: plain open/close toggle, for the header button and the panel's
   * own close button.
   * With a `tab`: opens that tab, or closes the sidebar when that tab is
   * already the one showing.
   */
  public toggleSidebar(tab?: SidebarTab) {
    if (!tab) {
      this._sidebarOpen = !this._sidebarOpen;
    } else if (this._sidebarOpen && this._activeSidebarTab === tab) {
      this._sidebarOpen = false;
    } else {
      this._sidebarOpen = true;
      this._activeSidebarTab = tab;
    }
    this.notify();
  }

  public setSidebarTab(tab: SidebarTab) {
    this._activeSidebarTab = tab;
    this._sidebarOpen = true;
    this.notify();
  }

  public togglePropertiesPanel() {
    this._propertiesPanelOpen = !this._propertiesPanelOpen;
    this.notify();
  }

  public setPropertiesPanelOpen(open: boolean) {
    if (this._propertiesPanelOpen !== open) {
      this._propertiesPanelOpen = open;
      this.notify();
    }
  }

  public toggleFocusMode() {
    this._focusMode = !this._focusMode;
    this.notify();
  }

  public toggleViewControlsCollapsed() {
    this._viewControlsCollapsed = !this._viewControlsCollapsed;
    this.notify({ kind: 'ui-only' });
  }

  public setViewControlsCollapsed(collapsed: boolean) {
    if (this._viewControlsCollapsed !== collapsed) {
      this._viewControlsCollapsed = collapsed;
      this.notify({ kind: 'ui-only' });
    }
  }

  public setCommandPaletteOpen(open: boolean) {
    this._commandPaletteOpen = open;
    this.notify({ kind: 'ui-only' });
  }

  public setShortcutsModalOpen(open: boolean) {
    this._shortcutsModalOpen = open;
    this.notify({ kind: 'ui-only' });
  }

  public setSettingsModalOpen(open: boolean) {
    this._settingsModalOpen = open;
    this.notify({ kind: 'ui-only' });
  }

  /**
   * One-shot request for the settings modal to open a specific tab
   * (e.g. the command palette jumping straight to Toolbar). Consumed
   * (cleared) by the modal on render; plain field on purpose — no notify,
   * the accompanying setSettingsModalOpen(true) already notifies.
   */
  public settingsTabRequest: string | null = null;

  public setSignatureModalOpen(open: boolean) {
    this._signatureModalOpen = open;
    this.notify();
  }

  public setScratchpadOpen(open: boolean) {
    if (this._scratchpadOpen !== open) {
      this._scratchpadOpen = open;
      if (open) this._scratchpadMinimized = false;
      this.notify();
    } else if (open && this._scratchpadMinimized) {
      this._scratchpadMinimized = false;
      this.notify();
    }
  }

  public setScratchpadMinimized(minimized: boolean) {
    if (this._scratchpadMinimized !== minimized) {
      this._scratchpadMinimized = minimized;
      this.notify();
    }
  }

  public setRulerOpen(open: boolean) {
    if (this._rulerOpen !== open) {
      this._rulerOpen = open;
      this.notify();
    }
  }

  public toggleRuler() {
    this.setRulerOpen(!this._rulerOpen);
  }
}

export const store = new StateStore();
