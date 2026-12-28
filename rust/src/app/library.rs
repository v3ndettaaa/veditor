//! Library navigation is separate from PDF tabs. Trash only changes shelf
//! membership. It must never remove the user's file or discard an open tab.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Sort {
    #[default]
    Recent,
    Custom,
    Name,
    Pages,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Panel {
    Add,
    Sort,
    Notebook,
    Category,
    Folder(usize),
    Document(usize),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Paper {
    #[default]
    Blank,
    Ruled,
    Grid,
    Dotted,
}

#[derive(Clone, Debug)]
pub struct Category {
    pub title: String,
    pub order: usize,
    pub parent: Option<usize>,
    pub color: usize,
}

#[derive(Clone)]
pub struct Library {
    pub categories: Vec<Category>,
    pub covers: Arc<std::collections::HashMap<PathBuf, Arc<RenderImage>>>,
    pub expanded: bool,
    pub panel: Option<Panel>,
    pub sort: Sort,
    pub field: Option<Entity<TextBox>>,
    pub paper: Paper,
    pub landscape: bool,
    pub a4: bool,
    pub pages: usize,
    pub color: usize,
}
impl Default for Library {
    fn default() -> Self {
        Self {
            covers: Default::default(),
            categories: ["Work & Projects", "Study & Notes", "Important & Starred"]
                .into_iter()
                .enumerate()
                .map(|(color, name)| Category {
                    title: name.into(),
                    order: color,
                    color,
                    parent: None,
                })
                .collect(),
            expanded: false,
            panel: None,
            sort: Sort::Recent,
            field: None,
            paper: Paper::Blank,
            landscape: false,
            a4: false,
            pages: 1,
            color: 0,
        }
    }
}
impl Library {
    pub fn title(&self, filter: ShelfFilter) -> &str {
        match filter {
            ShelfFilter::Home => "Home",
            ShelfFilter::Starred => "Starred",
            ShelfFilter::Unfiled => "Unfiled",
            ShelfFilter::Trash => "Trash",
            ShelfFilter::Folder(i) => self.categories.get(i).map_or("Home", |c| c.title.as_str()),
        }
    }
}
impl ShelfFilter {
    pub fn category(self) -> Option<usize> {
        if let Self::Folder(n) = self {
            Some(n)
        } else {
            None
        }
    }
    pub fn includes(self, doc: &SessionDocSummary) -> bool {
        if doc.trashed {
            return self == Self::Trash;
        }
        match self {
            Self::Home => true,
            Self::Starred => doc.starred,
            Self::Unfiled => doc.folder.is_none(),
            Self::Trash => false,
            Self::Folder(n) => doc.folder == Some(n),
        }
    }
}

impl Editor {
    pub(crate) fn shelf_panel(
        &mut self,
        panel: Option<Panel>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let lib = &mut self.state.library;
        lib.panel = panel;
        lib.field = None;
        self.focus.focus(w, cx);
        if matches!(panel, Some(Panel::Notebook | Panel::Category)) {
            let field = cx.new(|cx| {
                let mut f = TextBox::field(
                    if panel == Some(Panel::Notebook) {
                        "Untitled Notebook"
                    } else {
                        "Category name"
                    },
                    false,
                    cx,
                );
                f.set_field_dark(self.state.dark, cx);
                f
            });
            field.read(cx).focus_handle(cx).focus(w, cx);
            lib.field = Some(field);
        }
        cx.notify()
    }

    pub(crate) fn create_shelf_item(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let lib = &mut self.state.library;
        let name = lib
            .field
            .as_ref()
            .map(|f| f.read(cx).value().trim().to_owned())
            .unwrap_or_default();
        match lib.panel {
            Some(Panel::Category) => {
                if name.is_empty() {
                    return;
                }
                lib.categories.push(Category {
                    title: name,
                    order: lib.categories.len(),
                    color: lib.color,
                    parent: self.state.shelf_filter.category(),
                });
                lib.expanded = true;
                if self.state.shelf_filter.category().is_none() {
                    self.state.shelf_filter = ShelfFilter::Home;
                }
                self.shelf_panel(None, w, cx);
            }
            Some(Panel::Notebook) => {
                let name = if name.is_empty() {
                    "Untitled Notebook"
                } else {
                    &name
                };
                let data = notebook(lib.paper, lib.landscape, lib.a4, lib.pages);
                self.open_generated(name, &data, w, cx);
            }
            _ => {}
        }
    }

    pub(crate) fn open_generated(
        &mut self,
        name: &str,
        bytes: &[u8],
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let name: String = name
            .chars()
            .filter(|c| !c.is_control() && !matches!(c, '/' | '\\'))
            .take(55)
            .collect();
        let file = format!("{}.pdf", name.trim().trim_end_matches(".pdf"));
        let result = tempfile::tempdir().and_then(|dir| {
            let path = dir.path().join(file);
            std::fs::write(&path, bytes)?;
            self.generated_docs.push(dir);
            Ok(path)
        });
        self.shelf_panel(None, w, cx);
        match result {
            Ok(path) => {
                self.queue.push_back(path);
                self.open_next(w, cx);
            }
            Err(e) => self.show_toast(format!("Could not create document: {e}"), ToastKind::Error),
        }
    }
}

// Share the same background stream between notebook pages, keeping even
// a long dotted notebook small. Only numeric data enters the PDF syntax.
fn notebook(paper: Paper, landscape: bool, a4: bool, count: usize) -> Vec<u8> {
    use std::fmt::Write;
    let (mut width, mut height) = if a4 { (595, 842) } else { (612, 792) };
    if landscape {
        std::mem::swap(&mut width, &mut height);
    }
    let mut bg = String::from("0.72 0.79 0.86 RG 0.55 0.64 0.74 rg 0.45 w\n");
    match paper {
        Paper::Blank => {}
        Paper::Ruled | Paper::Grid => {
            let step = if paper == Paper::Grid { 18 } else { 24 };
            for y in (36..height - 30).step_by(step) {
                writeln!(bg, "30 {y} m {} {y} l S", width - 30).unwrap();
            }
            if paper == Paper::Grid {
                for x in (30..width - 29).step_by(step) {
                    writeln!(bg, "{x} 36 m {x} {} l S", height - 30).unwrap();
                }
            }
        }
        Paper::Dotted => {
            for y in (36..height - 30).step_by(18) {
                for x in (30..width - 29).step_by(18) {
                    writeln!(bg, "{x} {y} 1 1 re f").unwrap();
                }
            }
        }
    }
    let count = count.clamp(1, 200);
    let kids = (4..4 + count)
        .map(|i| format!("{i} 0 R "))
        .collect::<String>();
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = vec![];
    let mut add = |s: String| {
        offsets.push(pdf.len());
        writeln!(pdf, "{} 0 obj\n{s}\nendobj", offsets.len()).unwrap();
    };
    add("<< /Type /Catalog /Pages 2 0 R >>".into());
    add(format!("<< /Type /Pages /Count {count} /Kids [{kids}] >>"));
    add(format!("<< /Length {} >>\nstream\n{bg}endstream", bg.len()));
    for _ in 0..count {
        add(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] /Resources << >> /Contents 3 0 R >>"
        ));
    }
    let xref = pdf.len();
    let size = offsets.len() + 1;
    writeln!(pdf, "xref\n0 {size}\n0000000000 65535 f ").unwrap();
    for offset in offsets {
        writeln!(pdf, "{offset:010} 00000 n ").unwrap();
    }
    writeln!(
        pdf,
        "trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    )
    .unwrap();
    pdf.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::{Paper, SessionDocSummary, ShelfFilter, notebook};
    #[test]
    fn notebooks_open_in_our_pdf_engine() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("دفتر.pdf");
        for paper in [Paper::Blank, Paper::Grid, Paper::Ruled, Paper::Dotted] {
            for (landscape, a4, size) in [(false, false, (612., 792.)), (true, true, (842., 595.))]
            {
                std::fs::write(&path, notebook(paper, landscape, a4, 3)).unwrap();
                assert_eq!(crate::pdf::Pdf::open(&path).unwrap().sizes(), &[size; 3]);
            }
        }
    }

    #[test]
    fn trashed_docs_are_only_visible_in_trash() {
        let mut doc = SessionDocSummary {
            title: "Notes".into(),
            path: "notes.pdf".into(),
            pages: 2,
            order: 1,
            opened_seq: 1,
            starred: true,
            folder: Some(0),
            trashed: true,
        };
        assert!(ShelfFilter::Trash.includes(&doc));
        for filter in [
            ShelfFilter::Home,
            ShelfFilter::Starred,
            ShelfFilter::Folder(0),
        ] {
            assert!(!filter.includes(&doc));
        }
        doc.trashed = false;
        assert!(ShelfFilter::Starred.includes(&doc));
        assert!(ShelfFilter::Folder(0).includes(&doc));
        assert!(!ShelfFilter::Unfiled.includes(&doc));
        assert!(!ShelfFilter::Trash.includes(&doc));
    }
}
