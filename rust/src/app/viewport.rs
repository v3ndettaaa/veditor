use super::*;

/// Normalizes `Ctrl+Wheel` zoom factors across discrete line-mode mouse wheels
/// (where a single notch reports ±3 lines on Windows and X11) and smooth
/// pixel-mode trackpad gestures.
pub(super) fn wheel_zoom_factor(delta: ScrollDelta) -> Option<f32> {
    match delta {
        ScrollDelta::Pixels(d) => {
            let y = f32::from(d.y);
            if !y.is_finite() || y == 0.0 {
                return None;
            }
            Some((y.clamp(-120.0, 120.0) * 0.004).exp())
        }
        ScrollDelta::Lines(d) => {
            let y = d.y;
            if !y.is_finite() || y == 0.0 {
                return None;
            }
            // Standard discrete wheel detents report 3 lines (`SPI_GETWHEELSCROLLLINES = 3`
            // on Windows and `SCROLL_LINES = 3.0` on X11). Map 3 lines to 1.15x instead of
            // 3 * 42px -> ~1.66x, and bound large multi-line OS settings per event.
            let notches = (y / 3.0).clamp(-2.0, 2.0);
            Some(1.15_f32.powf(notches))
        }
    }
}

impl Editor {
    fn dismiss_overlays(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.state.panel
            || self.state.view_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.error.is_some()
        {
            self.state.view_menu = false;
            self.state.panel = false;
            self.state.tab_dropdown = false;
            self.state.tab_menu = None;
            self.error = None;
            self.focus.focus(w, cx);
            cx.notify();
            true
        } else {
            false
        }
    }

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
    fn right_down(&mut self, _: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.confirming || self.password.is_some() {
            return;
        }
        self.cancel();
        self.dismiss_overlays(w, cx);
    }
    fn down(&mut self, event: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.confirming || self.password.is_some() {
            return;
        }
        self.focus.focus(w, cx);
        self.cancel();
        if self.dismiss_overlays(w, cx) {
            return;
        }
        let tool = self.state.tool.sanitize_for_read_only(self.tab.read_only);
        let (x, y) = self.local(event.position);
        if tool == Tool::Hand {
            if event.click_count == 2 {
                if self.tab.view.zoom >= 1.99 {
                    self.tab.view.fit();
                } else {
                    self.tab.view.zoom_at(2., x, y);
                }
            } else {
                self.link_press = self
                    .tab
                    .view
                    .hit(x, y)
                    .and_then(|(page, x, y)| self.link_at(page, x, y))
                    .map(|t| (event.position, t));
                self.pan = Some(event.position);
            }
        } else if let Some((page, x, y)) = self.tab.view.hit(x, y) {
            match tool {
                Tool::Select => {
                    self.selection = Some(Selection {
                        page,
                        start: (x, y),
                        end: (x, y),
                        dragging: true,
                        hit: None,
                    });
                    self.update_selection();
                }
                Tool::Pen if !self.tab.read_only => self.ink.begin(
                    page,
                    x,
                    y,
                    self.state.width,
                    self.state.color,
                    input::pressure(),
                ),
                Tool::Text if !self.tab.read_only => {
                    let id = self.next_id;
                    self.next_id += 1;
                    let entity = cx.new(TextBox::new);
                    // The root's default mouse-down handler would steal focus
                    // before this new child can receive its first keystroke.
                    w.prevent_default();
                    entity.read(cx).focus_handle(cx).focus(w, cx);
                    let (pw, ph) = self.tab.sizes[page];
                    self.commit(Edit::Text {
                        id,
                        page,
                        x: x.min((pw - 320.).max(0.)),
                        y: y.min((ph - 38.).max(0.)),
                    });
                    self.tab.boxes.insert(id, entity);
                }
                Tool::Pen | Tool::Text | Tool::Hand => {}
            }
        }
        cx.notify();
    }
    fn motion(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if !event.dragging() {
            if self.pan.is_some()
                || self.ink.live().is_some()
                || self.selection.as_ref().is_some_and(|s| s.dragging)
            {
                self.cancel();
                cx.notify();
            }
            return;
        }
        if self.selection.as_ref().is_some_and(|s| s.dragging) {
            self.drag_selection(event.position);
        } else if let Some(last) = self.pan {
            if let Some((start, _)) = &self.link_press {
                if (event.position.x - start.x).abs() + (event.position.y - start.y).abs() < px(4.)
                {
                    return;
                }
                self.link_press = None;
            }
            self.tab.view.scroll(
                (last.x - event.position.x).into(),
                (last.y - event.position.y).into(),
            );
            self.pan = Some(event.position);
        } else if let Some(stroke) = self.ink.live() {
            if self.tab.read_only {
                self.ink.cancel();
            } else {
                let page = stroke.page;
                let (x, y) = self.local(event.position);
                if let Some((p, x, y)) = self.tab.view.hit(x, y).filter(|hit| hit.0 == page) {
                    debug_assert_eq!(p, page);
                    self.ink.extend(x, y, input::pressure());
                } else {
                    self.finish();
                }
            }
        } else {
            return;
        }
        cx.notify();
    }
    fn finish(&mut self) {
        self.pan = None;
        if self.tab.read_only {
            self.ink.cancel();
            return;
        }
        if let Some(stroke) = self.ink.finish() {
            self.commit(Edit::Ink(stroke));
        }
    }
    fn drag_selection(&mut self, pos: Point<Pixels>) {
        let (x, y) = self.local(pos);
        if let Some(s) = &mut self.selection
            && s.dragging
        {
            let (left, top, _, _) = self.tab.view.rect(s.page);
            let zoom = self.tab.view.zoom;
            let (w, h) = self.tab.sizes[s.page];
            s.end = (
                ((x - left) / zoom).clamp(0., w),
                ((y - top) / zoom).clamp(0., h),
            );
            self.update_selection();
        }
    }
    fn up(&mut self, event: &MouseUpEvent, w: &mut Window, cx: &mut Context<Self>) {
        self.drag_selection(event.position);
        if let Some(s) = &mut self.selection {
            s.dragging = false;
        }
        if let Some((start, target)) = self.link_press.take()
            && (event.position.x - start.x).abs() + (event.position.y - start.y).abs() < px(4.)
        {
            self.navigate(target, w, cx);
        }
        self.finish();
        cx.notify();
    }
    fn zoom_by(&mut self, factor: f32, p: Point<Pixels>, cx: &mut Context<Self>) {
        if self.ink.live().is_some()
            || self.confirming
            || self.state.panel
            || self.state.view_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.password.is_some()
        {
            return;
        }
        let (x, y) = self.local(p);
        self.tab.view.zoom_at(self.tab.view.zoom * factor, x, y);
        cx.notify();
    }
    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.ink.live().is_some()
            || self.confirming
            || self.state.panel
            || self.state.view_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.password.is_some()
        {
            return;
        }
        if event.modifiers.control && !event.modifiers.alt && !event.modifiers.platform {
            if let Some(factor) = wheel_zoom_factor(event.delta) {
                self.zoom_by(factor, event.position, cx);
            }
        } else {
            let d = event.delta.pixel_delta(px(42.));
            let (x, y) = (f32::from(d.x), f32::from(d.y));
            if event.modifiers.shift && x == 0. {
                self.tab.view.scroll(-y, 0.);
            } else {
                self.tab.view.scroll(-x, -y);
            }
            cx.notify();
        }
    }

    fn page(&mut self, page: usize, cx: &mut Context<Self>) -> Div {
        let (x, y, w, h) = self.tab.view.rect(page);
        let zoom = self.tab.view.zoom;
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
                editor.highlights(page, origin, zoom, window);
                for edit in &editor.tab.history.edits {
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
        let mut paper_color = [255; 4];
        self.state.tint.apply(&mut paper_color);
        let [b, g, r, _] = paper_color;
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
            .bg(rgb(u32::from_be_bytes([0, r, g, b])))
            .child(paper);
        for edit in &self.tab.history.edits {
            if let Edit::Text { id, page: p, x, y } = *edit
                && p == page
            {
                if self.tab.read_only {
                    // Never mount interactive TextBox entities in a read-only tab.
                    let content = self
                        .tab
                        .readonly_text
                        .get(&id)
                        .cloned()
                        .or_else(|| {
                            self.tab
                                .boxes
                                .get(&id)
                                .map(|entity| entity.read(cx).value().to_owned())
                        })
                        .unwrap_or_default();
                    let is_empty = content.is_empty();
                    let display = if is_empty {
                        "Type text...".to_owned()
                    } else {
                        content
                    };
                    page_el = page_el.child(
                        div()
                            .absolute()
                            .left(px(x * zoom))
                            .top(px(y * zoom))
                            .w(px(320.0 * zoom))
                            .h(px(38.0 * zoom))
                            .px(px(8.0 * zoom))
                            .py(px(5.0 * zoom))
                            .overflow_hidden()
                            .flex()
                            .items_center()
                            .bg(rgba(0xFFFFFFEB))
                            .border(px((2.0 * zoom).clamp(1.0, 4.0)))
                            .border_color(rgb(0x334155))
                            .text_size(px((16.0 * zoom).max(6.0)))
                            .text_color(if is_empty {
                                rgba(0x475569CC)
                            } else {
                                rgba(0x111827FF)
                            })
                            .child(display),
                    );
                } else if let Some(entity) = self.tab.boxes.get(&id) {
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
        }
        page_el
    }

    fn thumbnails(&mut self, height: f32) {
        self.state.thumbnails.clear();
        if !self.state.sidebar || self.search.is_some() || self.outline_open {
            return;
        }
        for p in ui::thumbnail_pages(&self.state, height) {
            let (w, h) = self.tab.sizes[p];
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
        let vp = window.viewport_size();
        self.state.window_width = f32::from(vp.width).max(1.);
        self.state.window_height = f32::from(vp.height).max(1.);
        let (w, h) = self.dimensions(window);
        self.viewport_width = w;
        self.tab.view.resize(w, h);
        self.state.mode = self.tab.view.mode();
        self.sync_tabs();
        let page = self.tab.view.current();
        if page != self.state.page {
            self.state
                .sidebar_scroll
                .scroll_to_item(page / 2, ScrollStrategy::Center);
            self.state.page = page;
        }
        self.state.zoom = self.tab.view.zoom;
        self.state.tool = self.state.tool.sanitize_for_read_only(self.tab.read_only);
        if self.tab.read_only {
            self.state.panel = false;
        }
        self.state.can_undo = !self.tab.read_only && !self.tab.history.edits.is_empty();
        self.state.dirty = self.tab.dirty();
        self.state.can_redo = !self.tab.read_only && self.tab.history.can_redo();
        // Leave room for the border tiles and thumbnails on very large displays.
        let max_dpr = (32. * 1024. * 1024. / (w * h)).sqrt();
        let dpr = self.render_quality.dpr(window.scale_factor()).min(max_dpr);
        self.state.quality = self.render_quality;
        self.wanted = self
            .tab
            .view
            .tiles_with_prefetch(dpr, self.render_quality.prefetch);
        let cursor = match self.state.tool {
            Tool::Hand if self.pan.is_some() => CursorStyle::ClosedHand,
            Tool::Hand => CursorStyle::OpenHand,
            Tool::Text | Tool::Select => CursorStyle::IBeam,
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
            .on_mouse_down(MouseButton::Right, cx.listener(Self::right_down))
            .on_mouse_move(cx.listener(Self::motion))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::up))
            .on_scroll(cx.listener(Self::wheel))
            .on_pinch(cx.listener(|this, e: &PinchEvent, _, cx| {
                this.zoom_by(1. + e.delta, e.position, cx)
            }));
        for page in self.tab.view.visible() {
            viewport = viewport.child(self.page(page, cx));
        }
        // The viewer emits visible tiles before its overscan. Give on-screen
        // thumbnails priority over off-screen work, even in a long document.
        let visible = self.wanted.partition_point(|t| {
            let (x, y, _, _) = self.tab.view.rect(t.page);
            let k = self.tab.view.zoom * 1024. / t.scale as f32;
            x + (t.x as f32) * k < w
                && y + (t.y as f32) * k < h
                && x + (t.x + t.w) as f32 * k > 0.
                && y + (t.y + t.h) as f32 * k > 0.
        });
        let before = self.wanted.len();
        self.thumbnails(h);
        self.wanted[visible..].rotate_left(before - visible);
        Renderer::bound(&mut self.wanted);
        self.schedule(visible);
        if self.tab.sizes.is_empty() && !self.renderer.loading {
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
                this.state.tab_dropdown = false;
                this.state.tab_menu = None;
                this.queue.extend(paths.paths().iter().cloned());
                this.open_next(w, cx);
            }))
            .child(viewport)
            .child(ui::chrome(self.state.clone(), cx))
            .children(self.reading_panel(cx))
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
            .children(self.password_dialog(cx))
    }
}

#[cfg(test)]
mod tests {
    use super::wheel_zoom_factor;
    use gpui::{ScrollDelta, point, px};

    #[test]
    fn discrete_wheel_three_line_notch_is_normalized_and_symmetric() {
        let up = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 3.0))).unwrap();
        let down = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, -3.0))).unwrap();

        // Standard Windows/X11 3-line notch should be ~1.15x, well below the old ~1.66x jump.
        assert!((up - 1.15).abs() < 1e-4, "expected ~1.15x, got {up}");
        assert!((up * down - 1.0).abs() < 1e-5, "up*down={}", up * down);

        // Smaller fractional/1-line deltas remain smooth and strictly monotonic.
        let half = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 0.5))).unwrap();
        let one = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 1.0))).unwrap();
        assert!(1.0 < half && half < one && one < up);

        // Large Windows multi-line scroll settings are clamped per event.
        let huge = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 12.0))).unwrap();
        let clamped = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 6.0))).unwrap();
        assert!((huge - clamped).abs() < 1e-6);
        assert!(huge < 1.35, "huge line delta must be bounded, got {huge}");
    }

    #[test]
    fn smooth_pixel_trackpad_zoom_preserves_continuous_curve_and_ignores_zero_or_nan() {
        let small = wheel_zoom_factor(ScrollDelta::Pixels(point(px(0.0), px(10.0)))).unwrap();
        let medium = wheel_zoom_factor(ScrollDelta::Pixels(point(px(0.0), px(25.0)))).unwrap();
        let back = wheel_zoom_factor(ScrollDelta::Pixels(point(px(0.0), px(-10.0)))).unwrap();

        assert!((small - (10.0_f32 * 0.004).exp()).abs() < 1e-6);
        assert!((medium - (25.0_f32 * 0.004).exp()).abs() < 1e-6);
        assert!((small * back - 1.0).abs() < 1e-5);
        assert!(1.0 < small && small < medium);

        assert_eq!(wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 0.0))), None);
        assert_eq!(
            wheel_zoom_factor(ScrollDelta::Pixels(point(px(0.0), px(0.0)))),
            None
        );
        assert_eq!(
            wheel_zoom_factor(ScrollDelta::Lines(point(0.0, f32::NAN))),
            None
        );
        assert_eq!(
            wheel_zoom_factor(ScrollDelta::Lines(point(0.0, f32::INFINITY))),
            None
        );
    }
}
