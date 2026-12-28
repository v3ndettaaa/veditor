//! Native GPUI Properties Inspector (`Phase 5.1`), mirroring
//! `main:src/ui/components/properties-panel.ts` for supported annotation controls:
//! - Live style preview stage (Pen / Highlighter / Shape wave with color, width, opacity)
//! - Stroke Color / Color trigger reusing the native Studio Color Picker + 6 quick swatches
//! - Live Stroke Width slider + editable numeric `px` input (1 undo step per gesture)
//! - Live Opacity slider + editable numeric `%` input (1 undo step per gesture)
//! - Single-shape geometry controls (`90° Rect`/`Free Vertex`, `Make 90° Rect`)
//! - Multi-select Alignment (`>= 2` unlocked) & Distribution (`>= 3` unlocked)
//! - Lock / Unlock and Delete (honestly hidden/guarded for locked items; zero dead controls)
//!
//! Deferred out-of-scope features (Shape Fill / Corner Radius / Highlight Mode in Phase 5.2,
//! Rich Text / Sticky Notes / Links in Phase 5.3) are intentionally omitted rather than rendered
//! as dead controls.

use std::f32::consts::PI;

use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, FontWeight, MouseButton, Pixels, canvas, div, px, rgb, rgba,
};

use crate::app::{
    Action, ColorPickerAnchor, ColorPickerTarget, Editor, FloatingRectControlKind,
    PropertiesInspectorState, PropertiesInspectorView, PropertiesStyleSnapshot,
    SelectionPreviewKind, State, ToolbarDock,
};
use crate::document::MultiAlignAction;
use crate::ink::{
    PenMode, StrokePoint, build_gpui_path, build_highlighter_outline, build_pen_outline,
    color_with_opacity, resolve_gpui_highlighter_rgba,
};
use crate::input::{PressureCurve, PressureStrength};

use super::capsules::capsule_offsets;
use super::icons::{Icon, icon};
use super::theme::{EDGE_BAR_VERTICAL_W, FONT_MONO, Palette, SIDEBAR_W};
use super::widgets::{neo_slider_with_commit, with_nb_entrance};

/// Default width of the right-docked native Properties Inspector card in logical px.
pub const INSPECTOR_DEFAULT_W: f32 = 276.0;
const INSPECTOR_MIN_W: f32 = 220.0;
const INSPECTOR_MARGIN: f32 = 14.0;
const INSPECTOR_HEADER_GAP: f32 = 12.0;

/// Quick swatches matching `properties-panel.ts`.
const PROP_QUICK_SWATCHES: [u32; 6] = [0x000000, 0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6];
/// Highlighter quick swatches when every editable styled selection item is a highlighter.
const PROP_HL_QUICK_SWATCHES: [u32; 6] =
    [0xfef08a, 0x86efac, 0x7dd3fc, 0xf472b6, 0xfdba74, 0xc4b5fd];

/// Window-space bounds for the responsive native Properties Inspector card.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PropertiesInspectorRect {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub max_height: f32,
}

/// Maximum stroke width on the Properties / Floating width sliders for ink and shapes
/// (`0.5..=60.0`), matching `widthMax = isTextAnn ? 120 : 60` in `main:properties-panel.ts`,
/// while numeric input preserves the full `0.5..=120.0` range.
pub const PROPERTIES_WIDTH_SLIDER_MAX: f32 = 60.0;

/// Formats a stroke width cleanly for numeric badges and inputs (`3`, `2.5`, `120`).
pub fn format_width_number(width: f32) -> String {
    let clamped = if width.is_finite() {
        width.clamp(0.5, 120.0)
    } else {
        3.0
    };
    clamped.to_string()
}

/// Converts a stored opacity (`0.01..=1.0`) into its display percentage (`1..=100`).
pub fn opacity_to_pct(opacity: f32) -> u32 {
    if opacity.is_finite() {
        (opacity * 100.0).round().clamp(1.0, 100.0) as u32
    } else {
        100
    }
}

/// Parses a user-typed stroke width string (`"3"`, `"2.5"`, `"120px"` -> `Some(f32)` in `0.5..=120.0`).
pub fn parse_width_input(raw: &str) -> Option<f32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_suffix("px")
        .or_else(|| trimmed.strip_suffix("PX"))
        .unwrap_or(trimmed)
        .trim();
    let v: f32 = stripped.parse().ok()?;
    if !v.is_finite() {
        return None;
    }
    Some(v.clamp(0.5, 120.0))
}

/// Parses a user-typed opacity percentage string (`"75"`, `"40%"`, `"1"` -> `Some(u32)` in `1..=100`).
/// As in the inspector on main, clamp finite entries when the user commits them.
pub fn parse_opacity_pct_input(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.strip_suffix('%').unwrap_or(trimmed).trim();
    let v: f32 = stripped.parse().ok()?;
    if !v.is_finite() {
        return None;
    }
    Some((v.round() as u32).clamp(1, 100))
}

/// Computes deterministic, non-clipping window-space placement for the native
/// Properties Inspector panel, avoiding header, sidebar, docked toolbars, and
/// the bottom-right Zoom capsule.
pub fn compute_properties_inspector_rect(state: &State) -> PropertiesInspectorRect {
    let win_w = if state.window_width.is_finite() {
        state.window_width.max(320.0)
    } else {
        1200.0
    };
    let win_h = if state.window_height.is_finite() {
        state.window_height.max(320.0)
    } else {
        800.0
    };

    let m = state.ui.metrics();
    let header_auto_hidden =
        state.ui.focus_mode || (state.is_fullscreen && state.ui.auto_hide_header_in_fullscreen);
    let header_h = if header_auto_hidden && !state.header_peek {
        0.0
    } else {
        m.header_h
    };

    let edge_bar = state.ui.edge_bar_active();
    let dock = state.ui.toolbar_dock;

    let mut top = header_h + INSPECTOR_HEADER_GAP;
    if dock == ToolbarDock::Top {
        top += if edge_bar {
            m.tool_btn + 16.0
        } else {
            m.tool_btn + 26.0
        };
    }

    let (_, right_cap_margin, bottom_cap_margin) = capsule_offsets(state);
    let right_margin = right_cap_margin.max(INSPECTOR_MARGIN);
    let mut left_clear = if state.sidebar { SIDEBAR_W } else { 0.0 } + INSPECTOR_MARGIN;
    if dock == ToolbarDock::Left {
        left_clear += if edge_bar {
            EDGE_BAR_VERTICAL_W
        } else {
            m.tool_btn + 28.0
        };
    }

    let avail_w = (win_w - left_clear - right_margin).max(INSPECTOR_MIN_W);
    let width = INSPECTOR_DEFAULT_W
        .min(avail_w)
        .min((win_w - 24.0).max(180.0));
    let min_left = 12.0_f32;
    let max_left = (win_w - width - 12.0).max(min_left);
    let left = (win_w - right_margin - width).clamp(min_left, max_left);

    // Clear the bottom-right Zoom capsule (height ~42px) cleanly.
    let bottom_clear = bottom_cap_margin + 50.0;
    let clamped_top = top.clamp(12.0, (win_h - 180.0).max(12.0));
    let max_height = (win_h - clamped_top - bottom_clear)
        .max(160.0)
        .min((win_h - clamped_top - 12.0).max(120.0));

    PropertiesInspectorRect {
        left: left.round(),
        top: clamped_top.round(),
        width: width.round(),
        max_height: max_height.round(),
    }
}

fn sample_preview_wave(w: f32, h: f32, amplitude: f32) -> Vec<StrokePoint> {
    (0..=32)
        .map(|i| {
            let t = i as f32 / 32.0;
            StrokePoint::new(
                w * (0.09 + 0.82 * t),
                h * 0.50 + amplitude * (2.0 * PI * t).sin(),
                0.18 + 0.78 * (PI * t).sin(),
            )
        })
        .collect()
}

fn render_style_preview_stage(
    style: PropertiesStyleSnapshot,
    dark_paper: bool,
    p: Palette,
) -> impl IntoElement {
    let color_rgb = style.color & 0x00FF_FFFF;
    let needs_halo = !p.dark && color_rgb == 0xffffff;
    let preview_el = canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            match style.preview_kind {
                SelectionPreviewKind::Pen {
                    mode,
                    has_pressure,
                    curve,
                    strength,
                } => {
                    let preview_w = ((18.0 * (1.0 + style.width / 10.0).ln())
                        / (1.0_f32 + 5.0).ln())
                    .clamp(1.4, 20.0);
                    let eff_mode = if mode == PenMode::Pressure && !has_pressure {
                        PenMode::Basic
                    } else {
                        mode
                    };
                    let pts = sample_preview_wave(w, h, h * 0.22);
                    if needs_halo {
                        let halo =
                            build_pen_outline(&pts, eff_mode, preview_w + 2.5, curve, strength);
                        if let Some(path) = build_gpui_path(&halo, bounds.origin, 1.0) {
                            window.paint_path(path, p.ink);
                        }
                    }
                    let cmds = build_pen_outline(&pts, eff_mode, preview_w, curve, strength);
                    if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                        window.paint_path(path, color_with_opacity(color_rgb, style.opacity));
                    }
                }
                SelectionPreviewKind::Highlighter {
                    tip,
                    blend,
                    has_pressure,
                    curve,
                    strength,
                } => {
                    let preview_w = ((28.0 * (1.0 + style.width / 24.0).ln())
                        / (1.0_f32 + 100.0 / 24.0).ln())
                    .clamp(4.0, 28.0);
                    let pts = sample_preview_wave(w, h, h * 0.14);
                    let cmds = build_highlighter_outline(
                        &pts,
                        preview_w,
                        tip,
                        curve,
                        has_pressure,
                        strength,
                    );
                    if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                        let col = resolve_gpui_highlighter_rgba(
                            color_rgb,
                            style.opacity,
                            dark_paper,
                            blend,
                        );
                        window.paint_path(path, col);
                    }
                }
                SelectionPreviewKind::Shape => {
                    let preview_w = ((18.0 * (1.0 + style.width / 10.0).ln())
                        / (1.0_f32 + 5.0).ln())
                    .clamp(1.6, 18.0);
                    let pts = sample_preview_wave(w, h, h * 0.20);
                    if needs_halo {
                        let halo = build_pen_outline(
                            &pts,
                            PenMode::Basic,
                            preview_w + 2.5,
                            PressureCurve::Linear,
                            PressureStrength::Balanced,
                        );
                        if let Some(path) = build_gpui_path(&halo, bounds.origin, 1.0) {
                            window.paint_path(path, p.ink);
                        }
                    }
                    let cmds = build_pen_outline(
                        &pts,
                        PenMode::Basic,
                        preview_w,
                        PressureCurve::Linear,
                        PressureStrength::Balanced,
                    );
                    if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                        window.paint_path(path, color_with_opacity(color_rgb, style.opacity));
                    }
                }
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full();

    div()
        .relative()
        .w_full()
        .h(px(56.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(if dark_paper {
            rgb(0x1e2430).into()
        } else {
            p.surface_recessed
        })
        .overflow_hidden()
        .child(preview_el)
}

fn section_label(label: &'static str, p: Palette) -> impl IntoElement {
    div()
        .font_family(FONT_MONO)
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(p.text_secondary)
        .child(label)
}

fn align_meta(action: MultiAlignAction) -> (&'static str, Icon) {
    match action {
        MultiAlignAction::Left => ("prop-align-left", Icon::AlignLeft),
        MultiAlignAction::CenterX => ("prop-align-center-x", Icon::AlignCenter),
        MultiAlignAction::Right => ("prop-align-right", Icon::AlignRight),
        MultiAlignAction::Top => ("prop-align-top", Icon::AlignTop),
        MultiAlignAction::CenterY => ("prop-align-center-y", Icon::AlignMiddle),
        MultiAlignAction::Bottom => ("prop-align-bottom", Icon::AlignBottom),
        MultiAlignAction::DistributeX => ("prop-align-dist-x", Icon::DistributeH),
        MultiAlignAction::DistributeY => ("prop-align-dist-y", Icon::DistributeV),
    }
}

fn render_prop_align_btn(
    action: MultiAlignAction,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let (id, ic) = align_meta(action);
    div()
        .id(id)
        .flex_1()
        .h(px(28.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::AlignSelection(action), window, cx);
        }))
        .child(icon(ic, 14.0, p.text_primary))
}

/// Renders the responsive, non-modal native Neo-Brutalist Properties Inspector card.
pub fn render(
    state: &State,
    inspector: &PropertiesInspectorState,
    view: &PropertiesInspectorView,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let rect = compute_properties_inspector_rect(state);
    let dark_paper = state.tint.is_dark();

    let header = div()
        .w_full()
        .px(px(12.0))
        .py(px(9.0))
        .border_b_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(8.0))
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(7.0))
                .child(icon(Icon::SlidersHorizontal, 14.0, p.text_primary))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(12.0))
                        .font_weight(FontWeight::EXTRA_BOLD)
                        .text_color(p.text_primary)
                        .child("Properties"),
                )
                .child(
                    div()
                        .px(px(6.0))
                        .py(px(1.5))
                        .rounded(px(6.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.primary)
                        .font_family(FONT_MONO)
                        .text_size(px(10.0))
                        .font_weight(FontWeight::EXTRA_BOLD)
                        .text_color(p.primary_fg)
                        .child(view.selected_count.to_string()),
                ),
        )
        .child(
            div()
                .id("prop-close-btn")
                .size(px(26.0))
                .rounded(px(7.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_4).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ClosePropertiesInspector, window, cx);
                }))
                .child(icon(Icon::X, 13.0, p.text_primary)),
        );

    let mut body = div()
        .id("properties-inspector-body")
        .flex_1()
        .min_h(px(0.0))
        .overflow_y_scroll()
        .track_scroll(&state.properties_scroll)
        .p(px(12.0))
        .flex()
        .flex_col()
        .gap(px(12.0));

    if view.all_locked {
        let unlock_label = if view.selected_count > 1 {
            format!("Unlock {} Items", view.selected_count)
        } else {
            "Unlock Selection".to_owned()
        };
        body = body
            .child(
                div()
                    .p(px(10.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_recessed)
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .child(icon(Icon::Lock, 15.0, p.text_primary))
                    .child(
                        div()
                            .flex_1()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.text_secondary)
                            .child(
                                "Selection is locked. Unlock to edit style, position, or delete.",
                            ),
                    ),
            )
            .child(
                div()
                    .id("prop-unlock-btn")
                    .w_full()
                    .h(px(34.0))
                    .rounded(px(8.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.primary)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(p.tile_1).shadow(p.shadow_ctrl()))
                    .active(move |s| s.shadow(p.shadow_ctrl_press()))
                    .on_click(cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleSelectionLock, window, cx);
                    }))
                    .child(icon(Icon::Unlock, 14.0, p.primary_fg))
                    .child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(11.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.primary_fg)
                            .child(unlock_label),
                    ),
            );
    } else {
        if let Some(style) = view.style {
            let cur_rgb = style.color & 0x00FF_FFFF;
            let color_title = if view.has_shape {
                "Stroke Color"
            } else {
                "Color"
            };
            let picker_anchor = ColorPickerAnchor {
                left: rect.left + 12.0,
                top: rect.top + 110.0,
                width: (rect.width - 24.0).max(120.0),
                height: 34.0,
            };
            let swatches = if view.all_highlighters {
                &PROP_HL_QUICK_SWATCHES
            } else {
                &PROP_QUICK_SWATCHES
            };

            // 1. Live Style Preview Stage
            body = body.child(render_style_preview_stage(style, dark_paper, p));

            // 2. Color section (direct editable HEX + Studio Color Picker trigger + 6 quick swatches)
            let hex_input_wrap = div()
                .w(px(88.0))
                .rounded(px(8.0))
                .when(inspector.color_hex_invalid, |el| {
                    el.border_2().border_color(rgb(0xef4444))
                })
                .child(inspector.color_hex_field.clone());

            let mut swatch_row = div()
                .w_full()
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(6.0));
            for (ix, &swatch) in swatches.iter().enumerate() {
                let active = swatch == cur_rgb;
                swatch_row = swatch_row.child(
                    div()
                        .id(("prop-quick-swatch", ix))
                        .size(px(26.0))
                        .rounded(px(7.0))
                        .border(px(if active { 2.5 } else { 2.0 }))
                        .border_color(if active { p.accent_shadow } else { p.ink })
                        .bg(rgb(swatch))
                        .shadow(if active {
                            p.shadow_ctrl_press()
                        } else {
                            p.shadow_ctrl_sm()
                        })
                        .cursor_pointer()
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::ApplySelectionColor(swatch), window, cx);
                        })),
                );
            }

            let color_trigger = div()
                .id("prop-color-picker-btn")
                .w_full()
                .h(px(32.0))
                .px(px(9.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(if view.color_picker_open {
                    p.accent_shadow
                } else {
                    p.ink
                })
                .bg(p.surface_elevated)
                .shadow(if view.color_picker_open {
                    p.shadow_ctrl_press()
                } else {
                    p.shadow_ctrl_sm()
                })
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(
                        Action::OpenColorPicker {
                            target: ColorPickerTarget::Selection,
                            anchor: picker_anchor,
                        },
                        window,
                        cx,
                    );
                }))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .child(
                            div()
                                .size(px(18.0))
                                .rounded(px(5.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(rgb(cur_rgb)),
                        )
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Color Picker"),
                        ),
                )
                .child(icon(Icon::Swatches, 13.5, p.text_secondary));

            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(7.0))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(section_label(color_title, p))
                            .child(hex_input_wrap),
                    )
                    .child(color_trigger)
                    .child(swatch_row),
            );

            // 3. Stroke Width slider + editable numeric input
            let width_input_wrap = div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .child(
                    div()
                        .w(px(64.0))
                        .rounded(px(8.0))
                        .when(inspector.width_invalid, |el| {
                            el.border_2().border_color(rgb(0xef4444))
                        })
                        .child(inspector.width_field.clone()),
                )
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_muted)
                        .child("px"),
                );

            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(section_label("Stroke Width", p))
                            .child(width_input_wrap),
                    )
                    .child(neo_slider_with_commit(
                        "prop-width-slider",
                        style.width.clamp(0.5, style.width_slider_max),
                        0.5,
                        style.width_slider_max,
                        0.5,
                        false,
                        Action::PreviewSelectionWidth,
                        Some(Action::CommitSelectionStylePreview),
                        p,
                        cx,
                    )),
            );

            // 4. Opacity slider + editable numeric input
            let op_pct = (style.opacity * 100.0).round().clamp(5.0, 100.0);
            let opacity_input_wrap = div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .child(
                    div()
                        .w(px(64.0))
                        .rounded(px(8.0))
                        .when(inspector.opacity_invalid, |el| {
                            el.border_2().border_color(rgb(0xef4444))
                        })
                        .child(inspector.opacity_field.clone()),
                )
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_muted)
                        .child("%"),
                );

            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(section_label("Opacity", p))
                            .child(opacity_input_wrap),
                    )
                    .child(neo_slider_with_commit(
                        "prop-opacity-slider",
                        op_pct,
                        5.0,
                        100.0,
                        1.0,
                        false,
                        |v| Action::PreviewSelectionOpacity(v / 100.0),
                        Some(Action::CommitSelectionStylePreview),
                        p,
                        cx,
                    )),
            );

            if view.editable_style_count < view.selected_count {
                body = body.child(
                    div()
                        .px(px(8.0))
                        .py(px(5.0))
                        .rounded(px(7.0))
                        .border_1()
                        .border_color(p.ink)
                        .bg(p.surface_recessed)
                        .font_family(FONT_MONO)
                        .text_size(px(10.0))
                        .text_color(p.text_secondary)
                        .child(format!(
                            "Style applies to {} of {} selected items",
                            view.editable_style_count, view.selected_count
                        )),
                );
            }
        } else {
            body = body.child(
                div()
                    .p(px(9.0))
                    .rounded(px(8.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_recessed)
                    .text_size(px(11.0))
                    .text_color(p.text_secondary)
                    .child("Text styling (font, size, color) is planned for Phase 5.3."),
            );
        }

        // 5. Single-shape geometry control (when applicable)
        if let Some(kind) = view.rect_control {
            let (id, active, ic, label, action) = match kind {
                FloatingRectControlKind::CornerLock { locked } => (
                    "prop-rect-corner-lock",
                    locked,
                    if locked { Icon::Lock } else { Icon::CursorRect },
                    if locked {
                        "90° Rect Lock (Active)"
                    } else {
                        "Free Vertex Drag"
                    },
                    Action::ToggleRectCornerLock,
                ),
                FloatingRectControlKind::MakeRect => (
                    "prop-make-rect",
                    false,
                    Icon::CursorRect,
                    "Snap Back to 90° Rect",
                    Action::MakeQuadPolygonRect,
                ),
            };
            let bg = if active {
                p.primary
            } else {
                p.surface_elevated
            };
            let fg = if active { p.primary_fg } else { p.text_primary };
            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section_label("Geometry", p))
                    .child(
                        div()
                            .id(id)
                            .w_full()
                            .h(px(30.0))
                            .px(px(9.0))
                            .rounded(px(7.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(bg)
                            .shadow(p.shadow_ctrl_sm())
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_center()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .hover(move |s| {
                                s.bg(if active { p.tile_1 } else { p.tile_2 })
                                    .shadow(p.shadow_ctrl())
                            })
                            .active(move |s| s.shadow(p.shadow_ctrl_press()))
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                editor.act(action.clone(), window, cx);
                            }))
                            .child(icon(ic, 13.0, fg))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(fg)
                                    .child(label),
                            ),
                    ),
            );
        }

        // 6. Multi-select Alignment & Distribute
        if view.show_align {
            let align_h = div()
                .w_full()
                .flex()
                .flex_row()
                .gap(px(5.0))
                .child(render_prop_align_btn(MultiAlignAction::Left, p, cx))
                .child(render_prop_align_btn(MultiAlignAction::CenterX, p, cx))
                .child(render_prop_align_btn(MultiAlignAction::Right, p, cx));
            let align_v = div()
                .w_full()
                .flex()
                .flex_row()
                .gap(px(5.0))
                .child(render_prop_align_btn(MultiAlignAction::Top, p, cx))
                .child(render_prop_align_btn(MultiAlignAction::CenterY, p, cx))
                .child(render_prop_align_btn(MultiAlignAction::Bottom, p, cx));
            let mut align_col = div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_label(
                    if view.show_distribute {
                        "Align & Distribute"
                    } else {
                        "Alignment"
                    },
                    p,
                ))
                .child(align_h)
                .child(align_v);
            if view.show_distribute {
                align_col = align_col.child(
                    div()
                        .w_full()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(render_prop_align_btn(MultiAlignAction::DistributeX, p, cx))
                        .child(render_prop_align_btn(MultiAlignAction::DistributeY, p, cx)),
                );
            }
            body = body.child(align_col);
        }

        // 7. Actions footer (Lock / Delete)
        let lock_btn = div()
            .id("prop-lock-btn")
            .flex_1()
            .h(px(32.0))
            .px(px(8.0))
            .rounded(px(8.0))
            .border_2()
            .border_color(p.ink)
            .bg(p.surface_elevated)
            .shadow(p.shadow_ctrl_sm())
            .flex()
            .flex_row()
            .items_center()
            .justify_center()
            .gap(px(6.0))
            .cursor_pointer()
            .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleSelectionLock, window, cx);
            }))
            .child(icon(Icon::Unlock, 13.0, p.text_primary))
            .child(
                div()
                    .font_family(FONT_MONO)
                    .text_size(px(11.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.text_primary)
                    .child("Lock"),
            );

        let mut actions = div()
            .pt(px(4.0))
            .border_t_2()
            .border_color(rgba(0x00000022))
            .w_full()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .child(lock_btn);

        if !view.has_locked {
            actions = actions.child(
                div()
                    .id("prop-delete-btn")
                    .flex_1()
                    .h(px(32.0))
                    .px(px(8.0))
                    .rounded(px(8.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.tile_4)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(rgb(0xef4444)).shadow(p.shadow_ctrl()))
                    .active(move |s| s.shadow(p.shadow_ctrl_press()))
                    .on_click(cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::DeleteSelection, window, cx);
                    }))
                    .child(icon(Icon::Trash2, 13.0, p.tile_ink))
                    .child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.tile_ink)
                            .child("Delete"),
                    ),
            );
        }

        body = body.child(actions);
    }

    let card = div()
        .id("properties-inspector")
        .w(px(rect.width))
        .max_h(px(rect.max_height))
        .rounded(px(12.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card())
        .overflow_hidden()
        .flex()
        .flex_col()
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                // Commit any pending valid draft to the original selection before
                // blurring the input so queued on_blur is a strict no-op.
                editor.flush_properties_inspector_drafts(cx);
                editor.focus_editor(window, cx);
                cx.notify();
            }),
        )
        .on_mouse_up(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_scroll(|_, _, cx| cx.stop_propagation())
        .child(header)
        .child(body);

    div()
        .absolute()
        .left(px(rect.left))
        .top(px(rect.top))
        .child(with_nb_entrance(
            card,
            ("properties-inspector-enter", inspector.anim_gen),
            p.reduced_motion,
            -8.0,
        ))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::{
        PROPERTIES_WIDTH_SLIDER_MAX, compute_properties_inspector_rect, format_width_number,
        opacity_to_pct, parse_opacity_pct_input, parse_width_input,
    };
    use crate::app::{
        AnnotationFilter, RenderQuality, SettingsTab, ShelfFilter, ShelfViewMode, SidebarTab,
        State, TabDisplayMode, Tool, ToolbarDock, UiSettings,
    };
    use crate::ink::{GlobalInputSettings, InkSettings};
    use crate::pdf::tint::Tint;
    use crate::viewer::ViewMode;
    use gpui::{ScrollHandle, UniformListScrollHandle};

    fn test_state(win_w: f32, win_h: f32, sidebar: bool, dock: ToolbarDock) -> State {
        State {
            file_dialog: None,
            writing: false,
            page_selection: None,
            bookmarks: Default::default(),
            library: Default::default(),
            tabs: vec![],
            tab_items: vec![],
            active: 0,
            tab_scroll: ScrollHandle::new(),
            tab_display: TabDisplayMode::Auto,
            tab_dropdown: false,
            tab_menu: None,
            annotation_menu: None,
            read_only: false,
            window_width: win_w,
            window_height: win_h,
            is_fullscreen: false,
            header_peek: false,
            mode: ViewMode::Continuous,
            tint: Tint::Normal,
            quality: RenderQuality::default(),
            view_menu: false,
            fullscreen_menu: false,
            dark: false,
            ui: UiSettings {
                toolbar_dock: dock,
                ..UiSettings::default()
            },
            toolbar_profiles: crate::app::ToolbarProfileManager::default(),
            active_slot_id: None,
            shortcuts: crate::app::ShortcutBindings::default(),
            listening_shortcut: None,
            shortcut_conflict: None,
            profiles_menu_open: false,
            profile_form_mode: None,
            profile_form_field: None,
            profile_form_error: None,
            import_json_open: false,
            import_json_field: None,
            import_json_error: None,
            open_group_menu: None,
            tool_library_open: false,
            tool_library_category: crate::app::ToolLibraryCategory::All,
            tool_library_query: String::new(),
            tool_library_field: None,
            slot_editor: None,
            settings_grouping_source: None,
            settings_hidden_presets_open: false,
            toolbar_scroll: ScrollHandle::new(),
            panel_anim_gen: 0,
            view_menu_anim_gen: 0,
            profiles_anim_gen: 0,
            group_menu_anim_gen: 0,
            modal_anim_gen: 0,
            show_shelf: false,
            shelf_filter: ShelfFilter::Home,
            shelf_sidebar_open: true,
            shelf_recents_expanded: true,
            shelf_view_mode: ShelfViewMode::Grid,
            shelf_search_open: false,
            shelf_search_query: String::new(),
            shelf_search_field: None,
            session_docs: vec![],
            sidebar,
            sidebar_tab: SidebarTab::Thumbnails,
            annot_filter: AnnotationFilter::All,
            outline_rows: vec![],
            annotation_items: vec![],
            history_entries: vec![],
            search_snapshot: None,
            panel: false,
            panel_scroll: ScrollHandle::new(),
            view_menu_scroll: ScrollHandle::new(),
            settings_scroll: ScrollHandle::new(),
            shortcuts_scroll: ScrollHandle::new(),
            palette_open: false,
            palette_field: None,
            palette_query: String::new(),
            palette_commands: vec![],
            palette_selected: 0,
            shortcuts_open: false,
            settings_open: false,
            settings_tab: SettingsTab::Appearance,
            password_view: None,
            confirm_dialog: None,
            loading: false,
            toast: None,
            toolbar_drag: None,
            can_jump_back: false,
            title: String::new(),
            page: 0,
            pages: 1,
            zoom: 1.0,
            tool: Tool::Select,
            text_only_selection: false,
            shape: Default::default(),
            ink: InkSettings::default(),
            builtin_ink: InkSettings::default(),
            input_settings: GlobalInputSettings::default(),
            can_undo: false,
            can_redo: false,
            dirty: false,
            rect_corner_lock_mode: false,
            floating_selection: None,
            selection_style_preview: None,
            properties_inspector: None,
            properties_view: None,
            properties_scroll: ScrollHandle::new(),
            properties_anim_gen: 0,
            custom_palette: Vec::new(),
            color_picker: None,
            color_picker_anim_gen: 0,
            thumbnails: vec![],
            sidebar_scroll: UniformListScrollHandle::new(),
        }
    }

    #[test]
    fn numeric_parsers_and_formatter_handle_valid_and_invalid_inputs() {
        assert_eq!(PROPERTIES_WIDTH_SLIDER_MAX, 60.0);

        assert_eq!(format_width_number(3.0), "3");
        assert_eq!(format_width_number(2.5), "2.5");
        assert_eq!(
            format_width_number(parse_width_input("2.75").unwrap()),
            "2.75"
        );
        assert_eq!(format_width_number(60.0), "60");
        assert_eq!(format_width_number(100.0), "100");
        assert_eq!(format_width_number(120.0), "120");
        assert_eq!(format_width_number(150.0), "120");
        assert_eq!(format_width_number(f32::NAN), "3");

        assert_eq!(opacity_to_pct(0.01), 1);
        assert_eq!(opacity_to_pct(0.02), 2);
        assert_eq!(opacity_to_pct(0.04), 4);
        assert_eq!(opacity_to_pct(0.05), 5);
        assert_eq!(opacity_to_pct(1.0), 100);
        assert_eq!(opacity_to_pct(f32::NAN), 100);

        assert_eq!(parse_width_input("3"), Some(3.0));
        assert_eq!(parse_width_input(" 4.5px "), Some(4.5));
        assert_eq!(parse_width_input("0.5"), Some(0.5));
        assert_eq!(parse_width_input("60"), Some(60.0));
        assert_eq!(parse_width_input("100"), Some(100.0));
        assert_eq!(parse_width_input("120"), Some(120.0));
        assert_eq!(parse_width_input("120px"), Some(120.0));
        assert_eq!(parse_width_input("0"), Some(0.5));
        assert_eq!(parse_width_input("0.4"), Some(0.5));
        assert_eq!(parse_width_input("-2"), Some(0.5));
        assert_eq!(parse_width_input("120.5"), Some(120.0));
        assert_eq!(parse_width_input("121"), Some(120.0));
        assert_eq!(parse_width_input("NaN"), None);
        assert_eq!(parse_width_input("abc"), None);
        assert_eq!(parse_width_input(""), None);

        assert_eq!(parse_opacity_pct_input("100"), Some(100));
        assert_eq!(parse_opacity_pct_input(" 45% "), Some(45));
        assert_eq!(parse_opacity_pct_input("1"), Some(1));
        assert_eq!(parse_opacity_pct_input("2"), Some(2));
        assert_eq!(parse_opacity_pct_input("4%"), Some(4));
        assert_eq!(parse_opacity_pct_input("5"), Some(5));
        assert_eq!(parse_opacity_pct_input("0"), Some(1));
        assert_eq!(parse_opacity_pct_input("-5"), Some(1));
        assert_eq!(parse_opacity_pct_input("101"), Some(100));
        assert_eq!(parse_opacity_pct_input("inf"), None);
        assert_eq!(parse_opacity_pct_input("nope"), None);
    }

    #[test]
    fn inspector_placement_avoids_clipping_and_clears_docked_toolbars() {
        let standard =
            compute_properties_inspector_rect(&test_state(1366.0, 850.0, true, ToolbarDock::Top));
        assert!(standard.left >= 12.0);
        assert!(standard.left + standard.width <= 1366.0 - 12.0);
        assert!(standard.top >= 80.0);
        assert!(standard.top + standard.max_height <= 850.0 - 50.0);

        let right_dock = compute_properties_inspector_rect(&test_state(
            1366.0,
            850.0,
            false,
            ToolbarDock::Right,
        ));
        assert!(right_dock.left + right_dock.width < standard.left + standard.width);

        // Very compact window shrinks safely without clipping outside margins.
        let compact =
            compute_properties_inspector_rect(&test_state(520.0, 460.0, true, ToolbarDock::Bottom));
        assert!(compact.left >= 12.0);
        assert!(compact.left + compact.width <= 520.0 - 12.0);
        assert!(compact.top >= 12.0);
        assert!(compact.top + compact.max_height <= 460.0 - 12.0);
    }
}
