//! Pure-Rust stylus/pointer normalization, pressure curves, velocity simulation,
//! and contact lifecycle tracking.
//!
//! This module is shared by the native Windows Ink and Linux X11 XInput2
//! adapters and can be exercised directly in unit tests without a windowing
//! session.

use std::collections::HashSet;

use super::palm::{PEN_HOVER_WINDOW_MS, PalmRejectionEngine};

/// Threshold at or below which a stylus pressure sample after positive contact
/// is treated as a lift-off zero-pressure tail.
pub const ZERO_PRESSURE_EPSILON: f32 = 1e-4;

/// Short release grace window (ms) used on Linux X11 to mitigate async
/// ordering races between the dedicated XInput2 observer connection and
/// GPUI's XCB event loop when queued motion/press events lag behind a release.
pub const X11_RELEASE_GRACE_MS: f64 = 50.0;

/// Width floor in page points so fine hairlines stay crisp without sub-pixel
/// dropout on HiDPI displays.
pub const INK_MIN_WIDTH: f32 = 0.55;

/// Diameter floor in page points for single-point taps / micro-dots.
pub const INK_MIN_DOT_WIDTH: f32 = 0.75;

/// Feather-light stylus contact floor so initial touch-down renders solid and
/// cohesive rather than collapsing to an invisible hairline.
pub const STYLUS_MIN_POSITIVE_PRESSURE: f32 = 0.08;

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

/// Stylus / velocity pressure response curve (`INK-04`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum PressureCurve {
    #[default]
    Linear,
    Soft,
    Firm,
    Exponential,
}

impl PressureCurve {
    pub const ALL: [Self; 4] = [Self::Linear, Self::Soft, Self::Firm, Self::Exponential];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Linear => "Linear",
            Self::Soft => "Soft",
            Self::Firm => "Firm",
            Self::Exponential => "Exp",
        }
    }

    #[inline]
    pub fn apply(self, pressure: f32) -> f32 {
        let p = if pressure.is_finite() {
            pressure.clamp(0.0, 1.0)
        } else {
            0.5
        };
        match self {
            Self::Linear => p,
            Self::Soft => p.sqrt(),
            Self::Firm => p * p,
            Self::Exponential => p * p * p,
        }
    }
}

/// Pressure width-contrast strength (`INK-04`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum PressureStrength {
    Light,
    #[default]
    Balanced,
    Strong,
}

impl PressureStrength {
    pub const ALL: [Self; 3] = [Self::Light, Self::Balanced, Self::Strong];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Light => "Light",
            Self::Balanced => "Balanced",
            Self::Strong => "Strong",
        }
    }

    #[inline]
    pub const fn factor_range(self) -> (f32, f32) {
        match self {
            Self::Light => (0.74, 1.22),
            Self::Balanced => (0.56, 1.42),
            Self::Strong => (0.34, 1.70),
        }
    }
}

/// Spacebar viewport pan behavior (`INP-03`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum SpacebarBehavior {
    /// Tap Space to toggle between Hand (Pan) and the previous non-hand tool.
    #[default]
    TogglePan,
    /// Hold Space for temporary Hand (Pan); releasing Space restores the previous tool.
    HoldHand,
}

impl SpacebarBehavior {
    pub const fn label(self) -> &'static str {
        match self {
            Self::TogglePan => "Toggle",
            Self::HoldHand => "Hold",
        }
    }
}

/// Computes dynamic stroke width in page points matching `src/annotations/spline.ts`.
#[inline]
pub fn calculate_stroke_width(
    base_width: f32,
    pressure: f32,
    curve: PressureCurve,
    pressure_enabled: bool,
    strength: PressureStrength,
) -> f32 {
    let base = if base_width.is_finite() && base_width > 0.0 {
        base_width
    } else {
        1.0
    };
    if !pressure_enabled {
        return base.max(INK_MIN_WIDTH);
    }
    let mapped = curve.apply(pressure);
    let (min_factor, max_factor) = strength.factor_range();
    let factor = min_factor + (max_factor - min_factor) * mapped;
    let floor_width = (base * min_factor).max(INK_MIN_WIDTH);
    (base * factor).max(floor_width)
}

/// Smooth velocity-based pressure simulator for mouse drawing (`INK-04`).
///
/// Mirrors `PointerHandler` in `src/input/pointer-handler.ts`: slower careful
/// strokes produce slightly firmer pressure (`~0.78`), while swift sweeps taper
/// lighter (`~0.32`) with an exponential moving average (`0.76 * prev + 0.24 * target`).
#[derive(Clone, Copy, Debug)]
pub struct VelocityPressureSimulator {
    pressure: f32,
    last_x: f32,
    last_y: f32,
    last_time_ms: f64,
    initialized: bool,
}

impl Default for VelocityPressureSimulator {
    fn default() -> Self {
        Self {
            pressure: 0.5,
            last_x: 0.0,
            last_y: 0.0,
            last_time_ms: 0.0,
            initialized: false,
        }
    }
}

impl VelocityPressureSimulator {
    /// Resets the simulator at stroke start (`screen_x`, `screen_y`, `time_ms`).
    pub fn reset(&mut self, screen_x: f32, screen_y: f32, time_ms: f64) -> f32 {
        self.pressure = 0.5;
        self.last_x = if screen_x.is_finite() { screen_x } else { 0.0 };
        self.last_y = if screen_y.is_finite() { screen_y } else { 0.0 };
        self.last_time_ms = if time_ms.is_finite() { time_ms } else { 0.0 };
        self.initialized = true;
        self.pressure
    }

    /// Advances velocity-simulated pressure for a new screen-space mouse sample.
    pub fn sample(&mut self, screen_x: f32, screen_y: f32, time_ms: f64) -> f32 {
        if !self.initialized {
            return self.reset(screen_x, screen_y, time_ms);
        }
        let sx = if screen_x.is_finite() {
            screen_x
        } else {
            self.last_x
        };
        let sy = if screen_y.is_finite() {
            screen_y
        } else {
            self.last_y
        };
        let now = if time_ms.is_finite() && time_ms > self.last_time_ms {
            time_ms
        } else {
            self.last_time_ms + 2.0
        };
        let dt = (now - self.last_time_ms).max(2.0) as f32;
        let dist = (sx - self.last_x).hypot(sy - self.last_y);
        let speed = dist / dt; // screen pixels per ms
        let target_p = (0.78 - speed * 0.22).clamp(0.32, 0.80);
        self.pressure = self.pressure * 0.76 + target_p * 0.24;
        self.last_x = sx;
        self.last_y = sy;
        self.last_time_ms = now;
        self.pressure
    }

    #[inline]
    pub fn current(&self) -> f32 {
        self.pressure
    }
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

#[inline]
fn sanitize_ms(now_ms: f64) -> f64 {
    if now_ms.is_finite() && now_ms >= 0.0 {
        now_ms
    } else {
        0.0
    }
}

#[derive(Clone, Copy, Debug)]
struct PendingRelease {
    pointer_id: i64,
    pressure: Option<f32>,
    tilt: Option<(f32, f32)>,
    is_eraser: bool,
    released_at_ms: f64,
}

/// Tracks the currently active local stylus contact and latched palm rejection
/// state so [`super::pressure`] returns real pen pressure during contact and
/// `None` for mouse, hover, zero-pressure lift-off tails, and canceled contacts.
#[derive(Clone, Debug)]
pub struct ContactTracker {
    active_stylus_id: Option<i64>,
    in_contact: bool,
    had_positive_pressure: bool,
    tail_cutoff: bool,
    active_pressure: Option<f32>,
    active_tilt: Option<(f32, f32)>,
    active_is_eraser: bool,
    hover_eraser_id: Option<i64>,
    last_hover_eraser_ms: Option<f64>,
    last_touch_rejected: bool,
    palm_rejection_enabled: bool,
    release_grace_ms: f64,
    pending_release: Option<PendingRelease>,
    pending_rejected_touch_until_ms: Option<f64>,
    active_touch_ids: HashSet<i64>,
    palm: PalmRejectionEngine,
}

impl Default for ContactTracker {
    fn default() -> Self {
        Self {
            active_stylus_id: None,
            in_contact: false,
            had_positive_pressure: false,
            tail_cutoff: false,
            active_pressure: None,
            active_tilt: None,
            active_is_eraser: false,
            hover_eraser_id: None,
            last_hover_eraser_ms: None,
            last_touch_rejected: false,
            palm_rejection_enabled: true,
            release_grace_ms: 0.0,
            pending_release: None,
            pending_rejected_touch_until_ms: None,
            active_touch_ids: HashSet::new(),
            palm: PalmRejectionEngine::default(),
        }
    }
}

impl ContactTracker {
    fn clear_active_contact(&mut self) {
        self.active_stylus_id = None;
        self.in_contact = false;
        self.had_positive_pressure = false;
        self.tail_cutoff = false;
        self.active_pressure = None;
        self.active_tilt = None;
        self.active_is_eraser = false;
    }

    /// Resets all active stylus contact, hover-eraser, and pending release state
    /// (used on window focus loss, explicit cancel, or physical mouse click).
    pub fn clear(&mut self) {
        self.clear_active_contact();
        self.hover_eraser_id = None;
        self.last_hover_eraser_ms = None;
        self.pending_release = None;
    }

    /// Clears only hovering inverted-eraser state when no stylus is actively
    /// in contact (e.g. X11 `SLAVE_SWITCH` to a physical mouse/touchpad),
    /// without disturbing active pen contact or palm rejection latches.
    pub fn clear_hover_eraser(&mut self) {
        if !self.is_in_contact() {
            self.hover_eraser_id = None;
            self.last_hover_eraser_ms = None;
        }
    }

    /// Resets both active stylus contact and palm rejection latches while
    /// preserving configuration switches (`palm_rejection_enabled`, `release_grace_ms`).
    pub fn reset_all(&mut self) {
        self.clear();
        self.last_touch_rejected = false;
        self.pending_rejected_touch_until_ms = None;
        self.active_touch_ids.clear();
        self.palm.reset();
    }

    /// Enables or disables palm rejection classification and latching.
    ///
    /// Disabling immediately clears any active palm latches so touch events
    /// are no longer suppressed.
    pub fn set_palm_rejection_enabled(&mut self, enabled: bool) {
        self.palm_rejection_enabled = enabled;
        if !enabled {
            self.last_touch_rejected = false;
            self.pending_rejected_touch_until_ms = None;
            self.palm.clear_rejected_touches();
        }
    }

    /// Returns whether palm rejection is enabled.
    #[inline]
    pub fn palm_rejection_enabled(&self) -> bool {
        self.palm_rejection_enabled
    }

    /// Configures an optional async release grace window in milliseconds
    /// (default `0.0`, enabled on Linux X11 to mitigate XI2/GPUI queue races).
    pub fn set_release_grace_ms(&mut self, grace_ms: f64) {
        self.release_grace_ms = if grace_ms.is_finite() && grace_ms > 0.0 {
            grace_ms
        } else {
            0.0
        };
        if self.release_grace_ms == 0.0 {
            self.pending_release = None;
            self.pending_rejected_touch_until_ms = None;
        }
    }

    /// Returns the configured async release grace window in milliseconds.
    #[inline]
    pub fn release_grace_ms(&self) -> f64 {
        self.release_grace_ms
    }

    /// Processes a new pointer/stylus event without explicit pointer ID or clock.
    pub fn on_sample(&mut self, sample: StylusSample) {
        self.on_sample_at(sample, 1, 0.0);
    }

    /// Processes a pointer/stylus/touch event with `pointer_id` and monotonic `now_ms`.
    ///
    /// Returns `true` when a touch event belongs to a palm-rejected contact
    /// (including its lift/cancel event so OS layers can suppress mouse
    /// promotion for the entire rejected contact lifetime).
    pub fn on_sample_at(&mut self, sample: StylusSample, pointer_id: i64, now_ms: f64) -> bool {
        let now = sanitize_ms(now_ms);

        if sample.source == PointerSource::Touch {
            if !self.palm_rejection_enabled {
                match sample.phase {
                    ContactPhase::Down | ContactPhase::Move => {
                        if pointer_id >= 0 {
                            self.active_touch_ids.insert(pointer_id);
                        }
                        if matches!(sample.phase, ContactPhase::Down) && !self.is_in_contact() {
                            self.hover_eraser_id = None;
                            self.last_hover_eraser_ms = None;
                            self.pending_release = None;
                        }
                    }
                    ContactPhase::Up | ContactPhase::Cancel => {
                        if pointer_id >= 0 {
                            self.active_touch_ids.remove(&pointer_id);
                        }
                    }
                    ContactPhase::Hover => {}
                }
                self.last_touch_rejected = false;
                return false;
            }

            let was_rejected = self.palm.is_touch_rejected(pointer_id);
            let rejected =
                self.palm
                    .register_pointer(PointerSource::Touch, sample.phase, pointer_id, now);
            match sample.phase {
                ContactPhase::Down | ContactPhase::Move => {
                    if pointer_id >= 0 {
                        self.active_touch_ids.insert(pointer_id);
                    }
                    if rejected {
                        self.last_touch_rejected = true;
                        self.pending_rejected_touch_until_ms = None;
                    } else {
                        self.last_touch_rejected = self.has_active_rejected_touch();
                        if !self.last_touch_rejected {
                            self.pending_rejected_touch_until_ms = None;
                        }
                        if !self.is_in_contact() {
                            self.hover_eraser_id = None;
                            self.last_hover_eraser_ms = None;
                            self.pending_release = None;
                        }
                    }
                    return rejected;
                }
                ContactPhase::Up | ContactPhase::Cancel => {
                    if pointer_id >= 0 {
                        self.active_touch_ids.remove(&pointer_id);
                    }
                    // Never wipe an active owning stylus when a touch lifts or cancels.
                    if self.is_in_contact() {
                        self.last_touch_rejected = false;
                        self.pending_rejected_touch_until_ms = None;
                    } else {
                        self.last_touch_rejected = self.has_active_rejected_touch();
                        if was_rejected && self.release_grace_ms > 0.0 {
                            self.pending_rejected_touch_until_ms =
                                Some(now + self.release_grace_ms);
                        } else if !self.last_touch_rejected {
                            self.pending_rejected_touch_until_ms = None;
                        }
                    }
                    return was_rejected;
                }
                ContactPhase::Hover => {
                    if rejected {
                        self.last_touch_rejected = true;
                    }
                    return rejected;
                }
            }
        }

        if !sample.source.is_stylus() {
            match sample.phase {
                ContactPhase::Down => {
                    // Explicit physical mouse click switches cleanly to mouse fallback.
                    self.clear();
                    self.last_touch_rejected = false;
                    self.pending_rejected_touch_until_ms = None;
                }
                ContactPhase::Move => {
                    // Unrelated mouse motion / synthetic WM_MOUSEMOVE must not
                    // interrupt an actively pressed owning stylus.
                    if !self.is_in_contact() {
                        self.hover_eraser_id = None;
                        self.last_hover_eraser_ms = None;
                        self.pending_release = None;
                        self.last_touch_rejected = false;
                        self.pending_rejected_touch_until_ms = None;
                    }
                }
                ContactPhase::Hover => {
                    if !self.is_in_contact()
                        && let Some(last_hover) = self.last_hover_eraser_ms
                        && now >= last_hover
                        && (now - last_hover) > PEN_HOVER_WINDOW_MS
                    {
                        self.hover_eraser_id = None;
                        self.last_hover_eraser_ms = None;
                    }
                }
                ContactPhase::Up | ContactPhase::Cancel => {}
            }
            return false;
        }

        // Stylus event: update palm rejection and immediately reject any
        // already-down touch contacts when a pressed stylus goes down.
        if self.palm_rejection_enabled
            && matches!(sample.phase, ContactPhase::Down)
            && !self.active_touch_ids.is_empty()
        {
            let ids: Vec<i64> = self.active_touch_ids.iter().copied().collect();
            self.palm.reject_touch_ids(ids);
        }
        let _ = self
            .palm
            .register_pointer(sample.source, sample.phase, pointer_id, now);

        let normalized_pressure = sample.pressure.and_then(normalize_pressure);
        let normalized_tilt = sample
            .tilt
            .and_then(|(tx, ty)| Some((normalize_tilt_deg(tx)?, normalize_tilt_deg(ty)?)));

        match sample.phase {
            ContactPhase::Hover => {
                // Only the owning stylus ID may end an active contact by returning to hover.
                if self.active_stylus_id == Some(pointer_id) {
                    let should_grace = self.release_grace_ms > 0.0
                        && !self.tail_cutoff
                        && (self.had_positive_pressure || self.active_is_eraser);
                    if should_grace {
                        self.pending_release = Some(PendingRelease {
                            pointer_id,
                            pressure: self.active_pressure,
                            tilt: self.active_tilt,
                            is_eraser: self.active_is_eraser
                                || sample.source == PointerSource::StylusEraser,
                            released_at_ms: now,
                        });
                    }
                    self.clear_active_contact();
                }

                if !self.is_in_contact() {
                    if let Some(pending) = self.pending_release {
                        let same_device_and_mode = pending.pointer_id == pointer_id
                            && pending.is_eraser == (sample.source == PointerSource::StylusEraser);
                        if !same_device_and_mode {
                            self.pending_release = None;
                        }
                    }

                    // Track inverted stylus hover eraser before contact (`state.rs:512`).
                    if sample.source == PointerSource::StylusEraser {
                        self.hover_eraser_id = Some(pointer_id);
                        self.last_hover_eraser_ms = Some(now);
                    } else {
                        self.hover_eraser_id = None;
                        self.last_hover_eraser_ms = None;
                    }

                    // Keep global palm rejection intact while any rejected touch
                    // remains down during stylus hover (`state.rs:413`).
                    self.last_touch_rejected = self.has_active_rejected_touch();
                }
            }
            ContactPhase::Up | ContactPhase::Cancel => {
                if self.hover_eraser_id == Some(pointer_id) {
                    self.hover_eraser_id = None;
                    self.last_hover_eraser_ms = None;
                }

                if self.active_stylus_id == Some(pointer_id) {
                    let should_grace = matches!(sample.phase, ContactPhase::Up)
                        && self.release_grace_ms > 0.0
                        && !self.tail_cutoff
                        && (self.had_positive_pressure || self.active_is_eraser);
                    if should_grace {
                        self.pending_release = Some(PendingRelease {
                            pointer_id,
                            pressure: self.active_pressure,
                            tilt: self.active_tilt,
                            is_eraser: self.active_is_eraser
                                || sample.source == PointerSource::StylusEraser,
                            released_at_ms: now,
                        });
                    } else {
                        self.pending_release = None;
                    }
                    self.clear_active_contact();
                } else if matches!(sample.phase, ContactPhase::Cancel)
                    && self
                        .pending_release
                        .is_some_and(|pending| pending.pointer_id == pointer_id)
                {
                    self.pending_release = None;
                }

                if !self.is_in_contact() {
                    self.last_touch_rejected = self.has_active_rejected_touch();
                }
            }
            ContactPhase::Down => {
                self.pending_release = None;
                self.pending_rejected_touch_until_ms = None;
                self.hover_eraser_id = None;
                self.last_hover_eraser_ms = None;
                self.active_stylus_id = Some(pointer_id);
                self.in_contact = true;
                self.tail_cutoff = false;
                self.active_is_eraser = sample.source == PointerSource::StylusEraser;
                self.active_tilt = normalized_tilt;
                // A valid stylus contact must never be blocked by a resting palm.
                self.last_touch_rejected = false;

                match normalized_pressure {
                    Some(p) if p > ZERO_PRESSURE_EPSILON => {
                        self.had_positive_pressure = true;
                        self.active_pressure = Some(p);
                    }
                    Some(_) | None => {
                        // Some digitizers emit a transient `0.0` right at nib
                        // touch-down before pressure ramps up on the next packet.
                        // Keep contact open without emitting a zero-pressure tail.
                        self.had_positive_pressure = false;
                        self.active_pressure = None;
                    }
                }
            }
            ContactPhase::Move => {
                // Only the owning stylus ID may mutate or cut off active contact.
                if self.active_stylus_id != Some(pointer_id) {
                    return false;
                }
                if !self.in_contact || self.tail_cutoff {
                    // Ignore hover moves or post-tail packets until next Down.
                    self.active_pressure = None;
                    return false;
                }

                // Active valid stylus motion must never be blocked by a resting palm.
                self.last_touch_rejected = false;
                self.pending_rejected_touch_until_ms = None;
                self.active_is_eraser = sample.source == PointerSource::StylusEraser;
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
                        self.active_is_eraser = false;
                        self.pending_release = None;
                        self.last_touch_rejected = self.has_active_rejected_touch();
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

        false
    }

    /// Marks stylus leave/out for palm rejection tracking.
    ///
    /// Only the owning stylus ID may clear active contact/pressure or its own
    /// hover-eraser / pending-release state; unrelated touch, mouse, or secondary
    /// stylus leaves never interrupt an active stylus stroke.
    pub fn on_stylus_leave(&mut self, pointer_id: i64) {
        if self.active_stylus_id == Some(pointer_id) {
            self.palm.release_stylus(pointer_id);
            self.clear_active_contact();
        } else {
            self.palm.on_stylus_leave(pointer_id);
        }
        if self.hover_eraser_id == Some(pointer_id) {
            self.hover_eraser_id = None;
            self.last_hover_eraser_ms = None;
        }
        if self
            .pending_release
            .is_some_and(|pending| pending.pointer_id == pointer_id)
        {
            self.pending_release = None;
        }
        if !self.is_in_contact() {
            self.last_touch_rejected = self.has_active_rejected_touch();
        }
    }

    /// Cleans up a touch pointer that left the window/digitizer without ever
    /// disturbing an active stylus contact.
    ///
    /// Returns `true` if `pointer_id` was latched as a rejected palm touch.
    pub fn on_touch_leave(&mut self, pointer_id: i64) -> bool {
        if pointer_id >= 0 {
            self.active_touch_ids.remove(&pointer_id);
        }
        let was_rejected = self.palm.remove_rejected_touch(pointer_id);
        if !self.is_in_contact() {
            self.last_touch_rejected = self.has_active_rejected_touch();
        }
        self.palm_rejection_enabled && was_rejected
    }

    #[inline]
    fn active_pending_release(&self, now_ms: f64) -> Option<PendingRelease> {
        let pending = self.pending_release?;
        if self.release_grace_ms <= 0.0 || !now_ms.is_finite() {
            return None;
        }
        if now_ms >= pending.released_at_ms
            && (now_ms - pending.released_at_ms) <= self.release_grace_ms
        {
            Some(pending)
        } else {
            None
        }
    }

    /// Returns the pointer ID currently owning active stylus contact, if any.
    #[inline]
    pub fn owning_stylus_id(&self) -> Option<i64> {
        if self.is_in_contact() {
            self.active_stylus_id
        } else {
            None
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

    /// Returns active positive stylus pressure at monotonic timestamp `now_ms`,
    /// honoring any configured async release grace window.
    #[inline]
    pub fn pressure_at(&self, now_ms: f64) -> Option<f32> {
        if self.in_contact && !self.tail_cutoff {
            self.active_pressure
        } else {
            self.active_pending_release(now_ms).and_then(|p| p.pressure)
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

    /// Returns active stylus tilt at monotonic timestamp `now_ms`, honoring any
    /// configured async release grace window.
    #[inline]
    pub fn tilt_at(&self, now_ms: f64) -> Option<(f32, f32)> {
        if self.in_contact && !self.tail_cutoff {
            self.active_tilt
        } else {
            self.active_pending_release(now_ms).and_then(|p| p.tilt)
        }
    }

    /// Returns whether the active stylus contact or hovering inverted stylus is an eraser.
    #[inline]
    pub fn is_eraser(&self) -> bool {
        if self.in_contact && !self.tail_cutoff {
            self.active_is_eraser
        } else {
            self.hover_eraser_id.is_some()
        }
    }

    /// Returns whether the active stylus contact, hovering inverted stylus, or
    /// pending async release grace at `now_ms` represents an eraser.
    #[inline]
    pub fn is_eraser_at(&self, now_ms: f64) -> bool {
        if self.in_contact && !self.tail_cutoff {
            self.active_is_eraser
        } else if self.hover_eraser_id.is_some() {
            true
        } else {
            self.active_pending_release(now_ms)
                .is_some_and(|p| p.is_eraser)
        }
    }

    /// Returns true if a stylus contact is currently active.
    #[inline]
    pub fn is_in_contact(&self) -> bool {
        self.in_contact && !self.tail_cutoff
    }

    /// Returns true if any touch contact is currently latched as a rejected palm.
    #[inline]
    pub fn has_active_rejected_touch(&self) -> bool {
        self.palm_rejection_enabled && self.palm.has_rejected_touches()
    }

    #[inline]
    fn has_active_accepted_touch(&self) -> bool {
        self.active_touch_ids
            .iter()
            .any(|&id| !self.palm.is_touch_rejected(id))
    }

    /// Returns `true` when an OS-promoted touch mouse message arriving at
    /// `now_ms` should be suppressed by palm rejection.
    pub fn should_suppress_promoted_touch_at(&self, now_ms: f64) -> bool {
        if !self.palm_rejection_enabled {
            return false;
        }
        if self.palm.has_rejected_touches() || self.last_touch_rejected {
            return true;
        }
        self.palm.should_reject_new_touch_at(now_ms) && !self.has_active_accepted_touch()
    }

    /// Returns true if the global palm guard is active (the most recent event
    /// was a rejected touch, or a rejected touch remains resting while no
    /// stylus is actively in contact).
    #[inline]
    pub fn is_last_touch_palm_rejected(&self) -> bool {
        self.palm_rejection_enabled && self.last_touch_rejected
    }

    /// Returns true if the global palm guard is active at monotonic timestamp
    /// `now_ms`, honoring any short async grace window after a quick rejected
    /// palm tap on Linux X11.
    #[inline]
    pub fn is_last_touch_palm_rejected_at(&self, now_ms: f64) -> bool {
        if !self.palm_rejection_enabled {
            return false;
        }
        if self.last_touch_rejected {
            return true;
        }
        if !self.is_in_contact()
            && self.release_grace_ms > 0.0
            && now_ms.is_finite()
            && let Some(until_ms) = self.pending_rejected_touch_until_ms
        {
            return now_ms <= until_ms;
        }
        false
    }

    /// Returns true if any stylus is currently pressed or hovering.
    #[inline]
    pub fn has_active_pen(&self) -> bool {
        self.palm.has_active_pen()
    }

    /// Returns true if `pointer_id` is latched as a rejected palm.
    #[inline]
    pub fn is_touch_rejected(&self, pointer_id: i64) -> bool {
        self.palm_rejection_enabled && self.palm.is_touch_rejected(pointer_id)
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
    fn pressure_curves_and_strengths_order_monotonically() {
        for strength in PressureStrength::ALL {
            for curve in PressureCurve::ALL {
                let w_low = calculate_stroke_width(4.0, 0.1, curve, true, strength);
                let w_mid = calculate_stroke_width(4.0, 0.5, curve, true, strength);
                let w_high = calculate_stroke_width(4.0, 1.0, curve, true, strength);
                assert!(w_low < w_mid && w_mid < w_high);
                assert!(w_low >= INK_MIN_WIDTH);
            }
        }
        // At mid-pressure (0.5): Soft > Linear > Firm > Exponential.
        let p = 0.5;
        assert!(PressureCurve::Soft.apply(p) > PressureCurve::Linear.apply(p));
        assert!(PressureCurve::Linear.apply(p) > PressureCurve::Firm.apply(p));
        assert!(PressureCurve::Firm.apply(p) > PressureCurve::Exponential.apply(p));

        // Disabled pressure returns exact base width (floored at INK_MIN_WIDTH).
        assert!(
            (calculate_stroke_width(
                4.0,
                0.1,
                PressureCurve::Soft,
                false,
                PressureStrength::Strong
            ) - 4.0)
                .abs()
                < 1e-6
        );
    }

    #[test]
    fn velocity_pressure_simulator_tapers_on_fast_sweeps_and_stays_bounded() {
        let mut sim = VelocityPressureSimulator::default();
        assert!((sim.reset(0.0, 0.0, 0.0) - 0.5).abs() < 1e-6);

        // Slow motion increases pressure toward ~0.78.
        let mut slow_p = 0.5;
        for step in 1..=20 {
            slow_p = sim.sample(step as f32 * 0.4, 0.0, step as f64 * 16.0);
        }
        assert!(slow_p > 0.65 && slow_p <= 0.80, "slow_p={slow_p}");

        // Fast sweep tapers pressure down toward ~0.32.
        let mut fast_p = slow_p;
        for step in 1..=20 {
            fast_p = sim.sample(8.0 + step as f32 * 60.0, 0.0, 320.0 + step as f64 * 8.0);
        }
        assert!(
            fast_p < slow_p && (0.32..=0.50).contains(&fast_p),
            "fast_p={fast_p}"
        );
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

        // Unrelated mouse motion/hover/up during active stylus contact must not
        // interrupt active pressure, whereas an explicit physical mouse click
        // switches cleanly to mouse fallback.
        tracker.on_sample_at(
            StylusSample {
                source: PointerSource::StylusPen,
                phase: ContactPhase::Down,
                pressure: Some(0.5),
                tilt: None,
            },
            1,
            100.0,
        );
        tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Mouse,
                phase: ContactPhase::Move,
                pressure: None,
                tilt: None,
            },
            0,
            105.0,
        );
        assert_eq!(tracker.pressure(), Some(0.5));
        tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Mouse,
                phase: ContactPhase::Down,
                pressure: None,
                tilt: None,
            },
            0,
            110.0,
        );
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

    #[test]
    fn contact_tracker_rejects_palm_touch_without_dropping_active_pen() {
        let mut tracker = ContactTracker::default();
        assert!(!tracker.on_sample_at(
            StylusSample {
                source: PointerSource::StylusPen,
                phase: ContactPhase::Down,
                pressure: Some(0.6),
                tilt: Some((5.0, -5.0)),
            },
            1,
            100.0,
        ));
        // Palm lands while stylus is actively drawing.
        assert!(tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Touch,
                phase: ContactPhase::Down,
                pressure: None,
                tilt: None,
            },
            50,
            120.0,
        ));
        assert!(tracker.is_last_touch_palm_rejected());
        assert!(tracker.is_touch_rejected(50));
        // Active stylus contact MUST survive the rejected palm touch intact!
        assert_eq!(tracker.pressure(), Some(0.6));
        assert_eq!(tracker.tilt(), Some((5.0, -5.0)));
    }
}
