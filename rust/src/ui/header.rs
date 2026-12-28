use crate::app::{
    Action, Editor, State, TabDisplayMode, TabMenu, TabSummary, bidi_isolate, use_tab_dropdown,
};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, Div, FontWeight, MouseButton, MouseDownEvent, Render, Window, anchored,
    deferred, div, point, px, rgb,
};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, neo_logo_badge};

#[derive(Clone)]
struct DraggedTab {
    index: usize,
    title: String,
    read_only: bool,
    dirty: bool,
    dark: bool,
}

struct DraggedTabPreview(DraggedTab);

impl Render for DraggedTabPreview {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::classic(self.0.dark);
        div()
            .h(px(30.0))
            .max_w(px(220.0))
            .px(px(10.0))
            .rounded(px(9.0))
            .border_2()
            .border_color(p.ink)
            .bg(p.primary)
            .shadow(p.shadow_ctrl())
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .opacity(0.95)
            .child(mini_pdf_doc_icon(p))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .truncate()
                    .font_family(FONT_MONO)
                    .text_size(px(11.5))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.primary_fg)
                    .child(self.0.title.clone()),
            )
            .when(self.0.read_only, |el| el.child(readonly_badge(p)))
            .when(self.0.dirty, |el| el.child(dirty_dot(7.0, p)))
    }
}

/// Renders the Neo-Brutalist Editor Header matching `G03`/`G04` (`48px` comfortable, `40px` compact).
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let m = state.ui.metrics();
    let theme_icon = if state.dark { Icon::Sun } else { Icon::Moon };
    let tab_count = state.tab_items.len();
    let fs_active = state.is_fullscreen || state.ui.focus_mode || state.fullscreen_menu;
    let fs_icon = if state.is_fullscreen || state.ui.focus_mode {
        Icon::Compress
    } else {
        Icon::Expand
    };
    let peeking =
        state.ui.focus_mode || (state.is_fullscreen && state.ui.auto_hide_header_in_fullscreen);

    div()
        .absolute()
        .top_0()
        .left_0()
        .right_0()
        .h(px(m.header_h))
        .bg(p.surface)
        .border_b_2()
        .border_color(p.ink)
        .when(peeking, |el| el.shadow(p.shadow_ctrl()))
        .px(px(12.0))
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(8.0))
        .occlude()
        .child(
            // Left cluster: sidebar toggle, brand emblem + wordmark, tab pills, mint '+' button
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(9.0))
                .min_w(px(0.0))
                .flex_1()
                .child(
                    div()
                        .id("header-sidebar-toggle")
                        .size(px(m.control_h))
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
                        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Sidebar, window, cx);
                        }))
                        .child(icon(Icon::PanelLeft, 16.0, p.text_primary)),
                )
                .child(
                    // Brand emblem + wordmark (exact cyan inset framing matching G03/G04; click opens Shelf)
                    div()
                        .id("header-brand-home")
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .flex_shrink_0()
                        .px(px(2.0))
                        .cursor_pointer()
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::OpenHomeShelf, window, cx);
                        }))
                        .child(if m.control_h < 30.0 {
                            neo_logo_badge(26.0, 17.0, 8.0, 4.5, p)
                        } else {
                            neo_logo_badge(31.0, 20.0, 9.0, 5.5, p)
                        })
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(16.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .line_height(px(19.0))
                                .child("veditor"),
                        ),
                )
                .child(render_tab_strip(state, p, cx)),
        )
        .child(
            // Right cluster: optional Read-Only indicator, Theme toggle | Command Palette, Fullscreen, Settings
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .flex_shrink_0()
                .when(state.read_only, |el| {
                    el.child(
                        div()
                            .h(px(m.control_h_sm))
                            .px(px(8.0))
                            .rounded(px(8.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.tile_3)
                            .shadow(p.shadow_ctrl_sm())
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(4.0))
                            .child(icon(Icon::BookOpen, 12.0, p.tile_ink))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.tile_ink)
                                    .child("Read-Only"),
                            ),
                    )
                })
                .child(header_icon_btn(
                    "header-theme-toggle",
                    theme_icon,
                    false,
                    m.control_h,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Theme, window, cx);
                    }),
                ))
                .child(
                    div()
                        .w(px(2.0))
                        .h(px(20.0))
                        .mx(px(1.0))
                        .bg(p.ink)
                        .opacity(0.42),
                )
                .child(header_icon_btn(
                    "header-command-palette",
                    Icon::Command,
                    state.palette_open,
                    m.control_h,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleCommandPalette, window, cx);
                    }),
                ))
                .child(header_icon_btn(
                    "header-fullscreen-btn",
                    fs_icon,
                    fs_active,
                    m.control_h,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleFullscreenMenu, window, cx);
                    }),
                ))
                .child(header_icon_btn(
                    "header-settings-btn",
                    Icon::Settings,
                    state.settings_open,
                    m.control_h,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleSettingsModal, window, cx);
                    }),
                )),
        )
        .when(state.tab_dropdown && tab_count > 0, |el| {
            el.child(render_dismiss_backdrop(
                "header-tab-dropdown-backdrop",
                10,
                state.window_width,
                state.window_height,
                cx,
            ))
            .child(render_tab_dropdown_overlay(state, p, cx))
        })
        .when_some(
            state.tab_menu.filter(|menu| menu.index < tab_count),
            |el, menu| {
                el.child(render_dismiss_backdrop(
                    "header-tab-menu-backdrop",
                    20,
                    state.window_width,
                    state.window_height,
                    cx,
                ))
                .child(render_tab_context_menu(state, menu, p, cx))
            },
        )
}

fn tab_label(title: &str) -> String {
    if title.trim().is_empty() {
        "Untitled".to_string()
    } else {
        bidi_isolate(title)
    }
}

/// Framed white miniature PDF page icon inside tabs matching `G03`/`G04`.
fn mini_pdf_doc_icon(p: Palette) -> Div {
    div()
        .w(px(16.0))
        .h(px(18.0))
        .flex_shrink_0()
        .rounded(px(4.0))
        .border_1()
        .border_color(p.ink)
        .bg(rgb(0xffffff))
        .flex()
        .items_center()
        .justify_center()
        .child(icon(Icon::FileText, 11.0, p.ink))
}

fn add_tab_btn(control_h: f32, p: Palette, cx: &mut Context<Editor>) -> impl IntoElement {
    div()
        .id("header-add-tab")
        .size(px(control_h))
        .flex_shrink_0()
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.tile_5)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::Open, window, cx);
        }))
        .child(icon(Icon::Plus, 15.0, p.tile_ink))
}

fn render_tab_strip(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let m = state.ui.metrics();
    let tab_count = state.tab_items.len();

    if tab_count == 0 {
        return div()
            .flex_1()
            .min_w(px(0.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .child(add_tab_btn(m.control_h, p, cx));
    }

    let active = state.active.min(tab_count - 1);
    let has_prev = active > 0;
    let has_next = active + 1 < tab_count;
    let collapsed = use_tab_dropdown(tab_count, state.tab_display, state.window_width);

    if collapsed {
        let current = &state.tab_items[active];
        let label = tab_label(&current.title);
        let dropdown_open = state.tab_dropdown;
        let trigger_bg = if dropdown_open {
            p.primary
        } else {
            p.secondary
        };
        let trigger_fg = if dropdown_open {
            p.primary_fg
        } else {
            p.secondary_fg
        };
        let chevron = if dropdown_open {
            Icon::ChevronUp
        } else {
            Icon::ChevronDown
        };

        return div()
            .flex_1()
            .min_w(px(0.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .child(
                div()
                    .h(px(m.control_h))
                    .min_w(px(140.0))
                    .max_w(px(280.0))
                    .pl(px(8.0))
                    .pr(px(5.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(trigger_bg)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(5.0))
                    .child(
                        div()
                            .id("header-tab-dropdown-trigger")
                            .flex_1()
                            .min_w(px(0.0))
                            .h_full()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .on_click(cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::TabDropdown, window, cx);
                            }))
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                                    cx.stop_propagation();
                                    editor.act(
                                        Action::OpenTabMenu(
                                            active,
                                            f32::from(ev.position.x),
                                            f32::from(ev.position.y),
                                        ),
                                        window,
                                        cx,
                                    );
                                }),
                            )
                            .child(mini_pdf_doc_icon(p))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .truncate()
                                    .font_family(FONT_MONO)
                                    .text_size(px(m.control_font))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(trigger_fg)
                                    .child(label),
                            )
                            .when(current.read_only, |el| el.child(readonly_badge(p)))
                            .when(current.dirty, |el| el.child(dirty_dot(7.5, p)))
                            .child(
                                div()
                                    .h(px(18.0))
                                    .px(px(5.0))
                                    .rounded(px(6.0))
                                    .border_1()
                                    .border_color(p.ink)
                                    .bg(p.surface_elevated)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .font_family(state.ui.number_font.family())
                                    .text_size(px(10.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .whitespace_nowrap()
                                    .child(tab_count.to_string()),
                            )
                            .child(icon(chevron, 12.0, trigger_fg)),
                    )
                    .child(tab_close_btn(
                        ("header-tab-close-active", current.uid as usize),
                        active,
                        trigger_fg,
                        p,
                        cx,
                    )),
            )
            .child(add_tab_btn(m.control_h, p, cx))
            .when(tab_count > 1, |el| {
                el.child(render_tab_steppers(
                    active, tab_count, has_prev, has_next, p, cx,
                ))
            });
    }

    let dropdown_open = state.tab_dropdown;
    let dropdown_bg = if dropdown_open {
        p.primary
    } else {
        p.surface_elevated
    };
    let dropdown_fg = if dropdown_open {
        p.primary_fg
    } else {
        p.text_primary
    };

    div()
        .flex_1()
        .min_w(px(0.0))
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .child(
            div()
                .id("header-tab-strip")
                .max_w_full()
                .h(px(m.header_h - 6.0))
                .py(px(2.0))
                .overflow_x_scroll()
                .track_scroll(&state.tab_scroll)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .children(state.tab_items.iter().enumerate().map(|(ix, tab)| {
                    render_tab_pill(
                        ix,
                        tab,
                        ix == active,
                        tab_count,
                        m.control_h,
                        m.control_font,
                        p,
                        cx,
                    )
                })),
        )
        .child(add_tab_btn(m.control_h, p, cx))
        .when(tab_count > 1, |el| {
            el.child(
                div()
                    .id("header-tab-dropdown-btn")
                    .h(px(m.control_h - 4.0))
                    .flex_shrink_0()
                    .px(px(7.0))
                    .rounded(px(8.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(dropdown_bg)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .hover(move |s| {
                        s.bg(if dropdown_open {
                            p.tile_2
                        } else {
                            p.surface_hover
                        })
                        .shadow(p.shadow_ctrl())
                    })
                    .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                    .on_click(cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TabDropdown, window, cx);
                    }))
                    .child(
                        div()
                            .font_family(state.ui.number_font.family())
                            .text_size(px(10.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(dropdown_fg)
                            .whitespace_nowrap()
                            .child(tab_count.to_string()),
                    )
                    .child(icon(
                        if dropdown_open {
                            Icon::ChevronUp
                        } else {
                            Icon::ChevronDown
                        },
                        12.0,
                        dropdown_fg,
                    )),
            )
            .child(render_tab_steppers(
                active, tab_count, has_prev, has_next, p, cx,
            ))
        })
}

#[allow(clippy::too_many_arguments)]
fn render_tab_pill(
    ix: usize,
    tab: &TabSummary,
    is_active: bool,
    tab_count: usize,
    control_h: f32,
    control_font: f32,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let label = tab_label(&tab.title);
    let bg = if is_active {
        p.secondary
    } else {
        p.surface_recessed
    };
    let fg = if is_active {
        p.secondary_fg
    } else {
        p.text_primary
    };
    let drag_payload = DraggedTab {
        index: ix,
        title: label.clone(),
        read_only: tab.read_only,
        dirty: tab.dirty,
        dark: p.dark,
    };

    div()
        .id(("header-tab", tab.uid as usize))
        .h(px(if is_active {
            control_h
        } else {
            control_h - 2.0
        }))
        .min_w(px(if is_active { 126.0 } else { 104.0 }))
        .max_w(px(if is_active { 200.0 } else { 172.0 }))
        .flex_shrink_0()
        .pl(px(8.0))
        .pr(px(5.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(if is_active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .cursor_pointer()
        .when(!is_active, |el| {
            el.hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl_sm()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        })
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::Tab(ix), window, cx);
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                editor.act(
                    Action::OpenTabMenu(ix, f32::from(ev.position.x), f32::from(ev.position.y)),
                    window,
                    cx,
                );
            }),
        )
        .on_mouse_down(
            MouseButton::Middle,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::CloseTabAt(ix), window, cx);
            }),
        )
        .when(tab_count > 1, |el| {
            el.on_drag(drag_payload, |drag, _offset, _window, cx| {
                cx.new(|_| DraggedTabPreview(drag.clone()))
            })
            .drag_over::<DraggedTab>(move |style, dragged, _window, _cx| {
                if dragged.index == ix {
                    style
                } else {
                    style.bg(p.tile_2).border_color(p.accent_shadow)
                }
            })
            .on_drop(
                cx.listener(move |editor, dragged: &DraggedTab, window, cx| {
                    editor.act(Action::MoveTab(dragged.index, ix), window, cx);
                }),
            )
        })
        .child(mini_pdf_doc_icon(p))
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .truncate()
                .font_family(FONT_MONO)
                .text_size(px(if is_active {
                    control_font
                } else {
                    control_font - 0.5
                }))
                .font_weight(if is_active {
                    FontWeight::BOLD
                } else {
                    FontWeight::SEMIBOLD
                })
                .text_color(fg)
                .child(label),
        )
        .when(tab.read_only, |el| el.child(readonly_badge(p)))
        .when(tab.dirty, |el| {
            el.child(dirty_dot(if is_active { 8.0 } else { 7.0 }, p))
        })
        .child(tab_close_btn(
            ("header-tab-close", tab.uid as usize),
            ix,
            fg,
            p,
            cx,
        ))
        .into_any_element()
}

fn tab_close_btn(
    id: (&'static str, usize),
    ix: usize,
    fg: gpui::Hsla,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    div()
        .id(id)
        .size(px(19.0))
        .flex_shrink_0()
        .rounded(px(6.0))
        .border_1()
        .border_color(gpui::transparent_black())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_4).border_color(p.ink))
        .active(move |s| s.bg(p.surface_active))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Middle, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            cx.stop_propagation();
            editor.act(Action::CloseTabAt(ix), window, cx);
        }))
        .child(icon(Icon::X, 11.0, fg))
}

fn render_tab_steppers(
    active: usize,
    tab_count: usize,
    has_prev: bool,
    has_next: bool,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    div()
        .flex_shrink_0()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(3.0))
        .child(tab_step_btn(
            "header-tab-prev",
            Icon::ChevronLeft,
            has_prev,
            active.saturating_sub(1),
            p,
            cx,
        ))
        .child(tab_step_btn(
            "header-tab-next",
            Icon::ChevronRight,
            has_next,
            (active + 1).min(tab_count - 1),
            p,
            cx,
        ))
}

fn render_dismiss_backdrop(
    id: &'static str,
    priority: usize,
    width: f32,
    height: f32,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let shield = div()
        .id(id)
        .w(px(width.max(1.0)))
        .h(px(height.max(1.0)))
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissTabOverlays, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissTabOverlays, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Middle,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissTabOverlays, window, cx);
            }),
        )
        .on_scroll(cx.listener(|_editor, _ev, _window, cx| {
            cx.stop_propagation();
        }));

    deferred(anchored().position(point(px(0.0), px(0.0))).child(shield))
        .with_priority(priority)
        .into_any_element()
}

fn render_tab_dropdown_overlay(state: &State, p: Palette, cx: &mut Context<Editor>) -> AnyElement {
    let m = state.ui.metrics();
    let tab_count = state.tab_items.len();
    let active = state.active.min(tab_count.saturating_sub(1));
    let is_auto = state.tab_display == TabDisplayMode::Auto;
    let is_dropdown = state.tab_display == TabDisplayMode::Dropdown;
    let dropdown_x = 160.0_f32.min((state.window_width - 356.0).max(10.0));

    let card = div()
        .id("header-tab-dropdown-panel")
        .w(px(344.0))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(14.0))
        .shadow(p.shadow_card())
        .p(px(10.0))
        .flex()
        .flex_col()
        .gap(px(8.0))
        .occlude()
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
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(12.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Open Documents"),
                        )
                        .child(
                            div()
                                .px(px(7.0))
                                .py(px(1.5))
                                .rounded_full()
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .font_family(state.ui.number_font.family())
                                .text_size(px(10.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .child(tab_count.to_string()),
                        ),
                )
                .when(tab_count > 1, |el| {
                    el.child(
                        div()
                            .id("header-dropdown-close-others")
                            .h(px(24.0))
                            .px(px(8.0))
                            .rounded(px(7.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.surface_elevated)
                            .shadow(p.shadow_ctrl_sm())
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.tile_4).shadow(p.shadow_ctrl()))
                            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::CloseOtherTabs(active), window, cx);
                            }))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_primary)
                                    .whitespace_nowrap()
                                    .child("Close Others"),
                            ),
                    )
                }),
        )
        .child(
            div()
                .p(px(3.0))
                .rounded(px(10.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .child(mode_pill(
                    "header-tab-mode-auto",
                    "Auto Tabs",
                    is_auto,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TabDisplay(TabDisplayMode::Auto), window, cx);
                    }),
                ))
                .child(mode_pill(
                    "header-tab-mode-dropdown",
                    "Always Dropdown",
                    is_dropdown,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TabDisplay(TabDisplayMode::Dropdown), window, cx);
                    }),
                )),
        )
        .child(div().h(px(2.0)).w_full().bg(p.ink).opacity(0.22))
        .child(
            div()
                .id("header-tab-dropdown-list")
                .max_h(px(360.0))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .children(state.tab_items.iter().enumerate().map(|(ix, tab)| {
                    render_dropdown_row(
                        ix,
                        tab,
                        ix == active,
                        tab_count,
                        state.ui.number_font.family(),
                        p,
                        cx,
                    )
                })),
        );

    deferred(
        anchored()
            .position(point(px(dropdown_x), px(m.header_h + 6.0)))
            .snap_to_window_with_margin(px(8.0))
            .child(card),
    )
    .with_priority(11)
    .into_any_element()
}

fn render_dropdown_row(
    ix: usize,
    tab: &TabSummary,
    is_active: bool,
    tab_count: usize,
    num_font: &'static str,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let label = tab_label(&tab.title);
    let bg = if is_active {
        p.secondary
    } else {
        p.surface_elevated
    };
    let fg = if is_active {
        p.secondary_fg
    } else {
        p.text_primary
    };
    let sub_fg = if is_active {
        p.secondary_fg
    } else {
        p.text_secondary
    };
    let mut meta = format!("{}p", tab.pages);
    if tab.read_only {
        meta.push_str(" · Read-Only");
    } else if tab.dirty {
        meta.push_str(" · Unsaved");
    }
    let drag_payload = DraggedTab {
        index: ix,
        title: label.clone(),
        read_only: tab.read_only,
        dirty: tab.dirty,
        dark: p.dark,
    };

    div()
        .id(("header-dropdown-tab", tab.uid as usize))
        .w_full()
        .px(px(8.0))
        .py(px(6.0))
        .rounded(px(10.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .gap(px(7.0))
        .cursor_pointer()
        .when(!is_active, |el| {
            el.hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        })
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::Tab(ix), window, cx);
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                editor.act(
                    Action::OpenTabMenu(ix, f32::from(ev.position.x), f32::from(ev.position.y)),
                    window,
                    cx,
                );
            }),
        )
        .on_mouse_down(
            MouseButton::Middle,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::CloseTabAt(ix), window, cx);
            }),
        )
        .when(tab_count > 1, |el| {
            el.on_drag(drag_payload, |drag, _offset, _window, cx| {
                cx.new(|_| DraggedTabPreview(drag.clone()))
            })
            .drag_over::<DraggedTab>(move |style, dragged, _window, _cx| {
                if dragged.index == ix {
                    style
                } else {
                    style.bg(p.tile_2).border_color(p.accent_shadow)
                }
            })
            .on_drop(
                cx.listener(move |editor, dragged: &DraggedTab, window, cx| {
                    editor.act(Action::MoveTab(dragged.index, ix), window, cx);
                }),
            )
        })
        .child(mini_pdf_doc_icon(p))
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .flex()
                .flex_col()
                .gap(px(1.5))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(5.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .truncate()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(fg)
                                .child(label),
                        )
                        .when(tab.read_only, |el| el.child(readonly_badge(p)))
                        .when(tab.dirty, |el| el.child(dirty_dot(7.5, p))),
                )
                .child(
                    div()
                        .font_family(num_font)
                        .text_size(px(10.0))
                        .text_color(sub_fg)
                        .child(meta),
                ),
        )
        .when(is_active, |el| el.child(icon(Icon::Check, 13.0, fg)))
        .child(tab_close_btn(
            ("header-dropdown-close", tab.uid as usize),
            ix,
            fg,
            p,
            cx,
        ))
        .into_any_element()
}

fn render_tab_context_menu(
    state: &State,
    menu: TabMenu,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let tab_count = state.tab_items.len();
    let target = &state.tab_items[menu.index];
    let is_active = menu.index == state.active;
    let target_index = menu.index;
    let label = tab_label(&target.title);
    let next_mode = match state.tab_display {
        TabDisplayMode::Auto => TabDisplayMode::Dropdown,
        TabDisplayMode::Dropdown => TabDisplayMode::Auto,
    };
    let mode_label = match state.tab_display {
        TabDisplayMode::Auto => "Always Use Dropdown",
        TabDisplayMode::Dropdown => "Auto Tab Bar",
    };

    let card = div()
        .id("header-tab-context-menu")
        .w(px(236.0))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(12.0))
        .shadow(p.shadow_card_sm())
        .p(px(6.0))
        .flex()
        .flex_col()
        .gap(px(3.0))
        .occlude()
        .child(
            div()
                .px(px(8.0))
                .py(px(5.0))
                .rounded(px(8.0))
                .bg(p.surface_recessed)
                .border_1()
                .border_color(p.ink)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .truncate()
                        .font_family(FONT_MONO)
                        .text_size(px(11.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(label),
                )
                .when(target.read_only, |el| el.child(readonly_badge(p))),
        )
        .child(context_menu_item(
            "tab-menu-activate",
            Icon::FileText,
            "Switch to Tab",
            !is_active,
            false,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::Tab(target_index), window, cx);
            }),
        ))
        .child(context_menu_item(
            "tab-menu-reveal",
            Icon::FolderOpen,
            "Reveal in File Manager",
            target.has_path,
            false,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::RevealTab(target_index), window, cx);
            }),
        ))
        .child(context_menu_item(
            "tab-menu-readonly-copy",
            Icon::BookOpen,
            "Open Read-Only Copy",
            true,
            false,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::DuplicateReadOnly(target_index), window, cx);
            }),
        ))
        .child(
            div()
                .my(px(2.0))
                .h(px(2.0))
                .w_full()
                .bg(p.ink)
                .opacity(0.22),
        )
        .child(context_menu_item(
            "tab-menu-display-mode",
            Icon::Rows2,
            mode_label,
            true,
            false,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::TabDisplay(next_mode), window, cx);
            }),
        ))
        .child(
            div()
                .my(px(2.0))
                .h(px(2.0))
                .w_full()
                .bg(p.ink)
                .opacity(0.22),
        )
        .child(context_menu_item(
            "tab-menu-close",
            Icon::X,
            "Close Tab",
            true,
            true,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::CloseTabAt(target_index), window, cx);
            }),
        ))
        .child(context_menu_item(
            "tab-menu-close-others",
            Icon::X,
            "Close Others",
            tab_count > 1,
            true,
            p,
            cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::CloseOtherTabs(target_index), window, cx);
            }),
        ));

    deferred(
        anchored()
            .position(point(px(menu.x), px(menu.y)))
            .snap_to_window_with_margin(px(8.0))
            .child(card),
    )
    .with_priority(21)
    .into_any_element()
}

fn context_menu_item(
    id: &'static str,
    which: Icon,
    label: &'static str,
    enabled: bool,
    danger: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let icon_el: AnyElement = if danger {
        div()
            .size(px(20.0))
            .flex_shrink_0()
            .rounded(px(6.0))
            .border_1()
            .border_color(p.ink)
            .bg(p.tile_4)
            .flex()
            .items_center()
            .justify_center()
            .child(icon(which, 11.5, p.tile_ink))
            .into_any_element()
    } else {
        icon(which, 13.5, p.text_primary).into_any_element()
    };

    let base = div()
        .id(id)
        .h(px(30.0))
        .px(px(8.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(gpui::transparent_black())
        .text_color(p.text_primary)
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .child(icon_el)
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .truncate()
                .font_family(FONT_MONO)
                .text_size(px(11.5))
                .font_weight(FontWeight::SEMIBOLD)
                .child(label),
        );

    if enabled {
        let hover_bg = if danger { p.tile_4 } else { p.surface_hover };
        let hover_fg = if danger { p.tile_ink } else { p.text_primary };
        base.cursor_pointer()
            .hover(move |s| s.bg(hover_bg).text_color(hover_fg).border_color(p.ink))
            .active(move |s| s.bg(p.surface_active).border_color(p.ink))
            .on_click(on_click)
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn mode_pill(
    id: &'static str,
    label: &'static str,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let bg = if active {
        p.primary
    } else {
        gpui::transparent_black()
    };
    let fg = if active { p.primary_fg } else { p.text_primary };

    div()
        .id(id)
        .flex_1()
        .h(px(26.0))
        .px(px(6.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(if active {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(bg)
        .when(active, |el| el.shadow(p.shadow_ctrl_sm()))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(!active, |el| {
            el.hover(move |s| s.bg(p.surface_elevated).border_color(p.ink))
        })
        .on_click(on_click)
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label),
        )
}

fn readonly_badge(p: Palette) -> Div {
    div()
        .px(px(4.5))
        .py(px(1.0))
        .flex_shrink_0()
        .rounded(px(5.0))
        .border_1()
        .border_color(p.ink)
        .bg(p.tile_3)
        .font_family(FONT_MONO)
        .text_size(px(9.5))
        .font_weight(FontWeight::BOLD)
        .text_color(p.tile_ink)
        .whitespace_nowrap()
        .child("RO")
}

fn dirty_dot(size_px: f32, p: Palette) -> Div {
    div()
        .size(px(size_px))
        .flex_shrink_0()
        .rounded_full()
        .bg(p.tile_6)
        .border_1()
        .border_color(p.ink)
}

fn tab_step_btn(
    id: &'static str,
    which: Icon,
    enabled: bool,
    target: usize,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(24.0))
        .flex_shrink_0()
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
            .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::Tab(target), window, cx);
            }))
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

fn header_icon_btn(
    id: &'static str,
    which: Icon,
    active: bool,
    size_px: f32,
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
        .size(px(size_px))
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
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(icon(which, 16.0, fg))
}
