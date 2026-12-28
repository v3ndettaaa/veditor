//! Native GPUI right-click context menu for canvas annotations (`Phase 5.1`),
//! matching `main:src/ui/components/context-menu.ts` for supported actions.
//!
//! Only real, wired actions are rendered (Cut, Copy, Duplicate, Bring to front,
//! Send to back, Properties, Delete, Paste when clipboard content is available,
//! and Select all on page on empty canvas); unsupported features are
//! intentionally omitted to avoid dead controls.

use crate::app::{Action, AnnotationContextMenu, Editor, State};
use gpui::prelude::*;
use gpui::{AnyElement, Context, FontWeight, MouseButton, anchored, deferred, div, point, px};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AnnotationMenuEntry {
    Cut,
    Copy,
    Duplicate,
    BringToFront,
    SendToBack,
    Properties,
    Delete { count: usize },
    Paste { label: String },
    SelectAllOnPage { disabled: bool },
    Separator,
}

/// Builds the ordered context-menu entries for `selected_count` selected
/// annotations, `page_selectable_count` annotations on the target page,
/// and an optional `paste_label`.
pub(crate) fn build_annotation_menu_entries(
    selected_count: usize,
    page_selectable_count: usize,
    paste_label: Option<&str>,
) -> Vec<AnnotationMenuEntry> {
    let mut entries = Vec::new();
    let paste = paste_label.filter(|l| !l.trim().is_empty());
    if selected_count > 0 {
        entries.push(AnnotationMenuEntry::Cut);
        entries.push(AnnotationMenuEntry::Copy);
        entries.push(AnnotationMenuEntry::Duplicate);
        entries.push(AnnotationMenuEntry::Separator);
        entries.push(AnnotationMenuEntry::BringToFront);
        entries.push(AnnotationMenuEntry::SendToBack);
        entries.push(AnnotationMenuEntry::Separator);
        entries.push(AnnotationMenuEntry::Properties);
        entries.push(AnnotationMenuEntry::Delete {
            count: selected_count,
        });
        if let Some(label) = paste {
            entries.push(AnnotationMenuEntry::Separator);
            entries.push(AnnotationMenuEntry::Paste {
                label: label.to_owned(),
            });
        }
    } else {
        if let Some(label) = paste {
            entries.push(AnnotationMenuEntry::Paste {
                label: label.to_owned(),
            });
            entries.push(AnnotationMenuEntry::Separator);
        }
        entries.push(AnnotationMenuEntry::SelectAllOnPage {
            disabled: page_selectable_count == 0,
        });
    }
    entries
}

/// Renders the full-window dismiss shield + anchored Neo-Brutalist context menu
/// for `menu`. Returns `None` when no actionable entries exist.
pub fn render(
    state: &State,
    menu: &AnnotationContextMenu,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Option<AnyElement> {
    let entries = build_annotation_menu_entries(
        menu.selected_count,
        menu.page_selectable_count,
        menu.paste_label.as_deref(),
    );
    if entries.is_empty() {
        return None;
    }

    let shield = div()
        .id("annotation-context-menu-backdrop")
        .w(px(state.window_width.max(1.0)))
        .h(px(state.window_height.max(1.0)))
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissOverlays, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissOverlays, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Middle,
            cx.listener(|editor, _ev, window, cx| {
                cx.stop_propagation();
                editor.act(Action::DismissOverlays, window, cx);
            }),
        )
        .on_scroll(cx.listener(|editor, _ev, window, cx| {
            cx.stop_propagation();
            editor.act(Action::DismissOverlays, window, cx);
        }));

    let backdrop = deferred(anchored().position(point(px(0.0), px(0.0))).child(shield))
        .with_priority(22)
        .into_any_element();

    let tab_uid = menu.tab_uid;
    let page = menu.page;
    let revision = menu.revision;
    let px_pt = menu.page_point.x;
    let py_pt = menu.page_point.y;

    let mut card = div()
        .id("annotation-context-menu")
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
        .occlude();

    for entry in entries {
        match entry {
            AnnotationMenuEntry::Separator => {
                card = card.child(
                    div()
                        .my(px(2.0))
                        .h(px(2.0))
                        .w_full()
                        .bg(p.ink)
                        .opacity(0.22),
                );
            }
            AnnotationMenuEntry::Cut => {
                card = card.child(menu_row(
                    "annot-ctx-cut",
                    Icon::Cut,
                    "Cut".to_owned(),
                    Some("Ctrl+X"),
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CutSelection, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::Copy => {
                card = card.child(menu_row(
                    "annot-ctx-copy",
                    Icon::Copy,
                    "Copy".to_owned(),
                    Some("Ctrl+C"),
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::CopySelection, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::Duplicate => {
                card = card.child(menu_row(
                    "annot-ctx-duplicate",
                    Icon::Plus,
                    "Duplicate".to_owned(),
                    Some("Ctrl+D"),
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::DuplicateSelection, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::BringToFront => {
                card = card.child(menu_row(
                    "annot-ctx-front",
                    Icon::ArrowUp,
                    "Bring to front".to_owned(),
                    None,
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::BringSelectionToFront, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::SendToBack => {
                card = card.child(menu_row(
                    "annot-ctx-back",
                    Icon::ArrowDown,
                    "Send to back".to_owned(),
                    None,
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::SendSelectionToBack, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::Properties => {
                card = card.child(menu_row(
                    "annot-ctx-properties",
                    Icon::SlidersHorizontal,
                    "Properties".to_owned(),
                    None,
                    false,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::OpenPropertiesInspector, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::Delete { count } => {
                let label = if count > 1 {
                    format!("Delete {count} items")
                } else {
                    "Delete".to_owned()
                };
                card = card.child(menu_row(
                    "annot-ctx-delete",
                    Icon::Trash2,
                    label,
                    Some("Del"),
                    true,
                    p,
                    cx.listener(|editor, _ev, window, cx| {
                        editor.act(Action::DeleteSelection, window, cx);
                    }),
                ));
            }
            AnnotationMenuEntry::Paste { label } => {
                card = card.child(menu_row(
                    "annot-ctx-paste",
                    Icon::Clipboard,
                    label,
                    Some("Ctrl+V"),
                    false,
                    p,
                    cx.listener(move |editor, _ev, window, cx| {
                        editor.act(
                            Action::PasteClipboardAt {
                                tab_uid,
                                page,
                                x: px_pt,
                                y: py_pt,
                            },
                            window,
                            cx,
                        );
                    }),
                ));
            }
            AnnotationMenuEntry::SelectAllOnPage { disabled } => {
                if disabled {
                    card = card.child(disabled_menu_row(
                        "annot-ctx-select-all",
                        Icon::SelectPointer,
                        "Select all on page".to_owned(),
                        Some("Ctrl+A"),
                        p,
                    ));
                } else {
                    card = card.child(menu_row(
                        "annot-ctx-select-all",
                        Icon::SelectPointer,
                        "Select all on page".to_owned(),
                        Some("Ctrl+A"),
                        false,
                        p,
                        cx.listener(move |editor, _ev, window, cx| {
                            editor.act(
                                Action::SelectAllOnPage {
                                    tab_uid,
                                    page,
                                    revision,
                                },
                                window,
                                cx,
                            );
                        }),
                    ));
                }
            }
        }
    }

    let menu_el = deferred(
        anchored()
            .position(point(px(menu.x), px(menu.y)))
            .snap_to_window_with_margin(px(8.0))
            .child(card),
    )
    .with_priority(23)
    .into_any_element();

    Some(div().child(backdrop).child(menu_el).into_any_element())
}

fn menu_row(
    id: &'static str,
    which: Icon,
    label: String,
    shortcut: Option<&'static str>,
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

    let hover_bg = if danger { p.tile_4 } else { p.surface_hover };
    let hover_fg = if danger { p.tile_ink } else { p.text_primary };

    div()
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
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg).text_color(hover_fg).border_color(p.ink))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(on_click)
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
        )
        .when_some(shortcut, |el, key| {
            el.child(
                div()
                    .flex_shrink_0()
                    .font_family(FONT_MONO)
                    .text_size(px(10.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(p.text_muted)
                    .child(key),
            )
        })
}

fn disabled_menu_row(
    id: &'static str,
    which: Icon,
    label: String,
    shortcut: Option<&'static str>,
    p: Palette,
) -> impl IntoElement {
    div()
        .id(id)
        .h(px(30.0))
        .px(px(8.0))
        .rounded(px(8.0))
        .border_2()
        .border_color(gpui::transparent_black())
        .text_color(p.text_muted)
        .opacity(0.45)
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .cursor_not_allowed()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(icon(which, 13.5, p.text_muted))
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .truncate()
                .font_family(FONT_MONO)
                .text_size(px(11.5))
                .font_weight(FontWeight::SEMIBOLD)
                .child(label),
        )
        .when_some(shortcut, |el, key| {
            el.child(
                div()
                    .flex_shrink_0()
                    .font_family(FONT_MONO)
                    .text_size(px(10.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(p.text_muted)
                    .child(key),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::{AnnotationMenuEntry, build_annotation_menu_entries};

    #[test]
    fn selection_entries_match_supported_main_actions_without_dead_controls() {
        let single = build_annotation_menu_entries(1, 2, None);
        assert_eq!(
            single,
            vec![
                AnnotationMenuEntry::Cut,
                AnnotationMenuEntry::Copy,
                AnnotationMenuEntry::Duplicate,
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::BringToFront,
                AnnotationMenuEntry::SendToBack,
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::Properties,
                AnnotationMenuEntry::Delete { count: 1 },
            ]
        );

        let multi_with_paste = build_annotation_menu_entries(3, 3, Some("Paste 2 items"));
        assert_eq!(
            multi_with_paste,
            vec![
                AnnotationMenuEntry::Cut,
                AnnotationMenuEntry::Copy,
                AnnotationMenuEntry::Duplicate,
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::BringToFront,
                AnnotationMenuEntry::SendToBack,
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::Properties,
                AnnotationMenuEntry::Delete { count: 3 },
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::Paste {
                    label: "Paste 2 items".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn empty_area_menu_includes_select_all_on_page_even_without_clipboard() {
        assert_eq!(
            build_annotation_menu_entries(0, 0, None),
            vec![AnnotationMenuEntry::SelectAllOnPage { disabled: true }]
        );
        assert_eq!(
            build_annotation_menu_entries(0, 0, Some("   ")),
            vec![AnnotationMenuEntry::SelectAllOnPage { disabled: true }]
        );
        assert_eq!(
            build_annotation_menu_entries(0, 3, None),
            vec![AnnotationMenuEntry::SelectAllOnPage { disabled: false }]
        );
        assert_eq!(
            build_annotation_menu_entries(0, 0, Some("Paste text")),
            vec![
                AnnotationMenuEntry::Paste {
                    label: "Paste text".to_owned(),
                },
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::SelectAllOnPage { disabled: true },
            ]
        );
        assert_eq!(
            build_annotation_menu_entries(0, 2, Some("Paste 2 items")),
            vec![
                AnnotationMenuEntry::Paste {
                    label: "Paste 2 items".to_owned(),
                },
                AnnotationMenuEntry::Separator,
                AnnotationMenuEntry::SelectAllOnPage { disabled: false },
            ]
        );
    }
}
