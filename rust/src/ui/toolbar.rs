use std::f32::consts::{PI, TAU};

use crate::app::{
    Action, ColorPickerAnchor, ColorPickerTarget, CustomToolbarSlot, Editor, GroupMoveAction,
    GuidesSettings, ProfileFormMode, ShapeGeometryPrefs, ShapeStyle, State, Tool, ToolbarDock,
    ToolbarGroupMenu, clamp_toolbar_float_pos, id_to_supported_tool, is_item_read_only_allowed,
    is_selection_id,
};
use crate::ink::{
    EraserCursor, EraserMode, FittedShape, HighlighterBlendMode, HighlighterCursor, HighlighterTip,
    InkSettings, PageRect, PenCursor, PenMode, SHAPE_MAX_CORNER_RADIUS, ShapeStrokeStyle,
    SmoothingPreset, StrokePoint, Vec2, build_gpui_path, build_highlighter_outline,
    build_pen_outline, color_with_opacity, paint_fitted_shape_styled,
    resolve_gpui_highlighter_rgba,
};
use crate::input::{PressureCurve, PressureStrength, SpacebarBehavior};
use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, Corners, Div, FillOptions, FillRule, FontWeight, LineCap,
    LineJoin, MouseButton, MouseDownEvent, PathBuilder, PathStyle, Pixels, ScrollHandle,
    StrokeOptions, anchored, canvas, deferred, div, fill, point, px, rgb, rgba, size,
};

use super::color_picker::{render_color_hex_trigger, render_palette_swatch_strip};
use super::icons::{Icon, icon, icon_sized, render_tool_icon, render_toolbar_item_icon};
use super::theme::{
    EDGE_BAR_VERTICAL_W, FONT_MONO, POPOVER_W, Palette, SIDEBAR_W, dot_grid_layer, format_width,
};
use super::widgets::{neo_slider, neo_switch_animated, with_nb_entrance};

pub(super) const PEN_WIDTH_PRESETS: [f32; 5] = [1.0, 2.0, 4.0, 8.0, 14.0];
pub(super) const PEN_COLOR_SWATCHES: [u32; 8] = [
    0x000000, 0xffffff, 0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0x4f46e5,
];

pub(super) const HL_WIDTH_PRESETS: [f32; 4] = [12.0, 20.0, 32.0, 48.0];
pub(super) const HL_OPACITY_PRESETS: [f32; 3] = [0.25, 0.45, 0.70];
pub(super) const HL_COLOR_SWATCHES: [u32; 6] =
    [0xfef08a, 0x86efac, 0xf472b6, 0x7dd3fc, 0xfdba74, 0xd8b4fe];

pub(super) const ERASER_WIDTH_PRESETS: [f32; 3] = [10.0, 24.0, 48.0];

pub(super) const SHAPE_WIDTH_PRESETS: [f32; 5] = [1.0, 2.0, 4.0, 8.0, 14.0];
pub(super) const SHAPE_OPACITY_PRESETS: [f32; 4] = [0.25, 0.50, 0.75, 1.0];
pub(super) const SHAPE_CORNER_RADIUS_PRESETS: [f32; 5] = [0.0, 4.0, 8.0, 16.0, 24.0];
pub(super) const SHAPE_POLYGON_SIDES_PRESETS: [u8; 5] = [3, 4, 5, 6, 8];
pub(super) const SHAPE_COLOR_SWATCHES: [u32; 7] = [
    0xef4444, 0x3b82f6, 0x10b981, 0x000000, 0xffffff, 0xf59e0b, 0x8b5cf6,
];

const STACK_CHEVRON_W: f32 = 18.0;
const PROFILES_POPOVER_W: f32 = 282.0;
const GROUP_MENU_W: f32 = 236.0;

#[derive(Clone, Debug)]
struct DraggedToolbarItem {
    id: String,
    label: String,
    dark: bool,
}

struct DraggedToolbarItemPreview(DraggedToolbarItem);

impl Render for DraggedToolbarItemPreview {
    fn render(&mut self, _window: &mut gpui::Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let bg = if self.0.dark {
            rgb(0x222634)
        } else {
            rgb(0xfcfbfa)
        };
        let fg = if self.0.dark {
            rgb(0xf6f7fb)
        } else {
            rgb(0x181b22)
        };
        let border = if self.0.dark {
            rgb(0xe2e8f0)
        } else {
            rgb(0x111216)
        };
        div()
            .px(px(10.0))
            .py(px(6.0))
            .rounded(px(9.0))
            .border_2()
            .border_color(border)
            .bg(bg)
            .font_family(FONT_MONO)
            .text_size(px(11.0))
            .font_weight(FontWeight::BOLD)
            .text_color(fg)
            .child(self.0.label.clone())
    }
}

fn header_top_offset(state: &State) -> f32 {
    if state.ui.focus_mode || (state.is_fullscreen && state.ui.auto_hide_header_in_fullscreen) {
        0.0
    } else {
        state.ui.metrics().header_h
    }
}

struct HorizontalToolbarGeom {
    bar_left: f32,
    bar_width: f32,
    profiles_center_x: f32,
    select_center_x: f32,
    fav_max_w: f32,
    group_centers_x: Vec<f32>,
    active_center_x: Option<f32>,
}

fn horizontal_toolbar_geom(state: &State, groups: &[Vec<String>]) -> HorizontalToolbarGeom {
    let m = state.ui.metrics();
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let viewport_w = (state.window_width - sidebar_w).max(240.0);
    let btn = m.tool_btn;
    let gap = 6.0_f32;
    let pad_x = if state.ui.edge_bar_active() {
        10.0
    } else {
        12.0
    };
    let profiles_w = if state.profiles_menu_open && state.window_width >= 900.0 {
        128.0
    } else {
        btn
    };
    let select_stack_extra = if state.toolbar_profiles.active().selection_group().len() > 1 {
        STACK_CHEVRON_W + 2.0
    } else {
        0.0
    };
    let divider_w = 6.0_f32;
    // Fixed left chrome: drag(18) + gap + profiles + gap + hand + gap + select(+stack) + gap + div + gap
    let left_fixed = 18.0
        + gap
        + profiles_w
        + gap
        + btn
        + gap
        + btn
        + select_stack_extra
        + gap
        + divider_w
        + gap;
    // Fixed right chrome: gap + div + gap + ruler + gap + add(+)
    let right_fixed = gap + divider_w + gap + btn + gap + btn;

    let mut fav_natural_w = 0.0_f32;
    let mut rel_centers = Vec::with_capacity(groups.len());
    for (idx, g) in groups.iter().enumerate() {
        if idx > 0 {
            fav_natural_w += gap;
        }
        let item_w = btn
            + if g.len() > 1 {
                STACK_CHEVRON_W + 2.0
            } else {
                0.0
            };
        rel_centers.push(fav_natural_w + btn * 0.5);
        fav_natural_w += item_w;
    }

    let max_bar_w = (viewport_w - 34.0).max(220.0);
    let fav_max_w = (max_bar_w - pad_x * 2.0 - left_fixed - right_fixed).max(btn + 4.0);
    let fav_used_w = fav_natural_w.min(fav_max_w);
    let content_w = left_fixed + fav_used_w + right_fixed;
    let bar_width = (content_w + pad_x * 2.0).min(max_bar_w);
    let bar_left = match state.ui.toolbar_dock {
        ToolbarDock::Float => {
            let header_h = header_top_offset(state);
            let vh = (state.window_height - header_h).max(1.0);
            let (raw_x, raw_y) = state.ui.toolbar_float_pos.unwrap_or((
                sidebar_w + (viewport_w - bar_width).max(16.0) * 0.5,
                header_h + 24.0,
            ));
            let (fx, _) = clamp_toolbar_float_pos(
                raw_x,
                raw_y,
                bar_width,
                btn + 16.0,
                sidebar_w,
                header_h,
                viewport_w,
                vh,
            );
            fx
        }
        _ => sidebar_w + (viewport_w - bar_width) * 0.5,
    };

    let profiles_center_x = bar_left + pad_x + 18.0 + gap + profiles_w * 0.5;
    let select_center_x = bar_left
        + pad_x
        + 18.0
        + gap
        + profiles_w
        + gap
        + btn
        + gap
        + (btn + select_stack_extra) * 0.5;
    let fav_area_left = bar_left + pad_x + left_fixed;
    let scroll_x = f32::from(state.toolbar_scroll.offset().x);

    let group_centers_x: Vec<f32> = rel_centers
        .iter()
        .map(|rel| fav_area_left + *rel + scroll_x)
        .collect();

    let active_center_x = groups
        .iter()
        .enumerate()
        .find(|(_, g)| group_contains_active(g, state))
        .map(|(ix, _)| group_centers_x[ix]);

    HorizontalToolbarGeom {
        bar_left,
        bar_width,
        profiles_center_x,
        select_center_x,
        fav_max_w,
        group_centers_x,
        active_center_x,
    }
}

fn group_contains_active(group: &[String], state: &State) -> bool {
    let active_id = state.active_toolbar_item_id();
    if state.read_only && !is_item_read_only_allowed(active_id) {
        return false;
    }
    group.iter().any(|id| id == active_id)
}

fn group_face_id<'a>(group: &'a [String], state: &State) -> &'a str {
    let active_id = state.active_toolbar_item_id();
    if (!state.read_only || is_item_read_only_allowed(active_id))
        && let Some(found) = group.iter().find(|id| id.as_str() == active_id)
    {
        return found.as_str();
    }
    group[0].as_str()
}

/// Renders the Neo-Brutalist editor toolbar driven dynamically by the active Toolbar Profile
/// (`TBR-01`..`TBR-04`), supporting Top / Bottom / Left / Right / Floating docks, Full Edge-Bar,
/// Profiles trigger, pinned Hand & Select, scrollable favorites with custom preset slots & stacks,
/// drag-to-reorder/stack, and the `[+]` Tool Library button.
pub fn render_toolbar(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let m = state.ui.metrics();
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let header_h = header_top_offset(state);
    let dock = state.ui.toolbar_dock;
    let edge_bar = state.ui.edge_bar_active();
    let vertical = dock.is_vertical();
    let read_only = state.read_only;

    let profile = state.toolbar_profiles.active();
    let selection_group = profile.selection_group();
    let fav_groups = profile.visible_supported_favorite_groups();
    let h_geom = horizontal_toolbar_geom(state, &fav_groups);

    let is_hand = state.active_slot_id.is_none() && matches!(state.tool, Tool::Hand);
    let non_default_profile = state.toolbar_profiles.active_name() != "Default"
        || state.toolbar_profiles.profile_count() > 1;

    let drag_handle = div()
        .id("toolbar-drag-handle")
        .w(px(if vertical { m.tool_btn } else { 18.0 }))
        .h(px(if vertical { 18.0 } else { m.tool_btn }))
        .flex_shrink_0()
        .rounded(px(6.0))
        .flex()
        .items_center()
        .justify_center()
        .cursor_grab()
        .hover(move |s| s.bg(p.surface_elevated))
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, ev: &MouseDownEvent, _window, cx| {
                cx.stop_propagation();
                editor.begin_toolbar_drag(f32::from(ev.position.x), f32::from(ev.position.y), cx);
            }),
        )
        .child(icon(
            if vertical {
                Icon::GripHorizontal
            } else {
                Icon::GripVertical
            },
            14.0,
            p.text_muted,
        ));

    // Profiles menu trigger (`docs/toolbar-profiles.md`, `src/ui/components/tool-library.ts`)
    let show_profile_pill = !vertical && state.profiles_menu_open && state.window_width >= 900.0;
    let profiles_btn = div()
        .id("toolbar-profiles-btn")
        .h(px(m.tool_btn))
        .when(show_profile_pill, |el| el.w(px(128.0)).px(px(8.0)))
        .when(!show_profile_pill, |el| el.w(px(m.tool_btn)))
        .flex_shrink_0()
        .rounded(px(9.0))
        .border_2()
        .border_color(if state.profiles_menu_open {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(if state.profiles_menu_open {
            p.secondary
        } else {
            gpui::transparent_black()
        })
        .when(state.profiles_menu_open, |el| el.shadow(p.shadow_ctrl_sm()))
        .relative()
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if state.profiles_menu_open {
                p.secondary
            } else {
                p.surface_elevated
            })
            .border_color(p.ink)
            .shadow(p.shadow_ctrl_sm())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::ToggleProfilesMenu, window, cx);
        }))
        .child(icon(
            Icon::Layers,
            16.0,
            if state.profiles_menu_open {
                p.secondary_fg
            } else {
                p.text_primary
            },
        ))
        .when(show_profile_pill, |el| {
            el.child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .truncate()
                    .font_family(FONT_MONO)
                    .text_size(px(10.5))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.secondary_fg)
                    .child(state.toolbar_profiles.active_name().to_owned()),
            )
            .child(icon(Icon::ChevronDown, 11.0, p.secondary_fg))
        })
        .when(!show_profile_pill && non_default_profile, |el| {
            el.child(
                div()
                    .absolute()
                    .top(px(3.0))
                    .right(px(3.0))
                    .size(px(6.5))
                    .rounded_full()
                    .border_1()
                    .border_color(p.ink)
                    .bg(p.tile_1),
            )
        });

    let fav_max_h = (state.window_height - header_h - 240.0).max(m.tool_btn + 8.0);
    let favorites_inner = div()
        .flex()
        .when(vertical, |el| el.flex_col().items_center().gap(px(5.0)))
        .when(!vertical, |el| el.flex_row().items_center().gap(px(6.0)))
        .children(fav_groups.iter().enumerate().map(|(fav_idx, group)| {
            let face_id = group_face_id(group, state).to_owned();
            let is_stack = group.len() > 1;
            let stack_open = state.open_group_menu == Some(ToolbarGroupMenu::Favorite(fav_idx));
            let face_enabled = !read_only || is_item_read_only_allowed(&face_id);

            let face_btn = favorite_item_button(
                fav_idx,
                &face_id,
                profile.slot(&face_id),
                face_enabled,
                state,
                p,
                cx,
            );

            if !is_stack {
                face_btn.into_any_element()
            } else {
                div()
                    .id(("toolbar-stack-wrap", fav_idx))
                    .flex_shrink_0()
                    .flex()
                    .when(vertical, |el| el.flex_col().items_center().gap(px(2.0)))
                    .when(!vertical, |el| el.flex_row().items_center().gap(px(2.0)))
                    .child(face_btn)
                    .child(
                        div()
                            .id(("toolbar-stack-btn", fav_idx))
                            .w(px(if vertical {
                                m.tool_btn
                            } else {
                                STACK_CHEVRON_W
                            }))
                            .h(px(if vertical {
                                STACK_CHEVRON_W
                            } else {
                                m.tool_btn
                            }))
                            .flex_shrink_0()
                            .rounded(px(7.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(if stack_open {
                                p.secondary
                            } else {
                                p.surface_elevated
                            })
                            .shadow(p.shadow_ctrl_press())
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(if stack_open { p.secondary } else { p.tile_2 }))
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                editor.act(
                                    Action::ToggleGroupMenu(ToolbarGroupMenu::Favorite(fav_idx)),
                                    window,
                                    cx,
                                );
                            }))
                            .child(icon(
                                if stack_open {
                                    Icon::ChevronUp
                                } else {
                                    Icon::ChevronDown
                                },
                                11.0,
                                if stack_open {
                                    p.secondary_fg
                                } else {
                                    p.text_primary
                                },
                            )),
                    )
                    .into_any_element()
            }
        }));

    let favorites_scroll = div()
        .id("toolbar-favorites-scroll")
        .flex_shrink_1()
        .when(!vertical, |el| {
            el.max_w(px(h_geom.fav_max_w))
                .overflow_x_scroll()
                .track_scroll(&state.toolbar_scroll)
        })
        .when(vertical, |el| {
            el.max_h(px(fav_max_h))
                .overflow_y_scroll()
                .track_scroll(&state.toolbar_scroll)
        })
        .child(favorites_inner);

    let ruler_btn = super::widgets::lift(
        div()
            .id("toolbar-ruler-btn")
            .size(px(m.tool_btn))
            .flex_shrink_0()
            .rounded(px(9.0))
            .border_2()
            .border_color(if state.ruler_open {
                p.ink
            } else {
                gpui::transparent_black()
            })
            .bg(if state.ruler_open {
                p.primary
            } else {
                gpui::transparent_black()
            })
            .when(state.ruler_open, |el| el.shadow(p.shadow_ctrl_sm()))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(!state.ruler_open, |el| {
                el.hover(move |s| {
                    s.bg(p.surface_elevated)
                        .border_color(p.ink)
                        .shadow(p.shadow_ctrl_sm())
                })
            })
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(|editor, _ev, window, cx| {
                editor.act(Action::ToggleRuler, window, cx);
            }))
            .child(icon(
                Icon::Ruler,
                m.tool_icon,
                if state.ruler_open {
                    p.primary_fg
                } else {
                    p.text_primary
                },
            )),
        gpui::SharedString::from("lift-toolbar-ruler"),
        p,
    );

    let add_tool_btn = div()
        .id("toolbar-add-tool-btn")
        .size(px(m.tool_btn))
        .flex_shrink_0()
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(if state.tool_library_open {
            p.primary
        } else {
            p.surface_elevated
        })
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if state.tool_library_open {
                p.primary
            } else {
                p.tile_5
            })
            .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::ToggleToolLibrary, window, cx);
        }))
        .child(icon(
            Icon::Plus,
            16.0,
            if state.tool_library_open {
                p.primary_fg
            } else {
                p.text_primary
            },
        ));

    let items_row = div()
        .flex()
        .when(vertical, |el| el.flex_col().items_center().gap(px(5.0)))
        .when(!vertical, |el| el.flex_row().items_center().gap(px(6.0)))
        .child(drag_handle)
        .child(profiles_btn)
        .child(pinned_tool_button(
            "tool-hand",
            Tool::Hand,
            is_hand,
            state,
            p,
            cx,
        ))
        .child(selection_group_control(
            &selection_group,
            vertical,
            state,
            p,
            cx,
        ))
        .when(!fav_groups.is_empty(), |el| {
            el.child(toolbar_divider(vertical, p))
                .child(favorites_scroll)
        })
        .child(toolbar_divider(vertical, p))
        .child(ruler_btn)
        .child(add_tool_btn);

    if edge_bar {
        let bar_h = m.tool_btn + 14.0;
        let bar = div()
            .bg(p.surface)
            .border_color(p.ink)
            .flex()
            .items_center()
            .justify_center()
            .occlude()
            .child(items_row);

        return match dock {
            ToolbarDock::Top => div()
                .absolute()
                .top(px(header_h))
                .left(px(sidebar_w))
                .right_0()
                .h(px(bar_h))
                .child(bar.size_full().border_b_2()),
            ToolbarDock::Bottom => div()
                .absolute()
                .bottom_0()
                .left(px(sidebar_w))
                .right_0()
                .h(px(bar_h))
                .child(bar.size_full().border_t_2()),
            ToolbarDock::Left => div()
                .absolute()
                .top(px(header_h))
                .bottom_0()
                .left(px(sidebar_w))
                .w(px(EDGE_BAR_VERTICAL_W))
                .child(bar.size_full().border_r_2()),
            ToolbarDock::Right => div()
                .absolute()
                .top(px(header_h))
                .bottom_0()
                .right_0()
                .w(px(EDGE_BAR_VERTICAL_W))
                .child(bar.size_full().border_l_2()),
            ToolbarDock::Float => div(),
        };
    }

    let capsule = div()
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(14.0))
        .shadow(p.shadow_card())
        .when(!vertical, |el| el.px(px(10.0)).py(px(6.0)))
        .when(vertical, |el| el.px(px(6.0)).py(px(10.0)))
        .occlude()
        .child(items_row);

    match dock {
        ToolbarDock::Top => div()
            .absolute()
            .top(px(header_h + 16.0))
            .left(px(sidebar_w))
            .right_0()
            .flex()
            .flex_row()
            .justify_center()
            .child(capsule),
        ToolbarDock::Bottom => div()
            .absolute()
            .bottom(px(16.0))
            .left(px(sidebar_w))
            .right_0()
            .flex()
            .flex_row()
            .justify_center()
            .child(capsule),
        ToolbarDock::Left => div()
            .absolute()
            .top(px(header_h))
            .bottom_0()
            .left(px(sidebar_w + 16.0))
            .flex()
            .flex_col()
            .justify_center()
            .child(capsule),
        ToolbarDock::Right => div()
            .absolute()
            .top(px(header_h))
            .bottom_0()
            .right(px(16.0))
            .flex()
            .flex_col()
            .justify_center()
            .child(capsule),
        ToolbarDock::Float => {
            let vw = (state.window_width - sidebar_w).max(1.0);
            let vh = (state.window_height - header_h).max(1.0);
            let (raw_x, raw_y) = state.ui.toolbar_float_pos.unwrap_or((
                sidebar_w + (vw - h_geom.bar_width).max(16.0) * 0.5,
                header_h + 24.0,
            ));
            let (fx, fy) = clamp_toolbar_float_pos(
                raw_x,
                raw_y,
                h_geom.bar_width,
                m.tool_btn + 16.0,
                sidebar_w,
                header_h,
                vw,
                vh,
            );
            div().absolute().left(px(fx)).top(px(fy)).child(capsule)
        }
    }
}

fn pinned_tool_button(
    id: &'static str,
    tool: Tool,
    active: bool,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let m = state.ui.metrics();
    let base_fg = if active { p.primary_fg } else { p.text_primary };
    let icon_el = render_tool_icon(
        tool,
        state.ui.tool_icon_style,
        m.tool_icon,
        base_fg,
        None,
        p,
    );

    super::widgets::lift(
        div()
            .id(id)
            .size(px(m.tool_btn))
            .flex_shrink_0()
            .rounded(px(9.0))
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
            .when(active, |el| el.shadow(p.shadow_ctrl_sm()))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(!active, |el| {
                el.hover(move |s| {
                    s.bg(p.surface_elevated)
                        .border_color(p.ink)
                        .shadow(p.shadow_ctrl_sm())
                })
            })
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(Action::SelectToolbarToolFromBar(tool), window, cx);
            }))
            .child(icon_el),
        gpui::SharedString::from(format!("lift-{id}")),
        p,
    )
}

fn selection_group_control(
    selection_group: &[String],
    vertical: bool,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let m = state.ui.metrics();
    let face_id = group_face_id(selection_group, state).to_owned();
    let active = group_contains_active(selection_group, state);
    let base_fg = if active { p.primary_fg } else { p.text_primary };
    let face_tool = id_to_supported_tool(&face_id).unwrap_or(Tool::Select);
    let icon_el = render_toolbar_item_icon(
        &face_id,
        face_tool,
        state.ui.tool_icon_style,
        m.tool_icon,
        base_fg,
        None,
        p,
    );
    let click_face_id = face_id.clone();

    let face_btn = super::widgets::lift(
        div()
            .id("tool-select")
            .size(px(m.tool_btn))
            .flex_shrink_0()
            .rounded(px(9.0))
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
            .when(active, |el| el.shadow(p.shadow_ctrl_sm()))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(!active, |el| {
                el.hover(move |s| {
                    s.bg(p.surface_elevated)
                        .border_color(p.ink)
                        .shadow(p.shadow_ctrl_sm())
                })
            })
            .active(move |s| s.shadow(p.shadow_ctrl_press()))
            .drag_over::<DraggedToolbarItem>(move |style, dragged, _window, _cx| {
                if is_selection_id(&dragged.id) && dragged.id != "select" {
                    style.border_color(p.ink).bg(p.tile_1.opacity(0.6))
                } else {
                    style
                }
            })
            .on_drop(
                cx.listener(|editor, dragged: &DraggedToolbarItem, window, cx| {
                    if is_selection_id(&dragged.id) && dragged.id != "select" {
                        editor.act(
                            Action::MoveToolbarGroupItem {
                                id: dragged.id.clone(),
                                target: "select".to_owned(),
                                action: GroupMoveAction::Join,
                                single: true,
                            },
                            window,
                            cx,
                        );
                    }
                }),
            )
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                if click_face_id == "text-select" {
                    editor.act(Action::TextSelect, window, cx);
                } else {
                    editor.act(Action::SelectToolbarToolFromBar(face_tool), window, cx);
                }
            }))
            .child(icon_el),
        gpui::SharedString::from("lift-tool-select"),
        p,
    );

    if selection_group.len() <= 1 {
        return face_btn.into_any_element();
    }

    let stack_open = state.open_group_menu == Some(ToolbarGroupMenu::Selection);
    div()
        .id("toolbar-select-stack-wrap")
        .flex_shrink_0()
        .flex()
        .when(vertical, |el| el.flex_col().items_center().gap(px(2.0)))
        .when(!vertical, |el| el.flex_row().items_center().gap(px(2.0)))
        .child(face_btn)
        .child(
            div()
                .id("toolbar-select-stack-btn")
                .w(px(if vertical {
                    m.tool_btn
                } else {
                    STACK_CHEVRON_W
                }))
                .h(px(if vertical {
                    STACK_CHEVRON_W
                } else {
                    m.tool_btn
                }))
                .flex_shrink_0()
                .rounded(px(7.0))
                .border_2()
                .border_color(p.ink)
                .bg(if stack_open {
                    p.secondary
                } else {
                    p.surface_elevated
                })
                .shadow(p.shadow_ctrl_press())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(if stack_open { p.secondary } else { p.tile_2 }))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(
                        Action::ToggleGroupMenu(ToolbarGroupMenu::Selection),
                        window,
                        cx,
                    );
                }))
                .child(icon(
                    if stack_open {
                        Icon::ChevronUp
                    } else {
                        Icon::ChevronDown
                    },
                    11.0,
                    if stack_open {
                        p.secondary_fg
                    } else {
                        p.text_primary
                    },
                )),
        )
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn favorite_item_button(
    fav_idx: usize,
    item_id: &str,
    slot: Option<&CustomToolbarSlot>,
    enabled: bool,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let m = state.ui.metrics();
    let is_text_select = item_id == "text-select";
    let tool = if is_text_select {
        Tool::Select
    } else {
        slot.and_then(CustomToolbarSlot::supported_tool)
            .or_else(|| id_to_supported_tool(item_id))
            .unwrap_or(Tool::Pen)
    };
    let is_custom = slot.is_some();
    let active = enabled && state.active_toolbar_item_id() == item_id;
    let has_popover = !is_text_select && tool.has_tool_panel();

    let ink_color = if let Some(s) = slot {
        s.primary_color()
    } else {
        match tool {
            t if t.is_shape() => Some(state.shape.color),
            Tool::Pen => Some(state.builtin_ink.pen_color),
            Tool::Highlighter => Some(state.builtin_ink.highlighter_color),
            _ => None,
        }
    };

    let base_fg = if active { p.primary_fg } else { p.text_primary };
    let icon_el = render_toolbar_item_icon(
        item_id,
        tool,
        state.ui.tool_icon_style,
        m.tool_icon,
        base_fg,
        ink_color,
        p,
    );

    let micro_badge = slot.and_then(CustomToolbarSlot::micro_badge);
    let slot_dot_color = slot.and_then(CustomToolbarSlot::primary_color);
    let item_id_owned = item_id.to_owned();
    let item_label = state.toolbar_profiles.active().item_label(item_id);
    let drag_payload = DraggedToolbarItem {
        id: item_id_owned.clone(),
        label: item_label,
        dark: p.dark,
    };

    let base = div()
        .id(("toolbar-fav-btn", fav_idx))
        .size(px(m.tool_btn))
        .flex_shrink_0()
        .rounded(px(9.0))
        .border_2()
        .border_color(if !enabled || active {
            p.ink
        } else {
            gpui::transparent_black()
        })
        .bg(if !enabled {
            p.surface_recessed
        } else if active {
            p.primary
        } else {
            gpui::transparent_black()
        })
        .relative()
        .flex()
        .items_center()
        .justify_center()
        .child(icon_el)
        .when_some(slot_dot_color, |el, col| {
            el.child(
                div()
                    .absolute()
                    .top(px(2.5))
                    .right(px(2.5))
                    .size(px(7.0))
                    .rounded_full()
                    .border_1()
                    .border_color(p.ink)
                    .bg(rgb(col)),
            )
        })
        .when_some(micro_badge, |el, badge| {
            el.child(
                div()
                    .absolute()
                    .bottom(px(1.0))
                    .left(px(1.5))
                    .px(px(2.5))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.ink)
                    .bg(if active { p.tile_1 } else { p.surface_elevated })
                    .font_family(FONT_MONO)
                    .text_size(px(8.0))
                    .font_weight(FontWeight::BOLD)
                    .line_height(px(9.5))
                    .text_color(if active { p.tile_ink } else { p.text_primary })
                    .child(badge),
            )
        })
        .when(has_popover && enabled, |el| {
            el.child(div().absolute().bottom(px(0.5)).right(px(0.5)).child(icon(
                Icon::ChevronDown,
                7.5,
                if active { p.primary_fg } else { p.text_muted },
            )))
        });

    let target_for_drop = item_id_owned.clone();
    let target_for_over = item_id_owned.clone();
    let base = base
        .on_drag(drag_payload, |drag, _offset, _window, cx| {
            cx.new(|_| DraggedToolbarItemPreview(drag.clone()))
        })
        .drag_over::<DraggedToolbarItem>(move |style, dragged, _window, _cx| {
            if dragged.id == target_for_over {
                style
            } else {
                style.border_color(p.ink).bg(p.tile_1.opacity(0.6))
            }
        })
        .on_drop(
            cx.listener(move |editor, dragged: &DraggedToolbarItem, window, cx| {
                if dragged.id != target_for_drop {
                    let action = if window.modifiers().shift {
                        GroupMoveAction::Join
                    } else {
                        GroupMoveAction::Before
                    };
                    editor.act(
                        Action::MoveToolbarGroupItem {
                            id: dragged.id.clone(),
                            target: target_for_drop.clone(),
                            action,
                            single: false,
                        },
                        window,
                        cx,
                    );
                }
            }),
        );

    if enabled {
        let click_id = item_id_owned.clone();
        let right_id = item_id_owned;
        super::widgets::lift(
            base.when(active, |el| el.shadow(p.shadow_ctrl_sm()))
                .cursor_pointer()
                .when(!active, |el| {
                    el.hover(move |s| {
                        s.bg(p.surface_elevated)
                            .border_color(p.ink)
                            .shadow(p.shadow_ctrl_sm())
                    })
                })
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    if click_id == "text-select" {
                        editor.act(Action::TextSelect, window, cx);
                    } else if is_custom {
                        editor.act(
                            Action::SelectToolbarSlotFromBar(click_id.clone()),
                            window,
                            cx,
                        );
                    } else {
                        editor.act(Action::SelectToolbarToolFromBar(tool), window, cx);
                    }
                }))
                .when(has_popover, |el| {
                    el.on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |editor, _ev, window, cx| {
                            cx.stop_propagation();
                            if is_custom {
                                editor.act(Action::OpenSlotPanel(right_id.clone()), window, cx);
                            } else {
                                editor.act(Action::OpenToolPanel(tool), window, cx);
                            }
                        }),
                    )
                }),
            ("fav-lift", fav_idx),
            p,
        )
        .into_any_element()
    } else {
        base.opacity(0.42).cursor_not_allowed().into_any_element()
    }
}

/// Renders translucent edge-snap target previews while the user drags the toolbar grip (`TBR-01`).
pub fn render_drop_zones(state: &State, p: Palette) -> Div {
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let header_h = header_top_offset(state);
    let active_target = state.toolbar_drag.and_then(|d| d.target);

    let zone = |label: &'static str, target: (ToolbarDock, bool)| {
        let hit = active_target == Some(target);
        div()
            .rounded(px(10.0))
            .border_2()
            .border_dashed()
            .border_color(if hit { p.ink } else { p.ink.opacity(0.45) })
            .bg(if hit {
                p.primary.opacity(0.86)
            } else {
                p.surface.opacity(0.65)
            })
            .flex()
            .items_center()
            .justify_center()
            .child(
                div()
                    .font_family(FONT_MONO)
                    .text_size(px(11.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(if hit { p.primary_fg } else { p.text_primary })
                    .child(label),
            )
    };

    div()
        .absolute()
        .top(px(header_h))
        .left(px(sidebar_w))
        .right_0()
        .bottom_0()
        .child(
            div()
                .absolute()
                .top(px(6.0))
                .left(px(90.0))
                .right(px(90.0))
                .h(px(30.0))
                .child(zone("Top Edge Bar", (ToolbarDock::Top, true)).size_full()),
        )
        .child(
            div()
                .absolute()
                .top(px(42.0))
                .left(px(160.0))
                .right(px(160.0))
                .h(px(28.0))
                .child(zone("Dock Top", (ToolbarDock::Top, false)).size_full()),
        )
        .child(
            div()
                .absolute()
                .bottom(px(6.0))
                .left(px(90.0))
                .right(px(90.0))
                .h(px(30.0))
                .child(zone("Bottom Edge Bar", (ToolbarDock::Bottom, true)).size_full()),
        )
        .child(
            div()
                .absolute()
                .bottom(px(42.0))
                .left(px(160.0))
                .right(px(160.0))
                .h(px(28.0))
                .child(zone("Dock Bottom", (ToolbarDock::Bottom, false)).size_full()),
        )
        .child(
            div()
                .absolute()
                .left(px(6.0))
                .top(px(86.0))
                .bottom(px(86.0))
                .w(px(38.0))
                .child(zone("L", (ToolbarDock::Left, true)).size_full()),
        )
        .child(
            div()
                .absolute()
                .left(px(48.0))
                .top(px(120.0))
                .bottom(px(120.0))
                .w(px(30.0))
                .child(zone("Dock", (ToolbarDock::Left, false)).size_full()),
        )
        .child(
            div()
                .absolute()
                .right(px(6.0))
                .top(px(86.0))
                .bottom(px(86.0))
                .w(px(38.0))
                .child(zone("R", (ToolbarDock::Right, true)).size_full()),
        )
        .child(
            div()
                .absolute()
                .right(px(48.0))
                .top(px(120.0))
                .bottom(px(120.0))
                .w(px(30.0))
                .child(zone("Dock", (ToolbarDock::Right, false)).size_full()),
        )
}

fn transparent_dismiss_shield(
    id: &'static str,
    priority: usize,
    width: f32,
    height: f32,
    action: Action,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let a1 = action.clone();
    let a2 = action.clone();
    let a3 = action;
    let shield = div()
        .id(id)
        .w(px(width.max(1.0)))
        .h(px(height.max(1.0)))
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(a1.clone(), window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(a2.clone(), window, cx);
            }),
        )
        .on_scroll(cx.listener(move |editor, _ev, window, cx| {
            cx.stop_propagation();
            editor.act(a3.clone(), window, cx);
        }));

    deferred(anchored().position(point(px(0.0), px(0.0))).child(shield))
        .with_priority(priority)
        .into_any_element()
}

/// Renders the Neo-Brutalist Toolbar Profiles Popover (`TBR-04`, `docs/toolbar-profiles.md`).
pub fn render_profiles_popover(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let m = state.ui.metrics();
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let header_h = header_top_offset(state);
    let dock = state.ui.toolbar_dock;
    let edge_bar = state.ui.edge_bar_active();
    let fav_groups = state
        .toolbar_profiles
        .active()
        .visible_supported_favorite_groups();
    let geom = horizontal_toolbar_geom(state, &fav_groups);

    let (x, y, show_top_notch, notch_x) = match dock {
        ToolbarDock::Top => {
            let bar_bottom = if edge_bar {
                header_h + m.tool_btn + 14.0
            } else {
                header_h + 16.0 + m.tool_btn + 16.0
            };
            let px_left = (geom.profiles_center_x - 52.0).clamp(
                sidebar_w + 10.0,
                (state.window_width - PROFILES_POPOVER_W - 10.0).max(sidebar_w + 10.0),
            );
            let nx = (geom.profiles_center_x - px_left).clamp(24.0, PROFILES_POPOVER_W - 24.0);
            (px_left, bar_bottom + 10.0, true, nx)
        }
        ToolbarDock::Bottom => {
            let bar_h = if edge_bar {
                m.tool_btn + 14.0
            } else {
                16.0 + m.tool_btn + 16.0
            };
            let px_left = (geom.profiles_center_x - 52.0).clamp(
                sidebar_w + 10.0,
                (state.window_width - PROFILES_POPOVER_W - 10.0).max(sidebar_w + 10.0),
            );
            let py = (state.window_height - bar_h - 332.0).max(header_h + 12.0);
            (px_left, py, false, 48.0)
        }
        ToolbarDock::Left => {
            let left = if edge_bar {
                sidebar_w + EDGE_BAR_VERTICAL_W + 12.0
            } else {
                sidebar_w + 16.0 + m.tool_btn + 16.0 + 12.0
            };
            (left, header_h + 20.0, false, 48.0)
        }
        ToolbarDock::Right => {
            let offset_r = if edge_bar {
                EDGE_BAR_VERTICAL_W + 12.0
            } else {
                16.0 + m.tool_btn + 16.0 + 12.0
            };
            let left = (state.window_width - offset_r - PROFILES_POPOVER_W).max(sidebar_w + 10.0);
            (left, header_h + 20.0, false, 48.0)
        }
        ToolbarDock::Float => {
            let px_left = geom.bar_left.clamp(
                sidebar_w + 10.0,
                (state.window_width - PROFILES_POPOVER_W - 10.0).max(sidebar_w + 10.0),
            );
            let (_, fy) = state
                .ui
                .toolbar_float_pos
                .unwrap_or((px_left, header_h + 24.0));
            let py =
                (fy + m.tool_btn + 22.0).min((state.window_height - 320.0).max(header_h + 12.0));
            (px_left, py, true, 48.0)
        }
    };

    let names = state.toolbar_profiles.profile_names();
    let active_name = state.toolbar_profiles.active_name().to_owned();
    let can_delete = state.toolbar_profiles.profile_count() > 1;
    let (preserved_tools, preserved_slots) = state
        .toolbar_profiles
        .active()
        .preserved_unsupported_counts();
    let preserved_total = preserved_tools + preserved_slots;

    let card = div()
        .id("profiles-popover-card")
        .w(px(PROFILES_POPOVER_W))
        .max_h(px(
            (state.window_height - header_h - 90.0).clamp(240.0, 460.0)
        ))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(16.0))
        .shadow(p.shadow_card())
        .p(px(12.0))
        .flex()
        .flex_col()
        .gap(px(9.0))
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
                        .gap(px(6.0))
                        .child(icon(Icon::Layers, 14.0, p.text_primary))
                        .child(
                            div()
                                .font_family(FONT_MONO)
                                .text_size(px(12.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.text_primary)
                                .child("Toolbar Profiles"),
                        ),
                )
                .child(cyan_pill_badge(
                    names.len().to_string(),
                    state.ui.number_font.family(),
                    p,
                )),
        )
        .child(
            div()
                .id("profiles-list-scroll")
                .max_h(px(148.0))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .children(names.into_iter().enumerate().map(|(ix, name)| {
                    let is_active = name == active_name;
                    let switch_name = name.clone();
                    div()
                        .id(("profile-row", ix))
                        .h(px(32.0))
                        .px(px(9.0))
                        .rounded(px(9.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(if is_active {
                            p.primary
                        } else {
                            p.surface_elevated
                        })
                        .shadow(if is_active {
                            p.shadow_ctrl_sm()
                        } else {
                            p.shadow_ctrl_press()
                        })
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .cursor_pointer()
                        .hover(move |s| {
                            s.bg(if is_active {
                                p.primary
                            } else {
                                p.surface_hover
                            })
                        })
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            editor.act(
                                Action::SwitchToolbarProfile(switch_name.clone()),
                                window,
                                cx,
                            );
                        }))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .truncate()
                                .font_family(FONT_MONO)
                                .text_size(px(11.5))
                                .font_weight(FontWeight::BOLD)
                                .text_color(if is_active {
                                    p.primary_fg
                                } else {
                                    p.text_primary
                                })
                                .child(name),
                        )
                        .when(is_active, |el| {
                            el.child(icon(Icon::Check, 13.0, p.primary_fg))
                        })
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
                    .rounded(px(11.0))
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
                            .child(profile_action_btn(
                                "profile-form-cancel",
                                Icon::X,
                                "Cancel",
                                p.surface_elevated,
                                p.text_primary,
                                p,
                                cx.listener(|editor, _ev, window, cx| {
                                    editor.act(Action::CancelProfileForm, window, cx);
                                }),
                            ))
                            .child(profile_action_btn(
                                "profile-form-save",
                                Icon::Check,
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
        .child(popover_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(profile_action_btn(
                            "profile-new-btn",
                            Icon::Plus,
                            "New Profile",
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
                        .child(profile_action_btn(
                            "profile-rename-btn",
                            Icon::PenTool,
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
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(profile_action_btn(
                            "profile-import-file-btn",
                            Icon::Upload,
                            "Import File",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ImportToolbarProfileFile, window, cx);
                            }),
                        ))
                        .child(profile_action_btn(
                            "profile-export-file-btn",
                            Icon::Download,
                            "Export File",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::ExportToolbarProfileFile, window, cx);
                            }),
                        )),
                )
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(5.0))
                        .child(profile_action_btn(
                            "profile-import-json-btn",
                            Icon::FileText,
                            "Import JSON",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::OpenImportJsonDialog, window, cx);
                            }),
                        ))
                        .child(profile_action_btn(
                            "profile-copy-json-btn",
                            Icon::Copy,
                            "Copy JSON",
                            p.surface_elevated,
                            p.text_primary,
                            p,
                            cx.listener(|editor, _ev, window, cx| {
                                editor.act(Action::CopyToolbarProfileJson, window, cx);
                            }),
                        )),
                )
                .when(can_delete, |el| {
                    el.child(profile_action_btn(
                        "profile-delete-btn",
                        Icon::Trash2,
                        "Delete Active Profile",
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
                    .text_size(px(10.0))
                    .text_color(p.text_secondary)
                    .child(format!(
                        "{preserved_total} additional profile item{} preserved for export.",
                        if preserved_total == 1 { "" } else { "s" }
                    )),
            )
        });

    let wrapped = if show_top_notch {
        div()
            .relative()
            .pt(px(6.0))
            .child(card)
            .child(popover_anchor_notch(notch_x, true, p))
    } else {
        div().child(card)
    };

    div()
        .child(transparent_dismiss_shield(
            "profiles-popover-backdrop",
            25,
            state.window_width,
            state.window_height,
            Action::CloseProfilesMenu,
            cx,
        ))
        .child(
            deferred(
                anchored()
                    .position(point(px(x), px(y - if show_top_notch { 6.0 } else { 0.0 })))
                    .snap_to_window_with_margin(px(8.0))
                    .child(with_nb_entrance(
                        wrapped,
                        ("profiles-menu-anim", state.profiles_anim_gen as usize),
                        state.ui.reduced_motion,
                        -6.0,
                    )),
            )
            .with_priority(26),
        )
}

#[allow(clippy::too_many_arguments)]
fn profile_action_btn(
    id: &'static str,
    which: Icon,
    label: &'static str,
    bg: gpui::Hsla,
    fg: gpui::Hsla,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .h(px(29.0))
        .px(px(8.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| s.shadow(p.shadow_ctrl_sm()))
        .on_click(on_click)
        .child(icon(which, 12.0, fg))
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

/// Renders the Neo-Brutalist stacked tool / selection group switcher popover (`TBR-03`).
pub fn render_group_menu_popover(
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Option<Div> {
    let menu = state.open_group_menu?;
    let profile = state.toolbar_profiles.active();
    let selection_group = profile.selection_group();
    let fav_groups = profile.visible_supported_favorite_groups();
    let (heading, members, anchor_x_opt) = match menu {
        ToolbarGroupMenu::Selection => {
            if selection_group.len() <= 1 {
                return None;
            }
            ("Selection", selection_group, None)
        }
        ToolbarGroupMenu::Favorite(fav_idx) => {
            let members = fav_groups.get(fav_idx)?.clone();
            if members.len() <= 1 {
                return None;
            }
            ("Stacked Tools", members, Some(fav_idx))
        }
    };

    let m = state.ui.metrics();
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let header_h = header_top_offset(state);
    let dock = state.ui.toolbar_dock;
    let edge_bar = state.ui.edge_bar_active();
    let geom = horizontal_toolbar_geom(state, &fav_groups);
    let anchor_x = match anchor_x_opt {
        None => geom.select_center_x,
        Some(fav_idx) => geom
            .group_centers_x
            .get(fav_idx)
            .copied()
            .unwrap_or(sidebar_w + (state.window_width - sidebar_w) * 0.5),
    };

    let (x, y, show_top_notch, notch_x) = match dock {
        ToolbarDock::Top => {
            let bar_bottom = if edge_bar {
                header_h + m.tool_btn + 14.0
            } else {
                header_h + 16.0 + m.tool_btn + 16.0
            };
            let px_left = (anchor_x - GROUP_MENU_W * 0.5).clamp(
                sidebar_w + 10.0,
                (state.window_width - GROUP_MENU_W - 10.0).max(sidebar_w + 10.0),
            );
            let nx = (anchor_x - px_left).clamp(24.0, GROUP_MENU_W - 24.0);
            (px_left, bar_bottom + 10.0, true, nx)
        }
        ToolbarDock::Bottom => {
            let bar_h = if edge_bar {
                m.tool_btn + 14.0
            } else {
                16.0 + m.tool_btn + 16.0
            };
            let px_left = (anchor_x - GROUP_MENU_W * 0.5).clamp(
                sidebar_w + 10.0,
                (state.window_width - GROUP_MENU_W - 10.0).max(sidebar_w + 10.0),
            );
            let py = (state.window_height - bar_h - 210.0).max(header_h + 12.0);
            (px_left, py, false, GROUP_MENU_W * 0.5)
        }
        ToolbarDock::Left => {
            let left = if edge_bar {
                sidebar_w + EDGE_BAR_VERTICAL_W + 12.0
            } else {
                sidebar_w + 16.0 + m.tool_btn + 16.0 + 12.0
            };
            (left, header_h + 90.0, false, 40.0)
        }
        ToolbarDock::Right => {
            let offset_r = if edge_bar {
                EDGE_BAR_VERTICAL_W + 12.0
            } else {
                16.0 + m.tool_btn + 16.0 + 12.0
            };
            let left = (state.window_width - offset_r - GROUP_MENU_W).max(sidebar_w + 10.0);
            (left, header_h + 90.0, false, 40.0)
        }
        ToolbarDock::Float => {
            let px_left = (anchor_x - GROUP_MENU_W * 0.5).clamp(
                sidebar_w + 10.0,
                (state.window_width - GROUP_MENU_W - 10.0).max(sidebar_w + 10.0),
            );
            let (_, fy) = state
                .ui
                .toolbar_float_pos
                .unwrap_or((px_left, header_h + 24.0));
            (px_left, fy + m.tool_btn + 22.0, true, GROUP_MENU_W * 0.5)
        }
    };

    let card = div()
        .id("group-menu-popover-card")
        .w(px(GROUP_MENU_W))
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(14.0))
        .shadow(p.shadow_card())
        .p(px(10.0))
        .flex()
        .flex_col()
        .gap(px(6.0))
        .occlude()
        .child(
            div()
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
                        .child(heading),
                )
                .child(cyan_pill_badge(
                    members.len().to_string(),
                    state.ui.number_font.family(),
                    p,
                )),
        )
        .children(members.iter().enumerate().map(|(ix, member_id)| {
            let is_text_select = member_id == "text-select";
            let slot = profile.slot(member_id);
            let tool = if is_text_select {
                Tool::Select
            } else {
                slot.and_then(CustomToolbarSlot::supported_tool)
                    .or_else(|| id_to_supported_tool(member_id))
                    .unwrap_or(Tool::Pen)
            };
            let member_enabled = !state.read_only || is_item_read_only_allowed(member_id);
            let is_active = member_enabled && state.active_toolbar_item_id() == member_id.as_str();
            let label = profile.item_label(member_id);
            let color = slot
                .and_then(CustomToolbarSlot::primary_color)
                .or(match tool {
                    t if t.is_shape() => Some(state.shape.color),
                    Tool::Pen => Some(state.builtin_ink.pen_color),
                    Tool::Highlighter => Some(state.builtin_ink.highlighter_color),
                    _ => None,
                });
            let fg = if is_active {
                p.primary_fg
            } else {
                p.text_primary
            };
            let pick_id = member_id.clone();
            let detach_id = member_id.clone();
            let is_custom = slot.is_some();
            let can_detach = member_id != "select";
            let is_selection_menu = menu == ToolbarGroupMenu::Selection;

            let pick_row = div()
                .id(("group-menu-member", ix))
                .flex_1()
                .min_w(px(0.0))
                .h(px(32.0))
                .px(px(8.0))
                .rounded(px(9.0))
                .border_2()
                .border_color(p.ink)
                .bg(if !member_enabled {
                    p.surface_recessed
                } else if is_active {
                    p.primary
                } else {
                    p.surface_elevated
                })
                .shadow(p.shadow_ctrl_press())
                .flex()
                .flex_row()
                .items_center()
                .gap(px(7.0))
                .when(member_enabled, |el| {
                    el.cursor_pointer()
                        .hover(move |s| {
                            s.bg(if is_active {
                                p.primary
                            } else {
                                p.surface_hover
                            })
                        })
                        .on_click(cx.listener(move |editor, _ev, window, cx| {
                            if pick_id == "text-select" {
                                editor.act(Action::TextSelect, window, cx);
                            } else if is_custom {
                                editor.act(
                                    Action::ActivateToolbarSlot(pick_id.clone()),
                                    window,
                                    cx,
                                );
                            } else {
                                editor.act(Action::Tool(tool), window, cx);
                            }
                            editor.act(Action::CloseGroupMenu, window, cx);
                        }))
                })
                .when(!member_enabled, |el| el.opacity(0.45).cursor_not_allowed())
                .child(render_toolbar_item_icon(
                    member_id,
                    tool,
                    state.ui.tool_icon_style,
                    15.0,
                    fg,
                    color,
                    p,
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .truncate()
                        .font_family(FONT_MONO)
                        .text_size(px(11.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(fg)
                        .child(label),
                )
                .when_some(color, |el, col| {
                    el.child(
                        div()
                            .size(px(8.0))
                            .flex_shrink_0()
                            .rounded_full()
                            .border_1()
                            .border_color(p.ink)
                            .bg(rgb(col)),
                    )
                });

            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .child(pick_row)
                .when(can_detach, |el| {
                    el.child(
                        div()
                            .id(("group-menu-detach", ix))
                            .size(px(30.0))
                            .flex_shrink_0()
                            .rounded(px(8.0))
                            .border_2()
                            .border_color(p.ink)
                            .bg(p.surface_elevated)
                            .shadow(p.shadow_ctrl_press())
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| {
                                s.bg(if is_selection_menu {
                                    p.tile_5
                                } else {
                                    p.tile_4
                                })
                            })
                            .on_click(cx.listener(move |editor, _ev, window, cx| {
                                editor.act(
                                    Action::DetachToolbarMember(detach_id.clone()),
                                    window,
                                    cx,
                                );
                            }))
                            .child(icon(
                                if is_selection_menu {
                                    Icon::Plus
                                } else {
                                    Icon::X
                                },
                                12.0,
                                p.text_primary,
                            )),
                    )
                })
        }));

    let wrapped = if show_top_notch {
        div()
            .relative()
            .pt(px(6.0))
            .child(card)
            .child(popover_anchor_notch(notch_x, true, p))
    } else {
        div().child(card)
    };

    Some(
        div()
            .child(transparent_dismiss_shield(
                "group-menu-backdrop",
                27,
                state.window_width,
                state.window_height,
                Action::CloseGroupMenu,
                cx,
            ))
            .child(
                deferred(
                    anchored()
                        .position(point(px(x), px(y - if show_top_notch { 6.0 } else { 0.0 })))
                        .snap_to_window_with_margin(px(8.0))
                        .child(with_nb_entrance(
                            wrapped,
                            ("group-menu-anim", state.group_menu_anim_gen as usize),
                            state.ui.reduced_motion,
                            -6.0,
                        )),
                )
                .with_priority(28),
            ),
    )
}

fn toolbar_divider(vertical: bool, p: Palette) -> Div {
    if vertical {
        div()
            .h(px(2.0))
            .w(px(22.0))
            .my(px(2.0))
            .bg(p.ink)
            .opacity(0.32)
    } else {
        div()
            .w(px(2.0))
            .h(px(22.0))
            .mx(px(2.0))
            .bg(p.ink)
            .opacity(0.32)
    }
}

/// Draws the crisp Neo-Brutalist `12×6` triangular anchor notch (`.gn-popover-arrow`)
/// crossing the popover border so the card visibly points at its trigger button.
fn popover_anchor_notch(notch_x: f32, pointing_up: bool, p: Palette) -> impl IntoElement {
    let base_div = div()
        .absolute()
        .left(px((notch_x - 8.0).max(16.0)))
        .w(px(16.0))
        .h(px(9.0));

    let positioned = if pointing_up {
        base_div.top(px(0.0))
    } else {
        base_div.bottom(px(0.0))
    };

    positioned.child(
        canvas(
            |_bounds, _window, _cx| (),
            move |bounds: Bounds<Pixels>, (), window, _cx| {
                let ox = f32::from(bounds.origin.x);
                let oy = f32::from(bounds.origin.y);
                let w = f32::from(bounds.size.width);
                let h = f32::from(bounds.size.height);
                let mid_x = ox + w * 0.5;

                // Fill interior seamlessly over card border
                let mut fill_b = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
                    fill_rule: FillRule::NonZero,
                }));
                let mut stroke_b =
                    PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                        line_width: 2.0,
                        line_cap: LineCap::Square,
                        line_join: LineJoin::Miter,
                        miter_limit: 4.0,
                    }));

                if pointing_up {
                    let tip_y = oy + 1.0;
                    let base_y = oy + h;
                    fill_b.move_to(point(px(mid_x - 6.5), px(base_y)));
                    fill_b.line_to(point(px(mid_x), px(tip_y)));
                    fill_b.line_to(point(px(mid_x + 6.5), px(base_y)));
                    fill_b.close();

                    stroke_b.move_to(point(px(mid_x - 6.0), px(oy + 7.0)));
                    stroke_b.line_to(point(px(mid_x), px(tip_y)));
                    stroke_b.line_to(point(px(mid_x + 6.0), px(oy + 7.0)));
                } else {
                    let tip_y = oy + h - 1.0;
                    let base_y = oy;
                    fill_b.move_to(point(px(mid_x - 6.5), px(base_y)));
                    fill_b.line_to(point(px(mid_x), px(tip_y)));
                    fill_b.line_to(point(px(mid_x + 6.5), px(base_y)));
                    fill_b.close();

                    stroke_b.move_to(point(px(mid_x - 6.0), px(oy + 2.0)));
                    stroke_b.line_to(point(px(mid_x), px(tip_y)));
                    stroke_b.line_to(point(px(mid_x + 6.0), px(oy + 2.0)));
                }

                if let Ok(path) = fill_b.build() {
                    window.paint_path(path, p.surface);
                }
                if let Ok(path) = stroke_b.build() {
                    window.paint_path(path, p.ink);
                }
            },
        )
        .size_full(),
    )
}

/// Estimated total body heights before first GPUI layout pass so clipped popovers show
/// scroll cues immediately on first frame.
const PEN_POPOVER_EST_HEIGHT: f32 = 885.0;
const HL_POPOVER_EST_HEIGHT: f32 = 775.0;
const ERASER_POPOVER_EST_HEIGHT: f32 = 415.0;
const SHAPE_SEGMENT_POPOVER_EST_HEIGHT: f32 = 520.0;
const SHAPE_ELLIPSE_POPOVER_EST_HEIGHT: f32 = 830.0;
const SHAPE_RECT_POPOVER_EST_HEIGHT: f32 = 920.0;
const SHAPE_POLYGON_POPOVER_EST_HEIGHT: f32 = 1035.0;

fn shape_popover_est_height(tool: Tool) -> f32 {
    match tool {
        Tool::Line | Tool::Arrow => SHAPE_SEGMENT_POPOVER_EST_HEIGHT,
        Tool::Ellipse => SHAPE_ELLIPSE_POPOVER_EST_HEIGHT,
        Tool::Rectangle | Tool::FreeformShape => SHAPE_RECT_POPOVER_EST_HEIGHT,
        Tool::Polygon => SHAPE_POLYGON_POPOVER_EST_HEIGHT,
        _ => SHAPE_RECT_POPOVER_EST_HEIGHT,
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ScrollbarThumbMetrics {
    top: f32,
    height: f32,
    remaining_below: f32,
    scrolled_above: f32,
}

fn compute_scrollbar_thumb(
    track_h: f32,
    viewport_h: f32,
    max_scroll: f32,
    offset_y: f32,
) -> Option<ScrollbarThumbMetrics> {
    if !track_h.is_finite()
        || !viewport_h.is_finite()
        || !max_scroll.is_finite()
        || track_h <= 8.0
        || viewport_h <= 1.0
        || max_scroll <= 1.0
    {
        return None;
    }
    let scrolled_above = (-offset_y).clamp(0.0, max_scroll);
    let remaining_below = (max_scroll - scrolled_above).max(0.0);
    let total_h = viewport_h + max_scroll;
    let thumb_h = ((viewport_h / total_h) * track_h).clamp(28.0_f32.min(track_h), track_h);
    let travel = (track_h - thumb_h).max(0.0);
    let progress = (scrolled_above / max_scroll).clamp(0.0, 1.0);
    Some(ScrollbarThumbMetrics {
        top: travel * progress,
        height: thumb_h,
        remaining_below,
        scrolled_above,
    })
}

fn popover_needs_scroll_cue(
    panel_scroll: &ScrollHandle,
    max_card_h: f32,
    estimated_total_h: f32,
) -> bool {
    let measured_max = f32::from(panel_scroll.max_offset().y);
    if measured_max > 1.0 {
        return true;
    }
    let measured_viewport = f32::from(panel_scroll.bounds().size.height);
    if measured_viewport <= 1.0 {
        estimated_total_h > max_card_h + 1.0
    } else {
        false
    }
}

fn active_popover_title(state: &State, default_name: &str, fallback_key: &str) -> String {
    let profile = state.toolbar_profiles.active();
    if let Some(slot_id) = state.active_slot_id.as_deref()
        && let Some(slot) = profile.slot(slot_id)
    {
        return slot.display_name(&profile.custom_slots);
    }
    format!("{default_name} ({fallback_key})")
}

/// Renders the Neo-Brutalist 320px popover anchored cleanly to the active toolbar button
/// with crisp vector anchor notch, matching `G03`/`G04` (~526px above the fold) at `1366×850`
/// and scrolling safely at `800×600`.
pub fn render_tool_popover(
    state: &State,
    guides: GuidesSettings,
    shape_geometry: ShapeGeometryPrefs,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let m = state.ui.metrics();
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let header_h = header_top_offset(state);
    let dock = state.ui.toolbar_dock;
    let edge_bar = state.ui.edge_bar_active();
    let fav_groups = state
        .toolbar_profiles
        .active()
        .visible_supported_favorite_groups();
    let geom = horizontal_toolbar_geom(state, &fav_groups);

    let bottom_clearance = if state.window_width < 1020.0 {
        196.0
    } else {
        164.0
    };
    let max_card_h = (state.window_height - bottom_clearance).clamp(200.0, 526.0);

    let active_x = geom
        .active_center_x
        .unwrap_or(sidebar_w + (state.window_width - sidebar_w) * 0.5);

    let popover_anchor = match dock {
        ToolbarDock::Top => {
            let bar_bottom = if edge_bar {
                header_h + m.tool_btn + 14.0
            } else {
                header_h + 16.0 + m.tool_btn + 16.0
            };
            let card_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            ColorPickerAnchor {
                left: card_left,
                top: bar_bottom + 12.0,
                width: POPOVER_W,
                height: max_card_h.min(340.0),
            }
        }
        ToolbarDock::Bottom => {
            let bar_h = if edge_bar {
                m.tool_btn + 14.0
            } else {
                16.0 + m.tool_btn + 16.0
            };
            let card_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            let card_h = max_card_h.min(340.0);
            ColorPickerAnchor {
                left: card_left,
                top: (state.window_height - bar_h - 12.0 - card_h).max(header_h + 12.0),
                width: POPOVER_W,
                height: card_h,
            }
        }
        ToolbarDock::Left => {
            let offset_l = if edge_bar {
                sidebar_w + EDGE_BAR_VERTICAL_W + 12.0
            } else {
                sidebar_w + 16.0 + m.tool_btn + 16.0 + 12.0
            };
            ColorPickerAnchor {
                left: offset_l,
                top: header_h + 16.0,
                width: POPOVER_W,
                height: max_card_h.min(340.0),
            }
        }
        ToolbarDock::Right => {
            let offset_r = if edge_bar {
                EDGE_BAR_VERTICAL_W + 12.0
            } else {
                16.0 + m.tool_btn + 16.0 + 12.0
            };
            ColorPickerAnchor {
                left: (state.window_width - offset_r - POPOVER_W).max(sidebar_w + 12.0),
                top: header_h + 16.0,
                width: POPOVER_W,
                height: max_card_h.min(340.0),
            }
        }
        ToolbarDock::Float => {
            let vw = (state.window_width - sidebar_w).max(1.0);
            let vh = (state.window_height - header_h).max(1.0);
            let (raw_x, raw_y) = state.ui.toolbar_float_pos.unwrap_or((
                sidebar_w + (vw - geom.bar_width).max(16.0) * 0.5,
                header_h + 24.0,
            ));
            let (_, fy) = clamp_toolbar_float_pos(
                raw_x,
                raw_y,
                geom.bar_width,
                m.tool_btn + 16.0,
                sidebar_w,
                header_h,
                vw,
                vh,
            );
            let px_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            let py_top = (fy + m.tool_btn + 20.0)
                .min((state.window_height - max_card_h - 16.0).max(header_h + 12.0));
            ColorPickerAnchor {
                left: px_left,
                top: py_top,
                width: POPOVER_W,
                height: max_card_h.min(340.0),
            }
        }
    };

    let card = match state.tool {
        Tool::Highlighter => {
            render_highlighter_popover_card(state, max_card_h, popover_anchor, p, cx)
        }
        Tool::Eraser => render_eraser_popover_card(state, max_card_h, p, cx),
        t if t.is_shape() => render_shape_panel(
            state,
            guides,
            shape_geometry,
            max_card_h,
            popover_anchor,
            p,
            cx,
        ),
        _ => render_pen_popover_card(state, max_card_h, popover_anchor, p, cx),
    };

    let anim_id = ("tool-panel-anim", state.panel_anim_gen as usize);

    match dock {
        ToolbarDock::Top => {
            let bar_bottom = if edge_bar {
                header_h + m.tool_btn + 14.0
            } else {
                header_h + 16.0 + m.tool_btn + 16.0
            };
            let card_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            let notch_x = (active_x - card_left).clamp(26.0, POPOVER_W - 26.0);
            let wrapped = div()
                .relative()
                .pt(px(6.0))
                .child(card)
                .child(popover_anchor_notch(notch_x, true, p));
            div()
                .absolute()
                .top(px(bar_bottom + 6.0))
                .left(px(card_left))
                .child(with_nb_entrance(
                    wrapped,
                    anim_id,
                    state.ui.reduced_motion,
                    -6.0,
                ))
        }
        ToolbarDock::Bottom => {
            let bar_h = if edge_bar {
                m.tool_btn + 14.0
            } else {
                16.0 + m.tool_btn + 16.0
            };
            let card_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            let notch_x = (active_x - card_left).clamp(26.0, POPOVER_W - 26.0);
            let wrapped = div()
                .relative()
                .pb(px(6.0))
                .child(card)
                .child(popover_anchor_notch(notch_x, false, p));
            div()
                .absolute()
                .bottom(px(bar_h + 6.0))
                .left(px(card_left))
                .child(with_nb_entrance(
                    wrapped,
                    anim_id,
                    state.ui.reduced_motion,
                    6.0,
                ))
        }
        ToolbarDock::Left => {
            let offset_l = if edge_bar {
                sidebar_w + EDGE_BAR_VERTICAL_W + 12.0
            } else {
                sidebar_w + 16.0 + m.tool_btn + 16.0 + 12.0
            };
            div()
                .absolute()
                .top(px(header_h + 16.0))
                .left(px(offset_l))
                .child(with_nb_entrance(
                    card,
                    anim_id,
                    state.ui.reduced_motion,
                    -5.0,
                ))
        }
        ToolbarDock::Right => {
            let offset_r = if edge_bar {
                EDGE_BAR_VERTICAL_W + 12.0
            } else {
                16.0 + m.tool_btn + 16.0 + 12.0
            };
            div()
                .absolute()
                .top(px(header_h + 16.0))
                .right(px(offset_r))
                .child(with_nb_entrance(
                    card,
                    anim_id,
                    state.ui.reduced_motion,
                    -5.0,
                ))
        }
        ToolbarDock::Float => {
            let vw = (state.window_width - sidebar_w).max(1.0);
            let vh = (state.window_height - header_h).max(1.0);
            let (raw_x, raw_y) = state.ui.toolbar_float_pos.unwrap_or((
                sidebar_w + (vw - geom.bar_width).max(16.0) * 0.5,
                header_h + 24.0,
            ));
            let (fx, fy) = clamp_toolbar_float_pos(
                raw_x,
                raw_y,
                geom.bar_width,
                m.tool_btn + 16.0,
                sidebar_w,
                header_h,
                vw,
                vh,
            );
            let px_left = (active_x - POPOVER_W * 0.5).clamp(
                sidebar_w + 12.0,
                (state.window_width - POPOVER_W - 12.0).max(sidebar_w + 12.0),
            );
            let py_top = (fy + m.tool_btn + 20.0)
                .min((state.window_height - max_card_h - 16.0).max(header_h + 12.0));
            let notch_x = (active_x - px_left).clamp(26.0, POPOVER_W - 26.0);
            let _ = fx;
            let wrapped = div()
                .relative()
                .pt(px(6.0))
                .child(card)
                .child(popover_anchor_notch(notch_x, true, p));
            div()
                .absolute()
                .left(px(px_left))
                .top(px(py_top))
                .child(with_nb_entrance(
                    wrapped,
                    anim_id,
                    state.ui.reduced_motion,
                    -6.0,
                ))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn popover_card(
    id: &'static str,
    title: String,
    badge: String,
    max_h: f32,
    estimated_total_h: f32,
    body: Div,
    state: &State,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let panel_scroll = state.panel_scroll.clone();
    let show_scroll_ui = popover_needs_scroll_cue(&panel_scroll, max_h, estimated_total_h);
    let max_scroll_now = f32::from(panel_scroll.max_offset().y).max(0.0);
    let cur_scroll_y = f32::from(panel_scroll.offset().y);
    let scrolled_above = (-cur_scroll_y).clamp(0.0, max_scroll_now);
    let at_bottom = max_scroll_now > 1.0 && (max_scroll_now - scrolled_above) <= 6.0;
    let num_font = state.ui.number_font.family();
    let active_slot_id = state.active_slot_id.clone();

    let canvas_scroll = panel_scroll.clone();
    let scrollbar_canvas = canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let max_y = f32::from(canvas_scroll.max_offset().y);
            let vp_h = f32::from(canvas_scroll.bounds().size.height);
            let off_y = f32::from(canvas_scroll.offset().y);
            let track_h = (f32::from(bounds.size.height) - 12.0).max(0.0);
            let Some(metrics) = compute_scrollbar_thumb(track_h, vp_h, max_y, off_y) else {
                return;
            };

            if metrics.scrolled_above > 2.0 {
                let top_fade = Bounds::new(bounds.origin, size(bounds.size.width, px(8.0)));
                window.paint_quad(fill(top_fade, p.ink.opacity(0.10)));
            }
            if metrics.remaining_below > 2.0 {
                let bot_fade = Bounds::new(
                    point(bounds.origin.x, bounds.bottom() - px(10.0)),
                    size(bounds.size.width, px(10.0)),
                );
                window.paint_quad(fill(bot_fade, p.ink.opacity(0.12)));
            }

            let rail_w = 8.0;
            let rail_x = f32::from(bounds.right()) - rail_w - 5.0;
            let rail_y = f32::from(bounds.top()) + 6.0;
            let rail_bounds =
                Bounds::new(point(px(rail_x), px(rail_y)), size(px(rail_w), px(track_h)));
            let mut rail_quad = fill(rail_bounds, p.surface_recessed);
            rail_quad.border_widths = gpui::Edges::all(px(1.5));
            rail_quad.border_color = p.ink;
            rail_quad.corner_radii = Corners::all(px(4.0));
            window.paint_quad(rail_quad);

            let thumb_bounds = Bounds::new(
                point(px(rail_x), px(rail_y + metrics.top)),
                size(px(rail_w), px(metrics.height)),
            );
            let mut thumb_quad = fill(thumb_bounds, p.primary);
            thumb_quad.border_widths = gpui::Edges::all(px(1.5));
            thumb_quad.border_color = p.ink;
            thumb_quad.corner_radii = Corners::all(px(4.0));
            window.paint_quad(thumb_quad);
        },
    )
    .absolute()
    .inset_0()
    .size_full();

    let rail_click_scroll = panel_scroll.clone();
    let rail_hit_area = div()
        .id((id, 9001usize))
        .absolute()
        .top(px(6.0))
        .bottom(px(6.0))
        .right(px(2.0))
        .w(px(15.0))
        .cursor_pointer()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |_editor, ev: &MouseDownEvent, _window, cx| {
                cx.stop_propagation();
                let max_y = f32::from(rail_click_scroll.max_offset().y);
                let vp_bounds = rail_click_scroll.bounds();
                let vp_h = f32::from(vp_bounds.size.height);
                if max_y <= 1.0 || vp_h <= 12.0 {
                    return;
                }
                let track_top = f32::from(vp_bounds.top()) + 6.0;
                let track_h = (vp_h - 12.0).max(1.0);
                let frac = ((f32::from(ev.position.y) - track_top) / track_h).clamp(0.0, 1.0);
                rail_click_scroll.set_offset(point(px(0.0), px(-frac * max_y)));
                cx.notify();
            }),
        );

    let scroll_body = div()
        .id(id)
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .track_scroll(&panel_scroll)
        .pl(px(14.0))
        .pr(px(if show_scroll_ui { 20.0 } else { 14.0 }))
        .py(px(10.0))
        .child(body.w_full().flex().flex_col().gap(px(10.0)));

    let mut body_stage = div()
        .relative()
        .flex_1()
        .min_h_0()
        .flex()
        .flex_col()
        .child(scroll_body)
        .child(scrollbar_canvas);

    if show_scroll_ui {
        body_stage = body_stage.child(rail_hit_area);
    }

    let mut card = div()
        .w(px(POPOVER_W))
        .max_h(px(max_h))
        .overflow_hidden()
        .bg(p.surface)
        .border_2()
        .border_color(p.ink)
        .rounded(px(16.0))
        .shadow(p.shadow_card())
        .flex()
        .flex_col()
        .occlude()
        .child(
            div()
                .flex_shrink_0()
                .px(px(14.0))
                .pt(px(11.0))
                .pb(px(6.0))
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(popover_header(title, badge, num_font, p))
                .when_some(active_slot_id, |el, slot_id| {
                    let edit_id = slot_id.clone();
                    let hide_id = slot_id;
                    el.child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(1.5))
                                    .rounded(px(6.0))
                                    .border_1()
                                    .border_color(p.ink)
                                    .bg(p.tile_3)
                                    .font_family(FONT_MONO)
                                    .text_size(px(9.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.tile_ink)
                                    .child("Custom Preset"),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_row()
                                    .gap(px(5.0))
                                    .child(
                                        div()
                                            .id("popover-edit-slot-btn")
                                            .h(px(22.0))
                                            .px(px(7.0))
                                            .rounded(px(6.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.surface_elevated)
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(move |s| s.bg(p.tile_1))
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::OpenEditSlotEditor(edit_id.clone()),
                                                        window,
                                                        cx,
                                                    );
                                                },
                                            ))
                                            .child(
                                                div()
                                                    .font_family(FONT_MONO)
                                                    .text_size(px(9.5))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.text_primary)
                                                    .child("Edit"),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id("popover-hide-slot-btn")
                                            .h(px(22.0))
                                            .px(px(7.0))
                                            .rounded(px(6.0))
                                            .border_1()
                                            .border_color(p.ink)
                                            .bg(p.surface_elevated)
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(move |s| s.bg(p.tile_4))
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::HideToolbarItem(hide_id.clone()),
                                                        window,
                                                        cx,
                                                    );
                                                },
                                            ))
                                            .child(
                                                div()
                                                    .font_family(FONT_MONO)
                                                    .text_size(px(9.5))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.text_primary)
                                                    .child("Hide"),
                                            ),
                                    ),
                            ),
                    )
                }),
        )
        .child(body_stage);

    if show_scroll_ui {
        let footer_scroll = panel_scroll.clone();
        let footer_label = if at_bottom {
            "Back to top"
        } else {
            "More options · Scroll"
        };
        let footer_icon = if at_bottom {
            Icon::ChevronUp
        } else {
            Icon::ChevronDown
        };
        card = card.child(
            div()
                .id((id, 9002usize))
                .flex_shrink_0()
                .h(px(28.0))
                .px(px(12.0))
                .rounded_b(px(14.0))
                .border_t_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .flex()
                .flex_row()
                .items_center()
                .justify_center()
                .gap(px(5.0))
                .cursor_pointer()
                .hover(move |s| s.bg(p.secondary))
                .on_click(cx.listener(move |_editor, _ev, _window, cx| {
                    let max_y = f32::from(footer_scroll.max_offset().y);
                    if max_y <= 1.0 {
                        return;
                    }
                    let cur_y = f32::from(footer_scroll.offset().y);
                    let remaining = (max_y + cur_y).max(0.0);
                    if remaining <= 6.0 {
                        footer_scroll.set_offset(point(px(0.0), px(0.0)));
                    } else {
                        let vp_h = f32::from(footer_scroll.bounds().size.height).max(160.0);
                        let step = (vp_h * 0.72).max(160.0);
                        let next_y = (cur_y - step).max(-max_y);
                        footer_scroll.set_offset(point(px(0.0), px(next_y)));
                    }
                    cx.notify();
                }))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.text_primary)
                        .child(footer_label),
                )
                .child(icon(footer_icon, 13.0, p.text_primary)),
        );
    }

    card
}

fn render_shape_panel(
    state: &State,
    guides: GuidesSettings,
    shape_geometry: ShapeGeometryPrefs,
    max_h: f32,
    popover_anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let tool = state.tool;
    let style = state.shape.sanitized_for_tool(tool);
    let num_font = state.ui.number_font.family();
    let dark_paper = state.tint.is_dark();
    let reduced = state.ui.reduced_motion;
    let has_closed = tool.shape_has_closed_area();
    let has_corners = tool.shape_supports_corner_radius();
    let width_label = format!("{}px", format_width(style.width));
    let stroke_op_pct = (style.opacity * 100.0).round() as u32;
    let fill_op_pct = (style.paint.fill_opacity * 100.0).round() as u32;
    let corner_rad = style.paint.corner_radius.round() as u32;
    let outline_on = !has_closed || style.effective_outline();
    let header_badge = if has_closed && style.paint.highlight_mode {
        format!("HL · {fill_op_pct}%")
    } else if has_closed && !outline_on {
        format!("Fill · {fill_op_pct}%")
    } else if stroke_op_pct < 100 {
        format!("{width_label} · {stroke_op_pct}%")
    } else {
        width_label.clone()
    };

    let preview_bg = if has_closed && style.paint.highlight_mode && dark_paper {
        rgb(0x18191e).into()
    } else if !p.dark
        && ((outline_on
            && (style.color & 0x00FF_FFFF) == 0xffffff
            && style.paint.fill_color.is_none()
            && !(has_closed && style.paint.highlight_mode))
            || (!outline_on && style.paint.fill_color == Some(0xffffff)))
    {
        p.surface_recessed
    } else {
        p.surface_elevated
    };

    let mut body = div().child(
        div()
            .h(px(64.0))
            .w_full()
            .flex_shrink_0()
            .rounded(px(11.0))
            .border_2()
            .border_color(p.ink)
            .bg(preview_bg)
            .overflow_hidden()
            .relative()
            .child(dot_grid_layer(p.dot, 14.0, 1.1))
            .child(render_live_shape_preview(
                tool,
                style,
                shape_geometry,
                dark_paper,
            )),
    );

    if tool == Tool::Rectangle {
        body = body
            .child(
                div()
                    .p(px(3.0))
                    .rounded(px(11.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_recessed)
                    .flex()
                    .flex_row()
                    .gap(px(5.0))
                    .child(mode_pill_btn(
                        ("shape-rect-mode", 0),
                        "Rectangle",
                        !shape_geometry.rectangle_square_mode,
                        p,
                        cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::SetRectangleSquareMode(false), window, cx);
                        }),
                    ))
                    .child(mode_pill_btn(
                        ("shape-rect-mode", 1),
                        "Square",
                        shape_geometry.rectangle_square_mode,
                        p,
                        cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::SetRectangleSquareMode(true), window, cx);
                        }),
                    )),
            )
            .child(subtle_section_divider(p));
    } else if tool == Tool::Ellipse {
        body = body
            .child(
                div()
                    .p(px(3.0))
                    .rounded(px(11.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_recessed)
                    .flex()
                    .flex_row()
                    .gap(px(5.0))
                    .child(mode_pill_btn(
                        ("shape-ellipse-mode", 0),
                        "Ellipse",
                        !shape_geometry.ellipse_circle_mode,
                        p,
                        cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::SetEllipseCircleMode(false), window, cx);
                        }),
                    ))
                    .child(mode_pill_btn(
                        ("shape-ellipse-mode", 1),
                        "Circle",
                        shape_geometry.ellipse_circle_mode,
                        p,
                        cx.listener(|editor, _ev, window, cx| {
                            editor.act(Action::SetEllipseCircleMode(true), window, cx);
                        }),
                    )),
            )
            .child(subtle_section_divider(p));
    }

    body = body
        .child(
            div()
                .p(px(3.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .gap(px(5.0))
                .children(
                    ShapeStrokeStyle::ALL
                        .into_iter()
                        .enumerate()
                        .map(|(ix, st)| {
                            shape_stroke_style_tile(
                                ("shape-stroke-style", ix),
                                st,
                                style.paint.stroke_style == st,
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(Action::ShapeStrokeStyle(st), window, cx);
                                }),
                            )
                        }),
                ),
        )
        .child(subtle_section_divider(p))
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
                        .gap(px(4.0))
                        .child(section_label("Stroke Width", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(SHAPE_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("shape-width-preset", ix),
                                            (style.width - preset).abs() < 0.35,
                                            (preset * 1.1).clamp(3.0, 12.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::ShapeWidth(preset), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label, num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "shape-width",
                    style.width,
                    0.5,
                    40.0,
                    0.5,
                    Action::ShapeWidth,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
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
                        .gap(px(4.0))
                        .child(section_label("Stroke Opacity", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(3.5))
                                .children(SHAPE_OPACITY_PRESETS.into_iter().enumerate().map(
                                    |(ix, op)| {
                                        let active = (style.opacity - op).abs() < 0.03;
                                        let pct = (op * 100.0).round() as u32;
                                        compact_preset_pill(
                                            ("shape-op-preset", ix),
                                            format!("{pct}%"),
                                            active,
                                            num_font,
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::ShapeOpacity(op), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(cyan_pill_badge(format!("{stroke_op_pct}%"), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "shape-opacity-slider",
                    style.opacity,
                    0.05,
                    1.0,
                    0.05,
                    Action::ShapeOpacity,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(section_label("Stroke Color", p))
                        .child(render_color_hex_trigger(
                            "shape-color-hex-btn",
                            style.color,
                            ColorPickerTarget::Shape,
                            popover_anchor,
                            p,
                            cx,
                        )),
                )
                .child(render_palette_swatch_strip(
                    "shape-color",
                    &SHAPE_COLOR_SWATCHES,
                    &state.custom_palette,
                    style.color,
                    Action::ShapeColor,
                    ColorPickerTarget::Shape,
                    popover_anchor,
                    p,
                    cx,
                )),
        );

    if has_corners {
        body = body.child(subtle_section_divider(p)).child(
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
                        .gap(px(4.0))
                        .child(section_label("Corner Radius", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(3.5))
                                .children(SHAPE_CORNER_RADIUS_PRESETS.into_iter().enumerate().map(
                                    |(ix, rad)| {
                                        let active = (style.paint.corner_radius - rad).abs() < 0.5;
                                        compact_preset_pill(
                                            ("shape-rad-preset", ix),
                                            format!("{}", rad as u32),
                                            active,
                                            num_font,
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::ShapeCornerRadius(rad),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(format!("{corner_rad}px"), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "shape-corner-radius-slider",
                    style.paint.corner_radius,
                    0.0,
                    SHAPE_MAX_CORNER_RADIUS,
                    1.0,
                    Action::ShapeCornerRadius,
                    p,
                    cx,
                )),
        );
    }

    if tool == Tool::Polygon {
        body = body.child(subtle_section_divider(p)).child(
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
                        .gap(px(4.0))
                        .child(section_label("Sides", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(3.5))
                                .children(SHAPE_POLYGON_SIDES_PRESETS.into_iter().enumerate().map(
                                    |(ix, n)| {
                                        compact_preset_pill(
                                            ("shape-sides-preset", ix),
                                            n.to_string(),
                                            style.sides == n,
                                            num_font,
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::PolygonSides(f32::from(n)),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(style.sides.to_string(), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "polygon-sides",
                    f32::from(style.sides),
                    3.0,
                    12.0,
                    1.0,
                    Action::PolygonSides,
                    p,
                    cx,
                )),
        );
    }

    if has_closed {
        let fill_trigger = match style.paint.fill_color {
            Some(fill_rgb) => render_color_hex_trigger(
                "shape-fill-hex-btn",
                fill_rgb,
                ColorPickerTarget::ShapeFill,
                popover_anchor,
                p,
                cx,
            )
            .into_any_element(),
            None => render_transparent_fill_trigger(popover_anchor, p, cx).into_any_element(),
        };

        body = body
            .child(subtle_section_divider(p))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(7.0))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .child(section_label("Fill Color", p))
                            .child(fill_trigger),
                    )
                    .child(render_shape_fill_swatch_strip(
                        &state.custom_palette,
                        style.paint.fill_color,
                        popover_anchor,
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
                            .gap(px(4.0))
                            .child(section_label("Fill Opacity", p))
                            .child(
                                div()
                                    .flex()
                                    .flex_row()
                                    .items_center()
                                    .gap(px(3.5))
                                    .children(SHAPE_OPACITY_PRESETS.into_iter().enumerate().map(
                                        |(ix, op)| {
                                            let active =
                                                (style.paint.fill_opacity - op).abs() < 0.03;
                                            let pct = (op * 100.0).round() as u32;
                                            compact_preset_pill(
                                                ("shape-fill-op-preset", ix),
                                                format!("{pct}%"),
                                                active,
                                                num_font,
                                                p,
                                                cx.listener(move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::ShapeFillOpacity(op),
                                                        window,
                                                        cx,
                                                    );
                                                }),
                                            )
                                        },
                                    ))
                                    .child(cyan_pill_badge(format!("{fill_op_pct}%"), num_font, p)),
                            ),
                    )
                    .child(neo_slider(
                        "shape-fill-opacity-slider",
                        style.paint.fill_opacity,
                        0.0,
                        1.0,
                        0.05,
                        Action::ShapeFillOpacity,
                        p,
                        cx,
                    )),
            )
            .child(subtle_section_divider(p))
            .child(switch_row(
                "shape-toggle-outline",
                "Outline",
                outline_on,
                reduced,
                p,
                cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleShapeOutline, window, cx);
                }),
            ))
            .child(switch_row(
                "shape-toggle-highlight-mode",
                "Highlight Mode",
                style.paint.highlight_mode,
                reduced,
                p,
                cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleShapeHighlightMode, window, cx);
                }),
            ));
    }

    if ShapeGeometryPrefs::is_segment_tool(tool) {
        let snap_15_on = shape_geometry.effective_snap_angle_15(tool, guides);
        let connect_on = shape_geometry.effective_connect_lines(tool, guides);
        if !has_closed {
            body = body.child(subtle_section_divider(p));
        }
        body = body
            .child(switch_row(
                "shape-toggle-snap-angle-15",
                "Snap to 15° Angles",
                snap_15_on,
                reduced,
                p,
                cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleShapeSnapAngle15, window, cx);
                }),
            ))
            .child(switch_row(
                "shape-toggle-connect-lines",
                "Connect Endpoints",
                connect_on,
                reduced,
                p,
                cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleShapeConnectLines, window, cx);
                }),
            ));
    }

    popover_card(
        "shape-panel",
        crate::app::tool_short_label(tool).into(),
        header_badge,
        max_h,
        shape_popover_est_height(tool),
        body,
        state,
        p,
        cx,
    )
}

fn shape_stroke_style_tile(
    id: (&'static str, usize),
    stroke_style: ShapeStrokeStyle,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let fg = if active { p.primary_fg } else { p.text_primary };
    let line_preview = canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 8.0 || h < 4.0 {
                return;
            }
            let y = f32::from(bounds.origin.y) + h * 0.5;
            let x0 = f32::from(bounds.origin.x) + 2.0;
            let x1 = f32::from(bounds.origin.x) + w - 2.0;
            let mut pb = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 2.4,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            pb = match stroke_style {
                ShapeStrokeStyle::Solid => pb,
                ShapeStrokeStyle::Dashed => pb.dash_array(&[px(5.5), px(4.0)]),
                ShapeStrokeStyle::Dotted => pb.dash_array(&[px(0.1), px(5.0)]),
            };
            pb.move_to(point(px(x0), px(y)));
            pb.line_to(point(px(x1), px(y)));
            if let Ok(path) = pb.build() {
                window.paint_path(path, fg);
            }
        },
    )
    .w(px(30.0))
    .h(px(12.0));

    let inner = div()
        .size_full()
        .rounded(px(7.0))
        .when(active, |el| el.border(px(1.5)).border_color(p.surface))
        .px(px(3.0))
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(4.0))
        .child(line_preview)
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(stroke_style.label()),
        );

    div()
        .id(id)
        .flex_1()
        .min_w(px(0.0))
        .h(px(48.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(if active {
            p.primary
        } else {
            p.surface_elevated
        })
        .shadow(if active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if active { p.primary } else { p.surface_hover })
                .shadow(p.shadow_ctrl_sm())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(on_click)
        .child(inner)
}

fn compact_preset_pill(
    id: (&'static str, usize),
    label: String,
    active: bool,
    num_font: &'static str,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(21.0))
        .px(px(5.5))
        .rounded(px(6.5))
        .border_2()
        .border_color(p.ink)
        .bg(if active {
            p.primary
        } else {
            p.surface_elevated
        })
        .text_color(if active { p.primary_fg } else { p.text_primary })
        .font_family(num_font)
        .text_size(px(10.0))
        .font_weight(FontWeight::BOLD)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(label)
}

fn transparent_slash_canvas(line_w: f32) -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let x0 = f32::from(bounds.left()) + 2.0;
            let y0 = f32::from(bounds.top()) + 2.0;
            let x1 = f32::from(bounds.right()) - 2.0;
            let y1 = f32::from(bounds.bottom()) - 2.0;
            if x1 <= x0 || y1 <= y0 {
                return;
            }
            let mut pb = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: line_w,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            pb.move_to(point(px(x0), px(y1)));
            pb.line_to(point(px(x1), px(y0)));
            if let Ok(path) = pb.build() {
                window.paint_path(path, rgb(0xef4444));
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn render_transparent_fill_trigger(
    anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    div()
        .id("shape-fill-hex-btn")
        .h(px(23.0))
        .px(px(7.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_press())
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl_sm()))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(
                Action::OpenColorPicker {
                    target: ColorPickerTarget::ShapeFill,
                    anchor,
                },
                window,
                cx,
            );
        }))
        .child(
            div()
                .size(px(11.0))
                .rounded_full()
                .border_1()
                .border_color(p.ink)
                .bg(rgb(0xffffff))
                .relative()
                .overflow_hidden()
                .child(transparent_slash_canvas(1.5)),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_secondary)
                .child("None"),
        )
}

fn render_shape_fill_swatch_strip(
    custom_palette: &[u32],
    active_fill: Option<u32>,
    picker_anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let active_norm = active_fill.map(|c| c & 0x00FF_FFFF);
    let transparent_active = active_norm.is_none();

    let mut row = div()
        .pb(px(2.0))
        .flex()
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap(px(5.0))
        .child(
            div()
                .id("shape-fill-transparent")
                .size(px(29.0))
                .rounded_full()
                .border(px(if transparent_active { 2.5 } else { 0.0 }))
                .border_color(if transparent_active {
                    p.accent_shadow
                } else {
                    gpui::transparent_black()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ShapeFillColor(None), window, cx);
                }))
                .child(
                    div()
                        .size(px(if transparent_active { 20.0 } else { 23.0 }))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(0xffffff))
                        .relative()
                        .overflow_hidden()
                        .when(!transparent_active, |el| el.shadow(p.shadow_ctrl_sm()))
                        .child(transparent_slash_canvas(2.0)),
                ),
        );

    for (ix, &swatch) in SHAPE_COLOR_SWATCHES.iter().enumerate() {
        let is_active = active_norm == Some(swatch);
        row = row.child(
            div()
                .id(("shape-fill-swatch", ix))
                .size(px(29.0))
                .rounded_full()
                .border(px(if is_active { 2.5 } else { 0.0 }))
                .border_color(if is_active {
                    p.accent_shadow
                } else {
                    gpui::transparent_black()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::ShapeFillColor(Some(swatch)), window, cx);
                }))
                .child(
                    div()
                        .size(px(if is_active { 20.0 } else { 23.0 }))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(swatch))
                        .when(!is_active, |el| el.shadow(p.shadow_ctrl_sm())),
                ),
        );
    }

    let mut custom_ix = 0usize;
    for &swatch in custom_palette {
        let col = swatch & 0x00FF_FFFF;
        if SHAPE_COLOR_SWATCHES.contains(&col) {
            continue;
        }
        let is_active = active_norm == Some(col);
        let elem_id = ("shape-fill-swatch", 1000 + custom_ix);
        custom_ix += 1;
        row = row.child(
            div()
                .id(elem_id)
                .size(px(29.0))
                .rounded(px(8.0))
                .border(px(if is_active { 2.5 } else { 0.0 }))
                .border_color(if is_active {
                    p.accent_shadow
                } else {
                    gpui::transparent_black()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |editor, _ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        editor.act(Action::ShapeFillColor(Some(col)), window, cx);
                    }),
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |editor, _ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        editor.act(Action::RemoveCustomPaletteColor(col), window, cx);
                    }),
                )
                .child(
                    div()
                        .size(px(if is_active { 20.0 } else { 23.0 }))
                        .rounded(px(6.0))
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(col))
                        .when(!is_active, |el| el.shadow(p.shadow_ctrl_sm())),
                ),
        );
    }

    let is_custom_active = active_norm
        .is_some_and(|c| !SHAPE_COLOR_SWATCHES.contains(&c) && !custom_palette.contains(&c));
    row.child(
        div()
            .id(("shape-fill-swatch", 2000usize))
            .size(px(29.0))
            .rounded_full()
            .border(px(if is_custom_active { 2.5 } else { 0.0 }))
            .border_color(if is_custom_active {
                p.accent_shadow
            } else {
                gpui::transparent_black()
            })
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .on_click(cx.listener(move |editor, _ev, window, cx| {
                editor.act(
                    Action::OpenColorPicker {
                        target: ColorPickerTarget::ShapeFill,
                        anchor: picker_anchor,
                    },
                    window,
                    cx,
                );
            }))
            .child(
                div()
                    .size(px(if is_custom_active { 21.0 } else { 24.0 }))
                    .rounded_full()
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.surface_elevated)
                    .shadow(p.shadow_ctrl_sm())
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(move |s| s.bg(p.tile_1))
                    .child(icon(Icon::Swatches, 12.0, p.text_primary)),
            ),
    )
}

fn render_live_shape_preview(
    tool: Tool,
    style: ShapeStyle,
    geometry: ShapeGeometryPrefs,
    dark_paper: bool,
) -> impl IntoElement {
    let preview_width = (1.2 + style.width * 0.22).clamp(1.5, 6.5);
    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let shape = match tool {
                Tool::Rectangle => {
                    let box_rect = if geometry.rectangle_square_mode {
                        let side = (h * 0.66).min(w * 0.52);
                        PageRect {
                            x: (w - side) * 0.5,
                            y: (h - side) * 0.5,
                            width: side,
                            height: side,
                        }
                    } else {
                        PageRect {
                            x: w * 0.24,
                            y: h * 0.19,
                            width: w * 0.52,
                            height: h * 0.62,
                        }
                    };
                    FittedShape::Rectangle { box_rect }
                }
                Tool::Ellipse => {
                    let (rx, ry) = if geometry.ellipse_circle_mode {
                        let r = (h * 0.33).min(w * 0.25);
                        (r, r)
                    } else {
                        (w * 0.25, h * 0.32)
                    };
                    FittedShape::Ellipse {
                        cx: w * 0.5,
                        cy: h * 0.5,
                        rx,
                        ry,
                    }
                }
                Tool::Line => FittedShape::Line {
                    p0: Vec2::new(w * 0.16, h * 0.70),
                    p1: Vec2::new(w * 0.84, h * 0.30),
                },
                Tool::Arrow => FittedShape::Arrow {
                    p0: Vec2::new(w * 0.16, h * 0.70),
                    p1: Vec2::new(w * 0.84, h * 0.30),
                },
                Tool::Polygon => {
                    let sides = style.sides.clamp(3, 12);
                    let cx = w * 0.5;
                    let cy = h * 0.52;
                    let rx = (w * 0.19).min(h * 0.42);
                    let ry = h * 0.36;
                    let points = (0..sides)
                        .map(|i| {
                            let a = i as f32 * TAU / f32::from(sides);
                            Vec2::new(cx + rx * a.sin(), cy - ry * a.cos())
                        })
                        .collect();
                    FittedShape::Polygon { points }
                }
                Tool::FreeformShape => {
                    let points = vec![
                        Vec2::new(w * 0.23, h * 0.34),
                        Vec2::new(w * 0.38, h * 0.17),
                        Vec2::new(w * 0.62, h * 0.22),
                        Vec2::new(w * 0.78, h * 0.40),
                        Vec2::new(w * 0.72, h * 0.72),
                        Vec2::new(w * 0.49, h * 0.82),
                        Vec2::new(w * 0.26, h * 0.68),
                    ];
                    FittedShape::Polygon { points }
                }
                _ => return,
            };
            let mut preview_paint = style.sanitized_paint_for_shape(&shape);
            preview_paint.corner_radius = preview_paint.corner_radius.min(h * 0.28);
            paint_fitted_shape_styled(
                &shape,
                style.color,
                preview_width,
                style.opacity,
                preview_paint,
                dark_paper,
                bounds.origin,
                1.0,
                window,
            );
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn render_pen_popover_card(
    state: &State,
    max_h: f32,
    popover_anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let ink = &state.ink;
    let num_font = state.ui.number_font.family();
    let width_label = format!("{}px", format_width(ink.pen_width));
    let op_pct = (ink.pen_opacity * 100.0).round() as u32;
    let active_color_rgb = ink.pen_color & 0x00ff_ffff;
    let current_width = ink.pen_width;
    let reduced = state.ui.reduced_motion;
    let pen_picker_target = ColorPickerTarget::Pen {
        slot_id: state.active_slot_id.clone(),
    };

    let body = div()
        .child(
            div()
                .h(px(62.0))
                .w_full()
                .flex_shrink_0()
                .rounded(px(11.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .overflow_hidden()
                .relative()
                .child(render_live_pen_preview(ink.clone(), p)),
        )
        .child(
            div()
                .p(px(3.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .gap(px(5.0))
                .children(PenMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                    let wave_icon = match mode {
                        PenMode::Basic => Icon::ModeBasic,
                        PenMode::Pressure => Icon::ModePressure,
                        PenMode::Calligraphy => Icon::ModeCalligraphy,
                    };
                    icon_tile_btn(
                        ("pen-mode", ix),
                        wave_icon,
                        (24.0, 14.0),
                        mode.label(),
                        ink.pen_mode == mode,
                        54.0,
                        p,
                        cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::PenMode(mode), window, cx);
                        }),
                    )
                })),
        )
        .child(subtle_section_divider(p))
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
                        .child(section_label("Opacity", p))
                        .child(cyan_pill_badge(format!("{op_pct}%"), num_font, p)),
                )
                .child(neo_slider(
                    "pen-opacity-slider",
                    ink.pen_opacity,
                    0.05,
                    1.0,
                    0.05,
                    Action::PenOpacity,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
        .child(div().flex().flex_row().gap(px(6.0)).children(
            PenCursor::ALL.into_iter().enumerate().map(|(ix, cursor)| {
                let which = match cursor {
                    PenCursor::Pen => Icon::CursorPen,
                    PenCursor::Dot => Icon::CursorDot,
                    PenCursor::Circle => Icon::CursorCircle,
                    PenCursor::Crosshair => Icon::CursorCrosshair,
                };
                icon_tile_btn(
                    ("pen-cursor", ix),
                    which,
                    (16.0, 16.0),
                    cursor.label(),
                    ink.pen_cursor == cursor,
                    52.0,
                    p,
                    cx.listener(move |editor, _ev, window, cx| {
                        editor.act(Action::PenCursor(cursor), window, cx);
                    }),
                )
            }),
        ))
        .child(subtle_section_divider(p))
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
                        .gap(px(4.0))
                        .child(section_label("Stroke Size", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(PEN_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("pen-width-preset", ix),
                                            (current_width - preset).abs() < 0.35,
                                            (preset * 1.1).clamp(3.0, 12.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::Width(preset), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label.clone(), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "pen-width-slider",
                    current_width,
                    0.5,
                    24.0,
                    0.5,
                    Action::Width,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(section_label("Ink Color", p))
                        .child(render_color_hex_trigger(
                            "pen-color-hex-btn",
                            active_color_rgb,
                            pen_picker_target.clone(),
                            popover_anchor,
                            p,
                            cx,
                        )),
                )
                .child(render_palette_swatch_strip(
                    "pen-color-swatch",
                    &PEN_COLOR_SWATCHES,
                    &state.custom_palette,
                    active_color_rgb,
                    Action::Color,
                    pen_picker_target,
                    popover_anchor,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p).mt(px(8.0)))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(section_label("Smoothing (One-Euro)", p))
                        .child(
                            div().flex().flex_row().gap(px(4.0)).children(
                                SmoothingPreset::ALL
                                    .into_iter()
                                    .enumerate()
                                    .map(|(ix, sm)| {
                                        mode_pill_btn(
                                            ("pen-smooth", ix),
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
                        .gap(px(5.0))
                        .child(section_label("Pressure Curve & Contrast", p))
                        .child(div().flex().flex_row().gap(px(4.0)).children(
                            PressureCurve::ALL.into_iter().enumerate().map(|(ix, cv)| {
                                mode_pill_btn(
                                    ("pen-curve", ix),
                                    cv.label(),
                                    ink.pressure_curve == cv,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::PressureCurve(cv), window, cx);
                                    }),
                                )
                            }),
                        ))
                        .child(
                            div().flex().flex_row().gap(px(4.0)).children(
                                PressureStrength::ALL
                                    .into_iter()
                                    .enumerate()
                                    .map(|(ix, st)| {
                                        mode_pill_btn(
                                            ("pen-strength", ix),
                                            st.label(),
                                            ink.pressure_strength == st,
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::PressureStrength(st),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    }),
                            ),
                        ),
                )
                .child(switch_row(
                    "pen-toggle-hold-shape",
                    "Hold to Shape",
                    ink.hold_to_shape,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHoldToShape, window, cx);
                    }),
                ))
                .child(switch_row(
                    "pen-toggle-mouse-pressure",
                    "Mouse Velocity Pressure",
                    ink.mouse_pressure_simulation,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleMousePressureSim, window, cx);
                    }),
                ))
                .child(switch_row(
                    "pen-toggle-stylus-eraser",
                    "Stylus Tail Eraser",
                    state.input_settings.stylus_inverted_eraser_enabled,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleStylusEraser, window, cx);
                    }),
                ))
                .child(switch_row(
                    "pen-toggle-palm",
                    "Palm Rejection",
                    state.input_settings.palm_rejection_enabled,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::TogglePalmRejection, window, cx);
                    }),
                ))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Spacebar Pan", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .w(px(136.0))
                                .child(mode_pill_btn(
                                    ("spacebar-mode", 0),
                                    SpacebarBehavior::TogglePan.label(),
                                    state.input_settings.spacebar_behavior
                                        == SpacebarBehavior::TogglePan,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::SpacebarBehavior(SpacebarBehavior::TogglePan),
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .child(mode_pill_btn(
                                    ("spacebar-mode", 1),
                                    SpacebarBehavior::HoldHand.label(),
                                    state.input_settings.spacebar_behavior
                                        == SpacebarBehavior::HoldHand,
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
                ),
        );

    popover_card(
        "pen-config-popover",
        active_popover_title(state, "Freehand Pen", "P"),
        width_label,
        max_h,
        PEN_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn render_highlighter_popover_card(
    state: &State,
    max_h: f32,
    popover_anchor: ColorPickerAnchor,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let ink = &state.ink;
    let num_font = state.ui.number_font.family();
    let width_label = format!("{}px", format_width(ink.highlighter_width));
    let op_pct = (ink.highlighter_opacity * 100.0).round() as u32;
    let badge = format!("{width_label} · {op_pct}%");
    let active_rgb = ink.highlighter_color & 0x00ff_ffff;
    let dark_paper = state.tint.is_dark();
    let reduced = state.ui.reduced_motion;
    let hl_picker_target = ColorPickerTarget::Highlighter {
        slot_id: state.active_slot_id.clone(),
    };

    let body = div()
        .child(
            div()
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
                .child(render_live_highlighter_preview(ink.clone(), dark_paper)),
        )
        .child(
            div()
                .p(px(3.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .gap(px(5.0))
                .children(
                    HighlighterTip::ALL
                        .into_iter()
                        .enumerate()
                        .map(|(ix, tip)| {
                            let which = match tip {
                                HighlighterTip::Round => Icon::TipRound,
                                HighlighterTip::Chisel => Icon::TipChisel,
                                HighlighterTip::Rectangle => Icon::TipRect,
                            };
                            icon_tile_btn(
                                ("hl-tip", ix),
                                which,
                                (16.0, 16.0),
                                tip.label(),
                                ink.highlighter_tip == tip,
                                52.0,
                                p,
                                cx.listener(move |editor, _ev, window, cx| {
                                    editor.act(Action::HighlighterTip(tip), window, cx);
                                }),
                            )
                        }),
                ),
        )
        .child(subtle_section_divider(p))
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
                        .gap(px(6.0))
                        .child(section_label("Width", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(HL_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("hl-width-preset", ix),
                                            (ink.highlighter_width - preset).abs() < 1.0,
                                            (preset * 0.26).clamp(5.0, 13.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(
                                                    Action::HighlighterWidth(preset),
                                                    window,
                                                    cx,
                                                );
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label, num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "hl-width-slider",
                    ink.highlighter_width,
                    6.0,
                    64.0,
                    2.0,
                    Action::HighlighterWidth,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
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
                        .gap(px(5.0))
                        .child(section_label("Opacity", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(4.0))
                                .children(HL_OPACITY_PRESETS.into_iter().enumerate().map(
                                    |(ix, op)| {
                                        let active = (ink.highlighter_opacity - op).abs() < 0.04;
                                        let pct = (op * 100.0).round() as u32;
                                        div()
                                            .id(("hl-op-preset", ix))
                                            .h(px(22.0))
                                            .px(px(6.0))
                                            .rounded(px(7.0))
                                            .border_2()
                                            .border_color(p.ink)
                                            .bg(if active {
                                                p.primary
                                            } else {
                                                p.surface_elevated
                                            })
                                            .text_color(if active {
                                                p.primary_fg
                                            } else {
                                                p.text_primary
                                            })
                                            .font_family(num_font)
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .on_click(cx.listener(
                                                move |editor, _ev, window, cx| {
                                                    editor.act(
                                                        Action::HighlighterOpacity(op),
                                                        window,
                                                        cx,
                                                    );
                                                },
                                            ))
                                            .child(format!("{pct}%"))
                                    },
                                ))
                                .child(cyan_pill_badge(format!("{op_pct}%"), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "hl-opacity-slider",
                    ink.highlighter_opacity,
                    0.10,
                    0.90,
                    0.05,
                    Action::HighlighterOpacity,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .child(section_label("Tint Color", p))
                        .child(render_color_hex_trigger(
                            "hl-color-hex-btn",
                            active_rgb,
                            hl_picker_target.clone(),
                            popover_anchor,
                            p,
                            cx,
                        )),
                )
                .child(render_palette_swatch_strip(
                    "hl-color-swatch",
                    &HL_COLOR_SWATCHES,
                    &state.custom_palette,
                    active_rgb,
                    Action::HighlighterColor,
                    hl_picker_target,
                    popover_anchor,
                    p,
                    cx,
                )),
        )
        .child(popover_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(7.0))
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(section_label("Blend Layer", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(4.0))
                                .w(px(148.0))
                                .child(mode_pill_btn(
                                    ("hl-blend", 0),
                                    HighlighterBlendMode::Multiply.label(),
                                    ink.highlighter_blend_mode == HighlighterBlendMode::Multiply,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::HighlighterBlend(
                                                HighlighterBlendMode::Multiply,
                                            ),
                                            window,
                                            cx,
                                        );
                                    }),
                                ))
                                .child(mode_pill_btn(
                                    ("hl-blend", 1),
                                    HighlighterBlendMode::SourceOver.label(),
                                    ink.highlighter_blend_mode == HighlighterBlendMode::SourceOver,
                                    p,
                                    cx.listener(|editor, _ev, window, cx| {
                                        editor.act(
                                            Action::HighlighterBlend(
                                                HighlighterBlendMode::SourceOver,
                                            ),
                                            window,
                                            cx,
                                        );
                                    }),
                                )),
                        ),
                )
                .child(section_label("Cursor", p))
                .child(
                    div().flex().flex_row().gap(px(4.0)).children(
                        HighlighterCursor::ALL
                            .into_iter()
                            .enumerate()
                            .map(|(ix, c)| {
                                mode_pill_btn(
                                    ("hl-cursor", ix),
                                    c.label(),
                                    ink.highlighter_cursor == c,
                                    p,
                                    cx.listener(move |editor, _ev, window, cx| {
                                        editor.act(Action::HighlighterCursor(c), window, cx);
                                    }),
                                )
                            }),
                    ),
                )
                .child(switch_row(
                    "hl-toggle-pressure",
                    "Pressure Sensitivity",
                    ink.highlighter_pressure_enabled,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHighlighterPressure, window, cx);
                    }),
                ))
                .child(switch_row(
                    "hl-toggle-straight",
                    "Straight Line (or Shift)",
                    ink.highlighter_straight_line,
                    reduced,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::ToggleHighlighterStraight, window, cx);
                    }),
                )),
        );

    popover_card(
        "highlighter-config-popover",
        active_popover_title(state, "Highlighter", "M"),
        badge,
        max_h,
        HL_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn render_eraser_popover_card(
    state: &State,
    max_h: f32,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let ink = &state.ink;
    let num_font = state.ui.number_font.family();
    let width_label = format!("{}px", format_width(ink.eraser_width));

    let body = div()
        .child(
            div()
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
                .child(render_eraser_preview(ink.eraser_width, p)),
        )
        .child(
            div()
                .p(px(3.0))
                .rounded(px(12.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .flex_row()
                .gap(px(5.0))
                .children(EraserMode::ALL.into_iter().enumerate().map(|(ix, mode)| {
                    let which = match mode {
                        EraserMode::Stroke => Icon::EraserStroke,
                        EraserMode::Object => Icon::EraserObject,
                        EraserMode::Pixel => Icon::EraserPixel,
                    };
                    icon_tile_btn(
                        ("eraser-mode", ix),
                        which,
                        (16.0, 16.0),
                        mode.label(),
                        ink.eraser_mode == mode,
                        54.0,
                        p,
                        cx.listener(move |editor, _ev, window, cx| {
                            editor.act(Action::EraserMode(mode), window, cx);
                        }),
                    )
                })),
        )
        .child(subtle_section_divider(p))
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
                        .gap(px(6.0))
                        .child(section_label("Eraser Size", p))
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .items_center()
                                .gap(px(5.0))
                                .children(ERASER_WIDTH_PRESETS.into_iter().enumerate().map(
                                    |(ix, preset)| {
                                        size_dot_btn(
                                            ("eraser-width-preset", ix),
                                            (ink.eraser_width - preset).abs() < 1.5,
                                            (preset * 0.26).clamp(5.0, 13.0),
                                            p,
                                            cx.listener(move |editor, _ev, window, cx| {
                                                editor.act(Action::EraserWidth(preset), window, cx);
                                            }),
                                        )
                                    },
                                ))
                                .child(mono_badge(width_label.clone(), num_font, p)),
                        ),
                )
                .child(neo_slider(
                    "eraser-width-slider",
                    ink.eraser_width,
                    8.0,
                    80.0,
                    2.0,
                    Action::EraserWidth,
                    p,
                    cx,
                )),
        )
        .child(subtle_section_divider(p))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(section_label("Cursor", p))
                .child(div().flex().flex_row().gap(px(5.0)).children(
                    EraserCursor::ALL.into_iter().enumerate().map(|(ix, c)| {
                        let which = match c {
                            EraserCursor::Circle => Icon::CursorCircle,
                            EraserCursor::Dot => Icon::CursorDot,
                            EraserCursor::Crosshair => Icon::CursorCrosshair,
                            EraserCursor::Eraser => Icon::Eraser,
                        };
                        icon_tile_btn(
                            ("eraser-cursor", ix),
                            which,
                            (15.0, 15.0),
                            c.label(),
                            ink.eraser_cursor == c,
                            50.0,
                            p,
                            cx.listener(move |editor, _ev, window, cx| {
                                editor.act(Action::EraserCursor(c), window, cx);
                            }),
                        )
                    }),
                )),
        );

    popover_card(
        "eraser-config-popover",
        active_popover_title(state, "Smart Eraser", "E"),
        width_label,
        max_h,
        ERASER_POPOVER_EST_HEIGHT,
        body,
        state,
        p,
        cx,
    )
}

fn popover_header(title: String, badge: String, num_font: &'static str, p: Palette) -> Div {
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
                .truncate()
                .font_family(FONT_MONO)
                .text_size(px(13.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .child(title),
        )
        .child(cyan_pill_badge(badge, num_font, p))
}

fn cyan_pill_badge(text: String, font: &'static str, p: Palette) -> Div {
    div()
        .flex_shrink_0()
        .px(px(8.0))
        .py(px(1.5))
        .rounded_full()
        .border_2()
        .border_color(p.ink)
        .bg(p.tile_1)
        .font_family(font)
        .text_size(px(11.0))
        .font_weight(FontWeight::BOLD)
        .text_color(p.tile_ink)
        .child(text)
}

fn section_label(label: &'static str, p: Palette) -> Div {
    div()
        .text_size(px(11.5))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(p.text_primary)
        .child(label)
}

fn mono_badge(text: String, font: &'static str, p: Palette) -> Div {
    div()
        .h(px(23.0))
        .min_w(px(46.0))
        .px(px(7.0))
        .rounded(px(7.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_recessed)
        .flex()
        .items_center()
        .justify_center()
        .font_family(font)
        .text_size(px(11.0))
        .font_weight(FontWeight::BOLD)
        .text_color(p.text_primary)
        .child(text)
}

#[allow(clippy::too_many_arguments)]
fn icon_tile_btn(
    id: (&'static str, usize),
    which: Icon,
    icon_dim: (f32, f32),
    label: &'static str,
    active: bool,
    height: f32,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let fg = if active { p.primary_fg } else { p.text_primary };
    let inner = div()
        .size_full()
        .rounded(px(7.0))
        .when(active, |el| el.border(px(1.5)).border_color(p.surface))
        .px(px(3.0))
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(3.5))
        .child(icon_sized(which, icon_dim.0, icon_dim.1, fg))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label),
        );

    div()
        .id(id)
        .flex_1()
        .min_w(px(0.0))
        .h(px(height))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(if active {
            p.primary
        } else {
            p.surface_elevated
        })
        .shadow(if active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .cursor_pointer()
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(inner)
}

fn mode_pill_btn(
    id: (&'static str, usize),
    label: &'static str,
    active: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .flex_1()
        .h(px(28.0))
        .px(px(4.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(if active {
            p.primary
        } else {
            p.surface_elevated
        })
        .shadow(if active {
            p.shadow_ctrl_sm()
        } else {
            p.shadow_ctrl_press()
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .font_family(FONT_MONO)
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(if active { p.primary_fg } else { p.text_primary })
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(label)
}

fn size_dot_btn(
    id: (&'static str, usize),
    active: bool,
    dot_size: f32,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let dot_bg = if active { p.primary_fg } else { p.text_primary };
    div()
        .id(id)
        .size(px(23.0))
        .rounded_full()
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
        .hover(move |s| s.bg(if active { p.primary } else { p.surface_hover }))
        .on_click(on_click)
        .child(div().size(px(dot_size)).rounded_full().bg(dot_bg))
}

fn switch_row(
    id: &'static str,
    label: &'static str,
    on: bool,
    reduced_motion: bool,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(34.0))
        .px(px(9.0))
        .rounded(px(9.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .cursor_pointer()
        .hover(move |s| s.bg(p.surface_hover))
        .on_click(on_click)
        .child(
            div()
                .text_size(px(11.5))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.text_primary)
                .child(label),
        )
        .child(neo_switch_animated(
            (id, on as usize),
            on,
            reduced_motion,
            p,
        ))
}

fn sample_preview_wave(w: f32, h: f32, amplitude: f32) -> Vec<StrokePoint> {
    (0..=32)
        .map(|i| {
            let t = i as f32 / 32.0;
            StrokePoint::new(
                w * (0.10 + 0.80 * t),
                h * 0.50 + amplitude * (2.0 * PI * t).sin(),
                0.15 + 0.80 * (PI * t).sin(),
            )
        })
        .collect()
}

pub(super) fn render_live_pen_preview(settings: InkSettings, p: Palette) -> impl IntoElement {
    let preview_width = (18.0 * (1.0 + settings.pen_width / 10.0).ln()) / (1.0_f32 + 5.0).ln();
    let preview_width = preview_width.clamp(1.2, 18.0);
    let needs_halo = !p.dark && (settings.pen_color & 0x00ff_ffff) == 0xffffff;

    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let pts = sample_preview_wave(w, h, h * 0.22);
            if needs_halo {
                let halo_cmds = build_pen_outline(
                    &pts,
                    settings.pen_mode,
                    preview_width + 2.5,
                    settings.pressure_curve,
                    settings.pressure_strength,
                );
                if let Some(path) = build_gpui_path(&halo_cmds, bounds.origin, 1.0) {
                    window.paint_path(path, p.ink);
                }
            }
            let cmds = build_pen_outline(
                &pts,
                settings.pen_mode,
                preview_width,
                settings.pressure_curve,
                settings.pressure_strength,
            );
            if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                window.paint_path(
                    path,
                    color_with_opacity(settings.pen_color, settings.pen_opacity),
                );
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

pub(super) fn render_live_highlighter_preview(
    settings: InkSettings,
    dark_paper: bool,
) -> impl IntoElement {
    let preview_width =
        (30.0 * (1.0 + settings.highlighter_width / 24.0).ln()) / (1.0_f32 + 100.0 / 24.0).ln();
    let preview_width = preview_width.clamp(4.0, 32.0);

    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let amp = if settings.highlighter_straight_line {
                0.0
            } else {
                h * 0.12
            };
            let pts = sample_preview_wave(w, h, amp);
            let cmds = build_highlighter_outline(
                &pts,
                preview_width,
                settings.highlighter_tip,
                settings.pressure_curve,
                settings.highlighter_pressure_enabled,
                settings.pressure_strength,
            );
            if let Some(path) = build_gpui_path(&cmds, bounds.origin, 1.0) {
                let color = resolve_gpui_highlighter_rgba(
                    settings.highlighter_color,
                    settings.highlighter_opacity,
                    dark_paper,
                    settings.highlighter_blend_mode,
                );
                window.paint_path(path, color);
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

pub(super) fn render_eraser_preview(eraser_width: f32, p: Palette) -> impl IntoElement {
    let r = (eraser_width * 0.42).clamp(5.0, 24.0);
    canvas(
        |_bounds, _window, _cx| (),
        move |bounds: Bounds<Pixels>, (), window, _cx| {
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 24.0 || h < 14.0 {
                return;
            }
            let mut dash = PathBuilder::default()
                .with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: 3.5,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    miter_limit: 4.0,
                }))
                .dash_array(&[px(5.0), px(5.0)]);
            dash.move_to(point(px(ox + w * 0.14), px(oy + h * 0.62)));
            dash.cubic_bezier_to(
                point(px(ox + w * 0.86), px(oy + h * 0.50)),
                point(px(ox + w * 0.36), px(oy + h * 0.96)),
                point(px(ox + w * 0.64), px(oy + h * 0.18)),
            );
            if let Ok(path) = dash.build() {
                window.paint_path(path, p.text_secondary.opacity(0.45));
            }

            const K: f32 = 0.552_284_8;
            let cx = ox + w * 0.5;
            let cy = oy + h * 0.5;
            let trace_circle = |b: &mut PathBuilder| {
                b.move_to(point(px(cx), px(cy - r)));
                b.cubic_bezier_to(
                    point(px(cx + r), px(cy)),
                    point(px(cx + r * K), px(cy - r)),
                    point(px(cx + r), px(cy - r * K)),
                );
                b.cubic_bezier_to(
                    point(px(cx), px(cy + r)),
                    point(px(cx + r), px(cy + r * K)),
                    point(px(cx + r * K), px(cy + r)),
                );
                b.cubic_bezier_to(
                    point(px(cx - r), px(cy)),
                    point(px(cx - r * K), px(cy + r)),
                    point(px(cx - r), px(cy + r * K)),
                );
                b.cubic_bezier_to(
                    point(px(cx), px(cy - r)),
                    point(px(cx - r), px(cy - r * K)),
                    point(px(cx - r * K), px(cy - r)),
                );
                b.close();
            };

            let mut fill_b = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
                fill_rule: FillRule::NonZero,
            }));
            trace_circle(&mut fill_b);
            if let Ok(path) = fill_b.build() {
                window.paint_path(path, rgba(0xef44442e));
            }

            let mut stroke_b =
                PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                    line_width: 1.8,
                    line_cap: LineCap::Round,
                    line_join: LineJoin::Round,
                    miter_limit: 4.0,
                }));
            trace_circle(&mut stroke_b);
            if let Ok(path) = stroke_b.build() {
                window.paint_path(path, rgb(0xef4444));
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn subtle_section_divider(p: Palette) -> Div {
    div().h(px(1.5)).w_full().bg(p.ink).opacity(0.14)
}

fn popover_divider(p: Palette) -> Div {
    div().h(px(2.0)).w_full().bg(p.ink).opacity(0.24)
}

#[cfg(test)]
mod tests {
    use super::{
        ERASER_POPOVER_EST_HEIGHT, HL_POPOVER_EST_HEIGHT, PEN_POPOVER_EST_HEIGHT,
        compute_scrollbar_thumb, popover_needs_scroll_cue,
    };
    use gpui::ScrollHandle;

    #[test]
    fn scrollbar_thumb_tracks_offset_and_hides_when_content_fits() {
        assert_eq!(compute_scrollbar_thumb(300.0, 300.0, 0.0, 0.0), None);
        assert_eq!(compute_scrollbar_thumb(300.0, 300.0, 0.5, 0.0), None);

        let top = compute_scrollbar_thumb(300.0, 300.0, 300.0, 0.0).unwrap();
        assert!((top.top - 0.0).abs() < 1e-4);
        assert!((top.height - 150.0).abs() < 1e-3);
        assert!((top.remaining_below - 300.0).abs() < 1e-3);
        assert!((top.scrolled_above - 0.0).abs() < 1e-3);

        let mid = compute_scrollbar_thumb(300.0, 300.0, 300.0, -150.0).unwrap();
        assert!((mid.top - 75.0).abs() < 1e-3);
        assert!((mid.remaining_below - 150.0).abs() < 1e-3);

        let bot = compute_scrollbar_thumb(300.0, 300.0, 300.0, -300.0).unwrap();
        assert!((bot.top - 150.0).abs() < 1e-3);
        assert!((bot.remaining_below - 0.0).abs() < 1e-3);
    }

    #[test]
    fn popover_scroll_cue_shows_for_clipped_pen_at_1366x850_and_800x600() {
        let handle = ScrollHandle::new();
        let h_1366 = 526.0;
        assert!(popover_needs_scroll_cue(
            &handle,
            h_1366,
            PEN_POPOVER_EST_HEIGHT
        ));
        assert!(popover_needs_scroll_cue(
            &handle,
            h_1366,
            HL_POPOVER_EST_HEIGHT
        ));
        assert!(!popover_needs_scroll_cue(
            &handle,
            h_1366,
            ERASER_POPOVER_EST_HEIGHT
        ));

        let h_800 = 600.0 - 196.0;
        assert!(popover_needs_scroll_cue(
            &handle,
            h_800,
            PEN_POPOVER_EST_HEIGHT
        ));
        assert!(popover_needs_scroll_cue(
            &handle,
            h_800,
            HL_POPOVER_EST_HEIGHT
        ));
        assert!(popover_needs_scroll_cue(
            &handle,
            h_800,
            ERASER_POPOVER_EST_HEIGHT
        ));
    }

    #[test]
    fn shape_popover_heights_reflect_per_type_controls_and_scroll_cues() {
        use super::shape_popover_est_height;
        use crate::app::Tool;

        let seg_h = shape_popover_est_height(Tool::Line);
        assert_eq!(seg_h, shape_popover_est_height(Tool::Arrow));
        let ell_h = shape_popover_est_height(Tool::Ellipse);
        let rect_h = shape_popover_est_height(Tool::Rectangle);
        let freeform_h = shape_popover_est_height(Tool::FreeformShape);
        let poly_h = shape_popover_est_height(Tool::Polygon);

        // Segment < Ellipse (adds fill/opacity/highlight) < Rectangle == FreeformShape (+corner) < Polygon (+sides).
        assert!(seg_h < ell_h);
        assert!(ell_h < rect_h);
        assert_eq!(rect_h, freeform_h);
        assert!(rect_h < poly_h);

        let handle = ScrollHandle::new();
        let h_1366 = 526.0;
        assert!(!popover_needs_scroll_cue(&handle, h_1366, seg_h));
        assert!(popover_needs_scroll_cue(&handle, h_1366, ell_h));
        assert!(popover_needs_scroll_cue(&handle, h_1366, rect_h));
        assert!(popover_needs_scroll_cue(&handle, h_1366, poly_h));
    }
}
