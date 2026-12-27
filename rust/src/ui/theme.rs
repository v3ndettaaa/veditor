use gpui::prelude::*;
use gpui::{
    BorderStyle, Bounds, BoxShadow, Canvas, Corners, Edges, Hsla, Pixels, canvas, point, px, quad,
    rgb, rgba, size, transparent_black,
};

pub const FONT_UI: &str = "Plus Jakarta Sans";
pub const FONT_MONO: &str = "JetBrains Mono";

pub const HEADER_H: f32 = 48.0;
pub const SIDEBAR_W: f32 = 304.0;
pub const POPOVER_W: f32 = 320.0;
pub const VIEW_POPOVER_W: f32 = 292.0;

/// Neo-Brutalist Classic Brut palette tokens (Light & Dark).
#[derive(Clone, Copy)]
pub struct Palette {
    pub dark: bool,
    pub ink: Hsla,
    pub dot: Hsla,
    pub surface: Hsla,
    pub surface_elevated: Hsla,
    pub surface_recessed: Hsla,
    pub surface_hover: Hsla,
    pub surface_active: Hsla,
    pub accent_shadow: Hsla,
    pub primary: Hsla,
    pub primary_fg: Hsla,
    pub secondary: Hsla,
    pub secondary_fg: Hsla,
    pub tile_1: Hsla,
    pub tile_2: Hsla,
    pub tile_3: Hsla,
    pub tile_5: Hsla,
    pub tile_6: Hsla,
    pub tile_ink: Hsla,
    pub text_primary: Hsla,
    pub text_secondary: Hsla,
    pub placeholder_paper: Hsla,
    pub placeholder_dot: Hsla,
    pub placeholder_line: Hsla,
}

impl Palette {
    pub fn classic(dark: bool) -> Self {
        if dark {
            Self {
                dark: true,
                ink: rgb(0x12151d).into(),
                dot: rgba(0xbae1fa38).into(),
                surface: rgb(0x474f61).into(),
                surface_elevated: rgb(0x565f73).into(),
                surface_recessed: rgb(0x383f4f).into(),
                surface_hover: rgb(0x626c82).into(),
                surface_active: rgb(0x6e7991).into(),
                accent_shadow: rgb(0xc8f228).into(),
                primary: rgb(0xf6df34).into(),
                primary_fg: rgb(0x12151d).into(),
                secondary: rgb(0x60e0f8).into(),
                secondary_fg: rgb(0x12151d).into(),
                tile_1: rgb(0x60e0f8).into(),
                tile_2: rgb(0xf6df34).into(),
                tile_3: rgb(0xddd8fa).into(),
                tile_5: rgb(0xa3f279).into(),
                tile_6: rgb(0xf7b394).into(),
                tile_ink: rgb(0x12151d).into(),
                text_primary: rgb(0xf8fafc).into(),
                text_secondary: rgb(0xd4dbe8).into(),
                placeholder_paper: rgb(0xf6f5f0).into(),
                placeholder_dot: rgba(0x181b2226).into(),
                placeholder_line: rgba(0x181b2224).into(),
            }
        } else {
            Self {
                dark: false,
                ink: rgb(0x181b22).into(),
                dot: rgba(0x181b2224).into(),
                surface: rgb(0xf2efe6).into(),
                surface_elevated: rgb(0xfaf8f2).into(),
                surface_recessed: rgb(0xe6e2d5).into(),
                surface_hover: rgb(0xfffdf7).into(),
                surface_active: rgb(0xdcd7c6).into(),
                accent_shadow: rgb(0xe0861e).into(),
                primary: rgb(0xf0d926).into(),
                primary_fg: rgb(0x181b22).into(),
                secondary: rgb(0x58c4e8).into(),
                secondary_fg: rgb(0x181b22).into(),
                tile_1: rgb(0x58c4e8).into(),
                tile_2: rgb(0xf0d926).into(),
                tile_3: rgb(0xc7bee6).into(),
                tile_5: rgb(0x86e65c).into(),
                tile_6: rgb(0xe9a48b).into(),
                tile_ink: rgb(0x181b22).into(),
                text_primary: rgb(0x181b22).into(),
                text_secondary: rgb(0x3f4656).into(),
                placeholder_paper: rgb(0xfaf8f2).into(),
                placeholder_dot: rgba(0x181b2226).into(),
                placeholder_line: rgba(0x181b2224).into(),
            }
        }
    }

    /// Hard zero-blur card shadow (`5px 5px` accent plate framed by `2px` ink outline).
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
}

/// Repeat a cached Classic Brut pattern instead of submitting thousands of
/// individual shapes for every pointer movement.
pub fn backdrop(dark: bool) -> Canvas<()> {
    use std::sync::{Arc, OnceLock};
    const SIDE: u32 = 360;
    static PATTERNS: [OnceLock<Arc<gpui::RenderImage>>; 2] = [const { OnceLock::new() }; 2];
    let pattern = PATTERNS[dark as usize].get_or_init(|| {
        // Pre-blend the dots with their opaque editor background in BGRA.
        let (background, dot) = if dark {
            ([98, 69, 31, 255], [131, 103, 65, 255])
        } else {
            ([150, 120, 76, 255], [176, 154, 121, 255])
        };
        let pixels = image::RgbaImage::from_fn(SIDE, SIDE, |x, y| {
            let dx = (x % 18) as f32 - 8.5;
            let dy = (y % 18) as f32 - 8.5;
            image::Rgba(if dx * dx + dy * dy < 1.45 * 1.45 {
                dot
            } else {
                background
            })
        });
        Arc::new(gpui::RenderImage::new([image::Frame::new(pixels)]))
    });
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

/// Non-interactive dot-grid backing canvas for Neo-Brutalist stages and placeholders.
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
