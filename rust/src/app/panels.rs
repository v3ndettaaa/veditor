use super::*;
use std::ops::Range;

pub(super) struct Password {
    path: PathBuf,
    field: Entity<TextBox>,
    shown: bool,
    retry: bool,
}

fn button(
    label: &'static str,
    cx: &mut Context<Editor>,
    action: impl Fn(&mut Editor, &mut Window, &mut Context<Editor>) + 'static,
) -> impl IntoElement {
    div()
        .id(label)
        .px_2()
        .py_1()
        .bg(rgb(0xf6df34))
        .text_color(black())
        .font_weight(FontWeight::BOLD)
        .border_2()
        .border_color(black())
        .rounded_md()
        .cursor_pointer()
        .hover(|s| s.bg(rgb(0xffec80)))
        .on_click(cx.listener(move |this, _, w, cx| action(this, w, cx)))
        .child(label)
}

impl Editor {
    pub(super) fn ask_password(&mut self, path: PathBuf, w: &mut Window, cx: &mut Context<Self>) {
        let retry = self.password.is_some();
        let field = cx.new(|cx| TextBox::field("Password", true, cx));
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.password = Some(Password {
            path,
            field,
            shown: false,
            retry,
        });
    }

    pub(super) fn cancel_password(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.renderer.loading {
            return;
        }
        self.password = None;
        self.focus.focus(w, cx);
        self.open_next(w, cx);
        cx.notify();
    }

    pub(super) fn unlock(&mut self, cx: &mut Context<Self>) {
        if let Some(p) = &self.password
            && !self.renderer.loading
        {
            self.renderer
                .open(p.path.clone(), p.field.read(cx).value().into());
            cx.notify();
        }
    }

    pub(super) fn password_dialog(&self, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.password.as_ref()?;
        let title = bidi_isolate(&p.path.file_name().unwrap_or_default().to_string_lossy());
        Some(
            div()
                .absolute()
                .inset_0()
                .occlude()
                .bg(rgba(0x111621a8))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .w(px(310.))
                        .p_5()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .rounded_lg()
                        .border_2()
                        .border_color(black())
                        .bg(rgb(0xfffcf0))
                        .text_color(black())
                        .child(div().font_weight(FontWeight::BOLD).child("Unlock PDF"))
                        .child(div().truncate().child(title))
                        .child(p.field.clone())
                        .when(p.retry, |el| {
                            el.child(
                                div()
                                    .text_color(rgb(0xb12f24))
                                    .child("Incorrect password. Try again."),
                            )
                        })
                        .child(
                            div()
                                .flex()
                                .justify_between()
                                .child(button(
                                    if p.shown { "Hide" } else { "Show" },
                                    cx,
                                    |this, w, cx| {
                                        if let Some(p) = &mut this.password {
                                            p.shown = !p.shown;
                                            p.field.update(cx, |field, cx| {
                                                field.set_masked(!p.shown, cx)
                                            });
                                            p.field.read(cx).focus_handle(cx).focus(w, cx);
                                            cx.notify();
                                        }
                                    },
                                ))
                                .child(button("Cancel", cx, Self::cancel_password))
                                .child(button("Unlock", cx, |this, _, cx| this.unlock(cx))),
                        ),
                ),
        )
    }

    pub(super) fn reading_panel(&self, cx: &mut Context<Self>) -> Option<Div> {
        if !self.state.sidebar || (!self.outline_open && self.search.is_none()) {
            return None;
        }
        let dark = self.state.dark;
        let panel = div()
            .absolute()
            .top(px(48.))
            .bottom_0()
            .left_0()
            .w(px(304.))
            .occlude()
            .border_r_2()
            .border_color(black())
            .bg(rgb(if dark { 0x474f61 } else { 0xfffcf0 }))
            .text_color(if dark { white() } else { black() })
            .text_sm()
            .p_4()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .child(if self.outline_open {
                                "Outline"
                            } else {
                                "Search"
                            }),
                    )
                    .child(button("Pages", cx, |this, w, cx| {
                        this.reset_panel();
                        this.focus.focus(w, cx);
                        cx.notify();
                    })),
            );
        if let Some(s) = &self.search {
            let count = s.hits.len();
            let status = if s.query.is_empty() {
                "".to_string()
            } else if count == renderer::MAX_HITS {
                format!("{} of {count}+", s.current + 1)
            } else if s.next < self.tab.sizes.len() {
                format!("Searching… {count}")
            } else if count == 0 {
                "No matches".into()
            } else {
                format!("{} of {count}", s.current + 1)
            };
            let rows = uniform_list(
                "matches",
                count,
                cx.processor(|this, range: Range<usize>, _, cx| {
                    let Some(s) = &this.search else {
                        return vec![];
                    };
                    range
                        .filter_map(|i| {
                            let (page, hit) = s.hits.get(i)?;
                            Some(
                                div()
                                    .id(("match", i))
                                    .h(px(58.))
                                    .rounded_md()
                                    .p_1()
                                    .cursor_pointer()
                                    .overflow_hidden()
                                    .when(i == s.current, |row| {
                                        row.bg(rgb(0xf6df34)).text_color(black())
                                    })
                                    .hover(|row| row.bg(rgb(0xfce886)).text_color(black()))
                                    .child(
                                        div()
                                            .font_weight(FontWeight::BOLD)
                                            .child(format!("Page {}", page + 1)),
                                    )
                                    .child(div().truncate().child(bidi_isolate(&hit.text)))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.show_match(i);
                                        cx.notify();
                                    })),
                            )
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .track_scroll(&s.scroll)
            .size_full();
            Some(
                panel
                    .child(s.field.clone())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(status)
                            .child(button("Prev", cx, |this, _, cx| {
                                this.step_match(true);
                                cx.notify();
                            }))
                            .child(button("Next", cx, |this, _, cx| {
                                this.step_match(false);
                                cx.notify();
                            })),
                    )
                    .when(s.skipped > 0, |el| {
                        el.child(format!("Pages skipped: {}", s.skipped))
                    })
                    .child(div().flex_1().min_h_0().child(rows)),
            )
        } else {
            let mut hidden = None;
            let mut visible = Vec::new();
            for (i, entry) in self.tab.outline.iter().enumerate() {
                if hidden.is_some_and(|depth| entry.depth > depth) {
                    continue;
                }
                visible.push(i);
                hidden = self.collapsed.contains(&i).then_some(entry.depth);
            }
            if visible.is_empty() {
                return Some(panel.child("This PDF has no outline."));
            }
            let rows = uniform_list(
                "outline",
                visible.len(),
                cx.processor(move |this, range: Range<usize>, _, cx| {
                    range
                        .filter_map(|row| {
                            let i = *visible.get(row)?;
                            let entry = this.tab.outline.get(i)?;
                            let branch = this
                                .tab
                                .outline
                                .get(i + 1)
                                .is_some_and(|next| next.depth > entry.depth);
                            let mut item = div()
                                .flex()
                                .items_center()
                                .h(px(36.))
                                .gap_1()
                                .pl(px(14. * entry.depth.min(8) as f32));
                            if branch {
                                item = item.child(
                                    div()
                                        .id(("branch", i))
                                        .w(px(22.))
                                        .cursor_pointer()
                                        .child(if this.collapsed.contains(&i) {
                                            "+"
                                        } else {
                                            "−"
                                        })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if !this.collapsed.remove(&i) {
                                                this.collapsed.insert(i);
                                            }
                                            cx.notify();
                                        })),
                                );
                            }
                            let target = entry.target.clone();
                            Some(
                                item.child(
                                    div()
                                        .id(("entry", i))
                                        .truncate()
                                        .flex_1()
                                        .child(bidi_isolate(&entry.title))
                                        .when_some(target, |el, target| {
                                            el.cursor_pointer().hover(|e| e.underline()).on_click(
                                                cx.listener(move |this, _, w, cx| {
                                                    this.navigate(target.clone(), w, cx)
                                                }),
                                            )
                                        }),
                                ),
                            )
                        })
                        .collect::<Vec<_>>()
                }),
            )
            .size_full();
            Some(panel.child(div().flex_1().min_h_0().child(rows)))
        }
    }
}
