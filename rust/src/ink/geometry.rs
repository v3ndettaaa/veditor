//! Smooth pressure-sensitive round vector outline generation for ink strokes.
//!
//! Converts page-space stroke samples `(x, y, pressure)` into screen-space
//! closed Bézier contours (`origin + page_point * zoom`) ready to feed into
//! GPUI's [`gpui::PathBuilder`] with [`gpui::FillRule::NonZero`].

/// Cubic Bézier control-point constant for a 90° circular arc: `4/3 * (sqrt(2) - 1)`.
const KAPPA: f32 = 0.552_284_8;

/// Minimum width multiplier at feather-light pressure (`p -> 0`).
const MIN_PRESSURE_SCALE: f32 = 0.25;

/// Maximum width multiplier at full stylus pressure (`p == 1.0`).
const MAX_PRESSURE_SCALE: f32 = 1.50;

/// Gamma shaping for natural pen pressure feel (slightly more responsive at light touch).
const PRESSURE_GAMMA: f32 = 0.85;

/// Floor radius in logical pixels so hairline or zoomed-out strokes stay visible.
const MIN_SCREEN_RADIUS: f32 = 0.45;

/// A single page-space sample along a stroke.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StrokePoint {
    pub x: f32,
    pub y: f32,
    /// Normalized pressure in `[0.0, 1.0]`.
    pub pressure: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Vec2 {
    pub x: f32,
    pub y: f32,
}

impl Vec2 {
    #[inline]
    pub(crate) const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }

    #[inline]
    pub(crate) fn add(self, other: Self) -> Self {
        Self::new(self.x + other.x, self.y + other.y)
    }

    #[inline]
    pub(crate) fn sub(self, other: Self) -> Self {
        Self::new(self.x - other.x, self.y - other.y)
    }

    #[inline]
    pub(crate) fn scale(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s)
    }

    #[inline]
    pub(crate) fn dot(self, other: Self) -> f32 {
        self.x * other.x + self.y * other.y
    }

    #[inline]
    pub(crate) fn len(self) -> f32 {
        self.x.hypot(self.y)
    }

    #[inline]
    pub(crate) fn normalized(self) -> Option<Self> {
        let l = self.len();
        if l.is_finite() && l > 1e-5 {
            Some(Self::new(self.x / l, self.y / l))
        } else {
            None
        }
    }

    #[inline]
    pub(crate) fn left_normal(self) -> Self {
        Self::new(-self.y, self.x)
    }

    #[inline]
    pub(crate) fn lerp(self, other: Self, t: f32) -> Self {
        Self::new(
            self.x + (other.x - self.x) * t,
            self.y + (other.y - self.y) * t,
        )
    }
}

/// Low-level screen-space vector command emitted by the outline builder.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum OutlineCmd {
    MoveTo(Vec2),
    LineTo(Vec2),
    QuadTo {
        ctrl: Vec2,
        to: Vec2,
    },
    CubicTo {
        ctrl_a: Vec2,
        ctrl_b: Vec2,
        to: Vec2,
    },
    Close,
}

#[derive(Clone, Copy, Debug)]
struct ScreenSample {
    pos: Vec2,
    radius: f32,
}

/// Computes the screen-space half-width (radius) for a sample.
#[inline]
pub(crate) fn sample_radius(base_width: f32, pressure: f32, has_pressure: bool, zoom: f32) -> f32 {
    let scale = if has_pressure {
        let p = pressure.clamp(0.0, 1.0);
        MIN_PRESSURE_SCALE + (MAX_PRESSURE_SCALE - MIN_PRESSURE_SCALE) * p.powf(PRESSURE_GAMMA)
    } else {
        1.0
    };
    (base_width * 0.5 * scale * zoom).max(MIN_SCREEN_RADIUS)
}

/// Builds a closed, smooth, round-capped, pressure-sensitive vector outline
/// in absolute screen coordinates (`origin + page_point * zoom`).
pub(crate) fn build_stroke_outline(
    points: &[StrokePoint],
    base_width: f32,
    has_pressure: bool,
    origin: Vec2,
    zoom: f32,
) -> Vec<OutlineCmd> {
    if points.is_empty()
        || !base_width.is_finite()
        || base_width <= 0.0
        || !zoom.is_finite()
        || zoom <= 0.0
        || !origin.x.is_finite()
        || !origin.y.is_finite()
    {
        return Vec::new();
    }

    let raw_screen: Vec<ScreenSample> = points
        .iter()
        .filter(|pt| pt.x.is_finite() && pt.y.is_finite() && pt.pressure.is_finite())
        .map(|pt| ScreenSample {
            pos: Vec2::new(origin.x + pt.x * zoom, origin.y + pt.y * zoom),
            radius: sample_radius(base_width, pt.pressure, has_pressure, zoom),
        })
        .collect();

    if raw_screen.is_empty() {
        return Vec::new();
    }

    let smoothed = smooth_centerline(&raw_screen);
    if smoothed.len() < 2 {
        let dot = smoothed[0];
        return build_circle(dot.pos, dot.radius);
    }

    let mut dirs: Vec<Vec2> = Vec::with_capacity(smoothed.len() - 1);
    for pair in smoothed.windows(2) {
        if let Some(dir) = pair[1].pos.sub(pair[0].pos).normalized() {
            dirs.push(dir);
        } else {
            let fallback = dirs.last().copied().unwrap_or(Vec2::new(1.0, 0.0));
            dirs.push(fallback);
        }
    }

    let n = smoothed.len();
    let mut left_rail = Vec::with_capacity(n);
    let mut right_rail = Vec::with_capacity(n);

    for i in 0..n {
        let tangent = if i == 0 {
            dirs[0]
        } else if i == n - 1 {
            dirs[n - 2]
        } else {
            let prev = dirs[i - 1];
            let next = dirs[i];
            prev.add(next).normalized().unwrap_or(next)
        };
        let normal = tangent.left_normal();
        let r = smoothed[i].radius;
        left_rail.push(smoothed[i].pos.add(normal.scale(r)));
        right_rail.push(smoothed[i].pos.sub(normal.scale(r)));
    }

    let mut cmds = Vec::with_capacity(n * 2 + 8);

    // Start at right rail origin, trace semicircular start cap around P[0] to L[0].
    let start_dir = dirs[0];
    let start_back = start_dir.scale(-1.0);
    let start_norm = start_dir.left_normal();
    let r0 = smoothed[0].radius;
    let p0 = smoothed[0].pos;
    let start_tip = p0.add(start_back.scale(r0));

    cmds.push(OutlineCmd::MoveTo(right_rail[0]));
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: right_rail[0].add(start_back.scale(r0 * KAPPA)),
        ctrl_b: start_tip.sub(start_norm.scale(r0 * KAPPA)),
        to: start_tip,
    });
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: start_tip.add(start_norm.scale(r0 * KAPPA)),
        ctrl_b: left_rail[0].add(start_back.scale(r0 * KAPPA)),
        to: left_rail[0],
    });

    // Smooth left rail from L[0] to L[n - 1].
    append_smooth_rail(&mut cmds, &left_rail);

    // Trace semicircular end cap around P[n - 1] from L[n - 1] to R[n - 1].
    let end_dir = dirs[n - 2];
    let end_norm = end_dir.left_normal();
    let r_end = smoothed[n - 1].radius;
    let p_end = smoothed[n - 1].pos;
    let end_tip = p_end.add(end_dir.scale(r_end));

    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: left_rail[n - 1].add(end_dir.scale(r_end * KAPPA)),
        ctrl_b: end_tip.add(end_norm.scale(r_end * KAPPA)),
        to: end_tip,
    });
    cmds.push(OutlineCmd::CubicTo {
        ctrl_a: end_tip.sub(end_norm.scale(r_end * KAPPA)),
        ctrl_b: right_rail[n - 1].add(end_dir.scale(r_end * KAPPA)),
        to: right_rail[n - 1],
    });

    // Smooth right rail backwards from R[n - 1] to R[0].
    right_rail.reverse();
    append_smooth_rail(&mut cmds, &right_rail);

    cmds.push(OutlineCmd::Close);
    cmds
}

fn build_circle(center: Vec2, radius: f32) -> Vec<OutlineCmd> {
    let k = radius * KAPPA;
    let top = Vec2::new(center.x, center.y - radius);
    let right = Vec2::new(center.x + radius, center.y);
    let bottom = Vec2::new(center.x, center.y + radius);
    let left = Vec2::new(center.x - radius, center.y);

    vec![
        OutlineCmd::MoveTo(top),
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(center.x + k, center.y - radius),
            ctrl_b: Vec2::new(center.x + radius, center.y - k),
            to: right,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(center.x + radius, center.y + k),
            ctrl_b: Vec2::new(center.x + k, center.y + radius),
            to: bottom,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(center.x - k, center.y + radius),
            ctrl_b: Vec2::new(center.x - radius, center.y + k),
            to: left,
        },
        OutlineCmd::CubicTo {
            ctrl_a: Vec2::new(center.x - radius, center.y - k),
            ctrl_b: Vec2::new(center.x - k, center.y - radius),
            to: top,
        },
        OutlineCmd::Close,
    ]
}

fn append_smooth_rail(cmds: &mut Vec<OutlineCmd>, rail: &[Vec2]) {
    if rail.len() < 2 {
        return;
    }
    if rail.len() == 2 {
        cmds.push(OutlineCmd::LineTo(rail[1]));
        return;
    }

    for i in 1..rail.len() - 1 {
        let mid = rail[i].lerp(rail[i + 1], 0.5);
        cmds.push(OutlineCmd::QuadTo {
            ctrl: rail[i],
            to: mid,
        });
    }
    cmds.push(OutlineCmd::LineTo(rail[rail.len() - 1]));
}

fn smooth_centerline(raw: &[ScreenSample]) -> Vec<ScreenSample> {
    // First remove near-duplicate screen points while preserving max radius on
    // stationary presses.
    let mut dedup: Vec<ScreenSample> = Vec::with_capacity(raw.len());
    for &sample in raw {
        if let Some(last) = dedup.last_mut()
            && sample.pos.sub(last.pos).len() < 0.1
        {
            last.radius = last.radius.max(sample.radius);
            continue;
        }
        dedup.push(sample);
    }

    if dedup.len() <= 2 {
        return dedup;
    }

    let mut out = Vec::with_capacity(dedup.len() * 2);
    out.push(dedup[0]);

    for i in 1..dedup.len() - 1 {
        let p_prev = if i == 1 {
            dedup[0]
        } else {
            midpoint_sample(dedup[i - 1], dedup[i])
        };
        let p_ctrl = dedup[i];
        let p_next = if i == dedup.len() - 2 {
            dedup[dedup.len() - 1]
        } else {
            midpoint_sample(dedup[i], dedup[i + 1])
        };

        let d_in = p_ctrl.pos.sub(p_prev.pos).normalized();
        let d_out = p_next.pos.sub(p_ctrl.pos).normalized();
        let turn = match (d_in, d_out) {
            (Some(a), Some(b)) => (1.0 - a.dot(b).clamp(-1.0, 1.0)) * 0.5,
            _ => 0.0,
        };
        let chord = p_prev.pos.sub(p_ctrl.pos).len() + p_next.pos.sub(p_ctrl.pos).len();
        let steps = if turn > 0.25 || chord > 24.0 {
            4usize
        } else if turn > 0.05 || chord > 8.0 {
            2usize
        } else {
            1usize
        };

        for step in 1..=steps {
            let t = step as f32 / steps as f32;
            let sample = eval_quad_sample(p_prev, p_ctrl, p_next, t);
            if let Some(last) = out.last()
                && sample.pos.sub(last.pos).len() < 0.05
            {
                continue;
            }
            out.push(sample);
        }
    }

    let last_src = dedup[dedup.len() - 1];
    if out
        .last()
        .is_none_or(|last| last_src.pos.sub(last.pos).len() >= 0.05)
    {
        out.push(last_src);
    }

    out
}

#[inline]
fn midpoint_sample(a: ScreenSample, b: ScreenSample) -> ScreenSample {
    ScreenSample {
        pos: a.pos.lerp(b.pos, 0.5),
        radius: (a.radius + b.radius) * 0.5,
    }
}

#[inline]
fn eval_quad_sample(a: ScreenSample, ctrl: ScreenSample, b: ScreenSample, t: f32) -> ScreenSample {
    let inv = 1.0 - t;
    let w0 = inv * inv;
    let w1 = 2.0 * inv * t;
    let w2 = t * t;
    ScreenSample {
        pos: Vec2::new(
            a.pos.x * w0 + ctrl.pos.x * w1 + b.pos.x * w2,
            a.pos.y * w0 + ctrl.pos.y * w1 + b.pos.y * w2,
        ),
        radius: a.radius * w0 + ctrl.radius * w1 + b.radius * w2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_dot_produces_closed_round_circle_at_origin_plus_scaled_point() {
        let pts = [StrokePoint {
            x: 10.0,
            y: 20.0,
            pressure: 0.5,
        }];
        let cmds = build_stroke_outline(&pts, 4.0, false, Vec2::new(100.0, 50.0), 2.0);
        // Circle: MoveTo + 4 CubicTo + Close = 6 commands.
        assert_eq!(cmds.len(), 6);
        assert!(matches!(cmds.last(), Some(OutlineCmd::Close)));
        // Center = (100 + 10*2, 50 + 20*2) = (120, 90), radius = 4 * 0.5 * 2 = 4.
        match cmds[0] {
            OutlineCmd::MoveTo(p) => {
                assert!((p.x - 120.0).abs() < 1e-4);
                assert!((p.y - 86.0).abs() < 1e-4);
            }
            other => panic!("expected MoveTo at top of dot, got {other:?}"),
        }
    }

    #[test]
    fn pressure_scales_outline_width_monotonically() {
        let r_light = sample_radius(4.0, 0.1, true, 1.0);
        let r_mid = sample_radius(4.0, 0.5, true, 1.0);
        let r_heavy = sample_radius(4.0, 1.0, true, 1.0);
        assert!(r_light < r_mid);
        assert!(r_mid < r_heavy);
        assert!(r_light >= MIN_SCREEN_RADIUS);

        // Mouse fallback (has_pressure = false) stays uniform regardless of pressure field.
        let r_mouse_a = sample_radius(4.0, 0.1, false, 1.5);
        let r_mouse_b = sample_radius(4.0, 1.0, false, 1.5);
        assert!((r_mouse_a - r_mouse_b).abs() < 1e-6);
        assert!((r_mouse_a - 3.0).abs() < 1e-6);
    }

    #[test]
    fn multipoint_pressure_stroke_has_round_caps_and_finite_geometry() {
        let pts = [
            StrokePoint {
                x: 0.0,
                y: 0.0,
                pressure: 0.2,
            },
            StrokePoint {
                x: 10.0,
                y: 5.0,
                pressure: 0.6,
            },
            StrokePoint {
                x: 20.0,
                y: 0.0,
                pressure: 0.95,
            },
        ];
        let cmds = build_stroke_outline(&pts, 4.0, true, Vec2::new(50.0, 25.0), 2.0);
        assert!(cmds.len() > 8);
        assert!(matches!(cmds.first(), Some(OutlineCmd::MoveTo(_))));
        assert!(matches!(cmds.last(), Some(OutlineCmd::Close)));
        for cmd in &cmds {
            match *cmd {
                OutlineCmd::MoveTo(p) | OutlineCmd::LineTo(p) => {
                    assert!(p.x.is_finite() && p.y.is_finite());
                }
                OutlineCmd::QuadTo { ctrl, to } => {
                    assert!(
                        ctrl.x.is_finite()
                            && ctrl.y.is_finite()
                            && to.x.is_finite()
                            && to.y.is_finite()
                    );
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
                }
                OutlineCmd::Close => {}
            }
        }
    }
}
