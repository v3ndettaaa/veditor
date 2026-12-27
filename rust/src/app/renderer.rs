//! One worker owns all open PDFs. The UI issues at most one unit of work at
//! a time, re-evaluating visibility and search priority after every reply.
use crate::{
    pdf::{
        PasswordRequired, Pdf, RenderSession,
        navigation::{Link, OutlineEntry},
        text::{Hit, PageText},
        tint::Tint,
    },
    viewer::Tile,
};
use async_channel::{Receiver, Sender};
use gpui::{RenderImage, Window};
use image::{Frame, RgbaImage};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

/// Base PDF coordinate density (72 points per inch).
const BASE_PDF_DPI: f32 = 72.0;
/// Minimum user-selectable target render DPI.
pub const MIN_TARGET_DPI: u16 = 72;
/// Maximum user-selectable target render DPI.
pub const MAX_TARGET_DPI: u16 = 600;
/// Default off-screen neighbor page prefetch budget.
pub const DEFAULT_PREFETCH_PAGES: usize = 1;
/// Maximum user-selectable off-screen neighbor page prefetch budget.
pub const MAX_PREFETCH_PAGES: usize = 5;

/// User-configurable raster resolution and off-screen prefetch budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RenderQuality {
    /// Target render density in DPI, or `None` to follow the window's native display scale.
    pub target_dpi: Option<u16>,
    /// Maximum number of off-screen neighbor pages to prefetch ahead and behind.
    pub prefetch: usize,
}

impl Default for RenderQuality {
    fn default() -> Self {
        Self {
            target_dpi: None,
            prefetch: DEFAULT_PREFETCH_PAGES,
        }
    }
}

impl RenderQuality {
    /// Effective backing-store pixels per logical point for a window with
    /// OS scale factor `window_scale`.
    pub fn dpr(self, window_scale: f32) -> f32 {
        let native = if window_scale.is_finite() && window_scale > 0.0 {
            window_scale.clamp(0.5, 8.0)
        } else {
            1.0
        };
        match self.target_dpi {
            None | Some(0) => native,
            Some(dpi) => f32::from(dpi.clamp(MIN_TARGET_DPI, MAX_TARGET_DPI)) / BASE_PDF_DPI,
        }
    }

    /// Return a copy with an updated target DPI (`None` = Auto / native display scale).
    pub fn with_target_dpi(mut self, target_dpi: Option<u16>) -> Self {
        self.target_dpi = target_dpi
            .filter(|&dpi| dpi > 0)
            .map(|dpi| dpi.clamp(MIN_TARGET_DPI, MAX_TARGET_DPI));
        self
    }

    /// Return a copy with an updated off-screen prefetch page budget (clamped safely).
    pub fn with_prefetch(mut self, prefetch: usize) -> Self {
        self.prefetch = prefetch.min(MAX_PREFETCH_PAGES);
        self
    }
}

enum Job {
    Open(usize, PathBuf, String),
    Work {
        id: usize,
        clear_gen: u64,
        cancel_token: u64,
        request: Request,
    },
    Flush,
    Close(usize),
}

pub(super) enum Request {
    #[allow(dead_code)]
    Raster(Tile, Tint),
    RasterBatch(Vec<Tile>, Tint),
    Links(usize),
    Text(usize),
    Search {
        epoch: u64,
        start: usize,
        query: String,
    },
}

pub(super) enum Output {
    Stale,
    #[allow(dead_code)]
    Image(u64, Tile, Tint, Result<Arc<RenderImage>, String>),
    Images {
        clear_gen: u64,
        tint: Tint,
        items: Vec<(Tile, Result<Arc<RenderImage>, String>)>,
    },
    Links(u64, usize, Vec<Link>),
    Text(u64, usize, PageText),
    Matches {
        clear_gen: u64,
        epoch: u64,
        next: usize,
        hits: Vec<(usize, Hit)>,
        skipped: usize,
    },
}

pub(super) struct Opened {
    pub sizes: Vec<(f32, f32)>,
    pub outline: Vec<OutlineEntry>,
}

pub(super) enum OpenError {
    Password,
    Failed(String),
}

pub(super) enum Reply {
    Opened(usize, PathBuf, Result<Opened, OpenError>),
    Done(usize, Output),
}

fn open(path: &std::path::Path, password: &str) -> Result<(Pdf, Opened), OpenError> {
    let pdf = Pdf::open_with_password(path, password).map_err(|e| {
        if e.is::<PasswordRequired>() {
            OpenError::Password
        } else {
            OpenError::Failed(format!("{e:#}"))
        }
    })?;
    let sizes = pdf.sizes().to_vec();
    if sizes.is_empty() {
        return Err(OpenError::Failed("No pages found".into()));
    }
    let outline = guarded(|| pdf.outline()).unwrap_or_default();
    Ok((pdf, Opened { sizes, outline }))
}

fn guarded<T>(f: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok()
}

fn finish_tile_image(mut raw: Vec<u8>, t: Tile, tint: Tint) -> anyhow::Result<Arc<RenderImage>> {
    tint.apply(&mut raw);
    let image =
        RgbaImage::from_raw(t.w, t.h, raw).ok_or_else(|| anyhow::anyhow!("Invalid tile size"))?;
    Ok(Arc::new(RenderImage::new([Frame::new(image)])))
}

fn raster_with_session(
    session: &mut RenderSession<'_>,
    t: Tile,
    tint: Tint,
) -> anyhow::Result<Arc<RenderImage>> {
    let raw = session.tile(t.page, t.scale as f32 / 1024., t.x, t.y, t.w, t.h)?;
    finish_tile_image(raw, t, tint)
}

fn work_with_session(
    pdf: &Pdf,
    session: &mut RenderSession<'_>,
    clear_gen: u64,
    request: Request,
    mut is_cancelled: impl FnMut() -> bool,
    mut is_search_cancelled: impl FnMut(u64) -> bool,
) -> Output {
    if is_cancelled() {
        return Output::Stale;
    }
    match request {
        Request::Raster(t, tint) => Output::Image(
            clear_gen,
            t,
            tint,
            raster_with_session(session, t, tint).map_err(|e| format!("{e:#}")),
        ),
        Request::RasterBatch(tiles, tint) => {
            let Some(&first) = tiles.first() else {
                return Output::Images {
                    clear_gen,
                    tint,
                    items: Vec::new(),
                };
            };
            let same_page_scale = tiles
                .iter()
                .all(|t| t.page == first.page && t.scale == first.scale);
            let mut items = Vec::with_capacity(tiles.len());
            if same_page_scale {
                let rects: Vec<(u32, u32, u32, u32)> =
                    tiles.iter().map(|t| (t.x, t.y, t.w, t.h)).collect();
                let rendered = session.render_page_tiles(
                    first.page,
                    first.scale as f32 / 1024.,
                    &rects,
                    &mut is_cancelled,
                );
                for (tile, res) in tiles.into_iter().zip(rendered) {
                    if is_cancelled() {
                        break;
                    }
                    let mapped = res
                        .and_then(|raw| finish_tile_image(raw, tile, tint))
                        .map_err(|e| format!("{e:#}"));
                    items.push((tile, mapped));
                }
            } else {
                for tile in tiles {
                    if is_cancelled() {
                        break;
                    }
                    let mapped =
                        raster_with_session(session, tile, tint).map_err(|e| format!("{e:#}"));
                    items.push((tile, mapped));
                }
            }
            if items.is_empty() && is_cancelled() {
                Output::Stale
            } else {
                Output::Images {
                    clear_gen,
                    tint,
                    items,
                }
            }
        }
        Request::Links(p) => {
            Output::Links(clear_gen, p, guarded(|| pdf.links(p)).unwrap_or_default())
        }
        Request::Text(p) => Output::Text(
            clear_gen,
            p,
            guarded(|| pdf.page_text(p).ok())
                .flatten()
                .unwrap_or_default(),
        ),
        Request::Search {
            epoch,
            start,
            query,
        } => {
            let mut hits = Vec::new();
            let mut next = start;
            let mut skipped = 0;
            let clock = Instant::now();
            // Yield between batches so zoom, scroll and cancellation stay responsive.
            for page in start..pdf.sizes().len().min(start + 16) {
                if is_cancelled() || is_search_cancelled(epoch) {
                    break;
                }
                if let Some(found) =
                    guarded(|| pdf.page_text(page).ok().map(|text| text.search(&query))).flatten()
                {
                    hits.extend(
                        found
                            .into_iter()
                            .take(MAX_HITS - hits.len())
                            .map(|hit| (page, hit)),
                    );
                } else {
                    skipped += 1;
                }
                next = page + 1;
                if hits.len() >= MAX_HITS || clock.elapsed() >= Duration::from_millis(12) {
                    break;
                }
            }
            if is_search_cancelled(epoch) {
                Output::Stale
            } else {
                Output::Matches {
                    clear_gen,
                    epoch,
                    next,
                    hits,
                    skipped,
                }
            }
        }
    }
}

pub(super) const MAX_HITS: usize = 10_000;
const LIMIT: usize = 256 * 1024 * 1024;
const MAX_FAILED_TILES: usize = 2048;
/// Maximum number of non-wanted fallback zoom scales retained per page.
const MAX_FALLBACK_SCALES_PER_PAGE: usize = 2;
/// Maximum cluster edge size for batching tiles on the same `(page, scale)`.
const MAX_BATCH_CLUSTER_DIM: u32 = 2048;

fn cost(t: Tile) -> usize {
    (t.w as usize)
        .saturating_mul(t.h as usize)
        .saturating_mul(4)
}

/// Bounded LRU tile cache with O(1) per-page scale lookup and priority-aware
/// eviction so off-screen prefetch never evicts currently visible tiles.
struct TileCache<V> {
    limit: usize,
    entries: HashMap<Tile, (V, u64)>,
    by_page: HashMap<usize, HashMap<u32, Vec<Tile>>>,
    tick: u64,
    bytes: usize,
}

impl<V> TileCache<V> {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            entries: HashMap::new(),
            by_page: HashMap::new(),
            tick: 0,
            bytes: 0,
        }
    }

    #[cfg(test)]
    fn bytes(&self) -> usize {
        self.bytes
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    fn contains(&self, tile: &Tile) -> bool {
        self.entries.contains_key(tile)
    }

    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    fn index_insert(&mut self, tile: Tile) {
        self.by_page
            .entry(tile.page)
            .or_default()
            .entry(tile.scale)
            .or_default()
            .push(tile);
    }

    fn index_remove(&mut self, tile: Tile) {
        let Some(scales) = self.by_page.get_mut(&tile.page) else {
            return;
        };
        if let Some(list) = scales.get_mut(&tile.scale) {
            if let Some(pos) = list.iter().position(|&t| t == tile) {
                list.swap_remove(pos);
            }
            if list.is_empty() {
                scales.remove(&tile.scale);
            }
        }
        if scales.is_empty() {
            self.by_page.remove(&tile.page);
        }
    }

    fn remove_entry(&mut self, tile: Tile) -> Option<V> {
        let (val, _) = self.entries.remove(&tile)?;
        self.index_remove(tile);
        self.bytes = self.bytes.saturating_sub(cost(tile));
        Some(val)
    }

    /// Evict excess dead zoom scales on `page` beyond the active scale, any
    /// currently wanted scales (e.g. thumbnails), and the closest fallback scales.
    fn prune_stale_scales(
        &mut self,
        page: usize,
        active_scale: u32,
        wanted_all: &HashSet<Tile>,
        on_drop: &mut impl FnMut(V),
    ) {
        let Some(scales) = self.by_page.get(&page) else {
            return;
        };
        if scales.len() <= MAX_FALLBACK_SCALES_PER_PAGE {
            return;
        }
        let mut stale_scales: Vec<u32> = scales
            .iter()
            .filter_map(|(&s, tiles)| {
                if s == active_scale || tiles.iter().any(|t| wanted_all.contains(t)) {
                    None
                } else {
                    Some(s)
                }
            })
            .collect();
        if stale_scales.len() <= MAX_FALLBACK_SCALES_PER_PAGE {
            return;
        }
        stale_scales.sort_by_key(|&s| s.abs_diff(active_scale));
        let to_evict: Vec<Tile> = stale_scales[MAX_FALLBACK_SCALES_PER_PAGE..]
            .iter()
            .flat_map(|s| {
                self.by_page
                    .get(&page)
                    .and_then(|m| m.get(s))
                    .into_iter()
                    .flatten()
                    .copied()
            })
            .collect();
        for tile in to_evict {
            if let Some(val) = self.remove_entry(tile) {
                on_drop(val);
            }
        }
    }

    fn insert(
        &mut self,
        tile: Tile,
        value: V,
        wanted_all: &HashSet<Tile>,
        wanted_visible: &HashSet<Tile>,
        mut on_drop: impl FnMut(V),
    ) -> bool {
        let tile_cost = cost(tile);
        if tile_cost == 0 || tile_cost > self.limit {
            on_drop(value);
            return false;
        }

        // Replacing an existing tile keeps exact byte accounting and drops the old value.
        if self.entries.contains_key(&tile) {
            let tick = self.next_tick();
            if let Some((old, _)) = self.entries.insert(tile, (value, tick)) {
                on_drop(old);
            }
            return true;
        }

        self.prune_stale_scales(tile.page, tile.scale, wanted_all, &mut on_drop);

        let incoming_visible = wanted_visible.contains(&tile);
        while self.bytes.saturating_add(tile_cost) > self.limit {
            // Tier 0: not wanted at all (off-screen / old zoom scales).
            // Tier 1: wanted prefetch/thumbnail, not visible.
            // Tier 2: visible (only evictable when inserting another visible tile).
            let victim = self
                .entries
                .iter()
                .filter_map(|(&key, &(_, age))| {
                    let tier = if !wanted_all.contains(&key) {
                        0u8
                    } else if !wanted_visible.contains(&key) {
                        1u8
                    } else if incoming_visible {
                        2u8
                    } else {
                        return None;
                    };
                    Some(((tier, age), key))
                })
                .min_by_key(|&(rank, _)| rank)
                .map(|(_, key)| key);

            let Some(key) = victim else {
                on_drop(value);
                return false;
            };
            if let Some(evicted) = self.remove_entry(key) {
                on_drop(evicted);
            }
        }

        let tick = self.next_tick();
        self.entries.insert(tile, (value, tick));
        self.index_insert(tile);
        self.bytes = self.bytes.saturating_add(tile_cost);
        true
    }

    fn clear(&mut self, mut on_drop: impl FnMut(V)) {
        for (_, (val, _)) in self.entries.drain() {
            on_drop(val);
        }
        self.by_page.clear();
        self.bytes = 0;
    }
}

impl<V: Clone> TileCache<V> {
    fn get(&mut self, tile: Tile) -> Option<V> {
        let tick = self.next_tick();
        let (val, age) = self.entries.get_mut(&tile)?;
        *age = tick;
        Some(val.clone())
    }

    /// Return all cached tiles from the single closest prior scale on `page`.
    fn previous(&self, page: usize, scale: u32) -> Vec<(Tile, V)> {
        let Some(scales) = self.by_page.get(&page) else {
            return Vec::new();
        };
        let Some(old_scale) = scales
            .keys()
            .copied()
            .filter(|&s| s != scale)
            .min_by_key(|&s| s.abs_diff(scale))
        else {
            return Vec::new();
        };
        let Some(tiles) = scales.get(&old_scale) else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(tiles.len());
        for &tile in tiles {
            if let Some((val, _)) = self.entries.get(&tile) {
                out.push((tile, val.clone()));
            }
        }
        out
    }
}

enum InFlight {
    None,
    VisibleRaster(Vec<Tile>),
    BackgroundRaster(Vec<Tile>),
    Search,
    Other,
}

pub(super) struct Renderer {
    tx: Sender<Job>,
    pub pending: bool,
    pub loading: bool,
    cache: TileCache<Arc<RenderImage>>,
    failed: HashSet<Tile>,
    wanted_all: HashSet<Tile>,
    wanted_visible: HashSet<Tile>,
    clear_gen: Arc<AtomicU64>,
    work_cancel: Arc<AtomicU64>,
    search_epoch: Arc<AtomicU64>,
    in_flight: InFlight,
    next_id: usize,
}

impl Renderer {
    pub fn start() -> (Self, Receiver<Reply>) {
        // Close and Flush commands must never be dropped, even if a raster is in flight.
        let (tx, rx) = async_channel::unbounded();
        let (results, stream) = async_channel::bounded(1);
        let clear_gen = Arc::new(AtomicU64::new(1));
        let work_cancel = Arc::new(AtomicU64::new(1));
        let search_epoch = Arc::new(AtomicU64::new(0));

        let worker_clear = Arc::clone(&clear_gen);
        let worker_cancel = Arc::clone(&work_cancel);
        let worker_search = Arc::clone(&search_epoch);

        std::thread::spawn(move || {
            let mut docs: HashMap<usize, Pdf> = HashMap::new();
            let mut buffered: Option<Job> = None;

            loop {
                let job = match buffered.take() {
                    Some(j) => j,
                    None => match rx.recv_blocking() {
                        Ok(j) => j,
                        Err(_) => break,
                    },
                };
                match job {
                    Job::Open(id, path, password) => {
                        let result = guarded(|| open(&path, &password))
                            .unwrap_or_else(|| Err(OpenError::Failed("PDF parser failed".into())))
                            .map(|(pdf, opened)| {
                                docs.insert(id, pdf);
                                opened
                            });
                        if results
                            .send_blocking(Reply::Opened(id, path, result))
                            .is_err()
                        {
                            break;
                        }
                    }
                    Job::Flush => continue,
                    Job::Close(id) => {
                        docs.remove(&id);
                        continue;
                    }
                    Job::Work {
                        id,
                        clear_gen: job_cg,
                        cancel_token: job_ct,
                        request: first_req,
                    } => {
                        let Some(pdf) = docs.get(&id) else {
                            if results
                                .send_blocking(Reply::Done(id, Output::Stale))
                                .is_err()
                            {
                                break;
                            }
                            continue;
                        };
                        let mut session = pdf.render_session();
                        let mut current = (job_cg, job_ct, first_req);
                        loop {
                            let (cg, ct, req) = current;
                            let already_stale = cg != worker_clear.load(Ordering::Acquire)
                                || ct != worker_cancel.load(Ordering::Acquire);
                            let (output, panicked) = if already_stale {
                                (Output::Stale, false)
                            } else {
                                match guarded(|| {
                                    work_with_session(
                                        pdf,
                                        &mut session,
                                        cg,
                                        req,
                                        || {
                                            worker_clear.load(Ordering::Acquire) != cg
                                                || worker_cancel.load(Ordering::Acquire) != ct
                                        },
                                        |epoch| worker_search.load(Ordering::Acquire) != epoch,
                                    )
                                }) {
                                    Some(out) => (out, false),
                                    None => (Output::Stale, true),
                                }
                            };
                            if results.send_blocking(Reply::Done(id, output)).is_err() {
                                return;
                            }
                            if panicked {
                                // Drop session immediately on caught panic.
                                break;
                            }
                            match rx.recv_blocking() {
                                Ok(Job::Work {
                                    id: next_id,
                                    clear_gen: next_cg,
                                    cancel_token: next_ct,
                                    request: next_req,
                                }) if next_id == id => {
                                    current = (next_cg, next_ct, next_req);
                                }
                                Ok(other) => {
                                    buffered = Some(other);
                                    break;
                                }
                                Err(_) => return,
                            }
                        }
                    }
                }
            }
        });

        (
            Self {
                tx,
                pending: false,
                loading: false,
                cache: TileCache::new(LIMIT),
                failed: HashSet::new(),
                wanted_all: HashSet::new(),
                wanted_visible: HashSet::new(),
                clear_gen,
                work_cancel,
                search_epoch,
                in_flight: InFlight::None,
                next_id: 1,
            },
            stream,
        )
    }

    pub fn generation(&self) -> u64 {
        self.clear_gen.load(Ordering::Acquire)
    }

    pub fn set_search_epoch(&self, epoch: u64) {
        self.search_epoch.store(epoch, Ordering::Release);
        if matches!(self.in_flight, InFlight::Search) {
            self.work_cancel.fetch_add(1, Ordering::Release);
        }
    }

    pub fn open(&mut self, path: PathBuf, password: String) {
        if !self.loading {
            self.loading = self
                .tx
                .try_send(Job::Open(self.next_id, path, password))
                .is_ok();
            self.next_id += 1;
        }
    }

    pub fn close(&self, id: usize) {
        let _ = self.tx.try_send(Job::Close(id));
    }

    pub fn request(&mut self, id: usize, request: Request) {
        self.request_with_priority(id, request, false);
    }

    pub fn request_with_priority(&mut self, id: usize, request: Request, visible_raster: bool) {
        if !self.loading && !self.pending {
            let clear_gen = self.clear_gen.load(Ordering::Acquire);
            let cancel_token = self.work_cancel.load(Ordering::Acquire);
            let tracked = match &request {
                Request::Raster(t, _) => {
                    if visible_raster {
                        InFlight::VisibleRaster(vec![*t])
                    } else {
                        InFlight::BackgroundRaster(vec![*t])
                    }
                }
                Request::RasterBatch(tiles, _) => {
                    if visible_raster {
                        InFlight::VisibleRaster(tiles.clone())
                    } else {
                        InFlight::BackgroundRaster(tiles.clone())
                    }
                }
                Request::Search { .. } => InFlight::Search,
                Request::Links(_) | Request::Text(_) => InFlight::Other,
            };
            self.pending = self
                .tx
                .try_send(Job::Work {
                    id,
                    clear_gen,
                    cancel_token,
                    request,
                })
                .is_ok();
            if self.pending {
                self.in_flight = tracked;
            }
        }
    }

    /// Synchronize the renderer's knowledge of the current frame's wanted tiles
    /// (`wanted[..visible]` are strictly visible; the tail holds thumbnails and
    /// off-screen prefetch). Preempts obsolete in-flight background/scroll work.
    pub fn sync_wanted(&mut self, wanted: &[Tile], visible: usize) {
        if !self.pending {
            self.in_flight = InFlight::None;
        }
        let vis_end = visible.min(wanted.len());
        self.wanted_all.clear();
        self.wanted_all.extend(wanted.iter().copied());
        self.wanted_visible.clear();
        self.wanted_visible
            .extend(wanted[..vis_end].iter().copied());

        if !self.pending {
            return;
        }
        let has_missing_visible = wanted[..vis_end]
            .iter()
            .any(|t| !self.cache.contains(t) && !self.failed.contains(t));
        let should_cancel = match &self.in_flight {
            InFlight::None | InFlight::Other => false,
            InFlight::VisibleRaster(tiles) => {
                has_missing_visible && tiles.iter().all(|t| !self.wanted_visible.contains(t))
            }
            InFlight::BackgroundRaster(tiles) => {
                has_missing_visible || tiles.iter().all(|t| !self.wanted_all.contains(t))
            }
            InFlight::Search => {
                has_missing_visible
                    || wanted
                        .iter()
                        .any(|t| !self.cache.contains(t) && !self.failed.contains(t))
            }
        };
        if should_cancel {
            self.work_cancel.fetch_add(1, Ordering::Release);
            self.in_flight = InFlight::None;
        }
    }

    #[allow(dead_code)]
    pub fn missing(&self, tiles: &[Tile]) -> Option<Tile> {
        tiles
            .iter()
            .copied()
            .find(|t| !self.cache.contains(t) && !self.failed.contains(t))
    }

    /// Collect up to `max_tiles` missing tiles sharing the first missing tile's
    /// `(page, scale)` whose union bounding box stays within `max_cluster_pixels`.
    pub fn missing_batch(
        &self,
        tiles: &[Tile],
        max_tiles: usize,
        max_cluster_pixels: usize,
    ) -> Vec<Tile> {
        let Some(first) = tiles
            .iter()
            .copied()
            .find(|t| !self.cache.contains(t) && !self.failed.contains(t))
        else {
            return Vec::new();
        };
        let mut batch = Vec::with_capacity(max_tiles.max(1));
        batch.push(first);
        if max_tiles <= 1 {
            return batch;
        }

        let mut bx0 = first.x;
        let mut by0 = first.y;
        let mut bx1 = first.x.saturating_add(first.w);
        let mut by1 = first.y.saturating_add(first.h);

        for &tile in tiles {
            if batch.len() >= max_tiles {
                break;
            }
            if tile.page != first.page
                || tile.scale != first.scale
                || batch.contains(&tile)
                || self.cache.contains(&tile)
                || self.failed.contains(&tile)
            {
                continue;
            }
            let nx0 = bx0.min(tile.x);
            let ny0 = by0.min(tile.y);
            let nx1 = bx1.max(tile.x.saturating_add(tile.w));
            let ny1 = by1.max(tile.y.saturating_add(tile.h));
            let nbw = nx1.saturating_sub(nx0);
            let nbh = ny1.saturating_sub(ny0);
            let nbbox_px = (nbw as usize).saturating_mul(nbh as usize);
            if nbw <= MAX_BATCH_CLUSTER_DIM
                && nbh <= MAX_BATCH_CLUSTER_DIM
                && nbbox_px <= max_cluster_pixels
            {
                bx0 = nx0;
                by0 = ny0;
                bx1 = nx1;
                by1 = ny1;
                batch.push(tile);
            }
        }
        batch
    }

    // A working set larger than the cache would continuously evict its own
    // first tiles. Deduplicate and keep requests in priority order within the byte budget.
    pub fn bound(tiles: &mut Vec<Tile>) {
        let mut remaining = LIMIT;
        let mut seen = HashSet::with_capacity(tiles.len());
        tiles.retain(|&tile| {
            let tile_cost = cost(tile);
            if tile_cost == 0 || tile_cost > remaining || !seen.insert(tile) {
                return false;
            }
            remaining -= tile_cost;
            true
        });
    }

    pub fn clear(&mut self, window: &mut Window) {
        self.clear_gen.fetch_add(1, Ordering::Release);
        self.work_cancel.fetch_add(1, Ordering::Release);
        self.in_flight = InFlight::None;
        self.cache.clear(|image| {
            let _ = window.drop_image(image);
        });
        self.failed.clear();
        self.wanted_all.clear();
        self.wanted_visible.clear();
        // Ask the worker to release its session-scoped Hayro RenderCache immediately.
        let _ = self.tx.try_send(Job::Flush);
    }

    pub fn fail(&mut self, t: Tile) {
        if self.failed.len() >= MAX_FAILED_TILES {
            let wanted = &self.wanted_all;
            self.failed.retain(|tile| wanted.contains(tile));
            if self.failed.len() >= MAX_FAILED_TILES {
                self.failed.clear();
            }
        }
        self.failed.insert(t);
    }

    pub fn put(&mut self, t: Tile, img: Arc<RenderImage>, window: &mut Window) {
        self.cache
            .insert(t, img, &self.wanted_all, &self.wanted_visible, |evicted| {
                let _ = window.drop_image(evicted);
            });
    }

    pub fn get(&mut self, t: Tile) -> Option<Arc<RenderImage>> {
        self.cache.get(t)
    }

    // A single prior scale underneath the requested tiles avoids blanking the
    // page during zoom. Keep active-scale tiles on top as they arrive.
    pub fn previous(&self, page: usize, scale: u32) -> Vec<(Tile, Arc<RenderImage>)> {
        self.cache.previous(page, scale)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn make_tile(page: usize, scale: u32, x: u32, y: u32, w: u32, h: u32) -> Tile {
        Tile {
            page,
            scale,
            x,
            y,
            w,
            h,
        }
    }

    #[test]
    fn render_quality_defaults_dpr_clamping_and_traits() {
        fn assert_traits<T: Clone + Copy + Default + std::fmt::Debug + PartialEq + Eq>() {}
        assert_traits::<RenderQuality>();

        let def = RenderQuality::default();
        assert_eq!(def.target_dpi, None);
        assert_eq!(def.prefetch, 1);
        assert!((def.dpr(1.0) - 1.0).abs() < 1e-6);
        assert!((def.dpr(2.0) - 2.0).abs() < 1e-6);
        assert!((def.dpr(f32::NAN) - 1.0).abs() < 1e-6);
        assert!((def.dpr(-1.0) - 1.0).abs() < 1e-6);

        let dpi150 = def.with_target_dpi(Some(150));
        assert_eq!(dpi150.target_dpi, Some(150));
        assert!((dpi150.dpr(1.0) - (150.0 / 72.0)).abs() < 1e-5);
        assert!((dpi150.dpr(2.0) - (150.0 / 72.0)).abs() < 1e-5);

        let low = def.with_target_dpi(Some(10));
        assert_eq!(low.target_dpi, Some(MIN_TARGET_DPI));
        assert!((low.dpr(2.0) - 1.0).abs() < 1e-6);

        let high = def.with_target_dpi(Some(9999));
        assert_eq!(high.target_dpi, Some(MAX_TARGET_DPI));
        assert!((high.dpr(1.0) - (f32::from(MAX_TARGET_DPI) / 72.0)).abs() < 1e-5);

        assert_eq!(def.with_target_dpi(Some(0)).target_dpi, None);
        assert_eq!(def.with_prefetch(0).prefetch, 0);
        assert_eq!(def.with_prefetch(3).prefetch, 3);
        assert_eq!(def.with_prefetch(99).prefetch, MAX_PREFETCH_PAGES);
    }

    #[test]
    fn tile_cache_enforces_byte_budget_drops_replaced_and_protects_visible_tiles() {
        // 4 MiB cache -> fits at most 4 tiles of 512x512 (1 MiB each).
        let mut cache = TileCache::<u64>::new(4 * 1024 * 1024);
        let dropped = AtomicUsize::new(0);
        let mut on_drop = |_: u64| {
            dropped.fetch_add(1, Ordering::Relaxed);
        };

        let vis0 = make_tile(0, 1024, 0, 0, 512, 512);
        let vis1 = make_tile(0, 1024, 512, 0, 512, 512);
        let vis2 = make_tile(0, 1024, 0, 512, 512, 512);
        let vis3 = make_tile(0, 1024, 512, 512, 512, 512);
        let pref = make_tile(1, 1024, 0, 0, 512, 512);
        let off = make_tile(9, 1024, 0, 0, 512, 512);

        let wanted_visible: HashSet<_> = [vis0, vis1, vis2, vis3].into_iter().collect();
        let wanted_all: HashSet<_> = [vis0, vis1, vis2, vis3, pref].into_iter().collect();

        // Fill cache with 4 visible tiles.
        for (i, t) in [vis0, vis1, vis2, vis3].into_iter().enumerate() {
            assert!(cache.insert(t, i as u64, &wanted_all, &wanted_visible, &mut on_drop));
        }
        assert_eq!(cache.bytes(), 4 * 1024 * 1024);
        assert_eq!(cache.len(), 4);
        assert_eq!(dropped.load(Ordering::Relaxed), 0);

        // Re-inserting an existing key drops the old value and does NOT double-count bytes.
        assert!(cache.insert(vis0, 99, &wanted_all, &wanted_visible, &mut on_drop));
        assert_eq!(cache.bytes(), 4 * 1024 * 1024);
        assert_eq!(dropped.load(Ordering::Relaxed), 1);
        assert_eq!(cache.get(vis0), Some(99));

        // A prefetch tile MUST NOT evict currently visible tiles (zero cache churn).
        assert!(!cache.insert(pref, 50, &wanted_all, &wanted_visible, &mut on_drop));
        assert_eq!(cache.bytes(), 4 * 1024 * 1024);
        assert_eq!(dropped.load(Ordering::Relaxed), 2);
        for t in [vis0, vis1, vis2, vis3] {
            assert!(cache.contains(&t));
        }

        // Oversized tile (> cache limit) is rejected without wiping existing cache entries.
        let giant = make_tile(2, 1024, 0, 0, 2048, 2048); // 16 MiB > 4 MiB limit
        assert!(!cache.insert(giant, 77, &wanted_all, &wanted_visible, &mut on_drop));
        assert_eq!(cache.len(), 4);
        assert_eq!(cache.bytes(), 4 * 1024 * 1024);
        assert_eq!(dropped.load(Ordering::Relaxed), 3);

        // Once vis3 scrolls off-screen, pref evicts ONLY the off-screen tile (Tier 0),
        // keeping vis0..vis2 untouched.
        let wanted_visible2: HashSet<_> = [vis0, vis1, vis2].into_iter().collect();
        let wanted_all2: HashSet<_> = [vis0, vis1, vis2, pref].into_iter().collect();
        assert!(cache.insert(pref, 51, &wanted_all2, &wanted_visible2, &mut on_drop));
        assert!(!cache.contains(&vis3));
        assert!(cache.contains(&pref));
        assert_eq!(cache.bytes(), 4 * 1024 * 1024);

        // Off-screen non-wanted tile gets evicted before prefetch when a new visible tile arrives.
        let vis_new = make_tile(2, 1024, 0, 0, 512, 512);
        let wanted_visible3: HashSet<_> = [vis0, vis1, vis_new].into_iter().collect();
        let wanted_all3: HashSet<_> = [vis0, vis1, vis_new, pref].into_iter().collect();
        assert!(cache.insert(vis_new, 60, &wanted_all3, &wanted_visible3, &mut on_drop));
        assert!(!cache.contains(&vis2)); // vis2 was off-screen (Tier 0)
        assert!(cache.contains(&pref)); // pref was Tier 1 -> survived!
        assert!(cache.contains(&vis_new));

        // Clear drops every remaining entry and resets bytes to 0.
        let before_clear = dropped.load(Ordering::Relaxed);
        cache.clear(&mut on_drop);
        assert_eq!(cache.bytes(), 0);
        assert_eq!(cache.len(), 0);
        assert!(cache.previous(0, 1024).is_empty());
        assert_eq!(dropped.load(Ordering::Relaxed), before_clear + 4);

        // Unused variable guard
        let _ = off;
    }

    #[test]
    fn tile_cache_previous_lookup_and_zoom_scale_pruning() {
        let mut cache = TileCache::<u64>::new(32 * 1024 * 1024);
        let mut dropped = 0usize;
        let empty = HashSet::new();

        // Simulate 10 zoom steps on page 0.
        for step in 1..=10u32 {
            let scale = step * 512;
            let t = make_tile(0, scale, 0, 0, 256, 256);
            cache.insert(t, u64::from(step), &empty, &empty, |_| dropped += 1);
        }
        // Only the latest scale + MAX_FALLBACK_SCALES_PER_PAGE fallback scales remain.
        assert!(
            cache.len() <= MAX_FALLBACK_SCALES_PER_PAGE + 1,
            "expected stale zoom scales pruned, got {} tiles",
            cache.len()
        );
        assert!(dropped >= 7);

        // `previous` returns the single closest prior scale for page 0.
        let prev = cache.previous(0, 5120);
        assert_eq!(prev.len(), 1);
        assert_eq!(prev[0].0.scale, 4608);
        assert!(cache.previous(1, 5120).is_empty());
    }

    #[test]
    fn failed_open_keeps_active_source_and_serializes_requests() {
        let (mut worker, replies) = Renderer::start();
        worker.open(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf"),
            String::new(),
        );
        assert!(
            matches!(replies.recv_blocking().unwrap(), Reply::Opened(1, _, Ok(doc)) if doc.sizes.len() == 3)
        );
        worker.loading = false;
        worker.open(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"),
            String::new(),
        );
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(_, _, Err(OpenError::Failed(_)))
        ));
        worker.loading = false;
        let tile = make_tile(0, 1024, 0, 0, 256, 256);
        worker.request(1, Request::Raster(tile, Tint::Normal));
        worker.request(1, Request::Raster(tile, Tint::Sepia));
        assert!(
            matches!(replies.recv_blocking().unwrap(), Reply::Done(1, Output::Image(_, t, Tint::Normal, Ok(_))) if t == tile)
        );
        assert!(worker.pending && replies.is_empty());
    }

    #[test]
    fn huge_view_keeps_priority_tiles_within_budget_and_deduplicates() {
        let mut tiles: Vec<_> = (0..500)
            .map(|page| make_tile(page, 1024, 0, 0, 512, 512))
            .collect();
        // Inject duplicates at the front to verify deduplication preserves priority order.
        tiles.insert(1, tiles[0]);
        Renderer::bound(&mut tiles);
        assert_eq!(tiles.len(), 256);
        assert_eq!(tiles[0].page, 0);
        assert_eq!(tiles[1].page, 1);
        assert_eq!(tiles.last().unwrap().page, 255);
    }

    #[test]
    fn missing_batch_coalesces_same_page_within_cluster_and_skips_other_pages() {
        let (worker, _replies) = Renderer::start();
        let wanted = vec![
            make_tile(0, 1024, 0, 0, 512, 512),
            make_tile(0, 1024, 512, 0, 100, 512),
            make_tile(0, 1024, 0, 512, 512, 280),
            make_tile(0, 1024, 512, 512, 100, 280),
            make_tile(1, 1024, 0, 0, 512, 512),
        ];
        let batch = worker.missing_batch(&wanted, 6, 2 * 1024 * 1024);
        assert_eq!(batch.len(), 4);
        assert!(batch.iter().all(|t| t.page == 0));
    }

    #[test]
    fn closed_doc_and_bumped_generation_return_stale_without_panicking() {
        let (mut worker, replies) = Renderer::start();
        worker.open(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf"),
            String::new(),
        );
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(1, _, Ok(_))
        ));
        worker.loading = false;

        // Close doc 1, then send work for doc 1 -> must NOT panic, returns Output::Stale.
        worker.close(1);
        let tile = make_tile(0, 1024, 0, 0, 64, 64);
        worker.request(1, Request::Raster(tile, Tint::Normal));
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Done(1, Output::Stale)
        ));
        worker.pending = false;

        // Open doc 2, bump clear_gen before worker processes work -> returns Stale.
        worker.open(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf"),
            String::new(),
        );
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(2, _, Ok(_))
        ));
        worker.loading = false;

        let old_gen = worker.generation();
        worker.request(2, Request::RasterBatch(vec![tile], Tint::Normal));
        // Simulate a tab switch / shared-doc-id switch bumping clear_gen.
        worker.clear_gen.fetch_add(1, Ordering::Release);
        match replies.recv_blocking().unwrap() {
            Reply::Done(2, Output::Stale) => {}
            Reply::Done(2, Output::Images { clear_gen, .. }) => {
                assert_eq!(clear_gen, old_gen);
                assert_ne!(clear_gen, worker.generation());
            }
            _ => panic!("unexpected reply"),
        }
        worker.pending = false;

        // Shared doc ID stays alive across Flush (e.g. switching between read-only
        // secondary view and primary tab sharing worker doc id 2) and still renders.
        let _ = worker.tx.try_send(Job::Flush);
        worker.request_with_priority(2, Request::RasterBatch(vec![tile], Tint::Normal), true);
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Done(2, Output::Images { items, .. }) if items.len() == 1 && items[0].1.is_ok()
        ));
        worker.pending = false;

        // Editing search epoch cancels an obsolete search request cleanly.
        worker.set_search_epoch(10);
        worker.request(
            2,
            Request::Search {
                epoch: 9,
                start: 0,
                query: "Page".into(),
            },
        );
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Done(2, Output::Stale)
        ));
        worker.pending = false;

        // sync_wanted bumps work_cancel when background work is superseded by missing visible tiles.
        let bg = make_tile(1, 1024, 0, 0, 64, 64);
        let vis = make_tile(0, 1024, 0, 0, 64, 64);
        let token_before = worker.work_cancel.load(Ordering::Acquire);
        worker.request_with_priority(2, Request::RasterBatch(vec![bg], Tint::Normal), false);
        worker.sync_wanted(&[vis, bg], 1);
        assert!(
            worker.work_cancel.load(Ordering::Acquire) > token_before,
            "missing visible tile must preempt in-flight background raster"
        );
        let _ = replies.recv_blocking().unwrap();
    }
}

#[cfg(test)]
mod integration {
    use super::*;
    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("reference")
            .join(name)
    }

    #[test]
    fn search_returns_page_order_and_keeps_epoch() {
        let pdf = Pdf::open(&fixture("navigation.pdf")).unwrap();
        let mut session = pdf.render_session();
        let mut start = 0;
        let mut pages = vec![];
        while start < pdf.sizes().len() {
            let result = work_with_session(
                &pdf,
                &mut session,
                1,
                Request::Search {
                    epoch: 42,
                    start,
                    query: "page".to_owned(),
                },
                || false,
                |_| false,
            );
            let Output::Matches {
                clear_gen,
                epoch,
                next,
                hits,
                skipped,
            } = result
            else {
                panic!()
            };
            assert_eq!(clear_gen, 1);
            assert_eq!(epoch, 42);
            assert_eq!(skipped, 0);
            assert!(next > start);
            start = next;
            for (page, hit) in hits {
                assert!(!hit.rects.is_empty());
                pages.push(page);
            }
        }
        assert_eq!(pages, [0, 1]);
    }

    #[test]
    fn unlock_retry_preserves_the_other_document_and_batched_raster_works() {
        let (mut worker, replies) = Renderer::start();
        worker.open(fixture("ink.pdf"), String::new());
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(1, _, Ok(_))
        ));
        worker.loading = false;
        worker.open(fixture("locked.pdf"), "bad".into());
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(2, _, Err(OpenError::Password))
        ));
        worker.loading = false;
        worker.open(fixture("locked.pdf"), "test123".into());
        assert!(
            matches!(replies.recv_blocking().unwrap(), Reply::Opened(3, _, Ok(doc)) if doc.outline.len() == 2)
        );
        worker.loading = false;
        worker.request(3, Request::Links(0));
        assert!(
            matches!(replies.recv_blocking().unwrap(), Reply::Done(3, Output::Links(_, 0, links)) if links.len() == 1)
        );
        worker.close(3);
        worker.pending = false;

        let batch = vec![
            Tile {
                page: 0,
                scale: 1024,
                x: 0,
                y: 0,
                w: 256,
                h: 256,
            },
            Tile {
                page: 0,
                scale: 1024,
                x: 256,
                y: 0,
                w: 256,
                h: 256,
            },
        ];
        worker.request_with_priority(1, Request::RasterBatch(batch.clone(), Tint::Cream), true);
        match replies.recv_blocking().unwrap() {
            Reply::Done(
                1,
                Output::Images {
                    clear_gen,
                    tint: Tint::Cream,
                    items,
                },
            ) => {
                assert_eq!(clear_gen, worker.generation());
                assert_eq!(items.len(), 2);
                assert_eq!(items[0].0, batch[0]);
                assert_eq!(items[1].0, batch[1]);
                assert!(items[0].1.is_ok() && items[1].1.is_ok());
            }
            _ => panic!("expected batched images reply"),
        }
    }
}
