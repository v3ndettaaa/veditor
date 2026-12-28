//! Analytical vector geometry for freehand pen, calligraphy, and highlighter strokes.
//!
//! Emits positively-wound (CW in Y-down page coordinates) closed vector contours
//! (`OutlineCmd`) that map directly into a single GPUI [`gpui::PathBuilder`]
//! filled with [`gpui::FillRule::NonZero`].
//!
//! Key guarantees (`INK-01`, `INK-02`, `INK-06`):
//! - **Exact Two-Circle Bitangent Capsules** along a C1-continuous midpoint
//!   quadratic B-spline (for both position and radius) in `PenMode::Pressure`
//!   and variable-pressure `Round` highlighters: zero width beading, zero
//!   self-intersection pinholes at 25%–800%+ zoom, zero overlap darkening on
//!   translucent strokes.
//! - **O(1) incremental live accumulation** in page coordinates: settled spans
//!   are emitted once and never recomputed, with a single provisional half-span
//!   extending to the live nib tip so pen lift causes 0 px geometry shift.
//! - **Flat 35° Calligraphy Nib** (`trace_calligraphy_nib`): uniformly wound
//!   convex hexagonal hulls matching `src/annotations/calligraphy.ts`.
//! - **Highlighter Tips (`Round`, `Chisel`, `Rectangle`)**: 22° slanted chisel
//!   Minkowski convex hulls (with 2-pass endpoint-pinned Chaikin smoothing),
//!   flat perpendicular rectangle ribbons with same-winding bevels, and smooth
//!   round-capped spines matching `src/annotations/ink-engine.ts`.

use std::f32::consts::{FRAC_PI_2, PI, TAU};

use gpui::{FillOptions, FillRule, Path, PathBuilder, PathStyle, Pixels, Point, point, px};

use crate::input::{
    INK_MIN_DOT_WIDTH, INK_MIN_WIDTH, PressureCurve, PressureStrength, calculate_stroke_width,
};

use super::settings::{HighlighterTip, PenMode};

/// Cubic Bézier control-point constant for a 90° circular arc: `4/3 * (sqrt(2) - 1)`.
const KAPPA: f32 = 0.552_284_8;

/// Fixed 22° slanted chisel-tip highlighter nib angle (`src/annotations/ink-engine.ts`).
const CHISEL_ANGLE_RAD: f32 = 22.0 * PI / 180.0;

/// Fixed -35° calligraphy nib angle (`src/annotations/calligraphy.ts`).
const CALLIGRAPHY_ANGLE_RAD: f32 = -35.0 * PI / 180.0;

/// A single page-space sample along a stroke.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StrokePoint {
    pub x: f32,
    pub y: f32,
    /// Normalized pressure in `[0.0, 1.0]`.
    pub pressure: f32,
    /// Optional stylus X tilt in degrees (`[-90.0, 90.0]`).
    pub tilt_x: Option<f32>,
    /// Optional stylus Y tilt in degrees (`[-90.0, 90.0]`).
    pub tilt_y: Option<f32>,
    /// Monotonic timestamp in milliseconds.
    pub time_ms: f64,
}

impl StrokePoint {
    #[inline]
    pub const fn new(x: f32, y: f32, pressure: f32) -> Self {
        Self {
            x,
            y,
            pressure,
            tilt_x: None,
            tilt_y: None,
            time_ms: 0.0,
        }
    }
}

/// 2D point/vector helper in page or screen coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Vec2 {
    pub x: f32,
    pub y: f32,
}

impl Vec2 {
    #[inline]
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }

    #[inline]
    #[allow(clippy::should_implement_trait)]
    pub fn add(self, other: Self) -> Self {
        Self::new(self.x + other.x, self.y + other.y)
    }

    #[inline]
    #[allow(clippy::should_implement_trait)]
    pub fn sub(self, other: Self) -> Self {
        Self::new(self.x - other.x, self.y - other.y)
    }

    #[inline]
    pub fn scale(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s)
    }

    #[inline]
    pub fn dot(self, other: Self) -> f32 {
        self.x * other.x + self.y * other.y
    }

    #[inline]
    pub fn len(self) -> f32 {
        self.x.hypot(self.y)
    }

    #[inline]
    pub fn len_sq(self) -> f32 {
        self.x * self.x + self.y * self.y
    }

    #[inline]
    pub fn dist(self, other: Self) -> f32 {
        (self.x - other.x).hypot(self.y - other.y)
    }

    #[inline]
    pub fn lerp(self, other: Self, t: f32) -> Self {
        Self::new(
            self.x + (other.x - self.x) * t,
            self.y + (other.y - self.y) * t,
        )
    }
}

/// Axis-aligned bounding box in page coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PageRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl PageRect {
    #[inline]
    pub fn from_points(points: &[StrokePoint], pad: f32) -> Self {
        if points.is_empty() {
            return Self::default();
        }
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for p in points {
            if p.x.is_finite() && p.y.is_finite() {
                min_x = min_x.min(p.x);
                min_y = min_y.min(p.y);
                max_x = max_x.max(p.x);
                max_y = max_y.max(p.y);
            }
        }
        if !min_x.is_finite() {
            return Self::default();
        }
        let p = pad.max(0.0);
        Self {
            x: min_x - p,
            y: min_y - p,
            width: (max_x - min_x) + p * 2.0,
            height: (max_y - min_y) + p * 2.0,
        }
    }

    #[inline]
    pub fn center(self) -> Vec2 {
        Vec2::new(self.x + self.width * 0.5, self.y + self.height * 0.5)
    }

    #[inline]
    pub fn contains(self, x: f32, y: f32) -> bool {
        x >= self.x && x <= self.x + self.width && y >= self.y && y <= self.y + self.height
    }

    #[inline]
    pub fn from_minmax(min_x: f32, min_y: f32, max_x: f32, max_y: f32) -> Self {
        Self {
            x: min_x,
            y: min_y,
            width: (max_x - min_x).max(0.0),
            height: (max_y - min_y).max(0.0),
        }
    }

    #[inline]
    pub fn intersects(self, other: Self) -> bool {
        self.x <= other.x + other.width
            && self.x + self.width >= other.x
            && self.y <= other.y + other.height
            && self.y + self.height >= other.y
    }

    #[inline]
    pub fn union(self, other: Self) -> Self {
        if self.width <= 0.0 && self.height <= 0.0 && self.x == 0.0 && self.y == 0.0 {
            return other;
        }
        let min_x = self.x.min(other.x);
        let min_y = self.y.min(other.y);
        let max_x = (self.x + self.width).max(other.x + other.width);
        let max_y = (self.y + self.height).max(other.y + other.height);
        Self::from_minmax(min_x, min_y, max_x, max_y)
    }
}

/// Analytical convex page-space primitive used by the incremental tiled AA
/// rasterizer (1:1 geometrically identical to the emitted [`OutlineCmd`]s).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RenderPrim {
    Circle {
        cx: f32,
        cy: f32,
        r: f32,
    },
    Capsule {
        x0: f32,
        y0: f32,
        r0: f32,
        x1: f32,
        y1: f32,
        r1: f32,
    },
    ConvexPoly {
        pts: [Vec2; 8],
        len: u8,
    },
}

impl RenderPrim {
    /// Tight axis-aligned bounding box in page coordinates.
    #[inline]
    pub fn bbox(self) -> PageRect {
        match self {
            Self::Circle { cx, cy, r } => {
                let rr = r.max(INK_MIN_WIDTH * 0.5);
                PageRect {
                    x: cx - rr,
                    y: cy - rr,
                    width: rr * 2.0,
                    height: rr * 2.0,
                }
            }
            Self::Capsule {
                x0,
                y0,
                r0,
                x1,
                y1,
                r1,
            } => {
                let rad0 = r0.max(INK_MIN_WIDTH * 0.5);
                let rad1 = r1.max(INK_MIN_WIDTH * 0.5);
                let min_x = (x0 - rad0).min(x1 - rad1);
                let min_y = (y0 - rad0).min(y1 - rad1);
                let max_x = (x0 + rad0).max(x1 + rad1);
                let max_y = (y0 + rad0).max(y1 + rad1);
                PageRect::from_minmax(min_x, min_y, max_x, max_y)
            }
            Self::ConvexPoly { pts, len } => {
                let n = (len as usize).min(8);
                if n == 0 {
                    return PageRect::default();
                }
                let mut min_x = pts[0].x;
                let mut min_y = pts[0].y;
                let mut max_x = pts[0].x;
                let mut max_y = pts[0].y;
                for &p in &pts[1..n] {
                    min_x = min_x.min(p.x);
                    min_y = min_y.min(p.y);
                    max_x = max_x.max(p.x);
                    max_y = max_y.max(p.y);
                }
                PageRect::from_minmax(min_x, min_y, max_x, max_y)
            }
        }
    }
}

/// Spatial bounding chunk grouping up to 32 consecutive [`RenderPrim`]s for
/// fast viewport/tile culling on long committed strokes at high zoom.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PrimChunk {
    pub bbox: PageRect,
    pub start: u32,
    pub end: u32,
}

/// Immutable analytical primitives and spatial acceleration chunks for a
/// committed stroke.
#[derive(Clone, Debug, Default)]
pub struct StrokePrimitives {
    pub prims: Vec<RenderPrim>,
    pub chunks: Vec<PrimChunk>,
}

impl StrokePrimitives {
    pub const CHUNK_SIZE: usize = 32;

    pub fn from_prims(prims: Vec<RenderPrim>) -> Self {
        let mut chunks = Vec::with_capacity(prims.len().div_ceil(Self::CHUNK_SIZE));
        let mut i = 0usize;
        while i < prims.len() {
            let end = (i + Self::CHUNK_SIZE).min(prims.len());
            let mut min_x = f32::INFINITY;
            let mut min_y = f32::INFINITY;
            let mut max_x = f32::NEG_INFINITY;
            let mut max_y = f32::NEG_INFINITY;
            for &prim in &prims[i..end] {
                let b = prim.bbox();
                min_x = min_x.min(b.x);
                min_y = min_y.min(b.y);
                max_x = max_x.max(b.x + b.width);
                max_y = max_y.max(b.y + b.height);
            }
            if min_x.is_finite() {
                chunks.push(PrimChunk {
                    bbox: PageRect::from_minmax(min_x, min_y, max_x, max_y),
                    start: i as u32,
                    end: end as u32,
                });
            }
            i = end;
        }
        Self { prims, chunks }
    }
}

/// Low-level vector command emitted in **page space** (transformed linearly by
/// `origin + p * zoom` at GPUI paint time).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OutlineCmd {
    MoveTo(Vec2),
    LineTo(Vec2),
    CubicTo {
        ctrl_a: Vec2,
        ctrl_b: Vec2,
        to: Vec2,
    },
    Close,
}

/// Rotates `pt` around `center` by `angle_rad` (positive = CW in Y-down coords).
#[inline]
pub fn rotate_point(pt: Vec2, center: Vec2, angle_rad: f32) -> Vec2 {
    if angle_rad.abs() < 1e-6 {
        return pt;
    }
    let (s, c) = angle_rad.sin_cos();
    let dx = pt.x - center.x;
    let dy = pt.y - center.y;
    Vec2::new(center.x + dx * c - dy * s, center.y + dx * s + dy * c)
}

/// Squared distance from point `p` to line segment `a..b`.
#[inline]
pub fn point_to_segment_dist_sq(p: Vec2, a: Vec2, b: Vec2) -> f32 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len_sq = dx * dx + dy * dy;
    if len_sq <= 1e-12 {
        let ex = p.x - a.x;
        let ey = p.y - a.y;
        return ex * ex + ey * ey;
    }
    let t = (((p.x - a.x) * dx + (p.y - a.y) * dy) / len_sq).clamp(0.0, 1.0);
    let ex = p.x - (a.x + t * dx);
    let ey = p.y - (a.y + t * dy);
    ex * ex + ey * ey
}

/// Computes the page-space radius for a pen/highlighter sample.
#[inline]
pub fn sample_page_radius(
    base_width: f32,
    pressure: f32,
    curve: PressureCurve,
    pressure_enabled: bool,
    strength: PressureStrength,
) -> f32 {
    calculate_stroke_width(base_width, pressure, curve, pressure_enabled, strength) * 0.5
}

/// Appends a strictly CW circular disk centered at `(cx, cy)` with radius `r`.
pub fn push_circle(cmds: &mut Vec<OutlineCmd>, cx: f32, cy: f32, r: f32) {
    let r = r.max(INK_MIN_WIDTH * 0.5);
    let k = r * KAPPA;
    let top = Vec2::new(cx, cy - r);
    let right = Vec2::new(cx + r, cy);
    let bottom = Vec2::new(cx, cy + r);
    let left = Vec2::new(cx - r, cy);

    // Strictly CW in Y-down coordinates: top -> right -> bottom -> left -> top.
    cmds.push(OutlineCmd::MoveTo(top));
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: Vec2::new(cx + k, cy - r),
        ctrl_b: Vec2::new(cx + r, cy - k),
        to: right,
    });
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: Vec2::new(cx + r, cy + k),
        ctrl_b: Vec2::new(cx + k, cy + r),
        to: bottom,
    });
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: Vec2::new(cx - k, cy + r),
        ctrl_b: Vec2::new(cx - r, cy + k),
        to: left,
    });
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: Vec2::new(cx - r, cy - k),
        ctrl_b: Vec2::new(cx - k, cy - r),
        to: top,
    });
    cmds.push(OutlineCmd::Close);
}

/// Appends a CW circular arc (increasing angle in Y-down coordinates) around
/// `(cx, cy)` of radius `r` from `start_angle` through `sweep > 0` radians,
/// subdivided into exact cubic Bézier segments of at most `π/2` each.
fn push_cw_arc(cmds: &mut Vec<OutlineCmd>, cx: f32, cy: f32, r: f32, start_angle: f32, sweep: f32) {
    if !sweep.is_finite() || sweep <= 1e-5 {
        return;
    }
    let segments = ((sweep / FRAC_PI_2).ceil() as usize).clamp(1, 4);
    let step = sweep / segments as f32;
    let k = (4.0 / 3.0) * (step * 0.25).tan();
    let mut a0 = start_angle;
    for _ in 0..segments {
        let a1 = a0 + step;
        let (s0, c0) = a0.sin_cos();
        let (s1, c1) = a1.sin_cos();
        let p0 = Vec2::new(cx + r * c0, cy + r * s0);
        let p3 = Vec2::new(cx + r * c1, cy + r * s1);
        // Unit CW tangents (d/dθ of (cos θ, sin θ) = (-sin θ, cos θ)).
        let ctrl_a = Vec2::new(p0.x - r * k * s0, p0.y + r * k * c0);
        let ctrl_b = Vec2::new(p3.x + r * k * s1, p3.y - r * k * c1);
        cmds.push(OutlineCmd::CubicTo {
            ctrl_a,
            ctrl_b,
            to: p3,
        });
        a0 = a1;
    }
}

/// Appends an exact, strictly convex, CW-wound **Two-Circle Bitangent Capsule**
/// connecting circle `(x0, y0, r0)` to circle `(x1, y1, r1)` (`INK-02`).
///
/// Direct port of `addTangentCapsuleToPath` from `src/annotations/ink-engine.ts`:
/// - Exact C1 tangency between straight sides and circular caps (zero beading).
/// - Strictly positive CW winding in Y-down space so `FillRule::NonZero` never
///   cancels on self-crossings, figure-8s, or 180° hairpin turns.
pub fn push_tangent_capsule(
    cmds: &mut Vec<OutlineCmd>,
    x0: f32,
    y0: f32,
    r0: f32,
    x1: f32,
    y1: f32,
    r1: f32,
) {
    let rad0 = r0.max(INK_MIN_WIDTH * 0.5);
    let rad1 = r1.max(INK_MIN_WIDTH * 0.5);
    let dx = x1 - x0;
    let dy = y1 - y0;
    let d_sq = dx * dx + dy * dy;
    let dr = rad0 - rad1;

    // One disk encloses the other (or zero-length span): emit larger disk.
    if d_sq <= dr * dr + 1e-7 {
        if rad0 >= rad1 {
            push_circle(cmds, x0, y0, rad0);
        } else {
            push_circle(cmds, x1, y1, rad1);
        }
        return;
    }

    let d = d_sq.sqrt();
    let cos_spread = (dr / d).clamp(-0.999_999, 0.999_999);
    let spread = cos_spread.acos();
    let base_angle = dy.atan2(dx);
    let a_top = base_angle - spread;
    let a_bot = base_angle + spread;

    let sweep1 = 2.0 * spread;
    let sweep0 = TAU - sweep1;

    let start_c1 = Vec2::new(x1 + a_top.cos() * rad1, y1 + a_top.sin() * rad1);
    let bot_c0 = Vec2::new(x0 + a_bot.cos() * rad0, y0 + a_bot.sin() * rad0);

    cmds.push(OutlineCmd::MoveTo(start_c1));
    push_cw_arc(cmds, x1, y1, rad1, a_top, sweep1);
    cmds.push(OutlineCmd::LineTo(bot_c0));
    push_cw_arc(cmds, x0, y0, rad0, a_bot, sweep0);
    cmds.push(OutlineCmd::Close);
}

/// Emits adaptively subdivided, exact Two-Circle Bitangent Capsules along a
/// C1-continuous midpoint quadratic B-spline span `(a -> ctrl c -> b)` with
/// C1-continuous quadratic radius interpolation `(ar -> cr -> br)`.
#[allow(clippy::too_many_arguments)]
pub fn emit_midpoint_quad_capsules(
    cmds: &mut Vec<OutlineCmd>,
    ax: f32,
    ay: f32,
    ar: f32,
    cx: f32,
    cy: f32,
    cr: f32,
    bx: f32,
    by: f32,
    br: f32,
) {
    let mid_x = (ax + bx) * 0.5;
    let mid_y = (ay + by) * 0.5;
    let sagitta = (cx - mid_x).hypot(cy - mid_y) * 0.5;
    let radius_err = (cr - (ar + br) * 0.5).abs() * 0.5;
    let steps = (((sagitta + radius_err) / 0.025).sqrt().ceil() as usize).clamp(1, 24);

    if steps == 1 {
        push_tangent_capsule(cmds, ax, ay, ar, bx, by, br);
        return;
    }

    let mut px = ax;
    let mut py = ay;
    let mut pr = ar;
    let inv_steps = 1.0 / steps as f32;
    for s in 1..=steps {
        let t = s as f32 * inv_steps;
        let it = 1.0 - t;
        let it2 = it * it;
        let two_it_t = 2.0 * it * t;
        let t2 = t * t;
        let nx = it2 * ax + two_it_t * cx + t2 * bx;
        let ny = it2 * ay + two_it_t * cy + t2 * by;
        let nr = it2 * ar + two_it_t * cr + t2 * br;
        push_tangent_capsule(cmds, px, py, pr, nx, ny, nr);
        px = nx;
        py = ny;
        pr = nr;
    }
}

fn push_circle_with_prim(
    cmds: &mut Vec<OutlineCmd>,
    prims: &mut Vec<RenderPrim>,
    cx: f32,
    cy: f32,
    r: f32,
) {
    let rr = r.max(INK_MIN_WIDTH * 0.5);
    push_circle(cmds, cx, cy, rr);
    prims.push(RenderPrim::Circle { cx, cy, r: rr });
}

#[allow(clippy::too_many_arguments)]
fn push_tangent_capsule_with_prim(
    cmds: &mut Vec<OutlineCmd>,
    prims: &mut Vec<RenderPrim>,
    x0: f32,
    y0: f32,
    r0: f32,
    x1: f32,
    y1: f32,
    r1: f32,
) {
    let rad0 = r0.max(INK_MIN_WIDTH * 0.5);
    let rad1 = r1.max(INK_MIN_WIDTH * 0.5);
    push_tangent_capsule(cmds, x0, y0, rad0, x1, y1, rad1);
    let dx = x1 - x0;
    let dy = y1 - y0;
    let dr = rad0 - rad1;
    if dx * dx + dy * dy <= dr * dr + 1e-7 {
        if rad0 >= rad1 {
            prims.push(RenderPrim::Circle {
                cx: x0,
                cy: y0,
                r: rad0,
            });
        } else {
            prims.push(RenderPrim::Circle {
                cx: x1,
                cy: y1,
                r: rad1,
            });
        }
    } else {
        prims.push(RenderPrim::Capsule {
            x0,
            y0,
            r0: rad0,
            x1,
            y1,
            r1: rad1,
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_midpoint_quad_capsules_with_prims(
    cmds: &mut Vec<OutlineCmd>,
    prims: &mut Vec<RenderPrim>,
    ax: f32,
    ay: f32,
    ar: f32,
    cx: f32,
    cy: f32,
    cr: f32,
    bx: f32,
    by: f32,
    br: f32,
) {
    let mid_x = (ax + bx) * 0.5;
    let mid_y = (ay + by) * 0.5;
    let sagitta = (cx - mid_x).hypot(cy - mid_y) * 0.5;
    let radius_err = (cr - (ar + br) * 0.5).abs() * 0.5;
    let steps = (((sagitta + radius_err) / 0.025).sqrt().ceil() as usize).clamp(1, 24);

    if steps == 1 {
        push_tangent_capsule_with_prim(cmds, prims, ax, ay, ar, bx, by, br);
        return;
    }

    let mut px = ax;
    let mut py = ay;
    let mut pr = ar;
    let inv_steps = 1.0 / steps as f32;
    for s in 1..=steps {
        let t = s as f32 * inv_steps;
        let it = 1.0 - t;
        let it2 = it * it;
        let two_it_t = 2.0 * it * t;
        let t2 = t * t;
        let nx = it2 * ax + two_it_t * cx + t2 * bx;
        let ny = it2 * ay + two_it_t * cy + t2 * by;
        let nr = it2 * ar + two_it_t * cr + t2 * br;
        push_tangent_capsule_with_prim(cmds, prims, px, py, pr, nx, ny, nr);
        px = nx;
        py = ny;
        pr = nr;
    }
}

/// Emits a flat 35° angled calligraphy nib sweep (`INK-01`, `src/annotations/calligraphy.ts`).
///
/// Every segment emits a uniformly CW-wound convex hexagon hull of two
/// consecutive nib stamps so crossings and translucent strokes fill cleanly once.
pub fn push_calligraphy_segments(
    cmds: &mut Vec<OutlineCmd>,
    points: &[StrokePoint],
    width: f32,
    start_idx: usize,
) {
    push_calligraphy_segments_with_prims(cmds, None, points, width, start_idx);
}

fn push_calligraphy_segments_with_prims(
    cmds: &mut Vec<OutlineCmd>,
    mut prims: Option<&mut Vec<RenderPrim>>,
    points: &[StrokePoint],
    width: f32,
    start_idx: usize,
) {
    if points.is_empty() {
        return;
    }
    let w = width.max(INK_MIN_WIDTH);
    let cos = CALLIGRAPHY_ANGLE_RAD.cos();
    let sin = CALLIGRAPHY_ANGLE_RAD.sin();
    let start = start_idx.min(points.len());
    for i in start..points.len() {
        let a = points[i.saturating_sub(1)];
        let b = points[i];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let u = if dx * cos + dy * sin < 0.0 { -1.0 } else { 1.0 } * (w * 0.5);
        let v = if dy * cos - dx * sin < 0.0 { -1.0 } else { 1.0 } * (w * 0.11);
        let ux = cos * u;
        let uy = sin * u;
        let vx = -sin * v;
        let vy = cos * v;

        let p0 = Vec2::new(a.x - ux - vx, a.y - uy - vy);
        let poly = if u * v > 0.0 {
            [
                p0,
                Vec2::new(a.x + ux - vx, a.y + uy - vy),
                Vec2::new(b.x + ux - vx, b.y + uy - vy),
                Vec2::new(b.x + ux + vx, b.y + uy + vy),
                Vec2::new(b.x - ux + vx, b.y - uy + vy),
                Vec2::new(a.x - ux + vx, a.y - uy + vy),
            ]
        } else {
            [
                p0,
                Vec2::new(a.x - ux + vx, a.y - uy + vy),
                Vec2::new(b.x - ux + vx, b.y - uy + vy),
                Vec2::new(b.x + ux + vx, b.y + uy + vy),
                Vec2::new(b.x + ux - vx, b.y + uy - vy),
                Vec2::new(a.x + ux - vx, a.y + uy - vy),
            ]
        };
        cmds.push(OutlineCmd::MoveTo(poly[0]));
        for &pt in &poly[1..] {
            cmds.push(OutlineCmd::LineTo(pt));
        }
        cmds.push(OutlineCmd::Close);

        if let Some(ref mut out_prims) = prims {
            let mut pts8 = [Vec2::default(); 8];
            pts8[..6].copy_from_slice(&poly);
            out_prims.push(RenderPrim::ConvexPoly { pts: pts8, len: 6 });
        }
    }
}

/// Returns the 4 corners of the slanted 22° chisel-tip highlighter nib centered at `(x, y)`.
pub fn chisel_nib_corners(x: f32, y: f32, base_width: f32) -> [Vec2; 4] {
    let major_x = CHISEL_ANGLE_RAD.sin();
    let major_y = -CHISEL_ANGLE_RAD.cos();
    let minor_x = -major_y;
    let minor_y = major_x;

    let half_len = (base_width * 0.52).max(1.0);
    let half_thick = (base_width * 0.125).max(0.9);
    let ax = major_x * half_len;
    let ay = major_y * half_len;
    let bx = minor_x * half_thick;
    let by = minor_y * half_thick;
    [
        Vec2::new(x + ax + bx, y + ay + by),
        Vec2::new(x - ax + bx, y - ay + by),
        Vec2::new(x - ax - bx, y - ay - by),
        Vec2::new(x + ax - bx, y + ay - by),
    ]
}

/// Stack-only zero-allocation convex hull of up to 8 points (4 or 8 chisel
/// corners -> 4..=6 hull vertices), emitted in CW order in Y-down coordinates.
fn convex_hull_cw_small(pts: &[Vec2]) -> ([Vec2; 8], usize) {
    let n = pts.len().min(8);
    if n == 0 {
        return ([Vec2::default(); 8], 0);
    }
    let mut sorted = [Vec2::default(); 8];
    sorted[..n].copy_from_slice(&pts[..n]);

    // Insertion sort on <= 8 elements (zero heap allocations, branch-friendly).
    for i in 1..n {
        let key = sorted[i];
        let mut j = i;
        while j > 0
            && (sorted[j - 1].x > key.x || (sorted[j - 1].x == key.x && sorted[j - 1].y > key.y))
        {
            sorted[j] = sorted[j - 1];
            j -= 1;
        }
        sorted[j] = key;
    }

    let cross = |o: Vec2, a: Vec2, b: Vec2| (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

    let mut lower = [Vec2::default(); 8];
    let mut lower_len = 0usize;
    for &p in &sorted[..n] {
        while lower_len >= 2 && cross(lower[lower_len - 2], lower[lower_len - 1], p) <= 1e-6 {
            lower_len -= 1;
        }
        lower[lower_len] = p;
        lower_len += 1;
    }

    let mut upper = [Vec2::default(); 8];
    let mut upper_len = 0usize;
    for &p in sorted[..n].iter().rev() {
        while upper_len >= 2 && cross(upper[upper_len - 2], upper[upper_len - 1], p) <= 1e-6 {
            upper_len -= 1;
        }
        upper[upper_len] = p;
        upper_len += 1;
    }

    let l_keep = lower_len.saturating_sub(1);
    let u_keep = upper_len.saturating_sub(1);
    let mut out = [Vec2::default(); 8];
    let mut total = 0usize;
    for &p in &lower[..l_keep] {
        if total < 8 {
            out[total] = p;
            total += 1;
        }
    }
    for &p in &upper[..u_keep] {
        if total < 8 {
            out[total] = p;
            total += 1;
        }
    }
    (out, total)
}

fn push_chisel_tap(
    cmds: &mut Vec<OutlineCmd>,
    mut prims: Option<&mut Vec<RenderPrim>>,
    x: f32,
    y: f32,
    width: f32,
) {
    let corners = chisel_nib_corners(x, y, width);
    let (hull, len) = convex_hull_cw_small(&corners);
    if len < 3 {
        return;
    }
    cmds.push(OutlineCmd::MoveTo(hull[0]));
    for &pt in &hull[1..len] {
        cmds.push(OutlineCmd::LineTo(pt));
    }
    cmds.push(OutlineCmd::Close);
    if let Some(ref mut out_prims) = prims {
        out_prims.push(RenderPrim::ConvexPoly {
            pts: hull,
            len: len as u8,
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn push_chisel_segment(
    cmds: &mut Vec<OutlineCmd>,
    mut prims: Option<&mut Vec<RenderPrim>>,
    ax: f32,
    ay: f32,
    bx: f32,
    by: f32,
    width_a: f32,
    width_b: f32,
) {
    if (bx - ax).hypot(by - ay) < 1e-4 {
        push_chisel_tap(cmds, prims, ax, ay, width_a.max(width_b));
        return;
    }
    let ca = chisel_nib_corners(ax, ay, width_a);
    let cb = chisel_nib_corners(bx, by, width_b);
    let all = [ca[0], ca[1], ca[2], ca[3], cb[0], cb[1], cb[2], cb[3]];
    let (hull, len) = convex_hull_cw_small(&all);
    if len < 3 {
        return;
    }
    cmds.push(OutlineCmd::MoveTo(hull[0]));
    for &pt in &hull[1..len] {
        cmds.push(OutlineCmd::LineTo(pt));
    }
    cmds.push(OutlineCmd::Close);
    if let Some(ref mut out_prims) = prims {
        out_prims.push(RenderPrim::ConvexPoly {
            pts: hull,
            len: len as u8,
        });
    }
}

/// Normalizes highlighter points identically for live and committed rendering:
/// deduplicates sub-pixel jitter and applies 2-pass endpoint-pinned Chaikin
/// smoothing for `HighlighterTip::Chisel` (`src/annotations/ink-engine.ts`).
pub fn prepare_highlighter_points(points: &[StrokePoint], tip: HighlighterTip) -> Vec<StrokePoint> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let min_step = if tip == HighlighterTip::Chisel {
        1.6
    } else {
        0.65
    };
    let mut out = Vec::with_capacity(points.len());
    out.push(points[0]);
    for &p in &points[1..points.len() - 1] {
        let prev = *out.last().unwrap();
        if (p.x - prev.x).hypot(p.y - prev.y) >= min_step {
            out.push(p);
        }
    }
    let last = *points.last().unwrap();
    let prev = *out.last().unwrap();
    if (last.x - prev.x).hypot(last.y - prev.y) >= min_step || out.len() == 1 {
        out.push(last);
    } else if let Some(slot) = out.last_mut() {
        *slot = last;
    }

    if tip != HighlighterTip::Chisel || out.len() < 3 {
        return out;
    }

    // 2-pass endpoint-pinned Chaikin corner cutting.
    let mut smoothed = out;
    for _ in 0..2 {
        if smoothed.len() < 3 {
            break;
        }
        let mut next = Vec::with_capacity(smoothed.len() * 2);
        next.push(smoothed[0]);
        for i in 0..smoothed.len() - 1 {
            let a = smoothed[i];
            let b = smoothed[i + 1];
            if i > 0 {
                next.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            if i < smoothed.len() - 2 {
                next.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
            }
        }
        next.push(*smoothed.last().unwrap());
        smoothed = next;
    }
    smoothed
}

/// Emits one flat perpendicular rectangle-tip segment (plus optional CW bevel
/// join from the previous segment normal).
#[allow(clippy::too_many_arguments)]
fn push_rectangle_segment(
    cmds: &mut Vec<OutlineCmd>,
    mut prims: Option<&mut Vec<RenderPrim>>,
    a: StrokePoint,
    b: StrokePoint,
    width_a: f32,
    width_b: f32,
    prev_normal: &mut Option<(f32, f32)>,
) -> bool {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length = dx.hypot(dy);
    if length <= 1e-5 {
        return false;
    }
    let nx = -dy / length;
    let ny = dx / length;
    let r = width_a * 0.5;
    let s = width_b * 0.5;

    if let Some((prev_nx, prev_ny)) = *prev_normal {
        let turn = prev_nx * ny - prev_ny * nx;
        if turn.abs() > 1e-6 {
            let p0 = Vec2::new(a.x, a.y);
            let (p1, p2) = if turn > 0.0 {
                (
                    Vec2::new(a.x - prev_nx * r, a.y - prev_ny * r),
                    Vec2::new(a.x - nx * r, a.y - ny * r),
                )
            } else {
                (
                    Vec2::new(a.x + nx * r, a.y + ny * r),
                    Vec2::new(a.x + prev_nx * r, a.y + prev_ny * r),
                )
            };
            cmds.push(OutlineCmd::MoveTo(p0));
            cmds.push(OutlineCmd::LineTo(p1));
            cmds.push(OutlineCmd::LineTo(p2));
            cmds.push(OutlineCmd::Close);
            if let Some(ref mut out_prims) = prims {
                let mut pts8 = [Vec2::default(); 8];
                pts8[0] = p0;
                pts8[1] = p1;
                pts8[2] = p2;
                out_prims.push(RenderPrim::ConvexPoly { pts: pts8, len: 3 });
            }
        }
    }

    // CW quad in Y-down space: (-n at a) -> (-n at b) -> (+n at b) -> (+n at a).
    let q0 = Vec2::new(a.x - nx * r, a.y - ny * r);
    let q1 = Vec2::new(b.x - nx * s, b.y - ny * s);
    let q2 = Vec2::new(b.x + nx * s, b.y + ny * s);
    let q3 = Vec2::new(a.x + nx * r, a.y + ny * r);
    cmds.push(OutlineCmd::MoveTo(q0));
    cmds.push(OutlineCmd::LineTo(q1));
    cmds.push(OutlineCmd::LineTo(q2));
    cmds.push(OutlineCmd::LineTo(q3));
    cmds.push(OutlineCmd::Close);
    if let Some(ref mut out_prims) = prims {
        let mut pts8 = [Vec2::default(); 8];
        pts8[0] = q0;
        pts8[1] = q1;
        pts8[2] = q2;
        pts8[3] = q3;
        out_prims.push(RenderPrim::ConvexPoly { pts: pts8, len: 4 });
    }

    *prev_normal = Some((nx, ny));
    true
}

fn push_rectangle_tap(
    cmds: &mut Vec<OutlineCmd>,
    mut prims: Option<&mut Vec<RenderPrim>>,
    first: StrokePoint,
    width: f32,
) {
    let r = width * 0.5;
    let hw = r * 0.5;
    let q0 = Vec2::new(first.x - hw, first.y - r);
    let q1 = Vec2::new(first.x + hw, first.y - r);
    let q2 = Vec2::new(first.x + hw, first.y + r);
    let q3 = Vec2::new(first.x - hw, first.y + r);
    cmds.push(OutlineCmd::MoveTo(q0));
    cmds.push(OutlineCmd::LineTo(q1));
    cmds.push(OutlineCmd::LineTo(q2));
    cmds.push(OutlineCmd::LineTo(q3));
    cmds.push(OutlineCmd::Close);
    if let Some(ref mut out_prims) = prims {
        let mut pts8 = [Vec2::default(); 8];
        pts8[0] = q0;
        pts8[1] = q1;
        pts8[2] = q2;
        pts8[3] = q3;
        out_prims.push(RenderPrim::ConvexPoly { pts: pts8, len: 4 });
    }
}

/// Checks whether intermediate Chaikin point `mid` can be collapsed between
/// `anchor` and `next` without exceeding `0.05pt` geometric or width deviation.
#[inline]
fn chisel_point_is_collinear(
    anchor: StrokePoint,
    anchor_w: f32,
    mid: StrokePoint,
    mid_w: f32,
    next: StrokePoint,
    next_w: f32,
) -> bool {
    const CHORD_TOL_SQ: f32 = 0.05 * 0.05;
    const WIDTH_TOL: f32 = 0.05;
    const MAX_MERGED_SEG_LEN_SQ: f32 = 24.0 * 24.0;

    let dx = next.x - anchor.x;
    let dy = next.y - anchor.y;
    let len_sq = dx * dx + dy * dy;
    if len_sq > MAX_MERGED_SEG_LEN_SQ || len_sq <= 1e-8 {
        return false;
    }
    let mx = mid.x - anchor.x;
    let my = mid.y - anchor.y;
    let dot = mx * dx + my * dy;
    if dot < 0.0 || dot > len_sq {
        return false;
    }
    let t = dot / len_sq;
    let px = anchor.x + dx * t;
    let py = anchor.y + dy * t;
    let ex = mid.x - px;
    let ey = mid.y - py;
    if ex * ex + ey * ey > CHORD_TOL_SQ {
        return false;
    }
    let interp_w = anchor_w + (next_w - anchor_w) * t;
    (mid_w - interp_w).abs() <= WIDTH_TOL
}

/// Incremental O(1)-amortized page-space outline & primitive builder for live
/// Highlighter strokes across all 3 tips (`Round`, `Chisel`, `Rectangle`).
///
/// - Deduplicates sub-pixel jitter incrementally.
/// - For `Chisel`, performs **incremental 2-pass endpoint-pinned Chaikin**
///   smoothing (stencil radius = 2 raw points) + zero-allocation convex hull +
///   0.05pt collinear segment merging so live frames never recompute the prefix.
/// - Produces bit-for-bit identical finalized geometry to [`build_highlighter_outline`]
///   with 0 px shift on lift.
#[derive(Clone, Debug)]
pub struct IncrementalHighlighterBuilder {
    tip: HighlighterTip,
    base_width: f32,
    curve: PressureCurve,
    pressure_enabled: bool,
    strength: PressureStrength,
    /// Number of raw interior points (`< raw.len() - 1`) already folded into `dedup`.
    interior_processed: usize,
    /// Confirmed deduplicated points (`dedup[0..len-1]` are strictly immutable).
    dedup: Vec<StrokePoint>,
    /// Latest raw tip point (`raw.last()` when `raw.len() >= 2`).
    raw_tip: Option<StrokePoint>,
    /// Settled Pass-1 Chaikin points (Chisel only).
    p1_settled: Vec<StrokePoint>,
    p1_next_dedup_i: usize,
    /// Settled Pass-2 Chaikin points (Chisel only).
    p2_settled: Vec<StrokePoint>,
    p2_next_p1_i: usize,
    /// Settled Chisel collinear-collapse cursor.
    chisel_anchor: Option<(StrokePoint, f32)>,
    chisel_pending: Option<(StrokePoint, f32)>,
    chisel_p2_emitted: usize,
    /// Settled Round highlighter state.
    round_settled_dedup: usize,
    round_last_mid: Option<(f32, f32, f32)>,
    /// Settled Rectangle highlighter state.
    rect_settled_dedup: usize,
    rect_prev_normal: Option<(f32, f32)>,
    rect_drew_any: bool,
    /// Immutable settled outline commands & analytical primitives.
    settled_cmds: Vec<OutlineCmd>,
    settled_prims: Vec<RenderPrim>,
    /// Current provisional tail commands & analytical primitives (tiny, O(1)).
    provisional_cmds: Vec<OutlineCmd>,
    provisional_prims: Vec<RenderPrim>,
    finalized: bool,
    generation: u64,
}

impl IncrementalHighlighterBuilder {
    pub fn new(
        tip: HighlighterTip,
        base_width: f32,
        curve: PressureCurve,
        pressure_enabled: bool,
        strength: PressureStrength,
    ) -> Self {
        Self {
            tip,
            base_width: base_width.max(INK_MIN_WIDTH),
            curve,
            pressure_enabled,
            strength,
            interior_processed: 0,
            dedup: Vec::new(),
            raw_tip: None,
            p1_settled: Vec::new(),
            p1_next_dedup_i: 0,
            p2_settled: Vec::new(),
            p2_next_p1_i: 0,
            chisel_anchor: None,
            chisel_pending: None,
            chisel_p2_emitted: 0,
            round_settled_dedup: 0,
            round_last_mid: None,
            rect_settled_dedup: 0,
            rect_prev_normal: None,
            rect_drew_any: false,
            settled_cmds: Vec::new(),
            settled_prims: Vec::new(),
            provisional_cmds: Vec::new(),
            provisional_prims: Vec::new(),
            finalized: false,
            generation: 0,
        }
    }

    #[inline]
    fn min_step(&self) -> f32 {
        if self.tip == HighlighterTip::Chisel {
            1.6
        } else {
            0.65
        }
    }

    #[inline]
    fn width_at(&self, p: StrokePoint) -> f32 {
        if self.pressure_enabled {
            calculate_stroke_width(self.base_width, p.pressure, self.curve, true, self.strength)
        } else {
            self.base_width.max(INK_MIN_WIDTH)
        }
    }

    pub fn set_pressure_enabled(&mut self, enabled: bool) {
        self.pressure_enabled = enabled;
    }

    pub fn rebuild(&mut self, raw_points: &[StrokePoint]) {
        self.interior_processed = 0;
        self.dedup.clear();
        self.raw_tip = None;
        self.p1_settled.clear();
        self.p1_next_dedup_i = 0;
        self.p2_settled.clear();
        self.p2_next_p1_i = 0;
        self.chisel_anchor = None;
        self.chisel_pending = None;
        self.chisel_p2_emitted = 0;
        self.round_settled_dedup = 0;
        self.round_last_mid = None;
        self.rect_settled_dedup = 0;
        self.rect_prev_normal = None;
        self.rect_drew_any = false;
        self.settled_cmds.clear();
        self.settled_prims.clear();
        self.provisional_cmds.clear();
        self.provisional_prims.clear();
        self.finalized = false;
        self.generation = self.generation.wrapping_add(1);
        self.append_up_to(raw_points);
    }

    #[inline]
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Incrementally settles newly arrived raw samples in O(1) amortized time
    /// and refreshes only the small provisional tail (1..~12 primitives).
    pub fn append_up_to(&mut self, raw_points: &[StrokePoint]) {
        let n = raw_points.len();
        if n == 0 {
            self.provisional_cmds.clear();
            self.provisional_prims.clear();
            return;
        }
        // Straight-line lock truncates `points` back to 2 samples; detect and reset cleanly.
        if n < self.interior_processed + 1 {
            self.rebuild(raw_points);
            return;
        }

        let min_step = self.min_step();
        if self.dedup.is_empty() {
            self.dedup.push(raw_points[0]);
            self.interior_processed = 1;
        }

        if n == 1 {
            self.raw_tip = None;
            self.refresh_provisional();
            return;
        }

        // Fold all newly confirmed interior raw points (`1..n-1`) into `self.dedup`.
        let new_interior_end = n - 1;
        while self.interior_processed < new_interior_end {
            let p = raw_points[self.interior_processed];
            let prev = *self.dedup.last().unwrap();
            if (p.x - prev.x).hypot(p.y - prev.y) >= min_step {
                self.dedup.push(p);
            }
            self.interior_processed += 1;
        }
        self.raw_tip = Some(raw_points[n - 1]);

        // Settle newly immutable prefix geometry.
        match self.tip {
            HighlighterTip::Round => self.settle_round(),
            HighlighterTip::Rectangle => self.settle_rectangle(),
            HighlighterTip::Chisel => self.settle_chisel(),
        }
        self.refresh_provisional();
    }

    #[inline]
    fn settled_dedup_len(&self) -> usize {
        // `dedup.last()` may be overwritten by `raw_tip` when `dist(raw_tip, dedup.last) < min_step`,
        // so `dedup[0 .. dedup.len() - 1]` is guaranteed immutable forever.
        self.dedup.len().saturating_sub(1)
    }

    fn settle_round(&mut self) {
        let s = self.settled_dedup_len();
        if s < 2 {
            return;
        }
        if self.round_settled_dedup == 0 {
            let p0 = self.dedup[0];
            let p1 = self.dedup[1];
            let r0 = self.width_at(p0) * 0.5;
            let r1 = self.width_at(p1) * 0.5;
            let m0x = (p0.x + p1.x) * 0.5;
            let m0y = (p0.y + p1.y) * 0.5;
            let m0r = (r0 + r1) * 0.5;
            push_tangent_capsule_with_prim(
                &mut self.settled_cmds,
                &mut self.settled_prims,
                p0.x,
                p0.y,
                r0,
                m0x,
                m0y,
                m0r,
            );
            self.round_last_mid = Some((m0x, m0y, m0r));
            self.round_settled_dedup = 2;
        }
        for i in self.round_settled_dedup..s {
            let prev = self.dedup[i - 1];
            let curr = self.dedup[i];
            let r_prev = self.width_at(prev) * 0.5;
            let r_curr = self.width_at(curr) * 0.5;
            let mx = (prev.x + curr.x) * 0.5;
            let my = (prev.y + curr.y) * 0.5;
            let mr = (r_prev + r_curr) * 0.5;
            let (pmx, pmy, pmr) = self.round_last_mid.unwrap();
            emit_midpoint_quad_capsules_with_prims(
                &mut self.settled_cmds,
                &mut self.settled_prims,
                pmx,
                pmy,
                pmr,
                prev.x,
                prev.y,
                r_prev,
                mx,
                my,
                mr,
            );
            self.round_last_mid = Some((mx, my, mr));
        }
        self.round_settled_dedup = s;
    }

    fn settle_rectangle(&mut self) {
        let s = self.settled_dedup_len();
        if s < 2 {
            return;
        }
        let start = self.rect_settled_dedup.max(1);
        for i in start..s {
            let a = self.dedup[i - 1];
            let b = self.dedup[i];
            let wa = self.width_at(a);
            let wb = self.width_at(b);
            if push_rectangle_segment(
                &mut self.settled_cmds,
                Some(&mut self.settled_prims),
                a,
                b,
                wa,
                wb,
                &mut self.rect_prev_normal,
            ) {
                self.rect_drew_any = true;
            }
        }
        self.rect_settled_dedup = s;
    }

    fn settle_chisel(&mut self) {
        let s = self.settled_dedup_len();
        // Need `s >= 3` so full dedup length `m >= s + 1 >= 4`, guaranteeing
        // `i <= s - 3 < m - 2` for every Pass-1 pair `dedup[i]..dedup[i+1]`.
        if s < 3 {
            return;
        }
        if self.p1_settled.is_empty() {
            self.p1_settled.push(self.dedup[0]);
            self.p1_next_dedup_i = 0;
        }
        let p1_limit = s - 2; // exclusive upper bound on `i`, so `i + 1 <= s - 2 < s`
        while self.p1_next_dedup_i < p1_limit {
            let i = self.p1_next_dedup_i;
            let a = self.dedup[i];
            let b = self.dedup[i + 1];
            if i > 0 {
                self.p1_settled.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            self.p1_settled.push(StrokePoint::new(
                a.x * 0.25 + b.x * 0.75,
                a.y * 0.25 + b.y * 0.75,
                a.pressure * 0.25 + b.pressure * 0.75,
            ));
            self.p1_next_dedup_i += 1;
        }

        // Advance Pass-2 settled points from `p1_settled`.
        // Because `p1_tail` always contributes >= 2 further points (for `dedup[s-2..]` + tip),
        // every `j < p1_settled.len() - 1` has `j + 1 < p1_settled.len()` and `j < total_p1 - 2`.
        let s1 = self.p1_settled.len();
        if s1 >= 2 {
            if self.p2_settled.is_empty() {
                self.p2_settled.push(self.p1_settled[0]);
                self.p2_next_p1_i = 0;
            }
            let p2_limit = s1 - 1;
            while self.p2_next_p1_i < p2_limit {
                let j = self.p2_next_p1_i;
                let a = self.p1_settled[j];
                let b = self.p1_settled[j + 1];
                if j > 0 {
                    self.p2_settled.push(StrokePoint::new(
                        a.x * 0.75 + b.x * 0.25,
                        a.y * 0.75 + b.y * 0.25,
                        a.pressure * 0.75 + b.pressure * 0.25,
                    ));
                }
                self.p2_settled.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
                self.p2_next_p1_i += 1;
            }
        }

        // Advance collinear-collapsed Chisel segments over newly settled `p2_settled`.
        while self.chisel_p2_emitted < self.p2_settled.len() {
            let pt = self.p2_settled[self.chisel_p2_emitted];
            let w = self.width_at(pt);
            self.chisel_p2_emitted += 1;
            match (self.chisel_anchor, self.chisel_pending) {
                (None, _) => {
                    self.chisel_anchor = Some((pt, w));
                }
                (Some(_), None) => {
                    self.chisel_pending = Some((pt, w));
                }
                (Some((anc, anc_w)), Some((pend, pend_w))) => {
                    if chisel_point_is_collinear(anc, anc_w, pend, pend_w, pt, w) {
                        self.chisel_pending = Some((pt, w));
                    } else {
                        push_chisel_segment(
                            &mut self.settled_cmds,
                            Some(&mut self.settled_prims),
                            anc.x,
                            anc.y,
                            pend.x,
                            pend.y,
                            anc_w,
                            pend_w,
                        );
                        self.chisel_anchor = Some((pend, pend_w));
                        self.chisel_pending = Some((pt, w));
                    }
                }
            }
        }
    }

    /// Computes the small mutable tail of the deduplicated point list (`D[start..]`).
    fn dedup_tail(&self, start: usize) -> Vec<StrokePoint> {
        let mut out = Vec::with_capacity(self.dedup.len().saturating_sub(start) + 2);
        let k = self.dedup.len();
        if k == 0 {
            return out;
        }
        let min_step = self.min_step();
        match self.raw_tip {
            None => {
                if start < k {
                    out.extend_from_slice(&self.dedup[start..]);
                }
            }
            Some(last) => {
                let prev = self.dedup[k - 1];
                let append_last = (last.x - prev.x).hypot(last.y - prev.y) >= min_step || k == 1;
                if append_last {
                    if start < k {
                        out.extend_from_slice(&self.dedup[start..k]);
                    }
                    out.push(last);
                } else {
                    if start < k - 1 {
                        out.extend_from_slice(&self.dedup[start..k - 1]);
                    }
                    out.push(last);
                }
            }
        }
        out
    }

    fn refresh_provisional(&mut self) {
        self.provisional_cmds.clear();
        self.provisional_prims.clear();
        if self.dedup.is_empty() {
            return;
        }

        match self.tip {
            HighlighterTip::Round => self.build_provisional_round(),
            HighlighterTip::Rectangle => self.build_provisional_rectangle(),
            HighlighterTip::Chisel => self.build_provisional_chisel(),
        }
    }

    fn build_provisional_round(&mut self) {
        if self.round_settled_dedup == 0 {
            // Fewer than 2 settled points: emit whole short stroke (<= 3 pts) provisionally.
            let pts = self.dedup_tail(0);
            if pts.len() == 1 {
                let r = (self.width_at(pts[0]) * 0.5).max(INK_MIN_DOT_WIDTH * 0.5);
                push_circle_with_prim(
                    &mut self.provisional_cmds,
                    &mut self.provisional_prims,
                    pts[0].x,
                    pts[0].y,
                    r,
                );
            } else if pts.len() == 2 {
                let r0 = self.width_at(pts[0]) * 0.5;
                let r1 = self.width_at(pts[1]) * 0.5;
                push_tangent_capsule_with_prim(
                    &mut self.provisional_cmds,
                    &mut self.provisional_prims,
                    pts[0].x,
                    pts[0].y,
                    r0,
                    pts[1].x,
                    pts[1].y,
                    r1,
                );
            } else if pts.len() >= 3 {
                let r0 = self.width_at(pts[0]) * 0.5;
                let r1 = self.width_at(pts[1]) * 0.5;
                let mut pmx = (pts[0].x + pts[1].x) * 0.5;
                let mut pmy = (pts[0].y + pts[1].y) * 0.5;
                let mut pmr = (r0 + r1) * 0.5;
                push_tangent_capsule_with_prim(
                    &mut self.provisional_cmds,
                    &mut self.provisional_prims,
                    pts[0].x,
                    pts[0].y,
                    r0,
                    pmx,
                    pmy,
                    pmr,
                );
                for i in 2..pts.len() {
                    let prev = pts[i - 1];
                    let curr = pts[i];
                    let r_prev = self.width_at(prev) * 0.5;
                    let r_curr = self.width_at(curr) * 0.5;
                    let mx = (prev.x + curr.x) * 0.5;
                    let my = (prev.y + curr.y) * 0.5;
                    let mr = (r_prev + r_curr) * 0.5;
                    emit_midpoint_quad_capsules_with_prims(
                        &mut self.provisional_cmds,
                        &mut self.provisional_prims,
                        pmx,
                        pmy,
                        pmr,
                        prev.x,
                        prev.y,
                        r_prev,
                        mx,
                        my,
                        mr,
                    );
                    pmx = mx;
                    pmy = my;
                    pmr = mr;
                }
                let last = *pts.last().unwrap();
                let rl = self.width_at(last) * 0.5;
                push_tangent_capsule_with_prim(
                    &mut self.provisional_cmds,
                    &mut self.provisional_prims,
                    pmx,
                    pmy,
                    pmr,
                    last.x,
                    last.y,
                    rl,
                );
            }
            return;
        }

        // Settled up to `round_settled_dedup`; emit only the remaining 1..2 tail points + final cap.
        let tail = self.dedup_tail(self.round_settled_dedup - 1);
        let Some((mut pmx, mut pmy, mut pmr)) = self.round_last_mid else {
            return;
        };
        for i in 1..tail.len() {
            let prev = tail[i - 1];
            let curr = tail[i];
            let r_prev = self.width_at(prev) * 0.5;
            let r_curr = self.width_at(curr) * 0.5;
            let mx = (prev.x + curr.x) * 0.5;
            let my = (prev.y + curr.y) * 0.5;
            let mr = (r_prev + r_curr) * 0.5;
            emit_midpoint_quad_capsules_with_prims(
                &mut self.provisional_cmds,
                &mut self.provisional_prims,
                pmx,
                pmy,
                pmr,
                prev.x,
                prev.y,
                r_prev,
                mx,
                my,
                mr,
            );
            pmx = mx;
            pmy = my;
            pmr = mr;
        }
        if let Some(&last) = tail.last() {
            let rl = self.width_at(last) * 0.5;
            push_tangent_capsule_with_prim(
                &mut self.provisional_cmds,
                &mut self.provisional_prims,
                pmx,
                pmy,
                pmr,
                last.x,
                last.y,
                rl,
            );
        }
    }

    fn build_provisional_rectangle(&mut self) {
        let start = if self.rect_settled_dedup >= 2 {
            self.rect_settled_dedup - 1
        } else {
            0
        };
        let tail = self.dedup_tail(start);
        let mut prev_normal = self.rect_prev_normal;
        let mut drew_any = self.rect_drew_any;
        for i in 1..tail.len() {
            let a = tail[i - 1];
            let b = tail[i];
            let wa = self.width_at(a);
            let wb = self.width_at(b);
            if push_rectangle_segment(
                &mut self.provisional_cmds,
                Some(&mut self.provisional_prims),
                a,
                b,
                wa,
                wb,
                &mut prev_normal,
            ) {
                drew_any = true;
            }
        }
        if !drew_any && let Some(&first) = tail.first() {
            let w0 = self.width_at(first);
            push_rectangle_tap(
                &mut self.provisional_cmds,
                Some(&mut self.provisional_prims),
                first,
                w0,
            );
        }
    }

    fn build_provisional_chisel(&mut self) {
        if self.p2_settled.is_empty() {
            // Very short stroke (<= 3 settled dedup points): run 2-pass Chaikin on tiny array.
            let pts = self.dedup_tail(0);
            let smoothed = if pts.len() < 3 {
                pts
            } else {
                chaikin_two_pass(&pts)
            };
            self.emit_chisel_tail(&smoothed, None, None);
            return;
        }

        // Build ONLY the Pass-1 tail from `dedup[p1_next_dedup_i..]` + `raw_tip` (<= 5 points).
        let d_tail = self.dedup_tail(self.p1_next_dedup_i);
        let mut p1_tail = Vec::with_capacity(d_tail.len() * 2 + 2);
        // Include last settled P1 element so Pass-2 seamlessly connects `p1_settled.last()` to `p1_tail[0]`.
        let p1_base_idx = self.p2_next_p1_i;
        p1_tail.extend_from_slice(&self.p1_settled[p1_base_idx..]);
        for k in 0..d_tail.len().saturating_sub(1) {
            let global_i = self.p1_next_dedup_i + k;
            let a = d_tail[k];
            let b = d_tail[k + 1];
            if global_i > 0 {
                p1_tail.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            if k + 1 < d_tail.len() - 1 {
                p1_tail.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
            }
        }
        if let Some(&last) = d_tail.last() {
            p1_tail.push(last);
        }

        // Build ONLY the Pass-2 tail from `p1_tail` (<= ~14 points).
        let mut p2_tail = Vec::with_capacity(p1_tail.len() * 2 + 1);
        for k in 0..p1_tail.len().saturating_sub(1) {
            let global_j = p1_base_idx + k;
            let a = p1_tail[k];
            let b = p1_tail[k + 1];
            if global_j > 0 {
                p2_tail.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            if k + 1 < p1_tail.len() - 1 {
                p2_tail.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
            }
        }
        if let Some(&last) = p1_tail.last() {
            p2_tail.push(last);
        }

        self.emit_chisel_tail(&p2_tail, self.chisel_anchor, self.chisel_pending);
    }

    fn emit_chisel_tail(
        &mut self,
        pts: &[StrokePoint],
        mut anchor: Option<(StrokePoint, f32)>,
        mut pending: Option<(StrokePoint, f32)>,
    ) {
        if pts.is_empty() && anchor.is_none() {
            return;
        }
        for &pt in pts {
            let w = self.width_at(pt);
            match (anchor, pending) {
                (None, _) => {
                    anchor = Some((pt, w));
                }
                (Some(_), None) => {
                    pending = Some((pt, w));
                }
                (Some((anc, anc_w)), Some((pend, pend_w))) => {
                    if chisel_point_is_collinear(anc, anc_w, pend, pend_w, pt, w) {
                        pending = Some((pt, w));
                    } else {
                        push_chisel_segment(
                            &mut self.provisional_cmds,
                            Some(&mut self.provisional_prims),
                            anc.x,
                            anc.y,
                            pend.x,
                            pend.y,
                            anc_w,
                            pend_w,
                        );
                        anchor = Some((pend, pend_w));
                        pending = Some((pt, w));
                    }
                }
            }
        }
        match (anchor, pending) {
            (Some((anc, anc_w)), Some((pend, pend_w))) => {
                push_chisel_segment(
                    &mut self.provisional_cmds,
                    Some(&mut self.provisional_prims),
                    anc.x,
                    anc.y,
                    pend.x,
                    pend.y,
                    anc_w,
                    pend_w,
                );
            }
            (Some((anc, anc_w)), None) => {
                push_chisel_tap(
                    &mut self.provisional_cmds,
                    Some(&mut self.provisional_prims),
                    anc.x,
                    anc.y,
                    anc_w,
                );
            }
            _ => {}
        }
    }

    #[inline]
    pub fn settled_cmds(&self) -> &[OutlineCmd] {
        &self.settled_cmds
    }

    #[inline]
    pub fn provisional_cmds(&self) -> &[OutlineCmd] {
        &self.provisional_cmds
    }

    #[inline]
    pub fn settled_prims(&self) -> &[RenderPrim] {
        &self.settled_prims
    }

    #[inline]
    pub fn provisional_prims(&self) -> &[RenderPrim] {
        &self.provisional_prims
    }

    /// Builds a GPUI [`Path`] for the live highlighter stroke (used by vector
    /// callers/benchmarks; screen rendering uses [`super::raster::LiveTiledSurface`]).
    pub fn build_live_path(&self, origin: Point<Pixels>, zoom: f32) -> Option<Path> {
        if self.settled_cmds.is_empty() && self.provisional_cmds.is_empty() {
            return None;
        }
        build_gpui_path_slices(&[&self.settled_cmds, &self.provisional_cmds], origin, zoom)
    }

    /// Finalizes the provisional tail into settled geometry and returns both
    /// the immutable [`OutlineCmd`]s and [`RenderPrim`]s (0 px shift vs live).
    pub fn finalize_with_prims(mut self) -> (Vec<OutlineCmd>, Vec<RenderPrim>) {
        if !self.finalized {
            self.finalized = true;
            self.settled_cmds.extend_from_slice(&self.provisional_cmds);
            self.settled_prims
                .extend_from_slice(&self.provisional_prims);
            self.provisional_cmds.clear();
            self.provisional_prims.clear();
        }
        (self.settled_cmds, self.settled_prims)
    }

    pub fn finalize(self) -> Vec<OutlineCmd> {
        self.finalize_with_prims().0
    }
}

fn chaikin_two_pass(input: &[StrokePoint]) -> Vec<StrokePoint> {
    let mut smoothed = input.to_vec();
    for _ in 0..2 {
        if smoothed.len() < 3 {
            break;
        }
        let mut next = Vec::with_capacity(smoothed.len() * 2);
        next.push(smoothed[0]);
        for i in 0..smoothed.len() - 1 {
            let a = smoothed[i];
            let b = smoothed[i + 1];
            if i > 0 {
                next.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            if i < smoothed.len() - 2 {
                next.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
            }
        }
        next.push(*smoothed.last().unwrap());
        smoothed = next;
    }
    smoothed
}

/// Builds complete page-space outline commands and analytical primitives for a
/// highlighter stroke across all 3 tip shapes (`Round`, `Chisel`, `Rectangle`).
pub fn build_highlighter_outline_and_prims(
    raw_points: &[StrokePoint],
    base_width: f32,
    tip: HighlighterTip,
    pressure_curve: PressureCurve,
    pressure_enabled: bool,
    pressure_strength: PressureStrength,
) -> (Vec<OutlineCmd>, Vec<RenderPrim>) {
    if raw_points.is_empty() || !base_width.is_finite() || base_width <= 0.0 {
        return (Vec::new(), Vec::new());
    }
    let mut builder = IncrementalHighlighterBuilder::new(
        tip,
        base_width,
        pressure_curve,
        pressure_enabled,
        pressure_strength,
    );
    builder.append_up_to(raw_points);
    builder.finalize_with_prims()
}

/// Builds complete page-space outline commands for a highlighter stroke across
/// all 3 tip shapes (`Round`, `Chisel`, `Rectangle`) and optional pressure.
pub fn build_highlighter_outline(
    raw_points: &[StrokePoint],
    base_width: f32,
    tip: HighlighterTip,
    pressure_curve: PressureCurve,
    pressure_enabled: bool,
    pressure_strength: PressureStrength,
) -> Vec<OutlineCmd> {
    build_highlighter_outline_and_prims(
        raw_points,
        base_width,
        tip,
        pressure_curve,
        pressure_enabled,
        pressure_strength,
    )
    .0
}

/// Incremental O(1) page-space outline & primitive builder for live Pen strokes (`INK-02`).
///
/// Appends settled midpoint spans once as points stream in and keeps a single
/// provisional final half-segment to the current nib tip so live rendering and
/// committed rendering produce identical geometry with 0 px shift on lift.
#[derive(Clone, Debug)]
pub struct IncrementalPenBuilder {
    mode: PenMode,
    base_width: f32,
    curve: PressureCurve,
    strength: PressureStrength,
    settled: Vec<OutlineCmd>,
    settled_prims: Vec<RenderPrim>,
    appended_count: usize,
    last_mid: Option<(f32, f32, f32)>,
    last_end: Option<(f32, f32, f32)>,
    tail_closed: bool,
    generation: u64,
}

impl IncrementalPenBuilder {
    pub fn new(
        mode: PenMode,
        base_width: f32,
        curve: PressureCurve,
        strength: PressureStrength,
    ) -> Self {
        Self {
            mode,
            base_width: base_width.max(INK_MIN_WIDTH),
            curve,
            strength,
            settled: Vec::new(),
            settled_prims: Vec::new(),
            appended_count: 0,
            last_mid: None,
            last_end: None,
            tail_closed: false,
            generation: 0,
        }
    }

    #[inline]
    fn radius_at(&self, pt: StrokePoint) -> f32 {
        let pressure_enabled = self.mode == PenMode::Pressure;
        sample_page_radius(
            self.base_width,
            pt.pressure,
            self.curve,
            pressure_enabled,
            self.strength,
        )
    }

    /// Incrementally settles any newly arrived points from `points` in O(1) per sample.
    pub fn append_up_to(&mut self, points: &[StrokePoint]) {
        let n = points.len();
        if n == 0 || n <= self.appended_count {
            return;
        }

        if self.mode == PenMode::Calligraphy {
            push_calligraphy_segments_with_prims(
                &mut self.settled,
                Some(&mut self.settled_prims),
                points,
                self.base_width,
                self.appended_count,
            );
            self.appended_count = n;
            self.tail_closed = true;
            return;
        }

        if self.appended_count == 0 {
            let p0 = points[0];
            let r0 = self.radius_at(p0).max(INK_MIN_DOT_WIDTH * 0.5);
            push_circle_with_prim(&mut self.settled, &mut self.settled_prims, p0.x, p0.y, r0);
            self.appended_count = 1;
            self.last_end = Some((p0.x, p0.y, r0));
        }

        if n <= 1 {
            return;
        }

        let start = self.appended_count.max(1);
        for i in start..n {
            let prev = points[i - 1];
            let curr = points[i];
            let r_prev = self.radius_at(prev);
            let r_curr = self.radius_at(curr);
            let mx = (prev.x + curr.x) * 0.5;
            let my = (prev.y + curr.y) * 0.5;
            let mr = (r_prev + r_curr) * 0.5;

            if i == 1 {
                push_tangent_capsule_with_prim(
                    &mut self.settled,
                    &mut self.settled_prims,
                    prev.x,
                    prev.y,
                    r_prev,
                    mx,
                    my,
                    mr,
                );
            } else {
                let (sx, sy, sr) = self.last_mid.unwrap_or_else(|| {
                    let p2 = points[i - 2];
                    let r2 = self.radius_at(p2);
                    (
                        (p2.x + prev.x) * 0.5,
                        (p2.y + prev.y) * 0.5,
                        (r2 + r_prev) * 0.5,
                    )
                });
                emit_midpoint_quad_capsules_with_prims(
                    &mut self.settled,
                    &mut self.settled_prims,
                    sx,
                    sy,
                    sr,
                    prev.x,
                    prev.y,
                    r_prev,
                    mx,
                    my,
                    mr,
                );
            }

            self.last_mid = Some((mx, my, mr));
            self.last_end = Some((curr.x, curr.y, r_curr));
        }

        self.appended_count = n;
    }

    /// Updates the pen mode (e.g. upgrading from Basic to Pressure if hardware
    /// stylus pressure arrives on the second sample) before a rebuild.
    pub fn set_mode(&mut self, mode: PenMode) {
        self.mode = mode;
    }

    /// Rebuilds settled commands from scratch (used when initial touch-down
    /// pressure backfills after a transient `0.0` packet).
    pub fn rebuild(&mut self, points: &[StrokePoint]) {
        self.settled.clear();
        self.settled_prims.clear();
        self.appended_count = 0;
        self.last_mid = None;
        self.last_end = None;
        self.tail_closed = false;
        self.generation = self.generation.wrapping_add(1);
        self.append_up_to(points);
    }

    #[inline]
    pub fn generation(&self) -> u64 {
        self.generation
    }

    #[inline]
    pub fn settled_prims(&self) -> &[RenderPrim] {
        &self.settled_prims
    }

    /// Returns the single provisional half-segment capsule extending to the
    /// live nib tip (empty for single-point dots or calligraphy strokes).
    #[inline]
    pub fn provisional_prim(&self) -> Option<RenderPrim> {
        if self.tail_closed {
            return None;
        }
        let (mx, my, mr) = self.last_mid?;
        let (ex, ey, er) = self.last_end?;
        let rad0 = mr.max(INK_MIN_WIDTH * 0.5);
        let rad1 = er.max(INK_MIN_WIDTH * 0.5);
        let dx = ex - mx;
        let dy = ey - my;
        let dr = rad0 - rad1;
        if dx * dx + dy * dy <= dr * dr + 1e-7 {
            if rad0 >= rad1 {
                Some(RenderPrim::Circle {
                    cx: mx,
                    cy: my,
                    r: rad0,
                })
            } else {
                Some(RenderPrim::Circle {
                    cx: ex,
                    cy: ey,
                    r: rad1,
                })
            }
        } else {
            Some(RenderPrim::Capsule {
                x0: mx,
                y0: my,
                r0: rad0,
                x1: ex,
                y1: ey,
                r1: rad1,
            })
        }
    }

    /// Builds a GPUI [`Path`] for the live stroke at `(origin, zoom)`, including
    /// the provisional half-segment extending cleanly to the current nib tip.
    pub fn build_live_path(&self, origin: Point<Pixels>, zoom: f32) -> Option<Path> {
        if self.settled.is_empty() {
            return None;
        }
        let mut tip_cmds = Vec::new();
        if !self.tail_closed
            && let (Some((mx, my, mr)), Some((ex, ey, er))) = (self.last_mid, self.last_end)
        {
            push_tangent_capsule(&mut tip_cmds, mx, my, mr, ex, ey, er);
        }
        build_gpui_path_slices(&[&self.settled, &tip_cmds], origin, zoom)
    }

    /// Closes the final half-segment once and returns both immutable page-space
    /// outline commands and analytical primitives for the committed stroke.
    pub fn finalize_with_prims(mut self) -> (Vec<OutlineCmd>, Vec<RenderPrim>) {
        if !self.tail_closed
            && let (Some((mx, my, mr)), Some((ex, ey, er))) = (self.last_mid, self.last_end)
        {
            self.tail_closed = true;
            push_tangent_capsule_with_prim(
                &mut self.settled,
                &mut self.settled_prims,
                mx,
                my,
                mr,
                ex,
                ey,
                er,
            );
        }
        (self.settled, self.settled_prims)
    }

    /// Closes the final half-segment once and returns the immutable page-space
    /// outline commands for the committed stroke.
    pub fn finalize(self) -> Vec<OutlineCmd> {
        self.finalize_with_prims().0
    }
}

/// Builds complete page-space outline commands and analytical primitives for a
/// pen stroke in one pass.
pub fn build_pen_outline_and_prims(
    points: &[StrokePoint],
    mode: PenMode,
    base_width: f32,
    curve: PressureCurve,
    strength: PressureStrength,
) -> (Vec<OutlineCmd>, Vec<RenderPrim>) {
    if points.is_empty() || !base_width.is_finite() || base_width <= 0.0 {
        return (Vec::new(), Vec::new());
    }
    let mut builder = IncrementalPenBuilder::new(mode, base_width, curve, strength);
    builder.append_up_to(points);
    builder.finalize_with_prims()
}

/// Builds complete page-space outline commands for a pen stroke in one pass.
pub fn build_pen_outline(
    points: &[StrokePoint],
    mode: PenMode,
    base_width: f32,
    curve: PressureCurve,
    strength: PressureStrength,
) -> Vec<OutlineCmd> {
    build_pen_outline_and_prims(points, mode, base_width, curve, strength).0
}

/// Converts one or more page-space [`OutlineCmd`] slices into a single GPUI
/// [`Path`] filled with [`FillRule::NonZero`] at screen coordinates
/// `origin + page_pt * zoom`.
pub fn build_gpui_path_slices(
    slices: &[&[OutlineCmd]],
    origin: Point<Pixels>,
    zoom: f32,
) -> Option<Path> {
    if !zoom.is_finite() || zoom <= 0.0 {
        return None;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    if !ox.is_finite() || !oy.is_finite() {
        return None;
    }
    let total_cmds: usize = slices.iter().map(|s| s.len()).sum();
    if total_cmds == 0 {
        return None;
    }

    let mut builder = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    let map = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));
    // Matches GPUI's internal cubic-to-quadratic tolerance (`0.25` logical px)
    // in `gpui/src/path_builder.rs`: `|P3 - 3*P2 + 3*P1 - P0| / (12*sqrt(3)) <= 0.25`.
    // Threshold squared: `(0.25 * 12 * sqrt(3))^2 = (5.1961524)^2 = 27.0`.
    let quad_err_sq_limit = 27.0 / (zoom * zoom);
    let mut cur = Vec2::default();

    for slice in slices {
        for &cmd in *slice {
            match cmd {
                OutlineCmd::MoveTo(p) => {
                    cur = p;
                    builder.move_to(map(p));
                }
                OutlineCmd::LineTo(p) => {
                    cur = p;
                    builder.line_to(map(p));
                }
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                    let dx = to.x - 3.0 * ctrl_b.x + 3.0 * ctrl_a.x - cur.x;
                    let dy = to.y - 3.0 * ctrl_b.y + 3.0 * ctrl_a.y - cur.y;
                    if dx * dx + dy * dy <= quad_err_sq_limit {
                        let q = Vec2::new(
                            (3.0 * (ctrl_a.x + ctrl_b.x) - (cur.x + to.x)) * 0.25,
                            (3.0 * (ctrl_a.y + ctrl_b.y) - (cur.y + to.y)) * 0.25,
                        );
                        builder.curve_to(map(to), map(q));
                    } else {
                        builder.cubic_bezier_to(map(to), map(ctrl_a), map(ctrl_b));
                    }
                    cur = to;
                }
                OutlineCmd::Close => builder.close(),
            }
        }
    }

    builder.build().ok()
}

/// Converts a single page-space [`OutlineCmd`] slice into a GPUI [`Path`].
#[inline]
pub fn build_gpui_path(cmds: &[OutlineCmd], origin: Point<Pixels>, zoom: f32) -> Option<Path> {
    build_gpui_path_slices(&[cmds], origin, zoom)
}

/// Converts a page-space [`OutlineCmd`] slice into a GPUI [`Path`] after
/// applying a custom page-space point mapping (used for live transformed
/// previews of rotated strokes without allocating transient raster caches).
pub fn build_gpui_path_transformed(
    cmds: &[OutlineCmd],
    origin: Point<Pixels>,
    zoom: f32,
    map_page: impl Fn(Vec2) -> Vec2,
) -> Option<Path> {
    if cmds.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return None;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    if !ox.is_finite() || !oy.is_finite() {
        return None;
    }
    let mut builder = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    let map = |p: Vec2| {
        let m = map_page(p);
        point(px(ox + m.x * zoom), px(oy + m.y * zoom))
    };
    for &cmd in cmds {
        match cmd {
            OutlineCmd::MoveTo(p) => builder.move_to(map(p)),
            OutlineCmd::LineTo(p) => builder.line_to(map(p)),
            OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                builder.cubic_bezier_to(map(to), map(ctrl_a), map(ctrl_b));
            }
            OutlineCmd::Close => builder.close(),
        }
    }
    builder.build().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_all_finite(cmds: &[OutlineCmd]) {
        assert!(!cmds.is_empty());
        for &cmd in cmds {
            match cmd {
                OutlineCmd::MoveTo(p) | OutlineCmd::LineTo(p) => {
                    assert!(p.x.is_finite() && p.y.is_finite(), "non-finite {cmd:?}");
                }
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                    assert!(
                        ctrl_a.x.is_finite()
                            && ctrl_a.y.is_finite()
                            && ctrl_b.x.is_finite()
                            && ctrl_b.y.is_finite()
                            && to.x.is_finite()
                            && to.y.is_finite(),
                        "non-finite {cmd:?}"
                    );
                }
                OutlineCmd::Close => {}
            }
        }
    }

    /// Verifies positive (CW in Y-down) signed shoelace area on every closed subpath.
    fn assert_all_subpaths_cw(cmds: &[OutlineCmd]) {
        let mut poly: Vec<Vec2> = Vec::new();
        let mut subpaths = 0usize;
        for &cmd in cmds {
            match cmd {
                OutlineCmd::MoveTo(p) => {
                    poly.clear();
                    poly.push(p);
                }
                OutlineCmd::LineTo(p) => poly.push(p),
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                    // Sample midpoint + endpoint for robust area check on arcs.
                    let prev = *poly.last().unwrap();
                    let mid = Vec2::new(
                        0.125 * prev.x + 0.375 * ctrl_a.x + 0.375 * ctrl_b.x + 0.125 * to.x,
                        0.125 * prev.y + 0.375 * ctrl_a.y + 0.375 * ctrl_b.y + 0.125 * to.y,
                    );
                    poly.push(mid);
                    poly.push(to);
                }
                OutlineCmd::Close => {
                    assert!(poly.len() >= 3);
                    let mut area2 = 0.0_f64;
                    for i in 0..poly.len() {
                        let a = poly[i];
                        let b = poly[(i + 1) % poly.len()];
                        area2 += f64::from(a.x) * f64::from(b.y) - f64::from(a.y) * f64::from(b.x);
                    }
                    assert!(
                        area2 > 0.0,
                        "subpath #{subpaths} is not CW positively wound: area2={area2}"
                    );
                    subpaths += 1;
                }
            }
        }
        assert!(subpaths > 0);
    }

    #[test]
    fn bitangent_capsules_are_finite_and_strictly_cw_for_all_taper_ratios() {
        let mut cmds = Vec::new();
        // Equal radii, shrinking taper, growing taper, enclosed disk, hairpin pair.
        push_tangent_capsule(&mut cmds, 0.0, 0.0, 4.0, 20.0, 0.0, 4.0);
        push_tangent_capsule(&mut cmds, 20.0, 0.0, 6.0, 40.0, 10.0, 2.0);
        push_tangent_capsule(&mut cmds, 40.0, 10.0, 1.5, 60.0, -5.0, 5.5);
        push_tangent_capsule(&mut cmds, 60.0, -5.0, 5.0, 60.5, -5.0, 2.0);
        push_tangent_capsule(&mut cmds, 60.0, -5.0, 3.0, 40.0, -4.0, 3.0);

        assert_all_finite(&cmds);
        assert_all_subpaths_cw(&cmds);
    }

    #[test]
    fn incremental_pen_builder_matches_batch_outline_exactly_zero_shift() {
        let pts = [
            StrokePoint::new(0.0, 0.0, 0.2),
            StrokePoint::new(12.0, 4.0, 0.55),
            StrokePoint::new(26.0, 18.0, 0.9),
            StrokePoint::new(40.0, 8.0, 0.4),
            StrokePoint::new(55.0, 2.0, 0.15),
        ];

        for mode in PenMode::ALL {
            let mut inc = IncrementalPenBuilder::new(
                mode,
                4.0,
                PressureCurve::Linear,
                PressureStrength::Balanced,
            );
            for len in 1..=pts.len() {
                inc.append_up_to(&pts[..len]);
            }
            let inc_final = inc.finalize();
            let batch = build_pen_outline(
                &pts,
                mode,
                4.0,
                PressureCurve::Linear,
                PressureStrength::Balanced,
            );
            assert_eq!(
                inc_final, batch,
                "live incremental vs committed mismatch in {mode:?}"
            );
            assert_all_finite(&batch);
            assert_all_subpaths_cw(&batch);
        }
    }

    #[test]
    fn highlighter_tips_all_produce_valid_cw_geometry_for_dots_and_curves() {
        let curve = [
            StrokePoint::new(10.0, 20.0, 0.3),
            StrokePoint::new(40.0, 22.0, 0.7),
            StrokePoint::new(80.0, 35.0, 0.9),
            StrokePoint::new(120.0, 18.0, 0.5),
        ];
        let dot = [StrokePoint::new(50.0, 50.0, 0.5)];

        for tip in HighlighterTip::ALL {
            for pressure in [false, true] {
                let cmds_curve = build_highlighter_outline(
                    &curve,
                    20.0,
                    tip,
                    PressureCurve::Linear,
                    pressure,
                    PressureStrength::Balanced,
                );
                assert_all_finite(&cmds_curve);
                assert_all_subpaths_cw(&cmds_curve);

                let cmds_dot = build_highlighter_outline(
                    &dot,
                    20.0,
                    tip,
                    PressureCurve::Linear,
                    pressure,
                    PressureStrength::Balanced,
                );
                assert_all_finite(&cmds_dot);
                assert_all_subpaths_cw(&cmds_dot);
            }
        }
    }
}
