//! Incremental tiled analytical anti-aliased stroke rasterizer and GPUI
//! [`RenderImage`] tile cache.
//!
//! Solves three fundamental GPUI 0.3.0 `Path` limitations:
//! 1. **Live stroke scalability:** GPUI's `Path` is immutable and cannot append
//!    segments incrementally; rebuilding a full stroke `Path` per frame is
//!    `O(N)` per frame (`O(N^2)` over a drag). [`LiveTiledSurface`] maintains
//!    sparse `128x128` device-pixel coverage tiles and stamps only newly
//!    arrived analytical primitives + the tiny provisional nib tip each frame.
//! 2. **Non-darkening self-overlap:** Because each tile accumulates analytical
//!    SDF union coverage (`cov = max(cov, prim_cov)` in `[0..=255]`) before
//!    applying the stroke's opacity once (`(cov * alpha) / 255`), translucent
//!    pen and highlighter strokes never darken where segments overlap or cross,
//!    even across arbitrary distances and separate frames.
//! 3. **Zero-rebuild scrolling:** GPUI's `Path` bakes absolute window
//!    coordinates with no translate API. [`CommittedRasterCache`] keys cached
//!    `RenderImage` tiles purely by `(zoom * scale_factor, paint_rgba)` so
//!    scrolling translates already-uploaded atlas tiles with zero CPU
//!    re-rasterization and zero GPU re-upload, while culling off-screen
//!    strokes/tiles and bounding resident VRAM at high zoom (`25%..=800%+`).

use std::collections::HashMap;
use std::sync::Arc;

use gpui::{Bounds, Pixels, Point, RenderImage, Rgba, point, px, size};
use image::{Frame, RgbaImage};

use super::geometry::{PageRect, RenderPrim, StrokePrimitives, Vec2, rotate_point};

/// Device-pixel width & height of each sparse raster tile.
///
/// Chosen `<= 512` (`wgpu_atlas::DEDICATED_TEXTURE_THRESHOLD`) so GPUI packs
/// tiles cleanly into shared `1024x1024` sprite atlas textures without
/// allocating a dedicated GPU texture per tile, while keeping single dirty-tile
/// live re-uploads to `64 KB` (`16 KB` coverage).
pub const TILE_PX: i32 = 128;

const TILE_LEN: usize = (TILE_PX as usize) * (TILE_PX as usize);

/// Compact committed strokes fitting within both dimensions and pixel budget
/// render as a single tight-bounded `RenderImage` (1 GPU quad, minimal RAM).
const TIGHT_SINGLE_MAX_DIM: i32 = 512;
const TIGHT_SINGLE_MAX_AREA: i64 = 65_536;

/// Upper bound on cached visible/recent tiles per large committed stroke so
/// extreme zoom (`800%`) cannot grow atlas/RAM unboundedly.
const MAX_COMMITTED_TILES_PER_STROKE: usize = 64;

/// Upper bound on resident GPU `RenderImage` tiles for an active live stroke
/// when panning/drawing at high zoom (offscreen images are evicted while
/// keeping lightweight `16 KB` coverage masks for instant recovery).
const MAX_LIVE_TILE_IMAGES: usize = 64;

/// Clamped upper bound on device pixels per page point (`800%` zoom × `4x` DPI).
const MAX_PX_PER_PT: f32 = 32.0;

/// Per-frame telemetry emitted by live and committed raster preparation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RenderFrameStats {
    pub tiles_built: usize,
    pub tiles_reused: usize,
    pub tiles_painted: usize,
    pub tiles_dropped: usize,
    pub prims_stamped: usize,
    pub culled: bool,
}

/// Ready-to-paint GPUI [`RenderImage`] tiles plus replaced/evicted images that
/// must be passed to [`gpui::Window::drop_image`] for prompt atlas reclamation.
#[derive(Clone, Debug, Default)]
pub struct PreparedTileDraw {
    pub draw_tiles: Vec<(Bounds<Pixels>, Arc<RenderImage>)>,
    pub dropped_images: Vec<Arc<RenderImage>>,
    pub stats: RenderFrameStats,
}

#[inline]
fn pack_rgba8(c: Rgba) -> [u8; 4] {
    let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
    [to_u8(c.b), to_u8(c.g), to_u8(c.r), to_u8(c.a)]
}

#[inline]
fn pack_rgba_key(bgra: [u8; 4]) -> u32 {
    u32::from_le_bytes(bgra)
}

#[inline]
fn floor_div_tile(dp: i32) -> i32 {
    dp.div_euclid(TILE_PX)
}

#[inline]
fn sanitize_scale(zoom: f32, scale_factor: f32) -> Option<(f32, f32)> {
    if !zoom.is_finite() || zoom <= 0.0 || !scale_factor.is_finite() || scale_factor <= 0.0 {
        return None;
    }
    let sf = scale_factor.clamp(0.5, 4.0);
    let px_per_pt = (zoom * sf).clamp(0.05, MAX_PX_PER_PT);
    Some((sf, px_per_pt))
}

#[inline]
fn snap_origin_dp(origin: Point<Pixels>, scale_factor: f32) -> Option<(f32, f32)> {
    let ox = f32::from(origin.x);
    let oy = f32::from(origin.y);
    if !ox.is_finite() || !oy.is_finite() {
        return None;
    }
    Some(((ox * scale_factor).round(), (oy * scale_factor).round()))
}

#[inline]
fn device_rect_to_logical_bounds(
    ox_dp: f32,
    oy_dp: f32,
    min_x_dp: i32,
    min_y_dp: i32,
    w_dp: i32,
    h_dp: i32,
    scale_factor: f32,
) -> Bounds<Pixels> {
    let inv = 1.0 / scale_factor;
    Bounds::new(
        point(
            px((ox_dp + min_x_dp as f32) * inv),
            px((oy_dp + min_y_dp as f32) * inv),
        ),
        size(px(w_dp as f32 * inv), px(h_dp as f32 * inv)),
    )
}

#[inline]
fn visible_dp_range(
    clip_bounds: Bounds<Pixels>,
    ox_dp: f32,
    oy_dp: f32,
    scale_factor: f32,
) -> (i32, i32, i32, i32) {
    let left = (f32::from(clip_bounds.left()) * scale_factor - ox_dp).floor() as i32 - 1;
    let top = (f32::from(clip_bounds.top()) * scale_factor - oy_dp).floor() as i32 - 1;
    let right = (f32::from(clip_bounds.right()) * scale_factor - ox_dp).ceil() as i32 + 1;
    let bottom = (f32::from(clip_bounds.bottom()) * scale_factor - oy_dp).ceil() as i32 + 1;
    (left, top, right, bottom)
}

#[inline]
fn prim_dp_bbox(prim: RenderPrim, px_per_pt: f32) -> (i32, i32, i32, i32) {
    let b = prim.bbox();
    let min_x = (b.x * px_per_pt).floor() as i32 - 1;
    let min_y = (b.y * px_per_pt).floor() as i32 - 1;
    let max_x = ((b.x + b.width) * px_per_pt).ceil() as i32 + 1;
    let max_y = ((b.y + b.height) * px_per_pt).ceil() as i32 + 1;
    (min_x, min_y, max_x, max_y)
}

#[inline]
fn transform_prim_rotation(prim: RenderPrim, center: Vec2, angle_rad: f32) -> RenderPrim {
    if angle_rad.abs() <= 1e-6 {
        return prim;
    }
    match prim {
        RenderPrim::Circle { cx, cy, r } => {
            let p = rotate_point(Vec2::new(cx, cy), center, angle_rad);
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
            let a = rotate_point(Vec2::new(x0, y0), center, angle_rad);
            let b = rotate_point(Vec2::new(x1, y1), center, angle_rad);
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
                *pt = rotate_point(*pt, center, angle_rad);
            }
            RenderPrim::ConvexPoly { pts, len }
        }
    }
}

/// Stamps one analytical primitive into a single-channel `[0..=255]` coverage
/// buffer via exact SDF union (`cov = max(cov, prim_cov)`).
///
/// Returns `true` if at least one pixel's coverage increased.
pub fn stamp_prim_coverage(
    cov: &mut [u8],
    w: i32,
    h: i32,
    x0: i32,
    y0: i32,
    prim: RenderPrim,
    px_per_pt: f32,
) -> bool {
    match prim {
        RenderPrim::Circle { cx, cy, r } => rasterize_circle(
            cov,
            w,
            h,
            x0,
            y0,
            cx * px_per_pt,
            cy * px_per_pt,
            r * px_per_pt,
        ),
        RenderPrim::Capsule {
            x0: ax,
            y0: ay,
            r0,
            x1: bx,
            y1: by,
            r1,
        } => rasterize_capsule(
            cov,
            w,
            h,
            x0,
            y0,
            ax * px_per_pt,
            ay * px_per_pt,
            r0 * px_per_pt,
            bx * px_per_pt,
            by * px_per_pt,
            r1 * px_per_pt,
        ),
        RenderPrim::ConvexPoly { pts, len } => {
            let n = (len as usize).min(8);
            if n < 3 {
                return false;
            }
            let mut scaled = [Vec2::default(); 8];
            for i in 0..n {
                scaled[i] = Vec2::new(pts[i].x * px_per_pt, pts[i].y * px_per_pt);
            }
            rasterize_convex_poly(cov, w, h, x0, y0, &scaled[..n])
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn rasterize_circle(
    cov: &mut [u8],
    w: i32,
    h: i32,
    x0: i32,
    y0: i32,
    cx: f32,
    cy: f32,
    r: f32,
) -> bool {
    let rad = r.max(0.05);
    let outer = rad + 0.55;
    let outer_sq = outer * outer;
    let inner = (rad - 0.5).max(0.0);
    let inner_sq = inner * inner;
    let hairline_cap = if rad < 0.5 { 2.0 * rad } else { 1.0 };

    let min_x = ((cx - outer).floor() as i32 - x0).max(0);
    let max_x = ((cx + outer).ceil() as i32 - x0).min(w - 1);
    let min_y = ((cy - outer).floor() as i32 - y0).max(0);
    let max_y = ((cy + outer).ceil() as i32 - y0).min(h - 1);
    if min_x > max_x || min_y > max_y {
        return false;
    }

    let stride = w as usize;
    let mut changed = false;
    for ly in min_y..=max_y {
        let dy = (y0 + ly) as f32 + 0.5 - cy;
        let dy2 = dy * dy;
        let row = &mut cov[(ly as usize) * stride..][..stride];
        for lx in min_x..=max_x {
            let dx = (x0 + lx) as f32 + 0.5 - cx;
            let d2 = dx * dx + dy2;
            if d2 >= outer_sq {
                continue;
            }
            let c = if d2 <= inner_sq && rad >= 0.5 {
                255u8
            } else {
                let cf = (rad + 0.5 - d2.sqrt()).clamp(0.0, hairline_cap);
                (cf * 255.0 + 0.5) as u8
            };
            let slot = &mut row[lx as usize];
            if c > *slot {
                *slot = c;
                changed = true;
            }
        }
    }
    changed
}

/// Exact analytical Euclidean SDF for a Two-Circle Bitangent Capsule
/// (`sdUnevenCapsule`), C1-continuous across straight tangents and circular caps.
#[allow(clippy::too_many_arguments)]
fn rasterize_capsule(
    cov: &mut [u8],
    w: i32,
    h: i32,
    x0: i32,
    y0: i32,
    ax: f32,
    ay: f32,
    r0: f32,
    bx: f32,
    by: f32,
    r1: f32,
) -> bool {
    let rad0 = r0.max(0.05);
    let rad1 = r1.max(0.05);
    let bax = bx - ax;
    let bay = by - ay;
    let l2 = bax * bax + bay * bay;
    let rr = rad0 - rad1;

    if l2 <= rr * rr + 1e-5 {
        return if rad0 >= rad1 {
            rasterize_circle(cov, w, h, x0, y0, ax, ay, rad0)
        } else {
            rasterize_circle(cov, w, h, x0, y0, bx, by, rad1)
        };
    }

    let dist = l2.sqrt();
    let inv_dist = 1.0 / dist;
    let ux = bax * inv_dist;
    let uy = bay * inv_dist;
    let a = (l2 - rr * rr).max(0.0).sqrt();
    let sin_a = rr * inv_dist;
    let cos_a = a * inv_dist;
    let inv_a = if a > 1e-6 { 1.0 / a } else { 0.0 };

    let r0_outer = rad0 + 0.55;
    let r1_outer = rad1 + 0.55;
    let r0_outer_sq = r0_outer * r0_outer;
    let r1_outer_sq = r1_outer * r1_outer;
    let r_max = rad0.max(rad1) + 0.55;
    let has_hairline = rad0.min(rad1) < 0.5;

    let min_x = (((ax - r0_outer).min(bx - r1_outer)).floor() as i32 - x0).max(0);
    let max_x = (((ax + r0_outer).max(bx + r1_outer)).ceil() as i32 - x0).min(w - 1);
    let min_y = (((ay - r0_outer).min(by - r1_outer)).floor() as i32 - y0).max(0);
    let max_y = (((ay + r0_outer).max(by + r1_outer)).ceil() as i32 - y0).min(h - 1);
    if min_x > max_x || min_y > max_y {
        return false;
    }

    let stride = w as usize;
    let start_dx = (x0 + min_x) as f32 + 0.5 - ax;
    let mut changed = false;

    for ly in min_y..=max_y {
        let dy = (y0 + ly) as f32 + 0.5 - ay;
        let mut px_loc = start_dx * ux + dy * uy;
        let mut py_signed = -start_dx * uy + dy * ux;
        let row = &mut cov[(ly as usize) * stride..][..stride];

        for lx in min_x..=max_x {
            let py_loc = py_signed.abs();
            if py_loc < r_max {
                let k = px_loc * cos_a - py_loc * sin_a;
                let (sd, r_local) = if k < 0.0 {
                    let d2 = px_loc * px_loc + py_loc * py_loc;
                    if d2 >= r0_outer_sq {
                        px_loc += ux;
                        py_signed -= uy;
                        continue;
                    }
                    (d2.sqrt() - rad0, rad0)
                } else if k > a {
                    let dx_b = px_loc - dist;
                    let d2 = dx_b * dx_b + py_loc * py_loc;
                    if d2 >= r1_outer_sq {
                        px_loc += ux;
                        py_signed -= uy;
                        continue;
                    }
                    (d2.sqrt() - rad1, rad1)
                } else {
                    let sd = px_loc * sin_a + py_loc * cos_a - rad0;
                    let r_loc = if has_hairline {
                        (rad0 - (k * inv_a) * rr).max(0.05)
                    } else {
                        1.0
                    };
                    (sd, r_loc)
                };

                if sd < 0.5 {
                    let cap = if has_hairline && r_local < 0.5 {
                        2.0 * r_local
                    } else {
                        1.0
                    };
                    let c = if sd <= -0.5 && cap >= 1.0 {
                        255u8
                    } else {
                        let cf = (0.5 - sd).clamp(0.0, cap);
                        (cf * 255.0 + 0.5) as u8
                    };
                    let slot = &mut row[lx as usize];
                    if c > *slot {
                        *slot = c;
                        changed = true;
                    }
                }
            }
            px_loc += ux;
            py_signed -= uy;
        }
    }
    changed
}

/// Analytical anti-aliased convex polygon coverage via outward half-plane SDF.
fn rasterize_convex_poly(cov: &mut [u8], w: i32, h: i32, x0: i32, y0: i32, pts: &[Vec2]) -> bool {
    let n = pts.len();
    if n < 3 {
        return false;
    }

    // Signed shoelace area determines CW vs CCW in Y-down coordinates.
    let mut area2 = 0.0_f32;
    let mut min_fx = pts[0].x;
    let mut min_fy = pts[0].y;
    let mut max_fx = pts[0].x;
    let mut max_fy = pts[0].y;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        area2 += a.x * b.y - a.y * b.x;
        min_fx = min_fx.min(a.x);
        min_fy = min_fy.min(a.y);
        max_fx = max_fx.max(a.x);
        max_fy = max_fy.max(a.y);
    }
    if area2.abs() <= 1e-6 {
        return false;
    }
    let orient = if area2 > 0.0 { 1.0 } else { -1.0 };

    // Outward unit edge normals (nx, ny) and plane offsets `d = v.dot(n)`.
    let mut edges = [(0.0_f32, 0.0_f32, 0.0_f32); 8];
    let mut edge_count = 0usize;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        let ex = b.x - a.x;
        let ey = b.y - a.y;
        let elen = ex.hypot(ey);
        if elen <= 1e-5 {
            continue;
        }
        let inv = orient / elen;
        let nx = ey * inv;
        let ny = -ex * inv;
        let d = a.x * nx + a.y * ny;
        edges[edge_count] = (nx, ny, d);
        edge_count += 1;
    }
    if edge_count < 3 {
        return false;
    }

    // Guard ultra-thin strokes (e.g. calligraphy or chisel at 25% zoom) from sub-pixel dropout.
    let min_span = (max_fx - min_fx).min(max_fy - min_fy);
    let (bias, cov_scale) = if min_span < 0.85 {
        let s = min_span.clamp(0.12, 0.85);
        ((0.85 - s) * 0.45, (s / 0.85).clamp(0.25, 1.0))
    } else {
        (0.0, 1.0)
    };

    let pad = 0.65 + bias;
    let min_x = ((min_fx - pad).floor() as i32 - x0).max(0);
    let max_x = ((max_fx + pad).ceil() as i32 - x0).min(w - 1);
    let min_y = ((min_fy - pad).floor() as i32 - y0).max(0);
    let max_y = ((max_fy + pad).ceil() as i32 - y0).min(h - 1);
    if min_x > max_x || min_y > max_y {
        return false;
    }

    let stride = w as usize;
    let start_x = (x0 + min_x) as f32 + 0.5;
    let mut cur_sd = [0.0_f32; 8];
    let mut changed = false;

    for ly in min_y..=max_y {
        let py = (y0 + ly) as f32 + 0.5;
        for e in 0..edge_count {
            let (nx, ny, d) = edges[e];
            cur_sd[e] = start_x * nx + py * ny - d - bias;
        }
        let row = &mut cov[(ly as usize) * stride..][..stride];

        for lx in min_x..=max_x {
            let mut max_sd = cur_sd[0];
            for &sd in &cur_sd[1..edge_count] {
                if sd > max_sd {
                    max_sd = sd;
                }
            }
            if max_sd < 0.5 {
                let c = if max_sd <= -0.5 && cov_scale >= 1.0 {
                    255u8
                } else {
                    let cf = (0.5 - max_sd).clamp(0.0, 1.0) * cov_scale;
                    (cf * 255.0 + 0.5) as u8
                };
                let slot = &mut row[lx as usize];
                if c > *slot {
                    *slot = c;
                    changed = true;
                }
            }
            for e in 0..edge_count {
                cur_sd[e] += edges[e].0;
            }
        }
    }
    changed
}

/// Converts a single-channel coverage mask into a straight-alpha BGRA8 GPUI
/// [`RenderImage`] with uniform color and opacity (zero self-overlap darkening).
pub fn coverage_to_render_image(
    cov: &[u8],
    w: u32,
    h: u32,
    bgra: [u8; 4],
) -> Option<Arc<RenderImage>> {
    if w == 0 || h == 0 || cov.len() != (w as usize) * (h as usize) {
        return None;
    }
    let [b, g, r, a_max] = bgra;
    if a_max == 0 {
        return None;
    }
    let mut px_lut = [[0u8; 4]; 256];
    for (c, slot) in px_lut.iter_mut().enumerate().skip(1) {
        let a = (((c as u32) * (a_max as u32) + 127) / 255) as u8;
        if a != 0 {
            *slot = [b, g, r, a];
        }
    }

    let mut pixels = vec![0u8; cov.len() * 4];
    let mut any_nonzero = false;

    // Fast path: skip 8 zero coverage pixels per word check (typical tile is 80%+ empty).
    let chunks8 = cov.len() / 8;
    for chunk_idx in 0..chunks8 {
        let base_cov = chunk_idx * 8;
        let word = u64::from_ne_bytes([
            cov[base_cov],
            cov[base_cov + 1],
            cov[base_cov + 2],
            cov[base_cov + 3],
            cov[base_cov + 4],
            cov[base_cov + 5],
            cov[base_cov + 6],
            cov[base_cov + 7],
        ]);
        if word == 0 {
            continue;
        }
        for k in 0..8 {
            let c = cov[base_cov + k];
            if c == 0 {
                continue;
            }
            let p = px_lut[c as usize];
            if p[3] != 0 {
                any_nonzero = true;
                let dst = (base_cov + k) * 4;
                pixels[dst..dst + 4].copy_from_slice(&p);
            }
        }
    }
    for (i, &c) in cov.iter().enumerate().skip(chunks8 * 8) {
        if c == 0 {
            continue;
        }
        let p = px_lut[c as usize];
        if p[3] != 0 {
            any_nonzero = true;
            let dst = i * 4;
            pixels[dst..dst + 4].copy_from_slice(&p);
        }
    }

    if !any_nonzero {
        return None;
    }
    let img = RgbaImage::from_raw(w, h, pixels)?;
    Some(Arc::new(RenderImage::new([Frame::new(img)])))
}

#[derive(Debug)]
struct LiveTile {
    settled_cov: Vec<u8>,
    has_settled: bool,
    dirty: bool,
    image: Option<Arc<RenderImage>>,
}

impl LiveTile {
    fn new_empty() -> Self {
        Self {
            settled_cov: Vec::new(),
            has_settled: false,
            dirty: true,
            image: None,
        }
    }

    #[inline]
    fn ensure_cov(&mut self) -> &mut [u8] {
        if self.settled_cov.is_empty() {
            self.settled_cov.resize(TILE_LEN, 0);
        }
        &mut self.settled_cov
    }
}

/// Incremental sparse `128x128` tiled surface for a single live stroke.
///
/// Only stamps newly settled primitives and rebuilds `RenderImage`s for the
/// 1–2 tiles touched by the live nib each frame.
#[derive(Debug, Default)]
pub struct LiveTiledSurface {
    px_per_pt_bits: u32,
    color_key: u32,
    last_bgra: [u8; 4],
    geom_generation: u64,
    rasterized_settled_count: usize,
    tiles: HashMap<(i32, i32), LiveTile>,
    prev_provisional_tiles: Vec<(i32, i32)>,
    last_provisional_prims: Vec<RenderPrim>,
    scratch_cov: Vec<u8>,
}

impl LiveTiledSurface {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }

    pub fn clear(&mut self, dropped: &mut Vec<Arc<RenderImage>>) {
        for (_, mut tile) in self.tiles.drain() {
            if let Some(img) = tile.image.take() {
                dropped.push(img);
            }
        }
        self.rasterized_settled_count = 0;
        self.prev_provisional_tiles.clear();
        self.last_provisional_prims.clear();
        self.px_per_pt_bits = 0;
        self.color_key = 0;
        self.last_bgra = [0; 4];
    }

    /// Incrementally updates dirty tiles and produces ready-to-paint
    /// `RenderImage` tiles for the current live frame.
    #[allow(clippy::too_many_arguments)]
    pub fn sync(
        &mut self,
        settled: &[RenderPrim],
        provisional: &[RenderPrim],
        geom_generation: u64,
        color: Rgba,
        origin: Point<Pixels>,
        zoom: f32,
        scale_factor: f32,
        clip_bounds: Option<Bounds<Pixels>>,
    ) -> PreparedTileDraw {
        let mut out = PreparedTileDraw::default();
        let Some((sf, px_per_pt)) = sanitize_scale(zoom, scale_factor) else {
            return out;
        };
        let Some((ox_dp, oy_dp)) = snap_origin_dp(origin, sf) else {
            return out;
        };

        let bgra = pack_rgba8(color);
        let color_key = pack_rgba_key(bgra);
        let px_bits = px_per_pt.to_bits();

        if self.px_per_pt_bits != px_bits
            || self.geom_generation != geom_generation
            || settled.len() < self.rasterized_settled_count
        {
            self.clear(&mut out.dropped_images);
            self.px_per_pt_bits = px_bits;
            self.geom_generation = geom_generation;
            self.color_key = color_key;
            self.last_bgra = bgra;
        } else if self.color_key != color_key {
            self.color_key = color_key;
            self.last_bgra = bgra;
            for tile in self.tiles.values_mut() {
                tile.dirty = true;
            }
        }

        // 1. Stamp ONLY newly settled primitives since the previous frame.
        if self.rasterized_settled_count < settled.len() {
            for &prim in &settled[self.rasterized_settled_count..] {
                let (min_x, min_y, max_x, max_y) = prim_dp_bbox(prim, px_per_pt);
                let tx0 = floor_div_tile(min_x);
                let tx1 = floor_div_tile(max_x);
                let ty0 = floor_div_tile(min_y);
                let ty1 = floor_div_tile(max_y);
                for ty in ty0..=ty1 {
                    let tile_y0 = ty * TILE_PX;
                    for tx in tx0..=tx1 {
                        let tile_x0 = tx * TILE_PX;
                        let tile = self
                            .tiles
                            .entry((tx, ty))
                            .or_insert_with(LiveTile::new_empty);
                        let cov = tile.ensure_cov();
                        if stamp_prim_coverage(
                            cov, TILE_PX, TILE_PX, tile_x0, tile_y0, prim, px_per_pt,
                        ) {
                            tile.has_settled = true;
                            tile.dirty = true;
                        }
                    }
                }
                out.stats.prims_stamped += 1;
            }
            self.rasterized_settled_count = settled.len();
        }

        // 2. Mark tiles that had provisional ink on the previous frame dirty.
        for key in self.prev_provisional_tiles.drain(..) {
            if let Some(tile) = self.tiles.get_mut(&key) {
                tile.dirty = true;
            }
        }

        // 3. Find tiles touched by the current provisional tail (typically 1–2 tiles).
        let mut cur_prov_tiles: Vec<(i32, i32)> = Vec::new();
        for &prim in provisional {
            let (min_x, min_y, max_x, max_y) = prim_dp_bbox(prim, px_per_pt);
            let tx0 = floor_div_tile(min_x);
            let tx1 = floor_div_tile(max_x);
            let ty0 = floor_div_tile(min_y);
            let ty1 = floor_div_tile(max_y);
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    let key = (tx, ty);
                    if !cur_prov_tiles.contains(&key) {
                        cur_prov_tiles.push(key);
                        let tile = self.tiles.entry(key).or_insert_with(LiveTile::new_empty);
                        tile.dirty = true;
                    }
                }
            }
        }
        self.prev_provisional_tiles
            .extend_from_slice(&cur_prov_tiles);
        self.last_provisional_prims.clear();
        self.last_provisional_prims.extend_from_slice(provisional);

        // 4. Reclaim any empty overhang or provisional-only tiles the live tip moved off of.
        self.tiles.retain(|key, tile| {
            if !tile.has_settled && !cur_prov_tiles.contains(key) {
                if let Some(img) = tile.image.take() {
                    out.dropped_images.push(img);
                }
                false
            } else {
                true
            }
        });

        // 5. Visible tile range from viewport/page clip mask.
        let vis_tile_range = clip_bounds.map(|clip| {
            let (vx0, vy0, vx1, vy1) = visible_dp_range(clip, ox_dp, oy_dp, sf);
            (
                floor_div_tile(vx0),
                floor_div_tile(vy0),
                floor_div_tile(vx1),
                floor_div_tile(vy1),
            )
        });

        // 6. Rebuild ONLY dirty visible tiles and emit draw list.
        if self.scratch_cov.len() != TILE_LEN {
            self.scratch_cov.resize(TILE_LEN, 0);
        }

        let mut resident_images = 0usize;
        for (&(tx, ty), tile) in &mut self.tiles {
            if let Some((vtx0, vty0, vtx1, vty1)) = vis_tile_range
                && (tx < vtx0 || tx > vtx1 || ty < vty0 || ty > vty1)
            {
                if tile.image.is_some() {
                    resident_images += 1;
                }
                continue;
            }

            if tile.dirty {
                let is_prov = cur_prov_tiles.contains(&(tx, ty));
                let new_img = if is_prov && !provisional.is_empty() {
                    if tile.has_settled {
                        self.scratch_cov.copy_from_slice(&tile.settled_cov);
                    } else {
                        self.scratch_cov.fill(0);
                    }
                    let tile_x0 = tx * TILE_PX;
                    let tile_y0 = ty * TILE_PX;
                    for &prim in provisional {
                        let (min_x, min_y, max_x, max_y) = prim_dp_bbox(prim, px_per_pt);
                        if max_x >= tile_x0
                            && min_x < tile_x0 + TILE_PX
                            && max_y >= tile_y0
                            && min_y < tile_y0 + TILE_PX
                        {
                            stamp_prim_coverage(
                                &mut self.scratch_cov,
                                TILE_PX,
                                TILE_PX,
                                tile_x0,
                                tile_y0,
                                prim,
                                px_per_pt,
                            );
                            out.stats.prims_stamped += 1;
                        }
                    }
                    coverage_to_render_image(
                        &self.scratch_cov,
                        TILE_PX as u32,
                        TILE_PX as u32,
                        bgra,
                    )
                } else if tile.has_settled {
                    coverage_to_render_image(
                        &tile.settled_cov,
                        TILE_PX as u32,
                        TILE_PX as u32,
                        bgra,
                    )
                } else {
                    None
                };

                if let Some(old) = tile.image.take() {
                    out.dropped_images.push(old);
                }
                tile.image = new_img;
                tile.dirty = false;
                out.stats.tiles_built += 1;
            } else {
                out.stats.tiles_reused += 1;
            }

            if let Some(ref img) = tile.image {
                resident_images += 1;
                let bounds = device_rect_to_logical_bounds(
                    ox_dp,
                    oy_dp,
                    tx * TILE_PX,
                    ty * TILE_PX,
                    TILE_PX,
                    TILE_PX,
                    sf,
                );
                out.draw_tiles.push((bounds, img.clone()));
                out.stats.tiles_painted += 1;
            }
        }

        // 7. Bound live GPU atlas residency by evicting offscreen RenderImages
        //    (keeping lightweight 16 KB settled_cov intact for instant recovery).
        if resident_images > MAX_LIVE_TILE_IMAGES
            && let Some((vtx0, vty0, vtx1, vty1)) = vis_tile_range
        {
            for (&(tx, ty), tile) in &mut self.tiles {
                if resident_images <= MAX_LIVE_TILE_IMAGES {
                    break;
                }
                if (tx < vtx0 || tx > vtx1 || ty < vty0 || ty > vty1)
                    && let Some(old) = tile.image.take()
                {
                    tile.dirty = true;
                    out.dropped_images.push(old);
                    resident_images -= 1;
                }
            }
        }

        out.stats.tiles_dropped = out.dropped_images.len();
        out
    }

    /// Converts a finalized live surface into a warm [`CommittedRasterCache`]
    /// using the color from the most recent live paint frame (freeing temporary
    /// `settled_cov` masks) so lifting the pen requires zero re-rasterization
    /// on the first committed frame when `(zoom, scale, color)` matches.
    pub fn into_committed_cache(
        mut self,
        all_final_prims: &[RenderPrim],
        geom_generation: u64,
    ) -> Option<CommittedRasterCache> {
        if self.px_per_pt_bits == 0
            || self.tiles.is_empty()
            || self.last_bgra[3] == 0
            || self.geom_generation != geom_generation
            || self.rasterized_settled_count > all_final_prims.len()
        {
            return None;
        }
        let px_per_pt = f32::from_bits(self.px_per_pt_bits);
        let bgra = self.last_bgra;
        let color_key = self.color_key;
        let remaining = &all_final_prims[self.rasterized_settled_count..];

        // Fast path: if no new points arrived after the last live paint, every
        // non-dirty visible tile image already contains the exact finalized pixels.
        // Dirty tiles on the fast path were offscreen/evicted and lack `remaining`
        // in `settled_cov`, so skip them and let `CommittedRasterCache::prepare`
        // rasterize them lazily from `all_final_prims` if scrolled into view.
        let fast_path = remaining == self.last_provisional_prims.as_slice();
        if !fast_path {
            for key in self.prev_provisional_tiles.drain(..) {
                if let Some(tile) = self.tiles.get_mut(&key) {
                    tile.dirty = true;
                }
            }
            for &prim in remaining {
                let (min_x, min_y, max_x, max_y) = prim_dp_bbox(prim, px_per_pt);
                let tx0 = floor_div_tile(min_x);
                let tx1 = floor_div_tile(max_x);
                let ty0 = floor_div_tile(min_y);
                let ty1 = floor_div_tile(max_y);
                for ty in ty0..=ty1 {
                    let tile_y0 = ty * TILE_PX;
                    for tx in tx0..=tx1 {
                        let tile_x0 = tx * TILE_PX;
                        let tile = self
                            .tiles
                            .entry((tx, ty))
                            .or_insert_with(LiveTile::new_empty);
                        let cov = tile.ensure_cov();
                        if stamp_prim_coverage(
                            cov, TILE_PX, TILE_PX, tile_x0, tile_y0, prim, px_per_pt,
                        ) {
                            tile.has_settled = true;
                            tile.dirty = true;
                        }
                    }
                }
            }
        }

        let mut committed_tiles = HashMap::with_capacity(self.tiles.len());
        let mut resident = 0usize;
        for (key, tile) in self.tiles {
            if !tile.dirty {
                if let Some(img) = tile.image
                    && resident < MAX_COMMITTED_TILES_PER_STROKE
                {
                    committed_tiles.insert(key, Some(img));
                    resident += 1;
                }
            } else if !fast_path
                && tile.has_settled
                && resident < MAX_COMMITTED_TILES_PER_STROKE
                && let Some(img) = coverage_to_render_image(
                    &tile.settled_cov,
                    TILE_PX as u32,
                    TILE_PX as u32,
                    bgra,
                )
            {
                committed_tiles.insert(key, Some(img));
                resident += 1;
            }
        }
        if committed_tiles.is_empty() {
            return None;
        }
        Some(CommittedRasterCache {
            px_per_pt_bits: self.px_per_pt_bits,
            color_key,
            rotation_bits: 0.0_f32.to_bits(),
            storage: CommittedStorage::Tiled(committed_tiles),
        })
    }
}

#[derive(Clone, Debug)]
struct SingleRasterTile {
    min_x_dp: i32,
    min_y_dp: i32,
    w_dp: i32,
    h_dp: i32,
    image: Option<Arc<RenderImage>>,
}

#[derive(Clone, Debug)]
enum CommittedStorage {
    Empty,
    Single(SingleRasterTile),
    Tiled(HashMap<(i32, i32), Option<Arc<RenderImage>>>),
}

/// Origin-independent cached raster tiles for a committed [`super::Stroke`].
///
/// Keyed exclusively by `(zoom * scale_factor, paint_rgba, rotation)` so
/// scrolling reuses 100% of cached GPU atlas tiles with zero re-rasterization.
#[derive(Clone, Debug)]
pub struct CommittedRasterCache {
    px_per_pt_bits: u32,
    color_key: u32,
    rotation_bits: u32,
    storage: CommittedStorage,
}

impl Default for CommittedRasterCache {
    fn default() -> Self {
        Self {
            px_per_pt_bits: 0,
            color_key: 0,
            rotation_bits: 0.0_f32.to_bits(),
            storage: CommittedStorage::Empty,
        }
    }
}

impl CommittedRasterCache {
    pub fn resident_tile_count(&self) -> usize {
        match &self.storage {
            CommittedStorage::Empty => 0,
            CommittedStorage::Single(s) => usize::from(s.image.is_some()),
            CommittedStorage::Tiled(map) => map.values().filter(|v| v.is_some()).count(),
        }
    }

    fn drain_images(&mut self, dropped: &mut Vec<Arc<RenderImage>>) {
        match std::mem::replace(&mut self.storage, CommittedStorage::Empty) {
            CommittedStorage::Empty => {}
            CommittedStorage::Single(s) => {
                if let Some(img) = s.image {
                    dropped.push(img);
                }
            }
            CommittedStorage::Tiled(map) => {
                for (_, img) in map {
                    if let Some(img) = img {
                        dropped.push(img);
                    }
                }
            }
        }
    }

    /// Prepares visible `RenderImage` tiles for a committed stroke at `(origin, zoom, scale_factor)`.
    ///
    /// - Immediately culls off-screen strokes against `clip_bounds`.
    /// - Reuses cached tiles across any scroll/pan when `(zoom * scale_factor, color)` is unchanged.
    /// - Lazily rasterizes only visible tiles on first paint or zoom change, and evicts distant
    ///   tiles beyond [`MAX_COMMITTED_TILES_PER_STROKE`] to bound VRAM at high zoom.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare(
        &mut self,
        bbox: PageRect,
        rotation: f32,
        prims: &StrokePrimitives,
        color: Rgba,
        origin: Point<Pixels>,
        zoom: f32,
        scale_factor: f32,
        clip_bounds: Option<Bounds<Pixels>>,
    ) -> PreparedTileDraw {
        let mut out = PreparedTileDraw::default();
        if prims.prims.is_empty() {
            return out;
        }
        let Some((sf, px_per_pt)) = sanitize_scale(zoom, scale_factor) else {
            return out;
        };
        let Some((ox_dp, oy_dp)) = snap_origin_dp(origin, sf) else {
            return out;
        };

        // Effective page-space bounds (expanded conservatively if rotated).
        let eff_bbox = if rotation.abs() > 1e-6 {
            let c = bbox.center();
            let half_diag = bbox.width.hypot(bbox.height) * 0.5;
            PageRect {
                x: c.x - half_diag,
                y: c.y - half_diag,
                width: half_diag * 2.0,
                height: half_diag * 2.0,
            }
        } else {
            bbox
        };

        let min_x_dp = (eff_bbox.x * px_per_pt).floor() as i32 - 1;
        let min_y_dp = (eff_bbox.y * px_per_pt).floor() as i32 - 1;
        let max_x_dp = ((eff_bbox.x + eff_bbox.width) * px_per_pt).ceil() as i32 + 1;
        let max_y_dp = ((eff_bbox.y + eff_bbox.height) * px_per_pt).ceil() as i32 + 1;

        // O(1) viewport culling before touching any cache or rasterizer.
        if let Some(clip) = clip_bounds {
            let (vx0, vy0, vx1, vy1) = visible_dp_range(clip, ox_dp, oy_dp, sf);
            if max_x_dp < vx0 || min_x_dp > vx1 || max_y_dp < vy0 || min_y_dp > vy1 {
                out.stats.culled = true;
                return out;
            }
        }

        let bgra = pack_rgba8(color);
        let color_key = pack_rgba_key(bgra);
        let px_bits = px_per_pt.to_bits();
        let rot_bits = rotation.to_bits();

        if self.px_per_pt_bits != px_bits
            || self.color_key != color_key
            || self.rotation_bits != rot_bits
        {
            self.drain_images(&mut out.dropped_images);
            self.px_per_pt_bits = px_bits;
            self.color_key = color_key;
            self.rotation_bits = rot_bits;
        }

        let w_dp = (max_x_dp - min_x_dp).max(1);
        let h_dp = (max_y_dp - min_y_dp).max(1);
        let area_dp = (w_dp as i64) * (h_dp as i64);
        let use_single = matches!(
            self.storage,
            CommittedStorage::Empty | CommittedStorage::Single(_)
        ) && w_dp <= TIGHT_SINGLE_MAX_DIM
            && h_dp <= TIGHT_SINGLE_MAX_DIM
            && area_dp <= TIGHT_SINGLE_MAX_AREA;

        let rot_center = bbox.center();

        if use_single {
            if matches!(self.storage, CommittedStorage::Empty) {
                let mut cov = vec![0u8; (w_dp as usize) * (h_dp as usize)];
                for &raw_prim in &prims.prims {
                    let prim = transform_prim_rotation(raw_prim, rot_center, rotation);
                    stamp_prim_coverage(&mut cov, w_dp, h_dp, min_x_dp, min_y_dp, prim, px_per_pt);
                    out.stats.prims_stamped += 1;
                }
                let image = coverage_to_render_image(&cov, w_dp as u32, h_dp as u32, bgra);
                self.storage = CommittedStorage::Single(SingleRasterTile {
                    min_x_dp,
                    min_y_dp,
                    w_dp,
                    h_dp,
                    image,
                });
                out.stats.tiles_built += 1;
            } else {
                out.stats.tiles_reused += 1;
            }

            if let CommittedStorage::Single(ref s) = self.storage
                && let Some(ref img) = s.image
            {
                let bounds = device_rect_to_logical_bounds(
                    ox_dp, oy_dp, s.min_x_dp, s.min_y_dp, s.w_dp, s.h_dp, sf,
                );
                out.draw_tiles.push((bounds, img.clone()));
                out.stats.tiles_painted = 1;
            }
            out.stats.tiles_dropped = out.dropped_images.len();
            return out;
        }

        // Tiled mode for large strokes or high zoom (lazily rasterizes visible tiles only).
        if !matches!(self.storage, CommittedStorage::Tiled(_)) {
            self.drain_images(&mut out.dropped_images);
            self.storage = CommittedStorage::Tiled(HashMap::new());
        }

        let (vis_x0, vis_y0, vis_x1, vis_y1) = match clip_bounds {
            Some(clip) => {
                let (vx0, vy0, vx1, vy1) = visible_dp_range(clip, ox_dp, oy_dp, sf);
                (
                    min_x_dp.max(vx0),
                    min_y_dp.max(vy0),
                    max_x_dp.min(vx1),
                    max_y_dp.min(vy1),
                )
            }
            None => (min_x_dp, min_y_dp, max_x_dp, max_y_dp),
        };
        if vis_x0 > vis_x1 || vis_y0 > vis_y1 {
            out.stats.culled = true;
            out.stats.tiles_dropped = out.dropped_images.len();
            return out;
        }

        let tx0 = floor_div_tile(vis_x0);
        let tx1 = floor_div_tile(vis_x1);
        let ty0 = floor_div_tile(vis_y0);
        let ty1 = floor_div_tile(vis_y1);

        let CommittedStorage::Tiled(ref mut map) = self.storage else {
            unreachable!();
        };

        let inv_px = 1.0 / px_per_pt;
        let mut scratch_cov: Option<Vec<u8>> = None;

        for ty in ty0..=ty1 {
            let tile_y0 = ty * TILE_PX;
            for tx in tx0..=tx1 {
                let tile_x0 = tx * TILE_PX;
                let key = (tx, ty);
                if let Some(cached) = map.get(&key) {
                    out.stats.tiles_reused += 1;
                    if let Some(img) = cached {
                        let bounds = device_rect_to_logical_bounds(
                            ox_dp, oy_dp, tile_x0, tile_y0, TILE_PX, TILE_PX, sf,
                        );
                        out.draw_tiles.push((bounds, img.clone()));
                        out.stats.tiles_painted += 1;
                    }
                    continue;
                }

                // Query spatial chunks intersecting this tile in page coordinates.
                let pad_pt = 1.5 * inv_px;
                let tile_page_rect = PageRect {
                    x: tile_x0 as f32 * inv_px - pad_pt,
                    y: tile_y0 as f32 * inv_px - pad_pt,
                    width: TILE_PX as f32 * inv_px + pad_pt * 2.0,
                    height: TILE_PX as f32 * inv_px + pad_pt * 2.0,
                };

                let mut hit_any = false;
                if rotation.abs() <= 1e-6 {
                    for chunk in &prims.chunks {
                        if !chunk.bbox.intersects(tile_page_rect) {
                            continue;
                        }
                        for &prim in &prims.prims[chunk.start as usize..chunk.end as usize] {
                            if !prim.bbox().intersects(tile_page_rect) {
                                continue;
                            }
                            let cov = scratch_cov.get_or_insert_with(|| vec![0u8; TILE_LEN]);
                            if !hit_any {
                                cov.fill(0);
                                hit_any = true;
                            }
                            stamp_prim_coverage(
                                cov, TILE_PX, TILE_PX, tile_x0, tile_y0, prim, px_per_pt,
                            );
                            out.stats.prims_stamped += 1;
                        }
                    }
                } else {
                    for &raw_prim in &prims.prims {
                        let prim = transform_prim_rotation(raw_prim, rot_center, rotation);
                        if !prim.bbox().intersects(tile_page_rect) {
                            continue;
                        }
                        let cov = scratch_cov.get_or_insert_with(|| vec![0u8; TILE_LEN]);
                        if !hit_any {
                            cov.fill(0);
                            hit_any = true;
                        }
                        stamp_prim_coverage(
                            cov, TILE_PX, TILE_PX, tile_x0, tile_y0, prim, px_per_pt,
                        );
                        out.stats.prims_stamped += 1;
                    }
                }

                let built = if hit_any {
                    out.stats.tiles_built += 1;
                    coverage_to_render_image(
                        scratch_cov.as_ref().unwrap(),
                        TILE_PX as u32,
                        TILE_PX as u32,
                        bgra,
                    )
                } else {
                    None
                };

                if let Some(ref img) = built {
                    let bounds = device_rect_to_logical_bounds(
                        ox_dp, oy_dp, tile_x0, tile_y0, TILE_PX, TILE_PX, sf,
                    );
                    out.draw_tiles.push((bounds, img.clone()));
                    out.stats.tiles_painted += 1;
                }
                map.insert(key, built);
            }
        }

        // Enforce per-stroke resident tile cap (evict tiles farthest from viewport center).
        let non_empty_count = map.values().filter(|v| v.is_some()).count();
        if non_empty_count > MAX_COMMITTED_TILES_PER_STROKE {
            let cx = (tx0 + tx1) / 2;
            let cy = (ty0 + ty1) / 2;
            let mut candidates: Vec<((i32, i32), i64)> = map
                .iter()
                .filter(|(k, v)| {
                    let (tx, ty) = **k;
                    v.is_some() && (tx < tx0 || tx > tx1 || ty < ty0 || ty > ty1)
                })
                .map(|(&(tx, ty), _)| {
                    let dx = (tx - cx) as i64;
                    let dy = (ty - cy) as i64;
                    ((tx, ty), dx * dx + dy * dy)
                })
                .collect();
            candidates.sort_unstable_by_key(|a| std::cmp::Reverse(a.1));
            let to_evict = non_empty_count.saturating_sub(MAX_COMMITTED_TILES_PER_STROKE);
            for (key, _) in candidates.into_iter().take(to_evict) {
                if let Some(Some(img)) = map.remove(&key) {
                    out.dropped_images.push(img);
                }
            }
        }
        if map.len() > MAX_COMMITTED_TILES_PER_STROKE * 4 {
            map.retain(|&(tx, ty), v| {
                v.is_some() || (tx >= tx0 && tx <= tx1 && ty >= ty0 && ty <= ty1)
            });
        }

        out.stats.tiles_dropped = out.dropped_images.len();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ink::geometry::{IncrementalHighlighterBuilder, IncrementalPenBuilder, StrokePoint};
    use crate::ink::settings::{HighlighterTip, PenMode};
    use crate::input::{PressureCurve, PressureStrength};

    #[test]
    fn self_overlapping_translucent_capsules_never_darken_in_coverage_buffer() {
        // Draw two crossing capsules at alpha = 0.35; verify single-pass and double-crossed
        // interior pixels have identical alpha!
        let prims = [
            RenderPrim::Capsule {
                x0: 10.0,
                y0: 50.0,
                r0: 10.0,
                x1: 110.0,
                y1: 50.0,
                r1: 10.0,
            },
            RenderPrim::Capsule {
                x0: 60.0,
                y0: 10.0,
                r0: 10.0,
                x1: 60.0,
                y1: 110.0,
                r1: 10.0,
            },
        ];
        let mut surface = LiveTiledSurface::new();
        let color = Rgba {
            r: 0.95,
            g: 0.85,
            b: 0.2,
            a: 0.35,
        };
        let draw = surface.sync(
            &prims,
            &[],
            0,
            color,
            point(px(0.0), px(0.0)),
            1.0,
            1.0,
            None,
        );
        assert_eq!(draw.draw_tiles.len(), 1);
        let bytes = draw.draw_tiles[0].1.as_bytes(0).expect("BGRA bytes");
        let alpha_at = |x: usize, y: usize| bytes[(y * TILE_PX as usize + x) * 4 + 3];

        let expected_alpha = (0.35_f32 * 255.0).round() as u8;
        // Single horizontal arm
        assert_eq!(alpha_at(25, 50), expected_alpha);
        // Single vertical arm
        assert_eq!(alpha_at(60, 25), expected_alpha);
        // Self-overlap intersection center: MUST be identical, zero darkening!
        assert_eq!(alpha_at(60, 50), expected_alpha);
        // Outside stroke: fully transparent
        assert_eq!(alpha_at(5, 5), 0);
    }

    #[test]
    fn live_final_frame_matches_committed_frame_pixel_for_pixel() {
        let pts: Vec<StrokePoint> = (0..40)
            .map(|i| {
                StrokePoint::new(
                    20.0 + i as f32 * 4.0,
                    50.0 + (i as f32 * 0.25).sin() * 14.0,
                    0.25 + 0.6 * (i as f32 / 40.0),
                )
            })
            .collect();

        let mut pen = IncrementalPenBuilder::new(
            PenMode::Pressure,
            6.0,
            PressureCurve::Linear,
            PressureStrength::Balanced,
        );
        let mut live_surf = LiveTiledSurface::new();
        let color = Rgba {
            r: 0.2,
            g: 0.3,
            b: 0.9,
            a: 0.6,
        };
        let origin = point(px(10.0), px(15.0));

        // Stream progressively to the final point.
        let mut last_live = PreparedTileDraw::default();
        for len in 1..=pts.len() {
            pen.append_up_to(&pts[..len]);
            let prov: Vec<RenderPrim> = pen.provisional_prim().into_iter().collect();
            last_live = live_surf.sync(
                pen.settled_prims(),
                &prov,
                pen.generation(),
                color,
                origin,
                1.0,
                1.0,
                None,
            );
        }

        // Compare against fresh committed tile rasterization at the exact same grid!
        let (_, prims) = pen.finalize_with_prims();
        let mut fresh_live = LiveTiledSurface::new();
        let committed_equiv = fresh_live.sync(&prims, &[], 0, color, origin, 1.0, 1.0, None);

        assert_eq!(last_live.draw_tiles.len(), committed_equiv.draw_tiles.len());
        let mut live_map: HashMap<(i32, i32), &[u8]> = HashMap::new();
        for (b, img) in &last_live.draw_tiles {
            live_map.insert(
                (f32::from(b.origin.x) as i32, f32::from(b.origin.y) as i32),
                img.as_bytes(0).unwrap(),
            );
        }
        for (b, img) in &committed_equiv.draw_tiles {
            let key = (f32::from(b.origin.x) as i32, f32::from(b.origin.y) as i32);
            assert_eq!(
                live_map.get(&key).copied(),
                Some(img.as_bytes(0).unwrap()),
                "pixel shift detected on tile {key:?}"
            );
        }
    }

    #[test]
    fn incremental_highlighter_matches_batch_for_all_tips() {
        let pts: Vec<StrokePoint> = (0..60)
            .map(|i| {
                StrokePoint::new(
                    15.0 + i as f32 * 3.1,
                    80.0 + (i as f32 * 0.18).sin() * 16.0,
                    0.3 + 0.5 * ((i as f32) * 0.1).sin().abs(),
                )
            })
            .collect();

        for tip in HighlighterTip::ALL {
            for pressure_enabled in [false, true] {
                let mut inc = IncrementalHighlighterBuilder::new(
                    tip,
                    22.0,
                    PressureCurve::Linear,
                    pressure_enabled,
                    PressureStrength::Balanced,
                );
                for len in 1..=pts.len() {
                    inc.append_up_to(&pts[..len]);
                }
                let (inc_cmds, inc_prims) = inc.finalize_with_prims();
                let (batch_cmds, batch_prims) =
                    crate::ink::geometry::build_highlighter_outline_and_prims(
                        &pts,
                        22.0,
                        tip,
                        PressureCurve::Linear,
                        pressure_enabled,
                        PressureStrength::Balanced,
                    );
                assert_eq!(
                    inc_cmds, batch_cmds,
                    "outline mismatch for {tip:?} p={pressure_enabled}"
                );
                assert_eq!(
                    inc_prims, batch_prims,
                    "prim mismatch for {tip:?} p={pressure_enabled}"
                );
            }
        }
    }
}
