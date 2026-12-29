use crate::app::{
    Action, CustomToolbarSlot, Editor, GroupMoveAction, NeoPalette, NumberFont, ProfileFormMode,
    RenderQuality, SUPPORTED_LIBRARY_TOOLS, SettingsTab, ShortcutAction, SlotDraftChange,
    SlotPreset, State, TabDisplayMode, ThemeMode, ToastKind, Tool, ToolIconStyle,
    ToolLibraryCategory, ToolbarDock, ToolbarPopoverTrigger, UiDensity, id_to_supported_tool,
    is_selection_id, is_supported_configurable, tool_description, tool_short_label, tool_to_id,
};
use crate::ink::{
    EraserCursor, EraserMode, HighlighterBlendMode, HighlighterCursor, HighlighterTip, PenCursor,
    PenMode, SmoothingPreset,
};
use crate::input::{PressureCurve, PressureStrength, SpacebarBehavior};
use crate::pdf::tint::Tint;
use crate::viewer::ViewMode;
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, Div, FontWeight, MouseButton, anchored, deferred, div, point, px, rgb,
};

use super::color_picker::{render_color_hex_trigger, render_palette_swatch_strip};
use super::icons::{Icon, icon, render_tool_icon, render_toolbar_item_icon};
use super::theme::{
    ACCENT_PRESETS, FONT_MONO, Palette, SHELF_HEADER_H, dot_grid_layer, format_width,
    neo_logo_badge,
};
use super::toolbar::{
    ERASER_WIDTH_PRESETS, HL_COLOR_SWATCHES, HL_WIDTH_PRESETS, PEN_COLOR_SWATCHES,
    PEN_WIDTH_PRESETS, render_eraser_preview, render_live_highlighter_preview,
    render_live_pen_preview,
};
use super::widgets::{modal_backdrop, neo_kbd, neo_slider, neo_switch_animated, with_nb_entrance};

/// Fullscreen / Focus Mode dropdown menu anchored cleanly beneath the right utility cluster.
pub fn render_fullscreen_menu(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let top_y = if state.show_shelf {
        SHELF_HEADER_H + 6.0
    } else {
        state.ui.metrics().header_h + 6.0
    };
    let right_x = if state.show_shelf { 28.0 } else { 12.0 };
    let has_doc = !state.show_shelf && state.pages > 0;

    let card = div()
        .id("fullscreen-menu-card")
        .w(px(264.0))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(14.0))
        .shadow(p.shadow_card())
        .p(px(8.0))
        .flex()
        .flex_col()
        .gap(px(5.0))
        .occlude()
        .child(
            div()
                .px(px(6.0))
                .py(px(3.0))
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_muted)
                .child("VIEW & FOCUS"),
        )
        .child(fs_menu_row(
            "fs-menu-window",
            Icon::Expand,
            if state.is_fullscreen {
                "Exit Fullscreen"
            } else {
                "Fullscreen Window"
            },
            "F11",
            true,
            state.is_fullscreen,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleFullscreen, window, cx);
            }),
        ))
        .child(fs_menu_row(
            "fs-menu-focus",
            Icon::Sparkles,
            if state.ui.focus_mode {
                "Exit Focus Mode"
            } else {
                "Focus Mode"
            },
            "F",
            has_doc,
            state.ui.focus_mode,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleFocusMode, window, cx);
            }),
        ))
        .child(div().h(px(2.0)).w_full().bg(p.ink).opacity(0.22))
        .child(
            div()
                .id("fs-menu-autohide")
                .px(px(8.0))
                .py(px(6.0))
                .rounded(px(9.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.surface_hover))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleAutoHideHeader, window, cx);
                }))
                .child(
                    div()
                        .text_size(px(11.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.text_primary)
                        .child("Auto-hide Header"),
                )
                .child(neo_switch_animated(
                    (
                        "fs-autohide-sw",
                        state.ui.auto_hide_header_in_fullscreen as usize,
                    ),
                    state.ui.auto_hide_header_in_fullscreen,
                    state.ui.reduced_motion,
                    p,
                )),
        );

    let shield = div()
        .id("fullscreen-menu-backdrop")
        .w(px(state.window_width.max(1.0)))
        .h(px(state.window_height.max(1.0)))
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
        );

    div()
        .child(
            deferred(anchored().position(point(px(0.0), px(0.0))).child(shield)).with_priority(30),
        )
        .child(
            deferred(
                anchored()
                    .position(point(
                        px((state.window_width - 264.0 - right_x).max(8.0)),
                        px(top_y),
                    ))
                    .snap_to_window_with_margin(px(8.0))
                    .child(with_nb_entrance(
                        card,
                        ("fs-menu-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -5.0,
                    )),
            )
            .with_priority(31),
        )
}

#[allow(clippy::too_many_arguments)]
fn fs_menu_row(
    id: &'static str,
    which: Icon,
    label: &'static str,
    shortcut: &'static str,
    enabled: bool,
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
    let base = div()
        .id(id)
        .h(px(34.0))
        .px(px(9.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(8.0))
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .child(icon(which, 14.0, fg))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(fg)
                        .child(label),
                ),
        )
        .child(neo_kbd(shortcut, p));

    if enabled {
        base.cursor_pointer()
            .hover(move |s| s.bg(if active { p.primary } else { p.tile_2 }))
            .on_click(on_click)
    } else {
        base.opacity(0.45).cursor_not_allowed()
    }
}

/// Renders the Neo-Brutalist Command Palette (`Ctrl+K`).
pub fn render_command_palette(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let w = 580.0_f32.min((state.window_width - 32.0).max(320.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = (state.window_height * 0.12).clamp(48.0, 120.0);
    let max_list_h = (state.window_height - y - 160.0).clamp(160.0, 380.0);

    let card = div()
        .id("command-palette-card")
        .w(px(w))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .overflow_hidden()
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .px(px(14.0))
                .py(px(12.0))
                .rounded_t(px(16.0))
                .border_b_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .size(px(30.0))
                        .flex_shrink_0()
                        .rounded(px(8.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.tile_1)
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(Icon::Command, 15.0, p.tile_ink)),
                )
                .when_some(state.palette_field.clone(), |el, field| {
                    el.child(div().flex_1().min_w(px(0.0)).child(field))
                })
                .child(neo_kbd("Esc", p)),
        )
        .child(
            div()
                .id("command-palette-list")
                .max_h(px(max_list_h))
                .overflow_y_scroll()
                .p(px(10.0))
                .flex()
                .flex_col()
                .gap(px(5.0))
                .when(state.palette_commands.is_empty(), |el| {
                    el.child(
                        div()
                            .py(px(28.0))
                            .text_center()
                            .font_family(FONT_MONO)
                            .text_size(px(12.5))
                            .text_color(p.text_secondary)
                            .child("No matching commands."),
                    )
                })
                .children(state.palette_commands.iter().enumerate().map(|(ix, cmd)| {
                    let selected = ix == state.palette_selected;
                    div()
                        .id(("palette-cmd", ix))
                        .w_full()
                        .px(px(10.0))
                        .py(px(8.0))
                        .rounded(px(10.0))
                        .border_2()
                        .border_color(if selected {
                            p.ink
                        } else {
                            gpui::transparent_black()
                        })
                        .bg(if selected {
                            p.primary
                        } else {
                            p.surface_elevated
                        })
                        .when(selected, |el| el.shadow(p.shadow_ctrl_sm()))
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .cursor_pointer()
                        .hover(move |s| {
                            s.bg(if selected { p.primary } else { p.surface_hover })
                                .border_color(p.ink)
                        })
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::ExecutePaletteCommand(ix), window, cx);
                        }))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(8.0))
                                .min_w(px(0.0))
                                .child(
                                    div()
                                        .px(px(6.0))
                                        .py(px(1.5))
                                        .rounded(px(6.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(if selected {
                                            p.surface_elevated
                                        } else {
                                            p.surface_recessed
                                        })
                                        .font_family(FONT_MONO)
                                        .text_size(px(9.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child(cmd.category),
                                )
                                .child(
                                    div()
                                        .truncate()
                                        .font_family(FONT_MONO)
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(if selected {
                                            p.primary_fg
                                        } else {
                                            p.text_primary
                                        })
                                        .child(cmd.title.clone()),
                                ),
                        )
                        .when_some(cmd.shortcut.as_deref(), |el, sc| el.child(neo_kbd(sc, p)))
                })),
        )
        .child(
            div()
                .px(px(14.0))
                .py(px(8.0))
                .rounded_b(px(16.0))
                .border_t_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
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
                        .child(neo_kbd("↑↓", p))
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(p.text_secondary)
                                .child("Navigate"),
                        )
                        .child(neo_kbd("Enter", p))
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(p.text_secondary)
                                .child("Run"),
                        ),
                )
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .text_color(p.text_muted)
                        .child(format!("{} commands", state.palette_commands.len())),
                ),
        );

    div()
        .child(modal_backdrop(
            "command-palette-backdrop",
            40,
            state.window_width,
            state.window_height,
            |editor, window, cx| editor.act(Action::CloseCommandPalette, window, cx),
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("palette-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -8.0,
                    )),
            )
            .with_priority(41),
        )
}

/// Renders the Neo-Brutalist Tool Library Modal (`+` button on toolbar or Settings → Toolbar, `TBR-02`).
pub fn render_tool_library_modal(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let w = 660.0_f32.min((state.window_width - 32.0).max(340.0));
    let h = 540.0_f32.min((state.window_height - 44.0).max(320.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - h) * 0.5).max(22.0);
    let profile = state.toolbar_profiles.active();
    let query = state.tool_library_query.trim().to_lowercase();

    let matching_tools: Vec<Tool> = SUPPORTED_LIBRARY_TOOLS
        .iter()
        .copied()
        .filter(|&tool| state.tool_library_category.matches_tool(tool))
        .filter(|&tool| {
            if query.is_empty() {
                return true;
            }
            tool_short_label(tool).to_lowercase().contains(&query)
                || tool_description(tool).to_lowercase().contains(&query)
                || tool_to_id(tool).contains(&query)
        })
        .collect();

    let supported_slots: Vec<&CustomToolbarSlot> = profile
        .custom_slots
        .iter()
        .filter(|slot| slot.is_supported())
        .filter(|slot| {
            let tool = slot.supported_tool().unwrap_or(Tool::Pen);
            if !state.tool_library_category.matches_tool(tool) {
                return false;
            }
            if query.is_empty() {
                return true;
            }
            slot.display_name(&profile.custom_slots)
                .to_lowercase()
                .contains(&query)
                || slot.summary().to_lowercase().contains(&query)
                || slot.tool_id.contains(&query)
        })
        .collect();

    let active_count = profile.visible_supported_flat_ids().len();
    let custom_count = profile
        .custom_slots
        .iter()
        .filter(|s| s.is_supported())
        .count();

    let card = div()
        .id("tool-library-modal-card")
        .w(px(w))
        .h(px(h))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .overflow_hidden()
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .flex_shrink_0()
                .px(px(18.0))
                .py(px(13.0))
                .rounded_t(px(16.0))
                .border_b_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(10.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(10.0))
                        .child(
                            div()
                                .size(px(34.0))
                                .rounded(px(10.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(icon(Icon::Layers, 17.0, p.tile_ink)),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(15.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("Tool Library"),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(p.text_secondary)
                                        .child("Toggle built-in tools or create independent custom presets."),
                                ),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .child(neo_kbd("Esc", p))
                        .child(modal_close_btn(
                            "tool-library-close-btn",
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::CloseToolLibrary, window, cx);
                            }),
                        )),
                ),
        )
        .child(
            div()
                .flex_shrink_0()
                .px(px(16.0))
                .py(px(10.0))
                .border_b_2()
                .border_color(p.ink)
                .bg(p.surface)
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .when_some(state.tool_library_field.clone(), |el, field| {
                            el.child(div().flex_1().min_w(px(0.0)).child(field))
                        })
                        .when(!state.tool_library_query.is_empty(), |el| {
                            el.child(
                                div()
                                    .id("tool-library-clear-search")
                                    .h(px(32.0))
                                    .px(px(10.0))
                                    .rounded(px(8.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(p.surface_elevated)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(move |s| s.bg(p.tile_4))
                                    .on_click(cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ClearToolLibrarySearch, window, cx);
                                    }))
                                    .child(icon(Icon::X, 13.0, p.text_primary)),
                            )
                        }),
                )
                .child(
                    div().flex().flex_row().gap(px(6.0)).children(
                        ToolLibraryCategory::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, cat)| {
                                let active = state.tool_library_category == cat;
                                div()
                                    .id(("tool-lib-cat", ix))
                                    .h(px(28.0))
                                    .px(px(12.0))
                                    .rounded(px(8.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(if active {
                                        p.primary
                                    } else {
                                        p.surface_elevated
                                    })
                                    .shadow(p.shadow_ctrl_press())
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(move |s| {
                                        s.bg(if active { p.primary } else { p.surface_hover })
                                    })
                                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::ToolLibraryCategory(cat), window, cx);
                                    }))
                                    .child(
                                        div()
                                            .font_family(FONT_MONO)
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(if active {
                                                p.primary_fg
                                            } else {
                                                p.text_primary
                                            })
                                            .child(cat.label()),
                                    )
                            }),
                    ),
                ),
        )
        .child(
            div()
                .id("tool-library-scroll")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .p(px(16.0))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .when(matching_tools.is_empty() && supported_slots.is_empty(), |el| {
                    el.child(
                        div()
                            .py(px(32.0))
                            .text_center()
                            .font_family(FONT_MONO)
                            .text_size(px(12.5))
                            .text_color(p.text_secondary)
                            .child("No matching tools or presets."),
                    )
                })
                .when(!matching_tools.is_empty(), |el| {
                    el.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(8.0))
                            .child(settings_section_title("Built-in Tools", p))
                            .children(matching_tools.into_iter().enumerate().map(|(ix, tool)| {
                                let tid = tool_to_id(tool);
                                let on_bar = !profile.is_hidden(tid);
                                let configurable = is_supported_configurable(tool);
                                let slot_count = profile
                                    .custom_slots
                                    .iter()
                                    .filter(|s| s.supported_tool() == Some(tool))
                                    .count();
                                let tile_bg = match tool {
                                    Tool::Pen => p.tile_1,
                                    Tool::Highlighter => p.tile_2,
                                    Tool::Eraser => p.tile_4,
                                    _ => p.tile_5,
                                };
                                let ink_col = match tool {
                                    Tool::Pen => Some(state.builtin_ink.pen_color),
                                    Tool::Highlighter => Some(state.builtin_ink.highlighter_color),
                                    _ => None,
                                };

                                div()
                                    .id(("tool-lib-card", ix))
                                    .p(px(11.0))
                                    .rounded(px(12.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(p.surface_elevated)
                                    .shadow(p.shadow_ctrl_sm())
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(10.0))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .gap(px(10.0))
                                            .child(
                                                div()
                                                    .size(px(38.0))
                                                    .flex_shrink_0()
                                                    .rounded(px(10.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(tile_bg)
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .child(render_tool_icon(
                                                        tool,
                                                        state.ui.tool_icon_style,
                                                        19.0,
                                                        p.tile_ink,
                                                        ink_col,
                                                        p,
                                                    )),
                                            )
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w(px(0.0))
                                                    .flex()
                                                    .flex_col()
                                                    .gap(px(2.0))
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
                                                                    .child(tool_short_label(tool)),
                                                            )
                                                            .when(slot_count > 0, |inner| {
                                                                inner.child(
                                                                    div()
                                                                        .px(px(6.0))
                                                                        .py(px(1.0))
                                                                        .rounded_full()
                                                                        .border_1()
                                                                        .border_color(p.ink)
                                                                        .bg(p.tile_3)
                                                                        .font_family(FONT_MONO)
                                                                        .text_size(px(9.5))
                                                                        .font_weight(
                                                                            FontWeight::BOLD,
                                                                        )
                                                                        .text_color(p.tile_ink)
                                                                        .child(format!(
                                                                            "{slot_count} preset{}",
                                                                            if slot_count == 1 {
                                                                                ""
                                                                            } else {
                                                                                "s"
                                                                            }
                                                                        )),
                                                                )
                                                            }),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_size(px(11.0))
                                                            .text_color(p.text_secondary)
                                                            .child(tool_description(tool)),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .gap(px(6.0))
                                            .flex_shrink_0()
                                            .when(configurable, |inner| {
                                                inner.child(
                                                    div()
                                                        .id(("tool-lib-new-preset", ix))
                                                        .h(px(30.0))
                                                        .px(px(10.0))
                                                        .rounded(px(8.0))
                                                        .border_2()
                                                        .border_color(p.ink)
                                                        .bg(p.secondary)
                                                        .shadow(p.shadow_ctrl_press())
                                                        .flex()
                                                        .flex_row()
                                                        .items_center()
                                                        .gap(px(4.0))
                                                        .cursor_pointer()
                                                        .hover(move |s| s.shadow(p.shadow_ctrl_sm()))
                                                        .on_click(cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::OpenNewSlotEditor(tool),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ))
                                                        .child(icon(
                                                            Icon::Plus,
                                                            12.0,
                                                            p.secondary_fg,
                                                        ))
                                                        .child(
                                                            div()
                                                                .font_family(FONT_MONO)
                                                                .text_size(px(10.5))
                                                                .font_weight(FontWeight::BOLD)
                                                                .text_color(p.secondary_fg)
                                                                .child("Preset"),
                                                        ),
                                                )
                                            })
                                            .child(
                                                div()
                                                    .id(("tool-lib-toggle", ix))
                                                    .h(px(30.0))
                                                    .px(px(10.0))
                                                    .rounded(px(8.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(if on_bar { p.tile_5 } else { p.primary })
                                                    .shadow(p.shadow_ctrl_press())
                                                    .flex()
                                                    .flex_row()
                                                    .items_center()
                                                    .gap(px(4.0))
                                                    .cursor_pointer()
                                                    .hover(move |s| s.shadow(p.shadow_ctrl_sm()))
                                                    .on_click(cx.listener(
                                                        move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::ToggleToolbarBuiltinTool(
                                                                    tool,
                                                                ),
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .child(icon(
                                                        if on_bar { Icon::Check } else { Icon::Plus },
                                                        12.0,
                                                        if on_bar {
                                                            p.tile_ink
                                                        } else {
                                                            p.primary_fg
                                                        },
                                                    ))
                                                    .child(
                                                        div()
                                                            .font_family(FONT_MONO)
                                                            .text_size(px(10.5))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(if on_bar {
                                                                p.tile_ink
                                                            } else {
                                                                p.primary_fg
                                                            })
                                                            .child(if on_bar {
                                                                "On Toolbar"
                                                            } else {
                                                                "Add"
                                                            }),
                                                    ),
                                            ),
                                    )
                            })),
                    )
                })
                .when(!supported_slots.is_empty(), |el| {
                    el.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(8.0))
                            .child(settings_section_title("Custom Presets", p))
                            .children(supported_slots.into_iter().enumerate().map(|(ix, slot)| {
                                let tool = slot.supported_tool().unwrap_or(Tool::Pen);
                                let hidden = profile.is_hidden(&slot.id);
                                let edit_id = slot.id.clone();
                                let toggle_id = slot.id.clone();
                                let del_id = slot.id.clone();
                                let color = slot.primary_color();

                                div()
                                    .id(("tool-lib-slot", ix))
                                    .p(px(10.0))
                                    .rounded(px(11.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(p.surface_elevated)
                                    .shadow(p.shadow_ctrl_press())
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .size(px(32.0))
                                                    .flex_shrink_0()
                                                    .rounded(px(8.0))
                                                    .border_2()
                                                    .border_color(p.ink)
                                                    .bg(p.surface)
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .child(render_tool_icon(
                                                        tool,
                                                        state.ui.tool_icon_style,
                                                        16.0,
                                                        p.text_primary,
                                                        color,
                                                        p,
                                                    )),
                                            )
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w(px(0.0))
                                                    .flex()
                                                    .flex_col()
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .flex_row()
                                                            .items_center()
                                                            .gap(px(6.0))
                                                            .child(
                                                                div()
                                                                    .truncate()
                                                                    .font_family(FONT_MONO)
                                                                    .text_size(px(12.0))
                                                                    .font_weight(FontWeight::BOLD)
                                                                    .text_color(p.text_primary)
                                                                    .child(slot.display_name(
                                                                        &profile.custom_slots,
                                                                    )),
                                                            )
                                                            .when_some(color, |inner, col| {
                                                                inner.child(
                                                                    div()
                                                                        .size(px(9.0))
                                                                        .rounded_full()
                                                                        .border_1()
                                                                        .border_color(p.ink)
                                                                        .bg(rgb(col)),
                                                                )
                                                            }),
                                                    )
                                                    .child(
                                                        div()
                                                            .truncate()
                                                            .text_size(px(10.5))
                                                            .text_color(p.text_secondary)
                                                            .child(slot.summary()),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .gap(px(5.0))
                                            .flex_shrink_0()
                                            .child(small_pill_btn(
                                                ("lib-slot-edit", ix),
                                                "Edit",
                                                p.surface,
                                                p.text_primary,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::OpenEditSlotEditor(edit_id.clone()),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                            .child(small_pill_btn(
                                                ("lib-slot-vis", ix),
                                                if hidden { "Show" } else { "Hide" },
                                                if hidden { p.tile_5 } else { p.surface },
                                                if hidden { p.tile_ink } else { p.text_primary },
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    if hidden {
                                                        editor.act(
                                                            Action::RestoreToolbarSlot(
                                                                toggle_id.clone(),
                                                            ),
                                                            window,
                                                            cx,
                                                        );
                                                    } else {
                                                        editor.act(
                                                            Action::HideToolbarItem(
                                                                toggle_id.clone(),
                                                            ),
                                                            window,
                                                            cx,
                                                        );
                                                    }
                                                }),
                                            ))
                                            .child(small_icon_btn(
                                                ("lib-slot-del", ix),
                                                Icon::Trash2,
                                                p.tile_4,
                                                p.tile_ink,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::DeleteToolbarSlot(del_id.clone()),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            )),
                                    )
                            })),
                    )
                }),
        )
        .child(
            div()
                .flex_shrink_0()
                .px(px(16.0))
                .py(px(10.0))
                .rounded_b(px(16.0))
                .border_t_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_secondary)
                        .child(format!(
                            "{active_count} active on toolbar · {custom_count} custom preset{}",
                            if custom_count == 1 { "" } else { "s" }
                        )),
                )
                .child(dialog_btn(
                    "tool-library-done-btn",
                    "Done",
                    p.primary,
                    p.primary_fg,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CloseToolLibrary, window, cx);
                    }),
                )),
        );

    div()
        .child(modal_backdrop(
            "tool-library-backdrop",
            54,
            state.window_width,
            state.window_height,
            |editor, window, cx| editor.act(Action::CloseToolLibrary, window, cx),
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("tool-lib-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -8.0,
                    )),
            )
            .with_priority(55),
        )
}

/// Renders the Neo-Brutalist Custom Tool Preset Editor Modal (`TBR-02`).
pub fn render_slot_editor_modal(
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Option<Div> {
    let draft = state.slot_editor.as_ref()?;
    let w = 472.0_f32.min((state.window_width - 32.0).max(320.0));
    let h = 560.0_f32.min((state.window_height - 44.0).max(340.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - h) * 0.5).max(22.0);
    let slot_picker_anchor = crate::app::ColorPickerAnchor {
        left: x + w - 280.0,
        top: y + 180.0,
        width: 260.0,
        height: 40.0,
    };
    let is_edit = draft.editing_slot_id.is_some();
    let heading = format!(
        "{} {} Preset",
        if is_edit { "Edit" } else { "New" },
        tool_short_label(draft.tool)
    );
    let preview_ink = draft.preset.apply_to_ink(&state.ink);
    let dark_paper = state.tint.is_dark();
    let reduced = state.ui.reduced_motion;

    let preview_box = match &draft.preset {
        SlotPreset::Pen(_) => div()
            .h(px(62.0))
            .w_full()
            .flex_shrink_0()
            .rounded(px(11.0))
            .border_2()
            .border_color(p.ink)
            .bg(p.surface_elevated)
            .overflow_hidden()
            .relative()
            .child(render_live_pen_preview(preview_ink, p)),
        SlotPreset::Highlighter(_) => div()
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
            .child(render_live_highlighter_preview(preview_ink, dark_paper)),
        SlotPreset::Eraser(es) => div()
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
            .child(render_eraser_preview(es.width, p)),
        SlotPreset::Preserved { .. } => div(),
    };

    let controls: Div = match &draft.preset {
        SlotPreset::Pen(ps) => {
            let active_mode = ps.mode;
            let active_width = ps.width;
            let active_opacity = ps.opacity;
            let active_color = ps.color & 0x00ff_ffff;
            let active_cursor = ps.cursor;
            div()
                .flex()
                .flex_col()
                .gap(px(11.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Pen Mode", p))
                        .child(div().flex().flex_row().gap(px(6.0)).children(
                            PenMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                                settings_choice_btn(
                                    ("slot-pen-mode", ix),
                                    mode.label(),
                                    active_mode == mode,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(
                                            Action::UpdateSlotDraft(SlotDraftChange::PenMode(mode)),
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
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .child(settings_section_title("Stroke Size", p))
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(4.0))
                                        .children(PEN_WIDTH_PRESETS.into_iter().enumerate().map(
                                            |(ix, w_val)| {
                                                let active = (active_width - w_val).abs() < 0.35;
                                                small_pill_btn(
                                                    ("slot-pen-w", ix),
                                                    format!("{}px", format_width(w_val)),
                                                    if active {
                                                        p.primary
                                                    } else {
                                                        p.surface_elevated
                                                    },
                                                    if active {
                                                        p.primary_fg
                                                    } else {
                                                        p.text_primary
                                                    },
                                                    p,
                                                    cx.listener(move |editor, _ev, window, cx| {
                                                        editor.act(
                                                            Action::UpdateSlotDraft(
                                                                SlotDraftChange::PenWidth(w_val),
                                                            ),
                                                            window,
                                                            cx,
                                                        );
                                                    }),
                                                )
                                            },
                                        )),
                                ),
                        )
                        .child(neo_slider(
                            "slot-pen-width-slider",
                            active_width,
                            0.5,
                            24.0,
                            0.5,
                            |v| Action::UpdateSlotDraft(SlotDraftChange::PenWidth(v)),
                            p,
                            cx,
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .child(settings_section_title("Opacity", p))
                                .child(neo_kbd(
                                    format!("{}%", (active_opacity * 100.0).round() as u32),
                                    p,
                                )),
                        )
                        .child(neo_slider(
                            "slot-pen-opacity-slider",
                            active_opacity,
                            0.05,
                            1.0,
                            0.05,
                            |v| Action::UpdateSlotDraft(SlotDraftChange::PenOpacity(v)),
                            p,
                            cx,
                        )),
                )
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
                                .justify_between()
                                .child(settings_section_title("Ink Color", p))
                                .child(render_color_hex_trigger(
                                    "slot-pen-color-hex-btn",
                                    active_color,
                                    crate::app::ColorPickerTarget::SlotDraftPen,
                                    slot_picker_anchor,
                                    p,
                                    cx,
                                )),
                        )
                        .child(render_palette_swatch_strip(
                            "slot-pen-col",
                            &PEN_COLOR_SWATCHES,
                            &state.custom_palette,
                            active_color,
                            |c| Action::UpdateSlotDraft(SlotDraftChange::PenColor(c)),
                            crate::app::ColorPickerTarget::SlotDraftPen,
                            slot_picker_anchor,
                            p,
                            cx,
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Cursor", p))
                        .child(div().flex().flex_row().gap(px(5.0)).children(
                            PenCursor::ALL.into_iter().enumerate().map(|(ix, cur)| {
                                settings_choice_btn(
                                    ("slot-pen-cur", ix),
                                    cur.label(),
                                    active_cursor == cur,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(
                                            Action::UpdateSlotDraft(SlotDraftChange::PenCursor(
                                                cur,
                                            )),
                                            window,
                                            cx,
                                        );
                                    }),
                                )
                            }),
                        )),
                )
        }
        SlotPreset::Highlighter(hs) => {
            let active_tip = hs.tip;
            let active_w = hs.width;
            let active_op = hs.opacity;
            let active_col = hs.color & 0x00ff_ffff;
            let active_blend = hs.blend_mode;
            let active_cur = hs.cursor;
            let straight = hs.straight_line;
            let pressure = hs.pressure_enabled;
            div()
                .flex()
                .flex_col()
                .gap(px(11.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Tip Shape", p))
                        .child(
                            div().flex().flex_row().gap(px(6.0)).children(
                                HighlighterTip::ALL
                                    .into_iter()
                                    .enumerate()
                                    .map(|(ix, tip)| {
                                        settings_choice_btn(
                                            ("slot-hl-tip", ix),
                                            tip.label(),
                                            active_tip == tip,
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::UpdateSlotDraft(
                                                        SlotDraftChange::HlTip(tip),
                                                    ),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    }),
                            ),
                        ),
                )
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
                                .justify_between()
                                .child(settings_section_title("Width", p))
                                .child(div().flex().flex_row().gap(px(4.0)).children(
                                    HL_WIDTH_PRESETS.into_iter().enumerate().map(|(ix, w_val)| {
                                        let active = (active_w - w_val).abs() < 1.0;
                                        small_pill_btn(
                                            ("slot-hl-w", ix),
                                            format!("{}px", format_width(w_val)),
                                            if active {
                                                p.primary
                                            } else {
                                                p.surface_elevated
                                            },
                                            if active { p.primary_fg } else { p.text_primary },
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::UpdateSlotDraft(
                                                        SlotDraftChange::HlWidth(w_val),
                                                    ),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    }),
                                )),
                        )
                        .child(neo_slider(
                            "slot-hl-width-slider",
                            active_w,
                            6.0,
                            64.0,
                            2.0,
                            |v| Action::UpdateSlotDraft(SlotDraftChange::HlWidth(v)),
                            p,
                            cx,
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .child(settings_section_title("Opacity", p))
                                .child(neo_kbd(
                                    format!("{}%", (active_op * 100.0).round() as u32),
                                    p,
                                )),
                        )
                        .child(neo_slider(
                            "slot-hl-opacity-slider",
                            active_op,
                            0.10,
                            0.90,
                            0.05,
                            |v| Action::UpdateSlotDraft(SlotDraftChange::HlOpacity(v)),
                            p,
                            cx,
                        )),
                )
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
                                .justify_between()
                                .child(settings_section_title("Tint Color", p))
                                .child(render_color_hex_trigger(
                                    "slot-hl-color-hex-btn",
                                    active_col,
                                    crate::app::ColorPickerTarget::SlotDraftHighlighter,
                                    slot_picker_anchor,
                                    p,
                                    cx,
                                )),
                        )
                        .child(render_palette_swatch_strip(
                            "slot-hl-col",
                            &HL_COLOR_SWATCHES,
                            &state.custom_palette,
                            active_col,
                            |c| Action::UpdateSlotDraft(SlotDraftChange::HlColor(c)),
                            crate::app::ColorPickerTarget::SlotDraftHighlighter,
                            slot_picker_anchor,
                            p,
                            cx,
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(6.0))
                        .child(settings_choice_btn(
                            ("slot-hl-blend", 0),
                            HighlighterBlendMode::Multiply.label(),
                            active_blend == HighlighterBlendMode::Multiply,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::UpdateSlotDraft(SlotDraftChange::HlBlend(
                                        HighlighterBlendMode::Multiply,
                                    )),
                                    window,
                                    cx,
                                );
                            }),
                        ))
                        .child(settings_choice_btn(
                            ("slot-hl-blend", 1),
                            HighlighterBlendMode::SourceOver.label(),
                            active_blend == HighlighterBlendMode::SourceOver,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::UpdateSlotDraft(SlotDraftChange::HlBlend(
                                        HighlighterBlendMode::SourceOver,
                                    )),
                                    window,
                                    cx,
                                );
                            }),
                        )),
                )
                .child(
                    div().flex().flex_row().gap(px(4.0)).children(
                        HighlighterCursor::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, c)| {
                                settings_choice_btn(
                                    ("slot-hl-cur", ix),
                                    c.label(),
                                    active_cur == c,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(
                                            Action::UpdateSlotDraft(SlotDraftChange::HlCursor(c)),
                                            window,
                                            cx,
                                        );
                                    }),
                                )
                            }),
                    ),
                )
                .child(settings_switch_card(
                    "slot-hl-straight",
                    "Straight Line",
                    "Snap highlighter strokes horizontally",
                    straight,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(
                            Action::UpdateSlotDraft(SlotDraftChange::HlToggleStraight),
                            window,
                            cx,
                        );
                    }),
                ))
                .child(settings_switch_card(
                    "slot-hl-pressure",
                    "Pressure Sensitivity",
                    "Modulate width with stylus pressure",
                    pressure,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(
                            Action::UpdateSlotDraft(SlotDraftChange::HlTogglePressure),
                            window,
                            cx,
                        );
                    }),
                ))
        }
        SlotPreset::Eraser(es) => {
            let active_mode = es.mode;
            let active_w = es.width;
            let active_cur = es.cursor;
            div()
                .flex()
                .flex_col()
                .gap(px(11.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Eraser Mode", p))
                        .child(div().flex().flex_row().gap(px(6.0)).children(
                            EraserMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                                settings_choice_btn(
                                    ("slot-er-mode", ix),
                                    mode.label(),
                                    active_mode == mode,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(
                                            Action::UpdateSlotDraft(SlotDraftChange::EraserMode(
                                                mode,
                                            )),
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
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .justify_between()
                                .child(settings_section_title("Eraser Size", p))
                                .child(div().flex().flex_row().gap(px(4.0)).children(
                                    ERASER_WIDTH_PRESETS.into_iter().enumerate().map(
                                        |(ix, w_val)| {
                                            let active = (active_w - w_val).abs() < 1.5;
                                            small_pill_btn(
                                                ("slot-er-w", ix),
                                                format!("{}px", format_width(w_val)),
                                                if active {
                                                    p.primary
                                                } else {
                                                    p.surface_elevated
                                                },
                                                if active { p.primary_fg } else { p.text_primary },
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::UpdateSlotDraft(
                                                            SlotDraftChange::EraserWidth(w_val),
                                                        ),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            )
                                        },
                                    ),
                                )),
                        )
                        .child(neo_slider(
                            "slot-er-width-slider",
                            active_w,
                            8.0,
                            80.0,
                            2.0,
                            |v| Action::UpdateSlotDraft(SlotDraftChange::EraserWidth(v)),
                            p,
                            cx,
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Cursor", p))
                        .child(div().flex().flex_row().gap(px(5.0)).children(
                            EraserCursor::ALL.into_iter().enumerate().map(|(ix, c)| {
                                settings_choice_btn(
                                    ("slot-er-cur", ix),
                                    c.label(),
                                    active_cur == c,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(
                                            Action::UpdateSlotDraft(SlotDraftChange::EraserCursor(
                                                c,
                                            )),
                                            window,
                                            cx,
                                        );
                                    }),
                                )
                            }),
                        )),
                )
        }
        SlotPreset::Preserved { .. } => div(),
    };

    let card = div()
        .id("slot-editor-modal-card")
        .w(px(w))
        .h(px(h))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .overflow_hidden()
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .flex_shrink_0()
                .px(px(16.0))
                .py(px(12.0))
                .rounded_t(px(16.0))
                .border_b_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(14.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(heading),
                )
                .child(modal_close_btn(
                    "slot-editor-close-btn",
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CloseSlotEditor, window, cx);
                    }),
                )),
        )
        .child(
            div()
                .id("slot-editor-scroll")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .p(px(16.0))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(preview_box)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(settings_section_title("Preset Label", p))
                        .child(draft.label_field.clone()),
                )
                .child(controls),
        )
        .child(
            div()
                .flex_shrink_0()
                .px(px(16.0))
                .py(px(10.0))
                .rounded_b(px(16.0))
                .border_t_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .justify_end()
                .gap(px(8.0))
                .child(dialog_btn(
                    "slot-editor-cancel-btn",
                    "Cancel",
                    p.surface_elevated,
                    p.text_primary,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CloseSlotEditor, window, cx);
                    }),
                ))
                .child(dialog_btn(
                    "slot-editor-save-btn",
                    if is_edit { "Save Preset" } else { "Add Preset" },
                    p.primary,
                    p.primary_fg,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::SaveSlotEditor, window, cx);
                    }),
                )),
        );

    Some(
        div()
            .child(modal_backdrop(
                "slot-editor-backdrop",
                56,
                state.window_width,
                state.window_height,
                |editor, window, cx| editor.act(Action::CloseSlotEditor, window, cx),
                cx,
            ))
            .child(
                deferred(
                    anchored()
                        .position(point(px(x), px(y)))
                        .child(with_nb_entrance(
                            card,
                            ("slot-editor-anim", state.modal_anim_gen as usize),
                            state.ui.reduced_motion,
                            -8.0,
                        )),
                )
                .with_priority(57),
            ),
    )
}

/// Renders the Neo-Brutalist Toolbar Profile JSON Import Dialog (`TBR-04`).
pub fn render_import_json_modal(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let w = 510.0_f32.min((state.window_width - 32.0).max(320.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - 290.0) * 0.42).max(32.0);

    let card = div()
        .id("import-json-modal-card")
        .w(px(w))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .p(px(18.0))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .occlude()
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
                        .gap(px(9.0))
                        .child(
                            div()
                                .size(px(32.0))
                                .rounded(px(9.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_1)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(icon(Icon::Upload, 16.0, p.tile_ink)),
                        )
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(14.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Import Profile JSON"),
                        ),
                )
                .child(modal_close_btn(
                    "import-json-close-btn",
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CloseImportJsonDialog, window, cx);
                    }),
                )),
        )
        .child(
            div()
                .text_size(px(11.5))
                .text_color(p.text_secondary)
                .line_height(px(17.0))
                .child("Paste version 1 toolbar profile JSON below or load directly from your clipboard. Malformed or invalid profiles are rejected without affecting your current toolbar."),
        )
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .when_some(state.import_json_field.clone(), |el, field| {
                    el.child(div().flex_1().min_w(px(0.0)).child(field))
                })
                .child(dialog_btn(
                    "import-json-paste-btn",
                    "Paste",
                    p.secondary,
                    p.secondary_fg,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::PasteIntoImportJson, window, cx);
                    }),
                )),
        )
        .when_some(state.import_json_error.clone(), |el, err| {
            el.child(
                div()
                    .px(px(10.0))
                    .py(px(7.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.tile_4)
                    .font_family(FONT_MONO)
                    .text_size(px(11.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.tile_ink)
                    .child(err),
            )
        })
        .child(
            div()
                .flex()
                .flex_row()
                .justify_end()
                .gap(px(8.0))
                .child(dialog_btn(
                    "import-json-cancel-btn",
                    "Cancel",
                    p.surface_elevated,
                    p.text_primary,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CloseImportJsonDialog, window, cx);
                    }),
                ))
                .child(dialog_btn(
                    "import-json-submit-btn",
                    "Import Profile",
                    p.primary,
                    p.primary_fg,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::SubmitImportJson, window, cx);
                    }),
                )),
        );

    div()
        .child(modal_backdrop(
            "import-json-backdrop",
            58,
            state.window_width,
            state.window_height,
            |editor, window, cx| editor.act(Action::CloseImportJsonDialog, window, cx),
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("import-json-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -8.0,
                    )),
            )
            .with_priority(59),
        )
}

/// Renders the Neo-Brutalist Keyboard Shortcuts Modal (`?`) reflecting live dynamic bindings.
pub fn render_shortcuts_modal(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let w = 680.0_f32.min((state.window_width - 36.0).max(340.0));
    let h = 540.0_f32.min((state.window_height - 48.0).max(320.0));
    let x = ((state.window_width - w) * 0.5).max(18.0);
    let y = ((state.window_height - h) * 0.5).max(24.0);

    let card = div()
        .id("shortcuts-modal-card")
        .w(px(w))
        .h(px(h))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .overflow_hidden()
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .flex_shrink_0()
                .px(px(18.0))
                .py(px(14.0))
                .rounded_t(px(16.0))
                .border_b_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(10.0))
                        .child(
                            div()
                                .size(px(32.0))
                                .rounded(px(9.0))
                                .border_2()
                                .border_color(p.ink)
                                .bg(p.tile_2)
                                .shadow(p.shadow_ctrl_sm())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(icon(Icon::Keyboard, 16.0, p.tile_ink)),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(15.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("Keyboard Shortcuts"),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(p.text_secondary)
                                        .child("Dynamic toolbar slot keys with Persian/non-Latin fallback & AltGr safety."),
                                ),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .child(small_pill_btn(
                            ("shortcuts-customize-link", 0),
                            "Customize",
                            p.secondary,
                            p.secondary_fg,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::CloseShortcutsModal, window, cx);
                                editor.act(Action::OpenSettingsTab(SettingsTab::Shortcuts), window, cx);
                            }),
                        ))
                        .child(neo_kbd("Esc", p))
                        .child(modal_close_btn(
                            "shortcuts-modal-close",
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::CloseShortcutsModal, window, cx);
                            }),
                        )),
                ),
        )
        .child(
            div()
                .id("shortcuts-modal-scroll")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&state.shortcuts_scroll)
                .p(px(16.0))
                .flex()
                .flex_col()
                .gap(px(14.0))
                .child(render_shortcuts_reference(state, p)),
        );

    div()
        .child(modal_backdrop(
            "shortcuts-modal-backdrop",
            45,
            state.window_width,
            state.window_height,
            |editor, window, cx| editor.act(Action::CloseShortcutsModal, window, cx),
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("shortcuts-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -8.0,
                    )),
            )
            .with_priority(46),
        )
}

fn render_shortcuts_reference(state: &State, p: Palette) -> Div {
    let profile = state.toolbar_profiles.active();
    let flat = profile.visible_supported_flat_ids();

    let mut tool_rows: Vec<(String, String)> = Vec::new();
    for (idx, item_id) in flat.iter().enumerate() {
        let key_str = ShortcutAction::TOOL_SLOTS
            .get(idx)
            .map(|&a| state.shortcuts.formatted(a))
            .unwrap_or_else(|| "—".to_owned());
        tool_rows.push((profile.item_label(item_id), key_str));
    }
    if !flat.iter().any(|id| id == "lasso") {
        tool_rows.push(("Lasso Select (freehand loop)".into(), "Q".into()));
    }
    tool_rows.push(("Freehand Lasso (in Select)".into(), "Alt + Drag".into()));
    tool_rows.push(("Decrease / Increase tool size".into(), "[ / ]".into()));
    tool_rows.push(("Temporary / Toggle Pan".into(), "Space".into()));
    tool_rows.push(("Straight line (Highlighter)".into(), "Shift + Drag".into()));
    tool_rows.push(("Toggle Virtual Ruler".into(), "R".into()));
    tool_rows.push((
        "Ruler micro-rotate (fine / 5°)".into(),
        "Wheel / Shift+Wheel".into(),
    ));
    tool_rows.push(("Bypass Ruler snap (edge / angle)".into(), "Hold Alt".into()));

    let history_tab_rows: Vec<(String, String)> = vec![
        (
            "Undo".into(),
            state.shortcuts.formatted(ShortcutAction::Undo),
        ),
        (
            "Redo".into(),
            state.shortcuts.formatted(ShortcutAction::Redo),
        ),
        (
            "Redo (alternate)".into(),
            state.shortcuts.formatted(ShortcutAction::RedoAlt),
        ),
        (
            "Previous PDF Tab".into(),
            state.shortcuts.formatted(ShortcutAction::PrevTab),
        ),
        (
            "Next PDF Tab".into(),
            state.shortcuts.formatted(ShortcutAction::NextTab),
        ),
        ("Open PDF".into(), "Ctrl + O".into()),
        ("Close Current Tab".into(), "Ctrl + W".into()),
        (
            "Copy Selection (PDF Text / Annotations)".into(),
            "Ctrl + C".into(),
        ),
        ("Cut Selected Annotations".into(), "Ctrl + X".into()),
        ("Paste Annotations / Plain Text".into(), "Ctrl + V".into()),
        ("Duplicate Selected Annotations".into(), "Ctrl + D".into()),
        ("Dismiss Popovers & Modals".into(), "Esc".into()),
    ];

    let nav_rows: Vec<(String, String)> = vec![
        ("Command Palette".into(), "Ctrl + K".into()),
        ("Keyboard Shortcuts".into(), "?".into()),
        ("Find in PDF (English & Persian)".into(), "Ctrl + F".into()),
        ("Zoom In / Zoom Out".into(), "Ctrl + + / Ctrl + -".into()),
        ("Fit Page Width".into(), "0 / Ctrl + 0".into()),
        ("Previous / Next Page".into(), "PgUp / PgDn".into()),
        ("First / Last Page".into(), "Home / End".into()),
        ("Jump Back".into(), "Alt + Left".into()),
        ("Focus Mode / Fullscreen".into(), "F / F11".into()),
    ];

    let groups: [(&str, Vec<(String, String)>); 3] = [
        ("ACTIVE TOOLBAR & INK", tool_rows),
        ("TABS & EDITING", history_tab_rows),
        ("NAVIGATION & VIEW", nav_rows),
    ];

    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .children(groups.into_iter().map(|(heading, rows)| {
            div()
                .p(px(12.0))
                .rounded(px(13.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_muted)
                        .child(heading),
                )
                .children(rows.into_iter().map(|(label, keys)| {
                    div()
                        .py(px(3.0))
                        .border_t_1()
                        .border_color(p.ink.opacity(0.14))
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.text_primary)
                                .child(label),
                        )
                        .child(neo_kbd(keys, p))
                }))
        }))
}

/// Renders the Neo-Brutalist Settings Modal matching `neo-brutalist-5-settings-palettes.png`.
pub fn render_settings_modal(
    state: &State,
    guides: crate::app::GuidesSettings,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let w = 840.0_f32.min((state.window_width - 32.0).max(520.0));
    let h = 620.0_f32.min((state.window_height - 40.0).max(400.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - h) * 0.5).max(20.0);
    let compact_nav = w < 640.0;
    let nav_w = if compact_nav { 164.0 } else { 212.0 };

    let content: AnyElement = match state.settings_tab {
        SettingsTab::Appearance => render_settings_appearance(state, p, cx).into_any_element(),
        SettingsTab::Toolbar => render_settings_toolbar(state, p, cx).into_any_element(),
        SettingsTab::PenInput => render_settings_pen_input(state, p, cx).into_any_element(),
        SettingsTab::Guides => {
            render_settings_guides(guides, state.ui.reduced_motion, p, cx).into_any_element()
        }
        SettingsTab::Viewer => render_settings_viewer(state, p, cx).into_any_element(),
        SettingsTab::Shortcuts => render_settings_shortcuts(state, p, cx).into_any_element(),
        SettingsTab::About => render_settings_about(p).into_any_element(),
    };

    let card = div()
        .id("settings-modal-card")
        .w(px(w))
        .h(px(h))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .overflow_hidden()
        .flex()
        .flex_row()
        .occlude()
        .child(
            div()
                .w(px(nav_w))
                .h_full()
                .flex_shrink_0()
                .rounded_l(px(16.0))
                .bg(p.surface)
                .border_r_2()
                .border_color(p.ink)
                .p(px(12.0))
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .pb(px(6.0))
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(9.0))
                        .child(neo_logo_badge(30.0, 19.0, 8.0, 5.0, p))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(13.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("Settings"),
                                )
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.5))
                                        .text_color(p.text_muted)
                                        .child("veditor"),
                                ),
                        ),
                )
                .child(settings_nav_group(
                    "Workspace",
                    &[
                        (SettingsTab::Appearance, Icon::Swatches),
                        (SettingsTab::Toolbar, Icon::SlidersHorizontal),
                    ],
                    state.settings_tab,
                    p,
                    cx,
                ))
                .child(settings_nav_group(
                    "Canvas & Reading",
                    &[
                        (SettingsTab::PenInput, Icon::PenTool),
                        (SettingsTab::Guides, Icon::AlignCenter),
                        (SettingsTab::Viewer, Icon::BookOpen),
                        (SettingsTab::Shortcuts, Icon::Keyboard),
                    ],
                    state.settings_tab,
                    p,
                    cx,
                ))
                .child(settings_nav_group(
                    "System",
                    &[(SettingsTab::About, Icon::Info)],
                    state.settings_tab,
                    p,
                    cx,
                )),
        )
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .h_full()
                .rounded_r(px(16.0))
                .bg(p.surface_elevated)
                .flex()
                .flex_col()
                .child(
                    div()
                        .flex_shrink_0()
                        .px(px(20.0))
                        .py(px(14.0))
                        .rounded_tr(px(16.0))
                        .border_b_2()
                        .border_color(p.ink)
                        .bg(p.surface)
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(2.0))
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(16.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child(state.settings_tab.label()),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(p.text_secondary)
                                        .child(state.settings_tab.subtitle()),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(7.0))
                                .child(neo_kbd("Esc", p))
                                .child(modal_close_btn(
                                    "settings-modal-close",
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::CloseSettingsModal, window, cx);
                                    }),
                                )),
                        ),
                )
                .child(
                    div()
                        .id("settings-content-scroll")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .track_scroll(&state.settings_scroll)
                        .p(px(18.0))
                        .child(content),
                ),
        );

    div()
        .child(modal_backdrop(
            "settings-modal-backdrop",
            50,
            state.window_width,
            state.window_height,
            |editor, window, cx| editor.act(Action::CloseSettingsModal, window, cx),
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("settings-anim", state.modal_anim_gen as usize),
                        state.ui.reduced_motion,
                        -8.0,
                    )),
            )
            .with_priority(51),
        )
}

fn settings_nav_group(
    title: &'static str,
    items: &[(SettingsTab, Icon)],
    active: SettingsTab,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            div()
                .px(px(6.0))
                .pt(px(4.0))
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_muted)
                .child(title),
        )
        .children(items.iter().map(|&(tab, which)| {
            let is_active = tab == active;
            div()
                .id(("settings-nav", tab as usize))
                .h(px(34.0))
                .px(px(10.0))
                .rounded(px(10.0))
                .border_2()
                .border_color(if is_active {
                    p.ink
                } else {
                    gpui::transparent_black()
                })
                .bg(if is_active {
                    p.primary
                } else {
                    gpui::transparent_black()
                })
                .when(is_active, |el| el.shadow(p.shadow_ctrl_sm()))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .cursor_pointer()
                .when(!is_active, |el| {
                    el.hover(move |s| s.bg(p.surface_elevated).border_color(p.ink))
                })
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::OpenSettingsTab(tab), window, cx);
                }))
                .child(icon(
                    which,
                    14.5,
                    if is_active {
                        p.primary_fg
                    } else {
                        p.text_secondary
                    },
                ))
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
                        .text_color(if is_active {
                            p.primary_fg
                        } else {
                            p.text_primary
                        })
                        .child(tab.label()),
                )
        }))
}

fn render_settings_appearance(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let reduced = state.ui.reduced_motion;
    div()
        .flex()
        .flex_col()
        .gap(px(16.0))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(settings_section_title("Neo-Brutalist Color Palette", p))
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(p.text_muted)
                                .child("Adapts to Light & Dark modes"),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .child(
                            div().flex().flex_row().gap(px(10.0)).children(
                                [NeoPalette::Classic, NeoPalette::Matcha, NeoPalette::Carbon]
                                    .into_iter()
                                    .map(|pal| render_palette_preview_card(pal, state, p, cx)),
                            ),
                        )
                        .child(
                            div().flex().flex_row().gap(px(10.0)).children(
                                [NeoPalette::Cobalt, NeoPalette::Paper, NeoPalette::Custom]
                                    .into_iter()
                                    .map(|pal| render_palette_preview_card(pal, state, p, cx)),
                            ),
                        ),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(settings_section_title("Custom Accent Color", p))
                .child(
                    div()
                        .p(px(10.0))
                        .rounded(px(12.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.surface)
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .children(ACCENT_PRESETS.into_iter().enumerate().map(
                            |(ix, (_name, hex))| {
                                let selected = state.ui.palette == NeoPalette::Custom
                                    && state.ui.custom_accent == hex;
                                div()
                                    .id(("settings-accent", ix))
                                    .flex_1()
                                    .h(px(30.0))
                                    .rounded(px(8.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(rgb(hex))
                                    .shadow(if selected {
                                        p.shadow_accent_sm()
                                    } else {
                                        p.shadow_ctrl_press()
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::CustomAccent(hex), window, cx);
                                    }))
                                    .when(selected, |el| {
                                        el.child(icon(Icon::Check, 14.0, rgb(0xffffff).into()))
                                    })
                            },
                        )),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(settings_section_title("Theme Atmosphere", p))
                .child(div().flex().flex_row().gap(px(8.0)).children(
                    ThemeMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                        let active = state.ui.theme_mode == mode;
                        settings_choice_btn(
                            ("settings-theme-mode", ix),
                            mode.label(),
                            active,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::ThemeMode(mode), window, cx);
                            }),
                        )
                    }),
                )),
        )
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(12.0))
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(settings_section_title("Control Density", p))
                        .child(div().flex().flex_row().gap(px(6.0)).children(
                            UiDensity::ALL.into_iter().enumerate().map(|(ix, d)| {
                                settings_choice_btn(
                                    ("settings-density", ix),
                                    d.label(),
                                    state.ui.density == d,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::Density(d), window, cx);
                                    }),
                                )
                            }),
                        )),
                )
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(settings_section_title("Number Font", p))
                        .child(div().flex().flex_row().gap(px(6.0)).children(
                            NumberFont::ALL.into_iter().enumerate().map(|(ix, nf)| {
                                settings_choice_btn(
                                    ("settings-numfont", ix),
                                    nf.label(),
                                    state.ui.number_font == nf,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::NumberFont(nf), window, cx);
                                    }),
                                )
                            }),
                        )),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(settings_switch_card(
                    "settings-page-shadows",
                    "Page Drop Shadows",
                    "Hard Neo-Brutalist offset shadow behind rendered PDF pages",
                    state.ui.show_page_shadows,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TogglePageShadows, window, cx);
                    }),
                ))
                .child(settings_switch_card(
                    "settings-reduced-motion",
                    "Reduced Motion",
                    "Disable entrance and switch transitions across overlays and workspace controls",
                    state.ui.reduced_motion,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleReducedMotion, window, cx);
                    }),
                )),
        )
}

fn render_palette_preview_card(
    pal: NeoPalette,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let preview = Palette::resolve(pal, state.dark, state.ui.custom_accent);
    let selected = state.ui.palette == pal;

    div()
        .id(("settings-palette", pal as usize))
        .flex_1()
        .min_w(px(0.0))
        .rounded(px(13.0))
        .border_2()
        .border_color(p.ink)
        .bg(if selected { p.secondary } else { p.surface })
        .shadow(if selected {
            p.shadow_ctrl()
        } else {
            p.shadow_ctrl_sm()
        })
        .overflow_hidden()
        .flex()
        .flex_col()
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::Palette(pal), window, cx);
        }))
        .child(
            div()
                .h(px(54.0))
                .w_full()
                .bg(preview.backdrop)
                .border_b_2()
                .border_color(p.ink)
                .p(px(8.0))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .w_full()
                        .h(px(34.0))
                        .px(px(8.0))
                        .rounded(px(8.0))
                        .border_2()
                        .border_color(preview.ink)
                        .bg(preview.surface)
                        .shadow(preview.shadow_ctrl_sm())
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .w(px(56.0))
                                .h(px(7.0))
                                .rounded_full()
                                .border_1()
                                .border_color(preview.ink)
                                .bg(preview.primary),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .child(
                                    div()
                                        .size(px(10.0))
                                        .rounded_full()
                                        .border_1()
                                        .border_color(preview.ink)
                                        .bg(preview.secondary),
                                )
                                .child(
                                    div()
                                        .size(px(10.0))
                                        .rounded_full()
                                        .border_1()
                                        .border_color(preview.ink)
                                        .bg(preview.accent_shadow),
                                ),
                        ),
                ),
        )
        .child(
            div()
                .p(px(9.0))
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .truncate()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(if selected {
                                    p.secondary_fg
                                } else {
                                    p.text_primary
                                })
                                .child(pal.name()),
                        )
                        .child(
                            div()
                                .truncate()
                                .text_size(px(9.5))
                                .text_color(if selected {
                                    p.secondary_fg.opacity(0.82)
                                } else {
                                    p.text_secondary
                                })
                                .child(pal.caption()),
                        ),
                )
                .child(
                    div()
                        .size(px(18.0))
                        .flex_shrink_0()
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(if selected {
                            p.primary
                        } else {
                            p.surface_elevated
                        })
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(selected, |el| {
                            el.child(icon(Icon::Check, 11.0, p.primary_fg))
                        }),
                ),
        )
        .into_any_element()
}

fn render_settings_toolbar(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let profile = state.toolbar_profiles.active();
    let names = state.toolbar_profiles.profile_names();
    let active_name = state.toolbar_profiles.active_name().to_owned();
    let can_delete = state.toolbar_profiles.profile_count() > 1;
    let selection_group = profile.selection_group();
    let fav_groups = profile.visible_supported_favorite_groups();
    let flat_ids = profile.visible_supported_flat_ids();
    let hidden_slots = profile.hidden_supported_slots();
    let (preserved_tools, preserved_slots) = profile.preserved_unsupported_counts();
    let preserved_total = preserved_tools + preserved_slots;
    let reduced = state.ui.reduced_motion;

    let preview_tools = [
        (Tool::Hand, None),
        (Tool::Select, None),
        (Tool::Lasso, None),
        (Tool::Pen, Some(state.builtin_ink.pen_color)),
        (Tool::Highlighter, Some(state.builtin_ink.highlighter_color)),
        (Tool::Eraser, None),
        (Tool::Text, None),
    ];

    let grouping_source = state.settings_grouping_source.clone();

    div()
        .flex()
        .flex_col()
        .gap(px(16.0))
        .child(
            // 1. Toolbar Profiles Manager (`TBR-04`, `docs/toolbar-profiles.md`)
            div()
                .p(px(12.0))
                .rounded(px(13.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .flex_col()
                .gap(px(9.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(settings_section_title("Toolbar Profiles", p))
                        .child(neo_kbd(format!("Active: {active_name}"), p)),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .flex_wrap()
                        .gap(px(6.0))
                        .children(names.into_iter().enumerate().map(|(ix, name)| {
                            let is_active = name == active_name;
                            let switch_name = name.clone();
                            small_pill_btn(
                                ("settings-profile-chip", ix),
                                name,
                                if is_active {
                                    p.primary
                                } else {
                                    p.surface_elevated
                                },
                                if is_active {
                                    p.primary_fg
                                } else {
                                    p.text_primary
                                },
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(
                                        Action::SwitchToolbarProfile(switch_name.clone()),
                                        window,
                                        cx,
                                    );
                                }),
                            )
                        })),
                )
                .when_some(state.profile_form_mode, |el, mode| {
                    let heading = match mode {
                        ProfileFormMode::Clone => "New profile name (clones current)",
                        ProfileFormMode::Rename => "Rename active profile",
                    };
                    el.child(
                        div()
                            .p(px(9.0))
                            .rounded(px(10.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.surface_recessed)
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.text_secondary)
                                    .child(heading),
                            )
                            .when_some(state.profile_form_field.clone(), |inner, field| {
                                inner.child(field)
                            })
                            .when_some(state.profile_form_error.clone(), |inner, err| {
                                inner.child(
                                    div()
                                        .px(px(7.0))
                                        .py(px(4.0))
                                        .rounded(px(7.0))
                                        .border_1()
                                        .border_color(p.ink)
                                        .bg(p.tile_4)
                                        .font_family(FONT_MONO)
                                        .text_size(px(10.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.tile_ink)
                                        .child(err),
                                )
                            })
                            .child(
                                div()
                                    .flex()
                                    .flex_row()
                                    .justify_end()
                                    .gap(px(6.0))
                                    .child(small_pill_btn(
                                        ("settings-pform-cancel", 0),
                                        "Cancel",
                                        p.surface_elevated,
                                        p.text_primary,
                                        p,
                                        cx.listener(|editor, _ev, window, cx| {
                                            editor.act(Action::CancelProfileForm, window, cx);
                                        }),
                                    ))
                                    .child(small_pill_btn(
                                        ("settings-pform-save", 0),
                                        "Save",
                                        p.primary,
                                        p.primary_fg,
                                        p,
                                        cx.listener(|editor, _ev, window, cx| {
                                            editor.act(Action::SubmitProfileForm, window, cx);
                                        }),
                                    )),
                            ),
                    )
                })
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .flex_wrap()
                        .gap(px(6.0))
                        .child(small_pill_btn(
                            ("settings-prof-new", 0),
                            "+ New Profile",
                            p.tile_5,
                            p.tile_ink,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::StartProfileForm(ProfileFormMode::Clone),
                                    window,
                                    cx,
                                );
                            }),
                        ))
                        .child(small_pill_btn(
                            ("settings-prof-ren", 0),
                            "Rename",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::StartProfileForm(ProfileFormMode::Rename),
                                    window,
                                    cx,
                                );
                            }),
                        ))
                        .child(small_pill_btn(
                            ("settings-prof-impfile", 0),
                            "Import File",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ImportToolbarProfileFile, window, cx);
                            }),
                        ))
                        .child(small_pill_btn(
                            ("settings-prof-expfile", 0),
                            "Export File",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ExportToolbarProfileFile, window, cx);
                            }),
                        ))
                        .child(small_pill_btn(
                            ("settings-prof-impjson", 0),
                            "Import JSON",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::OpenImportJsonDialog, window, cx);
                            }),
                        ))
                        .child(small_pill_btn(
                            ("settings-prof-copyjson", 0),
                            "Copy JSON",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::CopyToolbarProfileJson, window, cx);
                            }),
                        ))
                        .when(can_delete, |el| {
                            el.child(small_pill_btn(
                                ("settings-prof-del", 0),
                                "Delete",
                                p.tile_4,
                                p.tile_ink,
                                p,
                                cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::DeleteToolbarProfile, window, cx);
                                }),
                            ))
                        }),
                )
                .when(preserved_total > 0, |el| {
                    el.child(
                        div()
                            .px(px(8.0))
                            .py(px(5.0))
                            .rounded(px(8.0))
                            .border_1()
                            .border_color(p.ink)
                            .bg(p.surface_recessed)
                            .text_size(px(10.5))
                            .text_color(p.text_secondary)
                            .child(format!(
                                "{preserved_total} additional profile item{} preserved for export.",
                                if preserved_total == 1 { "" } else { "s" }
                            )),
                    )
                }),
        )
        .child(
            // 2. Active Toolbar Tools, Order, Custom Presets & Stacking (`TBR-02`, `TBR-03`)
            div()
                .p(px(12.0))
                .rounded(px(13.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .flex_col()
                .gap(px(9.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(settings_section_title("Active Tools & Stacks", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(5.0))
                                .child(small_pill_btn(
                                    ("settings-open-library", 0),
                                    "+ Add Tool",
                                    p.primary,
                                    p.primary_fg,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ToggleToolLibrary, window, cx);
                                    }),
                                ))
                                .child(small_pill_btn(
                                    ("settings-reset-default", 0),
                                    "Defaults",
                                    p.surface_elevated,
                                    p.text_primary,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ResetToolbarProfileDefaults, window, cx);
                                    }),
                                ))
                                .child(small_pill_btn(
                                    ("settings-reset-minimal", 0),
                                    "Minimal",
                                    p.surface_elevated,
                                    p.text_primary,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ResetToolbarProfileMinimal, window, cx);
                                    }),
                                )),
                        ),
                )
                .child(
                    div()
                        .px(px(9.0))
                        .py(px(7.0))
                        .rounded(px(9.0))
                        .border_1()
                        .border_color(p.ink)
                        .bg(p.surface_recessed)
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
                                        .gap(px(6.0))
                                        .child(icon(Icon::Pin, 12.0, p.text_muted))
                                        .child(
                                            div()
                                                .font_family(FONT_MONO)
                                                .text_size(px(10.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.text_secondary)
                                                .child("Always Pinned: Hand · Select"),
                                        ),
                                )
                                .child(neo_kbd("1 · 2", p)),
                        )
                        .when(selection_group.len() > 1, |el| {
                            el.child(
                                div()
                                    .flex()
                                    .flex_row()
                                    .flex_wrap()
                                    .items_center()
                                    .gap(px(5.0))
                                    .children(selection_group.iter().skip(1).enumerate().map(
                                        |(v_idx, var_id)| {
                                            let var_tool = id_to_supported_tool(var_id)
                                                .unwrap_or(Tool::Select);
                                            let detach_id = var_id.clone();
                                            div()
                                                .px(px(7.0))
                                                .py(px(3.0))
                                                .rounded(px(7.0))
                                                .border_1()
                                                .border_color(p.ink)
                                                .bg(p.surface)
                                                .flex()
                                                .flex_row()
                                                .items_center()
                                                .gap(px(5.0))
                                                .child(render_toolbar_item_icon(
                                                    var_id,
                                                    var_tool,
                                                    state.ui.tool_icon_style,
                                                    12.0,
                                                    p.text_primary,
                                                    None,
                                                    p,
                                                ))
                                                .child(
                                                    div()
                                                        .font_family(FONT_MONO)
                                                        .text_size(px(10.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(p.text_primary)
                                                        .child(profile.item_label(var_id)),
                                                )
                                                .child(
                                                    div()
                                                        .id(("settings-select-detach", v_idx))
                                                        .size(px(18.0))
                                                        .rounded(px(5.0))
                                                        .border_1()
                                                        .border_color(p.ink)
                                                        .bg(p.surface_elevated)
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .cursor_pointer()
                                                        .hover(move |s| s.bg(p.tile_5))
                                                        .on_click(cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::DetachToolbarMember(
                                                                        detach_id.clone(),
                                                                    ),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ))
                                                        .child(icon(
                                                            Icon::Plus,
                                                            10.0,
                                                            p.text_primary,
                                                        )),
                                                )
                                        },
                                    )),
                            )
                        }),
                )
                .when_some(grouping_source.clone(), |el, src| {
                    let src_label = profile.item_label(&src);
                    el.child(
                        div()
                            .px(px(10.0))
                            .py(px(7.0))
                            .rounded(px(9.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.tile_2)
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.tile_ink)
                                    .child(format!(
                                        "Pick another row to stack '{src_label}' into it."
                                    )),
                            )
                            .child(small_pill_btn(
                                ("settings-cancel-stack", 0),
                                "Cancel",
                                p.surface_elevated,
                                p.text_primary,
                                p,
                                cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::StartSettingsGrouping(None), window, cx);
                                }),
                            )),
                    )
                })
                .when(fav_groups.is_empty(), |el| {
                    el.child(
                        div()
                            .py(px(14.0))
                            .text_center()
                            .font_family(FONT_MONO)
                            .text_size(px(11.5))
                            .text_color(p.text_secondary)
                            .child("Only pinned Hand & Select are visible. Click '+ Add Tool' to add favorites."),
                    )
                })
                .children(fav_groups.iter().enumerate().map(|(g_idx, group)| {
                    let first_id = group[0].clone();
                    let is_stack = group.len() > 1;
                    let can_up = g_idx > 0;
                    let can_down = g_idx + 1 < fav_groups.len();
                    let first_slot = profile.slot(&first_id);
                    let first_tool = if first_id == "text-select" {
                        Tool::Select
                    } else {
                        first_slot
                            .and_then(CustomToolbarSlot::supported_tool)
                            .or_else(|| id_to_supported_tool(&first_id))
                            .unwrap_or(Tool::Pen)
                    };
                    let first_is_selection = is_selection_id(&first_id);
                    let first_color = first_slot
                        .and_then(CustomToolbarSlot::primary_color)
                        .or(match first_tool {
                            Tool::Pen => Some(state.builtin_ink.pen_color),
                            Tool::Highlighter => Some(state.builtin_ink.highlighter_color),
                            _ => None,
                        });
                    let shortcut_badge = flat_ids
                        .iter()
                        .position(|id| id == &first_id)
                        .and_then(|pos| ShortcutAction::TOOL_SLOTS.get(pos))
                        .map(|&a| state.shortcuts.formatted(a))
                        .filter(|s| s != "—");

                    let stack_source = grouping_source.clone();
                    let is_stack_source = stack_source
                        .as_deref()
                        .is_some_and(|s| group.iter().any(|m| m == s));
                    let target_for_stack = first_id.clone();
                    let start_stack_id = first_id.clone();
                    let hide_single_id = first_id.clone();
                    let edit_single_id = first_id.clone();

                    div()
                        .id(("settings-fav-group", g_idx))
                        .p(px(8.0))
                        .rounded(px(10.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(if is_stack_source {
                            p.tile_2
                        } else {
                            p.surface_elevated
                        })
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
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.0))
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(7.0))
                                        .child(render_toolbar_item_icon(
                                            &first_id,
                                            first_tool,
                                            state.ui.tool_icon_style,
                                            16.0,
                                            p.text_primary,
                                            first_color,
                                            p,
                                        ))
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w(px(0.0))
                                                .flex()
                                                .flex_col()
                                                .child(
                                                    div()
                                                        .flex()
                                                        .flex_row()
                                                        .items_center()
                                                        .gap(px(5.0))
                                                        .child(
                                                            div()
                                                                .truncate()
                                                                .font_family(FONT_MONO)
                                                                .text_size(px(11.5))
                                                                .font_weight(FontWeight::BOLD)
                                                                .text_color(p.text_primary)
                                                                .child(if is_stack {
                                                                    format!(
                                                                        "Stack ({}) · {}",
                                                                        group.len(),
                                                                        profile.item_label(&first_id)
                                                                    )
                                                                } else {
                                                                    profile.item_label(&first_id)
                                                                }),
                                                        )
                                                        .when_some(first_color, |inner, col| {
                                                            inner.child(
                                                                div()
                                                                    .size(px(8.0))
                                                                    .rounded_full()
                                                                    .border_1()
                                                                    .border_color(p.ink)
                                                                    .bg(rgb(col)),
                                                            )
                                                        })
                                                        .when_some(shortcut_badge, |inner, sc| {
                                                            inner.child(neo_kbd(sc, p))
                                                        }),
                                                )
                                                .when_some(first_slot, |inner, slot| {
                                                    inner.child(
                                                        div()
                                                            .truncate()
                                                            .text_size(px(10.0))
                                                            .text_color(p.text_secondary)
                                                            .child(slot.summary()),
                                                    )
                                                }),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_row()
                                        .items_center()
                                        .gap(px(4.0))
                                        .flex_shrink_0()
                                        .when(can_up, |inner| {
                                            inner.child(small_icon_btn(
                                                ("settings-grp-up", g_idx),
                                                Icon::ChevronUp,
                                                p.surface,
                                                p.text_primary,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::ShiftToolbarGroup(g_idx, -1),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                        })
                                        .when(can_down, |inner| {
                                            inner.child(small_icon_btn(
                                                ("settings-grp-dn", g_idx),
                                                Icon::ChevronDown,
                                                p.surface,
                                                p.text_primary,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::ShiftToolbarGroup(g_idx, 1),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                        })
                                        .when(fav_groups.len() > 1, |inner| {
                                            if let Some(src) = stack_source {
                                                if is_stack_source {
                                                    inner.child(small_pill_btn(
                                                        ("settings-grp-src", g_idx),
                                                        "Picking…",
                                                        p.surface,
                                                        p.text_primary,
                                                        p,
                                                        cx.listener(|editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::StartSettingsGrouping(None),
                                                                window,
                                                                cx,
                                                            );
                                                        }),
                                                    ))
                                                } else {
                                                    inner.child(small_pill_btn(
                                                        ("settings-grp-join", g_idx),
                                                        "Stack Here",
                                                        p.secondary,
                                                        p.secondary_fg,
                                                        p,
                                                        cx.listener(move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::MoveToolbarGroupItem {
                                                                    id: src.clone(),
                                                                    target: target_for_stack.clone(),
                                                                    action: GroupMoveAction::Join,
                                                                    single: false,
                                                                },
                                                                window,
                                                                cx,
                                                            );
                                                        }),
                                                    ))
                                                }
                                            } else {
                                                inner.child(small_pill_btn(
                                                    ("settings-grp-stack", g_idx),
                                                    "Stack",
                                                    p.surface,
                                                    p.text_primary,
                                                    p,
                                                    cx.listener(move |editor, _ev, window, cx| {
                                                        editor.act(
                                                            Action::StartSettingsGrouping(Some(
                                                                start_stack_id.clone(),
                                                            )),
                                                            window,
                                                            cx,
                                                        );
                                                    }),
                                                ))
                                            }
                                        })
                                        .when(!is_stack && first_slot.is_some(), |inner| {
                                            inner.child(small_pill_btn(
                                                ("settings-grp-edit", g_idx),
                                                "Edit",
                                                p.surface,
                                                p.text_primary,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::OpenEditSlotEditor(
                                                            edit_single_id.clone(),
                                                        ),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                        })
                                        .when(!is_stack, |inner| {
                                            inner.child(small_pill_btn(
                                                ("settings-grp-hide", g_idx),
                                                if first_is_selection {
                                                    "Return"
                                                } else {
                                                    "Hide"
                                                },
                                                p.surface,
                                                p.text_primary,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::HideToolbarItem(
                                                            hide_single_id.clone(),
                                                        ),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                        }),
                                ),
                        )
                        .when(is_stack, |el| {
                            el.child(
                                div()
                                    .pt(px(4.0))
                                    .border_t_1()
                                    .border_color(p.ink.opacity(0.18))
                                    .flex()
                                    .flex_row()
                                    .flex_wrap()
                                    .gap(px(5.0))
                                    .children(group.iter().enumerate().map(|(m_idx, member_id)| {
                                        let slot = profile.slot(member_id);
                                        let col = slot.and_then(CustomToolbarSlot::primary_color);
                                        let detach_id = member_id.clone();
                                        let edit_id = member_id.clone();
                                        div()
                                            .px(px(7.0))
                                            .py(px(3.0))
                                            .rounded(px(7.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.surface)
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .gap(px(5.0))
                                            .when_some(col, |c_el, c| {
                                                c_el.child(
                                                    div()
                                                        .size(px(7.0))
                                                        .rounded_full()
                                                        .border_1()
                                                        .border_color(p.ink)
                                                        .bg(rgb(c)),
                                                )
                                            })
                                            .child(
                                                div()
                                                    .font_family(FONT_MONO)
                                                    .text_size(px(10.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.text_primary)
                                                    .child(profile.item_label(member_id)),
                                            )
                                            .when(slot.is_some(), |c_el| {
                                                c_el.child(
                                                    div()
                                                        .id(("stack-chip-edit", g_idx * 100 + m_idx))
                                                        .px(px(4.0))
                                                        .rounded(px(4.0))
                                                        .bg(p.surface_recessed)
                                                        .cursor_pointer()
                                                        .font_family(FONT_MONO)
                                                        .text_size(px(9.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(p.text_secondary)
                                                        .on_click(cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::OpenEditSlotEditor(
                                                                        edit_id.clone(),
                                                                    ),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ))
                                                        .child("Edit"),
                                                )
                                            })
                                            .child(
                                                div()
                                                    .id(("stack-chip-detach", g_idx * 100 + m_idx))
                                                    .size(px(16.0))
                                                    .rounded(px(4.0))
                                                    .border_1()
                                                    .border_color(p.ink)
                                                    .bg(p.tile_4)
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |editor, _ev, window, cx| {
                                                            editor.act(
                                                                Action::DetachToolbarMember(
                                                                    detach_id.clone(),
                                                                ),
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    ))
                                                    .child(icon(Icon::X, 9.0, p.tile_ink)),
                                            )
                                    })),
                            )
                        })
                }))
                .when(!hidden_slots.is_empty(), |el| {
                    let open = state.settings_hidden_presets_open;
                    el.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .id("settings-hidden-presets-toggle")
                                    .h(px(30.0))
                                    .px(px(9.0))
                                    .rounded(px(8.0))
                                    .border_1()
                                    .border_color(p.ink)
                                    .bg(p.surface_recessed)
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .justify_between()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|editor, _ev, window, cx| {
                                        editor.act(Action::ToggleHiddenPresetsDrawer, window, cx);
                                    }))
                                    .child(
                                        div()
                                            .font_family(FONT_MONO)
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.text_secondary)
                                            .child(format!(
                                                "Hidden Custom Presets ({})",
                                                hidden_slots.len()
                                            )),
                                    )
                                    .child(icon(
                                        if open {
                                            Icon::ChevronUp
                                        } else {
                                            Icon::ChevronDown
                                        },
                                        12.0,
                                        p.text_secondary,
                                    )),
                            )
                            .when(open, |inner| {
                                inner.children(hidden_slots.into_iter().enumerate().map(
                                    |(ix, slot)| {
                                        let restore_id = slot.id.clone();
                                        let del_id = slot.id.clone();
                                        div()
                                            .px(px(8.0))
                                            .py(px(6.0))
                                            .rounded(px(8.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.surface_elevated)
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .justify_between()
                                            .gap(px(6.0))
                                            .child(
                                                div()
                                                    .truncate()
                                                    .font_family(FONT_MONO)
                                                    .text_size(px(11.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.text_primary)
                                                    .child(format!(
                                                        "{} · {}",
                                                        slot.display_name(&profile.custom_slots),
                                                        slot.summary()
                                                    )),
                                            )
                                            .child(
                                                div()
                                                    .flex()
                                                    .flex_row()
                                                    .gap(px(4.0))
                                                    .child(small_pill_btn(
                                                        ("hidden-slot-restore", ix),
                                                        "Restore",
                                                        p.tile_5,
                                                        p.tile_ink,
                                                        p,
                                                        cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::RestoreToolbarSlot(
                                                                        restore_id.clone(),
                                                                    ),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ),
                                                    ))
                                                    .child(small_icon_btn(
                                                        ("hidden-slot-del", ix),
                                                        Icon::Trash2,
                                                        p.tile_4,
                                                        p.tile_ink,
                                                        p,
                                                        cx.listener(
                                                            move |editor, _ev, window, cx| {
                                                                editor.act(
                                                                    Action::DeleteToolbarSlot(
                                                                        del_id.clone(),
                                                                    ),
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        ),
                                                    )),
                                            )
                                    },
                                ))
                            }),
                    )
                }),
        )
        .child(
            // 3. Tool Popover Opening Behavior
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(settings_section_title("Tool Popover Opening", p))
                .child(div().flex().flex_row().gap(px(8.0)).children(
                    ToolbarPopoverTrigger::ALL
                        .into_iter()
                        .enumerate()
                        .map(|(ix, trig)| {
                            settings_choice_btn(
                                ("settings-popover-trig", ix),
                                trig.label(),
                                state.ui.toolbar_popover_trigger == trig,
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(
                                        Action::SetToolbarPopoverTrigger(trig),
                                        window,
                                        cx,
                                    );
                                }),
                            )
                        }),
                )),
        )
        .child(
            // 4. Toolbar Docking Position + Full Edge Bar
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(settings_section_title("Toolbar Position & Edge Bar", p))
                .child(div().flex().flex_row().gap(px(6.0)).children(
                    ToolbarDock::ALL.into_iter().enumerate().map(|(ix, dock)| {
                        settings_choice_btn(
                            ("settings-dock", ix),
                            dock.label(),
                            state.ui.toolbar_dock == dock,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::ToolbarDock(dock), window, cx);
                            }),
                        )
                    }),
                ))
                .child(settings_switch_card(
                    "settings-edge-bar",
                    "Full Edge-Bar Mode",
                    "Span toolbar flush edge-to-edge along the docked canvas border",
                    state.ui.toolbar_edge_bar,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleToolbarEdgeBar, window, cx);
                    }),
                )),
        )
        .child(
            // 5. 6 Tool Icon Styles
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(settings_section_title("Toolbar Icon Style (6 Packs)", p))
                .child(div().flex().flex_col().gap(px(8.0)).children(
                    ToolIconStyle::ALL.chunks(2).map(|pair| {
                        div()
                            .flex()
                            .flex_row()
                            .gap(px(8.0))
                            .children(pair.iter().copied().map(|style| {
                                let active = state.ui.tool_icon_style == style;
                                div()
                                    .id(("settings-icon-pack", style as usize))
                                    .flex_1()
                                    .p(px(10.0))
                                    .rounded(px(12.0))
                                    .border_2()
                                    .border_color(p.ink)
                                    .bg(if active { p.primary } else { p.surface })
                                    .shadow(if active {
                                        p.shadow_ctrl()
                                    } else {
                                        p.shadow_ctrl_sm()
                                    })
                                    .flex()
                                    .flex_col()
                                    .gap(px(7.0))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::ToolIconStyle(style), window, cx);
                                    }))
                                    .child(
                                        div()
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .justify_between()
                                            .child(
                                                div()
                                                    .font_family(FONT_MONO)
                                                    .text_size(px(12.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(if active {
                                                        p.primary_fg
                                                    } else {
                                                        p.text_primary
                                                    })
                                                    .child(style.label()),
                                            )
                                            .when(active, |el| {
                                                el.child(icon(Icon::Check, 13.0, p.primary_fg))
                                            }),
                                    )
                                    .child(
                                        div()
                                            .p(px(6.0))
                                            .rounded(px(8.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.surface_elevated)
                                            .flex()
                                            .flex_row()
                                            .items_center()
                                            .justify_around()
                                            .children(preview_tools.iter().map(|&(t, col)| {
                                                render_tool_icon(
                                                    t,
                                                    style,
                                                    16.0,
                                                    p.text_primary,
                                                    col,
                                                    p,
                                                )
                                            })),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(10.0))
                                            .text_color(if active {
                                                p.primary_fg.opacity(0.85)
                                            } else {
                                                p.text_secondary
                                            })
                                            .child(style.caption()),
                                    )
                            }))
                    }),
                )),
        )
        .child(
            // 6. Tab Bar Display Mode
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(settings_section_title("Open Tabs Display", p))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(8.0))
                        .child(settings_choice_btn(
                            ("settings-tab-mode", 0),
                            "Auto Tab Strip",
                            state.tab_display == TabDisplayMode::Auto,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::TabDisplay(TabDisplayMode::Auto), window, cx);
                            }),
                        ))
                        .child(settings_choice_btn(
                            ("settings-tab-mode", 1),
                            "Always Dropdown",
                            state.tab_display == TabDisplayMode::Dropdown,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::TabDisplay(TabDisplayMode::Dropdown),
                                    window,
                                    cx,
                                );
                            }),
                        )),
                ),
        )
}

fn render_settings_shortcuts(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let profile = state.toolbar_profiles.active();
    let flat = profile.visible_supported_flat_ids();
    let visible_slot_count = flat.len().clamp(6, ShortcutAction::TOOL_SLOTS.len());

    let rebind_row = |action: ShortcutAction,
                      title: String,
                      sub_icon: Option<(String, Tool, Option<u32>)>,
                      cx: &mut Context<Editor>| {
        let listening = state.listening_shortcut == Some(action);
        let bound_raw = state.shortcuts.get(action);
        let has_binding = !bound_raw.is_empty();
        let display_key = if listening {
            "Press key…".to_owned()
        } else {
            state.shortcuts.formatted(action)
        };

        div()
            .py(px(5.0))
            .border_t_1()
            .border_color(p.ink.opacity(0.14))
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(7.0))
                    .when_some(sub_icon, |el, (item_id, tool, col)| {
                        el.child(render_toolbar_item_icon(
                            &item_id,
                            tool,
                            state.ui.tool_icon_style,
                            14.0,
                            p.text_primary,
                            col,
                            p,
                        ))
                    })
                    .child(
                        div()
                            .truncate()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.text_primary)
                            .child(title),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(5.0))
                    .flex_shrink_0()
                    .child(
                        div()
                            .id(("shortcut-bind-btn", action.index()))
                            .h(px(27.0))
                            .min_w(px(74.0))
                            .px(px(9.0))
                            .rounded(px(7.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(if listening {
                                p.primary
                            } else {
                                p.surface_elevated
                            })
                            .shadow(p.shadow_kbd())
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(if listening { p.primary } else { p.tile_1 }))
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                if listening {
                                    editor.act(Action::CancelRebindShortcut, window, cx);
                                } else {
                                    editor.act(Action::StartRebindShortcut(action), window, cx);
                                }
                            }))
                            .child(
                                div()
                                    .font_family(FONT_MONO)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(if listening {
                                        p.primary_fg
                                    } else {
                                        p.text_primary
                                    })
                                    .child(display_key),
                            ),
                    )
                    .when(has_binding, |el| {
                        el.child(small_icon_btn(
                            ("shortcut-clear-btn", action.index()),
                            Icon::X,
                            p.surface_recessed,
                            p.text_primary,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::ClearShortcut(action), window, cx);
                            }),
                        ))
                    }),
            )
    };

    let mut tool_section = div()
        .p(px(12.0))
        .rounded(px(13.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            div()
                .pb(px(3.0))
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_muted)
                .child("TOOLBAR TOOLS (BY VISIBLE ORDER)"),
        );

    for (idx, &action) in ShortcutAction::TOOL_SLOTS
        .iter()
        .take(visible_slot_count)
        .enumerate()
    {
        let (title, sub_icon) = if let Some(item_id) = flat.get(idx) {
            let slot = profile.slot(item_id);
            let tool = if item_id == "text-select" {
                Tool::Select
            } else {
                slot.and_then(CustomToolbarSlot::supported_tool)
                    .or_else(|| id_to_supported_tool(item_id))
                    .unwrap_or(Tool::Pen)
            };
            let col = slot
                .and_then(CustomToolbarSlot::primary_color)
                .or(match tool {
                    Tool::Pen => Some(state.builtin_ink.pen_color),
                    Tool::Highlighter => Some(state.builtin_ink.highlighter_color),
                    _ => None,
                });
            (
                format!("Slot {} · {}", idx + 1, profile.item_label(item_id)),
                Some((item_id.clone(), tool, col)),
            )
        } else {
            (format!("Slot {} (empty)", idx + 1), None)
        };
        tool_section = tool_section.child(rebind_row(action, title, sub_icon, cx));
    }

    let mut history_section = div()
        .p(px(12.0))
        .rounded(px(13.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            div()
                .pb(px(3.0))
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_muted)
                .child("UNDO, REDO & OPEN TABS"),
        );

    for action in ShortcutAction::HISTORY
        .into_iter()
        .chain(ShortcutAction::TABS)
    {
        history_section =
            history_section.child(rebind_row(action, action.label().to_owned(), None, cx));
    }

    div()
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
                        .text_size(px(11.5))
                        .text_color(p.text_secondary)
                        .child("Click any keycap to rebind. Non-Latin layouts map automatically; AltGr is preserved."),
                )
                .child(small_pill_btn(
                    ("settings-shortcuts-reset", 0),
                    "Reset Defaults",
                    p.surface,
                    p.text_primary,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ResetShortcuts, window, cx);
                    }),
                )),
        )
        .when_some(state.shortcut_conflict.clone(), |el, msg| {
            el.child(
                div()
                    .px(px(11.0))
                    .py(px(8.0))
                    .rounded(px(10.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.tile_4)
                    .font_family(FONT_MONO)
                    .text_size(px(11.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.tile_ink)
                    .child(msg),
            )
        })
        .child(tool_section)
        .child(history_section)
        .child(render_shortcuts_reference(state, p))
}

fn render_settings_pen_input(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let ink = &state.ink;
    let reduced = state.ui.reduced_motion;
    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Stroke Smoothing (One-Euro)", p))
                .child(
                    div().flex().flex_row().gap(px(6.0)).children(
                        SmoothingPreset::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, sm)| {
                                settings_choice_btn(
                                    ("settings-smooth", ix),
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
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Pressure Curve", p))
                .child(div().flex().flex_row().gap(px(6.0)).children(
                    PressureCurve::ALL.into_iter().enumerate().map(|(ix, cv)| {
                        settings_choice_btn(
                            ("settings-curve", ix),
                            cv.label(),
                            ink.pressure_curve == cv,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::PressureCurve(cv), window, cx);
                            }),
                        )
                    }),
                )),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Pressure Contrast Strength", p))
                .child(
                    div().flex().flex_row().gap(px(6.0)).children(
                        PressureStrength::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, st)| {
                                settings_choice_btn(
                                    ("settings-strength", ix),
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
        .child(settings_switch_card(
            "settings-hold-shape",
            "Hold to Shape",
            "Pause at the end of a pen stroke to snap clean lines, arrows, and polygons",
            ink.hold_to_shape,
            reduced,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleHoldToShape, window, cx);
            }),
        ))
        .child(settings_switch_card(
            "settings-mouse-vel",
            "Mouse Velocity Pressure Simulation",
            "Simulate expressive pen taper when drawing with a mouse or trackpad",
            ink.mouse_pressure_simulation,
            reduced,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleMousePressureSim, window, cx);
            }),
        ))
        .child(settings_switch_card(
            "settings-palm",
            "Palm Rejection",
            "Ignore incidental palm contacts during active pen strokes",
            state.input_settings.palm_rejection_enabled,
            reduced,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::TogglePalmRejection, window, cx);
            }),
        ))
        .child(settings_switch_card(
            "settings-tail-eraser",
            "Stylus Tail / Barrel Eraser",
            "Temporarily switch to Eraser while the stylus eraser contact is active",
            state.input_settings.stylus_inverted_eraser_enabled,
            reduced,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleStylusEraser, window, cx);
            }),
        ))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Spacebar Pan Behavior", p))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(8.0))
                        .child(settings_choice_btn(
                            ("settings-space", 0),
                            "Toggle Pan",
                            state.input_settings.spacebar_behavior == SpacebarBehavior::TogglePan,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(
                                    Action::SpacebarBehavior(SpacebarBehavior::TogglePan),
                                    window,
                                    cx,
                                );
                            }),
                        ))
                        .child(settings_choice_btn(
                            ("settings-space", 1),
                            "Hold Hand",
                            state.input_settings.spacebar_behavior == SpacebarBehavior::HoldHand,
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
        )
}

fn render_settings_viewer(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let quality = state.quality;
    let reduced = state.ui.reduced_motion;
    div()
        .flex()
        .flex_col()
        .gap(px(14.0))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Page View Mode", p))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(6.0))
                        .child(settings_choice_btn(
                            ("settings-vmode", 0),
                            "Continuous",
                            state.mode == ViewMode::Continuous,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::Continuous), window, cx);
                            }),
                        ))
                        .child(settings_choice_btn(
                            ("settings-vmode", 1),
                            "Single Page",
                            state.mode == ViewMode::Single,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::Single), window, cx);
                            }),
                        ))
                        .child(settings_choice_btn(
                            ("settings-vmode", 2),
                            "Two-Page",
                            state.mode == ViewMode::TwoPage,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::Mode(ViewMode::TwoPage), window, cx);
                            }),
                        )),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Reading Paper Tint", p))
                .child(
                    div().flex().flex_row().gap(px(6.0)).children(
                        [
                            (Tint::Normal, "Normal"),
                            (Tint::Sepia, "Sepia"),
                            (Tint::Cream, "Cream"),
                            (Tint::SoftDark, "Soft Dark"),
                            (Tint::OledDark, "OLED"),
                        ]
                        .into_iter()
                        .enumerate()
                        .map(|(ix, (t, lbl))| {
                            settings_choice_btn(
                                ("settings-tint", ix),
                                lbl,
                                state.tint == t,
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(Action::Tint(t), window, cx);
                                }),
                            )
                        }),
                    ),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(settings_section_title("Render DPI Target", p))
                .child(
                    div().flex().flex_row().gap(px(6.0)).children(
                        [
                            (None, "Auto"),
                            (Some(72), "72"),
                            (Some(150), "150"),
                            (Some(300), "300"),
                            (Some(600), "600"),
                        ]
                        .into_iter()
                        .enumerate()
                        .map(|(ix, (dpi, lbl))| {
                            let next: RenderQuality = quality.with_target_dpi(dpi);
                            settings_choice_btn(
                                ("settings-dpi", ix),
                                lbl,
                                quality.target_dpi == dpi,
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(Action::Quality(next), window, cx);
                                }),
                            )
                        }),
                    ),
                ),
        )
        .child(settings_switch_card(
            "settings-autohide-header",
            "Auto-hide Header in Fullscreen",
            "Reveal the top editor header when hovering near the top screen edge",
            state.ui.auto_hide_header_in_fullscreen,
            reduced,
            p,
            cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleAutoHideHeader, window, cx);
            }),
        ))
}

fn render_settings_about(p: Palette) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(
            div()
                .p(px(16.0))
                .rounded(px(14.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface)
                .shadow(p.shadow_card_sm())
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(10.0))
                        .child(neo_logo_badge(36.0, 23.0, 10.0, 6.0, p))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .font_family(FONT_MONO)
                                        .text_size(px(15.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.text_primary)
                                        .child("veditor"),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .text_color(p.text_secondary)
                                        .child("Offline-first PDF reader and vector ink workspace"),
                                ),
                        ),
                )
                .child(
                    div()
                        .text_size(px(12.0))
                        .text_color(p.text_secondary)
                        .line_height(px(18.0))
                        .child("Built natively for crisp GPU-accelerated PDF reading, pressure-sensitive freehand ink, translucent highlighting, customizable toolbars and profiles, dynamic keyboard shortcuts, and full Persian/BiDi text support."),
                ),
        )
        .child(
            div()
                .p(px(12.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child("100% Local · Zero Telemetry"),
                )
                .child(neo_kbd("Neo-Brutalist", p)),
        )
}

fn settings_section_title(title: &'static str, p: Palette) -> Div {
    div()
        .font_family(FONT_MONO)
        .text_size(px(12.0))
        .font_weight(FontWeight::BOLD)
        .text_color(p.text_primary)
        .child(title)
}

fn settings_choice_btn(
    id: (&'static str, usize),
    label: &'static str,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .h(px(34.0))
        .px(px(8.0))
        .rounded(px(10.0))
        .border_2()
        .border_color(p.ink)
        .bg(if active { p.primary } else { p.surface })
        .shadow(if active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(if active { p.primary_fg } else { p.text_primary })
                .whitespace_nowrap()
                .child(label),
        )
}

#[allow(clippy::too_many_arguments)]
fn settings_switch_card(
    id: &'static str,
    title: &'static str,
    caption: &'static str,
    on: bool,
    reduced_motion: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .p(px(12.0))
        .rounded(px(12.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(12.0))
        .cursor_pointer()
        .hover(move |s| s.bg(p.surface_hover))
        .on_click(on_click)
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
                        .text_size(px(12.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(title),
                )
                .child(
                    div()
                        .text_size(px(11.0))
                        .text_color(p.text_secondary)
                        .child(caption),
                ),
        )
        .child(neo_switch_animated(
            (id, on as usize),
            on,
            reduced_motion,
            p,
        ))
}

fn small_pill_btn(
    id: (&'static str, usize),
    label: impl Into<String>,
    bg: gpui::Hsla,
    fg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(26.0))
        .px(px(8.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl_sm()))
        .on_click(on_click)
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label.into()),
        )
}

fn small_icon_btn(
    id: (&'static str, usize),
    which: Icon,
    bg: gpui::Hsla,
    fg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .size(px(26.0))
        .flex_shrink_0()
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl_sm()))
        .on_click(on_click)
        .child(icon(which, 12.0, fg))
}

/// Renders the Neo-Brutalist Password Unlock Dialog.
pub fn render_password_dialog(state: &State, p: Palette, cx: &mut Context<Editor>) -> Option<Div> {
    let pv = state.password_view.as_ref()?;
    let w = 420.0_f32.min((state.window_width - 32.0).max(300.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - 230.0) * 0.45).max(40.0);

    let card = div()
        .id("password-modal-card")
        .w(px(w))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .p(px(18.0))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .occlude()
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .size(px(34.0))
                        .rounded(px(10.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(p.tile_2)
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(Icon::Lock, 17.0, p.tile_ink)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(14.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Password Required"),
                        )
                        .child(
                            div()
                                .truncate()
                                .text_size(px(11.5))
                                .text_color(p.text_secondary)
                                .child(pv.title.clone()),
                        ),
                ),
        )
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .child(div().flex_1().min_w(px(0.0)).child(pv.field.clone()))
                .child(
                    div()
                        .id("password-mask-toggle")
                        .size(px(36.0))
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
                        .hover(move |s| s.bg(p.tile_2))
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::PasswordToggleMask, window, cx);
                        }))
                        .child(icon(
                            if pv.shown { Icon::EyeOff } else { Icon::Eye },
                            16.0,
                            p.text_primary,
                        )),
                ),
        )
        .when(pv.retry, |el| {
            el.child(
                div()
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(9.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.tile_4)
                    .font_family(FONT_MONO)
                    .text_size(px(11.5))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.tile_ink)
                    .child("Incorrect password. Please try again."),
            )
        })
        .child(
            div()
                .flex()
                .flex_row()
                .justify_end()
                .gap(px(8.0))
                .child(dialog_btn(
                    "password-cancel-btn",
                    "Cancel",
                    p.surface_elevated,
                    p.text_primary,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::PasswordCancel, window, cx);
                    }),
                ))
                .child(dialog_btn(
                    "password-unlock-btn",
                    "Unlock PDF",
                    p.primary,
                    p.primary_fg,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::PasswordSubmit, window, cx);
                    }),
                )),
        );

    Some(
        div()
            .child(modal_backdrop(
                "password-modal-backdrop",
                60,
                state.window_width,
                state.window_height,
                |editor, window, cx| editor.act(Action::PasswordCancel, window, cx),
                cx,
            ))
            .child(
                deferred(anchored().position(point(px(x), px(y))).child(card)).with_priority(61),
            ),
    )
}

/// Renders the Neo-Brutalist Confirmation Dialog.
pub fn render_confirm_dialog(state: &State, p: Palette, cx: &mut Context<Editor>) -> Option<Div> {
    let dlg = state.confirm_dialog.as_ref()?;
    let w = 440.0_f32.min((state.window_width - 32.0).max(300.0));
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - 200.0) * 0.45).max(40.0);

    let card = div()
        .id("confirm-modal-card")
        .w(px(w))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(18.0))
        .shadow(p.shadow_card_lg())
        .p(px(18.0))
        .flex()
        .flex_col()
        .gap(px(12.0))
        .occlude()
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .size(px(34.0))
                        .flex_shrink_0()
                        .rounded(px(10.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(if dlg.danger { p.tile_4 } else { p.tile_1 })
                        .shadow(p.shadow_ctrl_sm())
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(Icon::AlertTriangle, 17.0, p.tile_ink)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .font_family(FONT_MONO)
                        .text_size(px(14.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(dlg.title.clone()),
                ),
        )
        .child(
            div()
                .text_size(px(12.5))
                .text_color(p.text_secondary)
                .line_height(px(18.0))
                .child(dlg.detail.clone()),
        )
        .child(
            div()
                .pt(px(4.0))
                .flex()
                .flex_row()
                .justify_end()
                .gap(px(8.0))
                .child(dialog_btn(
                    "confirm-cancel-btn",
                    "Cancel",
                    p.surface_elevated,
                    p.text_primary,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ConfirmCancel, window, cx);
                    }),
                ))
                .child(dialog_btn(
                    "confirm-accept-btn",
                    dlg.confirm_label,
                    if dlg.danger { p.tile_4 } else { p.primary },
                    if dlg.danger { p.tile_ink } else { p.primary_fg },
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ConfirmAccept, window, cx);
                    }),
                )),
        );

    Some(
        div()
            .child(modal_backdrop(
                "confirm-modal-backdrop",
                65,
                state.window_width,
                state.window_height,
                |editor, window, cx| editor.act(Action::ConfirmCancel, window, cx),
                cx,
            ))
            .child(
                deferred(anchored().position(point(px(x), px(y))).child(card)).with_priority(66),
            ),
    )
}

/// Renders a crisp Neo-Brutalist loading card while opening a PDF document.
pub fn render_loading_overlay(state: &State, p: Palette) -> Div {
    let w = 250.0;
    let x = ((state.window_width - w) * 0.5).max(16.0);
    let y = ((state.window_height - 70.0) * 0.45).max(40.0);

    let card = div()
        .w(px(w))
        .px(px(18.0))
        .py(px(14.0))
        .rounded(px(14.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(10.0))
        .occlude()
        .child(
            div()
                .size(px(28.0))
                .rounded(px(8.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.primary)
                .flex()
                .items_center()
                .justify_center()
                .child(icon(Icon::RefreshCw, 14.0, p.primary_fg)),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(13.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child("Opening PDF…"),
        );

    div().child(deferred(anchored().position(point(px(x), px(y))).child(card)).with_priority(70))
}

/// Renders a Neo-Brutalist dismissible toast notification banner with optional Undo button.
pub fn render_toast(state: &State, p: Palette, cx: &mut Context<Editor>) -> Option<Div> {
    let toast = state.toast.as_ref()?;
    let (bg, fg, which) = match toast.kind {
        ToastKind::Info => (p.tile_1, p.tile_ink, Icon::Info),
        ToastKind::Success => (p.tile_5, p.tile_ink, Icon::Check),
        ToastKind::Error => (p.tile_4, p.tile_ink, Icon::AlertTriangle),
    };
    let max_w = 450.0_f32.min((state.window_width - 40.0).max(220.0));
    let x = ((state.window_width - max_w) * 0.5).max(20.0);
    let y = (state.window_height - 76.0).max(60.0);

    let card = div()
        .id("neo-toast-banner")
        .w(px(max_w))
        .px(px(14.0))
        .py(px(9.0))
        .rounded(px(12.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_card_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(10.0))
        .occlude()
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .min_w(px(0.0))
                .flex_1()
                .child(icon(which, 15.0, fg))
                .child(
                    div()
                        .truncate()
                        .font_family(FONT_MONO)
                        .text_size(px(12.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(fg)
                        .child(toast.message.clone()),
                ),
        )
        .child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .flex_shrink_0()
                .when(toast.undo_hide, |el| {
                    let lbl = toast.action_label.unwrap_or("Undo");
                    el.child(small_pill_btn(
                        ("neo-toast-undo", 0),
                        lbl,
                        p.surface_elevated,
                        p.text_primary,
                        p,
                        cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::UndoHideToolbarItem, window, cx);
                        }),
                    ))
                })
                .child(
                    div()
                        .id("neo-toast-close")
                        .size(px(22.0))
                        .flex_shrink_0()
                        .rounded(px(6.0))
                        .border_1()
                        .border_color(p.ink)
                        .bg(p.surface_elevated)
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .on_click(cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::DismissToast, window, cx);
                        }))
                        .child(icon(Icon::X, 11.0, p.text_primary)),
                ),
        );

    Some(
        div().child(
            deferred(
                anchored()
                    .position(point(px(x), px(y)))
                    .child(with_nb_entrance(
                        card,
                        ("toast-anim", toast.generation as usize),
                        state.ui.reduced_motion,
                        8.0,
                    )),
            )
            .with_priority(75),
        ),
    )
}

fn dialog_btn(
    id: &'static str,
    label: &'static str,
    bg: gpui::Hsla,
    fg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(36.0))
        .px(px(14.0))
        .rounded(px(10.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl()))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(12.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .child(label),
        )
}

fn modal_close_btn(
    id: &'static str,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .size(px(30.0))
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
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(icon(Icon::X, 14.0, p.text_primary))
}

fn render_settings_guides(
    guides: crate::app::GuidesSettings,
    reduced: bool,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    use crate::app::{GuidesSettings, SmartSnapStrength};
    let toggle = |id, title, caption, field: fn(&mut GuidesSettings) -> &mut bool| {
        let mut snapshot = guides;
        settings_switch_card(
            id,
            title,
            caption,
            *field(&mut snapshot),
            reduced,
            p,
            cx.listener(move |editor, _, _, cx| {
                let value = field(&mut editor.guides);
                *value = !*value;
                cx.notify();
            }),
        )
    };
    let header = div()
        .flex()
        .flex_col()
        .gap(px(10.0))
        .child(toggle(
            "guides-master",
            "Show Alignment Guides",
            "Hold Alt while dragging to pause guides.",
            |g| &mut g.enabled,
        ))
        .child(div().flex().child(settings_choice_btn(
            ("guides-reset", 0),
            "Reset Defaults",
            false,
            p,
            cx.listener(|editor, _, _, cx| {
                editor.guides = GuidesSettings::default();
                editor.shape_geometry.clear_snap_angle_15_overrides();
                editor.shape_geometry.clear_connect_lines_overrides();
                cx.notify();
            }),
        )));
    if !guides.enabled {
        return header;
    }
    let strengths = [
        ("Off", SmartSnapStrength::Off),
        ("Subtle", SmartSnapStrength::Subtle),
        ("Balanced", SmartSnapStrength::Balanced),
        ("Strong", SmartSnapStrength::Strong),
    ];
    header
        .child(settings_section_title("Snap Pull Strength", p))
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(6.0))
                .children(
                    strengths
                        .into_iter()
                        .enumerate()
                        .map(|(i, (label, strength))| {
                            settings_choice_btn(
                                ("guide-strength", i),
                                label,
                                guides.smart_snap_strength == strength,
                                p,
                                cx.listener(move |editor, _, _, cx| {
                                    editor.guides.smart_snap_strength = strength;
                                    cx.notify();
                                }),
                            )
                        }),
                ),
        )
        .child(settings_section_title("Moving & Arranging Items", p))
        .child(toggle(
            "guide-page",
            "Page Center & Margins",
            "Align items with the page.",
            |g| &mut g.smart_page_center,
        ))
        .child(toggle(
            "guide-edges",
            "Object Edges",
            "Line up edges with nearby items.",
            |g| &mut g.smart_object_edges,
        ))
        .child(toggle(
            "guide-centers",
            "Object Centers",
            "Align the centers of nearby items.",
            |g| &mut g.smart_object_centers,
        ))
        .child(toggle(
            "guide-spacing",
            "Equal Spacing",
            "Show matching gaps between items.",
            |g| &mut g.smart_equal_spacing,
        ))
        .child(settings_section_title("Drawing Shapes", p))
        .child(toggle(
            "guide-axis",
            "Axis Alignment",
            "Show horizontal and vertical guides.",
            |g| &mut g.shape_alignment,
        ))
        .child(toggle(
            "guide-symmetry",
            "Symmetry",
            "Show the symmetry axis of a shape.",
            |g| &mut g.shape_symmetry,
        ))
        .child(toggle(
            "guide-right",
            "Right Angles",
            "Mark corners that form a 90° angle.",
            |g| &mut g.shape_right_angles,
        ))
        .child(settings_switch_card(
            "guide-angle",
            "Snap to 15°",
            "Snap lines, arrows and polygon edges by default.",
            guides.default_snap_angle_15,
            reduced,
            p,
            cx.listener(|editor, _, _, cx| {
                editor.guides.default_snap_angle_15 = !editor.guides.default_snap_angle_15;
                editor.shape_geometry.clear_snap_angle_15_overrides();
                cx.notify();
            }),
        ))
        .child(settings_switch_card(
            "guide-connect",
            "Connect Lines",
            "Join nearby line and arrow endpoints.",
            guides.default_connect_lines,
            reduced,
            p,
            cx.listener(|editor, _, _, cx| {
                editor.guides.default_connect_lines = !editor.guides.default_connect_lines;
                editor.shape_geometry.clear_connect_lines_overrides();
                cx.notify();
            }),
        ))
        .child(settings_section_title("Virtual Ruler", p))
        .child(toggle(
            "guide-ruler-edge",
            "Snap to Edges",
            "Draw along either edge of the ruler.",
            |g| &mut g.ruler_edge_snap,
        ))
        .child(toggle(
            "guide-ruler-angle",
            "Snap Ruler Rotation",
            "Pause at common angles as the ruler turns.",
            |g| &mut g.ruler_angle_snap,
        ))
}
