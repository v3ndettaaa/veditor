//! Regression, geometry, history-correctness, and large-history performance tests
//! for the Phase 3 eraser engine and sparse per-gesture document deltas.

use std::f32::consts::FRAC_PI_2;
use std::time::Instant;

use veditor::document::{Edit, History, MAX_HISTORY_STEPS};
use veditor::ink::{
    EraserMode, EraserTarget, FittedShape, HighlighterBlendMode, HighlighterTip, OutlineCmd,
    PageRect, PenMode, ShapeStroke, SmoothingPreset, Stroke, StrokeKind, StrokePoint, Vec2,
    evaluate_eraser_batch,
};
use veditor::input::{PressureCurve, PressureStrength};

fn outline_x_bounds(cmds: &[OutlineCmd]) -> (f32, f32) {
    let mut min_x = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    for &cmd in cmds {
        match cmd {
            OutlineCmd::MoveTo(p) | OutlineCmd::LineTo(p) => {
                min_x = min_x.min(p.x);
                max_x = max_x.max(p.x);
            }
            OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                for p in [ctrl_a, ctrl_b, to] {
                    min_x = min_x.min(p.x);
                    max_x = max_x.max(p.x);
                }
            }
            OutlineCmd::Close => {}
        }
    }
    (min_x, max_x)
}

fn make_highlighter(
    tip: HighlighterTip,
    width: f32,
    has_pressure: bool,
    pts: Vec<StrokePoint>,
) -> Stroke {
    Stroke::from_parts(
        0,
        StrokeKind::Highlighter {
            tip,
            blend_mode: HighlighterBlendMode::Multiply,
            straight_line: pts.len() == 2,
        },
        width,
        0xfef08a,
        0.35,
        has_pressure,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::None,
        pts,
    )
}

fn make_pen(
    mode: PenMode,
    page: usize,
    width: f32,
    has_pressure: bool,
    pts: Vec<StrokePoint>,
) -> Stroke {
    Stroke::from_parts(
        page,
        StrokeKind::Pen(mode),
        width,
        0x111827,
        1.0,
        has_pressure,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::None,
        pts,
    )
}

#[test]
fn rectangle_highlighter_perpendicular_pixel_erase_produces_exact_10pt_visual_gap() {
    // Repro: 30pt Rectangle-tip highlighter erased perpendicular with 10pt diameter (r=5pt).
    let rect_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(200.0, 50.0, 0.5),
        ],
    );

    // Single-point hit at centerline.
    let single = evaluate_eraser_batch(
        &[Vec2::new(100.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rect_hl)],
    );
    assert_eq!(single.remove_indices, vec![0]);
    assert_eq!(single.added_strokes.len(), 2);

    let (_, left_vis_max_x) = outline_x_bounds(single.added_strokes[0].outline_cmds());
    let (right_vis_min_x, _) = outline_x_bounds(single.added_strokes[1].outline_cmds());
    let visible_gap = right_vis_min_x - left_vis_max_x;
    assert!(
        (visible_gap - 10.0).abs() < 1e-2,
        "expected ~10pt visible gap on 30pt Rectangle highlighter, got {visible_gap:.3}pt"
    );

    // Perpendicular drag sweep across the ribbon.
    let sweep = evaluate_eraser_batch(
        &[Vec2::new(100.0, 5.0), Vec2::new(100.0, 95.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rect_hl)],
    );
    assert_eq!(sweep.added_strokes.len(), 2);
    let (_, sweep_left_max) = outline_x_bounds(sweep.added_strokes[0].outline_cmds());
    let (sweep_right_min, _) = outline_x_bounds(sweep.added_strokes[1].outline_cmds());
    assert!(
        ((sweep_right_min - sweep_left_max) - 10.0).abs() < 1e-2,
        "perpendicular sweep visible gap was {:.3}pt",
        sweep_right_min - sweep_left_max
    );
}

#[test]
fn rectangle_highlighter_off_center_diagonal_rotated_pressure_and_tap_geometry() {
    // 1. Off-center tests on horizontal 30pt Rectangle highlighter (y in [35, 65]).
    let rect_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(200.0, 50.0, 0.5),
        ],
    );

    // Inside ribbon off-center (y=62, 12pt from centerline, still inside half-width 15pt): hits & cuts 10pt.
    let inside_off = evaluate_eraser_batch(
        &[Vec2::new(100.0, 62.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rect_hl)],
    );
    assert_eq!(inside_off.added_strokes.len(), 2);
    let gap = inside_off.added_strokes[1].points()[0].x
        - inside_off.added_strokes[0].points().last().unwrap().x;
    assert!((gap - 10.0).abs() < 1e-2, "inside off-center gap={gap}");

    // Grazing outside ribbon edge (y=68, 3pt outside edge 65, r=5 -> chord = 2*sqrt(25-9) = 8pt).
    let edge_graze = evaluate_eraser_batch(
        &[Vec2::new(100.0, 68.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rect_hl)],
    );
    assert_eq!(edge_graze.added_strokes.len(), 2);
    let graze_gap = edge_graze.added_strokes[1].points()[0].x
        - edge_graze.added_strokes[0].points().last().unwrap().x;
    assert!((graze_gap - 8.0).abs() < 1e-2, "edge graze gap={graze_gap}");

    // Corner hit (-3, 68 -> dist to (0, 65) = sqrt(18) <= 5) vs corner miss (-4, 69 -> sqrt(32) > 5).
    let corner_hit = evaluate_eraser_batch(
        &[Vec2::new(-3.0, 68.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rect_hl)],
    );
    assert_eq!(corner_hit.remove_indices, vec![0]);
    assert_eq!(corner_hit.added_strokes.len(), 1);
    assert!((corner_hit.added_strokes[0].points()[0].x - 1.0).abs() < 1e-2);

    assert!(
        evaluate_eraser_batch(
            &[Vec2::new(-4.0, 69.0)],
            5.0,
            EraserMode::Stroke,
            &[EraserTarget::Stroke(&rect_hl)]
        )
        .is_empty()
    );

    // Past flat butt-cap end (-10, 50) must MISS in both Stroke and Pixel modes (no phantom round cap).
    for mode in [EraserMode::Stroke, EraserMode::Pixel] {
        assert!(
            evaluate_eraser_batch(
                &[Vec2::new(-10.0, 50.0)],
                5.0,
                mode,
                &[EraserTarget::Stroke(&rect_hl)]
            )
            .is_empty(),
            "flat end phantom hit in {mode:?}"
        );
    }

    // 2. Diagonal 45-degree 30pt Rectangle highlighter.
    let diag_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 0.0, 0.5),
            StrokePoint::new(200.0, 200.0, 0.5),
        ],
    );
    let diag_cut = evaluate_eraser_batch(
        &[Vec2::new(100.0, 100.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&diag_hl)],
    );
    assert_eq!(diag_cut.added_strokes.len(), 2);
    let p_left = diag_cut.added_strokes[0].points().last().unwrap();
    let p_right = diag_cut.added_strokes[1].points().first().unwrap();
    let diag_gap = (p_right.x - p_left.x).hypot(p_right.y - p_left.y);
    assert!((diag_gap - 10.0).abs() < 1e-2, "diag_gap={diag_gap}");

    // 3. Rotated 90-degree Rectangle highlighter (horizontal local -> vertical screen x in [85, 115], y in [-50, 150]).
    let mut rotated_hl = rect_hl.clone();
    rotated_hl.rotation = FRAC_PI_2;
    // Center off-axis in screen X (112, 50) is inside the rotated ribbon -> hits & cuts 10pt.
    let rot_hit = evaluate_eraser_batch(
        &[Vec2::new(112.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&rotated_hl)],
    );
    assert_eq!(rot_hit.added_strokes.len(), 2);
    let rot_gap = rot_hit.added_strokes[1].points()[0].x
        - rot_hit.added_strokes[0].points().last().unwrap().x;
    assert!((rot_gap - 10.0).abs() < 1e-2, "rot_gap={rot_gap}");
    // Past flat rotated end (100, -60) must MISS.
    assert!(
        evaluate_eraser_batch(
            &[Vec2::new(100.0, -60.0)],
            5.0,
            EraserMode::Stroke,
            &[EraserTarget::Stroke(&rotated_hl)]
        )
        .is_empty()
    );

    // 4. Pressure-enabled tapered Rectangle highlighter (trapezoid).
    let tapered_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        true,
        vec![
            StrokePoint::new(0.0, 50.0, 0.1),
            StrokePoint::new(200.0, 50.0, 1.0),
        ],
    );
    let tapered_cut = evaluate_eraser_batch(
        &[Vec2::new(100.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&tapered_hl)],
    );
    assert_eq!(tapered_cut.added_strokes.len(), 2);
    let tap_gap = tapered_cut.added_strokes[1].points()[0].x
        - tapered_cut.added_strokes[0].points().last().unwrap().x;
    assert!((tap_gap - 10.0).abs() < 1e-2, "tapered_gap={tap_gap}");

    // 5. L-shaped Rectangle highlighter bevel join hit in Stroke mode.
    let l_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(100.0, 50.0, 0.5),
            StrokePoint::new(100.0, 150.0, 0.5),
        ],
    );
    // Outer bevel corner at (110, 40) is within 5pt of bevel hypotenuse (100, 35)..(115, 50).
    let bevel_hit = evaluate_eraser_batch(
        &[Vec2::new(110.0, 40.0)],
        5.0,
        EraserMode::Stroke,
        &[EraserTarget::Stroke(&l_hl)],
    );
    assert_eq!(bevel_hit.remove_indices, vec![0]);

    // 6. Single-point Rectangle tap.
    let tap_hl = make_highlighter(
        HighlighterTip::Rectangle,
        30.0,
        false,
        vec![StrokePoint::new(50.0, 50.0, 0.5)],
    );
    // Tap renders AABB [42.5, 57.5] x [35, 65]. Point (61, 50) with r=5 hits; (70, 50) misses.
    assert_eq!(
        evaluate_eraser_batch(
            &[Vec2::new(61.0, 50.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&tap_hl)]
        )
        .remove_indices,
        vec![0]
    );
    assert!(
        evaluate_eraser_batch(
            &[Vec2::new(70.0, 50.0)],
            5.0,
            EraserMode::Stroke,
            &[EraserTarget::Stroke(&tap_hl)]
        )
        .is_empty()
    );
}

#[test]
fn round_chisel_calligraphy_and_pen_tools_preserve_accurate_visual_gaps() {
    // 1. Round-tip 30pt highlighter: centerline gap = 40pt so round caps (r=15pt each) leave ~10pt visual gap!
    let round_hl = make_highlighter(
        HighlighterTip::Round,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(200.0, 50.0, 0.5),
        ],
    );
    let round_eval = evaluate_eraser_batch(
        &[Vec2::new(100.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&round_hl)],
    );
    assert_eq!(round_eval.added_strokes.len(), 2);
    let (_, r_left_vis) = outline_x_bounds(round_eval.added_strokes[0].outline_cmds());
    let (r_right_vis, _) = outline_x_bounds(round_eval.added_strokes[1].outline_cmds());
    assert!(
        ((r_right_vis - r_left_vis) - 10.0).abs() < 0.2,
        "Round highlighter visual gap regressed: {:.2}pt",
        r_right_vis - r_left_vis
    );

    // 2. Chisel-tip 30pt highlighter: horizontal cut must NOT over-gap like a 30pt circle.
    let chisel_hl = make_highlighter(
        HighlighterTip::Chisel,
        30.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(200.0, 50.0, 0.5),
        ],
    );
    let chisel_eval = evaluate_eraser_batch(
        &[Vec2::new(100.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&chisel_hl)],
    );
    assert_eq!(chisel_eval.added_strokes.len(), 2);
    let chisel_center_gap = chisel_eval.added_strokes[1].points()[0].x
        - chisel_eval.added_strokes[0].points().last().unwrap().x;
    // Previously 40pt; true tangent center gap is ~18.9pt (visible horizontal gap ~10.8pt).
    assert!(
        chisel_center_gap > 17.0 && chisel_center_gap < 21.0,
        "unexpected chisel center gap={chisel_center_gap:.2}"
    );

    // 3. Pen Basic & Pen Pressure: exact ~10pt visual gap with 10pt diameter eraser.
    for (mode, has_p) in [(PenMode::Basic, false), (PenMode::Pressure, true)] {
        let pen = make_pen(
            mode,
            0,
            6.0,
            has_p,
            vec![
                StrokePoint::new(0.0, 50.0, 0.5),
                StrokePoint::new(200.0, 50.0, 0.5),
            ],
        );
        let pen_eval = evaluate_eraser_batch(
            &[Vec2::new(100.0, 50.0)],
            5.0,
            EraserMode::Pixel,
            &[EraserTarget::Stroke(&pen)],
        );
        assert_eq!(pen_eval.added_strokes.len(), 2);
        let (_, p_left_vis) = outline_x_bounds(pen_eval.added_strokes[0].outline_cmds());
        let (p_right_vis, _) = outline_x_bounds(pen_eval.added_strokes[1].outline_cmds());
        assert!(
            ((p_right_vis - p_left_vis) - 10.0).abs() < 0.25,
            "{mode:?} visual gap was {:.2}pt",
            p_right_vis - p_left_vis
        );
    }

    // 4. Pen Calligraphy (12pt nib at -35deg): erasing perpendicular cuts cleanly without phantom wide side hits.
    let callig = make_pen(
        PenMode::Calligraphy,
        0,
        12.0,
        false,
        vec![
            StrokePoint::new(0.0, 50.0, 0.5),
            StrokePoint::new(200.0, 50.0, 0.5),
        ],
    );
    let callig_eval = evaluate_eraser_batch(
        &[Vec2::new(100.0, 50.0)],
        5.0,
        EraserMode::Pixel,
        &[EraserTarget::Stroke(&callig)],
    );
    assert_eq!(callig_eval.added_strokes.len(), 2);
}

#[test]
fn history_z_order_cancel_readonly_locked_text_and_dirty_state() {
    let mut h = History::default();
    assert!(!h.is_dirty());

    // Build mixed items across pages 0 and 1 in specific Z-order:
    // 0: page 0 unlocked stroke A (y=30)
    // 1: page 1 stroke on other page (y=30)
    // 2: page 0 locked stroke B (y=60)
    // 3: page 0 Text(id=101) at (20, 90)
    // 4: page 0 Shape rectangle at y=160..200
    // 5: page 0 unlocked stroke C (y=240)
    h.push(Edit::Ink(make_pen(
        PenMode::Basic,
        0,
        3.0,
        false,
        vec![
            StrokePoint::new(10.0, 30.0, 0.5),
            StrokePoint::new(210.0, 30.0, 0.5),
        ],
    )));
    h.push(Edit::Ink(make_pen(
        PenMode::Basic,
        1,
        3.0,
        false,
        vec![
            StrokePoint::new(10.0, 30.0, 0.5),
            StrokePoint::new(210.0, 30.0, 0.5),
        ],
    )));
    let mut locked = make_pen(
        PenMode::Basic,
        0,
        3.0,
        false,
        vec![
            StrokePoint::new(10.0, 60.0, 0.5),
            StrokePoint::new(210.0, 60.0, 0.5),
        ],
    );
    locked.locked = true;
    h.push(Edit::Ink(locked));
    h.push(Edit::Text {
        card: None,
        id: 101,
        page: 0,
        x: 20.0,
        y: 90.0,
        locked: false,
        rotation: 0.0,
    });
    h.push(Edit::Shape(ShapeStroke {
        page: 0,
        shape: FittedShape::Rectangle {
            box_rect: PageRect {
                x: 20.0,
                y: 160.0,
                width: 120.0,
                height: 40.0,
            },
        },
        color: 0xef4444,
        width: 2.0,
        opacity: 1.0,
        style: Default::default(),
        locked: false,
        rotation: 0.0,
    }));
    h.push(Edit::Ink(make_pen(
        PenMode::Basic,
        0,
        3.0,
        false,
        vec![
            StrokePoint::new(10.0, 240.0, 0.5),
            StrokePoint::new(210.0, 240.0, 0.5),
        ],
    )));
    assert!(h.is_dirty());

    // Create a read-only snapshot (exact pattern used in app/tabs.rs::duplicate_read_only).
    let mut ro_snapshot = History::default();
    ro_snapshot.edits = h.edits.clone();

    let page1_ptr = match &h.edits[1] {
        Edit::Ink(s) => s.points().as_ptr(),
        _ => unreachable!(),
    };

    // Start a live erase gesture that hits A (pixel slice), locked B (immune!), Text 101, Shape, and C.
    h.begin_live_erase();
    assert!(h.is_erasing());
    assert!(h.apply_live_erase(
        0,
        &[Vec2::new(80.0, 30.0), Vec2::new(80.0, 250.0)],
        10.0,
        EraserMode::Pixel
    ));
    // Text 101 MUST stay reachable while the erase gesture is still in flight!
    assert!(h.reachable_text_ids().contains(&101));
    // Locked stroke B survived; page 1 stroke untouched and never cloned.
    assert!(
        h.edits
            .iter()
            .any(|e| matches!(e, Edit::Ink(s) if s.locked))
    );
    assert_eq!(
        match &h.edits[0] {
            Edit::Ink(s) => s.points().as_ptr(),
            _ => unreachable!(),
        },
        page1_ptr
    );

    // Cancel rolls back EVERYTHING in exact original Z-order!
    h.cancel_live_erase();
    assert!(!h.is_erasing());
    assert_eq!(h.edits.len(), 6);
    assert_eq!(h.edits[3].text_id(), Some(101));
    assert!(matches!(h.edits[2], Edit::Ink(ref s) if s.locked));
    assert!(matches!(h.edits[4], Edit::Shape(_)));

    // Now perform the gesture again with multiple successive cuts + deletes and COMMIT.
    h.begin_live_erase();
    assert!(h.apply_live_erase(0, &[Vec2::new(70.0, 30.0)], 8.0, EraserMode::Pixel));
    assert!(h.apply_live_erase(0, &[Vec2::new(150.0, 30.0)], 8.0, EraserMode::Pixel));
    assert!(h.apply_live_erase(0, &[Vec2::new(110.0, 30.0)], 8.0, EraserMode::Stroke)); // delete middle slice!
    assert!(h.apply_live_erase(0, &[Vec2::new(60.0, 105.0)], 8.0, EraserMode::Stroke)); // delete Text 101
    assert!(h.apply_live_erase(0, &[Vec2::new(80.0, 160.0)], 8.0, EraserMode::Stroke)); // delete Shape
    assert!(h.commit_live_erase());

    // Text 101 remains reachable via undo stack!
    assert!(h.reachable_text_ids().contains(&101));
    // Read-only snapshot is completely unaffected!
    assert_eq!(ro_snapshot.edits.len(), 6);
    assert_eq!(ro_snapshot.edits[3].text_id(), Some(101));

    // Single atomic Undo restores all 6 items in exact original Z-order.
    h.undo();
    assert_eq!(h.edits.len(), 6);
    assert_eq!(h.edits[0].page(), 0);
    assert_eq!(h.edits[1].page(), 1);
    assert!(matches!(h.edits[2], Edit::Ink(ref s) if s.locked));
    assert_eq!(h.edits[3].text_id(), Some(101));
    assert!(matches!(h.edits[4], Edit::Shape(_)));
    assert_eq!(h.edits[5].page(), 0);

    // Single atomic Redo re-applies all deletions & surviving 2 slices.
    h.redo();
    assert_eq!(h.edits.len(), 5); // page1, locked B, C, plus 2 surviving slices of A.
    assert!(h.reachable_text_ids().contains(&101));

    // Dirty state when deleting the sole edit in a fresh history.
    let mut single = History::default();
    assert!(!single.is_dirty());
    single.push(Edit::Text {
        card: None,
        id: 1,
        page: 0,
        x: 10.0,
        y: 10.0,
        locked: false,
        rotation: 0.0,
    });
    assert!(single.is_dirty());
    single.begin_live_erase();
    assert!(single.apply_live_erase(0, &[Vec2::new(30.0, 20.0)], 8.0, EraserMode::Stroke));
    assert!(single.edits.is_empty());
    // Still dirty while live erase is uncommitted!
    assert!(single.is_dirty());
    single.cancel_live_erase();
    assert_eq!(single.edits.len(), 1);
    assert!(single.is_dirty());

    single.begin_live_erase();
    assert!(single.apply_live_erase(0, &[Vec2::new(30.0, 20.0)], 8.0, EraserMode::Stroke));
    assert!(single.commit_live_erase());
    assert!(!single.is_dirty());
    single.undo();
    assert!(single.is_dirty());
}

#[test]
fn large_history_miss_and_prefix_erase_performance_and_no_unrelated_clones() {
    // 2,500 strokes x 100 points across 25 pages = 250,000 points.
    const TOTAL_STROKES: usize = 2500;
    const PAGES: usize = 25;
    let mut h = History::default();
    for i in 0..TOTAL_STROKES {
        let page = i % PAGES;
        let row = i / PAGES;
        let y = 20.0 + row as f32 * 8.0;
        let pts: Vec<StrokePoint> = (0..100)
            .map(|k| StrokePoint::new(10.0 + k as f32 * 4.0, y, 0.5))
            .collect();
        h.push(Edit::Ink(make_pen(PenMode::Basic, page, 2.5, false, pts)));
    }
    assert_eq!(h.edits.len(), TOTAL_STROKES);

    // Record raw pointers for the last 1,000 strokes (indices 1500..2500, strictly after all 50 erased rows).
    let suffix_start = 1500usize;
    let suffix_ptrs: Vec<*const StrokePoint> = h.edits[suffix_start..]
        .iter()
        .map(|e| match e {
            Edit::Ink(s) => s.points().as_ptr(),
            _ => unreachable!(),
        })
        .collect();

    // 1. 100 consecutive live-erase misses on empty space (previously cloned 250,000 pts x 100 = 25M pts!).
    let t_miss = Instant::now();
    for step in 0..100 {
        h.begin_live_erase();
        let hit = h.apply_live_erase(
            step % PAGES,
            &[Vec2::new(900.0, 900.0)],
            12.0,
            EraserMode::Pixel,
        );
        assert!(!hit);
        assert!(!h.commit_live_erase());
    }
    let miss_ms = t_miss.elapsed().as_secs_f64() * 1000.0;

    // Verify ZERO untouched suffix strokes were cloned.
    for (offset, &expected_ptr) in suffix_ptrs.iter().enumerate() {
        let Edit::Ink(s) = &h.edits[suffix_start + offset] else {
            unreachable!()
        };
        assert_eq!(s.points().as_ptr(), expected_ptr);
    }

    // 2. 50 sequential erases near the start of the document (page 0 rows 0..50 -> indices 0, 25, ..., 1225).
    // Previously each commit duplicated ~1,250..2,500 untouched suffix strokes into undo_stack!
    let t_erase = Instant::now();
    for row in 0..50 {
        let y = 20.0 + row as f32 * 8.0;
        h.begin_live_erase();
        assert!(h.apply_live_erase(0, &[Vec2::new(200.0, y)], 2.0, EraserMode::Stroke));
        assert!(h.commit_live_erase());
    }
    let erase_ms = t_erase.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(h.edits.len(), TOTAL_STROKES - 50);

    // Untouched suffix strokes STILL hold the exact same heap allocations!
    let new_suffix_start = suffix_start - 50;
    for (offset, &expected_ptr) in suffix_ptrs.iter().enumerate() {
        let Edit::Ink(s) = &h.edits[new_suffix_start + offset] else {
            unreachable!()
        };
        assert_eq!(s.points().as_ptr(), expected_ptr);
    }

    // 3. Undo all 50 erases and redo all 50 erases cleanly.
    let t_undo_redo = Instant::now();
    for _ in 0..50 {
        h.undo();
    }
    assert_eq!(h.edits.len(), TOTAL_STROKES);
    for (offset, &expected_ptr) in suffix_ptrs.iter().enumerate() {
        let Edit::Ink(s) = &h.edits[suffix_start + offset] else {
            unreachable!()
        };
        assert_eq!(s.points().as_ptr(), expected_ptr);
    }
    for _ in 0..50 {
        h.redo();
    }
    let undo_redo_ms = t_undo_redo.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(h.edits.len(), TOTAL_STROKES - 50);
    const { assert!(MAX_HISTORY_STEPS >= 50) };

    // Generous debug-mode ceilings that catch any O(N) clone regressions immediately.
    assert!(
        miss_ms < 250.0,
        "100 live-erase misses across 2,500 strokes took {miss_ms:.2}ms"
    );
    assert!(
        erase_ms < 500.0,
        "50 prefix erases across 2,500 strokes took {erase_ms:.2}ms"
    );
    assert!(
        undo_redo_ms < 500.0,
        "50 undo + 50 redo across 2,500 strokes took {undo_redo_ms:.2}ms"
    );

    println!(
        "[phase3-eraser-perf] 2500x100pt history: 100 misses={miss_ms:.2}ms | 50 prefix erases={erase_ms:.2}ms | 50 undo+redo={undo_redo_ms:.2}ms"
    );
}
