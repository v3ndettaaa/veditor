use crate::app::{Action, Editor, State, Tool};
use crate::pdf::tint::Tint;
use crate::viewer::ViewMode;
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, div, px, rgb};

use super::capsules::capsule_offsets;
use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, VIEW_POPOVER_W};
use super::widgets::{neo_slider, neo_switch_animated, with_nb_entrance};

const DPI_PRESETS: [(&str, Option<u16>, &str); 5] = [
    ("view-dpi-auto", None, "Auto"),
    ("view-dpi-72", Some(72), "72"),
    ("view-dpi-150", Some(150), "150"),
    ("view-dpi-300", Some(300), "300"),
    ("view-dpi-600", Some(600), "600"),
];

const PREFETCH_PRESETS: [(&str, usize, &str); 4] = [
    ("view-prefetch-0", 0, "Off"),
    ("view-prefetch-1", 1, "1 pg"),
    ("view-prefetch-3", 3, "3 pg"),
    ("view-prefetch-5", 5, "5 pg"),
];

/// Renders the faithful 284px Neo-Brutalist "Page settings" popover anchored cleanly above
/// the bottom-right zoom trigger pill, matching `neo-brutalist-4-editor-light.png` while
/// staying safely scrollable at 800×600 without clipping.
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let (_, right_offset, bottom_offset) = capsule_offsets(state);
    let num_font = state.ui.number_font.family();
    let is_continuous = matches!(state.mode, ViewMode::Continuous);
    let is_two_page = matches!(state.mode, ViewMode::TwoPage);
    let is_single_col = !is_two_page;
    let is_select = matches!(state.tool, Tool::Select);
    let quality = state.quality;
    let zoom_pct = (state.zoom * 100.0).round().clamp(25.0, 400.0);
    let cur_page = if state.pages > 0 {
        state.page.min(state.pages - 1) + 1
    } else {
        0
    };

    let tint_badge = match state.tint {
        Tint::Normal => "Normal",
        Tint::Sepia => "Sepia",
        Tint::Cream => "Soft Cream",
        Tint::SoftDark => "Soft Dark",
        Tint::OledDark => "OLED Dark",
    };

    let dpi_badge = match quality.target_dpi {
        None => "Auto".to_owned(),
        Some(dpi) => format!("{dpi} DPI"),
    };

    let prefetch_badge = match quality.prefetch {
        0 => "Off".to_owned(),
        1 => "1 pg".to_owned(),
        n => format!("{n} pg"),
    };

    let tints = [
        (
            "view-tint-normal",
            Tint::Normal,
            0xffffffu32,
            0x181b22u32,
            matches!(state.tint, Tint::Normal),
        ),
        (
            "view-tint-sepia",
            Tint::Sepia,
            0xefe3c6u32,
            0x433322u32,
            matches!(state.tint, Tint::Sepia),
        ),
        (
            "view-tint-cream",
            Tint::Cream,
            0xfbf6e9u32,
            0x353129u32,
            matches!(state.tint, Tint::Cream),
        ),
        (
            "view-tint-soft-dark",
            Tint::SoftDark,
            0x2b2f37u32,
            0xe2e8f0u32,
            matches!(state.tint, Tint::SoftDark),
        ),
        (
            "view-tint-oled-dark",
            Tint::OledDark,
            0x111216u32,
            0xf8fafcu32,
            matches!(state.tint, Tint::OledDark),
        ),
    ];

    let max_h = (state.window_height - bottom_offset - 108.0).max(200.0);

    let card = div()
        .w(px(VIEW_POPOVER_W))
        .max_h(px(max_h))
        .overflow_hidden()
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card())
        .flex()
        .flex_col()
        .occlude()
        .child(
            // Header: "Page settings" + Reset pill + Close button (matching neo-brutalist-4-editor-light.png)
            div()
                .flex_shrink_0()
                .px(px(13.0))
                .pt(px(10.0))
                .pb(px(7.0))
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(13.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child("Page settings"),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(5.0))
                        .child(
                            div()
                                .id("view-menu-reset")
                                .h(px(24.0))
                                .px(px(8.0))
                                .rounded(px(8.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface_elevated)
                                .shadow(p.shadow_ctrl_press())
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .hover(move |s| s.bg(p.tile_2))
                                .on_click(cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::ResetView, window, cx);
                                }))
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("Reset"),
                                ),
                        )
                        .child(
                            div()
                                .id("view-menu-close")
                                .size(px(24.0))
                                .rounded(px(8.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface_elevated)
                                .shadow(p.shadow_ctrl_press())
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .hover(move |s| s.bg(p.tile_4))
                                .on_click(cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::ViewMenu, window, cx);
                                }))
                                .child(icon(Icon::X, 12.0, p.text_primary)),
                        ),
                ),
        )
        .child(
            div()
                .id("view-menu-scroll")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&state.view_menu_scroll)
                .px(px(12.0))
                .pb(px(10.0))
                .child(
                    div()
                        .w_full()
                        .flex()
                        .flex_col()
                        .gap(px(7.0))
                        .child(
                            // Connected 2-column Single page / Two pages group (matching neo-brutalist-4-editor-light.png)
                            div()
                                .flex_shrink_0()
                                .rounded(px(12.0))
                                .border_2()
                                .border_color(p.ink)
                                .overflow_hidden()
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .flex_row()
                                .child(connected_mode_tile(
                                    "view-mode-single",
                                    Icon::VcSinglePage,
                                    "Single page",
                                    is_single_col,
                                    true,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        let target = if is_continuous {
                                            ViewMode::Continuous
                                        } else {
                                            ViewMode::Single
                                        };
                                        editor.act(Action::Mode(target), window, cx);
                                    }),
                                ))
                                .child(connected_mode_tile(
                                    "view-mode-two-page",
                                    Icon::VcTwoPages,
                                    "Two pages",
                                    is_two_page,
                                    false,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::Mode(ViewMode::TwoPage), window, cx);
                                    }),
                                )),
                        )
                        .child(
                            // Connected 3-column Fit to page / Fit to width / Fit to height
                            div()
                                .flex_shrink_0()
                                .rounded(px(12.0))
                                .border_2()
                                .border_color(p.ink)
                                .overflow_hidden()
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .flex_row()
                                .child(connected_fit_tile(
                                    "view-fit-page",
                                    Icon::Maximize2,
                                    "Fit to\npage",
                                    true,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::FitPage, window, cx);
                                    }),
                                ))
                                .child(connected_fit_tile(
                                    "view-fit-width",
                                    Icon::MoveHorizontal,
                                    "Fit to\nwidth",
                                    true,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::Fit, window, cx);
                                    }),
                                ))
                                .child(connected_fit_tile(
                                    "view-fit-height",
                                    Icon::MoveVertical,
                                    "Fit to\nheight",
                                    false,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::FitHeight, window, cx);
                                    }),
                                )),
                        )
                        .child(
                            // Continuous scrolling toggle switch row
                            div()
                                .id("view-mode-continuous")
                                .flex_shrink_0()
                                .h(px(34.0))
                                .px(px(10.0))
                                .rounded(px(11.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.surface_elevated)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .cursor_pointer()
                                .hover(move |s| s.bg(p.surface_hover))
                                .on_click(cx.listener(move |editor, _ev, window, cx| {
                                    let next = if is_continuous {
                                        ViewMode::Single
                                    } else {
                                        ViewMode::Continuous
                                    };
                                    editor.act(Action::Mode(next), window, cx);
                                }))
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(7.0))
                                        .child(icon(Icon::VcContinuous, 15.0, p.text_primary))
                                        .child(
                                            div()
                                                .font_family(FONT_MONO)
                                                .text_size(px(11.0))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_primary)
                                                .child("Continuous scrolling"),
                                        ),
                                )
                                .child(neo_switch_animated(
                                    ("view-continuous-sw", is_continuous as usize),
                                    is_continuous,
                                    state.ui.reduced_motion,
                                    p,
                                )),
                        )
                        .child(
                            // Reading tint header + cyan pill + recessed 5-swatch tray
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
                                        .child(
                                            div()
                                                .flex()
                                                .flex_row()
                                                .items_center()
                                                .gap(px(5.0))
                                                .child(icon(Icon::Droplet, 13.0, p.text_secondary))
                                                .child(
                                                    div()
                                                        .text_size(px(11.5))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(p.text_primary)
                                                        .child("Reading tint"),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(1.5))
                                                .rounded_full()
                                                .border_2()
                                                .border_color(p.ink)
                                                .bg(p.tile_1)
                                                .font_family(FONT_MONO)
                                                .text_size(px(10.0))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.tile_ink)
                                                .child(tint_badge),
                                        ),
                                )
                                .child(
                                    div()
                                        .p(px(5.0))
                                        .rounded(px(12.0))
                                        .border_2()
                                        .border_color(p.ink)
                                        .bg(p.surface_recessed)
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(5.0))
                                        .children(tints.into_iter().map(
                                            |(id, tint, swatch_bg, swatch_fg, active)| {
                                                div()
                                                    .id(id)
                                                    .flex_1()
                                                    .h(px(28.0))
                                                    .rounded(px(8.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(rgb(swatch_bg))
                                                    .shadow(if active {
                                                        p.shadow_accent_sm()
                                                    } else {
                                                        p.shadow_ctrl_press()
                                                    })
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::Tint(tint),
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .when(active, |el| {
                                                        el.child(icon(
                                                            Icon::Check,
                                                            13.0,
                                                            rgb(swatch_fg).into(),
                                                        ))
                                                    })
                                            },
                                        )),
                                ),
                        )
                        .child(
                            // Continuous Zoom row: [-] slider [+] [95%]
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(6.0))
                                .child(round_step_btn(
                                    "view-zoom-out",
                                    Icon::Minus,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ZoomOut, window, cx);
                                    }),
                                ))
                                .child(div().flex_1().child(neo_slider(
                                    "view-zoom-slider",
                                    zoom_pct,
                                    25.0,
                                    400.0,
                                    5.0,
                                    Action::ZoomPercent,
                                    p,
                                    cx,
                                )))
                                .child(round_step_btn(
                                    "view-zoom-in",
                                    Icon::Plus,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ZoomIn, window, cx);
                                    }),
                                ))
                                .child(
                                    div()
                                        .id("view-zoom-fit-pct")
                                        .h(px(24.0))
                                        .min_w(px(46.0))
                                        .px(px(6.0))
                                        .rounded(px(8.0))
                                        .border_2()
                                        .border_color(p.ink)
                                        .bg(p.surface_elevated)
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(move |s| s.bg(p.primary))
                                        .on_click(cx.listener(|editor, _ev, window, cx| {
                                            editor.act(Action::Fit, window, cx);
                                        }))
                                        .child(
                                            div()
                                                .font_family(num_font)
                                                .text_size(px(10.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_primary)
                                                .child(format!("{}%", zoom_pct.round() as u32)),
                                        ),
                                ),
                        )
                        .child(
                            // Page stepper + Select Text + Flush Cache row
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
                                        .gap(px(5.0))
                                        .child(round_step_btn(
                                            "view-page-prev",
                                            Icon::ChevronLeft,
                                            p,
                                            cx.listener(|editor, _ev, window, cx| {
                                                editor.act(Action::StepPage(-1), window, cx);
                                            }),
                                        ))
                                        .child(
                                            div()
                                                .h(px(26.0))
                                                .min_w(px(58.0))
                                                .px(px(8.0))
                                                .rounded(px(8.0))
                                                .border_2()
                                                .border_color(p.ink)
                                                .bg(p.surface_elevated)
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .font_family(num_font)
                                                .text_size(px(11.0))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_primary)
                                                .child(format!("{cur_page} / {}", state.pages)),
                                        )
                                        .child(round_step_btn(
                                            "view-page-next",
                                            Icon::ChevronRight,
                                            p,
                                            cx.listener(|editor, _ev, window, cx| {
                                                editor.act(Action::StepPage(1), window, cx);
                                            }),
                                        )),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .id("view-menu-select-text")
                                                .size(px(28.0))
                                                .rounded(px(8.0))
                                                .border_2()
                                                .border_color(p.ink)
                                                .bg(if is_select {
                                                    p.primary
                                                } else {
                                                    p.surface_elevated
                                                })
                                                .shadow(p.shadow_ctrl_press())
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .cursor_pointer()
                                                .hover(move |s| s.bg(p.tile_2))
                                                .on_click(cx.listener(|editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::Tool(Tool::Select),
                                                        window,
                                                        cx,
                                                    );
                                                }))
                                                .child(icon(
                                                    Icon::TextCursor,
                                                    13.0,
                                                    if is_select {
                                                        p.primary_fg
                                                    } else {
                                                        p.text_primary
                                                    },
                                                )),
                                        )
                                        .child(
                                            div()
                                                .id("view-menu-flush-cache")
                                                .h(px(28.0))
                                                .px(px(8.0))
                                                .rounded(px(8.0))
                                                .border_2()
                                                .border_color(p.ink)
                                                .bg(p.surface_elevated)
                                                .shadow(p.shadow_ctrl_press())
                                                .flex()
                                                .flex_row()
                                                .items_center()
                                                .gap(px(4.0))
                                                .cursor_pointer()
                                                .hover(move |s| s.bg(p.tile_2))
                                                .on_click(cx.listener(|editor, _ev, window, cx| {
                                                    editor.act(Action::Flush, window, cx);
                                                }))
                                                .child(icon(Icon::RefreshCw, 12.0, p.text_primary))
                                                .child(
                                                    div()
                                                        .font_family(FONT_MONO)
                                                        .text_size(px(10.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(p.text_primary)
                                                        .child("Flush"),
                                                ),
                                        ),
                                ),
                        )
                        .child(menu_divider(p))
                        .child(
                            // Render Quality (DPI + Prefetch Pages — kept compact & scrollable)
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(4.0))
                                        .child(section_header_with_badge(
                                            "Render DPI",
                                            dpi_badge,
                                            num_font,
                                            p,
                                        ))
                                        .child(div().flex().flex_row().gap(px(4.0)).children(
                                            DPI_PRESETS.into_iter().map(|(id, target, label)| {
                                                let active = quality.target_dpi == target;
                                                let next = quality.with_target_dpi(target);
                                                quality_chip(
                                                    id,
                                                    label,
                                                    active,
                                                    num_font,
                                                    p,
                                                    cx.listener(move |editor, _ev, window, cx| {
                                                        editor.act(
                                                            Action::Quality(next),
                                                            window,
                                                            cx,
                                                        );
                                                    }),
                                                )
                                            }),
                                        )),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(4.0))
                                        .child(section_header_with_badge(
                                            "Prefetch Pages",
                                            prefetch_badge,
                                            num_font,
                                            p,
                                        ))
                                        .child(div().flex().flex_row().gap(px(4.0)).children(
                                            PREFETCH_PRESETS.into_iter().map(
                                                |(id, pages, label)| {
                                                    let active = quality.prefetch == pages;
                                                    let next = quality.with_prefetch(pages);
                                                    quality_chip(
                                                        id,
                                                        label,
                                                        active,
                                                        num_font,
                                                        p,
                                                        cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::Quality(next),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ),
                                                    )
                                                },
                                            ),
                                        )),
                                ),
                        ),
                ),
        );

    div()
        .absolute()
        .bottom(px(bottom_offset + 50.0))
        .right(px(right_offset))
        .child(with_nb_entrance(
            card,
            ("view-menu-anim", state.view_menu_anim_gen as usize),
            state.ui.reduced_motion,
            6.0,
        ))
}

fn connected_mode_tile(
    id: &'static str,
    which: Icon,
    label: &'static str,
    active: bool,
    border_right: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let bg = if active {
        p.secondary
    } else {
        p.surface_elevated
    };
    let fg = if active {
        p.secondary_fg
    } else {
        p.text_primary
    };
    div()
        .id(id)
        .flex_1()
        .h(px(52.0))
        .bg(bg)
        .when(border_right, |el| el.border_r_2().border_color(p.ink))
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(4.0))
        .cursor_pointer()
        .hover(move |s| s.bg(if active { p.secondary } else { p.surface_hover }))
        .on_click(on_click)
        .child(icon(which, 18.0, fg))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .child(label),
        )
}

fn connected_fit_tile(
    id: &'static str,
    which: Icon,
    label: &'static str,
    border_right: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .h(px(52.0))
        .px(px(4.0))
        .bg(p.surface_elevated)
        .when(border_right, |el| el.border_r_2().border_color(p.ink))
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(3.0))
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2))
        .on_click(on_click)
        .child(icon(which, 15.0, p.text_primary))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .text_center()
                .line_height(px(12.5))
                .child(label),
        )
}

fn round_step_btn(
    id: &'static str,
    which: Icon,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .size(px(24.0))
        .flex_shrink_0()
        .rounded_full()
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.primary))
        .on_click(on_click)
        .child(icon(which, 12.0, p.text_primary))
}

fn section_header_with_badge(
    text: &'static str,
    badge: String,
    num_font: &'static str,
    p: Palette,
) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .child(
            div()
                .text_size(px(11.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.text_secondary)
                .child(text),
        )
        .child(
            div()
                .px(px(6.0))
                .py(px(1.0))
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .font_family(num_font)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child(badge),
        )
}

fn quality_chip(
    id: &'static str,
    label: &'static str,
    active: bool,
    num_font: &'static str,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let fg = if active { p.primary_fg } else { p.text_primary };
    let bg = if active {
        p.primary
    } else {
        p.surface_elevated
    };

    div()
        .id(id)
        .flex_1()
        .min_w(px(0.0))
        .h(px(25.0))
        .px(px(3.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(
            div()
                .font_family(num_font)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label),
        )
}

fn menu_divider(p: Palette) -> Div {
    div().h(px(2.0)).w_full().bg(p.ink).opacity(0.22)
}
