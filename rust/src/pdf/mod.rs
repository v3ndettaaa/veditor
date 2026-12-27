//! Read-only PDF engine backed by Hayro.

pub mod navigation;
mod source;
pub mod text;
pub mod tint;

use std::fmt;
use std::path::Path;
use std::sync::Mutex;

use anyhow::{Result, anyhow, bail};
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_syntax::{DecryptionError, LoadPdfError, Pdf as SyntaxPdf, PdfData};
use hayro::kurbo::Affine;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::vello_cpu::peniko::ImageAlphaType;
use hayro::vello_cpu::{Pixmap, RasterizerSettings, RenderContext, Resources, TargetInit};
use hayro::{RenderCache, RenderSettings, render_into};

/// Maximum width or height (in pixels) for a single rendered tile.
const MAX_TILE_DIMENSION: u32 = 8192;
/// Maximum pixel count for a single rendered tile (64 MiB at 4 bytes/pixel).
const MAX_TILE_PIXELS: usize = 16 * 1024 * 1024;
/// Maximum supported scale factor (pixels per PDF point).
const MAX_SCALE: f32 = 256.0;
/// Maximum pixel count for a tile whose rasterizer scratch context is retained for reuse.
const MAX_SCRATCH_PIXELS: usize = 1024 * 1024;
/// Maximum number of tile renders before a retained rasterizer scratch context is reclaimed.
const MAX_SCRATCH_REUSES: u32 = 64;
/// Maximum width or height (in pixels) for a transient single-pass tile cluster.
const MAX_CLUSTER_DIMENSION: u32 = 2048;
/// Maximum pixel count for a transient single-pass tile cluster (8 MiB BGRA).
const MAX_CLUSTER_PIXELS: usize = 2 * 1024 * 1024;
/// Budget of weighted renders before a session-scoped `RenderCache` is recycled.
const MAX_SESSION_CACHE_BUDGET: u32 = 64;
/// Extra cache-budget charge when the raster scale changes (bounds glyph bitmap growth on zoom).
const SCALE_CHANGE_BUDGET_COST: u32 = 8;

/// Error returned when a PDF requires a password or the supplied password is incorrect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PasswordRequired;

impl fmt::Display for PasswordRequired {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PDF requires a password or the provided password is incorrect")
    }
}

impl std::error::Error for PasswordRequired {}

/// Bounded, reusable CPU rasterizer scratch buffers for repeated tile renders.
///
/// Note: `hayro::RenderCache<'a>` cannot be persisted on `Pdf` safely because it
/// borrows `'a` from `SyntaxPdf`, contains non-`Send`/`!Sync` `Rc<RefCell<...>>`,
/// and has no clearing or size-bounding API in `hayro` 0.10. Reusing `vello_cpu`'s
/// `RenderContext` and `Resources` behind a single bounded slot avoids repeated
/// rasterizer buffer allocations across tiles while keeping `Pdf: Send + Sync`
/// and bounding retained memory. Workers that keep a document borrowed across
/// consecutive renders can additionally create a bounded [`RenderSession`] to
/// reuse `RenderCache<'a>` safely without `unsafe` self-references.
struct TileScratch {
    ctx: RenderContext,
    resources: Resources,
    uses: u32,
}

/// Worker-local, bounded rendering session borrowing a [`Pdf`].
///
/// Reuses `hayro::RenderCache<'a>` (parsed fonts, CMaps, ICC color spaces,
/// glyph outlines, and rasterized glyph bitmaps) and `vello_cpu` rasterizer
/// scratch buffers across tiles and consecutive pages, recycling both
/// periodically so memory remains strictly bounded.
pub struct RenderSession<'a> {
    pdf: &'a Pdf,
    cache: RenderCache<'a>,
    scratch: Option<TileScratch>,
    cache_budget_used: u32,
    last_scale_bits: u32,
}

impl<'a> RenderSession<'a> {
    fn new(pdf: &'a Pdf) -> Self {
        Self {
            pdf,
            cache: RenderCache::new(),
            scratch: None,
            cache_budget_used: 0,
            last_scale_bits: 0,
        }
    }

    fn prepare_cache_for_scale(&mut self, scale: f32) {
        let bits = scale.to_bits();
        let charge = if self.last_scale_bits != 0 && self.last_scale_bits != bits {
            SCALE_CHANGE_BUDGET_COST
        } else {
            1
        };
        if self.cache_budget_used.saturating_add(charge) > MAX_SESSION_CACHE_BUDGET {
            self.cache = RenderCache::new();
            self.cache_budget_used = 0;
        }
        self.last_scale_bits = bits;
        self.cache_budget_used = self.cache_budget_used.saturating_add(charge);
    }

    /// Render a single tile while reusing this session's bounded `RenderCache` and scratch.
    pub fn tile(
        &mut self,
        page: usize,
        scale: f32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>> {
        self.prepare_cache_for_scale(scale);
        let mut scratch = self.scratch.take();
        let res = self.pdf.render_tile_into(
            page,
            scale,
            x,
            y,
            (width, height),
            &self.pdf.interpreter_settings,
            &self.cache,
            &mut scratch,
        );
        self.scratch = scratch;
        res
    }

    /// Render a batch of tiles on the same `(page, scale)`.
    ///
    /// When the tiles form a compact contiguous cluster within the bounded
    /// pixel budget (`<= 2048x2048`, `<= 2 MiB*4` = 8 MiB transient BGRA, fill
    /// ratio >= 75%), the union region is rasterized in a single Hayro pass and
    /// sliced into individual tile buffers. This avoids re-decoding full-page
    /// scan images and re-interpreting page streams once per 512×512 tile.
    ///
    /// Otherwise tiles are rendered sequentially sharing this session's
    /// `RenderCache`, stopping early if `is_cancelled()` becomes `true`.
    pub fn render_page_tiles(
        &mut self,
        page: usize,
        scale: f32,
        rects: &[(u32, u32, u32, u32)],
        mut is_cancelled: impl FnMut() -> bool,
    ) -> Vec<Result<Vec<u8>>> {
        if rects.is_empty() || is_cancelled() {
            return Vec::new();
        }
        if rects.len() == 1 {
            let (x, y, w, h) = rects[0];
            return vec![self.tile(page, scale, x, y, w, h)];
        }

        if let Some((bx, by, bw, bh)) = self.pdf.cluster_bounds(page, scale, rects) {
            if is_cancelled() {
                return Vec::new();
            }
            if let Ok(cluster) = self.tile(page, scale, bx, by, bw, bh) {
                let mut out = Vec::with_capacity(rects.len());
                for &(x, y, w, h) in rects {
                    out.push(Ok(slice_bgra_tile(&cluster, bw, x - bx, y - by, w, h)));
                }
                return out;
            }
        }

        let mut out = Vec::with_capacity(rects.len());
        for &(x, y, w, h) in rects {
            if is_cancelled() {
                break;
            }
            out.push(self.tile(page, scale, x, y, w, h));
        }
        out
    }
}

/// Immutable, read-only PDF document handle.
pub struct Pdf {
    inner: SyntaxPdf,
    sizes: Vec<(f32, f32)>,
    interpreter_settings: InterpreterSettings,
    render_settings: RenderSettings,
    scratch: Mutex<Option<TileScratch>>,
    backing: source::Backing,
}

impl fmt::Debug for Pdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pdf")
            .field("page_count", &self.sizes.len())
            .field("backing", &self.backing)
            .finish()
    }
}

impl Pdf {
    /// Open a PDF file from disk in read-only mode without mutating the source file.
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with_password(path, "")
    }

    /// Open a PDF file from disk in read-only mode using the provided password.
    ///
    /// Large regular files (> 25 MiB) are snapshotted into a process-private,
    /// immutable, read-only memory-mapped temporary file on local disk so
    /// untouched pages do not occupy anonymous heap memory and external edits or
    /// truncation of the original file cannot cause crashes or UB. Smaller files
    /// (and fallback cases) are loaded into a single pre-sized buffer without
    /// duplication.
    ///
    /// Returns an error matching `err.is::<PasswordRequired>()` when the document
    /// requires a password or the supplied password is incorrect. Never logs passwords.
    pub fn open_with_password(path: &Path, password: &str) -> Result<Self> {
        let loaded = source::load_pdf(path)?;
        Self::from_data_with_password(loaded.data, loaded.backing, password).map_err(|err| {
            if err.is::<PasswordRequired>() {
                err
            } else {
                err.context(format!("failed to parse PDF file '{}'", path.display()))
            }
        })
    }

    #[cfg(test)]
    fn open_with_source_options(
        path: &Path,
        password: &str,
        large_threshold: u64,
        snapshot_dir: Option<&Path>,
    ) -> Result<Self> {
        let loaded = source::load_pdf_with_options(path, large_threshold, snapshot_dir)?;
        Self::from_data_with_password(loaded.data, loaded.backing, password).map_err(|err| {
            if err.is::<PasswordRequired>() {
                err
            } else {
                err.context(format!("failed to parse PDF file '{}'", path.display()))
            }
        })
    }

    #[cfg(test)]
    fn from_bytes(bytes: Vec<u8>) -> Result<Self> {
        Self::from_data_with_password(PdfData::from(bytes), source::Backing::Memory, "")
    }

    fn from_data_with_password(
        data: PdfData,
        backing: source::Backing,
        password: &str,
    ) -> Result<Self> {
        let inner = SyntaxPdf::new_with_password(data, password).map_err(|err| match err {
            LoadPdfError::Decryption(DecryptionError::PasswordProtected) => {
                anyhow::Error::new(PasswordRequired)
            }
            LoadPdfError::Decryption(dec) => anyhow!("failed to decrypt PDF: {dec}"),
            LoadPdfError::Invalid => anyhow!("invalid or corrupted PDF"),
        })?;
        let sizes = inner
            .pages()
            .iter()
            .map(|page| page.render_dimensions())
            .collect();

        Ok(Self {
            inner,
            sizes,
            interpreter_settings: InterpreterSettings::default(),
            render_settings: RenderSettings::default(),
            scratch: Mutex::new(None),
            backing,
        })
    }

    /// Returns `true` when this document's bytes are backed by a private
    /// OS-paged disk snapshot rather than a full in-memory buffer.
    pub fn is_file_backed(&self) -> bool {
        self.backing == source::Backing::FileSnapshot
    }

    /// Create a worker-local [`RenderSession`] that reuses Hayro's font/glyph
    /// `RenderCache` and rasterizer scratch across consecutive tile renders.
    pub fn render_session(&self) -> RenderSession<'_> {
        RenderSession::new(self)
    }

    /// Displayed page sizes in PDF points after crop-box intersection and page rotation.
    pub fn sizes(&self) -> &[(f32, f32)] {
        &self.sizes
    }

    /// Render a clipped tile of `page` (0-based) at `scale` (pixels per PDF point).
    ///
    /// `(x, y)` is the tile top-left offset in scaled pixels relative to the displayed page
    /// top-left. Returns `width * height * 4` bytes of opaque white-composited BGRA pixels
    /// compatible with GPUI `RenderImage`.
    pub fn tile(
        &self,
        page: usize,
        scale: f32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>> {
        self.render_tile_with(
            page,
            scale,
            x,
            y,
            (width, height),
            &self.interpreter_settings,
        )
    }

    fn render_tile_with(
        &self,
        page: usize,
        scale: f32,
        x: u32,
        y: u32,
        dims: (u32, u32),
        interpreter_settings: &InterpreterSettings,
    ) -> Result<Vec<u8>> {
        let cache = RenderCache::new();
        let mut scratch = self
            .scratch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let result = self.render_tile_into(
            page,
            scale,
            x,
            y,
            dims,
            interpreter_settings,
            &cache,
            &mut scratch,
        );
        if let Some(s) = scratch {
            let mut slot = self
                .scratch
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if slot.is_none() {
                *slot = Some(s);
            }
        }
        result
    }

    fn validate_tile(
        &self,
        page: usize,
        scale: f32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) -> Result<(u16, u16, usize, usize)> {
        let (page_w, page_h) = *self.sizes.get(page).ok_or_else(|| {
            anyhow!(
                "page index {page} out of bounds for document with {} pages",
                self.sizes.len()
            )
        })?;

        if !scale.is_finite() || scale <= 0.0 || scale > MAX_SCALE {
            bail!("invalid render scale {scale}: expected finite value in (0, {MAX_SCALE}]");
        }

        if width == 0 || height == 0 {
            bail!("tile dimensions must be non-zero, got {width}x{height}");
        }

        if width > MAX_TILE_DIMENSION || height > MAX_TILE_DIMENSION {
            bail!(
                "tile dimensions {width}x{height} exceed maximum {MAX_TILE_DIMENSION}x{MAX_TILE_DIMENSION}"
            );
        }

        let pixel_count = (width as usize)
            .checked_mul(height as usize)
            .ok_or_else(|| anyhow!("tile pixel count overflow for {width}x{height}"))?;

        if pixel_count > MAX_TILE_PIXELS {
            bail!(
                "tile pixel count {pixel_count} exceeds bounded limit of {MAX_TILE_PIXELS} pixels"
            );
        }

        let expected_bytes = pixel_count
            .checked_mul(4)
            .ok_or_else(|| anyhow!("tile byte size overflow for {width}x{height}"))?;

        let _ = x
            .checked_add(width)
            .ok_or_else(|| anyhow!("tile horizontal extent overflow: x={x}, width={width}"))?;
        let _ = y
            .checked_add(height)
            .ok_or_else(|| anyhow!("tile vertical extent overflow: y={y}, height={height}"))?;

        let scaled_w = (f64::from(page_w) * f64::from(scale)).ceil().max(1.0);
        let scaled_h = (f64::from(page_h) * f64::from(scale)).ceil().max(1.0);

        if f64::from(x) >= scaled_w || f64::from(y) >= scaled_h {
            bail!("tile origin ({x}, {y}) is outside scaled page bounds ({scaled_w}x{scaled_h})");
        }

        let tile_w = u16::try_from(width)
            .map_err(|_| anyhow!("tile width {width} exceeds u16 rasterizer limit"))?;
        let tile_h = u16::try_from(height)
            .map_err(|_| anyhow!("tile height {height} exceeds u16 rasterizer limit"))?;

        Ok((tile_w, tile_h, pixel_count, expected_bytes))
    }

    fn cluster_bounds(
        &self,
        page: usize,
        scale: f32,
        rects: &[(u32, u32, u32, u32)],
    ) -> Option<(u32, u32, u32, u32)> {
        if rects.len() < 2 {
            return None;
        }
        let mut bx0 = u32::MAX;
        let mut by0 = u32::MAX;
        let mut bx1 = 0u32;
        let mut by1 = 0u32;
        let mut sum_pixels = 0usize;

        for &(x, y, w, h) in rects {
            let (_, _, px, _) = self.validate_tile(page, scale, x, y, w, h).ok()?;
            let rx1 = x.checked_add(w)?;
            let ry1 = y.checked_add(h)?;
            bx0 = bx0.min(x);
            by0 = by0.min(y);
            bx1 = bx1.max(rx1);
            by1 = by1.max(ry1);
            sum_pixels = sum_pixels.checked_add(px)?;
        }

        let bw = bx1.checked_sub(bx0)?;
        let bh = by1.checked_sub(by0)?;
        if bw == 0 || bh == 0 || bw > MAX_CLUSTER_DIMENSION || bh > MAX_CLUSTER_DIMENSION {
            return None;
        }
        let bbox_pixels = (bw as usize).checked_mul(bh as usize)?;
        if bbox_pixels > MAX_CLUSTER_PIXELS {
            return None;
        }
        // Only merge into a single pass when tiles cover >= 75% of the union box.
        if sum_pixels.saturating_mul(4) < bbox_pixels.saturating_mul(3) {
            return None;
        }
        // Ensure cluster origin/size itself passes tile validation.
        self.validate_tile(page, scale, bx0, by0, bw, bh).ok()?;
        Some((bx0, by0, bw, bh))
    }

    #[allow(clippy::too_many_arguments)]
    fn render_tile_into<'a>(
        &'a self,
        page: usize,
        scale: f32,
        x: u32,
        y: u32,
        (width, height): (u32, u32),
        interpreter_settings: &InterpreterSettings,
        cache: &RenderCache<'a>,
        scratch_slot: &mut Option<TileScratch>,
    ) -> Result<Vec<u8>> {
        let (tile_w, tile_h, pixel_count, expected_bytes) =
            self.validate_tile(page, scale, x, y, width, height)?;

        let pdf_page = self
            .inner
            .pages()
            .get(page)
            .ok_or_else(|| anyhow!("page index {page} missing from parsed document"))?;

        let transform = Affine::translate((-f64::from(x), -f64::from(y)))
            * Affine::scale(f64::from(scale))
            * pdf_page.initial_transform(true).to_kurbo();

        let reuse_scratch = pixel_count <= MAX_SCRATCH_PIXELS;
        let mut scratch = if reuse_scratch {
            scratch_slot
                .take()
                .map(|mut s| {
                    s.ctx.reset_and_resize(tile_w, tile_h);
                    s
                })
                .unwrap_or_else(|| TileScratch {
                    ctx: RenderContext::new(tile_w, tile_h),
                    resources: Resources::default(),
                    uses: 0,
                })
        } else {
            TileScratch {
                ctx: RenderContext::new(tile_w, tile_h),
                resources: Resources::default(),
                uses: 0,
            }
        };

        render_into(
            pdf_page,
            cache,
            interpreter_settings,
            &self.render_settings,
            &mut scratch.ctx,
            transform,
        );
        scratch.ctx.flush();

        let mut pixmap = Pixmap::new(tile_w, tile_h);
        scratch.ctx.render_with(
            &mut pixmap,
            &mut scratch.resources,
            RasterizerSettings {
                target_init: TargetInit::Clear(WHITE),
                ..Default::default()
            },
        );

        if reuse_scratch {
            scratch.uses = scratch.uses.saturating_add(1);
            if scratch.uses < MAX_SCRATCH_REUSES {
                *scratch_slot = Some(scratch);
            }
        }

        let mut bytes = pixmap.take_rgba8(ImageAlphaType::AlphaPremultiplied);
        debug_assert_eq!(bytes.len(), expected_bytes);
        premul_rgba_to_opaque_white_bgra(&mut bytes);
        Ok(bytes)
    }
}

/// Extract a sub-rectangle `(dx, dy, w, h)` from a `cluster_w`-wide BGRA8 buffer.
fn slice_bgra_tile(cluster: &[u8], cluster_w: u32, dx: u32, dy: u32, w: u32, h: u32) -> Vec<u8> {
    let row_bytes = (w as usize) * 4;
    let src_stride = (cluster_w as usize) * 4;
    let x_off = (dx as usize) * 4;
    let mut out = vec![0u8; row_bytes * (h as usize)];
    for row in 0..(h as usize) {
        let src_start = (dy as usize + row) * src_stride + x_off;
        let dst_start = row * row_bytes;
        out[dst_start..dst_start + row_bytes]
            .copy_from_slice(&cluster[src_start..src_start + row_bytes]);
    }
    out
}

/// Convert premultiplied RGBA8 pixels in-place into opaque white-composited BGRA8 pixels.
///
/// Branchless inner loop so LLVM auto-vectorizes the channel swap and white blend.
fn premul_rgba_to_opaque_white_bgra(bytes: &mut [u8]) {
    for px in bytes.as_chunks_mut::<4>().0 {
        let r = px[0];
        let g = px[1];
        let b = px[2];
        let inv_a = 255 - px[3];
        px[0] = b.saturating_add(inv_a);
        px[1] = g.saturating_add(inv_a);
        px[2] = r.saturating_add(inv_a);
        px[3] = 255;
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use hayro::hayro_interpret::RenderContent;
    use hayro::{PixmapSettings, render};
    use image::RgbaImage;

    use super::*;

    fn ink_pdf_path() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("reference")
            .join("ink.pdf")
    }

    fn pixel_at(buf: &[u8], stride_px: u32, x: u32, y: u32) -> [u8; 4] {
        let idx = ((y as usize) * (stride_px as usize) + (x as usize)) * 4;
        [buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 3]]
    }

    fn assert_subtile_matches_full(
        full: &[u8],
        full_w: u32,
        tile: &[u8],
        tile_w: u32,
        (x, y): (u32, u32),
        (check_w, check_h): (u32, u32),
        max_channel_delta: u8,
    ) {
        for dy in 0..check_h {
            for dx in 0..check_w {
                let expected = pixel_at(full, full_w, x + dx, y + dy);
                let actual = pixel_at(tile, tile_w, dx, dy);
                assert_eq!(actual[3], 255, "alpha must be opaque at ({dx}, {dy})");
                for c in 0..4 {
                    let diff = expected[c].abs_diff(actual[c]);
                    assert!(
                        diff <= max_channel_delta,
                        "pixel mismatch at tile ({dx}, {dy}) / full ({}, {}): expected {expected:?}, got {actual:?}",
                        x + dx,
                        y + dy
                    );
                }
            }
        }
    }

    fn build_minimal_pdf(objects: &[String]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::with_capacity(objects.len());

        for (idx, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            let obj_num = idx + 1;
            out.extend_from_slice(format!("{obj_num} 0 obj\n{body}\nendobj\n").as_bytes());
        }

        let xref_offset = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn pdf_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Pdf>();
    }

    #[test]
    fn open_and_sizes_ink_pdf() {
        let path = ink_pdf_path();
        let bytes_before = std::fs::read(&path).expect("fixture ink.pdf should be readable");

        let pdf = Pdf::open(&path).expect("ink.pdf should open read-only");
        assert_eq!(
            pdf.sizes(),
            &[(612.0, 792.0), (612.0, 792.0), (612.0, 792.0)]
        );

        let bytes_after = std::fs::read(&path).expect("fixture ink.pdf should remain readable");
        assert_eq!(bytes_before, bytes_after, "open must never mutate the PDF");
    }

    #[test]
    fn ink_annotation_rendered_exactly_once_and_bgra_opaque() {
        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");

        // The native pen stroke in rust/reference/ink.pdf lies in PDF rect
        // [241.80, 490.99, 427.33, 540.51] -> display top-left [241.80, 251.49, 427.33, 301.01].
        let (tx, ty, tw, th) = (236, 244, 200, 64);
        let tile = pdf
            .tile(0, 1.0, tx, ty, tw, th)
            .expect("ink region tile should render");

        assert_eq!(tile.len(), (tw as usize) * (th as usize) * 4);
        assert!(
            RgbaImage::from_raw(tw, th, tile.clone()).is_some(),
            "tile bytes must match GPUI RenderImage buffer dimensions"
        );
        assert!(
            tile.as_chunks::<4>().0.iter().all(|px| px[3] == 255),
            "all tile pixels must be opaque"
        );
        assert_eq!(pixel_at(&tile, tw, 0, 0), [255, 255, 255, 255]);

        // Stroke color is RGB ~(79, 70, 229) -> BGRA ~(229, 70, 79, 255).
        let mut indigo_pixels = 0usize;
        for px in tile.as_chunks::<4>().0.iter() {
            let [b, g, r, a] = [px[0], px[1], px[2], px[3]];
            assert_eq!(a, 255);
            if b > r.saturating_add(80) && b > g.saturating_add(80) {
                indigo_pixels += 1;
            }
        }
        assert!(
            (200..=1500).contains(&indigo_pixels),
            "expected a single 3pt native pen stroke, found {indigo_pixels} indigo pixels"
        );

        // Verify stroke passes through midpoint ~(334, 276) in display coordinates.
        let mid_x = 334 - tx;
        let mid_y = 276 - ty;
        let mut found_midpoint_stroke = false;
        for dy in mid_y.saturating_sub(2)..=(mid_y + 2).min(th - 1) {
            for dx in mid_x.saturating_sub(2)..=(mid_x + 2).min(tw - 1) {
                let [b, g, r, a] = pixel_at(&tile, tw, dx, dy);
                if b >= 200 && g <= 100 && r <= 110 && a == 255 {
                    found_midpoint_stroke = true;
                }
            }
        }
        assert!(
            found_midpoint_stroke,
            "expected indigo BGRA stroke near display midpoint (334, 276)"
        );

        // Rendering only page content without annotations leaves this region pure white,
        // confirming the stroke is not duplicated in the page content stream.
        let page_only_settings = InterpreterSettings {
            render_content: RenderContent::PAGE,
            ..InterpreterSettings::default()
        };
        let page_only = pdf
            .render_tile_with(0, 1.0, tx, ty, (tw, th), &page_only_settings)
            .expect("page-only render should succeed");
        assert!(
            page_only
                .as_chunks::<4>()
                .0
                .iter()
                .all(|px| *px == [255, 255, 255, 255]),
            "stroke must come exclusively from the annotation appearance stream"
        );

        // Compare pixel-for-pixel against a direct single-pass hayro::render of page 0.
        let reference_cache = RenderCache::new();
        let reference_pixmap = render(
            &pdf.inner.pages()[0],
            &reference_cache,
            &InterpreterSettings::default(),
            &RenderSettings::default(),
            &PixmapSettings {
                x_scale: 1.0,
                y_scale: 1.0,
                bg_color: WHITE,
            },
        );
        let mut reference_bgra = reference_pixmap.take_rgba8(ImageAlphaType::AlphaPremultiplied);
        premul_rgba_to_opaque_white_bgra(&mut reference_bgra);
        assert_subtile_matches_full(&reference_bgra, 612, &tile, tw, (tx, ty), (tw, th), 1);

        // Pages 1 and 2 have no annotations and must remain white in the same region.
        for other_page in [1, 2] {
            let other = pdf
                .tile(other_page, 1.0, tx, ty, tw, th)
                .expect("non-annotated page tile should render");
            assert!(
                other
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .all(|px| *px == [255, 255, 255, 255]),
                "page {other_page} should have no ink stroke"
            );
        }
    }

    #[test]
    fn semi_transparent_annotation_composited_once_over_white() {
        let stream_body = b"/GS gs 1 0 0 rg 10 10 80 80 re f\n";
        let pdf_bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 100 100 ] /Annots [ 4 0 R ] >>"
                .to_string(),
            "<< /Type /Annot /Subtype /Ink /Rect [ 10 10 90 90 ] /F 4 /AP << /N 5 0 R >> >>"
                .to_string(),
            format!(
                "<< /Type /XObject /Subtype /Form /BBox [ 10 10 90 90 ] /Resources << /ExtGState << /GS << /Type /ExtGState /ca 0.5 /CA 0.5 >> >> >> /Length {} >>\nstream\n{}endstream",
                stream_body.len(),
                std::str::from_utf8(stream_body).expect("ASCII PDF stream"),
            ),
        ]);

        let pdf = Pdf::from_bytes(pdf_bytes).expect("synthetic annotation PDF should parse");
        let tile = pdf
            .tile(0, 1.0, 0, 0, 100, 100)
            .expect("synthetic page should render");

        // Outside the annotation stays opaque white.
        assert_eq!(pixel_at(&tile, 100, 2, 2), [255, 255, 255, 255]);

        // 50% red composited once over white yields RGB ~(255, 128, 128) -> BGRA ~(128, 128, 255, 255).
        // Double-painting would darken B/G to ~64.
        let [b, g, r, a] = pixel_at(&tile, 100, 50, 50);
        assert_eq!(a, 255);
        assert_eq!(r, 255);
        assert!(
            (124..=132).contains(&g) && (124..=132).contains(&b),
            "expected single-pass 50% red over white BGRA ~(128, 128, 255, 255), got [{b}, {g}, {r}, {a}]"
        );
    }

    #[test]
    fn subtiles_match_full_render_and_scaled_coordinates() {
        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");
        let full = pdf
            .tile(0, 1.0, 0, 0, 612, 792)
            .expect("full page tile should render");

        // Subtile covering "Page 1" text at top-left.
        let text_tile = pdf
            .tile(0, 1.0, 32, 24, 120, 48)
            .expect("text subtile should render");
        assert!(
            text_tile
                .as_chunks::<4>()
                .0
                .iter()
                .any(|px| px[0] < 64 && px[1] < 64 && px[2] < 64 && px[3] == 255),
            "expected dark text pixels for 'Page 1'"
        );
        assert_subtile_matches_full(&full, 612, &text_tile, 120, (32, 24), (120, 48), 1);

        // Odd-offset subtile intersecting the pen stroke.
        let ink_sub = pdf
            .tile(0, 1.0, 241, 251, 185, 51)
            .expect("odd-offset ink subtile should render");
        assert_subtile_matches_full(&full, 612, &ink_sub, 185, (241, 251), (185, 51), 1);

        // Edge tile extending past the page bounds: in-page part matches full render,
        // overhang stays opaque white.
        let edge = pdf
            .tile(0, 1.0, 550, 730, 100, 100)
            .expect("overhanging edge tile should render");
        assert_subtile_matches_full(&full, 612, &edge, 100, (550, 730), (62, 62), 1);
        for dy in 0..100 {
            for dx in 0..100 {
                if dx >= 62 || dy >= 62 {
                    assert_eq!(
                        pixel_at(&edge, 100, dx, dy),
                        [255, 255, 255, 255],
                        "overhang pixel ({dx}, {dy}) must remain opaque white"
                    );
                }
            }
        }

        // Scaled 2x subtile around the pen stroke midpoint ~(668, 552).
        let big_2x = pdf
            .tile(0, 2.0, 536, 436, 256, 256)
            .expect("2x parent tile should render");
        let sub_2x = pdf
            .tile(0, 2.0, 600, 500, 128, 128)
            .expect("2x subtile should render");
        assert!(
            sub_2x
                .as_chunks::<4>()
                .0
                .iter()
                .any(|px| px[0] >= 200 && px[1] <= 100 && px[2] <= 110 && px[3] == 255),
            "expected indigo stroke in 2x scaled subtile"
        );
        assert_subtile_matches_full(&big_2x, 256, &sub_2x, 128, (64, 64), (128, 128), 1);
    }

    #[test]
    fn sizes_and_tile_respect_crop_and_rotation() {
        let stream_body = b"0 1 0 rg 0 0 40 40 re f\n1 0 0 rg 50 100 50 50 re f\n";
        let pdf_bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] /CropBox [ 50 100 350 500 ] /Rotate 90 /Contents 4 0 R >>"
                .to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream_body.len(),
                std::str::from_utf8(stream_body).expect("ASCII PDF stream"),
            ),
        ]);

        let pdf = Pdf::from_bytes(pdf_bytes).expect("cropped/rotated PDF should parse");
        assert_eq!(pdf.sizes(), &[(400.0, 300.0)]);

        // PDF [50..100, 100..150] (bottom-left of crop box) rotates 90 deg CW to top-left [0..50, 0..50].
        let top_left = pdf
            .tile(0, 1.0, 0, 0, 60, 60)
            .expect("rotated top-left tile should render");
        assert_eq!(pixel_at(&top_left, 60, 25, 25), [0, 0, 255, 255]);
        assert_eq!(pixel_at(&top_left, 60, 55, 55), [255, 255, 255, 255]);

        // Outside-crop green rect [0..40, 0..40] must remain clipped away.
        let bottom_right = pdf
            .tile(0, 1.0, 350, 250, 50, 50)
            .expect("rotated bottom-right tile should render");
        assert!(
            bottom_right
                .as_chunks::<4>()
                .0
                .iter()
                .all(|px| *px == [255, 255, 255, 255])
        );
    }

    #[test]
    fn invalid_requests_rejected() {
        assert!(Pdf::open(Path::new("/nonexistent/veditor-missing.pdf")).is_err());
        assert!(Pdf::from_bytes(Vec::new()).is_err());
        assert!(Pdf::from_bytes(b"not a valid pdf".to_vec()).is_err());

        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");

        // Invalid page indices.
        assert!(pdf.tile(3, 1.0, 0, 0, 64, 64).is_err());
        assert!(pdf.tile(usize::MAX, 1.0, 0, 0, 64, 64).is_err());

        // Invalid scale values.
        for bad_scale in [
            0.0,
            -1.0,
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            1000.0,
        ] {
            assert!(
                pdf.tile(0, bad_scale, 0, 0, 64, 64).is_err(),
                "scale {bad_scale} should be rejected"
            );
        }

        // Zero or oversized tile dimensions (bounded allocation).
        assert!(pdf.tile(0, 1.0, 0, 0, 0, 64).is_err());
        assert!(pdf.tile(0, 1.0, 0, 0, 64, 0).is_err());
        assert!(pdf.tile(0, 1.0, 0, 0, MAX_TILE_DIMENSION + 1, 64).is_err());
        assert!(pdf.tile(0, 1.0, 0, 0, 64, MAX_TILE_DIMENSION + 1).is_err());
        assert!(pdf.tile(0, 1.0, 0, 0, 8192, 8192).is_err());
        assert!(pdf.tile(0, 1.0, 0, 0, u32::MAX, u32::MAX).is_err());

        // Tile origin outside scaled page bounds or overflowing coordinates.
        assert!(pdf.tile(0, 1.0, 612, 0, 64, 64).is_err());
        assert!(pdf.tile(0, 1.0, 0, 792, 64, 64).is_err());
        assert!(pdf.tile(0, 1.0, u32::MAX, 0, 1, 1).is_err());
    }

    // Produced with qpdf --encrypt test123 owner456 256 -- navigation.pdf locked.pdf
    #[test]
    fn password_protected_pdf_requires_password_and_opens_with_correct_password() {
        let path = ink_pdf_path().with_file_name("locked.pdf");

        // Missing password (Pdf::open uses empty password) -> PasswordRequired.
        let missing_err = Pdf::open(&path).expect_err("empty password must fail");
        assert!(
            missing_err.is::<PasswordRequired>(),
            "expected PasswordRequired, got: {missing_err:#}"
        );

        // Wrong password -> PasswordRequired and error text must not leak the password.
        let wrong_secret = "super-wrong-password-12345";
        let wrong_err =
            Pdf::open_with_password(&path, wrong_secret).expect_err("wrong password must fail");
        assert!(
            wrong_err.is::<PasswordRequired>(),
            "expected PasswordRequired, got: {wrong_err:#}"
        );
        assert!(!format!("{wrong_err:#}").contains(wrong_secret));
        assert!(!format!("{wrong_err:?}").contains(wrong_secret));

        let original = Pdf::open(&ink_pdf_path().with_file_name("navigation.pdf")).unwrap();
        let expected = original.tile(0, 1., 60, 100, 310, 90).unwrap();
        assert!(expected.iter().any(|&v| v != 255));
        for password in ["test123", "owner456"] {
            let pdf = Pdf::open_with_password(&path, password).unwrap();
            assert_eq!(pdf.sizes(), original.sizes());
            assert_eq!(pdf.tile(0, 1., 60, 100, 310, 90).unwrap(), expected);
        }
    }

    #[test]
    fn repeated_tile_renders_with_bounded_scratch_stay_consistent() {
        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");
        let baseline = pdf
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("baseline tile should render");

        // Exercise scratch reuse across same-size, resized, and > MAX_SCRATCH_REUSES renders.
        for i in 0..(MAX_SCRATCH_REUSES + 4) {
            if i % 3 == 0 {
                let _ = pdf
                    .tile(0, 1.0, 32, 24, 120, 48)
                    .expect("resized tile should render");
            }
            let again = pdf
                .tile(0, 1.0, 236, 244, 200, 64)
                .expect("repeated tile should render");
            assert_eq!(again, baseline, "tile mismatch on iteration {i}");
        }

        // Scratch slot must remain bounded (never retained for tiles > MAX_SCRATCH_PIXELS).
        let _ = pdf
            .tile(0, 2.0, 0, 0, 1025, 1025)
            .expect("oversized tile should still render");
        let post_large = pdf
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("post-oversized tile should render");
        assert_eq!(post_large, baseline);
    }

    #[test]
    fn file_backed_snapshot_survives_source_overwrite_truncation_and_deletion() {
        let dir = tempfile::tempdir().expect("temp dir");
        let src_path = dir.path().join("mutable-source.pdf");
        let raw = std::fs::read(ink_pdf_path()).expect("read ink.pdf");
        std::fs::write(&src_path, &raw).expect("write temp source");

        // Force snapshot path with threshold = 0 so this exercises the exact
        // private immutable snapshot + read-only mmap code path.
        let pdf = Pdf::open_with_source_options(&src_path, "", 0, None)
            .expect("snapshot open should succeed");
        let baseline = Pdf::open(&ink_pdf_path())
            .expect("baseline ink.pdf")
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("baseline tile");

        #[cfg(any(target_os = "linux", windows))]
        assert!(
            pdf.is_file_backed(),
            "expected file-backed snapshot on Linux/Windows when local disk dir is available"
        );

        // 1. Overwrite the original file with garbage bytes.
        std::fs::write(&src_path, vec![0xAAu8; raw.len()]).expect("overwrite source");
        let after_overwrite = pdf
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("tile after source overwrite");
        assert_eq!(after_overwrite, baseline);

        // 2. Truncate the original file to 0 bytes (would SIGBUS on raw mmap!).
        std::fs::write(&src_path, b"").expect("truncate source");
        let after_truncate = pdf
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("tile after source truncation");
        assert_eq!(after_truncate, baseline);

        // 3. Delete the original file completely.
        std::fs::remove_file(&src_path).expect("remove source");
        let after_delete = pdf
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("tile after source deletion");
        assert_eq!(after_delete, baseline);
    }

    #[test]
    fn large_file_over_25mib_uses_file_backed_snapshot_and_fallback_works() {
        let dir = tempfile::tempdir().expect("temp dir");
        let big_path = dir.path().join("over-25mib.pdf");

        // Build a valid PDF larger than 25 MiB by appending a PDF comment padding
        // before the xref/startxref inside an object stream, keeping parsing O(1).
        let stream_body = b"1 0 0 rg 10 10 80 80 re f\n";
        let pad_len = (source::LARGE_FILE_THRESHOLD as usize) + 64 * 1024;
        let mut big_bytes = Vec::with_capacity(pad_len + 4096);
        big_bytes.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::new();
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 100 100 ] /Contents 4 0 R >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream_body.len(),
                std::str::from_utf8(stream_body).unwrap(),
            ),
        ];
        for (idx, body) in objects.iter().enumerate() {
            offsets.push(big_bytes.len());
            big_bytes.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", idx + 1).as_bytes());
        }
        // Add an unreferenced large binary padding stream object (>25 MiB) so
        // the PDF stays structurally valid while untouched stream bytes remain
        // unmapped/unfaulted until accessed.
        offsets.push(big_bytes.len());
        big_bytes
            .extend_from_slice(format!("5 0 obj\n<< /Length {pad_len} >>\nstream\n").as_bytes());
        big_bytes.resize(big_bytes.len() + pad_len, b'0');
        big_bytes.extend_from_slice(b"\nendstream\nendobj\n");

        let xref_offset = big_bytes.len();
        big_bytes.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
        big_bytes.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets {
            big_bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        big_bytes.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                offsets.len() + 1
            )
            .as_bytes(),
        );
        assert!(big_bytes.len() as u64 > source::LARGE_FILE_THRESHOLD);
        std::fs::write(&big_path, &big_bytes).expect("write >25MiB synthetic PDF");
        drop(big_bytes);

        let pdf = Pdf::open(&big_path).expect(">25MiB PDF should open");
        #[cfg(any(target_os = "linux", windows))]
        assert!(
            pdf.is_file_backed(),
            "PDF larger than 25 MiB must use file-backed immutable snapshot"
        );
        assert_eq!(pdf.sizes(), &[(100.0, 100.0)]);
        let tile = pdf.tile(0, 1.0, 0, 0, 100, 100).expect("render >25MiB PDF");
        assert_eq!(pixel_at(&tile, 100, 50, 50), [0, 0, 255, 255]);

        // Verify safe fallback to single memory buffer when snapshot dir is unusable
        // (passing a regular file path as snapshot directory cannot create a dir).
        let not_a_dir = dir.path().join("blocker-file");
        std::fs::write(&not_a_dir, b"x").expect("write blocker");
        let fallback = Pdf::open_with_source_options(&ink_pdf_path(), "", 0, Some(&not_a_dir))
            .expect("fallback to memory buffer must succeed");
        assert!(!fallback.is_file_backed());
        assert_eq!(
            fallback.sizes(),
            &[(612.0, 792.0), (612.0, 792.0), (612.0, 792.0)]
        );
        let fallback_tile = fallback
            .tile(0, 1.0, 236, 244, 200, 64)
            .expect("fallback tile");
        assert_eq!(
            fallback_tile,
            Pdf::open(&ink_pdf_path())
                .unwrap()
                .tile(0, 1.0, 236, 244, 200, 64)
                .unwrap()
        );
    }

    #[test]
    fn render_session_cluster_batch_matches_individual_tiles_and_respects_cancel() {
        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf");
        let mut session = pdf.render_session();

        // 2x2 contiguous 512x512 grid at 1.5x scale (fits within 2048x2048 & 2MP cluster).
        let scale = 1.5_f32;
        let pw = (612.0 * scale).ceil() as u32;
        let ph = (792.0 * scale).ceil() as u32;
        let rects = [
            (0, 0, 512, 512),
            (512, 0, pw - 512, 512),
            (0, 512, 512, 512),
            (512, 512, pw - 512, 512),
            (0, 1024, 512, ph - 1024),
            (512, 1024, pw - 512, ph - 1024),
        ];
        assert!(
            pdf.cluster_bounds(0, scale, &rects).is_some(),
            "contiguous 1.5x page tiles should coalesce into single cluster pass"
        );
        let batched = session.render_page_tiles(0, scale, &rects, || false);
        assert_eq!(batched.len(), rects.len());
        for (rect, res) in rects.iter().zip(batched) {
            let actual = res.expect("batched tile ok");
            let expected = pdf
                .tile(0, scale, rect.0, rect.1, rect.2, rect.3)
                .expect("individual tile ok");
            assert_subtile_matches_full(
                &expected,
                rect.2,
                &actual,
                rect.2,
                (0, 0),
                (rect.2, rect.3),
                1,
            );
        }

        // Sparse tiles (below 75% fill ratio) fall back to sequential per-tile rendering
        // and stop early on cancellation.
        let sparse = [(0, 0, 64, 64), (500, 700, 64, 64), (0, 700, 64, 64)];
        assert!(pdf.cluster_bounds(0, 1.0, &sparse).is_none());
        let mut checks = 0usize;
        let partial = session.render_page_tiles(0, 1.0, &sparse, || {
            checks += 1;
            checks > 2
        });
        assert_eq!(
            partial.len(),
            1,
            "cancellation after first tile should abort remaining sparse tiles"
        );

        // Session cache budget recycles cleanly across > MAX_SESSION_CACHE_BUDGET renders
        // and scale changes without drift.
        let expected = pdf.tile(0, 1.0, 236, 244, 200, 64).unwrap();
        for i in 0..=MAX_SESSION_CACHE_BUDGET + 5 {
            let s = if i % 10 == 0 { 1.25 } else { 1.0 };
            let _ = session.tile(0, s, 236, 244, 200, 64).unwrap();
        }
        assert_eq!(session.tile(0, 1.0, 236, 244, 200, 64).unwrap(), expected);
    }
}
