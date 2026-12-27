mod renderer;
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
            cx.new(|cx| Editor::new(path, window, cx))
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
    Pen,
    Text,
}
#[derive(Clone, Copy, Debug)]
pub enum Action {
    Open,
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

pub struct Editor {
    state: State,
    focus: FocusHandle,
    renderer: Renderer,
    view: Viewer,
    sizes: Vec<(f32, f32)>,
    history: History,
    boxes: HashMap<u64, Entity<TextBox>>,
    next_id: u64,
    pan: Option<Point<Pixels>>,
    ink: Ink,
    error: Option<String>,
    confirming: bool,
    wanted: Vec<Tile>,
}

impl Editor {
    fn new(path: Option<PathBuf>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        input::init(window);
        let (mut renderer, stream) = Renderer::start();
        if let Some(path) = path {
            renderer.open(path);
        }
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
                if this.history.edits.is_empty() {
                    true
                } else {
                    this.confirm(None, w, cx);
                    false
                }
            })
            .unwrap_or(true)
        });
        Self {
            state: State {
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
            view: Viewer::new(vec![], 1., 1.),
            sizes: vec![],
            history: History::default(),
            boxes: HashMap::new(),
            next_id: 0,
            pan: None,
            ink: Ink::default(),
            error: None,
            confirming: false,
            wanted: vec![],
        }
    }

    fn receive(&mut self, reply: Reply, window: &mut Window, cx: &mut Context<Self>) {
        match reply {
            Reply::Opened(path, result) => {
                self.renderer.loading = false;
                match result {
                    Ok(sizes) => {
                        self.cancel();
                        self.renderer.clear(window);
                        self.wanted.clear();
                        self.boxes.clear();
                        self.history = History::default();
                        self.error = None;
                        self.state.title = path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned();
                        self.state.pages = sizes.len();
                        self.state.sidebar_scroll = UniformListScrollHandle::new();
                        self.state.panel = false;
                        self.sizes = sizes;
                        let (w, h) = self.dimensions(window);
                        self.view = Viewer::new(self.sizes.clone(), w, h);
                        self.focus.focus(window, cx);
                    }
                    Err(e) => self.error = Some(format!("Could not open PDF: {e}")),
                }
            }
            Reply::Image(tile, result) => {
                self.renderer.pending = false;
                if self.wanted.contains(&tile) && !self.renderer.loading {
                    match result {
                        Ok(image) => self.renderer.put(tile, image, window),
                        Err(error) => {
                            self.renderer.fail(tile);
                            self.error = Some(format!("Page {}: {error}", tile.page + 1));
                        }
                    }
                }
                self.renderer.request(&self.wanted);
            }
        }
        cx.notify();
    }

    fn cancel(&mut self) {
        self.pan = None;
        self.ink.cancel();
    }
    fn confirm(&mut self, path: Option<PathBuf>, window: &mut Window, cx: &mut Context<Self>) {
        if self.confirming || self.renderer.loading {
            return;
        }
        self.cancel();
        self.focus.focus(window, cx);
        if self.history.edits.is_empty() {
            if let Some(path) = path {
                self.renderer.open(path);
                cx.notify();
            }
            return;
        }
        self.confirming = true;
        let answer = window.prompt(
            PromptLevel::Warning,
            "Discard your edits?",
            Some("This prototype keeps ink and text in memory only. Your original PDF stays unchanged."),
            &["Cancel", "Discard"],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let discard = answer.await == Ok(1);
            let _ = this.update_in(cx, |this, w, cx| {
                this.confirming = false;
                if discard {
                    if let Some(path) = path {
                        this.renderer.open(path);
                    } else {
                        w.remove_window();
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn open_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Open PDF".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(result) = paths.await else { return };
            let _ = this.update_in(cx, |this, w, cx| match result {
                Ok(Some(mut files)) => {
                    if let Some(path) = files.pop() {
                        this.confirm(Some(path), w, cx)
                    }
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
        if self.renderer.loading || self.confirming {
            return;
        }
        self.cancel();
        self.focus.focus(window, cx);
        if !matches!(action, Action::Panel | Action::Color(_) | Action::Width(_)) {
            self.state.panel = false;
        }
        match action {
            Action::Open => self.open_dialog(window, cx),
            Action::Theme => self.state.dark = !self.state.dark,
            Action::Sidebar => self.state.sidebar = !self.state.sidebar,
            Action::Tool(tool) => self.state.tool = tool,
            Action::Panel => {
                self.state.panel = !self.state.panel;
                self.state.tool = Tool::Pen;
            }
            Action::Color(c) => self.state.color = c,
            Action::Width(w) => self.state.width = w,
            Action::Undo => self.history.undo(),
            Action::Redo => self.history.redo(),
            Action::ZoomIn | Action::ZoomOut => {
                let (w, h) = self.dimensions(window);
                let factor = if matches!(action, Action::ZoomIn) {
                    1.2
                } else {
                    1. / 1.2
                };
                self.view.zoom_at(self.view.zoom * factor, w / 2., h / 2.);
            }
            Action::Fit => self.view.fit(),
            Action::Page(page) => self.view.jump(page),
        }
        cx.notify();
    }

    fn key(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let mods = event.keystroke.modifiers;
        if key == "escape" {
            self.cancel();
            self.error = None;
            self.state.panel = false;
            self.focus.focus(w, cx);
            cx.notify();
            return;
        }
        if !self.focus.is_focused(w) {
            return;
        }
        let action = match (mods.control, key) {
            (true, "o") => Action::Open,
            (true, "z") if !mods.shift => Action::Undo,
            (true, "z" | "y") => Action::Redo,
            (true, "+" | "=") => Action::ZoomIn,
            (true, "-") => Action::ZoomOut,
            (_, "0") => Action::Fit,
            (false, "p") => Action::Tool(Tool::Pen),
            (false, "t") => Action::Tool(Tool::Text),
            (false, "h") => Action::Tool(Tool::Hand),
            (false, "pageup") => Action::Page(self.view.current().saturating_sub(1)),
            (false, "pagedown") => {
                Action::Page((self.view.current() + 1).min(self.sizes.len().saturating_sub(1)))
            }
            _ => return,
        };
        self.act(action, w, cx);
    }

    // Only text entities reachable through current commands survive a new edit.
    fn commit(&mut self, edit: Edit) {
        if self.history.can_redo() {
            self.boxes.retain(|id, _| {
                self.history
                    .edits
                    .iter()
                    .any(|e| matches!(e,Edit::Text{id:other,..} if other==id))
            });
        }
        self.history.push(edit);
    }
}
