use crate::app::{Action, Editor, State};
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, div, px};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, SIDEBAR_W};

pub fn render_history(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let left_offset = if state.sidebar {
        SIDEBAR_W + 16.0
    } else {
        16.0
    };

    div()
        .absolute()
        .bottom(px(16.0))
        .left(px(left_offset))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(13.0))
        .shadow(p.shadow_card_sm())
        .p(px(5.0))
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .occlude()
        .child(history_btn(
            "history-undo",
            Icon::Undo2,
            state.can_undo,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::Undo, window, cx);
            }),
        ))
        .child(history_btn(
            "history-redo",
            Icon::Redo2,
            state.can_redo,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::Redo, window, cx);
            }),
        ))
}

fn history_btn(
    id: &'static str,
    which: Icon,
    enabled: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(32.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .items_center()
        .justify_center()
        .child(icon(which, 16.0, p.text_primary));

    if enabled {
        base.shadow(p.shadow_ctrl_sm())
            .cursor_pointer()
            .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
            .on_click(on_click)
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

pub fn render_zoom(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let zoom_pct = (state.zoom * 100.0).round().clamp(1.0, 9999.0) as u32;
    let zoom_label = format!("{zoom_pct}%");
    let view_open = state.view_menu;
    let view_bg = if view_open {
        p.primary
    } else {
        p.surface_elevated
    };
    let view_fg = if view_open {
        p.primary_fg
    } else {
        p.text_primary
    };
    let view_chevron = if view_open {
        Icon::ChevronDown
    } else {
        Icon::ChevronUp
    };

    div()
        .absolute()
        .bottom(px(16.0))
        .right(px(16.0))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(13.0))
        .shadow(p.shadow_card_sm())
        .p(px(5.0))
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .occlude()
        .child(
            div()
                .id("zoom-out-btn")
                .size(px(30.0))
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
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ZoomOut, window, cx);
                }))
                .child(icon(Icon::ZoomOut, 15.0, p.text_primary)),
        )
        .child(
            div()
                .id("zoom-readout-fit")
                .h(px(30.0))
                .min_w(px(54.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .text_color(p.text_primary)
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.primary).text_color(p.primary_fg))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::Fit, window, cx);
                }))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(12.0))
                        .font_weight(FontWeight::BOLD)
                        .whitespace_nowrap()
                        .child(zoom_label),
                ),
        )
        .child(
            div()
                .id("zoom-in-btn")
                .size(px(30.0))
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
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ZoomIn, window, cx);
                }))
                .child(icon(Icon::ZoomIn, 15.0, p.text_primary)),
        )
        .child(
            div()
                .id("zoom-fit-btn")
                .h(px(30.0))
                .px(px(9.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.secondary)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.primary).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::Fit, window, cx);
                }))
                .child(icon(Icon::Maximize2, 13.0, p.secondary_fg))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.secondary_fg)
                        .whitespace_nowrap()
                        .child("Fit"),
                ),
        )
        .child(div().w(px(2.0)).h(px(18.0)).bg(p.ink).opacity(0.32))
        .child(
            div()
                .id("zoom-view-menu-btn")
                .h(px(30.0))
                .px(px(9.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(view_bg)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .cursor_pointer()
                .hover(move |s| {
                    s.bg(if view_open { p.tile_2 } else { p.surface_hover })
                        .shadow(p.shadow_ctrl())
                })
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ViewMenu, window, cx);
                }))
                .child(icon(Icon::SlidersHorizontal, 13.0, view_fg))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(view_fg)
                        .whitespace_nowrap()
                        .child("View"),
                )
                .child(icon(view_chevron, 12.0, view_fg)),
        )
}
