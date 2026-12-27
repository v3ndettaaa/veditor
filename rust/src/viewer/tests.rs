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
fn fractional_zoom_does_not_request_a_phantom_tile() {
    let mut v = Viewer::new(vec![(512., 512.)], 1024., 900.);
    v.zoom_at(1.0004, 0., 0.);
    assert_eq!(v.tiles(1.).len(), 1);
}

#[test]
fn empty_and_default_viewer() {
    let mut v = Viewer::default();
    assert_eq!(v.mode(), ViewMode::Continuous);
    assert_eq!(v.current(), 0);
    assert!(v.visible().is_empty());
    assert_eq!(v.rect(0), (0.0, 0.0, 0.0, 0.0));
    assert_eq!(v.hit(10.0, 10.0), None);
    assert!(v.tiles(1.0).is_empty());
    v.scroll(50.0, 100.0);
    v.zoom_at(2.0, 10.0, 10.0);
    v.resize(800.0, 600.0);
    v.jump(5);
    v.jump_to(5, 120.0);
    v.fit();
    v.fit_page();
    v.fit_height();
    for mode in [ViewMode::Single, ViewMode::TwoPage, ViewMode::Continuous] {
        v.set_mode(mode);
        assert_eq!(v.mode(), mode);
        assert_eq!(v.current(), 0);
        assert!(v.visible().is_empty());
        assert_eq!(v.hit(10.0, 10.0), None);
        assert!(v.tiles(1.0).is_empty());
        v.scroll(0.0, 100.0);
        v.jump_to(2, 50.0);
        v.fit();
        v.fit_page();
        v.fit_height();
    }

    let mut e = Viewer::new(vec![], 800.0, 600.0);
    assert_eq!(e.zoom, 1.0);
    assert_eq!(e.current(), 0);
    assert!(e.visible().is_empty());
    assert_eq!(e.hit(0.0, 0.0), None);
    assert!(e.tiles(2.0).is_empty());
    e.scroll(10.0, 20.0);
    e.jump(0);
    e.jump_to(0, 10.0);
}

#[test]
fn start_fit_layout_padding_gap_and_centering() {
    let sizes = vec![(600.0, 800.0), (400.0, 800.0)];
    let v = Viewer::new(sizes, 1000.0, 912.0);
    assert_eq!(v.mode(), ViewMode::Continuous);
    // Available height = 912 - 80 - 32 = 800 => fit_page zoom = 1.0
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
fn fit_width_fit_page_and_fit_height_across_modes() {
    // Portrait page in wide viewport: fit() (width) > fit_height() == fit_page().
    let mut v = Viewer::new(vec![(600.0, 800.0), (500.0, 1000.0)], 1216.0, 912.0);
    // avail_w = 1216 - 16 = 1200, avail_h = 912 - 80 - 32 = 800
    v.fit();
    approx(v.zoom, 2.0, 1e-4);
    let (x0, _, w0, _) = v.rect(0);
    approx(w0, 1200.0, 1e-2);
    approx(x0, 8.0, 1e-2);

    v.fit_page();
    approx(v.zoom, 1.0, 1e-4);
    approx(v.rect(0).1, 80.0, 1e-3);

    v.fit_height();
    approx(v.zoom, 1.0, 1e-4);
    approx(v.rect(0).3, 800.0, 1e-2);

    // Wide landscape page in tall narrow viewport: fit_height() > fit() == fit_page().
    let mut wide = Viewer::new(vec![(1000.0, 400.0)], 516.0, 912.0);
    // avail_w = 500, avail_h = 800
    wide.fit();
    approx(wide.zoom, 0.5, 1e-4);
    wide.fit_page();
    approx(wide.zoom, 0.5, 1e-4);
    wide.fit_height();
    approx(wide.zoom, 2.0, 1e-4);

    // TwoPage mode: fit() fits both facing pages + spread gap (16px).
    let mut two = Viewer::new(
        vec![(600.0, 800.0), (400.0, 1000.0), (500.0, 500.0)],
        1032.0,
        912.0,
    );
    two.set_mode(ViewMode::TwoPage);
    // avail_w = 1032 - 16 = 1016, spread gap = 16 => eff_w = 1000, sum_w = 600 + 400 = 1000 => zoom = 1.0
    two.fit();
    approx(two.zoom, 1.0, 1e-4);
    let (lx, ly, lw, lh) = two.rect(0);
    let (rx, ry, rw, rh) = two.rect(1);
    approx(lw, 600.0, 1e-2);
    approx(rw, 400.0, 1e-2);
    approx(rx - (lx + lw), 16.0, 1e-2);
    approx(ly, ry, 1e-3);
    approx(lh, 800.0, 1e-2);
    approx(rh, 1000.0, 1e-2);

    // fit_height uses the taller page of the facing spread (1000 pt).
    two.fit_height();
    approx(two.zoom, 0.8, 1e-4); // 800 / 1000
    two.fit_page();
    approx(two.zoom, 0.8, 1e-4); // min(1.0, 0.8)

    // Unpaired last page in TwoPage has no spread gap.
    two.jump(2);
    two.fit();
    // avail_w = 1016, base_w = 500 => zoom = 2.032
    approx(two.zoom, 1016.0 / 500.0, 1e-4);

    // Zoom clamping at 5% and 800% for extreme page dimensions.
    let mut tiny = Viewer::new(vec![(10.0, 10.0)], 1000.0, 1000.0);
    tiny.fit();
    approx(tiny.zoom, 8.0, 1e-6);
    tiny.fit_height();
    approx(tiny.zoom, 8.0, 1e-6);

    let mut huge = Viewer::new(vec![(50_000.0, 50_000.0)], 500.0, 500.0);
    huge.fit();
    approx(huge.zoom, 0.05, 1e-6);
    huge.fit_page();
    approx(huge.zoom, 0.05, 1e-6);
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
fn jump_to_and_clone_jump_back() {
    let sizes = vec![(600.0, 800.0); 6];
    let mut v = Viewer::new(sizes, 1000.0, 912.0);
    v.zoom_at(1.5, 500.0, 456.0);
    v.scroll(40.0, 320.0);

    // Save state via Clone for jump-back.
    let saved = v.clone();
    let saved_page = saved.current();
    let saved_rect = saved.rect(saved_page);

    // Jump to 250 pt down from top of page 3: target lands at TOP_PADDING (80).
    v.jump_to(3, 250.0);
    let hit = v.hit(500.0, 80.0).expect("hit jump_to target at top");
    assert_eq!(hit.0, 3);
    approx(hit.2, 250.0, 1e-2);
    assert!(v.visible().contains(&3));

    // Negative and NaN y clamp to page top (0.0).
    v.jump_to(2, -50.0);
    approx(v.rect(2).1, 80.0, 1e-2);
    v.jump_to(2, f32::NAN);
    approx(v.rect(2).1, 80.0, 1e-2);

    // Oversized y on last page clamps to document bottom (as near top as possible).
    v.jump_to(99, 9999.0);
    assert_eq!(v.current(), 5);
    let (_, y5, _, h5) = v.rect(5);
    approx(y5 + h5 + 32.0, 912.0, 1e-1);

    // Jump-back restores exact pre-jump state (even across mode/zoom changes).
    v.set_mode(ViewMode::Single);
    v.zoom_at(4.0, 500.0, 456.0);
    v = saved;
    assert_eq!(v.mode(), ViewMode::Continuous);
    assert_eq!(v.current(), saved_page);
    approx(v.zoom, 1.5, 1e-6);
    let restored_rect = v.rect(saved_page);
    approx(restored_rect.0, saved_rect.0, 1e-4);
    approx(restored_rect.1, saved_rect.1, 1e-4);
}

#[test]
fn single_mode_layout_edge_scroll_and_boundaries() {
    let sizes = vec![(600.0, 800.0), (500.0, 1000.0), (700.0, 600.0)];
    let mut v = Viewer::new(sizes, 1000.0, 912.0);
    v.set_mode(ViewMode::Single);
    assert_eq!(v.mode(), ViewMode::Single);
    assert_eq!(v.current(), 0);
    assert_eq!(v.visible(), vec![0]);
    assert_eq!(v.rect(1), (0.0, 0.0, 0.0, 0.0));

    // Page 0 fits in viewport (80 + 800 + 32 == 912): already at both edges.
    // Scrolling up at page 0 top boundary stays on page 0.
    v.scroll(0.0, -100.0);
    assert_eq!(v.current(), 0);

    // Horizontal-dominant pan does not flip page.
    v.scroll(100.0, 50.0);
    assert_eq!(v.current(), 0);

    // Small downward micro-scrolls accumulate until threshold (40px), then flip once to page 1.
    v.scroll(0.0, 15.0);
    assert_eq!(v.current(), 0);
    v.scroll(0.0, 15.0);
    assert_eq!(v.current(), 0);
    v.scroll(0.0, 15.0);
    assert_eq!(v.current(), 1);
    assert_eq!(v.visible(), vec![1]);
    approx(v.rect(1).1, 80.0, 1e-3); // landed at top of page 1

    // Page 1 is taller than viewport (80 + 1000 + 32 = 1112 > 912, max_y = 200).
    // First large scroll reaches bottom edge and stops cleanly so user can read page 1 bottom.
    v.scroll(0.0, 500.0);
    assert_eq!(v.current(), 1);
    let (_, y1, _, h1) = v.rect(1);
    approx(y1 + h1 + 32.0, 912.0, 1e-2);

    // Next downward scroll from bottom edge flips to page 2 at its top.
    v.scroll(0.0, 42.0);
    assert_eq!(v.current(), 2);
    assert_eq!(v.visible(), vec![2]);
    approx(v.rect(2).1, 80.0, 1e-3);

    // At last page bottom boundary, scrolling down stays on page 2.
    v.scroll(0.0, 200.0);
    assert_eq!(v.current(), 2);

    // Scrolling up from top edge of page 2 flips back to page 1 at its BOTTOM.
    v.scroll(0.0, -42.0);
    assert_eq!(v.current(), 1);
    let (_, y1_back, _, h1_back) = v.rect(1);
    approx(y1_back + h1_back + 32.0, 912.0, 1e-2);

    // Scrolling up inside tall page 1 stops cleanly at top edge first.
    v.scroll(0.0, -500.0);
    assert_eq!(v.current(), 1);
    approx(v.rect(1).1, 80.0, 1e-3);

    // Next upward scroll from top edge flips back to page 0.
    v.scroll(0.0, -42.0);
    assert_eq!(v.current(), 0);

    // jump_to in Single mode at high zoom scrolls inside target page.
    v.zoom_at(2.0, 500.0, 456.0);
    v.jump_to(1, 300.0);
    assert_eq!(v.current(), 1);
    let hit = v.hit(500.0, 80.0).expect("hit target in single mode");
    assert_eq!(hit.0, 1);
    approx(hit.2, 300.0, 1e-2);
}

#[test]
fn two_page_mixed_sizes_hit_visible_and_anchored_zoom() {
    // Mixed sizes with odd page count (5 pages -> 3 rows: (0,1), (2,3), (4)).
    let sizes = vec![
        (300.0, 400.0),  // page 0 (shorter left)
        (600.0, 800.0),  // page 1 (taller right)
        (500.0, 1000.0), // page 2 (taller left)
        (200.0, 300.0),  // page 3 (shorter right)
        (450.0, 500.0),  // page 4 (unpaired last)
    ];
    let mut v = Viewer::new(sizes, 1000.0, 912.0);
    v.set_mode(ViewMode::TwoPage);
    v.zoom_at(1.0, 500.0, 456.0);
    v.jump(0);

    // Row 0 layout: w0 = 300, gap = 16, w1 = 600 => total 916, centered in 1000 => left = 42.
    let (x0, y0, w0, h0) = v.rect(0);
    let (x1, y1, w1, h1) = v.rect(1);
    approx(x0, 42.0, 1e-3);
    approx(y0, 80.0, 1e-3);
    approx(w0, 300.0, 1e-3);
    approx(h0, 400.0, 1e-3);
    approx(x1, 42.0 + 300.0 + 16.0, 1e-3);
    approx(y1, 80.0, 1e-3);
    approx(w1, 600.0, 1e-3);
    approx(h1, 800.0, 1e-3);

    // Hit left page, right page, spread gap, and void below shorter left page.
    let h_left = v.hit(100.0, 200.0).expect("hit page 0");
    assert_eq!(h_left.0, 0);
    approx(h_left.1, 58.0, 1e-2);
    approx(h_left.2, 120.0, 1e-2);

    // Spread gap between 342 and 358 -> None.
    assert_eq!(v.hit(350.0, 200.0), None);

    // Below shorter page 0 (y = 80 + 400 = 480) -> None even though row 0 extends to 880.
    assert_eq!(v.hit(150.0, 600.0), None);

    // Inside taller page 1 at y = 600 -> Some(1).
    let h_right = v.hit(458.0, 600.0).expect("hit page 1");
    assert_eq!(h_right.0, 1);
    approx(h_right.1, 100.0, 1e-2);
    approx(h_right.2, 520.0, 1e-2);

    // Scroll so viewport top is below page 0's bottom (480) but still intersecting page 1 (ends 880).
    v.scroll(0.0, 500.0);
    let vis = v.visible();
    assert!(
        !vis.contains(&0),
        "page 0 should not be visible below its bottom"
    );
    assert!(vis.contains(&1), "page 1 should still be visible");
    assert!(vis.contains(&2), "row 1 should be visible");

    // Anchored zoom on BOTH left and right pages in TwoPage must hold exact page coordinates
    // despite the fixed 16px spread gap.
    v.jump(0);
    v.zoom_at(1.5, 500.0, 456.0);
    // Pick a point on right page (page 1) and zoom in from 1.5x to 4.0x.
    let (rx1, ry1, rw1, rh1) = v.rect(1);
    let cx = (rx1 + rw1 * 0.3).clamp(50.0, 950.0);
    let cy = (ry1 + rh1 * 0.4).clamp(100.0, 800.0);
    let before_right = v.hit(cx, cy).expect("hit right page before zoom");
    assert_eq!(before_right.0, 1);
    v.zoom_at(4.0, cx, cy);
    let after_right = v.hit(cx, cy).expect("hit right page after zoom");
    assert_eq!(after_right.0, 1);
    approx(before_right.1, after_right.1, 1e-2);
    approx(before_right.2, after_right.2, 1e-2);

    // Now test left page (page 2) in row 1.
    v.zoom_at(1.5, 500.0, 456.0);
    v.jump(2);
    let (rx2, ry2, rw2, rh2) = v.rect(2);
    let lx = (rx2 + rw2 * 0.5).clamp(50.0, 950.0);
    let ly = (ry2 + rh2 * 0.25).clamp(100.0, 800.0);
    let before_left = v.hit(lx, ly).expect("hit left page before zoom");
    assert_eq!(before_left.0, 2);
    v.zoom_at(5.0, lx, ly);
    let after_left = v.hit(lx, ly).expect("hit left page after zoom");
    assert_eq!(after_left.0, 2);
    approx(before_left.1, after_left.1, 1e-2);
    approx(before_left.2, after_left.2, 1e-2);

    // Jumping to unpaired last page centers it and reports current() == 4.
    v.zoom_at(1.0, 500.0, 456.0);
    v.jump(4);
    assert_eq!(v.current(), 4);
    let (x4, _, w4, _) = v.rect(4);
    approx(x4, (1000.0 - 450.0) * 0.5, 1e-2);
    approx(w4, 450.0, 1e-2);
}

#[test]
fn mode_switching_preserves_reading_position() {
    let sizes = vec![(600.0, 800.0); 8];
    let mut v = Viewer::new(sizes, 1000.0, 912.0);
    v.zoom_at(2.0, 500.0, 456.0);
    v.jump_to(5, 320.0);

    // Continuous -> Single preserves page 5 and y = 320.
    v.set_mode(ViewMode::Single);
    assert_eq!(v.current(), 5);
    let h_single = v.hit(500.0, 80.0).expect("hit in single after switch");
    assert_eq!(h_single.0, 5);
    approx(h_single.2, 320.0, 1e-1);

    // Single -> TwoPage preserves page 5 (right page of row 2) and y = 320.
    v.set_mode(ViewMode::TwoPage);
    assert_eq!(v.current(), 5);
    let (rx5, ry5, rw5, _) = v.rect(5);
    let probe_x = (rx5 + rw5 * 0.5).clamp(1.0, 999.0);
    let h_two = v.hit(probe_x, 80.0).expect("hit in two-page after switch");
    assert_eq!(h_two.0, 5);
    approx(h_two.2, 320.0, 1e-1);
    approx(ry5 + 320.0 * 2.0, 80.0, 1e-1);

    // TwoPage -> Continuous preserves page 5 and y = 320.
    v.set_mode(ViewMode::Continuous);
    assert_eq!(v.current(), 5);
    let h_cont = v.hit(500.0, 80.0).expect("hit in continuous after switch");
    assert_eq!(h_cont.0, 5);
    approx(h_cont.2, 320.0, 1e-1);
}

#[test]
fn zoom_limits_and_pivot_anchor_xy() {
    let sizes = vec![(600.0, 800.0); 10];
    let mut v = Viewer::new(sizes, 800.0, 600.0);

    // Test zoom clamping (5%-800%).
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

    // Also verify anchored zoom in Single mode.
    v.set_mode(ViewMode::Single);
    v.zoom_at(2.0, 400.0, 300.0);
    v.scroll(60.0, 120.0);
    let before_s = v.hit(320.0, 250.0).expect("hit in single before zoom");
    v.zoom_at(6.0, 320.0, 250.0);
    let after_s = v.hit(320.0, 250.0).expect("hit in single after zoom");
    assert_eq!(before_s.0, after_s.0);
    approx(before_s.1, after_s.1, 1e-2);
    approx(before_s.2, after_s.2, 1e-2);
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
fn tiles_visible_first_cropped_and_bounded_prefetch_all_modes() {
    let sizes = vec![
        (600.0, 800.0),
        (500.0, 700.0),
        (700.0, 900.0),
        (600.0, 800.0),
        (450.0, 650.0),
    ];

    for mode in [ViewMode::Continuous, ViewMode::Single, ViewMode::TwoPage] {
        let mut v = Viewer::new(sizes.clone(), 800.0, 600.0);
        v.set_mode(mode);
        v.zoom_at(1.0, 400.0, 300.0);
        v.jump(1);

        let dpr = 2.0_f32;
        let tiles = v.tiles(dpr);
        assert!(!tiles.is_empty(), "mode {mode:?} produced no tiles");

        let expected_scale = (v.zoom * dpr * 1024.0).round() as u32;
        let eff_scale = f64::from(expected_scale) / 1024.0;
        let vis_pages = v.visible();
        assert!(vis_pages.contains(&1));

        // No duplicate tiles and all tiles properly cropped to their own page bounds.
        let mut seen = HashSet::new();
        for &t in &tiles {
            assert!(seen.insert(t), "duplicate tile {t:?} in {mode:?}");
            assert_eq!(t.scale, expected_scale);
            let (pw, ph) = sizes[t.page];
            let page_px_w = (pw as f64 * eff_scale).ceil() as u32;
            let page_px_h = (ph as f64 * eff_scale).ceil() as u32;
            assert!(t.w > 0 && t.w <= 512);
            assert!(t.h > 0 && t.h <= 512);
            assert!(t.x + t.w <= page_px_w);
            assert!(t.y + t.h <= page_px_h);
        }

        // All visible tiles must appear before any prefetch tiles.
        let is_tile_visible = |t: &Tile| {
            if !vis_pages.contains(&t.page) {
                return false;
            }
            let (rx, ry, _, _) = v.rect(t.page);
            let tx0 = rx + (t.x as f32) / dpr;
            let ty0 = ry + (t.y as f32) / dpr;
            let tx1 = rx + ((t.x + t.w) as f32) / dpr;
            let ty1 = ry + ((t.y + t.h) as f32) / dpr;
            tx1 > 0.0 && tx0 < 800.0 && ty1 > 0.0 && ty0 < 600.0
        };
        let first_prefetch = tiles.iter().position(|t| !is_tile_visible(t));
        if let Some(idx) = first_prefetch {
            assert!(
                idx > 0,
                "expected visible tiles before prefetch in {mode:?}"
            );
            assert!(
                tiles[idx..].iter().all(|t| !is_tile_visible(t)),
                "visible tile appeared after prefetch in {mode:?}"
            );
            assert!(
                tiles.len() - idx <= MAX_PREFETCH_TILES,
                "prefetch tiles exceeded bound in {mode:?}"
            );
        }

        // Prefetch must stay bounded even at max zoom (800%).
        v.zoom_at(8.0, 400.0, 300.0);
        let zoomed_tiles = v.tiles(2.0);
        let vis_w_tiles = ((800.0 * 2.0 / 512.0) as usize) + 2;
        let vis_h_tiles = ((600.0 * 2.0 / 512.0) as usize) + 2;
        assert!(zoomed_tiles.len() <= vis_w_tiles * vis_h_tiles * 2 + MAX_PREFETCH_TILES);
    }
}

#[test]
fn large_document_efficiency_and_accuracy_all_modes() {
    let n = 50_000;
    let sizes = vec![(612.0, 792.0); n];
    let mut v = Viewer::new(sizes, 1024.0, 768.0);

    for mode in [ViewMode::Continuous, ViewMode::TwoPage, ViewMode::Single] {
        v.set_mode(mode);
        v.jump(25_000);
        assert_eq!(v.current(), 25_000);
        let vis = v.visible();
        assert!(vis.contains(&25_000));
        assert!(vis.len() <= 6);

        let (rx, ry, rw, rh) = v.rect(25_000);
        let hit = v
            .hit(rx + rw * 0.5, ry + rh * 0.5)
            .expect("hit mid page in large doc");
        assert_eq!(hit.0, 25_000);
        approx(hit.1, 306.0, 0.5);
        approx(hit.2, 396.0, 0.5);

        let tiles = v.tiles(1.0);
        assert!(!tiles.is_empty());
        assert!(tiles.iter().any(|t| t.page == 25_000));
    }
}

#[test]
fn degenerate_page_sizes_and_non_finite_inputs() {
    let sizes = vec![(0.0, 0.0), (f32::NAN, -10.0), (600.0, 800.0)];
    let mut v = Viewer::new(sizes, 1000.0, 912.0);
    assert_eq!(v.hit(500.0, 80.0), None);
    v.scroll(f32::NAN, f32::INFINITY);
    v.zoom_at(f32::NAN, f32::INFINITY, f32::NEG_INFINITY);

    // At zoom 1.0, page 2 is clamped against the bottom edge as near top as possible.
    v.jump_to(2, 100.0);
    assert_eq!(v.current(), 2);
    let hit_clamped = v.hit(500.0, 80.0).expect("valid page still hits");
    assert_eq!(hit_clamped.0, 2);
    approx(hit_clamped.2, 0.0, 1e-2);

    // At zoom 2.0, there is scroll room so y = 100.0 lands right at TOP_PADDING (80.0).
    v.zoom_at(2.0, 500.0, 456.0);
    v.jump_to(2, 100.0);
    assert_eq!(v.current(), 2);
    let hit = v.hit(500.0, 80.0).expect("valid page hits at y=100");
    assert_eq!(hit.0, 2);
    approx(hit.2, 100.0, 1e-2);

    v.set_mode(ViewMode::TwoPage);
    assert!(v.visible().contains(&2));
    assert!(!v.visible().contains(&0));
    assert!(!v.visible().contains(&1));
}

#[test]
fn single_page_document_and_wide_unpaired_last_page_in_two_page() {
    // 1-page document across all 3 modes.
    let mut one = Viewer::new(vec![(600.0, 800.0)], 1016.0, 912.0);
    for mode in [ViewMode::Continuous, ViewMode::Single, ViewMode::TwoPage] {
        one.set_mode(mode);
        one.fit();
        // avail_w = 1000, no spread gap for 1-page doc => zoom = 1000 / 600.
        approx(one.zoom, 1000.0 / 600.0, 1e-4);
        assert_eq!(one.current(), 0);
        assert_eq!(one.visible(), vec![0]);
        one.scroll(0.0, 5000.0);
        assert_eq!(one.current(), 0);
        one.scroll(0.0, -5000.0);
        assert_eq!(one.current(), 0);
    }

    // 3-page document where unpaired last page (1000pt) is wider than paired row 0 (200+200+16).
    let mut wide_last = Viewer::new(
        vec![(200.0, 400.0), (200.0, 400.0), (1000.0, 400.0)],
        600.0,
        512.0,
    );
    wide_last.set_mode(ViewMode::TwoPage);
    wide_last.zoom_at(1.0, 300.0, 256.0);
    wide_last.jump(0);
    // stage_width = 1000, row 0 width = 416, scroll_x centered -> row 0 centered in viewport.
    let (x0, _, w0, _) = wide_last.rect(0);
    let (x1, _, w1, _) = wide_last.rect(1);
    approx(x1 - (x0 + w0), 16.0, 1e-3);
    approx(w0, 200.0, 1e-3);
    approx(w1, 200.0, 1e-3);
    // Unpaired last page occupies full stage width (no negative document x).
    wide_last.jump(2);
    let (x2, _, w2, _) = wide_last.rect(2);
    approx(w2, 1000.0, 1e-3);
    assert!(x2 <= 0.0 && x2 + w2 >= 600.0);
}

#[test]
fn single_mode_edge_reversal_and_two_page_horizontal_current() {
    // Reversing scroll direction before threshold must reset overscroll without flipping.
    let mut v = Viewer::new(vec![(600.0, 800.0); 3], 1000.0, 912.0);
    v.set_mode(ViewMode::Single);
    v.jump(1);
    v.scroll(0.0, 30.0); // below 40px threshold
    assert_eq!(v.current(), 1);
    v.scroll(0.0, -30.0); // reversal resets positive overscroll, accumulates -30 (below -40)
    assert_eq!(v.current(), 1);
    v.scroll(0.0, -15.0); // reaches -45 <= -40 -> flips to page 0
    assert_eq!(v.current(), 0);

    // In TwoPage mode zoomed in horizontally, panning strictly onto right page reports current() == right.
    let mut two = Viewer::new(vec![(600.0, 800.0); 4], 800.0, 912.0);
    two.set_mode(ViewMode::TwoPage);
    two.zoom_at(2.0, 400.0, 456.0);
    two.jump(0);
    // Pan far left -> only page 0 visible.
    two.scroll(-5000.0, 0.0);
    assert_eq!(
        two.visible()
            .into_iter()
            .filter(|&p| p <= 1)
            .collect::<Vec<_>>(),
        vec![0]
    );
    assert_eq!(two.current(), 0);
    // Pan far right -> only page 1 visible.
    two.scroll(5000.0, 0.0);
    assert_eq!(
        two.visible()
            .into_iter()
            .filter(|&p| p <= 1)
            .collect::<Vec<_>>(),
        vec![1]
    );
    assert_eq!(two.current(), 1);
}

#[test]
fn tiles_with_prefetch_zero_interleaved_distance_and_strict_ceiling() {
    let sizes = vec![(600.0, 800.0); 20];

    for mode in [ViewMode::Continuous, ViewMode::Single, ViewMode::TwoPage] {
        let mut v = Viewer::new(sizes.clone(), 800.0, 760.0);
        v.set_mode(mode);
        v.zoom_at(1.0, 400.0, 380.0);
        v.jump(10);

        let vis_pages: HashSet<_> = v.visible().into_iter().collect();
        assert!(vis_pages.contains(&10));

        // prefetch = 0 emits strictly visible tiles only (zero off-screen pages).
        let zero = v.tiles_with_prefetch(1.0, 0);
        assert!(!zero.is_empty());
        assert!(zero.iter().all(|t| vis_pages.contains(&t.page)));
        for &t in &zero {
            let (rx, ry, _, _) = v.rect(t.page);
            assert!(rx + (t.x + t.w) as f32 > 0.0 && rx + (t.x as f32) < 800.0);
            assert!(ry + (t.y + t.h) as f32 > 0.0 && ry + (t.y as f32) < 760.0);
        }

        // prefetch = 1 matches `.tiles(dpr)` identically.
        assert_eq!(v.tiles_with_prefetch(1.0, 1), v.tiles(1.0));

        // prefetch = 3 reaches further neighbor pages than prefetch = 1, interleaved
        // by distance (+1/-1 before +2/-2), with zero duplicates and visible tiles first.
        let one = v.tiles_with_prefetch(1.0, 1);
        let three = v.tiles_with_prefetch(1.0, 3);
        assert!(three.len() >= one.len());
        assert_eq!(&three[..zero.len()], &zero[..]);

        let mut seen = HashSet::new();
        for &t in &three {
            assert!(seen.insert(t), "duplicate tile {t:?} in {mode:?}");
        }
        let pref_pages: Vec<usize> = three[zero.len()..]
            .iter()
            .map(|t| t.page)
            .filter(|p| !vis_pages.contains(p))
            .collect();
        // Distance-1 forward and backward pages appear before distance-2 pages.
        if mode != ViewMode::TwoPage {
            let max_vis = *vis_pages.iter().max().unwrap();
            let min_vis = *vis_pages.iter().min().unwrap();
            let pos_next1 = pref_pages.iter().position(|&p| p == max_vis + 1);
            let pos_prev1 = pref_pages.iter().position(|&p| p == min_vis - 1);
            let pos_next2 = pref_pages.iter().position(|&p| p == max_vis + 2);
            assert!(pos_next1.is_some() && pos_prev1.is_some() && pos_next2.is_some());
            assert!(pos_next1.unwrap() < pos_prev1.unwrap());
            assert!(pos_prev1.unwrap() < pos_next2.unwrap());
        }

        // Extreme prefetch budget and high zoom stay strictly bounded.
        let huge = v.tiles_with_prefetch(1.0, usize::MAX);
        assert!(huge.len() - zero.len() <= MAX_TOTAL_PREFETCH_TILES);
        v.zoom_at(8.0, 400.0, 380.0);
        let zero_8x = v.tiles_with_prefetch(2.0, 0);
        let huge_8x = v.tiles_with_prefetch(2.0, usize::MAX);
        assert!(huge_8x.len() - zero_8x.len() <= MAX_TOTAL_PREFETCH_TILES);

        // Extreme DPR clamps cleanly without overflow or panic.
        let extreme_dpr = v.tiles_with_prefetch(1e20, 2);
        assert!(
            extreme_dpr
                .iter()
                .all(|t| t.w > 0 && t.h > 0 && t.scale <= MAX_SCALE_FIXED)
        );
    }
}
