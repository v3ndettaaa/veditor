use crate::app::{Action, Editor, State};
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, div, px};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, HEADER_H, Palette};

pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let sidebar_open = state.sidebar;
    let has_doc = !state.title.trim().is_empty() || state.pages > 0;
    let doc_label = if state.title.trim().is_empty() {
        "No PDF Open".to_string()
    } else {
        state.title.clone()
    };

    let sidebar_bg = if state.sidebar {
        p.secondary
    } else {
        p.surface_elevated
    };
    let sidebar_fg = if state.sidebar {
        p.secondary_fg
    } else {
        p.text_primary
    };

    let tab_bg = if has_doc {
        p.secondary
    } else {
        p.surface_recessed
    };
    let tab_fg = if has_doc {
        p.secondary_fg
    } else {
        p.text_secondary
    };

    let status_bg = if state.dirty {
        p.tile_6
    } else {
        p.surface_recessed
    };
    let status_fg = if state.dirty {
        p.tile_ink
    } else {
        p.text_secondary
    };
    let status_dot = if state.dirty { p.ink } else { p.tile_1 };
    let status_text = if state.dirty {
        "In-Memory · Modified"
    } else {
        "In-Memory Only"
    };

    let theme_icon = if state.dark { Icon::Sun } else { Icon::Moon };

    div()
        .absolute()
        .top_0()
        .left_0()
        .right_0()
        .h(px(HEADER_H))
        .bg(p.surface)
        .border_b_2()
        .border_color(p.ink)
        .px(px(10.0))
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(10.0))
        .occlude()
        .child(
            // Left cluster: sidebar toggle, brand mark, active document pill, Open PDF CTA
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .min_w(px(0.0))
                .flex_1()
                .child(
                    div()
                        .id("header-sidebar-toggle")
                        .size(px(32.0))
                        .flex_shrink_0()
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(sidebar_bg)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover(move |s| {
                            s.bg(if sidebar_open {
                                p.tile_2
                            } else {
                                p.surface_hover
                            })
                            .shadow(p.shadow_ctrl())
                        })
                        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Sidebar, window, cx);
                        }))
                        .child(icon(Icon::PanelLeft, 16.0, sidebar_fg)),
                )
                .child(
                    // Brand frame + wordmark
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .flex_shrink_0()
                        .px(px(2.0))
                        .child(
                            div()
                                .size(px(30.0))
                                .rounded(px(9.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(icon(Icon::BrandV, 16.0, p.tile_ink)),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(1.0))
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(14.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .line_height(px(16.0))
                                        .child("veditor"),
                                )
                                .child(div().h(px(2.5)).w_full().bg(p.accent_shadow)),
                        ),
                )
                .child(
                    // Active document tab pill
                    div()
                        .h(px(32.0))
                        .max_w(px(280.0))
                        .min_w(px(110.0))
                        .px(px(10.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(tab_bg)
                        .when(has_doc, |el| el.shadow(p.shadow_ctrl()))
                        .when(!has_doc, |el| el.shadow(p.shadow_ctrl_sm()))
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(7.0))
                        .child(icon(Icon::FileText, 14.0, tab_fg))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .truncate()
                                .font_family(FONT_MONO)
                                .text_size(px(12.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(tab_fg)
                                .child(doc_label),
                        )
                        .when(state.dirty, |el| {
                            el.child(
                                div()
                                    .size(px(8.0))
                                    .flex_shrink_0()
                                    .rounded_full()
                                    .bg(p.tile_6)
                                    .border_1()
                                    .border_color(p.ink),
                            )
                        }),
                )
                .child(
                    // Primary Open PDF button (signature mint-green Neo-Brutalist tile)
                    div()
                        .id("header-open-pdf")
                        .h(px(32.0))
                        .flex_shrink_0()
                        .px(px(11.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.tile_5)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                        .active(move |s| s.shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Open, window, cx);
                        }))
                        .child(icon(Icon::FolderOpen, 15.0, p.tile_ink))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(12.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .whitespace_nowrap()
                                .child("Open PDF"),
                        ),
                ),
        )
        .child(
            // Right cluster: honest in-memory-only status badge + theme toggle
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .flex_shrink_0()
                .child(
                    div()
                        .h(px(28.0))
                        .px(px(10.0))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(status_bg)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            div()
                                .size(px(7.0))
                                .rounded_full()
                                .bg(status_dot)
                                .border_1()
                                .border_color(p.ink),
                        )
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(status_fg)
                                .whitespace_nowrap()
                                .child(status_text),
                        ),
                )
                .child(div().w(px(2.0)).h(px(20.0)).bg(p.ink).opacity(0.45))
                .child(
                    div()
                        .id("header-theme-toggle")
                        .size(px(32.0))
                        .rounded(px(9.0))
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
                            editor.act(Action::Theme, window, cx);
                        }))
                        .child(icon(theme_icon, 16.0, p.text_primary)),
                ),
        )
}
