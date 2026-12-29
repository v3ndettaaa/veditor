//! Pure geometric transforms for committed [`Edit`] annotations (Phase 5).
//!
//! Operates in page coordinates without GPUI, filesystem, or renderer handles.
//! Translating and resizing ink strokes rebuild their outline, bounding box, and
//! spatial primitives via [`Stroke::with_points_and_width`] while preserving
//! pressure, tilt, timestamps, stroke kind, style, lock state, and rotation.
//! Resize math (`BoxTransform`, `compute_resize_transform`, width scaling)
//! matches `src/annotations/selection.ts`.

use std::f32::consts::{PI, TAU};

use crate::ink::{FittedShape, PageRect, ShapeStroke, Stroke, StrokePoint, Vec2, rotate_point};

use super::Edit;
use super::selection::{
    EndpointHandle, shape_endpoints_raw, shape_geometry_box, shape_vertices_raw,
};

/// Minimum resized selection box extent in page points (matches `selection.ts`).
pub const RESIZE_MIN_BOX_SIZE: f32 = 8.0;
/// 15-degree rotation snap step in radians (`Math.PI / 12` in `pointer-handler.ts`).
pub const ROTATION_SNAP_STEP_RAD: f32 = PI / 12.0;
/// Minimum original extent in page points required to compute a non-unit scale.
const RESIZE_MIN_EXTENT: f32 = 0.5;
/// Minimum scaled stroke width in page points (matches `Math.max(0.5, ...)` in `selection.ts`).
const RESIZE_MIN_STROKE_WIDTH: f32 = 0.5;

/// One of the 8 standard bounding-box resize handles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ResizeHandle {
    Nw,
    N,
    Ne,
    E,
    Se,
    S,
    Sw,
    W,
}

impl ResizeHandle {
    pub const ALL: [Self; 8] = [
        Self::Nw,
        Self::N,
        Self::Ne,
        Self::E,
        Self::Se,
        Self::S,
        Self::Sw,
        Self::W,
    ];

    pub const CORNERS: [Self; 4] = [Self::Nw, Self::Ne, Self::Se, Self::Sw];
    pub const EDGES: [Self; 4] = [Self::N, Self::E, Self::S, Self::W];

    #[inline]
    pub const fn is_corner(self) -> bool {
        matches!(self, Self::Nw | Self::Ne | Self::Se | Self::Sw)
    }

    #[inline]
    pub const fn is_edge(self) -> bool {
        !self.is_corner()
    }

    #[inline]
    pub const fn has_west(self) -> bool {
        matches!(self, Self::Nw | Self::Sw | Self::W)
    }

    #[inline]
    pub const fn has_east(self) -> bool {
        matches!(self, Self::Ne | Self::Se | Self::E)
    }

    #[inline]
    pub const fn has_north(self) -> bool {
        matches!(self, Self::Nw | Self::Ne | Self::N)
    }

    #[inline]
    pub const fn has_south(self) -> bool {
        matches!(self, Self::Sw | Self::Se | Self::S)
    }

    /// Returns this handle's anchor coordinate in page space on `rect`.
    #[inline]
    pub fn position(self, rect: PageRect) -> Vec2 {
        let cx = rect.x + rect.width * 0.5;
        let cy = rect.y + rect.height * 0.5;
        match self {
            Self::Nw => Vec2::new(rect.x, rect.y),
            Self::N => Vec2::new(cx, rect.y),
            Self::Ne => Vec2::new(rect.x + rect.width, rect.y),
            Self::E => Vec2::new(rect.x + rect.width, cy),
            Self::Se => Vec2::new(rect.x + rect.width, rect.y + rect.height),
            Self::S => Vec2::new(cx, rect.y + rect.height),
            Self::Sw => Vec2::new(rect.x, rect.y + rect.height),
            Self::W => Vec2::new(rect.x, cy),
        }
    }
}

/// Merged-box-relative affine transform matching `BoxTransform` in `src/annotations/selection.ts`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxTransform {
    pub dx: f32,
    pub dy: f32,
    pub scale_x: f32,
    pub scale_y: f32,
    pub origin_x: f32,
    pub origin_y: f32,
}

impl BoxTransform {
    #[inline]
    pub const fn identity(origin_x: f32, origin_y: f32) -> Self {
        Self {
            dx: 0.0,
            dy: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            origin_x,
            origin_y,
        }
    }

    #[inline]
    pub fn is_finite(self) -> bool {
        self.dx.is_finite()
            && self.dy.is_finite()
            && self.scale_x.is_finite()
            && self.scale_y.is_finite()
            && self.origin_x.is_finite()
            && self.origin_y.is_finite()
    }

    #[inline]
    pub fn is_identity(self) -> bool {
        self.dx.abs() <= 1e-6
            && self.dy.abs() <= 1e-6
            && (self.scale_x - 1.0).abs() <= 1e-6
            && (self.scale_y - 1.0).abs() <= 1e-6
    }

    /// Mean axis scale factor (`(|scale_x| + |scale_y|) / 2`, defaulting to `1.0`),
    /// matching `transformAnnotation` in `src/annotations/selection.ts`.
    #[inline]
    pub fn mean_scale(self) -> f32 {
        let m = (self.scale_x.abs() + self.scale_y.abs()) * 0.5;
        if m > 0.0 && m.is_finite() { m } else { 1.0 }
    }

    #[inline]
    pub fn map_point(self, p: Vec2) -> Vec2 {
        Vec2::new(
            self.origin_x + (p.x - self.origin_x) * self.scale_x + self.dx,
            self.origin_y + (p.y - self.origin_y) * self.scale_y + self.dy,
        )
    }

    #[inline]
    pub fn map_rect(self, r: PageRect) -> PageRect {
        let c1 = self.map_point(Vec2::new(r.x, r.y));
        let c2 = self.map_point(Vec2::new(r.x + r.width, r.y + r.height));
        PageRect::from_minmax(
            c1.x.min(c2.x),
            c1.y.min(c2.y),
            c1.x.max(c2.x),
            c1.y.max(c2.y),
        )
    }
}

/// Computes a merged-box-relative [`BoxTransform`] for an 8-handle resize drag.
///
/// Mirrors `computeSelectionBoxTransform` in `src/annotations/selection.ts`:
/// - Anchors the opposite corner (for corner handles) or opposite edge (for edge handles).
/// - When `keep_aspect` (`Shift`) is true on ANY corner OR edge handle, scales uniformly
///   while strictly preserving aspect ratio (edges expand/contract symmetrically around
///   their perpendicular midpoint).
/// - Clamps resized dimensions to `>= RESIZE_MIN_BOX_SIZE` (or the original thin extent
///   when an axis starts narrower than `8.0` pt) without inversion or perpendicular drift.
pub fn compute_resize_transform(
    m: PageRect,
    handle: ResizeHandle,
    start_pt: Vec2,
    cur_pt: Vec2,
    keep_aspect: bool,
) -> BoxTransform {
    if !m.x.is_finite()
        || !m.y.is_finite()
        || !m.width.is_finite()
        || !m.height.is_finite()
        || m.width < 0.0
        || m.height < 0.0
        || !start_pt.x.is_finite()
        || !start_pt.y.is_finite()
        || !cur_pt.x.is_finite()
        || !cur_pt.y.is_finite()
    {
        return BoxTransform::identity(
            if m.x.is_finite() { m.x } else { 0.0 },
            if m.y.is_finite() { m.y } else { 0.0 },
        );
    }

    let dx = cur_pt.x - start_pt.x;
    let dy = cur_pt.y - start_pt.y;
    let mut x1 = m.x;
    let mut y1 = m.y;
    let mut x2 = m.x + m.width;
    let mut y2 = m.y + m.height;

    if keep_aspect && m.width > RESIZE_MIN_EXTENT && m.height > RESIZE_MIN_EXTENT {
        let u = match handle {
            ResizeHandle::Nw | ResizeHandle::Ne | ResizeHandle::Se | ResizeHandle::Sw => {
                let nx = if handle.has_west() {
                    -dx / m.width
                } else {
                    dx / m.width
                };
                let ny = if handle.has_north() {
                    -dy / m.height
                } else {
                    dy / m.height
                };
                if nx.abs() >= ny.abs() { nx } else { ny }
            }
            ResizeHandle::N => -dy / m.height,
            ResizeHandle::S => dy / m.height,
            ResizeHandle::W => -dx / m.width,
            ResizeHandle::E => dx / m.width,
        };

        let min_scale = if m.width >= RESIZE_MIN_BOX_SIZE && m.height >= RESIZE_MIN_BOX_SIZE {
            (RESIZE_MIN_BOX_SIZE / m.width).max(RESIZE_MIN_BOX_SIZE / m.height)
        } else {
            (RESIZE_MIN_BOX_SIZE / m.width.max(m.height)).clamp(0.05, 1.0)
        };
        let uniform_scale = min_scale.max(1.0 + u);
        let next_w = m.width * uniform_scale;
        let next_h = m.height * uniform_scale;

        match handle {
            ResizeHandle::Se => {
                x2 = m.x + next_w;
                y2 = m.y + next_h;
            }
            ResizeHandle::Nw => {
                x1 = (m.x + m.width) - next_w;
                y1 = (m.y + m.height) - next_h;
            }
            ResizeHandle::Ne => {
                x2 = m.x + next_w;
                y1 = (m.y + m.height) - next_h;
            }
            ResizeHandle::Sw => {
                x1 = (m.x + m.width) - next_w;
                y2 = m.y + next_h;
            }
            ResizeHandle::N => {
                let cx = m.x + m.width * 0.5;
                x1 = cx - next_w * 0.5;
                x2 = cx + next_w * 0.5;
                y1 = (m.y + m.height) - next_h;
            }
            ResizeHandle::S => {
                let cx = m.x + m.width * 0.5;
                x1 = cx - next_w * 0.5;
                x2 = cx + next_w * 0.5;
                y2 = m.y + next_h;
            }
            ResizeHandle::E => {
                let cy = m.y + m.height * 0.5;
                y1 = cy - next_h * 0.5;
                y2 = cy + next_h * 0.5;
                x2 = m.x + next_w;
            }
            ResizeHandle::W => {
                let cy = m.y + m.height * 0.5;
                y1 = cy - next_h * 0.5;
                y2 = cy + next_h * 0.5;
                x1 = (m.x + m.width) - next_w;
            }
        }

        let _ = (x2, y2);
        return BoxTransform {
            dx: x1 - m.x,
            dy: y1 - m.y,
            scale_x: uniform_scale,
            scale_y: uniform_scale,
            origin_x: m.x,
            origin_y: m.y,
        };
    }

    if handle.has_east() {
        x2 += dx;
    }
    if handle.has_south() {
        y2 += dy;
    }
    if handle.has_west() {
        x1 += dx;
    }
    if handle.has_north() {
        y1 += dy;
    }

    if handle.has_west() || handle.has_east() {
        let min_w = if m.width >= RESIZE_MIN_BOX_SIZE {
            RESIZE_MIN_BOX_SIZE
        } else {
            m.width.max(1.0)
        };
        if x2 - x1 < min_w {
            if handle.has_west() {
                x1 = x2 - min_w;
            } else {
                x2 = x1 + min_w;
            }
        }
    }
    if handle.has_north() || handle.has_south() {
        let min_h = if m.height >= RESIZE_MIN_BOX_SIZE {
            RESIZE_MIN_BOX_SIZE
        } else {
            m.height.max(1.0)
        };
        if y2 - y1 < min_h {
            if handle.has_north() {
                y1 = y2 - min_h;
            } else {
                y2 = y1 + min_h;
            }
        }
    }

    BoxTransform {
        dx: x1 - m.x,
        dy: y1 - m.y,
        scale_x: if m.width > RESIZE_MIN_EXTENT {
            (x2 - x1) / m.width
        } else {
            1.0
        },
        scale_y: if m.height > RESIZE_MIN_EXTENT {
            (y2 - y1) / m.height
        } else {
            1.0
        },
        origin_x: m.x,
        origin_y: m.y,
    }
}

/// Normalizes a rotation angle in radians into `(-PI, PI]`, snapping values
/// within `1e-6` of zero to `0.0` (and returning `0.0` for non-finite inputs).
#[inline]
pub fn normalize_rotation(angle: f32) -> f32 {
    if !angle.is_finite() {
        return 0.0;
    }
    let mut wrapped = angle.rem_euclid(TAU);
    if wrapped > PI {
        wrapped -= TAU;
    }
    if wrapped.abs() <= 1e-6 { 0.0 } else { wrapped }
}

/// Computes the signed rotation delta in radians swept around `pivot` from
/// `start_pt` to `cur_pt`, matching `PointerHandler.computeRotationDelta` in
/// `src/input/pointer-handler.ts`:
/// - Normalizes the angle delta into `[-PI, PI]` so crossing the `-x` axis
///   never spins backwards.
/// - When `snap_15_deg` (`Shift`) is true, snaps to the nearest 15° (`PI / 12`).
/// - Returns `0.0` on non-finite or degenerate center-coincident coordinates.
pub fn compute_rotation_delta(pivot: Vec2, start_pt: Vec2, cur_pt: Vec2, snap_15_deg: bool) -> f32 {
    if !pivot.x.is_finite()
        || !pivot.y.is_finite()
        || !start_pt.x.is_finite()
        || !start_pt.y.is_finite()
        || !cur_pt.x.is_finite()
        || !cur_pt.y.is_finite()
    {
        return 0.0;
    }
    let sx = start_pt.x - pivot.x;
    let sy = start_pt.y - pivot.y;
    let cx = cur_pt.x - pivot.x;
    let cy = cur_pt.y - pivot.y;
    if sx.hypot(sy) <= 1e-4 || cx.hypot(cy) <= 1e-4 {
        return 0.0;
    }
    let a0 = sy.atan2(sx);
    let a1 = cy.atan2(cx);
    let mut delta = a1 - a0;
    while delta > PI {
        delta -= TAU;
    }
    while delta < -PI {
        delta += TAU;
    }
    if snap_15_deg {
        delta = (delta / ROTATION_SNAP_STEP_RAD).round() * ROTATION_SNAP_STEP_RAD;
    }
    if delta.abs() <= 1e-6 { 0.0 } else { delta }
}

/// Normalizes two drag corners into a positive-size rectangle clamped to `>= min_size`,
/// matching `normalizeDragBox` in `src/annotations/selection.ts`.
pub fn normalize_drag_box(a: Vec2, b: Vec2, min_size: f32) -> PageRect {
    let min_s = if min_size.is_finite() {
        min_size.max(0.0)
    } else {
        0.0
    };
    PageRect {
        x: a.x.min(b.x),
        y: a.y.min(b.y),
        width: (b.x - a.x).abs().max(min_s),
        height: (b.y - a.y).abs().max(min_s),
    }
}

/// Moves one endpoint (`Start` or `End`) of an unlocked `Line` or `Arrow` shape
/// to `target` in page coordinates, baking any prior rotation into the two
/// world endpoints and resetting `rotation = 0.0` (`moveAnnotationEndpoint`).
pub fn move_shape_endpoint(
    shape: &ShapeStroke,
    handle: EndpointHandle,
    target: Vec2,
) -> Option<ShapeStroke> {
    if shape.locked || !target.x.is_finite() || !target.y.is_finite() {
        return None;
    }
    let [w0, w1] = shape_endpoints_raw(shape)?;
    let cur = match handle {
        EndpointHandle::Start => w0,
        EndpointHandle::End => w1,
    };
    if cur.dist(target) < 1e-6 {
        return Some(shape.clone());
    }
    let (next_p0, next_p1) = match handle {
        EndpointHandle::Start => (target, w1),
        EndpointHandle::End => (w0, target),
    };
    let next_shape = match shape.shape {
        FittedShape::Line { .. } => FittedShape::Line {
            p0: next_p0,
            p1: next_p1,
        },
        FittedShape::Arrow { .. } => FittedShape::Arrow {
            p0: next_p0,
            p1: next_p1,
        },
        _ => return None,
    };
    Some(ShapeStroke {
        shape: next_shape,
        rotation: 0.0,
        ..*shape
    })
}

/// Moves a single vertex of an unlocked `Line`, `Arrow`, `Rectangle`, or
/// `Polygon` shape to `target` in page coordinates (`moveAnnotationVertex`).
///
/// For `Rectangle`:
/// - `keep_rectangular == false` (default free corner drag): converts the
///   rectangle into a 4-vertex `Polygon` with only that corner moved (baking
///   any existing rotation into world coordinates and resetting `rotation = 0.0`).
/// - `keep_rectangular == true`: resizes the two adjacent edges while strictly
///   preserving 90° right angles, keeping `FittedShape::Rectangle`, retaining
///   `rotation`, and pinning the opposite corner in world space.
pub fn move_shape_vertex(
    shape: &ShapeStroke,
    vertex_index: usize,
    target: Vec2,
    keep_rectangular: bool,
) -> Option<ShapeStroke> {
    if shape.locked || !target.x.is_finite() || !target.y.is_finite() {
        return None;
    }
    match &shape.shape {
        FittedShape::Line { .. } | FittedShape::Arrow { .. } => match vertex_index {
            0 => move_shape_endpoint(shape, EndpointHandle::Start, target),
            1 => move_shape_endpoint(shape, EndpointHandle::End, target),
            _ => None,
        },
        FittedShape::Rectangle { box_rect } => {
            if vertex_index >= 4 {
                return None;
            }
            let verts = shape_vertices_raw(shape)?;
            if verts[vertex_index].dist(target) < 1e-6 {
                return Some(shape.clone());
            }
            if keep_rectangular {
                let rot = if shape.rotation.is_finite() {
                    shape.rotation
                } else {
                    0.0
                };
                let c_old = box_rect.center();
                let local_target = if rot.abs() > 1e-6 {
                    rotate_point(target, c_old, -rot)
                } else {
                    target
                };
                let min_w = if box_rect.width >= RESIZE_MIN_BOX_SIZE {
                    RESIZE_MIN_BOX_SIZE
                } else {
                    box_rect.width.max(1.0)
                };
                let min_h = if box_rect.height >= RESIZE_MIN_BOX_SIZE {
                    RESIZE_MIN_BOX_SIZE
                } else {
                    box_rect.height.max(1.0)
                };
                let left = box_rect.x;
                let top = box_rect.y;
                let right = box_rect.x + box_rect.width;
                let bottom = box_rect.y + box_rect.height;
                let (nx1, ny1, nx2, ny2) = match vertex_index {
                    // 0 = NW, opposite anchor = SE (right, bottom)
                    0 => (
                        local_target.x.min(right - min_w),
                        local_target.y.min(bottom - min_h),
                        right,
                        bottom,
                    ),
                    // 1 = NE, opposite anchor = SW (left, bottom)
                    1 => (
                        left,
                        local_target.y.min(bottom - min_h),
                        local_target.x.max(left + min_w),
                        bottom,
                    ),
                    // 2 = SE, opposite anchor = NW (left, top)
                    2 => (
                        left,
                        top,
                        local_target.x.max(left + min_w),
                        local_target.y.max(top + min_h),
                    ),
                    // 3 = SW, opposite anchor = NE (right, top)
                    _ => (
                        local_target.x.min(right - min_w),
                        top,
                        right,
                        local_target.y.max(top + min_h),
                    ),
                };
                let raw_box = PageRect {
                    x: nx1,
                    y: ny1,
                    width: nx2 - nx1,
                    height: ny2 - ny1,
                };
                let final_box = if rot.abs() > 1e-6 {
                    let c_raw = raw_box.center();
                    let dc = Vec2::new(c_old.x - c_raw.x, c_old.y - c_raw.y);
                    let (sin, cos) = rot.sin_cos();
                    let rdx = dc.x * cos - dc.y * sin;
                    let rdy = dc.x * sin + dc.y * cos;
                    PageRect {
                        x: raw_box.x + (dc.x - rdx),
                        y: raw_box.y + (dc.y - rdy),
                        ..raw_box
                    }
                } else {
                    raw_box
                };
                return Some(ShapeStroke {
                    shape: FittedShape::Rectangle {
                        box_rect: final_box,
                    },
                    ..*shape
                });
            }

            let mut next_points = verts;
            next_points[vertex_index] = target;
            Some(ShapeStroke {
                shape: FittedShape::Polygon {
                    points: next_points,
                },
                rotation: 0.0,
                ..*shape
            })
        }
        FittedShape::Polyline { points } => {
            if points.len() < 2 || vertex_index >= points.len() {
                return None;
            }
            let mut verts = shape_vertices_raw(shape)?;
            if verts[vertex_index].dist(target) < 1e-6 {
                return Some(shape.clone());
            }
            verts[vertex_index] = target;
            Some(ShapeStroke {
                shape: FittedShape::Polyline { points: verts },
                rotation: 0.0,
                ..*shape
            })
        }
        FittedShape::Polygon { points } => {
            if points.len() < 2 || vertex_index >= points.len() {
                return None;
            }
            let mut verts = shape_vertices_raw(shape)?;
            if verts[vertex_index].dist(target) < 1e-6 {
                return Some(shape.clone());
            }
            verts[vertex_index] = target;
            Some(ShapeStroke {
                shape: FittedShape::Polygon { points: verts },
                rotation: 0.0,
                ..*shape
            })
        }
        FittedShape::Ellipse { .. } => None,
    }
}

/// Converts an unlocked 4-vertex `Polygon` [`ShapeStroke`] back into a clean
/// 90° `Rectangle` preserving its original geometric bounding box, rotation,
/// page, and style (`color`, `width`, `opacity`, `locked`).
///
/// Returns `None` when `shape` is locked, is not a 4-vertex `Polygon`, has
/// non-finite coordinates/properties, or has a degenerate (zero/tiny width or
/// height) geometric box.
///
/// Mirrors `#fp-make-rect-btn` in `src/ui/components/floating-props.ts`.
pub fn convert_quad_polygon_to_rectangle(shape: &ShapeStroke) -> Option<ShapeStroke> {
    if shape.locked
        || !shape.rotation.is_finite()
        || !shape.width.is_finite()
        || shape.width < 0.0
        || !shape.opacity.is_finite()
        || !shape.style.is_finite()
    {
        return None;
    }
    let FittedShape::Polygon { points } = &shape.shape else {
        return None;
    };
    if points.len() != 4 || !points.iter().all(|pt| pt.x.is_finite() && pt.y.is_finite()) {
        return None;
    }
    let box_rect = shape_geometry_box(shape);
    if !box_rect.x.is_finite()
        || !box_rect.y.is_finite()
        || !box_rect.width.is_finite()
        || !box_rect.height.is_finite()
        || box_rect.width <= 1e-3
        || box_rect.height <= 1e-3
    {
        return None;
    }
    Some(ShapeStroke {
        shape: FittedShape::Rectangle { box_rect },
        ..*shape
    })
}

/// Computes a uniform proportional [`BoxTransform`] when holding `Shift` while
/// dragging any shape vertex (`Vertex(i)`) or line/arrow endpoint (`Start`/`End`),
/// anchoring the opposite diagonal corner (or opposite endpoint / midpoint) and
/// pinning that anchor in world space even when rotated.
///
/// Mirrors `computeVertexResizeTransform` in `src/annotations/selection.ts`.
pub fn compute_vertex_resize_transform(
    edit: &Edit,
    vertex_index: usize,
    target_page_pt: Vec2,
) -> Option<BoxTransform> {
    if !target_page_pt.x.is_finite() || !target_page_pt.y.is_finite() {
        return None;
    }
    let Edit::Shape(sh) = edit else {
        return None;
    };
    if sh.locked || !sh.rotation.is_finite() {
        return None;
    }
    let local_verts: Vec<Vec2> = match &sh.shape {
        FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => vec![*p0, *p1],
        FittedShape::Rectangle { box_rect: b } => vec![
            Vec2::new(b.x, b.y),
            Vec2::new(b.x + b.width, b.y),
            Vec2::new(b.x + b.width, b.y + b.height),
            Vec2::new(b.x, b.y + b.height),
        ],
        FittedShape::Polyline { points } | FittedShape::Polygon { points } if points.len() >= 2 => {
            points.clone()
        }
        _ => return None,
    };
    if vertex_index >= local_verts.len()
        || !local_verts
            .iter()
            .all(|p| p.x.is_finite() && p.y.is_finite())
    {
        return None;
    }

    let center = sh.bounding_box().center();
    let rot = sh.rotation;
    let local_target = if rot.abs() > 1e-6 {
        rotate_point(target_page_pt, center, -rot)
    } else {
        target_page_pt
    };
    let drag_orig = local_verts[vertex_index];

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &v in &local_verts {
        min_x = min_x.min(v.x);
        min_y = min_y.min(v.y);
        max_x = max_x.max(v.x);
        max_y = max_y.max(v.y);
    }
    let mid_x = (min_x + max_x) * 0.5;
    let mid_y = (min_y + max_y) * 0.5;
    let bw = max_x - min_x;
    let bh = max_y - min_y;

    let mut anchor = Vec2::new(
        if drag_orig.x <= mid_x { max_x } else { min_x },
        if drag_orig.y <= mid_y { max_y } else { min_y },
    );
    if drag_orig.dist(anchor) < 1e-3 {
        if local_verts.len() == 2 {
            anchor = local_verts[1 - vertex_index];
        } else {
            anchor = Vec2::new(mid_x, mid_y);
        }
    }

    let vx = drag_orig.x - anchor.x;
    let vy = drag_orig.y - anchor.y;
    let len_sq = vx * vx + vy * vy;
    if len_sq < 1e-6 {
        return None;
    }

    let proj = ((local_target.x - anchor.x) * vx + (local_target.y - anchor.y) * vy) / len_sq;
    let min_scale = if local_verts.len() == 2 {
        (RESIZE_MIN_BOX_SIZE / len_sq.sqrt().max(1.0)).clamp(0.05, 1.0)
    } else if bw >= RESIZE_MIN_BOX_SIZE && bh >= RESIZE_MIN_BOX_SIZE {
        (RESIZE_MIN_BOX_SIZE / bw)
            .max(RESIZE_MIN_BOX_SIZE / bh)
            .max(0.05)
    } else {
        (RESIZE_MIN_BOX_SIZE / bw.max(bh).max(1.0)).clamp(0.05, 1.0)
    };
    let scale = proj.max(min_scale);
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }

    let (dx, dy) = if rot.abs() > 1e-6 {
        let cx = center.x - anchor.x;
        let cy = center.y - anchor.y;
        let (sin, cos) = rot.sin_cos();
        let rx = cx * cos - cy * sin;
        let ry = cx * sin + cy * cos;
        ((1.0 - scale) * (cx - rx), (1.0 - scale) * (cy - ry))
    } else {
        (0.0, 0.0)
    };

    let t = BoxTransform {
        dx,
        dy,
        scale_x: scale,
        scale_y: scale,
        origin_x: anchor.x,
        origin_y: anchor.y,
    };
    t.is_finite().then_some(t)
}

/// Applies an interactive endpoint drag on a `Line` or `Arrow`, matching
/// `PointerHandler.applyResizeOrVertexTransform` in `src/input/pointer-handler.ts`:
/// - `constrain == false`: free endpoint move via [`move_shape_endpoint`].
/// - `constrain == true` (`Shift`): constrains along the original line/arrow axis
///   anchored at the opposite endpoint via [`compute_vertex_resize_transform`].
pub fn apply_endpoint_drag(
    edit: &Edit,
    handle: EndpointHandle,
    target: Vec2,
    constrain: bool,
) -> Option<Edit> {
    let Edit::Shape(sh) = edit else {
        return None;
    };
    if sh.locked
        || !matches!(
            sh.shape,
            FittedShape::Line { .. } | FittedShape::Arrow { .. }
        )
    {
        return None;
    }
    if constrain {
        let pt_idx = match handle {
            EndpointHandle::Start => 0,
            EndpointHandle::End => 1,
        };
        if let Some(vt) = compute_vertex_resize_transform(edit, pt_idx, target)
            && let Some(resized) = edit.resized(vt)
        {
            return Some(resized);
        }
    }
    edit.with_moved_endpoint(handle, target)
}

/// Applies an interactive vertex drag on a `Rectangle`, `Polygon`, `Line`, or
/// `Arrow`, matching `PointerHandler.applyResizeOrVertexTransform`:
/// - `constrain == true` (`Shift`): proportional resize via
///   [`compute_vertex_resize_transform`] (keeps `Rectangle` rectangular with 90°
///   right angles, pins opposite corner even when rotated, scales polygons uniformly).
/// - `constrain == false` and `keep_rectangular == true` (Rectangle 90° lock mode):
///   resizes the two adjacent edges while preserving 90° right angles and rotation
///   (even without `Shift`), pinning the opposite corner in world space.
/// - `constrain == false` and `keep_rectangular == false` (Free Vertex mode):
///   moves that single vertex freely (converting `Rectangle` into a 4-vertex `Polygon`).
pub fn apply_vertex_drag_with_rect_lock(
    edit: &Edit,
    vertex_index: usize,
    target: Vec2,
    constrain: bool,
    keep_rectangular: bool,
) -> Option<Edit> {
    let Edit::Shape(sh) = edit else {
        return None;
    };
    if sh.locked {
        return None;
    }
    if constrain {
        if let Some(vt) = compute_vertex_resize_transform(edit, vertex_index, target)
            && let Some(resized) = edit.resized(vt)
        {
            return Some(resized);
        }
        return edit.with_moved_vertex(vertex_index, target, true);
    }
    edit.with_moved_vertex(vertex_index, target, keep_rectangular)
}

/// Applies an interactive vertex drag with rectangle corner lock disabled (`Free Vertex`).
pub fn apply_vertex_drag(
    edit: &Edit,
    vertex_index: usize,
    target: Vec2,
    constrain: bool,
) -> Option<Edit> {
    apply_vertex_drag_with_rect_lock(edit, vertex_index, target, constrain, false)
}

/// Applies `t` to a [`ShapeStroke`], scaling geometry, stroke width, and
/// `style.corner_radius` by `t.mean_scale()` while preserving fill and highlight style.
pub fn transform_shape_stroke(shape: &ShapeStroke, t: BoxTransform) -> ShapeStroke {
    if !t.is_finite() || t.is_identity() {
        return shape.clone();
    }
    let mean_scale = t.mean_scale();
    let width = (shape.width * mean_scale).max(RESIZE_MIN_STROKE_WIDTH);
    ShapeStroke {
        shape: transform_fitted_shape(&shape.shape, t),
        width,
        style: shape.style.scaled(mean_scale),
        ..*shape
    }
}

impl Edit {
    /// Whether this annotation variant supports 8-handle resizing.
    ///
    /// Pen/highlighter strokes and all geometric shapes support resizing;
    /// `Edit::Text` is currently fixed-size and explicitly guarded off.
    #[inline]
    pub const fn supports_resize(&self) -> bool {
        matches!(self, Self::Ink(_) | Self::Shape(_))
    }

    /// Whether this annotation variant supports selection rotation.
    ///
    /// Pen/highlighter strokes and all geometric shapes support rotation;
    /// fixed-size `Edit::Text` boxes are explicitly guarded off.
    #[inline]
    pub const fn supports_rotate(&self) -> bool {
        matches!(self, Self::Ink(_) | Self::Shape(_))
    }

    /// Returns a copy of this annotation rotated by `delta` radians around
    /// `pivot` in page space, matching `PointerHandler.applyRotationDrag` in
    /// `src/input/pointer-handler.ts`:
    /// - Single selection (`pivot == own center`) spins in place without shifting
    ///   stroke points, retaining exact pressure/tilt/timestamps and style.
    /// - Multi-selection orbits `own center` around `pivot` by `delta` and adds
    ///   `delta` to `rotation`, preserving all per-point pressure/tilt metadata.
    /// - `Edit::Text` returns `None` so fixed-size text boxes are never rotated.
    pub fn rotated_around(&self, pivot: Vec2, delta: f32) -> Option<Self> {
        if !self.supports_rotate()
            || !pivot.x.is_finite()
            || !pivot.y.is_finite()
            || !delta.is_finite()
        {
            return None;
        }
        if delta.abs() <= 1e-6 {
            return Some(self.clone());
        }
        let next = match self {
            Self::Ink(stroke) => {
                let old_center = stroke.bounding_box().center();
                let new_center = rotate_point(old_center, pivot, delta);
                let dx = new_center.x - old_center.x;
                let dy = new_center.y - old_center.y;
                let next_rot = normalize_rotation(stroke.rotation + delta);
                let moved = if dx.abs() <= 1e-6 && dy.abs() <= 1e-6 {
                    stroke.with_rotation(next_rot)
                } else {
                    let mut shifted = translate_stroke(stroke, dx, dy);
                    shifted.rotation = next_rot;
                    shifted
                };
                Self::Ink(moved)
            }
            Self::Shape(shape) => {
                let old_center = shape.bounding_box().center();
                let new_center = rotate_point(old_center, pivot, delta);
                let dx = new_center.x - old_center.x;
                let dy = new_center.y - old_center.y;
                let next_rot = normalize_rotation(shape.rotation + delta);
                let mut moved = if dx.abs() <= 1e-6 && dy.abs() <= 1e-6 {
                    shape.clone()
                } else {
                    translate_shape_stroke(shape, dx, dy)
                };
                moved.rotation = next_rot;
                Self::Shape(moved)
            }
            Self::Text { .. } => return None,
        };
        next.has_finite_geometry().then_some(next)
    }

    /// Returns a copy of this `Line` or `Arrow` with one endpoint moved to `target`.
    pub fn with_moved_endpoint(&self, handle: EndpointHandle, target: Vec2) -> Option<Self> {
        let Self::Shape(sh) = self else {
            return None;
        };
        let next = Self::Shape(move_shape_endpoint(sh, handle, target)?);
        next.has_finite_geometry().then_some(next)
    }

    /// Returns a copy of this vertex-editable shape with one vertex moved to `target`.
    pub fn with_moved_vertex(
        &self,
        vertex_index: usize,
        target: Vec2,
        keep_rectangular: bool,
    ) -> Option<Self> {
        let Self::Shape(sh) = self else {
            return None;
        };
        let next = Self::Shape(move_shape_vertex(
            sh,
            vertex_index,
            target,
            keep_rectangular,
        )?);
        next.has_finite_geometry().then_some(next)
    }

    /// Returns a copy of this annotation resized by `t` in page points, or `None`
    /// when this annotation type does not support resizing (`Edit::Text`) or `t`
    /// has non-finite or non-positive scale factors.
    ///
    /// - `Edit::Ink`: maps every [`StrokePoint`] through `t` while preserving
    ///   `pressure`, `tilt_x`, `tilt_y`, `time_ms`, scales `width` by
    ///   `t.mean_scale()` (floored at `0.5`), and rebuilds geometry via
    ///   [`Stroke::with_points_and_width`].
    /// - `Edit::Shape`: transforms all [`FittedShape`] variants and scales
    ///   `width` by `t.mean_scale()` (floored at `0.5`), preserving `page`,
    ///   `color`, `opacity`, `locked`, and `rotation`.
    /// - `Edit::Text`: returns `None` so fixed-size text boxes are never corrupted.
    pub fn resized(&self, t: BoxTransform) -> Option<Self> {
        if !self.supports_resize() || !t.is_finite() || t.scale_x <= 0.0 || t.scale_y <= 0.0 {
            return None;
        }
        if t.is_identity() {
            return Some(self.clone());
        }
        let next = match self {
            Self::Ink(stroke) => Self::Ink(transform_stroke(stroke, t)),
            Self::Shape(shape) => Self::Shape(transform_shape_stroke(shape, t)),
            Self::Text { .. } => return None,
        };
        next.has_finite_geometry().then_some(next)
    }
    /// Returns a copy of this annotation translated by `(dx, dy)` in page points.
    ///
    /// - `Edit::Ink`: shifts every [`StrokePoint`] by `(dx, dy)` while preserving
    ///   `pressure`, `tilt_x`, `tilt_y`, `time_ms`, and rebuilds stroke geometry
    ///   through [`Stroke::sliced_with_points`] so stroke kind, style, pressure
    ///   settings, lock state, and rotation are preserved.
    /// - `Edit::Shape`: shifts every [`FittedShape`] variant (`Line`, `Arrow`,
    ///   `Rectangle`, `Ellipse`, `Polygon`) while preserving color, width,
    ///   opacity, page, lock state, and rotation.
    /// - `Edit::Text`: shifts `(x, y)` by `(dx, dy)` while preserving `id`,
    ///   `page`, `locked`, and `rotation`.
    ///
    /// Returns an unmodified clone when `dx` or `dy` is non-finite or both are zero.
    pub fn translated(&self, dx: f32, dy: f32) -> Self {
        if !dx.is_finite() || !dy.is_finite() || (dx == 0.0 && dy == 0.0) {
            return self.clone();
        }
        match self {
            Self::Ink(stroke) => Self::Ink(translate_stroke(stroke, dx, dy)),
            Self::Shape(shape) => Self::Shape(translate_shape_stroke(shape, dx, dy)),
            Self::Text {
                id,
                page,
                x,
                y,
                locked,
                rotation,
                card,
            } => Self::Text {
                card: card.clone(),
                id: *id,
                page: *page,
                x: *x + dx,
                y: *y + dy,
                locked: *locked,
                rotation: *rotation,
            },
        }
    }

    /// Creates an independent deep copy of this annotation targeting `page`,
    /// translated by `(dx, dy)` in page points, and assigning `new_text_id`
    /// when this is an [`Edit::Text`].
    ///
    /// Preserves all style, stroke kind, pressure/tilt metadata, shape geometry,
    /// lock state, and rotation while guaranteeing independent stroke raster caches.
    pub fn cloned_for_page_and_offset(
        &self,
        page: usize,
        dx: f32,
        dy: f32,
        new_text_id: Option<u64>,
    ) -> Self {
        let shifted = self.translated(dx, dy);
        match shifted {
            Self::Ink(stroke) => Self::Ink(stroke.with_page_cloned(page)),
            Self::Shape(mut shape) => {
                shape.page = page;
                Self::Shape(shape)
            }
            Self::Text {
                id,
                x,
                y,
                locked,
                rotation,
                card,
                ..
            } => Self::Text {
                card,
                id: new_text_id.unwrap_or(id),
                page,
                x,
                y,
                locked,
                rotation,
            },
        }
    }

    /// Validates that all geometric coordinates, dimensions, and style scalars
    /// are finite (and dimensions non-negative).
    pub(super) fn has_finite_geometry(&self) -> bool {
        match self {
            Self::Ink(s) => {
                s.width().is_finite()
                    && s.width() >= 0.0
                    && s.opacity().is_finite()
                    && s.rotation.is_finite()
                    && s.points().iter().all(|p| {
                        p.x.is_finite()
                            && p.y.is_finite()
                            && p.pressure.is_finite()
                            && p.tilt_x.is_none_or(f32::is_finite)
                            && p.tilt_y.is_none_or(f32::is_finite)
                            && p.time_ms.is_finite()
                    })
            }
            Self::Shape(s) => {
                s.width.is_finite()
                    && s.width >= 0.0
                    && s.opacity.is_finite()
                    && s.rotation.is_finite()
                    && s.style.is_finite()
                    && fitted_shape_is_finite(&s.shape)
            }
            Self::Text { x, y, rotation, .. } => {
                x.is_finite() && y.is_finite() && rotation.is_finite()
            }
        }
    }
}

fn transform_stroke(stroke: &Stroke, t: BoxTransform) -> Stroke {
    let points = stroke
        .points()
        .iter()
        .map(|pt| {
            let mapped = t.map_point(Vec2::new(pt.x, pt.y));
            StrokePoint {
                x: mapped.x,
                y: mapped.y,
                ..*pt
            }
        })
        .collect();
    let width = (stroke.width() * t.mean_scale()).max(RESIZE_MIN_STROKE_WIDTH);
    stroke.with_points_and_width(points, width)
}

fn transform_fitted_shape(shape: &FittedShape, t: BoxTransform) -> FittedShape {
    match shape {
        FittedShape::Line { p0, p1 } => FittedShape::Line {
            p0: t.map_point(*p0),
            p1: t.map_point(*p1),
        },
        FittedShape::Arrow { p0, p1 } => FittedShape::Arrow {
            p0: t.map_point(*p0),
            p1: t.map_point(*p1),
        },
        FittedShape::Rectangle { box_rect } => {
            let mapped = t.map_rect(*box_rect);
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: mapped.x,
                    y: mapped.y,
                    width: mapped.width.max(0.25),
                    height: mapped.height.max(0.25),
                },
            }
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            let center = t.map_point(Vec2::new(*cx, *cy));
            FittedShape::Ellipse {
                cx: center.x,
                cy: center.y,
                rx: (*rx * t.scale_x.abs()).max(0.25),
                ry: (*ry * t.scale_y.abs()).max(0.25),
            }
        }
        FittedShape::Polyline { points } => FittedShape::Polyline {
            points: points.iter().map(|&p| t.map_point(p)).collect(),
        },
        FittedShape::Polygon { points } => FittedShape::Polygon {
            points: points.iter().map(|&p| t.map_point(p)).collect(),
        },
    }
}

fn translate_stroke(stroke: &Stroke, dx: f32, dy: f32) -> Stroke {
    let points = stroke
        .points()
        .iter()
        .map(|pt| StrokePoint {
            x: pt.x + dx,
            y: pt.y + dy,
            ..*pt
        })
        .collect();
    stroke.sliced_with_points(points)
}

fn translate_shape_stroke(shape: &ShapeStroke, dx: f32, dy: f32) -> ShapeStroke {
    ShapeStroke {
        shape: translate_fitted_shape(&shape.shape, dx, dy),
        ..*shape
    }
}

fn translate_fitted_shape(shape: &FittedShape, dx: f32, dy: f32) -> FittedShape {
    match shape {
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
            cx: *cx + dx,
            cy: *cy + dy,
            rx: *rx,
            ry: *ry,
        },
        FittedShape::Polyline { points } => FittedShape::Polyline {
            points: points
                .iter()
                .map(|p| Vec2::new(p.x + dx, p.y + dy))
                .collect(),
        },
        FittedShape::Polygon { points } => FittedShape::Polygon {
            points: points
                .iter()
                .map(|p| Vec2::new(p.x + dx, p.y + dy))
                .collect(),
        },
    }
}

fn fitted_shape_is_finite(shape: &FittedShape) -> bool {
    match shape {
        FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => {
            p0.x.is_finite() && p0.y.is_finite() && p1.x.is_finite() && p1.y.is_finite()
        }
        FittedShape::Rectangle { box_rect } => {
            box_rect.x.is_finite()
                && box_rect.y.is_finite()
                && box_rect.width.is_finite()
                && box_rect.height.is_finite()
                && box_rect.width >= 0.0
                && box_rect.height >= 0.0
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            cx.is_finite()
                && cy.is_finite()
                && rx.is_finite()
                && ry.is_finite()
                && *rx >= 0.0
                && *ry >= 0.0
        }
        FittedShape::Polyline { points } => {
            points.len() >= 2 && points.iter().all(|p| p.x.is_finite() && p.y.is_finite())
        }
        FittedShape::Polygon { points } => {
            points.iter().all(|p| p.x.is_finite() && p.y.is_finite())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::{HighlighterBlendMode, HighlighterTip, PenMode, SmoothingPreset, StrokeKind};
    use crate::input::{PressureCurve, PressureStrength};

    #[test]
    fn translated_ink_preserves_pressure_tilt_style_and_rebuilds_geometry() {
        let mut stroke = Stroke::from_parts(
            2,
            StrokeKind::Pen(PenMode::Pressure),
            4.5,
            0x2563eb,
            0.85,
            true,
            PressureCurve::Soft,
            PressureStrength::Strong,
            SmoothingPreset::High,
            vec![
                StrokePoint {
                    x: 10.0,
                    y: 20.0,
                    pressure: 0.25,
                    tilt_x: Some(12.0),
                    tilt_y: Some(-5.0),
                    time_ms: 100.0,
                },
                StrokePoint {
                    x: 50.0,
                    y: 25.0,
                    pressure: 0.85,
                    tilt_x: Some(18.0),
                    tilt_y: Some(-2.0),
                    time_ms: 120.0,
                },
                StrokePoint {
                    x: 90.0,
                    y: 20.0,
                    pressure: 0.40,
                    tilt_x: None,
                    tilt_y: Some(3.0),
                    time_ms: 145.0,
                },
            ],
        );
        stroke.locked = true;
        stroke.rotation = 0.35;
        let orig_bbox = stroke.bounding_box();
        let edit = Edit::Ink(stroke);

        let moved = edit.translated(30.0, -15.0);
        let Edit::Ink(moved_stroke) = &moved else {
            panic!("expected Edit::Ink");
        };

        assert_eq!(moved_stroke.page, 2);
        assert_eq!(moved_stroke.kind, StrokeKind::Pen(PenMode::Pressure));
        assert!((moved_stroke.width() - 4.5).abs() < 1e-6);
        assert_eq!(moved_stroke.color(), 0x2563eb);
        assert!((moved_stroke.opacity() - 0.85).abs() < 1e-6);
        assert!(moved_stroke.has_pressure());
        assert_eq!(moved_stroke.pressure_curve(), PressureCurve::Soft);
        assert_eq!(moved_stroke.pressure_strength(), PressureStrength::Strong);
        assert_eq!(moved_stroke.smoothing(), SmoothingPreset::High);
        assert!(moved_stroke.locked);
        assert!((moved_stroke.rotation - 0.35).abs() < 1e-6);

        let pts = moved_stroke.points();
        assert_eq!(pts.len(), 3);
        assert_eq!(
            pts[0],
            StrokePoint {
                x: 40.0,
                y: 5.0,
                pressure: 0.25,
                tilt_x: Some(12.0),
                tilt_y: Some(-5.0),
                time_ms: 100.0,
            }
        );
        assert_eq!(
            pts[1],
            StrokePoint {
                x: 80.0,
                y: 10.0,
                pressure: 0.85,
                tilt_x: Some(18.0),
                tilt_y: Some(-2.0),
                time_ms: 120.0,
            }
        );
        assert_eq!(
            pts[2],
            StrokePoint {
                x: 120.0,
                y: 5.0,
                pressure: 0.40,
                tilt_x: None,
                tilt_y: Some(3.0),
                time_ms: 145.0,
            }
        );

        let moved_bbox = moved_stroke.bounding_box();
        assert!((moved_bbox.x - (orig_bbox.x + 30.0)).abs() < 1e-3);
        assert!((moved_bbox.y - (orig_bbox.y - 15.0)).abs() < 1e-3);
        assert!((moved_bbox.width - orig_bbox.width).abs() < 1e-3);
        assert!((moved_bbox.height - orig_bbox.height).abs() < 1e-3);
        assert!(!moved_stroke.outline_cmds().is_empty());
        assert!(moved.contains(2, 80.0, 10.0));
        assert!(!moved.contains(2, 10.0, 20.0));
    }

    #[test]
    fn translated_highlighter_preserves_highlighter_kind_and_bounds() {
        let hl = Stroke::from_parts(
            1,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            18.0,
            0xfacc15,
            0.4,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Subtle,
            vec![
                StrokePoint::new(20.0, 40.0, 0.5),
                StrokePoint::new(120.0, 40.0, 0.5),
            ],
        );
        let moved = Edit::Ink(hl).translated(-10.0, 60.0);
        let Edit::Ink(ms) = &moved else {
            panic!("expected Edit::Ink");
        };
        assert!(ms.is_highlighter());
        assert_eq!(
            ms.kind,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            }
        );
        assert_eq!(ms.points()[0].x, 10.0);
        assert_eq!(ms.points()[0].y, 100.0);
        assert_eq!(ms.points()[1].x, 110.0);
        assert_eq!(ms.points()[1].y, 100.0);
        assert!(moved.contains(1, 60.0, 100.0));
        assert!(!moved.contains(1, 60.0, 40.0));
    }

    #[test]
    fn translated_covers_all_fitted_shapes_and_preserves_style() {
        let make_shape = |shape: FittedShape| {
            Edit::Shape(ShapeStroke {
                page: 3,
                shape,
                color: 0xdc2626,
                width: 2.5,
                opacity: 0.75,
                style: Default::default(),
                locked: false,
                rotation: 0.2,
            })
        };

        let cases = vec![
            (
                FittedShape::Line {
                    p0: Vec2::new(10.0, 20.0),
                    p1: Vec2::new(60.0, 40.0),
                },
                FittedShape::Line {
                    p0: Vec2::new(25.0, 15.0),
                    p1: Vec2::new(75.0, 35.0),
                },
            ),
            (
                FittedShape::Arrow {
                    p0: Vec2::new(5.0, 10.0),
                    p1: Vec2::new(45.0, 50.0),
                },
                FittedShape::Arrow {
                    p0: Vec2::new(20.0, 5.0),
                    p1: Vec2::new(60.0, 45.0),
                },
            ),
            (
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 10.0,
                        y: 20.0,
                        width: 80.0,
                        height: 40.0,
                    },
                },
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 25.0,
                        y: 15.0,
                        width: 80.0,
                        height: 40.0,
                    },
                },
            ),
            (
                FittedShape::Ellipse {
                    cx: 50.0,
                    cy: 60.0,
                    rx: 25.0,
                    ry: 15.0,
                },
                FittedShape::Ellipse {
                    cx: 65.0,
                    cy: 55.0,
                    rx: 25.0,
                    ry: 15.0,
                },
            ),
            (
                FittedShape::Polygon {
                    points: vec![
                        Vec2::new(0.0, 0.0),
                        Vec2::new(40.0, 0.0),
                        Vec2::new(20.0, 30.0),
                    ],
                },
                FittedShape::Polygon {
                    points: vec![
                        Vec2::new(15.0, -5.0),
                        Vec2::new(55.0, -5.0),
                        Vec2::new(35.0, 25.0),
                    ],
                },
            ),
        ];

        for (input, expected) in cases {
            let moved = make_shape(input).translated(15.0, -5.0);
            let Edit::Shape(s) = moved else {
                panic!("expected Edit::Shape");
            };
            assert_eq!(s.shape, expected);
            assert_eq!(s.page, 3);
            assert_eq!(s.color, 0xdc2626);
            assert!((s.width - 2.5).abs() < 1e-6);
            assert!((s.opacity - 0.75).abs() < 1e-6);
            assert!(!s.locked);
            assert!((s.rotation - 0.2).abs() < 1e-6);
        }
    }

    #[test]
    fn translated_text_shifts_anchor_and_preserves_metadata() {
        let text = Edit::Text {
            card: None,
            id: 42,
            page: 4,
            x: 100.0,
            y: 200.0,
            locked: true,
            rotation: 0.5,
        };
        let moved = text.translated(-25.0, 40.0);
        match moved {
            Edit::Text {
                id,
                page,
                x,
                y,
                locked,
                rotation,
                ..
            } => {
                assert_eq!(id, 42);
                assert_eq!(page, 4);
                assert!((x - 75.0).abs() < 1e-6);
                assert!((y - 240.0).abs() < 1e-6);
                assert!(locked);
                assert!((rotation - 0.5).abs() < 1e-6);
            }
            _ => panic!("expected Edit::Text"),
        }
    }

    #[test]
    fn translated_ignores_non_finite_and_zero_deltas() {
        let text = Edit::Text {
            card: None,
            id: 7,
            page: 0,
            x: 12.0,
            y: 34.0,
            locked: false,
            rotation: 0.0,
        };
        for (dx, dy) in [
            (0.0, 0.0),
            (f32::NAN, 10.0),
            (10.0, f32::INFINITY),
            (f32::NEG_INFINITY, 0.0),
        ] {
            let out = text.translated(dx, dy);
            let Edit::Text { x, y, .. } = out else {
                panic!("expected Edit::Text");
            };
            assert_eq!((x, y), (12.0, 34.0));
        }
    }

    #[test]
    fn compute_resize_transform_anchors_all_eight_handles_and_clamps_minimum_size() {
        let m = PageRect {
            x: 50.0,
            y: 40.0,
            width: 200.0,
            height: 100.0,
        };
        let x2_orig = m.x + m.width;
        let y2_orig = m.y + m.height;

        // SE: NW corner anchored at (50, 40)
        let t_se = compute_resize_transform(
            m,
            ResizeHandle::Se,
            Vec2::new(x2_orig, y2_orig),
            Vec2::new(x2_orig + 100.0, y2_orig + 50.0),
            false,
        );
        let r_se = t_se.map_rect(m);
        assert!((r_se.x - m.x).abs() < 1e-4);
        assert!((r_se.y - m.y).abs() < 1e-4);
        assert!((r_se.width - 300.0).abs() < 1e-4);
        assert!((r_se.height - 150.0).abs() < 1e-4);

        // NW: SE corner anchored at (250, 140)
        let t_nw = compute_resize_transform(
            m,
            ResizeHandle::Nw,
            Vec2::new(m.x, m.y),
            Vec2::new(m.x - 40.0, m.y - 20.0),
            false,
        );
        let r_nw = t_nw.map_rect(m);
        assert!((r_nw.x + r_nw.width - x2_orig).abs() < 1e-4);
        assert!((r_nw.y + r_nw.height - y2_orig).abs() < 1e-4);
        assert!((r_nw.width - 240.0).abs() < 1e-4);
        assert!((r_nw.height - 120.0).abs() < 1e-4);

        // NE: SW corner anchored at (50, 140)
        let t_ne = compute_resize_transform(
            m,
            ResizeHandle::Ne,
            Vec2::new(x2_orig, m.y),
            Vec2::new(x2_orig + 50.0, m.y - 25.0),
            false,
        );
        let r_ne = t_ne.map_rect(m);
        assert!((r_ne.x - m.x).abs() < 1e-4);
        assert!((r_ne.y + r_ne.height - y2_orig).abs() < 1e-4);
        assert!((r_ne.width - 250.0).abs() < 1e-4);
        assert!((r_ne.height - 125.0).abs() < 1e-4);

        // SW: NE corner anchored at (250, 40)
        let t_sw = compute_resize_transform(
            m,
            ResizeHandle::Sw,
            Vec2::new(m.x, y2_orig),
            Vec2::new(m.x - 50.0, y2_orig + 25.0),
            false,
        );
        let r_sw = t_sw.map_rect(m);
        assert!((r_sw.x + r_sw.width - x2_orig).abs() < 1e-4);
        assert!((r_sw.y - m.y).abs() < 1e-4);
        assert!((r_sw.width - 250.0).abs() < 1e-4);
        assert!((r_sw.height - 125.0).abs() < 1e-4);

        // Edge handles scale only their axis and anchor the opposite edge.
        let t_n = compute_resize_transform(
            m,
            ResizeHandle::N,
            Vec2::new(150.0, m.y),
            Vec2::new(175.0, m.y + 30.0),
            false,
        );
        let r_n = t_n.map_rect(m);
        assert!((r_n.x - m.x).abs() < 1e-4 && (r_n.width - m.width).abs() < 1e-4);
        assert!((r_n.y + r_n.height - y2_orig).abs() < 1e-4 && (r_n.height - 70.0).abs() < 1e-4);

        let t_s = compute_resize_transform(
            m,
            ResizeHandle::S,
            Vec2::new(150.0, y2_orig),
            Vec2::new(120.0, y2_orig + 40.0),
            false,
        );
        let r_s = t_s.map_rect(m);
        assert!((r_s.x - m.x).abs() < 1e-4 && (r_s.width - m.width).abs() < 1e-4);
        assert!((r_s.y - m.y).abs() < 1e-4 && (r_s.height - 140.0).abs() < 1e-4);

        let t_e = compute_resize_transform(
            m,
            ResizeHandle::E,
            Vec2::new(x2_orig, 90.0),
            Vec2::new(x2_orig + 60.0, 120.0),
            false,
        );
        let r_e = t_e.map_rect(m);
        assert!((r_e.y - m.y).abs() < 1e-4 && (r_e.height - m.height).abs() < 1e-4);
        assert!((r_e.x - m.x).abs() < 1e-4 && (r_e.width - 260.0).abs() < 1e-4);

        let t_w = compute_resize_transform(
            m,
            ResizeHandle::W,
            Vec2::new(m.x, 90.0),
            Vec2::new(m.x + 60.0, 60.0),
            false,
        );
        let r_w = t_w.map_rect(m);
        assert!((r_w.y - m.y).abs() < 1e-4 && (r_w.height - m.height).abs() < 1e-4);
        assert!((r_w.x + r_w.width - x2_orig).abs() < 1e-4 && (r_w.width - 140.0).abs() < 1e-4);

        // Dragging past the opposite edge clamps cleanly to RESIZE_MIN_BOX_SIZE (8.0) without inverting.
        let t_clamp = compute_resize_transform(
            m,
            ResizeHandle::Nw,
            Vec2::new(m.x, m.y),
            Vec2::new(m.x + 500.0, m.y + 500.0),
            false,
        );
        let r_clamp = t_clamp.map_rect(m);
        assert!((r_clamp.width - RESIZE_MIN_BOX_SIZE).abs() < 1e-4);
        assert!((r_clamp.height - RESIZE_MIN_BOX_SIZE).abs() < 1e-4);
        assert!((r_clamp.x + r_clamp.width - x2_orig).abs() < 1e-4);
        assert!((r_clamp.y + r_clamp.height - y2_orig).abs() < 1e-4);
    }

    #[test]
    fn compute_resize_transform_shift_locks_aspect_on_corners_and_edges_like_main() {
        // Mirrors `src/core/__tests__/pure-logic.node-test.ts` (2:1 box).
        let box_rect = PageRect {
            x: 50.0,
            y: 50.0,
            width: 200.0,
            height: 100.0,
        };

        // Corner resize with Shift: dominant relative delta wins, uniform scale.
        let t_corner = compute_resize_transform(
            box_rect,
            ResizeHandle::Se,
            Vec2::new(250.0, 150.0),
            Vec2::new(350.0, 160.0),
            true,
        );
        assert!((t_corner.scale_x - t_corner.scale_y).abs() < 1e-6);
        assert!((t_corner.scale_x - 1.5).abs() < 1e-6);
        let r_corner = t_corner.map_rect(box_rect);
        assert!((r_corner.x - 50.0).abs() < 1e-4 && (r_corner.y - 50.0).abs() < 1e-4);
        assert!((r_corner.width / r_corner.height - 2.0).abs() < 1e-5);

        // Edge resize ('e') with Shift scales uniformly around vertical center!
        let t_edge_e = compute_resize_transform(
            box_rect,
            ResizeHandle::E,
            Vec2::new(250.0, 100.0),
            Vec2::new(350.0, 100.0),
            true,
        );
        assert!((t_edge_e.scale_x - 1.5).abs() < 1e-6);
        assert!((t_edge_e.scale_y - 1.5).abs() < 1e-6);
        let r_edge_e = t_edge_e.map_rect(box_rect);
        assert!((r_edge_e.x - 50.0).abs() < 1e-4);
        assert!((r_edge_e.center().y - box_rect.center().y).abs() < 1e-4);
        assert!((r_edge_e.width - 300.0).abs() < 1e-4 && (r_edge_e.height - 150.0).abs() < 1e-4);

        // Edge resize ('n') with Shift scales uniformly around horizontal center, anchoring bottom!
        let t_edge_n = compute_resize_transform(
            box_rect,
            ResizeHandle::N,
            Vec2::new(150.0, 50.0),
            Vec2::new(150.0, 0.0),
            true,
        );
        assert!((t_edge_n.scale_x - 1.5).abs() < 1e-6);
        assert!((t_edge_n.scale_y - 1.5).abs() < 1e-6);
        let r_edge_n = t_edge_n.map_rect(box_rect);
        assert!((r_edge_n.center().x - box_rect.center().x).abs() < 1e-4);
        assert!((r_edge_n.y + r_edge_n.height - 150.0).abs() < 1e-4);

        // Thin horizontal stroke (100x6) stretched along E without Shift keeps Y exact.
        let thin = PageRect {
            x: 20.0,
            y: 100.0,
            width: 100.0,
            height: 6.0,
        };
        let t_thin = compute_resize_transform(
            thin,
            ResizeHandle::E,
            Vec2::new(120.0, 103.0),
            Vec2::new(170.0, 103.0),
            false,
        );
        assert!((t_thin.scale_x - 1.5).abs() < 1e-6);
        assert!((t_thin.scale_y - 1.0).abs() < 1e-6);
        assert!((t_thin.dy).abs() < 1e-6);
    }

    #[test]
    fn resized_ink_scales_points_and_width_preserving_pressure_tilt_timestamps_and_style() {
        let mut pen = Stroke::from_parts(
            1,
            StrokeKind::Pen(PenMode::Pressure),
            4.0,
            0x2563eb,
            0.8,
            true,
            PressureCurve::Firm,
            PressureStrength::Strong,
            SmoothingPreset::High,
            vec![
                StrokePoint {
                    x: 20.0,
                    y: 40.0,
                    pressure: 0.2,
                    tilt_x: Some(10.0),
                    tilt_y: Some(-4.0),
                    time_ms: 111.0,
                },
                StrokePoint {
                    x: 120.0,
                    y: 90.0,
                    pressure: 0.9,
                    tilt_x: Some(-8.0),
                    tilt_y: Some(6.0),
                    time_ms: 155.0,
                },
            ],
        );
        pen.rotation = 0.25;
        let t = BoxTransform {
            dx: 10.0,
            dy: -5.0,
            scale_x: 2.0,
            scale_y: 1.5,
            origin_x: 20.0,
            origin_y: 40.0,
        };
        let resized = Edit::Ink(pen).resized(t).expect("ink supports resize");
        let Edit::Ink(rs) = &resized else {
            panic!("expected Edit::Ink");
        };
        assert_eq!(rs.page, 1);
        assert_eq!(rs.kind, StrokeKind::Pen(PenMode::Pressure));
        assert!((rs.width() - 4.0 * 1.75).abs() < 1e-5);
        assert_eq!(rs.color(), 0x2563eb);
        assert!((rs.opacity() - 0.8).abs() < 1e-6);
        assert!(rs.has_pressure());
        assert_eq!(rs.pressure_curve(), PressureCurve::Firm);
        assert_eq!(rs.pressure_strength(), PressureStrength::Strong);
        assert_eq!(rs.smoothing(), SmoothingPreset::High);
        assert!((rs.rotation - 0.25).abs() < 1e-6);
        assert_eq!(
            rs.points()[0],
            StrokePoint {
                x: 30.0,
                y: 35.0,
                pressure: 0.2,
                tilt_x: Some(10.0),
                tilt_y: Some(-4.0),
                time_ms: 111.0,
            }
        );
        assert_eq!(
            rs.points()[1],
            StrokePoint {
                x: 230.0,
                y: 110.0,
                pressure: 0.9,
                tilt_x: Some(-8.0),
                tilt_y: Some(6.0),
                time_ms: 155.0,
            }
        );
        assert!(!rs.outline_cmds().is_empty());

        // Extreme shrink clamps stroke width to >= 0.5 matching main.
        let tiny_t = BoxTransform {
            dx: 0.0,
            dy: 0.0,
            scale_x: 0.05,
            scale_y: 0.05,
            origin_x: 20.0,
            origin_y: 40.0,
        };
        let Edit::Ink(shrunk) = resized.resized(tiny_t).unwrap() else {
            panic!("expected Edit::Ink");
        };
        assert!((shrunk.width() - 0.5).abs() < 1e-6);

        // Highlighter preserves tip/blend/straight_line and scales width.
        let hl = Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            },
            16.0,
            0xfacc15,
            0.38,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::Subtle,
            vec![
                StrokePoint::new(10.0, 20.0, 0.5),
                StrokePoint::new(110.0, 20.0, 0.5),
            ],
        );
        let Edit::Ink(rhl) = Edit::Ink(hl)
            .resized(BoxTransform {
                dx: 0.0,
                dy: 0.0,
                scale_x: 1.5,
                scale_y: 1.5,
                origin_x: 10.0,
                origin_y: 20.0,
            })
            .unwrap()
        else {
            panic!("expected Edit::Ink");
        };
        assert_eq!(
            rhl.kind,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: true,
            }
        );
        assert!((rhl.width() - 24.0).abs() < 1e-5);
        assert!((rhl.points()[1].x - 160.0).abs() < 1e-5);
    }

    #[test]
    fn resized_transforms_all_shapes_and_explicitly_guards_text_and_invalid_transforms() {
        let t = BoxTransform {
            dx: 0.0,
            dy: 0.0,
            scale_x: 2.0,
            scale_y: 3.0,
            origin_x: 10.0,
            origin_y: 20.0,
        };
        let make = |shape: FittedShape| {
            Edit::Shape(ShapeStroke {
                page: 2,
                shape,
                color: 0x16a34a,
                width: 2.0,
                opacity: 0.9,
                style: Default::default(),
                locked: false,
                rotation: 0.1,
            })
        };

        let cases = vec![
            (
                FittedShape::Line {
                    p0: Vec2::new(10.0, 20.0),
                    p1: Vec2::new(60.0, 40.0),
                },
                FittedShape::Line {
                    p0: Vec2::new(10.0, 20.0),
                    p1: Vec2::new(110.0, 80.0),
                },
            ),
            (
                FittedShape::Arrow {
                    p0: Vec2::new(20.0, 30.0),
                    p1: Vec2::new(50.0, 60.0),
                },
                FittedShape::Arrow {
                    p0: Vec2::new(30.0, 50.0),
                    p1: Vec2::new(90.0, 140.0),
                },
            ),
            (
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 10.0,
                        y: 20.0,
                        width: 40.0,
                        height: 30.0,
                    },
                },
                FittedShape::Rectangle {
                    box_rect: PageRect {
                        x: 10.0,
                        y: 20.0,
                        width: 80.0,
                        height: 90.0,
                    },
                },
            ),
            (
                FittedShape::Ellipse {
                    cx: 50.0,
                    cy: 40.0,
                    rx: 20.0,
                    ry: 10.0,
                },
                FittedShape::Ellipse {
                    cx: 90.0,
                    cy: 80.0,
                    rx: 40.0,
                    ry: 30.0,
                },
            ),
            (
                FittedShape::Polygon {
                    points: vec![
                        Vec2::new(10.0, 20.0),
                        Vec2::new(50.0, 20.0),
                        Vec2::new(30.0, 50.0),
                    ],
                },
                FittedShape::Polygon {
                    points: vec![
                        Vec2::new(10.0, 20.0),
                        Vec2::new(90.0, 20.0),
                        Vec2::new(50.0, 110.0),
                    ],
                },
            ),
        ];

        for (input, expected) in cases {
            let Edit::Shape(out) = make(input).resized(t).expect("shape supports resize") else {
                panic!("expected Edit::Shape");
            };
            assert_eq!(out.shape, expected);
            assert!((out.width - 2.0 * 2.5).abs() < 1e-5);
            assert_eq!(out.page, 2);
            assert_eq!(out.color, 0x16a34a);
            assert!((out.opacity - 0.9).abs() < 1e-6);
            assert!((out.rotation - 0.1).abs() < 1e-6);
        }

        // Edit::Text is fixed-size and explicitly guarded off.
        let text = Edit::Text {
            card: None,
            id: 9,
            page: 0,
            x: 10.0,
            y: 20.0,
            locked: false,
            rotation: 0.0,
        };
        assert!(!text.supports_resize());
        assert!(text.resized(t).is_none());

        // Non-finite or non-positive scales are rejected cleanly.
        let rect = make(FittedShape::Rectangle {
            box_rect: PageRect {
                x: 10.0,
                y: 20.0,
                width: 40.0,
                height: 30.0,
            },
        });
        for bad in [
            BoxTransform { scale_x: 0.0, ..t },
            BoxTransform { scale_y: -1.0, ..t },
            BoxTransform { dx: f32::NAN, ..t },
            BoxTransform {
                scale_x: f32::INFINITY,
                ..t
            },
        ] {
            assert!(rect.resized(bad).is_none());
        }
    }

    #[test]
    fn compute_rotation_delta_matches_main_crossing_neg_x_and_shift_15_snap() {
        let pivot = Vec2::new(100.0, 100.0);
        // Start directly above pivot (top rotation handle, -90 deg).
        let top = Vec2::new(100.0, 40.0);
        // Sweep 90° CW to right of pivot.
        let right = Vec2::new(160.0, 100.0);
        let d_cw = compute_rotation_delta(pivot, top, right, false);
        assert!((d_cw - std::f32::consts::FRAC_PI_2).abs() < 1e-5);

        // Sweep 90° CCW to left of pivot.
        let left = Vec2::new(40.0, 100.0);
        let d_ccw = compute_rotation_delta(pivot, top, left, false);
        assert!((d_ccw + std::f32::consts::FRAC_PI_2).abs() < 1e-5);

        // Crossing the -x axis from 170° to -170° (+20° CW) must NOT spin backwards by -340°.
        let a_start = 170.0_f32.to_radians();
        let a_end = -170.0_f32.to_radians();
        let p_start = Vec2::new(
            pivot.x + a_start.cos() * 50.0,
            pivot.y + a_start.sin() * 50.0,
        );
        let p_end = Vec2::new(pivot.x + a_end.cos() * 50.0, pivot.y + a_end.sin() * 50.0);
        let cross = compute_rotation_delta(pivot, p_start, p_end, false);
        assert!((cross - 20.0_f32.to_radians()).abs() < 1e-4);

        // Shift snaps to nearest 15° (PI / 12): 22° -> 15°, 23° -> 30°, -8° -> -15°.
        for (deg, snapped_deg) in [
            (22.0_f32, 15.0_f32),
            (23.0, 30.0),
            (-8.0, -15.0),
            (5.0, 0.0),
        ] {
            let a = -std::f32::consts::FRAC_PI_2 + deg.to_radians();
            let cur = Vec2::new(pivot.x + a.cos() * 50.0, pivot.y + a.sin() * 50.0);
            let snapped = compute_rotation_delta(pivot, top, cur, true);
            assert!(
                (snapped - snapped_deg.to_radians()).abs() < 1e-5,
                "deg={deg} expected {snapped_deg}°, got {}°",
                snapped.to_degrees()
            );
        }

        // Degenerate / non-finite inputs safely return 0.
        assert_eq!(compute_rotation_delta(pivot, top, pivot, false), 0.0);
        assert_eq!(
            compute_rotation_delta(pivot, top, Vec2::new(f32::NAN, 0.0), true),
            0.0
        );

        // normalize_rotation wraps full turns cleanly to 0 and keeps (-PI, PI].
        assert_eq!(normalize_rotation(std::f32::consts::TAU), 0.0);
        assert_eq!(normalize_rotation(-std::f32::consts::TAU), 0.0);
        assert!(
            (normalize_rotation(3.0 * std::f32::consts::FRAC_PI_2) + std::f32::consts::FRAC_PI_2)
                .abs()
                < 1e-5
        );
    }

    #[test]
    fn rotated_around_preserves_pressure_tilt_and_covers_all_shapes_and_text_guard() {
        let mut pen = Stroke::from_parts(
            1,
            StrokeKind::Pen(PenMode::Pressure),
            5.0,
            0x2563eb,
            0.9,
            true,
            PressureCurve::Firm,
            PressureStrength::Strong,
            SmoothingPreset::Medium,
            vec![
                StrokePoint {
                    x: 40.0,
                    y: 100.0,
                    pressure: 0.2,
                    tilt_x: Some(15.0),
                    tilt_y: Some(-8.0),
                    time_ms: 10.0,
                },
                StrokePoint {
                    x: 120.0,
                    y: 100.0,
                    pressure: 0.92,
                    tilt_x: Some(22.0),
                    tilt_y: Some(4.0),
                    time_ms: 35.0,
                },
            ],
        );
        pen.rotation = 0.0;
        let orig_center = pen.bounding_box().center();
        let orig_pts = pen.points().to_vec();
        let pen_edit = Edit::Ink(pen);

        // 1. Single-item spin in place keeps exact points, pressure, tilt, and timestamps.
        let spun = pen_edit
            .rotated_around(orig_center, std::f32::consts::FRAC_PI_2)
            .expect("pen supports rotate");
        let Edit::Ink(spun_s) = &spun else {
            panic!("expected Edit::Ink");
        };
        assert!((spun_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-5);
        assert_eq!(spun_s.points(), orig_pts.as_slice());
        assert!(spun_s.has_pressure());
        assert_eq!(spun_s.pressure_curve(), PressureCurve::Firm);
        assert_eq!(spun_s.pressure_strength(), PressureStrength::Strong);
        // Rotated horizontal stroke (40..120, 100) around (80, 100) by 90° now hits vertical (80, 70).
        assert!(spun.contains(1, 80.0, 70.0));
        assert!(!spun.contains(1, 45.0, 100.0));

        // 2. Multi-select orbital rotation shifts center around external pivot while keeping pressure.
        let pivot = Vec2::new(200.0, 100.0);
        let orbited = pen_edit
            .rotated_around(pivot, std::f32::consts::FRAC_PI_2)
            .expect("orbital pen rotate");
        let Edit::Ink(orb_s) = &orbited else {
            panic!("expected Edit::Ink");
        };
        let expected_c = rotate_point(orig_center, pivot, std::f32::consts::FRAC_PI_2);
        assert!(orb_s.bounding_box().center().dist(expected_c) < 1e-2);
        assert!((orb_s.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-5);
        for (p_orig, p_orb) in orig_pts.iter().zip(orb_s.points().iter()) {
            assert_eq!(p_orig.pressure, p_orb.pressure);
            assert_eq!(p_orig.tilt_x, p_orb.tilt_x);
            assert_eq!(p_orig.tilt_y, p_orb.tilt_y);
            assert_eq!(p_orig.time_ms, p_orb.time_ms);
        }

        // 3. Highlighter & all 5 shape variants rotate cleanly around pivot.
        let hl = Edit::Ink(Stroke::from_parts(
            0,
            StrokeKind::Highlighter {
                tip: HighlighterTip::Chisel,
                blend_mode: HighlighterBlendMode::Multiply,
                straight_line: false,
            },
            16.0,
            0xfacc15,
            0.4,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(20.0, 50.0, 0.5),
                StrokePoint::new(100.0, 50.0, 0.5),
            ],
        ));
        let hl_rot = hl.rotated_around(pivot, 0.5).expect("highlighter rotates");
        let Edit::Ink(hl_s) = hl_rot else {
            panic!("expected highlighter");
        };
        assert!(hl_s.is_highlighter());
        assert!((hl_s.rotation - 0.5).abs() < 1e-5);

        let shapes = [
            FittedShape::Line {
                p0: Vec2::new(20.0, 20.0),
                p1: Vec2::new(80.0, 20.0),
            },
            FittedShape::Arrow {
                p0: Vec2::new(20.0, 40.0),
                p1: Vec2::new(80.0, 40.0),
            },
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 20.0,
                    y: 60.0,
                    width: 60.0,
                    height: 30.0,
                },
            },
            FittedShape::Ellipse {
                cx: 50.0,
                cy: 120.0,
                rx: 30.0,
                ry: 15.0,
            },
            FittedShape::Polygon {
                points: vec![
                    Vec2::new(20.0, 160.0),
                    Vec2::new(80.0, 160.0),
                    Vec2::new(50.0, 130.0),
                ],
            },
        ];
        for shape in shapes {
            let edit = Edit::Shape(ShapeStroke {
                page: 0,
                shape,
                color: 0xdc2626,
                width: 3.0,
                opacity: 0.8,
                style: Default::default(),
                locked: false,
                rotation: 0.25,
            });
            let c0 = match &edit {
                Edit::Shape(s) => s.bounding_box().center(),
                _ => unreachable!(),
            };
            let out = edit.rotated_around(pivot, 0.5).expect("shape rotates");
            let Edit::Shape(out_s) = out else {
                panic!("expected Edit::Shape");
            };
            assert!((out_s.rotation - 0.75).abs() < 1e-5);
            let expected_c = rotate_point(c0, pivot, 0.5);
            assert!(out_s.bounding_box().center().dist(expected_c) < 1e-2);
        }

        // 4. Fixed-size Edit::Text explicitly disables rotation.
        let text = Edit::Text {
            card: None,
            id: 7,
            page: 0,
            x: 20.0,
            y: 30.0,
            locked: false,
            rotation: 0.0,
        };
        assert!(!text.supports_rotate());
        assert!(text.rotated_around(pivot, 0.5).is_none());
    }

    #[test]
    fn endpoint_and_vertex_editing_free_vs_shift_and_rotated_geometry() {
        use crate::document::{EndpointHandle, edit_endpoints, edit_vertices};
        use std::f32::consts::FRAC_PI_2;

        // 1. Line endpoint drag: free move updates only dragged endpoint & bakes rotation.
        let line_shape = ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(110.0, 60.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        };
        let moved_end =
            move_shape_endpoint(&line_shape, EndpointHandle::End, Vec2::new(200.0, 20.0)).unwrap();
        assert_eq!(
            moved_end.shape,
            FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(200.0, 20.0),
            }
        );
        assert_eq!(moved_end.rotation, 0.0);

        // No-op when target equals current endpoint.
        let noop_line =
            move_shape_endpoint(&line_shape, EndpointHandle::Start, Vec2::new(10.0, 10.0)).unwrap();
        assert_eq!(noop_line, line_shape);

        // Rotated arrow endpoint drag bakes rotation into page endpoints and resets rotation=0.
        let rot_arrow = ShapeStroke {
            page: 0,
            shape: FittedShape::Arrow {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(110.0, 60.0),
            },
            color: 0xdc2626,
            width: 3.0,
            opacity: 0.9,
            style: Default::default(),
            locked: false,
            rotation: FRAC_PI_2,
        };
        let orig_center = rot_arrow.bounding_box().center();
        let expected_anchor = rotate_point(Vec2::new(110.0, 60.0), orig_center, FRAC_PI_2);
        let moved_rot_arrow =
            move_shape_endpoint(&rot_arrow, EndpointHandle::Start, Vec2::new(5.0, 5.0)).unwrap();
        assert_eq!(moved_rot_arrow.rotation, 0.0);
        let FittedShape::Arrow { p0, p1 } = moved_rot_arrow.shape else {
            panic!("expected Arrow");
        };
        assert_eq!(p0, Vec2::new(5.0, 5.0));
        assert!(p1.dist(expected_anchor) < 1e-4);

        // 2. Shift-constrained endpoint drag keeps original ray direction (even on nearly-horizontal
        //    and rotated lines) and pins opposite endpoint in world space.
        let near_horiz = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(20.0, 100.0),
                p1: Vec2::new(120.0, 103.0),
            },
            color: 0x2563eb,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        let constrained_line = apply_endpoint_drag(
            &near_horiz,
            EndpointHandle::End,
            Vec2::new(70.0, 180.0),
            true,
        )
        .expect("constrained endpoint drag");
        let [cp0, cp1] = edit_endpoints(&constrained_line).unwrap();
        assert!(cp0.dist(Vec2::new(20.0, 100.0)) < 1e-4);
        // Should shrink smoothly along original ray (~50% length), never explode vertically.
        let orig_dir = Vec2::new(100.0, 3.0);
        let new_dir = cp1.sub(cp0);
        let cross = (orig_dir.x * new_dir.y - orig_dir.y * new_dir.x).abs();
        assert!(cross / (orig_dir.len() * new_dir.len()) < 1e-4);
        assert!(new_dir.len() > 40.0 && new_dir.len() < 70.0);

        let rot_arrow_edit = Edit::Shape(rot_arrow.clone());
        let [ra_p0, ra_p1] = edit_endpoints(&rot_arrow_edit).unwrap();
        let along_2x = Vec2::new(
            ra_p0.x + (ra_p1.x - ra_p0.x) * 2.0,
            ra_p0.y + (ra_p1.y - ra_p0.y) * 2.0,
        );
        let scaled_rot_arrow =
            apply_endpoint_drag(&rot_arrow_edit, EndpointHandle::End, along_2x, true)
                .expect("Shift endpoint on rotated arrow");
        let [sr0, sr1] = edit_endpoints(&scaled_rot_arrow).unwrap();
        assert!(sr0.dist(ra_p0) < 1e-3);
        assert!(sr1.dist(along_2x) < 1e-3);
        if let Edit::Shape(s) = &scaled_rot_arrow {
            assert!((s.rotation - FRAC_PI_2).abs() < 1e-5);
        }

        // 3. Rectangle free corner drag converts to 4-vertex polygon & bakes rotation.
        let rect_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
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
        });
        let free_poly =
            apply_vertex_drag(&rect_edit, 1, Vec2::new(165.0, 35.0), false).expect("free corner");
        let Edit::Shape(fp_sh) = &free_poly else {
            panic!("expected shape");
        };
        assert_eq!(fp_sh.rotation, 0.0);
        assert_eq!(
            fp_sh.shape,
            FittedShape::Polygon {
                points: vec![
                    Vec2::new(40.0, 50.0),
                    Vec2::new(165.0, 35.0),
                    Vec2::new(140.0, 110.0),
                    Vec2::new(40.0, 110.0),
                ],
            }
        );

        // 4. Rectangle Shift corner drag preserves Rectangle (90° right angles) + aspect + rotation.
        let rot_rect_sh = ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            color: 0x4f46e5,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.4,
        };
        let rot_rect_edit = Edit::Shape(rot_rect_sh.clone());
        let orig_verts = edit_vertices(&rot_rect_edit).unwrap();
        let target_2x = Vec2::new(
            orig_verts[0].x + (orig_verts[2].x - orig_verts[0].x) * 2.0,
            orig_verts[0].y + (orig_verts[2].y - orig_verts[0].y) * 2.0,
        );
        let shift_rect =
            apply_vertex_drag(&rot_rect_edit, 2, target_2x, true).expect("Shift rect corner drag");
        let Edit::Shape(sr_sh) = &shift_rect else {
            panic!("expected shape");
        };
        assert!((sr_sh.rotation - 0.4).abs() < 1e-5);
        let FittedShape::Rectangle { box_rect: sr_b } = sr_sh.shape else {
            panic!("Shift drag must preserve Rectangle right angles");
        };
        assert!((sr_b.width - 200.0).abs() < 1e-3);
        assert!((sr_b.height - 120.0).abs() < 1e-3);
        let new_verts = edit_vertices(&shift_rect).unwrap();
        // Opposite corner (NW = index 0) stays strictly pinned in world space!
        assert!(new_verts[0].dist(orig_verts[0]) < 1e-3);
        assert!(new_verts[2].dist(target_2x) < 1e-3);

        // keep_rectangular=true in move_shape_vertex also keeps 90° angles & pins opposite corner when rotated.
        let target_non_uniform = rotate_point(
            Vec2::new(180.0, 130.0),
            rot_rect_sh.bounding_box().center(),
            0.4,
        );
        let rect_locked = move_shape_vertex(&rot_rect_sh, 2, target_non_uniform, true).unwrap();
        let FittedShape::Rectangle { box_rect: rl_b } = rect_locked.shape else {
            panic!("expected Rectangle");
        };
        assert!((rl_b.width - 140.0).abs() < 1e-3);
        assert!((rl_b.height - 80.0).abs() < 1e-3);
        let rl_verts = edit_vertices(&Edit::Shape(rect_locked)).unwrap();
        assert!(rl_verts[0].dist(orig_verts[0]) < 1e-3);
        assert!(rl_verts[2].dist(target_non_uniform) < 1e-3);

        // 5. Polygon vertex move (free + Shift proportional scaling).
        let poly_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(0.0, 0.0),
                    Vec2::new(100.0, 0.0),
                    Vec2::new(100.0, 50.0),
                ],
            },
            color: 0x059669,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        let moved_poly = apply_vertex_drag(&poly_edit, 2, Vec2::new(85.0, 140.0), false).unwrap();
        assert_eq!(
            edit_vertices(&moved_poly).unwrap(),
            vec![
                Vec2::new(0.0, 0.0),
                Vec2::new(100.0, 0.0),
                Vec2::new(85.0, 140.0),
            ]
        );
        let scaled_poly = apply_vertex_drag(&poly_edit, 2, Vec2::new(200.0, 100.0), true).unwrap();
        assert_eq!(
            edit_vertices(&scaled_poly).unwrap(),
            vec![
                Vec2::new(0.0, 0.0),
                Vec2::new(200.0, 0.0),
                Vec2::new(200.0, 100.0),
            ]
        );

        // 6. Guards: locked, Ellipse, out-of-bounds vertex, and non-finite targets all return None.
        let mut locked_line = line_shape.clone();
        locked_line.locked = true;
        assert!(
            move_shape_endpoint(&locked_line, EndpointHandle::Start, Vec2::new(0.0, 0.0)).is_none()
        );
        assert!(move_shape_vertex(&locked_line, 0, Vec2::new(0.0, 0.0), false).is_none());
        assert!(
            move_shape_endpoint(&line_shape, EndpointHandle::Start, Vec2::new(f32::NAN, 0.0))
                .is_none()
        );
        assert!(apply_vertex_drag(&poly_edit, 99, Vec2::new(10.0, 10.0), false).is_none());
        let ellipse_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Ellipse {
                cx: 50.0,
                cy: 50.0,
                rx: 20.0,
                ry: 10.0,
            },
            color: 0,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        assert!(apply_vertex_drag(&ellipse_edit, 0, Vec2::new(10.0, 10.0), false).is_none());
    }

    #[test]
    fn rect_corner_lock_preserves_right_angles_rotation_anchor_pin_and_shift_proportional() {
        use super::super::selection::{edit_vertices, unlocked_bounds};
        let rot = 0.65_f32;
        let rect_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 100.0,
                    y: 120.0,
                    width: 80.0,
                    height: 40.0,
                },
            },
            color: 0x4f46e5,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: rot,
        });
        let orig_verts = edit_vertices(&rect_edit).unwrap();
        let center = unlocked_bounds(&rect_edit).unwrap().center();

        // 1. Lock ON without Shift: independent width/height resize keeping 90° rectangle & rotation.
        let non_prop_target = rotate_point(Vec2::new(230.0, 175.0), center, rot);
        let locked_edit =
            apply_vertex_drag_with_rect_lock(&rect_edit, 2, non_prop_target, false, true)
                .expect("locked corner drag");
        let Edit::Shape(locked_sh) = &locked_edit else {
            panic!("expected shape");
        };
        assert!((locked_sh.rotation - rot).abs() < 1e-5);
        let FittedShape::Rectangle { box_rect: lb } = locked_sh.shape else {
            panic!("rect corner lock must preserve FittedShape::Rectangle without Shift");
        };
        assert!((lb.width - 130.0).abs() < 1e-3);
        assert!((lb.height - 55.0).abs() < 1e-3);
        let locked_verts = edit_vertices(&locked_edit).unwrap();
        // Opposite corner NW (index 0) stays strictly pinned in world space; SE (index 2) hits target.
        assert!(locked_verts[0].dist(orig_verts[0]) < 1e-3);
        assert!(locked_verts[2].dist(non_prop_target) < 1e-3);

        // 2. Clamping past opposite corner while rotated still keeps opposite corner strictly pinned!
        let past_anchor = rotate_point(Vec2::new(80.0, 100.0), center, rot);
        let clamped_edit =
            apply_vertex_drag_with_rect_lock(&rect_edit, 2, past_anchor, false, true)
                .expect("clamped locked drag");
        let Edit::Shape(clamped_sh) = &clamped_edit else {
            panic!("expected shape");
        };
        let FittedShape::Rectangle { box_rect: cb } = clamped_sh.shape else {
            panic!("clamped locked drag must remain Rectangle");
        };
        assert!((cb.width - RESIZE_MIN_BOX_SIZE).abs() < 1e-4);
        assert!((cb.height - RESIZE_MIN_BOX_SIZE).abs() < 1e-4);
        let clamped_verts = edit_vertices(&clamped_edit).unwrap();
        assert!(
            clamped_verts[0].dist(orig_verts[0]) < 1e-3,
            "opposite corner must stay pinned when clamped"
        );

        // 3. Lock ON + Shift: strictly proportional uniform scaling (2:1 aspect ratio preserved).
        let shift_locked =
            apply_vertex_drag_with_rect_lock(&rect_edit, 2, non_prop_target, true, true)
                .expect("Shift + rect lock");
        let Edit::Shape(sl_sh) = &shift_locked else {
            panic!("expected shape");
        };
        assert!((sl_sh.rotation - rot).abs() < 1e-5);
        let FittedShape::Rectangle { box_rect: slb } = sl_sh.shape else {
            panic!("Shift + rect lock must remain Rectangle");
        };
        assert!(
            ((slb.width / slb.height) - 2.0).abs() < 1e-3,
            "Shift must keep original 2:1 aspect ratio, got {}x{}",
            slb.width,
            slb.height
        );
        let sl_verts = edit_vertices(&shift_locked).unwrap();
        assert!(sl_verts[0].dist(orig_verts[0]) < 1e-3);

        // 4. Lock ON does NOT affect polygons (single polygon vertex still moves freely).
        let poly_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(0.0, 0.0),
                    Vec2::new(100.0, 0.0),
                    Vec2::new(100.0, 60.0),
                    Vec2::new(0.0, 60.0),
                ],
            },
            color: 0x059669,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked: false,
            rotation: 0.0,
        });
        let moved_poly =
            apply_vertex_drag_with_rect_lock(&poly_edit, 1, Vec2::new(140.0, 15.0), false, true)
                .unwrap();
        assert_eq!(
            edit_vertices(&moved_poly).unwrap()[1],
            Vec2::new(140.0, 15.0)
        );
    }

    #[test]
    fn convert_quad_polygon_to_rectangle_preserves_box_rotation_style_and_guards_invalid() {
        // 1. Valid skewed + rotated 4-vertex polygon converts to clean Rectangle
        //    preserving exact unpadded geometric box, rotation, page, and style.
        let quad = ShapeStroke {
            page: 2,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(40.0, 60.0),
                    Vec2::new(190.0, 50.0),
                    Vec2::new(175.0, 145.0),
                    Vec2::new(55.0, 130.0),
                ],
            },
            color: 0x059669,
            width: 3.5,
            opacity: 0.72,
            style: Default::default(),
            locked: false,
            rotation: 0.42,
        };
        let converted = convert_quad_polygon_to_rectangle(&quad).expect("valid quad converts");
        assert_eq!(converted.page, 2);
        assert_eq!(converted.color, 0x059669);
        assert!((converted.width - 3.5).abs() < 1e-6);
        assert!((converted.opacity - 0.72).abs() < 1e-6);
        assert!(!converted.locked);
        assert!((converted.rotation - 0.42).abs() < 1e-6);
        let FittedShape::Rectangle { box_rect } = converted.shape else {
            panic!("expected FittedShape::Rectangle");
        };
        assert!((box_rect.x - 40.0).abs() < 1e-5);
        assert!((box_rect.y - 50.0).abs() < 1e-5);
        assert!((box_rect.width - 150.0).abs() < 1e-5);
        assert!((box_rect.height - 95.0).abs() < 1e-5);
        assert_eq!(shape_geometry_box(&converted), shape_geometry_box(&quad));

        // 2. Locked quad is rejected.
        let mut locked_quad = quad.clone();
        locked_quad.locked = true;
        assert!(convert_quad_polygon_to_rectangle(&locked_quad).is_none());

        // 3. Non-4-vertex polygons (triangle, pentagon) and non-polygon shapes are rejected.
        let tri = ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(0.0, 0.0),
                    Vec2::new(100.0, 0.0),
                    Vec2::new(50.0, 80.0),
                ],
            },
            ..quad.clone()
        };
        assert!(convert_quad_polygon_to_rectangle(&tri).is_none());

        let pent = ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(0.0, 0.0),
                    Vec2::new(100.0, 0.0),
                    Vec2::new(120.0, 60.0),
                    Vec2::new(50.0, 100.0),
                    Vec2::new(-20.0, 60.0),
                ],
            },
            ..quad.clone()
        };
        assert!(convert_quad_polygon_to_rectangle(&pent).is_none());
        assert!(convert_quad_polygon_to_rectangle(&converted).is_none());

        // 4. Degenerate quads (zero-height, zero-width, collapsed point, non-finite) are rejected.
        let flat_h = ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(10.0, 50.0),
                    Vec2::new(40.0, 50.0),
                    Vec2::new(80.0, 50.0),
                    Vec2::new(120.0, 50.0),
                ],
            },
            ..quad.clone()
        };
        assert!(convert_quad_polygon_to_rectangle(&flat_h).is_none());

        let flat_v = ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(30.0, 10.0),
                    Vec2::new(30.0, 40.0),
                    Vec2::new(30.0, 80.0),
                    Vec2::new(30.0, 120.0),
                ],
            },
            ..quad.clone()
        };
        assert!(convert_quad_polygon_to_rectangle(&flat_v).is_none());

        let nan_pt = ShapeStroke {
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(f32::NAN, 0.0),
                    Vec2::new(100.0, 0.0),
                    Vec2::new(100.0, 60.0),
                    Vec2::new(0.0, 60.0),
                ],
            },
            ..quad.clone()
        };
        assert!(convert_quad_polygon_to_rectangle(&nan_pt).is_none());

        let mut nan_rot = quad.clone();
        nan_rot.rotation = f32::INFINITY;
        assert!(convert_quad_polygon_to_rectangle(&nan_rot).is_none());
    }

    #[test]
    fn shape_style_is_preserved_across_all_transformations_and_scales_corner_radius_on_resize() {
        use crate::ink::{ShapeStrokeStyle, ShapeStyle};
        let style = ShapeStyle {
            fill_color: Some(0x10b981),
            fill_opacity: 0.45,
            corner_radius: 10.0,
            highlight_mode: true,
            outline: false,
            stroke_style: ShapeStrokeStyle::Dashed,
        };
        let orig = ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 60.0,
                    width: 100.0,
                    height: 80.0,
                },
            },
            color: 0xef4444,
            width: 3.0,
            opacity: 0.85,
            style,
            locked: false,
            rotation: 0.25,
        };
        let edit = Edit::Shape(orig.clone());

        // 1. Translate preserves full ShapeStyle.
        let Edit::Shape(translated) = edit.translated(25.0, -15.0) else {
            panic!("expected shape");
        };
        assert_eq!(translated.style, style);

        // 2. Rotate preserves full ShapeStyle.
        let Edit::Shape(rotated) = edit
            .rotated_around(Vec2::new(200.0, 200.0), 0.5)
            .expect("shape supports rotate")
        else {
            panic!("expected shape");
        };
        assert_eq!(rotated.style, style);

        // 3. Resize scales corner_radius by mean_scale while preserving fill & highlight_mode.
        let resize_t = BoxTransform {
            dx: 0.0,
            dy: 0.0,
            scale_x: 2.0,
            scale_y: 2.0,
            origin_x: 40.0,
            origin_y: 60.0,
        };
        let Edit::Shape(resized) = edit.resized(resize_t).expect("shape supports resize") else {
            panic!("expected shape");
        };
        assert_eq!(resized.style.fill_color, style.fill_color);
        assert_eq!(resized.style.fill_opacity, style.fill_opacity);
        assert_eq!(resized.style.highlight_mode, style.highlight_mode);
        assert_eq!(resized.style.outline, style.outline);
        assert_eq!(resized.style.stroke_style, style.stroke_style);
        assert!((resized.style.corner_radius - 20.0).abs() < 1e-4);

        // 4. Vertex drag keeping rectangular preserves ShapeStyle.
        let rect_moved = move_shape_vertex(&orig, 2, Vec2::new(160.0, 150.0), true).unwrap();
        assert_eq!(rect_moved.style, style);

        // 5. Free vertex drag converting Rectangle -> 4-vertex Polygon preserves ShapeStyle.
        let quad = move_shape_vertex(&orig, 2, Vec2::new(170.0, 165.0), false).unwrap();
        assert!(matches!(quad.shape, FittedShape::Polygon { ref points } if points.len() == 4));
        assert_eq!(quad.style, style);

        // 6. Converting 4-vertex Polygon back to Rectangle preserves ShapeStyle.
        let back_rect = convert_quad_polygon_to_rectangle(&quad).unwrap();
        assert_eq!(back_rect.style, style);

        // 7. Page clone for clipboard/duplicate preserves ShapeStyle.
        let Edit::Shape(cloned) = edit.cloned_for_page_and_offset(2, 12.0, 12.0, None) else {
            panic!("expected shape");
        };
        assert_eq!(cloned.page, 2);
        assert_eq!(cloned.style, style);

        // 8. Edit style mutators preserve geometry and update individual fields.
        let updated = edit
            .with_shape_fill_color(None)
            .unwrap()
            .with_shape_fill_opacity(0.6)
            .unwrap()
            .with_shape_corner_radius(6.0)
            .unwrap()
            .with_shape_highlight_mode(false)
            .unwrap()
            .with_shape_outline(true)
            .unwrap()
            .with_shape_stroke_style(ShapeStrokeStyle::Dotted)
            .unwrap();
        assert_eq!(
            updated.shape_style(),
            Some(ShapeStyle {
                fill_color: None,
                fill_opacity: 0.6,
                corner_radius: 6.0,
                highlight_mode: false,
                outline: true,
                stroke_style: ShapeStrokeStyle::Dotted,
            })
        );

        // 9. Non-finite style rejected.
        let mut bad = quad.clone();
        bad.style.corner_radius = f32::NAN;
        assert!(convert_quad_polygon_to_rectangle(&bad).is_none());
        assert!(!Edit::Shape(bad).has_finite_geometry());
    }

    #[test]
    fn polyline_transforms_vertex_drag_shift_resize_rotate_and_rejects_quad_rect_convert() {
        use crate::ink::ShapeStyle;

        let orig = ShapeStroke {
            page: 1,
            shape: FittedShape::Polyline {
                points: vec![
                    Vec2::new(20.0, 40.0),
                    Vec2::new(100.0, 40.0),
                    Vec2::new(100.0, 120.0),
                    Vec2::new(180.0, 120.0),
                ],
            },
            color: 0x0ea5e9,
            width: 3.0,
            opacity: 0.85,
            style: ShapeStyle::default(),
            locked: false,
            rotation: 0.0,
        };
        let edit = Edit::Shape(orig.clone());

        // 1. 4-vertex open Polyline must NEVER offer quad->rectangle conversion.
        assert!(convert_quad_polygon_to_rectangle(&orig).is_none());

        // 2. Free vertex drag moves only that vertex and keeps FittedShape::Polyline (not Polygon!).
        let moved_v1 = move_shape_vertex(&orig, 1, Vec2::new(115.0, 25.0), false).unwrap();
        assert_eq!(moved_v1.color, orig.color);
        assert_eq!(moved_v1.width, orig.width);
        assert_eq!(moved_v1.opacity, orig.opacity);
        assert_eq!(moved_v1.page, orig.page);
        assert_eq!(
            moved_v1.shape,
            FittedShape::Polyline {
                points: vec![
                    Vec2::new(20.0, 40.0),
                    Vec2::new(115.0, 25.0),
                    Vec2::new(100.0, 120.0),
                    Vec2::new(180.0, 120.0),
                ],
            }
        );

        // 3. Shift-constrained vertex drag uniformly scales the open Polyline.
        let shift_scaled = apply_vertex_drag(&edit, 3, Vec2::new(260.0, 160.0), true).unwrap();
        let Edit::Shape(scaled_sh) = shift_scaled else {
            panic!("expected shape");
        };
        assert!(
            matches!(scaled_sh.shape, FittedShape::Polyline { ref points } if points.len() == 4)
        );
        assert!(scaled_sh.width > orig.width);

        // 4. Translate & Rotate & Resize preserve Polyline variant and style.
        let Edit::Shape(tr) = edit.translated(10.0, -5.0) else {
            panic!("expected shape");
        };
        assert_eq!(
            tr.shape,
            FittedShape::Polyline {
                points: vec![
                    Vec2::new(30.0, 35.0),
                    Vec2::new(110.0, 35.0),
                    Vec2::new(110.0, 115.0),
                    Vec2::new(190.0, 115.0),
                ],
            }
        );
        let Edit::Shape(rot) = edit
            .rotated_around(orig.bounding_box().center(), std::f32::consts::FRAC_PI_2)
            .unwrap()
        else {
            panic!("expected shape");
        };
        assert!(matches!(rot.shape, FittedShape::Polyline { .. }));
        assert!((rot.rotation - std::f32::consts::FRAC_PI_2).abs() < 1e-4);

        // Vertex drag on rotated Polyline bakes world coords and resets rotation to 0.
        let baked = move_shape_vertex(&rot, 0, Vec2::new(50.0, 50.0), false).unwrap();
        assert_eq!(baked.rotation, 0.0);
        assert!(
            matches!(baked.shape, FittedShape::Polyline { ref points } if points[0] == Vec2::new(50.0, 50.0))
        );
    }
}
