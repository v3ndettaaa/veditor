//! Smart Object Guidelines & magnetic snapping engine for live move and resize.
//!
//! Mirrors `src/utils/smart-guides.ts`, `src/core/guides-config.ts`, and
//! `src/input/pointer-handler.ts`:
//! - Restrained output: at most 1 vertical alignment line, 1 horizontal alignment
//!   line, and 1 equal-spacing dimension callout at a time.
//! - Zoom-compensated screen-space snap thresholds (`Off` = 3px visual-only,
//!   `Subtle` = 4px, `Balanced` = 6px, `Strong` = 10px).
//! - Supports page center & standard 36pt margins, sibling edges & centers,
//!   equal spacing callouts, rotated siblings/objects, multi-selection groups,
//!   and screen-constant GPUI overlay rendering.

use std::borrow::Cow;
use std::sync::Arc;

use gpui::{
    Div, FontWeight, LineCap, LineJoin, PathBuilder, PathStyle, Pixels, Point, Rgba, StrokeOptions,
    Window, canvas, div, point, prelude::*, px, rgb, rgba,
};

use super::{GuidesSettings, SmartSnapStrength};
use crate::document::{BoxTransform, Edit, ResizeHandle, edit_bounds, rotated_world_aabb};
use crate::ink::PageRect;
use crate::ui;

/// Standard 0.5 inch page margin in PDF points.
pub(crate) const PAGE_MARGIN_PT: f32 = 36.0;
/// Maximum number of nearest siblings evaluated during live smart-guide computation.
pub(crate) const MAX_SMART_GUIDE_SIBLINGS: usize = 60;

const SAFE_COMPUTE_ZOOM_MIN: f32 = 0.15;
const CANDIDATE_TIE_EPS_PT: f32 = 0.35;
const EQUAL_SPACING_OVERLAP_TOLERANCE_PT: f32 = 8.0;
const EQUAL_SPACING_MIN_TOTAL_FREE_PT: f32 = 6.0;
const EQUAL_SPACING_MIN_REF_GAP_PT: f32 = 4.0;
const RESIZE_MIN_BOX_SIZE_PT: f32 = 8.0;
const RESIZE_MIN_EXTENT_PT: f32 = 1e-3;
const ASPECT_LINE_MATCH_EPS_PT: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SmartGuideKind {
    Page,
    Edge,
    Center,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SmartGuideOrientation {
    Vertical,
    Horizontal,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SmartGuideLine {
    pub orientation: SmartGuideOrientation,
    /// Coordinate along the perpendicular axis (`x` for vertical, `y` for horizontal) in page points.
    pub position: f32,
    /// Start extent along the line's axis in page points.
    pub start: f32,
    /// End extent along the line's axis in page points.
    pub end: f32,
    pub kind: SmartGuideKind,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SmartSpacingSegment {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SmartSpacingGuide {
    pub orientation: SmartGuideOrientation,
    /// Each segment represents one equal gap span between neighboring boxes.
    pub segments: Vec<SmartSpacingSegment>,
    pub gap_pt: i32,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct SmartGuidesResult {
    /// Snapped delta to apply to the moving box (`(0.0, 0.0)` when snap is disabled or bypassed).
    pub snap_dx: f32,
    pub snap_dy: f32,
    pub lines: Vec<SmartGuideLine>,
    pub spacing: Vec<SmartSpacingGuide>,
}

impl SmartGuidesResult {
    #[inline]
    pub fn empty() -> Self {
        Self::default()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.lines.is_empty() && self.spacing.is_empty()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SmartResizeResult {
    pub box_rect: PageRect,
    pub guides: SmartGuidesResult,
}

/// Returns `(threshold_px, apply_snap)` for the configured snap strength,
/// matching `resolveSmartSnapConfig` in `src/core/guides-config.ts`.
///
/// Visual-only mode (`Off`) returns a 3px highlight tolerance with `apply_snap = false`.
#[inline]
pub(crate) const fn resolve_smart_snap_config(strength: SmartSnapStrength) -> (f32, bool) {
    match strength {
        SmartSnapStrength::Off => (3.0, false),
        SmartSnapStrength::Subtle => (4.0, true),
        SmartSnapStrength::Balanced => (6.0, true),
        SmartSnapStrength::Strong => (10.0, true),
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
fn is_valid_rect(b: PageRect) -> bool {
    b.x.is_finite()
        && b.y.is_finite()
        && b.width.is_finite()
        && b.height.is_finite()
        && b.width >= 0.0
        && b.height >= 0.0
}

#[inline]
fn is_visible_sibling_box(b: PageRect) -> bool {
    is_valid_rect(b) && !(b.width < 1.0 && b.height < 1.0)
}

#[inline]
fn safe_compute_zoom(zoom: f32) -> f32 {
    if zoom.is_finite() && zoom > 0.0 {
        zoom.max(SAFE_COMPUTE_ZOOM_MIN)
    } else {
        1.0
    }
}

/// Collects world-space axis-aligned bounding boxes of all visible sibling
/// annotations on `page`, excluding any indices present in `excluded_indices`
/// (which must be sorted ascending, as in `ObjectSelection::indices`).
///
/// Locked siblings on the same page are included as alignment references,
/// matching `isVisibleSibling` in `src/utils/smart-guides.ts`.
pub(crate) fn collect_sibling_boxes(
    edits: &[Edit],
    page: usize,
    excluded_indices: &[usize],
) -> Vec<PageRect> {
    let mut out = Vec::new();
    for (idx, edit) in edits.iter().enumerate() {
        if edit.page() != page {
            continue;
        }
        if excluded_indices.binary_search(&idx).is_ok() {
            continue;
        }
        let Some(raw) = edit_bounds(edit) else {
            continue;
        };
        let world = rotated_world_aabb(raw, edit_rotation(edit));
        if is_visible_sibling_box(world) {
            out.push(world);
        }
    }
    out
}

fn collect_closest_sibling_boxes<'a>(
    moving_box: PageRect,
    siblings: &'a [PageRect],
    max_count: usize,
) -> Cow<'a, [PageRect]> {
    if siblings.len() <= max_count {
        return Cow::Borrowed(siblings);
    }

    let m_cx = moving_box.x + moving_box.width * 0.5;
    let m_cy = moving_box.y + moving_box.height * 0.5;
    let mut scored: Vec<(PageRect, f32)> = siblings
        .iter()
        .copied()
        .filter(|&b| is_visible_sibling_box(b))
        .map(|b| {
            let dx = b.x + b.width * 0.5 - m_cx;
            let dy = b.y + b.height * 0.5 - m_cy;
            (b, dx * dx + dy * dy)
        })
        .collect();

    if scored.len() > max_count {
        scored.select_nth_unstable_by(max_count, |a, b| a.1.total_cmp(&b.1));
        scored.truncate(max_count);
    }
    scored.sort_unstable_by(|a, b| a.1.total_cmp(&b.1));
    Cow::Owned(scored.into_iter().map(|(b, _)| b).collect())
}

#[derive(Clone, Copy)]
struct AxisCandidate {
    target_coord: f32,
    delta: f32,
    abs_delta: f32,
    kind: SmartGuideKind,
    span_start: f32,
    span_end: f32,
    priority: u8,
}

fn pick_best(candidates: &[AxisCandidate]) -> Option<AxisCandidate> {
    let mut best = *candidates.first()?;
    for &c in &candidates[1..] {
        if c.abs_delta < best.abs_delta - CANDIDATE_TIE_EPS_PT
            || ((c.abs_delta - best.abs_delta).abs() <= CANDIDATE_TIE_EPS_PT
                && c.priority < best.priority)
        {
            best = c;
        }
    }
    Some(best)
}

/// Computes restrained Smart Guidelines and magnetic snap offsets while moving
/// an object or group on `page`.
#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn compute_smart_move_guides(
    moving_box: PageRect,
    edits: &[Edit],
    page: usize,
    excluded_indices: &[usize],
    page_size: (f32, f32),
    zoom: f32,
    guides: GuidesSettings,
    bypass_snap: bool,
) -> SmartGuidesResult {
    if !guides.enabled || bypass_snap {
        return SmartGuidesResult::empty();
    }
    let siblings = collect_sibling_boxes(edits, page, excluded_indices);
    compute_smart_move_guides_from_boxes(
        moving_box,
        &siblings,
        page_size,
        zoom,
        guides,
        bypass_snap,
    )
}

/// Hot-path Smart Guidelines computation operating on pre-collected visible
/// sibling world AABBs for the active page.
pub(crate) fn compute_smart_move_guides_from_boxes(
    moving_box: PageRect,
    sibling_boxes: &[PageRect],
    (page_w, page_h): (f32, f32),
    zoom: f32,
    guides: GuidesSettings,
    bypass_snap: bool,
) -> SmartGuidesResult {
    if !guides.enabled || bypass_snap || !is_valid_rect(moving_box) {
        return SmartGuidesResult::empty();
    }

    let any_enabled = guides.smart_page_center
        || guides.smart_object_edges
        || guides.smart_object_centers
        || guides.smart_equal_spacing;
    if !any_enabled {
        return SmartGuidesResult::empty();
    }

    let safe_zoom = safe_compute_zoom(zoom);
    let (threshold_px, apply_snap) = resolve_smart_snap_config(guides.smart_snap_strength);
    let threshold_pt = threshold_px / safe_zoom;

    let m_left = moving_box.x;
    let m_right = moving_box.x + moving_box.width;
    let m_cx = moving_box.x + moving_box.width * 0.5;
    let m_top = moving_box.y;
    let m_bottom = moving_box.y + moving_box.height;
    let m_cy = moving_box.y + moving_box.height * 0.5;

    let mut x_candidates: Vec<AxisCandidate> = Vec::with_capacity(16);
    let mut y_candidates: Vec<AxisCandidate> = Vec::with_capacity(16);

    let mut consider_x = |target_coord: f32,
                          moving_coord: f32,
                          kind: SmartGuideKind,
                          span_start: f32,
                          span_end: f32,
                          priority: u8| {
        let delta = target_coord - moving_coord;
        let abs_delta = delta.abs();
        if abs_delta <= threshold_pt {
            x_candidates.push(AxisCandidate {
                target_coord,
                delta,
                abs_delta,
                kind,
                span_start,
                span_end,
                priority,
            });
        }
    };

    let mut consider_y = |target_coord: f32,
                          moving_coord: f32,
                          kind: SmartGuideKind,
                          span_start: f32,
                          span_end: f32,
                          priority: u8| {
        let delta = target_coord - moving_coord;
        let abs_delta = delta.abs();
        if abs_delta <= threshold_pt {
            y_candidates.push(AxisCandidate {
                target_coord,
                delta,
                abs_delta,
                kind,
                span_start,
                span_end,
                priority,
            });
        }
    };

    // 1. Page center & standard margins
    if guides.smart_page_center
        && page_w.is_finite()
        && page_h.is_finite()
        && page_w > 0.0
        && page_h > 0.0
    {
        let page_cx = page_w * 0.5;
        let page_cy = page_h * 0.5;
        consider_x(page_cx, m_cx, SmartGuideKind::Page, 0.0, page_h, 0);
        consider_y(page_cy, m_cy, SmartGuideKind::Page, 0.0, page_w, 0);

        if page_w > PAGE_MARGIN_PT * 3.0 {
            consider_x(PAGE_MARGIN_PT, m_left, SmartGuideKind::Page, 0.0, page_h, 2);
            consider_x(
                page_w - PAGE_MARGIN_PT,
                m_right,
                SmartGuideKind::Page,
                0.0,
                page_h,
                2,
            );
        }
        if page_h > PAGE_MARGIN_PT * 3.0 {
            consider_y(PAGE_MARGIN_PT, m_top, SmartGuideKind::Page, 0.0, page_w, 2);
            consider_y(
                page_h - PAGE_MARGIN_PT,
                m_bottom,
                SmartGuideKind::Page,
                0.0,
                page_w,
                2,
            );
        }
    }

    let valid_siblings =
        collect_closest_sibling_boxes(moving_box, sibling_boxes, MAX_SMART_GUIDE_SIBLINGS);

    // 2. Sibling edge & center alignment
    if guides.smart_object_edges || guides.smart_object_centers {
        for &b in valid_siblings.iter() {
            if !is_visible_sibling_box(b) {
                continue;
            }
            let b_left = b.x;
            let b_right = b.x + b.width;
            let b_cx = b.x + b.width * 0.5;
            let b_top = b.y;
            let b_bottom = b.y + b.height;
            let b_cy = b.y + b.height * 0.5;

            let y_span_start = m_top.min(b_top);
            let y_span_end = m_bottom.max(b_bottom);
            let x_span_start = m_left.min(b_left);
            let x_span_end = m_right.max(b_right);

            if guides.smart_object_centers {
                consider_x(
                    b_cx,
                    m_cx,
                    SmartGuideKind::Center,
                    y_span_start,
                    y_span_end,
                    1,
                );
                consider_y(
                    b_cy,
                    m_cy,
                    SmartGuideKind::Center,
                    x_span_start,
                    x_span_end,
                    1,
                );
            }

            if guides.smart_object_edges {
                consider_x(
                    b_left,
                    m_left,
                    SmartGuideKind::Edge,
                    y_span_start,
                    y_span_end,
                    1,
                );
                consider_x(
                    b_right,
                    m_right,
                    SmartGuideKind::Edge,
                    y_span_start,
                    y_span_end,
                    1,
                );
                consider_x(
                    b_right,
                    m_left,
                    SmartGuideKind::Edge,
                    y_span_start,
                    y_span_end,
                    2,
                );
                consider_x(
                    b_left,
                    m_right,
                    SmartGuideKind::Edge,
                    y_span_start,
                    y_span_end,
                    2,
                );

                consider_y(
                    b_top,
                    m_top,
                    SmartGuideKind::Edge,
                    x_span_start,
                    x_span_end,
                    1,
                );
                consider_y(
                    b_bottom,
                    m_bottom,
                    SmartGuideKind::Edge,
                    x_span_start,
                    x_span_end,
                    1,
                );
                consider_y(
                    b_bottom,
                    m_top,
                    SmartGuideKind::Edge,
                    x_span_start,
                    x_span_end,
                    2,
                );
                consider_y(
                    b_top,
                    m_bottom,
                    SmartGuideKind::Edge,
                    x_span_start,
                    x_span_end,
                    2,
                );
            }
        }
    }

    let best_x = pick_best(&x_candidates);
    let best_y = pick_best(&y_candidates);

    let mut snap_dx = if apply_snap {
        best_x.map_or(0.0, |c| c.delta)
    } else {
        0.0
    };
    let mut snap_dy = if apply_snap {
        best_y.map_or(0.0, |c| c.delta)
    } else {
        0.0
    };

    let mut lines = Vec::with_capacity(2);
    if let Some(bx) = best_x {
        lines.push(SmartGuideLine {
            orientation: SmartGuideOrientation::Vertical,
            position: bx.target_coord,
            start: bx.span_start,
            end: bx.span_end,
            kind: bx.kind,
        });
    }
    if let Some(by) = best_y {
        lines.push(SmartGuideLine {
            orientation: SmartGuideOrientation::Horizontal,
            position: by.target_coord,
            start: by.span_start,
            end: by.span_end,
            kind: by.kind,
        });
    }

    // 3. Equal spacing (at most 1 crisp callout)
    let mut spacing = Vec::with_capacity(1);
    if guides.smart_equal_spacing && valid_siblings.len() >= 2 {
        let snapped_box = PageRect {
            x: moving_box.x + snap_dx,
            y: moving_box.y + snap_dy,
            width: moving_box.width,
            height: moving_box.height,
        };

        let allow_x_snap = best_x.is_none() && apply_snap;
        if let Some((delta, guide)) =
            find_horizontal_equal_spacing(snapped_box, &valid_siblings, threshold_pt, allow_x_snap)
        {
            if allow_x_snap {
                snap_dx += delta;
            }
            spacing.push(guide);
        } else {
            let allow_y_snap = best_y.is_none() && apply_snap;
            if let Some((delta, guide)) = find_vertical_equal_spacing(
                snapped_box,
                &valid_siblings,
                threshold_pt,
                allow_y_snap,
            ) {
                if allow_y_snap {
                    snap_dy += delta;
                }
                spacing.push(guide);
            }
        }
    }

    SmartGuidesResult {
        snap_dx,
        snap_dy,
        lines,
        spacing,
    }
}

#[inline]
fn boxes_overlap_y(a: PageRect, b: PageRect) -> bool {
    (a.y + a.height).min(b.y + b.height) > a.y.max(b.y) - EQUAL_SPACING_OVERLAP_TOLERANCE_PT
}

#[inline]
fn boxes_overlap_x(a: PageRect, b: PageRect) -> bool {
    (a.x + a.width).min(b.x + b.width) > a.x.max(b.x) - EQUAL_SPACING_OVERLAP_TOLERANCE_PT
}

fn find_horizontal_equal_spacing(
    moving: PageRect,
    siblings: &[PageRect],
    threshold_pt: f32,
    allow_snap: bool,
) -> Option<(f32, SmartSpacingGuide)> {
    let mut left_neighbors: Vec<PageRect> = Vec::new();
    let mut right_neighbors: Vec<PageRect> = Vec::new();

    for &b in siblings {
        if !is_visible_sibling_box(b) || !boxes_overlap_y(moving, b) {
            continue;
        }
        if b.x + b.width <= moving.x + threshold_pt {
            left_neighbors.push(b);
        }
        if b.x >= moving.x + moving.width - threshold_pt {
            right_neighbors.push(b);
        }
    }

    if left_neighbors.len() + right_neighbors.len() < 2 {
        return None;
    }

    left_neighbors.sort_by(|a, b| (b.x + b.width).total_cmp(&(a.x + a.width)));
    right_neighbors.sort_by(|a, b| a.x.total_cmp(&b.x));

    // Case A: Moving box sits cleanly between a left and right neighbor.
    if let (Some(&left), Some(&right)) = (left_neighbors.first(), right_neighbors.first()) {
        let total_free = right.x - (left.x + left.width) - moving.width;
        if total_free >= EQUAL_SPACING_MIN_TOTAL_FREE_PT {
            let target_gap = total_free * 0.5;
            let target_x = left.x + left.width + target_gap;
            let delta = target_x - moving.x;
            if delta.abs() <= threshold_pt {
                let mx = if allow_snap { target_x } else { moving.x };
                let mid_y = moving.y + moving.height * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Horizontal,
                        gap_pt: target_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: left.x + left.width,
                                y1: mid_y,
                                x2: mx,
                                y2: mid_y,
                            },
                            SmartSpacingSegment {
                                x1: mx + moving.width,
                                y1: mid_y,
                                x2: right.x,
                                y2: mid_y,
                            },
                        ],
                    },
                ));
            }
        }
    }

    // Case B: Moving box sits to the right of two consecutive neighbors with matching gap.
    if left_neighbors.len() >= 2 {
        let l1 = left_neighbors[0];
        let l2 = left_neighbors[1];
        let ref_gap = l1.x - (l2.x + l2.width);
        if ref_gap >= EQUAL_SPACING_MIN_REF_GAP_PT {
            let target_x = l1.x + l1.width + ref_gap;
            let delta = target_x - moving.x;
            if delta.abs() <= threshold_pt {
                let mx = if allow_snap { target_x } else { moving.x };
                let mid_y = moving.y + moving.height * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Horizontal,
                        gap_pt: ref_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: l2.x + l2.width,
                                y1: mid_y,
                                x2: l1.x,
                                y2: mid_y,
                            },
                            SmartSpacingSegment {
                                x1: l1.x + l1.width,
                                y1: mid_y,
                                x2: mx,
                                y2: mid_y,
                            },
                        ],
                    },
                ));
            }
        }
    }

    // Case C: Symmetric — moving box sits to the left of two consecutive neighbors with matching gap.
    if right_neighbors.len() >= 2 {
        let r1 = right_neighbors[0];
        let r2 = right_neighbors[1];
        let ref_gap = r2.x - (r1.x + r1.width);
        if ref_gap >= EQUAL_SPACING_MIN_REF_GAP_PT {
            let target_x = r1.x - ref_gap - moving.width;
            let delta = target_x - moving.x;
            if delta.abs() <= threshold_pt {
                let mx = if allow_snap { target_x } else { moving.x };
                let mid_y = moving.y + moving.height * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Horizontal,
                        gap_pt: ref_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: mx + moving.width,
                                y1: mid_y,
                                x2: r1.x,
                                y2: mid_y,
                            },
                            SmartSpacingSegment {
                                x1: r1.x + r1.width,
                                y1: mid_y,
                                x2: r2.x,
                                y2: mid_y,
                            },
                        ],
                    },
                ));
            }
        }
    }

    None
}

fn find_vertical_equal_spacing(
    moving: PageRect,
    siblings: &[PageRect],
    threshold_pt: f32,
    allow_snap: bool,
) -> Option<(f32, SmartSpacingGuide)> {
    let mut top_neighbors: Vec<PageRect> = Vec::new();
    let mut bottom_neighbors: Vec<PageRect> = Vec::new();

    for &b in siblings {
        if !is_visible_sibling_box(b) || !boxes_overlap_x(moving, b) {
            continue;
        }
        if b.y + b.height <= moving.y + threshold_pt {
            top_neighbors.push(b);
        }
        if b.y >= moving.y + moving.height - threshold_pt {
            bottom_neighbors.push(b);
        }
    }

    if top_neighbors.len() + bottom_neighbors.len() < 2 {
        return None;
    }

    top_neighbors.sort_by(|a, b| (b.y + b.height).total_cmp(&(a.y + a.height)));
    bottom_neighbors.sort_by(|a, b| a.y.total_cmp(&b.y));

    // Case A: Moving box sits cleanly between a top and bottom neighbor.
    if let (Some(&top), Some(&bottom)) = (top_neighbors.first(), bottom_neighbors.first()) {
        let total_free = bottom.y - (top.y + top.height) - moving.height;
        if total_free >= EQUAL_SPACING_MIN_TOTAL_FREE_PT {
            let target_gap = total_free * 0.5;
            let target_y = top.y + top.height + target_gap;
            let delta = target_y - moving.y;
            if delta.abs() <= threshold_pt {
                let my = if allow_snap { target_y } else { moving.y };
                let mid_x = moving.x + moving.width * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Vertical,
                        gap_pt: target_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: top.y + top.height,
                                x2: mid_x,
                                y2: my,
                            },
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: my + moving.height,
                                x2: mid_x,
                                y2: bottom.y,
                            },
                        ],
                    },
                ));
            }
        }
    }

    // Case B: Moving box sits below two consecutive neighbors with matching gap.
    if top_neighbors.len() >= 2 {
        let t1 = top_neighbors[0];
        let t2 = top_neighbors[1];
        let ref_gap = t1.y - (t2.y + t2.height);
        if ref_gap >= EQUAL_SPACING_MIN_REF_GAP_PT {
            let target_y = t1.y + t1.height + ref_gap;
            let delta = target_y - moving.y;
            if delta.abs() <= threshold_pt {
                let my = if allow_snap { target_y } else { moving.y };
                let mid_x = moving.x + moving.width * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Vertical,
                        gap_pt: ref_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: t2.y + t2.height,
                                x2: mid_x,
                                y2: t1.y,
                            },
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: t1.y + t1.height,
                                x2: mid_x,
                                y2: my,
                            },
                        ],
                    },
                ));
            }
        }
    }

    // Case C: Symmetric — moving box sits above two consecutive neighbors with matching gap.
    if bottom_neighbors.len() >= 2 {
        let b1 = bottom_neighbors[0];
        let b2 = bottom_neighbors[1];
        let ref_gap = b2.y - (b1.y + b1.height);
        if ref_gap >= EQUAL_SPACING_MIN_REF_GAP_PT {
            let target_y = b1.y - ref_gap - moving.height;
            let delta = target_y - moving.y;
            if delta.abs() <= threshold_pt {
                let my = if allow_snap { target_y } else { moving.y };
                let mid_x = moving.x + moving.width * 0.5;
                return Some((
                    delta,
                    SmartSpacingGuide {
                        orientation: SmartGuideOrientation::Vertical,
                        gap_pt: ref_gap.round() as i32,
                        segments: vec![
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: my + moving.height,
                                x2: mid_x,
                                y2: b1.y,
                            },
                            SmartSpacingSegment {
                                x1: mid_x,
                                y1: b1.y + b1.height,
                                x2: mid_x,
                                y2: b2.y,
                            },
                        ],
                    },
                ));
            }
        }
    }

    None
}

/// Computes restrained Smart Guidelines while resizing one edge or corner of an
/// unrotated annotation or group box.
#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn compute_smart_resize_guides(
    resized_box: PageRect,
    handle: ResizeHandle,
    edits: &[Edit],
    page: usize,
    excluded_indices: &[usize],
    page_size: (f32, f32),
    zoom: f32,
    guides: GuidesSettings,
    bypass_snap: bool,
) -> SmartResizeResult {
    if !guides.enabled || bypass_snap {
        return SmartResizeResult {
            box_rect: resized_box,
            guides: SmartGuidesResult::empty(),
        };
    }
    let siblings = collect_sibling_boxes(edits, page, excluded_indices);
    compute_smart_resize_guides_from_boxes(
        resized_box,
        handle,
        &siblings,
        page_size,
        zoom,
        guides,
        bypass_snap,
    )
}

#[derive(Clone, Copy)]
struct ResizeHit {
    target: f32,
    dist: f32,
    kind: SmartGuideKind,
    start: f32,
    end: f32,
}

/// Hot-path Smart Guidelines resize computation operating on pre-collected
/// visible sibling world AABBs.
pub(crate) fn compute_smart_resize_guides_from_boxes(
    resized_box: PageRect,
    handle: ResizeHandle,
    sibling_boxes: &[PageRect],
    (page_w, page_h): (f32, f32),
    zoom: f32,
    guides: GuidesSettings,
    bypass_snap: bool,
) -> SmartResizeResult {
    if !guides.enabled
        || bypass_snap
        || !is_valid_rect(resized_box)
        || (!guides.smart_page_center && !guides.smart_object_edges && !guides.smart_object_centers)
    {
        return SmartResizeResult {
            box_rect: resized_box,
            guides: SmartGuidesResult::empty(),
        };
    }

    let safe_zoom = safe_compute_zoom(zoom);
    let (threshold_px, apply_snap) = resolve_smart_snap_config(guides.smart_snap_strength);
    let threshold_pt = threshold_px / safe_zoom;

    let moves_left = handle.has_west();
    let moves_right = handle.has_east();
    let moves_top = handle.has_north();
    let moves_bottom = handle.has_south();

    let mut next_box = resized_box;
    let mut lines = Vec::with_capacity(2);
    let valid_siblings =
        collect_closest_sibling_boxes(resized_box, sibling_boxes, MAX_SMART_GUIDE_SIBLINGS);

    // 1. Horizontal edge snap (left or right)
    if moves_left || moves_right {
        let active_coord = if moves_left {
            next_box.x
        } else {
            next_box.x + next_box.width
        };
        let mut best: Option<ResizeHit> = None;

        let mut test_x = |target: f32, kind: SmartGuideKind, start: f32, end: f32| {
            let dist = (target - active_coord).abs();
            if dist <= threshold_pt && best.is_none_or(|b| dist < b.dist) {
                best = Some(ResizeHit {
                    target,
                    dist,
                    kind,
                    start,
                    end,
                });
            }
        };

        if guides.smart_page_center && page_w.is_finite() && page_w > 0.0 && page_h.is_finite() {
            test_x(page_w * 0.5, SmartGuideKind::Page, 0.0, page_h);
            if page_w > PAGE_MARGIN_PT * 3.0 {
                test_x(PAGE_MARGIN_PT, SmartGuideKind::Page, 0.0, page_h);
                test_x(page_w - PAGE_MARGIN_PT, SmartGuideKind::Page, 0.0, page_h);
            }
        }
        if guides.smart_object_edges {
            for &b in valid_siblings.iter() {
                if !is_visible_sibling_box(b) {
                    continue;
                }
                let s = next_box.y.min(b.y);
                let e = (next_box.y + next_box.height).max(b.y + b.height);
                test_x(b.x, SmartGuideKind::Edge, s, e);
                test_x(b.x + b.width, SmartGuideKind::Edge, s, e);
            }
        }

        if let Some(hit) = best {
            let mut applied_ok = true;
            if apply_snap {
                if moves_left {
                    let right = next_box.x + next_box.width;
                    if right - hit.target >= RESIZE_MIN_BOX_SIZE_PT {
                        next_box.x = hit.target;
                        next_box.width = right - hit.target;
                    } else {
                        applied_ok = false;
                    }
                } else if moves_right {
                    if hit.target - next_box.x >= RESIZE_MIN_BOX_SIZE_PT {
                        next_box.width = hit.target - next_box.x;
                    } else {
                        applied_ok = false;
                    }
                }
            }
            if applied_ok {
                lines.push(SmartGuideLine {
                    orientation: SmartGuideOrientation::Vertical,
                    position: hit.target,
                    start: hit.start,
                    end: hit.end,
                    kind: hit.kind,
                });
            }
        }
    }

    // 2. Vertical edge snap (top or bottom)
    if moves_top || moves_bottom {
        let active_coord = if moves_top {
            next_box.y
        } else {
            next_box.y + next_box.height
        };
        let mut best: Option<ResizeHit> = None;

        let mut test_y = |target: f32, kind: SmartGuideKind, start: f32, end: f32| {
            let dist = (target - active_coord).abs();
            if dist <= threshold_pt && best.is_none_or(|b| dist < b.dist) {
                best = Some(ResizeHit {
                    target,
                    dist,
                    kind,
                    start,
                    end,
                });
            }
        };

        if guides.smart_page_center && page_h.is_finite() && page_h > 0.0 && page_w.is_finite() {
            test_y(page_h * 0.5, SmartGuideKind::Page, 0.0, page_w);
            if page_h > PAGE_MARGIN_PT * 3.0 {
                test_y(PAGE_MARGIN_PT, SmartGuideKind::Page, 0.0, page_w);
                test_y(page_h - PAGE_MARGIN_PT, SmartGuideKind::Page, 0.0, page_w);
            }
        }
        if guides.smart_object_edges {
            for &b in valid_siblings.iter() {
                if !is_visible_sibling_box(b) {
                    continue;
                }
                let s = next_box.x.min(b.x);
                let e = (next_box.x + next_box.width).max(b.x + b.width);
                test_y(b.y, SmartGuideKind::Edge, s, e);
                test_y(b.y + b.height, SmartGuideKind::Edge, s, e);
            }
        }

        if let Some(hit) = best {
            let mut applied_ok = true;
            if apply_snap {
                if moves_top {
                    let bottom = next_box.y + next_box.height;
                    if bottom - hit.target >= RESIZE_MIN_BOX_SIZE_PT {
                        next_box.y = hit.target;
                        next_box.height = bottom - hit.target;
                    } else {
                        applied_ok = false;
                    }
                } else if moves_bottom {
                    if hit.target - next_box.y >= RESIZE_MIN_BOX_SIZE_PT {
                        next_box.height = hit.target - next_box.y;
                    } else {
                        applied_ok = false;
                    }
                }
            }
            if applied_ok {
                lines.push(SmartGuideLine {
                    orientation: SmartGuideOrientation::Horizontal,
                    position: hit.target,
                    start: hit.start,
                    end: hit.end,
                    kind: hit.kind,
                });
            }
        }
    }

    SmartResizeResult {
        box_rect: next_box,
        guides: SmartGuidesResult {
            snap_dx: 0.0,
            snap_dy: 0.0,
            lines,
            spacing: Vec::new(),
        },
    }
}

/// Applies smart resize snapping to a precomputed `raw_transform`, returning the
/// final `BoxTransform` (which will be used identically by live preview and
/// committed history) and the matching `SmartGuidesResult`.
///
/// - When `keep_aspect` (`Shift`) is false, independently snaps active horizontal
///   and/or vertical edges via [`compute_smart_resize_guides_from_boxes`].
/// - When `keep_aspect` (`Shift`) is true, preserves strict uniform scaling
///   (`scale_x == scale_y`) anchored identically to `compute_resize_transform`,
///   snapping to the closest matched active edge and retaining only guide lines
///   that remain aligned with the resulting uniform-scaled box.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_smart_resize_transform(
    orig_box: PageRect,
    handle: ResizeHandle,
    raw_transform: BoxTransform,
    keep_aspect: bool,
    sibling_boxes: &[PageRect],
    page_size: (f32, f32),
    zoom: f32,
    guides: GuidesSettings,
    bypass_snap: bool,
) -> (BoxTransform, SmartGuidesResult) {
    if !raw_transform.is_finite() || !is_valid_rect(orig_box) {
        return (raw_transform, SmartGuidesResult::empty());
    }

    let raw_box = raw_transform.map_rect(orig_box);
    let mut res = compute_smart_resize_guides_from_boxes(
        raw_box,
        handle,
        sibling_boxes,
        page_size,
        zoom,
        guides,
        bypass_snap,
    );

    if res.guides.is_empty() {
        return (raw_transform, res.guides);
    }

    let (_, apply_snap) = resolve_smart_snap_config(guides.smart_snap_strength);
    if !apply_snap {
        return (raw_transform, res.guides);
    }

    if !keep_aspect {
        let mut final_box = raw_box;
        if orig_box.width > RESIZE_MIN_EXTENT_PT {
            final_box.x = res.box_rect.x;
            final_box.width = res.box_rect.width;
        } else {
            res.guides
                .lines
                .retain(|l| l.orientation != SmartGuideOrientation::Vertical);
        }
        if orig_box.height > RESIZE_MIN_EXTENT_PT {
            final_box.y = res.box_rect.y;
            final_box.height = res.box_rect.height;
        } else {
            res.guides
                .lines
                .retain(|l| l.orientation != SmartGuideOrientation::Horizontal);
        }

        let next_transform = BoxTransform {
            dx: final_box.x - orig_box.x,
            dy: final_box.y - orig_box.y,
            scale_x: if orig_box.width > RESIZE_MIN_EXTENT_PT {
                final_box.width / orig_box.width
            } else {
                raw_transform.scale_x
            },
            scale_y: if orig_box.height > RESIZE_MIN_EXTENT_PT {
                final_box.height / orig_box.height
            } else {
                raw_transform.scale_y
            },
            origin_x: orig_box.x,
            origin_y: orig_box.y,
        };
        return if next_transform.is_finite() {
            (next_transform, res.guides)
        } else {
            (raw_transform, SmartGuidesResult::empty())
        };
    }

    // Aspect-ratio locked resize (`Shift`): keep `scale_x == scale_y`.
    if orig_box.width <= RESIZE_MIN_EXTENT_PT || orig_box.height <= RESIZE_MIN_EXTENT_PT {
        return (raw_transform, SmartGuidesResult::empty());
    }

    let min_scale =
        if orig_box.width >= RESIZE_MIN_BOX_SIZE_PT && orig_box.height >= RESIZE_MIN_BOX_SIZE_PT {
            (RESIZE_MIN_BOX_SIZE_PT / orig_box.width).max(RESIZE_MIN_BOX_SIZE_PT / orig_box.height)
        } else {
            (RESIZE_MIN_BOX_SIZE_PT / orig_box.width.max(orig_box.height)).clamp(0.05, 1.0)
        };

    let mut chosen: Option<(f32, f32)> = None; // (dist_pt, uniform_scale)
    for line in &res.guides.lines {
        let candidate = match line.orientation {
            SmartGuideOrientation::Vertical if handle.has_west() || handle.has_east() => {
                let raw_edge = if handle.has_west() {
                    raw_box.x
                } else {
                    raw_box.x + raw_box.width
                };
                let target_w = if handle.has_west() {
                    (orig_box.x + orig_box.width) - line.position
                } else {
                    line.position - orig_box.x
                };
                let scale = target_w / orig_box.width;
                (scale >= min_scale).then_some(((line.position - raw_edge).abs(), scale))
            }
            SmartGuideOrientation::Horizontal if handle.has_north() || handle.has_south() => {
                let raw_edge = if handle.has_north() {
                    raw_box.y
                } else {
                    raw_box.y + raw_box.height
                };
                let target_h = if handle.has_north() {
                    (orig_box.y + orig_box.height) - line.position
                } else {
                    line.position - orig_box.y
                };
                let scale = target_h / orig_box.height;
                (scale >= min_scale).then_some(((line.position - raw_edge).abs(), scale))
            }
            _ => None,
        };
        if let Some((dist, scale)) = candidate
            && chosen.is_none_or(|(best_dist, _)| dist < best_dist)
        {
            chosen = Some((dist, scale));
        }
    }

    let Some((_, uniform_scale)) = chosen else {
        return (raw_transform, SmartGuidesResult::empty());
    };

    let next_w = orig_box.width * uniform_scale;
    let next_h = orig_box.height * uniform_scale;
    let (x1, y1) = match handle {
        ResizeHandle::Se => (orig_box.x, orig_box.y),
        ResizeHandle::Nw => (
            (orig_box.x + orig_box.width) - next_w,
            (orig_box.y + orig_box.height) - next_h,
        ),
        ResizeHandle::Ne => (orig_box.x, (orig_box.y + orig_box.height) - next_h),
        ResizeHandle::Sw => ((orig_box.x + orig_box.width) - next_w, orig_box.y),
        ResizeHandle::N => (
            orig_box.x + orig_box.width * 0.5 - next_w * 0.5,
            (orig_box.y + orig_box.height) - next_h,
        ),
        ResizeHandle::S => (orig_box.x + orig_box.width * 0.5 - next_w * 0.5, orig_box.y),
        ResizeHandle::E => (
            orig_box.x,
            orig_box.y + orig_box.height * 0.5 - next_h * 0.5,
        ),
        ResizeHandle::W => (
            (orig_box.x + orig_box.width) - next_w,
            orig_box.y + orig_box.height * 0.5 - next_h * 0.5,
        ),
    };

    let next_transform = BoxTransform {
        dx: x1 - orig_box.x,
        dy: y1 - orig_box.y,
        scale_x: uniform_scale,
        scale_y: uniform_scale,
        origin_x: orig_box.x,
        origin_y: orig_box.y,
    };
    if !next_transform.is_finite() {
        return (raw_transform, SmartGuidesResult::empty());
    }

    let final_box = next_transform.map_rect(orig_box);
    res.guides.lines.retain(|line| match line.orientation {
        SmartGuideOrientation::Vertical => {
            let edge = if handle.has_west() {
                final_box.x
            } else {
                final_box.x + final_box.width
            };
            (edge - line.position).abs() <= ASPECT_LINE_MATCH_EPS_PT
        }
        SmartGuideOrientation::Horizontal => {
            let edge = if handle.has_north() {
                final_box.y
            } else {
                final_box.y + final_box.height
            };
            (edge - line.position).abs() <= ASPECT_LINE_MATCH_EPS_PT
        }
    });

    (next_transform, res.guides)
}

/// Appends screen-constant Smart Guidelines (alignment lines, end-ticks, equal-spacing
/// segments with caps, and compact gap callout pills) onto `page_el`, matching
/// `renderSmartGuides` in `src/utils/smart-guides.ts`.
pub(crate) fn append_smart_guides_overlay(
    mut page_el: Div,
    guides: Arc<SmartGuidesResult>,
    zoom: f32,
) -> Div {
    if guides.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return page_el;
    }

    let paint_guides = Arc::clone(&guides);
    page_el = page_el.child(
        canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                paint_smart_guides_overlay(&paint_guides, bounds.origin, zoom, window);
            },
        )
        .absolute()
        .inset_0()
        .size_full(),
    );

    // Compact gap callout pills centered on each equal-spacing segment.
    for sp in &guides.spacing {
        let label = sp.gap_pt.to_string();
        for seg in &sp.segments {
            let mx_px = (seg.x1 + seg.x2) * 0.5 * zoom;
            let my_px = (seg.y1 + seg.y2) * 0.5 * zoom;
            if !mx_px.is_finite() || !my_px.is_finite() {
                continue;
            }
            page_el = page_el.child(
                div()
                    .absolute()
                    .left(px(mx_px - 32.0))
                    .top(px(my_px - 10.0))
                    .w(px(64.0))
                    .h(px(20.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .px(px(4.0))
                            .py(px(1.5))
                            .rounded(px(3.0))
                            .bg(rgb(0xf43f5e))
                            .text_color(rgb(0xffffff))
                            .font_family(ui::FONT_UI)
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(9.5))
                            .line_height(px(11.0))
                            .whitespace_nowrap()
                            .child(label.clone()),
                    ),
            );
        }
    }

    page_el
}

#[allow(clippy::too_many_arguments)]
fn paint_dashed_segment(
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    line_width: f32,
    dash_len: f32,
    gap_len: f32,
    color: Rgba,
    window: &mut Window,
) {
    let dx = x2 - x1;
    let dy = y2 - y1;
    let mut seg_len = dx.hypot(dy);
    if !seg_len.is_finite() || seg_len <= 1e-4 {
        return;
    }
    let ux = dx / seg_len;
    let uy = dy / seg_len;
    let mut ax = x1;
    let mut ay = y1;
    let mut drawing = true;
    let mut remain = dash_len;

    let mut path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    while seg_len > 1e-4 {
        let step = seg_len.min(remain);
        let nx = ax + ux * step;
        let ny = ay + uy * step;
        if drawing {
            path.move_to(point(px(ax), px(ay)));
            path.line_to(point(px(nx), px(ny)));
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
    if let Ok(built) = path.build() {
        window.paint_path(built, color);
    }
}

fn paint_smart_guides_overlay(
    guides: &SmartGuidesResult,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let to_sx = |x_pt: f32| ox + x_pt * zoom;
    let to_sy = |y_pt: f32| oy + y_pt * zoom;

    // 1. Alignment lines (indigo dashed for page guides, pink solid + ticks for object guides)
    let line_halo = rgba(0xffffffc7); // rgba(255, 255, 255, 0.78)
    for line in &guides.lines {
        let (x1, y1, x2, y2) = match line.orientation {
            SmartGuideOrientation::Vertical => (
                to_sx(line.position),
                to_sy(line.start),
                to_sx(line.position),
                to_sy(line.end),
            ),
            SmartGuideOrientation::Horizontal => (
                to_sx(line.start),
                to_sy(line.position),
                to_sx(line.end),
                to_sy(line.position),
            ),
        };
        if !x1.is_finite() || !y1.is_finite() || !x2.is_finite() || !y2.is_finite() {
            continue;
        }

        let color = if line.kind == SmartGuideKind::Page {
            rgba(0x6366f1e6) // #6366f1 @ 0.90 alpha
        } else {
            rgba(0xec4899e6) // #ec4899 @ 0.90 alpha
        };

        if line.kind == SmartGuideKind::Page {
            paint_dashed_segment(x1, y1, x2, y2, 2.1, 4.5, 3.5, line_halo, window);
            paint_dashed_segment(x1, y1, x2, y2, 1.05, 4.5, 3.5, color, window);
        } else {
            let mut halo = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 2.1,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            halo.move_to(point(px(x1), px(y1)));
            halo.line_to(point(px(x2), px(y2)));
            if let Ok(built) = halo.build() {
                window.paint_path(built, line_halo);
            }

            let tick = 3.0;
            let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 1.05,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            stroke.move_to(point(px(x1), px(y1)));
            stroke.line_to(point(px(x2), px(y2)));
            match line.orientation {
                SmartGuideOrientation::Vertical => {
                    stroke.move_to(point(px(x1 - tick), px(y1)));
                    stroke.line_to(point(px(x1 + tick), px(y1)));
                    stroke.move_to(point(px(x2 - tick), px(y2)));
                    stroke.line_to(point(px(x2 + tick), px(y2)));
                }
                SmartGuideOrientation::Horizontal => {
                    stroke.move_to(point(px(x1), px(y1 - tick)));
                    stroke.line_to(point(px(x1), px(y1 + tick)));
                    stroke.move_to(point(px(x2), px(y2 - tick)));
                    stroke.line_to(point(px(x2), px(y2 + tick)));
                }
            }
            if let Ok(built) = stroke.build() {
                window.paint_path(built, color);
            }
        }
    }

    // 2. Equal-spacing segments + perpendicular end-caps
    let spacing_halo = rgba(0xffffffcc); // rgba(255, 255, 255, 0.80)
    let spacing_color = rgb(0xf43f5e);
    let cap = 4.0;
    for sp in &guides.spacing {
        let mut halo = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 2.2,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.15,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        let mut has_any = false;
        for seg in &sp.segments {
            let x1 = to_sx(seg.x1);
            let y1 = to_sy(seg.y1);
            let x2 = to_sx(seg.x2);
            let y2 = to_sy(seg.y2);
            if !x1.is_finite() || !y1.is_finite() || !x2.is_finite() || !y2.is_finite() {
                continue;
            }
            has_any = true;
            for b in [&mut halo, &mut stroke] {
                b.move_to(point(px(x1), px(y1)));
                b.line_to(point(px(x2), px(y2)));
                match sp.orientation {
                    SmartGuideOrientation::Horizontal => {
                        b.move_to(point(px(x1), px(y1 - cap)));
                        b.line_to(point(px(x1), px(y1 + cap)));
                        b.move_to(point(px(x2), px(y2 - cap)));
                        b.line_to(point(px(x2), px(y2 + cap)));
                    }
                    SmartGuideOrientation::Vertical => {
                        b.move_to(point(px(x1 - cap), px(y1)));
                        b.line_to(point(px(x1 + cap), px(y1)));
                        b.move_to(point(px(x2 - cap), px(y2)));
                        b.line_to(point(px(x2 + cap), px(y2)));
                    }
                }
            }
        }
        if has_any {
            if let Ok(built) = halo.build() {
                window.paint_path(built, spacing_halo);
            }
            if let Ok(built) = stroke.build() {
                window.paint_path(built, spacing_color);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::compute_resize_transform;
    use crate::ink::{FittedShape, ShapeStroke, Vec2};

    fn rect_edit(page: usize, x: f32, y: f32, w: f32, h: f32, rotation: f32, locked: bool) -> Edit {
        // ShapeStroke::bounding_box pads by `width * 0.5 + 2.0`. Use width = 0.0 and
        // inset by 2.0 so `edit_bounds` equals the exact requested `(x, y, w, h)`.
        let pad = 2.0;
        let inner = PageRect {
            x: x + pad,
            y: y + pad,
            width: (w - pad * 2.0).max(1.0),
            height: (h - pad * 2.0).max(1.0),
        };
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Rectangle { box_rect: inner },
            color: 0x0000_0000,
            width: 0.0,
            opacity: 1.0,
            style: Default::default(),
            rotation,
            locked,
        })
    }

    fn rect(x: f32, y: f32, width: f32, height: f32) -> PageRect {
        PageRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn snap_strength_thresholds_and_visual_only_mode() {
        assert_eq!(
            resolve_smart_snap_config(SmartSnapStrength::Off),
            (3.0, false)
        );
        assert_eq!(
            resolve_smart_snap_config(SmartSnapStrength::Subtle),
            (4.0, true)
        );
        assert_eq!(
            resolve_smart_snap_config(SmartSnapStrength::Balanced),
            (6.0, true)
        );
        assert_eq!(
            resolve_smart_snap_config(SmartSnapStrength::Strong),
            (10.0, true)
        );

        let page = (600.0, 800.0);
        // Box center is at x = 298 (2pt off page center 300), y = 100.
        let moving = rect(258.0, 80.0, 80.0, 40.0);

        let off_cfg = GuidesSettings {
            smart_snap_strength: SmartSnapStrength::Off,
            ..GuidesSettings::default()
        };
        let off_res = compute_smart_move_guides_from_boxes(moving, &[], page, 1.0, off_cfg, false);
        assert_eq!(off_res.snap_dx, 0.0, "Off must not pull magnetically");
        assert_eq!(off_res.snap_dy, 0.0);
        assert_eq!(
            off_res.lines.len(),
            1,
            "Off keeps visual-only guide within 3px"
        );
        assert_eq!(off_res.lines[0].position, 300.0);

        // 5pt away: misses Subtle (4px), hits Balanced (6px) and Strong (10px).
        let moving_5 = rect(255.0, 80.0, 80.0, 40.0);
        let subtle_res = compute_smart_move_guides_from_boxes(
            moving_5,
            &[],
            page,
            1.0,
            GuidesSettings {
                smart_snap_strength: SmartSnapStrength::Subtle,
                ..GuidesSettings::default()
            },
            false,
        );
        assert!(subtle_res.is_empty());

        let balanced_res = compute_smart_move_guides_from_boxes(
            moving_5,
            &[],
            page,
            1.0,
            GuidesSettings::default(),
            false,
        );
        assert!((balanced_res.snap_dx - 5.0).abs() < 1e-4);

        // 8pt away: misses Balanced (6px), hits Strong (10px).
        let moving_8 = rect(252.0, 80.0, 80.0, 40.0);
        let balanced_miss = compute_smart_move_guides_from_boxes(
            moving_8,
            &[],
            page,
            1.0,
            GuidesSettings::default(),
            false,
        );
        assert!(balanced_miss.is_empty());
        let strong_hit = compute_smart_move_guides_from_boxes(
            moving_8,
            &[],
            page,
            1.0,
            GuidesSettings {
                smart_snap_strength: SmartSnapStrength::Strong,
                ..GuidesSettings::default()
            },
            false,
        );
        assert!((strong_hit.snap_dx - 8.0).abs() < 1e-4);
    }

    #[test]
    fn move_snaps_to_page_center_and_margins_and_respects_small_page_guard() {
        let cfg = GuidesSettings::default();
        // Page center snap
        let near_center = rect(257.0, 377.0, 80.0, 40.0); // center (297, 397) vs (300, 400)
        let res =
            compute_smart_move_guides_from_boxes(near_center, &[], (600.0, 800.0), 1.0, cfg, false);
        assert!((res.snap_dx - 3.0).abs() < 1e-4);
        assert!((res.snap_dy - 3.0).abs() < 1e-4);
        assert_eq!(res.lines.len(), 2);
        assert!(res.lines.iter().all(|l| l.kind == SmartGuideKind::Page));

        // Left & top 36pt page margins
        let near_margin = rect(39.0, 33.0, 80.0, 40.0);
        let m_res =
            compute_smart_move_guides_from_boxes(near_margin, &[], (600.0, 800.0), 1.0, cfg, false);
        assert!((m_res.snap_dx - -3.0).abs() < 1e-4);
        assert!((m_res.snap_dy - 3.0).abs() < 1e-4);

        // Right & bottom margins (600 - 36 = 564, 800 - 36 = 764)
        let near_far_margin = rect(481.0, 727.0, 80.0, 40.0); // right=561 (+3), bottom=767 (-3)
        let fm_res = compute_smart_move_guides_from_boxes(
            near_far_margin,
            &[],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((fm_res.snap_dx - 3.0).abs() < 1e-4);
        assert!((fm_res.snap_dy - -3.0).abs() < 1e-4);

        // Small page (<= 3 * 36 = 108) must NOT emit margin guides.
        // Center of box is x=41 (9pt away from page center 50), left=37 (1pt from 36pt margin).
        let small = rect(37.0, 10.0, 8.0, 8.0);
        let small_res =
            compute_smart_move_guides_from_boxes(small, &[], (100.0, 100.0), 1.0, cfg, false);
        assert!(small_res.is_empty());
    }

    #[test]
    fn move_snaps_to_sibling_edges_centers_and_enforces_priority_and_restraint() {
        let cfg = GuidesSettings::default();
        let sibling = rect(200.0, 100.0, 100.0, 60.0); // left=200, cx=250, right=300, top=100, cy=130, bottom=160

        // Center alignment (priority 1)
        let moving_cx = rect(218.0, 220.0, 60.0, 40.0); // m_cx=248 vs b_cx=250
        let res_c = compute_smart_move_guides_from_boxes(
            moving_cx,
            &[sibling],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_c.snap_dx - 2.0).abs() < 1e-4);
        assert_eq!(res_c.lines.len(), 1);
        assert_eq!(res_c.lines[0].kind, SmartGuideKind::Center);
        assert_eq!(res_c.lines[0].start, 100.0);
        assert_eq!(res_c.lines[0].end, 260.0);

        // Edge alignment (left-to-left)
        let moving_edge = rect(203.0, 220.0, 60.0, 40.0);
        let res_e = compute_smart_move_guides_from_boxes(
            moving_edge,
            &[sibling],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_e.snap_dx - -3.0).abs() < 1e-4);
        assert_eq!(res_e.lines[0].kind, SmartGuideKind::Edge);

        // Page center (priority 0) beats sibling right edge (priority 1) on tie within 0.35pt!
        // Page center = 300, sibling right = 300.2; moving cx=299.9 (delta +0.1), moving right=300.0 (delta +0.2)
        let sib_tie = rect(200.2, 100.0, 100.0, 40.0);
        let moving_tie = rect(259.9, 200.0, 80.0, 40.0); // cx = 299.9
        let res_tie = compute_smart_move_guides_from_boxes(
            moving_tie,
            &[sib_tie],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert_eq!(res_tie.lines.len(), 1);
        assert_eq!(res_tie.lines[0].kind, SmartGuideKind::Page);
        assert_eq!(res_tie.lines[0].position, 300.0);
    }

    #[test]
    fn move_equal_spacing_horizontal_and_vertical_cases_and_callout_gap() {
        let cfg = GuidesSettings {
            smart_page_center: false,
            smart_object_edges: false,
            smart_object_centers: false,
            smart_equal_spacing: true,
            ..GuidesSettings::default()
        };

        // Case A (Horizontal): Centered between L (x=50..100) and R (x=260..310).
        // Moving width=60 -> total_free = 260 - 100 - 60 = 100 -> target_gap = 50 -> target_x = 150.
        let left = rect(50.0, 100.0, 50.0, 40.0);
        let right = rect(260.0, 100.0, 50.0, 40.0);
        let moving_mid = rect(147.0, 100.0, 60.0, 40.0);
        let res_a = compute_smart_move_guides_from_boxes(
            moving_mid,
            &[left, right],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_a.snap_dx - 3.0).abs() < 1e-4);
        assert_eq!(res_a.spacing.len(), 1);
        assert_eq!(
            res_a.spacing[0].orientation,
            SmartGuideOrientation::Horizontal
        );
        assert_eq!(res_a.spacing[0].gap_pt, 50);
        assert_eq!(res_a.spacing[0].segments.len(), 2);
        assert_eq!(res_a.spacing[0].segments[0].x1, 100.0);
        assert_eq!(res_a.spacing[0].segments[0].x2, 150.0);
        assert_eq!(res_a.spacing[0].segments[1].x1, 210.0);
        assert_eq!(res_a.spacing[0].segments[1].x2, 260.0);

        // Case B (Horizontal): To the right of L2 (50..100) and L1 (124..174), ref_gap=24 -> target_x = 198.
        let l2 = rect(50.0, 100.0, 50.0, 40.0);
        let l1 = rect(124.0, 100.0, 50.0, 40.0);
        let moving_right = rect(201.0, 100.0, 50.0, 40.0);
        let res_b = compute_smart_move_guides_from_boxes(
            moving_right,
            &[l2, l1],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_b.snap_dx - -3.0).abs() < 1e-4);
        assert_eq!(res_b.spacing.len(), 1);
        assert_eq!(res_b.spacing[0].gap_pt, 24);

        // Case C (Horizontal): To the left of R1 (200..250) and R2 (274..324), ref_gap=24 -> target_x = 126.
        let r1 = rect(200.0, 100.0, 50.0, 40.0);
        let r2 = rect(274.0, 100.0, 50.0, 40.0);
        let moving_left = rect(123.0, 100.0, 50.0, 40.0);
        let res_c = compute_smart_move_guides_from_boxes(
            moving_left,
            &[r1, r2],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_c.snap_dx - 3.0).abs() < 1e-4);
        assert_eq!(res_c.spacing.len(), 1);
        assert_eq!(res_c.spacing[0].gap_pt, 24);

        // Vertical Case A: Centered between T (y=50..90) and B (y=210..250), h=40 -> gap=40 -> target_y=130.
        let top = rect(100.0, 50.0, 60.0, 40.0);
        let bottom = rect(100.0, 210.0, 60.0, 40.0);
        let moving_v = rect(100.0, 134.0, 60.0, 40.0);
        let res_v = compute_smart_move_guides_from_boxes(
            moving_v,
            &[top, bottom],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((res_v.snap_dy - -4.0).abs() < 1e-4);
        assert_eq!(res_v.spacing.len(), 1);
        assert_eq!(
            res_v.spacing[0].orientation,
            SmartGuideOrientation::Vertical
        );
        assert_eq!(res_v.spacing[0].gap_pt, 40);
    }

    #[test]
    fn zoom_scales_threshold_in_page_space_and_caps_siblings_at_60() {
        let cfg = GuidesSettings::default(); // Balanced = 6px
        let moving = rect(256.0, 80.0, 80.0, 40.0); // center x = 296 (4pt from 300)

        // At zoom = 2.0, threshold_pt = 6 / 2 = 3.0pt -> 4pt misses!
        let z2 = compute_smart_move_guides_from_boxes(moving, &[], (600.0, 800.0), 2.0, cfg, false);
        assert!(z2.is_empty());

        // At zoom = 1.0, threshold_pt = 6.0pt -> 4pt hits!
        let z1 = compute_smart_move_guides_from_boxes(moving, &[], (600.0, 800.0), 1.0, cfg, false);
        assert!((z1.snap_dx - 4.0).abs() < 1e-4);

        // At zoom = 0.5, threshold_pt = 12.0pt -> 10pt hits!
        let moving_10 = rect(250.0, 80.0, 80.0, 40.0); // center x = 290 (10pt from 300)
        let z05 =
            compute_smart_move_guides_from_boxes(moving_10, &[], (600.0, 800.0), 0.5, cfg, false);
        assert!((z05.snap_dx - 10.0).abs() < 1e-4);

        // 60 closest siblings cap: put 65 closer siblings away from x=100..142 and y=100..140,
        // and 1 very far sibling aligned at x=100.
        let mut siblings = Vec::new();
        for i in 0..65 {
            siblings.push(rect(
                200.0 + (i % 5) as f32 * 6.0,
                200.0 + (i / 5) as f32 * 6.0,
                10.0,
                10.0,
            ));
        }
        // Very far sibling aligned at x = 100 (dist > 1800pt in Y) should be pruned past 60 closest.
        siblings.push(rect(100.0, 2000.0, 40.0, 40.0));
        let edge_only = GuidesSettings {
            smart_page_center: false,
            smart_object_centers: false,
            smart_equal_spacing: false,
            smart_object_edges: true,
            ..GuidesSettings::default()
        };
        let pruned = compute_smart_move_guides_from_boxes(
            rect(102.0, 100.0, 40.0, 40.0),
            &siblings,
            (600.0, 2500.0),
            1.0,
            edge_only,
            false,
        );
        assert!(
            pruned.is_empty(),
            "Sibling beyond 60 nearest must be pruned"
        );
    }

    #[test]
    fn bypass_alt_disabled_master_and_feature_flags_and_page_exclusion_guards() {
        let edits = vec![
            rect_edit(0, 100.0, 100.0, 60.0, 40.0, 0.0, false),
            rect_edit(0, 200.0, 100.0, 60.0, 40.0, 0.0, true), // locked sibling on page 0 -> valid reference
            rect_edit(1, 150.0, 100.0, 60.0, 40.0, 0.0, false), // page 1 -> must be ignored
        ];
        // Self-exclusion: index 0 excluded, index 1 included, index 2 ignored (other page).
        let sibs = collect_sibling_boxes(&edits, 0, &[0]);
        assert_eq!(sibs.len(), 1);
        assert!((sibs[0].x - 200.0).abs() < 1e-3);

        // Moving box near locked sibling at x=200 snaps!
        let moving = rect(197.0, 200.0, 60.0, 40.0);
        let hit = compute_smart_move_guides(
            moving,
            &edits,
            0,
            &[0],
            (600.0, 800.0),
            1.0,
            GuidesSettings::default(),
            false,
        );
        assert!((hit.snap_dx - 3.0).abs() < 1e-3);

        // Bypass (Alt) returns empty
        let bypassed = compute_smart_move_guides(
            moving,
            &edits,
            0,
            &[0],
            (600.0, 800.0),
            1.0,
            GuidesSettings::default(),
            true,
        );
        assert!(bypassed.is_empty());
        assert_eq!((bypassed.snap_dx, bypassed.snap_dy), (0.0, 0.0));

        // Master disabled returns empty
        let disabled = compute_smart_move_guides(
            moving,
            &edits,
            0,
            &[0],
            (600.0, 800.0),
            1.0,
            GuidesSettings {
                enabled: false,
                ..GuidesSettings::default()
            },
            false,
        );
        assert!(disabled.is_empty());

        // Rotated sibling uses world AABB (100x20 rotated 90° around center (250, 110) -> x=240..260, y=60..160)
        let rot_edits = vec![
            rect_edit(0, 10.0, 10.0, 40.0, 40.0, 0.0, false),
            rect_edit(
                0,
                200.0,
                100.0,
                100.0,
                20.0,
                std::f32::consts::FRAC_PI_2,
                false,
            ),
        ];
        let rot_sibs = collect_sibling_boxes(&rot_edits, 0, &[0]);
        assert_eq!(rot_sibs.len(), 1);
        assert!((rot_sibs[0].x - 240.0).abs() < 1e-2);
        assert!((rot_sibs[0].width - 20.0).abs() < 1e-2);
        assert!((rot_sibs[0].y - 60.0).abs() < 1e-2);
        assert!((rot_sibs[0].height - 100.0).abs() < 1e-2);
    }

    #[test]
    fn resize_snaps_active_edges_respects_min_size_and_preserves_shift_aspect_lock() {
        let cfg = GuidesSettings::default();
        let sibling = rect(250.0, 300.0, 80.0, 60.0); // x=250..330, y=300..360

        // Free SE resize: right edge at 247 snaps to 250, bottom edge at 298 snaps to 300.
        let orig = rect(100.0, 100.0, 100.0, 100.0);
        let raw_t = compute_resize_transform(
            orig,
            ResizeHandle::Se,
            Vec2::new(200.0, 200.0),
            Vec2::new(247.0, 298.0),
            false,
        );
        let (snapped_t, guides) = apply_smart_resize_transform(
            orig,
            ResizeHandle::Se,
            raw_t,
            false,
            &[sibling],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        let snapped_box = snapped_t.map_rect(orig);
        assert!((snapped_box.x - 100.0).abs() < 1e-4);
        assert!((snapped_box.y - 100.0).abs() < 1e-4);
        assert!((snapped_box.x + snapped_box.width - 250.0).abs() < 1e-4);
        assert!((snapped_box.y + snapped_box.height - 300.0).abs() < 1e-4);
        assert_eq!(guides.lines.len(), 2);

        // Shift aspect-locked SE resize on 2:1 box (100x50): snapping right edge to 250 must
        // yield exact 2:1 aspect (150x75) with `scale_x == scale_y`.
        let rect_2_1 = rect(100.0, 100.0, 100.0, 50.0);
        let raw_shift_t = compute_resize_transform(
            rect_2_1,
            ResizeHandle::Se,
            Vec2::new(200.0, 150.0),
            Vec2::new(248.0, 174.0),
            true,
        );
        let (shift_t, shift_guides) = apply_smart_resize_transform(
            rect_2_1,
            ResizeHandle::Se,
            raw_shift_t,
            true,
            &[sibling],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((shift_t.scale_x - shift_t.scale_y).abs() < 1e-5);
        let shift_box = shift_t.map_rect(rect_2_1);
        assert!((shift_box.x + shift_box.width - 250.0).abs() < 1e-4);
        assert!((shift_box.width / shift_box.height - 2.0).abs() < 1e-4);
        assert_eq!(shift_guides.lines.len(), 1);
        assert_eq!(
            shift_guides.lines[0].orientation,
            SmartGuideOrientation::Vertical
        );

        // Min-size guard (< 8pt): resizing W handle past right-8 must NOT collapse box or show ghost line.
        let tiny_sib = rect(196.0, 300.0, 20.0, 20.0);
        let res_min = compute_smart_resize_guides_from_boxes(
            rect(192.0, 100.0, 8.0, 40.0), // right=200, left=192; sibling left=196 -> 200-196=4 < 8
            ResizeHandle::W,
            &[tiny_sib],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert_eq!(res_min.box_rect.width, 8.0);
        assert!(res_min.guides.is_empty());

        // End-to-end `compute_smart_resize_guides` excludes self and snaps to sibling edge.
        let edits = vec![
            rect_edit(0, 100.0, 100.0, 100.0, 80.0, 0.0, false),
            rect_edit(0, 250.0, 260.0, 80.0, 60.0, 0.0, false),
        ];
        let direct = compute_smart_resize_guides(
            rect(100.0, 100.0, 147.0, 80.0),
            ResizeHandle::E,
            &edits,
            0,
            &[0],
            (600.0, 800.0),
            1.0,
            cfg,
            false,
        );
        assert!((direct.box_rect.x + direct.box_rect.width - 250.0).abs() < 1e-3);
        assert_eq!(direct.guides.lines.len(), 1);
        assert_eq!(direct.guides.lines[0].position, 250.0);
    }
}
