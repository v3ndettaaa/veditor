//! Single- and multi-object selection, marquee/lasso gestures, and atomic group transforms.
//! Keep committed document geometry immutable until pointer release or key commit.
use super::*;
#[cfg(test)]
use crate::document::hit_test_resize_handle;
use crate::document::{
    BoxTransform, EndpointHandle, MultiAlignAction, ResizeHandle, SelectionHandle, ZOrderPosition,
    apply_endpoint_drag, apply_vertex_drag_with_rect_lock, compute_multi_align_deltas,
    compute_resize_transform, compute_rotation_delta, convert_quad_polygon_to_rectangle,
    edit_bounds, edit_endpoints, edit_vertices, find_edits_in_polygon, find_edits_in_rect,
    hit_test_edit_point, hit_test_selection_handle, hit_test_single_edit_body,
    hit_test_single_edit_handle, is_vertex_selection_edit, merge_rects, normalize_rotation,
    resolve_dragged_handle_target_point, rotated_world_aabb, unlocked_bounds,
};
use crate::ink::{PageRect, Vec2, rotate_point};

pub(super) const OBJECT_NUDGE_STEP: f32 = 1.0;
pub(super) const OBJECT_SHIFT_NUDGE_STEP: f32 = 10.0;
pub(super) const MARQUEE_MIN_DRAG: f32 = 4.0;
pub(super) const LASSO_MIN_POINT_STEP: f32 = 1.5;
pub(super) const LASSO_MAX_POINTS: usize = 8192;
pub(super) const PDF_TEXT_HIT_PADDING: f32 = 4.0;
pub(super) const PDF_TEXT_ONLY_HIT_PADDING: f32 = 6.0;
pub(super) const RESIZE_DRAG_THRESHOLD_PX: f32 = 2.0;
pub(super) const ROTATE_DRAG_THRESHOLD_PX: f32 = 2.0;
pub(super) const VERTEX_DRAG_THRESHOLD_PX: f32 = 2.0;

#[inline]
pub(super) const fn resize_handle_cursor(handle: ResizeHandle) -> CursorStyle {
    match handle {
        ResizeHandle::Nw | ResizeHandle::Se => CursorStyle::ResizeUpLeftDownRight,
        ResizeHandle::Ne | ResizeHandle::Sw => CursorStyle::ResizeUpRightDownLeft,
        ResizeHandle::N | ResizeHandle::S => CursorStyle::ResizeUpDown,
        ResizeHandle::E | ResizeHandle::W => CursorStyle::ResizeLeftRight,
    }
}

pub(super) fn rotated_resize_handle_cursor(handle: ResizeHandle, rotation: f32) -> CursorStyle {
    if !rotation.is_finite() || rotation.abs() <= 1e-4 {
        return resize_handle_cursor(handle);
    }
    let base_deg: f32 = match handle {
        ResizeHandle::E => 0.0,
        ResizeHandle::Se => 45.0,
        ResizeHandle::S => 90.0,
        ResizeHandle::Sw => 135.0,
        ResizeHandle::W => 180.0,
        ResizeHandle::Nw => 225.0,
        ResizeHandle::N => 270.0,
        ResizeHandle::Ne => 315.0,
    };
    let deg = (base_deg + rotation.to_degrees()).rem_euclid(180.0);
    let octant = ((deg + 22.5) / 45.0).floor() as i32 % 4;
    match octant {
        0 => CursorStyle::ResizeLeftRight,
        1 => CursorStyle::ResizeUpLeftDownRight,
        2 => CursorStyle::ResizeUpDown,
        _ => CursorStyle::ResizeUpRightDownLeft,
    }
}

#[inline]
fn edit_rotation(edit: &Edit) -> f32 {
    match edit {
        Edit::Ink(s) => s.rotation,
        Edit::Shape(s) => s.rotation,
        Edit::Text { rotation, .. } => *rotation,
    }
}

#[inline]
fn clamp_delta(d: f32, origin: f32, length: f32, limit: f32) -> f32 {
    // Never force an already clipped object/group to jump on first contact.
    d.clamp((-origin).min(0.), (limit - origin - length).max(0.))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum ObjectKeyCommand {
    Nudge(f32, f32),
    Delete,
    Deselect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ObjectKeyContext {
    pub tool: Tool,
    pub read_only: bool,
    pub editor_focused: bool,
    pub has_overlay: bool,
    pub show_shelf: bool,
    pub loading: bool,
    pub is_held: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ObjectKeyOutcome {
    Ignored,
    ConsumedNoChange,
    Deselected { canceled_drag: bool },
    Mutated,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SelectDownOutcome {
    StartPdfText,
    HandledObject { capture_tablet: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RightClickHitOutcome {
    Ignore,
    Selection { selected_count: usize },
    EmptyArea,
}

pub(super) fn parse_object_key(
    key: &str,
    mods: Modifiers,
    is_held: bool,
    allow_shift_escape: bool,
) -> Option<ObjectKeyCommand> {
    if mods.control || mods.alt || mods.platform {
        return None;
    }
    let key_lower = key.to_ascii_lowercase();
    match key_lower.as_str() {
        "escape" if !mods.shift || allow_shift_escape => Some(ObjectKeyCommand::Deselect),
        "delete" | "backspace" if !mods.shift && !is_held => Some(ObjectKeyCommand::Delete),
        "left" | "arrowleft" => {
            let step = if mods.shift {
                OBJECT_SHIFT_NUDGE_STEP
            } else {
                OBJECT_NUDGE_STEP
            };
            Some(ObjectKeyCommand::Nudge(-step, 0.0))
        }
        "right" | "arrowright" => {
            let step = if mods.shift {
                OBJECT_SHIFT_NUDGE_STEP
            } else {
                OBJECT_NUDGE_STEP
            };
            Some(ObjectKeyCommand::Nudge(step, 0.0))
        }
        "up" | "arrowup" => {
            let step = if mods.shift {
                OBJECT_SHIFT_NUDGE_STEP
            } else {
                OBJECT_NUDGE_STEP
            };
            Some(ObjectKeyCommand::Nudge(0.0, -step))
        }
        "down" | "arrowdown" => {
            let step = if mods.shift {
                OBJECT_SHIFT_NUDGE_STEP
            } else {
                OBJECT_NUDGE_STEP
            };
            Some(ObjectKeyCommand::Nudge(0.0, step))
        }
        _ => None,
    }
}

/// Active region selection gesture (rectangular marquee or freehand Alt+drag lasso).
#[derive(Clone, Debug, PartialEq)]
pub(super) enum SelectGesture {
    Marquee {
        page: usize,
        start: Vec2,
        current: Vec2,
        additive: bool,
    },
    Lasso {
        page: usize,
        points: Vec<Vec2>,
        additive: bool,
    },
}

impl SelectGesture {
    #[inline]
    pub fn page(&self) -> usize {
        match self {
            Self::Marquee { page, .. } | Self::Lasso { page, .. } => *page,
        }
    }

    pub fn update(&mut self, x: f32, y: f32) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        match self {
            Self::Marquee { current, .. } => {
                *current = Vec2::new(x, y);
            }
            Self::Lasso { points, .. } => {
                if points.len() >= LASSO_MAX_POINTS {
                    return;
                }
                let push = points.last().is_none_or(|prev| {
                    (x - prev.x).abs() + (y - prev.y).abs() > LASSO_MIN_POINT_STEP
                });
                if push {
                    points.push(Vec2::new(x, y));
                }
            }
        }
    }

    pub fn marquee_rect(&self) -> Option<PageRect> {
        match self {
            Self::Marquee { start, current, .. } => Some(PageRect::from_minmax(
                start.x.min(current.x),
                start.y.min(current.y),
                start.x.max(current.x),
                start.y.max(current.y),
            )),
            Self::Lasso { .. } => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum ObjectDrag {
    Move {
        start: Vec2,
        current: Vec2,
        bypass_snap: bool,
        offset: (f32, f32),
    },
    Resize {
        handle: ResizeHandle,
        start: Vec2,
        current: Vec2,
        keep_aspect: bool,
        bypass_snap: bool,
        engaged: bool,
        transform: BoxTransform,
        single_rotation: f32,
    },
    Rotate {
        pivot: Vec2,
        start: Vec2,
        current: Vec2,
        snap_15: bool,
        engaged: bool,
        delta: f32,
    },
    Endpoint {
        handle: EndpointHandle,
        start: Vec2,
        current: Vec2,
        constrain: bool,
        engaged: bool,
    },
    Vertex {
        index: usize,
        start: Vec2,
        current: Vec2,
        constrain: bool,
        keep_rectangular: bool,
        engaged: bool,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct ObjectSelection {
    /// Strictly ascending, non-empty, unique indices into `History::edits` on `page`.
    pub indices: Vec<usize>,
    pub page: usize,
    pub revision: u64,
    pub bounds: PageRect,
    /// Single-item rotation in radians (always `0.0` for multi-selection).
    pub rotation: f32,
    pub drag: Option<ObjectDrag>,
    /// Cached visible sibling world AABBs on `page` for the active drag.
    pub(super) sibling_boxes: Option<Arc<[PageRect]>>,
    /// Active Smart Object Guidelines overlay result for live move/resize.
    pub(super) smart_guides: Option<Arc<smart_guides::SmartGuidesResult>>,
}

fn compute_selection_bounds_and_rotation(
    edits: &[Edit],
    indices: &[usize],
) -> Option<(PageRect, f32)> {
    if indices.len() == 1 {
        let edit = edits.get(indices[0])?;
        let b = unlocked_bounds(edit)?;
        let rot = edit_rotation(edit);
        let rot = if rot.is_finite() { rot } else { 0.0 };
        Some((b, rot))
    } else {
        let bounds = merge_rects(indices.iter().filter_map(|&i| {
            let edit = edits.get(i)?;
            let b = unlocked_bounds(edit)?;
            Some(rotated_world_aabb(b, edit_rotation(edit)))
        }))?;
        Some((bounds, 0.0))
    }
}

fn compute_any_selection_bounds_and_rotation(
    edits: &[Edit],
    indices: &[usize],
) -> Option<(PageRect, f32)> {
    if indices.len() == 1 {
        let edit = edits.get(indices[0])?;
        let b = edit_bounds(edit)?;
        let rot = edit_rotation(edit);
        let rot = if rot.is_finite() { rot } else { 0.0 };
        Some((b, rot))
    } else {
        let bounds = merge_rects(indices.iter().filter_map(|&i| {
            let edit = edits.get(i)?;
            let b = edit_bounds(edit)?;
            Some(rotated_world_aabb(b, edit_rotation(edit)))
        }))?;
        Some((bounds, 0.0))
    }
}

impl ObjectSelection {
    pub fn from_indices(
        edits: &[Edit],
        revision: u64,
        page: usize,
        raw_indices: impl IntoIterator<Item = usize>,
    ) -> Option<Self> {
        let mut indices: Vec<usize> = raw_indices
            .into_iter()
            .filter(|&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == page && unlocked_bounds(e).is_some())
            })
            .collect();
        indices.sort_unstable();
        indices.dedup();
        if indices.is_empty() {
            return None;
        }
        let (bounds, rotation) = compute_selection_bounds_and_rotation(edits, &indices)?;
        Some(Self {
            indices,
            page,
            revision,
            bounds,
            rotation,
            drag: None,
            sibling_boxes: None,
            smart_guides: None,
        })
    }

    /// Builds a selection that may include locked annotations (used when retaining
    /// selection after Lock or re-selecting a locked item via its canvas badge so
    /// it can be unlocked cleanly while staying non-draggable and non-editable).
    pub fn from_any_indices(
        edits: &[Edit],
        revision: u64,
        page: usize,
        raw_indices: impl IntoIterator<Item = usize>,
    ) -> Option<Self> {
        let mut indices: Vec<usize> = raw_indices
            .into_iter()
            .filter(|&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == page && edit_bounds(e).is_some())
            })
            .collect();
        indices.sort_unstable();
        indices.dedup();
        if indices.is_empty() {
            return None;
        }
        let (bounds, rotation) = compute_any_selection_bounds_and_rotation(edits, &indices)?;
        Some(Self {
            indices,
            page,
            revision,
            bounds,
            rotation,
            drag: None,
            sibling_boxes: None,
            smart_guides: None,
        })
    }

    #[cfg(test)]
    pub fn hit_index(edits: &[Edit], page: usize, x: f32, y: f32) -> Option<usize> {
        Self::hit_index_at_zoom(edits, page, x, y, 1.0)
    }

    pub fn hit_index_at_zoom(
        edits: &[Edit],
        page: usize,
        x: f32,
        y: f32,
        zoom: f32,
    ) -> Option<usize> {
        // Match the painter's layers, then use reverse document order within each.
        // Skip locked edits (`main:src/annotations/selection.ts:1384`) so locked
        // overlays never block selecting an editable underlying annotation.
        let pt = Vec2::new(x, y);
        edits
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, e)| e.page() == page && !e.is_locked() && unlocked_bounds(e).is_some())
            .filter_map(|(i, e)| {
                let layer = match e {
                    Edit::Text { .. } => 0,
                    _ if e.is_highlighter_layer() => 2,
                    _ => 1,
                };
                hit_test_edit_point(e, page, pt, zoom).then_some((layer, i))
            })
            .min_by_key(|&(layer, _)| layer)
            .map(|(_, i)| i)
    }

    #[cfg(test)]
    pub fn hit(edits: &[Edit], revision: u64, page: usize, x: f32, y: f32) -> Option<Self> {
        let index = Self::hit_index(edits, page, x, y)?;
        let mut sel = Self::from_indices(edits, revision, page, [index])?;
        sel.begin_drag(x, y);
        Some(sel)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.indices.len()
    }

    #[inline]
    pub fn contains_index(&self, index: usize) -> bool {
        self.indices.binary_search(&index).is_ok()
    }

    #[inline]
    pub fn has_locked(&self, edits: &[Edit]) -> bool {
        self.indices
            .iter()
            .any(|&i| edits.get(i).is_some_and(Edit::is_locked))
    }

    #[inline]
    pub fn all_locked(&self, edits: &[Edit]) -> bool {
        !self.indices.is_empty()
            && self
                .indices
                .iter()
                .all(|&i| edits.get(i).is_some_and(Edit::is_locked))
    }

    #[inline]
    pub fn unlocked_count(&self, edits: &[Edit]) -> usize {
        self.indices
            .iter()
            .filter(|&&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == self.page && !e.is_locked())
            })
            .count()
    }

    #[inline]
    pub fn is_dragging(&self) -> bool {
        self.drag.is_some()
    }

    #[inline]
    pub fn is_moving(&self) -> bool {
        matches!(self.drag, Some(ObjectDrag::Move { .. }))
    }

    #[inline]
    pub fn is_resizing(&self) -> bool {
        matches!(self.drag, Some(ObjectDrag::Resize { .. }))
    }

    #[inline]
    pub fn is_rotating(&self) -> bool {
        matches!(self.drag, Some(ObjectDrag::Rotate { .. }))
    }

    #[inline]
    pub fn is_editing_vertex_or_endpoint(&self) -> bool {
        matches!(
            self.drag,
            Some(ObjectDrag::Endpoint { .. } | ObjectDrag::Vertex { .. })
        )
    }

    #[inline]
    pub fn active_endpoint_handle(&self) -> Option<EndpointHandle> {
        match self.drag {
            Some(ObjectDrag::Endpoint { handle, .. }) => Some(handle),
            _ => None,
        }
    }

    #[inline]
    pub fn active_vertex_index(&self) -> Option<usize> {
        match self.drag {
            Some(ObjectDrag::Vertex { index, .. }) => Some(index),
            _ => None,
        }
    }

    #[inline]
    #[cfg(test)]
    pub fn active_vertex_constrain(&self) -> bool {
        matches!(
            self.drag,
            Some(
                ObjectDrag::Endpoint {
                    constrain: true,
                    ..
                } | ObjectDrag::Vertex {
                    constrain: true,
                    ..
                }
            )
        )
    }

    #[inline]
    pub fn is_single_vertex_shape(&self, edits: &[Edit]) -> bool {
        self.indices.len() == 1
            && edits
                .get(self.indices[0])
                .is_some_and(is_vertex_selection_edit)
    }

    /// Returns true when the selection is a single unlocked `Rectangle` shape
    /// on `self.page` (controls visibility of the floating 90° Rect / Free Vertex toggle).
    #[inline]
    pub fn is_single_unlocked_rectangle(&self, edits: &[Edit]) -> bool {
        self.indices.len() == 1
            && matches!(
                edits.get(self.indices[0]),
                Some(Edit::Shape(sh))
                    if sh.page == self.page
                        && !sh.locked
                        && matches!(sh.shape, crate::ink::FittedShape::Rectangle { .. })
            )
    }

    /// Returns true when the selection is a single unlocked, non-degenerate
    /// 4-vertex `Polygon` shape on `self.page` (controls visibility of the
    /// floating `Make 90° Rect` action button).
    #[inline]
    pub fn is_single_unlocked_quad_polygon(&self, edits: &[Edit]) -> bool {
        self.indices.len() == 1
            && matches!(
                edits.get(self.indices[0]),
                Some(Edit::Shape(sh))
                    if sh.page == self.page && convert_quad_polygon_to_rectangle(sh).is_some()
            )
    }

    /// Returns the page-space target coordinate for the active handle-drag
    /// circular magnifier loupe during resize, vertex, or endpoint drags;
    /// returns `None` when idle, moving, or rotating.
    pub fn active_handle_loupe_target(&self, edits: &[Edit]) -> Option<Vec2> {
        match self.drag {
            Some(ObjectDrag::Endpoint {
                handle, current, ..
            }) => {
                let preview = self.preview_single_edit(edits);
                Some(resolve_dragged_handle_target_point(
                    preview.as_ref(),
                    SelectionHandle::Endpoint(handle),
                    current,
                ))
            }
            Some(ObjectDrag::Vertex { index, current, .. }) => {
                let preview = self.preview_single_edit(edits);
                Some(resolve_dragged_handle_target_point(
                    preview.as_ref(),
                    SelectionHandle::Vertex(index),
                    current,
                ))
            }
            Some(ObjectDrag::Resize {
                handle,
                current,
                single_rotation,
                ..
            }) => {
                if self.is_single_vertex_shape(edits) {
                    let preview = self.preview_single_edit(edits);
                    let fallback = if single_rotation.abs() > 1e-6 {
                        rotate_point(current, self.bounds.center(), single_rotation)
                    } else {
                        current
                    };
                    Some(resolve_dragged_handle_target_point(
                        preview.as_ref(),
                        SelectionHandle::Resize(handle),
                        fallback,
                    ))
                } else {
                    let preview_box = self.preview_bounds();
                    let pt = handle.position(preview_box);
                    if self.indices.len() == 1 && single_rotation.abs() > 1e-6 {
                        Some(rotate_point(pt, preview_box.center(), single_rotation))
                    } else {
                        Some(pt)
                    }
                }
            }
            _ => None,
        }
    }

    /// Evaluates the live preview [`Edit`] for an engaged endpoint or vertex drag
    /// without mutating committed history.
    pub fn active_vertex_or_endpoint_preview(&self, edits: &[Edit]) -> Option<Edit> {
        if self.indices.len() != 1 {
            return None;
        }
        let orig = edits.get(self.indices[0])?;
        if orig.page() != self.page || orig.is_locked() {
            return None;
        }
        match self.drag {
            Some(ObjectDrag::Endpoint {
                handle,
                current,
                constrain,
                engaged: true,
                ..
            }) => apply_endpoint_drag(orig, handle, current, constrain),
            Some(ObjectDrag::Vertex {
                index,
                current,
                constrain,
                keep_rectangular,
                engaged: true,
                ..
            }) => {
                apply_vertex_drag_with_rect_lock(orig, index, current, constrain, keep_rectangular)
            }
            _ => None,
        }
    }

    /// Evaluates the live displayed [`Edit`] for a single selected annotation
    /// across move, resize, rotate, endpoint, and vertex drags.
    pub fn preview_single_edit(&self, edits: &[Edit]) -> Option<Edit> {
        if self.indices.len() != 1 {
            return None;
        }
        if let Some(preview) = self.active_vertex_or_endpoint_preview(edits) {
            return Some(preview);
        }
        let orig = edits.get(self.indices[0])?;
        if let Some((pivot, delta)) = self.active_rotation_preview() {
            return orig.rotated_around(pivot, delta);
        }
        if let Some(t) = self.active_resize_transform() {
            return orig.resized(t);
        }
        let (dx, dy) = self.active_move_offset();
        if dx != 0.0 || dy != 0.0 {
            return Some(orig.translated(dx, dy));
        }
        Some(orig.clone())
    }

    #[inline]
    pub fn active_smart_guides(&self) -> Option<Arc<smart_guides::SmartGuidesResult>> {
        self.smart_guides
            .as_ref()
            .filter(|g| !g.is_empty())
            .cloned()
    }

    #[inline]
    pub fn active_move_offset(&self) -> (f32, f32) {
        match self.drag {
            Some(ObjectDrag::Move { offset, .. }) => offset,
            _ => (0.0, 0.0),
        }
    }

    #[inline]
    pub fn active_resize_transform(&self) -> Option<BoxTransform> {
        match self.drag {
            Some(ObjectDrag::Resize {
                engaged: true,
                transform,
                ..
            }) if transform.is_finite() && !transform.is_identity() => Some(transform),
            _ => None,
        }
    }

    #[inline]
    pub fn active_rotation_preview(&self) -> Option<(Vec2, f32)> {
        match self.drag {
            Some(ObjectDrag::Rotate {
                pivot,
                engaged: true,
                delta,
                ..
            }) if pivot.x.is_finite()
                && pivot.y.is_finite()
                && delta.is_finite()
                && delta.abs() > 1e-6 =>
            {
                Some((pivot, delta))
            }
            _ => None,
        }
    }

    #[inline]
    pub fn active_resize_handle(&self) -> Option<ResizeHandle> {
        match self.drag {
            Some(ObjectDrag::Resize { handle, .. }) => Some(handle),
            _ => None,
        }
    }

    #[inline]
    #[cfg(test)]
    pub fn active_resize_keep_aspect(&self) -> bool {
        matches!(
            self.drag,
            Some(ObjectDrag::Resize {
                keep_aspect: true,
                ..
            })
        )
    }

    #[inline]
    #[cfg(test)]
    pub fn active_rotate_snap_15(&self) -> bool {
        matches!(self.drag, Some(ObjectDrag::Rotate { snap_15: true, .. }))
    }

    pub fn preview_bounds(&self) -> PageRect {
        match self.drag {
            Some(ObjectDrag::Move {
                offset: (dx, dy), ..
            }) => PageRect {
                x: self.bounds.x + dx,
                y: self.bounds.y + dy,
                ..self.bounds
            },
            Some(ObjectDrag::Resize {
                engaged: true,
                transform,
                ..
            }) if transform.is_finite() => transform.map_rect(self.bounds),
            _ => self.bounds,
        }
    }

    #[inline]
    pub fn preview_rotation(&self) -> f32 {
        match self.drag {
            Some(ObjectDrag::Rotate {
                engaged: true,
                delta,
                ..
            }) if delta.is_finite() => normalize_rotation(self.rotation + delta),
            _ => self.rotation,
        }
    }

    pub fn supports_resize(&self, edits: &[Edit]) -> bool {
        !self.indices.is_empty()
            && self.indices.iter().all(|&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == self.page && !e.is_locked() && e.supports_resize())
            })
    }

    pub fn supports_rotate(&self, edits: &[Edit]) -> bool {
        !self.indices.is_empty()
            && self.indices.iter().all(|&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == self.page && !e.is_locked() && e.supports_rotate())
            })
    }

    pub fn single_rotation(&self, edits: &[Edit]) -> f32 {
        if self.indices.len() == 1 {
            edits
                .get(self.indices[0])
                .map(edit_rotation)
                .filter(|r| r.is_finite())
                .unwrap_or(0.0)
        } else {
            0.0
        }
    }

    pub fn hit_selection_handle(
        &self,
        edits: &[Edit],
        page: usize,
        x: f32,
        y: f32,
        zoom: f32,
    ) -> Option<SelectionHandle> {
        if self.page != page {
            return None;
        }
        if self.indices.len() == 1
            && let Some(edit) = edits.get(self.indices[0])
            && is_vertex_selection_edit(edit)
        {
            return hit_test_single_edit_handle(Vec2::new(x, y), edit, zoom);
        }
        let allow_resize = self.supports_resize(edits);
        let allow_rotate = self.supports_rotate(edits);
        if !allow_resize && !allow_rotate {
            return None;
        }
        let rot = self.single_rotation(edits);
        hit_test_selection_handle(
            Vec2::new(x, y),
            self.bounds,
            zoom,
            rot,
            allow_resize,
            allow_rotate,
        )
    }

    #[cfg(test)]
    pub fn hit_handle(
        &self,
        edits: &[Edit],
        page: usize,
        x: f32,
        y: f32,
        zoom: f32,
    ) -> Option<ResizeHandle> {
        if self.page != page || !self.supports_resize(edits) {
            return None;
        }
        let rot = self.single_rotation(edits);
        hit_test_resize_handle(Vec2::new(x, y), self.bounds, zoom, rot)
    }

    #[cfg(test)]
    #[inline]
    pub fn begin_drag(&mut self, x: f32, y: f32) {
        self.begin_drag_with_bypass(x, y, false);
    }

    #[inline]
    pub fn begin_drag_with_bypass(&mut self, x: f32, y: f32, bypass_snap: bool) {
        let start = Vec2::new(x, y);
        self.sibling_boxes = None;
        self.smart_guides = None;
        self.drag = Some(ObjectDrag::Move {
            start,
            current: start,
            bypass_snap,
            offset: (0.0, 0.0),
        });
    }

    pub fn begin_resize(
        &mut self,
        edits: &[Edit],
        handle: ResizeHandle,
        x: f32,
        y: f32,
        keep_aspect: bool,
    ) -> bool {
        if !x.is_finite() || !y.is_finite() || !self.supports_resize(edits) {
            return false;
        }
        let rot = self.single_rotation(edits);
        let local_start = if rot.abs() > 1e-6 {
            rotate_point(Vec2::new(x, y), self.bounds.center(), -rot)
        } else {
            Vec2::new(x, y)
        };
        self.sibling_boxes = None;
        self.smart_guides = None;
        self.drag = Some(ObjectDrag::Resize {
            handle,
            start: local_start,
            current: local_start,
            keep_aspect,
            bypass_snap: false,
            engaged: false,
            transform: BoxTransform::identity(self.bounds.x, self.bounds.y),
            single_rotation: rot,
        });
        true
    }

    pub fn begin_rotate(&mut self, edits: &[Edit], x: f32, y: f32, snap_15: bool) -> bool {
        if !x.is_finite() || !y.is_finite() || !self.supports_rotate(edits) {
            return false;
        }
        let start = Vec2::new(x, y);
        self.sibling_boxes = None;
        self.smart_guides = None;
        self.drag = Some(ObjectDrag::Rotate {
            pivot: self.bounds.center(),
            start,
            current: start,
            snap_15,
            engaged: false,
            delta: 0.0,
        });
        true
    }

    pub fn begin_endpoint(
        &mut self,
        edits: &[Edit],
        handle: EndpointHandle,
        x: f32,
        y: f32,
        constrain: bool,
    ) -> bool {
        if !x.is_finite() || !y.is_finite() || self.indices.len() != 1 {
            return false;
        }
        let Some(edit) = edits.get(self.indices[0]) else {
            return false;
        };
        if edit.page() != self.page || edit_endpoints(edit).is_none() {
            return false;
        }
        let start = Vec2::new(x, y);
        self.sibling_boxes = None;
        self.smart_guides = None;
        self.drag = Some(ObjectDrag::Endpoint {
            handle,
            start,
            current: start,
            constrain,
            engaged: false,
        });
        true
    }

    #[cfg(test)]
    pub fn begin_vertex(
        &mut self,
        edits: &[Edit],
        index: usize,
        x: f32,
        y: f32,
        constrain: bool,
    ) -> bool {
        self.begin_vertex_with_rect_lock(edits, index, x, y, constrain, false)
    }

    pub fn begin_vertex_with_rect_lock(
        &mut self,
        edits: &[Edit],
        index: usize,
        x: f32,
        y: f32,
        constrain: bool,
        keep_rectangular: bool,
    ) -> bool {
        if !x.is_finite() || !y.is_finite() || self.indices.len() != 1 {
            return false;
        }
        let Some(edit) = edits.get(self.indices[0]) else {
            return false;
        };
        if edit.page() != self.page || edit_vertices(edit).is_none_or(|verts| index >= verts.len())
        {
            return false;
        }
        let start = Vec2::new(x, y);
        self.sibling_boxes = None;
        self.smart_guides = None;
        self.drag = Some(ObjectDrag::Vertex {
            index,
            start,
            current: start,
            constrain,
            keep_rectangular,
            engaged: false,
        });
        true
    }

    #[inline]
    pub fn cancel_drag(&mut self) {
        self.drag = None;
        self.sibling_boxes = None;
        self.smart_guides = None;
    }

    pub fn preview_item_boxes(&self, edits: &[Edit]) -> Vec<(PageRect, f32)> {
        let base = self.indices.iter().filter_map(|&i| {
            let edit = edits.get(i)?;
            let b = edit_bounds(edit)?;
            Some((b, edit_rotation(edit)))
        });
        match self.drag {
            Some(ObjectDrag::Move {
                offset: (dx, dy), ..
            }) => base
                .map(|(b, rot)| {
                    (
                        PageRect {
                            x: b.x + dx,
                            y: b.y + dy,
                            ..b
                        },
                        rot,
                    )
                })
                .collect(),
            Some(ObjectDrag::Resize {
                engaged: true,
                transform,
                ..
            }) if transform.is_finite() => {
                base.map(|(b, rot)| (transform.map_rect(b), rot)).collect()
            }
            Some(ObjectDrag::Rotate {
                pivot,
                engaged: true,
                delta,
                ..
            }) if delta.is_finite() && delta.abs() > 1e-6 => base
                .map(|(b, rot)| {
                    let old_c = b.center();
                    let new_c = rotate_point(old_c, pivot, delta);
                    (
                        PageRect {
                            x: b.x + (new_c.x - old_c.x),
                            y: b.y + (new_c.y - old_c.y),
                            ..b
                        },
                        normalize_rotation(rot + delta),
                    )
                })
                .collect(),
            _ => base.collect(),
        }
    }

    #[cfg(test)]
    pub fn hit_body(&self, edits: &[Edit], page: usize, x: f32, y: f32) -> bool {
        self.hit_body_at_zoom(edits, page, x, y, 1.0)
    }

    pub fn hit_body_at_zoom(&self, edits: &[Edit], page: usize, x: f32, y: f32, zoom: f32) -> bool {
        if self.page != page || self.indices.is_empty() {
            return false;
        }
        let all_unlocked = self.indices.iter().all(|&i| {
            edits
                .get(i)
                .is_some_and(|e| e.page() == page && !e.is_locked())
        });
        if !all_unlocked {
            return false;
        }
        if self.indices.len() > 1 {
            return self.bounds.contains(x, y);
        }
        let idx = self.indices[0];
        let Some(edit) = edits.get(idx) else {
            return false;
        };
        match edit {
            Edit::Shape(_) | Edit::Ink(_) => hit_test_single_edit_body(Vec2::new(x, y), edit, zoom),
            Edit::Text { .. } => {
                let rot = self.single_rotation(edits);
                if rot.abs() <= 1e-6 && edit.contains(page, x, y) {
                    return true;
                }
                let local = if rot.abs() > 1e-6 {
                    rotate_point(Vec2::new(x, y), self.bounds.center(), -rot)
                } else {
                    Vec2::new(x, y)
                };
                if self.bounds.contains(local.x, local.y) {
                    return !matches!(Self::hit_index_at_zoom(edits, page, x, y, zoom), Some(other) if other != idx);
                }
                false
            }
        }
    }

    pub fn toggled(
        &self,
        edits: &[Edit],
        revision: u64,
        page: usize,
        index: usize,
    ) -> Option<Self> {
        if self.page != page || self.revision != revision {
            return Self::from_indices(edits, revision, page, [index]);
        }
        let mut next = self.indices.clone();
        match next.binary_search(&index) {
            Ok(pos) => {
                next.remove(pos);
            }
            Err(pos) => {
                next.insert(pos, index);
            }
        }
        Self::from_indices(edits, revision, page, next)
    }

    pub fn union_with(
        &self,
        edits: &[Edit],
        revision: u64,
        page: usize,
        extra: Vec<usize>,
    ) -> Option<Self> {
        if self.page != page || self.revision != revision {
            return Self::from_indices(edits, revision, page, extra);
        }
        Self::from_indices(
            edits,
            revision,
            page,
            self.indices.iter().copied().chain(extra),
        )
    }

    pub fn clamp_nudge(&self, dx: f32, dy: f32, (w, h): (f32, f32)) -> (f32, f32) {
        let b = rotated_world_aabb(self.bounds, self.rotation);
        if !dx.is_finite()
            || !dy.is_finite()
            || !b.x.is_finite()
            || !b.y.is_finite()
            || !b.width.is_finite()
            || !b.height.is_finite()
            || !w.is_finite()
            || !h.is_finite()
            || w < 0.0
            || h < 0.0
        {
            return (0.0, 0.0);
        }
        (
            clamp_delta(dx, b.x, b.width, w),
            clamp_delta(dy, b.y, b.height, h),
        )
    }

    fn ensure_sibling_boxes(&mut self, edits: &[Edit]) -> Arc<[PageRect]> {
        if let Some(cached) = &self.sibling_boxes {
            return Arc::clone(cached);
        }
        let collected: Arc<[PageRect]> =
            smart_guides::collect_sibling_boxes(edits, self.page, &self.indices).into();
        self.sibling_boxes = Some(Arc::clone(&collected));
        collected
    }

    #[allow(clippy::too_many_arguments)]
    fn recompute_move_drag(
        &mut self,
        start: Vec2,
        cur: Vec2,
        zoom: f32,
        page_size: (f32, f32),
        alt_key: bool,
        edits: &[Edit],
        guides: GuidesSettings,
    ) {
        let (w, h) = page_size;
        let clamp_b = rotated_world_aabb(self.bounds, self.rotation);
        let (raw_dx_unclamped, raw_dy_unclamped) = (cur.x - start.x, cur.y - start.y);
        if raw_dx_unclamped.hypot(raw_dy_unclamped) * zoom < 3.0 {
            if let Some(ObjectDrag::Move {
                current,
                bypass_snap,
                offset,
                ..
            }) = self.drag.as_mut()
            {
                *current = cur;
                *bypass_snap = alt_key;
                *offset = (0.0, 0.0);
            }
            self.smart_guides = None;
            return;
        }

        let raw_dx = clamp_delta(raw_dx_unclamped, clamp_b.x, clamp_b.width, w);
        let raw_dy = clamp_delta(raw_dy_unclamped, clamp_b.y, clamp_b.height, h);

        let (final_offset, next_guides) = if guides.enabled && !alt_key {
            let siblings = self.ensure_sibling_boxes(edits);
            let proposed = PageRect {
                x: clamp_b.x + raw_dx,
                y: clamp_b.y + raw_dy,
                width: clamp_b.width,
                height: clamp_b.height,
            };
            let mut smart = smart_guides::compute_smart_move_guides_from_boxes(
                proposed, &siblings, page_size, zoom, guides, false,
            );
            let final_dx = clamp_delta(raw_dx + smart.snap_dx, clamp_b.x, clamp_b.width, w);
            let final_dy = clamp_delta(raw_dy + smart.snap_dy, clamp_b.y, clamp_b.height, h);
            let x_clamped = (final_dx - (raw_dx + smart.snap_dx)).abs() > 0.5;
            let y_clamped = (final_dy - (raw_dy + smart.snap_dy)).abs() > 0.5;
            if x_clamped {
                smart
                    .lines
                    .retain(|l| l.orientation != smart_guides::SmartGuideOrientation::Vertical);
                smart
                    .spacing
                    .retain(|s| s.orientation != smart_guides::SmartGuideOrientation::Horizontal);
            }
            if y_clamped {
                smart
                    .lines
                    .retain(|l| l.orientation != smart_guides::SmartGuideOrientation::Horizontal);
                smart
                    .spacing
                    .retain(|s| s.orientation != smart_guides::SmartGuideOrientation::Vertical);
            }
            (
                (final_dx, final_dy),
                (!smart.is_empty()).then(|| Arc::new(smart)),
            )
        } else {
            ((raw_dx, raw_dy), None)
        };

        if let Some(ObjectDrag::Move {
            current,
            bypass_snap,
            offset,
            ..
        }) = self.drag.as_mut()
        {
            *current = cur;
            *bypass_snap = alt_key;
            *offset = final_offset;
        }
        self.smart_guides = next_guides;
    }

    #[allow(clippy::too_many_arguments)]
    fn recompute_resize_drag(
        &mut self,
        handle: ResizeHandle,
        start: Vec2,
        local_cur: Vec2,
        single_rotation: f32,
        engaged: bool,
        zoom: f32,
        page_size: (f32, f32),
        shift_key: bool,
        alt_key: bool,
        edits: &[Edit],
        guides: GuidesSettings,
    ) {
        let b = self.bounds;
        let next_engaged = engaged
            || (local_cur.x - start.x).hypot(local_cur.y - start.y) * zoom.max(0.25)
                >= RESIZE_DRAG_THRESHOLD_PX;
        let (next_transform, next_guides) = if !next_engaged {
            (BoxTransform::identity(b.x, b.y), None)
        } else {
            let raw_t = compute_resize_transform(b, handle, start, local_cur, shift_key);
            if single_rotation.abs() <= 1e-6 && guides.enabled && !alt_key {
                let siblings = self.ensure_sibling_boxes(edits);
                let (snapped_t, smart) = smart_guides::apply_smart_resize_transform(
                    b, handle, raw_t, shift_key, &siblings, page_size, zoom, guides, false,
                );
                (snapped_t, (!smart.is_empty()).then(|| Arc::new(smart)))
            } else {
                (raw_t, None)
            }
        };

        if let Some(ObjectDrag::Resize {
            current,
            keep_aspect,
            bypass_snap,
            engaged,
            transform,
            ..
        }) = self.drag.as_mut()
        {
            *current = local_cur;
            *keep_aspect = shift_key;
            *bypass_snap = alt_key;
            *engaged = next_engaged;
            *transform = next_transform;
        }
        self.smart_guides = next_guides;
    }

    #[cfg(test)]
    pub fn update(&mut self, x: f32, y: f32, zoom: f32, page_size: (f32, f32)) {
        self.update_drag(x, y, zoom, page_size, false);
    }

    #[cfg(test)]
    pub fn update_drag(
        &mut self,
        x: f32,
        y: f32,
        zoom: f32,
        page_size: (f32, f32),
        shift_key: bool,
    ) {
        self.update_drag_with_guides(
            x,
            y,
            zoom,
            page_size,
            shift_key,
            false,
            &[],
            GuidesSettings {
                enabled: false,
                ..GuidesSettings::default()
            },
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_drag_with_guides(
        &mut self,
        x: f32,
        y: f32,
        zoom: f32,
        page_size: (f32, f32),
        shift_key: bool,
        alt_key: bool,
        edits: &[Edit],
        guides: GuidesSettings,
    ) {
        if !x.is_finite() || !y.is_finite() || !zoom.is_finite() || zoom <= 0.0 {
            return;
        }
        let b = self.bounds;
        let Some(drag) = self.drag else {
            return;
        };
        match drag {
            ObjectDrag::Move { start, .. } => {
                self.recompute_move_drag(
                    start,
                    Vec2::new(x, y),
                    zoom,
                    page_size,
                    alt_key,
                    edits,
                    guides,
                );
            }
            ObjectDrag::Resize {
                handle,
                start,
                engaged,
                single_rotation,
                ..
            } => {
                let local_cur = if single_rotation.abs() > 1e-6 {
                    rotate_point(Vec2::new(x, y), b.center(), -single_rotation)
                } else {
                    Vec2::new(x, y)
                };
                self.recompute_resize_drag(
                    handle,
                    start,
                    local_cur,
                    single_rotation,
                    engaged,
                    zoom,
                    page_size,
                    shift_key,
                    alt_key,
                    edits,
                    guides,
                );
            }
            ObjectDrag::Rotate { .. } => {
                self.smart_guides = None;
                if let Some(ObjectDrag::Rotate {
                    pivot,
                    start,
                    current,
                    snap_15,
                    engaged,
                    delta,
                }) = self.drag.as_mut()
                {
                    let cur = Vec2::new(x, y);
                    *current = cur;
                    *snap_15 = shift_key;
                    if !*engaged
                        && (cur.x - start.x).hypot(cur.y - start.y) * zoom.max(0.25)
                            >= ROTATE_DRAG_THRESHOLD_PX
                    {
                        *engaged = true;
                    }
                    *delta = if *engaged {
                        compute_rotation_delta(*pivot, *start, cur, shift_key)
                    } else {
                        0.0
                    };
                }
            }
            ObjectDrag::Endpoint { .. } | ObjectDrag::Vertex { .. } => {
                self.smart_guides = None;
                if let Some(
                    ObjectDrag::Endpoint {
                        start,
                        current,
                        constrain,
                        engaged,
                        ..
                    }
                    | ObjectDrag::Vertex {
                        start,
                        current,
                        constrain,
                        engaged,
                        ..
                    },
                ) = self.drag.as_mut()
                {
                    let cur = Vec2::new(x, y);
                    *current = cur;
                    *constrain = shift_key;
                    if !*engaged
                        && (cur.x - start.x).hypot(cur.y - start.y) * zoom.max(0.25)
                            >= VERTEX_DRAG_THRESHOLD_PX
                    {
                        *engaged = true;
                    }
                }
            }
        }
    }

    pub fn set_drag_modifiers_with_guides(
        &mut self,
        shift_key: bool,
        alt_key: bool,
        zoom: f32,
        page_size: (f32, f32),
        edits: &[Edit],
        guides: GuidesSettings,
    ) -> bool {
        let Some(drag) = self.drag else {
            return false;
        };
        match drag {
            ObjectDrag::Move {
                start,
                current,
                bypass_snap,
                ..
            } => {
                if bypass_snap == alt_key {
                    return false;
                }
                if !zoom.is_finite() || zoom <= 0.0 {
                    return false;
                }
                self.recompute_move_drag(start, current, zoom, page_size, alt_key, edits, guides);
                true
            }
            ObjectDrag::Resize {
                handle,
                start,
                current,
                keep_aspect,
                bypass_snap,
                engaged,
                single_rotation,
                ..
            } => {
                if keep_aspect == shift_key && bypass_snap == alt_key {
                    return false;
                }
                if !zoom.is_finite() || zoom <= 0.0 {
                    return false;
                }
                self.recompute_resize_drag(
                    handle,
                    start,
                    current,
                    single_rotation,
                    engaged,
                    zoom,
                    page_size,
                    shift_key,
                    alt_key,
                    edits,
                    guides,
                );
                true
            }
            ObjectDrag::Rotate { .. } => {
                self.smart_guides = None;
                if let Some(ObjectDrag::Rotate {
                    pivot,
                    start,
                    current,
                    snap_15,
                    engaged,
                    delta,
                }) = self.drag.as_mut()
                {
                    if *snap_15 == shift_key {
                        return false;
                    }
                    *snap_15 = shift_key;
                    if *engaged {
                        *delta = compute_rotation_delta(*pivot, *start, *current, shift_key);
                    }
                    true
                } else {
                    false
                }
            }
            ObjectDrag::Endpoint { .. } | ObjectDrag::Vertex { .. } => {
                self.smart_guides = None;
                if let Some(
                    ObjectDrag::Endpoint { constrain, .. } | ObjectDrag::Vertex { constrain, .. },
                ) = self.drag.as_mut()
                {
                    if *constrain == shift_key {
                        return false;
                    }
                    *constrain = shift_key;
                    true
                } else {
                    false
                }
            }
        }
    }

    #[cfg(test)]
    pub fn set_drag_shift_modifier(&mut self, shift_key: bool) -> bool {
        self.set_drag_modifiers_with_guides(
            shift_key,
            false,
            1.0,
            (600.0, 800.0),
            &[],
            GuidesSettings {
                enabled: false,
                ..GuidesSettings::default()
            },
        )
    }

    #[cfg(test)]
    pub fn set_resize_keep_aspect(&mut self, keep_aspect: bool) -> bool {
        self.set_drag_shift_modifier(keep_aspect)
    }

    fn refresh_after_transform(&mut self, edits: &[Edit], revision: u64, fallback: PageRect) {
        self.revision = revision;
        if let Some((bounds, rotation)) =
            compute_any_selection_bounds_and_rotation(edits, &self.indices)
        {
            self.bounds = bounds;
            self.rotation = rotation;
        } else {
            self.bounds = fallback;
            self.rotation = 0.0;
        }
        self.drag = None;
        self.sibling_boxes = None;
        self.smart_guides = None;
    }
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_select_down(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    page: usize,
    x: f32,
    y: f32,
    mods: Modifiers,
    on_pdf_text: bool,
) -> SelectDownOutcome {
    handle_select_down_at_zoom(
        object,
        gesture,
        edits,
        revision,
        read_only,
        page,
        x,
        y,
        1.0,
        mods,
        on_pdf_text,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_select_down_at_zoom(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    page: usize,
    x: f32,
    y: f32,
    zoom: f32,
    mods: Modifiers,
    on_pdf_text: bool,
) -> SelectDownOutcome {
    handle_select_down_with_rect_lock(
        object,
        gesture,
        edits,
        revision,
        read_only,
        page,
        x,
        y,
        zoom,
        mods,
        on_pdf_text,
        false,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_select_down_with_rect_lock(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    page: usize,
    x: f32,
    y: f32,
    zoom: f32,
    mods: Modifiers,
    on_pdf_text: bool,
    rect_corner_lock: bool,
) -> SelectDownOutcome {
    handle_select_down_mode(
        object,
        gesture,
        edits,
        revision,
        read_only,
        false,
        page,
        x,
        y,
        zoom,
        mods,
        on_pdf_text,
        rect_corner_lock,
    )
}

/// Pointer-down handler for Select (regular or dedicated `text_only_selection`).
///
/// When `text_only_selection` is true, mirrors `main:src/input/pointer-handler.ts`:
/// clears annotation selection/gestures and starts PDF text selection directly,
/// ignoring all annotations, handles, Alt+drag lasso, and marquee.
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_select_down_mode(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    text_only_selection: bool,
    page: usize,
    x: f32,
    y: f32,
    zoom: f32,
    mods: Modifiers,
    on_pdf_text: bool,
    rect_corner_lock: bool,
) -> SelectDownOutcome {
    *gesture = None;
    if object.as_ref().is_some_and(|s| s.revision != revision) {
        *object = None;
    }
    if read_only || text_only_selection {
        *object = None;
        // Text Select only starts on PDF glyphs. A miss clears the previous
        // selection without anchoring the drag to the nearest line.
        if text_only_selection && !on_pdf_text {
            return SelectDownOutcome::HandledObject {
                capture_tablet: false,
            };
        }
        return SelectDownOutcome::StartPdfText;
    }

    let additive = mods.shift || mods.control || mods.platform;

    // 0. Grab a vertex, endpoint, rotate, or resize handle on the active selection
    // (plain press, or Shift+press when not clicking a different unselected
    // annotation for additive multiselect).
    if !mods.control
        && !mods.platform
        && !mods.alt
        && let Some(sel) = object.as_mut()
    {
        let shift_hits_other_annotation = mods.shift
            && ObjectSelection::hit_index_at_zoom(edits, page, x, y, zoom)
                .is_some_and(|idx| !sel.contains_index(idx));
        if !shift_hits_other_annotation
            && let Some(handle) = sel.hit_selection_handle(edits, page, x, y, zoom)
        {
            let started = match handle {
                SelectionHandle::Rotate => sel.begin_rotate(edits, x, y, mods.shift),
                SelectionHandle::Resize(rh) => sel.begin_resize(edits, rh, x, y, mods.shift),
                SelectionHandle::Endpoint(ep) => sel.begin_endpoint(edits, ep, x, y, mods.shift),
                SelectionHandle::Vertex(idx) => {
                    sel.begin_vertex_with_rect_lock(edits, idx, x, y, mods.shift, rect_corner_lock)
                }
            };
            if started {
                return SelectDownOutcome::HandledObject {
                    capture_tablet: true,
                };
            }
        }
    }

    // 1. Plain press on the active selection's body starts a live move drag.
    if !additive
        && let Some(sel) = object.as_mut()
        && sel.hit_body_at_zoom(edits, page, x, y, zoom)
    {
        sel.begin_drag_with_bypass(x, y, mods.alt);
        return SelectDownOutcome::HandledObject {
            capture_tablet: true,
        };
    }

    // 2. Click an unlocked annotation to select or toggle it in the selection.
    if let Some(hit_idx) = ObjectSelection::hit_index_at_zoom(edits, page, x, y, zoom) {
        if additive {
            *object = match object.as_ref() {
                Some(cur) => cur.toggled(edits, revision, page, hit_idx),
                None => ObjectSelection::from_indices(edits, revision, page, [hit_idx]),
            };
            return SelectDownOutcome::HandledObject {
                capture_tablet: false,
            };
        }
        if let Some(mut sel) = ObjectSelection::from_indices(edits, revision, page, [hit_idx]) {
            sel.begin_drag_with_bypass(x, y, mods.alt);
            *object = Some(sel);
            return SelectDownOutcome::HandledObject {
                capture_tablet: true,
            };
        }
    }

    // Like main, Alt starts a lasso only after selection and annotation hit tests miss.
    if mods.alt {
        *gesture = Some(SelectGesture::Lasso {
            page,
            points: vec![Vec2::new(x, y)],
            additive,
        });
        return SelectDownOutcome::HandledObject {
            capture_tablet: true,
        };
    }

    // 3. Plain press directly on PDF text retains PDF text selection.
    if !additive && on_pdf_text {
        *object = None;
        return SelectDownOutcome::StartPdfText;
    }

    // 4. Empty press starts rectangular drag marquee (tiny drag behaves as click).
    if !additive {
        *object = None;
    }
    *gesture = Some(SelectGesture::Marquee {
        page,
        start: Vec2::new(x, y),
        current: Vec2::new(x, y),
        additive,
    });
    SelectDownOutcome::HandledObject {
        capture_tablet: true,
    }
}

/// Pointer-down handler for the dedicated Lasso tool (`main:src/input/pointer-handler.ts:2251+`):
/// - Blocked safely in `read_only` mode (clears any stale selection without starting a lasso).
/// - Plain press (`!additive`) on the active selection's handles or body starts a live
///   transform drag (move, resize, rotate, endpoint, or vertex) identically to Select.
/// - Otherwise begins a freehand lasso loop, preserving the existing selection on
///   additive (`Shift`/`Ctrl`/`Meta`) presses for union on pointer-up and clearing it
///   on plain presses.
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_lasso_down_with_rect_lock(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    page: usize,
    x: f32,
    y: f32,
    zoom: f32,
    mods: Modifiers,
    rect_corner_lock: bool,
) -> SelectDownOutcome {
    *gesture = None;
    if object.as_ref().is_some_and(|s| s.revision != revision) {
        *object = None;
    }
    if read_only {
        *object = None;
        return SelectDownOutcome::HandledObject {
            capture_tablet: false,
        };
    }

    let additive = mods.shift || mods.control || mods.platform;

    if !additive && let Some(sel) = object.as_mut() {
        if let Some(handle) = sel.hit_selection_handle(edits, page, x, y, zoom) {
            let started = match handle {
                SelectionHandle::Rotate => sel.begin_rotate(edits, x, y, false),
                SelectionHandle::Resize(rh) => sel.begin_resize(edits, rh, x, y, false),
                SelectionHandle::Endpoint(ep) => sel.begin_endpoint(edits, ep, x, y, false),
                SelectionHandle::Vertex(idx) => {
                    sel.begin_vertex_with_rect_lock(edits, idx, x, y, false, rect_corner_lock)
                }
            };
            if started {
                return SelectDownOutcome::HandledObject {
                    capture_tablet: true,
                };
            }
        }
        if sel.hit_body_at_zoom(edits, page, x, y, zoom) {
            sel.begin_drag_with_bypass(x, y, mods.alt);
            return SelectDownOutcome::HandledObject {
                capture_tablet: true,
            };
        }
    }

    if !additive {
        *object = None;
    }
    *gesture = Some(SelectGesture::Lasso {
        page,
        points: vec![Vec2::new(x, y)],
        additive,
    });
    SelectDownOutcome::HandledObject {
        capture_tablet: true,
    }
}

pub(super) fn finish_select_gesture_state(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
) {
    let Some(active) = gesture.take() else {
        return;
    };
    if read_only {
        *object = None;
        return;
    }
    if object.as_ref().is_some_and(|s| s.revision != revision) {
        *object = None;
    }
    match active {
        SelectGesture::Marquee {
            page,
            start,
            current,
            additive,
        } => {
            let w = (current.x - start.x).abs();
            let h = (current.y - start.y).abs();
            if w < MARQUEE_MIN_DRAG && h < MARQUEE_MIN_DRAG {
                if !additive {
                    *object = None;
                }
                return;
            }
            let rect = PageRect::from_minmax(
                start.x.min(current.x),
                start.y.min(current.y),
                start.x.max(current.x),
                start.y.max(current.y),
            );
            let hits = find_edits_in_rect(edits, page, rect);
            if hits.is_empty() {
                if !additive {
                    *object = None;
                }
            } else if additive {
                *object = match object.as_ref() {
                    Some(cur) => cur.union_with(edits, revision, page, hits),
                    None => ObjectSelection::from_indices(edits, revision, page, hits),
                };
            } else {
                *object = ObjectSelection::from_indices(edits, revision, page, hits);
            }
        }
        SelectGesture::Lasso {
            page,
            points,
            additive,
        } => {
            let hits = find_edits_in_polygon(edits, page, &points);
            if hits.is_empty() {
                if !additive {
                    *object = None;
                }
            } else if additive {
                *object = match object.as_ref() {
                    Some(cur) => cur.union_with(edits, revision, page, hits),
                    None => ObjectSelection::from_indices(edits, revision, page, hits),
                };
            } else {
                *object = ObjectSelection::from_indices(edits, revision, page, hits);
            }
        }
    }
}

pub(super) fn finish_object_drag_state(
    object: &mut Option<ObjectSelection>,
    history: &mut History,
    read_only: bool,
) -> bool {
    let Some(mut sel) = object.take() else {
        return false;
    };
    if read_only || history.revision != sel.revision {
        return false;
    }
    let Some(drag) = sel.drag.take() else {
        *object = Some(sel);
        return false;
    };
    sel.sibling_boxes = None;
    sel.smart_guides = None;
    match drag {
        ObjectDrag::Move {
            offset: (dx, dy), ..
        } => {
            if dx == 0.0 && dy == 0.0 {
                *object = Some(sel);
                return false;
            }
            let valid = sel.indices.iter().all(|&idx| {
                history
                    .edits
                    .get(idx)
                    .is_some_and(|e| e.page() == sel.page && !e.is_locked())
            });
            if !valid {
                return false;
            }
            let updates: Vec<(usize, Edit)> = sel
                .indices
                .iter()
                .map(|&idx| (idx, history.edits[idx].translated(dx, dy)))
                .collect();
            if !history.replace_edits(updates) {
                return false;
            }
            let fallback = PageRect {
                x: sel.bounds.x + dx,
                y: sel.bounds.y + dy,
                ..sel.bounds
            };
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            true
        }
        ObjectDrag::Resize {
            engaged, transform, ..
        } => {
            if !engaged || !transform.is_finite() || transform.is_identity() {
                *object = Some(sel);
                return false;
            }
            if !sel.supports_resize(&history.edits) {
                *object = Some(sel);
                return false;
            }
            let mut updates = Vec::with_capacity(sel.indices.len());
            for &idx in &sel.indices {
                let Some(resized) = history.edits[idx].resized(transform) else {
                    *object = Some(sel);
                    return false;
                };
                updates.push((idx, resized));
            }
            if !history.replace_edits(updates) {
                *object = Some(sel);
                return false;
            }
            let fallback = transform.map_rect(sel.bounds);
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            true
        }
        ObjectDrag::Rotate {
            pivot,
            engaged,
            delta,
            ..
        } => {
            if !engaged
                || !pivot.x.is_finite()
                || !pivot.y.is_finite()
                || !delta.is_finite()
                || delta.abs() <= 1e-6
            {
                *object = Some(sel);
                return false;
            }
            if !sel.supports_rotate(&history.edits) {
                *object = Some(sel);
                return false;
            }
            let mut updates = Vec::with_capacity(sel.indices.len());
            for &idx in &sel.indices {
                let Some(rotated) = history.edits[idx].rotated_around(pivot, delta) else {
                    *object = Some(sel);
                    return false;
                };
                updates.push((idx, rotated));
            }
            if !history.replace_edits(updates) {
                *object = Some(sel);
                return false;
            }
            let fallback = sel.bounds;
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            true
        }
        ObjectDrag::Endpoint {
            handle,
            current,
            constrain,
            engaged,
            ..
        } => {
            if !engaged || sel.indices.len() != 1 {
                *object = Some(sel);
                return false;
            }
            let idx = sel.indices[0];
            let Some(orig) = history.edits.get(idx) else {
                return false;
            };
            if orig.page() != sel.page || orig.is_locked() {
                *object = Some(sel);
                return false;
            }
            let Some(next_edit) = apply_endpoint_drag(orig, handle, current, constrain) else {
                *object = Some(sel);
                return false;
            };
            if let (Edit::Shape(orig_s), Edit::Shape(next_s)) = (orig, &next_edit)
                && orig_s == next_s
            {
                *object = Some(sel);
                return false;
            }
            if !history.replace_edit(idx, next_edit) {
                *object = Some(sel);
                return false;
            }
            let fallback = sel.bounds;
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            true
        }
        ObjectDrag::Vertex {
            index,
            current,
            constrain,
            keep_rectangular,
            engaged,
            ..
        } => {
            if !engaged || sel.indices.len() != 1 {
                *object = Some(sel);
                return false;
            }
            let idx = sel.indices[0];
            let Some(orig) = history.edits.get(idx) else {
                return false;
            };
            if orig.page() != sel.page || orig.is_locked() {
                *object = Some(sel);
                return false;
            }
            let Some(next_edit) =
                apply_vertex_drag_with_rect_lock(orig, index, current, constrain, keep_rectangular)
            else {
                *object = Some(sel);
                return false;
            };
            if let (Edit::Shape(orig_s), Edit::Shape(next_s)) = (orig, &next_edit)
                && orig_s == next_s
            {
                *object = Some(sel);
                return false;
            }
            if !history.replace_edit(idx, next_edit) {
                *object = Some(sel);
                return false;
            }
            let fallback = sel.bounds;
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            true
        }
    }
}

/// Converts the currently selected single unlocked 4-vertex `Polygon` into a
/// clean 90° `Rectangle` in place as one atomic undo/redo step, preserving its
/// original geometric bounding box, rotation, and style while maintaining the
/// active selection on the converted rectangle.
///
/// Strict no-op (returns `false`) when `read_only`, `select_gesture` is active,
/// selection is absent, stale (`revision != history.revision`), dragging,
/// multi-select, locked, wrong page, not a 4-vertex polygon, or degenerate.
pub(super) fn convert_selected_quad_polygon_to_rect(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
) -> bool {
    if read_only || select_gesture.is_some() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision || sel.is_dragging() || sel.indices.len() != 1 {
        return false;
    }
    let idx = sel.indices[0];
    let Some(Edit::Shape(orig)) = history.edits.get(idx) else {
        return false;
    };
    if orig.page != sel.page {
        return false;
    }
    let Some(next_shape) = convert_quad_polygon_to_rectangle(orig) else {
        return false;
    };
    if !history.replace_edit(idx, Edit::Shape(next_shape)) {
        return false;
    }
    let fallback = sel.bounds;
    sel.refresh_after_transform(&history.edits, history.revision, fallback);
    true
}

/// Aligns or equally distributes the currently selected unlocked annotations on
/// `sel.page` as ONE atomic undo/redo step, matching `computeMultiAlignDeltas`
/// in `main:src/utils/smart-guides.ts` and `floating-props.ts`.
///
/// - Preserves exact selection indices, document Z-order, and `Edit::Text` IDs.
/// - Strict no-op (returns `false`, leaving history and undo/redo untouched) on
///   `read_only`, active `select_gesture`, active live erase, active drag, stale
///   revision, `< 2` unlocked items (align), `< 3` unlocked items (distribute),
///   or when all deltas are `<= 0.01` pt.
pub(super) fn align_selected_annotations_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    action: MultiAlignAction,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let mut unlocked = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if !edit.is_locked() {
            unlocked.push(idx);
        }
    }
    if unlocked.len() < action.min_items() {
        return false;
    }
    let deltas = compute_multi_align_deltas(&history.edits, &unlocked, action);
    if deltas.is_empty() {
        return false;
    }
    let updates: Vec<(usize, Edit)> = deltas
        .into_iter()
        .map(|(idx, dx, dy)| (idx, history.edits[idx].translated(dx, dy)))
        .collect();
    if !history.replace_edits(updates) {
        return false;
    }
    let fallback = sel.bounds;
    sel.refresh_after_transform(&history.edits, history.revision, fallback);
    true
}

/// Summary of editable colorable annotations (`Edit::Ink` pen/highlighter and
/// `Edit::Shape`, excluding locked items and `Edit::Text`) in the active selection.
pub(super) const SELECTION_WIDTH_MIN: f32 = 0.5;
pub(super) const SELECTION_WIDTH_MAX: f32 = 120.0;
pub(super) const SELECTION_OPACITY_MIN: f32 = 0.01;
pub(super) const SELECTION_OPACITY_MAX: f32 = 1.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SelectionColorSummary {
    pub primary_color: u32,
    pub editable_indices: Vec<usize>,
    pub all_highlighters: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SelectionStyleSummary {
    pub primary_color: u32,
    pub primary_width: f32,
    pub primary_opacity: f32,
    pub editable_indices: Vec<usize>,
    pub all_highlighters: bool,
    pub has_shape: bool,
    pub preview_kind: SelectionPreviewKind,
}

/// Computes complete style metadata for unlocked styled annotations (`Edit::Ink`
/// or `Edit::Shape`) in `sel` on `sel.page`. Primary values come from the first
/// unlocked editable styled annotation in selection order (matching `main`).
/// Returns `None` when none are editable/styled.
pub(super) fn selection_style_summary(
    sel: &ObjectSelection,
    edits: &[Edit],
) -> Option<SelectionStyleSummary> {
    let mut editable_indices = Vec::with_capacity(sel.indices.len());
    let mut primary: Option<(u32, f32, f32, SelectionPreviewKind)> = None;
    let mut all_highlighters = true;
    let mut has_shape = false;

    for &idx in &sel.indices {
        let edit = edits.get(idx)?;
        if edit.page() != sel.page {
            return None;
        }
        if edit.is_locked() || !edit.supports_style() {
            continue;
        }
        if matches!(edit, Edit::Shape(_)) {
            has_shape = true;
        }
        if !edit.is_highlighter() {
            all_highlighters = false;
        }
        if primary.is_none() {
            let color = edit.accent_color() & 0x00FF_FFFF;
            let width = edit
                .stroke_width()?
                .clamp(SELECTION_WIDTH_MIN, SELECTION_WIDTH_MAX);
            let opacity = edit
                .opacity()?
                .clamp(SELECTION_OPACITY_MIN, SELECTION_OPACITY_MAX);
            let preview_kind = match edit {
                Edit::Ink(s) => match s.kind {
                    crate::ink::StrokeKind::Pen(mode) => SelectionPreviewKind::Pen {
                        mode,
                        has_pressure: s.has_pressure(),
                        curve: s.pressure_curve(),
                        strength: s.pressure_strength(),
                    },
                    crate::ink::StrokeKind::Highlighter {
                        tip, blend_mode, ..
                    } => SelectionPreviewKind::Highlighter {
                        tip,
                        blend: blend_mode,
                        has_pressure: s.has_pressure(),
                        curve: s.pressure_curve(),
                        strength: s.pressure_strength(),
                    },
                },
                Edit::Shape(_) => SelectionPreviewKind::Shape,
                Edit::Text { .. } => unreachable!(),
            };
            primary = Some((color, width, opacity, preview_kind));
        }
        editable_indices.push(idx);
    }

    let (primary_color, primary_width, primary_opacity, preview_kind) = primary?;
    Some(SelectionStyleSummary {
        primary_color,
        primary_width,
        primary_opacity,
        editable_indices,
        all_highlighters,
        has_shape,
        preview_kind,
    })
}

/// Computes which annotations in `sel` are unlocked and colorable (`Edit::Ink`
/// or `Edit::Shape`) on `sel.page`. Returns `None` when none are editable/colorable.
pub(super) fn selection_color_summary(
    sel: &ObjectSelection,
    edits: &[Edit],
) -> Option<SelectionColorSummary> {
    let summary = selection_style_summary(sel, edits)?;
    Some(SelectionColorSummary {
        primary_color: summary.primary_color,
        editable_indices: summary.editable_indices,
        all_highlighters: summary.all_highlighters,
    })
}

/// Applies an absolute stroke `width` (`0.5..=120.0`) to all unlocked styled
/// annotations (`Edit::Ink` pen/highlighter and `Edit::Shape`) in the active
/// selection as ONE atomic undo/redo step, preserving exact Z-order, rotation,
/// pressure, tilt, color, opacity, highlighter tip/blend, and recomputing
/// selection bounds cleanly.
pub(super) fn apply_width_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    width: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !width.is_finite() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let target_w = width.clamp(SELECTION_WIDTH_MIN, SELECTION_WIDTH_MAX);
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if edit.is_locked() || !edit.supports_style() {
            continue;
        }
        let Some(cur_w) = edit.stroke_width() else {
            continue;
        };
        if (cur_w - target_w).abs() <= 1e-4 {
            continue;
        }
        if let Some(updated) = edit.with_width(target_w) {
            updates.push((idx, updated));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    if let Some((bounds, rotation)) =
        compute_any_selection_bounds_and_rotation(&history.edits, &sel.indices)
    {
        sel.bounds = bounds;
        sel.rotation = rotation;
    }
    sel.drag = None;
    true
}

/// Steps stroke width by relative `delta` on each unlocked styled annotation
/// in the active selection as ONE atomic undo/redo step (matching `floating-props.ts`
/// `adjustWidth`), clamping each annotation to `0.5..=120.0` and preserving
/// relative differences across multi-selection.
pub(super) fn step_width_on_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    delta: f32,
) -> bool {
    if read_only
        || select_gesture.is_some()
        || history.is_erasing()
        || !delta.is_finite()
        || delta.abs() <= 1e-6
    {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if edit.is_locked() || !edit.supports_style() {
            continue;
        }
        let Some(cur_w) = edit.stroke_width() else {
            continue;
        };
        let next_w = ((cur_w + delta) * 2.0).round() * 0.5;
        let clamped = next_w.clamp(SELECTION_WIDTH_MIN, SELECTION_WIDTH_MAX);
        if (cur_w - clamped).abs() <= 1e-4 {
            continue;
        }
        if let Some(updated) = edit.with_width(clamped) {
            updates.push((idx, updated));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    if let Some((bounds, rotation)) =
        compute_any_selection_bounds_and_rotation(&history.edits, &sel.indices)
    {
        sel.bounds = bounds;
        sel.rotation = rotation;
    }
    sel.drag = None;
    true
}

/// Applies `opacity` (`0.01..=1.0`) to all unlocked styled annotations
/// (`Edit::Ink` pen/highlighter and `Edit::Shape`) in the active selection as
/// ONE atomic undo/redo step, preserving exact Z-order, rotation, pressure,
/// color, width, highlighter tip/blend, and leaving locked items & `Edit::Text`
/// completely untouched.
pub(super) fn apply_opacity_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    opacity: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !opacity.is_finite() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let target_op = opacity.clamp(SELECTION_OPACITY_MIN, SELECTION_OPACITY_MAX);
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if edit.is_locked() || !edit.supports_style() {
            continue;
        }
        let Some(cur_op) = edit.opacity() else {
            continue;
        };
        if (cur_op - target_op).abs() <= 1e-4 {
            continue;
        }
        if let Some(updated) = edit.with_opacity(target_op) {
            updates.push((idx, updated));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Updates an in-flight live stroke-width preview without mutating `History`.
/// Only rebuilds lightweight `OutlineCmd` vectors for selected `Edit::Ink`
/// strokes when the quantized width (`0.5` step) actually changes, avoiding
/// per-frame `StrokePrimitives` and raster tile cache rebuilds.
#[allow(clippy::too_many_arguments)]
pub(super) fn update_selection_width_preview_state(
    preview: &mut Option<SelectionStylePreview>,
    object: &Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &History,
    tab_uid: u64,
    read_only: bool,
    width: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !width.is_finite() {
        *preview = None;
        return false;
    }
    let Some(sel) = object
        .as_ref()
        .filter(|s| s.revision == history.revision && !s.is_dragging() && !s.indices.is_empty())
    else {
        *preview = None;
        return false;
    };
    let Some(summary) = selection_style_summary(sel, &history.edits) else {
        *preview = None;
        return false;
    };
    let clamped = width.clamp(SELECTION_WIDTH_MIN, SELECTION_WIDTH_MAX);
    let width_q = (clamped * 2.0).round() as i32;
    let snapped = (width_q as f32 * 0.5).clamp(SELECTION_WIDTH_MIN, SELECTION_WIDTH_MAX);

    let can_reuse = preview.as_ref().is_some_and(|p| {
        p.tab_uid == tab_uid
            && p.revision == history.revision
            && p.page == sel.page
            && p.indices == summary.editable_indices
    });
    if can_reuse {
        let p = preview.as_mut().unwrap();
        if p.cached_width_q == Some(width_q) && p.width.is_some() {
            return false;
        }
        p.width = Some(snapped);
        p.cached_width_q = Some(width_q);
        p.ink_outlines.clear();
        for &idx in &p.indices {
            if let Some(Edit::Ink(stroke)) = history.edits.get(idx) {
                p.ink_outlines
                    .push((idx, Arc::from(stroke.build_preview_outline(snapped))));
            }
        }
        return true;
    }

    let mut ink_outlines = Vec::new();
    for &idx in &summary.editable_indices {
        if let Some(Edit::Ink(stroke)) = history.edits.get(idx) {
            ink_outlines.push((idx, Arc::from(stroke.build_preview_outline(snapped))));
        }
    }
    *preview = Some(SelectionStylePreview {
        tab_uid,
        revision: history.revision,
        page: sel.page,
        indices: summary.editable_indices,
        width: Some(snapped),
        opacity: None,
        fill_opacity: None,
        corner_radius: None,
        ink_outlines,
        cached_width_q: Some(width_q),
    });
    true
}

/// Updates an in-flight live opacity preview without mutating `History` or
/// rebuilding any stroke outlines or raster tile caches (O(1) on drag).
#[allow(clippy::too_many_arguments)]
pub(super) fn update_selection_opacity_preview_state(
    preview: &mut Option<SelectionStylePreview>,
    object: &Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &History,
    tab_uid: u64,
    read_only: bool,
    opacity: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !opacity.is_finite() {
        *preview = None;
        return false;
    }
    let Some(sel) = object
        .as_ref()
        .filter(|s| s.revision == history.revision && !s.is_dragging() && !s.indices.is_empty())
    else {
        *preview = None;
        return false;
    };
    let Some(summary) = selection_style_summary(sel, &history.edits) else {
        *preview = None;
        return false;
    };
    let clamped = opacity.clamp(SELECTION_OPACITY_MIN, SELECTION_OPACITY_MAX);
    let pct = (clamped * 100.0).round().clamp(1.0, 100.0);
    let snapped = (pct / 100.0).clamp(SELECTION_OPACITY_MIN, SELECTION_OPACITY_MAX);

    let can_reuse = preview.as_ref().is_some_and(|p| {
        p.tab_uid == tab_uid
            && p.revision == history.revision
            && p.page == sel.page
            && p.indices == summary.editable_indices
    });
    if can_reuse {
        let p = preview.as_mut().unwrap();
        if p.opacity.is_some_and(|prev| (prev - snapped).abs() <= 1e-4) {
            return false;
        }
        p.opacity = Some(snapped);
        return true;
    }

    *preview = Some(SelectionStylePreview {
        tab_uid,
        revision: history.revision,
        page: sel.page,
        indices: summary.editable_indices,
        width: None,
        opacity: Some(snapped),
        fill_opacity: None,
        corner_radius: None,
        ink_outlines: Vec::new(),
        cached_width_q: None,
    });
    true
}

/// Commits an in-flight [`SelectionStylePreview`] into ONE atomic undo/redo
/// step on `history` and clears the preview. Strictly guarded against stale
/// revisions, tab mismatches, read-only mode, and no-op gestures.
pub(super) fn commit_selection_style_preview_state(
    preview: &mut Option<SelectionStylePreview>,
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    tab_uid: u64,
    read_only: bool,
) -> bool {
    let Some(pending) = preview.take() else {
        return false;
    };
    if read_only
        || pending.tab_uid != tab_uid
        || pending.revision != history.revision
        || select_gesture.is_some()
        || history.is_erasing()
    {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision || sel.page != pending.page || sel.is_dragging() {
        return false;
    }

    let mut updates = Vec::with_capacity(pending.indices.len());
    for &idx in &pending.indices {
        if !sel.contains_index(idx) {
            continue;
        }
        let Some(orig) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if orig.page() != sel.page || orig.is_locked() || !orig.supports_style() {
            continue;
        }
        let mut next = orig.clone();
        let mut changed = false;
        if let Some(target_w) = pending.width
            && orig
                .stroke_width()
                .is_some_and(|w| (w - target_w).abs() > 1e-4)
            && let Some(updated) = next.with_width(target_w)
        {
            next = updated;
            changed = true;
        }
        if let Some(target_op) = pending.opacity
            && orig.opacity().is_some_and(|o| (o - target_op).abs() > 1e-4)
            && let Some(updated) = next.with_opacity(target_op)
        {
            next = updated;
            changed = true;
        }
        if (pending.fill_opacity.is_some() || pending.corner_radius.is_some())
            && let Some(updated) = super::shape_selection_style::apply_shape_preview_fields_to_edit(
                orig,
                &next,
                pending.fill_opacity,
                pending.corner_radius,
            )
        {
            next = updated;
            changed = true;
        }
        if changed {
            updates.push((idx, next));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    if pending.width.is_some()
        && let Some((bounds, rotation)) =
            compute_any_selection_bounds_and_rotation(&history.edits, &sel.indices)
    {
        sel.bounds = bounds;
        sel.rotation = rotation;
    }
    sel.drag = None;
    true
}

/// Applies `color` (`0xRRGGBB`) to all unlocked colorable annotations (`Edit::Ink`
/// pen/highlighter strokes and `Edit::Shape` shapes) in the active selection as
/// ONE atomic undo/redo step, preserving exact Z-order, rotation, pressure,
/// opacity, width, highlighter tip/blend, and leaving locked items & `Edit::Text`
/// completely untouched.
///
/// Strict no-op (returns `false`, leaving history and undo/redo untouched) on
/// `read_only`, active `select_gesture`, active live erase, active drag, stale
/// revision, zero editable colorable items, or when every target item already
/// has `color`.
pub(super) fn apply_color_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    color: u32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let target_rgb = color & 0x00FF_FFFF;
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if edit.is_locked() || !edit.supports_color() {
            continue;
        }
        if (edit.accent_color() & 0x00FF_FFFF) == target_rgb {
            continue;
        }
        if let Some(updated) = edit.with_color(target_rgb) {
            updates.push((idx, updated));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Locks or unlocks all annotations in the active selection as ONE atomic
/// undo/redo step, preserving selection indices, Z-order, and `Edit::Text` IDs.
///
/// - If any selected annotation is unlocked, locks all selected annotations.
/// - If every selected annotation is already locked, unlocks all of them.
/// - Retains the selection so locked items show the locked outline + floating
///   `Unlock` button (matching `floating-props.ts`) while remaining non-editable.
/// - Returns `Some(new_locked)` when mutated, `None` on guard or no-op.
pub(super) fn toggle_selected_lock_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
) -> Option<bool> {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return None;
    }
    let sel = object.as_mut()?;
    if sel.revision != history.revision {
        *object = None;
        return None;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return None;
    }
    for &idx in &sel.indices {
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return None;
        };
        if edit.page() != sel.page {
            *object = None;
            return None;
        }
    }
    let target_locked = !sel.all_locked(&history.edits);
    if !history.set_edits_locked(&sel.indices, target_locked) {
        return None;
    }
    sel.revision = history.revision;
    if let Some((bounds, rotation)) =
        compute_any_selection_bounds_and_rotation(&history.edits, &sel.indices)
    {
        sel.bounds = bounds;
        sel.rotation = rotation;
    }
    sel.drag = None;
    Some(target_locked)
}

/// Selects a single locked annotation by index (from its on-canvas Lock badge)
/// so the user can inspect its locked outline and click `Unlock` in the floating
/// selection bar, even after deselection and with the sidebar closed.
///
/// Strictly guarded against `read_only`, stale `expected_revision`, out-of-bounds
/// indices, and already-unlocked items. Never starts a drag.
pub(super) fn select_locked_annotation_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    index: usize,
    expected_revision: u64,
) -> bool {
    if read_only || revision != expected_revision {
        return false;
    }
    let Some(edit) = edits.get(index) else {
        return false;
    };
    if !edit.is_locked() {
        return false;
    }
    *select_gesture = None;
    *object = ObjectSelection::from_any_indices(edits, revision, edit.page(), [index]);
    object.is_some()
}

/// Toggles the lock state of a single annotation by index (used by the Sidebar
/// Annotations list) in ONE atomic undo/redo step with read-only and stale
/// revision guards. Keeps any coherent active selection synchronized because
/// locking/unlocking never shifts indices.
pub(super) fn toggle_annotation_lock_at_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    index: usize,
    expected_revision: u64,
) -> Option<bool> {
    if read_only
        || select_gesture.is_some()
        || history.is_erasing()
        || history.revision != expected_revision
    {
        return None;
    }
    let existing = history.edits.get(index)?;
    let target_locked = !existing.is_locked();
    if !history.set_edits_locked(&[index], target_locked) {
        return None;
    }
    if let Some(sel) = object.as_mut() {
        if sel.revision == expected_revision && !sel.is_dragging() {
            sel.revision = history.revision;
            if let Some((bounds, rotation)) =
                compute_any_selection_bounds_and_rotation(&history.edits, &sel.indices)
            {
                sel.bounds = bounds;
                sel.rotation = rotation;
            }
        } else {
            *object = None;
        }
    }
    Some(target_locked)
}

fn has_locked_hit_at_point(edits: &[Edit], page: usize, pt: Vec2, zoom: f32) -> bool {
    edits
        .iter()
        .any(|e| e.page() == page && e.is_locked() && hit_test_edit_point(e, page, pt, zoom))
}

/// Resolves a canvas right-click at `(page, x, y)` matching `main:src/ui/components/context-menu.ts`:
/// - Respects read-only and stale-selection guards.
/// - Hit-tests topmost unlocked annotation respecting dedicated painter layers and Z-order.
/// - Preserves an active multi-selection group when right-clicking a member of the group
///   or inside the group's bounding box (without hitting an unrelated or locked edit).
/// - Selects the hit annotation when right-clicking an unselected unlocked annotation.
/// - Returns `EmptyArea` on empty space or locked-only targets without selecting locked edits.
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_context_right_click(
    object: &mut Option<ObjectSelection>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    page: usize,
    x: f32,
    y: f32,
    zoom: f32,
) -> RightClickHitOutcome {
    if read_only {
        *object = None;
        return RightClickHitOutcome::Ignore;
    }
    if !x.is_finite() || !y.is_finite() {
        return RightClickHitOutcome::Ignore;
    }
    if object.as_ref().is_some_and(|s| s.revision != revision) {
        *object = None;
    }
    if let Some(sel) = object.as_mut() {
        sel.cancel_drag();
    }

    let existing_valid_on_page = |sel: &ObjectSelection| -> bool {
        sel.page == page
            && sel.revision == revision
            && !sel.indices.is_empty()
            && sel.indices.iter().all(|&i| {
                edits
                    .get(i)
                    .is_some_and(|e| e.page() == page && !e.is_locked())
            })
    };

    if let Some(hit_idx) = ObjectSelection::hit_index_at_zoom(edits, page, x, y, zoom) {
        if let Some(sel) = object.as_ref()
            && existing_valid_on_page(sel)
            && sel.contains_index(hit_idx)
        {
            return RightClickHitOutcome::Selection {
                selected_count: sel.len(),
            };
        }
        *object = ObjectSelection::from_indices(edits, revision, page, [hit_idx]);
        if let Some(sel) = object.as_ref() {
            return RightClickHitOutcome::Selection {
                selected_count: sel.len(),
            };
        }
        return RightClickHitOutcome::EmptyArea;
    }

    if let Some(sel) = object.as_ref()
        && existing_valid_on_page(sel)
        && sel.indices.len() > 1
        && sel.bounds.contains(x, y)
        && !has_locked_hit_at_point(edits, page, Vec2::new(x, y), zoom)
    {
        return RightClickHitOutcome::Selection {
            selected_count: sel.len(),
        };
    }

    RightClickHitOutcome::EmptyArea
}

/// Reorders the active unlocked selection to the front or back of its page as
/// one atomic undo/redo step, preserving exact selection identity on the moved items.
pub(super) fn reorder_selected_annotations_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    position: ZOrderPosition,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_ref() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let page = sel.page;
    let Some(new_indices) = history.reorder_edits(page, &sel.indices, position) else {
        return false;
    };
    *object = ObjectSelection::from_indices(&history.edits, history.revision, page, new_indices);
    true
}

/// Deletes the active unlocked selection as one atomic undo/redo step, returning
/// the count of deleted items when mutation succeeded.
pub(super) fn delete_selected_annotations_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    page_sizes: &[(f32, f32)],
    read_only: bool,
) -> Option<usize> {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return None;
    }
    let sel = object.clone()?;
    if sel.revision != history.revision {
        *object = None;
        return None;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return None;
    }
    if sel.page >= page_sizes.len() {
        *object = None;
        return None;
    }
    for &idx in &sel.indices {
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return None;
        };
        if edit.page() != sel.page || edit.is_locked() {
            return None;
        }
    }
    let count = sel.indices.len();
    if !history.remove_edits(&sel.indices) {
        return None;
    }
    *object = None;
    Some(count)
}

pub(super) fn apply_object_key(
    object: &mut Option<ObjectSelection>,
    gesture: &mut Option<SelectGesture>,
    history: &mut History,
    page_sizes: &[(f32, f32)],
    key: &str,
    mods: Modifiers,
    ctx: ObjectKeyContext,
) -> ObjectKeyOutcome {
    let is_dragging =
        gesture.is_some() || object.as_ref().is_some_and(ObjectSelection::is_dragging);
    let Some(cmd) = parse_object_key(key, mods, ctx.is_held, is_dragging) else {
        return ObjectKeyOutcome::Ignored;
    };
    if ctx.has_overlay
        || !ctx.editor_focused
        || ctx.show_shelf
        || ctx.loading
        || !ctx.tool.is_selection_tool()
    {
        return ObjectKeyOutcome::Ignored;
    }
    if gesture.is_some() {
        return match cmd {
            ObjectKeyCommand::Deselect => {
                *gesture = None;
                ObjectKeyOutcome::Deselected {
                    canceled_drag: true,
                }
            }
            ObjectKeyCommand::Nudge(_, _) | ObjectKeyCommand::Delete => ObjectKeyOutcome::Ignored,
        };
    }
    let Some(mut sel) = object.clone() else {
        return ObjectKeyOutcome::Ignored;
    };
    if sel.revision != history.revision {
        *object = None;
        return ObjectKeyOutcome::Ignored;
    }
    if history.is_erasing() {
        return ObjectKeyOutcome::Ignored;
    }

    match cmd {
        ObjectKeyCommand::Deselect => {
            let canceled_drag = sel.is_dragging();
            *object = None;
            ObjectKeyOutcome::Deselected { canceled_drag }
        }
        ObjectKeyCommand::Nudge(req_dx, req_dy) => {
            if ctx.read_only || sel.is_dragging() {
                return ObjectKeyOutcome::Ignored;
            }
            for &idx in &sel.indices {
                let Some(edit) = history.edits.get(idx) else {
                    *object = None;
                    return ObjectKeyOutcome::Ignored;
                };
                if edit.page() != sel.page || edit.is_locked() {
                    return ObjectKeyOutcome::Ignored;
                }
            }
            let Some(&(pw, ph)) = page_sizes.get(sel.page) else {
                return ObjectKeyOutcome::Ignored;
            };
            let (dx, dy) = sel.clamp_nudge(req_dx, req_dy, (pw, ph));
            if dx == 0.0 && dy == 0.0 {
                return ObjectKeyOutcome::ConsumedNoChange;
            }
            let updates: Vec<(usize, Edit)> = sel
                .indices
                .iter()
                .map(|&idx| (idx, history.edits[idx].translated(dx, dy)))
                .collect();
            if !history.replace_edits(updates) {
                return ObjectKeyOutcome::Ignored;
            }
            let fallback = PageRect {
                x: sel.bounds.x + dx,
                y: sel.bounds.y + dy,
                ..sel.bounds
            };
            sel.refresh_after_transform(&history.edits, history.revision, fallback);
            *object = Some(sel);
            ObjectKeyOutcome::Mutated
        }
        ObjectKeyCommand::Delete => {
            if ctx.read_only || sel.is_dragging() {
                return ObjectKeyOutcome::Ignored;
            }
            for &idx in &sel.indices {
                let Some(edit) = history.edits.get(idx) else {
                    *object = None;
                    return ObjectKeyOutcome::Ignored;
                };
                if edit.page() != sel.page || edit.is_locked() {
                    return ObjectKeyOutcome::Ignored;
                }
            }
            if sel.page >= page_sizes.len() {
                *object = None;
                return ObjectKeyOutcome::Ignored;
            }
            if !history.remove_edits(&sel.indices) {
                return ObjectKeyOutcome::Ignored;
            }
            *object = None;
            ObjectKeyOutcome::Mutated
        }
    }
}

impl Editor {
    pub(super) fn moving_object(&self) -> bool {
        self.object
            .as_ref()
            .is_some_and(ObjectSelection::is_dragging)
    }

    pub(super) fn is_rotating_object(&self) -> bool {
        self.object
            .as_ref()
            .is_some_and(ObjectSelection::is_rotating)
    }

    pub(super) fn is_editing_vertex_or_endpoint(&self) -> bool {
        self.object
            .as_ref()
            .is_some_and(ObjectSelection::is_editing_vertex_or_endpoint)
    }

    pub(super) fn active_resize_cursor(&self) -> Option<CursorStyle> {
        let sel = self.object.as_ref()?;
        let handle = sel.active_resize_handle()?;
        Some(rotated_resize_handle_cursor(handle, sel.rotation))
    }

    pub(super) fn has_active_select_gesture(&self) -> bool {
        self.select_gesture.is_some()
    }

    pub(super) fn clear_object_selection(&mut self) {
        self.object = None;
        self.select_gesture = None;
        self.cancel_selection_style_preview();
        self.clear_properties_inspector_state();
        if self
            .state
            .color_picker
            .as_ref()
            .is_some_and(|p| matches!(p.target, ColorPickerResolvedTarget::Selection { .. }))
        {
            self.revert_and_clear_color_picker();
        }
    }

    pub(super) fn cancel_object_gesture(&mut self) {
        self.select_gesture = None;
        if let Some(sel) = &mut self.object {
            sel.cancel_drag();
        }
    }

    pub(super) fn begin_select_down(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        mods: Modifiers,
    ) -> SelectDownOutcome {
        let padding = if self.state.text_only_selection {
            PDF_TEXT_ONLY_HIT_PADDING
        } else {
            PDF_TEXT_HIT_PADDING
        };
        let on_pdf_text = match self.text_pages.get(&page) {
            Some(text) => text.contains_point(x, y, padding),
            None => {
                !self.state.text_only_selection
                    && !self
                        .tab
                        .history
                        .edits
                        .iter()
                        .any(|e| e.page() == page && !e.is_locked())
            }
        };
        handle_select_down_mode(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
            self.state.text_only_selection,
            page,
            x,
            y,
            self.tab.view.zoom,
            mods,
            on_pdf_text,
            self.state.rect_corner_lock_mode,
        )
    }

    pub(super) fn begin_lasso_down(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        mods: Modifiers,
    ) -> SelectDownOutcome {
        handle_lasso_down_with_rect_lock(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
            page,
            x,
            y,
            self.tab.view.zoom,
            mods,
            self.state.rect_corner_lock_mode,
        )
    }

    pub(super) fn make_selected_quad_polygon_rect(&mut self) -> bool {
        convert_selected_quad_polygon_to_rect(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
        )
    }

    pub(super) fn align_selected_annotations(
        &mut self,
        action: MultiAlignAction,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let changed = align_selected_annotations_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            action,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn apply_color_to_selection(
        &mut self,
        color: u32,
        target_indices: Option<&[usize]>,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay_except_color_picker()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let changed = apply_color_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            target_indices,
            color,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn preview_selection_width(&mut self, width: f32, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            self.state.selection_style_preview = None;
            return false;
        }
        let changed = update_selection_width_preview_state(
            &mut self.state.selection_style_preview,
            &self.object,
            &self.select_gesture,
            &self.tab.history,
            self.tab.uid,
            self.tab.read_only,
            width,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn preview_selection_opacity(
        &mut self,
        opacity: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            self.state.selection_style_preview = None;
            return false;
        }
        let changed = update_selection_opacity_preview_state(
            &mut self.state.selection_style_preview,
            &self.object,
            &self.select_gesture,
            &self.tab.history,
            self.tab.uid,
            self.tab.read_only,
            opacity,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn commit_selection_style_preview(&mut self, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            self.state.selection_style_preview = None;
            return false;
        }
        let changed = commit_selection_style_preview_state(
            &mut self.state.selection_style_preview,
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.uid,
            self.tab.read_only,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn cancel_selection_style_preview(&mut self) -> bool {
        let had = self.state.selection_style_preview.take().is_some();
        if matches!(
            self.dragging_slider,
            Some(
                "fp-width-slider"
                    | "fp-opacity-slider"
                    | "fp-fill-opacity-slider"
                    | "fp-corner-radius-slider"
                    | "prop-width-slider"
                    | "prop-opacity-slider"
                    | "prop-fill-opacity-slider"
                    | "prop-corner-radius-slider"
            )
        ) {
            self.dragging_slider = None;
        }
        had
    }

    pub(super) fn apply_width_to_selection(&mut self, width: f32, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = apply_width_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            None,
            width,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn step_width_on_selection(&mut self, delta: f32, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = step_width_on_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            delta,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn apply_opacity_to_selection(
        &mut self,
        opacity: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || !self.state.tool.is_selection_tool()
            || self.state.text_only_selection
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = apply_opacity_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            None,
            opacity,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn toggle_selected_lock(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let Some(new_locked) = toggle_selected_lock_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
        ) else {
            return false;
        };
        if new_locked {
            // Ensure no locked annotation TextBox keeps keyboard focus.
            self.focus.focus(window, cx);
        }
        let count = self.object.as_ref().map_or(1, ObjectSelection::len);
        let msg = match (new_locked, count > 1) {
            (true, true) => format!("{count} annotations locked"),
            (true, false) => "Annotation locked".to_owned(),
            (false, true) => format!("{count} annotations unlocked"),
            (false, false) => "Annotation unlocked".to_owned(),
        };
        self.show_toast(msg, ToastKind::Info);
        cx.notify();
        true
    }

    pub(super) fn select_locked_annotation(
        &mut self,
        index: usize,
        expected_revision: u64,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let changed = select_locked_annotation_state(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
            index,
            expected_revision,
        );
        if changed {
            self.selection = None;
            cx.notify();
        }
        changed
    }

    pub(super) fn toggle_annotation_lock_at(
        &mut self,
        index: usize,
        expected_revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let Some(new_locked) = toggle_annotation_lock_at_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            index,
            expected_revision,
        ) else {
            return false;
        };
        if new_locked {
            self.focus.focus(window, cx);
        }
        self.show_toast(
            if new_locked {
                "Annotation locked"
            } else {
                "Annotation unlocked"
            },
            ToastKind::Info,
        );
        cx.notify();
        true
    }

    pub(super) fn reorder_selected_annotations(
        &mut self,
        position: ZOrderPosition,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let changed = reorder_selected_annotations_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            position,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn delete_selected_annotations(&mut self, cx: &mut Context<Self>) -> bool {
        if self.tab.read_only
            || self.tab.sizes.is_empty()
            || self.state.show_shelf
            || self.renderer.loading
            || self.has_menu_or_modal_overlay()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let Some(count) = delete_selected_annotations_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            &self.tab.sizes,
            self.tab.read_only,
        ) else {
            return false;
        };
        self.prune_unreachable_boxes();
        let msg = if count > 1 {
            format!("{count} annotations deleted")
        } else {
            "Annotation deleted".to_owned()
        };
        self.show_toast(msg, ToastKind::Success);
        cx.notify();
        true
    }

    pub(super) fn drag_object(&mut self, pos: Point<Pixels>, shift_key: bool, alt_key: bool) {
        let Some((page, is_rotating)) = self
            .object
            .as_ref()
            .filter(|s| s.is_dragging())
            .map(|s| (s.page, s.is_rotating()))
        else {
            return;
        };
        let Some(&page_size) = self.tab.sizes.get(page) else {
            return;
        };
        let (lx, ly) = self.local(pos);
        let page_pt = if is_rotating {
            let (left, top, _, _) = self.tab.view.rect(page);
            let zoom = self.tab.view.zoom;
            (lx.is_finite() && ly.is_finite() && zoom.is_finite() && zoom > 0.0)
                .then_some(((lx - left) / zoom, (ly - top) / zoom))
        } else {
            self.clamp_local_to_page(page, lx, ly)
        };
        if let Some((x, y)) = page_pt
            && let Some(sel) = &mut self.object
        {
            sel.update_drag_with_guides(
                x,
                y,
                self.tab.view.zoom,
                page_size,
                shift_key,
                alt_key,
                &self.tab.history.edits,
                self.guides,
            );
        }
    }

    pub(super) fn update_drag_modifiers(&mut self, shift_key: bool, alt_key: bool) -> bool {
        let Some(page) = self
            .object
            .as_ref()
            .filter(|s| s.is_dragging())
            .map(|s| s.page)
        else {
            return false;
        };
        let Some(&page_size) = self.tab.sizes.get(page) else {
            return false;
        };
        self.object.as_mut().is_some_and(|sel| {
            sel.set_drag_modifiers_with_guides(
                shift_key,
                alt_key,
                self.tab.view.zoom,
                page_size,
                &self.tab.history.edits,
                self.guides,
            )
        })
    }

    pub(super) fn drag_select_gesture(&mut self, pos: Point<Pixels>) {
        let Some(page) = self.select_gesture.as_ref().map(SelectGesture::page) else {
            return;
        };
        let (lx, ly) = self.local(pos);
        if let Some((x, y)) = self.clamp_local_to_page(page, lx, ly)
            && let Some(gesture) = &mut self.select_gesture
        {
            gesture.update(x, y);
        }
    }

    pub(super) fn finish_select_gesture(&mut self) {
        finish_select_gesture_state(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
        );
    }

    pub(super) fn finish_object(&mut self) {
        if finish_object_drag_state(&mut self.object, &mut self.tab.history, self.tab.read_only) {
            self.prune_unreachable_boxes();
        }
    }

    pub(super) fn handle_object_key(
        &mut self,
        event: &KeyDownEvent,
        w: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.state.text_only_selection {
            return false;
        }
        let ctx = ObjectKeyContext {
            tool: self.state.tool,
            read_only: self.tab.read_only,
            editor_focused: self.focus.is_focused(w),
            has_overlay: self.has_menu_or_modal_overlay()
                || self.state.profile_form_mode.is_some()
                || self.dragging_slider.is_some()
                || (self.state.page_selection.is_some()
                    && self.state.sidebar
                    && self.state.sidebar_tab == SidebarTab::Thumbnails),
            show_shelf: self.state.show_shelf,
            loading: self.renderer.loading,
            is_held: event.is_held,
        };
        match apply_object_key(
            &mut self.object,
            &mut self.select_gesture,
            &mut self.tab.history,
            &self.tab.sizes,
            event.keystroke.key.as_str(),
            event.keystroke.modifiers,
            ctx,
        ) {
            ObjectKeyOutcome::Ignored => false,
            ObjectKeyOutcome::ConsumedNoChange => true,
            ObjectKeyOutcome::Deselected { canceled_drag } => {
                if canceled_drag {
                    self.cancel();
                }
                cx.notify();
                true
            }
            ObjectKeyOutcome::Mutated => {
                self.prune_unreachable_boxes();
                cx.notify();
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Edit, History, Modifiers, ObjectKeyContext, ObjectKeyOutcome, ObjectSelection, PageRect,
        SelectDownOutcome, SelectGesture, Tool, apply_object_key, finish_object_drag_state,
        finish_select_gesture_state, handle_select_down,
    };
    use crate::ink::{
        FittedShape, PenMode, ShapeStroke, SmoothingPreset, Stroke, StrokeKind, StrokePoint, Vec2,
    };
    use crate::input::{PressureCurve, PressureStrength};

    fn text(id: u64, locked: bool) -> Edit {
        Edit::Text {
            card: None,
            id,
            page: 0,
            x: 10.,
            y: 20.,
            locked,
            rotation: 0.,
        }
    }

    fn text_at(id: u64, page: usize, x: f32, y: f32, locked: bool) -> Edit {
        Edit::Text {
            card: None,
            id,
            page,
            x,
            y,
            locked,
            rotation: 0.,
        }
    }

    fn stroke(x0: f32, y0: f32, locked: bool) -> Edit {
        let mut s = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            4.0,
            0x2563eb,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(x0, y0, 0.5),
                StrokePoint::new(x0 + 40.0, y0, 0.5),
            ],
        );
        s.locked = locked;
        Edit::Ink(s)
    }

    fn rect_shape(x: f32, y: f32, locked: bool) -> Edit {
        Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x,
                    y,
                    width: 40.0,
                    height: 30.0,
                },
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked,
            rotation: 0.0,
        })
    }

    fn mods(control: bool, alt: bool, shift: bool, platform: bool) -> Modifiers {
        Modifiers {
            control,
            alt,
            shift,
            platform,
            function: false,
        }
    }

    fn idle_ctx() -> ObjectKeyContext {
        ObjectKeyContext {
            tool: Tool::Select,
            read_only: false,
            editor_focused: true,
            has_overlay: false,
            show_shelf: false,
            loading: false,
            is_held: false,
        }
    }

    fn select_idle(history: &History, page: usize, x: f32, y: f32) -> Option<ObjectSelection> {
        let mut s = ObjectSelection::hit(&history.edits, history.revision, page, x, y)?;
        s.cancel_drag();
        Some(s)
    }

    #[test]
    fn topmost_hit_respects_page_and_lock() {
        let edits = [text(1, false), text(2, false)];
        let hit = |e: &[Edit], p| ObjectSelection::hit(e, 0, p, 20., 24.);
        assert_eq!(hit(&edits, 0).unwrap().indices, vec![1]);
        assert!(hit(&edits, 1).is_none());
        // Locked overlay is skipped (`main:src/annotations/selection.ts:1384`) so
        // the underlying editable annotation is hit; locked-only stack still misses.
        assert_eq!(
            hit(&[text(1, false), text(2, true)], 0).unwrap().indices,
            vec![0]
        );
        assert!(hit(&[text(2, true)], 0).is_none());
    }

    #[test]
    fn screen_threshold_and_page_limits() {
        let mut s = ObjectSelection::hit(&[text(1, false)], 0, 0, 20., 24.).unwrap();
        s.update(22., 24., 1., (400., 100.));
        assert_eq!(s.active_move_offset(), (0., 0.));
        s.update(22., 24., 2., (400., 100.));
        assert_eq!(s.active_move_offset(), (2., 0.));
        s.update(400., 0., 1., (400., 100.));
        assert_eq!(s.active_move_offset(), (70., -20.));
        s.update(0., 100., 1., (200., 100.));
        assert_eq!(s.active_move_offset(), (-10., 42.));
    }

    #[test]
    fn arrow_and_shift_arrow_nudge_by_1_and_10_units_and_respect_bounds() {
        let mut history = History::default();
        history.push(text(7, false)); // x=10, y=20, w=320, h=38 on 400x100 page
        let sizes = [(400.0, 100.0)];
        let mut sel = select_idle(&history, 0, 20.0, 24.0);
        let mut gesture = None;
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);

        // Plain arrow: 1 page unit in each direction.
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "down",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { id: 7, x, y, .. } if x == 11.0 && y == 21.0
        ));
        assert_eq!(sel.as_ref().unwrap().revision, history.revision);
        assert_eq!(
            (
                sel.as_ref().unwrap().bounds.x,
                sel.as_ref().unwrap().bounds.y
            ),
            (11.0, 21.0)
        );

        // Shift+arrow: 10 page units.
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "up",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { id: 7, x, y, .. } if x == 21.0 && y == 11.0
        ));

        // Shift+up again clamps cleanly to top edge (y=0) from y=11 -> y=1 then y=0.
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "up",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { y, .. } if y == 1.0
        ));
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "up",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { y, .. } if y == 0.0
        ));

        // Already at top edge: further up is a strict no-op (no extra undo step, no revision bump).
        let rev_at_edge = history.revision;
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "up",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::ConsumedNoChange
        );
        assert_eq!(history.revision, rev_at_edge);
        assert!(sel.is_some());

        // Held arrow repeats are allowed and continue nudging cleanly.
        let held_ctx = ObjectKeyContext {
            is_held: true,
            ..idle_ctx()
        };
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "left",
                plain,
                held_ctx
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { x, y, .. } if x == 20.0 && y == 0.0
        ));

        // Single undo steps back cleanly from (20, 0) -> (21, 0), then -> (21, 1).
        history.undo();
        assert!(matches!(
            history.edits[0],
            Edit::Text { x, y, .. } if x == 21.0 && y == 0.0
        ));
        history.undo();
        assert!(matches!(
            history.edits[0],
            Edit::Text { x, y, .. } if x == 21.0 && y == 1.0
        ));
    }

    #[test]
    fn clipped_object_cannot_nudge_further_out_but_can_nudge_back_in() {
        let mut history = History::default();
        history.push(Edit::Text {
            card: None,
            id: 21,
            page: 0,
            x: -5.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        });
        let sizes = [(400.0, 100.0)];
        let plain = mods(false, false, false, false);
        let mut sel = select_idle(&history, 0, 10.0, 25.0);
        let mut gesture = None;
        let rev = history.revision;

        // Pushing further left off-page is clamped to 0 (no-op, no revision bump).
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "left",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::ConsumedNoChange
        );
        assert_eq!(history.revision, rev);

        // Nudging right moves back toward the page without jumping.
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            history.edits[0],
            Edit::Text { x, y, .. } if x == -4.0 && y == 20.0
        ));
    }

    #[test]
    fn nudge_works_for_ink_and_shape_and_preserves_z_order() {
        let mut history = History::default();
        history.push(stroke(30.0, 40.0, false));
        history.push(rect_shape(100.0, 120.0, false));
        let sizes = [(500.0, 500.0)];
        let shift = mods(false, false, true, false);
        let mut gesture = None;

        // Select shape at index 1 (click its border) and nudge left by 10.
        let mut sel = select_idle(&history, 0, 100.0, 130.0);
        assert_eq!(sel.as_ref().unwrap().indices, vec![1]);
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "left",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(history.edits[0], Edit::Ink(_)));
        assert!(matches!(
            &history.edits[1],
            Edit::Shape(s) if matches!(
                s.shape,
                FittedShape::Rectangle { box_rect } if box_rect.x == 90.0 && box_rect.y == 120.0
            )
        ));

        // Select ink at index 0 and nudge down by 1.
        let mut sel = select_idle(&history, 0, 40.0, 40.0);
        assert_eq!(sel.as_ref().unwrap().indices, vec![0]);
        let plain = mods(false, false, false, false);
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "down",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(matches!(
            &history.edits[0],
            Edit::Ink(s) if (s.points()[0].y - 41.0).abs() < 1e-4
        ));
        assert!(matches!(history.edits[1], Edit::Shape(_)));
    }

    #[test]
    fn delete_and_backspace_remove_single_object_preserving_z_order_and_text_ids() {
        for key in ["delete", "backspace"] {
            let mut history = History::default();
            history.push(stroke(20.0, 30.0, false));
            history.push(text(99, false));
            history.push(rect_shape(200.0, 200.0, false));
            let sizes = [(500.0, 500.0)];
            let plain = mods(false, false, false, false);
            let mut gesture = None;

            let mut sel = select_idle(&history, 0, 20.0, 24.0);
            assert_eq!(sel.as_ref().unwrap().indices, vec![1]);
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    key,
                    plain,
                    idle_ctx()
                ),
                ObjectKeyOutcome::Mutated
            );
            assert!(sel.is_none());
            assert_eq!(history.edits.len(), 2);
            assert!(matches!(history.edits[0], Edit::Ink(_)));
            assert!(matches!(history.edits[1], Edit::Shape(_)));
            assert!(history.reachable_text_ids().contains(&99));

            // Second delete/backspace does nothing (selection already cleared).
            let rev = history.revision;
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    key,
                    plain,
                    idle_ctx()
                ),
                ObjectKeyOutcome::Ignored
            );
            assert_eq!(history.revision, rev);

            // Single undo restores the deleted text box at exact Z-order index 1.
            history.undo();
            assert_eq!(history.edits.len(), 3);
            assert!(matches!(history.edits[1], Edit::Text { id: 99, .. }));
            assert!(history.reachable_text_ids().contains(&99));

            // Single redo deletes it again.
            history.redo();
            assert_eq!(history.edits.len(), 2);
            assert!(history.reachable_text_ids().contains(&99));
        }
    }

    #[test]
    fn escape_deselects_and_cancels_pending_drag_without_mutating_history() {
        let mut history = History::default();
        history.push(text(3, false));
        let sizes = [(400.0, 200.0)];
        let plain = mods(false, false, false, false);
        let mut gesture = None;

        // Idle selection -> Escape deselects without mutating history.
        let mut sel = select_idle(&history, 0, 20.0, 24.0);
        let rev = history.revision;
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: false
            }
        );
        assert!(sel.is_none());
        assert_eq!(history.revision, rev);

        // Pending drag -> Escape cancels drag without committing offset.
        let mut drag = ObjectSelection::hit(&history.edits, history.revision, 0, 20.0, 24.0);
        drag.as_mut().unwrap().update(50.0, 44.0, 1.0, sizes[0]);
        assert_ne!(drag.as_ref().unwrap().active_move_offset(), (0.0, 0.0));
        assert_eq!(
            apply_object_key(
                &mut drag,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(drag.is_none());
        assert_eq!(history.revision, rev);
        assert!(matches!(
            history.edits[0],
            Edit::Text { x, y, .. } if x == 10.0 && y == 20.0
        ));
    }

    #[test]
    fn guards_block_overlays_unfocused_readonly_locked_revision_pending_drag_and_accidental_delete()
    {
        let mut history = History::default();
        history.push(text(11, false));
        let sizes = [(400.0, 200.0)];
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let alt = mods(false, true, false, false);
        let ctrl = mods(true, false, false, false);
        let mut gesture = None;

        let mut sel = select_idle(&history, 0, 20.0, 24.0);
        let rev = history.revision;

        // Overlays open.
        let overlay_ctx = ObjectKeyContext {
            has_overlay: true,
            ..idle_ctx()
        };
        for key in ["right", "delete", "backspace", "escape"] {
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    key,
                    plain,
                    overlay_ctx
                ),
                ObjectKeyOutcome::Ignored
            );
        }
        assert!(sel.is_some());

        // Unfocused editor (e.g., Search input or TextBox has focus).
        let unfocused_ctx = ObjectKeyContext {
            editor_focused: false,
            ..idle_ctx()
        };
        for key in ["right", "delete", "backspace", "escape"] {
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    key,
                    plain,
                    unfocused_ctx
                ),
                ObjectKeyOutcome::Ignored
            );
        }
        assert!(sel.is_some());

        // Non-Select tool, Home Shelf, and loading states.
        for ctx in [
            ObjectKeyContext {
                tool: Tool::Hand,
                ..idle_ctx()
            },
            ObjectKeyContext {
                tool: Tool::Text,
                ..idle_ctx()
            },
            ObjectKeyContext {
                show_shelf: true,
                ..idle_ctx()
            },
            ObjectKeyContext {
                loading: true,
                ..idle_ctx()
            },
        ] {
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    "delete",
                    plain,
                    ctx
                ),
                ObjectKeyOutcome::Ignored
            );
            assert_eq!(
                apply_object_key(
                    &mut sel,
                    &mut gesture,
                    &mut history,
                    &sizes,
                    "right",
                    plain,
                    ctx
                ),
                ObjectKeyOutcome::Ignored
            );
        }

        // Read-only mode blocks nudge & delete.
        let ro_ctx = ObjectKeyContext {
            read_only: true,
            ..idle_ctx()
        };
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                plain,
                ro_ctx
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                ro_ctx
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "backspace",
                plain,
                ro_ctx
            ),
            ObjectKeyOutcome::Ignored
        );

        // Guard against accidental deletion: held repeat or modified Delete/Backspace, modified arrows.
        let held_ctx = ObjectKeyContext {
            is_held: true,
            ..idle_ctx()
        };
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                held_ctx
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "backspace",
                plain,
                held_ctx
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "backspace",
                ctrl,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "left",
                alt,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                ctrl,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(history.revision, rev);
        assert_eq!(history.edits.len(), 1);

        // Pending drag blocks nudge & delete without disturbing drag state.
        let mut dragging = ObjectSelection::hit(&history.edits, history.revision, 0, 20.0, 24.0);
        dragging.as_mut().unwrap().update(35.0, 24.0, 1.0, sizes[0]);
        assert_eq!(
            apply_object_key(
                &mut dragging,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut dragging,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert!(dragging.as_ref().unwrap().is_dragging());
        assert_eq!(history.revision, rev);

        // Stale revision clears stale selection without mutating history.
        let mut stale = sel;
        history.push(rect_shape(100.0, 100.0, false));
        let rev_after_push = history.revision;
        assert_eq!(
            apply_object_key(
                &mut stale,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert!(stale.is_none());
        assert_eq!(history.revision, rev_after_push);
        assert_eq!(history.edits.len(), 2);

        // Locked annotation cannot be nudged or deleted even if referenced directly.
        let mut locked_history = History::default();
        locked_history.push(text(50, true));
        let mut locked_sel = Some(ObjectSelection {
            indices: vec![0],
            page: 0,
            revision: locked_history.revision,
            bounds: PageRect {
                x: 10.0,
                y: 20.0,
                width: 320.0,
                height: 38.0,
            },
            rotation: 0.0,
            drag: None,
            sibling_boxes: None,
            smart_guides: None,
        });
        let locked_rev = locked_history.revision;
        assert_eq!(
            apply_object_key(
                &mut locked_sel,
                &mut gesture,
                &mut locked_history,
                &sizes,
                "right",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut locked_sel,
                &mut gesture,
                &mut locked_history,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(locked_history.revision, locked_rev);
        assert_eq!(locked_history.edits.len(), 1);
    }

    #[test]
    fn additive_shift_and_ctrl_click_toggle_without_starting_drag() {
        let mut history = History::default();
        history.push(stroke(20.0, 30.0, false)); // 0
        history.push(rect_shape(120.0, 30.0, false)); // 1
        history.push(text_at(77, 0, 20.0, 120.0, false)); // 2
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let ctrl = mods(true, false, false, false);

        let mut object = None;
        let mut gesture = None;

        // Plain click selects item 0 and starts drag; mouse up settles it idle.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                30.0,
                30.0,
                plain,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0]);
        assert!(object.as_ref().unwrap().is_dragging());
        assert!(!finish_object_drag_state(&mut object, &mut history, false));
        assert!(!object.as_ref().unwrap().is_dragging());

        // Shift-click item 1 adds it without starting drag.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                120.0,
                40.0,
                shift,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: false
            }
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1]);
        assert!(!object.as_ref().unwrap().is_dragging());

        // Ctrl-click item 2 adds it without starting drag.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                40.0,
                130.0,
                ctrl,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: false
            }
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1, 2]);
        assert!(!object.as_ref().unwrap().is_dragging());

        // Ctrl-click item 1 toggles it back off (even though it sits inside group bounds).
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                120.0,
                40.0,
                ctrl,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: false
            }
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 2]);

        // Shift-click items 0 and 2 off clears selection cleanly.
        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            30.0,
            30.0,
            shift,
            false,
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![2]);
        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            40.0,
            130.0,
            shift,
            false,
        );
        assert!(object.is_none());
    }

    #[test]
    fn alt_on_annotation_prefers_object_drag_over_lasso() {
        let edits = [text_at(1, 0, 10., 20., false)];
        let (mut object, mut gesture) = (None, None);
        handle_select_down(
            &mut object,
            &mut gesture,
            &edits,
            0,
            false,
            0,
            25.,
            35.,
            mods(false, true, false, false),
            false,
        );
        assert!(gesture.is_none());
        assert!(object.unwrap().is_dragging());
    }

    #[test]
    fn marquee_lasso_and_pdf_text_selection_coexist_cleanly() {
        let mut history = History::default();
        history.push(stroke(20.0, 20.0, false)); // 0
        history.push(rect_shape(120.0, 20.0, false)); // 1
        history.push(rect_shape(220.0, 20.0, true)); // 2: locked
        history.push(text_at(44, 0, 20.0, 160.0, false)); // 3
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let alt = mods(false, true, false, false);
        let alt_shift = mods(false, true, true, false);

        // 1. Plain press on PDF text retains PDF text selection and clears any object selection.
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                300.0,
                300.0,
                plain,
                true
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(object.is_none());
        assert!(gesture.is_none());

        // 2. Read-only mode always retains PDF text selection, even with Alt or over annotations.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                true,
                0,
                30.0,
                20.0,
                alt,
                false
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(object.is_none());
        assert!(gesture.is_none());

        // 3. Blank page drag marquee selects unlocked items 0 and 1, skipping locked item 2.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                5.0,
                5.0,
                plain,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(matches!(gesture, Some(SelectGesture::Marquee { .. })));
        gesture.as_mut().unwrap().update(270.0, 60.0);
        finish_select_gesture_state(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
        );
        assert!(gesture.is_none());
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1]);

        // 4. Tiny Shift+marquee (< 4pt) preserves existing selection.
        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            400.0,
            400.0,
            shift,
            false,
        );
        gesture.as_mut().unwrap().update(401.0, 401.0);
        finish_select_gesture_state(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1]);

        // 5. Alt+Shift+drag additive lasso around text box (item 3) unions it -> [0, 1, 3].
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                10.0,
                150.0,
                alt_shift,
                true // Alt+drag lasso works even if cursor starts over PDF text
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(matches!(gesture, Some(SelectGesture::Lasso { .. })));
        let g = gesture.as_mut().unwrap();
        g.update(80.0, 150.0);
        g.update(80.0, 210.0);
        g.update(10.0, 210.0);
        finish_select_gesture_state(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1, 3]);

        // 6. Escape during active Alt+drag lasso cancels lasso WITHOUT losing [0, 1, 3].
        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            5.0,
            5.0,
            alt,
            false,
        );
        gesture.as_mut().unwrap().update(50.0, 5.0);
        gesture.as_mut().unwrap().update(50.0, 50.0);
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &[(500.0, 500.0)],
                "escape",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(gesture.is_none());
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1, 3]);

        // 7. Tiny plain click on blank page (< 4pt marquee) clears selection.
        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            400.0,
            400.0,
            plain,
            false,
        );
        finish_select_gesture_state(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
        );
        assert!(object.is_none());
    }

    #[test]
    fn live_group_drag_nudge_and_delete_commit_atomically_preserving_order_and_text_ids() {
        let mut history = History::default();
        history.push(stroke(20.0, 30.0, false)); // 0: selected
        history.push(text_at(10, 0, 10.0, 220.0, false)); // 1: unselected middle
        history.push(rect_shape(120.0, 30.0, false)); // 2: selected
        history.push(text_at(20, 0, 20.0, 100.0, false)); // 3: selected
        let sizes = [(500.0, 500.0)];
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let mut gesture = None;

        let mut object =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 2, 3]);

        // 1. Plain press inside merged group bounds (in empty gap between items 0 and 2) starts group drag.
        assert_eq!(
            handle_select_down(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                90.0,
                50.0,
                plain,
                false
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(object.as_ref().unwrap().is_dragging());
        object.as_mut().unwrap().update(110.0, 65.0, 1.0, sizes[0]);
        assert_eq!(object.as_ref().unwrap().active_move_offset(), (20.0, 15.0));

        // Document geometry remains immutable during live drag!
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 20.0 && y == 100.0)
        );

        // Release commits all 3 items in ONE undo step.
        let rev_before_commit = history.revision;
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.revision, rev_before_commit + 1);
        assert_eq!(object.as_ref().unwrap().revision, history.revision);
        assert!(!object.as_ref().unwrap().is_dragging());
        assert!(
            matches!(&history.edits[0], Edit::Ink(s) if (s.points()[0].x - 40.0).abs() < 1e-4 && (s.points()[0].y - 45.0).abs() < 1e-4)
        );
        assert!(
            matches!(history.edits[1], Edit::Text { id: 10, x, y, .. } if x == 10.0 && y == 220.0)
        );
        assert!(matches!(
            &history.edits[2],
            Edit::Shape(s) if matches!(s.shape, FittedShape::Rectangle { box_rect } if box_rect.x == 140.0 && box_rect.y == 45.0)
        ));
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 40.0 && y == 115.0)
        );

        // 2. Group Shift+nudge right by 10 -> single atomic history step.
        let rev_before_nudge = history.revision;
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert_eq!(history.revision, rev_before_nudge + 1);
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 50.0 && y == 115.0)
        );
        assert!(
            matches!(history.edits[1], Edit::Text { id: 10, x, y, .. } if x == 10.0 && y == 220.0)
        );

        // 3. Group Delete removes [0, 2, 3] in ONE atomic history step, leaving untouched item 1.
        let rev_before_del = history.revision;
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!(object.is_none());
        assert_eq!(history.revision, rev_before_del + 1);
        assert_eq!(history.edits.len(), 1);
        assert!(matches!(history.edits[0], Edit::Text { id: 10, .. }));
        assert!(history.reachable_text_ids().contains(&10));
        assert!(history.reachable_text_ids().contains(&20));

        // Undo #1 restores all 3 deleted items at exact Z-order indices (0, 2, 3).
        history.undo();
        assert_eq!(history.edits.len(), 4);
        assert!(matches!(history.edits[0], Edit::Ink(_)));
        assert!(matches!(history.edits[1], Edit::Text { id: 10, .. }));
        assert!(matches!(history.edits[2], Edit::Shape(_)));
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 50.0 && y == 115.0)
        );

        // Undo #2 reverts the group nudge atomically.
        history.undo();
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 40.0 && y == 115.0)
        );

        // Undo #3 reverts the group drag atomically.
        history.undo();
        assert!(matches!(&history.edits[0], Edit::Ink(s) if (s.points()[0].x - 20.0).abs() < 1e-4));
        assert!(
            matches!(history.edits[3], Edit::Text { id: 20, x, y, .. } if x == 20.0 && y == 100.0)
        );
    }

    #[test]
    fn cross_page_additive_click_switches_selection_to_new_page() {
        let mut history = History::default();
        history.push(text_at(1, 0, 20.0, 20.0, false));
        history.push(text_at(2, 1, 20.0, 20.0, false));
        let shift = mods(false, false, true, false);
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;

        handle_select_down(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            1,
            30.0,
            30.0,
            shift,
            false,
        );
        let sel = object.expect("new page selection");
        assert_eq!(sel.page, 1);
        assert_eq!(sel.indices, vec![1]);
    }

    #[test]
    fn group_nudge_clamps_as_unit_preserving_relative_spacing_and_noop_at_edge() {
        let mut history = History::default();
        history.push(rect_shape(10.0, 20.0, false)); // box ~[7..53, 17..53]
        history.push(rect_shape(100.0, 20.0, false)); // box ~[97..143, 17..53]
        let sizes = [(150.0, 100.0)];
        let shift = mods(false, false, true, false);
        let plain = mods(false, false, false, false);
        let mut gesture = None;

        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]);
        let initial_bounds = object.as_ref().unwrap().bounds;
        let expected_dx = (150.0 - (initial_bounds.x + initial_bounds.width)).max(0.0);

        // Shift+right by 10 clamps both items identically by `expected_dx` (< 10).
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Mutated
        );
        let x0 = match &history.edits[0] {
            Edit::Shape(s) => match s.shape {
                FittedShape::Rectangle { box_rect } => box_rect.x,
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        let x1 = match &history.edits[1] {
            Edit::Shape(s) => match s.shape {
                FittedShape::Rectangle { box_rect } => box_rect.x,
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        assert!((x0 - (10.0 + expected_dx)).abs() < 1e-3);
        assert!((x1 - (100.0 + expected_dx)).abs() < 1e-3);
        // Relative spacing between the two items is strictly preserved.
        assert!(((x1 - x0) - 90.0).abs() < 1e-3);

        // Further right nudge at the page edge is a strict no-op (no revision bump).
        let rev_at_edge = history.revision;
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::ConsumedNoChange
        );
        assert_eq!(history.revision, rev_at_edge);
    }

    #[test]
    fn single_and_multi_select_eight_handle_resize_commits_atomically_and_undoes_cleanly() {
        use super::{ResizeHandle, handle_select_down_at_zoom};
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let mut history = History::default();
        // 0: Pen stroke with rich pressure/tilt/timestamp metadata
        let pen = Edit::Ink(Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Pressure),
            4.0,
            0x2563eb,
            0.9,
            true,
            PressureCurve::Soft,
            PressureStrength::Strong,
            SmoothingPreset::Medium,
            vec![
                StrokePoint {
                    x: 40.0,
                    y: 40.0,
                    pressure: 0.3,
                    tilt_x: Some(9.0),
                    tilt_y: Some(-3.0),
                    time_ms: 10.0,
                },
                StrokePoint {
                    x: 140.0,
                    y: 90.0,
                    pressure: 0.8,
                    tilt_x: Some(-5.0),
                    tilt_y: Some(4.0),
                    time_ms: 42.0,
                },
            ],
        ));
        // 1: Highlighter stroke
        let hl = Edit::Ink(Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Rectangle,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            14.0,
            0xfacc15,
            0.4,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(40.0, 120.0, 0.5),
                StrokePoint::new(140.0, 120.0, 0.5),
            ],
        ));
        // 2: Rectangle shape
        let rect = rect_shape(160.0, 40.0, false); // x=160..200, y=40..70
        // 3: Ellipse shape
        let ellipse = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Ellipse {
                cx: 180.0,
                cy: 110.0,
                rx: 20.0,
                ry: 15.0,
            },
            color: 0x059669,
            width: 3.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        // 4: Arrow shape
        let arrow = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Arrow {
                p0: Vec2::new(60.0, 150.0),
                p1: Vec2::new(160.0, 180.0),
            },
            color: 0xdc2626,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        // 5: Polygon shape
        let poly = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(170.0, 150.0),
                    Vec2::new(210.0, 150.0),
                    Vec2::new(190.0, 190.0),
                ],
            },
            color: 0x7c3aed,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        for e in [pen, hl, rect, ellipse, arrow, poly] {
            history.push(e);
        }

        let plain = mods(false, false, false, false);
        let page_size = (800.0, 800.0);
        let mut object =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1, 2, 3, 4, 5]);
        let mut gesture = None;
        let orig_bounds = object.as_ref().unwrap().bounds;
        let rev_before = history.revision;
        let undo_before = history.timeline().len();

        // Press SE handle at 1.5x zoom: captures tablet and starts resize mode.
        let se = ResizeHandle::Se.position(orig_bounds);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                se.x,
                se.y,
                1.5,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(object.as_ref().unwrap().is_resizing());
        assert_eq!(
            object.as_ref().unwrap().active_resize_handle(),
            Some(ResizeHandle::Se)
        );

        // Drag SE to double width and height: live preview updates without mutating history.
        let target = Vec2::new(se.x + orig_bounds.width, se.y + orig_bounds.height);
        object
            .as_mut()
            .unwrap()
            .update_drag(target.x, target.y, 1.5, page_size, false);
        let preview = object.as_ref().unwrap().preview_bounds();
        assert!((preview.x - orig_bounds.x).abs() < 1e-3);
        assert!((preview.y - orig_bounds.y).abs() < 1e-3);
        assert!((preview.width - orig_bounds.width * 2.0).abs() < 1e-3);
        assert!((preview.height - orig_bounds.height * 2.0).abs() < 1e-3);
        assert_eq!(history.revision, rev_before);

        // Release commits all 6 items in ONE atomic history step.
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.timeline().len(), undo_before + 1);
        assert!(!object.as_ref().unwrap().is_dragging());
        assert_eq!(object.as_ref().unwrap().revision, history.revision);

        // Verify scaled pen stroke preserved pressure/tilt/time and doubled width.
        let Edit::Ink(s0) = &history.edits[0] else {
            panic!("expected ink at 0");
        };
        assert!((s0.width() - 8.0).abs() < 1e-4);
        assert_eq!(s0.points()[0].pressure, 0.3);
        assert_eq!(s0.points()[0].tilt_x, Some(9.0));
        assert_eq!(s0.points()[0].tilt_y, Some(-3.0));
        assert_eq!(s0.points()[0].time_ms, 10.0);

        // Verify highlighter, ellipse, arrow, polygon all scaled widths and kept Z-order.
        let Edit::Ink(s1) = &history.edits[1] else {
            panic!("expected highlighter at 1");
        };
        assert!(s1.is_highlighter());
        assert!((s1.width() - 28.0).abs() < 1e-4);

        let Edit::Shape(sh3) = &history.edits[3] else {
            panic!("expected ellipse at 3");
        };
        assert!((sh3.width - 6.0).abs() < 1e-4);
        assert!(matches!(
            sh3.shape,
            FittedShape::Ellipse { rx, ry, .. } if (rx - 40.0).abs() < 1e-3 && (ry - 30.0).abs() < 1e-3
        ));

        // Single Undo restores all 6 items identically!
        history.undo();
        let Edit::Ink(s0_undo) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((s0_undo.width() - 4.0).abs() < 1e-6);
        assert!((s0_undo.points()[1].x - 140.0).abs() < 1e-6);
        let Edit::Shape(sh3_undo) = &history.edits[3] else {
            panic!("expected ellipse");
        };
        assert!((sh3_undo.width - 3.0).abs() < 1e-6);

        // Single Redo reapplies exact resize.
        history.redo();
        let Edit::Ink(s0_redo) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((s0_redo.width() - 8.0).abs() < 1e-4);
    }

    #[test]
    fn shift_aspect_lock_works_before_press_and_mid_drag_without_breaking_shift_multiselect() {
        use super::{ResizeHandle, handle_select_down_at_zoom};

        let mut history = History::default();
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 50.0,
                    y: 50.0,
                    width: 200.0,
                    height: 100.0,
                },
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        history.push(rect_shape(350.0, 50.0, false));
        let shift = mods(false, false, true, false);
        let plain = mods(false, false, false, false);
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        let orig = object.as_ref().unwrap().bounds;
        let orig_ratio = orig.width / orig.height;

        // 1. Shift+press directly on the E edge handle starts Shift-locked resize.
        let e_pos = ResizeHandle::E.position(orig);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                e_pos.x,
                e_pos.y,
                1.0,
                shift,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(object.as_ref().unwrap().is_resizing());
        assert!(object.as_ref().unwrap().active_resize_keep_aspect());
        object
            .as_mut()
            .unwrap()
            .update_drag(e_pos.x + 80.0, e_pos.y, 1.0, (800.0, 800.0), true);
        let locked_preview = object.as_ref().unwrap().preview_bounds();
        assert!((locked_preview.width / locked_preview.height - orig_ratio).abs() < 1e-4);

        // 2. Releasing Shift mid-drag via modifier listener immediately unlocks vertical axis.
        assert!(object.as_mut().unwrap().set_resize_keep_aspect(false));
        let unlocked_preview = object.as_ref().unwrap().preview_bounds();
        assert!((unlocked_preview.height - orig.height).abs() < 1e-4);
        assert!((unlocked_preview.width - (orig.width + 80.0)).abs() < 1e-4);

        // 3. Pressing Shift again mid-drag re-locks aspect ratio cleanly.
        assert!(object.as_mut().unwrap().set_resize_keep_aspect(true));
        let relocked = object.as_ref().unwrap().preview_bounds();
        assert!((relocked.width / relocked.height - orig_ratio).abs() < 1e-4);
        object.as_mut().unwrap().cancel_drag();

        // 4. Shift-clicking another unselected shape's edge still performs additive multiselect!
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                350.0,
                55.0,
                1.0,
                shift,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: false
            }
        );
        assert_eq!(object.as_ref().unwrap().indices, vec![0, 1]);
        assert!(!object.as_ref().unwrap().is_dragging());

        // Plain click on SE of multi-select starts resize cleanly.
        let m_se = ResizeHandle::Se.position(object.as_ref().unwrap().bounds);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                m_se.x,
                m_se.y,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(object.as_ref().unwrap().is_resizing());
    }

    #[test]
    fn escape_shift_escape_and_cancel_abort_resize_without_mutating_history() {
        use super::{ResizeHandle, handle_select_down_at_zoom};

        let mut history = History::default();
        history.push(rect_shape(100.0, 100.0, false));
        let sizes = [(600.0, 600.0)];
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let rev = history.revision;

        // 1. Shift+Escape while holding Shift during resize cancels without mutating history.
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        let se = ResizeHandle::Se.position(object.as_ref().unwrap().bounds);
        handle_select_down_at_zoom(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            se.x,
            se.y,
            1.0,
            shift,
            false,
        );
        object
            .as_mut()
            .unwrap()
            .update_drag(se.x + 60.0, se.y + 40.0, 1.0, sizes[0], true);
        // Arrow/Delete blocked while resizing.
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut object,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                shift,
                idle_ctx()
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(object.is_none());
        assert_eq!(history.revision, rev);

        // 2. cancel_drag (tablet Cancel / right-click / blur) followed by finish commits nothing.
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        handle_select_down_at_zoom(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            se.x,
            se.y,
            1.0,
            plain,
            false,
        );
        object
            .as_mut()
            .unwrap()
            .update_drag(se.x + 50.0, se.y + 50.0, 1.0, sizes[0], false);
        object.as_mut().unwrap().cancel_drag();
        assert!(!finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.revision, rev);
        assert!(object.is_some());
    }

    #[test]
    fn text_locked_and_readonly_selections_are_explicitly_guarded_from_resize() {
        use super::{ResizeHandle, handle_select_down_at_zoom};

        let mut history = History::default();
        history.push(text_at(10, 0, 40.0, 40.0, false)); // 0: Text
        history.push(rect_shape(40.0, 120.0, false)); // 1: Rect
        history.push(rect_shape(200.0, 120.0, true)); // 2: Locked rect
        let plain = mods(false, false, false, false);
        let rev = history.revision;

        // 1. Single text box: supports_resize == false, corner click never starts resize.
        let mut text_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        assert!(!text_sel.as_ref().unwrap().supports_resize(&history.edits));
        let se_text = ResizeHandle::Se.position(text_sel.as_ref().unwrap().bounds);
        assert!(
            text_sel
                .as_ref()
                .unwrap()
                .hit_handle(&history.edits, 0, se_text.x, se_text.y, 1.0)
                .is_none()
        );
        handle_select_down_at_zoom(
            &mut text_sel,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            se_text.x,
            se_text.y,
            1.0,
            plain,
            false,
        );
        assert!(!text_sel.as_ref().unwrap().is_resizing());

        // 2. Mixed [Text, Rect] selection: supports_resize == false, cannot begin resize,
        //    text box stays untouched, yet move still works!
        let mut mixed = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]);
        assert!(!mixed.as_ref().unwrap().supports_resize(&history.edits));
        let se_mixed = ResizeHandle::Se.position(mixed.as_ref().unwrap().bounds);
        assert!(!mixed.as_mut().unwrap().begin_resize(
            &history.edits,
            ResizeHandle::Se,
            se_mixed.x,
            se_mixed.y,
            false
        ));
        // Move still works cleanly on mixed selection.
        mixed.as_mut().unwrap().begin_drag(60.0, 60.0);
        mixed
            .as_mut()
            .unwrap()
            .update_drag(80.0, 75.0, 1.0, (800.0, 800.0), false);
        assert!(finish_object_drag_state(&mut mixed, &mut history, false));
        assert!(matches!(
            history.edits[0],
            Edit::Text { id: 10, x, y, .. } if (x - 60.0).abs() < 1e-4 && (y - 55.0).abs() < 1e-4
        ));
        history.undo();
        assert_eq!(history.revision, rev + 2);

        // 3. Read-only mode blocks resize start and commit.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]);
        let se_rect = ResizeHandle::Se.position(rect_sel.as_ref().unwrap().bounds);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut rect_sel,
                &mut gesture,
                &history.edits,
                history.revision,
                true,
                0,
                se_rect.x,
                se_rect.y,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(rect_sel.is_none());

        // Even if a resize drag existed before toggling read-only, finish refuses to commit.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]);
        assert!(rect_sel.as_mut().unwrap().begin_resize(
            &history.edits,
            ResizeHandle::Se,
            se_rect.x,
            se_rect.y,
            false
        ));
        rect_sel.as_mut().unwrap().update_drag(
            se_rect.x + 40.0,
            se_rect.y + 40.0,
            1.0,
            (800.0, 800.0),
            false,
        );
        let rev_before_ro = history.revision;
        assert!(!finish_object_drag_state(&mut rect_sel, &mut history, true));
        assert_eq!(history.revision, rev_before_ro);

        // 4. Locked edit cannot be resized.
        let locked_sel = ObjectSelection {
            indices: vec![2],
            page: 0,
            revision: history.revision,
            bounds: PageRect {
                x: 200.0,
                y: 120.0,
                width: 40.0,
                height: 30.0,
            },
            rotation: 0.0,
            drag: None,
            sibling_boxes: None,
            smart_guides: None,
        };
        assert!(!locked_sel.supports_resize(&history.edits));
        assert!(!locked_sel.supports_rotate(&history.edits));
    }

    #[test]
    fn single_ink_and_shape_rotation_live_preview_shift_snap_and_post_rotation_ops() {
        use super::{handle_select_down_at_zoom, rotated_resize_handle_cursor};
        use crate::document::{ResizeHandle, SelectionHandle, rotate_handle_position};
        use crate::ink::rotate_point;
        use gpui::CursorStyle;

        let mut history = History::default();
        // Horizontal pressure pen stroke at y=200, x=120..240 (center = (180, 200)).
        let pressure_stroke = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Pressure),
            6.0,
            0x2563eb,
            0.95,
            true,
            PressureCurve::Soft,
            PressureStrength::Strong,
            SmoothingPreset::Medium,
            vec![
                StrokePoint {
                    x: 120.0,
                    y: 200.0,
                    pressure: 0.25,
                    tilt_x: Some(10.0),
                    tilt_y: Some(-4.0),
                    time_ms: 100.0,
                },
                StrokePoint {
                    x: 180.0,
                    y: 200.0,
                    pressure: 0.90,
                    tilt_x: Some(14.0),
                    tilt_y: Some(-2.0),
                    time_ms: 120.0,
                },
                StrokePoint {
                    x: 240.0,
                    y: 200.0,
                    pressure: 0.40,
                    tilt_x: None,
                    tilt_y: Some(2.0),
                    time_ms: 140.0,
                },
            ],
        );
        let orig_pts = pressure_stroke.points().to_vec();
        history.push(Edit::Ink(pressure_stroke));

        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        let sel_bounds = object.as_ref().unwrap().bounds;
        let center = sel_bounds.center();
        let rot_handle = rotate_handle_position(sel_bounds, 1.0, 0.0);

        // 1. Grab rotation handle -> captures tablet & starts rotate drag without mutating history.
        let rev_before = history.revision;
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                rot_handle.x,
                rot_handle.y,
                1.0,
                mods(false, false, false, false),
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(object.as_ref().unwrap().is_rotating());
        assert_eq!(history.revision, rev_before);

        // 2. Drag 82° CW (free) -> live preview updates without touching history.
        let drag_ang = -std::f32::consts::FRAC_PI_2 + 82.0_f32.to_radians();
        let drag_pt = Vec2::new(
            center.x + drag_ang.cos() * 60.0,
            center.y + drag_ang.sin() * 60.0,
        );
        object
            .as_mut()
            .unwrap()
            .update_drag(drag_pt.x, drag_pt.y, 1.0, (800.0, 800.0), false);
        assert_eq!(history.revision, rev_before);
        let (pv, d_free) = object.as_ref().unwrap().active_rotation_preview().unwrap();
        assert!(pv.dist(center) < 1e-4);
        assert!((d_free.to_degrees() - 82.0).abs() < 0.2);

        // 3. Toggle Shift mid-drag -> snaps 82° to 75° (nearest 15°), then 90° on drag to 88°.
        assert!(object.as_mut().unwrap().set_drag_shift_modifier(true));
        assert!(object.as_ref().unwrap().active_rotate_snap_15());
        let (_, d_snap75) = object.as_ref().unwrap().active_rotation_preview().unwrap();
        assert!((d_snap75.to_degrees() - 75.0).abs() < 0.1);

        let drag_88 = -std::f32::consts::FRAC_PI_2 + 88.0_f32.to_radians();
        let drag_pt_88 = Vec2::new(
            center.x + drag_88.cos() * 60.0,
            center.y + drag_88.sin() * 60.0,
        );
        object
            .as_mut()
            .unwrap()
            .update_drag(drag_pt_88.x, drag_pt_88.y, 1.0, (800.0, 800.0), true);
        let (_, d_snap90) = object.as_ref().unwrap().active_rotation_preview().unwrap();
        assert!((d_snap90.to_degrees() - 90.0).abs() < 0.1);

        // 4. Release commits single undo step and preserves exact pressure/tilt/timestamps.
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.revision, rev_before + 1);
        let Edit::Ink(rot_s) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((rot_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
        assert_eq!(rot_s.points(), orig_pts.as_slice());
        assert!((object.as_ref().unwrap().rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);

        // 5. Post-rotation hit testing: rotated vertical body hits at (180, 150), misses old horizontal (130, 200).
        assert_eq!(
            ObjectSelection::hit_index(&history.edits, 0, 180.0, 150.0),
            Some(0)
        );
        assert_eq!(
            ObjectSelection::hit_index(&history.edits, 0, 130.0, 200.0),
            None
        );
        assert!(
            object
                .as_ref()
                .unwrap()
                .hit_body(&history.edits, 0, 180.0, 150.0)
        );
        assert!(
            !object
                .as_ref()
                .unwrap()
                .hit_body(&history.edits, 0, 130.0, 200.0)
        );

        // 6. Post-rotation rotated handles: rotate handle is now on the right, SE handle rotated 90° CW.
        let sel = object.as_ref().unwrap();
        let rot_h_after = rotate_handle_position(sel.bounds, 1.0, sel.rotation);
        assert_eq!(
            sel.hit_selection_handle(&history.edits, 0, rot_h_after.x, rot_h_after.y, 1.0),
            Some(SelectionHandle::Rotate)
        );
        let se_rot = rotate_point(
            ResizeHandle::Se.position(sel.bounds),
            sel.bounds.center(),
            sel.rotation,
        );
        assert_eq!(
            sel.hit_selection_handle(&history.edits, 0, se_rot.x, se_rot.y, 1.0),
            Some(SelectionHandle::Resize(ResizeHandle::Se))
        );
        assert_eq!(
            rotated_resize_handle_cursor(ResizeHandle::N, std::f32::consts::FRAC_PI_2),
            CursorStyle::ResizeLeftRight
        );

        // 7. Post-rotation resize preserves rotation and scales length in local frame.
        let orig_w = sel.bounds.width;
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                se_rot.x,
                se_rot.y,
                1.0,
                mods(false, false, false, false),
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        // Drag +20pt in world +Y == +20pt in local +X when rotated +90° CW.
        object
            .as_mut()
            .unwrap()
            .update_drag(se_rot.x, se_rot.y + 20.0, 1.0, (800.0, 800.0), false);
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        let Edit::Ink(resized_s) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((resized_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
        assert!(resized_s.bounding_box().width > orig_w + 15.0);

        // 8. Post-rotation move preserves rotation and shifts center cleanly.
        let c_before_move = resized_s.bounding_box().center();
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                c_before_move.x,
                c_before_move.y,
                1.0,
                mods(false, false, false, false),
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        object.as_mut().unwrap().update_drag(
            c_before_move.x + 25.0,
            c_before_move.y - 15.0,
            1.0,
            (800.0, 800.0),
            false,
        );
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        let Edit::Ink(moved_s) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((moved_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
        assert!((moved_s.bounding_box().center().x - (c_before_move.x + 25.0)).abs() < 1e-2);
        assert!((moved_s.bounding_box().center().y - (c_before_move.y - 15.0)).abs() < 1e-2);

        // 9. Undo 3 steps (move, resize, rotate) restores exact original unrotated stroke.
        history.undo();
        history.undo();
        history.undo();
        let Edit::Ink(undone_s) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert_eq!(undone_s.rotation, 0.0);
        assert_eq!(undone_s.points(), orig_pts.as_slice());
        history.redo();
        let Edit::Ink(redone_s) = &history.edits[0] else {
            panic!("expected ink");
        };
        assert!((redone_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
    }

    #[test]
    fn multi_select_rotation_orbits_center_pivot_and_single_step_group_undo_redo() {
        use super::handle_select_down_at_zoom;
        use crate::document::rotate_handle_position;
        use crate::ink::{HighlighterBlendMode, HighlighterTip, rotate_point};

        let mut history = History::default();
        // 0: Pressure Pen, 1: Highlighter, 2: Rectangle, 3: Ellipse, 4: Line, 5: Arrow, 6: Polygon.
        let pen = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Pressure),
            4.0,
            0x2563eb,
            1.0,
            true,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint {
                    x: 80.0,
                    y: 120.0,
                    pressure: 0.3,
                    tilt_x: Some(5.0),
                    tilt_y: None,
                    time_ms: 10.0,
                },
                StrokePoint {
                    x: 140.0,
                    y: 120.0,
                    pressure: 0.85,
                    tilt_x: Some(8.0),
                    tilt_y: None,
                    time_ms: 20.0,
                },
            ],
        );
        let hl = Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Round,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: false,
            },
            14.0,
            0xfacc15,
            0.4,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(160.0, 120.0, 0.5),
                StrokePoint::new(220.0, 120.0, 0.5),
            ],
        );
        history.push(Edit::Ink(pen));
        history.push(Edit::Ink(hl));
        history.push(rect_shape(80.0, 180.0, false));
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Ellipse {
                cx: 200.0,
                cy: 200.0,
                rx: 25.0,
                ry: 15.0,
            },
            color: 0x16a34a,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(90.0, 240.0),
                p1: Vec2::new(150.0, 240.0),
            },
            color: 0x0ea5e9,
            width: 2.5,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Arrow {
                p0: Vec2::new(160.0, 240.0),
                p1: Vec2::new(220.0, 240.0),
            },
            color: 0x7c3aed,
            width: 2.5,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(130.0, 150.0),
                    Vec2::new(170.0, 150.0),
                    Vec2::new(150.0, 130.0),
                ],
            },
            color: 0xea580c,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));

        let all_indices = [0, 1, 2, 3, 4, 5, 6];
        let orig_centers: Vec<Vec2> = all_indices
            .iter()
            .map(|&i| match &history.edits[i] {
                Edit::Ink(s) => s.bounding_box().center(),
                Edit::Shape(s) => s.bounding_box().center(),
                Edit::Text { .. } => unreachable!(),
            })
            .collect();
        let mut object =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, all_indices);
        let mut gesture = None;
        let group_bounds = object.as_ref().unwrap().bounds;
        let pivot = group_bounds.center();
        let rot_h = rotate_handle_position(group_bounds, 1.0, 0.0);

        let rev_before = history.revision;
        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                rot_h.x,
                rot_h.y,
                1.0,
                mods(false, false, true, false),
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );

        // Rotate 90° CW with Shift snap around group center pivot.
        let target = Vec2::new(pivot.x + 80.0, pivot.y);
        object
            .as_mut()
            .unwrap()
            .update_drag(target.x, target.y, 1.0, (800.0, 800.0), true);

        // Live preview shows 90° group rotation & orbited per-item boxes before commit.
        assert!(
            (object.as_ref().unwrap().preview_rotation() - std::f32::consts::FRAC_PI_2).abs()
                < 1e-4
        );
        assert_eq!(
            object
                .as_ref()
                .unwrap()
                .preview_item_boxes(&history.edits)
                .len(),
            7
        );
        assert_eq!(history.revision, rev_before);

        // Commit as ONE atomic undo step.
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.revision, rev_before + 1);
        for (&idx, &orig_c) in all_indices.iter().zip(orig_centers.iter()) {
            let expected_c = rotate_point(orig_c, pivot, std::f32::consts::FRAC_PI_2);
            match &history.edits[idx] {
                Edit::Ink(s) => {
                    assert!((s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
                    assert!(s.bounding_box().center().dist(expected_c) < 1e-2);
                    if idx == 0 {
                        assert_eq!(s.points()[0].pressure, 0.3);
                        assert_eq!(s.points()[1].pressure, 0.85);
                        assert_eq!(s.points()[0].tilt_x, Some(5.0));
                    }
                }
                Edit::Shape(s) => {
                    assert!((s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
                    assert!(s.bounding_box().center().dist(expected_c) < 1e-2);
                }
                Edit::Text { .. } => unreachable!(),
            }
        }

        // Single undo reverts all 7 items; single redo reapplies all 7 items.
        history.undo();
        for (&idx, &orig_c) in all_indices.iter().zip(orig_centers.iter()) {
            match &history.edits[idx] {
                Edit::Ink(s) => {
                    assert_eq!(s.rotation, 0.0);
                    assert!(s.bounding_box().center().dist(orig_c) < 1e-2);
                }
                Edit::Shape(s) => {
                    assert_eq!(s.rotation, 0.0);
                    assert!(s.bounding_box().center().dist(orig_c) < 1e-2);
                }
                Edit::Text { .. } => unreachable!(),
            }
        }
        history.redo();
        for &idx in &all_indices {
            let rot = match &history.edits[idx] {
                Edit::Ink(s) => s.rotation,
                Edit::Shape(s) => s.rotation,
                Edit::Text { .. } => unreachable!(),
            };
            assert!((rot - std::f32::consts::FRAC_PI_2).abs() < 1e-4);
        }
    }

    #[test]
    fn rotation_guards_cancel_escape_readonly_locked_text_and_zero_delta() {
        use super::handle_select_down_at_zoom;
        use crate::document::rotate_handle_position;

        let mut history = History::default();
        history.push(rect_shape(100.0, 100.0, false)); // 0: unlocked rect
        history.push(text_at(10, 0, 100.0, 200.0, false)); // 1: unlocked text
        history.push(rect_shape(250.0, 100.0, true)); // 2: locked rect
        let sizes = [(800.0, 800.0)];

        // 1. Single Text selection disables rotation.
        let text_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]).unwrap();
        assert!(!text_sel.supports_rotate(&history.edits));
        let text_rot_h = rotate_handle_position(text_sel.bounds, 1.0, 0.0);
        assert!(
            text_sel
                .hit_selection_handle(&history.edits, 0, text_rot_h.x, text_rot_h.y, 1.0)
                .is_none()
        );

        // 2. Mixed selection (Rect + Text) disables rotation while preserving move.
        let mut mixed = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]);
        assert!(!mixed.as_ref().unwrap().supports_rotate(&history.edits));
        let mixed_rot_h = rotate_handle_position(mixed.as_ref().unwrap().bounds, 1.0, 0.0);
        assert!(
            mixed
                .as_ref()
                .unwrap()
                .hit_selection_handle(&history.edits, 0, mixed_rot_h.x, mixed_rot_h.y, 1.0)
                .is_none()
        );
        assert!(!mixed.as_mut().unwrap().begin_rotate(
            &history.edits,
            mixed_rot_h.x,
            mixed_rot_h.y,
            false
        ));

        // 3. Escape & Shift+Escape cancel active rotation; Arrow & Delete are ignored during rotation.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        let rb = rect_sel.as_ref().unwrap().bounds;
        let rh = rotate_handle_position(rb, 1.0, 0.0);
        let rev0 = history.revision;
        assert_eq!(
            handle_select_down_at_zoom(
                &mut rect_sel,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                rh.x,
                rh.y,
                1.0,
                mods(false, false, false, false),
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        rect_sel.as_mut().unwrap().update_drag(
            rb.center().x + 60.0,
            rb.center().y,
            1.0,
            sizes[0],
            false,
        );
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "right",
                mods(false, false, false, false),
                idle_ctx(),
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                mods(false, false, false, false),
                idle_ctx(),
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                mods(false, false, true, false),
                idle_ctx(),
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert_eq!(history.revision, rev0);

        // 4. Blur / tablet Cancel (`cancel_drag`) rolls back live preview without mutating history.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        assert!(
            rect_sel
                .as_mut()
                .unwrap()
                .begin_rotate(&history.edits, rh.x, rh.y, false)
        );
        rect_sel.as_mut().unwrap().update_drag(
            rb.center().x + 60.0,
            rb.center().y,
            1.0,
            sizes[0],
            false,
        );
        assert!(
            rect_sel
                .as_ref()
                .unwrap()
                .active_rotation_preview()
                .is_some()
        );
        rect_sel.as_mut().unwrap().cancel_drag();
        assert!(!rect_sel.as_ref().unwrap().is_rotating());
        assert!(!finish_object_drag_state(
            &mut rect_sel,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev0);

        // 5. Sub-threshold click / zero delta is a strict no-op.
        assert!(
            rect_sel
                .as_mut()
                .unwrap()
                .begin_rotate(&history.edits, rh.x, rh.y, false)
        );
        rect_sel
            .as_mut()
            .unwrap()
            .update_drag(rh.x + 0.5, rh.y, 1.0, sizes[0], false);
        assert!(!finish_object_drag_state(
            &mut rect_sel,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev0);

        // 6. Read-only blocks rotation start and commit.
        assert_eq!(
            handle_select_down_at_zoom(
                &mut rect_sel,
                &mut gesture,
                &history.edits,
                history.revision,
                true,
                0,
                rh.x,
                rh.y,
                1.0,
                mods(false, false, false, false),
                false,
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(rect_sel.is_none());

        let mut ro_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        assert!(
            ro_sel
                .as_mut()
                .unwrap()
                .begin_rotate(&history.edits, rh.x, rh.y, false)
        );
        ro_sel.as_mut().unwrap().update_drag(
            rb.center().x + 60.0,
            rb.center().y,
            1.0,
            sizes[0],
            false,
        );
        assert!(!finish_object_drag_state(&mut ro_sel, &mut history, true));
        assert_eq!(history.revision, rev0);
    }

    #[test]
    fn single_shape_endpoint_and_vertex_editing_live_preview_shift_toggle_and_single_undo() {
        use super::handle_select_down_at_zoom;
        use crate::document::{EndpointHandle, edit_endpoints, edit_vertices};

        let mut history = History::default();
        // 0: Line
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(20.0, 30.0),
                p1: Vec2::new(120.0, 80.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        // 1: Rectangle (middle Z-order)
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 160.0,
                    y: 40.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            color: 0x4f46e5,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        // 2: Triangle Polygon
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(40.0, 160.0),
                    Vec2::new(140.0, 170.0),
                    Vec2::new(90.0, 250.0),
                ],
            },
            color: 0x059669,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));

        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let sizes = (800.0, 800.0);

        // --- A. Line endpoint drag (live preview + Shift toggle + single undo/redo) ---
        let mut object = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        let rev0 = history.revision;
        let steps0 = history.timeline().len();

        assert_eq!(
            handle_select_down_at_zoom(
                &mut object,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                120.0,
                80.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert_eq!(
            object.as_ref().unwrap().active_endpoint_handle(),
            Some(EndpointHandle::End)
        );
        // Drag freely to (200, 30): live preview updates without mutating history.
        object
            .as_mut()
            .unwrap()
            .update_drag(200.0, 30.0, 1.0, sizes, false);
        assert_eq!(history.revision, rev0);
        let live_free = object
            .as_ref()
            .unwrap()
            .active_vertex_or_endpoint_preview(&history.edits)
            .expect("live endpoint preview");
        assert_eq!(
            edit_endpoints(&live_free).unwrap(),
            [Vec2::new(20.0, 30.0), Vec2::new(200.0, 30.0)]
        );
        // Toggle Shift mid-drag -> constrains endpoint along original ray!
        assert!(object.as_mut().unwrap().set_drag_shift_modifier(true));
        assert!(object.as_ref().unwrap().active_vertex_constrain());
        let live_shift = object
            .as_ref()
            .unwrap()
            .active_vertex_or_endpoint_preview(&history.edits)
            .expect("constrained endpoint preview");
        let [ls0, ls1] = edit_endpoints(&live_shift).unwrap();
        assert!(ls0.dist(Vec2::new(20.0, 30.0)) < 1e-4);
        assert!((ls1.y - 30.0).abs() > 10.0); // stays on diagonal ray, not horizontal y=30
        // Release Shift -> back to free endpoint (200, 30) with zero drift, commit as ONE command.
        assert!(object.as_mut().unwrap().set_drag_shift_modifier(false));
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert_eq!(history.timeline().len(), steps0 + 1);
        assert_eq!(
            edit_endpoints(&history.edits[0]).unwrap(),
            [Vec2::new(20.0, 30.0), Vec2::new(200.0, 30.0)]
        );
        // Single undo restores original line; single redo restores moved endpoint.
        history.undo();
        assert_eq!(
            edit_endpoints(&history.edits[0]).unwrap(),
            [Vec2::new(20.0, 30.0), Vec2::new(120.0, 80.0)]
        );
        history.redo();
        assert_eq!(
            edit_endpoints(&history.edits[0]).unwrap(),
            [Vec2::new(20.0, 30.0), Vec2::new(200.0, 30.0)]
        );

        // --- B. Rectangle corner drag: free converts to Polygon vs Shift preserves Rectangle ---
        let mut rect_obj = ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]);
        let rev_rect = history.revision;
        let steps_rect = history.timeline().len();
        // Grab NE corner (260, 40) = vertex 1.
        assert_eq!(
            handle_select_down_at_zoom(
                &mut rect_obj,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                260.0,
                40.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert_eq!(rect_obj.as_ref().unwrap().active_vertex_index(), Some(1));
        rect_obj
            .as_mut()
            .unwrap()
            .update_drag(290.0, 20.0, 1.0, sizes, false);
        assert_eq!(history.revision, rev_rect);
        // Live preview without Shift is a 4-vertex Polygon.
        let free_preview = rect_obj
            .as_ref()
            .unwrap()
            .active_vertex_or_endpoint_preview(&history.edits)
            .unwrap();
        assert!(matches!(
            free_preview,
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Polygon { ref points },
                ..
            }) if points.len() == 4 && points[1] == Vec2::new(290.0, 20.0)
        ));
        // Holding Shift mid-drag switches live preview back to right-angled Rectangle!
        assert!(rect_obj.as_mut().unwrap().set_drag_shift_modifier(true));
        let shift_preview = rect_obj
            .as_ref()
            .unwrap()
            .active_vertex_or_endpoint_preview(&history.edits)
            .unwrap();
        assert!(matches!(
            shift_preview,
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Rectangle { .. },
                ..
            })
        ));
        // Releasing Shift and committing converts Rectangle -> 4-vertex Polygon in ONE undo step.
        assert!(rect_obj.as_mut().unwrap().set_drag_shift_modifier(false));
        assert!(finish_object_drag_state(&mut rect_obj, &mut history, false));
        assert_eq!(history.timeline().len(), steps_rect + 1);
        assert!(matches!(
            history.edits[1],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Polygon { ref points },
                ..
            }) if points.len() == 4 && points[1] == Vec2::new(290.0, 20.0)
        ));
        // Single undo restores the original Rectangle at exact Z-order index 1!
        history.undo();
        assert!(matches!(
            history.edits[1],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Rectangle { box_rect },
                ..
            }) if box_rect.x == 160.0 && box_rect.width == 100.0
        ));
        // Now Shift+drag SE corner (260, 100) commits as Rectangle preserving right angles!
        let mut rect_shift =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut rect_shift,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                260.0,
                100.0,
                1.0,
                shift,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        rect_shift
            .as_mut()
            .unwrap()
            .update_drag(360.0, 160.0, 1.0, sizes, true);
        assert!(finish_object_drag_state(
            &mut rect_shift,
            &mut history,
            false
        ));
        assert!(matches!(
            history.edits[1],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Rectangle { box_rect },
                ..
            }) if (box_rect.width - 200.0).abs() < 1e-3 && (box_rect.height - 120.0).abs() < 1e-3
        ));

        // --- C. Polygon single-vertex edit + precise contour body hit testing ---
        let mut poly_obj = ObjectSelection::from_indices(&history.edits, history.revision, 0, [2]);
        // Empty corner of triangle's bbox (42, 248) is NOT inside body -> starts marquee & clears sel.
        assert!(
            !poly_obj
                .as_ref()
                .unwrap()
                .hit_body_at_zoom(&history.edits, 0, 42.0, 248.0, 1.0)
        );
        assert!(
            poly_obj
                .as_ref()
                .unwrap()
                .hit_body_at_zoom(&history.edits, 0, 90.0, 195.0, 1.0)
        );
        // Drag vertex 2 (90, 250) -> (110, 280) and commit as ONE command.
        assert_eq!(
            handle_select_down_at_zoom(
                &mut poly_obj,
                &mut gesture,
                &history.edits,
                history.revision,
                false,
                0,
                90.0,
                250.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        poly_obj
            .as_mut()
            .unwrap()
            .update_drag(110.0, 280.0, 1.0, sizes, false);
        assert!(finish_object_drag_state(&mut poly_obj, &mut history, false));
        assert_eq!(
            edit_vertices(&history.edits[2]).unwrap()[2],
            Vec2::new(110.0, 280.0)
        );
        history.undo();
        assert_eq!(
            edit_vertices(&history.edits[2]).unwrap()[2],
            Vec2::new(90.0, 250.0)
        );
    }

    #[test]
    fn vertex_and_endpoint_editing_guards_escape_blur_tablet_readonly_locked_and_subthreshold() {
        use super::handle_select_down_at_zoom;

        let mut history = History::default();
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 80.0,
                    y: 80.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            color: 0x4f46e5,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(220.0, 80.0),
                p1: Vec2::new(320.0, 140.0),
            },
            color: 0xdc2626,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: true, // locked
            rotation: 0.0,
        }));
        let sizes = [(800.0, 800.0)];
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let rev0 = history.revision;

        // 1. Sub-threshold tap on a rectangle corner (<2px) MUST NOT convert rect to polygon.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        let mut gesture = None;
        handle_select_down_at_zoom(
            &mut rect_sel,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            80.0,
            80.0,
            1.0,
            plain,
            false,
        );
        rect_sel
            .as_mut()
            .unwrap()
            .update_drag(81.0, 80.5, 1.0, sizes[0], false);
        assert!(
            rect_sel
                .as_ref()
                .unwrap()
                .active_vertex_or_endpoint_preview(&history.edits)
                .is_none()
        );
        assert!(!finish_object_drag_state(
            &mut rect_sel,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev0);
        assert!(matches!(
            history.edits[0],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Rectangle { .. },
                ..
            })
        ));

        // 2. Shift+Escape cancels active vertex drag without mutating history; Delete/Arrows blocked.
        handle_select_down_at_zoom(
            &mut rect_sel,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            80.0,
            80.0,
            1.0,
            shift,
            false,
        );
        rect_sel
            .as_mut()
            .unwrap()
            .update_drag(40.0, 40.0, 1.0, sizes[0], true);
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "delete",
                plain,
                idle_ctx(),
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "left",
                plain,
                idle_ctx(),
            ),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut rect_sel,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                shift,
                idle_ctx(),
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(rect_sel.is_none());
        assert_eq!(history.revision, rev0);

        // 3. Blur / tablet Cancel (`cancel_drag`) discards preview without mutating history.
        let mut rect_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        handle_select_down_at_zoom(
            &mut rect_sel,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            180.0,
            140.0,
            1.0,
            plain,
            false,
        );
        rect_sel
            .as_mut()
            .unwrap()
            .update_drag(210.0, 170.0, 1.0, sizes[0], false);
        assert!(
            rect_sel
                .as_ref()
                .unwrap()
                .active_vertex_or_endpoint_preview(&history.edits)
                .is_some()
        );
        rect_sel.as_mut().unwrap().cancel_drag();
        assert!(!rect_sel.as_ref().unwrap().is_editing_vertex_or_endpoint());
        assert!(!finish_object_drag_state(
            &mut rect_sel,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev0);

        // 4. Read-only mode blocks vertex drag start and commit.
        let mut ro_sel = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        assert_eq!(
            handle_select_down_at_zoom(
                &mut ro_sel,
                &mut gesture,
                &history.edits,
                history.revision,
                true,
                0,
                80.0,
                80.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(ro_sel.is_none());

        let mut ro_commit = ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        assert!(
            ro_commit
                .as_mut()
                .unwrap()
                .begin_vertex(&history.edits, 0, 80.0, 80.0, false)
        );
        ro_commit
            .as_mut()
            .unwrap()
            .update_drag(50.0, 50.0, 1.0, sizes[0], false);
        assert!(!finish_object_drag_state(
            &mut ro_commit,
            &mut history,
            true
        ));
        assert_eq!(history.revision, rev0);

        // 5. Locked line cannot be selected or endpoint-edited.
        assert!(ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]).is_none());
    }

    #[test]
    fn rect_corner_lock_toggle_preserves_right_angles_rotation_undo_cancel_and_loupe_lifecycle() {
        use super::handle_select_down_with_rect_lock;
        use crate::document::edit_vertices;
        use crate::ink::rotate_point;

        let mut history = History::default();
        let rot = 0.5_f32;
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 80.0,
                    y: 90.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            color: 0x4f46e5,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: rot,
        }));
        history.push(rect_shape(300.0, 90.0, false));
        let sizes = [(600.0, 800.0)];
        let plain = mods(false, false, false, false);

        // Single unlocked rectangle enables the floating corner-lock eligibility; multi-select hides it.
        let single_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]).unwrap();
        assert!(single_sel.is_single_unlocked_rectangle(&history.edits));
        assert!(
            single_sel
                .active_handle_loupe_target(&history.edits)
                .is_none()
        );
        let multi_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]).unwrap();
        assert!(!multi_sel.is_single_unlocked_rectangle(&history.edits));

        // 1. Corner drag with rect_corner_lock = true and NO Shift keeps Rectangle + 90° + rotation.
        let orig_verts = edit_vertices(&history.edits[0]).unwrap();
        let center = Vec2::new(130.0, 120.0);
        let target_world = rotate_point(Vec2::new(220.0, 170.0), center, rot);

        let mut object = Some(single_sel);
        let mut gesture = None;
        handle_select_down_with_rect_lock(
            &mut object,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            orig_verts[2].x,
            orig_verts[2].y,
            1.0,
            plain,
            false,
            true, // rect_corner_lock = ON
        );
        // Loupe target is immediately active on corner handle press!
        let down_loupe = object
            .as_ref()
            .unwrap()
            .active_handle_loupe_target(&history.edits)
            .expect("loupe active on vertex press");
        assert!(down_loupe.dist(orig_verts[2]) < 1e-3);

        // Drag without Shift: live preview stays Rectangle & loupe follows dragged corner.
        object
            .as_mut()
            .unwrap()
            .update_drag(target_world.x, target_world.y, 1.0, sizes[0], false);
        let live_loupe = object
            .as_ref()
            .unwrap()
            .active_handle_loupe_target(&history.edits)
            .expect("loupe active during drag");
        assert!(live_loupe.dist(target_world) < 1e-2);

        // Mid-drag Shift toggles proportional scaling, releasing Shift returns to 90° independent rect.
        assert!(object.as_mut().unwrap().set_drag_shift_modifier(true));
        let shift_preview = object
            .as_ref()
            .unwrap()
            .active_vertex_or_endpoint_preview(&history.edits)
            .unwrap();
        let Edit::Shape(sp) = shift_preview else {
            panic!("expected shape");
        };
        let FittedShape::Rectangle { box_rect: sp_b } = sp.shape else {
            panic!("Shift preview must stay Rectangle");
        };
        assert!(((sp_b.width / sp_b.height) - (100.0 / 60.0)).abs() < 1e-3);
        assert!(object.as_mut().unwrap().set_drag_shift_modifier(false));

        // Release commits one atomic undo step preserving Rectangle, rotation, and opposite corner pin.
        assert!(finish_object_drag_state(&mut object, &mut history, false));
        assert!(
            object
                .as_ref()
                .unwrap()
                .active_handle_loupe_target(&history.edits)
                .is_none(),
            "loupe must disappear on release"
        );
        assert!(
            object
                .as_ref()
                .unwrap()
                .is_single_unlocked_rectangle(&history.edits)
        );
        let Edit::Shape(committed) = &history.edits[0] else {
            panic!("expected shape");
        };
        assert!((committed.rotation - rot).abs() < 1e-5);
        let FittedShape::Rectangle { box_rect: cb } = committed.shape else {
            panic!("locked rect corner drag must commit FittedShape::Rectangle");
        };
        assert!((cb.width - 140.0).abs() < 1e-2);
        assert!((cb.height - 80.0).abs() < 1e-2);
        let new_verts = edit_vertices(&history.edits[0]).unwrap();
        assert!(new_verts[0].dist(orig_verts[0]) < 1e-2);

        // Single Undo restores exact original rectangle!
        history.undo();
        let Edit::Shape(undone) = &history.edits[0] else {
            panic!("expected shape");
        };
        let FittedShape::Rectangle { box_rect: ub } = undone.shape else {
            panic!("expected Rectangle after undo");
        };
        assert!((ub.width - 100.0).abs() < 1e-4 && (ub.height - 60.0).abs() < 1e-4);

        // 2. Escape cancel mid-drag with lock ON leaves history untouched & clears loupe.
        let rev_before_cancel = history.revision;
        let mut cancel_obj =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]);
        handle_select_down_with_rect_lock(
            &mut cancel_obj,
            &mut gesture,
            &history.edits,
            history.revision,
            false,
            0,
            orig_verts[2].x,
            orig_verts[2].y,
            1.0,
            plain,
            false,
            true,
        );
        cancel_obj.as_mut().unwrap().update_drag(
            target_world.x,
            target_world.y,
            1.0,
            sizes[0],
            false,
        );
        assert!(
            cancel_obj
                .as_ref()
                .unwrap()
                .active_handle_loupe_target(&history.edits)
                .is_some()
        );
        assert_eq!(
            apply_object_key(
                &mut cancel_obj,
                &mut gesture,
                &mut history,
                &sizes,
                "escape",
                plain,
                idle_ctx(),
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(cancel_obj.is_none());
        assert_eq!(history.revision, rev_before_cancel);

        // 3. Move & Rotate drags never activate the handle loupe; multi-select Resize DOES activate it.
        let mut move_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]).unwrap();
        move_sel.begin_drag(130.0, 120.0);
        assert!(
            move_sel
                .active_handle_loupe_target(&history.edits)
                .is_none()
        );
        move_sel.cancel_drag();
        assert!(move_sel.begin_rotate(&history.edits, 130.0, 60.0, false));
        assert!(
            move_sel
                .active_handle_loupe_target(&history.edits)
                .is_none()
        );

        let mut multi_resize =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]).unwrap();
        let se_orig = crate::document::ResizeHandle::Se.position(multi_resize.bounds);
        assert!(multi_resize.begin_resize(
            &history.edits,
            crate::document::ResizeHandle::Se,
            se_orig.x,
            se_orig.y,
            false,
        ));
        let multi_loupe = multi_resize
            .active_handle_loupe_target(&history.edits)
            .expect("multi-select resize should activate loupe");
        assert!(multi_loupe.dist(se_orig) < 1e-3);
        multi_resize.cancel_drag();
        assert!(
            multi_resize
                .active_handle_loupe_target(&history.edits)
                .is_none()
        );
    }

    #[test]
    fn make_quad_polygon_rect_converts_preserves_geometry_selection_undo_redo_and_guards_edge_cases()
     {
        use super::convert_selected_quad_polygon_to_rect;

        let mut history = History::default();
        // Index 0: neighbor before (verifies Z-order preservation).
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 10.0,
                    y: 10.0,
                    width: 40.0,
                    height: 30.0,
                },
            },
            color: 0x2563eb,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        // Index 1: target rotated skewed 4-vertex polygon.
        let orig_quad = ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(80.0, 90.0),
                    Vec2::new(230.0, 105.0),
                    Vec2::new(210.0, 190.0),
                    Vec2::new(95.0, 175.0),
                ],
            },
            color: 0xd97706,
            width: 3.0,
            opacity: 0.85,
            style: Default::default(),
            locked: false,
            rotation: 0.35,
        };
        history.push(Edit::Shape(orig_quad.clone()));
        // Index 2: neighbor after (verifies Z-order preservation).
        history.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(300.0, 40.0),
                    Vec2::new(360.0, 40.0),
                    Vec2::new(330.0, 90.0),
                ],
            },
            color: 0x059669,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        // Index 3: locked 4-vertex polygon.
        history.push(Edit::Shape(ShapeStroke {
            locked: true,
            ..orig_quad.clone()
        }));
        // Index 4: degenerate zero-height 4-vertex polygon.
        history.push(Edit::Shape(ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(50.0, 220.0),
                    Vec2::new(90.0, 220.0),
                    Vec2::new(140.0, 220.0),
                    Vec2::new(180.0, 220.0),
                ],
            },
            ..orig_quad.clone()
        }));

        // Visibility predicate checks.
        let quad_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [1]).unwrap();
        assert!(quad_sel.is_single_unlocked_quad_polygon(&history.edits));
        assert!(!quad_sel.is_single_unlocked_rectangle(&history.edits));

        let rect_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0]).unwrap();
        assert!(!rect_sel.is_single_unlocked_quad_polygon(&history.edits));

        let tri_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [2]).unwrap();
        assert!(!tri_sel.is_single_unlocked_quad_polygon(&history.edits));

        let multi_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [0, 1]).unwrap();
        assert!(!multi_sel.is_single_unlocked_quad_polygon(&history.edits));

        let degen_sel =
            ObjectSelection::from_indices(&history.edits, history.revision, 0, [4]).unwrap();
        assert!(!degen_sel.is_single_unlocked_quad_polygon(&history.edits));

        // Guard checks (all strict no-ops leaving history revision untouched).
        let rev_before_guards = history.revision;
        let none_gesture: Option<SelectGesture> = None;

        // 1. Read-only guard.
        let mut ro_obj = Some(quad_sel.clone());
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut ro_obj,
            &none_gesture,
            &mut history,
            true
        ));
        assert_eq!(history.revision, rev_before_guards);

        // 2. Stale selection revision guard.
        let mut stale = quad_sel.clone();
        stale.revision = history.revision.wrapping_sub(1);
        let mut stale_obj = Some(stale);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut stale_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        // 3. Locked quad guard (synthetic selection pointing at locked index 3).
        let mut locked_sel = quad_sel.clone();
        locked_sel.indices = vec![3];
        assert!(!locked_sel.is_single_unlocked_quad_polygon(&history.edits));
        let mut locked_obj = Some(locked_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut locked_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        // 4. Degenerate quad guard.
        let mut degen_obj = Some(degen_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut degen_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        // 5. Dragging selection & active select gesture guards.
        let mut dragging_sel = quad_sel.clone();
        dragging_sel.begin_drag(120.0, 120.0);
        let mut dragging_obj = Some(dragging_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut dragging_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        let mut vertex_sel = quad_sel.clone();
        assert!(vertex_sel.begin_vertex(&history.edits, 0, 80.0, 90.0, false));
        let mut vertex_obj = Some(vertex_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut vertex_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        let active_gesture = Some(SelectGesture::Marquee {
            page: 0,
            start: Vec2::new(10.0, 10.0),
            current: Vec2::new(40.0, 40.0),
            additive: false,
        });
        let mut gesture_obj = Some(quad_sel.clone());
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut gesture_obj,
            &active_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        // 6. Multi-selection & 3-vertex polygon guards.
        let mut multi_obj = Some(multi_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut multi_obj,
            &none_gesture,
            &mut history,
            false
        ));
        let mut tri_obj = Some(tri_sel);
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut tri_obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards);

        // Happy path: convert single unlocked 4-vertex polygon to clean 90° rectangle.
        let mut obj = Some(quad_sel);
        assert!(convert_selected_quad_polygon_to_rect(
            &mut obj,
            &none_gesture,
            &mut history,
            false
        ));
        assert_eq!(history.revision, rev_before_guards + 1);

        // Selection is maintained at index 1 and now represents a single unlocked rectangle.
        let after_sel = obj.as_ref().expect("selection maintained");
        assert_eq!(after_sel.indices, vec![1]);
        assert_eq!(after_sel.revision, history.revision);
        assert!((after_sel.rotation - 0.35).abs() < 1e-6);
        assert!(after_sel.is_single_unlocked_rectangle(&history.edits));
        assert!(!after_sel.is_single_unlocked_quad_polygon(&history.edits));

        // Verify converted rectangle geometry, rotation, style, and Z-order.
        let Edit::Shape(ref converted) = history.edits[1] else {
            panic!("expected shape at index 1");
        };
        assert_eq!(converted.page, orig_quad.page);
        assert_eq!(converted.color, orig_quad.color);
        assert!((converted.width - orig_quad.width).abs() < 1e-6);
        assert!((converted.opacity - orig_quad.opacity).abs() < 1e-6);
        assert!(!converted.locked);
        assert!((converted.rotation - orig_quad.rotation).abs() < 1e-6);
        let FittedShape::Rectangle { box_rect } = converted.shape else {
            panic!("expected FittedShape::Rectangle after conversion");
        };
        assert!((box_rect.x - 80.0).abs() < 1e-5);
        assert!((box_rect.y - 90.0).abs() < 1e-5);
        assert!((box_rect.width - 150.0).abs() < 1e-5);
        assert!((box_rect.height - 100.0).abs() < 1e-5);

        // Neighbors at 0 and 2 remain untouched (Z-order preserved).
        assert!(matches!(
            history.edits[0],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Rectangle { .. },
                color: 0x2563eb,
                ..
            })
        ));
        assert!(matches!(
            history.edits[2],
            Edit::Shape(ShapeStroke {
                shape: FittedShape::Polygon { ref points },
                color: 0x059669,
                ..
            }) if points.len() == 3
        ));

        // Single-step Undo restores exact original 4-vertex polygon.
        history.undo();
        let Edit::Shape(ref undone) = history.edits[1] else {
            panic!("expected shape after undo");
        };
        assert_eq!(undone, &orig_quad);

        // Single-step Redo restores exact converted 90° rectangle.
        history.redo();
        let Edit::Shape(ref redone) = history.edits[1] else {
            panic!("expected shape after redo");
        };
        assert!(matches!(
            redone.shape,
            FittedShape::Rectangle { box_rect: rb } if rb == box_rect
        ));
        assert!((redone.rotation - 0.35).abs() < 1e-6);
    }

    #[test]
    fn context_right_click_selects_hit_preserves_group_and_guards_locked_readonly_stale() {
        use super::{RightClickHitOutcome, handle_context_right_click};

        let mut h = History::default();
        h.push(rect_shape(20.0, 20.0, false)); // idx 0: x 20..60, y 20..50
        h.push(rect_shape(100.0, 20.0, false)); // idx 1: x 100..140, y 20..50
        h.push(rect_shape(200.0, 20.0, false)); // idx 2: x 200..240, y 20..50
        h.push(rect_shape(300.0, 20.0, true)); // idx 3: locked x 300..340, y 20..50

        let mut obj: Option<ObjectSelection> = None;

        // 1. Right-click unselected annotation selects it.
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 35.0, 35.0, 1.0),
            RightClickHitOutcome::Selection { selected_count: 1 }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![0]);

        // 2. Establish multi-selection [0, 1], then right-click member 1 -> group preserved.
        obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]);
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 115.0, 35.0, 1.0),
            RightClickHitOutcome::Selection { selected_count: 2 }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![0, 1]);

        // 3. Right-click inside the multi-selection bounding box gap (x=80, y=35) -> group preserved.
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 80.0, 35.0, 1.0),
            RightClickHitOutcome::Selection { selected_count: 2 }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![0, 1]);

        // 4. Right-click an unrelated unselected annotation (idx 2) -> switches selection to [2].
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 215.0, 35.0, 1.0),
            RightClickHitOutcome::Selection { selected_count: 1 }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![2]);

        // 5. Right-click a locked annotation (idx 3) -> never selects locked edit (EmptyArea).
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 315.0, 35.0, 1.0),
            RightClickHitOutcome::EmptyArea
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![2]);

        // 6. Stale selection revision is cleared before hit resolution.
        obj.as_mut().unwrap().revision = h.revision + 99;
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 450.0, 450.0, 1.0),
            RightClickHitOutcome::EmptyArea
        );
        assert!(obj.is_none());

        // 7. Read-only mode always ignores right-click and clears selection.
        obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, true, 0, 35.0, 35.0, 1.0),
            RightClickHitOutcome::Ignore
        );
        assert!(obj.is_none());
    }

    #[test]
    fn reorder_z_order_maintains_selection_identity_updates_hit_order_and_respects_layers() {
        use super::{
            ZOrderPosition, delete_selected_annotations_state, reorder_selected_annotations_state,
        };
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let make_rect_color = |color: u32| -> Edit {
            Edit::Shape(ShapeStroke {
                page: 0,
                shape: FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 40.0,
                        y: 40.0,
                        width: 80.0,
                        height: 60.0,
                    },
                },
                color,
                width: 2.0,
                opacity: 1.0,
                style: Default::default(),
                locked: false,
                rotation: 0.0,
            })
        };
        let make_hl = |color: u32| -> Edit {
            Edit::Ink(Stroke::from_parts(
                0,
                StrokeKind::Highlighter {
                    tip: HighlighterTip::Chisel,
                    blend_mode: HighlighterBlendMode::Multiply,
                    straight_line: false,
                },
                20.0,
                color,
                0.35,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                vec![
                    StrokePoint::new(40.0, 70.0, 0.5),
                    StrokePoint::new(120.0, 70.0, 0.5),
                ],
            ))
        };

        let mut h = History::default();
        h.push(make_hl(0xfacc15)); // idx 0: yellow highlighter
        h.push(make_rect_color(0xef4444)); // idx 1: red rect
        h.push(make_rect_color(0x2563eb)); // idx 2: blue rect (topmost on shape layer)
        h.push(make_hl(0x22c55e)); // idx 3: green highlighter

        // Initially, overlapping hit at (80, 70) hits topmost non-highlighter: idx 2 (blue rect).
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 80.0, 70.0), Some(2));

        // Select red rect (idx 1) and Bring to front.
        let mut obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [1]);
        let none_gesture: Option<SelectGesture> = None;
        assert!(reorder_selected_annotations_state(
            &mut obj,
            &none_gesture,
            &mut h,
            false,
            ZOrderPosition::Front
        ));
        // Selection identity follows red rect to its new index (3) with updated revision!
        let sel_after = obj.as_ref().expect("selection preserved");
        assert_eq!(sel_after.indices, vec![3]);
        assert_eq!(sel_after.revision, h.revision);
        assert_eq!(h.edits[3].accent_color(), 0xef4444);
        // Hit-testing at overlap now hits red rect (idx 3) first!
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 80.0, 70.0), Some(3));

        // Now bring yellow highlighter (idx 0) to front of array:
        // dedicated highlighter layer STILL stays beneath pen/shape layer in hit-testing!
        obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        assert!(reorder_selected_annotations_state(
            &mut obj,
            &none_gesture,
            &mut h,
            false,
            ZOrderPosition::Front
        ));
        assert_eq!(obj.as_ref().unwrap().indices, vec![3]);
        assert_eq!(h.edits[3].accent_color(), 0xfacc15);
        // Red rect (now idx 2) STILL wins hit-test over yellow highlighter (idx 3)!
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 80.0, 70.0), Some(2));
        // Among highlighters alone (after removing shapes), yellow highlighter is now above green.
        let hl_only: Vec<Edit> = h
            .edits
            .iter()
            .filter(|e| e.is_highlighter())
            .cloned()
            .collect();
        assert_eq!(hl_only.len(), 2);
        assert_eq!(hl_only[0].accent_color(), 0x22c55e);
        assert_eq!(hl_only[1].accent_color(), 0xfacc15);
        assert_eq!(ObjectSelection::hit_index(&hl_only, 0, 80.0, 70.0), Some(1));

        // Guards: read-only, active drag, active gesture, stale revision all reject reorder & delete.
        let rev = h.revision;
        assert!(!reorder_selected_annotations_state(
            &mut obj,
            &none_gesture,
            &mut h,
            true,
            ZOrderPosition::Back
        ));
        obj.as_mut().unwrap().begin_drag(80.0, 70.0);
        assert!(!reorder_selected_annotations_state(
            &mut obj,
            &none_gesture,
            &mut h,
            false,
            ZOrderPosition::Back
        ));
        assert!(
            delete_selected_annotations_state(
                &mut obj,
                &none_gesture,
                &mut h,
                &[(600.0, 800.0)],
                false
            )
            .is_none()
        );
        obj.as_mut().unwrap().cancel_drag();
        assert_eq!(h.revision, rev);

        // Stale revision clears selection and returns false/None.
        obj.as_mut().unwrap().revision = rev + 5;
        assert!(!reorder_selected_annotations_state(
            &mut obj,
            &none_gesture,
            &mut h,
            false,
            ZOrderPosition::Back
        ));
        assert!(obj.is_none());

        // Atomic delete via helper works and clears selection.
        obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [1, 2]);
        assert_eq!(
            delete_selected_annotations_state(
                &mut obj,
                &none_gesture,
                &mut h,
                &[(600.0, 800.0)],
                false
            ),
            Some(2)
        );
        assert!(obj.is_none());
        assert_eq!(h.edits.len(), 2);
    }

    #[test]
    fn multi_align_and_distribute_commit_single_undo_preserve_selection_order_ids_and_reject_noops()
    {
        use super::{MultiAlignAction, align_selected_annotations_state};

        let mut h = History::default();
        // idx 0: Text id=10 at (200, 180) -> width=320, height=38 (x 200..520, y 180..218)
        h.push(text_at(10, 0, 200.0, 180.0, false));
        // idx 1: Rect at (20, 20), w=40, h=30 (width=2 -> bbox padded by 1 -> x 19..61, y 19..51)
        h.push(rect_shape(20.0, 20.0, false));
        // idx 2: Rect at (90, 90), w=40, h=30 (bbox x 89..131, y 89..121)
        h.push(rect_shape(90.0, 90.0, false));

        let none_gesture = None;
        let b2_orig = crate::document::unlocked_bounds(&h.edits[2]).unwrap();
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1, 2]);
        let rev0 = h.revision;

        // 1. DistributeX commits in ONE undoable history step, preserving selection, Z-order & Text ID.
        assert!(align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeX,
        ));
        assert_eq!(h.revision, rev0 + 1);
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1, 2]);
        assert_eq!(sel.as_ref().unwrap().revision, h.revision);
        assert_eq!(h.edits[0].text_id(), Some(10));

        // Verify equal gaps after DistributeX (sorted by x: idx 1, idx 2, idx 0).
        let b1 = crate::document::unlocked_bounds(&h.edits[1]).unwrap();
        let b2 = crate::document::unlocked_bounds(&h.edits[2]).unwrap();
        let b0 = crate::document::unlocked_bounds(&h.edits[0]).unwrap();
        let gap1 = b2.x - (b1.x + b1.width);
        let gap2 = b0.x - (b2.x + b2.width);
        assert!(
            (gap1 - gap2).abs() < 0.05,
            "expected equal horizontal gaps: {gap1} vs {gap2}"
        );

        // 2. Repeating DistributeX when already equally distributed is a strict no-op.
        let rev_dist = h.revision;
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeX,
        ));
        assert_eq!(h.revision, rev_dist);

        // 3. Single undo reverts the entire distribution atomically.
        h.undo();
        let b2_undone = crate::document::unlocked_bounds(&h.edits[2]).unwrap();
        assert!((b2_undone.x - b2_orig.x).abs() < 1e-3);
        assert!((b2_undone.y - b2_orig.y).abs() < 1e-3);

        // 4. Align Left on 2 items (idx 1 & idx 2) works, while DistributeX on 2 items is rejected.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [1, 2]);
        let rev_two = h.revision;
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeX,
        ));
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeY,
        ));
        assert_eq!(h.revision, rev_two);

        assert!(align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Left,
        ));
        let b1_left = crate::document::unlocked_bounds(&h.edits[1]).unwrap();
        let b2_left = crate::document::unlocked_bounds(&h.edits[2]).unwrap();
        assert!((b1_left.x - b2_left.x).abs() < 1e-3);

        // 5. Read-only, active drag, and stale revision guards.
        let rev_after_left = h.revision;
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            true,
            MultiAlignAction::Top,
        ));
        sel.as_mut().unwrap().begin_drag(25.0, 25.0);
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Top,
        ));
        sel.as_mut().unwrap().cancel_drag();
        sel.as_mut().unwrap().revision = rev_after_left + 10;
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Top,
        ));
        assert!(sel.is_none());
        assert_eq!(h.revision, rev_after_left);
    }

    #[test]
    fn lock_unlock_protects_items_allows_reliable_unlock_after_deselection_and_enforces_guards() {
        use super::{
            MultiAlignAction, ZOrderPosition, align_selected_annotations_state,
            convert_selected_quad_polygon_to_rect, delete_selected_annotations_state,
            reorder_selected_annotations_state, select_locked_annotation_state,
            toggle_annotation_lock_at_state, toggle_selected_lock_state,
        };
        use crate::ink::EraserMode;

        let mut h = History::default();
        h.push(rect_shape(20.0, 20.0, false)); // idx 0
        h.push(text_at(42, 0, 120.0, 40.0, false)); // idx 1
        let sizes = [(600.0, 800.0)];
        let none_gesture = None;
        let plain = mods(false, false, false, false);

        // 1. Select both and Lock in ONE atomic undoable history step; selection & IDs preserved.
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]);
        let rev_before_lock = h.revision;
        assert_eq!(
            toggle_selected_lock_state(&mut sel, &none_gesture, &mut h, false),
            Some(true)
        );
        assert_eq!(h.revision, rev_before_lock + 1);
        assert!(h.edits[0].is_locked());
        assert!(h.edits[1].is_locked());
        assert_eq!(h.edits[1].text_id(), Some(42));
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1]);
        assert!(sel.as_ref().unwrap().all_locked(&h.edits));

        // 2. While locked and selected: protected from resize/rotate/move/nudge/delete/reorder/align/erase.
        let locked_rev = h.revision;
        assert!(!sel.as_ref().unwrap().supports_resize(&h.edits));
        assert!(!sel.as_ref().unwrap().supports_rotate(&h.edits));
        assert!(!sel.as_ref().unwrap().hit_body(&h.edits, 0, 30.0, 30.0));
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Left,
        ));
        assert!(!reorder_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            ZOrderPosition::Front,
        ));
        assert!(
            delete_selected_annotations_state(&mut sel, &none_gesture, &mut h, &sizes, false)
                .is_none()
        );
        assert!(!convert_selected_quad_polygon_to_rect(
            &mut sel,
            &none_gesture,
            &mut h,
            false
        ));
        let mut g = None;
        assert_eq!(
            apply_object_key(&mut sel, &mut g, &mut h, &sizes, "right", plain, idle_ctx()),
            ObjectKeyOutcome::Ignored
        );
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut g,
                &mut h,
                &sizes,
                "delete",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Ignored
        );
        // Eraser sweep over locked rect & text box is immune.
        assert!(!h.apply_live_erase(
            0,
            &[Vec2::new(30.0, 30.0), Vec2::new(140.0, 50.0)],
            20.0,
            EraserMode::Object,
        ));
        h.commit_live_erase();
        assert_eq!(h.revision, locked_rev);
        assert_eq!(h.edits.len(), 2);

        // 3. Escape cleanly deselects locked selection without mutating history.
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut g,
                &mut h,
                &sizes,
                "escape",
                plain,
                idle_ctx()
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: false
            }
        );
        assert!(sel.is_none());
        assert_eq!(h.revision, locked_rev);

        // 4. After deselection: normal canvas click/marquee cannot drag or select locked items.
        assert!(ObjectSelection::hit(&h.edits, h.revision, 0, 30.0, 30.0).is_none());

        // 5. Reliable UI Unlock Path A (canvas Lock badge): selects locked item -> floating Unlock unlocks it.
        // Guarded against stale revision and read-only.
        assert!(!select_locked_annotation_state(
            &mut sel, &mut g, &h.edits, h.revision, true, 0, h.revision,
        ));
        assert!(!select_locked_annotation_state(
            &mut sel,
            &mut g,
            &h.edits,
            h.revision,
            false,
            0,
            h.revision + 7,
        ));
        assert!(select_locked_annotation_state(
            &mut sel, &mut g, &h.edits, h.revision, false, 0, h.revision,
        ));
        assert_eq!(sel.as_ref().unwrap().indices, vec![0]);
        assert!(!sel.as_ref().unwrap().is_dragging());
        assert_eq!(
            toggle_selected_lock_state(&mut sel, &none_gesture, &mut h, false),
            Some(false)
        );
        assert!(!h.edits[0].is_locked());
        assert!(h.edits[1].is_locked()); // idx 1 still locked
        assert!(sel.as_ref().unwrap().supports_resize(&h.edits));

        // 6. Reliable UI Unlock Path B (Sidebar Annotations lock button): unlocks idx 1 directly
        // with read-only & stale revision guards, while keeping active selection coherent.
        let rev_mid = h.revision;
        assert!(
            toggle_annotation_lock_at_state(&mut sel, &none_gesture, &mut h, true, 1, rev_mid)
                .is_none()
        );
        assert!(
            toggle_annotation_lock_at_state(&mut sel, &none_gesture, &mut h, false, 1, rev_mid + 3)
                .is_none()
        );
        assert_eq!(
            toggle_annotation_lock_at_state(&mut sel, &none_gesture, &mut h, false, 1, rev_mid),
            Some(false)
        );
        assert!(!h.edits[1].is_locked());
        assert_eq!(h.edits[1].text_id(), Some(42));
        assert_eq!(sel.as_ref().unwrap().revision, h.revision);

        // Single undo re-locks idx 1 cleanly.
        h.undo();
        assert!(h.edits[1].is_locked());
    }

    #[test]
    fn dedicated_lasso_tool_selects_additively_transforms_selected_and_respects_read_only() {
        use super::{
            ResizeHandle, finish_object_drag_state, finish_select_gesture_state,
            handle_lasso_down_with_rect_lock,
        };

        let mut h = History::default();
        h.push(rect_shape(20.0, 20.0, false)); // idx 0: [20..100, 20..80]
        h.push(rect_shape(180.0, 200.0, false)); // idx 1: [180..260, 200..260]
        h.push(rect_shape(180.0, 20.0, true)); // idx 2: [180..260, 20..80] (locked)
        let sizes = [(600.0, 800.0)];
        let plain = mods(false, false, false, false);
        let shift = mods(false, false, true, false);
        let ctrl = mods(true, false, false, false);

        let mut sel: Option<ObjectSelection> = None;
        let mut gesture: Option<SelectGesture> = None;

        // 1. Plain Lasso loop around idx 0 and idx 2 (locked): selects only unlocked idx 0.
        assert_eq!(
            handle_lasso_down_with_rect_lock(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                10.0,
                10.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true,
            }
        );
        assert!(matches!(
            gesture,
            Some(SelectGesture::Lasso {
                additive: false,
                ..
            })
        ));
        for &(x, y) in &[(275.0, 10.0), (275.0, 95.0), (10.0, 95.0)] {
            gesture.as_mut().unwrap().update(x, y);
        }
        finish_select_gesture_state(&mut sel, &mut gesture, &h.edits, h.revision, false);
        assert!(gesture.is_none());
        assert_eq!(sel.as_ref().unwrap().indices, vec![0]);

        // 2. Additive Lasso (Shift) around idx 1 unions idx 0 + idx 1.
        assert_eq!(
            handle_lasso_down_with_rect_lock(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                170.0,
                190.0,
                1.0,
                shift,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true,
            }
        );
        assert!(matches!(
            gesture,
            Some(SelectGesture::Lasso { additive: true, .. })
        ));
        // Existing selection is retained while drawing the additive lasso.
        assert_eq!(sel.as_ref().unwrap().indices, vec![0]);
        for &(x, y) in &[(275.0, 190.0), (275.0, 275.0), (170.0, 275.0)] {
            gesture.as_mut().unwrap().update(x, y);
        }
        finish_select_gesture_state(&mut sel, &mut gesture, &h.edits, h.revision, false);
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1]);

        // 3. Additive Lasso (Ctrl) on empty space keeps existing selection intact.
        handle_lasso_down_with_rect_lock(
            &mut sel,
            &mut gesture,
            &h.edits,
            h.revision,
            false,
            0,
            480.0,
            480.0,
            1.0,
            ctrl,
            false,
        );
        for &(x, y) in &[(520.0, 480.0), (520.0, 520.0), (480.0, 520.0)] {
            gesture.as_mut().unwrap().update(x, y);
        }
        finish_select_gesture_state(&mut sel, &mut gesture, &h.edits, h.revision, false);
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1]);

        // 4. Plain press on the active selection's body in Lasso mode starts a move transform
        //    (NOT a new lasso), and commits atomically on release.
        let before_bounds = sel.as_ref().unwrap().bounds;
        assert_eq!(
            handle_lasso_down_with_rect_lock(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                60.0,
                50.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true,
            }
        );
        assert!(gesture.is_none());
        assert!(sel.as_ref().unwrap().is_moving());
        sel.as_mut().unwrap().update(80.0, 70.0, 1.0, sizes[0]);
        assert!(finish_object_drag_state(&mut sel, &mut h, false));
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1]);
        assert!((sel.as_ref().unwrap().bounds.x - (before_bounds.x + 20.0)).abs() < 1e-3);
        assert!((sel.as_ref().unwrap().bounds.y - (before_bounds.y + 20.0)).abs() < 1e-3);

        // 5. Additive press starting inside the selected body starts an additive lasso (not a move).
        handle_lasso_down_with_rect_lock(
            &mut sel,
            &mut gesture,
            &h.edits,
            h.revision,
            false,
            0,
            60.0,
            60.0,
            1.0,
            shift,
            false,
        );
        assert!(matches!(
            gesture,
            Some(SelectGesture::Lasso { additive: true, .. })
        ));
        assert!(!sel.as_ref().unwrap().is_dragging());
        // Escape cancels mid-drag lasso in Tool::Lasso without dropping existing selection.
        let lasso_ctx = ObjectKeyContext {
            tool: Tool::Lasso,
            ..idle_ctx()
        };
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut h,
                &sizes,
                "escape",
                plain,
                lasso_ctx
            ),
            ObjectKeyOutcome::Deselected {
                canceled_drag: true
            }
        );
        assert!(gesture.is_none());
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1]);

        // 6. Plain press on a resize handle in Lasso mode starts a resize transform (not a lasso).
        let se = ResizeHandle::Se.position(sel.as_ref().unwrap().bounds);
        handle_lasso_down_with_rect_lock(
            &mut sel,
            &mut gesture,
            &h.edits,
            h.revision,
            false,
            0,
            se.x,
            se.y,
            1.0,
            plain,
            false,
        );
        assert!(gesture.is_none());
        assert!(sel.as_ref().unwrap().is_resizing());
        sel.as_mut().unwrap().cancel_drag();

        // 7. Keyboard nudge & Delete work while in Tool::Lasso.
        let before_x = sel.as_ref().unwrap().bounds.x;
        assert_eq!(
            apply_object_key(
                &mut sel,
                &mut gesture,
                &mut h,
                &sizes,
                "right",
                plain,
                lasso_ctx
            ),
            ObjectKeyOutcome::Mutated
        );
        assert!((sel.as_ref().unwrap().bounds.x - (before_x + 1.0)).abs() < 1e-3);

        // 8. Plain empty Lasso clears selection.
        handle_lasso_down_with_rect_lock(
            &mut sel,
            &mut gesture,
            &h.edits,
            h.revision,
            false,
            0,
            480.0,
            480.0,
            1.0,
            plain,
            false,
        );
        assert!(sel.is_none());
        finish_select_gesture_state(&mut sel, &mut gesture, &h.edits, h.revision, false);
        assert!(sel.is_none());

        // 9. Read-only guard: never starts lasso, never captures tablet, clears stale selection.
        sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        assert_eq!(
            handle_lasso_down_with_rect_lock(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                true,
                0,
                60.0,
                60.0,
                1.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: false,
            }
        );
        assert!(sel.is_none());
        assert!(gesture.is_none());
    }

    #[test]
    fn text_only_selection_ignores_annotations_handles_and_alt_lasso_and_retains_regular_select() {
        use super::handle_select_down_mode;

        let mut h = History::default();
        h.push(rect_shape(20.0, 20.0, false)); // idx 0: [20..100, 20..80]
        h.push(text_at(7, 0, 120.0, 40.0, false)); // idx 1
        let plain = mods(false, false, false, false);
        let alt = mods(false, true, false, false);
        let shift = mods(false, false, true, false);

        // Pre-select idx 0, then switch to Text Select (text_only_selection = true).
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let mut gesture = None;

        // 1. Clicking directly on an unlocked annotation, its body, or its handle in Text Select
        //    clears object selection and starts PDF text selection instead.
        assert_eq!(
            handle_select_down_mode(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                true,
                0,
                60.0,
                50.0,
                1.0,
                plain,
                true,
                false,
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(sel.is_none());
        assert!(gesture.is_none());

        // 2. Clicking on a TextBox annotation or Alt+drag or Shift+drag in Text Select
        //    still ignores annotations and never starts a lasso or marquee.
        for m in [plain, alt, shift] {
            assert_eq!(
                handle_select_down_mode(
                    &mut sel,
                    &mut gesture,
                    &h.edits,
                    h.revision,
                    false,
                    true,
                    0,
                    140.0,
                    55.0,
                    1.0,
                    m,
                    true,
                    false,
                ),
                SelectDownOutcome::StartPdfText
            );
            assert!(sel.is_none());
            assert!(gesture.is_none());
        }

        for read_only in [false, true] {
            assert_eq!(
                handle_select_down_mode(
                    &mut sel,
                    &mut gesture,
                    &h.edits,
                    h.revision,
                    read_only,
                    true,
                    0,
                    310.,
                    410.,
                    1.,
                    plain,
                    false,
                    false,
                ),
                SelectDownOutcome::HandledObject {
                    capture_tablet: false
                }
            );
            assert!(sel.is_none() && gesture.is_none());
        }

        // 3. Read-only + Text Select works identically.
        assert_eq!(
            handle_select_down_mode(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                true,
                true,
                0,
                60.0,
                50.0,
                1.0,
                plain,
                true,
                false,
            ),
            SelectDownOutcome::StartPdfText
        );

        // 4. Regular Select (`text_only_selection = false`) STILL selects annotations on hit
        //    and STILL retains Alt+drag freehand lasso on empty space.
        assert_eq!(
            handle_select_down_mode(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                false,
                0,
                60.0,
                50.0,
                1.0,
                plain,
                true,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true,
            }
        );
        assert_eq!(sel.as_ref().unwrap().indices, vec![0]);

        sel = None;
        assert_eq!(
            handle_select_down_mode(
                &mut sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                false,
                0,
                350.0,
                350.0,
                1.0,
                alt,
                false,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true,
            }
        );
        assert!(matches!(gesture, Some(SelectGesture::Lasso { .. })));
    }

    #[test]
    fn selection_recolor_is_atomic_preserves_styles_rotation_pressure_and_respects_guards() {
        use super::{apply_color_to_selection_state, selection_color_summary};
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let mut h = History::default();
        // 0: Rotated pressure pen stroke
        let mut pen = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(PenMode::Pressure),
            4.5,
            0xef4444,
            0.75,
            true,
            PressureCurve::Firm,
            PressureStrength::Strong,
            SmoothingPreset::High,
            vec![
                crate::ink::StrokePoint::new(10.0, 20.0, 0.2),
                crate::ink::StrokePoint::new(50.0, 20.0, 0.9),
            ],
        );
        pen.rotation = 0.42;
        h.push(Edit::Ink(pen));

        // 1: Chisel multiply highlighter stroke
        let hl = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            24.0,
            0xfef08a,
            0.45,
            true,
            PressureCurve::Soft,
            PressureStrength::Balanced,
            SmoothingPreset::Medium,
            vec![
                crate::ink::StrokePoint::new(10.0, 60.0, 0.4),
                crate::ink::StrokePoint::new(90.0, 60.0, 0.8),
            ],
        );
        h.push(Edit::Ink(hl));

        // 2: Rotated rectangle shape
        h.push(Edit::Shape(crate::ink::ShapeStroke {
            page: 0,
            shape: crate::ink::FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 120.0,
                    y: 40.0,
                    width: 60.0,
                    height: 40.0,
                },
            },
            color: 0x3b82f6,
            width: 3.0,
            opacity: 0.85,
            style: Default::default(),
            locked: false,
            rotation: -0.35,
        }));

        // 3: Text box (not colorable)
        h.push(Edit::Text {
            card: None,
            id: 77,
            page: 0,
            x: 10.0,
            y: 120.0,
            locked: false,
            rotation: 0.0,
        });

        // 4: Locked pen stroke (must never be modified)
        let mut locked_pen = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(PenMode::Basic),
            2.0,
            0x111111,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Subtle,
            vec![
                crate::ink::StrokePoint::new(200.0, 200.0, 0.5),
                crate::ink::StrokePoint::new(240.0, 200.0, 0.5),
            ],
        );
        locked_pen.locked = true;
        h.push(Edit::Ink(locked_pen));

        // Text-only selection has no editable color summary
        let text_only =
            ObjectSelection::from_indices(&h.edits, h.revision, 0, [3]).expect("text sel");
        assert!(selection_color_summary(&text_only, &h.edits).is_none());

        // Locked-only selection has no editable color summary
        let locked_only =
            ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [4]).expect("locked sel");
        assert!(selection_color_summary(&locked_only, &h.edits).is_none());

        // Multi-selection containing pen + highlighter + shape + text + locked pen
        let mut sel = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2, 3, 4]);
        let summary =
            selection_color_summary(sel.as_ref().unwrap(), &h.edits).expect("colorable summary");
        assert_eq!(summary.primary_color, 0xef4444);
        assert_eq!(summary.editable_indices, vec![0, 1, 2]);
        assert!(!summary.all_highlighters);

        // Read-only guard is a strict no-op
        let rev_before = h.revision;
        assert!(!apply_color_to_selection_state(
            &mut sel, &None, &mut h, true, None, 0x10b981
        ));
        assert_eq!(h.revision, rev_before);

        // Apply color atomically across unlocked pen, highlighter, and shape
        assert!(apply_color_to_selection_state(
            &mut sel, &None, &mut h, false, None, 0x10b981
        ));
        assert_eq!(h.revision, rev_before + 1);
        assert_eq!(sel.as_ref().unwrap().revision, h.revision);

        // Verify all 3 unlocked colorable items updated AND preserved every other property
        if let Edit::Ink(s) = &h.edits[0] {
            assert_eq!(s.color(), 0x10b981);
            assert_eq!(s.kind, crate::ink::StrokeKind::Pen(PenMode::Pressure));
            assert!((s.width() - 4.5).abs() < 1e-6);
            assert!((s.opacity() - 0.75).abs() < 1e-6);
            assert!(s.has_pressure());
            assert_eq!(s.pressure_curve(), PressureCurve::Firm);
            assert_eq!(s.pressure_strength(), PressureStrength::Strong);
            assert_eq!(s.smoothing(), SmoothingPreset::High);
            assert!((s.rotation - 0.42).abs() < 1e-6);
            assert_eq!(s.points().len(), 2);
            assert!((s.points()[0].pressure - 0.2).abs() < 1e-6);
            assert!((s.points()[1].pressure - 0.9).abs() < 1e-6);
        } else {
            panic!("expected pen stroke at index 0");
        }
        if let Edit::Ink(s) = &h.edits[1] {
            assert_eq!(s.color(), 0x10b981);
            assert_eq!(
                s.kind,
                crate::ink::StrokeKind::Highlighter {
                    tip: HighlighterTip::Chisel,
                    blend_mode: HighlighterBlendMode::Multiply,
                    straight_line: true,
                }
            );
            assert!((s.width() - 24.0).abs() < 1e-6);
            assert!((s.opacity() - 0.45).abs() < 1e-6);
        } else {
            panic!("expected highlighter stroke at index 1");
        }
        if let Edit::Shape(sh) = &h.edits[2] {
            assert_eq!(sh.color, 0x10b981);
            assert!((sh.width - 3.0).abs() < 1e-6);
            assert!((sh.opacity - 0.85).abs() < 1e-6);
            assert!((sh.rotation - (-0.35)).abs() < 1e-6);
        } else {
            panic!("expected shape at index 2");
        }
        // Text box and locked stroke untouched
        assert!(matches!(h.edits[3], Edit::Text { id: 77, .. }));
        assert_eq!(h.edits[4].accent_color(), 0x111111);
        assert!(h.edits[4].is_locked());

        // Re-applying the same color is a strict no-op (no duplicate undo entry)
        let rev_after = h.revision;
        assert!(!apply_color_to_selection_state(
            &mut sel, &None, &mut h, false, None, 0x10b981
        ));
        assert_eq!(h.revision, rev_after);

        // ONE undo restores all 3 original colors atomically; ONE redo restores 0x10b981
        h.undo();
        assert_eq!(h.edits[0].accent_color(), 0xef4444);
        assert_eq!(h.edits[1].accent_color(), 0xfef08a);
        assert_eq!(h.edits[2].accent_color(), 0x3b82f6);
        assert_eq!(h.edits[4].accent_color(), 0x111111);

        h.redo();
        assert_eq!(h.edits[0].accent_color(), 0x10b981);
        assert_eq!(h.edits[1].accent_color(), 0x10b981);
        assert_eq!(h.edits[2].accent_color(), 0x10b981);
        assert_eq!(h.edits[4].accent_color(), 0x111111);
    }

    #[test]
    fn selection_width_and_opacity_live_preview_commits_atomically_and_cancels_cleanly() {
        use super::{
            apply_opacity_to_selection_state, apply_width_to_selection_state,
            commit_selection_style_preview_state, selection_style_summary,
            step_width_on_selection_state, update_selection_opacity_preview_state,
            update_selection_width_preview_state,
        };
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let mut h = History::default();
        // 0: Rotated pressure pen stroke
        let mut pen = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(PenMode::Pressure),
            4.0,
            0xef4444,
            0.80,
            true,
            PressureCurve::Firm,
            PressureStrength::Strong,
            SmoothingPreset::High,
            vec![
                crate::ink::StrokePoint::new(10.0, 20.0, 0.25),
                crate::ink::StrokePoint::new(70.0, 20.0, 0.92),
            ],
        );
        pen.rotation = 0.55;
        h.push(Edit::Ink(pen));

        // 1: Chisel multiply highlighter
        let hl = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            20.0,
            0xfef08a,
            0.35,
            true,
            PressureCurve::Soft,
            PressureStrength::Balanced,
            SmoothingPreset::Medium,
            vec![
                crate::ink::StrokePoint::new(10.0, 60.0, 0.4),
                crate::ink::StrokePoint::new(90.0, 60.0, 0.8),
            ],
        );
        h.push(Edit::Ink(hl));

        // 2: Rotated rectangle shape
        h.push(Edit::Shape(crate::ink::ShapeStroke {
            page: 0,
            shape: crate::ink::FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 120.0,
                    y: 40.0,
                    width: 60.0,
                    height: 40.0,
                },
            },
            color: 0x3b82f6,
            width: 3.0,
            opacity: 0.90,
            style: Default::default(),
            locked: false,
            rotation: -0.30,
        }));

        // 3: Text box (must stay untouched)
        h.push(Edit::Text {
            card: None,
            id: 88,
            page: 0,
            x: 10.0,
            y: 120.0,
            locked: false,
            rotation: 0.0,
        });

        // 4: Locked pen stroke (must stay untouched)
        let mut locked_pen = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(PenMode::Basic),
            2.0,
            0x111111,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Subtle,
            vec![
                crate::ink::StrokePoint::new(200.0, 200.0, 0.5),
                crate::ink::StrokePoint::new(240.0, 200.0, 0.5),
            ],
        );
        locked_pen.locked = true;
        h.push(Edit::Ink(locked_pen));

        let mut sel = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2, 3, 4]);
        let summary =
            selection_style_summary(sel.as_ref().unwrap(), &h.edits).expect("style summary");
        assert_eq!(summary.primary_color, 0xef4444);
        assert!((summary.primary_width - 4.0).abs() < 1e-6);
        assert!((summary.primary_opacity - 0.80).abs() < 1e-6);
        assert!(summary.has_shape);
        assert!(!summary.all_highlighters);
        assert_eq!(summary.editable_indices, vec![0, 1, 2]);

        // 1. Live width drag preview: multiple drags never mutate history and reuse cached outlines on same step.
        let mut preview = None;
        let rev0 = h.revision;
        assert!(update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            8.0
        ));
        assert_eq!(h.revision, rev0);
        let p = preview.as_ref().expect("width preview");
        assert_eq!(p.width, Some(8.0));
        assert!(p.outline_for(0).is_some());
        assert!(p.outline_for(1).is_some());
        assert!(p.outline_for(2).is_none()); // Shape paints directly without ink outline cache
        // Identical quantized step is a no-op (avoids redundant outline rebuilds).
        assert!(!update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            8.05
        ));
        // Next step updates preview, still zero history changes.
        assert!(update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            12.5
        ));
        assert_eq!(h.revision, rev0);
        assert_eq!(preview.as_ref().unwrap().width, Some(12.5));

        // Cancel preview leaves history completely untouched.
        preview = None;
        assert_eq!(h.revision, rev0);
        assert!((h.edits[0].stroke_width().unwrap() - 4.0).abs() < 1e-6);

        // 2. Complete width drag gesture commits in ONE atomic undo step & preserves all attributes.
        assert!(update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            10.5
        ));
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut sel,
            &None,
            &mut h,
            1,
            false
        ));
        assert!(preview.is_none());
        assert_eq!(h.revision, rev0 + 1);
        assert_eq!(sel.as_ref().unwrap().revision, h.revision);
        if let Edit::Ink(s) = &h.edits[0] {
            assert!((s.width() - 10.5).abs() < 1e-6);
            assert_eq!(s.color(), 0xef4444);
            assert!((s.opacity() - 0.80).abs() < 1e-6);
            assert_eq!(s.kind, crate::ink::StrokeKind::Pen(PenMode::Pressure));
            assert!(s.has_pressure());
            assert_eq!(s.pressure_curve(), PressureCurve::Firm);
            assert_eq!(s.pressure_strength(), PressureStrength::Strong);
            assert_eq!(s.smoothing(), SmoothingPreset::High);
            assert!((s.rotation - 0.55).abs() < 1e-6);
            assert!((s.points()[0].pressure - 0.25).abs() < 1e-6);
            assert!((s.points()[1].pressure - 0.92).abs() < 1e-6);
        } else {
            panic!("expected pen at 0");
        }
        assert!((h.edits[1].stroke_width().unwrap() - 10.5).abs() < 1e-6);
        assert!((h.edits[2].stroke_width().unwrap() - 10.5).abs() < 1e-6);
        assert!(matches!(h.edits[3], Edit::Text { id: 88, .. }));
        assert!((h.edits[4].stroke_width().unwrap() - 2.0).abs() < 1e-6);
        assert!(h.edits[4].is_locked());

        // 3. Live opacity drag preview does zero outline rebuilds and commits in ONE atomic undo step.
        let rev1 = h.revision;
        assert!(update_selection_opacity_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            0.60
        ));
        assert!(preview.as_ref().unwrap().ink_outlines.is_empty());
        assert!(update_selection_opacity_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            0.45
        ));
        assert_eq!(h.revision, rev1);
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut sel,
            &None,
            &mut h,
            1,
            false
        ));
        assert_eq!(h.revision, rev1 + 1);
        assert!((h.edits[0].opacity().unwrap() - 0.45).abs() < 1e-4);
        assert!((h.edits[1].opacity().unwrap() - 0.45).abs() < 1e-4);
        assert!((h.edits[2].opacity().unwrap() - 0.45).abs() < 1e-4);
        assert!((h.edits[4].opacity().unwrap() - 1.0).abs() < 1e-4); // locked untouched

        // 4. Relative width stepper adjusts each unlocked item in ONE atomic undo step.
        let rev2 = h.revision;
        assert!(step_width_on_selection_state(
            &mut sel, &None, &mut h, false, 2.0
        ));
        assert_eq!(h.revision, rev2 + 1);
        assert!((h.edits[0].stroke_width().unwrap() - 12.5).abs() < 1e-4);
        assert!((h.edits[1].stroke_width().unwrap() - 12.5).abs() < 1e-4);
        assert!((h.edits[2].stroke_width().unwrap() - 12.5).abs() < 1e-4);
        assert!((h.edits[4].stroke_width().unwrap() - 2.0).abs() < 1e-4);

        // 5. Read-only & no-op guards produce zero history steps.
        let rev3 = h.revision;
        assert!(!apply_width_to_selection_state(
            &mut sel, &None, &mut h, true, None, 6.0
        ));
        assert!(!apply_opacity_to_selection_state(
            &mut sel, &None, &mut h, true, None, 0.9
        ));
        assert!(!step_width_on_selection_state(
            &mut sel, &None, &mut h, true, 1.0
        ));
        assert!(!apply_width_to_selection_state(
            &mut sel, &None, &mut h, false, None, 12.5
        ));
        assert!(!apply_opacity_to_selection_state(
            &mut sel, &None, &mut h, false, None, 0.45
        ));
        assert!(!update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            true,
            5.0
        ));
        assert_eq!(h.revision, rev3);

        // 6. Undo/redo restores each completed gesture in reverse order cleanly.
        h.undo(); // undo step_width (+2.0)
        assert!((h.edits[0].stroke_width().unwrap() - 10.5).abs() < 1e-4);
        h.undo(); // undo opacity (0.45)
        assert!((h.edits[0].opacity().unwrap() - 0.80).abs() < 1e-4);
        assert!((h.edits[1].opacity().unwrap() - 0.35).abs() < 1e-4);
        assert!((h.edits[2].opacity().unwrap() - 0.90).abs() < 1e-4);
        h.undo(); // undo width (10.5)
        assert!((h.edits[0].stroke_width().unwrap() - 4.0).abs() < 1e-4);
        assert!((h.edits[1].stroke_width().unwrap() - 20.0).abs() < 1e-4);
        assert!((h.edits[2].stroke_width().unwrap() - 3.0).abs() < 1e-4);
    }

    #[test]
    fn selection_numeric_range_preserves_width_up_to_120_and_opacity_down_to_1pct() {
        use super::{
            apply_opacity_to_selection_state, apply_width_to_selection_state,
            commit_selection_style_preview_state, selection_style_summary,
            step_width_on_selection_state, update_selection_opacity_preview_state,
            update_selection_width_preview_state,
        };
        use crate::app::clipboard::snapshot_selection;
        use crate::ink::{
            HighlighterBlendMode, HighlighterTip, clamp_highlighter_opacity,
            clamp_highlighter_width, clamp_pen_opacity, clamp_pen_width, color_with_opacity,
        };
        use crate::ui::{
            PROPERTIES_WIDTH_SLIDER_MAX, format_width_number, opacity_to_pct,
            parse_opacity_pct_input, parse_width_input,
        };

        // 1. New tool preset limits remain completely unchanged.
        assert_eq!(clamp_pen_width(120.0), 50.0);
        assert_eq!(clamp_pen_opacity(0.01), 0.05);
        assert_eq!(clamp_highlighter_width(120.0), 100.0);
        assert_eq!(clamp_highlighter_opacity(0.01), 0.10);
        assert_eq!(PROPERTIES_WIDTH_SLIDER_MAX, 60.0);

        let mut h = History::default();
        let pen = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(PenMode::Basic),
            3.0,
            0x2563eb,
            0.90,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Medium,
            vec![
                crate::ink::StrokePoint::new(20.0, 20.0, 0.5),
                crate::ink::StrokePoint::new(80.0, 20.0, 0.5),
            ],
        );
        let hl = crate::ink::Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Highlighter {
                tip: HighlighterTip::Round,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: false,
            },
            18.0,
            0xfef08a,
            0.35,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Subtle,
            vec![
                crate::ink::StrokePoint::new(20.0, 60.0, 0.5),
                crate::ink::StrokePoint::new(90.0, 60.0, 0.5),
            ],
        );
        let shape = crate::ink::ShapeStroke {
            page: 0,
            shape: crate::ink::FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 120.0,
                    y: 40.0,
                    width: 60.0,
                    height: 40.0,
                },
            },
            color: 0xef4444,
            width: 3.0,
            opacity: 0.85,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        };
        h.push(Edit::Ink(pen));
        h.push(Edit::Ink(hl));
        h.push(Edit::Shape(shape));

        let mut sel = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2]);
        let mut preview = None;

        // 2. Live preview preserves >60px width (up to 120px) and <5% opacity (down to 1%).
        assert!(update_selection_width_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            120.0,
        ));
        assert_eq!(preview.as_ref().unwrap().width, Some(120.0));
        assert!(preview.as_ref().unwrap().outline_for(0).is_some());
        assert!(update_selection_opacity_preview_state(
            &mut preview,
            &sel,
            &None,
            &h,
            1,
            false,
            0.01,
        ));
        assert!((preview.as_ref().unwrap().opacity.unwrap() - 0.01).abs() < 1e-6);

        // 3. Commit preserves 120px width & 1% opacity for pen, highlighter, and shape.
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut sel,
            &None,
            &mut h,
            1,
            false,
        ));
        for edit in h.edits.iter().take(3) {
            assert!((edit.stroke_width().unwrap() - 120.0).abs() < 1e-5);
            assert!((edit.opacity().unwrap() - 0.01).abs() < 1e-5);
        }

        // 4. Render alpha preserves 1% (0.01) for pen ink without clamping up to 0.05.
        let Edit::Ink(pen_committed) = &h.edits[0] else {
            panic!("expected pen");
        };
        assert!((pen_committed.resolve_paint_rgba(false).a - 0.01).abs() < 1e-4);
        assert!((color_with_opacity(0x2563eb, 0.02).a - 0.02).abs() < 1e-4);

        // 5. Reopen / summary formatting preserves 120px and 1%.
        let reopened = selection_style_summary(sel.as_ref().unwrap(), &h.edits).unwrap();
        assert_eq!(format_width_number(reopened.primary_width), "120");
        assert_eq!(opacity_to_pct(reopened.primary_opacity), 1);

        // 6. Clipboard snapshot + offset paste preserves 120px and 1% (through Stroke::from_parts).
        let clip = snapshot_selection(&h.edits, sel.as_ref().unwrap(), h.revision, |_| {
            String::new()
        })
        .expect("clipboard snapshot");
        assert_eq!(clip.len(), 3);
        for item in &clip {
            let pasted = item.edit.cloned_for_page_and_offset(0, 18.0, 24.0, None);
            assert!((pasted.stroke_width().unwrap() - 120.0).abs() < 1e-5);
            assert!((pasted.opacity().unwrap() - 0.01).abs() < 1e-5);
        }

        // 7. Numeric input commit (85.5px, 2%) and stepper above 100px work and undo/redo cleanly.
        let w_parsed = parse_width_input("85.5px").unwrap();
        let op_parsed = parse_opacity_pct_input("2%").unwrap();
        assert!(apply_width_to_selection_state(
            &mut sel, &None, &mut h, false, None, w_parsed
        ));
        assert!(apply_opacity_to_selection_state(
            &mut sel,
            &None,
            &mut h,
            false,
            None,
            op_parsed as f32 / 100.0
        ));
        assert!((h.edits[0].stroke_width().unwrap() - 85.5).abs() < 1e-5);
        assert!((h.edits[2].opacity().unwrap() - 0.02).abs() < 1e-5);

        assert!(step_width_on_selection_state(
            &mut sel, &None, &mut h, false, 20.0
        ));
        assert!((h.edits[0].stroke_width().unwrap() - 105.5).abs() < 1e-5);

        // Undo back through step -> 2% -> 85.5px -> 120px/1% -> original.
        h.undo();
        assert!((h.edits[0].stroke_width().unwrap() - 85.5).abs() < 1e-5);
        h.undo();
        assert!((h.edits[2].opacity().unwrap() - 0.01).abs() < 1e-5);
        h.undo();
        assert!((h.edits[0].stroke_width().unwrap() - 120.0).abs() < 1e-5);
        h.undo();
        assert!((h.edits[0].stroke_width().unwrap() - 3.0).abs() < 1e-5);
        assert!((h.edits[0].opacity().unwrap() - 0.90).abs() < 1e-5);
        h.redo();
        assert!((h.edits[0].stroke_width().unwrap() - 120.0).abs() < 1e-5);
        assert!((h.edits[0].opacity().unwrap() - 0.01).abs() < 1e-5);
    }

    #[test]
    fn single_pen_and_highlighter_body_hit_requires_actual_ink_preserving_rotation_and_multi_bounds()
     {
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let make_diag_pen = |x0: f32, y0: f32, x1: f32, y1: f32, rot: f32| -> Edit {
            let mut s = Stroke::from_parts(
                0,
                StrokeKind::Pen(PenMode::Basic),
                6.0,
                0x2563eb,
                1.0,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                vec![StrokePoint::new(x0, y0, 0.5), StrokePoint::new(x1, y1, 0.5)],
            );
            s.rotation = rot;
            Edit::Ink(s)
        };
        let make_diag_hl = |x0: f32, y0: f32, x1: f32, y1: f32, rot: f32| -> Edit {
            let mut s = Stroke::from_parts(
                0,
                StrokeKind::Highlighter {
                    tip: HighlighterTip::Chisel,
                    blend_mode: HighlighterBlendMode::Multiply,
                    straight_line: false,
                },
                18.0,
                0xfacc15,
                0.38,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                vec![StrokePoint::new(x0, y0, 0.5), StrokePoint::new(x1, y1, 0.5)],
            );
            s.rotation = rot;
            Edit::Ink(s)
        };

        let mut h = History::default();
        h.push(make_diag_pen(20.0, 20.0, 180.0, 180.0, 0.0)); // idx 0
        h.push(make_diag_hl(20.0, 220.0, 180.0, 380.0, 0.0)); // idx 1
        h.push(rect_shape(20.0, 145.0, false)); // idx 2: inside pen's empty SW corner

        let plain = mods(false, false, false, false);

        // 1. Single pen stroke: hits on actual ink, misses empty bbox corners.
        let mut pen_sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        assert!(
            pen_sel
                .as_ref()
                .unwrap()
                .hit_body(&h.edits, 0, 100.0, 100.0)
        );
        // The line is 6 points wide. Allow near misses, with a larger target at low zoom.
        let selected = pen_sel.as_ref().unwrap();
        assert!(selected.hit_body(&h.edits, 0, 100.0, 110.0));
        assert!(!selected.hit_body(&h.edits, 0, 100.0, 115.0));
        assert!(selected.hit_body_at_zoom(&h.edits, 0, 100.0, 115.0, 0.5));
        // Empty NE corner (no other annotation underneath) must NOT hit body.
        assert!(!pen_sel.as_ref().unwrap().hit_body(&h.edits, 0, 170.0, 30.0));
        // Empty SW corner (over rect idx 2) must NOT hit pen body.
        assert!(!pen_sel.as_ref().unwrap().hit_body(&h.edits, 0, 35.0, 160.0));

        // Clicking empty NE corner inside pen's bbox on blank page starts marquee & clears sel.
        let mut gesture = None;
        assert_eq!(
            handle_select_down(
                &mut pen_sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                170.0,
                30.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert!(pen_sel.is_none());
        assert!(matches!(gesture, Some(SelectGesture::Marquee { .. })));

        // Clicking empty NE corner over PDF text starts PDF text selection instead of dragging pen.
        pen_sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        gesture = None;
        assert_eq!(
            handle_select_down(
                &mut pen_sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                170.0,
                30.0,
                plain,
                true,
            ),
            SelectDownOutcome::StartPdfText
        );
        assert!(pen_sel.is_none());

        // Clicking empty SW corner selects underlying rect idx 2 instead of dragging pen.
        pen_sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        assert_eq!(
            handle_select_down(
                &mut pen_sel,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                35.0,
                160.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert_eq!(pen_sel.as_ref().unwrap().indices, vec![2]);

        // 2. Single highlighter stroke: hits actual ink, misses empty bbox corners.
        let hl_sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [1]).unwrap();
        assert!(hl_sel.hit_body(&h.edits, 0, 100.0, 300.0));
        assert!(!hl_sel.hit_body(&h.edits, 0, 170.0, 230.0));
        assert!(!hl_sel.hit_body(&h.edits, 0, 30.0, 370.0));

        // 3. Rotated single pen & rotated single highlighter: 90° rotation flips diagonal
        //    from NW->SE to NE->SW around center (300, 100) / (300, 300).
        h.push(make_diag_pen(
            240.0,
            40.0,
            360.0,
            160.0,
            std::f32::consts::FRAC_PI_2,
        )); // idx 3
        h.push(make_diag_hl(
            240.0,
            240.0,
            360.0,
            360.0,
            std::f32::consts::FRAC_PI_2,
        )); // idx 4

        let rot_pen = ObjectSelection::from_indices(&h.edits, h.revision, 0, [3]).unwrap();
        // Rotated ink passes near (350, 50) & (250, 150); old unrotated ink (250, 50) misses.
        assert!(rot_pen.hit_body(&h.edits, 0, 350.0, 50.0));
        assert!(rot_pen.hit_body(&h.edits, 0, 250.0, 150.0));
        assert!(!rot_pen.hit_body(&h.edits, 0, 250.0, 50.0));
        assert!(!rot_pen.hit_body(&h.edits, 0, 350.0, 150.0));

        let rot_hl = ObjectSelection::from_indices(&h.edits, h.revision, 0, [4]).unwrap();
        assert!(rot_hl.hit_body(&h.edits, 0, 350.0, 250.0));
        assert!(rot_hl.hit_body(&h.edits, 0, 250.0, 350.0));
        assert!(!rot_hl.hit_body(&h.edits, 0, 250.0, 250.0));
        assert!(!rot_hl.hit_body(&h.edits, 0, 350.0, 350.0));

        // 4. Multi-selection containing pen + highlighter still uses combined multi-bounds.
        let multi = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]).unwrap();
        // Point (100, 200) is in the empty vertical gap between pen & highlighter, inside multi bbox.
        assert!(multi.hit_body(&h.edits, 0, 100.0, 200.0));
    }

    #[test]
    fn hit_testing_skips_locked_overlays_to_hit_editable_underlying_while_preserving_lock_badge_unlock()
     {
        use super::{
            RightClickHitOutcome, handle_context_right_click, select_locked_annotation_state,
            toggle_selected_lock_state,
        };
        use crate::ink::{HighlighterBlendMode, HighlighterTip};

        let mut h = History::default();
        // Overlapping stack at (60, 40) across all 3 painter layers:
        // idx 0: unlocked highlighter (layer 2)
        h.push(Edit::Ink(Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: false,
            },
            24.0,
            0xfacc15,
            0.38,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(30.0, 40.0, 0.5),
                StrokePoint::new(110.0, 40.0, 0.5),
            ],
        )));
        // idx 1: unlocked rect (layer 1)
        h.push(rect_shape(40.0, 25.0, false));
        // idx 2: locked rect overlay on same layer (layer 1)
        h.push(rect_shape(40.0, 25.0, true));
        // idx 3: locked text overlay on top layer (layer 0)
        h.push(text_at(77, 0, 30.0, 20.0, true));
        // idx 4: standalone locked rect with nothing underneath
        h.push(rect_shape(420.0, 200.0, true));

        let plain = mods(false, false, false, false);
        let none_gesture: Option<SelectGesture> = None;

        // 1. Both locked text (layer 0) and locked rect (layer 1) are skipped -> hits unlocked rect idx 1.
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 60.0, 40.0), Some(1));

        let mut obj = None;
        let mut gesture = None;
        assert_eq!(
            handle_select_down(
                &mut obj,
                &mut gesture,
                &h.edits,
                h.revision,
                false,
                0,
                60.0,
                40.0,
                plain,
                false,
            ),
            SelectDownOutcome::HandledObject {
                capture_tablet: true
            }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![1]);
        assert!(obj.as_ref().unwrap().is_dragging());

        // Right-click through locked overlays also selects the editable underlying object idx 1.
        obj = None;
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 60.0, 40.0, 1.0),
            RightClickHitOutcome::Selection { selected_count: 1 }
        );
        assert_eq!(obj.as_ref().unwrap().indices, vec![1]);

        // 2. Lock idx 1 as well -> hit_index skips idx 3, idx 2, idx 1 and hits unlocked highlighter idx 0!
        assert!(h.set_edits_locked(&[1], true));
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 60.0, 40.0), Some(0));

        // 3. Standalone locked item with no unlocked edit beneath still misses completely.
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 435.0, 215.0), None);
        assert_eq!(
            handle_context_right_click(&mut obj, &h.edits, h.revision, false, 0, 435.0, 215.0, 1.0),
            RightClickHitOutcome::EmptyArea
        );

        // 4. Lock badge unlock path remains intact even when locked overlay sits above unlocked items.
        assert!(select_locked_annotation_state(
            &mut obj,
            &mut gesture,
            &h.edits,
            h.revision,
            false,
            3,
            h.revision,
        ));
        assert_eq!(obj.as_ref().unwrap().indices, vec![3]);
        assert!(!obj.as_ref().unwrap().is_dragging());
        assert_eq!(
            toggle_selected_lock_state(&mut obj, &none_gesture, &mut h, false),
            Some(false)
        );
        assert!(!h.edits[3].is_locked());
        // Once unlocked via lock badge, top text overlay idx 3 is hittable again.
        assert_eq!(ObjectSelection::hit_index(&h.edits, 0, 60.0, 40.0), Some(3));
    }

    #[test]
    fn mixed_locked_selection_align_and_distribute_preserve_full_bounds_and_undo_safety() {
        use super::{
            MultiAlignAction, align_selected_annotations_state, toggle_annotation_lock_at_state,
        };
        use crate::document::{edit_bounds, merge_rects, rotated_world_aabb};

        let mut h = History::default();
        h.push(rect_shape(20.0, 20.0, false)); // idx 0 (unlocked)
        h.push(rect_shape(110.0, 90.0, false)); // idx 1 (unlocked)
        h.push(rect_shape(210.0, 200.0, false)); // idx 2 (unlocked)
        // idx 3: far-away rotated rect that will be locked while selected.
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 420.0,
                    y: 340.0,
                    width: 80.0,
                    height: 30.0,
                },
            },
            color: 0x16a34a,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: std::f32::consts::FRAC_PI_4,
        }));

        let none_gesture = None;
        let orig_boxes: Vec<PageRect> = h.edits.iter().map(|e| edit_bounds(e).unwrap()).collect();
        let locked_world_aabb = rotated_world_aabb(orig_boxes[3], std::f32::consts::FRAC_PI_4);

        // Select all 4, then lock idx 3 via sidebar -> coherent mixed selection [0, 1, 2, 3].
        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1, 2, 3]);
        let rev_before_lock = h.revision;
        assert_eq!(
            toggle_annotation_lock_at_state(
                &mut sel,
                &none_gesture,
                &mut h,
                false,
                3,
                rev_before_lock
            ),
            Some(true)
        );
        assert!(h.edits[3].is_locked());
        assert_eq!(sel.as_ref().unwrap().indices, vec![0, 1, 2, 3]);

        let expected_full_bounds = |edits: &[Edit], indices: &[usize]| -> PageRect {
            merge_rects(indices.iter().map(|&i| {
                let b = edit_bounds(&edits[i]).unwrap();
                let r = match &edits[i] {
                    Edit::Ink(s) => s.rotation,
                    Edit::Shape(s) => s.rotation,
                    Edit::Text { rotation, .. } => *rotation,
                };
                rotated_world_aabb(b, r)
            }))
            .unwrap()
        };

        // 1. Align Left moves ONLY unlocked [0, 1, 2], leaves locked idx 3 untouched, and
        //    recomputes sel.bounds including locked rotated idx 3!
        let rev_before_align = h.revision;
        assert!(align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Left,
        ));
        assert_eq!(h.revision, rev_before_align + 1);
        assert!(h.edits[3].is_locked());
        assert_eq!(edit_bounds(&h.edits[3]).unwrap(), orig_boxes[3]);
        let b0_a = edit_bounds(&h.edits[0]).unwrap();
        let b1_a = edit_bounds(&h.edits[1]).unwrap();
        let b2_a = edit_bounds(&h.edits[2]).unwrap();
        assert!((b0_a.x - b1_a.x).abs() < 1e-3);
        assert!((b0_a.x - b2_a.x).abs() < 1e-3);

        let exp_after_align = expected_full_bounds(&h.edits, &[0, 1, 2, 3]);
        let got_after_align = sel.as_ref().unwrap().bounds;
        assert!((got_after_align.x - exp_after_align.x).abs() < 1e-3);
        assert!((got_after_align.y - exp_after_align.y).abs() < 1e-3);
        assert!((got_after_align.width - exp_after_align.width).abs() < 1e-3);
        assert!((got_after_align.height - exp_after_align.height).abs() < 1e-3);
        assert!(
            got_after_align.x + got_after_align.width
                >= locked_world_aabb.x + locked_world_aabb.width - 1e-3
        );
        assert!(
            got_after_align.y + got_after_align.height
                >= locked_world_aabb.y + locked_world_aabb.height - 1e-3
        );

        // 2. DistributeY moves ONLY unlocked [0, 1, 2], keeps locked idx 3 stationary, and
        //    preserves full mixed selection bounds including locked rotated idx 3.
        let rev_before_dist = h.revision;
        assert!(align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeY,
        ));
        assert_eq!(h.revision, rev_before_dist + 1);
        assert!(h.edits[3].is_locked());
        assert_eq!(edit_bounds(&h.edits[3]).unwrap(), orig_boxes[3]);
        let exp_after_dist = expected_full_bounds(&h.edits, &[0, 1, 2, 3]);
        let got_after_dist = sel.as_ref().unwrap().bounds;
        assert!((got_after_dist.x - exp_after_dist.x).abs() < 1e-3);
        assert!((got_after_dist.y - exp_after_dist.y).abs() < 1e-3);
        assert!((got_after_dist.width - exp_after_dist.width).abs() < 1e-3);
        assert!((got_after_dist.height - exp_after_dist.height).abs() < 1e-3);

        // 3. Undo safety: single undo reverts DistributeY without mutating locked idx 3,
        //    stale selection is safely rejected & cleared, second undo reverts Align Left,
        //    and redo cleanly reapplies Align Left.
        h.undo();
        assert!((edit_bounds(&h.edits[1]).unwrap().y - orig_boxes[1].y).abs() < 1e-3);
        assert!(h.edits[3].is_locked());
        assert_eq!(edit_bounds(&h.edits[3]).unwrap(), orig_boxes[3]);
        let rev_after_undo1 = h.revision;
        assert!(!align_selected_annotations_state(
            &mut sel,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Right,
        ));
        assert!(sel.is_none());
        assert_eq!(h.revision, rev_after_undo1);

        h.undo();
        for (i, orig) in orig_boxes.iter().enumerate() {
            let cur = edit_bounds(&h.edits[i]).unwrap();
            assert!((cur.x - orig.x).abs() < 1e-3, "idx {i} x mismatch");
            assert!((cur.y - orig.y).abs() < 1e-3, "idx {i} y mismatch");
        }
        assert!(h.edits[3].is_locked());

        h.redo();
        assert!(
            (edit_bounds(&h.edits[1]).unwrap().x - edit_bounds(&h.edits[0]).unwrap().x).abs()
                < 1e-3
        );
        assert!(h.edits[3].is_locked());
        assert_eq!(edit_bounds(&h.edits[3]).unwrap(), orig_boxes[3]);

        // 4. Mixed selection with < min_items unlocked (1 unlocked + 1 locked for Left,
        //    2 unlocked + 1 locked for DistributeX) is a strict no-op preserving bounds.
        let mut two_mixed = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 3]);
        let bounds_before = two_mixed.as_ref().unwrap().bounds;
        let rev_noop = h.revision;
        assert!(!align_selected_annotations_state(
            &mut two_mixed,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::Left,
        ));
        assert_eq!(h.revision, rev_noop);
        assert_eq!(two_mixed.as_ref().unwrap().bounds, bounds_before);

        let mut three_mixed = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 3]);
        let three_bounds_before = three_mixed.as_ref().unwrap().bounds;
        assert!(!align_selected_annotations_state(
            &mut three_mixed,
            &none_gesture,
            &mut h,
            false,
            MultiAlignAction::DistributeX,
        ));
        assert_eq!(h.revision, rev_noop);
        assert_eq!(three_mixed.as_ref().unwrap().bounds, three_bounds_before);
    }

    fn exact_rect_edit(
        page: usize,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        rotation: f32,
        locked: bool,
    ) -> Edit {
        // `ShapeStroke::bounding_box` pads by `width * 0.5 + 2.0`. Inset by 2.0 with
        // `width = 0.0` so `edit_bounds` matches `(x, y, w, h)` exactly.
        let pad = 2.0;
        Edit::Shape(crate::ink::ShapeStroke {
            page,
            shape: crate::ink::FittedShape::Rectangle {
                box_rect: PageRect {
                    x: x + pad,
                    y: y + pad,
                    width: (w - pad * 2.0).max(1.0),
                    height: (h - pad * 2.0).max(1.0),
                },
            },
            color: 0x0000_0000,
            width: 0.0,
            opacity: 1.0,
            style: Default::default(),
            rotation,
            locked,
        })
    }

    #[test]
    fn smart_guides_move_snap_alt_bypass_visual_only_and_preview_matches_history() {
        use super::{GuidesSettings, SmartSnapStrength, edit_bounds};
        let mut h = History::default();
        // idx 0: moving box at (50, 100, 80, 40)
        // idx 1: wider sibling box at (200, 220, 100, 40) so left edge (200) is distinct from center (250)
        h.push(exact_rect_edit(0, 50.0, 100.0, 80.0, 40.0, 0.0, false));
        h.push(exact_rect_edit(0, 200.0, 220.0, 100.0, 40.0, 0.0, false));
        let page_size = (600.0, 800.0);
        let cfg = GuidesSettings::default();

        let mut sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]).unwrap();
        sel.begin_drag(90.0, 120.0);

        // 1. Below 3px deadzone -> zero offset, no guides.
        sel.update_drag_with_guides(92.0, 120.0, 1.0, page_size, false, false, &h.edits, cfg);
        assert_eq!(sel.active_move_offset(), (0.0, 0.0));
        assert!(sel.active_smart_guides().is_none());

        // 2. Drag to raw_dx = +147 (x = 197, 3pt shy of sibling left x = 200) -> snaps to +150!
        sel.update_drag_with_guides(237.0, 120.0, 1.0, page_size, false, false, &h.edits, cfg);
        assert_eq!(sel.active_move_offset(), (150.0, 0.0));
        assert!((sel.preview_bounds().x - 200.0).abs() < 1e-4);
        let g = sel.active_smart_guides().expect("edge guide expected");
        assert_eq!(g.lines.len(), 1);
        assert_eq!(g.lines[0].position, 200.0);
        assert!(sel.sibling_boxes.is_some(), "sibling cache populated once");

        // 3. Mid-drag Alt press immediately bypasses snap and clears guides without pointer move.
        assert!(sel.set_drag_modifiers_with_guides(false, true, 1.0, page_size, &h.edits, cfg));
        assert_eq!(sel.active_move_offset(), (147.0, 0.0));
        assert!(sel.active_smart_guides().is_none());

        // 4. Mid-drag Alt release immediately re-snaps and restores guides.
        assert!(sel.set_drag_modifiers_with_guides(false, false, 1.0, page_size, &h.edits, cfg));
        assert_eq!(sel.active_move_offset(), (150.0, 0.0));
        assert!(sel.active_smart_guides().is_some());

        // 5. Visual-only mode (Off): shows guide within 3px with zero magnetic pull.
        let off_cfg = GuidesSettings {
            smart_snap_strength: SmartSnapStrength::Off,
            ..cfg
        };
        sel.update_drag_with_guides(
            238.0, 120.0, 1.0, page_size, false, false, &h.edits, off_cfg,
        );
        assert_eq!(sel.active_move_offset(), (148.0, 0.0));
        assert!(sel.active_smart_guides().is_some());

        // 6. Re-enable Balanced and commit: final history bounds must match preview_bounds exactly.
        sel.update_drag_with_guides(237.0, 120.0, 1.0, page_size, false, false, &h.edits, cfg);
        let preview = sel.preview_bounds();
        let mut obj = Some(sel);
        assert!(finish_object_drag_state(&mut obj, &mut h, false));
        let committed = edit_bounds(&h.edits[0]).unwrap();
        assert!((committed.x - preview.x).abs() < 1e-4);
        assert!((committed.y - preview.y).abs() < 1e-4);
        assert!(
            obj.as_ref().unwrap().active_smart_guides().is_none(),
            "guides cleared after commit"
        );
        assert!(obj.as_ref().unwrap().sibling_boxes.is_none());

        // Single undo restores exact original position.
        h.undo();
        assert!((edit_bounds(&h.edits[0]).unwrap().x - 50.0).abs() < 1e-4);
    }

    #[test]
    fn smart_guides_rotated_and_group_move_resize_and_cancel_guards() {
        use super::{GuidesSettings, ResizeHandle};
        let mut h = History::default();
        // idx 0 & 1: group members (50..100, 120..170) -> merged x=50..170 (w=120), y=100..140
        h.push(exact_rect_edit(0, 50.0, 100.0, 50.0, 40.0, 0.0, false));
        h.push(exact_rect_edit(0, 120.0, 100.0, 50.0, 40.0, 0.0, false));
        // idx 2: unselected sibling at x=300..360, y=220..260
        h.push(exact_rect_edit(0, 300.0, 220.0, 60.0, 40.0, 0.0, false));
        // idx 3: single rotated box (100x20 rotated 90° around (150, 410) -> world x=140..160, y=360..460)
        h.push(exact_rect_edit(
            0,
            100.0,
            400.0,
            100.0,
            20.0,
            std::f32::consts::FRAC_PI_2,
            false,
        ));
        let page_size = (600.0, 800.0);
        let cfg = GuidesSettings::default();

        // 1. Group move: self-excludes idx 0 & 1, snaps merged left edge (50 + 247 = 297 -> 300) to idx 2!
        let mut group = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0, 1]).unwrap();
        group.begin_drag(100.0, 120.0);
        group.update_drag_with_guides(347.0, 120.0, 1.0, page_size, false, false, &h.edits, cfg);
        assert_eq!(group.active_move_offset(), (250.0, 0.0));
        let group_preview = group.preview_bounds();
        assert!((group_preview.x - 300.0).abs() < 1e-4);
        assert!(group.active_smart_guides().is_some());

        // Cancel clears guides and cache without mutating history.
        let rev_before = h.revision;
        group.cancel_drag();
        assert!(group.active_smart_guides().is_none());
        assert!(group.sibling_boxes.is_none());
        assert_eq!(h.revision, rev_before);

        // 2. Group resize (E handle): raw right edge 170 + 127 = 297 snaps to sibling left 300.
        assert!(group.begin_resize(&h.edits, ResizeHandle::E, 170.0, 120.0, false));
        group.update_drag_with_guides(297.0, 120.0, 1.0, page_size, false, false, &h.edits, cfg);
        let resize_preview = group.preview_bounds();
        assert!((resize_preview.x + resize_preview.width - 300.0).abs() < 1e-4);
        assert!(group.active_smart_guides().is_some());
        let expected_t = group.active_resize_transform().unwrap();
        let expected_edits: Vec<Edit> = [0, 1]
            .iter()
            .map(|&idx| h.edits[idx].resized(expected_t).unwrap())
            .collect();
        let mut group_opt = Some(group);
        assert!(finish_object_drag_state(&mut group_opt, &mut h, false));
        match (&h.edits[0], &expected_edits[0]) {
            (Edit::Shape(actual), Edit::Shape(expected)) => {
                assert_eq!(
                    actual, expected,
                    "group resize preview must match committed edit 0"
                );
            }
            _ => panic!("expected Shape edits"),
        }
        match (&h.edits[1], &expected_edits[1]) {
            (Edit::Shape(actual), Edit::Shape(expected)) => {
                assert_eq!(
                    actual, expected,
                    "group resize preview must match committed edit 1"
                );
            }
            _ => panic!("expected Shape edits"),
        }
        h.undo();

        // 3. Single rotated object: move snaps world AABB left (140 + 158 = 298 -> 300) while preserving rotation!
        let mut rot_sel = ObjectSelection::from_indices(&h.edits, h.revision, 0, [3]).unwrap();
        rot_sel.begin_drag(150.0, 410.0);
        rot_sel.update_drag_with_guides(308.0, 410.0, 1.0, page_size, false, false, &h.edits, cfg);
        assert!((rot_sel.active_move_offset().0 - 160.0).abs() < 1e-3);
        assert!(rot_sel.active_smart_guides().is_some());
        rot_sel.cancel_drag();

        // 4. Single rotated object resize: smart resize guides MUST stay disabled (matches main pointer-handler).
        assert!(rot_sel.begin_resize(&h.edits, ResizeHandle::E, 150.0, 460.0, false));
        rot_sel.update_drag_with_guides(150.0, 500.0, 1.0, page_size, false, false, &h.edits, cfg);
        assert!(rot_sel.active_smart_guides().is_none());
        rot_sel.cancel_drag();

        // 5. Shift aspect-locked resize on unrotated object preserves uniform scale & preview == history.
        let mut single = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]).unwrap();
        // idx 0 is (50, 100, 50, 40) -> 5:4 aspect. Drag SE from (100, 140) near (298, 298) -> raw w=248, h=198.4 -> snaps right edge to 300 (w=250, h=200).
        assert!(single.begin_resize(&h.edits, ResizeHandle::Se, 100.0, 140.0, true));
        single.update_drag_with_guides(298.0, 298.0, 1.0, page_size, true, false, &h.edits, cfg);
        let t = single.active_resize_transform().unwrap();
        assert!(
            (t.scale_x - t.scale_y).abs() < 1e-5,
            "Shift must preserve uniform scale"
        );
        let shift_preview = single.preview_bounds();
        assert!((shift_preview.x + shift_preview.width - 300.0).abs() < 1e-3);
        assert!((shift_preview.width / shift_preview.height - 50.0 / 40.0).abs() < 1e-4);
        let expected_single = single.preview_single_edit(&h.edits).unwrap();
        let mut single_opt = Some(single);
        assert!(finish_object_drag_state(&mut single_opt, &mut h, false));
        match (&h.edits[0], &expected_single) {
            (Edit::Shape(actual), Edit::Shape(expected)) => {
                assert_eq!(
                    actual, expected,
                    "Shift aspect-locked resize preview must match committed history"
                );
            }
            _ => panic!("expected Shape edit"),
        }
    }
}
