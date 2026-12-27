const PAGE_GAP: f64 = 22.0;
const TOP_PADDING: f64 = 80.0;
const BOTTOM_PADDING: f64 = 32.0;
const MIN_ZOOM: f32 = 0.05;
const MAX_ZOOM: f32 = 8.0;
const TILE_SIZE: u32 = 512;
const MAX_PREFETCH_TILES: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Tile {
    pub page: usize,
    pub scale: u32,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Default)]
pub struct Viewer {
    pub zoom: f32,
    sizes: Vec<(f32, f32)>,
    prefix_h: Vec<f64>,
    max_w: f64,
    width: f64,
    height: f64,
    scroll_x: f64,
    scroll_y: f64,
}

impl Viewer {
    pub fn new(sizes: Vec<(f32, f32)>, width: f32, height: f32) -> Self {
        let mut clean_sizes = Vec::with_capacity(sizes.len());
        let mut prefix_h = Vec::with_capacity(sizes.len() + 1);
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

        let mut viewer = Self {
            zoom: 1.0,
            sizes: clean_sizes,
            prefix_h,
            max_w,
            width: sanitize_dim(width),
            height: sanitize_dim(height),
            scroll_x: 0.0,
            scroll_y: 0.0,
        };
        viewer.fit();
        viewer.scroll_y = 0.0;
        viewer.clamp_scroll();
        viewer
    }

    pub fn resize(&mut self, width: f32, height: f32) {
        let new_w = sanitize_dim(width);
        let new_h = sanitize_dim(height);

        let old_w = self.width;
        let old_stage_w = self.stage_width(self.valid_zoom());
        let offset_from_center = if old_w > 0.0 {
            (self.scroll_x + old_w * 0.5) - old_stage_w * 0.5
        } else {
            0.0
        };

        self.width = new_w;
        self.height = new_h;

        let new_stage_w = self.stage_width(self.valid_zoom());
        self.scroll_x = new_stage_w * 0.5 + offset_from_center - new_w * 0.5;
        self.clamp_scroll();
    }

    pub fn scroll(&mut self, dx: f32, dy: f32) {
        if dx.is_finite() {
            self.scroll_x += dx as f64;
        }
        if dy.is_finite() {
            self.scroll_y += dy as f64;
        }
        self.clamp_scroll();
    }

    pub fn zoom_at(&mut self, new_zoom: f32, x: f32, y: f32) {
        if !new_zoom.is_finite() {
            return;
        }
        let target_zoom = new_zoom.clamp(MIN_ZOOM, MAX_ZOOM);
        let old_zoom = self.valid_zoom();

        if self.sizes.is_empty() || old_zoom <= 0.0 {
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

        // Horizontal anchor relative to document centerline.
        let old_stage_w = self.stage_width(old_zoom);
        let doc_pt_x = ((self.scroll_x + anchor_x) - old_stage_w * 0.5) / old_zoom;
        let new_stage_w = self.stage_width(nz);
        let new_scroll_x = new_stage_w * 0.5 + doc_pt_x * nz - anchor_x;

        // Vertical anchor preserving exact page point or padding/gap offset under cursor.
        let old_doc_y = self.scroll_y + anchor_y;
        let new_doc_y = if old_doc_y <= TOP_PADDING {
            old_doc_y
        } else {
            let n = self.sizes.len();
            let idx = self.first_page_with_bottom_at_least(old_doc_y, old_zoom);
            if idx >= n {
                let last = n - 1;
                let offset = old_doc_y - self.page_bottom_at(last, old_zoom);
                self.page_bottom_at(last, nz) + offset
            } else {
                let old_top = self.page_top_at(idx, old_zoom);
                if old_doc_y >= old_top {
                    let page_pt_y = (old_doc_y - old_top) / old_zoom;
                    self.page_top_at(idx, nz) + page_pt_y * nz
                } else {
                    // Inside the gap between idx - 1 and idx.
                    let prev = idx - 1;
                    let gap_offset = old_doc_y - self.page_bottom_at(prev, old_zoom);
                    self.page_bottom_at(prev, nz) + gap_offset
                }
            }
        };
        let new_scroll_y = new_doc_y - anchor_y;

        self.zoom = target_zoom;
        self.scroll_x = new_scroll_x;
        self.scroll_y = new_scroll_y;
        self.clamp_scroll();
    }

    pub fn fit(&mut self) {
        if self.sizes.is_empty() {
            self.zoom = 1.0;
            self.scroll_x = 0.0;
            self.scroll_y = 0.0;
            return;
        }

        let page = self.current();
        let (pw, ph) = self.sizes[page];
        let avail_w = self.width;
        let avail_h = if self.height > TOP_PADDING + BOTTOM_PADDING {
            self.height - TOP_PADDING - BOTTOM_PADDING
        } else {
            self.height
        };

        let fit_zoom = if avail_w > 0.0 && avail_h > 0.0 && pw > 0.0 && ph > 0.0 {
            let zx = avail_w / pw as f64;
            let zy = avail_h / ph as f64;
            (zx.min(zy) as f32).clamp(MIN_ZOOM, MAX_ZOOM)
        } else {
            1.0
        };

        self.zoom = fit_zoom;
        let z = self.valid_zoom();
        let stage_w = self.stage_width(z);
        self.scroll_x = (stage_w - self.width) * 0.5;
        self.scroll_y = self.page_top_at(page, z) - TOP_PADDING;
        self.clamp_scroll();
    }

    pub fn jump(&mut self, index: usize) {
        if self.sizes.is_empty() {
            return;
        }
        let page = index.min(self.sizes.len() - 1);
        let z = self.valid_zoom();
        self.scroll_y = self.page_top_at(page, z) - TOP_PADDING;
        self.clamp_scroll();
    }

    pub fn current(&self) -> usize {
        let n = self.sizes.len();
        if n == 0 {
            return 0;
        }
        let z = self.valid_zoom();
        let mid_y = self.scroll_y + self.height * 0.5;
        let idx = self.first_page_with_bottom_at_least(mid_y, z);
        if idx >= n {
            return n - 1;
        }
        if idx == 0 {
            return 0;
        }
        let top = self.page_top_at(idx, z);
        if mid_y >= top {
            idx
        } else {
            let prev_bottom = self.page_bottom_at(idx - 1, z);
            if (mid_y - prev_bottom) <= (top - mid_y) {
                idx - 1
            } else {
                idx
            }
        }
    }

    pub fn visible(&self) -> Vec<usize> {
        if self.sizes.is_empty() || self.width <= 0.0 || self.height <= 0.0 {
            return Vec::new();
        }
        let z = self.valid_zoom();
        if z <= 0.0 {
            return Vec::new();
        }

        let (start, end) = self.page_range_for_y(self.scroll_y, self.scroll_y + self.height, z);
        let mut out = Vec::with_capacity(end.saturating_sub(start));
        for page in start..end {
            let (pw, ph) = self.sizes[page];
            if pw <= 0.0 || ph <= 0.0 {
                continue;
            }
            let rx = self.page_doc_x(page, z) - self.scroll_x;
            let rw = pw as f64 * z;
            if rx < self.width && rx + rw > 0.0 {
                out.push(page);
            }
        }
        out
    }

    pub fn rect(&self, page: usize) -> (f32, f32, f32, f32) {
        let Some(&(pw, ph)) = self.sizes.get(page) else {
            return (0.0, 0.0, 0.0, 0.0);
        };
        let z = self.valid_zoom();
        let rw = pw as f64 * z;
        let rh = ph as f64 * z;
        let rx = self.page_doc_x(page, z) - self.scroll_x;
        let ry = self.page_top_at(page, z) - self.scroll_y;
        (rx as f32, ry as f32, rw as f32, rh as f32)
    }

    pub fn hit(&self, x: f32, y: f32) -> Option<(usize, f32, f32)> {
        if self.sizes.is_empty() || !x.is_finite() || !y.is_finite() {
            return None;
        }
        let z = self.valid_zoom();
        if z <= 0.0 {
            return None;
        }

        let doc_y = self.scroll_y + y as f64;
        let idx = self.first_page_with_bottom_at_least(doc_y, z);
        if idx >= self.sizes.len() {
            return None;
        }

        let top = self.page_top_at(idx, z);
        let bottom = self.page_bottom_at(idx, z);
        if doc_y < top || doc_y > bottom {
            return None;
        }

        let (pw, ph) = self.sizes[idx];
        let rx = self.page_doc_x(idx, z) - self.scroll_x;
        let rw = pw as f64 * z;
        let vx = x as f64;
        if vx < rx || vx > rx + rw {
            return None;
        }

        let px = (((vx - rx) / z) as f32).clamp(0.0, pw);
        let py = (((doc_y - top) / z) as f32).clamp(0.0, ph);
        Some((idx, px, py))
    }

    pub fn tiles(&self, dpr: f32) -> Vec<Tile> {
        if self.sizes.is_empty()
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
        let scale = (z * f64::from(dpr) * 1024.0).round() as u32;
        let eff_scale = f64::from(scale) / 1024.0;
        let dpr_f64 = eff_scale / z;
        if scale == 0 {
            return Vec::new();
        }

        let (vis_start, vis_end) =
            self.page_range_for_y(self.scroll_y, self.scroll_y + self.height, z);

        let mut out = Vec::new();
        let mut vis_bounds: Vec<(usize, u32, u32, u32, u32)> =
            Vec::with_capacity(vis_end.saturating_sub(vis_start));

        // 1. Emit all visible tiles first.
        for page in vis_start..vis_end {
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

        // 2. Bounded modest prefetch: adjacent tiles on visible pages, then immediate neighbor pages.
        let mut prefetch_left = MAX_PREFETCH_TILES;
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

        // 2b. Immediate neighbor pages (next page first, then previous page).
        if prefetch_left > 0 {
            let mut neighbor_pages = [None, None];
            let mut count = 0;
            if vis_end < self.sizes.len() {
                neighbor_pages[count] = Some(vis_end);
                count += 1;
            }
            if vis_start > 0 {
                neighbor_pages[count] = Some(vis_start - 1);
                count += 1;
            }

            for page in neighbor_pages.into_iter().take(count).flatten() {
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
                'neighbor_tiles: for row in pr0..pr1 {
                    for col in pc0..pc1 {
                        out.push(make_tile(page, scale, col, row, page_px_w, page_px_h));
                        prefetch_left -= 1;
                        if prefetch_left == 0 {
                            break 'neighbor_tiles;
                        }
                    }
                }
            }
        }

        out
    }

    fn valid_zoom(&self) -> f64 {
        if self.zoom.is_finite() && self.zoom > 0.0 {
            self.zoom as f64
        } else {
            0.0
        }
    }

    fn stage_width(&self, zoom: f64) -> f64 {
        (self.max_w * zoom).max(self.width)
    }

    fn content_height(&self, zoom: f64) -> f64 {
        let n = self.sizes.len();
        if n == 0 {
            0.0
        } else {
            TOP_PADDING + self.prefix_h[n] * zoom + ((n - 1) as f64) * PAGE_GAP + BOTTOM_PADDING
        }
    }

    fn page_top_at(&self, page: usize, zoom: f64) -> f64 {
        TOP_PADDING + self.prefix_h[page] * zoom + (page as f64) * PAGE_GAP
    }

    fn page_bottom_at(&self, page: usize, zoom: f64) -> f64 {
        TOP_PADDING + self.prefix_h[page + 1] * zoom + (page as f64) * PAGE_GAP
    }

    fn page_doc_x(&self, page: usize, zoom: f64) -> f64 {
        let pw = self.sizes[page].0 as f64 * zoom;
        (self.stage_width(zoom) - pw) * 0.5
    }

    fn clamp_scroll(&mut self) {
        let z = self.valid_zoom();
        let max_x = (self.stage_width(z) - self.width).max(0.0);
        let max_y = (self.content_height(z) - self.height).max(0.0);
        self.scroll_x = self.scroll_x.clamp(0.0, max_x);
        self.scroll_y = self.scroll_y.clamp(0.0, max_y);
    }

    /// Smallest page index `i` such that `page_bottom_at(i, zoom) >= y`.
    fn first_page_with_bottom_at_least(&self, y: f64, zoom: f64) -> usize {
        let n = self.sizes.len();
        let mut lo = 0;
        let mut hi = n;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.page_bottom_at(mid, zoom) < y {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    /// Half-open page index range `[start, end)` whose vertical span strictly intersects `(y0, y1)`.
    fn page_range_for_y(&self, y0: f64, y1: f64, zoom: f64) -> (usize, usize) {
        let n = self.sizes.len();
        if n == 0 || y1 <= y0 {
            return (0, 0);
        }

        // First page with page_bottom > y0.
        let mut lo = 0;
        let mut hi = n;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.page_bottom_at(mid, zoom) <= y0 {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let start = lo;

        // First page with page_top >= y1.
        hi = n;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.page_top_at(mid, zoom) < y1 {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let end = lo;

        (start, end)
    }

    fn page_pixel_size(&self, page: usize, eff_scale: f64) -> Option<(u32, u32)> {
        let (pw, ph) = self.sizes[page];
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
        let (pw, ph) = self.sizes[page];
        let rx = self.page_doc_x(page, zoom) - self.scroll_x;
        let ry = self.page_top_at(page, zoom) - self.scroll_y;
        let rw = pw as f64 * zoom;
        let rh = ph as f64 * zoom;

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
mod tests {
    #[test]
    fn fractional_zoom_does_not_request_a_phantom_tile() {
        let mut v = Viewer::new(vec![(512., 512.)], 1024., 900.);
        v.zoom_at(1.0004, 0., 0.);
        assert_eq!(v.tiles(1.).len(), 1);
    }

    use super::*;
    use std::collections::HashSet;

    fn approx(a: f32, b: f32, eps: f32) {
        assert!(
            (a - b).abs() <= eps,
            "expected {a} ≈ {b} (diff {}, eps {eps})",
            (a - b).abs()
        );
    }

    #[test]
    fn empty_and_default_viewer() {
        let mut v = Viewer::default();
        assert_eq!(v.current(), 0);
        assert!(v.visible().is_empty());
        assert_eq!(v.rect(0), (0.0, 0.0, 0.0, 0.0));
        assert_eq!(v.hit(10.0, 10.0), None);
        assert!(v.tiles(1.0).is_empty());
        v.scroll(50.0, 100.0);
        v.zoom_at(2.0, 10.0, 10.0);
        v.resize(800.0, 600.0);
        v.jump(5);
        v.fit();
        assert_eq!(v.current(), 0);
        assert!(v.visible().is_empty());

        let mut e = Viewer::new(vec![], 800.0, 600.0);
        assert_eq!(e.zoom, 1.0);
        assert_eq!(e.current(), 0);
        assert!(e.visible().is_empty());
        assert_eq!(e.hit(0.0, 0.0), None);
        assert!(e.tiles(2.0).is_empty());
        e.scroll(10.0, 20.0);
        e.jump(0);
    }

    #[test]
    fn start_fit_layout_padding_gap_and_centering() {
        let sizes = vec![(600.0, 800.0), (400.0, 800.0)];
        let v = Viewer::new(sizes, 1000.0, 912.0);
        // Available height = 912 - 80 - 32 = 800 => fit zoom = 1.0
        approx(v.zoom, 1.0, 1e-4);

        let (x0, y0, w0, h0) = v.rect(0);
        approx(x0, 200.0, 1e-3);
        approx(y0, 80.0, 1e-3);
        approx(w0, 600.0, 1e-3);
        approx(h0, 800.0, 1e-3);

        let (x1, y1, w1, h1) = v.rect(1);
        approx(x1, 300.0, 1e-3); // narrower page centered
        approx(y1, 80.0 + 800.0 + 22.0, 1e-3);
        approx(w1, 400.0, 1e-3);
        approx(h1, 800.0, 1e-3);

        assert_eq!(v.current(), 0);
        assert_eq!(v.visible(), vec![0, 1]);
    }

    #[test]
    fn scroll_direction_clamping_jump_and_current() {
        let sizes = vec![(600.0, 800.0); 5];
        let mut v = Viewer::new(sizes, 1000.0, 912.0);
        approx(v.zoom, 1.0, 1e-4);

        // Positive dy moves viewport down => page y decreases.
        let y_before = v.rect(0).1;
        v.scroll(0.0, 100.0);
        approx(v.rect(0).1, y_before - 100.0, 1e-3);

        // Negative dy clamps at top.
        v.scroll(0.0, -500.0);
        approx(v.rect(0).1, 80.0, 1e-3);

        // Jump to page 3 places page 3 top at TOP_PADDING (80).
        v.jump(3);
        assert_eq!(v.current(), 3);
        approx(v.rect(3).1, 80.0, 1e-3);

        // Scroll past bottom clamps cleanly.
        v.scroll(0.0, 100_000.0);
        assert_eq!(v.current(), 4);
        let (_, y4, _, h4) = v.rect(4);
        approx(y4 + h4 + 32.0, 912.0, 1e-2);
    }

    #[test]
    fn zoom_limits_and_pivot_anchor_xy() {
        let sizes = vec![(600.0, 800.0); 10];
        let mut v = Viewer::new(sizes, 800.0, 600.0);

        // Test zoom clamping.
        v.zoom_at(0.001, 400.0, 300.0);
        approx(v.zoom, 0.05, 1e-6);
        v.zoom_at(50.0, 400.0, 300.0);
        approx(v.zoom, 8.0, 1e-6);

        // Start at zoom 1.0, jump to page 4, pick a point inside page 4.
        v.zoom_at(1.0, 400.0, 300.0);
        v.jump(4);
        let cursor_x = 260.0;
        let cursor_y = 290.0;
        let before = v.hit(cursor_x, cursor_y).expect("hit before zoom");

        // Zoom in to 3.0 anchored at (cursor_x, cursor_y).
        v.zoom_at(3.0, cursor_x, cursor_y);
        let after = v.hit(cursor_x, cursor_y).expect("hit after zoom in");
        assert_eq!(before.0, after.0);
        approx(before.1, after.1, 1e-2);
        approx(before.2, after.2, 1e-2);

        // Pan horizontally and zoom again, anchor must still hold.
        v.scroll(120.0, 40.0);
        let before2 = v.hit(510.0, 220.0).expect("hit after pan");
        v.zoom_at(5.0, 510.0, 220.0);
        let after2 = v.hit(510.0, 220.0).expect("hit after second zoom");
        assert_eq!(before2.0, after2.0);
        approx(before2.1, after2.1, 1e-2);
        approx(before2.2, after2.2, 1e-2);
    }

    #[test]
    fn resize_preserves_horizontal_center_and_pan() {
        let mut v = Viewer::new(vec![(600.0, 800.0)], 800.0, 600.0);
        v.zoom_at(2.0, 400.0, 300.0); // scaled page width = 1200 > 800
        let center_before = v.hit(400.0, 300.0).expect("center hit");

        v.resize(1000.0, 700.0);
        let center_after = v.hit(500.0, 300.0).expect("center hit after resize");
        assert_eq!(center_before.0, center_after.0);
        approx(center_before.1, center_after.1, 1e-2);
    }

    #[test]
    fn hit_testing_gaps_margins_and_pages() {
        let v = Viewer::new(vec![(600.0, 800.0), (600.0, 800.0)], 1000.0, 912.0);
        // Top padding (y < 80) => None.
        assert_eq!(v.hit(500.0, 40.0), None);
        // Left margin (x < 200) => None.
        assert_eq!(v.hit(100.0, 200.0), None);
        // Inside page 0.
        let (p, px, py) = v.hit(250.0, 180.0).expect("inside page 0");
        assert_eq!(p, 0);
        approx(px, 50.0, 1e-3);
        approx(py, 100.0, 1e-3);
        // Gap between page 0 (ends at 880) and page 1 (starts at 902).
        assert_eq!(v.hit(500.0, 890.0), None);
        // Inside page 1.
        let (p1, px1, py1) = v.hit(200.0, 905.0).expect("inside page 1");
        assert_eq!(p1, 1);
        approx(px1, 0.0, 1e-3);
        approx(py1, 3.0, 1e-3);
    }

    #[test]
    fn tiles_visible_first_cropped_and_bounded_prefetch() {
        let sizes = vec![(600.0, 800.0); 5];
        let mut v = Viewer::new(sizes, 800.0, 600.0);
        v.zoom_at(1.0, 400.0, 300.0);
        v.jump(1);

        let dpr = 2.0_f32;
        let tiles = v.tiles(dpr);
        assert!(!tiles.is_empty());

        let expected_scale = (v.zoom * dpr * 1024.0).round() as u32;
        let page_px_w = (600.0_f64 * v.zoom as f64 * dpr as f64).ceil() as u32;
        let page_px_h = (800.0_f64 * v.zoom as f64 * dpr as f64).ceil() as u32;

        // No duplicate tiles and all tiles properly cropped to page bounds.
        let mut seen = HashSet::new();
        for &t in &tiles {
            assert!(seen.insert(t), "duplicate tile {t:?}");
            assert_eq!(t.scale, expected_scale);
            assert!(t.w > 0 && t.w <= 512);
            assert!(t.h > 0 && t.h <= 512);
            assert!(t.x + t.w <= page_px_w);
            assert!(t.y + t.h <= page_px_h);
        }

        // Visible pages are 0 (bottom strip behind top padding) and 1.
        let vis_pages = v.visible();
        assert_eq!(vis_pages, vec![0, 1]);

        // All visible tiles must appear before any prefetch tiles (e.g., page 2 or off-screen rows).
        let is_tile_visible = |t: &Tile| {
            let (rx, ry, _, _) = v.rect(t.page);
            let tx0 = rx + (t.x as f32) / dpr;
            let ty0 = ry + (t.y as f32) / dpr;
            let tx1 = rx + ((t.x + t.w) as f32) / dpr;
            let ty1 = ry + ((t.y + t.h) as f32) / dpr;
            tx1 > 0.0 && tx0 < 800.0 && ty1 > 0.0 && ty0 < 600.0
        };
        let first_prefetch = tiles.iter().position(|t| !is_tile_visible(t));
        if let Some(idx) = first_prefetch {
            assert!(idx > 0, "expected visible tiles before prefetch tiles");
            assert!(
                tiles[idx..].iter().all(|t| !is_tile_visible(t)),
                "no visible tile may appear after prefetch tiles"
            );
            assert!(
                tiles.len() - idx <= MAX_PREFETCH_TILES,
                "prefetch tiles exceeded bound"
            );
        }

        // Prefetch must stay bounded even at max zoom.
        v.zoom_at(8.0, 400.0, 300.0);
        let zoomed_tiles = v.tiles(2.0);
        let vis_w_tiles = ((800.0 * 2.0 / 512.0) as usize) + 2;
        let vis_h_tiles = ((600.0 * 2.0 / 512.0) as usize) + 2;
        assert!(zoomed_tiles.len() <= vis_w_tiles * vis_h_tiles + MAX_PREFETCH_TILES);
    }

    #[test]
    fn large_document_efficiency_and_accuracy() {
        let n = 50_000;
        let sizes = vec![(612.0, 792.0); n];
        let mut v = Viewer::new(sizes, 1024.0, 768.0);
        v.jump(25_000);
        assert_eq!(v.current(), 25_000);
        let vis = v.visible();
        assert!(vis.contains(&25_000));
        assert!(vis.len() <= 4);

        let (rx, ry, rw, rh) = v.rect(25_000);
        let hit = v.hit(rx + rw * 0.5, ry + rh * 0.5).expect("hit mid page");
        assert_eq!(hit.0, 25_000);
        approx(hit.1, 306.0, 0.5);
        approx(hit.2, 396.0, 0.5);

        let tiles = v.tiles(1.0);
        assert!(!tiles.is_empty());
        assert!(tiles.iter().any(|t| t.page == 25_000));
    }
}
