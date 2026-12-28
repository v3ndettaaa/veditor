mod panels;
mod reading;
mod renderer;
mod tabs;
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
use crate::viewer::ViewMode;
use panels::Password;
use reading::{Search, Selection};
use renderer::{OpenError, Output, Request};
use std::collections::{HashSet, VecDeque};
use tabs::Tab;

use crate::{
    document::{Edit, History},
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
            Cow::Borrowed(include_bytes!("../../assets/Jakarta.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Mono.ttf")),
            Cow::Borrowed(include_bytes!("../../assets/Vazirmatn.ttf")),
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
pub(super) struct OverlayMenuFlags {
    pub panel: bool,
    pub view_menu: bool,
    pub tab_dropdown: bool,
    pub tab_menu: bool,
}

impl OverlayMenuFlags {
    pub(super) fn dismiss_all(&mut self) -> bool {
        let had_any = self.panel || self.view_menu || self.tab_dropdown || self.tab_menu;
        self.panel = false;
        self.view_menu = false;
        self.tab_dropdown = false;
        self.tab_menu = false;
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

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    Open,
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
    ViewMenu,
    Mode(ViewMode),
    Tint(Tint),
    Quality(RenderQuality),
    FitPage,
    FitHeight,
    Flush,
    Search,
    Outline,
    Back,
    Sidebar,
    Theme,
    Tool(Tool),
    Panel,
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
    pub mode: ViewMode,
    pub tint: Tint,
    pub quality: RenderQuality,
    pub view_menu: bool,
    pub dark: bool,
    pub sidebar: bool,
    pub panel: bool,
    pub panel_scroll: ScrollHandle,
    pub title: String,
    pub page: usize,
    pub pages: usize,
    pub zoom: f32,
    pub tool: Tool,
    pub ink: InkSettings,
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

#[derive(Clone, Copy, Debug, PartialEq)]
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

/// Maps Persian QWERTY layout characters (ISIRI-9147 / Windows Persian / Linux `ir`)
/// to their physical Latin shortcut equivalents when a platform emits the localized
/// character in `Keystroke::key` instead of ASCII.
fn normalize_shortcut_key(key: &str) -> &str {
    match key {
        "ص" => "w",
        "ث" => "e",
        "ف" => "t",
        "غ" => "y",
        "خ" => "o",
        "ح" => "p",
        "ج" => "[",
        "چ" => "]",
        "س" => "s",
        "ب" => "f",
        "ا" => "h",
        "ظ" => "z",
        "ز" => "c",
        "پ" | "ئ" => "m",
        "۰" | "٠" => "0",
        "۱" | "١" => "1",
        "۲" | "٢" => "2",
        "۳" | "٣" => "3",
        "۴" | "٤" => "4",
        "۵" | "٥" => "5",
        "۶" | "٦" => "6",
        _ => key,
    }
}

pub(super) fn resolve_key_shortcut(
    key: &str,
    key_char: Option<&str>,
    mods: Modifiers,
    editor_focused: bool,
    current_page: usize,
    page_count: usize,
    tab_count: usize,
) -> Option<KeyCommand> {
    // Windows synthesizes Ctrl+Alt for AltGr (level-3 characters like [, ], {, }, @, ó, |).
    // Never intercept Ctrl+Alt or Win/Super chords so international text entry stays unblocked.
    if (mods.control && mods.alt) || mods.platform {
        return None;
    }

    let key = normalize_shortcut_key(key);
    let ctrl_only = mods.control && !mods.alt;
    let alt_only = mods.alt && !mods.control;
    let plain = !mods.control && !mods.alt;

    if plain && !mods.shift && key == "f11" {
        return Some(KeyCommand::Fullscreen);
    }
    if ctrl_only && !mods.shift && key == "f" {
        return Some(KeyCommand::Action(Action::Search));
    }
    if ctrl_only && !mods.shift && key == "o" {
        return Some(KeyCommand::Action(Action::Open));
    }
    if ctrl_only && !mods.shift && key == "w" {
        return Some(KeyCommand::Action(Action::CloseTab));
    }
    if ctrl_only && key == "tab" {
        if tab_count <= 1 {
            return None;
        }
        return Some(KeyCommand::CycleTab {
            backward: mods.shift,
        });
    }
    if alt_only && !mods.shift && matches!(key, "[" | "]") {
        // When a text field is focused, do not hijack Alt+[ / Alt+] if the layout maps it
        // to a distinct composed character.
        if !editor_focused && key_char.is_some_and(|ch| normalize_shortcut_key(ch) != key) {
            return None;
        }
        if tab_count <= 1 {
            return None;
        }
        return Some(KeyCommand::CycleTab {
            backward: key == "[",
        });
    }

    if !editor_focused {
        return None;
    }

    if ctrl_only && !mods.shift && key == "c" {
        return Some(KeyCommand::CopySelection);
    }
    if alt_only && !mods.shift && key == "left" {
        return Some(KeyCommand::Action(Action::Back));
    }
    if ctrl_only && !mods.shift && key == "z" {
        return Some(KeyCommand::Action(Action::Undo));
    }
    if ctrl_only && ((mods.shift && matches!(key, "z" | "ك" | "ة")) || (!mods.shift && key == "y"))
    {
        return Some(KeyCommand::Action(Action::Redo));
    }
    if ctrl_only && matches!(key, "+" | "=") {
        return Some(KeyCommand::Action(Action::ZoomIn));
    }
    if ctrl_only && !mods.shift && key == "-" {
        return Some(KeyCommand::Action(Action::ZoomOut));
    }
    if (plain || ctrl_only) && !mods.shift && key == "0" {
        return Some(KeyCommand::Action(Action::Fit));
    }

    if !plain || mods.shift {
        return None;
    }

    if key == "space" || key == " " {
        return Some(KeyCommand::SpaceDown);
    }

    let action = match key {
        "h" | "1" => Action::Tool(Tool::Hand),
        "s" | "2" => Action::Tool(Tool::Select),
        "p" | "3" => Action::Tool(Tool::Pen),
        "m" | "4" => Action::Tool(Tool::Highlighter),
        "e" | "5" => Action::Tool(Tool::Eraser),
        "t" | "6" => Action::Tool(Tool::Text),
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
    outline_open: bool,
    collapsed: HashSet<usize>,
    links: HashMap<usize, Vec<Link>>,
    text_pages: HashMap<usize, PageText>,
    selection: Option<Selection>,
    link_press: Option<(Point<Pixels>, Target)>,
    next_id: u64,
    next_tab_uid: u64,
    pan: Option<Point<Pixels>>,
    ink: Ink,
    /// Single cancellable draw-and-hold timer task (dropped on reset/cancel/finish/tab/blur).
    hold_task: Option<Task<()>>,
    hold_task_gen: u64,
    /// Latched effective tool for the in-progress stroke (may be `Tool::Eraser`
    /// during a stylus tail/barrel erase without changing `state.tool`).
    stroke_tool: Option<Tool>,
    eraser_page: Option<usize>,
    eraser_last_pt: Option<Vec2>,
    hover_pos: Option<Point<Pixels>>,
    prev_non_hand_tool: Option<Tool>,
    space_hold_active: bool,
    error: Option<String>,
    confirming: bool,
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
            this.state.dark = dark(w);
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
                mode: ViewMode::Continuous,
                tint: Tint::Normal,
                quality: RenderQuality::default(),
                view_menu: false,
                dark: dark(window),
                sidebar: true,
                panel: false,
                panel_scroll: ScrollHandle::new(),
                title: "No document".into(),
                page: 0,
                pages: 0,
                zoom: 1.,
                tool: Tool::Hand,
                ink: InkSettings::default(),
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
            outline_open: false,
            collapsed: HashSet::new(),
            links: HashMap::new(),
            text_pages: HashMap::new(),
            selection: None,
            link_press: None,
            next_id: 0,
            next_tab_uid: 1,
            pan: None,
            ink: Ink::default(),
            hold_task: None,
            hold_task_gen: 0,
            stroke_tool: None,
            eraser_page: None,
            eraser_last_pt: None,
            hover_pos: None,
            prev_non_hand_tool: None,
            space_hold_active: false,
            error: None,
            confirming: false,
            wanted: vec![],
        };
        editor.open_next(window, cx);
        editor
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
                        if let Some(existing) = self.find_editable_by_path(&path) {
                            if id != 0 && self.source_ref_count(id) == 0 {
                                self.renderer.close(id);
                            }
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
                        self.ask_password(path, window, cx);
                    }
                    Err(OpenError::Failed(e)) => {
                        self.cancel();
                        self.password = None;
                        self.focus.focus(window, cx);
                        self.error = Some(format!("Could not open PDF: {}", bidi_isolate(&e)));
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

    pub(super) fn has_menu_or_modal_overlay(&self) -> bool {
        self.state.panel
            || self.state.view_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.password.is_some()
            || self.confirming
    }

    pub(super) fn has_dismissible_overlay(&self) -> bool {
        self.has_menu_or_modal_overlay() || self.error.is_some()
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
                    this.error = Some(format!("File picker: {e}"));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn act(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(action, Action::DismissTabOverlays) {
            self.state.tab_menu = None;
            self.state.tab_dropdown = false;
            self.cancel();
            if self.password.is_none() && !self.confirming {
                self.focus.focus(window, cx);
            }
            cx.notify();
            return;
        }
        if self.renderer.loading || self.confirming || self.password.is_some() {
            return;
        }
        self.cancel();
        self.focus.focus(window, cx);
        let keeps_tool_panel = matches!(
            action,
            Action::Panel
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
            Action::ViewMenu
                | Action::Mode(_)
                | Action::Tint(_)
                | Action::Quality(_)
                | Action::Fit
                | Action::FitPage
                | Action::FitHeight
                | Action::Flush
        ) {
            self.state.view_menu = false;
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
            Action::Tab(i) => self.switch_to(i, window, cx),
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
            Action::DismissTabOverlays => unreachable!(),
            Action::ViewMenu => self.state.view_menu = !self.state.view_menu,
            Action::Mode(m) => self.tab.view.set_mode(m),
            Action::FitPage => self.tab.view.fit_page(),
            Action::FitHeight => self.tab.view.fit_height(),
            Action::Tint(t) => {
                self.state.tint = t;
                self.renderer.clear(window);
            }
            Action::Quality(quality) => {
                self.render_quality = quality;
                self.state.quality = quality;
                self.renderer.clear(window);
            }
            Action::Flush => self.renderer.clear(window),
            Action::Back => {
                if let Some(view) = self.tab.jumps.pop_back() {
                    self.tab.view = view;
                }
            }
            Action::Search => self.find(window, cx),
            Action::Outline => {
                self.reset_panel();
                self.state.sidebar = true;
                self.outline_open = true;
            }
            Action::Open => self.open_dialog(window, cx),
            Action::Theme => self.state.dark = !self.state.dark,
            Action::Sidebar => {
                self.reset_panel();
                self.state.sidebar = !self.state.sidebar;
            }
            Action::Tool(tool) => {
                if !self.tab.read_only || tool.is_read_only_allowed() {
                    if tool != Tool::Hand {
                        self.prev_non_hand_tool = Some(tool);
                    }
                    self.space_hold_active = false;
                    self.state.tool = tool;
                    self.state.panel_scroll = ScrollHandle::new();
                    self.selection = None;
                }
            }
            Action::Panel => {
                if !self.tab.read_only {
                    if !self.state.tool.is_ink_configurable() {
                        self.state.tool = Tool::Pen;
                        self.prev_non_hand_tool = Some(Tool::Pen);
                        self.state.panel = true;
                        self.state.panel_scroll = ScrollHandle::new();
                    } else {
                        self.state.panel = !self.state.panel;
                        if self.state.panel {
                            self.state.panel_scroll = ScrollHandle::new();
                        }
                    }
                }
            }
            Action::Color(c) => {
                if !self.tab.read_only {
                    self.state.ink.pen_color = c & 0x00FF_FFFF;
                }
            }
            Action::Width(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_width(w);
                }
            }
            Action::PenMode(mode) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_mode(mode);
                }
            }
            Action::PenOpacity(op) => {
                if !self.tab.read_only {
                    self.state.ink.set_pen_opacity(op);
                }
            }
            Action::PenCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.pen_cursor = cursor;
                }
            }
            Action::Smoothing(smoothing) => {
                if !self.tab.read_only {
                    self.state.ink.smoothing = smoothing;
                }
            }
            Action::PressureCurve(curve) => {
                if !self.tab.read_only {
                    self.state.ink.pressure_curve = curve;
                }
            }
            Action::PressureStrength(strength) => {
                if !self.tab.read_only {
                    self.state.ink.pressure_strength = strength;
                }
            }
            Action::ToggleMousePressureSim => {
                if !self.tab.read_only {
                    self.state.ink.mouse_pressure_simulation =
                        !self.state.ink.mouse_pressure_simulation;
                }
            }
            Action::ToggleHoldToShape => {
                if !self.tab.read_only {
                    self.state.ink.hold_to_shape = !self.state.ink.hold_to_shape;
                }
            }
            Action::HighlighterTip(tip) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_tip = tip;
                }
            }
            Action::HighlighterColor(c) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_color = c & 0x00FF_FFFF;
                }
            }
            Action::HighlighterWidth(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_highlighter_width(w);
                }
            }
            Action::HighlighterOpacity(op) => {
                if !self.tab.read_only {
                    self.state.ink.set_highlighter_opacity(op);
                }
            }
            Action::HighlighterBlend(blend) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_blend_mode = blend;
                }
            }
            Action::ToggleHighlighterStraight => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_straight_line =
                        !self.state.ink.highlighter_straight_line;
                }
            }
            Action::ToggleHighlighterPressure => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_pressure_enabled =
                        !self.state.ink.highlighter_pressure_enabled;
                }
            }
            Action::HighlighterCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.highlighter_cursor = cursor;
                }
            }
            Action::EraserMode(mode) => {
                if !self.tab.read_only {
                    self.state.ink.eraser_mode = mode;
                }
            }
            Action::EraserWidth(w) => {
                if !self.tab.read_only {
                    self.state.ink.set_eraser_width(w);
                }
            }
            Action::EraserCursor(cursor) => {
                if !self.tab.read_only {
                    self.state.ink.eraser_cursor = cursor;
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
                        }
                        Tool::Highlighter => {
                            self.state.ink.set_highlighter_width(
                                self.state.ink.highlighter_width + delta * 2.0,
                            );
                        }
                        Tool::Eraser => {
                            self.state
                                .ink
                                .set_eraser_width(self.state.ink.eraser_width + delta * 4.0);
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
        if self.confirming {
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
        if plain && !mods.shift && key == "escape" {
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
            self.reset_panel();
            self.selection = None;
            self.state.view_menu = false;
            self.cancel();
            self.error = None;
            self.state.panel = false;
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if plain && key == "enter" && self.search.is_some() {
            self.step_match(mods.shift);
            cx.notify();
            return;
        }
        let Some(command) = resolve_key_shortcut(
            key,
            event.keystroke.key_char.as_deref(),
            mods,
            self.focus.is_focused(w),
            self.tab.view.current(),
            self.tab.sizes.len(),
            self.tab_count(),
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
                if event.is_held {
                    return;
                }
                let mut menus = OverlayMenuFlags {
                    panel: self.state.panel,
                    view_menu: self.state.view_menu,
                    tab_dropdown: self.state.tab_dropdown,
                    tab_menu: self.state.tab_menu.is_some(),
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
                if !menus.tab_menu {
                    self.state.tab_menu = None;
                }
                if outcome.changed {
                    self.prev_non_hand_tool = outcome.prev_non_hand;
                    self.space_hold_active = outcome.space_hold_active;
                    self.cancel();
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
    use super::{Action, KeyCommand, Tool, resolve_key_shortcut, resolve_spacebar_toggle_pan};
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

        // TogglePan dismisses panel, view_menu, tab_dropdown, and tab_menu together.
        let mut menus = OverlayMenuFlags {
            panel: true,
            view_menu: true,
            tab_dropdown: true,
            tab_menu: true,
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
}
