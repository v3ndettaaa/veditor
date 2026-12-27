//! Freehand pressure-sensitive ink stroke lifecycle and GPUI vector rendering.

mod geometry;

use gpui::{FillOptions, FillRule, PathBuilder, PathStyle, Pixels, Point, Rgba, Window, point, px};

use crate::input::{ZERO_PRESSURE_EPSILON, normalize_pressure};
use geometry::{OutlineCmd, StrokePoint, Vec2, build_stroke_outline};

/// Minimum page-space distance between consecutive stored samples to suppress
/// sub-pixel digitizer jitter while preserving smooth curves.
const MIN_SAMPLE_DISTANCE: f32 = 0.25;

/// Nominal pressure stored for mouse fallback strokes (`has_pressure == false`).
const FALLBACK_PRESSURE: f32 = 0.5;

/// Exponential moving average smoothing factor for live stylus pressure.
const PRESSURE_SMOOTH_ALPHA: f32 = 0.55;

/// A committed or in-progress freehand ink stroke stored in page coordinates.
#[derive(Clone, Debug)]
pub struct Stroke {
    /// Zero-based page index this stroke belongs to.
    pub page: usize,
    width: f32,
    color: u32,
    has_pressure: bool,
    points: Vec<StrokePoint>,
}

impl Stroke {
    /// Returns the stroke's nominal width in page points.
    #[inline]
    pub fn width(&self) -> f32 {
        self.width
    }

    /// Returns the packed color passed to [`Ink::begin`].
    #[inline]
    pub fn color(&self) -> u32 {
        self.color
    }

    /// Returns `true` when this stroke captured real stylus pressure samples.
    #[inline]
    pub fn has_pressure(&self) -> bool {
        self.has_pressure
    }

    /// Returns the number of recorded page-space points.
    #[inline]
    pub fn len(&self) -> usize {
        self.points.len()
    }

    /// Returns `true` if the stroke has no recorded points.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }

    /// Test the swept pen tip, including a single-point stroke.
    pub(crate) fn contains(&self, x: f32, y: f32) -> bool {
        self.points.iter().enumerate().any(|(i, a)| {
            let b = self.points.get(i + 1).unwrap_or(a);
            let d = Vec2::new(b.x - a.x, b.y - a.y);
            let q = Vec2::new(x - a.x, y - a.y);
            let t = (q.dot(d) / d.dot(d).max(f32::EPSILON)).clamp(0., 1.);
            let pressure = a.pressure + (b.pressure - a.pressure) * t;
            q.sub(d.scale(t)).len()
                <= geometry::sample_radius(self.width, pressure, self.has_pressure, 1.)
        })
    }

    /// Paints this stroke into `window` as a smooth, round-capped,
    /// pressure-sensitive GPUI vector path at absolute coordinates
    /// `origin + page_point * zoom`.
    pub fn paint(&self, origin: Point<Pixels>, zoom: f32, window: &mut Window) {
        let origin_vec = Vec2::new(f32::from(origin.x), f32::from(origin.y));
        let cmds = build_stroke_outline(
            &self.points,
            self.width,
            self.has_pressure,
            origin_vec,
            zoom,
        );
        if cmds.is_empty() {
            return;
        }

        let mut builder = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
            fill_rule: FillRule::NonZero,
        }));

        for cmd in cmds {
            match cmd {
                OutlineCmd::MoveTo(p) => builder.move_to(point(px(p.x), px(p.y))),
                OutlineCmd::LineTo(p) => builder.line_to(point(px(p.x), px(p.y))),
                OutlineCmd::QuadTo { ctrl, to } => {
                    builder.curve_to(point(px(to.x), px(to.y)), point(px(ctrl.x), px(ctrl.y)));
                }
                OutlineCmd::CubicTo { ctrl_a, ctrl_b, to } => {
                    builder.cubic_bezier_to(
                        point(px(to.x), px(to.y)),
                        point(px(ctrl_a.x), px(ctrl_a.y)),
                        point(px(ctrl_b.x), px(ctrl_b.y)),
                    );
                }
                OutlineCmd::Close => builder.close(),
            }
        }

        if let Ok(path) = builder.build() {
            window.paint_path(path, color_to_rgba(self.color));
        }
    }
}

/// Converts a packed `u32` color into GPUI [`Rgba`].
///
/// Values `<= 0x00FF_FFFF` are interpreted as GPUI's standard 24-bit `0xRRGGBB`
/// hex color with full opacity (`gpui::rgb`); values with a non-zero top byte
/// (`> 0x00FF_FFFF`) are interpreted as 32-bit `0xRRGGBBAA` (`gpui::rgba`).
#[inline]
fn color_to_rgba(color: u32) -> Rgba {
    if color <= 0x00FF_FFFF {
        gpui::rgb(color)
    } else {
        gpui::rgba(color)
    }
}

#[derive(Clone, Debug)]
struct ActiveStroke {
    stroke: Stroke,
    had_positive_pressure: bool,
    tail_ended: bool,
    smoothed_pressure: f32,
}

/// Stateful freehand ink session managing one live stroke at a time.
///
/// Enforces pressure normalization, zero-pressure / post-liftoff tail
/// filtering, and clean lost-capture cancellation.
#[derive(Clone, Debug, Default)]
pub struct Ink {
    active: Option<ActiveStroke>,
}

impl Ink {
    /// Starts a new live stroke on `page` at page-space coordinates `(x, y)`.
    ///
    /// Replaces any abandoned active stroke. Invalid non-finite coordinates or
    /// non-positive `width` cleanly cancel any active stroke without panicking.
    pub fn begin(
        &mut self,
        page: usize,
        x: f32,
        y: f32,
        width: f32,
        color: u32,
        pressure: Option<f32>,
    ) {
        if !x.is_finite() || !y.is_finite() || !width.is_finite() || width <= 0.0 {
            self.active = None;
            return;
        }

        let (has_pressure, had_positive_pressure, initial_pressure) = match pressure {
            Some(raw) => match normalize_pressure(raw) {
                Some(p) if p > ZERO_PRESSURE_EPSILON => (true, true, p),
                Some(_) => (true, false, 0.0),
                None => (false, false, FALLBACK_PRESSURE),
            },
            None => (false, false, FALLBACK_PRESSURE),
        };

        self.active = Some(ActiveStroke {
            stroke: Stroke {
                page,
                width,
                color,
                has_pressure,
                points: vec![StrokePoint {
                    x,
                    y,
                    pressure: initial_pressure,
                }],
            },
            had_positive_pressure,
            tail_ended: false,
            smoothed_pressure: initial_pressure,
        });
    }

    /// Extends the active stroke with a new page-space sample `(x, y)`.
    ///
    /// Guards against non-finite samples, micro-jitter duplicates, and
    /// zero-pressure or post-liftoff hover tails once real stylus pressure has
    /// been observed.
    pub fn extend(&mut self, x: f32, y: f32, pressure: Option<f32>) {
        let Some(active) = self.active.as_mut() else {
            return;
        };
        if active.tail_ended || !x.is_finite() || !y.is_finite() {
            return;
        }

        let sample_pressure = match pressure {
            Some(raw) => {
                let Some(p) = normalize_pressure(raw) else {
                    return;
                };
                if p <= ZERO_PRESSURE_EPSILON {
                    if active.had_positive_pressure {
                        // Measured zero pressure after active stylus contact:
                        // cut off trailing lift-off tail immediately.
                        active.tail_ended = true;
                    }
                    return;
                }

                let was_unpressured = !active.had_positive_pressure;
                active.stroke.has_pressure = true;
                active.had_positive_pressure = true;

                if was_unpressured {
                    // Backfill the initial touch-down sample (which may have
                    // arrived as `0.0` or `None` before the first native packet)
                    // so the stroke starts smoothly without a pinch or jump.
                    for pt in &mut active.stroke.points {
                        pt.pressure = p;
                    }
                    active.smoothed_pressure = p;
                    p
                } else {
                    let smoothed = active.smoothed_pressure * (1.0 - PRESSURE_SMOOTH_ALPHA)
                        + p * PRESSURE_SMOOTH_ALPHA;
                    active.smoothed_pressure = smoothed;
                    smoothed
                }
            }
            None => {
                if active.stroke.has_pressure && active.had_positive_pressure {
                    // Native stylus contact already ended (e.g. `WM_POINTERUP`
                    // or `XI_ButtonRelease` cleared `input::pressure()` to
                    // `None`) while a trailing hover move arrived before
                    // GPUI's mouse-up. Cut off the tail cleanly.
                    active.tail_ended = true;
                    return;
                }
                if active.stroke.has_pressure {
                    // Waiting for first positive pressure sample after an
                    // initial `Some(0.0)` touch-down.
                    return;
                }
                FALLBACK_PRESSURE
            }
        };

        if let Some(last) = active.stroke.points.last_mut() {
            let dist = (x - last.x).hypot(y - last.y);
            if dist < MIN_SAMPLE_DISTANCE {
                if active.stroke.has_pressure && sample_pressure > last.pressure {
                    last.pressure = sample_pressure;
                }
                return;
            }
        }

        active.stroke.points.push(StrokePoint {
            x,
            y,
            pressure: sample_pressure,
        });
    }

    /// Commits and returns the active stroke, clearing live state.
    ///
    /// Returns `None` if no stroke is active, if the stroke was canceled, or if
    /// a pressure-sensitive contact never reached positive pressure.
    pub fn finish(&mut self) -> Option<Stroke> {
        let active = self.active.take()?;
        if active.stroke.points.is_empty() {
            return None;
        }
        if active.stroke.has_pressure && !active.had_positive_pressure {
            return None;
        }
        Some(active.stroke)
    }

    /// Cancels the active stroke (e.g. on lost capture, focus loss, or popover
    /// dismiss), discarding all live geometry so `finish()` returns `None`.
    pub fn cancel(&mut self) {
        self.active = None;
    }

    /// Returns a reference to the current live stroke for preview rendering, if
    /// it has visible geometry.
    pub fn live(&self) -> Option<&Stroke> {
        let active = self.active.as_ref()?;
        if active.stroke.points.is_empty() {
            return None;
        }
        if active.stroke.has_pressure && !active.had_positive_pressure {
            return None;
        }
        Some(&active.stroke)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mouse_fallback_stroke_lifecycle_commits_once() {
        let mut ink = Ink::default();
        assert!(ink.live().is_none());
        assert!(ink.finish().is_none());

        ink.begin(2, 10.0, 20.0, 3.0, 0x1E293B, None);
        assert!(ink.live().is_some());
        assert_eq!(ink.live().unwrap().page, 2);
        assert!(!ink.live().unwrap().has_pressure());

        ink.extend(15.0, 25.0, None);
        ink.extend(25.0, 35.0, None);

        let stroke = ink.finish().expect("mouse stroke should commit");
        assert_eq!(stroke.page, 2);
        assert_eq!(stroke.len(), 3);
        assert!(!stroke.has_pressure());
        assert!(ink.live().is_none());
        // Calling finish again must not commit a duplicate stroke.
        assert!(ink.finish().is_none());
    }

    #[test]
    fn stylus_pressure_normalization_and_zero_tail_prevention() {
        let mut ink = Ink::default();

        // Out-of-range pressure > 1.0 clamps cleanly to 1.0.
        ink.begin(0, 0.0, 0.0, 4.0, 0x000000, Some(1.4));
        ink.extend(10.0, 0.0, Some(0.6));
        ink.extend(20.0, 0.0, Some(0.3));

        // Zero-pressure lift-off tail MUST be rejected and freeze the tail.
        ink.extend(30.0, 0.0, Some(0.0));
        ink.extend(40.0, 0.0, Some(0.0));
        // Even a stray post-liftoff sample must not re-extend the tail.
        ink.extend(50.0, 0.0, Some(0.2));

        let stroke = ink.finish().expect("stylus stroke should commit");
        assert!(stroke.has_pressure());
        assert_eq!(stroke.len(), 3);
        assert!((stroke.points[0].pressure - 1.0).abs() < 1e-6);
        assert!(stroke.points.iter().all(|p| p.pressure > 0.0));
        assert!((stroke.points.last().unwrap().x - 20.0).abs() < 1e-6);
    }

    #[test]
    fn post_liftoff_none_pressure_tail_is_blocked_for_stylus_strokes() {
        let mut ink = Ink::default();
        ink.begin(1, 5.0, 5.0, 3.0, 0xE53935, Some(0.4));
        ink.extend(15.0, 5.0, Some(0.7));
        // Native OS cleared pressure to `None` on pen lift while a trailing
        // hover mouse-move arrived in GPUI before mouse-up.
        ink.extend(35.0, 5.0, None);

        let stroke = ink.finish().expect("stylus stroke should commit");
        assert_eq!(stroke.len(), 2);
        assert!((stroke.points[1].x - 15.0).abs() < 1e-6);
    }

    #[test]
    fn initial_zero_pressure_ramps_cleanly_or_discards_if_never_pressed() {
        // Pure zero-pressure contact without ever ramping must not commit.
        let mut phantom = Ink::default();
        phantom.begin(0, 10.0, 10.0, 2.0, 0x000000, Some(0.0));
        assert!(phantom.live().is_none());
        phantom.extend(15.0, 15.0, Some(0.0));
        assert!(phantom.live().is_none());
        assert!(phantom.finish().is_none());

        // Transient `0.0` at contact down followed by real pressure ramps in
        // smoothly and backfills the first point without a zero-width pinch.
        let mut ramp = Ink::default();
        ramp.begin(0, 10.0, 10.0, 2.0, 0x000000, Some(0.0));
        ramp.extend(20.0, 10.0, Some(0.4));
        ramp.extend(30.0, 10.0, Some(0.8));
        assert!(ramp.live().is_some());

        let stroke = ramp.finish().expect("ramped stroke should commit");
        assert_eq!(stroke.len(), 3);
        assert!((stroke.points[0].pressure - 0.4).abs() < 1e-6);
        assert!((stroke.points[1].pressure - 0.4).abs() < 1e-6);
        assert!(stroke.points[2].pressure > 0.4);
    }

    #[test]
    fn cancel_on_lost_capture_clears_live_and_prevents_commit() {
        let mut ink = Ink::default();
        ink.begin(0, 1.0, 2.0, 2.5, 0x2563EB, Some(0.5));
        ink.extend(10.0, 12.0, Some(0.7));
        assert!(ink.live().is_some());

        ink.cancel();
        assert!(ink.live().is_none());
        // Further stray moves after cancel must be ignored.
        ink.extend(20.0, 22.0, Some(0.8));
        assert!(ink.live().is_none());
        assert!(ink.finish().is_none());
    }

    #[test]
    fn color_packing_handles_both_rgb_and_rgba() {
        let black = color_to_rgba(0x000000);
        assert!((black.r - 0.0).abs() < 1e-6 && (black.a - 1.0).abs() < 1e-6);

        let rgb_red = color_to_rgba(0xFF0000);
        assert!((rgb_red.r - 1.0).abs() < 1e-6 && (rgb_red.a - 1.0).abs() < 1e-6);

        let rgba_half = color_to_rgba(0xFF000080);
        assert!((rgba_half.r - 1.0).abs() < 1e-6);
        assert!((rgba_half.a - (128.0 / 255.0)).abs() < 1e-4);
    }
}
