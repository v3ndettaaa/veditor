//! Multi-object alignment & equal-gap distribution math (`Phase 5.1`),
//! matching `computeMultiAlignDeltas` in `main:src/utils/smart-guides.ts`.

use crate::ink::PageRect;

use super::Edit;
use super::selection::unlocked_bounds;

/// Minimum translation magnitude (in page points) required to consider an item
/// moved (`Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01` in `smart-guides.ts`).
pub const MULTI_ALIGN_EPSILON: f32 = 0.01;

/// Multi-selection align & distribute operations (`MultiAlignAction` on `main`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MultiAlignAction {
    Left,
    CenterX,
    Right,
    Top,
    CenterY,
    Bottom,
    DistributeX,
    DistributeY,
}

impl MultiAlignAction {
    pub const ALL_ALIGN: [Self; 6] = [
        Self::Left,
        Self::CenterX,
        Self::Right,
        Self::Top,
        Self::CenterY,
        Self::Bottom,
    ];

    pub const ALL_DISTRIBUTE: [Self; 2] = [Self::DistributeX, Self::DistributeY];

    /// Minimum number of unlocked annotations required for this action.
    #[inline]
    pub const fn min_items(self) -> usize {
        match self {
            Self::DistributeX | Self::DistributeY => 3,
            Self::Left | Self::CenterX | Self::Right | Self::Top | Self::CenterY | Self::Bottom => {
                2
            }
        }
    }

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Left => "Align Left",
            Self::CenterX => "Align Horizontal Center",
            Self::Right => "Align Right",
            Self::Top => "Align Top",
            Self::CenterY => "Align Vertical Middle",
            Self::Bottom => "Align Bottom",
            Self::DistributeX => "Distribute Horizontally",
            Self::DistributeY => "Distribute Vertically",
        }
    }
}

/// Computes per-annotation `(index, dx, dy)` translation deltas for multi-object
/// align and equal-gap distribute actions, matching `computeMultiAlignDeltas` in
/// `main:src/utils/smart-guides.ts`:
///
/// - Filters to valid, unique, same-page, unlocked annotations with finite geometry.
/// - Requires `>= 2` unlocked items for alignment and `>= 3` for distribution.
/// - Uses group bounds (`min_x`, `max_x`, `mid_x`, `min_y`, `max_y`, `mid_y`)
///   computed from stored boxes before rotation, as in main.
/// - Uses exact equal-gap distribution between the first and last sorted items.
/// - Emits only items with `|dx| > 0.01 || |dy| > 0.01`, sorted by ascending index.
/// - Returns an empty `Vec` on strict no-ops.
pub fn compute_multi_align_deltas(
    edits: &[Edit],
    indices: &[usize],
    action: MultiAlignAction,
) -> Vec<(usize, f32, f32)> {
    let mut unique = indices.to_vec();
    unique.sort_unstable();
    unique.dedup();

    let mut items: Vec<(usize, PageRect)> = Vec::with_capacity(unique.len());
    let mut target_page: Option<usize> = None;
    for idx in unique {
        let Some(edit) = edits.get(idx) else {
            continue;
        };
        let Some(raw_box) = unlocked_bounds(edit) else {
            continue;
        };
        if !raw_box.x.is_finite()
            || !raw_box.y.is_finite()
            || !raw_box.width.is_finite()
            || !raw_box.height.is_finite()
            || raw_box.width < 0.0
            || raw_box.height < 0.0
        {
            continue;
        }
        match target_page {
            None => target_page = Some(edit.page()),
            Some(p) if p != edit.page() => return Vec::new(),
            Some(_) => {}
        }
        items.push((idx, raw_box));
    }

    if items.len() < action.min_items() {
        return Vec::new();
    }

    match action {
        MultiAlignAction::DistributeX => {
            items.sort_by(|a, b| a.1.x.total_cmp(&b.1.x).then_with(|| a.0.cmp(&b.0)));
            let total_w: f64 = items.iter().map(|(_, b)| f64::from(b.width)).sum();
            let first = items[0].1;
            let last = items[items.len() - 1].1;
            let span = f64::from(last.x) + f64::from(last.width) - f64::from(first.x);
            let gap = (span - total_w) / (items.len() - 1) as f64;
            let mut cursor = f64::from(first.x);
            let mut deltas = Vec::new();
            for (idx, b) in items {
                let dx = (cursor - f64::from(b.x)) as f32;
                if dx.is_finite() && dx.abs() > MULTI_ALIGN_EPSILON {
                    deltas.push((idx, dx, 0.0));
                }
                cursor += f64::from(b.width) + gap;
            }
            deltas.sort_by_key(|(idx, _, _)| *idx);
            deltas
        }
        MultiAlignAction::DistributeY => {
            items.sort_by(|a, b| a.1.y.total_cmp(&b.1.y).then_with(|| a.0.cmp(&b.0)));
            let total_h: f64 = items.iter().map(|(_, b)| f64::from(b.height)).sum();
            let first = items[0].1;
            let last = items[items.len() - 1].1;
            let span = f64::from(last.y) + f64::from(last.height) - f64::from(first.y);
            let gap = (span - total_h) / (items.len() - 1) as f64;
            let mut cursor = f64::from(first.y);
            let mut deltas = Vec::new();
            for (idx, b) in items {
                let dy = (cursor - f64::from(b.y)) as f32;
                if dy.is_finite() && dy.abs() > MULTI_ALIGN_EPSILON {
                    deltas.push((idx, 0.0, dy));
                }
                cursor += f64::from(b.height) + gap;
            }
            deltas.sort_by_key(|(idx, _, _)| *idx);
            deltas
        }
        _ => {
            let mut min_x = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for (_, b) in &items {
                min_x = min_x.min(f64::from(b.x));
                max_x = max_x.max(f64::from(b.x) + f64::from(b.width));
                min_y = min_y.min(f64::from(b.y));
                max_y = max_y.max(f64::from(b.y) + f64::from(b.height));
            }
            let mid_x = (min_x + max_x) * 0.5;
            let mid_y = (min_y + max_y) * 0.5;

            let mut deltas = Vec::new();
            for (idx, b) in items {
                let (dx, dy) = match action {
                    MultiAlignAction::Left => ((min_x - f64::from(b.x)) as f32, 0.0),
                    MultiAlignAction::CenterX => (
                        (mid_x - (f64::from(b.x) + f64::from(b.width) * 0.5)) as f32,
                        0.0,
                    ),
                    MultiAlignAction::Right => {
                        ((max_x - (f64::from(b.x) + f64::from(b.width))) as f32, 0.0)
                    }
                    MultiAlignAction::Top => (0.0, (min_y - f64::from(b.y)) as f32),
                    MultiAlignAction::CenterY => (
                        0.0,
                        (mid_y - (f64::from(b.y) + f64::from(b.height) * 0.5)) as f32,
                    ),
                    MultiAlignAction::Bottom => {
                        (0.0, (max_y - (f64::from(b.y) + f64::from(b.height))) as f32)
                    }
                    MultiAlignAction::DistributeX | MultiAlignAction::DistributeY => {
                        unreachable!()
                    }
                };
                if dx.is_finite()
                    && dy.is_finite()
                    && (dx.abs() > MULTI_ALIGN_EPSILON || dy.abs() > MULTI_ALIGN_EPSILON)
                {
                    deltas.push((idx, dx, dy));
                }
            }
            deltas
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::{FittedShape, ShapeStroke};

    fn rect_edit(page: usize, x: f32, y: f32, w: f32, h: f32, locked: bool, rot: f32) -> Edit {
        // Use width = 0.0 so `bounding_box()` equals `box_rect` exactly for crisp numeric assertions.
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x,
                    y,
                    width: w,
                    height: h,
                },
            },
            color: 0x2563eb,
            width: 0.0,
            opacity: 1.0,
            style: Default::default(),
            locked,
            rotation: rot,
        })
    }

    #[test]
    fn align_six_axes_match_main_group_bounds_semantics() {
        // Item 0: x 10..50 (w=40), y 20..40 (h=20)
        // Item 1: x 110..130 (w=20), y 100..160 (h=60)
        // Group bounds: minX=10, maxX=130, midX=70; minY=20, maxY=160, midY=90.
        let edits = vec![
            rect_edit(0, 10.0, 20.0, 40.0, 20.0, false, 0.0),
            rect_edit(0, 110.0, 100.0, 20.0, 60.0, false, 0.0),
        ];

        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::Left),
            vec![(1, -100.0, 0.0)]
        );
        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::Right),
            vec![(0, 80.0, 0.0)]
        );
        // CenterX: item 0 center=30 -> +40; item 1 center=120 -> -50.
        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::CenterX),
            vec![(0, 40.0, 0.0), (1, -50.0, 0.0)]
        );
        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::Top),
            vec![(1, 0.0, -80.0)]
        );
        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::Bottom),
            vec![(0, 0.0, 120.0)]
        );
        // CenterY: item 0 center=30 -> +60; item 1 center=130 -> -40.
        assert_eq!(
            compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::CenterY),
            vec![(0, 0.0, 60.0), (1, 0.0, -40.0)]
        );
    }

    #[test]
    fn distribute_x_and_y_match_main_equal_gap_semantics_for_varying_sizes() {
        // Unsorted document order:
        // idx 0: x 200..260 (w=60), y 300..340 (h=40)
        // idx 1: x 0..40   (w=40), y 0..20   (h=20)
        // idx 2: x 50..80  (w=30), y 40..100 (h=60)
        //
        // DistributeX:
        // sorted by x: idx 1 (0..40), idx 2 (50..80), idx 0 (200..260)
        // span = 260 - 0 = 260, totalW = 40 + 30 + 60 = 130, gap = (260 - 130)/2 = 65
        // target x: idx 1 -> 0 (dx=0), idx 2 -> 40 + 65 = 105 (dx=+55), idx 0 -> 105 + 30 + 65 = 200 (dx=0)
        let edits = vec![
            rect_edit(0, 200.0, 300.0, 60.0, 40.0, false, 0.0),
            rect_edit(0, 0.0, 0.0, 40.0, 20.0, false, 0.0),
            rect_edit(0, 50.0, 40.0, 30.0, 60.0, false, 0.0),
        ];
        let dx = compute_multi_align_deltas(&edits, &[0, 1, 2], MultiAlignAction::DistributeX);
        assert_eq!(dx, vec![(2, 55.0, 0.0)]);

        // DistributeY:
        // sorted by y: idx 1 (0..20, h=20), idx 2 (40..100, h=60), idx 0 (300..340, h=40)
        // span = 340 - 0 = 340, totalH = 120, gap = (340 - 120)/2 = 110
        // target y: idx 1 -> 0 (dy=0), idx 2 -> 20 + 110 = 130 (dy=+90), idx 0 -> 130 + 60 + 110 = 300 (dy=0)
        let dy = compute_multi_align_deltas(&edits, &[0, 1, 2], MultiAlignAction::DistributeY);
        assert_eq!(dy, vec![(2, 0.0, 90.0)]);
    }

    #[test]
    fn enforces_minimum_counts_rejects_noops_and_skips_locked_items() {
        let edits = vec![
            rect_edit(0, 10.0, 20.0, 40.0, 20.0, false, 0.0),
            rect_edit(0, 10.0, 60.0, 40.0, 20.0, false, 0.0),
            rect_edit(0, 200.0, 20.0, 40.0, 20.0, true, 0.0), // locked
        ];

        // Single item -> empty.
        assert!(compute_multi_align_deltas(&edits, &[0], MultiAlignAction::Left).is_empty());
        // 2 unlocked items + 1 locked item -> only 2 unlocked, so DistributeX (<3) is empty.
        assert!(
            compute_multi_align_deltas(&edits, &[0, 1, 2], MultiAlignAction::DistributeX)
                .is_empty()
        );
        assert!(
            compute_multi_align_deltas(&edits, &[0, 1, 2], MultiAlignAction::DistributeY)
                .is_empty()
        );
        // Items 0 & 1 are already left-aligned (locked item 2 ignored) -> strict no-op!
        assert!(compute_multi_align_deltas(&edits, &[0, 1, 2], MultiAlignAction::Left).is_empty());
        // Sub-epsilon offset (<= 0.01) is rejected as no-op.
        let near = vec![
            rect_edit(0, 10.0, 20.0, 40.0, 20.0, false, 0.0),
            rect_edit(0, 10.005, 60.0, 40.0, 20.0, false, 0.0),
        ];
        assert!(compute_multi_align_deltas(&near, &[0, 1], MultiAlignAction::Left).is_empty());

        // Cross-page indices are rejected.
        let cross_page = vec![
            rect_edit(0, 10.0, 20.0, 40.0, 20.0, false, 0.0),
            rect_edit(1, 100.0, 20.0, 40.0, 20.0, false, 0.0),
        ];
        assert!(
            compute_multi_align_deltas(&cross_page, &[0, 1], MultiAlignAction::Left).is_empty()
        );
    }

    #[test]
    fn rotated_items_align_by_stored_box_like_main() {
        // Left alignment uses x=20 even though rotating shifts the visible edge to x=30.
        let edits = vec![
            rect_edit(
                0,
                20.0,
                20.0,
                40.0,
                20.0,
                false,
                std::f32::consts::FRAC_PI_2,
            ),
            rect_edit(0, 100.0, 20.0, 20.0, 20.0, false, 0.0),
        ];
        let deltas = compute_multi_align_deltas(&edits, &[0, 1], MultiAlignAction::Left);
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].0, 1);
        assert!((deltas[0].1 - (-80.0)).abs() < 1e-3);
        assert_eq!(deltas[0].2, 0.0);
    }
}
