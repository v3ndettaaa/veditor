use crate::app::{Action, Editor, State, Tool};
use crate::pdf::tint::Tint;
use crate::viewer::ViewMode;
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, div, px, rgb};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette, VIEW_POPOVER_W};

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

/// Renders the bottom-right View & Page Settings popover directly above the zoom capsule.
/// Sized compactly (~395 px tall) so every control stays visible and clear of the header
/// and floating toolbar even at the minimum 800×600 window size.
pub fn render(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let is_continuous = matches!(state.mode, ViewMode::Continuous);
    let is_single = matches!(state.mode, ViewMode::Single);
    let is_two_page = matches!(state.mode, ViewMode::TwoPage);
    let is_select = matches!(state.tool, Tool::Select);
    let quality = state.quality;

    let mode_badge = match state.mode {
        ViewMode::Continuous => "Continuous",
        ViewMode::Single => "Single",
        ViewMode::TwoPage => "Two-Page",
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
            0x1f2937u32,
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

    div()
        .absolute()
        .bottom(px(68.0))
        .right(px(16.0))
        .w(px(VIEW_POPOVER_W))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(16.0))
        .shadow(p.shadow_card())
        .p(px(10.0))
        .flex()
        .flex_col()
        .gap(px(7.0))
        .occlude()
        .child(
            // Popover header: title + active layout badge + close toggle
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
                                .child("View & Page"),
                        )
                        .child(
                            div()
                                .px(px(7.0))
                                .py(px(1.0))
                                .rounded_full()
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .font_family(FONT_MONO)
                                .text_size(px(10.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.tile_ink)
                                .child(mode_badge),
                        ),
                )
                .child(
                    div()
                        .id("view-menu-close")
                        .size(px(24.0))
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
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::ViewMenu, window, cx);
                        }))
                        .child(icon(Icon::X, 12.0, p.text_primary)),
                ),
        )
        .child(
            // Page Layout section: Continuous / Single / Two-Page
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(section_label("Page Layout", p))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(mode_tile(
                            "view-mode-continuous",
                            Icon::Rows2,
                            "Continuous",
                            is_continuous,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::Continuous), window, cx);
                            }),
                        ))
                        .child(mode_tile(
                            "view-mode-single",
                            Icon::File,
                            "Single",
                            is_single,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::Single), window, cx);
                            }),
                        ))
                        .child(mode_tile(
                            "view-mode-two-page",
                            Icon::BookOpen,
                            "Two-Page",
                            is_two_page,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::TwoPage), window, cx);
                            }),
                        )),
                ),
        )
        .child(
            // Zoom Fit section: Fit Width / Fit Page / Fit Height
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(section_label("Zoom Fit", p))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(fit_tile(
                            "view-fit-width",
                            Icon::MoveHorizontal,
                            "Width",
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Fit, window, cx);
                            }),
                        ))
                        .child(fit_tile(
                            "view-fit-page",
                            Icon::Maximize2,
                            "Page",
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::FitPage, window, cx);
                            }),
                        ))
                        .child(fit_tile(
                            "view-fit-height",
                            Icon::MoveVertical,
                            "Height",
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::FitHeight, window, cx);
                            }),
                        )),
                ),
        )
        .child(menu_divider(p))
        .child(
            // Reading Tint section: 5 document paper swatches
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_header_with_badge(
                    "Reading Tint",
                    tint_badge.to_owned(),
                    p,
                ))
                .child(
                    div()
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
                                    .p(px(2.0))
                                    .rounded(px(9.0))
                                    .border_2()
                                    .border_color(if active {
                                        p.accent_shadow
                                    } else {
                                        gpui::transparent_black()
                                    })
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::Tint(tint), window, cx);
                                    }))
                                    .child(
                                        div()
                                            .size_full()
                                            .rounded(px(6.0))
                                            .border_2()
                                            .border_color(p.ink)
                                            .bg(rgb(swatch_bg))
                                            .shadow(p.shadow_ctrl_sm())
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .when(active, |el| {
                                                el.child(icon(
                                                    Icon::Check,
                                                    13.0,
                                                    rgb(swatch_fg).into(),
                                                ))
                                            }),
                                    )
                            },
                        )),
                ),
        )
        .child(menu_divider(p))
        .child(
            // Render Quality section: Target DPI + Max Prefetch Pages
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(section_header_with_badge("Render DPI", dpi_badge, p))
                        .child(div().flex().flex_row().gap(px(4.0)).children(
                            DPI_PRESETS.into_iter().map(|(id, target, label)| {
                                let active = quality.target_dpi == target;
                                let next = quality.with_target_dpi(target);
                                quality_chip(
                                    id,
                                    label,
                                    active,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::Quality(next), window, cx);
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
                            p,
                        ))
                        .child(div().flex().flex_row().gap(px(5.0)).children(
                            PREFETCH_PRESETS.into_iter().map(|(id, pages, label)| {
                                let active = quality.prefetch == pages;
                                let next = quality.with_prefetch(pages);
                                quality_chip(
                                    id,
                                    label,
                                    active,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::Quality(next), window, cx);
                                    }),
                                )
                            }),
                        )),
                ),
        )
        .child(menu_divider(p))
        .child(
            // Footer actions: Select PDF Text + Flush Render Cache
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(5.0))
                .child(
                    div()
                        .id("view-menu-select-text")
                        .flex_1()
                        .h(px(30.0))
                        .px(px(7.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(if is_select {
                            p.primary
                        } else {
                            p.surface_elevated
                        })
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_center()
                        .gap(px(5.0))
                        .cursor_pointer()
                        .hover(move |s| {
                            s.bg(if is_select { p.tile_2 } else { p.surface_hover })
                                .shadow(p.shadow_ctrl())
                        })
                        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Tool(Tool::Select), window, cx);
                        }))
                        .child(icon(
                            Icon::TextCursor,
                            13.0,
                            if is_select {
                                p.primary_fg
                            } else {
                                p.text_primary
                            },
                        ))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(10.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(if is_select {
                                    p.primary_fg
                                } else {
                                    p.text_primary
                                })
                                .whitespace_nowrap()
                                .child("Select Text"),
                        ),
                )
                .child(
                    div()
                        .id("view-menu-flush-cache")
                        .flex_1()
                        .h(px(30.0))
                        .px(px(7.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_center()
                        .gap(px(5.0))
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
                        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::Flush, window, cx);
                        }))
                        .child(icon(Icon::RefreshCw, 12.5, p.text_primary))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(10.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .whitespace_nowrap()
                                .child("Flush Cache"),
                        ),
                ),
        )
}

fn section_label(text: &'static str, p: Palette) -> Div {
    div()
        .text_size(px(11.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(p.text_secondary)
        .child(text)
}

fn section_header_with_badge(text: &'static str, badge: String, p: Palette) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .child(section_label(text, p))
        .child(
            div()
                .px(px(6.0))
                .py(px(1.0))
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .font_family(FONT_MONO)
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
        .h(px(26.0))
        .px(px(3.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if active { p.tile_2 } else { p.surface_hover })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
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

fn mode_tile(
    id: &'static str,
    which: Icon,
    label: &'static str,
    active: bool,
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
        .h(px(38.0))
        .px(px(4.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(2.0))
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if active { p.tile_2 } else { p.surface_hover })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(icon(which, 14.0, fg))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label),
        )
}

fn fit_tile(
    id: &'static str,
    which: Icon,
    label: &'static str,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .min_w(px(0.0))
        .h(px(30.0))
        .px(px(5.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(4.0))
        .cursor_pointer()
        .hover(move |s| s.bg(p.surface_hover).shadow(p.shadow_ctrl()))
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(icon(which, 12.5, p.text_primary))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .whitespace_nowrap()
                .child(label),
        )
}

fn menu_divider(p: Palette) -> Div {
    div().h(px(2.0)).w_full().bg(p.ink).opacity(0.22)
}
