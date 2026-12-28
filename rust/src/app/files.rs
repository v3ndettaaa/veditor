use super::*;
use crate::output::{Operation, Snapshot, pages};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileCommand {
    Save,
    SaveAs,
    Print,
    Merge,
    Extract,
    Crop,
    Append,
    More,
    Delete,
    Duplicate,
    Rotate,
}

impl FileCommand {
    pub fn title(self) -> &'static str {
        match self {
            Self::Save => "Save",
            Self::SaveAs => "Save As",
            Self::Print => "Print",
            Self::Merge => "Merge",
            Self::Extract => "Extract",
            Self::Crop => "Crop",
            Self::Append => "Add page",
            Self::More => "Page options",
            Self::Delete => "Delete pages",
            Self::Duplicate => "Duplicate pages",
            Self::Rotate => "Rotate clockwise",
        }
    }
}

#[derive(Clone)]
pub struct FileDialog {
    pub command: FileCommand,
    pub page: usize,
    pub selected: Vec<usize>,
    pub input: Option<Entity<TextBox>>,
    pub error: Option<String>,
}

pub(super) struct SavedCopy {
    pub path: PathBuf,
    pub modified: std::time::SystemTime,
    pub revision: u64,
}

impl Editor {
    pub(crate) fn dismiss_file(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.state.file_dialog = None;
        self.focus.focus(w, cx);
        cx.notify();
    }

    pub(super) fn file_dialog(
        &mut self,
        command: FileCommand,
        page: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use FileCommand::*;
        if self.tab.id == 0
            || self.state.show_shelf
            || self.state.writing
            || page >= self.tab.sizes.len()
            || (self.tab.read_only && !matches!(command, SaveAs | Print | Extract | More))
        {
            return;
        }
        let selected = self
            .state
            .page_selection
            .as_ref()
            .filter(|s| !s.is_empty())
            .map(|s| s.iter().copied().collect())
            .unwrap_or_else(|| vec![page]);
        let input = match command {
            Extract => Some((
                "Pages",
                selected
                    .iter()
                    .map(|i| (i + 1).to_string())
                    .collect::<Vec<_>>()
                    .join(", "),
            )),
            Crop => Some(("Margin in points", "18".to_owned())),
            _ => None,
        }
        .map(|(label, value)| {
            let field = cx.new(|cx| {
                let mut field = TextBox::field(label, false, cx);
                field.set_field_dark(self.state.dark, cx);
                field.set_value(&value, cx);
                field
            });
            field.read(cx).focus_handle(cx).focus(w, cx);
            field
        });
        self.state.file_dialog = Some(FileDialog {
            command,
            selected,
            page,
            input,
            error: None,
        });
        if command == Save {
            self.submit_file(w, cx);
        }
    }

    pub(crate) fn submit_file(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        use FileCommand::*;
        let Some(dialog) = self.state.file_dialog.clone() else {
            return;
        };
        if self.state.writing {
            return;
        }
        let value = dialog
            .input
            .as_ref()
            .map(|f| f.read(cx).value().trim().to_owned())
            .unwrap_or_default();
        let selected = dialog.selected;
        let command = dialog.command;
        let op = match command {
            More => return,
            Extract => match pages(&value, self.tab.sizes.len()) {
                Ok(indices) => Operation::Extract(indices),
                Err(err) => {
                    self.state.file_dialog.as_mut().unwrap().error = Some(err.to_string());
                    cx.notify();
                    return;
                }
            },
            Crop => {
                let edge = selected
                    .iter()
                    .map(|&i| self.tab.sizes[i])
                    .map(|(w, h)| w.min(h))
                    .fold(f32::INFINITY, f32::min);
                let n = value.parse::<f32>().unwrap_or_default();
                if !(n > 0. && n * 2. < edge) {
                    self.state.file_dialog.as_mut().unwrap().error =
                        Some("Use a positive margin smaller than half the page.".into());
                    cx.notify();
                    return;
                }
                Operation::Crop(selected, n)
            }
            Rotate => Operation::Rotate(selected),
            Duplicate => Operation::Duplicate(selected),
            Delete => {
                let remaining: Vec<_> = (0..self.tab.sizes.len())
                    .filter(|i| selected.binary_search(i).is_err())
                    .collect();
                if remaining.is_empty() {
                    self.state.file_dialog.as_mut().unwrap().error =
                        Some("Keep at least one page.".into());
                    cx.notify();
                    return;
                }
                Operation::Extract(remaining)
            }
            Append => Operation::Append,
            _ => Operation::Copy,
        };
        let uid = self.tab.uid;
        let page_count = self.tab.sizes.len();
        let revision = self.tab.history.revision;
        let previous = self
            .tab
            .saved
            .as_ref()
            .filter(|_| command == Save)
            .map(|saved| (saved.path.clone(), saved.modified));
        let mut text = self.tab.readonly_text.clone();
        for (id, field) in &self.tab.boxes {
            text.insert(*id, field.read(cx).value().to_owned());
        }
        let snapshot = Snapshot {
            path: self.tab.path.clone(),
            sizes: self.tab.sizes.clone(),
            edits: self.tab.history.edits.clone(),
            text,
            modified: self.tab.modified,
        };
        let visible_path = self
            .tab
            .saved
            .as_ref()
            .map_or(&self.tab.path, |saved| &saved.path);
        let stem = visible_path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy();
        let suffix = match command {
            Extract => "extracted",
            Merge => "merged",
            Crop => "cropped",
            _ => "edited",
        };
        let filename = format!("{stem}-{suffix}.pdf");
        let dir = visible_path
            .parent()
            .filter(|p| !self.generated_docs.iter().any(|d| d.path() == *p))
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("."));
        self.dismiss_file(w, cx);
        self.state.writing = true;
        let picker = (command == Merge).then(|| {
            cx.prompt_for_paths(PathPromptOptions {
                files: true,
                directories: false,
                multiple: true,
                prompt: Some("Select PDFs to append".into()),
            })
        });
        cx.spawn_in(w, async move |this, cx| {
            let result: anyhow::Result<Option<PathBuf>> = async {
                let operation = if let Some(rx) = picker {
                    let Some(paths) = rx.await?? else {
                        return Ok(None);
                    };
                    if paths.is_empty() {
                        return Ok(None);
                    }
                    Operation::Merge(paths)
                } else {
                    op
                };
                let print = command == Print;
                let dest = if let Some((path, stamp)) = previous {
                    Some((path, Some(stamp)))
                } else if print {
                    None
                } else {
                    let rx = this
                        .update_in(cx, |_, _, cx| cx.prompt_for_new_path(&dir, Some(&filename)))?;
                    let Some(mut path) = rx.await?? else {
                        return Ok(None);
                    };
                    if path.extension().is_none() {
                        path.set_extension("pdf");
                    }
                    anyhow::ensure!(
                        path.extension()
                            .is_some_and(|s| s.eq_ignore_ascii_case("pdf")),
                        "Choose a .pdf filename"
                    );
                    Some((path, None))
                };
                cx.background_executor()
                    .spawn(async move {
                        if let Some((path, stamp)) = dest {
                            snapshot.save(operation, &path, stamp)?;
                            Ok(Some(path))
                        } else {
                            let temp = tempfile::tempdir()?;
                            let path = temp.path().join("veditor.pdf");
                            snapshot.write(operation, &path)?;
                            let output = std::process::Command::new("lp")
                                .arg("--")
                                .arg(path)
                                .output()?;
                            anyhow::ensure!(
                                output.status.success(),
                                "{}",
                                String::from_utf8_lossy(&output.stderr).trim()
                            );
                            Ok(Some(PathBuf::new()))
                        }
                    })
                    .await
            }
            .await;
            let _ = this.update_in(cx, |e, w, cx| {
                e.state.writing = false;
                match result {
                    Ok(None) => {}
                    Ok(Some(_)) if command == Print => {
                        e.show_toast("Sent to the default printer", ToastKind::Success)
                    }
                    Ok(Some(path)) => {
                        e.show_toast(format!("Saved {}", path.display()), ToastKind::Success);
                        if matches!(command, Save | SaveAs) {
                            let path = super::tabs::canonical_path(path);
                            e.record_session_doc(&path, page_count);
                            Arc::make_mut(&mut e.state.library.covers).remove(&path);
                            if let Some(tab) = std::iter::once(&mut e.tab)
                                .chain(e.others.iter_mut())
                                .find(|t| t.uid == uid && !t.read_only)
                                && let Ok(modified) =
                                    std::fs::metadata(&path).and_then(|m| m.modified())
                            {
                                tab.saved = Some(SavedCopy {
                                    path,
                                    modified,
                                    revision,
                                });
                            }
                        } else {
                            e.queue.push_back(path);
                            e.open_next(w, cx);
                        }
                    }
                    Err(err) => e.show_toast(
                        format!("{} failed: {err}", command.title()),
                        ToastKind::Error,
                    ),
                }
                cx.notify();
            });
        })
        .detach();
    }
}
