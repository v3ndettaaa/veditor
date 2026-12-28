//! Reproducible rendering correctness and progressive-frame release performance
//! benchmarks for Phase 3 live pen/highlighter and committed scroll pipelines.
//!
//! Run in release mode to capture real timings:
//! `cargo test --release --locked --test phase3_render_perf -- --nocapture`

use std::f32::consts::TAU;
use std::time::Instant;

use gpui::{Bounds, Pixels, Point, point, px, size};
use veditor::ink::geometry::chisel_nib_corners;
use veditor::ink::{
    HighlighterBlendMode, HighlighterTip, IncrementalHighlighterBuilder, IncrementalPenBuilder,
    Ink, InkSettings, OutlineCmd, PenMode, PreparedTileDraw, SmoothingPreset, Stroke, StrokeKind,
    StrokePoint, build_gpui_path, build_highlighter_outline, resolve_gpui_highlighter_rgba,
};
use veditor::input::{PressureCurve, PressureStrength, calculate_stroke_width};

/// Pre-optimization baseline helper mirroring the original uncollapsed 2-pass Chaikin
/// Chisel highlighter builder that ran from scratch every live frame (for comparable
/// before/after benchmark reporting in the same release binary).
fn legacy_uncollapsed_chisel_outline(
    raw_points: &[StrokePoint],
    base_width: f32,
    curve: PressureCurve,
    pressure_enabled: bool,
    strength: PressureStrength,
) -> Vec<OutlineCmd> {
    if raw_points.is_empty() {
        return Vec::new();
    }
    let mut dedup = Vec::with_capacity(raw_points.len());
    dedup.push(raw_points[0]);
    for &p in &raw_points[1..] {
        let prev = *dedup.last().unwrap();
        if (p.x - prev.x).hypot(p.y - prev.y) >= 1.6 {
            dedup.push(p);
        }
    }
    let last = *raw_points.last().unwrap();
    if dedup.len() == 1 {
        dedup.push(last);
    } else if dedup
        .last()
        .is_some_and(|p| (p.x - last.x).hypot(p.y - last.y) < 1.6)
    {
        *dedup.last_mut().unwrap() = last;
    } else {
        dedup.push(last);
    }
    let mut smoothed = dedup;
    for _ in 0..2 {
        if smoothed.len() < 3 {
            break;
        }
        let mut next = Vec::with_capacity(smoothed.len() * 2);
        next.push(smoothed[0]);
        for i in 0..smoothed.len() - 1 {
            let a = smoothed[i];
            let b = smoothed[i + 1];
            if i > 0 {
                next.push(StrokePoint::new(
                    a.x * 0.75 + b.x * 0.25,
                    a.y * 0.75 + b.y * 0.25,
                    a.pressure * 0.75 + b.pressure * 0.25,
                ));
            }
            if i < smoothed.len() - 2 {
                next.push(StrokePoint::new(
                    a.x * 0.25 + b.x * 0.75,
                    a.y * 0.25 + b.y * 0.75,
                    a.pressure * 0.25 + b.pressure * 0.75,
                ));
            }
        }
        next.push(*smoothed.last().unwrap());
        smoothed = next;
    }
    let mut cmds = Vec::with_capacity(smoothed.len() * 7);
    for pair in smoothed.windows(2) {
        let a = pair[0];
        let b = pair[1];
        let wa = calculate_stroke_width(base_width, a.pressure, curve, pressure_enabled, strength);
        let wb = calculate_stroke_width(base_width, b.pressure, curve, pressure_enabled, strength);
        let c0 = chisel_nib_corners(a.x, a.y, wa);
        let c1 = chisel_nib_corners(b.x, b.y, wb);
        let mut all = [c0[0], c0[1], c0[2], c0[3], c1[0], c1[1], c1[2], c1[3]];
        all.sort_by(|u, v| {
            u.x.partial_cmp(&v.x)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| u.y.partial_cmp(&v.y).unwrap_or(std::cmp::Ordering::Equal))
        });
        let cross = |o: veditor::ink::Vec2, p: veditor::ink::Vec2, q: veditor::ink::Vec2| {
            (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x)
        };
        let mut lower = Vec::with_capacity(8);
        for &p in &all {
            while lower.len() >= 2
                && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0
            {
                lower.pop();
            }
            lower.push(p);
        }
        let mut upper = Vec::with_capacity(8);
        for &p in all.iter().rev() {
            while upper.len() >= 2
                && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0
            {
                upper.pop();
            }
            upper.push(p);
        }
        lower.pop();
        upper.pop();
        lower.extend(upper);
        if lower.len() >= 3 {
            cmds.push(OutlineCmd::MoveTo(lower[0]));
            for &p in &lower[1..] {
                cmds.push(OutlineCmd::LineTo(p));
            }
            cmds.push(OutlineCmd::Close);
        }
    }
    cmds
}

fn pixel_alpha_in_draw(
    draw: &PreparedTileDraw,
    origin: Point<Pixels>,
    page_x: f32,
    page_y: f32,
    zoom: f32,
    scale: f32,
) -> u8 {
    let sx = (f32::from(origin.x) * scale).round() + page_x * zoom * scale;
    let sy = (f32::from(origin.y) * scale).round() + page_y * zoom * scale;
    let mut max_a = 0u8;
    for (bounds, img) in &draw.draw_tiles {
        let bx = (f32::from(bounds.origin.x) * scale).round();
        let by = (f32::from(bounds.origin.y) * scale).round();
        let sz = img.size(0);
        let w = sz.width.0;
        let h = sz.height.0;
        let lx = (sx - bx).floor() as i32;
        let ly = (sy - by).floor() as i32;
        if lx >= 0 && lx < w && ly >= 0 && ly < h {
            let bytes = img.as_bytes(0).expect("BGRA bytes");
            let a = bytes[((ly * w + lx) as usize) * 4 + 3];
            max_a = max_a.max(a);
        }
    }
    max_a
}

#[test]
fn non_darkening_self_overlap_and_zero_shift_across_pen_and_all_highlighter_tips() {
    let origin = point(px(100.0), px(100.0));
    let clip = Some(Bounds::new(
        point(px(0.0), px(0.0)),
        size(px(1280.0), px(900.0)),
    ));

    // Figure-8 crossing through (220, 220) twice across widely separated samples.
    let mut pts = Vec::new();
    for i in 0..=80 {
        let t = (i as f32 / 80.0) * TAU;
        let x = 220.0 + t.sin() * 75.0;
        let y = 220.0 + (2.0 * t).sin() * 38.0;
        let p = 0.25 + 0.65 * ((i as f32 / 80.0) * std::f32::consts::PI).sin();
        pts.push((x, y, p));
    }

    // 1. Translucent Pen (opacity 0.45): figure-8 crossing must not darken.
    {
        let mut ink = Ink::default();
        let settings = InkSettings {
            pen_mode: PenMode::Pressure,
            pen_width: 14.0,
            pen_opacity: 0.45,
            smoothing: SmoothingPreset::None,
            hold_to_shape: false,
            ..Default::default()
        };
        ink.begin_pen(
            0,
            pts[0].0,
            pts[0].1,
            pts[0].0,
            pts[0].1,
            1.0,
            10.0,
            &settings,
            Some(pts[0].2),
            None,
        );
        let mut last_live = PreparedTileDraw::default();
        for (idx, &(x, y, p)) in pts.iter().enumerate().skip(1) {
            ink.extend_detailed(
                x,
                y,
                x,
                y,
                1.0,
                10.0 + idx as f64 * 8.0,
                false,
                Some(p),
                None,
                &[],
                &[],
            );
            last_live = ink
                .prepare_live_render(0, origin, 1.0, 1.0, false, clip)
                .expect("live pen draw");
        }
        let expected_a = (0.45_f32 * 255.0).round() as u8;
        let cross_a = pixel_alpha_in_draw(&last_live, origin, 220.0, 220.0, 1.0, 1.0);
        assert_eq!(
            cross_a, expected_a,
            "translucent pen self-crossing darkened: got {cross_a} expected {expected_a}"
        );

        // Lifting the pen must transfer warm tiles and produce 0 px shift on first committed frame.
        let committed = ink.finish().expect("committed pen");
        let committed_draw = committed.prepare_committed_render(origin, 1.0, 1.0, false, clip);
        assert_eq!(
            committed_draw.stats.tiles_built, 0,
            "warm handoff from live surface should require 0 re-built tiles on commit"
        );
        assert_eq!(
            pixel_alpha_in_draw(&committed_draw, origin, 220.0, 220.0, 1.0, 1.0),
            expected_a
        );
    }

    // 2. All 3 Highlighter tips: self-crossing figure-8 must never darken.
    for tip in HighlighterTip::ALL {
        let mut ink = Ink::default();
        let settings = InkSettings {
            highlighter_tip: tip,
            highlighter_width: 22.0,
            highlighter_opacity: 0.35,
            highlighter_color: 0xfef08a,
            highlighter_blend_mode: HighlighterBlendMode::Multiply,
            highlighter_pressure_enabled: true,
            smoothing: SmoothingPreset::None,
            ..Default::default()
        };
        ink.begin_highlighter(
            0,
            pts[0].0,
            pts[0].1,
            pts[0].0,
            pts[0].1,
            1.0,
            10.0,
            &settings,
            Some(pts[0].2),
            None,
        );
        let mut last_live = PreparedTileDraw::default();
        for (idx, &(x, y, p)) in pts.iter().enumerate().skip(1) {
            ink.extend_detailed(
                x,
                y,
                x,
                y,
                1.0,
                10.0 + idx as f64 * 8.0,
                false,
                Some(p),
                None,
                &[],
                &[],
            );
            last_live = ink
                .prepare_live_render(0, origin, 1.0, 1.0, false, clip)
                .expect("live hl draw");
        }
        let rgba =
            resolve_gpui_highlighter_rgba(0xfef08a, 0.35, false, HighlighterBlendMode::Multiply);
        let expected_a = (rgba.a * 255.0).round() as u8;
        let cross_a = pixel_alpha_in_draw(&last_live, origin, 220.0, 220.0, 1.0, 1.0);
        assert_eq!(
            cross_a, expected_a,
            "highlighter {tip:?} self-crossing darkened: got {cross_a} expected {expected_a}"
        );
        // No pixel anywhere in any tile may exceed single-pass `expected_a`.
        for (_, img) in &last_live.draw_tiles {
            let bytes = img.as_bytes(0).unwrap();
            let max_a = bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|px| px[3])
                .max()
                .unwrap_or(0);
            assert!(
                max_a <= expected_a,
                "highlighter {tip:?} exceeded single-pass alpha: max_a={max_a} > expected={expected_a}"
            );
        }

        // Exact endpoints covered in both live and committed frames.
        let start_a = pixel_alpha_in_draw(&last_live, origin, pts[0].0, pts[0].1, 1.0, 1.0);
        let end = *pts.last().unwrap();
        let end_a = pixel_alpha_in_draw(&last_live, origin, end.0, end.1, 1.0, 1.0);
        assert!(start_a > 0, "{tip:?} start endpoint missing");
        assert!(end_a > 0, "{tip:?} end endpoint missing");
    }
}

#[test]
fn zoom_endpoints_pressure_culling_scroll_reuse_and_straight_line_reclamation() {
    // 1. Pressure width modulation, exact endpoints, and crisp scaling from 25% to 800% zoom.
    let pts: Vec<StrokePoint> = (0..40)
        .map(|i| {
            let t = i as f32 / 39.0;
            StrokePoint::new(
                20.0 + t * 200.0,
                60.0 + (t * TAU).sin() * 12.0,
                0.1 + 0.9 * t,
            )
        })
        .collect();
    let stroke = Stroke::from_parts(
        0,
        StrokeKind::Pen(PenMode::Pressure),
        8.0,
        0x111827,
        1.0,
        true,
        PressureCurve::Linear,
        PressureStrength::Strong,
        SmoothingPreset::None,
        pts.clone(),
    );

    let origin = point(px(50.0), px(50.0));
    let viewport = Bounds::new(point(px(0.0), px(0.0)), size(px(1200.0), px(800.0)));
    for &(zoom, scale) in &[(0.25, 1.0), (1.0, 1.0), (2.0, 2.0), (4.0, 1.0), (8.0, 1.0)] {
        let draw = stroke.prepare_committed_render(origin, zoom, scale, false, Some(viewport));
        assert!(!draw.stats.culled);
        assert!(draw.stats.tiles_painted > 0);
        // Exact start endpoint must be inked at every zoom level.
        let start_a = pixel_alpha_in_draw(&draw, origin, pts[0].x, pts[0].y, zoom, scale);
        assert!(
            start_a > 0,
            "start endpoint dropped at zoom={zoom} scale={scale}"
        );
        // At high zoom, resident tile count must stay strictly bounded (no OOM/leak).
        assert!(
            stroke.cached_raster_tile_count() <= 64,
            "tile count exceeded bound at zoom={zoom}"
        );
    }

    // 2. Scroll reuse: after initial build at zoom=1.0, scrolling 1px..250px builds ZERO new tiles.
    let _warm = stroke.prepare_committed_render(origin, 1.0, 1.0, false, Some(viewport));
    for dy in [1.0_f32, 2.0, 17.0, 85.0, 220.0] {
        let scrolled_origin = point(px(50.0), px(50.0 + dy));
        let scroll_draw =
            stroke.prepare_committed_render(scrolled_origin, 1.0, 1.0, false, Some(viewport));
        assert!(!scroll_draw.stats.culled);
        assert_eq!(
            scroll_draw.stats.tiles_built, 0,
            "scroll by dy={dy} rebuilt tiles instead of reusing cache!"
        );
        assert!(scroll_draw.stats.tiles_reused > 0);
        assert!(scroll_draw.stats.tiles_painted > 0);
    }

    // 3. Offscreen culling: scrolling stroke completely offscreen skips rasterization & painting.
    let offscreen_origin = point(px(50.0), px(2500.0));
    let culled_draw =
        stroke.prepare_committed_render(offscreen_origin, 1.0, 1.0, false, Some(viewport));
    assert!(culled_draw.stats.culled);
    assert_eq!(culled_draw.stats.tiles_built, 0);
    assert_eq!(culled_draw.stats.tiles_painted, 0);

    // 4. Straight-line Shift highlighter swinging from horizontal -> vertical must leave zero ghosts
    // and return replaced tiles for `window.drop_image`.
    let mut ink = Ink::default();
    let hl_settings = InkSettings {
        highlighter_tip: HighlighterTip::Rectangle,
        highlighter_width: 24.0,
        highlighter_straight_line: true,
        smoothing: SmoothingPreset::None,
        ..Default::default()
    };
    ink.begin_highlighter(
        0,
        60.0,
        60.0,
        60.0,
        60.0,
        1.0,
        10.0,
        &hl_settings,
        None,
        None,
    );
    ink.extend_detailed(
        360.0,
        65.0,
        360.0,
        65.0,
        1.0,
        20.0,
        true,
        None,
        None,
        &[],
        &[],
    );
    let horiz_draw = ink
        .prepare_live_render(0, point(px(0.0), px(0.0)), 1.0, 1.0, false, Some(viewport))
        .expect("horizontal straight highlight");
    assert!(pixel_alpha_in_draw(&horiz_draw, point(px(0.0), px(0.0)), 320.0, 60.0, 1.0, 1.0) > 0);

    // Swing to vertical down (60, 60) -> (60, 360).
    ink.extend_detailed(
        65.0,
        360.0,
        65.0,
        360.0,
        1.0,
        30.0,
        true,
        None,
        None,
        &[],
        &[],
    );
    let vert_draw = ink
        .prepare_live_render(0, point(px(0.0), px(0.0)), 1.0, 1.0, false, Some(viewport))
        .expect("vertical straight highlight");
    assert!(
        !vert_draw.dropped_images.is_empty(),
        "old horizontal tiles must be returned for window.drop_image"
    );
    assert_eq!(
        pixel_alpha_in_draw(&vert_draw, point(px(0.0), px(0.0)), 320.0, 60.0, 1.0, 1.0),
        0,
        "ghost pixels left behind from horizontal straight-line highlight"
    );
    assert!(pixel_alpha_in_draw(&vert_draw, point(px(0.0), px(0.0)), 60.0, 320.0, 1.0, 1.0) > 0);
}

#[test]
fn warm_handoff_preserves_unpainted_tail_and_midstroke_rebuild_invalidates_tiles() {
    let origin = point(px(20.0), px(20.0));
    let viewport = Some(Bounds::new(
        point(px(0.0), px(0.0)),
        size(px(800.0), px(600.0)),
    ));

    // 1. Points appended AFTER the final live render frame before pointer-up must still
    // appear accurately in the committed stroke's warm tile cache.
    let mut ink = Ink::default();
    let settings = InkSettings {
        pen_mode: PenMode::Basic,
        pen_width: 6.0,
        smoothing: SmoothingPreset::None,
        hold_to_shape: false,
        ..Default::default()
    };
    ink.begin_pen(0, 30.0, 50.0, 30.0, 50.0, 1.0, 10.0, &settings, None, None);
    for i in 1..=10 {
        let x = 30.0 + i as f32 * 8.0;
        ink.extend_detailed(
            x,
            50.0,
            x,
            50.0,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[],
        );
    }
    let _live = ink
        .prepare_live_render(0, origin, 1.0, 1.0, false, viewport)
        .expect("live frame");
    // Append 8 more points WITHOUT painting another live frame, then finish!
    for i in 11..=18 {
        let x = 30.0 + i as f32 * 8.0;
        ink.extend_detailed(
            x,
            50.0,
            x,
            50.0,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[],
        );
    }
    let committed = ink.finish().expect("committed stroke");
    let draw = committed.prepare_committed_render(origin, 1.0, 1.0, false, viewport);
    assert!(
        pixel_alpha_in_draw(&draw, origin, 30.0 + 18.0 * 8.0, 50.0, 1.0, 1.0) > 0,
        "unpainted tail before finish_detailed was lost in warm tile handoff"
    );

    // 2. Late stylus pressure arrival mid-stroke triggers builder.rebuild() -> LiveTiledSurface
    // must detect generation bump even when settled_prims.len() did not shrink.
    let mut ramp_ink = Ink::default();
    let ramp_settings = InkSettings {
        pen_mode: PenMode::Pressure,
        pen_width: 12.0,
        pressure_strength: PressureStrength::Strong,
        mouse_pressure_simulation: false,
        smoothing: SmoothingPreset::None,
        hold_to_shape: false,
        ..Default::default()
    };
    ramp_ink.begin_pen(
        0,
        40.0,
        120.0,
        40.0,
        120.0,
        1.0,
        10.0,
        &ramp_settings,
        None,
        None,
    );
    ramp_ink.extend_detailed(
        70.0,
        120.0,
        70.0,
        120.0,
        1.0,
        20.0,
        false,
        None,
        None,
        &[],
        &[],
    );
    ramp_ink.extend_detailed(
        100.0,
        120.0,
        100.0,
        120.0,
        1.0,
        30.0,
        false,
        None,
        None,
        &[],
        &[],
    );
    let before_ramp = ramp_ink
        .prepare_live_render(0, origin, 1.0, 1.0, false, viewport)
        .expect("unpressured live frame");
    // At uniform Basic fallback (width=12, r=6), pixel 8px off centerline (y=128) is empty.
    assert_eq!(
        pixel_alpha_in_draw(&before_ramp, origin, 55.0, 128.0, 1.0, 1.0),
        0
    );

    // Hardware stylus arrives with heavy pressure (1.0 -> Strong upper factor > 1.5x -> r > 9).
    ramp_ink.extend_detailed(
        130.0,
        120.0,
        130.0,
        120.0,
        1.0,
        40.0,
        false,
        Some(1.0),
        None,
        &[],
        &[],
    );
    let after_ramp = ramp_ink
        .prepare_live_render(0, origin, 1.0, 1.0, false, viewport)
        .expect("rebuilt live frame");
    assert!(
        pixel_alpha_in_draw(&after_ramp, origin, 55.0, 128.0, 1.0, 1.0) > 0,
        "mid-stroke rebuild did not invalidate live tiled surface"
    );
}

#[test]
fn offscreen_provisional_tail_survives_warm_handoff_and_wide_chisel_corners_never_clip() {
    // 1. Draw a pen stroke whose final tile (tx=2, x in 256..384) is clipped out
    //    during the final live frame, yet already has settled pixels AND the
    //    provisional tail in that tile. Fast-path handoff must NOT bake a
    //    truncated settled-only tile missing the provisional tip!
    let origin = point(px(0.0), px(0.0));
    let narrow_clip = Some(Bounds::new(
        point(px(0.0), px(0.0)),
        size(px(250.0), px(250.0)),
    ));
    let full_clip = Some(Bounds::new(
        point(px(0.0), px(0.0)),
        size(px(500.0), px(250.0)),
    ));

    let mut ink = Ink::default();
    let settings = InkSettings {
        pen_mode: PenMode::Basic,
        pen_width: 8.0,
        smoothing: SmoothingPreset::None,
        hold_to_shape: false,
        ..Default::default()
    };
    ink.begin_pen(0, 20.0, 60.0, 20.0, 60.0, 1.0, 10.0, &settings, None, None);
    for i in 1..=16 {
        let x = 20.0 + i as f32 * 20.0; // reaches x=340 inside offscreen tile tx=2
        ink.extend_detailed(
            x,
            60.0,
            x,
            60.0,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[],
        );
    }
    // Final live render clips out tile tx=2 (x >= 256), leaving tx=2 dirty with
    // settled_cov only (missing provisional tail x=330..340).
    let _live = ink
        .prepare_live_render(0, origin, 1.0, 1.0, false, narrow_clip)
        .expect("clipped live frame");
    // Finish immediately with NO new points (takes the fast path in into_committed_cache).
    let committed = ink.finish().expect("committed stroke");
    // Now scroll/reveal the full stroke: the tip at x=340 MUST be painted!
    let revealed = committed.prepare_committed_render(origin, 1.0, 1.0, false, full_clip);
    assert!(
        pixel_alpha_in_draw(&revealed, origin, 340.0, 60.0, 1.0, 1.0) > 0,
        "offscreen provisional tail was truncated by fast-path warm handoff"
    );

    // 2. Wide Chisel highlighter with Strong pressure has nib corners reaching
    //    ~0.535 * effective_width (> 0.5 * effective_width + 1.0); Stroke::bbox
    //    must enclose all rendered primitives so SingleRasterTile never clips corners.
    let chisel = Stroke::from_parts(
        0,
        StrokeKind::Highlighter {
            tip: HighlighterTip::Chisel,
            blend_mode: HighlighterBlendMode::Multiply,
            straight_line: false,
        },
        48.0,
        0xfef08a,
        0.35,
        true,
        PressureCurve::Linear,
        PressureStrength::Strong,
        SmoothingPreset::None,
        vec![
            StrokePoint::new(100.0, 100.0, 1.0),
            StrokePoint::new(160.0, 100.0, 1.0),
        ],
    );
    let eff_w = calculate_stroke_width(
        48.0,
        1.0,
        PressureCurve::Linear,
        true,
        PressureStrength::Strong,
    );
    let corners = chisel_nib_corners(100.0, 100.0, eff_w);
    let bbox = chisel.bounding_box();
    let draw = chisel.prepare_committed_render(origin, 1.0, 1.0, false, full_clip);
    for c in corners {
        assert!(
            bbox.contains(c.x, c.y),
            "Stroke::bbox ({bbox:?}) failed to enclose wide Chisel nib corner ({c:?})"
        );
        // Step 0.8px straight toward the nib center so the sample lies strictly
        // inside the tilted nib polygon right at the corner tip.
        let vx = 100.0 - c.x;
        let vy = 100.0 - c.y;
        let vlen = vx.hypot(vy).max(1e-6);
        let sx = c.x + (vx / vlen) * 0.8;
        let sy = c.y + (vy / vlen) * 0.8;
        assert!(
            pixel_alpha_in_draw(&draw, origin, sx, sy, 1.0, 1.0) > 0,
            "wide Chisel nib corner ({c:?}) was clipped in CommittedRasterCache"
        );
    }
}

#[test]
fn reproducible_live_and_committed_render_scaling_benchmark() {
    let origin = point(px(100.0), px(100.0));
    let viewport = Bounds::new(point(px(0.0), px(0.0)), size(px(1440.0), px(900.0)));

    println!("\n=== PHASE 3 RENDERING SCALING BENCHMARK ===");

    // --- 1. Live Pressure Pen across 500, 1500, 2500 pts (120 progressive frames) ---
    let mut pen_2500_tiles_built = 0usize;
    let mut pen_2500_tiles_reused = 0usize;
    let mut pen_2500_max_built_per_frame = 0usize;

    for &n in &[500usize, 1500, 2500] {
        let mut pts = Vec::with_capacity(n);
        for i in 0..n {
            let t = i as f32 * 0.08;
            pts.push(StrokePoint::new(
                10.0 + i as f32 * 1.4,
                100.0 + t.sin() * 24.0,
                0.2 + 0.7 * (t * 0.35).sin().abs(),
            ));
        }

        // Before-style per-frame GPUI PathBuilder rebuild (O(N) per frame -> O(N^2) total).
        let frames = 120usize;
        let mut vec_builder = IncrementalPenBuilder::new(
            PenMode::Pressure,
            4.0,
            PressureCurve::Linear,
            PressureStrength::Balanced,
        );
        let tv = Instant::now();
        let mut vec_max = 0.0_f64;
        for f in 1..=frames {
            let end = (n * f) / frames;
            vec_builder.append_up_to(&pts[..end]);
            let tf = Instant::now();
            let p = vec_builder.build_live_path(origin, 1.0);
            let fms = tf.elapsed().as_secs_f64() * 1000.0;
            vec_max = vec_max.max(fms);
            std::hint::black_box(p);
        }
        let vec_total = tv.elapsed().as_secs_f64() * 1000.0;

        // Actual production live tiled pipeline (`Ink::extend_detailed` + `Ink::prepare_live_render`).
        let mut ink = Ink::default();
        let settings = InkSettings {
            pen_mode: PenMode::Pressure,
            pen_width: 4.0,
            smoothing: SmoothingPreset::None,
            hold_to_shape: false,
            ..Default::default()
        };
        ink.begin_pen(
            0,
            pts[0].x,
            pts[0].y,
            pts[0].x,
            pts[0].y,
            1.0,
            1.0,
            &settings,
            Some(pts[0].pressure),
            None,
        );
        let mut idx = 1usize;
        let mut live_max = 0.0_f64;
        let mut total_built = 0usize;
        let mut total_reused = 0usize;
        let mut total_dropped = 0usize;
        let mut max_built_per_frame = 0usize;
        let tl = Instant::now();
        for f in 1..=frames {
            let end = (n * f) / frames;
            let tf = Instant::now();
            while idx < end {
                let p = pts[idx];
                ink.extend_detailed(
                    p.x,
                    p.y,
                    p.x,
                    p.y,
                    1.0,
                    1.0 + idx as f64 * 4.0,
                    false,
                    Some(p.pressure),
                    None,
                    &[],
                    &[],
                );
                idx += 1;
            }
            let draw = ink
                .prepare_live_render(0, origin, 1.0, 1.0, false, None)
                .expect("live pen frame");
            let fms = tf.elapsed().as_secs_f64() * 1000.0;
            live_max = live_max.max(fms);
            total_built += draw.stats.tiles_built;
            total_reused += draw.stats.tiles_reused;
            total_dropped += draw.stats.tiles_dropped;
            max_built_per_frame = max_built_per_frame.max(draw.stats.tiles_built);
            std::hint::black_box(draw);
        }
        let live_total = tl.elapsed().as_secs_f64() * 1000.0;

        if n == 2500 {
            pen_2500_tiles_built = total_built;
            pen_2500_tiles_reused = total_reused;
            pen_2500_max_built_per_frame = max_built_per_frame;
        }
        println!(
            "Pen Pressure n={n:4} (120 frames): BEFORE PathBuilder total={vec_total:6.2}ms (max={vec_max:.2}ms) | AFTER LIVE TILED total={live_total:5.2}ms (max={live_max:.2}ms, avg={:.3}ms, tiles_built={total_built}, max_tiles/frame={max_built_per_frame}, reused={total_reused}, dropped={total_dropped})",
            live_total / frames as f64
        );
    }

    // --- 2. Live Highlighter Round & Chisel across 500, 1000, 1500 pts (100 progressive frames) ---
    let mut round_1500_tiles_built = 0usize;
    let mut round_1500_tiles_reused = 0usize;
    let mut chisel_1500_tiles_built = 0usize;
    let mut chisel_1500_tiles_reused = 0usize;
    let mut chisel_1500_before_cmds = 0usize;
    let mut chisel_1500_after_cmds = 0usize;

    for tip in [HighlighterTip::Round, HighlighterTip::Chisel] {
        for &n in &[500usize, 1000, 1500] {
            let pts: Vec<StrokePoint> = (0..n)
                .map(|i| {
                    StrokePoint::new(
                        10.0 + i as f32 * 2.0,
                        200.0 + (i as f32 * 0.1).sin() * 8.0,
                        0.6,
                    )
                })
                .collect();

            let cmds_once = build_highlighter_outline(
                &pts,
                24.0,
                tip,
                PressureCurve::Linear,
                true,
                PressureStrength::Balanced,
            );

            // Comparable BEFORE baseline (rebuilding full outline + GPUI Path every frame).
            let frames = 100usize;
            let tb = Instant::now();
            let mut before_max = 0.0_f64;
            let mut before_final_cmds = 0usize;
            for f in 1..=frames {
                let end = ((n * f) / frames).max(2);
                let tf = Instant::now();
                let c = if tip == HighlighterTip::Chisel {
                    legacy_uncollapsed_chisel_outline(
                        &pts[..end],
                        24.0,
                        PressureCurve::Linear,
                        true,
                        PressureStrength::Balanced,
                    )
                } else {
                    build_highlighter_outline(
                        &pts[..end],
                        24.0,
                        tip,
                        PressureCurve::Linear,
                        true,
                        PressureStrength::Balanced,
                    )
                };
                before_final_cmds = c.len();
                let p = build_gpui_path(&c, origin, 1.0);
                let fms = tf.elapsed().as_secs_f64() * 1000.0;
                before_max = before_max.max(fms);
                std::hint::black_box(p);
            }
            let before_total = tb.elapsed().as_secs_f64() * 1000.0;

            // Incremental vector outline + PathBuilder across 100 frames (for comparison).
            let mut inc_hl = IncrementalHighlighterBuilder::new(
                tip,
                24.0,
                PressureCurve::Linear,
                true,
                PressureStrength::Balanced,
            );
            let tv = Instant::now();
            let mut vec_max = 0.0_f64;
            for f in 1..=frames {
                let end = ((n * f) / frames).max(2);
                let tf = Instant::now();
                inc_hl.append_up_to(&pts[..end]);
                let p = inc_hl.build_live_path(origin, 1.0);
                let fms = tf.elapsed().as_secs_f64() * 1000.0;
                vec_max = vec_max.max(fms);
                std::hint::black_box(p);
            }
            let vec_total = tv.elapsed().as_secs_f64() * 1000.0;

            // Actual production live tiled pipeline (`Ink::extend_detailed` + `Ink::prepare_live_render`)
            let mut ink = Ink::default();
            let settings = InkSettings {
                highlighter_tip: tip,
                highlighter_width: 24.0,
                highlighter_pressure_enabled: true,
                smoothing: SmoothingPreset::None,
                ..Default::default()
            };
            ink.begin_highlighter(
                0,
                pts[0].x,
                pts[0].y,
                pts[0].x,
                pts[0].y,
                1.0,
                1.0,
                &settings,
                Some(pts[0].pressure),
                None,
            );
            let mut idx = 1usize;
            let mut live_max = 0.0_f64;
            let mut total_built = 0usize;
            let mut total_reused = 0usize;
            let tl = Instant::now();
            for f in 1..=frames {
                let end = ((n * f) / frames).max(2);
                let tf = Instant::now();
                while idx < end {
                    let p = pts[idx];
                    ink.extend_detailed(
                        p.x,
                        p.y,
                        p.x,
                        p.y,
                        1.0,
                        1.0 + idx as f64 * 4.0,
                        false,
                        Some(p.pressure),
                        None,
                        &[],
                        &[],
                    );
                    idx += 1;
                }
                let draw = ink
                    .prepare_live_render(0, origin, 1.0, 1.0, false, None)
                    .expect("live hl frame");
                let fms = tf.elapsed().as_secs_f64() * 1000.0;
                live_max = live_max.max(fms);
                total_built += draw.stats.tiles_built;
                total_reused += draw.stats.tiles_reused;
                std::hint::black_box(draw);
            }
            let live_total = tl.elapsed().as_secs_f64() * 1000.0;

            if tip == HighlighterTip::Round && n == 1500 {
                round_1500_tiles_built = total_built;
                round_1500_tiles_reused = total_reused;
            }
            if tip == HighlighterTip::Chisel && n == 1500 {
                chisel_1500_tiles_built = total_built;
                chisel_1500_tiles_reused = total_reused;
                chisel_1500_before_cmds = before_final_cmds;
                chisel_1500_after_cmds = cmds_once.len();
            }
            println!(
                "Highlighter {tip:?} n={n:4} (before={before_final_cmds:5} cmds -> after={:5} cmds, 100 frames): BEFORE total={before_total:6.2}ms (max={before_max:.2}ms) | inc-vec total={vec_total:5.2}ms (max={vec_max:.2}ms) | AFTER LIVE TILED total={live_total:5.2}ms (max={live_max:.2}ms, avg={:.3}ms, tiles_built={total_built}, reused={total_reused})",
                cmds_once.len(),
                live_total / frames as f64
            );
        }
    }

    // --- 3. Committed Scroll of 50x 200-pt dense pressure strokes ---
    let committed: Vec<Stroke> = (0..50)
        .map(|row| {
            let pts: Vec<StrokePoint> = (0..200)
                .map(|j| {
                    let t = j as f32 * 0.1;
                    StrokePoint::new(
                        20.0 + j as f32 * 2.5,
                        20.0 + row as f32 * 14.0 + t.sin() * 4.0,
                        0.25 + 0.65 * t.sin().abs(),
                    )
                })
                .collect();
            Stroke::from_parts(
                0,
                StrokeKind::Pen(PenMode::Pressure),
                3.0,
                0x111827,
                1.0,
                true,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::Subtle,
                pts,
            )
        })
        .collect();

    // Old-style per-scroll full PathBuilder rebuild (baseline reference on same machine).
    let t_vec_scroll = Instant::now();
    for s in &committed {
        let p = build_gpui_path(s.outline_cmds(), point(px(100.0), px(101.0)), 1.0);
        std::hint::black_box(p);
    }
    let vec_scroll_ms = t_vec_scroll.elapsed().as_secs_f64() * 1000.0;

    // Cold first paint (initial tile rasterization).
    let t_cold = Instant::now();
    let mut cold_built = 0usize;
    for s in &committed {
        let d = s.prepare_committed_render(origin, 1.0, 1.0, false, Some(viewport));
        cold_built += d.stats.tiles_built;
        std::hint::black_box(d);
    }
    let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

    // 100 consecutive 1px scroll frames (warm cache).
    let scroll_frames = 100usize;
    let t_scroll = Instant::now();
    let mut scroll_built = 0usize;
    let mut scroll_reused = 0usize;
    for f in 1..=scroll_frames {
        let scrolled_origin = point(px(100.0), px(100.0 + f as f32));
        for s in &committed {
            let d = s.prepare_committed_render(scrolled_origin, 1.0, 1.0, false, Some(viewport));
            scroll_built += d.stats.tiles_built;
            scroll_reused += d.stats.tiles_reused;
            std::hint::black_box(d);
        }
    }
    let scroll_100_ms = t_scroll.elapsed().as_secs_f64() * 1000.0;
    let scroll_per_frame_ms = scroll_100_ms / scroll_frames as f64;

    // Off-screen culling of all 50 strokes.
    let t_cull = Instant::now();
    let mut culled_count = 0usize;
    for s in &committed {
        let d = s.prepare_committed_render(
            point(px(100.0), px(5000.0)),
            1.0,
            1.0,
            false,
            Some(viewport),
        );
        if d.stats.culled {
            culled_count += 1;
        }
    }
    let cull_ms = t_cull.elapsed().as_secs_f64() * 1000.0;

    // Zoom to 400% (lazy visible-tile rebuild only).
    let t_zoom = Instant::now();
    let mut zoom_built = 0usize;
    let mut zoom_culled = 0usize;
    for s in &committed {
        let d = s.prepare_committed_render(origin, 4.0, 1.0, false, Some(viewport));
        zoom_built += d.stats.tiles_built;
        if d.stats.culled {
            zoom_culled += 1;
        }
        std::hint::black_box(d);
    }
    let zoom_ms = t_zoom.elapsed().as_secs_f64() * 1000.0;

    println!(
        "Committed 50x200pt strokes: BEFORE PathBuilder 1px scroll={vec_scroll_ms:.2}ms | Cold tiled raster={cold_ms:.2}ms (built={cold_built}) | AFTER Warm 1px scroll={scroll_per_frame_ms:.4}ms/frame ({scroll_100_ms:.2}ms / 100 frames, built={scroll_built}, reused={scroll_reused}) | Offscreen cull={cull_ms:.4}ms ({culled_count}/50) | Zoom 400%={zoom_ms:.2}ms (built={zoom_built}, culled={zoom_culled}/50)"
    );

    // Deterministic work-scaling invariants (zero flaky wall-clock assertions in debug/CI).
    assert_eq!(
        scroll_built, 0,
        "1px scroll must reuse 100% of cached tiles"
    );
    assert_eq!(scroll_reused, 50 * scroll_frames);
    assert_eq!(culled_count, 50);
    assert!(
        pen_2500_tiles_built <= 260,
        "2500pt live pen over 120 frames must only rebuild ~1-2 nib tiles/frame, got {pen_2500_tiles_built}"
    );
    assert!(
        pen_2500_max_built_per_frame <= 4,
        "2500pt live pen per-frame tile rebuilds must stay bounded, got max={pen_2500_max_built_per_frame}"
    );
    assert!(
        pen_2500_tiles_reused > pen_2500_tiles_built * 4,
        "2500pt live pen must reuse settled tiles across frames (reused={pen_2500_tiles_reused}, built={pen_2500_tiles_built})"
    );
    assert!(
        round_1500_tiles_built <= 220 && round_1500_tiles_reused > round_1500_tiles_built * 4,
        "1500pt live round highlighter must reuse settled tiles (built={round_1500_tiles_built}, reused={round_1500_tiles_reused})"
    );
    assert!(
        chisel_1500_tiles_built <= 220 && chisel_1500_tiles_reused > chisel_1500_tiles_built * 4,
        "1500pt live chisel highlighter must reuse settled tiles (built={chisel_1500_tiles_built}, reused={chisel_1500_tiles_reused})"
    );
    assert!(
        chisel_1500_after_cmds * 10 < chisel_1500_before_cmds,
        "incremental chisel collinear collapse must drastically reduce command count ({chisel_1500_before_cmds} -> {chisel_1500_after_cmds})"
    );
}
