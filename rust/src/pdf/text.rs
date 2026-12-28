//! Page-local PDF text extraction, search, and drag selection backed by Hayro.

use std::collections::HashMap;
use unicode_bidi::{BidiInfo, Level};

use anyhow::{Result, anyhow};
use hayro::hayro_interpret::font::{Glyph, GlyphRun};
use hayro::hayro_interpret::hayro_cmap::{BfString, WritingMode};
use hayro::hayro_interpret::hayro_syntax::object::{Dict, String as PdfString};
use hayro::hayro_interpret::hayro_syntax::page::Page;
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, SoftMask, interpret_page,
};
use hayro::kurbo::{Affine, BezPath, Point, Rect, Shape};

/// Maximum number of search hits materialized per page (matches UI cap).
const MAX_SEARCH_HITS: usize = 10_000;
/// Maximum number of leading/trailing context characters around a search match snippet.
const SNIPPET_CONTEXT_CHARS: usize = 32;
/// Window near the snippet edge within which we try to snap to a whitespace boundary.
const SNIPPET_SNAP_WINDOW: usize = 12;
/// Minimum axial gap (in multiples of font size) that triggers inserting a synthetic space.
const SPACE_GAP_FACTOR: f64 = 0.20;
/// Maximum axial gap (in multiples of font size) for which a synthetic space rect is merged.
/// Larger gaps (e.g. table columns) still insert `' '` in text but split highlight rects.
const MAX_MERGED_SPACE_GAP_FACTOR: f64 = 2.5;
/// Maximum perpendicular baseline offset (in multiples of font size) to merge glyphs onto one line.
const LINE_MERGE_FACTOR: f64 = 0.45;
/// Typographic ascent/descent bounds in 1000-unit EM glyph space.
const DEFAULT_DESCENT_EM: f64 = -200.0;
const DEFAULT_ASCENT_EM: f64 = 880.0;
/// PDF marked-content property key for replacement Unicode text (ISO 32000-1 §14.9.4).
const ACTUAL_TEXT_KEY: &[u8] = b"ActualText";

/// A search match or text selection hit on a single page.
///
/// Rectangles are `(x, y, width, height)` in displayed page points with a top-left origin
/// (after crop-box intersection and page rotation).
#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub text: String,
    pub rects: Vec<(f32, f32, f32, f32)>,
}

/// Extracted positioned text for a single PDF page.
#[derive(Debug, Clone, Default)]
pub struct PageText {
    text: String,
    chars: Vec<TextChar>,
    lines: Vec<TextLine>,
}

impl super::Pdf {
    /// Extract positioned Unicode text from `page` (0-based) in displayed page coordinates.
    pub fn page_text(&self, page: usize) -> Result<PageText> {
        let (page_w, page_h) = *self.sizes.get(page).ok_or_else(|| {
            anyhow!(
                "page index {page} out of bounds for document with {} pages",
                self.sizes.len()
            )
        })?;

        let pdf_page = self
            .inner
            .pages()
            .get(page)
            .ok_or_else(|| anyhow!("page index {page} missing from parsed document"))?;

        Ok(extract_page_text(
            pdf_page,
            (page_w, page_h),
            &self.interpreter_settings,
        ))
    }
}

impl PageText {
    /// Search for `query` on this page (case-insensitive, Unicode-aware, normalizing whitespace,
    /// common ligatures, Persian/Arabic character variants, Arabic diacritics, and ZWNJ) and
    /// return all non-overlapping matches with contextual snippets and displayed-point highlight
    /// rectangles.
    pub fn search(&self, query: &str) -> Vec<Hit> {
        let trimmed = query.trim();
        if trimmed.is_empty() || self.chars.is_empty() {
            return Vec::new();
        }

        let (norm_query, _) = normalize_str_for_search(trimmed);
        if norm_query.is_empty() {
            return Vec::new();
        }

        let (norm_text, byte_to_char) = self.build_search_index();
        if norm_text.is_empty() {
            return Vec::new();
        }

        let first_non_ws = self.chars.iter().position(|tc| !tc.ch.is_whitespace());
        let last_non_ws = self.chars.iter().rposition(|tc| !tc.ch.is_whitespace());
        let has_zwnj = norm_text.contains('\u{200C}') || norm_query.contains('\u{200C}');

        let mut hits = Vec::new();
        let mut cursor = 0usize;

        while cursor < norm_text.len() && hits.len() < MAX_SEARCH_HITS {
            let Some((match_start, match_end)) = (if has_zwnj {
                find_next_zwnj_match(&norm_text, &norm_query, cursor)
            } else {
                norm_text[cursor..]
                    .find(&norm_query)
                    .map(|rel| (cursor + rel, cursor + rel + norm_query.len()))
            }) else {
                break;
            };

            if match_start < byte_to_char.len()
                && match_end > match_start
                && match_end <= byte_to_char.len()
            {
                let first_char = byte_to_char[match_start];
                let last_char = byte_to_char[match_end - 1];
                let (lo, mut hi) = if first_char <= last_char {
                    (first_char, last_char)
                } else {
                    (last_char, first_char)
                };
                while hi + 1 < self.chars.len()
                    && self.chars[hi + 1].line_idx == self.chars[hi].line_idx
                    && is_arabic_diacritic(self.chars[hi + 1].ch)
                {
                    hi += 1;
                }

                let rects = self.merged_rects_for_range(lo, hi + 1);
                if !rects.is_empty() {
                    let snippet = self.contextual_snippet(lo, hi + 1, first_non_ws, last_non_ws);
                    hits.push(Hit {
                        text: snippet,
                        rects,
                    });
                }
            }

            // Advance past the matched substring (guaranteed > 0 because norm_query is non-empty).
            cursor = match_end;
        }

        hits
    }

    /// Select text dragged between `start` and `end` in displayed page points (top-left origin).
    ///
    /// Returns `Some(Hit)` containing the exact selected text and per-line highlight rectangles,
    /// or `None` if the drag does not intersect any text.
    pub fn select(&self, start: (f32, f32), end: (f32, f32)) -> Option<Hit> {
        if self.lines.is_empty()
            || self.chars.is_empty()
            || !start.0.is_finite()
            || !start.1.is_finite()
            || !end.0.is_finite()
            || !end.1.is_finite()
        {
            return None;
        }

        let first_orientation = self.lines[0].orientation;
        let single_orientation = self
            .lines
            .iter()
            .all(|line| line.orientation == first_orientation);

        let selected_indices: Vec<usize> = if single_orientation {
            self.select_oriented_lines(
                &(0..self.lines.len()).collect::<Vec<_>>(),
                first_orientation,
                start,
                end,
            )
        } else {
            self.select_mixed_orientation(start, end)
        };

        if selected_indices.is_empty() {
            return None;
        }

        self.hit_from_selected_chars(&selected_indices)
    }

    /// Returns `true` when `(x, y)` in displayed page points lies on or within
    /// `padding` page points of any non-whitespace character box on this page.
    pub fn contains_point(&self, x: f32, y: f32, padding: f32) -> bool {
        if self.lines.is_empty() || !x.is_finite() || !y.is_finite() || !padding.is_finite() {
            return false;
        }
        let pad = padding.max(0.0);
        for line in &self.lines {
            let [lx0, ly0, lx1, ly1] = line.bbox;
            if x < lx0 - pad || x > lx1 + pad || y < ly0 - pad || y > ly1 + pad {
                continue;
            }
            for tc in &self.chars[line.char_start..line.char_end] {
                if tc.ch.is_whitespace() {
                    continue;
                }
                if let Some([cx0, cy0, cx1, cy1]) = tc.rect
                    && x >= cx0 - pad
                    && x <= cx1 + pad
                    && y >= cy0 - pad
                    && y <= cy1 + pad
                {
                    return true;
                }
            }
        }
        false
    }

    /// Build a search-folded string and a parallel map from each UTF-8 byte offset back to
    /// its originating index in `self.chars`.
    fn build_search_index(&self) -> (String, Vec<usize>) {
        let mut norm = String::with_capacity(self.text.len());
        let mut byte_to_char = Vec::with_capacity(self.text.len());
        let mut sep_state = SearchSepState::Start;

        for (char_idx, tc) in self.chars.iter().enumerate() {
            push_search_folded_char(
                tc.ch,
                char_idx,
                &mut norm,
                &mut byte_to_char,
                &mut sep_state,
            );
        }

        trim_trailing_search_separators(&mut norm, &mut byte_to_char);
        (norm, byte_to_char)
    }

    /// Build a human-readable contextual snippet around `self.chars[start..end]`.
    fn contextual_snippet(
        &self,
        start: usize,
        end: usize,
        first_non_ws: Option<usize>,
        last_non_ws: Option<usize>,
    ) -> String {
        let len = self.chars.len();
        let raw_start = start.saturating_sub(SNIPPET_CONTEXT_CHARS);
        let raw_end = (end + SNIPPET_CONTEXT_CHARS).min(len);

        // Snap start forward to a whitespace boundary near `raw_start` if we truncated the left.
        let mut snip_start = raw_start;
        if raw_start > 0 {
            let search_hi = (raw_start + SNIPPET_SNAP_WINDOW).min(start);
            if let Some(ws_pos) = (raw_start..search_hi).find(|&i| self.chars[i].ch.is_whitespace())
            {
                snip_start = (ws_pos + 1).min(start);
            }
        }
        while snip_start < start && self.chars[snip_start].ch.is_whitespace() {
            snip_start += 1;
        }

        // Snap end backward to a whitespace boundary near `raw_end` if we truncated the right.
        let mut snip_end = raw_end;
        if raw_end < len {
            let search_lo = raw_end.saturating_sub(SNIPPET_SNAP_WINDOW).max(end);
            if let Some(ws_pos) = (search_lo..raw_end)
                .rev()
                .find(|&i| self.chars[i].ch.is_whitespace())
            {
                snip_end = ws_pos.max(end);
            }
        }
        while snip_end > end && self.chars[snip_end - 1].ch.is_whitespace() {
            snip_end -= 1;
        }

        let truncated_left = first_non_ws.is_some_and(|i| i < snip_start);
        let truncated_right = last_non_ws.is_some_and(|i| i >= snip_end);

        let mut out = String::new();
        if truncated_left {
            out.push('…');
        }

        let mut pending_space = false;
        for tc in &self.chars[snip_start..snip_end] {
            if tc.ch.is_whitespace() {
                if !out.is_empty() && !out.ends_with('…') {
                    pending_space = true;
                }
            } else {
                if pending_space {
                    out.push(' ');
                    pending_space = false;
                }
                out.push(tc.ch);
            }
        }

        if truncated_right {
            out.push('…');
        }

        out
    }

    /// Merge character rectangles in `self.chars[start..end]` into one rectangle per line.
    fn merged_rects_for_range(&self, start: usize, end: usize) -> Vec<(f32, f32, f32, f32)> {
        let mut rects: Vec<(f32, f32, f32, f32)> = Vec::new();
        let mut current: Option<(usize, [f32; 4])> = None;

        for tc in &self.chars[start..end] {
            let Some(r) = tc.rect else {
                if let Some((_, acc)) = current.take() {
                    push_rect_xywh(&mut rects, acc);
                }
                continue;
            };
            match &mut current {
                Some((line_idx, acc)) if *line_idx == tc.line_idx => {
                    acc[0] = acc[0].min(r[0]);
                    acc[1] = acc[1].min(r[1]);
                    acc[2] = acc[2].max(r[2]);
                    acc[3] = acc[3].max(r[3]);
                }
                Some((_, acc)) => {
                    push_rect_xywh(&mut rects, *acc);
                    current = Some((tc.line_idx, r));
                }
                None => {
                    current = Some((tc.line_idx, r));
                }
            }
        }

        if let Some((_, acc)) = current {
            push_rect_xywh(&mut rects, acc);
        }

        rects
    }

    /// Flow-order drag selection across a slice of line indices that all share `orientation`.
    fn select_oriented_lines(
        &self,
        line_indices: &[usize],
        orientation: Orientation,
        start: (f32, f32),
        end: (f32, f32),
    ) -> Vec<usize> {
        if line_indices.is_empty() {
            return Vec::new();
        }

        let s = orientation.project_point(start.0 as f64, start.1 as f64);
        let e = orientation.project_point(end.0 as f64, end.1 as f64);

        // Compute across bands for every candidate line (already sorted by across).
        let bands: Vec<(usize, f64, f64)> = line_indices
            .iter()
            .map(|&li| {
                let (ac_min, ac_max) = orientation.across_span(self.lines[li].bbox);
                (li, ac_min, ac_max)
            })
            .collect();

        // Order endpoints by across coordinate so `top` <= `bot` along line-progression axis.
        let (top, bot) = if s.1 <= e.1 { (s, e) } else { (e, s) };

        let first_pos = bands.iter().position(|&(_, _, ac_max)| ac_max >= top.1);
        let last_pos = bands.iter().rposition(|&(_, ac_min, _)| ac_min <= bot.1);

        let (Some(first_pos), Some(last_pos)) = (first_pos, last_pos) else {
            return Vec::new();
        };
        if first_pos > last_pos {
            return Vec::new();
        }

        let mut selected = Vec::new();

        if first_pos == last_pos {
            let (li, ac_min, ac_max) = bands[first_pos];
            // Both endpoints must overlap this line's across span (or bracket it across).
            if bot.1 < ac_min || top.1 > ac_max {
                return Vec::new();
            }

            let line = &self.lines[li];
            let (al_min, al_max) = if s.0 <= e.0 { (s.0, e.0) } else { (e.0, s.0) };

            for (ci, ch) in self
                .chars
                .iter()
                .enumerate()
                .take(line.char_end)
                .skip(line.char_start)
            {
                if ch.synthetic {
                    continue;
                }
                let Some(rect) = ch.rect else {
                    continue;
                };
                let (c_min, c_max) = orientation.along_span(rect);
                let c_mid = (c_min + c_max) * 0.5;
                let mid_inside = c_mid >= al_min && c_mid <= al_max;
                let drag_inside_char = al_min >= c_min && al_max <= c_max;
                if mid_inside || drag_inside_char {
                    selected.push(ci);
                }
            }
            if let (Some(&first_ci), Some(&last_ci)) = (selected.first(), selected.last()) {
                return (first_ci..=last_ci).collect();
            }
            return selected;
        }

        // Multi-line selection from `first_pos` through `last_pos`.
        for (pos, &(li, ac_min, ac_max)) in bands[first_pos..=last_pos].iter().enumerate() {
            let abs_pos = first_pos + pos;
            let line = &self.lines[li];

            if abs_pos == first_pos {
                if top.1 < ac_min {
                    // Drag started strictly before this line -> include entire line.
                    selected.extend(line.char_start..line.char_end);
                } else {
                    self.select_partial_line(line, orientation, top.0, true, &mut selected);
                }
            } else if abs_pos == last_pos {
                if bot.1 > ac_max {
                    // Drag ended strictly past this line -> include entire line.
                    selected.extend(line.char_start..line.char_end);
                } else {
                    self.select_partial_line(line, orientation, bot.0, false, &mut selected);
                }
            } else {
                selected.extend(line.char_start..line.char_end);
            }
        }

        selected
    }

    /// Append characters from `line` that lie past the start boundary (`from_start == true`)
    /// or before the end boundary (`from_start == false`), preserving intermediate synthetic
    /// spaces (including wide column gaps without a bounding rect).
    fn select_partial_line(
        &self,
        line: &TextLine,
        orientation: Orientation,
        along_bound: f64,
        from_start: bool,
        selected: &mut Vec<usize>,
    ) {
        let mut has_selected = false;
        let mut pending_synthetic: Option<usize> = None;

        for (ci, ch) in self
            .chars
            .iter()
            .enumerate()
            .take(line.char_end)
            .skip(line.char_start)
        {
            if ch.synthetic {
                if has_selected {
                    pending_synthetic = Some(ci);
                }
                continue;
            }
            let Some(rect) = ch.rect else {
                continue;
            };
            let (c_min, c_max) = orientation.along_span(rect);
            let c_mid = (c_min + c_max) * 0.5;
            let include = match (from_start, line.rtl) {
                (true, true) | (false, false) => {
                    c_mid <= along_bound || (along_bound >= c_min && along_bound <= c_max)
                }
                (true, false) | (false, true) => {
                    c_mid >= along_bound || (along_bound >= c_min && along_bound <= c_max)
                }
            };
            if include {
                if let Some(space_ci) = pending_synthetic.take() {
                    selected.push(space_ci);
                }
                selected.push(ci);
                has_selected = true;
            }
        }
    }

    /// Drag selection fallback when a page contains lines of mixed orientations.
    fn select_mixed_orientation(&self, start: (f32, f32), end: (f32, f32)) -> Vec<usize> {
        // Prefer an orientation group whose lines directly contain `start` or `end`.
        let start_orient = self
            .line_containing_point(start)
            .map(|i| self.lines[i].orientation);
        let end_orient = self
            .line_containing_point(end)
            .map(|i| self.lines[i].orientation);

        if let Some(orient) = start_orient.or(end_orient)
            && (start_orient.is_none() || end_orient.is_none() || start_orient == end_orient)
        {
            let group: Vec<usize> = self
                .lines
                .iter()
                .enumerate()
                .filter_map(|(i, l)| (l.orientation == orient).then_some(i))
                .collect();
            let result = self.select_oriented_lines(&group, orient, start, end);
            if !result.is_empty() {
                return result;
            }
        }

        // Spatial box intersection across all orientations in reading order.
        let rx0 = start.0.min(end.0);
        let ry0 = start.1.min(end.1);
        let rx1 = start.0.max(end.0);
        let ry1 = start.1.max(end.1);

        let mut selected = Vec::new();
        for (ci, tc) in self.chars.iter().enumerate() {
            let Some(r) = tc.rect else {
                continue;
            };
            let cx = (r[0] + r[2]) * 0.5;
            let cy = (r[1] + r[3]) * 0.5;
            let center_in_drag = cx >= rx0 && cx <= rx1 && cy >= ry0 && cy <= ry1;
            let drag_in_char = rx0 >= r[0] && rx1 <= r[2] && ry0 >= r[1] && ry1 <= r[3];
            if center_in_drag || drag_in_char {
                selected.push(ci);
            }
        }
        selected
    }

    fn line_containing_point(&self, p: (f32, f32)) -> Option<usize> {
        self.lines.iter().position(|line| {
            p.0 >= line.bbox[0] && p.0 <= line.bbox[2] && p.1 >= line.bbox[1] && p.1 <= line.bbox[3]
        })
    }

    fn hit_from_selected_chars(&self, indices: &[usize]) -> Option<Hit> {
        let mut text = String::new();
        let mut rects: Vec<(f32, f32, f32, f32)> = Vec::new();
        let mut current_rect: Option<(usize, [f32; 4])> = None;
        let mut prev_line: Option<usize> = None;

        // Trim any leading/trailing synthetic separators from the selection.
        let mut trimmed = indices;
        while trimmed.first().is_some_and(|&ci| self.chars[ci].synthetic) {
            trimmed = &trimmed[1..];
        }
        while trimmed.last().is_some_and(|&ci| self.chars[ci].synthetic) {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        if trimmed.is_empty() {
            return None;
        }

        for &ci in trimmed {
            let tc = &self.chars[ci];
            if tc.ch == '\n' {
                continue;
            }
            if let Some(pl) = prev_line
                && pl != tc.line_idx
            {
                text.push('\n');
            }
            text.push(tc.ch);
            prev_line = Some(tc.line_idx);

            if let Some(r) = tc.rect {
                match &mut current_rect {
                    Some((line_idx, acc)) if *line_idx == tc.line_idx => {
                        acc[0] = acc[0].min(r[0]);
                        acc[1] = acc[1].min(r[1]);
                        acc[2] = acc[2].max(r[2]);
                        acc[3] = acc[3].max(r[3]);
                    }
                    Some((_, acc)) => {
                        push_rect_xywh(&mut rects, *acc);
                        current_rect = Some((tc.line_idx, r));
                    }
                    None => {
                        current_rect = Some((tc.line_idx, r));
                    }
                }
            } else if let Some((_, acc)) = current_rect.take() {
                push_rect_xywh(&mut rects, acc);
            }
        }

        if let Some((_, acc)) = current_rect {
            push_rect_xywh(&mut rects, acc);
        }

        if text.is_empty() || rects.is_empty() {
            return None;
        }

        Some(Hit { text, rects })
    }
}

#[derive(Debug, Clone)]
struct TextChar {
    ch: char,
    line_idx: usize,
    rect: Option<[f32; 4]>,
    synthetic: bool,
}

#[derive(Debug, Clone)]
struct TextLine {
    char_start: usize,
    char_end: usize,
    bbox: [f32; 4],
    orientation: Orientation,
    rtl: bool,
}

/// Cardinal reading orientation in displayed page coordinates (top-left origin).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Orientation {
    /// Normal horizontal text reading left-to-right (+X), lines advancing downward (+Y).
    East,
    /// Rotated 90° CW text reading top-to-bottom (+Y), lines advancing leftward (-X).
    South,
    /// Rotated 270° CW text reading bottom-to-top (-Y), lines advancing rightward (+X).
    North,
    /// Rotated 180° text reading right-to-left (-X), lines advancing upward (-Y).
    West,
}

impl Orientation {
    fn from_baseline_dir(dx: f64, dy: f64) -> Self {
        if dx.abs() >= dy.abs() {
            if dx >= 0.0 { Self::East } else { Self::West }
        } else if dy >= 0.0 {
            Self::South
        } else {
            Self::North
        }
    }

    /// Project a displayed point `(x, y)` into `(along, across)` coordinates where
    /// `along` increases along the reading direction and `across` increases from line to line.
    fn project_point(self, x: f64, y: f64) -> (f64, f64) {
        match self {
            Self::East => (x, y),
            Self::South => (y, -x),
            Self::North => (-y, x),
            Self::West => (-x, -y),
        }
    }

    fn along_span(self, rect: [f32; 4]) -> (f64, f64) {
        match self {
            Self::East => (f64::from(rect[0]), f64::from(rect[2])),
            Self::South => (f64::from(rect[1]), f64::from(rect[3])),
            Self::North => (-f64::from(rect[3]), -f64::from(rect[1])),
            Self::West => (-f64::from(rect[2]), -f64::from(rect[0])),
        }
    }

    fn across_span(self, rect: [f32; 4]) -> (f64, f64) {
        match self {
            Self::East => (f64::from(rect[1]), f64::from(rect[3])),
            Self::South => (-f64::from(rect[2]), -f64::from(rect[0])),
            Self::North => (f64::from(rect[0]), f64::from(rect[2])),
            Self::West => (-f64::from(rect[3]), -f64::from(rect[1])),
        }
    }
}

#[derive(Debug, Clone)]
struct RawGlyph {
    ch: char,
    rect: [f32; 4],
    orientation: Orientation,
    along_min: f64,
    along_max: f64,
    across_center: f64,
    font_size: f64,
    stream_order: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RunSignature {
    len: usize,
    ctm: [u64; 6],
    first_transform: [u64; 6],
    first_code: u32,
    last_transform: [u64; 6],
    last_code: u32,
}

impl RunSignature {
    fn from_run(run: &GlyphRun<'_, '_>, ctm: Affine) -> Option<Self> {
        let glyphs = run.glyphs();
        let first = glyphs.first()?;
        let last = glyphs.last()?;
        Some(Self {
            len: glyphs.len(),
            ctm: affine_bits(ctm),
            first_transform: affine_bits(first.transform()),
            first_code: first.char_code(),
            last_transform: affine_bits(last.transform()),
            last_code: last.char_code(),
        })
    }
}

fn affine_bits(t: Affine) -> [u64; 6] {
    let c = t.as_coeffs();
    [
        c[0].to_bits(),
        c[1].to_bits(),
        c[2].to_bits(),
        c[3].to_bits(),
        c[4].to_bits(),
        c[5].to_bits(),
    ]
}

struct MarkedFrame {
    actual_text: Option<String>,
    glyph_start: usize,
    path_bbox: Option<Rect>,
}

struct TextExtractorDevice {
    clip_stack: Vec<Rect>,
    raw_glyphs: Vec<RawGlyph>,
    outline_bbox_cache: HashMap<u128, Option<Rect>>,
    marked_stack: Vec<MarkedFrame>,
    actual_text_stack: Vec<usize>,
    last_fill_sig: Option<RunSignature>,
    next_stream_order: usize,
}

impl TextExtractorDevice {
    fn new(page_rect: Rect) -> Self {
        Self {
            clip_stack: vec![page_rect],
            raw_glyphs: Vec::new(),
            outline_bbox_cache: HashMap::new(),
            marked_stack: Vec::new(),
            actual_text_stack: Vec::new(),
            last_fill_sig: None,
            next_stream_order: 0,
        }
    }

    fn current_clip(&self) -> Rect {
        self.clip_stack.last().copied().unwrap_or(Rect::ZERO)
    }

    fn has_active_actual_text(&self) -> bool {
        !self.actual_text_stack.is_empty()
    }

    fn record_path_bbox(&mut self, bbox: Rect) {
        let Some(&idx) = self.actual_text_stack.last() else {
            return;
        };
        let current_clip = self.current_clip();
        let clipped = bbox.intersect(current_clip);
        if clipped.width() > 0.0 && clipped.height() > 0.0 {
            let frame = &mut self.marked_stack[idx];
            frame.path_bbox = Some(match frame.path_bbox {
                Some(prev) => prev.union(clipped),
                None => clipped,
            });
        }
    }

    fn cached_outline_bbox(&mut self, glyph: &Glyph<'_>) -> Option<Rect> {
        match glyph {
            Glyph::Outline(outline_glyph) => {
                let key = outline_glyph.identifier().glyph_key();
                if let Some(&cached) = self.outline_bbox_cache.get(&key) {
                    return cached;
                }
                let path = outline_glyph.outline();
                let bbox = if path.elements().is_empty() {
                    None
                } else {
                    let r = path.bounding_box();
                    if r.x0.is_finite() && r.y0.is_finite() && r.x1.is_finite() && r.y1.is_finite()
                    {
                        Some(r)
                    } else {
                        None
                    }
                };
                self.outline_bbox_cache.insert(key, bbox);
                bbox
            }
            Glyph::Type3(_) => None,
        }
    }

    fn emit_text_in_rect(
        &mut self,
        text: &str,
        rect: [f32; 4],
        orientation: Orientation,
        font_size: f64,
        stream_order: usize,
    ) {
        let chars: Vec<char> = text.chars().filter(|&c| c != '\0').collect();
        if chars.is_empty() {
            return;
        }

        let count = chars.len();
        if count == 1 {
            let (along_min, along_max) = orientation.along_span(rect);
            let (across_min, across_max) = orientation.across_span(rect);
            self.raw_glyphs.push(RawGlyph {
                ch: chars[0],
                rect,
                orientation,
                along_min,
                along_max,
                across_center: (across_min + across_max) * 0.5,
                font_size,
                stream_order,
            });
            return;
        }

        // Subdivide a multi-character glyph or /ActualText span evenly along its writing axis.
        // /ActualText and ToUnicode give logical sequences. Assign visual
        // positions inside the glyph before the line is put in reading order.
        let n = count as f32;
        let visual = if chars.iter().any(|&c| is_rtl_char(c)) {
            let value: String = chars.iter().collect();
            let bidi = BidiInfo::new(&value, None);
            let levels: Vec<_> = value.char_indices().map(|(i, _)| bidi.levels[i]).collect();
            BidiInfo::reorder_visual(&levels)
                .into_iter()
                .map(|i| chars[i])
                .collect()
        } else {
            chars
        };
        for (i, ch) in visual.into_iter().enumerate() {
            let t0 = i as f32 / n;
            let t1 = (i + 1) as f32 / n;
            let sub_rect = subdivide_rect(rect, orientation, t0, t1);
            let (along_min, along_max) = orientation.along_span(sub_rect);
            let (across_min, across_max) = orientation.across_span(sub_rect);
            self.raw_glyphs.push(RawGlyph {
                ch,
                rect: sub_rect,
                orientation,
                along_min,
                along_max,
                across_center: (across_min + across_max) * 0.5,
                font_size,
                stream_order,
            });
        }
    }
}

impl<'a> Device<'a> for TextExtractorDevice {
    fn draw_path(&mut self, path: &BezPath, props: DrawProps<'a>, _: &DrawMode) {
        self.last_fill_sig = None;
        if self.has_active_actual_text() && !path.elements().is_empty() {
            let bbox = (props.transform * path.clone()).bounding_box();
            self.record_path_bbox(bbox);
        }
    }

    fn draw_rect(&mut self, rect: &Rect, props: DrawProps<'a>, _: &DrawMode) {
        self.last_fill_sig = None;
        if self.has_active_actual_text() {
            let bbox = props.transform.transform_rect_bbox(*rect);
            self.record_path_bbox(bbox);
        }
    }

    fn push_clip_path(&mut self, clip_path: &ClipPath) {
        let cur = self.current_clip();
        let next = cur.intersect(clip_path.path.bounding_box());
        self.clip_stack.push(next);
    }

    fn push_clip_rect(&mut self, rect: &Rect) {
        let cur = self.current_clip();
        self.clip_stack.push(cur.intersect(*rect));
    }

    fn push_transparency_group(
        &mut self,
        _: f32,
        _: Option<SoftMask<'a>>,
        _: BlendMode,
        _: bool,
        _: bool,
    ) {
        self.last_fill_sig = None;
    }

    fn draw_glyph_run(
        &mut self,
        glyph_run: &GlyphRun<'_, 'a>,
        props: DrawProps<'a>,
        draw_mode: &DrawMode,
    ) {
        // Hayro emits TextRenderingMode::FillStroke (and FillAndStrokeAndClip) as back-to-back
        // Fill and Stroke draw_glyph_run calls on the exact same GlyphRun. Deduplicate the second.
        let sig = RunSignature::from_run(glyph_run, props.transform);
        match draw_mode {
            DrawMode::Stroke(_) => {
                if sig.is_some() && self.last_fill_sig == sig {
                    self.last_fill_sig = None;
                    return;
                }
                self.last_fill_sig = None;
            }
            DrawMode::Fill(_) => {
                self.last_fill_sig = sig;
            }
            DrawMode::FillAndStroke(_, _) | DrawMode::Invisible => {
                self.last_fill_sig = None;
            }
        }

        let current_clip = self.current_clip();
        if current_clip.width() <= 0.0 || current_clip.height() <= 0.0 {
            return;
        }

        let glyphs = glyph_run.glyphs();
        if glyphs.is_empty() {
            return;
        }

        let writing_mode = glyph_run.writing_mode();
        let origins: Vec<Point> = glyphs
            .iter()
            .map(|g| (props.transform * g.transform()) * Point::ZERO)
            .collect();
        let in_actual_text = self.has_active_actual_text();

        for (idx, pos_glyph) in glyphs.iter().enumerate() {
            let decoded_text = match pos_glyph.as_unicode() {
                Some(BfString::Char(c)) if c != '\0' => Some(c.to_string()),
                Some(BfString::String(s)) => {
                    let cleaned: String = s.chars().filter(|&c| c != '\0').collect();
                    (!cleaned.is_empty()).then_some(cleaned)
                }
                _ => None,
            };

            let text_for_glyph = match decoded_text {
                Some(t) => t,
                None if in_actual_text => "\u{FFFD}".to_string(),
                None => continue,
            };

            let total_t = props.transform * pos_glyph.transform();
            let [a, b, c, d, _, _] = total_t.as_coeffs();
            let scale_x = a.hypot(b);
            let scale_y = c.hypot(d);
            let em_x = scale_x * 1000.0;
            let em_y = scale_y * 1000.0;
            if !em_x.is_finite() || !em_y.is_finite() || (em_x < 0.01 && em_y < 0.01) {
                continue;
            }

            let u = if scale_x > 1e-9 {
                (a / scale_x, b / scale_x)
            } else if scale_y > 1e-9 {
                (d / scale_y, -c / scale_y)
            } else {
                (1.0, 0.0)
            };
            let up = if scale_y > 1e-9 {
                (c / scale_y, d / scale_y)
            } else {
                (u.1, -u.0)
            };

            let outline_bbox = self.cached_outline_bbox(pos_glyph);

            let (gx0, gx1, gy0, gy1) = match writing_mode {
                WritingMode::Horizontal => {
                    let raw_adv = match &**pos_glyph {
                        Glyph::Outline(g) => g.advance_width(),
                        Glyph::Type3(g) => g.advance_width(),
                    }
                    .map(f64::from)
                    .filter(|w| w.is_finite() && *w > 0.0);

                    let mut adv_em = raw_adv
                        .or_else(|| outline_bbox.map(|r| r.x1.max(0.0)))
                        .unwrap_or(500.0);

                    // Guard against stretched fallback fonts overshooting an adjacent glyph
                    // on the same baseline within this run.
                    if idx + 1 < origins.len() && scale_x > 1e-9 {
                        let delta = origins[idx + 1] - origins[idx];
                        let along_pt = delta.x * u.0 + delta.y * u.1;
                        let perp_pt = (delta.x * up.0 + delta.y * up.1).abs();
                        if perp_pt < em_y * 0.15 && along_pt > 0.0 {
                            let step_em = along_pt / scale_x;
                            if step_em > 0.0 && adv_em > step_em * 1.15 {
                                adv_em = step_em;
                            }
                        }
                    }

                    let x0 = outline_bbox.map_or(0.0, |r| r.x0.clamp(-250.0, 0.0));
                    let x1 = outline_bbox
                        .map_or(adv_em, |r| adv_em.max(r.x1.min(adv_em + 250.0)))
                        .max(x0 + 10.0);
                    let y0 = outline_bbox.map_or(DEFAULT_DESCENT_EM, |r| {
                        DEFAULT_DESCENT_EM.min(r.y0.max(-350.0))
                    });
                    let y1 = outline_bbox.map_or(DEFAULT_ASCENT_EM, |r| {
                        DEFAULT_ASCENT_EM.max(r.y1.min(1150.0))
                    });
                    (x0, x1, y0, y1)
                }
                WritingMode::Vertical => {
                    let x0 = outline_bbox.map_or(0.0, |r| r.x0.min(0.0));
                    let x1 = outline_bbox.map_or(1000.0, |r| r.x1.max(1000.0));
                    let y0 =
                        outline_bbox.map_or(DEFAULT_DESCENT_EM, |r| r.y0.min(DEFAULT_DESCENT_EM));
                    let y1 =
                        outline_bbox.map_or(DEFAULT_ASCENT_EM, |r| r.y1.max(DEFAULT_ASCENT_EM));
                    (x0, x1, y0, y1)
                }
            };

            let glyph_rect = transformed_quad_bbox(total_t, gx0, gy0, gx1, gy1);
            if !glyph_rect.x0.is_finite()
                || !glyph_rect.y0.is_finite()
                || !glyph_rect.x1.is_finite()
                || !glyph_rect.y1.is_finite()
            {
                continue;
            }

            let clipped = glyph_rect.intersect(current_clip);
            if clipped.width() <= 0.0 || clipped.height() <= 0.0 {
                continue;
            }

            let glyph_area = (glyph_rect.width() * glyph_rect.height()).max(1e-6);
            let clipped_area = clipped.width() * clipped.height();
            let center = glyph_rect.center();
            if clipped_area < glyph_area * 0.25 && !current_clip.contains(center) {
                continue;
            }

            let orientation = match writing_mode {
                WritingMode::Horizontal => Orientation::from_baseline_dir(u.0, u.1),
                WritingMode::Vertical => Orientation::from_baseline_dir(-up.0, -up.1),
            };
            let font_size = em_y.max(em_x * 0.5).max(1.0);
            let stream_order = self.next_stream_order;
            self.next_stream_order += 1;

            let rect_f32 = [
                clipped.x0 as f32,
                clipped.y0 as f32,
                clipped.x1 as f32,
                clipped.y1 as f32,
            ];
            self.emit_text_in_rect(
                &text_for_glyph,
                rect_f32,
                orientation,
                font_size,
                stream_order,
            );
        }
    }

    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {
        self.last_fill_sig = None;
    }

    fn pop_clip(&mut self) {
        if self.clip_stack.len() > 1 {
            self.clip_stack.pop();
        }
    }

    fn pop_transparency_group(&mut self) {
        self.last_fill_sig = None;
    }

    fn begin_marked_content(&mut self, _tag: &[u8], properties: Option<&Dict<'_>>) {
        let actual_text = properties
            .and_then(|dict| dict.get::<PdfString<'_>>(ACTUAL_TEXT_KEY))
            .map(|raw| decode_pdf_text_string(raw.as_bytes()));

        if actual_text.is_some() {
            self.actual_text_stack.push(self.marked_stack.len());
        }

        self.marked_stack.push(MarkedFrame {
            actual_text,
            glyph_start: self.raw_glyphs.len(),
            path_bbox: None,
        });
    }

    fn end_marked_content(&mut self) {
        let Some(frame) = self.marked_stack.pop() else {
            return;
        };

        let Some(replacement) = frame.actual_text else {
            return;
        };
        self.actual_text_stack.pop();

        let drained: Vec<RawGlyph> = if frame.glyph_start <= self.raw_glyphs.len() {
            self.raw_glyphs.drain(frame.glyph_start..).collect()
        } else {
            Vec::new()
        };

        let cleaned: String = replacement.chars().filter(|&c| c != '\0').collect();
        if cleaned.is_empty() {
            return;
        }

        if let Some(first) = drained.first() {
            let mut union = first.rect;
            let mut max_font_size = first.font_size;
            for g in &drained[1..] {
                union[0] = union[0].min(g.rect[0]);
                union[1] = union[1].min(g.rect[1]);
                union[2] = union[2].max(g.rect[2]);
                union[3] = union[3].max(g.rect[3]);
                max_font_size = max_font_size.max(g.font_size);
            }
            self.emit_text_in_rect(
                &cleaned,
                union,
                first.orientation,
                max_font_size,
                first.stream_order,
            );
        } else if let Some(pb) = frame.path_bbox {
            let rect = [pb.x0 as f32, pb.y0 as f32, pb.x1 as f32, pb.y1 as f32];
            let font_size = pb.height().max(1.0);
            let stream_order = self.next_stream_order;
            self.next_stream_order += 1;
            self.emit_text_in_rect(&cleaned, rect, Orientation::East, font_size, stream_order);
        }
    }
}

fn extract_page_text<'a>(
    pdf_page: &'a Page<'a>,
    page_size: (f32, f32),
    interpreter_settings: &InterpreterSettings,
) -> PageText {
    let page_rect = Rect::new(0.0, 0.0, f64::from(page_size.0), f64::from(page_size.1));
    let initial_transform = pdf_page.initial_transform(true).to_kurbo();
    let cache = InterpreterCache::new();
    let mut context = Context::new(
        initial_transform,
        page_rect,
        &cache,
        pdf_page.xref(),
        interpreter_settings.clone(),
    );
    let mut device = TextExtractorDevice::new(page_rect);
    interpret_page(pdf_page, &mut context, &mut device);

    build_page_text(device.raw_glyphs)
}

fn build_page_text(mut raw_glyphs: Vec<RawGlyph>) -> PageText {
    if raw_glyphs.is_empty() {
        return PageText::default();
    }

    // Initial sort by (orientation, across_center, stream_order) to cluster glyphs into lines.
    raw_glyphs.sort_by(|a, b| {
        a.orientation
            .cmp(&b.orientation)
            .then_with(|| a.across_center.total_cmp(&b.across_center))
            .then_with(|| a.stream_order.cmp(&b.stream_order))
    });

    struct RawLine {
        orientation: Orientation,
        across_sum: f64,
        font_size_max: f64,
        glyphs: Vec<RawGlyph>,
        rtl: bool,
    }

    impl RawLine {
        fn across_avg(&self) -> f64 {
            self.across_sum / (self.glyphs.len().max(1) as f64)
        }
    }

    let mut raw_lines: Vec<RawLine> = Vec::new();
    for g in raw_glyphs {
        let merge_with_last = raw_lines.last().is_some_and(|line| {
            line.orientation == g.orientation
                && (g.across_center - line.across_avg()).abs()
                    <= LINE_MERGE_FACTOR * line.font_size_max.max(g.font_size).max(4.0)
        });

        if merge_with_last {
            let line = raw_lines.last_mut().expect("checked non-empty");
            line.across_sum += g.across_center;
            line.font_size_max = line.font_size_max.max(g.font_size);
            line.glyphs.push(g);
        } else {
            raw_lines.push(RawLine {
                orientation: g.orientation,
                across_sum: g.across_center,
                font_size_max: g.font_size,
                glyphs: vec![g],
                rtl: false,
            });
        }
    }

    // Order glyphs within each line, detect logical-order RTL runs, and drop fake-bold duplicates.
    for line in &mut raw_lines {
        line.rtl = detect_rtl_line(&line.glyphs);
        line.glyphs.sort_by(|a, b| {
            a.along_min
                .total_cmp(&b.along_min)
                .then_with(|| a.stream_order.cmp(&b.stream_order))
        });

        // Remove exact overlaid duplicates (e.g. synthetic fake-bold drawing the same glyph twice).
        let mut deduped: Vec<RawGlyph> = Vec::with_capacity(line.glyphs.len());
        for g in line.glyphs.drain(..) {
            let is_duplicate = deduped.last().is_some_and(|prev| {
                prev.ch == g.ch
                    && !g.ch.is_whitespace()
                    && rects_are_fake_bold_duplicate(prev.rect, g.rect)
            });
            if !is_duplicate {
                deduped.push(g);
            }
        }
        line.glyphs = deduped;
    }

    raw_lines.retain(|l| !l.glyphs.is_empty());

    // Final line order: by (orientation, across_avg, first_along).
    raw_lines.sort_by(|a, b| {
        a.orientation
            .cmp(&b.orientation)
            .then_with(|| a.across_avg().total_cmp(&b.across_avg()))
            .then_with(|| {
                let a_along = a.glyphs.first().map_or(0.0, |g| g.along_min);
                let b_along = b.glyphs.first().map_or(0.0, |g| g.along_min);
                a_along.total_cmp(&b_along)
            })
    });

    // Flatten into PageText with synthetic spaces and line breaks.
    let mut text = String::new();
    let mut chars = Vec::new();
    let mut lines = Vec::with_capacity(raw_lines.len());

    for (line_idx, raw_line) in raw_lines.into_iter().enumerate() {
        if line_idx > 0 {
            text.push('\n');
            chars.push(TextChar {
                ch: '\n',
                line_idx: line_idx - 1,
                rect: None,
                synthetic: true,
            });
        }

        let char_start = chars.len();
        let byte_start = text.len();
        let mut line_bbox: Option<[f32; 4]> = None;

        for (i, g) in raw_line.glyphs.iter().enumerate() {
            if i > 0 {
                let prev = &raw_line.glyphs[i - 1];
                let gap = g.along_min - prev.along_max;
                let ref_size = prev.font_size.min(g.font_size).max(1.0);
                if gap > ref_size * SPACE_GAP_FACTOR
                    && !prev.ch.is_whitespace()
                    && !g.ch.is_whitespace()
                {
                    let space_rect = if gap <= ref_size * MAX_MERGED_SPACE_GAP_FACTOR {
                        let r = gap_rect_between(prev.rect, g.rect, raw_line.orientation);
                        line_bbox = Some(union_rect_opt(line_bbox, r));
                        Some(r)
                    } else {
                        None
                    };
                    text.push(' ');
                    chars.push(TextChar {
                        ch: ' ',
                        line_idx,
                        rect: space_rect,
                        synthetic: true,
                    });
                }
            }

            text.push(g.ch);
            chars.push(TextChar {
                ch: g.ch,
                line_idx,
                rect: Some(g.rect),
                synthetic: false,
            });
            line_bbox = Some(union_rect_opt(line_bbox, g.rect));
        }

        let char_end = chars.len();
        let line = &text[byte_start..];
        if line.chars().any(is_rtl_char)
            && (raw_line.rtl || line.chars().any(|c| c.is_alphabetic() && !is_rtl_char(c)))
        {
            // Restore directional runs as units, preserving number order and
            // carrying each character's hit box along with it.
            let base = if raw_line.rtl {
                Level::rtl()
            } else {
                Level::ltr()
            };
            let bidi = BidiInfo::new(line, Some(base));
            let levels: Vec<_> = line.char_indices().map(|(i, _)| bidi.levels[i]).collect();
            let visual = chars[char_start..].to_vec();
            text.truncate(byte_start);
            for (dest, src) in BidiInfo::reorder_visual(&levels).into_iter().enumerate() {
                chars[char_start + dest] = visual[src].clone();
                text.push(visual[src].ch);
            }
        }
        lines.push(TextLine {
            char_start,
            char_end,
            bbox: line_bbox.unwrap_or([0.0; 4]),
            orientation: raw_line.orientation,
            rtl: raw_line.rtl,
        });
    }

    PageText { text, chars, lines }
}

/// Detect whether a visual line consists of RTL script glyphs emitted in decreasing-`along`
/// logical order so we preserve logical reading order instead of reversing the text.
fn detect_rtl_line(glyphs: &[RawGlyph]) -> bool {
    let mut rtl_count = 0usize;
    let mut letter_count = 0usize;
    for g in glyphs {
        if g.ch.is_alphabetic() {
            letter_count += 1;
            if is_rtl_char(g.ch) {
                rtl_count += 1;
            }
        }
    }

    if rtl_count == 0 || rtl_count * 2 < letter_count {
        return false;
    }

    let mut by_stream: Vec<&RawGlyph> = glyphs.iter().collect();
    by_stream.sort_by(|a, b| {
        a.stream_order
            .cmp(&b.stream_order)
            .then_with(|| a.along_min.total_cmp(&b.along_min))
    });

    let mut decreasing = 0usize;
    let mut increasing = 0usize;
    for pair in by_stream.windows(2) {
        if pair[0].stream_order == pair[1].stream_order {
            continue;
        }
        if !(is_rtl_char(pair[0].ch)
            && pair[0].ch.is_alphabetic()
            && is_rtl_char(pair[1].ch)
            && pair[1].ch.is_alphabetic())
        {
            continue;
        }
        let a_mid = (pair[0].along_min + pair[0].along_max) * 0.5;
        let b_mid = (pair[1].along_min + pair[1].along_max) * 0.5;
        if b_mid < a_mid - 0.5 {
            decreasing += 1;
        } else if b_mid > a_mid + 0.5 {
            increasing += 1;
        }
    }

    decreasing > increasing || increasing == 0
}

fn is_rtl_char(c: char) -> bool {
    matches!(
        c as u32,
        0x0590..=0x08FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF
    )
}

fn rects_are_fake_bold_duplicate(a: [f32; 4], b: [f32; 4]) -> bool {
    let aw = (a[2] - a[0]).max(0.0);
    let ah = (a[3] - a[1]).max(0.0);
    let bw = (b[2] - b[0]).max(0.0);
    let bh = (b[3] - b[1]).max(0.0);
    let min_area = (aw * ah).min(bw * bh);
    if min_area <= 1e-4 {
        return false;
    }

    let ix0 = a[0].max(b[0]);
    let iy0 = a[1].max(b[1]);
    let ix1 = a[2].min(b[2]);
    let iy1 = a[3].min(b[3]);
    let iw = (ix1 - ix0).max(0.0);
    let ih = (iy1 - iy0).max(0.0);
    let inter_area = iw * ih;

    let acx = (a[0] + a[2]) * 0.5;
    let acy = (a[1] + a[3]) * 0.5;
    let bcx = (b[0] + b[2]) * 0.5;
    let bcy = (b[1] + b[3]) * 0.5;
    let min_dim = aw.min(bw).min(ah).min(bh).max(1e-3);

    inter_area >= 0.85 * min_area && (acx - bcx).hypot(acy - bcy) <= 0.25 * min_dim
}

fn gap_rect_between(first: [f32; 4], second: [f32; 4], orientation: Orientation) -> [f32; 4] {
    match orientation {
        Orientation::East => [
            first[2].min(second[0]),
            first[1].min(second[1]),
            first[2].max(second[0]),
            first[3].max(second[3]),
        ],
        Orientation::West => [
            second[2].min(first[0]),
            first[1].min(second[1]),
            second[2].max(first[0]),
            first[3].max(second[3]),
        ],
        Orientation::South => [
            first[0].min(second[0]),
            first[3].min(second[1]),
            first[2].max(second[2]),
            first[3].max(second[1]),
        ],
        Orientation::North => [
            first[0].min(second[0]),
            second[3].min(first[1]),
            first[2].max(second[2]),
            second[3].max(first[1]),
        ],
    }
}

fn subdivide_rect(rect: [f32; 4], orientation: Orientation, t0: f32, t1: f32) -> [f32; 4] {
    let [x0, y0, x1, y1] = rect;
    match orientation {
        Orientation::East => {
            let w = x1 - x0;
            [x0 + w * t0, y0, x0 + w * t1, y1]
        }
        Orientation::West => {
            let w = x1 - x0;
            [x1 - w * t1, y0, x1 - w * t0, y1]
        }
        Orientation::South => {
            let h = y1 - y0;
            [x0, y0 + h * t0, x1, y0 + h * t1]
        }
        Orientation::North => {
            let h = y1 - y0;
            [x0, y1 - h * t1, x1, y1 - h * t0]
        }
    }
}

fn union_rect_opt(acc: Option<[f32; 4]>, r: [f32; 4]) -> [f32; 4] {
    match acc {
        Some(a) => [
            a[0].min(r[0]),
            a[1].min(r[1]),
            a[2].max(r[2]),
            a[3].max(r[3]),
        ],
        None => r,
    }
}

fn push_rect_xywh(out: &mut Vec<(f32, f32, f32, f32)>, r: [f32; 4]) {
    let w = (r[2] - r[0]).max(0.0);
    let h = (r[3] - r[1]).max(0.0);
    if w > 0.0 && h > 0.0 {
        out.push((r[0], r[1], w, h));
    }
}

fn transformed_quad_bbox(t: Affine, x0: f64, y0: f64, x1: f64, y1: f64) -> Rect {
    let corners = [
        t * Point::new(x0, y0),
        t * Point::new(x1, y0),
        t * Point::new(x1, y1),
        t * Point::new(x0, y1),
    ];
    let min_x = corners.iter().map(|p| p.x).fold(f64::INFINITY, f64::min);
    let min_y = corners.iter().map(|p| p.y).fold(f64::INFINITY, f64::min);
    let max_x = corners
        .iter()
        .map(|p| p.x)
        .fold(f64::NEG_INFINITY, f64::max);
    let max_y = corners
        .iter()
        .map(|p| p.y)
        .fold(f64::NEG_INFINITY, f64::max);
    Rect::new(min_x, min_y, max_x, max_y)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchSepState {
    Start,
    None,
    Zwnj,
    Space,
}

fn is_arabic_diacritic(ch: char) -> bool {
    matches!(
        ch,
        '\u{064B}'..='\u{065F}' | '\u{0670}' | '\u{06D6}'..='\u{06ED}'
    )
}

fn trim_trailing_search_separators(norm: &mut String, byte_to_source: &mut Vec<usize>) {
    while norm.ends_with(' ') || norm.ends_with('\u{200C}') {
        norm.pop();
        byte_to_source.truncate(norm.len());
    }
}

fn normalize_str_for_search(input: &str) -> (String, Vec<usize>) {
    let mut norm = String::with_capacity(input.len());
    let mut map = Vec::with_capacity(input.len());
    let mut sep_state = SearchSepState::Start;

    for (idx, ch) in input.chars().enumerate() {
        push_search_folded_char(ch, idx, &mut norm, &mut map, &mut sep_state);
    }

    trim_trailing_search_separators(&mut norm, &mut map);
    (norm, map)
}

fn push_search_folded_char(
    ch: char,
    source_idx: usize,
    norm: &mut String,
    byte_to_source: &mut Vec<usize>,
    sep_state: &mut SearchSepState,
) {
    if ch == '\u{00AD}' || is_arabic_diacritic(ch) {
        // Ignore soft hyphen and Arabic/Persian diacritics in search matching without stripping
        // non-Arabic combining marks.
        return;
    }

    if ch == '\u{200C}' {
        if *sep_state == SearchSepState::None {
            let prev_len = norm.len();
            norm.push('\u{200C}');
            let added_bytes = norm.len() - prev_len;
            byte_to_source.resize(byte_to_source.len() + added_bytes, source_idx);
            *sep_state = SearchSepState::Zwnj;
        }
        return;
    }

    if ch.is_whitespace() {
        match *sep_state {
            SearchSepState::None => {
                norm.push(' ');
                byte_to_source.push(source_idx);
                *sep_state = SearchSepState::Space;
            }
            SearchSepState::Zwnj => {
                // Real whitespace adjacent to ZWNJ upgrades the separator to a full word space.
                let popped = norm.pop();
                debug_assert_eq!(popped, Some('\u{200C}'));
                byte_to_source.truncate(norm.len());
                norm.push(' ');
                byte_to_source.push(source_idx);
                *sep_state = SearchSepState::Space;
            }
            SearchSepState::Start | SearchSepState::Space => {}
        }
        return;
    }

    *sep_state = SearchSepState::None;

    // Expand common Latin and Arabic lam-alef presentation-form ligatures.
    let ligature = match ch {
        '\u{FB00}' => Some("ff"),
        '\u{FB01}' => Some("fi"),
        '\u{FB02}' => Some("fl"),
        '\u{FB03}' => Some("ffi"),
        '\u{FB04}' => Some("ffl"),
        '\u{FB05}' | '\u{FB06}' => Some("st"),
        // Fold all Arabic lam-alef presentation forms (including madda/hamza variants) to "لا".
        '\u{FEF5}'..='\u{FEFC}' => Some("لا"),
        _ => None,
    };
    if let Some(expanded) = ligature {
        norm.push_str(expanded);
        byte_to_source.resize(byte_to_source.len() + expanded.len(), source_idx);
        return;
    }

    // Fold Arabic/Persian letter variants so searches match across keyboard layouts and spellings.
    let folded_char = match ch {
        '\u{064A}' | '\u{0649}' | '\u{0626}' => '\u{06CC}', // ي / ى / ئ -> ی
        '\u{0643}' => '\u{06A9}',                           // ك -> ک
        '\u{0622}' | '\u{0623}' | '\u{0625}' | '\u{0671}' => '\u{0627}', // آ / أ / إ / ٱ -> ا
        '\u{0629}' | '\u{06C0}' => '\u{0647}',              // ة / ۀ -> ه
        other => other,
    };

    for lower in folded_char.to_lowercase() {
        let prev_len = norm.len();
        norm.push(lower);
        let added_bytes = norm.len() - prev_len;
        byte_to_source.resize(byte_to_source.len() + added_bytes, source_idx);
    }
}

/// Find the next non-overlapping match in `haystack[start..]` where ZWNJ (`\u{200C}`) in either
/// `haystack` or `needle` acts as an optional boundary matching ZWNJ, a single space, or nothing,
/// while preserving strict word boundaries when neither side has a ZWNJ.
fn find_next_zwnj_match(haystack: &str, needle: &str, start: usize) -> Option<(usize, usize)> {
    let first_ch = needle.chars().next()?;
    let mut pos = start;
    while pos < haystack.len() {
        let rel = haystack[pos..].find(first_ch)?;
        let match_start = pos + rel;
        if let Some(match_end) = match_with_zwnj_at(haystack, match_start, needle) {
            return Some((match_start, match_end));
        }
        pos = match_start + first_ch.len_utf8();
    }
    None
}

fn match_with_zwnj_at(haystack: &str, start: usize, needle: &str) -> Option<usize> {
    let mut hi = start;
    let mut qi = 0usize;

    while qi < needle.len() {
        let q_ch = needle[qi..].chars().next()?;
        if hi >= haystack.len() {
            return None;
        }
        let h_ch = haystack[hi..].chars().next()?;

        match (h_ch, q_ch) {
            (' ' | '\u{200C}', ' ' | '\u{200C}') => {
                hi += h_ch.len_utf8();
                qi += q_ch.len_utf8();
            }
            ('\u{200C}', _) => {
                hi += h_ch.len_utf8();
            }
            (_, '\u{200C}') => {
                qi += q_ch.len_utf8();
            }
            _ if h_ch == q_ch => {
                hi += h_ch.len_utf8();
                qi += q_ch.len_utf8();
            }
            _ => return None,
        }
    }

    Some(hi)
}

/// Decode a PDF text string (ISO 32000-1 §7.9.2.2): UTF-16BE/LE with BOM, UTF-8 with BOM,
/// or PDFDocEncoding (Annex D.2).
fn decode_pdf_text_string(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes([c[0], c[1]]));
        return char::decode_utf16(units).filter_map(|r| r.ok()).collect();
    }

    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]));
        return char::decode_utf16(units).filter_map(|r| r.ok()).collect();
    }

    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }

    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if let Some(ch) = pdf_doc_encoding_to_char(b) {
            out.push(ch);
        }
    }
    out
}

fn pdf_doc_encoding_to_char(byte: u8) -> Option<char> {
    match byte {
        0x00..=0x17 => Some(byte as char),
        0x18 => Some('\u{02D8}'),
        0x19 => Some('\u{02C7}'),
        0x1A => Some('\u{02C6}'),
        0x1B => Some('\u{02D9}'),
        0x1C => Some('\u{02DD}'),
        0x1D => Some('\u{02DB}'),
        0x1E => Some('\u{02DA}'),
        0x1F => Some('\u{02DC}'),
        0x20..=0x7E => Some(byte as char),
        0x7F => None,
        0x80 => Some('\u{2022}'),
        0x81 => Some('\u{2020}'),
        0x82 => Some('\u{2021}'),
        0x83 => Some('\u{2026}'),
        0x84 => Some('\u{2014}'),
        0x85 => Some('\u{2013}'),
        0x86 => Some('\u{0192}'),
        0x87 => Some('\u{2044}'),
        0x88 => Some('\u{2039}'),
        0x89 => Some('\u{203A}'),
        0x8A => Some('\u{2212}'),
        0x8B => Some('\u{2030}'),
        0x8C => Some('\u{201E}'),
        0x8D => Some('\u{201C}'),
        0x8E => Some('\u{201D}'),
        0x8F => Some('\u{2018}'),
        0x90 => Some('\u{2019}'),
        0x91 => Some('\u{201A}'),
        0x92 => Some('\u{2122}'),
        0x93 => Some('\u{FB01}'),
        0x94 => Some('\u{FB02}'),
        0x95 => Some('\u{0141}'),
        0x96 => Some('\u{0152}'),
        0x97 => Some('\u{0160}'),
        0x98 => Some('\u{0178}'),
        0x99 => Some('\u{017D}'),
        0x9A => Some('\u{0131}'),
        0x9B => Some('\u{0142}'),
        0x9C => Some('\u{0153}'),
        0x9D => Some('\u{0161}'),
        0x9E => Some('\u{017E}'),
        0x9F => None,
        0xA0 => Some('\u{20AC}'),
        0xA1..=0xFF => char::from_u32(u32::from(byte)),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use crate::pdf::Pdf;

    fn ink_pdf_path() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("reference")
            .join("ink.pdf")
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

    fn build_single_page_helvetica_pdf(
        media_box: [f32; 4],
        crop_box: Option<[f32; 4]>,
        rotate: i32,
        stream: &str,
    ) -> Pdf {
        let crop_entry = crop_box
            .map(|c| format!(" /CropBox [ {} {} {} {} ]", c[0], c[1], c[2], c[3]))
            .unwrap_or_default();
        let rotate_entry = if rotate != 0 {
            format!(" /Rotate {rotate}")
        } else {
            String::new()
        };

        let bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [ {} {} {} {} ]{crop_entry}{rotate_entry} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
                media_box[0], media_box[1], media_box[2], media_box[3]
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                .to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream.len(),
                stream
            ),
        ]);

        Pdf::from_bytes(bytes).expect("synthetic Helvetica PDF should parse")
    }

    #[test]
    fn api_traits_defaults_and_bounds() {
        fn assert_page_text_traits<T: Send + std::fmt::Debug + Default>() {}
        fn assert_hit_traits<T: std::fmt::Debug + Clone>() {}

        assert_page_text_traits::<PageText>();
        assert_hit_traits::<Hit>();

        let empty = PageText::default();
        assert!(empty.search("anything").is_empty());
        assert!(empty.search("").is_empty());
        assert!(empty.select((0.0, 0.0), (100.0, 100.0)).is_none());

        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");
        assert!(pdf.page_text(3).is_err());
        assert!(pdf.page_text(usize::MAX).is_err());
    }

    #[test]
    fn real_fixture_ink_pdf_extract_search_and_select() {
        let pdf = Pdf::open(&ink_pdf_path()).expect("ink.pdf should open");

        let p0 = pdf.page_text(0).expect("page 0 text");
        let p1 = pdf.page_text(1).expect("page 1 text");
        let p2 = pdf.page_text(2).expect("page 2 text");

        // Case-insensitive search on real text fixture.
        let hits = p0.search("page 1");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].text, "Page 1");
        assert_eq!(hits[0].rects.len(), 1);

        let (x, y, w, h) = hits[0].rects[0];
        // "Page 1" is drawn at PDF (40, 740) at 24pt on 612x792 page -> displayed top-left y ~= 31..57.
        assert!((38.0..=42.0).contains(&x), "unexpected x={x}");
        assert!((24.0..=40.0).contains(&y), "unexpected y={y}");
        assert!((60.0..=100.0).contains(&w), "unexpected w={w}");
        assert!((18.0..=32.0).contains(&h), "unexpected h={h}");

        // Cross-page isolation: page 0 does not contain "Page 2", while pages 1 & 2 do.
        assert!(p0.search("Page 2").is_empty());
        assert_eq!(p1.search("Page 2").len(), 1);
        assert_eq!(p2.search("Page 3").len(), 1);

        // Exact drag selection on "Page 1" (full line, partial word forward, and partial word backward).
        let mid_y = y + h * 0.5;
        let full = p0
            .select((x - 5.0, mid_y), (x + w + 5.0, mid_y))
            .expect("full line drag should select Page 1");
        assert_eq!(full.text, "Page 1");
        assert_eq!(full.rects.len(), 1);

        let partial_end_x = x + w * 0.72;
        let forward = p0
            .select((x + 1.0, mid_y), (partial_end_x, mid_y))
            .expect("forward drag over 'Page'");
        assert_eq!(forward.text, "Page");

        let backward = p0
            .select((partial_end_x, mid_y), (x + 1.0, mid_y))
            .expect("backward drag over 'Page'");
        assert_eq!(backward.text, "Page");
        assert_eq!(backward.rects, forward.rects);

        // Dragging in blank whitespace (including vertical drags in the right margin) yields None.
        assert!(p0.select((300.0, 500.0), (420.0, 540.0)).is_none());
        assert!(
            p0.select((300.0, y - 10.0), (350.0, y + h + 10.0))
                .is_none()
        );
        assert!(p0.select((f32::NAN, mid_y), (x + w, mid_y)).is_none());
        assert!(p0.select((x, f32::INFINITY), (x + w, mid_y)).is_none());
    }

    #[test]
    fn multiline_search_snippets_tj_spaces_and_multiline_selection() {
        let stream = "\
BT\n\
/F1 12 Tf\n\
72 740 Td\n\
(The quick brown fox jumps over the lazy dog near the quiet river bank.) Tj\n\
0 -20 Td\n\
[(Alpha) -320 (beta) -320 (gamma)] TJ\n\
0 -20 Td\n\
(delta epsilon fox again) Tj\n\
ET\n";

        let pdf = build_single_page_helvetica_pdf([0.0, 0.0, 612.0, 792.0], None, 0, stream);
        let pt = pdf.page_text(0).expect("extract multiline page");

        // Search finds both occurrences of "fox" with contextual snippets shorter than full page text.
        let fox_hits = pt.search("fox");
        assert_eq!(fox_hits.len(), 2);
        assert!(fox_hits[0].text.contains("fox"));
        assert!(fox_hits[0].text.contains("brown"));
        assert!(fox_hits[0].text.len() < pt.text.len());
        assert!(fox_hits[1].text.contains("delta epsilon fox again"));

        // TJ negative kerning gap produces searchable synthetic spaces.
        let tj_hits = pt.search("alpha beta gamma");
        assert_eq!(tj_hits.len(), 1);
        assert_eq!(tj_hits[0].rects.len(), 1);

        // Cross-line search matches across newline and emits 2 line rectangles.
        let cross_hits = pt.search("gamma delta");
        assert_eq!(cross_hits.len(), 1);
        assert_eq!(cross_hits[0].rects.len(), 2);

        // Multi-line selection (forward & backward) across lines 1 and 2.
        let beta_rect = pt.search("beta")[0].rects[0];
        let eps_rect = pt.search("epsilon")[0].rects[0];
        let start = (beta_rect.0 + 1.0, beta_rect.1 + beta_rect.3 * 0.5);
        let end = (eps_rect.0 + eps_rect.2 - 1.0, eps_rect.1 + eps_rect.3 * 0.5);

        let sel_fwd = pt.select(start, end).expect("multiline forward select");
        assert_eq!(sel_fwd.text, "beta gamma\ndelta epsilon");
        assert_eq!(sel_fwd.rects.len(), 2);

        let sel_bwd = pt.select(end, start).expect("multiline backward select");
        assert_eq!(sel_bwd.text, sel_fwd.text);
        assert_eq!(sel_bwd.rects, sel_fwd.rects);

        // Empty / whitespace-only query returns no hits.
        assert!(pt.search("").is_empty());
        assert!(pt.search("   \t\n  ").is_empty());
    }

    #[test]
    fn crop_box_and_rotations_0_90_180_270() {
        // MediaBox [0 0 400 600], CropBox [50 100 350 500] -> base size 300x400.
        // "Visible" sits at PDF (70, 450) -> crop-relative (20, 350), top-left unrotated (20, 50).
        // "Outside" sits at PDF (5, 20) -> outside CropBox, must be clipped out.
        let stream = "\
BT\n\
/F1 12 Tf\n\
1 0 0 1 70 450 Tm\n\
(Visible) Tj\n\
1 0 0 1 5 20 Tm\n\
(Outside) Tj\n\
ET\n";

        for rotate in [0, 90, 180, 270] {
            let pdf = build_single_page_helvetica_pdf(
                [0.0, 0.0, 400.0, 600.0],
                Some([50.0, 100.0, 350.0, 500.0]),
                rotate,
                stream,
            );
            let (page_w, page_h) = pdf.sizes()[0];
            let pt = pdf.page_text(0).expect("extract cropped/rotated page");

            assert!(
                pt.search("Outside").is_empty(),
                "rotate={rotate}: text outside CropBox must be excluded"
            );

            let hits = pt.search("Visible");
            assert_eq!(hits.len(), 1, "rotate={rotate}: 'Visible' should be found");
            assert_eq!(hits[0].rects.len(), 1);
            let (x, y, w, h) = hits[0].rects[0];

            // Must lie strictly within displayed page bounds.
            assert!(
                x >= 0.0 && y >= 0.0 && x + w <= page_w + 0.5 && y + h <= page_h + 0.5,
                "rotate={rotate}: rect ({x}, {y}, {w}, {h}) outside page ({page_w}x{page_h})"
            );

            // Check expected displayed anchor position for each rotation:
            // Unrotated top-left anchor is ~(20, 50) on 300x400.
            // Rotate 90 CW (400x300): (x', y') = (400 - y, x) ~= (350, 20), text runs downward (+y).
            // Rotate 180 (300x400):   (x', y') = (300 - x, 400 - y) ~= (280, 350), text runs leftward (-x).
            // Rotate 270 CW (400x300):(x', y') = (y, 300 - x) ~= (50, 280), text runs upward (-y).
            match rotate {
                0 => {
                    assert!((18.0..=24.0).contains(&x), "r0 x={x}");
                    assert!((36.0..=46.0).contains(&y), "r0 y={y}");
                    assert!(w > h, "r0 should be horizontal: w={w}, h={h}");
                }
                90 => {
                    assert!(
                        (345.0..=365.0).contains(&(x + w * 0.5)),
                        "r90 cx={}",
                        x + w * 0.5
                    );
                    assert!((18.0..=24.0).contains(&y), "r90 y={y}");
                    assert!(h > w, "r90 should be vertical: w={w}, h={h}");
                }
                180 => {
                    assert!((276.0..=284.0).contains(&(x + w)), "r180 right={}", x + w);
                    assert!((354.0..=364.0).contains(&(y + h)), "r180 bottom={}", y + h);
                    assert!(w > h, "r180 should be horizontal: w={w}, h={h}");
                }
                270 => {
                    assert!(
                        (35.0..=55.0).contains(&(x + w * 0.5)),
                        "r270 cx={}",
                        x + w * 0.5
                    );
                    assert!((276.0..=284.0).contains(&(y + h)), "r270 bottom={}", y + h);
                    assert!(h > w, "r270 should be vertical: w={w}, h={h}");
                }
                _ => unreachable!(),
            }

            // Drag selection across the displayed rect must return "Visible" for all rotations!
            let sel = pt
                .select((x - 2.0, y - 2.0), (x + w + 2.0, y + h + 2.0))
                .unwrap_or_else(|| panic!("rotate={rotate}: selection across rect failed"));
            assert_eq!(sel.text, "Visible", "rotate={rotate}");
        }
    }

    #[test]
    fn unicode_tounicode_cmap_persian_ligatures_surrogates_and_actual_text() {
        // Custom ToUnicode CMap mapping 1-byte codes to:
        // 0x41 -> U+0633 (س), 0x42 -> U+0644 (ل), 0x43 -> U+0627 (ا), 0x44 -> U+0645 (م)
        // 0x45 -> U+0043 (C), 0x46 -> U+0061 (a), 0x47 -> U+0066 (f), 0x48 -> U+00E9 (é)
        // 0x49 -> U+FB01 (ﬁ presentation ligature)
        // 0x4A -> "fi" (multi-char bfchar expansion)
        // 0x4B -> U+1F600 (😀 via UTF-16 surrogate pair D83D DE00)
        let to_unicode_cmap = "\
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
11 beginbfchar
<41> <0633>
<42> <0644>
<43> <0627>
<44> <0645>
<45> <0043>
<46> <0061>
<47> <0066>
<48> <00E9>
<49> <FB01>
<4A> <00660069>
<4B> <D83DDE00>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end
";

        // Line 1: Persian "سلام" via ToUnicode
        // Line 2: "Café" + ligature "ﬁle" + multi-char "fi" + emoji "😀"
        // Line 3: /ActualText with UTF-16BE Persian "ایران" (<FEFF062706CC063106270646>)
        let stream = "\
BT\n\
/F1 14 Tf\n\
72 720 Td\n\
(ABCD) Tj\n\
0 -24 Td\n\
(EFGH I) Tj\n\
/F2 14 Tf\n\
(le ) Tj\n\
/F1 14 Tf\n\
(J K) Tj\n\
0 -24 Td\n\
/Span << /ActualText <FEFF062706CC063106270646> >> BDC\n\
/F2 14 Tf\n\
(XXXXX) Tj\n\
EMC\n\
ET\n";

        let bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> /Contents 7 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 5 0 R >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                to_unicode_cmap.len(),
                to_unicode_cmap
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream.len(),
                stream
            ),
        ]);

        let pdf = Pdf::from_bytes(bytes).expect("Unicode PDF should parse");
        let pt = pdf.page_text(0).expect("extract Unicode page");

        // Persian via ToUnicode.
        let persian_hits = pt.search("سلام");
        assert_eq!(persian_hits.len(), 1);
        assert!(persian_hits[0].text.contains("سلام"));

        // Accented Latin case-insensitive search.
        assert_eq!(pt.search("CAFÉ").len(), 1);
        assert_eq!(pt.search("café").len(), 1);

        // Presentation-form ligature U+FB01 ("ﬁle") matches ASCII "file".
        assert_eq!(pt.search("file").len(), 1);

        // Multi-char ToUnicode ligature ("fi") and non-BMP emoji (😀).
        assert_eq!(pt.search("fi").len(), 2); // once in "ﬁle", once in standalone "fi"
        assert_eq!(pt.search("😀").len(), 1);

        // /ActualText UTF-16BE Persian "ایران", plus Arabic-Yeh search folding ("ايران").
        assert_eq!(pt.search("ایران").len(), 1);
        assert_eq!(pt.search("ايران").len(), 1);
        assert!(pt.search("XXXXX").is_empty());

        // Drag selection over /ActualText returns exact Unicode text.
        let iran_rect = pt.search("ایران")[0].rects[0];
        let sel = pt
            .select(
                (iran_rect.0 - 1.0, iran_rect.1 + iran_rect.3 * 0.5),
                (
                    iran_rect.0 + iran_rect.2 + 1.0,
                    iran_rect.1 + iran_rect.3 * 0.5,
                ),
            )
            .expect("select over /ActualText");
        assert_eq!(sel.text, "ایران");
    }

    #[test]
    fn invisible_ocr_text_fill_stroke_dedup_and_clip_path() {
        let stream = "\
BT\n\
/F1 12 Tf\n\
3 Tr\n\
72 740 Td\n\
(InvisibleOCR) Tj\n\
2 Tr\n\
0 -20 Td\n\
(StrokedOnce) Tj\n\
0 Tr\n\
ET\n\
q\n\
200 600 100 100 re W n\n\
BT\n\
/F1 12 Tf\n\
72 650 Td\n\
(ClippedAway) Tj\n\
140 0 Td\n\
(InsideClip) Tj\n\
ET\n\
Q\n";

        let pdf = build_single_page_helvetica_pdf([0.0, 0.0, 612.0, 792.0], None, 0, stream);
        let pt = pdf.page_text(0).expect("extract special modes");

        // Invisible text (3 Tr) must be extracted for OCR PDFs.
        assert_eq!(pt.search("InvisibleOCR").len(), 1);

        // FillStroke text (2 Tr) must not be duplicated.
        assert_eq!(pt.search("StrokedOnce").len(), 1);
        assert_eq!(pt.text.matches("StrokedOnce").count(), 1);

        // Clipped path hides "ClippedAway" and keeps "InsideClip".
        assert!(pt.search("ClippedAway").is_empty());
        assert_eq!(pt.search("InsideClip").len(), 1);
    }

    // Pango/Cairo, Vazirmatn: lam-alef has a two-character /ActualText span.
    #[test]
    fn mixed_persian_search_and_copy_keep_ligatures_and_numbers() {
        let pdf =
            Pdf::from_bytes(include_bytes!("../../reference/mixed-text.pdf").to_vec()).unwrap();
        let page = pdf.page_text(0).unwrap();
        let hits = page.search("سلام");
        assert_eq!(hits.len(), 2);
        assert_eq!(page.search("2026").len(), 1);
        assert!(page.search("6202").is_empty());
        for hit in hits {
            let (x, y, w, h) = hit.rects[0];
            let word = page.select((x + w, y + h * 0.5), (x, y + h * 0.5)).unwrap();
            assert_eq!(word.text, "سلام");
        }
        let all = page.select((0., 0.), (400., 160.)).unwrap();
        assert_eq!(all.text, "سلام دنیا\nتست 2026 فارسی\nEnglish سلام World");
    }

    #[test]
    fn rtl_logical_order_stream_preserved() {
        // Simulate a PDF that positions Persian glyphs right-to-left (decreasing X) in logical order.
        let to_unicode_cmap = "\
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
4 beginbfchar
<41> <0633>
<42> <0644>
<43> <0627>
<44> <0645>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end
";
        let stream = "\
BT\n\
/F1 14 Tf\n\
1 0 0 1 200 720 Tm (A) Tj\n\
1 0 0 1 188 720 Tm (B) Tj\n\
1 0 0 1 178 720 Tm (C) Tj\n\
1 0 0 1 166 720 Tm (D) Tj\n\
ET\n";

        let bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 5 0 R >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                to_unicode_cmap.len(),
                to_unicode_cmap
            ),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream.len(),
                stream
            ),
        ]);

        let pdf = Pdf::from_bytes(bytes).expect("RTL PDF should parse");
        let pt = pdf.page_text(0).expect("extract RTL page");

        assert_eq!(pt.search("سلام").len(), 1);
        let r = pt.search("سلام")[0].rects[0];
        let sel = pt
            .select(
                (r.0 - 2.0, r.1 + r.3 * 0.5),
                (r.0 + r.2 + 2.0, r.1 + r.3 * 0.5),
            )
            .expect("select RTL word");
        assert_eq!(sel.text, "سلام");
    }

    #[test]
    fn form_xobject_and_wide_column_gap_selection() {
        let form_stream = "BT /F1 12 Tf 0 0 Td (FormText) Tj ET\n";
        let page_stream = "\
q 1 0 0 1 60 720 cm /Fm1 Do Q\n\
BT /F1 12 Tf 60 680 Td (LeftCol) Tj 300 0 Td (RightCol) Tj ET\n";

        let bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] /Resources << /Font << /F1 4 0 R >> /XObject << /Fm1 5 0 R >> >> /Contents 6 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_string(),
            format!(
                "<< /Type /XObject /Subtype /Form /BBox [ -10 -10 200 40 ] /Resources << /Font << /F1 4 0 R >> >> /Length {} >>\nstream\n{}endstream",
                form_stream.len(),
                form_stream
            ),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                page_stream.len(),
                page_stream
            ),
        ]);

        let pdf = Pdf::from_bytes(bytes).expect("Form XObject PDF should parse");
        let pt = pdf.page_text(0).expect("extract Form XObject page");

        // Text inside Form XObject is extracted at its transformed displayed coordinates.
        let fm_hits = pt.search("FormText");
        assert_eq!(fm_hits.len(), 1);
        let (fx, fy, fw, fh) = fm_hits[0].rects[0];
        assert!((58.0..=64.0).contains(&fx), "unexpected FormText x={fx}");
        assert!((55.0..=72.0).contains(&fy), "unexpected FormText y={fy}");
        assert!(fw > 30.0 && fh > 8.0);

        // Wide column gap: dragging purely inside the empty gap returns None.
        let left_r = pt.search("LeftCol")[0].rects[0];
        let right_r = pt.search("RightCol")[0].rects[0];
        let row_y = left_r.1 + left_r.3 * 0.5;
        assert!(pt.select((160.0, row_y), (260.0, row_y)).is_none());

        // Selecting across both columns returns separated text and 2 distinct tight rects.
        let both = pt
            .select(
                (left_r.0 - 2.0, row_y),
                (right_r.0 + right_r.2 + 2.0, row_y),
            )
            .expect("select across both columns");
        assert_eq!(both.text, "LeftCol RightCol");
        assert_eq!(both.rects.len(), 2);
    }

    #[test]
    fn dense_page_search_caps_materialized_hits_at_limit() {
        let mut raw_glyphs = Vec::with_capacity(15_200);
        let mut stream_order = 0usize;

        // Leading whitespace line to verify O(1) left-truncation bounds.
        for col in 0..40 {
            let x = 20.0 + col as f32 * 4.0;
            raw_glyphs.push(RawGlyph {
                ch: ' ',
                rect: [x, 10.0, x + 3.0, 20.0],
                orientation: Orientation::East,
                along_min: f64::from(x),
                along_max: f64::from(x + 3.0),
                across_center: 15.0,
                font_size: 10.0,
                stream_order,
            });
            stream_order += 1;
        }

        // 150 lines x 100 'a' glyphs = 15,000 matches (> MAX_SEARCH_HITS).
        for row in 0..150 {
            let y0 = 30.0 + row as f32 * 14.0;
            let y1 = y0 + 10.0;
            for col in 0..100 {
                let x0 = 20.0 + col as f32 * 5.0;
                let x1 = x0 + 4.5;
                raw_glyphs.push(RawGlyph {
                    ch: 'a',
                    rect: [x0, y0, x1, y1],
                    orientation: Orientation::East,
                    along_min: f64::from(x0),
                    along_max: f64::from(x1),
                    across_center: f64::from((y0 + y1) * 0.5),
                    font_size: 10.0,
                    stream_order,
                });
                stream_order += 1;
            }
        }

        // Trailing whitespace line to verify O(1) right-truncation bounds.
        for col in 0..40 {
            let x = 20.0 + col as f32 * 4.0;
            raw_glyphs.push(RawGlyph {
                ch: ' ',
                rect: [x, 2200.0, x + 3.0, 2210.0],
                orientation: Orientation::East,
                along_min: f64::from(x),
                along_max: f64::from(x + 3.0),
                across_center: 2205.0,
                font_size: 10.0,
                stream_order,
            });
            stream_order += 1;
        }

        let page = build_page_text(raw_glyphs);
        let hits = page.search("a");
        assert_eq!(hits.len(), MAX_SEARCH_HITS);
        assert!(!hits[0].text.starts_with('…'));
        assert!(hits[0].text.ends_with('…'));
        assert!(hits[500].text.starts_with('…'));
        assert!(hits[500].text.ends_with('…'));
        assert!(hits.iter().all(|h| {
            !h.rects.is_empty() && h.text.chars().count() <= 2 * SNIPPET_CONTEXT_CHARS + 4
        }));
    }

    #[test]
    fn mixed_persian_rtl_digits_latin_copy_and_search_regressions() {
        // Real Pango/Cairo Vazirmatn fixture with lam-alef /ActualText, mixed digits, and Latin.
        let pdf =
            Pdf::from_bytes(include_bytes!("../../reference/mixed-text.pdf").to_vec()).unwrap();
        let page = pdf.page_text(0).unwrap();

        for query in [
            "سلام دنیا",
            "تست 2026",
            "2026 فارسی",
            "تست 2026 فارسی",
            "English سلام",
            "سلام World",
            "دنیا",
            "دنيا",
            "فارسي",
        ] {
            let found = page.search(query);
            assert_eq!(found.len(), 1, "expected 1 hit for query '{query}'");
            assert_eq!(found[0].rects.len(), 1);
        }
        assert!(page.search("6202").is_empty());

        // Drag-select digits and mixed phrases in both directions.
        for phrase in ["2026", "تست 2026", "2026 فارسی", "English سلام", "سلام World"]
        {
            let (x, y, w, h) = page.search(phrase)[0].rects[0];
            let mid_y = y + h * 0.5;
            let fwd = page
                .select((x + 0.5, mid_y), (x + w - 0.5, mid_y))
                .unwrap_or_else(|| panic!("forward select failed for '{phrase}'"));
            let bwd = page
                .select((x + w - 0.5, mid_y), (x + 0.5, mid_y))
                .unwrap_or_else(|| panic!("backward select failed for '{phrase}'"));
            assert_eq!(fwd.text, phrase);
            assert_eq!(bwd.text, phrase);
            assert_eq!(fwd.rects, bwd.rects);
        }

        // Multi-line drag from RTL line 1 ("دنیا") through RTL+digit line 2 into LTR line 3 ("English").
        let donya = page.search("دنیا")[0].rects[0];
        let english = page.search("English")[0].rects[0];
        let start = (donya.0 + donya.2 - 0.5, donya.1 + donya.3 * 0.5);
        let end = (english.0 + english.2 - 0.5, english.1 + english.3 * 0.5);
        let multi_fwd = page.select(start, end).expect("multiline bidi forward");
        let multi_bwd = page.select(end, start).expect("multiline bidi backward");
        assert_eq!(multi_fwd.text, "دنیا\nتست 2026 فارسی\nEnglish");
        assert_eq!(multi_bwd.text, multi_fwd.text);
        assert_eq!(multi_bwd.rects, multi_fwd.rects);

        // Synthetic visual-run-order RTL lines: short RTL words + /ActualText lam-alef + digits,
        // single-letter RTL tokens + digits, Persian digits, and raw U+FEFC lam-alef search folding.
        let to_unicode_cmap = "\
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
13 beginbfchar
<41> <0645>
<42> <0627>
<43> <062F>
<44> <062A>
<45> <0633>
<46> <0641>
<47> <0631>
<48> <06CC>
<4D> <06F2>
<4E> <06F0>
<4F> <06F6>
<4C> <FEFC>
<50> <0644>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end
";
        // Line 1 (y=720): "لا 2026 ما" in visual-run order (ما left, 2026 mid, /ActualText لا right).
        // Line 2 (y=690): "د 2026 م" in visual-run order (م left, 2026 mid, د right).
        // Line 3 (y=660): "تست ۲۰۲۶ فارسی" with Persian digits in RTL line.
        // Line 4 (y=630): "س\u{FEFC}م" (raw presentation-form lam-alef without /ActualText).
        let stream = "\
BT\n\
/F1 14 Tf\n\
1 0 0 1 60 720 Tm (A) Tj\n\
1 0 0 1 50 720 Tm (B) Tj\n\
/F2 14 Tf\n\
1 0 0 1 85 720 Tm (2026) Tj\n\
/Span << /ActualText <FEFF06440627> >> BDC\n\
/F1 14 Tf\n\
1 0 0 1 140 720 Tm (L) Tj\n\
EMC\n\
1 0 0 1 50 690 Tm (A) Tj\n\
/F2 14 Tf\n\
1 0 0 1 85 690 Tm (2026) Tj\n\
/F1 14 Tf\n\
1 0 0 1 140 690 Tm (C) Tj\n\
1 0 0 1 70 660 Tm (F) Tj\n\
1 0 0 1 60 660 Tm (B) Tj\n\
1 0 0 1 50 660 Tm (G) Tj\n\
1 0 0 1 40 660 Tm (E) Tj\n\
1 0 0 1 30 660 Tm (H) Tj\n\
1 0 0 1 92 660 Tm (M) Tj\n\
1 0 0 1 102 660 Tm (N) Tj\n\
1 0 0 1 112 660 Tm (M) Tj\n\
1 0 0 1 122 660 Tm (O) Tj\n\
1 0 0 1 170 660 Tm (D) Tj\n\
1 0 0 1 160 660 Tm (E) Tj\n\
1 0 0 1 150 660 Tm (D) Tj\n\
1 0 0 1 116 630 Tm (E) Tj\n\
1 0 0 1 108 630 Tm (L) Tj\n\
1 0 0 1 98 630 Tm (A) Tj\n\
ET\n";

        let bytes = build_minimal_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> /Contents 7 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 5 0 R >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                to_unicode_cmap.len(),
                to_unicode_cmap
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                stream.len(),
                stream
            ),
        ]);

        let synthetic = Pdf::from_bytes(bytes).expect("synthetic Persian PDF should parse");
        let pt = synthetic
            .page_text(0)
            .expect("extract synthetic Persian page");

        assert_eq!(pt.search("لا 2026 ما").len(), 1);
        assert_eq!(pt.search("د 2026 م").len(), 1);
        assert_eq!(pt.search("تست ۲۰۲۶ فارسی").len(), 1);
        assert_eq!(pt.search("۲۰۲۶").len(), 1);
        assert!(pt.search("۶۲۰۲").is_empty());
        assert_eq!(pt.search("سلام").len(), 1);

        let line1 = pt.search("لا 2026 ما")[0].rects[0];
        let sel1 = pt
            .select(
                (line1.0 - 2.0, line1.1 + line1.3 * 0.5),
                (line1.0 + line1.2 + 2.0, line1.1 + line1.3 * 0.5),
            )
            .expect("select line 1");
        assert_eq!(sel1.text, "لا 2026 ما");
    }

    #[test]
    fn multiline_selection_preserves_wide_column_gap_space() {
        let stream = "\
BT\n\
/F1 12 Tf\n\
60 700 Td (LeftCol) Tj\n\
260 0 Td (RightCol) Tj\n\
-260 -24 Td (SecondLine) Tj\n\
ET\n";

        let pdf = build_single_page_helvetica_pdf([0.0, 0.0, 612.0, 792.0], None, 0, stream);
        let pt = pdf.page_text(0).expect("extract two-column page");

        let left_r = pt.search("LeftCol")[0].rects[0];
        let second_r = pt.search("SecondLine")[0].rects[0];
        let start = (left_r.0 + 1.0, left_r.1 + left_r.3 * 0.5);
        let end = (second_r.0 + second_r.2 - 1.0, second_r.1 + second_r.3 * 0.5);

        let sel = pt.select(start, end).expect("multiline across wide gap");
        assert_eq!(sel.text, "LeftCol RightCol\nSecondLine");
        assert_eq!(sel.rects.len(), 3);
    }

    #[test]
    fn deeply_nested_marked_content_with_actual_text() {
        let mut stream = String::new();
        for _ in 0..64 {
            stream.push_str("/Span BMC\n");
        }
        stream.push_str("/Span << /ActualText (NestedOK) >> BDC\n");
        for _ in 0..16 {
            stream.push_str("/Artifact BMC\n");
        }
        stream.push_str("100 700 60 14 re f\n");
        for _ in 0..16 {
            stream.push_str("EMC\n");
        }
        stream.push_str("EMC\n");
        for _ in 0..64 {
            stream.push_str("EMC\n");
        }

        let pdf = build_single_page_helvetica_pdf([0.0, 0.0, 612.0, 792.0], None, 0, &stream);
        let pt = pdf.page_text(0).expect("extract nested marked content");
        let hits = pt.search("NestedOK");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].text, "NestedOK");
        assert_eq!(hits[0].rects.len(), 1);
    }

    fn build_synthetic_line_page(lines: &[&str]) -> PageText {
        let mut chars = Vec::new();
        let mut text = String::new();
        let mut page_lines = Vec::with_capacity(lines.len());

        for (line_idx, &line) in lines.iter().enumerate() {
            if line_idx > 0 {
                text.push('\n');
                chars.push(TextChar {
                    ch: '\n',
                    line_idx: line_idx - 1,
                    rect: None,
                    synthetic: true,
                });
            }

            let char_start = chars.len();
            let y0 = 20.0 + line_idx as f32 * 24.0;
            let y1 = y0 + 14.0;
            let mut x = 20.0f32;
            let mut bbox: Option<[f32; 4]> = None;

            for ch in line.chars() {
                let w = if ch == '\u{200C}' {
                    1.0
                } else if is_arabic_diacritic(ch) {
                    2.0
                } else {
                    10.0
                };
                let rect = [x, y0, x + w, y1];
                x += w;
                text.push(ch);
                chars.push(TextChar {
                    ch,
                    line_idx,
                    rect: Some(rect),
                    synthetic: false,
                });
                bbox = Some(union_rect_opt(bbox, rect));
            }

            let char_end = chars.len();
            let rtl = line.chars().any(is_rtl_char);
            page_lines.push(TextLine {
                char_start,
                char_end,
                bbox: bbox.unwrap_or([0.0; 4]),
                orientation: Orientation::East,
                rtl,
            });
        }

        PageText {
            text,
            chars,
            lines: page_lines,
        }
    }

    fn utf16be_hex(s: &str) -> String {
        let mut out = String::from("FEFF");
        for unit in s.encode_utf16() {
            out.push_str(&format!("{unit:04X}"));
        }
        out
    }

    #[test]
    fn persian_arabic_search_folding_variants_and_ligatures() {
        let page = build_synthetic_line_page(&[
            "رئیس مسئول كتاب مدرسة خانۀ",
            "أحمد إيران آسمان ٱلله",
            "لا\u{FEF5}\u{FEF7}\u{FEF9}\u{FEFB}",
        ]);

        // Yeh / Kaf / Teh marbuta / Heh-yeh / Alef variants in both query and text directions.
        for (query, expected_snippet_substr) in [
            ("رییس", "رئیس"),
            ("رئيس", "رئیس"),
            ("مسیول", "مسئول"),
            ("مسئول", "مسئول"),
            ("کتاب", "كتاب"),
            ("مدرسه", "مدرسة"),
            ("خانه", "خانۀ"),
            ("خانه\u{0654}", "خانۀ"),
            ("احمد", "أحمد"),
            ("إحمد", "أحمد"),
            ("آحمد", "أحمد"),
            ("ایران", "إيران"),
            ("ايران", "إيران"),
            ("اسمان", "آسمان"),
            ("الله", "ٱلله"),
        ] {
            let hits = page.search(query);
            assert_eq!(hits.len(), 1, "expected 1 hit for '{query}'");
            assert!(
                hits[0].text.contains(expected_snippet_substr),
                "snippet '{}' should preserve original '{expected_snippet_substr}'",
                hits[0].text
            );
        }

        // Plain PDF text also matches Arabic/vocalized queries.
        let plain = build_synthetic_line_page(&["رییس کتاب مدرسه احمد ایران اسمان الله"]);
        for query in [
            "رئیس",
            "رئيس",
            "كتاب",
            "مدرسة",
            "أحمد",
            "إيران",
            "آسمان",
            "ٱلله",
        ] {
            assert_eq!(
                plain.search(query).len(),
                1,
                "plain page should match variant query '{query}'"
            );
        }

        // Contiguous lam-alef presentation ligatures (including madda/hamza forms) expand cleanly
        // and map back to each originating glyph rect without overlap.
        for query in ["لا", "لآ", "لأ", "لإ", "\u{FEF7}"] {
            let hits = page.search(query);
            assert_eq!(
                hits.len(),
                5,
                "expected 5 contiguous lam-alef hits for '{query}'"
            );
            // First hit spans two 10pt chars ("لا": x=20..40); next four are single 10pt ligatures.
            assert_eq!(hits[0].rects, vec![(20.0, 68.0, 20.0, 14.0)]);
            assert_eq!(hits[1].rects, vec![(40.0, 68.0, 10.0, 14.0)]);
            assert_eq!(hits[2].rects, vec![(50.0, 68.0, 10.0, 14.0)]);
            assert_eq!(hits[3].rects, vec![(60.0, 68.0, 10.0, 14.0)]);
            assert_eq!(hits[4].rects, vec![(70.0, 68.0, 10.0, 14.0)]);
        }
    }

    #[test]
    fn persian_zwnj_half_space_matching_and_word_boundaries() {
        let with_zwnj = build_synthetic_line_page(&["می\u{200C}شود پاک\u{200C}کن"]);
        for query in [
            "می\u{200C}شود",
            "می شود",
            "میشود",
            "\u{200C}می\u{200C}شود\u{200C}",
            "پاک\u{200C}کن",
            "پاک کن",
            "پاککن",
            "پاک\u{200C}كن",
        ] {
            let hits = with_zwnj.search(query);
            assert_eq!(hits.len(), 1, "expected 1 hit on ZWNJ text for '{query}'");
            assert_eq!(hits[0].rects.len(), 1);
        }

        // Tight rect bounds for "می‌شود" (5 letters * 10pt + 1 ZWNJ * 1pt = 51pt, x=20..71).
        let full_zwnj_rect = with_zwnj.search("میشود")[0].rects[0];
        assert_eq!(full_zwnj_rect, (20.0, 20.0, 51.0, 14.0));
        assert_eq!(with_zwnj.search("می شود")[0].rects[0], full_zwnj_rect);
        assert_eq!(
            with_zwnj.search("می\u{200C}شود")[0].rects[0],
            full_zwnj_rect
        );
        // Trailing/leading ZWNJ in query is trimmed and stays tight on the matched prefix/suffix.
        assert_eq!(
            with_zwnj.search("می\u{200C}")[0].rects[0],
            (20.0, 20.0, 20.0, 14.0)
        );
        assert_eq!(
            with_zwnj.search("\u{200C}شود")[0].rects[0],
            (41.0, 20.0, 30.0, 14.0)
        );

        // Document with regular space matches ZWNJ and space, but NOT joined words.
        let with_space = build_synthetic_line_page(&["می شود hello world"]);
        assert_eq!(with_space.search("می\u{200C}شود").len(), 1);
        assert_eq!(with_space.search("می شود").len(), 1);
        assert!(with_space.search("میشود").is_empty());
        assert_eq!(with_space.search("hello world").len(), 1);
        assert!(with_space.search("helloworld").is_empty());

        // Document with joined word matches ZWNJ and joined, but NOT spaced words.
        let joined = build_synthetic_line_page(&["میشود helloworld"]);
        assert_eq!(joined.search("می\u{200C}شود").len(), 1);
        assert_eq!(joined.search("میشود").len(), 1);
        assert!(joined.search("می شود").is_empty());
        assert_eq!(joined.search("helloworld").len(), 1);
        assert!(joined.search("hello world").is_empty());

        // ZWNJ adjacent to real space upgrades to a word boundary (does not falsely join).
        let zwnj_and_space = build_synthetic_line_page(&["می\u{200C} شود"]);
        assert_eq!(zwnj_and_space.search("می\u{200C}شود").len(), 1);
        assert_eq!(zwnj_and_space.search("می شود").len(), 1);
        assert!(zwnj_and_space.search("میشود").is_empty());

        // Contiguous half-space words produce distinct non-overlapping matches with exact rects.
        let contiguous = build_synthetic_line_page(&["می\u{200C}شودمی\u{200C}شود"]);
        for query in ["می\u{200C}شود", "می شود", "میشود"] {
            let hits = contiguous.search(query);
            assert_eq!(hits.len(), 2, "expected 2 contiguous hits for '{query}'");
            assert_eq!(hits[0].rects, vec![(20.0, 20.0, 51.0, 14.0)]);
            assert_eq!(hits[1].rects, vec![(71.0, 20.0, 51.0, 14.0)]);
        }

        // Dense ZWNJ page still respects MAX_SEARCH_HITS (10,000).
        let repeated = "م\u{200C}ی ".repeat(MAX_SEARCH_HITS + 25);
        let dense_zwnj = build_synthetic_line_page(&[&repeated]);
        assert_eq!(dense_zwnj.search("می").len(), MAX_SEARCH_HITS);
    }

    #[test]
    fn arabic_vocalized_diacritics_ignored_only_queries_and_non_arabic_marks() {
        let page = build_synthetic_line_page(&[
            "مُحَمَّد سَلامٌ هٰذا بِسْمِ\u{06D6}اللّٰهِ",
            "سَلامٌسَلامٌ",
            "re\u{0301}sume Café שָׁלוֹם",
        ]);

        // Vocalized forms match unvocalized and differently vocalized queries.
        assert_eq!(page.search("محمد").len(), 1);
        assert_eq!(page.search("مُحَمَّد").len(), 1);
        assert_eq!(page.search("مَحَمِّد").len(), 1);
        assert_eq!(page.search("هذا").len(), 1);
        assert_eq!(page.search("بسمالله").len(), 1);

        // Contiguous vocalized matches include internal AND trailing diacritics in rect bounds.
        // Each "سَلامٌ" is 4 letters (40pt) + 2 diacritics (4pt) = 44pt.
        let salam_hits = page.search("سلام");
        assert_eq!(salam_hits.len(), 3);
        assert_eq!(salam_hits[1].rects, vec![(20.0, 44.0, 44.0, 14.0)]);
        assert_eq!(salam_hits[2].rects, vec![(64.0, 44.0, 44.0, 14.0)]);
        assert_eq!(page.search("سَلامٌ").len(), 3);
        assert_eq!(page.search("سَلامٌ")[1].rects, salam_hits[1].rects);

        // Ignored-only queries must return no matches.
        for ignored_only in [
            "\u{064E}",
            "\u{064B}\u{0651}\u{0670}\u{06D6}",
            "\u{200C}",
            "\u{200C}\u{200C}",
            "\u{00AD}",
            " \u{200C} \u{064E}\u{0650} \u{00AD} ",
        ] {
            assert!(
                page.search(ignored_only).is_empty(),
                "ignored-only query '{ignored_only:?}' must produce no hits"
            );
        }

        // Non-Arabic combining marks and accented Latin must NOT be globally stripped.
        assert!(page.search("resume").is_empty());
        assert_eq!(page.search("re\u{0301}sume").len(), 1);
        assert_eq!(page.search("RE\u{0301}SUME").len(), 1);
        assert!(page.search("cafe").is_empty());
        assert_eq!(page.search("CAFÉ").len(), 1);
        assert!(page.search("שלום").is_empty());
        assert_eq!(page.search("שָׁלוֹם").len(), 1);
    }

    #[test]
    fn persian_normalized_search_preserves_original_unicode_copy_and_pdf_rect_bounds() {
        let entries = [
            ("سَلامٌ", "سلام", 720),
            ("رَئیس", "رییس", 690),
            ("أَحمَد", "احمد", 660),
            ("مَدرَسَة", "مدرسه", 630),
            ("می\u{200C}شود", "می شود", 600),
            ("كِتاب", "کتاب", 570),
        ];

        let mut stream = String::from("BT\n/F1 14 Tf\n");
        for &(original, _, pdf_y) in &entries {
            let hex = utf16be_hex(original);
            stream.push_str(&format!(
                "/Span << /ActualText <{hex}> >> BDC\n\
                 1 0 0 1 100 {pdf_y} Tm (XXXXX) Tj\n\
                 EMC\n"
            ));
        }
        stream.push_str("ET\n");

        let pdf = build_single_page_helvetica_pdf([0.0, 0.0, 612.0, 792.0], None, 0, &stream);
        let page = pdf.page_text(0).expect("extract Persian ActualText page");

        // Extra ZWNJ query check: joined form also matches the ZWNJ PDF word.
        let joined_hits = page.search("میشود");
        assert_eq!(joined_hits.len(), 1);
        assert!(joined_hits[0].text.contains("می\u{200C}شود"));

        for (original, query, pdf_y) in entries {
            let hits = page.search(query);
            assert_eq!(
                hits.len(),
                1,
                "expected 1 hit for '{query}' on '{original}'"
            );
            assert!(
                hits[0].text.contains(original),
                "snippet '{}' must keep exact original Unicode for '{original}'",
                hits[0].text
            );
            assert_eq!(hits[0].rects.len(), 1);

            let (x, y, w, h) = hits[0].rects[0];
            let expected_baseline_y = 792.0 - pdf_y as f32;
            assert!((98.0..=104.0).contains(&x), "{original}: unexpected x={x}");
            assert!(
                y < expected_baseline_y && y + h > expected_baseline_y,
                "{original}: rect y={y}..{} should straddle baseline {expected_baseline_y}",
                y + h
            );
            assert!(w > 20.0 && w < 80.0, "{original}: unexpected w={w}");
            assert!(h > 10.0 && h < 24.0, "{original}: unexpected h={h}");

            // Copy/selection across the matched rect must return exact original Unicode.
            let mid_y = y + h * 0.5;
            let sel = page
                .select((x - 1.0, mid_y), (x + w + 1.0, mid_y))
                .unwrap_or_else(|| panic!("selection failed for '{original}'"));
            assert_eq!(
                sel.text, original,
                "copied text must preserve exact original Unicode for '{original}'"
            );
        }
    }

    #[test]
    fn contains_point_hits_text_and_ignores_blank_margins() {
        let pdf = build_single_page_helvetica_pdf(
            [0.0, 0.0, 612.0, 792.0],
            None,
            0,
            "BT /F1 12 Tf 100 700 Td (Hello World) Tj ET",
        );
        let page = pdf.page_text(0).expect("extract text");
        let hit = page.search("Hello").pop().expect("Hello match");
        let (x, y, w, h) = hit.rects[0];
        // Direct hit inside glyph box and within 4pt padding.
        assert!(page.contains_point(x + w * 0.5, y + h * 0.5, 4.0));
        assert!(page.contains_point(x - 2.0, y + h * 0.5, 4.0));
        // Blank margin far away from text returns false so marquee can start there.
        assert!(!page.contains_point(10.0, 10.0, 4.0));
        assert!(!page.contains_point(500.0, 500.0, 4.0));
        assert!(!page.contains_point(f32::NAN, y, 4.0));
    }
}
