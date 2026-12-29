//! Smart 3-mode Eraser engine (`INK-07`): `Stroke`, `Object`, and `Pixel`.
//!
//! Faithful Rust port of `src/annotations/tools/eraser.ts`, enhanced with exact
//! segment-circle intersection splitting in `Pixel` mode so both dense freehand
//! curves AND sparse / 2-point straight-line highlighters slice cleanly around
//! the eraser radius without skipping segments.

use std::f32::consts::PI;

use crate::input::{INK_MIN_WIDTH, calculate_stroke_width};

use super::Stroke;
use super::StrokeKind;
use super::geometry::{PageRect, StrokePoint, Vec2, point_to_segment_dist_sq, rotate_point};
use super::settings::{EraserMode, HighlighterTip, PenMode};
use super::shape_fit::ShapeStroke;

/// Fixed 22° slanted chisel-tip highlighter nib angle (matches `geometry.rs`).
const CHISEL_ANGLE_RAD: f32 = 22.0 * PI / 180.0;

/// Fixed -35° calligraphy nib angle (matches `geometry.rs`).
const CALLIGRAPHY_ANGLE_RAD: f32 = -35.0 * PI / 180.0;

/// Lightweight reference view over any erasable annotation on a page.
pub enum EraserTarget<'a> {
    Stroke(&'a Stroke),
    Shape(&'a ShapeStroke),
    Box {
        bbox: PageRect,
        locked: bool,
        rotation: f32,
    },
}

/// Evaluation result for a single eraser sweep batch on one page.
#[derive(Clone, Debug, Default)]
pub struct EraseEval {
    /// Indices into the input `targets` slice to remove (strictly sorted ascending).
    pub remove_indices: Vec<usize>,
    /// Replacement surviving sub-strokes created by `EraserMode::Pixel` slicing.
    pub added_strokes: Vec<Stroke>,
}

impl EraseEval {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.remove_indices.is_empty() && self.added_strokes.is_empty()
    }
}

/// Expands consecutive eraser drag points so rapid sweeps never skip thin strokes.
pub fn interpolate_sweep(raw_points: &[Vec2], radius: f32) -> Vec<Vec2> {
    if raw_points.is_empty() {
        return Vec::new();
    }
    let step_max = (radius * 0.65).max(3.0);
    let mut samples = Vec::with_capacity(raw_points.len() * 2);
    samples.push(raw_points[0]);
    for w in raw_points.windows(2) {
        let prev = w[0];
        let curr = w[1];
        let d = prev.dist(curr);
        if d > step_max {
            let steps = ((d / step_max).ceil() as usize).min(512);
            let inv = 1.0 / steps as f32;
            for s in 1..=steps {
                samples.push(prev.lerp(curr, s as f32 * inv));
            }
        } else if d > 0.25 {
            samples.push(curr);
        }
    }
    samples
}

/// Evaluates an eraser sweep batch against all annotations on a page.
///
/// Honors `Stroke`, `Object`, and `Pixel` modes, fast-sweep interpolation,
/// batch AABB rejection, rotation-aware hit testing, and locked-annotation immunity.
pub fn evaluate_eraser_batch(
    raw_points: &[Vec2],
    radius: f32,
    mode: EraserMode,
    targets: &[EraserTarget<'_>],
) -> EraseEval {
    let mut out = EraseEval::default();
    if raw_points.is_empty() || targets.is_empty() || !radius.is_finite() || radius <= 0.0 {
        return out;
    }

    let samples = interpolate_sweep(raw_points, radius);
    if samples.is_empty() {
        return out;
    }

    // Batch AABB for O(1) rejection of distant annotations.
    let mut b_min_x = f32::INFINITY;
    let mut b_min_y = f32::INFINITY;
    let mut b_max_x = f32::NEG_INFINITY;
    let mut b_max_y = f32::NEG_INFINITY;
    for &sp in &samples {
        b_min_x = b_min_x.min(sp.x);
        b_min_y = b_min_y.min(sp.y);
        b_max_x = b_max_x.max(sp.x);
        b_max_y = b_max_y.max(sp.y);
    }

    let mut local_samples: Vec<Vec2> = Vec::with_capacity(samples.len());

    for (idx, target) in targets.iter().enumerate() {
        let (bbox, stroke_pad, object_pad, locked, rotation) = match target {
            EraserTarget::Stroke(s) => (
                s.bounding_box(),
                stroke_max_half_extent(s),
                0.0,
                s.locked,
                s.rotation,
            ),
            EraserTarget::Shape(s) => (s.bounding_box(), s.width * 0.5, 0.0, s.locked, s.rotation),
            EraserTarget::Box {
                bbox,
                locked,
                rotation,
            } => (*bbox, 1.0, 1.0, *locked, *rotation),
        };
        if locked {
            continue;
        }

        let broad_pad = radius + stroke_pad;
        let rot_pad = if rotation.abs() > 1e-6 {
            bbox.width.hypot(bbox.height) * 0.5
        } else {
            0.0
        };
        let reject_pad = broad_pad + rot_pad;

        if b_max_x < bbox.x - reject_pad
            || b_min_x > bbox.x + bbox.width + reject_pad
            || b_max_y < bbox.y - reject_pad
            || b_min_y > bbox.y + bbox.height + reject_pad
        {
            continue;
        }

        let center = bbox.center();
        local_samples.clear();
        for &pt in &samples {
            let lp = if rotation.abs() > 1e-6 {
                rotate_point(pt, center, -rotation)
            } else {
                pt
            };
            if lp.x >= bbox.x - broad_pad
                && lp.x <= bbox.x + bbox.width + broad_pad
                && lp.y >= bbox.y - broad_pad
                && lp.y <= bbox.y + bbox.height + broad_pad
            {
                local_samples.push(lp);
            }
        }
        if local_samples.is_empty() {
            continue;
        }

        match mode {
            EraserMode::Object => {
                // Any unlocked annotation whose rotated bounding box is touched is deleted.
                let obj_pad = radius + object_pad;
                if local_samples.iter().any(|&lp| {
                    lp.x >= bbox.x - obj_pad
                        && lp.x <= bbox.x + bbox.width + obj_pad
                        && lp.y >= bbox.y - obj_pad
                        && lp.y <= bbox.y + bbox.height + obj_pad
                }) {
                    out.remove_indices.push(idx);
                }
            }
            EraserMode::Stroke => match target {
                EraserTarget::Stroke(s) => {
                    if stroke_hit_by_samples(s, &local_samples, radius) {
                        out.remove_indices.push(idx);
                    }
                }
                EraserTarget::Shape(s) => {
                    let shape_hit_radius = if s.has_outline() {
                        radius + s.width * 0.5
                    } else {
                        radius
                    };
                    if local_samples.iter().any(|&lp| {
                        s.shape.hits_boundary(lp, shape_hit_radius)
                            || (s.has_fill()
                                && s.shape.contains_interior(lp, s.effective_corner_radius()))
                    }) {
                        out.remove_indices.push(idx);
                    }
                }
                EraserTarget::Box { bbox, .. } => {
                    if local_samples.iter().any(|&lp| bbox.contains(lp.x, lp.y)) {
                        out.remove_indices.push(idx);
                    }
                }
            },
            EraserMode::Pixel => match target {
                EraserTarget::Stroke(s) => {
                    if s.points().len() < 2 {
                        if stroke_hit_by_samples(s, &local_samples, radius) {
                            out.remove_indices.push(idx);
                        }
                    } else if stroke_hit_by_samples(s, &local_samples, radius)
                        && let Some(runs) = slice_stroke_for_kind(s, &local_samples, radius)
                    {
                        out.remove_indices.push(idx);
                        for run in runs {
                            if run.len() >= 2 {
                                out.added_strokes.push(s.sliced_with_points(run));
                            }
                        }
                    }
                }
                EraserTarget::Shape(s) => {
                    let shape_hit_radius = if s.has_outline() {
                        radius + s.width * 0.5
                    } else {
                        radius
                    };
                    if local_samples.iter().any(|&lp| {
                        s.shape.hits_boundary(lp, shape_hit_radius)
                            || (s.has_fill()
                                && s.shape.contains_interior(lp, s.effective_corner_radius()))
                    }) {
                        out.remove_indices.push(idx);
                    }
                }
                EraserTarget::Box { bbox, .. } => {
                    if local_samples.iter().any(|&lp| bbox.contains(lp.x, lp.y)) {
                        out.remove_indices.push(idx);
                    }
                }
            },
        }
    }

    out
}

#[inline]
fn stroke_uses_pressure(s: &Stroke) -> bool {
    match s.kind {
        StrokeKind::Pen(PenMode::Pressure) => s.has_pressure(),
        StrokeKind::Pen(PenMode::Basic | PenMode::Calligraphy) => false,
        StrokeKind::Highlighter { .. } => s.has_pressure(),
    }
}

#[inline]
fn stroke_width_at(s: &Stroke, pt: StrokePoint) -> f32 {
    if stroke_uses_pressure(s) {
        calculate_stroke_width(
            s.width(),
            pt.pressure,
            s.pressure_curve(),
            true,
            s.pressure_strength(),
        )
    } else {
        s.width().max(INK_MIN_WIDTH)
    }
}

#[inline]
fn stroke_max_half_extent(s: &Stroke) -> f32 {
    let max_w = if stroke_uses_pressure(s) {
        (s.width() * s.pressure_strength().factor_range().1).max(INK_MIN_WIDTH)
    } else {
        s.width().max(INK_MIN_WIDTH)
    };
    match s.kind {
        StrokeKind::Highlighter {
            tip: HighlighterTip::Chisel,
            ..
        } => ((max_w * 0.52).max(1.0)).hypot((max_w * 0.125).max(0.9)),
        StrokeKind::Pen(PenMode::Calligraphy) => (max_w * 0.5).hypot(max_w * 0.11),
        _ => max_w * 0.5,
    }
}

#[inline]
fn chisel_axes() -> (Vec2, Vec2) {
    let major = Vec2::new(CHISEL_ANGLE_RAD.sin(), -CHISEL_ANGLE_RAD.cos());
    let minor = Vec2::new(-major.y, major.x);
    (major, minor)
}

#[inline]
fn calligraphy_axes() -> (Vec2, Vec2) {
    let (sin, cos) = CALLIGRAPHY_ANGLE_RAD.sin_cos();
    let major = Vec2::new(cos, sin);
    let minor = Vec2::new(-sin, cos);
    (major, minor)
}

#[inline]
fn chisel_half_extents(width: f32) -> (f32, f32) {
    ((width * 0.52).max(1.0), (width * 0.125).max(0.9))
}

#[inline]
fn calligraphy_half_extents(width: f32) -> (f32, f32) {
    let w = width.max(INK_MIN_WIDTH);
    (w * 0.5, w * 0.11)
}

#[inline]
fn point_hits_oriented_rect(
    delta: Vec2,
    e1: Vec2,
    h1: f32,
    e2: Vec2,
    h2: f32,
    radius: f32,
) -> bool {
    let d1 = (delta.dot(e1).abs() - h1).max(0.0);
    let d2 = (delta.dot(e2).abs() - h2).max(0.0);
    d1 * d1 + d2 * d2 <= radius * radius
}

#[inline]
fn point_hits_rectangle_tap(center: Vec2, tap: StrokePoint, half_width: f32, radius: f32) -> bool {
    let hw = half_width * 0.5;
    let dx = ((center.x - tap.x).abs() - hw).max(0.0);
    let dy = ((center.y - tap.y).abs() - half_width).max(0.0);
    dx * dx + dy * dy <= radius * radius
}

#[inline]
fn cross2(a: Vec2, b: Vec2, p: Vec2) -> f32 {
    (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
}

#[inline]
fn point_to_triangle_dist_sq(p: Vec2, a: Vec2, b: Vec2, c: Vec2) -> f32 {
    let c0 = cross2(a, b, p);
    let c1 = cross2(b, c, p);
    let c2 = cross2(c, a, p);
    if (c0 >= 0.0 && c1 >= 0.0 && c2 >= 0.0) || (c0 <= 0.0 && c1 <= 0.0 && c2 <= 0.0) {
        return 0.0;
    }
    point_to_segment_dist_sq(p, a, b)
        .min(point_to_segment_dist_sq(p, b, c))
        .min(point_to_segment_dist_sq(p, c, a))
}

/// Clips interval `[lo, hi]` by the linear inequality `a * t + b <= 0`.
#[inline]
fn clip_linear_ineq(lo: f32, hi: f32, a: f32, b: f32) -> Option<(f32, f32)> {
    if a > 1e-12 {
        let next_hi = hi.min(-b / a);
        (lo <= next_hi).then_some((lo, next_hi))
    } else if a < -1e-12 {
        let next_lo = lo.max(-b / a);
        (next_lo <= hi).then_some((next_lo, hi))
    } else if b <= 1e-7 {
        Some((lo, hi))
    } else {
        None
    }
}

/// Solves `(u0 + du * t)^2 + (v0 + dv * t)^2 <= r^2` intersected with `[0, 1]`.
#[inline]
fn quadratic_disk_interval(u0: f32, du: f32, v0: f32, dv: f32, r_sq: f32) -> Option<(f32, f32)> {
    let a = du * du + dv * dv;
    let c = u0 * u0 + v0 * v0 - r_sq;
    if a <= 1e-12 {
        return (c <= 0.0).then_some((0.0, 1.0));
    }
    let b = 2.0 * (u0 * du + v0 * dv);
    let disc = b * b - 4.0 * a * c;
    if disc < 0.0 {
        return None;
    }
    let sqrt_d = disc.sqrt();
    let inv_2a = 0.5 / a;
    let t0 = (-b - sqrt_d) * inv_2a;
    let t1 = (-b + sqrt_d) * inv_2a;
    if t1 < 0.0 || t0 > 1.0 {
        return None;
    }
    Some((t0.clamp(0.0, 1.0), t1.clamp(0.0, 1.0)))
}

#[inline]
fn merge_interval_opt(acc: &mut Option<(f32, f32)>, next: Option<(f32, f32)>) {
    if let Some((n0, n1)) = next {
        match acc {
            Some((a0, a1)) => {
                *a0 = a0.min(n0);
                *a1 = a1.max(n1);
            }
            None => *acc = Some((n0, n1)),
        }
    }
}

/// Exact parameter interval `t ∈ [0, 1]` along segment `a -> b` whose round
/// cross-section (linearly varying radius `r_a -> r_b`) intersects disk `(c, radius)`.
#[inline]
fn segment_vs_round_interval(
    a: StrokePoint,
    b: StrokePoint,
    r_a: f32,
    r_b: f32,
    c: Vec2,
    radius: f32,
) -> Option<(f32, f32)> {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let fx = a.x - c.x;
    let fy = a.y - c.y;
    let rad0 = radius + r_a;
    let rad1 = radius + r_b;
    let dr = rad1 - rad0;

    if dr.abs() <= 1e-6 {
        let r_sq = rad0 * rad0;
        let aa = dx * dx + dy * dy;
        if aa <= 1e-10 {
            return (fx * fx + fy * fy <= r_sq).then_some((0.0, 1.0));
        }
        let bb = 2.0 * (fx * dx + fy * dy);
        let cc = fx * fx + fy * fy - r_sq;
        let disc = bb * bb - 4.0 * aa * cc;
        if disc < 0.0 {
            return None;
        }
        let sqrt_d = disc.sqrt();
        let inv_2a = 0.5 / aa;
        let raw_t0 = (-bb - sqrt_d) * inv_2a;
        let raw_t1 = (-bb + sqrt_d) * inv_2a;
        if raw_t1 < 0.0 || raw_t0 > 1.0 {
            return None;
        }
        return Some((raw_t0.clamp(0.0, 1.0), raw_t1.clamp(0.0, 1.0)));
    }

    let qa = dx * dx + dy * dy - dr * dr;
    let qb = 2.0 * (fx * dx + fy * dy - rad0 * dr);
    let qc = fx * fx + fy * fy - rad0 * rad0;

    if qa > 1e-10 {
        let disc = qb * qb - 4.0 * qa * qc;
        if disc < 0.0 {
            return None;
        }
        let sqrt_d = disc.sqrt();
        let inv_2a = 0.5 / qa;
        let raw_t0 = (-qb - sqrt_d) * inv_2a;
        let raw_t1 = (-qb + sqrt_d) * inv_2a;
        if raw_t1 < 0.0 || raw_t0 > 1.0 {
            return None;
        }
        Some((raw_t0.clamp(0.0, 1.0), raw_t1.clamp(0.0, 1.0)))
    } else if qa < -1e-10 {
        // Because `rad(t) > 0` on `[0, 1]`, `||P(t) - c|| - rad(t)` is convex on `[0, 1]`,
        // so at most one outer branch of the downward parabola intersects `[0, 1]`.
        let disc = qb * qb - 4.0 * qa * qc;
        if disc <= 0.0 {
            return Some((0.0, 1.0));
        }
        let sqrt_d = disc.sqrt();
        let inv_2a = 0.5 / qa; // negative
        let r_small = (-qb + sqrt_d) * inv_2a;
        let r_large = (-qb - sqrt_d) * inv_2a;
        if r_small >= 0.0 {
            Some((0.0, r_small.min(1.0)))
        } else if r_large <= 1.0 {
            Some((r_large.max(0.0), 1.0))
        } else {
            None
        }
    } else {
        clip_linear_ineq(0.0, 1.0, qb, qc)
    }
}

#[derive(Clone, Copy)]
struct RectSegment {
    a: StrokePoint,
    u: Vec2,
    n: Vec2,
    len: f32,
    r_a: f32,
    r_b: f32,
}

/// Exact parameter interval `t ∈ [0, 1]` along non-degenerate `Rectangle`-tip
/// highlighter segment `a -> b` (flat perpendicular butt-cap ribbon, half-width
/// `r_a -> r_b`, zero longitudinal cap extension) intersecting disk `(c, radius)`.
#[inline]
fn segment_vs_rectangle_interval(seg: RectSegment, c: Vec2, radius: f32) -> Option<(f32, f32)> {
    let vx = c.x - seg.a.x;
    let vy = c.y - seg.a.y;
    let s_c = vx * seg.u.x + vy * seg.u.y;
    let y = (vx * seg.n.x + vy * seg.n.y).abs();

    // Fast longitudinal reject: butt-cap ribbon never extends past `[0, len]`.
    if s_c + radius < 0.0 || s_c - radius > seg.len {
        return None;
    }

    if (seg.r_b - seg.r_a).abs() <= 1e-6 {
        let d_perp = (y - seg.r_a).max(0.0);
        if d_perp > radius {
            return None;
        }
        let delta_s = (radius * radius - d_perp * d_perp).max(0.0).sqrt();
        let lo = s_c - delta_s;
        let hi = s_c + delta_s;
        if hi < 0.0 || lo > seg.len {
            return None;
        }
        return Some((
            (lo / seg.len).clamp(0.0, 1.0),
            (hi / seg.len).clamp(0.0, 1.0),
        ));
    }

    // Variable-width trapezoid: exact union of (inside ribbon width) and
    // (within `radius` of the slanted outer edge `(len * t, r_a + (r_b - r_a) * t)`).
    let max_r = seg.r_a.max(seg.r_b);
    if y > max_r + radius {
        return None;
    }

    let mut acc: Option<(f32, f32)> = None;

    // Piece 1: `y <= r(t)` AND `|s_c - len * t| <= radius`.
    let lo_long = ((s_c - radius) / seg.len).max(0.0);
    let hi_long = ((s_c + radius) / seg.len).min(1.0);
    if lo_long <= hi_long {
        merge_interval_opt(
            &mut acc,
            clip_linear_ineq(lo_long, hi_long, seg.r_a - seg.r_b, y - seg.r_a),
        );
    }

    // Piece 2: `(s_c - len * t)^2 + (y - (r_a + (r_b - r_a) * t))^2 <= radius^2`.
    merge_interval_opt(
        &mut acc,
        quadratic_disk_interval(
            s_c,
            -seg.len,
            y - seg.r_a,
            -(seg.r_b - seg.r_a),
            radius * radius,
        ),
    );

    acc
}

/// Exact parameter interval `t ∈ [0, 1]` along segment `a -> b` whose oriented
/// rectangular nib `(e1, h1(t), e2, h2(t))` intersects disk `(c, radius)`.
#[allow(clippy::too_many_arguments)]
fn segment_vs_oriented_nib_interval(
    a: StrokePoint,
    b: StrokePoint,
    e1: Vec2,
    e2: Vec2,
    h1_a: f32,
    h1_b: f32,
    h2_a: f32,
    h2_b: f32,
    c: Vec2,
    radius: f32,
) -> Option<(f32, f32)> {
    let v0 = Vec2::new(c.x - a.x, c.y - a.y);
    let seg = Vec2::new(b.x - a.x, b.y - a.y);
    let q1_0 = v0.dot(e1);
    let dq1 = -seg.dot(e1);
    let q2_0 = v0.dot(e2);
    let dq2 = -seg.dot(e2);
    let dh1 = h1_b - h1_a;
    let dh2 = h2_b - h2_a;

    let mut acc: Option<(f32, f32)> = None;

    // Piece 1: `|q1(t)| <= h1(t) + r` AND `|q2(t)| <= h2(t)`.
    if let Some((lo, hi)) = clip_linear_ineq(0.0, 1.0, dq1 - dh1, q1_0 - h1_a - radius)
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, -dq1 - dh1, -q1_0 - h1_a - radius))
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, dq2 - dh2, q2_0 - h2_a))
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, -dq2 - dh2, -q2_0 - h2_a))
    {
        merge_interval_opt(&mut acc, Some((lo, hi)));
    }

    // Piece 2: `|q1(t)| <= h1(t)` AND `|q2(t)| <= h2(t) + r`.
    if let Some((lo, hi)) = clip_linear_ineq(0.0, 1.0, dq1 - dh1, q1_0 - h1_a)
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, -dq1 - dh1, -q1_0 - h1_a))
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, dq2 - dh2, q2_0 - h2_a - radius))
        .and_then(|(lo, hi)| clip_linear_ineq(lo, hi, -dq2 - dh2, -q2_0 - h2_a - radius))
    {
        merge_interval_opt(&mut acc, Some((lo, hi)));
    }

    // Pieces 3..6: the four rounded-rectangle corner disks at `(±h1(t), ±h2(t))`.
    let r_sq = radius * radius;
    for &(s1, s2) in &[(-1.0_f32, -1.0_f32), (-1.0, 1.0), (1.0, -1.0), (1.0, 1.0)] {
        merge_interval_opt(
            &mut acc,
            quadratic_disk_interval(
                q1_0 - s1 * h1_a,
                dq1 - s1 * dh1,
                q2_0 - s2 * h2_a,
                dq2 - s2 * dh2,
                r_sq,
            ),
        );
    }

    acc
}

fn stroke_hit_by_samples(s: &Stroke, local_samples: &[Vec2], radius: f32) -> bool {
    let pts = s.points();
    if pts.is_empty() || local_samples.is_empty() {
        return false;
    }

    match s.kind {
        StrokeKind::Highlighter {
            tip: HighlighterTip::Rectangle,
            ..
        } => rectangle_stroke_hit_by_samples(s, pts, local_samples, radius),
        StrokeKind::Highlighter {
            tip: HighlighterTip::Chisel,
            ..
        } => {
            let (e1, e2) = chisel_axes();
            if pts.len() == 1 {
                let (h1, h2) = chisel_half_extents(stroke_width_at(s, pts[0]));
                return local_samples.iter().any(|&sp| {
                    point_hits_oriented_rect(
                        Vec2::new(sp.x - pts[0].x, sp.y - pts[0].y),
                        e1,
                        h1,
                        e2,
                        h2,
                        radius,
                    )
                });
            }
            let max_pad = stroke_max_half_extent(s) + radius;
            for seg_idx in 0..pts.len() - 1 {
                let a = pts[seg_idx];
                let b = pts[seg_idx + 1];
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                let (h1_a, h2_a) = chisel_half_extents(stroke_width_at(s, a));
                let (h1_b, h2_b) = chisel_half_extents(stroke_width_at(s, b));
                for &sp in local_samples {
                    if sp.x >= min_x
                        && sp.x <= max_x
                        && sp.y >= min_y
                        && sp.y <= max_y
                        && segment_vs_oriented_nib_interval(
                            a, b, e1, e2, h1_a, h1_b, h2_a, h2_b, sp, radius,
                        )
                        .is_some()
                    {
                        return true;
                    }
                }
            }
            false
        }
        StrokeKind::Pen(PenMode::Calligraphy) => {
            let (e1, e2) = calligraphy_axes();
            let (h1, h2) = calligraphy_half_extents(s.width());
            if pts.len() == 1 {
                return local_samples.iter().any(|&sp| {
                    point_hits_oriented_rect(
                        Vec2::new(sp.x - pts[0].x, sp.y - pts[0].y),
                        e1,
                        h1,
                        e2,
                        h2,
                        radius,
                    )
                });
            }
            let max_pad = h1.hypot(h2) + radius;
            for seg_idx in 0..pts.len() - 1 {
                let a = pts[seg_idx];
                let b = pts[seg_idx + 1];
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                for &sp in local_samples {
                    if sp.x >= min_x
                        && sp.x <= max_x
                        && sp.y >= min_y
                        && sp.y <= max_y
                        && segment_vs_oriented_nib_interval(
                            a, b, e1, e2, h1, h1, h2, h2, sp, radius,
                        )
                        .is_some()
                    {
                        return true;
                    }
                }
            }
            false
        }
        StrokeKind::Pen(PenMode::Basic | PenMode::Pressure)
        | StrokeKind::Highlighter {
            tip: HighlighterTip::Round,
            ..
        } => {
            if !stroke_uses_pressure(s) {
                let hit_radius = radius + s.width() * 0.5;
                let hit_radius_sq = hit_radius * hit_radius;
                return round_stroke_hit_by_samples(pts, local_samples, hit_radius, hit_radius_sq);
            }
            if pts.len() == 1 {
                let hit_r = radius + stroke_width_at(s, pts[0]) * 0.5;
                let hit_r_sq = hit_r * hit_r;
                return local_samples.iter().any(|&sp| {
                    let dx = sp.x - pts[0].x;
                    let dy = sp.y - pts[0].y;
                    dx * dx + dy * dy <= hit_r_sq
                });
            }
            let max_pad = stroke_max_half_extent(s) + radius;
            for seg_idx in 0..pts.len() - 1 {
                let a = pts[seg_idx];
                let b = pts[seg_idx + 1];
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                let r_a = stroke_width_at(s, a) * 0.5;
                let r_b = stroke_width_at(s, b) * 0.5;
                for &sp in local_samples {
                    if sp.x >= min_x
                        && sp.x <= max_x
                        && sp.y >= min_y
                        && sp.y <= max_y
                        && segment_vs_round_interval(a, b, r_a, r_b, sp, radius).is_some()
                    {
                        return true;
                    }
                }
            }
            false
        }
    }
}

fn rectangle_stroke_hit_by_samples(
    s: &Stroke,
    pts: &[StrokePoint],
    local_samples: &[Vec2],
    radius: f32,
) -> bool {
    let max_pad = stroke_max_half_extent(s) + radius;
    let r_sq = radius * radius;
    let mut prev_n: Option<Vec2> = None;
    let mut drew_any = false;

    for seg_idx in 0..pts.len().saturating_sub(1) {
        let a = pts[seg_idx];
        let b = pts[seg_idx + 1];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let len = dx.hypot(dy);
        if len <= 1e-5 {
            continue;
        }
        let u = Vec2::new(dx / len, dy / len);
        let n = Vec2::new(-u.y, u.x);
        let r_a = stroke_width_at(s, a) * 0.5;
        let r_b = stroke_width_at(s, b) * 0.5;

        // Check bevel join triangle at vertex `a` between consecutive non-degenerate segments.
        if let Some(pn) = prev_n {
            let turn = pn.x * n.y - pn.y * n.x;
            if turn.abs() > 1e-6 {
                let va = Vec2::new(a.x, a.y);
                let (vb, vc) = if turn > 0.0 {
                    (
                        Vec2::new(a.x - pn.x * r_a, a.y - pn.y * r_a),
                        Vec2::new(a.x - n.x * r_a, a.y - n.y * r_a),
                    )
                } else {
                    (
                        Vec2::new(a.x + n.x * r_a, a.y + n.y * r_a),
                        Vec2::new(a.x + pn.x * r_a, a.y + pn.y * r_a),
                    )
                };
                for &sp in local_samples {
                    if (sp.x - a.x).abs() <= r_a + radius
                        && (sp.y - a.y).abs() <= r_a + radius
                        && point_to_triangle_dist_sq(sp, va, vb, vc) <= r_sq
                    {
                        return true;
                    }
                }
            }
        }

        let rect_seg = RectSegment {
            a,
            u,
            n,
            len,
            r_a,
            r_b,
        };
        let min_x = a.x.min(b.x) - max_pad;
        let max_x = a.x.max(b.x) + max_pad;
        let min_y = a.y.min(b.y) - max_pad;
        let max_y = a.y.max(b.y) + max_pad;
        for &sp in local_samples {
            if sp.x >= min_x
                && sp.x <= max_x
                && sp.y >= min_y
                && sp.y <= max_y
                && segment_vs_rectangle_interval(rect_seg, sp, radius).is_some()
            {
                return true;
            }
        }

        prev_n = Some(n);
        drew_any = true;
    }

    if !drew_any && let Some(&first) = pts.first() {
        let half_w = stroke_width_at(s, first) * 0.5;
        return local_samples
            .iter()
            .any(|&sp| point_hits_rectangle_tap(sp, first, half_w, radius));
    }

    false
}

fn round_stroke_hit_by_samples(
    pts: &[StrokePoint],
    local_samples: &[Vec2],
    hit_radius: f32,
    hit_radius_sq: f32,
) -> bool {
    if pts.is_empty() {
        return false;
    }
    for &sp in local_samples {
        for (i, pt) in pts.iter().enumerate() {
            let dx = sp.x - pt.x;
            let dy = sp.y - pt.y;
            if dx * dx + dy * dy <= hit_radius_sq {
                return true;
            }
            if i > 0 {
                let p0 = pts[i - 1];
                let min_x = p0.x.min(pt.x) - hit_radius;
                let max_x = p0.x.max(pt.x) + hit_radius;
                let min_y = p0.y.min(pt.y) - hit_radius;
                let max_y = p0.y.max(pt.y) + hit_radius;
                if sp.x >= min_x
                    && sp.x <= max_x
                    && sp.y >= min_y
                    && sp.y <= max_y
                    && point_to_segment_dist_sq(sp, Vec2::new(p0.x, p0.y), Vec2::new(pt.x, pt.y))
                        <= hit_radius_sq
                {
                    return true;
                }
            }
        }
    }
    false
}

/// Geometrically slices `s` according to its true rendered nib/cap geometry
/// (`Round`, `Rectangle`, `Chisel`, `Calligraphy`, and optional pressure).
///
/// Returns `None` if no non-zero portion of the stroke was erased (e.g., an
/// exact-tangent zero-width graze), or `Some(runs)` containing the surviving
/// point runs (possibly empty when the entire stroke is erased).
fn slice_stroke_for_kind(
    s: &Stroke,
    centers: &[Vec2],
    radius: f32,
) -> Option<Vec<Vec<StrokePoint>>> {
    let pts = s.points();
    if pts.len() < 2 || centers.is_empty() {
        return None;
    }

    // Fast path for uniform round-capped strokes: preserves exact behavior & speed.
    if matches!(
        s.kind,
        StrokeKind::Pen(PenMode::Basic | PenMode::Pressure)
            | StrokeKind::Highlighter {
                tip: HighlighterTip::Round,
                ..
            }
    ) && !stroke_uses_pressure(s)
    {
        let hit_radius = radius + s.width() * 0.5;
        return slice_stroke_with_intervals(pts, |a, b, seg_len, erased| {
            collect_round_intervals(a, b, seg_len, centers, hit_radius, erased);
        });
    }

    match s.kind {
        StrokeKind::Highlighter {
            tip: HighlighterTip::Rectangle,
            ..
        } => {
            // Check whether all segments are degenerate (single tap).
            let has_non_degenerate = pts
                .windows(2)
                .any(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y) > 1e-5);
            if !has_non_degenerate {
                let half_w = stroke_width_at(s, pts[0]) * 0.5;
                let hit = centers
                    .iter()
                    .any(|&c| point_hits_rectangle_tap(c, pts[0], half_w, radius));
                return hit.then(Vec::new);
            }
            let max_pad = stroke_max_half_extent(s) + radius;
            slice_stroke_with_intervals(pts, |a, b, seg_len, erased| {
                if seg_len <= 1e-5 {
                    return;
                }
                let u = Vec2::new((b.x - a.x) / seg_len, (b.y - a.y) / seg_len);
                let n = Vec2::new(-u.y, u.x);
                let r_a = stroke_width_at(s, a) * 0.5;
                let r_b = stroke_width_at(s, b) * 0.5;
                let rect_seg = RectSegment {
                    a,
                    u,
                    n,
                    len: seg_len,
                    r_a,
                    r_b,
                };
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                for &c in centers {
                    if c.x < min_x || c.x > max_x || c.y < min_y || c.y > max_y {
                        continue;
                    }
                    if let Some(iv) = segment_vs_rectangle_interval(rect_seg, c, radius) {
                        erased.push(iv);
                    }
                }
            })
        }
        StrokeKind::Highlighter {
            tip: HighlighterTip::Chisel,
            ..
        } => {
            let (e1, e2) = chisel_axes();
            let max_pad = stroke_max_half_extent(s) + radius;
            slice_stroke_with_intervals(pts, |a, b, _seg_len, erased| {
                let (h1_a, h2_a) = chisel_half_extents(stroke_width_at(s, a));
                let (h1_b, h2_b) = chisel_half_extents(stroke_width_at(s, b));
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                for &c in centers {
                    if c.x < min_x || c.x > max_x || c.y < min_y || c.y > max_y {
                        continue;
                    }
                    if let Some(iv) = segment_vs_oriented_nib_interval(
                        a, b, e1, e2, h1_a, h1_b, h2_a, h2_b, c, radius,
                    ) {
                        erased.push(iv);
                    }
                }
            })
        }
        StrokeKind::Pen(PenMode::Calligraphy) => {
            let (e1, e2) = calligraphy_axes();
            let (h1, h2) = calligraphy_half_extents(s.width());
            let max_pad = h1.hypot(h2) + radius;
            slice_stroke_with_intervals(pts, |a, b, _seg_len, erased| {
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                for &c in centers {
                    if c.x < min_x || c.x > max_x || c.y < min_y || c.y > max_y {
                        continue;
                    }
                    if let Some(iv) =
                        segment_vs_oriented_nib_interval(a, b, e1, e2, h1, h1, h2, h2, c, radius)
                    {
                        erased.push(iv);
                    }
                }
            })
        }
        StrokeKind::Pen(PenMode::Basic | PenMode::Pressure)
        | StrokeKind::Highlighter {
            tip: HighlighterTip::Round,
            ..
        } => {
            // Variable-pressure round-capped strokes.
            let max_pad = stroke_max_half_extent(s) + radius;
            slice_stroke_with_intervals(pts, |a, b, _seg_len, erased| {
                let r_a = stroke_width_at(s, a) * 0.5;
                let r_b = stroke_width_at(s, b) * 0.5;
                let min_x = a.x.min(b.x) - max_pad;
                let max_x = a.x.max(b.x) + max_pad;
                let min_y = a.y.min(b.y) - max_pad;
                let max_y = a.y.max(b.y) + max_pad;
                for &c in centers {
                    if c.x < min_x || c.x > max_x || c.y < min_y || c.y > max_y {
                        continue;
                    }
                    if let Some(iv) = segment_vs_round_interval(a, b, r_a, r_b, c, radius) {
                        erased.push(iv);
                    }
                }
            })
        }
    }
}

#[inline]
fn collect_round_intervals(
    a: StrokePoint,
    b: StrokePoint,
    seg_len: f32,
    centers: &[Vec2],
    radius: f32,
    erased: &mut Vec<(f32, f32)>,
) {
    let r_sq = radius * radius;
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let aa = seg_len * seg_len;
    let min_x = a.x.min(b.x) - radius;
    let max_x = a.x.max(b.x) + radius;
    let min_y = a.y.min(b.y) - radius;
    let max_y = a.y.max(b.y) + radius;

    for &c in centers {
        if c.x < min_x || c.x > max_x || c.y < min_y || c.y > max_y {
            continue;
        }
        if aa <= 1e-10 {
            let ex = a.x - c.x;
            let ey = a.y - c.y;
            if ex * ex + ey * ey <= r_sq {
                erased.push((0.0, 1.0));
            }
            continue;
        }
        let fx = a.x - c.x;
        let fy = a.y - c.y;
        let bb = 2.0 * (fx * dx + fy * dy);
        let cc = fx * fx + fy * fy - r_sq;
        let disc = bb * bb - 4.0 * aa * cc;
        if disc < 0.0 {
            continue;
        }
        let sqrt_d = disc.sqrt();
        let inv_2a = 0.5 / aa;
        let raw_t0 = (-bb - sqrt_d) * inv_2a;
        let raw_t1 = (-bb + sqrt_d) * inv_2a;
        if raw_t1 < 0.0 || raw_t0 > 1.0 {
            continue;
        }
        let t0 = raw_t0.clamp(0.0, 1.0);
        let t1 = raw_t1.clamp(0.0, 1.0);
        if t1 > t0
            || (t0 == 0.0 && cc <= 0.0)
            || (t1 == 1.0 && (b.x - c.x).hypot(b.y - c.y) <= radius)
        {
            erased.push((t0, t1));
        }
    }
}

fn slice_stroke_with_intervals<F>(
    pts: &[StrokePoint],
    mut collect_erased: F,
) -> Option<Vec<Vec<StrokePoint>>>
where
    F: FnMut(StrokePoint, StrokePoint, f32, &mut Vec<(f32, f32)>),
{
    if pts.len() < 2 {
        return None;
    }

    let mut runs: Vec<Vec<StrokePoint>> = Vec::new();
    let mut current: Vec<StrokePoint> = Vec::new();
    let mut erased: Vec<(f32, f32)> = Vec::new();
    let mut merged: Vec<(f32, f32)> = Vec::new();
    let mut any_erased = false;

    for seg_idx in 0..pts.len() - 1 {
        let a = pts[seg_idx];
        let b = pts[seg_idx + 1];
        let seg_len = (b.x - a.x).hypot(b.y - a.y);

        erased.clear();
        collect_erased(a, b, seg_len, &mut erased);

        if erased.is_empty() {
            push_point_dedup(&mut current, a);
            push_point_dedup(&mut current, b);
            continue;
        }

        // Merge overlapping erased intervals.
        erased.sort_by(|u, v| u.0.total_cmp(&v.0));
        merged.clear();
        for &iv in &erased {
            if let Some(last) = merged.last_mut()
                && iv.0 <= last.1 + 1e-5
            {
                last.1 = last.1.max(iv.1);
                continue;
            }
            merged.push(iv);
        }

        // Complement of `merged` within [0, 1] gives surviving sub-intervals.
        let mut cursor = 0.0_f32;
        for &(e0, e1) in &merged {
            let interval_erased = (e1 - e0) * seg_len > 1e-4 || (seg_len <= 1e-5 && e1 > e0 + 1e-5);
            if interval_erased {
                any_erased = true;
            }
            if e0 > cursor + 1e-4 {
                let s0 = lerp_stroke_point(a, b, cursor);
                let s1 = lerp_stroke_point(a, b, e0);
                push_point_dedup(&mut current, s0);
                push_point_dedup(&mut current, s1);
            }
            if !current.is_empty() && interval_erased {
                if current.len() >= 2 {
                    runs.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
            }
            cursor = cursor.max(e1);
        }

        if cursor < 1.0 - 1e-4 {
            let s0 = lerp_stroke_point(a, b, cursor);
            push_point_dedup(&mut current, s0);
            push_point_dedup(&mut current, b);
        } else if !current.is_empty() {
            if current.len() >= 2 {
                runs.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }

    if !any_erased {
        return None;
    }

    if current.len() >= 2 {
        runs.push(current);
    }
    Some(runs)
}

/// Geometrically slices `pts` around all eraser circles `(center, radius)` into
/// independent surviving point runs (`INK-07`).
///
/// Computes exact segment-circle intersection intervals `(t_enter, t_exit)` on
/// every polyline segment so even sparse 2-point straight-line highlighters or
/// fast strokes split cleanly at the exact circle boundary.
pub fn slice_stroke_points(
    pts: &[StrokePoint],
    centers: &[Vec2],
    radius: f32,
) -> Vec<Vec<StrokePoint>> {
    if pts.len() < 2 || centers.is_empty() {
        return Vec::new();
    }
    slice_stroke_with_intervals(pts, |a, b, seg_len, erased| {
        collect_round_intervals(a, b, seg_len, centers, radius, erased);
    })
    .unwrap_or_else(|| vec![pts.to_vec()])
}

#[inline]
fn lerp_stroke_point(a: StrokePoint, b: StrokePoint, t: f32) -> StrokePoint {
    StrokePoint {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        pressure: a.pressure + (b.pressure - a.pressure) * t,
        tilt_x: a.tilt_x.zip(b.tilt_x).map(|(u, v)| u + (v - u) * t),
        tilt_y: a.tilt_y.zip(b.tilt_y).map(|(u, v)| u + (v - u) * t),
        time_ms: a.time_ms + (b.time_ms - a.time_ms) * f64::from(t),
    }
}

#[inline]
fn push_point_dedup(run: &mut Vec<StrokePoint>, pt: StrokePoint) {
    if let Some(last) = run.last()
        && (pt.x - last.x).hypot(pt.y - last.y) < 1e-3
    {
        return;
    }
    run.push(pt);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::{HighlighterBlendMode, HighlighterTip, PenMode, SmoothingPreset, StrokeKind};
    use crate::input::{PressureCurve, PressureStrength};

    fn make_line_stroke(x0: f32, x1: f32, y: f32, steps: usize) -> Stroke {
        let pts = (0..=steps)
            .map(|i| {
                let t = i as f32 / steps as f32;
                StrokePoint::new(x0 + (x1 - x0) * t, y, 0.5)
            })
            .collect();
        Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            3.0,
            0x000000,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            pts,
        )
    }

    #[test]
    fn pixel_eraser_slices_both_dense_strokes_and_two_point_straight_highlighters() {
        // Dense pen stroke from x=0..100 at y=50, erase at center (50, 50) r=10.
        let pen = make_line_stroke(0.0, 100.0, 50.0, 50);
        let res = evaluate_eraser_batch(
            &[Vec2::new(50.0, 50.0)],
            10.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&pen)],
        );
        assert_eq!(res.remove_indices, vec![0]);
        assert_eq!(res.added_strokes.len(), 2);
        assert!(res.added_strokes[0].points().last().unwrap().x < 40.0);
        assert!(res.added_strokes[1].points().first().unwrap().x > 60.0);

        // 2-point straight-line highlighter from x=0..200 at y=80, erase at (100, 80) r=12.
        let hl = Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Round,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            20.0,
            0xfef08a,
            0.35,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(0.0, 80.0, 0.5),
                StrokePoint::new(200.0, 80.0, 0.5),
            ],
        );
        let res_hl = evaluate_eraser_batch(
            &[Vec2::new(100.0, 80.0)],
            12.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&hl)],
        );
        assert_eq!(res_hl.remove_indices, vec![0]);
        assert_eq!(
            res_hl.added_strokes.len(),
            2,
            "2-point straight highlighter must slice into 2 clean sub-strokes"
        );
        assert!(res_hl.added_strokes[0].is_highlighter());
        assert!(res_hl.added_strokes[1].is_highlighter());
    }

    #[test]
    fn fast_sweep_interpolation_hits_thin_vertical_stroke_and_respects_lock() {
        let mut locked_stroke = make_line_stroke(50.0, 50.0, 20.0, 2);
        locked_stroke.locked = true;

        // Vertical stroke at x=100, y=0..100.
        let vert = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            2.0,
            0x000000,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(100.0, 0.0, 0.5),
                StrokePoint::new(100.0, 100.0, 0.5),
            ],
        );

        // Single huge fast jump from x=0 to x=200 at y=50 crosses x=100.
        let res = evaluate_eraser_batch(
            &[Vec2::new(0.0, 50.0), Vec2::new(200.0, 50.0)],
            8.0,
            EraserMode::Stroke,
            &[
                EraserTarget::Stroke(&locked_stroke),
                EraserTarget::Stroke(&vert),
            ],
        );
        assert_eq!(res.remove_indices, vec![1]);
    }

    #[test]
    fn object_and_rotation_aware_erasing_work_cleanly() {
        // Horizontal box centered at (100, 100), width=80, height=10, rotated 90 deg -> vertical!
        let bbox = PageRect {
            x: 60.0,
            y: 95.0,
            width: 80.0,
            height: 10.0,
        };
        let target = EraserTarget::Box {
            bbox,
            locked: false,
            rotation: std::f32::consts::FRAC_PI_2,
        };
        // Point (100, 65) is OUTSIDE the unrotated horizontal box, but INSIDE the 90°-rotated vertical box!
        let hit = evaluate_eraser_batch(
            &[Vec2::new(100.0, 65.0)],
            4.0,
            EraserMode::Object,
            &[target],
        );
        assert_eq!(hit.remove_indices, vec![0]);

        // Point (65, 100) is INSIDE the unrotated box, but OUTSIDE the 90°-rotated vertical box!
        let miss = evaluate_eraser_batch(
            &[Vec2::new(65.0, 100.0)],
            4.0,
            EraserMode::Object,
            &[EraserTarget::Box {
                bbox,
                locked: false,
                rotation: std::f32::consts::FRAC_PI_2,
            }],
        );
        assert!(miss.remove_indices.is_empty());
    }

    #[test]
    fn rectangle_highlighter_pixel_gap_and_off_center_geometry_are_exact() {
        let rect_hl = Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Rectangle,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            30.0,
            0xfef08a,
            0.35,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(0.0, 50.0, 0.5),
                StrokePoint::new(200.0, 50.0, 0.5),
            ],
        );

        // 1. Center hit with 10pt diameter (r=5) -> exact 10pt gap (95..105), NOT 40pt!
        let center = evaluate_eraser_batch(
            &[Vec2::new(100.0, 50.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&rect_hl)],
        );
        assert_eq!(center.remove_indices, vec![0]);
        assert_eq!(center.added_strokes.len(), 2);
        let left_end = center.added_strokes[0].points().last().unwrap().x;
        let right_start = center.added_strokes[1].points().first().unwrap().x;
        assert!((left_end - 95.0).abs() < 1e-3, "left_end={left_end}");
        assert!(
            (right_start - 105.0).abs() < 1e-3,
            "right_start={right_start}"
        );

        // 2. Perpendicular sweep across ribbon -> exact 10pt gap.
        let perp = evaluate_eraser_batch(
            &[Vec2::new(100.0, 10.0), Vec2::new(100.0, 90.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&rect_hl)],
        );
        assert_eq!(perp.added_strokes.len(), 2);
        let perp_gap = perp.added_strokes[1].points().first().unwrap().x
            - perp.added_strokes[0].points().last().unwrap().x;
        assert!((perp_gap - 10.0).abs() < 1e-2, "perp_gap={perp_gap}");

        // 3. Off-center grazing 3pt outside ribbon edge (y=68 vs edge 65, r=5) -> 8pt chord.
        let graze = evaluate_eraser_batch(
            &[Vec2::new(100.0, 68.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&rect_hl)],
        );
        assert_eq!(graze.added_strokes.len(), 2);
        let graze_gap = graze.added_strokes[1].points().first().unwrap().x
            - graze.added_strokes[0].points().last().unwrap().x;
        assert!((graze_gap - 8.0).abs() < 1e-2, "graze_gap={graze_gap}");

        // 4. Off-center miss (y=71 vs edge 65, r=5) and flat-end miss (x=-10, y=50, r=5).
        for pt in [
            Vec2::new(100.0, 71.0),
            Vec2::new(-10.0, 50.0),
            Vec2::new(-4.0, 69.0),
        ] {
            assert!(
                evaluate_eraser_batch(
                    &[pt],
                    5.0,
                    EraserMode::Pixel,
                    &[EraserTarget::Stroke(&rect_hl)]
                )
                .is_empty(),
                "expected Pixel miss at {pt:?}"
            );
            assert!(
                evaluate_eraser_batch(
                    &[pt],
                    5.0,
                    EraserMode::Stroke,
                    &[EraserTarget::Stroke(&rect_hl)]
                )
                .is_empty(),
                "expected Stroke miss at {pt:?}"
            );
        }

        // 5. Flat-end trim: x=-3, y=50, r=5 overlaps [0, 2] -> surviving [2, 200].
        let trim = evaluate_eraser_batch(
            &[Vec2::new(-3.0, 50.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&rect_hl)],
        );
        assert_eq!(trim.added_strokes.len(), 1);
        assert!((trim.added_strokes[0].points().first().unwrap().x - 2.0).abs() < 1e-2);
    }
}
