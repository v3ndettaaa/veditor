//! Read-only PDF engine backed by Hayro for Phase 1.

use std::fmt;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_syntax::{LoadPdfError, Pdf as SyntaxPdf};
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

/// Immutable, read-only PDF document handle.
pub struct Pdf {
    inner: SyntaxPdf,
    sizes: Vec<(f32, f32)>,
    interpreter_settings: InterpreterSettings,
    render_settings: RenderSettings,
}

impl fmt::Debug for Pdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pdf")
            .field("page_count", &self.sizes.len())
            .finish()
    }
}

impl Pdf {
    /// Open a PDF file from disk in read-only mode without mutating the source file.
    pub fn open(path: &Path) -> Result<Self> {
        let bytes = std::fs::read(path)
            .with_context(|| format!("failed to read PDF file '{}'", path.display()))?;
        Self::from_bytes(bytes)
            .with_context(|| format!("failed to parse PDF file '{}'", path.display()))
    }

    fn from_bytes(bytes: Vec<u8>) -> Result<Self> {
        let inner = SyntaxPdf::new(bytes).map_err(|err| match err {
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
        })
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
        (width, height): (u32, u32),
        interpreter_settings: &InterpreterSettings,
    ) -> Result<Vec<u8>> {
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

        let pdf_page = self
            .inner
            .pages()
            .get(page)
            .ok_or_else(|| anyhow!("page index {page} missing from parsed document"))?;

        let transform = Affine::translate((-f64::from(x), -f64::from(y)))
            * Affine::scale(f64::from(scale))
            * pdf_page.initial_transform(true).to_kurbo();

        let cache = RenderCache::new();
        let mut ctx = RenderContext::new(tile_w, tile_h);
        render_into(
            pdf_page,
            &cache,
            interpreter_settings,
            &self.render_settings,
            &mut ctx,
            transform,
        );
        ctx.flush();

        let mut pixmap = Pixmap::new(tile_w, tile_h);
        let mut resources = Resources::default();
        ctx.render_with(
            &mut pixmap,
            &mut resources,
            RasterizerSettings {
                target_init: TargetInit::Clear(WHITE),
                ..Default::default()
            },
        );

        let mut bytes = pixmap.take_rgba8(ImageAlphaType::AlphaPremultiplied);
        debug_assert_eq!(bytes.len(), expected_bytes);
        premul_rgba_to_opaque_white_bgra(&mut bytes);
        Ok(bytes)
    }
}

/// Convert premultiplied RGBA8 pixels in-place into opaque white-composited BGRA8 pixels.
fn premul_rgba_to_opaque_white_bgra(bytes: &mut [u8]) {
    for px in bytes.as_chunks_mut::<4>().0 {
        let r = px[0];
        let g = px[1];
        let b = px[2];
        let a = px[3];
        if a == 255 {
            px[0] = b;
            px[2] = r;
        } else {
            let inv_a = 255 - a;
            px[0] = b.saturating_add(inv_a);
            px[1] = g.saturating_add(inv_a);
            px[2] = r.saturating_add(inv_a);
            px[3] = 255;
        }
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
}
