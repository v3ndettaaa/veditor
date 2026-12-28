//! Reusable GPUI Studio Color Picker (`Phase 5.1`), mirroring
//! `main:src/ui/components/color-picker.ts` with Neo-Brutalist styling:
//! - Real 2D Saturation/Value square + 1D Hue spectrum drag backed by tiny
//!   cached BGRA `RenderImage` textures (~38 KB total, 0 allocations during SV drag).
//! - Live hex input with `#RGB`, `#RRGGBB`, `#RRGGBBAA`, whitespace-trimmed
//!   validation and clipboard paste support.
//! - Curated 12-color studio swatches + shared in-memory "My Colors" custom
//!   palette (add/remove, deduplicated, capped at 24; disk persistence in Phase 6).
//! - Split old/new revert preview, explicit Apply / Cancel, and full-window
//!   dismiss shield that consumes outside clicks/scrolls without reaching canvas.
//! - Intentionally omits screen eyedropper because GPUI has no native eyedropper API.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use gpui::prelude::*;
use gpui::{
    AnyElement, App, Bounds, Context, Corners, Div, Edges, FontWeight, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, RenderImage, Window, anchored, canvas, deferred, div,
    fill, point, px, rgb, rgba, size,
};
use image::{Frame, RgbaImage};

use crate::app::{Action, ColorPickerAnchor, ColorPickerState, ColorPickerTarget, Editor, State};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, format_hex};
use super::widgets::with_nb_entrance;

/// Width of the reusable Studio Color Picker card in logical px.
pub const COLOR_PICKER_W: f32 = 264.0;
/// Base height estimate used for viewport clamping (grows with custom palette rows).
const COLOR_PICKER_BASE_H: f32 = 368.0;
const POPOVER_MARGIN: f32 = 12.0;
const POPOVER_ANCHOR_GAP: f32 = 8.0;

/// Maximum number of saved colors in the shared in-memory custom palette
/// (matches `.slice(-24)` in `color-picker.ts`).
pub const MAX_CUSTOM_PALETTE_COLORS: usize = 24;

/// Curated 12-color Studio swatch set matching `CURATED_STUDIO_SWATCHES` in `color-picker.ts`.
pub const CURATED_STUDIO_SWATCHES: [u32; 12] = [
    0x0f172a, 0xef4444, 0xf97316, 0xfacc15, 0x22c55e, 0x0ea5e9, 0x3b82f6, 0x6366f1, 0xa855f7,
    0xec4899, 0x64748b, 0xffffff,
];

/// Bounded texture dimensions for the 2D SV gradient (`128 * 72 * 4 = 36,864` bytes).
const SV_TEX_W: u32 = 128;
const SV_TEX_H: u32 = 72;
/// Bounded texture dimensions for the 1D Hue spectrum (`180 * 2 * 4 = 1,440` bytes).
const HUE_TEX_W: u32 = 180;
const HUE_TEX_H: u32 = 2;

const SV_DRAG_ID: &str = "vcp-sv-area";
const HUE_DRAG_ID: &str = "vcp-hue-bar";

// ============================================================================
// Pure color math, hex normalization, and custom palette management
// ============================================================================

/// Normalizes a user-typed or pasted hex color string into `0x00RRGGBB`.
///
/// Mirrors `normalizeHexColor` in `main:src/ui/components/color-picker.ts`:
/// - Trims surrounding whitespace.
/// - Accepts optional leading `#`.
/// - Expands 3-digit shorthand (`#f0a` -> `0xff00aa`).
/// - Accepts 6-digit hex (`#4f46e5` -> `0x4f46e5`).
/// - Accepts 8-digit hex and strips alpha (`#4f46e580` -> `0x4f46e5`).
/// - Rejects empty strings, invalid lengths, and non-hex characters.
pub fn normalize_hex_color(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        3 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
            let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
            let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
            Some(((r as u32) << 16) | ((g as u32) << 8) | (b as u32))
        }
        6 => u32::from_str_radix(hex, 16).ok(),
        8 => u32::from_str_radix(&hex[0..6], 16).ok(),
        _ => None,
    }
}

/// Formats `0xRRGGBB` as uppercase `#RRGGBB` (matching `color-picker.ts`).
#[inline]
pub fn format_hex_upper(color: u32) -> String {
    format!("#{:06X}", color & 0x00FF_FFFF)
}

#[inline]
pub fn u32_to_rgb(color: u32) -> (u8, u8, u8) {
    let c = color & 0x00FF_FFFF;
    (
        ((c >> 16) & 0xff) as u8,
        ((c >> 8) & 0xff) as u8,
        (c & 0xff) as u8,
    )
}

#[inline]
pub fn rgb_to_u32(r: u8, g: u8, b: u8) -> u32 {
    ((r as u32) << 16) | ((g as u32) << 8) | (b as u32)
}

/// Converts `(r, g, b)` (`0..=255`) to HSV `(h in 0..360, s in 0..=1, v in 0..=1)`.
pub fn rgb_to_hsv(r: u8, g: u8, b: u8) -> (f32, f32, f32) {
    let rn = r as f32 / 255.0;
    let gn = g as f32 / 255.0;
    let bn = b as f32 / 255.0;
    let max = rn.max(gn).max(bn);
    let min = rn.min(gn).min(bn);
    let d = max - min;

    let mut h = 0.0_f32;
    if d > 1e-6 {
        if (max - rn).abs() <= 1e-6 {
            h = ((gn - bn) / d) % 6.0;
        } else if (max - gn).abs() <= 1e-6 {
            h = (bn - rn) / d + 2.0;
        } else {
            h = (rn - gn) / d + 4.0;
        }
        h *= 60.0;
        if h < 0.0 {
            h += 360.0;
        }
    }
    let s = if max <= 1e-6 { 0.0 } else { d / max };
    (h, s.clamp(0.0, 1.0), max.clamp(0.0, 1.0))
}

/// Converts HSV `(h degrees, s 0..=1, v 0..=1)` to `(r, g, b)` (`0..=255`).
pub fn hsv_to_rgb(h: f32, s: f32, v: f32) -> (u8, u8, u8) {
    let hue = if h.is_finite() {
        h.rem_euclid(360.0)
    } else {
        0.0
    };
    let sat = if s.is_finite() {
        s.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let val = if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    };

    let c = val * sat;
    let x = c * (1.0 - (((hue / 60.0) % 2.0) - 1.0).abs());
    let m = val - c;

    let (rp, gp, bp) = if hue < 60.0 {
        (c, x, 0.0)
    } else if hue < 120.0 {
        (x, c, 0.0)
    } else if hue < 180.0 {
        (0.0, c, x)
    } else if hue < 240.0 {
        (0.0, x, c)
    } else if hue < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };

    let to_u8 = |ch: f32| ((ch + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    (to_u8(rp), to_u8(gp), to_u8(bp))
}

#[inline]
pub fn u32_to_hsv(color: u32) -> (f32, f32, f32) {
    let (r, g, b) = u32_to_rgb(color);
    rgb_to_hsv(r, g, b)
}

#[inline]
pub fn hsv_to_u32(h: f32, s: f32, v: f32) -> u32 {
    let (r, g, b) = hsv_to_rgb(h, s, v);
    rgb_to_u32(r, g, b)
}

/// Adds `color` (`0xRRGGBB`) to the shared in-memory custom palette if not already present,
/// trimming oldest entries beyond [`MAX_CUSTOM_PALETTE_COLORS`] (`24`).
/// Returns `true` if the palette changed.
pub fn add_custom_palette_color(palette: &mut Vec<u32>, color: u32) -> bool {
    let rgb = color & 0x00FF_FFFF;
    if palette.contains(&rgb) {
        return false;
    }
    palette.push(rgb);
    if palette.len() > MAX_CUSTOM_PALETTE_COLORS {
        let excess = palette.len() - MAX_CUSTOM_PALETTE_COLORS;
        palette.drain(0..excess);
    }
    true
}

/// Removes `color` (`0xRRGGBB`) from the shared in-memory custom palette.
/// Returns `true` if a matching color was removed.
pub fn remove_custom_palette_color(palette: &mut Vec<u32>, color: u32) -> bool {
    let rgb = color & 0x00FF_FFFF;
    let before = palette.len();
    palette.retain(|&c| (c & 0x00FF_FFFF) != rgb);
    palette.len() != before
}

/// Computes deterministic window-space `(left, top)` for the Studio Color Picker
/// near `anchor`, mirroring `positionPopoverNearAnchor` in `color-picker.ts`:
/// prefers below anchor, flips above when clipped at the bottom, tries right/left
/// sides if neither fits vertically, and clamps safely inside window margins.
pub fn compute_color_picker_position(
    anchor: ColorPickerAnchor,
    card_w: f32,
    card_h: f32,
    win_w: f32,
    win_h: f32,
) -> (f32, f32) {
    let vw = if win_w.is_finite() {
        win_w.max(1.0)
    } else {
        800.0
    };
    let vh = if win_h.is_finite() {
        win_h.max(1.0)
    } else {
        600.0
    };
    let pw = if card_w.is_finite() {
        card_w.max(1.0)
    } else {
        COLOR_PICKER_W
    };
    let ph = if card_h.is_finite() {
        card_h.max(1.0)
    } else {
        COLOR_PICKER_BASE_H
    };
    let ax = if anchor.left.is_finite() {
        anchor.left
    } else {
        POPOVER_MARGIN
    };
    let ay = if anchor.top.is_finite() {
        anchor.top
    } else {
        POPOVER_MARGIN
    };
    let aw = if anchor.width.is_finite() {
        anchor.width.max(0.0)
    } else {
        0.0
    };
    let ah = if anchor.height.is_finite() {
        anchor.height.max(0.0)
    } else {
        0.0
    };

    let mut left = ax;
    let mut top = ay + ah + POPOVER_ANCHOR_GAP;

    if left + pw > vw - POPOVER_MARGIN {
        left = (vw - pw - POPOVER_MARGIN).max(POPOVER_MARGIN);
    }
    if left < POPOVER_MARGIN {
        left = POPOVER_MARGIN;
    }

    if top + ph > vh - POPOVER_MARGIN {
        let above_top = ay - ph - POPOVER_ANCHOR_GAP;
        if above_top >= POPOVER_MARGIN {
            top = above_top;
        } else if ax + aw + pw + 10.0 <= vw - POPOVER_MARGIN {
            left = ax + aw + 10.0;
            top = ay.clamp(
                POPOVER_MARGIN,
                (vh - ph - POPOVER_MARGIN).max(POPOVER_MARGIN),
            );
        } else if ax - pw - 10.0 >= POPOVER_MARGIN {
            left = ax - pw - 10.0;
            top = ay.clamp(
                POPOVER_MARGIN,
                (vh - ph - POPOVER_MARGIN).max(POPOVER_MARGIN),
            );
        } else {
            top = (vh - ph - POPOVER_MARGIN).max(POPOVER_MARGIN);
        }
    }

    let max_left = (vw - pw - POPOVER_MARGIN).max(POPOVER_MARGIN);
    let max_top = (vh - ph - POPOVER_MARGIN).max(POPOVER_MARGIN);
    (
        left.clamp(POPOVER_MARGIN, max_left).round(),
        top.clamp(POPOVER_MARGIN, max_top).round(),
    )
}

// ============================================================================
// Fast bounded BGRA texture cache for 2D SV square and 1D Hue spectrum
// ============================================================================

/// Builds a compact `SV_TEX_W × SV_TEX_H` BGRA8 buffer for the 2D SV gradient at `hue`.
/// Uses bilinear lerp from the pure hue corner `(r_h, g_h, b_h)` for fast, smooth output.
fn build_sv_bgra_buffer(hue: f32, out: &mut Vec<u8>) {
    let len = (SV_TEX_W as usize) * (SV_TEX_H as usize) * 4;
    out.resize(len, 255);
    let (hr, hg, hb) = hsv_to_rgb(hue, 1.0, 1.0);
    let hrf = hr as f32;
    let hgf = hg as f32;
    let hbf = hb as f32;
    let inv_w = 1.0 / (SV_TEX_W - 1) as f32;
    let inv_h = 1.0 / (SV_TEX_H - 1) as f32;

    let mut offset = 0usize;
    for y in 0..SV_TEX_H {
        let v = 1.0 - (y as f32) * inv_h;
        for x in 0..SV_TEX_W {
            let s = (x as f32) * inv_w;
            // sRGB value = v * ((1 - s) * 255 + s * pure_hue)
            let w_white = 255.0 * (1.0 - s);
            let r = ((w_white + hrf * s) * v).round().clamp(0.0, 255.0) as u8;
            let g = ((w_white + hgf * s) * v).round().clamp(0.0, 255.0) as u8;
            let b = ((w_white + hbf * s) * v).round().clamp(0.0, 255.0) as u8;
            // GPUI RenderImage expects BGRA8 byte order.
            out[offset] = b;
            out[offset + 1] = g;
            out[offset + 2] = r;
            out[offset + 3] = 255;
            offset += 4;
        }
    }
}

/// Builds a compact `HUE_TEX_W × HUE_TEX_H` BGRA8 rainbow spectrum buffer (`0°..360°`).
fn build_hue_bgra_buffer() -> Vec<u8> {
    let row_bytes = (HUE_TEX_W as usize) * 4;
    let mut buf = vec![255u8; row_bytes * (HUE_TEX_H as usize)];
    let inv_w = 360.0 / (HUE_TEX_W - 1) as f32;
    for x in 0..HUE_TEX_W {
        let hue = (x as f32) * inv_w;
        let (r, g, b) = hsv_to_rgb(hue, 1.0, 1.0);
        let px_off = (x as usize) * 4;
        buf[px_off] = b;
        buf[px_off + 1] = g;
        buf[px_off + 2] = r;
        buf[px_off + 3] = 255;
    }
    for y in 1..(HUE_TEX_H as usize) {
        let dst = y * row_bytes;
        buf.copy_within(0..row_bytes, dst);
    }
    buf
}

#[derive(Default)]
struct ColorPickerSurface {
    sv_scratch: Vec<u8>,
    sv_hue_q: Option<i32>,
    sv_image: Option<Arc<RenderImage>>,
    hue_image: Option<Arc<RenderImage>>,
}

impl ColorPickerSurface {
    fn prepare_sv_image(&mut self, hue: f32, window: &mut Window) -> Option<Arc<RenderImage>> {
        let norm_h = if hue.is_finite() {
            hue.rem_euclid(360.0)
        } else {
            0.0
        };
        let hue_q = (norm_h * 2.0).round() as i32;
        if self.sv_hue_q == Some(hue_q)
            && let Some(img) = self.sv_image.as_ref()
        {
            return Some(img.clone());
        }
        build_sv_bgra_buffer(norm_h, &mut self.sv_scratch);
        let rgba_img = RgbaImage::from_raw(SV_TEX_W, SV_TEX_H, self.sv_scratch.clone())?;
        let next = Arc::new(RenderImage::new([Frame::new(rgba_img)]));
        if let Some(old) = self.sv_image.replace(next.clone()) {
            let _ = window.drop_image(old);
        }
        self.sv_hue_q = Some(hue_q);
        Some(next)
    }

    fn prepare_hue_image(&mut self) -> Option<Arc<RenderImage>> {
        if let Some(img) = self.hue_image.as_ref() {
            return Some(img.clone());
        }
        let pixels = build_hue_bgra_buffer();
        let rgba_img = RgbaImage::from_raw(HUE_TEX_W, HUE_TEX_H, pixels)?;
        let img = Arc::new(RenderImage::new([Frame::new(rgba_img)]));
        self.hue_image = Some(img.clone());
        Some(img)
    }

    fn drop_cached_in_app(&mut self, cx: &mut App) {
        self.sv_hue_q = None;
        if let Some(img) = self.sv_image.take() {
            cx.drop_image(img, None);
        }
        if let Some(img) = self.hue_image.take() {
            cx.drop_image(img, None);
        }
    }
}

/// Shared bounded GPU texture cache handle owned by [`Editor`].
#[derive(Clone, Default)]
pub struct SharedColorPickerSurface(Arc<Mutex<ColorPickerSurface>>);

impl SharedColorPickerSurface {
    pub fn drop_cached_in_app(&self, cx: &mut App) {
        if let Ok(mut surf) = self.0.lock() {
            surf.drop_cached_in_app(cx);
        }
    }
}

// ============================================================================
// Reusable Studio Color Picker Overlay UI
// ============================================================================

fn estimate_picker_height(custom_count: usize, hex_invalid: bool) -> f32 {
    let mut h = COLOR_PICKER_BASE_H;
    if hex_invalid {
        h += 22.0;
    }
    if custom_count > 0 {
        let rows = custom_count.div_ceil(6) as f32;
        h += 24.0 + rows * 38.0;
    }
    h
}

/// Renders the full-window dismiss shield + anchored reusable GPUI Studio Color
/// Picker popover (`deferred` priorities `62` and `63`, above popovers, floating
/// selection bar, and slot editor modal, below confirm/loading/toast).
pub fn render_studio_color_picker(
    state: &State,
    picker: &ColorPickerState,
    surface: SharedColorPickerSurface,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let shield = div()
        .id("vcp-dismiss-backdrop")
        .w(px(state.window_width.max(1.0)))
        .h(px(state.window_height.max(1.0)))
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissColorPickerOutside, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissColorPickerOutside, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Middle,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissColorPickerOutside, window, cx);
            }),
        )
        // Scrolling outside the picker is not a click and must not commit a preview.
        .on_scroll(|_, _, cx| cx.stop_propagation());

    let backdrop = deferred(anchored().position(point(px(0.0), px(0.0))).child(shield))
        .with_priority(62)
        .into_any_element();

    let est_h = estimate_picker_height(state.custom_palette.len(), picker.hex_invalid);
    let (left, top) = compute_color_picker_position(
        picker.anchor,
        COLOR_PICKER_W,
        est_h,
        state.window_width,
        state.window_height,
    );

    let current_rgb = picker.current_color & 0x00FF_FFFF;
    let initial_rgb = picker.initial_color & 0x00FF_FFFF;
    let is_saved_custom = state.custom_palette.contains(&current_rgb);

    // 1. 2D Saturation / Value interactive canvas
    let sv_bounds: Rc<Cell<Option<Bounds<Pixels>>>> = Rc::new(Cell::new(None));
    let sv_paint_bounds = Rc::clone(&sv_bounds);
    let sv_surface = surface.clone();
    let hue_for_sv = picker.hue;
    let sat_for_sv = picker.sat;
    let val_for_sv = picker.val;
    let sv_canvas = canvas(
        move |bounds, _, _| {
            sv_paint_bounds.set(Some(bounds));
            bounds
        },
        move |bounds, _, window, _| {
            let img = sv_surface
                .0
                .lock()
                .ok()
                .and_then(|mut s| s.prepare_sv_image(hue_for_sv, window));
            if let Some(img) = img {
                let _ = window.paint_image(bounds, bounds, Corners::all(px(7.0)), img, 0, false);
            }
            // Crisp dual-ring circular thumb at (sat, 1 - val)
            let x0 = f32::from(bounds.left());
            let y0 = f32::from(bounds.top());
            let w = f32::from(bounds.size.width).max(1.0);
            let h = f32::from(bounds.size.height).max(1.0);
            let cx_pt = x0 + sat_for_sv.clamp(0.0, 1.0) * w;
            let cy_pt = y0 + (1.0 - val_for_sv.clamp(0.0, 1.0)) * h;
            let outer_d = 16.0_f32;
            let outer_r = outer_d * 0.5;
            let outer_rect = Bounds::new(
                point(px(cx_pt - outer_r), px(cy_pt - outer_r)),
                size(px(outer_d), px(outer_d)),
            );
            let mut outer_q = fill(outer_rect, rgb(current_rgb));
            outer_q.corner_radii = Corners::all(px(outer_r));
            outer_q.border_widths = Edges::all(px(2.5));
            outer_q.border_color = rgb(0xffffff).into();
            window.paint_quad(outer_q);

            let ring_d = 19.0_f32;
            let ring_r = ring_d * 0.5;
            let ring_rect = Bounds::new(
                point(px(cx_pt - ring_r), px(cy_pt - ring_r)),
                size(px(ring_d), px(ring_d)),
            );
            let mut ring_q = fill(ring_rect, rgba(0x00000000));
            ring_q.corner_radii = Corners::all(px(ring_r));
            ring_q.border_widths = Edges::all(px(1.5));
            ring_q.border_color = p.ink;
            window.paint_quad(ring_q);
        },
    )
    .size_full();

    let sv_down_bounds = Rc::clone(&sv_bounds);
    let sv_move_bounds = Rc::clone(&sv_bounds);
    let resolve_sv = |pos: gpui::Point<Pixels>, b: Bounds<Pixels>| -> (f32, f32) {
        let w = f32::from(b.size.width).max(1.0);
        let h = f32::from(b.size.height).max(1.0);
        let s = ((f32::from(pos.x) - f32::from(b.left())) / w).clamp(0.0, 1.0);
        let v = (1.0 - (f32::from(pos.y) - f32::from(b.top())) / h).clamp(0.0, 1.0);
        (s, v)
    };

    let sv_area = div()
        .id(SV_DRAG_ID)
        .w_full()
        .h(px(136.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .overflow_hidden()
        .cursor_crosshair()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                editor.dragging_slider = Some(SV_DRAG_ID);
                if let Some(b) = sv_down_bounds.get() {
                    let (sat, val) = resolve_sv(ev.position, b);
                    editor.act(Action::ColorPickerSetSv { sat, val }, window, cx);
                }
            }),
        )
        .on_mouse_move(cx.listener(move |editor, ev: &MouseMoveEvent, window, cx| {
            if editor.dragging_slider != Some(SV_DRAG_ID) {
                return;
            }
            if !ev.dragging() {
                editor.dragging_slider = None;
                return;
            }
            cx.stop_propagation();
            if let Some(b) = sv_move_bounds.get() {
                let (sat, val) = resolve_sv(ev.position, b);
                editor.act(Action::ColorPickerSetSv { sat, val }, window, cx);
            }
        }))
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(|editor, _ev: &MouseUpEvent, _window, cx| {
                if editor.dragging_slider == Some(SV_DRAG_ID) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                }
            }),
        )
        .on_mouse_up_out(
            MouseButton::Left,
            cx.listener(|editor, _ev: &MouseUpEvent, _window, cx| {
                if editor.dragging_slider == Some(SV_DRAG_ID) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                }
            }),
        )
        .child(sv_canvas);

    // 2. 1D Hue spectrum slider
    let hue_bounds: Rc<Cell<Option<Bounds<Pixels>>>> = Rc::new(Cell::new(None));
    let hue_paint_bounds = Rc::clone(&hue_bounds);
    let hue_surface = surface;
    let hue_val = picker.hue;
    let pure_hue_rgb = hsv_to_u32(hue_val, 1.0, 1.0);
    let hue_canvas = canvas(
        move |bounds, _, _| {
            hue_paint_bounds.set(Some(bounds));
            bounds
        },
        move |bounds, _, window, _| {
            let x0 = f32::from(bounds.left());
            let y0 = f32::from(bounds.top());
            let w = f32::from(bounds.size.width).max(20.0);
            let h = f32::from(bounds.size.height);
            let bar_h = 12.0_f32;
            let bar_y = y0 + (h - bar_h) * 0.5;
            let bar_rect = Bounds::new(point(px(x0), px(bar_y)), size(px(w), px(bar_h)));

            let img = hue_surface
                .0
                .lock()
                .ok()
                .and_then(|mut s| s.prepare_hue_image());
            if let Some(img) = img {
                let _ = window.paint_image(
                    bar_rect,
                    bar_rect,
                    Corners::all(px(bar_h * 0.5)),
                    img,
                    0,
                    false,
                );
            }
            let mut border_q = fill(bar_rect, rgba(0x00000000));
            border_q.corner_radii = Corners::all(px(bar_h * 0.5));
            border_q.border_widths = Edges::all(px(2.0));
            border_q.border_color = p.ink;
            window.paint_quad(border_q);

            let thumb_d = 18.0_f32;
            let thumb_r = thumb_d * 0.5;
            let usable = (w - thumb_d).max(1.0);
            let frac = (hue_val / 360.0).clamp(0.0, 1.0);
            let cx_pt = x0 + thumb_r + usable * frac;
            let tx = cx_pt - thumb_r;
            let ty = y0 + (h - thumb_d) * 0.5;

            let sh_rect = Bounds::new(
                point(px(tx + 1.5), px(ty + 1.5)),
                size(px(thumb_d), px(thumb_d)),
            );
            let mut sh_q = fill(sh_rect, p.ink);
            sh_q.corner_radii = Corners::all(px(thumb_r));
            window.paint_quad(sh_q);

            let t_rect = Bounds::new(point(px(tx), px(ty)), size(px(thumb_d), px(thumb_d)));
            let mut t_q = fill(t_rect, rgb(pure_hue_rgb));
            t_q.corner_radii = Corners::all(px(thumb_r));
            t_q.border_widths = Edges::all(px(2.5));
            t_q.border_color = p.ink;
            window.paint_quad(t_q);

            let inner_d = 11.0_f32;
            let inner_r = inner_d * 0.5;
            let inner_rect = Bounds::new(
                point(px(cx_pt - inner_r), px(ty + thumb_r - inner_r)),
                size(px(inner_d), px(inner_d)),
            );
            let mut inner_q = fill(inner_rect, rgba(0x00000000));
            inner_q.corner_radii = Corners::all(px(inner_r));
            inner_q.border_widths = Edges::all(px(1.5));
            inner_q.border_color = rgb(0xffffff).into();
            window.paint_quad(inner_q);
        },
    )
    .size_full();

    let hue_down_bounds = Rc::clone(&hue_bounds);
    let hue_move_bounds = Rc::clone(&hue_bounds);
    let resolve_hue = |x: Pixels, b: Bounds<Pixels>| -> f32 {
        let thumb_r = 9.0_f32;
        let left = f32::from(b.left()) + thumb_r;
        let usable = (f32::from(b.size.width) - thumb_r * 2.0).max(1.0);
        let ratio = ((f32::from(x) - left) / usable).clamp(0.0, 1.0);
        (ratio * 360.0).min(359.9)
    };

    let hue_bar = div()
        .id(HUE_DRAG_ID)
        .w_full()
        .h(px(22.0))
        .cursor_pointer()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                editor.dragging_slider = Some(HUE_DRAG_ID);
                if let Some(b) = hue_down_bounds.get() {
                    let h = resolve_hue(ev.position.x, b);
                    editor.act(Action::ColorPickerSetHue(h), window, cx);
                }
            }),
        )
        .on_mouse_move(cx.listener(move |editor, ev: &MouseMoveEvent, window, cx| {
            if editor.dragging_slider != Some(HUE_DRAG_ID) {
                return;
            }
            if !ev.dragging() {
                editor.dragging_slider = None;
                return;
            }
            cx.stop_propagation();
            if let Some(b) = hue_move_bounds.get() {
                let h = resolve_hue(ev.position.x, b);
                editor.act(Action::ColorPickerSetHue(h), window, cx);
            }
        }))
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(|editor, _ev: &MouseUpEvent, _window, cx| {
                if editor.dragging_slider == Some(HUE_DRAG_ID) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                }
            }),
        )
        .on_mouse_up_out(
            MouseButton::Left,
            cx.listener(|editor, _ev: &MouseUpEvent, _window, cx| {
                if editor.dragging_slider == Some(HUE_DRAG_ID) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                }
            }),
        )
        .child(hue_canvas);

    // 3. Controls row: [old|new revert] [hex input] [save/remove to My Colors]
    let revert_btn = div()
        .id("vcp-revert-btn")
        .w(px(44.0))
        .h(px(36.0))
        .flex_shrink_0()
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .overflow_hidden()
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl()))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::ColorPickerRevert, window, cx);
        }))
        .child(div().flex_1().h_full().bg(rgb(initial_rgb)))
        .child(div().w(px(1.5)).h_full().bg(p.ink).opacity(0.65))
        .child(div().flex_1().h_full().bg(rgb(current_rgb)));

    let hex_wrap = div()
        .flex_1()
        .min_w(px(0.0))
        .rounded(px(9.0))
        .when(picker.hex_invalid, |el| {
            el.border_2().border_color(rgb(0xef4444))
        })
        .child(picker.hex_field.clone());

    let palette_action_btn = div()
        .id("vcp-palette-toggle-btn")
        .size(px(36.0))
        .flex_shrink_0()
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(if is_saved_custom {
            p.tile_1
        } else {
            p.surface_elevated
        })
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if is_saved_custom { p.tile_4 } else { p.tile_5 })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            if is_saved_custom {
                editor.act(Action::RemoveCustomPaletteColor(current_rgb), window, cx);
            } else {
                editor.act(Action::AddCustomPaletteColor(current_rgb), window, cx);
            }
        }))
        .child(icon(
            if is_saved_custom {
                Icon::Trash2
            } else {
                Icon::Plus
            },
            14.0,
            if is_saved_custom {
                p.tile_ink
            } else {
                p.text_primary
            },
        ));

    // 4. Curated Studio Swatches (12 colors, 2 rows of 6)
    let mut curated_grid = div().flex().flex_row().flex_wrap().gap(px(6.0));
    for (ix, swatch) in CURATED_STUDIO_SWATCHES.into_iter().enumerate() {
        let active = swatch == current_rgb;
        curated_grid = curated_grid.child(render_picker_swatch(
            ("vcp-curated-sw", ix),
            swatch,
            active,
            false,
            p,
            cx,
        ));
    }

    // 5. Shared In-Memory "My Colors" palette (right-click to remove)
    let custom_section = if state.custom_palette.is_empty() {
        None
    } else {
        let mut custom_grid = div().flex().flex_row().flex_wrap().gap(px(6.0));
        for (ix, &swatch) in state.custom_palette.iter().enumerate() {
            let active = swatch == current_rgb;
            custom_grid = custom_grid.child(render_picker_swatch(
                ("vcp-custom-sw", ix),
                swatch,
                active,
                true,
                p,
                cx,
            ));
        }
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .pt(px(2.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(10.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_secondary)
                                .child(format!("My Colors ({})", state.custom_palette.len())),
                        )
                        .child(
                            div()
                                .text_size(px(9.5))
                                .text_color(p.text_muted)
                                .child("Right-click to remove"),
                        ),
                )
                .child(custom_grid),
        )
    };

    // 6. Footer Apply / Cancel
    let apply_disabled = picker.hex_invalid;
    let footer = div()
        .flex()
        .flex_row()
        .gap(px(8.0))
        .pt(px(2.0))
        .child(
            div()
                .id("vcp-cancel-btn")
                .flex_1()
                .h(px(32.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .font_family(FONT_MONO)
                .text_size(px(11.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::CancelColorPicker, window, cx);
                }))
                .child("Cancel"),
        )
        .child(
            div()
                .id("vcp-apply-btn")
                .flex_1()
                .h(px(32.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(if apply_disabled {
                    p.surface_recessed
                } else {
                    p.primary
                })
                .when(!apply_disabled, |el| el.shadow(p.shadow_ctrl_sm()))
                .flex()
                .items_center()
                .justify_center()
                .when(!apply_disabled, |el| {
                    el.cursor_pointer()
                        .hover(move |s| s.bg(p.tile_1).shadow(p.shadow_ctrl()))
                        .active(move |s| s.shadow(p.shadow_ctrl_press()))
                })
                .when(apply_disabled, |el| el.opacity(0.55))
                .font_family(FONT_MONO)
                .text_size(px(11.5))
                .font_weight(FontWeight::BOLD)
                .text_color(if apply_disabled {
                    p.text_muted
                } else {
                    p.primary_fg
                })
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    if !apply_disabled {
                        editor.act(Action::ApplyColorPicker, window, cx);
                    }
                }))
                .child("Apply"),
        );

    let card = div()
        .id("veditor-color-picker-popover")
        .w(px(COLOR_PICKER_W))
        .rounded(px(14.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card())
        .p(px(12.0))
        .flex()
        .flex_col()
        .gap(px(9.0))
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_scroll(|_, _, cx| cx.stop_propagation())
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .child(icon(Icon::Swatches, 13.5, p.text_primary))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child(picker.title),
                        ),
                )
                .child(
                    div()
                        .id("vcp-close-btn")
                        .size(px(22.0))
                        .rounded(px(6.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.tile_4))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::CancelColorPicker, window, cx);
                        }))
                        .child(icon(Icon::X, 11.0, p.text_primary)),
                ),
        )
        .child(sv_area)
        .child(hue_bar)
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .child(revert_btn)
                .child(hex_wrap)
                .child(palette_action_btn),
        )
        .when(picker.hex_invalid, |el| {
            el.child(
                div()
                    .font_family(FONT_MONO)
                    .text_size(px(10.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(0xef4444))
                    .child("Invalid hex — use #RGB or #RRGGBB"),
            )
        })
        .child(curated_grid)
        .children(custom_section)
        .child(footer);

    let anchored_card = deferred(anchored().position(point(px(left), px(top))).child(
        with_nb_entrance(
            card,
            ("vcp-anim", picker.anim_gen as usize),
            state.ui.reduced_motion,
            -5.0,
        ),
    ))
    .with_priority(63)
    .into_any_element();

    div()
        .child(backdrop)
        .child(anchored_card)
        .into_any_element()
}

fn render_picker_swatch(
    id: (&'static str, usize),
    swatch: u32,
    active: bool,
    removable: bool,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    div()
        .id(id)
        .size(px(34.0))
        .rounded(px(8.0))
        .border(px(if active { 2.5 } else { 0.0 }))
        .border_color(if active {
            p.accent_shadow
        } else {
            gpui::transparent_black()
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                let commit = ev.click_count >= 2;
                editor.act(
                    Action::ColorPickerSelectSwatch {
                        color: swatch,
                        commit,
                    },
                    window,
                    cx,
                );
            }),
        )
        .when(removable, |el| {
            el.on_mouse_down(
                MouseButton::Right,
                cx.listener(move |editor, _ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    editor.act(Action::RemoveCustomPaletteColor(swatch), window, cx);
                }),
            )
        })
        .child(
            div()
                .size(px(if active { 24.0 } else { 28.0 }))
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(rgb(swatch))
                .when(!active, |el| el.shadow(p.shadow_ctrl_sm())),
        )
}

// ============================================================================
// Reusable popover color strip & clickable hex trigger helpers
// ============================================================================

/// Renders a clickable mono hex badge with live color dot that opens the
/// reusable Studio Color Picker anchored near `anchor`.
pub fn render_color_hex_trigger(
    id: &'static str,
    color: u32,
    target: ColorPickerTarget,
    anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let rgb_col = color & 0x00FF_FFFF;
    div()
        .id(id)
        .h(px(24.0))
        .px(px(7.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl_sm()))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(
                Action::OpenColorPicker {
                    target: target.clone(),
                    anchor,
                },
                window,
                cx,
            );
        }))
        .child(
            div()
                .size(px(11.0))
                .rounded_full()
                .border_1()
                .border_color(p.ink)
                .bg(rgb(rgb_col)),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child(format_hex(rgb_col)),
        )
}

/// Renders a wrapping color swatch strip combining:
/// 1. Default tool swatches (`swatches`)
/// 2. Shared in-memory `custom_palette` swatches (deduplicated; right-click to remove)
/// 3. A Studio Color Picker trigger button (`Swatches` icon over current color)
#[allow(clippy::too_many_arguments)]
pub fn render_palette_swatch_strip(
    id_prefix: &'static str,
    swatches: &[u32],
    custom_palette: &[u32],
    active_rgb: u32,
    make_action: impl Fn(u32) -> Action + 'static,
    picker_target: ColorPickerTarget,
    picker_anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let active = active_rgb & 0x00FF_FFFF;
    let make_action = Rc::new(make_action);

    let mut row = div()
        .pb(px(2.0))
        .flex()
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap(px(5.0));

    for (ix, &swatch) in swatches.iter().enumerate() {
        let is_active = active == swatch;
        let act_fn = Rc::clone(&make_action);
        row = row.child(
            div()
                .id((id_prefix, ix))
                .size(px(29.0))
                .rounded_full()
                .border(px(if is_active { 2.5 } else { 0.0 }))
                .border_color(if is_active {
                    p.accent_shadow
                } else {
                    gpui::transparent_black()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(act_fn(swatch), window, cx);
                }))
                .child(
                    div()
                        .size(px(if is_active { 20.0 } else { 23.0 }))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(swatch))
                        .when(!is_active, |el| el.shadow(p.shadow_ctrl_sm())),
                ),
        );
    }

    // Shared custom palette swatches (deduplicated against default swatches; right-click removes)
    let mut custom_ix = 0usize;
    for &swatch in custom_palette {
        let col = swatch & 0x00FF_FFFF;
        if swatches.contains(&col) {
            continue;
        }
        let is_active = active == col;
        let act_fn = Rc::clone(&make_action);
        let elem_id = (id_prefix, 1000 + custom_ix);
        custom_ix += 1;
        row = row.child(
            div()
                .id(elem_id)
                .size(px(29.0))
                .rounded(px(8.0))
                .border(px(if is_active { 2.5 } else { 0.0 }))
                .border_color(if is_active {
                    p.accent_shadow
                } else {
                    gpui::transparent_black()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |editor, _ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        editor.act(act_fn(col), window, cx);
                    }),
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |editor, _ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        editor.act(Action::RemoveCustomPaletteColor(col), window, cx);
                    }),
                )
                .child(
                    div()
                        .size(px(if is_active { 20.0 } else { 23.0 }))
                        .rounded(px(6.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(col))
                        .when(!is_active, |el| el.shadow(p.shadow_ctrl_sm())),
                ),
        );
    }

    // Custom Studio Color Picker trigger button
    let is_custom_active = !swatches.contains(&active) && !custom_palette.contains(&active);
    row.child(
        div()
            .id((id_prefix, 2000usize))
            .size(px(29.0))
            .rounded_full()
            .border(px(if is_custom_active { 2.5 } else { 0.0 }))
            .border_color(if is_custom_active {
                p.accent_shadow
            } else {
                gpui::transparent_black()
            })
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(
                    Action::OpenColorPicker {
                        target: picker_target.clone(),
                        anchor: picker_anchor,
                    },
                    window,
                    cx,
                );
            }))
            .child(
                div()
                    .size(px(if is_custom_active { 21.0 } else { 24.0 }))
                    .rounded_full()
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_elevated)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(move |s| s.bg(p.tile_1))
                    .child(icon(Icon::Swatches, 12.0, p.text_primary)),
            ),
    )
}

#[cfg(test)]
mod tests {
    use super::{
        COLOR_PICKER_W, HUE_TEX_H, HUE_TEX_W, MAX_CUSTOM_PALETTE_COLORS, SV_TEX_H, SV_TEX_W,
        add_custom_palette_color, build_hue_bgra_buffer, build_sv_bgra_buffer,
        compute_color_picker_position, format_hex_upper, hsv_to_rgb, hsv_to_u32,
        normalize_hex_color, remove_custom_palette_color, rgb_to_hsv, u32_to_hsv,
    };
    use crate::app::ColorPickerAnchor;

    #[test]
    fn normalize_hex_handles_shorthand_full_alpha_whitespace_and_invalid() {
        assert_eq!(normalize_hex_color("#4f46e5"), Some(0x4f46e5));
        assert_eq!(normalize_hex_color("4F46E5"), Some(0x4f46e5));
        assert_eq!(normalize_hex_color("  #0fa \n"), Some(0x00ffaa));
        assert_eq!(normalize_hex_color("f0a"), Some(0xff00aa));
        assert_eq!(normalize_hex_color("#22c55e80"), Some(0x22c55e));
        assert_eq!(normalize_hex_color("ef4444ff"), Some(0xef4444));
        assert_eq!(format_hex_upper(0x000a0b), "#000A0B");

        for bad in [
            "",
            "   ",
            "#",
            "#12",
            "#1234",
            "#12345",
            "#1234567",
            "#123456789",
            "#gggggg",
            "rgb(0,0,0)",
        ] {
            assert_eq!(normalize_hex_color(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn rgb_hsv_roundtrip_is_accurate_across_primaries_and_greys() {
        let samples = [
            0x000000, 0xffffff, 0x808080, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0x00ffff,
            0xff00ff, 0xef4444, 0x3b82f6, 0x10b981, 0xfacc15, 0x4f46e5, 0x0f172a,
        ];
        for color in samples {
            let (h, s, v) = u32_to_hsv(color);
            assert!((0.0..360.0).contains(&h));
            assert!((0.0..=1.0).contains(&s));
            assert!((0.0..=1.0).contains(&v));
            let rt = hsv_to_u32(h, s, v);
            assert_eq!(rt, color, "roundtrip mismatch for #{color:06x}");
        }
        // Check pure hue edges and clamping safety for NaN/out-of-range inputs
        assert_eq!(hsv_to_rgb(0.0, 1.0, 1.0), (255, 0, 0));
        assert_eq!(hsv_to_rgb(120.0, 1.0, 1.0), (0, 255, 0));
        assert_eq!(hsv_to_rgb(240.0, 1.0, 1.0), (0, 0, 255));
        assert_eq!(hsv_to_rgb(360.0, 1.0, 1.0), (255, 0, 0));
        assert_eq!(hsv_to_rgb(f32::NAN, f32::NAN, f32::NAN), (0, 0, 0));
        let (h_red, s_red, v_red) = rgb_to_hsv(255, 0, 0);
        assert!(h_red.abs() < 1e-3 && (s_red - 1.0).abs() < 1e-3 && (v_red - 1.0).abs() < 1e-3);
    }

    #[test]
    fn custom_palette_deduplicates_evicts_past_24_and_removes_cleanly() {
        let mut pal = Vec::new();
        assert!(add_custom_palette_color(&mut pal, 0xff_123456));
        assert_eq!(pal, vec![0x123456]);
        // Duplicate (even with upper bits) is a no-op
        assert!(!add_custom_palette_color(&mut pal, 0x123456));
        assert_eq!(pal.len(), 1);

        for i in 1..=30u32 {
            assert!(add_custom_palette_color(&mut pal, i));
        }
        assert_eq!(pal.len(), MAX_CUSTOM_PALETTE_COLORS);
        // Oldest entries (0x123456, 1..=6) were evicted; newest 24 remain
        assert!(!pal.contains(&0x123456));
        assert_eq!(pal.first(), Some(&7));
        assert_eq!(pal.last(), Some(&30));

        assert!(remove_custom_palette_color(&mut pal, 15));
        assert_eq!(pal.len(), MAX_CUSTOM_PALETTE_COLORS - 1);
        assert!(!pal.contains(&15));
        assert!(!remove_custom_palette_color(&mut pal, 999));
    }

    #[test]
    fn color_picker_position_flips_and_clamps_within_window() {
        let anchor = ColorPickerAnchor {
            left: 200.0,
            top: 100.0,
            width: 32.0,
            height: 28.0,
        };
        let (l, t) = compute_color_picker_position(anchor, COLOR_PICKER_W, 360.0, 1200.0, 800.0);
        assert_eq!((l, t), (200.0, 136.0));

        // Near bottom edge: flips above anchor
        let bottom_anchor = ColorPickerAnchor {
            left: 200.0,
            top: 650.0,
            width: 32.0,
            height: 28.0,
        };
        let (lb, tb) =
            compute_color_picker_position(bottom_anchor, COLOR_PICKER_W, 360.0, 1200.0, 800.0);
        assert_eq!(lb, 200.0);
        assert_eq!(tb, 650.0 - 360.0 - 8.0);

        // Near right edge & tiny window: clamps cleanly inside margins
        let right_anchor = ColorPickerAnchor {
            left: 1150.0,
            top: 20.0,
            width: 32.0,
            height: 28.0,
        };
        let (lr, tr) =
            compute_color_picker_position(right_anchor, COLOR_PICKER_W, 360.0, 1200.0, 800.0);
        assert!(lr + COLOR_PICKER_W <= 1200.0 - 12.0 + 1e-3);
        assert!(tr >= 12.0);
    }

    #[test]
    fn sv_and_hue_bgra_buffers_have_bounded_size_and_accurate_corners() {
        let mut sv = Vec::new();
        build_sv_bgra_buffer(0.0, &mut sv); // Red hue
        assert_eq!(sv.len(), (SV_TEX_W * SV_TEX_H * 4) as usize);
        assert!(sv.len() <= 40_000);
        // Top-left (s=0, v=1) => white [B=255, G=255, R=255, A=255]
        assert_eq!(&sv[0..4], &[255, 255, 255, 255]);
        // Top-right (s=1, v=1) => pure red [B=0, G=0, R=255, A=255]
        let tr = ((SV_TEX_W - 1) * 4) as usize;
        assert_eq!(&sv[tr..tr + 4], &[0, 0, 255, 255]);
        // Bottom-left (s=0, v=0) => black [B=0, G=0, R=0, A=255]
        let bl = ((SV_TEX_H - 1) * SV_TEX_W * 4) as usize;
        assert_eq!(&sv[bl..bl + 4], &[0, 0, 0, 255]);

        let hue = build_hue_bgra_buffer();
        assert_eq!(hue.len(), (HUE_TEX_W * HUE_TEX_H * 4) as usize);
        assert!(hue.len() <= 2_000);
        // Left end (0 deg) => pure red [B=0, G=0, R=255, A=255]
        assert_eq!(&hue[0..4], &[0, 0, 255, 255]);
    }
}
