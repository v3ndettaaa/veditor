//! Causal, zoom-invariant One-Euro stroke filter (`INK-02`).
//!
//! Faithful Rust port of `OneEuroStrokeFilter` from `src/annotations/ink-engine.ts`:
//! - Eliminates digitizer tremor and pixel staircases on slow writing.
//! - Raises cutoff adaptively during fast sweeps so ink stays glued to the nib.
//! - Scales velocity by viewport `zoom` so writing feels identical at 50%..800%.
//! - Strictly causal: settled points never shift retroactively on lift.

use std::f64::consts::PI;

use super::geometry::StrokePoint;
use super::settings::SmoothingPreset;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OneEuroParams {
    pub min_cutoff: f64,
    pub beta: f64,
    pub d_cutoff: f64,
}

pub fn resolve_one_euro_params(smoothing: SmoothingPreset) -> Option<OneEuroParams> {
    match smoothing {
        SmoothingPreset::None => None,
        SmoothingPreset::Subtle => Some(OneEuroParams {
            min_cutoff: 2.6,
            beta: 0.042,
            d_cutoff: 1.15,
        }),
        SmoothingPreset::Medium => Some(OneEuroParams {
            min_cutoff: 1.25,
            beta: 0.024,
            d_cutoff: 0.95,
        }),
        SmoothingPreset::High => Some(OneEuroParams {
            min_cutoff: 0.72,
            beta: 0.012,
            d_cutoff: 0.80,
        }),
    }
}

#[inline]
fn smoothing_alpha(cutoff_hz: f64, dt_sec: f64) -> f64 {
    let tau = 1.0 / (2.0 * PI * cutoff_hz.max(0.01));
    1.0 / (1.0 + tau / dt_sec.max(1e-4))
}

/// Stateful, causal One-Euro filter for `(x, y, pressure)`.
#[derive(Clone, Debug)]
pub struct OneEuroStrokeFilter {
    initialized: bool,
    x: f64,
    y: f64,
    dx: f64,
    dy: f64,
    pressure: f64,
    last_time_ms: f64,
    params: Option<OneEuroParams>,
}

impl Default for OneEuroStrokeFilter {
    fn default() -> Self {
        Self::new(SmoothingPreset::Subtle)
    }
}

impl OneEuroStrokeFilter {
    pub fn new(smoothing: SmoothingPreset) -> Self {
        Self {
            initialized: false,
            x: 0.0,
            y: 0.0,
            dx: 0.0,
            dy: 0.0,
            pressure: 0.5,
            last_time_ms: 0.0,
            params: resolve_one_euro_params(smoothing),
        }
    }

    pub fn reset(&mut self, smoothing: SmoothingPreset) {
        self.initialized = false;
        self.x = 0.0;
        self.y = 0.0;
        self.dx = 0.0;
        self.dy = 0.0;
        self.pressure = 0.5;
        self.last_time_ms = 0.0;
        self.params = resolve_one_euro_params(smoothing);
    }

    /// Synchronizes the filter's internal pressure state when an initial
    /// transient `0.0` touch-down ramps into the first positive stylus sample.
    pub fn set_pressure(&mut self, pressure: f32) {
        if pressure.is_finite() {
            self.pressure = f64::from(pressure.clamp(0.02, 1.0));
        }
    }

    /// Filters one incoming page-space sample at monotonic timestamp `time_ms`
    /// and viewport `zoom`.
    pub fn filter(
        &mut self,
        x: f32,
        y: f32,
        pressure: f32,
        time_ms: f64,
        zoom: f32,
        tilt: Option<(f32, f32)>,
    ) -> StrokePoint {
        let safe_p = if pressure.is_finite() {
            f64::from(pressure.clamp(0.02, 1.0))
        } else {
            0.5
        };
        let safe_time = if time_ms.is_finite() && time_ms > 0.0 {
            time_ms
        } else {
            self.last_time_ms + 8.0
        };
        let x64 = f64::from(x);
        let y64 = f64::from(y);

        if !self.initialized {
            self.initialized = true;
            self.x = x64;
            self.y = y64;
            self.dx = 0.0;
            self.dy = 0.0;
            self.pressure = safe_p;
            self.last_time_ms = safe_time;
            return StrokePoint {
                x,
                y,
                pressure: safe_p as f32,
                tilt_x: tilt.map(|t| t.0),
                tilt_y: tilt.map(|t| t.1),
                time_ms: safe_time,
            };
        }

        let dt_ms = (safe_time - self.last_time_ms).clamp(1.5, 60.0);
        let dt_sec = dt_ms * 0.001;
        self.last_time_ms = safe_time;

        let eff_zoom = f64::from(if zoom.is_finite() {
            zoom.max(0.25)
        } else {
            1.0
        });
        let raw_dx = (x64 - self.x) * eff_zoom;
        let raw_dy = (y64 - self.y) * eff_zoom;
        let raw_dist_page = (x64 - self.x).hypot(y64 - self.y);

        // Smooth liquid pressure low-pass with gentle arc-length slope damping
        // to suppress chalky width jitter while keeping expressive tapers.
        let p_alpha = smoothing_alpha(6.2, dt_sec);
        let mut next_p = self.pressure + p_alpha * (safe_p - self.pressure);
        let max_p_delta = (raw_dist_page * 0.11).max(0.018);
        next_p = next_p.clamp(self.pressure - max_p_delta, self.pressure + max_p_delta);
        self.pressure = next_p;

        let Some(params) = self.params else {
            self.x = x64;
            self.y = y64;
            return StrokePoint {
                x,
                y,
                pressure: next_p as f32,
                tilt_x: tilt.map(|t| t.0),
                tilt_y: tilt.map(|t| t.1),
                time_ms: safe_time,
            };
        };

        let vx = raw_dx / dt_sec;
        let vy = raw_dy / dt_sec;
        let a_d = smoothing_alpha(params.d_cutoff, dt_sec);
        self.dx += a_d * (vx - self.dx);
        self.dy += a_d * (vy - self.dy);

        let speed_screen_px_per_sec = self.dx.hypot(self.dy);
        let cutoff = params.min_cutoff + params.beta * speed_screen_px_per_sec;
        let a_pos = smoothing_alpha(cutoff, dt_sec);

        let mut fx = self.x + a_pos * (x64 - self.x);
        let mut fy = self.y + a_pos * (y64 - self.y);

        // Speed-adaptive spatial lag clamp: smoother stabilization during slow
        // writing, tighter tracking during fast sweeps without rubber-banding.
        let lag_dx = x64 - fx;
        let lag_dy = y64 - fy;
        let lag_dist_screen = lag_dx.hypot(lag_dy) * eff_zoom;
        let inst_speed = vx.hypot(vy);
        let speed_t = ((speed_screen_px_per_sec.max(inst_speed) - 280.0) / 900.0).clamp(0.0, 1.0);
        let (slow_lag_px, fast_lag_px) = if params.min_cutoff <= 0.95 {
            (5.2, 2.4)
        } else if params.min_cutoff <= 1.8 {
            (3.2, 1.55)
        } else {
            (1.6, 0.95)
        };
        let max_lag_screen_px = slow_lag_px + (fast_lag_px - slow_lag_px) * speed_t;
        if lag_dist_screen > max_lag_screen_px && lag_dist_screen > 1e-9 {
            let pull = (lag_dist_screen - max_lag_screen_px) / lag_dist_screen;
            fx += lag_dx * pull;
            fy += lag_dy * pull;
        }

        self.x = fx;
        self.y = fy;
        StrokePoint {
            x: fx as f32,
            y: fy as f32,
            pressure: next_p as f32,
            tilt_x: tilt.map(|t| t.0),
            tilt_y: tilt.map(|t| t.1),
            time_ms: safe_time,
        }
    }
}

/// Pure batch One-Euro smoothing helper for deterministic testing.
pub fn filter_stroke_points_one_euro(
    points: &[StrokePoint],
    smoothing: SmoothingPreset,
    zoom: f32,
) -> Vec<StrokePoint> {
    if points.len() <= 1 {
        return points.to_vec();
    }
    let mut filter = OneEuroStrokeFilter::new(smoothing);
    let mut out = Vec::with_capacity(points.len());
    let mut synth_time = if points[0].time_ms > 0.0 {
        points[0].time_ms
    } else {
        8.0
    };
    for p in points {
        let t = if p.time_ms.is_finite() && p.time_ms > 0.0 {
            p.time_ms
        } else {
            synth_time
        };
        synth_time = t + 8.0;
        let tilt = p.tilt_x.zip(p.tilt_y);
        out.push(filter.filter(p.x, p.y, p.pressure, t, zoom, tilt));
    }
    if let (Some(last_raw), Some(last_out)) = (points.last(), out.last_mut()) {
        last_out.x = last_raw.x;
        last_out.y = last_raw.y;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_euro_is_causal_and_reduces_high_frequency_jitter() {
        let mut f = OneEuroStrokeFilter::new(SmoothingPreset::Medium);
        let mut raw_jitter = 0.0_f32;
        let mut smooth_jitter = 0.0_f32;
        let mut prev_raw_y = 50.0_f32;
        let mut prev_smooth_y = 50.0_f32;

        for i in 0..40 {
            let x = i as f32 * 2.0;
            let y = 50.0 + if i % 2 == 0 { 1.5 } else { -1.5 };
            let out = f.filter(x, y, 0.5, (i as f64 + 1.0) * 8.0, 1.0, None);
            if i > 0 {
                raw_jitter += (y - prev_raw_y).abs();
                smooth_jitter += (out.y - prev_smooth_y).abs();
            }
            prev_raw_y = y;
            prev_smooth_y = out.y;
        }
        assert!(
            smooth_jitter < raw_jitter * 0.55,
            "expected One-Euro to damp jitter: raw={raw_jitter} smooth={smooth_jitter}"
        );
    }

    #[test]
    fn one_euro_is_zoom_invariant_in_screen_space() {
        // Feed identical screen-space motion at zoom=1.0 and zoom=4.0:
        // page_pt(z) = screen_pt / z -> filtered_pt(z) * z must match!
        let mut f1 = OneEuroStrokeFilter::new(SmoothingPreset::Subtle);
        let mut f4 = OneEuroStrokeFilter::new(SmoothingPreset::Subtle);

        for i in 0..25 {
            let sx = i as f32 * 4.0;
            let sy = (i as f32 * 0.35).sin() * 12.0;
            let t = (i as f64 + 1.0) * 8.0;
            let p1 = f1.filter(sx, sy, 0.5, t, 1.0, None);
            let p4 = f4.filter(sx / 4.0, sy / 4.0, 0.5, t, 4.0, None);
            assert!(
                (p1.x - p4.x * 4.0).abs() < 1e-3 && (p1.y - p4.y * 4.0).abs() < 1e-3,
                "zoom invariance mismatch at i={i}: p1=({}, {}) vs p4*4=({}, {})",
                p1.x,
                p1.y,
                p4.x * 4.0,
                p4.y * 4.0
            );
        }
    }

    #[test]
    fn none_preset_passes_positions_verbatim() {
        let mut f = OneEuroStrokeFilter::new(SmoothingPreset::None);
        for i in 0..10 {
            let x = i as f32 * 3.5;
            let y = (i % 3) as f32 * 7.25;
            let out = f.filter(x, y, 0.6, (i as f64 + 1.0) * 8.0, 2.0, Some((10.0, -5.0)));
            assert!((out.x - x).abs() < 1e-6);
            assert!((out.y - y).abs() < 1e-6);
            assert_eq!(out.tilt_x, Some(10.0));
            assert_eq!(out.tilt_y, Some(-5.0));
        }
    }
}
