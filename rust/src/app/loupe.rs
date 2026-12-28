//! Circular 2.5x handle-drag magnifier loupe (`renderHandleLoupe` in `pointer-handler.ts`).
//!
//! Composites ONLY the tiny circular lens patch (`~92x92` logical px, capped at
//! `<= 184x184` device px) directly from existing cached PDF tiles and spatially
//! culled annotations (including live resize/vertex/endpoint previews), avoiding
//! full-page copies, PDF re-renders, and hot-loop buffer allocations.

use std::f32::consts::{PI, TAU};
use std::sync::{Arc, Mutex};

use gpui::prelude::*;
use gpui::{
    App, Bounds, BoxShadow, Corners, Div, Entity, LineCap, LineJoin, PathBuilder, PathStyle,
    RenderImage, Rgba, StrokeOptions, Window, canvas, div, point, px, rgb, rgba, size,
};
use image::{Frame, RgbaImage};

use super::Editor;
use super::objects::ObjectSelection;
use crate::document::{
    BoxTransform, Edit, HandleLoupePlacement, compute_handle_loupe_placement, rotated_world_aabb,
    transform_shape_stroke,
};
use crate::ink::raster::stamp_prim_coverage;
use crate::ink::{
    FittedShape, PageRect, RenderPrim, ShapeStroke, Stroke, Vec2, color_with_opacity, rotate_point,
};
use crate::ui;
use crate::viewer::Tile;

/// Maximum device-pixel scale used for the loupe lens buffer (`92 * 2 = 184 px`,
/// `<= 135 KB` RGBA) so HiDPI displays stay razor-sharp while remaining tiny.
const MAX_LOUPE_SCALE_FACTOR: f32 = 2.0;
/// Number of polyline segments used to rasterize an ellipse stroke inside the loupe.
const ELLIPSE_SEGMENTS: usize = 48;

/// Reusable scratch buffers and last uploaded GPU image for the circular loupe.
///
/// Reuses the coverage scratchpad across drag frames and immediately reclaims
/// replaced GPU atlas entries via `window.drop_image` / `cx.drop_image`.
#[derive(Default)]
pub(super) struct LoupeSurface {
    coverage: Vec<u8>,
    cached_image: Option<Arc<RenderImage>>,
    last_key: Option<LoupeCacheKey>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LoupeCacheKey {
    page: usize,
    dim: u32,
    target_x_q: i32,
    target_y_q: i32,
    zoom_q: i32,
    sf_q: i32,
    paper_bgra: [u8; 4],
    dark_paper: bool,
    history_rev: u64,
    tile_sig: u64,
    preview_sig: u64,
    highlight_sig: u64,
    text_sig: u64,
}

impl LoupeSurface {
    pub fn drop_cached_in_app(&mut self, cx: &mut App) {
        self.last_key = None;
        if let Some(img) = self.cached_image.take() {
            cx.drop_image(img, None);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_image(
        &mut self,
        input: &LoupeCompositeInput<'_>,
        history_rev: u64,
        window: &mut Window,
    ) -> Option<Arc<RenderImage>> {
        let (dim, _, _) = loupe_buffer_metrics(input.placement, input.zoom, input.scale_factor)?;
        let key = LoupeCacheKey {
            page: input.page,
            dim,
            target_x_q: (input.target_pt.x * 16.0).round() as i32,
            target_y_q: (input.target_pt.y * 16.0).round() as i32,
            zoom_q: (input.zoom * 1024.0).round() as i32,
            sf_q: (input.scale_factor.clamp(1.0, MAX_LOUPE_SCALE_FACTOR) * 64.0).round() as i32,
            paper_bgra: input.paper_color,
            dark_paper: input.dark_paper,
            history_rev,
            tile_sig: compute_tiles_signature(input.tiles),
            preview_sig: compute_preview_signature(
                input.selected,
                input.active_vertex_preview,
                input.active_resize,
            ),
            highlight_sig: compute_highlights_signature(input.highlights),
            text_sig: compute_text_images_signature(input.text_images),
        };
        if self.last_key.as_ref() == Some(&key)
            && let Some(img) = self.cached_image.as_ref()
        {
            return Some(img.clone());
        }

        let (dim, pixels) = composite_loupe_bgra_with_scratch(input, &mut self.coverage)?;
        let rgba_img = RgbaImage::from_raw(dim, dim, pixels)?;
        let next_img = Arc::new(RenderImage::new([Frame::new(rgba_img)]));
        if let Some(old_img) = self.cached_image.replace(next_img.clone()) {
            let _ = window.drop_image(old_img);
        }
        self.last_key = Some(key);
        Some(next_img)
    }
}

/// Shared handle to [`LoupeSurface`] owned by [`super::Editor`].
#[derive(Clone, Default)]
pub(super) struct SharedLoupeSurface(Arc<Mutex<LoupeSurface>>);

impl SharedLoupeSurface {
    pub fn drop_cached_in_app(&self, cx: &mut App) {
        if let Ok(mut guard) = self.0.lock() {
            guard.drop_cached_in_app(cx);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_image(
        &self,
        input: &LoupeCompositeInput<'_>,
        history_rev: u64,
        window: &mut Window,
    ) -> Option<Arc<RenderImage>> {
        self.0
            .lock()
            .ok()?
            .prepare_image(input, history_rev, window)
    }
}

/// Borrowed inputs required to composite the circular 2.5x loupe patch.
pub(super) struct LoupeCompositeInput<'a> {
    pub page: usize,
    pub page_size: (f32, f32),
    pub target_pt: Vec2,
    pub placement: HandleLoupePlacement,
    pub zoom: f32,
    pub scale_factor: f32,
    pub paper_color: [u8; 4],
    pub dark_paper: bool,
    pub tiles: &'a [(Tile, Arc<RenderImage>)],
    pub highlights: &'a [(PageRect, u32)],
    pub edits: &'a [Edit],
    pub selected: &'a ObjectSelection,
    pub active_vertex_preview: Option<&'a Edit>,
    pub active_resize: Option<BoxTransform>,
    pub text_images: &'a [(u64, Arc<RenderImage>)],
}

#[inline]
fn loupe_buffer_metrics(
    placement: HandleLoupePlacement,
    zoom: f32,
    scale_factor: f32,
) -> Option<(u32, f32, f32)> {
    if !zoom.is_finite()
        || zoom <= 0.0
        || !placement.radius_page.is_finite()
        || placement.radius_page <= 0.0
        || !placement.magnification.is_finite()
        || placement.magnification <= 0.0
    {
        return None;
    }
    let sf = if scale_factor.is_finite() {
        scale_factor.clamp(1.0, MAX_LOUPE_SCALE_FACTOR)
    } else {
        1.0
    };
    let radius_px = (placement.radius_page * zoom).max(12.0);
    let r_dp = (radius_px * sf).round().max(16.0);
    let dim = (r_dp * 2.0).ceil().clamp(32.0, 256.0) as u32;
    let mag_px_per_pt = zoom * placement.magnification * sf;
    if !mag_px_per_pt.is_finite() || mag_px_per_pt <= 0.0 {
        return None;
    }
    Some((dim, r_dp, mag_px_per_pt))
}

/// Composites ONLY the circular `dim × dim` BGRA8 magnified patch centered on
/// `input.target_pt` from existing cached PDF tiles and spatially culled annotations.
#[cfg(test)]
pub(super) fn composite_loupe_bgra(input: &LoupeCompositeInput<'_>) -> Option<(u32, Vec<u8>)> {
    let mut scratch = Vec::new();
    composite_loupe_bgra_with_scratch(input, &mut scratch)
}

fn composite_loupe_bgra_with_scratch(
    input: &LoupeCompositeInput<'_>,
    coverage: &mut Vec<u8>,
) -> Option<(u32, Vec<u8>)> {
    let (dim, r_dp, mag_px_per_pt) =
        loupe_buffer_metrics(input.placement, input.zoom, input.scale_factor)?;
    if !input.target_pt.x.is_finite() || !input.target_pt.y.is_finite() {
        return None;
    }
    let dim_usize = dim as usize;
    let pixel_count = dim_usize * dim_usize;
    let half = dim as f32 * 0.5;
    let inv_mag = 1.0 / mag_px_per_pt;

    // Layer 0: opaque backing disc (matching main's `#14171f` / `#ffffff`)
    // + page paper color inside `[0..page_w, 0..page_h]`.
    let outer_bg: [u8; 4] = if input.dark_paper {
        [0x1f, 0x17, 0x14, 255]
    } else {
        [0xff, 0xff, 0xff, 255]
    };
    let paper_bg: [u8; 4] = [
        input.paper_color[0],
        input.paper_color[1],
        input.paper_color[2],
        255,
    ];
    let mut pixels = vec![0u8; pixel_count * 4];
    for px_chunk in pixels.as_chunks_mut::<4>().0 {
        *px_chunk = outer_bg;
    }

    let (page_w, page_h) = input.page_size;
    if page_w > 0.0 && page_h > 0.0 && paper_bg != outer_bg {
        fill_page_rect_opaque(
            &mut pixels,
            dim,
            half,
            input.target_pt,
            mag_px_per_pt,
            PageRect {
                x: 0.0,
                y: 0.0,
                width: page_w,
                height: page_h,
            },
            paper_bg,
        );
    }

    let view_half = input.placement.radius_page / input.placement.magnification + 2.0;
    let cull_box = PageRect {
        x: input.target_pt.x - view_half,
        y: input.target_pt.y - view_half,
        width: view_half * 2.0,
        height: view_half * 2.0,
    };

    // Layer 1: composite ONLY the intersecting patch of existing cached PDF tiles.
    let r_bound_sq = (r_dp + 1.5) * (r_dp + 1.5);
    for (tile, image) in input.tiles {
        if tile.page != input.page || tile.scale == 0 || tile.w == 0 || tile.h == 0 {
            continue;
        }
        let inv_tile_scale = 1024.0 / tile.scale as f32;
        let tx0 = tile.x as f32 * inv_tile_scale;
        let ty0 = tile.y as f32 * inv_tile_scale;
        let tw = tile.w as f32 * inv_tile_scale;
        let th = tile.h as f32 * inv_tile_scale;
        let tile_rect = PageRect {
            x: tx0,
            y: ty0,
            width: tw,
            height: th,
        };
        if !tile_rect.intersects(cull_box) {
            continue;
        }
        let Some(src) = image.as_bytes(0) else {
            continue;
        };
        let src_w = tile.w as usize;
        let src_h = tile.h as usize;
        if src.len() < src_w.saturating_mul(src_h).saturating_mul(4) {
            continue;
        }

        let px0 = tx0.max(0.0);
        let py0 = ty0.max(0.0);
        let px1 = (tx0 + tw).min(page_w.max(0.0));
        let py1 = (ty0 + th).min(page_h.max(0.0));
        if px1 <= px0 || py1 <= py0 {
            continue;
        }

        let lx0 = ((half + (px0 - input.target_pt.x) * mag_px_per_pt).floor() as i32)
            .clamp(0, dim as i32) as u32;
        let ly0 = ((half + (py0 - input.target_pt.y) * mag_px_per_pt).floor() as i32)
            .clamp(0, dim as i32) as u32;
        let lx1 = ((half + (px1 - input.target_pt.x) * mag_px_per_pt).ceil() as i32)
            .clamp(0, dim as i32) as u32;
        let ly1 = ((half + (py1 - input.target_pt.y) * mag_px_per_pt).ceil() as i32)
            .clamp(0, dim as i32) as u32;

        let tile_px_per_pt = tile.scale as f32 / 1024.0;
        let tile_ox = tile.x as f32;
        let tile_oy = tile.y as f32;

        for ly in ly0..ly1 {
            let dy = ly as f32 + 0.5 - half;
            let dy_sq = dy * dy;
            if dy_sq > r_bound_sq {
                continue;
            }
            let pg_y = input.target_pt.y + dy * inv_mag;
            let v = pg_y * tile_px_per_pt - tile_oy - 0.5;
            let row_off = (ly as usize) * dim_usize;
            for lx in lx0..lx1 {
                let dx = lx as f32 + 0.5 - half;
                if dx * dx + dy_sq > r_bound_sq {
                    continue;
                }
                let pg_x = input.target_pt.x + dx * inv_mag;
                let u = pg_x * tile_px_per_pt - tile_ox - 0.5;
                let sample = sample_bgra_bilinear(src, src_w, src_h, u, v);
                let dst = (row_off + lx as usize) * 4;
                pixels[dst] = sample[0];
                pixels[dst + 1] = sample[1];
                pixels[dst + 2] = sample[2];
                pixels[dst + 3] = 255;
            }
        }
    }

    // Layer 2: search & PDF text-selection highlights intersecting the loupe.
    for &(hrect, rgba_hex) in input.highlights {
        if !hrect.intersects(cull_box) {
            continue;
        }
        let r = ((rgba_hex >> 24) & 0xff) as u8;
        let g = ((rgba_hex >> 16) & 0xff) as u8;
        let b = ((rgba_hex >> 8) & 0xff) as u8;
        let a = (rgba_hex & 0xff) as u8;
        if a > 0 {
            blend_page_rect(
                &mut pixels,
                dim,
                half,
                input.target_pt,
                mag_px_per_pt,
                hrect,
                [b, g, r, a],
            );
        }
    }

    if coverage.len() != pixel_count {
        coverage.resize(pixel_count, 0);
    }
    let shift = Vec2::new(
        half * inv_mag - input.target_pt.x,
        half * inv_mag - input.target_pt.y,
    );
    let is_selected = |idx: usize| input.selected.contains_index(idx);

    // Layer 3: dedicated Highlighter layer (beneath pen strokes & shapes).
    for (index, edit) in input.edits.iter().enumerate() {
        if let Edit::Ink(stroke) = edit
            && stroke.page == input.page
            && stroke.is_highlighter()
        {
            let resize_t = if is_selected(index) {
                input.active_resize
            } else {
                None
            };
            composite_stroke_in_loupe(
                &mut pixels,
                coverage,
                dim,
                cull_box,
                shift,
                mag_px_per_pt,
                stroke,
                resize_t,
                input.dark_paper,
            );
        }
    }

    // Layer 4: Pen & Shape layer (including live vertex/endpoint/resize previews).
    for (index, edit) in input.edits.iter().enumerate() {
        match edit {
            Edit::Ink(stroke) if stroke.page == input.page && !stroke.is_highlighter() => {
                let resize_t = if is_selected(index) {
                    input.active_resize
                } else {
                    None
                };
                composite_stroke_in_loupe(
                    &mut pixels,
                    coverage,
                    dim,
                    cull_box,
                    shift,
                    mag_px_per_pt,
                    stroke,
                    resize_t,
                    input.dark_paper,
                );
            }
            Edit::Shape(shape) if shape.page == input.page => {
                if is_selected(index) {
                    if let Some(Edit::Shape(preview_shape)) = input.active_vertex_preview {
                        composite_shape_in_loupe(
                            &mut pixels,
                            coverage,
                            dim,
                            cull_box,
                            shift,
                            mag_px_per_pt,
                            preview_shape,
                        );
                    } else if let Some(t) = input.active_resize {
                        let resized = transform_shape_stroke(shape, t);
                        composite_shape_in_loupe(
                            &mut pixels,
                            coverage,
                            dim,
                            cull_box,
                            shift,
                            mag_px_per_pt,
                            &resized,
                        );
                    } else {
                        composite_shape_in_loupe(
                            &mut pixels,
                            coverage,
                            dim,
                            cull_box,
                            shift,
                            mag_px_per_pt,
                            shape,
                        );
                    }
                } else {
                    composite_shape_in_loupe(
                        &mut pixels,
                        coverage,
                        dim,
                        cull_box,
                        shift,
                        mag_px_per_pt,
                        shape,
                    );
                }
            }
            _ => {}
        }
    }

    // Layer 5: Text boxes intersecting the loupe.
    for edit in input.edits {
        if let Edit::Text { id, page, x, y, .. } = *edit
            && page == input.page
        {
            let rect = PageRect {
                x,
                y,
                width: 320.0,
                height: 38.0,
            };
            if !rect.intersects(cull_box) {
                continue;
            }
            // Box backing + border matching Editor::page text rendering.
            blend_page_rect(
                &mut pixels,
                dim,
                half,
                input.target_pt,
                mag_px_per_pt,
                rect,
                [0xff, 0xff, 0xff, 0xeb],
            );
            let border_pt = 2.0;
            let border_col = [0x55, 0x41, 0x33, 0xff]; // #334155 in BGRA
            for edge in [
                PageRect {
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: border_pt,
                },
                PageRect {
                    x: rect.x,
                    y: rect.y + rect.height - border_pt,
                    width: rect.width,
                    height: border_pt,
                },
                PageRect {
                    x: rect.x,
                    y: rect.y,
                    width: border_pt,
                    height: rect.height,
                },
                PageRect {
                    x: rect.x + rect.width - border_pt,
                    y: rect.y,
                    width: border_pt,
                    height: rect.height,
                },
            ] {
                blend_page_rect(
                    &mut pixels,
                    dim,
                    half,
                    input.target_pt,
                    mag_px_per_pt,
                    edge,
                    border_col,
                );
            }
            if let Some((_, img)) = input.text_images.iter().find(|(tid, _)| *tid == id) {
                blit_text_image_in_loupe(
                    &mut pixels,
                    dim,
                    half,
                    input.target_pt,
                    mag_px_per_pt,
                    rect,
                    img,
                );
            }
        }
    }

    // Layer 6: true anti-aliased circular alpha mask at `r_dp`.
    for ly in 0..dim {
        let dy = ly as f32 + 0.5 - half;
        let row_off = (ly as usize) * dim_usize;
        for lx in 0..dim {
            let dx = lx as f32 + 0.5 - half;
            let dist = dx.hypot(dy);
            let idx = (row_off + lx as usize) * 4;
            if dist >= r_dp + 0.5 {
                pixels[idx] = 0;
                pixels[idx + 1] = 0;
                pixels[idx + 2] = 0;
                pixels[idx + 3] = 0;
            } else if dist > r_dp - 0.5 {
                let alpha = ((r_dp + 0.5 - dist).clamp(0.0, 1.0) * 255.0).round() as u8;
                pixels[idx + 3] = alpha;
            }
        }
    }

    Some((dim, pixels))
}

#[allow(clippy::too_many_arguments)]
fn composite_stroke_in_loupe(
    pixels: &mut [u8],
    coverage: &mut [u8],
    dim: u32,
    cull_box: PageRect,
    shift: Vec2,
    mag_px_per_pt: f32,
    stroke: &Stroke,
    resize_t: Option<BoxTransform>,
    dark_paper: bool,
) {
    let base_bbox = stroke.bounding_box();
    let effective_bbox = match resize_t {
        Some(t) => t.map_rect(base_bbox),
        None => base_bbox,
    };
    if !rotated_world_aabb(effective_bbox, stroke.rotation).intersects(cull_box) {
        return;
    }

    let prims = stroke.render_prims();
    if prims.prims.is_empty() {
        return;
    }

    coverage.fill(0);
    let mut touched = false;
    let rot = if stroke.rotation.is_finite() {
        stroke.rotation
    } else {
        0.0
    };
    let has_rot = rot.abs() > 1e-6;
    let rot_center = effective_bbox.center();
    let dim_i32 = dim as i32;

    if let Some(t) = resize_t {
        let mean_s = t.mean_scale();
        for &prim in &prims.prims {
            let mut mapped = map_prim_box_transform(prim, t, mean_s);
            if has_rot {
                mapped = rotate_prim(mapped, rot_center, rot);
            }
            if !mapped.bbox().intersects(cull_box) {
                continue;
            }
            let shifted = shift_prim(mapped, shift);
            if stamp_prim_coverage(coverage, dim_i32, dim_i32, 0, 0, shifted, mag_px_per_pt) {
                touched = true;
            }
        }
    } else {
        for chunk in &prims.chunks {
            if !has_rot && !chunk.bbox.intersects(cull_box) {
                continue;
            }
            let start = chunk.start as usize;
            let end = (chunk.end as usize).min(prims.prims.len());
            for &prim in &prims.prims[start..end] {
                let world = if has_rot {
                    rotate_prim(prim, rot_center, rot)
                } else {
                    prim
                };
                if !world.bbox().intersects(cull_box) {
                    continue;
                }
                let shifted = shift_prim(world, shift);
                if stamp_prim_coverage(coverage, dim_i32, dim_i32, 0, 0, shifted, mag_px_per_pt) {
                    touched = true;
                }
            }
        }
    }

    if touched {
        let col = pack_gpui_bgra(stroke.resolve_paint_rgba(dark_paper));
        blend_coverage_onto_pixels(pixels, coverage, col);
    }
}

#[allow(clippy::too_many_arguments)]
fn composite_shape_in_loupe(
    pixels: &mut [u8],
    coverage: &mut [u8],
    dim: u32,
    cull_box: PageRect,
    shift: Vec2,
    mag_px_per_pt: f32,
    shape: &ShapeStroke,
) {
    let bbox = shape.bounding_box();
    if !rotated_world_aabb(bbox, shape.rotation).intersects(cull_box) {
        return;
    }

    coverage.fill(0);
    let mut touched = false;
    let dim_i32 = dim as i32;
    let rot = if shape.rotation.is_finite() {
        shape.rotation
    } else {
        0.0
    };
    let has_rot = rot.abs() > 1e-6;
    let center = bbox.center();
    let map_world = |p: Vec2| {
        if has_rot {
            rotate_point(p, center, rot)
        } else {
            p
        }
    };
    let radius = (shape.width * 0.5).max(0.45 / mag_px_per_pt.max(0.25));

    let mut stamp_seg = |a: Vec2, b: Vec2| {
        let wa = map_world(a);
        let wb = map_world(b);
        let prim = RenderPrim::Capsule {
            x0: wa.x,
            y0: wa.y,
            r0: radius,
            x1: wb.x,
            y1: wb.y,
            r1: radius,
        };
        if !prim.bbox().intersects(cull_box) {
            return;
        }
        let shifted = shift_prim(prim, shift);
        if stamp_prim_coverage(coverage, dim_i32, dim_i32, 0, 0, shifted, mag_px_per_pt) {
            touched = true;
        }
    };

    match &shape.shape {
        FittedShape::Line { p0, p1 } => {
            stamp_seg(*p0, *p1);
        }
        FittedShape::Arrow { p0, p1 } => {
            stamp_seg(*p0, *p1);
            let d = p1.sub(*p0);
            let len = d.len();
            if len > 1e-3 {
                let head_len = (shape.width * 4.5).clamp(10.0, (len * 0.45).max(10.0));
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
                stamp_seg(left, *p1);
                stamp_seg(*p1, right);
            }
        }
        FittedShape::Rectangle { box_rect: b } => {
            let c = [
                Vec2::new(b.x, b.y),
                Vec2::new(b.x + b.width, b.y),
                Vec2::new(b.x + b.width, b.y + b.height),
                Vec2::new(b.x, b.y + b.height),
            ];
            for i in 0..4 {
                stamp_seg(c[i], c[(i + 1) % 4]);
            }
        }
        FittedShape::Polygon { points } if points.len() >= 2 => {
            for w in points.windows(2) {
                stamp_seg(w[0], w[1]);
            }
            if points.len() >= 3 {
                stamp_seg(points[points.len() - 1], points[0]);
            }
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            let mut prev = Vec2::new(cx + rx, *cy);
            for step in 1..=ELLIPSE_SEGMENTS {
                let ang = step as f32 * TAU / ELLIPSE_SEGMENTS as f32;
                let next = Vec2::new(cx + rx * ang.cos(), cy + ry * ang.sin());
                stamp_seg(prev, next);
                prev = next;
            }
        }
        FittedShape::Polygon { .. } => {}
    }

    if touched {
        let col = pack_gpui_bgra(color_with_opacity(shape.color, shape.opacity));
        blend_coverage_onto_pixels(pixels, coverage, col);
    }
}

#[inline]
fn shift_prim(prim: RenderPrim, shift: Vec2) -> RenderPrim {
    match prim {
        RenderPrim::Circle { cx, cy, r } => RenderPrim::Circle {
            cx: cx + shift.x,
            cy: cy + shift.y,
            r,
        },
        RenderPrim::Capsule {
            x0,
            y0,
            r0,
            x1,
            y1,
            r1,
        } => RenderPrim::Capsule {
            x0: x0 + shift.x,
            y0: y0 + shift.y,
            r0,
            x1: x1 + shift.x,
            y1: y1 + shift.y,
            r1,
        },
        RenderPrim::ConvexPoly { mut pts, len } => {
            let n = (len as usize).min(8);
            for pt in &mut pts[..n] {
                pt.x += shift.x;
                pt.y += shift.y;
            }
            RenderPrim::ConvexPoly { pts, len }
        }
    }
}

#[inline]
fn rotate_prim(prim: RenderPrim, center: Vec2, angle: f32) -> RenderPrim {
    match prim {
        RenderPrim::Circle { cx, cy, r } => {
            let p = rotate_point(Vec2::new(cx, cy), center, angle);
            RenderPrim::Circle {
                cx: p.x,
                cy: p.y,
                r,
            }
        }
        RenderPrim::Capsule {
            x0,
            y0,
            r0,
            x1,
            y1,
            r1,
        } => {
            let a = rotate_point(Vec2::new(x0, y0), center, angle);
            let b = rotate_point(Vec2::new(x1, y1), center, angle);
            RenderPrim::Capsule {
                x0: a.x,
                y0: a.y,
                r0,
                x1: b.x,
                y1: b.y,
                r1,
            }
        }
        RenderPrim::ConvexPoly { mut pts, len } => {
            let n = (len as usize).min(8);
            for pt in &mut pts[..n] {
                *pt = rotate_point(*pt, center, angle);
            }
            RenderPrim::ConvexPoly { pts, len }
        }
    }
}

#[inline]
fn map_prim_box_transform(prim: RenderPrim, t: BoxTransform, mean_scale: f32) -> RenderPrim {
    match prim {
        RenderPrim::Circle { cx, cy, r } => {
            let p = t.map_point(Vec2::new(cx, cy));
            RenderPrim::Circle {
                cx: p.x,
                cy: p.y,
                r: (r * mean_scale).max(0.25),
            }
        }
        RenderPrim::Capsule {
            x0,
            y0,
            r0,
            x1,
            y1,
            r1,
        } => {
            let a = t.map_point(Vec2::new(x0, y0));
            let b = t.map_point(Vec2::new(x1, y1));
            RenderPrim::Capsule {
                x0: a.x,
                y0: a.y,
                r0: (r0 * mean_scale).max(0.25),
                x1: b.x,
                y1: b.y,
                r1: (r1 * mean_scale).max(0.25),
            }
        }
        RenderPrim::ConvexPoly { mut pts, len } => {
            let n = (len as usize).min(8);
            for pt in &mut pts[..n] {
                *pt = t.map_point(*pt);
            }
            RenderPrim::ConvexPoly { pts, len }
        }
    }
}

#[inline]
fn pack_gpui_bgra(c: Rgba) -> [u8; 4] {
    let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    [to_u8(c.b), to_u8(c.g), to_u8(c.r), to_u8(c.a)]
}

#[inline]
fn blend_coverage_onto_pixels(pixels: &mut [u8], coverage: &[u8], bgra: [u8; 4]) {
    let [sb, sg, sr, sa_max] = bgra;
    if sa_max == 0 {
        return;
    }
    let sb = sb as u32;
    let sg = sg as u32;
    let sr = sr as u32;
    let sa_max = sa_max as u32;
    for (i, &cov) in coverage.iter().enumerate() {
        if cov == 0 {
            continue;
        }
        let sa = (cov as u32 * sa_max + 127) / 255;
        if sa == 0 {
            continue;
        }
        let dst = i * 4;
        if sa >= 255 {
            pixels[dst] = sb as u8;
            pixels[dst + 1] = sg as u8;
            pixels[dst + 2] = sr as u8;
        } else {
            let inv = 255 - sa;
            pixels[dst] = ((sb * sa + pixels[dst] as u32 * inv + 127) / 255) as u8;
            pixels[dst + 1] = ((sg * sa + pixels[dst + 1] as u32 * inv + 127) / 255) as u8;
            pixels[dst + 2] = ((sr * sa + pixels[dst + 2] as u32 * inv + 127) / 255) as u8;
        }
    }
}

#[inline]
fn fill_page_rect_opaque(
    pixels: &mut [u8],
    dim: u32,
    half: f32,
    target_pt: Vec2,
    mag_px_per_pt: f32,
    rect: PageRect,
    bgra: [u8; 4],
) {
    let x0 = ((half + (rect.x - target_pt.x) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let y0 = ((half + (rect.y - target_pt.y) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let x1 = ((half + (rect.x + rect.width - target_pt.x) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let y1 = ((half + (rect.y + rect.height - target_pt.y) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let dim_u = dim as usize;
    for ly in y0..y1 {
        let row = (ly as usize) * dim_u;
        for lx in x0..x1 {
            let dst = (row + lx as usize) * 4;
            pixels[dst..dst + 4].copy_from_slice(&bgra);
        }
    }
}

#[inline]
fn blend_page_rect(
    pixels: &mut [u8],
    dim: u32,
    half: f32,
    target_pt: Vec2,
    mag_px_per_pt: f32,
    rect: PageRect,
    bgra: [u8; 4],
) {
    let [sb, sg, sr, sa] = bgra;
    if sa == 0 {
        return;
    }
    let x0 = ((half + (rect.x - target_pt.x) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let y0 = ((half + (rect.y - target_pt.y) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let x1 = ((half + (rect.x + rect.width - target_pt.x) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let y1 = ((half + (rect.y + rect.height - target_pt.y) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let dim_u = dim as usize;
    let sa_u = sa as u32;
    let inv = 255 - sa_u;
    for ly in y0..y1 {
        let row = (ly as usize) * dim_u;
        for lx in x0..x1 {
            let dst = (row + lx as usize) * 4;
            if sa == 255 {
                pixels[dst] = sb;
                pixels[dst + 1] = sg;
                pixels[dst + 2] = sr;
            } else {
                pixels[dst] = ((sb as u32 * sa_u + pixels[dst] as u32 * inv + 127) / 255) as u8;
                pixels[dst + 1] =
                    ((sg as u32 * sa_u + pixels[dst + 1] as u32 * inv + 127) / 255) as u8;
                pixels[dst + 2] =
                    ((sr as u32 * sa_u + pixels[dst + 2] as u32 * inv + 127) / 255) as u8;
            }
        }
    }
}

fn blit_text_image_in_loupe(
    pixels: &mut [u8],
    dim: u32,
    half: f32,
    target_pt: Vec2,
    mag_px_per_pt: f32,
    rect: PageRect,
    image: &Arc<RenderImage>,
) {
    let Some(src) = image.as_bytes(0) else {
        return;
    };
    let img_sz = image.size(0);
    let src_w = img_sz.width.0.max(0) as usize;
    let src_h = img_sz.height.0.max(0) as usize;
    if src_w == 0 || src_h == 0 || src.len() < src_w.saturating_mul(src_h).saturating_mul(4) {
        return;
    }
    let inner = PageRect {
        x: rect.x + 8.0,
        y: rect.y + 5.0,
        width: (rect.width - 16.0).max(1.0),
        height: (rect.height - 10.0).max(1.0),
    };
    let x0 = ((half + (inner.x - target_pt.x) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let y0 = ((half + (inner.y - target_pt.y) * mag_px_per_pt).floor() as i32).clamp(0, dim as i32)
        as u32;
    let x1 = ((half + (inner.x + inner.width - target_pt.x) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let y1 = ((half + (inner.y + inner.height - target_pt.y) * mag_px_per_pt).ceil() as i32)
        .clamp(0, dim as i32) as u32;
    let dim_u = dim as usize;
    let inv_mag = 1.0 / mag_px_per_pt;

    for ly in y0..y1 {
        let pg_y = target_pt.y + (ly as f32 + 0.5 - half) * inv_mag;
        let v = ((pg_y - inner.y) / inner.height) * src_h as f32 - 0.5;
        let row = (ly as usize) * dim_u;
        for lx in x0..x1 {
            let pg_x = target_pt.x + (lx as f32 + 0.5 - half) * inv_mag;
            let u = ((pg_x - inner.x) / inner.width) * src_w as f32 - 0.5;
            let sample = sample_bgra_bilinear(src, src_w, src_h, u, v);
            let sa = sample[3] as u32;
            if sa == 0 {
                continue;
            }
            let dst = (row + lx as usize) * 4;
            let inv = 255 - sa;
            pixels[dst] = ((sample[0] as u32 * sa + pixels[dst] as u32 * inv + 127) / 255) as u8;
            pixels[dst + 1] =
                ((sample[1] as u32 * sa + pixels[dst + 1] as u32 * inv + 127) / 255) as u8;
            pixels[dst + 2] =
                ((sample[2] as u32 * sa + pixels[dst + 2] as u32 * inv + 127) / 255) as u8;
        }
    }
}

#[inline]
fn sample_bgra_bilinear(src: &[u8], w: usize, h: usize, u: f32, v: f32) -> [u8; 4] {
    let max_x = (w - 1) as f32;
    let max_y = (h - 1) as f32;
    let cu = u.clamp(0.0, max_x);
    let cv = v.clamp(0.0, max_y);
    let x0 = cu.floor() as usize;
    let y0 = cv.floor() as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = cu - x0 as f32;
    let fy = cv - y0 as f32;
    let wx0 = 1.0 - fx;
    let wy0 = 1.0 - fy;

    let i00 = (y0 * w + x0) * 4;
    let i10 = (y0 * w + x1) * 4;
    let i01 = (y1 * w + x0) * 4;
    let i11 = (y1 * w + x1) * 4;

    let w00 = wx0 * wy0;
    let w10 = fx * wy0;
    let w01 = wx0 * fy;
    let w11 = fx * fy;

    let mut out = [0u8; 4];
    for ch in 0..4 {
        let val = src[i00 + ch] as f32 * w00
            + src[i10 + ch] as f32 * w10
            + src[i01 + ch] as f32 * w01
            + src[i11 + ch] as f32 * w11;
        out[ch] = val.round().clamp(0.0, 255.0) as u8;
    }
    out
}

fn fnv1a_mix(mut h: u64, val: u64) -> u64 {
    h ^= val;
    h.wrapping_mul(0x0000_0100_0000_01B3)
}

fn compute_tiles_signature(tiles: &[(Tile, Arc<RenderImage>)]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    h = fnv1a_mix(h, tiles.len() as u64);
    for (t, img) in tiles {
        h = fnv1a_mix(h, t.page as u64);
        h = fnv1a_mix(h, t.scale as u64);
        h = fnv1a_mix(h, ((t.x as u64) << 32) | (t.y as u64));
        h = fnv1a_mix(h, ((t.w as u64) << 32) | (t.h as u64));
        h = fnv1a_mix(h, Arc::as_ptr(img) as usize as u64);
    }
    h
}

fn compute_highlights_signature(highlights: &[(PageRect, u32)]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    h = fnv1a_mix(h, highlights.len() as u64);
    for (r, c) in highlights {
        h = fnv1a_mix(h, r.x.to_bits() as u64);
        h = fnv1a_mix(h, r.y.to_bits() as u64);
        h = fnv1a_mix(h, r.width.to_bits() as u64);
        h = fnv1a_mix(h, r.height.to_bits() as u64);
        h = fnv1a_mix(h, *c as u64);
    }
    h
}

fn compute_text_images_signature(text_images: &[(u64, Arc<RenderImage>)]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    h = fnv1a_mix(h, text_images.len() as u64);
    for (id, img) in text_images {
        h = fnv1a_mix(h, *id);
        h = fnv1a_mix(h, Arc::as_ptr(img) as usize as u64);
    }
    h
}

fn compute_preview_signature(
    selected: &ObjectSelection,
    active_vertex_preview: Option<&Edit>,
    active_resize: Option<BoxTransform>,
) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    for &idx in &selected.indices {
        h = fnv1a_mix(h, idx as u64);
    }
    if let Some(t) = active_resize {
        h = fnv1a_mix(h, 1);
        h = fnv1a_mix(h, t.dx.to_bits() as u64);
        h = fnv1a_mix(h, t.dy.to_bits() as u64);
        h = fnv1a_mix(h, t.scale_x.to_bits() as u64);
        h = fnv1a_mix(h, t.scale_y.to_bits() as u64);
        h = fnv1a_mix(h, t.origin_x.to_bits() as u64);
        h = fnv1a_mix(h, t.origin_y.to_bits() as u64);
    }
    if let Some(Edit::Shape(sh)) = active_vertex_preview {
        h = fnv1a_mix(h, 2);
        h = fnv1a_mix(h, sh.rotation.to_bits() as u64);
        h = fnv1a_mix(h, sh.width.to_bits() as u64);
        match &sh.shape {
            FittedShape::Line { p0, p1 } | FittedShape::Arrow { p0, p1 } => {
                h = fnv1a_mix(h, p0.x.to_bits() as u64);
                h = fnv1a_mix(h, p0.y.to_bits() as u64);
                h = fnv1a_mix(h, p1.x.to_bits() as u64);
                h = fnv1a_mix(h, p1.y.to_bits() as u64);
            }
            FittedShape::Rectangle { box_rect: b } => {
                h = fnv1a_mix(h, b.x.to_bits() as u64);
                h = fnv1a_mix(h, b.y.to_bits() as u64);
                h = fnv1a_mix(h, b.width.to_bits() as u64);
                h = fnv1a_mix(h, b.height.to_bits() as u64);
            }
            FittedShape::Ellipse { cx, cy, rx, ry } => {
                h = fnv1a_mix(h, cx.to_bits() as u64);
                h = fnv1a_mix(h, cy.to_bits() as u64);
                h = fnv1a_mix(h, rx.to_bits() as u64);
                h = fnv1a_mix(h, ry.to_bits() as u64);
            }
            FittedShape::Polygon { points } => {
                h = fnv1a_mix(h, points.len() as u64);
                for p in points {
                    h = fnv1a_mix(h, p.x.to_bits() as u64);
                    h = fnv1a_mix(h, p.y.to_bits() as u64);
                }
            }
        }
    }
    h
}

/// Builds the viewport-space GPUI overlay element for the active circular 2.5x
/// magnifier loupe (dashed connector stem, circular drop shadow, circular 2.5x
/// magnified PDF + annotations + live preview, crosshair reticle, coordinate
/// pill, and crisp double-ring bezel).
///
/// Reads `editor.tab.history.edits` directly inside the paint callback to avoid
/// cloning document edits on hot pointer-move frames.
#[allow(clippy::too_many_arguments)]
pub(super) fn render_handle_loupe_overlay(
    editor: Entity<Editor>,
    surface: SharedLoupeSurface,
    page: usize,
    page_origin_vp: (f32, f32),
    page_size: (f32, f32),
    target_pt: Vec2,
    zoom: f32,
    paper_color: [u8; 4],
    dark_paper: bool,
    tiles: Vec<(Tile, Arc<RenderImage>)>,
    selected: ObjectSelection,
    active_vertex_preview: Option<Edit>,
    active_resize: Option<BoxTransform>,
    history_rev: u64,
) -> Div {
    let placement = compute_handle_loupe_placement(target_pt, page_size.0, page_size.1, zoom);
    let radius_px = (placement.radius_page * zoom).max(12.0);
    let loupe_cx_vp = page_origin_vp.0 + placement.loupe_center.x * zoom;
    let loupe_cy_vp = page_origin_vp.1 + placement.loupe_center.y * zoom;
    let coord_label = format!(
        "{}, {}",
        target_pt.x.round() as i32,
        target_pt.y.round() as i32
    );

    let pill_h = 14.0_f32;
    let pill_top = loupe_cy_vp + radius_px - pill_h - 4.0;
    let pill_w = ((coord_label.len() as f32 * 6.0) + 12.0).max(44.0);

    let canvas_el = canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let tx = ox + page_origin_vp.0 + target_pt.x * zoom;
            let ty = oy + page_origin_vp.1 + target_pt.y * zoom;
            let cx_px = ox + loupe_cx_vp;
            let cy_px = oy + loupe_cy_vp;

            // 1. Subtle dashed connector stem from target handle to loupe center.
            paint_dashed_segment(
                tx,
                ty,
                cx_px,
                cy_px,
                1.2,
                2.5,
                2.5,
                rgba(0x4f46e58c),
                window,
            );

            let lens_bounds = Bounds::new(
                point(px(cx_px - radius_px), px(cy_px - radius_px)),
                size(px(radius_px * 2.0), px(radius_px * 2.0)),
            );
            let lens_corners = Corners::all(px(radius_px));

            // 2. GPU circular drop shadow behind the lens disc.
            window.paint_drop_shadows(
                lens_bounds,
                lens_corners,
                &[BoxShadow {
                    color: rgba(0x0f172a52).into(),
                    offset: point(px(0.0), px(4.0)),
                    blur_radius: px(14.0),
                    spread_radius: px(0.0),
                    inset: false,
                }],
            );

            // 3. Circular 2.5x magnified lens image (underlying PDF + annotations + previews).
            let ed = editor.read(cx);
            let view_half = placement.radius_page / placement.magnification + 2.0;
            let cull_box = PageRect {
                x: target_pt.x - view_half,
                y: target_pt.y - view_half,
                width: view_half * 2.0,
                height: view_half * 2.0,
            };

            let mut highlights = Vec::new();
            if let Some(s) = &ed.search {
                let first = s.hits.partition_point(|(p, _)| *p < page);
                for (i, (_, hit)) in s
                    .hits
                    .iter()
                    .enumerate()
                    .skip(first)
                    .take_while(|(_, (p, _))| *p == page)
                {
                    let color = if i == s.current {
                        0xff8020b0
                    } else {
                        0xffe10085
                    };
                    for &(hx, hy, hw, hh) in &hit.rects {
                        let r = PageRect {
                            x: hx,
                            y: hy,
                            width: hw,
                            height: hh,
                        };
                        if r.intersects(cull_box) {
                            highlights.push((r, color));
                        }
                    }
                }
            }
            if let Some(s) = &ed.selection
                && s.page == page
                && let Some(hit) = &s.hit
            {
                for &(hx, hy, hw, hh) in &hit.rects {
                    let r = PageRect {
                        x: hx,
                        y: hy,
                        width: hw,
                        height: hh,
                    };
                    if r.intersects(cull_box) {
                        highlights.push((r, 0x3785fc72));
                    }
                }
            }

            let mut text_images = Vec::new();
            for edit in &ed.tab.history.edits {
                if let Edit::Text {
                    id, page: p, x, y, ..
                } = *edit
                    && p == page
                {
                    let rect = PageRect {
                        x,
                        y,
                        width: 320.0,
                        height: 38.0,
                    };
                    if rect.intersects(cull_box)
                        && let Some(entity) = ed.tab.boxes.get(&id)
                        && let Some(img) = entity.read(cx).cached_raster_image()
                    {
                        text_images.push((id, img));
                    }
                }
            }

            let input = LoupeCompositeInput {
                page,
                page_size,
                target_pt,
                placement,
                zoom,
                scale_factor: window.scale_factor(),
                paper_color,
                dark_paper,
                tiles: &tiles,
                highlights: &highlights,
                edits: &ed.tab.history.edits,
                selected: &selected,
                active_vertex_preview: active_vertex_preview.as_ref(),
                active_resize,
                text_images: &text_images,
            };
            if let Some(lens_img) = surface.prepare_image(&input, history_rev, window) {
                let _ =
                    window.paint_image(lens_bounds, lens_bounds, lens_corners, lens_img, 0, false);
            } else {
                paint_filled_circle(
                    cx_px,
                    cy_px,
                    radius_px,
                    if dark_paper {
                        rgb(0x14171f)
                    } else {
                        rgb(0xffffff)
                    },
                    window,
                );
            }

            // 4. Precision crosshair reticle inside the lens (with unobstructed center gap).
            let gap = 3.5_f32;
            let arm = radius_px * 0.58;
            let cross_col = if dark_paper {
                rgba(0xa5b4fcc7)
            } else {
                rgba(0x4f46e5b8)
            };
            let mut cross = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 1.1,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            cross.move_to(point(px(cx_px - arm), px(cy_px)));
            cross.line_to(point(px(cx_px - gap), px(cy_px)));
            cross.move_to(point(px(cx_px + gap), px(cy_px)));
            cross.line_to(point(px(cx_px + arm), px(cy_px)));
            cross.move_to(point(px(cx_px), px(cy_px - arm)));
            cross.line_to(point(px(cx_px), px(cy_px - gap)));
            cross.move_to(point(px(cx_px), px(cy_px + gap)));
            cross.line_to(point(px(cx_px), px(cy_px + arm)));
            if let Ok(built) = cross.build() {
                window.paint_path(built, cross_col);
            }

            // Center precision target ring.
            paint_stroked_circle(cx_px, cy_px, gap, 1.3, rgb(0x4f46e5), window);

            // 5. Double-ring lens bezel (crisp white inner ring + indigo outer ring).
            paint_stroked_circle(
                cx_px,
                cy_px,
                (radius_px - 1.5).max(1.0),
                2.0,
                rgba(0xfffffff2),
                window,
            );
            paint_stroked_circle(cx_px, cy_px, radius_px, 2.2, rgb(0x4f46e5), window);
        },
    )
    .absolute()
    .inset_0()
    .size_full();

    div()
        .absolute()
        .inset_0()
        .size_full()
        .child(canvas_el)
        .child(
            div()
                .absolute()
                .left(px(loupe_cx_vp - pill_w * 0.5))
                .top(px(pill_top))
                .w(px(pill_w))
                .h(px(pill_h))
                .rounded(px(4.0))
                .bg(rgba(0x0f172ad1))
                .flex()
                .items_center()
                .justify_center()
                .font_family(ui::FONT_MONO)
                .text_size(px(9.5))
                .text_color(rgb(0xffffff))
                .whitespace_nowrap()
                .child(coord_label),
        )
}

#[allow(clippy::too_many_arguments)]
fn paint_dashed_segment(
    ax: f32,
    ay: f32,
    bx: f32,
    by: f32,
    line_width: f32,
    dash_len: f32,
    gap_len: f32,
    color: Rgba,
    window: &mut Window,
) {
    let dx = bx - ax;
    let dy = by - ay;
    let total = dx.hypot(dy);
    if total <= 1e-4 {
        return;
    }
    let ux = dx / total;
    let uy = dy / total;
    let mut path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    let mut dist = 0.0_f32;
    let mut drawing = true;
    while dist < total {
        let step = (if drawing { dash_len } else { gap_len }).min(total - dist);
        if drawing {
            path.move_to(point(px(ax + ux * dist), px(ay + uy * dist)));
            path.line_to(point(
                px(ax + ux * (dist + step)),
                px(ay + uy * (dist + step)),
            ));
        }
        dist += step;
        drawing = !drawing;
    }
    if let Ok(built) = path.build() {
        window.paint_path(built, color);
    }
}

fn trace_circle_path(b: &mut PathBuilder, cx: f32, cy: f32, r: f32) {
    const K: f32 = 0.552_284_8;
    b.move_to(point(px(cx), px(cy - r)));
    b.cubic_bezier_to(
        point(px(cx + r), px(cy)),
        point(px(cx + r * K), px(cy - r)),
        point(px(cx + r), px(cy - r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy + r)),
        point(px(cx + r), px(cy + r * K)),
        point(px(cx + r * K), px(cy + r)),
    );
    b.cubic_bezier_to(
        point(px(cx - r), px(cy)),
        point(px(cx - r * K), px(cy + r)),
        point(px(cx - r), px(cy + r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy - r)),
        point(px(cx - r), px(cy - r * K)),
        point(px(cx - r * K), px(cy - r)),
    );
    b.close();
}

fn paint_filled_circle(cx: f32, cy: f32, r: f32, color: Rgba, window: &mut Window) {
    let mut builder = PathBuilder::fill().with_style(PathStyle::Fill(gpui::FillOptions {
        fill_rule: gpui::FillRule::NonZero,
    }));
    trace_circle_path(&mut builder, cx, cy, r);
    if let Ok(path) = builder.build() {
        window.paint_path(path, color);
    }
}

fn paint_stroked_circle(cx: f32, cy: f32, r: f32, width: f32, color: Rgba, window: &mut Window) {
    let mut builder = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    trace_circle_path(&mut builder, cx, cy, r);
    if let Ok(path) = builder.build() {
        window.paint_path(path, color);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{
        EndpointHandle, LOUPE_MAGNIFICATION, LOUPE_RADIUS_PX, SelectionHandle,
        compute_handle_loupe_placement, resolve_dragged_handle_target_point,
    };
    use crate::ink::{FittedShape, PenMode, ShapeStroke, SmoothingPreset, StrokeKind, StrokePoint};
    use crate::input::{PressureCurve, PressureStrength};

    fn make_tile_image(
        w: u32,
        h: u32,
        fill_pixel: impl Fn(u32, u32) -> [u8; 4],
    ) -> Arc<RenderImage> {
        let mut raw = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                raw[idx..idx + 4].copy_from_slice(&fill_pixel(x, y));
            }
        }
        Arc::new(RenderImage::new([Frame::new(
            RgbaImage::from_raw(w, h, raw).unwrap(),
        )]))
    }

    #[test]
    fn loupe_composites_circular_2_5x_tile_and_annotations_with_transparent_corners() {
        // Checkerboard PDF tile: left half red (BGRA: 0,0,255,255), right half blue (255,0,0,255)
        // split at page x = 100.
        let tile = Tile {
            page: 0,
            scale: 1024, // 1.0 px/pt
            x: 0,
            y: 0,
            w: 200,
            h: 200,
        };
        let tile_img = make_tile_image(200, 200, |x, _| {
            if x < 100 {
                [0, 0, 255, 255] // red in BGRA
            } else {
                [255, 0, 0, 255] // blue in BGRA
            }
        });

        let rect_edit = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 40.0,
                    width: 60.0,
                    height: 60.0,
                },
            },
            color: 0x10b981, // green
            width: 3.0,
            opacity: 1.0,
            locked: false,
            rotation: 0.0,
        });
        let edits = vec![rect_edit];
        let mut sel = ObjectSelection::from_indices(&edits, 1, 0, [0]).unwrap();
        assert!(sel.begin_vertex_with_rect_lock(&edits, 2, 100.0, 100.0, false, true));
        sel.update_drag(120.0, 110.0, 1.0, (200.0, 200.0), false);
        let preview = sel.active_vertex_or_endpoint_preview(&edits);
        let target = sel.active_handle_loupe_target(&edits).unwrap();
        assert!((target.x - 120.0).abs() < 1e-3 && (target.y - 110.0).abs() < 1e-3);

        let placement = compute_handle_loupe_placement(target, 200.0, 200.0, 1.0);
        assert_eq!(placement.magnification, LOUPE_MAGNIFICATION);
        assert_eq!(placement.radius_page, LOUPE_RADIUS_PX);

        let tiles = vec![(tile, tile_img)];
        let input = LoupeCompositeInput {
            page: 0,
            page_size: (200.0, 200.0),
            target_pt: Vec2::new(100.0, 100.0),
            placement,
            zoom: 1.0,
            scale_factor: 1.0,
            paper_color: [255, 255, 255, 255],
            dark_paper: false,
            tiles: &tiles,
            highlights: &[],
            edits: &edits,
            selected: &sel,
            active_vertex_preview: preview.as_ref(),
            active_resize: None,
            text_images: &[],
        };
        let (dim, pixels) = composite_loupe_bgra(&input).expect("loupe should composite");
        assert_eq!(dim, 92);

        let px_at = |x: u32, y: u32| -> [u8; 4] {
            let idx = ((y * dim + x) * 4) as usize;
            [
                pixels[idx],
                pixels[idx + 1],
                pixels[idx + 2],
                pixels[idx + 3],
            ]
        };

        // 1. Corners of the square buffer MUST be strictly transparent (true circular mask).
        assert_eq!(px_at(0, 0)[3], 0);
        assert_eq!(px_at(dim - 1, 0)[3], 0);
        assert_eq!(px_at(0, dim - 1)[3], 0);
        assert_eq!(px_at(dim - 1, dim - 1)[3], 0);

        // 2. Interior samples confirm 2.5x PDF tile sampling across the x=100 split:
        //    left of center (x = 20, y = 46 -> page x ≈ 100 - 26/2.5 = 89.6) is red PDF tile.
        let left_sample = px_at(20, 46);
        assert_eq!(left_sample[3], 255);
        assert!(
            left_sample[2] > 220 && left_sample[0] < 30,
            "expected red left tile, got {left_sample:?}"
        );

        //    right of center (x = 72, y = 46 -> page x ≈ 100 + 26/2.5 = 110.4) is blue PDF tile.
        let right_sample = px_at(72, 46);
        assert_eq!(right_sample[3], 255);
        assert!(
            right_sample[0] > 220 && right_sample[2] < 30,
            "expected blue right tile, got {right_sample:?}"
        );

        // 3. Now center the loupe on the live preview corner `(120, 110)` — the green
        //    preview rectangle border passes right through center `(46, 46)`.
        let preview_input = LoupeCompositeInput {
            target_pt: target,
            ..input
        };
        let (dim2, pixels2) = composite_loupe_bgra(&preview_input).unwrap();
        let center_idx = (((dim2 / 2) * dim2 + (dim2 / 2)) * 4) as usize;
        let center_px = [
            pixels2[center_idx],
            pixels2[center_idx + 1],
            pixels2[center_idx + 2],
            pixels2[center_idx + 3],
        ];
        // Green channel of #10b981 (0xb9 = 185) should dominate over pure blue tile (g=0).
        assert_eq!(center_px[3], 255);
        assert!(
            center_px[1] > 140,
            "expected green live preview border at loupe center, got {center_px:?}"
        );
    }

    #[test]
    fn loupe_renders_live_resized_ink_and_line_endpoint_preview() {
        let stroke = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            4.0,
            0xef4444, // red
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(20.0, 50.0, 0.5),
                StrokePoint::new(80.0, 50.0, 0.5),
            ],
        );
        let line = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(90.0, 10.0),
            },
            color: 0x2563eb,
            width: 3.0,
            opacity: 1.0,
            locked: false,
            rotation: 0.0,
        });
        let edits = vec![Edit::Ink(stroke), line];
        let mut sel = ObjectSelection::from_indices(&edits, 1, 0, [1]).unwrap();
        assert!(sel.begin_endpoint(&edits, EndpointHandle::End, 90.0, 10.0, false));
        sel.update_drag(130.0, 30.0, 1.0, (200.0, 200.0), false);
        let preview = sel.active_vertex_or_endpoint_preview(&edits).unwrap();
        let target = resolve_dragged_handle_target_point(
            Some(&preview),
            SelectionHandle::Endpoint(EndpointHandle::End),
            Vec2::new(0.0, 0.0),
        );
        assert!((target.x - 130.0).abs() < 1e-3 && (target.y - 30.0).abs() < 1e-3);

        let placement = compute_handle_loupe_placement(target, 200.0, 200.0, 1.0);
        let input = LoupeCompositeInput {
            page: 0,
            page_size: (200.0, 200.0),
            target_pt: target,
            placement,
            zoom: 1.0,
            scale_factor: 1.0,
            paper_color: [255, 255, 255, 255],
            dark_paper: false,
            tiles: &[],
            highlights: &[],
            edits: &edits,
            selected: &sel,
            active_vertex_preview: Some(&preview),
            active_resize: None,
            text_images: &[],
        };
        let (dim, pixels) = composite_loupe_bgra(&input).unwrap();
        let c = (((dim / 2) * dim + (dim / 2)) * 4) as usize;
        // Blue line endpoint #2563eb at center (b=0xeb=235, r=0x25=37) over white paper.
        assert!(pixels[c] > 200 && pixels[c + 2] < 80);
    }

    #[test]
    fn loupe_stitches_adjacent_pdf_tiles_seamlessly_and_renders_live_ink_resize() {
        let left_tile = Tile {
            page: 0,
            scale: 1024,
            x: 0,
            y: 0,
            w: 100,
            h: 200,
        };
        let right_tile = Tile {
            page: 0,
            scale: 1024,
            x: 100,
            y: 0,
            w: 100,
            h: 200,
        };
        let left_img = make_tile_image(100, 200, |_, _| [240, 240, 240, 255]);
        let right_img = make_tile_image(100, 200, |_, _| [200, 245, 200, 255]);

        let stroke = Stroke::from_parts(
            0,
            StrokeKind::Pen(PenMode::Basic),
            4.0,
            0xef4444,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::None,
            vec![
                StrokePoint::new(50.0, 100.0, 0.5),
                StrokePoint::new(100.0, 100.0, 0.5),
            ],
        );
        let edits = vec![Edit::Ink(stroke)];
        let sel = ObjectSelection::from_indices(&edits, 1, 0, [0]).unwrap();
        // Resize stroke horizontally 2x anchored at (50, 100) so it reaches (150, 100).
        let resize_t = BoxTransform {
            dx: 0.0,
            dy: 0.0,
            scale_x: 2.0,
            scale_y: 1.0,
            origin_x: 50.0,
            origin_y: 100.0,
        };
        let target = Vec2::new(100.0, 100.0);
        let placement = compute_handle_loupe_placement(target, 200.0, 200.0, 1.0);
        let tiles = vec![(left_tile, left_img), (right_tile, right_img)];
        let input = LoupeCompositeInput {
            page: 0,
            page_size: (200.0, 200.0),
            target_pt: target,
            placement,
            zoom: 1.0,
            scale_factor: 2.0,
            paper_color: [255, 255, 255, 255],
            dark_paper: false,
            tiles: &tiles,
            highlights: &[],
            edits: &edits,
            selected: &sel,
            active_vertex_preview: None,
            active_resize: Some(resize_t),
            text_images: &[],
        };
        let (dim, pixels) = composite_loupe_bgra(&input).unwrap();
        assert_eq!(dim, 184);
        // Right along the tile seam at y = half - 30 (above the stroke): both sides opaque & seamless!
        let seam_y = (dim / 2 - 30) as usize;
        let seam_l = (seam_y * dim as usize + (dim / 2 - 4) as usize) * 4;
        let seam_r = (seam_y * dim as usize + (dim / 2 + 4) as usize) * 4;
        assert_eq!(pixels[seam_l + 3], 255);
        assert_eq!(pixels[seam_r + 3], 255);
        // Right side tile is tinted green (g=245, r=200), left side tile is light grey (240,240,240).
        assert!(pixels[seam_l + 2] > 230 && pixels[seam_r + 1] > 235 && pixels[seam_r + 2] < 215);
        // Live resized red stroke extends past x=100 to the right side of the lens center!
        let right_stroke = ((dim / 2) as usize * dim as usize + (dim / 2 + 25) as usize) * 4;
        assert!(
            pixels[right_stroke + 2] > 220 && pixels[right_stroke] < 90,
            "expected live resized red stroke past original x=100 endpoint"
        );
    }
}
