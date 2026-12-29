use crate::pdf::navigation::{Target, sanitize_external_uri};

#[derive(Clone, Debug, PartialEq)]
pub enum CardKind {
    Text,
    Note { collapsed: bool, author: String },
    Link { target: Target, style: usize },
}

#[derive(Clone, Debug)]
pub struct Card {
    pub ink: Vec<std::sync::Arc<crate::ink::Stroke>>,
    pub kind: CardKind,
    pub body: String,
    pub color: u32,
    pub paper: Option<u32>,
    pub family: usize,
    pub list: usize,
    pub border: bool,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub align: usize,
    pub font: f32,
    pub width: f32,
    pub height: f32,
}
impl Default for Card {
    fn default() -> Self {
        Self {
            ink: vec![],
            kind: CardKind::Text,
            body: String::new(),
            color: 0x111827,
            paper: None,
            family: 0,
            list: 0,
            border: false,
            bold: false,
            italic: false,
            underline: false,
            align: 0,
            font: 16.,
            width: 320.,
            height: 38.,
        }
    }
}
impl Card {
    pub const PAPERS: [(u32, u32); 6] = [
        (0xfef08a, 0x3b2f1e),
        (0xfde68a, 0x3b2f1e),
        (0xbbf7d0, 0x14532d),
        (0xbae6fd, 0x0c4a6e),
        (0xfbcfe8, 0x701a75),
        (0xddd6fe, 0x3b0764),
    ];
    pub fn note() -> Self {
        Self {
            kind: CardKind::Note {
                collapsed: false,
                author: String::new(),
            },
            width: 210.,
            height: 210.,
            paper: Some(Self::PAPERS[0].0),
            color: Self::PAPERS[0].1,
            ..Self::default()
        }
    }
    pub fn link(page: usize) -> Self {
        Self {
            kind: CardKind::Link {
                target: Target::Internal { page, y: 0. },
                style: 0,
            },
            width: 180.,
            color: 0x2563eb,
            align: 2,
            bold: true,
            ..Self::default()
        }
    }
    pub fn label(&self) -> &'static str {
        match self.kind {
            CardKind::Text => "Text box",
            CardKind::Note { .. } => "Sticky note",
            CardKind::Link { .. } => "Link",
        }
    }
    pub fn size(card: Option<&Self>) -> (f32, f32) {
        match card {
            None => (
                super::selection::TEXT_BOX_WIDTH,
                super::selection::TEXT_BOX_HEIGHT,
            ),
            Some(c) if c.collapsed() => (38., 38.),
            Some(c) => (c.width, c.height),
        }
    }
    pub fn collapsed(&self) -> bool {
        matches!(
            self.kind,
            CardKind::Note {
                collapsed: true,
                ..
            }
        )
    }
    pub fn destination(raw: &str, count: usize) -> Option<Target> {
        let s = raw.trim();
        if let Ok(n) = s.parse::<usize>() {
            return (1..=count)
                .contains(&n)
                .then(|| Target::Internal { page: n - 1, y: 0. });
        }
        sanitize_external_uri(s.as_bytes()).map(Target::External)
    }
    pub fn display(&self) -> String {
        let body = if self.list == 0 || self.collapsed() {
            self.body.clone()
        } else {
            self.body
                .split('\n')
                .enumerate()
                .map(|(i, s)| {
                    if self.list == 1 {
                        format!("• {s}")
                    } else {
                        format!("{}. {s}", i + 1)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        match &self.kind {
            CardKind::Note {
                collapsed: true, ..
            } => "≡".into(),
            CardKind::Note { author, .. } if !author.trim().is_empty() => {
                format!("{body}\n\n— {author}")
            }
            _ => body,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{Edit, History, selection::edit_bounds};
    use crate::text::engine::card_raster;
    #[test]
    fn type_styles_and_signature_change_the_rendered_pixels() {
        let base = Card {
            body: "Hello سلام".into(),
            ..Default::default()
        };
        let pixels = |card: &Card| card_raster(card, 2., false).1;
        let plain = pixels(&base);
        for (label, c) in [
            (
                "bold",
                Card {
                    bold: true,
                    ..base.clone()
                },
            ),
            (
                "italic",
                Card {
                    italic: true,
                    ..base.clone()
                },
            ),
            (
                "underline",
                Card {
                    underline: true,
                    ..base.clone()
                },
            ),
            (
                "mono",
                Card {
                    family: 2,
                    ..base.clone()
                },
            ),
            (
                "vazir",
                Card {
                    family: 1,
                    ..base.clone()
                },
            ),
            (
                "border",
                Card {
                    border: true,
                    ..base.clone()
                },
            ),
        ] {
            assert!(pixels(&c) != plain, "{label} has no effect")
        }
        let mut note = Card::note();
        note.list = 2;
        note.body = "اول\nSecond".into();
        if let CardKind::Note { author, .. } = &mut note.kind {
            *author = "Veditor".into()
        }
        assert!(note.display().starts_with("1. اول\n2. Second"));
        let data = pixels(&note);
        assert!(
            data.as_chunks::<4>()
                .0
                .iter()
                .skip(360 * 420)
                .any(|p| p[2] < 120 && p[3] > 0)
        );
    }

    #[test]
    fn link_input_rejects_unsafe_schemes_and_out_of_range_pages() {
        for s in [
            "0",
            "4",
            "-1",
            "file:///tmp",
            "javascript:alert(0)",
            "https://",
            "data:text/html",
            "",
        ] {
            assert!(Card::destination(s, 3).is_none(), "{s}")
        }
        assert_eq!(
            Card::destination(" 3 ", 3),
            Some(Target::Internal { page: 2, y: 0. })
        );
        for url in ["https://example.org/a", "mailto:me@example.org"] {
            assert_eq!(
                Card::destination(url, 3),
                Some(Target::External(url.into()))
            )
        }
    }
    #[test]
    fn note_size_and_content_survive_clone_collapse_and_undo() {
        let mut h = History::default();
        let mut c = Card::note();
        c.body = "فارسی\nEnglish".into();
        h.push(Edit::Text {
            id: 9,
            page: 0,
            card: Some(c.clone().into()),
            locked: false,
            rotation: 0.,
            x: 5.,
            y: 10.,
        });
        let copied = h.edits[0].cloned_for_page_and_offset(1, 5., 0., Some(10));
        if let CardKind::Note { collapsed, .. } = &mut c.kind {
            *collapsed = true
        }
        assert!(h.replace_edit(
            0,
            Edit::Text {
                id: 9,
                page: 0,
                card: Some(c.into()),
                locked: false,
                rotation: 0.,
                x: 5.,
                y: 10.
            }
        ));
        assert!(!h.edits[0].contains(0, 100., 100.));
        assert_eq!(edit_bounds(&h.edits[0]).unwrap().width, 38.);
        h.undo();
        assert!(h.edits[0].contains(0, 100., 100.));
        h.redo();
        assert!(
            matches!(copied,Edit::Text{id:10,card:Some(ref c),..} if c.body=="فارسی\nEnglish"&&!c.collapsed())
        );
    }
    #[test]
    fn multilingual_paragraphs_wrap_and_invisible_links_leave_no_pixels() {
        let mut c = Card {
            body: "سلام دنیا\nHello world".into(),
            ..Default::default()
        };
        let (h, _) = card_raster(&c, 1., true);
        assert!(h > 50.);
        c.height = h;
        let (_, pixels) = card_raster(&c, 2., false);
        for half in pixels.chunks(pixels.len() / 2) {
            assert!(half.as_chunks::<4>().0.iter().any(|p| p[3] > 0))
        }
        c.body = "سلام world ".repeat(20);
        assert!(card_raster(&c, 1., true).0 > h);
        let mut link = Card::link(0);
        link.body = "Test".into();
        if let CardKind::Link { style, .. } = &mut link.kind {
            *style = 5
        }
        assert!(card_raster(&link, 1., false).1.iter().all(|v| *v == 0));
    }
}
