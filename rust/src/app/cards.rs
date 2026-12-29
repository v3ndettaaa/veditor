use super::*;
use crate::{
    document::{Card, CardKind},
    text::engine::card_raster,
};
use image::{Frame, RgbaImage};

#[derive(Default)]
pub(super) struct Session {
    pub draft: Option<Draft>,
    pub drawing: Option<usize>,
    images: HashMap<usize, (Arc<Card>, Arc<RenderImage>, bool)>,
}
impl Session {
    pub fn begin_frame(&mut self, cx: &mut App) {
        self.images.retain(|_, (_, im, used)| {
            if !std::mem::take(used) {
                cx.drop_image(im.clone(), None);
                false
            } else {
                true
            }
        });
    }
    pub fn image(&mut self, c: &Arc<Card>) -> Arc<RenderImage> {
        let (_, im, used) = self
            .images
            .entry(Arc::as_ptr(c) as usize)
            .or_insert_with(|| {
                let (w, h) = Card::size(Some(c));
                let data = card_raster(c, 2., false).1;
                let frame = Frame::new(
                    RgbaImage::from_raw((w * 2.).round() as u32, (h * 2.).round() as u32, data)
                        .unwrap(),
                );
                (c.clone(), Arc::new(RenderImage::new([frame])), true)
            });
        *used = true;
        im.clone()
    }
}
pub(super) struct Draft {
    uid: u64,
    revision: u64,
    pos: (usize, f32, f32),
    index: Option<usize>,
    card: Card,
    lines: Vec<Entity<TextBox>>,
    extra: Entity<TextBox>,
    error: String,
}
fn field(value: &str, hint: &'static str, cx: &mut Context<Editor>) -> Entity<TextBox> {
    cx.new(|cx| {
        let mut f = TextBox::field(hint, false, cx);
        f.set_value(value, cx);
        f
    })
}
const COLORS: [u32; 7] = [
    0x111827, 0x2563eb, 0x7c3aed, 0xe11d48, 0xea580c, 0x059669, 0xffffff,
];
const STYLES: [&str; 6] = ["Button", "Solid", "Outline", "Pill", "Subtle", "Invisible"];
#[derive(Copy, Clone)]
enum Change {
    Family,
    List,
    Border,
    ClearInk,
    Bold,
    Italic,
    Underline,
    Align,
    Size(f32),
    Width(f32),
    Paper,
    Color,
    Style,
    Save,
    Cancel,
}
impl Editor {
    pub(super) fn add_note_ink(&mut self, index: usize, stroke: crate::ink::Stroke) {
        let Some(mut next) = self.tab.history.edits.get(index).cloned() else {
            return;
        };
        if let Edit::Text {
            card: Some(c),
            x,
            y,
            ..
        } = &mut next
            && let Edit::Ink(local) = Edit::Ink(stroke).translated(-*x, -*y)
        {
            Arc::make_mut(c).ink.push(Arc::new(local));
            self.tab.history.replace_edit(index, next);
            self.prune_unreachable_boxes();
        }
    }
    pub(super) fn card_hit(
        &mut self,
        pos: (usize, f32, f32),
        clicks: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let tool = self.state.tool;
        if matches!(tool, Tool::Pen | Tool::Highlighter) && !self.tab.read_only {
            self.cards.drawing=self.tab.history.edits.iter().rposition(|e|e.contains(pos.0,pos.1,pos.2)&&matches!(e,Edit::Text{card:Some(c),locked:false,..} if matches!(c.kind,CardKind::Note{collapsed:false,..})));
            return false;
        }
        let writing = matches!(tool, Tool::Text | Tool::StickyNote | Tool::Link);
        if !(writing || tool == Tool::Hand || tool == Tool::Select && clicks >= 2) {
            return false;
        }
        let Some((i, edit)) = self
            .tab
            .history
            .edits
            .iter()
            .enumerate()
            .rev()
            .find(|(_, e)| e.contains(pos.0, pos.1, pos.2))
        else {
            return false;
        };
        let Edit::Text {
            card, x, y, locked, ..
        } = edit
        else {
            return false;
        };
        if tool == Tool::Hand {
            if let Some(card) = card
                && matches!(card.kind, CardKind::Note { .. })
                && !*locked
                && !self.tab.read_only
            {
                let mut next = edit.clone();
                if let Edit::Text { card: Some(c), .. } = &mut next
                    && let CardKind::Note { collapsed, .. } = &mut Arc::make_mut(c).kind
                {
                    *collapsed = !*collapsed;
                }
                self.tab.history.replace_edit(i, next);
                cx.notify();
                return true;
            }
            return false;
        }
        if self.tab.read_only {
            return false;
        }
        if *locked {
            self.show_toast("Annotation is locked", ToastKind::Info);
            cx.notify();
            return true;
        }
        let c = card.as_deref().cloned().unwrap_or_else(|| Card {
            body: edit
                .text_id()
                .and_then(|id| self.tab.boxes.get(&id))
                .map(|f| f.read(cx).value().to_owned())
                .unwrap_or_default(),
            ..Card::default()
        });
        self.open_card((pos.0, *x, *y), Some((i, c)), w, cx);
        true
    }
    pub(super) fn open_card(
        &mut self,
        pos: (usize, f32, f32),
        existing: Option<(usize, Card)>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (index, card) = match existing {
            Some((i, c)) => (Some(i), c),
            None => (
                None,
                match self.state.tool {
                    Tool::StickyNote => Card::note(),
                    Tool::Link => Card::link(pos.0),
                    _ => Card::default(),
                },
            ),
        };
        let extra = match &card.kind {
            CardKind::Note { author, .. } => author.clone(),
            CardKind::Link { target, .. } => match target {
                Target::Internal { page, .. } => (page + 1).to_string(),
                Target::External(url) => url.clone(),
            },
            _ => String::new(),
        };
        let lines: Vec<_> = card
            .body
            .split('\n')
            .map(|s| field(s, "Type here…", cx))
            .collect();
        w.prevent_default();
        lines[0].read(cx).focus_handle(cx).focus(w, cx);
        self.cards.draft = Some(Draft {
            uid: self.tab.uid,
            revision: self.tab.history.revision,
            pos,
            index,
            card,
            lines,
            extra: field(&extra, "", cx),
            error: String::new(),
        });
        cx.notify();
    }
    pub(super) fn card_key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let k = e.keystroke.key.as_str();
        let ctrl = e.keystroke.modifiers.control || e.keystroke.modifiers.platform;
        if k == "escape" {
            self.change_card(Change::Cancel, w, cx);
            return;
        }
        if ctrl
            && let Some(action) = match k {
                "enter" => Some(Change::Save),
                "b" => Some(Change::Bold),
                "i" => Some(Change::Italic),
                "u" => Some(Change::Underline),
                _ => None,
            }
        {
            self.change_card(action, w, cx);
            return;
        }
        if !matches!(k, "enter" | "up" | "down" | "backspace" | "v") {
            return;
        }
        let Some(d) = self.cards.draft.as_mut() else {
            return;
        };
        let Some(i) = d
            .lines
            .iter()
            .position(|l| l.read(cx).focus_handle(cx).is_focused(w))
        else {
            return;
        };
        let f = d.lines[i].read(cx);
        let range = f.selection();
        let text = f.value().to_string();
        let (j, offset) = match k {
            "backspace" if i > 0 && range.start == 0 && range.end == 0 => {
                let mut previous = d.lines[i - 1].read(cx).value().to_string();
                let offset = previous.len();
                previous.push_str(&text);
                d.lines[i - 1].update(cx, |l, cx| l.set_value(&previous, cx));
                d.lines.remove(i);
                (i - 1, offset)
            }
            "v" if ctrl => {
                let Some(paste) = cx.read_from_clipboard().and_then(|c| c.text()) else {
                    return;
                };
                if !paste.contains(['\n', '\r']) {
                    return;
                }
                cx.stop_propagation();
                w.prevent_default();
                let paste = paste.replace("\r\n", "\n").replace('\r', "\n");
                let mut split = paste.split('\n');
                let first = format!("{}{}", &text[..range.start], split.next().unwrap());
                let mut rest: Vec<_> = split.map(str::to_string).collect();
                if rest.len() + d.lines.len() > 100 {
                    d.error = "Paste up to 100 paragraphs.".into();
                    cx.notify();
                    return;
                }
                let last = rest.last_mut().unwrap();
                let offset = last.len();
                last.push_str(&text[range.end..]);
                d.lines[i].update(cx, |l, cx| l.set_value(&first, cx));
                let j = i + rest.len();
                d.lines.splice(
                    i + 1..i + 1,
                    rest.iter().map(|s| field(s, "Type here…", cx)),
                );
                (j, offset)
            }
            "enter" if d.lines.len() < 100 => {
                d.lines[i].update(cx, |l, cx| l.set_value(&text[..range.start], cx));
                d.lines
                    .insert(i + 1, field(&text[range.end..], "Type here…", cx));
                (i + 1, 0)
            }
            "up" if i > 0 => (i - 1, d.lines[i - 1].read(cx).value().len()),
            "down" if i + 1 < d.lines.len() => (i + 1, 0),
            _ => return,
        };
        cx.stop_propagation();
        w.prevent_default();
        d.lines[j].update(cx, |l, cx| l.place_cursor(offset, cx));
        d.lines[j].read(cx).focus_handle(cx).focus(w, cx);
        cx.notify()
    }
    fn change_card(&mut self, change: Change, w: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        let Some(d) = self.cards.draft.as_mut() else {
            return;
        };
        let c = &mut d.card;
        match change {
            Change::Cancel => {}
            Change::Save => {
                if self.tab.read_only
                    || self.tab.uid != d.uid
                    || self.tab.history.revision != d.revision
                {
                    d.error = "The document changed. Cancel and reopen.".into();
                    return;
                }
                c.body = d
                    .lines
                    .iter()
                    .map(|l| l.read(cx).value())
                    .collect::<Vec<_>>()
                    .join("\n");
                if c.body.len() > 65536 {
                    d.error = "Text exceeds the annotation size limit.".into();
                    return;
                }
                let extra = d.extra.read(cx).value().trim();
                if extra.len() > 4096 {
                    d.error = "Author or destination is too long.".into();
                    return;
                }
                match &mut c.kind {
                    CardKind::Link { target, .. } => {
                        let Some(t) = Card::destination(extra, self.tab.sizes.len()) else {
                            d.error = "Use a valid page, http(s) URL or mailto address.".into();
                            return;
                        };
                        *target = t;
                        if c.body.trim().is_empty() {
                            c.body = match target {
                                Target::Internal { page, .. } => format!("Page {}", *page + 1),
                                Target::External(url) => url.clone(),
                            }
                        }
                    }
                    CardKind::Note { author, collapsed } => {
                        *author = extra.into();
                        *collapsed = false;
                    }
                    _ if c.body.trim().is_empty() => {
                        d.error = "Enter text first.".into();
                        return;
                    }
                    _ => {}
                }
                let (page, x, y) = d.pos;
                let (pw, ph) = self.tab.sizes[page];
                c.width = c.width.min(pw);
                c.height =
                    card_raster(c, 1., true)
                        .0
                        .max(if matches!(c.kind, CardKind::Note { .. }) {
                            210.
                        } else {
                            38.
                        });
                if c.height > ph.min(2048.) {
                    d.error = "Text is too tall. Increase width or reduce font size.".into();
                    return;
                }
                let x = x.min(pw - c.width).max(0.);
                let y = y.min(ph - c.height).max(0.);
                let card = Some(Arc::new(c.clone()));
                if let Some(i) = d.index {
                    let mut edit = self.tab.history.edits[i].clone();
                    if let Edit::Text {
                        card: old,
                        x: ox,
                        y: oy,
                        ..
                    } = &mut edit
                    {
                        *old = card;
                        *ox = x;
                        *oy = y;
                    }
                    self.tab.history.replace_edit(i, edit);
                    self.clear_object_selection();
                } else {
                    let id = self.next_id;
                    self.next_id += 1;
                    self.commit(Edit::Text {
                        id,
                        page,
                        x,
                        y,
                        card,
                        rotation: 0.,
                        locked: false,
                    });
                }
            }
            _ => {
                match change {
                    Change::Family => c.family = (c.family + 1) % 3,
                    Change::List => c.list = (c.list + 1) % 3,
                    Change::Border => c.border = !c.border,
                    Change::ClearInk => c.ink.clear(),
                    Change::Bold => c.bold = !c.bold,
                    Change::Italic => c.italic = !c.italic,
                    Change::Underline => c.underline = !c.underline,
                    Change::Size(delta) => c.font = (c.font + delta).clamp(8., 96.),
                    Change::Width(delta) => c.width = (c.width + delta).clamp(150., 900.),
                    Change::Align => c.align = (c.align + 1) % 4,
                    Change::Color => {
                        c.color = COLORS[COLORS
                            .iter()
                            .position(|v| *v == c.color)
                            .map_or(0, |i| (i + 1) % COLORS.len())]
                    }
                    Change::Paper => {
                        let next = Card::PAPERS
                            .iter()
                            .position(|v| Some(v.0) == c.paper)
                            .map_or(0, |i| i + 1);
                        if next == 6 && matches!(c.kind, CardKind::Text) {
                            c.paper = None
                        } else {
                            let (p, t) = Card::PAPERS[next % 6];
                            c.paper = Some(p);
                            if matches!(c.kind, CardKind::Note { .. }) {
                                c.color = t
                            }
                        }
                    }
                    Change::Style => {
                        if let CardKind::Link { style, .. } = &mut c.kind {
                            *style = (*style + 1) % 6
                        }
                    }
                    _ => unreachable!(),
                }
                return;
            }
        }
        self.cards.draft = None;
        self.focus_editor(w, cx)
    }
    pub(super) fn card_dialog(&self, cx: &mut Context<Self>) -> Option<Div> {
        let d = self.cards.draft.as_ref()?;
        let c = &d.card;
        let button = |name: &'static str, action: Change, active: bool| {
            div()
                .id(name)
                .cursor_pointer()
                .px_2()
                .py_1()
                .rounded_md()
                .border_1()
                .border_color(rgb(0x171923))
                .bg(rgb(if active { 0xffdf45 } else { 0xffffff }))
                .hover(|s| s.bg(rgb(0xbbe8fc)))
                .child(name)
                .on_click(cx.listener(move |this, _, w, cx| this.change_card(action, w, cx)))
        };
        let row = || div().flex().items_center().gap_2();
        let mut form = div()
            .flex()
            .flex_col()
            .gap_3()
            .w(px(452.))
            .p_5()
            .rounded_xl()
            .bg(rgb(0xfffdf7))
            .text_color(rgb(0x171923))
            .text_size(px(14.))
            .border_2()
            .border_color(rgb(0x171923))
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .child(c.label()),
            )
            .child(
                row()
                    .child(button("B", Change::Bold, c.bold))
                    .child(button("I", Change::Italic, c.italic))
                    .child(button("U", Change::Underline, c.underline))
                    .child(button(
                        ["Auto", "Left", "Center", "Right"][c.align],
                        Change::Align,
                        false,
                    ))
                    .child(button("−", Change::Size(-2.), false))
                    .child(format!("{} pt", c.font))
                    .child(button("+", Change::Size(2.), false))
                    .child(button(
                        ["Sans", "Vazir", "Mono"][c.family],
                        Change::Family,
                        false,
                    )),
            )
            .child(
                row()
                    .child(button("Narrow", Change::Width(-40.), false))
                    .child(format!("{}", c.width))
                    .child(button("Wide", Change::Width(40.), false))
                    .child(
                        button("Ink", Change::Color, false)
                            .bg(rgb(c.color))
                            .text_color(rgb(if c.color == 0xffffff { 0 } else { 0xffffff })),
                    )
                    .child(if let CardKind::Link { style, .. } = c.kind {
                        button(STYLES[style], Change::Style, true)
                    } else {
                        button("Paper", Change::Paper, false).bg(rgb(c.paper.unwrap_or(0xffffff)))
                    }),
            )
            .child(
                div()
                    .id("paragraphs")
                    .max_h(px(200.))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(d.lines.iter().map(|l| div().flex_none().child(l.clone()))),
            );
        if !matches!(c.kind, CardKind::Link { .. }) {
            form = form.child(
                row()
                    .child(button(
                        ["No list", "Bullets", "Numbers"][c.list],
                        Change::List,
                        c.list != 0,
                    ))
                    .child(button("Border", Change::Border, c.border)),
            );
        }
        if !matches!(c.kind, CardKind::Text) {
            form = form.child(
                row()
                    .child(if matches!(c.kind, CardKind::Link { .. }) {
                        "Page or URL"
                    } else {
                        "Author"
                    })
                    .child(d.extra.clone()),
            )
        }
        if !c.ink.is_empty() {
            form = form.child(button("Clear note ink", Change::ClearInk, false))
        }
        if !d.error.is_empty() {
            form = form.child(div().text_color(rgb(0xb91c1c)).child(d.error.clone()))
        }
        form = form
            .child(
                div()
                    .text_sm()
                    .child("Enter for a new line   ·   Ctrl+Enter to apply"),
            )
            .child(
                row()
                    .justify_end()
                    .child(button("Cancel", Change::Cancel, false))
                    .child(button("Apply", Change::Save, true)),
            );
        Some(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .bg(rgba(0x11182766))
                .occlude()
                .capture_key_down(cx.listener(|this, e: &KeyDownEvent, w, cx| {
                    if matches!(e.keystroke.key.as_str(), "backspace" | "v") {
                        this.card_key(e, w, cx)
                    }
                }))
                .child(form),
        )
    }
}
