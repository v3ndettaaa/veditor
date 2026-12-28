use super::widgets::with_nb_entrance;
use crate::app::{
    Action, Editor, ShelfFilter, ShelfViewMode, State, bidi_isolate,
    library::{Panel, Paper, Sort},
};
use gpui::prelude::*;
use gpui::*;

use super::icons::{Icon, icon};
use super::theme::{
    FONT_MONO, Palette, SHELF_HEADER_H, SHELF_SIDEBAR_W, backdrop_for, dot_grid_layer,
    neo_logo_badge,
};

struct ShelfCardItem {
    title: String,
    pages: usize,

    dirty: bool,
    open_tab_index: Option<usize>,
    session_doc_index: usize,
}

/// Renders the two-pane Neo-Brutalist Home Shelf matching `G01`/`G02` and `layout.json`.
/// Only real Phase 1–4 session state and actions are exposed (no fake folders or templates).
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let items = collect_filtered_items(state);
    let count = |f: ShelfFilter| {
        state
            .session_docs
            .iter()
            .filter(|doc| f.includes(doc))
            .count()
    };
    div()
        .size_full()
        .flex()
        .flex_row()
        .overflow_hidden()
        .occlude()
        .when(state.shelf_sidebar_open, |el| {
            el.child(render_left_sidebar(
                state,
                count(ShelfFilter::Home),
                count(ShelfFilter::Starred),
                count(ShelfFilter::Unfiled),
                count(ShelfFilter::Trash),
                p,
                cx,
            ))
        })
        .child(render_right_stage(state, &items, p, cx))
        .when_some(state.library.panel, |el, panel| {
            el.child(library_panel(state, panel, p, cx))
        })
}

fn collect_filtered_items(state: &State) -> Vec<ShelfCardItem> {
    let needle = state.shelf_search_query.trim().to_lowercase();
    let matches_query = |title: &str| needle.is_empty() || title.to_lowercase().contains(&needle);

    let mut out: Vec<_> = state
        .session_docs
        .iter()
        .enumerate()
        .filter(|(_, d)| state.shelf_filter.includes(d) && matches_query(&d.title))
        .map(|(ix, d)| {
            let tab = state
                .tab_items
                .iter()
                .enumerate()
                .find(|(_, t)| !t.read_only && t.path == d.path);
            ShelfCardItem {
                title: d.title.clone(),
                pages: d.pages,
                dirty: tab.is_some_and(|(_, t)| t.dirty),

                open_tab_index: tab.map(|(i, _)| i),
                session_doc_index: ix,
            }
        })
        .collect();
    match state.library.sort {
        Sort::Recent => {}
        Sort::Name => out.sort_by_key(|i| i.title.to_lowercase()),
        Sort::Pages => out.sort_by_key(|i| std::cmp::Reverse(i.pages)),
        Sort::Custom => out.sort_by_key(|i| state.session_docs[i.session_doc_index].order),
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn render_left_sidebar(
    state: &State,
    home_count: usize,
    starred_count: usize,
    unfiled_count: usize,
    trash_count: usize,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let num_font = state.ui.number_font.family();

    div()
        .w(px(SHELF_SIDEBAR_W))
        .h_full()
        .flex_shrink_0()
        .bg(p.surface)
        .border_r_2()
        .border_color(p.ink)
        .flex()
        .flex_col()
        .child(
            // Sidebar top toggle button at (16, 12), 34×34 matching G01/G02
            div()
                .pt(px(12.0))
                .px(px(16.0))
                .flex()
                .flex_row()
                .items_center()
                .child(
                    div()
                        .id("shelf-sidebar-toggle")
                        .size(px(34.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                        .active(move |s| s.shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::ToggleShelfSidebar, window, cx);
                        }))
                        .child(icon(Icon::PanelLeft, 16.0, p.text_primary)),
                ),
        )
        .child(
            // Brand emblem: 36×36 cyan tile with 23×23 inset PNG icon + 25px bold "veditor" at y=70 (G01/G02)
            div()
                .id("shelf-home")
                .cursor_pointer()
                .on_click(
                    cx.listener(|e, _, w, cx| e.act(Action::ShelfFilter(ShelfFilter::Home), w, cx)),
                )
                .mt(px(24.0))
                .px(px(20.0))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(11.0))
                .child(neo_logo_badge(36.0, 23.0, 11.0, 6.5, p))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(25.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .line_height(px(28.0))
                        .child("veditor"),
                ),
        )
        .child(
            // 2×2 Chromatic Navigation Tiles (Home / Starred / Unfiled / Trash) at y=134 (G01/G02)
            div()
                .mt(px(28.0))
                .px(px(18.0))
                .flex()
                .flex_col()
                .gap(px(11.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(11.0))
                        .child(shelf_nav_tile(
                            "shelf-tile-home",
                            Icon::Home,
                            "Home",
                            Some(home_count),
                            state.shelf_filter == ShelfFilter::Home,
                            p.tile_1,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::Home), window, cx);
                            }),
                        ))
                        .child(shelf_nav_tile(
                            "shelf-tile-starred",
                            Icon::Star,
                            "Starred",
                            (starred_count > 0).then_some(starred_count),
                            state.shelf_filter == ShelfFilter::Starred,
                            p.tile_2,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::Starred), window, cx);
                            }),
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(11.0))
                        .child(shelf_nav_tile(
                            "shelf-tile-unfiled",
                            Icon::Inbox,
                            "Unfiled",
                            (unfiled_count > 0).then_some(unfiled_count),
                            state.shelf_filter == ShelfFilter::Unfiled,
                            p.tile_3,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::Unfiled), window, cx);
                            }),
                        ))
                        .child(shelf_nav_tile(
                            "shelf-tile-trash",
                            Icon::Trash2,
                            "Trash",
                            (trash_count > 0).then_some(trash_count),
                            state.shelf_filter == ShelfFilter::Trash,
                            p.tile_4,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::Trash), window, cx);
                            }),
                        )),
                ),
        )
        .child(
            // Signature full-width Mint Banner (`tile_5`) at y=315, height 74px -> Notebook Studio
            div()
                .id("shelf-templates")
                .mt(px(18.0))
                .mx(px(18.0))
                .h(px(74.0))
                .px(px(14.0))
                .rounded(px(13.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.tile_5)
                .shadow(p.shadow_ctrl())
                .flex()
                .flex_row()
                .items_center()
                .gap(px(12.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.shelf_panel(Some(Panel::Notebook), window, cx);
                }))
                .child(render_fanned_sheets_emblem(p))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(15.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .child("Templates"),
                        )
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(p.tile_ink.opacity(0.82))
                                .child("Papers & Journals"),
                        ),
                ),
        )
        .child(
            // Collapsible category tree
            div()
                .mt(px(22.))
                .px(px(22.))
                .min_h_0()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(
                    div()
                        .id("categories")
                        .cursor_pointer()
                        .h(px(32.))
                        .flex()
                        .items_center()
                        .justify_between()
                        .font_family(FONT_MONO)
                        .font_weight(FontWeight::BOLD)
                        .text_size(px(16.))
                        .child("Categories")
                        .child(icon(
                            if state.library.expanded {
                                Icon::ChevronDown
                            } else {
                                Icon::ChevronRight
                            },
                            14.,
                            p.text_primary,
                        ))
                        .on_click(cx.listener(|e, _, _, cx| {
                            e.state.library.expanded = !e.state.library.expanded;
                            cx.notify()
                        })),
                )
                .when(state.library.expanded, |el| {
                    el.child(
                        div()
                            .id("tree")
                            .min_h_0()
                            .overflow_y_scroll()
                            .pb(px(16.))
                            .children(state.library.categories.iter().enumerate().map(|(i, f)| {
                                let active = state.shelf_filter == ShelfFilter::Folder(i);
                                div()
                                    .id(("category", i))
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .h(px(32.))
                                    .rounded(px(6.))
                                    .pl(px(if f.parent.is_some() { 20. } else { 4. }))
                                    .gap(px(8.))
                                    .text_size(px(12.))
                                    .when(active, |s| s.bg(p.surface_active))
                                    .hover(move |s| s.bg(p.surface_recessed))
                                    .child(icon(
                                        folder_icon(f.color),
                                        16.,
                                        rgb(folder_colors(f.color, p.dark).0).into(),
                                    ))
                                    .child(div().truncate().child(bidi_isolate(&f.title)))
                                    .on_click(cx.listener(move |e, _, w, cx| {
                                        e.act(Action::ShelfFilter(ShelfFilter::Folder(i)), w, cx)
                                    }))
                            }))
                            .child(menu_item("New Category", Icon::Plus, p, cx, |e, w, cx| {
                                e.shelf_panel(Some(Panel::Category), w, cx)
                            })),
                    )
                }),
        )
}

#[allow(clippy::too_many_arguments)]
fn shelf_nav_tile(
    id: &'static str,
    which: Icon,
    label: &'static str,
    count: Option<usize>,
    active: bool,
    bg: gpui::Hsla,
    num_font: &'static str,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let badge_text = count
        .map(|n| n.to_string())
        .unwrap_or_else(|| "—".to_string());

    let inner_content = div()
        .size_full()
        .when(active, |el| el.rounded(px(8.5)).bg(bg).p(px(8.0)))
        .when(!active, |el| el.p(px(10.5)))
        .flex()
        .flex_col()
        .justify_between()
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .child(icon(which, 17.0, p.tile_ink))
                .child(
                    div()
                        .when(active, |el| {
                            el.min_w(px(24.0))
                                .h(px(20.0))
                                .px(px(6.5))
                                .rounded_full()
                                .bg(p.ink)
                                .flex()
                                .items_center()
                                .justify_center()
                                .font_family(num_font)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(0xffffff))
                                .child(badge_text.clone())
                        })
                        .when(!active, |el| {
                            el.font_family(num_font)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink.opacity(0.75))
                                .child(badge_text)
                        }),
                ),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(12.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.tile_ink)
                .whitespace_nowrap()
                .child(label),
        );

    // Active tile displays crisp 2.5px `p.surface` inset inner ring inside 2.5px ink border (G01/G02)
    super::widgets::lift(
        div()
            .id(id)
            .flex_1()
            .h(px(76.0))
            .rounded(px(12.0))
            .border(px(if active { 2.5 } else { 2.0 }))
            .border_color(p.ink)
            .bg(if active { p.surface } else { bg })
            .when(active, |el| el.p(px(2.5)))
            .shadow(p.shadow_ctrl())
            .cursor_pointer()
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(on_click)
            .child(inner_content),
        gpui::SharedString::from(format!("lift-{id}")),
        p,
    )
}

fn render_fanned_sheets_emblem(p: Palette) -> Div {
    div()
        .relative()
        .w(px(44.0))
        .h(px(44.0))
        .flex_shrink_0()
        .child(
            div()
                .absolute()
                .top(px(6.0))
                .left(px(1.0))
                .w(px(24.0))
                .h(px(32.0))
                .rounded(px(4.0))
                .border_2()
                .border_color(p.ink)
                .bg(rgb(0xe8e4d8)),
        )
        .child(
            div()
                .absolute()
                .top(px(5.0))
                .right(px(1.0))
                .w(px(24.0))
                .h(px(32.0))
                .rounded(px(4.0))
                .border_2()
                .border_color(p.ink)
                .bg(rgb(0xf4f1e6)),
        )
        .child(
            div()
                .absolute()
                .top(px(3.0))
                .left(px(9.0))
                .w(px(26.0))
                .h(px(36.0))
                .rounded(px(5.0))
                .border_2()
                .border_color(p.ink)
                .bg(rgb(0xffffff))
                .p(px(4.0))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(
                    div()
                        .h(px(2.5))
                        .w_full()
                        .rounded_full()
                        .bg(p.ink.opacity(0.28)),
                )
                .child(
                    div()
                        .h(px(2.5))
                        .w(px(14.0))
                        .rounded_full()
                        .bg(p.ink.opacity(0.22)),
                )
                .child(
                    div()
                        .h(px(2.5))
                        .w_full()
                        .rounded_full()
                        .bg(p.ink.opacity(0.22)),
                )
                .child(
                    div()
                        .h(px(2.5))
                        .w(px(11.0))
                        .rounded_full()
                        .bg(p.ink.opacity(0.22)),
                ),
        )
}

fn render_right_stage(
    state: &State,
    items: &[ShelfCardItem],
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let view_icon = match state.shelf_view_mode {
        ShelfViewMode::Grid => Icon::ListView,
        ShelfViewMode::List => Icon::GridView,
    };
    let next_view = match state.shelf_view_mode {
        ShelfViewMode::Grid => ShelfViewMode::List,
        ShelfViewMode::List => ShelfViewMode::Grid,
    };
    let title = state.library.title(state.shelf_filter).to_owned();
    let num_font = state.ui.number_font.family();
    let wide_stage = state.window_width >= 1040.0;

    div()
        .flex_1()
        .min_w(px(0.0))
        .h_full()
        .flex()
        .flex_col()
        .child(
            // Stage top header bar: height 58px, #shelf-settings-btn at (1304, 11, 34, 34), 20px bold heading (G01/G02)
            div()
                .h(px(SHELF_HEADER_H))
                .w_full()
                .flex_shrink_0()
                .relative()
                .bg(p.surface)
                .border_b_2()
                .border_color(p.ink)
                .pl(px(18.0))
                .pr(px(28.0))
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
                        .when(state.shelf_filter != ShelfFilter::Home, |el| {
                            el.child(shelf_header_btn(
                                "shelf-back",
                                Icon::ArrowLeft,
                                false,
                                p,
                                cx.listener(|e, _, w, cx| {
                                    let parent = e
                                        .state
                                        .shelf_filter
                                        .category()
                                        .and_then(|i| e.state.library.categories[i].parent);
                                    e.act(
                                        Action::ShelfFilter(
                                            parent.map_or(ShelfFilter::Home, ShelfFilter::Folder),
                                        ),
                                        w,
                                        cx,
                                    )
                                }),
                            ))
                        })
                        .when(!state.shelf_sidebar_open, |el| {
                            el.child(shelf_header_btn(
                                "shelf-sidebar-reopen",
                                Icon::PanelLeft,
                                false,
                                p,
                                cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::ToggleShelfSidebar, window, cx);
                                }),
                            ))
                        })
                        .when(!wide_stage, |el| {
                            el.child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(19.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .child(title.clone()),
                            )
                        }),
                )
                .when(wide_stage, |el| {
                    el.child(
                        div().flex_1().flex().items_center().justify_center().child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(20.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child(title.clone()),
                        ),
                    )
                })
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .child(shelf_header_btn(
                            "shelf-search-btn",
                            Icon::Search,
                            state.shelf_search_open,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ToggleShelfSearch, window, cx);
                            }),
                        ))
                        .child(shelf_header_btn(
                            "shelf-header-open-btn",
                            Icon::Plus,
                            false,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.shelf_panel(Some(Panel::Add), window, cx);
                            }),
                        ))
                        .child(shelf_header_btn(
                            "shelf-view-toggle-btn",
                            view_icon,
                            false,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::ShelfViewMode(next_view), window, cx);
                            }),
                        ))
                        .child(shelf_header_btn(
                            "shelf-sort-btn",
                            Icon::Sort,
                            false,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.shelf_panel(Some(Panel::Sort), window, cx);
                            }),
                        ))
                        .child(
                            div()
                                .w(px(2.0))
                                .h(px(20.0))
                                .mx(px(2.0))
                                .bg(p.ink)
                                .opacity(0.42),
                        )
                        .child(shelf_header_btn(
                            "shelf-command-btn",
                            Icon::Command,
                            state.palette_open,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ToggleCommandPalette, window, cx);
                            }),
                        ))
                        .child(shelf_header_btn(
                            "shelf-fullscreen-btn",
                            if state.is_fullscreen {
                                Icon::Compress
                            } else {
                                Icon::Expand
                            },
                            state.fullscreen_menu || state.is_fullscreen,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ToggleFullscreenMenu, window, cx);
                            }),
                        ))
                        .child(shelf_header_btn(
                            "shelf-settings-btn",
                            Icon::Settings,
                            state.settings_open,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ToggleSettingsModal, window, cx);
                            }),
                        )),
                ),
        )
        .child(
            // Dot-grid Neo-Brutalist main stage
            div()
                .flex_1()
                .min_h(px(0.0))
                .w_full()
                .relative()
                .overflow_hidden()
                .child(backdrop_for(p, true))
                .child(
                    div()
                        .id("shelf-stage-scroll")
                        .size_full()
                        .overflow_y_scroll()
                        .px(px(36.0))
                        .pt(px(24.0))
                        .pb(px(28.0))
                        .flex()
                        .flex_col()
                        .gap(px(28.0))
                        .child(
                            div()
                                .flex_shrink_0()
                                .w_full()
                                .flex()
                                .flex_row()
                                .gap(px(16.0))
                                .child(quick_action_card(
                                    "shelf-new-notebook",
                                    Icon::Notebook,
                                    "New Notebook",
                                    p.tile_2,
                                    p,
                                    cx.listener(|e, _, w, cx| {
                                        e.shelf_panel(Some(Panel::Notebook), w, cx)
                                    }),
                                ))
                                .child(quick_action_card(
                                    "shelf-import-file-btn",
                                    Icon::Download,
                                    "Import File",
                                    p.tile_5,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::Open, window, cx);
                                    }),
                                )),
                        )
                        .when(state.shelf_search_open, |el| {
                            el.child(render_shelf_search_bar(state, p, cx))
                        })
                        .when(
                            state.shelf_filter == ShelfFilter::Home && !state.shelf_search_open,
                            |el| el.child(render_recents_card(state, num_font, p, cx)),
                        )
                        .when_some(folder_grid(state, p, cx), |el, folders| el.child(folders))
                        .when(!items.is_empty(), |el| {
                            el.child(render_items_section(state, items, num_font, p, cx))
                        })
                        .when(
                            items.is_empty()
                                && state.shelf_filter != ShelfFilter::Home
                                && !state.library.categories.iter().any(|c| {
                                    state.shelf_filter.category().is_some()
                                        && c.parent == state.shelf_filter.category()
                                }),
                            |el| el.child(render_empty_filter_card(state.shelf_filter, p)),
                        )
                        .child(
                            // Signature bottom Neo-Brutalist hint pill matching G01/G02
                            div()
                                .self_start()
                                .max_w_full()
                                .flex_wrap()
                                .px(px(14.0))
                                .py(px(4.0))
                                .rounded_full()
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .min_w(px(0.0))
                                        .text_size(px(12.0))
                                        .text_color(p.text_secondary)
                                        .child("Drop a PDF anywhere on the shelf, or"),
                                )
                                .child(
                                    div()
                                        .id("sample-link")
                                        .font_family(FONT_MONO)
                                        .font_weight(FontWeight::BOLD)
                                        .text_size(px(12.))
                                        .text_color(p.text_secondary)
                                        .underline()
                                        .cursor_pointer()
                                        .child("try the interactive sample PDF")
                                        .on_click(cx.listener(|e, _, w, cx| open_sample(e, w, cx))),
                                ),
                        ),
                ),
        )
}

fn shelf_header_btn(
    id: &'static str,
    which: Icon,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let bg = if active {
        p.primary
    } else {
        p.surface_elevated
    };
    let fg = if active { p.primary_fg } else { p.text_primary };
    super::widgets::lift(
        div()
            .id(id)
            .size(px(34.0))
            .flex_shrink_0()
            .rounded(px(9.0))
            .border_2()
            .border_color(p.ink)
            .bg(bg)
            .shadow(p.shadow_ctrl_sm())
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(move |s| {
                s.bg(if active { p.primary } else { p.tile_2 })
                    .shadow(p.shadow_ctrl())
            })
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(on_click)
            .child(icon(which, 16.0, fg)),
        gpui::SharedString::from(format!("lift-{id}")),
        p,
    )
}

fn quick_action_card(
    id: &'static str,
    which: Icon,
    label: &'static str,
    tile_bg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> AnyElement {
    super::widgets::lift(
        div()
            .id(id)
            .flex_1()
            .min_w(px(0.0))
            .h(px(62.0))
            .px(px(18.0))
            .rounded(px(14.0))
            .border_2()
            .border_color(p.ink)
            .bg(p.surface)
            .shadow(p.shadow_card())
            .flex()
            .flex_row()
            .items_center()
            .gap(px(14.0))
            .cursor_pointer()
            .hover(move |s| s.bg(p.surface_elevated))
            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl()))
            .on_click(on_click)
            .child(
                div()
                    .size(px(34.0))
                    .flex_shrink_0()
                    .rounded(px(10.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(tile_bg)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(icon(which, 17.0, p.tile_ink)),
            )
            .child(
                div()
                    .font_family(FONT_MONO)
                    .text_size(px(13.5))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.text_primary)
                    .truncate()
                    .child(label),
            ),
        gpui::SharedString::from(format!("lift-{id}")),
        p,
    )
    .into_any_element()
}

fn render_shelf_search_bar(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    div()
        .w_full()
        .p(px(10.0))
        .rounded(px(12.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card_sm())
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .child(icon(Icon::Search, 15.0, p.text_secondary))
        .when_some(state.shelf_search_field.clone(), |el, field| {
            el.child(div().flex_1().min_w(px(0.0)).child(field))
        })
        .when(!state.shelf_search_query.is_empty(), |el| {
            el.child(
                div()
                    .id("shelf-search-clear")
                    .h(px(28.0))
                    .px(px(10.0))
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
                        editor.act(Action::ClearShelfSearch, window, cx);
                    }))
                    .child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.text_primary)
                            .child("Clear"),
                    ),
            )
        })
}

fn render_recents_card(
    state: &State,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let expanded = state.shelf_recents_expanded;
    div()
        .w_full()
        .flex_shrink_0()
        .min_h(px(if expanded { 86.0 } else { 46.0 }))
        .px(px(18.0))
        .py(px(14.0))
        .rounded(px(14.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card_sm())
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(
            div()
                .id("shelf-recents-toggle")
                .flex()
                .flex_row()
                .items_center()
                .gap(px(7.0))
                .cursor_pointer()
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleShelfRecents, window, cx);
                }))
                .child(icon(Icon::Clock, 14.0, p.text_secondary))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(13.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child("Recents"),
                )
                .child(icon(
                    if expanded {
                        Icon::ChevronDown
                    } else {
                        Icon::ChevronRight
                    },
                    13.0,
                    p.text_secondary,
                )),
        )
        .when(expanded, |el| {
            if state.session_docs.iter().all(|d| d.trashed) {
                el.child(
                    div()
                        .text_size(px(12.5))
                        .text_color(p.text_secondary)
                        .child("Documents you open will appear here for quick access."),
                )
            } else {
                el.child(
                    div().flex().flex_row().flex_wrap().gap(px(10.0)).children(
                        state
                            .session_docs
                            .iter()
                            .enumerate()
                            .filter(|(_, doc)| !doc.trashed)
                            .take(6)
                            .map(|(ix, doc)| {
                                div()
                                    .id(("shelf-recent-doc", ix))
                                    .max_w(px(260.0))
                                    .px(px(12.0))
                                    .py(px(8.0))
                                    .rounded(px(10.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(p.surface_elevated)
                                    .shadow(p.shadow_ctrl_sm())
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .gap(px(8.0))
                                    .cursor_pointer()
                                    .hover(move |s| s.bg(p.tile_1).shadow(p.shadow_ctrl()))
                                    .active(move |s| s.shadow(p.shadow_ctrl_press()))
                                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::OpenSessionDoc(ix), window, cx);
                                    }))
                                    .child(icon(Icon::FileText, 14.0, p.text_primary))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .truncate()
                                            .font_family(FONT_MONO)
                                            .text_size(px(11.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.text_primary)
                                            .child(bidi_isolate(&doc.title)),
                                    )
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(1.0))
                                            .rounded(px(6.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.tile_2)
                                            .font_family(num_font)
                                            .text_size(px(10.0))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.tile_ink)
                                            .child(format!("{}p", doc.pages)),
                                    )
                            }),
                    ),
                )
            }
        })
}

fn render_items_section(
    state: &State,
    items: &[ShelfCardItem],
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    match state.shelf_view_mode {
        ShelfViewMode::Grid => div()
            .flex()
            .flex_row()
            .flex_wrap()
            .flex_shrink_0()
            .gap(px(20.0))
            .children(items.iter().enumerate().map(|(ix, item)| {
                let open_tab = item.open_tab_index;
                let session_doc = item.session_doc_index;
                let cover = state
                    .library
                    .covers
                    .get(&state.session_docs[session_doc].path)
                    .cloned();
                let accent = match ix % 3 {
                    0 => p.tile_1,
                    1 => p.tile_5,
                    _ => p.tile_2,
                };
                div()
                    .id(("shelf-grid-card", ix))
                    .relative()
                    .w(px(card_width(state)))
                    .h(px(card_width(state) * 1.33 + 44.))
                    .p(px(12.0))
                    .rounded(px(14.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface)
                    .shadow(p.shadow_card())
                    .flex()
                    .flex_col()
                    .justify_between()
                    .gap(px(10.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(p.surface_elevated))
                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                        if let Some(t) = open_tab {
                            editor.act(Action::Tab(t), window, cx);
                        } else {
                            editor.act(Action::OpenSessionDoc(session_doc), window, cx);
                        }
                    }))
                    .child(
                        div()
                            .flex_1()
                            .w_full()
                            .rounded(px(10.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.placeholder_paper)
                            .relative()
                            .overflow_hidden()
                            .p(px(12.0))
                            .flex()
                            .flex_col()
                            .justify_between()
                            .when_some(cover.clone(), |el, thumb| {
                                el.p_0()
                                    .bg(rgb(0xffffff))
                                    .child(img(thumb).size_full().object_fit(ObjectFit::Contain))
                            })
                            .when(cover.is_none(), |el| {
                                el.child(dot_grid_layer(p.placeholder_dot, 12.0, 1.0))
                                    .child(
                                        div()
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .justify_between()
                                            .child(
                                                div()
                                                    .size(px(28.0))
                                                    .rounded(px(8.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(accent)
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .child(icon(Icon::FileText, 14.0, p.tile_ink)),
                                            )
                                            .when(item.dirty, |el| {
                                                el.child(
                                                    div()
                                                        .px(px(5.0))
                                                        .py(px(1.0))
                                                        .rounded(px(6.0))
                                                        .border_1()
                                                        .border_color(p.ink)
                                                        .bg(p.tile_6)
                                                        .font_family(FONT_MONO)
                                                        .text_size(px(9.5))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(p.tile_ink)
                                                        .child("Edited"),
                                                )
                                            }),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap(px(5.0))
                                            .child(
                                                div()
                                                    .h(px(4.0))
                                                    .w(px(72.0))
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
                                                    .w(px(100.0))
                                                    .rounded_full()
                                                    .bg(p.placeholder_line),
                                            ),
                                    )
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                div()
                                    .truncate()
                                    .font_family(FONT_MONO)
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .child(bidi_isolate(&item.title)),
                            )
                            .child(
                                div()
                                    .font_family(num_font)
                                    .text_size(px(11.0))
                                    .text_color(p.text_secondary)
                                    .child(format!(
                                        "{} {} · {}",
                                        item.pages,
                                        if item.pages == 1 { "page" } else { "pages" },
                                        if item.open_tab_index.is_some() {
                                            "Open tab"
                                        } else {
                                            "Session"
                                        }
                                    )),
                            ),
                    )
                    .child(doc_menu_button(session_doc, state, p, cx))
            }))
            .into_any_element(),
        ShelfViewMode::List => div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .children(items.iter().enumerate().map(|(ix, item)| {
                let open_tab = item.open_tab_index;
                let session_doc = item.session_doc_index;
                div()
                    .id(("shelf-list-row", ix))
                    .relative()
                    .w_full()
                    .px(px(14.0))
                    .py(px(10.0))
                    .rounded(px(11.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(10.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(p.surface_elevated).shadow(p.shadow_ctrl()))
                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                        if let Some(t) = open_tab {
                            editor.act(Action::Tab(t), window, cx);
                        } else {
                            editor.act(Action::OpenSessionDoc(session_doc), window, cx);
                        }
                    }))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(10.0))
                            .min_w(px(0.0))
                            .flex_1()
                            .child(icon(Icon::FileText, 15.0, p.text_primary))
                            .child(
                                div()
                                    .truncate()
                                    .font_family(FONT_MONO)
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .child(bidi_isolate(&item.title)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(8.0))
                            .flex_shrink_0()
                            .when(item.dirty, |el| {
                                el.child(
                                    div()
                                        .px(px(6.0))
                                        .py(px(1.5))
                                        .rounded(px(6.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(p.tile_6)
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child("Unsaved"),
                                )
                            })
                            .child(
                                div()
                                    .px(px(7.0))
                                    .py(px(1.5))
                                    .rounded(px(6.0))
                                    .border_1()
                                    .border_color(p.ink)
                                    .bg(p.surface_recessed)
                                    .font_family(num_font)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .child(format!("{}p", item.pages)),
                            ),
                    )
                    .child(doc_menu_button(session_doc, state, p, cx))
            }))
            .into_any_element(),
    }
}

fn render_empty_filter_card(filter: ShelfFilter, p: Palette) -> Div {
    let msg = match filter {
        ShelfFilter::Home => "No documents opened yet.",
        ShelfFilter::Starred => "No starred documents yet.",
        ShelfFilter::Unfiled => "No unfiled documents.",
        ShelfFilter::Trash => "Trash is empty.",
        ShelfFilter::Folder(_) => "Empty folder",
    };
    div()
        .w_full()
        .p(px(20.0))
        .rounded(px(14.0))
        .border_2()
        .border_dashed()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card_sm())
        .text_size(px(12.5))
        .text_color(p.text_secondary)
        .child(msg)
}

fn open_sample(e: &mut Editor, w: &mut Window, cx: &mut Context<Editor>) {
    e.open_generated("sample", include_bytes!("../../assets/sample.pdf"), w, cx)
}

fn folder_icon(i: usize) -> Icon {
    [Icon::Briefcase, Icon::BookOpen, Icon::Star, Icon::Folder][i % 4]
}
fn folder_colors(i: usize, dark: bool) -> (u32, u32) {
    if dark {
        [
            (0x315b98, 0x294675),
            (0x148565, 0x105743),
            (0xab7419, 0x805617),
            (0x6746ad, 0x473477),
        ][i % 4]
    } else {
        [
            (0x7aabf8, 0x8db0e7),
            (0x5ed0ad, 0x72c8ac),
            (0xf9bd53, 0xeabb6d),
            (0xae94f5, 0xb6a7dc),
        ][i % 4]
    }
}

fn folder_art(i: usize, p: Palette) -> Div {
    let (front, back) = folder_colors(i, p.dark);
    let face = if p.dark {
        rgba(0xffffffbf)
    } else {
        rgba(0x0f172aa0)
    };
    div()
        .relative()
        .w(px(140.))
        .h(px(116.))
        .child(
            canvas(
                |_, _, _| (),
                move |b, _, w, _| {
                    let pt = |x: f32, y: f32| point(b.left() + px(x), b.top() + px(y));
                    for (offset, col, outline) in [
                        (2., p.ink, false),
                        (0., rgb(back).into(), false),
                        (0., p.ink, true),
                    ] {
                        let v = |x: f32, y: f32| pt(x + offset, y + offset);
                        let mut path = if outline {
                            PathBuilder::stroke(px(2.))
                        } else {
                            PathBuilder::fill()
                        };
                        path.move_to(v(1., 45.));
                        path.line_to(v(1., 12.));
                        path.cubic_bezier_to(v(12., 1.), v(1., 1.), v(1., 1.));
                        path.line_to(v(45., 1.));
                        path.cubic_bezier_to(v(67., 18.), v(56., 1.), v(54., 18.));
                        path.line_to(v(127., 18.));
                        path.cubic_bezier_to(v(139., 30.), v(139., 18.), v(139., 18.));
                        path.line_to(v(139., 45.));
                        path.close();
                        if let Ok(path) = path.build() {
                            w.paint_path(path, col);
                        }
                    }
                },
            )
            .absolute()
            .size_full(),
        )
        .child(
            div()
                .absolute()
                .top(px(23.))
                .left_0()
                .right_0()
                .bottom_0()
                .rounded(px(14.))
                .border_2()
                .border_color(p.ink)
                .bg(linear_gradient(
                    180.,
                    linear_color_stop(rgb(front).blend(rgba(0xffffff40)), 0.),
                    linear_color_stop(rgb(front), 1.),
                ))
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .child(icon(folder_icon(i), 27., face.into())),
        )
}

fn card_width(state: &State) -> f32 {
    let available = state.window_width
        - if state.shelf_sidebar_open {
            SHELF_SIDEBAR_W
        } else {
            0.
        }
        - 72.;
    let cols = ((available + 20.) / 200.).floor().max(1.);
    ((available + 20.) / cols).floor() - 20.
}

fn folder_grid(state: &State, p: Palette, cx: &mut Context<Editor>) -> Option<Div> {
    let parent = state.shelf_filter.category();
    if parent.is_none() && state.shelf_filter != ShelfFilter::Home {
        return None;
    }
    let query = state.shelf_search_query.trim().to_lowercase();
    let mut folders: Vec<_> = state
        .library
        .categories
        .iter()
        .enumerate()
        .filter(|(_, c)| c.parent == parent && c.title.to_lowercase().contains(&query))
        .collect();
    if folders.is_empty() {
        return None;
    }
    let count = |i| {
        state
            .session_docs
            .iter()
            .filter(|d| !d.trashed && d.folder == Some(i))
            .count()
    };
    match state.library.sort {
        Sort::Name => folders.sort_by_key(|(_, f)| f.title.to_lowercase()),
        Sort::Pages => folders.sort_by_key(|(i, _)| {
            std::cmp::Reverse(
                state
                    .session_docs
                    .iter()
                    .filter(|d| !d.trashed && d.folder == Some(*i))
                    .map(|d| d.pages)
                    .sum::<usize>(),
            )
        }),
        Sort::Recent => folders.sort_by_key(|(i, _)| {
            std::cmp::Reverse(
                state
                    .session_docs
                    .iter()
                    .find(|d| !d.trashed && d.folder == Some(*i))
                    .map(|d| d.opened_seq),
            )
        }),
        Sort::Custom => folders.sort_by_key(|(_, c)| c.order),
    }
    let grid = state.shelf_view_mode == ShelfViewMode::Grid;
    let width = card_width(state);
    Some(
        div()
            .flex_shrink_0()
            .w_full()
            .flex()
            .flex_wrap()
            .flex_shrink_0()
            .gap(px(20.))
            .children(folders.into_iter().map(|(i, f)| {
                let n = count(i)
                    + state
                        .library
                        .categories
                        .iter()
                        .filter(|f| f.parent == Some(i))
                        .count();
                let caption = match n {
                    0 => "Empty folder".into(),
                    1 => "1 item".into(),
                    _ => format!("{n} items"),
                };
                let card = div()
                    .id(("folder", i))
                    .flex()
                    .items_center()
                    .flex_shrink_0()
                    .gap(px(5.))
                    .when(grid, |s| {
                        s.w(px(width))
                            .h(px(width * 1.33 + 44.))
                            .flex_col()
                            .p(px(11.))
                    })
                    .when(!grid, |s| s.w_full().h(px(58.)).px(px(16.)).gap(px(14.)))
                    .rounded(px(14.))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface)
                    .shadow(p.shadow_card())
                    .cursor_pointer()
                    .hover(move |s| s.bg(p.surface_elevated))
                    .active(move |s| s.shadow(p.shadow_ctrl_press()))
                    .on_click(cx.listener(move |e, _, w, cx| {
                        e.act(Action::ShelfFilter(ShelfFilter::Folder(i)), w, cx)
                    }))
                    .when(grid, |el| {
                        el.child(
                            div()
                                .flex_1()
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(folder_art(f.color, p)),
                        )
                    })
                    .when(!grid, |el| {
                        el.child(icon(
                            Icon::Folder,
                            22.,
                            rgb(folder_colors(f.color, p.dark).0).into(),
                        ))
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .max_w_full()
                            .min_w_0()
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.))
                                    .font_family(FONT_MONO)
                                    .font_weight(FontWeight::BOLD)
                                    .child(bidi_isolate(&f.title)),
                            )
                            .child(
                                div()
                                    .id(("folder-menu", i))
                                    .size(px(18.))
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded(px(4.))
                                    .hover(move |s| s.bg(p.tile_1))
                                    .on_click(cx.listener(move |e, _, w, cx| {
                                        cx.stop_propagation();
                                        e.shelf_panel(Some(Panel::Folder(i)), w, cx)
                                    }))
                                    .child(icon(Icon::ChevronDown, 12., p.text_secondary)),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(p.text_secondary)
                            .child(caption),
                    );
                super::widgets::lift(card, ("folder-lift", i), p)
            })),
    )
}

fn doc_menu_button(
    i: usize,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let doc = &state.session_docs[i];
    div()
        .id(("doc-menu", i))
        .absolute()
        .right(px(14.))
        .top(px(14.))
        .size(px(28.))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(if doc.starred { p.primary } else { p.surface })
        .rounded(px(7.))
        .border_2()
        .border_color(p.ink)
        .on_click(cx.listener(move |e, _, w, cx| {
            cx.stop_propagation();
            e.shelf_panel(Some(Panel::Document(i)), w, cx)
        }))
        .child(if doc.starred {
            icon(Icon::Star, 15., p.primary_fg).into_any_element()
        } else {
            div().child("···").into_any_element()
        })
}

fn menu_item(
    label: &str,
    which: Icon,
    p: Palette,
    cx: &mut Context<Editor>,
    f: impl Fn(&mut Editor, &mut Window, &mut Context<Editor>) + 'static,
) -> impl IntoElement {
    div()
        .id(SharedString::from(label.to_owned()))
        .flex_shrink_0()
        .h(px(38.))
        .px(px(10.))
        .flex()
        .gap(px(9.))
        .items_center()
        .text_size(px(13.))
        .rounded(px(7.))
        .cursor_pointer()
        .hover(move |s| s.bg(p.primary).text_color(p.primary_fg))
        .child(icon(which, 16., p.text_primary))
        .child(div().truncate().child(label.to_owned()))
        .on_click(cx.listener(move |e, _, w, cx| {
            cx.stop_propagation();
            f(e, w, cx);
            cx.notify()
        }))
}

fn library_panel(state: &State, panel: Panel, p: Palette, cx: &mut Context<Editor>) -> AnyElement {
    let modal = matches!(panel, Panel::Notebook | Panel::Category);
    let lib = &state.library;
    let mut body = div()
        .id("shelf-popover")
        .occlude()
        .flex()
        .flex_col()
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(14.))
        .shadow(p.shadow_card())
        .p(px(9.))
        .w(px(274.))
        .max_h(px(475.))
        .overflow_y_scroll();
    match panel {
        Panel::Add => {
            body = body
                .child(menu_item(
                    "New Notebook & Templates",
                    Icon::Notebook,
                    p,
                    cx,
                    |e, w, cx| e.shelf_panel(Some(Panel::Notebook), w, cx),
                ))
                .child(menu_item(
                    "Import PDF File",
                    Icon::Download,
                    p,
                    cx,
                    |e, w, cx| e.act(Action::Open, w, cx),
                ))
                .child(div().h(px(1.)).bg(p.ink).opacity(0.35))
                .child(menu_item(
                    if state.shelf_filter.category().is_some() {
                        "New Subfolder"
                    } else {
                        "New Category"
                    },
                    Icon::Folder,
                    p,
                    cx,
                    |e, w, cx| e.shelf_panel(Some(Panel::Category), w, cx),
                ))
                .child(menu_item(
                    "Try Sample PDF",
                    Icon::Sparkles,
                    p,
                    cx,
                    open_sample,
                ))
        }
        Panel::Sort => {
            body = body.child(
                div()
                    .px(px(10.))
                    .py(px(6.))
                    .text_size(px(12.))
                    .child("Sort by"),
            );
            for (sort, label) in [
                (Sort::Recent, "Recently Opened"),
                (Sort::Custom, "Custom Order"),
                (Sort::Name, "Name (A–Z)"),
                (Sort::Pages, "Page Count"),
            ] {
                body = body.child(menu_item(
                    label,
                    if lib.sort == sort {
                        Icon::Check
                    } else {
                        Icon::Sort
                    },
                    p,
                    cx,
                    move |e, w, cx| {
                        e.state.library.sort = sort;
                        e.shelf_panel(None, w, cx)
                    },
                ));
            }
        }
        Panel::Folder(i) => {
            body = body
                .child(menu_item(
                    "Open Category",
                    Icon::Folder,
                    p,
                    cx,
                    move |e, w, cx| e.act(Action::ShelfFilter(ShelfFilter::Folder(i)), w, cx),
                ))
                .child(menu_item(
                    "New Subfolder",
                    Icon::Plus,
                    p,
                    cx,
                    move |e, w, cx| {
                        e.state.shelf_filter = ShelfFilter::Folder(i);
                        e.shelf_panel(Some(Panel::Category), w, cx)
                    },
                ))
                .child(menu_item(
                    "Import PDF File",
                    Icon::Download,
                    p,
                    cx,
                    move |e, w, cx| {
                        e.state.shelf_filter = ShelfFilter::Folder(i);
                        e.act(Action::Open, w, cx)
                    },
                ));
            if let Some((j, _)) = lib
                .categories
                .iter()
                .enumerate()
                .filter(|(_, c)| c.parent == lib.categories[i].parent)
                .min_by_key(|(_, c)| c.order)
                && i != j
            {
                body = body.child(menu_item(
                    "Move to First",
                    Icon::ChevronUp,
                    p,
                    cx,
                    move |e, w, cx| {
                        let lib = &mut e.state.library;
                        let first = lib.categories[j].order;
                        let last = lib.categories[i].order;
                        for c in &mut lib.categories {
                            if (first..last).contains(&c.order) {
                                c.order += 1;
                            }
                        }
                        lib.categories[i].order = first;
                        lib.sort = Sort::Custom;
                        e.shelf_panel(None, w, cx)
                    },
                ));
            }
        }
        Panel::Document(i) => {
            let Some(doc) = state.session_docs.get(i) else {
                return div().into_any_element();
            };
            if !doc.trashed {
                body = body.child(menu_item(
                    if doc.starred {
                        "Remove from Starred"
                    } else {
                        "Add to Starred"
                    },
                    Icon::Star,
                    p,
                    cx,
                    move |e, w, cx| {
                        let d = &mut e.state.session_docs[i];
                        d.starred = !d.starred;
                        e.shelf_panel(None, w, cx)
                    },
                ));
                if let Some(first) = state
                    .session_docs
                    .iter()
                    .filter(|d| state.shelf_filter.includes(d))
                    .map(|d| d.order)
                    .min()
                    && doc.order > first
                {
                    body = body.child(menu_item(
                        "Move to First",
                        Icon::ChevronUp,
                        p,
                        cx,
                        move |e, w, cx| {
                            let last = e.state.session_docs[i].order;
                            for d in &mut e.state.session_docs {
                                if (first..last).contains(&d.order) {
                                    d.order += 1;
                                }
                            }
                            e.state.session_docs[i].order = first;
                            e.state.library.sort = Sort::Custom;
                            e.shelf_panel(None, w, cx)
                        },
                    ));
                }
                for (j, name) in std::iter::once((None, "Unfiled")).chain(
                    lib.categories
                        .iter()
                        .enumerate()
                        .map(|(j, c)| (Some(j), c.title.as_str())),
                ) {
                    if doc.folder != j {
                        body = body.child(menu_item(
                            &format!("Move to {name}"),
                            Icon::Folder,
                            p,
                            cx,
                            move |e, w, cx| {
                                e.state.session_docs[i].folder = j;
                                e.shelf_panel(None, w, cx)
                            },
                        ))
                    }
                }
            }
            body = body.child(menu_item(
                if doc.trashed {
                    "Restore"
                } else {
                    "Move to Trash"
                },
                Icon::Trash2,
                p,
                cx,
                move |e, w, cx| {
                    let d = &mut e.state.session_docs[i];
                    d.trashed = !d.trashed;
                    e.shelf_panel(None, w, cx)
                },
            ));
        }
        Panel::Category | Panel::Notebook => {
            let notebook = panel == Panel::Notebook;
            body = body
                .w(px(if notebook { 630. } else { 392. }))
                .p(px(20.))
                .gap(px(14.))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .font_weight(FontWeight::BOLD)
                        .child(if notebook {
                            "New Notebook"
                        } else {
                            "New Category"
                        }),
                )
                .when_some(lib.field.clone(), |el, field| {
                    el.child(div().h(px(42.)).w_full().child(field))
                });
            if notebook {
                let mut papers = div().flex().gap(px(12.));
                for (i, (paper, name)) in [
                    (Paper::Blank, "Blank"),
                    (Paper::Ruled, "Ruled"),
                    (Paper::Grid, "Grid"),
                    (Paper::Dotted, "Dotted"),
                ]
                .into_iter()
                .enumerate()
                {
                    let preview = div()
                        .relative()
                        .w(px(90.))
                        .h(px(120.))
                        .bg(rgb(0xffffff))
                        .rounded(px(4.))
                        .overflow_hidden()
                        .when(paper == Paper::Dotted, |s| {
                            s.child(dot_grid_layer(rgb(0x8ca0bd).into(), 8., 1.))
                        })
                        .when(matches!(paper, Paper::Grid | Paper::Ruled), |s| {
                            s.children((1..15).map(|j| {
                                div()
                                    .absolute()
                                    .top(px(8. * j as f32))
                                    .w_full()
                                    .h(px(1.))
                                    .bg(rgb(0xdce4ef))
                            }))
                        })
                        .when(paper == Paper::Grid, |s| {
                            s.children((1..12).map(|j| {
                                div()
                                    .absolute()
                                    .left(px(8. * j as f32))
                                    .h_full()
                                    .w(px(1.))
                                    .bg(rgb(0xdce4ef))
                            }))
                        });
                    papers = papers.child(
                        div()
                            .id(("paper", i))
                            .flex_1()
                            .flex()
                            .flex_col()
                            .items_center()
                            .p(px(10.))
                            .gap(px(7.))
                            .rounded(px(10.))
                            .border_2()
                            .border_color(p.ink)
                            .bg(if lib.paper == paper {
                                p.primary
                            } else {
                                p.surface_recessed
                            })
                            .when(lib.paper == paper, |el| el.text_color(p.primary_fg))
                            .cursor_pointer()
                            .child(preview)
                            .child(name)
                            .text_size(px(12.))
                            .on_click(cx.listener(move |e, _, _, cx| {
                                e.state.library.paper = paper;
                                cx.notify()
                            })),
                    );
                }
                body = body.child(papers).child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(menu_item(
                            if lib.a4 { "A4" } else { "Letter" },
                            Icon::File,
                            p,
                            cx,
                            |e, _, _| e.state.library.a4 = !e.state.library.a4,
                        ))
                        .child(menu_item(
                            if lib.landscape {
                                "Landscape"
                            } else {
                                "Portrait"
                            },
                            Icon::Rows2,
                            p,
                            cx,
                            |e, _, _| e.state.library.landscape = !e.state.library.landscape,
                        ))
                        .child(menu_item("−", Icon::ChevronLeft, p, cx, |e, _, _| {
                            e.state.library.pages = e.state.library.pages.saturating_sub(1).max(1)
                        }))
                        .child(format!(
                            "{} {}",
                            lib.pages,
                            if lib.pages == 1 { "page" } else { "pages" }
                        ))
                        .child(menu_item("+", Icon::ChevronRight, p, cx, |e, _, _| {
                            e.state.library.pages = (e.state.library.pages + 1).min(200)
                        })),
                );
            } else {
                body = body.child(div().flex().gap(px(12.)).children((0..4).map(|i| {
                    div()
                        .id(("color", i))
                        .size(px(44.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(9.))
                        .bg(rgb(folder_colors(i, p.dark).0))
                        .border_2()
                        .border_color(p.ink)
                        .cursor_pointer()
                        .when(lib.color == i, |s| {
                            s.child(icon(Icon::Check, 18., p.text_primary))
                        })
                        .on_click(cx.listener(move |e, _, _, cx| {
                            e.state.library.color = i;
                            cx.notify()
                        }))
                })));
            }
            body = body.child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(14.))
                    .when(notebook, |s| {
                        s.child(
                            div()
                                .flex_1()
                                .self_center()
                                .text_size(px(11.))
                                .text_color(p.text_secondary)
                                .child("Use Save As to keep this notebook"),
                        )
                    })
                    .child(menu_item("Cancel", Icon::X, p, cx, |e, w, cx| {
                        e.shelf_panel(None, w, cx)
                    }))
                    .child(
                        div()
                            .bg(p.tile_5)
                            .rounded(px(8.))
                            .text_color(p.tile_ink)
                            .border_2()
                            .border_color(p.ink)
                            .child(menu_item(
                                if notebook {
                                    "Create Notebook"
                                } else {
                                    "Create Category"
                                },
                                Icon::Check,
                                p,
                                cx,
                                |e, w, cx| e.create_shelf_item(w, cx),
                            )),
                    ),
            );
        }
    }
    div()
        .absolute()
        .inset_0()
        .size_full()
        .occlude()
        .flex()
        .when(modal, |s| s.bg(rgba(0x11142380)))
        .when(matches!(panel, Panel::Add | Panel::Sort), |s| {
            s.items_start()
                .justify_end()
                .pt(px(54.))
                .pr(px(if panel == Panel::Add { 234. } else { 152. }))
        })
        .when(!matches!(panel, Panel::Add | Panel::Sort), |s| {
            s.items_center().justify_center()
        })
        .child(
            div()
                .id("shelf-backdrop")
                .absolute()
                .inset_0()
                .size_full()
                .on_click(cx.listener(|e, _, w, cx| e.shelf_panel(None, w, cx))),
        )
        .child(with_nb_entrance(
            body,
            "shelf-menu-enter",
            state.ui.reduced_motion,
            8.,
        ))
        .into_any_element()
}
