//! Latched palm rejection heuristics engine.
//!
//! Faithful Rust port of `src/input/palm-rejection.ts`:
//! - Latches palm classification per touch `pointer_id` for its entire contact
//!   lifetime whenever a stylus is active, hovering (`320 ms` window), or
//!   recently lifted (`650 ms` cooldown).
//! - Immediately rejects already-down touch contacts on pen-down via
//!   [`PalmRejectionEngine::reject_touch_ids`].
//! - Clears stale stylus hover presence after `2000 ms` if a driver missed
//!   proximity-out so subsequent fingertip panning/touch is never permanently
//!   blocked.

use std::collections::HashSet;

use super::state::{ContactPhase, PointerSource};

/// Reject touch contacts landing within 650 ms of active stylus drawing.
pub const PEN_ACTIVE_COOLDOWN_MS: f64 = 650.0;
/// Reject resting palm while a stylus hovers above the digitizer (320 ms window).
pub const PEN_HOVER_WINDOW_MS: f64 = 320.0;
/// Expire stale hover presence if proximity-out was missed (2000 ms).
pub const STALE_HOVER_EXPIRY_MS: f64 = 2000.0;

/// Stateful, deterministic (caller-timestamped) latched palm rejection engine.
#[derive(Clone, Debug, Default)]
pub struct PalmRejectionEngine {
    last_pen_activity_ms: Option<f64>,
    last_pen_hover_ms: Option<f64>,
    active_stylus_ids: HashSet<i64>,
    pen_present_ids: HashSet<i64>,
    rejected_touch_ids: HashSet<i64>,
}

impl PalmRejectionEngine {
    /// Registers a pointer event at monotonic timestamp `now_ms`.
    ///
    /// Returns `true` when this event is a **rejected palm touch** and should be
    /// ignored by drawing, scrolling, and gesture handlers.
    pub fn register_pointer(
        &mut self,
        source: PointerSource,
        phase: ContactPhase,
        pointer_id: i64,
        now_ms: f64,
    ) -> bool {
        let now = if now_ms.is_finite() && now_ms >= 0.0 {
            now_ms
        } else {
            0.0
        };

        if source.is_stylus() {
            match phase {
                ContactPhase::Up | ContactPhase::Cancel => {
                    if pointer_id >= 0 {
                        self.active_stylus_ids.remove(&pointer_id);
                        self.pen_present_ids.remove(&pointer_id);
                    }
                    self.last_pen_activity_ms = Some(now);
                    self.last_pen_hover_ms = Some(now);
                }
                ContactPhase::Down | ContactPhase::Move => {
                    if pointer_id >= 0 {
                        self.pen_present_ids.insert(pointer_id);
                        self.active_stylus_ids.insert(pointer_id);
                    }
                    self.last_pen_activity_ms = Some(now);
                    self.last_pen_hover_ms = Some(now);
                }
                ContactPhase::Hover => {
                    if pointer_id >= 0 {
                        // Some drivers return to hover without sending a tip-up.
                        self.active_stylus_ids.remove(&pointer_id);
                        self.pen_present_ids.insert(pointer_id);
                    }
                    self.last_pen_hover_ms = Some(now);
                }
            }
            return false;
        }

        if source == PointerSource::Touch {
            if matches!(phase, ContactPhase::Up | ContactPhase::Cancel) {
                if pointer_id >= 0 {
                    self.rejected_touch_ids.remove(&pointer_id);
                }
                return false;
            }

            // Latched palm stays rejected for its entire contact lifetime, even
            // if the post-stroke cooldown elapses while the palm still rests.
            if pointer_id >= 0 && self.rejected_touch_ids.contains(&pointer_id) {
                return true;
            }

            // A missed proximity-out must not permanently suppress touch.
            if self.active_stylus_ids.is_empty()
                && let Some(last_hover) = self.last_pen_hover_ms
                && now - last_hover > STALE_HOVER_EXPIRY_MS
            {
                self.pen_present_ids.clear();
            }

            let within_active = self
                .last_pen_activity_ms
                .is_some_and(|t| now >= t && (now - t) < PEN_ACTIVE_COOLDOWN_MS);
            let within_hover = self
                .last_pen_hover_ms
                .is_some_and(|t| now >= t && (now - t) < PEN_HOVER_WINDOW_MS);

            let rejected = self.has_active_pen() || within_active || within_hover;
            if rejected && pointer_id >= 0 {
                self.rejected_touch_ids.insert(pointer_id);
            }
            return rejected;
        }

        false
    }

    /// Marks stylus proximity leave/out without releasing an actively pressed tip.
    pub fn on_stylus_leave(&mut self, pointer_id: i64) {
        if pointer_id >= 0 && !self.active_stylus_ids.contains(&pointer_id) {
            self.pen_present_ids.remove(&pointer_id);
        }
    }

    /// Releases a stylus from both active-contact and hover-presence sets when
    /// an owning stylus leaves the digitizer/window.
    pub fn release_stylus(&mut self, pointer_id: i64) {
        if pointer_id >= 0 {
            self.active_stylus_ids.remove(&pointer_id);
            self.pen_present_ids.remove(&pointer_id);
        }
    }

    /// Returns `true` when `pointer_id` is latched as a palm until it lifts.
    #[inline]
    pub fn is_touch_rejected(&self, pointer_id: i64) -> bool {
        pointer_id >= 0 && self.rejected_touch_ids.contains(&pointer_id)
    }

    /// Returns `true` while any touch pointer is currently latched as a palm.
    #[inline]
    pub fn has_rejected_touches(&self) -> bool {
        !self.rejected_touch_ids.is_empty()
    }

    /// Unlatches `pointer_id` on touch leave/end and returns whether it had been
    /// latched as a rejected palm.
    pub fn remove_rejected_touch(&mut self, pointer_id: i64) -> bool {
        pointer_id >= 0 && self.rejected_touch_ids.remove(&pointer_id)
    }

    /// Clears all currently latched touch rejections (e.g. when palm rejection
    /// is disabled by the user).
    pub fn clear_rejected_touches(&mut self) {
        self.rejected_touch_ids.clear();
    }

    /// Evaluates without mutating state whether a newly arriving touch at
    /// `now_ms` would be classified as a palm (pen active, hovering, or within
    /// cooldown).
    pub fn should_reject_new_touch_at(&self, now_ms: f64) -> bool {
        let now = if now_ms.is_finite() && now_ms >= 0.0 {
            now_ms
        } else {
            0.0
        };

        let hover_active = !self.pen_present_ids.is_empty()
            && (!self.active_stylus_ids.is_empty()
                || self
                    .last_pen_hover_ms
                    .is_none_or(|t| now < t || (now - t) <= STALE_HOVER_EXPIRY_MS));
        let pen_active = !self.active_stylus_ids.is_empty() || hover_active;
        let within_active = self
            .last_pen_activity_ms
            .is_some_and(|t| now >= t && (now - t) < PEN_ACTIVE_COOLDOWN_MS);
        let within_hover = self
            .last_pen_hover_ms
            .is_some_and(|t| now >= t && (now - t) < PEN_HOVER_WINDOW_MS);
        pen_active || within_active || within_hover
    }

    /// Force-rejects already-down touch contacts for their full lifetime.
    ///
    /// Invoked the instant a pressed stylus goes down so a palm that landed
    /// moments earlier can never resume interfering.
    pub fn reject_touch_ids(&mut self, pointer_ids: impl IntoIterator<Item = i64>) {
        for id in pointer_ids {
            if id >= 0 {
                self.rejected_touch_ids.insert(id);
            }
        }
    }

    /// Returns `true` while any stylus is pressed or hovering over the surface.
    #[inline]
    pub fn has_active_pen(&self) -> bool {
        !self.active_stylus_ids.is_empty() || !self.pen_present_ids.is_empty()
    }

    /// Clears all tracked stylus and latched touch state.
    pub fn reset(&mut self) {
        self.last_pen_activity_ms = None;
        self.last_pen_hover_ms = None;
        self.active_stylus_ids.clear();
        self.pen_present_ids.clear();
        self.rejected_touch_ids.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latched_palm_stays_rejected_after_cooldown_until_lift() {
        let mut engine = PalmRejectionEngine::default();

        // Stylus down and up at t = 1000..1100 ms.
        assert!(!engine.register_pointer(PointerSource::StylusPen, ContactPhase::Down, 1, 1000.0));
        assert!(!engine.register_pointer(PointerSource::StylusPen, ContactPhase::Up, 1, 1100.0));

        // Palm touch lands during 650 ms post-pen cooldown (t = 1300 ms).
        assert!(engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 42, 1300.0));
        assert!(engine.is_touch_rejected(42));

        // Even 2 seconds later while the same palm stays down, it MUST remain latched.
        assert!(engine.register_pointer(PointerSource::Touch, ContactPhase::Move, 42, 3500.0));
        assert!(engine.is_touch_rejected(42));

        // Lifting the touch unlatches its pointer ID.
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Up, 42, 3600.0));
        assert!(!engine.is_touch_rejected(42));

        // A fresh fingertip touch after cooldown is accepted.
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 43, 3700.0));
    }

    #[test]
    fn hover_window_and_stale_hover_expiry_work_deterministically() {
        let mut engine = PalmRejectionEngine::default();

        // Pen hovers at t = 500 ms.
        assert!(!engine.register_pointer(PointerSource::StylusPen, ContactPhase::Hover, 7, 500.0));
        assert!(engine.has_active_pen());

        // Touch landing while pen hovers is rejected and latched.
        assert!(engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 10, 600.0));
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Up, 10, 650.0));

        // Explicit leave clears presence, but 320 ms hover cooldown still protects briefly.
        engine.on_stylus_leave(7);
        assert!(!engine.has_active_pen());
        assert!(engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 11, 700.0));
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Up, 11, 720.0));

        // After 320 ms hover window passes, clean touch is allowed.
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 12, 900.0));

        // Missed proximity-out (still in pen_present_ids) expires after 2000 ms.
        assert!(!engine.register_pointer(PointerSource::StylusPen, ContactPhase::Hover, 8, 1000.0));
        assert!(engine.has_active_pen());
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 13, 3100.0));
        assert!(!engine.has_active_pen());
    }

    #[test]
    fn pen_down_force_rejects_already_down_touch_contacts() {
        let mut engine = PalmRejectionEngine::default();
        // Palm lands before stylus approaches: initially accepted.
        assert!(!engine.register_pointer(PointerSource::Touch, ContactPhase::Down, 99, 100.0));
        assert!(!engine.is_touch_rejected(99));

        // Stylus goes down -> caller force-rejects active touch IDs.
        engine.reject_touch_ids([99]);
        assert!(!engine.register_pointer(PointerSource::StylusPen, ContactPhase::Down, 2, 120.0));
        assert!(engine.is_touch_rejected(99));
        assert!(engine.register_pointer(PointerSource::Touch, ContactPhase::Move, 99, 150.0));

        // Mouse input is never rejected as a palm.
        assert!(!engine.register_pointer(PointerSource::Mouse, ContactPhase::Down, 0, 160.0));
    }
}
