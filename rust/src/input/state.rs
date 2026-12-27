//! Pure-Rust stylus/pointer normalization and contact lifecycle tracking.
//!
//! This module is shared by the native Windows Ink and Linux X11 XInput2
//! adapters and can be exercised directly in unit tests without a windowing
//! session.

/// Threshold at or below which a stylus pressure sample after positive contact
/// is treated as a lift-off zero-pressure tail.
pub const ZERO_PRESSURE_EPSILON: f32 = 1e-4;

/// Active native stylus capture backend selected during [`super::init`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum NativeBackend {
    /// No native per-window stylus listener attached yet; mouse fallback (`None`).
    #[default]
    MouseFallback,
    /// Windows Ink (`WM_POINTER*` via per-window `SetWindowSubclass`).
    WindowsInk,
    /// Linux X11 XInput2 per-window valuator listener (`Abs Pressure` / `Abs Tilt`).
    LinuxX11XInput2,
    /// Linux Wayland session under GPUI 0.3.0: binding `zwp_tablet_manager_v2`
    /// on GPUI's `wl_display` would suppress compositor `wl_pointer` emulation
    /// and break GPUI mouse/click delivery, while a separate `wl_display`
    /// cannot observe GPUI's `wl_surface`. Falls back cleanly to `None`.
    WaylandFallback,
}

/// Source device kind reported by an OS pointer/stylus event.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PointerSource {
    Mouse,
    Touch,
    StylusPen,
    StylusEraser,
}

impl PointerSource {
    #[inline]
    pub const fn is_stylus(self) -> bool {
        matches!(self, Self::StylusPen | Self::StylusEraser)
    }
}

/// Lifecycle phase of a pointer/stylus sample.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContactPhase {
    /// Stylus hovering above the digitizer (not touching the surface).
    Hover,
    /// Nib/button contact begins.
    Down,
    /// Movement while nib/button is held in contact.
    Move,
    /// Nib/button lifted cleanly.
    Up,
    /// Capture lost, window unfocused, pointer left, or OS canceled contact.
    Cancel,
}

/// Normalized input sample pushed by an OS backend into [`ContactTracker`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StylusSample {
    pub source: PointerSource,
    pub phase: ContactPhase,
    /// Normalized pressure in `[0.0, 1.0]`, or `None` when not reported.
    pub pressure: Option<f32>,
    /// Optional tilt `(tilt_x_deg, tilt_y_deg)` in degrees (`[-90.0, 90.0]`).
    pub tilt: Option<(f32, f32)>,
}

/// Normalizes a pre-scaled `[0.0, 1.0]` pressure reading.
///
/// Rejects `NaN` / infinite values and clamps finite values into `[0.0, 1.0]`.
#[inline]
pub fn normalize_pressure(raw: f32) -> Option<f32> {
    if !raw.is_finite() {
        return None;
    }
    Some(raw.clamp(0.0, 1.0))
}

/// Normalizes a raw hardware axis reading given its `[min, max]` range into `[0.0, 1.0]`.
#[inline]
pub fn normalize_axis(value: f64, min: f64, max: f64) -> Option<f32> {
    if !value.is_finite() || !min.is_finite() || !max.is_finite() {
        return None;
    }
    let span = max - min;
    if span <= 0.0 {
        return None;
    }
    let normalized = ((value - min) / span).clamp(0.0, 1.0) as f32;
    if normalized.is_finite() {
        Some(normalized)
    } else {
        None
    }
}

/// Normalizes a raw tilt axis reading into degrees `[-90.0, 90.0]`.
#[inline]
pub fn normalize_tilt_deg(deg: f32) -> Option<f32> {
    if !deg.is_finite() {
        return None;
    }
    Some(deg.clamp(-90.0, 90.0))
}

/// Normalizes an XInput2 tilt valuator into degrees `[-90.0, 90.0]`.
///
/// Most X11 tablet drivers (`xf86-input-wacom`, `libinput`) report tilt in
/// degrees (e.g. `-64..=63` or `-90..=90`). When the advertised range is
/// symmetric within `[-90, 90]`, values are already in degrees; otherwise the
/// range is linearly mapped onto `[-90, 90]`.
pub fn normalize_tilt_axis(value: f64, min: f64, max: f64) -> Option<f32> {
    if !value.is_finite() || !min.is_finite() || !max.is_finite() || max <= min {
        return None;
    }
    if min >= -90.0 && max <= 90.0 && min < 0.0 && max > 0.0 {
        return normalize_tilt_deg(value as f32);
    }
    let unit = ((value - min) / (max - min)).clamp(0.0, 1.0);
    normalize_tilt_deg((unit * 180.0 - 90.0) as f32)
}

/// Tracks the currently active local stylus contact so [`super::pressure`]
/// returns real pen pressure during contact and `None` for mouse, hover,
/// zero-pressure lift-off tails, and canceled contacts.
#[derive(Clone, Debug, Default)]
pub struct ContactTracker {
    in_contact: bool,
    had_positive_pressure: bool,
    tail_cutoff: bool,
    active_pressure: Option<f32>,
    active_tilt: Option<(f32, f32)>,
    is_eraser: bool,
}

impl ContactTracker {
    /// Resets all active stylus state (used on release, focus loss, cancel,
    /// pointer leave, or non-stylus mouse/touch input).
    pub fn clear(&mut self) {
        self.in_contact = false;
        self.had_positive_pressure = false;
        self.tail_cutoff = false;
        self.active_pressure = None;
        self.active_tilt = None;
        self.is_eraser = false;
    }

    /// Processes a new pointer/stylus event and updates the active state.
    pub fn on_sample(&mut self, sample: StylusSample) {
        if !sample.source.is_stylus() {
            // Any genuine mouse or touch event immediately clears stylus state
            // so mouse fallback never inherits stale pen pressure.
            self.clear();
            return;
        }

        let normalized_pressure = sample.pressure.and_then(normalize_pressure);
        let normalized_tilt = sample
            .tilt
            .and_then(|(tx, ty)| Some((normalize_tilt_deg(tx)?, normalize_tilt_deg(ty)?)));

        match sample.phase {
            ContactPhase::Hover | ContactPhase::Up | ContactPhase::Cancel => {
                // Never leak hover pressure or lingering lift-off tails.
                self.clear();
            }
            ContactPhase::Down => {
                self.in_contact = true;
                self.tail_cutoff = false;
                self.is_eraser = sample.source == PointerSource::StylusEraser;
                self.active_tilt = normalized_tilt;

                match normalized_pressure {
                    Some(p) if p > ZERO_PRESSURE_EPSILON => {
                        self.had_positive_pressure = true;
                        self.active_pressure = Some(p);
                    }
                    Some(_) => {
                        // Some digitizers emit a transient `0.0` right at nib
                        // touch-down before pressure ramps up on the next packet.
                        // Keep contact open without emitting a zero-pressure tail.
                        self.had_positive_pressure = false;
                        self.active_pressure = None;
                    }
                    None => {
                        self.had_positive_pressure = false;
                        self.active_pressure = None;
                    }
                }
            }
            ContactPhase::Move => {
                if !self.in_contact || self.tail_cutoff {
                    // Ignore hover moves or post-tail packets until next Down.
                    self.active_pressure = None;
                    return;
                }

                self.is_eraser = sample.source == PointerSource::StylusEraser;
                if normalized_tilt.is_some() {
                    self.active_tilt = normalized_tilt;
                }

                match normalized_pressure {
                    Some(p) if p > ZERO_PRESSURE_EPSILON => {
                        self.had_positive_pressure = true;
                        self.active_pressure = Some(p);
                    }
                    Some(_) if self.had_positive_pressure => {
                        // Measured zero pressure after active contact means
                        // the nib has lifted off. Cut off the trailing tail.
                        self.tail_cutoff = true;
                        self.in_contact = false;
                        self.active_pressure = None;
                        self.active_tilt = None;
                    }
                    Some(_) => {}
                    None => {
                        // A packet without a pressure valuator (e.g. XInput2
                        // motion where only X/Y changed and pressure stayed
                        // constant) preserves the last active positive pressure
                        // while contact remains held.
                    }
                }
            }
        }
    }

    /// Returns the last active positive stylus pressure in `(0.0, 1.0]`, if any.
    #[inline]
    pub fn pressure(&self) -> Option<f32> {
        if self.in_contact && !self.tail_cutoff {
            self.active_pressure
        } else {
            None
        }
    }

    /// Returns active stylus tilt `(tilt_x_deg, tilt_y_deg)` during contact.
    #[inline]
    pub fn tilt(&self) -> Option<(f32, f32)> {
        if self.in_contact && !self.tail_cutoff {
            self.active_tilt
        } else {
            None
        }
    }

    /// Returns whether the active stylus contact is an inverted/barrel eraser.
    #[inline]
    pub fn is_eraser(&self) -> bool {
        self.in_contact && !self.tail_cutoff && self.is_eraser
    }

    /// Returns true if a stylus contact is currently active.
    #[inline]
    pub fn is_in_contact(&self) -> bool {
        self.in_contact && !self.tail_cutoff
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pressure_normalization_clamps_and_rejects_non_finite() {
        assert_eq!(normalize_pressure(0.0), Some(0.0));
        assert_eq!(normalize_pressure(0.42), Some(0.42));
        assert_eq!(normalize_pressure(1.0), Some(1.0));
        assert_eq!(normalize_pressure(-0.3), Some(0.0));
        assert_eq!(normalize_pressure(1.8), Some(1.0));
        assert_eq!(normalize_pressure(f32::NAN), None);
        assert_eq!(normalize_pressure(f32::INFINITY), None);
        assert_eq!(normalize_pressure(f32::NEG_INFINITY), None);
    }

    #[test]
    fn axis_and_tilt_normalization_handle_ranges_and_invalid_bounds() {
        assert_eq!(normalize_axis(512.0, 0.0, 1024.0), Some(0.5));
        assert_eq!(normalize_axis(65535.0, 0.0, 65535.0), Some(1.0));
        assert_eq!(normalize_axis(-5.0, 0.0, 2048.0), Some(0.0));
        assert_eq!(normalize_axis(3000.0, 0.0, 2048.0), Some(1.0));
        assert_eq!(normalize_axis(10.0, 10.0, 10.0), None);
        assert_eq!(normalize_axis(10.0, 20.0, 10.0), None);
        assert_eq!(normalize_axis(f64::NAN, 0.0, 1024.0), None);

        assert_eq!(normalize_tilt_axis(30.0, -64.0, 63.0), Some(30.0));
        assert_eq!(normalize_tilt_axis(-45.0, -90.0, 90.0), Some(-45.0));
        assert_eq!(normalize_tilt_axis(500.0, 0.0, 1000.0), Some(0.0));
        assert_eq!(normalize_tilt_axis(1000.0, 0.0, 1000.0), Some(90.0));
        assert_eq!(normalize_tilt_deg(120.0), Some(90.0));
        assert_eq!(normalize_tilt_deg(f32::NAN), None);
    }

    #[test]
    fn contact_lifecycle_tracks_pressure_tilt_and_clears_on_up_cancel_mouse() {
        let mut tracker = ContactTracker::default();
        assert_eq!(tracker.pressure(), None);

        // Hover before contact must not expose pressure.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Hover,
            pressure: Some(0.2),
            tilt: Some((15.0, -10.0)),
        });
        assert_eq!(tracker.pressure(), None);
        assert_eq!(tracker.tilt(), None);

        // Contact down with real pressure + tilt.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.35),
            tilt: Some((12.0, -8.0)),
        });
        assert_eq!(tracker.pressure(), Some(0.35));
        assert_eq!(tracker.tilt(), Some((12.0, -8.0)));
        assert!(!tracker.is_eraser());

        // Move without updated pressure valuator keeps last valid pressure.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: None,
            tilt: None,
        });
        assert_eq!(tracker.pressure(), Some(0.35));
        assert_eq!(tracker.tilt(), Some((12.0, -8.0)));

        // Move with new pressure updates live value.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: Some(0.8),
            tilt: Some((20.0, 5.0)),
        });
        assert_eq!(tracker.pressure(), Some(0.8));
        assert_eq!(tracker.tilt(), Some((20.0, 5.0)));

        // Clean Up clears pressure and tilt.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Up,
            pressure: Some(0.1),
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);
        assert_eq!(tracker.tilt(), None);

        // New stroke interrupted by Cancel / lost capture clears cleanly.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Down,
            pressure: Some(0.6),
            tilt: None,
        });
        assert!(tracker.is_eraser());
        assert_eq!(tracker.pressure(), Some(0.6));
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusEraser,
            phase: ContactPhase::Cancel,
            pressure: None,
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);
        assert!(!tracker.is_eraser());

        // Real mouse event clears any stale stylus contact.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.5),
            tilt: None,
        });
        tracker.on_sample(StylusSample {
            source: PointerSource::Mouse,
            phase: ContactPhase::Move,
            pressure: None,
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);
    }

    #[test]
    fn zero_pressure_after_positive_contact_cuts_off_liftoff_tail() {
        let mut tracker = ContactTracker::default();

        // Initial touch-down with 0.0 before ramp does not kill subsequent ramp.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Down,
            pressure: Some(0.0),
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);

        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: Some(0.45),
            tilt: None,
        });
        assert_eq!(tracker.pressure(), Some(0.45));

        // Zero-pressure lift-off packet terminates the tail immediately.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: Some(0.0),
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);
        assert!(!tracker.is_in_contact());

        // Trailing move packet after tail cutoff remains ignored until next Down.
        tracker.on_sample(StylusSample {
            source: PointerSource::StylusPen,
            phase: ContactPhase::Move,
            pressure: Some(0.25),
            tilt: None,
        });
        assert_eq!(tracker.pressure(), None);
    }
}
