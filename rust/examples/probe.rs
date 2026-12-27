use std::env;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use veditor::pdf::Pdf;
use veditor::viewer::Viewer;

const VIEWPORT_W: f32 = 1062.0;
const VIEWPORT_H: f32 = 802.0;
const DPR: f32 = 1.0;
const SCROLL_PAGES: usize = 20;
const ZOOM_STEPS: [f32; 12] = [0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 2.5, 2.0, 1.5, 1.0, 0.75, 0.5];

#[derive(Default)]
struct RenderStats {
    tiles: usize,
    bytes: u64,
    nonwhite_px: u64,
    checked_px: u64,
}

fn count_nonwhite_bgra(pixels: &[u8]) -> (u64, u64) {
    let mut nonwhite = 0u64;
    let mut total = 0u64;
    for px in pixels.as_chunks::<4>().0.iter() {
        total += 1;
        if px[3] > 0 && (px[0] < 255 || px[1] < 255 || px[2] < 255) {
            nonwhite += 1;
        }
    }
    (nonwhite, total)
}

fn render_visible_tiles(
    pdf: &Pdf,
    viewer: &Viewer,
    check_nonwhite_page: Option<usize>,
) -> Result<RenderStats> {
    let visible = viewer.visible();
    let mut stats = RenderStats::default();

    for tile in viewer.tiles(DPR) {
        if !visible.contains(&tile.page) {
            continue;
        }
        let scale = tile.scale as f32 / 1024.0;
        // A visible page can have off-screen, prefetched tiles at high zoom.
        let (x, y, _, _) = viewer.rect(tile.page);
        let factor = viewer.zoom / scale;
        if x + tile.x as f32 * factor >= VIEWPORT_W
            || y + tile.y as f32 * factor >= VIEWPORT_H
            || x + (tile.x + tile.w) as f32 * factor <= 0.
            || y + (tile.y + tile.h) as f32 * factor <= 0.
        {
            continue;
        }
        let pixels = pdf
            .tile(tile.page, scale, tile.x, tile.y, tile.w, tile.h)
            .with_context(|| {
                format!(
                    "tile failed: page={} scale={:.4} rect=({},{},{},{})",
                    tile.page, scale, tile.x, tile.y, tile.w, tile.h
                )
            })?;

        stats.tiles += 1;
        stats.bytes += pixels.len() as u64;

        if check_nonwhite_page == Some(tile.page) {
            let (nonwhite, total) = count_nonwhite_bgra(&pixels);
            stats.nonwhite_px += nonwhite;
            stats.checked_px += total;
        }
        drop(pixels);
    }

    Ok(stats)
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

fn main() -> Result<()> {
    let Some(path_arg) = env::args_os().nth(1) else {
        bail!("usage: probe <pdf-path>");
    };
    let path = Path::new(&path_arg);

    let t_open = Instant::now();
    let pdf = Pdf::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    let parse_dur = t_open.elapsed();

    let sizes = pdf.sizes().to_vec();
    let page_count = sizes.len();
    if page_count == 0 {
        bail!("PDF has 0 pages: {}", path.display());
    }

    let mut viewer = Viewer::new(sizes, VIEWPORT_W, VIEWPORT_H);
    viewer.jump(0);

    let t_first = Instant::now();
    let first_stats = render_visible_tiles(&pdf, &viewer, Some(0))?;
    let first_dur = t_first.elapsed();
    let empty_white = first_stats.nonwhite_px == 0;

    let pages_to_scroll = page_count.min(SCROLL_PAGES);
    let mut scroll_tiles = 0usize;
    let mut scroll_bytes = 0u64;
    let t_scroll = Instant::now();
    for page in 0..pages_to_scroll {
        viewer.jump(page);
        let stats = render_visible_tiles(&pdf, &viewer, None)?;
        scroll_tiles += stats.tiles;
        scroll_bytes += stats.bytes;
    }
    let scroll_dur = t_scroll.elapsed();

    viewer.jump(0);
    let cx = VIEWPORT_W * 0.5;
    let cy = VIEWPORT_H * 0.5;
    let mut zoom_tiles = 0usize;
    let mut zoom_bytes = 0u64;
    let t_zoom = Instant::now();
    for zoom in ZOOM_STEPS {
        viewer.zoom_at(zoom, cx, cy);
        let stats = render_visible_tiles(&pdf, &viewer, None)?;
        zoom_tiles += stats.tiles;
        zoom_bytes += stats.bytes;
    }
    let zoom_dur = t_zoom.elapsed();

    let total_tiles = first_stats.tiles + scroll_tiles + zoom_tiles;
    let total_bytes = first_stats.bytes + scroll_bytes + zoom_bytes;

    println!(
        "pdf={} pages={} viewport={}x{} dpr={:.1}",
        path.display(),
        page_count,
        VIEWPORT_W as u32,
        VIEWPORT_H as u32,
        DPR
    );
    println!(
        "parse={:.2}ms first_page={:.2}ms parse+first={:.2}ms tiles={} bytes={} ({:.2}MiB) nonwhite_px={}/{} empty_white={}",
        ms(parse_dur),
        ms(first_dur),
        ms(parse_dur + first_dur),
        first_stats.tiles,
        first_stats.bytes,
        mib(first_stats.bytes),
        first_stats.nonwhite_px,
        first_stats.checked_px,
        empty_white
    );
    println!(
        "scroll({}p)={:.2}ms avg={:.2}ms/p tiles={} bytes={} ({:.2}MiB)",
        pages_to_scroll,
        ms(scroll_dur),
        ms(scroll_dur) / pages_to_scroll as f64,
        scroll_tiles,
        scroll_bytes,
        mib(scroll_bytes)
    );
    println!(
        "zoom({}steps,50-300%)={:.2}ms avg={:.2}ms/step tiles={} bytes={} ({:.2}MiB)",
        ZOOM_STEPS.len(),
        ms(zoom_dur),
        ms(zoom_dur) / ZOOM_STEPS.len() as f64,
        zoom_tiles,
        zoom_bytes,
        mib(zoom_bytes)
    );
    println!(
        "total_tiles={} total_bytes={} ({:.2}MiB)",
        total_tiles,
        total_bytes,
        mib(total_bytes)
    );

    Ok(())
}
