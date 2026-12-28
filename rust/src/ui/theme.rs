use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::prelude::*;
use gpui::{
    BorderStyle, Bounds, BoxShadow, Canvas, Corners, Div, Edges, Hsla, ObjectFit, Pixels,
    RenderImage, canvas, div, img, point, px, quad, rgb, rgba, size, transparent_black,
};

pub const FONT_UI: &str = "Plus Jakarta Sans";
pub const FONT_MONO: &str = "JetBrains Mono";

pub const SIDEBAR_W: f32 = 304.0;
pub const SHELF_SIDEBAR_W: f32 = 268.0;
pub const SHELF_HEADER_H: f32 = 58.0;
pub const POPOVER_W: f32 = 320.0;
pub const VIEW_POPOVER_W: f32 = 284.0;
pub const EDGE_BAR_VERTICAL_W: f32 = 54.0;

/// Accent brand presets matching `settings-templates.ts`.
pub const ACCENT_PRESETS: [(&str, u32); 8] = [
    ("Indigo", 0x6366f1),
    ("Violet", 0x8b5cf6),
    ("Emerald", 0x10b981),
    ("Rose", 0xf43f5e),
    ("Amber", 0xf59e0b),
    ("Cyan", 0x06b6d4),
    ("Cobalt", 0x2563eb),
    ("Crimson", 0xdc2626),
];

/// Theme light/dark preference (`System` default, matching `visual.md`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

impl ThemeMode {
    pub const ALL: [Self; 3] = [Self::System, Self::Light, Self::Dark];

    pub const fn label(self) -> &'static str {
        match self {
            Self::System => "System",
            Self::Light => "Light",
            Self::Dark => "Dark",
        }
    }

    pub const fn resolve_dark(self, system_dark: bool) -> bool {
        match self {
            Self::System => system_dark,
            Self::Light => false,
            Self::Dark => true,
        }
    }
}

/// Six curated dual-mode Neo-Brutalist color palettes (`visual.md` §5.1).
/// Classic Brut (`Classic`) is the default. Default Studio is intentionally excluded.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum NeoPalette {
    #[default]
    Classic,
    Matcha,
    Carbon,
    Cobalt,
    Paper,
    Custom,
}

impl NeoPalette {
    pub const ALL: [Self; 6] = [
        Self::Classic,
        Self::Matcha,
        Self::Carbon,
        Self::Cobalt,
        Self::Paper,
        Self::Custom,
    ];

    pub const fn name(self) -> &'static str {
        match self {
            Self::Classic => "Classic Brut",
            Self::Matcha => "Matcha Tangerine",
            Self::Carbon => "Carbon Slate",
            Self::Cobalt => "Blueprint Gold",
            Self::Paper => "Swiss Ink",
            Self::Custom => "Custom Accent",
        }
    }

    pub const fn caption(self) -> &'static str {
        match self {
            Self::Classic => "Slate dots · Amber & acid-lime plates",
            Self::Matcha => "Botanical sage · Warm tangerine punch",
            Self::Carbon => "Deep matte graphite · Smoked teal plates",
            Self::Cobalt => "Drafting cobalt · Signal yellow plates",
            Self::Paper => "Architectural mono · High-contrast ink",
            Self::Custom => "Driven live by your Accent Brand Color",
        }
    }
}

/// UI control density (`visual.md` §3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UiDensity {
    #[default]
    Comfortable,
    Compact,
}

impl UiDensity {
    pub const ALL: [Self; 2] = [Self::Comfortable, Self::Compact];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Comfortable => "Comfortable",
            Self::Compact => "Compact",
        }
    }
}

/// Numeric readout typography toggle (`visual.md` §3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NumberFont {
    #[default]
    Mono,
    App,
}

impl NumberFont {
    pub const ALL: [Self; 2] = [Self::Mono, Self::App];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Mono => "JetBrains Mono",
            Self::App => "App Font",
        }
    }

    pub const fn family(self) -> &'static str {
        match self {
            Self::Mono => FONT_MONO,
            Self::App => FONT_UI,
        }
    }
}

/// Six selectable editor toolbar icon styles (`visual.md` §4, `TOOL_ICON_STYLES`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolIconStyle {
    #[default]
    Colored,
    Legacy,
    Lucide,
    Phosphor,
    MaterialSymbols,
    Tabler,
}

impl ToolIconStyle {
    pub const ALL: [Self; 6] = [
        Self::Colored,
        Self::Legacy,
        Self::Lucide,
        Self::Phosphor,
        Self::MaterialSymbols,
        Self::Tabler,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Colored => "Colored",
            Self::Legacy => "Filled Accent",
            Self::Lucide => "Lucide",
            Self::Phosphor => "Phosphor",
            Self::MaterialSymbols => "Material",
            Self::Tabler => "Tabler",
        }
    }

    pub const fn caption(self) -> &'static str {
        match self {
            Self::Colored => "Dynamic ink-tinted outline icons",
            Self::Legacy => "Filled ink body with crisp contours",
            Self::Lucide => "Clean geometric stroke set",
            Self::Phosphor => "Duotone tactile strokes",
            Self::MaterialSymbols => "Solid bold symbol silhouettes",
            Self::Tabler => "Rounded crisp vector strokes",
        }
    }
}

/// Toolbar docking / floating position (`TBR-01`, `src/ui/toolbar-dock.ts`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolbarDock {
    #[default]
    Top,
    Bottom,
    Left,
    Right,
    Float,
}

impl ToolbarDock {
    pub const ALL: [Self; 5] = [
        Self::Top,
        Self::Bottom,
        Self::Left,
        Self::Right,
        Self::Float,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Top => "Top",
            Self::Bottom => "Bottom",
            Self::Left => "Left",
            Self::Right => "Right",
            Self::Float => "Floating",
        }
    }

    pub const fn is_vertical(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }

    pub const fn is_edge_docked(self) -> bool {
        !matches!(self, Self::Float)
    }
}

/// Popover opening trigger behavior for configurable tools (`TBR-01`, `settings-templates.ts`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToolbarPopoverTrigger {
    /// Select tool first; click active tool again (or double-click / right-click) to open popover.
    #[default]
    DoubleClick,
    /// Open tool popover immediately on single-click when selecting a configurable tool.
    SingleClick,
}

impl ToolbarPopoverTrigger {
    pub const ALL: [Self; 2] = [Self::DoubleClick, Self::SingleClick];

    pub const fn label(self) -> &'static str {
        match self {
            Self::DoubleClick => "Double-Click",
            Self::SingleClick => "Single-Click",
        }
    }
}

/// UI appearance & workspace settings (session-scoped; persistence belongs to Phase 6).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UiSettings {
    pub theme_mode: ThemeMode,
    pub palette: NeoPalette,
    pub custom_accent: u32,
    pub density: UiDensity,
    pub number_font: NumberFont,
    pub tool_icon_style: ToolIconStyle,
    pub show_page_shadows: bool,
    pub toolbar_dock: ToolbarDock,
    pub toolbar_edge_bar: bool,
    pub toolbar_float_pos: Option<(f32, f32)>,
    pub toolbar_popover_trigger: ToolbarPopoverTrigger,
    pub auto_hide_header_in_fullscreen: bool,
    pub focus_mode: bool,
    pub reduced_motion: bool,
}

impl Default for UiSettings {
    fn default() -> Self {
        Self {
            theme_mode: ThemeMode::System,
            palette: NeoPalette::Classic,
            custom_accent: 0x6366f1,
            density: UiDensity::Comfortable,
            number_font: NumberFont::Mono,
            tool_icon_style: ToolIconStyle::Colored,
            show_page_shadows: true,
            toolbar_dock: ToolbarDock::Top,
            toolbar_edge_bar: false,
            toolbar_float_pos: None,
            toolbar_popover_trigger: ToolbarPopoverTrigger::DoubleClick,
            auto_hide_header_in_fullscreen: false,
            focus_mode: false,
            reduced_motion: false,
        }
    }
}

impl UiSettings {
    pub const fn edge_bar_active(&self) -> bool {
        self.toolbar_edge_bar && self.toolbar_dock.is_edge_docked()
    }

    pub const fn metrics(&self) -> LayoutMetrics {
        LayoutMetrics::for_density(self.density)
    }
}

/// Exact density-driven control dimensions from `visual.md` §3 & `tokens.css`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayoutMetrics {
    pub header_h: f32,
    pub control_h: f32,
    pub control_h_sm: f32,
    pub control_px: f32,
    pub control_font: f32,
    pub tool_btn: f32,
    pub tool_icon: f32,
    pub panel_pad: f32,
    pub sidebar_w: f32,
}

impl LayoutMetrics {
    pub const fn for_density(density: UiDensity) -> Self {
        match density {
            UiDensity::Comfortable => Self {
                header_h: 48.0,
                control_h: 32.0,
                control_h_sm: 26.0,
                control_px: 10.0,
                control_font: 12.0,
                tool_btn: 36.0,
                tool_icon: 18.0,
                panel_pad: 16.0,
                sidebar_w: SIDEBAR_W,
            },
            UiDensity::Compact => Self {
                header_h: 40.0,
                control_h: 27.0,
                control_h_sm: 22.0,
                control_px: 8.0,
                control_font: 11.5,
                tool_btn: 31.0,
                tool_icon: 16.0,
                panel_pad: 12.0,
                sidebar_w: SIDEBAR_W,
            },
        }
    }
}

/// Mixes two `0xRRGGBB` colors in linear-sRGB (`weight` is fraction of `a`, `0.0..=1.0`).
pub fn mix_rgb(a: u32, b: u32, weight: f32) -> u32 {
    let w = weight.clamp(0.0, 1.0);
    let ar = ((a >> 16) & 0xff) as f32;
    let ag = ((a >> 8) & 0xff) as f32;
    let ab = (a & 0xff) as f32;
    let br = ((b >> 16) & 0xff) as f32;
    let bg = ((b >> 8) & 0xff) as f32;
    let bb = (b & 0xff) as f32;
    let r = (ar * w + br * (1.0 - w)).round().clamp(0.0, 255.0) as u32;
    let g = (ag * w + bg * (1.0 - w)).round().clamp(0.0, 255.0) as u32;
    let bl = (ab * w + bb * (1.0 - w)).round().clamp(0.0, 255.0) as u32;
    (r << 16) | (g << 8) | bl
}

/// Pre-blends RGBA `(dot_rgb, alpha)` over opaque `bg_rgb` for exact dot-grid rendering.
pub fn blend_over_rgb(bg: u32, fg: u32, alpha: f32) -> [u8; 4] {
    let a = alpha.clamp(0.0, 1.0);
    let br = ((bg >> 16) & 0xff) as f32;
    let bg_c = ((bg >> 8) & 0xff) as f32;
    let bb = (bg & 0xff) as f32;
    let fr = ((fg >> 16) & 0xff) as f32;
    let fg_c = ((fg >> 8) & 0xff) as f32;
    let fb = (fg & 0xff) as f32;
    let r = (fr * a + br * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
    let g = (fg_c * a + bg_c * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
    let b = (fb * a + bb * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
    // GPUI RenderImage expects BGRA byte order.
    [b, g, r, 255]
}

/// Neo-Brutalist palette tokens matching `src/ui/styles/themes/neo-brutalist/tokens.css`.
#[derive(Clone, Copy)]
pub struct Palette {
    pub dark: bool,
    pub reduced_motion: bool,
    pub ink_hex: u32,
    pub backdrop_hex: u32,
    pub backdrop_editor_hex: u32,
    pub stage_dot_hex: u32,
    pub stage_dot_alpha: f32,
    pub ink: Hsla,
    pub ink_soft: Hsla,
    pub backdrop: Hsla,
    pub backdrop_editor: Hsla,
    pub dot: Hsla,
    pub surface: Hsla,
    pub surface_elevated: Hsla,
    pub surface_recessed: Hsla,
    pub surface_hover: Hsla,
    pub surface_active: Hsla,
    pub field_surface: Hsla,
    pub field_raised: Hsla,
    pub accent_shadow: Hsla,
    pub primary: Hsla,
    pub primary_fg: Hsla,
    pub secondary: Hsla,
    pub secondary_fg: Hsla,
    pub tile_1: Hsla,
    pub tile_2: Hsla,
    pub tile_3: Hsla,
    pub tile_4: Hsla,
    pub tile_5: Hsla,
    pub tile_6: Hsla,
    pub tile_ink: Hsla,
    pub text_primary: Hsla,
    pub text_secondary: Hsla,
    pub text_muted: Hsla,
    #[allow(dead_code)]
    pub danger: Hsla,
    #[allow(dead_code)]
    pub success: Hsla,
    #[allow(dead_code)]
    pub warning: Hsla,
    pub placeholder_paper: Hsla,
    pub placeholder_dot: Hsla,
    pub placeholder_line: Hsla,
}

impl Palette {
    pub fn classic(dark: bool) -> Self {
        Self::resolve(NeoPalette::Classic, dark, 0x6366f1)
    }

    pub fn resolve(kind: NeoPalette, dark: bool, custom_accent: u32) -> Self {
        let mut p = if dark {
            Self {
                dark: true,
                reduced_motion: false,
                ink_hex: 0x12151d,
                backdrop_hex: 0x244f6f,
                backdrop_editor_hex: 0x1f4562,
                stage_dot_hex: 0xbae1fa,
                stage_dot_alpha: 0.22,
                ink: rgb(0x12151d).into(),
                ink_soft: rgb(0x262c3a).into(),
                backdrop: rgb(0x244f6f).into(),
                backdrop_editor: rgb(0x1f4562).into(),
                dot: rgba(0xbae1fa38).into(),
                surface: rgb(0x474f61).into(),
                surface_elevated: rgb(0x565f73).into(),
                surface_recessed: rgb(0x383f4f).into(),
                surface_hover: rgb(0x626c82).into(),
                surface_active: rgb(0x6e7991).into(),
                field_surface: rgb(0x383f4f).into(),
                field_raised: rgb(0x303645).into(),
                accent_shadow: rgb(0xc8f228).into(),
                primary: rgb(0xf6df34).into(),
                primary_fg: rgb(0x12151d).into(),
                secondary: rgb(0x60e0f8).into(),
                secondary_fg: rgb(0x12151d).into(),
                tile_1: rgb(0x60e0f8).into(),
                tile_2: rgb(0xf6df34).into(),
                tile_3: rgb(0xddd8fa).into(),
                tile_4: rgb(0xf4b6ca).into(),
                tile_5: rgb(0xa3f279).into(),
                tile_6: rgb(0xf7b394).into(),
                tile_ink: rgb(0x12151d).into(),
                text_primary: rgb(0xf8fafc).into(),
                text_secondary: rgb(0xd4dbe8).into(),
                text_muted: rgb(0xaeb8cc).into(),
                danger: rgb(0xff94a8).into(),
                success: rgb(0xa3f279).into(),
                warning: rgb(0xf6df34).into(),
                placeholder_paper: rgb(0xf6f5f0).into(),
                placeholder_dot: rgba(0x181b2226).into(),
                placeholder_line: rgba(0x181b2224).into(),
            }
        } else {
            Self {
                dark: false,
                reduced_motion: false,
                ink_hex: 0x181b22,
                backdrop_hex: 0x4e7d9e,
                backdrop_editor_hex: 0x4c7896,
                stage_dot_hex: 0xffffff,
                stage_dot_alpha: 0.25,
                ink: rgb(0x181b22).into(),
                ink_soft: rgb(0x3a404f).into(),
                backdrop: rgb(0x4e7d9e).into(),
                backdrop_editor: rgb(0x4c7896).into(),
                dot: rgba(0x181b2224).into(),
                surface: rgb(0xf2efe6).into(),
                surface_elevated: rgb(0xfaf8f2).into(),
                surface_recessed: rgb(0xe6e2d5).into(),
                surface_hover: rgb(0xfffdf7).into(),
                surface_active: rgb(0xdcd7c6).into(),
                field_surface: rgb(0xfaf8f2).into(),
                field_raised: rgb(0xffffff).into(),
                accent_shadow: rgb(0xe0861e).into(),
                primary: rgb(0xf0d926).into(),
                primary_fg: rgb(0x181b22).into(),
                secondary: rgb(0x58c4e8).into(),
                secondary_fg: rgb(0x181b22).into(),
                tile_1: rgb(0x58c4e8).into(),
                tile_2: rgb(0xf0d926).into(),
                tile_3: rgb(0xc7bee6).into(),
                tile_4: rgb(0xdba9c2).into(),
                tile_5: rgb(0x86e65c).into(),
                tile_6: rgb(0xe9a48b).into(),
                tile_ink: rgb(0x181b22).into(),
                text_primary: rgb(0x181b22).into(),
                text_secondary: rgb(0x3f4656).into(),
                text_muted: rgb(0x5d6577).into(),
                danger: rgb(0xc82838).into(),
                success: rgb(0x167a36).into(),
                warning: rgb(0xb35a08).into(),
                placeholder_paper: rgb(0xfaf8f2).into(),
                placeholder_dot: rgba(0x181b2226).into(),
                placeholder_line: rgba(0x181b2224).into(),
            }
        };

        match kind {
            NeoPalette::Classic => {}
            NeoPalette::Matcha if !dark => {
                p.backdrop_hex = 0x517a66;
                p.backdrop_editor_hex = 0x4a705d;
                p.stage_dot_hex = 0xfffaee;
                p.stage_dot_alpha = 0.25;
                p.backdrop = rgb(0x517a66).into();
                p.backdrop_editor = rgb(0x4a705d).into();
                p.surface = rgb(0xf6f2e7).into();
                p.surface_elevated = rgb(0xfcfaf3).into();
                p.surface_recessed = rgb(0xe9e3d3).into();
                p.surface_active = rgb(0xddd6c2).into();
                p.field_surface = p.surface_elevated;
                p.accent_shadow = rgb(0xee5d2c).into();
                p.primary = rgb(0xffd43b).into();
                p.secondary = rgb(0x8ae88e).into();
                p.tile_1 = rgb(0x6acaf0).into();
                p.tile_2 = rgb(0xffd43b).into();
                p.tile_3 = rgb(0xd2c2f0).into();
                p.tile_4 = rgb(0xf09fb4).into();
                p.tile_5 = rgb(0x8ae88e).into();
                p.tile_6 = rgb(0xffa77e).into();
            }
            NeoPalette::Matcha => {
                p.backdrop_hex = 0x1e4740;
                p.backdrop_editor_hex = 0x1a3e38;
                p.stage_dot_hex = 0xc4f5e0;
                p.stage_dot_alpha = 0.21;
                p.backdrop = rgb(0x1e4740).into();
                p.backdrop_editor = rgb(0x1a3e38).into();
                p.surface = rgb(0x414d49).into();
                p.surface_elevated = rgb(0x4f5d58).into();
                p.surface_recessed = rgb(0x323c39).into();
                p.surface_hover = rgb(0x5b6b65).into();
                p.surface_active = rgb(0x687a73).into();
                p.field_surface = p.surface_recessed;
                p.accent_shadow = rgb(0xff7b33).into();
                p.primary = rgb(0xffd447).into();
                p.secondary = rgb(0x83f29d).into();
                p.tile_1 = rgb(0x6ce3fa).into();
                p.tile_2 = rgb(0xffd447).into();
                p.tile_3 = rgb(0xdfd7fa).into();
                p.tile_4 = rgb(0xff9eb3).into();
                p.tile_5 = rgb(0x83f29d).into();
                p.tile_6 = rgb(0xffb18c).into();
            }
            NeoPalette::Carbon if !dark => {
                p.ink_hex = 0x12151c;
                p.ink = rgb(0x12151c).into();
                p.ink_soft = rgb(0x2e3442).into();
                p.backdrop_hex = 0x444b59;
                p.backdrop_editor_hex = 0x3c424f;
                p.stage_dot_hex = 0xebf0fa;
                p.stage_dot_alpha = 0.20;
                p.backdrop = rgb(0x444b59).into();
                p.backdrop_editor = rgb(0x3c424f).into();
                p.surface = rgb(0xeceef2).into();
                p.surface_elevated = rgb(0xf6f7fa).into();
                p.surface_recessed = rgb(0xdfe3ea).into();
                p.surface_hover = rgb(0xfbfcfe).into();
                p.surface_active = rgb(0xd2d7e0).into();
                p.field_surface = p.surface_elevated;
                p.accent_shadow = rgb(0x3d98a8).into();
                p.primary = rgb(0xe8c547).into();
                p.primary_fg = rgb(0x12151c).into();
                p.secondary = rgb(0x58bdd0).into();
                p.secondary_fg = rgb(0x12151c).into();
                p.tile_1 = rgb(0x58bdd0).into();
                p.tile_2 = rgb(0xe8c547).into();
                p.tile_3 = rgb(0xb8b2dc).into();
                p.tile_4 = rgb(0xdd98a8).into();
                p.tile_5 = rgb(0x78cf90).into();
                p.tile_6 = rgb(0xe2a27d).into();
                p.tile_ink = rgb(0x12151c).into();
            }
            NeoPalette::Carbon => {
                p.ink_hex = 0x07090d;
                p.ink = rgb(0x07090d).into();
                p.ink_soft = rgb(0x171a22).into();
                p.backdrop_hex = 0x15181f;
                p.backdrop_editor_hex = 0x12151c;
                p.stage_dot_hex = 0xbac6e0;
                p.stage_dot_alpha = 0.14;
                p.backdrop = rgb(0x15181f).into();
                p.backdrop_editor = rgb(0x12151c).into();
                p.surface = rgb(0x20242e).into();
                p.surface_elevated = rgb(0x2a2f3c).into();
                p.surface_recessed = rgb(0x171a22).into();
                p.surface_hover = rgb(0x333948).into();
                p.surface_active = rgb(0x3e4557).into();
                p.field_surface = p.surface_recessed;
                p.field_raised = rgb(0x13161d).into();
                p.accent_shadow = rgb(0x52b8c8).into();
                p.primary = rgb(0xe8c547).into();
                p.primary_fg = rgb(0x0d0f14).into();
                p.secondary = rgb(0x58bdd0).into();
                p.secondary_fg = rgb(0x0d0f14).into();
                p.tile_1 = rgb(0x58bdd0).into();
                p.tile_2 = rgb(0xe8c547).into();
                p.tile_3 = rgb(0xa89fd4).into();
                p.tile_4 = rgb(0xd68a9c).into();
                p.tile_5 = rgb(0x72cc8a).into();
                p.tile_6 = rgb(0xdf9b72).into();
                p.tile_ink = rgb(0x0d0f14).into();
                p.text_primary = rgb(0xeef1f7).into();
                p.text_secondary = rgb(0xb8c0d2).into();
                p.text_muted = rgb(0x8b94a8).into();
            }
            NeoPalette::Cobalt if !dark => {
                p.backdrop_hex = 0x38619b;
                p.backdrop_editor_hex = 0x33588d;
                p.stage_dot_hex = 0xebf4ff;
                p.stage_dot_alpha = 0.26;
                p.backdrop = rgb(0x38619b).into();
                p.backdrop_editor = rgb(0x33588d).into();
                p.surface = rgb(0xf5f3ec).into();
                p.surface_elevated = rgb(0xfcfbf7).into();
                p.surface_recessed = rgb(0xe6e4dc).into();
                p.surface_active = rgb(0xd9d6cc).into();
                p.field_surface = p.surface_elevated;
                p.accent_shadow = rgb(0xf2c811).into();
                p.primary = rgb(0xf2c811).into();
                p.secondary = rgb(0x5ea8ff).into();
                p.tile_1 = rgb(0x5ea8ff).into();
                p.tile_2 = rgb(0xf2c811).into();
                p.tile_3 = rgb(0xbfc8fa).into();
                p.tile_4 = rgb(0xf2968b).into();
                p.tile_5 = rgb(0x79e2b0).into();
                p.tile_6 = rgb(0xf5cb78).into();
            }
            NeoPalette::Cobalt => {
                p.backdrop_hex = 0x1a355e;
                p.backdrop_editor_hex = 0x162e52;
                p.stage_dot_hex = 0xb4d6ff;
                p.stage_dot_alpha = 0.22;
                p.backdrop = rgb(0x1a355e).into();
                p.backdrop_editor = rgb(0x162e52).into();
                p.surface = rgb(0x3d4a63).into();
                p.surface_elevated = rgb(0x4b5a78).into();
                p.surface_recessed = rgb(0x2f3a4f).into();
                p.surface_hover = rgb(0x58698a).into();
                p.surface_active = rgb(0x65789d).into();
                p.field_surface = p.surface_recessed;
                p.accent_shadow = rgb(0xffe033).into();
                p.primary = rgb(0xffe033).into();
                p.secondary = rgb(0x63c5ff).into();
                p.tile_1 = rgb(0x63c5ff).into();
                p.tile_2 = rgb(0xffe033).into();
                p.tile_3 = rgb(0xd8e4ff).into();
                p.tile_4 = rgb(0xff9c90).into();
                p.tile_5 = rgb(0x7ff0be).into();
                p.tile_6 = rgb(0xffd659).into();
            }
            NeoPalette::Paper if !dark => {
                p.backdrop_hex = 0xbfc4ce;
                p.backdrop_editor_hex = 0xb4bac5;
                p.stage_dot_hex = 0x181b22;
                p.stage_dot_alpha = 0.24;
                p.backdrop = rgb(0xbfc4ce).into();
                p.backdrop_editor = rgb(0xb4bac5).into();
                p.surface = rgb(0xfaf8f3).into();
                p.surface_elevated = rgb(0xffffff).into();
                p.surface_recessed = rgb(0xece9e0).into();
                p.surface_active = rgb(0xdfdcd2).into();
                p.field_surface = p.surface_elevated;
                p.accent_shadow = rgb(0x181b22).into();
                p.primary = rgb(0xf5d62e).into();
                p.secondary = rgb(0x68b8f7).into();
                p.tile_1 = rgb(0x68b8f7).into();
                p.tile_2 = rgb(0xf5d62e).into();
                p.tile_3 = rgb(0xd4d7e8).into();
                p.tile_4 = rgb(0xf2a29b).into();
                p.tile_5 = rgb(0x8be09e).into();
                p.tile_6 = rgb(0xf2c078).into();
            }
            NeoPalette::Paper => {
                p.backdrop_hex = 0x242830;
                p.backdrop_editor_hex = 0x1f232b;
                p.stage_dot_hex = 0xe2e8f5;
                p.stage_dot_alpha = 0.20;
                p.backdrop = rgb(0x242830).into();
                p.backdrop_editor = rgb(0x1f232b).into();
                p.surface = rgb(0x3f4552).into();
                p.surface_elevated = rgb(0x4e5566).into();
                p.surface_recessed = rgb(0x313641).into();
                p.surface_hover = rgb(0x5b6376).into();
                p.surface_active = rgb(0x687186).into();
                p.field_surface = p.surface_recessed;
                p.accent_shadow = rgb(0xe8ecf4).into();
                p.primary = rgb(0xf7de3a).into();
                p.secondary = rgb(0x6ad8fa).into();
                p.tile_1 = rgb(0x6ad8fa).into();
                p.tile_2 = rgb(0xf7de3a).into();
                p.tile_3 = rgb(0xdce1ec).into();
                p.tile_4 = rgb(0xf5b3c2).into();
                p.tile_5 = rgb(0x94f0a8).into();
                p.tile_6 = rgb(0xf7c782).into();
            }
            NeoPalette::Custom if !dark => {
                let acc = custom_accent & 0x00ff_ffff;
                let bd = mix_rgb(acc, 0x4a6b82, 0.32);
                let bde = mix_rgb(acc, 0x47667c, 0.26);
                let sec = mix_rgb(acc, 0xffffff, 0.44);
                p.backdrop_hex = bd;
                p.backdrop_editor_hex = bde;
                p.backdrop = rgb(bd).into();
                p.backdrop_editor = rgb(bde).into();
                p.accent_shadow = rgb(acc).into();
                p.primary = rgb(acc).into();
                p.primary_fg = rgb(0xffffff).into();
                p.secondary = rgb(sec).into();
                p.secondary_fg = rgb(0x181b22).into();
            }
            NeoPalette::Custom => {
                let acc = custom_accent & 0x00ff_ffff;
                let bd = mix_rgb(acc, 0x1e3d54, 0.28);
                let bde = mix_rgb(acc, 0x1b364b, 0.22);
                let sec = mix_rgb(acc, 0xffffff, 0.62);
                p.backdrop_hex = bd;
                p.backdrop_editor_hex = bde;
                p.backdrop = rgb(bd).into();
                p.backdrop_editor = rgb(bde).into();
                p.accent_shadow = rgb(acc).into();
                p.primary = rgb(acc).into();
                p.primary_fg = rgb(0xffffff).into();
                p.secondary = rgb(sec).into();
                p.secondary_fg = rgb(0x12151d).into();
            }
        }
        p
    }

    /// Large modal hard zero-blur card shadow (`6px 6px` accent plate framed by `2px` ink outline).
    pub fn shadow_card_lg(&self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(px(6.0), px(6.0), self.ink).spread_radius(px(2.0)),
            BoxShadow::new(px(6.0), px(6.0), self.accent_shadow),
        ]
    }

    /// Standard hard zero-blur card shadow (`5px 5px` accent plate framed by `2px` ink outline).
    /// GPUI paints shadows in slice order (first underneath, last on top).
    pub fn shadow_card(&self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(px(5.0), px(5.0), self.ink).spread_radius(px(2.0)),
            BoxShadow::new(px(5.0), px(5.0), self.accent_shadow),
        ]
    }

    /// Compact hard zero-blur card shadow (`4px 4px` accent plate framed by `1.75px` ink outline).
    pub fn shadow_card_sm(&self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(px(4.0), px(4.0), self.ink).spread_radius(px(1.75)),
            BoxShadow::new(px(4.0), px(4.0), self.accent_shadow),
        ]
    }

    /// Active swatch / focus accent offset shadow (`2.5px 2.5px` accent plate + `1.5px` ink outline).
    pub fn shadow_accent_sm(&self) -> Vec<BoxShadow> {
        vec![
            BoxShadow::new(px(2.5), px(2.5), self.ink).spread_radius(px(1.5)),
            BoxShadow::new(px(2.5), px(2.5), self.accent_shadow),
        ]
    }

    /// Standard control offset shadow (`3px 3px 0 0 ink`).
    pub fn shadow_ctrl(&self) -> Vec<BoxShadow> {
        vec![BoxShadow::new(px(3.0), px(3.0), self.ink)]
    }

    /// Small control offset shadow (`2px 2px 0 0 ink`).
    pub fn shadow_ctrl_sm(&self) -> Vec<BoxShadow> {
        vec![BoxShadow::new(px(2.0), px(2.0), self.ink)]
    }

    /// Pressed control offset shadow (`1px 1px 0 0 ink`).
    pub fn shadow_ctrl_press(&self) -> Vec<BoxShadow> {
        vec![BoxShadow::new(px(1.0), px(1.0), self.ink)]
    }

    /// Physical keycap bottom shadow (`0 2px 0 0 ink`).
    pub fn shadow_kbd(&self) -> Vec<BoxShadow> {
        vec![BoxShadow::new(px(0.0), px(2.0), self.ink)]
    }
}

/// Decodes and caches the authentic 128×128 Veditor brand emblem PNG (BGRA for GPUI).
pub fn app_logo_image() -> Option<Arc<RenderImage>> {
    static LOGO: OnceLock<Option<Arc<RenderImage>>> = OnceLock::new();
    LOGO.get_or_init(|| {
        let png_bytes = include_bytes!("../../assets/app-logo.png");
        let img = image::load_from_memory(png_bytes).ok()?.to_rgba8();
        let (w, h) = img.dimensions();
        let mut bgra = img.into_raw();
        for px_chunk in bgra.as_chunks_mut::<4>().0 {
            px_chunk.swap(0, 2);
        }
        let buf = image::RgbaImage::from_raw(w, h, bgra)?;
        Some(Arc::new(RenderImage::new([image::Frame::new(buf)])))
    })
    .clone()
}

/// Renders the authentic Neo-Brutalist cyan-framed Veditor brand emblem (`.header-logo-frame`
/// + inset `.header-logo-icon` matching `main.css` & `landing.css` & `G01`–`G04`).
pub fn neo_logo_badge(
    frame_px: f32,
    icon_px: f32,
    frame_radius: f32,
    icon_radius: f32,
    p: Palette,
) -> Div {
    let logo = app_logo_image();
    div()
        .size(px(frame_px))
        .flex_shrink_0()
        .rounded(px(frame_radius))
        .border_2()
        .border_color(p.ink)
        .bg(p.tile_1)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .overflow_hidden()
        .when_some(logo, |el, image| {
            el.child(
                div()
                    .size(px(icon_px))
                    .rounded(px(icon_radius))
                    .overflow_hidden()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(img(image).size_full().object_fit(ObjectFit::Cover)),
            )
        })
        .when(app_logo_image().is_none(), |el| {
            el.child(super::icons::icon(
                super::icons::Icon::BrandV,
                icon_px,
                p.tile_ink,
            ))
        })
}

/// Repeats a cached 18px Neo-Brutalist dot-grid tile for any palette/mode without
/// submitting thousands of individual quads per frame.
pub fn backdrop_for(palette: Palette, is_shelf: bool) -> Canvas<()> {
    const SIDE: u32 = 360;
    type BackdropCache = Mutex<HashMap<(u32, u32, u8), Arc<RenderImage>>>;
    static CACHE: OnceLock<BackdropCache> = OnceLock::new();

    let bg_hex = if is_shelf {
        palette.backdrop_hex
    } else {
        palette.backdrop_editor_hex
    };
    let dot_hex = palette.stage_dot_hex;
    let alpha_q = (palette.stage_dot_alpha * 100.0).round() as u8;
    let key = (bg_hex, dot_hex, alpha_q);

    let pattern = {
        let map_lock = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        let mut map = map_lock.lock().expect("backdrop pattern cache lock");
        if let Some(existing) = map.get(&key) {
            Arc::clone(existing)
        } else {
            // Keep cache bounded even when user experiments with many custom accents.
            if map.len() > 24 {
                map.clear();
            }
            let bg = [
                (bg_hex & 0xff) as u8,
                ((bg_hex >> 8) & 0xff) as u8,
                ((bg_hex >> 16) & 0xff) as u8,
                255,
            ];
            let dot = blend_over_rgb(bg_hex, dot_hex, palette.stage_dot_alpha);
            // Exact 2x2 dot footprint at 18px pitch matching Chromium `radial-gradient(..., 1.5px)`
            // in G01–G04 (`dx = ±0.5, dy = ±0.5 => d^2 = 0.5 < 1.15`).
            let r_sq = 1.15_f32;
            let pixels = image::RgbaImage::from_fn(SIDE, SIDE, |x, y| {
                let dx = (x % 18) as f32 - 8.5;
                let dy = (y % 18) as f32 - 8.5;
                image::Rgba(if dx * dx + dy * dy < r_sq { dot } else { bg })
            });
            let arc = Arc::new(RenderImage::new([image::Frame::new(pixels)]));
            map.insert(key, Arc::clone(&arc));
            arc
        }
    };

    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let side = px(SIDE as f32);
            let mut y = bounds.top();
            while y < bounds.bottom() {
                let mut x = bounds.left();
                while x < bounds.right() {
                    let dest = Bounds::new(point(x, y), size(side, side));
                    let _ = window.paint_image(
                        bounds,
                        dest,
                        Corners::default(),
                        pattern.clone(),
                        0,
                        false,
                    );
                    x += side;
                }
                y += side;
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

/// Convenience helper for Classic Brut editor backdrop (kept for compatibility).
#[allow(dead_code)]
pub fn backdrop(dark: bool) -> Canvas<()> {
    backdrop_for(Palette::classic(dark), false)
}

/// Non-interactive dot-grid backing canvas for Neo-Brutalist placeholders.
pub fn dot_grid_layer(dot_color: Hsla, spacing: f32, radius: f32) -> Canvas<()> {
    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let step = spacing.max(6.0);
            let diameter = (radius * 2.0).max(1.5);
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);

            let mut y = step * 0.5;
            while y < height {
                let mut x = step * 0.5;
                while x < width {
                    let dot_bounds = Bounds::new(
                        point(px(ox + x - radius), px(oy + y - radius)),
                        size(px(diameter), px(diameter)),
                    );
                    window.paint_quad(quad(
                        dot_bounds,
                        Corners::all(px(radius)),
                        dot_color,
                        Edges::all(px(0.0)),
                        transparent_black(),
                        BorderStyle::Solid,
                    ));
                    x += step;
                }
                y += step;
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

/// WCAG relative luminance `0.0..=1.0` for `0xRRGGBB`.
pub fn relative_luminance(color: u32) -> f32 {
    let lin = |c: f32| {
        if c <= 0.03928 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    let r = lin(((color >> 16) & 0xff) as f32 / 255.0);
    let g = lin(((color >> 8) & 0xff) as f32 / 255.0);
    let b = lin((color & 0xff) as f32 / 255.0);
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

pub fn format_hex(color: u32) -> String {
    format!("#{:06x}", color & 0x00ff_ffff)
}

pub fn format_width(width: f32) -> String {
    let clamped = width.clamp(0.5, 99.0);
    let rounded = (clamped * 10.0).round() / 10.0;
    if (rounded.fract()).abs() < 0.05 {
        format!("{}", rounded.round() as i32)
    } else {
        format!("{rounded:.1}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_six_palettes_resolve_distinct_light_and_dark_tokens() {
        for pal in NeoPalette::ALL {
            let light = Palette::resolve(pal, false, 0x10b981);
            let dark = Palette::resolve(pal, true, 0x10b981);
            assert!(!light.dark);
            assert!(dark.dark);
            assert_ne!(light.backdrop_hex, dark.backdrop_hex);
        }
        // Classic Brut exact token verification against visual.md §5.1
        let cl_light = Palette::classic(false);
        assert_eq!(cl_light.ink_hex, 0x181b22);
        assert_eq!(cl_light.backdrop_hex, 0x4e7d9e);
        assert_eq!(cl_light.backdrop_editor_hex, 0x4c7896);

        let cl_dark = Palette::classic(true);
        assert_eq!(cl_dark.ink_hex, 0x12151d);
        assert_eq!(cl_dark.backdrop_hex, 0x244f6f);
        assert_eq!(cl_dark.backdrop_editor_hex, 0x1f4562);
    }

    #[test]
    fn density_metrics_match_visual_spec_baseline() {
        let comf = LayoutMetrics::for_density(UiDensity::Comfortable);
        assert_eq!(comf.header_h, 48.0);
        assert_eq!(comf.control_h, 32.0);
        assert_eq!(comf.tool_btn, 36.0);
        assert_eq!(comf.sidebar_w, 304.0);

        let comp = LayoutMetrics::for_density(UiDensity::Compact);
        assert_eq!(comp.header_h, 40.0);
        assert_eq!(comp.control_h, 27.0);
        assert_eq!(comp.tool_btn, 31.0);
        assert_eq!(comp.sidebar_w, 304.0);
    }

    #[test]
    fn number_font_switches_between_mono_and_app_family() {
        assert_eq!(NumberFont::Mono.family(), FONT_MONO);
        assert_eq!(NumberFont::App.family(), FONT_UI);
    }

    #[test]
    fn embedded_app_logo_decodes_cleanly() {
        assert!(app_logo_image().is_some());
    }
}
