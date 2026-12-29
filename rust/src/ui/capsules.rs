use crate::app::{Action, Editor, State, ToolbarDock};
use gpui::prelude::*;
use gpui::{Context, Div, FontWeight, div, px};

use super::icons::{Icon, icon};
use super::theme::{EDGE_BAR_VERTICAL_W, FONT_MONO, Palette, SIDEBAR_W};

/// Computes safe bottom-left and bottom-right margins for the History & Zoom capsules so
/// they never collide with Bottom, Left, or Right docked/edge-bar toolbars (`TBR-01`).
pub fn capsule_offsets(state: &State) -> (f32, f32, f32) {
    let sidebar_w = if state.sidebar { SIDEBAR_W } else { 0.0 };
    let m = state.ui.metrics();
    let edge_bar = state.ui.edge_bar_active();
    let dock = state.ui.toolbar_dock;

    let mut left_margin = sidebar_w + 16.0;
    let mut right_margin = 16.0;
    let mut bottom_margin = 16.0;

    if dock == ToolbarDock::Left {
        left_margin += if edge_bar {
            EDGE_BAR_VERTICAL_W
        } else {
            m.tool_btn + 28.0
        };
    } else if dock == ToolbarDock::Right {
        right_margin += if edge_bar {
            EDGE_BAR_VERTICAL_W
        } else {
            m.tool_btn + 28.0
        };
    } else if dock == ToolbarDock::Bottom {
        bottom_margin += if edge_bar {
            m.tool_btn + 18.0
        } else {
            m.tool_btn + 34.0
        };
    }

    (left_margin, right_margin, bottom_margin)
}

/// Renders the bottom-left Neo-Brutalist Undo/Redo history pill plus floating Jump Back pill.
pub fn render_history(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let (left_offset, _, bottom_offset) = capsule_offsets(state);
    let btn_sz = if state.ui.metrics().control_h < 30.0 {
        28.0
    } else {
        32.0
    };

    div()
        .absolute()
        .bottom(px(bottom_offset))
        .left(px(left_offset))
        .flex()
        .flex_row()
        .items_center()
        .gap(px(10.0))
        .child(
            div()
                .bg(p.surface)
                .border_2()
                .border_color(p.ink)
                .rounded(px(12.0))
                .shadow(p.shadow_card_sm())
                .p(px(4.0))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(4.0))
                .occlude()
                .child(history_btn(
                    "history-undo",
                    Icon::Undo2,
                    state.can_undo,
                    btn_sz,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Undo, window, cx);
                    }),
                ))
                .child(history_btn(
                    "history-redo",
                    Icon::Redo2,
                    state.can_redo,
                    btn_sz,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Redo, window, cx);
                    }),
                )),
        )
        .when(state.can_jump_back, |el| {
            el.child(
                div()
                    .id("nav-jump-back")
                    .h(px(btn_sz + 8.0))
                    .px(px(12.0))
                    .rounded(px(12.0))
                    .border_2()
                    .border_color(p.ink)
                    .bg(p.primary)
                    .shadow(p.shadow_card_sm())
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .occlude()
                    .hover(move |s| s.bg(p.tile_1))
                    .active(move |s| s.shadow(p.shadow_ctrl_press()))
                    .on_click(cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::Back, window, cx);
                    }))
                    .child(icon(Icon::ArrowLeft, 14.0, p.primary_fg))
                    .child(
                        div()
                            .font_family(FONT_MONO)
                            .text_size(px(11.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.primary_fg)
                            .whitespace_nowrap()
                            .child("Jump back"),
                    ),
            )
        })
}

fn history_btn(
    id: &'static str,
    which: Icon,
    enabled: bool,
    size_px: f32,
    p: Palette,
    on_click: impl Fn(&gpui::ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> impl IntoElement {
    let base = div()
        .id(id)
        .size(px(size_px))
        .rounded(px(8.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .flex()
        .items_center()
        .justify_center()
        .child(icon(which, 15.5, p.text_primary));

    if enabled {
        base.shadow(p.shadow_ctrl_sm())
            .cursor_pointer()
            .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
            .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
            .on_click(on_click)
    } else {
        base.opacity(0.42).cursor_not_allowed()
    }
}

/// Renders the sleek bottom-right Neo-Brutalist `^ 91%` zoom & page-settings trigger pill
/// matching `G03`, `G04`, and `neo-brutalist-4-editor-light.png`.
pub fn render_zoom(state: &State, p: Palette, cx: &mut Context<Editor>) -> impl IntoElement {
    let (_, right_offset, bottom_offset) = capsule_offsets(state);
    let zoom_pct = (state.zoom * 100.0).round().clamp(1.0, 9999.0) as u32;
    let zoom_label = format!("{zoom_pct}%");
    let view_open = state.view_menu;
    let bg = if view_open { p.primary } else { p.surface };
    let fg = if view_open {
        p.primary_fg
    } else {
        p.text_primary
    };
    let chevron = if view_open {
        Icon::ChevronDown
    } else {
        Icon::ChevronUp
    };
    let num_font = state.ui.number_font.family();

    div()
        .id("zoom-view-menu-btn")
        .absolute()
        .bottom(px(bottom_offset))
        .right(px(right_offset))
        .h(px(40.0))
        .min_w(px(78.0))
        .px(px(13.0))
        .rounded(px(12.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_card_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(6.0))
        .cursor_pointer()
        .occlude()
        .hover(move |s| s.bg(p.primary))
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::ViewMenu, window, cx);
        }))
        .child(icon(chevron, 13.0, fg))
        .child(
            div()
                .font_family(num_font)
                .text_size(px(12.5))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(zoom_label),
        )
}

#[cfg(test)]
mod tests {
    use super::capsule_offsets;
    use crate::app::{State, ToolbarDock};

    fn dummy_state(sidebar: bool, dock: ToolbarDock, edge_bar: bool) -> State {
        use crate::app::{
            AnnotationFilter, RenderQuality, SettingsTab, ShelfFilter, ShelfViewMode, SidebarTab,
            TabDisplayMode, Tool, UiSettings,
        };
        use crate::ink::{GlobalInputSettings, InkSettings};
        use crate::pdf::tint::Tint;
        use crate::viewer::ViewMode;
        use gpui::{ScrollHandle, UniformListScrollHandle};

        State {
            file_dialog: None,
            writing: false,
            page_selection: None,
            bookmarks: Default::default(),
            library: Default::default(),
            tabs: vec![],
            tab_items: vec![],
            active: 0,
            tab_scroll: ScrollHandle::new(),
            tab_display: TabDisplayMode::Auto,
            tab_dropdown: false,
            tab_menu: None,
            annotation_menu: None,
            read_only: false,
            window_width: 1366.0,
            window_height: 850.0,
            is_fullscreen: false,
            header_peek: false,
            mode: ViewMode::Continuous,
            tint: Tint::Normal,
            quality: RenderQuality::default(),
            view_menu: false,
            fullscreen_menu: false,
            dark: false,
            ui: UiSettings {
                toolbar_dock: dock,
                toolbar_edge_bar: edge_bar,
                ..UiSettings::default()
            },
            toolbar_profiles: crate::app::ToolbarProfileManager::default(),
            active_slot_id: None,
            shortcuts: crate::app::ShortcutBindings::default(),
            listening_shortcut: None,
            shortcut_conflict: None,
            profiles_menu_open: false,
            profile_form_mode: None,
            profile_form_field: None,
            profile_form_error: None,
            import_json_open: false,
            import_json_field: None,
            import_json_error: None,
            open_group_menu: None,
            tool_library_open: false,
            tool_library_category: crate::app::ToolLibraryCategory::All,
            tool_library_query: String::new(),
            tool_library_field: None,
            slot_editor: None,
            settings_grouping_source: None,
            settings_hidden_presets_open: false,
            toolbar_scroll: ScrollHandle::new(),
            panel_anim_gen: 0,
            view_menu_anim_gen: 0,
            profiles_anim_gen: 0,
            group_menu_anim_gen: 0,
            modal_anim_gen: 0,
            show_shelf: false,
            shelf_filter: ShelfFilter::Home,
            shelf_sidebar_open: true,
            shelf_recents_expanded: true,
            shelf_view_mode: ShelfViewMode::Grid,
            shelf_search_open: false,
            shelf_search_query: String::new(),
            shelf_search_field: None,
            session_docs: vec![],
            sidebar,
            sidebar_tab: SidebarTab::Thumbnails,
            annot_filter: AnnotationFilter::All,
            outline_rows: vec![],
            annotation_items: vec![],
            history_entries: vec![],
            search_snapshot: None,
            panel: false,
            panel_scroll: ScrollHandle::new(),
            view_menu_scroll: ScrollHandle::new(),
            settings_scroll: ScrollHandle::new(),
            shortcuts_scroll: ScrollHandle::new(),
            palette_open: false,
            palette_field: None,
            palette_query: String::new(),
            palette_commands: vec![],
            palette_selected: 0,
            shortcuts_open: false,
            settings_open: false,
            settings_tab: SettingsTab::Appearance,
            password_view: None,
            confirm_dialog: None,
            loading: false,
            toast: None,
            toolbar_drag: None,
            can_jump_back: false,
            title: String::new(),
            page: 0,
            pages: 1,
            zoom: 1.0,
            tool: Tool::Hand,
            text_only_selection: false,
            shape: Default::default(),
            ink: InkSettings::default(),
            builtin_ink: InkSettings::default(),
            input_settings: GlobalInputSettings::default(),
            can_undo: false,
            can_redo: false,
            dirty: false,
            rect_corner_lock_mode: false,
            ruler_open: false,
            floating_selection: None,
            selection_style_preview: None,
            properties_inspector: None,
            properties_view: None,
            properties_scroll: ScrollHandle::new(),
            properties_anim_gen: 0,
            custom_palette: Vec::new(),
            color_picker: None,
            color_picker_anim_gen: 0,
            thumbnails: vec![],
            sidebar_scroll: UniformListScrollHandle::new(),
        }
    }

    #[test]
    fn capsules_shift_cleanly_clear_of_docked_and_edge_bar_toolbars() {
        let top = capsule_offsets(&dummy_state(true, ToolbarDock::Top, false));
        assert_eq!(top, (320.0, 16.0, 16.0));

        let bottom_float = capsule_offsets(&dummy_state(true, ToolbarDock::Bottom, false));
        assert!(bottom_float.2 > 60.0);

        let bottom_edge = capsule_offsets(&dummy_state(true, ToolbarDock::Bottom, true));
        assert!(bottom_edge.2 > 55.0);

        let left_edge = capsule_offsets(&dummy_state(true, ToolbarDock::Left, true));
        assert_eq!(left_edge.0, 320.0 + 54.0);

        let right_edge = capsule_offsets(&dummy_state(false, ToolbarDock::Right, true));
        assert_eq!(right_edge.1, 16.0 + 54.0);
    }

    #[test]
    fn command_palette_exposes_text_select_in_read_only_and_gates_lasso() {
        let mut writable = dummy_state(true, ToolbarDock::Top, false);
        writable.read_only = false;
        let w_cmds = crate::app::build_palette_commands(&writable);
        assert!(w_cmds.iter().any(|c| c.id == "tool-text-select"));
        assert!(w_cmds.iter().any(|c| c.id == "tool-lasso"));

        let mut ro = dummy_state(true, ToolbarDock::Top, false);
        ro.read_only = true;
        let ro_cmds = crate::app::build_palette_commands(&ro);
        assert!(ro_cmds.iter().any(|c| c.id == "tool-text-select"));
        assert!(!ro_cmds.iter().any(|c| c.id == "tool-lasso"));
    }
}
