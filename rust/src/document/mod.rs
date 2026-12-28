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

use std::collections::HashSet;

use crate::ink::{
    EraserMode, EraserTarget, PageRect, ShapeStroke, Stroke, Vec2, evaluate_eraser_batch,
};

/// Maximum per-document undo steps (matches `HistoryManager._maxStackSize = 150`).
pub const MAX_HISTORY_STEPS: usize = 150;

/// A committed annotation belonging to one page of a document session.
#[derive(Debug, Clone)]
pub enum Edit {
    Ink(Stroke),
    Shape(ShapeStroke),
    Text {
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
            Self::Text { .. } => "Text box",
        }
    }

    pub fn accent_color(&self) -> u32 {
        match self {
            Self::Ink(s) => s.color(),
            Self::Shape(s) => s.color,
            Self::Text { .. } => 0x4f46e5,
        }
    }

    #[inline]
    pub fn is_highlighter(&self) -> bool {
        matches!(self, Self::Ink(s) if s.is_highlighter())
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
            Self::Text { x: l, y: t, .. } => x >= *l && x <= l + 320.0 && y >= *t && y <= t + 38.0,
        }
    }
}

/// Reversible document command recorded in [`History`].
#[derive(Debug, Clone)]
enum Command {
    /// Appends one annotation at the end of `edits`.
    Add(Edit),
    /// Replaces exact index-tagged annotations with `added` (atomic eraser sweep
    /// or draw-and-hold raw-ink -> fitted-shape transition).
    Replace {
        /// `(original_index, edit)` sorted ascending by `original_index`.
        removed: Vec<(usize, Edit)>,
        /// Number of items appended at the tail of `edits` when executed.
        added: Vec<Edit>,
    },
}

/// Zero-allocation placeholder used during in-place O(N) compaction/merge passes.
const DUMMY_EDIT: Edit = Edit::Text {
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
            Self::Replace { removed, added } => {
                remove_at_sorted_indices(edits, removed.iter().map(|&(idx, _)| idx));
                edits.extend(added.iter().cloned());
            }
        }
    }

    fn undo(&self, edits: &mut Vec<Edit>) {
        match self {
            Self::Add(_) => {
                let _ = edits.pop();
            }
            Self::Replace { removed, added } => {
                let keep = edits.len().saturating_sub(added.len());
                edits.truncate(keep);
                reinsert_sorted_cloned(edits, removed);
            }
        }
    }

    fn summary(&self) -> (String, usize) {
        match self {
            Self::Add(edit) => (format!("Add {}", edit.summary_label()), edit.page()),
            Self::Replace { removed, added } => {
                if added.len() == 1
                    && removed.len() == 1
                    && matches!(added[0], Edit::Shape(_))
                    && matches!(removed[0].1, Edit::Ink(_))
                {
                    ("Snap to shape".to_owned(), added[0].page())
                } else {
                    let page = removed
                        .first()
                        .map(|(_, e)| e.page())
                        .or_else(|| added.first().map(Edit::page))
                        .unwrap_or(0);
                    (format!("Erase ({} items)", removed.len()), page)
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
                    ..
                } => EraserTarget::Box {
                    bbox: PageRect {
                        x: *x,
                        y: *y,
                        width: 320.0,
                        height: 38.0,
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
}
