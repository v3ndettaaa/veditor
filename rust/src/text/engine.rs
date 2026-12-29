use std::borrow::Cow;
use std::ops::Range;
use std::sync::{Arc, Mutex, OnceLock};

use cosmic_text::{
    Attrs, Buffer, Color, Family, FontSystem, Metrics, Shaping, SwashCache, SwashContent, Wrap,
    fontdb,
};
use unicode_segmentation::UnicodeSegmentation;

const VAZIRMATN_TTF: &[u8] = include_bytes!("../../assets/Vazirmatn.ttf");
const MAX_SWASH_CACHE_ENTRIES: usize = 2048;
pub(crate) const MAX_RASTER_DIM_PX: u32 = 4096;
pub(crate) const MASK_CHAR: char = '•';

struct SharedFonts {
    font_system: FontSystem,
    swash_cache: SwashCache,
    vazir_family: String,
    #[cfg_attr(not(test), allow(dead_code))]
    vazir_font_ids: Vec<fontdb::ID>,
}

static SHARED_FONTS: OnceLock<Mutex<SharedFonts>> = OnceLock::new();

fn shared_fonts() -> &'static Mutex<SharedFonts> {
    SHARED_FONTS.get_or_init(|| {
        // Keep text boxes independent of the host's font selection order.
        // Scanning every installed font on the first keystroke also stalls input.
        let mut db = fontdb::Database::new();
        let vazir_font_ids = db
            .load_font_source(fontdb::Source::Binary(Arc::new(VAZIRMATN_TTF)))
            .into_iter()
            .collect();
        db.load_font_data(include_bytes!("../../assets/Jakarta.ttf").to_vec());
        db.load_font_data(include_bytes!("../../assets/Jakarta-700.ttf").to_vec());
        db.load_font_data(include_bytes!("../../assets/Mono-400.ttf").to_vec());
        db.load_font_data(include_bytes!("../../assets/Mono-700.ttf").to_vec());
        db.load_font_data(include_bytes!("../../assets/Vazirmatn-700.ttf").to_vec());
        db.set_sans_serif_family("Plus Jakarta Sans");
        let vazir_family = "Vazirmatn".to_owned();
        let font_system = FontSystem::new_with_locale_and_db("en-US".into(), db);

        Mutex::new(SharedFonts {
            font_system,
            swash_cache: SwashCache::new(),
            vazir_family,
            vazir_font_ids,
        })
    })
}

fn is_arabic_or_persian_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0600..=0x06FF
            | 0x0750..=0x077F
            | 0x08A0..=0x08FF
            | 0xFB50..=0xFDFF
            | 0xFE70..=0xFEFF
    )
}

fn is_arabic_joiner(ch: char) -> bool {
    matches!(ch, '\u{200C}' | '\u{200D}')
}

fn build_script_spans<'s, 'r>(text: &'s str, vazir_family: &'r str) -> Vec<(&'s str, Attrs<'r>)> {
    if text.is_empty() {
        return Vec::new();
    }

    let latin_attrs = Attrs::new().family(Family::SansSerif);
    let arabic_attrs = Attrs::new().family(Family::Name(vazir_family));

    let mut spans = Vec::new();
    let mut chars = text.char_indices().peekable();
    let mut span_start = 0usize;
    let mut current_arabic: Option<bool> = None;

    while let Some((idx, ch)) = chars.next() {
        let char_arabic = if is_arabic_or_persian_char(ch) {
            true
        } else if is_arabic_joiner(ch) {
            current_arabic.unwrap_or(false)
                || chars
                    .peek()
                    .is_some_and(|&(_, next_ch)| is_arabic_or_persian_char(next_ch))
        } else {
            false
        };

        match current_arabic {
            None => {
                span_start = idx;
                current_arabic = Some(char_arabic);
            }
            Some(prev) if prev != char_arabic => {
                let attrs = if prev {
                    arabic_attrs.clone()
                } else {
                    latin_attrs.clone()
                };
                spans.push((&text[span_start..idx], attrs));
                span_start = idx;
                current_arabic = Some(char_arabic);
            }
            Some(_) => {}
        }
    }

    if let Some(is_arabic) = current_arabic {
        let attrs = if is_arabic { arabic_attrs } else { latin_attrs };
        spans.push((&text[span_start..], attrs));
    }

    spans
}

pub(crate) fn is_line_break_only(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|ch| matches!(ch, '\r' | '\n'))
}

pub(crate) fn starts_with_rtl(text: &str) -> bool {
    for ch in text.chars() {
        if is_arabic_or_persian_char(ch) {
            return true;
        }
        if ch.is_alphabetic() {
            return false;
        }
    }
    false
}

pub(crate) fn masked_display_text(text: &str) -> String {
    let count = text.graphemes(true).count();
    let mut out = String::with_capacity(count * MASK_CHAR.len_utf8());
    for _ in 0..count {
        out.push(MASK_CHAR);
    }
    out
}

pub(crate) fn sanitize_single_line(text: &str, strip_line_breaks: bool) -> Cow<'_, str> {
    if !text.contains(['\r', '\n']) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            if !strip_line_breaks {
                out.push(' ');
            }
        } else if ch == '\n' {
            if !strip_line_breaks {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
    }
    Cow::Owned(out)
}

pub(crate) fn snap_to_grapheme_boundary(text: &str, offset: usize) -> usize {
    if offset == 0 || text.is_empty() {
        return 0;
    }
    if offset >= text.len() {
        return text.len();
    }
    let mut best = 0usize;
    for (idx, _) in text.grapheme_indices(true) {
        if idx == offset {
            return idx;
        }
        if idx < offset {
            best = idx;
        } else {
            return if offset - best <= idx - offset {
                best
            } else {
                idx
            };
        }
    }
    if offset - best <= text.len() - offset {
        best
    } else {
        text.len()
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ShapedGlyphInfo {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) x: f32,
    pub(crate) w: f32,
    pub(crate) is_rtl: bool,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) font_id: fontdb::ID,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) glyph_id: u16,
}

#[derive(Clone, Debug)]
pub(crate) struct ShapedSnapshot {
    pub(crate) text: String,
    pub(crate) revision: u64,
    pub(crate) masked: bool,
    pub(crate) rtl: bool,
    pub(crate) line_top: f32,
    pub(crate) line_y: f32,
    pub(crate) line_height: f32,
    pub(crate) viewport_w: f32,
    pub(crate) viewport_h: f32,
    pub(crate) font_size: f32,
    pub(crate) glyphs: Vec<ShapedGlyphInfo>,
}

impl ShapedSnapshot {
    pub(crate) fn matches(
        &self,
        revision: u64,
        masked: bool,
        viewport_w: f32,
        viewport_h: f32,
        font_size: f32,
    ) -> bool {
        self.revision == revision
            && self.masked == masked
            && (self.viewport_w - viewport_w).abs() < 0.25
            && (self.viewport_h - viewport_h).abs() < 0.25
            && (self.font_size - font_size).abs() < 0.05
    }

    pub(crate) fn content_x_bounds(&self) -> (f32, f32) {
        if self.glyphs.is_empty() {
            return (0.0, 0.0);
        }
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        for glyph in &self.glyphs {
            min_x = min_x.min(glyph.x);
            max_x = max_x.max(glyph.x + glyph.w);
        }
        if min_x.is_finite() && max_x.is_finite() {
            (min_x, max_x)
        } else {
            (0.0, 0.0)
        }
    }

    pub(crate) fn caret_x(&self, byte_offset: usize) -> f32 {
        if self.text.is_empty() || self.glyphs.is_empty() {
            return 0.0;
        }
        let offset = snap_to_grapheme_boundary(&self.text, byte_offset);

        for glyph in &self.glyphs {
            if offset == glyph.start {
                return if glyph.is_rtl {
                    glyph.x + glyph.w
                } else {
                    glyph.x
                };
            }
            if offset > glyph.start && offset < glyph.end {
                let cluster = &self.text[glyph.start..glyph.end];
                let mut before = 0usize;
                let mut total = 0usize;
                for (rel_idx, _) in cluster.grapheme_indices(true) {
                    if glyph.start + rel_idx < offset {
                        before += 1;
                    }
                    total += 1;
                }
                let frac = before as f32 / total.max(1) as f32;
                return if glyph.is_rtl {
                    glyph.x + glyph.w * (1.0 - frac)
                } else {
                    glyph.x + glyph.w * frac
                };
            }
        }

        for glyph in &self.glyphs {
            if offset == glyph.end {
                return if glyph.is_rtl {
                    glyph.x
                } else {
                    glyph.x + glyph.w
                };
            }
        }

        let (min_x, max_x) = self.content_x_bounds();
        if self.rtl {
            if offset == 0 { max_x } else { min_x }
        } else if offset == 0 {
            min_x
        } else {
            max_x
        }
    }

    pub(crate) fn hit_test_x(&self, buffer_x: f32) -> usize {
        if self.text.is_empty() || self.glyphs.is_empty() {
            return 0;
        }

        let (min_x, max_x) = self.content_x_bounds();
        if buffer_x <= min_x {
            return if self.rtl { self.text.len() } else { 0 };
        }
        if buffer_x >= max_x {
            return if self.rtl { 0 } else { self.text.len() };
        }

        let matched = self
            .glyphs
            .iter()
            .find(|g| buffer_x >= g.x && buffer_x <= g.x + g.w)
            .or_else(|| {
                self.glyphs.iter().min_by(|a, b| {
                    let da = if buffer_x < a.x {
                        a.x - buffer_x
                    } else if buffer_x > a.x + a.w {
                        buffer_x - (a.x + a.w)
                    } else {
                        0.0
                    };
                    let db = if buffer_x < b.x {
                        b.x - buffer_x
                    } else if buffer_x > b.x + b.w {
                        buffer_x - (b.x + b.w)
                    } else {
                        0.0
                    };
                    da.total_cmp(&db)
                })
            });

        let Some(glyph) = matched else {
            return 0;
        };

        let cluster = &self.text[glyph.start..glyph.end];
        let graphemes: Vec<(usize, usize)> = cluster
            .grapheme_indices(true)
            .map(|(i, s)| (i, i + s.len()))
            .collect();

        if graphemes.is_empty() {
            return snap_to_grapheme_boundary(&self.text, glyph.start);
        }

        let rel = if glyph.w <= f32::EPSILON {
            0.0
        } else if glyph.is_rtl {
            ((glyph.x + glyph.w - buffer_x) / glyph.w).clamp(0.0, 1.0)
        } else {
            ((buffer_x - glyph.x) / glyph.w).clamp(0.0, 1.0)
        };

        let scaled = rel * graphemes.len() as f32;
        let idx = (scaled.floor() as usize).min(graphemes.len() - 1);
        let sub = scaled - idx as f32;
        let (g_start, g_end) = graphemes[idx];
        let raw_offset = if sub >= 0.5 {
            glyph.start + g_end
        } else {
            glyph.start + g_start
        };
        snap_to_grapheme_boundary(&self.text, raw_offset)
    }

    pub(crate) fn selection_spans(&self, range: Range<usize>) -> Vec<(f32, f32)> {
        if self.text.is_empty() || range.start >= range.end || self.glyphs.is_empty() {
            return Vec::new();
        }
        let sel_start = snap_to_grapheme_boundary(&self.text, range.start);
        let sel_end = snap_to_grapheme_boundary(&self.text, range.end);
        if sel_start >= sel_end {
            return Vec::new();
        }

        let mut intervals: Vec<(f32, f32)> = Vec::new();
        for glyph in &self.glyphs {
            if glyph.end <= sel_start || glyph.start >= sel_end {
                continue;
            }
            let cluster = &self.text[glyph.start..glyph.end];
            let count = cluster.grapheme_indices(true).count().max(1);
            let cell_w = glyph.w / count as f32;

            for (k, (rel_i, grapheme)) in cluster.grapheme_indices(true).enumerate() {
                let c_start = glyph.start + rel_i;
                let c_end = c_start + grapheme.len();
                if c_end > sel_start && c_start < sel_end {
                    let left = if glyph.is_rtl {
                        glyph.x + glyph.w - (k as f32 + 1.0) * cell_w
                    } else {
                        glyph.x + (k as f32) * cell_w
                    };
                    let right = left + cell_w;
                    if right > left {
                        intervals.push((left, right));
                    }
                }
            }
        }

        if intervals.is_empty() {
            return Vec::new();
        }

        intervals.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut merged: Vec<(f32, f32)> = Vec::with_capacity(intervals.len());
        for (start, end) in intervals {
            if let Some(last) = merged.last_mut()
                && start <= last.1 + 0.75
            {
                last.1 = last.1.max(end);
            } else {
                merged.push((start, end));
            }
        }

        merged
            .into_iter()
            .filter_map(|(l, r)| {
                let w = r - l;
                (w > 0.0).then_some((l, w))
            })
            .collect()
    }

    pub(crate) fn adjust_scroll_x(&self, current_scroll_x: f32, cursor_byte: usize) -> f32 {
        if self.viewport_w <= 1.0 || self.glyphs.is_empty() {
            return 0.0;
        }
        let (min_x, max_x) = self.content_x_bounds();
        let content_w = max_x - min_x;
        if content_w <= self.viewport_w {
            return 0.0;
        }

        let min_scroll = min_x.min(0.0);
        let max_scroll = (max_x - self.viewport_w).max(min_scroll);
        let margin = 6.0_f32.min(self.viewport_w * 0.25);
        let cursor_x = self.caret_x(cursor_byte);

        let mut scroll_x = current_scroll_x.clamp(min_scroll, max_scroll);
        if cursor_x < scroll_x + margin {
            scroll_x = cursor_x - margin;
        } else if cursor_x > scroll_x + self.viewport_w - margin {
            scroll_x = cursor_x - (self.viewport_w - margin);
        }
        scroll_x.clamp(min_scroll, max_scroll)
    }
}

pub(crate) struct RasterOutput {
    pub(crate) width_px: u32,
    pub(crate) height_px: u32,
    pub(crate) bgra: Vec<u8>,
}

fn prepare_buffer(
    fonts: &mut SharedFonts,
    text: &str,
    font_size: f32,
    line_height: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> Buffer {
    let metrics = Metrics::new(font_size.max(6.0), line_height.max(8.0));
    let mut buffer = Buffer::new_empty(metrics);
    buffer.set_wrap(Wrap::None);
    buffer.set_size(Some(viewport_w.max(1.0)), Some(viewport_h.max(1.0)));

    let default_attrs = Attrs::new().family(Family::SansSerif);
    if text.is_empty() {
        buffer.set_text("", &default_attrs, Shaping::Advanced, None);
    } else {
        let spans = build_script_spans(text, &fonts.vazir_family);
        buffer.set_rich_text(spans, &default_attrs, Shaping::Advanced, None);
    }
    buffer.shape_until_scroll(&mut fonts.font_system, false);
    buffer
}

pub(crate) fn shape_single_line(
    text: &str,
    revision: u64,
    masked: bool,
    font_size: f32,
    line_height: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> ShapedSnapshot {
    let grapheme_boundaries: Vec<usize> = if masked {
        text.grapheme_indices(true)
            .map(|(idx, _)| idx)
            .chain(std::iter::once(text.len()))
            .collect()
    } else {
        Vec::new()
    };
    let shaped_text: Cow<'_, str> = if masked {
        Cow::Owned(masked_display_text(text))
    } else {
        Cow::Borrowed(text)
    };

    let mut fonts = shared_fonts()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let buffer = prepare_buffer(
        &mut fonts,
        &shaped_text,
        font_size,
        line_height,
        viewport_w,
        viewport_h,
    );

    if let Some(run) = buffer.layout_runs().next() {
        let mask_len = MASK_CHAR.len_utf8();
        let last_boundary_idx = grapheme_boundaries.len().saturating_sub(1);
        let glyphs = run
            .glyphs
            .iter()
            .map(|g| {
                let (start, end) = if masked {
                    let g_start = (g.start / mask_len).min(last_boundary_idx);
                    let g_end = (g.end / mask_len).min(last_boundary_idx);
                    (grapheme_boundaries[g_start], grapheme_boundaries[g_end])
                } else {
                    (g.start, g.end)
                };
                ShapedGlyphInfo {
                    start,
                    end,
                    x: g.x,
                    w: g.w,
                    is_rtl: if masked { false } else { g.level.is_rtl() },
                    font_id: g.font_id,
                    glyph_id: g.glyph_id,
                }
            })
            .collect();
        ShapedSnapshot {
            text: text.to_owned(),
            revision,
            masked,
            rtl: if masked { false } else { run.rtl },
            line_top: run.line_top,
            line_y: run.line_y,
            line_height: run.line_height,
            viewport_w,
            viewport_h,
            font_size,
            glyphs,
        }
    } else {
        ShapedSnapshot {
            text: text.to_owned(),
            revision,
            masked,
            rtl: false,
            line_top: 0.0,
            line_y: font_size,
            line_height,
            viewport_w,
            viewport_h,
            font_size,
            glyphs: Vec::new(),
        }
    }
}

pub(crate) fn rasterize_single_line_bgra(
    text: &str,
    font_size: f32,
    line_height: f32,
    (viewport_w, viewport_h): (f32, f32),
    scroll_x: f32,
    scale_factor: f32,
    text_color: Color,
) -> RasterOutput {
    let scale = if scale_factor.is_finite() {
        scale_factor.clamp(0.5, 4.0)
    } else {
        1.0
    };
    let width_px = ((viewport_w.max(1.0) * scale).round() as u32).clamp(1, MAX_RASTER_DIM_PX);
    let height_px = ((viewport_h.max(1.0) * scale).round() as u32).clamp(1, MAX_RASTER_DIM_PX);
    let mut bgra = vec![0u8; (width_px as usize) * (height_px as usize) * 4];

    if text.is_empty() {
        return RasterOutput {
            width_px,
            height_px,
            bgra,
        };
    }

    let mut fonts = shared_fonts()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let buffer = prepare_buffer(
        &mut fonts,
        text,
        font_size,
        line_height,
        viewport_w,
        viewport_h,
    );

    if fonts.swash_cache.image_cache.len() > MAX_SWASH_CACHE_ENTRIES {
        fonts.swash_cache.image_cache.clear();
    }

    let SharedFonts {
        font_system,
        swash_cache,
        ..
    } = &mut *fonts;

    if let Some(run) = buffer.layout_runs().next() {
        let vertical_offset = ((viewport_h - run.line_height) * 0.5).max(0.0);
        let offset_x_px = -scroll_x * scale;
        let offset_y_px = (run.line_y + vertical_offset) * scale;

        for glyph in run.glyphs {
            let physical = glyph.physical((offset_x_px, offset_y_px), scale);
            let color = glyph.color_opt.unwrap_or(text_color);
            let Some(image) = swash_cache.get_image(font_system, physical.cache_key) else {
                continue;
            };

            let glyph_x = physical.x + image.placement.left;
            let glyph_y = physical.y - image.placement.top;
            let gw = image.placement.width as i32;
            let gh = image.placement.height as i32;

            match image.content {
                SwashContent::Mask => {
                    let (r, g, b, a) = color.as_rgba_tuple();
                    let mut src_idx = 0usize;
                    for dy in 0..gh {
                        let py = glyph_y + dy;
                        if py < 0 || py >= height_px as i32 {
                            src_idx += gw as usize;
                            continue;
                        }
                        let row_base = (py as usize) * (width_px as usize) * 4;
                        for dx in 0..gw {
                            let cov = image.data[src_idx];
                            src_idx += 1;
                            if cov == 0 {
                                continue;
                            }
                            let px = glyph_x + dx;
                            if px < 0 || px >= width_px as i32 {
                                continue;
                            }
                            let sa = ((cov as u32 * a as u32) + 127) / 255;
                            if sa == 0 {
                                continue;
                            }
                            let dst = row_base + (px as usize) * 4;
                            blend_straight_bgra(&mut bgra[dst..dst + 4], r, g, b, sa as u8);
                        }
                    }
                }
                SwashContent::Color => {
                    let mut src_idx = 0usize;
                    for dy in 0..gh {
                        let py = glyph_y + dy;
                        if py < 0 || py >= height_px as i32 {
                            src_idx += (gw as usize) * 4;
                            continue;
                        }
                        let row_base = (py as usize) * (width_px as usize) * 4;
                        for dx in 0..gw {
                            let r = image.data[src_idx];
                            let g = image.data[src_idx + 1];
                            let b = image.data[src_idx + 2];
                            let a = image.data[src_idx + 3];
                            src_idx += 4;
                            if a == 0 {
                                continue;
                            }
                            let px = glyph_x + dx;
                            if px < 0 || px >= width_px as i32 {
                                continue;
                            }
                            let dst = row_base + (px as usize) * 4;
                            blend_straight_bgra(&mut bgra[dst..dst + 4], r, g, b, a);
                        }
                    }
                }
                SwashContent::SubpixelMask => {}
            }
        }
    }

    RasterOutput {
        width_px,
        height_px,
        bgra,
    }
}

#[inline]
fn blend_straight_bgra(dst: &mut [u8], sr: u8, sg: u8, sb: u8, sa: u8) {
    if sa == 0 {
        return;
    }
    let da = dst[3];
    if da == 0 || sa == 255 {
        dst[0] = sb;
        dst[1] = sg;
        dst[2] = sr;
        dst[3] = sa;
        return;
    }

    let sa_u = sa as u32;
    let da_u = da as u32;
    let inv_sa = 255 - sa_u;
    let da_scaled = (da_u * inv_sa + 127) / 255;
    let out_a = sa_u + da_scaled;
    if out_a == 0 {
        return;
    }

    let db = dst[0] as u32;
    let dg = dst[1] as u32;
    let dr = dst[2] as u32;

    dst[0] = ((sb as u32 * sa_u + db * da_scaled + out_a / 2) / out_a).min(255) as u8;
    dst[1] = ((sg as u32 * sa_u + dg * da_scaled + out_a / 2) / out_a).min(255) as u8;
    dst[2] = ((sr as u32 * sa_u + dr * da_scaled + out_a / 2) / out_a).min(255) as u8;
    dst[3] = out_a.min(255) as u8;
}

#[derive(Clone, Debug)]
pub(crate) struct TextState {
    content: String,
    selected_range: Range<usize>,
    selection_reversed: bool,
    marked_range: Option<Range<usize>>,
    revision: u64,
}

impl TextState {
    pub(crate) fn new() -> Self {
        Self {
            content: String::new(),
            selected_range: 0..0,
            selection_reversed: false,
            marked_range: None,
            revision: 0,
        }
    }

    pub(crate) fn content(&self) -> &str {
        &self.content
    }

    pub(crate) fn revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn selected_range(&self) -> Range<usize> {
        self.selected_range.clone()
    }

    pub(crate) fn selection_reversed(&self) -> bool {
        self.selection_reversed
    }

    pub(crate) fn marked_range(&self) -> Option<Range<usize>> {
        self.marked_range.clone()
    }

    pub(crate) fn cursor_offset(&self) -> usize {
        if self.selection_reversed {
            self.selected_range.start
        } else {
            self.selected_range.end
        }
    }

    pub(crate) fn selected_text(&self) -> &str {
        &self.content[self.selected_range.clone()]
    }

    pub(crate) fn text_length_utf16(&self) -> usize {
        self.content.encode_utf16().count()
    }

    pub(crate) fn move_to(&mut self, offset: usize) {
        let snapped = snap_to_grapheme_boundary(&self.content, offset);
        self.selected_range = snapped..snapped;
        self.selection_reversed = false;
    }

    pub(crate) fn select_to(&mut self, offset: usize) {
        let snapped = snap_to_grapheme_boundary(&self.content, offset);
        if self.selection_reversed {
            self.selected_range.start = snapped;
        } else {
            self.selected_range.end = snapped;
        }
        if self.selected_range.end < self.selected_range.start {
            self.selection_reversed = !self.selection_reversed;
            self.selected_range = self.selected_range.end..self.selected_range.start;
        }
    }

    pub(crate) fn select_range(&mut self, range: Range<usize>) {
        let start = snap_to_grapheme_boundary(&self.content, range.start);
        let end = snap_to_grapheme_boundary(&self.content, range.end);
        self.selected_range = start.min(end)..start.max(end);
        self.selection_reversed = false;
    }

    pub(crate) fn select_all(&mut self) {
        self.selected_range = 0..self.content.len();
        self.selection_reversed = false;
    }

    pub(crate) fn previous_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .rev()
            .find_map(|(idx, _)| (idx < offset).then_some(idx))
            .unwrap_or(0)
    }

    pub(crate) fn next_boundary(&self, offset: usize) -> usize {
        self.content
            .grapheme_indices(true)
            .find_map(|(idx, _)| (idx > offset).then_some(idx))
            .unwrap_or(self.content.len())
    }

    pub(crate) fn previous_word_boundary(&self, offset: usize) -> usize {
        self.content
            .unicode_word_indices()
            .rev()
            .find_map(|(idx, _)| (idx < offset).then_some(idx))
            .unwrap_or(0)
    }

    pub(crate) fn next_word_boundary(&self, offset: usize) -> usize {
        self.content
            .unicode_word_indices()
            .find_map(|(idx, word)| {
                let end = idx + word.len();
                (end > offset).then_some(end)
            })
            .unwrap_or(self.content.len())
    }

    pub(crate) fn word_range_at(&self, offset: usize) -> Range<usize> {
        let snapped = snap_to_grapheme_boundary(&self.content, offset);
        for (start, piece) in self.content.split_word_bound_indices() {
            let end = start + piece.len();
            if snapped >= start && snapped < end {
                return start..end;
            }
        }
        if let Some((start, piece)) = self.content.split_word_bound_indices().next_back() {
            return start..start + piece.len();
        }
        0..0
    }

    pub(crate) fn move_left(&mut self, paragraph_rtl: bool) {
        if self.selected_range.is_empty() {
            let target = if paragraph_rtl {
                self.next_boundary(self.cursor_offset())
            } else {
                self.previous_boundary(self.cursor_offset())
            };
            self.move_to(target);
        } else {
            let target = if paragraph_rtl {
                self.selected_range.end
            } else {
                self.selected_range.start
            };
            self.move_to(target);
        }
    }

    pub(crate) fn move_right(&mut self, paragraph_rtl: bool) {
        if self.selected_range.is_empty() {
            let target = if paragraph_rtl {
                self.previous_boundary(self.cursor_offset())
            } else {
                self.next_boundary(self.cursor_offset())
            };
            self.move_to(target);
        } else {
            let target = if paragraph_rtl {
                self.selected_range.start
            } else {
                self.selected_range.end
            };
            self.move_to(target);
        }
    }

    pub(crate) fn select_left(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.next_boundary(self.cursor_offset())
        } else {
            self.previous_boundary(self.cursor_offset())
        };
        self.select_to(target);
    }

    pub(crate) fn select_right(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.previous_boundary(self.cursor_offset())
        } else {
            self.next_boundary(self.cursor_offset())
        };
        self.select_to(target);
    }

    pub(crate) fn move_word_left(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.next_word_boundary(self.cursor_offset())
        } else {
            self.previous_word_boundary(self.cursor_offset())
        };
        self.move_to(target);
    }

    pub(crate) fn move_word_right(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.previous_word_boundary(self.cursor_offset())
        } else {
            self.next_word_boundary(self.cursor_offset())
        };
        self.move_to(target);
    }

    pub(crate) fn select_word_left(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.next_word_boundary(self.cursor_offset())
        } else {
            self.previous_word_boundary(self.cursor_offset())
        };
        self.select_to(target);
    }

    pub(crate) fn select_word_right(&mut self, paragraph_rtl: bool) {
        let target = if paragraph_rtl {
            self.previous_word_boundary(self.cursor_offset())
        } else {
            self.next_word_boundary(self.cursor_offset())
        };
        self.select_to(target);
    }

    pub(crate) fn offset_from_utf16(&self, offset_utf16: usize) -> usize {
        let mut utf8_offset = 0usize;
        let mut utf16_count = 0usize;

        for ch in self.content.chars() {
            if utf16_count >= offset_utf16 {
                break;
            }
            utf16_count += ch.len_utf16();
            utf8_offset += ch.len_utf8();
        }

        utf8_offset
    }

    pub(crate) fn offset_to_utf16(&self, offset_utf8: usize) -> usize {
        let mut utf16_offset = 0usize;
        let mut utf8_count = 0usize;

        for ch in self.content.chars() {
            if utf8_count >= offset_utf8 {
                break;
            }
            utf8_count += ch.len_utf8();
            utf16_offset += ch.len_utf16();
        }

        utf16_offset
    }

    pub(crate) fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
    }

    pub(crate) fn range_from_utf16(&self, range_utf16: &Range<usize>) -> Range<usize> {
        let start = self.offset_from_utf16(range_utf16.start);
        let end = self.offset_from_utf16(range_utf16.end);
        start.min(end)..start.max(end)
    }

    pub(crate) fn set_selected_range_utf16(&mut self, range_utf16: Range<usize>) {
        let range = self.range_from_utf16(&range_utf16);
        self.selected_range = range;
        self.selection_reversed = false;
    }

    pub(crate) fn unmark_text(&mut self) {
        self.marked_range = None;
    }

    pub(crate) fn replace_text_in_range_utf16(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        strip_line_breaks: bool,
    ) -> bool {
        if is_line_break_only(new_text) {
            return false;
        }
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());

        let sanitized = sanitize_single_line(new_text, strip_line_breaks);
        self.content.replace_range(range.clone(), &sanitized);
        let cursor = range.start + sanitized.len();
        self.selected_range = cursor..cursor;
        self.selection_reversed = false;
        self.marked_range = None;
        self.revision = self.revision.wrapping_add(1);
        true
    }

    pub(crate) fn replace_and_mark_text_in_range_utf16(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        strip_line_breaks: bool,
    ) -> bool {
        if is_line_break_only(new_text) {
            return false;
        }
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());

        let sanitized = sanitize_single_line(new_text, strip_line_breaks);
        self.content.replace_range(range.clone(), &sanitized);

        if !sanitized.is_empty() {
            self.marked_range = Some(range.start..range.start + sanitized.len());
        } else {
            self.marked_range = None;
        }

        let insertion_start_utf16 = self.offset_to_utf16(range.start);
        let inserted_len_utf16 = sanitized.encode_utf16().count();
        self.selected_range = new_selected_range_utf16
            .map(|selected| {
                let start = insertion_start_utf16 + selected.start.min(inserted_len_utf16);
                let end = insertion_start_utf16 + selected.end.min(inserted_len_utf16);
                self.range_from_utf16(&(start..end))
            })
            .unwrap_or_else(|| {
                let end = range.start + sanitized.len();
                end..end
            });
        self.selection_reversed = false;
        self.revision = self.revision.wrapping_add(1);
        true
    }

    pub(crate) fn backspace(&mut self) -> bool {
        if self.selected_range.is_empty() {
            let prev = self.previous_boundary(self.cursor_offset());
            if prev == self.cursor_offset() {
                return false;
            }
            self.select_to(prev);
        }
        self.replace_text_in_range_utf16(None, "", false);
        true
    }

    pub(crate) fn delete(&mut self) -> bool {
        if self.selected_range.is_empty() {
            let next = self.next_boundary(self.cursor_offset());
            if next == self.cursor_offset() {
                return false;
            }
            self.select_to(next);
        }
        self.replace_text_in_range_utf16(None, "", false);
        true
    }

    pub(crate) fn delete_word_backward(&mut self) -> bool {
        if self.selected_range.is_empty() {
            let prev = self.previous_word_boundary(self.cursor_offset());
            if prev == self.cursor_offset() {
                return false;
            }
            self.select_to(prev);
        }
        self.replace_text_in_range_utf16(None, "", false);
        true
    }

    pub(crate) fn delete_word_forward(&mut self) -> bool {
        if self.selected_range.is_empty() {
            let next = self.next_word_boundary(self.cursor_offset());
            if next == self.cursor_offset() {
                return false;
            }
            self.select_to(next);
        }
        self.replace_text_in_range_utf16(None, "", false);
        true
    }
}

#[cfg(test)]
pub(crate) fn vazirmatn_font_ids() -> Vec<fontdb::ID> {
    shared_fonts()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .vazir_font_ids
        .clone()
}

// Shape paragraphs at page scale so wrapping stays identical on screen and in PDF.
pub(crate) fn card_raster(
    card: &crate::document::Card,
    scale: f32,
    measure: bool,
) -> (f32, Vec<u8>) {
    use crate::document::{Card, CardKind};
    use cosmic_text::{Align, Style, Weight};
    let (width, height) = Card::size(Some(card));
    let mut fonts = shared_fonts().lock().unwrap_or_else(|e| e.into_inner());
    let size = if card.collapsed() { 18. } else { card.font };
    let mut buf = Buffer::new_empty(Metrics::new(size, size * 1.35));
    buf.set_size(Some((width - 16.).max(1.)), None);
    buf.set_wrap(Wrap::WordOrGlyph);
    let content = card.display();
    let spans = build_script_spans(&content, &fonts.vazir_family)
        .into_iter()
        .map(|(s, a)| {
            let a = match card.family {
                1 => a.family(Family::Name(&fonts.vazir_family)),
                2 if !s.chars().any(is_arabic_or_persian_char) => {
                    a.family(Family::Name("JetBrains Mono"))
                }
                _ => a,
            };
            let a = if card.bold { a.weight(Weight::BOLD) } else { a };
            (
                s,
                if card.italic {
                    a.style(Style::Italic)
                } else {
                    a
                },
            )
        });
    let align = match card.align {
        1 => Some(Align::Left),
        2 => Some(Align::Center),
        3 => Some(Align::Right),
        _ => None,
    };
    buf.set_rich_text(spans, &Attrs::new(), Shaping::Advanced, align);
    buf.shape_until_scroll(&mut fonts.font_system, false);
    let needed = buf
        .layout_runs()
        .map(|r| r.line_top + r.line_height)
        .last()
        .unwrap_or(size * 1.35)
        .ceil()
        + 16.;
    if measure {
        return (needed, vec![]);
    }
    let w = (width * scale).round() as usize;
    let h = (height * scale).round() as usize;
    let mut out = vec![0; w * h * 4];
    let mut fg = card.color;
    let mut bg = card.paper;
    let mut border = card.border;
    let mut radius = 0.;
    if let CardKind::Link { style, .. } = card.kind {
        match style {
            0 | 1 | 3 => {
                bg = Some(fg);
                fg = 0xffffff;
                radius = match style {
                    0 => 6.,
                    3 => height / 2.,
                    _ => 0.,
                };
            }
            2 => border = true,
            4 => bg = Some(0xeff6ff),
            5 => return (needed, out),
            _ => {}
        }
    } else if matches!(card.kind, CardKind::Note { .. }) {
        radius = 10.;
    }
    if bg.is_some() || border {
        for y in 0..h {
            for x in 0..w {
                let dx = x.min(w - 1 - x) as f32 / scale;
                let dy = y.min(h - 1 - y) as f32 / scale;
                if dx < radius && dy < radius && (radius - dx).hypot(radius - dy) > radius {
                    continue;
                }
                if let Some(c) = if border && dx.min(dy) < 1.5 {
                    Some(fg)
                } else {
                    bg
                } {
                    out[(y * w + x) * 4..][..4].copy_from_slice(&[
                        c as u8,
                        (c >> 8) as u8,
                        (c >> 16) as u8,
                        255,
                    ]);
                }
            }
        }
    }
    let mut paint = |x: i32, y: i32, a: u8| {
        if x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h {
            blend_straight_bgra(
                &mut out[(y as usize * w + x as usize) * 4..][..4],
                (fg >> 16) as u8,
                (fg >> 8) as u8,
                fg as u8,
                a,
            )
        }
    };
    if fonts.swash_cache.image_cache.len() > MAX_SWASH_CACHE_ENTRIES {
        fonts.swash_cache.image_cache.clear();
    }
    let SharedFonts {
        font_system,
        swash_cache,
        ..
    } = &mut *fonts;
    let offset = if matches!(
        card.kind,
        CardKind::Note {
            collapsed: false,
            ..
        }
    ) {
        8.
    } else {
        ((height - needed) * 0.5).max(0.) + 8.
    };
    for run in buf.layout_runs() {
        let signature = matches!(&card.kind,CardKind::Note{collapsed:false,author} if !author.trim().is_empty())
            && run.line_i + 1 == buf.lines.len();
        let gap = if signature {
            (height - needed).max(0.)
        } else {
            0.
        };
        let baseline = (run.line_y + offset + gap) * scale;
        for glyph in run.glyphs {
            let p = glyph.physical((8. * scale, baseline), scale);
            swash_cache.with_pixels(
                font_system,
                p.cache_key,
                Color::rgb(255, 255, 255),
                |x, y, c| paint(x + p.x, y + p.y, c.a()),
            );
            if card.underline {
                for x in ((8. + glyph.x) * scale).floor() as i32
                    ..((8. + glyph.x + glyph.w) * scale).ceil() as i32
                {
                    for y in 0..scale.ceil() as i32 {
                        paint(x, (baseline + scale * 2.) as i32 + y, 255)
                    }
                }
            }
        }
    }
    (needed, out)
}
