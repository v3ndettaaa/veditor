mod cards;
mod clipboard;
mod commands;
mod drawing_guides;
mod files;
pub use files::{FileCommand, FileDialog};
mod guides;
pub(crate) mod library;
pub use guides::{GuidesSettings, ShapeGeometryPrefs, SmartSnapStrength};
mod loupe;
mod objects;
mod panels;
mod reading;
mod renderer;
mod ruler;
pub use ruler::{
    RULER_TICK_PADDING_PX, RulerDragMode, RulerEdge, RulerHitPart, RulerProjection,
    RulerSnapSession, RulerTick, RulerTickKind, RulerUnit, VirtualRuler, compute_ruler_ticks,
    format_ruler_distance, is_on_angle_detent,
};
mod selection_actions;
mod shape_selection_style;
pub use shape_selection_style::{
    FloatingCornerRadiusControl, FloatingShapeFillControl, PropertiesShapeStyleSnapshot,
    ShapePreviewArchetype, fill_opacity_to_pct, format_corner_radius, format_fill_hex_input,
    parse_corner_radius_input, parse_fill_hex_input, parse_fill_opacity_pct_input,
};
mod shortcuts;
mod smart_guides;
mod tabs;
mod toolbar_state;
mod viewport;

use crate::ink::{
    EraserCursor, EraserMode, GlobalInputSettings, HighlighterBlendMode, HighlighterCursor,
    HighlighterTip, Ink, InkSettings, PenCursor, PenMode, SmoothingPreset, Vec2,
};
use crate::input::{PressureCurve, PressureStrength, SpacebarBehavior};
use crate::pdf::{
    navigation::{Link, Target},
    text::{Hit, PageText},
    tint::Tint,
};
pub use crate::ui::{
    LayoutMetrics, NeoPalette, NumberFont, ThemeMode, ToolIconStyle, ToolbarDock,
    ToolbarPopoverTrigger, UiDensity, UiSettings,
};
use crate::viewer::ViewMode;
pub use commands::{
    CommandEntry, TOOLBAR_DRAG_THRESHOLD_PX, build_palette_commands, clamp_toolbar_float_pos,
    detect_toolbar_drop_target, filter_palette_commands,
};
use panels::Password;
use reading::{Search, Selection};
use renderer::{OpenError, Output, Request};
pub use shortcuts::{
    ShortcutAction, ShortcutBindError, ShortcutBindings, format_shortcut_key_label,
    normalize_shortcut_binding, normalize_shortcut_key,
};
use std::collections::{HashSet, VecDeque};
use tabs::Tab;
pub use toolbar_state::{
    CustomToolbarSlot, EraserSlotPreset, GroupMoveAction, HighlighterSlotPreset,
    ImportedProfileOutcome, MAX_PROFILE_IMPORT_BYTES, MAX_PROFILE_NAME_CHARS, PenSlotPreset,
    SUPPORTED_CONFIGURABLE_TOOLS, SUPPORTED_LIBRARY_TOOLS, SlotPreset, ToolbarProfile,
    ToolbarProfileManager, id_to_supported_tool, is_item_read_only_allowed, is_pinned_tool,
    is_selection_id, is_supported_configurable, sanitize_profile_filename,
    suggest_next_color_for_tool, tool_description, tool_short_label, tool_to_id,
};

use crate::{
    document::{Edit, EditCategory, History, HistoryEntry, MultiAlignAction, ZOrderPosition},
    input,
    text::{self, TextBox},
    ui,
    viewer::{Tile, Viewer},
};
use gpui::{prelude::*, *};
use renderer::{Renderer, Reply};
use std::{borrow::Cow, collections::HashMap, path::PathBuf, sync::Arc};

pub fn run(path: Option<PathBuf>) {
    run_paths(path.into_iter().collect())
}

pub fn run_paths(paths: Vec<PathBuf>) {
    gpui_platform::application().run(move |cx| {
        if let Err(error) = cx.text_system().add_fonts(vec![
            Cow::Borrowed(include_bytes!("../../assets/Jakarta-400.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Jakarta-500.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Jakarta.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Jakarta-700.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Mono-400.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Mono.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Mono-700.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Vazirmatn.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Vazirmatn-700.ttf")),
        ]) {
            eprintln!("Fonts: {error}");
        }
        text::init(cx);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1366.), px(850.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            window_min_size: Some(size(px(800.), px(600.))),
            ..Default::default()
        };
        let window_task = cx.open_window(options, move |window, cx| {
            window.set_window_title("veditor");
            cx.new(|cx| Editor::new(paths, window, cx))
        });
        cx.spawn(async move |cx| {
            if let Err(e) = window_task.await {
                eprintln!("Cannot open Veditor: {e:#}");
                cx.update(|cx| cx.quit());
            } else {
                cx.update(|cx| cx.activate(true));
            }
        })
        .detach();
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Hand,
    Select,
    Lasso,
    Pen,
    Highlighter,
    Eraser,
    Rectangle,
    Ellipse,
    Line,
    Arrow,
    Polygon,
    FreeformShape,
    Text,
    StickyNote,
    Link,
}

impl Tool {
    pub const fn is_shape(self) -> bool {
        matches!(
            self,
            Tool::Rectangle
                | Tool::Ellipse
                | Tool::Line
                | Tool::Arrow
                | Tool::Polygon
                | Tool::FreeformShape
        )
    }

    pub const fn shape_has_closed_area(self) -> bool {
        matches!(
            self,
            Self::Rectangle | Self::Ellipse | Self::Polygon | Self::FreeformShape
        )
    }

    pub const fn shape_supports_corner_radius(self) -> bool {
        matches!(self, Self::Rectangle | Self::Polygon | Self::FreeformShape)
    }

    pub const fn is_selection_tool(self) -> bool {
        matches!(self, Self::Select | Self::Lasso)
    }

    pub const fn is_read_only_allowed(self) -> bool {
        matches!(self, Self::Hand | Self::Select)
    }

    pub const fn has_tool_panel(self) -> bool {
        self.is_shape() || self.is_ink_configurable()
    }
    pub const fn is_ink_configurable(self) -> bool {
        matches!(self, Self::Pen | Self::Highlighter | Self::Eraser)
    }

    pub const fn sanitize_for_read_only(self, read_only: bool) -> Self {
        if read_only && !self.is_read_only_allowed() {
            Self::Hand
        } else {
            self
        }
    }
}

/// Pure state transition for Spacebar "Toggle Pan" mode (`INP-03`, `src/input/input-helpers.ts`).
pub fn resolve_spacebar_toggle_pan(
    active_tool: Tool,
    prev_non_hand: Option<Tool>,
    read_only: bool,
) -> (Tool, Option<Tool>) {
    let (tool, prev, _, _) =
        resolve_spacebar_toggle_pan_mode(active_tool, false, prev_non_hand, false, read_only);
    (tool, prev)
}

/// Text-select-aware Spacebar "Toggle Pan" transition matching `main:src/main.ts` (`_spacePrevTextOnly`).
pub fn resolve_spacebar_toggle_pan_mode(
    active_tool: Tool,
    text_only_selection: bool,
    prev_non_hand: Option<Tool>,
    prev_non_hand_text_only: bool,
    read_only: bool,
) -> (Tool, Option<Tool>, bool, bool) {
    if active_tool != Tool::Hand {
        let saved_text_only = active_tool == Tool::Select && text_only_selection;
        (Tool::Hand, Some(active_tool), false, saved_text_only)
    } else {
        let raw_prev = prev_non_hand
            .filter(|&t| t != Tool::Hand)
            .unwrap_or(Tool::Select);
        let candidate = raw_prev.sanitize_for_read_only(read_only);
        let restored = if candidate == Tool::Hand {
            Tool::Select
        } else {
            candidate
        };
        let restored_text_only =
            restored == Tool::Select && raw_prev == Tool::Select && prev_non_hand_text_only;
        (
            restored,
            Some(restored),
            restored_text_only,
            restored_text_only,
        )
    }
}

/// Pure policy deciding whether editable PDF annotation `TextBox` widgets should
/// accept pointer/focus/IME input. Must be `false` whenever the tab is read-only,
/// another tool (Hand/Select/Pen/Highlighter/Eraser) is active, or any overlay/menu
/// is open so `TextBox` never intercepts strokes, eraser clicks, or NAV-10 dismissal.
pub(super) const fn should_text_boxes_be_interactive(
    read_only: bool,
    tool: Tool,
    has_overlay: bool,
) -> bool {
    !read_only && matches!(tool, Tool::Text) && !has_overlay
}

/// Per-annotation text interactivity policy: locked text boxes are never
/// editable even when the Text tool is active on a writable tab.
pub(super) const fn should_text_box_be_interactive(
    read_only: bool,
    tool: Tool,
    has_overlay: bool,
    locked: bool,
) -> bool {
    !locked && should_text_boxes_be_interactive(read_only, tool, has_overlay)
}

pub const SHAPE_MIN_WIDTH: f32 = 0.5;
pub const SHAPE_MAX_WIDTH: f32 = 40.0;
pub const SHAPE_MIN_OPACITY: f32 = 0.05;
pub const SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY: f32 = 0.35;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapeStyle {
    pub color: u32,
    pub width: f32,
    pub opacity: f32,
    pub sides: u8,
    pub paint: crate::ink::ShapeStyle,
}
impl Default for ShapeStyle {
    fn default() -> Self {
        Self {
            color: 0xef4444,
            width: 2.,
            opacity: 1.0,
            sides: 5,
            paint: crate::ink::ShapeStyle::default(),
        }
    }
}

impl ShapeStyle {
    pub fn set_color(&mut self, color: u32) {
        self.color = color & 0x00FF_FFFF;
    }

    pub fn set_width(&mut self, width: f32) {
        if width.is_finite() {
            self.width = width.clamp(SHAPE_MIN_WIDTH, SHAPE_MAX_WIDTH);
        }
    }

    pub fn set_opacity(&mut self, opacity: f32) {
        if opacity.is_finite() {
            self.opacity = opacity.clamp(SHAPE_MIN_OPACITY, 1.0);
        }
    }

    pub fn set_sides(&mut self, sides: f32) {
        if sides.is_finite() {
            self.sides = sides.round().clamp(3.0, 12.0) as u8;
        }
    }

    pub fn set_fill_color(&mut self, fill_color: Option<u32>) {
        match fill_color {
            None => {
                self.paint.fill_color = None;
                // Prevent accidental invisible closed shapes: clearing fill restores outline
                // whenever not in Highlight Mode (which falls back to stroke color).
                if !self.paint.outline && !self.paint.highlight_mode {
                    self.paint.outline = true;
                }
            }
            Some(rgb) => {
                self.paint.fill_color = Some(rgb & 0x00FF_FFFF);
                if !self.paint.fill_opacity.is_finite() || self.paint.fill_opacity <= 0.0 {
                    self.paint.fill_opacity = if self.paint.highlight_mode {
                        SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY
                    } else {
                        1.0
                    };
                }
            }
        }
    }

    pub fn set_fill_opacity(&mut self, fill_opacity: f32) {
        if fill_opacity.is_finite() {
            self.paint.fill_opacity = fill_opacity.clamp(0.0, 1.0);
            if self.paint.fill_opacity <= 0.0 && !self.paint.outline && !self.paint.highlight_mode {
                self.paint.outline = true;
            }
        }
    }

    pub fn set_corner_radius(&mut self, radius: f32) {
        if radius.is_finite() {
            self.paint.corner_radius = radius.clamp(0.0, crate::ink::SHAPE_MAX_CORNER_RADIUS);
        }
    }

    #[inline]
    pub const fn effective_outline(&self) -> bool {
        !self.paint.highlight_mode && self.paint.outline
    }

    pub fn set_outline(&mut self, outline: bool) {
        if outline {
            self.paint.outline = true;
            self.paint.highlight_mode = false;
        } else {
            self.paint.outline = false;
            // Turning outline off on a closed shape must always leave a visible fill
            // so the user cannot accidentally draw invisible shapes.
            if self.paint.fill_color.is_none() {
                self.paint.fill_color = Some(self.color & 0x00FF_FFFF);
            }
            if !self.paint.fill_opacity.is_finite() || self.paint.fill_opacity <= 0.0 {
                self.paint.fill_opacity = if self.paint.highlight_mode {
                    SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY
                } else {
                    1.0
                };
            }
        }
    }

    pub fn toggle_outline(&mut self) {
        self.set_outline(!self.effective_outline());
    }

    pub fn set_stroke_style(&mut self, stroke_style: crate::ink::ShapeStrokeStyle) {
        self.paint.stroke_style = stroke_style;
    }

    pub fn set_highlight_mode(&mut self, on: bool) {
        if on {
            self.paint.highlight_mode = true;
            self.paint.outline = false;
            if self.paint.fill_color.is_none() {
                self.paint.fill_color = Some(self.color & 0x00FF_FFFF);
            }
            let cur_op = if self.paint.fill_opacity.is_finite() {
                self.paint.fill_opacity
            } else {
                1.0
            };
            if cur_op >= 0.85 || cur_op <= 0.05 {
                self.paint.fill_opacity = SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY;
            }
        } else {
            self.paint.highlight_mode = false;
            self.paint.outline = true;
        }
    }

    pub fn toggle_highlight_mode(&mut self) {
        self.set_highlight_mode(!self.paint.highlight_mode);
    }

    /// Returns a sanitized [`crate::ink::ShapeStyle`] scoped to the capabilities of `shape`
    /// so open segments (`Line`, `Arrow`, `Polyline`) retain `stroke_style` while never
    /// receiving fill/corner/highlight/borderless settings, and `Ellipse` never receives
    /// a non-zero corner radius.
    pub fn sanitized_paint_for_shape(
        &self,
        shape: &crate::ink::FittedShape,
    ) -> crate::ink::ShapeStyle {
        if !shape.is_closed_shape() {
            return crate::ink::ShapeStyle::default().with_stroke_style(self.paint.stroke_style);
        }
        let mut p = self.paint.sanitized();
        if p.highlight_mode {
            p.outline = false;
        } else if !p.outline && (p.fill_color.is_none() || p.fill_opacity <= 0.0) {
            p.outline = true;
        }
        if !shape.supports_corner_radius() {
            p.corner_radius = crate::ink::SHAPE_DEFAULT_CORNER_RADIUS;
        } else {
            p.corner_radius = p
                .corner_radius
                .clamp(0.0, crate::ink::SHAPE_MAX_CORNER_RADIUS);
        }
        p
    }

    /// Returns a sanitized copy scoped to `tool` capabilities.
    pub fn sanitized_for_tool(&self, tool: Tool) -> Self {
        let mut out = *self;
        out.color &= 0x00FF_FFFF;
        out.width = if out.width.is_finite() {
            out.width.clamp(SHAPE_MIN_WIDTH, SHAPE_MAX_WIDTH)
        } else {
            2.0
        };
        out.opacity = if out.opacity.is_finite() {
            out.opacity.clamp(SHAPE_MIN_OPACITY, 1.0)
        } else {
            1.0
        };
        out.sides = out.sides.clamp(3, 12);
        out.paint = out.paint.sanitized();
        match tool {
            Tool::Line | Tool::Arrow => {
                out.paint =
                    crate::ink::ShapeStyle::default().with_stroke_style(out.paint.stroke_style);
            }
            Tool::Ellipse => {
                out.paint.corner_radius = crate::ink::SHAPE_DEFAULT_CORNER_RADIUS;
                if out.paint.highlight_mode {
                    out.paint.outline = false;
                } else if !out.paint.outline
                    && (out.paint.fill_color.is_none() || out.paint.fill_opacity <= 0.0)
                {
                    out.paint.outline = true;
                }
            }
            Tool::Rectangle | Tool::Polygon | Tool::FreeformShape => {
                out.paint.corner_radius = out
                    .paint
                    .corner_radius
                    .clamp(0.0, crate::ink::SHAPE_MAX_CORNER_RADIUS);
                if out.paint.highlight_mode {
                    out.paint.outline = false;
                } else if !out.paint.outline
                    && (out.paint.fill_color.is_none() || out.paint.fill_opacity <= 0.0)
                {
                    out.paint.outline = true;
                }
            }
            _ => {}
        }
        out
    }
}

/// Independent default style presets for each geometric shape tool (`Rectangle`, `Ellipse`,
/// `Line`, `Arrow`, `Polygon`, `FreeformShape`), matching per-tool shape persistence in `main:toolbar.ts`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ShapeToolPresets {
    pub rectangle: ShapeStyle,
    pub ellipse: ShapeStyle,
    pub line: ShapeStyle,
    pub arrow: ShapeStyle,
    pub polygon: ShapeStyle,
    pub freeform_shape: ShapeStyle,
}

impl ShapeToolPresets {
    pub fn for_tool(&self, tool: Tool) -> ShapeStyle {
        match tool {
            Tool::Rectangle => self.rectangle,
            Tool::Ellipse => self.ellipse,
            Tool::Line => self.line,
            Tool::Arrow => self.arrow,
            Tool::Polygon => self.polygon,
            Tool::FreeformShape => self.freeform_shape,
            _ => self.rectangle,
        }
    }

    pub fn set_for_tool(&mut self, tool: Tool, style: ShapeStyle) {
        let clean = style.sanitized_for_tool(tool);
        match tool {
            Tool::Rectangle => self.rectangle = clean,
            Tool::Ellipse => self.ellipse = clean,
            Tool::Line => self.line = clean,
            Tool::Arrow => self.arrow = clean,
            Tool::Polygon => self.polygon = clean,
            Tool::FreeformShape => self.freeform_shape = clean,
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SidebarTab {
    #[default]
    Thumbnails,
    Outline,
    Annotations,
    Search,
    History,
}

impl SidebarTab {
    pub const ALL: [Self; 5] = [
        Self::Thumbnails,
        Self::Outline,
        Self::Annotations,
        Self::Search,
        Self::History,
    ];

    pub const fn title(self) -> &'static str {
        match self {
            Self::Thumbnails => "Pages",
            Self::Outline => "Outline",
            Self::Annotations => "Annotations",
            Self::Search => "Search",
            Self::History => "History",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AnnotationFilter {
    #[default]
    All,
    Ink,
    Shapes,
    Text,
}

impl AnnotationFilter {
    pub const ALL: [Self; 4] = [Self::All, Self::Ink, Self::Shapes, Self::Text];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Ink => "Ink",
            Self::Shapes => "Shapes",
            Self::Text => "Text",
        }
    }

    pub const fn matches(self, cat: EditCategory) -> bool {
        match self {
            Self::All => true,
            Self::Ink => matches!(cat, EditCategory::Ink),
            Self::Shapes => matches!(cat, EditCategory::Shape),
            Self::Text => matches!(cat, EditCategory::Text),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SettingsTab {
    #[default]
    Appearance,
    Toolbar,
    PenInput,
    Guides,
    Viewer,
    Shortcuts,
    About,
}

impl SettingsTab {
    pub const ALL: [Self; 7] = [
        Self::Appearance,
        Self::Toolbar,
        Self::PenInput,
        Self::Guides,
        Self::Viewer,
        Self::Shortcuts,
        Self::About,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Appearance => "Appearance",
            Self::Toolbar => "Toolbar",
            Self::PenInput => "Pen & Input",
            Self::Guides => "Guides & Snapping",
            Self::Viewer => "Viewer & Reading",
            Self::Shortcuts => "Shortcuts",
            Self::About => "About",
        }
    }

    pub const fn subtitle(self) -> &'static str {
        match self {
            Self::Appearance => "Neo-Brutalist palettes, system light/dark, typography & rhythm.",
            Self::Toolbar => "Profiles, tool library, custom presets, stacking, docking & icons.",
            Self::PenInput => "Ink smoothing, pressure response, palm rejection & spacebar pan.",
            Self::Guides => "Guides for arranging items, drawing shapes and using the ruler.",
            Self::Viewer => "Page layout, reading tints, render quality & focus controls.",
            Self::Shortcuts => "Rebind toolbar slot, history & tab keys with non-Latin fallback.",
            Self::About => "Native offline PDF reader and ink annotation workspace.",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ShelfFilter {
    #[default]
    Home,
    Starred,
    Unfiled,
    Trash,
    Folder(usize),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ShelfViewMode {
    #[default]
    Grid,
    List,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToastKind {
    Info,
    Success,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileFormMode {
    Clone,
    Rename,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolLibraryCategory {
    #[default]
    All,
    Freeform,
    Shapes,
    Insert,
}

impl ToolLibraryCategory {
    pub const ALL: [Self; 4] = [Self::All, Self::Freeform, Self::Shapes, Self::Insert];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Freeform => "Free-form",
            Self::Shapes => "Shapes",
            Self::Insert => "Insert",
        }
    }

    pub const fn matches_tool(self, tool: Tool) -> bool {
        match self {
            Self::All => true,
            Self::Freeform => matches!(tool, Tool::Pen | Tool::Highlighter | Tool::Eraser),
            Self::Shapes => tool.is_shape(),
            Self::Insert => matches!(tool, Tool::Text | Tool::StickyNote | Tool::Link),
        }
    }
}

#[derive(Clone)]
pub struct SlotEditorDraft {
    pub editing_slot_id: Option<String>,
    pub tool: Tool,
    pub label_field: Entity<TextBox>,
    pub preset: SlotPreset,
}

#[derive(Clone, Debug, PartialEq)]
pub enum SlotDraftChange {
    PenMode(PenMode),
    PenColor(u32),
    PenWidth(f32),
    PenOpacity(f32),
    PenCursor(PenCursor),
    HlTip(HighlighterTip),
    HlColor(u32),
    HlWidth(f32),
    HlOpacity(f32),
    HlBlend(HighlighterBlendMode),
    HlToggleStraight,
    HlTogglePressure,
    HlCursor(HighlighterCursor),
    EraserMode(EraserMode),
    EraserWidth(f32),
    EraserCursor(EraserCursor),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToastState {
    pub message: String,
    pub kind: ToastKind,
    pub action_label: Option<&'static str>,
    pub undo_hide: bool,
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionDocSummary {
    pub path: PathBuf,
    pub title: String,
    pub pages: usize,
    pub opened_seq: u64,
    pub folder: Option<usize>,
    pub starred: bool,
    pub trashed: bool,
    pub order: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutlineRowSummary {
    pub index: usize,
    pub depth: usize,
    pub title: String,
    pub has_children: bool,
    pub collapsed: bool,
    pub has_target: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnnotationItemSummary {
    pub index: usize,
    pub page: usize,
    pub label: String,
    pub preview: Option<String>,
    pub category: EditCategory,
    pub color: u32,
    pub locked: bool,
    pub history_revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchMatchSummary {
    pub index: usize,
    pub page: usize,
    pub snippet: String,
    pub active: bool,
}

#[derive(Clone)]
pub struct SearchSidebarSnapshot {
    pub field: Entity<TextBox>,
    pub query: String,
    pub status: String,
    pub skipped: usize,
    pub hits: Vec<SearchMatchSummary>,
    pub scroll: UniformListScrollHandle,
}

#[derive(Clone)]
pub struct PasswordViewState {
    pub title: String,
    pub field: Entity<TextBox>,
    pub shown: bool,
    pub retry: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfirmKind {
    CloseTab(u64),
    CloseOtherTabs(u64),
    CloseWindow,
    OpenExternalUrl(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfirmDialogState {
    pub title: String,
    pub detail: String,
    pub confirm_label: &'static str,
    pub danger: bool,
    pub kind: ConfirmKind,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ToolbarDragState {
    pub start_x: f32,
    pub start_y: f32,
    pub current_x: f32,
    pub current_y: f32,
    pub active: bool,
    pub target: Option<(ToolbarDock, bool)>,
}

/// Floating contextual rectangle corner-lock pill anchored to a single selected
/// unlocked rectangle (`fp-rect-corner-mode-btn` in `floating-props.ts`).
/// Contextual action variant rendered in the floating single-shape pill
/// (`fp-rect-corner-mode-btn` / `fp-make-rect-btn` in `floating-props.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FloatingRectControlKind {
    /// Toggle between `90° Rect` (`locked == true`) and `Free Vertex` (`locked == false`)
    /// for a single selected unlocked `Rectangle`.
    CornerLock { locked: bool },
    /// Convert a single selected unlocked 4-vertex `Polygon` back into a clean 90° `Rectangle`
    /// (`Make 90° Rect`).
    MakeRect,
}

/// Color control metadata for the floating selection bar when the active
/// selection contains at least one editable colorable annotation (`Edit::Ink`
/// pen/highlighter or `Edit::Shape`, unlocked).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FloatingColorControl {
    /// Active color displayed on the floating color bubble (`0xRRGGBB`,
    /// reflecting live Studio Color Picker preview while open for Selection).
    pub current_color: u32,
    /// True when every editable colorable annotation in the selection is a highlighter.
    pub all_highlighters: bool,
    /// True when the Studio Color Picker is currently open targeting this selection.
    pub picker_open: bool,
}

/// Stroke style preview archetype derived from the primary selected styled annotation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SelectionPreviewKind {
    Pen {
        mode: PenMode,
        has_pressure: bool,
        curve: PressureCurve,
        strength: PressureStrength,
    },
    Highlighter {
        tip: HighlighterTip,
        blend: HighlighterBlendMode,
        has_pressure: bool,
        curve: PressureCurve,
        strength: PressureStrength,
    },
    Shape,
}

/// Live stroke width / opacity drag preview snapshot without mutating `History`.
/// Borrowed directly by `viewport.rs` at paint time (zero per-frame clones or
/// `StrokePrimitives`/raster rebuilds); commits in ONE atomic undo step on release.
#[derive(Clone, Debug, PartialEq)]
pub struct SelectionStylePreview {
    pub tab_uid: u64,
    pub revision: u64,
    pub page: usize,
    /// Strictly ascending sorted indices of unlocked editable Ink/Shape items.
    pub indices: Vec<usize>,
    pub width: Option<f32>,
    pub opacity: Option<f32>,
    pub fill_opacity: Option<f32>,
    pub corner_radius: Option<f32>,
    /// Cached outline overrides for `Edit::Ink` indices when `width` is previewed,
    /// sorted ascending by index for O(log k) binary search during painting.
    pub ink_outlines: Vec<(usize, Arc<[crate::ink::OutlineCmd]>)>,
    pub cached_width_q: Option<i32>,
}

impl SelectionStylePreview {
    #[inline]
    pub fn outline_for(&self, index: usize) -> Option<&[crate::ink::OutlineCmd]> {
        self.ink_outlines
            .binary_search_by_key(&index, |&(idx, _)| idx)
            .ok()
            .map(|pos| self.ink_outlines[pos].1.as_ref())
    }
}

/// Live stroke width and opacity metadata for the floating selection bar when
/// the active selection contains editable styled annotations (`Edit::Ink` or `Edit::Shape`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatingStyleControl {
    /// Active displayed stroke width (`0.5..=120.0`, reflecting live preview while dragging).
    pub current_width: f32,
    /// Maximum value for the inline width slider (`60.0` for ink/shapes, matching `main`).
    pub width_slider_max: f32,
    /// Active displayed opacity (`0.01..=1.0`, reflecting live preview while dragging).
    pub current_opacity: f32,
}

/// Positioned native floating selection control bar incorporating color controls,
/// live stroke width & opacity controls, single-shape contextual controls
/// (`90° Rect` / `Free Vertex`, `Make 90° Rect`), multi-object align/distribute
/// actions, Properties Inspector toggle, Lock/Unlock, and Delete (`Phase 5.1`,
/// `floating-props.ts`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatingSelectionBar {
    /// Left X in window coordinates (logical px).
    pub left: f32,
    /// Top Y in window coordinates (logical px).
    pub top: f32,
    /// Exact computed width in logical px (responsive, never clips viewport).
    pub width: f32,
    /// Exact computed height in logical px (single-row or wrapped multi-row).
    pub height: f32,
    /// Maximum inner content width available for wrapping sections cleanly.
    pub max_inner_width: f32,
    /// True when the bar flipped above the selection to avoid clipping at the bottom edge.
    pub placed_above: bool,
    /// Optional color bubble + quick swatch strip for selected editable ink/highlighters/shapes.
    pub color_control: Option<FloatingColorControl>,
    /// Optional live stroke width & opacity controls for selected editable ink/highlighters/shapes.
    pub style_control: Option<FloatingStyleControl>,
    /// Whether the general opacity slider should be shown (hidden when every styled item is a closed shape).
    pub show_general_opacity: bool,
    /// Optional closed-shape fill color, independent fill opacity, and highlight mode controls (`Phase 5.2`).
    pub shape_fill_control: Option<FloatingShapeFillControl>,
    /// Optional corner radius control for `Rectangle` and closed `Polygon` (`Phase 5.2`).
    pub corner_radius_control: Option<FloatingCornerRadiusControl>,
    /// Optional single-shape contextual control (`90° Rect`/`Free Vertex` or `Make 90° Rect`).
    pub rect_control: Option<FloatingRectControlKind>,
    /// Show the 6 multi-object alignment buttons (`>= 2` unlocked).
    pub show_align: bool,
    /// Show the 2 equal-gap distribution buttons (`>= 3` unlocked).
    pub show_distribute: bool,
    /// True when the native Properties Inspector panel is open.
    pub properties_open: bool,
    /// True when Delete is permitted (no locked items in selection).
    pub can_delete: bool,
    /// True when every selected annotation is locked (renders active `Unlock` state).
    pub locked: bool,
    /// Number of selected annotations.
    pub selected_count: usize,
}

/// Identifies one of the editable text fields inside the Properties Inspector.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PropertiesFieldKind {
    ColorHex,
    FillHex,
    Width,
    FillOpacity,
    CornerRadius,
    Opacity,
}

/// Exact selection target captured when the user starts editing a Properties
/// Inspector input field, ensuring drafts commit only to the original selection
/// and stale queued `on_blur` callbacks are strict no-ops.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PropertiesDraftTarget {
    pub tab_uid: u64,
    pub revision: u64,
    pub page: usize,
    pub indices: Vec<usize>,
}

/// Uncommitted draft text captured against a specific [`PropertiesDraftTarget`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PropertiesPendingDraft {
    pub target: PropertiesDraftTarget,
    pub raw: String,
    pub generation: u64,
}

/// Per-field draft tracker owned by an open [`PropertiesInspectorState`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PropertiesDraftSet {
    pub color_hex: Option<PropertiesPendingDraft>,
    pub fill_hex: Option<PropertiesPendingDraft>,
    pub width: Option<PropertiesPendingDraft>,
    pub fill_opacity: Option<PropertiesPendingDraft>,
    pub corner_radius: Option<PropertiesPendingDraft>,
    pub opacity: Option<PropertiesPendingDraft>,
    pub next_gen: u64,
}

impl PropertiesDraftSet {
    pub(super) fn slot(&self, kind: PropertiesFieldKind) -> &Option<PropertiesPendingDraft> {
        match kind {
            PropertiesFieldKind::ColorHex => &self.color_hex,
            PropertiesFieldKind::FillHex => &self.fill_hex,
            PropertiesFieldKind::Width => &self.width,
            PropertiesFieldKind::FillOpacity => &self.fill_opacity,
            PropertiesFieldKind::CornerRadius => &self.corner_radius,
            PropertiesFieldKind::Opacity => &self.opacity,
        }
    }

    pub(super) fn slot_mut(
        &mut self,
        kind: PropertiesFieldKind,
    ) -> &mut Option<PropertiesPendingDraft> {
        match kind {
            PropertiesFieldKind::ColorHex => &mut self.color_hex,
            PropertiesFieldKind::FillHex => &mut self.fill_hex,
            PropertiesFieldKind::Width => &mut self.width,
            PropertiesFieldKind::FillOpacity => &mut self.fill_opacity,
            PropertiesFieldKind::CornerRadius => &mut self.corner_radius,
            PropertiesFieldKind::Opacity => &mut self.opacity,
        }
    }

    pub(super) fn record_edit(
        &mut self,
        kind: PropertiesFieldKind,
        raw: String,
        target: Option<PropertiesDraftTarget>,
    ) -> Option<u64> {
        let target = target?;
        self.next_gen += 1;
        let generation = self.next_gen;
        *self.slot_mut(kind) = Some(PropertiesPendingDraft {
            target,
            raw,
            generation,
        });
        Some(generation)
    }

    pub(super) fn cancel(&mut self, kind: PropertiesFieldKind) {
        *self.slot_mut(kind) = None;
    }

    pub(super) fn clear_all(&mut self) {
        self.color_hex = None;
        self.fill_hex = None;
        self.width = None;
        self.fill_opacity = None;
        self.corner_radius = None;
        self.opacity = None;
    }

    pub(super) fn has_matching_target(
        &self,
        kind: PropertiesFieldKind,
        target: &PropertiesDraftTarget,
    ) -> bool {
        self.slot(kind)
            .as_ref()
            .is_some_and(|d| &d.target == target)
    }

    pub(super) fn drop_if_stale(
        &mut self,
        kind: PropertiesFieldKind,
        target: &PropertiesDraftTarget,
    ) {
        if self
            .slot(kind)
            .as_ref()
            .is_some_and(|d| &d.target != target)
        {
            *self.slot_mut(kind) = None;
        }
    }

    pub(super) fn advance_matching_revision(&mut self, tab_uid: u64, old_rev: u64, new_rev: u64) {
        for slot in [
            &mut self.color_hex,
            &mut self.fill_hex,
            &mut self.width,
            &mut self.fill_opacity,
            &mut self.corner_radius,
            &mut self.opacity,
        ] {
            if let Some(draft) = slot.as_mut()
                && draft.target.tab_uid == tab_uid
                && draft.target.revision == old_rev
            {
                draft.target.revision = new_rev;
            }
        }
    }
}

/// Outcome of committing a Properties Inspector field draft.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PropertiesDraftCommitOutcome {
    /// No matching pending draft, stale callback/target, or active slider preview -> strict no-op.
    NoOp,
    /// Draft belonged to the current selection but could not be parsed -> dropped without mutating history.
    RevertedInvalid,
    /// Draft belonged to the current selection and parsed cleanly (`changed` indicates history mutation).
    Committed { changed: bool },
}

/// Captures the current valid selection as a [`PropertiesDraftTarget`].
fn capture_properties_draft_target(
    tab_uid: u64,
    history_revision: u64,
    object: &Option<objects::ObjectSelection>,
) -> Option<PropertiesDraftTarget> {
    let sel = object.as_ref()?;
    if sel.revision != history_revision || sel.is_dragging() || sel.indices.is_empty() {
        return None;
    }
    Some(PropertiesDraftTarget {
        tab_uid,
        revision: history_revision,
        page: sel.page,
        indices: sel.indices.clone(),
    })
}

/// Pure draft-commit state machine shared by Enter, pre-mutation flush, and queued `on_blur`.
///
/// Guarantees:
/// - Stale `anim_gen`, mismatched tab/revision/page/selection indices, or already-consumed
///   drafts (flushed or canceled via Escape) are strict no-ops.
/// - Queued `on_blur` callbacks NEVER overwrite or cancel an active slider preview.
/// - Valid drafts commit only to the original captured selection indices.
#[allow(clippy::too_many_arguments)]
fn commit_properties_draft_state(
    drafts: &mut PropertiesDraftSet,
    kind: PropertiesFieldKind,
    from_blur: bool,
    expected_anim_gen: Option<u64>,
    inspector_anim_gen: u64,
    has_active_style_preview: bool,
    has_blocking_overlay: bool,
    tab_uid: u64,
    read_only: bool,
    object: &mut Option<objects::ObjectSelection>,
    select_gesture: &Option<objects::SelectGesture>,
    history: &mut History,
) -> PropertiesDraftCommitOutcome {
    if expected_anim_gen.is_some_and(|g| g != inspector_anim_gen) {
        return PropertiesDraftCommitOutcome::NoOp;
    }
    if from_blur && (has_active_style_preview || has_blocking_overlay) {
        return PropertiesDraftCommitOutcome::NoOp;
    }
    let Some(draft) = drafts.slot(kind).clone() else {
        return PropertiesDraftCommitOutcome::NoOp;
    };
    let matches_target = !read_only
        && draft.target.tab_uid == tab_uid
        && draft.target.revision == history.revision
        && object.as_ref().is_some_and(|sel| {
            sel.revision == history.revision
                && !sel.is_dragging()
                && sel.page == draft.target.page
                && sel.indices == draft.target.indices
        });
    if !matches_target {
        drafts.cancel(kind);
        return PropertiesDraftCommitOutcome::NoOp;
    }
    drafts.cancel(kind);
    match kind {
        PropertiesFieldKind::ColorHex => match ui::normalize_hex_color(&draft.raw) {
            Some(color) => {
                let changed = objects::apply_color_to_selection_state(
                    object,
                    select_gesture,
                    history,
                    read_only,
                    Some(&draft.target.indices),
                    color,
                );
                PropertiesDraftCommitOutcome::Committed { changed }
            }
            None => PropertiesDraftCommitOutcome::RevertedInvalid,
        },
        PropertiesFieldKind::FillHex => {
            match shape_selection_style::parse_fill_hex_input(&draft.raw) {
                Some(fill_color) => {
                    let changed = shape_selection_style::apply_fill_color_to_selection_state(
                        object,
                        select_gesture,
                        history,
                        read_only,
                        Some(&draft.target.indices),
                        fill_color,
                    );
                    PropertiesDraftCommitOutcome::Committed { changed }
                }
                None => PropertiesDraftCommitOutcome::RevertedInvalid,
            }
        }
        PropertiesFieldKind::Width => match ui::parse_width_input(&draft.raw) {
            Some(width) => {
                let changed = objects::apply_width_to_selection_state(
                    object,
                    select_gesture,
                    history,
                    read_only,
                    Some(&draft.target.indices),
                    width,
                );
                PropertiesDraftCommitOutcome::Committed { changed }
            }
            None => PropertiesDraftCommitOutcome::RevertedInvalid,
        },
        PropertiesFieldKind::FillOpacity => {
            match shape_selection_style::parse_fill_opacity_pct_input(&draft.raw) {
                Some(pct) => {
                    let changed = shape_selection_style::apply_fill_opacity_to_selection_state(
                        object,
                        select_gesture,
                        history,
                        read_only,
                        Some(&draft.target.indices),
                        pct as f32 / 100.0,
                    );
                    PropertiesDraftCommitOutcome::Committed { changed }
                }
                None => PropertiesDraftCommitOutcome::RevertedInvalid,
            }
        }
        PropertiesFieldKind::CornerRadius => {
            match shape_selection_style::parse_corner_radius_input(&draft.raw) {
                Some(radius) => {
                    let changed = shape_selection_style::apply_corner_radius_to_selection_state(
                        object,
                        select_gesture,
                        history,
                        read_only,
                        Some(&draft.target.indices),
                        radius,
                    );
                    PropertiesDraftCommitOutcome::Committed { changed }
                }
                None => PropertiesDraftCommitOutcome::RevertedInvalid,
            }
        }
        PropertiesFieldKind::Opacity => match ui::parse_opacity_pct_input(&draft.raw) {
            Some(pct) => {
                let changed = objects::apply_opacity_to_selection_state(
                    object,
                    select_gesture,
                    history,
                    read_only,
                    Some(&draft.target.indices),
                    pct as f32 / 100.0,
                );
                PropertiesDraftCommitOutcome::Committed { changed }
            }
            None => PropertiesDraftCommitOutcome::RevertedInvalid,
        },
    }
}

/// Outside-click dismissal decision for the Studio Color Picker,
/// mirroring `main:src/ui/components/color-picker.ts`:
/// - Changed valid color -> commit (`ApplyColorPicker`)
/// - Unchanged color or invalid hex -> cancel (`CancelColorPicker`)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColorPickerOutsideAction {
    Commit,
    Cancel,
}

#[inline]
pub fn resolve_color_picker_outside_click(
    initial_color: u32,
    current_color: u32,
    hex_invalid: bool,
) -> ColorPickerOutsideAction {
    if !hex_invalid && (current_color & 0x00FF_FFFF) != (initial_color & 0x00FF_FFFF) {
        ColorPickerOutsideAction::Commit
    } else {
        ColorPickerOutsideAction::Cancel
    }
}

/// Recognizes `Ctrl+V` / `Cmd+V` across Latin and normalized non-Latin keyboard
/// layouts (including Persian `Ctrl+ر`, Cyrillic `Ctrl+м`, Greek `Ctrl+ω`),
/// while rejecting `AltGr` (`Ctrl+Alt`) and shifted chords.
pub fn is_paste_keystroke(key: &str, key_char: Option<&str>, mods: Modifiers) -> bool {
    if (mods.control && mods.alt) || mods.alt || mods.shift || !(mods.control || mods.platform) {
        return false;
    }
    let key_lower = key.to_lowercase();
    if normalize_shortcut_key(&key_lower) == "v" {
        return true;
    }
    key_char.is_some_and(|ch| normalize_shortcut_key(&ch.to_lowercase()) == "v")
}

/// Live editable input state owned by an open native Properties Inspector panel.
#[derive(Clone)]
pub struct PropertiesInspectorState {
    pub color_hex_field: Entity<TextBox>,
    pub fill_hex_field: Entity<TextBox>,
    pub width_field: Entity<TextBox>,
    pub fill_opacity_field: Entity<TextBox>,
    pub corner_radius_field: Entity<TextBox>,
    pub opacity_field: Entity<TextBox>,
    pub color_hex_invalid: bool,
    pub fill_hex_invalid: bool,
    pub width_invalid: bool,
    pub fill_opacity_invalid: bool,
    pub corner_radius_invalid: bool,
    pub opacity_invalid: bool,
    pub last_synced_color_hex: String,
    pub last_synced_fill_hex: String,
    pub last_synced_width: String,
    pub last_synced_fill_opacity: String,
    pub last_synced_corner_radius: String,
    pub last_synced_opacity: String,
    pub drafts: PropertiesDraftSet,
    pub anim_gen: u64,
}

impl PropertiesInspectorState {
    pub(super) fn field(&self, kind: PropertiesFieldKind) -> &Entity<TextBox> {
        match kind {
            PropertiesFieldKind::ColorHex => &self.color_hex_field,
            PropertiesFieldKind::FillHex => &self.fill_hex_field,
            PropertiesFieldKind::Width => &self.width_field,
            PropertiesFieldKind::FillOpacity => &self.fill_opacity_field,
            PropertiesFieldKind::CornerRadius => &self.corner_radius_field,
            PropertiesFieldKind::Opacity => &self.opacity_field,
        }
    }
}

/// Effective style values rendered in the Properties Inspector (accounting for
/// live color picker and width/opacity slider previews).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PropertiesStyleSnapshot {
    pub color: u32,
    pub width: f32,
    pub width_slider_max: f32,
    pub opacity: f32,
    pub preview_kind: SelectionPreviewKind,
}

/// Computed view-model snapshot passed to `ui::properties` each frame when open.
#[derive(Clone, Debug, PartialEq)]
pub struct PropertiesInspectorView {
    pub selected_count: usize,
    pub editable_style_count: usize,
    pub all_locked: bool,
    pub has_locked: bool,
    pub all_highlighters: bool,
    pub has_shape: bool,
    pub style: Option<PropertiesStyleSnapshot>,
    pub primary_shape_archetype: Option<ShapePreviewArchetype>,
    pub shape_style: Option<PropertiesShapeStyleSnapshot>,
    pub rect_control: Option<FloatingRectControlKind>,
    pub show_align: bool,
    pub show_distribute: bool,
    pub color_picker_open: bool,
}

/// Window-space anchor rectangle used to place the reusable Studio Color Picker.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ColorPickerAnchor {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
}

/// Logical caller target when opening the reusable GPUI Studio Color Picker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ColorPickerTarget {
    Selection,
    SelectionFill,
    Pen { slot_id: Option<String> },
    Highlighter { slot_id: Option<String> },
    Shape,
    ShapeFill,
    SlotDraftPen,
    SlotDraftHighlighter,
}

/// Resolved snapshot target owned by an open [`ColorPickerState`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ColorPickerResolvedTarget {
    Selection {
        tab_uid: u64,
        revision: u64,
        page: usize,
        indices: Vec<usize>,
    },
    SelectionFill {
        tab_uid: u64,
        revision: u64,
        page: usize,
        indices: Vec<usize>,
    },
    Pen {
        slot_id: Option<String>,
    },
    Highlighter {
        slot_id: Option<String>,
    },
    Shape,
    ShapeFill {
        initial_fill: Option<u32>,
        initial_fill_opacity_milli: u16,
    },
    SlotDraftPen,
    SlotDraftHighlighter,
}

/// Live state for the reusable GPUI Studio Color Picker overlay.
#[derive(Clone)]
pub struct ColorPickerState {
    pub target: ColorPickerResolvedTarget,
    pub title: &'static str,
    pub anchor: ColorPickerAnchor,
    pub initial_color: u32,
    pub current_color: u32,
    pub hue: f32,
    pub sat: f32,
    pub val: f32,
    pub hex_field: Entity<TextBox>,
    pub hex_invalid: bool,
    pub last_synced_hex: String,
    pub preview_active: bool,
    pub anim_gen: u64,
}

impl ColorPickerState {
    /// Returns `(preview_rgb, target_indices)` when this picker targets
    /// `SelectionFill`, has received user input, and matches the active tab,
    /// history revision, and page.
    pub(super) fn active_selection_fill_preview(
        &self,
        read_only: bool,
        tab_uid: u64,
        revision: u64,
        page: usize,
    ) -> Option<(u32, &[usize])> {
        shape_selection_style::active_selection_fill_preview(
            &self.target,
            self.current_color,
            self.preview_active,
            read_only,
            tab_uid,
            revision,
            page,
        )
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct OverlayMenuFlags {
    pub panel: bool,
    pub view_menu: bool,
    pub tab_dropdown: bool,
    pub tab_menu: bool,
    pub annotation_menu: bool,
    pub fullscreen_menu: bool,
}

impl OverlayMenuFlags {
    pub(super) fn dismiss_all(&mut self) -> bool {
        let had_any = self.panel
            || self.view_menu
            || self.tab_dropdown
            || self.tab_menu
            || self.annotation_menu
            || self.fullscreen_menu;
        self.panel = false;
        self.view_menu = false;
        self.tab_dropdown = false;
        self.tab_menu = false;
        self.annotation_menu = false;
        self.fullscreen_menu = false;
        had_any
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolbarGroupMenu {
    Selection,
    Favorite(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SpacebarOutcome {
    pub tool: Tool,
    pub text_only_selection: bool,
    pub prev_non_hand: Option<Tool>,
    pub prev_non_hand_text_only: bool,
    pub space_hold_active: bool,
    pub dismissed_menus: bool,
    pub changed: bool,
}

/// Pure Spacebar transition for both `HoldHand` and `TogglePan` modes.
/// Always dismisses all open menus (`panel`, `view_menu`, `tab_dropdown`, `tab_menu`)
/// consistently regardless of active tool or spacebar mode.
#[cfg(test)]
pub(super) fn resolve_spacebar_down(
    behavior: SpacebarBehavior,
    active_tool: Tool,
    prev_non_hand: Option<Tool>,
    space_hold_active: bool,
    read_only: bool,
    menus: &mut OverlayMenuFlags,
) -> SpacebarOutcome {
    resolve_spacebar_down_mode(
        behavior,
        active_tool,
        false,
        prev_non_hand,
        false,
        space_hold_active,
        read_only,
        menus,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_spacebar_down_mode(
    behavior: SpacebarBehavior,
    active_tool: Tool,
    text_only_selection: bool,
    prev_non_hand: Option<Tool>,
    prev_non_hand_text_only: bool,
    space_hold_active: bool,
    read_only: bool,
    menus: &mut OverlayMenuFlags,
) -> SpacebarOutcome {
    let dismissed_menus = menus.dismiss_all();
    match behavior {
        SpacebarBehavior::HoldHand => {
            if active_tool != Tool::Hand && !space_hold_active {
                SpacebarOutcome {
                    tool: Tool::Hand,
                    text_only_selection: false,
                    prev_non_hand: Some(active_tool),
                    prev_non_hand_text_only: active_tool == Tool::Select && text_only_selection,
                    space_hold_active: true,
                    dismissed_menus,
                    changed: true,
                }
            } else {
                SpacebarOutcome {
                    tool: active_tool,
                    text_only_selection: active_tool == Tool::Select && text_only_selection,
                    prev_non_hand,
                    prev_non_hand_text_only,
                    space_hold_active,
                    dismissed_menus,
                    changed: dismissed_menus,
                }
            }
        }
        SpacebarBehavior::TogglePan => {
            let (next, prev, next_text_only, prev_text_only) = resolve_spacebar_toggle_pan_mode(
                active_tool,
                text_only_selection,
                prev_non_hand,
                prev_non_hand_text_only,
                read_only,
            );
            SpacebarOutcome {
                tool: next,
                text_only_selection: next_text_only,
                prev_non_hand: prev,
                prev_non_hand_text_only: prev_text_only,
                space_hold_active: false,
                dismissed_menus,
                changed: true,
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TabDisplayMode {
    #[default]
    Auto,
    Dropdown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabSummary {
    pub path: PathBuf,
    pub uid: u64,
    pub title: String,
    pub dirty: bool,
    pub read_only: bool,
    pub pages: usize,
    pub has_path: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TabMenu {
    pub index: usize,
    pub x: f32,
    pub y: f32,
}

/// Active native GPUI right-click context menu for canvas annotations / paste.
#[derive(Clone, Debug, PartialEq)]
pub struct AnnotationContextMenu {
    /// Window-space anchor coordinates (logical px) where the user right-clicked.
    pub x: f32,
    pub y: f32,
    /// Owning tab UID (stale guard across tab switches / closes).
    pub tab_uid: u64,
    /// Document history revision when opened (stale guard).
    pub revision: u64,
    /// Target PDF page index.
    pub page: usize,
    /// Target page-space point where right-click occurred (used for Paste).
    pub page_point: Vec2,
    /// Number of selected unlocked annotations (`0` = empty-canvas menu).
    pub selected_count: usize,
    /// Number of unlocked selectable annotations on `page` (enables/disables "Select all on page").
    pub page_selectable_count: usize,
    /// Label for the Paste action when pasteable clipboard content is available.
    pub paste_label: Option<String>,
}

pub use renderer::RenderQuality;
pub use tabs::use_tab_dropdown;

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    File(FileCommand, usize),
    Bookmark(usize),
    TogglePageSelection,
    AllPages,
    SelectPage(usize, bool),
    Open,
    OpenHomeShelf,
    ReturnToEditor,
    ShelfFilter(ShelfFilter),
    ToggleShelfSidebar,
    ToggleShelfRecents,
    ShelfViewMode(ShelfViewMode),
    ToggleShelfSearch,
    ClearShelfSearch,
    OpenSessionDoc(usize),
    Tab(usize),
    MoveTab(usize, usize),
    CloseTab,
    CloseTabAt(usize),
    CloseOtherTabs(usize),
    RevealTab(usize),
    DuplicateReadOnly(usize),
    TabDisplay(TabDisplayMode),
    TabDropdown,
    OpenTabMenu(usize, f32, f32),
    DismissTabOverlays,
    DismissOverlays,
    ViewMenu,
    Mode(ViewMode),
    Tint(Tint),
    Quality(RenderQuality),
    FitPage,
    FitHeight,
    ZoomPercent(f32),
    ResetView,
    StepPage(i32),
    Flush,
    Search,
    SearchPrev,
    SearchNext,
    SearchClear,
    SearchSelectMatch(usize),
    Outline,
    SidebarTab(SidebarTab),
    ToggleOutlineBranch(usize),
    ActivateOutlineEntry(usize),
    AnnotationFilter(AnnotationFilter),
    JumpHistoryStep(usize),
    Back,
    Sidebar,
    // Appearance & Neo UI
    Theme,
    ThemeMode(ThemeMode),
    Palette(NeoPalette),
    CustomAccent(u32),
    Density(UiDensity),
    NumberFont(NumberFont),
    ToolIconStyle(ToolIconStyle),
    TogglePageShadows,
    ToggleReducedMotion,
    ToolbarDock(ToolbarDock),
    ToggleToolbarEdgeBar,
    SetToolbarFloat(f32, f32),
    SetToolbarPopoverTrigger(ToolbarPopoverTrigger),
    // Toolbar Profiles, Tool Library, Custom Slots & Grouping (`TBR-02..04`)
    ToggleProfilesMenu,
    CloseProfilesMenu,
    SwitchToolbarProfile(String),
    StartProfileForm(ProfileFormMode),
    SubmitProfileForm,
    CancelProfileForm,
    DeleteToolbarProfile,
    ExportToolbarProfileFile,
    ImportToolbarProfileFile,
    CopyToolbarProfileJson,
    OpenImportJsonDialog,
    CloseImportJsonDialog,
    PasteIntoImportJson,
    SubmitImportJson,
    ToggleToolLibrary,
    CloseToolLibrary,
    ToolLibraryCategory(ToolLibraryCategory),
    ClearToolLibrarySearch,
    ToggleToolbarBuiltinTool(Tool),
    OpenNewSlotEditor(Tool),
    OpenEditSlotEditor(String),
    UpdateSlotDraft(SlotDraftChange),
    SaveSlotEditor,
    CloseSlotEditor,
    ActivateToolbarSlot(String),
    SelectToolbarToolFromBar(Tool),
    SelectToolbarSlotFromBar(String),
    OpenSlotPanel(String),
    HideToolbarItem(String),
    UndoHideToolbarItem,
    RestoreToolbarSlot(String),
    DeleteToolbarSlot(String),
    ToggleHiddenPresetsDrawer,
    ToggleGroupMenu(ToolbarGroupMenu),
    CloseGroupMenu,
    ShiftToolbarGroup(usize, i32),
    StartSettingsGrouping(Option<String>),
    MoveToolbarGroupItem {
        id: String,
        target: String,
        action: GroupMoveAction,
        single: bool,
    },
    DetachToolbarMember(String),
    ResetToolbarProfileMinimal,
    ResetToolbarProfileDefaults,
    // Dynamic Shortcuts (`TBR-05`)
    StartRebindShortcut(ShortcutAction),
    CancelRebindShortcut,
    ClearShortcut(ShortcutAction),
    ResetShortcuts,
    // Fullscreen & Modals
    ToggleFullscreenMenu,
    ToggleFullscreen,
    ToggleFocusMode,
    ToggleAutoHideHeader,
    ToggleCommandPalette,
    CloseCommandPalette,
    ExecutePaletteCommand(usize),
    ToggleShortcutsModal,
    CloseShortcutsModal,
    ToggleSettingsModal,
    OpenSettingsTab(SettingsTab),
    CloseSettingsModal,
    // Dialogs & Toast
    PasswordToggleMask,
    PasswordCancel,
    PasswordSubmit,
    ConfirmAccept,
    ConfirmCancel,
    DismissToast,
    // Tools & Ink
    Tool(Tool),
    TextSelect,
    Panel,
    OpenToolPanel(Tool),
    // Shape configuration (NEW drawings)
    ShapeColor(u32),
    ShapeWidth(f32),
    ShapeOpacity(f32),
    ShapeFillColor(Option<u32>),
    ShapeFillOpacity(f32),
    ShapeCornerRadius(f32),
    ShapeStrokeStyle(crate::ink::ShapeStrokeStyle),
    ToggleShapeOutline,
    ToggleShapeHighlightMode,
    SetRectangleSquareMode(bool),
    SetEllipseCircleMode(bool),
    ToggleShapeSnapAngle15,
    ToggleShapeConnectLines,
    PolygonSides(f32),
    Color(u32),
    Width(f32),
    PenMode(PenMode),
    PenOpacity(f32),
    PenCursor(PenCursor),
    Smoothing(SmoothingPreset),
    PressureCurve(PressureCurve),
    PressureStrength(PressureStrength),
    ToggleMousePressureSim,
    ToggleHoldToShape,
    // Highlighter configuration (INK-06)
    HighlighterTip(HighlighterTip),
    HighlighterColor(u32),
    HighlighterWidth(f32),
    HighlighterOpacity(f32),
    HighlighterBlend(HighlighterBlendMode),
    ToggleHighlighterStraight,
    ToggleHighlighterPressure,
    HighlighterCursor(HighlighterCursor),
    // Eraser configuration (INK-07)
    EraserMode(EraserMode),
    EraserWidth(f32),
    EraserCursor(EraserCursor),
    // Global input configuration (INP-01, INP-03)
    TogglePalmRejection,
    ToggleStylusEraser,
    SpacebarBehavior(SpacebarBehavior),
    AdjustToolSize(f32),
    // Clipboard, Context Menu & Z-Order (`Phase 5.1`)
    CopySelection,
    CutSelection,
    PasteClipboard,
    PasteClipboardAt {
        tab_uid: u64,
        page: usize,
        x: f32,
        y: f32,
    },
    DuplicateSelection,
    SelectAllOnPage {
        tab_uid: u64,
        page: usize,
        revision: u64,
    },
    BringSelectionToFront,
    SendSelectionToBack,
    DeleteSelection,
    // Direct shape vertex editing, multi-object align/distribute & lock (`Phase 5.1`)
    ToggleRectCornerLock,
    MakeQuadPolygonRect,
    AlignSelection(MultiAlignAction),
    ToggleSelectionLock,
    SelectLockedAnnotation {
        index: usize,
        revision: u64,
    },
    SelectSidebarAnnotation {
        index: usize,
        page: usize,
        revision: u64,
    },
    ToggleAnnotationLockAt {
        index: usize,
        revision: u64,
    },
    // Reusable Studio Color Picker & shared custom palette (`Phase 5.1`)
    ApplySelectionColor(u32),
    // Drawn-shape style editing (`Phase 5.2`)
    ApplySelectionFillColor(Option<u32>),
    ToggleSelectionFill,
    PreviewSelectionFillOpacity(f32),
    ApplySelectionFillOpacity(f32),
    PreviewSelectionCornerRadius(f32),
    ApplySelectionCornerRadius(f32),
    SetSelectionHighlightMode(bool),
    // Native Properties Inspector & live selection width/opacity controls (`Phase 5.1`)
    OpenPropertiesInspector,
    ClosePropertiesInspector,
    TogglePropertiesInspector,
    PreviewSelectionWidth(f32),
    PreviewSelectionOpacity(f32),
    CommitSelectionStylePreview,
    CancelSelectionStylePreview,
    ApplySelectionWidth(f32),
    StepSelectionWidth(f32),
    ApplySelectionOpacity(f32),
    OpenColorPicker {
        target: ColorPickerTarget,
        anchor: ColorPickerAnchor,
    },
    ColorPickerSetSv {
        sat: f32,
        val: f32,
    },
    ColorPickerSetHue(f32),
    ColorPickerSelectSwatch {
        color: u32,
        commit: bool,
    },
    ColorPickerRevert,
    AddCustomPaletteColor(u32),
    RemoveCustomPaletteColor(u32),
    ApplyColorPicker,
    CancelColorPicker,
    DismissColorPickerOutside,
    // Virtual Drafting Ruler (`Phase 5.2`)
    ToggleRuler,
    CloseRuler,
    RulerCycleUnit,
    RulerRotate90,
    RulerToggle0And90,
    RulerToggleAngleSnap,
    Undo,
    Redo,
    ZoomIn,
    ZoomOut,
    Fit,
    Page(usize),
}

#[derive(Clone)]
pub struct State {
    pub tabs: Vec<(String, bool)>,
    pub tab_items: Vec<TabSummary>,
    pub active: usize,
    pub tab_scroll: ScrollHandle,
    pub tab_display: TabDisplayMode,
    pub tab_dropdown: bool,
    pub tab_menu: Option<TabMenu>,
    pub annotation_menu: Option<AnnotationContextMenu>,
    pub read_only: bool,
    pub window_width: f32,
    pub window_height: f32,
    pub is_fullscreen: bool,
    pub header_peek: bool,
    pub mode: ViewMode,
    pub tint: Tint,
    pub quality: RenderQuality,
    pub view_menu: bool,
    pub fullscreen_menu: bool,
    pub dark: bool,
    pub ui: UiSettings,
    pub toolbar_profiles: ToolbarProfileManager,
    pub active_slot_id: Option<String>,
    pub shortcuts: ShortcutBindings,
    pub listening_shortcut: Option<ShortcutAction>,
    pub shortcut_conflict: Option<String>,
    pub profiles_menu_open: bool,
    pub profile_form_mode: Option<ProfileFormMode>,
    pub profile_form_field: Option<Entity<TextBox>>,
    pub profile_form_error: Option<String>,
    pub import_json_open: bool,
    pub import_json_field: Option<Entity<TextBox>>,
    pub import_json_error: Option<String>,
    pub open_group_menu: Option<ToolbarGroupMenu>,
    pub tool_library_open: bool,
    pub tool_library_category: ToolLibraryCategory,
    pub tool_library_query: String,
    pub tool_library_field: Option<Entity<TextBox>>,
    pub slot_editor: Option<SlotEditorDraft>,
    pub settings_grouping_source: Option<String>,
    pub settings_hidden_presets_open: bool,
    pub toolbar_scroll: ScrollHandle,
    pub panel_anim_gen: u64,
    pub view_menu_anim_gen: u64,
    pub profiles_anim_gen: u64,
    pub group_menu_anim_gen: u64,
    pub modal_anim_gen: u64,
    pub show_shelf: bool,
    pub(crate) library: library::Library,
    pub shelf_filter: ShelfFilter,
    pub shelf_sidebar_open: bool,
    pub shelf_recents_expanded: bool,
    pub shelf_view_mode: ShelfViewMode,
    pub shelf_search_open: bool,
    pub shelf_search_query: String,
    pub shelf_search_field: Option<Entity<TextBox>>,
    pub session_docs: Vec<SessionDocSummary>,
    pub sidebar: bool,
    pub sidebar_tab: SidebarTab,
    pub annot_filter: AnnotationFilter,
    pub outline_rows: Vec<OutlineRowSummary>,
    pub annotation_items: Vec<AnnotationItemSummary>,
    pub history_entries: Vec<HistoryEntry>,
    pub search_snapshot: Option<SearchSidebarSnapshot>,
    pub panel: bool,
    pub panel_scroll: ScrollHandle,
    pub view_menu_scroll: ScrollHandle,
    pub settings_scroll: ScrollHandle,
    pub shortcuts_scroll: ScrollHandle,
    pub palette_open: bool,
    pub palette_field: Option<Entity<TextBox>>,
    pub palette_query: String,
    pub palette_commands: Vec<CommandEntry>,
    pub palette_selected: usize,
    pub shortcuts_open: bool,
    pub settings_open: bool,
    pub settings_tab: SettingsTab,
    pub password_view: Option<PasswordViewState>,
    pub confirm_dialog: Option<ConfirmDialogState>,
    pub loading: bool,
    pub toast: Option<ToastState>,
    pub toolbar_drag: Option<ToolbarDragState>,
    pub can_jump_back: bool,
    pub title: String,
    pub page: usize,
    pub pages: usize,
    pub zoom: f32,
    pub tool: Tool,
    /// Dedicated PDF-text-only selection mode (`store.textOnlySelection` in `main`),
    /// active only when `tool == Tool::Select` and `active_slot_id.is_none()`.
    pub text_only_selection: bool,
    pub shape: ShapeStyle,
    pub ink: InkSettings,
    pub builtin_ink: InkSettings,
    pub input_settings: GlobalInputSettings,
    pub file_dialog: Option<FileDialog>,
    pub writing: bool,
    pub page_selection: Option<std::collections::BTreeSet<usize>>,
    pub bookmarks: std::collections::BTreeSet<usize>,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dirty: bool,
    /// Independent rectangle corner-drag mode (`false` = Free Vertex, `true` = 90° Rect).
    pub rect_corner_lock_mode: bool,
    /// True when the Virtual Drafting Ruler overlay is currently visible.
    pub ruler_open: bool,
    /// Floating contextual selection bar shown over the active selection in Select mode.
    pub floating_selection: Option<FloatingSelectionBar>,
    /// Live stroke width / opacity drag preview (borrowed at paint time without mutating History).
    pub selection_style_preview: Option<SelectionStylePreview>,
    /// Native Properties Inspector panel state (open when `Some`).
    pub properties_inspector: Option<PropertiesInspectorState>,
    /// Computed per-frame Properties Inspector snapshot derived from active selection.
    pub properties_view: Option<PropertiesInspectorView>,
    pub properties_scroll: ScrollHandle,
    pub properties_anim_gen: u64,
    /// Shared in-memory user custom color palette ("My Colors", capped at 24; persisted in Phase 6).
    pub custom_palette: Vec<u32>,
    /// Active reusable GPUI Studio Color Picker overlay, if open.
    pub color_picker: Option<ColorPickerState>,
    pub color_picker_anim_gen: u64,
    pub thumbnails: Vec<(usize, Arc<RenderImage>)>,
    pub sidebar_scroll: UniformListScrollHandle,
}

impl State {
    #[inline]
    pub fn is_regular_select(&self) -> bool {
        self.active_slot_id.is_none() && self.tool == Tool::Select && !self.text_only_selection
    }

    #[inline]
    pub fn is_text_select(&self) -> bool {
        self.active_slot_id.is_none() && self.tool == Tool::Select && self.text_only_selection
    }

    #[inline]
    pub fn is_lasso(&self) -> bool {
        self.active_slot_id.is_none() && self.tool == Tool::Lasso
    }

    /// Canonical active toolbar item ID (`"slot_*"`, `"text-select"`, or `tool_to_id(tool)`).
    pub fn active_toolbar_item_id(&self) -> &str {
        if let Some(slot_id) = self.active_slot_id.as_deref() {
            slot_id
        } else if self.tool == Tool::Select && self.text_only_selection {
            "text-select"
        } else {
            tool_to_id(self.tool)
        }
    }
}

fn dark(window: &Window) -> bool {
    matches!(
        window.appearance(),
        WindowAppearance::Dark | WindowAppearance::VibrantDark
    )
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum KeyCommand {
    Fullscreen,
    CopySelection,
    CutSelection,
    PasteClipboard,
    DuplicateSelection,
    SelectAllOnPage,
    CycleTab { backward: bool },
    SpaceDown,
    Action(Action),
}

pub(crate) fn bidi_isolate(text: &str) -> String {
    const FSI: char = '\u{2068}';
    const PDI: char = '\u{2069}';
    if text.is_empty() || (text.starts_with(FSI) && text.ends_with(PDI)) {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len() + FSI.len_utf8() + PDI.len_utf8());
    out.push(FSI);
    out.push_str(text);
    out.push(PDI);
    out
}

#[cfg(test)]
pub(super) fn resolve_key_shortcut(
    key: &str,
    key_char: Option<&str>,
    mods: Modifiers,
    editor_focused: bool,
    current_page: usize,
    page_count: usize,
    tab_count: usize,
) -> Option<KeyCommand> {
    let default_visible: Vec<String> = toolbar_state::SUPPORTED_BUILTIN_TOOLS
        .iter()
        .map(|&s| s.to_owned())
        .collect();
    resolve_key_shortcut_with_bindings(
        key,
        key_char,
        mods,
        editor_focused,
        current_page,
        page_count,
        tab_count,
        &ShortcutBindings::default(),
        &default_visible,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_key_shortcut_with_bindings(
    key: &str,
    key_char: Option<&str>,
    mods: Modifiers,
    editor_focused: bool,
    current_page: usize,
    page_count: usize,
    tab_count: usize,
    shortcuts: &ShortcutBindings,
    visible_toolbar_ids: &[String],
) -> Option<KeyCommand> {
    // Windows synthesizes Ctrl+Alt for AltGr (level-3 characters like [, ], {, }, @, ó, |).
    // Never intercept Ctrl+Alt or Win/Super chords so international text entry stays unblocked.
    if (mods.control && mods.alt) || mods.platform {
        return None;
    }

    let key_lower = key.to_lowercase();
    let norm = normalize_shortcut_key(&key_lower);
    let ctrl_only = mods.control && !mods.alt;
    let alt_only = mods.alt && !mods.control;
    let plain = !mods.control && !mods.alt;

    if plain && !mods.shift && norm == "f11" {
        return Some(KeyCommand::Fullscreen);
    }
    if ctrl_only && !mods.shift && norm == "k" {
        return Some(KeyCommand::Action(Action::ToggleCommandPalette));
    }
    if ctrl_only && !mods.shift && norm == "f" {
        return Some(KeyCommand::Action(Action::Search));
    }
    if ctrl_only && !mods.shift && norm == "o" {
        return Some(KeyCommand::Action(Action::Open));
    }
    if ctrl_only && !mods.shift && norm == "w" {
        return Some(KeyCommand::Action(Action::CloseTab));
    }
    if ctrl_only && norm == "tab" {
        if tab_count <= 1 {
            return None;
        }
        return Some(KeyCommand::CycleTab {
            backward: mods.shift,
        });
    }

    // Dynamic rebindable shortcuts (PrevTab, NextTab, Undo, Redo, RedoAlt, Tool1..Tool12)
    if let Some(bound_action) = shortcuts.action_for_keystroke(key, key_char, mods, editor_focused)
    {
        match bound_action {
            ShortcutAction::PrevTab => {
                return (tab_count > 1).then_some(KeyCommand::CycleTab { backward: true });
            }
            ShortcutAction::NextTab => {
                return (tab_count > 1).then_some(KeyCommand::CycleTab { backward: false });
            }
            ShortcutAction::Undo => return Some(KeyCommand::Action(Action::Undo)),
            ShortcutAction::Redo | ShortcutAction::RedoAlt => {
                return Some(KeyCommand::Action(Action::Redo));
            }
            slot_action => {
                if let Some(idx) = slot_action.tool_slot_index()
                    && let Some(item_id) = visible_toolbar_ids.get(idx)
                {
                    if item_id == "text-select" {
                        return Some(KeyCommand::Action(Action::TextSelect));
                    }
                    if let Some(tool) = id_to_supported_tool(item_id) {
                        return Some(KeyCommand::Action(Action::Tool(tool)));
                    }
                    return Some(KeyCommand::Action(Action::ActivateToolbarSlot(
                        item_id.clone(),
                    )));
                }
                return None;
            }
        }
    }

    if !editor_focused {
        return None;
    }

    if ctrl_only && !mods.shift && norm == "c" {
        return Some(KeyCommand::CopySelection);
    }
    if ctrl_only && !mods.shift && norm == "x" {
        return Some(KeyCommand::CutSelection);
    }
    if ctrl_only && !mods.shift && norm == "v" {
        return Some(KeyCommand::PasteClipboard);
    }
    if ctrl_only && !mods.shift && norm == "d" {
        return Some(KeyCommand::DuplicateSelection);
    }
    if ctrl_only && !mods.shift && norm == "a" {
        return Some(KeyCommand::SelectAllOnPage);
    }
    if alt_only && !mods.shift && norm == "left" {
        return Some(KeyCommand::Action(Action::Back));
    }
    if ctrl_only && matches!(norm, "+" | "=") {
        return Some(KeyCommand::Action(Action::ZoomIn));
    }
    if ctrl_only && !mods.shift && norm == "-" {
        return Some(KeyCommand::Action(Action::ZoomOut));
    }
    if (plain || ctrl_only) && !mods.shift && norm == "0" {
        return Some(KeyCommand::Action(Action::Fit));
    }
    if plain && (norm == "?" || (mods.shift && norm == "/")) {
        return Some(KeyCommand::Action(Action::ToggleShortcutsModal));
    }

    if !plain || mods.shift {
        return None;
    }

    if norm == "space" {
        return Some(KeyCommand::SpaceDown);
    }

    let action = match norm {
        "h" => Action::Tool(Tool::Hand),
        "s" => Action::Tool(Tool::Select),
        "q" => Action::Tool(Tool::Lasso),
        "p" => Action::Tool(Tool::Pen),
        "m" => Action::Tool(Tool::Highlighter),
        "e" => Action::Tool(Tool::Eraser),
        "t" => Action::Tool(Tool::Text),
        "r" => Action::ToggleRuler,
        "f" => Action::ToggleFocusMode,
        "[" => Action::AdjustToolSize(-1.0),
        "]" => Action::AdjustToolSize(1.0),
        "home" => Action::Page(0),
        "end" => Action::Page(page_count.saturating_sub(1)),
        "pageup" => Action::Page(current_page.saturating_sub(1)),
        "pagedown" => Action::Page((current_page + 1).min(page_count.saturating_sub(1))),
        _ => return None,
    };
    Some(KeyCommand::Action(action))
}

pub struct Editor {
    cards: cards::Session,
    pub(crate) dragging_slider: Option<&'static str>,
    pub(crate) state: State,
    focus: FocusHandle,
    renderer: Renderer,
    pub(super) render_quality: RenderQuality,
    tab: Tab,
    viewport_width: f32,
    others: Vec<Tab>,
    queue: VecDeque<PathBuf>,
    password: Option<Password>,
    search: Option<Search>,
    search_epoch: u64,
    collapsed: HashSet<usize>,
    links: HashMap<usize, Vec<Link>>,
    text_pages: HashMap<usize, PageText>,
    selection: Option<Selection>,
    link_press: Option<(Point<Pixels>, Target)>,
    next_id: u64,
    next_tab_uid: u64,
    generated_docs: Vec<tempfile::TempDir>,
    next_session_seq: u64,
    pan: Option<Point<Pixels>>,
    ink: Ink,
    /// Single cancellable draw-and-hold timer task (dropped on reset/cancel/finish/tab/blur).
    hold_task: Option<Task<()>>,
    hold_task_gen: u64,
    /// Latched effective tool for the in-progress stroke (may be `Tool::Eraser`
    /// during a stylus tail/barrel erase without changing `state.tool`).
    object: Option<objects::ObjectSelection>,
    select_gesture: Option<objects::SelectGesture>,
    loupe_surface: loupe::SharedLoupeSurface,
    color_picker_surface: ui::SharedColorPickerSurface,
    annotation_clipboard: Option<clipboard::AnnotationClipboard>,
    next_clipboard_token: u64,
    pub(crate) guides: GuidesSettings,
    pub(crate) shape_geometry: ShapeGeometryPrefs,
    pub(crate) ruler: ruler::VirtualRuler,
    ruler_snap: Option<ruler::RulerSnapSession>,
    shape_presets: ShapeToolPresets,
    shape_drag: Option<drawing_guides::ShapeDrag>,
    polygon_draw: Option<drawing_guides::PolygonDrawSession>,
    freeform_draw: Option<drawing_guides::FreeformDrawSession>,
    hold_snap_target: Option<drawing_guides::SnapTarget>,
    shift_held: bool,
    alt_held: bool,
    stroke_tool: Option<Tool>,
    tablet_owner: Option<i64>,
    eraser_page: Option<usize>,
    eraser_last_pt: Option<Vec2>,
    hover_pos: Option<Point<Pixels>>,
    prev_non_hand_tool: Option<Tool>,
    prev_non_hand_text_only: bool,
    space_hold_active: bool,
    system_dark: bool,
    palette_observer: Option<Subscription>,
    shelf_search_observer: Option<Subscription>,
    tool_library_observer: Option<Subscription>,
    color_picker_observer: Option<Subscription>,
    properties_color_hex_observer: Option<Subscription>,
    properties_width_observer: Option<Subscription>,
    properties_opacity_observer: Option<Subscription>,
    properties_color_hex_blur: Option<Subscription>,
    properties_width_blur: Option<Subscription>,
    properties_opacity_blur: Option<Subscription>,
    properties_shape_subscriptions: Vec<Subscription>,
    toast_gen: u64,
    toast: Option<ToastState>,
    confirm_dialog: Option<ConfirmDialogState>,
    wanted: Vec<Tile>,
}

/// Synchronizes native input backend switches (such as Windows Ink / X11 palm
/// rejection) with `GlobalInputSettings`.
#[inline]
fn sync_input_settings(settings: &GlobalInputSettings) {
    input::set_palm_rejection_enabled(settings.palm_rejection_enabled);
}

/// Replaces `target` with newly loaded/applied `GlobalInputSettings` and
/// immediately updates the native input backend to match.
#[inline]
fn apply_input_settings(target: &mut GlobalInputSettings, next: GlobalInputSettings) {
    *target = next;
    sync_input_settings(target);
}

/// Toggles palm rejection in `GlobalInputSettings` and synchronizes the native
/// input backend immediately.
#[inline]
fn toggle_palm_rejection(settings: &mut GlobalInputSettings) -> bool {
    settings.palm_rejection_enabled = !settings.palm_rejection_enabled;
    sync_input_settings(settings);
    settings.palm_rejection_enabled
}

impl Editor {
    fn new(paths: Vec<PathBuf>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        input::init(window);
        #[cfg(target_os = "linux")]
        {
            let editor = cx.weak_entity();
            input::attach_wayland(window, cx, move |id, phase, custom, cx| {
                let _ = editor.update(cx, |this, cx| {
                    this.after_tablet_event(id, phase, custom, cx);
                });
            });
        }
        let mut input_settings = GlobalInputSettings::default();
        apply_input_settings(&mut input_settings, GlobalInputSettings::default());
        let (renderer, stream) = Renderer::start();

        cx.spawn_in(window, async move |this, cx| {
            while let Ok(reply) = stream.recv().await {
                if this
                    .update_in(cx, |this, window, cx| this.receive(reply, window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        cx.observe_window_activation(window, |this, w, cx| {
            if !w.is_window_active() {
                this.flush_properties_inspector_drafts(cx);
                input::clear_contact();
                this.cancel_preserving_polygon();
                this.hover_pos = None;
                this.shift_held = false;
                this.alt_held = false;
                this.note_clipboard_window_deactivated();
                if this.space_hold_active {
                    this.release_space_hold();
                }
                if this.polygon_draw.is_some() {
                    this.refresh_polygon_preview();
                }
                cx.notify();
            }
        })
        .detach();
        cx.on_blur(&focus, window, |this, _, cx| {
            if this.hold_task.is_some()
                || this.moving_object()
                || this.has_active_select_gesture()
                || this.ruler.is_dragging()
                || this.shape_drag.is_some()
                || this.freeform_draw.is_some()
                || this.ink.is_active()
                || this.eraser_page.is_some()
                || this.pan.is_some()
            {
                this.cancel_preserving_polygon();
                cx.notify();
            }
        })
        .detach();
        cx.observe_window_appearance(window, |this, w, cx| {
            this.system_dark = dark(w);
            this.state.dark = this.state.ui.theme_mode.resolve_dark(this.system_dark);
            if let Some(picker) = &this.state.color_picker {
                let d = this.state.dark;
                picker.hex_field.update(cx, |f, cx| f.set_field_dark(d, cx));
            }
            if let Some(inspector) = &this.state.properties_inspector {
                let d = this.state.dark;
                inspector
                    .color_hex_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
                inspector
                    .fill_hex_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
                inspector
                    .width_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
                inspector
                    .fill_opacity_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
                inspector
                    .corner_radius_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
                inspector
                    .opacity_field
                    .update(cx, |f, cx| f.set_field_dark(d, cx));
            }
            cx.notify();
        })
        .detach();
        let weak = cx.weak_entity();
        window.on_window_should_close(cx, move |w, cx| {
            weak.update(cx, |this, cx| {
                this.flush_properties_inspector_drafts(cx);
                if !this.tab.dirty() && !this.others.iter().any(Tab::dirty) {
                    true
                } else {
                    this.confirm_close_window(w, cx);
                    false
                }
            })
            .unwrap_or(true)
        });
        let vp = window.viewport_size();
        let sys_dark = dark(window);
        let ui_settings = UiSettings::default();
        let start_on_shelf = paths.is_empty();
        let mut editor = Self {
            dragging_slider: None,
            state: State {
                active: 0,
                tab_scroll: ScrollHandle::new(),
                tabs: vec![],
                tab_items: vec![],
                tab_display: TabDisplayMode::Auto,
                tab_dropdown: false,
                tab_menu: None,
                annotation_menu: None,
                read_only: false,
                window_width: f32::from(vp.width).max(1.),
                window_height: f32::from(vp.height).max(1.),
                is_fullscreen: window.is_fullscreen(),
                header_peek: false,
                mode: ViewMode::Continuous,
                tint: Tint::Normal,
                quality: RenderQuality::default(),
                view_menu: false,
                fullscreen_menu: false,
                dark: ui_settings.theme_mode.resolve_dark(sys_dark),
                ui: ui_settings,
                toolbar_profiles: ToolbarProfileManager::default(),
                active_slot_id: None,
                shortcuts: ShortcutBindings::default(),
                listening_shortcut: None,
                shortcut_conflict: None,
                profiles_menu_open: false,
                profile_form_mode: None,
                profile_form_field: None,
                profile_form_error: None,
                import_json_open: false,
                import_json_field: None,
                import_json_error: None,
                open_group_menu: None,
                tool_library_open: false,
                tool_library_category: ToolLibraryCategory::All,
                tool_library_query: String::new(),
                tool_library_field: None,
                slot_editor: None,
                settings_grouping_source: None,
                settings_hidden_presets_open: false,
                toolbar_scroll: ScrollHandle::new(),
                panel_anim_gen: 0,
                view_menu_anim_gen: 0,
                profiles_anim_gen: 0,
                group_menu_anim_gen: 0,
                modal_anim_gen: 0,
                show_shelf: start_on_shelf,
                library: Default::default(),
                shelf_filter: ShelfFilter::Home,
                shelf_sidebar_open: true,
                shelf_recents_expanded: true,
                shelf_view_mode: ShelfViewMode::Grid,
                shelf_search_open: false,
                shelf_search_query: String::new(),
                shelf_search_field: None,
                session_docs: vec![],
                sidebar: true,
                sidebar_tab: SidebarTab::Thumbnails,
                annot_filter: AnnotationFilter::All,
                outline_rows: vec![],
                annotation_items: vec![],
                history_entries: vec![],
                search_snapshot: None,
                panel: false,
                panel_scroll: ScrollHandle::new(),
                view_menu_scroll: ScrollHandle::new(),
                settings_scroll: ScrollHandle::new(),
                shortcuts_scroll: ScrollHandle::new(),
                palette_open: false,
                palette_field: None,
                palette_query: String::new(),
                palette_commands: vec![],
                palette_selected: 0,
                shortcuts_open: false,
                settings_open: false,
                settings_tab: SettingsTab::Appearance,
                password_view: None,
                confirm_dialog: None,
                loading: false,
                toast: None,
                toolbar_drag: None,
                can_jump_back: false,
                title: "No document".into(),
                page: 0,
                pages: 0,
                zoom: 1.,
                tool: Tool::Hand,
                text_only_selection: false,
                shape: Default::default(),
                ink: InkSettings::default(),
                builtin_ink: InkSettings::default(),
                input_settings,
                file_dialog: None,
                writing: false,
                page_selection: None,
                bookmarks: Default::default(),
                can_undo: false,
                can_redo: false,
                dirty: false,
                rect_corner_lock_mode: false,
                ruler_open: false,
                floating_selection: None,
                selection_style_preview: None,
                properties_inspector: None,
                properties_view: None,
                properties_scroll: ScrollHandle::new(),
                properties_anim_gen: 0,
                custom_palette: Vec::new(),
                color_picker: None,
                color_picker_anim_gen: 0,
                thumbnails: vec![],
                sidebar_scroll: UniformListScrollHandle::new(),
            },
            focus,
            renderer,
            render_quality: RenderQuality::default(),
            viewport_width: 1.,
            tab: Tab::empty(),
            others: vec![],
            queue: paths.into(),
            password: None,
            search: None,
            search_epoch: 0,
            collapsed: HashSet::new(),
            links: HashMap::new(),
            text_pages: HashMap::new(),
            selection: None,
            link_press: None,
            cards: Default::default(),
            next_id: 0,
            next_tab_uid: 1,
            generated_docs: vec![],
            next_session_seq: 1,
            pan: None,
            ink: Ink::default(),
            hold_task: None,
            hold_task_gen: 0,
            object: None,
            select_gesture: None,
            loupe_surface: loupe::SharedLoupeSurface::default(),
            color_picker_surface: ui::SharedColorPickerSurface::default(),
            annotation_clipboard: None,
            next_clipboard_token: 0,
            guides: GuidesSettings::default(),
            shape_geometry: ShapeGeometryPrefs::default(),
            ruler: ruler::VirtualRuler::default(),
            ruler_snap: None,
            shape_presets: ShapeToolPresets::default(),
            shape_drag: None,
            polygon_draw: None,
            freeform_draw: None,
            hold_snap_target: None,
            shift_held: false,
            alt_held: false,
            stroke_tool: None,
            tablet_owner: None,
            eraser_page: None,
            eraser_last_pt: None,
            hover_pos: None,
            prev_non_hand_tool: None,
            prev_non_hand_text_only: false,
            space_hold_active: false,
            system_dark: sys_dark,
            palette_observer: None,
            shelf_search_observer: None,
            tool_library_observer: None,
            color_picker_observer: None,
            properties_color_hex_observer: None,
            properties_width_observer: None,
            properties_opacity_observer: None,
            properties_color_hex_blur: None,
            properties_width_blur: None,
            properties_opacity_blur: None,
            properties_shape_subscriptions: Vec::new(),
            toast_gen: 0,
            toast: None,
            confirm_dialog: None,
            wanted: vec![],
        };
        editor.open_next(window, cx);
        editor
    }

    pub(crate) fn focus_editor(&self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus.is_focused(window) && !self.has_modal_overlay() {
            self.focus.focus(window, cx);
        }
    }

    pub(super) fn show_toast(&mut self, msg: impl Into<String>, kind: ToastKind) {
        self.toast_gen += 1;
        self.toast = Some(ToastState {
            message: msg.into(),
            kind,
            action_label: None,
            undo_hide: false,
            generation: self.toast_gen,
        });
    }

    pub(super) fn show_undo_hide_toast(&mut self, msg: impl Into<String>) {
        self.toast_gen += 1;
        self.toast = Some(ToastState {
            message: msg.into(),
            kind: ToastKind::Info,
            action_label: Some("Undo"),
            undo_hide: true,
            generation: self.toast_gen,
        });
    }

    pub(super) fn open_confirm_dialog(&mut self, dialog: ConfirmDialogState) {
        self.cancel();
        self.state.panel = false;
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        self.state.profiles_menu_open = false;
        self.state.profile_form_mode = None;
        self.state.profile_form_field = None;
        self.state.profile_form_error = None;
        self.state.open_group_menu = None;
        self.state.palette_open = false;
        self.state.shortcuts_open = false;
        self.state.settings_open = false;
        self.state.tool_library_open = false;
        self.state.slot_editor = None;
        self.state.import_json_open = false;
        self.confirm_dialog = Some(dialog);
    }

    fn record_session_doc(&mut self, path: &std::path::Path, pages: usize) {
        if path.as_os_str().is_empty() {
            return;
        }
        let seq = self.next_session_seq;
        self.next_session_seq += 1;
        let title = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Untitled.pdf".into());
        if let Some(existing) = self.state.session_docs.iter_mut().find(|d| d.path == path) {
            existing.pages = pages;
            existing.opened_seq = seq;
            existing.title = title;
        } else {
            self.state.session_docs.push(SessionDocSummary {
                path: path.to_path_buf(),
                title,
                pages,
                opened_seq: seq,
                order: seq,
                folder: self
                    .state
                    .shelf_filter
                    .category()
                    .filter(|_| self.state.show_shelf),
                starred: false,
                trashed: false,
            });
        }
        self.state
            .session_docs
            .sort_by_key(|a| std::cmp::Reverse(a.opened_seq));
    }

    pub fn set_header_peek(&mut self, peek: bool, cx: &mut Context<Self>) {
        if self.state.header_peek != peek {
            self.state.header_peek = peek;
            cx.notify();
        }
    }

    pub fn begin_toolbar_drag(&mut self, x: f32, y: f32, cx: &mut Context<Self>) {
        if self.has_modal_overlay() {
            return;
        }
        self.state.panel = false;
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        self.state.toolbar_drag = Some(ToolbarDragState {
            start_x: x,
            start_y: y,
            current_x: x,
            current_y: y,
            active: false,
            target: None,
        });
        cx.notify();
    }

    pub fn move_toolbar_drag(&mut self, x: f32, y: f32, cx: &mut Context<Self>) {
        let Some(mut drag) = self.state.toolbar_drag else {
            return;
        };
        drag.current_x = x;
        drag.current_y = y;
        let dist = ((x - drag.start_x).powi(2) + (y - drag.start_y).powi(2)).sqrt();
        if !drag.active && dist >= TOOLBAR_DRAG_THRESHOLD_PX {
            drag.active = true;
        }
        if drag.active {
            let vl = self.left();
            let vt = self.header_offset();
            let vw = (self.state.window_width - vl).max(1.0);
            let vh = (self.state.window_height - vt).max(1.0);
            drag.target = detect_toolbar_drop_target(x, y, vl, vt, vw, vh);
        }
        self.state.toolbar_drag = Some(drag);
        cx.notify();
    }

    pub fn finish_toolbar_drag(&mut self, cx: &mut Context<Self>) {
        let Some(drag) = self.state.toolbar_drag.take() else {
            return;
        };
        if !drag.active {
            cx.notify();
            return;
        }
        if let Some((dock, edge_bar)) = drag.target {
            self.state.ui.toolbar_dock = dock;
            self.state.ui.toolbar_edge_bar = edge_bar;
            self.state.ui.toolbar_float_pos = None;
        } else {
            let vl = self.left();
            let vt = self.header_offset();
            let vw = (self.state.window_width - vl).max(1.0);
            let vh = (self.state.window_height - vt).max(1.0);
            let clamped = clamp_toolbar_float_pos(
                drag.current_x - 140.0,
                drag.current_y - 24.0,
                310.0,
                52.0,
                vl,
                vt,
                vw,
                vh,
            );
            self.state.ui.toolbar_dock = ToolbarDock::Float;
            self.state.ui.toolbar_edge_bar = false;
            self.state.ui.toolbar_float_pos = Some(clamped);
        }
        cx.notify();
    }

    fn open_command_palette(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.cancel();
        self.state.panel = false;
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        self.state.shortcuts_open = false;
        self.state.settings_open = false;
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Search tools, views and commands…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        let observer = cx.observe(&field, |this, field, cx| {
            let q = field.read(cx).value().to_owned();
            if this.state.palette_query != q {
                this.state.palette_query = q;
                this.state.palette_selected = 0;
                this.refresh_palette_commands();
                cx.notify();
            }
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.palette_open = true;
        self.state.palette_field = Some(field);
        self.palette_observer = Some(observer);
        self.state.palette_query.clear();
        self.state.palette_selected = 0;
        self.refresh_palette_commands();
    }

    fn close_command_palette(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.palette_open = false;
        self.state.palette_field = None;
        self.palette_observer = None;
        self.state.palette_query.clear();
        self.state.palette_commands.clear();
        self.state.palette_selected = 0;
        self.focus.focus(w, cx);
    }

    fn refresh_palette_commands(&mut self) {
        let all = build_palette_commands(&self.state);
        let filtered = filter_palette_commands(&all, &self.state.palette_query);
        self.state.palette_commands = filtered;
        if self.state.palette_commands.is_empty() {
            self.state.palette_selected = 0;
        } else {
            self.state.palette_selected = self
                .state
                .palette_selected
                .min(self.state.palette_commands.len() - 1);
        }
    }

    fn toggle_shelf_search(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.state.shelf_search_open {
            self.state.shelf_search_open = false;
            self.state.shelf_search_query.clear();
            self.state.shelf_search_field = None;
            self.shelf_search_observer = None;
            self.focus.focus(w, cx);
            return;
        }
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Search documents and categories…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        let observer = cx.observe(&field, |this, field, cx| {
            let q = field.read(cx).value().to_owned();
            if this.state.shelf_search_query != q {
                this.state.shelf_search_query = q;
                cx.notify();
            }
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.shelf_search_open = true;
        self.state.shelf_search_field = Some(field);
        self.shelf_search_observer = Some(observer);
    }

    pub(super) fn alloc_tab_uid(&mut self) -> u64 {
        let uid = self.next_tab_uid;
        self.next_tab_uid += 1;
        uid
    }

    fn receive(&mut self, reply: Reply, window: &mut Window, cx: &mut Context<Self>) {
        match reply {
            Reply::Opened(id, path, result) => {
                self.renderer.loading = false;
                match result {
                    Ok(doc) => {
                        self.password = None;
                        self.flush_properties_inspector_drafts(cx);
                        let path = tabs::canonical_path(path);
                        self.record_session_doc(&path, doc.sizes.len());
                        if let Some(existing) = self.find_editable_by_path(&path) {
                            if id != 0 && self.source_ref_count(id) == 0 {
                                self.renderer.close(id);
                            }
                            self.state.show_shelf = false;
                            self.switch_to(existing, window, cx);
                        } else {
                            let (w, h) = self.dimensions(window);
                            let mut tab = Tab::empty();
                            tab.uid = self.alloc_tab_uid();
                            tab.id = id;
                            tab.modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
                            tab.path = path;
                            tab.view = Viewer::new(doc.sizes.clone(), w, h);
                            tab.sizes = doc.sizes;
                            tab.outline = doc.outline;
                            let index = self.tab_count();
                            self.insert_tab(tab, index, window, cx);
                        }
                    }
                    Err(OpenError::Password) => {
                        self.cancel();
                        self.state.tab_dropdown = false;
                        self.state.tab_menu = None;
                        self.state.annotation_menu = None;
                        self.state.panel = false;
                        self.state.view_menu = false;
                        self.state.fullscreen_menu = false;
                        self.ask_password(path, window, cx);
                    }
                    Err(OpenError::Failed(e)) => {
                        self.cancel();
                        self.password = None;
                        self.focus.focus(window, cx);
                        self.show_toast(
                            format!("Could not open PDF: {}", bidi_isolate(&e)),
                            ToastKind::Error,
                        );
                    }
                }
                self.open_next(window, cx);
            }
            Reply::Done(id, output) => {
                self.renderer.pending = false;
                if self.tab.id == id {
                    self.accept(output, window);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn clear_hold_timer(&mut self) {
        self.hold_task = None;
        self.hold_task_gen = 0;
    }

    pub(super) fn has_modal_overlay(&self) -> bool {
        self.cards.draft.is_some()
            || self.password.is_some()
            || self.state.file_dialog.is_some()
            || self.confirm_dialog.is_some()
            || self.state.palette_open
            || self.state.shortcuts_open
            || self.state.settings_open
            || self.state.tool_library_open
            || self.state.slot_editor.is_some()
            || self.state.import_json_open
    }

    pub(super) fn has_menu_or_modal_overlay_except_color_picker(&self) -> bool {
        self.state.panel
            || self.state.view_menu
            || self.state.fullscreen_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.state.annotation_menu.is_some()
            || self.state.profiles_menu_open
            || self.state.open_group_menu.is_some()
            || self.has_modal_overlay()
    }

    pub(super) fn has_menu_or_modal_overlay(&self) -> bool {
        self.state.color_picker.is_some() || self.has_menu_or_modal_overlay_except_color_picker()
    }

    pub(super) fn has_dismissible_overlay(&self) -> bool {
        self.has_menu_or_modal_overlay() || self.toast.is_some()
    }

    pub(super) fn text_box_interactive(&self, locked: bool) -> bool {
        should_text_box_be_interactive(
            self.tab.read_only,
            self.state.tool,
            self.has_dismissible_overlay(),
            locked,
        )
    }

    /// Reverts any in-flight Studio Color Picker preview back to its initial
    /// color and closes the picker without committing history or presets.
    pub(super) fn revert_and_clear_color_picker(&mut self) {
        let Some(picker) = self.state.color_picker.take() else {
            return;
        };
        self.color_picker_observer = None;
        if matches!(self.dragging_slider, Some("vcp-sv-area" | "vcp-hue-bar")) {
            self.dragging_slider = None;
        }
        let init = picker.initial_color & 0x00FF_FFFF;
        match picker.target {
            ColorPickerResolvedTarget::Selection { .. }
            | ColorPickerResolvedTarget::SelectionFill { .. } => {
                // Live preview never mutates committed history; clearing state reverts immediately.
            }
            ColorPickerResolvedTarget::Pen { ref slot_id } => {
                if self.state.active_slot_id.as_deref() == slot_id.as_deref() {
                    self.state.ink.pen_color = init;
                }
            }
            ColorPickerResolvedTarget::Highlighter { ref slot_id } => {
                if self.state.active_slot_id.as_deref() == slot_id.as_deref() {
                    self.state.ink.highlighter_color = init;
                }
            }
            ColorPickerResolvedTarget::Shape => {
                self.state.shape.set_color(init);
                self.sync_active_shape_preset();
            }
            ColorPickerResolvedTarget::ShapeFill {
                initial_fill,
                initial_fill_opacity_milli,
            } => {
                self.state.shape.paint.fill_color = initial_fill;
                self.state.shape.paint.fill_opacity =
                    (f32::from(initial_fill_opacity_milli) / 1000.0).clamp(0.0, 1.0);
                self.sync_active_shape_preset();
            }
            ColorPickerResolvedTarget::SlotDraftPen => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Pen(p) = &mut draft.preset
                {
                    p.color = init;
                }
            }
            ColorPickerResolvedTarget::SlotDraftHighlighter => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Highlighter(h) = &mut draft.preset
                {
                    h.color = init;
                }
            }
        }
    }

    pub(super) fn cancel_color_picker(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.state.color_picker.is_none() {
            return;
        }
        self.revert_and_clear_color_picker();
        self.color_picker_surface.drop_cached_in_app(cx);
        if !self.has_modal_overlay() {
            self.focus.focus(w, cx);
        }
    }

    pub(super) fn dismiss_color_picker_outside(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(decision) = self.state.color_picker.as_ref().map(|picker| {
            resolve_color_picker_outside_click(
                picker.initial_color,
                picker.current_color,
                picker.hex_invalid,
            )
        }) else {
            return;
        };
        match decision {
            ColorPickerOutsideAction::Commit => self.apply_color_picker(w, cx),
            ColorPickerOutsideAction::Cancel => self.cancel_color_picker(w, cx),
        }
    }

    fn apply_color_picker_live_preview(&mut self, target: &ColorPickerResolvedTarget, color: u32) {
        let rgb = color & 0x00FF_FFFF;
        match target {
            ColorPickerResolvedTarget::Selection { .. }
            | ColorPickerResolvedTarget::SelectionFill { .. } => {
                // Rendered live in viewport.rs without mutating History until Apply.
            }
            ColorPickerResolvedTarget::Pen { slot_id } => {
                if !self.tab.read_only && self.state.active_slot_id.as_deref() == slot_id.as_deref()
                {
                    self.state.ink.pen_color = rgb;
                }
            }
            ColorPickerResolvedTarget::Highlighter { slot_id } => {
                if !self.tab.read_only && self.state.active_slot_id.as_deref() == slot_id.as_deref()
                {
                    self.state.ink.highlighter_color = rgb;
                }
            }
            ColorPickerResolvedTarget::Shape => {
                if !self.tab.read_only {
                    self.state.shape.set_color(rgb);
                    self.sync_active_shape_preset();
                }
            }
            ColorPickerResolvedTarget::ShapeFill { .. } => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.set_fill_color(Some(rgb));
                    self.sync_active_shape_preset();
                }
            }
            ColorPickerResolvedTarget::SlotDraftPen => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Pen(p) = &mut draft.preset
                {
                    p.color = rgb;
                }
            }
            ColorPickerResolvedTarget::SlotDraftHighlighter => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Highlighter(h) = &mut draft.preset
                {
                    h.color = rgb;
                }
            }
        }
    }

    fn open_color_picker(
        &mut self,
        target: ColorPickerTarget,
        anchor: ColorPickerAnchor,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.renderer.loading || self.confirm_dialog.is_some() || self.password.is_some() {
            return;
        }
        let allows_in_read_only = matches!(
            target,
            ColorPickerTarget::SlotDraftPen | ColorPickerTarget::SlotDraftHighlighter
        );
        if self.tab.read_only && !allows_in_read_only {
            return;
        }
        // Revert any prior open color picker cleanly before opening a new one.
        self.revert_and_clear_color_picker();

        let (resolved, title, initial_color) = match target {
            ColorPickerTarget::Selection => {
                if self.state.show_shelf
                    || self.tab.sizes.is_empty()
                    || !self.state.tool.is_selection_tool()
                    || self.state.text_only_selection
                {
                    return;
                }
                let Some(sel) = self.object.as_ref().filter(|s| {
                    s.revision == self.tab.history.revision
                        && !s.is_dragging()
                        && !s.indices.is_empty()
                }) else {
                    return;
                };
                let Some(summary) = objects::selection_color_summary(sel, &self.tab.history.edits)
                else {
                    return;
                };
                let title = if summary.all_highlighters {
                    "Highlighter Color"
                } else {
                    "Selection Color"
                };
                (
                    ColorPickerResolvedTarget::Selection {
                        tab_uid: self.tab.uid,
                        revision: self.tab.history.revision,
                        page: sel.page,
                        indices: summary.editable_indices,
                    },
                    title,
                    summary.primary_color,
                )
            }
            ColorPickerTarget::SelectionFill => {
                if self.state.show_shelf
                    || self.tab.sizes.is_empty()
                    || !self.state.tool.is_selection_tool()
                    || self.state.text_only_selection
                {
                    return;
                }
                let Some(sel) = self.object.as_ref().filter(|s| {
                    s.revision == self.tab.history.revision
                        && !s.is_dragging()
                        && !s.indices.is_empty()
                }) else {
                    return;
                };
                let Some(summary) = shape_selection_style::selection_shape_style_summary(
                    sel,
                    &self.tab.history.edits,
                ) else {
                    return;
                };
                let initial_fill = summary
                    .primary_fill_color
                    .unwrap_or(summary.primary_stroke_color);
                (
                    ColorPickerResolvedTarget::SelectionFill {
                        tab_uid: self.tab.uid,
                        revision: self.tab.history.revision,
                        page: sel.page,
                        indices: summary.closed_shape_indices,
                    },
                    "Fill Color",
                    initial_fill,
                )
            }
            ColorPickerTarget::Pen { slot_id } => {
                let effective_slot = slot_id.or_else(|| self.state.active_slot_id.clone());
                let col = self.state.ink.pen_color & 0x00FF_FFFF;
                (
                    ColorPickerResolvedTarget::Pen {
                        slot_id: effective_slot,
                    },
                    "Ink Color",
                    col,
                )
            }
            ColorPickerTarget::Highlighter { slot_id } => {
                let effective_slot = slot_id.or_else(|| self.state.active_slot_id.clone());
                let col = self.state.ink.highlighter_color & 0x00FF_FFFF;
                (
                    ColorPickerResolvedTarget::Highlighter {
                        slot_id: effective_slot,
                    },
                    "Highlighter Color",
                    col,
                )
            }
            ColorPickerTarget::Shape => (
                ColorPickerResolvedTarget::Shape,
                "Shape Stroke Color",
                self.state.shape.color & 0x00FF_FFFF,
            ),
            ColorPickerTarget::ShapeFill => {
                if self.state.tool.is_shape() && !self.state.tool.shape_has_closed_area() {
                    return;
                }
                let initial_fill = self.state.shape.paint.fill_color.map(|c| c & 0x00FF_FFFF);
                let initial_fill_opacity_milli =
                    (self.state.shape.paint.fill_opacity.clamp(0.0, 1.0) * 1000.0).round() as u16;
                let seed_color = initial_fill.unwrap_or(self.state.shape.color) & 0x00FF_FFFF;
                (
                    ColorPickerResolvedTarget::ShapeFill {
                        initial_fill,
                        initial_fill_opacity_milli,
                    },
                    "Shape Fill Color",
                    seed_color,
                )
            }
            ColorPickerTarget::SlotDraftPen => {
                let Some(SlotPreset::Pen(p)) = self.state.slot_editor.as_ref().map(|d| &d.preset)
                else {
                    return;
                };
                (
                    ColorPickerResolvedTarget::SlotDraftPen,
                    "Preset Ink Color",
                    p.color & 0x00FF_FFFF,
                )
            }
            ColorPickerTarget::SlotDraftHighlighter => {
                let Some(SlotPreset::Highlighter(h)) =
                    self.state.slot_editor.as_ref().map(|d| &d.preset)
                else {
                    return;
                };
                (
                    ColorPickerResolvedTarget::SlotDraftHighlighter,
                    "Preset Tint Color",
                    h.color & 0x00FF_FFFF,
                )
            }
        };

        let init_rgb = initial_color & 0x00FF_FFFF;
        let (h, s, v) = ui::u32_to_hsv(init_rgb);
        let hex_str = ui::format_hex_upper(init_rgb);
        let dark = self.state.dark;
        let init_hex_clone = hex_str.clone();
        let hex_field = cx.new(|cx| {
            let mut tb = TextBox::field("#RRGGBB", false, cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_hex_clone, cx);
            tb
        });
        let observer = cx.observe(&hex_field, |this, field, cx| {
            this.on_color_picker_hex_changed(&field, cx);
        });
        self.color_picker_observer = Some(observer);
        self.state.color_picker_anim_gen += 1;
        let anim_gen = self.state.color_picker_anim_gen;
        self.state.color_picker = Some(ColorPickerState {
            target: resolved,
            title,
            anchor,
            initial_color: init_rgb,
            current_color: init_rgb,
            hue: h,
            sat: s,
            val: v,
            hex_field,
            hex_invalid: false,
            last_synced_hex: hex_str,
            preview_active: false,
            anim_gen,
        });
        // Keep focus on editor so Enter/Escape/Ctrl+V work immediately while hex input remains clickable.
        if !self.has_modal_overlay() {
            self.focus.focus(w, cx);
        }
    }

    fn on_color_picker_hex_changed(&mut self, field: &Entity<TextBox>, cx: &mut Context<Self>) {
        let raw = field.read(cx).value().to_owned();
        let preview_update = {
            let Some(picker) = self.state.color_picker.as_mut() else {
                return;
            };
            if raw == picker.last_synced_hex {
                return;
            }
            picker.last_synced_hex = raw.clone();
            match ui::normalize_hex_color(&raw) {
                Some(parsed) => {
                    picker.hex_invalid = false;
                    picker.current_color = parsed;
                    picker.preview_active = true;
                    let (nh, ns, nv) = ui::u32_to_hsv(parsed);
                    if ns > 0.001 {
                        picker.hue = nh;
                    }
                    picker.sat = ns;
                    picker.val = nv;
                    Some((picker.target.clone(), parsed))
                }
                None => {
                    picker.hex_invalid = true;
                    None
                }
            }
        };
        if let Some((target, col)) = preview_update {
            self.apply_color_picker_live_preview(&target, col);
        }
        cx.notify();
    }

    fn sync_color_picker_from_hsv(&mut self, cx: &mut Context<Self>) {
        let Some((target, next_rgb, next_hex, field)) =
            self.state.color_picker.as_mut().map(|picker| {
                let next_rgb = ui::hsv_to_u32(picker.hue, picker.sat, picker.val);
                let next_hex = ui::format_hex_upper(next_rgb);
                picker.current_color = next_rgb;
                picker.hex_invalid = false;
                picker.preview_active = true;
                picker.last_synced_hex = next_hex.clone();
                (
                    picker.target.clone(),
                    next_rgb,
                    next_hex,
                    picker.hex_field.clone(),
                )
            })
        else {
            return;
        };
        field.update(cx, |f, cx| f.set_value(&next_hex, cx));
        self.apply_color_picker_live_preview(&target, next_rgb);
    }

    fn set_color_picker_from_rgb(
        &mut self,
        color: u32,
        activate_preview: bool,
        cx: &mut Context<Self>,
    ) {
        let rgb = color & 0x00FF_FFFF;
        let Some((target, next_hex, field)) = self.state.color_picker.as_mut().map(|picker| {
            let (nh, ns, nv) = ui::u32_to_hsv(rgb);
            if ns > 0.001 {
                picker.hue = nh;
            }
            picker.sat = ns;
            picker.val = nv;
            picker.current_color = rgb;
            picker.hex_invalid = false;
            picker.preview_active = activate_preview;
            let next_hex = ui::format_hex_upper(rgb);
            picker.last_synced_hex = next_hex.clone();
            (picker.target.clone(), next_hex, picker.hex_field.clone())
        }) else {
            return;
        };
        field.update(cx, |f, cx| f.set_value(&next_hex, cx));
        self.apply_color_picker_live_preview(&target, rgb);
    }

    fn apply_color_picker(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.state.color_picker.as_ref() else {
            return;
        };
        if picker.hex_invalid {
            return;
        }
        let Some(picker) = self.state.color_picker.take() else {
            return;
        };
        self.color_picker_observer = None;
        if matches!(self.dragging_slider, Some("vcp-sv-area" | "vcp-hue-bar")) {
            self.dragging_slider = None;
        }
        self.color_picker_surface.drop_cached_in_app(cx);
        let chosen = picker.current_color & 0x00FF_FFFF;
        match picker.target {
            ColorPickerResolvedTarget::Selection {
                tab_uid,
                revision,
                indices,
                ..
            } => {
                if !self.tab.read_only
                    && self.tab.uid == tab_uid
                    && self.tab.history.revision == revision
                {
                    self.apply_color_to_selection(chosen, Some(&indices), cx);
                }
            }
            ColorPickerResolvedTarget::SelectionFill {
                tab_uid,
                revision,
                indices,
                ..
            } => {
                if !self.tab.read_only
                    && self.tab.uid == tab_uid
                    && self.tab.history.revision == revision
                {
                    self.apply_fill_color_to_selection(Some(chosen), Some(&indices), cx);
                }
            }
            ColorPickerResolvedTarget::Pen { slot_id } => {
                if !self.tab.read_only {
                    self.commit_preset_color(Tool::Pen, slot_id.as_deref(), chosen);
                }
            }
            ColorPickerResolvedTarget::Highlighter { slot_id } => {
                if !self.tab.read_only {
                    self.commit_preset_color(Tool::Highlighter, slot_id.as_deref(), chosen);
                }
            }
            ColorPickerResolvedTarget::Shape => {
                if !self.tab.read_only {
                    self.state.shape.set_color(chosen);
                    self.sync_active_shape_preset();
                }
            }
            ColorPickerResolvedTarget::ShapeFill { .. } => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.set_fill_color(Some(chosen));
                    self.sync_active_shape_preset();
                }
            }
            ColorPickerResolvedTarget::SlotDraftPen => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Pen(p) = &mut draft.preset
                {
                    p.color = chosen;
                }
            }
            ColorPickerResolvedTarget::SlotDraftHighlighter => {
                if let Some(draft) = &mut self.state.slot_editor
                    && let SlotPreset::Highlighter(h) = &mut draft.preset
                {
                    h.color = chosen;
                }
            }
        }
        if !self.has_modal_overlay() {
            self.focus.focus(w, cx);
        }
    }

    /// Commits a Pen or Highlighter color to the exact target preset (`slot_id == None`
    /// => built-in tab preset; `slot_id == Some(id)` => that custom toolbar slot preset),
    /// without leaking across built-in vs custom slots.
    fn commit_preset_color(&mut self, tool: Tool, slot_id: Option<&str>, color: u32) {
        commit_preset_color_to_targets(
            &mut self.state.toolbar_profiles,
            &mut self.tab.builtin_ink,
            &mut self.state.ink,
            self.state.active_slot_id.as_deref(),
            tool,
            slot_id,
            color,
        );
    }

    pub(super) fn clear_properties_inspector_state(&mut self) {
        self.state.properties_inspector = None;
        self.state.properties_view = None;
        self.properties_color_hex_observer = None;
        self.properties_width_observer = None;
        self.properties_opacity_observer = None;
        self.properties_color_hex_blur = None;
        self.properties_width_blur = None;
        self.properties_opacity_blur = None;
        self.properties_shape_subscriptions.clear();
    }

    pub(super) fn close_properties_inspector(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.state.properties_inspector.is_none() {
            return;
        }
        self.cancel_selection_style_preview();
        if self.state.color_picker.as_ref().is_some_and(|p| {
            matches!(
                p.target,
                ColorPickerResolvedTarget::Selection { .. }
                    | ColorPickerResolvedTarget::SelectionFill { .. }
            )
        }) {
            self.revert_and_clear_color_picker();
            self.color_picker_surface.drop_cached_in_app(cx);
        }
        self.clear_properties_inspector_state();
        if !self.has_modal_overlay() {
            self.focus.focus(w, cx);
        }
    }

    pub(super) fn open_properties_inspector(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.tab.read_only
            || self.state.show_shelf
            || self.tab.sizes.is_empty()
            || self.renderer.loading
            || self.has_modal_overlay()
        {
            return;
        }
        let valid_sel = self.object.as_ref().is_some_and(|sel| {
            sel.revision == self.tab.history.revision
                && !sel.indices.is_empty()
                && sel.page < self.tab.sizes.len()
        });
        if !valid_sel {
            return;
        }
        if !self.state.tool.is_selection_tool() || self.state.text_only_selection {
            if self.state.active_slot_id.take().is_some() {
                self.state.ink = self.tab.builtin_ink.clone();
            }
            self.prev_non_hand_tool = Some(Tool::Select);
            self.prev_non_hand_text_only = false;
            self.space_hold_active = false;
            self.state.tool = Tool::Select;
            self.state.text_only_selection = false;
        }
        // Dismiss transient popovers/menus cleanly without dropping selection.
        self.state.annotation_menu = None;
        self.state.panel = false;
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.profiles_menu_open = false;
        self.state.open_group_menu = None;
        if self.state.properties_inspector.is_some() {
            self.flush_properties_inspector_drafts(cx);
            self.focus.focus(w, cx);
            return;
        }

        let summary = self
            .object
            .as_ref()
            .and_then(|sel| objects::selection_style_summary(sel, &self.tab.history.edits));
        let shape_summary = self.object.as_ref().and_then(|sel| {
            shape_selection_style::selection_shape_style_summary(sel, &self.tab.history.edits)
        });
        let init_hex = summary
            .as_ref()
            .map(|s| ui::format_hex_upper(s.primary_color))
            .unwrap_or_else(|| "#4F46E5".to_owned());
        let init_fill_hex = shape_summary
            .as_ref()
            .map(|s| format_fill_hex_input(s.primary_fill_color))
            .unwrap_or_default();
        let init_w = summary
            .as_ref()
            .map(|s| ui::format_width_number(s.primary_width))
            .unwrap_or_else(|| "3".to_owned());
        let init_fill_op = shape_summary
            .as_ref()
            .map(|s| fill_opacity_to_pct(s.primary_fill_opacity).to_string())
            .unwrap_or_else(|| "0".to_owned());
        let init_corner = shape_summary
            .as_ref()
            .map(|s| format_corner_radius(s.primary_corner_radius))
            .unwrap_or_else(|| "0".to_owned());
        let init_op = summary
            .as_ref()
            .map(|s| ui::opacity_to_pct(s.primary_opacity).to_string())
            .unwrap_or_else(|| "100".to_owned());
        let dark = self.state.dark;
        let init_hex_clone = init_hex.clone();
        let init_fill_hex_clone = init_fill_hex.clone();
        let init_w_clone = init_w.clone();
        let init_fill_op_clone = init_fill_op.clone();
        let init_corner_clone = init_corner.clone();
        let init_op_clone = init_op.clone();

        let color_hex_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("#RRGGBB", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_hex_clone, cx);
            tb
        });
        let fill_hex_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("None", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_fill_hex_clone, cx);
            tb
        });
        let width_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("px", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_w_clone, cx);
            tb
        });
        let fill_opacity_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("%", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_fill_op_clone, cx);
            tb
        });
        let corner_radius_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("px", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_corner_clone, cx);
            tb
        });
        let opacity_field = cx.new(|cx| {
            let mut tb = TextBox::compact_field("%", cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&init_op_clone, cx);
            tb
        });

        self.state.properties_anim_gen += 1;
        let anim_gen = self.state.properties_anim_gen;

        let hex_obs = cx.observe(&color_hex_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::ColorHex, &field, cx);
        });
        let fill_hex_obs = cx.observe(&fill_hex_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::FillHex, &field, cx);
        });
        let w_obs = cx.observe(&width_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::Width, &field, cx);
        });
        let fill_op_obs = cx.observe(&fill_opacity_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::FillOpacity, &field, cx);
        });
        let corner_obs = cx.observe(&corner_radius_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::CornerRadius, &field, cx);
        });
        let op_obs = cx.observe(&opacity_field, |this, field, cx| {
            this.on_properties_field_changed(PropertiesFieldKind::Opacity, &field, cx);
        });
        let hex_focus = color_hex_field.read(cx).focus_handle(cx);
        let fill_hex_focus = fill_hex_field.read(cx).focus_handle(cx);
        let w_focus = width_field.read(cx).focus_handle(cx);
        let fill_op_focus = fill_opacity_field.read(cx).focus_handle(cx);
        let corner_focus = corner_radius_field.read(cx).focus_handle(cx);
        let op_focus = opacity_field.read(cx).focus_handle(cx);
        let hex_blur = cx.on_blur(&hex_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(PropertiesFieldKind::ColorHex, Some(anim_gen), true, cx)
                != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });
        let fill_hex_blur = cx.on_blur(&fill_hex_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(PropertiesFieldKind::FillHex, Some(anim_gen), true, cx)
                != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });
        let w_blur = cx.on_blur(&w_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(PropertiesFieldKind::Width, Some(anim_gen), true, cx)
                != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });
        let fill_op_blur = cx.on_blur(&fill_op_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(
                PropertiesFieldKind::FillOpacity,
                Some(anim_gen),
                true,
                cx,
            ) != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });
        let corner_blur = cx.on_blur(&corner_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(
                PropertiesFieldKind::CornerRadius,
                Some(anim_gen),
                true,
                cx,
            ) != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });
        let op_blur = cx.on_blur(&op_focus, w, move |this, _w, cx| {
            if this.commit_properties_field(PropertiesFieldKind::Opacity, Some(anim_gen), true, cx)
                != PropertiesDraftCommitOutcome::NoOp
            {
                cx.notify();
            }
        });

        self.properties_color_hex_observer = Some(hex_obs);
        self.properties_width_observer = Some(w_obs);
        self.properties_opacity_observer = Some(op_obs);
        self.properties_color_hex_blur = Some(hex_blur);
        self.properties_width_blur = Some(w_blur);
        self.properties_opacity_blur = Some(op_blur);
        self.properties_shape_subscriptions = vec![
            fill_hex_obs,
            fill_op_obs,
            corner_obs,
            fill_hex_blur,
            fill_op_blur,
            corner_blur,
        ];
        self.state.properties_inspector = Some(PropertiesInspectorState {
            color_hex_field,
            fill_hex_field,
            width_field,
            fill_opacity_field,
            corner_radius_field,
            opacity_field,
            color_hex_invalid: false,
            fill_hex_invalid: false,
            width_invalid: false,
            fill_opacity_invalid: false,
            corner_radius_invalid: false,
            opacity_invalid: false,
            last_synced_color_hex: init_hex,
            last_synced_fill_hex: init_fill_hex,
            last_synced_width: init_w,
            last_synced_fill_opacity: init_fill_op,
            last_synced_corner_radius: init_corner,
            last_synced_opacity: init_op,
            drafts: PropertiesDraftSet::default(),
            anim_gen,
        });
        self.focus.focus(w, cx);
    }

    fn on_properties_field_changed(
        &mut self,
        kind: PropertiesFieldKind,
        field: &Entity<TextBox>,
        cx: &mut Context<Self>,
    ) {
        let raw = field.read(cx).value().to_owned();
        let target =
            capture_properties_draft_target(self.tab.uid, self.tab.history.revision, &self.object);
        let Some(inspector) = self.state.properties_inspector.as_mut() else {
            return;
        };
        let last_synced = match kind {
            PropertiesFieldKind::ColorHex => &mut inspector.last_synced_color_hex,
            PropertiesFieldKind::FillHex => &mut inspector.last_synced_fill_hex,
            PropertiesFieldKind::Width => &mut inspector.last_synced_width,
            PropertiesFieldKind::FillOpacity => &mut inspector.last_synced_fill_opacity,
            PropertiesFieldKind::CornerRadius => &mut inspector.last_synced_corner_radius,
            PropertiesFieldKind::Opacity => &mut inspector.last_synced_opacity,
        };
        if raw == *last_synced {
            return;
        }
        *last_synced = raw.clone();
        match kind {
            PropertiesFieldKind::ColorHex => {
                inspector.color_hex_invalid = ui::normalize_hex_color(&raw).is_none();
            }
            PropertiesFieldKind::FillHex => {
                inspector.fill_hex_invalid = parse_fill_hex_input(&raw).is_none();
            }
            PropertiesFieldKind::Width => {
                inspector.width_invalid = ui::parse_width_input(&raw).is_none();
            }
            PropertiesFieldKind::FillOpacity => {
                inspector.fill_opacity_invalid = parse_fill_opacity_pct_input(&raw).is_none();
            }
            PropertiesFieldKind::CornerRadius => {
                inspector.corner_radius_invalid = parse_corner_radius_input(&raw).is_none();
            }
            PropertiesFieldKind::Opacity => {
                inspector.opacity_invalid = ui::parse_opacity_pct_input(&raw).is_none();
            }
        }
        inspector.drafts.record_edit(kind, raw, target);
        cx.notify();
    }

    /// Flushes any uncommitted Properties Inspector text drafts to the original
    /// selection before canvas clicks, selection changes, slider previews, or
    /// tab close/switch mutations occur.
    pub(crate) fn flush_properties_inspector_drafts(&mut self, cx: &mut Context<Self>) -> bool {
        if self.state.properties_inspector.is_none()
            || self.state.selection_style_preview.is_some()
            || self.tab.read_only
            || self.state.show_shelf
            || self.tab.sizes.is_empty()
            || self.renderer.loading
            || self.has_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let mut any_changed = false;
        for kind in [
            PropertiesFieldKind::ColorHex,
            PropertiesFieldKind::FillHex,
            PropertiesFieldKind::Width,
            PropertiesFieldKind::FillOpacity,
            PropertiesFieldKind::CornerRadius,
            PropertiesFieldKind::Opacity,
        ] {
            let old_rev = self.tab.history.revision;
            let outcome = self.commit_properties_field(kind, None, false, cx);
            if matches!(
                outcome,
                PropertiesDraftCommitOutcome::Committed { changed: true }
            ) {
                any_changed = true;
                let new_rev = self.tab.history.revision;
                if let Some(inspector) = self.state.properties_inspector.as_mut() {
                    inspector
                        .drafts
                        .advance_matching_revision(self.tab.uid, old_rev, new_rev);
                }
            }
        }
        if any_changed {
            cx.notify();
        }
        any_changed
    }

    fn commit_properties_field(
        &mut self,
        kind: PropertiesFieldKind,
        expected_anim_gen: Option<u64>,
        from_blur: bool,
        cx: &mut Context<Self>,
    ) -> PropertiesDraftCommitOutcome {
        let has_blocking_overlay = self.has_menu_or_modal_overlay()
            || self.state.show_shelf
            || self.tab.sizes.is_empty()
            || self.renderer.loading
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some();
        let has_active_style_preview = self.state.selection_style_preview.is_some();
        let tab_uid = self.tab.uid;
        let read_only = self.tab.read_only;

        let Some(inspector) = self.state.properties_inspector.as_mut() else {
            return PropertiesDraftCommitOutcome::NoOp;
        };
        let inspector_anim_gen = inspector.anim_gen;
        let outcome = commit_properties_draft_state(
            &mut inspector.drafts,
            kind,
            from_blur,
            expected_anim_gen,
            inspector_anim_gen,
            has_active_style_preview,
            has_blocking_overlay,
            tab_uid,
            read_only,
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
        );
        match outcome {
            PropertiesDraftCommitOutcome::NoOp => PropertiesDraftCommitOutcome::NoOp,
            PropertiesDraftCommitOutcome::RevertedInvalid
            | PropertiesDraftCommitOutcome::Committed { .. } => {
                self.sync_properties_field_to_selection(kind, cx);
                outcome
            }
        }
    }

    fn cancel_properties_field_edit(&mut self, kind: PropertiesFieldKind, cx: &mut Context<Self>) {
        if let Some(inspector) = self.state.properties_inspector.as_mut() {
            inspector.drafts.cancel(kind);
        }
        self.sync_properties_field_to_selection(kind, cx);
    }

    fn sync_properties_field_to_selection(
        &mut self,
        kind: PropertiesFieldKind,
        cx: &mut Context<Self>,
    ) {
        let summary = self
            .object
            .as_ref()
            .and_then(|sel| objects::selection_style_summary(sel, &self.tab.history.edits));
        let shape_summary = self.object.as_ref().and_then(|sel| {
            shape_selection_style::selection_shape_style_summary(sel, &self.tab.history.edits)
        });
        let current = match kind {
            PropertiesFieldKind::ColorHex => summary
                .as_ref()
                .map(|s| ui::format_hex_upper(s.primary_color))
                .unwrap_or_else(|| "#4F46E5".to_owned()),
            PropertiesFieldKind::FillHex => shape_summary
                .as_ref()
                .map(|s| format_fill_hex_input(s.primary_fill_color))
                .unwrap_or_default(),
            PropertiesFieldKind::Width => summary
                .as_ref()
                .map(|s| ui::format_width_number(s.primary_width))
                .unwrap_or_else(|| "3".to_owned()),
            PropertiesFieldKind::FillOpacity => shape_summary
                .as_ref()
                .map(|s| fill_opacity_to_pct(s.primary_fill_opacity).to_string())
                .unwrap_or_else(|| "0".to_owned()),
            PropertiesFieldKind::CornerRadius => shape_summary
                .as_ref()
                .map(|s| format_corner_radius(s.primary_corner_radius))
                .unwrap_or_else(|| "0".to_owned()),
            PropertiesFieldKind::Opacity => summary
                .as_ref()
                .map(|s| ui::opacity_to_pct(s.primary_opacity).to_string())
                .unwrap_or_else(|| "100".to_owned()),
        };
        let Some(field) = self.state.properties_inspector.as_mut().map(|p| {
            p.drafts.cancel(kind);
            match kind {
                PropertiesFieldKind::ColorHex => {
                    p.color_hex_invalid = false;
                    p.last_synced_color_hex = current.clone();
                    p.color_hex_field.clone()
                }
                PropertiesFieldKind::FillHex => {
                    p.fill_hex_invalid = false;
                    p.last_synced_fill_hex = current.clone();
                    p.fill_hex_field.clone()
                }
                PropertiesFieldKind::Width => {
                    p.width_invalid = false;
                    p.last_synced_width = current.clone();
                    p.width_field.clone()
                }
                PropertiesFieldKind::FillOpacity => {
                    p.fill_opacity_invalid = false;
                    p.last_synced_fill_opacity = current.clone();
                    p.fill_opacity_field.clone()
                }
                PropertiesFieldKind::CornerRadius => {
                    p.corner_radius_invalid = false;
                    p.last_synced_corner_radius = current.clone();
                    p.corner_radius_field.clone()
                }
                PropertiesFieldKind::Opacity => {
                    p.opacity_invalid = false;
                    p.last_synced_opacity = current.clone();
                    p.opacity_field.clone()
                }
            }
        }) else {
            return;
        };
        field.update(cx, |f, cx| f.set_value(&current, cx));
    }

    pub(super) fn is_ruler_visible(&self) -> bool {
        self.ruler.open && !self.state.show_shelf && !self.tab.sizes.is_empty()
    }

    pub(super) fn release_ruler_edge_capture(&mut self) {
        self.ruler_snap = None;
        self.ruler.clear_active_trace();
    }

    pub(super) fn close_ruler(&mut self) {
        self.ruler.open = false;
        self.ruler.cancel_drag();
        self.release_ruler_edge_capture();
        self.state.ruler_open = false;
    }

    fn cancel_inner(&mut self, clear_polygon: bool) {
        self.clear_hold_timer();
        self.revert_and_clear_color_picker();
        self.cancel_selection_style_preview();
        self.state.annotation_menu = None;
        self.pan = None;
        self.link_press = None;
        self.cancel_object_gesture();
        self.ruler.cancel_drag();
        self.release_ruler_edge_capture();
        self.shape_drag = None;
        if clear_polygon {
            self.polygon_draw = None;
        }
        self.freeform_draw = None;
        self.hold_snap_target = None;
        self.stroke_tool = None;
        self.tablet_owner = None;
        self.eraser_page = None;
        self.eraser_last_pt = None;
        self.tab.history.cancel_live_erase();
        if let Some(sel) = &mut self.selection {
            sel.dragging = false;
        }
        self.ink.cancel();
        self.cards.drawing = None;
    }

    fn cancel(&mut self) {
        self.cancel_inner(true);
    }

    pub(super) fn cancel_preserving_polygon(&mut self) {
        self.cancel_inner(false);
    }

    pub(super) fn refresh_polygon_preview(&mut self) {
        if self.tab.read_only
            || self.state.show_shelf
            || self.state.tool != Tool::Polygon
            || self.state.active_slot_id.is_some()
        {
            self.polygon_draw = None;
            return;
        }
        let Some(poly_page) = self.polygon_draw.as_ref().map(|p| p.page) else {
            return;
        };
        if poly_page >= self.tab.sizes.len() {
            self.polygon_draw = None;
            return;
        }
        let (edges, verts) = self.collect_page_shape_refs(poly_page);
        let mods = self.draw_modifiers(self.shift_held, self.alt_held);
        let zoom = self.tab.view.zoom;
        let hovered_pt = self
            .hover_pos
            .and_then(|pos| {
                let (lx, ly) = self.local(pos);
                self.tab.view.hit(lx, ly)
            })
            .filter(|(p, _, _)| *p == poly_page)
            .map(|(_, x, y)| Vec2::new(x, y));
        if let Some(poly) = self.polygon_draw.as_mut() {
            poly.style = self.state.shape.sanitized_for_tool(Tool::Polygon);
            if let Some(pt) = hovered_pt {
                poly.update_cursor_with_geometry(
                    pt,
                    self.guides,
                    self.shape_geometry,
                    mods,
                    &verts,
                    &edges,
                    zoom,
                );
            } else {
                poly.refresh_modifiers_with_geometry(
                    self.guides,
                    self.shape_geometry,
                    mods,
                    &verts,
                    &edges,
                    zoom,
                );
            }
        }
    }

    fn release_space_hold(&mut self) {
        if self.space_hold_active {
            self.space_hold_active = false;
            if self.state.tool == Tool::Hand
                && let Some(prev) = self.prev_non_hand_tool
            {
                let restored = prev.sanitize_for_read_only(self.tab.read_only);
                self.state.tool = restored;
                if restored.is_shape() {
                    self.state.shape = self.shape_presets.for_tool(restored);
                }
                self.state.text_only_selection = restored == Tool::Select
                    && prev == Tool::Select
                    && self.prev_non_hand_text_only;
            }
        }
    }

    fn open_tool_library(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.cancel();
        self.state.panel = false;
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        self.state.profiles_menu_open = false;
        self.state.open_group_menu = None;
        self.state.palette_open = false;
        self.state.shortcuts_open = false;
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Search tools…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        let observer = cx.observe(&field, |this, field, cx| {
            let q = field.read(cx).value().to_owned();
            if this.state.tool_library_query != q {
                this.state.tool_library_query = q;
                cx.notify();
            }
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.tool_library_open = true;
        self.state.tool_library_category = ToolLibraryCategory::All;
        self.state.tool_library_query.clear();
        self.state.tool_library_field = Some(field);
        self.tool_library_observer = Some(observer);
        self.state.modal_anim_gen += 1;
    }

    fn close_tool_library(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.tool_library_open = false;
        self.state.tool_library_query.clear();
        self.state.tool_library_field = None;
        self.tool_library_observer = None;
        self.focus.focus(w, cx);
    }

    fn open_new_slot_editor(&mut self, tool: Tool, w: &mut Window, cx: &mut Context<Self>) {
        if !is_supported_configurable(tool) {
            return;
        }
        let mut base_ink = self.tab.builtin_ink.clone();
        let existing_slots = &self.state.toolbar_profiles.active().custom_slots;
        match tool {
            Tool::Pen => {
                if let Some(col) =
                    suggest_next_color_for_tool(Tool::Pen, existing_slots, base_ink.pen_color)
                {
                    base_ink.pen_color = col;
                }
            }
            Tool::Highlighter => {
                if let Some(col) = suggest_next_color_for_tool(
                    Tool::Highlighter,
                    existing_slots,
                    base_ink.highlighter_color,
                ) {
                    base_ink.highlighter_color = col;
                }
            }
            _ => {}
        }
        let Some(preset) = SlotPreset::for_supported_tool(tool, &base_ink) else {
            return;
        };
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Preset name (optional)…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.slot_editor = Some(SlotEditorDraft {
            editing_slot_id: None,
            tool,
            label_field: field,
            preset,
        });
        self.state.modal_anim_gen += 1;
    }

    fn open_edit_slot_editor(&mut self, slot_id: &str, w: &mut Window, cx: &mut Context<Self>) {
        let Some(slot) = self.state.toolbar_profiles.active().slot(slot_id).cloned() else {
            return;
        };
        let Some(tool) = slot.supported_tool() else {
            return;
        };
        let dark = self.state.dark;
        let initial_label = slot.label.clone();
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Preset name (optional)…", false, cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&initial_label, cx);
            tb
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.panel = false;
        self.state.slot_editor = Some(SlotEditorDraft {
            editing_slot_id: Some(slot.id),
            tool,
            label_field: field,
            preset: slot.preset,
        });
        self.state.modal_anim_gen += 1;
    }

    fn close_slot_editor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.slot_editor = None;
        self.focus.focus(w, cx);
    }

    fn apply_slot_draft_change(&mut self, change: SlotDraftChange) {
        let Some(draft) = &mut self.state.slot_editor else {
            return;
        };
        match (&mut draft.preset, change) {
            (SlotPreset::Pen(p), SlotDraftChange::PenMode(m)) => p.set_mode(m),
            (SlotPreset::Pen(p), SlotDraftChange::PenColor(c)) => p.color = c & 0x00ff_ffff,
            (SlotPreset::Pen(p), SlotDraftChange::PenWidth(w)) => {
                p.width = crate::ink::clamp_pen_width(w);
            }
            (SlotPreset::Pen(p), SlotDraftChange::PenOpacity(op)) => {
                p.opacity = crate::ink::clamp_pen_opacity(op);
            }
            (SlotPreset::Pen(p), SlotDraftChange::PenCursor(c)) => p.cursor = c,
            (SlotPreset::Highlighter(h), SlotDraftChange::HlTip(t)) => h.tip = t,
            (SlotPreset::Highlighter(h), SlotDraftChange::HlColor(c)) => h.color = c & 0x00ff_ffff,
            (SlotPreset::Highlighter(h), SlotDraftChange::HlWidth(w)) => {
                h.width = crate::ink::clamp_highlighter_width(w);
            }
            (SlotPreset::Highlighter(h), SlotDraftChange::HlOpacity(op)) => {
                h.opacity = crate::ink::clamp_highlighter_opacity(op);
            }
            (SlotPreset::Highlighter(h), SlotDraftChange::HlBlend(b)) => h.blend_mode = b,
            (SlotPreset::Highlighter(h), SlotDraftChange::HlToggleStraight) => {
                h.straight_line = !h.straight_line;
            }
            (SlotPreset::Highlighter(h), SlotDraftChange::HlTogglePressure) => {
                h.pressure_enabled = !h.pressure_enabled;
            }
            (SlotPreset::Highlighter(h), SlotDraftChange::HlCursor(c)) => h.cursor = c,
            (SlotPreset::Eraser(e), SlotDraftChange::EraserMode(m)) => e.mode = m,
            (SlotPreset::Eraser(e), SlotDraftChange::EraserWidth(w)) => {
                e.width = crate::ink::clamp_eraser_width(w);
            }
            (SlotPreset::Eraser(e), SlotDraftChange::EraserCursor(c)) => e.cursor = c,
            _ => {}
        }
    }

    fn save_slot_editor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.state.slot_editor.take() else {
            return;
        };
        let label = draft.label_field.read(cx).value().trim().to_owned();
        if let Some(slot_id) = draft.editing_slot_id {
            if self
                .state
                .toolbar_profiles
                .update_custom_slot(&slot_id, label, draft.preset.clone())
            {
                if self.state.active_slot_id.as_deref() == Some(slot_id.as_str()) {
                    self.state.ink = draft.preset.apply_to_ink(&self.tab.builtin_ink);
                }
                let shown = self.state.toolbar_profiles.active().item_label(&slot_id);
                self.show_toast(format!("Updated preset \"{shown}\""), ToastKind::Success);
            }
        } else {
            let created =
                self.state
                    .toolbar_profiles
                    .add_custom_slot(draft.tool, label, draft.preset);
            if !self.tab.read_only && self.tab.id != 0 {
                self.activate_custom_slot(&created.id);
            }
            let shown = self.state.toolbar_profiles.active().item_label(&created.id);
            self.show_toast(format!("Added \"{shown}\" to toolbar"), ToastKind::Success);
        }
        self.focus.focus(w, cx);
    }

    fn start_profile_form(
        &mut self,
        mode: ProfileFormMode,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dark = self.state.dark;
        let initial = match mode {
            ProfileFormMode::Rename => self.state.toolbar_profiles.active_name().to_owned(),
            ProfileFormMode::Clone => String::new(),
        };
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Profile name…", false, cx);
            tb.set_field_dark(dark, cx);
            tb.set_value(&initial, cx);
            tb
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.profile_form_mode = Some(mode);
        self.state.profile_form_field = Some(field);
        self.state.profile_form_error = None;
    }

    fn cancel_profile_form(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.profile_form_mode = None;
        self.state.profile_form_field = None;
        self.state.profile_form_error = None;
        self.focus.focus(w, cx);
    }

    fn submit_profile_form(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(mode) = self.state.profile_form_mode else {
            return;
        };
        let raw = self
            .state
            .profile_form_field
            .as_ref()
            .map(|f| f.read(cx).value().to_owned())
            .unwrap_or_default();
        let res = match mode {
            ProfileFormMode::Clone => self.state.toolbar_profiles.clone_profile(&raw),
            ProfileFormMode::Rename => self.state.toolbar_profiles.rename_profile(&raw),
        };
        match res {
            Ok(name) => {
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                self.state.profiles_menu_open = false;
                if mode == ProfileFormMode::Clone {
                    self.reset_all_tabs_for_profile_change();
                }
                let msg = match mode {
                    ProfileFormMode::Clone => format!("Created profile \"{name}\""),
                    ProfileFormMode::Rename => format!("Renamed profile to \"{name}\""),
                };
                self.show_toast(msg, ToastKind::Success);
                self.focus.focus(w, cx);
            }
            Err(err) => {
                self.state.profile_form_error = Some(err);
            }
        }
    }

    fn open_import_json_dialog(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.profiles_menu_open = false;
        self.state.profile_form_mode = None;
        self.state.profile_form_field = None;
        self.state.profile_form_error = None;
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Paste version 1 toolbar profile JSON…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.state.import_json_open = true;
        self.state.import_json_field = Some(field);
        self.state.import_json_error = None;
        self.state.modal_anim_gen += 1;
    }

    fn close_import_json_dialog(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.import_json_open = false;
        self.state.import_json_field = None;
        self.state.import_json_error = None;
        self.focus.focus(w, cx);
    }

    fn apply_imported_profile_outcome(&mut self, outcome: ImportedProfileOutcome) {
        self.reset_all_tabs_for_profile_change();
        let preserved = outcome.preserved_unsupported_tools + outcome.preserved_unsupported_slots;
        let msg = if preserved > 0 {
            format!(
                "Imported \"{}\" ({preserved} extra {} preserved for export)",
                outcome.profile_name,
                if preserved == 1 { "item" } else { "items" }
            )
        } else {
            format!("Imported profile \"{}\"", outcome.profile_name)
        };
        self.show_toast(msg, ToastKind::Success);
    }

    fn export_toolbar_profile_to_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let json = self.state.toolbar_profiles.export_active_json();
        let profile_name = self.state.toolbar_profiles.active_name().to_owned();
        let suggested = sanitize_profile_filename(&profile_name);
        let dir = self
            .tab
            .path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("."));
        let save_rx = cx.prompt_for_new_path(&dir, Some(&suggested));
        cx.spawn_in(window, async move |this, cx| {
            let Ok(result) = save_rx.await else { return };
            let _ = this.update_in(cx, |this, _w, cx| match result {
                Ok(Some(path)) => match std::fs::write(&path, json.as_bytes()) {
                    Ok(()) => {
                        this.show_toast(
                            format!("Exported \"{profile_name}\" to {}", path.display()),
                            ToastKind::Success,
                        );
                        cx.notify();
                    }
                    Err(e) => {
                        this.show_toast(format!("Could not export profile: {e}"), ToastKind::Error);
                        cx.notify();
                    }
                },
                Ok(None) => {}
                Err(e) => {
                    this.show_toast(format!("Save dialog unavailable: {e}"), ToastKind::Error);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn import_toolbar_profile_from_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Import Toolbar Profile (.json)".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(result) = paths.await else { return };
            let _ = this.update_in(cx, |this, _w, cx| match result {
                Ok(Some(files)) => {
                    let Some(path) = files.into_iter().next() else {
                        return;
                    };
                    match std::fs::metadata(&path) {
                        Ok(meta) if meta.len() > MAX_PROFILE_IMPORT_BYTES as u64 => {
                            this.show_toast(
                                "Profile file exceeds the 1,000,000 byte limit.",
                                ToastKind::Error,
                            );
                            cx.notify();
                            return;
                        }
                        Err(e) => {
                            this.show_toast(format!("Could not read file: {e}"), ToastKind::Error);
                            cx.notify();
                            return;
                        }
                        Ok(_) => {}
                    }
                    match std::fs::read_to_string(&path) {
                        Ok(raw) => match this.state.toolbar_profiles.import_profile_json(&raw) {
                            Ok(outcome) => {
                                this.state.profiles_menu_open = false;
                                this.apply_imported_profile_outcome(outcome);
                            }
                            Err(err) => {
                                this.state.profile_form_error = Some(err.clone());
                                this.show_toast(err, ToastKind::Error);
                            }
                        },
                        Err(e) => {
                            this.show_toast(format!("Invalid UTF-8 file: {e}"), ToastKind::Error);
                        }
                    }
                    cx.notify();
                }
                Ok(None) => {}
                Err(e) => {
                    this.show_toast(format!("File picker unavailable: {e}"), ToastKind::Error);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn activate_builtin_tool(&mut self, tool: Tool) {
        self.activate_builtin_tool_mode(tool, false);
    }

    fn activate_builtin_tool_mode(&mut self, tool: Tool, text_only: bool) {
        if self.tab.read_only && !tool.is_read_only_allowed() {
            return;
        }
        let next_text_only = tool == Tool::Select && text_only;
        let had_slot = self.state.active_slot_id.take().is_some();
        if had_slot {
            self.state.ink = self.tab.builtin_ink.clone();
        }
        let prev_tool = self.state.tool;
        let prev_text_only = self.state.text_only_selection;
        if tool != Tool::Hand {
            self.prev_non_hand_tool = Some(tool);
            self.prev_non_hand_text_only = next_text_only;
        }
        self.space_hold_active = false;
        self.state.tool = tool;
        if tool.is_shape() {
            self.state.shape = self.shape_presets.for_tool(tool);
        }
        self.state.text_only_selection = next_text_only;
        self.state.panel_scroll = ScrollHandle::new();

        if !had_slot && prev_tool == tool && prev_text_only == next_text_only {
            return;
        }

        if next_text_only {
            self.clear_object_selection();
            if prev_tool != Tool::Select {
                self.selection = None;
            }
        } else if tool == Tool::Select {
            self.selection = None;
            if !prev_tool.is_selection_tool() {
                self.clear_object_selection();
            }
        } else {
            self.selection = None;
            self.clear_object_selection();
        }
    }

    fn activate_custom_slot(&mut self, slot_id: &str) -> bool {
        if self.tab.read_only {
            return false;
        }
        let Some(slot) = self.state.toolbar_profiles.active().slot(slot_id).cloned() else {
            return false;
        };
        let Some(tool) = slot.supported_tool() else {
            return false;
        };
        if self.state.active_slot_id.is_none() {
            self.tab.builtin_ink = self.state.ink.clone();
        }
        self.state.active_slot_id = Some(slot.id);
        self.state.tool = tool;
        self.state.text_only_selection = false;
        self.prev_non_hand_tool = Some(tool);
        self.prev_non_hand_text_only = false;
        self.space_hold_active = false;
        self.state.ink = slot.preset.apply_to_ink(&self.tab.builtin_ink);
        self.state.panel_scroll = ScrollHandle::new();
        self.selection = None;
        self.clear_object_selection();
        true
    }

    fn sync_active_tool_ink(&mut self) {
        if let Some(slot_id) = self.state.active_slot_id.clone() {
            self.state
                .toolbar_profiles
                .update_slot_from_ink(&slot_id, &self.state.ink);
        } else {
            self.tab.builtin_ink = self.state.ink.clone();
        }
    }

    fn sync_active_shape_preset(&mut self) {
        if self.state.tool.is_shape() {
            self.state.shape = self.state.shape.sanitized_for_tool(self.state.tool);
            self.shape_presets
                .set_for_tool(self.state.tool, self.state.shape);
            if let Some(poly) = &mut self.polygon_draw
                && self.state.tool == Tool::Polygon
            {
                poly.style = self.state.shape;
            }
            if let Some(freeform) = &mut self.freeform_draw
                && self.state.tool == Tool::FreeformShape
            {
                freeform.style = self.state.shape;
            }
        }
    }

    fn open_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Open PDF".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(result) = paths.await else { return };
            let _ = this.update_in(cx, |this, w, cx| match result {
                Ok(Some(files)) => {
                    this.queue.extend(files);
                    this.open_next(w, cx);
                }
                Ok(None) => {}
                Err(e) => {
                    this.show_toast(format!("File picker: {e}"), ToastKind::Error);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn act(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        self.state.library.panel = None;
        self.state.library.field = None;
        // Dialog-owned actions work even while a modal/confirm/password dialog is open.
        match action {
            Action::PasswordToggleMask => {
                self.toggle_password_mask(window, cx);
                return;
            }
            Action::PasswordCancel => {
                self.cancel_password(window, cx);
                return;
            }
            Action::PasswordSubmit => {
                self.unlock(cx);
                return;
            }
            Action::ConfirmCancel => {
                self.confirm_dialog = None;
                self.focus.focus(window, cx);
                self.open_next(window, cx);
                cx.notify();
                return;
            }
            Action::ConfirmAccept => {
                if let Some(dialog) = self.confirm_dialog.take() {
                    match dialog.kind {
                        ConfirmKind::CloseWindow => {
                            window.remove_window();
                            return;
                        }
                        ConfirmKind::CloseTab(uid) => self.execute_close_uid(uid, window, cx),
                        ConfirmKind::CloseOtherTabs(keep_uid) => {
                            self.execute_close_others_uid(keep_uid, window, cx)
                        }
                        ConfirmKind::OpenExternalUrl(url) => {
                            cx.open_url(&url);
                        }
                    }
                    self.focus.focus(window, cx);
                    self.open_next(window, cx);
                    cx.notify();
                }
                return;
            }
            Action::CloseCommandPalette => {
                self.close_command_palette(window, cx);
                cx.notify();
                return;
            }
            Action::ExecutePaletteCommand(idx) => {
                if let Some(cmd) = self.state.palette_commands.get(idx).cloned() {
                    self.close_command_palette(window, cx);
                    self.act(cmd.action, window, cx);
                }
                return;
            }
            Action::CloseShortcutsModal => {
                self.state.shortcuts_open = false;
                self.focus.focus(window, cx);
                cx.notify();
                return;
            }
            Action::CloseSettingsModal => {
                self.state.settings_open = false;
                self.state.listening_shortcut = None;
                self.state.shortcut_conflict = None;
                self.state.settings_grouping_source = None;
                self.focus.focus(window, cx);
                cx.notify();
                return;
            }
            Action::CloseToolLibrary => {
                self.close_tool_library(window, cx);
                cx.notify();
                return;
            }
            Action::CloseSlotEditor => {
                self.close_slot_editor(window, cx);
                cx.notify();
                return;
            }
            Action::UpdateSlotDraft(change) => {
                self.apply_slot_draft_change(change);
                cx.notify();
                return;
            }
            Action::SaveSlotEditor => {
                self.save_slot_editor(window, cx);
                cx.notify();
                return;
            }
            Action::CloseImportJsonDialog => {
                self.close_import_json_dialog(window, cx);
                cx.notify();
                return;
            }
            Action::PasteIntoImportJson => {
                if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text())
                    && let Some(field) = &self.state.import_json_field
                {
                    field.update(cx, |f, cx| f.set_value(&text, cx));
                    self.state.import_json_error = None;
                }
                cx.notify();
                return;
            }
            Action::SubmitImportJson => {
                let raw = self
                    .state
                    .import_json_field
                    .as_ref()
                    .map(|f| f.read(cx).value().to_owned())
                    .unwrap_or_default();
                match self.state.toolbar_profiles.import_profile_json(&raw) {
                    Ok(outcome) => {
                        self.close_import_json_dialog(window, cx);
                        self.apply_imported_profile_outcome(outcome);
                    }
                    Err(err) => {
                        self.state.import_json_error = Some(err);
                    }
                }
                cx.notify();
                return;
            }
            Action::ToolLibraryCategory(cat) => {
                self.state.tool_library_category = cat;
                cx.notify();
                return;
            }
            Action::ClearToolLibrarySearch => {
                self.state.tool_library_query.clear();
                if let Some(field) = &self.state.tool_library_field {
                    field.update(cx, |f, cx| f.clear(cx));
                }
                cx.notify();
                return;
            }
            Action::ToggleToolbarBuiltinTool(tool) => {
                let id = tool_to_id(tool);
                let visible = !self.state.toolbar_profiles.active().is_hidden(id);
                if !visible {
                    self.state.toolbar_profiles.append_tool(id);
                    self.show_toast(
                        format!("Added \"{}\" to toolbar", tool_short_label(tool)),
                        ToastKind::Success,
                    );
                } else if is_supported_configurable(tool) {
                    self.open_new_slot_editor(tool, window, cx);
                }
                cx.notify();
                return;
            }
            Action::OpenNewSlotEditor(tool) => {
                self.open_new_slot_editor(tool, window, cx);
                cx.notify();
                return;
            }
            Action::OpenEditSlotEditor(slot_id) => {
                self.open_edit_slot_editor(&slot_id, window, cx);
                cx.notify();
                return;
            }
            Action::UndoHideToolbarItem => {
                if let Some(restored_id) = self.state.toolbar_profiles.undo_last_hide() {
                    let label = self
                        .state
                        .toolbar_profiles
                        .active()
                        .item_label(&restored_id);
                    self.show_toast(format!("Restored \"{label}\""), ToastKind::Success);
                } else {
                    self.toast = None;
                }
                cx.notify();
                return;
            }
            Action::DismissToast => {
                self.toast = None;
                cx.notify();
                return;
            }
            Action::CloseProfilesMenu => {
                self.state.profiles_menu_open = false;
                self.cancel_profile_form(window, cx);
                cx.notify();
                return;
            }
            Action::CloseGroupMenu => {
                self.state.open_group_menu = None;
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::OpenColorPicker { target, anchor } => {
                self.flush_properties_inspector_drafts(cx);
                self.open_color_picker(target, anchor, window, cx);
                cx.notify();
                return;
            }
            Action::ColorPickerSetSv { sat, val } => {
                if let Some(picker) = self.state.color_picker.as_mut() {
                    picker.sat = if sat.is_finite() {
                        sat.clamp(0.0, 1.0)
                    } else {
                        picker.sat
                    };
                    picker.val = if val.is_finite() {
                        val.clamp(0.0, 1.0)
                    } else {
                        picker.val
                    };
                }
                self.sync_color_picker_from_hsv(cx);
                cx.notify();
                return;
            }
            Action::ColorPickerSetHue(hue) => {
                if let Some(picker) = self.state.color_picker.as_mut()
                    && hue.is_finite()
                {
                    picker.hue = hue.clamp(0.0, 359.9);
                }
                self.sync_color_picker_from_hsv(cx);
                cx.notify();
                return;
            }
            Action::ColorPickerSelectSwatch { color, commit } => {
                self.set_color_picker_from_rgb(color, true, cx);
                if commit {
                    self.apply_color_picker(window, cx);
                }
                cx.notify();
                return;
            }
            Action::ColorPickerRevert => {
                if let Some(init) = self.state.color_picker.as_ref().map(|p| p.initial_color) {
                    self.set_color_picker_from_rgb(init, false, cx);
                }
                cx.notify();
                return;
            }
            Action::AddCustomPaletteColor(color) => {
                ui::add_custom_palette_color(&mut self.state.custom_palette, color);
                cx.notify();
                return;
            }
            Action::RemoveCustomPaletteColor(color) => {
                ui::remove_custom_palette_color(&mut self.state.custom_palette, color);
                cx.notify();
                return;
            }
            Action::ApplyColorPicker => {
                self.apply_color_picker(window, cx);
                cx.notify();
                return;
            }
            Action::CancelColorPicker => {
                self.cancel_color_picker(window, cx);
                cx.notify();
                return;
            }
            Action::DismissColorPickerOutside => {
                self.dismiss_color_picker_outside(window, cx);
                cx.notify();
                return;
            }
            Action::OpenPropertiesInspector => {
                self.open_properties_inspector(window, cx);
                cx.notify();
                return;
            }
            Action::ClosePropertiesInspector => {
                self.flush_properties_inspector_drafts(cx);
                self.close_properties_inspector(window, cx);
                cx.notify();
                return;
            }
            Action::TogglePropertiesInspector => {
                if self.state.properties_inspector.is_some() {
                    self.flush_properties_inspector_drafts(cx);
                    self.close_properties_inspector(window, cx);
                } else {
                    self.open_properties_inspector(window, cx);
                }
                cx.notify();
                return;
            }
            Action::PreviewSelectionWidth(width) => {
                self.flush_properties_inspector_drafts(cx);
                if !self.focus.is_focused(window) && !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                self.preview_selection_width(width, cx);
                return;
            }
            Action::PreviewSelectionOpacity(opacity) => {
                self.flush_properties_inspector_drafts(cx);
                if !self.focus.is_focused(window) && !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                self.preview_selection_opacity(opacity, cx);
                return;
            }
            Action::CommitSelectionStylePreview => {
                self.commit_selection_style_preview(cx);
                cx.notify();
                return;
            }
            Action::CancelSelectionStylePreview => {
                if self.cancel_selection_style_preview() && !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::ApplySelectionWidth(width) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.apply_width_to_selection(width, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::StepSelectionWidth(delta) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.step_width_on_selection(delta, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::ApplySelectionOpacity(opacity) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.apply_opacity_to_selection(opacity, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::ApplySelectionFillColor(fill_color) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.apply_fill_color_to_selection(fill_color, None, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::ToggleSelectionFill => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.toggle_fill_on_selection(cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::PreviewSelectionFillOpacity(fill_opacity) => {
                self.flush_properties_inspector_drafts(cx);
                if !self.focus.is_focused(window) && !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                self.preview_selection_fill_opacity(fill_opacity, cx);
                return;
            }
            Action::ApplySelectionFillOpacity(fill_opacity) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.apply_fill_opacity_to_selection(fill_opacity, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::PreviewSelectionCornerRadius(corner_radius) => {
                self.flush_properties_inspector_drafts(cx);
                if !self.focus.is_focused(window) && !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                self.preview_selection_corner_radius(corner_radius, cx);
                return;
            }
            Action::ApplySelectionCornerRadius(corner_radius) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.apply_corner_radius_to_selection(corner_radius, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::SetSelectionHighlightMode(enabled) => {
                self.flush_properties_inspector_drafts(cx);
                self.revert_and_clear_color_picker();
                self.set_highlight_mode_on_selection(enabled, cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::DismissTabOverlays => {
                self.flush_properties_inspector_drafts(cx);
                self.state.tab_menu = None;
                self.state.annotation_menu = None;
                self.state.tab_dropdown = false;
                self.state.fullscreen_menu = false;
                self.state.profiles_menu_open = false;
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                self.state.open_group_menu = None;
                self.cancel_preserving_polygon();
                self.color_picker_surface.drop_cached_in_app(cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::DismissOverlays => {
                self.flush_properties_inspector_drafts(cx);
                self.state.tab_menu = None;
                self.state.annotation_menu = None;
                self.state.tab_dropdown = false;
                self.state.fullscreen_menu = false;
                self.state.panel = false;
                self.state.view_menu = false;
                self.state.profiles_menu_open = false;
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                self.state.open_group_menu = None;
                self.cancel_preserving_polygon();
                self.color_picker_surface.drop_cached_in_app(cx);
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            _ => {}
        }

        if self.renderer.loading || self.confirm_dialog.is_some() || self.password.is_some() {
            return;
        }
        self.flush_properties_inspector_drafts(cx);
        let preserves_polygon = action_preserves_polygon_draw(
            &action,
            self.state.tool,
            self.state.active_slot_id.as_deref(),
        );
        let refreshes_polygon = preserves_polygon && action_refreshes_polygon_preview(&action);
        if preserves_polygon {
            self.cancel_preserving_polygon();
        } else {
            self.cancel();
        }
        let keeps_settings = matches!(
            action,
            Action::OpenSettingsTab(_)
                | Action::Theme
                | Action::ThemeMode(_)
                | Action::Palette(_)
                | Action::CustomAccent(_)
                | Action::Density(_)
                | Action::NumberFont(_)
                | Action::ToolIconStyle(_)
                | Action::TogglePageShadows
                | Action::ToggleReducedMotion
                | Action::ToolbarDock(_)
                | Action::ToggleToolbarEdgeBar
                | Action::SetToolbarPopoverTrigger(_)
                | Action::TabDisplay(_)
                | Action::TogglePalmRejection
                | Action::ToggleStylusEraser
                | Action::SpacebarBehavior(_)
                | Action::ToggleHoldToShape
                | Action::ToggleMousePressureSim
                | Action::Smoothing(_)
                | Action::PressureCurve(_)
                | Action::PressureStrength(_)
                | Action::Mode(_)
                | Action::Tint(_)
                | Action::Quality(_)
                | Action::Flush
                | Action::ToggleAutoHideHeader
                | Action::ToggleFocusMode
                | Action::SwitchToolbarProfile(_)
                | Action::StartProfileForm(_)
                | Action::SubmitProfileForm
                | Action::CancelProfileForm
                | Action::DeleteToolbarProfile
                | Action::ExportToolbarProfileFile
                | Action::ImportToolbarProfileFile
                | Action::CopyToolbarProfileJson
                | Action::OpenImportJsonDialog
                | Action::ToggleToolLibrary
                | Action::HideToolbarItem(_)
                | Action::RestoreToolbarSlot(_)
                | Action::DeleteToolbarSlot(_)
                | Action::ToggleHiddenPresetsDrawer
                | Action::ShiftToolbarGroup(_, _)
                | Action::StartSettingsGrouping(_)
                | Action::MoveToolbarGroupItem { .. }
                | Action::DetachToolbarMember(_)
                | Action::ResetToolbarProfileMinimal
                | Action::ResetToolbarProfileDefaults
                | Action::StartRebindShortcut(_)
                | Action::CancelRebindShortcut
                | Action::ClearShortcut(_)
                | Action::ResetShortcuts
        );
        if !keeps_settings && !matches!(action, Action::ToggleSettingsModal) {
            self.state.settings_open = false;
            self.state.listening_shortcut = None;
            self.state.shortcut_conflict = None;
            self.state.settings_grouping_source = None;
        }
        if !matches!(action, Action::ToggleShortcutsModal) {
            self.state.shortcuts_open = false;
        }
        if !matches!(action, Action::ToggleCommandPalette) && self.state.palette_open {
            self.close_command_palette(window, cx);
        }
        let keeps_focus_away = matches!(
            action,
            Action::Search
                | Action::ToggleCommandPalette
                | Action::ToggleShelfSearch
                | Action::SidebarTab(SidebarTab::Search)
                | Action::StartProfileForm(_)
                | Action::ToggleToolLibrary
                | Action::OpenImportJsonDialog
        );
        if !keeps_focus_away {
            self.focus.focus(window, cx);
        }

        let keeps_tool_panel = matches!(
            action,
            Action::Theme
                | Action::ThemeMode(_)
                | Action::Palette(_)
                | Action::Panel
                | Action::OpenToolPanel(_)
                | Action::OpenSlotPanel(_)
                | Action::SelectToolbarToolFromBar(_)
                | Action::SelectToolbarSlotFromBar(_)
                | Action::ShapeColor(_)
                | Action::ShapeWidth(_)
                | Action::ShapeOpacity(_)
                | Action::ShapeFillColor(_)
                | Action::ShapeFillOpacity(_)
                | Action::ShapeCornerRadius(_)
                | Action::ShapeStrokeStyle(_)
                | Action::ToggleShapeOutline
                | Action::ToggleShapeHighlightMode
                | Action::SetRectangleSquareMode(_)
                | Action::SetEllipseCircleMode(_)
                | Action::ToggleShapeSnapAngle15
                | Action::ToggleShapeConnectLines
                | Action::PolygonSides(_)
                | Action::Color(_)
                | Action::Width(_)
                | Action::PenMode(_)
                | Action::PenOpacity(_)
                | Action::PenCursor(_)
                | Action::Smoothing(_)
                | Action::PressureCurve(_)
                | Action::PressureStrength(_)
                | Action::ToggleMousePressureSim
                | Action::ToggleHoldToShape
                | Action::HighlighterTip(_)
                | Action::HighlighterColor(_)
                | Action::HighlighterWidth(_)
                | Action::HighlighterOpacity(_)
                | Action::HighlighterBlend(_)
                | Action::ToggleHighlighterStraight
                | Action::ToggleHighlighterPressure
                | Action::HighlighterCursor(_)
                | Action::EraserMode(_)
                | Action::EraserWidth(_)
                | Action::EraserCursor(_)
                | Action::TogglePalmRejection
                | Action::ToggleStylusEraser
                | Action::SpacebarBehavior(_)
                | Action::AdjustToolSize(_)
        );
        if !keeps_tool_panel {
            self.state.panel = false;
        }
        if !matches!(
            action,
            Action::ToggleProfilesMenu
                | Action::StartProfileForm(_)
                | Action::SubmitProfileForm
                | Action::CancelProfileForm
                | Action::ExportToolbarProfileFile
                | Action::ImportToolbarProfileFile
                | Action::CopyToolbarProfileJson
        ) {
            self.state.profiles_menu_open = false;
            if !self.state.settings_open {
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
            }
        }
        if !matches!(action, Action::ToggleGroupMenu(_)) {
            self.state.open_group_menu = None;
        }
        if !matches!(
            action,
            Action::ViewMenu
                | Action::Mode(_)
                | Action::Tint(_)
                | Action::Quality(_)
                | Action::Fit
                | Action::FitPage
                | Action::FitHeight
                | Action::ZoomIn
                | Action::ZoomOut
                | Action::ZoomPercent(_)
                | Action::ResetView
                | Action::StepPage(_)
                | Action::Flush
        ) {
            self.state.view_menu = false;
        }
        if !matches!(action, Action::ToggleFullscreenMenu) {
            self.state.fullscreen_menu = false;
        }
        if !matches!(
            action,
            Action::TabDropdown
                | Action::OpenTabMenu(_, _, _)
                | Action::MoveTab(_, _)
                | Action::TabDisplay(_)
                | Action::CloseTabAt(_)
        ) {
            self.state.tab_dropdown = false;
        }
        if !matches!(action, Action::OpenTabMenu(_, _, _)) {
            self.state.tab_menu = None;
        }
        match action {
            Action::File(cmd, page) => self.file_dialog(cmd, page, window, cx),
            Action::TogglePageSelection => {
                self.state.sidebar_tab = SidebarTab::Thumbnails;
                self.state.page_selection =
                    self.state.page_selection.is_none().then(Default::default);
                if self.state.page_selection.is_some() {
                    self.clear_object_selection();
                }
            }
            Action::AllPages => {
                self.state.page_selection = Some((0..self.tab.sizes.len()).collect())
            }
            Action::SelectPage(page, range) => {
                let set = self
                    .state
                    .page_selection
                    .get_or_insert_with(Default::default);
                if range {
                    let first = set.last().copied().unwrap_or(self.state.page);
                    set.extend(first.min(page)..=first.max(page));
                } else if !set.insert(page) {
                    set.remove(&page);
                }
            }
            Action::Bookmark(page) => {
                if page < self.tab.sizes.len() && !self.tab.bookmarks.insert(page) {
                    self.tab.bookmarks.remove(&page);
                }
            }
            Action::OpenHomeShelf => {
                self.state.show_shelf = true;
            }
            Action::ReturnToEditor => {
                if self.tab_count() > 0 {
                    self.state.show_shelf = false;
                }
            }
            Action::ShelfFilter(f) => {
                self.state.shelf_filter = f;
            }
            Action::ToggleShelfSidebar => {
                self.state.shelf_sidebar_open = !self.state.shelf_sidebar_open;
            }
            Action::ToggleShelfRecents => {
                self.state.shelf_recents_expanded = !self.state.shelf_recents_expanded;
            }
            Action::ShelfViewMode(mode) => {
                self.state.shelf_view_mode = mode;
            }
            Action::ToggleShelfSearch => {
                self.toggle_shelf_search(window, cx);
            }
            Action::ClearShelfSearch => {
                self.state.shelf_search_query.clear();
                if let Some(field) = &self.state.shelf_search_field {
                    field.update(cx, |f, cx| f.clear(cx));
                }
            }
            Action::OpenSessionDoc(idx) => {
                if let Some(doc) = self.state.session_docs.get(idx).cloned() {
                    if let Some(existing) = self.find_editable_by_path(&doc.path) {
                        self.state.show_shelf = false;
                        self.switch_to(existing, window, cx);
                    } else {
                        self.queue.push_back(doc.path);
                        self.open_next(window, cx);
                    }
                }
            }
            Action::Tab(i) => {
                self.state.show_shelf = false;
                self.switch_to(i, window, cx);
            }
            Action::MoveTab(from, to) => self.move_tab(from, to, cx),
            Action::CloseTab => self.request_close_tab_at(self.state.active, window, cx),
            Action::CloseTabAt(i) => self.request_close_tab_at(i, window, cx),
            Action::CloseOtherTabs(i) => self.request_close_other_tabs(i, window, cx),
            Action::RevealTab(i) => self.reveal_tab(i, cx),
            Action::DuplicateReadOnly(i) => self.duplicate_read_only(i, window, cx),
            Action::TabDisplay(mode) => {
                self.state.tab_display = mode;
                if mode == TabDisplayMode::Auto
                    && !use_tab_dropdown(self.tab_count(), mode, self.state.window_width)
                {
                    self.state.tab_dropdown = false;
                }
            }
            Action::TabDropdown => {
                if self.tab_count() > 0 {
                    self.state.tab_dropdown = !self.state.tab_dropdown;
                } else {
                    self.state.tab_dropdown = false;
                }
            }
            Action::OpenTabMenu(index, x, y) => {
                if index < self.tab_count() {
                    self.state.tab_menu = Some(TabMenu { index, x, y });
                }
            }
            Action::DismissTabOverlays
            | Action::DismissOverlays
            | Action::PasswordToggleMask
            | Action::PasswordCancel
            | Action::PasswordSubmit
            | Action::ConfirmAccept
            | Action::ConfirmCancel
            | Action::CloseCommandPalette
            | Action::ExecutePaletteCommand(_)
            | Action::CloseShortcutsModal
            | Action::CloseSettingsModal
            | Action::CloseToolLibrary
            | Action::CloseSlotEditor
            | Action::UpdateSlotDraft(_)
            | Action::SaveSlotEditor
            | Action::CloseImportJsonDialog
            | Action::PasteIntoImportJson
            | Action::SubmitImportJson
            | Action::ToolLibraryCategory(_)
            | Action::ClearToolLibrarySearch
            | Action::ToggleToolbarBuiltinTool(_)
            | Action::OpenNewSlotEditor(_)
            | Action::OpenEditSlotEditor(_)
            | Action::UndoHideToolbarItem
            | Action::CloseProfilesMenu
            | Action::CloseGroupMenu
            | Action::DismissToast
            | Action::OpenColorPicker { .. }
            | Action::ColorPickerSetSv { .. }
            | Action::ColorPickerSetHue(_)
            | Action::ColorPickerSelectSwatch { .. }
            | Action::ColorPickerRevert
            | Action::AddCustomPaletteColor(_)
            | Action::RemoveCustomPaletteColor(_)
            | Action::ApplyColorPicker
            | Action::CancelColorPicker
            | Action::DismissColorPickerOutside
            | Action::OpenPropertiesInspector
            | Action::ClosePropertiesInspector
            | Action::TogglePropertiesInspector
            | Action::PreviewSelectionWidth(_)
            | Action::PreviewSelectionOpacity(_)
            | Action::CommitSelectionStylePreview
            | Action::CancelSelectionStylePreview
            | Action::ApplySelectionWidth(_)
            | Action::StepSelectionWidth(_)
            | Action::ApplySelectionOpacity(_)
            | Action::ApplySelectionFillColor(_)
            | Action::ToggleSelectionFill
            | Action::PreviewSelectionFillOpacity(_)
            | Action::ApplySelectionFillOpacity(_)
            | Action::PreviewSelectionCornerRadius(_)
            | Action::ApplySelectionCornerRadius(_)
            | Action::SetSelectionHighlightMode(_) => unreachable!(),
            Action::ViewMenu => {
                self.state.view_menu = !self.state.view_menu;
                if self.state.view_menu {
                    self.state.view_menu_anim_gen += 1;
                }
            }
            Action::Mode(m) => self.tab.view.set_mode(m),
            Action::FitPage => self.tab.view.fit_page(),
            Action::FitHeight => self.tab.view.fit_height(),
            Action::ZoomPercent(pct) => {
                let (w, h) = self.dimensions(window);
                let target = (pct / 100.0).clamp(0.05, 8.0);
                self.tab.view.zoom_at(target, w / 2.0, h / 2.0);
            }
            Action::ResetView => {
                self.tab.view.set_mode(ViewMode::Continuous);
                self.tab.view.fit_page();
                if self.state.tint != Tint::Normal {
                    self.state.tint = Tint::Normal;
                    self.renderer.clear(window);
                }
            }
            Action::StepPage(delta) => {
                let total = self.tab.sizes.len();
                if total > 0 {
                    let cur = self.tab.view.current() as i32;
                    let next = (cur + delta).clamp(0, (total - 1) as i32) as usize;
                    self.tab.view.jump(next);
                }
            }
            Action::Tint(t) => {
                self.state.tint = t;
                self.renderer.clear(window);
            }
            Action::Quality(quality) => {
                self.render_quality = quality;
                self.state.quality = quality;
                self.renderer.clear(window);
            }
            Action::Flush => {
                self.renderer.clear(window);
                self.show_toast("Render cache flushed", ToastKind::Success);
            }
            Action::Back => {
                if let Some(view) = self.tab.jumps.pop_back() {
                    self.tab.view = view;
                }
            }
            Action::Search => self.find(window, cx),
            Action::SearchPrev => self.step_match(true),
            Action::SearchNext => self.step_match(false),
            Action::SearchClear => self.clear_search_query(cx),
            Action::SearchSelectMatch(i) => self.show_match(i),
            Action::Outline => {
                self.state.show_shelf = false;
                self.state.sidebar = true;
                self.state.sidebar_tab = SidebarTab::Outline;
            }
            Action::SidebarTab(tab) => {
                if tab != SidebarTab::Thumbnails {
                    self.state.page_selection = None;
                }
                self.state.sidebar = true;
                self.state.sidebar_tab = tab;
                if tab == SidebarTab::Search {
                    self.ensure_search_field(true, window, cx);
                }
            }
            Action::ToggleOutlineBranch(i) => {
                if !self.collapsed.remove(&i) {
                    self.collapsed.insert(i);
                }
            }
            Action::ActivateOutlineEntry(i) => {
                if let Some(target) = self.tab.outline.get(i).and_then(|e| e.target.clone()) {
                    self.navigate(target, window, cx);
                }
            }
            Action::AnnotationFilter(filter) => {
                self.state.annot_filter = filter;
            }
            Action::JumpHistoryStep(step) => {
                if !self.tab.read_only {
                    self.clear_object_selection();
                    self.tab.history.jump_to_step(step);
                }
            }
            Action::Open => self.open_dialog(window, cx),
            Action::Theme => {
                let next_dark = !self.state.dark;
                self.state.ui.theme_mode = if next_dark {
                    ThemeMode::Dark
                } else {
                    ThemeMode::Light
                };
                self.state.dark = next_dark;
            }
            Action::ThemeMode(mode) => {
                self.state.ui.theme_mode = mode;
                self.state.dark = mode.resolve_dark(self.system_dark);
            }
            Action::Palette(pal) => {
                self.state.ui.palette = pal;
            }
            Action::CustomAccent(hex) => {
                self.state.ui.custom_accent = hex & 0x00ff_ffff;
                self.state.ui.palette = NeoPalette::Custom;
            }
            Action::Density(density) => {
                self.state.ui.density = density;
            }
            Action::NumberFont(nf) => {
                self.state.ui.number_font = nf;
            }
            Action::ToolIconStyle(style) => {
                self.state.ui.tool_icon_style = style;
            }
            Action::TogglePageShadows => {
                self.state.ui.show_page_shadows = !self.state.ui.show_page_shadows;
            }
            Action::ToggleReducedMotion => {
                self.state.ui.reduced_motion = !self.state.ui.reduced_motion;
            }
            Action::ToolbarDock(dock) => {
                self.state.ui.toolbar_dock = dock;
                if !dock.is_edge_docked() {
                    self.state.ui.toolbar_edge_bar = false;
                    if self.state.ui.toolbar_float_pos.is_none() {
                        let vl = self.left();
                        let vt = self.header_offset();
                        let vw = (self.state.window_width - vl).max(1.0);
                        self.state.ui.toolbar_float_pos =
                            Some((vl + (vw - 300.0).max(16.0) * 0.5, vt + 24.0));
                    }
                } else {
                    self.state.ui.toolbar_float_pos = None;
                }
            }
            Action::ToggleToolbarEdgeBar => {
                if self.state.ui.toolbar_dock == ToolbarDock::Float {
                    self.state.ui.toolbar_dock = ToolbarDock::Top;
                    self.state.ui.toolbar_float_pos = None;
                    self.state.ui.toolbar_edge_bar = true;
                } else {
                    self.state.ui.toolbar_edge_bar = !self.state.ui.toolbar_edge_bar;
                }
            }
            Action::SetToolbarFloat(x, y) => {
                self.state.ui.toolbar_dock = ToolbarDock::Float;
                self.state.ui.toolbar_edge_bar = false;
                self.state.ui.toolbar_float_pos = Some((x, y));
            }
            Action::SetToolbarPopoverTrigger(trigger) => {
                self.state.ui.toolbar_popover_trigger = trigger;
            }
            Action::ToggleProfilesMenu => {
                self.state.profiles_menu_open = !self.state.profiles_menu_open;
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                if self.state.profiles_menu_open {
                    self.state.profiles_anim_gen += 1;
                }
            }
            Action::SwitchToolbarProfile(name) => {
                if self
                    .state
                    .toolbar_profiles
                    .switch_profile(&name, false)
                    .is_ok()
                {
                    self.reset_all_tabs_for_profile_change();
                    self.state.profiles_menu_open = false;
                    self.state.settings_grouping_source = None;
                    self.show_toast(format!("Switched to profile \"{name}\""), ToastKind::Info);
                }
            }
            Action::StartProfileForm(mode) => {
                self.start_profile_form(mode, window, cx);
            }
            Action::SubmitProfileForm => {
                self.submit_profile_form(window, cx);
            }
            Action::CancelProfileForm => {
                self.cancel_profile_form(window, cx);
            }
            Action::DeleteToolbarProfile => {
                match self.state.toolbar_profiles.delete_active_profile() {
                    Ok(next_name) => {
                        self.reset_all_tabs_for_profile_change();
                        self.state.profiles_menu_open = false;
                        self.state.settings_grouping_source = None;
                        self.show_toast(
                            format!("Deleted profile; switched to \"{next_name}\""),
                            ToastKind::Info,
                        );
                    }
                    Err(err) => {
                        self.state.profile_form_error = Some(err.clone());
                        self.show_toast(err, ToastKind::Error);
                    }
                }
            }
            Action::ExportToolbarProfileFile => {
                self.export_toolbar_profile_to_file(window, cx);
            }
            Action::ImportToolbarProfileFile => {
                self.import_toolbar_profile_from_file(window, cx);
            }
            Action::CopyToolbarProfileJson => {
                let json = self.state.toolbar_profiles.export_active_json();
                cx.write_to_clipboard(ClipboardItem::new_string(json));
                self.clear_internal_clipboard_preference();
                self.show_toast(
                    "Copied version 1 profile JSON to clipboard",
                    ToastKind::Success,
                );
            }
            Action::OpenImportJsonDialog => {
                self.open_import_json_dialog(window, cx);
            }
            Action::ToggleToolLibrary => {
                if self.state.tool_library_open {
                    self.close_tool_library(window, cx);
                } else {
                    self.open_tool_library(window, cx);
                }
            }
            Action::ActivateToolbarSlot(slot_id) => {
                self.activate_custom_slot(&slot_id);
            }
            Action::SelectToolbarToolFromBar(tool) => {
                let already_active = self.state.active_slot_id.is_none() && self.state.tool == tool;
                if already_active && tool.has_tool_panel() && !self.tab.read_only {
                    self.state.panel = !self.state.panel;
                    if self.state.panel {
                        self.state.panel_scroll = ScrollHandle::new();
                        self.state.panel_anim_gen += 1;
                    }
                } else {
                    self.activate_builtin_tool(tool);
                    let open_now = !self.tab.read_only
                        && tool.has_tool_panel()
                        && self.state.ui.toolbar_popover_trigger
                            == ToolbarPopoverTrigger::SingleClick;
                    self.state.panel = open_now;
                    if open_now {
                        self.state.panel_anim_gen += 1;
                    }
                }
            }
            Action::SelectToolbarSlotFromBar(slot_id) => {
                let already_active = self.state.active_slot_id.as_deref() == Some(slot_id.as_str());
                if already_active && !self.tab.read_only {
                    self.state.panel = !self.state.panel;
                    if self.state.panel {
                        self.state.panel_scroll = ScrollHandle::new();
                        self.state.panel_anim_gen += 1;
                    }
                } else if self.activate_custom_slot(&slot_id) {
                    let open_now = !self.tab.read_only
                        && self.state.ui.toolbar_popover_trigger
                            == ToolbarPopoverTrigger::SingleClick;
                    self.state.panel = open_now;
                    if open_now {
                        self.state.panel_anim_gen += 1;
                    }
                }
            }
            Action::OpenSlotPanel(slot_id) => {
                if !self.tab.read_only {
                    let already_open = self.state.panel
                        && self.state.active_slot_id.as_deref() == Some(slot_id.as_str());
                    if already_open {
                        self.state.panel = false;
                    } else if self.activate_custom_slot(&slot_id) {
                        self.state.panel = true;
                        self.state.panel_anim_gen += 1;
                    }
                }
            }
            Action::HideToolbarItem(item_id) => {
                let returning_selection = is_selection_id(&item_id) && item_id != "select";
                let label = self.state.toolbar_profiles.active().item_label(&item_id);
                if self.state.toolbar_profiles.hide_tool(&item_id) {
                    if returning_selection {
                        self.state.settings_grouping_source = None;
                        self.show_toast(
                            format!("Returned \"{label}\" to Select menu"),
                            ToastKind::Info,
                        );
                    } else {
                        let was_active = self.state.active_slot_id.as_deref()
                            == Some(item_id.as_str())
                            || (self.state.active_slot_id.is_none()
                                && self.state.active_toolbar_item_id() == item_id);
                        if was_active {
                            self.activate_builtin_tool(Tool::Hand);
                            self.state.panel = false;
                        }
                        self.state.settings_grouping_source = None;
                        self.show_undo_hide_toast("Removed from toolbar");
                    }
                }
            }
            Action::RestoreToolbarSlot(slot_id) => {
                if self.state.toolbar_profiles.restore_slot(&slot_id) {
                    let label = self.state.toolbar_profiles.active().item_label(&slot_id);
                    self.show_toast(format!("Restored \"{label}\""), ToastKind::Success);
                }
            }
            Action::DeleteToolbarSlot(slot_id) => {
                let label = self.state.toolbar_profiles.active().item_label(&slot_id);
                if self.state.toolbar_profiles.delete_custom_slot(&slot_id) {
                    if self.state.active_slot_id.as_deref() == Some(slot_id.as_str()) {
                        self.activate_builtin_tool(Tool::Hand);
                        self.state.panel = false;
                    }
                    self.state.settings_grouping_source = None;
                    self.show_toast(format!("Deleted preset \"{label}\""), ToastKind::Info);
                }
            }
            Action::ToggleHiddenPresetsDrawer => {
                self.state.settings_hidden_presets_open = !self.state.settings_hidden_presets_open;
            }
            Action::ToggleGroupMenu(menu) => {
                if self.state.open_group_menu == Some(menu) {
                    self.state.open_group_menu = None;
                } else {
                    self.state.open_group_menu = Some(menu);
                    self.state.group_menu_anim_gen += 1;
                }
            }
            Action::ShiftToolbarGroup(idx, delta) => {
                self.state
                    .toolbar_profiles
                    .shift_supported_group(idx, delta);
            }
            Action::StartSettingsGrouping(src) => {
                if self.state.settings_grouping_source == src {
                    self.state.settings_grouping_source = None;
                } else {
                    self.state.settings_grouping_source = src;
                }
            }
            Action::MoveToolbarGroupItem {
                id,
                target,
                action,
                single,
            } => {
                if self
                    .state
                    .toolbar_profiles
                    .apply_group_move(&id, &target, action, single)
                {
                    self.state.settings_grouping_source = None;
                    self.state.open_group_menu = None;
                }
            }
            Action::DetachToolbarMember(id) => {
                if self
                    .state
                    .toolbar_profiles
                    .apply_group_move(&id, "", GroupMoveAction::End, true)
                {
                    self.state.open_group_menu = None;
                    self.state.settings_grouping_source = None;
                }
            }
            Action::ResetToolbarProfileMinimal => {
                self.state.toolbar_profiles.reset_active_profile_minimal();
                self.reset_all_tabs_for_profile_change();
                self.state.settings_grouping_source = None;
                self.show_toast("Reset profile to Pan & Select", ToastKind::Info);
            }
            Action::ResetToolbarProfileDefaults => {
                self.state.toolbar_profiles.reset_active_profile_defaults();
                self.reset_all_tabs_for_profile_change();
                self.state.settings_grouping_source = None;
                self.show_toast("Restored default toolbar tools", ToastKind::Info);
            }
            Action::StartRebindShortcut(action) => {
                if self.state.listening_shortcut == Some(action) {
                    self.state.listening_shortcut = None;
                } else {
                    self.state.listening_shortcut = Some(action);
                }
                self.state.shortcut_conflict = None;
            }
            Action::CancelRebindShortcut => {
                self.state.listening_shortcut = None;
                self.state.shortcut_conflict = None;
            }
            Action::ClearShortcut(action) => {
                self.state.shortcuts.clear(action);
                if self.state.listening_shortcut == Some(action) {
                    self.state.listening_shortcut = None;
                }
                self.state.shortcut_conflict = None;
            }
            Action::ResetShortcuts => {
                self.state.shortcuts.reset();
                self.state.listening_shortcut = None;
                self.state.shortcut_conflict = None;
                self.show_toast("Shortcuts reset to defaults", ToastKind::Info);
            }
            Action::ToggleFullscreenMenu => {
                if window.is_fullscreen() {
                    window.toggle_fullscreen();
                    self.state.fullscreen_menu = false;
                } else if self.state.ui.focus_mode {
                    self.state.ui.focus_mode = false;
                    self.state.header_peek = false;
                    self.state.fullscreen_menu = false;
                } else {
                    self.state.fullscreen_menu = !self.state.fullscreen_menu;
                }
            }
            Action::ToggleFullscreen => {
                window.toggle_fullscreen();
            }
            Action::ToggleFocusMode => {
                if !self.state.show_shelf && self.tab_count() > 0 {
                    self.state.ui.focus_mode = !self.state.ui.focus_mode;
                    self.state.header_peek = false;
                    if self.state.ui.focus_mode {
                        self.state.sidebar = false;
                    }
                }
            }
            Action::ToggleAutoHideHeader => {
                self.state.ui.auto_hide_header_in_fullscreen =
                    !self.state.ui.auto_hide_header_in_fullscreen;
                self.state.header_peek = false;
            }
            Action::ToggleCommandPalette => {
                if self.state.palette_open {
                    self.close_command_palette(window, cx);
                } else {
                    self.open_command_palette(window, cx);
                }
            }
            Action::ToggleShortcutsModal => {
                self.state.shortcuts_open = !self.state.shortcuts_open;
                if self.state.shortcuts_open {
                    self.state.shortcuts_scroll = ScrollHandle::new();
                }
            }
            Action::ToggleSettingsModal => {
                self.state.settings_open = !self.state.settings_open;
                if self.state.settings_open {
                    self.state.settings_scroll = ScrollHandle::new();
                }
            }
            Action::OpenSettingsTab(tab) => {
                self.state.settings_open = true;
                self.state.settings_tab = tab;
                self.state.settings_scroll = ScrollHandle::new();
            }
            Action::Sidebar => {
                self.state.sidebar = !self.state.sidebar;
            }
            Action::Tool(tool) => {
                self.activate_builtin_tool(tool);
            }
            Action::TextSelect => {
                self.activate_builtin_tool_mode(Tool::Select, true);
            }
            Action::OpenToolPanel(tool) => {
                if !self.tab.read_only && tool.has_tool_panel() {
                    if self.state.active_slot_id.is_none()
                        && self.state.tool == tool
                        && self.state.panel
                    {
                        self.state.panel = false;
                    } else {
                        self.activate_builtin_tool(tool);
                        self.state.panel = true;
                        self.state.panel_anim_gen += 1;
                    }
                }
            }
            Action::Panel => {
                if !self.tab.read_only {
                    if !self.state.tool.has_tool_panel() {
                        self.activate_builtin_tool(Tool::Pen);
                        self.state.panel = true;
                        self.state.panel_anim_gen += 1;
                    } else {
                        self.state.panel = !self.state.panel;
                        if self.state.panel {
                            self.state.panel_scroll = ScrollHandle::new();
                            self.state.panel_anim_gen += 1;
                        }
                    }
                }
            }
            Action::ShapeColor(c) => {
                if !self.tab.read_only {
                    self.state.shape.set_color(c);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeWidth(w) => {
                if !self.tab.read_only {
                    self.state.shape.set_width(w);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeOpacity(op) => {
                if !self.tab.read_only {
                    self.state.shape.set_opacity(op);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeFillColor(fill) => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.set_fill_color(fill);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeFillOpacity(op) => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.set_fill_opacity(op);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeCornerRadius(r) => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape()
                        || self.state.tool.shape_supports_corner_radius())
                {
                    self.state.shape.set_corner_radius(r);
                    self.sync_active_shape_preset();
                }
            }
            Action::ShapeStrokeStyle(stroke_style) => {
                if !self.tab.read_only {
                    self.state.shape.set_stroke_style(stroke_style);
                    self.sync_active_shape_preset();
                }
            }
            Action::ToggleShapeOutline => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.toggle_outline();
                    self.sync_active_shape_preset();
                }
            }
            Action::ToggleShapeHighlightMode => {
                if !self.tab.read_only
                    && (!self.state.tool.is_shape() || self.state.tool.shape_has_closed_area())
                {
                    self.state.shape.toggle_highlight_mode();
                    self.sync_active_shape_preset();
                }
            }
            Action::SetRectangleSquareMode(square) => {
                if !self.tab.read_only && self.state.tool == Tool::Rectangle {
                    self.shape_geometry.set_rectangle_square_mode(square);
                }
            }
            Action::SetEllipseCircleMode(circle) => {
                if !self.tab.read_only && self.state.tool == Tool::Ellipse {
                    self.shape_geometry.set_ellipse_circle_mode(circle);
                }
            }
            Action::ToggleShapeSnapAngle15 => {
                if !self.tab.read_only && ShapeGeometryPrefs::is_segment_tool(self.state.tool) {
                    self.shape_geometry
                        .toggle_snap_angle_15(self.state.tool, &mut self.guides);
                }
            }
            Action::ToggleShapeConnectLines => {
                if !self.tab.read_only && ShapeGeometryPrefs::is_segment_tool(self.state.tool) {
                    self.shape_geometry
                        .toggle_connect_lines(self.state.tool, &mut self.guides);
                }
            }
            Action::PolygonSides(n) => {
                if !self.tab.read_only {
                    self.state.shape.set_sides(n);
                    self.sync_active_shape_preset();
                }
            }
            Action::Color(c) => {
                if !self.tab.read_only {
                    self.state.ink.pen_color = c & 0x00FF_FFFF;
                    self.sync_active_tool_ink();
                }
            }
            Action::Width(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_width(w);
                    self.sync_active_tool_ink();
                }
            }
            Action::PenMode(mode) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_mode(mode);
                    self.sync_active_tool_ink();
                }
            }
            Action::PenOpacity(op) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_opacity(op);
                    self.sync_active_tool_ink();
                }
            }
            Action::PenCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.pen_cursor = cursor;
                    self.sync_active_tool_ink();
                }
            }
            Action::Smoothing(smoothing) => {
                if !self.tab.read_only {
                    self.state.ink.smoothing = smoothing;
                    self.tab.builtin_ink.smoothing = smoothing;
                }
            }
            Action::PressureCurve(curve) => {
                if !self.tab.read_only {
                    self.state.ink.pressure_curve = curve;
                    self.tab.builtin_ink.pressure_curve = curve;
                }
            }
            Action::PressureStrength(strength) => {
                if !self.tab.read_only {
                    self.state.ink.pressure_strength = strength;
                    self.tab.builtin_ink.pressure_strength = strength;
                }
            }
            Action::ToggleMousePressureSim => {
                if !self.tab.read_only {
                    self.state.ink.mouse_pressure_simulation =
                        !self.state.ink.mouse_pressure_simulation;
                    self.tab.builtin_ink.mouse_pressure_simulation =
                        self.state.ink.mouse_pressure_simulation;
                }
            }
            Action::ToggleHoldToShape => {
                if !self.tab.read_only {
                    self.state.ink.hold_to_shape = !self.state.ink.hold_to_shape;
                    self.tab.builtin_ink.hold_to_shape = self.state.ink.hold_to_shape;
                }
            }
            Action::HighlighterTip(tip) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_tip = tip;
                    self.sync_active_tool_ink();
                }
            }
            Action::HighlighterColor(c) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_color = c & 0x00FF_FFFF;
                    self.sync_active_tool_ink();
                }
            }
            Action::HighlighterWidth(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_highlighter_width(w);
                    self.sync_active_tool_ink();
                }
            }
            Action::HighlighterOpacity(op) => {
                if !self.tab.read_only {
                    self.state.ink.set_highlighter_opacity(op);
                    self.sync_active_tool_ink();
                }
            }
            Action::HighlighterBlend(blend) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_blend_mode = blend;
                    self.sync_active_tool_ink();
                }
            }
            Action::ToggleHighlighterStraight => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_straight_line =
                        !self.state.ink.highlighter_straight_line;
                    self.sync_active_tool_ink();
                }
            }
            Action::ToggleHighlighterPressure => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_pressure_enabled =
                        !self.state.ink.highlighter_pressure_enabled;
                    self.sync_active_tool_ink();
                }
            }
            Action::HighlighterCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_cursor = cursor;
                    self.sync_active_tool_ink();
                }
            }
            Action::EraserMode(mode) => {
                if !self.tab.read_only {
                    self.state.ink.eraser_mode = mode;
                    self.sync_active_tool_ink();
                }
            }
            Action::EraserWidth(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_eraser_width(w);
                    self.sync_active_tool_ink();
                }
            }
            Action::EraserCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.eraser_cursor = cursor;
                    self.sync_active_tool_ink();
                }
            }
            Action::TogglePalmRejection => {
                toggle_palm_rejection(&mut self.state.input_settings);
            }
            Action::ToggleStylusEraser => {
                self.state.input_settings.stylus_inverted_eraser_enabled =
                    !self.state.input_settings.stylus_inverted_eraser_enabled;
            }
            Action::SpacebarBehavior(behavior) => {
                self.state.input_settings.spacebar_behavior = behavior;
                if behavior == SpacebarBehavior::TogglePan {
                    self.space_hold_active = false;
                }
            }
            Action::AdjustToolSize(delta) => {
                if !self.tab.read_only {
                    match self.state.tool {
                        tool if tool.is_shape() => {
                            let step = if self.state.shape.width >= 8.0 {
                                1.0
                            } else {
                                0.5
                            };
                            self.state
                                .shape
                                .set_width(self.state.shape.width + delta * step);
                            self.sync_active_shape_preset();
                        }
                        Tool::Pen => {
                            let step = if self.state.ink.pen_width >= 8.0 {
                                1.0
                            } else {
                                0.5
                            };
                            self.state
                                .ink
                                .set_pen_width(self.state.ink.pen_width + delta * step);
                            self.sync_active_tool_ink();
                        }
                        Tool::Highlighter => {
                            self.state.ink.set_highlighter_width(
                                self.state.ink.highlighter_width + delta * 2.0,
                            );
                            self.sync_active_tool_ink();
                        }
                        Tool::Eraser => {
                            self.state
                                .ink
                                .set_eraser_width(self.state.ink.eraser_width + delta * 4.0);
                            self.sync_active_tool_ink();
                        }
                        _ => {}
                    }
                }
            }
            Action::CopySelection => {
                self.copy_selection_or_annotations(cx);
            }
            Action::CutSelection => {
                self.cut_selected_annotations(cx);
            }
            Action::PasteClipboard => {
                self.paste_from_clipboard(window, cx);
            }
            Action::PasteClipboardAt {
                tab_uid,
                page,
                x,
                y,
            } => {
                if self.tab.uid == tab_uid {
                    self.paste_from_clipboard_at(Some((page, Vec2::new(x, y))), window, cx);
                }
            }
            Action::DuplicateSelection => {
                self.duplicate_selected_annotations(cx);
            }
            Action::SelectAllOnPage {
                tab_uid,
                page,
                revision,
            } => {
                self.select_all_annotations_on_page_from_menu(tab_uid, page, revision, cx);
            }
            Action::BringSelectionToFront => {
                self.reorder_selected_annotations(ZOrderPosition::Front, cx);
            }
            Action::SendSelectionToBack => {
                self.reorder_selected_annotations(ZOrderPosition::Back, cx);
            }
            Action::DeleteSelection => {
                self.delete_selected_annotations(cx);
            }
            Action::ToggleRectCornerLock => {
                if !self.tab.read_only {
                    self.state.rect_corner_lock_mode = !self.state.rect_corner_lock_mode;
                }
            }
            Action::MakeQuadPolygonRect => {
                if !self.tab.read_only
                    && !self.state.show_shelf
                    && !self.has_menu_or_modal_overlay()
                    && self.state.tool.is_selection_tool()
                    && !self.state.text_only_selection
                {
                    self.make_selected_quad_polygon_rect();
                }
            }
            Action::AlignSelection(align_action) => {
                if !self.tab.read_only
                    && !self.state.show_shelf
                    && !self.has_menu_or_modal_overlay()
                    && self.state.tool.is_selection_tool()
                    && !self.state.text_only_selection
                {
                    self.align_selected_annotations(align_action, cx);
                }
            }
            Action::ToggleSelectionLock => {
                if !self.tab.read_only
                    && !self.state.show_shelf
                    && !self.has_menu_or_modal_overlay()
                    && self.state.tool.is_selection_tool()
                    && !self.state.text_only_selection
                {
                    self.toggle_selected_lock(window, cx);
                }
            }
            Action::SelectLockedAnnotation { index, revision } => {
                if !self.tab.read_only
                    && !self.state.show_shelf
                    && !self.has_menu_or_modal_overlay()
                    && self.state.tool.is_selection_tool()
                    && !self.state.text_only_selection
                {
                    self.select_locked_annotation(index, revision, cx);
                }
            }
            Action::SelectSidebarAnnotation {
                index,
                page,
                revision,
            } => {
                self.select_annotation_from_sidebar(index, page, revision, window, cx);
            }
            Action::ToggleAnnotationLockAt { index, revision } => {
                if !self.tab.read_only && !self.state.show_shelf && !self.has_modal_overlay() {
                    self.toggle_annotation_lock_at(index, revision, window, cx);
                }
            }
            Action::ApplySelectionColor(color) => {
                if !self.tab.read_only
                    && !self.state.show_shelf
                    && !self.has_menu_or_modal_overlay_except_color_picker()
                    && self.state.tool.is_selection_tool()
                    && !self.state.text_only_selection
                {
                    self.apply_color_to_selection(color, None, cx);
                    if !self.has_modal_overlay() {
                        self.focus.focus(window, cx);
                    }
                }
            }
            Action::Undo => {
                if !self.tab.read_only {
                    self.clear_object_selection();
                    self.tab.history.undo();
                }
            }
            Action::Redo => {
                if !self.tab.read_only {
                    self.clear_object_selection();
                    self.tab.history.redo();
                }
            }
            Action::ZoomIn | Action::ZoomOut => {
                let (w, h) = self.dimensions(window);
                let factor = if matches!(action, Action::ZoomIn) {
                    1.2
                } else {
                    1. / 1.2
                };
                self.tab
                    .view
                    .zoom_at(self.tab.view.zoom * factor, w / 2., h / 2.);
            }
            Action::Fit => self.tab.view.fit(),
            Action::Page(page) => self.tab.view.jump(page),
            Action::ToggleRuler => {
                if !self.state.show_shelf && !self.tab.sizes.is_empty() {
                    if self.ruler.open {
                        self.close_ruler();
                    } else {
                        self.ruler.open = true;
                        let (w, h) = self.dimensions(window);
                        self.ruler.ensure_positioned(w, h);
                        self.state.ruler_open = true;
                    }
                }
            }
            Action::CloseRuler => {
                self.close_ruler();
            }
            Action::RulerCycleUnit => {
                self.ruler.cycle_unit();
            }
            Action::RulerRotate90 => {
                self.ruler.rotate_plus_90();
            }
            Action::RulerToggle0And90 => {
                self.ruler.toggle_0_90();
            }
            Action::RulerToggleAngleSnap => {
                self.guides.toggle_ruler_angle_snap();
            }
        }
        if self.polygon_draw.is_some() {
            let invalid_state = self.tab.read_only
                || self.state.show_shelf
                || self.state.tool != Tool::Polygon
                || self.state.active_slot_id.is_some()
                || self
                    .polygon_draw
                    .as_ref()
                    .is_some_and(|p| p.page >= self.tab.sizes.len());
            if invalid_state {
                self.polygon_draw = None;
            } else if refreshes_polygon {
                self.refresh_polygon_preview();
            }
        }
        cx.notify();
    }

    fn key(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.cards.draft.is_some() {
            self.card_key(event, w, cx);
            return;
        }
        let key = event.keystroke.key.as_str();
        let mods = event.keystroke.modifiers;
        let plain = !mods.control && !mods.alt && !mods.platform;
        if self.state.file_dialog.is_some() {
            if plain && key == "escape" {
                self.dismiss_file(w, cx);
            } else if plain && key == "enter" && !event.is_held {
                self.submit_file(w, cx);
            }
            return;
        }
        if self.confirm_dialog.is_none()
            && self.password.is_none()
            && self.state.color_picker.is_some()
        {
            if plain && !mods.shift && key == "escape" {
                self.cancel_color_picker(w, cx);
                cx.notify();
            } else if plain && !mods.shift && key == "enter" && !event.is_held {
                self.apply_color_picker(w, cx);
                cx.notify();
            } else if is_paste_keystroke(key, event.keystroke.key_char.as_deref(), mods)
                && let Some(raw) = cx.read_from_clipboard().and_then(|item| item.text())
            {
                let single = raw.trim().lines().next().unwrap_or("").trim().to_owned();
                if let Some(field) = self
                    .state
                    .color_picker
                    .as_ref()
                    .map(|p| p.hex_field.clone())
                {
                    field.update(cx, |f, cx| f.set_value(&single, cx));
                    self.on_color_picker_hex_changed(&field, cx);
                }
            }
            return;
        }
        if !self.state.show_shelf
            && !self.has_modal_overlay()
            && (mods.control || mods.platform)
            && !mods.alt
            && !event.is_held
        {
            let cmd = match key.to_ascii_lowercase().as_str() {
                "s" if mods.shift => Some(FileCommand::SaveAs),
                "s" => Some(FileCommand::Save),
                "p" if !mods.shift => Some(FileCommand::Print),
                _ => None,
            };
            if let Some(cmd) = cmd {
                self.act(Action::File(cmd, self.state.page), w, cx);
                return;
            }
        }
        if self.state.page_selection.is_some()
            && !self.has_menu_or_modal_overlay()
            && !self.state.show_shelf
            && self.state.sidebar
            && self.state.sidebar_tab == SidebarTab::Thumbnails
        {
            if plain && key == "escape" {
                self.act(Action::TogglePageSelection, w, cx);
                return;
            }
            if mods.control
                && !mods.alt
                && !mods.shift
                && !mods.platform
                && normalize_shortcut_key(&key.to_lowercase()) == "a"
            {
                self.act(Action::AllPages, w, cx);
                return;
            }
        }
        if self.state.show_shelf && self.state.library.panel.is_some() {
            if key == "escape" {
                self.shelf_panel(None, w, cx);
            }
            if key == "enter" {
                self.create_shelf_item(w, cx);
            }
            return;
        }
        if mods.control && mods.shift && key.eq_ignore_ascii_case("l") && !self.has_modal_overlay()
        {
            self.act(Action::Theme, w, cx);
            return;
        }
        if self.confirm_dialog.is_some() {
            if plain && !mods.shift && key == "escape" {
                self.act(Action::ConfirmCancel, w, cx);
            } else if plain && !mods.shift && key == "enter" {
                self.act(Action::ConfirmAccept, w, cx);
            }
            return;
        }
        if self.password.is_some() {
            if plain && !mods.shift && key == "escape" {
                self.cancel_password(w, cx);
            }
            if plain && !mods.shift && key == "enter" {
                self.unlock(cx);
            }
            return;
        }
        if self.state.palette_open {
            if plain && !mods.shift && key == "escape" {
                self.close_command_palette(w, cx);
                cx.notify();
                return;
            }
            if plain && !mods.shift && key == "down" {
                let n = self.state.palette_commands.len();
                if n > 0 {
                    self.state.palette_selected = (self.state.palette_selected + 1) % n;
                    cx.notify();
                }
                return;
            }
            if plain && !mods.shift && key == "up" {
                let n = self.state.palette_commands.len();
                if n > 0 {
                    self.state.palette_selected = (self.state.palette_selected + n - 1) % n;
                    cx.notify();
                }
                return;
            }
            if plain && !mods.shift && key == "enter" {
                let idx = self.state.palette_selected;
                self.act(Action::ExecutePaletteCommand(idx), w, cx);
                return;
            }
            if mods.control && !mods.alt && !mods.platform && !mods.shift && key == "k" {
                self.close_command_palette(w, cx);
                cx.notify();
                return;
            }
            return;
        }
        if self.state.slot_editor.is_some() {
            if plain && !mods.shift && key == "escape" {
                self.close_slot_editor(w, cx);
                cx.notify();
            } else if plain && !mods.shift && key == "enter" {
                self.save_slot_editor(w, cx);
                cx.notify();
            }
            return;
        }
        if self.state.import_json_open {
            if plain && !mods.shift && key == "escape" {
                self.close_import_json_dialog(w, cx);
                cx.notify();
            } else if plain && !mods.shift && key == "enter" {
                self.act(Action::SubmitImportJson, w, cx);
            }
            return;
        }
        if self.state.tool_library_open {
            if plain && !mods.shift && key == "escape" {
                if !self.state.tool_library_query.is_empty() {
                    self.act(Action::ClearToolLibrarySearch, w, cx);
                } else {
                    self.close_tool_library(w, cx);
                    cx.notify();
                }
            }
            return;
        }
        if self.state.profile_form_mode.is_some() {
            if plain && !mods.shift && key == "escape" {
                self.cancel_profile_form(w, cx);
                cx.notify();
            } else if plain && !mods.shift && key == "enter" {
                self.submit_profile_form(w, cx);
                cx.notify();
            }
            return;
        }
        if self.state.shortcuts_open {
            if plain && !mods.shift && key == "escape" {
                self.state.shortcuts_open = false;
                self.focus.focus(w, cx);
                cx.notify();
            }
            return;
        }
        if self.state.settings_open {
            if let Some(listening) = self.state.listening_shortcut {
                if plain && !mods.shift && key == "escape" {
                    self.state.listening_shortcut = None;
                    self.state.shortcut_conflict = None;
                    cx.notify();
                    return;
                }
                if plain && !mods.shift && matches!(key, "backspace" | "delete") {
                    self.state.shortcuts.clear(listening);
                    self.state.listening_shortcut = None;
                    self.state.shortcut_conflict = None;
                    cx.notify();
                    return;
                }
                match self
                    .state
                    .shortcuts
                    .set_from_keystroke(listening, key, mods)
                {
                    Ok(_) => {
                        self.state.listening_shortcut = None;
                        self.state.shortcut_conflict = None;
                    }
                    Err(err) => {
                        self.state.shortcut_conflict = Some(err.message());
                    }
                }
                cx.notify();
                return;
            }
            if plain && !mods.shift && key == "escape" {
                self.state.settings_open = false;
                self.state.settings_grouping_source = None;
                self.focus.focus(w, cx);
                cx.notify();
            }
            return;
        }
        if let Some(kind) = self.state.properties_inspector.as_ref().and_then(|p| {
            if p.color_hex_field.read(cx).focus_handle(cx).is_focused(w) {
                Some(PropertiesFieldKind::ColorHex)
            } else if p.fill_hex_field.read(cx).focus_handle(cx).is_focused(w) {
                Some(PropertiesFieldKind::FillHex)
            } else if p.width_field.read(cx).focus_handle(cx).is_focused(w) {
                Some(PropertiesFieldKind::Width)
            } else if p.fill_opacity_field.read(cx).focus_handle(cx).is_focused(w) {
                Some(PropertiesFieldKind::FillOpacity)
            } else if p
                .corner_radius_field
                .read(cx)
                .focus_handle(cx)
                .is_focused(w)
            {
                Some(PropertiesFieldKind::CornerRadius)
            } else if p.opacity_field.read(cx).focus_handle(cx).is_focused(w) {
                Some(PropertiesFieldKind::Opacity)
            } else {
                None
            }
        }) {
            if plain && !mods.shift && key == "escape" {
                self.cancel_properties_field_edit(kind, cx);
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if plain && !mods.shift && key == "enter" && !event.is_held {
                self.commit_properties_field(kind, None, false, cx);
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if is_paste_keystroke(key, event.keystroke.key_char.as_deref(), mods)
                && let Some(raw) = cx.read_from_clipboard().and_then(|item| item.text())
            {
                let single = raw.trim().lines().next().unwrap_or("").trim().to_owned();
                if let Some(field) = self
                    .state
                    .properties_inspector
                    .as_ref()
                    .map(|p| p.field(kind).clone())
                {
                    field.update(cx, |f, cx| f.set_value(&single, cx));
                    self.on_properties_field_changed(kind, &field, cx);
                }
                return;
            }
            // Let the focused TextBox handle typing, navigation, and clipboard shortcuts safely.
            return;
        }
        if plain && !mods.shift && key == "escape" && self.state.selection_style_preview.is_some() {
            self.cancel_selection_style_preview();
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if plain
            && !mods.shift
            && key == "escape"
            && self.state.properties_inspector.is_some()
            && self.state.annotation_menu.is_none()
            && !self.has_menu_or_modal_overlay()
            && self.object.as_ref().is_none_or(|s| !s.is_dragging())
            && self.select_gesture.is_none()
        {
            self.close_properties_inspector(w, cx);
            cx.notify();
            return;
        }
        if plain && !mods.shift && key == "escape" && self.ruler.is_dragging() {
            self.ruler.cancel_drag();
            self.tablet_owner = None;
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if self.handle_object_key(event, w, cx) {
            return;
        }
        if plain && !mods.shift && key == "escape" {
            if self.state.annotation_menu.is_some() {
                self.state.annotation_menu = None;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.profiles_menu_open {
                self.state.profiles_menu_open = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.open_group_menu.is_some() {
                self.state.open_group_menu = None;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.tab_menu.is_some() {
                self.state.tab_menu = None;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.tab_dropdown {
                self.state.tab_dropdown = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.fullscreen_menu {
                self.state.fullscreen_menu = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.view_menu {
                self.state.view_menu = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.panel {
                self.state.panel = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.state.shelf_search_open && self.state.show_shelf {
                self.toggle_shelf_search(w, cx);
                cx.notify();
                return;
            }
            if self.state.ui.focus_mode {
                self.state.ui.focus_mode = false;
                self.state.header_peek = false;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.polygon_draw.is_some() || self.freeform_draw.is_some() {
                self.polygon_draw = None;
                self.freeform_draw = None;
                self.stroke_tool = None;
                self.tablet_owner = None;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            if self.ruler.open {
                self.close_ruler();
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            self.reset_panel();
            self.selection = None;
            self.clear_object_selection();
            self.state.view_menu = false;
            self.cancel();
            self.toast = None;
            self.state.panel = false;
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if plain
            && !mods.shift
            && key == "enter"
            && !event.is_held
            && self.focus.is_focused(w)
            && !self.state.show_shelf
            && self.polygon_draw.is_some()
        {
            if !self.tab.read_only
                && let Some(shape) = self
                    .polygon_draw
                    .take()
                    .and_then(drawing_guides::PolygonDrawSession::finish)
            {
                self.commit(Edit::Shape(shape));
            } else {
                self.polygon_draw = None;
            }
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if plain
            && key == "enter"
            && self.search.is_some()
            && self.state.sidebar_tab == SidebarTab::Search
        {
            self.step_match(mods.shift);
            cx.notify();
            return;
        }
        let visible_ids = self
            .state
            .toolbar_profiles
            .active()
            .visible_supported_flat_ids();
        let Some(command) = resolve_key_shortcut_with_bindings(
            key,
            event.keystroke.key_char.as_deref(),
            mods,
            self.focus.is_focused(w),
            self.tab.view.current(),
            self.tab.sizes.len(),
            self.tab_count(),
            &self.state.shortcuts,
            &visible_ids,
        ) else {
            return;
        };
        match command {
            KeyCommand::Fullscreen => w.toggle_fullscreen(),
            KeyCommand::CopySelection => {
                if !event.is_held {
                    self.copy_selection_or_annotations(cx);
                }
            }
            KeyCommand::CutSelection => {
                if !event.is_held {
                    self.cut_selected_annotations(cx);
                }
            }
            KeyCommand::PasteClipboard => {
                if !event.is_held {
                    self.paste_from_clipboard(w, cx);
                }
            }
            KeyCommand::DuplicateSelection => {
                if !event.is_held {
                    self.duplicate_selected_annotations(cx);
                }
            }
            KeyCommand::SelectAllOnPage => {
                if !event.is_held {
                    self.select_all_annotations_on_current_page(cx);
                }
            }
            KeyCommand::CycleTab { backward } => {
                let len = self.tab_count();
                if len > 1 {
                    let step = if backward { len - 1 } else { 1 };
                    self.act(Action::Tab((self.state.active + step) % len), w, cx);
                }
            }
            KeyCommand::SpaceDown => {
                if event.is_held || self.state.show_shelf {
                    return;
                }
                let mut menus = OverlayMenuFlags {
                    panel: self.state.panel,
                    view_menu: self.state.view_menu,
                    tab_dropdown: self.state.tab_dropdown,
                    tab_menu: self.state.tab_menu.is_some(),
                    annotation_menu: self.state.annotation_menu.is_some(),
                    fullscreen_menu: self.state.fullscreen_menu,
                };
                let outcome = resolve_spacebar_down_mode(
                    self.state.input_settings.spacebar_behavior,
                    self.state.tool,
                    self.state.text_only_selection,
                    self.prev_non_hand_tool,
                    self.prev_non_hand_text_only,
                    self.space_hold_active,
                    self.tab.read_only,
                    &mut menus,
                );
                self.state.panel = menus.panel;
                self.state.view_menu = menus.view_menu;
                self.state.tab_dropdown = menus.tab_dropdown;
                self.state.fullscreen_menu = menus.fullscreen_menu;
                self.state.profiles_menu_open = false;
                self.state.open_group_menu = None;
                if !menus.tab_menu {
                    self.state.tab_menu = None;
                }
                if !menus.annotation_menu {
                    self.state.annotation_menu = None;
                }
                if outcome.changed {
                    self.prev_non_hand_tool = outcome.prev_non_hand;
                    self.prev_non_hand_text_only = outcome.prev_non_hand_text_only;
                    self.space_hold_active = outcome.space_hold_active;
                    self.cancel();
                    if outcome.tool == Tool::Hand {
                        self.selection = None;
                        self.clear_object_selection();
                        if self.state.active_slot_id.take().is_some() {
                            self.state.ink = self.tab.builtin_ink.clone();
                        }
                    }
                    self.state.tool = outcome.tool;
                    if outcome.tool.is_shape() {
                        self.state.shape = self.shape_presets.for_tool(outcome.tool);
                    }
                    self.state.text_only_selection = outcome.text_only_selection;
                    cx.notify();
                }
            }
            KeyCommand::Action(action) => self.act(action, w, cx),
        }
    }

    fn key_up(&mut self, event: &KeyUpEvent, _: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        if (key == "space" || key == " ")
            && self.state.input_settings.spacebar_behavior == SpacebarBehavior::HoldHand
            && self.space_hold_active
        {
            self.release_space_hold();
            cx.notify();
        }
    }

    // Retain all TextBox entities referenced by live edits or undo/redo history.
    fn prune_unreachable_boxes(&mut self) {
        let keep = self.tab.history.reachable_text_ids();
        self.tab.boxes.retain(|id, _| keep.contains(id));
    }

    fn commit(&mut self, edit: Edit) {
        if self.tab.read_only {
            return;
        }
        self.tab.history.push(edit);
        self.prune_unreachable_boxes();
    }
}

/// Returns `true` when `action` is a harmless view, ruler, style, geometry,
/// or same-tool popover update that should preserve an active
/// [`drawing_guides::PolygonDrawSession`] rather than clearing it.
fn action_preserves_polygon_draw(
    action: &Action,
    current_tool: Tool,
    active_slot_id: Option<&str>,
) -> bool {
    let on_polygon = current_tool == Tool::Polygon && active_slot_id.is_none();
    match action {
        Action::Panel => on_polygon,
        Action::Tool(tool)
        | Action::OpenToolPanel(tool)
        | Action::SelectToolbarToolFromBar(tool) => on_polygon && *tool == Tool::Polygon,
        Action::AdjustToolSize(_)
        | Action::ShapeColor(_)
        | Action::ShapeWidth(_)
        | Action::ShapeOpacity(_)
        | Action::ShapeFillColor(_)
        | Action::ShapeFillOpacity(_)
        | Action::ShapeCornerRadius(_)
        | Action::ShapeStrokeStyle(_)
        | Action::ToggleShapeOutline
        | Action::ToggleShapeHighlightMode
        | Action::SetRectangleSquareMode(_)
        | Action::SetEllipseCircleMode(_)
        | Action::ToggleShapeSnapAngle15
        | Action::ToggleShapeConnectLines
        | Action::PolygonSides(_)
        | Action::ToggleRuler
        | Action::CloseRuler
        | Action::RulerCycleUnit
        | Action::RulerRotate90
        | Action::RulerToggle0And90
        | Action::RulerToggleAngleSnap
        | Action::ZoomIn
        | Action::ZoomOut
        | Action::ZoomPercent(_)
        | Action::Fit
        | Action::FitPage
        | Action::FitHeight
        | Action::ResetView
        | Action::ViewMenu
        | Action::Mode(_)
        | Action::Tint(_)
        | Action::Quality(_)
        | Action::Flush
        | Action::Theme
        | Action::ThemeMode(_)
        | Action::Palette(_)
        | Action::CustomAccent(_)
        | Action::Density(_)
        | Action::NumberFont(_)
        | Action::ToolIconStyle(_)
        | Action::TogglePageShadows
        | Action::ToggleReducedMotion
        | Action::ToolbarDock(_)
        | Action::ToggleToolbarEdgeBar
        | Action::SetToolbarFloat(_, _)
        | Action::SetToolbarPopoverTrigger(_)
        | Action::ToggleFullscreenMenu
        | Action::ToggleFullscreen
        | Action::ToggleFocusMode
        | Action::ToggleAutoHideHeader
        | Action::ToggleGroupMenu(_)
        | Action::Sidebar
        | Action::Outline
        | Action::SidebarTab(_)
        | Action::ToggleOutlineBranch(_)
        | Action::AnnotationFilter(_)
        | Action::Bookmark(_)
        | Action::StepPage(_)
        | Action::Page(_)
        | Action::Back => on_polygon,
        _ => false,
    }
}

/// Returns `true` when a polygon-preserving action may change live polygon
/// styling, zoom, viewport transform, or snapping guides and should refresh
/// the in-progress [`drawing_guides::PolygonDrawSession`] preview.
fn action_refreshes_polygon_preview(action: &Action) -> bool {
    matches!(
        action,
        Action::ZoomIn
            | Action::ZoomOut
            | Action::ZoomPercent(_)
            | Action::Fit
            | Action::FitPage
            | Action::FitHeight
            | Action::ResetView
            | Action::Mode(_)
            | Action::StepPage(_)
            | Action::Page(_)
            | Action::Back
            | Action::ToggleShapeSnapAngle15
            | Action::ToggleShapeConnectLines
            | Action::ToggleRuler
            | Action::CloseRuler
            | Action::RulerToggleAngleSnap
            | Action::AdjustToolSize(_)
            | Action::ShapeColor(_)
            | Action::ShapeWidth(_)
            | Action::ShapeOpacity(_)
            | Action::ShapeFillColor(_)
            | Action::ShapeFillOpacity(_)
            | Action::ShapeCornerRadius(_)
            | Action::ShapeStrokeStyle(_)
            | Action::ToggleShapeOutline
            | Action::ToggleShapeHighlightMode
            | Action::PolygonSides(_)
    )
}

/// Pure preset-routing commit for Studio Color Picker Pen/Highlighter targets.
pub(super) fn commit_preset_color_to_targets(
    profiles: &mut ToolbarProfileManager,
    builtin_ink: &mut InkSettings,
    active_ink: &mut InkSettings,
    active_slot_id: Option<&str>,
    tool: Tool,
    target_slot_id: Option<&str>,
    color: u32,
) {
    let rgb = color & 0x00FF_FFFF;
    match target_slot_id {
        Some(id) => {
            if let Some(slot) = profiles.active().slot(id).cloned() {
                let mut next_preset = slot.preset.clone();
                match (&mut next_preset, tool) {
                    (SlotPreset::Pen(p), Tool::Pen) => p.color = rgb,
                    (SlotPreset::Highlighter(h), Tool::Highlighter) => h.color = rgb,
                    _ => {}
                }
                profiles.update_custom_slot(id, slot.label, next_preset);
            }
            if active_slot_id == Some(id) {
                match tool {
                    Tool::Pen => active_ink.pen_color = rgb,
                    Tool::Highlighter => active_ink.highlighter_color = rgb,
                    _ => {}
                }
            }
        }
        None => match tool {
            Tool::Pen => {
                builtin_ink.pen_color = rgb;
                if active_slot_id.is_none() {
                    active_ink.pen_color = rgb;
                }
            }
            Tool::Highlighter => {
                builtin_ink.highlighter_color = rgb;
                if active_slot_id.is_none() {
                    active_ink.highlighter_color = rgb;
                }
            }
            _ => {}
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Action, GroupMoveAction, InkSettings, KeyCommand, PenSlotPreset, ShortcutAction,
        ShortcutBindings, SlotPreset, Tool, ToolbarProfileManager, resolve_key_shortcut,
        resolve_key_shortcut_with_bindings, resolve_spacebar_toggle_pan,
    };
    use gpui::Modifiers;

    fn mods(control: bool, alt: bool, shift: bool, platform: bool) -> Modifiers {
        Modifiers {
            control,
            alt,
            shift,
            platform,
            function: false,
        }
    }

    #[test]
    fn altgr_ctrl_alt_never_triggers_global_or_viewer_shortcuts() {
        let altgr = mods(true, true, false, false);
        let altgr_shift = mods(true, true, true, false);
        for focused in [false, true] {
            for m in [altgr, altgr_shift] {
                for (key, key_char) in [
                    ("w", Some("|")),
                    ("o", Some("ó")),
                    ("f", Some("[")),
                    ("tab", None),
                    ("[", Some("[")),
                    ("]", Some("]")),
                    ("c", Some("ć")),
                    ("z", Some("ż")),
                    ("y", Some("¥")),
                    ("+", Some("+")),
                    ("=", Some("=")),
                    ("-", Some("-")),
                    ("0", Some("}")),
                    ("left", None),
                    ("s", Some("ś")),
                    ("p", Some("þ")),
                    ("m", Some("µ")),
                    ("e", Some("€")),
                    ("t", Some("ŧ")),
                    ("h", Some("ħ")),
                    ("f11", None),
                ] {
                    assert_eq!(
                        resolve_key_shortcut(key, key_char, m, focused, 1, 5, 3),
                        None,
                        "AltGr chord {key:?} (focused={focused}, shift={}) must not fire shortcut",
                        m.shift
                    );
                }
            }
        }
    }

    #[test]
    fn plain_ctrl_and_plain_alt_tab_shortcuts_still_work_without_blocking_text_entry() {
        let ctrl = mods(true, false, false, false);
        let ctrl_shift = mods(true, false, true, false);
        let alt = mods(false, true, false, false);
        let plain = mods(false, false, false, false);

        assert_eq!(
            resolve_key_shortcut("w", None, ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::CloseTab))
        );
        assert_eq!(
            resolve_key_shortcut("o", None, ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::Open))
        );
        assert_eq!(
            resolve_key_shortcut("f", None, ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::Search))
        );
        assert_eq!(
            resolve_key_shortcut("tab", None, ctrl, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: false })
        );
        assert_eq!(
            resolve_key_shortcut("tab", None, ctrl_shift, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: true })
        );
        assert_eq!(
            resolve_key_shortcut("[", None, alt, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: true })
        );
        assert_eq!(
            resolve_key_shortcut("[", Some("["), alt, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: true })
        );
        assert_eq!(
            resolve_key_shortcut("]", None, alt, true, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: false })
        );
        assert_eq!(
            resolve_key_shortcut("[", Some("“"), alt, false, 0, 3, 2),
            None
        );

        // Single-key viewer shortcuts do not hijack text entry when unfocused.
        for key in [
            "0", "p", "m", "e", "t", "s", "h", "c", "z", "1", "3", "4", "5", "space",
        ] {
            assert_eq!(
                resolve_key_shortcut(key, Some(key), plain, false, 0, 3, 2),
                None
            );
        }
        // Phase 3 tool & brush shortcuts when focused.
        assert_eq!(
            resolve_key_shortcut("m", Some("m"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Highlighter)))
        );
        assert_eq!(
            resolve_key_shortcut("e", Some("e"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Eraser)))
        );
        assert_eq!(
            resolve_key_shortcut("4", Some("4"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Highlighter)))
        );
        assert_eq!(
            resolve_key_shortcut("5", Some("5"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Eraser)))
        );
        assert_eq!(
            resolve_key_shortcut("space", Some(" "), plain, true, 0, 3, 2),
            Some(KeyCommand::SpaceDown)
        );
        assert_eq!(
            resolve_key_shortcut("[", Some("["), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::AdjustToolSize(-1.0)))
        );
        assert_eq!(
            resolve_key_shortcut("]", Some("]"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::AdjustToolSize(1.0)))
        );

        assert_eq!(resolve_key_shortcut("0", None, alt, true, 0, 3, 2), None);
        assert_eq!(
            resolve_key_shortcut("w", None, mods(false, false, false, true), true, 0, 3, 2),
            None
        );
        assert_eq!(
            resolve_key_shortcut("0", None, ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Fit))
        );
        assert_eq!(
            resolve_key_shortcut("0", Some("0"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Fit))
        );
        assert_eq!(
            resolve_key_shortcut("z", None, ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Undo))
        );
        assert_eq!(
            resolve_key_shortcut("z", None, ctrl_shift, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Redo))
        );
        assert_eq!(
            resolve_key_shortcut("y", None, ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Redo))
        );
        assert_eq!(
            resolve_key_shortcut("left", None, alt, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Back))
        );
    }

    #[test]
    fn read_only_tool_sanitization_blocks_all_editing_tools() {
        assert!(Tool::Hand.is_read_only_allowed());
        assert!(Tool::Select.is_read_only_allowed());
        assert!(!Tool::Pen.is_read_only_allowed());
        assert!(!Tool::Highlighter.is_read_only_allowed());
        assert!(!Tool::Eraser.is_read_only_allowed());
        assert!(!Tool::Text.is_read_only_allowed());
        assert_eq!(Tool::Pen.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Highlighter.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Eraser.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Text.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Select.sanitize_for_read_only(true), Tool::Select);
        assert_eq!(
            Tool::Highlighter.sanitize_for_read_only(false),
            Tool::Highlighter
        );
    }

    #[test]
    fn spacebar_toggle_pan_switches_to_hand_and_restores_previous_tool() {
        assert_eq!(
            resolve_spacebar_toggle_pan(Tool::Pen, None, false),
            (Tool::Hand, Some(Tool::Pen))
        );
        assert_eq!(
            resolve_spacebar_toggle_pan(Tool::Hand, Some(Tool::Pen), false),
            (Tool::Pen, Some(Tool::Pen))
        );
        assert_eq!(
            resolve_spacebar_toggle_pan(Tool::Hand, None, false),
            (Tool::Select, Some(Tool::Select))
        );
        // Read-only tab never restores an editing tool.
        assert_eq!(
            resolve_spacebar_toggle_pan(Tool::Hand, Some(Tool::Pen), true),
            (Tool::Select, Some(Tool::Select))
        );
    }

    #[test]
    fn persian_layout_shortcuts_fallback_preserves_text_entry_and_altgr() {
        let plain = mods(false, false, false, false);
        let ctrl = mods(true, false, false, false);
        let ctrl_shift = mods(true, false, true, false);
        let alt = mods(false, true, false, false);
        let altgr = mods(true, true, false, false);

        // Single-key Persian physical equivalents fire when editor is focused.
        assert_eq!(
            resolve_key_shortcut("ح", Some("ح"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Pen)))
        );
        assert_eq!(
            resolve_key_shortcut("پ", Some("پ"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Highlighter)))
        );
        assert_eq!(
            resolve_key_shortcut("ئ", Some("ئ"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Highlighter)))
        );
        assert_eq!(
            resolve_key_shortcut("ث", Some("ث"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Eraser)))
        );
        assert_eq!(
            resolve_key_shortcut("ف", Some("ف"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Text)))
        );
        assert_eq!(
            resolve_key_shortcut("س", Some("س"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Select)))
        );
        assert_eq!(
            resolve_key_shortcut("ا", Some("ا"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Hand)))
        );
        assert_eq!(
            resolve_key_shortcut("۰", Some("۰"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Fit))
        );
        assert_eq!(
            resolve_key_shortcut("۴", Some("۴"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Tool(Tool::Highlighter)))
        );

        // When a text field is focused, single-key Persian letters MUST pass through to text entry.
        for ch in [
            "ح", "پ", "ئ", "ث", "ف", "س", "ا", "۰", "۴", "ج", "چ", "ظ", "ب",
        ] {
            assert_eq!(
                resolve_key_shortcut(ch, Some(ch), plain, false, 0, 3, 2),
                None
            );
        }

        // Ctrl/Alt viewer shortcuts work under Persian layout characters.
        assert_eq!(
            resolve_key_shortcut("ب", Some("ب"), ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::Search))
        );
        assert_eq!(
            resolve_key_shortcut("خ", Some("خ"), ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::Open))
        );
        assert_eq!(
            resolve_key_shortcut("ص", Some("ص"), ctrl, false, 0, 3, 2),
            Some(KeyCommand::Action(Action::CloseTab))
        );
        assert_eq!(
            resolve_key_shortcut("ظ", Some("ظ"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Undo))
        );
        assert_eq!(
            resolve_key_shortcut("ظ", Some("ظ"), ctrl_shift, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Redo))
        );
        assert_eq!(
            resolve_key_shortcut("ك", Some("ك"), ctrl_shift, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Redo))
        );
        assert_eq!(
            resolve_key_shortcut("غ", Some("غ"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Redo))
        );
        assert_eq!(
            resolve_key_shortcut("ز", Some("ز"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::CopySelection)
        );
        assert_eq!(
            resolve_key_shortcut("ط", Some("ط"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::CutSelection)
        );
        assert_eq!(
            resolve_key_shortcut("ر", Some("ر"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::PasteClipboard)
        );
        assert_eq!(
            resolve_key_shortcut("ی", Some("ی"), ctrl, true, 0, 3, 2),
            Some(KeyCommand::DuplicateSelection)
        );
        // When a TextBox or modal input is focused (`editor_focused == false`),
        // canvas clipboard & duplicate shortcuts must not hijack text editing.
        for key in ["c", "x", "v", "d", "ز", "ط", "ر", "ی"] {
            assert_eq!(
                resolve_key_shortcut(key, Some(key), ctrl, false, 0, 3, 2),
                None
            );
        }
        // Shift+Ctrl+C/X/V/D do not fire canvas clipboard/duplicate shortcuts.
        for key in ["c", "x", "v", "d"] {
            assert_eq!(
                resolve_key_shortcut(key, Some(key), ctrl_shift, true, 0, 3, 2),
                None
            );
        }
        assert_eq!(
            resolve_key_shortcut("ج", Some("ج"), alt, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: true })
        );
        assert_eq!(
            resolve_key_shortcut("چ", Some("چ"), alt, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: false })
        );
        assert_eq!(
            resolve_key_shortcut("[", Some("ج"), alt, false, 0, 3, 2),
            Some(KeyCommand::CycleTab { backward: true })
        );

        // AltGr (Ctrl+Alt) never triggers shortcuts on Persian characters.
        for ch in ["ص", "ب", "خ", "ظ", "ج", "چ", "۰", "[", "]"] {
            assert_eq!(
                resolve_key_shortcut(ch, Some(ch), altgr, true, 0, 3, 2),
                None
            );
            assert_eq!(
                resolve_key_shortcut(ch, Some(ch), altgr, false, 0, 3, 2),
                None
            );
        }
    }

    #[test]
    fn bidi_isolate_wraps_once_and_preserves_empty() {
        assert_eq!(super::bidi_isolate(""), "");
        let wrapped = super::bidi_isolate("فصل 1.pdf");
        assert_eq!(wrapped, "\u{2068}فصل 1.pdf\u{2069}");
        assert_eq!(super::bidi_isolate(&wrapped), wrapped);
    }

    #[test]
    fn text_boxes_are_interactive_only_in_editable_text_mode_without_overlays() {
        use super::{should_text_box_be_interactive, should_text_boxes_be_interactive};

        assert!(should_text_boxes_be_interactive(false, Tool::Text, false));
        assert!(should_text_box_be_interactive(
            false,
            Tool::Text,
            false,
            false
        ));
        assert!(!should_text_box_be_interactive(
            false,
            Tool::Text,
            false,
            true
        ));
        assert!(!should_text_boxes_be_interactive(true, Tool::Text, false));
        assert!(!should_text_boxes_be_interactive(false, Tool::Text, true));
        for tool in [
            Tool::Hand,
            Tool::Select,
            Tool::Pen,
            Tool::Highlighter,
            Tool::Eraser,
        ] {
            assert!(
                !should_text_boxes_be_interactive(false, tool, false),
                "{tool:?} must keep annotation TextBox non-interactive"
            );
            assert!(!should_text_boxes_be_interactive(false, tool, true));
        }
    }

    #[test]
    fn spacebar_dismisses_all_open_menus_consistently_in_both_modes() {
        use super::{OverlayMenuFlags, resolve_spacebar_down};
        use crate::input::SpacebarBehavior;

        // TogglePan dismisses panel, view_menu, tab_dropdown, tab_menu, annotation_menu, and fullscreen_menu together.
        let mut menus = OverlayMenuFlags {
            panel: true,
            view_menu: true,
            tab_dropdown: true,
            tab_menu: true,
            annotation_menu: true,
            fullscreen_menu: true,
        };
        let out = resolve_spacebar_down(
            SpacebarBehavior::TogglePan,
            Tool::Pen,
            Some(Tool::Pen),
            false,
            false,
            &mut menus,
        );
        assert_eq!(menus, OverlayMenuFlags::default());
        assert!(out.dismissed_menus);
        assert!(out.changed);
        assert_eq!(out.tool, Tool::Hand);
        assert_eq!(out.prev_non_hand, Some(Tool::Pen));

        // HoldHand switches from Pen to Hand AND dismisses all menus.
        let mut menus = OverlayMenuFlags {
            panel: false,
            view_menu: true,
            tab_dropdown: true,
            tab_menu: false,
            annotation_menu: true,
            fullscreen_menu: true,
        };
        let out = resolve_spacebar_down(
            SpacebarBehavior::HoldHand,
            Tool::Pen,
            None,
            false,
            false,
            &mut menus,
        );
        assert_eq!(menus, OverlayMenuFlags::default());
        assert!(out.dismissed_menus);
        assert!(out.changed);
        assert!(out.space_hold_active);
        assert_eq!(out.tool, Tool::Hand);

        // HoldHand when ALREADY on Hand still dismisses open menus consistently.
        let mut menus = OverlayMenuFlags {
            panel: false,
            view_menu: true,
            tab_dropdown: false,
            tab_menu: true,
            annotation_menu: true,
            fullscreen_menu: false,
        };
        let out = resolve_spacebar_down(
            SpacebarBehavior::HoldHand,
            Tool::Hand,
            Some(Tool::Pen),
            false,
            false,
            &mut menus,
        );
        assert_eq!(menus, OverlayMenuFlags::default());
        assert!(out.dismissed_menus);
        assert!(out.changed);
        assert!(!out.space_hold_active);
        assert_eq!(out.tool, Tool::Hand);
    }

    #[test]
    fn palm_rejection_sync_on_startup_load_and_ui_toggle_updates_input_pipeline() {
        use super::{apply_input_settings, sync_input_settings, toggle_palm_rejection};
        use crate::ink::GlobalInputSettings;
        use crate::input;

        struct RestoreGlobalInput;
        impl Drop for RestoreGlobalInput {
            fn drop(&mut self) {
                input::set_palm_rejection_enabled(true);
                input::clear_contact();
            }
        }
        let _guard = RestoreGlobalInput;

        // 1) Startup default sync enables native palm rejection.
        let mut settings = GlobalInputSettings::default();
        sync_input_settings(&settings);
        assert!(settings.palm_rejection_enabled);
        assert!(input::is_palm_rejection_enabled());

        // 2) Loading a configuration with palm rejection disabled immediately
        //    switches the native input layer off.
        apply_input_settings(
            &mut settings,
            GlobalInputSettings {
                palm_rejection_enabled: false,
                ..GlobalInputSettings::default()
            },
        );
        assert!(!settings.palm_rejection_enabled);
        assert!(!input::is_palm_rejection_enabled());
        assert!(!input::is_palm_rejected());

        // 3) UI toggle turns palm rejection back ON and then OFF in lockstep.
        assert!(toggle_palm_rejection(&mut settings));
        assert!(settings.palm_rejection_enabled);
        assert!(input::is_palm_rejection_enabled());

        // On Linux, drive the real global ContactTracker to prove toggling OFF
        // immediately clears latched palm rejection and allows subsequent touch,
        // while toggling ON restores rejection in the live input path.
        #[cfg(target_os = "linux")]
        {
            use crate::input::{ContactPhase, PointerSource, StylusSample};

            // Stylus hovers, palm touch #50 lands -> rejected while ON.
            input::with_tracker_mut(|tracker, now| {
                tracker.reset_all();
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::StylusPen,
                        phase: ContactPhase::Hover,
                        pressure: None,
                        tilt: None,
                    },
                    1,
                    now,
                );
                let rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase: ContactPhase::Down,
                        pressure: None,
                        tilt: None,
                    },
                    50,
                    now + 5.0,
                );
                assert!(rejected);
            });
            assert!(input::is_palm_rejected());

            // UI toggle OFF -> immediately clears active palm guard and stops rejecting touch.
            assert!(!toggle_palm_rejection(&mut settings));
            assert!(!input::is_palm_rejection_enabled());
            assert!(!input::is_palm_rejected());
            input::with_tracker_mut(|tracker, now| {
                let rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase: ContactPhase::Down,
                        pressure: None,
                        tilt: None,
                    },
                    51,
                    now + 10.0,
                );
                assert!(!rejected);
            });
            assert!(!input::is_palm_rejected());

            // UI toggle back ON -> fresh palm touch during stylus hover is rejected again.
            assert!(toggle_palm_rejection(&mut settings));
            assert!(input::is_palm_rejection_enabled());
            input::with_tracker_mut(|tracker, now| {
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::StylusPen,
                        phase: ContactPhase::Hover,
                        pressure: None,
                        tilt: None,
                    },
                    1,
                    now + 12.0,
                );
                let rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase: ContactPhase::Down,
                        pressure: None,
                        tilt: None,
                    },
                    52,
                    now + 15.0,
                );
                assert!(rejected);
            });
            assert!(input::is_palm_rejected());

            // Loading settings with palm rejection OFF clears active rejection immediately.
            apply_input_settings(
                &mut settings,
                GlobalInputSettings {
                    palm_rejection_enabled: false,
                    ..GlobalInputSettings::default()
                },
            );
            assert!(!input::is_palm_rejection_enabled());
            assert!(!input::is_palm_rejected());
        }

        // Non-Linux fallback assertion for UI toggle OFF.
        #[cfg(not(target_os = "linux"))]
        {
            assert!(!toggle_palm_rejection(&mut settings));
            assert!(!settings.palm_rejection_enabled);
            assert!(!input::is_palm_rejection_enabled());
        }
    }

    #[test]
    fn dynamic_shortcuts_resolve_reordered_toolbar_and_custom_slots() {
        let mut mgr = ToolbarProfileManager::default();
        let mut red_pen = PenSlotPreset::from_ink(&InkSettings::default());
        red_pen.color = 0xef4444;
        red_pen.width = 6.0;
        let slot_id = mgr
            .add_custom_slot(Tool::Pen, "Red Ink".into(), SlotPreset::Pen(red_pen))
            .id;

        // Move custom slot right before `pen` so visible order is:
        // [hand (1), select (2), slot_1 (3), pen (4), highlighter (5), eraser (6), text (7)]
        assert!(mgr.apply_group_move(&slot_id, "pen", GroupMoveAction::Before, false));
        let visible = mgr.active().visible_supported_flat_ids();
        assert_eq!(visible[2], slot_id);
        assert_eq!(visible[3], "pen");

        let mut bindings = ShortcutBindings::default();
        // Default positional key "3" activates custom slot, "4" activates built-in pen
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "3",
                None,
                Modifiers::default(),
                true,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            Some(KeyCommand::Action(Action::ActivateToolbarSlot(
                slot_id.clone()
            )))
        );
        // Persian digit "۳" maps to "3" -> custom slot!
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "۳",
                None,
                Modifiers::default(),
                true,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            Some(KeyCommand::Action(Action::ActivateToolbarSlot(
                slot_id.clone()
            )))
        );
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "4",
                None,
                Modifiers::default(),
                true,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            Some(KeyCommand::Action(Action::Tool(Tool::Pen)))
        );

        // Rebind Tool3 to "p": dynamic binding overrides built-in letter 'p' fallback!
        assert_eq!(bindings.set(ShortcutAction::Tool3, "p"), Ok(()));
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "p",
                None,
                Modifiers::default(),
                true,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            Some(KeyCommand::Action(Action::ActivateToolbarSlot(
                slot_id.clone()
            )))
        );
        // Persian 'ح' maps to 'p' -> activates Tool3 custom slot!
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "ح",
                None,
                Modifiers::default(),
                true,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            Some(KeyCommand::Action(Action::ActivateToolbarSlot(
                slot_id.clone()
            )))
        );

        // Unfocused editor (typing in text field) must NEVER fire plain tool shortcuts
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "p",
                Some("p"),
                Modifiers::default(),
                false,
                0,
                3,
                1,
                &bindings,
                &visible,
            ),
            None
        );

        // AltGr (Ctrl+Alt) must NEVER trigger shortcuts
        let altgr = Modifiers {
            control: true,
            alt: true,
            ..Modifiers::default()
        };
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "3", None, altgr, true, 0, 3, 1, &bindings, &visible
            ),
            None
        );

        // Conflict check rejects binding Tool4 to already-bound "p"
        assert_eq!(
            bindings.set(ShortcutAction::Tool4, "p"),
            Err(ShortcutAction::Tool3)
        );
    }

    #[test]
    fn custom_slot_ink_isolation_and_read_only_guard() {
        let builtin = InkSettings {
            pen_color: 0x000000,
            pen_width: 2.0,
            ..Default::default()
        };

        let mut red_preset = PenSlotPreset::from_ink(&builtin);
        red_preset.color = 0xef4444;
        red_preset.width = 8.0;
        red_preset.opacity = 0.65;

        let mut mgr = ToolbarProfileManager::default();
        let slot_id = mgr
            .add_custom_slot(
                Tool::Pen,
                "Bold Red".into(),
                SlotPreset::Pen(red_preset.clone()),
            )
            .id;
        let applied = mgr
            .active()
            .slot(&slot_id)
            .unwrap()
            .preset
            .apply_to_ink(&builtin);
        assert_eq!(applied.pen_color, 0xef4444);
        assert_eq!(applied.pen_width, 8.0);
        assert!((applied.pen_opacity - 0.65).abs() < 1e-5);
        // Built-in pen settings remain completely untouched
        assert_eq!(builtin.pen_color, 0x000000);
        assert_eq!(builtin.pen_width, 2.0);

        // Read-only guard always sanitizes editing tools back to Hand
        assert_eq!(Tool::Pen.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Highlighter.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Eraser.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Lasso.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Hand.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Select.sanitize_for_read_only(true), Tool::Select);
        assert!(!Tool::Lasso.is_read_only_allowed());
        assert!(Tool::Lasso.is_selection_tool());
        assert!(Tool::Select.is_selection_tool());
        assert!(!super::should_text_boxes_be_interactive(
            false,
            Tool::Lasso,
            false
        ));
    }

    #[test]
    fn lasso_and_text_select_shortcuts_and_spacebar_roundtrip_match_main() {
        use super::{
            OverlayMenuFlags, resolve_spacebar_down_mode, resolve_spacebar_toggle_pan_mode,
        };
        use crate::input::SpacebarBehavior;

        let plain = mods(false, false, false, false);
        let altgr = mods(true, true, false, false);

        // Q (and Persian ض / Cyrillic й) activates Lasso when editor is focused.
        for key in ["q", "ض", "й"] {
            assert_eq!(
                resolve_key_shortcut(key, Some(key), plain, true, 0, 3, 1),
                Some(KeyCommand::Action(Action::Tool(Tool::Lasso)))
            );
            assert_eq!(
                resolve_key_shortcut(key, Some(key), plain, false, 0, 3, 1),
                None
            );
            assert_eq!(
                resolve_key_shortcut(key, Some(key), altgr, true, 0, 3, 1),
                None
            );
        }

        // Detached Lasso and Text Select resolve through dynamic positional toolbar slots.
        let mut mgr = ToolbarProfileManager::default();
        assert!(mgr.apply_group_move("lasso", "pen", GroupMoveAction::Before, true));
        assert!(mgr.apply_group_move("text-select", "lasso", GroupMoveAction::After, true));
        let visible = mgr.active().visible_supported_flat_ids();
        assert_eq!(visible[2], "lasso");
        assert_eq!(visible[3], "text-select");

        let bindings = ShortcutBindings::default();
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "3", None, plain, true, 0, 3, 1, &bindings, &visible
            ),
            Some(KeyCommand::Action(Action::Tool(Tool::Lasso)))
        );
        assert_eq!(
            resolve_key_shortcut_with_bindings(
                "4", None, plain, true, 0, 3, 1, &bindings, &visible
            ),
            Some(KeyCommand::Action(Action::TextSelect))
        );

        // Spacebar TogglePan preserves Text Select across Hand roundtrip (even in read-only!).
        let (t1, p1, to1, pto1) =
            resolve_spacebar_toggle_pan_mode(Tool::Select, true, None, false, true);
        assert_eq!(
            (t1, p1, to1, pto1),
            (Tool::Hand, Some(Tool::Select), false, true)
        );
        let (t2, p2, to2, pto2) = resolve_spacebar_toggle_pan_mode(t1, to1, p1, pto1, true);
        assert_eq!(
            (t2, p2, to2, pto2),
            (Tool::Select, Some(Tool::Select), true, true)
        );

        // Spacebar HoldHand preserves Lasso on writable tabs and sanitizes on read-only tabs.
        let mut menus = OverlayMenuFlags {
            view_menu: true,
            ..Default::default()
        };
        let hold = resolve_spacebar_down_mode(
            SpacebarBehavior::HoldHand,
            Tool::Select,
            true,
            None,
            false,
            false,
            false,
            &mut menus,
        );
        assert!(hold.dismissed_menus);
        assert!(hold.space_hold_active);
        assert_eq!(hold.tool, Tool::Hand);
        assert!(!hold.text_only_selection);
        assert_eq!(hold.prev_non_hand, Some(Tool::Select));
        assert!(hold.prev_non_hand_text_only);

        // Read-only TogglePan never restores Lasso; falls back to regular Select.
        let (rt, _, rto, _) =
            resolve_spacebar_toggle_pan_mode(Tool::Hand, false, Some(Tool::Lasso), false, true);
        assert_eq!(rt, Tool::Select);
        assert!(!rto);
    }

    #[test]
    fn studio_color_picker_commits_to_exact_active_preset_without_cross_leak() {
        use super::{HighlighterSlotPreset, commit_preset_color_to_targets};

        let mut profiles = ToolbarProfileManager::default();
        let mut builtin = InkSettings {
            pen_color: 0x111111,
            highlighter_color: 0xfef08a,
            ..InkSettings::default()
        };

        let pen_slot = profiles.add_custom_slot(
            Tool::Pen,
            "Red Pen".into(),
            SlotPreset::Pen(PenSlotPreset {
                color: 0xef4444,
                ..PenSlotPreset::from_ink(&builtin)
            }),
        );
        let hl_slot = profiles.add_custom_slot(
            Tool::Highlighter,
            "Pink HL".into(),
            SlotPreset::Highlighter(HighlighterSlotPreset {
                color: 0xf472b6,
                ..HighlighterSlotPreset::from_ink(&builtin)
            }),
        );

        // 1. Custom pen slot active: updates ONLY pen_slot + active_ink, leaves builtin & hl_slot untouched.
        let mut active_ink = pen_slot.preset.apply_to_ink(&builtin);
        commit_preset_color_to_targets(
            &mut profiles,
            &mut builtin,
            &mut active_ink,
            Some(&pen_slot.id),
            Tool::Pen,
            Some(&pen_slot.id),
            0x22c55e,
        );
        assert_eq!(active_ink.pen_color, 0x22c55e);
        assert_eq!(builtin.pen_color, 0x111111);
        assert_eq!(
            profiles
                .active()
                .slot(&pen_slot.id)
                .unwrap()
                .primary_color(),
            Some(0x22c55e)
        );
        assert_eq!(
            profiles.active().slot(&hl_slot.id).unwrap().primary_color(),
            Some(0xf472b6)
        );

        // 2. Built-in highlighter active: updates ONLY builtin + active_ink, leaves custom slots untouched.
        let mut active_hl = builtin.clone();
        commit_preset_color_to_targets(
            &mut profiles,
            &mut builtin,
            &mut active_hl,
            None,
            Tool::Highlighter,
            None,
            0x7dd3fc,
        );
        assert_eq!(active_hl.highlighter_color, 0x7dd3fc);
        assert_eq!(builtin.highlighter_color, 0x7dd3fc);
        assert_eq!(
            profiles.active().slot(&hl_slot.id).unwrap().primary_color(),
            Some(0xf472b6)
        );
        assert_eq!(
            profiles
                .active()
                .slot(&pen_slot.id)
                .unwrap()
                .primary_color(),
            Some(0x22c55e)
        );
    }

    fn make_test_pen_edit(
        page: usize,
        width: f32,
        color: u32,
        opacity: f32,
        y: f32,
    ) -> crate::document::Edit {
        crate::document::Edit::Ink(crate::ink::Stroke::from_parts(
            page,
            crate::ink::StrokeKind::Pen(crate::ink::PenMode::Basic),
            width,
            color,
            opacity,
            false,
            crate::input::PressureCurve::Linear,
            crate::input::PressureStrength::Balanced,
            crate::ink::SmoothingPreset::Medium,
            vec![
                crate::ink::StrokePoint::new(20.0, y, 0.5),
                crate::ink::StrokePoint::new(100.0, y, 0.5),
            ],
        ))
    }

    #[test]
    fn properties_draft_guards_canvas_click_shift_click_b_slider_preview_tab_switch_and_escape() {
        use super::objects::{
            ObjectSelection, commit_selection_style_preview_state,
            update_selection_opacity_preview_state, update_selection_width_preview_state,
        };
        use super::{
            PropertiesDraftCommitOutcome, PropertiesDraftSet, PropertiesFieldKind,
            capture_properties_draft_target, commit_properties_draft_state,
        };
        use crate::document::History;

        let mut h = History::default();
        h.push(make_test_pen_edit(0, 3.0, 0x111111, 1.0, 20.0)); // Object A (index 0)
        h.push(make_test_pen_edit(0, 6.0, 0x3b82f6, 0.8, 80.0)); // Object B (index 1)
        let tab1_uid = 101;
        let tab2_uid = 202;
        let no_gesture = None;

        // 1. Clicking empty canvas: flush commits width draft to A BEFORE deselect;
        //    queued on_blur after deselect is a strict no-op (draft not lost).
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let mut drafts = PropertiesDraftSet::default();
        let target_a = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "12".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                false,
                None,
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].stroke_width().unwrap() - 12.0).abs() < 1e-4);
        assert!((h.edits[1].stroke_width().unwrap() - 6.0).abs() < 1e-4);
        // Canvas click clears selection; queued on_blur fires later -> strict no-op.
        sel = None;
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );

        // 2. Shift+click B: flush commits opacity draft to original [A] BEFORE adding B;
        //    queued on_blur fires after selection becomes [A, B] -> strict no-op; B untouched.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let target_a = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Opacity, "2%".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Opacity,
                false,
                None,
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].opacity().unwrap() - 0.02).abs() < 1e-4);
        assert!((h.edits[1].opacity().unwrap() - 0.80).abs() < 1e-4);
        // Shift+click adds B -> [0, 1]; queued on_blur is a strict no-op.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Opacity,
                true,
                Some(1),
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert!((h.edits[1].opacity().unwrap() - 0.80).abs() < 1e-4);

        // 2b. Even if an unflushed stale on_blur targets [A] after selection mutated to [A, B]
        //     or [B], it MUST be a strict no-op and never commit to B.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let target_a_only = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "99".into(), target_a_only);
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]);
        let rev_before = h.revision;
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_before);
        assert!((h.edits[0].stroke_width().unwrap() - 12.0).abs() < 1e-4);
        assert!((h.edits[1].stroke_width().unwrap() - 6.0).abs() < 1e-4);

        // 3. Clicking/dragging a slider:
        //    (a) Edit width draft to "120", then start opacity slider preview (0.5):
        //        flush commits width=120 BEFORE opacity preview starts, then queued on_blur
        //        is a strict no-op and NEVER overwrites or clears the active slider preview.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let target_a = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "120".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                false,
                None,
                1,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        let mut preview = None;
        assert!(update_selection_opacity_preview_state(
            &mut preview,
            &sel,
            &no_gesture,
            &h,
            tab1_uid,
            false,
            0.50,
        ));
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                1,
                preview.is_some(),
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(preview.as_ref().and_then(|p| p.opacity), Some(0.50));
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut sel,
            &no_gesture,
            &mut h,
            tab1_uid,
            false,
        ));
        assert!((h.edits[0].stroke_width().unwrap() - 120.0).abs() < 1e-4);
        assert!((h.edits[0].opacity().unwrap() - 0.50).abs() < 1e-4);

        //    (b) Even an unflushed queued on_blur arriving while a new width slider preview
        //        is active MUST be a strict no-op and NEVER overwrite the slider preview!
        let target_a = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "8".into(), target_a);
        assert!(update_selection_width_preview_state(
            &mut preview,
            &sel,
            &no_gesture,
            &h,
            tab1_uid,
            false,
            25.0,
        ));
        let rev_during_preview = h.revision;
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                1,
                preview.is_some(),
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_during_preview);
        assert_eq!(preview.as_ref().and_then(|p| p.width), Some(25.0));
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut sel,
            &no_gesture,
            &mut h,
            tab1_uid,
            false,
        ));
        assert!((h.edits[0].stroke_width().unwrap() - 25.0).abs() < 1e-4);
        drafts.clear_all();

        // 4. Tab switch / close: unflushed blur arriving on Tab 2 (different tab_uid) is a no-op,
        //    and stale anim_gen (closed & reopened inspector) is also a no-op.
        let target_tab1 = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "40".into(), target_tab1);
        let rev_before_tab = h.revision;
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                1,
                false,
                false,
                tab2_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_before_tab);

        let target_tab1 = capture_properties_draft_target(tab1_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "40".into(), target_tab1);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(1),
                2, // inspector reopened -> anim_gen incremented
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_before_tab);

        // 5. Escape cancels draft -> queued on_blur is a strict no-op, zero history mutation.
        drafts.cancel(PropertiesFieldKind::Width);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                true,
                Some(2),
                2,
                false,
                false,
                tab1_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_before_tab);
    }

    #[test]
    fn properties_inspector_direct_hex_editing_commits_valid_reverts_invalid_and_preserves_ranges()
    {
        use super::objects::ObjectSelection;
        use super::{
            PropertiesDraftCommitOutcome, PropertiesDraftSet, PropertiesFieldKind,
            capture_properties_draft_target, commit_properties_draft_state,
        };
        use crate::document::History;

        let mut h = History::default();
        h.push(make_test_pen_edit(0, 3.0, 0x111111, 1.0, 20.0)); // A
        h.push(make_test_pen_edit(0, 6.0, 0x3b82f6, 0.8, 80.0)); // B
        let tab_uid = 7;
        let no_gesture = None;
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let mut drafts = PropertiesDraftSet::default();

        // Valid shorthand hex (`#f0a` -> `0xff00aa`) commits to A only in 1 undo step.
        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::ColorHex, " #f0a ".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::ColorHex,
                false,
                None,
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert_eq!(h.edits[0].accent_color() & 0x00FF_FFFF, 0xff00aa);
        assert_eq!(h.edits[1].accent_color() & 0x00FF_FFFF, 0x3b82f6);

        // Invalid hex returns RevertedInvalid without mutating history.
        let rev_before = h.revision;
        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::ColorHex, "#zzzz".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::ColorHex,
                true,
                Some(1),
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::RevertedInvalid
        );
        assert_eq!(h.revision, rev_before);
        assert_eq!(h.edits[0].accent_color() & 0x00FF_FFFF, 0xff00aa);

        // Escape cancels pending hex draft -> queued on_blur is a no-op.
        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::ColorHex, "#22c55e".into(), target_a);
        drafts.cancel(PropertiesFieldKind::ColorHex);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::ColorHex,
                true,
                Some(1),
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.edits[0].accent_color() & 0x00FF_FFFF, 0xff00aa);

        // Stale hex blur after Shift+click B does NOT color B.
        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::ColorHex, "22c55e".into(), target_a);
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::ColorHex,
                true,
                Some(1),
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.edits[1].accent_color() & 0x00FF_FFFF, 0x3b82f6);

        // Numeric range preservation: 0.5..=120 width and 1..=100% opacity still work cleanly.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Width, "0.5".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Width,
                false,
                None,
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].stroke_width().unwrap() - 0.5).abs() < 1e-4);

        let target_a = capture_properties_draft_target(tab_uid, h.revision, &sel);
        drafts.record_edit(PropertiesFieldKind::Opacity, "1".into(), target_a);
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::Opacity,
                false,
                None,
                1,
                false,
                false,
                tab_uid,
                false,
                &mut sel,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].opacity().unwrap() - 0.01).abs() < 1e-4);
    }

    #[test]
    fn color_picker_outside_click_and_persian_paste_shortcuts() {
        use super::{
            ColorPickerOutsideAction, is_paste_keystroke, resolve_color_picker_outside_click,
        };

        // Outside-click: changed valid color commits; unchanged or invalid cancels.
        assert_eq!(
            resolve_color_picker_outside_click(0x111111, 0x22c55e, false),
            ColorPickerOutsideAction::Commit
        );
        assert_eq!(
            resolve_color_picker_outside_click(0x111111, 0x111111, false),
            ColorPickerOutsideAction::Cancel
        );
        assert_eq!(
            resolve_color_picker_outside_click(0xff_111111, 0x00_111111, false),
            ColorPickerOutsideAction::Cancel
        );
        assert_eq!(
            resolve_color_picker_outside_click(0x111111, 0x22c55e, true),
            ColorPickerOutsideAction::Cancel
        );
        assert_eq!(
            resolve_color_picker_outside_click(0x111111, 0x111111, true),
            ColorPickerOutsideAction::Cancel
        );

        // Ctrl+V / Cmd+V works across Latin, Persian (`ر`), Cyrillic (`м`), and Greek (`ω`),
        // while rejecting plain keys, Shift combos, and AltGr (`Ctrl+Alt`).
        let ctrl = mods(true, false, false, false);
        let cmd = mods(false, false, false, true);
        let altgr = mods(true, true, false, false);
        let ctrl_shift = mods(true, false, true, false);
        let plain = mods(false, false, false, false);

        assert!(is_paste_keystroke("v", Some("v"), ctrl));
        assert!(is_paste_keystroke("V", Some("V"), ctrl));
        assert!(is_paste_keystroke("v", Some("v"), cmd));
        assert!(is_paste_keystroke("ر", Some("ر"), ctrl));
        assert!(is_paste_keystroke("", Some("ر"), ctrl));
        assert!(is_paste_keystroke("ر", Some("ر"), cmd));
        assert!(is_paste_keystroke("м", Some("м"), ctrl));
        assert!(is_paste_keystroke("ω", Some("ω"), ctrl));

        assert!(!is_paste_keystroke("v", Some("v"), altgr));
        assert!(!is_paste_keystroke("ر", Some("ر"), altgr));
        assert!(!is_paste_keystroke("v", Some("v"), ctrl_shift));
        assert!(!is_paste_keystroke("ر", Some("ر"), ctrl_shift));
        assert!(!is_paste_keystroke("v", Some("v"), plain));
        assert!(!is_paste_keystroke("ر", Some("ر"), plain));
        assert!(!is_paste_keystroke("c", Some("c"), ctrl));
    }

    #[test]
    fn shape_style_defaults_independent_opacities_highlight_mode_and_per_type_presets() {
        use super::{
            ColorPickerResolvedTarget, ColorPickerTarget, SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY,
            SHAPE_MAX_WIDTH, SHAPE_MIN_OPACITY, SHAPE_MIN_WIDTH, ShapeStyle, ShapeToolPresets,
            Tool,
        };
        use crate::ink::{
            FittedShape, PageRect, SHAPE_DEFAULT_CORNER_RADIUS, SHAPE_MAX_CORNER_RADIUS, Vec2,
        };

        // 1. Default preserves legacy color/width/sides and initializes opacity=1.0 + default ink::ShapeStyle.
        let mut s = ShapeStyle::default();
        assert_eq!(s.color, 0xef4444);
        assert!((s.width - 2.0).abs() < 1e-4);
        assert!((s.opacity - 1.0).abs() < 1e-4);
        assert_eq!(s.sides, 5);
        assert_eq!(s.paint, crate::ink::ShapeStyle::default());

        // 2. Clamping and independent stroke opacity vs fill opacity.
        s.set_width(99.0);
        assert!((s.width - SHAPE_MAX_WIDTH).abs() < 1e-4);
        s.set_width(0.0);
        assert!((s.width - SHAPE_MIN_WIDTH).abs() < 1e-4);
        s.set_width(f32::NAN);
        assert!((s.width - SHAPE_MIN_WIDTH).abs() < 1e-4);

        s.set_opacity(0.6);
        s.set_fill_color(Some(0xff_3b82f6));
        s.set_fill_opacity(0.25);
        assert!((s.opacity - 0.6).abs() < 1e-4);
        assert_eq!(s.paint.fill_color, Some(0x3b82f6));
        assert!((s.paint.fill_opacity - 0.25).abs() < 1e-4);

        s.set_opacity(0.0);
        assert!((s.opacity - SHAPE_MIN_OPACITY).abs() < 1e-4);
        s.set_corner_radius(100.0);
        assert!((s.paint.corner_radius - SHAPE_MAX_CORNER_RADIUS).abs() < 1e-4);
        s.set_corner_radius(-5.0);
        assert!((s.paint.corner_radius - 0.0).abs() < 1e-4);

        // 3. Picking a non-transparent fill color when fill_opacity == 0 restores visible opacity.
        s.set_fill_opacity(0.0);
        s.set_fill_color(Some(0x10b981));
        assert!((s.paint.fill_opacity - 1.0).abs() < 1e-4);

        // 4. Transparent fill + Highlight Mode ON inherits stroke color & sets 0.35 translucent density.
        let mut hl = ShapeStyle::default();
        hl.set_color(0xf59e0b);
        hl.set_fill_color(None);
        hl.toggle_highlight_mode();
        assert!(hl.paint.highlight_mode);
        assert_eq!(hl.paint.fill_color, Some(0xf59e0b));
        assert!((hl.paint.fill_opacity - SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY).abs() < 1e-4);

        // Toggling Highlight Mode OFF keeps fill color & fill opacity intact.
        hl.toggle_highlight_mode();
        assert!(!hl.paint.highlight_mode);
        assert_eq!(hl.paint.fill_color, Some(0xf59e0b));
        assert!((hl.paint.fill_opacity - SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY).abs() < 1e-4);

        // 5. Per-shape-type presets remain isolated and sanitize unsupported attributes.
        let mut presets = ShapeToolPresets::default();
        let mut rect_style = ShapeStyle::default();
        rect_style.set_color(0x3b82f6);
        rect_style.set_opacity(0.8);
        rect_style.set_fill_color(Some(0xfef08a));
        rect_style.set_fill_opacity(0.45);
        rect_style.set_corner_radius(12.0);
        rect_style.set_highlight_mode(true);
        presets.set_for_tool(Tool::Rectangle, rect_style);
        presets.set_for_tool(Tool::Ellipse, rect_style);
        presets.set_for_tool(Tool::Line, rect_style);
        presets.set_for_tool(Tool::Arrow, rect_style);
        let mut freeform_style = ShapeStyle::default();
        freeform_style.set_color(0x10b981);
        freeform_style.set_width(3.5);
        freeform_style.set_fill_color(Some(0x86efac));
        freeform_style.set_fill_opacity(0.4);
        freeform_style.set_corner_radius(8.0);
        presets.set_for_tool(Tool::FreeformShape, freeform_style);

        assert_eq!(presets.for_tool(Tool::Rectangle).paint.corner_radius, 12.0);
        assert!(presets.for_tool(Tool::Rectangle).paint.highlight_mode);
        // FreeformShape keeps its own isolated closed-shape + corner-radius preset.
        let ff = presets.for_tool(Tool::FreeformShape);
        assert_eq!(ff.color, 0x10b981);
        assert!((ff.width - 3.5).abs() < 1e-4);
        assert_eq!(ff.paint.fill_color, Some(0x86efac));
        assert!((ff.paint.fill_opacity - 0.4).abs() < 1e-4);
        assert_eq!(ff.paint.corner_radius, 8.0);
        assert!(!ff.paint.highlight_mode);
        // Polygon default remains untouched by FreeformShape edits.
        assert_eq!(presets.for_tool(Tool::Polygon), ShapeStyle::default());
        // Ellipse drops corner radius, preserves fill & highlight.
        assert_eq!(
            presets.for_tool(Tool::Ellipse).paint.corner_radius,
            SHAPE_DEFAULT_CORNER_RADIUS
        );
        assert!(presets.for_tool(Tool::Ellipse).paint.highlight_mode);
        assert_eq!(
            presets.for_tool(Tool::Ellipse).paint.fill_color,
            Some(0xfef08a)
        );
        // Line & Arrow strip fill, corner radius, and highlight mode while keeping stroke opacity.
        for seg in [Tool::Line, Tool::Arrow] {
            let st = presets.for_tool(seg);
            assert_eq!(st.color, 0x3b82f6);
            assert!((st.opacity - 0.8).abs() < 1e-4);
            assert_eq!(st.paint, crate::ink::ShapeStyle::default());
        }

        // Shape capability checks and ShapeFill target identity.
        assert!(Tool::Rectangle.shape_has_closed_area());
        assert!(Tool::Rectangle.shape_supports_corner_radius());
        assert!(Tool::Polygon.shape_has_closed_area());
        assert!(Tool::Polygon.shape_supports_corner_radius());
        assert!(Tool::FreeformShape.is_shape());
        assert!(Tool::FreeformShape.shape_has_closed_area());
        assert!(Tool::FreeformShape.shape_supports_corner_radius());
        assert!(Tool::FreeformShape.has_tool_panel());
        assert!(!Tool::FreeformShape.is_read_only_allowed());
        assert!(Tool::Ellipse.shape_has_closed_area());
        assert!(!Tool::Ellipse.shape_supports_corner_radius());
        assert!(!Tool::Line.shape_has_closed_area());
        assert!(!Tool::Arrow.shape_has_closed_area());
        assert_ne!(ColorPickerTarget::Shape, ColorPickerTarget::ShapeFill);
        let resolved_fill = ColorPickerResolvedTarget::ShapeFill {
            initial_fill: None,
            initial_fill_opacity_milli: 1000,
        };
        assert_ne!(ColorPickerResolvedTarget::Shape, resolved_fill);

        // sanitized_paint_for_shape matches FittedShape capabilities.
        let line_paint = rect_style.sanitized_paint_for_shape(&FittedShape::Line {
            p0: Vec2::new(0.0, 0.0),
            p1: Vec2::new(10.0, 0.0),
        });
        assert_eq!(line_paint, crate::ink::ShapeStyle::default());
        let rect_paint = rect_style.sanitized_paint_for_shape(&FittedShape::Rectangle {
            box_rect: PageRect {
                x: 0.0,
                y: 0.0,
                width: 40.0,
                height: 20.0,
            },
        });
        assert_eq!(rect_paint.corner_radius, 12.0);
        assert_eq!(rect_paint.fill_color, Some(0xfef08a));
        assert!(rect_paint.highlight_mode);
        assert!(!rect_paint.outline);
    }

    #[test]
    fn shape_outline_stroke_style_highlight_interaction_and_no_invisible_drawings() {
        use super::{SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY, ShapeStyle, ShapeToolPresets, Tool};
        use crate::ink::{FittedShape, PageRect, ShapeStrokeStyle, Vec2};

        // 1. Default is solid + outlined.
        let mut s = ShapeStyle::default();
        assert!(s.paint.outline);
        assert!(s.effective_outline());
        assert_eq!(s.paint.stroke_style, ShapeStrokeStyle::Solid);

        // 2. Turning outline OFF on a transparent shape auto-enables visible fill (no invisible drawing).
        s.set_color(0x3b82f6);
        s.toggle_outline();
        assert!(!s.paint.outline);
        assert!(!s.effective_outline());
        assert_eq!(s.paint.fill_color, Some(0x3b82f6));
        assert!((s.paint.fill_opacity - 1.0).abs() < 1e-4);

        // 3. Clearing fill to transparent while borderless restores outline=true.
        s.set_fill_color(None);
        assert!(s.paint.outline);
        assert!(s.effective_outline());

        // 4. Setting fill_opacity to 0 while borderless restores outline=true.
        s.set_fill_color(Some(0x10b981));
        s.set_outline(false);
        assert!(!s.paint.outline);
        s.set_fill_opacity(0.0);
        assert!(s.paint.outline);

        // 5. Highlight Mode suppresses outline; turning Highlight Mode OFF restores outline=true.
        let mut hl = ShapeStyle::default();
        hl.set_color(0xf59e0b);
        hl.set_stroke_style(ShapeStrokeStyle::Dashed);
        hl.set_highlight_mode(true);
        assert!(hl.paint.highlight_mode);
        assert!(!hl.paint.outline);
        assert!(!hl.effective_outline());
        assert_eq!(hl.paint.fill_color, Some(0xf59e0b));
        assert!((hl.paint.fill_opacity - SHAPE_HIGHLIGHT_DEFAULT_FILL_OPACITY).abs() < 1e-4);

        // Turning Outline ON while in Highlight Mode exits Highlight Mode cleanly.
        hl.toggle_outline();
        assert!(!hl.paint.highlight_mode);
        assert!(hl.paint.outline);
        assert!(hl.effective_outline());
        assert_eq!(hl.paint.stroke_style, ShapeStrokeStyle::Dashed);

        // Re-enabling Highlight Mode and then turning it OFF restores outline=true.
        hl.set_highlight_mode(true);
        assert!(!hl.paint.outline);
        hl.set_highlight_mode(false);
        assert!(hl.paint.outline);
        assert!(!hl.paint.highlight_mode);

        // 6. Line & Arrow presets preserve Dashed/Dotted stroke_style while stripping fill/outline=false/highlight.
        let mut presets = ShapeToolPresets::default();
        let mut fancy = ShapeStyle::default();
        fancy.set_fill_color(Some(0x22c55e));
        fancy.set_outline(false);
        fancy.set_stroke_style(ShapeStrokeStyle::Dotted);
        presets.set_for_tool(Tool::Line, fancy);
        presets.set_for_tool(Tool::Arrow, fancy);
        presets.set_for_tool(Tool::Rectangle, fancy);

        assert!(!presets.for_tool(Tool::Rectangle).paint.outline);
        assert_eq!(
            presets.for_tool(Tool::Rectangle).paint.stroke_style,
            ShapeStrokeStyle::Dotted
        );
        for seg in [Tool::Line, Tool::Arrow] {
            let seg_st = presets.for_tool(seg);
            assert!(seg_st.paint.outline);
            assert_eq!(seg_st.paint.fill_color, None);
            assert!(!seg_st.paint.highlight_mode);
            assert_eq!(seg_st.paint.stroke_style, ShapeStrokeStyle::Dotted);
        }

        // 7. sanitized_paint_for_shape preserves stroke_style on open shapes (Line/Polyline) and guards invisible closed shapes.
        let poly_paint = fancy.sanitized_paint_for_shape(&FittedShape::Polyline {
            points: vec![
                Vec2::new(0.0, 0.0),
                Vec2::new(40.0, 0.0),
                Vec2::new(40.0, 40.0),
            ],
        });
        assert!(poly_paint.outline);
        assert_eq!(poly_paint.stroke_style, ShapeStrokeStyle::Dotted);
        assert_eq!(poly_paint.fill_color, None);

        let mut broken = ShapeStyle::default();
        broken.paint.outline = false;
        broken.paint.fill_color = None;
        let safe_rect = broken.sanitized_paint_for_shape(&FittedShape::Rectangle {
            box_rect: PageRect {
                x: 0.0,
                y: 0.0,
                width: 40.0,
                height: 20.0,
            },
        });
        assert!(
            safe_rect.outline,
            "sanitized_paint_for_shape must never allow an invisible closed shape"
        );
    }

    #[test]
    fn polygon_draw_preservation_policy_keeps_harmless_updates_and_clears_tool_or_doc_changes() {
        use super::{
            FileCommand, Tint, ViewMode, action_preserves_polygon_draw,
            action_refreshes_polygon_preview,
        };
        use crate::ink::ShapeStrokeStyle;

        let preserved = [
            Action::AdjustToolSize(-1.0),
            Action::AdjustToolSize(1.0),
            Action::Panel,
            Action::OpenToolPanel(Tool::Polygon),
            Action::SelectToolbarToolFromBar(Tool::Polygon),
            Action::Tool(Tool::Polygon),
            Action::ShapeColor(0x2563eb),
            Action::ShapeWidth(4.0),
            Action::ShapeOpacity(0.7),
            Action::ShapeFillColor(Some(0xfef08a)),
            Action::ShapeFillOpacity(0.45),
            Action::ShapeCornerRadius(12.0),
            Action::ShapeStrokeStyle(ShapeStrokeStyle::Dashed),
            Action::ShapeStrokeStyle(ShapeStrokeStyle::Dotted),
            Action::ToggleShapeOutline,
            Action::ToggleShapeHighlightMode,
            Action::ToggleShapeSnapAngle15,
            Action::ToggleShapeConnectLines,
            Action::PolygonSides(6.0),
            Action::ToggleRuler,
            Action::CloseRuler,
            Action::RulerCycleUnit,
            Action::RulerRotate90,
            Action::RulerToggle0And90,
            Action::RulerToggleAngleSnap,
            Action::ZoomIn,
            Action::ZoomOut,
            Action::ZoomPercent(150.0),
            Action::Fit,
            Action::FitPage,
            Action::FitHeight,
            Action::ResetView,
            Action::ViewMenu,
            Action::Mode(ViewMode::Single),
            Action::Tint(Tint::SoftDark),
            Action::Theme,
        ];
        for action in &preserved {
            assert!(
                action_preserves_polygon_draw(action, Tool::Polygon, None),
                "expected {action:?} to preserve active polygon on Tool::Polygon"
            );
            assert!(
                !action_preserves_polygon_draw(action, Tool::Pen, None),
                "must not preserve polygon when active tool is not Polygon"
            );
            assert!(
                !action_preserves_polygon_draw(action, Tool::Polygon, Some("slot-1")),
                "must not preserve polygon when a custom slot is active"
            );
        }

        let cleared = [
            Action::Tool(Tool::Pen),
            Action::Tool(Tool::Rectangle),
            Action::Tool(Tool::FreeformShape),
            Action::Tool(Tool::Hand),
            Action::SelectToolbarToolFromBar(Tool::Line),
            Action::OpenToolPanel(Tool::Ellipse),
            Action::TextSelect,
            Action::ActivateToolbarSlot("slot-1".into()),
            Action::SelectToolbarSlotFromBar("slot-1".into()),
            Action::OpenSlotPanel("slot-1".into()),
            Action::Tab(1),
            Action::Open,
            Action::OpenHomeShelf,
            Action::OpenSessionDoc(0),
            Action::CloseTab,
            Action::CloseTabAt(0),
            Action::CloseOtherTabs(0),
            Action::DuplicateReadOnly(0),
            Action::File(FileCommand::Save, 0),
            Action::Undo,
            Action::Redo,
            Action::JumpHistoryStep(0),
            Action::PasteClipboard,
            Action::SwitchToolbarProfile("Minimal".into()),
            Action::ResetToolbarProfileDefaults,
            Action::ToggleCommandPalette,
            Action::ToggleToolLibrary,
            Action::ToggleSettingsModal,
        ];
        for action in &cleared {
            assert!(
                !action_preserves_polygon_draw(action, Tool::Polygon, None),
                "expected {action:?} to clear active polygon"
            );
        }

        for refresh_action in [
            Action::ZoomIn,
            Action::ZoomOut,
            Action::ZoomPercent(125.0),
            Action::Fit,
            Action::FitPage,
            Action::FitHeight,
            Action::ResetView,
            Action::ToggleShapeSnapAngle15,
            Action::ToggleShapeConnectLines,
            Action::ToggleRuler,
            Action::CloseRuler,
            Action::AdjustToolSize(1.0),
            Action::ShapeCornerRadius(10.0),
            Action::ShapeStrokeStyle(ShapeStrokeStyle::Dashed),
            Action::ToggleShapeHighlightMode,
        ] {
            assert!(
                action_refreshes_polygon_preview(&refresh_action),
                "expected {refresh_action:?} to refresh polygon preview"
            );
        }
    }
}
