use super::{
    icons::{Icon, icon},
    theme::{FONT_MONO, Palette},
    widgets::{lift, with_nb_entrance},
};
use crate::app::{Action, Editor, FileCommand as Cmd, State};
use gpui::{prelude::*, *};

fn glyph(cmd: Cmd) -> Icon {
    match cmd {
        Cmd::Delete => Icon::Trash2,
        Cmd::Merge => Icon::Merge,
        Cmd::Extract => Icon::Extract,
        Cmd::Crop => Icon::Crop,
        Cmd::Append => Icon::Plus,
        Cmd::Save => Icon::Save,
        Cmd::SaveAs => Icon::Files,
        Cmd::Print => Icon::Printer,
        Cmd::Rotate => Icon::Rotate,
        Cmd::Duplicate => Icon::Copy,
        Cmd::More => Icon::File,
    }
}

pub(super) fn header(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let compact = state.window_width < 980.;
    let page = state.page;
    let h = state.ui.metrics().control_h;
    let mut group = div()
        .flex()
        .items_center()
        .rounded(px(9.))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_sm())
        .overflow_hidden();
    for cmd in [Cmd::Save, Cmd::SaveAs] {
        if state.read_only && cmd == Cmd::Save {
            continue;
        }
        let enabled = !state.writing && (cmd != Cmd::Save || state.dirty);
        group = group.child(
            div()
                .id(cmd.title())
                .h(px(h - 4.))
                .px(px(if compact { 7. } else { 11. }))
                .flex()
                .items_center()
                .gap(px(6.))
                .when(cmd == Cmd::Save, |s| s.border_r_2().border_color(p.ink))
                .when(!enabled, |s| s.opacity(0.45).cursor_not_allowed())
                .when(enabled, |s| {
                    s.cursor_pointer()
                        .hover(move |s| s.bg(p.tile_2).text_color(p.tile_ink))
                        .on_click(
                            cx.listener(move |e, _, w, cx| e.act(Action::File(cmd, page), w, cx)),
                        )
                })
                .child(icon(glyph(cmd), 14., p.text_primary))
                .when(!compact, |s| {
                    s.font_family(FONT_MONO)
                        .text_size(px(11.5))
                        .font_weight(FontWeight::BOLD)
                        .child(cmd.title())
                }),
        );
    }
    let print = div()
        .id("print")
        .size(px(h))
        .rounded(px(9.))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2))
        .on_click(cx.listener(move |e, _, w, cx| e.act(Action::File(Cmd::Print, page), w, cx)))
        .child(icon(Icon::Printer, 16., p.text_primary));
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .when(!state.read_only, |s| s.child(group))
        .child(lift(print, "print-lift", p))
        .child(
            div()
                .h(px(20.))
                .w(px(2.))
                .mx(px(3.))
                .bg(p.ink)
                .opacity(0.45),
        )
}

pub(super) fn page_actions(state: &State, p: Palette, cx: &mut Context<Editor>) -> Div {
    let page = state.page;
    div()
        .flex()
        .items_center()
        .gap(px(6.))
        .children([Cmd::Merge, Cmd::Extract, Cmd::Crop].map(|cmd| {
            let button = div()
                .id(cmd.title())
                .flex_1()
                .h(px(34.))
                .flex()
                .items_center()
                .justify_center()
                .gap(px(5.))
                .rounded(px(9.))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .font_family(FONT_MONO)
                .text_size(px(11.))
                .font_weight(FontWeight::BOLD)
                .cursor_pointer()
                .hover(move |s| s.bg(p.surface_hover))
                .on_click(cx.listener(move |e, _, w, cx| e.act(Action::File(cmd, page), w, cx)))
                .child(icon(glyph(cmd), 14., p.text_primary))
                .child(cmd.title());
            lift(
                button,
                SharedString::from(format!("lift-{}", cmd.title())),
                p,
            )
        }))
}

pub(super) fn dialog(state: &State, p: Palette, cx: &mut Context<Editor>) -> Option<AnyElement> {
    let dlg = state.file_dialog.as_ref()?;
    let cmd = dlg.command;
    let page = dlg.page;
    let n = page + 1;
    let target = if dlg.selected.len() == 1 {
        format!("page {}", dlg.selected[0] + 1)
    } else {
        format!("{} selected pages", dlg.selected.len())
    };
    let note = match cmd {
        Cmd::Delete => format!("Save a new PDF without {target}. The original document will be unchanged."),
        Cmd::Save | Cmd::SaveAs => "Save a new PDF with your edits. Ink and shapes are flattened. Text boxes become images.".to_string(),
        Cmd::Print => "Print all pages with your edits on the default system printer?".into(),
        Cmd::Extract => "Enter pages or ranges, for example 1, 3-5. The new PDF opens in a separate tab.".into(),
        Cmd::Crop => format!("Trim each edge of {target} by this many PDF points. Cropping hides content without removing it."),
        Cmd::Append => "Add a blank page matching the last page. Save and open the result as a new PDF.".into(),
        Cmd::Rotate => format!("Rotate {target} by 90° and open a new PDF."),
        Cmd::Duplicate => format!("Duplicate {target} and open a new PDF."),
        Cmd::Merge => "Choose the PDFs to append to this document, then choose a new filename.".into(),
        Cmd::More => format!("Page {n}"),
    };
    let mut body = div()
        .id("file-body")
        .occlude()
        .w(px(430.))
        .max_w_full()
        .flex()
        .flex_col()
        .gap(px(16.))
        .p(px(20.))
        .rounded(px(16.))
        .border_2()
        .border_color(p.ink)
        .shadow(p.shadow_card())
        .bg(p.surface)
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.))
                .font_family(FONT_MONO)
                .font_weight(FontWeight::BOLD)
                .child(icon(glyph(cmd), 19., p.text_primary))
                .child(cmd.title())
                .child(div().flex_1())
                .child(
                    div()
                        .id("file-cancel")
                        .cursor_pointer()
                        .on_click(cx.listener(|e, _, w, cx| e.dismiss_file(w, cx)))
                        .child(icon(Icon::X, 16., p.text_primary)),
                ),
        )
        .child(
            div()
                .text_size(px(13.))
                .text_color(p.text_secondary)
                .child(note),
        )
        .when_some(dlg.input.clone(), |s, field| s.child(field))
        .when_some(dlg.error.clone(), |s, msg| {
            s.child(
                div()
                    .text_color(rgb(0xe23f49))
                    .text_size(px(12.))
                    .child(msg),
            )
        });
    if cmd == Cmd::More {
        for action in [Cmd::Extract, Cmd::Crop, Cmd::Rotate, Cmd::Duplicate] {
            if state.read_only && action != Cmd::Extract {
                continue;
            }
            body = body.child(
                div()
                    .id(action.title())
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .rounded(px(8.))
                    .p(px(6.))
                    .hover(move |s| s.bg(p.surface_hover))
                    .cursor_pointer()
                    .text_size(px(14.))
                    .on_click(
                        cx.listener(move |e, _, w, cx| e.act(Action::File(action, page), w, cx)),
                    )
                    .child(icon(glyph(action), 16., p.text_primary))
                    .child(action.title()),
            );
        }
    } else {
        body = body.child(
            div()
                .flex()
                .justify_end()
                .items_center()
                .gap(px(20.))
                .text_size(px(13.))
                .child(
                    div()
                        .id("cancel-file")
                        .cursor_pointer()
                        .on_click(cx.listener(|e, _, w, cx| e.dismiss_file(w, cx)))
                        .child("Cancel"),
                )
                .child(
                    div()
                        .id("submit-file")
                        .cursor_pointer()
                        .border_2()
                        .border_color(p.ink)
                        .shadow(p.shadow_ctrl_sm())
                        .rounded(px(9.))
                        .bg(p.tile_5)
                        .text_color(p.tile_ink)
                        .font_family(FONT_MONO)
                        .font_weight(FontWeight::BOLD)
                        .px(px(14.))
                        .py(px(8.))
                        .on_click(cx.listener(|e, _, w, cx| e.submit_file(w, cx)))
                        .child(match cmd {
                            Cmd::Print => "Print",
                            Cmd::Merge => "Choose PDFs",
                            _ => "Save PDF",
                        }),
                ),
        );
    }
    Some(
        div()
            .absolute()
            .inset_0()
            .size_full()
            .occlude()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgba(0x0e162299))
            .child(
                div()
                    .id("file-dismiss")
                    .absolute()
                    .size_full()
                    .inset_0()
                    .on_click(cx.listener(|e, _, w, cx| e.dismiss_file(w, cx))),
            )
            .child(with_nb_entrance(
                body,
                "file-enter",
                state.ui.reduced_motion,
                8.,
            ))
            .into_any_element(),
    )
}
