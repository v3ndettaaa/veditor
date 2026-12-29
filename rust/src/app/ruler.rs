//! Pure geometry, calibration math, and interaction state for the Virtual Drafting Ruler
//! (`Phase 5.2`, ported from `main:src/utils/ruler-geometry.ts` and
//! `main:src/ui/components/virtual-ruler.ts`).
//!
//! Coordinates of [`VirtualRuler`] live in viewport-local logical pixels so the
//! straightedge floats smoothly across pages while ticks and live distance
//! readouts stay calibrated to real PDF paper units (`72 pt = 1 in = 2.54 cm`)
//! at any document zoom.

use gpui::{CursorStyle, ScrollDelta};

use super::{GuidesSettings, ShapeStyle, Tool};
use crate::ink::InkSettings;

pub const RULER_DEFAULT_LENGTH: f32 = 560.0;
pub const RULER_DEFAULT_THICKNESS: f32 = 68.0;
pub const RULER_MIN_LENGTH: f32 = 260.0;
pub const RULER_MAX_LENGTH: f32 = 4000.0;
pub const RULER_EDGE_SNAP_THRESHOLD_PX: f32 = 20.0;
pub const RULER_EDGE_SPAN_LEAD_IN_PX: f32 = 10.0;
pub const RULER_LOCKED_OVERSHOOT_PX: f32 = 24.0;
pub const RULER_TICK_PADDING_PX: f32 = 26.0;
pub const RULER_VIEWPORT_CLAMP_PAD_PX: f32 = 44.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RulerUnit {
    #[default]
    Cm,
    In,
    Pt,
}

impl RulerUnit {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Cm => "cm",
            Self::In => "in",
            Self::Pt => "pt",
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Cm => Self::In,
            Self::In => Self::Pt,
            Self::Pt => Self::Cm,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RulerEdge {
    Top,
    Bottom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RulerTickKind {
    Major,
    Medium,
    Minor,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RulerTick {
    /// Offset in logical px from the ruler's left end (`0..length`).
    pub offset_px: f32,
    pub kind: RulerTickKind,
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RulerProjection {
    pub snapped: bool,
    pub edge: Option<RulerEdge>,
    /// Projected point in the same coordinate space as the input point.
    pub x: f32,
    pub y: f32,
    /// Signed coordinate along the ruler axis from center, in logical px.
    pub along_px: f32,
    /// Signed perpendicular distance from the ruler center line, in logical px.
    pub perp_px: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RulerHitPart {
    ResizeLeft,
    ResizeRight,
    RotateLeft,
    RotateRight,
    Body,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RulerDragMode {
    Move,
    Rotate,
    ResizeLeft,
    ResizeRight,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct RulerDragState {
    mode: RulerDragMode,
    start_x: f32,
    start_y: f32,
    origin_cx: f32,
    origin_cy: f32,
    origin_length: f32,
    origin_angle_deg: f32,
    rotate_start_pointer_angle: f32,
    last_x: f32,
    last_y: f32,
}

/// Active latched edge-snap session during a Pen, Highlighter, Line, or Arrow stroke.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RulerSnapSession {
    pub edge: RulerEdge,
    pub start_along_px: f32,
    pub stroke_pad_px: f32,
}

/// Stateful Virtual Drafting Ruler owned by [`crate::app::Editor`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VirtualRuler {
    pub open: bool,
    pub cx: f32,
    pub cy: f32,
    pub length: f32,
    pub thickness: f32,
    pub angle_deg: f32,
    pub unit: RulerUnit,
    positioned: bool,
    pub active_edge: Option<RulerEdge>,
    pub active_trace_px: Option<f32>,
    drag: Option<RulerDragState>,
}

impl Default for VirtualRuler {
    fn default() -> Self {
        Self {
            open: false,
            cx: 0.0,
            cy: 0.0,
            length: RULER_DEFAULT_LENGTH,
            thickness: RULER_DEFAULT_THICKNESS,
            angle_deg: 0.0,
            unit: RulerUnit::Cm,
            positioned: false,
            active_edge: None,
            active_trace_px: None,
            drag: None,
        }
    }
}

/// Normalizes any angle in degrees into `(-180, 180]`, avoiding `-0.0`.
pub fn normalize_angle_deg(angle_deg: f32) -> f32 {
    if !angle_deg.is_finite() {
        return 0.0;
    }
    let mut a = angle_deg.rem_euclid(360.0);
    if a > 180.0 {
        a -= 360.0;
    }
    if a.abs() < 1e-6 { 0.0 } else { a }
}

/// Applies magnetic detents at `15°` increments (`3.2°` pull on `0°/45°/90°/135°/180°`,
/// `2.1°` pull on `15°/30°/60°/75°/...`). Pass `bypass_snap = true` when `Alt` is held.
pub fn snap_ruler_angle(raw_angle_deg: f32, snap_enabled: bool, bypass_snap: bool) -> f32 {
    let norm = normalize_angle_deg(raw_angle_deg);
    if !snap_enabled || bypass_snap {
        return normalize_angle_deg((norm * 10.0).round() / 10.0);
    }
    let nearest15 = (norm / 15.0).round() * 15.0;
    let dist = (norm - nearest15).abs();
    let is_cardinal = (nearest15.abs().round() as i32) % 45 == 0;
    let threshold = if is_cardinal { 3.2 } else { 2.1 };
    if dist <= threshold {
        normalize_angle_deg(nearest15)
    } else {
        normalize_angle_deg((norm * 10.0).round() / 10.0)
    }
}

/// Returns `true` when `angle_deg` rests on a `15°` detent within `0.05°`.
pub fn is_on_angle_detent(angle_deg: f32) -> bool {
    let norm = normalize_angle_deg(angle_deg);
    let nearest15 = (norm / 15.0).round() * 15.0;
    (norm - nearest15).abs() <= 0.05
}

/// Computes the angle in degrees from `(cx, cy)` to `(px, py)`.
pub fn angle_deg_from_center(cx: f32, cy: f32, px: f32, py: f32) -> f32 {
    (py - cy).atan2(px - cx).to_degrees()
}

/// Projects a pointer position onto the top or bottom straight edge of the ruler.
///
/// When `locked_edge` is `Some`, the stroke stays cleanly pinned to that edge
/// (clamped to `±(length/2 + 24px)`) even if the hand drifts while drawing fast.
#[allow(clippy::too_many_arguments)]
pub fn project_point_to_ruler_edge(
    px: f32,
    py: f32,
    cx: f32,
    cy: f32,
    length: f32,
    thickness: f32,
    angle_deg: f32,
    snap_threshold_px: f32,
    locked_edge: Option<RulerEdge>,
    stroke_padding_px: f32,
) -> RulerProjection {
    if !px.is_finite()
        || !py.is_finite()
        || !cx.is_finite()
        || !cy.is_finite()
        || !length.is_finite()
        || !thickness.is_finite()
        || !angle_deg.is_finite()
    {
        return RulerProjection {
            snapped: false,
            edge: None,
            x: px,
            y: py,
            along_px: 0.0,
            perp_px: 0.0,
        };
    }

    let (sin, cos) = angle_deg.to_radians().sin_cos();
    let vx = px - cx;
    let vy = py - cy;

    let along = vx * cos + vy * sin;
    let perp = -vx * sin + vy * cos;

    let half_len = length * 0.5;
    let half_thick = thickness * 0.5;
    let edge_offset = half_thick + stroke_padding_px.max(0.0);

    if let Some(edge) = locked_edge {
        let target_perp = match edge {
            RulerEdge::Top => -edge_offset,
            RulerEdge::Bottom => edge_offset,
        };
        let clamped_along = along.clamp(
            -half_len - RULER_LOCKED_OVERSHOOT_PX,
            half_len + RULER_LOCKED_OVERSHOOT_PX,
        );
        return RulerProjection {
            snapped: true,
            edge: Some(edge),
            x: cx + clamped_along * cos - target_perp * sin,
            y: cy + clamped_along * sin + target_perp * cos,
            along_px: clamped_along,
            perp_px: target_perp,
        };
    }

    if along.abs() > half_len + RULER_EDGE_SPAN_LEAD_IN_PX {
        return RulerProjection {
            snapped: false,
            edge: None,
            x: px,
            y: py,
            along_px: along,
            perp_px: perp,
        };
    }

    let dist_to_top = (perp - (-half_thick)).abs();
    let dist_to_bottom = (perp - half_thick).abs();

    if dist_to_top <= snap_threshold_px && dist_to_top <= dist_to_bottom {
        let target_perp = -edge_offset;
        return RulerProjection {
            snapped: true,
            edge: Some(RulerEdge::Top),
            x: cx + along * cos - target_perp * sin,
            y: cy + along * sin + target_perp * cos,
            along_px: along,
            perp_px: target_perp,
        };
    }

    if dist_to_bottom <= snap_threshold_px {
        let target_perp = edge_offset;
        return RulerProjection {
            snapped: true,
            edge: Some(RulerEdge::Bottom),
            x: cx + along * cos - target_perp * sin,
            y: cy + along * sin + target_perp * cos,
            along_px: along,
            perp_px: target_perp,
        };
    }

    RulerProjection {
        snapped: false,
        edge: None,
        x: px,
        y: py,
        along_px: along,
        perp_px: perp,
    }
}

/// Returns logical screen pixels per major unit at `zoom` (`72 PDF pt = 1 in = 2.54 cm`).
pub fn pixels_per_ruler_unit(zoom: f32, unit: RulerUnit) -> f32 {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.1)
    } else {
        1.0
    };
    match unit {
        RulerUnit::In => 72.0 * safe_zoom,
        RulerUnit::Pt => 10.0 * safe_zoom,
        RulerUnit::Cm => (72.0 / 2.54) * safe_zoom,
    }
}

/// Formats a screen-pixel distance into calibrated PDF paper units.
pub fn format_ruler_distance(px_distance: f32, zoom: f32, unit: RulerUnit) -> String {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.1)
    } else {
        1.0
    };
    let pt = if px_distance.is_finite() {
        px_distance.abs() / safe_zoom
    } else {
        0.0
    };
    match unit {
        RulerUnit::In => format!("{:.2} in", pt / 72.0),
        RulerUnit::Pt => format!("{} pt", pt.round() as i64),
        RulerUnit::Cm => format!("{:.1} cm", (pt / 72.0) * 2.54),
    }
}

/// Generates calibrated graduation ticks along a ruler of `length_px` at `zoom`.
pub fn compute_ruler_ticks(
    length_px: f32,
    zoom: f32,
    unit: RulerUnit,
    padding_px: f32,
) -> Vec<RulerTick> {
    let mut ticks = Vec::new();
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.15)
    } else {
        1.0
    };
    let usable = (length_px - padding_px * 2.0).max(0.0);
    if !usable.is_finite() || usable <= 4.0 {
        return ticks;
    }

    let (major_px, subdivisions, label_multiplier): (f32, usize, usize) = match unit {
        RulerUnit::In => {
            let major = pixels_per_ruler_unit(safe_zoom, RulerUnit::In);
            let subs = if major >= 64.0 {
                8
            } else if major >= 32.0 {
                4
            } else {
                2
            };
            (major, subs, 1)
        }
        RulerUnit::Pt => {
            let major = pixels_per_ruler_unit(safe_zoom, RulerUnit::Pt) * 5.0;
            let subs = if major >= 50.0 { 5 } else { 2 };
            (major, subs, 50)
        }
        RulerUnit::Cm => {
            let major = pixels_per_ruler_unit(safe_zoom, RulerUnit::Cm);
            let subs = if major >= 40.0 {
                10
            } else if major >= 18.0 {
                2
            } else {
                1
            };
            (major, subs, 1)
        }
    };

    let label_step = if major_px < 22.0 { 2 } else { 1 };
    let sub_step_px = major_px / subdivisions as f32;
    let total_steps = (usable / sub_step_px).floor() as usize;

    for i in 0..=total_steps {
        let offset_px = padding_px + i as f32 * sub_step_px;
        if offset_px > length_px - padding_px + 0.5 {
            break;
        }
        let is_major = i % subdivisions == 0;
        let is_medium = !is_major && subdivisions >= 4 && i % (subdivisions / 2) == 0;
        let major_idx = (i as f32 / subdivisions as f32).round() as usize;
        let kind = if is_major {
            RulerTickKind::Major
        } else if is_medium {
            RulerTickKind::Medium
        } else {
            RulerTickKind::Minor
        };
        let label = (is_major && major_idx.is_multiple_of(label_step))
            .then(|| (major_idx * label_multiplier).to_string());
        ticks.push(RulerTick {
            offset_px,
            kind,
            label,
        });
    }

    ticks
}

/// Resizes the ruler from its left or right outer end along its rotated axis,
/// keeping the opposite end anchored in place and clamping length to `[min_len, max_len]`.
#[allow(clippy::too_many_arguments)]
pub fn compute_resized_ruler_geometry(
    origin_cx: f32,
    origin_cy: f32,
    origin_length: f32,
    angle_deg: f32,
    is_right: bool,
    delta_x: f32,
    delta_y: f32,
    min_len: f32,
    max_len: f32,
) -> (f32, f32, f32) {
    let (sin, cos) = angle_deg.to_radians().sin_cos();
    let projected_delta = delta_x * cos + delta_y * sin;
    let raw_length = if is_right {
        origin_length + projected_delta
    } else {
        origin_length - projected_delta
    };
    let next_length = raw_length.clamp(min_len, max_len.max(min_len)).round();
    let applied_delta = next_length - origin_length;
    let dir = if is_right { 1.0 } else { -1.0 };
    let center_shift = dir * (applied_delta * 0.5);
    (
        origin_cx + center_shift * cos,
        origin_cy + center_shift * sin,
        next_length,
    )
}

/// Computes the perpendicular stroke offset padding in logical pixels for the
/// 4 ruler-supported drawing tools (`Pen`, `Highlighter`, `Line`, `Arrow`), or
/// `None` for all other tools.
pub fn stroke_edge_padding_px(
    tool: Tool,
    ink: &InkSettings,
    shape: &ShapeStyle,
    zoom: f32,
) -> Option<f32> {
    let safe_zoom = if zoom.is_finite() && zoom > 0.0 {
        zoom.max(0.1)
    } else {
        1.0
    };
    let base_width = match tool {
        Tool::Pen => ink.pen_width,
        Tool::Highlighter => ink.highlighter_width * 0.45,
        Tool::Line | Tool::Arrow => shape.width,
        _ => return None,
    };
    Some((base_width * safe_zoom * 0.5).max(1.0))
}

impl VirtualRuler {
    pub fn max_length_for_viewport(vp_w: f32, vp_h: f32) -> f32 {
        let w = vp_w.max(320.0);
        let h = vp_h.max(240.0);
        RULER_MAX_LENGTH.max((w.hypot(h) * 1.5).round())
    }

    pub fn ensure_positioned(&mut self, vp_w: f32, vp_h: f32) {
        let w = vp_w.max(320.0);
        let h = vp_h.max(240.0);
        if !self.positioned {
            self.length = (w * 0.62).round().clamp(320.0, RULER_DEFAULT_LENGTH);
            self.cx = (w * 0.5).round();
            self.cy = (h * 0.5).round();
            self.positioned = true;
        } else {
            let max_len = Self::max_length_for_viewport(w, h);
            self.length = self.length.clamp(RULER_MIN_LENGTH, max_len);
            self.clamp_center(w, h);
        }
    }

    pub fn clamp_center(&mut self, vp_w: f32, vp_h: f32) {
        let w = vp_w.max(200.0);
        let h = vp_h.max(200.0);
        let pad = RULER_VIEWPORT_CLAMP_PAD_PX;
        self.cx = self.cx.clamp(pad, (w - pad).max(pad));
        self.cy = self.cy.clamp(pad, (h - pad).max(pad));
    }

    pub fn is_dragging(&self) -> bool {
        self.drag.is_some()
    }

    pub fn drag_mode(&self) -> Option<RulerDragMode> {
        self.drag.map(|d| d.mode)
    }

    pub fn drag_cursor(&self) -> Option<CursorStyle> {
        match self.drag_mode()? {
            RulerDragMode::Move | RulerDragMode::Rotate => Some(CursorStyle::ClosedHand),
            RulerDragMode::ResizeLeft | RulerDragMode::ResizeRight => {
                Some(CursorStyle::ResizeLeftRight)
            }
        }
    }

    pub fn hover_cursor(&self, lx: f32, ly: f32) -> Option<CursorStyle> {
        match self.hit_test(lx, ly)? {
            RulerHitPart::ResizeLeft | RulerHitPart::ResizeRight => {
                Some(CursorStyle::ResizeLeftRight)
            }
            RulerHitPart::RotateLeft | RulerHitPart::RotateRight | RulerHitPart::Body => {
                Some(CursorStyle::OpenHand)
            }
        }
    }

    /// Hit-tests viewport-local `(lx, ly)` against the rotated ruler's resize
    /// handles, rotation knobs, and body.
    pub fn hit_test(&self, lx: f32, ly: f32) -> Option<RulerHitPart> {
        if !self.open || !lx.is_finite() || !ly.is_finite() {
            return None;
        }
        let (sin, cos) = self.angle_deg.to_radians().sin_cos();
        let vx = lx - self.cx;
        let vy = ly - self.cy;
        let along = vx * cos + vy * sin;
        let perp = -vx * sin + vy * cos;

        let half_len = self.length * 0.5;
        let half_thick = self.thickness * 0.5;

        if perp.abs() <= half_thick + 2.0 {
            if along >= -half_len - 6.0 && along <= -half_len + 14.0 {
                return Some(RulerHitPart::ResizeLeft);
            }
            if along >= half_len - 14.0 && along <= half_len + 6.0 {
                return Some(RulerHitPart::ResizeRight);
            }
        }

        let knob_offset = (half_len - 34.0).max(24.0);
        if perp.abs() <= half_thick {
            if (along + knob_offset).abs() <= 19.0 {
                return Some(RulerHitPart::RotateLeft);
            }
            if (along - knob_offset).abs() <= 19.0 {
                return Some(RulerHitPart::RotateRight);
            }
        }

        if along.abs() <= half_len && perp.abs() <= half_thick {
            return Some(RulerHitPart::Body);
        }

        None
    }

    pub fn begin_drag(&mut self, part: RulerHitPart, lx: f32, ly: f32) {
        let mode = match part {
            RulerHitPart::ResizeLeft => RulerDragMode::ResizeLeft,
            RulerHitPart::ResizeRight => RulerDragMode::ResizeRight,
            RulerHitPart::RotateLeft | RulerHitPart::RotateRight => RulerDragMode::Rotate,
            RulerHitPart::Body => RulerDragMode::Move,
        };
        self.drag = Some(RulerDragState {
            mode,
            start_x: lx,
            start_y: ly,
            origin_cx: self.cx,
            origin_cy: self.cy,
            origin_length: self.length,
            origin_angle_deg: self.angle_deg,
            rotate_start_pointer_angle: angle_deg_from_center(self.cx, self.cy, lx, ly),
            last_x: lx,
            last_y: ly,
        });
    }

    pub fn update_drag(
        &mut self,
        lx: f32,
        ly: f32,
        vp_w: f32,
        vp_h: f32,
        guides: &GuidesSettings,
        alt_key: bool,
    ) -> bool {
        let Some(mut drag) = self.drag else {
            return false;
        };
        if !lx.is_finite() || !ly.is_finite() {
            return false;
        }
        drag.last_x = lx;
        drag.last_y = ly;
        self.drag = Some(drag);

        match drag.mode {
            RulerDragMode::Move => {
                self.cx = drag.origin_cx + (lx - drag.start_x);
                self.cy = drag.origin_cy + (ly - drag.start_y);
                self.clamp_center(vp_w, vp_h);
            }
            RulerDragMode::Rotate => {
                let cur_angle = angle_deg_from_center(self.cx, self.cy, lx, ly);
                let delta = cur_angle - drag.rotate_start_pointer_angle;
                let raw_next = drag.origin_angle_deg + delta;
                let snap_enabled = guides.enabled && guides.ruler_angle_snap;
                self.angle_deg = snap_ruler_angle(raw_next, snap_enabled, alt_key);
            }
            RulerDragMode::ResizeLeft | RulerDragMode::ResizeRight => {
                let is_right = drag.mode == RulerDragMode::ResizeRight;
                let max_len = Self::max_length_for_viewport(vp_w, vp_h);
                let (nx, ny, nlen) = compute_resized_ruler_geometry(
                    drag.origin_cx,
                    drag.origin_cy,
                    drag.origin_length,
                    self.angle_deg,
                    is_right,
                    lx - drag.start_x,
                    ly - drag.start_y,
                    RULER_MIN_LENGTH,
                    max_len,
                );
                self.cx = nx;
                self.cy = ny;
                self.length = nlen;
            }
        }
        true
    }

    /// Re-evaluates live rotation snapping when `Alt` is pressed or released mid-rotate.
    pub fn update_drag_modifiers(&mut self, guides: &GuidesSettings, alt_key: bool) -> bool {
        let Some(drag) = self.drag else {
            return false;
        };
        if drag.mode != RulerDragMode::Rotate {
            return false;
        }
        let cur_angle = angle_deg_from_center(self.cx, self.cy, drag.last_x, drag.last_y);
        let delta = cur_angle - drag.rotate_start_pointer_angle;
        let raw_next = drag.origin_angle_deg + delta;
        let snap_enabled = guides.enabled && guides.ruler_angle_snap;
        let next = snap_ruler_angle(raw_next, snap_enabled, alt_key);
        if (next - self.angle_deg).abs() > 1e-4 {
            self.angle_deg = next;
            true
        } else {
            false
        }
    }

    pub fn finish_drag(&mut self) -> bool {
        self.drag.take().is_some()
    }

    /// Cancels an active move/rotate/resize drag and restores its pre-drag geometry.
    pub fn cancel_drag(&mut self) -> bool {
        let Some(drag) = self.drag.take() else {
            return false;
        };
        self.cx = drag.origin_cx;
        self.cy = drag.origin_cy;
        self.length = drag.origin_length;
        self.angle_deg = drag.origin_angle_deg;
        true
    }

    /// Smooth wheel micro-rotation (`±1°`, or `±5°` with `Shift`).
    pub fn rotate_by_wheel(&mut self, delta: ScrollDelta, shift: bool) -> bool {
        let y = match delta {
            ScrollDelta::Lines(d) => d.y,
            ScrollDelta::Pixels(d) => f32::from(d.y),
        };
        if !y.is_finite() || y.abs() < 1e-4 {
            return false;
        }
        let step = if shift { 5.0 } else { 1.0 };
        // GPUI reports negative y for scrolling down (matching main's deltaY > 0 => +step).
        let dir = if y < 0.0 { 1.0 } else { -1.0 };
        self.angle_deg = normalize_angle_deg(((self.angle_deg + dir * step) * 10.0).round() / 10.0);
        true
    }

    pub fn toggle_0_90(&mut self) {
        self.angle_deg = if self.angle_deg.abs() < 1.0 {
            90.0
        } else {
            0.0
        };
    }

    pub fn rotate_plus_90(&mut self) {
        self.angle_deg = normalize_angle_deg((self.angle_deg / 90.0).round() * 90.0 + 90.0);
    }

    pub fn cycle_unit(&mut self) {
        self.unit = self.unit.next();
    }

    pub fn set_active_trace(&mut self, edge: Option<RulerEdge>, distance_px: Option<f32>) {
        self.active_edge = edge;
        self.active_trace_px = edge.and(distance_px).filter(|d| d.is_finite() && *d > 1.0);
    }

    pub fn clear_active_trace(&mut self) {
        self.active_edge = None;
        self.active_trace_px = None;
    }

    /// Projects a viewport-local point onto the ruler's top or bottom edge when
    /// the ruler is open and `guides.enabled && guides.ruler_edge_snap` are active.
    pub fn snap_viewport_point(
        &self,
        lx: f32,
        ly: f32,
        locked_edge: Option<RulerEdge>,
        stroke_padding_px: f32,
        guides: &GuidesSettings,
    ) -> RulerProjection {
        if !self.open || !guides.enabled || !guides.ruler_edge_snap {
            return RulerProjection {
                snapped: false,
                edge: None,
                x: lx,
                y: ly,
                along_px: 0.0,
                perp_px: 0.0,
            };
        }
        project_point_to_ruler_edge(
            lx,
            ly,
            self.cx,
            self.cy,
            self.length,
            self.thickness,
            self.angle_deg,
            RULER_EDGE_SNAP_THRESHOLD_PX,
            locked_edge,
            stroke_padding_px,
        )
    }

    /// Attempts to capture a magnetic ruler edge at pointer down for supported
    /// drawing tools (`Pen`, `Highlighter`, `Line`, `Arrow`).
    #[allow(clippy::too_many_arguments)]
    pub fn try_begin_edge_capture(
        &mut self,
        tool: Tool,
        lx: f32,
        ly: f32,
        zoom: f32,
        ink: &InkSettings,
        shape: &ShapeStyle,
        guides: &GuidesSettings,
        alt_key: bool,
    ) -> Option<(RulerSnapSession, f32, f32)> {
        if !self.open || alt_key || !guides.enabled || !guides.ruler_edge_snap {
            return None;
        }
        let stroke_pad_px = stroke_edge_padding_px(tool, ink, shape, zoom)?;
        let proj = self.snap_viewport_point(lx, ly, None, stroke_pad_px, guides);
        let edge = proj.edge.filter(|_| proj.snapped)?;
        self.set_active_trace(Some(edge), Some(0.0));
        Some((
            RulerSnapSession {
                edge,
                start_along_px: proj.along_px,
                stroke_pad_px,
            },
            proj.x,
            proj.y,
        ))
    }

    /// Projects a move point along an already-latched [`RulerSnapSession`] and
    /// updates the live distance trace on the ruler HUD.
    pub fn project_session_point(
        &mut self,
        session: RulerSnapSession,
        lx: f32,
        ly: f32,
        guides: &GuidesSettings,
    ) -> (f32, f32) {
        let proj =
            self.snap_viewport_point(lx, ly, Some(session.edge), session.stroke_pad_px, guides);
        if proj.snapped {
            self.set_active_trace(
                proj.edge,
                Some((proj.along_px - session.start_along_px).abs()),
            );
            (proj.x, proj.y)
        } else {
            (lx, ly)
        }
    }

    /// Formatted angle text for the HUD pill (never displays `-0.0°`).
    pub fn angle_label(&self) -> String {
        let display = if self.angle_deg.abs() < 0.05 {
            0.0
        } else {
            self.angle_deg
        };
        format!("{display:.1}°")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px};

    #[test]
    fn ruler_angle_normalization_and_magnetic_detents() {
        assert_eq!(normalize_angle_deg(0.0), 0.0);
        assert_eq!(normalize_angle_deg(-0.0), 0.0);
        assert_eq!(normalize_angle_deg(360.0), 0.0);
        assert_eq!(normalize_angle_deg(270.0), -90.0);
        assert_eq!(normalize_angle_deg(-180.0), 180.0);
        assert_eq!(normalize_angle_deg(f32::NAN), 0.0);

        // Cardinal/diagonal detents have a 3.2° pull threshold.
        assert_eq!(snap_ruler_angle(3.1, true, false), 0.0);
        assert_eq!(snap_ruler_angle(42.0, true, false), 45.0);
        assert_eq!(snap_ruler_angle(-92.8, true, false), -90.0);
        assert_eq!(snap_ruler_angle(3.5, true, false), 3.5);

        // Non-cardinal 15° multiples have a 2.1° pull threshold.
        assert_eq!(snap_ruler_angle(16.9, true, false), 15.0);
        assert_eq!(snap_ruler_angle(28.0, true, false), 30.0);
        assert_eq!(snap_ruler_angle(17.5, true, false), 17.5);

        // Alt bypass or snap disabled preserves fine 0.1° angle.
        assert_eq!(snap_ruler_angle(1.4, true, true), 1.4);
        assert_eq!(snap_ruler_angle(44.2, false, false), 44.2);
    }

    #[test]
    fn ruler_move_rotate_resize_and_cancel_restore_origin() {
        let mut r = VirtualRuler {
            open: true,
            ..Default::default()
        };
        r.ensure_positioned(1200.0, 800.0);
        let init = (r.cx, r.cy, r.length, r.angle_deg);
        let guides = GuidesSettings::default();

        // Move and finish commits new center (clamped inside viewport).
        assert_eq!(r.hit_test(r.cx, r.cy), Some(RulerHitPart::Body));
        r.begin_drag(RulerHitPart::Body, r.cx, r.cy);
        r.update_drag(r.cx + 80.0, r.cy - 40.0, 1200.0, 800.0, &guides, false);
        assert!(r.finish_drag());
        assert!((r.cx - (init.0 + 80.0)).abs() < 1e-3);
        assert!((r.cy - (init.1 - 40.0)).abs() < 1e-3);

        // Rotate with detent snapping, then live Alt bypass, then cancel restores origin!
        let before_rot = (r.cx, r.cy, r.length, r.angle_deg);
        let knob_x = r.cx + (r.length * 0.5 - 34.0);
        assert_eq!(r.hit_test(knob_x, r.cy), Some(RulerHitPart::RotateRight));
        r.begin_drag(RulerHitPart::RotateRight, knob_x, r.cy);
        // Aim ~43° clockwise -> snaps to 45° with detents enabled.
        let rad = 43.0_f32.to_radians();
        r.update_drag(
            r.cx + 200.0 * rad.cos(),
            r.cy + 200.0 * rad.sin(),
            1200.0,
            800.0,
            &guides,
            false,
        );
        assert_eq!(r.angle_deg, 45.0);
        assert!(is_on_angle_detent(r.angle_deg));
        // Holding Alt mid-rotate releases the 45° detent to 43.0°.
        assert!(r.update_drag_modifiers(&guides, true));
        assert!((r.angle_deg - 43.0).abs() < 0.15);
        // Cancelling restores pre-rotate angle cleanly.
        assert!(r.cancel_drag());
        assert_eq!((r.cx, r.cy, r.length, r.angle_deg), before_rot);

        // Resize right end keeps left end anchored in viewport space.
        let left_end_before = r.cx - r.length * 0.5;
        let right_edge_x = r.cx + r.length * 0.5;
        assert_eq!(
            r.hit_test(right_edge_x, r.cy),
            Some(RulerHitPart::ResizeRight)
        );
        r.begin_drag(RulerHitPart::ResizeRight, right_edge_x, r.cy);
        r.update_drag(right_edge_x + 120.0, r.cy, 1200.0, 800.0, &guides, false);
        assert!(r.finish_drag());
        assert!((r.length - (before_rot.2 + 120.0)).abs() < 1.0);
        let left_end_after = r.cx - r.length * 0.5;
        assert!((left_end_after - left_end_before).abs() < 0.6);

        // Wheel rotation (±1°, ±5° with Shift) and quick controls.
        assert!(r.rotate_by_wheel(ScrollDelta::Lines(point(0.0, -3.0)), false));
        assert_eq!(r.angle_deg, 1.0);
        assert!(r.rotate_by_wheel(ScrollDelta::Lines(point(0.0, -3.0)), true));
        assert_eq!(r.angle_deg, 6.0);
        r.rotate_plus_90();
        assert_eq!(r.angle_deg, 90.0);
        r.toggle_0_90();
        assert_eq!(r.angle_deg, 0.0);
        r.toggle_0_90();
        assert_eq!(r.angle_deg, 90.0);
        r.cycle_unit();
        assert_eq!(r.unit, RulerUnit::In);
        r.cycle_unit();
        assert_eq!(r.unit, RulerUnit::Pt);
        r.cycle_unit();
        assert_eq!(r.unit, RulerUnit::Cm);
    }

    #[test]
    fn ruler_edge_capture_projection_and_release_for_supported_tools() {
        let mut r = VirtualRuler {
            open: true,
            cx: 500.0,
            cy: 400.0,
            length: 400.0,
            thickness: 68.0,
            angle_deg: 0.0,
            ..Default::default()
        };

        let ink = InkSettings::default();
        let shape = ShapeStyle::default();
        let guides = GuidesSettings::default();

        // Top edge sits at y = 400 - 34 = 366. Clicking at y = 356 (10px above) captures Top edge.
        for tool in [Tool::Pen, Tool::Highlighter, Tool::Line, Tool::Arrow] {
            let captured =
                r.try_begin_edge_capture(tool, 420.0, 356.0, 1.5, &ink, &shape, &guides, false);
            let (session, sx, sy) = captured.expect("supported tool must capture top edge");
            assert_eq!(session.edge, RulerEdge::Top);
            assert!((sx - 420.0).abs() < 1e-3);
            let expected_y = 400.0 - 34.0 - session.stroke_pad_px;
            assert!((sy - expected_y).abs() < 1e-3);

            // Moving diagonally away still stays locked to the exact top edge line and updates live trace.
            let (mx, my) = r.project_session_point(session, 580.0, 290.0, &guides);
            assert!((mx - 580.0).abs() < 1e-3);
            assert!((my - expected_y).abs() < 1e-3);
            assert_eq!(r.active_edge, Some(RulerEdge::Top));
            assert!((r.active_trace_px.unwrap() - 160.0).abs() < 1e-3);

            // Release clears active highlight and trace.
            r.clear_active_trace();
            assert_eq!(r.active_edge, None);
            assert_eq!(r.active_trace_px, None);
        }

        // Unsupported tools (Eraser, Rectangle, Ellipse, Polygon, Select, Hand, Text) never capture.
        for tool in [
            Tool::Eraser,
            Tool::Rectangle,
            Tool::Ellipse,
            Tool::Polygon,
            Tool::FreeformShape,
            Tool::Select,
            Tool::Lasso,
            Tool::Hand,
            Tool::Text,
        ] {
            assert!(
                r.try_begin_edge_capture(tool, 420.0, 356.0, 1.0, &ink, &shape, &guides, false)
                    .is_none(),
                "{tool:?} must not snap to ruler edge"
            );
        }

        // Alt bypass, guides.enabled = false, and guides.ruler_edge_snap = false all disable capture.
        assert!(
            r.try_begin_edge_capture(Tool::Pen, 420.0, 356.0, 1.0, &ink, &shape, &guides, true)
                .is_none()
        );
        let mut no_edge = guides;
        no_edge.ruler_edge_snap = false;
        assert!(
            r.try_begin_edge_capture(Tool::Pen, 420.0, 356.0, 1.0, &ink, &shape, &no_edge, false)
                .is_none()
        );
        let mut disabled = guides;
        disabled.enabled = false;
        assert!(
            r.try_begin_edge_capture(Tool::Pen, 420.0, 356.0, 1.0, &ink, &shape, &disabled, false)
                .is_none()
        );
    }

    #[test]
    fn ruler_rotated_edge_projection_and_zoom_calibration() {
        let mut r = VirtualRuler {
            open: true,
            cx: 400.0,
            cy: 300.0,
            length: 400.0,
            thickness: 68.0,
            angle_deg: 45.0,
            ..Default::default()
        };

        let guides = GuidesSettings::default();
        // Bottom edge normal at 45° is (-sin45, cos45). Place point 40px along that normal.
        let rad = 45.0_f32.to_radians();
        let (sin, cos) = rad.sin_cos();
        let px_in = r.cx - 42.0 * sin;
        let py_in = r.cy + 42.0 * cos;
        let proj = r.snap_viewport_point(px_in, py_in, None, 2.0, &guides);
        assert!(proj.snapped);
        assert_eq!(proj.edge, Some(RulerEdge::Bottom));
        // Expected perpendicular offset is +(34 + 2) = 36px.
        let expected_x = r.cx - 36.0 * sin;
        let expected_y = r.cy + 36.0 * cos;
        assert!((proj.x - expected_x).abs() < 1e-2);
        assert!((proj.y - expected_y).abs() < 1e-2);

        // Zoom calibration: 72 pt = 1.00 in = 2.54 cm.
        assert_eq!(format_ruler_distance(72.0, 1.0, RulerUnit::In), "1.00 in");
        assert_eq!(format_ruler_distance(144.0, 2.0, RulerUnit::In), "1.00 in");
        assert_eq!(format_ruler_distance(72.0, 1.0, RulerUnit::Pt), "72 pt");
        assert_eq!(format_ruler_distance(72.0, 1.0, RulerUnit::Cm), "2.5 cm");

        // Tick density adapts cleanly across zoom levels.
        let ticks_25 = compute_ruler_ticks(560.0, 0.25, RulerUnit::Cm, RULER_TICK_PADDING_PX);
        let ticks_50 = compute_ruler_ticks(560.0, 0.5, RulerUnit::Cm, RULER_TICK_PADDING_PX);
        let ticks_200 = compute_ruler_ticks(560.0, 2.0, RulerUnit::Cm, RULER_TICK_PADDING_PX);
        let ticks_400 = compute_ruler_ticks(560.0, 4.0, RulerUnit::In, RULER_TICK_PADDING_PX);
        assert!(!ticks_25.is_empty());
        assert!(!ticks_50.is_empty());
        assert!(!ticks_200.is_empty());
        assert!(!ticks_400.is_empty());
        assert!(ticks_200.iter().any(|t| t.kind == RulerTickKind::Minor));
        assert!(ticks_400.iter().any(|t| t.kind == RulerTickKind::Medium));
        // Pixel-mode scroll delta also rotates smoothly.
        assert!(r.rotate_by_wheel(ScrollDelta::Pixels(point(px(0.0), px(12.0))), false));
        assert_eq!(r.angle_deg, 44.0);
        // Zero / NaN wheel deltas are ignored cleanly.
        assert!(!r.rotate_by_wheel(ScrollDelta::Lines(point(0.0, 0.0)), false));
        assert!(!r.rotate_by_wheel(ScrollDelta::Lines(point(0.0, f32::NAN)), false));
    }

    #[test]
    fn ruler_rotated_hit_test_and_cancellation_for_all_drag_modes() {
        let mut r = VirtualRuler {
            open: true,
            cx: 500.0,
            cy: 400.0,
            length: 400.0,
            thickness: 68.0,
            angle_deg: 90.0,
            ..Default::default()
        }; // Vertical ruler: +along goes down (+Y), +perp goes left (-X).
        let guides = GuidesSettings::default();

        // Hit-test along the rotated vertical axis.
        assert_eq!(r.hit_test(500.0, 400.0), Some(RulerHitPart::Body));
        assert_eq!(
            r.hit_test(500.0, 400.0 - 200.0),
            Some(RulerHitPart::ResizeLeft)
        );
        assert_eq!(
            r.hit_test(500.0, 400.0 + 200.0),
            Some(RulerHitPart::ResizeRight)
        );
        assert_eq!(
            r.hit_test(500.0, 400.0 - 166.0),
            Some(RulerHitPart::RotateLeft)
        );
        assert_eq!(
            r.hit_test(500.0, 400.0 + 166.0),
            Some(RulerHitPart::RotateRight)
        );
        // Outside body (42px right of center, where half_thick=34) misses body so edge capture works.
        assert_eq!(r.hit_test(542.0, 400.0), None);

        // Cancel during Move restores exact origin.
        r.begin_drag(RulerHitPart::Body, 500.0, 400.0);
        assert_eq!(r.drag_cursor(), Some(CursorStyle::ClosedHand));
        r.update_drag(650.0, 520.0, 1200.0, 800.0, &guides, false);
        assert!(r.cancel_drag());
        assert_eq!(
            (r.cx, r.cy, r.length, r.angle_deg),
            (500.0, 400.0, 400.0, 90.0)
        );
        assert!(!r.is_dragging());

        // Cancel during ResizeLeft restores exact origin length & center.
        r.begin_drag(RulerHitPart::ResizeLeft, 500.0, 200.0);
        assert_eq!(r.drag_cursor(), Some(CursorStyle::ResizeLeftRight));
        r.update_drag(500.0, 100.0, 1200.0, 800.0, &guides, false);
        assert!((r.length - 500.0).abs() < 1.0);
        assert!(r.cancel_drag());
        assert_eq!(
            (r.cx, r.cy, r.length, r.angle_deg),
            (500.0, 400.0, 400.0, 90.0)
        );

        // Locked edge clamps smoothly at ±(length/2 + 24px) even when hand overshoots far away.
        let ink = InkSettings::default();
        let shape = ShapeStyle::default();
        let (session, sx, _) = r
            .try_begin_edge_capture(Tool::Pen, 542.0, 400.0, 1.0, &ink, &shape, &guides, false)
            .expect("top edge of 90° vertical ruler lies on +X side");
        assert_eq!(session.edge, RulerEdge::Top);
        assert!((sx - (500.0 + 34.0 + session.stroke_pad_px)).abs() < 1e-2);
        let (mx, my) = r.project_session_point(session, 700.0, 900.0, &guides);
        assert!((mx - sx).abs() < 1e-2);
        assert!((my - (400.0 + 200.0 + RULER_LOCKED_OVERSHOOT_PX)).abs() < 1e-2);
    }

    #[test]
    fn ruler_stroke_padding_scales_with_zoom_and_shortcut_wiring_works() {
        let ink = InkSettings {
            pen_width: 4.0,
            highlighter_width: 20.0,
            ..Default::default()
        };
        let shape = ShapeStyle {
            width: 6.0,
            ..Default::default()
        };

        let pen_1x = stroke_edge_padding_px(Tool::Pen, &ink, &shape, 1.0).unwrap();
        let pen_2x = stroke_edge_padding_px(Tool::Pen, &ink, &shape, 2.0).unwrap();
        assert!((pen_1x - 2.0).abs() < 1e-4);
        assert!((pen_2x - 4.0).abs() < 1e-4);

        let hl_1x = stroke_edge_padding_px(Tool::Highlighter, &ink, &shape, 1.0).unwrap();
        assert!((hl_1x - 4.5).abs() < 1e-4);

        let line_2x = stroke_edge_padding_px(Tool::Line, &ink, &shape, 2.0).unwrap();
        let arrow_2x = stroke_edge_padding_px(Tool::Arrow, &ink, &shape, 2.0).unwrap();
        assert!((line_2x - 6.0).abs() < 1e-4);
        assert_eq!(line_2x, arrow_2x);
        assert_eq!(
            stroke_edge_padding_px(Tool::Eraser, &ink, &shape, 1.0),
            None
        );

        // Shortcut 'r' and Persian 'ق' resolve to Action::ToggleRuler.
        let mods = gpui::Modifiers::default();
        assert_eq!(
            crate::app::resolve_key_shortcut("r", Some("r"), mods, true, 0, 5, 1),
            Some(crate::app::KeyCommand::Action(
                crate::app::Action::ToggleRuler
            ))
        );
        assert_eq!(
            crate::app::resolve_key_shortcut("ق", Some("ق"), mods, true, 0, 5, 1),
            Some(crate::app::KeyCommand::Action(
                crate::app::Action::ToggleRuler
            ))
        );
    }
}
