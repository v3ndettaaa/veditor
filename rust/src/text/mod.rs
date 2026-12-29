pub(crate) mod engine;

use std::borrow::Cow;
use std::ops::Range;
use std::sync::Arc;

use cosmic_text::Color as CosmicColor;
use gpui::{
    App, Bounds, BoxShadow, ClipboardItem, Context, Corners, CursorStyle, ElementId,
    ElementInputHandler, Entity, EntityInputHandler, FocusHandle, Focusable, GlobalElementId,
    InspectorElementId, KeyBinding, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent,
    MousePressureEvent, MouseUpEvent, PaintQuad, Pixels, Point, RenderImage, Style, UTF16Selection,
    Window, actions, div, fill, point, prelude::*, px, relative, rgb, rgba, size,
};
use image::{Frame, RgbaImage};

use self::engine::{
    MAX_RASTER_DIM_PX, ShapedSnapshot, TextState, masked_display_text, rasterize_single_line_bgra,
    shape_single_line, starts_with_rtl,
};

const KEY_CONTEXT: &str = "TextBox";
const PLACEHOLDER_TEXT: &str = "Type text...";

const BASE_WIDTH: f32 = 320.0;
const BASE_HEIGHT: f32 = 38.0;
const BASE_FONT_SIZE: f32 = 16.0;
const BASE_LINE_HEIGHT: f32 = 24.0;
const BASE_PADDING_X: f32 = 8.0;
const BASE_PADDING_Y: f32 = 5.0;

const FIELD_WIDTH: f32 = 260.0;
const FIELD_HEIGHT: f32 = 36.0;
const FIELD_FONT_SIZE: f32 = 14.0;
const FIELD_LINE_HEIGHT: f32 = 21.0;
const FIELD_PADDING_X: f32 = 10.0;
const FIELD_PADDING_Y: f32 = 4.0;

const MIN_ZOOM: f32 = 0.05;
const MAX_ZOOM: f32 = 8.0;

const TEXT_COLOR: CosmicColor = CosmicColor::rgb(0x11, 0x18, 0x27);
const PLACEHOLDER_COLOR: CosmicColor = CosmicColor::rgba(0x47, 0x55, 0x69, 0xCC);
const DARK_FIELD_TEXT_COLOR: CosmicColor = CosmicColor::rgb(0xF8, 0xFA, 0xFC);
const DARK_FIELD_PLACEHOLDER_COLOR: CosmicColor = CosmicColor::rgba(0xAE, 0xB8, 0xCC, 0xD0);

actions!(
    veditor_text_box,
    [
        Backspace,
        Delete,
        DeleteWordBackward,
        DeleteWordForward,
        Left,
        Right,
        SelectLeft,
        SelectRight,
        WordLeft,
        WordRight,
        SelectWordLeft,
        SelectWordRight,
        SelectAll,
        Home,
        End,
        SelectHome,
        SelectEnd,
        ShowCharacterPalette,
        Paste,
        Cut,
        Copy,
    ]
);

pub fn init(cx: &mut gpui::App) {
    cx.bind_keys([
        KeyBinding::new("backspace", Backspace, Some(KEY_CONTEXT)),
        KeyBinding::new("delete", Delete, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-backspace", DeleteWordBackward, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-backspace", DeleteWordBackward, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-delete", DeleteWordForward, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-delete", DeleteWordForward, Some(KEY_CONTEXT)),
        KeyBinding::new("left", Left, Some(KEY_CONTEXT)),
        KeyBinding::new("right", Right, Some(KEY_CONTEXT)),
        KeyBinding::new("shift-left", SelectLeft, Some(KEY_CONTEXT)),
        KeyBinding::new("shift-right", SelectRight, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-left", WordLeft, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-left", WordLeft, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-right", WordRight, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-right", WordRight, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-shift-left", SelectWordLeft, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-shift-left", SelectWordLeft, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-shift-right", SelectWordRight, Some(KEY_CONTEXT)),
        KeyBinding::new("alt-shift-right", SelectWordRight, Some(KEY_CONTEXT)),
        KeyBinding::new("home", Home, Some(KEY_CONTEXT)),
        KeyBinding::new("end", End, Some(KEY_CONTEXT)),
        KeyBinding::new("shift-home", SelectHome, Some(KEY_CONTEXT)),
        KeyBinding::new("shift-end", SelectEnd, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-a", SelectAll, Some(KEY_CONTEXT)),
        KeyBinding::new("cmd-a", SelectAll, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-c", Copy, Some(KEY_CONTEXT)),
        KeyBinding::new("cmd-c", Copy, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-x", Cut, Some(KEY_CONTEXT)),
        KeyBinding::new("cmd-x", Cut, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-v", Paste, Some(KEY_CONTEXT)),
        KeyBinding::new("cmd-v", Paste, Some(KEY_CONTEXT)),
        KeyBinding::new("ctrl-cmd-space", ShowCharacterPalette, Some(KEY_CONTEXT)),
    ]);
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RasterCacheKey {
    revision: u64,
    is_placeholder: bool,
    masked: bool,
    dark_field: bool,
    width_px: u32,
    height_px: u32,
    font_size_q: i32,
    line_height_q: i32,
    scroll_x_q: i32,
}

struct CachedRaster {
    key: RasterCacheKey,
    image: Arc<RenderImage>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextBoxStyle {
    Annotation,
    Field,
    CompactField,
}

impl TextBoxStyle {
    #[inline]
    const fn is_field(self) -> bool {
        matches!(self, Self::Field | Self::CompactField)
    }
}

#[derive(Clone, Copy, Debug)]
struct BoxMetrics {
    width: f32,
    height: f32,
    font_size: f32,
    line_height: f32,
    pad_x: f32,
    pad_y: f32,
    border_w: f32,
    caret_w: f32,
    underline_thickness: f32,
    underline_offset: f32,
    shadow_offset: f32,
    radius: f32,
}

impl BoxMetrics {
    fn for_style(style: TextBoxStyle, zoom: f32) -> Self {
        match style {
            TextBoxStyle::Annotation => Self {
                width: BASE_WIDTH * zoom,
                height: BASE_HEIGHT * zoom,
                font_size: (BASE_FONT_SIZE * zoom).max(6.0),
                line_height: (BASE_LINE_HEIGHT * zoom).max(8.0),
                pad_x: BASE_PADDING_X * zoom,
                pad_y: BASE_PADDING_Y * zoom,
                border_w: (2.0 * zoom).clamp(1.0, 4.0),
                caret_w: (2.0 * zoom).clamp(1.5, 3.5),
                underline_thickness: (1.5 * zoom).clamp(1.0, 3.0),
                underline_offset: 2.0 * zoom,
                shadow_offset: (3.0 * zoom).clamp(1.5, 6.0),
                radius: 0.0,
            },
            TextBoxStyle::Field => Self {
                width: FIELD_WIDTH,
                height: FIELD_HEIGHT,
                font_size: FIELD_FONT_SIZE,
                line_height: FIELD_LINE_HEIGHT,
                pad_x: FIELD_PADDING_X,
                pad_y: FIELD_PADDING_Y,
                border_w: 2.0,
                caret_w: 2.0,
                underline_thickness: 1.5,
                underline_offset: 2.0,
                shadow_offset: 2.0,
                radius: 8.0,
            },
            TextBoxStyle::CompactField => Self {
                width: 68.0,
                height: 28.0,
                font_size: 12.0,
                line_height: 18.0,
                pad_x: 6.0,
                pad_y: 3.0,
                border_w: 2.0,
                caret_w: 1.5,
                underline_thickness: 1.5,
                underline_offset: 2.0,
                shadow_offset: 1.5,
                radius: 7.0,
            },
        }
    }
}

fn copyable_selection(state: &TextState, masked: bool) -> Option<String> {
    if masked {
        return None;
    }
    let selected = state.selected_text();
    (!selected.is_empty()).then(|| selected.to_owned())
}

pub struct TextBox {
    focus_handle: FocusHandle,
    state: TextState,
    style: TextBoxStyle,
    placeholder: &'static str,
    masked: bool,
    dark_field: bool,
    fill_width: bool,
    interactive: bool,
    zoom: f32,
    scroll_x: f32,
    is_selecting: bool,
    last_bounds: Option<Bounds<Pixels>>,
    last_layout: Option<ShapedSnapshot>,
    raster_cache: Option<CachedRaster>,
}

impl TextBox {
    fn build(
        style: TextBoxStyle,
        placeholder: &'static str,
        masked: bool,
        cx: &mut gpui::Context<Self>,
    ) -> Self {
        cx.on_release(|this: &mut Self, cx: &mut App| {
            this.release_cached_image(cx);
        })
        .detach();

        Self {
            focus_handle: cx.focus_handle(),
            state: TextState::new(),
            style,
            placeholder,
            masked,
            dark_field: false,
            fill_width: false,
            interactive: true,
            zoom: 1.0,
            scroll_x: 0.0,
            is_selecting: false,
            last_bounds: None,
            last_layout: None,
            raster_cache: None,
        }
    }

    pub fn new(cx: &mut gpui::Context<Self>) -> Self {
        Self::build(TextBoxStyle::Annotation, PLACEHOLDER_TEXT, false, cx)
    }

    pub fn field(placeholder: &'static str, masked: bool, cx: &mut Context<Self>) -> Self {
        let mut tb = Self::build(TextBoxStyle::Field, placeholder, masked, cx);
        tb.fill_width = true;
        tb
    }

    pub fn compact_field(placeholder: &'static str, cx: &mut Context<Self>) -> Self {
        let mut tb = Self::build(TextBoxStyle::CompactField, placeholder, false, cx);
        tb.fill_width = true;
        tb
    }

    pub(crate) fn revision(&self) -> u64 {
        self.state.revision()
    }
    pub(crate) fn selection(&self) -> Range<usize> {
        self.state.selected_range()
    }
    pub(crate) fn place_cursor(&mut self, offset: usize, cx: &mut Context<Self>) {
        self.state.move_to(offset);
        cx.notify();
    }
    pub fn value(&self) -> &str {
        self.state.content()
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        if !self.state.content().is_empty() {
            self.state.select_all();
            self.state.backspace();
            self.last_layout = None;
            self.scroll_x = 0.0;
            cx.notify();
        }
    }

    pub fn set_value(&mut self, value: &str, cx: &mut Context<Self>) {
        if self.state.content() == value {
            return;
        }
        self.state.select_all();
        self.state.backspace();
        if !value.is_empty() {
            self.state
                .replace_text_in_range_utf16(None, value, self.masked);
        }
        self.last_layout = None;
        self.scroll_x = 0.0;
        cx.notify();
    }

    pub fn set_field_dark(&mut self, dark: bool, cx: &mut Context<Self>) {
        if self.style.is_field() && self.dark_field != dark {
            self.dark_field = dark;
            cx.notify();
        }
    }

    pub fn set_masked(&mut self, masked: bool, cx: &mut Context<Self>) {
        if self.masked != masked {
            self.masked = masked;
            self.last_layout = None;
            self.scroll_x = 0.0;
            cx.notify();
        }
    }

    #[cfg(test)]
    pub fn is_interactive(&self) -> bool {
        self.interactive
    }

    /// Toggles pointer/focus/IME interactivity for PDF annotation text boxes.
    /// UI form fields (`TextBoxStyle::Field` / `CompactField`) always stay interactive.
    pub fn set_interactive(&mut self, interactive: bool, cx: &mut Context<Self>) {
        if self.style.is_field() {
            return;
        }
        if self.interactive != interactive {
            self.interactive = interactive;
            if !interactive {
                self.is_selecting = false;
            }
            cx.notify();
        }
    }

    pub fn set_zoom(&mut self, zoom: f32, cx: &mut gpui::Context<Self>) {
        if self.style.is_field() {
            return;
        }
        let clamped = if zoom.is_finite() {
            zoom.clamp(MIN_ZOOM, MAX_ZOOM)
        } else {
            1.0
        };
        if (clamped - self.zoom).abs() > 1e-4 {
            self.zoom = clamped;
            self.last_layout = None;
            cx.notify();
        }
    }

    fn metrics(&self) -> BoxMetrics {
        BoxMetrics::for_style(self.style, self.zoom)
    }

    fn release_cached_image(&mut self, cx: &mut App) {
        if let Some(cached) = self.raster_cache.take() {
            cx.drop_image(cached.image, None);
        }
    }

    /// Returns the currently cached rasterized text image without forcing re-rasterization.
    pub(crate) fn cached_raster_image(&self) -> Option<Arc<RenderImage>> {
        self.raster_cache.as_ref().map(|c| c.image.clone())
    }

    fn paragraph_rtl(&self) -> bool {
        !self.masked && self.last_layout.as_ref().is_some_and(|layout| layout.rtl)
    }

    fn index_for_mouse_position(&self, position: Point<Pixels>) -> usize {
        if self.state.content().is_empty() {
            return 0;
        }
        let (Some(bounds), Some(layout)) = (self.last_bounds.as_ref(), self.last_layout.as_ref())
        else {
            return 0;
        };
        if layout.revision != self.state.revision() || layout.masked != self.masked {
            return self.state.cursor_offset();
        }
        let local_x = f32::from(position.x - bounds.left());
        layout.hit_test_x(local_x + self.scroll_x)
    }

    fn notify_selection_changed(&self, window: &Window, cx: &mut Context<Self>) {
        window.notify_text_selection_changed(&self.focus_handle);
        cx.notify();
    }

    fn notify_input_changed(&self, window: &Window, cx: &mut Context<Self>) {
        window.notify_text_input_changed(&self.focus_handle);
        cx.notify();
    }

    fn left(&mut self, _: &Left, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_left(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn right(&mut self, _: &Right, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_right(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn select_left(&mut self, _: &SelectLeft, window: &mut Window, cx: &mut Context<Self>) {
        self.state.select_left(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn select_right(&mut self, _: &SelectRight, window: &mut Window, cx: &mut Context<Self>) {
        self.state.select_right(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn word_left(&mut self, _: &WordLeft, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_word_left(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn word_right(&mut self, _: &WordRight, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_word_right(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn select_word_left(
        &mut self,
        _: &SelectWordLeft,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.select_word_left(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn select_word_right(
        &mut self,
        _: &SelectWordRight,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.select_word_right(self.paragraph_rtl());
        self.notify_selection_changed(window, cx);
    }

    fn select_all(&mut self, _: &SelectAll, window: &mut Window, cx: &mut Context<Self>) {
        self.state.select_all();
        self.notify_selection_changed(window, cx);
    }

    fn home(&mut self, _: &Home, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_to(0);
        self.notify_selection_changed(window, cx);
    }

    fn end(&mut self, _: &End, window: &mut Window, cx: &mut Context<Self>) {
        self.state.move_to(self.state.content().len());
        self.notify_selection_changed(window, cx);
    }

    fn select_home(&mut self, _: &SelectHome, window: &mut Window, cx: &mut Context<Self>) {
        self.state.select_to(0);
        self.notify_selection_changed(window, cx);
    }

    fn select_end(&mut self, _: &SelectEnd, window: &mut Window, cx: &mut Context<Self>) {
        self.state.select_to(self.state.content().len());
        self.notify_selection_changed(window, cx);
    }

    fn backspace(&mut self, _: &Backspace, window: &mut Window, cx: &mut Context<Self>) {
        if !self.state.backspace() {
            window.play_system_bell();
            return;
        }
        self.notify_input_changed(window, cx);
    }

    fn delete(&mut self, _: &Delete, window: &mut Window, cx: &mut Context<Self>) {
        if !self.state.delete() {
            window.play_system_bell();
            return;
        }
        self.notify_input_changed(window, cx);
    }

    fn delete_word_backward(
        &mut self,
        _: &DeleteWordBackward,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.state.delete_word_backward() {
            window.play_system_bell();
            return;
        }
        self.notify_input_changed(window, cx);
    }

    fn delete_word_forward(
        &mut self,
        _: &DeleteWordForward,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.state.delete_word_forward() {
            window.play_system_bell();
            return;
        }
        self.notify_input_changed(window, cx);
    }

    fn show_character_palette(
        &mut self,
        _: &ShowCharacterPalette,
        window: &mut Window,
        _: &mut Context<Self>,
    ) {
        window.show_character_palette();
    }

    fn paste_action(&mut self, _: &Paste, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.replace_text_in_range(None, &text, window, cx);
        }
    }

    fn copy(&mut self, _: &Copy, window: &mut Window, cx: &mut Context<Self>) {
        if self.masked {
            window.play_system_bell();
            return;
        }
        if let Some(selected) = copyable_selection(&self.state, self.masked) {
            cx.write_to_clipboard(ClipboardItem::new_string(selected));
        }
    }

    fn cut(&mut self, _: &Cut, window: &mut Window, cx: &mut Context<Self>) {
        if self.masked {
            window.play_system_bell();
            return;
        }
        if let Some(selected) = copyable_selection(&self.state, self.masked) {
            cx.write_to_clipboard(ClipboardItem::new_string(selected));
            self.replace_text_in_range(None, "", window, cx);
        }
    }

    fn on_any_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
        if event.button != MouseButton::Left {
            return;
        }

        window.focus(&self.focus_handle, cx);
        self.is_selecting = true;
        window.request_virtual_keyboard();

        if event.click_count >= 3 || (self.masked && event.click_count == 2) {
            self.state.select_all();
        } else if event.click_count == 2 {
            let index = self.index_for_mouse_position(event.position);
            let word = self.state.word_range_at(index);
            self.state.select_range(word);
        } else if event.modifiers.shift {
            let index = self.index_for_mouse_position(event.position);
            self.state.select_to(index);
        } else {
            let index = self.index_for_mouse_position(event.position);
            self.state.move_to(index);
        }
        self.notify_selection_changed(window, cx);
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _window: &mut Window, cx: &mut Context<Self>) {
        cx.stop_propagation();
        self.is_selecting = false;
    }

    fn on_mouse_up_out(&mut self, _: &MouseUpEvent, _window: &mut Window, cx: &mut Context<Self>) {
        if self.is_selecting {
            cx.stop_propagation();
            self.is_selecting = false;
        }
    }

    fn on_mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
        if self.is_selecting {
            let index = self.index_for_mouse_position(event.position);
            self.state.select_to(index);
            self.notify_selection_changed(window, cx);
        }
    }

    fn on_mouse_pressure(
        &mut self,
        _: &MousePressureEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
    }
}

impl EntityInputHandler for TextBox {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.state.range_from_utf16(&range_utf16);
        actual_range.replace(self.state.range_to_utf16(&range));
        Some(self.state.content()[range].to_owned())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let selected = self.state.selected_range();
        Some(UTF16Selection {
            range: self.state.range_to_utf16(&selected),
            reversed: self.state.selection_reversed(),
        })
    }

    fn set_selected_text_range(
        &mut self,
        range_utf16: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.set_selected_range_utf16(range_utf16);
        self.notify_selection_changed(window, cx);
    }

    fn text_length_utf16(
        &mut self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.state.text_length_utf16())
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.state
            .marked_range()
            .as_ref()
            .map(|range| self.state.range_to_utf16(range))
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.unmark_text();
        self.notify_input_changed(window, cx);
    }

    fn paste(&mut self, item: ClipboardItem, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(text) = item.text() {
            self.replace_text_in_range(None, &text, window, cx);
        }
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .state
            .replace_text_in_range_utf16(range_utf16, new_text, self.masked)
        {
            self.notify_input_changed(window, cx);
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.state.replace_and_mark_text_in_range_utf16(
            range_utf16,
            new_text,
            new_selected_range_utf16,
            self.masked,
        ) {
            self.notify_input_changed(window, cx);
        }
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let layout = self.last_layout.as_ref()?;
        if layout.revision != self.state.revision() || layout.masked != self.masked {
            return None;
        }
        let range = self.state.range_from_utf16(&range_utf16);
        let viewport_w = f32::from(bounds.size.width).max(1.0);
        if range.is_empty() {
            let caret_x = (layout.caret_x(range.start) - self.scroll_x).clamp(0.0, viewport_w);
            let caret_w = self.metrics().caret_w;
            return Some(Bounds::new(
                point(bounds.left() + px(caret_x), bounds.top()),
                size(px(caret_w), bounds.size.height),
            ));
        }

        let spans = layout.selection_spans(range);
        if let Some((first_left, first_w)) = spans.first().copied() {
            let mut min_x = first_left;
            let mut max_x = first_left + first_w;
            for (left, width) in spans.into_iter().skip(1) {
                min_x = min_x.min(left);
                max_x = max_x.max(left + width);
            }
            let left = (min_x - self.scroll_x).clamp(0.0, viewport_w);
            let right = (max_x - self.scroll_x).clamp(left, viewport_w);
            Some(Bounds::from_corners(
                point(bounds.left() + px(left), bounds.top()),
                point(bounds.left() + px(right), bounds.bottom()),
            ))
        } else {
            let caret_x =
                (layout.caret_x(self.state.cursor_offset()) - self.scroll_x).clamp(0.0, viewport_w);
            Some(Bounds::new(
                point(bounds.left() + px(caret_x), bounds.top()),
                size(px(2.0), bounds.size.height),
            ))
        }
    }

    fn selection_bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<Bounds<Pixels>> {
        let Some(layout) = self.last_layout.as_ref() else {
            return Vec::new();
        };
        if layout.revision != self.state.revision() || layout.masked != self.masked {
            return Vec::new();
        }
        let range = self.state.range_from_utf16(&range_utf16);
        let viewport_w = f32::from(bounds.size.width).max(1.0);
        let rects: Vec<Bounds<Pixels>> = layout
            .selection_spans(range)
            .into_iter()
            .filter_map(|(left, width)| {
                let l = (left - self.scroll_x).clamp(0.0, viewport_w);
                let r = (left + width - self.scroll_x).clamp(0.0, viewport_w);
                (r > l).then(|| {
                    Bounds::from_corners(
                        point(bounds.left() + px(l), bounds.top()),
                        point(bounds.left() + px(r), bounds.bottom()),
                    )
                })
            })
            .collect();

        if !rects.is_empty() {
            return rects;
        }
        self.bounds_for_range(range_utf16, bounds, window, cx)
            .into_iter()
            .collect()
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let bounds = self.last_bounds?;
        let layout = self.last_layout.as_ref()?;
        if layout.revision != self.state.revision() || layout.masked != self.masked {
            return None;
        }
        let local = bounds.localize(&point)?;
        let utf8_index = layout.hit_test_x(f32::from(local.x) + self.scroll_x);
        Some(self.state.offset_to_utf16(utf8_index))
    }
}

impl Focusable for TextBox {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for TextBox {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let interactive = self.interactive;
        let focused = interactive && self.focus_handle.is_focused(window);
        let m = self.metrics();

        let (bg, border_color) = match self.style {
            TextBoxStyle::Annotation => (
                if focused {
                    rgba(0xFFFDF7FA)
                } else {
                    rgba(0xFFFFFFEB)
                },
                if focused {
                    rgb(0x1D4ED8)
                } else {
                    rgb(0x334155)
                },
            ),
            TextBoxStyle::Field | TextBoxStyle::CompactField => {
                if self.dark_field {
                    (
                        if focused {
                            rgba(0x303645FF)
                        } else {
                            rgba(0x383F4FFF)
                        },
                        rgb(0x12151D),
                    )
                } else {
                    (
                        if focused {
                            rgba(0xFFFFFFFF)
                        } else {
                            rgba(0xFAF8F2FF)
                        },
                        rgb(0x181B22),
                    )
                }
            }
        };

        let mut container = div()
            .flex()
            .items_center()
            .h(px(m.height))
            .px(px(m.pad_x))
            .py(px(m.pad_y))
            .overflow_hidden()
            .bg(bg)
            .border(px(m.border_w))
            .border_color(border_color);

        container = if self.style.is_field() && self.fill_width {
            container.w_full()
        } else {
            container.w(px(m.width))
        };

        if interactive {
            container = container
                .key_context(KEY_CONTEXT)
                .track_focus(&self.focus_handle)
                .cursor(CursorStyle::IBeam)
                .block_mouse_except_scroll()
                .on_action(cx.listener(Self::backspace))
                .on_action(cx.listener(Self::delete))
                .on_action(cx.listener(Self::delete_word_backward))
                .on_action(cx.listener(Self::delete_word_forward))
                .on_action(cx.listener(Self::left))
                .on_action(cx.listener(Self::right))
                .on_action(cx.listener(Self::select_left))
                .on_action(cx.listener(Self::select_right))
                .on_action(cx.listener(Self::word_left))
                .on_action(cx.listener(Self::word_right))
                .on_action(cx.listener(Self::select_word_left))
                .on_action(cx.listener(Self::select_word_right))
                .on_action(cx.listener(Self::select_all))
                .on_action(cx.listener(Self::home))
                .on_action(cx.listener(Self::end))
                .on_action(cx.listener(Self::select_home))
                .on_action(cx.listener(Self::select_end))
                .on_action(cx.listener(Self::show_character_palette))
                .on_action(cx.listener(Self::paste_action))
                .on_action(cx.listener(Self::cut))
                .on_action(cx.listener(Self::copy))
                .on_any_mouse_down(cx.listener(Self::on_any_mouse_down))
                .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
                .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up_out))
                .on_mouse_move(cx.listener(Self::on_mouse_move))
                .on_mouse_pressure(cx.listener(Self::on_mouse_pressure));
        }

        if self.style.is_field() {
            container = container
                .max_w(relative(1.0))
                .min_w(px(0.0))
                .rounded(px(m.radius));
        }

        if focused {
            let shadow_col = if self.style.is_field() {
                if self.dark_field {
                    rgba(0xC8F228FF).into()
                } else {
                    rgba(0xE0861EFF).into()
                }
            } else {
                rgba(0x1D4ED8B0).into()
            };
            container = container.shadow(vec![BoxShadow::new(
                px(m.shadow_offset),
                px(m.shadow_offset),
                shadow_col,
            )]);
        } else if self.style.is_field() {
            container = container.shadow(vec![BoxShadow::new(
                px(2.0),
                px(2.0),
                rgb(if self.dark_field { 0x12151D } else { 0x181B22 }).into(),
            )]);
        }

        container.child(TextCanvasElement { input: cx.entity() })
    }
}

struct TextCanvasElement {
    input: Entity<TextBox>,
}

struct TextCanvasPrepaint {
    image: Option<Arc<RenderImage>>,
    new_cache: Option<CachedRaster>,
    new_snapshot: Option<ShapedSnapshot>,
    scroll_x: f32,
    selection_quads: Vec<PaintQuad>,
    marked_underlines: Vec<PaintQuad>,
    cursor_quad: Option<PaintQuad>,
}

impl Element for TextCanvasElement {
    type RequestLayoutState = ();
    type PrepaintState = TextCanvasPrepaint;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let input = self.input.read(cx);
        let metrics = input.metrics();
        let revision = input.state.revision();
        let content = input.state.content();
        let masked = input.masked;
        let placeholder = input.placeholder;
        let is_placeholder = content.is_empty();
        let selected_range = input.state.selected_range();
        let marked_range = input.state.marked_range();
        let cursor_offset = input.state.cursor_offset();

        let viewport_w = f32::from(bounds.size.width).max(1.0);
        let viewport_h = f32::from(bounds.size.height).max(1.0);
        let font_size = metrics.font_size;
        let line_height = metrics.line_height;
        let scale_factor = window.scale_factor();

        let (snapshot_ref, new_snapshot) = match input.last_layout.as_ref() {
            Some(existing)
                if existing.matches(revision, masked, viewport_w, viewport_h, font_size) =>
            {
                (None, None)
            }
            _ => {
                let shaped = shape_single_line(
                    content,
                    revision,
                    masked,
                    font_size,
                    line_height,
                    viewport_w,
                    viewport_h,
                );
                (Some(shaped.clone()), Some(shaped))
            }
        };

        let snapshot: &ShapedSnapshot = snapshot_ref
            .as_ref()
            .or(input.last_layout.as_ref())
            .expect("snapshot was shaped or cached");

        let scroll_x = if is_placeholder {
            0.0
        } else {
            snapshot.adjust_scroll_x(input.scroll_x, cursor_offset)
        };

        let safe_scale = if scale_factor.is_finite() {
            scale_factor.clamp(0.5, 4.0)
        } else {
            1.0
        };
        let width_px = ((viewport_w * safe_scale).round() as u32).clamp(1, MAX_RASTER_DIM_PX);
        let height_px = ((viewport_h * safe_scale).round() as u32).clamp(1, MAX_RASTER_DIM_PX);

        let dark_field = input.style.is_field() && input.dark_field;
        let cache_key = RasterCacheKey {
            revision,
            is_placeholder,
            masked,
            dark_field,
            width_px,
            height_px,
            font_size_q: (font_size * 16.0).round() as i32,
            line_height_q: (line_height * 16.0).round() as i32,
            scroll_x_q: (scroll_x * 4.0).round() as i32,
        };

        let (image, new_cache) = match input.raster_cache.as_ref() {
            Some(cached) if cached.key == cache_key => (Some(cached.image.clone()), None),
            _ => {
                let (fg_text, fg_ph) = if dark_field {
                    (DARK_FIELD_TEXT_COLOR, DARK_FIELD_PLACEHOLDER_COLOR)
                } else {
                    (TEXT_COLOR, PLACEHOLDER_COLOR)
                };
                let (display_text, text_color): (Cow<'_, str>, CosmicColor) = if is_placeholder {
                    (Cow::Borrowed(placeholder), fg_ph)
                } else if masked {
                    (Cow::Owned(masked_display_text(content)), fg_text)
                } else {
                    (Cow::Borrowed(content), fg_text)
                };
                let raster = rasterize_single_line_bgra(
                    &display_text,
                    font_size,
                    line_height,
                    (viewport_w, viewport_h),
                    scroll_x,
                    safe_scale,
                    text_color,
                );
                let built = RgbaImage::from_raw(raster.width_px, raster.height_px, raster.bgra)
                    .map(|rgba_img| Arc::new(RenderImage::new([Frame::new(rgba_img)])));
                let cache_entry = built.as_ref().map(|img| CachedRaster {
                    key: cache_key,
                    image: img.clone(),
                });
                (built, cache_entry)
            }
        };

        let vertical_offset = ((viewport_h - snapshot.line_height) * 0.5).max(0.0);
        let line_top = (snapshot.line_top + vertical_offset).clamp(0.0, viewport_h);
        let line_h = snapshot.line_height.min(viewport_h - line_top).max(1.0);

        let selection_quads = if selected_range.is_empty() || is_placeholder {
            Vec::new()
        } else {
            snapshot
                .selection_spans(selected_range.clone())
                .into_iter()
                .filter_map(|(left, width)| {
                    let l = (left - scroll_x).clamp(0.0, viewport_w);
                    let r = (left + width - scroll_x).clamp(0.0, viewport_w);
                    (r > l).then(|| {
                        fill(
                            Bounds::new(
                                point(bounds.left() + px(l), bounds.top() + px(line_top)),
                                size(px(r - l), px(line_h)),
                            ),
                            rgba(0x2563EB48),
                        )
                    })
                })
                .collect()
        };

        let marked_underlines = if let Some(marked) = marked_range
            && !marked.is_empty()
            && !is_placeholder
        {
            let thickness = metrics.underline_thickness;
            let underline_y = (snapshot.line_y + vertical_offset + metrics.underline_offset)
                .clamp(0.0, (viewport_h - thickness).max(0.0));
            snapshot
                .selection_spans(marked)
                .into_iter()
                .filter_map(|(left, width)| {
                    let l = (left - scroll_x).clamp(0.0, viewport_w);
                    let r = (left + width - scroll_x).clamp(0.0, viewport_w);
                    (r > l).then(|| {
                        fill(
                            Bounds::new(
                                point(bounds.left() + px(l), bounds.top() + px(underline_y)),
                                size(px(r - l), px(thickness)),
                            ),
                            rgb(0x1D4ED8),
                        )
                    })
                })
                .collect()
        } else {
            Vec::new()
        };

        let cursor_quad = if selected_range.is_empty() {
            let caret_w = metrics.caret_w;
            let raw_x = if is_placeholder {
                if !masked && starts_with_rtl(placeholder) {
                    (viewport_w - caret_w).max(0.0)
                } else {
                    0.0
                }
            } else {
                snapshot.caret_x(cursor_offset) - scroll_x
            };
            let caret_x = raw_x.clamp(0.0, (viewport_w - caret_w).max(0.0));
            let caret_color = if input.style.is_field() {
                if dark_field {
                    rgb(0xF6DF34)
                } else {
                    rgb(0x181B22)
                }
            } else {
                rgb(0x1D4ED8)
            };
            Some(fill(
                Bounds::new(
                    point(bounds.left() + px(caret_x), bounds.top() + px(line_top)),
                    size(px(caret_w), px(line_h)),
                ),
                caret_color,
            ))
        } else {
            None
        };

        TextCanvasPrepaint {
            image,
            new_cache,
            new_snapshot,
            scroll_x,
            selection_quads,
            marked_underlines,
            cursor_quad,
        }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let (focus_handle, interactive) = {
            let input = self.input.read(cx);
            (input.focus_handle.clone(), input.interactive)
        };
        if interactive {
            window.handle_input(
                &focus_handle,
                ElementInputHandler::new(bounds, self.input.clone()),
                cx,
            );

            for quad in prepaint.selection_quads.drain(..) {
                window.paint_quad(quad);
            }
        }

        if let Some(image) = prepaint.image.take() {
            let _ = window.paint_image(bounds, bounds, Corners::default(), image, 0, false);
        }

        if interactive {
            for quad in prepaint.marked_underlines.drain(..) {
                window.paint_quad(quad);
            }

            if focus_handle.is_focused(window)
                && let Some(cursor) = prepaint.cursor_quad.take()
            {
                window.paint_quad(cursor);
            }
        }

        let mut old_image: Option<Arc<RenderImage>> = None;
        let new_snapshot = prepaint.new_snapshot.take();
        let new_cache = prepaint.new_cache.take();
        let scroll_x = prepaint.scroll_x;

        self.input.update(cx, |input, _cx| {
            input.last_bounds = Some(bounds);
            input.scroll_x = scroll_x;
            if let Some(snapshot) = new_snapshot {
                input.last_layout = Some(snapshot);
            }
            if let Some(cache) = new_cache {
                old_image = input.raster_cache.replace(cache).map(|old| old.image);
            }
        });

        if let Some(old_image) = old_image {
            let _ = window.drop_image(old_image);
        }
    }
}

/// Use the editor's font fallback and bidi layout for the transparent PDF overlay.
pub(crate) fn pdf_text_mask(text: &str) -> (u32, u32, Vec<u8>) {
    let image = rasterize_single_line_bgra(
        text,
        BASE_FONT_SIZE,
        BASE_LINE_HEIGHT,
        (
            BASE_WIDTH - 2. * BASE_PADDING_X,
            BASE_HEIGHT - 2. * BASE_PADDING_Y,
        ),
        0.,
        3.,
        TEXT_COLOR,
    );
    (
        image.width_px,
        image.height_px,
        image.bgra.as_chunks::<4>().0.iter().map(|p| p[3]).collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::engine::{MASK_CHAR, is_line_break_only, vazirmatn_font_ids};
    use super::*;
    use unicode_segmentation::UnicodeSegmentation;

    const MIXED_SAMPLE: &str = "Note: سلام دنیا 2026 تست";

    #[test]
    fn public_api_signatures_and_field_geometry_match_contract() {
        let _new_fn: fn(&mut Context<TextBox>) -> TextBox = TextBox::new;
        let _field_fn: fn(&'static str, bool, &mut Context<TextBox>) -> TextBox = TextBox::field;
        let _value_fn: fn(&TextBox) -> &str = TextBox::value;
        let _set_masked_fn: fn(&mut TextBox, bool, &mut Context<TextBox>) = TextBox::set_masked;
        let _set_interactive_fn: fn(&mut TextBox, bool, &mut Context<TextBox>) =
            TextBox::set_interactive;
        let _is_interactive_fn: fn(&TextBox) -> bool = TextBox::is_interactive;

        let field_metrics = BoxMetrics::for_style(TextBoxStyle::Field, 2.0);
        assert!(field_metrics.width <= 260.0);
        assert_eq!(field_metrics.width, 260.0);
        assert_eq!(field_metrics.height, 36.0);
        let inner_h =
            field_metrics.height - 2.0 * field_metrics.border_w - 2.0 * field_metrics.pad_y;
        assert!(
            inner_h >= field_metrics.line_height,
            "field inner height {inner_h} must fit line height {}",
            field_metrics.line_height
        );

        let ann_metrics = BoxMetrics::for_style(TextBoxStyle::Annotation, 1.5);
        assert_eq!(ann_metrics.width, BASE_WIDTH * 1.5);
        assert_eq!(ann_metrics.height, BASE_HEIGHT * 1.5);
    }

    #[test]
    fn mixed_persian_english_shaping_uses_vazirmatn_and_bidi_order() {
        let snapshot = shape_single_line(
            MIXED_SAMPLE,
            1,
            false,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            BASE_WIDTH,
            BASE_HEIGHT,
        );

        assert!(!snapshot.rtl, "Latin-leading mixed line should be LTR base");
        assert!(!snapshot.glyphs.is_empty());

        let vazir_ids = vazirmatn_font_ids();
        assert!(!vazir_ids.is_empty(), "bundled Vazirmatn.ttf must load");

        let salam_start = MIXED_SAMPLE.find("سلام").unwrap();
        let salam_end = salam_start + "سلام".len();
        let donya_start = MIXED_SAMPLE.find("دنیا").unwrap();
        let donya_end = donya_start + "دنیا".len();
        let year_start = MIXED_SAMPLE.find("2026").unwrap();
        let year_end = year_start + "2026".len();
        let test_start = MIXED_SAMPLE.find("تست").unwrap();
        let test_end = test_start + "تست".len();

        let glyphs_in = |start: usize, end: usize| {
            snapshot
                .glyphs
                .iter()
                .filter(|g| g.start < end && g.end > start)
                .collect::<Vec<_>>()
        };

        let note_glyphs = glyphs_in(0, 5);
        let salam_glyphs = glyphs_in(salam_start, salam_end);
        let donya_glyphs = glyphs_in(donya_start, donya_end);
        let year_glyphs = glyphs_in(year_start, year_end);
        let test_glyphs = glyphs_in(test_start, test_end);

        assert!(!note_glyphs.is_empty());
        assert!(!salam_glyphs.is_empty());
        assert!(!donya_glyphs.is_empty());
        assert!(!year_glyphs.is_empty());
        assert!(!test_glyphs.is_empty());

        for g in salam_glyphs
            .iter()
            .chain(donya_glyphs.iter())
            .chain(test_glyphs.iter())
        {
            assert!(g.is_rtl, "Persian glyph must be RTL: {g:?}");
            assert!(
                vazir_ids.contains(&g.font_id),
                "Persian glyph should use bundled Vazirmatn font: {g:?}"
            );
            assert_ne!(g.glyph_id, 0, "Persian glyph must not be .notdef: {g:?}");
        }

        for g in note_glyphs.iter().chain(year_glyphs.iter()) {
            assert!(!g.is_rtl, "Latin/digit glyph must be LTR: {g:?}");
        }

        let avg_x = |gs: &[&engine::ShapedGlyphInfo]| -> f32 {
            gs.iter().map(|g| g.x + g.w * 0.5).sum::<f32>() / gs.len() as f32
        };

        let note_x = avg_x(&note_glyphs);
        let test_x = avg_x(&test_glyphs);
        let year_x = avg_x(&year_glyphs);
        let donya_x = avg_x(&donya_glyphs);
        let salam_x = avg_x(&salam_glyphs);

        assert!(
            note_x < test_x && test_x < year_x && year_x < donya_x && donya_x < salam_x,
            "expected visual BiDi order Note < تست < 2026 < دنیا < سلام, got {note_x}, {test_x}, {year_x}, {donya_x}, {salam_x}"
        );
    }

    #[test]
    fn mixed_string_grapheme_safe_hit_testing_and_caret_mapping() {
        let snapshot = shape_single_line(
            MIXED_SAMPLE,
            1,
            false,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            BASE_WIDTH,
            BASE_HEIGHT,
        );

        let valid_boundaries: Vec<usize> = MIXED_SAMPLE
            .grapheme_indices(true)
            .map(|(i, _)| i)
            .chain(std::iter::once(MIXED_SAMPLE.len()))
            .collect();

        for &boundary in &valid_boundaries {
            let x = snapshot.caret_x(boundary);
            assert!(x.is_finite(), "caret_x must be finite at {boundary}");
        }

        let salam_start = MIXED_SAMPLE.find("سلام").unwrap();
        let salam_end = salam_start + "سلام".len();
        let salam_glyphs: Vec<_> = snapshot
            .glyphs
            .iter()
            .filter(|g| g.start < salam_end && g.end > salam_start)
            .collect();
        let min_salam_x = salam_glyphs
            .iter()
            .map(|g| g.x)
            .fold(f32::INFINITY, f32::min);
        let max_salam_x = salam_glyphs
            .iter()
            .map(|g| g.x + g.w)
            .fold(f32::NEG_INFINITY, f32::max);
        let mid_salam_x = (min_salam_x + max_salam_x) * 0.5;

        let hit = snapshot.hit_test_x(mid_salam_x);
        assert!(
            valid_boundaries.contains(&hit),
            "hit {hit} must be a grapheme boundary"
        );
        assert!(
            hit >= salam_start && hit <= salam_end,
            "clicking middle of سلام should hit inside {salam_start}..={salam_end}, got {hit}"
        );

        assert_eq!(snapshot.hit_test_x(-100.0), 0);
        assert_eq!(snapshot.hit_test_x(10_000.0), MIXED_SAMPLE.len());

        let rtl_sample = "سلام دنیا 2026";
        let rtl_snap = shape_single_line(
            rtl_sample,
            2,
            false,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            BASE_WIDTH,
            BASE_HEIGHT,
        );
        assert!(rtl_snap.rtl, "Persian-leading line should be RTL base");
        assert_eq!(rtl_snap.hit_test_x(10_000.0), 0);
        assert_eq!(rtl_snap.hit_test_x(-100.0), rtl_sample.len());
    }

    #[test]
    fn mixed_string_selection_highlights_and_logical_clipboard_order() {
        let mut state = TextState::new();
        assert!(state.replace_text_in_range_utf16(None, MIXED_SAMPLE, false));
        assert_eq!(state.content(), MIXED_SAMPLE);

        let sel_end = MIXED_SAMPLE.find(" 2026").unwrap();
        state.select_range(0..sel_end);
        assert_eq!(state.selected_text(), "Note: سلام دنیا");

        let snapshot = shape_single_line(
            state.content(),
            state.revision(),
            false,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            BASE_WIDTH,
            BASE_HEIGHT,
        );
        let spans = snapshot.selection_spans(state.selected_range());
        assert!(!spans.is_empty());
        assert!(spans.iter().all(|&(_, w)| w > 0.0));

        // ZWNJ (half-space) grapheme safety in Persian words.
        let mut zwnj_state = TextState::new();
        assert!(zwnj_state.replace_text_in_range_utf16(None, "می\u{200C}خواهم", false));
        assert!(zwnj_state.backspace());
        assert_eq!(zwnj_state.content(), "می\u{200C}خواه");
        let zwnj_snap = shape_single_line(
            zwnj_state.content(),
            zwnj_state.revision(),
            false,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            BASE_WIDTH,
            BASE_HEIGHT,
        );
        assert!(zwnj_snap.rtl);
        assert!(!zwnj_snap.glyphs.is_empty());
    }

    #[test]
    fn utf16_ime_and_edit_operations_on_mixed_string() {
        let mut state = TextState::new();
        assert!(state.replace_text_in_range_utf16(None, "Note: سلام\nدنیا 🙂", false));
        assert_eq!(state.content(), "Note: سلام دنیا 🙂");

        let utf16_len = state.text_length_utf16();
        assert_eq!(utf16_len, state.content().encode_utf16().count());

        // IME preedit mark then commit.
        let end_utf16 = state.text_length_utf16();
        assert!(state.replace_and_mark_text_in_range_utf16(
            Some(end_utf16..end_utf16),
            " تست",
            Some(1..4),
            false,
        ));
        assert_eq!(state.content(), "Note: سلام دنیا 🙂 تست");
        assert!(state.marked_range().is_some());

        assert!(state.replace_text_in_range_utf16(None, " 2026 تست", false));
        assert_eq!(state.marked_range(), None);
        assert_eq!(state.content(), "Note: سلام دنیا 🙂 2026 تست");

        // RTL directional arrow movement.
        let mut rtl_state = TextState::new();
        assert!(rtl_state.replace_text_in_range_utf16(None, "سلام", false));
        rtl_state.move_to(0);
        rtl_state.move_left(true);
        assert_eq!(rtl_state.cursor_offset(), "س".len());
        rtl_state.move_right(true);
        assert_eq!(rtl_state.cursor_offset(), 0);
    }

    #[test]
    fn masked_password_shaping_ime_hit_test_and_raster_hide_plaintext() {
        let secret = "رمز-Pass🙂123";
        let masked_str = masked_display_text(secret);
        assert_eq!(masked_str.chars().count(), secret.graphemes(true).count());
        assert!(masked_str.chars().all(|ch| ch == MASK_CHAR));

        let masked_snap = shape_single_line(
            secret,
            1,
            true,
            FIELD_FONT_SIZE,
            FIELD_LINE_HEIGHT,
            FIELD_WIDTH,
            FIELD_HEIGHT,
        );
        assert!(masked_snap.masked);
        assert!(
            !masked_snap.rtl,
            "masked password must lay out as LTR bullets"
        );
        assert_eq!(masked_snap.glyphs.len(), secret.graphemes(true).count());
        assert!(
            masked_snap
                .glyphs
                .iter()
                .all(|g| !g.is_rtl && g.glyph_id != 0 && g.w > 0.0),
            "every masked bullet glyph must be valid LTR non-.notdef"
        );
        assert!(
            !masked_snap.matches(1, false, FIELD_WIDTH, FIELD_HEIGHT, FIELD_FONT_SIZE),
            "toggling masked state must invalidate cached ShapedSnapshot"
        );

        let boundaries: Vec<usize> = secret
            .grapheme_indices(true)
            .map(|(idx, _)| idx)
            .chain(std::iter::once(secret.len()))
            .collect();
        let mut prev_x = -1.0_f32;
        for &boundary in &boundaries {
            let x = masked_snap.caret_x(boundary);
            assert!(
                x > prev_x,
                "caret_x must advance monotonically: {x} <= {prev_x}"
            );
            prev_x = x;
        }
        for glyph in &masked_snap.glyphs {
            let hit = masked_snap.hit_test_x(glyph.x + glyph.w * 0.25);
            assert!(boundaries.contains(&hit));
            assert_eq!(hit, glyph.start);
        }

        // Active IME composition in a masked field must also render masked and underline cleanly.
        let mut ime_state = TextState::new();
        assert!(ime_state.replace_and_mark_text_in_range_utf16(None, "سلام", Some(0..4), true));
        let marked = ime_state
            .marked_range()
            .expect("IME preedit should be marked");
        let ime_snap = shape_single_line(
            ime_state.content(),
            ime_state.revision(),
            true,
            FIELD_FONT_SIZE,
            FIELD_LINE_HEIGHT,
            FIELD_WIDTH,
            FIELD_HEIGHT,
        );
        assert!(!ime_snap.rtl);
        assert_eq!(ime_snap.glyphs.len(), 4);
        let underline_spans = ime_snap.selection_spans(marked);
        assert!(!underline_spans.is_empty());
        assert!(underline_spans.iter().all(|&(_, w)| w > 0.0));

        // Rasterized masked pixels must be non-empty and distinct from unmasked plaintext.
        let plain_raster = rasterize_single_line_bgra(
            secret,
            FIELD_FONT_SIZE,
            FIELD_LINE_HEIGHT,
            (FIELD_WIDTH, FIELD_HEIGHT),
            0.0,
            1.0,
            TEXT_COLOR,
        );
        let masked_raster = rasterize_single_line_bgra(
            &masked_str,
            FIELD_FONT_SIZE,
            FIELD_LINE_HEIGHT,
            (FIELD_WIDTH, FIELD_HEIGHT),
            0.0,
            1.0,
            TEXT_COLOR,
        );
        let masked_ink = masked_raster
            .bgra
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[3] > 0)
            .count();
        assert!(masked_ink > 20, "masked bullets must produce visible ink");
        assert_ne!(
            plain_raster.bgra, masked_raster.bgra,
            "masked raster must not equal plaintext raster"
        );
    }

    #[test]
    fn masked_clipboard_is_blocked_and_unmasked_allows_copy() {
        let mut state = TextState::new();
        assert!(state.replace_text_in_range_utf16(None, "top-secret-رمز", true));
        state.select_all();

        assert_eq!(copyable_selection(&state, true), None);
        assert_eq!(
            copyable_selection(&state, false).as_deref(),
            Some("top-secret-رمز")
        );
    }

    #[test]
    fn single_line_rejects_enter_newlines_and_sanitizes_paste() {
        assert!(is_line_break_only("\n"));
        assert!(is_line_break_only("\r"));
        assert!(is_line_break_only("\r\n"));
        assert!(!is_line_break_only(""));
        assert!(!is_line_break_only(" "));
        assert!(!is_line_break_only("abc\n"));

        let mut search = TextState::new();
        assert!(search.replace_text_in_range_utf16(None, "query", false));
        search.select_range(0..2);
        let rev_before = search.revision();

        // Pure newline (Enter / Shift+Enter) must not insert newline/space or clobber selection.
        assert!(!search.replace_text_in_range_utf16(None, "\n", false));
        assert!(!search.replace_text_in_range_utf16(None, "\r\n", false));
        assert!(!search.replace_and_mark_text_in_range_utf16(None, "\n", None, false));
        assert_eq!(search.content(), "query");
        assert_eq!(search.selected_range(), 0..2);
        assert_eq!(search.revision(), rev_before);

        // Pasting password with trailing/embedded line breaks strips them instead of adding spaces.
        let mut password = TextState::new();
        assert!(password.replace_text_in_range_utf16(None, "s3cr3t\r\n", true));
        assert_eq!(password.content(), "s3cr3t");
        assert!(password.replace_text_in_range_utf16(None, "رمز\nعبور", true));
        assert_eq!(password.content(), "s3cr3tرمزعبور");
    }

    #[test]
    fn rasterize_mixed_string_produces_non_empty_bgra_pixels() {
        let out_1x = rasterize_single_line_bgra(
            MIXED_SAMPLE,
            BASE_FONT_SIZE,
            BASE_LINE_HEIGHT,
            (BASE_WIDTH, BASE_HEIGHT),
            0.0,
            1.0,
            TEXT_COLOR,
        );
        assert_eq!(
            out_1x.bgra.len(),
            (out_1x.width_px as usize) * (out_1x.height_px as usize) * 4
        );
        let non_empty_1x = out_1x
            .bgra
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[3] > 0)
            .count();
        assert!(
            non_empty_1x > 50,
            "expected rasterized ink pixels, got {non_empty_1x}"
        );

        let out_2x = rasterize_single_line_bgra(
            MIXED_SAMPLE,
            BASE_FONT_SIZE * 2.0,
            BASE_LINE_HEIGHT * 2.0,
            (BASE_WIDTH * 2.0, BASE_HEIGHT * 2.0),
            0.0,
            2.0,
            TEXT_COLOR,
        );
        assert!(out_2x.width_px > out_1x.width_px);
        assert!(out_2x.height_px > out_1x.height_px);
        let non_empty_2x = out_2x
            .bgra
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[3] > 0)
            .count();
        assert!(non_empty_2x > non_empty_1x);
    }
}
