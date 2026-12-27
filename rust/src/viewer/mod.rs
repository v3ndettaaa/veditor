use std::sync::Arc;

const PAGE_GAP: f64 = 22.0;
const SPREAD_GAP: f64 = 16.0;
const TOP_PADDING: f64 = 80.0;
const BOTTOM_PADDING: f64 = 32.0;
const SIDE_PADDING: f64 = 16.0;
const MIN_ZOOM: f32 = 0.05;
const MAX_ZOOM: f32 = 8.0;
const TILE_SIZE: u32 = 512;
const MAX_PREFETCH_TILES: usize = 16;
const MAX_PREFETCH_PAGES: usize = 8;
const MAX_TOTAL_PREFETCH_TILES: usize = 80;
const MAX_DPR: f32 = 32.0;
const MAX_SCALE_FIXED: u32 = 256 * 1024;
const SINGLE_EDGE_EPS: f64 = 1e-3;
const SINGLE_EDGE_FLIP_PX: f64 = 40.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ViewMode {
    #[default]
    Continuous,
    Single,
    TwoPage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Tile {
    pub page: usize,
    pub scale: u32,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Default)]
struct DocLayout {
    sizes: Vec<(f32, f32)>,
    prefix_h: Vec<f64>,
    max_w: f64,
    two_prefix_h: Vec<f64>,
    two_max_paired_w: f64,
    two_unpaired_w: f64,
}

impl DocLayout {
    fn new(sizes: Vec<(f32, f32)>) -> Self {
        let n = sizes.len();
        let mut clean_sizes = Vec::with_capacity(n);
        let mut prefix_h = Vec::with_capacity(n + 1);
        prefix_h.push(0.0);
        let mut acc_h = 0.0;
        let mut max_w = 0.0_f64;

        for (w, h) in sizes {
            let cw = if w.is_finite() && w > 0.0 { w } else { 0.0 };
            let ch = if h.is_finite() && h > 0.0 { h } else { 0.0 };
            clean_sizes.push((cw, ch));
            acc_h += ch as f64;
            prefix_h.push(acc_h);
            if (cw as f64) > max_w {
                max_w = cw as f64;
            }
        }

        let num_rows = n.div_ceil(2);
        let mut two_prefix_h = Vec::with_capacity(num_rows + 1);
        two_prefix_h.push(0.0);
        let mut two_acc_h = 0.0;
        let mut two_max_paired_w = 0.0_f64;
        let mut two_unpaired_w = 0.0_f64;

        for row in 0..num_rows {
            let (w0, h0) = clean_sizes[row * 2];
            if row * 2 + 1 < n {
                let (w1, h1) = clean_sizes[row * 2 + 1];
                two_acc_h += (h0 as f64).max(h1 as f64);
                two_max_paired_w = two_max_paired_w.max(w0 as f64 + w1 as f64);
            } else {
                two_acc_h += h0 as f64;
                two_unpaired_w = w0 as f64;
            }
            two_prefix_h.push(two_acc_h);
        }

        Self {
            sizes: clean_sizes,
            prefix_h,
            max_w,
            two_prefix_h,
            two_max_paired_w,
            two_unpaired_w,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Viewer {
    pub zoom: f32,
    layout: Arc<DocLayout>,
    mode: ViewMode,
    active_page: usize,
    pinned_page: Option<usize>,
    width: f64,
    height: f64,
    scroll_x: f64,
    scroll_y: f64,
    edge_overscroll: f64,
}

impl Viewer {
    pub fn new(sizes: Vec<(f32, f32)>, width: f32, height: f32) -> Self {
        let mut viewer = Self {
            zoom: 1.0,
            layout: Arc::new(DocLayout::new(sizes)),
            mode: ViewMode::Continuous,
            active_page: 0,
            pinned_page: None,
            width: sanitize_dim(width),
            height: sanitize_dim(height),
            scroll_x: 0.0,
            scroll_y: 0.0,
            edge_overscroll: 0.0,
        };
        viewer.fit_page();
        viewer.scroll_y = 0.0;
        viewer.clamp_scroll();
        viewer
    }

    pub fn mode(&self) -> ViewMode {
        self.mode
    }

    pub fn set_mode(&mut self, mode: ViewMode) {
        if self.mode == mode {
            return;
        }
        self.edge_overscroll = 0.0;

        if self.layout.sizes.is_empty() {
            self.mode = mode;
            self.active_page = 0;
            self.pinned_page = None;
            self.clamp_scroll();
            return;
        }

        let page = self.current();
        let z = self.valid_zoom();
        let old_top = self.page_top_at(page, z);
        let ph = self.layout.sizes[page].1 as f64;
        let y_pt = if z > 0.0 {
            ((self.scroll_y + TOP_PADDING - old_top) / z).clamp(0.0, ph)
        } else {
            0.0
        };

        self.mode = mode;
        self.active_page = page;
        self.pinned_page = None;

        let new_stage_w = self.stage_width(z);
        self.scroll_x = (new_stage_w - self.width) * 0.5;
        self.scroll_y = self.page_top_at(page, z) + y_pt * z - TOP_PADDING;
        self.ensure_page_horizontally_visible(page, z);
        self.clamp_scroll();
        self.update_pinned_after_target(page);
    }

    pub fn resize(&mut self, width: f32, height: f32) {
        let new_w = sanitize_dim(width);
        let new_h = sanitize_dim(height);
        if new_w == self.width && new_h == self.height {
            return;
        }

        let old_w = self.width;
        let old_stage_w = self.stage_width(self.valid_zoom());
        let offset_from_center = if old_w > 0.0 {
            (self.scroll_x + old_w * 0.5) - old_stage_w * 0.5
        } else {
            0.0
        };

        self.width = new_w;
        self.height = new_h;
        self.edge_overscroll = 0.0;

        let new_stage_w = self.stage_width(self.valid_zoom());
        self.scroll_x = new_stage_w * 0.5 + offset_from_center - new_w * 0.5;
        self.clamp_scroll();
    }

    pub fn scroll(&mut self, dx: f32, dy: f32) {
        let dx_f = if dx.is_finite() { dx as f64 } else { 0.0 };
        let dy_f = if dy.is_finite() { dy as f64 } else { 0.0 };

        if self.mode == ViewMode::Single {
            self.scroll_single(dx_f, dy_f);
            return;
        }

        if dy_f != 0.0 {
            self.pinned_page = None;
        }
        self.scroll_x += dx_f;
        self.scroll_y += dy_f;
        self.clamp_scroll();
        if !self.layout.sizes.is_empty() {
            self.active_page = self.current();
        }
    }

    pub fn zoom_at(&mut self, new_zoom: f32, x: f32, y: f32) {
        if !new_zoom.is_finite() {
            return;
        }
        let target_zoom = new_zoom.clamp(MIN_ZOOM, MAX_ZOOM);
        let old_zoom = self.valid_zoom();
        self.edge_overscroll = 0.0;

        if self.layout.sizes.is_empty() || old_zoom <= 0.0 {
            self.zoom = target_zoom;
            self.clamp_scroll();
            return;
        }

        let anchor_x = if x.is_finite() {
            x as f64
        } else {
            self.width * 0.5
        };
        let anchor_y = if y.is_finite() {
            y as f64
        } else {
            self.height * 0.5
        };

        let nz = target_zoom as f64;
        let old_doc_x = self.scroll_x + anchor_x;
        let old_doc_y = self.scroll_y + anchor_y;

        // Vertical anchor preserving exact row/page point or padding/gap offset under cursor.
        let rows = self.row_count();
        let (new_doc_y, anchor_row) = if old_doc_y <= TOP_PADDING {
            (old_doc_y, None)
        } else {
            let row = self.first_row_with_bottom_at_least(old_doc_y, old_zoom);
            if row >= rows {
                let last = rows - 1;
                let offset = old_doc_y - self.row_bottom_at(last, old_zoom);
                (self.row_bottom_at(last, nz) + offset, None)
            } else {
                let old_top = self.row_top_at(row, old_zoom);
                if old_doc_y >= old_top {
                    let row_pt_y = (old_doc_y - old_top) / old_zoom;
                    (self.row_top_at(row, nz) + row_pt_y * nz, Some(row))
                } else {
                    // Inside the gap between row - 1 and row.
                    let prev = row - 1;
                    let gap_offset = old_doc_y - self.row_bottom_at(prev, old_zoom);
                    (self.row_bottom_at(prev, nz) + gap_offset, None)
                }
            }
        };

        // Horizontal anchor: exact per-page / spread-gap anchor in TwoPage, centerline otherwise.
        let new_doc_x = match (self.mode, anchor_row) {
            (ViewMode::TwoPage, Some(row)) => {
                let (p0, p1) = self.row_pages(row);
                if let Some(p1) = p1 {
                    let p0_left_old = self.page_doc_x(p0, old_zoom);
                    let p0_w_old = self.layout.sizes[p0].0 as f64 * old_zoom;
                    let p0_right_old = p0_left_old + p0_w_old;
                    let p1_left_old = self.page_doc_x(p1, old_zoom);

                    if old_doc_x <= p0_right_old {
                        let page_pt_x = (old_doc_x - p0_left_old) / old_zoom;
                        self.page_doc_x(p0, nz) + page_pt_x * nz
                    } else if old_doc_x >= p1_left_old {
                        let page_pt_x = (old_doc_x - p1_left_old) / old_zoom;
                        self.page_doc_x(p1, nz) + page_pt_x * nz
                    } else {
                        let gap_offset = old_doc_x - p0_right_old;
                        self.page_doc_x(p0, nz) + self.layout.sizes[p0].0 as f64 * nz + gap_offset
                    }
                } else {
                    let old_stage_w = self.stage_width(old_zoom);
                    let doc_pt_x = (old_doc_x - old_stage_w * 0.5) / old_zoom;
                    self.stage_width(nz) * 0.5 + doc_pt_x * nz
                }
            }
            _ => {
                let old_stage_w = self.stage_width(old_zoom);
                let doc_pt_x = (old_doc_x - old_stage_w * 0.5) / old_zoom;
                self.stage_width(nz) * 0.5 + doc_pt_x * nz
            }
        };

        self.zoom = target_zoom;
        self.scroll_x = new_doc_x - anchor_x;
        self.scroll_y = new_doc_y - anchor_y;
        self.pinned_page = None;
        self.clamp_scroll();
        if self.mode != ViewMode::Single {
            self.active_page = self.current();
        }
    }

    /// Fits the current page (or facing spread in `TwoPage` mode) to the viewport width.
    pub fn fit(&mut self) {
        self.edge_overscroll = 0.0;
        if self.layout.sizes.is_empty() {
            self.zoom = 1.0;
            self.scroll_x = 0.0;
            self.scroll_y = 0.0;
            self.pinned_page = None;
            return;
        }

        let page = self.current();
        let was_pinned = self.pinned_page == Some(page);
        let (base_w, gap_w, _) = self.fit_row_metrics(page);
        let avail_w = self.avail_width();
        let eff_w = if avail_w > gap_w {
            avail_w - gap_w
        } else {
            avail_w
        };

        let fit_zoom = if eff_w > 0.0 && base_w > 0.0 {
            ((eff_w / base_w) as f32).clamp(MIN_ZOOM, MAX_ZOOM)
        } else {
            1.0
        };

        if was_pinned {
            self.zoom = fit_zoom;
            let z = self.valid_zoom();
            let stage_w = self.stage_width(z);
            self.scroll_x = (stage_w - self.width) * 0.5;
            self.scroll_y = self.row_top_at(self.page_row(page), z) - TOP_PADDING;
            self.active_page = page;
            self.clamp_scroll();
            self.update_pinned_after_target(page);
        } else {
            self.zoom_at(
                fit_zoom,
                (self.width * 0.5) as f32,
                (self.height * 0.5) as f32,
            );
            let z = self.valid_zoom();
            let stage_w = self.stage_width(z);
            self.scroll_x = (stage_w - self.width) * 0.5;
            self.clamp_scroll();
            if self.mode != ViewMode::Single {
                self.active_page = self.current();
            }
        }
    }

    /// Fits the current page (or facing spread in `TwoPage` mode) completely inside the viewport.
    pub fn fit_page(&mut self) {
        self.edge_overscroll = 0.0;
        if self.layout.sizes.is_empty() {
            self.zoom = 1.0;
            self.scroll_x = 0.0;
            self.scroll_y = 0.0;
            self.pinned_page = None;
            return;
        }

        let page = self.current();
        let (base_w, gap_w, base_h) = self.fit_row_metrics(page);
        let avail_w = self.avail_width();
        let eff_w = if avail_w > gap_w {
            avail_w - gap_w
        } else {
            avail_w
        };
        let avail_h = self.avail_height();

        let fit_zoom = if eff_w > 0.0 && avail_h > 0.0 && base_w > 0.0 && base_h > 0.0 {
            let zx = eff_w / base_w;
            let zy = avail_h / base_h;
            (zx.min(zy) as f32).clamp(MIN_ZOOM, MAX_ZOOM)
        } else {
            1.0
        };

        self.zoom = fit_zoom;
        let z = self.valid_zoom();
        let stage_w = self.stage_width(z);
        self.scroll_x = (stage_w - self.width) * 0.5;
        self.scroll_y = self.row_top_at(self.page_row(page), z) - TOP_PADDING;
        self.active_page = page;
        self.pinned_page = None;
        self.clamp_scroll();
        self.update_pinned_after_target(page);
    }

    /// Fits the current page (or facing spread in `TwoPage` mode) height to the viewport height.
    pub fn fit_height(&mut self) {
        self.edge_overscroll = 0.0;
        if self.layout.sizes.is_empty() {
            self.zoom = 1.0;
            self.scroll_x = 0.0;
            self.scroll_y = 0.0;
            self.pinned_page = None;
            return;
        }

        let page = self.current();
        let (_, _, base_h) = self.fit_row_metrics(page);
        let avail_h = self.avail_height();

        let fit_zoom = if avail_h > 0.0 && base_h > 0.0 {
            ((avail_h / base_h) as f32).clamp(MIN_ZOOM, MAX_ZOOM)
        } else {
            1.0
        };

        self.zoom = fit_zoom;
        let z = self.valid_zoom();
        let stage_w = self.stage_width(z);
        self.scroll_x = (stage_w - self.width) * 0.5;
        self.scroll_y = self.row_top_at(self.page_row(page), z) - TOP_PADDING;
        self.active_page = page;
        self.pinned_page = None;
        self.clamp_scroll();
        self.update_pinned_after_target(page);
    }

    pub fn jump(&mut self, index: usize) {
        self.jump_to(index, 0.0);
    }

    /// Scrolls so that `y` displayed document points from the top of `page` sits as near the top
    /// of the viewport safe area (`TOP_PADDING`) as clamping allows.
    pub fn jump_to(&mut self, page: usize, y: f32) {
        self.edge_overscroll = 0.0;
        if self.layout.sizes.is_empty() {
            return;
        }

        let page = page.min(self.layout.sizes.len() - 1);
        let z = self.valid_zoom();
        let ph = self.layout.sizes[page].1 as f64;
        let y_pt = if y.is_finite() {
            (y as f64).clamp(0.0, ph)
        } else {
            0.0
        };

        if self.mode == ViewMode::Single && self.active_page != page {
            let old_stage_w = self.stage_width(z);
            let offset_from_center = if self.width > 0.0 {
                (self.scroll_x + self.width * 0.5) - old_stage_w * 0.5
            } else {
                0.0
            };
            self.active_page = page;
            let new_stage_w = self.stage_width(z);
            self.scroll_x = new_stage_w * 0.5 + offset_from_center - self.width * 0.5;
        } else {
            self.active_page = page;
        }

        self.pinned_page = None;
        self.scroll_y = self.page_top_at(page, z) + y_pt * z - TOP_PADDING;
        self.ensure_page_horizontally_visible(page, z);
        self.clamp_scroll();
        self.update_pinned_after_target(page);
    }

    pub fn current(&self) -> usize {
        let n = self.layout.sizes.len();
        if n == 0 {
            return 0;
        }
        if self.mode == ViewMode::Single {
            return self.active_page.min(n - 1);
        }
        if let Some(p) = self.pinned_page
            && p < n
        {
            let z = self.valid_zoom();
            if self.width <= 0.0 || self.height <= 0.0 || z <= 0.0 || self.is_page_visible(p, z) {
                return p;
            }
        }
        self.current_by_viewport()
    }

    fn current_by_viewport(&self) -> usize {
        let n = self.layout.sizes.len();
        if n == 0 {
            return 0;
        }
        if self.mode == ViewMode::Single {
            return self.active_page.min(n - 1);
        }

        let z = self.valid_zoom();
        let rows = self.row_count();
        let mid_y = self.scroll_y + self.height * 0.5;
        let idx = self.first_row_with_bottom_at_least(mid_y, z);
        let row = if idx >= rows {
            rows - 1
        } else if idx == 0 {
            0
        } else {
            let top = self.row_top_at(idx, z);
            if mid_y >= top {
                idx
            } else {
                let prev_bottom = self.row_bottom_at(idx - 1, z);
                if (mid_y - prev_bottom) <= (top - mid_y) {
                    idx - 1
                } else {
                    idx
                }
            }
        };

        match self.mode {
            ViewMode::Continuous => row,
            ViewMode::Single => self.active_page.min(n - 1),
            ViewMode::TwoPage => {
                let (p0, p1) = self.row_pages(row);
                let Some(p1) = p1 else {
                    return p0;
                };
                if self.width > 0.0 && z > 0.0 {
                    let v0 = self.is_page_horizontally_visible(p0, z);
                    let v1 = self.is_page_horizontally_visible(p1, z);
                    if v1 && !v0 {
                        return p1;
                    }
                    if v0 && !v1 {
                        return p0;
                    }
                }
                if self.active_page == p1 { p1 } else { p0 }
            }
        }
    }

    fn update_pinned_after_target(&mut self, page: usize) {
        if self.mode == ViewMode::Single || self.layout.sizes.is_empty() {
            self.pinned_page = None;
            return;
        }
        let z = self.valid_zoom();
        if self.current_by_viewport() != page
            && (self.width <= 0.0
                || self.height <= 0.0
                || z <= 0.0
                || self.is_page_visible(page, z))
        {
            self.pinned_page = Some(page);
        } else {
            self.pinned_page = None;
        }
    }

    pub fn visible(&self) -> Vec<usize> {
        if self.layout.sizes.is_empty() || self.width <= 0.0 || self.height <= 0.0 {
            return Vec::new();
        }
        let z = self.valid_zoom();
        if z <= 0.0 {
            return Vec::new();
        }

        if self.mode == ViewMode::Single {
            let page = self.active_page;
            if self.is_page_visible(page, z) {
                return vec![page];
            }
            return Vec::new();
        }

        let (start_row, end_row) =
            self.row_range_for_y(self.scroll_y, self.scroll_y + self.height, z);
        let cap =
            end_row.saturating_sub(start_row) * if self.mode == ViewMode::TwoPage { 2 } else { 1 };
        let mut out = Vec::with_capacity(cap);
        for row in start_row..end_row {
            let (p0, p1) = self.row_pages(row);
            if self.is_page_visible(p0, z) {
                out.push(p0);
            }
            if let Some(p1) = p1
                && self.is_page_visible(p1, z)
            {
                out.push(p1);
            }
        }
        out
    }

    pub fn rect(&self, page: usize) -> (f32, f32, f32, f32) {
        let Some(&(pw, ph)) = self.layout.sizes.get(page) else {
            return (0.0, 0.0, 0.0, 0.0);
        };
        if self.mode == ViewMode::Single && page != self.active_page {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let z = self.valid_zoom();
        let rw = pw as f64 * z;
        let rh = ph as f64 * z;
        let rx = self.page_doc_x(page, z) - self.scroll_x;
        let ry = self.page_top_at(page, z) - self.scroll_y;
        (rx as f32, ry as f32, rw as f32, rh as f32)
    }

    pub fn hit(&self, x: f32, y: f32) -> Option<(usize, f32, f32)> {
        if self.layout.sizes.is_empty() || !x.is_finite() || !y.is_finite() {
            return None;
        }
        let z = self.valid_zoom();
        if z <= 0.0 {
            return None;
        }

        let vx = x as f64;
        let doc_y = self.scroll_y + y as f64;

        if self.mode == ViewMode::Single {
            return self.hit_page(self.active_page, vx, doc_y, z);
        }

        let row = self.first_row_with_bottom_at_least(doc_y, z);
        if row >= self.row_count() {
            return None;
        }

        let (p0, p1) = self.row_pages(row);
        if let Some(hit) = self.hit_page(p0, vx, doc_y, z) {
            return Some(hit);
        }
        if let Some(p1) = p1 {
            return self.hit_page(p1, vx, doc_y, z);
        }
        None
    }

    pub fn tiles(&self, dpr: f32) -> Vec<Tile> {
        self.tiles_with_prefetch(dpr, 1)
    }

    /// Compute visible tiles first, followed by bounded off-screen prefetch tiles
    /// spanning up to `prefetch` neighbor pages ahead and behind (clamped safely).
    ///
    /// Passing `prefetch == 0` emits strictly visible tiles with zero prefetch.
    pub fn tiles_with_prefetch(&self, dpr: f32, prefetch: usize) -> Vec<Tile> {
        if self.layout.sizes.is_empty()
            || self.width <= 0.0
            || self.height <= 0.0
            || !dpr.is_finite()
            || dpr <= 0.0
        {
            return Vec::new();
        }
        let z = self.valid_zoom();
        if z <= 0.0 {
            return Vec::new();
        }

        // Layout, rasterization and the cache key must agree at tile edges.
        // A rounded-down width of 512 cannot accept a request starting at 512.
        let clamped_dpr = dpr.min(MAX_DPR);
        let scale = ((z * f64::from(clamped_dpr) * 1024.0).round().max(0.0) as u64)
            .min(u64::from(MAX_SCALE_FIXED)) as u32;
        if scale == 0 {
            return Vec::new();
        }
        let eff_scale = f64::from(scale) / 1024.0;
        let dpr_f64 = eff_scale / z;

        let visible_pages = self.visible();
        let mut out = Vec::new();
        let mut vis_bounds: Vec<(usize, u32, u32, u32, u32)> =
            Vec::with_capacity(visible_pages.len());

        // 1. Emit all visible tiles first.
        for &page in &visible_pages {
            let Some((page_px_w, page_px_h)) = self.page_pixel_size(page, eff_scale) else {
                continue;
            };
            let Some((c0, c1, r0, r1)) = self.tile_grid_range(
                page,
                z,
                dpr_f64,
                page_px_w,
                page_px_h,
                0.0,
                0.0,
                self.width,
                self.height,
            ) else {
                continue;
            };
            vis_bounds.push((page, c0, c1, r0, r1));
            for row in r0..r1 {
                for col in c0..c1 {
                    out.push(make_tile(page, scale, col, row, page_px_w, page_px_h));
                }
            }
        }

        if prefetch == 0 {
            return out;
        }

        // 2. Bounded prefetch: adjacent tiles on visible pages, then neighbor pages
        // interleaved by distance (+1, -1, +2, -2, ...) within a strict tile ceiling.
        let page_budget = prefetch.min(MAX_PREFETCH_PAGES);
        let mut prefetch_left = page_budget
            .saturating_mul(MAX_PREFETCH_TILES)
            .min(MAX_TOTAL_PREFETCH_TILES);
        let margin_x = TILE_SIZE as f64 / dpr_f64;
        let margin_y = (self.height * 0.5).max(TILE_SIZE as f64 / dpr_f64);
        let pref_vx0 = -margin_x;
        let pref_vy0 = -margin_y;
        let pref_vx1 = self.width + margin_x;
        let pref_vy1 = self.height + margin_y;

        // 2a. Off-screen neighbor tiles on visible pages.
        for &(page, vc0, vc1, vr0, vr1) in &vis_bounds {
            if prefetch_left == 0 {
                break;
            }
            let Some((page_px_w, page_px_h)) = self.page_pixel_size(page, eff_scale) else {
                continue;
            };
            let Some((pc0, pc1, pr0, pr1)) = self.tile_grid_range(
                page, z, dpr_f64, page_px_w, page_px_h, pref_vx0, pref_vy0, pref_vx1, pref_vy1,
            ) else {
                continue;
            };
            'page_tiles: for row in pr0..pr1 {
                for col in pc0..pc1 {
                    if row >= vr0 && row < vr1 && col >= vc0 && col < vc1 {
                        continue;
                    }
                    out.push(make_tile(page, scale, col, row, page_px_w, page_px_h));
                    prefetch_left -= 1;
                    if prefetch_left == 0 {
                        break 'page_tiles;
                    }
                }
            }
        }

        // 2b. Neighbor pages in distance order (forward first, then backward).
        if prefetch_left > 0 {
            match self.mode {
                ViewMode::Single => {
                    let n = self.layout.sizes.len();
                    let cur = self.active_page;
                    let mut neighbors = Vec::with_capacity(page_budget * 2);
                    for dist in 1..=page_budget {
                        if let Some(next) = cur.checked_add(dist)
                            && next < n
                        {
                            neighbors.push((next, false));
                        }
                        if let Some(prev) = cur.checked_sub(dist) {
                            neighbors.push((prev, true));
                        }
                    }

                    for (page, from_bottom) in neighbors {
                        if prefetch_left == 0 {
                            break;
                        }
                        let Some((page_px_w, page_px_h)) = self.page_pixel_size(page, eff_scale)
                        else {
                            continue;
                        };
                        let (pw, ph) = self.layout.sizes[page];
                        let rw = pw as f64 * z;
                        let rh = ph as f64 * z;
                        let rx = (self.width - rw) * 0.5;
                        let ry = if from_bottom {
                            let max_y = (TOP_PADDING + rh + BOTTOM_PADDING - self.height).max(0.0);
                            TOP_PADDING - max_y
                        } else {
                            TOP_PADDING
                        };
                        let Some((pc0, pc1, pr0, pr1)) = tile_grid_range_for_rect(
                            rx,
                            ry,
                            rw,
                            rh,
                            dpr_f64,
                            page_px_w,
                            page_px_h,
                            0.0,
                            0.0,
                            self.width,
                            self.height,
                        ) else {
                            continue;
                        };
                        if from_bottom {
                            'single_prev: for row in (pr0..pr1).rev() {
                                for col in pc0..pc1 {
                                    out.push(make_tile(
                                        page, scale, col, row, page_px_w, page_px_h,
                                    ));
                                    prefetch_left -= 1;
                                    if prefetch_left == 0 {
                                        break 'single_prev;
                                    }
                                }
                            }
                        } else {
                            'single_next: for row in pr0..pr1 {
                                for col in pc0..pc1 {
                                    out.push(make_tile(
                                        page, scale, col, row, page_px_w, page_px_h,
                                    ));
                                    prefetch_left -= 1;
                                    if prefetch_left == 0 {
                                        break 'single_next;
                                    }
                                }
                            }
                        }
                    }
                }
                ViewMode::Continuous | ViewMode::TwoPage => {
                    let (vis_start_row, vis_end_row) =
                        self.row_range_for_y(self.scroll_y, self.scroll_y + self.height, z);
                    let rows = self.row_count();
                    let row_budget = if self.mode == ViewMode::TwoPage {
                        page_budget.div_ceil(2)
                    } else {
                        page_budget
                    };

                    // Sibling pages in visible rows (e.g., off-screen horizontally in TwoPage).
                    for row in vis_start_row..vis_end_row {
                        if prefetch_left == 0 {
                            break;
                        }
                        let (p0, p1) = self.row_pages(row);
                        for page in [Some(p0), p1].into_iter().flatten() {
                            if prefetch_left == 0 || vis_bounds.iter().any(|&(p, ..)| p == page) {
                                continue;
                            }
                            let Some((page_px_w, page_px_h)) =
                                self.page_pixel_size(page, eff_scale)
                            else {
                                continue;
                            };
                            let Some((pc0, pc1, pr0, pr1)) = self.tile_grid_range(
                                page, z, dpr_f64, page_px_w, page_px_h, pref_vx0, pref_vy0,
                                pref_vx1, pref_vy1,
                            ) else {
                                continue;
                            };
                            'sibling_tiles: for row in pr0..pr1 {
                                for col in pc0..pc1 {
                                    out.push(make_tile(
                                        page, scale, col, row, page_px_w, page_px_h,
                                    ));
                                    prefetch_left -= 1;
                                    if prefetch_left == 0 {
                                        break 'sibling_tiles;
                                    }
                                }
                            }
                        }
                    }

                    // Interleaved forward/backward neighbor rows up to `row_budget`.
                    let mut neighbor_pages: Vec<(usize, bool)> = Vec::with_capacity(row_budget * 4);
                    for dist in 1..=row_budget {
                        if let Some(fwd_row) = vis_end_row.checked_add(dist - 1)
                            && fwd_row < rows
                        {
                            let (p0, p1) = self.row_pages(fwd_row);
                            neighbor_pages.push((p0, false));
                            if let Some(p1) = p1 {
                                neighbor_pages.push((p1, false));
                            }
                        }
                        if let Some(bwd_row) = vis_start_row.checked_sub(dist) {
                            let (p0, p1) = self.row_pages(bwd_row);
                            neighbor_pages.push((p0, true));
                            if let Some(p1) = p1 {
                                neighbor_pages.push((p1, true));
                            }
                        }
                    }

                    for (page, from_bottom) in neighbor_pages {
                        if prefetch_left == 0 {
                            break;
                        }
                        let Some((page_px_w, page_px_h)) = self.page_pixel_size(page, eff_scale)
                        else {
                            continue;
                        };
                        let (_, ph) = self.layout.sizes[page];
                        let ry = self.page_top_at(page, z) - self.scroll_y;
                        let rh = ph as f64 * z;
                        // Clip neighbor vertically to the viewport-tall band that enters
                        // first (top of forward pages, bottom of backward pages), while
                        // keeping horizontal clipping aligned with the current pan band.
                        let (vy0, vy1) = if from_bottom {
                            ((ry + rh - self.height).max(ry), ry + rh)
                        } else {
                            (ry, (ry + self.height).min(ry + rh))
                        };
                        let Some((pc0, pc1, pr0, pr1)) = self.tile_grid_range(
                            page, z, dpr_f64, page_px_w, page_px_h, pref_vx0, vy0, pref_vx1, vy1,
                        ) else {
                            continue;
                        };
                        if from_bottom {
                            'neighbor_prev: for row in (pr0..pr1).rev() {
                                for col in pc0..pc1 {
                                    out.push(make_tile(
                                        page, scale, col, row, page_px_w, page_px_h,
                                    ));
                                    prefetch_left -= 1;
                                    if prefetch_left == 0 {
                                        break 'neighbor_prev;
                                    }
                                }
                            }
                        } else {
                            'neighbor_next: for row in pr0..pr1 {
                                for col in pc0..pc1 {
                                    out.push(make_tile(
                                        page, scale, col, row, page_px_w, page_px_h,
                                    ));
                                    prefetch_left -= 1;
                                    if prefetch_left == 0 {
                                        break 'neighbor_next;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        out
    }

    fn scroll_single(&mut self, dx: f64, dy: f64) {
        let n = self.layout.sizes.len();
        if n == 0 {
            self.scroll_x = 0.0;
            self.scroll_y = 0.0;
            self.edge_overscroll = 0.0;
            return;
        }

        self.scroll_x += dx;

        if dy == 0.0 {
            self.clamp_scroll();
            return;
        }

        // Horizontal-dominant pan should not trigger vertical page flips.
        if dx.abs() > dy.abs() * 1.25 {
            self.edge_overscroll = 0.0;
            self.scroll_y += dy;
            self.clamp_scroll();
            return;
        }

        let z = self.valid_zoom();
        let max_y = (self.content_height(z) - self.height).max(0.0);

        if dy > 0.0 {
            if self.edge_overscroll < 0.0 {
                self.edge_overscroll = 0.0;
            }
            if self.scroll_y >= max_y - SINGLE_EDGE_EPS {
                if self.active_page + 1 < n {
                    self.edge_overscroll += dy;
                    if self.edge_overscroll >= SINGLE_EDGE_FLIP_PX {
                        self.flip_single_page(self.active_page + 1, false);
                        return;
                    }
                } else {
                    self.edge_overscroll = 0.0;
                }
                self.scroll_y = max_y;
            } else {
                // Scrolling inside the page stops cleanly at the bottom edge before flipping.
                self.edge_overscroll = 0.0;
                self.scroll_y = (self.scroll_y + dy).min(max_y);
            }
        } else {
            if self.edge_overscroll > 0.0 {
                self.edge_overscroll = 0.0;
            }
            if self.scroll_y <= SINGLE_EDGE_EPS {
                if self.active_page > 0 {
                    self.edge_overscroll += dy;
                    if self.edge_overscroll <= -SINGLE_EDGE_FLIP_PX {
                        self.flip_single_page(self.active_page - 1, true);
                        return;
                    }
                } else {
                    self.edge_overscroll = 0.0;
                }
                self.scroll_y = 0.0;
            } else {
                // Scrolling inside the page stops cleanly at the top edge before flipping.
                self.edge_overscroll = 0.0;
                self.scroll_y = (self.scroll_y + dy).max(0.0);
            }
        }

        self.clamp_scroll();
    }

    fn flip_single_page(&mut self, target_page: usize, land_at_bottom: bool) {
        let z = self.valid_zoom();
        let old_stage_w = self.stage_width(z);
        let offset_from_center = if self.width > 0.0 {
            (self.scroll_x + self.width * 0.5) - old_stage_w * 0.5
        } else {
            0.0
        };

        self.active_page = target_page;
        self.edge_overscroll = 0.0;

        let new_stage_w = self.stage_width(z);
        self.scroll_x = new_stage_w * 0.5 + offset_from_center - self.width * 0.5;
        self.scroll_y = if land_at_bottom {
            (self.content_height(z) - self.height).max(0.0)
        } else {
            0.0
        };
        self.clamp_scroll();
    }

    fn fit_row_metrics(&self, page: usize) -> (f64, f64, f64) {
        match self.mode {
            ViewMode::Continuous | ViewMode::Single => {
                let (pw, ph) = self.layout.sizes[page];
                (pw as f64, 0.0, ph as f64)
            }
            ViewMode::TwoPage => {
                let (p0, p1) = self.row_pages(self.page_row(page));
                let (w0, h0) = self.layout.sizes[p0];
                if let Some(p1) = p1 {
                    let (w1, h1) = self.layout.sizes[p1];
                    (
                        w0 as f64 + w1 as f64,
                        SPREAD_GAP,
                        (h0 as f64).max(h1 as f64),
                    )
                } else {
                    (w0 as f64, 0.0, h0 as f64)
                }
            }
        }
    }

    fn avail_width(&self) -> f64 {
        if self.width > SIDE_PADDING {
            self.width - SIDE_PADDING
        } else {
            self.width
        }
    }

    fn avail_height(&self) -> f64 {
        if self.height > TOP_PADDING + BOTTOM_PADDING {
            self.height - TOP_PADDING - BOTTOM_PADDING
        } else {
            self.height
        }
    }

    fn valid_zoom(&self) -> f64 {
        if self.zoom.is_finite() && self.zoom > 0.0 {
            self.zoom as f64
        } else {
            0.0
        }
    }

    fn row_count(&self) -> usize {
        let n = self.layout.sizes.len();
        match self.mode {
            ViewMode::Continuous => n,
            ViewMode::Single => usize::from(n > 0),
            ViewMode::TwoPage => n.div_ceil(2),
        }
    }

    fn page_row(&self, page: usize) -> usize {
        match self.mode {
            ViewMode::Continuous => page,
            ViewMode::Single => 0,
            ViewMode::TwoPage => page / 2,
        }
    }

    fn row_pages(&self, row: usize) -> (usize, Option<usize>) {
        match self.mode {
            ViewMode::Continuous => (row, None),
            ViewMode::Single => (self.active_page, None),
            ViewMode::TwoPage => {
                let p0 = row * 2;
                let p1 = (p0 + 1 < self.layout.sizes.len()).then_some(p0 + 1);
                (p0, p1)
            }
        }
    }

    fn stage_width(&self, zoom: f64) -> f64 {
        if self.layout.sizes.is_empty() {
            return self.width;
        }
        let content_w = match self.mode {
            ViewMode::Continuous => self.layout.max_w * zoom,
            ViewMode::Single => self.layout.sizes[self.active_page].0 as f64 * zoom,
            ViewMode::TwoPage => {
                let paired = if self.layout.sizes.len() >= 2 {
                    self.layout.two_max_paired_w * zoom + SPREAD_GAP
                } else {
                    0.0
                };
                paired.max(self.layout.two_unpaired_w * zoom)
            }
        };
        content_w.max(self.width)
    }

    fn content_height(&self, zoom: f64) -> f64 {
        let rows = self.row_count();
        if rows == 0 {
            0.0
        } else {
            self.row_bottom_at(rows - 1, zoom) + BOTTOM_PADDING
        }
    }

    fn row_top_at(&self, row: usize, zoom: f64) -> f64 {
        match self.mode {
            ViewMode::Continuous => {
                TOP_PADDING + self.layout.prefix_h[row] * zoom + (row as f64) * PAGE_GAP
            }
            ViewMode::Single => TOP_PADDING,
            ViewMode::TwoPage => {
                TOP_PADDING + self.layout.two_prefix_h[row] * zoom + (row as f64) * PAGE_GAP
            }
        }
    }

    fn row_bottom_at(&self, row: usize, zoom: f64) -> f64 {
        match self.mode {
            ViewMode::Continuous => {
                TOP_PADDING + self.layout.prefix_h[row + 1] * zoom + (row as f64) * PAGE_GAP
            }
            ViewMode::Single => TOP_PADDING + self.layout.sizes[self.active_page].1 as f64 * zoom,
            ViewMode::TwoPage => {
                TOP_PADDING + self.layout.two_prefix_h[row + 1] * zoom + (row as f64) * PAGE_GAP
            }
        }
    }

    fn page_top_at(&self, page: usize, zoom: f64) -> f64 {
        self.row_top_at(self.page_row(page), zoom)
    }

    fn page_doc_x(&self, page: usize, zoom: f64) -> f64 {
        let stage_w = self.stage_width(zoom);
        match self.mode {
            ViewMode::Continuous | ViewMode::Single => {
                let pw = self.layout.sizes[page].0 as f64 * zoom;
                (stage_w - pw) * 0.5
            }
            ViewMode::TwoPage => {
                let p0 = page & !1;
                let p1 = p0 + 1;
                let w0 = self.layout.sizes[p0].0 as f64 * zoom;
                if p1 < self.layout.sizes.len() {
                    let w1 = self.layout.sizes[p1].0 as f64 * zoom;
                    let row_w = w0 + SPREAD_GAP + w1;
                    let row_left = (stage_w - row_w) * 0.5;
                    if page == p0 {
                        row_left
                    } else {
                        row_left + w0 + SPREAD_GAP
                    }
                } else {
                    (stage_w - w0) * 0.5
                }
            }
        }
    }

    fn is_page_horizontally_visible(&self, page: usize, zoom: f64) -> bool {
        let (pw, ph) = self.layout.sizes[page];
        if pw <= 0.0 || ph <= 0.0 {
            return false;
        }
        let rx = self.page_doc_x(page, zoom) - self.scroll_x;
        let rw = pw as f64 * zoom;
        rx < self.width && rx + rw > 0.0
    }

    fn is_page_visible(&self, page: usize, zoom: f64) -> bool {
        let (pw, ph) = self.layout.sizes[page];
        if pw <= 0.0 || ph <= 0.0 {
            return false;
        }
        let rx = self.page_doc_x(page, zoom) - self.scroll_x;
        let rw = pw as f64 * zoom;
        if rx >= self.width || rx + rw <= 0.0 {
            return false;
        }
        let ry = self.page_top_at(page, zoom) - self.scroll_y;
        let rh = ph as f64 * zoom;
        ry < self.height && ry + rh > 0.0
    }

    fn ensure_page_horizontally_visible(&mut self, page: usize, zoom: f64) {
        if self.width <= 0.0 || zoom <= 0.0 {
            return;
        }
        let pw = self.layout.sizes[page].0 as f64 * zoom;
        if pw <= 0.0 {
            return;
        }
        let doc_x = self.page_doc_x(page, zoom);
        if doc_x + pw <= self.scroll_x || doc_x >= self.scroll_x + self.width {
            self.scroll_x = doc_x + (pw - self.width) * 0.5;
        }
    }

    fn hit_page(&self, page: usize, vx: f64, doc_y: f64, zoom: f64) -> Option<(usize, f32, f32)> {
        let (pw, ph) = self.layout.sizes[page];
        if pw <= 0.0 || ph <= 0.0 {
            return None;
        }
        let top = self.page_top_at(page, zoom);
        let bottom = top + ph as f64 * zoom;
        if doc_y < top || doc_y > bottom {
            return None;
        }
        let rx = self.page_doc_x(page, zoom) - self.scroll_x;
        let rw = pw as f64 * zoom;
        if vx < rx || vx > rx + rw {
            return None;
        }
        let px = (((vx - rx) / zoom) as f32).clamp(0.0, pw);
        let py = (((doc_y - top) / zoom) as f32).clamp(0.0, ph);
        Some((page, px, py))
    }

    fn clamp_scroll(&mut self) {
        let z = self.valid_zoom();
        let max_x = (self.stage_width(z) - self.width).max(0.0);
        let max_y = (self.content_height(z) - self.height).max(0.0);
        self.scroll_x = self.scroll_x.clamp(0.0, max_x);
        self.scroll_y = self.scroll_y.clamp(0.0, max_y);
    }

    /// Smallest row index `r` such that `row_bottom_at(r, zoom) >= y`.
    fn first_row_with_bottom_at_least(&self, y: f64, zoom: f64) -> usize {
        let rows = self.row_count();
        let mut lo = 0;
        let mut hi = rows;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.row_bottom_at(mid, zoom) < y {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    /// Half-open row index range `[start, end)` whose vertical span strictly intersects `(y0, y1)`.
    fn row_range_for_y(&self, y0: f64, y1: f64, zoom: f64) -> (usize, usize) {
        let rows = self.row_count();
        if rows == 0 || y1 <= y0 {
            return (0, 0);
        }

        // First row with row_bottom > y0.
        let mut lo = 0;
        let mut hi = rows;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.row_bottom_at(mid, zoom) <= y0 {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let start = lo;

        // First row with row_top >= y1.
        hi = rows;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.row_top_at(mid, zoom) < y1 {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let end = lo;

        (start, end)
    }

    fn page_pixel_size(&self, page: usize, eff_scale: f64) -> Option<(u32, u32)> {
        let (pw, ph) = self.layout.sizes[page];
        if pw <= 0.0 || ph <= 0.0 {
            return None;
        }
        let px_w = (pw as f64 * eff_scale).ceil() as u32;
        let px_h = (ph as f64 * eff_scale).ceil() as u32;
        if px_w == 0 || px_h == 0 {
            return None;
        }
        Some((px_w, px_h))
    }

    #[allow(clippy::too_many_arguments)]
    fn tile_grid_range(
        &self,
        page: usize,
        zoom: f64,
        dpr: f64,
        page_px_w: u32,
        page_px_h: u32,
        vx0: f64,
        vy0: f64,
        vx1: f64,
        vy1: f64,
    ) -> Option<(u32, u32, u32, u32)> {
        let (pw, ph) = self.layout.sizes[page];
        let rx = self.page_doc_x(page, zoom) - self.scroll_x;
        let ry = self.page_top_at(page, zoom) - self.scroll_y;
        let rw = pw as f64 * zoom;
        let rh = ph as f64 * zoom;
        tile_grid_range_for_rect(
            rx, ry, rw, rh, dpr, page_px_w, page_px_h, vx0, vy0, vx1, vy1,
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn tile_grid_range_for_rect(
    rx: f64,
    ry: f64,
    rw: f64,
    rh: f64,
    dpr: f64,
    page_px_w: u32,
    page_px_h: u32,
    vx0: f64,
    vy0: f64,
    vx1: f64,
    vy1: f64,
) -> Option<(u32, u32, u32, u32)> {
    let local_x0 = (vx0 - rx).max(0.0);
    let local_y0 = (vy0 - ry).max(0.0);
    let local_x1 = (vx1 - rx).min(rw);
    let local_y1 = (vy1 - ry).min(rh);

    if local_x1 <= local_x0 || local_y1 <= local_y0 {
        return None;
    }

    let cols = page_px_w.div_ceil(TILE_SIZE);
    let rows = page_px_h.div_ceil(TILE_SIZE);

    let px_x0 = (local_x0 * dpr).floor().max(0.0) as u32;
    let px_y0 = (local_y0 * dpr).floor().max(0.0) as u32;
    let px_x1 = ((local_x1 * dpr).ceil().max(0.0) as u32).min(page_px_w);
    let px_y1 = ((local_y1 * dpr).ceil().max(0.0) as u32).min(page_px_h);

    if px_x1 <= px_x0 || px_y1 <= px_y0 {
        return None;
    }

    let c0 = (px_x0 / TILE_SIZE).min(cols);
    let c1 = px_x1.div_ceil(TILE_SIZE).min(cols);
    let r0 = (px_y0 / TILE_SIZE).min(rows);
    let r1 = px_y1.div_ceil(TILE_SIZE).min(rows);

    if c0 >= c1 || r0 >= r1 {
        return None;
    }
    Some((c0, c1, r0, r1))
}

fn sanitize_dim(v: f32) -> f64 {
    if v.is_finite() && v > 0.0 {
        v as f64
    } else {
        0.0
    }
}

fn make_tile(page: usize, scale: u32, col: u32, row: u32, page_px_w: u32, page_px_h: u32) -> Tile {
    let x = col * TILE_SIZE;
    let y = row * TILE_SIZE;
    let w = TILE_SIZE.min(page_px_w - x);
    let h = TILE_SIZE.min(page_px_h - y);
    Tile {
        page,
        scale,
        x,
        y,
        w,
        h,
    }
}

#[cfg(test)]
mod tests;
