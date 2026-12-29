mod capsules;
mod color_picker;
mod context_menu;
mod files;
mod floating;
mod header;
mod icons;
mod modals;
mod properties;
mod ruler;
mod shelf;
mod sidebar;
mod theme;
mod toolbar;
mod view_menu;
mod widgets;

use crate::app::{Editor, State};
use gpui::prelude::*;
use gpui::{Context, Div, div, px};

pub use color_picker::{
    SharedColorPickerSurface, add_custom_palette_color, format_hex_upper, hsv_to_u32,
    normalize_hex_color, remove_custom_palette_color, u32_to_hsv,
};
pub use floating::{compute_floating_selection_bar, render_locked_canvas_badge};
pub use properties::{
    PROPERTIES_WIDTH_SLIDER_MAX, compute_properties_inspector_rect, format_width_number,
    opacity_to_pct, parse_opacity_pct_input, parse_width_input,
};
pub use ruler::render_virtual_ruler;
pub use sidebar::thumbnail_pages;
#[allow(unused_imports)]
pub use theme::{
    EDGE_BAR_VERTICAL_W, FONT_MONO, FONT_UI, LayoutMetrics, NeoPalette, NumberFont, Palette,
    ThemeMode, ToolIconStyle, ToolbarDock, ToolbarPopoverTrigger, UiDensity, UiSettings, backdrop,
    backdrop_for,
};

/// Renders the Neo-Brutalist application chrome overlay (Shelf or Editor + modals/dialogs).
///
/// In Editor mode the root is a transparent, non-occluding `size_full().relative()` layer so
/// pointer and scroll events pass freely to the parent's PDF viewport on empty areas; only
/// individual chrome panels and modal backdrops occlude input.
pub fn chrome(
    state: State,
    guides: crate::app::GuidesSettings,
    shape_geometry: crate::app::ShapeGeometryPrefs,
    color_picker_surface: SharedColorPickerSurface,
    cx: &mut Context<Editor>,
) -> Div {
    let mut palette = Palette::resolve(state.ui.palette, state.dark, state.ui.custom_accent);
    palette.reduced_motion = state.ui.reduced_motion;
    let header_auto_hidden =
        state.ui.focus_mode || (state.is_fullscreen && state.ui.auto_hide_header_in_fullscreen);
    let header_visible = !header_auto_hidden
        || state.header_peek
        || state.tab_dropdown
        || state.tab_menu.is_some()
        || state.fullscreen_menu;

    let mut root = div()
        .size_full()
        .relative()
        .font_family(FONT_UI)
        .text_color(palette.text_primary);

    if state.show_shelf {
        root = root.child(shelf::render(&state, palette, cx));
    } else {
        root = root
            .when(state.sidebar, |el| {
                el.child(sidebar::render(&state, palette, cx))
            })
            .when(state.pages > 0, |el| {
                el.child(toolbar::render_toolbar(&state, palette, cx))
                    .when(state.toolbar_drag.is_some_and(|d| d.active), |el| {
                        el.child(toolbar::render_drop_zones(&state, palette))
                    })
                    .when(state.profiles_menu_open, |el| {
                        el.child(toolbar::render_profiles_popover(&state, palette, cx))
                    })
                    .when_some(
                        toolbar::render_group_menu_popover(&state, palette, cx),
                        |el, pop| el.child(pop),
                    )
                    .when(state.panel && !state.read_only, |el| {
                        el.child(toolbar::render_tool_popover(
                            &state,
                            guides,
                            shape_geometry,
                            palette,
                            cx,
                        ))
                    })
                    .when_some(
                        state.floating_selection.filter(|_| !state.read_only),
                        |el, bar| {
                            el.child(floating::render_floating_selection_bar(bar, palette, cx))
                        },
                    )
                    .when_some(
                        (!state.read_only)
                            .then(|| {
                                state
                                    .properties_inspector
                                    .as_ref()
                                    .zip(state.properties_view.as_ref())
                            })
                            .flatten(),
                        |el, (inspector, view)| {
                            el.child(properties::render(&state, inspector, view, palette, cx))
                        },
                    )
                    .child(capsules::render_history(&state, palette, cx))
                    .child(capsules::render_zoom(&state, palette, cx))
                    .when(state.view_menu, |el| {
                        el.child(view_menu::render(&state, palette, cx))
                    })
                    .when_some(
                        state
                            .annotation_menu
                            .as_ref()
                            .filter(|_| !state.read_only)
                            .and_then(|menu| context_menu::render(&state, menu, palette, cx)),
                        |el, menu_el| el.child(menu_el),
                    )
            })
            .when(header_visible, |el| {
                el.child(header::render(&state, palette, cx))
            })
            .when(!header_visible, |el| {
                // Subtle top-edge pill cue showing the auto-hidden header can be peeked by hovering top
                el.child(
                    div()
                        .absolute()
                        .top(px(4.0))
                        .left_0()
                        .right_0()
                        .flex()
                        .flex_row()
                        .justify_center()
                        .child(
                            div()
                                .w(px(64.0))
                                .h(px(5.0))
                                .rounded_full()
                                .border_1()
                                .border_color(palette.ink)
                                .bg(palette.primary)
                                .opacity(0.82),
                        ),
                )
            });
    }

    root.when(state.fullscreen_menu, |el| {
        el.child(modals::render_fullscreen_menu(&state, palette, cx))
    })
    .when(state.palette_open, |el| {
        el.child(modals::render_command_palette(&state, palette, cx))
    })
    .when(state.shortcuts_open, |el| {
        el.child(modals::render_shortcuts_modal(&state, palette, cx))
    })
    .when(state.settings_open, |el| {
        el.child(modals::render_settings_modal(&state, guides, palette, cx))
    })
    .when(state.tool_library_open, |el| {
        el.child(modals::render_tool_library_modal(&state, palette, cx))
    })
    .when_some(
        modals::render_slot_editor_modal(&state, palette, cx),
        |el, dlg| el.child(dlg),
    )
    .when(state.import_json_open, |el| {
        el.child(modals::render_import_json_modal(&state, palette, cx))
    })
    .when_some(state.color_picker.as_ref(), |el, picker| {
        el.child(color_picker::render_studio_color_picker(
            &state,
            picker,
            color_picker_surface.clone(),
            palette,
            cx,
        ))
    })
    .children(files::dialog(&state, palette, cx))
    .children(modals::render_password_dialog(&state, palette, cx))
    .children(modals::render_confirm_dialog(&state, palette, cx))
    .when(state.loading, |el| {
        el.child(modals::render_loading_overlay(&state, palette))
    })
    .children(modals::render_toast(&state, palette, cx))
}
