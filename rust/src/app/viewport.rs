use std::time::Duration;

use super::*;
use crate::ink::{
    EraserCursor, FinishedInk, HOLD_DELAY_MS, HighlighterCursor, PenCursor, ReferenceEdge, Vec2,
    resolve_gpui_highlighter_rgba,
};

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
            let notches = (y / 3.0).clamp(-2.0, 2.0);
            Some(1.15_f32.powf(notches))
        }
    }
}

/// Projects viewport-local coordinates `(lx, ly)` onto a fixed page and clamps
/// them to `[0, page_w] × [0, page_h]`. Used so Pen, Highlighter, and Draw-and-Hold
/// gestures stay anchored to their starting page when the pointer drifts past a
/// page margin until an explicit pointer-up or cancel (no premature commit and no
/// cross-page contamination).
pub(super) fn clamp_to_page_coords(
    lx: f32,
    ly: f32,
    page_rect: (f32, f32, f32, f32),
    page_size: (f32, f32),
    zoom: f32,
) -> Option<(f32, f32)> {
    let (left, top, rw, rh) = page_rect;
    let (pw, ph) = page_size;
    if !lx.is_finite()
        || !ly.is_finite()
        || !zoom.is_finite()
        || zoom <= 0.0
        || rw <= 0.0
        || rh <= 0.0
        || pw < 0.0
        || ph < 0.0
    {
        return None;
    }
    Some((
        ((lx - left) / zoom).clamp(0.0, pw),
        ((ly - top) / zoom).clamp(0.0, ph),
    ))
}

/// Advances an atomic drag-eraser sweep on its originating page.
///
/// Leaving the original page clears `last_pt` (breaking sweep interpolation) so
/// re-entering from another edge never draws a destructive erase chord across
/// the middle of the page, while keeping the live eraser session open and atomic.
pub(super) fn step_eraser_points(
    last_pt: &mut Option<Vec2>,
    hit_on_origin_page: Option<(f32, f32)>,
) -> Option<Vec<Vec2>> {
    match hit_on_origin_page {
        Some((x, y)) if x.is_finite() && y.is_finite() => {
            let next_pt = Vec2::new(x, y);
            let batch = match *last_pt {
                Some(prev) => vec![prev, next_pt],
                None => vec![next_pt],
            };
            *last_pt = Some(next_pt);
            Some(batch)
        }
        _ => {
            *last_pt = None;
            None
        }
    }
}

impl Editor {
    fn dismiss_overlays(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.state.panel
            || self.state.view_menu
            || self.state.fullscreen_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.state.profiles_menu_open
            || self.state.open_group_menu.is_some()
        {
            self.state.view_menu = false;
            self.state.fullscreen_menu = false;
            self.state.panel = false;
            self.state.tab_dropdown = false;
            self.state.tab_menu = None;
            self.state.profiles_menu_open = false;
            self.state.profile_form_mode = None;
            self.state.profile_form_field = None;
            self.state.profile_form_error = None;
            self.state.open_group_menu = None;
            self.focus.focus(w, cx);
            cx.notify();
            true
        } else {
            false
        }
    }

    fn clamp_local_to_page(&self, page: usize, lx: f32, ly: f32) -> Option<(f32, f32)> {
        let &size = self.tab.sizes.get(page)?;
        clamp_to_page_coords(lx, ly, self.tab.view.rect(page), size, self.tab.view.zoom)
    }

    pub(super) fn header_offset(&self) -> f32 {
        if self.state.show_shelf
            || self.state.ui.focus_mode
            || (self.state.is_fullscreen && self.state.ui.auto_hide_header_in_fullscreen)
        {
            0.0
        } else {
            self.state.ui.metrics().header_h
        }
    }

    pub(super) fn toolbar_edge_insets(&self) -> (f32, f32, f32, f32) {
        if self.state.show_shelf || self.tab.sizes.is_empty() || !self.state.ui.edge_bar_active() {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let h_bar = self.state.ui.metrics().tool_btn + 14.0;
        match self.state.ui.toolbar_dock {
            ToolbarDock::Top => (0.0, h_bar, 0.0, 0.0),
            ToolbarDock::Bottom => (0.0, 0.0, 0.0, h_bar),
            ToolbarDock::Left => (ui::EDGE_BAR_VERTICAL_W, 0.0, 0.0, 0.0),
            ToolbarDock::Right => (0.0, 0.0, ui::EDGE_BAR_VERTICAL_W, 0.0),
            ToolbarDock::Float => (0.0, 0.0, 0.0, 0.0),
        }
    }

    pub(super) fn left(&self) -> f32 {
        let sidebar_w = if !self.state.show_shelf && self.state.sidebar {
            self.state.ui.metrics().sidebar_w
        } else {
            0.0
        };
        sidebar_w + self.toolbar_edge_insets().0
    }

    fn viewport_top(&self) -> f32 {
        self.header_offset() + self.toolbar_edge_insets().1
    }

    pub(super) fn dimensions(&self, w: &Window) -> (f32, f32) {
        let size = w.viewport_size();
        let (el, et, er, eb) = self.toolbar_edge_insets();
        let sidebar_w = if !self.state.show_shelf && self.state.sidebar {
            self.state.ui.metrics().sidebar_w
        } else {
            0.0
        };
        (
            (f32::from(size.width) - sidebar_w - el - er).max(1.),
            (f32::from(size.height) - self.header_offset() - et - eb).max(1.),
        )
    }

    fn local(&self, pos: Point<Pixels>) -> (f32, f32) {
        (
            f32::from(pos.x) - self.left(),
            f32::from(pos.y) - self.viewport_top(),
        )
    }

    fn build_outline_rows(&self) -> Vec<OutlineRowSummary> {
        let entries = &self.tab.outline;
        let mut rows = Vec::with_capacity(entries.len());
        let mut hide_below: Option<usize> = None;
        for (i, entry) in entries.iter().enumerate() {
            if let Some(depth) = hide_below {
                if entry.depth > depth {
                    continue;
                }
                hide_below = None;
            }
            let has_children = entries.get(i + 1).is_some_and(|n| n.depth > entry.depth);
            let collapsed = has_children && self.collapsed.contains(&i);
            if collapsed {
                hide_below = Some(entry.depth);
            }
            rows.push(OutlineRowSummary {
                index: i,
                depth: entry.depth,
                title: bidi_isolate(&entry.title),
                has_children,
                collapsed,
                has_target: entry.target.is_some(),
            });
        }
        rows
    }

    fn build_annotation_items(&self, cx: &Context<Self>) -> Vec<AnnotationItemSummary> {
        self.tab
            .history
            .edits
            .iter()
            .enumerate()
            .map(|(index, edit)| {
                let preview = match edit {
                    Edit::Text { id, .. } => self
                        .tab
                        .readonly_text
                        .get(id)
                        .cloned()
                        .or_else(|| {
                            self.tab
                                .boxes
                                .get(id)
                                .map(|e| e.read(cx).value().trim().to_owned())
                        })
                        .filter(|s| !s.is_empty())
                        .map(|s| bidi_isolate(&s)),
                    _ => None,
                };
                AnnotationItemSummary {
                    index,
                    page: edit.page(),
                    label: edit.summary_label().to_string(),
                    preview,
                    category: edit.category(),
                    color: edit.accent_color(),
                }
            })
            .collect()
    }

    fn collect_page_shape_refs(&self, page: usize) -> (Vec<ReferenceEdge>, Vec<Vec2>) {
        let mut edges = Vec::new();
        let mut verts = Vec::new();
        for edit in &self.tab.history.edits {
            if let Edit::Shape(sh) = edit
                && sh.page == page
            {
                sh.shape.collect_references(&mut verts, &mut edges);
            }
        }
        (edges, verts)
    }

    fn schedule_hold_timer(&mut self, hold_gen: u64, w: &mut Window, cx: &mut Context<Self>) {
        // Storing a single `Task` cancels any previous pending hold timer on drop.
        self.hold_task_gen = hold_gen;
        let delay = cx
            .background_executor()
            .timer(Duration::from_millis(HOLD_DELAY_MS));
        self.hold_task = Some(cx.spawn_in(w, async move |this, cx| {
            delay.await;
            let _ = this.update_in(cx, |this, _, cx| {
                if this.hold_task_gen != hold_gen {
                    return;
                }
                this.hold_task = None;
                this.hold_task_gen = 0;
                if this.tab.read_only || !this.ink.is_active() {
                    return;
                }
                let Some(page) = this.ink.active_page() else {
                    return;
                };
                let (edges, verts) = this.collect_page_shape_refs(page);
                if this
                    .ink
                    .try_fire_hold(hold_gen, this.tab.view.zoom, &edges, &verts)
                {
                    cx.notify();
                }
            });
        }));
    }

    #[cfg(target_os = "linux")]
    pub(super) fn after_tablet_event(
        &mut self,
        id: i64,
        phase: input::ContactPhase,
        custom: bool,
        cx: &mut Context<Self>,
    ) {
        use input::ContactPhase::*;
        // A toolbar or other overlay may consume the release. The tip still
        // owns the in-progress canvas gesture until we see its actual Up.
        if self.tablet_owner == Some(id) && matches!(phase, Up | Cancel) {
            self.finish();
            cx.notify();
        }
        if self.tablet_owner.is_none()
            && !custom
            && matches!(phase, Hover | Cancel)
            && self.hover_pos.take().is_some()
        {
            cx.notify();
        }
    }

    fn foreign_pointer(&self) -> bool {
        self.tablet_owner.is_some() && self.tablet_owner != input::tablet_event_id()
    }

    fn right_down(&mut self, _: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.has_modal_overlay() || self.foreign_pointer() {
            return;
        }
        self.cancel();
        self.dismiss_overlays(w, cx);
    }

    fn down(&mut self, event: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.has_modal_overlay() || self.foreign_pointer() {
            return;
        }
        if self.state.input_settings.palm_rejection_enabled && input::is_palm_rejected() {
            return;
        }
        self.focus.focus(w, cx);
        self.cancel();
        if self.dismiss_overlays(w, cx) {
            return;
        }
        self.hover_pos = Some(event.position);

        let mut tool = self.state.tool.sanitize_for_read_only(self.tab.read_only);
        // Stylus inverted/barrel eraser auto-latches eraser for this stroke only (`INP-03`).
        if !self.tab.read_only
            && self.state.input_settings.stylus_inverted_eraser_enabled
            && input::is_eraser()
        {
            tool = Tool::Eraser;
        }
        self.stroke_tool = Some(tool);
        if tool.is_ink_configurable() && !self.tab.read_only && !self.tab.sizes.is_empty() {
            self.tablet_owner = input::tablet_event_id();
            input::use_tool_cursor();
        }

        let (lx, ly) = self.local(event.position);
        let sx = f32::from(event.position.x);
        let sy = f32::from(event.position.y);
        let now_ms = input::monotonic_ms();

        if tool == Tool::Hand {
            if event.click_count == 2 {
                if self.tab.view.zoom >= 1.99 {
                    self.tab.view.fit();
                } else {
                    self.tab.view.zoom_at(2., lx, ly);
                }
            } else {
                self.link_press = self
                    .tab
                    .view
                    .hit(lx, ly)
                    .and_then(|(page, x, y)| self.link_at(page, x, y))
                    .map(|t| (event.position, t));
                self.pan = Some(event.position);
            }
        } else if let Some((page, x, y)) = self.tab.view.hit(lx, ly) {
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
                Tool::Pen if !self.tab.read_only => {
                    if let Some(hold_gen) = self.ink.begin_pen(
                        page,
                        x,
                        y,
                        sx,
                        sy,
                        self.tab.view.zoom,
                        now_ms,
                        &self.state.ink,
                        input::pressure(),
                        input::tilt(),
                    ) {
                        self.schedule_hold_timer(hold_gen, w, cx);
                    }
                }
                Tool::Highlighter if !self.tab.read_only => {
                    self.ink.begin_highlighter(
                        page,
                        x,
                        y,
                        sx,
                        sy,
                        self.tab.view.zoom,
                        now_ms,
                        &self.state.ink,
                        input::pressure(),
                        input::tilt(),
                    );
                }
                Tool::Eraser if !self.tab.read_only => {
                    let pt = Vec2::new(x, y);
                    self.eraser_page = Some(page);
                    self.eraser_last_pt = Some(pt);
                    self.tab.history.begin_live_erase();
                    self.tab.history.apply_live_erase(
                        page,
                        &[pt],
                        self.state.ink.eraser_radius(),
                        self.state.ink.eraser_mode,
                    );
                }
                Tool::Text if !self.tab.read_only => {
                    let id = self.next_id;
                    self.next_id += 1;
                    let entity = cx.new(TextBox::new);
                    // Prevent root mouse-down from stealing focus before the first keystroke.
                    w.prevent_default();
                    entity.read(cx).focus_handle(cx).focus(w, cx);
                    let (pw, ph) = self.tab.sizes[page];
                    self.commit(Edit::Text {
                        id,
                        page,
                        x: x.min((pw - 320.).max(0.)),
                        y: y.min((ph - 38.).max(0.)),
                        locked: false,
                        rotation: 0.0,
                    });
                    self.tab.boxes.insert(id, entity);
                }
                Tool::Pen | Tool::Highlighter | Tool::Eraser | Tool::Text | Tool::Hand => {}
            }
        }
        cx.notify();
    }

    fn motion(&mut self, event: &MouseMoveEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.foreign_pointer() {
            return;
        }
        if self.state.input_settings.palm_rejection_enabled && input::is_palm_rejected() {
            return;
        }

        let has_overlay = self.has_menu_or_modal_overlay();

        if !event.dragging() {
            if self.tablet_owner.is_some() {
                return;
            }
            let had_active = self.pan.is_some()
                || self.ink.is_active()
                || self.eraser_page.is_some()
                || self.selection.as_ref().is_some_and(|s| s.dragging);
            if had_active {
                self.cancel();
            }
            let next_hover = if has_overlay {
                None
            } else {
                Some(event.position)
            };
            let show_cursor_preview = !self.tab.read_only
                && !self.tab.sizes.is_empty()
                && (self.state.tool.is_ink_configurable()
                    || (self.state.input_settings.stylus_inverted_eraser_enabled
                        && input::is_eraser()));
            if show_cursor_preview && !has_overlay {
                input::use_tool_cursor();
            }
            if self.hover_pos != next_hover && (show_cursor_preview || had_active) {
                self.hover_pos = next_hover;
                cx.notify();
            } else {
                self.hover_pos = next_hover;
                if had_active {
                    cx.notify();
                }
            }
            return;
        }

        if self.tablet_owner.is_some() {
            input::use_tool_cursor();
        }
        self.hover_pos = Some(event.position);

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
        } else if let Some(page) = self.eraser_page {
            if self.tab.read_only {
                self.cancel();
            } else {
                let (lx, ly) = self.local(event.position);
                let hit = self
                    .tab
                    .view
                    .hit(lx, ly)
                    .filter(|hit| hit.0 == page)
                    .map(|(_, x, y)| (x, y));
                if let Some(batch) = step_eraser_points(&mut self.eraser_last_pt, hit) {
                    self.tab.history.apply_live_erase(
                        page,
                        &batch,
                        self.state.ink.eraser_radius(),
                        self.state.ink.eraser_mode,
                    );
                }
            }
        } else if let Some(page) = self.ink.active_page() {
            if self.tab.read_only {
                self.cancel();
            } else {
                let (lx, ly) = self.local(event.position);
                if let Some((x, y)) = self.clamp_local_to_page(page, lx, ly) {
                    let (left, top, _, _) = self.tab.view.rect(page);
                    let zoom = self.tab.view.zoom;
                    let sx = self.left() + left + x * zoom;
                    let sy = self.viewport_top() + top + y * zoom;
                    let now_ms = input::monotonic_ms();
                    let (edges, verts) = if self.ink.is_hold_snapped() {
                        self.collect_page_shape_refs(page)
                    } else {
                        (Vec::new(), Vec::new())
                    };
                    if let Some(new_hold_gen) = self.ink.extend_detailed(
                        x,
                        y,
                        sx,
                        sy,
                        zoom,
                        now_ms,
                        event.modifiers.shift,
                        input::pressure(),
                        input::tilt(),
                        &edges,
                        &verts,
                    ) {
                        self.schedule_hold_timer(new_hold_gen, w, cx);
                    }
                }
            }
        } else {
            return;
        }
        cx.notify();
    }

    fn finish(&mut self) {
        self.clear_hold_timer();
        self.pan = None;
        self.stroke_tool = None;
        self.tablet_owner = None;
        if self.tab.read_only {
            self.ink.cancel();
            self.eraser_page = None;
            self.eraser_last_pt = None;
            self.tab.history.cancel_live_erase();
            return;
        }
        if self.eraser_page.take().is_some() {
            self.eraser_last_pt = None;
            if self.tab.history.commit_live_erase() {
                self.prune_unreachable_boxes();
            }
        }
        if let Some(finished) = self.ink.finish_detailed() {
            match finished {
                FinishedInk::Stroke(stroke) => self.commit(Edit::Ink(stroke)),
                FinishedInk::SnappedShape { raw_stroke, shape } => {
                    self.tab.history.push_hold_shape(raw_stroke, shape);
                    self.prune_unreachable_boxes();
                }
            }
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
        if self.foreign_pointer() {
            return;
        }
        self.drag_selection(event.position);
        if let Some(s) = &mut self.selection {
            s.dragging = false;
        }
        if let Some((start, target)) = self.link_press.take()
            && (event.position.x - start.x).abs() + (event.position.y - start.y).abs() < px(4.)
        {
            self.navigate(target, w, cx);
        }
        // Exact contact-end termination (`INK-03`): commit immediately without
        // appending stray post-lift coordinates.
        self.finish();
        cx.notify();
    }

    fn zoom_by(&mut self, factor: f32, p: Point<Pixels>, cx: &mut Context<Self>) {
        if self.ink.is_active() || self.eraser_page.is_some() || self.has_menu_or_modal_overlay() {
            return;
        }
        let (x, y) = self.local(p);
        self.tab.view.zoom_at(self.tab.view.zoom * factor, x, y);
        cx.notify();
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.ink.is_active() || self.eraser_page.is_some() || self.has_menu_or_modal_overlay() {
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
                // 1. Base PDF tiles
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
                let dark_paper = editor.state.tint.is_dark();

                // 2. Search & PDF text-selection highlights
                editor.highlights(page, origin, zoom, window);

                // 3. Dedicated Highlighter layer (always beneath pen strokes & shapes) (`INK-06`)
                for edit in &editor.tab.history.edits {
                    if let Edit::Ink(stroke) = edit
                        && stroke.page == page
                        && stroke.is_highlighter()
                    {
                        stroke.paint(origin, zoom, dark_paper, window);
                    }
                }
                if editor.ink.is_live_highlighter_on(page) {
                    editor
                        .ink
                        .paint_live_highlighter(page, origin, zoom, dark_paper, window);
                }

                // 4. Pen & Snapped Shape layer (`INK-01..INK-05`)
                for edit in &editor.tab.history.edits {
                    match edit {
                        Edit::Ink(stroke) if stroke.page == page && !stroke.is_highlighter() => {
                            stroke.paint(origin, zoom, dark_paper, window);
                        }
                        Edit::Shape(shape) if shape.page == page => {
                            shape.paint(origin, zoom, window);
                        }
                        _ => {}
                    }
                }
                if editor.ink.is_live_pen_on(page) {
                    editor.ink.paint_live_pen(page, origin, zoom, window);
                }
            },
        )
        .size_full();
        let palette = ui::Palette::resolve(
            self.state.ui.palette,
            self.state.dark,
            self.state.ui.custom_accent,
        );
        let outline = palette.ink;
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
            .when(self.state.ui.show_page_shadows, |el| {
                el.shadow(vec![BoxShadow::new(px(6.), px(6.), outline)])
            })
            .rounded_md()
            .overflow_hidden()
            .bg(rgb(u32::from_be_bytes([0, r, g, b])))
            .child(paper);
        let text_interactive = self.text_boxes_interactive();
        for edit in &self.tab.history.edits {
            if let Edit::Text {
                id, page: p, x, y, ..
            } = *edit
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
                    entity.update(cx, |text, cx| {
                        text.set_zoom(zoom, cx);
                        text.set_interactive(text_interactive, cx);
                    });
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

    /// Paints a real-size vector cursor indicator over the viewport for Pen,
    /// Highlighter, and Eraser tools with adaptive dark-tint contrast (`INK-01`, `INK-06`, `INK-07`, `NAV-08`).
    fn cursor_overlay(&self) -> Option<Canvas<()>> {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.has_menu_or_modal_overlay()
        {
            return None;
        }
        let pos = self.hover_pos?;
        let eff_tool = if let Some(latched) = self.stroke_tool {
            latched
        } else if self.state.input_settings.stylus_inverted_eraser_enabled && input::is_eraser() {
            Tool::Eraser
        } else {
            self.state.tool
        };
        if !eff_tool.is_ink_configurable() {
            return None;
        }
        let zoom = self.tab.view.zoom.max(0.05);
        let dark_paper = self.state.tint.is_dark();
        let settings = self.state.ink.clone();
        let erasing = self.eraser_page.is_some();

        Some(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, _| {
                    if !bounds.contains(&pos) {
                        return;
                    }
                    paint_tool_cursor_overlay(
                        eff_tool, pos, zoom, dark_paper, &settings, erasing, window,
                    );
                },
            )
            .absolute()
            .inset_0()
            .size_full(),
        )
    }

    fn thumbnails(&mut self, height: f32) {
        self.state.thumbnails.clear();
        if self.state.show_shelf
            || !self.state.sidebar
            || self.state.sidebar_tab != SidebarTab::Thumbnails
            || self.tab.sizes.is_empty()
        {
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

fn paint_ring(center: Point<Pixels>, radius: f32, dark_paper: bool, window: &mut Window) {
    const K: f32 = 0.552_284_8;
    let r = radius.clamp(3.5, 240.0);
    let cx = f32::from(center.x);
    let cy = f32::from(center.y);

    let trace = |b: &mut PathBuilder| {
        b.move_to(point(px(cx), px(cy - r)));
        b.cubic_bezier_to(
            point(px(cx + r), px(cy)),
            point(px(cx + r * K), px(cy - r)),
            point(px(cx + r), px(cy - r * K)),
        );
        b.cubic_bezier_to(
            point(px(cx), px(cy + r)),
            point(px(cx + r), px(cy + r * K)),
            point(px(cx + r * K), px(cy + r)),
        );
        b.cubic_bezier_to(
            point(px(cx - r), px(cy)),
            point(px(cx - r * K), px(cy + r)),
            point(px(cx - r), px(cy + r * K)),
        );
        b.cubic_bezier_to(
            point(px(cx), px(cy - r)),
            point(px(cx - r), px(cy - r * K)),
            point(px(cx - r * K), px(cy - r)),
        );
        b.close();
    };

    let (halo_color, ring_color) = if dark_paper {
        (rgba(0x090b10d8), rgba(0xf8fafcf0))
    } else {
        (rgba(0xffffffd8), rgba(0x0f172af0))
    };

    let mut halo = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 2.8,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    trace(&mut halo);
    if let Ok(path) = halo.build() {
        window.paint_path(path, halo_color);
    }

    let mut ring = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.25,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    trace(&mut ring);
    if let Ok(path) = ring.build() {
        window.paint_path(path, ring_color);
    }
}

fn paint_filled_dot(
    center: Point<Pixels>,
    radius: f32,
    fill: Rgba,
    dark_paper: bool,
    window: &mut Window,
) {
    const K: f32 = 0.552_284_8;
    let r = radius.clamp(2.2, 240.0);
    let cx = f32::from(center.x);
    let cy = f32::from(center.y);
    let mut b = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    b.move_to(point(px(cx), px(cy - r)));
    b.cubic_bezier_to(
        point(px(cx + r), px(cy)),
        point(px(cx + r * K), px(cy - r)),
        point(px(cx + r), px(cy - r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy + r)),
        point(px(cx + r), px(cy + r * K)),
        point(px(cx + r * K), px(cy + r)),
    );
    b.cubic_bezier_to(
        point(px(cx - r), px(cy)),
        point(px(cx - r * K), px(cy + r)),
        point(px(cx - r), px(cy + r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy - r)),
        point(px(cx - r), px(cy - r * K)),
        point(px(cx - r * K), px(cy - r)),
    );
    b.close();
    if let Ok(path) = b.build() {
        window.paint_path(path, fill);
    }
    paint_ring(center, r, dark_paper, window);
}

fn paint_tool_cursor_overlay(
    tool: Tool,
    center: Point<Pixels>,
    zoom: f32,
    dark_paper: bool,
    settings: &InkSettings,
    erasing: bool,
    window: &mut Window,
) {
    let cx = f32::from(center.x);
    let cy = f32::from(center.y);
    let outline_col = if dark_paper {
        rgba(0xf8fafce0)
    } else {
        rgba(0x0f172ac8)
    };
    let halo_col = if dark_paper {
        rgba(0x090b10c8)
    } else {
        rgba(0xffffffcc)
    };

    let cross = match tool {
        Tool::Pen => settings.pen_cursor == PenCursor::Crosshair,
        Tool::Highlighter => settings.highlighter_cursor == HighlighterCursor::Crosshair,
        Tool::Eraser => settings.eraser_cursor == EraserCursor::Crosshair,
        _ => false,
    };
    if cross {
        for (width, color) in [(3., halo_col), (1., outline_col)] {
            let mut path = PathBuilder::stroke(px(width));
            for (dx, dy) in [(1., 0.), (-1., 0.), (0., 1.), (0., -1.)] {
                path.move_to(point(px(cx + dx * 4.), px(cy + dy * 4.)));
                path.line_to(point(px(cx + dx * 10.), px(cy + dy * 10.)));
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        }
    }
    match tool {
        Tool::Pen => match settings.pen_cursor {
            PenCursor::Crosshair => {
                paint_filled_dot(center, 2.2, rgb(settings.pen_color), dark_paper, window);
            }
            PenCursor::Pen => {
                // Compact nib cue offset slightly down-right from hotspot.
                let mut nib = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: 1.4,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    miter_limit: 4.0,
                }));
                nib.move_to(point(px(cx + 2.0), px(cy - 2.0)));
                nib.line_to(point(px(cx + 12.0), px(cy - 12.0)));
                nib.line_to(point(px(cx + 15.0), px(cy - 9.0)));
                nib.line_to(point(px(cx + 5.0), px(cy + 1.0)));
                nib.close();
                if let Ok(path) = nib.build() {
                    window.paint_path(path, outline_col);
                }
                paint_filled_dot(center, 2.2, rgb(settings.pen_color), dark_paper, window);
            }
            PenCursor::Circle => {
                let r = (settings.pen_width * zoom * 0.5).max(3.5);
                paint_ring(center, r, dark_paper, window);
            }
            PenCursor::Dot => {
                let r = (settings.pen_width * zoom * 0.5).max(2.5);
                let mut col: Rgba = rgb(settings.pen_color);
                col.a = settings.pen_opacity.clamp(0.15, 1.0);
                paint_filled_dot(center, r, col, dark_paper, window);
            }
        },
        Tool::Highlighter => {
            let h_px = (settings.highlighter_width * zoom).clamp(6.0, 240.0);
            let mut hl_fill = resolve_gpui_highlighter_rgba(
                settings.highlighter_color,
                settings.highlighter_opacity,
                dark_paper,
                settings.highlighter_blend_mode,
            );
            hl_fill.a = (hl_fill.a * 0.45).clamp(0.08, 0.25);

            match settings.highlighter_cursor {
                HighlighterCursor::Crosshair => {
                    paint_filled_dot(center, 2.5, hl_fill, dark_paper, window);
                }
                HighlighterCursor::Circle => {
                    paint_ring(center, h_px * 0.5, dark_paper, window);
                }
                HighlighterCursor::Dot => {
                    paint_filled_dot(center, h_px * 0.5, hl_fill, dark_paper, window);
                }
                HighlighterCursor::Rectangle => {
                    let w_px = (h_px * 0.78).clamp(8.0, 200.0);
                    let rect = Bounds::new(
                        point(px(cx - w_px * 0.5), px(cy - h_px * 0.5)),
                        size(px(w_px), px(h_px)),
                    );
                    window.paint_quad(fill(rect, hl_fill));
                    let mut border =
                        PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                            line_width: 1.2,
                            line_cap: LineCap::Round,
                            line_join: LineJoin::Round,
                            miter_limit: 4.0,
                        }));
                    border.move_to(point(px(cx - w_px * 0.5), px(cy - h_px * 0.5)));
                    border.line_to(point(px(cx + w_px * 0.5), px(cy - h_px * 0.5)));
                    border.line_to(point(px(cx + w_px * 0.5), px(cy + h_px * 0.5)));
                    border.line_to(point(px(cx - w_px * 0.5), px(cy + h_px * 0.5)));
                    border.close();
                    if let Ok(path) = border.build() {
                        window.paint_path(path, outline_col);
                    }
                }
                HighlighterCursor::Chisel => {
                    let w = (h_px * 0.36).clamp(6.0, 120.0);
                    let slant = (h_px * 0.22).max(3.0);
                    let bevel = (w * 0.42).max(2.0);
                    let hw = w * 0.5;
                    let hh = h_px * 0.5;
                    let hs = slant * 0.5;
                    let pts = [
                        point(px(cx - hw + hs), px(cy - hh)),
                        point(px(cx + hw + hs), px(cy - hh + bevel)),
                        point(px(cx + hw - hs), px(cy + hh)),
                        point(px(cx - hw - hs), px(cy + hh - bevel)),
                    ];
                    let mut poly_fill =
                        PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
                            fill_rule: FillRule::NonZero,
                        }));
                    poly_fill.move_to(pts[0]);
                    for &pt in &pts[1..] {
                        poly_fill.line_to(pt);
                    }
                    poly_fill.close();
                    if let Ok(path) = poly_fill.build() {
                        window.paint_path(path, hl_fill);
                    }
                    let mut poly_stroke =
                        PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                            line_width: 1.2,
                            line_cap: LineCap::Round,
                            line_join: LineJoin::Round,
                            miter_limit: 4.0,
                        }));
                    poly_stroke.move_to(pts[0]);
                    for &pt in &pts[1..] {
                        poly_stroke.line_to(pt);
                    }
                    poly_stroke.close();
                    if let Ok(path) = poly_stroke.build() {
                        window.paint_path(path, outline_col);
                    }
                }
            }
        }
        Tool::Eraser => {
            let r = (settings.eraser_radius() * zoom).clamp(4.0, 240.0);
            match settings.eraser_cursor {
                EraserCursor::Circle => {
                    let fill_col = if erasing {
                        rgba(0xef44442c)
                    } else {
                        rgba(0xef444412)
                    };
                    paint_filled_dot(center, r, fill_col, dark_paper, window);
                }
                EraserCursor::Dot => {
                    let dot_r = (r * 0.45).clamp(4.0, 18.0);
                    paint_filled_dot(center, dot_r, rgba(0xef4444cc), dark_paper, window);
                }
                EraserCursor::Crosshair => {
                    paint_filled_dot(center, 2.5, rgba(0xef4444e0), dark_paper, window);
                }
                EraserCursor::Eraser => {
                    // Compact eraser diamond outline + red corner dot.
                    let mut halo =
                        PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                            line_width: 2.6,
                            line_cap: LineCap::Round,
                            line_join: LineJoin::Round,
                            miter_limit: 4.0,
                        }));
                    halo.move_to(point(px(cx + 2.0), px(cy - 1.0)));
                    halo.line_to(point(px(cx + 11.0), px(cy - 10.0)));
                    halo.line_to(point(px(cx + 16.0), px(cy - 5.0)));
                    halo.line_to(point(px(cx + 7.0), px(cy + 4.0)));
                    halo.close();
                    if let Ok(path) = halo.build() {
                        window.paint_path(path, halo_col);
                    }
                    let mut edge =
                        PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                            line_width: 1.4,
                            line_cap: LineCap::Round,
                            line_join: LineJoin::Round,
                            miter_limit: 4.0,
                        }));
                    edge.move_to(point(px(cx + 2.0), px(cy - 1.0)));
                    edge.line_to(point(px(cx + 11.0), px(cy - 10.0)));
                    edge.line_to(point(px(cx + 16.0), px(cy - 5.0)));
                    edge.line_to(point(px(cx + 7.0), px(cy + 4.0)));
                    edge.close();
                    if let Ok(path) = edge.build() {
                        window.paint_path(path, rgba(0xef4444f0));
                    }
                    paint_filled_dot(center, 2.2, rgba(0xef4444f0), dark_paper, window);
                }
            }
        }
        _ => {}
    }
}

impl Render for Editor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.state.is_fullscreen = window.is_fullscreen();
        self.state.dark = self.state.ui.theme_mode.resolve_dark(self.system_dark);
        let dark = self.state.dark;
        let palette =
            ui::Palette::resolve(self.state.ui.palette, dark, self.state.ui.custom_accent);
        let vp = window.viewport_size();
        self.state.window_width = f32::from(vp.width).max(1.);
        self.state.window_height = f32::from(vp.height).max(1.);
        if self.tab.id == 0 && !self.renderer.loading {
            self.state.show_shelf = true;
        }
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
        self.state.builtin_ink = if self.state.active_slot_id.is_some() {
            self.tab.builtin_ink.clone()
        } else {
            self.state.ink.clone()
        };
        self.state.tool = self.state.tool.sanitize_for_read_only(self.tab.read_only);
        if self.tab.read_only {
            self.state.panel = false;
        }
        self.state.can_undo = !self.tab.read_only && self.tab.history.can_undo();
        self.state.dirty = self.tab.dirty();
        self.state.can_redo = !self.tab.read_only && self.tab.history.can_redo();
        self.state.can_jump_back = !self.tab.jumps.is_empty();
        self.state.loading = self.renderer.loading;
        self.state.toast = self.toast.clone();
        self.state.confirm_dialog = self.confirm_dialog.clone();
        self.state.password_view = self.password_view_state(cx);
        if let Some(field) = &self.state.palette_field {
            field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        if let Some(field) = &self.state.shelf_search_field {
            field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        if let Some(field) = &self.state.tool_library_field {
            field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        if let Some(field) = &self.state.profile_form_field {
            field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        if let Some(field) = &self.state.import_json_field {
            field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        if let Some(draft) = &self.state.slot_editor {
            draft
                .label_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
        }
        self.state.outline_rows = if !self.state.show_shelf && self.state.sidebar {
            self.build_outline_rows()
        } else {
            vec![]
        };
        self.state.annotation_items = if !self.state.show_shelf && self.state.sidebar {
            self.build_annotation_items(cx)
        } else {
            vec![]
        };
        self.state.history_entries = if !self.state.show_shelf && self.state.sidebar {
            self.tab.history.timeline()
        } else {
            vec![]
        };
        self.state.search_snapshot = if !self.state.show_shelf
            && self.state.sidebar
            && self.state.sidebar_tab == SidebarTab::Search
        {
            self.search_snapshot(cx)
        } else {
            None
        };

        let viewport_el = if !self.state.show_shelf {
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
                Tool::Pen | Tool::Highlighter | Tool::Eraser => CursorStyle::Crosshair,
            };
            let mut viewport = div()
                .absolute()
                .left(px(self.left()))
                .top(px(self.viewport_top()))
                .w(px(w))
                .h(px(h))
                .overflow_hidden()
                .cursor(cursor)
                .child(ui::backdrop_for(palette, false))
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
            if let Some(overlay) = self.cursor_overlay() {
                viewport = viewport.child(overlay);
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
            Some(viewport)
        } else {
            self.wanted.clear();
            self.state.thumbnails.clear();
            None
        };

        div()
            .relative()
            .size_full()
            .overflow_hidden()
            .font_family(ui::FONT_UI)
            .bg(if self.state.show_shelf {
                palette.backdrop
            } else {
                palette.backdrop_editor
            })
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key))
            .on_key_up(cx.listener(Self::key_up))
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _w, cx| {
                if this.state.toolbar_drag.is_some() {
                    if ev.dragging() {
                        this.move_toolbar_drag(
                            f32::from(ev.position.x),
                            f32::from(ev.position.y),
                            cx,
                        );
                    } else {
                        this.finish_toolbar_drag(cx);
                    }
                    return;
                }
                let auto_hidden = !this.state.show_shelf
                    && (this.state.ui.focus_mode
                        || (this.state.is_fullscreen
                            && this.state.ui.auto_hide_header_in_fullscreen));
                if auto_hidden {
                    let y = f32::from(ev.position.y);
                    if y <= 12.0 {
                        this.set_header_peek(true, cx);
                    } else if this.state.header_peek
                        && y > this.state.ui.metrics().header_h + 18.0
                        && !this.state.tab_dropdown
                        && this.state.tab_menu.is_none()
                        && !this.state.fullscreen_menu
                    {
                        this.set_header_peek(false, cx);
                    }
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _ev: &MouseUpEvent, _w, cx| {
                    if this.state.toolbar_drag.is_some() {
                        this.finish_toolbar_drag(cx);
                    }
                }),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|this, _ev: &MouseUpEvent, _w, cx| {
                    if this.state.toolbar_drag.is_some() {
                        this.finish_toolbar_drag(cx);
                    }
                }),
            )
            .on_drop(cx.listener(|this, paths: &ExternalPaths, w, cx| {
                this.state.tab_dropdown = false;
                this.state.tab_menu = None;
                this.queue.extend(paths.paths().iter().cloned());
                this.open_next(w, cx);
            }))
            .children(viewport_el)
            .child(ui::chrome(self.state.clone(), cx))
    }
}

#[cfg(test)]
mod tests {
    use super::wheel_zoom_factor;
    use gpui::{ScrollDelta, point, px};

    // Run in a separate process under Xvfb. Exercise real GPUI hit-testing,
    // including the unrelated pointer motion that used to cancel live ink.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires a graphical desktop"]
    fn interleaved_tablet_and_mouse_preserve_strokes() {
        use super::*;
        use input::ContactPhase::*;
        let passed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = passed.clone();
        gpui_platform::application().run(move |cx| {
            text::init(cx);
            let task = cx.open_window(WindowOptions::default(), |w, cx| {
                cx.new(|cx| Editor::new(vec![std::path::PathBuf::from("reference/ink.pdf")], w, cx))
            });
            cx.spawn(async move |cx| {
                let handle = task.await.unwrap();
                for _ in 0..100 {
                    cx.background_executor()
                        .timer(Duration::from_millis(100))
                        .await;
                    let ready = handle
                        .update(cx, |this, _, cx| {
                            this.state.tool = Tool::Pen;
                            cx.notify();
                            !this.tab.sizes.is_empty() && this.viewport_width > 0.
                        })
                        .unwrap();
                    if ready {
                        break;
                    }
                }
                cx.background_executor()
                    .timer(Duration::from_millis(200))
                    .await;
                let editor = handle.update(cx, |_, _, cx| cx.entity()).unwrap();
                let handle: AnyWindowHandle = handle.into();
                for i in 0..10 {
                    cx.update(|cx| {
                        handle
                            .update(cx, |_, w, cx| {
                                let (x, y) = {
                                    let e = editor.read(cx);
                                    let (l, t, width, height) = e.tab.view.rect(0);
                                    (
                                        e.left() + l + width * 0.4,
                                        e.viewport_top() + t + height * 0.45 + i as f32 * 3.,
                                    )
                                };
                                let send = |phase, dx, w: &mut Window, cx: &mut App| {
                                    let custom = input::simulate_tip(phase, (x + dx, y), w, cx);
                                    editor.update(cx, |e, cx| {
                                        e.after_tablet_event(42, phase, custom, cx)
                                    });
                                    custom
                                };
                                assert!(send(Hover, 0., w, cx));
                                assert!(send(Down, 0., w, cx));
                                assert!(send(Move, 10., w, cx));
                                w.dispatch_event(
                                    PlatformInput::MouseMove(MouseMoveEvent {
                                        position: point(px(x + 5.), px(y)),
                                        pressed_button: None,
                                        modifiers: Default::default(),
                                    }),
                                    cx,
                                );
                                assert!(editor.read(cx).ink.is_active());
                                assert!(send(Move, 20., w, cx));
                                send(Up, 20., w, cx);
                                assert_eq!(editor.read(cx).tab.history.edits.len(), i + 1);
                                assert!(!input::simulate_tip(Hover, (8., 12.), w, cx));
                            })
                            .unwrap();
                    });
                    cx.background_executor()
                        .timer(Duration::from_millis(30))
                        .await;
                }
                done.store(true, std::sync::atomic::Ordering::SeqCst);
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        assert!(passed.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn discrete_wheel_three_line_notch_is_normalized_and_symmetric() {
        let up = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 3.0))).unwrap();
        let down = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, -3.0))).unwrap();

        assert!((up - 1.15).abs() < 1e-4, "expected ~1.15x, got {up}");
        assert!((up * down - 1.0).abs() < 1e-5, "up*down={}", up * down);

        let half = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 0.5))).unwrap();
        let one = wheel_zoom_factor(ScrollDelta::Lines(point(0.0, 1.0))).unwrap();
        assert!(1.0 < half && half < one && one < up);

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

    #[test]
    fn eraser_breaks_interpolation_on_page_exit_and_never_slashes_across_reentry() {
        use super::step_eraser_points;
        use crate::ink::Vec2;

        let mut last = Some(Vec2::new(8.0, 300.0));
        // Dragging inside the page interpolates from previous point to next point.
        let inside = step_eraser_points(&mut last, Some((4.0, 300.0))).unwrap();
        assert_eq!(inside, vec![Vec2::new(8.0, 300.0), Vec2::new(4.0, 300.0)]);
        assert_eq!(last, Some(Vec2::new(4.0, 300.0)));

        // Leaving the page resets `last` without ending the gesture.
        assert_eq!(step_eraser_points(&mut last, None), None);
        assert_eq!(last, None);

        // Re-entering on the opposite side emits ONLY the re-entry point (no chord across middle!).
        let reentry = step_eraser_points(&mut last, Some((605.0, 300.0))).unwrap();
        assert_eq!(reentry, vec![Vec2::new(605.0, 300.0)]);
        assert_eq!(last, Some(Vec2::new(605.0, 300.0)));

        // Continuing inside the page after re-entry resumes normal sweep interpolation.
        let cont = step_eraser_points(&mut last, Some((598.0, 300.0))).unwrap();
        assert_eq!(cont, vec![Vec2::new(605.0, 300.0), Vec2::new(598.0, 300.0)]);
    }

    #[test]
    fn ink_clamps_to_original_page_bounds_when_pointer_leaves_margin() {
        use super::clamp_to_page_coords;

        let rect = (100.0, 80.0, 612.0, 792.0);
        let size = (612.0, 792.0);
        let zoom = 1.0;

        // Inside page maps identically.
        assert_eq!(
            clamp_to_page_coords(250.0, 200.0, rect, size, zoom),
            Some((150.0, 120.0))
        );
        // 1px outside left margin clamps to x=0 on original page instead of returning None.
        assert_eq!(
            clamp_to_page_coords(99.0, 200.0, rect, size, zoom),
            Some((0.0, 120.0))
        );
        // Far outside right/bottom (e.g., over next page or right backdrop) clamps cleanly.
        assert_eq!(
            clamp_to_page_coords(900.0, 1200.0, rect, size, zoom),
            Some((612.0, 792.0))
        );
        // Zoomed coordinates scale and clamp accurately.
        let zoomed_rect = (50.0, 40.0, 1224.0, 1584.0);
        assert_eq!(
            clamp_to_page_coords(48.0, 240.0, zoomed_rect, size, 2.0),
            Some((0.0, 100.0))
        );
        // Hidden single-page rect `(0,0,0,0)` returns None.
        assert_eq!(
            clamp_to_page_coords(100.0, 100.0, (0.0, 0.0, 0.0, 0.0), size, zoom),
            None
        );
    }
}
