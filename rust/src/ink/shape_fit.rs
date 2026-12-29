//! Draw-and-hold shape fitting, live endpoint/vertex/rim adjustment, and
//! contextual alignment / symmetry / 90° right-angle guides (`INK-05`).
//!
//! Faithful Rust port of `src/utils/shape-fit.ts` and `src/utils/shape-guides.ts`.
//! All geometry operates in page points; visual guides scale by `1 / zoom` so
//! indicator strokes stay crisp and screen-constant at every zoom level.

use std::collections::HashSet;
use std::f32::consts::{FRAC_PI_2, PI, TAU};

use gpui::{
    FillOptions, FillRule, LineCap, LineJoin, PathBuilder, PathStyle, Pixels, Point, Rgba,
    StrokeOptions, Window, point, px,
};

use super::color_with_opacity;
use super::geometry::{OutlineCmd, PageRect, Vec2, point_to_segment_dist_sq, rotate_point};
use super::highlighter_color::resolve_gpui_highlighter_rgba;
use super::settings::HighlighterBlendMode;

/// Default corner fillet radius in page points (`main:DEFAULT_SHAPE_TOOL_SETTINGS.shapeCornerRadius`).
pub const SHAPE_DEFAULT_CORNER_RADIUS: f32 = 0.0;
/// Maximum UI slider corner fillet radius in page points (`main:properties-panel.ts`).
pub const SHAPE_MAX_CORNER_RADIUS: f32 = 48.0;
/// Cubic Bézier control-point constant for a 90° circular arc: `4/3 * (sqrt(2) - 1)`.
const SHAPE_ARC_KAPPA: f32 = 0.552_284_8;

/// Minimum stroke diagonal in page points to attempt fitting.
pub const FIT_MIN_SIZE: f32 = 10.0;
/// Minimum raw points to attempt fitting.
pub const FIT_MIN_POINTS: usize = 6;
/// Hold delay in milliseconds before snapping a stationary pen stroke.
pub const HOLD_DELAY_MS: u64 = 360;
/// Screen-space movement radius (logical px) considered "holding still".
pub const HOLD_RADIUS_PX: f32 = 8.0;
/// Minimum screen-space diagonal (logical px) required for hold recognition.
pub const HOLD_MIN_SIZE_PX: f32 = 12.0;

/// Aspect ratio range regularizing near-squares to squares and near-circles to circles.
const REGULAR_ASPECT_MIN: f32 = 0.78;
const REGULAR_ASPECT_MAX: f32 = 1.28;

/// An existing straight edge on the page used for perpendicular / collinear guides.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ReferenceEdge {
    pub a: Vec2,
    pub b: Vec2,
}

/// A recognized geometric primitive produced by draw-and-hold (`INK-05`)
/// or geometric drawing tools (including open multi-segment polylines from
/// Connect Lines).
#[derive(Clone, Debug, PartialEq)]
pub enum FittedShape {
    Line { p0: Vec2, p1: Vec2 },
    Arrow { p0: Vec2, p1: Vec2 },
    Polyline { points: Vec<Vec2> },
    Rectangle { box_rect: PageRect },
    Ellipse { cx: f32, cy: f32, rx: f32, ry: f32 },
    Polygon { points: Vec<Vec2> },
}

impl FittedShape {
    pub fn bounding_box(&self, pad: f32) -> PageRect {
        let p = pad.max(0.0);
        match self {
            Self::Line { p0, p1 } | Self::Arrow { p0, p1 } => {
                let min_x = p0.x.min(p1.x) - p;
                let min_y = p0.y.min(p1.y) - p;
                let max_x = p0.x.max(p1.x) + p;
                let max_y = p0.y.max(p1.y) + p;
                PageRect {
                    x: min_x,
                    y: min_y,
                    width: max_x - min_x,
                    height: max_y - min_y,
                }
            }
            Self::Rectangle { box_rect } => PageRect {
                x: box_rect.x - p,
                y: box_rect.y - p,
                width: box_rect.width + p * 2.0,
                height: box_rect.height + p * 2.0,
            },
            Self::Ellipse { cx, cy, rx, ry } => PageRect {
                x: cx - rx - p,
                y: cy - ry - p,
                width: rx * 2.0 + p * 2.0,
                height: ry * 2.0 + p * 2.0,
            },
            Self::Polyline { points } | Self::Polygon { points } => {
                if points.is_empty() {
                    return PageRect::default();
                }
                let mut min_x = f32::INFINITY;
                let mut min_y = f32::INFINITY;
                let mut max_x = f32::NEG_INFINITY;
                let mut max_y = f32::NEG_INFINITY;
                for pt in points {
                    min_x = min_x.min(pt.x);
                    min_y = min_y.min(pt.y);
                    max_x = max_x.max(pt.x);
                    max_y = max_y.max(pt.y);
                }
                PageRect {
                    x: min_x - p,
                    y: min_y - p,
                    width: (max_x - min_x) + p * 2.0,
                    height: (max_y - min_y) + p * 2.0,
                }
            }
        }
    }

    /// Collects vertices and edges of this shape for snapping subsequent hold-shapes.
    pub fn collect_references(&self, verts: &mut Vec<Vec2>, edges: &mut Vec<ReferenceEdge>) {
        match self {
            Self::Line { p0, p1 } | Self::Arrow { p0, p1 } => {
                verts.push(*p0);
                verts.push(*p1);
                edges.push(ReferenceEdge { a: *p0, b: *p1 });
            }
            Self::Polyline { points } => {
                verts.extend_from_slice(points);
                for w in points.windows(2) {
                    edges.push(ReferenceEdge { a: w[0], b: w[1] });
                }
            }
            Self::Rectangle { box_rect: b } => {
                let c = [
                    Vec2::new(b.x, b.y),
                    Vec2::new(b.x + b.width, b.y),
                    Vec2::new(b.x + b.width, b.y + b.height),
                    Vec2::new(b.x, b.y + b.height),
                ];
                verts.extend_from_slice(&c);
                for i in 0..4 {
                    edges.push(ReferenceEdge {
                        a: c[i],
                        b: c[(i + 1) % 4],
                    });
                }
            }
            Self::Polygon { points } if points.len() >= 3 => {
                verts.extend_from_slice(points);
                for i in 0..points.len() {
                    edges.push(ReferenceEdge {
                        a: points[i],
                        b: points[(i + 1) % points.len()],
                    });
                }
            }
            Self::Ellipse { cx, cy, rx, ry } => {
                verts.push(Vec2::new(*cx, *cy));
                verts.push(Vec2::new(cx - rx, *cy));
                verts.push(Vec2::new(cx + rx, *cy));
                verts.push(Vec2::new(*cx, cy - ry));
                verts.push(Vec2::new(*cx, cy + ry));
            }
            Self::Polygon { .. } => {}
        }
    }

    /// Whether this geometric variant represents a closed shape (not a `Line`,
    /// `Arrow`, or open `Polyline`).
    #[inline]
    pub const fn is_closed_shape(&self) -> bool {
        !matches!(
            self,
            Self::Line { .. } | Self::Arrow { .. } | Self::Polyline { .. }
        )
    }

    /// Whether this shape encloses an interior region that can be filled or highlighted.
    #[inline]
    pub fn has_interior(&self) -> bool {
        match self {
            Self::Line { .. } | Self::Arrow { .. } | Self::Polyline { .. } => false,
            Self::Rectangle { box_rect } => box_rect.width > 0.0 && box_rect.height > 0.0,
            Self::Ellipse { rx, ry, .. } => *rx > 0.0 && *ry > 0.0,
            Self::Polygon { points } => points.len() >= 3,
        }
    }

    /// Whether corner rounding applies to this shape (`Rectangle` and closed `Polygon`).
    #[inline]
    pub const fn supports_corner_radius(&self) -> bool {
        matches!(self, Self::Rectangle { .. } | Self::Polygon { .. })
    }

    /// Tests whether `pt` lies inside the closed interior of this shape (in unrotated
    /// shape-local coordinates), honoring `corner_radius` on rectangles.
    pub fn contains_interior(&self, pt: Vec2, corner_radius: f32) -> bool {
        match self {
            Self::Line { .. } | Self::Arrow { .. } | Self::Polyline { .. } => false,
            Self::Rectangle { box_rect: b } => {
                if !b.contains(pt.x, pt.y) || b.width <= 0.0 || b.height <= 0.0 {
                    return false;
                }
                let r = if corner_radius.is_finite() {
                    corner_radius
                        .max(0.0)
                        .min(b.width * 0.5)
                        .min(b.height * 0.5)
                } else {
                    0.0
                };
                if r <= 1e-4 {
                    return true;
                }
                let dx = (b.x + r - pt.x).max(0.0).max(pt.x - (b.x + b.width - r));
                let dy = (b.y + r - pt.y).max(0.0).max(pt.y - (b.y + b.height - r));
                dx * dx + dy * dy <= r * r + 1e-4
            }
            Self::Ellipse { cx, cy, rx, ry } => {
                if *rx <= 1e-4 || *ry <= 1e-4 {
                    return false;
                }
                let dx = (pt.x - cx) / rx;
                let dy = (pt.y - cy) / ry;
                dx * dx + dy * dy <= 1.0
            }
            Self::Polygon { points } if points.len() >= 3 => {
                let mut inside = false;
                let mut j = points.len() - 1;
                for i in 0..points.len() {
                    let xi = points[i].x;
                    let yi = points[i].y;
                    let xj = points[j].x;
                    let yj = points[j].y;
                    if (yi > pt.y) != (yj > pt.y)
                        && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi
                    {
                        inside = !inside;
                    }
                    j = i;
                }
                inside
            }
            Self::Polygon { .. } => false,
        }
    }

    /// Builds the closed page-space [`OutlineCmd`] contour for `Rectangle`,
    /// `Ellipse`, and `Polygon`, applying `corner_radius` to rectangles and
    /// closed polygons (`points.len() >= 3`). Returns empty for open shapes
    /// (`Line`, `Arrow`, `Polyline`).
    pub fn build_closed_outline_cmds(&self, corner_radius: f32) -> Vec<OutlineCmd> {
        match self {
            Self::Line { .. } | Self::Arrow { .. } | Self::Polyline { .. } => Vec::new(),
            Self::Rectangle { box_rect } => build_rounded_rect_outline(*box_rect, corner_radius),
            Self::Ellipse { cx, cy, rx, ry } => build_ellipse_outline(*cx, *cy, *rx, *ry),
            Self::Polygon { points } => build_rounded_polygon_outline(points, corner_radius),
        }
    }

    /// Tests whether `(x, y)` lies within `tolerance` of the shape's boundary.
    pub fn hits_boundary(&self, pt: Vec2, tolerance: f32) -> bool {
        let tol_sq = tolerance * tolerance;
        match self {
            Self::Line { p0, p1 } | Self::Arrow { p0, p1 } => {
                point_to_segment_dist_sq(pt, *p0, *p1) <= tol_sq
            }
            Self::Polyline { points } => {
                if points.len() >= 2 {
                    points
                        .windows(2)
                        .any(|w| point_to_segment_dist_sq(pt, w[0], w[1]) <= tol_sq)
                } else if points.len() == 1 {
                    pt.dist(points[0]) <= tolerance
                } else {
                    false
                }
            }
            Self::Rectangle { box_rect: b } => {
                let c = [
                    Vec2::new(b.x, b.y),
                    Vec2::new(b.x + b.width, b.y),
                    Vec2::new(b.x + b.width, b.y + b.height),
                    Vec2::new(b.x, b.y + b.height),
                ];
                (0..4).any(|i| point_to_segment_dist_sq(pt, c[i], c[(i + 1) % 4]) <= tol_sq)
            }
            Self::Polygon { points } if points.len() >= 2 => (0..points.len()).any(|i| {
                point_to_segment_dist_sq(pt, points[i], points[(i + 1) % points.len()]) <= tol_sq
            }),
            Self::Ellipse { cx, cy, rx, ry } => {
                let srx = rx.max(1.0);
                let sry = ry.max(1.0);
                let nx = (pt.x - cx) / srx;
                let ny = (pt.y - cy) / sry;
                let r_norm = nx.hypot(ny);
                if r_norm <= 1e-4 {
                    return srx.min(sry) <= tolerance;
                }
                let radial_px =
                    (r_norm - 1.0).abs() * ((nx * srx).hypot(ny * sry) / r_norm).max(srx.min(sry));
                radial_px <= tolerance
            }
            Self::Polygon { .. } => false,
        }
    }
}

/// Outline stroke dash pattern for geometric shapes (`main:ShapeAnnotation.strokeStyle`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum ShapeStrokeStyle {
    #[default]
    Solid,
    Dashed,
    Dotted,
}

impl ShapeStrokeStyle {
    pub const ALL: [Self; 3] = [Self::Solid, Self::Dashed, Self::Dotted];

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Solid => "Solid",
            Self::Dashed => "Dashed",
            Self::Dotted => "Dotted",
        }
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Solid => "solid",
            Self::Dashed => "dashed",
            Self::Dotted => "dotted",
        }
    }

    #[inline]
    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "solid" => Some(Self::Solid),
            "dashed" => Some(Self::Dashed),
            "dotted" => Some(Self::Dotted),
            _ => None,
        }
    }

    /// Returns `[dash_len, gap_len]` in page points matching `main:shapes.ts`,
    /// `main:engine.ts`, and `main:pdf-flatten.ts`, or `None` for solid strokes.
    #[inline]
    pub fn dash_pattern_pt(self, stroke_width_pt: f32) -> Option<[f32; 2]> {
        let w = if stroke_width_pt.is_finite() {
            stroke_width_pt.max(1.0)
        } else {
            2.0
        };
        match self {
            Self::Solid => None,
            Self::Dashed => Some([(w * 2.0).max(8.0), (w * 1.55).max(6.0)]),
            Self::Dotted => Some([0.1, (w * 1.85).max(5.0)]),
        }
    }

    /// Returns a screen-space GPUI dash array scaled by `zoom`, preserving crisp
    /// round dots (`LineCap::Round`) even at low zoom levels.
    #[inline]
    pub fn gpui_dash_array(self, stroke_width_pt: f32, zoom: f32) -> Option<[Pixels; 2]> {
        let [on_pt, off_pt] = self.dash_pattern_pt(stroke_width_pt)?;
        let eff_zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom
        } else {
            1.0
        };
        let on_px = match self {
            Self::Solid => return None,
            Self::Dashed => (on_pt * eff_zoom).max(1.0),
            Self::Dotted => (on_pt * eff_zoom).max(0.1),
        };
        let off_px = (off_pt * eff_zoom).max(1.0);
        Some([px(on_px), px(off_px)])
    }
}

/// Independent interior fill, corner rounding, outline visibility, stroke style,
/// and highlight-mode style for [`ShapeStroke`], aligned with `ShapeAnnotation` in `main`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapeStyle {
    /// Independent interior fill RGB (`0xRRGGBB`), or `None` for transparent.
    pub fill_color: Option<u32>,
    /// Independent interior fill opacity in `[0.0, 1.0]`.
    pub fill_opacity: f32,
    /// Corner fillet radius in page points (`>= 0.0`) for `Rectangle` and closed `Polygon`.
    pub corner_radius: f32,
    /// Borderless translucent highlighter fill composited on the highlighter layer
    /// (closed shapes only; ignored for `Line`, `Arrow`, and open `Polyline`).
    pub highlight_mode: bool,
    /// Whether closed shapes paint their outline stroke (`main:ShapeAnnotation.outline`).
    /// Ignored by open shapes (`Line`, `Arrow`, `Polyline`), suppressed in `highlight_mode`,
    /// and automatically kept visible if no interior fill would otherwise render.
    pub outline: bool,
    /// Outline stroke dash pattern (`Solid`, `Dashed`, `Dotted`, `main:ShapeAnnotation.strokeStyle`).
    pub stroke_style: ShapeStrokeStyle,
}

impl Default for ShapeStyle {
    fn default() -> Self {
        Self {
            fill_color: None,
            fill_opacity: 1.0,
            corner_radius: SHAPE_DEFAULT_CORNER_RADIUS,
            highlight_mode: false,
            outline: true,
            stroke_style: ShapeStrokeStyle::Solid,
        }
    }
}

impl ShapeStyle {
    /// Returns `true` when the interior fill is transparent (`fill_color == None`).
    #[inline]
    pub const fn is_transparent_fill(self) -> bool {
        self.fill_color.is_none()
    }

    /// Returns `true` when all scalar style fields are finite and non-negative.
    #[inline]
    pub fn is_finite(self) -> bool {
        self.fill_opacity.is_finite()
            && self.fill_opacity >= 0.0
            && self.corner_radius.is_finite()
            && self.corner_radius >= 0.0
    }

    /// Returns a clamped, sanitized copy with normalized RGB, `[0.0, 1.0]`
    /// `fill_opacity`, and non-negative `corner_radius`.
    #[inline]
    pub fn sanitized(self) -> Self {
        Self {
            fill_color: self.fill_color.map(|c| c & 0x00FF_FFFF),
            fill_opacity: if self.fill_opacity.is_finite() {
                self.fill_opacity.clamp(0.0, 1.0)
            } else {
                1.0
            },
            corner_radius: if self.corner_radius.is_finite() {
                self.corner_radius.max(0.0)
            } else {
                SHAPE_DEFAULT_CORNER_RADIUS
            },
            highlight_mode: self.highlight_mode,
            outline: self.outline,
            stroke_style: self.stroke_style,
        }
    }

    #[inline]
    pub fn with_fill_color(mut self, fill_color: Option<u32>) -> Self {
        self.fill_color = fill_color.map(|c| c & 0x00FF_FFFF);
        self
    }

    #[inline]
    pub fn with_fill_opacity(mut self, fill_opacity: f32) -> Self {
        if fill_opacity.is_finite() {
            self.fill_opacity = fill_opacity.clamp(0.0, 1.0);
        }
        self
    }

    #[inline]
    pub fn with_corner_radius(mut self, corner_radius: f32) -> Self {
        if corner_radius.is_finite() {
            self.corner_radius = corner_radius.max(0.0);
        }
        self
    }

    #[inline]
    pub const fn with_highlight_mode(mut self, highlight_mode: bool) -> Self {
        self.highlight_mode = highlight_mode;
        self
    }

    #[inline]
    pub const fn with_outline(mut self, outline: bool) -> Self {
        self.outline = outline;
        self
    }

    #[inline]
    pub const fn with_stroke_style(mut self, stroke_style: ShapeStrokeStyle) -> Self {
        self.stroke_style = stroke_style;
        self
    }

    /// Proportionally scales `corner_radius` during resize (`main:selection.ts:501`),
    /// preserving `fill_color`, `fill_opacity`, `highlight_mode`, `outline`, and `stroke_style`.
    #[inline]
    pub fn scaled(self, mean_scale: f32) -> Self {
        let mut next = self;
        if mean_scale.is_finite() && mean_scale > 0.0 && next.corner_radius.is_finite() {
            next.corner_radius = (next.corner_radius * mean_scale).max(0.0);
        }
        next
    }
}

/// Resolved canvas/loupe paint parameters for a [`ShapeStroke`] or live [`FittedShape`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapePaintSpec {
    /// Interior fill RGBA for GPUI/loupe `source-over` compositing, if filled.
    pub fill_rgba: Option<Rgba>,
    /// Outline stroke RGBA, if outlined (`None` for closed shapes in highlight mode
    /// or borderless filled shapes with `outline == false`).
    pub stroke_rgba: Option<Rgba>,
    /// Effective corner fillet radius in page points (`0.0` when unsupported).
    pub corner_radius: f32,
    /// Stroke corner join (`LineJoin::Miter` for sharp rect/polygon, `LineJoin::Round` otherwise).
    pub line_join: LineJoin,
    /// Stroke dash style (`Solid`, `Dashed`, `Dotted`).
    pub stroke_style: ShapeStrokeStyle,
    /// True when the shape belongs on the dedicated highlighter layer beneath pen & normal shapes.
    pub on_highlighter_layer: bool,
}

/// Builds a closed page-space [`OutlineCmd`] contour for a rectangle, applying
/// circular-arc cubic Bézier fillets when `corner_radius > 0` (clamped to half
/// of the shorter side, matching `main:pdf-flatten.ts:emitRoundedRectPdfPath`).
pub fn build_rounded_rect_outline(box_rect: PageRect, corner_radius: f32) -> Vec<OutlineCmd> {
    let x0 = box_rect.x;
    let y0 = box_rect.y;
    let x1 = box_rect.x + box_rect.width;
    let y1 = box_rect.y + box_rect.height;
    let r = if corner_radius.is_finite() && box_rect.width > 0.0 && box_rect.height > 0.0 {
        corner_radius
            .max(0.0)
            .min(box_rect.width * 0.5)
            .min(box_rect.height * 0.5)
    } else {
        0.0
    };
    if r <= 1e-4 {
        return vec![
            OutlineCmd::MoveTo(Vec2::new(x0, y0)),
            OutlineCmd::LineTo(Vec2::new(x1, y0)),
            OutlineCmd::LineTo(Vec2::new(x1, y1)),
            OutlineCmd::LineTo(Vec2::new(x0, y1)),
            OutlineCmd::Close,
        ];
    }
    let k = r * SHAPE_ARC_KAPPA;
    vec![
        OutlineCmd::MoveTo(Vec2::new(x0 + r, y0)),
        OutlineCmd::LineTo(Vec2::new(x1 - r, y0)),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(x1 - r + k, y0),
            ctrl_b: Vec2::new(x1, y0 + r - k),
            to: Vec2::new(x1, y0 + r),
        },
        OutlineCmd::LineTo(Vec2::new(x1, y1 - r)),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(x1, y1 - r + k),
            ctrl_b: Vec2::new(x1 - r + k, y1),
            to: Vec2::new(x1 - r, y1),
        },
        OutlineCmd::LineTo(Vec2::new(x0 + r, y1)),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(x0 + r - k, y1),
            ctrl_b: Vec2::new(x0, y1 - r + k),
            to: Vec2::new(x0, y1 - r),
        },
        OutlineCmd::LineTo(Vec2::new(x0, y0 + r)),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(x0, y0 + r - k),
            ctrl_b: Vec2::new(x0 + r - k, y0),
            to: Vec2::new(x0 + r, y0),
        },
        OutlineCmd::Close,
    ]
}

fn build_ellipse_outline(cx: f32, cy: f32, rx: f32, ry: f32) -> Vec<OutlineCmd> {
    let top = Vec2::new(cx, cy - ry);
    let right = Vec2::new(cx + rx, cy);
    let bottom = Vec2::new(cx, cy + ry);
    let left = Vec2::new(cx - rx, cy);
    vec![
        OutlineCmd::MoveTo(top),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(cx + rx * SHAPE_ARC_KAPPA, cy - ry),
            ctrl_b: Vec2::new(cx + rx, cy - ry * SHAPE_ARC_KAPPA),
            to: right,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(cx + rx, cy + ry * SHAPE_ARC_KAPPA),
            ctrl_b: Vec2::new(cx + rx * SHAPE_ARC_KAPPA, cy + ry),
            to: bottom,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(cx - rx * SHAPE_ARC_KAPPA, cy + ry),
            ctrl_b: Vec2::new(cx - rx, cy + ry * SHAPE_ARC_KAPPA),
            to: left,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(cx - rx, cy - ry * SHAPE_ARC_KAPPA),
            ctrl_b: Vec2::new(cx - rx * SHAPE_ARC_KAPPA, cy - ry),
            to: top,
        },
        OutlineCmd::Close,
    ]
}

/// Builds a closed page-space [`OutlineCmd`] contour for a polygon, filleting
/// each corner with a tangent circular-arc cubic Bézier clamped to half of each
/// adjacent edge length so adjacent fillets never overlap (`main:traceRoundedPolygon`).
pub fn build_rounded_polygon_outline(points: &[Vec2], corner_radius: f32) -> Vec<OutlineCmd> {
    if points.is_empty() {
        return Vec::new();
    }
    if points.len() == 1 {
        return vec![OutlineCmd::MoveTo(points[0])];
    }

    // Deduplicate consecutive coincident vertices (and duplicated closing vertex).
    let mut clean: Vec<Vec2> = Vec::with_capacity(points.len());
    for &p in points {
        if clean.last().is_none_or(|prev| prev.dist(p) > 1e-4) {
            clean.push(p);
        }
    }
    while clean.len() > 1 && clean[0].dist(*clean.last().unwrap()) <= 1e-4 {
        clean.pop();
    }
    if clean.len() < 2 {
        return vec![OutlineCmd::MoveTo(points[0])];
    }

    let r = if corner_radius.is_finite() {
        corner_radius.max(0.0)
    } else {
        0.0
    };
    if clean.len() < 3 || r <= 1e-4 {
        let mut cmds = Vec::with_capacity(clean.len() + 1);
        cmds.push(OutlineCmd::MoveTo(clean[0]));
        for &pt in &clean[1..] {
            cmds.push(OutlineCmd::LineTo(pt));
        }
        cmds.push(OutlineCmd::Close);
        return cmds;
    }

    let n = clean.len();
    let mut cmds = Vec::with_capacity(n * 2 + 2);
    let mut last_pos: Option<Vec2> = None;

    for i in 0..n {
        let prev = clean[(i + n - 1) % n];
        let curr = clean[i];
        let next = clean[(i + 1) % n];
        let v1 = prev.sub(curr);
        let v2 = next.sub(curr);
        let l1 = v1.len();
        let l2 = v2.len();
        if l1 <= 1e-4 || l2 <= 1e-4 {
            if cmds.is_empty() {
                cmds.push(OutlineCmd::MoveTo(curr));
            } else if last_pos.is_none_or(|lp| lp.dist(curr) > 1e-4) {
                cmds.push(OutlineCmd::LineTo(curr));
            }
            last_pos = Some(curr);
            continue;
        }
        let u1 = v1.scale(1.0 / l1);
        let u2 = v2.scale(1.0 / l2);
        let theta = u1.dot(u2).clamp(-1.0, 1.0).acos();
        if theta <= 1e-3 || (PI - theta) <= 1e-3 {
            if cmds.is_empty() {
                cmds.push(OutlineCmd::MoveTo(curr));
            } else if last_pos.is_none_or(|lp| lp.dist(curr) > 1e-4) {
                cmds.push(OutlineCmd::LineTo(curr));
            }
            last_pos = Some(curr);
            continue;
        }

        let tan_half = (theta * 0.5).tan();
        let max_t = (l1 * 0.5).min(l2 * 0.5);
        let t_dist = (r / tan_half).min(max_t);
        let r_eff = t_dist * tan_half;
        if t_dist <= 1e-4 || r_eff <= 1e-4 {
            if cmds.is_empty() {
                cmds.push(OutlineCmd::MoveTo(curr));
            } else if last_pos.is_none_or(|lp| lp.dist(curr) > 1e-4) {
                cmds.push(OutlineCmd::LineTo(curr));
            }
            last_pos = Some(curr);
            continue;
        }

        let p_start = curr.add(u1.scale(t_dist));
        let p_end = curr.add(u2.scale(t_dist));
        let sweep = PI - theta;
        let h = r_eff * (4.0 / 3.0) * (sweep * 0.25).tan();
        let ctrl_a = p_start.sub(u1.scale(h));
        let ctrl_b = p_end.sub(u2.scale(h));

        if cmds.is_empty() {
            cmds.push(OutlineCmd::MoveTo(p_start));
        } else if last_pos.is_none_or(|lp| lp.dist(p_start) > 1e-4) {
            cmds.push(OutlineCmd::LineTo(p_start));
        }
        cmds.push(OutlineCmd::CubicTo {
            ctrl_a,
            ctrl_b,
            to: p_end,
        });
        last_pos = Some(p_end);
    }
    cmds.push(OutlineCmd::Close);
    cmds
}

/// Resolves canvas/loupe paint parameters for a geometric shape with [`ShapeStyle`],
/// aligned with `main:src/annotations/engine.ts` and `main:src/annotations/tools/shapes.ts`.
pub fn resolve_shape_paint_spec(
    shape: &FittedShape,
    stroke_color: u32,
    opacity: f32,
    style: ShapeStyle,
    dark_paper: bool,
) -> ShapePaintSpec {
    let eff_opacity = if opacity.is_finite() {
        opacity.clamp(0.01, 1.0)
    } else {
        1.0
    };
    let s = style.sanitized();
    let on_highlighter_layer = shape.is_closed_shape() && s.highlight_mode;
    let corner_radius = if shape.supports_corner_radius() {
        s.corner_radius
    } else {
        0.0
    };
    let line_join = if shape.supports_corner_radius() && corner_radius <= 1e-4 {
        LineJoin::Miter
    } else {
        LineJoin::Round
    };

    if on_highlighter_layer {
        let fill_rgba = shape.has_interior().then(|| {
            let hl_base = s.fill_color.unwrap_or(stroke_color) & 0x00FF_FFFF;
            let raw_alpha = (eff_opacity * s.fill_opacity).clamp(0.05, 0.95);
            resolve_gpui_highlighter_rgba(
                hl_base,
                raw_alpha,
                dark_paper,
                HighlighterBlendMode::Multiply,
            )
        });
        return ShapePaintSpec {
            fill_rgba,
            stroke_rgba: None,
            corner_radius,
            line_join,
            stroke_style: s.stroke_style,
            on_highlighter_layer: true,
        };
    }

    let fill_rgba = if shape.has_interior() {
        s.fill_color.and_then(|rgb| {
            let eff_fill_alpha = (eff_opacity * s.fill_opacity).clamp(0.0, 1.0);
            if s.fill_opacity > 0.0 && eff_fill_alpha > 0.0 {
                let mut c = gpui::rgb(rgb & 0x00FF_FFFF);
                c.a = eff_fill_alpha;
                Some(c)
            } else {
                None
            }
        })
    } else {
        None
    };

    // Open shapes (Line, Arrow, Polyline) always paint their outline stroke.
    // Closed shapes honor `style.outline`, falling back to outlined when no
    // visible fill would render so accidental invisible shapes are prevented.
    let show_outline = !shape.is_closed_shape() || s.outline || fill_rgba.is_none();

    ShapePaintSpec {
        fill_rgba,
        stroke_rgba: show_outline
            .then(|| color_with_opacity(stroke_color & 0x00FF_FFFF, eff_opacity)),
        corner_radius,
        line_join,
        stroke_style: s.stroke_style,
        on_highlighter_layer: false,
    }
}

/// A committed geometric shape annotation created via draw-and-hold (`INK-05`)
/// or direct geometric shape tools.
#[derive(Clone, Debug, PartialEq)]
pub struct ShapeStroke {
    pub page: usize,
    pub shape: FittedShape,
    pub color: u32,
    pub width: f32,
    pub opacity: f32,
    pub style: ShapeStyle,
    pub locked: bool,
    pub rotation: f32,
}

impl ShapeStroke {
    pub fn bounding_box(&self) -> PageRect {
        self.shape.bounding_box(self.width * 0.5 + 2.0)
    }

    /// True when this shape renders in Highlight Mode (borderless translucent
    /// fill composited on the highlighter layer; closed shapes only).
    #[inline]
    pub fn is_highlight_mode(&self) -> bool {
        self.style.highlight_mode && self.shape.is_closed_shape()
    }

    /// True when this shape paints an outline stroke (`main:shapeHasOutline`),
    /// with a safety fallback preventing invisible borderless unfilled shapes.
    #[inline]
    pub fn has_outline(&self) -> bool {
        if !self.shape.is_closed_shape() {
            return true;
        }
        if self.is_highlight_mode() {
            return false;
        }
        self.style.outline || !self.has_fill()
    }

    /// Effective stroke dash style (`Solid`, `Dashed`, `Dotted`).
    #[inline]
    pub const fn effective_stroke_style(&self) -> ShapeStrokeStyle {
        self.style.stroke_style
    }

    /// True when this shape paints a visible interior fill (either Highlight Mode
    /// or non-transparent `fill_color` with `fill_opacity > 0`).
    #[inline]
    pub fn has_fill(&self) -> bool {
        if !self.shape.has_interior() {
            return false;
        }
        if self.is_highlight_mode() {
            return true;
        }
        self.style.fill_color.is_some()
            && self.style.fill_opacity.is_finite()
            && self.style.fill_opacity > 0.0
    }

    /// Effective corner fillet radius in page points (`0.0` when unsupported).
    #[inline]
    pub fn effective_corner_radius(&self) -> f32 {
        if self.shape.supports_corner_radius() && self.style.corner_radius.is_finite() {
            self.style.corner_radius.max(0.0)
        } else {
            0.0
        }
    }

    /// Base RGB (`0xRRGGBB`) used to calibrate Highlight Mode paint:
    /// prefers `style.fill_color` when non-transparent, falling back to stroke `color`.
    #[inline]
    pub fn resolved_highlight_base_color(&self) -> u32 {
        self.style.fill_color.unwrap_or(self.color) & 0x00FF_FFFF
    }

    /// Raw highlighter density in `[0.05, 0.95]` (`opacity * fill_opacity`).
    #[inline]
    pub fn resolved_highlight_alpha(&self) -> f32 {
        let op = if self.opacity.is_finite() {
            self.opacity.clamp(0.01, 1.0)
        } else {
            1.0
        };
        let fill_op = if self.style.fill_opacity.is_finite() {
            self.style.fill_opacity.clamp(0.0, 1.0)
        } else {
            1.0
        };
        (op * fill_op).clamp(0.05, 0.95)
    }

    /// Resolves the GPUI/loupe paint plan for this shape on `dark_paper`.
    #[inline]
    pub fn resolve_paint_spec(&self, dark_paper: bool) -> ShapePaintSpec {
        resolve_shape_paint_spec(
            &self.shape,
            self.color,
            self.opacity,
            self.style,
            dark_paper,
        )
    }

    pub fn contains(&self, x: f32, y: f32) -> bool {
        let bbox = self.bounding_box();
        let pt = if self.rotation.abs() > 1e-6 {
            rotate_point(Vec2::new(x, y), bbox.center(), -self.rotation)
        } else {
            Vec2::new(x, y)
        };
        if self.has_fill()
            && self
                .shape
                .contains_interior(pt, self.effective_corner_radius())
        {
            return true;
        }
        let tol = if self.has_outline() {
            (self.width * 0.5).max(3.0)
        } else {
            3.0
        };
        self.shape.hits_boundary(pt, tol)
    }

    /// Collects vertices and edges of this shape rotated into page space.
    pub fn collect_references(&self, verts: &mut Vec<Vec2>, edges: &mut Vec<ReferenceEdge>) {
        let v_start = verts.len();
        let e_start = edges.len();
        self.shape.collect_references(verts, edges);
        if self.rotation.is_finite() && self.rotation.abs() > 1e-6 {
            let center = self.bounding_box().center();
            for v in &mut verts[v_start..] {
                *v = rotate_point(*v, center, self.rotation);
            }
            for e in &mut edges[e_start..] {
                e.a = rotate_point(e.a, center, self.rotation);
                e.b = rotate_point(e.b, center, self.rotation);
            }
        }
    }

    /// Maps an unrotated shape point through this shape's committed rotation
    /// and an optional live rotation preview `(pivot, delta)`.
    #[inline]
    pub fn map_paint_point(
        &self,
        pt: Vec2,
        preview_pivot: Option<Vec2>,
        preview_delta: f32,
    ) -> Vec2 {
        map_shape_point_for_paint(
            pt,
            self.bounding_box().center(),
            self.rotation,
            preview_pivot,
            preview_delta,
        )
    }

    /// Creates a copy of this shape with an updated RGB color (`0xRRGGBB`),
    /// preserving geometry, width, opacity, lock state, and rotation.
    pub fn with_color(&self, color: u32) -> Self {
        let mut next = self.clone();
        next.color = color & 0x00FF_FFFF;
        next
    }

    /// Creates a copy of this shape with an updated stroke width (`0.5..=120.0`),
    /// preserving geometry, color, opacity, lock state, and rotation.
    pub fn with_width(&self, width: f32) -> Self {
        let mut next = self.clone();
        if width.is_finite() {
            next.width = width.clamp(0.5, 120.0);
        }
        next
    }

    /// Creates a copy of this shape with an updated opacity (`0.01..=1.0`),
    /// preserving geometry, color, width, lock state, and rotation.
    pub fn with_opacity(&self, opacity: f32) -> Self {
        let mut next = self.clone();
        if opacity.is_finite() {
            next.opacity = opacity.clamp(0.01, 1.0);
        }
        next
    }

    /// Creates a copy of this shape with an updated [`ShapeStyle`], preserving
    /// geometry, color, width, opacity, lock state, and rotation.
    pub fn with_style(&self, style: ShapeStyle) -> Self {
        let mut next = self.clone();
        next.style = style.sanitized();
        next
    }

    /// Creates a copy of this shape with an updated interior fill color
    /// (`Some(0xRRGGBB)` or `None` for transparent).
    pub fn with_fill_color(&self, fill_color: Option<u32>) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_fill_color(fill_color);
        next
    }

    /// Creates a copy of this shape with an updated independent fill opacity (`0.0..=1.0`).
    pub fn with_fill_opacity(&self, fill_opacity: f32) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_fill_opacity(fill_opacity);
        next
    }

    /// Creates a copy of this shape with an updated corner fillet radius (`>= 0.0`).
    pub fn with_corner_radius(&self, corner_radius: f32) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_corner_radius(corner_radius);
        next
    }

    /// Creates a copy of this shape with an updated Highlight Mode flag.
    pub fn with_highlight_mode(&self, highlight_mode: bool) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_highlight_mode(highlight_mode);
        next
    }

    /// Creates a copy of this shape with an updated `outline` visibility flag.
    pub fn with_outline(&self, outline: bool) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_outline(outline);
        next
    }

    /// Creates a copy of this shape with an updated [`ShapeStrokeStyle`].
    pub fn with_stroke_style(&self, stroke_style: ShapeStrokeStyle) -> Self {
        let mut next = self.clone();
        next.style = next.style.with_stroke_style(stroke_style);
        next
    }

    pub fn paint(&self, origin: Point<Pixels>, zoom: f32, dark_paper: bool, window: &mut Window) {
        self.paint_full_style_preview(
            origin,
            zoom,
            self.color,
            self.width,
            self.opacity,
            self.style,
            dark_paper,
            window,
        );
    }

    /// Paints this shape using `preview_color` without mutating committed state.
    pub fn paint_color_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        preview_color: u32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        self.paint_full_style_preview(
            origin,
            zoom,
            preview_color,
            self.width,
            self.opacity,
            self.style,
            dark_paper,
            window,
        );
    }

    /// Paints this shape using live preview `(color, width, opacity)` without
    /// mutating committed state.
    #[allow(clippy::too_many_arguments)]
    pub fn paint_style_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        preview_color: u32,
        preview_width: f32,
        preview_opacity: f32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        self.paint_full_style_preview(
            origin,
            zoom,
            preview_color,
            preview_width,
            preview_opacity,
            self.style,
            dark_paper,
            window,
        );
    }

    /// Paints this shape using live preview `(color, width, opacity, style)`
    /// without mutating committed state.
    #[allow(clippy::too_many_arguments)]
    pub fn paint_full_style_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        preview_color: u32,
        preview_width: f32,
        preview_opacity: f32,
        preview_style: ShapeStyle,
        dark_paper: bool,
        window: &mut Window,
    ) {
        let eff_width = if preview_width.is_finite() {
            preview_width.clamp(0.5, 120.0)
        } else {
            self.width
        };
        let eff_opacity = if preview_opacity.is_finite() {
            preview_opacity.clamp(0.01, 1.0)
        } else {
            self.opacity
        };
        let own_center = self.bounding_box().center();
        let own_rot = self.rotation;
        paint_fitted_shape_styled_transformed(
            &self.shape,
            preview_color & 0x00FF_FFFF,
            eff_width,
            eff_opacity,
            preview_style,
            dark_paper,
            origin,
            zoom,
            window,
            |p| map_shape_point_for_paint(p, own_center, own_rot, None, 0.0),
        );
    }

    /// Paints a live rotated preview of this shape around `pivot` by `delta`
    /// radians without mutating committed geometry.
    pub fn paint_rotated_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        pivot: Vec2,
        delta: f32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        if !pivot.x.is_finite() || !pivot.y.is_finite() || !delta.is_finite() {
            return;
        }
        if delta.abs() <= 1e-6 {
            self.paint(origin, zoom, dark_paper, window);
            return;
        }
        let own_center = self.bounding_box().center();
        let own_rot = self.rotation;
        paint_fitted_shape_styled_transformed(
            &self.shape,
            self.color,
            self.width,
            self.opacity,
            self.style,
            dark_paper,
            origin,
            zoom,
            window,
            |p| map_shape_point_for_paint(p, own_center, own_rot, Some(pivot), delta),
        );
    }
}

/// Active handle controlled while continuing to drag after draw-and-hold snaps.
#[derive(Clone, Debug, PartialEq)]
pub enum HoldAdjustHandle {
    LineEnd {
        moving_p1: bool,
        anchor: Vec2,
    },
    ArrowEnd {
        moving_p1: bool,
        anchor: Vec2,
    },
    PolygonVertex {
        vertex_index: usize,
        base_points: Vec<Vec2>,
        from_rectangle: bool,
    },
    EllipseRim {
        anchor_opposite: Vec2,
        base_rx: f32,
        base_ry: f32,
        was_circle: bool,
    },
}

/// Visual guide kind rendered during live hold-to-shape adjustment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShapeGuideLineKind {
    Alignment,
    Symmetry,
}

/// Screen-constant dashed contextual guide line in page coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapeGuideLine {
    pub from: Vec2,
    pub to: Vec2,
    pub kind: ShapeGuideLineKind,
}

/// Small interior 90° right-angle corner indicator.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RightAngleMarker {
    pub vertex: Vec2,
    pub dir_a: Vec2,
    pub dir_b: Vec2,
    pub size_px: f32,
}

/// Active contextual guides for live draw-and-hold adjustment.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ShapeAdjustmentGuides {
    pub lines: Vec<ShapeGuideLine>,
    pub right_angles: Vec<RightAngleMarker>,
}

impl ShapeAdjustmentGuides {
    pub fn is_empty(&self) -> bool {
        self.lines.is_empty() && self.right_angles.is_empty()
    }
}

/// Options governing live hold-and-drag shape adjustment.
#[derive(Clone, Copy, Debug, Default)]
pub struct HoldAdjustOptions<'a> {
    pub keep_aspect: bool,
    pub snap_angle_15: bool,
    pub gentle_axis_snap: bool,
    pub reference_edges: &'a [ReferenceEdge],
    pub reference_vertices: &'a [Vec2],
    pub zoom: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HoldAdjustResult {
    pub shape: FittedShape,
    pub guides: ShapeAdjustmentGuides,
}

pub fn path_length(points: &[Vec2]) -> f32 {
    points.windows(2).map(|w| w[0].dist(w[1])).sum()
}

/// Arc-length resamples `points` to exactly `n` evenly spaced samples.
pub fn resample_points(points: &[Vec2], n: usize) -> Vec<Vec2> {
    if points.is_empty() || n == 0 {
        return Vec::new();
    }
    if points.len() == 1 || n == 1 {
        return vec![points[0]; n];
    }
    let total = path_length(points);
    if total <= 1e-5 {
        return vec![points[0]; n];
    }
    let step = total / (n - 1) as f32;
    let mut out = Vec::with_capacity(n);
    out.push(points[0]);
    let mut acc = 0.0_f32;
    let mut prev = points[0];
    for &cur in &points[1..] {
        if out.len() >= n {
            break;
        }
        let mut seg = prev.dist(cur);
        while acc + seg >= step && out.len() < n && seg > 1e-6 {
            let t = (step - acc) / seg;
            let p = prev.lerp(cur, t);
            out.push(p);
            prev = p;
            seg = prev.dist(cur);
            acc = 0.0;
        }
        acc += seg;
        prev = cur;
    }
    let last = *points.last().unwrap();
    while out.len() < n {
        out.push(last);
    }
    out
}

fn points_bbox(points: &[Vec2]) -> PageRect {
    if points.is_empty() {
        return PageRect::default();
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &p in points {
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x);
        max_y = max_y.max(p.y);
    }
    PageRect {
        x: min_x,
        y: min_y,
        width: max_x - min_x,
        height: max_y - min_y,
    }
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

fn polygon_area(points: &[Vec2]) -> f32 {
    signed_polygon_area(points).abs()
}

fn polygon_perimeter(poly: &[Vec2]) -> f32 {
    if poly.len() < 2 {
        return 0.0;
    }
    (0..poly.len())
        .map(|i| poly[i].dist(poly[(i + 1) % poly.len()]))
        .sum()
}

/// Ramer-Douglas-Peucker simplification.
pub fn rdp(points: &[Vec2], eps: f32) -> Vec<Vec2> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let first = points[0];
    let last = *points.last().unwrap();
    let mut max_dist = 0.0_f32;
    let mut index = 0usize;
    for (i, &p) in points.iter().enumerate().take(points.len() - 1).skip(1) {
        let d = perpendicular_distance(p, first, last);
        if d > max_dist {
            max_dist = d;
            index = i;
        }
    }
    if max_dist > eps {
        let mut left = rdp(&points[..=index], eps);
        let right = rdp(&points[index..], eps);
        left.pop();
        left.extend(right);
        left
    } else {
        vec![first, last]
    }
}

fn merge_corners(corners: &[Vec2], diag: f32) -> Vec<Vec2> {
    let slice = if corners.len() > 1 && corners[0].dist(*corners.last().unwrap()) < 0.09 * diag {
        &corners[..corners.len() - 1]
    } else {
        corners
    };
    let mut merged: Vec<Vec2> = Vec::with_capacity(slice.len());
    for &p in slice {
        if let Some(prev) = merged.last_mut()
            && p.dist(*prev) < 0.07 * diag
        {
            *prev = prev.lerp(p, 0.5);
            continue;
        }
        merged.push(p);
    }
    if merged.len() > 1 && merged[0].dist(*merged.last().unwrap()) < 0.07 * diag {
        merged.pop();
    }
    merged
}

fn prune_collinear_vertices(poly: &[Vec2], threshold_deg: f32) -> Vec<Vec2> {
    let mut pts = poly.to_vec();
    let min_cos = ((180.0 - threshold_deg) * PI / 180.0).cos();
    let mut changed = true;
    while changed && pts.len() > 3 {
        changed = false;
        let mut worst_idx: Option<usize> = None;
        let mut worst_dot = -2.0_f32;
        let n = pts.len();
        for i in 0..n {
            let prev = pts[(i + n - 1) % n];
            let curr = pts[i];
            let next = pts[(i + 1) % n];
            let u = curr.sub(prev);
            let v = next.sub(curr);
            let lu = u.len();
            let lv = v.len();
            if lu < 1e-4 || lv < 1e-4 {
                worst_idx = Some(i);
                break;
            }
            let dot = u.dot(v) / (lu * lv);
            if dot > min_cos && dot > worst_dot {
                worst_dot = dot;
                worst_idx = Some(i);
            }
        }
        if let Some(idx) = worst_idx {
            pts.remove(idx);
            changed = true;
        }
    }
    pts
}

fn polygon_fit_error(raw: &[Vec2], poly: &[Vec2]) -> f32 {
    if poly.len() < 2 || raw.is_empty() {
        return f32::INFINITY;
    }
    let mut sum = 0.0_f32;
    for &p in raw {
        let mut best_sq = f32::INFINITY;
        for i in 0..poly.len() {
            let d_sq = point_to_segment_dist_sq(p, poly[i], poly[(i + 1) % poly.len()]);
            if d_sq < best_sq {
                best_sq = d_sq;
            }
        }
        sum += best_sq.sqrt();
    }
    sum / raw.len() as f32
}

fn adaptive_corners(pts: &[Vec2], diag: f32) -> Vec<Vec2> {
    let mut best = prune_collinear_vertices(&merge_corners(&rdp(pts, 0.03 * diag), diag), 156.0);
    for factor in [0.045, 0.06, 0.08, 0.1, 0.125] {
        if best.len() <= 3 {
            break;
        }
        let cand = prune_collinear_vertices(&merge_corners(&rdp(pts, factor * diag), diag), 152.0);
        if cand.len() >= 3
            && cand.len() < best.len()
            && polygon_fit_error(pts, &cand) / diag <= 0.145
        {
            best = cand;
        }
    }
    best
}

fn regularize_rectangle_box(b: PageRect) -> PageRect {
    let w = b.width.max(4.0);
    let h = b.height.max(4.0);
    let aspect = w / h;
    if (REGULAR_ASPECT_MIN..=REGULAR_ASPECT_MAX).contains(&aspect) {
        let side = (w + h) * 0.5;
        let cx = b.x + w * 0.5;
        let cy = b.y + h * 0.5;
        PageRect {
            x: cx - side * 0.5,
            y: cy - side * 0.5,
            width: side,
            height: side,
        }
    } else {
        PageRect {
            x: b.x,
            y: b.y,
            width: w,
            height: h,
        }
    }
}

fn regularize_ellipse(cx: f32, cy: f32, rx: f32, ry: f32) -> FittedShape {
    let srx = rx.max(4.0);
    let sry = ry.max(4.0);
    let aspect = srx / sry;
    if (REGULAR_ASPECT_MIN..=REGULAR_ASPECT_MAX).contains(&aspect) {
        let r = (srx + sry) * 0.5;
        FittedShape::Ellipse {
            cx,
            cy,
            rx: r,
            ry: r,
        }
    } else {
        FittedShape::Ellipse {
            cx,
            cy,
            rx: srx,
            ry: sry,
        }
    }
}

fn snap_endpoint_near_axis(anchor: Vec2, target: Vec2, max_deg: f32) -> Vec2 {
    let dx = target.x - anchor.x;
    let dy = target.y - anchor.y;
    let len = dx.hypot(dy);
    if len < 4.0 {
        return target;
    }
    let angle = dy.atan2(dx);
    let snapped = (angle / FRAC_PI_2).round() * FRAC_PI_2;
    let diff_deg = (angle - snapped).abs() * 180.0 / PI;
    if diff_deg <= max_deg {
        Vec2::new(
            anchor.x + snapped.cos() * len,
            anchor.y + snapped.sin() * len,
        )
    } else {
        target
    }
}

fn snap_endpoint_15deg(anchor: Vec2, target: Vec2) -> Vec2 {
    let dx = target.x - anchor.x;
    let dy = target.y - anchor.y;
    let len = dx.hypot(dy);
    if len < 1e-3 {
        return target;
    }
    let step = PI / 12.0;
    let angle = (dy.atan2(dx) / step).round() * step;
    Vec2::new(anchor.x + angle.cos() * len, anchor.y + angle.sin() * len)
}

fn regularize_triangle(tri: &[Vec2]) -> Vec<Vec2> {
    let mut out = tri.to_vec();
    for i in 0..3 {
        let j = (i + 1) % 3;
        let dx = out[j].x - out[i].x;
        let dy = out[j].y - out[i].y;
        if dx.hypot(dy) < 8.0 {
            continue;
        }
        let angle_deg = dy.atan2(dx).abs() * 180.0 / PI;
        if angle_deg <= 4.5 || (angle_deg - 180.0).abs() <= 4.5 {
            let avg_y = (out[i].y + out[j].y) * 0.5;
            out[i].y = avg_y;
            out[j].y = avg_y;
            break;
        }
        if (angle_deg - 90.0).abs() <= 4.5 {
            let avg_x = (out[i].x + out[j].x) * 0.5;
            out[i].x = avg_x;
            out[j].x = avg_x;
            break;
        }
    }
    out
}

fn trim_overshoot_loop(pts: &[Vec2], diag: f32) -> (Vec<Vec2>, f32) {
    let n = pts.len();
    let direct_closure = pts[0].dist(pts[n - 1]) / diag;
    if direct_closure < 0.14 || n < 12 {
        return (pts.to_vec(), direct_closure);
    }
    let mut best_dist = pts[0].dist(pts[n - 1]);
    let mut best_end = n - 1;
    let tail_start = (n as f32 * 0.72) as usize;
    for (i, &p) in pts.iter().enumerate().skip(tail_start) {
        let d = pts[0].dist(p);
        if d < best_dist {
            best_dist = d;
            best_end = i;
        }
    }
    let trimmed_closure = best_dist / diag;
    if trimmed_closure < direct_closure * 0.65
        && trimmed_closure < 0.28
        && best_end >= (n as f32 * 0.74) as usize
    {
        (resample_points(&pts[..=best_end], 32), trimmed_closure)
    } else {
        (pts.to_vec(), direct_closure)
    }
}

/// Classifies a freehand stroke into a geometric primitive, or returns `None`
/// if the stroke should remain freehand ink (`INK-05`).
pub fn fit_stroke(raw: &[Vec2]) -> Option<FittedShape> {
    if raw.len() < FIT_MIN_POINTS {
        return None;
    }
    let bbox = points_bbox(raw);
    let diag = bbox.width.hypot(bbox.height);
    if !diag.is_finite() || diag < FIT_MIN_SIZE {
        return None;
    }

    let pts = resample_points(raw, 32);
    let len = path_length(&pts);
    if len <= 1e-4 {
        return None;
    }
    let first = pts[0];
    let last = *pts.last().unwrap();
    let end_dist = first.dist(last);
    let raw_closure = end_dist / diag;

    // --- Line / Arrow ---
    let mut dev_sum = 0.0_f32;
    let mut max_dev = 0.0_f32;
    for &p in &pts {
        let d = perpendicular_distance(p, first, last);
        dev_sum += d;
        max_dev = max_dev.max(d);
    }
    let mean_dev = dev_sum / pts.len() as f32;
    if raw_closure > 0.22 && mean_dev / diag < 0.095 && max_dev / diag < 0.24 {
        if len / end_dist.max(1.0) > 1.16 {
            let mut apex = last;
            let mut max_d = end_dist;
            for &p in raw {
                let d = first.dist(p);
                if d > max_d {
                    max_d = d;
                    apex = p;
                }
            }
            let p1 = snap_endpoint_near_axis(first, apex, 4.5);
            return Some(FittedShape::Arrow { p0: first, p1 });
        }
        let p1 = snap_endpoint_near_axis(first, last, 4.5);
        return Some(FittedShape::Line { p0: first, p1 });
    }

    // --- Closed-ish strokes ---
    let (loop_pts, closure) = trim_overshoot_loop(&pts, diag);
    if closure >= 0.36 {
        return None;
    }

    let loop_box = points_bbox(&loop_pts);
    let loop_diag = loop_box.width.hypot(loop_box.height).max(1.0);
    let loop_len = path_length(&loop_pts);
    let box_perim = 2.0 * (loop_box.width + loop_box.height);
    if box_perim > 0.0 && loop_len / box_perim > 1.95 {
        return None;
    }

    let box_cx = loop_box.x + loop_box.width * 0.5;
    let box_cy = loop_box.y + loop_box.height * 0.5;
    let rx = (loop_box.width * 0.5).max(1.0);
    let ry = (loop_box.height * 0.5).max(1.0);
    let aspect = rx / ry;

    let inv_n = 1.0 / loop_pts.len() as f32;
    let cx: f32 = loop_pts.iter().map(|p| p.x).sum::<f32>() * inv_n;
    let cy: f32 = loop_pts.iter().map(|p| p.y).sum::<f32>() * inv_n;
    let mean_r: f32 = loop_pts
        .iter()
        .map(|p| (p.x - cx).hypot(p.y - cy))
        .sum::<f32>()
        * inv_n;

    let mut circ_var = 0.0_f32;
    let mut ellip_var = 0.0_f32;
    for &p in &loop_pts {
        let dr = (p.x - cx).hypot(p.y - cy) - mean_r;
        circ_var += dr * dr;
        let er = ((p.x - box_cx) / rx).hypot((p.y - box_cy) / ry) - 1.0;
        ellip_var += er * er;
    }
    circ_var = (circ_var * inv_n).sqrt() / mean_r.max(1.0);
    ellip_var = (ellip_var * inv_n).sqrt();

    let area = polygon_area(&loop_pts);
    let ellipse_area_ratio = area / (PI * rx * ry).max(1.0);
    let box_area_ratio = area / (loop_box.width * loop_box.height).max(1.0);

    let band = 0.11 * loop_diag;
    let near_edge = loop_pts
        .iter()
        .filter(|p| {
            let dx = (p.x - loop_box.x).min(loop_box.x + loop_box.width - p.x);
            let dy = (p.y - loop_box.y).min(loop_box.y + loop_box.height - p.y);
            dx.min(dy) <= band
        })
        .count();
    let near_edge_fraction = near_edge as f32 * inv_n;

    let corner_threshold = 0.105 * loop_diag;
    let box_corners = [
        Vec2::new(loop_box.x, loop_box.y),
        Vec2::new(loop_box.x + loop_box.width, loop_box.y),
        Vec2::new(loop_box.x + loop_box.width, loop_box.y + loop_box.height),
        Vec2::new(loop_box.x, loop_box.y + loop_box.height),
    ];
    let hit_corners = box_corners
        .iter()
        .filter(|&&bc| loop_pts.iter().any(|&p| p.dist(bc) <= corner_threshold))
        .count();

    let is_elliptical =
        aspect > 0.28 && aspect < 3.6 && ellipse_area_ratio > 0.64 && ellipse_area_ratio < 1.24;

    // 1. Clean circles & ovals
    let strong_circle =
        circ_var < 0.13 && is_elliptical && hit_corners < 3 && box_area_ratio < 0.87;
    let strong_ellipse =
        ellip_var < 0.12 && is_elliptical && hit_corners < 3 && box_area_ratio < 0.86;
    if strong_circle || strong_ellipse {
        return Some(regularize_ellipse(box_cx, box_cy, rx, ry));
    }

    // 2. Crisp squares & rectangles
    if (near_edge_fraction > 0.62 && box_area_ratio > 0.78)
        || (hit_corners >= 3 && near_edge_fraction > 0.52 && box_area_ratio > 0.72)
    {
        return Some(FittedShape::Rectangle {
            box_rect: regularize_rectangle_box(loop_box),
        });
    }

    // 3. Adaptive corners for triangles / polygons
    let simp = adaptive_corners(&loop_pts, loop_diag);
    let fit_err = polygon_fit_error(&loop_pts, &simp) / loop_diag;
    let simp_perim = polygon_perimeter(&simp);
    let length_ratio = if simp_perim > 0.0 {
        loop_len / simp_perim
    } else {
        f32::INFINITY
    };

    if fit_err > 0.18 || length_ratio > 1.75 {
        if (circ_var < 0.21 || ellip_var < 0.18) && is_elliptical {
            return Some(regularize_ellipse(box_cx, box_cy, rx, ry));
        }
        return None;
    }

    // 4. Triangles
    if simp.len() == 3 {
        return Some(FittedShape::Polygon {
            points: regularize_triangle(&simp),
        });
    }

    // 5. Loose circles & ovals
    if (circ_var < 0.21 || ellip_var < 0.17) && is_elliptical && hit_corners < 4 {
        return Some(regularize_ellipse(box_cx, box_cy, rx, ry));
    }

    // 6. Second-chance rectangle / square
    if simp.len() >= 4 && box_area_ratio > 0.74 && near_edge_fraction > 0.44 {
        return Some(FittedShape::Rectangle {
            box_rect: regularize_rectangle_box(loop_box),
        });
    }

    // 7. Clean polygons (4..=6 vertices)
    if (4..=6).contains(&simp.len()) && fit_err <= 0.15 {
        return Some(FittedShape::Polygon { points: simp });
    }

    None
}

/// Determines which endpoint / vertex / opposite rim handle corresponds to the
/// held stylus tip so continuing to drag adjusts that part live.
pub fn resolve_hold_adjust_handle(shape: &FittedShape, tip_pt: Vec2) -> HoldAdjustHandle {
    match shape {
        FittedShape::Line { p0, p1 } => {
            if tip_pt.dist(*p1) <= tip_pt.dist(*p0) {
                HoldAdjustHandle::LineEnd {
                    moving_p1: true,
                    anchor: *p0,
                }
            } else {
                HoldAdjustHandle::LineEnd {
                    moving_p1: false,
                    anchor: *p1,
                }
            }
        }
        FittedShape::Arrow { p0, .. } => HoldAdjustHandle::ArrowEnd {
            moving_p1: true,
            anchor: *p0,
        },
        FittedShape::Rectangle { box_rect: b } => {
            let corners = vec![
                Vec2::new(b.x, b.y),
                Vec2::new(b.x + b.width, b.y),
                Vec2::new(b.x + b.width, b.y + b.height),
                Vec2::new(b.x, b.y + b.height),
            ];
            let best_idx = corners
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, c)| tip_pt.dist(**a).total_cmp(&tip_pt.dist(**c)))
                .map_or(2, |(i, _)| i);
            HoldAdjustHandle::PolygonVertex {
                vertex_index: best_idx,
                base_points: corners,
                from_rectangle: true,
            }
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            let dx = tip_pt.x - cx;
            let dy = tip_pt.y - cy;
            let ang = if dx.hypot(dy) > 1e-3 {
                dy.atan2(dx)
            } else {
                0.0
            };
            let rim = Vec2::new(cx + ang.cos() * rx, cy + ang.sin() * ry);
            let anchor_opposite = Vec2::new(2.0 * cx - rim.x, 2.0 * cy - rim.y);
            let was_circle = (rx - ry).abs() <= (rx.max(*ry) * 0.02).max(1.5);
            HoldAdjustHandle::EllipseRim {
                anchor_opposite,
                base_rx: *rx,
                base_ry: *ry,
                was_circle,
            }
        }
        FittedShape::Polygon { points } | FittedShape::Polyline { points } => {
            let best_idx = points
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, c)| tip_pt.dist(**a).total_cmp(&tip_pt.dist(**c)))
                .map_or(points.len().saturating_sub(1), |(i, _)| i);
            HoldAdjustHandle::PolygonVertex {
                vertex_index: best_idx,
                base_points: points.clone(),
                from_rectangle: false,
            }
        }
    }
}

/// Returns the current page-space coordinate of the active held vertex / tip
/// controlled by `handle` (port of `getFittedShapeActiveTip` in
/// `src/utils/shape-fit.ts`).
pub fn get_fitted_shape_active_tip(shape: &FittedShape, handle: &HoldAdjustHandle) -> Vec2 {
    match (shape, handle) {
        (FittedShape::Line { p0, p1 }, HoldAdjustHandle::LineEnd { moving_p1, .. })
        | (FittedShape::Arrow { p0, p1 }, HoldAdjustHandle::ArrowEnd { moving_p1, .. }) => {
            if *moving_p1 {
                *p1
            } else {
                *p0
            }
        }
        (
            FittedShape::Polygon { points } | FittedShape::Polyline { points },
            HoldAdjustHandle::PolygonVertex { vertex_index, .. },
        ) => points
            .get(*vertex_index)
            .or_else(|| points.last())
            .copied()
            .unwrap_or_default(),
        (
            FittedShape::Rectangle { box_rect: b },
            HoldAdjustHandle::PolygonVertex { vertex_index, .. },
        ) => {
            let corners = [
                Vec2::new(b.x, b.y),
                Vec2::new(b.x + b.width, b.y),
                Vec2::new(b.x + b.width, b.y + b.height),
                Vec2::new(b.x, b.y + b.height),
            ];
            corners[*vertex_index.min(&3)]
        }
        (
            FittedShape::Ellipse { cx, cy, .. },
            HoldAdjustHandle::EllipseRim {
                anchor_opposite, ..
            },
        ) => Vec2::new(2.0 * cx - anchor_opposite.x, 2.0 * cy - anchor_opposite.y),
        _ => Vec2::default(),
    }
}

/// Magnetically snaps `pt` to a nearby existing shape vertex (`11 / zoom`) or
/// reference edge segment (`9 / zoom`), matching `snapToVertex` in legacy
/// `src/input/pointer-handler.ts`.
fn snap_point_to_references(
    pt: Vec2,
    ref_verts: &[Vec2],
    ref_edges: &[ReferenceEdge],
    zoom: f32,
) -> Option<Vec2> {
    let eff_zoom = zoom.max(0.25);
    let vertex_tol = 11.0 / eff_zoom;
    let mut best_vert: Option<(Vec2, f32)> = None;
    for &v in ref_verts {
        let d = pt.dist(v);
        if d <= vertex_tol && best_vert.is_none_or(|(_, bd)| d < bd) {
            best_vert = Some((v, d));
        }
    }
    if let Some((v, _)) = best_vert {
        return Some(v);
    }

    let edge_tol = 9.0 / eff_zoom;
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
    best_edge.map(|(p, _)| p)
}

/// Evaluates initial magnetic anchor/tip snapping and contextual guides right
/// when draw-and-hold fires, before the user moves the pointer further.
///
/// Mirrors legacy `onHoldFire` in `src/input/pointer-handler.ts`:
/// - Locks a Line/Arrow anchor onto a touching reference vertex/edge.
/// - Snaps the fitted active tip onto any touching reference vertex/edge.
/// - Evaluates contextual guides (horizontal/vertical alignment, perpendicular
///   90° to reference edges, interior rectangle/triangle 90° markers, symmetry
///   axes) using the fitted active tip while leaving arbitrary non-aligned
///   shapes uncluttered (zero spurious guides).
pub fn evaluate_initial_hold_fit_and_guides(
    mut fit: FittedShape,
    mut handle: HoldAdjustHandle,
    ref_edges: &[ReferenceEdge],
    ref_verts: &[Vec2],
    zoom: f32,
) -> (FittedShape, HoldAdjustHandle, ShapeAdjustmentGuides) {
    let eff_zoom = zoom.max(0.25);

    // 1. If a line/arrow started right on an existing vertex/edge, lock its anchor onto it.
    match (&mut fit, &mut handle) {
        (FittedShape::Line { p0, p1 }, HoldAdjustHandle::LineEnd { moving_p1, anchor })
        | (FittedShape::Arrow { p0, p1 }, HoldAdjustHandle::ArrowEnd { moving_p1, anchor }) => {
            if let Some(snapped_anchor) =
                snap_point_to_references(*anchor, ref_verts, ref_edges, eff_zoom)
            {
                *anchor = snapped_anchor;
                if *moving_p1 {
                    *p0 = snapped_anchor;
                } else {
                    *p1 = snapped_anchor;
                }
            }
        }
        _ => {}
    }

    // 2. Evaluate active fitted tip (magnetically snapped to reference vertex/edge if touching).
    let active_tip = get_fitted_shape_active_tip(&fit, &handle);
    let snapped_tip = snap_point_to_references(active_tip, ref_verts, ref_edges, eff_zoom);
    let target_tip = snapped_tip.unwrap_or(active_tip);

    let adj = adjust_fitted_shape_with_guides(
        &fit,
        &handle,
        target_tip,
        HoldAdjustOptions {
            keep_aspect: false,
            snap_angle_15: false,
            gentle_axis_snap: snapped_tip.is_none(),
            reference_edges: ref_edges,
            reference_vertices: ref_verts,
            zoom: eff_zoom,
        },
    );

    // Preserve fitted shape geometry unless a line/arrow or magnetic vertex/edge snap refined it.
    let final_shape = if snapped_tip.is_some()
        || matches!(fit, FittedShape::Line { .. } | FittedShape::Arrow { .. })
    {
        adj.shape
    } else {
        fit
    };
    (final_shape, handle, adj.guides)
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

fn is_axis_aligned_rect(points: &[Vec2], tol: f32) -> bool {
    if points.len() != 4 {
        return false;
    }
    let b = points_bbox(points);
    if b.width < 4.0 || b.height < 4.0 {
        return false;
    }
    for i in 0..4 {
        let a = points[i];
        let next = points[(i + 1) % 4];
        let horiz = (a.y - next.y).abs() <= tol && (a.x - next.x).abs() >= 3.0;
        let vert = (a.x - next.x).abs() <= tol && (a.y - next.y).abs() >= 3.0;
        if !horiz && !vert {
            return false;
        }
    }
    let e0_h = (points[0].y - points[1].y).abs() <= tol;
    let e1_h = (points[1].y - points[2].y).abs() <= tol;
    e0_h != e1_h
}

fn collect_interior_right_angles(
    points: &[Vec2],
    active_indices: &HashSet<usize>,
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

/// Live-adjusts a snapped draw-and-hold shape as the user continues dragging
/// before lifting, emitting contextual alignment, symmetry, and 90° guides (`INK-05`).
pub fn adjust_fitted_shape_with_guides(
    shape: &FittedShape,
    handle: &HoldAdjustHandle,
    target_pt: Vec2,
    opts: HoldAdjustOptions<'_>,
) -> HoldAdjustResult {
    let zoom = opts.zoom.max(0.25);
    let align_tol = 5.5 / zoom;
    let mut guides = ShapeAdjustmentGuides::default();

    // --- 1. Line & Arrow ---
    if let (
        FittedShape::Line { .. } | FittedShape::Arrow { .. },
        HoldAdjustHandle::LineEnd { moving_p1, anchor }
        | HoldAdjustHandle::ArrowEnd { moving_p1, anchor },
    ) = (shape, handle)
    {
        let anchor = *anchor;
        let is_arrow = matches!(shape, FittedShape::Arrow { .. });
        let mut next = target_pt;
        let raw_dx = next.x - anchor.x;
        let raw_dy = next.y - anchor.y;
        let len = raw_dx.hypot(raw_dy);
        let raw_angle = raw_dy.atan2(raw_dx);

        let mut snapped_cardinal = false;
        let mut snapped_collinear = false;
        let mut snapped_perp: Option<f32> = None;

        if len >= 8.0 {
            if opts.snap_angle_15 {
                next = snap_endpoint_15deg(anchor, next);
                snapped_cardinal =
                    (next.x - anchor.x).abs() <= 0.25 || (next.y - anchor.y).abs() <= 0.25;
            } else if opts.gentle_axis_snap {
                // Priority 1: Perpendicular (90°) to nearby reference edge.
                let perp_tol = 4.0 * PI / 180.0;
                let near_tol = (18.0 / zoom).max(10.0);
                let mut best_perp = perp_tol;
                let mut best_angle = 0.0_f32;
                let mut best_ref_angle = 0.0_f32;
                let mut hit_perp = false;
                for edge in opts.reference_edges {
                    let ed = edge.b.sub(edge.a);
                    if ed.len() < 8.0 {
                        continue;
                    }
                    if point_to_segment_dist_sq(anchor, edge.a, edge.b).sqrt() > near_tol {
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
                } else {
                    // Priority 2: Collinear with existing reference edge.
                    let col_tol = 3.5 * PI / 180.0;
                    let mut best_col = col_tol;
                    let mut col_ang = 0.0_f32;
                    for edge in opts.reference_edges {
                        let ed = edge.b.sub(edge.a);
                        if ed.len() < 8.0
                            || perpendicular_distance(anchor, edge.a, edge.b) > 6.0 / zoom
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
                        // Priority 3: Horizontal/vertical straight-line snap.
                        let card = (raw_angle / FRAC_PI_2).round() * FRAC_PI_2;
                        let card_deg = normalize_angle_rad(raw_angle - card).abs() * 180.0 / PI;
                        if card_deg <= 3.8 {
                            next = if card.sin().abs() < 0.5 {
                                Vec2::new(
                                    anchor.x + if raw_dx >= 0.0 { len } else { -len },
                                    anchor.y,
                                )
                            } else {
                                Vec2::new(
                                    anchor.x,
                                    anchor.y + if raw_dy >= 0.0 { len } else { -len },
                                )
                            };
                            snapped_cardinal = true;
                        } else {
                            // Priority 4: Align with reference vertices.
                            let mut align_x: Option<Vec2> = None;
                            let mut align_y: Option<Vec2> = None;
                            let mut best_dx = align_tol;
                            let mut best_dy = align_tol;
                            for &rv in opts.reference_vertices {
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
            }
        }

        let fd = next.sub(anchor);
        let flen = fd.len();
        if flen >= 8.0 {
            let ext = (22.0 / zoom).max(flen * 0.22);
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

        let (p0, p1) = if *moving_p1 {
            (anchor, next)
        } else {
            (next, anchor)
        };
        return HoldAdjustResult {
            shape: if is_arrow {
                FittedShape::Arrow { p0, p1 }
            } else {
                FittedShape::Line { p0, p1 }
            },
            guides,
        };
    }

    // --- 2. Polygon / Triangle / Rectangle ---
    if let HoldAdjustHandle::PolygonVertex {
        vertex_index,
        base_points,
        from_rectangle,
    } = handle
    {
        let n = base_points.len();
        if n < 3 {
            return HoldAdjustResult {
                shape: shape.clone(),
                guides,
            };
        }
        let k = (*vertex_index).min(n - 1);
        let mut points = base_points.clone();
        let prev_idx = (k + n - 1) % n;
        let next_idx = (k + 1) % n;
        let p_prev = points[prev_idx];
        let p_next = points[next_idx];
        let mut v = target_pt;
        let mut aligned_x: Option<Vec2> = None;
        let mut aligned_y: Option<Vec2> = None;

        if opts.snap_angle_15 {
            v = snap_endpoint_15deg(p_prev, v);
        } else if opts.gentle_axis_snap {
            let mut locked_x = false;
            let mut locked_y = false;

            for ref_pt in [p_prev, p_next] {
                let dx = v.x - ref_pt.x;
                let dy = v.y - ref_pt.y;
                if dx.hypot(dy) < 10.0 / zoom {
                    continue;
                }
                let ang_deg = dy.atan2(dx).abs() * 180.0 / PI;
                if !locked_y
                    && (ang_deg <= 3.8 || (ang_deg - 180.0).abs() <= 3.8 || dy.abs() <= align_tol)
                {
                    v.y = ref_pt.y;
                    locked_y = true;
                }
                if !locked_x && ((ang_deg - 90.0).abs() <= 3.8 || dx.abs() <= align_tol) {
                    v.x = ref_pt.x;
                    locked_x = true;
                }
            }

            // Symmetry snap for triangles and quads.
            if !(locked_x && locked_y) {
                if n == 3 {
                    let base = p_next.sub(p_prev);
                    let base_len = base.len();
                    if base_len >= 12.0 {
                        let u = Vec2::new(base.x / base_len, base.y / base_len);
                        let nrm = Vec2::new(-u.y, u.x);
                        let mid = p_prev.lerp(p_next, 0.5);
                        let off = v.sub(mid).dot(u);
                        let sym_tol = (6.0 / zoom).max(base_len * 0.045);
                        if off.abs() <= sym_tol {
                            let mut proj = v.sub(mid).dot(nrm);
                            let eq_h = 3.0_f32.sqrt() * 0.5 * base_len;
                            if (proj.abs() - eq_h).abs() <= 6.0 / zoom {
                                proj = eq_h.copysign(proj);
                            }
                            v = Vec2::new(mid.x + nrm.x * proj, mid.y + nrm.y * proj);
                            locked_x = true;
                            locked_y = true;
                        }
                    }
                } else if n == 4 {
                    let opp = points[(k + 2) % 4];
                    let sym_tol = 7.0 / zoom;
                    let c1 = reflect_across_perp_bisector(p_prev, p_next, opp);
                    let c2 = reflect_across_perp_bisector(p_next, p_prev, opp);
                    if v.dist(c1) <= sym_tol {
                        v = c1;
                        locked_x = true;
                        locked_y = true;
                    } else if v.dist(c2) <= sym_tol {
                        v = c2;
                        locked_x = true;
                        locked_y = true;
                    }
                }
            }

            // 90° right-angle snap at P, N, or V (Thales circle).
            if !(locked_x && locked_y) {
                let right_tol_deg = 3.5;
                let pp = points[(prev_idx + n - 1) % n];
                let nn = points[(next_idx + 1) % n];

                let mut perp_p: Option<(Vec2, Vec2)> = None;
                let pp_v = pp.sub(p_prev);
                let vp_len = v.dist(p_prev);
                if pp_v.len() >= 12.0 && vp_len >= 14.0 / zoom {
                    let dot = (v.sub(p_prev).dot(pp_v) / (vp_len * pp_v.len())).clamp(-1.0, 1.0);
                    if (dot.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                        perp_p =
                            Some((p_prev, Vec2::new(-pp_v.y / pp_v.len(), pp_v.x / pp_v.len())));
                    }
                }
                let mut perp_n: Option<(Vec2, Vec2)> = None;
                let nn_v = nn.sub(p_next);
                let vn_len = v.dist(p_next);
                if nn_v.len() >= 12.0 && vn_len >= 14.0 / zoom {
                    let dot = (v.sub(p_next).dot(nn_v) / (vn_len * nn_v.len())).clamp(-1.0, 1.0);
                    if (dot.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                        perp_n =
                            Some((p_next, Vec2::new(-nn_v.y / nn_v.len(), nn_v.x / nn_v.len())));
                    }
                }
                match (perp_p, perp_n) {
                    (Some((o1, d1)), Some((o2, d2))) => {
                        if let Some(hit) = intersect_lines(o1, d1, o2, d2)
                            && hit.dist(v) <= 24.0 / zoom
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
                    (None, None) if vp_len >= 14.0 / zoom && vn_len >= 14.0 / zoom => {
                        let dot_v =
                            (p_prev.sub(v).dot(p_next.sub(v)) / (vp_len * vn_len)).clamp(-1.0, 1.0);
                        if (dot_v.acos() * 180.0 / PI - 90.0).abs() <= right_tol_deg {
                            let mid_pn = p_prev.lerp(p_next, 0.5);
                            let r = p_prev.dist(p_next) * 0.5;
                            let dm = v.dist(mid_pn);
                            if r >= 8.0 && dm > 1e-3 {
                                v = Vec2::new(
                                    mid_pn.x + ((v.x - mid_pn.x) / dm) * r,
                                    mid_pn.y + ((v.y - mid_pn.y) / dm) * r,
                                );
                                locked_x = true;
                                locked_y = true;
                            }
                        }
                    }
                    _ => {}
                }
            }

            if !locked_x || !locked_y {
                let mut best_dx = align_tol;
                let mut best_dy = align_tol;
                for &rv in opts.reference_vertices {
                    if !locked_x && (v.x - rv.x).abs() < best_dx {
                        best_dx = (v.x - rv.x).abs();
                        aligned_x = Some(rv);
                    }
                    if !locked_y && (v.y - rv.y).abs() < best_dy {
                        best_dy = (v.y - rv.y).abs();
                        aligned_y = Some(rv);
                    }
                }
                if let Some(rv) = aligned_x {
                    v.x = rv.x;
                }
                if let Some(rv) = aligned_y {
                    v.y = rv.y;
                }
            }
        }

        points[k] = v;

        let edge_ext = 18.0 / zoom;
        for ref_pt in [p_prev, p_next] {
            if ref_pt.dist(v) >= 10.0 / zoom
                && ((v.y - ref_pt.y).abs() <= 0.3 || (v.x - ref_pt.x).abs() <= 0.3)
            {
                let (from, to) = extend_guide_segment(ref_pt, v, edge_ext);
                guides.lines.push(ShapeGuideLine {
                    from,
                    to,
                    kind: ShapeGuideLineKind::Alignment,
                });
            }
        }
        if let Some(rv) = aligned_x {
            guides.lines.push(ShapeGuideLine {
                from: rv,
                to: v,
                kind: ShapeGuideLineKind::Alignment,
            });
        }
        if let Some(rv) = aligned_y {
            guides.lines.push(ShapeGuideLine {
                from: rv,
                to: v,
                kind: ShapeGuideLineKind::Alignment,
            });
        }
        guides
            .lines
            .extend(collect_polygon_symmetry_axes(&points, zoom));
        let active_set = HashSet::from([prev_idx, k, next_idx]);
        guides
            .right_angles
            .extend(collect_interior_right_angles(&points, &active_set, 1.2));

        let next_shape = if matches!(shape, FittedShape::Polyline { .. }) {
            FittedShape::Polyline { points }
        } else if *from_rectangle && is_axis_aligned_rect(&points, 0.35) {
            FittedShape::Rectangle {
                box_rect: points_bbox(&points),
            }
        } else {
            FittedShape::Polygon { points }
        };
        return HoldAdjustResult {
            shape: next_shape,
            guides,
        };
    }

    // --- 3. Circle & Ellipse ---
    if let (
        FittedShape::Ellipse { .. },
        HoldAdjustHandle::EllipseRim {
            anchor_opposite,
            base_rx,
            base_ry,
            was_circle,
        },
    ) = (shape, handle)
    {
        let anchor = *anchor_opposite;
        let mut tip = target_pt;
        let dx = tip.x - anchor.x;
        let dy = tip.y - anchor.y;
        let dist = dx.hypot(dy).max(8.0);

        if *was_circle || opts.keep_aspect {
            let mut aligned = false;
            if opts.gentle_axis_snap {
                let ang_deg = dy.atan2(dx).abs() * 180.0 / PI;
                if ang_deg <= 3.8 || (ang_deg - 180.0).abs() <= 3.8 {
                    tip = Vec2::new(anchor.x + if dx >= 0.0 { dist } else { -dist }, anchor.y);
                    aligned = true;
                } else if (ang_deg - 90.0).abs() <= 3.8 {
                    tip = Vec2::new(anchor.x, anchor.y + if dy >= 0.0 { dist } else { -dist });
                    aligned = true;
                }
            }
            let cx = (anchor.x + tip.x) * 0.5;
            let cy = (anchor.y + tip.y) * 0.5;
            let r = dist * 0.5;
            if aligned {
                let (from, to) = extend_guide_segment(anchor, tip, 14.0 / zoom);
                guides.lines.push(ShapeGuideLine {
                    from,
                    to,
                    kind: ShapeGuideLineKind::Symmetry,
                });
            }
            return HoldAdjustResult {
                shape: FittedShape::Ellipse {
                    cx,
                    cy,
                    rx: r,
                    ry: r,
                },
                guides,
            };
        }

        let cx = (anchor.x + tip.x) * 0.5;
        let cy = (anchor.y + tip.y) * 0.5;
        let base_ratio = *base_rx / base_ry.max(4.0);
        let mut rx = ((tip.x - anchor.x).abs() * 0.5).max(4.0);
        let mut ry = ((tip.y - anchor.y).abs() * 0.5).max(4.0);
        if rx < 6.0 && ry >= 6.0 {
            rx = (ry * base_ratio).max(4.0);
        }
        if ry < 6.0 && rx >= 6.0 {
            ry = (rx / base_ratio.max(0.2)).max(4.0);
        }
        let max_r = rx.max(ry);
        if opts.gentle_axis_snap && max_r >= 10.0 && (rx - ry).abs() / max_r <= 0.05 {
            let r = (rx + ry) * 0.5;
            rx = r;
            ry = r;
            guides.lines.push(ShapeGuideLine {
                from: Vec2::new(cx - r, cy),
                to: Vec2::new(cx + r, cy),
                kind: ShapeGuideLineKind::Symmetry,
            });
            guides.lines.push(ShapeGuideLine {
                from: Vec2::new(cx, cy - r),
                to: Vec2::new(cx, cy + r),
                kind: ShapeGuideLineKind::Symmetry,
            });
        }
        return HoldAdjustResult {
            shape: FittedShape::Ellipse { cx, cy, rx, ry },
            guides,
        };
    }

    HoldAdjustResult {
        shape: shape.clone(),
        guides,
    }
}

/// Maps an unrotated shape coordinate through its own committed `own_rotation`
/// around `own_center`, then optionally through a live group/single preview
/// rotation `preview_delta` around `preview_pivot`.
#[inline]
pub fn map_shape_point_for_paint(
    pt: Vec2,
    own_center: Vec2,
    own_rotation: f32,
    preview_pivot: Option<Vec2>,
    preview_delta: f32,
) -> Vec2 {
    let p0 = if own_rotation.is_finite() && own_rotation.abs() > 1e-6 {
        rotate_point(pt, own_center, own_rotation)
    } else {
        pt
    };
    match preview_pivot {
        Some(pivot)
            if pivot.x.is_finite()
                && pivot.y.is_finite()
                && preview_delta.is_finite()
                && preview_delta.abs() > 1e-6 =>
        {
            rotate_point(p0, pivot, preview_delta)
        }
        _ => p0,
    }
}

/// Paints a [`FittedShape`] into GPUI at `(origin + page_pt * zoom)` with default [`ShapeStyle`].
pub fn paint_fitted_shape(
    shape: &FittedShape,
    color_rgb: u32,
    width_pt: f32,
    opacity: f32,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    paint_fitted_shape_styled_transformed(
        shape,
        color_rgb,
        width_pt,
        opacity,
        ShapeStyle::default(),
        false,
        origin,
        zoom,
        window,
        |p| p,
    );
}

/// Paints a [`FittedShape`] into GPUI at `(origin + page_pt * zoom)` with explicit [`ShapeStyle`].
#[allow(clippy::too_many_arguments)]
pub fn paint_fitted_shape_styled(
    shape: &FittedShape,
    color_rgb: u32,
    width_pt: f32,
    opacity: f32,
    style: ShapeStyle,
    dark_paper: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    paint_fitted_shape_styled_transformed(
        shape,
        color_rgb,
        width_pt,
        opacity,
        style,
        dark_paper,
        origin,
        zoom,
        window,
        |p| p,
    );
}

/// Paints a [`FittedShape`] into GPUI after mapping every page-space vertex and
/// Bézier control point through `transform_pt`, using default [`ShapeStyle`].
#[allow(clippy::too_many_arguments)]
pub fn paint_fitted_shape_transformed(
    shape: &FittedShape,
    color_rgb: u32,
    width_pt: f32,
    opacity: f32,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
    transform_pt: impl Fn(Vec2) -> Vec2,
) {
    paint_fitted_shape_styled_transformed(
        shape,
        color_rgb,
        width_pt,
        opacity,
        ShapeStyle::default(),
        false,
        origin,
        zoom,
        window,
        transform_pt,
    );
}

fn append_outline_cmds_to_builder(
    builder: &mut PathBuilder,
    cmds: &[OutlineCmd],
    map: &impl Fn(Vec2) -> Point<Pixels>,
) {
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
}

/// Paints a [`FittedShape`] into GPUI with full [`ShapeStyle`] (independent fill,
/// fill opacity, corner rounding, and Highlight Mode) after mapping every
/// page-space vertex and Bézier control point through `transform_pt`.
#[allow(clippy::too_many_arguments)]
pub fn paint_fitted_shape_styled_transformed(
    shape: &FittedShape,
    color_rgb: u32,
    width_pt: f32,
    opacity: f32,
    style: ShapeStyle,
    dark_paper: bool,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
    transform_pt: impl Fn(Vec2) -> Vec2,
) {
    if !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let map = |p: Vec2| {
        let q = transform_pt(p);
        point(px(ox + q.x * zoom), px(oy + q.y * zoom))
    };
    let spec = resolve_shape_paint_spec(shape, color_rgb, opacity, style, dark_paper);
    let stroke_w = (width_pt * zoom).max(0.9);
    let make_stroke_builder = |line_join: LineJoin, stroke_style: ShapeStrokeStyle| {
        let builder = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: stroke_w,
            line_cap: LineCap::Round,
            line_join,
            miter_limit: 4.0,
        }));
        if let Some(dash) = stroke_style.gpui_dash_array(width_pt, zoom) {
            builder.dash_array(&dash)
        } else {
            builder
        }
    };

    match shape {
        FittedShape::Line { p0, p1 } => {
            let Some(stroke_rgba) = spec.stroke_rgba else {
                return;
            };
            let mut builder = make_stroke_builder(LineJoin::Round, spec.stroke_style);
            builder.move_to(map(*p0));
            builder.line_to(map(*p1));
            if let Ok(path) = builder.build() {
                window.paint_path(path, stroke_rgba);
            }
        }
        FittedShape::Polyline { points } => {
            if points.len() < 2 {
                return;
            }
            let Some(stroke_rgba) = spec.stroke_rgba else {
                return;
            };
            let mut builder = make_stroke_builder(LineJoin::Round, spec.stroke_style);
            builder.move_to(map(points[0]));
            for &p in &points[1..] {
                builder.line_to(map(p));
            }
            if let Ok(path) = builder.build() {
                window.paint_path(path, stroke_rgba);
            }
        }
        FittedShape::Arrow { p0, p1 } => {
            let Some(stroke_rgba) = spec.stroke_rgba else {
                return;
            };
            let d = p1.sub(*p0);
            let len = d.len();
            let head_wings = (len > 1e-3).then(|| {
                let head_len = (width_pt * 4.5).clamp(10.0, (len * 0.45).max(10.0));
                let ang = d.y.atan2(d.x);
                let wing = 28.0 * PI / 180.0;
                let left = Vec2::new(
                    p1.x - head_len * (ang - wing).cos(),
                    p1.y - head_len * (ang - wing).sin(),
                );
                let right = Vec2::new(
                    p1.x - head_len * (ang + wing).cos(),
                    p1.y - head_len * (ang + wing).sin(),
                );
                (left, right)
            });

            if spec.stroke_style == ShapeStrokeStyle::Solid {
                let mut builder = make_stroke_builder(LineJoin::Round, ShapeStrokeStyle::Solid);
                builder.move_to(map(*p0));
                builder.line_to(map(*p1));
                if let Some((left, right)) = head_wings {
                    builder.move_to(map(left));
                    builder.line_to(map(*p1));
                    builder.line_to(map(right));
                }
                if let Ok(path) = builder.build() {
                    window.paint_path(path, stroke_rgba);
                }
            } else {
                // Dashed/dotted shaft with solid arrowhead wings (`main:shapes.ts`, `engine.ts`).
                let mut shaft = make_stroke_builder(LineJoin::Round, spec.stroke_style);
                shaft.move_to(map(*p0));
                shaft.line_to(map(*p1));
                if let Ok(path) = shaft.build() {
                    window.paint_path(path, stroke_rgba);
                }
                if let Some((left, right)) = head_wings {
                    let mut head = make_stroke_builder(LineJoin::Round, ShapeStrokeStyle::Solid);
                    head.move_to(map(left));
                    head.line_to(map(*p1));
                    head.line_to(map(right));
                    if let Ok(path) = head.build() {
                        window.paint_path(path, stroke_rgba);
                    }
                }
            }
        }
        FittedShape::Rectangle { .. }
        | FittedShape::Ellipse { .. }
        | FittedShape::Polygon { .. } => {
            let cmds = shape.build_closed_outline_cmds(spec.corner_radius);
            if cmds.is_empty() {
                return;
            }
            if let Some(fill_rgba) = spec.fill_rgba {
                let mut fill_builder =
                    PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
                        fill_rule: FillRule::NonZero,
                    }));
                append_outline_cmds_to_builder(&mut fill_builder, &cmds, &map);
                if let Ok(path) = fill_builder.build() {
                    window.paint_path(path, fill_rgba);
                }
            }
            if let Some(stroke_rgba) = spec.stroke_rgba {
                let mut stroke_builder = make_stroke_builder(spec.line_join, spec.stroke_style);
                append_outline_cmds_to_builder(&mut stroke_builder, &cmds, &map);
                if let Ok(path) = stroke_builder.build() {
                    window.paint_path(path, stroke_rgba);
                }
            }
        }
    }
}

/// Paints screen-constant contextual draw-and-hold guides (dashed alignment,
/// violet symmetry axes, and interior 90° corner indicators) (`INK-05`).
pub fn paint_shape_guides(
    guides: &ShapeAdjustmentGuides,
    origin: Point<Pixels>,
    zoom: f32,
    window: &mut Window,
) {
    if guides.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    let map = |p: Vec2| point(px(ox + p.x * zoom), px(oy + p.y * zoom));

    for line in &guides.lines {
        let dash = match line.kind {
            ShapeGuideLineKind::Symmetry => [px(5.0), px(3.5)],
            ShapeGuideLineKind::Alignment => [px(4.0), px(3.5)],
        };
        let (color, width) = match line.kind {
            ShapeGuideLineKind::Symmetry => (gpui::rgba(0x8b5cf6d9), 1.3),
            ShapeGuideLineKind::Alignment => (gpui::rgba(0x0ea5e9d9), 1.2),
        };

        // White contrast halo underneath.
        let mut halo = PathBuilder::default()
            .with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 2.3,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }))
            .dash_array(&dash);
        halo.move_to(map(line.from));
        halo.line_to(map(line.to));
        if let Ok(path) = halo.build() {
            window.paint_path(path, gpui::rgba(0xffffffb8));
        }

        let mut stroke = PathBuilder::default()
            .with_style(PathStyle::Stroke(StrokeOptions {
                line_width: width,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }))
            .dash_array(&dash);
        stroke.move_to(map(line.from));
        stroke.line_to(map(line.to));
        if let Ok(path) = stroke.build() {
            window.paint_path(path, color);
        }
    }

    for ra in &guides.right_angles {
        let s = ra.size_px / zoom;
        let pa = Vec2::new(ra.vertex.x + ra.dir_a.x * s, ra.vertex.y + ra.dir_a.y * s);
        let p_corner = Vec2::new(
            ra.vertex.x + (ra.dir_a.x + ra.dir_b.x) * s,
            ra.vertex.y + (ra.dir_a.y + ra.dir_b.y) * s,
        );
        let pb = Vec2::new(ra.vertex.x + ra.dir_b.x * s, ra.vertex.y + ra.dir_b.y * s);

        let mut fill_path = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));
        fill_path.move_to(map(ra.vertex));
        fill_path.line_to(map(pa));
        fill_path.line_to(map(p_corner));
        fill_path.line_to(map(pb));
        fill_path.close();
        if let Ok(path) = fill_path.build() {
            window.paint_path(path, gpui::rgba(0x0ea5e924));
        }

        let mut halo = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 2.4,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        halo.move_to(map(pa));
        halo.line_to(map(p_corner));
        halo.line_to(map(pb));
        if let Ok(path) = halo.build() {
            window.paint_path(path, gpui::rgba(0xffffffd9));
        }

        let mut bracket = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 1.35,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        bracket.move_to(map(pa));
        bracket.line_to(map(p_corner));
        bracket.line_to(map(pb));
        if let Ok(path) = bracket.build() {
            window.paint_path(path, gpui::rgb(0x0ea5e9));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_line_arrow_rectangle_circle_triangle_and_rejects_scribble() {
        // 1. Nearly horizontal line -> snapped exact horizontal.
        let line_pts: Vec<Vec2> = (0..20)
            .map(|i| Vec2::new(10.0 + i as f32 * 8.0, 50.0 + (i as f32 * 0.1)))
            .collect();
        match fit_stroke(&line_pts) {
            Some(FittedShape::Line { p0, p1 }) => {
                assert!((p0.y - p1.y).abs() < 1e-3);
                assert!((p1.x - p0.x) > 120.0);
            }
            other => panic!("expected Line, got {other:?}"),
        }

        // 2. Arrow with hook back at tip.
        let mut arrow_pts: Vec<Vec2> = (0..18)
            .map(|i| Vec2::new(10.0 + i as f32 * 8.0, 100.0))
            .collect();
        arrow_pts.push(Vec2::new(125.0, 92.0));
        arrow_pts.push(Vec2::new(146.0, 100.0));
        arrow_pts.push(Vec2::new(125.0, 108.0));
        assert!(matches!(
            fit_stroke(&arrow_pts),
            Some(FittedShape::Arrow { .. })
        ));

        // 3. Hand-drawn circle -> regularized exact circle.
        let circle_pts: Vec<Vec2> = (0..=40)
            .map(|i| {
                let a = (i as f32 / 40.0) * TAU;
                Vec2::new(120.0 + a.cos() * 48.0, 140.0 + a.sin() * 52.0)
            })
            .collect();
        match fit_stroke(&circle_pts) {
            Some(FittedShape::Ellipse { rx, ry, .. }) => {
                assert!(
                    (rx - ry).abs() < 1e-4,
                    "near-circle should regularize: {rx} vs {ry}"
                );
            }
            other => panic!("expected Ellipse/Circle, got {other:?}"),
        }

        // 4. Hand-drawn near-square -> regularized exact square.
        let mut rect_pts = Vec::new();
        for i in 0..10 {
            rect_pts.push(Vec2::new(20.0 + i as f32 * 10.0, 20.0));
        }
        for i in 0..10 {
            rect_pts.push(Vec2::new(110.0, 20.0 + i as f32 * 9.5));
        }
        for i in 0..10 {
            rect_pts.push(Vec2::new(110.0 - i as f32 * 10.0, 105.5));
        }
        for i in 0..=10 {
            rect_pts.push(Vec2::new(20.0, 105.5 - i as f32 * 9.5));
        }
        match fit_stroke(&rect_pts) {
            Some(FittedShape::Rectangle { box_rect }) => {
                assert!((box_rect.width - box_rect.height).abs() < 1e-3);
            }
            other => panic!("expected Rectangle/Square, got {other:?}"),
        }

        // 5. Triangle.
        let mut tri_pts = Vec::new();
        let verts = [
            Vec2::new(100.0, 20.0),
            Vec2::new(160.0, 120.0),
            Vec2::new(40.0, 122.0),
        ];
        for e in 0..3 {
            let a = verts[e];
            let b = verts[(e + 1) % 3];
            for s in 0..10 {
                tri_pts.push(a.lerp(b, s as f32 / 10.0));
            }
        }
        tri_pts.push(verts[0]);
        match fit_stroke(&tri_pts) {
            Some(FittedShape::Polygon { points }) => {
                assert_eq!(points.len(), 3);
            }
            other => panic!("expected 3-vertex Polygon, got {other:?}"),
        }

        // 6. Wild scribble stays ink (returns None).
        let scribble: Vec<Vec2> = (0..80)
            .map(|i| {
                let t = i as f32;
                Vec2::new(50.0 + (t * 0.9).sin() * 40.0, 50.0 + (t * 1.7).cos() * 40.0)
            })
            .collect();
        assert_eq!(fit_stroke(&scribble), None);
    }

    #[test]
    fn hold_adjust_emits_alignment_symmetry_and_right_angle_guides() {
        let line = FittedShape::Line {
            p0: Vec2::new(20.0, 50.0),
            p1: Vec2::new(140.0, 50.0),
        };
        let handle = resolve_hold_adjust_handle(&line, Vec2::new(140.0, 50.0));
        // Dragging nearly horizontal triggers cardinal alignment guide.
        let res = adjust_fitted_shape_with_guides(
            &line,
            &handle,
            Vec2::new(180.0, 52.0),
            HoldAdjustOptions {
                gentle_axis_snap: true,
                zoom: 1.0,
                ..Default::default()
            },
        );
        assert!(!res.guides.lines.is_empty());
        assert_eq!(res.guides.lines[0].kind, ShapeGuideLineKind::Alignment);

        // Dragging triangle apex near midpoint triggers symmetry guide.
        let tri = FittedShape::Polygon {
            points: vec![
                Vec2::new(40.0, 120.0),
                Vec2::new(140.0, 120.0),
                Vec2::new(92.0, 40.0),
            ],
        };
        let tri_handle = resolve_hold_adjust_handle(&tri, Vec2::new(92.0, 40.0));
        let tri_res = adjust_fitted_shape_with_guides(
            &tri,
            &tri_handle,
            Vec2::new(91.0, 35.0),
            HoldAdjustOptions {
                gentle_axis_snap: true,
                zoom: 1.0,
                ..Default::default()
            },
        );
        assert!(
            tri_res
                .guides
                .lines
                .iter()
                .any(|g| g.kind == ShapeGuideLineKind::Symmetry),
            "expected symmetry guide, got {:?}",
            tri_res.guides
        );

        // Dragging rectangle corner stays 90° right-angled and emits right-angle markers.
        let rect = FittedShape::Rectangle {
            box_rect: PageRect {
                x: 20.0,
                y: 20.0,
                width: 100.0,
                height: 80.0,
            },
        };
        let rect_handle = resolve_hold_adjust_handle(&rect, Vec2::new(120.0, 100.0));
        let rect_res = adjust_fitted_shape_with_guides(
            &rect,
            &rect_handle,
            Vec2::new(120.0, 100.0),
            HoldAdjustOptions {
                gentle_axis_snap: true,
                zoom: 1.0,
                ..Default::default()
            },
        );
        assert!(
            !rect_res.guides.right_angles.is_empty(),
            "expected interior 90° markers"
        );
    }

    #[test]
    fn shape_stroke_paint_and_preview_rotate_all_variants_and_match_after_release() {
        let pivot = Vec2::new(200.0, 200.0);
        let delta = std::f32::consts::FRAC_PI_2;
        let samples = vec![
            (
                FittedShape::Line {
                    p0: Vec2::new(100.0, 80.0),
                    p1: Vec2::new(180.0, 80.0),
                },
                vec![Vec2::new(100.0, 80.0), Vec2::new(180.0, 80.0)],
            ),
            (
                FittedShape::Arrow {
                    p0: Vec2::new(90.0, 120.0),
                    p1: Vec2::new(170.0, 120.0),
                },
                vec![Vec2::new(90.0, 120.0), Vec2::new(170.0, 120.0)],
            ),
            (
                FittedShape::Polyline {
                    points: vec![
                        Vec2::new(95.0, 130.0),
                        Vec2::new(155.0, 130.0),
                        Vec2::new(155.0, 180.0),
                    ],
                },
                vec![
                    Vec2::new(95.0, 130.0),
                    Vec2::new(155.0, 130.0),
                    Vec2::new(155.0, 180.0),
                ],
            ),
            (
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 110.0,
                        y: 60.0,
                        width: 80.0,
                        height: 30.0,
                    },
                },
                vec![
                    Vec2::new(110.0, 60.0),
                    Vec2::new(190.0, 60.0),
                    Vec2::new(190.0, 90.0),
                    Vec2::new(110.0, 90.0),
                ],
            ),
            (
                FittedShape::Ellipse {
                    cx: 140.0,
                    cy: 110.0,
                    rx: 40.0,
                    ry: 20.0,
                },
                vec![
                    Vec2::new(140.0, 90.0),
                    Vec2::new(180.0, 110.0),
                    Vec2::new(140.0, 130.0),
                    Vec2::new(100.0, 110.0),
                ],
            ),
            (
                FittedShape::Polygon {
                    points: vec![
                        Vec2::new(100.0, 140.0),
                        Vec2::new(160.0, 140.0),
                        Vec2::new(130.0, 95.0),
                    ],
                },
                vec![
                    Vec2::new(100.0, 140.0),
                    Vec2::new(160.0, 140.0),
                    Vec2::new(130.0, 95.0),
                ],
            ),
        ];

        for (fitted, pts) in samples {
            let orig = ShapeStroke {
                page: 0,
                shape: fitted,
                color: 0x2563eb,
                width: 3.0,
                opacity: 1.0,
                style: ShapeStyle::default(),
                locked: false,
                rotation: 0.3,
            };

            // 1. Committed shape paint actually rotates points relative to unrotated coordinates.
            let c0 = orig.bounding_box().center();
            for &p in &pts {
                let painted = orig.map_paint_point(p, None, 0.0);
                let expected = rotate_point(p, c0, 0.3);
                assert!(painted.dist(expected) < 1e-4);
            }

            // 2. Live group rotation preview matches exact post-release committed paint coordinates.
            let c1 = rotate_point(c0, pivot, delta);
            let dx = c1.x - c0.x;
            let dy = c1.y - c0.y;
            let shifted_shape = match &orig.shape {
                FittedShape::Line { p0, p1 } => FittedShape::Line {
                    p0: Vec2::new(p0.x + dx, p0.y + dy),
                    p1: Vec2::new(p1.x + dx, p1.y + dy),
                },
                FittedShape::Arrow { p0, p1 } => FittedShape::Arrow {
                    p0: Vec2::new(p0.x + dx, p0.y + dy),
                    p1: Vec2::new(p1.x + dx, p1.y + dy),
                },
                FittedShape::Rectangle { box_rect } => FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: box_rect.x + dx,
                        y: box_rect.y + dy,
                        ..*box_rect
                    },
                },
                FittedShape::Ellipse { cx, cy, rx, ry } => FittedShape::Ellipse {
                    cx: cx + dx,
                    cy: cy + dy,
                    rx: *rx,
                    ry: *ry,
                },
                FittedShape::Polygon { points } => FittedShape::Polygon {
                    points: points
                        .iter()
                        .map(|p| Vec2::new(p.x + dx, p.y + dy))
                        .collect(),
                },
                FittedShape::Polyline { points } => FittedShape::Polyline {
                    points: points
                        .iter()
                        .map(|p| Vec2::new(p.x + dx, p.y + dy))
                        .collect(),
                },
            };
            let committed = ShapeStroke {
                shape: shifted_shape,
                rotation: orig.rotation + delta,
                ..orig
            };
            for &p in &pts {
                let preview = orig.map_paint_point(p, Some(pivot), delta);
                let after_release =
                    committed.map_paint_point(Vec2::new(p.x + dx, p.y + dy), None, 0.0);
                assert!(
                    preview.dist(after_release) < 1e-3,
                    "preview {preview:?} != after_release {after_release:?}"
                );
            }

            // 3. collect_references rotates vertices & edges in page space.
            let mut raw_verts = Vec::new();
            let mut raw_edges = Vec::new();
            orig.shape
                .collect_references(&mut raw_verts, &mut raw_edges);
            let mut rot_verts = Vec::new();
            let mut rot_edges = Vec::new();
            orig.collect_references(&mut rot_verts, &mut rot_edges);
            assert_eq!(raw_verts.len(), rot_verts.len());
            assert_eq!(raw_edges.len(), rot_edges.len());
            for (rv, v) in raw_verts.iter().zip(rot_verts.iter()) {
                assert!(v.dist(rotate_point(*rv, c0, orig.rotation)) < 1e-4);
            }
        }
    }

    #[test]
    fn shape_style_defaults_traits_and_paint_spec_align_with_main() {
        let def: ShapeStyle = Default::default();
        assert_eq!(def.fill_color, None);
        assert_eq!(def.fill_opacity, 1.0);
        assert_eq!(def.corner_radius, 0.0);
        assert!(!def.highlight_mode);
        assert!(def.is_transparent_fill());
        assert_eq!(def, def.clone());
        let copied = def;
        assert_eq!(copied, def);

        let rect = FittedShape::Rectangle {
            box_rect: PageRect {
                x: 20.0,
                y: 20.0,
                width: 100.0,
                height: 60.0,
            },
        };

        // 1. Default transparent fill: stroke only, sharp miter join.
        let spec_default = resolve_shape_paint_spec(&rect, 0xef4444, 0.9, def, false);
        assert!(spec_default.fill_rgba.is_none());
        let st = spec_default.stroke_rgba.unwrap();
        assert!((st.a - 0.9).abs() < 1e-4);
        assert_eq!(spec_default.line_join, LineJoin::Miter);
        assert!(!spec_default.on_highlighter_layer);

        // 2. Independent fill color + independent fill opacity + corner radius.
        let filled_style = ShapeStyle {
            fill_color: Some(0x3b82f6),
            fill_opacity: 0.4,
            corner_radius: 12.0,
            highlight_mode: false,
            outline: true,
            stroke_style: ShapeStrokeStyle::Solid,
        };
        let spec_filled = resolve_shape_paint_spec(&rect, 0xef4444, 0.8, filled_style, false);
        let fill = spec_filled.fill_rgba.unwrap();
        let stroke = spec_filled.stroke_rgba.unwrap();
        assert!((fill.a - 0.32).abs() < 1e-4); // 0.8 * 0.4
        assert!((stroke.a - 0.8).abs() < 1e-4);
        assert!(fill.b > 0.8 && stroke.r > 0.8);
        assert_eq!(spec_filled.corner_radius, 12.0);
        assert_eq!(spec_filled.line_join, LineJoin::Round);
        assert!(!spec_filled.on_highlighter_layer);

        // 3. fill_opacity == 0 suppresses fill while preserving outline stroke.
        let zero_fill = filled_style.with_fill_opacity(0.0);
        let spec_zero = resolve_shape_paint_spec(&rect, 0xef4444, 1.0, zero_fill, false);
        assert!(spec_zero.fill_rgba.is_none());
        assert!(spec_zero.stroke_rgba.is_some());

        // 4. Highlight mode on closed shape: borderless, highlighter layer, dark/light calibrated,
        //    falls back to stroke color when fill_color is transparent.
        let hl_fallback = ShapeStyle {
            fill_color: None,
            fill_opacity: 0.35,
            corner_radius: 8.0,
            highlight_mode: true,
            outline: false,
            stroke_style: ShapeStrokeStyle::Solid,
        };
        let spec_hl_light = resolve_shape_paint_spec(&rect, 0xfef08a, 1.0, hl_fallback, false);
        let spec_hl_dark = resolve_shape_paint_spec(&rect, 0xfef08a, 1.0, hl_fallback, true);
        assert!(spec_hl_light.on_highlighter_layer);
        assert!(spec_hl_light.stroke_rgba.is_none());
        assert!(spec_hl_light.fill_rgba.is_some());
        assert_ne!(spec_hl_light.fill_rgba, spec_hl_dark.fill_rgba);

        // 5. Line and Arrow ignore fill, corner_radius, and highlight_mode.
        for open in [
            FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(100.0, 10.0),
            },
            FittedShape::Arrow {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(100.0, 40.0),
            },
        ] {
            let hl_filled = ShapeStyle {
                fill_color: Some(0x22c55e),
                fill_opacity: 0.5,
                corner_radius: 16.0,
                highlight_mode: true,
                outline: false,
                stroke_style: ShapeStrokeStyle::Dashed,
            };
            let spec_open = resolve_shape_paint_spec(&open, 0xef4444, 1.0, hl_filled, false);
            assert!(!spec_open.on_highlighter_layer);
            assert!(spec_open.fill_rgba.is_none());
            assert!(spec_open.stroke_rgba.is_some());
            assert_eq!(spec_open.corner_radius, 0.0);
            assert_eq!(spec_open.stroke_style, ShapeStrokeStyle::Dashed);
        }
    }

    #[test]
    fn rounded_rect_and_closed_polygon_outlines_clamp_fillets_and_preserve_finiteness() {
        let box_rect = PageRect {
            x: 10.0,
            y: 20.0,
            width: 100.0,
            height: 40.0,
        };
        // Sharp rectangle: 0 cubics.
        let sharp = build_rounded_rect_outline(box_rect, 0.0);
        assert_eq!(
            sharp
                .iter()
                .filter(|c| matches!(c, OutlineCmd::CubicTo { .. }))
                .count(),
            0
        );
        assert_eq!(sharp.last(), Some(&OutlineCmd::Close));

        // Oversized corner_radius clamps to half shorter edge (20.0).
        let rounded = build_rounded_rect_outline(box_rect, 999.0);
        assert_eq!(
            rounded
                .iter()
                .filter(|c| matches!(c, OutlineCmd::CubicTo { .. }))
                .count(),
            4
        );
        assert_eq!(rounded[0], OutlineCmd::MoveTo(Vec2::new(30.0, 20.0)));
        assert_eq!(rounded.last(), Some(&OutlineCmd::Close));

        // Equilateral-ish triangle (acute corners) + duplicated closing vertex.
        let tri = vec![
            Vec2::new(100.0, 20.0),
            Vec2::new(160.0, 120.0),
            Vec2::new(40.0, 120.0),
            Vec2::new(100.0, 20.0),
        ];
        let tri_sharp = build_rounded_polygon_outline(&tri, 0.0);
        assert_eq!(
            tri_sharp
                .iter()
                .filter(|c| matches!(c, OutlineCmd::CubicTo { .. }))
                .count(),
            0
        );
        let tri_round = build_rounded_polygon_outline(&tri, 80.0);
        assert_eq!(
            tri_round
                .iter()
                .filter(|c| matches!(c, OutlineCmd::CubicTo { .. }))
                .count(),
            3
        );
        assert_eq!(tri_round.last(), Some(&OutlineCmd::Close));
        for cmd in &tri_round {
            match *cmd {
                OutlineCmd::MoveTo(p) | OutlineCmd::LineTo(p) => {
                    assert!(p.x.is_finite() && p.y.is_finite());
                    assert!(p.x >= 40.0 - 1e-3 && p.x <= 160.0 + 1e-3);
                    assert!(p.y >= 20.0 - 1e-3 && p.y <= 120.0 + 1e-3);
                }
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                    for p in [ctrl_a, ctrl_b, to] {
                        assert!(p.x.is_finite() && p.y.is_finite());
                        assert!(p.x >= 40.0 - 1e-3 && p.x <= 160.0 + 1e-3);
                        assert!(p.y >= 20.0 - 1e-3 && p.y <= 120.0 + 1e-3);
                    }
                }
                OutlineCmd::Close => {}
            }
        }

        // Regular pentagon matches exact 5 cubic fillets.
        let pent: Vec<Vec2> = (0..5)
            .map(|i| {
                let a = i as f32 * TAU / 5.0;
                Vec2::new(100.0 + 50.0 * a.cos(), 100.0 + 50.0 * a.sin())
            })
            .collect();
        let pent_round = build_rounded_polygon_outline(&pent, 10.0);
        assert_eq!(
            pent_round
                .iter()
                .filter(|c| matches!(c, OutlineCmd::CubicTo { .. }))
                .count(),
            5
        );

        // Filled / rounded rectangle hit-test: center hits, clipped outer corner misses.
        let rounded_shape = ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle { box_rect },
            color: 0x1d4ed8,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0x3b82f6),
                fill_opacity: 0.6,
                corner_radius: 18.0,
                highlight_mode: false,
                outline: true,
                stroke_style: ShapeStrokeStyle::Solid,
            },
            locked: false,
            rotation: 0.0,
        };
        assert!(rounded_shape.contains(60.0, 40.0));
        // (11, 21) is inside the outer box corner square but outside the 18pt radius fillet.
        assert!(
            !rounded_shape
                .shape
                .contains_interior(Vec2::new(11.0, 21.0), 18.0)
        );
    }

    #[test]
    fn polyline_is_strictly_open_without_closing_edge_interior_or_highlight_mode() {
        let poly = FittedShape::Polyline {
            points: vec![
                Vec2::new(20.0, 20.0),
                Vec2::new(120.0, 20.0),
                Vec2::new(120.0, 120.0),
            ],
        };
        assert!(!poly.is_closed_shape());
        assert!(!poly.has_interior());
        assert!(!poly.supports_corner_radius());
        assert!(!poly.contains_interior(Vec2::new(90.0, 50.0), 0.0));
        assert!(poly.build_closed_outline_cmds(12.0).is_empty());

        // Hits open segments, misses phantom closing diagonal (20,20)-(120,120) at (70,70).
        assert!(poly.hits_boundary(Vec2::new(70.0, 20.0), 3.0));
        assert!(poly.hits_boundary(Vec2::new(120.0, 70.0), 3.0));
        assert!(!poly.hits_boundary(Vec2::new(70.0, 70.0), 4.0));

        // References contain all 3 vertices and ONLY 2 open edges (no closing edge).
        let mut verts = Vec::new();
        let mut edges = Vec::new();
        poly.collect_references(&mut verts, &mut edges);
        assert_eq!(verts.len(), 3);
        assert_eq!(edges.len(), 2);
        assert_eq!(
            edges[0],
            ReferenceEdge {
                a: Vec2::new(20.0, 20.0),
                b: Vec2::new(120.0, 20.0),
            }
        );
        assert_eq!(
            edges[1],
            ReferenceEdge {
                a: Vec2::new(120.0, 20.0),
                b: Vec2::new(120.0, 120.0),
            }
        );

        // Paint spec ignores fill, corner radius, outline=false, and highlight_mode,
        // while preserving stroke_style and round joins.
        let filled_hl = ShapeStyle {
            fill_color: Some(0x22c55e),
            fill_opacity: 0.5,
            corner_radius: 16.0,
            highlight_mode: true,
            outline: false,
            stroke_style: ShapeStrokeStyle::Dotted,
        };
        let spec = resolve_shape_paint_spec(&poly, 0xef4444, 0.9, filled_hl, false);
        assert!(!spec.on_highlighter_layer);
        assert!(spec.fill_rgba.is_none());
        assert!(spec.stroke_rgba.is_some());
        assert_eq!(spec.corner_radius, 0.0);
        assert_eq!(spec.line_join, LineJoin::Round);
        assert_eq!(spec.stroke_style, ShapeStrokeStyle::Dotted);
    }

    #[test]
    fn shape_outline_and_stroke_style_match_main_and_prevent_invisible_shapes() {
        // 1. Default ShapeStyle preserves solid outlined strokes.
        let def = ShapeStyle::default();
        assert!(def.outline);
        assert_eq!(def.stroke_style, ShapeStrokeStyle::Solid);
        assert_eq!(ShapeStrokeStyle::Solid.dash_pattern_pt(2.0), None);
        assert_eq!(
            ShapeStrokeStyle::Dashed.dash_pattern_pt(2.0),
            Some([8.0, 6.0])
        );
        let dashed_6 = ShapeStrokeStyle::Dashed.dash_pattern_pt(6.0).unwrap();
        assert!((dashed_6[0] - 12.0).abs() < 1e-4);
        assert!((dashed_6[1] - 9.3).abs() < 1e-4);
        assert_eq!(
            ShapeStrokeStyle::Dotted.dash_pattern_pt(2.0),
            Some([0.1, 5.0])
        );
        let dotted_6 = ShapeStrokeStyle::Dotted.dash_pattern_pt(6.0).unwrap();
        assert!((dotted_6[0] - 0.1).abs() < 1e-4);
        assert!((dotted_6[1] - 11.1).abs() < 1e-4);

        let rect = FittedShape::Rectangle {
            box_rect: PageRect {
                x: 20.0,
                y: 20.0,
                width: 100.0,
                height: 60.0,
            },
        };

        // 2. Closed shape with outline=false and visible fill -> borderless fill-only shape.
        let borderless_fill = ShapeStyle::default()
            .with_fill_color(Some(0x3b82f6))
            .with_fill_opacity(0.8)
            .with_outline(false)
            .with_stroke_style(ShapeStrokeStyle::Dashed);
        let spec_bf = resolve_shape_paint_spec(&rect, 0xef4444, 1.0, borderless_fill, false);
        assert!(spec_bf.fill_rgba.is_some());
        assert!(spec_bf.stroke_rgba.is_none());
        assert!(!spec_bf.on_highlighter_layer);
        let stroke_bf = ShapeStroke {
            page: 0,
            shape: rect.clone(),
            color: 0xef4444,
            width: 3.0,
            opacity: 1.0,
            style: borderless_fill,
            locked: false,
            rotation: 0.0,
        };
        assert!(!stroke_bf.has_outline());
        assert!(stroke_bf.has_fill());

        // 3. Safety guard: outline=false with transparent fill (or 0% fill opacity) MUST NOT be invisible.
        let invisible_attempt_transparent = ShapeStyle::default().with_outline(false);
        let spec_safe_a =
            resolve_shape_paint_spec(&rect, 0xef4444, 1.0, invisible_attempt_transparent, false);
        assert!(spec_safe_a.fill_rgba.is_none());
        assert!(
            spec_safe_a.stroke_rgba.is_some(),
            "transparent closed shape with outline=false must fall back to visible stroke"
        );
        let stroke_safe_a = ShapeStroke {
            page: 0,
            shape: rect.clone(),
            color: 0xef4444,
            width: 3.0,
            opacity: 1.0,
            style: invisible_attempt_transparent,
            locked: false,
            rotation: 0.0,
        };
        assert!(stroke_safe_a.has_outline());

        let invisible_attempt_zero_op = ShapeStyle::default()
            .with_fill_color(Some(0x3b82f6))
            .with_fill_opacity(0.0)
            .with_outline(false);
        let spec_safe_b =
            resolve_shape_paint_spec(&rect, 0xef4444, 1.0, invisible_attempt_zero_op, false);
        assert!(spec_safe_b.fill_rgba.is_none());
        assert!(spec_safe_b.stroke_rgba.is_some());

        // 4. GPUI PathBuilder accepts both dashed and dotted dash arrays across low/high zoom.
        for style in [ShapeStrokeStyle::Dashed, ShapeStrokeStyle::Dotted] {
            for zoom in [0.25_f32, 1.0, 2.5] {
                let dash = style.gpui_dash_array(2.0, zoom).expect("dash array");
                let mut pb = PathBuilder::default()
                    .with_style(PathStyle::Stroke(StrokeOptions {
                        line_width: (2.0 * zoom).max(0.9),
                        line_cap: LineCap::Round,
                        line_join: LineJoin::Round,
                        miter_limit: 4.0,
                    }))
                    .dash_array(&dash);
                pb.move_to(point(px(10.0), px(10.0)));
                pb.line_to(point(px(140.0), px(10.0)));
                assert!(
                    pb.build().is_ok(),
                    "GPUI PathBuilder failed for {style:?} at zoom {zoom}"
                );
            }
        }
    }
}
