//! Per-document in-memory annotation store and command-based undo/redo history.
//!
//! Pure-Rust state transitions without GPUI, filesystem, or renderer handles
//! (`rust/docs/architecture.md`). Supports:
//! - Single-gesture atomic undo/redo (pen, highlighter, draw-and-hold two-step
//!   snap, whole-drag eraser sweeps, pixel-sliced sub-strokes, and text boxes).
//! - Exact Z-order restoration when undoing deletions or slices.
//! - Live eraser session staging (0-lag visual updates during drag, committed as
//!   one undo step on lift or rolled back cleanly on cancel).
//! - Bounded 150-step per-document history stack matching `v11.3.0`.

mod align;
mod selection;
mod transform;

pub use align::{MULTI_ALIGN_EPSILON, MultiAlignAction, compute_multi_align_deltas};
pub use selection::{
    COMPACT_EDGE_THRESHOLD_PX, EndpointHandle, HandleLoupePlacement, LASSO_MIN_AREA,
    LOUPE_EDGE_PAD_PX, LOUPE_MAGNIFICATION, LOUPE_OFFSET_PX, LOUPE_RADIUS_PX,
    RECT_EDGE_HANDLE_MIN_SPAN_PX, ResizeHandleMetrics, SelectionHandle, VertexHandleMetrics,
    compute_handle_loupe_placement, compute_resize_handle_metrics, compute_vertex_handle_metrics,
    edit_bounds, edit_endpoints, edit_vertices, find_edits_in_polygon, find_edits_in_rect,
    format_selection_badge, hit_test_edit_point, hit_test_resize_handle, hit_test_rotate_handle,
    hit_test_selection_handle, hit_test_single_edit_body, hit_test_single_edit_handle,
    is_point_in_polygon, is_vertex_selection_edit, is_vertex_selection_shape, merge_rects,
    polygon_area, resolve_dragged_handle_target_point, rotate_handle_position, rotated_world_aabb,
    shape_contour_is_closed, shape_geometry_box, unlocked_bounds,
};
pub use transform::{
    BoxTransform, RESIZE_MIN_BOX_SIZE, ROTATION_SNAP_STEP_RAD, ResizeHandle, apply_endpoint_drag,
    apply_vertex_drag, apply_vertex_drag_with_rect_lock, compute_resize_transform,
    compute_rotation_delta, compute_vertex_resize_transform, convert_quad_polygon_to_rectangle,
    move_shape_endpoint, move_shape_vertex, normalize_drag_box, normalize_rotation,
    transform_shape_stroke,
};

use std::collections::HashSet;

use crate::ink::{
    EraserMode, EraserTarget, PageRect, ShapeStroke, Stroke, Vec2, evaluate_eraser_batch,
};

/// Maximum per-document undo steps (matches `HistoryManager._maxStackSize = 150`).
pub const MAX_HISTORY_STEPS: usize = 150;

mod card;
pub use card::{Card, CardKind};

/// A committed annotation belonging to one page of a document session.
#[derive(Debug, Clone)]
pub enum Edit {
    Ink(Stroke),
    Shape(ShapeStroke),
    Text {
        card: Option<std::sync::Arc<Card>>,
        id: u64,
        page: usize,
        x: f32,
        y: f32,
        locked: bool,
        rotation: f32,
    },
}

/// Category tag for sidebar annotation filtering (`PAG-05`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditCategory {
    Ink,
    Shape,
    Text,
}

/// Read-only summary of a history stack step for the Sidebar History inspector (`PAG-06`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    /// Target undo stack length if the user jumps to this point (`1..=total`).
    pub target_step: usize,
    pub label: String,
    pub page: usize,
    pub active: bool,
    pub undone: bool,
}

impl Edit {
    #[inline]
    pub fn page(&self) -> usize {
        match self {
            Self::Ink(s) => s.page,
            Self::Shape(s) => s.page,
            Self::Text { page, .. } => *page,
        }
    }

    #[inline]
    pub fn category(&self) -> EditCategory {
        match self {
            Self::Ink(_) => EditCategory::Ink,
            Self::Shape(_) => EditCategory::Shape,
            Self::Text { .. } => EditCategory::Text,
        }
    }

    pub fn summary_label(&self) -> &'static str {
        match self {
            Self::Ink(s) if s.is_highlighter() => "Highlighter",
            Self::Ink(_) => "Pen stroke",
            Self::Shape(_) => "Snapped shape",
            Self::Text { card: Some(c), .. } => c.label(),
            Self::Text { .. } => "Text box",
        }
    }

    pub fn accent_color(&self) -> u32 {
        match self {
            Self::Ink(s) => s.color(),
            Self::Shape(s) => s.color,
            Self::Text { card: Some(c), .. } => c.color,
            Self::Text { .. } => 0x4f46e5,
        }
    }

    /// Whether this annotation supports editing its style (color, stroke width,
    /// opacity) via the floating bar / Properties Inspector / Studio Color Picker
    /// (`Edit::Ink` pen & highlighter strokes, and `Edit::Shape`).
    #[inline]
    pub fn supports_color(&self) -> bool {
        matches!(self, Self::Ink(_) | Self::Shape(_))
    }

    /// Whether this annotation supports editable stroke width and opacity.
    #[inline]
    pub fn supports_style(&self) -> bool {
        self.supports_color()
    }

    #[inline]
    pub fn stroke_width(&self) -> Option<f32> {
        match self {
            Self::Ink(s) => Some(s.width()),
            Self::Shape(s) => Some(s.width),
            Self::Text { .. } => None,
        }
    }

    #[inline]
    pub fn opacity(&self) -> Option<f32> {
        match self {
            Self::Ink(s) => Some(s.opacity()),
            Self::Shape(s) => Some(s.opacity),
            Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this annotation with an updated RGB color (`0xRRGGBB`),
    /// preserving all other styles, pressure, rotation, geometry, and lock state.
    /// Returns `None` for annotations without an editable color (`Edit::Text`).
    pub fn with_color(&self, color: u32) -> Option<Self> {
        let rgb = color & 0x00FF_FFFF;
        match self {
            Self::Ink(s) => Some(Self::Ink(s.with_color(rgb))),
            Self::Shape(s) => Some(Self::Shape(s.with_color(rgb))),
            Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this annotation with an updated stroke width (`0.5..=120.0`),
    /// preserving pressure, tilt, kind/tip/blend, color, opacity, lock state, and rotation.
    /// Returns `None` for annotations without editable stroke width (`Edit::Text`).
    pub fn with_width(&self, width: f32) -> Option<Self> {
        if !width.is_finite() {
            return None;
        }
        let clamped = width.clamp(0.5, 120.0);
        match self {
            Self::Ink(s) => Some(Self::Ink(s.with_width(clamped))),
            Self::Shape(s) => Some(Self::Shape(s.with_width(clamped))),
            Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this annotation with an updated opacity (`0.01..=1.0`),
    /// preserving geometry, pressure, kind/tip/blend, color, width, lock state, and rotation.
    /// Returns `None` for annotations without editable opacity (`Edit::Text`).
    pub fn with_opacity(&self, opacity: f32) -> Option<Self> {
        if !opacity.is_finite() {
            return None;
        }
        let clamped = opacity.clamp(0.01, 1.0);
        match self {
            Self::Ink(s) => Some(Self::Ink(s.with_opacity(clamped))),
            Self::Shape(s) => Some(Self::Shape(s.with_opacity(clamped))),
            Self::Text { .. } => None,
        }
    }

    /// Returns the shape's [`crate::ink::ShapeStyle`] when this is an `Edit::Shape`.
    #[inline]
    pub fn shape_style(&self) -> Option<crate::ink::ShapeStyle> {
        match self {
            Self::Shape(s) => Some(s.style),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated [`crate::ink::ShapeStyle`].
    pub fn with_shape_style(&self, style: crate::ink::ShapeStyle) -> Option<Self> {
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_style(style))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated interior fill color
    /// (`Some(0xRRGGBB)` or `None` for transparent).
    pub fn with_shape_fill_color(&self, fill_color: Option<u32>) -> Option<Self> {
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_fill_color(fill_color))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated independent fill opacity (`0.0..=1.0`).
    pub fn with_shape_fill_opacity(&self, fill_opacity: f32) -> Option<Self> {
        if !fill_opacity.is_finite() {
            return None;
        }
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_fill_opacity(fill_opacity))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated corner fillet radius (`>= 0.0`).
    pub fn with_shape_corner_radius(&self, corner_radius: f32) -> Option<Self> {
        if !corner_radius.is_finite() {
            return None;
        }
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_corner_radius(corner_radius))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated Highlight Mode flag.
    pub fn with_shape_highlight_mode(&self, highlight_mode: bool) -> Option<Self> {
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_highlight_mode(highlight_mode))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated `outline` visibility flag.
    pub fn with_shape_outline(&self, outline: bool) -> Option<Self> {
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_outline(outline))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    /// Returns a copy of this `Edit::Shape` with an updated [`crate::ink::ShapeStrokeStyle`].
    pub fn with_shape_stroke_style(
        &self,
        stroke_style: crate::ink::ShapeStrokeStyle,
    ) -> Option<Self> {
        match self {
            Self::Shape(s) => Some(Self::Shape(s.with_stroke_style(stroke_style))),
            Self::Ink(_) | Self::Text { .. } => None,
        }
    }

    #[inline]
    pub fn is_highlighter(&self) -> bool {
        matches!(self, Self::Ink(s) if s.is_highlighter())
    }

    /// True when this annotation belongs on the dedicated highlighter layer
    /// beneath pen strokes & normal shapes (`main:isHighlighterLayerAnnotation`):
    /// highlighter strokes and closed shapes in Highlight Mode.
    #[inline]
    pub fn is_highlighter_layer(&self) -> bool {
        match self {
            Self::Ink(s) => s.is_highlighter(),
            Self::Shape(s) => s.is_highlight_mode(),
            Self::Text { .. } => false,
        }
    }

    #[inline]
    pub fn is_locked(&self) -> bool {
        match self {
            Self::Ink(s) => s.locked,
            Self::Shape(s) => s.locked,
            Self::Text { locked, .. } => *locked,
        }
    }

    #[inline]
    pub fn set_locked(&mut self, value: bool) {
        match self {
            Self::Ink(s) => s.locked = value,
            Self::Shape(s) => s.locked = value,
            Self::Text { locked, .. } => *locked = value,
        }
    }

    pub fn text_id(&self) -> Option<u64> {
        match self {
            Self::Text { id, .. } => Some(*id),
            _ => None,
        }
    }

    pub fn contains(&self, page: usize, x: f32, y: f32) -> bool {
        if self.page() != page {
            return false;
        }
        match self {
            Self::Ink(s) => s.contains(x, y),
            Self::Shape(s) => s.contains(x, y),
            Self::Text {
                x: l, y: t, card, ..
            } => {
                let (w, h) = Card::size(card.as_deref());
                x >= *l && x <= l + w && y >= *t && y <= t + h
            }
        }
    }
}

/// Semantic kind for a single-gesture multi-annotation addition (`History::push_many`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddBatchKind {
    Add,
    Duplicate,
    Paste,
}

/// Target Z-order placement for [`History::reorder_edits`], matching
/// `moveAnnotationsInZOrder` in `src/annotations/selection.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZOrderPosition {
    Front,
    Back,
}

/// Reversible document command recorded in [`History`].
#[derive(Debug, Clone)]
enum Command {
    /// Appends one annotation at the end of `edits`.
    Add(Edit),
    /// Appends one or more annotations at the end of `edits` as one atomic
    /// undo/redo step, preserving relative Z-order.
    AddMany {
        edits: Vec<Edit>,
        kind: AddBatchKind,
    },
    /// Replaces exact index-tagged annotations with `added` (atomic eraser sweep
    /// or draw-and-hold raw-ink -> fitted-shape transition).
    Replace {
        /// `(original_index, edit)` sorted ascending by `original_index`.
        removed: Vec<(usize, Edit)>,
        /// Number of items appended at the tail of `edits` when executed.
        added: Vec<Edit>,
    },
    /// Replaces one or more removed annotations with a single merged annotation
    /// inserted at `insert_at` (preserving Z-order relative to surrounding
    /// annotations) as one atomic undo/redo step (Connect Lines).
    ReplaceAt {
        /// `(original_index, edit)` sorted strictly ascending by `original_index`.
        removed: Vec<(usize, Edit)>,
        /// Target index in `edits` after removing `removed`.
        insert_at: usize,
        /// Replacement annotation inserted at `insert_at`.
        replacement: Edit,
    },
    /// Replaces one annotation in place at `index`, preserving exact Z-order.
    Update {
        index: usize,
        before: Edit,
        after: Edit,
    },
    /// Replaces multiple annotations in place at strictly ascending unique
    /// indices as one atomic undo/redo step, preserving exact Z-order.
    UpdateMany(Vec<(usize, Edit, Edit)>),
    /// Removes one or more annotations at strictly ascending unique indices as
    /// one atomic undo/redo step, restoring exact Z-order on undo.
    Delete(Vec<(usize, Edit)>),
    /// Reorders annotations on one target page via a sparse in-place index
    /// permutation without cloning any `Edit` or `Stroke` payloads.
    Reorder {
        page: usize,
        position: ZOrderPosition,
        moved_count: usize,
        /// Strictly ascending `edits` indices whose occupants change.
        slots: Vec<usize>,
        /// Permutation of `0..slots.len()`: after `execute()`, `edits[slots[j]]`
        /// receives the item previously at `edits[slots[forward[j]]]`.
        forward: Vec<usize>,
    },
    /// Locks or unlocks one or more annotations in place as a single atomic
    /// undo/redo step without cloning any `Edit` or `Stroke` payloads.
    SetLocked {
        page: usize,
        locked: bool,
        /// Strictly ascending `(index, prev_locked)` pairs for every annotation
        /// whose lock flag actually changed.
        items: Vec<(usize, bool)>,
    },
}

/// Zero-allocation placeholder used during in-place O(N) compaction/merge passes.
const DUMMY_EDIT: Edit = Edit::Text {
    card: None,
    id: 0,
    page: 0,
    x: 0.0,
    y: 0.0,
    locked: false,
    rotation: 0.0,
};

impl Command {
    fn execute(&self, edits: &mut Vec<Edit>) {
        match self {
            Self::Add(edit) => edits.push(edit.clone()),
            Self::AddMany { edits: added, .. } => edits.extend(added.iter().cloned()),
            Self::Replace { removed, added } => {
                remove_at_sorted_indices(edits, removed.iter().map(|&(idx, _)| idx));
                edits.extend(added.iter().cloned());
            }
            Self::ReplaceAt {
                removed,
                insert_at,
                replacement,
            } => {
                remove_at_sorted_indices(edits, removed.iter().map(|&(idx, _)| idx));
                let pos = (*insert_at).min(edits.len());
                edits.insert(pos, replacement.clone());
            }
            Self::Update { index, after, .. } => {
                if let Some(slot) = edits.get_mut(*index) {
                    *slot = after.clone();
                }
            }
            Self::UpdateMany(items) => {
                for (index, _, after) in items {
                    if let Some(slot) = edits.get_mut(*index) {
                        *slot = after.clone();
                    }
                }
            }
            Self::Delete(removed) => {
                remove_at_sorted_indices(edits, removed.iter().map(|&(idx, _)| idx));
            }
            Self::Reorder { slots, forward, .. } => {
                apply_slot_permutation(edits, slots, forward);
            }
            Self::SetLocked { locked, items, .. } => {
                for &(index, _) in items {
                    if let Some(slot) = edits.get_mut(index) {
                        slot.set_locked(*locked);
                    }
                }
            }
        }
    }

    fn undo(&self, edits: &mut Vec<Edit>) {
        match self {
            Self::Add(_) => {
                let _ = edits.pop();
            }
            Self::AddMany { edits: added, .. } => {
                let keep = edits.len().saturating_sub(added.len());
                edits.truncate(keep);
            }
            Self::Replace { removed, added } => {
                let keep = edits.len().saturating_sub(added.len());
                edits.truncate(keep);
                reinsert_sorted_cloned(edits, removed);
            }
            Self::ReplaceAt {
                removed, insert_at, ..
            } => {
                if *insert_at < edits.len() {
                    edits.remove(*insert_at);
                }
                reinsert_sorted_cloned(edits, removed);
            }
            Self::Update { index, before, .. } => {
                if let Some(slot) = edits.get_mut(*index) {
                    *slot = before.clone();
                }
            }
            Self::UpdateMany(items) => {
                for (index, before, _) in items {
                    if let Some(slot) = edits.get_mut(*index) {
                        *slot = before.clone();
                    }
                }
            }
            Self::Delete(removed) => {
                reinsert_sorted_cloned(edits, removed);
            }
            Self::Reorder { slots, forward, .. } => {
                apply_inverse_slot_permutation(edits, slots, forward);
            }
            Self::SetLocked { items, .. } => {
                for &(index, prev_locked) in items {
                    if let Some(slot) = edits.get_mut(index) {
                        slot.set_locked(prev_locked);
                    }
                }
            }
        }
    }

    fn summary(&self) -> (String, usize) {
        match self {
            Self::Add(edit) => (format!("Add {}", edit.summary_label()), edit.page()),
            Self::AddMany { edits: added, kind } => {
                let verb = match kind {
                    AddBatchKind::Add => "Add",
                    AddBatchKind::Duplicate => "Duplicate",
                    AddBatchKind::Paste => "Paste",
                };
                if added.len() == 1 {
                    (
                        format!("{verb} {}", added[0].summary_label()),
                        added[0].page(),
                    )
                } else {
                    let page = added.first().map(Edit::page).unwrap_or(0);
                    (format!("{verb} ({} items)", added.len()), page)
                }
            }
            Self::Replace { removed, added } => {
                if added.len() == 1
                    && removed.len() == 1
                    && matches!(added[0], Edit::Shape(_))
                    && matches!(removed[0].1, Edit::Ink(_))
                {
                    ("Snap to shape".to_owned(), added[0].page())
                } else if added.is_empty() && removed.len() == 1 {
                    (
                        format!("Delete {}", removed[0].1.summary_label()),
                        removed[0].1.page(),
                    )
                } else {
                    let page = removed
                        .first()
                        .map(|(_, e)| e.page())
                        .or_else(|| added.first().map(Edit::page))
                        .unwrap_or(0);
                    (format!("Erase ({} items)", removed.len()), page)
                }
            }
            Self::ReplaceAt {
                removed,
                replacement,
                ..
            } => {
                if removed.iter().any(|(_, e)| matches!(e, Edit::Ink(_))) {
                    ("Snap to shape".to_owned(), replacement.page())
                } else {
                    ("Connect lines".to_owned(), replacement.page())
                }
            }
            Self::Update { after, .. } => (format!("Edit {}", after.summary_label()), after.page()),
            Self::UpdateMany(items) => {
                if items.len() == 1 {
                    let (_, _, after) = &items[0];
                    (format!("Edit {}", after.summary_label()), after.page())
                } else {
                    let page = items.first().map(|(_, _, a)| a.page()).unwrap_or(0);
                    (format!("Edit ({} items)", items.len()), page)
                }
            }
            Self::Delete(removed) => {
                if removed.len() == 1 {
                    (
                        format!("Delete {}", removed[0].1.summary_label()),
                        removed[0].1.page(),
                    )
                } else {
                    let page = removed.first().map(|(_, e)| e.page()).unwrap_or(0);
                    (format!("Delete ({} items)", removed.len()), page)
                }
            }
            Self::Reorder {
                page,
                position,
                moved_count,
                ..
            } => {
                let base = match position {
                    ZOrderPosition::Front => "Bring to front",
                    ZOrderPosition::Back => "Send to back",
                };
                if *moved_count <= 1 {
                    (base.to_owned(), *page)
                } else {
                    (format!("{base} ({moved_count} items)"), *page)
                }
            }
            Self::SetLocked {
                page,
                locked,
                items,
            } => {
                let verb = if *locked { "Lock" } else { "Unlock" };
                if items.len() <= 1 {
                    (format!("{verb} annotation"), *page)
                } else {
                    (format!("{verb} ({} items)", items.len()), *page)
                }
            }
        }
    }

    fn collect_text_ids(&self, out: &mut HashSet<u64>) {
        match self {
            Self::Add(edit) => {
                if let Some(id) = edit.text_id() {
                    out.insert(id);
                }
            }
            Self::AddMany { edits: added, .. } => {
                for edit in added {
                    if let Some(id) = edit.text_id() {
                        out.insert(id);
                    }
                }
            }
            Self::Replace { removed, added } => {
                for (_, edit) in removed {
                    if let Some(id) = edit.text_id() {
                        out.insert(id);
                    }
                }
                for edit in added {
                    if let Some(id) = edit.text_id() {
                        out.insert(id);
                    }
                }
            }
            Self::ReplaceAt {
                removed,
                replacement,
                ..
            } => {
                for (_, edit) in removed {
                    if let Some(id) = edit.text_id() {
                        out.insert(id);
                    }
                }
                if let Some(id) = replacement.text_id() {
                    out.insert(id);
                }
            }
            Self::Update { before, after, .. } => {
                if let Some(id) = before.text_id() {
                    out.insert(id);
                }
                if let Some(id) = after.text_id() {
                    out.insert(id);
                }
            }
            Self::UpdateMany(items) => {
                for (_, before, after) in items {
                    if let Some(id) = before.text_id() {
                        out.insert(id);
                    }
                    if let Some(id) = after.text_id() {
                        out.insert(id);
                    }
                }
            }
            Self::Delete(removed) => {
                for (_, edit) in removed {
                    if let Some(id) = edit.text_id() {
                        out.insert(id);
                    }
                }
            }
            Self::Reorder { .. } | Self::SetLocked { .. } => {}
        }
    }
}

/// Sparse, reversible per-gesture delta for live drag-erase sessions.
///
/// Avoids cloning unrelated edits/points on pointer-down, on misses, or when
/// committing an erase near the start of a large document history.
///
/// Invariant throughout a live erase gesture:
/// - `edits[0 .. surviving_orig_count]` holds the surviving pre-gesture items in
///   their exact original relative order, where
///   `surviving_orig_count = initial_len - removed_orig.len()`.
/// - `edits[surviving_orig_count ..]` holds only surviving sub-strokes created
///   during this gesture.
/// - `removed_orig` stores only original pre-gesture items removed during this
///   gesture, sorted strictly ascending by original pre-gesture index.
#[derive(Debug, Clone)]
struct LiveEraseSession {
    initial_len: usize,
    removed_orig: Vec<(usize, Edit)>,
    modified: bool,
}

impl LiveEraseSession {
    #[inline]
    fn surviving_orig_count(&self) -> usize {
        self.initial_len.saturating_sub(self.removed_orig.len())
    }
}

#[derive(Default, Clone)]
pub struct History {
    pub edits: Vec<Edit>,
    undo_stack: Vec<Command>,
    redo_stack: Vec<Command>,
    live_erase: Option<LiveEraseSession>,
    pub revision: u64,
}

impl History {
    /// Records and applies a single added annotation.
    pub fn push(&mut self, edit: Edit) {
        self.commit_live_erase();
        let cmd = Command::Add(edit);
        cmd.execute(&mut self.edits);
        self.record_command(cmd);
    }

    /// Records and applies one or more annotations as ONE atomic undo/redo step,
    /// preserving their exact relative Z-order and returning the inserted index range.
    ///
    /// Returns `None` as a strict no-op when `edits` is empty or any item has
    /// non-finite geometry or negative shape dimensions.
    pub fn push_many(
        &mut self,
        edits: Vec<Edit>,
        kind: AddBatchKind,
    ) -> Option<std::ops::Range<usize>> {
        if edits.is_empty() || !edits.iter().all(Edit::has_finite_geometry) {
            return None;
        }
        self.commit_live_erase();
        let start = self.edits.len();
        let cmd = Command::AddMany { edits, kind };
        cmd.execute(&mut self.edits);
        let end = self.edits.len();
        self.record_command(cmd);
        Some(start..end)
    }

    /// Replaces the annotation at `index` in place as one atomic undo/redo step,
    /// preserving exact Z-order.
    ///
    /// Returns `false` as a strict no-op (leaving `edits`, undo/redo stacks,
    /// `revision`, and any active live-erase session untouched) when:
    /// - `index` is out of bounds,
    /// - the existing annotation at `index` is locked, or
    /// - `edit` contains non-finite geometry or negative shape dimensions.
    pub fn replace_edit(&mut self, index: usize, edit: Edit) -> bool {
        let Some(existing) = self.edits.get(index) else {
            return false;
        };
        if existing.is_locked() || !edit.has_finite_geometry() {
            return false;
        }
        self.commit_live_erase();
        let before = std::mem::replace(&mut self.edits[index], edit.clone());
        self.record_command(Command::Update {
            index,
            before,
            after: edit,
        });
        true
    }

    /// Replaces one or more annotations in place as one atomic undo/redo step,
    /// preserving exact Z-order.
    ///
    /// Returns `false` as a strict no-op (leaving `edits`, undo/redo stacks,
    /// `revision`, and any active live-erase session untouched) when:
    /// - `updates` is empty,
    /// - any index is duplicated or out of bounds,
    /// - any existing target annotation is locked, or
    /// - any replacement contains non-finite geometry or negative dimensions.
    pub fn replace_edits(&mut self, mut updates: Vec<(usize, Edit)>) -> bool {
        if updates.is_empty() {
            return false;
        }
        updates.sort_by_key(|(idx, _)| *idx);
        if !updates.windows(2).all(|w| w[0].0 < w[1].0) {
            return false;
        }
        for (idx, edit) in &updates {
            let Some(existing) = self.edits.get(*idx) else {
                return false;
            };
            if existing.is_locked() || !edit.has_finite_geometry() {
                return false;
            }
        }
        self.commit_live_erase();
        if updates.len() == 1 {
            let (index, edit) = updates.pop().unwrap();
            let before = std::mem::replace(&mut self.edits[index], edit.clone());
            self.record_command(Command::Update {
                index,
                before,
                after: edit,
            });
            return true;
        }
        let mut records = Vec::with_capacity(updates.len());
        for (index, edit) in updates {
            let before = std::mem::replace(&mut self.edits[index], edit.clone());
            records.push((index, before, edit));
        }
        self.record_command(Command::UpdateMany(records));
        true
    }

    /// Removes the annotation at `index` as one atomic undo/redo step,
    /// preserving exact Z-order on undo and keeping any removed text IDs
    /// reachable in history.
    ///
    /// Returns `false` as a strict no-op (leaving `edits`, undo/redo stacks,
    /// `revision`, and any active live-erase session untouched) when:
    /// - `index` is out of bounds, or
    /// - the annotation at `index` is locked.
    pub fn remove_edit(&mut self, index: usize) -> bool {
        self.remove_edits(&[index])
    }

    /// Removes one or more annotations at `indices` as one atomic undo/redo step,
    /// preserving exact Z-order on undo and keeping all removed text IDs
    /// reachable in history.
    ///
    /// Returns `false` as a strict no-op (leaving `edits`, undo/redo stacks,
    /// `revision`, and any active live-erase session untouched) when:
    /// - `indices` is empty,
    /// - any index is duplicated or out of bounds, or
    /// - any targeted annotation is locked.
    pub fn remove_edits(&mut self, indices: &[usize]) -> bool {
        if indices.is_empty() {
            return false;
        }
        let mut sorted = indices.to_vec();
        sorted.sort_unstable();
        if !sorted.windows(2).all(|w| w[0] < w[1]) {
            return false;
        }
        for &idx in &sorted {
            let Some(existing) = self.edits.get(idx) else {
                return false;
            };
            if existing.is_locked() {
                return false;
            }
        }
        self.commit_live_erase();
        let removed = if sorted.len() == 1 {
            let idx = sorted[0];
            vec![(idx, self.edits.remove(idx))]
        } else {
            let first = sorted[0];
            let mut removed = Vec::with_capacity(sorted.len());
            let mut write = first;
            let mut rem_pos = 0usize;
            for read in first..self.edits.len() {
                if rem_pos < sorted.len() && read == sorted[rem_pos] {
                    let edit = std::mem::replace(&mut self.edits[read], DUMMY_EDIT);
                    removed.push((read, edit));
                    rem_pos += 1;
                } else {
                    if write != read {
                        let kept = std::mem::replace(&mut self.edits[read], DUMMY_EDIT);
                        self.edits[write] = kept;
                    }
                    write += 1;
                }
            }
            self.edits.truncate(write);
            removed
        };
        self.record_command(Command::Delete(removed));
        true
    }

    /// Reorders unlocked annotations at `indices` on `page` to the front or back
    /// of that page's Z-order as one atomic undo/redo step, matching
    /// `moveAnnotationsInZOrder` in `src/annotations/selection.ts`:
    /// - Preserves stable relative order of both selected and unselected items on `page`.
    /// - Leaves every annotation on other pages completely untouched at its exact index.
    /// - Moves items in-place via a sparse index permutation without cloning any
    ///   `Edit` or `Stroke` payloads.
    /// - Returns the moved selection's new strictly ascending indices in `self.edits`.
    ///
    /// Strict no-op (returns `None`, leaving `edits`, undo/redo stacks, `revision`,
    /// and any active live-erase session untouched) when:
    /// - `indices` is empty, duplicated, or out of bounds,
    /// - any targeted annotation is not on `page` or is locked, or
    /// - the target page's order would not change (already at front/back).
    pub fn reorder_edits(
        &mut self,
        page: usize,
        indices: &[usize],
        position: ZOrderPosition,
    ) -> Option<Vec<usize>> {
        if indices.is_empty() {
            return None;
        }
        let mut selected = indices.to_vec();
        selected.sort_unstable();
        if !selected.windows(2).all(|w| w[0] < w[1]) {
            return None;
        }
        for &idx in &selected {
            let existing = self.edits.get(idx)?;
            if existing.page() != page || existing.is_locked() {
                return None;
            }
        }

        let mut page_slots = Vec::new();
        let mut rest_slots = Vec::new();
        let mut sel_pos = 0usize;
        for (idx, edit) in self.edits.iter().enumerate() {
            if edit.page() != page {
                continue;
            }
            page_slots.push(idx);
            if sel_pos < selected.len() && selected[sel_pos] == idx {
                sel_pos += 1;
            } else {
                rest_slots.push(idx);
            }
        }
        if sel_pos != selected.len() || rest_slots.is_empty() {
            return None;
        }

        let mut target_sources = Vec::with_capacity(page_slots.len());
        let new_selected = match position {
            ZOrderPosition::Front => {
                target_sources.extend_from_slice(&rest_slots);
                target_sources.extend_from_slice(&selected);
                page_slots[rest_slots.len()..].to_vec()
            }
            ZOrderPosition::Back => {
                target_sources.extend_from_slice(&selected);
                target_sources.extend_from_slice(&rest_slots);
                page_slots[..selected.len()].to_vec()
            }
        };

        let mut changed_slots = Vec::new();
        let mut changed_sources = Vec::new();
        for (&slot, &src) in page_slots.iter().zip(target_sources.iter()) {
            if slot != src {
                changed_slots.push(slot);
                changed_sources.push(src);
            }
        }
        if changed_slots.is_empty() {
            return None;
        }

        let mut forward = Vec::with_capacity(changed_slots.len());
        for src in changed_sources {
            let pos = changed_slots.binary_search(&src).ok()?;
            forward.push(pos);
        }

        self.commit_live_erase();
        let cmd = Command::Reorder {
            page,
            position,
            moved_count: selected.len(),
            slots: changed_slots,
            forward,
        };
        cmd.execute(&mut self.edits);
        self.record_command(cmd);
        Some(new_selected)
    }

    /// Locks or unlocks one or more annotations at `indices` in place as ONE
    /// atomic undo/redo step, preserving exact Z-order, geometry, style, and
    /// text box IDs without cloning any `Edit` or `Stroke` payloads.
    ///
    /// Strict no-op (returns `false`, leaving `edits`, undo/redo stacks,
    /// `revision`, and any active live-erase session untouched) when:
    /// - `indices` is empty, duplicated, or out of bounds, or
    /// - every targeted annotation already has `is_locked() == locked`.
    pub fn set_edits_locked(&mut self, indices: &[usize], locked: bool) -> bool {
        if indices.is_empty() {
            return false;
        }
        let mut sorted = indices.to_vec();
        sorted.sort_unstable();
        if !sorted.windows(2).all(|w| w[0] < w[1]) {
            return false;
        }
        let mut items = Vec::with_capacity(sorted.len());
        let mut page = 0usize;
        for &idx in &sorted {
            let Some(existing) = self.edits.get(idx) else {
                return false;
            };
            if items.is_empty() {
                page = existing.page();
            }
            let prev = existing.is_locked();
            if prev != locked {
                items.push((idx, prev));
            }
        }
        if items.is_empty() {
            return false;
        }
        self.commit_live_erase();
        let cmd = Command::SetLocked {
            page,
            locked,
            items,
        };
        cmd.execute(&mut self.edits);
        self.record_command(cmd);
        true
    }

    /// Replaces one or more unlocked annotations at `remove_indices` on
    /// `replacement.page()` with a single `replacement` edit in ONE atomic
    /// undo/redo step, preserving Z-order relative to surrounding annotations
    /// (inserting at the topmost removed index's compacted slot) and restoring
    /// every removed edit to its exact original index on undo.
    ///
    /// Strict no-op (returns `false`) when `remove_indices` is empty, has
    /// duplicates or out-of-bounds entries, targets a locked edit or another
    /// page, or `replacement` has non-finite geometry.
    pub fn replace_edits_with_single(
        &mut self,
        remove_indices: &[usize],
        replacement: Edit,
    ) -> bool {
        if remove_indices.is_empty() || !replacement.has_finite_geometry() {
            return false;
        }
        let mut sorted = remove_indices.to_vec();
        sorted.sort_unstable();
        if !sorted.windows(2).all(|w| w[0] < w[1]) {
            return false;
        }
        let target_page = replacement.page();
        for &idx in &sorted {
            let Some(existing) = self.edits.get(idx) else {
                return false;
            };
            if existing.is_locked() || existing.page() != target_page {
                return false;
            }
        }
        self.commit_live_erase();
        let insert_at = sorted[sorted.len() - 1] - (sorted.len() - 1);
        let removed: Vec<(usize, Edit)> = sorted
            .iter()
            .map(|&idx| (idx, self.edits[idx].clone()))
            .collect();
        let cmd = Command::ReplaceAt {
            removed,
            insert_at,
            replacement,
        };
        cmd.execute(&mut self.edits);
        self.record_command(cmd);
        true
    }

    /// Two-step draw-and-hold commit (`INK-05`) that also connects the snapped
    /// line/arrow with existing unlocked same-page annotations at `remove_indices`:
    /// - Step 1: adds `raw_stroke`
    /// - Step 2: atomically replaces `remove_indices` + `raw_stroke` with `merged`
    ///   at the topmost connected edit's compacted Z-order slot.
    ///
    /// Undo #1 reverts to `raw_stroke` + exact original separate lines;
    /// Undo #2 removes `raw_stroke` completely.
    pub fn push_hold_connected_shape(
        &mut self,
        raw_stroke: Stroke,
        remove_indices: &[usize],
        merged: ShapeStroke,
    ) -> bool {
        let replacement = Edit::Shape(merged);
        if remove_indices.is_empty() || !replacement.has_finite_geometry() {
            return false;
        }
        let mut sorted = remove_indices.to_vec();
        sorted.sort_unstable();
        if !sorted.windows(2).all(|w| w[0] < w[1]) {
            return false;
        }
        let target_page = replacement.page();
        for &idx in &sorted {
            let Some(existing) = self.edits.get(idx) else {
                return false;
            };
            if existing.is_locked() || existing.page() != target_page {
                return false;
            }
        }
        self.commit_live_erase();
        let raw_edit = Edit::Ink(raw_stroke);
        let raw_idx = self.edits.len();
        let add_cmd = Command::Add(raw_edit.clone());
        add_cmd.execute(&mut self.edits);
        self.record_command(add_cmd);

        let insert_at = sorted[sorted.len() - 1] - (sorted.len() - 1);
        let mut removed: Vec<(usize, Edit)> = sorted
            .iter()
            .map(|&idx| (idx, self.edits[idx].clone()))
            .collect();
        removed.push((raw_idx, raw_edit));

        let replace_cmd = Command::ReplaceAt {
            removed,
            insert_at,
            replacement,
        };
        replace_cmd.execute(&mut self.edits);
        self.record_command(replace_cmd);
        true
    }

    /// Two-step draw-and-hold commit (`INK-05`):
    /// - Step 1: adds `raw_stroke`
    /// - Step 2: replaces `raw_stroke` with `shape`
    ///
    /// Undo #1 reverts the snap back to the original hand-drawn ink stroke;
    /// Undo #2 removes the stroke completely.
    pub fn push_hold_shape(&mut self, raw_stroke: Stroke, shape: ShapeStroke) {
        self.commit_live_erase();
        let raw_edit = Edit::Ink(raw_stroke);
        let idx = self.edits.len();
        let add_cmd = Command::Add(raw_edit.clone());
        add_cmd.execute(&mut self.edits);
        self.record_command(add_cmd);

        let replace_cmd = Command::Replace {
            removed: vec![(idx, raw_edit)],
            added: vec![Edit::Shape(shape)],
        };
        replace_cmd.execute(&mut self.edits);
        self.record_command(replace_cmd);
    }

    /// Starts a live drag-erase gesture without cloning document edits.
    pub fn begin_live_erase(&mut self) {
        if self.live_erase.is_none() {
            self.live_erase = Some(LiveEraseSession {
                initial_len: self.edits.len(),
                removed_orig: Vec::new(),
                modified: false,
            });
        }
    }

    /// Applies an eraser sweep batch directly to `self.edits` on `page` for
    /// instant live visual feedback. Returns `true` if any annotation changed.
    pub fn apply_live_erase(
        &mut self,
        page: usize,
        points: &[Vec2],
        radius: f32,
        mode: EraserMode,
    ) -> bool {
        if points.is_empty() || self.edits.is_empty() {
            return false;
        }
        self.begin_live_erase();

        // Gather indices & lightweight references to annotations on `page`.
        let mut page_indices = Vec::new();
        let mut targets = Vec::new();
        for (i, edit) in self.edits.iter().enumerate() {
            if edit.page() != page {
                continue;
            }
            let target = match edit {
                Edit::Ink(s) => EraserTarget::Stroke(s),
                Edit::Shape(s) => EraserTarget::Shape(s),
                Edit::Text {
                    x,
                    y,
                    locked,
                    rotation,
                    card,
                    ..
                } => EraserTarget::Box {
                    bbox: PageRect {
                        x: *x,
                        y: *y,
                        width: Card::size(card.as_deref()).0,
                        height: Card::size(card.as_deref()).1,
                    },
                    locked: *locked,
                    rotation: *rotation,
                },
            };
            page_indices.push(i);
            targets.push(target);
        }

        let eval = evaluate_eraser_batch(points, radius, mode, &targets);
        if eval.is_empty() {
            return false;
        }

        let Some(session) = self.live_erase.as_mut() else {
            return false;
        };
        let surviving_orig_count = session.surviving_orig_count();

        if eval.remove_indices.len() == 1 {
            let global_idx = page_indices[eval.remove_indices[0]];
            let removed = self.edits.remove(global_idx);
            if global_idx < surviving_orig_count {
                let (insert_pos, orig_idx) =
                    map_current_to_original_idx(&session.removed_orig, global_idx);
                session.removed_orig.insert(insert_pos, (orig_idx, removed));
            }
        } else if !eval.remove_indices.is_empty() {
            let global_indices: Vec<usize> = eval
                .remove_indices
                .iter()
                .map(|&rel| page_indices[rel])
                .collect();
            let first_remove = global_indices[0];
            let mut newly_removed_orig: Vec<(usize, Edit)> = Vec::new();
            let mut write = first_remove;
            let mut rem_pos = 0usize;

            for read in first_remove..self.edits.len() {
                if rem_pos < global_indices.len() && read == global_indices[rem_pos] {
                    let removed = std::mem::replace(&mut self.edits[read], DUMMY_EDIT);
                    if read < surviving_orig_count {
                        let (_, orig_idx) =
                            map_current_to_original_idx(&session.removed_orig, read);
                        newly_removed_orig.push((orig_idx, removed));
                    }
                    rem_pos += 1;
                } else {
                    if write != read {
                        let kept = std::mem::replace(&mut self.edits[read], DUMMY_EDIT);
                        self.edits[write] = kept;
                    }
                    write += 1;
                }
            }
            self.edits.truncate(write);

            if !newly_removed_orig.is_empty() {
                merge_sorted_removed(&mut session.removed_orig, newly_removed_orig);
            }
        }

        for stroke in eval.added_strokes {
            self.edits.push(Edit::Ink(stroke));
        }

        session.modified = true;
        self.revision += 1;
        true
    }

    /// Commits an active live drag-erase gesture as ONE single sparse undo step.
    /// Returns `true` if the gesture mutated the document.
    pub fn commit_live_erase(&mut self) -> bool {
        let Some(session) = self.live_erase.take() else {
            return false;
        };
        if !session.modified {
            return false;
        }

        let surviving_orig_count = session.surviving_orig_count().min(self.edits.len());
        let removed = session.removed_orig;
        let added: Vec<Edit> = self.edits[surviving_orig_count..].to_vec();

        if removed.is_empty() && added.is_empty() {
            return false;
        }
        self.record_command(Command::Replace { removed, added });
        true
    }

    /// Cancels an active live drag-erase gesture, restoring the exact pre-drag state.
    pub fn cancel_live_erase(&mut self) {
        if let Some(session) = self.live_erase.take()
            && session.modified
        {
            let surviving_orig_count = session.surviving_orig_count().min(self.edits.len());
            self.edits.truncate(surviving_orig_count);
            reinsert_sorted_owned(&mut self.edits, session.removed_orig);
            self.revision += 1;
        }
    }

    #[inline]
    pub fn is_erasing(&self) -> bool {
        self.live_erase.is_some()
    }

    pub fn undo(&mut self) {
        self.cancel_live_erase();
        if let Some(cmd) = self.undo_stack.pop() {
            cmd.undo(&mut self.edits);
            self.redo_stack.push(cmd);
            self.revision += 1;
        }
    }

    pub fn redo(&mut self) {
        self.cancel_live_erase();
        if let Some(cmd) = self.redo_stack.pop() {
            cmd.execute(&mut self.edits);
            self.undo_stack.push(cmd);
            self.revision += 1;
        }
    }

    #[inline]
    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    #[inline]
    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    /// Returns a chronological summary of all undo + redo steps for the History sidebar tab.
    pub fn timeline(&self) -> Vec<HistoryEntry> {
        let current = self.undo_stack.len();
        let mut out = Vec::with_capacity(self.undo_stack.len() + self.redo_stack.len());
        for (i, cmd) in self.undo_stack.iter().enumerate() {
            let (label, page) = cmd.summary();
            let step = i + 1;
            out.push(HistoryEntry {
                target_step: step,
                label,
                page,
                active: step == current,
                undone: false,
            });
        }
        for (i, cmd) in self.redo_stack.iter().rev().enumerate() {
            let (label, page) = cmd.summary();
            let step = current + i + 1;
            out.push(HistoryEntry {
                target_step: step,
                label,
                page,
                active: false,
                undone: true,
            });
        }
        out
    }

    /// Moves history to an exact `target_step` (`0..=undo_len + redo_len`) by stepping undo/redo.
    pub fn jump_to_step(&mut self, target_step: usize) {
        self.cancel_live_erase();
        let max_step = self.undo_stack.len() + self.redo_stack.len();
        let target = target_step.min(max_step);
        while self.undo_stack.len() > target {
            self.undo();
        }
        while self.undo_stack.len() < target {
            self.redo();
        }
    }

    /// Document is dirty when it currently contains edits or uncommitted undo history.
    #[inline]
    pub fn is_dirty(&self) -> bool {
        !self.edits.is_empty() || self.live_erase.as_ref().is_some_and(|s| s.modified)
    }

    /// Collects all `Text` edit IDs reachable in current edits or undo/redo stacks
    /// so GPUI `TextBox` entities survive erasing + undo + redo without losing text.
    pub fn reachable_text_ids(&self) -> HashSet<u64> {
        let mut ids = HashSet::new();
        for edit in &self.edits {
            if let Some(id) = edit.text_id() {
                ids.insert(id);
            }
        }
        for cmd in &self.undo_stack {
            cmd.collect_text_ids(&mut ids);
        }
        for cmd in &self.redo_stack {
            cmd.collect_text_ids(&mut ids);
        }
        if let Some(session) = &self.live_erase {
            for (_, edit) in &session.removed_orig {
                if let Some(id) = edit.text_id() {
                    ids.insert(id);
                }
            }
        }
        ids
    }

    fn record_command(&mut self, cmd: Command) {
        self.undo_stack.push(cmd);
        self.redo_stack.clear();
        if self.undo_stack.len() > MAX_HISTORY_STEPS {
            self.undo_stack.remove(0);
        }
        self.revision += 1;
    }
}

/// Maps a surviving original item's current index in `edits[0..surviving_orig_count]`
/// to `(insert_pos_in_removed_orig, original_pre_gesture_index)` in O(log k).
#[inline]
fn map_current_to_original_idx(removed_orig: &[(usize, Edit)], cur_idx: usize) -> (usize, usize) {
    let mut lo = 0usize;
    let mut hi = removed_orig.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if removed_orig[mid].0 - mid <= cur_idx {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    (lo, cur_idx + lo)
}

/// Merges two strictly ascending `(orig_idx, Edit)` lists in O(k) without cloning.
fn merge_sorted_removed(existing: &mut Vec<(usize, Edit)>, added: Vec<(usize, Edit)>) {
    if existing.is_empty() {
        *existing = added;
        return;
    }
    let old = std::mem::take(existing);
    let mut merged = Vec::with_capacity(old.len() + added.len());
    let mut a = old.into_iter().peekable();
    let mut b = added.into_iter().peekable();
    while let (Some(pa), Some(pb)) = (a.peek(), b.peek()) {
        if pa.0 <= pb.0 {
            merged.push(a.next().unwrap());
        } else {
            merged.push(b.next().unwrap());
        }
    }
    merged.extend(a);
    merged.extend(b);
    *existing = merged;
}

/// Removes items at strictly ascending indices in a single O(N) compaction pass
/// (falling back safely if indices are unsorted or out of range).
fn remove_at_sorted_indices(edits: &mut Vec<Edit>, indices: impl Iterator<Item = usize>) {
    let idx_vec: Vec<usize> = indices.collect();
    if idx_vec.is_empty() {
        return;
    }
    if idx_vec.len() == 1 {
        let idx = idx_vec[0];
        if idx < edits.len() {
            edits.remove(idx);
        }
        return;
    }
    let valid_sorted = idx_vec.windows(2).all(|w| w[0] < w[1])
        && idx_vec.last().is_some_and(|&last| last < edits.len());
    if !valid_sorted {
        for &idx in idx_vec.iter().rev() {
            if idx < edits.len() {
                edits.remove(idx);
            }
        }
        return;
    }

    let first = idx_vec[0];
    let mut write = first;
    let mut rem_pos = 0usize;
    for read in first..edits.len() {
        if rem_pos < idx_vec.len() && read == idx_vec[rem_pos] {
            let _ = std::mem::replace(&mut edits[read], DUMMY_EDIT);
            rem_pos += 1;
        } else {
            if write != read {
                let kept = std::mem::replace(&mut edits[read], DUMMY_EDIT);
                edits[write] = kept;
            }
            write += 1;
        }
    }
    edits.truncate(write);
}

#[inline]
fn is_valid_reinsert_layout(old_len: usize, indices: &[(usize, Edit)]) -> bool {
    let new_len = old_len + indices.len();
    indices.windows(2).all(|w| w[0].0 < w[1].0)
        && indices.last().is_some_and(|last| last.0 < new_len)
}

/// Reinserts owned `(orig_idx, Edit)` pairs in O(N) via a single backward merge pass.
fn reinsert_sorted_owned(edits: &mut Vec<Edit>, mut removed: Vec<(usize, Edit)>) {
    if removed.is_empty() {
        return;
    }
    if removed.len() == 1 {
        let (idx, edit) = removed.pop().unwrap();
        let pos = idx.min(edits.len());
        edits.insert(pos, edit);
        return;
    }
    let old_len = edits.len();
    if !is_valid_reinsert_layout(old_len, &removed) {
        for (idx, edit) in removed {
            let pos = idx.min(edits.len());
            edits.insert(pos, edit);
        }
        return;
    }
    let add_len = removed.len();
    let new_len = old_len + add_len;
    edits.resize_with(new_len, || DUMMY_EDIT);

    let mut write = new_len;
    let mut src = old_len;
    let mut rem = add_len;
    while rem > 0 {
        write -= 1;
        if removed[rem - 1].0 == write {
            rem -= 1;
            edits[write] = std::mem::replace(&mut removed[rem].1, DUMMY_EDIT);
        } else {
            src -= 1;
            edits.swap(write, src);
        }
    }
}

/// Reinserts cloned `(orig_idx, Edit)` pairs in O(N) via a single backward merge pass.
fn reinsert_sorted_cloned(edits: &mut Vec<Edit>, removed: &[(usize, Edit)]) {
    if removed.is_empty() {
        return;
    }
    if removed.len() == 1 {
        let (idx, edit) = &removed[0];
        let pos = (*idx).min(edits.len());
        edits.insert(pos, edit.clone());
        return;
    }
    let old_len = edits.len();
    if !is_valid_reinsert_layout(old_len, removed) {
        for (idx, edit) in removed {
            let pos = (*idx).min(edits.len());
            edits.insert(pos, edit.clone());
        }
        return;
    }
    let add_len = removed.len();
    let new_len = old_len + add_len;
    edits.resize_with(new_len, || DUMMY_EDIT);

    let mut write = new_len;
    let mut src = old_len;
    let mut rem = add_len;
    while rem > 0 {
        write -= 1;
        if removed[rem - 1].0 == write {
            rem -= 1;
            edits[write] = removed[rem].1.clone();
        } else {
            src -= 1;
            edits.swap(write, src);
        }
    }
}

/// Applies a sparse slot permutation in-place via cycle decomposition with zero
/// `Edit` / `Stroke` cloning: after this call, `edits[slots[j]]` holds the item
/// previously at `edits[slots[forward[j]]]`.
fn apply_slot_permutation(edits: &mut [Edit], slots: &[usize], forward: &[usize]) {
    let n = slots.len();
    if n <= 1 || forward.len() != n {
        return;
    }
    if slots.iter().any(|&idx| idx >= edits.len()) || forward.iter().any(|&src| src >= n) {
        return;
    }
    let mut visited = vec![false; n];
    for start in 0..n {
        if visited[start] || forward[start] == start {
            visited[start] = true;
            continue;
        }
        let saved = std::mem::replace(&mut edits[slots[start]], DUMMY_EDIT);
        let mut cur = start;
        loop {
            visited[cur] = true;
            let next = forward[cur];
            if next == start {
                edits[slots[cur]] = saved;
                break;
            }
            edits[slots[cur]] = std::mem::replace(&mut edits[slots[next]], DUMMY_EDIT);
            cur = next;
        }
    }
}

/// Applies the exact inverse of [`apply_slot_permutation`] in-place without cloning.
fn apply_inverse_slot_permutation(edits: &mut [Edit], slots: &[usize], forward: &[usize]) {
    let n = slots.len();
    if n <= 1 || forward.len() != n {
        return;
    }
    if forward.iter().any(|&src| src >= n) {
        return;
    }
    let mut inverse = vec![0usize; n];
    for (dst, &src) in forward.iter().enumerate() {
        inverse[src] = dst;
    }
    apply_slot_permutation(edits, slots, &inverse);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::{FittedShape, PenMode, SmoothingPreset, StrokeKind, StrokePoint};
    use crate::input::{PressureCurve, PressureStrength};

    fn sample_stroke(x0: f32, x1: f32, y: f32) -> Stroke {
        Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            3.0,
            0x4f46e5,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(x0, y, 0.5),
                StrokePoint::new((x0 + x1) * 0.5, y, 0.5),
                StrokePoint::new(x1, y, 0.5),
            ],
        )
    }

    #[test]
    fn replacing_an_undone_item_invalidates_redo() {
        let mut h = History::default();
        let item = Edit::Text {
            card: None,
            id: 0,
            page: 2,
            x: 1.0,
            y: 2.0,
            locked: false,
            rotation: 0.0,
        };
        h.push(item.clone());
        h.undo();
        h.redo();
        h.undo();
        assert!(h.edits.is_empty() && h.can_redo());
        h.push(item);
        assert!(!h.can_redo());
        assert_eq!(h.revision, 5);
    }

    #[test]
    fn eraser_drag_commits_as_one_atomic_undo_step_and_restores_exact_z_order() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 20.0)));
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 50.0)));
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 80.0)));
        assert_eq!(h.edits.len(), 3);

        // One drag sweeps across BOTH stroke 0 (y=20) and stroke 1 (y=50).
        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(50.0, 20.0)], 10.0, EraserMode::Stroke));
        assert!(h.apply_live_erase(0, &[Vec2::new(50.0, 50.0)], 10.0, EraserMode::Stroke));
        assert_eq!(h.edits.len(), 1);
        assert!(h.commit_live_erase());

        // ONE undo restores BOTH erased strokes in exact original order!
        h.undo();
        assert_eq!(h.edits.len(), 3);
        let ys: Vec<f32> = h
            .edits
            .iter()
            .map(|e| match e {
                Edit::Ink(s) => s.points()[0].y,
                _ => -1.0,
            })
            .collect();
        assert_eq!(ys, vec![20.0, 50.0, 80.0]);

        // ONE redo re-applies the whole erase gesture.
        h.redo();
        assert_eq!(h.edits.len(), 1);
    }

    #[test]
    fn draw_and_hold_supports_two_step_undo_back_to_raw_ink_then_empty() {
        let mut h = History::default();
        let raw = sample_stroke(10.0, 110.0, 40.0);
        let shape = ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(10.0, 40.0),
                p1: Vec2::new(110.0, 40.0),
            },
            color: 0x4f46e5,
            width: 3.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        };
        h.push_hold_shape(raw, shape);
        assert!(matches!(h.edits.as_slice(), [Edit::Shape(_)]));

        // Undo #1 -> restores original raw freehand stroke.
        h.undo();
        assert!(matches!(h.edits.as_slice(), [Edit::Ink(_)]));

        // Undo #2 -> removes stroke completely.
        h.undo();
        assert!(h.edits.is_empty());

        // Redo #1 -> raw stroke, Redo #2 -> snapped shape.
        h.redo();
        assert!(matches!(h.edits.as_slice(), [Edit::Ink(_)]));
        h.redo();
        assert!(matches!(h.edits.as_slice(), [Edit::Shape(_)]));
    }

    #[test]
    fn cancel_live_erase_rolls_back_all_in_flight_deletions() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 30.0)));
        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(50.0, 30.0)], 12.0, EraserMode::Stroke));
        assert!(h.edits.is_empty());

        h.cancel_live_erase();
        assert_eq!(h.edits.len(), 1);
        assert!(!h.can_redo());
    }

    #[test]
    fn live_erase_miss_and_first_edit_commit_use_sparse_deltas_without_cloning_suffix() {
        let mut h = History::default();
        for i in 0..400 {
            let page = i % 8;
            let y = 20.0 + (i / 8) as f32 * 20.0;
            h.push(Edit::Ink(Stroke::from_parts(
                page,
                StrokeKind::Pen(PenMode::Basic),
                3.0,
                0x111827,
                1.0,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                vec![
                    StrokePoint::new(10.0, y, 0.5),
                    StrokePoint::new(110.0, y, 0.5),
                    StrokePoint::new(210.0, y, 0.5),
                ],
            )));
        }

        // Record heap pointers of every stroke's point buffer.
        let ptrs_before: Vec<*const StrokePoint> = h
            .edits
            .iter()
            .map(|e| match e {
                Edit::Ink(s) => s.points().as_ptr(),
                _ => unreachable!(),
            })
            .collect();

        // Push & undo a dummy text item so redo_stack is non-empty.
        h.push(Edit::Text {
            card: None,
            id: 999,
            page: 0,
            x: 500.0,
            y: 500.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());
        let rev_before_miss = h.revision;

        // 1. Live erase MISS on empty space must not clone edits, mutate revision, or clear redo.
        h.begin_live_erase();
        assert!(!h.apply_live_erase(0, &[Vec2::new(500.0, 500.0)], 10.0, EraserMode::Pixel));
        assert!(!h.commit_live_erase());
        assert_eq!(h.revision, rev_before_miss);
        assert!(h.can_redo());
        for (i, edit) in h.edits.iter().enumerate() {
            let Edit::Ink(s) = edit else { unreachable!() };
            assert_eq!(s.points().as_ptr(), ptrs_before[i]);
        }

        // 2. Erase ONLY edit #0 (first edit!) -> sparse command stores ONLY 1 removed, 0 added!
        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(100.0, 20.0)], 6.0, EraserMode::Stroke));
        assert!(h.commit_live_erase());
        assert_eq!(h.edits.len(), 399);

        match h.undo_stack.last().expect("commit command") {
            Command::Replace { removed, added } => {
                assert_eq!(
                    removed.len(),
                    1,
                    "must not duplicate untouched suffix into removed"
                );
                assert_eq!(removed[0].0, 0);
                assert!(
                    added.is_empty(),
                    "must not duplicate untouched suffix into added"
                );
            }
            other => panic!("expected sparse Command::Replace, got {other:?}"),
        }

        // All 399 untouched strokes kept their exact original Vec<StrokePoint> heap buffers!
        for i in 0..399 {
            let Edit::Ink(s) = &h.edits[i] else {
                unreachable!()
            };
            assert_eq!(s.points().as_ptr(), ptrs_before[i + 1]);
        }

        // Undo restores edit #0 at index 0 and keeps all 399 untouched pointers identical.
        h.undo();
        assert_eq!(h.edits.len(), 400);
        for i in 1..400 {
            let Edit::Ink(s) = &h.edits[i] else {
                unreachable!()
            };
            assert_eq!(s.points().as_ptr(), ptrs_before[i]);
        }
    }

    #[test]
    fn successive_pixel_cuts_and_deletes_in_one_gesture_record_minimal_delta() {
        let mut h = History::default();
        // Edit 0: long horizontal stroke on page 0 at y=40.
        h.push(Edit::Ink(sample_stroke(0.0, 200.0, 40.0)));
        // Edits 1..50: untouched strokes on other pages/rows.
        for i in 1..50 {
            h.push(Edit::Ink(sample_stroke(0.0, 200.0, 80.0 + i as f32 * 25.0)));
        }

        // Single gesture:
        // 1) Pixel-slice edit 0 at x=60 -> two new sub-strokes
        // 2) Pixel-slice the right sub-stroke at x=140 -> three sub-strokes total
        // 3) Stroke-erase the middle sub-stroke at x=100 -> two surviving sub-strokes
        // 4) Stroke-erase original edit 25 (y = 80 + 25*25 = 705)
        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(60.0, 40.0)], 8.0, EraserMode::Pixel));
        assert!(h.apply_live_erase(0, &[Vec2::new(140.0, 40.0)], 8.0, EraserMode::Pixel));
        assert!(h.apply_live_erase(0, &[Vec2::new(100.0, 40.0)], 8.0, EraserMode::Stroke));
        assert!(h.apply_live_erase(0, &[Vec2::new(100.0, 705.0)], 8.0, EraserMode::Stroke));
        assert!(h.commit_live_erase());

        // Sparse command should contain ONLY original edits (0, 25) and the 2 surviving slices!
        match h.undo_stack.last().expect("commit command") {
            Command::Replace { removed, added } => {
                let removed_indices: Vec<usize> = removed.iter().map(|(i, _)| *i).collect();
                assert_eq!(removed_indices, vec![0, 25]);
                assert_eq!(added.len(), 2);
            }
            other => panic!("expected Command::Replace, got {other:?}"),
        }

        // Atomic undo restores all 50 original edits in exact Z-order.
        h.undo();
        assert_eq!(h.edits.len(), 50);
        let Edit::Ink(s0) = &h.edits[0] else {
            unreachable!()
        };
        assert!((s0.points()[0].y - 40.0).abs() < 1e-4);
        let Edit::Ink(s25) = &h.edits[25] else {
            unreachable!()
        };
        assert!((s25.points()[0].y - 705.0).abs() < 1e-4);

        // Atomic redo replays the entire multi-step gesture.
        h.redo();
        assert_eq!(h.edits.len(), 50); // 48 untouched originals + 2 surviving slices.
    }

    #[test]
    fn replace_edit_is_atomic_single_step_undo_redo_preserving_z_order() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 20.0)));
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 10.0,
                    y: 40.0,
                    width: 60.0,
                    height: 30.0,
                },
            },
            color: 0x4f46e5,
            width: 3.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        h.push(Edit::Text {
            card: None,
            id: 77,
            page: 0,
            x: 15.0,
            y: 100.0,
            locked: false,
            rotation: 0.0,
        });
        let ptr_bottom = match &h.edits[0] {
            Edit::Ink(s) => s.points().as_ptr(),
            _ => unreachable!(),
        };

        let moved_mid = h.edits[1].translated(25.0, -10.0);
        let rev_before = h.revision;
        assert!(h.replace_edit(1, moved_mid));
        assert_eq!(h.revision, rev_before + 1);
        assert_eq!(h.edits.len(), 3);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(h.edits[2], Edit::Text { id: 77, .. }));
        if let Edit::Ink(s) = &h.edits[0] {
            assert_eq!(s.points().as_ptr(), ptr_bottom);
        }
        if let Edit::Shape(s) = &h.edits[1] {
            assert_eq!(
                s.shape,
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 35.0,
                        y: 30.0,
                        width: 60.0,
                        height: 30.0,
                    }
                }
            );
        } else {
            panic!("expected Edit::Shape at index 1");
        }

        // Single undo restores original geometry at exact index 1.
        h.undo();
        assert_eq!(h.edits.len(), 3);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(h.edits[2], Edit::Text { id: 77, .. }));
        if let Edit::Shape(s) = &h.edits[1] {
            assert_eq!(
                s.shape,
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 10.0,
                        y: 40.0,
                        width: 60.0,
                        height: 30.0,
                    }
                }
            );
        } else {
            panic!("expected Edit::Shape at index 1 after undo");
        }

        // Single redo re-applies translated geometry at exact index 1.
        h.redo();
        if let Edit::Shape(s) = &h.edits[1] {
            assert_eq!(
                s.shape,
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 35.0,
                        y: 30.0,
                        width: 60.0,
                        height: 30.0,
                    }
                }
            );
        } else {
            panic!("expected Edit::Shape at index 1 after redo");
        }

        let timeline = h.timeline();
        assert_eq!(timeline.last().unwrap().label, "Edit Snapped shape");
        assert!(h.reachable_text_ids().contains(&77));
    }

    #[test]
    fn replace_edit_rejects_locked_edits_and_invalid_inputs_as_strict_noop() {
        let mut h = History::default();
        let mut locked_stroke = sample_stroke(10.0, 90.0, 20.0);
        locked_stroke.locked = true;
        h.push(Edit::Ink(locked_stroke));
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(0.0, 0.0),
                p1: Vec2::new(50.0, 0.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: true,
            rotation: 0.0,
        }));
        h.push(Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 20.0,
            locked: true,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 2,
            page: 0,
            x: 30.0,
            y: 40.0,
            locked: false,
            rotation: 0.0,
        });
        // Create a redo entry so we verify failed replace_edit does not clear redo_stack.
        h.push(Edit::Text {
            card: None,
            id: 3,
            page: 0,
            x: 50.0,
            y: 60.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let rev = h.revision;
        let undo_len = h.undo_stack.len();

        // Locked Ink / Shape / Text must all be rejected.
        assert!(!h.replace_edit(0, h.edits[0].translated(10.0, 10.0)));
        assert!(!h.replace_edit(1, h.edits[1].translated(10.0, 10.0)));
        assert!(!h.replace_edit(
            2,
            Edit::Text {
                card: None,
                id: 1,
                page: 0,
                x: 99.0,
                y: 99.0,
                locked: false,
                rotation: 0.0,
            }
        ));

        // Out-of-bounds indices must be rejected.
        assert!(!h.replace_edit(4, h.edits[3].translated(5.0, 5.0)));
        assert!(!h.replace_edit(usize::MAX, h.edits[3].translated(5.0, 5.0)));

        // Non-finite geometry and negative shape dimensions must be rejected.
        assert!(!h.replace_edit(
            3,
            Edit::Text {
                card: None,
                id: 2,
                page: 0,
                x: f32::NAN,
                y: 40.0,
                locked: false,
                rotation: 0.0,
            }
        ));
        assert!(!h.replace_edit(
            3,
            Edit::Shape(ShapeStroke {
                page: 0,
                shape: FittedShape::Ellipse {
                    cx: 10.0,
                    cy: 10.0,
                    rx: -5.0,
                    ry: 10.0,
                },
                color: 0x111827,
                width: 2.0,
                opacity: 1.0,
                style: Default::default(),
                locked: false,
                rotation: 0.0,
            })
        ));

        assert_eq!(h.revision, rev);
        assert_eq!(h.undo_stack.len(), undo_len);
        assert!(h.can_redo());
        assert!(
            matches!(h.edits[2], Edit::Text { x, y, locked: true, .. } if x == 10.0 && y == 20.0)
        );
        assert!(matches!(h.edits[3], Edit::Text { x, y, .. } if x == 30.0 && y == 40.0));
    }

    #[test]
    fn replace_edit_preserves_text_ids_and_clears_redo_on_success() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 10,
            page: 0,
            x: 10.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 20,
            page: 0,
            x: 30.0,
            y: 40.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let moved = h.edits[0].translated(50.0, -5.0);
        assert!(h.replace_edit(0, moved));
        assert!(!h.can_redo());
        assert!(h.reachable_text_ids().contains(&10));
        assert!(matches!(h.edits[0], Edit::Text { id: 10, x, y, .. } if x == 60.0 && y == 15.0));

        h.undo();
        assert!(h.reachable_text_ids().contains(&10));
        assert!(matches!(h.edits[0], Edit::Text { id: 10, x, y, .. } if x == 10.0 && y == 20.0));
    }

    #[test]
    fn replace_edit_composes_cleanly_with_live_erase_sessions() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 20.0)));
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 60.0)));

        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(50.0, 20.0)], 10.0, EraserMode::Stroke));
        assert_eq!(h.edits.len(), 1);

        // Invalid replace_edit must NOT commit or disturb the active live_erase session.
        assert!(!h.replace_edit(99, h.edits[0].translated(5.0, 5.0)));
        assert!(h.is_erasing());

        // Valid replace_edit commits live_erase first, then applies update atomically.
        let moved = h.edits[0].translated(0.0, 25.0);
        assert!(h.replace_edit(0, moved));
        assert!(!h.is_erasing());
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].y - 85.0).abs() < 1e-4));

        // Undo #1 reverts the replace_edit -> surviving stroke back at y=60.
        h.undo();
        assert_eq!(h.edits.len(), 1);
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].y - 60.0).abs() < 1e-4));

        // Undo #2 reverts the committed live erase -> both strokes restored in Z-order.
        h.undo();
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].y - 20.0).abs() < 1e-4));
        assert!(matches!(&h.edits[1], Edit::Ink(s) if (s.points()[0].y - 60.0).abs() < 1e-4));
    }

    #[test]
    fn remove_edit_is_atomic_single_step_undo_redo_preserving_z_order_and_text_ids() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 20.0)));
        h.push(Edit::Text {
            card: None,
            id: 42,
            page: 1,
            x: 25.0,
            y: 35.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Shape(ShapeStroke {
            page: 1,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 10.0,
                    y: 80.0,
                    width: 60.0,
                    height: 30.0,
                },
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        }));
        let ptr_bottom = match &h.edits[0] {
            Edit::Ink(s) => s.points().as_ptr(),
            _ => unreachable!(),
        };

        let rev_before = h.revision;
        assert!(h.remove_edit(1));
        assert_eq!(h.revision, rev_before + 1);
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(h.edits[1], Edit::Shape(_)));
        if let Edit::Ink(s) = &h.edits[0] {
            assert_eq!(s.points().as_ptr(), ptr_bottom);
        }
        // Removed TextBox ID must stay reachable for undo.
        assert!(h.reachable_text_ids().contains(&42));
        let timeline = h.timeline();
        let last = timeline.last().unwrap();
        assert_eq!(last.label, "Delete Text box");
        assert_eq!(last.page, 1);

        // Single undo restores the deleted text box at exact index 1.
        h.undo();
        assert_eq!(h.edits.len(), 3);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(
            h.edits[1],
            Edit::Text {
                id: 42,
                page: 1,
                x,
                y,
                ..
            } if x == 25.0 && y == 35.0
        ));
        assert!(matches!(h.edits[2], Edit::Shape(_)));
        assert!(h.reachable_text_ids().contains(&42));

        // Single redo removes it again while keeping the text ID reachable.
        h.redo();
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(h.edits[1], Edit::Shape(_)));
        assert!(h.reachable_text_ids().contains(&42));
    }

    #[test]
    fn remove_edit_rejects_locked_and_out_of_bounds_as_strict_noop() {
        let mut h = History::default();
        let mut locked_stroke = sample_stroke(10.0, 90.0, 20.0);
        locked_stroke.locked = true;
        h.push(Edit::Ink(locked_stroke));
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(0.0, 0.0),
                p1: Vec2::new(50.0, 0.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: true,
            rotation: 0.0,
        }));
        h.push(Edit::Text {
            card: None,
            id: 5,
            page: 0,
            x: 10.0,
            y: 20.0,
            locked: true,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 6,
            page: 0,
            x: 30.0,
            y: 40.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let rev = h.revision;
        let undo_len = h.undo_stack.len();

        assert!(!h.remove_edit(0));
        assert!(!h.remove_edit(1));
        assert!(!h.remove_edit(2));
        assert!(!h.remove_edit(3));
        assert!(!h.remove_edit(usize::MAX));

        assert_eq!(h.revision, rev);
        assert_eq!(h.undo_stack.len(), undo_len);
        assert!(h.can_redo());
        assert_eq!(h.edits.len(), 3);
    }

    #[test]
    fn remove_edit_composes_cleanly_with_live_erase_sessions() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 20.0)));
        h.push(Edit::Ink(sample_stroke(10.0, 90.0, 60.0)));

        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(50.0, 20.0)], 10.0, EraserMode::Stroke));
        assert_eq!(h.edits.len(), 1);

        // Invalid remove_edit must not commit or disturb the active live_erase session.
        assert!(!h.remove_edit(99));
        assert!(h.is_erasing());

        // Valid remove_edit commits live_erase first, then removes index 0 atomically.
        assert!(h.remove_edit(0));
        assert!(!h.is_erasing());
        assert!(h.edits.is_empty());

        // Undo #1 restores the removed edit.
        h.undo();
        assert_eq!(h.edits.len(), 1);
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].y - 60.0).abs() < 1e-4));

        // Undo #2 restores the erased stroke in exact Z-order.
        h.undo();
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].y - 20.0).abs() < 1e-4));
        assert!(matches!(&h.edits[1], Edit::Ink(s) if (s.points()[0].y - 60.0).abs() < 1e-4));
    }

    #[test]
    fn replace_edits_moves_group_atomically_preserving_z_order_and_text_ids() {
        let mut h = History::default();
        h.push(Edit::Ink(sample_stroke(10.0, 50.0, 20.0))); // 0: selected
        h.push(Edit::Text {
            card: None,
            id: 101,
            page: 0,
            x: 15.0,
            y: 40.0,
            locked: false,
            rotation: 0.0,
        }); // 1: untouched middle item
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 80.0,
                    y: 60.0,
                    width: 40.0,
                    height: 30.0,
                },
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        })); // 2: selected
        h.push(Edit::Text {
            card: None,
            id: 202,
            page: 0,
            x: 150.0,
            y: 90.0,
            locked: false,
            rotation: 0.0,
        }); // 3: selected

        let rev_before = h.revision;
        let undo_before = h.undo_stack.len();
        // Pass indices out of order to verify sorting & atomic single step.
        assert!(h.replace_edits(vec![
            (3, h.edits[3].translated(10.0, -5.0)),
            (0, h.edits[0].translated(10.0, -5.0)),
            (2, h.edits[2].translated(10.0, -5.0)),
        ]));
        assert_eq!(h.revision, rev_before + 1);
        assert_eq!(h.undo_stack.len(), undo_before + 1);
        assert_eq!(h.timeline().last().unwrap().label, "Edit (3 items)");

        // Verify moved positions and untouched middle item at exact Z-order indices.
        assert!(
            matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].x - 20.0).abs() < 1e-4 && (s.points()[0].y - 15.0).abs() < 1e-4)
        );
        assert!(matches!(h.edits[1], Edit::Text { id: 101, x, y, .. } if x == 15.0 && y == 40.0));
        assert!(matches!(
            &h.edits[2],
            Edit::Shape(s) if matches!(s.shape, FittedShape::Rectangle { box_rect } if box_rect.x == 90.0 && box_rect.y == 55.0)
        ));
        assert!(matches!(h.edits[3], Edit::Text { id: 202, x, y, .. } if x == 160.0 && y == 85.0));
        assert!(h.reachable_text_ids().contains(&101));
        assert!(h.reachable_text_ids().contains(&202));

        // Single undo reverts all three together.
        h.undo();
        assert!(
            matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].x - 10.0).abs() < 1e-4 && (s.points()[0].y - 20.0).abs() < 1e-4)
        );
        assert!(matches!(h.edits[1], Edit::Text { id: 101, x, y, .. } if x == 15.0 && y == 40.0));
        assert!(matches!(
            &h.edits[2],
            Edit::Shape(s) if matches!(s.shape, FittedShape::Rectangle { box_rect } if box_rect.x == 80.0 && box_rect.y == 60.0)
        ));
        assert!(matches!(h.edits[3], Edit::Text { id: 202, x, y, .. } if x == 150.0 && y == 90.0));

        // Single redo reapplies all three together.
        h.redo();
        assert!(matches!(h.edits[3], Edit::Text { id: 202, x, y, .. } if x == 160.0 && y == 85.0));
        assert!(matches!(&h.edits[0], Edit::Ink(s) if (s.points()[0].x - 20.0).abs() < 1e-4));
    }

    #[test]
    fn remove_edits_deletes_group_atomically_preserving_z_order_and_reachable_text_ids() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 11,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        }); // 0: delete
        h.push(Edit::Ink(sample_stroke(10.0, 50.0, 40.0))); // 1: keep
        h.push(Edit::Text {
            card: None,
            id: 22,
            page: 0,
            x: 60.0,
            y: 70.0,
            locked: false,
            rotation: 0.0,
        }); // 2: delete
        h.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(5.0, 100.0),
                p1: Vec2::new(80.0, 100.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        })); // 3: keep
        h.push(Edit::Text {
            card: None,
            id: 33,
            page: 0,
            x: 120.0,
            y: 130.0,
            locked: false,
            rotation: 0.0,
        }); // 4: delete

        let rev = h.revision;
        let undo_len = h.undo_stack.len();
        assert!(h.remove_edits(&[4, 0, 2]));
        assert_eq!(h.revision, rev + 1);
        assert_eq!(h.undo_stack.len(), undo_len + 1);
        assert_eq!(h.timeline().last().unwrap().label, "Delete (3 items)");
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(h.edits[0], Edit::Ink(_)));
        assert!(matches!(h.edits[1], Edit::Shape(_)));

        // All 3 deleted text IDs must remain reachable in history.
        let ids = h.reachable_text_ids();
        assert!(ids.contains(&11));
        assert!(ids.contains(&22));
        assert!(ids.contains(&33));

        // Single undo restores all 3 deleted items at exact original Z-order indices (0, 2, 4).
        h.undo();
        assert_eq!(h.edits.len(), 5);
        assert!(matches!(h.edits[0], Edit::Text { id: 11, .. }));
        assert!(matches!(h.edits[1], Edit::Ink(_)));
        assert!(matches!(h.edits[2], Edit::Text { id: 22, .. }));
        assert!(matches!(h.edits[3], Edit::Shape(_)));
        assert!(matches!(h.edits[4], Edit::Text { id: 33, .. }));

        // Single redo deletes all 3 again while keeping IDs reachable.
        h.redo();
        assert_eq!(h.edits.len(), 2);
        let ids_after_redo = h.reachable_text_ids();
        assert!(ids_after_redo.contains(&11));
        assert!(ids_after_redo.contains(&22));
        assert!(ids_after_redo.contains(&33));
    }

    #[test]
    fn batch_replace_and_remove_reject_invalid_locked_or_duplicate_as_strict_noop() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 2,
            page: 0,
            x: 20.0,
            y: 20.0,
            locked: true,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 3,
            page: 0,
            x: 30.0,
            y: 30.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let rev = h.revision;
        let undo_len = h.undo_stack.len();

        // Empty
        assert!(!h.replace_edits(vec![]));
        assert!(!h.remove_edits(&[]));
        // Duplicate indices
        assert!(!h.replace_edits(vec![
            (0, h.edits[0].translated(1.0, 0.0)),
            (0, h.edits[0].translated(2.0, 0.0)),
        ]));
        assert!(!h.remove_edits(&[0, 0]));
        // Locked member in batch (must not mutate unlocked index 0!)
        assert!(!h.replace_edits(vec![
            (0, h.edits[0].translated(5.0, 0.0)),
            (1, h.edits[1].translated(5.0, 0.0)),
        ]));
        assert!(!h.remove_edits(&[0, 1]));
        // Out of bounds
        assert!(!h.replace_edits(vec![
            (0, h.edits[0].translated(5.0, 0.0)),
            (9, h.edits[0].translated(5.0, 0.0)),
        ]));
        assert!(!h.remove_edits(&[0, 9]));
        // Non-finite geometry in batch
        assert!(!h.replace_edits(vec![(
            0,
            Edit::Text {
                card: None,
                id: 1,
                page: 0,
                x: f32::NAN,
                y: 10.0,
                locked: false,
                rotation: 0.0,
            },
        )]));

        assert_eq!(h.revision, rev);
        assert_eq!(h.undo_stack.len(), undo_len);
        assert!(h.can_redo());
        assert_eq!(h.edits.len(), 2);
        assert!(matches!(h.edits[0], Edit::Text { x, .. } if x == 10.0));
    }

    #[test]
    fn push_many_is_one_atomic_undo_redo_step_and_keeps_text_ids_reachable() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        });

        let batch = vec![
            Edit::Text {
                card: None,
                id: 2,
                page: 1,
                x: 22.0,
                y: 22.0,
                locked: false,
                rotation: 0.25,
            },
            Edit::Shape(ShapeStroke {
                page: 1,
                shape: crate::ink::FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 40.0,
                        y: 50.0,
                        width: 60.0,
                        height: 30.0,
                    },
                },
                color: 0xef4444,
                width: 3.0,
                opacity: 0.85,
                style: Default::default(),
                locked: false,
                rotation: 0.5,
            }),
        ];

        let range = h.push_many(batch, AddBatchKind::Duplicate).unwrap();
        assert_eq!(range, 1..3);
        assert_eq!(h.edits.len(), 3);
        assert_eq!(h.edits[1].text_id(), Some(2));
        assert!(matches!(h.edits[2], Edit::Shape(_)));
        assert_eq!(h.timeline().last().unwrap().label, "Duplicate (2 items)");

        // One undo removes both items atomically while retaining text id 2 in redo stack.
        h.undo();
        assert_eq!(h.edits.len(), 1);
        assert!(h.reachable_text_ids().contains(&2));

        // One redo restores both items in exact order.
        h.redo();
        assert_eq!(h.edits.len(), 3);
        assert_eq!(h.edits[1].text_id(), Some(2));
        assert!(matches!(
            &h.edits[2],
            Edit::Shape(s) if s.page == 1 && (s.rotation - 0.5).abs() < 1e-6
        ));

        // Empty or non-finite batch is a strict no-op.
        let rev = h.revision;
        assert!(h.push_many(vec![], AddBatchKind::Paste).is_none());
        assert!(
            h.push_many(
                vec![Edit::Text {
                    card: None,
                    id: 99,
                    page: 0,
                    x: f32::NAN,
                    y: 0.0,
                    locked: false,
                    rotation: 0.0,
                }],
                AddBatchKind::Paste
            )
            .is_none()
        );
        assert_eq!(h.revision, rev);
    }

    #[test]
    fn reorder_edits_front_and_back_preserves_stable_relative_order_and_atomic_undo_redo() {
        let mut h = History::default();
        for id in 1..=5u64 {
            h.push(Edit::Text {
                card: None,
                id,
                page: 0,
                x: id as f32 * 10.0,
                y: 20.0,
                locked: false,
                rotation: 0.0,
            });
        }
        let ids =
            |hist: &History| -> Vec<u64> { hist.edits.iter().filter_map(Edit::text_id).collect() };

        // Bring [1, 3] (ids 2 and 4) to front -> [1, 3, 5, 2, 4], new indices [3, 4].
        let moved_front = h
            .reorder_edits(0, &[3, 1], ZOrderPosition::Front)
            .expect("reorder front should succeed");
        assert_eq!(moved_front, vec![3, 4]);
        assert_eq!(ids(&h), vec![1, 3, 5, 2, 4]);
        assert_eq!(
            h.timeline().last().unwrap().label,
            "Bring to front (2 items)"
        );

        // Send [1, 4] (ids 3 and 4) to back -> [3, 4, 1, 5, 2], new indices [0, 1].
        let moved_back = h
            .reorder_edits(0, &[4, 1], ZOrderPosition::Back)
            .expect("reorder back should succeed");
        assert_eq!(moved_back, vec![0, 1]);
        assert_eq!(ids(&h), vec![3, 4, 1, 5, 2]);
        assert_eq!(h.timeline().last().unwrap().label, "Send to back (2 items)");

        // Atomic undo reverses back, then reverses front.
        h.undo();
        assert_eq!(ids(&h), vec![1, 3, 5, 2, 4]);
        h.undo();
        assert_eq!(ids(&h), vec![1, 2, 3, 4, 5]);

        // Atomic redo replays both steps cleanly.
        h.redo();
        assert_eq!(ids(&h), vec![1, 3, 5, 2, 4]);
        h.redo();
        assert_eq!(ids(&h), vec![3, 4, 1, 5, 2]);
    }

    #[test]
    fn reorder_edits_leaves_other_pages_untouched_and_never_clones_ink_buffers() {
        let mut h = History::default();
        // Interleave 24 strokes across pages 0, 1, and 2.
        for i in 0..24usize {
            let page = i % 3;
            let y = 20.0 + i as f32 * 10.0;
            h.push(Edit::Ink(Stroke::from_parts(
                page,
                StrokeKind::Pen(PenMode::Basic),
                3.0,
                0x111827 + i as u32,
                1.0,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                vec![
                    StrokePoint::new(10.0, y, 0.5),
                    StrokePoint::new(80.0, y, 0.5),
                    StrokePoint::new(150.0, y, 0.5),
                ],
            )));
        }

        let ptr_of = |edit: &Edit| -> *const StrokePoint {
            match edit {
                Edit::Ink(s) => s.points().as_ptr(),
                _ => unreachable!(),
            }
        };
        let ptrs_before: Vec<*const StrokePoint> = h.edits.iter().map(ptr_of).collect();

        // Page 0 indices are [0, 3, 6, 9, 12, 15, 18, 21]. Move [3, 9] to front.
        let new_sel = h
            .reorder_edits(0, &[3, 9], ZOrderPosition::Front)
            .expect("page 0 reorder should succeed");
        assert_eq!(new_sel, vec![18, 21]);

        // Every page 1 and page 2 item stayed at its EXACT index AND exact heap pointer.
        for i in 0..h.edits.len() {
            if i % 3 != 0 {
                assert_eq!(h.edits[i].page(), i % 3);
                assert_eq!(ptr_of(&h.edits[i]), ptrs_before[i]);
            }
        }
        // Page 0 moved items kept their exact heap buffers (zero stroke cloning!).
        assert_eq!(ptr_of(&h.edits[18]), ptrs_before[3]);
        assert_eq!(ptr_of(&h.edits[21]), ptrs_before[9]);
        assert_eq!(ptr_of(&h.edits[0]), ptrs_before[0]);
        assert_eq!(ptr_of(&h.edits[3]), ptrs_before[6]);
        assert_eq!(ptr_of(&h.edits[6]), ptrs_before[12]);

        // Undo restores every single pointer to its exact original index without cloning.
        h.undo();
        let ptrs_after_undo: Vec<*const StrokePoint> = h.edits.iter().map(ptr_of).collect();
        assert_eq!(ptrs_after_undo, ptrs_before);

        // Redo reapplies without cloning either.
        h.redo();
        assert_eq!(ptr_of(&h.edits[18]), ptrs_before[3]);
        assert_eq!(ptr_of(&h.edits[21]), ptrs_before[9]);
    }

    #[test]
    fn reorder_edits_guards_locked_invalid_noop_and_preserves_redo_stack_on_reject() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 2,
            page: 0,
            x: 20.0,
            y: 20.0,
            locked: true,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 3,
            page: 1,
            x: 30.0,
            y: 30.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 4,
            page: 0,
            x: 40.0,
            y: 40.0,
            locked: false,
            rotation: 0.0,
        });
        // Seed redo stack so we verify rejected no-ops never clear redo.
        h.push(Edit::Text {
            card: None,
            id: 99,
            page: 0,
            x: 90.0,
            y: 90.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let rev = h.revision;
        let undo_len = h.undo_stack.len();

        // Empty, duplicate, out-of-bounds, wrong page, locked targeted edit.
        assert!(h.reorder_edits(0, &[], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[0, 0], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[99], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[2], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[1], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[0, 1], ZOrderPosition::Front).is_none());
        // Already at front / back / all selected on page 0 -> strict no-ops.
        assert!(h.reorder_edits(0, &[3], ZOrderPosition::Front).is_none());
        assert!(h.reorder_edits(0, &[0], ZOrderPosition::Back).is_none());
        assert!(h.reorder_edits(1, &[2], ZOrderPosition::Front).is_none());

        assert_eq!(h.revision, rev);
        assert_eq!(h.undo_stack.len(), undo_len);
        assert!(h.can_redo());

        // Moving unlocked edit 0 past unselected locked edit 1 succeeds without unlocking edit 1.
        let new_sel = h
            .reorder_edits(0, &[0], ZOrderPosition::Front)
            .expect("unlocked item can move past unselected locked item");
        assert_eq!(new_sel, vec![3]);
        assert_eq!(h.edits[0].text_id(), Some(2));
        assert!(h.edits[0].is_locked());
        assert_eq!(h.edits[1].text_id(), Some(4));
        assert_eq!(h.edits[2].text_id(), Some(3)); // page 1 untouched
        assert_eq!(h.edits[3].text_id(), Some(1));
        assert!(!h.edits[3].is_locked());
    }

    #[test]
    fn set_edits_locked_is_atomic_undoable_preserves_ids_and_rejects_noops() {
        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 11,
            page: 0,
            x: 10.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(Edit::Text {
            card: None,
            id: 22,
            page: 0,
            x: 60.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        });
        // Seed redo stack to verify rejected no-ops never clobber redo.
        h.push(Edit::Text {
            card: None,
            id: 99,
            page: 0,
            x: 100.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        });
        h.undo();
        assert!(h.can_redo());

        let rev = h.revision;
        let undo_len = h.undo_stack.len();

        // Empty, duplicate, out-of-bounds, and already-unlocked no-ops are rejected.
        assert!(!h.set_edits_locked(&[], true));
        assert!(!h.set_edits_locked(&[0, 0], true));
        assert!(!h.set_edits_locked(&[9], true));
        assert!(!h.set_edits_locked(&[0, 1], false));
        assert_eq!(h.revision, rev);
        assert_eq!(h.undo_stack.len(), undo_len);
        assert!(h.can_redo());

        // Lock both in a single atomic history step.
        assert!(h.set_edits_locked(&[1, 0], true));
        assert_eq!(h.undo_stack.len(), undo_len + 1);
        assert!(h.edits[0].is_locked());
        assert!(h.edits[1].is_locked());
        assert_eq!(h.edits[0].text_id(), Some(11));
        assert_eq!(h.edits[1].text_id(), Some(22));

        // Locking again is a strict no-op.
        let rev_locked = h.revision;
        assert!(!h.set_edits_locked(&[0, 1], true));
        assert_eq!(h.revision, rev_locked);

        // Locked edits stay protected from replace/remove/reorder.
        assert!(!h.replace_edit(0, h.edits[0].translated(5.0, 0.0)));
        assert!(!h.remove_edits(&[0, 1]));
        assert!(h.reorder_edits(0, &[0], ZOrderPosition::Front).is_none());

        // Single undo unlocks both and preserves order/IDs; redo re-locks both.
        h.undo();
        assert!(!h.edits[0].is_locked());
        assert!(!h.edits[1].is_locked());
        assert_eq!(h.edits[0].text_id(), Some(11));
        assert_eq!(h.edits[1].text_id(), Some(22));

        h.redo();
        assert!(h.edits[0].is_locked());
        assert!(h.edits[1].is_locked());

        // Explicit unlock step unlocks both and makes them editable again.
        assert!(h.set_edits_locked(&[0, 1], false));
        assert!(!h.edits[0].is_locked());
        assert!(!h.edits[1].is_locked());
        assert!(h.replace_edit(0, h.edits[0].translated(5.0, 0.0)));
    }

    #[test]
    fn replace_edits_with_single_and_hold_connect_preserve_order_guards_and_single_undo() {
        use crate::ink::{FittedShape, ShapeStroke, ShapeStyle, StrokePoint};

        let make_line = |page: usize, x0: f32, x1: f32, locked: bool| {
            Edit::Shape(ShapeStroke {
                page,
                shape: FittedShape::Line {
                    p0: Vec2::new(x0, 50.0),
                    p1: Vec2::new(x1, 50.0),
                },
                color: 0xef4444,
                width: 2.0,
                opacity: 1.0,
                style: ShapeStyle::default(),
                locked,
                rotation: 0.0,
            })
        };

        let mut h = History::default();
        h.push(Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        });
        h.push(make_line(0, 20.0, 80.0, false)); // idx 1
        h.push(make_line(1, 20.0, 80.0, false)); // idx 2 (page 1)
        h.push(make_line(0, 100.0, 160.0, false)); // idx 3
        h.push(Edit::Text {
            card: None,
            id: 2,
            page: 0,
            x: 10.0,
            y: 200.0,
            locked: false,
            rotation: 0.0,
        }); // idx 4

        let merged = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polyline {
                points: vec![
                    Vec2::new(20.0, 50.0),
                    Vec2::new(80.0, 50.0),
                    Vec2::new(100.0, 50.0),
                    Vec2::new(160.0, 50.0),
                ],
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle::default(),
            locked: false,
            rotation: 0.0,
        });

        // Guards: cross-page, empty, duplicate, out-of-bounds, and locked targets are rejected.
        let rev0 = h.revision;
        assert!(!h.replace_edits_with_single(&[], merged.clone()));
        assert!(!h.replace_edits_with_single(&[1, 1], merged.clone()));
        assert!(!h.replace_edits_with_single(&[9], merged.clone()));
        assert!(!h.replace_edits_with_single(&[1, 2], merged.clone())); // idx 2 is page 1
        h.edits[3].set_locked(true);
        assert!(!h.replace_edits_with_single(&[1, 3], merged.clone())); // idx 3 locked
        h.edits[3].set_locked(false);
        assert_eq!(h.revision, rev0);

        // Atomic replace of [1, 3] places merged at compacted topmost slot (3 - 1 = 2), keeping Text(2) above.
        assert!(h.replace_edits_with_single(&[1, 3], merged.clone()));
        assert_eq!(h.edits.len(), 4);
        assert_eq!(h.edits[0].text_id(), Some(1));
        assert_eq!(h.edits[1].page(), 1);
        assert!(
            matches!(&h.edits[2], Edit::Shape(s) if matches!(s.shape, FittedShape::Polyline { .. }))
        );
        assert_eq!(h.edits[3].text_id(), Some(2));
        assert_eq!(h.timeline().last().unwrap().label, "Connect lines");

        // Single undo restores exact original layout & indices.
        h.undo();
        assert_eq!(h.edits.len(), 5);
        assert_eq!(h.edits[0].text_id(), Some(1));
        assert!(
            matches!(&h.edits[1], Edit::Shape(s) if matches!(s.shape, FittedShape::Line { .. }))
        );
        assert_eq!(h.edits[2].page(), 1);
        assert!(
            matches!(&h.edits[3], Edit::Shape(s) if matches!(s.shape, FittedShape::Line { .. }))
        );
        assert_eq!(h.edits[4].text_id(), Some(2));

        // Draw-and-hold two-step connect: undo #1 restores raw ink + separate lines; undo #2 removes raw ink.
        let raw = Stroke::from_parts(
            0,
            crate::ink::StrokeKind::Pen(crate::ink::PenMode::Basic),
            2.0,
            0xef4444,
            1.0,
            false,
            crate::input::PressureCurve::Linear,
            crate::input::PressureStrength::Balanced,
            crate::ink::SmoothingPreset::None,
            vec![
                StrokePoint::new(80.0, 50.0, 0.5),
                StrokePoint::new(100.0, 50.0, 0.5),
            ],
        );
        let Edit::Shape(merged_shape) = merged else {
            unreachable!()
        };
        assert!(h.push_hold_connected_shape(raw, &[1, 3], merged_shape));
        assert_eq!(h.edits.len(), 4);
        assert!(
            matches!(&h.edits[2], Edit::Shape(s) if matches!(s.shape, FittedShape::Polyline { .. }))
        );

        h.undo();
        assert_eq!(h.edits.len(), 6);
        assert!(
            matches!(&h.edits[1], Edit::Shape(s) if matches!(s.shape, FittedShape::Line { .. }))
        );
        assert!(
            matches!(&h.edits[3], Edit::Shape(s) if matches!(s.shape, FittedShape::Line { .. }))
        );
        assert!(matches!(&h.edits[5], Edit::Ink(_)));

        h.undo();
        assert_eq!(h.edits.len(), 5);
        assert!(matches!(&h.edits[4], Edit::Text { id: 2, .. }));
    }

    #[test]
    fn history_undo_redo_retains_shape_outline_and_stroke_style() {
        use crate::ink::{PageRect, ShapeStrokeStyle, ShapeStyle};
        let mut h = History::default();
        let initial_style = ShapeStyle::default()
            .with_fill_color(Some(0x3b82f6))
            .with_fill_opacity(0.6)
            .with_outline(false)
            .with_stroke_style(ShapeStrokeStyle::Dashed);
        let rect = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 20.0,
                    y: 20.0,
                    width: 80.0,
                    height: 50.0,
                },
            },
            color: 0xef4444,
            width: 3.0,
            opacity: 1.0,
            style: initial_style,
            locked: false,
            rotation: 0.0,
        });
        h.push(rect);
        let modified = h.edits[0]
            .with_shape_outline(true)
            .unwrap()
            .with_shape_stroke_style(ShapeStrokeStyle::Dotted)
            .unwrap();
        assert!(h.replace_edits(vec![(0, modified)]));
        assert_eq!(
            h.edits[0].shape_style(),
            Some(
                initial_style
                    .with_outline(true)
                    .with_stroke_style(ShapeStrokeStyle::Dotted)
            )
        );

        h.undo();
        assert_eq!(h.edits[0].shape_style(), Some(initial_style));
        h.redo();
        assert_eq!(
            h.edits[0].shape_style(),
            Some(
                initial_style
                    .with_outline(true)
                    .with_stroke_style(ShapeStrokeStyle::Dotted)
            )
        );
    }
}
