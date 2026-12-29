use crate::app::Tool;
use gpui::prelude::*;
use gpui::{AnyElement, Hsla, Svg, div, px, rgb, rgba, svg};

use super::theme::{Palette, ToolIconStyle, relative_luminance};

#[derive(Clone, Copy)]
#[allow(dead_code)]
pub enum Icon {
    CheckCircle,
    Files,
    Extract,
    Crop,
    Merge,
    Printer,
    Save,
    Notebook,
    Briefcase,
    BrandV,
    PanelLeft,
    FolderOpen,
    Folder,
    FileText,
    File,
    BookOpen,
    Rows2,
    Sun,
    Moon,
    Hand,
    TextCursor,
    SelectPointer,
    Lasso,
    PenTool,
    Highlighter,
    Eraser,
    Type,
    SlidersHorizontal,
    Search,
    ListTree,
    ArrowLeft,
    ArrowUp,
    ArrowDown,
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
    Home,
    Star,
    Inbox,
    Trash2,
    Download,
    Clock,
    Command,
    Settings,
    Expand,
    Compress,
    GridView,
    ListView,
    Bookmark,
    Annotations,
    History,
    Swatches,
    Eye,
    EyeOff,
    Lock,
    Unlock,
    AlignLeft,
    AlignCenter,
    AlignRight,
    AlignTop,
    AlignMiddle,
    AlignBottom,
    DistributeH,
    DistributeV,
    AlertTriangle,
    Info,
    Keyboard,
    Sort,
    Sparkles,
    GripVertical,
    GripHorizontal,
    Droplet,
    Layers,
    Upload,
    Copy,
    Cut,
    Clipboard,
    Pin,
    Rotate,
    Ruler,
    Magnet,
    // Pen mode waves (`pen-modes.ts`)
    ModeBasic,
    ModePressure,
    ModeCalligraphy,
    // Cursor & tip tiles (`icons.ts`)
    CursorPen,
    CursorDot,
    CursorCircle,
    CursorCrosshair,
    CursorRect,
    CursorChisel,
    TipRound,
    TipChisel,
    TipRect,
    EraserStroke,
    EraserObject,
    EraserPixel,
    // Page Settings tiles (`view-controls.ts`)
    VcSinglePage,
    VcTwoPages,
    VcContinuous,
}

impl Icon {
    pub const fn bytes(self) -> &'static [u8] {
        match self {
            Self::Save => include_bytes!("icons/save.svg"),
            Self::Printer => include_bytes!("icons/printer.svg"),
            Self::Merge => include_bytes!("icons/merge.svg"),
            Self::Crop => include_bytes!("icons/crop.svg"),
            Self::Extract => include_bytes!("icons/extract.svg"),
            Self::CheckCircle => include_bytes!("icons/check-circle.svg"),
            Self::Files => include_bytes!("icons/file-down.svg"),
            Self::Notebook => include_bytes!("icons/notebook.svg"),
            Self::Briefcase => include_bytes!("icons/briefcase.svg"),
            Self::BrandV => include_bytes!("icons/brand-v.svg"),
            Self::PanelLeft => include_bytes!("icons/panel-left.svg"),
            Self::FolderOpen => include_bytes!("icons/folder-open.svg"),
            Self::Folder => include_bytes!("icons/folder.svg"),
            Self::FileText => include_bytes!("icons/file-text.svg"),
            Self::File => include_bytes!("icons/file.svg"),
            Self::BookOpen => include_bytes!("icons/book-open.svg"),
            Self::Rows2 => include_bytes!("icons/rows-2.svg"),
            Self::Sun => include_bytes!("icons/sun.svg"),
            Self::Moon => include_bytes!("icons/moon.svg"),
            Self::Hand => include_bytes!("icons/hand.svg"),
            Self::TextCursor => include_bytes!("icons/text-cursor.svg"),
            Self::SelectPointer => include_bytes!("icons/select-pointer.svg"),
            Self::Lasso => include_bytes!("icons/lasso.svg"),
            Self::PenTool => include_bytes!("icons/pen-tool.svg"),
            Self::Highlighter => include_bytes!("icons/highlighter.svg"),
            Self::Eraser => include_bytes!("icons/eraser.svg"),
            Self::Type => include_bytes!("icons/type.svg"),
            Self::SlidersHorizontal => include_bytes!("icons/sliders-horizontal.svg"),
            Self::Search => include_bytes!("icons/search.svg"),
            Self::ListTree => include_bytes!("icons/list-tree.svg"),
            Self::ArrowLeft => include_bytes!("icons/arrow-left.svg"),
            Self::ArrowUp => include_bytes!("icons/arrow-up.svg"),
            Self::ArrowDown => include_bytes!("icons/arrow-down.svg"),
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
            Self::Home => include_bytes!("icons/home.svg"),
            Self::Star => include_bytes!("icons/star.svg"),
            Self::Inbox => include_bytes!("icons/inbox.svg"),
            Self::Trash2 => include_bytes!("icons/trash-2.svg"),
            Self::Download => include_bytes!("icons/download.svg"),
            Self::Clock => include_bytes!("icons/clock.svg"),
            Self::Command => include_bytes!("icons/command.svg"),
            Self::Settings => include_bytes!("icons/settings.svg"),
            Self::Expand => include_bytes!("icons/expand.svg"),
            Self::Compress => include_bytes!("icons/compress.svg"),
            Self::GridView => include_bytes!("icons/grid-view.svg"),
            Self::ListView => include_bytes!("icons/list-view.svg"),
            Self::Bookmark => include_bytes!("icons/bookmark.svg"),
            Self::Annotations => include_bytes!("icons/annotations.svg"),
            Self::History => include_bytes!("icons/history.svg"),
            Self::Swatches => include_bytes!("icons/palette.svg"),
            Self::Eye => include_bytes!("icons/eye.svg"),
            Self::EyeOff => include_bytes!("icons/eye-off.svg"),
            Self::Lock => include_bytes!("icons/lock.svg"),
            Self::Unlock => include_bytes!("icons/unlock.svg"),
            Self::AlignLeft => include_bytes!("icons/align-left.svg"),
            Self::AlignCenter => include_bytes!("icons/align-center.svg"),
            Self::AlignRight => include_bytes!("icons/align-right.svg"),
            Self::AlignTop => include_bytes!("icons/align-top.svg"),
            Self::AlignMiddle => include_bytes!("icons/align-middle.svg"),
            Self::AlignBottom => include_bytes!("icons/align-bottom.svg"),
            Self::DistributeH => include_bytes!("icons/distribute-h.svg"),
            Self::DistributeV => include_bytes!("icons/distribute-v.svg"),
            Self::AlertTriangle => include_bytes!("icons/alert-triangle.svg"),
            Self::Info => include_bytes!("icons/info.svg"),
            Self::Keyboard => include_bytes!("icons/keyboard.svg"),
            Self::Sort => include_bytes!("icons/sort.svg"),
            Self::Sparkles => include_bytes!("icons/sparkles.svg"),
            Self::GripVertical => include_bytes!("icons/grip-vertical.svg"),
            Self::GripHorizontal => include_bytes!("icons/grip-horizontal.svg"),
            Self::Droplet => include_bytes!("icons/droplet.svg"),
            Self::Layers => include_bytes!("icons/layers.svg"),
            Self::Upload => include_bytes!("icons/upload.svg"),
            Self::Copy => include_bytes!("icons/copy.svg"),
            Self::Cut => include_bytes!("icons/cut.svg"),
            Self::Clipboard => include_bytes!("icons/clipboard.svg"),
            Self::Pin => include_bytes!("icons/pin.svg"),
            Self::Rotate => include_bytes!("icons/rotate.svg"),
            Self::Ruler => include_bytes!("icons/ruler.svg"),
            Self::Magnet => include_bytes!("icons/magnet.svg"),
            Self::ModeBasic => include_bytes!("icons/mode-basic.svg"),
            Self::ModePressure => include_bytes!("icons/mode-pressure.svg"),
            Self::ModeCalligraphy => include_bytes!("icons/mode-calligraphy.svg"),
            Self::CursorPen => include_bytes!("icons/cursor-pen.svg"),
            Self::CursorDot => include_bytes!("icons/cursor-dot.svg"),
            Self::CursorCircle => include_bytes!("icons/cursor-circle.svg"),
            Self::CursorCrosshair => include_bytes!("icons/cursor-crosshair.svg"),
            Self::CursorRect => include_bytes!("icons/cursor-rect.svg"),
            Self::CursorChisel => include_bytes!("icons/cursor-chisel.svg"),
            Self::TipRound => include_bytes!("icons/tip-round.svg"),
            Self::TipChisel => include_bytes!("icons/tip-chisel.svg"),
            Self::TipRect => include_bytes!("icons/tip-rect.svg"),
            Self::EraserStroke => include_bytes!("icons/eraser-stroke.svg"),
            Self::EraserObject => include_bytes!("icons/eraser-object.svg"),
            Self::EraserPixel => include_bytes!("icons/eraser-pixel.svg"),
            Self::VcSinglePage => include_bytes!("icons/vc-single-page.svg"),
            Self::VcTwoPages => include_bytes!("icons/vc-two-pages.svg"),
            Self::VcContinuous => include_bytes!("icons/vc-continuous.svg"),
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

pub fn icon_sized(which: Icon, width_px: f32, height_px: f32, color: Hsla) -> Svg {
    svg()
        .data(which.bytes())
        .w(px(width_px))
        .h(px(height_px))
        .flex_shrink_0()
        .text_color(color)
}

fn pack_svg_bytes(style: ToolIconStyle, tool: Tool) -> Option<&'static [u8]> {
    match (style, tool) {
        (_, Tool::StickyNote | Tool::Link) => None,
        (ToolIconStyle::Lucide, Tool::Hand) => Some(include_bytes!("icons/packs/lucide-hand.svg")),
        (ToolIconStyle::Lucide, Tool::Select) => {
            Some(include_bytes!("icons/packs/lucide-select.svg"))
        }
        (ToolIconStyle::Lucide, Tool::Lasso) => {
            Some(include_bytes!("icons/packs/lucide-lasso.svg"))
        }
        (ToolIconStyle::Lucide, Tool::Pen) => Some(include_bytes!("icons/packs/lucide-pen.svg")),
        (ToolIconStyle::Lucide, Tool::Highlighter) => {
            Some(include_bytes!("icons/packs/lucide-highlighter.svg"))
        }
        (ToolIconStyle::Lucide, Tool::Eraser) => {
            Some(include_bytes!("icons/packs/lucide-eraser.svg"))
        }
        (ToolIconStyle::Lucide, Tool::Text) => Some(include_bytes!("icons/packs/lucide-text.svg")),

        (ToolIconStyle::Phosphor, Tool::Hand) => Some(include_bytes!("icons/packs/ph-hand.svg")),
        (ToolIconStyle::Phosphor, Tool::Select) => {
            Some(include_bytes!("icons/packs/ph-select.svg"))
        }
        (ToolIconStyle::Phosphor, Tool::Lasso) => Some(include_bytes!("icons/packs/ph-lasso.svg")),
        (ToolIconStyle::Phosphor, Tool::Pen) => Some(include_bytes!("icons/packs/ph-pen.svg")),
        (ToolIconStyle::Phosphor, Tool::Highlighter) => {
            Some(include_bytes!("icons/packs/ph-highlighter.svg"))
        }
        (ToolIconStyle::Phosphor, Tool::Eraser) => {
            Some(include_bytes!("icons/packs/ph-eraser.svg"))
        }
        (ToolIconStyle::Phosphor, Tool::Text) => Some(include_bytes!("icons/packs/ph-text.svg")),

        (ToolIconStyle::MaterialSymbols, Tool::Hand) => {
            Some(include_bytes!("icons/packs/material-symbols-hand.svg"))
        }
        (ToolIconStyle::MaterialSymbols, Tool::Select) => {
            Some(include_bytes!("icons/packs/material-symbols-select.svg"))
        }
        (ToolIconStyle::MaterialSymbols, Tool::Lasso) => {
            Some(include_bytes!("icons/packs/material-symbols-lasso.svg"))
        }
        (ToolIconStyle::MaterialSymbols, Tool::Pen) => {
            Some(include_bytes!("icons/packs/material-symbols-pen.svg"))
        }
        (ToolIconStyle::MaterialSymbols, Tool::Highlighter) => Some(include_bytes!(
            "icons/packs/material-symbols-highlighter.svg"
        )),
        (ToolIconStyle::MaterialSymbols, Tool::Eraser) => {
            Some(include_bytes!("icons/packs/material-symbols-eraser.svg"))
        }
        (ToolIconStyle::MaterialSymbols, Tool::Text) => {
            Some(include_bytes!("icons/packs/material-symbols-text.svg"))
        }

        (ToolIconStyle::Tabler, Tool::Hand) => Some(include_bytes!("icons/packs/tabler-hand.svg")),
        (ToolIconStyle::Tabler, Tool::Select) => {
            Some(include_bytes!("icons/packs/tabler-select.svg"))
        }
        (ToolIconStyle::Tabler, Tool::Lasso) => {
            Some(include_bytes!("icons/packs/tabler-lasso.svg"))
        }
        (ToolIconStyle::Tabler, Tool::Pen) => Some(include_bytes!("icons/packs/tabler-pen.svg")),
        (ToolIconStyle::Tabler, Tool::Highlighter) => {
            Some(include_bytes!("icons/packs/tabler-highlighter.svg"))
        }
        (ToolIconStyle::Tabler, Tool::Eraser) => {
            Some(include_bytes!("icons/packs/tabler-eraser.svg"))
        }
        (ToolIconStyle::Tabler, Tool::Text) => Some(include_bytes!("icons/packs/tabler-text.svg")),

        (ToolIconStyle::Colored | ToolIconStyle::Legacy, _)
        | (
            _,
            Tool::Rectangle
            | Tool::Ellipse
            | Tool::Line
            | Tool::Arrow
            | Tool::Polygon
            | Tool::FreeformShape,
        ) => None,
    }
}

/// Renders an editor toolbar icon across all 6 `ToolIconStyle` packs (`visual.md` §4),
/// tinting Pen and Highlighter icons directly in their live stroke color with contrast
/// protection on very light/dark inks (matching `src/utils/icons.ts`).
pub fn render_tool_icon(
    tool: Tool,
    style: ToolIconStyle,
    size_px: f32,
    base_fg: Hsla,
    ink_color: Option<u32>,
    p: Palette,
) -> AnyElement {
    if let Some(bytes) = pack_svg_bytes(style, tool) {
        let fg = match ink_color {
            Some(hex) => {
                let lum = relative_luminance(hex);
                // Keep ultra-dark ink legible on dark surfaces and ultra-light ink legible on light/yellow buttons.
                if p.dark && lum <= 0.05 {
                    p.text_primary
                } else if !p.dark && lum >= 0.85 {
                    p.ink
                } else {
                    rgb(hex & 0x00ff_ffff).into()
                }
            }
            None => base_fg,
        };
        return svg()
            .data(bytes)
            .size(px(size_px))
            .flex_shrink_0()
            .text_color(fg)
            .into_any_element();
    }

    match (style, tool, ink_color) {
        (ToolIconStyle::Colored, Tool::Pen, Some(hex)) => {
            let lum = relative_luminance(hex);
            let fg: Hsla = if p.dark && lum <= 0.04 {
                rgb(0xcbd5e1).into()
            } else {
                rgb(hex & 0x00ff_ffff).into()
            };
            if lum >= 0.62 {
                div()
                    .relative()
                    .size(px(size_px))
                    .flex_shrink_0()
                    .child(
                        svg()
                            .data(include_bytes!("icons/pen-colored-outline.svg"))
                            .size(px(size_px))
                            .absolute()
                            .inset_0()
                            .text_color(rgba(0x0f172a8c)),
                    )
                    .child(
                        svg()
                            .data(Icon::PenTool.bytes())
                            .size(px(size_px))
                            .absolute()
                            .inset_0()
                            .text_color(fg),
                    )
                    .into_any_element()
            } else {
                icon(Icon::PenTool, size_px, fg).into_any_element()
            }
        }
        (ToolIconStyle::Colored, Tool::Highlighter, Some(hex)) => {
            let lum = relative_luminance(hex);
            let fg: Hsla = rgb(hex & 0x00ff_ffff).into();
            if lum >= 0.62 {
                div()
                    .relative()
                    .size(px(size_px))
                    .flex_shrink_0()
                    .child(
                        svg()
                            .data(include_bytes!("icons/hl-colored-outline.svg"))
                            .size(px(size_px))
                            .absolute()
                            .inset_0()
                            .text_color(rgba(0x0f172a99)),
                    )
                    .child(
                        svg()
                            .data(Icon::Highlighter.bytes())
                            .size(px(size_px))
                            .absolute()
                            .inset_0()
                            .text_color(fg),
                    )
                    .into_any_element()
            } else {
                icon(Icon::Highlighter, size_px, fg).into_any_element()
            }
        }
        (ToolIconStyle::Legacy, Tool::Pen, Some(hex)) => {
            let fg: Hsla = rgb(hex & 0x00ff_ffff).into();
            let detail_fg = if relative_luminance(hex) < 0.14 {
                rgb(0xcbd5e1).into()
            } else {
                p.ink
            };
            div()
                .relative()
                .size(px(size_px))
                .flex_shrink_0()
                .child(
                    svg()
                        .data(include_bytes!("icons/pen-legacy-fill.svg"))
                        .size(px(size_px))
                        .absolute()
                        .inset_0()
                        .text_color(fg),
                )
                .child(
                    svg()
                        .data(include_bytes!("icons/pen-legacy-detail.svg"))
                        .size(px(size_px))
                        .absolute()
                        .inset_0()
                        .text_color(detail_fg),
                )
                .into_any_element()
        }
        (ToolIconStyle::Legacy, Tool::Highlighter, Some(hex)) => {
            let fg: Hsla = rgb(hex & 0x00ff_ffff).into();
            div()
                .relative()
                .size(px(size_px))
                .flex_shrink_0()
                .child(
                    svg()
                        .data(include_bytes!("icons/hl-legacy-fill.svg"))
                        .size(px(size_px))
                        .absolute()
                        .inset_0()
                        .text_color(fg),
                )
                .child(
                    svg()
                        .data(Icon::Highlighter.bytes())
                        .size(px(size_px))
                        .absolute()
                        .inset_0()
                        .text_color(p.ink),
                )
                .into_any_element()
        }
        (_, Tool::Hand, _) => icon(Icon::Hand, size_px, base_fg).into_any_element(),
        (_, Tool::Select, _) => icon(Icon::SelectPointer, size_px, base_fg).into_any_element(),
        (_, Tool::Lasso, _) => icon(Icon::Lasso, size_px, base_fg).into_any_element(),
        (_, Tool::Pen, _) => icon(Icon::PenTool, size_px, base_fg).into_any_element(),
        (_, Tool::Highlighter, _) => icon(Icon::Highlighter, size_px, base_fg).into_any_element(),
        (_, Tool::Eraser, _) => icon(Icon::Eraser, size_px, base_fg).into_any_element(),
        (_, Tool::Rectangle, _) => svg()
            .data(include_bytes!("icons/rectangle.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::Ellipse, _) => svg()
            .data(include_bytes!("icons/ellipse.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::Line, _) => svg()
            .data(include_bytes!("icons/line.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::Arrow, _) => svg()
            .data(include_bytes!("icons/arrow.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::Polygon, _) => svg()
            .data(include_bytes!("icons/polygon.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::FreeformShape, _) => svg()
            .data(include_bytes!("icons/freeform-shape.svg"))
            .size(px(size_px))
            .text_color(rgb(ink_color.unwrap_or(0xef4444)))
            .into_any_element(),
        (_, Tool::StickyNote, _) => icon(Icon::Notebook, size_px, base_fg).into_any_element(),
        (_, Tool::Link, _) => icon(Icon::ChevronRight, size_px, base_fg).into_any_element(),
        (_, Tool::Text, _) => icon(Icon::Type, size_px, base_fg).into_any_element(),
    }
}

/// Renders an editor toolbar item icon by item ID (supporting selection variant
/// `"text-select"` alongside built-in `Tool` variants and custom preset slots).
pub fn render_toolbar_item_icon(
    item_id: &str,
    tool: Tool,
    style: ToolIconStyle,
    size_px: f32,
    base_fg: Hsla,
    ink_color: Option<u32>,
    p: Palette,
) -> AnyElement {
    if item_id == "text-select" {
        return icon(Icon::TextCursor, size_px, base_fg).into_any_element();
    }
    render_tool_icon(tool, style, size_px, base_fg, ink_color, p)
}
