//! Deterministic Phase 3 native input, palm rejection, hover-eraser, and
//! interleaved pointer sequence regression tests.
//!
//! Runs without physical tablet hardware or a Windows host.

use veditor::input::{
    ContactPhase, ContactTracker, PEN_ACTIVE_COOLDOWN_MS, PEN_HOVER_WINDOW_MS, PointerSource,
    PressureCurve, PressureStrength, STALE_HOVER_EXPIRY_MS, StylusSample, X11_RELEASE_GRACE_MS,
    calculate_stroke_width,
};

#[test]
fn repro_3a_rejected_touch_retains_global_and_per_id_rejection_across_stylus_hover_without_blocking_pen()
 {
    let mut tracker = ContactTracker::default();

    // Stylus hovers, palm touch #50 lands and is rejected.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        1,
        100.0,
    ));
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        50,
        110.0,
    ));
    assert!(tracker.is_touch_rejected(50));
    assert!(tracker.is_last_touch_palm_rejected());

    // Subsequent stylus hover packets 2ms later MUST keep both per-ID and global
    // palm rejection latched while touch #50 remains down.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        1,
        112.0,
    ));
    assert!(tracker.is_touch_rejected(50));
    assert!(tracker.is_last_touch_palm_rejected());

    // Real stylus press MUST NOT be blocked by resting palm #50, while #50 stays
    // latched per-ID.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.65),
            tilt: Some((10.0, -5.0)),
        },
        1,
        120.0,
    ));
    assert!(tracker.is_touch_rejected(50));
    assert!(!tracker.is_last_touch_palm_rejected());
    assert_eq!(tracker.pressure(), Some(0.65));

    // When pen lifts while palm #50 is still resting, global rejection resumes.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        1,
        150.0,
    ));
    assert!(tracker.is_touch_rejected(50));
    assert!(tracker.is_last_touch_palm_rejected());

    // Once palm #50 finally lifts, rejection clears cleanly.
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        50,
        180.0,
    ));
    assert!(!tracker.is_touch_rejected(50));
    assert!(!tracker.is_last_touch_palm_rejected());
}

#[test]
fn repro_3b_unrelated_touch_mouse_and_secondary_pointer_up_or_leave_never_reset_active_stylus() {
    let mut tracker = ContactTracker::default();

    // Active stylus #1 presses down with pressure & tilt.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.65),
            tilt: Some((14.0, -9.0)),
        },
        1,
        200.0,
    );
    // Palm #50 and palm #51 land while stylus #1 is drawing.
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        50,
        210.0,
    ));
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        51,
        212.0,
    ));

    // Unrelated on_stylus_leave(touch_id), on_touch_leave, touch Up/Cancel,
    // mouse Move/Hover/Up/Cancel, and secondary stylus #2 Hover/Up/Cancel/Leave
    // must NEVER clear active pen #1's pressure or tilt.
    tracker.on_stylus_leave(50);
    assert_eq!(tracker.pressure(), Some(0.65));
    assert_eq!(tracker.tilt(), Some((14.0, -9.0)));

    assert!(tracker.on_touch_leave(50));
    assert_eq!(tracker.pressure(), Some(0.65));

    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        51,
        218.0,
    ));
    assert_eq!(tracker.pressure(), Some(0.65));

    for phase in [
        ContactPhase::Hover,
        ContactPhase::Move,
        ContactPhase::Up,
        ContactPhase::Cancel,
    ] {
        tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Mouse,
                phase,
                pressure: None,
                tilt: None,
            },
            0,
            220.0,
        );
        assert_eq!(tracker.pressure(), Some(0.65), "mouse {phase:?} wiped pen");
    }

    for phase in [
        ContactPhase::Hover,
        ContactPhase::Move,
        ContactPhase::Up,
        ContactPhase::Cancel,
    ] {
        tracker.on_sample_at(
            StylusSample {
                source: PointerSource::StylusPen,
                phase,
                pressure: Some(0.1),
                tilt: None,
            },
            2,
            225.0,
        );
        assert_eq!(
            tracker.pressure(),
            Some(0.65),
            "secondary stylus {phase:?} wiped owning pen"
        );
    }
    tracker.on_stylus_leave(2);
    assert_eq!(tracker.pressure(), Some(0.65));
    assert_eq!(tracker.owning_stylus_id(), Some(1));

    // Only owning stylus #1 lifting clears active pressure.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        1,
        240.0,
    );
    assert_eq!(tracker.pressure(), None);
    assert_eq!(tracker.owning_stylus_id(), None);
}

#[test]
fn repro_3c_inverted_eraser_hover_tracks_before_contact_and_transitions_cleanly() {
    let mut tracker = ContactTracker::default();

    // Hovering inverted eraser reports is_eraser() == true with pressure == None.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        2,
        300.0,
    );
    assert!(tracker.is_eraser());
    assert_eq!(tracker.pressure(), None);

    // Pressing inverted eraser keeps is_eraser() == true and exposes pressure.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Down,
            pressure: Some(0.55),
            tilt: None,
        },
        2,
        310.0,
    );
    assert!(tracker.is_eraser());
    assert_eq!(tracker.pressure(), Some(0.55));

    // Lifting clears contact, next inverted hover re-enables hover eraser.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        2,
        330.0,
    );
    assert!(!tracker.is_eraser());
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        2,
        335.0,
    );
    assert!(tracker.is_eraser());

    // Flipping back to normal pen hover or leaving clears hover eraser.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        1,
        345.0,
    );
    assert!(!tracker.is_eraser());

    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Hover,
            pressure: None,
            tilt: None,
        },
        2,
        355.0,
    );
    assert!(tracker.is_eraser());
    tracker.on_stylus_leave(2);
    assert!(!tracker.is_eraser());
}

#[test]
fn interleaved_palm_before_pen_and_toggle_disabled_and_zero_tail_cutoff() {
    let mut tracker = ContactTracker::default();

    // 1) Touch #70 lands before pen arrives -> initially accepted.
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        70,
        100.0,
    ));
    assert!(!tracker.is_touch_rejected(70));

    // Stylus #1 presses down -> force-rejects already-down touch #70!
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.4),
            tilt: None,
        },
        1,
        115.0,
    );
    assert!(tracker.is_touch_rejected(70));
    assert!(!tracker.is_last_touch_palm_rejected());

    // Zero-pressure lift-off tail cuts off pen AND immediately re-activates
    // global palm rejection because palm #70 is still resting!
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: Some(0.0),
            tilt: None,
        },
        1,
        130.0,
    );
    assert_eq!(tracker.pressure(), None);
    assert!(tracker.is_touch_rejected(70));
    assert!(tracker.is_last_touch_palm_rejected());

    // Disabling palm rejection immediately clears latches and accepts touch.
    tracker.set_palm_rejection_enabled(false);
    assert!(!tracker.is_touch_rejected(70));
    assert!(!tracker.is_last_touch_palm_rejected());
    assert!(!tracker.should_suppress_promoted_touch_at(135.0));
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Move,
            pressure: None,
            tilt: None,
        },
        70,
        135.0,
    ));

    // Re-enabling palm rejection restores cooldown/hover rejection for fresh touches.
    tracker.set_palm_rejection_enabled(true);
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        1,
        140.0,
    );
    // Within PEN_ACTIVE_COOLDOWN_MS (650ms) -> rejected.
    assert!(tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        71,
        140.0 + PEN_ACTIVE_COOLDOWN_MS - 10.0,
    ));
    // Past cooldown and stale hover expiry -> accepted cleanly.
    let after_all = 140.0 + STALE_HOVER_EXPIRY_MS + PEN_HOVER_WINDOW_MS + 100.0;
    assert!(!tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Touch,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        72,
        after_all,
    ));
}

#[test]
fn x11_release_grace_and_pressure_width_api_compatibility() {
    let mut tracker = ContactTracker::default();
    tracker.set_release_grace_ms(X11_RELEASE_GRACE_MS);

    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.8),
            tilt: Some((5.0, 5.0)),
        },
        12,
        1000.0,
    );
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        12,
        1010.0,
    );
    // Within grace window: queued GPUI motion still observes last pressure & tilt.
    assert_eq!(tracker.pressure_at(1030.0), Some(0.8));
    assert_eq!(tracker.tilt_at(1030.0), Some((5.0, 5.0)));
    // Past grace window: cleanly returns None.
    assert_eq!(
        tracker.pressure_at(1010.0 + X11_RELEASE_GRACE_MS + 5.0),
        None
    );

    // Physical mouse click cancels grace immediately for clean mouse fallback.
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.7),
            tilt: None,
        },
        12,
        2000.0,
    );
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: None,
            tilt: None,
        },
        12,
        2005.0,
    );
    assert_eq!(tracker.pressure_at(2010.0), Some(0.7));
    tracker.on_sample_at(
        StylusSample {
            source: PointerSource::Mouse,
            phase: ContactPhase::Down,
            pressure: None,
            tilt: None,
        },
        0,
        2012.0,
    );
    assert_eq!(tracker.pressure_at(2012.0), None);

    // Public width helper stays compatible.
    let w = calculate_stroke_width(
        4.0,
        0.5,
        PressureCurve::Linear,
        true,
        PressureStrength::Balanced,
    );
    assert!(w > 2.0 && w < 6.0);
}

#[test]
fn global_palm_rejection_toggle_api_roundtrips_cleanly() {
    use veditor::input::{is_palm_rejection_enabled, set_palm_rejection_enabled};

    let original = is_palm_rejection_enabled();
    set_palm_rejection_enabled(false);
    assert!(!is_palm_rejection_enabled());
    set_palm_rejection_enabled(true);
    assert!(is_palm_rejection_enabled());
    set_palm_rejection_enabled(original);
}
