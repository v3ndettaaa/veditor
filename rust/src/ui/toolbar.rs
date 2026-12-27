use crate::app::{Action, Editor, State, Tool};
use gpui::prelude::*;
use gpui::{
    Bounds, Context, Div, FontWeight, Hsla, LineCap, LineJoin, PathBuilder, PathStyle, Pixels,
    StrokeOptions, canvas, div, point, px, rgb,
};

use super::icons::{Icon, icon};
use super::theme::{
    FONT_MONO, POPOVER_W, Palette, SIDEBAR_W, dot_grid_layer, format_hex, format_width,
};

const PEN_WIDTH_PRESETS: [f32; 5] = [1.0, 2.0, 4.0, 8.0, 14.0];
const PEN_WIDTH_STOPS: [f32; 12] = [
    1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 14.0, 18.0,
];
const PEN_COLOR_SWATCHES: [u32; 8] = [
    0x000000, 0xffffff, 0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0x4f46e5,
];

pub fn render_toolbar(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let left_offset = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let panel_open = state.panel;
    let is_hand = matches!(state.tool, Tool::Hand);
    let is_pen = matches!(state.tool, Tool::Pen);
    let is_text = matches!(state.tool, Tool::Text);
    let pen_color: Hsla = rgb(state.color).into();

    // Non-occluding centering track so empty areas around the floating capsule stay click-through
    div()
        .absolute()
        .top(px(64.0))
        .left(px(left_offset))
        .right_0()
        .flex()
        .flex_row()
        .justify_center()
        .child(
            div()
                .bg(p.surface)
                .border_2()
                .border_color(p.ink)
                .rounded(px(14.0))
                .shadow(p.shadow_card())
                .px(px(9.0))
                .py(px(6.0))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .occlude()
                .child(tool_button(
                    "tool-hand",
                    Icon::Hand,
                    is_hand,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Tool(Tool::Hand), window, cx);
                    }),
                ))
                .child(toolbar_divider(p))
                .child(
                    // Pen tool button with live ink-color badge; re-clicking active pen toggles panel
                    div()
                        .id("tool-pen")
                        .size(px(36.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(if is_pen {
                            p.ink
                        } else {
                            gpui::transparent_black()
                        })
                        .bg(if is_pen {
                            p.primary
                        } else {
                            gpui::transparent_black()
                        })
                        .when(is_pen, |el| el.shadow(p.shadow_ctrl_sm()))
                        .relative()
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .when(!is_pen, |el| {
                            el.hover(move |s| {
                                s.bg(p.surface_elevated)
                                    .border_color(p.ink)
                                    .shadow(p.shadow_ctrl_sm())
                            })
                        })
                        .active(move |s| s.shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            if is_pen {
                                editor.act(Action::Panel, window, cx);
                            } else {
                                editor.act(Action::Tool(Tool::Pen), window, cx);
                            }
                        }))
                        .child(icon(
                            Icon::PenTool,
                            18.0,
                            if is_pen { p.primary_fg } else { p.text_primary },
                        ))
                        .child(
                            div()
                                .absolute()
                                .bottom(px(3.0))
                                .right(px(3.0))
                                .size(px(8.0))
                                .rounded_full()
                                .bg(pen_color)
                                .border_1()
                                .border_color(p.ink),
                        ),
                )
                .child(
                    // Dedicated Pen Settings popover trigger (`Action::Panel` toggles & activates pen)
                    div()
                        .id("tool-pen-panel")
                        .h(px(36.0))
                        .px(px(8.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(if state.panel {
                            p.secondary
                        } else {
                            p.surface_elevated
                        })
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .cursor_pointer()
                        .hover(move |s| {
                            s.bg(if panel_open {
                                p.tile_2
                            } else {
                                p.surface_hover
                            })
                            .shadow(p.shadow_ctrl())
                        })
                        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Panel, window, cx);
                        }))
                        .child(icon(
                            Icon::SlidersHorizontal,
                            14.0,
                            if state.panel {
                                p.secondary_fg
                            } else {
                                p.text_primary
                            },
                        ))
                        .child(icon(
                            Icon::ChevronDown,
                            12.0,
                            if state.panel {
                                p.secondary_fg
                            } else {
                                p.text_primary
                            },
                        )),
                )
                .child(toolbar_divider(p))
                .child(tool_button(
                    "tool-text",
                    Icon::Type,
                    is_text,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Tool(Tool::Text), window, cx);
                    }),
                )),
        )
}

fn tool_button(
    id: &'static str,
    which: Icon,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let fg = if active { p.primary_fg } else { p.text_primary };

    div()
        .id(id)
        .size(px(36.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(if active {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(if active {
            p.primary
        } else {
            gpui::transparent_black()
        })
        .when(active, |el| el.shadow(p.shadow_ctrl_sm()))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(!active, |el| {
            el.hover(move |s| {
                s.bg(p.surface_elevated)
                    .border_color(p.ink)
                    .shadow(p.shadow_ctrl_sm())
            })
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(icon(which, 18.0, fg))
}

fn toolbar_divider(p: Palette) -> Div {
    div()
        .w(px(2.0))
        .h(px(22.0))
        .mx(px(2.0))
        .bg(p.ink)
        .opacity(0.32)
}

pub fn render_pen_popover(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let left_offset = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let width_label = format!("{}pt", format_width(state.width));
    let hex_label = format_hex(state.color);
    let active_color_rgb = state.color & 0x00ff_ffff;
    let current_width = state.width;

    // Non-occluding centering track; only the 320px popover card occludes pointer events
    div()
        .absolute()
        .top(px(128.0))
        .left(px(left_offset))
        .right_0()
        .flex()
        .flex_row()
        .justify_center()
        .child(
            div()
                .w(px(POPOVER_W))
                .bg(p.surface)
                .border_2()
                .border_color(p.ink)
                .rounded(px(16.0))
                .shadow(p.shadow_card())
                .p(px(14.0))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .occlude()
                .child(
                    // Popover header: Freehand Pen (P) + live width pill
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(13.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Freehand Pen (P)"),
                        )
                        .child(
                            div()
                                .px(px(8.0))
                                .py(px(2.0))
                                .rounded_full()
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .font_family(FONT_MONO)
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .child(width_label.clone()),
                        ),
                )
                .child(
                    // Live stroke preview stage with subtle dot-grid backing
                    div()
                        .h(px(68.0))
                        .w_full()
                        .rounded(px(11.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .overflow_hidden()
                        .relative()
                        .child(dot_grid_layer(p.dot, 14.0, 1.1))
                        .child(render_stroke_preview(state.color, state.width, p)),
                )
                .child(popover_divider(p))
                .child(
                    // Stroke Size section: preset dots + numeric readout + chunky stepped slider
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(9.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(p.text_primary)
                                        .child("Stroke Size"),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(5.0))
                                        .children(PEN_WIDTH_PRESETS.into_iter().enumerate().map(
                                            |(ix, preset)| {
                                                let active = (current_width - preset).abs() < 0.35;
                                                let dot_size = (preset * 1.15).clamp(3.5, 13.0);
                                                let dot_bg = if active {
                                                    p.primary_fg
                                                } else {
                                                    p.text_primary
                                                };
                                                div()
                                                    .id(("pen-width-preset", ix))
                                                    .size(px(24.0))
                                                    .rounded_full()
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(if active {
                                                        p.primary
                                                    } else {
                                                        p.surface_elevated
                                                    })
                                                    .shadow(p.shadow_ctrl_sm())
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .hover(move |s| {
                                                        s.bg(if active {
                                                            p.primary
                                                        } else {
                                                            p.surface_hover
                                                        })
                                                    })
                                                    .on_click(cx.listener(
                                                        move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::Width(preset),
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .child(
                                                        div()
                                                            .size(px(dot_size))
                                                            .rounded_full()
                                                            .bg(dot_bg),
                                                    )
                                            },
                                        ))
                                        .child(
                                            div()
                                                .h(px(24.0))
                                                .min_w(px(46.0))
                                                .px(px(7.0))
                                                .rounded(px(8.0))
                                                .border_2()
                                                .border_color(p.ink)
                                                .bg(p.surface_recessed)
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .font_family(FONT_MONO)
                                                .text_size(px(11.0))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_primary)
                                                .child(width_label),
                                        ),
                                ),
                        )
                        .child(render_width_stepper(current_width, p, cx)),
                )
                .child(popover_divider(p))
                .child(
                    // Ink Color section: label + hex readout + 8 chunky Neo-Brutalist swatches
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(9.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(p.text_primary)
                                        .child("Ink Color"),
                                )
                                .child(
                                    div()
                                        .px(px(8.0))
                                        .py(px(2.0))
                                        .rounded(px(8.0))
                                        .border_2()
                                        .border_color(p.ink)
                                        .bg(p.surface_recessed)
                                        .font_family(FONT_MONO)
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child(hex_label),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .gap(px(4.0))
                                .children(PEN_COLOR_SWATCHES.into_iter().enumerate().map(
                                    |(ix, swatch)| {
                                        let active = active_color_rgb == swatch;
                                        div()
                                            .id(("pen-color-swatch", ix))
                                            .size(px(30.0))
                                            .rounded_full()
                                            .border_2()
                                            .border_color(if active {
                                                p.accent_shadow
                                            } else {
                                                gpui::transparent_black()
                                            })
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(Action::Color(swatch), window, cx);
                                                },
                                            ))
                                            .child(
                                                div()
                                                    .size(px(22.0))
                                                    .rounded_full()
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(rgb(swatch))
                                                    .shadow(p.shadow_ctrl_sm()),
                                            )
                                    },
                                )),
                        ),
                ),
        )
}

fn render_width_stepper(current_width: f32, p: Palette, cx: &mut Context<Editor>) -> Div {
    let dec_width = (current_width - 0.5).max(0.5);
    let inc_width = (current_width + 0.5).min(24.0);

    // Find closest stop index for visual thumb highlight
    let mut closest_ix = 0;
    let mut best_dist = f32::MAX;
    for (ix, stop) in PEN_WIDTH_STOPS.iter().enumerate() {
        let d = (current_width - *stop).abs();
        if d < best_dist {
            best_dist = d;
            closest_ix = ix;
        }
    }

    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .child(
            div()
                .id("pen-width-dec")
                .size(px(26.0))
                .flex_shrink_0()
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::Width(dec_width), window, cx);
                }))
                .child(icon(Icon::Minus, 13.0, p.text_primary)),
        )
        .child(
            // Chunky Neo-Brutalist stepped slider track
            div()
                .flex_1()
                .h(px(20.0))
                .px(px(3.0))
                .py(px(3.0))
                .rounded_full()
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(2.0))
                .children(PEN_WIDTH_STOPS.into_iter().enumerate().map(|(ix, stop)| {
                    let is_thumb = ix == closest_ix;
                    let is_filled = ix < closest_ix;
                    let seg_bg = if is_thumb {
                        p.primary
                    } else if is_filled {
                        p.secondary
                    } else {
                        gpui::transparent_black()
                    };

                    div()
                        .id(("pen-width-stop", ix))
                        .flex_1()
                        .h_full()
                        .rounded_full()
                        .bg(seg_bg)
                        .when(is_thumb, |el| el.border_1().border_color(p.ink))
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.primary))
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::Width(stop), window, cx);
                        }))
                })),
        )
        .child(
            div()
                .id("pen-width-inc")
                .size(px(26.0))
                .flex_shrink_0()
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::Width(inc_width), window, cx);
                }))
                .child(icon(Icon::Plus, 13.0, p.text_primary)),
        )
}

fn render_stroke_preview(color_rgb: u32, width: f32, p: Palette) -> impl IntoElement {
    let stroke_color: Hsla = rgb(color_rgb).into();
    let preview_width = width.clamp(1.2, 16.0);
    let needs_contrast_halo = !p.dark && (color_rgb & 0x00ff_ffff) == 0xffffff;

    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 20.0 || h < 12.0 {
                return;
            }

            let start = point(px(ox + w * 0.12), px(oy + h * 0.52));
            let ctrl_a = point(px(ox + w * 0.36), px(oy + h * 0.88));
            let ctrl_b = point(px(ox + w * 0.64), px(oy + h * 0.14));
            let end = point(px(ox + w * 0.88), px(oy + h * 0.48));

            if needs_contrast_halo {
                let mut halo =
                    PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                        line_width: preview_width + 3.0,
                        line_cap: LineCap::Round,
                        line_join: LineJoin::Round,
                        miter_limit: 4.0,
                    }));
                halo.move_to(start);
                halo.cubic_bezier_to(end, ctrl_a, ctrl_b);
                if let Ok(path) = halo.build() {
                    window.paint_path(path, p.ink);
                }
            }

            let mut builder = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: preview_width,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            builder.move_to(start);
            builder.cubic_bezier_to(end, ctrl_a, ctrl_b);
            if let Ok(path) = builder.build() {
                window.paint_path(path, stroke_color);
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn popover_divider(p: Palette) -> Div {
    div().h(px(2.0)).w_full().bg(p.ink).opacity(0.22)
}
