use crate::app::{Action, Editor, SettingsTab, ShelfFilter, ShelfViewMode, State, bidi_isolate};
use gpui::prelude::*;
use gpui::{AnyElement, Context, Div, FontWeight, div, px, rgb};

use super::icons::{Icon, icon};
use super::theme::{
    FONT_MONO, Palette, SHELF_HEADER_H, SHELF_SIDEBAR_W, backdrop_for, dot_grid_layer,
    neo_logo_badge,
};

struct ShelfCardItem {
    title: String,
    pages: usize,
    read_only: bool,
    dirty: bool,
    open_tab_index: Option<usize>,
    session_doc_index: Option<usize>,
}

/// Renders the two-pane Neo-Brutalist Home Shelf matching `G01`/`G02` and `layout.json`.
/// Only real Phase 1–4 session state and actions are exposed (no fake folders or templates).
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let items = collect_filtered_items(state);
    let dirty_count = state.tab_items.iter().filter(|t| t.dirty).count();
    let ro_count = state.tab_items.iter().filter(|t| t.read_only).count();
    let open_count = state.tab_items.len();
    let home_count = state.session_docs.len().max(open_count);

    div()
        .size_full()
        .flex()
        .flex_row()
        .overflow_hidden()
        .occlude()
        .when(state.shelf_sidebar_open, |el| {
            el.child(render_left_sidebar(
                state,
                home_count,
                open_count,
                dirty_count,
                ro_count,
                p,
                cx,
            ))
        })
        .child(render_right_stage(state, &items, p, cx))
}

fn collect_filtered_items(state: &State) -> Vec<ShelfCardItem> {
    let needle = state.shelf_search_query.trim().to_lowercase();
    let matches_query = |title: &str| needle.is_empty() || title.to_lowercase().contains(&needle);

    let mut out = Vec::new();
    match state.shelf_filter {
        ShelfFilter::Home => {
            for (ix, tab) in state.tab_items.iter().enumerate() {
                if matches_query(&tab.title) {
                    out.push(ShelfCardItem {
                        title: tab.title.clone(),
                        pages: tab.pages,
                        read_only: tab.read_only,
                        dirty: tab.dirty,
                        open_tab_index: Some(ix),
                        session_doc_index: None,
                    });
                }
            }
            for (ix, doc) in state.session_docs.iter().enumerate() {
                let already_listed = state
                    .tab_items
                    .iter()
                    .any(|t| !t.read_only && t.title == doc.title);
                if !already_listed && matches_query(&doc.title) {
                    out.push(ShelfCardItem {
                        title: doc.title.clone(),
                        pages: doc.pages,
                        read_only: false,
                        dirty: false,
                        open_tab_index: None,
                        session_doc_index: Some(ix),
                    });
                }
            }
        }
        ShelfFilter::OpenTabs => {
            for (ix, tab) in state.tab_items.iter().enumerate() {
                if matches_query(&tab.title) {
                    out.push(ShelfCardItem {
                        title: tab.title.clone(),
                        pages: tab.pages,
                        read_only: tab.read_only,
                        dirty: tab.dirty,
                        open_tab_index: Some(ix),
                        session_doc_index: None,
                    });
                }
            }
        }
        ShelfFilter::Modified => {
            for (ix, tab) in state.tab_items.iter().enumerate() {
                if tab.dirty && matches_query(&tab.title) {
                    out.push(ShelfCardItem {
                        title: tab.title.clone(),
                        pages: tab.pages,
                        read_only: tab.read_only,
                        dirty: tab.dirty,
                        open_tab_index: Some(ix),
                        session_doc_index: None,
                    });
                }
            }
        }
        ShelfFilter::ReadOnly => {
            for (ix, tab) in state.tab_items.iter().enumerate() {
                if tab.read_only && matches_query(&tab.title) {
                    out.push(ShelfCardItem {
                        title: tab.title.clone(),
                        pages: tab.pages,
                        read_only: tab.read_only,
                        dirty: tab.dirty,
                        open_tab_index: Some(ix),
                        session_doc_index: None,
                    });
                }
            }
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn render_left_sidebar(
    state: &State,
    home_count: usize,
    open_count: usize,
    dirty_count: usize,
    ro_count: usize,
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
            // 2×2 Chromatic Navigation Tiles (Home / Open Tabs / Modified / Read-Only) at y=134 (G01/G02)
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
                            "shelf-tile-open",
                            Icon::FileText,
                            "Open Tabs",
                            (open_count > 0).then_some(open_count),
                            state.shelf_filter == ShelfFilter::OpenTabs,
                            p.tile_2,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::OpenTabs), window, cx);
                            }),
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(11.0))
                        .child(shelf_nav_tile(
                            "shelf-tile-modified",
                            Icon::Sparkles,
                            "Modified",
                            (dirty_count > 0).then_some(dirty_count),
                            state.shelf_filter == ShelfFilter::Modified,
                            p.tile_3,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::Modified), window, cx);
                            }),
                        ))
                        .child(shelf_nav_tile(
                            "shelf-tile-readonly",
                            Icon::BookOpen,
                            "Read-Only",
                            (ro_count > 0).then_some(ro_count),
                            state.shelf_filter == ShelfFilter::ReadOnly,
                            p.tile_4,
                            num_font,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ShelfFilter(ShelfFilter::ReadOnly), window, cx);
                            }),
                        )),
                ),
        )
        .child(
            // Signature full-width Mint Banner (`tile_5`) at y=315, height 74px -> Appearance Settings
            div()
                .id("shelf-appearance-banner")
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
                    editor.act(Action::OpenSettingsTab(SettingsTab::Appearance), window, cx);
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
                                .child("Palettes & Style"),
                        )
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(p.tile_ink.opacity(0.82))
                                .child("6 Neo palettes · 6 packs"),
                        ),
                ),
        )
        .child(
            // Clean Workspace section below the Mint banner (zero developer roadmap copy or fake folders)
            div()
                .mt(px(22.0))
                .px(px(18.0))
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
                                .font_family(FONT_MONO)
                                .text_size(px(16.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Workspace"),
                        )
                        .child(icon(Icon::ChevronRight, 14.0, p.text_muted)),
                )
                .when(open_count > 0, |el| {
                    el.child(
                        div()
                            .id("shelf-return-editor")
                            .h(px(36.0))
                            .px(px(12.0))
                            .rounded(px(10.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.primary)
                            .shadow(p.shadow_ctrl_sm())
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.tile_1).shadow(p.shadow_ctrl()))
                            .active(move |s| s.shadow(p.shadow_ctrl_press()))
                            .on_click(cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ReturnToEditor, window, cx);
                            }))
                            .child(
                                div()
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .gap(px(7.0))
                                    .min_w(px(0.0))
                                    .child(icon(Icon::FileText, 14.0, p.primary_fg))
                                    .child(
                                        div()
                                            .truncate()
                                            .font_family(FONT_MONO)
                                            .text_size(px(11.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.primary_fg)
                                            .child("Resume Editor"),
                                    ),
                            )
                            .child(icon(Icon::ChevronRight, 13.0, p.primary_fg)),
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
        .child(inner_content)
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
    let theme_icon = if state.dark { Icon::Sun } else { Icon::Moon };
    let has_open_tabs = !state.tab_items.is_empty();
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
                                    .child(state.shelf_filter.title()),
                            )
                        }),
                )
                .when(wide_stage, |el| {
                    el.child(
                        div()
                            .flex_1()
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(20.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .child(state.shelf_filter.title()),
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
                                editor.act(Action::Open, window, cx);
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
                            "shelf-theme-btn",
                            theme_icon,
                            false,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Theme, window, cx);
                            }),
                        ))
                        .child(div().w(px(2.0)).h(px(20.0)).mx(px(2.0)).bg(p.ink).opacity(0.42))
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
                            // Quick Action 2-column row: right card is #shelf-import-file-btn at [825, 82, 505, 62]
                            div()
                                .w_full()
                                .flex()
                                .flex_row()
                                .gap(px(16.0))
                                .child(if has_open_tabs {
                                    quick_action_card(
                                        "shelf-quick-resume",
                                        Icon::FileText,
                                        "Resume Active PDF",
                                        p.tile_2,
                                        p,
                                        cx.listener(|editor, _ev, window, cx| {
                                            editor.act(Action::ReturnToEditor, window, cx);
                                        }),
                                    )
                                } else {
                                    quick_action_card(
                                        "shelf-quick-appearance",
                                        Icon::Swatches,
                                        "Appearance & Shortcuts",
                                        p.tile_2,
                                        p,
                                        cx.listener(|editor, _ev, window, cx| {
                                            editor.act(
                                                Action::OpenSettingsTab(SettingsTab::Appearance),
                                                window,
                                                cx,
                                            );
                                        }),
                                    )
                                })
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
                        .child(render_recents_card(state, num_font, p, cx))
                        .when(!items.is_empty(), |el| {
                            el.child(render_items_section(state, items, num_font, p, cx))
                        })
                        .when(items.is_empty() && state.shelf_filter != ShelfFilter::Home, |el| {
                            el.child(render_empty_filter_card(state.shelf_filter, p))
                        })
                        .child(
                            // Signature bottom Neo-Brutalist hint pill matching G01/G02
                            div()
                                .self_start()
                                .max_w_full()
                                .px(px(16.0))
                                .py(px(6.0))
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
                                        .child("Drop a PDF anywhere on the shelf, press Ctrl+O to import, or Ctrl+K for commands"),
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
        .child(icon(which, 16.0, fg))
}

fn quick_action_card(
    id: &'static str,
    which: Icon,
    label: &'static str,
    tile_bg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> AnyElement {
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
            if state.session_docs.is_empty() {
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
            .gap(px(16.0))
            .children(items.iter().enumerate().map(|(ix, item)| {
                let open_tab = item.open_tab_index;
                let session_doc = item.session_doc_index;
                let accent = match ix % 3 {
                    0 => p.tile_1,
                    1 => p.tile_5,
                    _ => p.tile_2,
                };
                div()
                    .id(("shelf-grid-card", ix))
                    .w(px(196.0))
                    .h(px(244.0))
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
                        } else if let Some(d) = session_doc {
                            editor.act(Action::OpenSessionDoc(d), window, cx);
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
                            .child(dot_grid_layer(p.placeholder_dot, 12.0, 1.0))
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
                                    .when(item.read_only, |el| {
                                        el.child(
                                            div()
                                                .px(px(5.0))
                                                .py(px(1.0))
                                                .rounded(px(6.0))
                                                .border_1()
                                                .border_color(p.ink)
                                                .bg(p.tile_3)
                                                .font_family(FONT_MONO)
                                                .text_size(px(9.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.tile_ink)
                                                .child("RO"),
                                        )
                                    })
                                    .when(item.dirty && !item.read_only, |el| {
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
                            ),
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
                        } else if let Some(d) = session_doc {
                            editor.act(Action::OpenSessionDoc(d), window, cx);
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
                            .when(item.read_only, |el| {
                                el.child(
                                    div()
                                        .px(px(6.0))
                                        .py(px(1.5))
                                        .rounded(px(6.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(p.tile_3)
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child("Read-Only"),
                                )
                            })
                            .when(item.dirty && !item.read_only, |el| {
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
            }))
            .into_any_element(),
    }
}

fn render_empty_filter_card(filter: ShelfFilter, p: Palette) -> Div {
    let msg = match filter {
        ShelfFilter::Home => "No documents opened yet.",
        ShelfFilter::OpenTabs => "No open PDF tabs right now. Click Import File to open a PDF.",
        ShelfFilter::Modified => "No open tabs have unsaved in-memory edits.",
        ShelfFilter::ReadOnly => {
            "No Read-Only copies are open. Right-click a tab to open a Read-Only copy."
        }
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
