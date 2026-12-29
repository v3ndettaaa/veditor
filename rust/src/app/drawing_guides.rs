//! Interactive drawing guides, shape constraints, magnetic vertex/edge snapping,
//! endpoint connection, and vertex-by-vertex polygon drawing.
//!
//! Matches legacy `src/utils/shape-guides.ts`, `src/annotations/tools/shapes.ts`,
//! `src/utils/shape-fit.ts` (`computePolygonDrawGuides`), and `src/input/pointer-handler.ts`,
//! honoring `GuidesSettings` (`app/guides.rs`), `Shift` constraints, `Alt` bypass,
//! and virtual ruler snap priority.

use std::f32::consts::{FRAC_PI_2, PI, TAU};

use gpui::{
    FillOptions, FillRule, LineCap, LineJoin, PathBuilder, PathStyle, Pixels, Point, Rgba,
    StrokeOptions, Window, point, px,
};

use crate::document::Edit;
use crate::ink::{
    FittedShape, HoldAdjustOptions, HoldShapeState, PageRect, ReferenceEdge, RightAngleMarker,
    ShapeAdjustmentGuides, ShapeGuideLine, ShapeGuideLineKind, ShapeStroke, Vec2,
    adjust_fitted_shape_with_guides, build_gpui_path, build_rounded_polygon_outline,
    color_with_opacity, get_fitted_shape_active_tip, paint_shape_guides, point_to_segment_dist_sq,
    resolve_shape_paint_spec,
};

use super::{GuidesSettings, ShapeGeometryPrefs, ShapeStyle, Tool};

/// Screen-space tolerance (logical px) for snapping onto an existing vertex.
pub const VERTEX_SNAP_TOL_PX: f32 = 11.0;
/// Screen-space tolerance (logical px) for snapping onto an existing edge segment.
pub const EDGE_SNAP_TOL_PX: f32 = 9.0;
/// Page-space closing radius around the first polygon vertex (matches `shapes.ts`).
pub const POLYGON_CLOSE_TOL_PT: f32 = 14.0;
/// Minimum page-space distance between consecutive polygon vertices (double-click guard).
pub const POLYGON_DUP_VERTEX_TOL_PT: f32 = 3.0;
/// Screen-space drag distance (logical px) before a Polygon press promotes to regular-polygon drag.
pub const POLYGON_DRAG_THRESHOLD_PX: f32 = 6.0;
/// Screen-space tolerance (logical px) for Connect Lines endpoint coincidence.
pub const CONNECT_LINES_TOL_PX: f32 = 8.0;
/// Minimum screen-space step (logical px) between consecutive sampled freeform points.
pub const FREEFORM_MIN_STEP_PX: f32 = 2.5;
/// Maximum live points retained in memory during a continuous freeform draw gesture.
pub const FREEFORM_MAX_LIVE_POINTS: usize = 1024;
/// Maximum vertices emitted when committing a simplified freeform shape.
pub const FREEFORM_MAX_COMMITTED_POINTS: usize = 128;
/// Minimum total path length (page pt) required to commit a freeform shape.
pub const FREEFORM_MIN_PATH_LEN_PT: f32 = 2.0;

/// Kind of magnetic geometry target hit by [`snap_to_vertex_or_edge`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapTargetKind {
    Vertex,
    Edge,
}

/// Active magnetic snap target used for drawing the Connect Lines ring indicator.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SnapTarget {
    pub point: Vec2,
    pub kind: SnapTargetKind,
}

/// Live keyboard/tool modifiers governing drawing guides and snapping.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DrawModifiers {
    pub shift: bool,
    pub alt: bool,
    /// True when the virtual ruler has latched the current gesture.
    /// Ruler snapping takes strict priority over shape angle/axis/vertex snapping.
    pub ruler_snapped: bool,
}

/// Returns `true` when drawing guides and magnetic snapping are active
/// (master toggle enabled and `Alt` not held).
#[inline]
pub const fn guides_active(guides: GuidesSettings, alt_key: bool) -> bool {
    guides.enabled && !alt_key
}

/// Returns `true` when 15° angle snapping is active for line/arrow/polygon drawing.
///
/// Ruler snapping takes priority (`false`). Otherwise explicit `Shift` always enables
/// 15° snapping, and `guides.default_snap_angle_15` enables it when guides are active.
#[allow(dead_code)]
#[inline]
pub const fn effective_snap_angle_15(guides: GuidesSettings, mods: DrawModifiers) -> bool {
    if mods.ruler_snapped {
        return false;
    }
    mods.shift || (guides.enabled && !mods.alt && guides.default_snap_angle_15)
}

/// Tool-aware 15° angle snapping honoring per-tool `snapAngle15` overrides,
/// global `guides.default_snap_angle_15`, master `guides.enabled`, `Alt` bypass,
/// `Shift` force-snap, and virtual ruler strict priority.
#[inline]
pub const fn effective_snap_angle_15_for_tool(
    tool: Tool,
    guides: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
) -> bool {
    if mods.ruler_snapped {
        return false;
    }
    mods.shift || (!mods.alt && geometry.effective_snap_angle_15(tool, guides))
}

/// Returns `true` when Connect Lines endpoint connection is active on commit.
#[allow(dead_code)]
#[inline]
pub const fn effective_connect_lines(guides: GuidesSettings, mods: DrawModifiers) -> bool {
    guides.enabled && !mods.alt && guides.default_connect_lines
}

/// Tool-aware Connect Endpoints option honoring per-tool `connectLines` overrides,
/// global `guides.default_connect_lines`, master `guides.enabled`, and `Alt` bypass.
#[inline]
pub const fn effective_connect_lines_for_tool(
    tool: Tool,
    guides: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
) -> bool {
    !mods.alt && geometry.effective_connect_lines(tool, guides)
}

/// Returns `true` when aspect-ratio locking (1:1 square / 1:1 circle / regular drag)
/// applies via explicit `Shift` or per-tool `rectangleSquareMode` / `ellipseCircleMode`.
#[inline]
pub const fn effective_aspect_constrain(
    tool: Tool,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
) -> bool {
    mods.shift || geometry.aspect_constrain_for(tool)
}

/// Filters contextual shape guides according to `GuidesSettings` and `Alt` bypass,
/// matching `renderShapeAdjustmentGuides` in `src/utils/shape-guides.ts`.
pub fn filter_shape_guides(
    raw: &ShapeAdjustmentGuides,
    guides: GuidesSettings,
    alt_key: bool,
) -> ShapeAdjustmentGuides {
    if !guides_active(guides, alt_key) || raw.is_empty() {
        return ShapeAdjustmentGuides::default();
    }
    let lines = raw
        .lines
        .iter()
        .copied()
        .filter(|line| match line.kind {
            ShapeGuideLineKind::Symmetry => guides.shape_symmetry,
            ShapeGuideLineKind::Alignment => guides.shape_alignment,
        })
        .collect();
    let right_angles = if guides.shape_right_angles {
        raw.right_angles.clone()
    } else {
        Vec::new()
    };
    ShapeAdjustmentGuides {
        lines,
        right_angles,
    }
}

/// Snaps `current` to the nearest 15° ray from `anchor`, preserving segment length.
/// Pure port of `snapPointTo15` in `src/annotations/tools/shapes.ts`.
pub fn snap_point_to_15(anchor: Vec2, current: Vec2) -> Vec2 {
    let dx = current.x - anchor.x;
    let dy = current.y - anchor.y;
    let len = dx.hypot(dy);
    if len <= 1e-6 {
        return current;
    }
    let step = PI / 12.0; // 15°
    let snapped = (dy.atan2(dx) / step).round() * step;
    Vec2::new(
        anchor.x + len * snapped.cos(),
        anchor.y + len * snapped.sin(),
    )
}

/// Constrains a drag endpoint to a regular shape while `Shift` is held:
/// - `Rectangle` / `Ellipse` / drag `Polygon`: equal width & height preserving drag quadrant;
/// - `Line` / `Arrow`: 15° angle increments preserving length;
/// - other tools: unconstrained.
///
/// Pure port of `constrainShapePoint` in `src/annotations/tools/shapes.ts`.
pub fn constrain_shape_point(tool: Tool, start: Vec2, current: Vec2) -> Vec2 {
    let dx = current.x - start.x;
    let dy = current.y - start.y;
    match tool {
        Tool::Rectangle | Tool::Ellipse | Tool::Polygon => {
            if dx == 0.0 && dy == 0.0 {
                return current;
            }
            let side = dx.abs().max(dy.abs());
            let sx = if dx == 0.0 { 1.0 } else { dx.signum() };
            let sy = if dy == 0.0 { 1.0 } else { dy.signum() };
            Vec2::new(start.x + sx * side, start.y + sy * side)
        }
        Tool::Line | Tool::Arrow => snap_point_to_15(start, current),
        _ => current,
    }
}

/// Magnetically snaps `pt` to the nearest existing shape vertex (`11 / zoom`) or
/// reference edge segment (`9 / zoom`), matching `snapToVertex` in
/// `src/input/pointer-handler.ts`.
pub fn snap_to_vertex_or_edge(
    pt: Vec2,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<SnapTarget> {
    let eff_zoom = zoom.max(0.25);
    let vertex_tol = VERTEX_SNAP_TOL_PX / eff_zoom;
    let mut best_vert: Option<(Vec2, f32)> = None;
    for &v in ref_verts {
        let d = pt.dist(v);
        if d <= vertex_tol && best_vert.is_none_or(|(_, bd)| d < bd) {
            best_vert = Some((v, d));
        }
    }
    if let Some((point, _)) = best_vert {
        return Some(SnapTarget {
            point,
            kind: SnapTargetKind::Vertex,
        });
    }

    let edge_tol = EDGE_SNAP_TOL_PX / eff_zoom;
    let mut best_edge: Option<(Vec2, f32)> = None;
    for edge in ref_edges {
        let dx = edge.b.x - edge.a.x;
        let dy = edge.b.y - edge.a.y;
        let len_sq = dx * dx + dy * dy;
        let proj = if len_sq <= 1e-6 {
            edge.a
        } else {
            let t = (((pt.x - edge.a.x) * dx + (pt.y - edge.a.y) * dy) / len_sq).clamp(0.0, 1.0);
            Vec2::new(edge.a.x + dx * t, edge.a.y + dy * t)
        };
        let d = pt.dist(proj);
        if d <= edge_tol && best_edge.is_none_or(|(_, bd)| d < bd) {
            best_edge = Some((proj, d));
        }
    }
    best_edge.map(|(point, _)| SnapTarget {
        point,
        kind: SnapTargetKind::Edge,
    })
}

/// Single construction site for newly drawn [`ShapeStroke`] values so style
/// extensions on `ShapeStroke` stay localized.
pub fn make_shape_stroke(page: usize, shape: FittedShape, style: ShapeStyle) -> ShapeStroke {
    let paint = style.sanitized_paint_for_shape(&shape);
    let width = if style.width.is_finite() {
        style
            .width
            .clamp(super::SHAPE_MIN_WIDTH, super::SHAPE_MAX_WIDTH)
    } else {
        2.0
    };
    let opacity = if style.opacity.is_finite() {
        style.opacity.clamp(0.01, 1.0)
    } else {
        1.0
    };
    ShapeStroke {
        page,
        shape,
        width,
        color: style.color & 0x00FF_FFFF,
        opacity,
        style: paint,
        rotation: 0.0,
        locked: false,
    }
}

fn normalize_angle_rad(mut a: f32) -> f32 {
    while a > PI {
        a -= TAU;
    }
    while a <= -PI {
        a += TAU;
    }
    a
}

fn extend_guide_segment(a: Vec2, b: Vec2, ext: f32) -> (Vec2, Vec2) {
    let d = b.sub(a);
    let len = d.len();
    if len < 1e-5 {
        return (a, b);
    }
    let ux = d.x / len;
    let uy = d.y / len;
    (
        Vec2::new(a.x - ux * ext, a.y - uy * ext),
        Vec2::new(b.x + ux * ext, b.y + uy * ext),
    )
}

fn perpendicular_distance(p: Vec2, a: Vec2, b: Vec2) -> f32 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len = dx.hypot(dy);
    if len <= 1e-6 {
        return p.dist(a);
    }
    (dy * p.x - dx * p.y + b.x * a.y - b.y * a.x).abs() / len
}

fn signed_polygon_area(points: &[Vec2]) -> f32 {
    if points.len() < 3 {
        return 0.0;
    }
    let mut sum = 0.0_f32;
    for i in 0..points.len() {
        let a = points[i];
        let b = points[(i + 1) % points.len()];
        sum += a.x * b.y - b.x * a.y;
    }
    sum * 0.5
}

fn is_point_in_polygon(pt: Vec2, points: &[Vec2]) -> bool {
    let n = points.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let a = points[i];
        let b = points[j];
        let intersects = ((a.y > pt.y) != (b.y > pt.y))
            && (pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y + 1e-12) + a.x);
        if intersects {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn reflect_across_line(pt: Vec2, a: Vec2, b: Vec2) -> Vec2 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len_sq = dx * dx + dy * dy;
    if len_sq < 1e-8 {
        return pt;
    }
    let t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len_sq;
    let px = a.x + dx * t;
    let py = a.y + dy * t;
    Vec2::new(2.0 * px - pt.x, 2.0 * py - pt.y)
}

fn reflect_across_perp_bisector(pt: Vec2, a: Vec2, b: Vec2) -> Vec2 {
    let mid = a.lerp(b, 0.5);
    let b2 = Vec2::new(mid.x - (b.y - a.y), mid.y + (b.x - a.x));
    reflect_across_line(pt, mid, b2)
}

fn project_onto_line(pt: Vec2, origin: Vec2, dir: Vec2) -> Vec2 {
    let t = (pt.x - origin.x) * dir.x + (pt.y - origin.y) * dir.y;
    Vec2::new(origin.x + dir.x * t, origin.y + dir.y * t)
}

fn intersect_lines(p1: Vec2, d1: Vec2, p2: Vec2, d2: Vec2) -> Option<Vec2> {
    let denom = d1.x * d2.y - d1.y * d2.x;
    if denom.abs() < 1e-5 {
        return None;
    }
    let dx = p2.x - p1.x;
    let dy = p2.y - p1.y;
    let t = (dx * d2.y - dy * d2.x) / denom;
    Some(Vec2::new(p1.x + d1.x * t, p1.y + d1.y * t))
}

fn collect_interior_right_angles(
    points: &[Vec2],
    active_indices: &[usize],
    tol_deg: f32,
) -> Vec<RightAngleMarker> {
    let n = points.len();
    if n < 3 {
        return Vec::new();
    }
    let area = signed_polygon_area(points);
    if area.abs() < 1e-2 {
        return Vec::new();
    }

    let mut matches = Vec::new();
    for i in 0..n {
        let prev = points[(i + n - 1) % n];
        let curr = points[i];
        let next = points[(i + 1) % n];
        let u = prev.sub(curr);
        let v = next.sub(curr);
        let lu = u.len();
        let lv = v.len();
        if lu < 12.0 || lv < 12.0 {
            continue;
        }
        let dot = (u.dot(v) / (lu * lv)).clamp(-1.0, 1.0);
        let angle_deg = dot.acos() * 180.0 / PI;
        if (angle_deg - 90.0).abs() > tol_deg {
            continue;
        }
        let e1 = curr.sub(prev);
        let e2 = next.sub(curr);
        if (e1.x * e2.y - e1.y * e2.x) * area <= 0.0 {
            continue;
        }
        let dir_a = Vec2::new(u.x / lu, u.y / lu);
        let dir_b = Vec2::new(v.x / lv, v.y / lv);
        let probe_dist = (lu.min(lv) * 0.15).min(4.0);
        let probe = Vec2::new(
            curr.x + (dir_a.x + dir_b.x) * probe_dist,
            curr.y + (dir_a.y + dir_b.y) * probe_dist,
        );
        if !is_point_in_polygon(probe, points) {
            continue;
        }
        matches.push((
            i,
            RightAngleMarker {
                vertex: curr,
                dir_a,
                dir_b,
                size_px: 9.0,
            },
        ));
    }

    let all_right = matches.len() == n;
    matches
        .into_iter()
        .filter(|(idx, _)| all_right || active_indices.contains(idx))
        .map(|(_, m)| m)
        .collect()
}

fn is_polygon_symmetric_across_axis(points: &[Vec2], a: Vec2, b: Vec2, tol: f32) -> bool {
    if points.len() < 3 || a.dist(b) < 1e-4 {
        return false;
    }
    points.iter().all(|&p| {
        let refl = reflect_across_line(p, a, b);
        points
            .iter()
            .map(|&q| refl.dist(q))
            .fold(f32::INFINITY, f32::min)
            <= tol
    })
}

fn collect_polygon_symmetry_axes(points: &[Vec2], zoom: f32) -> Vec<ShapeGuideLine> {
    let n = points.len();
    if n < 3 {
        return Vec::new();
    }
    let tol = 1.8 / zoom;
    let ext = 16.0 / zoom;
    let mut axes: Vec<ShapeGuideLine> = Vec::new();

    let push_unique = |axes: &mut Vec<ShapeGuideLine>, a: Vec2, b: Vec2| {
        let d = b.sub(a);
        if d.len() < 6.0 {
            return;
        }
        let angle = ((d.y.atan2(d.x) % PI) + PI) % PI;
        let mid = a.lerp(b, 0.5);
        for existing in axes.iter() {
            let ed = existing.to.sub(existing.from);
            let e_ang = ((ed.y.atan2(ed.x) % PI) + PI) % PI;
            let diff = (angle - e_ang).abs().min(PI - (angle - e_ang).abs());
            if diff < 0.04 && perpendicular_distance(mid, existing.from, existing.to) < 3.0 / zoom {
                return;
            }
        }
        let (from, to) = extend_guide_segment(a, b, ext);
        axes.push(ShapeGuideLine {
            from,
            to,
            kind: ShapeGuideLineKind::Symmetry,
        });
    };

    if n == 3 {
        for i in 0..3 {
            let v = points[i];
            let opp_mid = points[(i + 1) % 3].lerp(points[(i + 2) % 3], 0.5);
            if is_polygon_symmetric_across_axis(points, v, opp_mid, tol) {
                push_unique(&mut axes, v, opp_mid);
            }
        }
        return axes;
    }

    if n == 4 {
        let m01 = points[0].lerp(points[1], 0.5);
        let m23 = points[2].lerp(points[3], 0.5);
        let m12 = points[1].lerp(points[2], 0.5);
        let m30 = points[3].lerp(points[0], 0.5);
        if is_polygon_symmetric_across_axis(points, m01, m23, tol) {
            push_unique(&mut axes, m01, m23);
        }
        if is_polygon_symmetric_across_axis(points, m12, m30, tol) {
            push_unique(&mut axes, m12, m30);
        }
        if axes.len() < 2 {
            if is_polygon_symmetric_across_axis(points, points[0], points[2], tol) {
                push_unique(&mut axes, points[0], points[2]);
            }
            if is_polygon_symmetric_across_axis(points, points[1], points[3], tol) {
                push_unique(&mut axes, points[1], points[3]);
            }
        }
        return axes;
    }

    let inv_n = 1.0 / n as f32;
    let centroid = Vec2::new(
        points.iter().map(|p| p.x).sum::<f32>() * inv_n,
        points.iter().map(|p| p.y).sum::<f32>() * inv_n,
    );
    for &v in points {
        if is_polygon_symmetric_across_axis(points, centroid, v, tol) {
            let opp = Vec2::new(2.0 * centroid.x - v.x, 2.0 * centroid.y - v.y);
            push_unique(&mut axes, opp, v);
            if axes.len() >= 2 {
                break;
            }
        }
    }
    axes
}

/// Evaluates contextual smart guides (straight H/V alignment, existing vertex alignment,
/// 90° right-angle corner indicators, and triangle/quad symmetry axes) while drawing
/// a vertex-by-vertex polygon. Faithful port of `computePolygonDrawGuides` in
/// `src/utils/shape-fit.ts`.
#[allow(dead_code)]
pub fn compute_polygon_draw_guides(
    placed_points: &[Vec2],
    cursor_pt: Vec2,
    guides_settings: GuidesSettings,
    mods: DrawModifiers,
    disable_point_snap: bool,
    ref_verts: &[Vec2],
    zoom: f32,
) -> (Vec2, ShapeAdjustmentGuides) {
    compute_polygon_draw_guides_with_geometry(
        placed_points,
        cursor_pt,
        guides_settings,
        ShapeGeometryPrefs::default(),
        mods,
        disable_point_snap,
        ref_verts,
        zoom,
    )
}

/// Tool-aware variant of [`compute_polygon_draw_guides`] honoring per-tool `Polygon` `snapAngle15`.
#[allow(clippy::too_many_arguments)]
pub fn compute_polygon_draw_guides_with_geometry(
    placed_points: &[Vec2],
    cursor_pt: Vec2,
    guides_settings: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
    disable_point_snap: bool,
    ref_verts: &[Vec2],
    zoom: f32,
) -> (Vec2, ShapeAdjustmentGuides) {
    let n = placed_points.len();
    if n == 0 {
        return (cursor_pt, ShapeAdjustmentGuides::default());
    }

    let eff_zoom = zoom.max(0.25);
    let align_tol = 5.5 / eff_zoom;
    let prev = placed_points[n - 1];
    let p0 = placed_points[0];
    let guides_on = guides_active(guides_settings, mods.alt);
    let snap_15 = effective_snap_angle_15_for_tool(Tool::Polygon, guides_settings, geometry, mods);
    let mut guides = ShapeAdjustmentGuides::default();

    // Preserve the 14pt start-ring closing magnet while still emitting active symmetry / 90° guides.
    if n >= 3 && cursor_pt.dist(p0) < POLYGON_CLOSE_TOL_PT {
        if guides_on {
            guides
                .lines
                .extend(collect_polygon_symmetry_axes(placed_points, eff_zoom));
            guides.right_angles.extend(collect_interior_right_angles(
                placed_points,
                &[0, n - 1],
                1.2,
            ));
        }
        return (
            cursor_pt,
            filter_shape_guides(&guides, guides_settings, mods.alt),
        );
    }

    let mut v = cursor_pt;
    let mut aligned_ref_x: Option<Vec2> = None;
    let mut aligned_ref_y: Option<Vec2> = None;

    if !disable_point_snap && !mods.ruler_snapped {
        if snap_15 {
            v = snap_point_to_15(prev, v);
        } else if guides_on {
            let mut locked_x = false;
            let mut locked_y = false;

            // 1. Horizontal / vertical cardinal alignment against previous vertex (and start vertex when >= 2)
            if guides_settings.shape_alignment {
                let mut try_cardinal_to = |ref_pt: Vec2| {
                    let dx = v.x - ref_pt.x;
                    let dy = v.y - ref_pt.y;
                    let len = dx.hypot(dy);
                    if len < 10.0 / eff_zoom {
                        return;
                    }
                    let ang_deg = dy.atan2(dx).abs() * 180.0 / PI;
                    if !locked_y
                        && (ang_deg <= 3.8
                            || (ang_deg - 180.0).abs() <= 3.8
                            || dy.abs() <= align_tol)
                    {
                        v.y = ref_pt.y;
                        locked_y = true;
                    }
                    if !locked_x && ((ang_deg - 90.0).abs() <= 3.8 || dx.abs() <= align_tol) {
                        v.x = ref_pt.x;
                        locked_x = true;
                    }
                };
                try_cardinal_to(prev);
                if n >= 2 {
                    try_cardinal_to(p0);
                }
            }

            // 2. Symmetry snap for tentative triangle (n == 2) and tentative quad (n == 3)
            if !(locked_x && locked_y) && guides_settings.shape_symmetry {
                if n == 2 {
                    let base = p0.sub(prev);
                    let base_len = base.len();
                    if base_len >= 12.0 {
                        let u = Vec2::new(base.x / base_len, base.y / base_len);
                        let nrm = Vec2::new(-u.y, u.x);
                        let mid = prev.lerp(p0, 0.5);
                        let off_along = v.sub(mid).dot(u);
                        let sym_tol = (6.0 / eff_zoom).max(base_len * 0.045);
                        if off_along.abs() <= sym_tol {
                            let mut proj = v.sub(mid).dot(nrm);
                            let eq_h = 3.0_f32.sqrt() * 0.5 * base_len;
                            if (proj.abs() - eq_h).abs() <= 6.0 / eff_zoom {
                                proj = eq_h.copysign(proj);
                            }
                            v = Vec2::new(mid.x + nrm.x * proj, mid.y + nrm.y * proj);
                            locked_x = true;
                            locked_y = true;
                        } else {
                            let d_vp = v.dist(prev);
                            let d_v0 = v.dist(p0);
                            let leg_tol = 5.5 / eff_zoom;
                            if d_vp >= 12.0 && (d_vp - base_len).abs() <= leg_tol {
                                let s = base_len / d_vp;
                                v = Vec2::new(
                                    prev.x + (v.x - prev.x) * s,
                                    prev.y + (v.y - prev.y) * s,
                                );
                                locked_x = true;
                                locked_y = true;
                            } else if d_v0 >= 12.0 && (d_v0 - base_len).abs() <= leg_tol {
                                let s = base_len / d_v0;
                                v = Vec2::new(p0.x + (v.x - p0.x) * s, p0.y + (v.y - p0.y) * s);
                                locked_x = true;
                                locked_y = true;
                            }
                        }
                    }
                } else if n == 3 {
                    let opp = placed_points[1];
                    let sym_pt_tol = 7.0 / eff_zoom;
                    let cand1 = reflect_across_perp_bisector(prev, p0, opp);
                    let cand2 = reflect_across_perp_bisector(p0, prev, opp);
                    if v.dist(cand1) <= sym_pt_tol {
                        v = cand1;
                        locked_x = true;
                        locked_y = true;
                    } else if v.dist(cand2) <= sym_pt_tol {
                        v = cand2;
                        locked_x = true;
                        locked_y = true;
                    } else {
                        let span_len = prev.dist(p0);
                        if span_len >= 12.0 {
                            let u =
                                Vec2::new((p0.x - prev.x) / span_len, (p0.y - prev.y) / span_len);
                            let nrm = Vec2::new(-u.y, u.x);
                            let mid = prev.lerp(p0, 0.5);
                            let o_off = opp.sub(mid).dot(u).abs();
                            if o_off <= 3.5 / eff_zoom {
                                let v_off = v.sub(mid).dot(u).abs();
                                if v_off <= 6.0 / eff_zoom {
                                    let proj = v.sub(mid).dot(nrm);
                                    v = Vec2::new(mid.x + nrm.x * proj, mid.y + nrm.y * proj);
                                    locked_x = true;
                                    locked_y = true;
                                }
                            }
                        }
                    }
                }
            }

            // 3. 90° right-angle snap at prev, p0, or V itself when n >= 2
            if !(locked_x && locked_y) && n >= 2 && guides_settings.shape_right_angles {
                let right_tol_deg = 3.5;
                let p_prev = placed_points[n - 2];
                let p0_next = placed_points[1];

                let mut perp_prev: Option<(Vec2, Vec2)> = None;
                let pp = p_prev.sub(prev);
                let pp_len = pp.len();
                let vp_len = v.dist(prev);
                if pp_len >= 12.0 && vp_len >= 14.0 / eff_zoom {
                    let dot = (v.sub(prev).dot(pp) / (vp_len * pp_len)).clamp(-1.0, 1.0);
                    if (dot.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                        perp_prev = Some((prev, Vec2::new(-pp.y / pp_len, pp.x / pp_len)));
                    }
                }

                let mut perp_start: Option<(Vec2, Vec2)> = None;
                if n >= 3 {
                    let s = p0_next.sub(p0);
                    let s_len = s.len();
                    let vs_len = v.dist(p0);
                    if s_len >= 12.0 && vs_len >= 14.0 / eff_zoom {
                        let dot = (v.sub(p0).dot(s) / (vs_len * s_len)).clamp(-1.0, 1.0);
                        if (dot.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                            perp_start = Some((p0, Vec2::new(-s.y / s_len, s.x / s_len)));
                        }
                    }
                }

                match (perp_prev, perp_start) {
                    (Some((o1, d1)), Some((o2, d2))) => {
                        if let Some(hit) = intersect_lines(o1, d1, o2, d2)
                            && hit.dist(v) <= 24.0 / eff_zoom
                        {
                            v = hit;
                            locked_x = true;
                            locked_y = true;
                        }
                    }
                    (Some((o, d)), None) | (None, Some((o, d))) => {
                        v = project_onto_line(v, o, d);
                        locked_x = true;
                        locked_y = true;
                    }
                    (None, None) if n >= 3 => {
                        let v0_len = v.dist(p0);
                        if vp_len >= 14.0 / eff_zoom && v0_len >= 14.0 / eff_zoom {
                            let dot_v =
                                (prev.sub(v).dot(p0.sub(v)) / (vp_len * v0_len)).clamp(-1.0, 1.0);
                            if (dot_v.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                                let mid_span = prev.lerp(p0, 0.5);
                                let r = prev.dist(p0) * 0.5;
                                let dm = v.dist(mid_span);
                                if r >= 8.0 && dm > 1e-3 {
                                    v = Vec2::new(
                                        mid_span.x + ((v.x - mid_span.x) / dm) * r,
                                        mid_span.y + ((v.y - mid_span.y) / dm) * r,
                                    );
                                    locked_x = true;
                                    locked_y = true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            // 4. Alignment with earlier polygon vertices or page reference vertices
            if (!locked_x || !locked_y) && guides_settings.shape_alignment {
                let mut best_dx = align_tol;
                let mut best_dy = align_tol;
                for &rv in placed_points[..n - 1].iter().chain(ref_verts.iter()) {
                    if !locked_x && (v.x - rv.x).abs() < best_dx {
                        best_dx = (v.x - rv.x).abs();
                        aligned_ref_x = Some(rv);
                    }
                    if !locked_y && (v.y - rv.y).abs() < best_dy {
                        best_dy = (v.y - rv.y).abs();
                        aligned_ref_y = Some(rv);
                    }
                }
                if let Some(rv) = aligned_ref_x {
                    v.x = rv.x;
                }
                if let Some(rv) = aligned_ref_y {
                    v.y = rv.y;
                }
            }
        }
    }

    if guides_on {
        let edge_ext = 18.0 / eff_zoom;
        let incident_refs: &[Vec2] = if n >= 2 { &[prev, p0] } else { &[prev] };
        for &ref_pt in incident_refs {
            if ref_pt.dist(v) < 10.0 / eff_zoom {
                continue;
            }
            if (v.y - ref_pt.y).abs() <= 0.3 || (v.x - ref_pt.x).abs() <= 0.3 {
                let (from, to) = extend_guide_segment(ref_pt, v, edge_ext);
                guides.lines.push(ShapeGuideLine {
                    from,
                    to,
                    kind: ShapeGuideLineKind::Alignment,
                });
            }
        }
        if let Some(rv) = aligned_ref_x {
            guides.lines.push(ShapeGuideLine {
                from: rv,
                to: v,
                kind: ShapeGuideLineKind::Alignment,
            });
        }
        if let Some(rv) = aligned_ref_y {
            guides.lines.push(ShapeGuideLine {
                from: rv,
                to: v,
                kind: ShapeGuideLineKind::Alignment,
            });
        }
        if n >= 2 {
            let mut tentative = Vec::with_capacity(n + 1);
            tentative.extend_from_slice(placed_points);
            tentative.push(v);
            guides
                .lines
                .extend(collect_polygon_symmetry_axes(&tentative, eff_zoom));
            guides.right_angles.extend(collect_interior_right_angles(
                &tentative,
                &[0, n - 1, n],
                1.2,
            ));
        }
    }

    (v, filter_shape_guides(&guides, guides_settings, mods.alt))
}

/// Resolves line/arrow drawing endpoint + contextual guides (15° angle snap,
/// magnetic vertex/edge snap, perpendicular 90° to reference edge, collinear,
/// cardinal H/V axis snap, and reference vertex alignment).
#[allow(clippy::too_many_arguments)]
fn resolve_line_draw(
    tool: Tool,
    anchor: Vec2,
    raw_end: Vec2,
    guides_settings: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> (Vec2, ShapeAdjustmentGuides, Option<SnapTarget>) {
    if mods.ruler_snapped {
        return (raw_end, ShapeAdjustmentGuides::default(), None);
    }
    let eff_zoom = zoom.max(0.25);
    let align_tol = 5.5 / eff_zoom;
    let guides_on = guides_active(guides_settings, mods.alt);
    let snap_15 = effective_snap_angle_15_for_tool(tool, guides_settings, geometry, mods);
    let connect_on = effective_connect_lines_for_tool(tool, guides_settings, geometry, mods);
    let magnetic_allowed = guides_on && (guides_settings.shape_alignment || connect_on);

    let mut snap_target = if magnetic_allowed && !snap_15 {
        snap_to_vertex_or_edge(raw_end, ref_verts, ref_edges, eff_zoom)
    } else {
        None
    };

    let mut next = snap_target.map_or(raw_end, |t| t.point);
    let raw_dx = next.x - anchor.x;
    let raw_dy = next.y - anchor.y;
    let len = raw_dx.hypot(raw_dy);
    let raw_angle = raw_dy.atan2(raw_dx);

    let mut guides = ShapeAdjustmentGuides::default();
    let mut snapped_cardinal = false;
    let mut snapped_collinear = false;
    let mut snapped_perp: Option<f32> = None;

    if len >= 8.0 {
        if snap_15 {
            next = snap_point_to_15(anchor, raw_end);
            if magnetic_allowed {
                // Report visual snap target only when the 15°-constrained tip already lands on one.
                if let Some(hit) = snap_to_vertex_or_edge(next, ref_verts, ref_edges, eff_zoom)
                    && hit.point.dist(next) <= 2.5 / eff_zoom
                {
                    snap_target = Some(hit);
                }
            }
            snapped_cardinal =
                (next.x - anchor.x).abs() <= 0.25 || (next.y - anchor.y).abs() <= 0.25;
        } else if guides_on && snap_target.is_none() {
            // Priority 1: Perpendicular (90°) to nearby reference edge.
            let near_tol = (18.0 / eff_zoom).max(10.0);
            if guides_settings.shape_right_angles {
                let perp_tol = 4.0 * PI / 180.0;
                let mut best_perp = perp_tol;
                let mut best_angle = 0.0_f32;
                let mut best_ref_angle = 0.0_f32;
                let mut hit_perp = false;
                for edge in ref_edges {
                    let ed = edge.b.sub(edge.a);
                    if ed.len() < 8.0
                        || point_to_segment_dist_sq(anchor, edge.a, edge.b).sqrt() > near_tol
                    {
                        continue;
                    }
                    let e_ang = ed.y.atan2(ed.x);
                    for off in [FRAC_PI_2, -FRAC_PI_2] {
                        let cand = normalize_angle_rad(e_ang + off);
                        let diff = normalize_angle_rad(raw_angle - cand).abs();
                        if diff < best_perp {
                            best_perp = diff;
                            best_angle = cand;
                            best_ref_angle = e_ang;
                            hit_perp = true;
                        }
                    }
                }
                if hit_perp {
                    next = Vec2::new(
                        anchor.x + best_angle.cos() * len,
                        anchor.y + best_angle.sin() * len,
                    );
                    snapped_perp = Some(best_ref_angle);
                }
            }

            if snapped_perp.is_none() && guides_settings.shape_alignment {
                // Priority 2: Collinear with existing reference edge.
                let col_tol = 3.5 * PI / 180.0;
                let mut best_col = col_tol;
                let mut col_ang = 0.0_f32;
                for edge in ref_edges {
                    let ed = edge.b.sub(edge.a);
                    if ed.len() < 8.0
                        || perpendicular_distance(anchor, edge.a, edge.b) > 6.0 / eff_zoom
                    {
                        continue;
                    }
                    let e_ang = ed.y.atan2(ed.x);
                    for cand in [e_ang, normalize_angle_rad(e_ang + PI)] {
                        let diff = normalize_angle_rad(raw_angle - cand).abs();
                        if diff < best_col {
                            best_col = diff;
                            col_ang = cand;
                            snapped_collinear = true;
                        }
                    }
                }
                if snapped_collinear {
                    next = Vec2::new(
                        anchor.x + col_ang.cos() * len,
                        anchor.y + col_ang.sin() * len,
                    );
                } else {
                    // Priority 3: Horizontal/vertical cardinal axis snap.
                    let card = (raw_angle / FRAC_PI_2).round() * FRAC_PI_2;
                    let card_deg = normalize_angle_rad(raw_angle - card).abs() * 180.0 / PI;
                    if card_deg <= 3.8 {
                        next = if card.sin().abs() < 0.5 {
                            Vec2::new(anchor.x + if raw_dx >= 0.0 { len } else { -len }, anchor.y)
                        } else {
                            Vec2::new(anchor.x, anchor.y + if raw_dy >= 0.0 { len } else { -len })
                        };
                        snapped_cardinal = true;
                    } else {
                        // Priority 4: Align with reference vertices.
                        let mut align_x: Option<Vec2> = None;
                        let mut align_y: Option<Vec2> = None;
                        let mut best_dx = align_tol;
                        let mut best_dy = align_tol;
                        for &rv in ref_verts {
                            if rv.dist(anchor) < 4.0 {
                                continue;
                            }
                            let adx = (next.x - rv.x).abs();
                            let ady = (next.y - rv.y).abs();
                            if adx < best_dx {
                                best_dx = adx;
                                align_x = Some(rv);
                            }
                            if ady < best_dy {
                                best_dy = ady;
                                align_y = Some(rv);
                            }
                        }
                        if let Some(rv) = align_x {
                            next.x = rv.x;
                            guides.lines.push(ShapeGuideLine {
                                from: rv,
                                to: next,
                                kind: ShapeGuideLineKind::Alignment,
                            });
                        }
                        if let Some(rv) = align_y {
                            next.y = rv.y;
                            guides.lines.push(ShapeGuideLine {
                                from: rv,
                                to: next,
                                kind: ShapeGuideLineKind::Alignment,
                            });
                        }
                    }
                }
            }
        } else if guides_on && snap_target.is_some() {
            // Even when magnetically connected to a vertex/edge, show H/V or 90° indicators if satisfied.
            let fd = next.sub(anchor);
            let flen = fd.len();
            if flen >= 8.0 {
                snapped_cardinal = fd.x.abs() <= 0.3 || fd.y.abs() <= 0.3;
                let near_tol = (18.0 / eff_zoom).max(10.0);
                let cur_ang = fd.y.atan2(fd.x);
                for edge in ref_edges {
                    let ed = edge.b.sub(edge.a);
                    if ed.len() < 8.0
                        || point_to_segment_dist_sq(anchor, edge.a, edge.b).sqrt() > near_tol
                    {
                        continue;
                    }
                    let e_ang = ed.y.atan2(ed.x);
                    for off in [FRAC_PI_2, -FRAC_PI_2] {
                        let diff_deg =
                            normalize_angle_rad(cur_ang - normalize_angle_rad(e_ang + off)).abs()
                                * 180.0
                                / PI;
                        if diff_deg <= 1.2 {
                            snapped_perp = Some(e_ang);
                            break;
                        }
                    }
                    if snapped_perp.is_some() {
                        break;
                    }
                }
            }
        }
    }

    if guides_on {
        let fd = next.sub(anchor);
        let flen = fd.len();
        if flen >= 8.0 {
            let ext = (22.0 / eff_zoom).max(flen * 0.22);
            if let Some(ref_ang) = snapped_perp {
                guides.right_angles.push(RightAngleMarker {
                    vertex: anchor,
                    dir_a: Vec2::new(ref_ang.cos(), ref_ang.sin()),
                    dir_b: Vec2::new(fd.x / flen, fd.y / flen),
                    size_px: 10.0,
                });
            } else if snapped_collinear || snapped_cardinal {
                let (from, to) = extend_guide_segment(anchor, next, ext);
                guides.lines.push(ShapeGuideLine {
                    from,
                    to,
                    kind: ShapeGuideLineKind::Alignment,
                });
            }
        }
    }

    (
        next,
        filter_shape_guides(&guides, guides_settings, mods.alt),
        snap_target,
    )
}

/// Active press-drag gesture for Rectangle, Ellipse, Line, Arrow, or regular Polygon drag.
#[derive(Clone, Debug)]
pub struct ShapeDrag {
    pub style: ShapeStyle,
    pub page: usize,
    pub tool: Tool,
    pub start: Vec2,
    pub raw_end: Vec2,
    pub end: Vec2,
    pub guides: ShapeAdjustmentGuides,
    pub snap_target: Option<SnapTarget>,
    /// True once a Polygon drag exceeds the click threshold (keeps regular polygon via drag).
    pub moved_beyond_click: bool,
    pub last_mods: DrawModifiers,
}

impl ShapeDrag {
    /// Constructs a plain drag directly from `(start, end)` without guides (used by unit tests).
    #[cfg(test)]
    pub fn from_endpoints(
        page: usize,
        tool: Tool,
        start: Vec2,
        end: Vec2,
        style: ShapeStyle,
    ) -> Self {
        Self {
            style,
            page,
            tool,
            start,
            raw_end: end,
            end,
            guides: ShapeAdjustmentGuides::default(),
            snap_target: None,
            moved_beyond_click: true,
            last_mods: DrawModifiers::default(),
        }
    }

    /// Starts a shape drag, magnetically anchoring `start` onto a nearby vertex/edge when enabled.
    #[allow(dead_code, clippy::too_many_arguments)]
    pub fn begin(
        page: usize,
        tool: Tool,
        raw_start: Vec2,
        style: ShapeStyle,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> Self {
        Self::begin_with_geometry(
            page,
            tool,
            raw_start,
            style,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        )
    }

    /// Starts a shape drag honoring per-tool geometry preferences (`connectLines`).
    #[allow(clippy::too_many_arguments)]
    pub fn begin_with_geometry(
        page: usize,
        tool: Tool,
        raw_start: Vec2,
        style: ShapeStyle,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> Self {
        let guides_on = guides_active(guides_settings, mods.alt);
        let connect_on = effective_connect_lines_for_tool(tool, guides_settings, geometry, mods);
        let snap_target = if !mods.ruler_snapped
            && guides_on
            && (guides_settings.shape_alignment || connect_on)
        {
            snap_to_vertex_or_edge(raw_start, ref_verts, ref_edges, zoom)
        } else {
            None
        };
        let start = snap_target.map_or(raw_start, |t| t.point);
        Self {
            style,
            page,
            tool,
            start,
            raw_end: start,
            end: start,
            guides: ShapeAdjustmentGuides::default(),
            snap_target,
            moved_beyond_click: false,
            last_mods: mods,
        }
    }

    /// Updates the drag endpoint, applying Shift constraints, angle/axis/symmetry/right-angle
    /// snapping, and contextual visual guides.
    #[allow(dead_code)]
    pub fn update(
        &mut self,
        raw_end: Vec2,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.update_with_geometry(
            raw_end,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    /// Updates the drag endpoint honoring per-tool geometry preferences
    /// (`rectangleSquareMode`, `ellipseCircleMode`, `snapAngle15`, `connectLines`).
    #[allow(clippy::too_many_arguments)]
    pub fn update_with_geometry(
        &mut self,
        raw_end: Vec2,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.raw_end = raw_end;
        self.last_mods = mods;
        let eff_zoom = zoom.max(0.25);
        if self.start.dist(raw_end) * eff_zoom >= POLYGON_DRAG_THRESHOLD_PX {
            self.moved_beyond_click = true;
        }
        let guides_on = guides_active(guides_settings, mods.alt);

        match self.tool {
            Tool::Line | Tool::Arrow => {
                let (end, guides, snap_target) = resolve_line_draw(
                    self.tool,
                    self.start,
                    raw_end,
                    guides_settings,
                    geometry,
                    mods,
                    ref_verts,
                    ref_edges,
                    eff_zoom,
                );
                self.end = end;
                self.guides = guides;
                self.snap_target = snap_target;
            }
            Tool::Rectangle | Tool::Ellipse | Tool::Polygon => {
                let mut guides = ShapeAdjustmentGuides::default();
                let aspect_constrain = effective_aspect_constrain(self.tool, geometry, mods);
                let mut end = if aspect_constrain {
                    constrain_shape_point(self.tool, self.start, raw_end)
                } else {
                    raw_end
                };

                if !aspect_constrain && guides_on {
                    let align_tol = 5.5 / eff_zoom;
                    let mut locked_x = false;
                    let mut locked_y = false;
                    if guides_settings.shape_alignment {
                        let mut best_dx = align_tol;
                        let mut best_dy = align_tol;
                        let mut align_x: Option<Vec2> = None;
                        let mut align_y: Option<Vec2> = None;
                        for &rv in ref_verts {
                            if rv.dist(self.start) < 2.0 {
                                continue;
                            }
                            let adx = (end.x - rv.x).abs();
                            let ady = (end.y - rv.y).abs();
                            if adx < best_dx {
                                best_dx = adx;
                                align_x = Some(rv);
                            }
                            if ady < best_dy {
                                best_dy = ady;
                                align_y = Some(rv);
                            }
                        }
                        if let Some(rv) = align_x {
                            end.x = rv.x;
                            locked_x = true;
                            guides.lines.push(ShapeGuideLine {
                                from: rv,
                                to: end,
                                kind: ShapeGuideLineKind::Alignment,
                            });
                        }
                        if let Some(rv) = align_y {
                            end.y = rv.y;
                            locked_y = true;
                            guides.lines.push(ShapeGuideLine {
                                from: rv,
                                to: end,
                                kind: ShapeGuideLineKind::Alignment,
                            });
                        }
                    }

                    // Gentle square/circle symmetry snap when dragging freely.
                    if guides_settings.shape_symmetry && !(locked_x && locked_y) {
                        let dx = end.x - self.start.x;
                        let dy = end.y - self.start.y;
                        let w = dx.abs();
                        let h = dy.abs();
                        let max_dim = w.max(h);
                        let ratio_tol = if self.tool == Tool::Rectangle {
                            0.04
                        } else {
                            0.05
                        };
                        if max_dim >= 16.0 && (w - h).abs() / max_dim <= ratio_tol {
                            let side = (w + h) * 0.5;
                            let sx = if dx == 0.0 { 1.0 } else { dx.signum() };
                            let sy = if dy == 0.0 { 1.0 } else { dy.signum() };
                            end = Vec2::new(self.start.x + sx * side, self.start.y + sy * side);
                        }
                    }
                }

                let w = (end.x - self.start.x).abs();
                let h = (end.y - self.start.y).abs();
                let x0 = self.start.x.min(end.x);
                let y0 = self.start.y.min(end.y);
                let cx = x0 + w * 0.5;
                let cy = y0 + h * 0.5;
                let ext = 14.0 / eff_zoom;

                if guides_on {
                    match self.tool {
                        Tool::Rectangle => {
                            if w >= 16.0 && h >= 16.0 {
                                let corners = [
                                    (Vec2::new(x0, y0), Vec2::new(1.0, 0.0), Vec2::new(0.0, 1.0)),
                                    (
                                        Vec2::new(x0 + w, y0),
                                        Vec2::new(-1.0, 0.0),
                                        Vec2::new(0.0, 1.0),
                                    ),
                                    (
                                        Vec2::new(x0 + w, y0 + h),
                                        Vec2::new(-1.0, 0.0),
                                        Vec2::new(0.0, -1.0),
                                    ),
                                    (
                                        Vec2::new(x0, y0 + h),
                                        Vec2::new(1.0, 0.0),
                                        Vec2::new(0.0, -1.0),
                                    ),
                                ];
                                for (vertex, dir_a, dir_b) in corners {
                                    guides.right_angles.push(RightAngleMarker {
                                        vertex,
                                        dir_a,
                                        dir_b,
                                        size_px: 9.0,
                                    });
                                }
                            }
                            if w >= 12.0 && (w - h).abs() <= 0.5 {
                                guides.lines.push(ShapeGuideLine {
                                    from: Vec2::new(x0 - ext, cy),
                                    to: Vec2::new(x0 + w + ext, cy),
                                    kind: ShapeGuideLineKind::Symmetry,
                                });
                                guides.lines.push(ShapeGuideLine {
                                    from: Vec2::new(cx, y0 - ext),
                                    to: Vec2::new(cx, y0 + h + ext),
                                    kind: ShapeGuideLineKind::Symmetry,
                                });
                            }
                        }
                        Tool::Ellipse => {
                            if w >= 12.0 && (w - h).abs() <= 0.5 {
                                guides.lines.push(ShapeGuideLine {
                                    from: Vec2::new(x0 - ext, cy),
                                    to: Vec2::new(x0 + w + ext, cy),
                                    kind: ShapeGuideLineKind::Symmetry,
                                });
                                guides.lines.push(ShapeGuideLine {
                                    from: Vec2::new(cx, y0 - ext),
                                    to: Vec2::new(cx, y0 + h + ext),
                                    kind: ShapeGuideLineKind::Symmetry,
                                });
                            }
                        }
                        Tool::Polygon
                            if self.moved_beyond_click && w >= 12.0 && (w - h).abs() <= 0.5 =>
                        {
                            guides.lines.push(ShapeGuideLine {
                                from: Vec2::new(cx, y0 - ext),
                                to: Vec2::new(cx, y0 + h + ext),
                                kind: ShapeGuideLineKind::Symmetry,
                            });
                            if self.style.sides.is_multiple_of(2) {
                                guides.lines.push(ShapeGuideLine {
                                    from: Vec2::new(x0 - ext, cy),
                                    to: Vec2::new(x0 + w + ext, cy),
                                    kind: ShapeGuideLineKind::Symmetry,
                                });
                            }
                        }
                        _ => {}
                    }
                }

                self.end = end;
                self.snap_target = None;
                self.guides = filter_shape_guides(&guides, guides_settings, mods.alt);
            }
            _ => {
                self.end = raw_end;
                self.snap_target = None;
                self.guides = ShapeAdjustmentGuides::default();
            }
        }
    }

    /// Re-evaluates the drag after a keyboard modifier change (`Shift` / `Alt`).
    #[allow(dead_code)]
    pub fn refresh_modifiers(
        &mut self,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        let raw_end = self.raw_end;
        self.update(raw_end, guides_settings, mods, ref_verts, ref_edges, zoom);
    }

    /// Re-evaluates the drag with per-tool geometry preferences after modifier or toggle changes.
    pub fn refresh_modifiers_with_geometry(
        &mut self,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        let raw_end = self.raw_end;
        self.update_with_geometry(
            raw_end,
            guides_settings,
            geometry,
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    /// Builds the committed [`ShapeStroke`] for this drag, or `None` if degenerate.
    pub fn stroke(&self) -> Option<ShapeStroke> {
        let (p0, p1) = (self.start, self.end);
        let width = (p1.x - p0.x).abs();
        let height = (p1.y - p0.y).abs();
        if width.hypot(height) < 1.0 {
            return None;
        }
        let (cx, cy) = ((p0.x + p1.x) * 0.5, (p0.y + p1.y) * 0.5);
        let (rx, ry) = (width * 0.5, height * 0.5);
        let shape = match self.tool {
            Tool::Line => FittedShape::Line { p0, p1 },
            Tool::Arrow => FittedShape::Arrow { p0, p1 },
            _ if width < 1.0 || height < 1.0 => return None,
            Tool::Rectangle => FittedShape::Rectangle {
                box_rect: PageRect {
                    x: cx - rx,
                    y: cy - ry,
                    width,
                    height,
                },
            },
            Tool::Ellipse => FittedShape::Ellipse { cx, cy, rx, ry },
            Tool::Polygon => {
                if !self.moved_beyond_click {
                    return None;
                }
                FittedShape::Polygon {
                    points: (0..self.style.sides)
                        .map(|i| {
                            let a = i as f32 * TAU / f32::from(self.style.sides);
                            Vec2::new(cx + rx * a.sin(), cy - ry * a.cos())
                        })
                        .collect(),
                }
            }
            _ => return None,
        };
        Some(make_shape_stroke(self.page, shape, self.style))
    }
}

/// Outcome of clicking to add a vertex in an active [`PolygonDrawSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolygonClickOutcome {
    AddedVertex,
    IgnoredDuplicate,
    Closed,
}

/// Interactive vertex-by-vertex polygon creation session matching `ShapesTool` in `main`.
#[derive(Clone, Debug)]
pub struct PolygonDrawSession {
    pub style: ShapeStyle,
    pub page: usize,
    pub vertices: Vec<Vec2>,
    pub raw_cursor: Vec2,
    pub cursor: Vec2,
    pub closing_ring: bool,
    pub guides: ShapeAdjustmentGuides,
    pub snap_target: Option<SnapTarget>,
    pub last_mods: DrawModifiers,
}

impl PolygonDrawSession {
    pub fn start(page: usize, first_vertex: Vec2, style: ShapeStyle) -> Self {
        Self {
            style: style.sanitized_for_tool(Tool::Polygon),
            page,
            vertices: vec![first_vertex],
            raw_cursor: first_vertex,
            cursor: first_vertex,
            closing_ring: false,
            guides: ShapeAdjustmentGuides::default(),
            snap_target: None,
            last_mods: DrawModifiers::default(),
        }
    }

    #[inline]
    pub fn is_highlight_mode(&self) -> bool {
        self.style.paint.highlight_mode
    }

    /// Returns the active preview vertex list (placed vertices plus the live elastic
    /// cursor when not snapping closed onto vertex 0).
    pub fn preview_points(&self) -> Vec<Vec2> {
        let mut preview_pts = self.vertices.clone();
        if !self.closing_ring
            && self
                .vertices
                .last()
                .is_some_and(|last| last.dist(self.cursor) > 1e-3)
        {
            preview_pts.push(self.cursor);
        }
        preview_pts
    }

    /// Updates the elastic preview cursor, magnetic snap ring, closing ring, and contextual guides.
    #[allow(dead_code)]
    pub fn update_cursor(
        &mut self,
        raw_cursor: Vec2,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.update_cursor_with_geometry(
            raw_cursor,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    /// Updates the elastic preview cursor honoring per-tool `Polygon` `snapAngle15` / `connectLines`.
    #[allow(clippy::too_many_arguments)]
    pub fn update_cursor_with_geometry(
        &mut self,
        raw_cursor: Vec2,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.raw_cursor = raw_cursor;
        self.last_mods = mods;
        let eff_zoom = zoom.max(0.25);

        if self.vertices.len() >= 3 && raw_cursor.dist(self.vertices[0]) < POLYGON_CLOSE_TOL_PT {
            let (_, guides) = compute_polygon_draw_guides_with_geometry(
                &self.vertices,
                raw_cursor,
                guides_settings,
                geometry,
                mods,
                true,
                ref_verts,
                eff_zoom,
            );
            self.closing_ring = true;
            self.cursor = self.vertices[0];
            self.snap_target = None;
            self.guides = guides;
            return;
        }

        let guides_on = guides_active(guides_settings, mods.alt);
        let snap_15 =
            effective_snap_angle_15_for_tool(Tool::Polygon, guides_settings, geometry, mods);
        let connect_on =
            effective_connect_lines_for_tool(Tool::Polygon, guides_settings, geometry, mods);
        let mag = if guides_on
            && !snap_15
            && !mods.ruler_snapped
            && (guides_settings.shape_alignment || connect_on)
        {
            snap_to_vertex_or_edge(raw_cursor, ref_verts, ref_edges, eff_zoom)
        } else {
            None
        };

        let seed = mag.map_or(raw_cursor, |t| t.point);
        let (guided_pt, guides) = compute_polygon_draw_guides_with_geometry(
            &self.vertices,
            seed,
            guides_settings,
            geometry,
            mods,
            mag.is_some(),
            ref_verts,
            eff_zoom,
        );
        let final_pt = mag.map_or(guided_pt, |t| t.point);

        if self.vertices.len() >= 3 && final_pt.dist(self.vertices[0]) < POLYGON_CLOSE_TOL_PT {
            self.closing_ring = true;
            self.cursor = self.vertices[0];
            self.snap_target = None;
        } else {
            self.closing_ring = false;
            self.cursor = final_pt;
            self.snap_target = mag;
        }
        self.guides = guides;
    }

    /// Re-evaluates elastic preview after `Shift` or `Alt` changes.
    #[allow(dead_code)]
    pub fn refresh_modifiers(
        &mut self,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        let raw = self.raw_cursor;
        self.update_cursor(raw, guides_settings, mods, ref_verts, ref_edges, zoom);
    }

    /// Re-evaluates elastic preview with per-tool geometry preferences.
    pub fn refresh_modifiers_with_geometry(
        &mut self,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        let raw = self.raw_cursor;
        self.update_cursor_with_geometry(
            raw,
            guides_settings,
            geometry,
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    /// Places a vertex (or closes the polygon when clicking inside the 14pt start ring).
    #[allow(dead_code)]
    pub fn add_vertex_at(
        &mut self,
        raw_pt: Vec2,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> PolygonClickOutcome {
        self.add_vertex_at_with_geometry(
            raw_pt,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        )
    }

    /// Places a vertex honoring per-tool `Polygon` `snapAngle15` / `connectLines`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_vertex_at_with_geometry(
        &mut self,
        raw_pt: Vec2,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> PolygonClickOutcome {
        self.update_cursor_with_geometry(
            raw_pt,
            guides_settings,
            geometry,
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
        if self.closing_ring {
            return PolygonClickOutcome::Closed;
        }
        let placed = self.cursor;
        if self
            .vertices
            .last()
            .is_some_and(|last| placed.dist(*last) < POLYGON_DUP_VERTEX_TOL_PT)
        {
            return PolygonClickOutcome::IgnoredDuplicate;
        }
        self.vertices.push(placed);
        self.cursor = placed;
        self.closing_ring = false;
        PolygonClickOutcome::AddedVertex
    }

    /// Finishes the polygon if at least 3 vertices were placed, matching `ShapesTool.finish`.
    pub fn finish(self) -> Option<ShapeStroke> {
        if self.vertices.len() < 3 {
            return None;
        }
        Some(make_shape_stroke(
            self.page,
            FittedShape::Polygon {
                points: self.vertices,
            },
            self.style,
        ))
    }
}

/// Iterative Ramer-Douglas-Peucker simplification (never recurses on the call stack).
fn rdp_simplify_iterative(points: &[Vec2], eps: f32) -> Vec<Vec2> {
    let n = points.len();
    if n <= 2 || !eps.is_finite() || eps <= 0.0 {
        return points.to_vec();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    let mut stack = Vec::with_capacity(64);
    stack.push((0usize, n - 1));
    while let Some((start, end)) = stack.pop() {
        if end <= start + 1 {
            continue;
        }
        let a = points[start];
        let b = points[end];
        let mut max_dist = -1.0_f32;
        let mut best_idx = start;
        for (idx, &pt) in points.iter().enumerate().take(end).skip(start + 1) {
            let d = perpendicular_distance(pt, a, b);
            if d > max_dist {
                max_dist = d;
                best_idx = idx;
            }
        }
        if max_dist > eps && best_idx > start && best_idx < end {
            keep[best_idx] = true;
            stack.push((start, best_idx));
            stack.push((best_idx, end));
        }
    }
    points
        .iter()
        .enumerate()
        .filter_map(|(i, &pt)| keep[i].then_some(pt))
        .collect()
}

/// Simplifies `points` while strictly bounding output length to `<= max_points`
/// (preserving first and last points even on pathological high-frequency input).
fn bounded_rdp_simplify(points: &[Vec2], base_eps: f32, max_points: usize) -> Vec<Vec2> {
    let cap = max_points.max(2);
    if points.len() <= 2 {
        return points.to_vec();
    }
    let mut eps = if base_eps.is_finite() && base_eps > 0.0 {
        base_eps
    } else {
        0.75
    };
    let mut out = rdp_simplify_iterative(points, eps);
    for _ in 0..16 {
        if out.len() <= cap {
            return out;
        }
        eps *= 1.45;
        out = rdp_simplify_iterative(&out, eps);
    }
    if out.len() <= cap {
        return out;
    }
    // Hard fallback: uniform stride keeping exact endpoints.
    let mut decimated = Vec::with_capacity(cap);
    let last_idx = out.len() - 1;
    for i in 0..cap {
        let src = (i * last_idx) / (cap - 1);
        decimated.push(out[src]);
    }
    decimated
}

/// Interactive continuous-drag freeform closed shape drawing session
/// matching `freeform-shape` in `main:src/annotations/tools/shapes.ts` and
/// `main:src/input/pointer-handler.ts`, with zoom-aware bounded sampling for
/// high-rate stylus/pen and mouse input.
#[derive(Clone, Debug)]
pub struct FreeformDrawSession {
    pub style: ShapeStyle,
    pub page: usize,
    pub points: Vec<Vec2>,
    pub raw_cursor: Vec2,
    pub cursor: Vec2,
    pub closing_ring: bool,
    pub snap_target: Option<SnapTarget>,
    pub last_mods: DrawModifiers,
    pub total_length: f32,
    pub max_dist_from_start: f32,
    live_min_step_scale: f32,
    has_live_tip: bool,
}

impl FreeformDrawSession {
    /// Starts a freeform shape session, magnetically anchoring the first point
    /// onto a nearby existing vertex/edge when guides are enabled and Alt is not held.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn begin(
        page: usize,
        raw_start: Vec2,
        style: ShapeStyle,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> Self {
        Self::begin_with_geometry(
            page,
            raw_start,
            style,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn begin_with_geometry(
        page: usize,
        raw_start: Vec2,
        style: ShapeStyle,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) -> Self {
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        let guides_on = guides_active(guides_settings, mods.alt);
        let connect_on =
            effective_connect_lines_for_tool(Tool::FreeformShape, guides_settings, geometry, mods);
        let snap_target = if !mods.ruler_snapped
            && guides_on
            && (guides_settings.shape_alignment || connect_on)
        {
            snap_to_vertex_or_edge(raw_start, ref_verts, ref_edges, eff_zoom)
        } else {
            None
        };
        let start = snap_target.map_or(raw_start, |t| t.point);
        Self {
            style: style.sanitized_for_tool(Tool::FreeformShape),
            page,
            points: vec![start],
            raw_cursor: start,
            cursor: start,
            closing_ring: false,
            snap_target,
            last_mods: mods,
            total_length: 0.0,
            max_dist_from_start: 0.0,
            live_min_step_scale: 1.0,
            has_live_tip: false,
        }
    }

    #[inline]
    pub fn is_highlight_mode(&self) -> bool {
        self.style.paint.highlight_mode
    }

    #[inline]
    pub fn is_borderless_or_highlight(&self) -> bool {
        self.style.paint.highlight_mode || !self.style.paint.outline
    }

    #[inline]
    fn close_tol_page(zoom: f32) -> f32 {
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        (POLYGON_CLOSE_TOL_PT / eff_zoom).clamp(8.0, 20.0)
    }

    #[inline]
    fn min_step_page(&self, zoom: f32) -> f32 {
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        ((FREEFORM_MIN_STEP_PX / eff_zoom).clamp(0.75, 4.0)) * self.live_min_step_scale
    }

    /// Appends a continuous pointer/stylus sample with zoom-aware distance gating,
    /// bounded high-rate compaction, start-point closure snap, and magnetic vertex/edge snap.
    #[cfg(test)]
    pub fn push_point(
        &mut self,
        raw_pt: Vec2,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.push_point_with_geometry(
            raw_pt,
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    fn commit_raw_sample(&mut self, sample: Vec2, eff_zoom: f32) {
        if !sample.x.is_finite() || !sample.y.is_finite() {
            return;
        }
        let p0 = self.points[0];
        let last = *self.points.last().unwrap_or(&p0);
        let seg_len = last.dist(sample);
        if seg_len < self.min_step_page(eff_zoom) {
            return;
        }
        self.total_length += seg_len;
        if self.points.len() >= FREEFORM_MAX_LIVE_POINTS {
            let compact_eps = (1.1 / eff_zoom).clamp(0.6, 2.0) * self.live_min_step_scale;
            let compacted =
                bounded_rdp_simplify(&self.points, compact_eps, FREEFORM_MAX_LIVE_POINTS / 2);
            self.points = compacted;
            self.live_min_step_scale = (self.live_min_step_scale * 1.25).min(4.0);
            if self.points.len() >= FREEFORM_MAX_LIVE_POINTS {
                if let Some(tail) = self.points.last_mut() {
                    *tail = sample;
                }
                return;
            }
        }
        self.points.push(sample);
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_elastic_cursor(
        &self,
        raw: Vec2,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        eff_zoom: f32,
    ) -> (Vec2, Option<SnapTarget>) {
        if mods.ruler_snapped {
            return (raw, None);
        }
        let guides_on = guides_active(guides_settings, mods.alt);
        let snap_15 =
            effective_snap_angle_15_for_tool(Tool::FreeformShape, guides_settings, geometry, mods);
        let connect_on =
            effective_connect_lines_for_tool(Tool::FreeformShape, guides_settings, geometry, mods);
        let magnetic_allowed = guides_on && (guides_settings.shape_alignment || connect_on);

        if snap_15 {
            let snapped = self
                .points
                .last()
                .map_or(raw, |&anchor| snap_point_to_15(anchor, raw));
            let snap_target = if magnetic_allowed {
                snap_to_vertex_or_edge(snapped, ref_verts, ref_edges, eff_zoom)
                    .filter(|hit| hit.point.dist(snapped) <= 2.5 / eff_zoom)
            } else {
                None
            };
            return (snapped, snap_target);
        }

        if magnetic_allowed
            && let Some(hit) = snap_to_vertex_or_edge(raw, ref_verts, ref_edges, eff_zoom)
        {
            return (hit.point, Some(hit));
        }

        (raw, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn push_point_with_geometry(
        &mut self,
        raw_pt: Vec2,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        if !raw_pt.x.is_finite() || !raw_pt.y.is_finite() {
            return;
        }
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        if self.has_live_tip && !self.closing_ring {
            self.commit_raw_sample(self.raw_cursor, eff_zoom);
        }
        self.raw_cursor = raw_pt;
        self.last_mods = mods;

        let p0 = self.points[0];
        let dist_start = raw_pt.dist(p0);
        if dist_start > self.max_dist_from_start {
            self.max_dist_from_start = dist_start;
        }

        let close_tol = Self::close_tol_page(eff_zoom);
        if self.points.len() >= 3
            && self.max_dist_from_start >= close_tol * 1.35
            && dist_start <= close_tol
        {
            self.closing_ring = true;
            self.has_live_tip = false;
            self.cursor = p0;
            self.snap_target = None;
            return;
        }

        self.closing_ring = false;
        self.has_live_tip = true;
        let (cursor, snap_target) = self.resolve_elastic_cursor(
            raw_pt,
            guides_settings,
            geometry,
            mods,
            ref_verts,
            ref_edges,
            eff_zoom,
        );
        self.cursor = cursor;
        self.snap_target = snap_target;
    }

    /// Re-evaluates live elastic snapping when `Alt` or `Shift` changes mid-gesture.
    #[cfg(test)]
    pub fn refresh_modifiers(
        &mut self,
        guides_settings: GuidesSettings,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.refresh_modifiers_with_geometry(
            guides_settings,
            ShapeGeometryPrefs::default(),
            mods,
            ref_verts,
            ref_edges,
            zoom,
        );
    }

    pub fn refresh_modifiers_with_geometry(
        &mut self,
        guides_settings: GuidesSettings,
        geometry: ShapeGeometryPrefs,
        mods: DrawModifiers,
        ref_verts: &[Vec2],
        ref_edges: &[ReferenceEdge],
        zoom: f32,
    ) {
        self.last_mods = mods;
        if self.closing_ring {
            self.cursor = self.points[0];
            self.snap_target = None;
            return;
        }
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        let (cursor, snap_target) = self.resolve_elastic_cursor(
            self.raw_cursor,
            guides_settings,
            geometry,
            mods,
            ref_verts,
            ref_edges,
            eff_zoom,
        );
        self.cursor = cursor;
        self.snap_target = snap_target;
    }

    /// Builds live preview points without mutating the sampled buffer.
    pub fn preview_points(&self) -> Vec<Vec2> {
        let mut pts = self.points.clone();
        if !self.closing_ring
            && self
                .points
                .last()
                .is_some_and(|last| last.dist(self.cursor) > 0.5)
        {
            pts.push(self.cursor);
        }
        pts
    }

    /// Commits the freeform outline into a [`ShapeStroke`] using the existing
    /// closed `FittedShape::Polygon` path when enclosing area (`>= 3` simplified
    /// vertices), falling back to `FittedShape::Polyline` for degenerate 2-point
    /// straight strokes, or `None` for micro-clicks.
    pub fn finish(self, zoom: f32) -> Option<ShapeStroke> {
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom.max(0.25)
        } else {
            1.0
        };
        let is_borderless_or_highlight = self.is_borderless_or_highlight();
        let mut raw = self.points;
        if !self.closing_ring
            && self.cursor.x.is_finite()
            && self.cursor.y.is_finite()
            && raw.last().is_some_and(|last| last.dist(self.cursor) > 0.5)
        {
            raw.push(self.cursor);
        }

        // Deduplicate near-coincident consecutive points.
        let mut deduped: Vec<Vec2> = Vec::with_capacity(raw.len());
        for pt in raw {
            if !pt.x.is_finite() || !pt.y.is_finite() {
                continue;
            }
            if deduped.last().is_none_or(|prev| prev.dist(pt) > 0.5) {
                deduped.push(pt);
            }
        }
        if deduped.len() < 2 {
            return None;
        }
        let path_len: f32 = deduped.windows(2).map(|w| w[0].dist(w[1])).sum();
        if path_len < FREEFORM_MIN_PATH_LEN_PT {
            return None;
        }

        let base_eps = (1.25 / eff_zoom).clamp(0.7, 2.0);
        let mut simplified =
            bounded_rdp_simplify(&deduped, base_eps, FREEFORM_MAX_COMMITTED_POINTS);

        // Remove redundant closing seam vertex when loop returns near start.
        while simplified.len() > 2
            && simplified
                .last()
                .is_some_and(|last| last.dist(simplified[0]) < 1.5)
        {
            simplified.pop();
        }

        if simplified.len() >= 3 && signed_polygon_area(&simplified).abs() >= 1.0 {
            return Some(make_shape_stroke(
                self.page,
                FittedShape::Polygon { points: simplified },
                self.style,
            ));
        }

        // Borderless and highlight freeform shapes have no outline stroke (matching
        // preview), so a nearly straight / zero-area gesture must not fall back to
        // an opaque unrelated Polyline stroke.
        if is_borderless_or_highlight {
            return None;
        }

        // Degenerate straight gesture (simplified to 2 distinct points or near-zero area):
        // fall back cleanly to the existing open Polyline path instead of an invalid Polygon.
        if simplified.len() >= 2 {
            let span: f32 = simplified.windows(2).map(|w| w[0].dist(w[1])).sum();
            if span >= FREEFORM_MIN_PATH_LEN_PT {
                return Some(make_shape_stroke(
                    self.page,
                    FittedShape::Polyline { points: simplified },
                    self.style,
                ));
            }
        }

        None
    }
}

/// Applies `GuidesSettings` and `Alt` bypass immediately after draw-and-hold snaps.
#[allow(dead_code)]
pub fn apply_initial_hold_guides(
    hold: &mut HoldShapeState,
    guides_settings: GuidesSettings,
    mods: DrawModifiers,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<SnapTarget> {
    apply_initial_hold_guides_with_geometry(
        hold,
        guides_settings,
        ShapeGeometryPrefs::default(),
        mods,
        ref_verts,
        ref_edges,
        zoom,
    )
}

/// Applies `GuidesSettings`, per-tool geometry options, and `Alt` bypass after draw-and-hold snaps.
pub fn apply_initial_hold_guides_with_geometry(
    hold: &mut HoldShapeState,
    guides_settings: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<SnapTarget> {
    if !guides_active(guides_settings, mods.alt) || mods.ruler_snapped {
        hold.guides = ShapeAdjustmentGuides::default();
        return None;
    }
    hold.guides = filter_shape_guides(&hold.guides, guides_settings, mods.alt);
    let hold_tool = match &hold.shape {
        FittedShape::Arrow { .. } => Tool::Arrow,
        _ => Tool::Line,
    };
    let connect_on = effective_connect_lines_for_tool(hold_tool, guides_settings, geometry, mods);
    if guides_settings.shape_alignment || connect_on {
        let tip = get_fitted_shape_active_tip(&hold.shape, &hold.handle);
        snap_to_vertex_or_edge(tip, ref_verts, ref_edges, zoom)
    } else {
        None
    }
}

/// Live-adjusts a snapped draw-and-hold shape while honoring `GuidesSettings`, `Shift`,
/// `Alt` bypass, `default_snap_angle_15`, magnetic vertex/edge snap, and ruler priority.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn step_hold_shape_adjust(
    hold: &mut HoldShapeState,
    raw_pt: Vec2,
    guides_settings: GuidesSettings,
    mods: DrawModifiers,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<SnapTarget> {
    step_hold_shape_adjust_with_geometry(
        hold,
        raw_pt,
        guides_settings,
        ShapeGeometryPrefs::default(),
        mods,
        ref_verts,
        ref_edges,
        zoom,
    )
}

/// Live-adjusts a snapped draw-and-hold shape honoring per-tool `Line`/`Arrow` geometry preferences.
#[allow(clippy::too_many_arguments)]
pub fn step_hold_shape_adjust_with_geometry(
    hold: &mut HoldShapeState,
    raw_pt: Vec2,
    guides_settings: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    mods: DrawModifiers,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<SnapTarget> {
    let eff_zoom = zoom.max(0.25);
    let deadzone = 3.5 / eff_zoom;
    if !hold.drag_engaged && raw_pt.dist(hold.fire_tip) <= deadzone {
        return None;
    }
    hold.drag_engaged = true;

    let hold_tool = match &hold.shape {
        FittedShape::Arrow { .. } => Tool::Arrow,
        _ => Tool::Line,
    };
    let guides_on = guides_active(guides_settings, mods.alt);
    let connect_on = effective_connect_lines_for_tool(hold_tool, guides_settings, geometry, mods);
    let magnetic_allowed =
        guides_on && !mods.ruler_snapped && (guides_settings.shape_alignment || connect_on);
    let snap_target = if magnetic_allowed {
        snap_to_vertex_or_edge(raw_pt, ref_verts, ref_edges, eff_zoom)
    } else {
        None
    };

    let is_connected = snap_target.is_some();
    let target_pt = snap_target.map_or(raw_pt, |t| t.point);
    let snap_angle_15 = !is_connected
        && effective_snap_angle_15_for_tool(hold_tool, guides_settings, geometry, mods);
    let gentle_axis_snap = guides_on
        && !is_connected
        && !mods.ruler_snapped
        && !snap_angle_15
        && (guides_settings.shape_alignment
            || guides_settings.shape_symmetry
            || guides_settings.shape_right_angles);

    let adj = adjust_fitted_shape_with_guides(
        &hold.shape,
        &hold.handle,
        target_pt,
        HoldAdjustOptions {
            keep_aspect: mods.shift && !mods.ruler_snapped,
            snap_angle_15,
            gentle_axis_snap,
            reference_edges: if guides_on && !mods.ruler_snapped {
                ref_edges
            } else {
                &[]
            },
            reference_vertices: if guides_on && !mods.ruler_snapped {
                ref_verts
            } else {
                &[]
            },
            zoom: eff_zoom,
        },
    );
    hold.shape = adj.shape;
    hold.guides = if mods.ruler_snapped {
        ShapeAdjustmentGuides::default()
    } else {
        filter_shape_guides(&adj.guides, guides_settings, mods.alt)
    };
    snap_target
}

/// Commit action produced by [`resolve_line_arrow_commit`] for Connect Lines.
#[derive(Clone, Debug)]
pub enum LineCommitAction {
    AddNew(Edit),
    ReplaceExisting {
        /// Strictly ascending indices into `edits` that were transitively
        /// connected and must be replaced by `edit` as one atomic undo step.
        remove_indices: Vec<usize>,
        edit: Edit,
    },
}

fn open_shape_world_points(sh: &ShapeStroke) -> Option<Vec<Vec2>> {
    match &sh.shape {
        FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => {
            if !p0.x.is_finite() || !p0.y.is_finite() || !p1.x.is_finite() || !p1.y.is_finite() {
                return None;
            }
            let w0 = sh.map_paint_point(*p0, None, 0.0);
            let w1 = sh.map_paint_point(*p1, None, 0.0);
            (w0.dist(w1) >= 1.0).then(|| vec![w0, w1])
        }
        FittedShape::Polyline { points } if points.len() >= 2 => {
            if !points.iter().all(|p| p.x.is_finite() && p.y.is_finite()) {
                return None;
            }
            let world: Vec<Vec2> = points
                .iter()
                .map(|&p| sh.map_paint_point(p, None, 0.0))
                .collect();
            let total_len: f32 = world.windows(2).map(|w| w[0].dist(w[1])).sum();
            (total_len >= 1.0).then_some(world)
        }
        _ => None,
    }
}

/// Locks coincident endpoints of a freshly drawn line/arrow onto existing same-page
/// open-path (`Line`, `Arrow`, `Polyline`) endpoints (`8 / zoom`), and transitively
/// merges same-style unlocked open paths into a single open `FittedShape::Polyline`
/// (or simplified `FittedShape::Line` when collinear), matching `tryConnectLines`
/// in `src/input/pointer-handler.ts` while preserving styles, Z-order, and locks.
pub fn resolve_line_arrow_commit(
    mut new_shape: ShapeStroke,
    edits: &[Edit],
    zoom: f32,
) -> LineCommitAction {
    #[derive(Clone, Copy)]
    enum OpenCommitKind {
        Line,
        Arrow,
        Polyline,
    }

    let (mut chain, kind) = match &new_shape.shape {
        FittedShape::Line { p0, p1 } => (vec![*p0, *p1], OpenCommitKind::Line),
        FittedShape::Arrow { p0, p1 } => (vec![*p0, *p1], OpenCommitKind::Arrow),
        FittedShape::Polyline { points } if points.len() >= 2 => {
            (points.clone(), OpenCommitKind::Polyline)
        }
        _ => return LineCommitAction::AddNew(Edit::Shape(new_shape)),
    };
    if !chain.iter().all(|p| p.x.is_finite() && p.y.is_finite()) {
        return LineCommitAction::AddNew(Edit::Shape(new_shape));
    }

    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };
    let tol = CONNECT_LINES_TOL_PX / safe_zoom;

    // 1. Collect existing open-path endpoints on the same page in world space
    //    (including locked / differently-styled paths for crisp endpoint locking).
    let mut endpoints = Vec::new();
    for edit in edits {
        if let Edit::Shape(sh) = edit
            && sh.page == new_shape.page
            && let Some(pts) = open_shape_world_points(sh)
        {
            endpoints.push(pts[0]);
            endpoints.push(*pts.last().unwrap());
        }
    }

    let snap_end = |pt: Vec2, exclude: Option<Vec2>| -> Vec2 {
        let mut best: Option<(Vec2, f32)> = None;
        for &ep in &endpoints {
            if exclude.is_some_and(|ex| ep.dist(ex) < 1e-3) {
                continue;
            }
            let d = pt.dist(ep);
            if d <= tol && best.is_none_or(|(_, bd)| d < bd) {
                best = Some((ep, d));
            }
        }
        best.map_or(pt, |(ep, _)| ep)
    };

    let snapped_head = snap_end(chain[0], None);
    let snapped_tail = snap_end(*chain.last().unwrap(), Some(snapped_head));
    chain[0] = snapped_head;
    *chain.last_mut().unwrap() = snapped_tail;
    new_shape.shape = match kind {
        OpenCommitKind::Line => FittedShape::Line {
            p0: chain[0],
            p1: chain[1],
        },
        OpenCommitKind::Arrow => FittedShape::Arrow {
            p0: chain[0],
            p1: chain[1],
        },
        OpenCommitKind::Polyline => FittedShape::Polyline {
            points: chain.clone(),
        },
    };

    let path_len: f32 = chain.windows(2).map(|w| w[0].dist(w[1])).sum();
    if path_len < 1.0 {
        return LineCommitAction::AddNew(Edit::Shape(new_shape));
    }

    // 2. Collect same-page, unlocked, same-style open-path candidates and
    //    transitively chain coincident endpoints into one open polyline.
    struct Candidate {
        edit_index: usize,
        points: Vec<Vec2>,
    }
    let mut candidates = Vec::new();
    for (index, edit) in edits.iter().enumerate() {
        let Edit::Shape(existing) = edit else {
            continue;
        };
        if existing.page != new_shape.page
            || existing.locked
            || existing.color != new_shape.color
            || (existing.width - new_shape.width).abs() > 1e-3
            || (existing.opacity - new_shape.opacity).abs() > 1e-3
            || existing.style.stroke_style != new_shape.style.stroke_style
        {
            continue;
        }
        if let Some(points) = open_shape_world_points(existing) {
            candidates.push(Candidate {
                edit_index: index,
                points,
            });
        }
    }

    if candidates.is_empty() {
        return LineCommitAction::AddNew(Edit::Shape(new_shape));
    }

    #[derive(Clone, Copy)]
    enum JoinKind {
        AppendForward,
        AppendReverse,
        PrependForward,
        PrependReverse,
    }

    let mut connected_indices = Vec::new();
    let mut used = vec![false; candidates.len()];

    loop {
        let head = chain[0];
        let tail = *chain.last().unwrap();
        let mut best: Option<(usize, JoinKind, f32, usize)> = None;

        for (cand_pos, cand) in candidates.iter().enumerate() {
            if used[cand_pos] {
                continue;
            }
            let a0 = cand.points[0];
            let a1 = *cand.points.last().unwrap();
            let checks = [
                (JoinKind::AppendForward, a0.dist(tail)),
                (JoinKind::AppendReverse, a1.dist(tail)),
                (JoinKind::PrependForward, a1.dist(head)),
                (JoinKind::PrependReverse, a0.dist(head)),
            ];
            for (kind, d) in checks {
                if d <= tol {
                    let is_better = match best {
                        None => true,
                        Some((_, _, bd, b_idx)) => {
                            d < bd - 1e-4 || ((d - bd).abs() <= 1e-4 && cand.edit_index > b_idx)
                        }
                    };
                    if is_better {
                        best = Some((cand_pos, kind, d, cand.edit_index));
                    }
                }
            }
        }

        let Some((cand_pos, kind, _, edit_index)) = best else {
            break;
        };
        used[cand_pos] = true;
        connected_indices.push(edit_index);
        let pts = &candidates[cand_pos].points;
        match kind {
            JoinKind::AppendForward => {
                *chain.last_mut().unwrap() = pts[0];
                chain.extend_from_slice(&pts[1..]);
            }
            JoinKind::AppendReverse => {
                *chain.last_mut().unwrap() = *pts.last().unwrap();
                chain.extend(pts[..pts.len() - 1].iter().rev().copied());
            }
            JoinKind::PrependForward => {
                chain[0] = *pts.last().unwrap();
                let mut next = Vec::with_capacity(pts.len() - 1 + chain.len());
                next.extend_from_slice(&pts[..pts.len() - 1]);
                next.extend_from_slice(&chain);
                chain = next;
            }
            JoinKind::PrependReverse => {
                chain[0] = pts[0];
                let mut next = Vec::with_capacity(pts.len() - 1 + chain.len());
                next.extend(pts[1..].iter().rev().copied());
                next.extend_from_slice(&chain);
                chain = next;
            }
        }
    }

    if connected_indices.is_empty() {
        return LineCommitAction::AddNew(Edit::Shape(new_shape));
    }

    // 3. Deduplicate coincident consecutive vertices and fold only strictly
    //    forward-collinear joins (<= 1.5°), keeping every angled corner intact.
    let mut deduped: Vec<Vec2> = Vec::with_capacity(chain.len());
    for pt in chain {
        if deduped.last().is_none_or(|prev| prev.dist(pt) > 1e-3) {
            deduped.push(pt);
        }
    }
    let collinear_cos = (1.5_f32 * PI / 180.0).cos();
    let mut simplified: Vec<Vec2> = Vec::with_capacity(deduped.len());
    for pt in deduped {
        while simplified.len() >= 2 {
            let a = simplified[simplified.len() - 2];
            let b = simplified[simplified.len() - 1];
            let ab = b.sub(a);
            let bc = pt.sub(b);
            let lab = ab.len();
            let lbc = bc.len();
            if lab < 1e-3 || lbc < 1e-3 {
                simplified.pop();
                continue;
            }
            let dot = (ab.x * bc.x + ab.y * bc.y) / (lab * lbc);
            if dot >= collinear_cos {
                simplified.pop();
            } else {
                break;
            }
        }
        simplified.push(pt);
    }

    if simplified.len() < 2 {
        return LineCommitAction::AddNew(Edit::Shape(new_shape));
    }

    connected_indices.sort_unstable();
    let base_idx = *connected_indices.last().unwrap();
    let mut merged = match &edits[base_idx] {
        Edit::Shape(existing) => existing.clone(),
        _ => new_shape.clone(),
    };
    merged.rotation = 0.0;
    merged.locked = false;
    merged.shape = if simplified.len() == 2 {
        FittedShape::Line {
            p0: simplified[0],
            p1: simplified[1],
        }
    } else {
        FittedShape::Polyline { points: simplified }
    };

    LineCommitAction::ReplaceExisting {
        remove_indices: connected_indices,
        edit: Edit::Shape(merged),
    }
}

/// Finalizes a [`FreeformDrawSession`] and routes open-path commits through
/// [`resolve_line_arrow_commit`] only when Connect Endpoints is explicitly active
/// for [`Tool::FreeformShape`] (distinguishing visual `shape_alignment` guides
/// from explicit endpoint connection).
pub fn resolve_freeform_commit(
    session: FreeformDrawSession,
    edits: &[Edit],
    guides_settings: GuidesSettings,
    geometry: ShapeGeometryPrefs,
    zoom: f32,
) -> Option<LineCommitAction> {
    let last_mods = session.last_mods;
    let shape = session.finish(zoom)?;
    if !shape.shape.is_closed_shape()
        && effective_connect_lines_for_tool(
            Tool::FreeformShape,
            guides_settings,
            geometry,
            last_mods,
        )
    {
        Some(resolve_line_arrow_commit(shape, edits, zoom))
    } else {
        Some(LineCommitAction::AddNew(Edit::Shape(shape)))
    }
}

/// Paints filtered contextual drawing guides (alignment, symmetry, and 90° right-angle markers).
pub fn paint_filtered_shape_guides(
    guides: &ShapeAdjustmentGuides,
    guides_settings: GuidesSettings,
    alt_key: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    let filtered = filter_shape_guides(guides, guides_settings, alt_key);
    if !filtered.is_empty() {
        paint_shape_guides(&filtered, origin, zoom, window);
    }
}

fn add_circle_to_builder(builder: &mut PathBuilder, cx: f32, cy: f32, r: f32) {
    const K: f32 = 0.552_284_8;
    builder.move_to(point(px(cx), px(cy - r)));
    builder.cubic_bezier_to(
        point(px(cx + r), px(cy)),
        point(px(cx + r * K), px(cy - r)),
        point(px(cx + r), px(cy - r * K)),
    );
    builder.cubic_bezier_to(
        point(px(cx), px(cy + r)),
        point(px(cx + r), px(cy + r * K)),
        point(px(cx + r * K), px(cy + r)),
    );
    builder.cubic_bezier_to(
        point(px(cx - r), px(cy)),
        point(px(cx - r * K), px(cy + r)),
        point(px(cx - r), px(cy + r * K)),
    );
    builder.cubic_bezier_to(
        point(px(cx), px(cy - r)),
        point(px(cx - r), px(cy - r * K)),
        point(px(cx - r * K), px(cy - r)),
    );
    builder.close();
}

/// Paints the screen-constant Connect Lines magnetic snap indicator ring
/// matching `renderSnapTarget` in `src/input/pointer-handler.ts`.
pub fn paint_snap_target(
    target: Option<SnapTarget>,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    let Some(target) = target else {
        return;
    };
    if !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let cx = f32::from(origin.x) + target.point.x * zoom;
    let cy = f32::from(origin.y) + target.point.y * zoom;

    let (accent, aura) = match target.kind {
        SnapTargetKind::Vertex => (gpui::rgb(0x4f46e5), gpui::rgba(0x4f46e533)),
        SnapTargetKind::Edge => (gpui::rgb(0x0ea5e9), gpui::rgba(0x0ea5e92e)),
    };

    // 1. Soft outer halo (r = 10.5 px)
    let mut halo = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    add_circle_to_builder(&mut halo, cx, cy, 10.5);
    if let Ok(path) = halo.build() {
        window.paint_path(path, aura);
    }

    // 2. High-contrast white backing ring (r = 6.5 px, width = 3.2 px)
    let mut backing = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 3.2,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    add_circle_to_builder(&mut backing, cx, cy, 6.5);
    if let Ok(path) = backing.build() {
        window.paint_path(path, gpui::rgb(0xffffff));
    }

    // 3. Crisp accent ring (r = 6.5 px, width = 1.8 px)
    let mut ring = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.8,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    add_circle_to_builder(&mut ring, cx, cy, 6.5);
    if let Ok(path) = ring.build() {
        window.paint_path(path, accent);
    }

    // 4. Center dot (r = 2.2 px)
    let mut dot = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    add_circle_to_builder(&mut dot, cx, cy, 2.2);
    if let Ok(path) = dot.build() {
        window.paint_path(path, accent);
    }
}

/// Paints filtered guides and magnetic snap ring for an active [`ShapeDrag`].
/// The preview shape itself is painted in the page's highlighter or shape layer.
pub fn paint_shape_drag_overlays(
    drag: &ShapeDrag,
    guides_settings: GuidesSettings,
    alt_key: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if drag.tool == Tool::Polygon && !drag.moved_beyond_click && zoom.is_finite() && zoom > 0.0 {
        let vx = f32::from(origin.x) + drag.start.x * zoom;
        let vy = f32::from(origin.y) + drag.start.y * zoom;
        let color: Rgba = gpui::rgb(drag.style.color & 0x00FF_FFFF);
        let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        add_circle_to_builder(&mut fill, vx, vy, 3.2);
        if let Ok(path) = fill.build() {
            window.paint_path(path, gpui::rgb(0xffffff));
        }
        let mut ring = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.5,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        add_circle_to_builder(&mut ring, vx, vy, 3.2);
        if let Ok(path) = ring.build() {
            window.paint_path(path, color);
        }
    }
    paint_filtered_shape_guides(&drag.guides, guides_settings, alt_key, origin, zoom, window);
    if guides_active(guides_settings, alt_key) && !drag.last_mods.ruler_snapped {
        paint_snap_target(drag.snap_target, origin, zoom, window);
    }
}

/// Builds an open page-space [`OutlineCmd`] contour for a live polygon preview,
/// filleting each intermediate corner (`1..n-1`) with the same tangent
/// circular-arc cubic Bézier clamped to half of each adjacent edge length as
/// [`build_rounded_polygon_outline`] (`main:traceRoundedPolygon(..., false)`).
pub fn build_open_rounded_polygon_outline(
    points: &[Vec2],
    corner_radius: f32,
) -> Vec<crate::ink::OutlineCmd> {
    if points.is_empty() {
        return Vec::new();
    }
    let mut clean: Vec<Vec2> = Vec::with_capacity(points.len());
    for &p in points {
        if clean.last().is_none_or(|prev| prev.dist(p) > 1e-4) {
            clean.push(p);
        }
    }
    if clean.len() == 1 {
        return vec![crate::ink::OutlineCmd::MoveTo(clean[0])];
    }

    let r = if corner_radius.is_finite() {
        corner_radius.max(0.0)
    } else {
        0.0
    };
    if clean.len() < 3 || r <= 1e-4 {
        let mut cmds = Vec::with_capacity(clean.len());
        cmds.push(crate::ink::OutlineCmd::MoveTo(clean[0]));
        for &pt in &clean[1..] {
            cmds.push(crate::ink::OutlineCmd::LineTo(pt));
        }
        return cmds;
    }

    let n = clean.len();
    let mut cmds = Vec::with_capacity(n * 2);
    cmds.push(crate::ink::OutlineCmd::MoveTo(clean[0]));
    let mut last_pos = clean[0];

    for i in 1..(n - 1) {
        let prev = clean[i - 1];
        let curr = clean[i];
        let next = clean[i + 1];
        let v1 = prev.sub(curr);
        let v2 = next.sub(curr);
        let l1 = v1.len();
        let l2 = v2.len();
        if l1 <= 1e-4 || l2 <= 1e-4 {
            if last_pos.dist(curr) > 1e-4 {
                cmds.push(crate::ink::OutlineCmd::LineTo(curr));
                last_pos = curr;
            }
            continue;
        }
        let u1 = v1.scale(1.0 / l1);
        let u2 = v2.scale(1.0 / l2);
        let theta = u1.dot(u2).clamp(-1.0, 1.0).acos();
        if theta <= 1e-3 || (PI - theta) <= 1e-3 {
            if last_pos.dist(curr) > 1e-4 {
                cmds.push(crate::ink::OutlineCmd::LineTo(curr));
                last_pos = curr;
            }
            continue;
        }

        let tan_half = (theta * 0.5).tan();
        let max_t = (l1 * 0.5).min(l2 * 0.5);
        let t_dist = (r / tan_half).min(max_t);
        let r_eff = t_dist * tan_half;
        if t_dist <= 1e-4 || r_eff <= 1e-4 {
            if last_pos.dist(curr) > 1e-4 {
                cmds.push(crate::ink::OutlineCmd::LineTo(curr));
                last_pos = curr;
            }
            continue;
        }

        let p_start = curr.add(u1.scale(t_dist));
        let p_end = curr.add(u2.scale(t_dist));
        let sweep = PI - theta;
        let h = r_eff * (4.0 / 3.0) * (sweep * 0.25).tan();
        let ctrl_a = p_start.sub(u1.scale(h));
        let ctrl_b = p_end.sub(u2.scale(h));

        if last_pos.dist(p_start) > 1e-4 {
            cmds.push(crate::ink::OutlineCmd::LineTo(p_start));
        }
        cmds.push(crate::ink::OutlineCmd::CubicTo {
            ctrl_a,
            ctrl_b,
            to: p_end,
        });
        last_pos = p_end;
    }

    let end = clean[n - 1];
    if last_pos.dist(end) > 1e-4 {
        cmds.push(crate::ink::OutlineCmd::LineTo(end));
    }
    cmds
}

/// Resolved fill and stroke contours for an active [`PolygonDrawSession`] body preview.
#[derive(Clone, Debug, PartialEq)]
pub struct PolygonPreviewGeometry {
    pub fill_cmds: Vec<crate::ink::OutlineCmd>,
    pub stroke_cmds: Vec<crate::ink::OutlineCmd>,
}

/// Resolves matching fill and stroke contours for a 3+ vertex polygon preview.
/// When `closing_ring || highlight_mode`, both contours use the fully closed
/// rounded polygon; otherwise the open stroke and rounded fill share identical
/// fillets at all intermediate corners (`1..n-1`), matching `main:shapes.ts`.
pub fn build_polygon_preview_geometry(
    preview_pts: &[Vec2],
    corner_radius: f32,
    closing_ring: bool,
    highlight_mode: bool,
) -> PolygonPreviewGeometry {
    if preview_pts.len() < 3 {
        return PolygonPreviewGeometry {
            fill_cmds: Vec::new(),
            stroke_cmds: Vec::new(),
        };
    }
    if closing_ring || highlight_mode {
        let closed = build_rounded_polygon_outline(preview_pts, corner_radius);
        PolygonPreviewGeometry {
            fill_cmds: closed.clone(),
            stroke_cmds: closed,
        }
    } else {
        let open = build_open_rounded_polygon_outline(preview_pts, corner_radius);
        let mut fill_cmds = open.clone();
        if !fill_cmds.is_empty() {
            fill_cmds.push(crate::ink::OutlineCmd::Close);
        }
        PolygonPreviewGeometry {
            fill_cmds,
            stroke_cmds: open,
        }
    }
}

/// Paints the live body (fill + outline / borderless guide) of an active
/// [`PolygonDrawSession`]. Called in the highlighter layer when
/// `session.is_highlight_mode()` is true, or in the shape layer otherwise,
/// honoring `dark_paper`, corner fillets, and dashed/dotted stroke styles.
pub fn paint_polygon_session_body(
    session: &PolygonDrawSession,
    origin: Point<Pixels>,
    zoom: f32,
    dark_paper: bool,
    window: &mut Window,
) {
    if session.vertices.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let preview_pts = session.preview_points();
    if preview_pts.len() < 2 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let map = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));
    let stroke_w = (session.style.width * zoom).max(1.0);
    let preview_shape = FittedShape::Polygon {
        points: preview_pts.clone(),
    };
    let paint = session.style.sanitized_paint_for_shape(&preview_shape);
    let spec = resolve_shape_paint_spec(
        &preview_shape,
        session.style.color,
        session.style.opacity,
        paint,
        dark_paper,
    );

    if preview_pts.len() >= 3 {
        let geom = build_polygon_preview_geometry(
            &preview_pts,
            spec.corner_radius,
            session.closing_ring,
            spec.on_highlighter_layer,
        );
        if let Some(fill_rgba) = spec.fill_rgba
            && let Some(fill_path) = build_gpui_path(&geom.fill_cmds, origin, zoom)
        {
            window.paint_path(fill_path, fill_rgba);
        }
        if let Some(stroke_rgba) = spec.stroke_rgba
            && !geom.stroke_cmds.is_empty()
        {
            let mut path_builder =
                PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: stroke_w,
                    line_cap: LineCap::Round,
                    line_join: spec.line_join,
                    miter_limit: 4.0,
                }));
            if let Some(dash) = spec.stroke_style.gpui_dash_array(session.style.width, zoom) {
                path_builder = path_builder.dash_array(&dash);
            }
            for cmd in &geom.stroke_cmds {
                match *cmd {
                    crate::ink::OutlineCmd::MoveTo(pt) => path_builder.move_to(map(pt)),
                    crate::ink::OutlineCmd::LineTo(pt) => path_builder.line_to(map(pt)),
                    crate::ink::OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                        path_builder.cubic_bezier_to(map(to), map(ctrl_a), map(ctrl_b));
                    }
                    crate::ink::OutlineCmd::Close => path_builder.close(),
                }
            }
            if let Ok(path) = path_builder.build() {
                window.paint_path(path, stroke_rgba);
            }
        }
    } else if preview_pts.len() == 2 {
        let is_borderless_guide = spec.on_highlighter_layer || !paint.outline;
        let (line_w, line_col) = if spec.on_highlighter_layer {
            let mut hl = crate::ink::resolve_gpui_highlighter_rgba(
                paint.fill_color.unwrap_or(session.style.color),
                (session.style.opacity * paint.fill_opacity).clamp(0.05, 0.95),
                dark_paper,
                crate::ink::HighlighterBlendMode::Multiply,
            );
            hl.a = 0.75;
            (1.5, hl)
        } else if !paint.outline {
            (
                1.5,
                color_with_opacity(paint.fill_color.unwrap_or(session.style.color), 0.75),
            )
        } else {
            (
                stroke_w,
                spec.stroke_rgba.unwrap_or_else(|| {
                    color_with_opacity(session.style.color, session.style.opacity)
                }),
            )
        };
        let mut path_builder =
            PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: line_w,
                line_cap: LineCap::Round,
                line_join: spec.line_join,
                miter_limit: 4.0,
            }));
        if is_borderless_guide {
            path_builder = path_builder.dash_array(&[px(4.0), px(4.0)]);
        } else if let Some(dash) = spec.stroke_style.gpui_dash_array(session.style.width, zoom) {
            path_builder = path_builder.dash_array(&dash);
        }
        path_builder.move_to(map(preview_pts[0]));
        path_builder.line_to(map(preview_pts[1]));
        if let Ok(path) = path_builder.build() {
            window.paint_path(path, line_col);
        }
    }
}

/// Paints interactive overlays (placed vertex handles, green closing start-ring
/// highlight, filtered contextual guides, and magnetic Connect Lines snap ring)
/// above an active [`PolygonDrawSession`].
pub fn paint_polygon_session_overlays(
    session: &PolygonDrawSession,
    guides_settings: GuidesSettings,
    alt_key: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if session.vertices.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let handle_color: Rgba = if session.is_highlight_mode() {
        gpui::rgb(
            session
                .style
                .paint
                .fill_color
                .unwrap_or(session.style.color)
                & 0x00FF_FFFF,
        )
    } else {
        gpui::rgb(session.style.color & 0x00FF_FFFF)
    };

    // 1. Placed vertex markers so vertex 1 and intermediate corners remain legible.
    for &v in &session.vertices {
        let vx = ox + v.x * zoom;
        let vy = oy + v.y * zoom;
        let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        add_circle_to_builder(&mut fill, vx, vy, 3.2);
        if let Ok(path) = fill.build() {
            window.paint_path(path, gpui::rgb(0xffffff));
        }
        let mut ring = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.5,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        add_circle_to_builder(&mut ring, vx, vy, 3.2);
        if let Ok(path) = ring.build() {
            window.paint_path(path, handle_color);
        }
    }

    // 2. Green closing ring around first vertex when within 14pt threshold (`shapes.ts`).
    if session.closing_ring && session.vertices.len() >= 3 {
        let p0 = session.vertices[0];
        let cx = ox + p0.x * zoom;
        let cy = oy + p0.y * zoom;
        let r = (8.0 * zoom).clamp(7.0, 14.0);
        let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        add_circle_to_builder(&mut fill, cx, cy, r);
        if let Ok(path) = fill.build() {
            window.paint_path(path, gpui::rgba(0x22c55e66));
        }
        let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 2.0,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        add_circle_to_builder(&mut stroke, cx, cy, r);
        if let Ok(path) = stroke.build() {
            window.paint_path(path, gpui::rgb(0x22c55e));
        }
    }

    // 3. Contextual drawing guides + magnetic Connect Lines ring.
    paint_filtered_shape_guides(
        &session.guides,
        guides_settings,
        alt_key,
        origin,
        zoom,
        window,
    );
    if guides_active(guides_settings, alt_key) && !session.last_mods.ruler_snapped {
        paint_snap_target(session.snap_target, origin, zoom, window);
    }
}

/// Paints the live body (fill + outline) of an active [`FreeformDrawSession`].
/// Called in the highlighter layer when `session.is_highlight_mode()` is true,
/// or in the shape layer otherwise, matching `shapes.ts` closed preview.
pub fn paint_freeform_session_body(
    session: &FreeformDrawSession,
    origin: Point<Pixels>,
    zoom: f32,
    dark_paper: bool,
    window: &mut Window,
) {
    if session.points.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let preview_pts = session.preview_points();
    if preview_pts.len() < 2 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let map = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));
    let stroke_w = (session.style.width * zoom).max(1.0);
    let preview_shape = FittedShape::Polygon {
        points: preview_pts.clone(),
    };
    let paint = session.style.sanitized_paint_for_shape(&preview_shape);
    let spec = resolve_shape_paint_spec(
        &preview_shape,
        session.style.color,
        session.style.opacity,
        paint,
        dark_paper,
    );
    let is_borderless_guide = spec.on_highlighter_layer || !paint.outline;
    let has_closed_area = preview_pts.len() >= 3 && signed_polygon_area(&preview_pts).abs() >= 1.0;

    if preview_pts.len() >= 3 && (!is_borderless_guide || has_closed_area) {
        crate::ink::paint_fitted_shape_styled(
            &preview_shape,
            session.style.color,
            session.style.width,
            session.style.opacity,
            paint,
            dark_paper,
            origin,
            zoom,
            window,
        );
    } else {
        let (line_w, line_col) = if spec.on_highlighter_layer {
            let mut hl = crate::ink::resolve_gpui_highlighter_rgba(
                paint.fill_color.unwrap_or(session.style.color),
                (session.style.opacity * paint.fill_opacity).clamp(0.05, 0.95),
                dark_paper,
                crate::ink::HighlighterBlendMode::Multiply,
            );
            hl.a = 0.75;
            (1.5, hl)
        } else if !paint.outline {
            (
                1.5,
                color_with_opacity(paint.fill_color.unwrap_or(session.style.color), 0.75),
            )
        } else {
            (
                stroke_w,
                spec.stroke_rgba.unwrap_or_else(|| {
                    color_with_opacity(session.style.color, session.style.opacity)
                }),
            )
        };
        let mut path_builder =
            PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: line_w,
                line_cap: LineCap::Round,
                line_join: spec.line_join,
                miter_limit: 4.0,
            }));
        if is_borderless_guide {
            path_builder = path_builder.dash_array(&[px(4.0), px(4.0)]);
        } else if let Some(dash) = spec.stroke_style.gpui_dash_array(session.style.width, zoom) {
            path_builder = path_builder.dash_array(&dash);
        }
        path_builder.move_to(map(preview_pts[0]));
        for &pt in &preview_pts[1..] {
            path_builder.line_to(map(pt));
        }
        if let Ok(path) = path_builder.build() {
            window.paint_path(path, line_col);
        }
    }
}

/// Paints interactive overlays (start anchor dot, green closing snap ring, and
/// magnetic vertex/edge snap ring) above the active [`FreeformDrawSession`].
pub fn paint_freeform_session_overlays(
    session: &FreeformDrawSession,
    guides_settings: GuidesSettings,
    alt_key: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if session.points.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let p0 = session.points[0];
    let sx = ox + p0.x * zoom;
    let sy = oy + p0.y * zoom;
    let anchor_color: Rgba = if session.is_borderless_or_highlight() {
        gpui::rgb(
            session
                .style
                .paint
                .fill_color
                .unwrap_or(session.style.color)
                & 0x00FF_FFFF,
        )
    } else {
        gpui::rgb(session.style.color & 0x00FF_FFFF)
    };

    // Start anchor marker.
    let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    add_circle_to_builder(&mut fill, sx, sy, 3.0);
    if let Ok(path) = fill.build() {
        window.paint_path(path, gpui::rgb(0xffffff));
    }
    let mut ring = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.5,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    add_circle_to_builder(&mut ring, sx, sy, 3.0);
    if let Ok(path) = ring.build() {
        window.paint_path(path, anchor_color);
    }

    // Green closing snap ring when tip returns near start after drawing a loop.
    if session.closing_ring && session.points.len() >= 3 {
        let r = (8.0 * zoom).clamp(7.0, 14.0);
        let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        add_circle_to_builder(&mut fill, sx, sy, r);
        if let Ok(path) = fill.build() {
            window.paint_path(path, gpui::rgba(0x22c55e66));
        }
        let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 2.0,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        add_circle_to_builder(&mut stroke, sx, sy, r);
        if let Ok(path) = stroke.build() {
            window.paint_path(path, gpui::rgb(0x22c55e));
        }
    }

    if guides_active(guides_settings, alt_key) && !session.last_mods.ruler_snapped {
        paint_snap_target(session.snap_target, origin, zoom, window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_style() -> ShapeStyle {
        ShapeStyle {
            color: 0xef4444,
            width: 2.0,
            sides: 6,
            ..Default::default()
        }
    }

    #[test]
    fn shift_constraints_match_main_for_rect_ellipse_line_arrow_and_drag_polygon() {
        let start = Vec2::new(100.0, 100.0);
        // Rectangle & Ellipse -> square/circle preserving negative drag quadrant.
        let rect_end = constrain_shape_point(Tool::Rectangle, start, Vec2::new(60.0, 20.0));
        assert_eq!(rect_end, Vec2::new(20.0, 20.0));

        let ell_end = constrain_shape_point(Tool::Ellipse, start, Vec2::new(150.0, 120.0));
        assert_eq!(ell_end, Vec2::new(150.0, 150.0));

        // Regular polygon via drag also squares up under Shift.
        let poly_end = constrain_shape_point(Tool::Polygon, start, Vec2::new(180.0, 130.0));
        assert_eq!(poly_end, Vec2::new(180.0, 180.0));

        // Line / Arrow -> nearest 15° ray preserving length.
        let raw = Vec2::new(200.0, 154.0); // ~28.37°, snaps to 30°
        let len = raw.dist(start);
        let snapped = constrain_shape_point(Tool::Line, start, raw);
        let ang_deg = (snapped.y - start.y).atan2(snapped.x - start.x) * 180.0 / PI;
        assert!((ang_deg - 30.0).abs() < 1e-3, "got {ang_deg}");
        assert!((snapped.dist(start) - len).abs() < 1e-3);
    }

    #[test]
    fn filter_shape_guides_honors_master_alt_and_sub_toggles() {
        let raw = ShapeAdjustmentGuides {
            lines: vec![
                ShapeGuideLine {
                    from: Vec2::new(0.0, 0.0),
                    to: Vec2::new(100.0, 0.0),
                    kind: ShapeGuideLineKind::Alignment,
                },
                ShapeGuideLine {
                    from: Vec2::new(50.0, 0.0),
                    to: Vec2::new(50.0, 100.0),
                    kind: ShapeGuideLineKind::Symmetry,
                },
            ],
            right_angles: vec![RightAngleMarker {
                vertex: Vec2::new(0.0, 0.0),
                dir_a: Vec2::new(1.0, 0.0),
                dir_b: Vec2::new(0.0, 1.0),
                size_px: 9.0,
            }],
        };

        let mut gs = GuidesSettings::default();
        assert_eq!(filter_shape_guides(&raw, gs, false), raw);
        // Alt suppresses everything.
        assert!(filter_shape_guides(&raw, gs, true).is_empty());
        // Master OFF suppresses everything.
        gs.enabled = false;
        assert!(filter_shape_guides(&raw, gs, false).is_empty());

        // Individual sub-toggles filter precisely.
        gs.enabled = true;
        gs.shape_alignment = false;
        let f1 = filter_shape_guides(&raw, gs, false);
        assert_eq!(f1.lines.len(), 1);
        assert_eq!(f1.lines[0].kind, ShapeGuideLineKind::Symmetry);
        assert_eq!(f1.right_angles.len(), 1);

        gs.shape_symmetry = false;
        gs.shape_right_angles = false;
        assert!(filter_shape_guides(&raw, gs, false).is_empty());
    }

    #[test]
    fn line_drawing_emits_axis_perpendicular_guides_and_respects_alt_and_ruler_priority() {
        let gs = GuidesSettings::default();
        let ref_edge = ReferenceEdge {
            a: Vec2::new(100.0, 50.0),
            b: Vec2::new(100.0, 200.0),
        };

        // 1. Horizontal snap emits alignment guide.
        let mut drag = ShapeDrag::begin(
            0,
            Tool::Line,
            Vec2::new(20.0, 80.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        drag.update(
            Vec2::new(160.0, 83.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!((drag.end.y - 80.0).abs() < 1e-3);
        assert!(
            drag.guides
                .lines
                .iter()
                .any(|l| l.kind == ShapeGuideLineKind::Alignment)
        );

        // 2. Holding Alt disables axis snapping and guides.
        drag.update(
            Vec2::new(160.0, 83.0),
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert!((drag.end.y - 83.0).abs() < 1e-3);
        assert!(drag.guides.is_empty());

        // 3. Perpendicular to vertical reference edge emits 90° right-angle marker.
        let mut perp_drag = ShapeDrag::begin(
            0,
            Tool::Arrow,
            Vec2::new(100.0, 120.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[ref_edge],
            1.0,
        );
        perp_drag.update(
            Vec2::new(220.0, 124.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[ref_edge],
            1.0,
        );
        assert!((perp_drag.end.y - 120.0).abs() < 1e-3);
        assert_eq!(perp_drag.guides.right_angles.len(), 1);

        // 4. Ruler snap priority prevents angle/axis/vertex override.
        let mut gs_15 = gs;
        gs_15.default_snap_angle_15 = true;
        let raw_ruler_pt = Vec2::new(153.2, 131.7);
        perp_drag.update(
            raw_ruler_pt,
            gs_15,
            DrawModifiers {
                shift: true,
                alt: false,
                ruler_snapped: true,
            },
            &[Vec2::new(154.0, 132.0)],
            &[ref_edge],
            1.0,
        );
        assert_eq!(perp_drag.end, raw_ruler_pt);
        assert!(perp_drag.guides.is_empty());
        assert!(perp_drag.snap_target.is_none());
    }

    #[test]
    fn default_snap_angle_15_honors_master_and_alt_while_shift_still_constrains() {
        let mut gs = GuidesSettings {
            default_snap_angle_15: true,
            ..Default::default()
        };
        let start = Vec2::new(0.0, 0.0);
        let raw = Vec2::new(100.0, 29.0); // ~16.17°, snaps to 15°

        let mut drag = ShapeDrag::begin(
            0,
            Tool::Line,
            start,
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        drag.update(raw, gs, DrawModifiers::default(), &[], &[], 1.0);
        let ang = drag.end.y.atan2(drag.end.x) * 180.0 / PI;
        assert!((ang - 15.0).abs() < 1e-3);

        // Alt suppresses default_snap_angle_15.
        drag.update(
            raw,
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert_eq!(drag.end, raw);

        // Master disabled suppresses default_snap_angle_15, but explicit Shift still snaps 15°.
        gs.enabled = false;
        drag.update(raw, gs, DrawModifiers::default(), &[], &[], 1.0);
        assert_eq!(drag.end, raw);
        drag.update(
            raw,
            gs,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        let shift_ang = drag.end.y.atan2(drag.end.x) * 180.0 / PI;
        assert!((shift_ang - 15.0).abs() < 1e-3);
    }

    #[test]
    fn rectangle_and_ellipse_drag_emit_right_angles_and_symmetry_guides() {
        let gs = GuidesSettings::default();

        // Rectangle under Shift -> square with 4 right-angle markers and 2 symmetry axes.
        let mut rect = ShapeDrag::begin(
            0,
            Tool::Rectangle,
            Vec2::new(20.0, 20.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        rect.update(
            Vec2::new(120.0, 90.0),
            gs,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert_eq!(rect.end, Vec2::new(120.0, 120.0));
        assert_eq!(rect.guides.right_angles.len(), 4);
        assert_eq!(
            rect.guides
                .lines
                .iter()
                .filter(|l| l.kind == ShapeGuideLineKind::Symmetry)
                .count(),
            2
        );

        // Ellipse near-circle gently snaps to circle and emits 2 symmetry axes.
        let mut ell = ShapeDrag::begin(
            0,
            Tool::Ellipse,
            Vec2::new(10.0, 10.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        ell.update(
            Vec2::new(110.0, 108.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(((ell.end.x - ell.start.x).abs() - (ell.end.y - ell.start.y).abs()).abs() < 1e-3);
        assert_eq!(
            ell.guides
                .lines
                .iter()
                .filter(|l| l.kind == ShapeGuideLineKind::Symmetry)
                .count(),
            2
        );
    }

    #[test]
    fn polygon_vertex_by_vertex_drawing_guides_close_ring_and_finish_cancel() {
        let gs = GuidesSettings::default();
        let mut poly = PolygonDrawSession::start(0, Vec2::new(40.0, 140.0), default_style());

        // Vertex 2 nearly horizontal from vertex 1 -> snaps exact horizontal + alignment guide.
        let out2 = poly.add_vertex_at(
            Vec2::new(140.0, 142.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert_eq!(out2, PolygonClickOutcome::AddedVertex);
        assert!((poly.vertices[1].y - 140.0).abs() < 1e-3);
        assert!(
            poly.guides
                .lines
                .iter()
                .any(|l| l.kind == ShapeGuideLineKind::Alignment)
        );

        // Duplicate click within 3pt is ignored (double-click safety).
        let dup = poly.add_vertex_at(
            Vec2::new(141.0, 140.5),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert_eq!(dup, PolygonClickOutcome::IgnoredDuplicate);
        assert_eq!(poly.vertices.len(), 2);

        // Hover apex near bisector of base (x = 90) -> snaps isosceles + emits violet symmetry axis.
        poly.update_cursor(
            Vec2::new(92.0, 50.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!((poly.cursor.x - 90.0).abs() < 1e-2);
        assert!(
            poly.guides
                .lines
                .iter()
                .any(|l| l.kind == ShapeGuideLineKind::Symmetry)
        );

        // Place vertex 3 at right angle above vertex 2 -> snaps exact right angle & emits marker.
        let out3 = poly.add_vertex_at(
            Vec2::new(141.0, 60.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert_eq!(out3, PolygonClickOutcome::AddedVertex);
        assert!((poly.vertices[2].x - 140.0).abs() < 1e-2);
        assert!(!poly.guides.right_angles.is_empty());

        // Clicking near start vertex (< 14pt) closes the polygon.
        let close = poly.add_vertex_at(
            Vec2::new(45.0, 136.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert_eq!(close, PolygonClickOutcome::Closed);
        assert!(poly.closing_ring);

        let committed = poly.finish().expect("3-vertex polygon must commit");
        assert!(matches!(
            committed.shape,
            FittedShape::Polygon { ref points } if points.len() == 3
        ));

        // Fewer than 3 vertices returns None on finish.
        let short = PolygonDrawSession::start(0, Vec2::new(10.0, 10.0), default_style());
        assert!(short.finish().is_none());
    }

    #[test]
    fn polygon_tool_preserves_regular_polygon_via_drag_and_promotes_click_to_vertex_mode() {
        let gs = GuidesSettings::default();

        // Click without dragging -> moved_beyond_click stays false, stroke() is None (promotes to vertex session).
        let click_drag = ShapeDrag::begin(
            0,
            Tool::Polygon,
            Vec2::new(50.0, 50.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(!click_drag.moved_beyond_click);
        assert!(click_drag.stroke().is_none());

        // Dragging past threshold produces regular N-sided polygon (6 sides from default_style).
        let mut reg_drag = click_drag;
        reg_drag.update(
            Vec2::new(150.0, 130.0),
            gs,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert!(reg_drag.moved_beyond_click);
        let stroke = reg_drag
            .stroke()
            .expect("drag polygon commits regular polygon");
        assert!(matches!(
            stroke.shape,
            FittedShape::Polygon { ref points } if points.len() == 6
        ));
    }

    #[test]
    fn line_endpoint_connection_locks_coincident_endpoints_and_merges_collinear_lines() {
        let existing_line = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(20.0, 50.0),
                p1: Vec2::new(100.0, 50.0),
            },
            default_style(),
        );
        let edits = vec![Edit::Shape(existing_line)];

        // 1. Collinear continuation within 8px merges into one continuous Line.
        let continuation = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(104.0, 51.0),
                p1: Vec2::new(180.0, 50.0),
            },
            default_style(),
        );
        match resolve_line_arrow_commit(continuation, &edits, 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert_eq!(
                    merged.shape,
                    FittedShape::Line {
                        p0: Vec2::new(20.0, 50.0),
                        p1: Vec2::new(180.0, 50.0),
                    }
                );
            }
            other => panic!("expected collinear ReplaceExisting, got {other:?}"),
        }

        // 2. Non-collinear L-joint merges into a true open 3-vertex Polyline (no closing edge).
        let corner = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(103.0, 52.0),
                p1: Vec2::new(100.0, 140.0),
            },
            default_style(),
        );
        match resolve_line_arrow_commit(corner, &edits, 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert_eq!(
                    merged.shape,
                    FittedShape::Polyline {
                        points: vec![
                            Vec2::new(20.0, 50.0),
                            Vec2::new(100.0, 50.0),
                            Vec2::new(100.0, 140.0),
                        ],
                    }
                );
                assert!(!merged.shape.is_closed_shape());
                // Midpoint of phantom closing segment (20,50)-(100,140) is (60,95): must NOT hit.
                assert!(!merged.shape.hits_boundary(Vec2::new(60.0, 95.0), 4.0));
            }
            other => panic!("expected angled ReplaceExisting Polyline, got {other:?}"),
        }
    }

    #[test]
    fn connect_lines_transitive_multi_segment_guards_styles_locks_pages_and_single_undo() {
        use crate::document::History;

        let red = default_style();
        let blue = ShapeStyle {
            color: 0x2563eb,
            width: 2.0,
            sides: 6,
            ..Default::default()
        };
        let thick_red = ShapeStyle {
            color: 0xef4444,
            width: 5.0,
            sides: 6,
            ..Default::default()
        };

        // Build multi-page document with surrounding annotations to verify Z-order, locks, styles, pages.
        let mut h = History::default();
        // 0: unrelated rectangle on page 0 (below connected lines)
        h.push(Edit::Shape(make_shape_stroke(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 5.0,
                    y: 5.0,
                    width: 10.0,
                    height: 10.0,
                },
            },
            blue,
        )));
        // 1: Line A on page 0: (20, 50) -> (100, 50)
        h.push(Edit::Shape(make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(20.0, 50.0),
                p1: Vec2::new(100.0, 50.0),
            },
            red,
        )));
        // 2: Line on page 1 at identical coordinates (must NEVER connect across pages!)
        h.push(Edit::Shape(make_shape_stroke(
            1,
            FittedShape::Line {
                p0: Vec2::new(100.0, 50.0),
                p1: Vec2::new(100.0, 140.0),
            },
            red,
        )));
        // 3: Polyline B on page 0: (100, 140) -> (180, 140) -> (180, 200)
        h.push(Edit::Shape(make_shape_stroke(
            0,
            FittedShape::Polyline {
                points: vec![
                    Vec2::new(100.0, 140.0),
                    Vec2::new(180.0, 140.0),
                    Vec2::new(180.0, 200.0),
                ],
            },
            red,
        )));
        // 4: unrelated ellipse on page 0 (above connected lines)
        h.push(Edit::Shape(make_shape_stroke(
            0,
            FittedShape::Ellipse {
                cx: 300.0,
                cy: 300.0,
                rx: 20.0,
                ry: 15.0,
            },
            blue,
        )));

        // A. Bridging line connects Line A (idx 1) and Polyline B (idx 3) transitively into one 5-vertex open Polyline.
        let bridge = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(103.0, 52.0),
                p1: Vec2::new(98.0, 138.0),
            },
            red,
        );
        let action = resolve_line_arrow_commit(bridge, &h.edits, 1.0);
        let (remove_indices, merged_edit) = match action {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit,
            } => (remove_indices, edit),
            other => panic!("expected transitive ReplaceExisting, got {other:?}"),
        };
        assert_eq!(remove_indices, vec![1, 3]);
        match &merged_edit {
            Edit::Shape(sh) => {
                assert_eq!(sh.page, 0);
                assert_eq!(sh.color, red.color);
                assert!((sh.width - red.width).abs() < 1e-4);
                assert!(!sh.locked);
                assert_eq!(sh.rotation, 0.0);
                assert_eq!(
                    sh.shape,
                    FittedShape::Polyline {
                        points: vec![
                            Vec2::new(20.0, 50.0),
                            Vec2::new(100.0, 50.0),
                            Vec2::new(100.0, 140.0),
                            Vec2::new(180.0, 140.0),
                            Vec2::new(180.0, 200.0),
                        ],
                    }
                );
            }
            other => panic!("expected Edit::Shape, got {other:?}"),
        }

        // Commit in ONE atomic undo step preserving relative Z-order and page 1 untouched.
        assert!(h.replace_edits_with_single(&remove_indices, merged_edit));
        assert_eq!(h.edits.len(), 4);
        assert!(
            matches!(&h.edits[0], Edit::Shape(s) if matches!(s.shape, FittedShape::Rectangle { .. }))
        );
        assert_eq!(h.edits[1].page(), 1); // page 1 edit untouched
        assert!(
            matches!(&h.edits[2], Edit::Shape(s) if matches!(s.shape, FittedShape::Polyline { ref points } if points.len() == 5))
        );
        assert!(
            matches!(&h.edits[3], Edit::Shape(s) if matches!(s.shape, FittedShape::Ellipse { .. }))
        );

        // Single undo restores all 5 original edits in their exact original indices!
        h.undo();
        assert_eq!(h.edits.len(), 5);
        assert!(
            matches!(&h.edits[1], Edit::Shape(s) if matches!(s.shape, FittedShape::Line { .. }))
        );
        assert_eq!(h.edits[2].page(), 1);
        assert!(
            matches!(&h.edits[3], Edit::Shape(s) if matches!(s.shape, FittedShape::Polyline { ref points } if points.len() == 3))
        );

        // Redo restores the connected 5-vertex polyline cleanly.
        h.redo();
        assert_eq!(h.edits.len(), 4);
        assert!(
            matches!(&h.edits[2], Edit::Shape(s) if matches!(s.shape, FittedShape::Polyline { ref points } if points.len() == 5))
        );

        // B. Different style (color or width or opacity) locks endpoint without mutating existing polyline.
        let diff_color = make_shape_stroke(
            0,
            FittedShape::Arrow {
                p0: Vec2::new(182.0, 201.0),
                p1: Vec2::new(240.0, 200.0),
            },
            blue,
        );
        match resolve_line_arrow_commit(diff_color, &h.edits, 1.0) {
            LineCommitAction::AddNew(Edit::Shape(snapped)) => {
                assert_eq!(
                    snapped.shape,
                    FittedShape::Arrow {
                        p0: Vec2::new(180.0, 200.0),
                        p1: Vec2::new(240.0, 200.0),
                    }
                );
                assert_eq!(snapped.color, blue.color);
            }
            other => panic!("expected style-guarded AddNew, got {other:?}"),
        }
        let diff_width = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(182.0, 201.0),
                p1: Vec2::new(240.0, 200.0),
            },
            thick_red,
        );
        assert!(matches!(
            resolve_line_arrow_commit(diff_width, &h.edits, 1.0),
            LineCommitAction::AddNew(_)
        ));

        // C. Locked polyline is NEVER merged/modified, but endpoint still snaps cleanly.
        assert!(h.set_edits_locked(&[2], true));
        let touching_locked = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(183.0, 202.0),
                p1: Vec2::new(250.0, 200.0),
            },
            red,
        );
        match resolve_line_arrow_commit(touching_locked, &h.edits, 1.0) {
            LineCommitAction::AddNew(Edit::Shape(snapped)) => {
                assert_eq!(
                    snapped.shape,
                    FittedShape::Line {
                        p0: Vec2::new(180.0, 200.0),
                        p1: Vec2::new(250.0, 200.0),
                    }
                );
            }
            other => panic!("expected lock-guarded AddNew, got {other:?}"),
        }

        // D. Other page guard: drawing on page 2 near page 0/1 endpoints does NOT snap or merge.
        let other_page = make_shape_stroke(
            2,
            FittedShape::Line {
                p0: Vec2::new(102.0, 51.0),
                p1: Vec2::new(160.0, 80.0),
            },
            red,
        );
        match resolve_line_arrow_commit(other_page, &h.edits, 1.0) {
            LineCommitAction::AddNew(Edit::Shape(untouched)) => {
                assert_eq!(
                    untouched.shape,
                    FittedShape::Line {
                        p0: Vec2::new(102.0, 51.0),
                        p1: Vec2::new(160.0, 80.0),
                    }
                );
            }
            other => panic!("expected page-guarded AddNew, got {other:?}"),
        }

        // E. Rotated unlocked existing line connects accurately using world endpoints.
        let mut rotated_existing = make_shape_stroke(
            3,
            FittedShape::Line {
                p0: Vec2::new(100.0, 100.0),
                p1: Vec2::new(200.0, 100.0),
            },
            red,
        );
        rotated_existing.rotation = FRAC_PI_2; // rotates around (150,100) -> (150,50)..(150,150)
        let rot_edits = vec![Edit::Shape(rotated_existing)];
        let from_rot_end = make_shape_stroke(
            3,
            FittedShape::Line {
                p0: Vec2::new(152.0, 151.0),
                p1: Vec2::new(230.0, 150.0),
            },
            red,
        );
        match resolve_line_arrow_commit(from_rot_end, &rot_edits, 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert_eq!(merged.rotation, 0.0);
                let FittedShape::Polyline { points } = merged.shape else {
                    panic!("expected Polyline from rotated L-joint");
                };
                assert_eq!(points.len(), 3);
                assert!(points[0].dist(Vec2::new(150.0, 50.0)) < 1e-2);
                assert!(points[1].dist(Vec2::new(150.0, 150.0)) < 1e-2);
                assert!(points[2].dist(Vec2::new(230.0, 150.0)) < 1e-2);
            }
            other => panic!("expected rotated line connect ReplaceExisting, got {other:?}"),
        }

        // F. Arrow connecting to same-style unlocked Line produces open Polyline (matching main tryConnectLines),
        //    and closing back onto the opposite endpoint keeps it an open Polyline (no interior fill / closed shape).
        let base_line = vec![Edit::Shape(make_shape_stroke(
            4,
            FittedShape::Line {
                p0: Vec2::new(20.0, 20.0),
                p1: Vec2::new(120.0, 20.0),
            },
            red,
        ))];
        let arrow_leg = make_shape_stroke(
            4,
            FittedShape::Arrow {
                p0: Vec2::new(121.0, 21.0),
                p1: Vec2::new(120.0, 120.0),
            },
            red,
        );
        let merged_l = match resolve_line_arrow_commit(arrow_leg, &base_line, 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(sh),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert!(
                    matches!(sh.shape, FittedShape::Polyline { ref points } if points.len() == 3)
                );
                assert!(!sh.shape.is_closed_shape());
                sh
            }
            other => panic!("expected arrow+line connect into Polyline, got {other:?}"),
        };
        let third_leg = make_shape_stroke(
            4,
            FittedShape::Line {
                p0: Vec2::new(119.0, 119.0),
                p1: Vec2::new(21.0, 21.0),
            },
            red,
        );
        match resolve_line_arrow_commit(third_leg, &[Edit::Shape(merged_l)], 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(loop_poly),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert!(
                    matches!(loop_poly.shape, FittedShape::Polyline { ref points } if points.len() == 4)
                );
                assert!(!loop_poly.shape.is_closed_shape());
                assert!(!loop_poly.shape.has_interior());
            }
            other => panic!("expected 3-segment open Polyline, got {other:?}"),
        }
    }

    #[test]
    fn hold_shape_adjustment_honors_guides_settings_alt_and_magnetic_snap() {
        let mut hold = HoldShapeState {
            shape: FittedShape::Line {
                p0: Vec2::new(20.0, 50.0),
                p1: Vec2::new(120.0, 50.0),
            },
            handle: crate::ink::HoldAdjustHandle::LineEnd {
                moving_p1: true,
                anchor: Vec2::new(20.0, 50.0),
            },
            guides: ShapeAdjustmentGuides::default(),
            fire_tip: Vec2::new(120.0, 50.0),
            drag_engaged: true,
        };
        let target_vert = Vec2::new(180.0, 90.0);
        let gs = GuidesSettings::default();

        // Magnetic vertex snap engages when guides are active.
        let hit = step_hold_shape_adjust(
            &mut hold,
            Vec2::new(176.0, 88.0),
            gs,
            DrawModifiers::default(),
            &[target_vert],
            &[],
            1.0,
        );
        assert_eq!(
            hit,
            Some(SnapTarget {
                point: target_vert,
                kind: SnapTargetKind::Vertex,
            })
        );
        assert_eq!(
            hold.shape,
            FittedShape::Line {
                p0: Vec2::new(20.0, 50.0),
                p1: target_vert,
            }
        );

        // Alt bypasses magnetic snapping and clears guides.
        let hit_alt = step_hold_shape_adjust(
            &mut hold,
            Vec2::new(176.0, 88.0),
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &[target_vert],
            &[],
            1.0,
        );
        assert!(hit_alt.is_none());
        assert!(hold.guides.is_empty());
        assert_eq!(
            hold.shape,
            FittedShape::Line {
                p0: Vec2::new(20.0, 50.0),
                p1: Vec2::new(176.0, 88.0),
            }
        );
    }

    #[test]
    fn polygon_quad_snaps_right_angles_symmetry_shift_15_and_alt_bypass() {
        let gs = GuidesSettings::default();
        let mut poly = PolygonDrawSession::start(0, Vec2::new(20.0, 20.0), default_style());
        poly.add_vertex_at(
            Vec2::new(120.0, 20.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        poly.add_vertex_at(
            Vec2::new(120.0, 100.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );

        // 4th vertex near (22, 99) snaps to exact rectangle corner (20, 100) with 4 right angles + 2 symmetry axes.
        poly.update_cursor(
            Vec2::new(22.0, 99.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!((poly.cursor.x - 20.0).abs() < 1e-2);
        assert!((poly.cursor.y - 100.0).abs() < 1e-2);
        assert_eq!(poly.guides.right_angles.len(), 4);
        assert_eq!(
            poly.guides
                .lines
                .iter()
                .filter(|l| l.kind == ShapeGuideLineKind::Symmetry)
                .count(),
            2
        );

        // Live Alt toggle via refresh_modifiers clears all guides and releases snapping.
        poly.refresh_modifiers(
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert_eq!(poly.cursor, Vec2::new(22.0, 99.0));
        assert!(poly.guides.is_empty());

        // Live Shift toggle snaps elastic segment from last vertex (120, 100) to 15° increments.
        poly.update_cursor(
            Vec2::new(70.0, 131.0), // dx=-50, dy=+31 -> ~148.2°, snaps to 150°
            gs,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        let ang_deg = (poly.cursor.y - 100.0).atan2(poly.cursor.x - 120.0) * 180.0 / PI;
        assert!((ang_deg - 150.0).abs() < 1e-2, "got {ang_deg}");
    }

    #[test]
    fn polygon_sub_threshold_micro_drag_does_not_emit_regular_polygon_before_click_promotion() {
        let gs = GuidesSettings::default();
        let mut drag = ShapeDrag::begin(
            0,
            Tool::Polygon,
            Vec2::new(50.0, 50.0),
            default_style(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        // Move only 2.5px (< 6px threshold): still a click, must not flicker a tiny pentagon.
        drag.update(
            Vec2::new(52.0, 51.5),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(!drag.moved_beyond_click);
        assert!(drag.stroke().is_none());
    }

    #[test]
    fn shape_drag_and_polygon_creation_wire_full_new_shape_style_per_type() {
        let mut rich = ShapeStyle::default();
        rich.set_color(0x3b82f6);
        rich.set_width(5.0);
        rich.set_opacity(0.65);
        rich.set_sides(6.0);
        rich.set_fill_color(Some(0xfef08a));
        rich.set_fill_opacity(0.4);
        rich.set_corner_radius(14.0);
        rich.set_highlight_mode(true);

        // 1. Rectangle drag preserves stroke opacity, fill, fill opacity, corner radius, highlight.
        let rect_stroke = ShapeDrag::from_endpoints(
            0,
            Tool::Rectangle,
            Vec2::new(10.0, 10.0),
            Vec2::new(110.0, 70.0),
            rich,
        )
        .stroke()
        .expect("rect stroke");
        assert_eq!(rect_stroke.color, 0x3b82f6);
        assert!((rect_stroke.width - 5.0).abs() < 1e-4);
        assert!((rect_stroke.opacity - 0.65).abs() < 1e-4);
        assert_eq!(rect_stroke.style.fill_color, Some(0xfef08a));
        assert!((rect_stroke.style.fill_opacity - 0.4).abs() < 1e-4);
        assert!((rect_stroke.style.corner_radius - 14.0).abs() < 1e-4);
        assert!(rect_stroke.style.highlight_mode);
        assert!(rect_stroke.is_highlight_mode());

        // 2. Ellipse drag preserves fill, fill opacity, highlight, stroke opacity, and zeroes corner_radius.
        let ell_stroke = ShapeDrag::from_endpoints(
            0,
            Tool::Ellipse,
            Vec2::new(10.0, 10.0),
            Vec2::new(110.0, 70.0),
            rich,
        )
        .stroke()
        .expect("ellipse stroke");
        assert!((ell_stroke.opacity - 0.65).abs() < 1e-4);
        assert_eq!(ell_stroke.style.fill_color, Some(0xfef08a));
        assert!((ell_stroke.style.fill_opacity - 0.4).abs() < 1e-4);
        assert_eq!(ell_stroke.style.corner_radius, 0.0);
        assert!(ell_stroke.style.highlight_mode);

        // 3. Line & Arrow keep stroke opacity/color/width and strip fill/corner/highlight.
        for tool in [Tool::Line, Tool::Arrow] {
            let seg = ShapeDrag::from_endpoints(
                0,
                tool,
                Vec2::new(10.0, 10.0),
                Vec2::new(110.0, 10.0),
                rich,
            )
            .stroke()
            .expect("segment stroke");
            assert_eq!(seg.color, 0x3b82f6);
            assert!((seg.width - 5.0).abs() < 1e-4);
            assert!((seg.opacity - 0.65).abs() < 1e-4);
            assert_eq!(seg.style, crate::ink::ShapeStyle::default());
            assert!(!seg.is_highlight_mode());
        }

        // 4. Drag regular polygon AND vertex-by-vertex polygon both preserve full style.
        let drag_poly = ShapeDrag::from_endpoints(
            0,
            Tool::Polygon,
            Vec2::new(10.0, 10.0),
            Vec2::new(110.0, 110.0),
            rich,
        )
        .stroke()
        .expect("drag polygon stroke");
        assert!((drag_poly.opacity - 0.65).abs() < 1e-4);
        assert_eq!(drag_poly.style.fill_color, Some(0xfef08a));
        assert!((drag_poly.style.fill_opacity - 0.4).abs() < 1e-4);
        assert!((drag_poly.style.corner_radius - 14.0).abs() < 1e-4);
        assert!(drag_poly.style.highlight_mode);

        let gs = GuidesSettings::default();
        let mut poly = PolygonDrawSession::start(0, Vec2::new(20.0, 20.0), rich);
        poly.add_vertex_at(
            Vec2::new(120.0, 20.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        poly.add_vertex_at(
            Vec2::new(70.0, 100.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        let poly_stroke = poly.finish().expect("vertex polygon stroke");
        assert!((poly_stroke.opacity - 0.65).abs() < 1e-4);
        assert_eq!(poly_stroke.style.fill_color, Some(0xfef08a));
        assert!((poly_stroke.style.fill_opacity - 0.4).abs() < 1e-4);
        assert!((poly_stroke.style.corner_radius - 14.0).abs() < 1e-4);
        assert!(poly_stroke.style.highlight_mode);

        // 5. Transparent fill (None) stays transparent on non-highlight shapes.
        let mut transparent = ShapeStyle::default();
        transparent.set_opacity(0.5);
        transparent.set_fill_color(None);
        transparent.set_corner_radius(8.0);
        let t_rect = ShapeDrag::from_endpoints(
            0,
            Tool::Rectangle,
            Vec2::new(0.0, 0.0),
            Vec2::new(80.0, 40.0),
            transparent,
        )
        .stroke()
        .expect("transparent rect");
        assert!((t_rect.opacity - 0.5).abs() < 1e-4);
        assert_eq!(t_rect.style.fill_color, None);
        assert!(!t_rect.has_fill());
        assert!((t_rect.style.corner_radius - 8.0).abs() < 1e-4);

        // 6. Connect Lines does not merge collinear lines with differing stroke opacity.
        let mut op_a = ShapeStyle::default();
        op_a.set_opacity(0.4);
        let mut op_b = ShapeStyle::default();
        op_b.set_opacity(0.9);
        let line_a = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(10.0, 40.0),
                p1: Vec2::new(80.0, 40.0),
            },
            op_a,
        );
        let line_b = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(81.0, 40.0),
                p1: Vec2::new(150.0, 40.0),
            },
            op_b,
        );
        assert!(matches!(
            resolve_line_arrow_commit(line_b, &[Edit::Shape(line_a)], 1.0),
            LineCommitAction::AddNew(_)
        ));
    }

    #[test]
    fn freeform_angle_option_snaps_live_points_and_respects_alt() {
        let guides = GuidesSettings::default();
        let prefs = ShapeGeometryPrefs {
            freeform_snap_angle_15: Some(true),
            ..Default::default()
        };
        for alt in [false, true] {
            let mods = DrawModifiers {
                alt,
                ..Default::default()
            };
            let start = Vec2::new(30., 30.);
            let raw = Vec2::new(130., 38.);
            let mut session = FreeformDrawSession::begin_with_geometry(
                0,
                start,
                default_style(),
                guides,
                prefs,
                mods,
                &[],
                &[],
                1.,
            );
            session.push_point_with_geometry(raw, guides, prefs, mods, &[], &[], 1.);
            let expected = if alt {
                raw
            } else {
                snap_point_to_15(start, raw)
            };
            assert!(session.cursor.dist(expected) < 0.001);
            assert!(session.preview_points().last().unwrap().dist(expected) < 0.001);
            // Raw trail buffer must not bake the 15°-snapped elastic tip before the next sample.
            assert_eq!(session.points, vec![start]);
        }
    }

    #[test]
    fn freeform_keeps_raw_samples_honors_shift_alt_angle_priority_and_preserves_ring_closure() {
        let mut guides = GuidesSettings::default();
        let prefs_15 = ShapeGeometryPrefs {
            freeform_snap_angle_15: Some(true),
            ..Default::default()
        };

        // 1. Multi-sample drag under 15° snap preserves raw samples (no stepping/drift)
        //    while snapping only the live elastic endpoint relative to the last raw sample.
        let start = Vec2::new(20.0, 20.0);
        let deg22 = 22.0_f32.to_radians();
        let mut session = FreeformDrawSession::begin_with_geometry(
            0,
            start,
            default_style(),
            guides,
            prefs_15,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        let samples: Vec<Vec2> = (1..=12)
            .map(|i| {
                let d = i as f32 * 8.0;
                Vec2::new(start.x + d * deg22.cos(), start.y + d * deg22.sin())
            })
            .collect();
        for &pt in &samples {
            session.push_point_with_geometry(
                pt,
                guides,
                prefs_15,
                DrawModifiers::default(),
                &[],
                &[],
                1.0,
            );
        }
        // Committed trail holds exact raw samples [start, samples[0], ..., samples[10]] with zero drift.
        assert_eq!(session.points.len(), 12);
        for (idx, &raw_pt) in samples[..11].iter().enumerate() {
            assert!(
                session.points[idx + 1].dist(raw_pt) < 1e-4,
                "sample {idx} drifted from raw path: got {:?}, expected {:?}",
                session.points[idx + 1],
                raw_pt
            );
        }
        let expected_tip = snap_point_to_15(samples[10], samples[11]);
        assert!(session.cursor.dist(expected_tip) < 1e-3);

        // 2. Shift/angle priority beats nearby magnetic targets; Alt suppresses option snap
        //    unless Shift is explicitly held; ruler_snapped overrides everything.
        let nearby_vert = Vec2::new(100.0, 12.0); // 2pt from raw (100, 10), off the 0° ray
        let raw_tip = Vec2::new(100.0, 10.0); // ~5.71° -> snaps to 0° -> (~100.5, 0)
        let mut prio = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(0.0, 0.0),
            default_style(),
            guides,
            ShapeGeometryPrefs::default(),
            DrawModifiers::default(),
            &[nearby_vert],
            &[],
            1.0,
        );
        // Without Shift/angle option, magnetic target captures elastic tip.
        prio.push_point_with_geometry(
            raw_tip,
            guides,
            ShapeGeometryPrefs::default(),
            DrawModifiers::default(),
            &[nearby_vert],
            &[],
            1.0,
        );
        assert_eq!(prio.cursor, nearby_vert);
        assert!(prio.snap_target.is_some());

        // Holding Shift overrides nearby magnetic target and snaps elastic tip to 0°.
        let expected_0 = snap_point_to_15(Vec2::new(0.0, 0.0), raw_tip);
        prio.refresh_modifiers_with_geometry(
            guides,
            ShapeGeometryPrefs::default(),
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(expected_0) < 1e-3);
        assert!(prio.snap_target.is_none());

        // Shift + Alt still forces 15° snap while suppressing magnetic target.
        prio.refresh_modifiers_with_geometry(
            guides,
            ShapeGeometryPrefs::default(),
            DrawModifiers {
                shift: true,
                alt: true,
                ..Default::default()
            },
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(expected_0) < 1e-3);
        assert!(prio.snap_target.is_none());

        // Master guides OFF suppresses option snap, but Shift still forces 15°.
        guides.enabled = false;
        prio.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers::default(),
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(raw_tip) < 1e-3);
        prio.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(expected_0) < 1e-3);
        guides.enabled = true;

        // Per-tool snapAngle15 also beats nearby magnetic targets; Alt suppresses it to raw.
        prio.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers::default(),
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(expected_0) < 1e-3);
        assert!(prio.snap_target.is_none());
        prio.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(raw_tip) < 1e-3);
        assert!(prio.snap_target.is_none());

        // Virtual ruler takes strict priority over Shift + magnetic targets.
        prio.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers {
                shift: true,
                alt: false,
                ruler_snapped: true,
            },
            &[nearby_vert],
            &[],
            1.0,
        );
        assert!(prio.cursor.dist(raw_tip) < 1e-3);
        assert!(prio.snap_target.is_none());

        // 3. Ring closure is preserved even when Shift, snapAngle15, and a nearby magnetic target
        //    are all active simultaneously, and survives modifier refreshes.
        let nearby_to_start = Vec2::new(105.0, 102.0);
        let mut loop_sess = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(100.0, 100.0),
            default_style(),
            guides,
            prefs_15,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        for &pt in &[
            Vec2::new(170.0, 100.0),
            Vec2::new(170.0, 170.0),
            Vec2::new(100.0, 170.0),
        ] {
            loop_sess.push_point_with_geometry(
                pt,
                guides,
                prefs_15,
                DrawModifiers {
                    shift: true,
                    ..Default::default()
                },
                &[nearby_to_start],
                &[],
                1.0,
            );
        }
        loop_sess.push_point_with_geometry(
            Vec2::new(104.0, 103.0),
            guides,
            prefs_15,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[nearby_to_start],
            &[],
            1.0,
        );
        assert!(loop_sess.closing_ring);
        assert_eq!(loop_sess.cursor, Vec2::new(100.0, 100.0));
        assert!(loop_sess.snap_target.is_none());
        loop_sess.refresh_modifiers_with_geometry(
            guides,
            prefs_15,
            DrawModifiers {
                shift: false,
                alt: true,
                ruler_snapped: false,
            },
            &[nearby_to_start],
            &[],
            1.0,
        );
        assert!(loop_sess.closing_ring);
        assert_eq!(loop_sess.cursor, Vec2::new(100.0, 100.0));
        let closed = loop_sess
            .finish(1.0)
            .expect("ring-closed freeform must commit Polygon");
        assert!(matches!(closed.shape, FittedShape::Polygon { ref points } if points.len() >= 3));
    }

    #[test]
    fn freeform_connect_endpoints_distinguishes_visual_alignment_and_merges_open_paths() {
        let existing_line = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(20.0, 60.0),
                p1: Vec2::new(100.0, 60.0),
            },
            default_style(),
        );
        let edits = vec![Edit::Shape(existing_line)];
        let ref_verts = [Vec2::new(20.0, 60.0), Vec2::new(100.0, 60.0)];

        // 1. shape_alignment ON + Connect Endpoints OFF: visual magnetic snapping works,
        //    but commit does NOT merge with existing open paths.
        let gs_align_only = GuidesSettings {
            enabled: true,
            shape_alignment: true,
            default_connect_lines: false,
            ..Default::default()
        };
        let geom_default = ShapeGeometryPrefs::default();
        let mut align_only = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(103.0, 61.0),
            default_style(),
            gs_align_only,
            geom_default,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(align_only.points[0], Vec2::new(100.0, 60.0));
        assert!(align_only.snap_target.is_some());
        align_only.push_point_with_geometry(
            Vec2::new(100.0, 150.0),
            gs_align_only,
            geom_default,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        match resolve_freeform_commit(align_only, &edits, gs_align_only, geom_default, 1.0) {
            Some(LineCommitAction::AddNew(Edit::Shape(sh))) => {
                assert!(matches!(sh.shape, FittedShape::Polyline { .. }));
            }
            other => panic!("shape_alignment alone must not merge on commit, got {other:?}"),
        }

        // 2. shape_alignment OFF + explicit Freeform Connect Endpoints ON:
        //    magnetic snapping works AND open path commit merges via resolve_line_arrow_commit.
        let mut gs_no_align = GuidesSettings {
            enabled: true,
            shape_alignment: false,
            default_connect_lines: false,
            ..Default::default()
        };
        let mut geom_connect = ShapeGeometryPrefs::default();
        geom_connect.toggle_connect_lines(Tool::FreeformShape, &mut gs_no_align);

        // Angled L-joint merges into one open 3-vertex Polyline.
        let mut connect_angled = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(103.0, 61.0),
            default_style(),
            gs_no_align,
            geom_connect,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(connect_angled.points[0], Vec2::new(100.0, 60.0));
        assert!(connect_angled.snap_target.is_some());
        connect_angled.push_point_with_geometry(
            Vec2::new(100.0, 150.0),
            gs_no_align,
            geom_connect,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        match resolve_freeform_commit(connect_angled, &edits, gs_no_align, geom_connect, 1.0) {
            Some(LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            }) => {
                assert_eq!(remove_indices, vec![0]);
                assert_eq!(
                    merged.shape,
                    FittedShape::Polyline {
                        points: vec![
                            Vec2::new(20.0, 60.0),
                            Vec2::new(100.0, 60.0),
                            Vec2::new(100.0, 150.0),
                        ],
                    }
                );
            }
            other => panic!("expected ReplaceExisting angled Polyline merge, got {other:?}"),
        }

        // Collinear freeform open-path continuation merges into a single continuous Line.
        let mut connect_collinear = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(103.0, 60.5),
            default_style(),
            gs_no_align,
            geom_connect,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        connect_collinear.push_point_with_geometry(
            Vec2::new(180.0, 60.0),
            gs_no_align,
            geom_connect,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        match resolve_freeform_commit(connect_collinear, &edits, gs_no_align, geom_connect, 1.0) {
            Some(LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            }) => {
                assert_eq!(remove_indices, vec![0]);
                assert_eq!(
                    merged.shape,
                    FittedShape::Line {
                        p0: Vec2::new(20.0, 60.0),
                        p1: Vec2::new(180.0, 60.0),
                    }
                );
            }
            other => panic!("expected ReplaceExisting collinear Line merge, got {other:?}"),
        }

        // Alt suppresses explicit Connect Endpoints on commit.
        let alt_mods = DrawModifiers {
            alt: true,
            ..Default::default()
        };
        let mut alt_session = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(103.0, 61.0),
            default_style(),
            gs_no_align,
            geom_connect,
            alt_mods,
            &ref_verts,
            &[],
            1.0,
        );
        assert!(alt_session.snap_target.is_none());
        alt_session.push_point_with_geometry(
            Vec2::new(100.0, 150.0),
            gs_no_align,
            geom_connect,
            alt_mods,
            &ref_verts,
            &[],
            1.0,
        );
        assert!(matches!(
            resolve_freeform_commit(alt_session, &edits, gs_no_align, geom_connect, 1.0),
            Some(LineCommitAction::AddNew(_))
        ));

        // Closed freeform Polygon never merges with open lines even when Connect Endpoints is ON.
        let mut closed_session = FreeformDrawSession::begin_with_geometry(
            0,
            Vec2::new(100.0, 60.0),
            default_style(),
            gs_no_align,
            geom_connect,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        for &pt in &[
            Vec2::new(160.0, 60.0),
            Vec2::new(160.0, 120.0),
            Vec2::new(100.0, 120.0),
        ] {
            closed_session.push_point_with_geometry(
                pt,
                gs_no_align,
                geom_connect,
                DrawModifiers::default(),
                &ref_verts,
                &[],
                1.0,
            );
        }
        assert!(matches!(
            resolve_freeform_commit(closed_session, &edits, gs_no_align, geom_connect, 1.0),
            Some(LineCommitAction::AddNew(Edit::Shape(ref sh)))
                if matches!(sh.shape, FittedShape::Polygon { .. })
        ));
    }

    #[test]
    fn nearly_straight_borderless_and_highlight_freeform_do_not_commit_unrelated_opaque_stroke() {
        let gs = GuidesSettings::default();

        // 1. Borderless filled freeform (unrelated red stroke color, blue translucent fill, outline=false).
        let mut borderless = ShapeStyle::default();
        borderless.set_color(0xef4444);
        borderless.set_fill_color(Some(0x3b82f6));
        borderless.set_fill_opacity(0.45);
        borderless.set_outline(false);

        let mut straight_borderless = FreeformDrawSession::begin(
            0,
            Vec2::new(20.0, 40.0),
            borderless,
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(straight_borderless.is_borderless_or_highlight());
        for i in 1..=16 {
            straight_borderless.push_point(
                Vec2::new(20.0 + i as f32 * 6.0, 40.0 + (i % 2) as f32 * 0.2),
                gs,
                DrawModifiers::default(),
                &[],
                &[],
                1.0,
            );
        }
        assert!(
            straight_borderless.finish(1.0).is_none(),
            "nearly straight borderless freeform must not commit an opaque unrelated Polyline stroke"
        );

        // 2. Highlight mode freeform (unrelated red stroke color, yellow highlight fill).
        let mut highlight = ShapeStyle::default();
        highlight.set_color(0xef4444);
        highlight.set_fill_color(Some(0xfef08a));
        highlight.set_highlight_mode(true);

        let mut straight_hl = FreeformDrawSession::begin(
            0,
            Vec2::new(20.0, 80.0),
            highlight,
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(straight_hl.is_borderless_or_highlight());
        for i in 1..=16 {
            straight_hl.push_point(
                Vec2::new(20.0 + i as f32 * 6.0, 80.0),
                gs,
                DrawModifiers::default(),
                &[],
                &[],
                1.0,
            );
        }
        assert!(
            straight_hl.finish(1.0).is_none(),
            "nearly straight highlight freeform must not commit an opaque unrelated Polyline stroke"
        );

        // 3. Curved borderless/highlight freeform enclosing area still commits as closed Polygon.
        let mut curved_hl = FreeformDrawSession::begin(
            0,
            Vec2::new(20.0, 80.0),
            highlight,
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        for &pt in &[
            Vec2::new(90.0, 80.0),
            Vec2::new(90.0, 140.0),
            Vec2::new(20.0, 140.0),
        ] {
            curved_hl.push_point(pt, gs, DrawModifiers::default(), &[], &[], 1.0);
        }
        let committed_hl = curved_hl
            .finish(1.0)
            .expect("area-enclosing highlight freeform must commit Polygon");
        assert!(committed_hl.is_highlight_mode());
        assert!(!committed_hl.has_outline());
        assert!(matches!(committed_hl.shape, FittedShape::Polygon { .. }));
    }

    #[test]
    fn freeform_shape_continuous_sampling_closure_snap_and_style_preserve_closed_polygon() {
        let gs = GuidesSettings::default();
        let mut style = ShapeStyle::default();
        style.set_color(0x2563eb);
        style.set_width(3.0);
        style.set_opacity(0.85);
        style.set_fill_color(Some(0x93c5fd));
        style.set_fill_opacity(0.45);
        style.set_corner_radius(6.0);

        let mut session = FreeformDrawSession::begin(
            0,
            Vec2::new(100.0, 100.0),
            style,
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        // Ignore NaN / non-finite samples without corrupting state.
        session.push_point(
            Vec2::new(f32::NAN, 120.0),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert_eq!(session.points.len(), 1);

        // Draw a closed freehand loop returning within the closing snap radius of start.
        let path = [
            Vec2::new(130.0, 92.0),
            Vec2::new(168.0, 105.0),
            Vec2::new(178.0, 145.0),
            Vec2::new(152.0, 178.0),
            Vec2::new(112.0, 170.0),
            Vec2::new(92.0, 138.0),
            Vec2::new(104.0, 103.0), // within 14pt close snap ring of (100, 100)
        ];
        for &pt in &path {
            session.push_point(pt, gs, DrawModifiers::default(), &[], &[], 1.0);
        }
        assert!(
            session.closing_ring,
            "returning near start after drawing a loop must activate closing ring"
        );
        assert_eq!(session.cursor, Vec2::new(100.0, 100.0));

        let committed = session
            .finish(1.0)
            .expect("closed freeform loop must commit");
        assert_eq!(committed.page, 0);
        assert_eq!(committed.color, 0x2563eb);
        assert!((committed.width - 3.0).abs() < 1e-4);
        assert!((committed.opacity - 0.85).abs() < 1e-4);
        assert_eq!(committed.style.fill_color, Some(0x93c5fd));
        assert!((committed.style.fill_opacity - 0.45).abs() < 1e-4);
        assert!((committed.style.corner_radius - 6.0).abs() < 1e-4);
        assert!(!committed.style.highlight_mode);

        let FittedShape::Polygon { ref points } = committed.shape else {
            panic!(
                "expected closed FittedShape::Polygon, got {:?}",
                committed.shape
            );
        };
        assert!(points.len() >= 5 && points.len() <= FREEFORM_MAX_COMMITTED_POINTS);
        // No duplicate seam vertex closing back onto start.
        assert!(points.last().unwrap().dist(points[0]) >= 1.5);
        assert!(committed.shape.is_closed_shape());
        assert!(committed.shape.has_interior());
        assert!(committed.shape.supports_corner_radius());
        assert!(!committed.shape.build_closed_outline_cmds(6.0).is_empty());

        // Transforms (translate, resize, rotate, vertex edit) work seamlessly on the committed shape.
        let edit = Edit::Shape(committed.clone());
        let moved = edit.translated(15.0, -10.0);
        assert!(
            matches!(moved, Edit::Shape(ref s) if matches!(s.shape, FittedShape::Polygon { ref points } if (points[0].x - 115.0).abs() < 1e-3 && (points[0].y - 90.0).abs() < 1e-3))
        );

        let orig_box = committed.bounding_box();
        let xform = crate::document::BoxTransform {
            dx: 0.0,
            dy: 0.0,
            scale_x: 1.5,
            scale_y: 1.5,
            origin_x: orig_box.x,
            origin_y: orig_box.y,
        };
        let resized = edit.resized(xform).expect("freeform polygon must resize");
        assert!(
            matches!(resized, Edit::Shape(ref s) if (s.style.corner_radius - 9.0).abs() < 0.25)
        );

        let rotated = edit
            .rotated_around(orig_box.center(), 0.5)
            .expect("freeform polygon must rotate");
        assert!(matches!(rotated, Edit::Shape(ref s) if (s.rotation - 0.5).abs() < 1e-4));

        // PDF vector export path produces valid non-empty output with no error.
        let src_path = std::path::PathBuf::from("assets/sample.pdf");
        let sizes = crate::pdf::Pdf::open(&src_path)
            .expect("open sample.pdf")
            .sizes()
            .to_vec();
        let modified = std::fs::metadata(&src_path)
            .ok()
            .and_then(|m| m.modified().ok());
        let out_path =
            std::env::temp_dir().join(format!("veditor-freeform-test-{}.pdf", std::process::id()));
        let _ = std::fs::remove_file(&out_path);
        let snap = crate::output::Snapshot {
            path: src_path,
            sizes,
            edits: vec![edit],
            text: std::collections::HashMap::new(),
            modified,
        };
        snap.write(crate::output::Operation::Copy, &out_path)
            .expect("freeform polygon must save cleanly to PDF");
        let pdf_bytes = std::fs::read(&out_path).expect("read exported freeform PDF");
        let _ = std::fs::remove_file(&out_path);
        assert!(pdf_bytes.starts_with(b"%PDF-"));
    }

    #[test]
    fn freeform_shape_bounds_high_rate_stylus_sampling_and_supports_polyline_fallback_and_snapping()
    {
        let gs = GuidesSettings::default();
        let mut style = ShapeStyle::default();
        style.set_highlight_mode(true);
        style.set_fill_color(Some(0xfef08a));

        // 1. High-rate 10,000-sample spiral/ellipse stream stays strictly bounded in live & committed points.
        let mut hi_rate = FreeformDrawSession::begin(
            0,
            Vec2::new(260.0, 200.0),
            style,
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.5,
        );
        assert!(hi_rate.is_highlight_mode());
        let total_samples = 10_000usize;
        for i in 1..=total_samples {
            let t = (i as f32 / total_samples as f32) * TAU * 3.0;
            let r = 60.0 + 18.0 * (t * 2.5).sin();
            let pt = Vec2::new(200.0 + r * t.cos(), 200.0 + r * t.sin());
            hi_rate.push_point(pt, gs, DrawModifiers::default(), &[], &[], 1.5);
            assert!(
                hi_rate.points.len() <= FREEFORM_MAX_LIVE_POINTS,
                "live point buffer must stay bounded at sample {i} (got {})",
                hi_rate.points.len()
            );
        }
        let committed_hi = hi_rate
            .finish(1.5)
            .expect("high-rate freeform stroke commits");
        assert!(committed_hi.is_highlight_mode());
        let FittedShape::Polygon { ref points } = committed_hi.shape else {
            panic!("expected closed Polygon from high-rate loop");
        };
        assert!(points.len() >= 3);
        assert!(
            points.len() <= FREEFORM_MAX_COMMITTED_POINTS,
            "committed vertices must be bounded (got {})",
            points.len()
        );

        // 2. Degenerate straight gesture simplifies to 2 points -> existing open Polyline fallback.
        let mut straight = FreeformDrawSession::begin(
            0,
            Vec2::new(20.0, 40.0),
            ShapeStyle::default(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        for i in 1..=20 {
            straight.push_point(
                Vec2::new(20.0 + i as f32 * 5.0, 40.0),
                gs,
                DrawModifiers::default(),
                &[],
                &[],
                1.0,
            );
        }
        let straight_committed = straight
            .finish(1.0)
            .expect("straight freeform drag falls back to Polyline");
        assert!(matches!(
            straight_committed.shape,
            FittedShape::Polyline { ref points } if points.len() == 2
        ));

        // 3. Micro-click (< 2pt) returns None so stray taps commit nothing.
        let click = FreeformDrawSession::begin(
            0,
            Vec2::new(50.0, 50.0),
            ShapeStyle::default(),
            gs,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(click.finish(1.0).is_none());

        // 4. Magnetic vertex snapping anchors start & tip and honors Alt bypass + live refresh.
        let ref_verts = [Vec2::new(100.0, 100.0), Vec2::new(200.0, 100.0)];
        let mut snapped = FreeformDrawSession::begin(
            0,
            Vec2::new(103.0, 102.0),
            ShapeStyle::default(),
            gs,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(snapped.points[0], Vec2::new(100.0, 100.0));
        assert!(snapped.snap_target.is_some());
        snapped.push_point(
            Vec2::new(197.0, 102.0),
            gs,
            DrawModifiers::default(),
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(snapped.cursor, Vec2::new(200.0, 100.0));
        assert!(snapped.snap_target.is_some());
        snapped.refresh_modifiers(
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(snapped.cursor, Vec2::new(197.0, 102.0));
        assert!(snapped.snap_target.is_none());

        let bypassed = FreeformDrawSession::begin(
            0,
            Vec2::new(103.0, 102.0),
            ShapeStyle::default(),
            gs,
            DrawModifiers {
                alt: true,
                ..Default::default()
            },
            &ref_verts,
            &[],
            1.0,
        );
        assert_eq!(bypassed.points[0], Vec2::new(103.0, 102.0));
        assert!(bypassed.snap_target.is_none());

        // 5. Shift constraint leaves FreeformShape unconstrained (matching main shapes-constraint.test.ts).
        let pt = Vec2::new(83.0, 41.0);
        assert_eq!(
            constrain_shape_point(Tool::FreeformShape, Vec2::new(5.0, 5.0), pt),
            pt
        );
    }

    #[test]
    fn connect_lines_preserves_and_distinguishes_stroke_style_on_polylines() {
        use crate::ink::ShapeStrokeStyle;

        let mut dashed = ShapeStyle::default();
        dashed.set_stroke_style(ShapeStrokeStyle::Dashed);
        let mut dotted = ShapeStyle::default();
        dotted.set_stroke_style(ShapeStrokeStyle::Dotted);

        let seg_a = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(20.0, 40.0),
                p1: Vec2::new(100.0, 40.0),
            },
            dashed,
        );
        let seg_b = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(101.0, 40.0),
                p1: Vec2::new(101.0, 120.0),
            },
            dashed,
        );

        // Two matching Dashed lines merge into one Dashed open Polyline.
        match resolve_line_arrow_commit(seg_b, &[Edit::Shape(seg_a.clone())], 1.0) {
            LineCommitAction::ReplaceExisting {
                remove_indices,
                edit: Edit::Shape(merged),
            } => {
                assert_eq!(remove_indices, vec![0]);
                assert!(
                    matches!(merged.shape, FittedShape::Polyline { ref points } if points.len() == 3)
                );
                assert_eq!(merged.style.stroke_style, ShapeStrokeStyle::Dashed);
                assert!(merged.has_outline());
            }
            other => panic!("expected Dashed ReplaceExisting Polyline, got {other:?}"),
        }

        // A Dotted line touching a Dashed line snaps its endpoint but does NOT merge.
        let seg_dotted = make_shape_stroke(
            0,
            FittedShape::Line {
                p0: Vec2::new(101.0, 40.0),
                p1: Vec2::new(101.0, 120.0),
            },
            dotted,
        );
        match resolve_line_arrow_commit(seg_dotted, &[Edit::Shape(seg_a)], 1.0) {
            LineCommitAction::AddNew(Edit::Shape(snapped)) => {
                assert_eq!(snapped.style.stroke_style, ShapeStrokeStyle::Dotted);
                assert!(matches!(
                    snapped.shape,
                    FittedShape::Line { p0, .. } if p0.dist(Vec2::new(100.0, 40.0)) < 1e-3
                ));
            }
            other => panic!("expected AddNew for differing stroke_style, got {other:?}"),
        }

        // Borderless filled rectangle creation retains outline=false + stroke_style.
        let mut borderless = ShapeStyle::default();
        borderless.set_fill_color(Some(0x3b82f6));
        borderless.set_fill_opacity(0.7);
        borderless.set_outline(false);
        borderless.set_stroke_style(ShapeStrokeStyle::Dashed);
        let rect = ShapeDrag::from_endpoints(
            0,
            Tool::Rectangle,
            Vec2::new(10.0, 10.0),
            Vec2::new(110.0, 70.0),
            borderless,
        )
        .stroke()
        .expect("borderless rect");
        assert!(!rect.style.outline);
        assert!(!rect.has_outline());
        assert!(rect.has_fill());
        assert_eq!(rect.style.stroke_style, ShapeStrokeStyle::Dashed);
    }

    #[test]
    fn per_tool_rectangle_square_and_ellipse_circle_modes_constrain_independently() {
        let mut gs = GuidesSettings::default();
        let mut geom = ShapeGeometryPrefs::default();
        let style = default_style();
        let start = Vec2::new(20.0, 20.0);
        let raw_end = Vec2::new(140.0, 80.0); // dx = 120, dy = 60

        // 1. rectangleSquareMode constrains Rectangle to 1:1 square without Shift,
        //    while leaving Ellipse and Polygon drag unconstrained.
        geom.set_rectangle_square_mode(true);
        let mut rect = ShapeDrag::begin_with_geometry(
            0,
            Tool::Rectangle,
            start,
            style,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        rect.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((rect.end.x - 140.0).abs() < 1e-3);
        assert!((rect.end.y - 140.0).abs() < 1e-3);
        let rect_stroke = rect.stroke().expect("square rect stroke");
        match rect_stroke.shape {
            FittedShape::Rectangle { box_rect } => {
                assert!((box_rect.width - 120.0).abs() < 1e-3);
                assert!((box_rect.height - 120.0).abs() < 1e-3);
            }
            other => panic!("expected Rectangle, got {other:?}"),
        }

        // Alt and master guides OFF still honor rectangleSquareMode (tool mode, not a guide),
        // while suppressing visual guides.
        let alt_mods = DrawModifiers {
            alt: true,
            ..Default::default()
        };
        rect.update_with_geometry(raw_end, gs, geom, alt_mods, &[], &[], 1.0);
        assert!((rect.end.x - 140.0).abs() < 1e-3);
        assert!((rect.end.y - 140.0).abs() < 1e-3);
        assert!(rect.guides.is_empty());

        gs.enabled = false;
        rect.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((rect.end.x - 140.0).abs() < 1e-3);
        assert!((rect.end.y - 140.0).abs() < 1e-3);
        assert!(rect.guides.is_empty());
        gs.enabled = true;

        // Ellipse remains unconstrained while only rectangleSquareMode is on.
        let mut ell = ShapeDrag::begin_with_geometry(
            0,
            Tool::Ellipse,
            start,
            style,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        ell.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((ell.end.x - 140.0).abs() < 1e-3);
        assert!((ell.end.y - 80.0).abs() < 1e-3);

        // 2. ellipseCircleMode constrains Ellipse to 1:1 circle independently of Rectangle & Polygon.
        geom.set_rectangle_square_mode(false);
        geom.set_ellipse_circle_mode(true);
        ell.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((ell.end.x - 140.0).abs() < 1e-3);
        assert!((ell.end.y - 140.0).abs() < 1e-3);
        match ell.stroke().expect("circle stroke").shape {
            FittedShape::Ellipse { rx, ry, .. } => {
                assert!((rx - 60.0).abs() < 1e-3);
                assert!((ry - 60.0).abs() < 1e-3);
            }
            other => panic!("expected Ellipse, got {other:?}"),
        }

        // Rectangle is back to unconstrained free mode (Shift still constrains to square).
        rect.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((rect.end.x - 140.0).abs() < 1e-3);
        assert!((rect.end.y - 80.0).abs() < 1e-3);
        rect.refresh_modifiers_with_geometry(
            gs,
            geom,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert!((rect.end.x - 140.0).abs() < 1e-3);
        assert!((rect.end.y - 140.0).abs() < 1e-3);

        // Polygon drag is unaffected by rectangleSquareMode and ellipseCircleMode.
        geom.set_rectangle_square_mode(true);
        let mut poly_drag = ShapeDrag::begin_with_geometry(
            0,
            Tool::Polygon,
            start,
            style,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        poly_drag.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!((poly_drag.end.x - 140.0).abs() < 1e-3);
        assert!((poly_drag.end.y - 80.0).abs() < 1e-3);
    }

    #[test]
    fn per_tool_snap_angle_15_and_connect_lines_honor_master_alt_shift_ruler_and_polygon() {
        let mut gs = GuidesSettings::default();
        let mut geom = ShapeGeometryPrefs::default();
        let style = default_style();
        let start = Vec2::new(50.0, 50.0);
        // 22° from horizontal -> snaps to 15° when snapAngle15 is active.
        let deg22 = 22.0_f32.to_radians();
        let raw_end = Vec2::new(start.x + 100.0 * deg22.cos(), start.y + 100.0 * deg22.sin());
        let deg15 = 15.0_f32.to_radians();
        let expected_15 = Vec2::new(start.x + 100.0 * deg15.cos(), start.y + 100.0 * deg15.sin());

        // 1. Enabling snapAngle15 on Line only affects Line, not Arrow or Polygon.
        geom.toggle_snap_angle_15(Tool::Line, &mut gs);
        let mut line = ShapeDrag::begin_with_geometry(
            0,
            Tool::Line,
            start,
            style,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        line.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!(line.end.dist(expected_15) < 0.25);

        let mut arrow = ShapeDrag::begin_with_geometry(
            0,
            Tool::Arrow,
            start,
            style,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        arrow.update_with_geometry(raw_end, gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!(arrow.end.dist(raw_end) < 0.25);

        let mut poly = PolygonDrawSession::start(0, start, style);
        poly.update_cursor_with_geometry(
            raw_end,
            gs,
            geom,
            DrawModifiers::default(),
            &[],
            &[],
            1.0,
        );
        assert!(poly.cursor.dist(raw_end) < 0.25);

        // 2. Enabling snapAngle15 on Polygon snaps vertex-by-vertex polygon edge to 15°.
        geom.toggle_snap_angle_15(Tool::Polygon, &mut gs);
        poly.refresh_modifiers_with_geometry(gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!(poly.cursor.dist(expected_15) < 0.25);

        // 3. Alt suppresses per-tool snapAngle15; Shift forces 15° even with Alt or master OFF.
        let alt_only = DrawModifiers {
            alt: true,
            ..Default::default()
        };
        line.refresh_modifiers_with_geometry(gs, geom, alt_only, &[], &[], 1.0);
        assert!(line.end.dist(raw_end) < 0.25);
        poly.refresh_modifiers_with_geometry(gs, geom, alt_only, &[], &[], 1.0);
        assert!(poly.cursor.dist(raw_end) < 0.25);

        gs.enabled = false;
        line.refresh_modifiers_with_geometry(gs, geom, DrawModifiers::default(), &[], &[], 1.0);
        assert!(line.end.dist(raw_end) < 0.25);
        line.refresh_modifiers_with_geometry(
            gs,
            geom,
            DrawModifiers {
                shift: true,
                ..Default::default()
            },
            &[],
            &[],
            1.0,
        );
        assert!(line.end.dist(expected_15) < 0.25);
        gs.enabled = true;

        // 4. Virtual ruler takes strict priority over per-tool snapAngle15 AND Shift.
        let ruler_and_shift = DrawModifiers {
            shift: true,
            alt: false,
            ruler_snapped: true,
        };
        line.refresh_modifiers_with_geometry(gs, geom, ruler_and_shift, &[], &[], 1.0);
        assert!(line.end.dist(raw_end) < 1e-4);

        // 5. Per-tool connectLines isolates magnetic snapping and commit eligibility per tool.
        let mut gs_no_align = GuidesSettings {
            shape_alignment: false,
            default_connect_lines: false,
            ..Default::default()
        };
        let ref_vert = Vec2::new(200.0, 200.0);
        let near_vert = Vec2::new(204.0, 203.0);

        let mut connect_geom = ShapeGeometryPrefs::default();
        connect_geom.toggle_connect_lines(Tool::Line, &mut gs_no_align);
        assert!(effective_connect_lines_for_tool(
            Tool::Line,
            gs_no_align,
            connect_geom,
            DrawModifiers::default()
        ));
        assert!(!effective_connect_lines_for_tool(
            Tool::Arrow,
            gs_no_align,
            connect_geom,
            DrawModifiers::default()
        ));

        let line_mag = ShapeDrag::begin_with_geometry(
            0,
            Tool::Line,
            near_vert,
            style,
            gs_no_align,
            connect_geom,
            DrawModifiers::default(),
            &[ref_vert],
            &[],
            1.0,
        );
        assert_eq!(line_mag.start, ref_vert);
        assert!(line_mag.snap_target.is_some());

        let arrow_no_mag = ShapeDrag::begin_with_geometry(
            0,
            Tool::Arrow,
            near_vert,
            style,
            gs_no_align,
            connect_geom,
            DrawModifiers::default(),
            &[ref_vert],
            &[],
            1.0,
        );
        assert_eq!(arrow_no_mag.start, near_vert);
        assert!(arrow_no_mag.snap_target.is_none());

        // Master switch OFF and Alt both suppress per-tool connectLines.
        assert!(!effective_connect_lines_for_tool(
            Tool::Line,
            gs_no_align,
            connect_geom,
            alt_only
        ));
        gs_no_align.enabled = false;
        assert!(!effective_connect_lines_for_tool(
            Tool::Line,
            gs_no_align,
            connect_geom,
            DrawModifiers::default()
        ));
    }

    #[test]
    fn polygon_open_preview_stroke_matches_rounded_fill_fillets_and_preserves_dash_and_dark_paper()
    {
        use crate::ink::{OutlineCmd, ShapeStrokeStyle};

        let pts = vec![
            Vec2::new(20.0, 20.0),
            Vec2::new(140.0, 20.0),
            Vec2::new(140.0, 120.0),
            Vec2::new(40.0, 120.0),
        ];

        // 1. Open preview: stroke is unclosed, has matching cubic fillets at intermediate corners
        //    (p1, p2) identical to `build_rounded_polygon_outline`, and fill shares those exact fillets.
        let open_geom = build_polygon_preview_geometry(&pts, 16.0, false, false);
        assert_eq!(
            open_geom.stroke_cmds.first(),
            Some(&OutlineCmd::MoveTo(pts[0]))
        );
        assert_eq!(
            open_geom.stroke_cmds.last(),
            Some(&OutlineCmd::LineTo(pts[3]))
        );
        assert!(
            !open_geom
                .stroke_cmds
                .iter()
                .any(|c| matches!(c, OutlineCmd::Close)),
            "open polygon preview stroke must remain unclosed"
        );
        let open_cubics: Vec<_> = open_geom
            .stroke_cmds
            .iter()
            .filter_map(|c| match *c {
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => Some((ctrl_a, ctrl_b, to)),
                _ => None,
            })
            .collect();
        assert_eq!(
            open_cubics.len(),
            2,
            "4-point open preview must fillet both intermediate corners"
        );

        let closed_cmds = build_rounded_polygon_outline(&pts, 16.0);
        let closed_cubics: Vec<_> = closed_cmds
            .iter()
            .filter_map(|c| match *c {
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => Some((ctrl_a, ctrl_b, to)),
                _ => None,
            })
            .collect();
        assert_eq!(closed_cubics.len(), 4);
        // Intermediate corners i=1 and i=2 in closed contour must match open stroke fillets exactly.
        for (open_c, closed_c) in open_cubics.iter().zip(&closed_cubics[1..3]) {
            assert!(open_c.0.dist(closed_c.0) < 1e-4);
            assert!(open_c.1.dist(closed_c.1) < 1e-4);
            assert!(open_c.2.dist(closed_c.2) < 1e-4);
        }

        // Fill matches stroke commands exactly plus a closing segment.
        assert_eq!(open_geom.fill_cmds.len(), open_geom.stroke_cmds.len() + 1);
        assert_eq!(
            &open_geom.fill_cmds[..open_geom.stroke_cmds.len()],
            open_geom.stroke_cmds.as_slice()
        );
        assert_eq!(open_geom.fill_cmds.last(), Some(&OutlineCmd::Close));

        // 2. Closing ring and highlight mode both use the full closed rounded contour.
        let closing_geom = build_polygon_preview_geometry(&pts, 16.0, true, false);
        assert_eq!(closing_geom.fill_cmds, closed_cmds);
        assert_eq!(closing_geom.stroke_cmds, closed_cmds);

        let hl_geom = build_polygon_preview_geometry(&pts, 16.0, false, true);
        assert_eq!(hl_geom.fill_cmds, closed_cmds);

        // 3. Highlight mode routes to highlighter layer and adapts to dark_paper.
        let mut hl_style = ShapeStyle::default();
        hl_style.set_color(0xef4444);
        hl_style.set_fill_color(Some(0xfef08a));
        hl_style.set_fill_opacity(0.4);
        hl_style.set_corner_radius(12.0);
        hl_style.set_highlight_mode(true);
        let hl_session = PolygonDrawSession::start(0, pts[0], hl_style);
        assert!(hl_session.is_highlight_mode());
        let shape = FittedShape::Polygon {
            points: pts.clone(),
        };
        let hl_paint = hl_session.style.sanitized_paint_for_shape(&shape);
        let light_spec = resolve_shape_paint_spec(
            &shape,
            hl_session.style.color,
            hl_session.style.opacity,
            hl_paint,
            false,
        );
        let dark_spec = resolve_shape_paint_spec(
            &shape,
            hl_session.style.color,
            hl_session.style.opacity,
            hl_paint,
            true,
        );
        assert!(light_spec.on_highlighter_layer);
        assert!(dark_spec.on_highlighter_layer);
        assert!(light_spec.stroke_rgba.is_none());
        assert!(dark_spec.stroke_rgba.is_none());
        assert_ne!(
            light_spec.fill_rgba, dark_spec.fill_rgba,
            "dark_paper must adapt polygon highlighter preview RGBA"
        );

        // 4. Dashed and dotted styles are preserved on PolygonDrawSession specs.
        for stroke_style in [ShapeStrokeStyle::Dashed, ShapeStrokeStyle::Dotted] {
            let mut st = ShapeStyle::default();
            st.set_corner_radius(14.0);
            st.set_stroke_style(stroke_style);
            let sess = PolygonDrawSession::start(0, pts[0], st);
            assert!(!sess.is_highlight_mode());
            let paint = sess.style.sanitized_paint_for_shape(&shape);
            let spec = resolve_shape_paint_spec(
                &shape,
                sess.style.color,
                sess.style.opacity,
                paint,
                false,
            );
            assert_eq!(spec.stroke_style, stroke_style);
            assert!(
                spec.stroke_style
                    .gpui_dash_array(sess.style.width, 1.0)
                    .is_some(),
                "expected GPUI dash array for {stroke_style:?}"
            );
        }
    }
}
