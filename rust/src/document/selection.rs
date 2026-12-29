//! Pure geometric selection queries for committed [`Edit`] annotations (Phase 5.1).
//!
//! Provides unlocked selection bounds, rectangular marquee intersection, and
//! freehand polygon lasso intersection matching `src/annotations/selection.ts`.

use crate::ink::{
    FittedShape, PageRect, ShapeStroke, Vec2, point_to_segment_dist_sq, rotate_point,
};

use super::{Edit, ResizeHandle};

/// Minimum closed lasso area (in squared page points) required to commit a
/// freehand lasso selection; smaller loops behave like an empty click.
pub const LASSO_MIN_AREA: f32 = 25.0;

/// Minimum screen-space span (logical px) required before showing midpoint edge
/// handles along that axis (matches `box.width < 36 || box.height < 36` at 100% zoom).
pub const COMPACT_EDGE_THRESHOLD_PX: f32 = 36.0;
/// Minimum screen-space perpendicular span (logical px) so opposite edge handles
/// do not collide with each other.
const COMPACT_PERP_THRESHOLD_PX: f32 = 14.0;
/// Minimum screen-space width and height (logical px) required to show subtle
/// rectangle side-midpoint resize pills (`box.width >= 24 && box.height >= 24` in `selection.ts`).
pub const RECT_EDGE_HANDLE_MIN_SPAN_PX: f32 = 24.0;
/// Precision magnifier loupe radius in logical screen pixels (`radiusPage = 46 / safeZoom`).
pub const LOUPE_RADIUS_PX: f32 = 46.0;
/// Vertical offset from the dragged handle to the loupe center in logical screen pixels.
pub const LOUPE_OFFSET_PX: f32 = 72.0;
/// Minimum padding from page borders for the circular loupe in logical screen pixels.
pub const LOUPE_EDGE_PAD_PX: f32 = 8.0;
/// Zoom magnification factor inside the precision magnifier loupe (`2.5x`).
pub const LOUPE_MAGNIFICATION: f32 = 2.5;

/// Screen-constant, boundary-clamped placement for the circular handle-drag
/// magnifier loupe (`HandleLoupePlacement` in `src/annotations/selection.ts`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HandleLoupePlacement {
    /// Center of the circular magnifier lens in page coordinates.
    pub loupe_center: Vec2,
    /// Radius of the circular magnifier lens in page coordinates.
    pub radius_page: f32,
    /// Zoom magnification factor inside the lens (relative to current page view).
    pub magnification: f32,
    /// True when the loupe flipped below the target point to avoid clipping at the top edge.
    pub placed_below: bool,
}

/// Computes the screen-constant, boundary-clamped placement for the precision
/// magnifier loupe shown while dragging a shape corner/vertex/endpoint/resize
/// handle (`computeHandleLoupePlacement` in `src/annotations/selection.ts`).
pub fn compute_handle_loupe_placement(
    target_pt: Vec2,
    page_width: f32,
    page_height: f32,
    zoom: f32,
) -> HandleLoupePlacement {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };
    let tx = if target_pt.x.is_finite() {
        target_pt.x
    } else {
        0.0
    };
    let ty = if target_pt.y.is_finite() {
        target_pt.y
    } else {
        0.0
    };
    let pw = if page_width.is_finite() {
        page_width
    } else {
        0.0
    };
    let ph = if page_height.is_finite() {
        page_height
    } else {
        0.0
    };
    let radius_page = LOUPE_RADIUS_PX / safe_zoom;
    let offset_dist = LOUPE_OFFSET_PX / safe_zoom;
    let edge_pad = LOUPE_EDGE_PAD_PX / safe_zoom;
    let top_threshold = radius_page + edge_pad;

    let placed_below = ty - offset_dist < top_threshold;
    let raw_y = if placed_below {
        ty + offset_dist
    } else {
        ty - offset_dist
    };

    let min_x = radius_page + edge_pad;
    let max_x = if pw > min_x * 2.0 {
        pw - radius_page - edge_pad
    } else {
        min_x.max(tx)
    };
    let min_y = radius_page + edge_pad;
    let max_y = if ph > min_y * 2.0 {
        ph - radius_page - edge_pad
    } else {
        min_y.max(raw_y)
    };

    HandleLoupePlacement {
        loupe_center: Vec2::new(
            if pw > 0.0 { tx.clamp(min_x, max_x) } else { tx },
            if ph > 0.0 {
                raw_y.clamp(min_y, max_y)
            } else {
                raw_y
            },
        ),
        radius_page,
        magnification: LOUPE_MAGNIFICATION,
        placed_below,
    }
}

/// Resolves the exact page-space coordinate of the dragged handle on `edit` so
/// the magnifier loupe crosshair stays locked onto the true shape corner,
/// vertex, endpoint, or resize handle (`resolveDraggedHandleTargetPoint`).
pub fn resolve_dragged_handle_target_point(
    edit: Option<&Edit>,
    handle: SelectionHandle,
    fallback_pt: Vec2,
) -> Vec2 {
    let Some(edit) = edit else {
        return fallback_pt;
    };
    match handle {
        SelectionHandle::Endpoint(ep) => {
            if let Some([p0, p1]) = edit_endpoints(edit) {
                match ep {
                    EndpointHandle::Start => p0,
                    EndpointHandle::End => p1,
                }
            } else {
                fallback_pt
            }
        }
        SelectionHandle::Vertex(idx) => {
            if let Some(verts) = edit_vertices(edit)
                && let Some(&pt) = verts.get(idx)
            {
                pt
            } else {
                fallback_pt
            }
        }
        SelectionHandle::Resize(rh) => {
            let b = match edit {
                Edit::Shape(sh) => match sh.shape {
                    FittedShape::Rectangle { box_rect } => box_rect,
                    _ => sh.bounding_box(),
                },
                _ => match unlocked_bounds(edit) {
                    Some(bounds) => bounds,
                    None => return fallback_pt,
                },
            };
            let pt = rh.position(b);
            let rot = edit_rotation(edit);
            rotate_if_needed(pt, b.center(), rot)
        }
        SelectionHandle::Rotate => fallback_pt,
    }
}

/// Endpoint identifier for 2-point line and arrow annotations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EndpointHandle {
    Start,
    End,
}

/// Unified handle identifier returned by selection handle hit testing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SelectionHandle {
    Resize(ResizeHandle),
    Rotate,
    Endpoint(EndpointHandle),
    Vertex(usize),
}

/// Zoom-aware, shape-proportional metrics for direct vertex/endpoint handles
/// and rectangle edge-midpoint pills matching `computeShapeHandleMetrics` in
/// `src/annotations/selection.ts`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VertexHandleMetrics {
    /// Characteristic span of the shape (shortest edge or min dimension, in page points).
    pub characteristic_span: f32,
    /// Normalized scale factor proportional to shape size on screen.
    pub size_factor: f32,
    /// Crisp circular vertex/endpoint handle radius in logical screen pixels.
    pub handle_radius_px: f32,
    /// Soft outer halo radius in logical screen pixels.
    pub outer_radius_px: f32,
    /// Precision center dot radius in logical screen pixels.
    pub center_dot_radius_px: f32,
    /// Ring stroke width in logical screen pixels.
    pub stroke_width_px: f32,
    /// Grab radius for vertex/endpoint hit testing in page points.
    pub vertex_grab_page: f32,
    /// Grab radius for rectangle edge-midpoint pills in page points.
    pub edge_grab_page: f32,
    /// Pill long dimension (width for N/S, height for E/W) in logical screen pixels.
    pub edge_pill_long_px: f32,
    /// Pill short dimension (thickness) in logical screen pixels.
    pub edge_pill_short_px: f32,
    /// Whether rectangle edge-midpoint pills (`N, E, S, W`) are shown and interactive.
    pub show_rect_edges: bool,
}

/// Computes visual and hit-target metrics for direct vertex/endpoint selection
/// proportional to the shape's geometry and viewport zoom (`computeShapeHandleMetrics`).
pub fn compute_vertex_handle_metrics(
    geom_box: PageRect,
    vertices: &[Vec2],
    is_closed: bool,
    zoom: f32,
) -> VertexHandleMetrics {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };
    let box_min = geom_box.width.max(0.0).min(geom_box.height.max(0.0));
    let characteristic_span = if vertices.len() == 2 {
        vertices[0].dist(vertices[1]).max(4.0)
    } else if vertices.len() >= 3 {
        let mut min_edge = f32::INFINITY;
        for w in vertices.windows(2) {
            let d = w[0].dist(w[1]);
            if d > 0.5 && d < min_edge {
                min_edge = d;
            }
        }
        if is_closed {
            let close_d = vertices[vertices.len() - 1].dist(vertices[0]);
            if close_d > 0.5 && close_d < min_edge {
                min_edge = close_d;
            }
        }
        let raw = if box_min > 0.0 {
            min_edge.min(box_min)
        } else {
            min_edge
        };
        if raw.is_finite() { raw.max(4.0) } else { 32.0 }
    } else if box_min.is_finite() && box_min > 0.0 {
        box_min.max(4.0)
    } else {
        geom_box
            .width
            .max(0.0)
            .hypot(geom_box.height.max(0.0))
            .max(4.0)
    };

    let span_px = (characteristic_span * safe_zoom).max(4.0);
    let t = ((span_px - 6.0) / (72.0 - 6.0)).clamp(0.0, 1.0);
    let size_factor = 0.36 + 0.64 * t;
    let handle_radius_px = (4.6 * size_factor).min(span_px * 0.16).max(2.2);
    let outer_radius_px = handle_radius_px * 1.42;
    let center_dot_radius_px = (handle_radius_px * 0.34).max(1.1);
    let stroke_width_px = (1.65 * size_factor).clamp(1.1, 1.7);
    let edge_pill_long_px = (8.8 * size_factor).max(5.0);
    let edge_pill_short_px = (3.6 * size_factor).max(2.2);
    let vertex_grab_page =
        (10.5 / safe_zoom).min((4.5 / safe_zoom).max(characteristic_span * 0.34));
    let edge_grab_page = (9.5 / safe_zoom).min((4.0 / safe_zoom).max(characteristic_span * 0.25));
    let show_rect_edges = geom_box.width * safe_zoom >= RECT_EDGE_HANDLE_MIN_SPAN_PX
        && geom_box.height * safe_zoom >= RECT_EDGE_HANDLE_MIN_SPAN_PX;

    VertexHandleMetrics {
        characteristic_span,
        size_factor,
        handle_radius_px,
        outer_radius_px,
        center_dot_radius_px,
        stroke_width_px,
        vertex_grab_page,
        edge_grab_page,
        edge_pill_long_px,
        edge_pill_short_px,
        show_rect_edges,
    }
}

/// Returns true if `shape` uses contour/vertex selection instead of a generic
/// outer bounding box (lines, arrows, open polylines, rectangles, and polygons
/// with >= 2 points).
#[inline]
pub fn is_vertex_selection_shape(shape: &FittedShape) -> bool {
    match shape {
        FittedShape::Line { .. } | FittedShape::Arrow { .. } | FittedShape::Rectangle { .. } => {
            true
        }
        FittedShape::Polyline { points } | FittedShape::Polygon { points } => points.len() >= 2,
        FittedShape::Ellipse { .. } => false,
    }
}

/// Returns true if `edit` is an unlocked geometric shape that uses direct
/// contour/vertex/endpoint selection when selected alone.
#[inline]
pub fn is_vertex_selection_edit(edit: &Edit) -> bool {
    matches!(edit, Edit::Shape(sh) if !sh.locked && is_vertex_selection_shape(&sh.shape))
}

/// Returns true if the contour polyline of `shape` should be closed.
#[inline]
pub fn shape_contour_is_closed(shape: &FittedShape) -> bool {
    match shape {
        FittedShape::Rectangle { .. } => true,
        FittedShape::Polygon { points } => points.len() >= 3,
        FittedShape::Line { .. }
        | FittedShape::Arrow { .. }
        | FittedShape::Polyline { .. }
        | FittedShape::Ellipse { .. } => false,
    }
}

/// Returns the tight unpadded local geometry bounding box of `shape` (without
/// stroke-width padding). Its center equals `shape.bounding_box().center()`.
#[inline]
pub fn shape_geometry_box(shape: &ShapeStroke) -> PageRect {
    shape.shape.bounding_box(0.0)
}

#[inline]
fn rotate_if_needed(pt: Vec2, center: Vec2, rot: f32) -> Vec2 {
    if rot.is_finite() && rot.abs() > 1e-6 {
        rotate_point(pt, center, rot)
    } else {
        pt
    }
}

/// Extracts world-space (rotation-applied) endpoints for a `Line` or `Arrow`
/// regardless of lock state (internal helper for hit testing).
pub(crate) fn shape_endpoints_raw(shape: &ShapeStroke) -> Option<[Vec2; 2]> {
    let (p0, p1) = match shape.shape {
        FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => (p0, p1),
        _ => return None,
    };
    if !p0.x.is_finite()
        || !p0.y.is_finite()
        || !p1.x.is_finite()
        || !p1.y.is_finite()
        || !shape.rotation.is_finite()
    {
        return None;
    }
    let center = shape.bounding_box().center();
    Some([
        rotate_if_needed(p0, center, shape.rotation),
        rotate_if_needed(p1, center, shape.rotation),
    ])
}

/// Extracts world-space (rotation-applied) vertices for a `Line`, `Arrow`,
/// `Rectangle`, or `Polygon` regardless of lock state (internal helper).
pub(crate) fn shape_vertices_raw(shape: &ShapeStroke) -> Option<Vec<Vec2>> {
    if !shape.rotation.is_finite() {
        return None;
    }
    let center = shape.bounding_box().center();
    let rot = shape.rotation;
    match &shape.shape {
        FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => {
            if !p0.x.is_finite() || !p0.y.is_finite() || !p1.x.is_finite() || !p1.y.is_finite() {
                return None;
            }
            Some(vec![
                rotate_if_needed(*p0, center, rot),
                rotate_if_needed(*p1, center, rot),
            ])
        }
        FittedShape::Rectangle { box_rect: b } => {
            if !b.x.is_finite() || !b.y.is_finite() || !b.width.is_finite() || !b.height.is_finite()
            {
                return None;
            }
            let corners = [
                Vec2::new(b.x, b.y),
                Vec2::new(b.x + b.width, b.y),
                Vec2::new(b.x + b.width, b.y + b.height),
                Vec2::new(b.x, b.y + b.height),
            ];
            Some(
                corners
                    .into_iter()
                    .map(|p| rotate_if_needed(p, center, rot))
                    .collect(),
            )
        }
        FittedShape::Polyline { points } | FittedShape::Polygon { points } if points.len() >= 2 => {
            if !points.iter().all(|p| p.x.is_finite() && p.y.is_finite()) {
                return None;
            }
            Some(
                points
                    .iter()
                    .map(|&p| rotate_if_needed(p, center, rot))
                    .collect(),
            )
        }
        _ => None,
    }
}

/// Returns the rotated page-space endpoints `[start, end]` for an unlocked
/// `Line` or `Arrow` annotation (`getAnnotationEndpoints` in `selection.ts`).
pub fn edit_endpoints(edit: &Edit) -> Option<[Vec2; 2]> {
    match edit {
        Edit::Shape(sh) if !sh.locked => shape_endpoints_raw(sh),
        _ => None,
    }
}

/// Returns the rotated page-space vertices for an unlocked vertex-editable shape
/// (`Line`, `Arrow`, `Rectangle`, or `Polygon`), matching `getAnnotationVertices`.
pub fn edit_vertices(edit: &Edit) -> Option<Vec<Vec2>> {
    match edit {
        Edit::Shape(sh) if !sh.locked => shape_vertices_raw(sh),
        _ => None,
    }
}

/// Hit-tests `pt` (page coordinates) against the active handles of a single
/// vertex-selection shape (`Line`, `Arrow`, `Rectangle`, or `Polygon`), matching
/// `SelectionManager.hitTestSelection` in `src/annotations/selection.ts`:
/// - `Line`/`Arrow`: circular endpoint handles `Start`/`End` only (no outer box or rotate stem).
/// - `Rectangle`: corner `Vertex(0..=3)` (priority 1), `Rotate` (priority 2),
///   edge-midpoint pills `Resize(N|E|S|W)` when wide/tall enough (priority 3).
/// - `Polygon`: `Vertex(0..n)` (priority 1), `Rotate` (priority 2).
pub fn hit_test_single_edit_handle(pt: Vec2, edit: &Edit, zoom: f32) -> Option<SelectionHandle> {
    if !pt.x.is_finite() || !pt.y.is_finite() {
        return None;
    }
    let Edit::Shape(sh) = edit else {
        return None;
    };
    if sh.locked || !is_vertex_selection_shape(&sh.shape) {
        return None;
    }
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };

    // 1. Two-point Line / Arrow endpoint handles.
    if let Some([p0, p1]) = shape_endpoints_raw(sh) {
        let seg_len = p0.dist(p1);
        let endpoint_grab = (10.0 / safe_zoom).min((4.5 / safe_zoom).max(seg_len * 0.34));
        let d0 = pt.dist(p0);
        let d1 = pt.dist(p1);
        if d0.min(d1) <= endpoint_grab {
            return Some(SelectionHandle::Endpoint(if d0 <= d1 {
                EndpointHandle::Start
            } else {
                EndpointHandle::End
            }));
        }
        return None;
    }

    // 2. Rectangle & Polygon vertex handles, rotation handle, and rectangle edge pills.
    let vertices = shape_vertices_raw(sh)?;
    let geom_box = shape_geometry_box(sh);
    let is_closed = shape_contour_is_closed(&sh.shape);
    let metrics = compute_vertex_handle_metrics(geom_box, &vertices, is_closed, safe_zoom);

    let mut best_vertex: Option<(usize, f32)> = None;
    for (i, &v) in vertices.iter().enumerate() {
        let d = pt.dist(v);
        if d <= metrics.vertex_grab_page && best_vertex.is_none_or(|(_, bd)| d < bd) {
            best_vertex = Some((i, d));
        }
    }
    if let Some((idx, _)) = best_vertex {
        return Some(SelectionHandle::Vertex(idx));
    }

    let bounds = sh.bounding_box();
    if hit_test_rotate_handle(pt, bounds, safe_zoom, sh.rotation) {
        return Some(SelectionHandle::Rotate);
    }

    if let FittedShape::Rectangle { box_rect } = sh.shape
        && metrics.show_rect_edges
    {
        let local = if sh.rotation.is_finite() && sh.rotation.abs() > 1e-6 {
            rotate_point(pt, box_rect.center(), -sh.rotation)
        } else {
            pt
        };
        let mut best_edge: Option<(ResizeHandle, f32)> = None;
        for edge in ResizeHandle::EDGES {
            let d = local.dist(edge.position(box_rect));
            if d <= metrics.edge_grab_page && best_edge.is_none_or(|(_, bd)| d < bd) {
                best_edge = Some((edge, d));
            }
        }
        if let Some((edge, _)) = best_edge {
            return Some(SelectionHandle::Resize(edge));
        }
    }

    None
}

/// Precise contour/interior body hit test for a single selected stroke or shape,
/// matching `SelectionManager.hitTestSelection` in `src/annotations/selection.ts`.
///
/// Never falls back to loose outer bounding boxes on diagonal lines/arrows or
/// non-rectangular polygons.
pub fn hit_test_single_edit_body(pt: Vec2, edit: &Edit, zoom: f32) -> bool {
    if !pt.x.is_finite() || !pt.y.is_finite() {
        return false;
    }
    match edit {
        Edit::Ink(s) if !edit.is_locked() => hit_ink(s, pt, selection_pad(zoom)),
        Edit::Shape(sh) if !sh.locked => hit_test_shape_geometry(sh, pt, zoom),
        _ => false,
    }
}

/// Geometry only. The caller decides whether locked edits participate.
pub fn hit_test_edit_point(edit: &Edit, page: usize, pt: Vec2, zoom: f32) -> bool {
    if edit.page() != page || !pt.x.is_finite() || !pt.y.is_finite() {
        return false;
    }
    match edit {
        Edit::Shape(sh) => hit_test_shape_geometry(sh, pt, zoom),
        Edit::Ink(s) => hit_ink(s, pt, 7.0),
        Edit::Text { .. } => edit.contains(page, pt.x, pt.y),
    }
}

// Selection has a wider target than painting or erasing, as in selection.ts.
fn hit_ink(stroke: &crate::ink::Stroke, pt: Vec2, pad: f32) -> bool {
    let bounds = stroke.bounding_box();
    let local = rotate_point(pt, bounds.center(), -stroke.rotation);
    let radius = pad.max(stroke.width() * 0.5 + 5.0);
    if local.x < bounds.x - radius
        || local.x > bounds.x + bounds.width + radius
        || local.y < bounds.y - radius
        || local.y > bounds.y + bounds.height + radius
    {
        return false;
    }
    let points = stroke.points();
    let Some(first) = points.first() else {
        return false;
    };
    let mut a = Vec2::new(first.x, first.y);
    let limit = radius * radius;
    if points.len() == 1 {
        return point_to_segment_dist_sq(local, a, a) <= limit;
    }
    points[1..].iter().any(|p| {
        let b = Vec2::new(p.x, p.y);
        let hit = point_to_segment_dist_sq(local, a, b) <= limit;
        a = b;
        hit
    })
}

fn selection_pad(zoom: f32) -> f32 {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };
    8.0 / safe_zoom
}

fn hit_test_shape_geometry(sh: &ShapeStroke, pt: Vec2, zoom: f32) -> bool {
    let stroke_pad = selection_pad(zoom).max(sh.width * 0.75);
    let pad_sq = stroke_pad * stroke_pad;
    match &sh.shape {
        FittedShape::Line { .. } | FittedShape::Arrow { .. } => {
            let Some([p0, p1]) = shape_endpoints_raw(sh) else {
                return false;
            };
            point_to_segment_dist_sq(pt, p0, p1) <= pad_sq
        }
        FittedShape::Polyline { .. } => {
            let Some(verts) = shape_vertices_raw(sh) else {
                return false;
            };
            verts
                .windows(2)
                .any(|w| point_to_segment_dist_sq(pt, w[0], w[1]) <= pad_sq)
        }
        FittedShape::Rectangle { box_rect } => {
            let local = if sh.rotation.is_finite() && sh.rotation.abs() > 1e-6 {
                rotate_point(pt, box_rect.center(), -sh.rotation)
            } else {
                pt
            };
            box_rect.contains(local.x, local.y) || sh.contains(pt.x, pt.y)
        }
        FittedShape::Polygon { .. } => {
            let Some(verts) = shape_vertices_raw(sh) else {
                return false;
            };
            for w in verts.windows(2) {
                if point_to_segment_dist_sq(pt, w[0], w[1]) <= pad_sq {
                    return true;
                }
            }
            if verts.len() >= 3 {
                if point_to_segment_dist_sq(pt, verts[verts.len() - 1], verts[0]) <= pad_sq {
                    return true;
                }
                if is_point_in_polygon(pt, &verts) {
                    return true;
                }
            }
            false
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            let local = if sh.rotation.is_finite() && sh.rotation.abs() > 1e-6 {
                rotate_point(pt, Vec2::new(*cx, *cy), -sh.rotation)
            } else {
                pt
            };
            let edge_pad = (selection_pad(zoom) * 0.5).max(sh.width * 0.5);
            let erx = (*rx + edge_pad).max(2.0);
            let ery = (*ry + edge_pad).max(2.0);
            let dx = local.x - cx;
            let dy = local.y - cy;
            (dx * dx) / (erx * erx) + (dy * dy) / (ery * ery) <= 1.0
        }
    }
}

/// Zoom-aware visual and hit-target metrics for the 8-handle resize box and
/// top-center rotation handle.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ResizeHandleMetrics {
    /// Side length of the rounded-square handle in logical screen pixels.
    pub handle_size_px: f32,
    /// Hit target radius in logical screen pixels.
    pub grab_radius_px: f32,
    /// Hit target radius converted into page points (`grab_radius_px / safe_zoom`).
    pub grab_radius_page: f32,
    /// Rotation stem distance above the top edge in logical screen pixels.
    pub rotate_stem_px: f32,
    /// Rotation stem distance converted into page points (`rotate_stem_px / safe_zoom`).
    pub rotate_stem_page: f32,
    /// Visual radius of the circular rotation handle in logical screen pixels.
    pub rotate_handle_radius_px: f32,
    /// Hit target radius of the rotation handle in logical screen pixels.
    pub rotate_grab_radius_px: f32,
    /// Hit target radius of the rotation handle in page points.
    pub rotate_grab_radius_page: f32,
    /// Whether `N` and `S` midpoint handles are visible and interactive.
    pub show_ns_edges: bool,
    /// Whether `E` and `W` midpoint handles are visible and interactive.
    pub show_ew_edges: bool,
}

impl ResizeHandleMetrics {
    #[inline]
    pub const fn is_handle_visible(&self, handle: ResizeHandle) -> bool {
        match handle {
            ResizeHandle::Nw | ResizeHandle::Ne | ResizeHandle::Se | ResizeHandle::Sw => true,
            ResizeHandle::N | ResizeHandle::S => self.show_ns_edges,
            ResizeHandle::E | ResizeHandle::W => self.show_ew_edges,
        }
    }
}

/// Computes zoom-aware visual handle sizing, compact edge-handle visibility,
/// rotation stem/handle metrics, and hit-target grab radii matching
/// `src/annotations/selection.ts`.
pub fn compute_resize_handle_metrics(box_rect: PageRect, zoom: f32) -> ResizeHandleMetrics {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.25)
    } else {
        1.0
    };
    let w_px = box_rect.width.max(0.0) * safe_zoom;
    let h_px = box_rect.height.max(0.0) * safe_zoom;
    let min_span_px = w_px.min(h_px).max(4.0);
    let t = ((min_span_px - 6.0) / 42.0).clamp(0.0, 1.0);
    let handle_size_px = (5.0 + 3.0 * t).min((min_span_px * 0.35).max(4.5));
    let max_grab_px = (min_span_px * 0.36).max(5.0);
    let grab_radius_px = (handle_size_px * 1.45).max(9.5).min(max_grab_px);
    let rotate_stem_px = (22.0 * (0.45 + 0.55 * t)).clamp(14.0, 22.0);
    let rotate_handle_radius_px = (handle_size_px + 2.0) * 0.5;
    let rotate_grab_radius_px = (handle_size_px * 1.65).max(11.0);
    ResizeHandleMetrics {
        handle_size_px,
        grab_radius_px,
        grab_radius_page: grab_radius_px / safe_zoom,
        rotate_stem_px,
        rotate_stem_page: rotate_stem_px / safe_zoom,
        rotate_handle_radius_px,
        rotate_grab_radius_px,
        rotate_grab_radius_page: rotate_grab_radius_px / safe_zoom,
        show_ns_edges: w_px >= COMPACT_EDGE_THRESHOLD_PX && h_px >= COMPACT_PERP_THRESHOLD_PX,
        show_ew_edges: h_px >= COMPACT_EDGE_THRESHOLD_PX && w_px >= COMPACT_PERP_THRESHOLD_PX,
    }
}

/// Returns the page-space center of the top-center rotation handle for
/// `box_rect` at `zoom` and `rotation` (radians around `box_rect.center()`).
pub fn rotate_handle_position(box_rect: PageRect, zoom: f32, rotation: f32) -> Vec2 {
    let metrics = compute_resize_handle_metrics(box_rect, zoom);
    let local = Vec2::new(
        box_rect.x + box_rect.width * 0.5,
        box_rect.y - metrics.rotate_stem_page,
    );
    if rotation.is_finite() && rotation.abs() > 1e-6 {
        rotate_point(local, box_rect.center(), rotation)
    } else {
        local
    }
}

/// Formats the floating dimension / angle badge label matching
/// `SelectionManager.renderSelectionBox` in `src/annotations/selection.ts`.
pub fn format_selection_badge(box_rect: PageRect, rotation_rad: f32, show_angle: bool) -> String {
    let w = box_rect.width.round().max(1.0) as i32;
    let h = box_rect.height.round().max(1.0) as i32;
    let rot = if rotation_rad.is_finite() {
        rotation_rad
    } else {
        0.0
    };
    if show_angle || rot.abs() > 1e-4 {
        let mut deg = rot.to_degrees().round() as i32;
        if deg == 0 {
            deg = 0;
        }
        format!("{w} × {h} • {deg}°")
    } else {
        format!("{w} × {h}")
    }
}

/// Hit-tests `pt` (in page points) against the rotation handle and visible
/// resize handles of `box_rect` at `zoom` and optional `rotation` (radians).
///
/// Mirrors `SelectionManager.hitTestHandles` in `src/annotations/selection.ts`:
/// rotates `pt` into the unrotated frame when `rotation != 0`, tests the
/// rotation handle above top-center (when `allow_rotate` is true) and every
/// visible resize handle (when `allow_resize` is true), and returns the closest
/// hit within its grab radius.
pub fn hit_test_selection_handle(
    pt: Vec2,
    box_rect: PageRect,
    zoom: f32,
    rotation: f32,
    allow_resize: bool,
    allow_rotate: bool,
) -> Option<SelectionHandle> {
    if (!allow_resize && !allow_rotate)
        || !pt.x.is_finite()
        || !pt.y.is_finite()
        || !box_rect.x.is_finite()
        || !box_rect.y.is_finite()
        || !box_rect.width.is_finite()
        || !box_rect.height.is_finite()
    {
        return None;
    }
    let local = if rotation.is_finite() && rotation.abs() > 1e-6 {
        rotate_point(pt, box_rect.center(), -rotation)
    } else {
        pt
    };
    let metrics = compute_resize_handle_metrics(box_rect, zoom);
    let mut best: Option<(SelectionHandle, f32)> = None;

    if allow_rotate {
        let rot_pt = Vec2::new(
            box_rect.x + box_rect.width * 0.5,
            box_rect.y - metrics.rotate_stem_page,
        );
        let d_rot = local.dist(rot_pt);
        if d_rot <= metrics.rotate_grab_radius_page {
            best = Some((SelectionHandle::Rotate, d_rot));
        }
    }

    if allow_resize {
        let grab = metrics.grab_radius_page;
        for handle in ResizeHandle::ALL {
            if !metrics.is_handle_visible(handle) {
                continue;
            }
            let d = local.dist(handle.position(box_rect));
            if d <= grab && best.is_none_or(|(_, best_d)| d < best_d) {
                best = Some((SelectionHandle::Resize(handle), d));
            }
        }
    }

    best.map(|(h, _)| h)
}

/// Hit-tests `pt` (in page points) against only the rotation handle of
/// `box_rect` at `zoom` and `rotation` (radians).
pub fn hit_test_rotate_handle(pt: Vec2, box_rect: PageRect, zoom: f32, rotation: f32) -> bool {
    matches!(
        hit_test_selection_handle(pt, box_rect, zoom, rotation, false, true),
        Some(SelectionHandle::Rotate)
    )
}

/// Hit-tests `pt` (in page points) against the visible resize handles of
/// `box_rect` at `zoom` and optional single-item `rotation` (radians).
///
/// Mirrors `SelectionManager.hitTestHandles` in `src/annotations/selection.ts`:
/// rotates `pt` into the unrotated frame when `rotation != 0`, skips crowded
/// edge handles on compact boxes, and picks the closest handle within `grab_radius_page`.
pub fn hit_test_resize_handle(
    pt: Vec2,
    box_rect: PageRect,
    zoom: f32,
    rotation: f32,
) -> Option<ResizeHandle> {
    match hit_test_selection_handle(pt, box_rect, zoom, rotation, true, false) {
        Some(SelectionHandle::Resize(handle)) => Some(handle),
        _ => None,
    }
}

/// Width/height of a committed `Edit::Text` box in page points.
pub(crate) const TEXT_BOX_WIDTH: f32 = 320.0;
pub(crate) const TEXT_BOX_HEIGHT: f32 = 38.0;

/// Returns the unrotated selection bounding box for an [`Edit`] regardless of
/// lock state, or `None` when geometry is non-finite.
pub fn edit_bounds(edit: &Edit) -> Option<PageRect> {
    let rect = match edit {
        Edit::Ink(s) => s.bounding_box(),
        Edit::Shape(s) => s.bounding_box(),
        Edit::Text { x, y, card, .. } => PageRect {
            x: *x,
            y: *y,
            width: super::Card::size(card.as_deref()).0,
            height: super::Card::size(card.as_deref()).1,
        },
    };
    (rect.x.is_finite()
        && rect.y.is_finite()
        && rect.width.is_finite()
        && rect.height.is_finite()
        && rect.width >= 0.0
        && rect.height >= 0.0)
        .then_some(rect)
}

/// Returns the unrotated selection bounding box for an unlocked [`Edit`],
/// or `None` when the annotation is locked.
pub fn unlocked_bounds(edit: &Edit) -> Option<PageRect> {
    (!edit.is_locked()).then(|| edit_bounds(edit)).flatten()
}

/// Merges a non-empty iterator of finite [`PageRect`]s into their tight enclosing
/// axis-aligned bounding box.
pub fn merge_rects(rects: impl IntoIterator<Item = PageRect>) -> Option<PageRect> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut any = false;
    for r in rects {
        if !r.x.is_finite() || !r.y.is_finite() || !r.width.is_finite() || !r.height.is_finite() {
            continue;
        }
        let x0 = r.x;
        let y0 = r.y;
        let x1 = r.x + r.width.max(0.0);
        let y1 = r.y + r.height.max(0.0);
        min_x = min_x.min(x0);
        min_y = min_y.min(y0);
        max_x = max_x.max(x1);
        max_y = max_y.max(y1);
        any = true;
    }
    any.then(|| PageRect::from_minmax(min_x, min_y, max_x, max_y))
}

/// Computes the unsigned area of a closed 2D polygon using the shoelace formula.
pub fn polygon_area(poly: &[Vec2]) -> f32 {
    if poly.len() < 3 {
        return 0.0;
    }
    let mut sum = 0.0_f64;
    for i in 0..poly.len() {
        let a = poly[i];
        let b = poly[(i + 1) % poly.len()];
        if !a.x.is_finite() || !a.y.is_finite() || !b.x.is_finite() || !b.y.is_finite() {
            return 0.0;
        }
        sum += f64::from(a.x) * f64::from(b.y) - f64::from(b.x) * f64::from(a.y);
    }
    (sum.abs() * 0.5) as f32
}

/// Even-odd ray-casting point-in-polygon test.
pub fn is_point_in_polygon(pt: Vec2, poly: &[Vec2]) -> bool {
    if poly.len() < 3 || !pt.x.is_finite() || !pt.y.is_finite() {
        return false;
    }
    let mut inside = false;
    let mut j = poly.len() - 1;
    for i in 0..poly.len() {
        let pi = poly[i];
        let pj = poly[j];
        if (pi.y > pt.y) != (pj.y > pt.y) {
            let x_intersect = f64::from(pj.x - pi.x) * f64::from(pt.y - pi.y)
                / f64::from(pj.y - pi.y)
                + f64::from(pi.x);
            if f64::from(pt.x) < x_intersect {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

/// Returns indices (sorted ascending in document order) of all unlocked edits on
/// `page` whose selection bounding box intersects `rect`.
pub fn find_edits_in_rect(edits: &[Edit], page: usize, rect: PageRect) -> Vec<usize> {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
    {
        return Vec::new();
    }
    let norm = PageRect {
        x: rect.x.min(rect.x + rect.width),
        y: rect.y.min(rect.y + rect.height),
        width: rect.width.abs(),
        height: rect.height.abs(),
    };
    let mut hits = Vec::new();
    for (idx, edit) in edits.iter().enumerate() {
        if edit.page() != page {
            continue;
        }
        if let Some(bounds) = unlocked_bounds(edit)
            && norm.intersects(rotated_world_aabb(bounds, edit_rotation(edit)))
        {
            hits.push(idx);
        }
    }
    hits
}

/// Returns indices (sorted ascending in document order) of all unlocked edits on
/// `page` intersecting the closed freehand lasso loop `poly` (page points).
///
/// - Degenerate loops (`< 3` vertices or area `< LASSO_MIN_AREA`) return empty.
/// - Box-like annotations (`Text`, `Rectangle`, `Ellipse`) match on box overlap.
/// - Path/stroke annotations (`Ink`, `Line`, `Arrow`, `Polygon`) require actual
///   ink/edge contact (vertices inside the loop or segments crossing/within half
///   stroke width of the loop), never loose bounding-box overlap alone.
pub fn find_edits_in_polygon(edits: &[Edit], page: usize, poly: &[Vec2]) -> Vec<usize> {
    if poly.len() < 3 || polygon_area(poly) < LASSO_MIN_AREA {
        return Vec::new();
    }
    let Some(lasso_box) = points_aabb(poly) else {
        return Vec::new();
    };

    let mut hits = Vec::new();
    let mut rotated_poly = Vec::new();
    for (idx, edit) in edits.iter().enumerate() {
        if edit.page() != page {
            continue;
        }
        let Some(sel_box) = unlocked_bounds(edit) else {
            continue;
        };
        let rot = edit_rotation(edit);
        if !lasso_box.intersects(rotated_world_aabb(sel_box, rot)) {
            continue;
        }
        let local_poly: &[Vec2] = if rot.abs() > 1e-6 {
            let center = sel_box.center();
            rotated_poly.clear();
            rotated_poly.extend(poly.iter().map(|&p| rotate_point(p, center, -rot)));
            &rotated_poly
        } else {
            poly
        };
        if edit_intersects_polygon(edit, sel_box, local_poly) {
            hits.push(idx);
        }
    }
    hits
}

#[inline]
fn edit_rotation(edit: &Edit) -> f32 {
    match edit {
        Edit::Ink(s) => s.rotation,
        Edit::Shape(s) => s.rotation,
        Edit::Text { rotation, .. } => *rotation,
    }
}

/// Returns the tight axis-aligned world bounding box enclosing `box_rect`
/// after rotating it around `box_rect.center()` by `rotation` radians.
pub fn rotated_world_aabb(box_rect: PageRect, rotation: f32) -> PageRect {
    if !rotation.is_finite() || rotation.abs() <= 1e-6 {
        return box_rect;
    }
    let center = box_rect.center();
    let corners = [
        rotate_point(Vec2::new(box_rect.x, box_rect.y), center, rotation),
        rotate_point(
            Vec2::new(box_rect.x + box_rect.width, box_rect.y),
            center,
            rotation,
        ),
        rotate_point(
            Vec2::new(box_rect.x + box_rect.width, box_rect.y + box_rect.height),
            center,
            rotation,
        ),
        rotate_point(
            Vec2::new(box_rect.x, box_rect.y + box_rect.height),
            center,
            rotation,
        ),
    ];
    points_aabb(&corners).unwrap_or(box_rect)
}

fn points_aabb(pts: &[Vec2]) -> Option<PageRect> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &p in pts {
        if !p.x.is_finite() || !p.y.is_finite() {
            return None;
        }
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x);
        max_y = max_y.max(p.y);
    }
    min_x
        .is_finite()
        .then(|| PageRect::from_minmax(min_x, min_y, max_x, max_y))
}

fn edit_intersects_polygon(edit: &Edit, sel_box: PageRect, poly: &[Vec2]) -> bool {
    match edit {
        Edit::Text { .. } => box_intersects_polygon(sel_box, poly),
        Edit::Shape(shape) => match &shape.shape {
            FittedShape::Rectangle { .. } | FittedShape::Ellipse { .. } => {
                box_intersects_polygon(sel_box, poly)
            }
            FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => {
                let pad = shape.width * 0.5;
                is_point_in_polygon(*p0, poly)
                    || is_point_in_polygon(*p1, poly)
                    || segment_near_loop(*p0, *p1, poly, pad)
            }
            FittedShape::Polyline { points } => {
                let pad = shape.width * 0.5;
                if points.is_empty() {
                    return false;
                }
                if points.len() == 1 {
                    return is_point_in_polygon(points[0], poly)
                        || point_near_loop(points[0], poly, pad);
                }
                if points.iter().any(|&p| is_point_in_polygon(p, poly)) {
                    return true;
                }
                for w in points.windows(2) {
                    if segment_near_loop(w[0], w[1], poly, pad) {
                        return true;
                    }
                }
                false
            }
            FittedShape::Polygon { points } => {
                let pad = shape.width * 0.5;
                if points.is_empty() {
                    return false;
                }
                if points.len() == 1 {
                    return is_point_in_polygon(points[0], poly)
                        || point_near_loop(points[0], poly, pad);
                }
                if points.iter().any(|&p| is_point_in_polygon(p, poly)) {
                    return true;
                }
                for i in 0..points.len() {
                    let a = points[i];
                    let b = points[(i + 1) % points.len()];
                    if segment_near_loop(a, b, poly, pad) {
                        return true;
                    }
                }
                false
            }
        },
        Edit::Ink(stroke) => {
            let pts = stroke.points();
            if pts.is_empty() {
                return false;
            }
            let pad = stroke.width() * 0.5;
            if pts.len() == 1 {
                let p0 = Vec2::new(pts[0].x, pts[0].y);
                return is_point_in_polygon(p0, poly) || point_near_loop(p0, poly, pad);
            }
            for pt in pts {
                if is_point_in_polygon(Vec2::new(pt.x, pt.y), poly) {
                    return true;
                }
            }
            for w in pts.windows(2) {
                let a = Vec2::new(w[0].x, w[0].y);
                let b = Vec2::new(w[1].x, w[1].y);
                if segment_near_loop(a, b, poly, pad) {
                    return true;
                }
            }
            false
        }
    }
}

fn box_intersects_polygon(box_rect: PageRect, poly: &[Vec2]) -> bool {
    let corners = [
        Vec2::new(box_rect.x, box_rect.y),
        Vec2::new(box_rect.x + box_rect.width, box_rect.y),
        Vec2::new(box_rect.x + box_rect.width, box_rect.y + box_rect.height),
        Vec2::new(box_rect.x, box_rect.y + box_rect.height),
    ];
    if corners.iter().any(|&c| is_point_in_polygon(c, poly)) {
        return true;
    }
    if poly.iter().any(|&p| box_rect.contains(p.x, p.y)) {
        return true;
    }
    for i in 0..4 {
        let a = corners[i];
        let b = corners[(i + 1) % 4];
        for j in 0..poly.len() {
            if segments_intersect(a, b, poly[j], poly[(j + 1) % poly.len()]) {
                return true;
            }
        }
    }
    false
}

fn point_near_loop(pt: Vec2, poly: &[Vec2], pad: f32) -> bool {
    let pad = pad.max(0.0);
    let pad_sq = pad * pad;
    for i in 0..poly.len() {
        let c = poly[i];
        let d = poly[(i + 1) % poly.len()];
        if point_to_segment_dist_sq(pt, c, d) <= pad_sq {
            return true;
        }
    }
    false
}

fn segment_near_loop(a: Vec2, b: Vec2, poly: &[Vec2], pad: f32) -> bool {
    let pad = pad.max(0.0);
    let pad_sq = pad * pad;
    for i in 0..poly.len() {
        let c = poly[i];
        let d = poly[(i + 1) % poly.len()];
        if segments_intersect(a, b, c, d) {
            return true;
        }
        if pad > 0.0
            && (point_to_segment_dist_sq(a, c, d) <= pad_sq
                || point_to_segment_dist_sq(b, c, d) <= pad_sq
                || point_to_segment_dist_sq(c, a, b) <= pad_sq)
        {
            return true;
        }
    }
    false
}

#[inline]
fn orient(p: Vec2, q: Vec2, r: Vec2) -> f64 {
    (f64::from(q.x) - f64::from(p.x)) * (f64::from(r.y) - f64::from(p.y))
        - (f64::from(q.y) - f64::from(p.y)) * (f64::from(r.x) - f64::from(p.x))
}

#[inline]
fn on_segment(p: Vec2, q: Vec2, r: Vec2) -> bool {
    q.x >= p.x.min(r.x) - 1e-4
        && q.x <= p.x.max(r.x) + 1e-4
        && q.y >= p.y.min(r.y) - 1e-4
        && q.y <= p.y.max(r.y) + 1e-4
}

fn segments_intersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2) -> bool {
    let d1 = orient(c, d, a);
    let d2 = orient(c, d, b);
    let d3 = orient(a, b, c);
    let d4 = orient(a, b, d);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
    {
        return true;
    }
    const EPS: f64 = 1e-6;
    if d1.abs() <= EPS && on_segment(c, a, d) {
        return true;
    }
    if d2.abs() <= EPS && on_segment(c, b, d) {
        return true;
    }
    if d3.abs() <= EPS && on_segment(a, c, b) {
        return true;
    }
    if d4.abs() <= EPS && on_segment(a, d, b) {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::{PenMode, ShapeStroke, SmoothingPreset, Stroke, StrokeKind, StrokePoint};
    use crate::input::{PressureCurve, PressureStrength};

    fn make_ink(page: usize, pts: &[(f32, f32)], width: f32, locked: bool, rotation: f32) -> Edit {
        let mut s = Stroke::from_parts(
            page,
            StrokeKind::Pen(PenMode::Basic),
            width,
            0x2563eb,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            pts.iter()
                .map(|&(x, y)| StrokePoint::new(x, y, 0.5))
                .collect(),
        );
        s.locked = locked;
        s.rotation = rotation;
        Edit::Ink(s)
    }

    fn make_shape(
        page: usize,
        shape: FittedShape,
        width: f32,
        locked: bool,
        rotation: f32,
    ) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape,
            color: 0xef4444,
            width,
            opacity: 1.0,
            style: Default::default(),
            locked,
            rotation,
        })
    }

    fn rect_poly(x: f32, y: f32, w: f32, h: f32) -> Vec<Vec2> {
        vec![
            Vec2::new(x, y),
            Vec2::new(x + w, y),
            Vec2::new(x + w, y + h),
            Vec2::new(x, y + h),
        ]
    }

    #[test]
    fn lasso_rejects_degenerate_loops() {
        let edits = [make_ink(0, &[(50.0, 50.0), (100.0, 50.0)], 4.0, false, 0.0)];
        // < 3 points
        assert!(
            find_edits_in_polygon(&edits, 0, &[Vec2::new(40.0, 40.0), Vec2::new(60.0, 60.0)])
                .is_empty()
        );
        // Tiny area (4x4 = 16 < 25)
        let tiny = rect_poly(48.0, 48.0, 4.0, 4.0);
        assert!(polygon_area(&tiny) < LASSO_MIN_AREA);
        assert!(find_edits_in_polygon(&edits, 0, &tiny).is_empty());
        // Valid area (20x20 = 400 >= 25)
        let valid = rect_poly(45.0, 45.0, 20.0, 20.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &valid), vec![0]);
    }

    #[test]
    fn lasso_requires_ink_contact_not_loose_bbox_overlap() {
        // L-shaped ink stroke: bottom-left corner (10,10)->(10,110)->(110,110).
        // Its bounding box covers (10..110, 10..110), leaving top-right (50..100, 15..65) empty.
        let l_stroke = make_ink(
            0,
            &[(10.0, 10.0), (10.0, 110.0), (110.0, 110.0)],
            4.0,
            false,
            0.0,
        );
        // Diagonal line from (200, 200) to (300, 300): top-right corner (260..295, 205..240) is empty.
        let diag_line = make_shape(
            0,
            FittedShape::Line {
                p0: Vec2::new(200.0, 200.0),
                p1: Vec2::new(300.0, 300.0),
            },
            3.0,
            false,
            0.0,
        );
        let edits = [l_stroke, diag_line];

        // Lasso inside the empty upper-right pocket of the L-stroke's bbox must NOT select it.
        let empty_l_pocket = rect_poly(55.0, 15.0, 40.0, 40.0);
        assert!(find_edits_in_polygon(&edits, 0, &empty_l_pocket).is_empty());

        // Lasso inside the empty upper-right pocket of the diagonal line's bbox must NOT select it.
        let empty_diag_pocket = rect_poly(260.0, 205.0, 30.0, 30.0);
        assert!(find_edits_in_polygon(&edits, 0, &empty_diag_pocket).is_empty());

        // Lasso crossing the horizontal leg of the L-stroke MUST select it.
        let cross_l = rect_poly(40.0, 95.0, 25.0, 30.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &cross_l), vec![0]);

        // Lasso crossing the middle of the diagonal line MUST select it (even with endpoints outside).
        let cross_diag = rect_poly(240.0, 240.0, 20.0, 20.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &cross_diag), vec![1]);
    }

    #[test]
    fn lasso_handles_box_shapes_text_polygon_locked_pages_and_rotation() {
        let text_edit = Edit::Text {
            card: None,
            id: 1,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        };
        let locked_rect = make_shape(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 10.0,
                    y: 10.0,
                    width: 60.0,
                    height: 40.0,
                },
            },
            2.0,
            true,
            0.0,
        );
        let other_page_rect = make_shape(
            1,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 10.0,
                    y: 10.0,
                    width: 60.0,
                    height: 40.0,
                },
            },
            2.0,
            false,
            0.0,
        );
        let ellipse = make_shape(
            0,
            FittedShape::Ellipse {
                cx: 200.0,
                cy: 80.0,
                rx: 30.0,
                ry: 20.0,
            },
            2.0,
            false,
            0.0,
        );
        // Horizontal line at y=200 rotated by 90 deg around center (150, 200) -> vertical line x=150, y=150..250.
        let rotated_line = make_shape(
            0,
            FittedShape::Line {
                p0: Vec2::new(100.0, 200.0),
                p1: Vec2::new(200.0, 200.0),
            },
            2.0,
            false,
            std::f32::consts::FRAC_PI_2,
        );
        let edits = [
            text_edit,
            locked_rect,
            other_page_rect,
            ellipse,
            rotated_line,
        ];

        // Loop overlapping text box and locked/other-page rects selects only unlocked text (idx 0).
        let over_text = rect_poly(5.0, 5.0, 30.0, 30.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &over_text), vec![0]);

        // Loop overlapping ellipse selects idx 3.
        let over_ellipse = rect_poly(190.0, 70.0, 20.0, 20.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &over_ellipse), vec![3]);

        // Rotated line now runs vertically along x=150, y=150..250:
        // Loop at (140..160, 155..175) hits the rotated vertical line (idx 4).
        let hit_rotated = rect_poly(140.0, 155.0, 20.0, 20.0);
        assert_eq!(find_edits_in_polygon(&edits, 0, &hit_rotated), vec![4]);
        // Loop at unrotated left end (100..120, 190..210) misses the rotated vertical line.
        let miss_rotated = rect_poly(100.0, 190.0, 20.0, 20.0);
        assert!(find_edits_in_polygon(&edits, 0, &miss_rotated).is_empty());
    }

    #[test]
    fn marquee_rect_filters_page_and_locked_and_normalizes_inverted_rects() {
        let edits = [
            make_ink(0, &[(20.0, 20.0), (40.0, 20.0)], 2.0, false, 0.0),
            make_ink(0, &[(20.0, 40.0), (40.0, 40.0)], 2.0, true, 0.0),
            make_ink(1, &[(20.0, 20.0), (40.0, 20.0)], 2.0, false, 0.0),
            Edit::Text {
                card: None,
                id: 9,
                page: 0,
                x: 60.0,
                y: 20.0,
                locked: false,
                rotation: 0.0,
            },
        ];
        // Inverted rect (negative width/height) still normalizes and matches unlocked items 0 and 3.
        let inverted = PageRect {
            x: 80.0,
            y: 60.0,
            width: -70.0,
            height: -50.0,
        };
        assert_eq!(find_edits_in_rect(&edits, 0, inverted), vec![0, 3]);
    }

    #[test]
    fn resize_handle_hit_targets_adapt_to_zoom_compact_boxes_and_rotation() {
        let box_rect = PageRect {
            x: 100.0,
            y: 80.0,
            width: 120.0,
            height: 80.0,
        };

        // At 100% zoom, all 8 handles are visible and hit-test accurately.
        let m1 = compute_resize_handle_metrics(box_rect, 1.0);
        assert!(m1.show_ns_edges && m1.show_ew_edges);
        for handle in ResizeHandle::ALL {
            let p = handle.position(box_rect);
            assert_eq!(hit_test_resize_handle(p, box_rect, 1.0, 0.0), Some(handle));
        }
        // Center of box is not a handle hit.
        assert_eq!(
            hit_test_resize_handle(box_rect.center(), box_rect, 1.0, 0.0),
            None
        );

        // Zoom out (0.5x) widens page-space grab radius so handles remain grabbable.
        let m_low = compute_resize_handle_metrics(box_rect, 0.5);
        let m_high = compute_resize_handle_metrics(box_rect, 4.0);
        assert!(m_low.grab_radius_page > m1.grab_radius_page);
        assert!(m_high.grab_radius_page < m1.grab_radius_page);

        let near_se_low = Vec2::new(220.0 + 14.0, 160.0);
        assert_eq!(
            hit_test_resize_handle(near_se_low, box_rect, 0.5, 0.0),
            Some(ResizeHandle::Se)
        );
        // At 400% zoom, 14pt away is 56 screen px away and must NOT steal clicks from body/canvas.
        assert_eq!(
            hit_test_resize_handle(near_se_low, box_rect, 4.0, 0.0),
            None
        );
        // At 400% zoom, 2pt away (8 screen px) hits SE cleanly.
        assert_eq!(
            hit_test_resize_handle(Vec2::new(222.0, 160.0), box_rect, 4.0, 0.0),
            Some(ResizeHandle::Se)
        );

        // Compact box (20x20 at 100% zoom) hides midpoint edge handles while keeping all 4 corners.
        let compact = PageRect {
            x: 40.0,
            y: 40.0,
            width: 20.0,
            height: 20.0,
        };
        let mc = compute_resize_handle_metrics(compact, 1.0);
        assert!(!mc.show_ns_edges && !mc.show_ew_edges);
        for corner in ResizeHandle::CORNERS {
            assert_eq!(
                hit_test_resize_handle(corner.position(compact), compact, 1.0, 0.0),
                Some(corner)
            );
        }
        // Center of compact box remains free for body move.
        assert_eq!(
            hit_test_resize_handle(compact.center(), compact, 1.0, 0.0),
            None
        );
        // Zooming into the compact box to 250% (50x50 screen px) reveals edge handles again.
        let mc_zoomed = compute_resize_handle_metrics(compact, 2.5);
        assert!(mc_zoomed.show_ns_edges && mc_zoomed.show_ew_edges);
        assert_eq!(
            hit_test_resize_handle(ResizeHandle::N.position(compact), compact, 2.5, 0.0),
            Some(ResizeHandle::N)
        );

        // Single rotated box (90° CW): unrotated SE corner (220, 160) rotates around center (160, 120)
        // to (120, 180) in page space.
        let rot = std::f32::consts::FRAC_PI_2;
        let rot_se = rotate_point(ResizeHandle::Se.position(box_rect), box_rect.center(), rot);
        assert_eq!(
            hit_test_resize_handle(rot_se, box_rect, 1.0, rot),
            Some(ResizeHandle::Se)
        );
    }

    #[test]
    fn rotate_handle_hit_test_zoom_angle_badge_and_rotated_selection_handles() {
        let box_rect = PageRect {
            x: 100.0,
            y: 80.0,
            width: 120.0,
            height: 80.0,
        };

        // At 0° rotation, rotation handle sits centered above top edge by rotate_stem_page.
        for zoom in [0.5_f32, 1.0, 4.0] {
            let m = compute_resize_handle_metrics(box_rect, zoom);
            let rot_pos = rotate_handle_position(box_rect, zoom, 0.0);
            assert!((rot_pos.x - 160.0).abs() < 1e-4);
            assert!((rot_pos.y - (80.0 - m.rotate_stem_page)).abs() < 1e-4);
            assert!(hit_test_rotate_handle(rot_pos, box_rect, zoom, 0.0));
            assert_eq!(
                hit_test_selection_handle(rot_pos, box_rect, zoom, 0.0, true, true),
                Some(SelectionHandle::Rotate)
            );
            // Disabled rotation (e.g. text guard) must never hit the rotate handle.
            assert_eq!(
                hit_test_selection_handle(rot_pos, box_rect, zoom, 0.0, true, false),
                None
            );
        }

        // Rotated 90° CW: top-center rotation handle swings to the right side of the box.
        let rot = std::f32::consts::FRAC_PI_2;
        let rot_pos_90 = rotate_handle_position(box_rect, 1.0, rot);
        assert!(rot_pos_90.x > box_rect.center().x + box_rect.height * 0.5);
        assert!((rot_pos_90.y - box_rect.center().y).abs() < 1e-3);
        assert_eq!(
            hit_test_selection_handle(rot_pos_90, box_rect, 1.0, rot, true, true),
            Some(SelectionHandle::Rotate)
        );
        // Old unrotated top position must NOT hit the rotated handle.
        let unrot_pos = rotate_handle_position(box_rect, 1.0, 0.0);
        assert_ne!(
            hit_test_selection_handle(unrot_pos, box_rect, 1.0, rot, true, true),
            Some(SelectionHandle::Rotate)
        );

        // Angle & dimension badge formatting matches main: no angle when unrotated at rest,
        // angle shown when rotated or actively rotating, never "-0°".
        assert_eq!(format_selection_badge(box_rect, 0.0, false), "120 × 80");
        assert_eq!(
            format_selection_badge(box_rect, -0.000_01, true),
            "120 × 80 • 0°"
        );
        assert_eq!(
            format_selection_badge(box_rect, std::f32::consts::FRAC_PI_4, false),
            "120 × 80 • 45°"
        );
        assert_eq!(
            format_selection_badge(box_rect, -std::f32::consts::FRAC_PI_2, true),
            "120 × 80 • -90°"
        );
    }

    #[test]
    fn vertex_and_endpoint_extraction_and_hit_testing_match_main() {
        use std::f32::consts::FRAC_PI_2;

        // 1. Line endpoints hit-test Start/End, segment body hits, empty bbox corner misses.
        let line = make_shape(
            0,
            FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(110.0, 110.0),
            },
            2.0,
            false,
            0.0,
        );
        assert!(is_vertex_selection_edit(&line));
        assert_eq!(
            edit_endpoints(&line),
            Some([Vec2::new(10.0, 10.0), Vec2::new(110.0, 110.0)])
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(11.0, 11.0), &line, 1.0),
            Some(SelectionHandle::Endpoint(EndpointHandle::Start))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(109.0, 109.0), &line, 1.0),
            Some(SelectionHandle::Endpoint(EndpointHandle::End))
        );
        assert!(hit_test_single_edit_body(Vec2::new(60.0, 60.0), &line, 1.0));
        // Empty corner of diagonal line's bounding box must NOT hit body.
        assert!(!hit_test_single_edit_body(
            Vec2::new(15.0, 105.0),
            &line,
            1.0
        ));
        // 2-point line omits rotation handle (endpoints rotate directly).
        let line_rot = rotate_handle_position(unlocked_bounds(&line).unwrap(), 1.0, 0.0);
        assert_eq!(hit_test_single_edit_handle(line_rot, &line, 1.0), None);

        // Locked line returns None for endpoints/vertices/handles/body.
        let locked_line = make_shape(
            0,
            FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(110.0, 110.0),
            },
            2.0,
            true,
            0.0,
        );
        assert!(edit_endpoints(&locked_line).is_none());
        assert!(edit_vertices(&locked_line).is_none());
        assert!(hit_test_single_edit_handle(Vec2::new(10.0, 10.0), &locked_line, 1.0).is_none());
        assert!(!hit_test_single_edit_body(
            Vec2::new(60.0, 60.0),
            &locked_line,
            1.0
        ));

        // 2. Polygon vertices, rotation handle, interior hit, and empty bbox corner miss.
        let tri = make_shape(
            0,
            FittedShape::Polygon {
                points: vec![
                    Vec2::new(20.0, 20.0),
                    Vec2::new(120.0, 30.0),
                    Vec2::new(70.0, 110.0),
                ],
            },
            2.0,
            false,
            0.0,
        );
        assert_eq!(
            edit_vertices(&tri),
            Some(vec![
                Vec2::new(20.0, 20.0),
                Vec2::new(120.0, 30.0),
                Vec2::new(70.0, 110.0),
            ])
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(21.0, 21.0), &tri, 1.0),
            Some(SelectionHandle::Vertex(0))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(119.0, 31.0), &tri, 1.0),
            Some(SelectionHandle::Vertex(1))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(70.0, 109.0), &tri, 1.0),
            Some(SelectionHandle::Vertex(2))
        );
        let tri_rot = rotate_handle_position(unlocked_bounds(&tri).unwrap(), 1.0, 0.0);
        assert_eq!(
            hit_test_single_edit_handle(tri_rot, &tri, 1.0),
            Some(SelectionHandle::Rotate)
        );
        assert!(hit_test_single_edit_body(Vec2::new(70.0, 55.0), &tri, 1.0));
        // Empty corner of bounding box outside the triangle misses body.
        assert!(!hit_test_single_edit_body(
            Vec2::new(22.0, 108.0),
            &tri,
            1.0
        ));

        // 3. Rectangle corners hit Vertex(0..=3), midpoints hit Resize(N/E/S/W), rotation hits Rotate,
        //    and rotated rectangle transforms all handles accurately.
        let rect = make_shape(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            2.0,
            false,
            0.0,
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(41.0, 51.0), &rect, 1.0),
            Some(SelectionHandle::Vertex(0))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(139.0, 109.0), &rect, 1.0),
            Some(SelectionHandle::Vertex(2))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(90.0, 50.0), &rect, 1.0),
            Some(SelectionHandle::Resize(ResizeHandle::N))
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(140.0, 80.0), &rect, 1.0),
            Some(SelectionHandle::Resize(ResizeHandle::E))
        );
        let rect_rot_pt = rotate_handle_position(unlocked_bounds(&rect).unwrap(), 1.0, 0.0);
        assert_eq!(
            hit_test_single_edit_handle(rect_rot_pt, &rect, 1.0),
            Some(SelectionHandle::Rotate)
        );

        // Rotated 90° CW rectangle: corners, edges, and rotate handle follow rotation.
        let rot_rect = make_shape(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            2.0,
            false,
            FRAC_PI_2,
        );
        let rot_verts = edit_vertices(&rot_rect).unwrap();
        assert_eq!(
            hit_test_single_edit_handle(rot_verts[1], &rot_rect, 1.0),
            Some(SelectionHandle::Vertex(1))
        );
        let rot_e = rotate_point(Vec2::new(140.0, 80.0), Vec2::new(90.0, 80.0), FRAC_PI_2);
        assert_eq!(
            hit_test_single_edit_handle(rot_e, &rot_rect, 1.0),
            Some(SelectionHandle::Resize(ResizeHandle::E))
        );
        let rot_h = rotate_handle_position(unlocked_bounds(&rot_rect).unwrap(), 1.0, FRAC_PI_2);
        assert_eq!(
            hit_test_single_edit_handle(rot_h, &rot_rect, 1.0),
            Some(SelectionHandle::Rotate)
        );

        // Compact rectangle (<24px) hides edge-midpoint pills while keeping corners & rotate.
        let tiny_rect = make_shape(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 40.0,
                    width: 18.0,
                    height: 18.0,
                },
            },
            2.0,
            false,
            0.0,
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(49.0, 40.0), &tiny_rect, 1.0),
            None
        );
        assert_eq!(
            hit_test_single_edit_handle(Vec2::new(40.0, 40.0), &tiny_rect, 1.0),
            Some(SelectionHandle::Vertex(0))
        );
    }

    #[test]
    fn handle_loupe_placement_matches_main_edge_flip_clamping_and_zoom() {
        // Center of 600x800 page at 1.0x: placed above target by 72pt with 46pt radius and 2.5x mag.
        let center = compute_handle_loupe_placement(Vec2::new(300.0, 400.0), 600.0, 800.0, 1.0);
        assert!(!center.placed_below);
        assert!((center.loupe_center.x - 300.0).abs() < 1e-4);
        assert!((center.loupe_center.y - 328.0).abs() < 1e-4);
        assert!((center.radius_page - 46.0).abs() < 1e-4);
        assert!((center.magnification - 2.5).abs() < 1e-4);

        // Near top edge (y = 80 -> 80 - 72 = 8 < 54): flips below target.
        let top = compute_handle_loupe_placement(Vec2::new(300.0, 80.0), 600.0, 800.0, 1.0);
        assert!(top.placed_below);
        assert!((top.loupe_center.y - 152.0).abs() < 1e-4);

        // Near top-left corner: flips below AND clamps X to `radius + edge_pad = 54`.
        let top_left = compute_handle_loupe_placement(Vec2::new(10.0, 10.0), 600.0, 800.0, 1.0);
        assert!(top_left.placed_below);
        assert!((top_left.loupe_center.x - 54.0).abs() < 1e-4);
        assert!((top_left.loupe_center.y - 82.0).abs() < 1e-4);

        // Near bottom-right corner: stays above target AND clamps X to `600 - 54 = 546`.
        let bot_right = compute_handle_loupe_placement(Vec2::new(595.0, 795.0), 600.0, 800.0, 1.0);
        assert!(!bot_right.placed_below);
        assert!((bot_right.loupe_center.x - 546.0).abs() < 1e-4);
        assert!((bot_right.loupe_center.y - 723.0).abs() < 1e-4);

        // At 2.0x zoom: screen-constant 46px radius -> 23pt in page units, 36pt offset.
        let zoomed = compute_handle_loupe_placement(Vec2::new(300.0, 400.0), 600.0, 800.0, 2.0);
        assert!(!zoomed.placed_below);
        assert!((zoomed.radius_page - 23.0).abs() < 1e-4);
        assert!((zoomed.loupe_center.y - 364.0).abs() < 1e-4);

        // Zero / NaN zoom falls back safely to 1.0 without panicking or producing NaN.
        let safe = compute_handle_loupe_placement(Vec2::new(200.0, 200.0), 600.0, 800.0, 0.0);
        assert!(safe.loupe_center.x.is_finite() && safe.loupe_center.y.is_finite());
        assert!((safe.radius_page - 46.0).abs() < 1e-4);
    }

    #[test]
    fn resolve_dragged_handle_target_point_tracks_endpoints_vertices_and_rotated_handles() {
        use std::f32::consts::FRAC_PI_2;
        let fallback = Vec2::new(1.0, 2.0);
        assert_eq!(
            resolve_dragged_handle_target_point(None, SelectionHandle::Vertex(0), fallback),
            fallback
        );

        let line = make_shape(
            0,
            FittedShape::Line {
                p0: Vec2::new(10.0, 20.0),
                p1: Vec2::new(110.0, 70.0),
            },
            2.0,
            false,
            0.0,
        );
        assert_eq!(
            resolve_dragged_handle_target_point(
                Some(&line),
                SelectionHandle::Endpoint(EndpointHandle::Start),
                fallback
            ),
            Vec2::new(10.0, 20.0)
        );
        assert_eq!(
            resolve_dragged_handle_target_point(
                Some(&line),
                SelectionHandle::Endpoint(EndpointHandle::End),
                fallback
            ),
            Vec2::new(110.0, 70.0)
        );

        let rot_rect = make_shape(
            0,
            FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 50.0,
                    width: 100.0,
                    height: 60.0,
                },
            },
            2.0,
            false,
            FRAC_PI_2,
        );
        let verts = edit_vertices(&rot_rect).unwrap();
        let v2 = resolve_dragged_handle_target_point(
            Some(&rot_rect),
            SelectionHandle::Vertex(2),
            fallback,
        );
        assert!(v2.dist(verts[2]) < 1e-4);

        let e_pt = resolve_dragged_handle_target_point(
            Some(&rot_rect),
            SelectionHandle::Resize(ResizeHandle::E),
            fallback,
        );
        let expected_e = rotate_point(Vec2::new(140.0, 80.0), Vec2::new(90.0, 80.0), FRAC_PI_2);
        assert!(e_pt.dist(expected_e) < 1e-4);
    }

    #[test]
    fn polyline_uses_open_vertex_selection_hits_only_open_segments_and_supports_rotate() {
        let poly = make_shape(
            0,
            FittedShape::Polyline {
                points: vec![
                    Vec2::new(20.0, 20.0),
                    Vec2::new(120.0, 20.0),
                    Vec2::new(120.0, 120.0),
                ],
            },
            3.0,
            false,
            0.0,
        );

        assert!(is_vertex_selection_edit(&poly));
        assert!(edit_endpoints(&poly).is_none());
        let Edit::Shape(ref sh) = poly else {
            unreachable!()
        };
        assert!(!shape_contour_is_closed(&sh.shape));
        let verts = edit_vertices(&poly).expect("polyline exposes all vertices");
        assert_eq!(verts.len(), 3);

        // Every vertex handle and the rotate handle are hit-testable.
        for (i, &v) in verts.iter().enumerate() {
            assert_eq!(
                hit_test_single_edit_handle(v, &poly, 1.0),
                Some(SelectionHandle::Vertex(i))
            );
            assert_eq!(
                resolve_dragged_handle_target_point(
                    Some(&poly),
                    SelectionHandle::Vertex(i),
                    Vec2::default(),
                ),
                v
            );
        }
        let rot_pt = rotate_handle_position(sh.bounding_box(), 1.0, 0.0);
        assert_eq!(
            hit_test_single_edit_handle(rot_pt, &poly, 1.0),
            Some(SelectionHandle::Rotate)
        );

        // Body hit-testing hits open legs, rejects interior & phantom closing diagonal (20,20)-(120,120).
        assert!(hit_test_single_edit_body(Vec2::new(70.0, 20.0), &poly, 1.0));
        assert!(hit_test_single_edit_body(
            Vec2::new(120.0, 70.0),
            &poly,
            1.0
        ));
        assert!(!hit_test_single_edit_body(
            Vec2::new(70.0, 70.0),
            &poly,
            1.0
        ));
        assert!(!hit_test_single_edit_body(
            Vec2::new(95.0, 45.0),
            &poly,
            1.0
        ));

        // Freehand lasso around phantom closing diagonal (center (60,60)) must NOT select open polyline.
        let edits = vec![poly];
        let lasso_on_closing_diag = [
            Vec2::new(45.0, 45.0),
            Vec2::new(75.0, 45.0),
            Vec2::new(75.0, 75.0),
            Vec2::new(45.0, 75.0),
        ];
        assert!(find_edits_in_polygon(&edits, 0, &lasso_on_closing_diag).is_empty());

        // Lasso crossing an actual open leg DOES select the polyline.
        let lasso_on_leg = [
            Vec2::new(60.0, 10.0),
            Vec2::new(80.0, 10.0),
            Vec2::new(80.0, 30.0),
            Vec2::new(60.0, 30.0),
        ];
        assert_eq!(find_edits_in_polygon(&edits, 0, &lasso_on_leg), vec![0]);
    }
}
