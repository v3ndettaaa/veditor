mod capsules;
mod header;
mod icons;
mod sidebar;
mod theme;
mod toolbar;
mod view_menu;

use crate::app::{Editor, State};
use gpui::prelude::*;
use gpui::{Context, Div, div};

use self::theme::{FONT_UI, Palette};
pub use sidebar::thumbnail_pages;
pub use theme::backdrop;

/// Renders the Neo-Brutalist Classic Brut chrome overlay.
///
/// The root is a transparent, non-occluding `size_full().relative()` layer so pointer and scroll
/// events pass freely to the parent's PDF viewport on empty areas; only individual chrome panels
/// occlude input.
pub fn chrome(state: State, cx: &mut Context<Editor>) -> Div {
    let palette = Palette::classic(state.dark);

    div()
        .size_full()
        .relative()
        .font_family(FONT_UI)
        .text_color(palette.text_primary)
        .child(header::render(&state, palette, cx))
        .when(state.sidebar, |el| {
            el.child(sidebar::render(&state, palette, cx))
        })
        .child(toolbar::render_toolbar(&state, palette, cx))
        .when(state.panel, |el| {
            el.child(toolbar::render_tool_popover(&state, palette, cx))
        })
        .child(capsules::render_history(&state, palette, cx))
        .child(capsules::render_zoom(&state, palette, cx))
        .when(state.view_menu, |el| {
            el.child(view_menu::render(&state, palette, cx))
        })
}
