use gpui::prelude::*;
use gpui::{Hsla, Svg, px, svg};

#[derive(Clone, Copy)]
pub enum Icon {
    BrandV,
    PanelLeft,
    FolderOpen,
    FileText,
    File,
    BookOpen,
    Rows2,
    Sun,
    Moon,
    Hand,
    TextCursor,
    PenTool,
    Highlighter,
    Eraser,
    Type,
    SlidersHorizontal,
    Search,
    ListTree,
    ArrowLeft,
    ChevronUp,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronsLeft,
    ChevronsRight,
    Undo2,
    Redo2,
    ZoomIn,
    ZoomOut,
    Maximize2,
    MoveHorizontal,
    MoveVertical,
    RefreshCw,
    Check,
    Minus,
    Plus,
    X,
}

impl Icon {
    pub const fn bytes(self) -> &'static [u8] {
        match self {
            Self::BrandV => include_bytes!("icons/brand-v.svg"),
            Self::PanelLeft => include_bytes!("icons/panel-left.svg"),
            Self::FolderOpen => include_bytes!("icons/folder-open.svg"),
            Self::FileText => include_bytes!("icons/file-text.svg"),
            Self::File => include_bytes!("icons/file.svg"),
            Self::BookOpen => include_bytes!("icons/book-open.svg"),
            Self::Rows2 => include_bytes!("icons/rows-2.svg"),
            Self::Sun => include_bytes!("icons/sun.svg"),
            Self::Moon => include_bytes!("icons/moon.svg"),
            Self::Hand => include_bytes!("icons/hand.svg"),
            Self::TextCursor => include_bytes!("icons/text-cursor.svg"),
            Self::PenTool => include_bytes!("icons/pen-tool.svg"),
            Self::Highlighter => include_bytes!("icons/highlighter.svg"),
            Self::Eraser => include_bytes!("icons/eraser.svg"),
            Self::Type => include_bytes!("icons/type.svg"),
            Self::SlidersHorizontal => include_bytes!("icons/sliders-horizontal.svg"),
            Self::Search => include_bytes!("icons/search.svg"),
            Self::ListTree => include_bytes!("icons/list-tree.svg"),
            Self::ArrowLeft => include_bytes!("icons/arrow-left.svg"),
            Self::ChevronUp => include_bytes!("icons/chevron-up.svg"),
            Self::ChevronDown => include_bytes!("icons/chevron-down.svg"),
            Self::ChevronLeft => include_bytes!("icons/chevron-left.svg"),
            Self::ChevronRight => include_bytes!("icons/chevron-right.svg"),
            Self::ChevronsLeft => include_bytes!("icons/chevrons-left.svg"),
            Self::ChevronsRight => include_bytes!("icons/chevrons-right.svg"),
            Self::Undo2 => include_bytes!("icons/undo-2.svg"),
            Self::Redo2 => include_bytes!("icons/redo-2.svg"),
            Self::ZoomIn => include_bytes!("icons/zoom-in.svg"),
            Self::ZoomOut => include_bytes!("icons/zoom-out.svg"),
            Self::Maximize2 => include_bytes!("icons/maximize-2.svg"),
            Self::MoveHorizontal => include_bytes!("icons/move-horizontal.svg"),
            Self::MoveVertical => include_bytes!("icons/move-vertical.svg"),
            Self::RefreshCw => include_bytes!("icons/refresh-cw.svg"),
            Self::Check => include_bytes!("icons/check.svg"),
            Self::Minus => include_bytes!("icons/minus.svg"),
            Self::Plus => include_bytes!("icons/plus.svg"),
            Self::X => include_bytes!("icons/x.svg"),
        }
    }
}

pub fn icon(which: Icon, size_px: f32, color: Hsla) -> Svg {
    svg()
        .data(which.bytes())
        .size(px(size_px))
        .flex_shrink_0()
        .text_color(color)
}
