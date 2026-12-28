use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use crate::app::{Action, AnnotationFilter, Editor, SidebarTab, State};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, Div, FontWeight, ObjectFit, RenderImage, div, img, px, rgb, uniform_list,
};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, SIDEBAR_W, dot_grid_layer};

const THUMB_ROW_H: f32 = 204.0;

/// Include the partially visible rows and a row of overscan on each side.
pub fn thumbnail_pages(state: &State, height: f32) -> Range<usize> {
    let offset = state.sidebar_scroll.0.borrow().base_handle.offset();
    let row = (-f32::from(offset.y) / THUMB_ROW_H).floor() as usize;
    let end = row + (height / THUMB_ROW_H).ceil() as usize + 2;
    row.saturating_sub(1) * 2..(end * 2).min(state.pages)
}

/// Renders the Neo-Brutalist 304px 5-tab sidebar matching `G03`/`G04`.
/// Exposes Thumbnails, Outline, Annotations, Search, and History — zero fake Phase 5–7 page tools.
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let m = state.ui.metrics();
    let header_auto_hidden =
        state.ui.focus_mode || (state.is_fullscreen && state.ui.auto_hide_header_in_fullscreen);
    let top_offset = if header_auto_hidden { 0.0 } else { m.header_h };
    let num_font = state.ui.number_font.family();

    let count_badge = match state.sidebar_tab {
        SidebarTab::Thumbnails => state.pages.to_string(),
        SidebarTab::Outline => state.outline_rows.len().to_string(),
        SidebarTab::Annotations => state
            .annotation_items
            .iter()
            .filter(|it| state.annot_filter.matches(it.category))
            .count()
            .to_string(),
        SidebarTab::Search => state
            .search_snapshot
            .as_ref()
            .map(|s| s.hits.len().to_string())
            .unwrap_or_else(|| "0".to_string()),
        SidebarTab::History => state.history_entries.len().to_string(),
    };

    let tab_body: AnyElement = match state.sidebar_tab {
        SidebarTab::Thumbnails => render_thumbnails_tab(state, num_font, p, cx).into_any_element(),
        SidebarTab::Outline => render_outline_tab(state, p, cx).into_any_element(),
        SidebarTab::Annotations => {
            render_annotations_tab(state, num_font, p, cx).into_any_element()
        }
        SidebarTab::Search => render_search_tab(state, num_font, p, cx).into_any_element(),
        SidebarTab::History => render_history_tab(state, num_font, p, cx).into_any_element(),
    };

    div()
        .absolute()
        .top(px(top_offset))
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
            // Top bar: recessed 5-tab pill + close button (matching G03/G04)
            div()
                .px(px(12.0))
                .pt(px(11.0))
                .pb(px(10.0))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(
                            div()
                                .flex_1()
                                .p(px(3.5))
                                .rounded(px(12.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface_recessed)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .gap(px(2.0))
                                .children(SidebarTab::ALL.into_iter().enumerate().map(
                                    |(ix, tab)| {
                                        let active = state.sidebar_tab == tab;
                                        let which = match tab {
                                            SidebarTab::Thumbnails => Icon::GridView,
                                            SidebarTab::Outline => Icon::Bookmark,
                                            SidebarTab::Annotations => Icon::Annotations,
                                            SidebarTab::Search => Icon::Search,
                                            SidebarTab::History => Icon::History,
                                        };
                                        div()
                                            .id(("sidebar-tab", ix))
                                            .flex_1()
                                            .h(px(32.0))
                                            .rounded(px(8.0))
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
                                            .when(active, |el| el.shadow(p.shadow_ctrl_press()))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .when(!active, |el| {
                                                el.hover(move |s| {
                                                    s.bg(p.surface_elevated).border_color(p.ink)
                                                })
                                            })
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(Action::SidebarTab(tab), window, cx);
                                                },
                                            ))
                                            .child(icon(
                                                which,
                                                15.5,
                                                if active { p.primary_fg } else { p.text_primary },
                                            ))
                                    },
                                )),
                        )
                        .child(
                            div()
                                .id("sidebar-close")
                                .size(px(30.0))
                                .flex_shrink_0()
                                .rounded(px(9.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface_elevated)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .hover(move |s| s.bg(p.tile_4).shadow(p.shadow_ctrl()))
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
                    // Section title + yellow count badge (matching "Pages (3)" in G03/G04)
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
                                        .child(state.sidebar_tab.title()),
                                )
                                .child(
                                    div()
                                        .min_w(px(24.0))
                                        .px(px(7.0))
                                        .py(px(1.5))
                                        .rounded_full()
                                        .border_2()
                                        .border_color(p.ink)
                                        .bg(p.tile_2)
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .font_family(num_font)
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child(count_badge),
                                ),
                        ),
                ),
        )
        .child(
            div()
                .flex_1()
                .min_h(px(0.0))
                .w_full()
                .overflow_hidden()
                .child(tab_body),
        )
}

fn render_thumbnails_tab(
    state: &State,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let total_pages = state.pages;
    let current_page = if total_pages > 0 {
        state.page.min(total_pages - 1)
    } else {
        0
    };
    let thumb_map: HashMap<usize, Arc<RenderImage>> = state
        .thumbnails
        .iter()
        .map(|(page_ix, image)| (*page_ix, Arc::clone(image)))
        .collect();

    div()
        .size_full()
        .px(px(10.0))
        .pb(px(10.0))
        .when(total_pages == 0, |el| {
            el.child(render_empty_card(
                Icon::FileText,
                "No Pages Loaded",
                "Open a local PDF to browse pages.",
                p,
            ))
        })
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
                                        num_font,
                                        p,
                                        cx,
                                    ));

                                if right_ix < total_pages {
                                    row = row.child(render_page_card(
                                        right_ix,
                                        right_ix == current_page,
                                        thumb_map.get(&right_ix).cloned(),
                                        num_font,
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
        })
}

fn render_page_card(
    page_ix: usize,
    active: bool,
    thumb: Option<Arc<RenderImage>>,
    num_font: &'static str,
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
                                .px(px(7.0))
                                .py(px(2.0))
                                .rounded(px(6.0))
                                .border_1()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .font_family(num_font)
                                .text_size(px(10.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .child(format!("P.{}", page_ix + 1)),
                        )
                }),
        )
        .child(
            // Clean footer label matching G03/G04 (`• 1` active, `2` inactive — NO "ACTIVE" text)
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .px(px(2.0))
                .when(active, |el| {
                    el.child(div().size(px(5.5)).rounded_full().bg(label_fg))
                })
                .child(
                    div()
                        .font_family(num_font)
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
}

fn render_outline_tab(state: &State, p: Palette, cx: &mut Context<Editor>) -> impl IntoElement {
    let rows = &state.outline_rows;
    div()
        .id("sidebar-outline-scroll")
        .size_full()
        .overflow_y_scroll()
        .px(px(10.0))
        .pb(px(12.0))
        .flex()
        .flex_col()
        .gap(px(4.0))
        .when(rows.is_empty(), |el| {
            el.child(render_empty_card(
                Icon::Bookmark,
                "No Outline",
                "This PDF does not include table-of-contents bookmarks.",
                p,
            ))
        })
        .children(rows.iter().map(|row| {
            let idx = row.index;
            let indent = (row.depth.min(5) as f32) * 14.0;
            div()
                .id(("sidebar-outline-row", idx))
                .w_full()
                .min_h(px(30.0))
                .pl(px(8.0 + indent))
                .pr(px(8.0))
                .py(px(5.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(gpui::transparent_black())
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .when(row.has_target, |el| {
                    el.cursor_pointer()
                        .hover(move |s| s.bg(p.secondary).border_color(p.ink))
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::ActivateOutlineEntry(idx), window, cx);
                        }))
                })
                .when(row.has_children, |el| {
                    el.child(
                        div()
                            .id(("sidebar-outline-toggle", idx))
                            .size(px(20.0))
                            .flex_shrink_0()
                            .rounded(px(5.0))
                            .border_1()
                            .border_color(p.ink)
                            .bg(p.surface_recessed)
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.primary))
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                cx.stop_propagation();
                                editor.act(Action::ToggleOutlineBranch(idx), window, cx);
                            }))
                            .child(icon(
                                if row.collapsed {
                                    Icon::ChevronRight
                                } else {
                                    Icon::ChevronDown
                                },
                                11.0,
                                p.text_primary,
                            )),
                    )
                })
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .truncate()
                        .text_size(px(12.0))
                        .font_weight(if row.depth == 0 {
                            FontWeight::BOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .text_color(if row.has_target {
                            p.text_primary
                        } else {
                            p.text_secondary
                        })
                        .child(row.title.clone()),
                )
        }))
}

fn render_annotations_tab(
    state: &State,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let filtered: Vec<_> = state
        .annotation_items
        .iter()
        .filter(|it| state.annot_filter.matches(it.category))
        .collect();

    div()
        .size_full()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .px(px(10.0))
        .pb(px(12.0))
        .child(
            // Filter pills: All | Ink | Shapes | Text
            div()
                .p(px(3.0))
                .rounded(px(10.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .gap(px(3.0))
                .children(AnnotationFilter::ALL.into_iter().enumerate().map(|(ix, f)| {
                    let active = state.annot_filter == f;
                    div()
                        .id(("sidebar-annot-filter", ix))
                        .flex_1()
                        .h(px(26.0))
                        .rounded(px(7.0))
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
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(if active {
                            p.primary_fg
                        } else {
                            p.text_primary
                        })
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::AnnotationFilter(f), window, cx);
                        }))
                        .child(f.label())
                })),
        )
        .child(
            div()
                .id("sidebar-annotations-scroll")
                .flex_1()
                .min_h(px(0.0))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .when(filtered.is_empty(), |el| {
                    el.child(render_empty_card(
                        Icon::Annotations,
                        "No Annotations Yet",
                        "Draw with Pen, highlight text, or place a Text box to see them listed here.",
                        p,
                    ))
                })
                .children(filtered.into_iter().map(|item| {
                    let target_page = item.page;
                    div()
                        .id(("sidebar-annot-item", item.index))
                        .w_full()
                        .p(px(9.0))
                        .rounded(px(10.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::Page(target_page), window, cx);
                        }))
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
                                        .gap(px(7.0))
                                        .min_w(px(0.0))
                                        .child(
                                            div()
                                                .size(px(10.0))
                                                .flex_shrink_0()
                                                .rounded_full()
                                                .border_1()
                                                .border_color(p.ink)
                                                .bg(rgb(item.color)),
                                        )
                                        .child(
                                            div()
                                                .truncate()
                                                .font_family(FONT_MONO)
                                                .text_size(px(11.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_primary)
                                                .child(item.label.clone()),
                                        ),
                                )
                                .child(
                                    div()
                                        .px(px(6.0))
                                        .py(px(1.0))
                                        .rounded(px(6.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(p.tile_1)
                                        .font_family(num_font)
                                        .text_size(px(10.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child(format!("P.{}", item.page + 1)),
                                ),
                        )
                        .when_some(item.preview.clone(), |el, preview| {
                            el.child(
                                div()
                                    .truncate()
                                    .text_size(px(11.5))
                                    .text_color(p.text_secondary)
                                    .child(preview),
                            )
                        })
                })),
        )
}

fn render_search_tab(
    state: &State,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let Some(snap) = &state.search_snapshot else {
        return div().size_full().px(px(10.0)).child(render_empty_card(
            Icon::Search,
            "Search Document",
            "Press Ctrl+F or open a PDF to search across pages (including Persian/BiDi text).",
            p,
        ));
    };

    let has_hits = !snap.hits.is_empty();
    let hits = snap.hits.clone();

    div()
        .size_full()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .px(px(10.0))
        .pb(px(12.0))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(5.0))
                        .child(div().flex_1().min_w(px(0.0)).child(snap.field.clone()))
                        .when(!snap.query.is_empty(), |el| {
                            el.child(
                                div()
                                    .id("sidebar-search-clear")
                                    .size(px(30.0))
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
                                    .hover(move |s| s.bg(p.tile_4))
                                    .on_click(cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::SearchClear, window, cx);
                                    }))
                                    .child(icon(Icon::X, 13.0, p.text_primary)),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(
                            div()
                                .font_family(num_font)
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_secondary)
                                .child(if snap.status.is_empty() {
                                    "Type to find text".to_string()
                                } else {
                                    snap.status.clone()
                                }),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .child(search_step_btn(
                                    "sidebar-search-prev",
                                    Icon::ChevronUp,
                                    has_hits,
                                    Action::SearchPrev,
                                    p,
                                    cx,
                                ))
                                .child(search_step_btn(
                                    "sidebar-search-next",
                                    Icon::ChevronDown,
                                    has_hits,
                                    Action::SearchNext,
                                    p,
                                    cx,
                                )),
                        ),
                )
                .when(snap.skipped > 0, |el| {
                    el.child(
                        div()
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(8.0))
                            .border_1()
                            .border_color(p.ink)
                            .bg(p.tile_6)
                            .text_size(px(10.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.tile_ink)
                            .child(format!("{} page(s) could not be searched", snap.skipped)),
                    )
                }),
        )
        .child(
            div()
                .flex_1()
                .min_h(px(0.0))
                .w_full()
                .overflow_hidden()
                .when(hits.is_empty(), |el| {
                    el.child(render_empty_card(
                        Icon::Search,
                        if snap.query.is_empty() {
                            "Find in PDF"
                        } else {
                            "No Matches"
                        },
                        if snap.query.is_empty() {
                            "Enter English or Persian text above. Use Enter / Shift+Enter to cycle matches."
                        } else {
                            "Try a shorter query or check another spelling."
                        },
                        p,
                    ))
                })
                .when(!hits.is_empty(), |el| {
                    let n = hits.len();
                    el.child(
                        uniform_list(
                            "sidebar-search-results",
                            n,
                            cx.processor(move |_editor, range: Range<usize>, _window, cx| {
                                range
                                    .map(|i| {
                                        let m = &hits[i];
                                        let active = m.active;
                                        div()
                                            .h(px(62.0))
                                            .pb(px(6.0))
                                            .w_full()
                                            .child(
                                                div()
                                                    .id(("sidebar-search-hit", m.index))
                                                    .size_full()
                                                    .px(px(9.0))
                                                    .py(px(6.0))
                                                    .rounded(px(9.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(if active {
                                                        p.secondary
                                                    } else {
                                                        p.surface_elevated
                                                    })
                                                    .shadow(p.shadow_ctrl_sm())
                                                    .flex()
                                                    .flex_col()
                                                    .justify_between()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::SearchSelectMatch(i),
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .flex_row()
                                                            .items_center()
                                                            .justify_between()
                                                            .child(
                                                                div()
                                                                    .font_family(num_font)
                                                                    .text_size(px(10.0))
                                                                    .font_weight(FontWeight::BOLD)
                                                                    .text_color(if active {
                                                                        p.secondary_fg
                                                                    } else {
                                                                        p.text_muted
                                                                    })
                                                                    .child(format!(
                                                                        "Page {}",
                                                                        m.page + 1
                                                                    )),
                                                            ),
                                                    )
                                                    .child(
                                                        div()
                                                            .truncate()
                                                            .text_size(px(12.0))
                                                            .font_weight(FontWeight::MEDIUM)
                                                            .text_color(if active {
                                                                p.secondary_fg
                                                            } else {
                                                                p.text_primary
                                                            })
                                                            .child(m.snippet.clone()),
                                                    ),
                                            )
                                    })
                                    .collect::<Vec<Div>>()
                            }),
                        )
                        .track_scroll(&snap.scroll)
                        .size_full(),
                    )
                }),
        )
}

fn search_step_btn(
    id: &'static str,
    which: Icon,
    enabled: bool,
    action: Action,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(26.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .items_center()
        .justify_center()
        .child(icon(which, 13.0, p.text_primary));
    if enabled {
        base.shadow(p.shadow_ctrl_sm())
            .cursor_pointer()
            .hover(move |s| s.bg(p.primary).shadow(p.shadow_ctrl()))
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(action.clone(), window, cx);
            }))
    } else {
        base.opacity(0.4).cursor_not_allowed()
    }
}

fn render_history_tab(
    state: &State,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let entries = &state.history_entries;
    let read_only = state.read_only;

    div()
        .id("sidebar-history-scroll")
        .size_full()
        .overflow_y_scroll()
        .px(px(10.0))
        .pb(px(12.0))
        .flex()
        .flex_col()
        .gap(px(6.0))
        .when(entries.is_empty(), |el| {
            el.child(render_empty_card(
                Icon::History,
                "No Edits Recorded",
                "Undoable strokes, shapes, eraser sweeps, and text edits appear here as a clickable timeline.",
                p,
            ))
        })
        .when(!entries.is_empty(), |el| {
            let at_initial = !entries.iter().any(|e| !e.undone);
            el.child(
                div()
                    .id("sidebar-history-initial")
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(if at_initial {
                        p.secondary
                    } else {
                        p.surface_recessed
                    })
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .when(!read_only, |b| {
                        b.cursor_pointer()
                            .hover(move |s| s.bg(p.surface_hover))
                            .on_click(cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::JumpHistoryStep(0), window, cx);
                            }))
                    })
                    .child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(11.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(if at_initial {
                                p.secondary_fg
                            } else {
                                p.text_secondary
                            })
                            .child("0. Original Document"),
                    ),
            )
            .children(entries.iter().map(|entry| {
                let step = entry.target_step;
                let is_active = entry.active;
                let is_undone = entry.undone;
                let bg = if is_active {
                    p.primary
                } else if !is_undone {
                    p.surface_elevated
                } else {
                    p.surface_recessed
                };
                let fg = if is_active {
                    p.primary_fg
                } else if !is_undone {
                    p.text_primary
                } else {
                    p.text_muted
                };
                div()
                    .id(("sidebar-history-step", step))
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(bg)
                    .when(is_undone, |b| b.opacity(0.62))
                    .when(is_active, |b| b.shadow(p.shadow_ctrl_sm()))
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(6.0))
                    .when(!read_only, |b| {
                        b.cursor_pointer()
                            .hover(move |s| {
                                s.bg(if is_active {
                                    p.primary
                                } else {
                                    p.surface_hover
                                })
                            })
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::JumpHistoryStep(step), window, cx);
                            }))
                    })
                    .child(
                        div()
                            .truncate()
                            .font_family(FONT_MONO)
                            .text_size(px(11.5))
                            .font_weight(if is_active {
                                FontWeight::BOLD
                            } else {
                                FontWeight::SEMIBOLD
                            })
                            .text_color(fg)
                            .child(format!("{step}. {}", entry.label)),
                    )
                    .child(
                        div()
                            .px(px(5.5))
                            .py(px(1.0))
                            .rounded(px(5.0))
                            .border_1()
                            .border_color(p.ink)
                            .bg(p.surface)
                            .font_family(num_font)
                            .text_size(px(9.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.text_primary)
                            .child(format!("P.{}", entry.page + 1)),
                    )
            }))
        })
}

fn render_empty_card(which: Icon, title: &'static str, detail: &'static str, p: Palette) -> Div {
    div()
        .w_full()
        .p(px(16.0))
        .rounded(px(13.0))
        .border_2()
        .border_dashed()
        .border_color(p.ink)
        .bg(p.surface_recessed)
        .relative()
        .overflow_hidden()
        .flex()
        .flex_col()
        .items_center()
        .gap(px(8.0))
        .child(dot_grid_layer(p.dot, 14.0, 1.1))
        .child(
            div()
                .size(px(36.0))
                .rounded(px(10.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.tile_3)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .child(icon(which, 17.0, p.tile_ink)),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(12.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child(title),
        )
        .child(
            div()
                .text_size(px(11.0))
                .text_color(p.text_secondary)
                .text_center()
                .child(detail),
        )
}
