//! Annotation clipboard (Copy / Cut / Paste), plain-text paste, and Duplicate (`Ctrl+D`)
//! for Phase 5.1, matching `src/main.ts` (lines 7185-7550), `src/annotations/duplicate.ts`,
//! and `src/ui/components/context-menu.ts`.
//!
//! Supported annotations only: `Edit::Ink` (Pen & Highlighter), `Edit::Shape`
//! (Line, Arrow, Rectangle, Ellipse, Polygon), and `Edit::Text` (independent GPUI
//! `TextBox` entities with full UTF-8 / RTL / BiDi content preservation).

use super::objects::ObjectSelection;
use super::*;
use crate::document::{AddBatchKind, merge_rects, rotated_world_aabb, unlocked_bounds};
use crate::ink::{PageRect, Vec2};

/// Default diagonal offset (in page points) for `Ctrl+D` duplicate (`OFFSET = 12`).
pub(super) const DUPLICATE_OFFSET: f32 = 12.0;
const INTERNAL_CLIPBOARD_MARKER_PREFIX: &str = "veditor-annotations:v1:";
const TEXT_BOX_WIDTH: f32 = 320.0;
const TEXT_BOX_HEIGHT: f32 = 38.0;
const TEXT_PASTE_MIN_MARGIN: f32 = 12.0;

#[inline]
fn edit_rotation(edit: &Edit) -> f32 {
    match edit {
        Edit::Ink(s) => s.rotation,
        Edit::Shape(s) => s.rotation,
        Edit::Text { rotation, .. } => *rotation,
    }
}

/// Immutable snapshot of one copied/cut annotation.
///
/// Captures `Edit::Text` content eagerly at copy/cut time so subsequent edits to
/// the source text box, undo/redo, or closing the source tab never mutate or lose
/// clipboard contents.
#[derive(Clone, Debug)]
pub(super) struct ClipboardAnnotation {
    pub edit: Edit,
    pub text_content: Option<String>,
}

/// Application-wide internal annotation clipboard shared across pages and tabs.
#[derive(Clone, Debug)]
pub(super) struct AnnotationClipboard {
    token: u64,
    // Paste can hold this snapshot while creating entities without copying the whole selection.
    items: std::sync::Arc<[ClipboardAnnotation]>,
    prefer_internal: bool,
    window_deactivated_since_copy: bool,
}

impl AnnotationClipboard {
    pub(super) fn new(token: u64, items: Vec<ClipboardAnnotation>) -> Self {
        let prefer_internal = !items.is_empty();
        Self {
            token,
            items: items.into(),
            prefer_internal,
            window_deactivated_since_copy: false,
        }
    }

    pub(super) fn marker(&self) -> String {
        format!("{INTERNAL_CLIPBOARD_MARKER_PREFIX}{}", self.token)
    }

    pub(super) fn system_marker_item(&self) -> ClipboardItem {
        ClipboardItem::new_string_with_metadata(String::new(), self.marker())
    }

    #[cfg(test)]
    fn items(&self) -> &[ClipboardAnnotation] {
        &self.items
    }

    #[inline]
    pub(super) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    #[inline]
    pub(super) fn len(&self) -> usize {
        self.items.len()
    }

    pub(super) fn note_window_deactivated(&mut self) {
        self.window_deactivated_since_copy = true;
    }

    pub(super) fn clear_internal_preference(&mut self) {
        self.prefer_internal = false;
    }
}

/// Resolution result for `Ctrl+V` on the canvas.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PasteSource {
    InternalAnnotations,
    ExternalPlainText(String),
    ExternalUnsupported,
    Empty,
}

/// Resolves clipboard precedence between Veditor's internal annotation snapshot
/// and the OS clipboard (`cx.read_from_clipboard()`), ensuring a stale internal
/// clipboard never overrides an external copy:
///
/// 1. Exact internal marker metadata match -> `InternalAnnotations`.
/// 2. External image or file paths (without matching marker) -> `ExternalUnsupported`
///    (never falls back to stale internal annotations).
/// 3. External non-whitespace `ClipboardEntry::String` (without matching marker) ->
///    `ExternalPlainText` (supersedes internal annotations; covers external apps,
///    PDF text copies, and `TextBox` copies).
/// 4. Empty string or unreadable/None OS clipboard without matching marker:
///    only falls back to `InternalAnnotations` when `prefer_internal` is still set
///    AND the window has NOT been deactivated since the internal copy (handling
///    X11 clipboard managers that strip GPUI in-process metadata while working
///    inside Veditor, while refusing to override an unknown external copy after
///    switching away from the window).
pub(super) fn resolve_paste_source(
    system_item: Option<&ClipboardItem>,
    internal: Option<&AnnotationClipboard>,
) -> PasteSource {
    let active_internal = internal.filter(|c| !c.is_empty());

    if let (Some(item), Some(clip)) = (system_item, active_internal) {
        let expected = clip.marker();
        if item.metadata().is_some_and(|m| m == &expected) {
            return PasteSource::InternalAnnotations;
        }
    }

    if let Some(item) = system_item {
        let mut has_unsupported = false;
        let mut plain = String::new();
        for entry in item.entries() {
            match entry {
                ClipboardEntry::String(s) => plain.push_str(&s.text),
                ClipboardEntry::Image(_) | ClipboardEntry::ExternalPaths(_) => {
                    has_unsupported = true;
                }
            }
        }
        if has_unsupported {
            return PasteSource::ExternalUnsupported;
        }
        if !plain.trim().is_empty() {
            return PasteSource::ExternalPlainText(plain);
        }
    }

    if let Some(clip) = active_internal
        && clip.prefer_internal
        && !clip.window_deactivated_since_copy
    {
        return PasteSource::InternalAnnotations;
    }

    PasteSource::Empty
}

/// Normalizes plain text from the clipboard for insertion into Veditor's
/// multiline text annotation, preserving full UTF-8 / RTL / Persian /
/// Arabic / ZWNJ text while rejecting empty or whitespace-only payloads.
pub(super) fn normalize_plain_text_for_paste(raw: &str) -> Option<String> {
    let lf = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed_lines = lf.trim_matches('\n');
    if trimmed_lines.trim().is_empty() {
        return None;
    }
    Some(trimmed_lines.to_owned())
}

/// Resolves the target `(page, point, from_pointer)` for `Ctrl+V` matching
/// `main:src/main.ts` (`pasteAnnotationsFromClipboard` / `pasteTextToPageOrStickyNote`):
/// 1. If the pointer is currently inside a page in the viewport -> that page & point.
/// 2. Else the current active page's visible viewport intersection center (when > 20px).
/// 3. Else the active page's geometric center.
pub(super) fn compute_paste_target(
    pointer_hit: Option<(usize, Vec2)>,
    current_page: usize,
    page_sizes: &[(f32, f32)],
    page_rect_fn: impl Fn(usize) -> (f32, f32, f32, f32),
    viewport_size: (f32, f32),
    zoom: f32,
) -> Option<(usize, Vec2, bool)> {
    if page_sizes.is_empty() {
        return None;
    }
    if let Some((page, pt)) = pointer_hit
        && page < page_sizes.len()
        && pt.x.is_finite()
        && pt.y.is_finite()
    {
        return Some((page, pt, true));
    }

    let page = current_page.min(page_sizes.len() - 1);
    let (pw, ph) = page_sizes[page];
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.05)
    } else {
        1.0
    };
    let (vw, vh) = viewport_size;
    let (pg_left, pg_top, pg_w, pg_h) = page_rect_fn(page);
    if vw > 0.0 && vh > 0.0 && pg_w > 0.0 && pg_h > 0.0 {
        let vis_left = (0.0_f32 - pg_left).max(0.0);
        let vis_top = (0.0_f32 - pg_top).max(0.0);
        let vis_right = (vw - pg_left).min(pg_w);
        let vis_bottom = (vh - pg_top).min(pg_h);
        if vis_right - vis_left > 20.0 && vis_bottom - vis_top > 20.0 {
            return Some((
                page,
                Vec2::new(
                    ((vis_left + vis_right) * 0.5) / safe_zoom,
                    ((vis_top + vis_bottom) * 0.5) / safe_zoom,
                ),
                false,
            ));
        }
    }

    Some((page, Vec2::new(pw * 0.5, ph * 0.5), false))
}

fn compute_group_world_bounds(items: &[ClipboardAnnotation]) -> Option<PageRect> {
    merge_rects(items.iter().filter_map(|item| {
        let b = unlocked_bounds(&item.edit)?;
        Some(rotated_world_aabb(b, edit_rotation(&item.edit)))
    }))
}

fn clamp_group_top_left_delta(
    source_box: PageRect,
    desired_top_left: Vec2,
    page_size: (f32, f32),
) -> Option<(f32, f32)> {
    let (pw, ph) = page_size;
    if !desired_top_left.x.is_finite()
        || !desired_top_left.y.is_finite()
        || !pw.is_finite()
        || !ph.is_finite()
        || pw < 0.0
        || ph < 0.0
    {
        return None;
    }
    let clamped_x = desired_top_left
        .x
        .clamp(0.0, (pw - source_box.width).max(0.0));
    let clamped_y = desired_top_left
        .y
        .clamp(0.0, (ph - source_box.height).max(0.0));
    let dx = clamped_x - source_box.x;
    let dy = clamped_y - source_box.y;
    (dx.is_finite() && dy.is_finite()).then_some((dx, dy))
}

/// Computes the `(dx, dy)` translation that centers a clipboard annotation group
/// around `target_center` (matching `mergeBoundingBoxes` centering in `main.ts`),
/// clamped to `page_size` so groups stay inside page bounds where possible while
/// preserving relative positions.
pub(super) fn compute_annotation_paste_delta(
    items: &[ClipboardAnnotation],
    target_center: Vec2,
    page_size: (f32, f32),
) -> Option<(f32, f32)> {
    if items.is_empty() || !target_center.x.is_finite() || !target_center.y.is_finite() {
        return None;
    }
    let source_box = compute_group_world_bounds(items)?;
    let desired_top_left = Vec2::new(
        target_center.x - source_box.width * 0.5,
        target_center.y - source_box.height * 0.5,
    );
    clamp_group_top_left_delta(source_box, desired_top_left, page_size)
}

/// Computes the `(dx, dy)` translation placing a clipboard annotation group's
/// top-left corner at `target_top_left` (matching `context-menu.ts`), clamped so
/// groups that fit on `page_size` stay inside page bounds.
pub(super) fn compute_annotation_paste_delta_top_left(
    items: &[ClipboardAnnotation],
    target_top_left: Vec2,
    page_size: (f32, f32),
) -> Option<(f32, f32)> {
    if items.is_empty() {
        return None;
    }
    let source_box = compute_group_world_bounds(items)?;
    clamp_group_top_left_delta(source_box, target_top_left, page_size)
}

/// Computes the `(dx, dy)` translation for `Ctrl+D` duplicate (`+12, +12` pt),
/// clamping the duplicated group's world bounding box to `page_size` identically
/// to paste so copies stay inside page bounds where possible while preserving
/// relative positions.
pub(super) fn compute_annotation_duplicate_delta(
    items: &[ClipboardAnnotation],
    page_size: (f32, f32),
) -> Option<(f32, f32)> {
    if items.is_empty() {
        return None;
    }
    let source_box = compute_group_world_bounds(items)?;
    let desired_top_left = Vec2::new(
        source_box.x + DUPLICATE_OFFSET,
        source_box.y + DUPLICATE_OFFSET,
    );
    clamp_group_top_left_delta(source_box, desired_top_left, page_size)
}

/// Computes the clamped top-left `(x, y)` for a pasted plain-text `Edit::Text` box.
pub(super) fn compute_text_paste_anchor(
    target_point: Vec2,
    from_pointer: bool,
    page_size: (f32, f32),
) -> (f32, f32) {
    let (pw, ph) = page_size;
    let raw_x = if from_pointer {
        target_point.x
    } else {
        target_point.x - TEXT_BOX_WIDTH * 0.5
    };
    let raw_y = if from_pointer {
        target_point.y
    } else {
        target_point.y - TEXT_BOX_HEIGHT * 0.5
    };
    let max_x = (pw - TEXT_BOX_WIDTH).max(0.0);
    let max_y = (ph - TEXT_BOX_HEIGHT).max(0.0);
    let min_x = TEXT_PASTE_MIN_MARGIN.min(max_x);
    let min_y = TEXT_PASTE_MIN_MARGIN.min(max_y);
    (raw_x.clamp(min_x, max_x), raw_y.clamp(min_y, max_y))
}

/// Deep-snapshots the active unlocked selection in ascending document Z-order.
pub(super) fn snapshot_selection(
    edits: &[Edit],
    selection: &ObjectSelection,
    revision: u64,
    read_text: impl Fn(u64) -> String,
) -> Option<Vec<ClipboardAnnotation>> {
    if selection.revision != revision || selection.is_dragging() || selection.indices.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(selection.indices.len());
    for &idx in &selection.indices {
        let edit = edits.get(idx)?;
        if edit.page() != selection.page || edit.is_locked() {
            return None;
        }
        let cloned = edit.cloned_for_page_and_offset(edit.page(), 0.0, 0.0, None);
        let text_content = edit.text_id().map(&read_text);
        out.push(ClipboardAnnotation {
            edit: cloned,
            text_content,
        });
    }
    (!out.is_empty()).then_some(out)
}

/// Materializes independent cloned edits targeting `target_page` offset by `(dx, dy)`,
/// assigning fresh unique text IDs for every `Edit::Text` while preserving order,
/// style, stroke kind, pressure/tilt metadata, and rotation.
pub(super) fn build_cloned_edits(
    items: &[ClipboardAnnotation],
    target_page: usize,
    dx: f32,
    dy: f32,
    mut alloc_text_id: impl FnMut() -> u64,
) -> Option<Vec<(Edit, Option<String>)>> {
    if items.is_empty() || !dx.is_finite() || !dy.is_finite() {
        return None;
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let (new_text_id, text_payload) = if item.edit.text_id().is_some() {
            (
                Some(alloc_text_id()),
                Some(item.text_content.clone().unwrap_or_default()),
            )
        } else {
            (None, None)
        };
        let next = item
            .edit
            .cloned_for_page_and_offset(target_page, dx, dy, new_text_id);
        out.push((next, text_payload));
    }
    Some(out)
}

struct MaterializedBatch {
    edits: Vec<Edit>,
    text_boxes: Vec<(u64, Entity<TextBox>)>,
}

impl Editor {
    fn materialize_cloned_edits(
        &mut self,
        items: &[ClipboardAnnotation],
        target_page: usize,
        dx: f32,
        dy: f32,
        cx: &mut Context<Self>,
    ) -> Option<MaterializedBatch> {
        let mut text_boxes: Vec<(u64, Entity<TextBox>)> = Vec::new();
        let pairs = build_cloned_edits(items, target_page, dx, dy, || {
            let id = self.next_id;
            self.next_id += 1;
            id
        })?;
        let mut edits = Vec::with_capacity(pairs.len());
        for (edit, text_payload) in pairs {
            if let (Edit::Text { id, card: None, .. }, Some(content)) = (&edit, text_payload) {
                let id = *id;
                let entity = self.create_observed_text_box(&content, cx);
                text_boxes.push((id, entity));
            }
            edits.push(edit);
        }
        Some(MaterializedBatch { edits, text_boxes })
    }

    fn create_observed_text_box(&self, content: &str, cx: &mut Context<Self>) -> Entity<TextBox> {
        let entity = cx.new(TextBox::new);
        if !content.is_empty() {
            entity.update(cx, |tb, cx| tb.set_value(content, cx));
        }
        let uid = self.tab.uid;
        let mut revision = entity.read(cx).revision();
        cx.observe(&entity, move |editor, field, cx| {
            let next = field.read(cx).revision();
            if next != revision {
                revision = next;
                if let Some(tab) = std::iter::once(&mut editor.tab)
                    .chain(editor.others.iter_mut())
                    .find(|t| t.uid == uid)
                {
                    tab.history.revision += 1;
                    cx.notify();
                }
            }
        })
        .detach();
        entity
    }

    pub(super) fn clear_internal_clipboard_preference(&mut self) {
        if let Some(clip) = &mut self.annotation_clipboard {
            clip.clear_internal_preference();
        }
    }

    pub(super) fn note_clipboard_window_deactivated(&mut self) {
        if let Some(clip) = &mut self.annotation_clipboard {
            clip.note_window_deactivated();
        }
    }

    fn read_annotation_text(&self, id: u64, cx: &Context<Self>) -> String {
        if let Some(Edit::Text {
            card: Some(card), ..
        }) = self
            .tab
            .history
            .edits
            .iter()
            .find(|e| e.text_id() == Some(id))
        {
            return card.body.clone();
        }
        self.tab
            .boxes
            .get(&id)
            .map(|e| e.read(cx).value().to_owned())
            .or_else(|| self.tab.readonly_text.get(&id).cloned())
            .unwrap_or_default()
    }

    fn can_use_canvas_clipboard(&self) -> bool {
        !self.tab.sizes.is_empty()
            && !self.state.show_shelf
            && !self.renderer.loading
            && !self.has_menu_or_modal_overlay()
            && self.state.profile_form_mode.is_none()
            && self.dragging_slider.is_none()
            && !(self.state.page_selection.is_some()
                && self.state.sidebar
                && self.state.sidebar_tab == SidebarTab::Thumbnails)
            && !self.tab.history.is_erasing()
            && !self.moving_object()
            && !self.has_active_select_gesture()
            && !self.ink.is_active()
            && self.shape_drag.is_none()
            && self.freeform_draw.is_none()
    }

    fn store_annotation_clipboard(
        &mut self,
        items: Vec<ClipboardAnnotation>,
        cx: &mut Context<Self>,
    ) {
        self.next_clipboard_token = self.next_clipboard_token.wrapping_add(1).max(1);
        let clip = AnnotationClipboard::new(self.next_clipboard_token, items);
        cx.write_to_clipboard(clip.system_marker_item());
        self.annotation_clipboard = Some(clip);
    }

    fn switch_to_select_after_paste(&mut self) {
        self.cancel();
        if self.state.active_slot_id.take().is_some() {
            self.state.ink = self.tab.builtin_ink.clone();
        }
        self.state.tool = Tool::Select;
        self.state.text_only_selection = false;
        self.prev_non_hand_tool = Some(Tool::Select);
        self.prev_non_hand_text_only = false;
        self.selection = None;
    }

    fn resolve_current_paste_target(&self, window: &Window) -> Option<(usize, Vec2, bool)> {
        let (vw, vh) = self.dimensions(window);
        let pointer_hit = self.hover_pos.and_then(|pos| {
            let (lx, ly) = self.local(pos);
            if !lx.is_finite() || !ly.is_finite() || lx < 0.0 || ly < 0.0 || lx > vw || ly > vh {
                return None;
            }
            let (page, x, y) = self.tab.view.hit(lx, ly)?;
            Some((page, Vec2::new(x, y)))
        });
        compute_paste_target(
            pointer_hit,
            self.tab.view.current(),
            &self.tab.sizes,
            |p| self.tab.view.rect(p),
            (vw, vh),
            self.tab.view.zoom,
        )
    }

    /// Handles `Ctrl+C` when the canvas editor is focused:
    /// 1. Preserves PDF text selection copy first (including in read-only tabs)
    ///    and clears internal annotation preference so a following `Ctrl+V`
    ///    pastes the copied PDF text.
    /// 2. Otherwise copies the active unlocked annotation selection as a deep
    ///    snapshot and writes our internal marker to the OS clipboard.
    pub(super) fn copy_selection_or_annotations(&mut self, cx: &mut Context<Self>) -> bool {
        if self.copy_selection(cx) {
            self.clear_internal_clipboard_preference();
            return true;
        }
        if self.tab.read_only || !self.can_use_canvas_clipboard() {
            return false;
        }
        let Some(sel) = self.object.as_ref() else {
            return false;
        };
        let Some(snapshot) = snapshot_selection(
            &self.tab.history.edits,
            sel,
            self.tab.history.revision,
            |id| self.read_annotation_text(id, cx),
        ) else {
            if sel.revision != self.tab.history.revision {
                self.object = None;
            }
            return false;
        };
        let count = snapshot.len();
        self.store_annotation_clipboard(snapshot, cx);
        let msg = if count > 1 {
            format!("{count} annotations copied")
        } else {
            "Annotation copied".to_owned()
        };
        self.show_toast(msg, ToastKind::Success);
        cx.notify();
        true
    }

    /// Handles `Ctrl+X` when the canvas editor is focused: snapshots the selected
    /// annotations to the clipboard and deletes them in one atomic undo gesture.
    pub(super) fn cut_selected_annotations(&mut self, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only || !self.can_use_canvas_clipboard() {
            return false;
        }
        if self
            .selection
            .as_ref()
            .and_then(|s| s.hit.as_ref())
            .is_some_and(|h| !h.text.is_empty())
        {
            return false;
        }
        let Some(sel) = self.object.clone() else {
            return false;
        };
        let Some(snapshot) = snapshot_selection(
            &self.tab.history.edits,
            &sel,
            self.tab.history.revision,
            |id| self.read_annotation_text(id, cx),
        ) else {
            if sel.revision != self.tab.history.revision {
                self.object = None;
            }
            return false;
        };
        if !self.tab.history.remove_edits(&sel.indices) {
            return false;
        }
        let count = snapshot.len();
        self.store_annotation_clipboard(snapshot, cx);
        self.object = None;
        self.prune_unreachable_boxes();
        let msg = if count > 1 {
            format!("{count} annotations cut")
        } else {
            "Annotation cut".to_owned()
        };
        self.show_toast(msg, ToastKind::Success);
        cx.notify();
        true
    }

    /// Handles `Ctrl+D` when the canvas editor is focused: duplicates the active
    /// annotation selection offset by `(12, 12)` page points in one atomic undo
    /// gesture, creating independent fresh `TextBox` entities and selecting only
    /// the newly created items.
    pub(super) fn duplicate_selected_annotations(&mut self, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only || !self.can_use_canvas_clipboard() {
            return false;
        }
        let Some(sel) = self.object.clone() else {
            return false;
        };
        let Some(&page_size) = self.tab.sizes.get(sel.page) else {
            return false;
        };
        let Some(snapshot) = snapshot_selection(
            &self.tab.history.edits,
            &sel,
            self.tab.history.revision,
            |id| self.read_annotation_text(id, cx),
        ) else {
            if sel.revision != self.tab.history.revision {
                self.object = None;
            }
            return false;
        };
        let Some((dx, dy)) = compute_annotation_duplicate_delta(&snapshot, page_size) else {
            return false;
        };
        let Some(batch) = self.materialize_cloned_edits(&snapshot, sel.page, dx, dy, cx) else {
            return false;
        };

        let Some(new_range) = self
            .tab
            .history
            .push_many(batch.edits, AddBatchKind::Duplicate)
        else {
            return false;
        };
        for (id, entity) in batch.text_boxes {
            self.tab.boxes.insert(id, entity);
        }
        let count = new_range.len();
        self.object = ObjectSelection::from_indices(
            &self.tab.history.edits,
            self.tab.history.revision,
            sel.page,
            new_range,
        );
        self.prune_unreachable_boxes();
        let msg = if count > 1 {
            format!("{count} annotations duplicated")
        } else {
            "Annotation duplicated".to_owned()
        };
        self.show_toast(msg, ToastKind::Success);
        cx.notify();
        true
    }

    /// Returns the context-menu Paste item label when pasteable internal
    /// annotations or external plain text are currently available, or `None`
    /// when clipboard is empty or holds unsupported external data.
    pub(super) fn context_menu_paste_label(&self, cx: &Context<Self>) -> Option<String> {
        let system_item = cx.read_from_clipboard();
        match resolve_paste_source(system_item.as_ref(), self.annotation_clipboard.as_ref()) {
            PasteSource::InternalAnnotations => {
                let count = self.annotation_clipboard.as_ref()?.len();
                if count == 0 {
                    return None;
                }
                Some(if count > 1 {
                    format!("Paste {count} items")
                } else {
                    "Paste item".to_owned()
                })
            }
            PasteSource::ExternalPlainText(raw) => {
                normalize_plain_text_for_paste(&raw).map(|_| "Paste text".to_owned())
            }
            PasteSource::ExternalUnsupported | PasteSource::Empty => None,
        }
    }

    /// Handles `Ctrl+V` when the canvas editor is focused:
    /// - Resolves internal annotations vs external OS clipboard via [`resolve_paste_source`].
    /// - Pastes single/multi annotations across pages/tabs centered at pointer or
    ///   visible viewport center in one atomic undo gesture, switching to `Tool::Select`
    ///   and selecting the newly pasted items.
    /// - Pastes external plain text as a new `Edit::Text` box when appropriate.
    /// - Never lets stale internal annotations override an external copy.
    pub(super) fn paste_from_clipboard(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.paste_from_clipboard_at(None, window, cx)
    }

    /// Pastes clipboard content either at an explicit context-menu `(page, point)`
    /// target or at the current pointer / viewport center when `explicit_target` is `None`.
    pub(super) fn paste_from_clipboard_at(
        &mut self,
        explicit_target: Option<(usize, Vec2)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only || !self.can_use_canvas_clipboard() {
            return false;
        }
        if let Some((page, pt)) = explicit_target
            && (page >= self.tab.sizes.len() || !pt.x.is_finite() || !pt.y.is_finite())
        {
            return false;
        }
        let system_item = cx.read_from_clipboard();
        let source = resolve_paste_source(system_item.as_ref(), self.annotation_clipboard.as_ref());
        match source {
            PasteSource::InternalAnnotations => {
                self.paste_internal_annotations_at(explicit_target, window, cx)
            }
            PasteSource::ExternalPlainText(raw_text) => {
                self.clear_internal_clipboard_preference();
                self.paste_plain_text_box_at(&raw_text, explicit_target, window, cx)
            }
            PasteSource::ExternalUnsupported => {
                self.clear_internal_clipboard_preference();
                false
            }
            PasteSource::Empty => false,
        }
    }

    fn paste_internal_annotations_at(
        &mut self,
        explicit_target: Option<(usize, Vec2)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(items) = self
            .annotation_clipboard
            .as_ref()
            .filter(|c| !c.is_empty())
            .map(|c| c.items.clone())
        else {
            return false;
        };
        let (target_page, dx, dy) = if let Some((page, pt)) = explicit_target {
            let Some(&page_size) = self.tab.sizes.get(page) else {
                return false;
            };
            let Some((dx, dy)) = compute_annotation_paste_delta_top_left(&items, pt, page_size)
            else {
                return false;
            };
            (page, dx, dy)
        } else {
            let Some((page, target_center, _)) = self.resolve_current_paste_target(window) else {
                return false;
            };
            let Some(&page_size) = self.tab.sizes.get(page) else {
                return false;
            };
            let Some((dx, dy)) = compute_annotation_paste_delta(&items, target_center, page_size)
            else {
                return false;
            };
            (page, dx, dy)
        };

        let Some(batch) = self.materialize_cloned_edits(&items, target_page, dx, dy, cx) else {
            return false;
        };

        let Some(new_range) = self.tab.history.push_many(batch.edits, AddBatchKind::Paste) else {
            return false;
        };
        for (id, entity) in batch.text_boxes {
            self.tab.boxes.insert(id, entity);
        }
        let count = new_range.len();
        self.switch_to_select_after_paste();
        self.object = ObjectSelection::from_indices(
            &self.tab.history.edits,
            self.tab.history.revision,
            target_page,
            new_range,
        );
        self.prune_unreachable_boxes();
        let msg = if count > 1 {
            format!("{count} annotations pasted")
        } else {
            "Annotation pasted".to_owned()
        };
        self.show_toast(msg, ToastKind::Success);
        cx.notify();
        true
    }

    fn paste_plain_text_box_at(
        &mut self,
        raw_text: &str,
        explicit_target: Option<(usize, Vec2)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(cleaned) = normalize_plain_text_for_paste(raw_text) else {
            return false;
        };
        let Some((target_page, target_point, from_pointer)) = explicit_target
            .map(|(page, pt)| (page, pt, true))
            .or_else(|| self.resolve_current_paste_target(window))
        else {
            return false;
        };
        let Some(&page_size) = self.tab.sizes.get(target_page) else {
            return false;
        };
        let (x, y) = compute_text_paste_anchor(target_point, from_pointer, page_size);
        let mut card = crate::document::Card {
            body: cleaned,
            width: 320_f32.min(page_size.0),
            ..Default::default()
        };
        card.height = crate::text::engine::card_raster(&card, 1., true).0.max(38.);
        if card.height > page_size.1.min(2048.) {
            self.show_toast("Text is too tall for this page", ToastKind::Info);
            cx.notify();
            return false;
        }
        let y = y.min(page_size.1 - card.height);
        let id = self.next_id;
        self.next_id += 1;
        let edit = Edit::Text {
            card: Some(card.into()),
            id,
            page: target_page,
            x,
            y,
            locked: false,
            rotation: 0.0,
        };
        let Some(new_range) = self.tab.history.push_many(vec![edit], AddBatchKind::Paste) else {
            return false;
        };
        self.switch_to_select_after_paste();
        self.object = ObjectSelection::from_indices(
            &self.tab.history.edits,
            self.tab.history.revision,
            target_page,
            new_range,
        );
        self.prune_unreachable_boxes();
        self.show_toast("Text pasted onto page", ToastKind::Success);
        cx.notify();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AnnotationClipboard, ClipboardAnnotation, DUPLICATE_OFFSET, PasteSource,
        build_cloned_edits, compute_annotation_paste_delta, compute_paste_target,
        compute_text_paste_anchor, normalize_plain_text_for_paste, resolve_paste_source,
        snapshot_selection,
    };
    use crate::app::objects::ObjectSelection;
    use crate::document::{AddBatchKind, Edit, History};
    use crate::ink::{
        FittedShape, HighlighterBlendMode, HighlighterTip, PageRect, PenMode, ShapeStroke,
        SmoothingPreset, Stroke, StrokeKind, StrokePoint, Vec2,
    };
    use crate::input::{PressureCurve, PressureStrength};
    use gpui::{ClipboardEntry, ClipboardItem, ExternalPaths, Image, ImageFormat};
    use std::path::PathBuf;

    fn sample_pen(page: usize, x0: f32, y0: f32, rotation: f32) -> Edit {
        let mut s = Stroke::from_parts(
            page,
            StrokeKind::Pen(PenMode::Calligraphy),
            5.0,
            0x2563eb,
            0.8,
            true,
            PressureCurve::Firm,
            PressureStrength::Strong,
            SmoothingPreset::Medium,
            vec![
                StrokePoint::new(x0, y0, 0.35),
                StrokePoint::new(x0 + 40.0, y0 + 10.0, 0.75),
            ],
        );
        s.rotation = rotation;
        Edit::Ink(s)
    }

    fn sample_highlighter(page: usize, x0: f32, y0: f32) -> Edit {
        Edit::Ink(Stroke::from_parts(
            page,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            18.0,
            0xfacc15,
            0.38,
            false,
            PressureCurve::Linear,
            PressureStrength::Light,
            SmoothingPreset::Subtle,
            vec![
                StrokePoint::new(x0, y0, 0.5),
                StrokePoint::new(x0 + 80.0, y0, 0.5),
            ],
        ))
    }

    fn sample_shape(page: usize, x: f32, y: f32, rotation: f32) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x,
                    y,
                    width: 60.0,
                    height: 40.0,
                },
            },
            color: 0xef4444,
            width: 3.0,
            opacity: 0.9,
            style: Default::default(),
            locked: false,
            rotation,
        })
    }

    fn sample_text(id: u64, page: usize, x: f32, y: f32, rotation: f32) -> Edit {
        Edit::Text {
            card: None,
            id,
            page,
            x,
            y,
            locked: false,
            rotation,
        }
    }

    #[test]
    fn paste_precedence_marker_beats_empty_and_external_beats_stale_internal() {
        let items = vec![ClipboardAnnotation {
            edit: sample_shape(0, 10.0, 10.0, 0.0),
            text_content: None,
        }];
        let mut internal = AnnotationClipboard::new(7, items);
        let marker_item = internal.system_marker_item();

        // 1. Exact marker matches internal annotations.
        assert_eq!(
            resolve_paste_source(Some(&marker_item), Some(&internal)),
            PasteSource::InternalAnnotations
        );

        // 2. External plain text supersedes internal annotations.
        let external_text = ClipboardItem::new_string("سلام دنیا".to_owned());
        assert_eq!(
            resolve_paste_source(Some(&external_text), Some(&internal)),
            PasteSource::ExternalPlainText("سلام دنیا".to_owned())
        );

        // 3. External image never falls back to stale internal annotations.
        let external_img = ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            vec![0x89, 0x50, 0x4E, 0x47],
        ));
        assert_eq!(
            resolve_paste_source(Some(&external_img), Some(&internal)),
            PasteSource::ExternalUnsupported
        );

        // 4. External file paths never paste path text or stale internal annotations.
        let external_paths = ClipboardItem {
            entries: vec![ClipboardEntry::ExternalPaths(ExternalPaths(
                vec![PathBuf::from("/tmp/example.pdf")].into(),
            ))],
        };
        assert_eq!(
            resolve_paste_source(Some(&external_paths), Some(&internal)),
            PasteSource::ExternalUnsupported
        );

        // 5. While inside Veditor (no deactivation), empty/None OS clipboard still
        //    allows internal paste (handles X11 clipboard managers stripping metadata).
        assert_eq!(
            resolve_paste_source(None, Some(&internal)),
            PasteSource::InternalAnnotations
        );
        let stripped_empty = ClipboardItem::new_string(String::new());
        assert_eq!(
            resolve_paste_source(Some(&stripped_empty), Some(&internal)),
            PasteSource::InternalAnnotations
        );

        // 6. After window deactivation (user switched away to another app):
        //    - If Veditor still owns the clipboard (marker intact), internal still wins.
        internal.note_window_deactivated();
        assert_eq!(
            resolve_paste_source(Some(&marker_item), Some(&internal)),
            PasteSource::InternalAnnotations
        );
        //    - If marker is gone (None or empty), refuse to paste stale internal annotations!
        assert_eq!(
            resolve_paste_source(None, Some(&internal)),
            PasteSource::Empty
        );
        assert_eq!(
            resolve_paste_source(Some(&stripped_empty), Some(&internal)),
            PasteSource::Empty
        );

        // 7. Clearing internal preference (e.g., after PDF text copy) blocks fallback too.
        let mut cleared = AnnotationClipboard::new(8, internal.items().to_vec());
        cleared.clear_internal_preference();
        assert_eq!(
            resolve_paste_source(None, Some(&cleared)),
            PasteSource::Empty
        );
    }

    #[test]
    fn normalize_plain_text_preserves_rtl_and_zwnj_and_rejects_blank() {
        assert_eq!(normalize_plain_text_for_paste(""), None);
        assert_eq!(normalize_plain_text_for_paste("   \r\n\t\n "), None);
        assert_eq!(
            normalize_plain_text_for_paste("\r\nمی‌خواهم\r\nاین متن\n\nرا بچسبانم\n"),
            Some("می‌خواهم\nاین متن\n\nرا بچسبانم".to_owned())
        );
        assert_eq!(
            normalize_plain_text_for_paste("Hello world"),
            Some("Hello world".to_owned())
        );
    }

    #[test]
    fn paste_target_prefers_pointer_then_visible_center_then_page_center() {
        let sizes = [(600.0, 800.0), (500.0, 700.0)];

        // 1. Pointer inside page 1 wins.
        let hit = compute_paste_target(
            Some((1, Vec2::new(120.0, 240.0))),
            0,
            &sizes,
            |_| (0.0, 0.0, 600.0, 800.0),
            (800.0, 600.0),
            1.0,
        )
        .unwrap();
        assert_eq!(hit, (1, Vec2::new(120.0, 240.0), true));

        // 2. Without pointer, visible intersection center of current page at zoom=2.0.
        // Page rect is (-100, -200, 1200, 1600) in an 800x600 viewport ->
        // visible in page px is [100..900] x [200..800] -> center (500, 500) px -> (250, 250) pt.
        let vis = compute_paste_target(
            None,
            0,
            &sizes,
            |_| (-100.0, -200.0, 1200.0, 1600.0),
            (800.0, 600.0),
            2.0,
        )
        .unwrap();
        assert_eq!(vis, (0, Vec2::new(250.0, 250.0), false));

        // 3. When page is off-screen, falls back to page geometric center.
        let fallback = compute_paste_target(
            None,
            1,
            &sizes,
            |_| (0.0, -2000.0, 500.0, 700.0),
            (800.0, 600.0),
            1.0,
        )
        .unwrap();
        assert_eq!(fallback, (1, Vec2::new(250.0, 350.0), false));
    }

    #[test]
    fn text_paste_anchor_centers_fallback_and_clamps_to_page_bounds() {
        // From viewport center: centers 320x38 box around (300, 400) -> (140, 381).
        assert_eq!(
            compute_text_paste_anchor(Vec2::new(300.0, 400.0), false, (600.0, 800.0)),
            (140.0, 381.0)
        );
        // From pointer near top-left edge -> clamped to 12pt margin.
        assert_eq!(
            compute_text_paste_anchor(Vec2::new(2.0, 4.0), true, (600.0, 800.0)),
            (12.0, 12.0)
        );
        // From pointer near bottom-right edge -> kept inside page.
        assert_eq!(
            compute_text_paste_anchor(Vec2::new(590.0, 795.0), true, (600.0, 800.0)),
            (280.0, 762.0)
        );
        // Narrow page smaller than 320x38 clamps cleanly to 0 without panic.
        assert_eq!(
            compute_text_paste_anchor(Vec2::new(50.0, 10.0), true, (200.0, 30.0)),
            (0.0, 0.0)
        );
    }

    #[test]
    fn multi_annotation_snapshot_duplicate_and_cross_page_paste_preserve_order_style_rotation_rtl()
    {
        let mut h = History::default();
        h.push(sample_pen(0, 20.0, 30.0, 0.4));
        h.push(sample_highlighter(0, 40.0, 80.0));
        h.push(sample_shape(0, 100.0, 50.0, 0.75));
        h.push(sample_text(10, 0, 50.0, 120.0, 0.2));

        let sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1, 2, 3]).unwrap();
        let rtl_text = "سلام دنیا — متن آزمایشی ۱۲۳";
        let snapshot = snapshot_selection(&h.edits, &sel, h.revision, |id| {
            assert_eq!(id, 10);
            rtl_text.to_owned()
        })
        .unwrap();
        assert_eq!(snapshot.len(), 4);
        assert_eq!(snapshot[3].text_content.as_deref(), Some(rtl_text));

        // Duplicate (+12, +12) on same page, one undo gesture, fresh text ID.
        let mut next_id = 100u64;
        let dup_pairs =
            build_cloned_edits(&snapshot, 0, DUPLICATE_OFFSET, DUPLICATE_OFFSET, || {
                let id = next_id;
                next_id += 1;
                id
            })
            .unwrap();
        let dup_edits: Vec<Edit> = dup_pairs.iter().map(|(e, _)| e.clone()).collect();
        assert_eq!(dup_pairs[3].1.as_deref(), Some(rtl_text));
        assert_eq!(dup_edits[3].text_id(), Some(100));

        let dup_range = h.push_many(dup_edits, AddBatchKind::Duplicate).unwrap();
        assert_eq!(dup_range, 4..8);
        // Verify preserved order, style, rotation, and +12 offset.
        match &h.edits[4] {
            Edit::Ink(s) => {
                assert_eq!(s.page, 0);
                assert_eq!(s.kind, StrokeKind::Pen(PenMode::Calligraphy));
                assert_eq!(s.color(), 0x2563eb);
                assert!((s.rotation - 0.4).abs() < 1e-6);
                assert!((s.points()[0].x - 32.0).abs() < 1e-5);
                assert!((s.points()[0].y - 42.0).abs() < 1e-5);
            }
            _ => panic!("expected pen stroke at index 4"),
        }
        match &h.edits[5] {
            Edit::Ink(s) => {
                assert!(s.is_highlighter());
                assert_eq!(s.color(), 0xfacc15);
            }
            _ => panic!("expected highlighter at index 5"),
        }
        match &h.edits[6] {
            Edit::Shape(sh) => {
                assert_eq!(sh.color, 0xef4444);
                assert!((sh.rotation - 0.75).abs() < 1e-6);
                assert!(matches!(
                    sh.shape,
                    FittedShape::Rectangle { box_rect }
                        if (box_rect.x - 112.0).abs() < 1e-5 && (box_rect.y - 62.0).abs() < 1e-5
                ));
            }
            _ => panic!("expected rectangle at index 6"),
        }
        match &h.edits[7] {
            Edit::Text {
                id,
                page,
                x,
                y,
                rotation,
                ..
            } => {
                assert_eq!(*id, 100);
                assert_eq!(*page, 0);
                assert!((*x - 62.0).abs() < 1e-5);
                assert!((*y - 132.0).abs() < 1e-5);
                assert!((*rotation - 0.2).abs() < 1e-6);
            }
            _ => panic!("expected text at index 7"),
        }

        // Single undo removes all 4 duplicated items atomically.
        h.undo();
        assert_eq!(h.edits.len(), 4);
        assert!(h.reachable_text_ids().contains(&100));

        // Cross-page paste onto page 2 centered at (300, 400) in a separate document/tab.
        let mut other_tab_history = History::default();
        let (dx, dy) =
            compute_annotation_paste_delta(&snapshot, Vec2::new(300.0, 400.0), (600.0, 800.0))
                .unwrap();
        let pasted_pairs = build_cloned_edits(&snapshot, 2, dx, dy, || {
            let id = next_id;
            next_id += 1;
            id
        })
        .unwrap();
        let pasted_edits: Vec<Edit> = pasted_pairs.iter().map(|(e, _)| e.clone()).collect();
        let pasted_range = other_tab_history
            .push_many(pasted_edits, AddBatchKind::Paste)
            .unwrap();
        assert_eq!(pasted_range, 0..4);
        assert!(other_tab_history.edits.iter().all(|e| e.page() == 2));
        assert_eq!(other_tab_history.edits[3].text_id(), Some(101));
        assert_eq!(pasted_pairs[3].1.as_deref(), Some(rtl_text));

        // Verify pasted group is centered at (300, 400).
        let pasted_sel = ObjectSelection::from_indices(
            &other_tab_history.edits,
            other_tab_history.revision,
            2,
            pasted_range,
        )
        .unwrap();
        let c = pasted_sel.bounds.center();
        assert!((c.x - 300.0).abs() < 0.5, "center x={}", c.x);
        assert!((c.y - 400.0).abs() < 0.5, "center y={}", c.y);

        // Single undo clears all 4 pasted items atomically.
        other_tab_history.undo();
        assert!(other_tab_history.edits.is_empty());
        other_tab_history.redo();
        assert_eq!(other_tab_history.edits.len(), 4);
    }

    #[test]
    fn cut_undo_and_repeated_paste_keep_original_and_clones_independent() {
        let mut h = History::default();
        h.push(sample_shape(0, 10.0, 10.0, 0.0)); // index 0 (unselected)
        h.push(sample_text(42, 0, 30.0, 40.0, 0.3)); // index 1 (selected)
        h.push(sample_pen(0, 50.0, 60.0, 0.5)); // index 2 (selected)
        h.push(sample_highlighter(0, 80.0, 90.0)); // index 3 (unselected)

        let sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [1, 2]).unwrap();
        let mut live_text = "نسخه اصلی — RTL".to_owned();
        let snap = snapshot_selection(&h.edits, &sel, h.revision, |_| live_text.clone()).unwrap();
        let clip = AnnotationClipboard::new(1, snap);

        // Mutate live text after snapshot: clipboard snapshot must stay immutable.
        live_text = "متن تغییر یافته".to_owned();
        assert_eq!(
            clip.items()[0].text_content.as_deref(),
            Some("نسخه اصلی — RTL")
        );

        // Cut removes indices [1, 2] in one atomic undo gesture.
        assert!(h.remove_edits(&sel.indices));
        assert_eq!(h.edits.len(), 2);
        assert!(h.reachable_text_ids().contains(&42));

        // Undo restores original [1, 2] in exact Z-order with original text id 42.
        h.undo();
        assert_eq!(h.edits.len(), 4);
        assert_eq!(h.edits[1].text_id(), Some(42));
        assert!(matches!(h.edits[2], Edit::Ink(_)));

        // Repeated pastes allocate distinct fresh text IDs and keep original untouched.
        let mut next_id = 500u64;
        let p1 = build_cloned_edits(clip.items(), 0, 20.0, 20.0, || {
            let id = next_id;
            next_id += 1;
            id
        })
        .unwrap();
        let p2 = build_cloned_edits(clip.items(), 1, 5.0, 5.0, || {
            let id = next_id;
            next_id += 1;
            id
        })
        .unwrap();
        assert_eq!(p1[0].0.text_id(), Some(500));
        assert_eq!(p2[0].0.text_id(), Some(501));
        assert_eq!(p1[0].1.as_deref(), Some("نسخه اصلی — RTL"));
        assert_eq!(p2[0].1.as_deref(), Some("نسخه اصلی — RTL"));
        assert_eq!(p1[0].0.page(), 0);
        assert_eq!(p2[0].0.page(), 1);
        assert_eq!(live_text, "متن تغییر یافته");
    }

    #[test]
    fn snapshot_rejects_stale_revision_locked_or_dragging_selection() {
        let mut h = History::default();
        h.push(sample_shape(0, 10.0, 10.0, 0.0));
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]).unwrap();

        // Stale revision rejected.
        assert!(snapshot_selection(&h.edits, &sel, h.revision + 1, |_| String::new()).is_none());

        // Active drag rejected.
        sel.begin_drag(20.0, 20.0);
        assert!(snapshot_selection(&h.edits, &sel, h.revision, |_| String::new()).is_none());
        sel.cancel_drag();

        // Locked edit rejected.
        if let Edit::Shape(sh) = &mut h.edits[0] {
            sh.locked = true;
        }
        assert!(snapshot_selection(&h.edits, &sel, h.revision, |_| String::new()).is_none());
    }

    #[test]
    fn context_menu_paste_top_left_anchors_at_click_and_clamps_near_page_edges() {
        use super::compute_annotation_paste_delta_top_left;

        let items = vec![ClipboardAnnotation {
            edit: sample_shape(0, 20.0, 30.0, 0.0),
            text_content: None,
        }];
        let box_before = crate::document::unlocked_bounds(&items[0].edit).unwrap();

        // Interior click places top-left directly at click point.
        let (dx, dy) = compute_annotation_paste_delta_top_left(
            &items,
            Vec2::new(150.0, 220.0),
            (600.0, 800.0),
        )
        .unwrap();
        assert!((box_before.x + dx - 150.0).abs() < 1e-4);
        assert!((box_before.y + dy - 220.0).abs() < 1e-4);

        // Near bottom-right corner clamps cleanly within page bounds.
        let (dx_edge, dy_edge) = compute_annotation_paste_delta_top_left(
            &items,
            Vec2::new(590.0, 790.0),
            (600.0, 800.0),
        )
        .unwrap();
        assert!(box_before.x + dx_edge + box_before.width <= 600.0 + 1e-4);
        assert!(box_before.y + dy_edge + box_before.height <= 800.0 + 1e-4);

        // Non-finite target rejected.
        assert!(
            compute_annotation_paste_delta_top_left(
                &items,
                Vec2::new(f32::NAN, 10.0),
                (600.0, 800.0)
            )
            .is_none()
        );
    }

    #[test]
    fn ctrl_v_and_ctrl_d_clamp_group_world_bounds_including_rotated_and_oversized_preserving_relative_positions()
     {
        use super::{
            compute_annotation_duplicate_delta, compute_annotation_paste_delta_top_left,
            compute_group_world_bounds,
        };
        use crate::document::{rotated_world_aabb, unlocked_bounds};

        let world_box_of = |edits: &[Edit]| -> PageRect {
            let mut min_x = f32::INFINITY;
            let mut min_y = f32::INFINITY;
            let mut max_x = f32::NEG_INFINITY;
            let mut max_y = f32::NEG_INFINITY;
            for e in edits {
                let b = unlocked_bounds(e).unwrap();
                let rot = match e {
                    Edit::Ink(s) => s.rotation,
                    Edit::Shape(s) => s.rotation,
                    Edit::Text { rotation, .. } => *rotation,
                };
                let wb = rotated_world_aabb(b, rot);
                min_x = min_x.min(wb.x);
                min_y = min_y.min(wb.y);
                max_x = max_x.max(wb.x + wb.width);
                max_y = max_y.max(wb.y + wb.height);
            }
            PageRect::from_minmax(min_x, min_y, max_x, max_y)
        };

        // 1. Multi-item group with rotated shape + pen + highlighter near edges.
        let group = vec![
            ClipboardAnnotation {
                edit: sample_shape(0, 480.0, 680.0, std::f32::consts::FRAC_PI_4),
                text_content: None,
            },
            ClipboardAnnotation {
                edit: sample_pen(0, 520.0, 720.0, 0.3),
                text_content: None,
            },
            ClipboardAnnotation {
                edit: sample_highlighter(0, 500.0, 760.0),
                text_content: None,
            },
        ];
        let orig_centers: Vec<Vec2> = group
            .iter()
            .map(|it| unlocked_bounds(&it.edit).unwrap().center())
            .collect();
        let rel_offsets: Vec<Vec2> = orig_centers
            .iter()
            .map(|&c| Vec2::new(c.x - orig_centers[0].x, c.y - orig_centers[0].y))
            .collect();

        // Ctrl+V near top-left (5, 5) and bottom-right (595, 795) on 600x800 page.
        for target in [Vec2::new(5.0, 5.0), Vec2::new(595.0, 795.0)] {
            let (dx, dy) = compute_annotation_paste_delta(&group, target, (600.0, 800.0)).unwrap();
            let cloned: Vec<Edit> = build_cloned_edits(&group, 0, dx, dy, || 1)
                .unwrap()
                .into_iter()
                .map(|(e, _)| e)
                .collect();
            let wb = world_box_of(&cloned);
            assert!(wb.x >= -1e-3 && wb.y >= -1e-3, "clipped TL: {wb:?}");
            assert!(
                wb.x + wb.width <= 600.0 + 1e-3 && wb.y + wb.height <= 800.0 + 1e-3,
                "clipped BR: {wb:?}"
            );
            let c0 = unlocked_bounds(&cloned[0]).unwrap().center();
            for (i, edit) in cloned.iter().enumerate() {
                let ci = unlocked_bounds(edit).unwrap().center();
                assert!(((ci.x - c0.x) - rel_offsets[i].x).abs() < 1e-3);
                assert!(((ci.y - c0.y) - rel_offsets[i].y).abs() < 1e-3);
            }
        }

        // Ctrl+D near bottom-right clamps group cleanly inside page & preserves relative offsets.
        let (dup_dx, dup_dy) = compute_annotation_duplicate_delta(&group, (600.0, 800.0)).unwrap();
        let dup_cloned: Vec<Edit> = build_cloned_edits(&group, 0, dup_dx, dup_dy, || 1)
            .unwrap()
            .into_iter()
            .map(|(e, _)| e)
            .collect();
        let dup_wb = world_box_of(&dup_cloned);
        assert!(dup_wb.x >= -1e-3 && dup_wb.y >= -1e-3);
        assert!(dup_wb.x + dup_wb.width <= 600.0 + 1e-3);
        assert!(dup_wb.y + dup_wb.height <= 800.0 + 1e-3);
        let dc0 = unlocked_bounds(&dup_cloned[0]).unwrap().center();
        for (i, edit) in dup_cloned.iter().enumerate() {
            let dci = unlocked_bounds(edit).unwrap().center();
            assert!(((dci.x - dc0.x) - rel_offsets[i].x).abs() < 1e-3);
            assert!(((dci.y - dc0.y) - rel_offsets[i].y).abs() < 1e-3);
        }

        // Repeated Ctrl+D on already-clamped duplicate never marches off-page.
        let dup_snap: Vec<ClipboardAnnotation> = dup_cloned
            .iter()
            .map(|e| ClipboardAnnotation {
                edit: e.clone(),
                text_content: None,
            })
            .collect();
        let (dup2_dx, dup2_dy) =
            compute_annotation_duplicate_delta(&dup_snap, (600.0, 800.0)).unwrap();
        let dup2_wb = {
            let b = compute_group_world_bounds(&dup_snap).unwrap();
            PageRect {
                x: b.x + dup2_dx,
                y: b.y + dup2_dy,
                ..b
            }
        };
        assert!(dup2_wb.x + dup2_wb.width <= 600.0 + 1e-3);
        assert!(dup2_wb.y + dup2_wb.height <= 800.0 + 1e-3);

        // 2. Rotated 120x20 rect at 90° near bottom edge of 300x300 page:
        //    unrotated bbox is y: 230..250 (50pt margin), but rotated world AABB reaches y ~ 301!
        let rot_rect = vec![ClipboardAnnotation {
            edit: Edit::Shape(ShapeStroke {
                page: 0,
                shape: FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 100.0,
                        y: 228.0,
                        width: 120.0,
                        height: 20.0,
                    },
                },
                color: 0x2563eb,
                width: 2.0,
                opacity: 1.0,
                style: Default::default(),
                locked: false,
                rotation: std::f32::consts::FRAC_PI_2,
            }),
            text_content: None,
        }];
        let (rdx, rdy) = compute_annotation_duplicate_delta(&rot_rect, (300.0, 300.0)).unwrap();
        assert!((rdx - DUPLICATE_OFFSET).abs() < 1e-3); // X still shifts +12 freely
        let r_dup: Vec<Edit> = build_cloned_edits(&rot_rect, 0, rdx, rdy, || 1)
            .unwrap()
            .into_iter()
            .map(|(e, _)| e)
            .collect();
        let r_wb = world_box_of(&r_dup);
        assert!(r_wb.y >= -1e-3 && r_wb.y + r_wb.height <= 300.0 + 1e-3);

        let (pvx, pvy) =
            compute_annotation_paste_delta(&rot_rect, Vec2::new(160.0, 290.0), (300.0, 300.0))
                .unwrap();
        let r_paste: Vec<Edit> = build_cloned_edits(&rot_rect, 0, pvx, pvy, || 1)
            .unwrap()
            .into_iter()
            .map(|(e, _)| e)
            .collect();
        let rp_wb = world_box_of(&r_paste);
        assert!(rp_wb.y >= -1e-3 && rp_wb.y + rp_wb.height <= 300.0 + 1e-3);

        // 3. Partially off-page clipped object that fits on page: Ctrl+D brings copy onto page.
        let off_left = vec![ClipboardAnnotation {
            edit: sample_shape(0, -25.0, -18.0, 0.0),
            text_content: None,
        }];
        let (odx, ody) = compute_annotation_duplicate_delta(&off_left, (600.0, 800.0)).unwrap();
        let off_dup: Vec<Edit> = build_cloned_edits(&off_left, 0, odx, ody, || 1)
            .unwrap()
            .into_iter()
            .map(|(e, _)| e)
            .collect();
        let off_wb = world_box_of(&off_dup);
        assert!(off_wb.x.abs() < 1e-3 && off_wb.y.abs() < 1e-3);

        // 4. Oversized in X only (320x38 text box on narrow 200x200 page):
        //    X anchors cleanly at 0.0 while Y still clamps to prevent Y clipping.
        let wide_text = vec![ClipboardAnnotation {
            edit: sample_text(7, 0, 20.0, 180.0, 0.0),
            text_content: Some("wide".to_owned()),
        }];
        let wide_src = compute_group_world_bounds(&wide_text).unwrap();
        for (dx, dy) in [
            compute_annotation_paste_delta(&wide_text, Vec2::new(100.0, 195.0), (200.0, 200.0))
                .unwrap(),
            compute_annotation_duplicate_delta(&wide_text, (200.0, 200.0)).unwrap(),
            compute_annotation_paste_delta_top_left(
                &wide_text,
                Vec2::new(50.0, 190.0),
                (200.0, 200.0),
            )
            .unwrap(),
        ] {
            assert!(
                (wide_src.x + dx).abs() < 1e-3,
                "oversized X should anchor at 0"
            );
            assert!(
                (wide_src.y + dy - 162.0).abs() < 1e-3,
                "fitting Y should clamp cleanly to 200 - 38 = 162"
            );
        }

        // 5. Oversized in BOTH X and Y (multi-item group wider & taller than 100x100 page):
        //    anchors at (0, 0) without panic and preserves exact relative positions.
        let huge_group = vec![
            ClipboardAnnotation {
                edit: sample_shape(0, 30.0, 40.0, 0.0),
                text_content: None,
            },
            ClipboardAnnotation {
                edit: sample_shape(0, 230.0, 210.0, 0.0),
                text_content: None,
            },
        ];
        let huge_src = compute_group_world_bounds(&huge_group).unwrap();
        for (dx, dy) in [
            compute_annotation_paste_delta(&huge_group, Vec2::new(50.0, 50.0), (100.0, 100.0))
                .unwrap(),
            compute_annotation_duplicate_delta(&huge_group, (100.0, 100.0)).unwrap(),
            compute_annotation_paste_delta_top_left(
                &huge_group,
                Vec2::new(20.0, 20.0),
                (100.0, 100.0),
            )
            .unwrap(),
        ] {
            assert!((huge_src.x + dx).abs() < 1e-3);
            assert!((huge_src.y + dy).abs() < 1e-3);
            let cloned: Vec<Edit> = build_cloned_edits(&huge_group, 0, dx, dy, || 1)
                .unwrap()
                .into_iter()
                .map(|(e, _)| e)
                .collect();
            let b0 = unlocked_bounds(&cloned[0]).unwrap();
            let b1 = unlocked_bounds(&cloned[1]).unwrap();
            assert!(((b1.x - b0.x) - 200.0).abs() < 1e-3);
            assert!(((b1.y - b0.y) - 170.0).abs() < 1e-3);
        }

        // 6. Invalid / non-finite / negative page sizes rejected safely.
        assert!(compute_annotation_duplicate_delta(&group, (-1.0, 800.0)).is_none());
        assert!(compute_annotation_duplicate_delta(&group, (f32::NAN, 800.0)).is_none());
        assert!(
            compute_annotation_paste_delta(&group, Vec2::new(100.0, 100.0), (600.0, f32::INFINITY))
                .is_none()
        );
    }

    #[test]
    fn clipboard_copy_paste_and_duplicate_preserve_shape_style() {
        use crate::ink::{ShapeStrokeStyle, ShapeStyle};
        let style = ShapeStyle {
            fill_color: Some(0xfef08a),
            fill_opacity: 0.4,
            corner_radius: 14.0,
            highlight_mode: true,
            outline: false,
            stroke_style: ShapeStrokeStyle::Dotted,
        };
        let styled_shape = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
                    width: 90.0,
                    height: 60.0,
                },
            },
            color: 0xef4444,
            width: 3.0,
            opacity: 0.9,
            style,
            locked: false,
            rotation: 0.35,
        });
        let items = vec![ClipboardAnnotation {
            edit: styled_shape,
            text_content: None,
        }];
        let cloned = build_cloned_edits(&items, 1, DUPLICATE_OFFSET, DUPLICATE_OFFSET, || 1)
            .expect("cloning styled shape succeeds");
        assert_eq!(cloned.len(), 1);
        let Edit::Shape(ref pasted) = cloned[0].0 else {
            panic!("expected Edit::Shape");
        };
        assert_eq!(pasted.page, 1);
        assert_eq!(pasted.style, style);
        assert!((pasted.rotation - 0.35).abs() < 1e-6);
    }
}
