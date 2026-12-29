//! Freehand pen, highlighter, draw-and-hold shape, and eraser engine.
//!
//! Covers Phase 3 (`INK-01`..`INK-07`):
//! - 3 pen modes (`Basic`, `Pressure`, `Calligraphy`) with independent presets.
//! - Causal zoom-invariant One-Euro smoothing + O(1) incremental Two-Circle
//!   Bitangent Capsule streaming with 0 px shift on commit.
//! - Exact contact-end termination (ignoring post-lift hover & zero-pressure tails).
//! - Stylus pressure + tilt capture and mouse velocity pressure simulation.
//! - Draw-and-hold geometric shape recognition with live tip/vertex/rim adjustment
//!   and contextual alignment, symmetry, and 90° right-angle guides.
//! - Dedicated translucent highlighter layer (`Round`, `Chisel`, `Rectangle`)
//!   with OKLCH light/dark reading tint calibration and `Shift` straight-line lock.
//! - Smart 3-mode eraser (`Stroke`, `Object`, `Pixel`) with fast-sweep
//!   interpolation, rotation-aware hit testing, and locked-annotation immunity.

pub mod eraser;
pub mod filter;
pub mod geometry;
pub mod highlighter_color;
pub mod raster;
pub mod settings;
pub mod shape_fit;

use std::sync::{Arc, Mutex};

use gpui::{Bounds, Corners, Pixels, Point, Rgba, Window, point, px, size};

use crate::input::{
    PressureCurve, PressureStrength, STYLUS_MIN_POSITIVE_PRESSURE, VelocityPressureSimulator,
    ZERO_PRESSURE_EPSILON, normalize_pressure,
};

pub use eraser::{EraseEval, EraserTarget, evaluate_eraser_batch, slice_stroke_points};
pub use filter::{OneEuroParams, OneEuroStrokeFilter, filter_stroke_points_one_euro};
pub use geometry::{
    IncrementalHighlighterBuilder, IncrementalPenBuilder, OutlineCmd, PageRect, PrimChunk,
    RenderPrim, StrokePoint, StrokePrimitives, Vec2, build_gpui_path, build_gpui_path_transformed,
    build_highlighter_outline, build_highlighter_outline_and_prims, build_pen_outline,
    build_pen_outline_and_prims, point_to_segment_dist_sq, rotate_point, sample_page_radius,
};
pub use highlighter_color::{
    HighlighterPaintSpec, composite_source_over_rgb, contrast_ratio, oklch_to_srgb01,
    relative_luminance, resolve_gpui_highlighter_rgba, resolve_highlighter_paint, rgb_to_oklch,
};
pub use raster::{
    CommittedRasterCache, LiveTiledSurface, PreparedTileDraw, RenderFrameStats, TILE_PX,
};
pub use settings::{
    EraserCursor, EraserMode, GlobalInputSettings, HighlighterBlendMode, HighlighterCursor,
    HighlighterTip, InkSettings, PenCursor, PenMode, PenModePreset, SmoothingPreset,
    clamp_eraser_width, clamp_highlighter_opacity, clamp_highlighter_width, clamp_pen_opacity,
    clamp_pen_width,
};
pub use shape_fit::{
    FIT_MIN_POINTS, FIT_MIN_SIZE, FittedShape, HOLD_DELAY_MS, HOLD_MIN_SIZE_PX, HOLD_RADIUS_PX,
    HoldAdjustHandle, HoldAdjustOptions, HoldAdjustResult, ReferenceEdge, RightAngleMarker,
    SHAPE_DEFAULT_CORNER_RADIUS, SHAPE_MAX_CORNER_RADIUS, ShapeAdjustmentGuides, ShapeGuideLine,
    ShapeGuideLineKind, ShapePaintSpec, ShapeStroke, ShapeStrokeStyle, ShapeStyle,
    adjust_fitted_shape_with_guides, build_rounded_polygon_outline, build_rounded_rect_outline,
    evaluate_initial_hold_fit_and_guides, fit_stroke, get_fitted_shape_active_tip,
    map_shape_point_for_paint, paint_fitted_shape, paint_fitted_shape_styled,
    paint_fitted_shape_styled_transformed, paint_fitted_shape_transformed, paint_shape_guides,
    resolve_hold_adjust_handle, resolve_shape_paint_spec,
};

/// Nominal pressure stored for uniform fallback strokes (`has_pressure == false`).
const FALLBACK_PRESSURE: f32 = 0.5;

/// Whether a [`Stroke`] belongs to the pen layer or the dedicated highlighter layer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum StrokeKind {
    Pen(PenMode),
    Highlighter {
        tip: HighlighterTip,
        blend_mode: HighlighterBlendMode,
        straight_line: bool,
    },
}

impl StrokeKind {
    #[inline]
    pub const fn is_highlighter(self) -> bool {
        matches!(self, Self::Highlighter { .. })
    }
}

/// A committed or in-progress freehand pen or highlighter stroke in page coordinates.
#[derive(Clone, Debug)]
pub struct Stroke {
    /// Zero-based page index this stroke belongs to.
    pub page: usize,
    pub kind: StrokeKind,
    width: f32,
    color: u32,
    opacity: f32,
    has_pressure: bool,
    pressure_curve: PressureCurve,
    pressure_strength: PressureStrength,
    smoothing: SmoothingPreset,
    pub locked: bool,
    pub rotation: f32,
    points: Vec<StrokePoint>,
    bbox: PageRect,
    cached_outline: Arc<[OutlineCmd]>,
    render_prims: Arc<StrokePrimitives>,
    cached_raster: Arc<Mutex<CommittedRasterCache>>,
}

impl Stroke {
    /// Builds a committed stroke with precomputed bounding box, page-space
    /// outline, and analytical spatial primitives for tiled rendering.
    #[allow(clippy::too_many_arguments)]
    pub fn from_parts(
        page: usize,
        kind: StrokeKind,
        width: f32,
        color: u32,
        opacity: f32,
        has_pressure: bool,
        pressure_curve: PressureCurve,
        pressure_strength: PressureStrength,
        smoothing: SmoothingPreset,
        points: Vec<StrokePoint>,
    ) -> Self {
        let (outline, prims) = match kind {
            StrokeKind::Pen(mode) => {
                let eff_mode = if mode == PenMode::Pressure && !has_pressure {
                    PenMode::Basic
                } else {
                    mode
                };
                build_pen_outline_and_prims(
                    &points,
                    eff_mode,
                    width,
                    pressure_curve,
                    pressure_strength,
                )
            }
            StrokeKind::Highlighter { tip, .. } => build_highlighter_outline_and_prims(
                &points,
                width,
                tip,
                pressure_curve,
                has_pressure,
                pressure_strength,
            ),
        };
        Self::from_parts_with_geometry(
            page,
            kind,
            width,
            color,
            opacity,
            has_pressure,
            pressure_curve,
            pressure_strength,
            smoothing,
            points,
            outline,
            prims,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn from_parts_with_geometry(
        page: usize,
        kind: StrokeKind,
        width: f32,
        color: u32,
        opacity: f32,
        has_pressure: bool,
        pressure_curve: PressureCurve,
        pressure_strength: PressureStrength,
        smoothing: SmoothingPreset,
        points: Vec<StrokePoint>,
        outline: Vec<OutlineCmd>,
        prims: Vec<RenderPrim>,
        warm_cache: Option<CommittedRasterCache>,
    ) -> Self {
        let max_pad = if has_pressure {
            width * pressure_strength.factor_range().1 * 0.5 + 1.0
        } else {
            width * 0.5 + 1.0
        };
        let render_prims = StrokePrimitives::from_prims(prims);
        let mut bbox = PageRect::from_points(&points, max_pad);
        if !render_prims.chunks.is_empty() {
            let mut min_x = bbox.x;
            let mut min_y = bbox.y;
            let mut max_x = bbox.x + bbox.width;
            let mut max_y = bbox.y + bbox.height;
            for chunk in &render_prims.chunks {
                min_x = min_x.min(chunk.bbox.x - 1.0);
                min_y = min_y.min(chunk.bbox.y - 1.0);
                max_x = max_x.max(chunk.bbox.x + chunk.bbox.width + 1.0);
                max_y = max_y.max(chunk.bbox.y + chunk.bbox.height + 1.0);
            }
            bbox = PageRect {
                x: min_x,
                y: min_y,
                width: (max_x - min_x).max(0.0),
                height: (max_y - min_y).max(0.0),
            };
        }
        Self {
            page,
            kind,
            width,
            color: color & 0x00FF_FFFF,
            opacity: opacity.clamp(0.01, 1.0),
            has_pressure,
            pressure_curve,
            pressure_strength,
            smoothing,
            locked: false,
            rotation: 0.0,
            points,
            bbox,
            cached_outline: Arc::from(outline),
            render_prims: Arc::new(render_prims),
            cached_raster: Arc::new(Mutex::new(warm_cache.unwrap_or_default())),
        }
    }

    /// Creates a transformed copy of this stroke with new points and width,
    /// preserving all visual attributes, pressure settings, lock state, and rotation.
    pub fn with_points_and_width(&self, new_points: Vec<StrokePoint>, new_width: f32) -> Self {
        let width = if new_width.is_finite() {
            new_width.max(0.5)
        } else {
            self.width
        };
        let mut next = Self::from_parts(
            self.page,
            self.kind,
            width,
            self.color,
            self.opacity,
            self.has_pressure,
            self.pressure_curve,
            self.pressure_strength,
            self.smoothing,
            new_points,
        );
        next.locked = self.locked;
        next.rotation = self.rotation;
        next
    }

    /// Creates a copy of this stroke with an updated rotation angle (radians)
    /// and a fresh raster tile cache, preserving all points, pressure, tilt,
    /// outline, primitives, style, and lock state in O(1) without rebuilding geometry.
    pub fn with_rotation(&self, rotation: f32) -> Self {
        let mut next = self.clone();
        next.rotation = if rotation.is_finite() { rotation } else { 0.0 };
        next.cached_raster = Arc::new(Mutex::new(CommittedRasterCache::default()));
        next
    }

    /// Creates a copy of this stroke with an updated stroke width (clamped to
    /// `0.5..=120.0`), preserving points, pressure, tilt, timestamps, kind,
    /// color, opacity, curve/strength, smoothing, lock state, and rotation.
    pub fn with_width(&self, new_width: f32) -> Self {
        let width = if new_width.is_finite() {
            new_width.clamp(0.5, 120.0)
        } else {
            self.width
        };
        self.with_points_and_width(self.points.clone(), width)
    }

    /// Creates a copy of this stroke with an updated opacity (`0.01..=1.0`) and a
    /// fresh raster tile cache, preserving points, pressure, tilt, timestamps,
    /// kind, width, color, curve/strength, smoothing, lock state, and rotation
    /// in O(1) without rebuilding stroke geometry.
    pub fn with_opacity(&self, opacity: f32) -> Self {
        let mut next = self.clone();
        if opacity.is_finite() {
            next.opacity = opacity.clamp(0.01, 1.0);
        }
        next.cached_raster = Arc::new(Mutex::new(CommittedRasterCache::default()));
        next
    }

    /// Builds only the vector outline commands for a live width preview without
    /// allocating `StrokePrimitives` spatial chunks or a raster tile cache.
    pub fn build_preview_outline(&self, preview_width: f32) -> Vec<OutlineCmd> {
        let width = if preview_width.is_finite() {
            preview_width.clamp(0.5, 120.0)
        } else {
            self.width
        };
        match self.kind {
            StrokeKind::Pen(mode) => {
                let eff_mode = if mode == PenMode::Pressure && !self.has_pressure {
                    PenMode::Basic
                } else {
                    mode
                };
                build_pen_outline(
                    &self.points,
                    eff_mode,
                    width,
                    self.pressure_curve,
                    self.pressure_strength,
                )
            }
            StrokeKind::Highlighter { tip, .. } => build_highlighter_outline(
                &self.points,
                width,
                tip,
                self.pressure_curve,
                self.has_pressure,
                self.pressure_strength,
            ),
        }
    }

    /// Creates a copy of this stroke with an updated RGB color (`0xRRGGBB`) and a
    /// fresh raster tile cache, preserving points, pressure, tilt, timestamps,
    /// kind, width, opacity, curve/strength, smoothing, lock state, and rotation
    /// in O(1) without rebuilding stroke geometry.
    pub fn with_color(&self, color: u32) -> Self {
        let mut next = self.clone();
        next.color = color & 0x00FF_FFFF;
        next.cached_raster = Arc::new(Mutex::new(CommittedRasterCache::default()));
        next
    }

    /// Creates an independent deep copy of this stroke targeting `page` with a
    /// fresh raster tile cache, preserving points, pressure, tilt, timestamps,
    /// kind, style, lock state, and rotation.
    pub fn with_page_cloned(&self, page: usize) -> Self {
        let mut next = self.clone();
        next.page = page;
        next.cached_raster = Arc::new(Mutex::new(CommittedRasterCache::default()));
        next
    }

    /// Creates a surviving sub-stroke slice preserving all visual attributes (`INK-07`).
    pub fn sliced_with_points(&self, new_points: Vec<StrokePoint>) -> Self {
        self.with_points_and_width(new_points, self.width)
    }

    #[inline]
    pub fn width(&self) -> f32 {
        self.width
    }

    #[inline]
    pub fn color(&self) -> u32 {
        self.color
    }

    #[inline]
    pub fn opacity(&self) -> f32 {
        self.opacity
    }

    #[inline]
    pub fn has_pressure(&self) -> bool {
        self.has_pressure
    }

    #[inline]
    pub fn is_highlighter(&self) -> bool {
        self.kind.is_highlighter()
    }

    #[inline]
    pub fn pressure_curve(&self) -> PressureCurve {
        self.pressure_curve
    }

    #[inline]
    pub fn pressure_strength(&self) -> PressureStrength {
        self.pressure_strength
    }

    #[inline]
    pub fn smoothing(&self) -> SmoothingPreset {
        self.smoothing
    }

    #[inline]
    pub fn points(&self) -> &[StrokePoint] {
        &self.points
    }

    #[inline]
    pub fn bounding_box(&self) -> PageRect {
        self.bbox
    }

    #[inline]
    pub fn outline_cmds(&self) -> &[OutlineCmd] {
        &self.cached_outline
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.points.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }

    /// Tests whether `(x, y)` intersects the swept pen/highlighter footprint,
    /// including single-point dots and rotated strokes.
    pub fn contains(&self, x: f32, y: f32) -> bool {
        if self.points.is_empty() {
            return false;
        }
        let pt = if self.rotation.abs() > 1e-6 {
            rotate_point(Vec2::new(x, y), self.bbox.center(), -self.rotation)
        } else {
            Vec2::new(x, y)
        };
        if !self.bbox.contains(pt.x, pt.y) {
            return false;
        }
        let pressure_enabled = match self.kind {
            StrokeKind::Pen(PenMode::Pressure) => self.has_pressure,
            StrokeKind::Pen(_) => false,
            StrokeKind::Highlighter { .. } => self.has_pressure,
        };
        self.points.iter().enumerate().any(|(i, a)| {
            let b = self.points.get(i + 1).unwrap_or(a);
            let d = Vec2::new(b.x - a.x, b.y - a.y);
            let q = Vec2::new(pt.x - a.x, pt.y - a.y);
            let t = (q.dot(d) / d.dot(d).max(f32::EPSILON)).clamp(0.0, 1.0);
            let pressure = a.pressure + (b.pressure - a.pressure) * t;
            let rad = sample_page_radius(
                self.width,
                pressure,
                self.pressure_curve,
                pressure_enabled,
                self.pressure_strength,
            );
            q.sub(d.scale(t)).len() <= rad
        })
    }

    /// Prepares cached GPUI [`gpui::RenderImage`] tiles for this committed
    /// stroke at `(origin, zoom, scale_factor)` with viewport culling.
    ///
    /// Scrolling reuses 100% of cached tiles without re-rasterization because
    /// the cache is keyed by `(zoom * scale_factor, paint_rgba, rotation)`
    /// rather than `origin`.
    pub fn prepare_committed_render(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        scale_factor: f32,
        dark_paper: bool,
        clip_bounds: Option<Bounds<Pixels>>,
    ) -> PreparedTileDraw {
        if self.render_prims.prims.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
            return PreparedTileDraw::default();
        }
        let paint_color = self.resolve_paint_rgba(dark_paper);
        let Ok(mut cache) = self.cached_raster.lock() else {
            return PreparedTileDraw::default();
        };
        cache.prepare(
            self.bbox,
            self.rotation,
            &self.render_prims,
            paint_color,
            origin,
            zoom,
            scale_factor,
            clip_bounds,
        )
    }

    /// Returns the number of currently cached `RenderImage` tiles on this stroke.
    pub fn cached_raster_tile_count(&self) -> usize {
        self.cached_raster
            .lock()
            .map_or(0, |cache| cache.resident_tile_count())
    }

    /// Returns the precomputed analytical spatial primitives for this stroke.
    #[inline]
    pub(crate) fn render_prims(&self) -> &StrokePrimitives {
        &self.render_prims
    }

    /// Paints this stroke into `window` at `origin + page_point * zoom`.
    ///
    /// Culls off-screen strokes against `window.content_mask()`, reuses cached
    /// `RenderImage` tiles across scroll/pan with zero re-rasterization, and
    /// drops replaced/evicted atlas images immediately via `window.drop_image`.
    pub fn paint(&self, origin: Point<Pixels>, zoom: f32, dark_paper: bool, window: &mut Window) {
        if self.render_prims.prims.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
            return;
        }
        let clip = Some(window.content_mask().bounds);
        let prepared =
            self.prepare_committed_render(origin, zoom, window.scale_factor(), dark_paper, clip);
        for dropped in prepared.dropped_images {
            let _ = window.drop_image(dropped);
        }
        for (bounds, image) in prepared.draw_tiles {
            let _ = window.paint_image(bounds, bounds, Corners::default(), image, 0, false);
        }
    }

    /// Paints a live rotated preview of this stroke around `pivot` by `delta`
    /// radians without mutating committed geometry or churning the raster cache.
    pub fn paint_rotated_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        pivot: Vec2,
        delta: f32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        if self.cached_outline.is_empty()
            || !zoom.is_finite()
            || zoom <= 0.0
            || !pivot.x.is_finite()
            || !pivot.y.is_finite()
            || !delta.is_finite()
        {
            return;
        }
        if delta.abs() <= 1e-6 {
            self.paint(origin, zoom, dark_paper, window);
            return;
        }
        let own_center = self.bbox.center();
        let own_rot = self.rotation;
        if let Some(path) = build_gpui_path_transformed(&self.cached_outline, origin, zoom, |p| {
            let p0 = if own_rot.abs() > 1e-6 {
                rotate_point(p, own_center, own_rot)
            } else {
                p
            };
            rotate_point(p0, pivot, delta)
        }) {
            window.paint_path(path, self.resolve_paint_rgba(dark_paper));
        }
    }

    /// Paints a live affine-transformed preview of this stroke without mutating
    /// committed geometry or churning the raster tile cache.
    ///
    /// Unrotated strokes GPU-scale their existing [`CommittedRasterCache`] tiles
    /// directly in `O(tiles)`; rotated strokes map their cached vector outline.
    #[allow(clippy::too_many_arguments)]
    pub fn paint_transformed(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        dx: f32,
        dy: f32,
        scale_x: f32,
        scale_y: f32,
        origin_x: f32,
        origin_y: f32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        if self.render_prims.prims.is_empty()
            || !zoom.is_finite()
            || zoom <= 0.0
            || !dx.is_finite()
            || !dy.is_finite()
            || !scale_x.is_finite()
            || !scale_y.is_finite()
            || !origin_x.is_finite()
            || !origin_y.is_finite()
            || scale_x.abs() <= 1e-5
            || scale_y.abs() <= 1e-5
        {
            return;
        }
        if dx.abs() <= 1e-6
            && dy.abs() <= 1e-6
            && (scale_x - 1.0).abs() <= 1e-6
            && (scale_y - 1.0).abs() <= 1e-6
        {
            self.paint(origin, zoom, dark_paper, window);
            return;
        }
        if self.rotation.abs() > 1e-6 {
            let map_page = |p: Vec2| {
                Vec2::new(
                    origin_x + (p.x - origin_x) * scale_x + dx,
                    origin_y + (p.y - origin_y) * scale_y + dy,
                )
            };
            let c1 = map_page(Vec2::new(self.bbox.x, self.bbox.y));
            let c2 = map_page(Vec2::new(
                self.bbox.x + self.bbox.width,
                self.bbox.y + self.bbox.height,
            ));
            let new_center = PageRect::from_minmax(
                c1.x.min(c2.x),
                c1.y.min(c2.y),
                c1.x.max(c2.x),
                c1.y.max(c2.y),
            )
            .center();
            if let Some(path) =
                build_gpui_path_transformed(&self.cached_outline, origin, zoom, |p| {
                    rotate_point(map_page(p), new_center, self.rotation)
                })
            {
                window.paint_path(path, self.resolve_paint_rgba(dark_paper));
            }
            return;
        }

        let ox = f32::from(origin.x);
        let oy = f32::from(origin.y);
        let anchor_sx = ox + origin_x * zoom;
        let anchor_sy = oy + origin_y * zoom;
        let shift_sx = dx * zoom;
        let shift_sy = dy * zoom;

        let mask = window.content_mask().bounds;
        let unmap_x = |sx: f32| anchor_sx + (sx - shift_sx - anchor_sx) / scale_x;
        let unmap_y = |sy: f32| anchor_sy + (sy - shift_sy - anchor_sy) / scale_y;
        let ux0 = unmap_x(f32::from(mask.left()));
        let ux1 = unmap_x(f32::from(mask.right()));
        let uy0 = unmap_y(f32::from(mask.top()));
        let uy1 = unmap_y(f32::from(mask.bottom()));
        let inv_clip = Bounds::new(
            point(px(ux0.min(ux1)), px(uy0.min(uy1))),
            size(px((ux1 - ux0).abs()), px((uy1 - uy0).abs())),
        );

        let prepared = self.prepare_committed_render(
            origin,
            zoom,
            window.scale_factor(),
            dark_paper,
            Some(inv_clip),
        );
        for dropped in prepared.dropped_images {
            let _ = window.drop_image(dropped);
        }
        let map_x = |sx: f32| anchor_sx + (sx - anchor_sx) * scale_x + shift_sx;
        let map_y = |sy: f32| anchor_sy + (sy - anchor_sy) * scale_y + shift_sy;
        for (tile_bounds, image) in prepared.draw_tiles {
            let x0 = map_x(f32::from(tile_bounds.left()));
            let x1 = map_x(f32::from(tile_bounds.right()));
            let y0 = map_y(f32::from(tile_bounds.top()));
            let y1 = map_y(f32::from(tile_bounds.bottom()));
            let w = (x1 - x0).abs();
            let h = (y1 - y0).abs();
            if w > 0.0
                && h > 0.0
                && x0.is_finite()
                && y0.is_finite()
                && w.is_finite()
                && h.is_finite()
            {
                let dest = Bounds::new(point(px(x0.min(x1)), px(y0.min(y1))), size(px(w), px(h)));
                let _ = window.paint_image(dest, dest, Corners::default(), image, 0, false);
            }
        }
    }

    /// Paints a live recolored preview of this stroke without mutating
    /// committed geometry or churning the raster tile cache.
    pub fn paint_color_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        preview_color: u32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        self.paint_style_preview(
            origin,
            zoom,
            preview_color,
            self.opacity,
            None,
            dark_paper,
            window,
        );
    }

    /// Paints a live styled preview (color, opacity, and optional prebuilt
    /// outline for width drags) without mutating committed history or churning
    /// the raster tile cache.
    #[allow(clippy::too_many_arguments)]
    pub fn paint_style_preview(
        &self,
        origin: Point<Pixels>,
        zoom: f32,
        preview_color: u32,
        preview_opacity: f32,
        preview_outline: Option<&[OutlineCmd]>,
        dark_paper: bool,
        window: &mut Window,
    ) {
        let outline = preview_outline.unwrap_or(&self.cached_outline);
        if outline.is_empty() || !zoom.is_finite() || zoom <= 0.0 {
            return;
        }
        let own_center = self.bbox.center();
        let own_rot = self.rotation;
        let paint_color =
            self.resolve_paint_rgba_with_style(preview_color, preview_opacity, dark_paper);
        let path = if own_rot.abs() > 1e-6 {
            build_gpui_path_transformed(outline, origin, zoom, |p| {
                rotate_point(p, own_center, own_rot)
            })
        } else {
            build_gpui_path(outline, origin, zoom)
        };
        if let Some(path) = path {
            window.paint_path(path, paint_color);
        }
    }

    pub fn resolve_paint_rgba_with_style(
        &self,
        color: u32,
        opacity: f32,
        dark_paper: bool,
    ) -> Rgba {
        let rgb = color & 0x00FF_FFFF;
        let eff_opacity = if opacity.is_finite() {
            opacity.clamp(0.01, 1.0)
        } else {
            self.opacity
        };
        match self.kind {
            StrokeKind::Pen(_) => color_with_opacity(rgb, eff_opacity),
            StrokeKind::Highlighter { blend_mode, .. } => {
                resolve_gpui_highlighter_rgba(rgb, eff_opacity, dark_paper, blend_mode)
            }
        }
    }

    pub fn resolve_paint_rgba_with_color(&self, color: u32, dark_paper: bool) -> Rgba {
        self.resolve_paint_rgba_with_style(color, self.opacity, dark_paper)
    }

    pub fn resolve_paint_rgba(&self, dark_paper: bool) -> Rgba {
        self.resolve_paint_rgba_with_color(self.color, dark_paper)
    }
}

#[inline]
pub fn color_with_opacity(color_rgb: u32, opacity: f32) -> Rgba {
    let mut c = if color_rgb <= 0x00FF_FFFF {
        gpui::rgb(color_rgb)
    } else {
        gpui::rgba(color_rgb)
    };
    c.a = (c.a * opacity.clamp(0.01, 1.0)).clamp(0.0, 1.0);
    c
}

/// Live draw-and-hold snapped shape state while pointer remains held down.
#[derive(Clone, Debug)]
pub struct HoldShapeState {
    pub shape: FittedShape,
    pub handle: HoldAdjustHandle,
    pub guides: ShapeAdjustmentGuides,
    pub fire_tip: Vec2,
    pub drag_engaged: bool,
}

#[derive(Debug, Default)]
struct LiveSurfaceSlot(Arc<Mutex<LiveTiledSurface>>);

impl Clone for LiveSurfaceSlot {
    fn clone(&self) -> Self {
        Self(Arc::new(Mutex::new(LiveTiledSurface::new())))
    }
}

#[derive(Clone, Debug)]
enum LiveGeometry {
    Pen(IncrementalPenBuilder),
    Highlighter(Box<IncrementalHighlighterBuilder>),
}

#[derive(Clone, Debug)]
struct ActiveStroke {
    page: usize,
    kind: StrokeKind,
    width: f32,
    color: u32,
    opacity: f32,
    pressure_curve: PressureCurve,
    pressure_strength: PressureStrength,
    smoothing: SmoothingPreset,
    /// Whether tool settings permit variable pressure on this stroke
    /// (`PenMode::Pressure` or `InkSettings::highlighter_pressure_enabled`).
    allow_pressure: bool,
    /// Whether this stroke actively varies width with stylus or velocity-simulated pressure.
    pressure_enabled: bool,
    /// True once a real hardware stylus pressure packet was observed.
    using_hardware_stylus: bool,
    had_positive_pressure: bool,
    tail_ended: bool,
    mouse_pressure_sim: bool,
    velocity_sim: VelocityPressureSimulator,
    filter: OneEuroStrokeFilter,
    points: Vec<StrokePoint>,
    live_geom: LiveGeometry,
    live_surface: LiveSurfaceSlot,
    /// Draw-and-hold state (pen only).
    hold_enabled: bool,
    hold_anchor: Vec2,
    hold_generation: u64,
    hold_state: Option<HoldShapeState>,
}

impl ActiveStroke {
    fn is_visible(&self) -> bool {
        if self.points.is_empty() {
            return false;
        }
        if self.using_hardware_stylus && !self.had_positive_pressure {
            return false;
        }
        true
    }
}

/// Output when finishing a live stroke (`Ink::finish_detailed`).
#[derive(Clone, Debug)]
pub enum FinishedInk {
    /// Normal freehand pen or highlighter stroke.
    Stroke(Stroke),
    /// Draw-and-hold snapped shape together with the original freehand stroke
    /// so two-step undo restores raw ink first, then removes it (`INK-05`).
    SnappedShape {
        raw_stroke: Stroke,
        shape: ShapeStroke,
    },
}

/// Stateful freehand ink & highlighter session managing one live stroke at a time.
///
/// Enforces causal One-Euro smoothing, O(1) incremental capsule accumulation,
/// mouse velocity simulation, tilt recording, zero-pressure / post-liftoff tail
/// cutoff (`INK-03`), draw-and-hold shape recognition (`INK-05`), and clean
/// lost-capture cancellation.
#[derive(Clone, Debug, Default)]
pub struct Ink {
    active: Option<ActiveStroke>,
    hold_counter: u64,
}

impl Ink {
    /// Starts a new freehand Pen stroke with full Phase 3 [`InkSettings`].
    ///
    /// Returns an optional hold-timer generation token when `settings.hold_to_shape`
    /// is enabled so the caller can schedule a `HOLD_DELAY_MS` timer.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_pen(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        screen_x: f32,
        screen_y: f32,
        zoom: f32,
        time_ms: f64,
        settings: &InkSettings,
        pressure: Option<f32>,
        tilt: Option<(f32, f32)>,
    ) -> Option<u64> {
        if !x.is_finite()
            || !y.is_finite()
            || !settings.pen_width.is_finite()
            || settings.pen_width <= 0.0
        {
            self.active = None;
            return None;
        }

        let mode = settings.pen_mode;
        let pressure_enabled = mode == PenMode::Pressure;
        let (using_hw, had_pos, initial_p) = classify_initial_pressure(
            pressure,
            pressure_enabled,
            settings.mouse_pressure_simulation,
        );

        let mut velocity_sim = VelocityPressureSimulator::default();
        velocity_sim.reset(screen_x, screen_y, time_ms);

        let mut filter = OneEuroStrokeFilter::new(settings.smoothing);
        let first = filter.filter(x, y, initial_p, time_ms, zoom, tilt);

        let points = vec![first];
        let mut pen_builder = IncrementalPenBuilder::new(
            if pressure_enabled && (using_hw || settings.mouse_pressure_simulation) {
                PenMode::Pressure
            } else if mode == PenMode::Calligraphy {
                PenMode::Calligraphy
            } else {
                PenMode::Basic
            },
            settings.pen_width,
            settings.pressure_curve,
            settings.pressure_strength,
        );
        pen_builder.append_up_to(&points);

        self.hold_counter = self.hold_counter.wrapping_add(1);
        let hold_gen = self.hold_counter;
        let hold_enabled = settings.hold_to_shape;

        self.active = Some(ActiveStroke {
            page,
            kind: StrokeKind::Pen(mode),
            width: settings.pen_width,
            color: settings.pen_color & 0x00FF_FFFF,
            opacity: settings.pen_opacity.clamp(0.05, 1.0),
            pressure_curve: settings.pressure_curve,
            pressure_strength: settings.pressure_strength,
            smoothing: settings.smoothing,
            allow_pressure: pressure_enabled,
            pressure_enabled: pressure_enabled && (using_hw || settings.mouse_pressure_simulation),
            using_hardware_stylus: using_hw,
            had_positive_pressure: had_pos,
            tail_ended: false,
            mouse_pressure_sim: settings.mouse_pressure_simulation,
            velocity_sim,
            filter,
            points,
            live_geom: LiveGeometry::Pen(pen_builder),
            live_surface: LiveSurfaceSlot::default(),
            hold_enabled,
            hold_anchor: Vec2::new(x, y),
            hold_generation: hold_gen,
            hold_state: None,
        });

        hold_enabled.then_some(hold_gen)
    }

    /// Starts a new Highlighter stroke with full Phase 3 [`InkSettings`].
    #[allow(clippy::too_many_arguments)]
    pub fn begin_highlighter(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        screen_x: f32,
        screen_y: f32,
        zoom: f32,
        time_ms: f64,
        settings: &InkSettings,
        pressure: Option<f32>,
        tilt: Option<(f32, f32)>,
    ) {
        if !x.is_finite()
            || !y.is_finite()
            || !settings.highlighter_width.is_finite()
            || settings.highlighter_width <= 0.0
        {
            self.active = None;
            return;
        }

        let allow_pressure = settings.highlighter_pressure_enabled;
        let (using_hw, had_pos, initial_p) =
            classify_initial_pressure(pressure, allow_pressure, settings.mouse_pressure_simulation);
        let active_pressure = allow_pressure && (using_hw || settings.mouse_pressure_simulation);

        let mut velocity_sim = VelocityPressureSimulator::default();
        velocity_sim.reset(screen_x, screen_y, time_ms);

        let mut filter = OneEuroStrokeFilter::new(settings.smoothing);
        let first = filter.filter(x, y, initial_p, time_ms, zoom, tilt);
        let points = vec![first];

        let mut hl_builder = IncrementalHighlighterBuilder::new(
            settings.highlighter_tip,
            settings.highlighter_width,
            settings.pressure_curve,
            active_pressure,
            settings.pressure_strength,
        );
        hl_builder.append_up_to(&points);

        self.active = Some(ActiveStroke {
            page,
            kind: StrokeKind::Highlighter {
                tip: settings.highlighter_tip,
                blend_mode: settings.highlighter_blend_mode,
                straight_line: settings.highlighter_straight_line,
            },
            width: settings.highlighter_width,
            color: settings.highlighter_color & 0x00FF_FFFF,
            opacity: settings.highlighter_opacity.clamp(0.10, 0.90),
            pressure_curve: settings.pressure_curve,
            pressure_strength: settings.pressure_strength,
            smoothing: settings.smoothing,
            allow_pressure,
            pressure_enabled: active_pressure,
            using_hardware_stylus: using_hw,
            had_positive_pressure: had_pos,
            tail_ended: false,
            mouse_pressure_sim: settings.mouse_pressure_simulation,
            velocity_sim,
            filter,
            points,
            live_geom: LiveGeometry::Highlighter(Box::new(hl_builder)),
            live_surface: LiveSurfaceSlot::default(),
            hold_enabled: false,
            hold_anchor: Vec2::new(x, y),
            hold_generation: 0,
            hold_state: None,
        });
    }

    /// Backwards-compatible simple pen starter (used by existing Phase 1/2 tests).
    pub fn begin(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        width: f32,
        color: u32,
        pressure: Option<f32>,
    ) {
        let settings = InkSettings {
            pen_width: width,
            pen_color: color,
            smoothing: SmoothingPreset::None,
            mouse_pressure_simulation: false,
            hold_to_shape: false,
            pen_mode: if pressure.is_some() {
                PenMode::Pressure
            } else {
                PenMode::Basic
            },
            ..Default::default()
        };
        let _ = self.begin_pen(page, x, y, x, y, 1.0, 0.0, &settings, pressure, None);
    }

    /// Extends the active stroke with full Phase 3 context (zoom, shift lock,
    /// monotonic time, tilt, and reference geometry for hold-shape adjustment).
    ///
    /// Returns `Some(new_hold_gen)` if the draw-and-hold timer should be reset
    /// because the pen moved beyond the stationary hold radius.
    #[allow(clippy::too_many_arguments)]
    pub fn extend_detailed(
        &mut self,
        x: f32,
        y: f32,
        screen_x: f32,
        screen_y: f32,
        zoom: f32,
        time_ms: f64,
        shift_key: bool,
        pressure: Option<f32>,
        tilt: Option<(f32, f32)>,
        ref_edges: &[ReferenceEdge],
        ref_verts: &[Vec2],
    ) -> Option<u64> {
        let active = self.active.as_mut()?;
        if active.tail_ended || !x.is_finite() || !y.is_finite() {
            return None;
        }

        // Exact contact-end zero-pressure / post-liftoff tail guard (`INK-03`).
        let sample_p = match pressure {
            Some(raw) => {
                let p = normalize_pressure(raw)?;
                if p <= ZERO_PRESSURE_EPSILON {
                    if active.had_positive_pressure {
                        active.tail_ended = true;
                    }
                    return None;
                }
                let effective_p = p.max(STYLUS_MIN_POSITIVE_PRESSURE);
                let was_unpressured = !active.had_positive_pressure;
                let switched_to_hw = !active.using_hardware_stylus;
                active.using_hardware_stylus = true;
                active.had_positive_pressure = true;
                // Respect explicit tool setting (`PenMode::Pressure` or
                // `InkSettings::highlighter_pressure_enabled`): never override
                // an explicitly disabled pressure setting on physical stylus input.
                if active.allow_pressure {
                    active.pressure_enabled = true;
                }
                if was_unpressured || switched_to_hw {
                    for pt in &mut active.points {
                        pt.pressure = effective_p;
                    }
                    active.filter.set_pressure(effective_p);
                    if active.allow_pressure {
                        match active.live_geom {
                            LiveGeometry::Pen(ref mut builder) => {
                                if matches!(active.kind, StrokeKind::Pen(PenMode::Pressure)) {
                                    builder.set_mode(PenMode::Pressure);
                                }
                                builder.rebuild(&active.points);
                            }
                            LiveGeometry::Highlighter(ref mut builder) => {
                                builder.set_pressure_enabled(true);
                                builder.rebuild(&active.points);
                            }
                        }
                    }
                }
                effective_p
            }
            None => {
                if active.using_hardware_stylus && active.had_positive_pressure {
                    // Stylus contact already lifted; reject trailing hover move.
                    active.tail_ended = true;
                    return None;
                }
                if active.using_hardware_stylus {
                    return None;
                }
                if active.pressure_enabled && active.mouse_pressure_sim {
                    active.velocity_sim.sample(screen_x, screen_y, time_ms)
                } else {
                    FALLBACK_PRESSURE
                }
            }
        };

        // If draw-and-hold already snapped, continue adjusting the shape live!
        if let Some(ref mut hold) = active.hold_state {
            let eff_zoom = zoom.max(0.25);
            let deadzone = 3.5 / eff_zoom;
            let cur_pt = Vec2::new(x, y);
            if !hold.drag_engaged && cur_pt.dist(hold.fire_tip) <= deadzone {
                return None;
            }
            hold.drag_engaged = true;
            let adj = adjust_fitted_shape_with_guides(
                &hold.shape,
                &hold.handle,
                cur_pt,
                HoldAdjustOptions {
                    keep_aspect: shift_key,
                    snap_angle_15: shift_key,
                    gentle_axis_snap: !shift_key,
                    reference_edges: ref_edges,
                    reference_vertices: ref_verts,
                    zoom: eff_zoom,
                },
            );
            hold.shape = adj.shape;
            hold.guides = adj.guides;
            return None;
        }

        let eff_zoom = zoom.max(0.25);

        // Straight-line Highlighter mode (or Shift held during Highlighter drag).
        if let StrokeKind::Highlighter { straight_line, .. } = active.kind
            && (straight_line || shift_key)
        {
            let p0 = active.points[0];
            let filtered = active
                .filter
                .filter(x, y, sample_p, time_ms, eff_zoom, tilt);
            let dx = (x - p0.x).abs();
            let dy = (y - p0.y).abs();
            let p1 = if dx >= dy {
                StrokePoint {
                    x,
                    y: p0.y,
                    pressure: filtered.pressure,
                    tilt_x: filtered.tilt_x,
                    tilt_y: filtered.tilt_y,
                    time_ms: filtered.time_ms,
                }
            } else {
                StrokePoint {
                    x: p0.x,
                    y,
                    pressure: filtered.pressure,
                    tilt_x: filtered.tilt_x,
                    tilt_y: filtered.tilt_y,
                    time_ms: filtered.time_ms,
                }
            };
            active.points.truncate(1);
            active.points.push(p1);
            if let LiveGeometry::Highlighter(ref mut builder) = active.live_geom {
                builder.rebuild(&active.points);
            }
            return None;
        }

        // Minimum knot spacing matching smoothing preset & highlighter behavior.
        let min_dist = match active.kind {
            StrokeKind::Pen(_) => {
                let target_px = active.smoothing.target_screen_spacing();
                (target_px / eff_zoom).clamp(0.18, target_px)
            }
            StrokeKind::Highlighter { .. } => 0.85 / eff_zoom.max(1.0),
        };

        if let Some(last) = active.points.last() {
            let dist = (x - last.x).hypot(y - last.y);
            if dist < min_dist {
                return None;
            }
        }

        let filtered = active
            .filter
            .filter(x, y, sample_p, time_ms, eff_zoom, tilt);
        active.points.push(filtered);
        match active.live_geom {
            LiveGeometry::Pen(ref mut builder) => builder.append_up_to(&active.points),
            LiveGeometry::Highlighter(ref mut builder) => builder.append_up_to(&active.points),
        }

        // Reset draw-and-hold timer whenever pen moves outside stationary radius.
        if active.hold_enabled {
            let hold_radius_page = HOLD_RADIUS_PX / eff_zoom;
            let raw_pt = Vec2::new(x, y);
            if raw_pt.dist(active.hold_anchor) > hold_radius_page {
                active.hold_anchor = raw_pt;
                self.hold_counter = self.hold_counter.wrapping_add(1);
                active.hold_generation = self.hold_counter;
                return Some(active.hold_generation);
            }
        }

        None
    }

    /// Backwards-compatible simple extend (used by existing Phase 1/2 tests).
    pub fn extend(&mut self, x: f32, y: f32, pressure: Option<f32>) {
        let next_t = self
            .active
            .as_ref()
            .and_then(|a| a.points.last())
            .map_or(8.0, |p| p.time_ms + 8.0);
        let _ = self.extend_detailed(x, y, x, y, 1.0, next_t, false, pressure, None, &[], &[]);
    }

    /// Attempts draw-and-hold shape recognition if `generation` matches the
    /// active pen stroke's current stationary hold window (`INK-05`).
    ///
    /// Returns `true` when the live stroke snapped into a geometric shape.
    pub fn try_fire_hold(
        &mut self,
        generation: u64,
        zoom: f32,
        ref_edges: &[ReferenceEdge],
        ref_verts: &[Vec2],
    ) -> bool {
        let Some(active) = self.active.as_mut() else {
            return false;
        };
        if !active.hold_enabled
            || active.hold_state.is_some()
            || active.hold_generation != generation
            || !matches!(active.kind, StrokeKind::Pen(_))
            || !active.is_visible()
            || active.points.len() < FIT_MIN_POINTS + 2
        {
            return false;
        }
        let raw_pts: Vec<Vec2> = active.points.iter().map(|p| Vec2::new(p.x, p.y)).collect();
        let bbox = PageRect::from_points(&active.points, 0.0);
        let min_size_page = HOLD_MIN_SIZE_PX / zoom.max(0.25);
        if bbox.width.hypot(bbox.height) < min_size_page {
            return false;
        }
        let Some(fit) = fit_stroke(&raw_pts) else {
            return false;
        };
        let tip = *raw_pts.last().unwrap();
        let handle = resolve_hold_adjust_handle(&fit, tip);
        let (final_shape, final_handle, guides) =
            evaluate_initial_hold_fit_and_guides(fit, handle, ref_edges, ref_verts, zoom);

        active.hold_state = Some(HoldShapeState {
            shape: final_shape,
            handle: final_handle,
            guides,
            fire_tip: tip,
            drag_engaged: false,
        });
        true
    }

    /// Commits and returns the finished stroke or draw-and-hold snapped shape,
    /// clearing live state. Calling again without a new stroke returns `None`.
    pub fn finish_detailed(&mut self) -> Option<FinishedInk> {
        let active = self.active.take()?;
        if !active.is_visible() {
            return None;
        }

        let (outline, prims, geom_gen) = match active.live_geom {
            LiveGeometry::Pen(builder) => {
                let g = builder.generation();
                let (o, p) = builder.finalize_with_prims();
                (o, p, g)
            }
            LiveGeometry::Highlighter(builder) => {
                let g = builder.generation();
                let (o, p) = builder.finalize_with_prims();
                (o, p, g)
            }
        };

        // Transfer warm tiled raster images directly to the committed Stroke so
        // lifting the pen incurs zero first-frame re-rasterization and 0 px shift.
        let warm_cache = if active.hold_state.is_some() {
            None
        } else {
            active.live_surface.0.lock().ok().and_then(|mut guard| {
                std::mem::take(&mut *guard).into_committed_cache(&prims, geom_gen)
            })
        };

        let raw_stroke = Stroke::from_parts_with_geometry(
            active.page,
            active.kind,
            active.width,
            active.color,
            active.opacity,
            active.pressure_enabled,
            active.pressure_curve,
            active.pressure_strength,
            active.smoothing,
            active.points,
            outline,
            prims,
            warm_cache,
        );

        if let Some(hold) = active.hold_state {
            let shape = ShapeStroke {
                page: active.page,
                shape: hold.shape,
                color: active.color,
                width: active.width,
                opacity: active.opacity,
                style: ShapeStyle::default(),
                locked: false,
                rotation: 0.0,
            };
            Some(FinishedInk::SnappedShape { raw_stroke, shape })
        } else {
            Some(FinishedInk::Stroke(raw_stroke))
        }
    }

    /// Commits and returns a plain [`Stroke`] (discarding any hold snap wrapper).
    pub fn finish(&mut self) -> Option<Stroke> {
        match self.finish_detailed()? {
            FinishedInk::Stroke(s) | FinishedInk::SnappedShape { raw_stroke: s, .. } => Some(s),
        }
    }

    /// Cancels the active stroke cleanly (lost capture, focus loss, `Esc`, overlay dismiss).
    pub fn cancel(&mut self) {
        self.active = None;
    }

    /// Returns `true` while a stroke session is active (even before ramping).
    #[inline]
    pub fn is_active(&self) -> bool {
        self.active.is_some()
    }

    /// Returns the page index of the active stroke, if any.
    #[inline]
    pub fn active_page(&self) -> Option<usize> {
        self.active.as_ref().map(|a| a.page)
    }

    /// Returns `true` if the active stroke is a visible highlighter stroke on `page`.
    #[inline]
    pub fn is_live_highlighter_on(&self, page: usize) -> bool {
        self.active
            .as_ref()
            .is_some_and(|a| a.page == page && a.kind.is_highlighter() && a.is_visible())
    }

    /// Returns `true` if the active stroke is a visible pen/hold stroke on `page`.
    #[inline]
    pub fn is_live_pen_on(&self, page: usize) -> bool {
        self.active
            .as_ref()
            .is_some_and(|a| a.page == page && !a.kind.is_highlighter() && a.is_visible())
    }

    /// Returns `true` if a visible live stroke exists (used by callers and tests).
    #[inline]
    pub fn has_live(&self) -> bool {
        self.active.as_ref().is_some_and(ActiveStroke::is_visible)
    }

    /// Returns `true` when draw-and-hold has snapped the active stroke.
    #[inline]
    pub fn is_hold_snapped(&self) -> bool {
        self.active.as_ref().is_some_and(|a| a.hold_state.is_some())
    }

    /// Returns the current live hold-shape preview, if snapped.
    pub fn live_hold_shape(&self) -> Option<&HoldShapeState> {
        self.active.as_ref()?.hold_state.as_ref()
    }

    /// Returns mutable access to the active live hold-shape state, if snapped.
    pub fn live_hold_shape_mut(&mut self) -> Option<&mut HoldShapeState> {
        self.active.as_mut()?.hold_state.as_mut()
    }

    /// Incrementally updates and prepares GPUI [`gpui::RenderImage`] tiles for
    /// the active live pen or highlighter stroke on `page`.
    ///
    /// Exercises the exact production live rasterization pipeline (incremental
    /// settled stamping, provisional nib compositing, dirty-tile upload, and
    /// viewport culling) so both runtime painting and headless benchmarks test
    /// the same code path.
    pub fn prepare_live_render(
        &self,
        page: usize,
        origin: Point<Pixels>,
        zoom: f32,
        scale_factor: f32,
        dark_paper: bool,
        clip_bounds: Option<Bounds<Pixels>>,
    ) -> Option<PreparedTileDraw> {
        let active = self.active.as_ref()?;
        if active.page != page || !active.is_visible() {
            return None;
        }
        let color = match active.kind {
            StrokeKind::Pen(_) => color_with_opacity(active.color, active.opacity),
            StrokeKind::Highlighter { blend_mode, .. } => {
                resolve_gpui_highlighter_rgba(active.color, active.opacity, dark_paper, blend_mode)
            }
        };
        let mut surface = active.live_surface.0.lock().ok()?;
        let prepared = match active.live_geom {
            LiveGeometry::Pen(ref builder) => {
                let prov_one = builder.provisional_prim();
                let prov_slice: &[RenderPrim] = match prov_one {
                    Some(ref p) => std::slice::from_ref(p),
                    None => &[],
                };
                surface.sync(
                    builder.settled_prims(),
                    prov_slice,
                    builder.generation(),
                    color,
                    origin,
                    zoom,
                    scale_factor,
                    clip_bounds,
                )
            }
            LiveGeometry::Highlighter(ref builder) => surface.sync(
                builder.settled_prims(),
                builder.provisional_prims(),
                builder.generation(),
                color,
                origin,
                zoom,
                scale_factor,
                clip_bounds,
            ),
        };
        Some(prepared)
    }

    /// Paints the live highlighter stroke on `page` (dedicated highlighter layer).
    pub fn paint_live_highlighter(
        &self,
        page: usize,
        origin: Point<Pixels>,
        zoom: f32,
        dark_paper: bool,
        window: &mut Window,
    ) {
        let Some(active) = self.active.as_ref() else {
            return;
        };
        if active.page != page || !active.is_visible() || !active.kind.is_highlighter() {
            return;
        }
        let clip = Some(window.content_mask().bounds);
        if let Some(prepared) =
            self.prepare_live_render(page, origin, zoom, window.scale_factor(), dark_paper, clip)
        {
            for dropped in prepared.dropped_images {
                let _ = window.drop_image(dropped);
            }
            for (bounds, image) in prepared.draw_tiles {
                let _ = window.paint_image(bounds, bounds, Corners::default(), image, 0, false);
            }
        }
    }

    /// Paints the live pen stroke (or draw-and-hold fitted shape + guides) on `page`.
    pub fn paint_live_pen(
        &self,
        page: usize,
        origin: Point<Pixels>,
        zoom: f32,
        window: &mut Window,
    ) {
        self.paint_live_pen_filtered(page, origin, zoom, window, |g| g.clone());
    }

    /// Paints the live pen stroke (or draw-and-hold fitted shape + filtered guides) on `page`.
    pub fn paint_live_pen_filtered(
        &self,
        page: usize,
        origin: Point<Pixels>,
        zoom: f32,
        window: &mut Window,
        filter_guides: impl FnOnce(&ShapeAdjustmentGuides) -> ShapeAdjustmentGuides,
    ) {
        let Some(active) = self.active.as_ref() else {
            return;
        };
        if active.page != page || !active.is_visible() || active.kind.is_highlighter() {
            return;
        }
        if let Some(hold) = &active.hold_state {
            paint_fitted_shape(
                &hold.shape,
                active.color,
                active.width,
                active.opacity,
                origin,
                zoom,
                window,
            );
            let filtered = filter_guides(&hold.guides);
            paint_shape_guides(&filtered, origin, zoom, window);
            return;
        }
        let clip = Some(window.content_mask().bounds);
        if let Some(prepared) =
            self.prepare_live_render(page, origin, zoom, window.scale_factor(), false, clip)
        {
            for dropped in prepared.dropped_images {
                let _ = window.drop_image(dropped);
            }
            for (bounds, image) in prepared.draw_tiles {
                let _ = window.paint_image(bounds, bounds, Corners::default(), image, 0, false);
            }
        }
    }
}

fn classify_initial_pressure(
    pressure: Option<f32>,
    pressure_enabled: bool,
    mouse_sim: bool,
) -> (bool, bool, f32) {
    match pressure {
        Some(raw) => match normalize_pressure(raw) {
            Some(p) if p > ZERO_PRESSURE_EPSILON => {
                (true, true, p.max(STYLUS_MIN_POSITIVE_PRESSURE))
            }
            Some(_) => (true, false, 0.0),
            None => (false, false, FALLBACK_PRESSURE),
        },
        None => {
            let p = if pressure_enabled && mouse_sim {
                0.5
            } else {
                FALLBACK_PRESSURE
            };
            (false, false, p)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mouse_fallback_stroke_lifecycle_commits_once() {
        let mut ink = Ink::default();
        assert!(!ink.has_live());
        assert!(ink.finish().is_none());

        ink.begin(2, 10.0, 20.0, 3.0, 0x1E293B, None);
        assert!(ink.has_live());
        assert_eq!(ink.active_page(), Some(2));

        ink.extend(15.0, 25.0, None);
        ink.extend(25.0, 35.0, None);

        let stroke = ink.finish().expect("mouse stroke should commit");
        assert_eq!(stroke.page, 2);
        assert_eq!(stroke.len(), 3);
        assert!(!stroke.has_pressure());
        assert!(!ink.has_live());
        assert!(ink.finish().is_none());
    }

    #[test]
    fn stylus_pressure_normalization_and_zero_tail_prevention() {
        let mut ink = Ink::default();
        ink.begin(0, 0.0, 0.0, 4.0, 0x000000, Some(1.4));
        ink.extend(10.0, 0.0, Some(0.6));
        ink.extend(20.0, 0.0, Some(0.3));

        // Zero-pressure lift-off tail MUST be rejected and freeze the tail.
        ink.extend(30.0, 0.0, Some(0.0));
        ink.extend(40.0, 0.0, Some(0.0));
        ink.extend(50.0, 0.0, Some(0.2));

        let stroke = ink.finish().expect("stylus stroke should commit");
        assert!(stroke.has_pressure());
        assert_eq!(stroke.len(), 3);
        assert!((stroke.points()[0].pressure - 1.0).abs() < 1e-6);
        assert!(stroke.points().iter().all(|p| p.pressure > 0.0));
        assert!((stroke.points().last().unwrap().x - 20.0).abs() < 1e-6);
    }

    #[test]
    fn post_liftoff_none_pressure_tail_is_blocked_for_stylus_strokes() {
        let mut ink = Ink::default();
        ink.begin(1, 5.0, 5.0, 3.0, 0xE53935, Some(0.4));
        ink.extend(15.0, 5.0, Some(0.7));
        ink.extend(35.0, 5.0, None);

        let stroke = ink.finish().expect("stylus stroke should commit");
        assert_eq!(stroke.len(), 2);
        assert!((stroke.points()[1].x - 15.0).abs() < 1e-6);
    }

    #[test]
    fn initial_zero_pressure_ramps_cleanly_or_discards_if_never_pressed() {
        let mut phantom = Ink::default();
        phantom.begin(0, 10.0, 10.0, 2.0, 0x000000, Some(0.0));
        assert!(!phantom.has_live());
        phantom.extend(15.0, 15.0, Some(0.0));
        assert!(!phantom.has_live());
        assert!(phantom.finish().is_none());

        let mut ramp = Ink::default();
        ramp.begin(0, 10.0, 10.0, 2.0, 0x000000, Some(0.0));
        ramp.extend(20.0, 10.0, Some(0.4));
        ramp.extend(30.0, 10.0, Some(0.8));
        assert!(ramp.has_live());

        let stroke = ramp.finish().expect("ramped stroke should commit");
        assert_eq!(stroke.len(), 3);
        assert!((stroke.points()[0].pressure - 0.4).abs() < 1e-6);
        assert!(stroke.points()[2].pressure > 0.4);
    }

    #[test]
    fn cancel_on_lost_capture_clears_live_and_prevents_commit() {
        let mut ink = Ink::default();
        ink.begin(0, 1.0, 2.0, 2.5, 0x2563EB, Some(0.5));
        ink.extend(10.0, 12.0, Some(0.7));
        assert!(ink.has_live());

        ink.cancel();
        assert!(!ink.has_live());
        ink.extend(20.0, 22.0, Some(0.8));
        assert!(!ink.has_live());
        assert!(ink.finish().is_none());
    }

    #[test]
    fn draw_and_hold_snaps_and_adjusts_live_before_commit() {
        let mut ink = Ink::default();
        let settings = InkSettings::default();
        let mut hold_gen = ink
            .begin_pen(0, 20.0, 50.0, 20.0, 50.0, 1.0, 10.0, &settings, None, None)
            .expect("hold timer token");
        for i in 1..=16 {
            let x = 20.0 + i as f32 * 8.0;
            let y = 50.0 + (i as f32 * 0.15);
            if let Some(next_gen) = ink.extend_detailed(
                x,
                y,
                x,
                y,
                1.0,
                10.0 + i as f64 * 12.0,
                false,
                None,
                None,
                &[],
                &[],
            ) {
                hold_gen = next_gen;
            }
        }
        assert!(ink.try_fire_hold(hold_gen, 1.0, &[], &[]));
        assert!(ink.is_hold_snapped());

        // Dragging further adjusts the snapped line endpoint live.
        let _ = ink.extend_detailed(
            220.0,
            52.0,
            220.0,
            52.0,
            1.0,
            600.0,
            false,
            None,
            None,
            &[],
            &[],
        );
        match ink.finish_detailed() {
            Some(FinishedInk::SnappedShape { raw_stroke, shape }) => {
                assert!(raw_stroke.len() >= 10);
                match shape.shape {
                    FittedShape::Line { p0, p1 } => {
                        assert!((p1.x - 220.0).abs() < 3.0);
                        assert!((p1.y - p0.y).abs() < 1e-2);
                    }
                    other => panic!("expected snapped Line, got {other:?}"),
                }
            }
            other => panic!("expected SnappedShape, got {other:?}"),
        }
    }

    #[test]
    fn highlighter_shift_locks_straight_horizontal_or_vertical_line() {
        let mut ink = Ink::default();
        let settings = InkSettings::default();
        ink.begin_highlighter(0, 30.0, 80.0, 30.0, 80.0, 1.0, 10.0, &settings, None, None);
        let _ = ink.extend_detailed(
            180.0,
            92.0,
            180.0,
            92.0,
            1.0,
            30.0,
            true,
            None,
            None,
            &[],
            &[],
        );
        let stroke = ink.finish().expect("highlighter stroke");
        assert!(stroke.is_highlighter());
        assert_eq!(stroke.len(), 2);
        assert!((stroke.points()[0].y - stroke.points()[1].y).abs() < 1e-5);
        assert!((stroke.points()[1].x - 180.0).abs() < 1e-5);
    }
}
