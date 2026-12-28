mod commands;
mod panels;
mod reading;
mod renderer;
mod shortcuts;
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
    ToolbarProfileManager, id_to_supported_tool, is_pinned_tool, is_supported_configurable,
    sanitize_profile_filename, suggest_next_color_for_tool, tool_description, tool_short_label,
    tool_to_id,
};

use crate::{
    document::{Edit, EditCategory, History, HistoryEntry},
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
    Pen,
    Highlighter,
    Eraser,
    Text,
}

impl Tool {
    pub const fn is_read_only_allowed(self) -> bool {
        matches!(self, Self::Hand | Self::Select)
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
    if active_tool != Tool::Hand {
        (Tool::Hand, Some(active_tool))
    } else {
        let candidate = prev_non_hand
            .filter(|&t| t != Tool::Hand)
            .unwrap_or(Tool::Select)
            .sanitize_for_read_only(read_only);
        let restored = if candidate == Tool::Hand {
            Tool::Select
        } else {
            candidate
        };
        (restored, Some(restored))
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
    Viewer,
    Shortcuts,
    About,
}

impl SettingsTab {
    pub const ALL: [Self; 6] = [
        Self::Appearance,
        Self::Toolbar,
        Self::PenInput,
        Self::Viewer,
        Self::Shortcuts,
        Self::About,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Appearance => "Appearance",
            Self::Toolbar => "Toolbar",
            Self::PenInput => "Pen & Input",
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
    OpenTabs,
    Modified,
    ReadOnly,
}

impl ShelfFilter {
    pub const fn title(self) -> &'static str {
        match self {
            Self::Home => "Home",
            Self::OpenTabs => "Open Tabs",
            Self::Modified => "Modified",
            Self::ReadOnly => "Read-Only",
        }
    }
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
    Insert,
}

impl ToolLibraryCategory {
    pub const ALL: [Self; 3] = [Self::All, Self::Freeform, Self::Insert];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Freeform => "Free-form",
            Self::Insert => "Insert",
        }
    }

    pub const fn matches_tool(self, tool: Tool) -> bool {
        match self {
            Self::All => true,
            Self::Freeform => matches!(tool, Tool::Pen | Tool::Highlighter | Tool::Eraser),
            Self::Insert => matches!(tool, Tool::Text),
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct OverlayMenuFlags {
    pub panel: bool,
    pub view_menu: bool,
    pub tab_dropdown: bool,
    pub tab_menu: bool,
    pub fullscreen_menu: bool,
}

impl OverlayMenuFlags {
    pub(super) fn dismiss_all(&mut self) -> bool {
        let had_any = self.panel
            || self.view_menu
            || self.tab_dropdown
            || self.tab_menu
            || self.fullscreen_menu;
        self.panel = false;
        self.view_menu = false;
        self.tab_dropdown = false;
        self.tab_menu = false;
        self.fullscreen_menu = false;
        had_any
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SpacebarOutcome {
    pub tool: Tool,
    pub prev_non_hand: Option<Tool>,
    pub space_hold_active: bool,
    pub dismissed_menus: bool,
    pub changed: bool,
}

/// Pure Spacebar transition for both `HoldHand` and `TogglePan` modes.
/// Always dismisses all open menus (`panel`, `view_menu`, `tab_dropdown`, `tab_menu`)
/// consistently regardless of active tool or spacebar mode.
pub(super) fn resolve_spacebar_down(
    behavior: SpacebarBehavior,
    active_tool: Tool,
    prev_non_hand: Option<Tool>,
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
                    prev_non_hand: Some(active_tool),
                    space_hold_active: true,
                    dismissed_menus,
                    changed: true,
                }
            } else {
                SpacebarOutcome {
                    tool: active_tool,
                    prev_non_hand,
                    space_hold_active,
                    dismissed_menus,
                    changed: dismissed_menus,
                }
            }
        }
        SpacebarBehavior::TogglePan => {
            let (next, prev) = resolve_spacebar_toggle_pan(active_tool, prev_non_hand, read_only);
            SpacebarOutcome {
                tool: next,
                prev_non_hand: prev,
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

pub use renderer::RenderQuality;
pub use tabs::use_tab_dropdown;

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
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
    ToggleGroupMenu(usize),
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
    Panel,
    OpenToolPanel(Tool),
    // Pen configuration (INK-01..INK-05)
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
    pub open_group_menu: Option<usize>,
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
    pub ink: InkSettings,
    pub builtin_ink: InkSettings,
    pub input_settings: GlobalInputSettings,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dirty: bool,
    pub thumbnails: Vec<(usize, Arc<RenderImage>)>,
    pub sidebar_scroll: UniformListScrollHandle,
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
        "p" => Action::Tool(Tool::Pen),
        "m" => Action::Tool(Tool::Highlighter),
        "e" => Action::Tool(Tool::Eraser),
        "t" => Action::Tool(Tool::Text),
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
    state: State,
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
    next_session_seq: u64,
    pan: Option<Point<Pixels>>,
    ink: Ink,
    /// Single cancellable draw-and-hold timer task (dropped on reset/cancel/finish/tab/blur).
    hold_task: Option<Task<()>>,
    hold_task_gen: u64,
    /// Latched effective tool for the in-progress stroke (may be `Tool::Eraser`
    /// during a stylus tail/barrel erase without changing `state.tool`).
    stroke_tool: Option<Tool>,
    tablet_owner: Option<i64>,
    eraser_page: Option<usize>,
    eraser_last_pt: Option<Vec2>,
    hover_pos: Option<Point<Pixels>>,
    prev_non_hand_tool: Option<Tool>,
    space_hold_active: bool,
    system_dark: bool,
    palette_observer: Option<Subscription>,
    shelf_search_observer: Option<Subscription>,
    tool_library_observer: Option<Subscription>,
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
                input::clear_contact();
                this.cancel();
                this.hover_pos = None;
                if this.space_hold_active {
                    this.release_space_hold();
                }
                cx.notify();
            }
        })
        .detach();
        cx.on_blur(&focus, window, |this, _, cx| {
            if this.hold_task.is_some()
                || this.ink.is_active()
                || this.eraser_page.is_some()
                || this.pan.is_some()
            {
                this.cancel();
                cx.notify();
            }
        })
        .detach();
        cx.observe_window_appearance(window, |this, w, cx| {
            this.system_dark = dark(w);
            this.state.dark = this.state.ui.theme_mode.resolve_dark(this.system_dark);
            cx.notify();
        })
        .detach();
        let weak = cx.weak_entity();
        window.on_window_should_close(cx, move |w, cx| {
            weak.update(cx, |this, cx| {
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
            state: State {
                active: 0,
                tab_scroll: ScrollHandle::new(),
                tabs: vec![],
                tab_items: vec![],
                tab_display: TabDisplayMode::Auto,
                tab_dropdown: false,
                tab_menu: None,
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
                ink: InkSettings::default(),
                builtin_ink: InkSettings::default(),
                input_settings,
                can_undo: false,
                can_redo: false,
                dirty: false,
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
            next_id: 0,
            next_tab_uid: 1,
            next_session_seq: 1,
            pan: None,
            ink: Ink::default(),
            hold_task: None,
            hold_task_gen: 0,
            stroke_tool: None,
            tablet_owner: None,
            eraser_page: None,
            eraser_last_pt: None,
            hover_pos: None,
            prev_non_hand_tool: None,
            space_hold_active: false,
            system_dark: sys_dark,
            palette_observer: None,
            shelf_search_observer: None,
            tool_library_observer: None,
            toast_gen: 0,
            toast: None,
            confirm_dialog: None,
            wanted: vec![],
        };
        editor.open_next(window, cx);
        editor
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
            let mut tb = TextBox::field("Filter session PDFs…", false, cx);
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
        self.password.is_some()
            || self.confirm_dialog.is_some()
            || self.state.palette_open
            || self.state.shortcuts_open
            || self.state.settings_open
            || self.state.tool_library_open
            || self.state.slot_editor.is_some()
            || self.state.import_json_open
    }

    pub(super) fn has_menu_or_modal_overlay(&self) -> bool {
        self.state.panel
            || self.state.view_menu
            || self.state.fullscreen_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.state.profiles_menu_open
            || self.state.open_group_menu.is_some()
            || self.has_modal_overlay()
    }

    pub(super) fn has_dismissible_overlay(&self) -> bool {
        self.has_menu_or_modal_overlay() || self.toast.is_some()
    }

    pub(super) fn text_boxes_interactive(&self) -> bool {
        should_text_boxes_be_interactive(
            self.tab.read_only,
            self.state.tool,
            self.has_dismissible_overlay(),
        )
    }

    fn cancel(&mut self) {
        self.clear_hold_timer();
        self.pan = None;
        self.link_press = None;
        self.stroke_tool = None;
        self.tablet_owner = None;
        self.eraser_page = None;
        self.eraser_last_pt = None;
        self.tab.history.cancel_live_erase();
        if let Some(sel) = &mut self.selection {
            sel.dragging = false;
        }
        self.ink.cancel();
    }

    fn release_space_hold(&mut self) {
        if self.space_hold_active {
            self.space_hold_active = false;
            if self.state.tool == Tool::Hand
                && let Some(prev) = self.prev_non_hand_tool
            {
                self.state.tool = prev.sanitize_for_read_only(self.tab.read_only);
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
        if self.tab.read_only && !tool.is_read_only_allowed() {
            return;
        }
        if self.state.active_slot_id.take().is_some() {
            self.state.ink = self.tab.builtin_ink.clone();
        }
        if tool != Tool::Hand {
            self.prev_non_hand_tool = Some(tool);
        }
        self.space_hold_active = false;
        self.state.tool = tool;
        self.state.panel_scroll = ScrollHandle::new();
        self.selection = None;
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
        self.prev_non_hand_tool = Some(tool);
        self.space_hold_active = false;
        self.state.ink = slot.preset.apply_to_ink(&self.tab.builtin_ink);
        self.state.panel_scroll = ScrollHandle::new();
        self.selection = None;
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
            Action::DismissTabOverlays => {
                self.state.tab_menu = None;
                self.state.tab_dropdown = false;
                self.state.fullscreen_menu = false;
                self.state.profiles_menu_open = false;
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                self.state.open_group_menu = None;
                self.cancel();
                if !self.has_modal_overlay() {
                    self.focus.focus(window, cx);
                }
                cx.notify();
                return;
            }
            Action::DismissOverlays => {
                self.state.tab_menu = None;
                self.state.tab_dropdown = false;
                self.state.fullscreen_menu = false;
                self.state.panel = false;
                self.state.view_menu = false;
                self.state.profiles_menu_open = false;
                self.state.profile_form_mode = None;
                self.state.profile_form_field = None;
                self.state.profile_form_error = None;
                self.state.open_group_menu = None;
                self.cancel();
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
        self.cancel();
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
            | Action::DismissToast => unreachable!(),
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
                if already_active && tool.is_ink_configurable() && !self.tab.read_only {
                    self.state.panel = !self.state.panel;
                    if self.state.panel {
                        self.state.panel_scroll = ScrollHandle::new();
                        self.state.panel_anim_gen += 1;
                    }
                } else {
                    self.activate_builtin_tool(tool);
                    let open_now = !self.tab.read_only
                        && tool.is_ink_configurable()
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
                if self.state.toolbar_profiles.hide_tool(&item_id) {
                    let was_active = self.state.active_slot_id.as_deref() == Some(item_id.as_str())
                        || (self.state.active_slot_id.is_none()
                            && tool_to_id(self.state.tool) == item_id);
                    if was_active {
                        self.activate_builtin_tool(Tool::Hand);
                        self.state.panel = false;
                    }
                    self.state.settings_grouping_source = None;
                    self.show_undo_hide_toast("Removed from toolbar");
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
            Action::ToggleGroupMenu(idx) => {
                if self.state.open_group_menu == Some(idx) {
                    self.state.open_group_menu = None;
                } else {
                    self.state.open_group_menu = Some(idx);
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
            Action::OpenToolPanel(tool) => {
                if !self.tab.read_only && tool.is_ink_configurable() {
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
                    if !self.state.tool.is_ink_configurable() {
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
            Action::Undo => {
                if !self.tab.read_only {
                    self.tab.history.undo();
                }
            }
            Action::Redo => {
                if !self.tab.read_only {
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
        }
        cx.notify();
    }

    fn key(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let mods = event.keystroke.modifiers;
        let plain = !mods.control && !mods.alt && !mods.platform;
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
        if plain && !mods.shift && key == "escape" {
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
            self.reset_panel();
            self.selection = None;
            self.state.view_menu = false;
            self.cancel();
            self.toast = None;
            self.state.panel = false;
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
            KeyCommand::CopySelection => self.copy_selection(cx),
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
                    fullscreen_menu: self.state.fullscreen_menu,
                };
                let outcome = resolve_spacebar_down(
                    self.state.input_settings.spacebar_behavior,
                    self.state.tool,
                    self.prev_non_hand_tool,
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
                if outcome.changed {
                    self.prev_non_hand_tool = outcome.prev_non_hand;
                    self.space_hold_active = outcome.space_hold_active;
                    self.cancel();
                    if outcome.tool == Tool::Hand && self.state.active_slot_id.take().is_some() {
                        self.state.ink = self.tab.builtin_ink.clone();
                    }
                    self.state.tool = outcome.tool;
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
        use super::should_text_boxes_be_interactive;

        assert!(should_text_boxes_be_interactive(false, Tool::Text, false));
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

        // TogglePan dismisses panel, view_menu, tab_dropdown, tab_menu, and fullscreen_menu together.
        let mut menus = OverlayMenuFlags {
            panel: true,
            view_menu: true,
            tab_dropdown: true,
            tab_menu: true,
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
        assert_eq!(Tool::Hand.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Select.sanitize_for_read_only(true), Tool::Select);
    }
}
