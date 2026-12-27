use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use crate::app::{Action, Editor, State};
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, ObjectFit, RenderImage, div, img, px, rgb, uniform_list};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, HEADER_H, Palette, SIDEBAR_W, dot_grid_layer};

const THUMB_ROW_H: f32 = 196.0;

/// Include the partially visible rows and a row of overscan on each side.
pub fn thumbnail_pages(state: &State, height: f32) -> Range<usize> {
    let offset = state.sidebar_scroll.0.borrow().base_handle.offset();
    let row = (-f32::from(offset.y) / THUMB_ROW_H).floor() as usize;
    let end = row + (height / THUMB_ROW_H).ceil() as usize + 2;
    row.saturating_sub(1) * 2..(end * 2).min(state.pages)
}

pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let total_pages = state.pages;
    let current_page = if total_pages > 0 {
        state.page.min(total_pages - 1)
    } else {
        0
    };
    let has_prev = total_pages > 0 && current_page > 0;
    let has_next = total_pages > 0 && current_page + 1 < total_pages;

    let page_counter = if total_pages > 0 {
        format!("{} / {}", current_page + 1, total_pages)
    } else {
        "0 / 0".to_string()
    };

    let thumb_map: HashMap<usize, Arc<RenderImage>> = state
        .thumbnails
        .iter()
        .map(|(page_ix, image)| (*page_ix, Arc::clone(image)))
        .collect();

    div()
        .absolute()
        .top(px(HEADER_H))
        .left_0()
        .bottom_0()
        .w(px(SIDEBAR_W))
        .bg(p.surface)
        .border_r_2()
        .border_color(p.ink)
        .flex()
        .flex_col()
        .occlude()
        .child(
            // Sidebar header: Pages title + count badge + close button + fast pager strip
            div()
                .px(px(12.0))
                .pt(px(12.0))
                .pb(px(10.0))
                .border_b_2()
                .border_color(p.ink)
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(8.0))
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(13.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("Pages"),
                                )
                                .child(
                                    div()
                                        .px(px(8.0))
                                        .py(px(1.5))
                                        .rounded_full()
                                        .border_2()
                                        .border_color(p.ink)
                                        .bg(p.tile_2)
                                        .font_family(FONT_MONO)
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child(total_pages.to_string()),
                                ),
                        )
                        .child(
                            div()
                                .id("sidebar-close")
                                .size(px(28.0))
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
                                .active(move |s| {
                                    s.bg(p.surface_active).shadow(p.shadow_ctrl_press())
                                })
                                .on_click(cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::Sidebar, window, cx);
                                }))
                                .child(icon(Icon::X, 14.0, p.text_primary)),
                        ),
                )
                .child(
                    // Fast page jump strip for efficient navigation in large PDFs
                    div()
                        .p(px(4.0))
                        .rounded(px(11.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_recessed)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(4.0))
                        .child(nav_btn(
                            "sidebar-first-page",
                            Icon::ChevronsLeft,
                            has_prev,
                            0,
                            p,
                            cx,
                        ))
                        .child(nav_btn(
                            "sidebar-prev-page",
                            Icon::ChevronLeft,
                            has_prev,
                            current_page.saturating_sub(1),
                            p,
                            cx,
                        ))
                        .child(
                            div()
                                .flex_1()
                                .h(px(26.0))
                                .px(px(6.0))
                                .rounded(px(7.0))
                                .border_1()
                                .border_color(p.ink)
                                .bg(p.surface_elevated)
                                .flex()
                                .items_center()
                                .justify_center()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .whitespace_nowrap()
                                .child(page_counter),
                        )
                        .child(nav_btn(
                            "sidebar-next-page",
                            Icon::ChevronRight,
                            has_next,
                            (current_page + 1).min(total_pages.saturating_sub(1)),
                            p,
                            cx,
                        ))
                        .child(nav_btn(
                            "sidebar-last-page",
                            Icon::ChevronsRight,
                            has_next,
                            total_pages.saturating_sub(1),
                            p,
                            cx,
                        )),
                ),
        )
        .child(
            // Virtualized 2-column page thumbnail grid (O(1) per frame for large documents)
            div()
                .flex_1()
                .min_h(px(0.0))
                .w_full()
                .overflow_hidden()
                .px(px(10.0))
                .pt(px(10.0))
                .pb(px(10.0))
                .when(total_pages == 0, |el| el.child(render_empty_state(p, cx)))
                .when(total_pages > 0, |el| {
                    let row_count = total_pages.div_ceil(2);
                    el.child(
                        uniform_list(
                            "sidebar-pages-list",
                            row_count,
                            cx.processor(move |_editor, range: Range<usize>, _window, cx| {
                                range
                                    .map(|row_ix| {
                                        let left_ix = row_ix * 2;
                                        let right_ix = left_ix + 1;

                                        let mut row = div()
                                            .h(px(THUMB_ROW_H))
                                            .pb(px(10.0))
                                            .w_full()
                                            .flex()
                                            .flex_row()
                                            .gap(px(10.0))
                                            .child(render_page_card(
                                                left_ix,
                                                left_ix == current_page,
                                                thumb_map.get(&left_ix).cloned(),
                                                p,
                                                cx,
                                            ));

                                        if right_ix < total_pages {
                                            row = row.child(render_page_card(
                                                right_ix,
                                                right_ix == current_page,
                                                thumb_map.get(&right_ix).cloned(),
                                                p,
                                                cx,
                                            ));
                                        } else {
                                            row = row.child(div().flex_1().h_full());
                                        }

                                        row
                                    })
                                    .collect::<Vec<Div>>()
                            }),
                        )
                        .track_scroll(&state.sidebar_scroll)
                        .size_full(),
                    )
                }),
        )
}

fn nav_btn(
    id: &'static str,
    which: Icon,
    enabled: bool,
    target_page: usize,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(26.0))
        .flex_shrink_0()
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .items_center()
        .justify_center()
        .child(icon(which, 14.0, p.text_primary));

    if enabled {
        base.shadow(p.shadow_ctrl_sm())
            .cursor_pointer()
            .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::Page(target_page), window, cx);
            }))
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn render_page_card(
    page_ix: usize,
    active: bool,
    thumb: Option<Arc<RenderImage>>,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let card_bg = if active {
        p.secondary
    } else {
        p.surface_elevated
    };
    let label_fg = if active {
        p.secondary_fg
    } else {
        p.text_primary
    };
    let hover_bg = if active { p.secondary } else { p.surface_hover };

    let has_thumb = thumb.is_some();

    div()
        .id(("sidebar-page-card", page_ix))
        .flex_1()
        .h_full()
        .p(px(6.0))
        .rounded(px(11.0))
        .border_2()
        .border_color(p.ink)
        .bg(card_bg)
        .when(active, |el| el.shadow(p.shadow_ctrl_sm()))
        .flex()
        .flex_col()
        .gap(px(6.0))
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::Page(page_ix), window, cx);
        }))
        .child(
            // Page thumbnail frame (real RenderImage when provided, dot-backed paper sheet placeholder otherwise)
            div()
                .flex_1()
                .min_h(px(0.0))
                .w_full()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(if has_thumb {
                    rgb(0xffffff).into()
                } else {
                    p.placeholder_paper
                })
                .overflow_hidden()
                .relative()
                .flex()
                .items_center()
                .justify_center()
                .when_some(thumb, |el, image| {
                    el.child(img(image).size_full().object_fit(ObjectFit::Contain))
                })
                .when(!has_thumb, |el| {
                    el.child(dot_grid_layer(p.placeholder_dot, 12.0, 1.0))
                        .child(
                            div()
                                .size_full()
                                .p(px(10.0))
                                .flex()
                                .flex_col()
                                .justify_between()
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .h(px(4.0))
                                                .w(px(52.0))
                                                .rounded_full()
                                                .bg(p.placeholder_line),
                                        )
                                        .child(
                                            div()
                                                .h(px(4.0))
                                                .w_full()
                                                .rounded_full()
                                                .bg(p.placeholder_line),
                                        )
                                        .child(
                                            div()
                                                .h(px(4.0))
                                                .w(px(74.0))
                                                .rounded_full()
                                                .bg(p.placeholder_line),
                                        ),
                                )
                                .child(
                                    div()
                                        .self_center()
                                        .px(px(7.0))
                                        .py(px(2.0))
                                        .rounded(px(6.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(p.tile_1)
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child(format!("P.{}", page_ix + 1)),
                                ),
                        )
                }),
        )
        .child(
            // Footer label row (`● 1` for active page, `2` for others)
            div()
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .px(px(2.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(5.0))
                        .when(active, |el| {
                            el.child(div().size(px(6.0)).rounded_full().bg(label_fg))
                        })
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(if active {
                                    FontWeight::BOLD
                                } else {
                                    FontWeight::SEMIBOLD
                                })
                                .text_color(label_fg)
                                .child((page_ix + 1).to_string()),
                        ),
                )
                .when(active, |el| {
                    el.child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(10.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(label_fg)
                            .child("ACTIVE"),
                    )
                }),
        )
}

fn render_empty_state(p: Palette, cx: &mut Context<Editor>) -> Div {
    div()
        .w_full()
        .p(px(18.0))
        .rounded(px(14.0))
        .border_2()
        .border_dashed()
        .border_color(p.ink)
        .bg(p.surface_recessed)
        .overflow_hidden()
        .relative()
        .flex()
        .flex_col()
        .items_center()
        .gap(px(10.0))
        .child(dot_grid_layer(p.dot, 14.0, 1.2))
        .child(
            div()
                .size(px(40.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.tile_3)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .child(icon(Icon::FileText, 18.0, p.tile_ink)),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(12.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child("No Pages Loaded"),
        )
        .child(
            div()
                .text_size(px(11.5))
                .text_color(p.text_secondary)
                .text_center()
                .child("Open a local PDF to browse pages read-only."),
        )
        .child(
            div()
                .id("sidebar-empty-open-pdf")
                .mt(px(4.0))
                .h(px(30.0))
                .px(px(12.0))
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
                .child(icon(Icon::FolderOpen, 14.0, p.tile_ink))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.tile_ink)
                        .child("Open PDF"),
                ),
        )
}
