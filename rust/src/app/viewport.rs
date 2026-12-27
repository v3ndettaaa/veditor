use super::*;

impl Editor {
    fn left(&self) -> f32 {
        if self.state.sidebar { 304. } else { 0. }
    }
    pub(super) fn dimensions(&self, w: &Window) -> (f32, f32) {
        let size = w.viewport_size();
        (
            (f32::from(size.width) - self.left()).max(1.),
            (f32::from(size.height) - 48.).max(1.),
        )
    }
    fn local(&self, pos: Point<Pixels>) -> (f32, f32) {
        (f32::from(pos.x) - self.left(), f32::from(pos.y) - 48.)
    }
    fn down(&mut self, event: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.confirming {
            return;
        }
        self.focus.focus(w, cx);
        self.cancel();
        if self.state.panel || self.error.is_some() {
            self.state.panel = false;
            self.error = None;
            cx.notify();
            return;
        }
        let (x, y) = self.local(event.position);
        if self.state.tool == Tool::Hand {
            self.pan = Some(event.position);
        } else if let Some((page, x, y)) = self.view.hit(x, y) {
            match self.state.tool {
                Tool::Pen => self.ink.begin(
                    page,
                    x,
                    y,
                    self.state.width,
                    self.state.color,
                    input::pressure(),
                ),
                Tool::Text => {
                    let id = self.next_id;
                    self.next_id += 1;
                    let entity = cx.new(TextBox::new);
                    // The root's default mouse-down handler would steal focus
                    // before this new child can receive its first keystroke.
                    w.prevent_default();
                    entity.read(cx).focus_handle(cx).focus(w, cx);
                    let (pw, ph) = self.sizes[page];
                    self.commit(Edit::Text {
                        id,
                        page,
                        x: x.min((pw - 320.).max(0.)),
                        y: y.min((ph - 38.).max(0.)),
                    });
                    self.boxes.insert(id, entity);
                }
                Tool::Hand => unreachable!(),
            }
        }
        cx.notify();
    }
    fn motion(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if !event.dragging() {
            if self.pan.is_some() || self.ink.live().is_some() {
                self.cancel();
                cx.notify();
            }
            return;
        }
        if let Some(last) = self.pan {
            self.view.scroll(
                (last.x - event.position.x).into(),
                (last.y - event.position.y).into(),
            );
            self.pan = Some(event.position);
        } else if let Some(stroke) = self.ink.live() {
            let page = stroke.page;
            let (x, y) = self.local(event.position);
            if let Some((p, x, y)) = self.view.hit(x, y).filter(|hit| hit.0 == page) {
                debug_assert_eq!(p, page);
                self.ink.extend(x, y, input::pressure());
            } else {
                self.finish();
            }
        } else {
            return;
        }
        cx.notify();
    }
    fn finish(&mut self) {
        self.pan = None;
        if let Some(stroke) = self.ink.finish() {
            self.commit(Edit::Ink(stroke));
        }
    }
    fn up(&mut self, _: &MouseUpEvent, _: &mut Window, cx: &mut Context<Self>) {
        self.finish();
        cx.notify();
    }
    fn zoom_by(&mut self, factor: f32, p: Point<Pixels>, cx: &mut Context<Self>) {
        if self.ink.live().is_some() || self.state.panel {
            return;
        }
        let (x, y) = self.local(p);
        self.view.zoom_at(self.view.zoom * factor, x, y);
        cx.notify();
    }
    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.ink.live().is_some() || self.state.panel {
            return;
        }
        let d = event.delta.pixel_delta(px(42.));
        let (x, y) = (f32::from(d.x), f32::from(d.y));
        if event.modifiers.control {
            self.zoom_by((y * 0.004).exp(), event.position, cx);
        } else {
            if event.modifiers.shift && x == 0. {
                self.view.scroll(-y, 0.);
            } else {
                self.view.scroll(-x, -y);
            }
            cx.notify();
        }
    }

    fn page(&mut self, page: usize, cx: &mut Context<Self>) -> Div {
        let (x, y, w, h) = self.view.rect(page);
        let zoom = self.view.zoom;
        let mut images = vec![];
        let mut missing = None;
        for &tile in self.wanted.iter().filter(|t| t.page == page) {
            if let Some(image) = self.renderer.get(tile) {
                images.push((tile, image));
            } else {
                missing = Some(tile.scale);
            }
        }
        if let Some(scale) = missing {
            let mut old = self.renderer.previous(page, scale);
            old.append(&mut images);
            images = old;
        }

        let editor = cx.entity();
        let paper = canvas(
            |_, _, _| (),
            move |bounds, _, window, cx| {
                let origin = bounds.origin;
                for (t, image) in images {
                    let factor = zoom * 1024. / t.scale as f32;
                    let pos = point(
                        origin.x + px(t.x as f32 * factor),
                        origin.y + px(t.y as f32 * factor),
                    );
                    let dest =
                        Bounds::new(pos, size(px(t.w as f32 * factor), px(t.h as f32 * factor)));
                    let _ = window.paint_image(bounds, dest, Corners::default(), image, 0, false);
                }
                let editor = editor.read(cx);
                for edit in &editor.history.edits {
                    if let Edit::Ink(stroke) = edit
                        && stroke.page == page
                    {
                        stroke.paint(origin, zoom, window);
                    }
                }
                if let Some(stroke) = editor.ink.live().filter(|s| s.page == page) {
                    stroke.paint(origin, zoom, window);
                }
            },
        )
        .size_full();
        let outline = rgb(if self.state.dark { 0x12151d } else { 0x181b22 });
        let mut page_el = div()
            .absolute()
            .left(px(x - 2.))
            .top(px(y - 2.))
            .w(px(w + 4.))
            .h(px(h + 4.))
            .border_2()
            .border_color(outline)
            .shadow(vec![BoxShadow::new(px(6.), px(6.), outline.into())])
            .rounded_md()
            .overflow_hidden()
            .bg(white())
            .child(paper);
        for edit in &self.history.edits {
            if let Edit::Text { id, page: p, x, y } = *edit
                && p == page
                && let Some(entity) = self.boxes.get(&id)
            {
                entity.update(cx, |text, cx| text.set_zoom(zoom, cx));
                page_el = page_el.child(
                    div()
                        .absolute()
                        .left(px(x * zoom))
                        .top(px(y * zoom))
                        .child(entity.clone()),
                );
            }
        }
        page_el
    }

    fn thumbnails(&mut self, height: f32) {
        self.state.thumbnails.clear();
        if !self.state.sidebar {
            return;
        }
        for p in ui::thumbnail_pages(&self.state, height) {
            let (w, h) = self.sizes[p];
            let scale = (1024. * 180. / w.max(h)).floor().max(1.) as u32;
            let edge = |v: f32| (v * scale as f32 / 1024.).ceil().clamp(1., 512.) as u32;
            let t = Tile {
                page: p,
                scale,
                x: 0,
                y: 0,
                w: edge(w),
                h: edge(h),
            };
            if let Some(img) = self.renderer.get(t) {
                self.state.thumbnails.push((p, img));
            }
            self.wanted.push(t);
        }
    }
}

impl Render for Editor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let dark = self.state.dark;
        let (w, h) = self.dimensions(window);
        self.view.resize(w, h);
        let page = self.view.current();
        if page != self.state.page {
            self.state
                .sidebar_scroll
                .scroll_to_item(page / 2, ScrollStrategy::Center);
            self.state.page = page;
        }
        self.state.zoom = self.view.zoom;
        self.state.can_undo = !self.history.edits.is_empty();
        self.state.dirty = self.state.can_undo;
        self.state.can_redo = self.history.can_redo();
        self.wanted = self.view.tiles(window.scale_factor());
        let cursor = match self.state.tool {
            Tool::Hand if self.pan.is_some() => CursorStyle::ClosedHand,
            Tool::Hand => CursorStyle::OpenHand,
            Tool::Text => CursorStyle::IBeam,
            Tool::Pen => CursorStyle::Crosshair,
        };
        let mut viewport = div()
            .absolute()
            .left(px(self.left()))
            .top(px(48.))
            .w(px(w))
            .h(px(h))
            .overflow_hidden()
            .cursor(cursor)
            .child(ui::backdrop(dark))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::down))
            .on_mouse_move(cx.listener(Self::motion))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::up))
            .on_scroll(cx.listener(Self::wheel))
            .on_pinch(cx.listener(|this, e: &PinchEvent, _, cx| {
                this.zoom_by(1. + e.delta, e.position, cx)
            }));
        for page in self.view.visible() {
            viewport = viewport.child(self.page(page, cx));
        }
        self.thumbnails(h);
        self.renderer.request(&self.wanted);
        if self.sizes.is_empty() && !self.renderer.loading {
            viewport = viewport
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap_4()
                .child(
                    div()
                        .text_color(white())
                        .text_3xl()
                        .font_weight(FontWeight::BOLD)
                        .child("Open a PDF to get started"),
                )
                .child(
                    div()
                        .text_color(white())
                        .child("Drop a file here or press Ctrl+O. Edits stay in memory."),
                )
                .child(
                    div()
                        .id("open-start")
                        .cursor_pointer()
                        .px_5()
                        .py_3()
                        .rounded_lg()
                        .border_2()
                        .border_color(black())
                        .bg(rgb(0xf6df34))
                        .text_color(black())
                        .child("Open PDF")
                        .on_click(cx.listener(|this, _, w, cx| this.act(Action::Open, w, cx))),
                );
        }
        let status = if self.renderer.loading {
            Some("Opening PDF…".to_owned())
        } else {
            self.error.clone()
        };
        div()
            .relative()
            .size_full()
            .overflow_hidden()
            .font_family("Plus Jakarta Sans")
            .bg(rgb(if dark { 0x1f4562 } else { 0x4c7896 }))
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, w, cx| {
                if let Some(path) = paths.paths().first() {
                    this.confirm(Some(path.clone()), w, cx);
                }
            }))
            .child(viewport)
            .child(ui::chrome(self.state.clone(), cx))
            .when_some(status, |root, s| {
                root.child(
                    div()
                        .absolute()
                        .bottom(px(65.))
                        .left(px(12. + self.left()))
                        .max_w(px((w - 24.).max(1.)))
                        .rounded_md()
                        .border_2()
                        .border_color(black())
                        .px_4()
                        .py_2()
                        .bg(rgb(0xf6df34))
                        .text_color(black())
                        .child(s),
                )
            })
    }
}
