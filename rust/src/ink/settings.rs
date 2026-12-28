//! Per-tab and global ink, highlighter, eraser, and input tool settings.
//!
//! Matches `v11.3.0` defaults and per-mode pen preset behavior (`src/core/pen-modes.ts`,
//! `src/core/store.ts`).

use crate::input::{PressureCurve, PressureStrength, SpacebarBehavior};

/// Pen rendering mode (`INK-01`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum PenMode {
    /// Fixed uniform width regardless of pressure.
    Basic,
    /// Variable-width Two-Circle Bitangent Capsule ribbon.
    #[default]
    Pressure,
    /// Angled flat 35° calligraphy nib whose width follows stroke direction.
    Calligraphy,
}

impl PenMode {
    pub const ALL: [Self; 3] = [Self::Basic, Self::Pressure, Self::Calligraphy];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Basic => "Basic",
            Self::Pressure => "Pressure",
            Self::Calligraphy => "Calligraphy",
        }
    }

    pub const fn default_width(self) -> f32 {
        match self {
            Self::Calligraphy => 10.0,
            Self::Basic | Self::Pressure => 3.0,
        }
    }
}

/// Remembered width and opacity for a single [`PenMode`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PenModePreset {
    pub width: f32,
    pub opacity: f32,
}

/// Causal One-Euro smoothing strength (`INK-02`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum SmoothingPreset {
    None,
    #[default]
    Subtle,
    Medium,
    High,
}

impl SmoothingPreset {
    pub const ALL: [Self; 4] = [Self::None, Self::Subtle, Self::Medium, Self::High];

    pub const fn label(self) -> &'static str {
        match self {
            Self::None => "None",
            Self::Subtle => "Subtle",
            Self::Medium => "Medium",
            Self::High => "High",
        }
    }

    /// Screen-pixel minimum knot spacing matching `src/annotations/tools/pen.ts`.
    pub const fn target_screen_spacing(self) -> f32 {
        match self {
            Self::None => 0.45,
            Self::Subtle => 1.25,
            Self::Medium => 2.0,
            Self::High => 3.0,
        }
    }
}

/// Pen drawing cursor style (`INK-01`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum PenCursor {
    #[default]
    Pen,
    Dot,
    Circle,
    Crosshair,
}

impl PenCursor {
    pub const ALL: [Self; 4] = [Self::Pen, Self::Dot, Self::Circle, Self::Crosshair];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Pen => "Pen",
            Self::Dot => "Dot",
            Self::Circle => "Circle",
            Self::Crosshair => "Cross",
        }
    }
}

/// Highlighter tip geometry (`INK-06`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum HighlighterTip {
    #[default]
    Round,
    Chisel,
    Rectangle,
}

impl HighlighterTip {
    pub const ALL: [Self; 3] = [Self::Round, Self::Chisel, Self::Rectangle];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Round => "Round",
            Self::Chisel => "Chisel",
            Self::Rectangle => "Rect",
        }
    }
}

/// Highlighter compositing policy (`INK-06`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum HighlighterBlendMode {
    /// Multiply-calibrated on light/warm tints, screen-calibrated on dark tints.
    #[default]
    Multiply,
    /// Direct translucent source-over compositing.
    SourceOver,
}

impl HighlighterBlendMode {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Multiply => "Multiply",
            Self::SourceOver => "Normal",
        }
    }
}

/// Highlighter cursor style (`INK-06`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum HighlighterCursor {
    #[default]
    Rectangle,
    Chisel,
    Circle,
    Crosshair,
    Dot,
}

impl HighlighterCursor {
    pub const ALL: [Self; 5] = [
        Self::Rectangle,
        Self::Chisel,
        Self::Circle,
        Self::Crosshair,
        Self::Dot,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Rectangle => "Rect",
            Self::Chisel => "Chisel",
            Self::Circle => "Circle",
            Self::Crosshair => "Cross",
            Self::Dot => "Dot",
        }
    }
}

/// Smart eraser behavior mode (`INK-07`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum EraserMode {
    /// Deletes entire intersected pen/highlighter strokes or annotation boxes.
    #[default]
    Stroke,
    /// Deletes any intersected unlocked annotation.
    Object,
    /// Geometrically slices pen/highlighter strokes around the eraser radius.
    Pixel,
}

impl EraserMode {
    pub const ALL: [Self; 3] = [Self::Stroke, Self::Object, Self::Pixel];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Stroke => "Stroke",
            Self::Object => "Object",
            Self::Pixel => "Pixel",
        }
    }
}

/// Eraser cursor style (`INK-07`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub enum EraserCursor {
    #[default]
    Circle,
    Dot,
    Crosshair,
    Eraser,
}

impl EraserCursor {
    pub const ALL: [Self; 4] = [Self::Circle, Self::Dot, Self::Crosshair, Self::Eraser];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Circle => "Circle",
            Self::Dot => "Dot",
            Self::Crosshair => "Cross",
            Self::Eraser => "Eraser",
        }
    }
}

/// Per-tab isolated ink, highlighter, and eraser tool configuration (`NAV-03`, `INK-01..07`).
#[derive(Clone, Debug, PartialEq)]
pub struct InkSettings {
    // Pen settings
    pub pen_mode: PenMode,
    pub pen_color: u32,
    pub pen_width: f32,
    pub pen_opacity: f32,
    pub pen_cursor: PenCursor,
    pub pen_preset_basic: Option<PenModePreset>,
    pub pen_preset_pressure: Option<PenModePreset>,
    pub pen_preset_calligraphy: Option<PenModePreset>,

    // Shared ink physics
    pub smoothing: SmoothingPreset,
    pub pressure_curve: PressureCurve,
    pub pressure_strength: PressureStrength,
    pub mouse_pressure_simulation: bool,
    pub hold_to_shape: bool,

    // Highlighter settings
    pub highlighter_color: u32,
    pub highlighter_width: f32,
    pub highlighter_opacity: f32,
    pub highlighter_tip: HighlighterTip,
    pub highlighter_blend_mode: HighlighterBlendMode,
    pub highlighter_straight_line: bool,
    pub highlighter_pressure_enabled: bool,
    pub highlighter_cursor: HighlighterCursor,

    // Eraser settings
    pub eraser_mode: EraserMode,
    pub eraser_width: f32,
    pub eraser_cursor: EraserCursor,
}

impl Default for InkSettings {
    fn default() -> Self {
        Self {
            pen_mode: PenMode::Pressure,
            pen_color: 0x4f46e5,
            pen_width: 3.0,
            pen_opacity: 1.0,
            pen_cursor: PenCursor::Pen,
            pen_preset_basic: None,
            pen_preset_pressure: None,
            pen_preset_calligraphy: None,
            smoothing: SmoothingPreset::Subtle,
            pressure_curve: PressureCurve::Linear,
            pressure_strength: PressureStrength::Balanced,
            mouse_pressure_simulation: true,
            hold_to_shape: true,
            highlighter_color: 0xfef08a,
            highlighter_width: 20.0,
            highlighter_opacity: 0.30,
            highlighter_tip: HighlighterTip::Round,
            highlighter_blend_mode: HighlighterBlendMode::Multiply,
            highlighter_straight_line: false,
            highlighter_pressure_enabled: true,
            highlighter_cursor: HighlighterCursor::Rectangle,
            eraser_mode: EraserMode::Stroke,
            eraser_width: 24.0,
            eraser_cursor: EraserCursor::Circle,
        }
    }
}

impl InkSettings {
    /// Switches [`PenMode`] while saving the outgoing mode's `(width, opacity)`
    /// into its independent preset and restoring the incoming mode's preset
    /// (matching `changeMode` in `src/core/pen-modes.ts`).
    pub fn set_pen_mode(&mut self, next: PenMode) {
        if self.pen_mode == next {
            return;
        }
        let current_preset = PenModePreset {
            width: self.pen_width,
            opacity: self.pen_opacity,
        };
        match self.pen_mode {
            PenMode::Basic => self.pen_preset_basic = Some(current_preset),
            PenMode::Pressure => self.pen_preset_pressure = Some(current_preset),
            PenMode::Calligraphy => self.pen_preset_calligraphy = Some(current_preset),
        }

        let restored = match next {
            PenMode::Basic => self.pen_preset_basic,
            PenMode::Pressure => self.pen_preset_pressure,
            PenMode::Calligraphy => self.pen_preset_calligraphy,
        };

        self.pen_mode = next;
        match restored {
            Some(p) => {
                self.pen_width = clamp_pen_width(p.width);
                self.pen_opacity = clamp_pen_opacity(p.opacity);
            }
            None => {
                self.pen_width = next.default_width();
                self.pen_opacity = 1.0;
            }
        }
    }

    pub fn set_pen_width(&mut self, width: f32) {
        self.pen_width = clamp_pen_width(width);
    }

    pub fn set_pen_opacity(&mut self, opacity: f32) {
        self.pen_opacity = clamp_pen_opacity(opacity);
    }

    pub fn set_highlighter_width(&mut self, width: f32) {
        self.highlighter_width = clamp_highlighter_width(width);
    }

    pub fn set_highlighter_opacity(&mut self, opacity: f32) {
        self.highlighter_opacity = clamp_highlighter_opacity(opacity);
    }

    pub fn set_eraser_width(&mut self, width: f32) {
        self.eraser_width = clamp_eraser_width(width);
    }

    #[inline]
    pub fn eraser_radius(&self) -> f32 {
        (self.eraser_width * 0.5).max(3.0)
    }
}

/// Global input hardware preferences shared across all open tabs
/// (matching `GLOBAL_INPUT_TOOL_SETTING_KEYS` in `src/core/store.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GlobalInputSettings {
    pub palm_rejection_enabled: bool,
    pub stylus_inverted_eraser_enabled: bool,
    pub spacebar_behavior: SpacebarBehavior,
}

impl Default for GlobalInputSettings {
    fn default() -> Self {
        Self {
            palm_rejection_enabled: true,
            stylus_inverted_eraser_enabled: true,
            spacebar_behavior: SpacebarBehavior::TogglePan,
        }
    }
}

#[inline]
pub fn clamp_pen_width(width: f32) -> f32 {
    if width.is_finite() {
        width.clamp(0.5, 50.0)
    } else {
        3.0
    }
}

#[inline]
pub fn clamp_pen_opacity(opacity: f32) -> f32 {
    if opacity.is_finite() {
        opacity.clamp(0.05, 1.0)
    } else {
        1.0
    }
}

#[inline]
pub fn clamp_highlighter_width(width: f32) -> f32 {
    if width.is_finite() {
        width.clamp(2.0, 100.0)
    } else {
        20.0
    }
}

#[inline]
pub fn clamp_highlighter_opacity(opacity: f32) -> f32 {
    if opacity.is_finite() {
        opacity.clamp(0.10, 0.90)
    } else {
        0.30
    }
}

#[inline]
pub fn clamp_eraser_width(width: f32) -> f32 {
    if width.is_finite() {
        width.clamp(6.0, 100.0)
    } else {
        24.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pen_modes_remember_independent_width_and_opacity_presets() {
        let mut s = InkSettings::default();
        assert_eq!(s.pen_mode, PenMode::Pressure);
        assert_eq!(s.pen_width, 3.0);
        assert_eq!(s.pen_opacity, 1.0);

        s.set_pen_width(5.0);
        s.set_pen_opacity(0.8);

        // Switching to Calligraphy starts at default 10pt / 100% opacity.
        s.set_pen_mode(PenMode::Calligraphy);
        assert_eq!(s.pen_mode, PenMode::Calligraphy);
        assert_eq!(s.pen_width, 10.0);
        assert_eq!(s.pen_opacity, 1.0);
        s.set_pen_width(14.0);
        s.set_pen_opacity(0.65);

        // Switching to Basic starts at default 3pt / 100%.
        s.set_pen_mode(PenMode::Basic);
        assert_eq!(s.pen_width, 3.0);
        assert_eq!(s.pen_opacity, 1.0);
        s.set_pen_width(2.0);

        // Returning to Pressure restores 5pt / 80%.
        s.set_pen_mode(PenMode::Pressure);
        assert!((s.pen_width - 5.0).abs() < 1e-6);
        assert!((s.pen_opacity - 0.8).abs() < 1e-6);

        // Returning to Calligraphy restores 14pt / 65%.
        s.set_pen_mode(PenMode::Calligraphy);
        assert!((s.pen_width - 14.0).abs() < 1e-6);
        assert!((s.pen_opacity - 0.65).abs() < 1e-6);
    }
}
