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
        if self.state.color_picker.is_some()
            || self.state.panel
            || self.state.view_menu
            || self.state.fullscreen_menu
            || self.state.tab_dropdown
            || self.state.tab_menu.is_some()
            || self.state.annotation_menu.is_some()
            || self.state.profiles_menu_open
            || self.state.open_group_menu.is_some()
        {
            self.dismiss_color_picker_outside(w, cx);
            self.state.view_menu = false;
            self.state.fullscreen_menu = false;
            self.state.panel = false;
            self.state.tab_dropdown = false;
            self.state.tab_menu = None;
            self.state.annotation_menu = None;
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

    pub(super) fn clamp_local_to_page(&self, page: usize, lx: f32, ly: f32) -> Option<(f32, f32)> {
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

    pub(super) fn local(&self, pos: Point<Pixels>) -> (f32, f32) {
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
                    Edit::Text { card: Some(c), .. } => Some(bidi_isolate(&c.body)),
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
                    locked: edit.is_locked(),
                    history_revision: self.tab.history.revision,
                }
            })
            .collect()
    }

    pub(super) fn collect_page_shape_refs(&self, page: usize) -> (Vec<ReferenceEdge>, Vec<Vec2>) {
        let mut edges = Vec::new();
        let mut verts = Vec::new();
        for edit in &self.tab.history.edits {
            if let Edit::Shape(sh) = edit
                && sh.page == page
            {
                sh.collect_references(&mut verts, &mut edges);
            }
        }
        (edges, verts)
    }

    pub(super) fn draw_modifiers(&self, shift: bool, alt: bool) -> drawing_guides::DrawModifiers {
        drawing_guides::DrawModifiers {
            shift,
            alt,
            ruler_snapped: self.ruler_snap.is_some(),
        }
    }

    fn schedule_hold_timer(&mut self, hold_gen: u64, w: &mut Window, cx: &mut Context<Self>) {
        if self.cards.drawing.is_some() {
            return;
        }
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
                if this.tab.read_only || !this.ink.is_active() || this.ruler_snap.is_some() {
                    return;
                }
                let Some(page) = this.ink.active_page() else {
                    return;
                };
                let mods = this.draw_modifiers(this.shift_held, this.alt_held);
                let guides_on = drawing_guides::guides_active(this.guides, mods.alt);
                let (edges, verts) = if guides_on {
                    this.collect_page_shape_refs(page)
                } else {
                    (Vec::new(), Vec::new())
                };
                if this
                    .ink
                    .try_fire_hold(hold_gen, this.tab.view.zoom, &edges, &verts)
                {
                    if let Some(hold) = this.ink.live_hold_shape_mut() {
                        this.hold_snap_target =
                            drawing_guides::apply_initial_hold_guides_with_geometry(
                                hold,
                                this.guides,
                                this.shape_geometry,
                                mods,
                                &verts,
                                &edges,
                                this.tab.view.zoom,
                            );
                    }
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
        if self.state.annotation_menu.is_some() && matches!(phase, Down | Cancel) {
            self.state.annotation_menu = None;
            cx.notify();
        }
        // A toolbar or other overlay may consume the release. The tip still
        // owns the in-progress canvas gesture until we see its actual Up.
        if self.tablet_owner == Some(id) && matches!(phase, Up | Cancel) {
            if phase == Cancel {
                self.cancel_object_gesture();
                self.ruler.cancel_drag();
                self.release_ruler_edge_capture();
                self.shape_drag = None;
                self.freeform_draw = None;
                self.ink.cancel();
            }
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

    fn right_down(&mut self, event: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.has_modal_overlay() || self.foreign_pointer() {
            return;
        }
        if self.state.input_settings.palm_rejection_enabled && input::is_palm_rejected() {
            return;
        }
        self.flush_properties_inspector_drafts(cx);
        let had_active_gesture = self.pan.is_some()
            || self.moving_object()
            || self.has_active_select_gesture()
            || self.ruler.is_dragging()
            || self.shape_drag.is_some()
            || self.polygon_draw.is_some()
            || self.freeform_draw.is_some()
            || self.ink.is_active()
            || self.eraser_page.is_some()
            || self.selection.as_ref().is_some_and(|s| s.dragging);
        let active_tablet = self.tablet_owner.is_some()
            || input::pressure().is_some()
            || (input::has_active_pen() && self.state.tool.is_ink_configurable());
        let had_overlay = self.dismiss_overlays(w, cx);
        self.cancel();
        if had_active_gesture || active_tablet || had_overlay {
            cx.notify();
            return;
        }
        if self.tab.read_only || self.tab.sizes.is_empty() || self.state.show_shelf {
            cx.notify();
            return;
        }
        self.focus.focus(w, cx);
        let (lx, ly) = self.local(event.position);
        let Some((page, x, y)) = self.tab.view.hit(lx, ly) else {
            cx.notify();
            return;
        };

        let outcome = objects::handle_context_right_click(
            &mut self.object,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
            page,
            x,
            y,
            self.tab.view.zoom,
        );
        let paste_label = self.context_menu_paste_label(cx);
        let page_selectable_count =
            selection_actions::count_selectable_annotations_on_page(&self.tab.history.edits, page);
        let selected_count = match outcome {
            objects::RightClickHitOutcome::Ignore => {
                cx.notify();
                return;
            }
            objects::RightClickHitOutcome::Selection { selected_count } => selected_count,
            objects::RightClickHitOutcome::EmptyArea => 0,
        };

        self.selection = None;
        if selected_count > 0
            && (!self.state.tool.is_selection_tool() || self.state.text_only_selection)
        {
            if self.state.active_slot_id.take().is_some() {
                self.state.ink = self.tab.builtin_ink.clone();
            }
            self.prev_non_hand_tool = Some(Tool::Select);
            self.prev_non_hand_text_only = false;
            self.space_hold_active = false;
            self.state.tool = Tool::Select;
            self.state.text_only_selection = false;
        }
        self.state.annotation_menu = Some(AnnotationContextMenu {
            x: f32::from(event.position.x),
            y: f32::from(event.position.y),
            tab_uid: self.tab.uid,
            revision: self.tab.history.revision,
            page,
            page_point: Vec2::new(x, y),
            selected_count,
            page_selectable_count,
            paste_label,
        });
        cx.notify();
    }

    fn down(&mut self, event: &MouseDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading || self.has_modal_overlay() || self.foreign_pointer() {
            return;
        }
        if self.state.input_settings.palm_rejection_enabled && input::is_palm_rejected() {
            return;
        }
        self.shift_held = event.modifiers.shift;
        self.alt_held = event.modifiers.alt;
        self.flush_properties_inspector_drafts(cx);
        self.focus.focus(w, cx);
        if self.dismiss_overlays(w, cx) {
            self.cancel_preserving_polygon();
            self.hover_pos = Some(event.position);
            self.refresh_polygon_preview();
            cx.notify();
            return;
        }
        if !self.tab.read_only && self.state.tool == Tool::Polygon {
            self.cancel_preserving_polygon();
        } else {
            self.cancel();
        }
        self.hover_pos = Some(event.position);

        let (lx, ly) = self.local(event.position);
        if self.is_ruler_visible()
            && let Some(hit) = self.ruler.hit_test(lx, ly)
        {
            self.ruler.begin_drag(hit, lx, ly);
            self.tablet_owner = input::tablet_event_id();
            cx.notify();
            return;
        }

        let mut tool = self.state.tool.sanitize_for_read_only(self.tab.read_only);
        // Stylus inverted/barrel eraser auto-latches eraser for this stroke only (`INP-03`).
        if !self.tab.read_only
            && self.state.input_settings.stylus_inverted_eraser_enabled
            && input::is_eraser()
        {
            tool = Tool::Eraser;
        }
        if tool != Tool::Polygon {
            self.polygon_draw = None;
        }
        if tool == Tool::Polygon
            && let Some(active_page) = self.polygon_draw.as_ref().map(|p| p.page)
        {
            if let Some((page, x, y)) = self.tab.view.hit(lx, ly)
                && page == active_page
            {
                self.stroke_tool = Some(Tool::Polygon);
                self.tablet_owner = input::tablet_event_id();
                input::use_tool_cursor();
                if event.click_count >= 2 {
                    if let Some(shape) = self
                        .polygon_draw
                        .take()
                        .and_then(drawing_guides::PolygonDrawSession::finish)
                    {
                        self.commit(Edit::Shape(shape));
                    }
                    cx.notify();
                    return;
                }
                let (edges, verts) = self.collect_page_shape_refs(page);
                let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                let outcome = self
                    .polygon_draw
                    .as_mut()
                    .unwrap()
                    .add_vertex_at_with_geometry(
                        Vec2::new(x, y),
                        self.guides,
                        self.shape_geometry,
                        mods,
                        &verts,
                        &edges,
                        self.tab.view.zoom,
                    );
                if outcome == drawing_guides::PolygonClickOutcome::Closed
                    && let Some(shape) = self
                        .polygon_draw
                        .take()
                        .and_then(drawing_guides::PolygonDrawSession::finish)
                {
                    self.commit(Edit::Shape(shape));
                }
                cx.notify();
                return;
            }
            self.polygon_draw = None;
        }
        self.stroke_tool = Some(tool);
        if (tool.is_ink_configurable() || tool.is_shape())
            && !self.tab.read_only
            && !self.tab.sizes.is_empty()
        {
            self.tablet_owner = input::tablet_event_id();
            input::use_tool_cursor();
        }

        let (eff_lx, eff_ly) = if !self.tab.read_only && self.is_ruler_visible() {
            if let Some((session, rx, ry)) = self.ruler.try_begin_edge_capture(
                tool,
                lx,
                ly,
                self.tab.view.zoom,
                &self.state.ink,
                &self.state.shape,
                &self.guides,
                event.modifiers.alt,
            ) {
                self.ruler_snap = Some(session);
                (rx, ry)
            } else {
                (lx, ly)
            }
        } else {
            (lx, ly)
        };
        let sx = self.left() + eff_lx;
        let sy = self.viewport_top() + eff_ly;
        let now_ms = input::monotonic_ms();

        if !tool.is_selection_tool() || self.state.text_only_selection {
            self.clear_object_selection();
        }

        if let Some(pos) = self.tab.view.hit(eff_lx, eff_ly)
            && self.card_hit(pos, event.click_count, w, cx)
        {
            return;
        }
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
        } else if let Some((page, x, y)) = self.tab.view.hit(eff_lx, eff_ly) {
            match tool {
                Tool::Rectangle | Tool::Ellipse | Tool::Line | Tool::Arrow | Tool::Polygon => {
                    let (edges, verts) = self.collect_page_shape_refs(page);
                    let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                    self.shape_drag = Some(drawing_guides::ShapeDrag::begin_with_geometry(
                        page,
                        tool,
                        Vec2::new(x, y),
                        self.state.shape,
                        self.guides,
                        self.shape_geometry,
                        mods,
                        &verts,
                        &edges,
                        self.tab.view.zoom,
                    ));
                }
                Tool::FreeformShape if !self.tab.read_only => {
                    let (edges, verts) = self.collect_page_shape_refs(page);
                    let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                    self.freeform_draw =
                        Some(drawing_guides::FreeformDrawSession::begin_with_geometry(
                            page,
                            Vec2::new(x, y),
                            self.state.shape,
                            self.guides,
                            self.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            self.tab.view.zoom,
                        ));
                }
                Tool::Select => match self.begin_select_down(page, x, y, event.modifiers) {
                    objects::SelectDownOutcome::HandledObject { capture_tablet } => {
                        self.selection = None;
                        if capture_tablet {
                            self.tablet_owner = input::tablet_event_id();
                        }
                    }
                    objects::SelectDownOutcome::StartPdfText => {
                        self.tablet_owner = input::tablet_event_id();
                        self.selection = Some(Selection {
                            page,
                            start: (x, y),
                            end: (x, y),
                            dragging: true,
                            hit: None,
                        });
                        self.update_selection();
                    }
                },
                Tool::Lasso if !self.tab.read_only => {
                    match self.begin_lasso_down(page, x, y, event.modifiers) {
                        objects::SelectDownOutcome::HandledObject { capture_tablet } => {
                            self.selection = None;
                            if capture_tablet {
                                self.tablet_owner = input::tablet_event_id();
                            }
                        }
                        objects::SelectDownOutcome::StartPdfText => {}
                    }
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
                    ) && self.ruler_snap.is_none()
                    {
                        self.schedule_hold_timer(hold_gen, w, cx);
                    }
                }
                Tool::Highlighter if !self.tab.read_only => {
                    let mut hl_settings = self.state.ink.clone();
                    if self.ruler_snap.is_some() {
                        hl_settings.highlighter_straight_line = false;
                    }
                    self.ink.begin_highlighter(
                        page,
                        x,
                        y,
                        sx,
                        sy,
                        self.tab.view.zoom,
                        now_ms,
                        &hl_settings,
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
                Tool::Text | Tool::StickyNote | Tool::Link if !self.tab.read_only => {
                    self.open_card((page, x, y), None, w, cx);
                }
                Tool::Link
                | Tool::StickyNote
                | Tool::Lasso
                | Tool::Pen
                | Tool::Highlighter
                | Tool::Eraser
                | Tool::FreeformShape
                | Tool::Text
                | Tool::Hand => {}
            }
        } else {
            self.release_ruler_edge_capture();
            if tool.is_selection_tool() && !self.state.text_only_selection {
                let allow_outer_handle = if tool == Tool::Lasso {
                    !event.modifiers.shift
                        && !event.modifiers.control
                        && !event.modifiers.platform
                        && !event.modifiers.alt
                } else {
                    !event.modifiers.control && !event.modifiers.platform && !event.modifiers.alt
                };
                let grabbed_outer_handle = if !self.tab.read_only
                    && allow_outer_handle
                    && let Some(sel) = self.object.as_mut()
                    && sel.revision == self.tab.history.revision
                {
                    let (left, top, _, _) = self.tab.view.rect(sel.page);
                    let zoom = self.tab.view.zoom;
                    if zoom.is_finite() && zoom > 0.0 {
                        let px_pt = (lx - left) / zoom;
                        let py_pt = (ly - top) / zoom;
                        if let Some(handle) = sel.hit_selection_handle(
                            &self.tab.history.edits,
                            sel.page,
                            px_pt,
                            py_pt,
                            zoom,
                        ) {
                            let started = match handle {
                                crate::document::SelectionHandle::Rotate => sel.begin_rotate(
                                    &self.tab.history.edits,
                                    px_pt,
                                    py_pt,
                                    event.modifiers.shift,
                                ),
                                crate::document::SelectionHandle::Resize(rh) => sel.begin_resize(
                                    &self.tab.history.edits,
                                    rh,
                                    px_pt,
                                    py_pt,
                                    event.modifiers.shift,
                                ),
                                crate::document::SelectionHandle::Endpoint(ep) => sel
                                    .begin_endpoint(
                                        &self.tab.history.edits,
                                        ep,
                                        px_pt,
                                        py_pt,
                                        event.modifiers.shift,
                                    ),
                                crate::document::SelectionHandle::Vertex(idx) => sel
                                    .begin_vertex_with_rect_lock(
                                        &self.tab.history.edits,
                                        idx,
                                        px_pt,
                                        py_pt,
                                        event.modifiers.shift,
                                        self.state.rect_corner_lock_mode,
                                    ),
                            };
                            if started {
                                self.selection = None;
                                self.tablet_owner = input::tablet_event_id();
                            }
                            started
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !grabbed_outer_handle
                    && !(event.modifiers.shift
                        || event.modifiers.control
                        || event.modifiers.platform
                        || event.modifiers.alt)
                {
                    self.clear_object_selection();
                    self.selection = None;
                }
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

        self.shift_held = event.modifiers.shift;
        self.alt_held = event.modifiers.alt;

        if !event.dragging() {
            if self.tablet_owner.is_some() {
                return;
            }
            let had_active = self.pan.is_some()
                || self.moving_object()
                || self.has_active_select_gesture()
                || self.ruler.is_dragging()
                || self.shape_drag.is_some()
                || self.freeform_draw.is_some()
                || self.ink.is_active()
                || self.eraser_page.is_some()
                || self.selection.as_ref().is_some_and(|s| s.dragging);
            if had_active {
                self.cancel_preserving_polygon();
            }
            let mut polygon_hover_updated = false;
            if !has_overlay
                && !self.tab.read_only
                && self.state.tool == Tool::Polygon
                && let Some(active_page) = self.polygon_draw.as_ref().map(|p| p.page)
            {
                let (lx, ly) = self.local(event.position);
                if let Some((page, x, y)) = self.tab.view.hit(lx, ly)
                    && page == active_page
                {
                    let (edges, verts) = self.collect_page_shape_refs(page);
                    let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                    if let Some(poly) = self.polygon_draw.as_mut() {
                        poly.update_cursor_with_geometry(
                            Vec2::new(x, y),
                            self.guides,
                            self.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            self.tab.view.zoom,
                        );
                        polygon_hover_updated = true;
                    }
                }
            }
            let prev_ruler_cursor = if self.is_ruler_visible() && !has_overlay {
                self.hover_pos
                    .map(|p| self.local(p))
                    .and_then(|(x, y)| self.ruler.hover_cursor(x, y))
            } else {
                None
            };
            let next_hover = if has_overlay {
                None
            } else {
                Some(event.position)
            };
            let next_ruler_cursor = if self.is_ruler_visible() && !has_overlay {
                next_hover
                    .map(|p| self.local(p))
                    .and_then(|(x, y)| self.ruler.hover_cursor(x, y))
            } else {
                None
            };
            let show_cursor_preview = !self.tab.read_only
                && !self.tab.sizes.is_empty()
                && next_ruler_cursor.is_none()
                && (self.state.tool.is_ink_configurable()
                    || (self.state.input_settings.stylus_inverted_eraser_enabled
                        && input::is_eraser()));
            if show_cursor_preview && !has_overlay {
                input::use_tool_cursor();
            }
            if self.hover_pos != next_hover
                && (show_cursor_preview
                    || had_active
                    || polygon_hover_updated
                    || prev_ruler_cursor != next_ruler_cursor)
            {
                self.hover_pos = next_hover;
                cx.notify();
            } else {
                self.hover_pos = next_hover;
                if had_active || polygon_hover_updated || prev_ruler_cursor != next_ruler_cursor {
                    cx.notify();
                }
            }
            return;
        }

        if self.tablet_owner.is_some()
            && !self.moving_object()
            && !self.has_active_select_gesture()
            && !self.ruler.is_dragging()
        {
            input::use_tool_cursor();
        }
        self.hover_pos = Some(event.position);

        if self.ruler.is_dragging() {
            let (vw, vh) = self.dimensions(w);
            let (lx, ly) = self.local(event.position);
            self.ruler
                .update_drag(lx, ly, vw, vh, &self.guides, event.modifiers.alt);
            cx.notify();
            return;
        } else if self.moving_object() {
            self.drag_object(event.position, event.modifiers.shift, event.modifiers.alt);
        } else if self.has_active_select_gesture() {
            self.drag_select_gesture(event.position);
        } else if self.selection.as_ref().is_some_and(|s| s.dragging) {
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
        } else if let Some(active_page) = self.polygon_draw.as_ref().map(|p| p.page) {
            if self.tab.read_only {
                self.cancel();
            } else {
                let (lx, ly) = self.local(event.position);
                if let Some((x, y)) = self.clamp_local_to_page(active_page, lx, ly) {
                    let (edges, verts) = self.collect_page_shape_refs(active_page);
                    let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                    if let Some(poly) = self.polygon_draw.as_mut() {
                        poly.update_cursor_with_geometry(
                            Vec2::new(x, y),
                            self.guides,
                            self.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            self.tab.view.zoom,
                        );
                    }
                }
            }
        } else if let Some(freeform_page) = self.freeform_draw.as_ref().map(|f| f.page) {
            if self.tab.read_only {
                self.cancel();
            } else {
                let (lx, ly) = self.local(event.position);
                if let Some((x, y)) = self.clamp_local_to_page(freeform_page, lx, ly) {
                    let (edges, verts) = self.collect_page_shape_refs(freeform_page);
                    let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                    if let Some(freeform) = self.freeform_draw.as_mut() {
                        freeform.push_point_with_geometry(
                            Vec2::new(x, y),
                            self.guides,
                            self.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            self.tab.view.zoom,
                        );
                    }
                }
            }
        } else if let Some(drag_page) = self.shape_drag.as_ref().map(|d| d.page) {
            let (lx, ly) = self.local(event.position);
            let (eff_lx, eff_ly) = if let Some(session) = self.ruler_snap {
                self.ruler
                    .project_session_point(session, lx, ly, &self.guides)
            } else {
                (lx, ly)
            };
            if let Some((x, y)) = self.clamp_local_to_page(drag_page, eff_lx, eff_ly) {
                let (edges, verts) = self.collect_page_shape_refs(drag_page);
                let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                if let Some(drag) = self.shape_drag.as_mut() {
                    drag.update_with_geometry(
                        Vec2::new(x, y),
                        self.guides,
                        self.shape_geometry,
                        mods,
                        &verts,
                        &edges,
                        self.tab.view.zoom,
                    );
                }
            }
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
                let (eff_lx, eff_ly) = if let Some(session) = self.ruler_snap {
                    self.ruler
                        .project_session_point(session, lx, ly, &self.guides)
                } else {
                    (lx, ly)
                };
                if let Some((x, y)) = self.clamp_local_to_page(page, eff_lx, eff_ly) {
                    let (left, top, _, _) = self.tab.view.rect(page);
                    let zoom = self.tab.view.zoom;
                    let sx = self.left() + left + x * zoom;
                    let sy = self.viewport_top() + top + y * zoom;
                    let now_ms = input::monotonic_ms();
                    if self.ink.is_hold_snapped() {
                        let (edges, verts) = self.collect_page_shape_refs(page);
                        let mods = self.draw_modifiers(event.modifiers.shift, event.modifiers.alt);
                        if let Some(hold) = self.ink.live_hold_shape_mut() {
                            self.hold_snap_target =
                                drawing_guides::step_hold_shape_adjust_with_geometry(
                                    hold,
                                    Vec2::new(x, y),
                                    self.guides,
                                    self.shape_geometry,
                                    mods,
                                    &verts,
                                    &edges,
                                    zoom,
                                );
                        }
                    } else if let Some(new_hold_gen) = self.ink.extend_detailed(
                        x,
                        y,
                        sx,
                        sy,
                        zoom,
                        now_ms,
                        event.modifiers.shift && self.ruler_snap.is_none(),
                        input::pressure(),
                        input::tilt(),
                        &[],
                        &[],
                    ) && self.ruler_snap.is_none()
                    {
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
        self.hold_snap_target = None;
        self.pan = None;
        self.stroke_tool = None;
        self.ruler.finish_drag();
        self.release_ruler_edge_capture();
        if let Some(s) = &mut self.selection {
            s.dragging = false;
        }
        self.finish_select_gesture();
        self.finish_object();
        let drag = self.shape_drag.take();
        let freeform = self.freeform_draw.take();
        self.tablet_owner = None;
        if self.tab.read_only {
            self.ink.cancel();
            self.polygon_draw = None;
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
        if let Some(freeform) = freeform
            && let Some(action) = drawing_guides::resolve_freeform_commit(
                freeform,
                &self.tab.history.edits,
                self.guides,
                self.shape_geometry,
                self.tab.view.zoom,
            )
        {
            match action {
                drawing_guides::LineCommitAction::AddNew(edit) => self.commit(edit),
                drawing_guides::LineCommitAction::ReplaceExisting {
                    remove_indices,
                    edit,
                } => {
                    if !self
                        .tab
                        .history
                        .replace_edits_with_single(&remove_indices, edit.clone())
                    {
                        self.commit(edit);
                    } else {
                        self.prune_unreachable_boxes();
                    }
                }
            }
        }
        if let Some(drag) = drag {
            if drag.tool == Tool::Polygon && !drag.moved_beyond_click {
                self.polygon_draw = Some(drawing_guides::PolygonDrawSession::start(
                    drag.page, drag.start, drag.style,
                ));
            } else if let Some(shape) = drag.stroke() {
                if matches!(drag.tool, Tool::Line | Tool::Arrow)
                    && drawing_guides::effective_connect_lines_for_tool(
                        drag.tool,
                        self.guides,
                        self.shape_geometry,
                        drag.last_mods,
                    )
                {
                    match drawing_guides::resolve_line_arrow_commit(
                        shape,
                        &self.tab.history.edits,
                        self.tab.view.zoom,
                    ) {
                        drawing_guides::LineCommitAction::AddNew(edit) => self.commit(edit),
                        drawing_guides::LineCommitAction::ReplaceExisting {
                            remove_indices,
                            edit,
                        } => {
                            if !self
                                .tab
                                .history
                                .replace_edits_with_single(&remove_indices, edit.clone())
                            {
                                self.commit(edit);
                            } else {
                                self.prune_unreachable_boxes();
                            }
                        }
                    }
                } else {
                    self.commit(Edit::Shape(shape));
                }
            }
        }
        if let Some(index) = self.cards.drawing.take() {
            if let Some(stroke) = self.ink.finish() {
                self.add_note_ink(index, stroke)
            }
            return;
        }
        if let Some(finished) = self.ink.finish_detailed() {
            match finished {
                FinishedInk::Stroke(stroke) => self.commit(Edit::Ink(stroke)),
                FinishedInk::SnappedShape { raw_stroke, shape } => {
                    let mods = self.draw_modifiers(self.shift_held, self.alt_held);
                    let snapped_open_tool = match shape.shape {
                        crate::ink::FittedShape::Line { .. } => Some(Tool::Line),
                        crate::ink::FittedShape::Arrow { .. } => Some(Tool::Arrow),
                        _ => None,
                    };
                    if let Some(open_tool) = snapped_open_tool
                        && drawing_guides::effective_connect_lines_for_tool(
                            open_tool,
                            self.guides,
                            self.shape_geometry,
                            mods,
                        )
                    {
                        match drawing_guides::resolve_line_arrow_commit(
                            shape.clone(),
                            &self.tab.history.edits,
                            self.tab.view.zoom,
                        ) {
                            drawing_guides::LineCommitAction::AddNew(Edit::Shape(snapped)) => {
                                self.tab.history.push_hold_shape(raw_stroke, snapped);
                            }
                            drawing_guides::LineCommitAction::ReplaceExisting {
                                remove_indices,
                                edit: Edit::Shape(merged),
                            } => {
                                if !self.tab.history.push_hold_connected_shape(
                                    raw_stroke.clone(),
                                    &remove_indices,
                                    merged.clone(),
                                ) {
                                    self.tab.history.push_hold_shape(raw_stroke, merged);
                                }
                            }
                            _ => self.tab.history.push_hold_shape(raw_stroke, shape),
                        }
                    } else {
                        self.tab.history.push_hold_shape(raw_stroke, shape);
                    }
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
        if self.tablet_owner.is_none() {
            self.drag_object(event.position, event.modifiers.shift, event.modifiers.alt);
            self.drag_select_gesture(event.position);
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
        if self.moving_object()
            || self.has_active_select_gesture()
            || self.ruler.is_dragging()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
            || self.ink.is_active()
            || self.eraser_page.is_some()
            || self.has_menu_or_modal_overlay()
        {
            return;
        }
        let (x, y) = self.local(p);
        self.tab.view.zoom_at(self.tab.view.zoom * factor, x, y);
        self.hover_pos = Some(p);
        self.refresh_polygon_preview();
        cx.notify();
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.moving_object()
            || self.has_active_select_gesture()
            || self.ruler.is_dragging()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
            || self.ink.is_active()
            || self.eraser_page.is_some()
            || self.has_menu_or_modal_overlay()
        {
            return;
        }
        if self.is_ruler_visible()
            && !event.modifiers.control
            && !event.modifiers.alt
            && !event.modifiers.platform
        {
            let (lx, ly) = self.local(event.position);
            if self.ruler.hit_test(lx, ly).is_some()
                && self
                    .ruler
                    .rotate_by_wheel(event.delta, event.modifiers.shift)
            {
                cx.notify();
                return;
            }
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
            self.hover_pos = Some(event.position);
            self.refresh_polygon_preview();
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
        let selected = (!self.tab.read_only)
            .then(|| {
                self.object
                    .as_ref()
                    .filter(|s| s.page == page && s.revision == self.tab.history.revision)
                    .cloned()
            })
            .flatten();
        let active_gesture = (!self.tab.read_only)
            .then(|| {
                self.select_gesture
                    .as_ref()
                    .filter(|g| g.page() == page)
                    .cloned()
            })
            .flatten();
        let selected_for_canvas = selected.clone();
        let active_vertex_preview = selected_for_canvas
            .as_ref()
            .and_then(|s| s.active_vertex_or_endpoint_preview(&self.tab.history.edits));
        let active_resize = selected_for_canvas
            .as_ref()
            .and_then(objects::ObjectSelection::active_resize_transform);
        let active_rotate = selected_for_canvas
            .as_ref()
            .and_then(objects::ObjectSelection::active_rotation_preview);
        let active_move = selected_for_canvas
            .as_ref()
            .map_or((0., 0.), objects::ObjectSelection::active_move_offset);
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

                let is_selected = |index: usize| {
                    selected_for_canvas
                        .as_ref()
                        .is_some_and(|s| s.contains_index(index))
                };
                // Borrow the sorted indices at paint time. Avoid cloning the selection
                // each frame or scanning it for every annotation during color drags.
                let active_color_preview = editor.state.color_picker.as_ref().and_then(|picker| {
                    if let ColorPickerResolvedTarget::Selection {
                        tab_uid,
                        revision,
                        page: target_page,
                        indices,
                    } = &picker.target
                        && !editor.tab.read_only
                        && *tab_uid == editor.tab.uid
                        && *revision == editor.tab.history.revision
                        && *target_page == page
                    {
                        Some((picker.current_color, indices.as_slice()))
                    } else {
                        None
                    }
                });
                let preview_color_for = |index: usize| {
                    active_color_preview
                        .filter(|(_, indices)| indices.binary_search(&index).is_ok())
                        .map(|(color, _)| color)
                };
                let active_fill_color_preview =
                    editor.state.color_picker.as_ref().and_then(|picker| {
                        picker.active_selection_fill_preview(
                            editor.tab.read_only,
                            editor.tab.uid,
                            editor.tab.history.revision,
                            page,
                        )
                    });
                let preview_fill_color_for = |index: usize| {
                    active_fill_color_preview
                        .filter(|(_, indices)| indices.binary_search(&index).is_ok())
                        .map(|(color, _)| color)
                };
                // Borrow any live width/opacity/fill-opacity/corner-radius slider drag preview
                // directly without cloning indices or rebuilding outlines on idle repaints.
                let active_style_preview =
                    editor
                        .state
                        .selection_style_preview
                        .as_ref()
                        .filter(|preview| {
                            !editor.tab.read_only
                                && preview.tab_uid == editor.tab.uid
                                && preview.revision == editor.tab.history.revision
                                && preview.page == page
                        });
                let preview_style_for = |index: usize| {
                    active_style_preview
                        .filter(|preview| preview.indices.binary_search(&index).is_ok())
                };
                let shape_effective_style = |index: usize, shape: &crate::ink::ShapeStroke| {
                    let preview_fill_col = preview_fill_color_for(index);
                    let style_hit = preview_style_for(index);
                    let preview_fill_op = style_hit.and_then(|p| p.fill_opacity);
                    let preview_corner = style_hit.and_then(|p| p.corner_radius);
                    if preview_fill_col.is_some()
                        || preview_fill_op.is_some()
                        || preview_corner.is_some()
                    {
                        shape_selection_style::resolve_shape_preview_style(
                            shape,
                            preview_fill_col,
                            preview_fill_op,
                            preview_corner,
                        )
                    } else {
                        shape.style
                    }
                };
                let moved_origin = point(
                    origin.x + px(active_move.0 * zoom),
                    origin.y + px(active_move.1 * zoom),
                );
                let live_drag_shape = editor
                    .shape_drag
                    .as_ref()
                    .filter(|d| d.page == page)
                    .and_then(drawing_guides::ShapeDrag::stroke);
                let paint_shape_entry =
                    |index: usize, shape: &crate::ink::ShapeStroke, window: &mut Window| {
                        let preview_col = preview_color_for(index);
                        let preview_fill_col = preview_fill_color_for(index);
                        let style_hit = preview_style_for(index);
                        if preview_col.is_some()
                            || preview_fill_col.is_some()
                            || style_hit.is_some()
                        {
                            let eff_col = preview_col.unwrap_or(shape.color);
                            let eff_w = style_hit.and_then(|p| p.width).unwrap_or(shape.width);
                            let eff_op = style_hit.and_then(|p| p.opacity).unwrap_or(shape.opacity);
                            let eff_style = shape_effective_style(index, shape);
                            shape.paint_full_style_preview(
                                origin, zoom, eff_col, eff_w, eff_op, eff_style, dark_paper, window,
                            );
                        } else if is_selected(index) {
                            if let Some(Edit::Shape(preview_shape)) = active_vertex_preview.as_ref()
                            {
                                preview_shape.paint(origin, zoom, dark_paper, window);
                            } else if let Some((pivot, delta)) = active_rotate {
                                shape.paint_rotated_preview(
                                    origin, zoom, pivot, delta, dark_paper, window,
                                );
                            } else if let Some(t) = active_resize {
                                crate::document::transform_shape_stroke(shape, t)
                                    .paint(origin, zoom, dark_paper, window);
                            } else {
                                shape.paint(moved_origin, zoom, dark_paper, window);
                            }
                        } else {
                            shape.paint(origin, zoom, dark_paper, window);
                        }
                    };
                // 3. Dedicated Highlighter layer (always beneath pen strokes & shapes) (`INK-06`)
                for (index, edit) in editor.tab.history.edits.iter().enumerate() {
                    match edit {
                        Edit::Ink(stroke) if stroke.page == page && stroke.is_highlighter() => {
                            let preview_col = preview_color_for(index);
                            let style_hit = preview_style_for(index);
                            if preview_col.is_some() || style_hit.is_some() {
                                let eff_col = preview_col.unwrap_or_else(|| stroke.color());
                                let eff_op = style_hit
                                    .and_then(|p| p.opacity)
                                    .unwrap_or_else(|| stroke.opacity());
                                let eff_outline = style_hit.and_then(|p| p.outline_for(index));
                                stroke.paint_style_preview(
                                    origin,
                                    zoom,
                                    eff_col,
                                    eff_op,
                                    eff_outline,
                                    dark_paper,
                                    window,
                                );
                            } else if is_selected(index) {
                                if let Some((pivot, delta)) = active_rotate {
                                    stroke.paint_rotated_preview(
                                        origin, zoom, pivot, delta, dark_paper, window,
                                    );
                                } else if let Some(t) = active_resize {
                                    stroke.paint_transformed(
                                        origin, zoom, t.dx, t.dy, t.scale_x, t.scale_y, t.origin_x,
                                        t.origin_y, dark_paper, window,
                                    );
                                } else {
                                    stroke.paint(moved_origin, zoom, dark_paper, window);
                                }
                            } else {
                                stroke.paint(origin, zoom, dark_paper, window);
                            }
                        }
                        Edit::Shape(shape)
                            if shape.page == page
                                && shape.shape.is_closed_shape()
                                && shape_effective_style(index, shape).highlight_mode =>
                        {
                            paint_shape_entry(index, shape, window);
                        }
                        _ => {}
                    }
                }
                if let Some(shape) = live_drag_shape.as_ref().filter(|s| s.is_highlight_mode()) {
                    shape.paint(origin, zoom, dark_paper, window);
                }
                if let Some(poly) = editor
                    .polygon_draw
                    .as_ref()
                    .filter(|p| p.page == page && p.is_highlight_mode())
                {
                    drawing_guides::paint_polygon_session_body(
                        poly, origin, zoom, dark_paper, window,
                    );
                }
                if let Some(freeform) = editor
                    .freeform_draw
                    .as_ref()
                    .filter(|f| f.page == page && f.is_highlight_mode())
                {
                    drawing_guides::paint_freeform_session_body(
                        freeform, origin, zoom, dark_paper, window,
                    );
                }
                if editor.cards.drawing.is_none() && editor.ink.is_live_highlighter_on(page) {
                    editor
                        .ink
                        .paint_live_highlighter(page, origin, zoom, dark_paper, window);
                }

                // 4. Pen & Snapped Shape layer (`INK-01..INK-05`)
                for (index, edit) in editor.tab.history.edits.iter().enumerate() {
                    match edit {
                        Edit::Ink(stroke) if stroke.page == page && !stroke.is_highlighter() => {
                            let preview_col = preview_color_for(index);
                            let style_hit = preview_style_for(index);
                            if preview_col.is_some() || style_hit.is_some() {
                                let eff_col = preview_col.unwrap_or_else(|| stroke.color());
                                let eff_op = style_hit
                                    .and_then(|p| p.opacity)
                                    .unwrap_or_else(|| stroke.opacity());
                                let eff_outline = style_hit.and_then(|p| p.outline_for(index));
                                stroke.paint_style_preview(
                                    origin,
                                    zoom,
                                    eff_col,
                                    eff_op,
                                    eff_outline,
                                    dark_paper,
                                    window,
                                );
                            } else if is_selected(index) {
                                if let Some((pivot, delta)) = active_rotate {
                                    stroke.paint_rotated_preview(
                                        origin, zoom, pivot, delta, dark_paper, window,
                                    );
                                } else if let Some(t) = active_resize {
                                    stroke.paint_transformed(
                                        origin, zoom, t.dx, t.dy, t.scale_x, t.scale_y, t.origin_x,
                                        t.origin_y, dark_paper, window,
                                    );
                                } else {
                                    stroke.paint(moved_origin, zoom, dark_paper, window);
                                }
                            } else {
                                stroke.paint(origin, zoom, dark_paper, window);
                            }
                        }
                        Edit::Shape(shape)
                            if shape.page == page
                                && !(shape.shape.is_closed_shape()
                                    && shape_effective_style(index, shape).highlight_mode) =>
                        {
                            paint_shape_entry(index, shape, window);
                        }
                        _ => {}
                    }
                }
                if let Some(shape) = live_drag_shape.as_ref().filter(|s| !s.is_highlight_mode()) {
                    shape.paint(origin, zoom, dark_paper, window);
                }
                if let Some(drag) = editor.shape_drag.as_ref().filter(|d| d.page == page) {
                    drawing_guides::paint_shape_drag_overlays(
                        drag,
                        editor.guides,
                        editor.alt_held,
                        origin,
                        zoom,
                        window,
                    );
                }
                if let Some(poly) = editor.polygon_draw.as_ref().filter(|p| p.page == page) {
                    if !poly.is_highlight_mode() {
                        drawing_guides::paint_polygon_session_body(
                            poly, origin, zoom, dark_paper, window,
                        );
                    }
                    drawing_guides::paint_polygon_session_overlays(
                        poly,
                        editor.guides,
                        editor.alt_held,
                        origin,
                        zoom,
                        window,
                    );
                }
                if let Some(freeform) = editor.freeform_draw.as_ref().filter(|f| f.page == page) {
                    if !freeform.is_highlight_mode() {
                        drawing_guides::paint_freeform_session_body(
                            freeform, origin, zoom, dark_paper, window,
                        );
                    }
                    drawing_guides::paint_freeform_session_overlays(
                        freeform,
                        editor.guides,
                        editor.alt_held,
                        origin,
                        zoom,
                        window,
                    );
                }
                if editor.cards.drawing.is_none() && editor.ink.is_live_pen_on(page) {
                    editor
                        .ink
                        .paint_live_pen_filtered(page, origin, zoom, window, |g| {
                            drawing_guides::filter_shape_guides(g, editor.guides, editor.alt_held)
                        });
                    if editor.ink.is_hold_snapped()
                        && drawing_guides::guides_active(editor.guides, editor.alt_held)
                        && editor.ruler_snap.is_none()
                    {
                        drawing_guides::paint_snap_target(
                            editor.hold_snap_target,
                            origin,
                            zoom,
                            window,
                        );
                    }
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
        for (index, edit) in self.tab.history.edits.iter().enumerate() {
            if let Edit::Text {
                id,
                page: p,
                x,
                y,
                locked,
                ref card,
                ..
            } = *edit
                && p == page
            {
                let (dx, dy) = selected
                    .as_ref()
                    .filter(|s| s.contains_index(index))
                    .map_or((0., 0.), objects::ObjectSelection::active_move_offset);
                let (x, y) = (x + dx, y + dy);
                if let Some(c) = card {
                    let (width, height) = crate::document::Card::size(Some(c));
                    let image = self.cards.image(c);
                    let owner = cx.entity();
                    let card = c.clone();
                    page_el = page_el.child(
                        div()
                            .absolute()
                            .left(px(x * zoom))
                            .top(px(y * zoom))
                            .w(px(width * zoom))
                            .h(px(height * zoom))
                            .overflow_hidden()
                            .child(
                                canvas(
                                    |_, _, _| (),
                                    move |bounds, _, w, cx| {
                                        let _ = w.paint_image(
                                            bounds,
                                            bounds,
                                            Corners::default(),
                                            image,
                                            0,
                                            false,
                                        );
                                        if card.collapsed() {
                                            return;
                                        }
                                        for stroke in &card.ink {
                                            stroke.paint(bounds.origin, zoom, false, w)
                                        }
                                        let editor = owner.read(cx);
                                        if editor.cards.drawing == Some(index) {
                                            let origin = point(
                                                bounds.left() - px(x * zoom),
                                                bounds.top() - px(y * zoom),
                                            );
                                            editor.ink.paint_live_pen(page, origin, zoom, w);
                                            editor.ink.paint_live_highlighter(
                                                page, origin, zoom, false, w,
                                            );
                                        }
                                    },
                                )
                                .size_full(),
                            ),
                    );
                } else if self.tab.read_only {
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
                    let box_interactive = self.text_box_interactive(locked);
                    entity.update(cx, |text, cx| {
                        text.set_zoom(zoom, cx);
                        text.set_interactive(box_interactive, cx);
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
        if let Some(s) = &selected {
            if !self.has_menu_or_modal_overlay()
                && !self.state.show_shelf
                && let Some(guides) = s.active_smart_guides()
            {
                page_el = smart_guides::append_smart_guides_overlay(page_el, guides, zoom);
            }
            page_el = append_selection_overlay(page_el, s, &self.tab.history.edits, zoom);
        }
        if !self.tab.read_only
            && !self.state.show_shelf
            && !self.has_menu_or_modal_overlay()
            && self.state.tool.is_selection_tool()
            && !self.state.text_only_selection
            && active_gesture.is_none()
            && !self.moving_object()
        {
            let rev = self.tab.history.revision;
            for (index, edit) in self.tab.history.edits.iter().enumerate() {
                if edit.page() != page || !edit.is_locked() {
                    continue;
                }
                let Some(raw_b) = crate::document::edit_bounds(edit) else {
                    continue;
                };
                let rot = match edit {
                    Edit::Ink(s) => s.rotation,
                    Edit::Shape(s) => s.rotation,
                    Edit::Text { rotation, .. } => *rotation,
                };
                let world_b = crate::document::rotated_world_aabb(raw_b, rot);
                let badge_x =
                    ((world_b.x + world_b.width) * zoom - 18.0).clamp(4.0, (w - 26.0).max(4.0));
                let badge_y = (world_b.y * zoom - 10.0).clamp(4.0, (h - 26.0).max(4.0));
                let is_sel = selected.as_ref().is_some_and(|s| s.contains_index(index));
                page_el = page_el.child(ui::render_locked_canvas_badge(
                    index, rev, badge_x, badge_y, is_sel, palette, cx,
                ));
            }
        }
        if let Some(gesture) = active_gesture {
            match gesture {
                objects::SelectGesture::Marquee { .. } => {
                    if let Some(r) = gesture.marquee_rect()
                        && (r.width > 0.0 || r.height > 0.0)
                    {
                        page_el = page_el.child(
                            div()
                                .absolute()
                                .left(px(r.x * zoom))
                                .top(px(r.y * zoom))
                                .w(px((r.width * zoom).max(1.0)))
                                .h(px((r.height * zoom).max(1.0)))
                                .bg(rgba(0x4f46e514))
                                .border_2()
                                .border_dashed()
                                .border_color(rgb(0x4f46e5)),
                        );
                    }
                }
                objects::SelectGesture::Lasso { points, .. } if points.len() >= 2 => {
                    page_el = page_el.child(
                        canvas(
                            |_, _, _| (),
                            move |bounds, _, window, _| {
                                paint_lasso_overlay(&points, bounds.origin, zoom, window);
                            },
                        )
                        .absolute()
                        .inset_0()
                        .size_full(),
                    );
                }
                objects::SelectGesture::Lasso { .. } => {}
            }
        }
        page_el
    }

    /// Builds the circular 2.5x handle-drag magnifier loupe overlay when a
    /// resize, vertex, or endpoint handle drag is active; otherwise immediately
    /// releases any cached GPU loupe image.
    fn handle_loupe_overlay(&mut self, cx: &mut Context<Self>) -> Option<Div> {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.has_menu_or_modal_overlay()
        {
            self.loupe_surface.drop_cached_in_app(cx);
            return None;
        }
        let Some(sel) = self
            .object
            .as_ref()
            .filter(|s| s.revision == self.tab.history.revision)
            .cloned()
        else {
            self.loupe_surface.drop_cached_in_app(cx);
            return None;
        };
        let Some(target_pt) = sel.active_handle_loupe_target(&self.tab.history.edits) else {
            self.loupe_surface.drop_cached_in_app(cx);
            return None;
        };
        let page = sel.page;
        let Some(&page_size) = self.tab.sizes.get(page) else {
            self.loupe_surface.drop_cached_in_app(cx);
            return None;
        };
        let (px_vp, py_vp, pw_vp, ph_vp) = self.tab.view.rect(page);
        if pw_vp <= 0.0 || ph_vp <= 0.0 {
            self.loupe_surface.drop_cached_in_app(cx);
            return None;
        }
        let zoom = self.tab.view.zoom;
        let placement = crate::document::compute_handle_loupe_placement(
            target_pt,
            page_size.0,
            page_size.1,
            zoom,
        );
        let view_half = placement.radius_page / placement.magnification + 2.0;
        let cull_box = crate::ink::PageRect {
            x: target_pt.x - view_half,
            y: target_pt.y - view_half,
            width: view_half * 2.0,
            height: view_half * 2.0,
        };
        let tile_intersects_cull = |t: Tile| {
            if t.scale == 0 || t.w == 0 || t.h == 0 {
                return false;
            }
            let inv = 1024.0 / t.scale as f32;
            crate::ink::PageRect {
                x: t.x as f32 * inv,
                y: t.y as f32 * inv,
                width: t.w as f32 * inv,
                height: t.h as f32 * inv,
            }
            .intersects(cull_box)
        };

        // Gather only the existing cached PDF tiles intersecting the tiny lens patch.
        let mut tiles = Vec::new();
        let mut missing = None;
        for &tile in self
            .wanted
            .iter()
            .filter(|t| t.page == page && tile_intersects_cull(**t))
        {
            if let Some(image) = self.renderer.get(tile) {
                tiles.push((tile, image));
            } else {
                missing = Some(tile.scale);
            }
        }
        if let Some(scale) = missing {
            let mut old: Vec<_> = self
                .renderer
                .previous(page, scale)
                .into_iter()
                .filter(|(t, _)| tile_intersects_cull(*t))
                .collect();
            old.append(&mut tiles);
            tiles = old;
        }

        let active_vertex_preview = sel.active_vertex_or_endpoint_preview(&self.tab.history.edits);
        let active_resize = sel.active_resize_transform();
        let mut paper_color = [255u8; 4];
        self.state.tint.apply(&mut paper_color);
        let dark_paper = self.state.tint.is_dark();

        Some(loupe::render_handle_loupe_overlay(
            cx.entity(),
            self.loupe_surface.clone(),
            page,
            (px_vp, py_vp),
            page_size,
            target_pt,
            zoom,
            paper_color,
            dark_paper,
            tiles,
            sel,
            active_vertex_preview,
            active_resize,
            self.tab.history.revision,
        ))
    }

    /// Computes window-space placement for the unified native floating selection
    /// bar (color controls, `90° Rect`/`Free Vertex`, `Make 90° Rect`, multi-object
    /// Align & Distribute, and Lock/Unlock), or `None` when hidden.
    fn compute_floating_selection_bar(&self, vp_w: f32, vp_h: f32) -> Option<FloatingSelectionBar> {
        let picker_targets_selection = self
            .state
            .color_picker
            .as_ref()
            .is_some_and(|p| matches!(p.target, ColorPickerResolvedTarget::Selection { .. }));
        let picker_targets_selection_fill =
            self.state.color_picker.as_ref().is_some_and(|p| {
                matches!(p.target, ColorPickerResolvedTarget::SelectionFill { .. })
            });
        let picker_targets_any_selection =
            picker_targets_selection || picker_targets_selection_fill;
        if self.tab.read_only
            || self.state.show_shelf
            || self.has_menu_or_modal_overlay_except_color_picker()
            || (self.state.color_picker.is_some() && !picker_targets_any_selection)
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.tab.sizes.is_empty()
            || self.select_gesture.is_some()
        {
            return None;
        }
        let sel = self.object.as_ref().filter(|s| {
            s.revision == self.tab.history.revision && !s.is_dragging() && !s.indices.is_empty()
        })?;
        for &idx in &sel.indices {
            let edit = self.tab.history.edits.get(idx)?;
            if edit.page() != sel.page {
                return None;
            }
        }

        let all_locked = sel.all_locked(&self.tab.history.edits);
        let has_locked = sel.has_locked(&self.tab.history.edits);
        let unlocked_count = sel.unlocked_count(&self.tab.history.edits);
        let active_style_preview = self.state.selection_style_preview.as_ref().filter(|p| {
            p.tab_uid == self.tab.uid
                && p.revision == self.tab.history.revision
                && p.page == sel.page
        });
        let style_summary = (!all_locked)
            .then(|| objects::selection_style_summary(sel, &self.tab.history.edits))
            .flatten();
        let active_fill_color_preview = self.state.color_picker.as_ref().and_then(|picker| {
            picker.active_selection_fill_preview(
                self.tab.read_only,
                self.tab.uid,
                self.tab.history.revision,
                sel.page,
            )
        });
        let shape_preview = shape_selection_style::ShapeStylePreviewInput {
            fill_color: active_fill_color_preview,
            fill_opacity: active_style_preview
                .and_then(|p| p.fill_opacity.map(|op| (op, p.indices.as_slice()))),
            corner_radius: active_style_preview
                .and_then(|p| p.corner_radius.map(|r| (r, p.indices.as_slice()))),
        };
        let shape_summary = (!all_locked)
            .then(|| {
                shape_selection_style::selection_shape_style_summary_with_preview(
                    sel,
                    &self.tab.history.edits,
                    shape_preview,
                )
            })
            .flatten();
        let color_control = style_summary.as_ref().map(|summary| {
            let current_color = if picker_targets_selection {
                self.state
                    .color_picker
                    .as_ref()
                    .map_or(summary.primary_color, |p| p.current_color)
            } else {
                summary.primary_color
            };
            FloatingColorControl {
                current_color,
                all_highlighters: summary.all_highlighters,
                picker_open: picker_targets_selection,
            }
        });
        let style_control = style_summary.as_ref().map(|summary| {
            let current_width = active_style_preview
                .and_then(|p| p.width)
                .unwrap_or(summary.primary_width);
            let current_opacity = active_style_preview
                .and_then(|p| p.opacity)
                .unwrap_or(summary.primary_opacity);
            let width_slider_max = ui::PROPERTIES_WIDTH_SLIDER_MAX;
            FloatingStyleControl {
                current_width,
                width_slider_max,
                current_opacity,
            }
        });
        let show_general_opacity = style_control.is_some()
            && !shape_summary
                .as_ref()
                .is_some_and(|s| s.all_editable_styled_are_closed_shapes);
        let shape_fill_control = shape_summary
            .as_ref()
            .map(|ss| FloatingShapeFillControl::from_summary(ss, picker_targets_selection_fill));
        let corner_radius_control = shape_summary
            .as_ref()
            .filter(|ss| !ss.corner_shape_indices.is_empty())
            .map(|ss| FloatingCornerRadiusControl {
                corner_radius: ss.primary_corner_radius,
            });

        let (anchor_world_b, rect_control) =
            if !all_locked && sel.is_single_unlocked_rectangle(&self.tab.history.edits) {
                let Edit::Shape(sh) = self.tab.history.edits.get(sel.indices[0])? else {
                    return None;
                };
                let crate::ink::FittedShape::Rectangle { box_rect } = sh.shape else {
                    return None;
                };
                (
                    crate::document::rotated_world_aabb(box_rect, sh.rotation),
                    Some(FloatingRectControlKind::CornerLock {
                        locked: self.state.rect_corner_lock_mode,
                    }),
                )
            } else if !all_locked && sel.is_single_unlocked_quad_polygon(&self.tab.history.edits) {
                let Edit::Shape(sh) = self.tab.history.edits.get(sel.indices[0])? else {
                    return None;
                };
                (
                    crate::document::rotated_world_aabb(
                        crate::document::shape_geometry_box(sh),
                        sh.rotation,
                    ),
                    Some(FloatingRectControlKind::MakeRect),
                )
            } else {
                (
                    crate::document::rotated_world_aabb(sel.bounds, sel.rotation),
                    None,
                )
            };

        let show_align = !all_locked && unlocked_count >= 2;
        let show_distribute = !all_locked && unlocked_count >= 3;

        let (px_vp, py_vp, pw_vp, ph_vp) = self.tab.view.rect(sel.page);
        if pw_vp <= 0.0 || ph_vp <= 0.0 {
            return None;
        }
        let zoom = self.tab.view.zoom;
        // Pack controls into the visible canvas so the inspector cannot cover actions.
        let available_width = if self.state.properties_inspector.is_some() {
            let available = ui::compute_properties_inspector_rect(&self.state).left - self.left();
            if available < 240.0 {
                return None;
            }
            vp_w.min(available)
        } else {
            vp_w
        };
        ui::compute_floating_selection_bar(
            px_vp + anchor_world_b.x * zoom,
            py_vp + anchor_world_b.y * zoom,
            anchor_world_b.width * zoom,
            anchor_world_b.height * zoom,
            self.left(),
            self.viewport_top(),
            available_width,
            vp_h,
            color_control,
            style_control,
            show_general_opacity,
            shape_fill_control,
            corner_radius_control,
            rect_control,
            show_align,
            show_distribute,
            self.state.properties_inspector.is_some(),
            !has_locked,
            all_locked,
            sel.len(),
        )
    }

    /// Synchronizes the native Properties Inspector view snapshot and numeric
    /// fields with the active selection without clobbering user text input.
    fn sync_properties_inspector(&mut self, window: &Window, cx: &mut Context<Self>) {
        if self.state.properties_inspector.is_none() {
            self.state.properties_view = None;
            return;
        }
        if self.tab.read_only
            || self.state.show_shelf
            || self.tab.sizes.is_empty()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
        {
            self.clear_properties_inspector_state();
            return;
        }
        let Some(sel) = self.object.as_ref().filter(|s| {
            s.revision == self.tab.history.revision
                && !s.indices.is_empty()
                && s.page < self.tab.sizes.len()
        }) else {
            self.clear_properties_inspector_state();
            return;
        };
        for &idx in &sel.indices {
            let Some(edit) = self.tab.history.edits.get(idx) else {
                self.clear_properties_inspector_state();
                return;
            };
            if edit.page() != sel.page {
                self.clear_properties_inspector_state();
                return;
            }
        }
        if self.has_modal_overlay() {
            self.state.properties_view = None;
            return;
        }

        let all_locked = sel.all_locked(&self.tab.history.edits);
        let has_locked = sel.has_locked(&self.tab.history.edits);
        let unlocked_count = sel.unlocked_count(&self.tab.history.edits);
        let picker_targets_selection = self
            .state
            .color_picker
            .as_ref()
            .is_some_and(|p| matches!(p.target, ColorPickerResolvedTarget::Selection { .. }));
        let picker_targets_selection_fill =
            self.state.color_picker.as_ref().is_some_and(|p| {
                matches!(p.target, ColorPickerResolvedTarget::SelectionFill { .. })
            });
        let active_style_preview = self.state.selection_style_preview.as_ref().filter(|p| {
            p.tab_uid == self.tab.uid
                && p.revision == self.tab.history.revision
                && p.page == sel.page
        });
        let style_summary = (!all_locked)
            .then(|| objects::selection_style_summary(sel, &self.tab.history.edits))
            .flatten();
        let active_fill_color_preview = self.state.color_picker.as_ref().and_then(|picker| {
            picker.active_selection_fill_preview(
                self.tab.read_only,
                self.tab.uid,
                self.tab.history.revision,
                sel.page,
            )
        });
        let shape_preview = shape_selection_style::ShapeStylePreviewInput {
            fill_color: active_fill_color_preview,
            fill_opacity: active_style_preview
                .and_then(|p| p.fill_opacity.map(|op| (op, p.indices.as_slice()))),
            corner_radius: active_style_preview
                .and_then(|p| p.corner_radius.map(|r| (r, p.indices.as_slice()))),
        };
        let shape_summary = (!all_locked)
            .then(|| {
                shape_selection_style::selection_shape_style_summary_with_preview(
                    sel,
                    &self.tab.history.edits,
                    shape_preview,
                )
            })
            .flatten();
        let primary_shape_archetype = (!all_locked)
            .then(|| shape_selection_style::primary_shape_archetype(sel, &self.tab.history.edits))
            .flatten();
        let shape_style = shape_summary.as_ref().map(|ss| {
            PropertiesShapeStyleSnapshot::from_summary(ss, picker_targets_selection_fill)
        });

        let (editable_style_count, all_highlighters, has_shape, style) =
            if let Some(summary) = style_summary {
                let color = if picker_targets_selection {
                    self.state
                        .color_picker
                        .as_ref()
                        .map_or(summary.primary_color, |p| p.current_color)
                } else {
                    summary.primary_color
                };
                let width = active_style_preview
                    .and_then(|p| p.width)
                    .unwrap_or(summary.primary_width);
                let opacity = active_style_preview
                    .and_then(|p| p.opacity)
                    .unwrap_or(summary.primary_opacity);
                let width_slider_max = ui::PROPERTIES_WIDTH_SLIDER_MAX;
                (
                    summary.editable_indices.len(),
                    summary.all_highlighters,
                    summary.has_shape,
                    Some(PropertiesStyleSnapshot {
                        color,
                        width,
                        width_slider_max,
                        opacity,
                        preview_kind: summary.preview_kind,
                    }),
                )
            } else {
                (0, false, false, None)
            };

        let rect_control =
            if !all_locked && sel.is_single_unlocked_rectangle(&self.tab.history.edits) {
                Some(FloatingRectControlKind::CornerLock {
                    locked: self.state.rect_corner_lock_mode,
                })
            } else if !all_locked && sel.is_single_unlocked_quad_polygon(&self.tab.history.edits) {
                Some(FloatingRectControlKind::MakeRect)
            } else {
                None
            };

        let current_target = PropertiesDraftTarget {
            tab_uid: self.tab.uid,
            revision: self.tab.history.revision,
            page: sel.page,
            indices: sel.indices.clone(),
        };
        let dark = self.state.dark;
        if let Some(inspector) = self.state.properties_inspector.as_mut() {
            inspector
                .color_hex_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            inspector
                .fill_hex_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            inspector
                .width_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            inspector
                .fill_opacity_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            inspector
                .corner_radius_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            inspector
                .opacity_field
                .update(cx, |f, cx| f.set_field_dark(dark, cx));
            if let Some(st) = style {
                inspector
                    .drafts
                    .drop_if_stale(PropertiesFieldKind::ColorHex, &current_target);
                let hex_focused = inspector
                    .color_hex_field
                    .read(cx)
                    .focus_handle(cx)
                    .is_focused(window);
                if !hex_focused
                    && !inspector
                        .drafts
                        .has_matching_target(PropertiesFieldKind::ColorHex, &current_target)
                {
                    let target_hex = ui::format_hex_upper(st.color);
                    if inspector.last_synced_color_hex != target_hex || inspector.color_hex_invalid
                    {
                        inspector.last_synced_color_hex = target_hex.clone();
                        inspector.color_hex_invalid = false;
                        inspector
                            .color_hex_field
                            .update(cx, |f, cx| f.set_value(&target_hex, cx));
                    }
                }
                inspector
                    .drafts
                    .drop_if_stale(PropertiesFieldKind::Width, &current_target);
                let w_focused = inspector
                    .width_field
                    .read(cx)
                    .focus_handle(cx)
                    .is_focused(window);
                if !w_focused
                    && !inspector
                        .drafts
                        .has_matching_target(PropertiesFieldKind::Width, &current_target)
                {
                    let target_w = ui::format_width_number(st.width);
                    if inspector.last_synced_width != target_w || inspector.width_invalid {
                        inspector.last_synced_width = target_w.clone();
                        inspector.width_invalid = false;
                        inspector
                            .width_field
                            .update(cx, |f, cx| f.set_value(&target_w, cx));
                    }
                }
                inspector
                    .drafts
                    .drop_if_stale(PropertiesFieldKind::Opacity, &current_target);
                let op_focused = inspector
                    .opacity_field
                    .read(cx)
                    .focus_handle(cx)
                    .is_focused(window);
                if !op_focused
                    && !inspector
                        .drafts
                        .has_matching_target(PropertiesFieldKind::Opacity, &current_target)
                {
                    let target_op = ui::opacity_to_pct(st.opacity).to_string();
                    if inspector.last_synced_opacity != target_op || inspector.opacity_invalid {
                        inspector.last_synced_opacity = target_op.clone();
                        inspector.opacity_invalid = false;
                        inspector
                            .opacity_field
                            .update(cx, |f, cx| f.set_value(&target_op, cx));
                    }
                }
                if let Some(ss) = shape_style {
                    inspector
                        .drafts
                        .drop_if_stale(PropertiesFieldKind::FillHex, &current_target);
                    let fill_hex_focused = inspector
                        .fill_hex_field
                        .read(cx)
                        .focus_handle(cx)
                        .is_focused(window);
                    if !fill_hex_focused
                        && !inspector
                            .drafts
                            .has_matching_target(PropertiesFieldKind::FillHex, &current_target)
                    {
                        let target_fill_hex = format_fill_hex_input(ss.fill_color);
                        if inspector.last_synced_fill_hex != target_fill_hex
                            || inspector.fill_hex_invalid
                        {
                            inspector.last_synced_fill_hex = target_fill_hex.clone();
                            inspector.fill_hex_invalid = false;
                            inspector
                                .fill_hex_field
                                .update(cx, |f, cx| f.set_value(&target_fill_hex, cx));
                        }
                    }
                    inspector
                        .drafts
                        .drop_if_stale(PropertiesFieldKind::FillOpacity, &current_target);
                    let fill_op_focused = inspector
                        .fill_opacity_field
                        .read(cx)
                        .focus_handle(cx)
                        .is_focused(window);
                    if !fill_op_focused
                        && !inspector
                            .drafts
                            .has_matching_target(PropertiesFieldKind::FillOpacity, &current_target)
                    {
                        let target_fill_op = fill_opacity_to_pct(ss.fill_opacity).to_string();
                        if inspector.last_synced_fill_opacity != target_fill_op
                            || inspector.fill_opacity_invalid
                        {
                            inspector.last_synced_fill_opacity = target_fill_op.clone();
                            inspector.fill_opacity_invalid = false;
                            inspector
                                .fill_opacity_field
                                .update(cx, |f, cx| f.set_value(&target_fill_op, cx));
                        }
                    }
                    if let Some(cr) = ss.corner_radius {
                        inspector
                            .drafts
                            .drop_if_stale(PropertiesFieldKind::CornerRadius, &current_target);
                        let cr_focused = inspector
                            .corner_radius_field
                            .read(cx)
                            .focus_handle(cx)
                            .is_focused(window);
                        if !cr_focused
                            && !inspector.drafts.has_matching_target(
                                PropertiesFieldKind::CornerRadius,
                                &current_target,
                            )
                        {
                            let target_cr = format_corner_radius(cr);
                            if inspector.last_synced_corner_radius != target_cr
                                || inspector.corner_radius_invalid
                            {
                                inspector.last_synced_corner_radius = target_cr.clone();
                                inspector.corner_radius_invalid = false;
                                inspector
                                    .corner_radius_field
                                    .update(cx, |f, cx| f.set_value(&target_cr, cx));
                            }
                        }
                    } else {
                        inspector.drafts.cancel(PropertiesFieldKind::CornerRadius);
                    }
                } else {
                    inspector.drafts.cancel(PropertiesFieldKind::FillHex);
                    inspector.drafts.cancel(PropertiesFieldKind::FillOpacity);
                    inspector.drafts.cancel(PropertiesFieldKind::CornerRadius);
                }
            } else {
                inspector.drafts.clear_all();
            }
        }

        self.state.properties_view = Some(PropertiesInspectorView {
            selected_count: sel.len(),
            editable_style_count,
            all_locked,
            has_locked,
            all_highlighters,
            has_shape,
            style,
            primary_shape_archetype,
            shape_style,
            rect_control,
            show_align: !all_locked && unlocked_count >= 2,
            show_distribute: !all_locked && unlocked_count >= 3,
            color_picker_open: picker_targets_selection,
        });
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
        if self.is_ruler_visible() {
            let (lx, ly) = self.local(pos);
            if self.ruler.is_dragging() || self.ruler.hit_test(lx, ly).is_some() {
                return None;
            }
        }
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
                if p == 0
                    && !self.tab.read_only
                    && !self.state.library.covers.contains_key(&self.tab.path)
                    && self
                        .state
                        .session_docs
                        .iter()
                        .take(64)
                        .any(|doc| doc.path == self.tab.path)
                {
                    let covers = Arc::make_mut(&mut self.state.library.covers);
                    if covers.len() >= 64 {
                        covers.retain(|path, _| {
                            self.state
                                .session_docs
                                .iter()
                                .take(64)
                                .any(|d| d.path == *path)
                        });
                    }
                    covers
                        .entry(self.tab.path.clone())
                        .or_insert_with(|| img.clone());
                }
                self.state.thumbnails.push((p, img));
            }
            self.wanted.push(t);
        }
    }
}

/// Appends the active selection border, multi-select item boxes, rotated
/// 8-handle resize indicators, top-center rotation stem & handle (when every
/// selected annotation supports rotation), and floating dimension/angle badge
/// onto `page_el` matching `src/annotations/selection.ts`.
fn append_selection_overlay(
    mut page_el: Div,
    s: &objects::ObjectSelection,
    edits: &[Edit],
    zoom: f32,
) -> Div {
    if s.is_single_vertex_shape(edits) {
        return append_vertex_selection_overlay(page_el, s, edits, zoom);
    }

    let b = s.preview_bounds();
    let display_rot = s.preview_rotation();
    let is_locked = s.has_locked(edits);
    let is_multi = s.len() > 1;
    let item_boxes = if is_multi {
        s.preview_item_boxes(edits)
    } else {
        Vec::new()
    };
    let can_resize = s.supports_resize(edits);
    let can_rotate = s.supports_rotate(edits);
    let active_resize = s.active_resize_handle();
    let is_rotating = s.is_rotating();
    let metrics = crate::document::compute_resize_handle_metrics(b, zoom);

    // 1. Vector canvas layer for rotated selection border, item boxes, stem & handles.
    let item_boxes_paint = item_boxes;
    page_el = page_el.child(
        canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                paint_selection_overlay(
                    b,
                    display_rot,
                    &item_boxes_paint,
                    is_locked,
                    can_resize,
                    can_rotate,
                    active_resize,
                    is_rotating,
                    metrics,
                    bounds.origin,
                    zoom,
                    window,
                );
            },
        )
        .absolute()
        .inset_0()
        .size_full(),
    );

    // 2. Transparent cursor-hint hit targets for body + rotated handle centers.
    let center = b.center();
    let body_cursor = if is_locked {
        CursorStyle::Arrow
    } else if is_rotating || s.is_moving() {
        CursorStyle::ClosedHand
    } else if let Some(handle) = active_resize {
        objects::rotated_resize_handle_cursor(handle, display_rot)
    } else {
        CursorStyle::OpenHand
    };
    let box_w_px = (b.width * zoom).max(1.0);
    let box_h_px = (b.height * zoom).max(1.0);
    if display_rot.abs() <= 1e-4 {
        page_el = page_el.child(
            div()
                .absolute()
                .left(px(b.x * zoom))
                .top(px(b.y * zoom))
                .w(px(box_w_px))
                .h(px(box_h_px))
                .cursor(body_cursor),
        );
    } else {
        let inner_side = (box_w_px.min(box_h_px) * std::f32::consts::FRAC_1_SQRT_2).max(1.0);
        page_el = page_el.child(
            div()
                .absolute()
                .left(px(center.x * zoom - inner_side * 0.5))
                .top(px(center.y * zoom - inner_side * 0.5))
                .w(px(inner_side))
                .h(px(inner_side))
                .cursor(body_cursor),
        );
    }
    if can_resize {
        let hit_size = (metrics.grab_radius_px * 2.0).max(metrics.handle_size_px + 4.0);
        for handle in crate::document::ResizeHandle::ALL {
            if !metrics.is_handle_visible(handle) {
                continue;
            }
            let pos = if display_rot.abs() > 1e-6 {
                crate::ink::rotate_point(handle.position(b), center, display_rot)
            } else {
                handle.position(b)
            };
            page_el = page_el.child(
                div()
                    .absolute()
                    .left(px(pos.x * zoom - hit_size * 0.5))
                    .top(px(pos.y * zoom - hit_size * 0.5))
                    .w(px(hit_size))
                    .h(px(hit_size))
                    .cursor(objects::rotated_resize_handle_cursor(handle, display_rot)),
            );
        }
    }
    if can_rotate {
        let rot_pos = crate::document::rotate_handle_position(b, zoom, display_rot);
        let rot_hit = (metrics.rotate_grab_radius_px * 2.0).max(16.0);
        page_el = page_el.child(
            div()
                .absolute()
                .left(px(rot_pos.x * zoom - rot_hit * 0.5))
                .top(px(rot_pos.y * zoom - rot_hit * 0.5))
                .w(px(rot_hit))
                .h(px(rot_hit))
                .cursor(if is_rotating {
                    CursorStyle::ClosedHand
                } else {
                    CursorStyle::OpenHand
                }),
        );
    }

    // 3. Floating upright dimension + angle badge below the rotated bounding box.
    let show_badge = !is_locked
        && (s.is_resizing()
            || is_rotating
            || (can_resize && box_w_px >= 44.0 && box_h_px >= 24.0)
            || (can_rotate && display_rot.abs() > 1e-4));
    if show_badge {
        page_el = append_selection_badge(page_el, b, display_rot, is_rotating, zoom);
    }

    page_el
}

/// Appends the contour-hugging selection overlay for a single vertex/endpoint
/// editable shape (`Line`, `Arrow`, `Rectangle`, or `Polygon`), matching
/// `SelectionManager.renderVertexSelection` in `src/annotations/selection.ts`.
fn append_vertex_selection_overlay(
    mut page_el: Div,
    s: &objects::ObjectSelection,
    edits: &[Edit],
    zoom: f32,
) -> Div {
    let Some(preview_edit) = s.preview_single_edit(edits) else {
        return page_el;
    };
    let Edit::Shape(ref sh) = preview_edit else {
        return page_el;
    };
    let Some(vertices) = crate::document::edit_vertices(&preview_edit) else {
        return page_el;
    };
    if vertices.is_empty() {
        return page_el;
    }

    let is_endpoint_shape = crate::document::edit_endpoints(&preview_edit).is_some();
    let is_closed = crate::document::shape_contour_is_closed(&sh.shape);
    let geom_box = crate::document::shape_geometry_box(sh);
    let bounds = sh.bounding_box();
    let display_rot = if sh.rotation.is_finite() {
        sh.rotation
    } else {
        0.0
    };
    let metrics =
        crate::document::compute_vertex_handle_metrics(geom_box, &vertices, is_closed, zoom);
    let rot_metrics = crate::document::compute_resize_handle_metrics(bounds, zoom);
    let can_rotate = !is_endpoint_shape;
    let rect_box = match sh.shape {
        crate::ink::FittedShape::Rectangle { box_rect } => Some(box_rect),
        _ => None,
    };
    let active_vertex_idx = s.active_vertex_index().or_else(|| {
        s.active_endpoint_handle().map(|ep| match ep {
            crate::document::EndpointHandle::Start => 0,
            crate::document::EndpointHandle::End => 1,
        })
    });
    let active_resize = s.active_resize_handle();
    let is_rotating = s.is_rotating();

    let verts_paint = vertices.clone();
    page_el = page_el.child(
        canvas(
            |_, _, _| (),
            move |canvas_bounds, _, window, _| {
                paint_vertex_selection_overlay(
                    &verts_paint,
                    is_closed,
                    geom_box,
                    bounds,
                    rect_box,
                    display_rot,
                    can_rotate,
                    active_vertex_idx,
                    active_resize,
                    is_rotating,
                    metrics,
                    rot_metrics,
                    canvas_bounds.origin,
                    zoom,
                    window,
                );
            },
        )
        .absolute()
        .inset_0()
        .size_full(),
    );

    // Body cursor hint for rectangles (lines/arrows/polygons skip empty bbox corners).
    if let Some(rbox) = rect_box {
        let body_cursor = if is_rotating || s.is_moving() {
            CursorStyle::ClosedHand
        } else if s.is_editing_vertex_or_endpoint() {
            CursorStyle::Crosshair
        } else if let Some(handle) = active_resize {
            objects::rotated_resize_handle_cursor(handle, display_rot)
        } else {
            CursorStyle::OpenHand
        };
        let rw_px = (rbox.width * zoom).max(1.0);
        let rh_px = (rbox.height * zoom).max(1.0);
        if display_rot.abs() <= 1e-4 {
            page_el = page_el.child(
                div()
                    .absolute()
                    .left(px(rbox.x * zoom))
                    .top(px(rbox.y * zoom))
                    .w(px(rw_px))
                    .h(px(rh_px))
                    .cursor(body_cursor),
            );
        } else {
            let center = rbox.center();
            let inner_side = (rw_px.min(rh_px) * std::f32::consts::FRAC_1_SQRT_2).max(1.0);
            page_el = page_el.child(
                div()
                    .absolute()
                    .left(px(center.x * zoom - inner_side * 0.5))
                    .top(px(center.y * zoom - inner_side * 0.5))
                    .w(px(inner_side))
                    .h(px(inner_side))
                    .cursor(body_cursor),
            );
        }

        if metrics.show_rect_edges {
            let center = rbox.center();
            let hit_size = (metrics.edge_grab_page * zoom * 2.0).max(12.0);
            for edge in crate::document::ResizeHandle::EDGES {
                let pos = if display_rot.abs() > 1e-6 {
                    crate::ink::rotate_point(edge.position(rbox), center, display_rot)
                } else {
                    edge.position(rbox)
                };
                page_el = page_el.child(
                    div()
                        .absolute()
                        .left(px(pos.x * zoom - hit_size * 0.5))
                        .top(px(pos.y * zoom - hit_size * 0.5))
                        .w(px(hit_size))
                        .h(px(hit_size))
                        .cursor(objects::rotated_resize_handle_cursor(edge, display_rot)),
                );
            }
        }
    }

    if can_rotate {
        let rot_pos = crate::document::rotate_handle_position(bounds, zoom, display_rot);
        let rot_hit = (rot_metrics.rotate_grab_radius_px * 2.0).max(16.0);
        page_el = page_el.child(
            div()
                .absolute()
                .left(px(rot_pos.x * zoom - rot_hit * 0.5))
                .top(px(rot_pos.y * zoom - rot_hit * 0.5))
                .w(px(rot_hit))
                .h(px(rot_hit))
                .cursor(if is_rotating {
                    CursorStyle::ClosedHand
                } else {
                    CursorStyle::OpenHand
                }),
        );
    }

    // Crosshair cursor targets on every vertex / endpoint handle.
    let vertex_hit = (metrics.vertex_grab_page * zoom * 2.0)
        .max(metrics.outer_radius_px * 2.0 + 4.0)
        .min(24.0);
    for &pt in &vertices {
        page_el = page_el.child(
            div()
                .absolute()
                .left(px(pt.x * zoom - vertex_hit * 0.5))
                .top(px(pt.y * zoom - vertex_hit * 0.5))
                .w(px(vertex_hit))
                .h(px(vertex_hit))
                .cursor(CursorStyle::Crosshair),
        );
    }

    let show_badge = s.is_resizing()
        || is_rotating
        || (can_rotate && display_rot.abs() > 1e-4)
        || (s.is_editing_vertex_or_endpoint() && rect_box.is_some());
    if show_badge {
        let badge_box = rect_box.unwrap_or(geom_box);
        page_el = append_selection_badge(page_el, badge_box, display_rot, is_rotating, zoom);
    }

    page_el
}

fn append_selection_badge(
    page_el: Div,
    b: crate::ink::PageRect,
    display_rot: f32,
    is_rotating: bool,
    zoom: f32,
) -> Div {
    let dim_label = crate::document::format_selection_badge(b, display_rot, is_rotating);
    let world_b = crate::document::rotated_world_aabb(b, display_rot);
    let cx_px = (world_b.x + world_b.width * 0.5) * zoom;
    let top_px = (world_b.y + world_b.height) * zoom + 6.0;
    page_el.child(
        div()
            .absolute()
            .left(px(cx_px - 105.0))
            .top(px(top_px))
            .w(px(210.0))
            .flex()
            .justify_center()
            .child(
                div()
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .bg(rgba(0x0f172ad1))
                    .text_color(rgb(0xffffff))
                    .font_family(ui::FONT_MONO)
                    .text_size(px(10.0))
                    .whitespace_nowrap()
                    .child(dim_label),
            ),
    )
}

#[allow(clippy::too_many_arguments)]
fn paint_vertex_selection_overlay(
    vertices: &[Vec2],
    is_closed: bool,
    geom_box: crate::ink::PageRect,
    bounds: crate::ink::PageRect,
    rect_box: Option<crate::ink::PageRect>,
    display_rot: f32,
    can_rotate: bool,
    active_vertex_idx: Option<usize>,
    active_resize: Option<crate::document::ResizeHandle>,
    is_rotating: bool,
    metrics: crate::document::VertexHandleMetrics,
    rot_metrics: crate::document::ResizeHandleMetrics,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if !zoom.is_finite() || zoom <= 0.0 || vertices.is_empty() {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let to_screen_xy = |p: Vec2| (ox + p.x * zoom, oy + p.y * zoom);
    let to_screen_pt = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));
    let indigo = rgb(0x4f46e5);
    let white = rgb(0xffffff);

    // 1. Dashed contour directly hugging the shape's geometry.
    paint_dashed_polyline(
        vertices, is_closed, 1.5, 5.0, 3.0, indigo, origin, zoom, window,
    );

    // 2. Rotation stem & circular handle (for rectangles and polygons; omitted on 2-point line/arrow).
    if can_rotate {
        let center = bounds.center();
        let top_local = Vec2::new(geom_box.x + geom_box.width * 0.5, geom_box.y);
        let top_pt = if display_rot.abs() > 1e-6 {
            crate::ink::rotate_point(top_local, center, display_rot)
        } else {
            top_local
        };
        let rot_pt = crate::document::rotate_handle_position(bounds, zoom, display_rot);

        let mut stem = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: (1.4 * metrics.size_factor).max(1.0),
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        stem.move_to(to_screen_pt(top_pt));
        stem.line_to(to_screen_pt(rot_pt));
        if let Ok(built) = stem.build() {
            window.paint_path(built, indigo);
        }

        if is_rotating {
            let (pcx, pcy) = to_screen_xy(center);
            paint_filled_circle(pcx, pcy, 4.0, rgba(0xffffffd9), window);
            paint_filled_circle(pcx, pcy, 2.2, indigo, window);
        }

        let (rcx, rcy) = to_screen_xy(rot_pt);
        let r = rot_metrics.rotate_handle_radius_px;
        paint_filled_circle(
            rcx,
            rcy,
            r,
            if is_rotating { indigo } else { white },
            window,
        );
        paint_stroked_circle(
            rcx,
            rcy,
            r,
            metrics.stroke_width_px.max(1.5),
            if is_rotating { white } else { indigo },
            window,
        );
        paint_filled_circle(
            rcx,
            rcy,
            metrics.center_dot_radius_px.max(1.5),
            if is_rotating { white } else { indigo },
            window,
        );
    }

    // 3. Subtle edge-midpoint pills for rectangles (N, E, S, W).
    if let Some(rbox) = rect_box
        && metrics.show_rect_edges
    {
        let center = rbox.center();
        for edge in crate::document::ResizeHandle::EDGES {
            let pos = if display_rot.abs() > 1e-6 {
                crate::ink::rotate_point(edge.position(rbox), center, display_rot)
            } else {
                edge.position(rbox)
            };
            let (hx, hy) = to_screen_xy(pos);
            let (pw, ph) = match edge {
                crate::document::ResizeHandle::N | crate::document::ResizeHandle::S => {
                    (metrics.edge_pill_long_px, metrics.edge_pill_short_px)
                }
                _ => (metrics.edge_pill_short_px, metrics.edge_pill_long_px),
            };
            let is_active = active_resize == Some(edge);
            paint_rotated_rect(
                hx,
                hy,
                pw,
                ph,
                display_rot,
                if is_active { indigo } else { white },
                if is_active { white } else { indigo },
                (1.4 * metrics.size_factor).max(1.1),
                window,
            );
        }
    }

    // 4. Circular draggable vertex / endpoint handles on every vertex.
    for (i, &pt) in vertices.iter().enumerate() {
        let (hx, hy) = to_screen_xy(pt);
        let is_active = active_vertex_idx == Some(i);
        let halo = if is_active {
            rgba(0x4f46e545)
        } else {
            rgba(0x4f46e529)
        };
        paint_filled_circle(hx, hy, metrics.outer_radius_px, halo, window);
        paint_filled_circle(
            hx,
            hy,
            metrics.handle_radius_px,
            if is_active { indigo } else { white },
            window,
        );
        paint_stroked_circle(
            hx,
            hy,
            metrics.handle_radius_px,
            metrics.stroke_width_px,
            if is_active { white } else { indigo },
            window,
        );
        paint_filled_circle(
            hx,
            hy,
            metrics.center_dot_radius_px,
            if is_active { white } else { indigo },
            window,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_dashed_polyline(
    pts: &[Vec2],
    closed: bool,
    line_width: f32,
    dash_len: f32,
    gap_len: f32,
    color: Rgba,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if pts.len() < 2 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let to_screen_xy = |p: Vec2| (ox + p.x * zoom, oy + p.y * zoom);

    let mut border = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    let mut drawing = true;
    let mut remain = dash_len;
    let seg_count = if closed && pts.len() >= 3 {
        pts.len()
    } else {
        pts.len() - 1
    };
    for i in 0..seg_count {
        let (mut ax, mut ay) = to_screen_xy(pts[i]);
        let (bx, by) = to_screen_xy(pts[(i + 1) % pts.len()]);
        let dx = bx - ax;
        let dy = by - ay;
        let mut seg_len = dx.hypot(dy);
        if seg_len <= 1e-4 {
            continue;
        }
        let ux = dx / seg_len;
        let uy = dy / seg_len;
        while seg_len > 1e-4 {
            let step = seg_len.min(remain);
            let nx = ax + ux * step;
            let ny = ay + uy * step;
            if drawing {
                border.move_to(point(px(ax), px(ay)));
                border.line_to(point(px(nx), px(ny)));
            }
            ax = nx;
            ay = ny;
            seg_len -= step;
            remain -= step;
            if remain <= 1e-4 {
                drawing = !drawing;
                remain = if drawing { dash_len } else { gap_len };
            }
        }
    }
    if let Ok(built) = border.build() {
        window.paint_path(built, color);
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_rotated_rect(
    cx: f32,
    cy: f32,
    width: f32,
    height: f32,
    rotation: f32,
    fill_color: Rgba,
    stroke_color: Rgba,
    stroke_width: f32,
    window: &mut Window,
) {
    let hw = width * 0.5;
    let hh = height * 0.5;
    let (sin_r, cos_r) = if rotation.is_finite() && rotation.abs() > 1e-6 {
        rotation.sin_cos()
    } else {
        (0.0, 1.0)
    };
    let local = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)];
    let pts = local.map(|(lx, ly)| {
        point(
            px(cx + lx * cos_r - ly * sin_r),
            px(cy + lx * sin_r + ly * cos_r),
        )
    });

    let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    fill.move_to(pts[0]);
    for &p in &pts[1..] {
        fill.line_to(p);
    }
    fill.close();
    if let Ok(built) = fill.build() {
        window.paint_path(built, fill_color);
    }

    let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: stroke_width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    stroke.move_to(pts[0]);
    for &p in &pts[1..] {
        stroke.line_to(p);
    }
    stroke.close();
    if let Ok(built) = stroke.build() {
        window.paint_path(built, stroke_color);
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_selection_overlay(
    box_rect: crate::ink::PageRect,
    display_rot: f32,
    item_boxes: &[(crate::ink::PageRect, f32)],
    is_locked: bool,
    can_resize: bool,
    can_rotate: bool,
    active_resize: Option<crate::document::ResizeHandle>,
    is_rotating: bool,
    metrics: crate::document::ResizeHandleMetrics,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let to_screen_xy = |p: Vec2| (ox + p.x * zoom, oy + p.y * zoom);
    let to_screen_pt = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));
    let rect_corners = |r: crate::ink::PageRect, rot: f32| -> [Vec2; 4] {
        let c = r.center();
        let raw = [
            Vec2::new(r.x, r.y),
            Vec2::new(r.x + r.width, r.y),
            Vec2::new(r.x + r.width, r.y + r.height),
            Vec2::new(r.x, r.y + r.height),
        ];
        if rot.is_finite() && rot.abs() > 1e-6 {
            raw.map(|p| crate::ink::rotate_point(p, c, rot))
        } else {
            raw
        }
    };

    let indigo = if is_locked {
        rgb(0xd97706)
    } else {
        rgb(0x4f46e5)
    };
    let item_outline_color = if is_locked {
        rgba(0xd9770699)
    } else {
        rgba(0x4f46e580)
    };
    let group_fill_color = if is_locked {
        rgba(0xd9770610)
    } else {
        rgba(0x4f46e50a)
    };
    let white = rgb(0xffffff);

    // 1. Individual item outlines for multi-selection.
    for &(item_rect, item_rot) in item_boxes {
        let corners = rect_corners(item_rect, item_rot);
        let mut path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.0,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        path.move_to(to_screen_pt(corners[0]));
        for &c in &corners[1..] {
            path.line_to(to_screen_pt(c));
        }
        path.close();
        if let Ok(built) = path.build() {
            window.paint_path(built, item_outline_color);
        }
    }

    // 2. Main selection box fill (multi-select) + dashed border.
    let main_corners = rect_corners(box_rect, display_rot);
    if !item_boxes.is_empty() {
        let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        fill.move_to(to_screen_pt(main_corners[0]));
        for &c in &main_corners[1..] {
            fill.line_to(to_screen_pt(c));
        }
        fill.close();
        if let Ok(built) = fill.build() {
            window.paint_path(built, group_fill_color);
        }
    }

    paint_dashed_polyline(
        &main_corners,
        true,
        1.5,
        5.0,
        3.0,
        indigo,
        origin,
        zoom,
        window,
    );

    if is_locked {
        return;
    }

    let center = box_rect.center();

    // 3. Rotation stem, pivot marker (during live rotation), and circular handle.
    if can_rotate {
        let top_local = Vec2::new(box_rect.x + box_rect.width * 0.5, box_rect.y);
        let top_pt = if display_rot.abs() > 1e-6 {
            crate::ink::rotate_point(top_local, center, display_rot)
        } else {
            top_local
        };
        let rot_pt = crate::document::rotate_handle_position(box_rect, zoom, display_rot);

        let mut stem = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.4,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        stem.move_to(to_screen_pt(top_pt));
        stem.line_to(to_screen_pt(rot_pt));
        if let Ok(built) = stem.build() {
            window.paint_path(built, indigo);
        }

        if is_rotating {
            let (pcx, pcy) = to_screen_xy(center);
            paint_filled_circle(pcx, pcy, 4.0, rgba(0xffffffd9), window);
            paint_filled_circle(pcx, pcy, 2.2, indigo, window);
        }

        let (rcx, rcy) = to_screen_xy(rot_pt);
        let r = metrics.rotate_handle_radius_px;
        paint_filled_circle(
            rcx,
            rcy,
            r,
            if is_rotating { indigo } else { white },
            window,
        );
        paint_stroked_circle(
            rcx,
            rcy,
            r,
            1.8,
            if is_rotating { white } else { indigo },
            window,
        );
        paint_filled_circle(
            rcx,
            rcy,
            1.8,
            if is_rotating { white } else { indigo },
            window,
        );
    }

    // 4. Rotated square resize handles (corners + visible edge midpoints).
    if can_resize {
        for handle in crate::document::ResizeHandle::ALL {
            if !metrics.is_handle_visible(handle) {
                continue;
            }
            let pos = if display_rot.abs() > 1e-6 {
                crate::ink::rotate_point(handle.position(box_rect), center, display_rot)
            } else {
                handle.position(box_rect)
            };
            let (hx, hy) = to_screen_xy(pos);
            let is_active = active_resize == Some(handle);
            paint_rotated_rect(
                hx,
                hy,
                metrics.handle_size_px,
                metrics.handle_size_px,
                display_rot,
                if is_active { indigo } else { white },
                if is_active { white } else { indigo },
                1.6,
                window,
            );
        }
    }
}

fn trace_circle_path(b: &mut PathBuilder, cx: f32, cy: f32, r: f32) {
    const K: f32 = 0.552_284_8;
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
}

fn paint_filled_circle(cx: f32, cy: f32, r: f32, color: Rgba, window: &mut Window) {
    let mut builder = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    trace_circle_path(&mut builder, cx, cy, r);
    if let Ok(path) = builder.build() {
        window.paint_path(path, color);
    }
}

fn paint_stroked_circle(cx: f32, cy: f32, r: f32, width: f32, color: Rgba, window: &mut Window) {
    let mut builder = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    trace_circle_path(&mut builder, cx, cy, r);
    if let Ok(path) = builder.build() {
        window.paint_path(path, color);
    }
}

fn paint_lasso_overlay(points: &[Vec2], origin: Point<Pixels>, zoom: f32, window: &mut Window) {
    if points.len() < 2 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let to_screen = |p: Vec2| (ox + p.x * zoom, oy + p.y * zoom);

    if points.len() >= 3 {
        let mut fill_path = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::EvenOdd,
        }));
        let (x0, y0) = to_screen(points[0]);
        fill_path.move_to(point(px(x0), px(y0)));
        for &pt in &points[1..] {
            let (sx, sy) = to_screen(pt);
            fill_path.line_to(point(px(sx), px(sy)));
        }
        fill_path.close();
        if let Ok(path) = fill_path.build() {
            window.paint_path(path, rgba(0x4f46e514));
        }
    }

    const DASH_LEN: f32 = 5.0;
    const GAP_LEN: f32 = 4.0;
    let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.5,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    let mut drawing = true;
    let mut remain = DASH_LEN;
    let edge_count = if points.len() >= 3 {
        points.len()
    } else {
        points.len() - 1
    };
    for i in 0..edge_count {
        let (mut ax, mut ay) = to_screen(points[i]);
        let (bx, by) = to_screen(points[(i + 1) % points.len()]);
        let dx = bx - ax;
        let dy = by - ay;
        let mut seg_len = dx.hypot(dy);
        if seg_len <= 1e-4 {
            continue;
        }
        let ux = dx / seg_len;
        let uy = dy / seg_len;
        while seg_len > 1e-4 {
            let step = seg_len.min(remain);
            let nx = ax + ux * step;
            let ny = ay + uy * step;
            if drawing {
                stroke.move_to(point(px(ax), px(ay)));
                stroke.line_to(point(px(nx), px(ny)));
            }
            ax = nx;
            ay = ny;
            seg_len -= step;
            remain -= step;
            if remain <= 1e-4 {
                drawing = !drawing;
                remain = if drawing { DASH_LEN } else { GAP_LEN };
            }
        }
    }
    if let Ok(path) = stroke.build() {
        window.paint_path(path, rgb(0x4f46e5));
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
        self.cards.begin_frame(cx);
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
            self.state.annotation_menu = None;
            self.cancel_selection_style_preview();
            self.clear_properties_inspector_state();
        }
        if let Some(preview) = self.state.selection_style_preview.as_ref()
            && (self.state.show_shelf
                || self.tab.read_only
                || self.tab.sizes.is_empty()
                || preview.tab_uid != self.tab.uid
                || preview.revision != self.tab.history.revision
                || self.object.as_ref().is_none_or(|sel| {
                    sel.revision != self.tab.history.revision || sel.page != preview.page
                }))
        {
            self.cancel_selection_style_preview();
        }
        if let Some(menu) = self.state.annotation_menu.as_ref() {
            let stale_selection = menu.selected_count > 0
                && self.object.as_ref().is_none_or(|sel| {
                    sel.revision != self.tab.history.revision
                        || sel.page != menu.page
                        || sel.indices.len() != menu.selected_count
                });
            let invalid = self.state.show_shelf
                || self.tab.read_only
                || self.tab.sizes.is_empty()
                || menu.tab_uid != self.tab.uid
                || menu.revision != self.tab.history.revision
                || menu.page >= self.tab.sizes.len()
                || stale_selection;
            if invalid {
                self.state.annotation_menu = None;
            }
        }
        self.state.can_undo = !self.tab.read_only && self.tab.history.can_undo();
        self.state.bookmarks.clone_from(&self.tab.bookmarks);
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

        self.state.ruler_open = self.is_ruler_visible();
        if self.state.ruler_open {
            self.ruler.ensure_positioned(w, h);
        } else {
            self.ruler.cancel_drag();
            self.release_ruler_edge_capture();
        }
        let viewport_el = if !self.state.show_shelf {
            // Leave room for the border tiles and thumbnails on very large displays.
            let max_dpr = (32. * 1024. * 1024. / (w * h)).sqrt();
            let dpr = self.render_quality.dpr(window.scale_factor()).min(max_dpr);
            self.state.quality = self.render_quality;
            self.wanted = self
                .tab
                .view
                .tiles_with_prefetch(dpr, self.render_quality.prefetch);
            let ruler_cursor = if self.state.ruler_open && !self.has_menu_or_modal_overlay() {
                self.ruler.drag_cursor().or_else(|| {
                    self.hover_pos
                        .map(|p| self.local(p))
                        .and_then(|(x, y)| self.ruler.hover_cursor(x, y))
                })
            } else {
                None
            };
            let cursor = ruler_cursor.unwrap_or_else(|| match self.state.tool {
                Tool::Hand if self.pan.is_some() => CursorStyle::ClosedHand,
                Tool::Hand => CursorStyle::OpenHand,
                Tool::Select if self.state.text_only_selection => CursorStyle::IBeam,
                Tool::Select | Tool::Lasso if self.is_rotating_object() => CursorStyle::ClosedHand,
                Tool::Select | Tool::Lasso if self.is_editing_vertex_or_endpoint() => {
                    CursorStyle::Crosshair
                }
                Tool::Select | Tool::Lasso if self.active_resize_cursor().is_some() => {
                    self.active_resize_cursor().unwrap()
                }
                Tool::Select | Tool::Lasso if self.moving_object() => CursorStyle::ClosedHand,
                Tool::Select | Tool::Lasso if self.has_active_select_gesture() => {
                    CursorStyle::Crosshair
                }
                Tool::Select if self.selection.as_ref().is_some_and(|s| s.dragging) => {
                    CursorStyle::IBeam
                }
                Tool::Select => CursorStyle::Arrow,
                Tool::Lasso => CursorStyle::Crosshair,
                Tool::Text => CursorStyle::IBeam,
                _ => CursorStyle::Crosshair,
            });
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
            if let Some(loupe_el) = self.handle_loupe_overlay(cx) {
                viewport = viewport.child(loupe_el);
            }
            if self.state.ruler_open {
                viewport = viewport.child(ui::render_virtual_ruler(
                    &self.ruler,
                    self.guides,
                    self.tab.view.zoom,
                    w,
                    h,
                    palette,
                    cx,
                ));
            }
            if let Some(overlay) = self.cursor_overlay() {
                viewport = viewport.child(overlay);
            }
            self.state.floating_selection = self.compute_floating_selection_bar(w, h);
            self.sync_properties_inspector(window, cx);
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
            self.state.floating_selection = None;
            self.clear_properties_inspector_state();
            self.cancel_selection_style_preview();
            self.loupe_surface.drop_cached_in_app(cx);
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
            .on_modifiers_changed(cx.listener(|this, ev: &ModifiersChangedEvent, _w, cx| {
                let prev_alt = this.alt_held;
                this.shift_held = ev.modifiers.shift;
                this.alt_held = ev.modifiers.alt;
                let mut changed = this.update_drag_modifiers(ev.modifiers.shift, ev.modifiers.alt);
                if this
                    .ruler
                    .update_drag_modifiers(&this.guides, ev.modifiers.alt)
                {
                    changed = true;
                }
                if let Some(drag_page) = this.shape_drag.as_ref().map(|d| d.page) {
                    let (edges, verts) = this.collect_page_shape_refs(drag_page);
                    let mods = this.draw_modifiers(ev.modifiers.shift, ev.modifiers.alt);
                    if let Some(drag) = this.shape_drag.as_mut() {
                        drag.refresh_modifiers_with_geometry(
                            this.guides,
                            this.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            this.tab.view.zoom,
                        );
                        changed = true;
                    }
                }
                if let Some(poly_page) = this.polygon_draw.as_ref().map(|p| p.page) {
                    let (edges, verts) = this.collect_page_shape_refs(poly_page);
                    let mods = this.draw_modifiers(ev.modifiers.shift, ev.modifiers.alt);
                    if let Some(poly) = this.polygon_draw.as_mut() {
                        poly.refresh_modifiers_with_geometry(
                            this.guides,
                            this.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            this.tab.view.zoom,
                        );
                        changed = true;
                    }
                }
                if let Some(freeform_page) = this.freeform_draw.as_ref().map(|f| f.page) {
                    let (edges, verts) = this.collect_page_shape_refs(freeform_page);
                    let mods = this.draw_modifiers(ev.modifiers.shift, ev.modifiers.alt);
                    if let Some(freeform) = this.freeform_draw.as_mut() {
                        freeform.refresh_modifiers_with_geometry(
                            this.guides,
                            this.shape_geometry,
                            mods,
                            &verts,
                            &edges,
                            this.tab.view.zoom,
                        );
                        changed = true;
                    }
                }
                if this.ink.is_hold_snapped() && prev_alt != this.alt_held {
                    changed = true;
                }
                if changed {
                    cx.notify();
                }
            }))
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, w, cx| {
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
                if !ev.dragging() && this.hover_pos.is_some() {
                    let (vw, vh) = this.dimensions(w);
                    let (lx, ly) = this.local(ev.position);
                    if lx < 0.0 || ly < 0.0 || lx > vw || ly > vh {
                        this.hover_pos = None;
                        if this.state.tool.is_ink_configurable() {
                            cx.notify();
                        }
                    }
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
                this.state.annotation_menu = None;
                this.queue.extend(paths.paths().iter().cloned());
                this.open_next(w, cx);
            }))
            .children(viewport_el)
            .child({
                if self.state.color_picker.is_none() {
                    self.color_picker_surface.drop_cached_in_app(cx);
                }
                ui::chrome(
                    self.state.clone(),
                    self.guides,
                    self.shape_geometry,
                    self.color_picker_surface.clone(),
                    cx,
                )
            })
            .children(self.card_dialog(cx))
    }
}

#[cfg(test)]
mod tests {
    use super::wheel_zoom_factor;
    use gpui::{ScrollDelta, point, px};

    #[test]
    fn geometric_tools_use_page_coordinates_and_preserve_drag_direction() {
        use super::super::drawing_guides::ShapeDrag;
        use super::{ShapeStyle, Tool, Vec2};
        use crate::ink::{FittedShape, PageRect};
        let style = ShapeStyle {
            color: 0x876543,
            width: 6.,
            sides: 7,
            ..Default::default()
        };
        let drag = ShapeDrag::from_endpoints(
            4,
            Tool::Rectangle,
            Vec2::new(80., 95.),
            Vec2::new(30., 15.),
            style,
        );
        let rect = drag.stroke().unwrap();
        assert_eq!((rect.page, rect.color, rect.width), (4, 0x876543, 6.));
        assert_eq!(
            rect.shape,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 30.,
                    y: 15.,
                    width: 50.,
                    height: 80.
                }
            }
        );
        let draw = |tool| {
            ShapeDrag::from_endpoints(4, tool, drag.start, drag.end, style)
                .stroke()
                .unwrap()
                .shape
        };
        let (p0, p1) = (drag.start, drag.end);
        assert_eq!(draw(Tool::Line), FittedShape::Line { p0, p1 });
        assert_eq!(draw(Tool::Arrow), FittedShape::Arrow { p0, p1 });
        assert_eq!(
            draw(Tool::Ellipse),
            FittedShape::Ellipse {
                cx: 55.,
                cy: 55.,
                rx: 25.,
                ry: 40.
            }
        );
        assert!(matches!(draw(Tool::Polygon), FittedShape::Polygon{points} if points.len()==7));
        assert!(
            ShapeDrag::from_endpoints(4, Tool::Rectangle, drag.start, drag.start, style)
                .stroke()
                .is_none()
        );
    }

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
