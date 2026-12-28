use std::f32::consts::PI;

use crate::app::{Action, Editor, State, Tool};
use crate::ink::{
    EraserCursor, EraserMode, HighlighterBlendMode, HighlighterCursor, HighlighterTip, InkSettings,
    PenCursor, PenMode, SmoothingPreset, StrokePoint, build_gpui_path, build_highlighter_outline,
    build_pen_outline, color_with_opacity, resolve_gpui_highlighter_rgba,
};
use crate::input::{PressureCurve, PressureStrength, SpacebarBehavior};
use gpui::prelude::*;
use gpui::{
    Bounds, Context, Corners, Div, FillOptions, FillRule, FontWeight, Hsla, LineCap, LineJoin,
    MouseButton, MouseDownEvent, PathBuilder, PathStyle, Pixels, ScrollHandle, StrokeOptions,
    canvas, div, fill, point, px, rgb, rgba, size,
};

use super::icons::{Icon, icon};
use super::theme::{
    FONT_MONO, POPOVER_W, Palette, SIDEBAR_W, dot_grid_layer, format_hex, format_width,
};

const PEN_WIDTH_PRESETS: [f32; 5] = [1.0, 2.0, 4.0, 8.0, 14.0];
const PEN_WIDTH_STOPS: [f32; 12] = [
    1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 14.0, 18.0,
];
const PEN_OPACITY_STOPS: [f32; 10] = [0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90, 1.0];
const PEN_COLOR_SWATCHES: [u32; 8] = [
    0x000000, 0xffffff, 0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0x4f46e5,
];

const HL_WIDTH_PRESETS: [f32; 4] = [12.0, 20.0, 32.0, 48.0];
const HL_WIDTH_STOPS: [f32; 10] = [6.0, 10.0, 14.0, 18.0, 20.0, 26.0, 32.0, 40.0, 48.0, 64.0];
const HL_OPACITY_PRESETS: [f32; 3] = [0.25, 0.45, 0.70];
const HL_OPACITY_STOPS: [f32; 9] = [0.15, 0.25, 0.30, 0.40, 0.45, 0.55, 0.65, 0.75, 0.85];
const HL_COLOR_SWATCHES: [u32; 6] = [0xfef08a, 0x86efac, 0xf472b6, 0x7dd3fc, 0xfdba74, 0xd8b4fe];

const ERASER_WIDTH_PRESETS: [f32; 3] = [10.0, 24.0, 48.0];
const ERASER_WIDTH_STOPS: [f32; 10] = [8.0, 12.0, 16.0, 20.0, 24.0, 32.0, 40.0, 48.0, 64.0, 80.0];

pub fn render_toolbar(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let left_offset = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let read_only = state.read_only;
    let panel_open = !read_only && state.panel;
    let is_hand = matches!(state.tool, Tool::Hand);
    let is_select = matches!(state.tool, Tool::Select);
    let is_pen = !read_only && matches!(state.tool, Tool::Pen);
    let is_hl = !read_only && matches!(state.tool, Tool::Highlighter);
    let is_eraser = !read_only && matches!(state.tool, Tool::Eraser);
    let is_text = !read_only && matches!(state.tool, Tool::Text);
    let pen_color: Hsla = rgb(state.ink.pen_color).into();
    let hl_color: Hsla = rgb(state.ink.highlighter_color).into();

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
                    true,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Tool(Tool::Hand), window, cx);
                    }),
                ))
                .child(tool_button(
                    "tool-select",
                    Icon::TextCursor,
                    is_select,
                    true,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Tool(Tool::Select), window, cx);
                    }),
                ))
                .child(toolbar_divider(p))
                .child(ink_tool_button(
                    "tool-pen",
                    Icon::PenTool,
                    Tool::Pen,
                    is_pen,
                    !read_only,
                    Some(pen_color),
                    p,
                    cx,
                ))
                .child(ink_tool_button(
                    "tool-highlighter",
                    Icon::Highlighter,
                    Tool::Highlighter,
                    is_hl,
                    !read_only,
                    Some(hl_color),
                    p,
                    cx,
                ))
                .child(ink_tool_button(
                    "tool-eraser",
                    Icon::Eraser,
                    Tool::Eraser,
                    is_eraser,
                    !read_only,
                    None,
                    p,
                    cx,
                ))
                .child(tool_panel_button(panel_open, !read_only, p, cx))
                .child(toolbar_divider(p))
                .child(tool_button(
                    "tool-text",
                    Icon::Type,
                    is_text,
                    !read_only,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Tool(Tool::Text), window, cx);
                    }),
                )),
        )
}

#[allow(clippy::too_many_arguments)]
fn ink_tool_button(
    id: &'static str,
    which: Icon,
    tool: Tool,
    is_active: bool,
    enabled: bool,
    color_dot: Option<Hsla>,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(36.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(if !enabled || is_active {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(if !enabled {
            p.surface_recessed
        } else if is_active {
            p.primary
        } else {
            gpui::transparent_black()
        })
        .relative()
        .flex()
        .items_center()
        .justify_center()
        .child(icon(
            which,
            18.0,
            if is_active {
                p.primary_fg
            } else {
                p.text_primary
            },
        ))
        .when_some(color_dot, |el, dot_col| {
            el.child(
                div()
                    .absolute()
                    .bottom(px(3.0))
                    .right(px(3.0))
                    .size(px(8.0))
                    .rounded_full()
                    .bg(dot_col)
                    .border_1()
                    .border_color(p.ink),
            )
        });

    if enabled {
        base.when(is_active, |el| el.shadow(p.shadow_ctrl_sm()))
            .cursor_pointer()
            .when(!is_active, |el| {
                el.hover(move |s| {
                    s.bg(p.surface_elevated)
                        .border_color(p.ink)
                        .shadow(p.shadow_ctrl_sm())
                })
            })
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                if is_active {
                    editor.act(Action::Panel, window, cx);
                } else {
                    editor.act(Action::Tool(tool), window, cx);
                }
            }))
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn tool_panel_button(
    panel_open: bool,
    enabled: bool,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let fg = if panel_open {
        p.secondary_fg
    } else {
        p.text_primary
    };
    let base = div()
        .id("tool-pen-panel")
        .h(px(36.0))
        .px(px(8.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(if !enabled {
            p.surface_recessed
        } else if panel_open {
            p.secondary
        } else {
            p.surface_elevated
        })
        .flex()
        .flex_row()
        .items_center()
        .gap(px(4.0))
        .child(icon(Icon::SlidersHorizontal, 14.0, fg))
        .child(icon(Icon::ChevronDown, 12.0, fg));

    if enabled {
        base.shadow(p.shadow_ctrl_sm())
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
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn tool_button(
    id: &'static str,
    which: Icon,
    active: bool,
    enabled: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let active = enabled && active;
    let fg = if active { p.primary_fg } else { p.text_primary };

    let base = div()
        .id(id)
        .size(px(36.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(if !enabled || active {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(if !enabled {
            p.surface_recessed
        } else if active {
            p.primary
        } else {
            gpui::transparent_black()
        })
        .flex()
        .items_center()
        .justify_center()
        .child(icon(which, 18.0, fg));

    if enabled {
        base.when(active, |el| el.shadow(p.shadow_ctrl_sm()))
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
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn toolbar_divider(p: Palette) -> Div {
    div()
        .w(px(2.0))
        .h(px(22.0))
        .mx(px(2.0))
        .bg(p.ink)
        .opacity(0.32)
}

/// Estimated body heights used only on the very first paint before GPUI reports
/// `ScrollHandle::max_offset()` so clipped popovers show clear scroll cues immediately.
const PEN_POPOVER_EST_HEIGHT: f32 = 770.0;
const HL_POPOVER_EST_HEIGHT: f32 = 665.0;
const ERASER_POPOVER_EST_HEIGHT: f32 = 345.0;

#[derive(Clone, Copy, Debug, PartialEq)]
struct ScrollbarThumbMetrics {
    top: f32,
    height: f32,
    remaining_below: f32,
    scrolled_above: f32,
}

fn compute_scrollbar_thumb(
    track_h: f32,
    viewport_h: f32,
    max_scroll: f32,
    offset_y: f32,
) -> Option<ScrollbarThumbMetrics> {
    if !track_h.is_finite()
        || !viewport_h.is_finite()
        || !max_scroll.is_finite()
        || track_h <= 8.0
        || viewport_h <= 1.0
        || max_scroll <= 1.0
    {
        return None;
    }
    let scrolled_above = (-offset_y).clamp(0.0, max_scroll);
    let remaining_below = (max_scroll - scrolled_above).max(0.0);
    let total_h = viewport_h + max_scroll;
    let thumb_h = ((viewport_h / total_h) * track_h).clamp(28.0_f32.min(track_h), track_h);
    let travel = (track_h - thumb_h).max(0.0);
    let progress = (scrolled_above / max_scroll).clamp(0.0, 1.0);
    Some(ScrollbarThumbMetrics {
        top: travel * progress,
        height: thumb_h,
        remaining_below,
        scrolled_above,
    })
}

fn popover_needs_scroll_cue(
    panel_scroll: &ScrollHandle,
    max_card_h: f32,
    estimated_total_h: f32,
) -> bool {
    let measured_max = f32::from(panel_scroll.max_offset().y);
    if measured_max > 1.0 {
        return true;
    }
    let measured_viewport = f32::from(panel_scroll.bounds().size.height);
    // Before first layout pass, fall back to deterministic height estimate.
    if measured_viewport <= 1.0 {
        estimated_total_h > max_card_h + 1.0
    } else {
        false
    }
}

/// Renders the Neo-Brutalist Classic Brut 320px popover for the active ink tool
/// (`Pen`, `Highlighter`, or `Eraser`), capped safely to viewport height for `800×600`.
pub fn render_tool_popover(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let left_offset = if state.sidebar { SIDEBAR_W } else { 0.0 };
    // Leave clearance above the bottom Undo/Zoom floating pills on narrow windows (800×600).
    let bottom_clearance = if state.window_width < 1020.0 {
        196.0
    } else {
        148.0
    };
    let max_card_h = (state.window_height - bottom_clearance).max(200.0);

    let card = match state.tool {
        Tool::Highlighter => render_highlighter_popover_card(state, max_card_h, p, cx),
        Tool::Eraser => render_eraser_popover_card(state, max_card_h, p, cx),
        _ => render_pen_popover_card(state, max_card_h, p, cx),
    };

    div()
        .absolute()
        .top(px(124.0))
        .left(px(left_offset))
        .right_0()
        .flex()
        .flex_row()
        .justify_center()
        .child(card)
}

#[allow(clippy::too_many_arguments)]
fn popover_card(
    id: &'static str,
    title: &'static str,
    badge: String,
    max_h: f32,
    estimated_total_h: f32,
    body: Div,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let panel_scroll = state.panel_scroll.clone();
    let show_scroll_ui = popover_needs_scroll_cue(&panel_scroll, max_h, estimated_total_h);
    let max_scroll_now = f32::from(panel_scroll.max_offset().y).max(0.0);
    let cur_scroll_y = f32::from(panel_scroll.offset().y);
    let scrolled_above = (-cur_scroll_y).clamp(0.0, max_scroll_now);
    let at_bottom = max_scroll_now > 1.0 && (max_scroll_now - scrolled_above) <= 6.0;

    let canvas_scroll = panel_scroll.clone();
    let scrollbar_canvas = canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let max_y = f32::from(canvas_scroll.max_offset().y);
            let vp_h = f32::from(canvas_scroll.bounds().size.height);
            let off_y = f32::from(canvas_scroll.offset().y);
            let track_h = (f32::from(bounds.size.height) - 12.0).max(0.0);
            let Some(metrics) = compute_scrollbar_thumb(track_h, vp_h, max_y, off_y) else {
                return;
            };

            // Subtle top/bottom fade bars to signal clipped options above or below.
            if metrics.scrolled_above > 2.0 {
                let top_fade = Bounds::new(bounds.origin, size(bounds.size.width, px(8.0)));
                window.paint_quad(fill(top_fade, p.ink.opacity(0.10)));
            }
            if metrics.remaining_below > 2.0 {
                let bot_fade = Bounds::new(
                    point(bounds.origin.x, bounds.bottom() - px(10.0)),
                    size(bounds.size.width, px(10.0)),
                );
                window.paint_quad(fill(bot_fade, p.ink.opacity(0.12)));
            }

            // Neo-Brutalist scrollbar rail + proportional yellow thumb on the right edge.
            let rail_w = 8.0;
            let rail_x = f32::from(bounds.right()) - rail_w - 5.0;
            let rail_y = f32::from(bounds.top()) + 6.0;
            let rail_bounds =
                Bounds::new(point(px(rail_x), px(rail_y)), size(px(rail_w), px(track_h)));
            let mut rail_quad = fill(rail_bounds, p.surface_recessed);
            rail_quad.border_widths = gpui::Edges::all(px(1.5));
            rail_quad.border_color = p.ink;
            rail_quad.corner_radii = Corners::all(px(4.0));
            window.paint_quad(rail_quad);

            let thumb_bounds = Bounds::new(
                point(px(rail_x), px(rail_y + metrics.top)),
                size(px(rail_w), px(metrics.height)),
            );
            let mut thumb_quad = fill(thumb_bounds, p.primary);
            thumb_quad.border_widths = gpui::Edges::all(px(1.5));
            thumb_quad.border_color = p.ink;
            thumb_quad.corner_radii = Corners::all(px(4.0));
            window.paint_quad(thumb_quad);
        },
    )
    .absolute()
    .inset_0()
    .size_full();

    let rail_click_scroll = panel_scroll.clone();
    let rail_hit_area = div()
        .id((id, 9001usize))
        .absolute()
        .top(px(6.0))
        .bottom(px(6.0))
        .right(px(2.0))
        .w(px(15.0))
        .cursor_pointer()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |_editor, ev: &MouseDownEvent, _window, cx| {
                cx.stop_propagation();
                let max_y = f32::from(rail_click_scroll.max_offset().y);
                let vp_bounds = rail_click_scroll.bounds();
                let vp_h = f32::from(vp_bounds.size.height);
                if max_y <= 1.0 || vp_h <= 12.0 {
                    return;
                }
                let track_top = f32::from(vp_bounds.top()) + 6.0;
                let track_h = (vp_h - 12.0).max(1.0);
                let frac = ((f32::from(ev.position.y) - track_top) / track_h).clamp(0.0, 1.0);
                rail_click_scroll.set_offset(point(px(0.0), px(-frac * max_y)));
                cx.notify();
            }),
        );

    let scroll_body = div()
        .id(id)
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .track_scroll(&panel_scroll)
        .pl(px(13.0))
        .pr(px(if show_scroll_ui { 20.0 } else { 13.0 }))
        .py(px(10.0))
        .child(body.w_full().flex().flex_col().gap(px(10.0)));

    let mut body_stage = div()
        .relative()
        .flex_1()
        .min_h_0()
        .flex()
        .flex_col()
        .child(scroll_body)
        .child(scrollbar_canvas);

    if show_scroll_ui {
        body_stage = body_stage.child(rail_hit_area);
    }

    let mut card = div()
        .w(px(POPOVER_W))
        .max_h(px(max_h))
        .overflow_hidden()
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(16.0))
        .shadow(p.shadow_card())
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .flex_shrink_0()
                .px(px(13.0))
                .pt(px(11.0))
                .pb(px(8.0))
                .border_b_2()
                .border_color(p.ink.opacity(0.20))
                .child(popover_header(title, badge, p)),
        )
        .child(body_stage);

    if show_scroll_ui {
        let footer_scroll = panel_scroll.clone();
        let footer_label = if at_bottom {
            "Back to top"
        } else {
            "More options · Scroll"
        };
        let footer_icon = if at_bottom {
            Icon::ChevronUp
        } else {
            Icon::ChevronDown
        };
        card = card.child(
            div()
                .id((id, 9002usize))
                .flex_shrink_0()
                .h(px(28.0))
                .px(px(12.0))
                .border_t_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_center()
                .gap(px(5.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.secondary))
                .on_click(cx.listener(move |_editor, _ev, _window, cx| {
                    let max_y = f32::from(footer_scroll.max_offset().y);
                    if max_y <= 1.0 {
                        return;
                    }
                    let cur_y = f32::from(footer_scroll.offset().y);
                    let remaining = (max_y + cur_y).max(0.0);
                    if remaining <= 6.0 {
                        footer_scroll.set_offset(point(px(0.0), px(0.0)));
                    } else {
                        let vp_h = f32::from(footer_scroll.bounds().size.height).max(160.0);
                        let step = (vp_h * 0.72).max(160.0);
                        let next_y = (cur_y - step).max(-max_y);
                        footer_scroll.set_offset(point(px(0.0), px(next_y)));
                    }
                    cx.notify();
                }))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(footer_label),
                )
                .child(icon(footer_icon, 13.0, p.text_primary)),
        );
    }

    card
}

fn render_pen_popover_card(state: &State, max_h: f32, p: Palette, cx: &mut Context<Editor>) -> Div {
    let ink = &state.ink;
    let width_label = format!("{}pt", format_width(ink.pen_width));
    let op_pct = (ink.pen_opacity * 100.0).round() as u32;
    let hex_label = format_hex(ink.pen_color);
    let active_color_rgb = ink.pen_color & 0x00ff_ffff;
    let current_width = ink.pen_width;
    let dec_width = (current_width - 0.5).max(0.5);
    let inc_width = (current_width + 0.5).min(50.0);

    let body = div()
        .child(
            // Live stroke preview stage using the real Phase 3 geometry engine
            div()
                .h(px(62.0))
                .w_full()
                .flex_shrink_0()
                .rounded(px(11.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .overflow_hidden()
                .relative()
                .child(dot_grid_layer(p.dot, 14.0, 1.1))
                .child(render_live_pen_preview(ink.clone(), p)),
        )
        .child(
            // Pen mode selector: Basic | Pressure | Calligraphy (`INK-01`)
            div().flex().flex_row().gap(px(5.0)).children(
                PenMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                    mode_pill_btn(
                        ("pen-mode", ix),
                        mode.label(),
                        ink.pen_mode == mode,
                        p,
                        cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::PenMode(mode), window, cx);
                        }),
                    )
                }),
            ),
        )
        .child(
            // Opacity stepper (`5%..100%`)
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_row("Opacity", format!("{op_pct}%"), p))
                .child(render_step_bar(
                    "pen-op",
                    &PEN_OPACITY_STOPS,
                    ink.pen_opacity,
                    (ink.pen_opacity - 0.05).max(0.05),
                    (ink.pen_opacity + 0.05).min(1.0),
                    Action::PenOpacity,
                    p,
                    cx,
                )),
        )
        .child(
            // Cursor selector (`Pen | Dot | Circle | Cross`)
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_label("Cursor", p))
                .child(div().flex().flex_row().gap(px(4.0)).children(
                    PenCursor::ALL.into_iter().enumerate().map(|(ix, cursor)| {
                        mode_pill_btn(
                            ("pen-cursor", ix),
                            cursor.label(),
                            ink.pen_cursor == cursor,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::PenCursor(cursor), window, cx);
                            }),
                        )
                    }),
                )),
        )
        .child(popover_divider(p))
        .child(
            // Stroke Size presets + stepped bar
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Stroke Size", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(PEN_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("pen-width-preset", ix),
                                            (current_width - preset).abs() < 0.35,
                                            (preset * 1.15).clamp(3.5, 13.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::Width(preset), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label.clone(), p)),
                        ),
                )
                .child(render_step_bar(
                    "pen-width",
                    &PEN_WIDTH_STOPS,
                    current_width,
                    dec_width,
                    inc_width,
                    Action::Width,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            // Ink Color swatches
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(section_row("Ink Color", hex_label, p))
                .child(render_color_swatches(
                    "pen-color-swatch",
                    &PEN_COLOR_SWATCHES,
                    active_color_rgb,
                    Action::Color,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            // Smoothing (`None | Subtle | Medium | High`)
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_label("Smoothing (One-Euro)", p))
                .child(
                    div().flex().flex_row().gap(px(4.0)).children(
                        SmoothingPreset::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, sm)| {
                                mode_pill_btn(
                                    ("pen-smooth", ix),
                                    sm.label(),
                                    ink.smoothing == sm,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::Smoothing(sm), window, cx);
                                    }),
                                )
                            }),
                    ),
                ),
        )
        .child(
            // Pressure Curve & Contrast Strength (`INK-04`)
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_label("Pressure Curve & Contrast", p))
                .child(div().flex().flex_row().gap(px(4.0)).children(
                    PressureCurve::ALL.into_iter().enumerate().map(|(ix, cv)| {
                        mode_pill_btn(
                            ("pen-curve", ix),
                            cv.label(),
                            ink.pressure_curve == cv,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::PressureCurve(cv), window, cx);
                            }),
                        )
                    }),
                ))
                .child(
                    div().flex().flex_row().gap(px(4.0)).children(
                        PressureStrength::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, st)| {
                                mode_pill_btn(
                                    ("pen-strength", ix),
                                    st.label(),
                                    ink.pressure_strength == st,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::PressureStrength(st), window, cx);
                                    }),
                                )
                            }),
                    ),
                ),
        )
        .child(
            // Feature & Input toggles (`INK-04`, `INK-05`, `INP-01`, `INP-03`)
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(toggle_row(
                    "pen-toggle-hold-shape",
                    "Hold to Shape",
                    ink.hold_to_shape,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHoldToShape, window, cx);
                    }),
                ))
                .child(toggle_row(
                    "pen-toggle-mouse-pressure",
                    "Mouse Velocity Pressure",
                    ink.mouse_pressure_simulation,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleMousePressureSim, window, cx);
                    }),
                ))
                .child(toggle_row(
                    "pen-toggle-stylus-eraser",
                    "Stylus Tail Eraser",
                    state.input_settings.stylus_inverted_eraser_enabled,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleStylusEraser, window, cx);
                    }),
                ))
                .child(toggle_row(
                    "pen-toggle-palm",
                    "Palm Rejection",
                    state.input_settings.palm_rejection_enabled,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TogglePalmRejection, window, cx);
                    }),
                ))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Spacebar Pan", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .w(px(132.0))
                                .child(mode_pill_btn(
                                    ("spacebar-mode", 0),
                                    SpacebarBehavior::TogglePan.label(),
                                    state.input_settings.spacebar_behavior
                                        == SpacebarBehavior::TogglePan,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::SpacebarBehavior(SpacebarBehavior::TogglePan),
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .child(mode_pill_btn(
                                    ("spacebar-mode", 1),
                                    SpacebarBehavior::HoldHand.label(),
                                    state.input_settings.spacebar_behavior
                                        == SpacebarBehavior::HoldHand,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::SpacebarBehavior(SpacebarBehavior::HoldHand),
                                            window,
                                            cx,
                                        );
                                    }),
                                )),
                        ),
                ),
        );

    popover_card(
        "pen-config-popover",
        "Freehand Pen (P)",
        width_label,
        max_h,
        PEN_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn render_highlighter_popover_card(
    state: &State,
    max_h: f32,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let ink = &state.ink;
    let width_label = format!("{}pt", format_width(ink.highlighter_width));
    let op_pct = (ink.highlighter_opacity * 100.0).round() as u32;
    let badge = format!("{width_label} · {op_pct}%");
    let hex_label = format_hex(ink.highlighter_color);
    let active_rgb = ink.highlighter_color & 0x00ff_ffff;
    let dark_paper = state.tint.is_dark();

    let body = div()
        .child(
            div()
                .h(px(62.0))
                .w_full()
                .flex_shrink_0()
                .rounded(px(11.0))
                .border_2()
                .border_color(p.ink)
                .bg(if dark_paper {
                    rgb(0x18191e).into()
                } else {
                    p.surface_elevated
                })
                .overflow_hidden()
                .relative()
                .child(dot_grid_layer(p.dot, 14.0, 1.1))
                .child(render_live_highlighter_preview(ink.clone(), dark_paper)),
        )
        .child(
            // Tip shapes (`Round | Chisel | Rect`) (`INK-06`)
            div().flex().flex_row().gap(px(5.0)).children(
                HighlighterTip::ALL
                    .into_iter()
                    .enumerate()
                    .map(|(ix, tip)| {
                        mode_pill_btn(
                            ("hl-tip", ix),
                            tip.label(),
                            ink.highlighter_tip == tip,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::HighlighterTip(tip), window, cx);
                            }),
                        )
                    }),
            ),
        )
        .child(popover_divider(p))
        .child(
            // Width presets + stepped bar
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Width", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(HL_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("hl-width-preset", ix),
                                            (ink.highlighter_width - preset).abs() < 1.0,
                                            (preset * 0.28).clamp(5.0, 14.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::HighlighterWidth(preset),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label, p)),
                        ),
                )
                .child(render_step_bar(
                    "hl-width",
                    &HL_WIDTH_STOPS,
                    ink.highlighter_width,
                    (ink.highlighter_width - 2.0).max(2.0),
                    (ink.highlighter_width + 2.0).min(100.0),
                    Action::HighlighterWidth,
                    p,
                    cx,
                )),
        )
        .child(
            // Opacity presets + stepped bar
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(5.0))
                        .child(section_label("Opacity", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(HL_OPACITY_PRESETS.into_iter().enumerate().map(
                                    |(ix, op)| {
                                        let active = (ink.highlighter_opacity - op).abs() < 0.04;
                                        let pct = (op * 100.0).round() as u32;
                                        div()
                                            .id(("hl-op-preset", ix))
                                            .h(px(22.0))
                                            .px(px(6.0))
                                            .rounded(px(7.0))
                                            .border_2()
                                            .border_color(p.ink)
                                            .bg(if active {
                                                p.primary
                                            } else {
                                                p.surface_elevated
                                            })
                                            .text_color(if active {
                                                p.primary_fg
                                            } else {
                                                p.text_primary
                                            })
                                            .font_family(FONT_MONO)
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::HighlighterOpacity(op),
                                                        window,
                                                        cx,
                                                    );
                                                },
                                            ))
                                            .child(format!("{pct}%"))
                                    },
                                ))
                                .child(mono_badge(format!("{op_pct}%"), p)),
                        ),
                )
                .child(render_step_bar(
                    "hl-op",
                    &HL_OPACITY_STOPS,
                    ink.highlighter_opacity,
                    (ink.highlighter_opacity - 0.05).max(0.10),
                    (ink.highlighter_opacity + 0.05).min(0.90),
                    Action::HighlighterOpacity,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            // Tint Color swatches
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(section_row("Tint Color", hex_label, p))
                .child(render_color_swatches(
                    "hl-color-swatch",
                    &HL_COLOR_SWATCHES,
                    active_rgb,
                    Action::HighlighterColor,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            // Blend mode & cursor & toggles
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Blend Layer", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .w(px(148.0))
                                .child(mode_pill_btn(
                                    ("hl-blend", 0),
                                    HighlighterBlendMode::Multiply.label(),
                                    ink.highlighter_blend_mode == HighlighterBlendMode::Multiply,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::HighlighterBlend(
                                                HighlighterBlendMode::Multiply,
                                            ),
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .child(mode_pill_btn(
                                    ("hl-blend", 1),
                                    HighlighterBlendMode::SourceOver.label(),
                                    ink.highlighter_blend_mode == HighlighterBlendMode::SourceOver,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::HighlighterBlend(
                                                HighlighterBlendMode::SourceOver,
                                            ),
                                            window,
                                            cx,
                                        );
                                    }),
                                )),
                        ),
                )
                .child(section_label("Cursor", p))
                .child(
                    div().flex().flex_row().gap(px(3.0)).children(
                        HighlighterCursor::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, c)| {
                                mode_pill_btn(
                                    ("hl-cursor", ix),
                                    c.label(),
                                    ink.highlighter_cursor == c,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::HighlighterCursor(c), window, cx);
                                    }),
                                )
                            }),
                    ),
                )
                .child(toggle_row(
                    "hl-toggle-pressure",
                    "Pressure Sensitivity",
                    ink.highlighter_pressure_enabled,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHighlighterPressure, window, cx);
                    }),
                ))
                .child(toggle_row(
                    "hl-toggle-straight",
                    "Draw Straight Line (or Shift)",
                    ink.highlighter_straight_line,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHighlighterStraight, window, cx);
                    }),
                )),
        );

    popover_card(
        "highlighter-config-popover",
        "Highlighter (M)",
        badge,
        max_h,
        HL_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn render_eraser_popover_card(
    state: &State,
    max_h: f32,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let ink = &state.ink;
    let width_label = format!("{}pt", format_width(ink.eraser_width));

    let body = div()
        .child(
            div()
                .h(px(62.0))
                .w_full()
                .flex_shrink_0()
                .rounded(px(11.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .overflow_hidden()
                .relative()
                .child(dot_grid_layer(p.dot, 14.0, 1.1))
                .child(render_eraser_preview(ink.eraser_width, p)),
        )
        .child(
            // 3 modes: Stroke | Object | Pixel (`INK-07`)
            div().flex().flex_row().gap(px(5.0)).children(
                EraserMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                    mode_pill_btn(
                        ("eraser-mode", ix),
                        mode.label(),
                        ink.eraser_mode == mode,
                        p,
                        cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::EraserMode(mode), window, cx);
                        }),
                    )
                }),
            ),
        )
        .child(popover_divider(p))
        .child(
            // Eraser Size presets + stepped bar
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Eraser Size", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(5.0))
                                .children(ERASER_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("eraser-width-preset", ix),
                                            (ink.eraser_width - preset).abs() < 1.5,
                                            (preset * 0.28).clamp(5.0, 13.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::EraserWidth(preset), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label.clone(), p)),
                        ),
                )
                .child(render_step_bar(
                    "eraser-width",
                    &ERASER_WIDTH_STOPS,
                    ink.eraser_width,
                    (ink.eraser_width - 4.0).max(6.0),
                    (ink.eraser_width + 4.0).min(100.0),
                    Action::EraserWidth,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_label("Cursor", p))
                .child(div().flex().flex_row().gap(px(4.0)).children(
                    EraserCursor::ALL.into_iter().enumerate().map(|(ix, c)| {
                        mode_pill_btn(
                            ("eraser-cursor", ix),
                            c.label(),
                            ink.eraser_cursor == c,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::EraserCursor(c), window, cx);
                            }),
                        )
                    }),
                )),
        );

    popover_card(
        "eraser-config-popover",
        "Smart Eraser (E)",
        width_label,
        max_h,
        ERASER_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn popover_header(title: &'static str, badge: String, p: Palette) -> Div {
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
                .child(title),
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
                .child(badge),
        )
}

fn section_label(label: &'static str, p: Palette) -> Div {
    div()
        .text_size(px(11.5))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(p.text_primary)
        .child(label)
}

fn section_row(label: &'static str, badge: String, p: Palette) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .child(section_label(label, p))
        .child(mono_badge(badge, p))
}

fn mono_badge(text: String, p: Palette) -> Div {
    div()
        .h(px(22.0))
        .min_w(px(44.0))
        .px(px(7.0))
        .rounded(px(7.0))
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
        .child(text)
}

fn mode_pill_btn(
    id: (&'static str, usize),
    label: &'static str,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .h(px(28.0))
        .px(px(4.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(if active {
            p.primary
        } else {
            p.surface_elevated
        })
        .shadow(if active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .font_family(FONT_MONO)
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(if active { p.primary_fg } else { p.text_primary })
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(label)
}

fn size_dot_btn(
    id: (&'static str, usize),
    active: bool,
    dot_size: f32,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let dot_bg = if active { p.primary_fg } else { p.text_primary };
    div()
        .id(id)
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
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(div().size(px(dot_size)).rounded_full().bg(dot_bg))
}

fn toggle_row(
    id: &'static str,
    label: &'static str,
    on: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(28.0))
        .px(px(8.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .cursor_pointer()
        .hover(move |s| s.bg(p.surface_hover))
        .on_click(on_click)
        .child(
            div()
                .text_size(px(11.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.text_primary)
                .child(label),
        )
        .child(
            div()
                .px(px(7.0))
                .py(px(1.5))
                .rounded_full()
                .border_2()
                .border_color(p.ink)
                .bg(if on { p.tile_5 } else { p.surface_recessed })
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(if on { p.tile_ink } else { p.text_secondary })
                .child(if on { "ON" } else { "OFF" }),
        )
}

#[allow(clippy::too_many_arguments)]
fn render_step_bar(
    prefix: &'static str,
    stops: &[f32],
    current: f32,
    dec_val: f32,
    inc_val: f32,
    make_action: fn(f32) -> Action,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let mut closest_ix = 0;
    let mut best_dist = f32::MAX;
    for (ix, &stop) in stops.iter().enumerate() {
        let d = (current - stop).abs();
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
                .id((prefix, 100usize))
                .size(px(24.0))
                .flex_shrink_0()
                .rounded(px(7.0))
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
                    editor.act(make_action(dec_val), window, cx);
                }))
                .child(icon(Icon::Minus, 12.0, p.text_primary)),
        )
        .child(
            div()
                .flex_1()
                .h(px(18.0))
                .px(px(3.0))
                .py(px(2.5))
                .rounded_full()
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(2.0))
                .children(stops.iter().copied().enumerate().map(|(ix, stop)| {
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
                        .id((prefix, ix))
                        .flex_1()
                        .h_full()
                        .rounded_full()
                        .bg(seg_bg)
                        .when(is_thumb, |el| el.border_1().border_color(p.ink))
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.primary))
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(make_action(stop), window, cx);
                        }))
                })),
        )
        .child(
            div()
                .id((prefix, 101usize))
                .size(px(24.0))
                .flex_shrink_0()
                .rounded(px(7.0))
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
                    editor.act(make_action(inc_val), window, cx);
                }))
                .child(icon(Icon::Plus, 12.0, p.text_primary)),
        )
}

fn render_color_swatches(
    id_prefix: &'static str,
    swatches: &[u32],
    active_rgb: u32,
    make_action: fn(u32) -> Action,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(4.0))
        .children(swatches.iter().copied().enumerate().map(|(ix, swatch)| {
            let active = active_rgb == swatch;
            div()
                .id((id_prefix, ix))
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
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(make_action(swatch), window, cx);
                }))
                .child(
                    div()
                        .size(px(22.0))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(swatch))
                        .shadow(p.shadow_ctrl_sm()),
                )
        }))
}

fn sample_preview_wave(w: f32, h: f32, amplitude: f32) -> Vec<StrokePoint> {
    (0..=32)
        .map(|i| {
            let t = i as f32 / 32.0;
            StrokePoint::new(
                w * (0.10 + 0.80 * t),
                h * 0.50 + amplitude * (2.0 * PI * t).sin(),
                0.15 + 0.80 * (PI * t).sin(),
            )
        })
        .collect()
}

fn render_live_pen_preview(settings: InkSettings, p: Palette) -> impl IntoElement {
    let preview_width = (18.0 * (1.0 + settings.pen_width / 10.0).ln()) / (1.0_f32 + 5.0).ln();
    let preview_width = preview_width.clamp(1.2, 18.0);
    let needs_halo = !p.dark && (settings.pen_color & 0x00ff_ffff) == 0xffffff;

    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let pts = sample_preview_wave(w, h, h * 0.22);
            if needs_halo {
                let halo_cmds = build_pen_outline(
                    &pts,
                    settings.pen_mode,
                    preview_width + 2.5,
                    settings.pressure_curve,
                    settings.pressure_strength,
                );
                if let Some(path) = build_gpui_path(&halo_cmds, bounds.origin, 1.0) {
                    window.paint_path(path, p.ink);
                }
            }
            let cmds = build_pen_outline(
                &pts,
                settings.pen_mode,
                preview_width,
                settings.pressure_curve,
                settings.pressure_strength,
            );
            if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                window.paint_path(
                    path,
                    color_with_opacity(settings.pen_color, settings.pen_opacity),
                );
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn render_live_highlighter_preview(settings: InkSettings, dark_paper: bool) -> impl IntoElement {
    let preview_width =
        (30.0 * (1.0 + settings.highlighter_width / 24.0).ln()) / (1.0_f32 + 100.0 / 24.0).ln();
    let preview_width = preview_width.clamp(4.0, 32.0);

    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let amp = if settings.highlighter_straight_line {
                0.0
            } else {
                h * 0.12
            };
            let pts = sample_preview_wave(w, h, amp);
            let cmds = build_highlighter_outline(
                &pts,
                preview_width,
                settings.highlighter_tip,
                settings.pressure_curve,
                settings.highlighter_pressure_enabled,
                settings.pressure_strength,
            );
            if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                let color = resolve_gpui_highlighter_rgba(
                    settings.highlighter_color,
                    settings.highlighter_opacity,
                    dark_paper,
                    settings.highlighter_blend_mode,
                );
                window.paint_path(path, color);
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn render_eraser_preview(eraser_width: f32, p: Palette) -> impl IntoElement {
    let r = (eraser_width * 0.42).clamp(5.0, 24.0);
    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            // Dashed ink line underneath.
            let mut dash = PathBuilder::default()
                .with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: 3.5,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    miter_limit: 4.0,
                }))
                .dash_array(&[px(5.0), px(5.0)]);
            dash.move_to(point(px(ox + w * 0.14), px(oy + h * 0.62)));
            dash.cubic_bezier_to(
                point(px(ox + w * 0.86), px(oy + h * 0.50)),
                point(px(ox + w * 0.36), px(oy + h * 0.96)),
                point(px(ox + w * 0.64), px(oy + h * 0.18)),
            );
            if let Ok(path) = dash.build() {
                window.paint_path(path, p.text_secondary.opacity(0.45));
            }

            // Red translucent eraser circle.
            const K: f32 = 0.552_284_8;
            let cx = ox + w * 0.5;
            let cy = oy + h * 0.5;
            let trace_circle = |b: &mut PathBuilder| {
                b.move_to(point(px(cx), px(cy - r)));
                b.cubic_bezier_to(
                    point(px(cx + r), px(cy)),
                    point(px(cx + r * K), px(cy - r)),
                    point(px(cx + r), px(cy - r * K)),
                );
                b.cubic_bezier_to(
                    point(px(cx), px(cy + r)),
                    point(px(cx + r), px(cy + r * K)),
                    point(px(cx + r * K), px(cy + r)),
                );
                b.cubic_bezier_to(
                    point(px(cx - r), px(cy)),
                    point(px(cx - r * K), px(cy + r)),
                    point(px(cx - r), px(cy + r * K)),
                );
                b.cubic_bezier_to(
                    point(px(cx), px(cy - r)),
                    point(px(cx - r), px(cy - r * K)),
                    point(px(cx - r * K), px(cy - r)),
                );
                b.close();
            };

            let mut fill_b = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
                fill_rule: FillRule::NonZero,
            }));
            trace_circle(&mut fill_b);
            if let Ok(path) = fill_b.build() {
                window.paint_path(path, rgba(0xef44442e));
            }

            let mut stroke_b =
                PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: 1.8,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    miter_limit: 4.0,
                }));
            trace_circle(&mut stroke_b);
            if let Ok(path) = stroke_b.build() {
                window.paint_path(path, rgb(0xef4444));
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

#[cfg(test)]
mod tests {
    use super::{
        ERASER_POPOVER_EST_HEIGHT, HL_POPOVER_EST_HEIGHT, PEN_POPOVER_EST_HEIGHT,
        compute_scrollbar_thumb, popover_needs_scroll_cue,
    };
    use gpui::ScrollHandle;

    #[test]
    fn scrollbar_thumb_tracks_offset_and_hides_when_content_fits() {
        assert_eq!(compute_scrollbar_thumb(300.0, 300.0, 0.0, 0.0), None);
        assert_eq!(compute_scrollbar_thumb(300.0, 300.0, 0.5, 0.0), None);

        let top = compute_scrollbar_thumb(300.0, 300.0, 300.0, 0.0).unwrap();
        assert!((top.top - 0.0).abs() < 1e-4);
        assert!((top.height - 150.0).abs() < 1e-3);
        assert!((top.remaining_below - 300.0).abs() < 1e-3);
        assert!((top.scrolled_above - 0.0).abs() < 1e-3);

        let mid = compute_scrollbar_thumb(300.0, 300.0, 300.0, -150.0).unwrap();
        assert!((mid.top - 75.0).abs() < 1e-3);
        assert!((mid.remaining_below - 150.0).abs() < 1e-3);

        let bot = compute_scrollbar_thumb(300.0, 300.0, 300.0, -300.0).unwrap();
        assert!((bot.top - 150.0).abs() < 1e-3);
        assert!((bot.remaining_below - 0.0).abs() < 1e-3);
    }

    #[test]
    fn popover_scroll_cue_shows_for_clipped_pen_at_1366x850_and_800x600() {
        let handle = ScrollHandle::new();
        // 1366x850 -> max_card_h = 850 - 148 = 702
        let h_1366 = 850.0 - 148.0;
        assert!(popover_needs_scroll_cue(
            &handle,
            h_1366,
            PEN_POPOVER_EST_HEIGHT
        ));
        assert!(!popover_needs_scroll_cue(
            &handle,
            h_1366,
            HL_POPOVER_EST_HEIGHT
        ));
        assert!(!popover_needs_scroll_cue(
            &handle,
            h_1366,
            ERASER_POPOVER_EST_HEIGHT
        ));

        // 800x600 -> max_card_h = 600 - 196 = 404
        let h_800 = 600.0 - 196.0;
        assert!(popover_needs_scroll_cue(
            &handle,
            h_800,
            PEN_POPOVER_EST_HEIGHT
        ));
        assert!(popover_needs_scroll_cue(
            &handle,
            h_800,
            HL_POPOVER_EST_HEIGHT
        ));
        assert!(!popover_needs_scroll_cue(
            &handle,
            h_800,
            ERASER_POPOVER_EST_HEIGHT
        ));
    }
}
