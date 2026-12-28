use super::*;

pub(super) struct Password {
    pub path: PathBuf,
    pub field: Entity<TextBox>,
    pub shown: bool,
    pub retry: bool,
}

impl Editor {
    pub(super) fn ask_password(&mut self, path: PathBuf, w: &mut Window, cx: &mut Context<Self>) {
        let retry = self.password.is_some();
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Enter PDF password…", true, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        field.read(cx).focus_handle(cx).focus(w, cx);
        self.password = Some(Password {
            path,
            field,
            shown: false,
            retry,
        });
    }

    pub(super) fn toggle_password_mask(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(p) = &mut self.password {
            p.shown = !p.shown;
            p.field
                .update(cx, |field, cx| field.set_masked(!p.shown, cx));
            p.field.read(cx).focus_handle(cx).focus(w, cx);
            cx.notify();
        }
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

    pub(super) fn password_view_state(&self, cx: &mut Context<Self>) -> Option<PasswordViewState> {
        let p = self.password.as_ref()?;
        let dark = self.state.dark;
        p.field
            .update(cx, |field, cx| field.set_field_dark(dark, cx));
        Some(PasswordViewState {
            title: bidi_isolate(&p.path.file_name().unwrap_or_default().to_string_lossy()),
            field: p.field.clone(),
            shown: p.shown,
            retry: p.retry,
        })
    }
}
