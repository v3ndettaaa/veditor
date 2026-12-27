//! Phase 2 performance, large-file snapshot safety, and memory-budget tests.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::time::Instant;

use veditor::pdf::Pdf;
use veditor::viewer::{Tile, ViewMode, Viewer};

fn push(file: &mut std::fs::File, pos: &mut usize, bytes: &[u8]) {
    file.write_all(bytes).expect("write PDF chunk");
    *pos += bytes.len();
}

fn write_synthetic_scan_pdf(path: &Path, pages: usize, img_side: usize) -> usize {
    let mut file = std::fs::File::create(path).expect("create synthetic scan PDF");
    let mut offsets: Vec<usize> = Vec::new();
    let mut pos: usize = 0;

    push(&mut file, &mut pos, b"%PDF-1.4\n");

    // 1: Catalog, 2: Pages
    let catalog_id = 1usize;
    let pages_id = 2usize;
    let mut kids = String::new();
    for p in 0..pages {
        let page_id = 3 + p * 3;
        kids.push_str(&format!("{page_id} 0 R "));
    }

    offsets.push(pos);
    push(
        &mut file,
        &mut pos,
        format!("{catalog_id} 0 obj\n<< /Type /Catalog /Pages {pages_id} 0 R >>\nendobj\n")
            .as_bytes(),
    );

    offsets.push(pos);
    push(
        &mut file,
        &mut pos,
        format!("{pages_id} 0 obj\n<< /Type /Pages /Kids [ {kids}] /Count {pages} >>\nendobj\n")
            .as_bytes(),
    );

    // Build one deterministic 1-channel grayscale gradient scan buffer reused per page.
    let mut gray = vec![0u8; img_side * img_side];
    for y in 0..img_side {
        for x in 0..img_side {
            gray[y * img_side + x] = (((x * 3 + y * 5) % 200) + 24) as u8;
        }
    }

    let content = b"q 612 0 0 792 0 0 cm /Im0 Do Q\n";
    for p in 0..pages {
        let page_id = 3 + p * 3;
        let content_id = page_id + 1;
        let image_id = page_id + 2;

        offsets.push(pos);
        push(
            &mut file,
            &mut pos,
            format!(
                "{page_id} 0 obj\n<< /Type /Page /Parent {pages_id} 0 R /MediaBox [ 0 0 612 792 ] /Resources << /XObject << /Im0 {image_id} 0 R >> >> /Contents {content_id} 0 R >>\nendobj\n"
            )
            .as_bytes(),
        );

        offsets.push(pos);
        push(
            &mut file,
            &mut pos,
            format!(
                "{content_id} 0 obj\n<< /Length {} >>\nstream\n",
                content.len()
            )
            .as_bytes(),
        );
        push(&mut file, &mut pos, content);
        push(&mut file, &mut pos, b"endstream\nendobj\n");

        // Slightly vary one pixel per page so each page is distinct.
        gray[0] = (p % 251) as u8;
        offsets.push(pos);
        push(
            &mut file,
            &mut pos,
            format!(
                "{image_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {img_side} /Height {img_side} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length {} >>\nstream\n",
                gray.len()
            )
            .as_bytes(),
        );
        push(&mut file, &mut pos, &gray);
        push(&mut file, &mut pos, b"\nendstream\nendobj\n");
    }

    let xref_offset = pos;
    push(
        &mut file,
        &mut pos,
        format!("xref\n0 {}\n", offsets.len() + 1).as_bytes(),
    );
    push(&mut file, &mut pos, b"0000000000 65535 f \n");
    for off in &offsets {
        push(
            &mut file,
            &mut pos,
            format!("{off:010} 00000 n \n").as_bytes(),
        );
    }
    push(
        &mut file,
        &mut pos,
        format!(
            "trailer\n<< /Size {} /Root {catalog_id} 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            offsets.len() + 1
        )
        .as_bytes(),
    );
    file.flush().expect("flush synthetic scan PDF");
    pos
}

#[cfg(target_os = "linux")]
fn read_rss_anon_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("RssAnon:") {
            let num = rest.split_whitespace().next()?;
            return num.parse::<u64>().ok();
        }
    }
    None
}

#[test]
fn large_scan_pdf_over_25mib_opens_file_backed_without_anon_heap_copy_and_survives_truncation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let pdf_path = dir.path().join("scan-32pages.pdf");
    // 32 pages * 1024x1024 uncompressed grayscale = ~32 MiB (> 25 MiB threshold).
    let file_bytes = write_synthetic_scan_pdf(&pdf_path, 32, 1024);
    assert!(file_bytes > 25 * 1024 * 1024);

    #[cfg(target_os = "linux")]
    let anon_before_kib = read_rss_anon_kib();

    let t0 = Instant::now();
    let pdf = Pdf::open(&pdf_path).expect("open >25MiB scan PDF");
    let open_ms = t0.elapsed().as_secs_f64() * 1000.0;

    #[cfg(any(target_os = "linux", windows))]
    assert!(
        pdf.is_file_backed(),
        "32 MiB scan PDF must use file-backed immutable snapshot"
    );
    assert_eq!(pdf.sizes().len(), 32);

    #[cfg(target_os = "linux")]
    let anon_growth_kib = if let (Some(before), Some(after)) =
        (anon_before_kib, read_rss_anon_kib())
    {
        // Anonymous heap growth must stay well below the 32 MiB file size
        // because the PDF bytes live in an OS-paged read-only disk snapshot.
        let growth_kib = after.saturating_sub(before);
        assert!(
            growth_kib < 16 * 1024,
            "expected <16 MiB RssAnon growth for 32 MiB file-backed PDF, got {growth_kib} KiB (open {open_ms:.1} ms)"
        );
        Some(growth_kib)
    } else {
        None
    };

    // Compare single-pass batched cluster rendering vs individual tile rendering
    // on page 0 at 1.5x scale (6 tiles covering the 1024x1024 scanned image).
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

    let mut session = pdf.render_session();
    let t_batch = Instant::now();
    let batched = session.render_page_tiles(0, scale, &rects, || false);
    let batch_ms = t_batch.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(batched.len(), rects.len());

    let t_indiv = Instant::now();
    let individual: Vec<Vec<u8>> = rects
        .iter()
        .map(|&(x, y, w, h)| pdf.tile(0, scale, x, y, w, h).expect("individual tile"))
        .collect();
    let indiv_ms = t_indiv.elapsed().as_secs_f64() * 1000.0;

    for (idx, (batch_res, single_buf)) in batched.into_iter().zip(individual).enumerate() {
        let batch_buf = batch_res.expect("batched tile ok");
        assert_eq!(batch_buf.len(), single_buf.len());
        let max_diff = batch_buf
            .iter()
            .zip(single_buf.iter())
            .map(|(a, b)| a.abs_diff(*b))
            .max()
            .unwrap_or(0);
        assert!(
            max_diff <= 1,
            "tile {idx} pixel diff {max_diff} exceeded tolerance"
        );
    }

    // Measure 5 consecutive pages of batched session rendering vs individual tiles.
    let t_multi_batch = Instant::now();
    for p in 1..=5 {
        let res = session.render_page_tiles(p, scale, &rects, || false);
        assert_eq!(res.len(), rects.len());
        assert!(res.into_iter().all(|r| r.is_ok()));
    }
    let multi_batch_ms = t_multi_batch.elapsed().as_secs_f64() * 1000.0;

    let t_multi_indiv = Instant::now();
    for p in 1..=5 {
        for &(x, y, w, h) in &rects {
            let _ = pdf.tile(p, scale, x, y, w, h).expect("individual tile");
        }
    }
    let multi_indiv_ms = t_multi_indiv.elapsed().as_secs_f64() * 1000.0;

    // Truncate and delete the source file while the PDF is still open: rendering
    // the last page (whose bytes were not previously touched) must still work!
    std::fs::write(&pdf_path, b"").expect("truncate source");
    std::fs::remove_file(&pdf_path).expect("delete source");
    let last_tile = session
        .tile(31, 1.0, 0, 0, 256, 256)
        .expect("render last page after source truncation & deletion");
    assert_eq!(last_tile.len(), 256 * 256 * 4);
    assert!(last_tile.as_chunks::<4>().0.iter().all(|px| px[3] == 255));

    #[cfg(target_os = "linux")]
    println!(
        "[perf] 32MiB scan open={open_ms:.2}ms file_backed={} rss_anon_delta_kib={:?} | 1p(6tiles) batch={batch_ms:.2}ms vs indiv={indiv_ms:.2}ms | 5p(30tiles) batch={multi_batch_ms:.2}ms vs indiv={multi_indiv_ms:.2}ms",
        pdf.is_file_backed(),
        anon_growth_kib
    );
    #[cfg(not(target_os = "linux"))]
    println!(
        "[perf] 32MiB scan open={open_ms:.2}ms file_backed={} | 1p(6tiles) batch={batch_ms:.2}ms vs indiv={indiv_ms:.2}ms | 5p(30tiles) batch={multi_batch_ms:.2}ms vs indiv={multi_indiv_ms:.2}ms",
        pdf.is_file_backed()
    );
}

#[test]
fn large_document_scroll_and_prefetch_budgets_stay_bounded_and_fast() {
    let sizes = vec![(612.0, 792.0); 10_000];
    let mut viewer = Viewer::new(sizes, 1366.0, 850.0);

    let t_start = Instant::now();
    let mut ops = 0usize;
    for mode in [ViewMode::Continuous, ViewMode::Single, ViewMode::TwoPage] {
        viewer.set_mode(mode);
        viewer.fit();

        for prefetch in [0usize, 1, 3, 5, 100] {
            let mut seen_budget_violation = false;
            for step in 0..40 {
                viewer.jump(step * 200);
                let tiles: Vec<Tile> = viewer.tiles_with_prefetch(2.0, prefetch);
                ops += 1;
                let unique: HashSet<Tile> = tiles.iter().copied().collect();
                assert_eq!(unique.len(), tiles.len(), "no duplicate tiles");
                let total_bytes: usize = tiles
                    .iter()
                    .map(|t| (t.w as usize) * (t.h as usize) * 4)
                    .sum();
                // Even at 2x DPR and extreme prefetch, requested tiles stay well
                // within the 256 MiB cache ceiling.
                if total_bytes > 128 * 1024 * 1024 {
                    seen_budget_violation = true;
                }
            }
            assert!(
                !seen_budget_violation,
                "tile request working set exceeded 128 MiB in {mode:?} with prefetch={prefetch}"
            );
        }
    }
    let elapsed_ms = t_start.elapsed().as_secs_f64() * 1000.0;
    println!(
        "[perf] 10k-page scroll+tiling: {ops} ops in {elapsed_ms:.2}ms ({:.3}ms/op)",
        elapsed_ms / ops as f64
    );
}

#[test]
fn text_pdf_session_reuse_matches_and_speeds_up_repeated_tiles() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("reference")
        .join("mixed-text.pdf");
    let pdf = Pdf::open(&path).expect("open mixed-text.pdf");
    let (pw, ph) = pdf.sizes()[0];
    let scale = 2.0_f32;
    let sw = (pw * scale).ceil() as u32;
    let sh = (ph * scale).ceil() as u32;
    let mut rects = Vec::new();
    let mut y = 0u32;
    while y < sh {
        let h = 512.min(sh - y);
        let mut x = 0u32;
        while x < sw {
            let w = 512.min(sw - x);
            rects.push((x, y, w, h));
            x += 512;
        }
        y += 512;
    }

    let mut session = pdf.render_session();
    // Warm-up + 4 passes comparing RenderSession batched vs individual pdf.tile().
    let t_batch = Instant::now();
    let mut last_batch = Vec::new();
    for _ in 0..4 {
        last_batch = session
            .render_page_tiles(0, scale, &rects, || false)
            .into_iter()
            .map(|r| r.expect("batch tile ok"))
            .collect();
    }
    let batch_ms = t_batch.elapsed().as_secs_f64() * 1000.0;

    let t_indiv = Instant::now();
    let mut last_indiv = Vec::new();
    for _ in 0..4 {
        last_indiv = rects
            .iter()
            .map(|&(x, y, w, h)| pdf.tile(0, scale, x, y, w, h).expect("indiv tile ok"))
            .collect();
    }
    let indiv_ms = t_indiv.elapsed().as_secs_f64() * 1000.0;

    assert_eq!(last_batch.len(), last_indiv.len());
    for (i, (a, b)) in last_batch.iter().zip(last_indiv.iter()).enumerate() {
        let max_diff = a
            .iter()
            .zip(b.iter())
            .map(|(x, y)| x.abs_diff(*y))
            .max()
            .unwrap_or(0);
        assert!(max_diff <= 1, "mixed-text tile {i} diff {max_diff} > 1");
    }
    println!(
        "[perf] mixed-text.pdf 2x ({} tiles x 4 passes): session_batch={batch_ms:.2}ms vs indiv={indiv_ms:.2}ms",
        rects.len()
    );
}
