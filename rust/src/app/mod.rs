mod panels;
mod reading;
mod renderer;
mod tabs;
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
mod viewport;

use crate::{
    document::{Edit, History},
    ink::Ink,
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
    Text,
}

impl Tool {
    pub const fn is_read_only_allowed(self) -> bool {
        matches!(self, Self::Hand | Self::Select)
    }

    pub const fn sanitize_for_read_only(self, read_only: bool) -> Self {
        if read_only && !self.is_read_only_allowed() {
            Self::Hand
        } else {
            self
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
    Color(u32),
    Width(f32),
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
    pub title: String,
    pub page: usize,
    pub pages: usize,
    pub zoom: f32,
    pub tool: Tool,
    pub color: u32,
    pub width: f32,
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
        "۰" | "٠" => "0",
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

    let action = match key {
        "s" => Action::Tool(Tool::Select),
        "p" => Action::Tool(Tool::Pen),
        "t" => Action::Tool(Tool::Text),
        "h" => Action::Tool(Tool::Hand),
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
    error: Option<String>,
    confirming: bool,
    wanted: Vec<Tile>,
}

impl Editor {
    fn new(paths: Vec<PathBuf>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        input::init(window);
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
                title: "No document".into(),
                page: 0,
                pages: 0,
                zoom: 1.,
                tool: Tool::Hand,
                color: 0x4f46e5,
                width: 3.,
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
                        self.state.tab_dropdown = false;
                        self.state.tab_menu = None;
                        self.state.panel = false;
                        self.state.view_menu = false;
                        self.ask_password(path, window, cx);
                    }
                    Err(OpenError::Failed(e)) => {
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
    fn cancel(&mut self) {
        self.pan = None;
        self.link_press = None;
        if let Some(sel) = &mut self.selection {
            sel.dragging = false;
        }
        self.ink.cancel();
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
        if !matches!(action, Action::Panel | Action::Color(_) | Action::Width(_)) {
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
                    self.state.tool = tool;
                    self.selection = None;
                }
            }
            Action::Panel => {
                if !self.tab.read_only {
                    self.state.panel = !self.state.panel;
                    self.state.tool = Tool::Pen;
                }
            }
            Action::Color(c) => {
                if !self.tab.read_only {
                    self.state.color = c;
                }
            }
            Action::Width(w) => {
                if !self.tab.read_only {
                    self.state.width = w;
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
            KeyCommand::Action(action) => self.act(action, w, cx),
        }
    }

    // Only text entities reachable through current commands survive a new edit.
    fn commit(&mut self, edit: Edit) {
        if self.tab.read_only {
            return;
        }
        if self.tab.history.can_redo() {
            self.tab.boxes.retain(|id, _| {
                self.tab
                    .history
                    .edits
                    .iter()
                    .any(|e| matches!(e,Edit::Text{id:other,..} if other==id))
            });
        }
        self.tab.history.push(edit);
    }
}

#[cfg(test)]
mod tests {
    use super::{Action, KeyCommand, Tool, resolve_key_shortcut};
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

        // Plain Alt+[ and Alt+] work on both Windows (key_char=None) and Linux (key_char=Some("[")).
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
        // When a text field is focused and a layout composes a distinct character on Alt+[, do not hijack it.
        assert_eq!(
            resolve_key_shortcut("[", Some("“"), alt, false, 0, 3, 2),
            None
        );

        // Single-key viewer shortcuts do not hijack text entry when unfocused.
        for key in ["0", "p", "t", "s", "h", "c", "z"] {
            assert_eq!(
                resolve_key_shortcut(key, Some(key), plain, false, 0, 3, 2),
                None
            );
        }
        // Alt+0 and Win+W do not trigger shortcuts even when focused.
        assert_eq!(resolve_key_shortcut("0", None, alt, true, 0, 3, 2), None);
        assert_eq!(
            resolve_key_shortcut("w", None, mods(false, false, false, true), true, 0, 3, 2),
            None
        );
        // Ctrl+0 and plain 0 work when editor is focused.
        assert_eq!(
            resolve_key_shortcut("0", None, ctrl, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Fit))
        );
        assert_eq!(
            resolve_key_shortcut("0", Some("0"), plain, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Fit))
        );
        // Ctrl+Shift+Z and Ctrl+Y both redo, Ctrl+Z undoes.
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
        // Alt+Left jumps back when focused.
        assert_eq!(
            resolve_key_shortcut("left", None, alt, true, 0, 3, 2),
            Some(KeyCommand::Action(Action::Back))
        );
    }

    #[test]
    fn read_only_tool_sanitization_blocks_editing_tools() {
        assert!(Tool::Hand.is_read_only_allowed());
        assert!(Tool::Select.is_read_only_allowed());
        assert!(!Tool::Pen.is_read_only_allowed());
        assert!(!Tool::Text.is_read_only_allowed());
        assert_eq!(Tool::Pen.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Text.sanitize_for_read_only(true), Tool::Hand);
        assert_eq!(Tool::Select.sanitize_for_read_only(true), Tool::Select);
        assert_eq!(Tool::Pen.sanitize_for_read_only(false), Tool::Pen);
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

        // When a text field is focused, single-key Persian letters MUST pass through to text entry.
        for ch in ["ح", "ف", "س", "ا", "۰", "ج", "چ", "ظ", "ب"] {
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
        // Linux XKB guess_ascii emits key="[", key_char=Some("ج") on Persian layout.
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
}
