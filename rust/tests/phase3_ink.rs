//! Deterministic Phase 3 ink, highlighter, eraser, draw-and-hold shape,
//! palm rejection, coordinate, history, and long-stroke performance tests.

use std::f32::consts::TAU;
use std::time::Instant;

use veditor::app::{Tool, resolve_spacebar_toggle_pan};
use veditor::document::{Edit, History, MAX_HISTORY_STEPS};
use veditor::ink::{
    EraserMode, EraserTarget, FinishedInk, FittedShape, HighlighterBlendMode, HighlighterTip,
    HoldAdjustOptions, IncrementalPenBuilder, Ink, InkSettings, OutlineCmd, PageRect, PenMode,
    ReferenceEdge, ShapeGuideLineKind, ShapeStroke, SmoothingPreset, Stroke, StrokeKind,
    StrokePoint, Vec2, adjust_fitted_shape_with_guides, build_highlighter_outline,
    build_pen_outline, composite_source_over_rgb, contrast_ratio, evaluate_eraser_batch,
    fit_stroke, resolve_gpui_highlighter_rgba, resolve_highlighter_paint,
    resolve_hold_adjust_handle, rgb_to_oklch,
};
use veditor::input::{
    ContactPhase, ContactTracker, PalmRejectionEngine, PointerSource, PressureCurve,
    PressureStrength, StylusSample, VelocityPressureSimulator, calculate_stroke_width,
};
use veditor::pdf::tint::Tint;
use veditor::viewer::Viewer;

fn assert_cw_and_finite(cmds: &[OutlineCmd]) {
    assert!(!cmds.is_empty(), "expected non-empty outline commands");
    let mut poly: Vec<Vec2> = Vec::new();
    let mut closed_subpaths = 0usize;
    for &cmd in cmds {
        match cmd {
            OutlineCmd::MoveTo(p) => {
                assert!(p.x.is_finite() && p.y.is_finite());
                poly.clear();
                poly.push(p);
            }
            OutlineCmd::LineTo(p) => {
                assert!(p.x.is_finite() && p.y.is_finite());
                poly.push(p);
            }
            OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                assert!(
                    ctrl_a.x.is_finite()
                        && ctrl_a.y.is_finite()
                        && ctrl_b.x.is_finite()
                        && ctrl_b.y.is_finite()
                        && to.x.is_finite()
                        && to.y.is_finite()
                );
                let prev = *poly.last().expect("MoveTo before CubicTo");
                let mid = Vec2::new(
                    0.125 * prev.x + 0.375 * ctrl_a.x + 0.375 * ctrl_b.x + 0.125 * to.x,
                    0.125 * prev.y + 0.375 * ctrl_a.y + 0.375 * ctrl_b.y + 0.125 * to.y,
                );
                poly.push(mid);
                poly.push(to);
            }
            OutlineCmd::Close => {
                assert!(poly.len() >= 3);
                let mut area2 = 0.0_f64;
                for i in 0..poly.len() {
                    let a = poly[i];
                    let b = poly[(i + 1) % poly.len()];
                    area2 += f64::from(a.x) * f64::from(b.y) - f64::from(a.y) * f64::from(b.x);
                }
                assert!(
                    area2 > 0.0,
                    "subpath #{closed_subpaths} must be CW positively wound, area2={area2}"
                );
                closed_subpaths += 1;
            }
        }
    }
    assert!(closed_subpaths > 0);
}

#[test]
fn figure_eight_and_hairpin_bitangent_capsules_have_zero_pinholes_and_zero_shift() {
    // Figure-8 self-crossing plus an abrupt 180° hairpin reversal with strong pressure taper.
    let mut pts = Vec::new();
    for i in 0..=48 {
        let t = (i as f32 / 48.0) * TAU;
        let x = 200.0 + t.sin() * 80.0;
        let y = 200.0 + (2.0 * t).sin() * 40.0;
        let p = 0.15 + 0.85 * ((i as f32 / 48.0) * std::f32::consts::PI).sin();
        pts.push(StrokePoint::new(x, y, p));
    }
    // Abrupt 180° hairpin back along exact same line.
    pts.push(StrokePoint::new(260.0, 200.0, 0.9));
    pts.push(StrokePoint::new(230.0, 200.0, 0.5));
    pts.push(StrokePoint::new(200.0, 200.0, 0.2));

    for mode in PenMode::ALL {
        let mut inc =
            IncrementalPenBuilder::new(mode, 6.0, PressureCurve::Soft, PressureStrength::Strong);
        for len in 1..=pts.len() {
            inc.append_up_to(&pts[..len]);
        }
        let live_finalized = inc.finalize();
        let committed = build_pen_outline(
            &pts,
            mode,
            6.0,
            PressureCurve::Soft,
            PressureStrength::Strong,
        );
        assert_eq!(live_finalized, committed);
        assert_cw_and_finite(&committed);
    }
}

#[test]
fn stylus_tilt_late_pressure_ramp_and_mouse_velocity_simulation() {
    // 1. Late stylus pressure arrival after an initial `None` down with mouse sim disabled.
    let mut ink = Ink::default();
    let settings = InkSettings {
        pen_mode: PenMode::Pressure,
        mouse_pressure_simulation: false,
        smoothing: SmoothingPreset::Subtle,
        hold_to_shape: false,
        ..Default::default()
    };
    let _ = ink.begin_pen(0, 10.0, 10.0, 10.0, 10.0, 1.0, 10.0, &settings, None, None);
    let _ = ink.extend_detailed(
        25.0,
        15.0,
        25.0,
        15.0,
        1.0,
        20.0,
        false,
        Some(0.35),
        Some((18.0, -12.0)),
        &[],
        &[],
    );
    let _ = ink.extend_detailed(
        45.0,
        22.0,
        45.0,
        22.0,
        1.0,
        32.0,
        false,
        Some(0.85),
        Some((22.0, -8.0)),
        &[],
        &[],
    );
    let stroke = ink.finish().expect("stylus stroke");
    assert!(stroke.has_pressure());
    assert_eq!(stroke.points()[1].tilt_x, Some(18.0));
    assert_eq!(stroke.points()[1].tilt_y, Some(-12.0));
    assert!(stroke.points()[2].pressure > stroke.points()[1].pressure);

    // 2. Mouse velocity pressure simulation produces variable pressure without hardware stylus.
    let mut sim_ink = Ink::default();
    let sim_settings = InkSettings {
        pen_mode: PenMode::Pressure,
        mouse_pressure_simulation: true,
        smoothing: SmoothingPreset::Subtle,
        hold_to_shape: false,
        ..Default::default()
    };
    let _ = sim_ink.begin_pen(
        0,
        10.0,
        50.0,
        10.0,
        50.0,
        1.0,
        10.0,
        &sim_settings,
        None,
        None,
    );
    // Slow careful motion -> higher pressure.
    for i in 1..=10 {
        let x = 10.0 + i as f32 * 2.0;
        let _ = sim_ink.extend_detailed(
            x,
            50.0,
            x,
            50.0,
            1.0,
            10.0 + i as f64 * 25.0,
            false,
            None,
            None,
            &[],
            &[],
        );
    }
    // Rapid sweep -> lighter pressure.
    for i in 1..=10 {
        let x = 30.0 + i as f32 * 40.0;
        let _ = sim_ink.extend_detailed(
            x,
            50.0,
            x,
            50.0,
            1.0,
            260.0 + i as f64 * 6.0,
            false,
            None,
            None,
            &[],
            &[],
        );
    }
    let sim_stroke = sim_ink.finish().expect("mouse simulated stroke");
    assert!(sim_stroke.has_pressure());
    let min_p = sim_stroke
        .points()
        .iter()
        .map(|p| p.pressure)
        .fold(f32::INFINITY, f32::min);
    let max_p = sim_stroke
        .points()
        .iter()
        .map(|p| p.pressure)
        .fold(f32::NEG_INFINITY, f32::max);
    assert!(
        max_p - min_p > 0.12,
        "expected noticeable velocity-simulated pressure contrast: min={min_p}, max={max_p}"
    );

    // 3. Safe mouse fallback when simulation disabled produces uniform width.
    let mut sim = VelocityPressureSimulator::default();
    assert!((sim.reset(f32::NAN, f32::INFINITY, f64::NAN) - 0.5).abs() < 1e-6);
    assert!(
        (calculate_stroke_width(
            4.0,
            0.2,
            PressureCurve::Exponential,
            false,
            PressureStrength::Strong
        ) - 4.0)
            .abs()
            < 1e-6
    );
}

#[test]
fn draw_and_hold_end_to_end_with_guides_and_two_step_history() {
    let mut history = History::default();
    // Existing reference vertical edge at x = 100, y = 40..200.
    let ref_edge = ReferenceEdge {
        a: Vec2::new(100.0, 40.0),
        b: Vec2::new(100.0, 200.0),
    };
    let ref_shape = ShapeStroke {
        page: 0,
        shape: FittedShape::Line {
            p0: ref_edge.a,
            p1: ref_edge.b,
        },
        color: 0x000000,
        width: 2.0,
        opacity: 1.0,
        style: Default::default(),
        locked: false,
        rotation: 0.0,
    };
    history.push(Edit::Shape(ref_shape));

    // Draw a horizontal stroke starting on the vertical reference edge at (100, 120).
    let mut ink = Ink::default();
    let settings = InkSettings::default();
    let mut hold_gen = ink
        .begin_pen(
            0, 100.0, 120.0, 100.0, 120.0, 1.0, 10.0, &settings, None, None,
        )
        .expect("hold enabled");
    for i in 1..=16 {
        let x = 100.0 + i as f32 * 8.0;
        let y = 120.0 + (i as f32 * 0.2);
        if let Some(g) = ink.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            10.0 + i as f64 * 10.0,
            false,
            None,
            None,
            &[ref_edge],
            &[ref_edge.a, ref_edge.b],
        ) {
            hold_gen = g;
        }
    }
    assert!(ink.try_fire_hold(hold_gen, 1.0, &[ref_edge], &[ref_edge.a, ref_edge.b]));

    // Drag tip slightly off-perpendicular -> snaps perpendicular to reference edge with 90° marker!
    let _ = ink.extend_detailed(
        260.0,
        124.0,
        260.0,
        124.0,
        1.0,
        500.0,
        false,
        None,
        None,
        &[ref_edge],
        &[ref_edge.a, ref_edge.b],
    );
    let hold_preview = ink.live_hold_shape().expect("snapped hold shape");
    assert!(
        !hold_preview.guides.right_angles.is_empty(),
        "expected perpendicular 90° indicator against reference edge"
    );

    // Commit two-step history.
    let Some(FinishedInk::SnappedShape { raw_stroke, shape }) = ink.finish_detailed() else {
        panic!("expected FinishedInk::SnappedShape");
    };
    history.push_hold_shape(raw_stroke, shape);
    assert_eq!(history.edits.len(), 2);
    assert!(matches!(history.edits[1], Edit::Shape(_)));

    // Undo #1 restores raw hand-drawn ink stroke.
    history.undo();
    assert_eq!(history.edits.len(), 2);
    assert!(matches!(history.edits[1], Edit::Ink(_)));

    // Undo #2 removes the stroke completely, leaving only the reference edge.
    history.undo();
    assert_eq!(history.edits.len(), 1);

    // Redo #1 and #2 restore raw ink then snapped shape.
    history.redo();
    assert!(matches!(history.edits[1], Edit::Ink(_)));
    history.redo();
    assert!(matches!(history.edits[1], Edit::Shape(_)));
}

#[test]
fn highlighter_oklch_calibration_and_layer_separation_across_all_tints() {
    let tint_rgb = |tint: Tint, rgb: [u8; 3]| -> [u8; 3] {
        let mut bgra = [rgb[2], rgb[1], rgb[0], 255];
        tint.apply(&mut bgra);
        [bgra[2], bgra[1], bgra[0]]
    };

    let swatches = [0xfef08a, 0x86efac, 0xf472b6, 0x7dd3fc, 0xfdba74, 0xd8b4fe];
    let opacities = [0.10_f32, 0.15, 0.25, 0.30, 0.45, 0.50, 0.70, 0.85, 0.90];
    let tints = [
        Tint::Normal,
        Tint::Sepia,
        Tint::Cream,
        Tint::SoftDark,
        Tint::OledDark,
    ];

    for &hex in &swatches {
        let (_, _, src_h) = rgb_to_oklch(
            ((hex >> 16) & 0xFF) as u8,
            ((hex >> 8) & 0xFF) as u8,
            (hex & 0xFF) as u8,
        );
        for tint in tints {
            let dark = tint.is_dark();
            let paper_bg = tint_rgb(tint, [255, 255, 255]);
            let text_bg = tint_rgb(tint, [0, 0, 0]);

            for blend_mode in [
                HighlighterBlendMode::Multiply,
                HighlighterBlendMode::SourceOver,
            ] {
                let mut prev_paper_dist = -1.0_f64;
                for &op in &opacities {
                    let spec = resolve_highlighter_paint(hex, op, dark, blend_mode);
                    let gpui_rgba = resolve_gpui_highlighter_rgba(hex, op, dark, blend_mode);
                    assert!(
                        gpui_rgba.a > 0.15 && gpui_rgba.a < 0.70,
                        "unexpected GPUI alpha {} for {hex:#x} op={op} tint={tint:?} mode={blend_mode:?}",
                        gpui_rgba.a
                    );
                    assert!(spec.alpha >= 0.16 && spec.alpha <= 0.95);

                    let fg = [
                        (gpui_rgba.r * 255.0).round() as u8,
                        (gpui_rgba.g * 255.0).round() as u8,
                        (gpui_rgba.b * 255.0).round() as u8,
                    ];
                    // Compare ACTUALLY source-over composited text against ACTUALLY composited
                    // tinted paper (never raw black/white).
                    let comp_paper = composite_source_over_rgb(fg, gpui_rgba.a, paper_bg);
                    let comp_text = composite_source_over_rgb(fg, gpui_rgba.a, text_bg);
                    let cr = contrast_ratio(comp_text, comp_paper);
                    assert!(
                        cr >= 4.5,
                        "source-over text contrast below WCAG AA 4.5:1: cr={cr:.2} tint={tint:?} swatch={hex:#x} op={op:.2} mode={blend_mode:?} text={comp_text:?} paper={comp_paper:?} a={:.3}",
                        gpui_rgba.a
                    );

                    // Ensure the highlight visibly tints the paper (not washed out to invisible).
                    let max_delta = (0..3)
                        .map(|c| (i16::from(comp_paper[c]) - i16::from(paper_bg[c])).abs())
                        .max()
                        .unwrap();
                    assert!(
                        max_delta >= 14,
                        "highlight barely visible on paper: max_delta={max_delta} tint={tint:?} swatch={hex:#x} op={op:.2} comp_paper={comp_paper:?} vs paper={paper_bg:?}"
                    );

                    // Preserve perceptual hue on neutral paper (`Normal` and `OledDark`).
                    if matches!(tint, Tint::Normal | Tint::OledDark) {
                        let (_, _, comp_h) =
                            rgb_to_oklch(comp_paper[0], comp_paper[1], comp_paper[2]);
                        let mut dh = (comp_h - src_h).abs();
                        if dh > std::f64::consts::PI {
                            dh = std::f64::consts::TAU - dh;
                        }
                        let deg = dh.to_degrees();
                        assert!(
                            deg <= 18.0,
                            "hue shifted too far on {tint:?}: swatch={hex:#x} op={op:.2} deg={deg:.1}"
                        );
                    }

                    // Paper tint distance should stay non-decreasing across increasing opacity presets.
                    let dist = ((f64::from(comp_paper[0]) - f64::from(paper_bg[0])).powi(2)
                        + (f64::from(comp_paper[1]) - f64::from(paper_bg[1])).powi(2)
                        + (f64::from(comp_paper[2]) - f64::from(paper_bg[2])).powi(2))
                    .sqrt();
                    if prev_paper_dist >= 0.0 {
                        assert!(
                            dist + 2.0 >= prev_paper_dist,
                            "expected monotonic density scaling: op={op} dist={dist:.1} < prev={prev_paper_dist:.1} tint={tint:?} swatch={hex:#x}"
                        );
                    }
                    prev_paper_dist = dist;
                }
            }
        }
    }

    // Verify highlighter vs pen layering predicates.
    let hl_stroke = Stroke::from_parts(
        0,
        StrokeKind::Highlighter {
            tip: HighlighterTip::Chisel,
            blend_mode: HighlighterBlendMode::Multiply,
            straight_line: false,
        },
        24.0,
        0xfef08a,
        0.35,
        true,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::Subtle,
        vec![
            StrokePoint::new(10.0, 40.0, 0.4),
            StrokePoint::new(80.0, 42.0, 0.7),
            StrokePoint::new(150.0, 40.0, 0.5),
        ],
    );
    let pen_stroke = Stroke::from_parts(
        0,
        StrokeKind::Pen(PenMode::Calligraphy),
        8.0,
        0x111827,
        1.0,
        false,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::Subtle,
        vec![
            StrokePoint::new(10.0, 40.0, 0.5),
            StrokePoint::new(150.0, 40.0, 0.5),
        ],
    );
    assert!(Edit::Ink(hl_stroke).is_highlighter());
    assert!(!Edit::Ink(pen_stroke).is_highlighter());
}

#[test]
fn highlighter_pressure_disabled_is_respected_with_stylus_and_late_samples() {
    for tip in HighlighterTip::ALL {
        // 1. Positive hardware stylus pressure from down -> move must NOT override `false`.
        let mut ink = Ink::default();
        let settings = InkSettings {
            highlighter_tip: tip,
            highlighter_width: 24.0,
            highlighter_pressure_enabled: false,
            mouse_pressure_simulation: false,
            smoothing: SmoothingPreset::None,
            ..Default::default()
        };
        ink.begin_highlighter(
            0,
            10.0,
            50.0,
            10.0,
            50.0,
            1.0,
            10.0,
            &settings,
            Some(0.15),
            None,
        );
        ink.extend_detailed(
            40.0,
            50.0,
            40.0,
            50.0,
            1.0,
            20.0,
            false,
            Some(0.95),
            None,
            &[],
            &[],
        );
        ink.extend_detailed(
            80.0,
            52.0,
            80.0,
            52.0,
            1.0,
            30.0,
            false,
            Some(0.20),
            None,
            &[],
            &[],
        );
        // Zero-pressure lift-off tail must still be rejected for hardware stylus (`INK-03`).
        ink.extend_detailed(
            130.0,
            52.0,
            130.0,
            52.0,
            1.0,
            40.0,
            false,
            Some(0.0),
            None,
            &[],
            &[],
        );
        let stroke = ink.finish().expect("highlighter stroke");
        assert!(
            !stroke.has_pressure(),
            "{tip:?}: highlighter_pressure_enabled=false was overridden by positive stylus pressure"
        );
        assert_eq!(stroke.len(), 3, "zero-pressure tail should remain blocked");
        let expected_uniform = build_highlighter_outline(
            stroke.points(),
            24.0,
            tip,
            PressureCurve::Linear,
            false,
            PressureStrength::Balanced,
        );
        assert_eq!(
            stroke.outline_cmds(),
            expected_uniform.as_slice(),
            "{tip:?}: outline must stay uniform width when highlighter_pressure_enabled=false"
        );

        // 2. Late stylus pressure arrival (None on down, then Some(0.9) on move) must also stay disabled.
        let mut late_ink = Ink::default();
        late_ink.begin_highlighter(0, 10.0, 90.0, 10.0, 90.0, 1.0, 10.0, &settings, None, None);
        late_ink.extend_detailed(
            40.0,
            90.0,
            40.0,
            90.0,
            1.0,
            20.0,
            false,
            Some(0.15),
            None,
            &[],
            &[],
        );
        late_ink.extend_detailed(
            90.0,
            90.0,
            90.0,
            90.0,
            1.0,
            30.0,
            false,
            Some(0.95),
            None,
            &[],
            &[],
        );
        let late_stroke = late_ink.finish().expect("late-pressure disabled stroke");
        assert!(
            !late_stroke.has_pressure(),
            "{tip:?}: late physical pressure sample must not enable highlighter pressure"
        );

        // 3. Initial transient 0.0 followed by positive ramp must stay uniform when disabled.
        let mut ramp_ink = Ink::default();
        ramp_ink.begin_highlighter(
            0,
            10.0,
            130.0,
            10.0,
            130.0,
            1.0,
            10.0,
            &settings,
            Some(0.0),
            None,
        );
        ramp_ink.extend_detailed(
            50.0,
            130.0,
            50.0,
            130.0,
            1.0,
            20.0,
            false,
            Some(0.85),
            None,
            &[],
            &[],
        );
        let ramp_stroke = ramp_ink.finish().expect("ramped disabled stroke");
        assert!(!ramp_stroke.has_pressure());

        // 4. Control: when highlighter_pressure_enabled=true, late stylus sample DOES enable pressure.
        let enabled_settings = InkSettings {
            highlighter_pressure_enabled: true,
            ..settings.clone()
        };
        let mut enabled_ink = Ink::default();
        enabled_ink.begin_highlighter(
            0,
            10.0,
            170.0,
            10.0,
            170.0,
            1.0,
            10.0,
            &enabled_settings,
            None,
            None,
        );
        enabled_ink.extend_detailed(
            50.0,
            170.0,
            50.0,
            170.0,
            1.0,
            20.0,
            false,
            Some(0.30),
            None,
            &[],
            &[],
        );
        enabled_ink.extend_detailed(
            100.0,
            170.0,
            100.0,
            170.0,
            1.0,
            30.0,
            false,
            Some(0.95),
            None,
            &[],
            &[],
        );
        let enabled_stroke = enabled_ink.finish().expect("enabled highlighter stroke");
        assert!(enabled_stroke.has_pressure());
    }
}

#[test]
fn draw_and_hold_emits_initial_guides_immediately_on_snap_before_next_move() {
    let settings = InkSettings {
        smoothing: SmoothingPreset::None,
        hold_to_shape: true,
        ..Default::default()
    };

    // 1. Nearly horizontal line -> alignment guide appears immediately on try_fire_hold (no next move).
    let mut horiz = Ink::default();
    let mut h_gen = horiz
        .begin_pen(0, 20.0, 50.0, 20.0, 50.0, 1.0, 10.0, &settings, None, None)
        .expect("hold gen");
    for i in 1..=80 {
        let x = 20.0 + i as f32 * 4.0;
        let y = 50.0 + (i as f32 * 0.03);
        if let Some(g) = horiz.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[],
        ) {
            h_gen = g;
        }
    }
    assert!(horiz.try_fire_hold(h_gen, 1.0, &[], &[]));
    let h_state = horiz.live_hold_shape().expect("snapped horizontal line");
    assert!(
        h_state
            .guides
            .lines
            .iter()
            .any(|l| l.kind == ShapeGuideLineKind::Alignment),
        "expected immediate alignment guide on horizontal line snap, got {:?}",
        h_state.guides
    );

    // 2. Horizontal line starting on a vertical reference edge -> immediate 90° marker on snap.
    let ref_edge = ReferenceEdge {
        a: Vec2::new(100.0, 40.0),
        b: Vec2::new(100.0, 200.0),
    };
    let mut perp = Ink::default();
    let mut p_gen = perp
        .begin_pen(
            0, 101.0, 120.0, 101.0, 120.0, 1.0, 10.0, &settings, None, None,
        )
        .expect("hold gen");
    for i in 1..=20 {
        let x = 101.0 + i as f32 * 7.0;
        let y = 120.0 + (i as f32 * 0.15);
        if let Some(g) = perp.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[ref_edge],
            &[ref_edge.a, ref_edge.b],
        ) {
            p_gen = g;
        }
    }
    assert!(perp.try_fire_hold(p_gen, 1.0, &[ref_edge], &[ref_edge.a, ref_edge.b]));
    let p_state = perp.live_hold_shape().expect("snapped perpendicular line");
    assert!(
        !p_state.guides.right_angles.is_empty(),
        "expected immediate 90° right-angle marker on perpendicular snap, got {:?}",
        p_state.guides
    );
    // Anchor should also lock cleanly onto x=100 reference edge.
    match &p_state.shape {
        FittedShape::Line { p0, .. } => assert!((p0.x - 100.0).abs() < 1e-3),
        other => panic!("expected Line, got {other:?}"),
    }

    // 3. Hand-drawn rectangle -> immediate interior 90° corner markers and symmetry axes on snap.
    let mut rect_ink = Ink::default();
    let mut r_gen = rect_ink
        .begin_pen(0, 40.0, 40.0, 40.0, 40.0, 1.0, 10.0, &settings, None, None)
        .expect("hold gen");
    let corners = [
        Vec2::new(40.0, 40.0),
        Vec2::new(180.0, 40.0),
        Vec2::new(180.0, 130.0),
        Vec2::new(40.0, 130.0),
        Vec2::new(40.0, 40.0),
    ];
    let mut t = 20.0;
    for edge in corners.windows(2) {
        for s in 1..=10 {
            let p = edge[0].lerp(edge[1], s as f32 / 10.0);
            if let Some(g) =
                rect_ink.extend_detailed(p.x, p.y, p.x, p.y, 1.0, t, false, None, None, &[], &[])
            {
                r_gen = g;
            }
            t += 8.0;
        }
    }
    assert!(rect_ink.try_fire_hold(r_gen, 1.0, &[], &[]));
    let r_state = rect_ink.live_hold_shape().expect("snapped rectangle");
    assert_eq!(
        r_state.guides.right_angles.len(),
        4,
        "expected 4 immediate interior 90° markers on rectangle snap, got {:?}",
        r_state.guides
    );
    assert!(
        r_state
            .guides
            .lines
            .iter()
            .any(|l| l.kind == ShapeGuideLineKind::Symmetry),
        "expected immediate symmetry axes on rectangle snap"
    );

    // 4. Arbitrary non-cardinal diagonal line with no refs -> zero spurious guides on snap.
    let mut diag = Ink::default();
    let mut d_gen = diag
        .begin_pen(0, 20.0, 30.0, 20.0, 30.0, 1.0, 10.0, &settings, None, None)
        .expect("hold gen");
    for i in 1..=25 {
        let x = 20.0 + i as f32 * 6.0;
        let y = 30.0 + i as f32 * 3.1;
        if let Some(g) = diag.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[],
        ) {
            d_gen = g;
        }
    }
    assert!(diag.try_fire_hold(d_gen, 1.0, &[], &[]));
    let d_state = diag.live_hold_shape().expect("snapped diagonal line");
    assert!(
        d_state.guides.is_empty(),
        "arbitrary diagonal line with no refs should emit no clutter guides, got {:?}",
        d_state.guides
    );

    // 5. Line ending near an existing reference vertex locks tip onto that vertex on snap
    // without being pulled off by gentle cardinal axis snap.
    let target_vert = Vec2::new(220.0, 56.0);
    let mut mag = Ink::default();
    let mut m_gen = mag
        .begin_pen(0, 40.0, 50.0, 40.0, 50.0, 1.0, 10.0, &settings, None, None)
        .expect("hold gen");
    for i in 1..=24 {
        let frac = i as f32 / 24.0;
        let x = 40.0 + (218.5 - 40.0) * frac;
        let y = 50.0 + (55.5 - 50.0) * frac;
        if let Some(g) = mag.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            10.0 + i as f64 * 8.0,
            false,
            None,
            None,
            &[],
            &[target_vert],
        ) {
            m_gen = g;
        }
    }
    assert!(mag.try_fire_hold(m_gen, 1.0, &[], &[target_vert]));
    let m_state = mag
        .live_hold_shape()
        .expect("snapped vertex-connected line");
    match &m_state.shape {
        FittedShape::Line { p1, .. } => {
            assert!(
                p1.dist(target_vert) < 1e-2,
                "expected tip to stay locked on target vertex {target_vert:?}, got {p1:?}"
            );
        }
        other => panic!("expected Line, got {other:?}"),
    }
}

#[test]
fn eraser_all_modes_text_retention_and_history_cap() {
    let mut history = History::default();

    // Add a pen stroke, a highlighter stroke, a locked pen stroke, a shape, and a text box.
    let pen = Stroke::from_parts(
        0,
        StrokeKind::Pen(PenMode::Basic),
        3.0,
        0x111827,
        1.0,
        false,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::None,
        (0..=20)
            .map(|i| StrokePoint::new(20.0 + i as f32 * 5.0, 40.0, 0.5))
            .collect(),
    );
    let mut locked_pen = pen.clone();
    locked_pen.locked = true;

    let shape = ShapeStroke {
        page: 0,
        shape: FittedShape::Rectangle {
            box_rect: PageRect {
                x: 20.0,
                y: 80.0,
                width: 100.0,
                height: 40.0,
            },
        },
        color: 0xef4444,
        width: 2.0,
        opacity: 1.0,
        style: Default::default(),
        locked: false,
        rotation: 0.0,
    };

    history.push(Edit::Ink(pen));
    history.push(Edit::Ink(locked_pen));
    history.push(Edit::Shape(shape));
    history.push(Edit::Text {
        card: None,
        id: 77,
        page: 0,
        x: 20.0,
        y: 160.0,
        locked: false,
        rotation: 0.0,
    });

    // Pixel erase cuts unlocked pen into 2 pieces, ignores locked pen, erases text box hit.
    history.begin_live_erase();
    assert!(history.apply_live_erase(
        0,
        &[Vec2::new(70.0, 40.0), Vec2::new(70.0, 175.0)],
        10.0,
        EraserMode::Pixel
    ));
    assert!(history.commit_live_erase());

    // TextBox ID 77 MUST remain reachable in undo history so Undo restores its content!
    assert!(history.reachable_text_ids().contains(&77));
    // Locked pen survived intact; unlocked pen became 2 sub-strokes; shape top/bottom edges hit -> deleted.
    assert!(
        history
            .edits
            .iter()
            .any(|e| matches!(e, Edit::Ink(s) if s.locked))
    );
    let unlocked_pens = history
        .edits
        .iter()
        .filter(|e| matches!(e, Edit::Ink(s) if !s.locked))
        .count();
    assert_eq!(unlocked_pens, 2);

    // Single Undo restores everything including TextBox 77 in exact original slots.
    history.undo();
    assert_eq!(history.edits.len(), 4);
    assert_eq!(history.edits[3].text_id(), Some(77));

    // History cap enforcement (MAX_HISTORY_STEPS = 150).
    let mut capped = History::default();
    for i in 0..(MAX_HISTORY_STEPS + 25) {
        capped.push(Edit::Text {
            card: None,
            id: i as u64,
            page: 0,
            x: 10.0,
            y: 10.0,
            locked: false,
            rotation: 0.0,
        });
    }
    let mut undo_count = 0;
    while capped.can_undo() {
        capped.undo();
        undo_count += 1;
    }
    assert_eq!(undo_count, MAX_HISTORY_STEPS);
}

#[test]
fn zoom_and_pan_preserve_exact_page_coordinates_for_ink_and_eraser() {
    let mut viewer = Viewer::new(vec![(612.0, 792.0), (612.0, 792.0)], 1062.0, 802.0);
    viewer.fit();

    // Draw stroke on page 1 at known page coordinates (150, 220) -> (300, 220).
    let stroke = Stroke::from_parts(
        1,
        StrokeKind::Pen(PenMode::Pressure),
        4.0,
        0x4f46e5,
        1.0,
        true,
        PressureCurve::Linear,
        PressureStrength::Balanced,
        SmoothingPreset::None,
        vec![
            StrokePoint::new(150.0, 220.0, 0.5),
            StrokePoint::new(225.0, 220.0, 0.7),
            StrokePoint::new(300.0, 220.0, 0.5),
        ],
    );

    // Jump to page 1, zoom to 300%, and pan.
    viewer.jump_to(1, 180.0);
    viewer.zoom_at(3.0, 500.0, 400.0);
    viewer.scroll(35.0, 20.0);

    // Project page point (225, 220) to viewport coordinates and hit-test back.
    let (rx, ry, _, _) = viewer.rect(1);
    let vx = rx + 225.0 * viewer.zoom;
    let vy = ry + 220.0 * viewer.zoom;
    let (hit_page, hit_x, hit_y) = viewer.hit(vx, vy).expect("hit projected page coordinate");
    assert_eq!(hit_page, 1);
    assert!((hit_x - 225.0).abs() < 1e-2);
    assert!((hit_y - 220.0).abs() < 1e-2);
    assert!(stroke.contains(hit_x, hit_y));

    let eval = evaluate_eraser_batch(
        &[Vec2::new(hit_x, hit_y)],
        6.0,
        EraserMode::Stroke,
        &[EraserTarget::Stroke(&stroke)],
    );
    assert_eq!(eval.remove_indices, vec![0]);
}

#[test]
fn palm_rejection_stylus_eraser_and_spacebar_integration() {
    let mut tracker = ContactTracker::default();

    // Stylus barrel/tail eraser down -> is_eraser() true, pressure active.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Down,
            pressure: Some(0.55),
            tilt: Some((-15.0, 20.0)),
        },
        3,
        1000.0,
    ));
    assert!(tracker.is_eraser());
    assert_eq!(tracker.pressure(), Some(0.55));
    assert_eq!(tracker.tilt(), Some((-15.0, 20.0)));

    // Simultaneous palm touch is rejected while stylus eraser stays active.
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        101,
        1020.0,
    ));
    assert!(tracker.is_last_touch_palm_rejected());
    assert!(tracker.is_eraser());

    // Stylus lifts -> eraser clears cleanly, palm touch stays latched until lift.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        3,
        1100.0,
    ));
    assert!(!tracker.is_eraser());
    assert!(tracker.is_touch_rejected(101));

    // Pure PalmRejectionEngine stale hover test (2000ms).
    let mut palm = PalmRejectionEngine::default();
    assert!(!palm.register_pointer(PointerSource::StylusPen, ContactPhase::Hover, 5, 100.0));
    assert!(palm.has_active_pen());
    assert!(!palm.register_pointer(PointerSource::Touch, ContactPhase::Down, 8, 2200.0));
    assert!(!palm.has_active_pen());

    // Spacebar toggle pan across editable & read-only tools.
    assert_eq!(
        resolve_spacebar_toggle_pan(Tool::Highlighter, None, false),
        (Tool::Hand, Some(Tool::Highlighter))
    );
    assert_eq!(
        resolve_spacebar_toggle_pan(Tool::Hand, Some(Tool::Highlighter), false),
        (Tool::Highlighter, Some(Tool::Highlighter))
    );
    assert_eq!(
        resolve_spacebar_toggle_pan(Tool::Hand, Some(Tool::Eraser), true),
        (Tool::Select, Some(Tool::Select))
    );
}

#[test]
fn hold_shape_ellipse_circle_and_symmetry_guides_work_deterministically() {
    // Circle rim adjustment keeps circle and emits symmetry guide on cardinal diameter.
    let circle = FittedShape::Ellipse {
        cx: 100.0,
        cy: 100.0,
        rx: 40.0,
        ry: 40.0,
    };
    let handle = resolve_hold_adjust_handle(&circle, Vec2::new(140.0, 100.0));
    let res = adjust_fitted_shape_with_guides(
        &circle,
        &handle,
        Vec2::new(180.0, 101.0),
        HoldAdjustOptions {
            gentle_axis_snap: true,
            zoom: 1.0,
            ..Default::default()
        },
    );
    match res.shape {
        FittedShape::Ellipse { rx, ry, .. } => {
            assert!((rx - ry).abs() < 1e-4);
            assert!(rx > 55.0);
        }
        other => panic!("expected Ellipse, got {other:?}"),
    }
    assert!(
        res.guides
            .lines
            .iter()
            .any(|g| g.kind == ShapeGuideLineKind::Symmetry)
    );

    // Concave chevron/dart fits cleanly as a 4-vertex polygon (neither ellipse, rectangle, nor triangle).
    let mut chevron = Vec::new();
    let corners = [
        Vec2::new(100.0, 10.0),
        Vec2::new(190.0, 140.0),
        Vec2::new(100.0, 95.0),
        Vec2::new(10.0, 140.0),
    ];
    for e in 0..4 {
        for s in 0..8 {
            chevron.push(corners[e].lerp(corners[(e + 1) % 4], s as f32 / 8.0));
        }
    }
    chevron.push(corners[0]);
    let fitted_chevron = fit_stroke(&chevron);
    assert!(
        matches!(&fitted_chevron, Some(FittedShape::Polygon { points }) if points.len() == 4),
        "expected 4-vertex polygon for chevron, got {fitted_chevron:?}"
    );
}

#[test]
fn performance_long_strokes_and_bulk_pixel_eraser_stay_fast() {
    // 1. Stream a 2,500-point variable-pressure pen stroke incrementally.
    let mut ink = Ink::default();
    let settings = InkSettings {
        pen_mode: PenMode::Pressure,
        smoothing: SmoothingPreset::Subtle,
        hold_to_shape: false,
        ..Default::default()
    };
    let t0 = Instant::now();
    let _ = ink.begin_pen(
        0,
        10.0,
        100.0,
        10.0,
        100.0,
        1.0,
        1.0,
        &settings,
        Some(0.5),
        None,
    );
    for i in 1..2500 {
        let t = i as f32 * 0.08;
        let x = 10.0 + i as f32 * 1.4;
        let y = 100.0 + t.sin() * 24.0;
        let p = 0.2 + 0.7 * (t * 0.35).sin().abs();
        let _ = ink.extend_detailed(
            x,
            y,
            x,
            y,
            1.0,
            1.0 + i as f64 * 4.0,
            false,
            Some(p),
            None,
            &[],
            &[],
        );
    }
    let long_stroke = ink.finish().expect("2500-pt stroke");
    let pen_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(long_stroke.len() > 1500);
    assert!(!long_stroke.outline_cmds().is_empty());
    // Must stay far under 250ms even in unoptimized debug test profile.
    assert!(
        pen_ms < 250.0,
        "2500-point incremental pressure stroke too slow: {pen_ms:.2} ms"
    );

    // 2. Build a 1,500-point chisel highlighter outline.
    let hl_pts: Vec<StrokePoint> = (0..1500)
        .map(|i| {
            StrokePoint::new(
                10.0 + i as f32 * 2.0,
                200.0 + (i as f32 * 0.1).sin() * 8.0,
                0.6,
            )
        })
        .collect();
    let t1 = Instant::now();
    let hl_cmds = build_highlighter_outline(
        &hl_pts,
        24.0,
        HighlighterTip::Chisel,
        PressureCurve::Linear,
        true,
        PressureStrength::Balanced,
    );
    let hl_ms = t1.elapsed().as_secs_f64() * 1000.0;
    assert!(!hl_cmds.is_empty());
    assert!(
        hl_ms < 250.0,
        "1500-point chisel highlighter outline too slow: {hl_ms:.2} ms"
    );

    // 3. Sweep pixel eraser across 200 committed strokes (100 pts each = 20,000 segments).
    let strokes: Vec<Stroke> = (0..200)
        .map(|row| {
            let y = 20.0 + (row as f32) * 3.5;
            let pts = (0..100)
                .map(|j| StrokePoint::new(10.0 + j as f32 * 5.0, y, 0.5))
                .collect();
            Stroke::from_parts(
                0,
                StrokeKind::Pen(PenMode::Basic),
                2.5,
                0x000000,
                1.0,
                false,
                PressureCurve::Linear,
                PressureStrength::Balanced,
                SmoothingPreset::None,
                pts,
            )
        })
        .collect();
    let targets: Vec<EraserTarget<'_>> = strokes.iter().map(EraserTarget::Stroke).collect();
    let sweep = [Vec2::new(250.0, 10.0), Vec2::new(250.0, 720.0)];

    let t2 = Instant::now();
    let eval = evaluate_eraser_batch(&sweep, 12.0, EraserMode::Pixel, &targets);
    let erase_ms = t2.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(eval.remove_indices.len(), 200);
    assert_eq!(eval.added_strokes.len(), 400);
    assert!(
        erase_ms < 250.0,
        "200-stroke (20k-segment) pixel eraser sweep too slow: {erase_ms:.2} ms"
    );

    println!(
        "[phase3-perf] 2500-pt pressure pen={pen_ms:.2}ms ({} cmds) | 1500-pt chisel hl={hl_ms:.2}ms ({} cmds) | 200x100pt pixel erase={erase_ms:.2}ms",
        long_stroke.outline_cmds().len(),
        hl_cmds.len()
    );
}
