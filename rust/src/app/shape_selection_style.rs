//! Phase 5.2 editing of already-drawn geometric shapes (`Edit::Shape(ShapeStroke)`)
//! via the native Properties Inspector and Floating Selection Bar, mirroring
//! `main:src/ui/components/{properties-panel,floating-props}.ts`:
//! - Independent interior fill color (including transparent / No Fill) + Studio
//!   Color Picker target `ColorPickerTarget::SelectionFill`
//! - Independent interior fill opacity (`0..=100%`, outline stays solid)
//! - Corner fillet radius (`0..=48px`) for `Rectangle` and closed `Polygon`
//! - Highlight Mode toggle (borderless translucent highlighter fill on closed shapes)
//! - Accurate applicability (`Line`/`Arrow` excluded from interior & highlight;
//!   `Ellipse` excluded from corner radius), mixed-selection aggregation, live
//!   previews without mutating `History`, atomic one-undo-per-gesture commits,
//!   and strict lock / read-only / revision / active-gesture guards.

use std::sync::Arc;

use gpui::Context;

use super::objects::{ObjectSelection, SelectGesture};
use super::{ColorPickerResolvedTarget, Editor, SelectionStylePreview};
use crate::document::{Edit, History};
use crate::ink::{
    FittedShape, SHAPE_MAX_CORNER_RADIUS, ShapeStroke, ShapeStrokeStyle,
    ShapeStyle as InkShapeStyle,
};
use crate::ui;

/// Default translucent fill opacity applied when enabling Highlight Mode from
/// an opaque or zero-opacity fill, or when toggling Fill on from zero opacity.
pub const DEFAULT_HIGHLIGHT_FILL_OPACITY: f32 = 0.35;

/// Geometric archetype of a selected shape used by the Properties Inspector
/// live style preview stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShapePreviewArchetype {
    Rectangle,
    Ellipse,
    Polygon,
    Line,
    Arrow,
}

#[inline]
pub fn shape_preview_archetype(shape: &FittedShape) -> ShapePreviewArchetype {
    match shape {
        FittedShape::Rectangle { .. } => ShapePreviewArchetype::Rectangle,
        FittedShape::Ellipse { .. } => ShapePreviewArchetype::Ellipse,
        FittedShape::Polygon { .. } => ShapePreviewArchetype::Polygon,
        FittedShape::Line { .. } | FittedShape::Polyline { .. } => ShapePreviewArchetype::Line,
        FittedShape::Arrow { .. } => ShapePreviewArchetype::Arrow,
    }
}

/// True when `edit` is an unlocked closed shape with an interior region
/// (`Rectangle`, `Ellipse`, or closed `Polygon` with `>= 3` vertices).
#[inline]
pub fn edit_supports_shape_fill(edit: &Edit) -> bool {
    match edit {
        Edit::Shape(s) => !s.locked && s.shape.is_closed_shape() && s.shape.has_interior(),
        Edit::Ink(_) | Edit::Text { .. } => false,
    }
}

/// True when `edit` is an unlocked shape that supports corner fillet rounding
/// (`Rectangle` or closed `Polygon` with `>= 3` vertices).
#[inline]
pub fn edit_supports_shape_corner_radius(edit: &Edit) -> bool {
    match edit {
        Edit::Shape(s) => !s.locked && s.shape.supports_corner_radius() && s.shape.has_interior(),
        Edit::Ink(_) | Edit::Text { .. } => false,
    }
}

/// Aggregated shape-style metadata for unlocked closed/corner shapes in a selection.
#[derive(Clone, Debug, PartialEq)]
pub struct SelectionShapeStyleSummary {
    /// Ascending sorted indices of unlocked closed shapes (`Rectangle`, `Ellipse`, closed `Polygon`).
    pub closed_shape_indices: Vec<usize>,
    /// Ascending sorted indices of unlocked corner-supporting shapes (`Rectangle`, closed `Polygon`).
    pub corner_shape_indices: Vec<usize>,
    /// Primary fill color from the first unlocked closed shape (`None` = transparent).
    pub primary_fill_color: Option<u32>,
    /// Stroke RGB of the first unlocked closed shape (fallback color when enabling fill / picker).
    pub primary_stroke_color: u32,
    /// Displayed independent fill opacity (`0.0` when transparent, else `style.fill_opacity`).
    pub primary_fill_opacity: f32,
    /// True when the primary closed shape renders a visible interior fill.
    pub primary_has_fill: bool,
    /// True when the primary closed shape is in Highlight Mode.
    pub primary_highlight_mode: bool,
    /// True when the primary closed shape paints an outline stroke.
    pub primary_outline: bool,
    /// Stroke dash style of the primary closed shape.
    pub primary_stroke_style: ShapeStrokeStyle,
    /// Effective corner radius (`0.0..=48.0`) from the first unlocked corner-supporting shape.
    pub primary_corner_radius: f32,
    /// True when selected unlocked closed shapes disagree on fill color.
    pub mixed_fill_color: bool,
    /// True when selected unlocked closed shapes disagree on displayed fill opacity.
    pub mixed_fill_opacity: bool,
    /// True when selected unlocked closed shapes disagree on highlight mode.
    pub mixed_highlight_mode: bool,
    /// True when selected unlocked corner-supporting shapes disagree on corner radius.
    pub mixed_corner_radius: bool,
    /// True when every unlocked styled annotation in the selection is a closed shape
    /// (used by the floating bar to hide the redundant general opacity slider).
    pub all_editable_styled_are_closed_shapes: bool,
}

/// Floating selection bar snapshot for closed-shape fill & highlight controls.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatingShapeFillControl {
    pub fill_color: Option<u32>,
    pub fallback_stroke_color: u32,
    pub fill_opacity: f32,
    pub has_fill: bool,
    pub highlight_mode: bool,
    pub picker_open: bool,
}

impl FloatingShapeFillControl {
    pub(super) fn from_summary(ss: &SelectionShapeStyleSummary, picker_open: bool) -> Self {
        Self {
            fill_color: ss.primary_fill_color,
            fallback_stroke_color: ss.primary_stroke_color,
            fill_opacity: ss.primary_fill_opacity,
            has_fill: ss.primary_has_fill,
            highlight_mode: ss.primary_highlight_mode,
            picker_open,
        }
    }
}

/// Floating selection bar snapshot for shape corner-radius control.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatingCornerRadiusControl {
    pub corner_radius: f32,
}

/// Properties Inspector snapshot for Phase 5.2 shape-specific controls.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PropertiesShapeStyleSnapshot {
    pub closed_shape_count: usize,
    pub corner_shape_count: usize,
    pub fill_color: Option<u32>,
    pub fallback_stroke_color: u32,
    pub fill_opacity: f32,
    pub has_fill: bool,
    pub highlight_mode: bool,
    pub outline: bool,
    pub stroke_style: ShapeStrokeStyle,
    /// `Some(radius)` iff `corner_shape_count > 0`.
    pub corner_radius: Option<f32>,
    pub mixed_fill_color: bool,
    pub mixed_fill_opacity: bool,
    pub mixed_highlight_mode: bool,
    pub mixed_corner_radius: bool,
    pub fill_picker_open: bool,
}

impl PropertiesShapeStyleSnapshot {
    pub(super) fn from_summary(ss: &SelectionShapeStyleSummary, fill_picker_open: bool) -> Self {
        Self {
            closed_shape_count: ss.closed_shape_indices.len(),
            corner_shape_count: ss.corner_shape_indices.len(),
            fill_color: ss.primary_fill_color,
            fallback_stroke_color: ss.primary_stroke_color,
            fill_opacity: ss.primary_fill_opacity,
            has_fill: ss.primary_has_fill,
            highlight_mode: ss.primary_highlight_mode,
            outline: ss.primary_outline,
            stroke_style: ss.primary_stroke_style,
            corner_radius: (!ss.corner_shape_indices.is_empty())
                .then_some(ss.primary_corner_radius),
            mixed_fill_color: ss.mixed_fill_color,
            mixed_fill_opacity: ss.mixed_fill_opacity,
            mixed_highlight_mode: ss.mixed_highlight_mode,
            mixed_corner_radius: ss.mixed_corner_radius,
            fill_picker_open,
        }
    }
}

/// Optional live-preview overrides applied uniformly across canvas, floating
/// selection bar, and Properties Inspector via [`resolve_shape_preview_style`].
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ShapeStylePreviewInput<'a> {
    pub fill_color: Option<(u32, &'a [usize])>,
    pub fill_opacity: Option<(f32, &'a [usize])>,
    pub corner_radius: Option<(f32, &'a [usize])>,
}

/// Resolves an active `SelectionFill` color-picker live preview `(rgb, indices)`
/// only after the user has interacted with the picker (`preview_active == true`)
/// and only when the picker matches the current tab, history revision, and page.
pub(super) fn active_selection_fill_preview(
    target: &ColorPickerResolvedTarget,
    current_color: u32,
    preview_active: bool,
    read_only: bool,
    tab_uid: u64,
    revision: u64,
    page: usize,
) -> Option<(u32, &[usize])> {
    if read_only || !preview_active {
        return None;
    }
    if let ColorPickerResolvedTarget::SelectionFill {
        tab_uid: target_tab,
        revision: target_rev,
        page: target_page,
        indices,
    } = target
        && *target_tab == tab_uid
        && *target_rev == revision
        && *target_page == page
    {
        Some((current_color & 0x00FF_FFFF, indices.as_slice()))
    } else {
        None
    }
}

/// Computes shape-specific style metadata across all unlocked closed and
/// corner-supporting shapes in `sel` on `sel.page`.
/// Returns `None` when the selection contains no unlocked closed shapes.
pub(super) fn selection_shape_style_summary(
    sel: &ObjectSelection,
    edits: &[Edit],
) -> Option<SelectionShapeStyleSummary> {
    selection_shape_style_summary_with_preview(sel, edits, ShapeStylePreviewInput::default())
}

/// Computes shape-specific style metadata across all unlocked closed and
/// corner-supporting shapes in `sel` on `sel.page`, applying any active live
/// previews (`SelectionFill` picker, fill-opacity slider, corner-radius slider)
/// through the exact same [`resolve_shape_preview_style`] /
/// [`next_style_for_fill_color`] transition used by canvas rendering and commit.
pub(super) fn selection_shape_style_summary_with_preview(
    sel: &ObjectSelection,
    edits: &[Edit],
    preview: ShapeStylePreviewInput<'_>,
) -> Option<SelectionShapeStyleSummary> {
    let mut closed_shape_indices = Vec::with_capacity(sel.indices.len());
    let mut corner_shape_indices = Vec::with_capacity(sel.indices.len());
    let mut editable_styled_count = 0usize;

    let mut primary_fill_color: Option<Option<u32>> = None;
    let mut primary_stroke_color: Option<u32> = None;
    let mut primary_fill_opacity: Option<f32> = None;
    let mut primary_has_fill: Option<bool> = None;
    let mut primary_highlight_mode: Option<bool> = None;
    let mut primary_outline: Option<bool> = None;
    let mut primary_stroke_style: Option<ShapeStrokeStyle> = None;
    let mut primary_corner_radius: Option<f32> = None;

    let mut mixed_fill_color = false;
    let mut mixed_fill_opacity = false;
    let mut mixed_highlight_mode = false;
    let mut mixed_corner_radius = false;

    for &idx in &sel.indices {
        let edit = edits.get(idx)?;
        if edit.page() != sel.page {
            return None;
        }
        if edit.is_locked() {
            continue;
        }
        if edit.supports_style() {
            editable_styled_count += 1;
        }
        let Edit::Shape(sh) = edit else {
            continue;
        };
        if !(sh.shape.is_closed_shape() && sh.shape.has_interior()) {
            continue;
        }
        closed_shape_indices.push(idx);
        let preview_fill_col = preview
            .fill_color
            .filter(|(_, indices)| indices.binary_search(&idx).is_ok())
            .map(|(color, _)| color);
        let preview_fill_op = preview
            .fill_opacity
            .filter(|(_, indices)| indices.binary_search(&idx).is_ok())
            .map(|(op, _)| op);
        let preview_corner = preview
            .corner_radius
            .filter(|(_, indices)| indices.binary_search(&idx).is_ok())
            .map(|(rad, _)| rad);
        let style = if preview_fill_col.is_some()
            || preview_fill_op.is_some()
            || preview_corner.is_some()
        {
            resolve_shape_preview_style(sh, preview_fill_col, preview_fill_op, preview_corner)
        } else {
            sh.style.sanitized()
        };
        // Only closed shapes with an interior reach this point. Read the resolved
        // style directly so moving a slider never clones polygon vertex buffers.
        let eff_hl = style.highlight_mode;
        let has_fill = eff_hl || (style.fill_color.is_some() && style.fill_opacity > 0.0);
        let eff_fill_col = has_fill.then(|| style.fill_color.unwrap_or(sh.color) & 0x00FF_FFFF);
        let eff_fill_op = if has_fill { style.fill_opacity } else { 0.0 };

        if let Some(first_fc) = primary_fill_color {
            if first_fc != eff_fill_col {
                mixed_fill_color = true;
            }
        } else {
            primary_fill_color = Some(eff_fill_col);
            primary_stroke_color = Some(sh.color & 0x00FF_FFFF);
            primary_fill_opacity = Some(eff_fill_op);
            primary_has_fill = Some(has_fill);
            primary_highlight_mode = Some(eff_hl);
            primary_outline = Some(!eff_hl && (style.outline || !has_fill));
            primary_stroke_style = Some(style.stroke_style);
        }
        if let Some(first_fo) = primary_fill_opacity
            && (first_fo - eff_fill_op).abs() > 0.005
        {
            mixed_fill_opacity = true;
        }
        if let Some(first_hl) = primary_highlight_mode
            && first_hl != eff_hl
        {
            mixed_highlight_mode = true;
        }

        if sh.shape.supports_corner_radius() {
            corner_shape_indices.push(idx);
            let r = style.corner_radius.clamp(0.0, SHAPE_MAX_CORNER_RADIUS);
            if let Some(first_r) = primary_corner_radius {
                if (first_r - r).abs() > 0.25 {
                    mixed_corner_radius = true;
                }
            } else {
                primary_corner_radius = Some(r);
            }
        }
    }

    if closed_shape_indices.is_empty() {
        return None;
    }

    let all_editable_styled_are_closed_shapes =
        editable_styled_count > 0 && closed_shape_indices.len() == editable_styled_count;

    Some(SelectionShapeStyleSummary {
        closed_shape_indices,
        corner_shape_indices,
        primary_fill_color: primary_fill_color.unwrap_or(None),
        primary_stroke_color: primary_stroke_color.unwrap_or(0x6366f1),
        primary_fill_opacity: primary_fill_opacity.unwrap_or(0.0),
        primary_has_fill: primary_has_fill.unwrap_or(false),
        primary_highlight_mode: primary_highlight_mode.unwrap_or(false),
        primary_outline: primary_outline.unwrap_or(true),
        primary_stroke_style: primary_stroke_style.unwrap_or(ShapeStrokeStyle::Solid),
        primary_corner_radius: primary_corner_radius.unwrap_or(0.0),
        mixed_fill_color,
        mixed_fill_opacity,
        mixed_highlight_mode,
        mixed_corner_radius,
        all_editable_styled_are_closed_shapes,
    })
}

/// Returns the geometric archetype of the first unlocked styled annotation if it
/// is an `Edit::Shape`, or `None` if the primary styled item is Ink or absent.
pub(super) fn primary_shape_archetype(
    sel: &ObjectSelection,
    edits: &[Edit],
) -> Option<ShapePreviewArchetype> {
    for &idx in &sel.indices {
        let edit = edits.get(idx)?;
        if edit.page() != sel.page {
            return None;
        }
        if edit.is_locked() || !edit.supports_style() {
            continue;
        }
        return match edit {
            Edit::Shape(sh) => Some(shape_preview_archetype(&sh.shape)),
            Edit::Ink(_) | Edit::Text { .. } => None,
        };
    }
    None
}

// ============================================================================
// Pure parsers & formatters for Properties Inspector & Floating Bar inputs
// ============================================================================

/// Formats an optional fill RGB (`0xRRGGBB`) for the Properties Inspector hex
/// input: `None` -> `""` (empty placeholder `"None"`), `Some(rgb)` -> `"#RRGGBB"`.
#[inline]
pub fn format_fill_hex_input(fill_color: Option<u32>) -> String {
    match fill_color {
        Some(rgb) => ui::format_hex_upper(rgb),
        None => String::new(),
    }
}

/// Parses a Properties Inspector Fill Hex string:
/// - Empty / whitespace (or `"none"` / `"transparent"`, case-insensitive) -> `Some(None)` (transparent)
/// - Valid `#RGB`, `#RRGGBB`, `#RRGGBBAA` (with or without `#`) -> `Some(Some(0xRRGGBB))`
/// - Invalid text -> `None`
pub fn parse_fill_hex_input(raw: &str) -> Option<Option<u32>> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("none")
        || trimmed.eq_ignore_ascii_case("transparent")
    {
        return Some(None);
    }
    ui::normalize_hex_color(trimmed).map(Some)
}

/// Converts a fill opacity (`0.0..=1.0`) into its integer display percentage (`0..=100`).
#[inline]
pub fn fill_opacity_to_pct(fill_opacity: f32) -> u32 {
    if fill_opacity.is_finite() {
        (fill_opacity * 100.0).round().clamp(0.0, 100.0) as u32
    } else {
        0
    }
}

/// Parses a user-typed Fill Opacity percentage (`"0"`, `"35%"`, `"100"` -> `Some(0..=100)`).
pub fn parse_fill_opacity_pct_input(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.strip_suffix('%').unwrap_or(trimmed).trim();
    let v: f32 = stripped.parse().ok()?;
    if !v.is_finite() {
        return None;
    }
    Some(v.round().clamp(0.0, 100.0) as u32)
}

/// Formats a corner radius (`0..=48` px) cleanly as an integer string.
#[inline]
pub fn format_corner_radius(radius: f32) -> String {
    let r = if radius.is_finite() {
        radius.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS) as u32
    } else {
        0
    };
    r.to_string()
}

/// Parses a user-typed Corner Radius string (`"0"`, `"12"`, `"18px"` -> `Some(0.0..=48.0)`).
pub fn parse_corner_radius_input(raw: &str) -> Option<f32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_suffix("px")
        .or_else(|| trimmed.strip_suffix("PX"))
        .unwrap_or(trimmed)
        .trim();
    let v: f32 = stripped.parse().ok()?;
    if !v.is_finite() {
        return None;
    }
    Some(v.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS))
}

// ============================================================================
// Pure style-transition & live-preview resolution helpers
// ============================================================================

/// Computes the next [`InkShapeStyle`] when applying a fill color (`Some(rgb)` or
/// `None` transparent) to a closed `shape`.
pub fn next_style_for_fill_color(shape: &ShapeStroke, fill_color: Option<u32>) -> InkShapeStyle {
    let mut style = shape.style.sanitized();
    match fill_color {
        Some(rgb) => {
            style.fill_color = Some(rgb & 0x00FF_FFFF);
            if style.fill_opacity <= 0.0 {
                style.fill_opacity = if style.highlight_mode {
                    DEFAULT_HIGHLIGHT_FILL_OPACITY
                } else {
                    1.0
                };
            }
        }
        None => {
            style.fill_color = None;
            // Clearing fill on a Highlight Mode or borderless shape restores outline
            // so the shape returns to an outlined hollow shape rather than becoming invisible.
            if style.highlight_mode {
                style.highlight_mode = false;
            }
            style.outline = true;
        }
    }
    style
}

/// Computes the next [`InkShapeStyle`] when setting independent `fill_opacity` (`0.0..=1.0`)
/// on a closed `shape`, matching `main:properties-panel.ts` & `floating-props.ts`:
/// - `0.0`: clears fill to transparent (`fill_color = None`, exits highlight mode if on, restores outline).
/// - `> 0.0`: preserves existing fill color or falls back to `shape.color` (stroke RGB).
pub fn next_style_for_fill_opacity(shape: &ShapeStroke, fill_opacity: f32) -> InkShapeStyle {
    let mut style = shape.style.sanitized();
    let op = if fill_opacity.is_finite() {
        (fill_opacity * 100.0).round().clamp(0.0, 100.0) / 100.0
    } else {
        style.fill_opacity
    };
    if op <= 0.0 {
        style.fill_color = None;
        style.fill_opacity = 0.0;
        if style.highlight_mode {
            style.highlight_mode = false;
        }
        style.outline = true;
    } else {
        if style.fill_color.is_none() {
            style.fill_color = Some(shape.color & 0x00FF_FFFF);
        }
        style.fill_opacity = op;
    }
    style
}

/// Computes the next [`InkShapeStyle`] when setting `corner_radius` (`0.0..=48.0`)
/// on a corner-supporting shape (`Rectangle` / closed `Polygon`).
pub fn next_style_for_corner_radius(shape: &ShapeStroke, corner_radius: f32) -> InkShapeStyle {
    let mut style = shape.style.sanitized();
    if shape.shape.supports_corner_radius() && corner_radius.is_finite() {
        style.corner_radius = corner_radius.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS);
    }
    style
}

/// Computes the next [`InkShapeStyle`] when toggling Highlight Mode on a closed shape,
/// matching `main:properties-panel.ts` & `floating-props.ts`:
/// - `enabled == true`: enables `highlight_mode`, clears `outline`, ensures a non-transparent
///   fill color (falling back to `shape.color`), and adjusts opaque/near-zero fill opacity
///   (`>= 0.85` or `<= 0.05`) to `0.35`.
/// - `enabled == false`: disables `highlight_mode` and restores `outline = true` while
///   preserving `fill_color`, `fill_opacity`, `corner_radius`, and `stroke_style`.
pub fn next_style_for_highlight_mode(shape: &ShapeStroke, enabled: bool) -> InkShapeStyle {
    let mut style = shape.style.sanitized();
    if !shape.shape.is_closed_shape() || !shape.shape.has_interior() {
        return style;
    }
    if enabled {
        style.highlight_mode = true;
        style.outline = false;
        if style.fill_color.is_none() {
            style.fill_color = Some(shape.color & 0x00FF_FFFF);
        }
        if style.fill_opacity >= 0.85 || style.fill_opacity <= 0.05 {
            style.fill_opacity = DEFAULT_HIGHLIGHT_FILL_OPACITY;
        }
    } else {
        style.highlight_mode = false;
        style.outline = true;
    }
    style
}

/// Resolves the live-preview [`InkShapeStyle`] for painting `shape` on canvas
/// without mutating committed `History`, combining optional `SelectionFill`
/// color picker preview, `fill_opacity` slider preview, and `corner_radius`
/// slider preview while strictly respecting per-shape applicability.
pub fn resolve_shape_preview_style(
    shape: &ShapeStroke,
    preview_fill_color: Option<u32>,
    preview_fill_opacity: Option<f32>,
    preview_corner_radius: Option<f32>,
) -> InkShapeStyle {
    let mut style = shape.style.sanitized();
    let is_closed = shape.shape.is_closed_shape() && shape.shape.has_interior();
    if is_closed {
        if let Some(fill_rgb) = preview_fill_color {
            let tmp = ShapeStroke {
                style,
                ..shape.clone()
            };
            style = next_style_for_fill_color(&tmp, Some(fill_rgb));
        }
        if let Some(fill_op) = preview_fill_opacity {
            let tmp = ShapeStroke {
                style,
                ..shape.clone()
            };
            style = next_style_for_fill_opacity(&tmp, fill_op);
        }
    }
    if shape.shape.supports_corner_radius()
        && shape.shape.has_interior()
        && let Some(rad) = preview_corner_radius
    {
        style.corner_radius = rad.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS);
    }
    style
}

#[inline]
fn shape_styles_equal(a: InkShapeStyle, b: InkShapeStyle) -> bool {
    let a = a.sanitized();
    let b = b.sanitized();
    a.fill_color == b.fill_color
        && (a.fill_opacity - b.fill_opacity).abs() <= 1e-4
        && (a.corner_radius - b.corner_radius).abs() <= 1e-4
        && a.highlight_mode == b.highlight_mode
        && a.outline == b.outline
        && a.stroke_style == b.stroke_style
}

/// Applies any shape-specific fields (`fill_opacity`, `corner_radius`) from a
/// committed [`SelectionStylePreview`] to `edit`, returning `Some(updated)` only
/// when the shape's [`InkShapeStyle`] actually changed.
pub(super) fn apply_shape_preview_fields_to_edit(
    orig: &Edit,
    current: &Edit,
    preview_fill_opacity: Option<f32>,
    preview_corner_radius: Option<f32>,
) -> Option<Edit> {
    let (Edit::Shape(orig_sh), Edit::Shape(cur_sh)) = (orig, current) else {
        return None;
    };
    if orig_sh.locked {
        return None;
    }
    let next_style =
        resolve_shape_preview_style(cur_sh, None, preview_fill_opacity, preview_corner_radius);
    if shape_styles_equal(orig_sh.style, next_style) {
        return None;
    }
    Some(Edit::Shape(cur_sh.with_style(next_style)))
}

// ============================================================================
// Pure state-machine mutations (ONE atomic undo/redo step per gesture)
// ============================================================================

/// Applies `fill_color` (`Some(0xRRGGBB)` or `None` transparent) to all unlocked
/// closed shapes in the active selection as ONE atomic undo/redo step.
pub(super) fn apply_fill_color_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    fill_color: Option<u32>,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let target_rgb = fill_color.map(|c| c & 0x00FF_FFFF);
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if !edit_supports_shape_fill(edit) {
            continue;
        }
        let Edit::Shape(sh) = edit else {
            continue;
        };
        let next_style = next_style_for_fill_color(sh, target_rgb);
        if shape_styles_equal(sh.style, next_style) {
            continue;
        }
        updates.push((idx, Edit::Shape(sh.with_style(next_style))));
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Toggles interior fill on/off for all unlocked closed shapes in the active
/// selection as ONE atomic undo/redo step (matching `floating-props.ts` `#fp-fill-toggle`).
pub(super) fn toggle_fill_on_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let Some(summary) = selection_shape_style_summary(sel, &history.edits) else {
        return false;
    };
    let turn_off = summary.primary_has_fill;
    let mut updates = Vec::with_capacity(summary.closed_shape_indices.len());
    for &idx in &summary.closed_shape_indices {
        let Some(Edit::Shape(sh)) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        let next_style = if turn_off {
            next_style_for_fill_color(sh, None)
        } else {
            let mut s = sh.style.sanitized();
            if s.fill_color.is_none() {
                s.fill_color = Some(sh.color & 0x00FF_FFFF);
            }
            if s.fill_opacity <= 0.0 {
                s.fill_opacity = DEFAULT_HIGHLIGHT_FILL_OPACITY;
            }
            s
        };
        if !shape_styles_equal(sh.style, next_style) {
            updates.push((idx, Edit::Shape(sh.with_style(next_style))));
        }
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Applies independent `fill_opacity` (`0.0..=1.0`) to all unlocked closed shapes
/// in the active selection as ONE atomic undo/redo step without changing outline `opacity`.
pub(super) fn apply_fill_opacity_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    fill_opacity: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !fill_opacity.is_finite() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if !edit_supports_shape_fill(edit) {
            continue;
        }
        let Edit::Shape(sh) = edit else {
            continue;
        };
        let next_style = next_style_for_fill_opacity(sh, fill_opacity);
        if shape_styles_equal(sh.style, next_style) {
            continue;
        }
        updates.push((idx, Edit::Shape(sh.with_style(next_style))));
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Applies `corner_radius` (`0.0..=48.0`) to all unlocked corner-supporting shapes
/// (`Rectangle` and closed `Polygon`) in the active selection as ONE atomic undo/redo step.
pub(super) fn apply_corner_radius_to_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    target_indices: Option<&[usize]>,
    corner_radius: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !corner_radius.is_finite() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        if let Some(allowed) = target_indices
            && !allowed.contains(&idx)
        {
            continue;
        }
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if !edit_supports_shape_corner_radius(edit) {
            continue;
        }
        let Edit::Shape(sh) = edit else {
            continue;
        };
        let next_style = next_style_for_corner_radius(sh, corner_radius);
        if shape_styles_equal(sh.style, next_style) {
            continue;
        }
        updates.push((idx, Edit::Shape(sh.with_style(next_style))));
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Sets Highlight Mode (`enabled`) on all unlocked closed shapes in the active
/// selection as ONE atomic undo/redo step.
pub(super) fn set_highlight_mode_on_selection_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &mut History,
    read_only: bool,
    enabled: bool,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() {
        return false;
    }
    let Some(sel) = object.as_mut() else {
        return false;
    };
    if sel.revision != history.revision {
        *object = None;
        return false;
    }
    if sel.is_dragging() || sel.indices.is_empty() {
        return false;
    }
    let mut updates = Vec::with_capacity(sel.indices.len());
    for &idx in &sel.indices {
        let Some(edit) = history.edits.get(idx) else {
            *object = None;
            return false;
        };
        if edit.page() != sel.page {
            *object = None;
            return false;
        }
        if !edit_supports_shape_fill(edit) {
            continue;
        }
        let Edit::Shape(sh) = edit else {
            continue;
        };
        let next_style = next_style_for_highlight_mode(sh, enabled);
        if shape_styles_equal(sh.style, next_style) {
            continue;
        }
        updates.push((idx, Edit::Shape(sh.with_style(next_style))));
    }
    if updates.is_empty() || !history.replace_edits(updates) {
        return false;
    }
    sel.revision = history.revision;
    sel.drag = None;
    true
}

/// Updates an in-flight live fill-opacity preview without mutating `History`.
#[allow(clippy::too_many_arguments)]
pub(super) fn update_selection_fill_opacity_preview_state(
    preview: &mut Option<SelectionStylePreview>,
    object: &Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &History,
    tab_uid: u64,
    read_only: bool,
    fill_opacity: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !fill_opacity.is_finite() {
        *preview = None;
        return false;
    }
    let Some(sel) = object
        .as_ref()
        .filter(|s| s.revision == history.revision && !s.is_dragging() && !s.indices.is_empty())
    else {
        *preview = None;
        return false;
    };
    let Some(summary) = selection_shape_style_summary(sel, &history.edits) else {
        *preview = None;
        return false;
    };
    let pct = (fill_opacity * 100.0).round().clamp(0.0, 100.0);
    let snapped = (pct / 100.0).clamp(0.0, 1.0);

    let can_reuse = preview.as_ref().is_some_and(|p| {
        p.tab_uid == tab_uid
            && p.revision == history.revision
            && p.page == sel.page
            && p.indices == summary.closed_shape_indices
    });
    if can_reuse {
        let p = preview.as_mut().unwrap();
        if p.fill_opacity
            .is_some_and(|prev| (prev - snapped).abs() <= 1e-4)
        {
            return false;
        }
        p.fill_opacity = Some(snapped);
        return true;
    }

    *preview = Some(SelectionStylePreview {
        tab_uid,
        revision: history.revision,
        page: sel.page,
        indices: summary.closed_shape_indices,
        width: None,
        opacity: None,
        fill_opacity: Some(snapped),
        corner_radius: None,
        ink_outlines: Vec::<(usize, Arc<[crate::ink::OutlineCmd]>)>::new(),
        cached_width_q: None,
    });
    true
}

/// Updates an in-flight live corner-radius preview without mutating `History`.
#[allow(clippy::too_many_arguments)]
pub(super) fn update_selection_corner_radius_preview_state(
    preview: &mut Option<SelectionStylePreview>,
    object: &Option<ObjectSelection>,
    select_gesture: &Option<SelectGesture>,
    history: &History,
    tab_uid: u64,
    read_only: bool,
    corner_radius: f32,
) -> bool {
    if read_only || select_gesture.is_some() || history.is_erasing() || !corner_radius.is_finite() {
        *preview = None;
        return false;
    }
    let Some(sel) = object
        .as_ref()
        .filter(|s| s.revision == history.revision && !s.is_dragging() && !s.indices.is_empty())
    else {
        *preview = None;
        return false;
    };
    let Some(summary) = selection_shape_style_summary(sel, &history.edits) else {
        *preview = None;
        return false;
    };
    if summary.corner_shape_indices.is_empty() {
        *preview = None;
        return false;
    }
    let snapped = corner_radius.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS);

    let can_reuse = preview.as_ref().is_some_and(|p| {
        p.tab_uid == tab_uid
            && p.revision == history.revision
            && p.page == sel.page
            && p.indices == summary.corner_shape_indices
    });
    if can_reuse {
        let p = preview.as_mut().unwrap();
        if p.corner_radius
            .is_some_and(|prev| (prev - snapped).abs() <= 1e-4)
        {
            return false;
        }
        p.corner_radius = Some(snapped);
        return true;
    }

    *preview = Some(SelectionStylePreview {
        tab_uid,
        revision: history.revision,
        page: sel.page,
        indices: summary.corner_shape_indices,
        width: None,
        opacity: None,
        fill_opacity: None,
        corner_radius: Some(snapped),
        ink_outlines: Vec::new(),
        cached_width_q: None,
    });
    true
}

// ============================================================================
// Editor handlers (keeps app/mod.rs & objects.rs surgical)
// ============================================================================

impl Editor {
    fn can_edit_selection_shape_style(&self, allow_color_picker: bool) -> bool {
        let blocked_overlay = if allow_color_picker {
            self.has_menu_or_modal_overlay_except_color_picker()
        } else {
            self.has_menu_or_modal_overlay()
        };
        !self.tab.read_only
            && !self.tab.sizes.is_empty()
            && !self.state.show_shelf
            && !self.renderer.loading
            && !blocked_overlay
            && self.state.tool.is_selection_tool()
            && !self.state.text_only_selection
            && !self.ink.is_active()
            && self.shape_drag.is_none()
            && self.freeform_draw.is_none()
    }

    pub(super) fn apply_fill_color_to_selection(
        &mut self,
        fill_color: Option<u32>,
        target_indices: Option<&[usize]>,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(true) {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = apply_fill_color_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            target_indices,
            fill_color,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn toggle_fill_on_selection(&mut self, cx: &mut Context<Self>) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = toggle_fill_on_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn apply_fill_opacity_to_selection(
        &mut self,
        fill_opacity: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = apply_fill_opacity_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            None,
            fill_opacity,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn apply_corner_radius_to_selection(
        &mut self,
        corner_radius: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = apply_corner_radius_to_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            None,
            corner_radius,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn set_highlight_mode_on_selection(
        &mut self,
        enabled: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            return false;
        }
        self.state.selection_style_preview = None;
        let changed = set_highlight_mode_on_selection_state(
            &mut self.object,
            &self.select_gesture,
            &mut self.tab.history,
            self.tab.read_only,
            enabled,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn preview_selection_fill_opacity(
        &mut self,
        fill_opacity: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            self.state.selection_style_preview = None;
            return false;
        }
        let changed = update_selection_fill_opacity_preview_state(
            &mut self.state.selection_style_preview,
            &self.object,
            &self.select_gesture,
            &self.tab.history,
            self.tab.uid,
            self.tab.read_only,
            fill_opacity,
        );
        if changed {
            cx.notify();
        }
        changed
    }

    pub(super) fn preview_selection_corner_radius(
        &mut self,
        corner_radius: f32,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.can_edit_selection_shape_style(false) {
            self.state.selection_style_preview = None;
            return false;
        }
        let changed = update_selection_corner_radius_preview_state(
            &mut self.state.selection_style_preview,
            &self.object,
            &self.select_gesture,
            &self.tab.history,
            self.tab.uid,
            self.tab.read_only,
            corner_radius,
        );
        if changed {
            cx.notify();
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::objects::{
        ObjectSelection, SelectGesture, commit_selection_style_preview_state,
    };
    use crate::ink::{PageRect, PenMode, SmoothingPreset, Stroke, StrokeKind, StrokePoint, Vec2};
    use crate::input::{PressureCurve, PressureStrength};

    fn make_rect(
        page: usize,
        x: f32,
        y: f32,
        color: u32,
        style: InkShapeStyle,
        locked: bool,
    ) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x,
                    y,
                    width: 100.0,
                    height: 60.0,
                },
            },
            color,
            width: 3.0,
            opacity: 0.9,
            style,
            locked,
            rotation: 0.0,
        })
    }

    fn make_ellipse(page: usize, color: u32, style: InkShapeStyle, locked: bool) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Ellipse {
                cx: 220.0,
                cy: 120.0,
                rx: 50.0,
                ry: 35.0,
            },
            color,
            width: 2.5,
            opacity: 1.0,
            style,
            locked,
            rotation: 0.0,
        })
    }

    fn make_polygon(page: usize, color: u32, style: InkShapeStyle, locked: bool) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(50.0, 200.0),
                    Vec2::new(130.0, 200.0),
                    Vec2::new(90.0, 270.0),
                ],
            },
            color,
            width: 2.0,
            opacity: 1.0,
            style,
            locked,
            rotation: 0.0,
        })
    }

    fn make_line(page: usize, color: u32) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Line {
                p0: Vec2::new(10.0, 10.0),
                p1: Vec2::new(90.0, 50.0),
            },
            color,
            width: 2.0,
            opacity: 1.0,
            style: InkShapeStyle::default(),
            locked: false,
            rotation: 0.0,
        })
    }

    fn make_arrow(page: usize, color: u32) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Arrow {
                p0: Vec2::new(10.0, 80.0),
                p1: Vec2::new(90.0, 120.0),
            },
            color,
            width: 2.0,
            opacity: 1.0,
            style: InkShapeStyle::default(),
            locked: false,
            rotation: 0.0,
        })
    }

    fn make_pen(page: usize, color: u32) -> Edit {
        Edit::Ink(Stroke::from_parts(
            page,
            StrokeKind::Pen(PenMode::Basic),
            3.0,
            color,
            1.0,
            false,
            PressureCurve::Linear,
            PressureStrength::Balanced,
            SmoothingPreset::default(),
            vec![
                StrokePoint::new(10.0, 10.0, 0.5),
                StrokePoint::new(40.0, 30.0, 0.5),
            ],
        ))
    }

    fn history_with(edits: Vec<Edit>) -> History {
        let mut h = History::default();
        for e in edits {
            h.push(e);
        }
        h
    }

    fn undo_depth(h: &History) -> usize {
        h.timeline().iter().filter(|e| !e.undone).count()
    }

    #[test]
    fn shape_style_parsers_and_formatters_handle_transparent_clamping_and_invalid_values() {
        assert_eq!(format_fill_hex_input(None), "");
        assert_eq!(format_fill_hex_input(Some(0x3b82f6)), "#3B82F6");

        assert_eq!(parse_fill_hex_input(""), Some(None));
        assert_eq!(parse_fill_hex_input("   "), Some(None));
        assert_eq!(parse_fill_hex_input("None"), Some(None));
        assert_eq!(parse_fill_hex_input("transparent"), Some(None));
        assert_eq!(parse_fill_hex_input("#f0a"), Some(Some(0xff00aa)));
        assert_eq!(parse_fill_hex_input(" 3b82f6 "), Some(Some(0x3b82f6)));
        assert_eq!(parse_fill_hex_input("#zzzz"), None);

        assert_eq!(fill_opacity_to_pct(0.0), 0);
        assert_eq!(fill_opacity_to_pct(0.35), 35);
        assert_eq!(fill_opacity_to_pct(1.0), 100);
        assert_eq!(fill_opacity_to_pct(f32::NAN), 0);

        assert_eq!(parse_fill_opacity_pct_input("0"), Some(0));
        assert_eq!(parse_fill_opacity_pct_input(" 35% "), Some(35));
        assert_eq!(parse_fill_opacity_pct_input("-10"), Some(0));
        assert_eq!(parse_fill_opacity_pct_input("150"), Some(100));
        assert_eq!(parse_fill_opacity_pct_input(""), None);
        assert_eq!(parse_fill_opacity_pct_input("abc"), None);

        assert_eq!(format_corner_radius(0.0), "0");
        assert_eq!(format_corner_radius(12.4), "12");
        assert_eq!(format_corner_radius(99.0), "48");
        assert_eq!(format_corner_radius(f32::NAN), "0");

        assert_eq!(parse_corner_radius_input("0"), Some(0.0));
        assert_eq!(parse_corner_radius_input(" 16px "), Some(16.0));
        assert_eq!(parse_corner_radius_input("64"), Some(48.0));
        assert_eq!(parse_corner_radius_input("-5"), Some(0.0));
        assert_eq!(parse_corner_radius_input("nope"), None);
    }

    #[test]
    fn applicability_excludes_lines_arrows_ink_text_and_ellipse_from_corner_radius() {
        let h = history_with(vec![
            make_line(0, 0x111111),  // 0: open line
            make_arrow(0, 0x222222), // 1: open arrow
            make_pen(0, 0x333333),   // 2: pen
            Edit::Text {
                card: None,
                id: 1,
                page: 0,
                x: 5.0,
                y: 5.0,
                locked: false,
                rotation: 0.0,
            }, // 3: text
            make_ellipse(0, 0xef4444, InkShapeStyle::default(), false), // 4: ellipse
            make_rect(0, 20.0, 20.0, 0x3b82f6, InkShapeStyle::default(), true), // 5: locked rect
            make_polygon(
                0,
                0x10b981,
                InkShapeStyle::default().with_corner_radius(10.0),
                false,
            ), // 6: polygon
        ]);

        // Line + Arrow + Pen + Text only -> no closed shapes.
        let open_sel =
            ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2, 3]).unwrap();
        assert!(selection_shape_style_summary(&open_sel, &h.edits).is_none());

        // Ellipse only -> closed shape present, NO corner radius shapes.
        let ellipse_sel = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [4]).unwrap();
        let es = selection_shape_style_summary(&ellipse_sel, &h.edits).unwrap();
        assert_eq!(es.closed_shape_indices, vec![4]);
        assert!(es.corner_shape_indices.is_empty());
        assert!(es.all_editable_styled_are_closed_shapes);

        // Mixed selection [Pen, Line, Ellipse, LockedRect, Polygon]:
        // - closed shapes: [4, 6] (excludes Pen, Line, LockedRect)
        // - corner shapes: [6] (excludes Ellipse, LockedRect)
        // - all_editable_styled_are_closed_shapes == false (Pen & Line are present)
        let mixed =
            ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [2, 0, 4, 5, 6]).unwrap();
        let ms = selection_shape_style_summary(&mixed, &h.edits).unwrap();
        assert_eq!(ms.closed_shape_indices, vec![4, 6]);
        assert_eq!(ms.corner_shape_indices, vec![6]);
        assert!(!ms.all_editable_styled_are_closed_shapes);
        assert_eq!(ms.primary_stroke_color, 0xef4444); // from first unlocked closed shape (Ellipse)
        assert_eq!(ms.primary_corner_radius, 10.0); // from first unlocked corner shape (Polygon)
    }

    #[test]
    fn fill_color_independent_fill_opacity_corner_radius_and_highlight_mode_commit_single_undo_and_respect_mixed_selection()
     {
        let mut h = history_with(vec![
            make_pen(0, 0x111111), // 0: pen (untouched)
            make_rect(0, 20.0, 20.0, 0xef4444, InkShapeStyle::default(), false), // 1: unlocked rect
            make_ellipse(0, 0x3b82f6, InkShapeStyle::default(), false), // 2: unlocked ellipse
            make_rect(0, 200.0, 20.0, 0x10b981, InkShapeStyle::default(), true), // 3: locked rect (untouched)
            make_line(0, 0x222222), // 4: line (untouched)
        ]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2, 3, 4]);
        let no_gesture: Option<SelectGesture> = None;

        // 1. Apply Fill Color -> mutates ONLY unlocked closed shapes (1 & 2) in ONE undo step.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            Some(0xfef08a),
        ));
        assert_eq!(undo_depth(&h), 6); // 5 initial pushes + 1 atomic update
        assert_eq!(h.edits[1].shape_style().unwrap().fill_color, Some(0xfef08a));
        assert_eq!(h.edits[2].shape_style().unwrap().fill_color, Some(0xfef08a));
        assert_eq!(h.edits[3].shape_style().unwrap().fill_color, None); // locked untouched
        assert_eq!(h.edits[4].shape_style().unwrap().fill_color, None); // line untouched

        // Re-applying same fill color is a strict no-op (no duplicate undo entry).
        assert!(!apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            Some(0xfef08a),
        ));
        assert_eq!(undo_depth(&h), 6);

        // 2. Apply Independent Fill Opacity (40%) -> outline opacity stays 0.9 on rect & 1.0 on ellipse!
        assert!(apply_fill_opacity_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            0.40,
        ));
        assert_eq!(undo_depth(&h), 7);
        assert!((h.edits[1].shape_style().unwrap().fill_opacity - 0.40).abs() < 1e-4);
        assert!((h.edits[1].opacity().unwrap() - 0.9).abs() < 1e-4);
        assert!((h.edits[2].shape_style().unwrap().fill_opacity - 0.40).abs() < 1e-4);
        assert!((h.edits[2].opacity().unwrap() - 1.0).abs() < 1e-4);

        // 3. Apply Corner Radius (18px) -> mutates ONLY unlocked Rect (1), NOT Ellipse (2) or Locked Rect (3).
        assert!(apply_corner_radius_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            18.0,
        ));
        assert_eq!(undo_depth(&h), 8);
        assert!((h.edits[1].shape_style().unwrap().corner_radius - 18.0).abs() < 1e-4);
        assert!((h.edits[2].shape_style().unwrap().corner_radius - 0.0).abs() < 1e-4);
        assert!((h.edits[3].shape_style().unwrap().corner_radius - 0.0).abs() < 1e-4);

        // 4. Enable Highlight Mode -> closed shapes (1 & 2) enter Highlight Mode while keeping existing 0.40 fill_opacity.
        assert!(set_highlight_mode_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            true,
        ));
        assert_eq!(undo_depth(&h), 9);
        assert!(h.edits[1].is_highlighter_layer());
        assert!(h.edits[2].is_highlighter_layer());
        assert!((h.edits[1].shape_style().unwrap().fill_opacity - 0.40).abs() < 1e-4);
        assert!(!h.edits[3].is_highlighter_layer()); // locked untouched
        assert!(!h.edits[4].is_highlighter_layer()); // line untouched

        // 5. Undo reverts Highlight Mode in ONE step; undo again reverts Corner Radius in ONE step.
        h.undo();
        assert!(!h.edits[1].is_highlighter_layer());
        assert!(!h.edits[2].is_highlighter_layer());
        h.undo();
        assert!((h.edits[1].shape_style().unwrap().corner_radius - 0.0).abs() < 1e-4);
    }

    #[test]
    fn highlight_mode_from_hollow_shape_auto_fills_translucent_and_no_fill_clears_cleanly() {
        let mut h = history_with(vec![make_rect(
            0,
            20.0,
            20.0,
            0x3b82f6,
            InkShapeStyle::default(),
            false,
        )]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0]);
        let no_gesture: Option<SelectGesture> = None;

        // Turning Highlight Mode ON on a hollow shape picks stroke color + 35% fill opacity.
        assert!(set_highlight_mode_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            true,
        ));
        let st = h.edits[0].shape_style().unwrap();
        assert!(st.highlight_mode);
        assert_eq!(st.fill_color, Some(0x3b82f6));
        assert!((st.fill_opacity - DEFAULT_HIGHLIGHT_FILL_OPACITY).abs() < 1e-4);

        // Setting Fill to Transparent (None) clears fill AND exits Highlight Mode cleanly.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            None,
        ));
        let st2 = h.edits[0].shape_style().unwrap();
        assert!(!st2.highlight_mode);
        assert_eq!(st2.fill_color, None);
    }

    #[test]
    fn live_slider_previews_do_not_mutate_history_until_commit_and_commit_in_one_undo_step() {
        let mut h = history_with(vec![
            make_rect(0, 20.0, 20.0, 0xef4444, InkShapeStyle::default(), false),
            make_ellipse(0, 0x3b82f6, InkShapeStyle::default(), false),
        ]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1]);
        let no_gesture: Option<SelectGesture> = None;
        let mut preview: Option<SelectionStylePreview> = None;
        let initial_rev = h.revision;
        let initial_undo = undo_depth(&h);

        // Scrub Fill Opacity multiple times -> ZERO history mutations during drag.
        assert!(update_selection_fill_opacity_preview_state(
            &mut preview,
            &obj,
            &no_gesture,
            &h,
            1,
            false,
            0.25,
        ));
        assert!(update_selection_fill_opacity_preview_state(
            &mut preview,
            &obj,
            &no_gesture,
            &h,
            1,
            false,
            0.60,
        ));
        assert!(update_selection_fill_opacity_preview_state(
            &mut preview,
            &obj,
            &no_gesture,
            &h,
            1,
            false,
            0.45,
        ));
        assert_eq!(h.revision, initial_rev);
        assert_eq!(undo_depth(&h), initial_undo);

        // Preview resolver computes expected translucent fill using each shape's stroke color fallback.
        let Edit::Shape(ref r) = h.edits[0] else {
            unreachable!()
        };
        let live_r =
            resolve_shape_preview_style(r, None, preview.as_ref().unwrap().fill_opacity, None);
        assert_eq!(live_r.fill_color, Some(0xef4444));
        assert!((live_r.fill_opacity - 0.45).abs() < 1e-4);

        // Commit on release -> EXACTLY ONE undo step for both shapes.
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut obj,
            &no_gesture,
            &mut h,
            1,
            false,
        ));
        assert!(preview.is_none());
        assert_eq!(undo_depth(&h), initial_undo + 1);
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, Some(0xef4444));
        assert!((h.edits[0].shape_style().unwrap().fill_opacity - 0.45).abs() < 1e-4);
        assert_eq!(h.edits[1].shape_style().unwrap().fill_color, Some(0x3b82f6));
        assert!((h.edits[1].shape_style().unwrap().fill_opacity - 0.45).abs() < 1e-4);

        // Scrub Corner Radius -> only targets Rect (index 0), commits in ONE undo step.
        assert!(update_selection_corner_radius_preview_state(
            &mut preview,
            &obj,
            &no_gesture,
            &h,
            1,
            false,
            12.0,
        ));
        assert!(update_selection_corner_radius_preview_state(
            &mut preview,
            &obj,
            &no_gesture,
            &h,
            1,
            false,
            24.0,
        ));
        assert_eq!(preview.as_ref().unwrap().indices, vec![0]);
        assert_eq!(undo_depth(&h), initial_undo + 1);
        assert!(commit_selection_style_preview_state(
            &mut preview,
            &mut obj,
            &no_gesture,
            &mut h,
            1,
            false,
        ));
        assert_eq!(undo_depth(&h), initial_undo + 2);
        assert!((h.edits[0].shape_style().unwrap().corner_radius - 24.0).abs() < 1e-4);
        assert!((h.edits[1].shape_style().unwrap().corner_radius - 0.0).abs() < 1e-4);
    }

    #[test]
    fn guards_block_readonly_stale_revision_active_gesture_and_toggle_fill_works_atomically() {
        let mut h = history_with(vec![make_rect(
            0,
            20.0,
            20.0,
            0x6366f1,
            InkShapeStyle::default(),
            false,
        )]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0]);
        let no_gesture: Option<SelectGesture> = None;

        // Read-only rejects every mutation.
        assert!(!apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            true,
            None,
            Some(0xef4444),
        ));
        assert!(!toggle_fill_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            true
        ));
        assert!(!apply_fill_opacity_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            true,
            None,
            0.5,
        ));
        assert!(!apply_corner_radius_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            true,
            None,
            12.0,
        ));
        assert!(!set_highlight_mode_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            true,
            true,
        ));

        // Active select gesture rejects cleanly.
        let active_gesture = Some(SelectGesture::Marquee {
            page: 0,
            start: Vec2::new(0.0, 0.0),
            current: Vec2::new(20.0, 20.0),
            additive: false,
        });
        assert!(!toggle_fill_on_selection_state(
            &mut obj,
            &active_gesture,
            &mut h,
            false
        ));

        // Toggle fill ON (hollow -> stroke color fill), then OFF (filled -> transparent).
        assert!(toggle_fill_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false
        ));
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, Some(0x6366f1));
        assert!(toggle_fill_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false
        ));
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, None);

        // Stale revision rejects and clears stale selection.
        obj.as_mut().unwrap().revision = h.revision.wrapping_sub(1);
        assert!(!apply_corner_radius_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            10.0,
        ));
        assert!(obj.is_none());
    }

    #[test]
    fn properties_inspector_shape_drafts_commit_valid_transparent_numeric_and_revert_invalid() {
        use crate::app::{
            PropertiesDraftCommitOutcome, PropertiesDraftSet, PropertiesDraftTarget,
            PropertiesFieldKind, commit_properties_draft_state,
        };

        let mut h = history_with(vec![
            make_rect(0, 20.0, 20.0, 0xef4444, InkShapeStyle::default(), false),
            make_ellipse(0, 0x3b82f6, InkShapeStyle::default(), false),
        ]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1]);
        let no_gesture: Option<SelectGesture> = None;
        let mut drafts = PropertiesDraftSet::default();

        let mk_target = |rev: u64| {
            Some(PropertiesDraftTarget {
                tab_uid: 1,
                revision: rev,
                page: 0,
                indices: vec![0, 1],
            })
        };

        // 1. Valid FillHex commits to both closed shapes.
        drafts.record_edit(
            PropertiesFieldKind::FillHex,
            "#10b981".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::FillHex,
                false,
                None,
                1,
                false,
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, Some(0x10b981));
        assert_eq!(h.edits[1].shape_style().unwrap().fill_color, Some(0x10b981));

        // 2. Valid FillOpacity ("45%") commits independently of stroke opacity.
        drafts.record_edit(
            PropertiesFieldKind::FillOpacity,
            "45%".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::FillOpacity,
                false,
                None,
                1,
                false,
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].shape_style().unwrap().fill_opacity - 0.45).abs() < 1e-4);
        assert!((h.edits[0].opacity().unwrap() - 0.9).abs() < 1e-4);

        // 3. Valid CornerRadius ("20px") applies ONLY to Rect (0), leaving Ellipse (1) at 0.
        drafts.record_edit(
            PropertiesFieldKind::CornerRadius,
            "20px".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::CornerRadius,
                false,
                None,
                1,
                false,
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert!((h.edits[0].shape_style().unwrap().corner_radius - 20.0).abs() < 1e-4);
        assert!((h.edits[1].shape_style().unwrap().corner_radius - 0.0).abs() < 1e-4);

        // 4. Empty FillHex clears fill to transparent cleanly.
        drafts.record_edit(
            PropertiesFieldKind::FillHex,
            "   ".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::FillHex,
                false,
                None,
                1,
                false,
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::Committed { changed: true }
        );
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, None);
        assert_eq!(h.edits[1].shape_style().unwrap().fill_color, None);

        // 5. Invalid drafts revert without mutating history.
        let rev_before = h.revision;
        drafts.record_edit(
            PropertiesFieldKind::FillHex,
            "#nothex".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::FillHex,
                true,
                Some(1),
                1,
                false,
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::RevertedInvalid
        );
        assert_eq!(h.revision, rev_before);

        // 6. Active slider preview blocks queued on_blur from committing stale draft.
        drafts.record_edit(
            PropertiesFieldKind::CornerRadius,
            "40".into(),
            mk_target(h.revision),
        );
        assert_eq!(
            commit_properties_draft_state(
                &mut drafts,
                PropertiesFieldKind::CornerRadius,
                true,
                Some(1),
                1,
                true, // active style preview
                false,
                1,
                false,
                &mut obj,
                &no_gesture,
                &mut h,
            ),
            PropertiesDraftCommitOutcome::NoOp
        );
        assert_eq!(h.revision, rev_before);
    }

    #[test]
    fn selection_shape_style_preserves_stroke_style_and_restores_outline_on_highlight_or_clear_fill()
     {
        use crate::ink::ShapeStrokeStyle;

        let mut h = History::default();
        let initial = InkShapeStyle::default()
            .with_fill_color(Some(0x3b82f6))
            .with_fill_opacity(0.6)
            .with_outline(false)
            .with_stroke_style(ShapeStrokeStyle::Dashed);
        h.push(make_rect(0, 20.0, 20.0, 0xef4444, initial, false));
        let mut obj = ObjectSelection::from_indices(&h.edits, h.revision, 0, [0]);
        let no_gesture = None;

        // 1. Summary reports primary outline=false and stroke_style=Dashed.
        let summary = selection_shape_style_summary(obj.as_ref().unwrap(), &h.edits).unwrap();
        assert!(!summary.primary_outline);
        assert_eq!(summary.primary_stroke_style, ShapeStrokeStyle::Dashed);

        // 2. Clearing fill to None on a borderless shape restores outline=true (no invisible shape!)
        //    while retaining Dashed stroke_style.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            None,
        ));
        let st_after_clear = h.edits[0].shape_style().unwrap();
        assert!(st_after_clear.outline);
        assert_eq!(st_after_clear.fill_color, None);
        assert_eq!(st_after_clear.stroke_style, ShapeStrokeStyle::Dashed);

        // 3. Undo restores borderless filled dashed shape cleanly.
        h.undo();
        assert_eq!(h.edits[0].shape_style(), Some(initial));
        obj.as_mut().unwrap().revision = h.revision;

        // 4. Setting fill opacity to 0% restores outline=true and keeps Dashed stroke_style.
        assert!(apply_fill_opacity_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            0.0,
        ));
        let st_zero = h.edits[0].shape_style().unwrap();
        assert!(st_zero.outline);
        assert_eq!(st_zero.stroke_style, ShapeStrokeStyle::Dashed);

        // 5. Enabling Highlight Mode sets highlight_mode=true, outline=false; disabling restores outline=true.
        assert!(set_highlight_mode_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            true,
        ));
        let st_hl = h.edits[0].shape_style().unwrap();
        assert!(st_hl.highlight_mode);
        assert!(!st_hl.outline);
        assert_eq!(st_hl.stroke_style, ShapeStrokeStyle::Dashed);

        assert!(set_highlight_mode_on_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            false,
        ));
        let st_hl_off = h.edits[0].shape_style().unwrap();
        assert!(!st_hl_off.highlight_mode);
        assert!(st_hl_off.outline);
        assert_eq!(st_hl_off.stroke_style, ShapeStrokeStyle::Dashed);
    }

    #[test]
    fn selection_fill_picker_preview_matches_canvas_and_commit_after_no_fill_and_gates_hollow_seed()
    {
        let initial = InkShapeStyle::default()
            .with_fill_color(Some(0x3b82f6))
            .with_fill_opacity(0.40);
        let mut h = history_with(vec![make_rect(0, 20.0, 20.0, 0x1d4ed8, initial, false)]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0]);
        let no_gesture: Option<SelectGesture> = None;

        // 1. Choose No Fill after 40% opacity -> fill_color cleared, stored 40% opacity retained.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            None,
            None,
        ));
        let committed_hollow = h.edits[0].shape_style().unwrap();
        assert_eq!(committed_hollow.fill_color, None);
        assert!((committed_hollow.fill_opacity - 0.40).abs() < 1e-4);

        let rev_before_picker = h.revision;
        let undo_before_picker = undo_depth(&h);
        let target = ColorPickerResolvedTarget::SelectionFill {
            tab_uid: 7,
            revision: h.revision,
            page: 0,
            indices: vec![0],
        };

        // 2. Opening SelectionFill on hollow shape (seed = stroke color, preview_active = false)
        //    must NOT immediately preview seed color on canvas, floating bar, or Inspector.
        let before_input =
            active_selection_fill_preview(&target, 0x1d4ed8, false, false, 7, h.revision, 0);
        assert!(before_input.is_none());
        let summary_before = selection_shape_style_summary_with_preview(
            obj.as_ref().unwrap(),
            &h.edits,
            ShapeStylePreviewInput {
                fill_color: before_input,
                ..Default::default()
            },
        )
        .unwrap();
        let floating_before = FloatingShapeFillControl::from_summary(&summary_before, true);
        let inspector_before = PropertiesShapeStyleSnapshot::from_summary(&summary_before, true);
        assert!(!floating_before.has_fill);
        assert_eq!(floating_before.fill_color, None);
        assert!((floating_before.fill_opacity - 0.0).abs() < 1e-4);
        assert!(floating_before.picker_open);
        assert!(!inspector_before.has_fill);
        assert_eq!(inspector_before.fill_color, None);
        assert!((inspector_before.fill_opacity - 0.0).abs() < 1e-4);
        assert!(inspector_before.fill_picker_open);

        // 3. Once user changes color in picker (preview_active = true), canvas, floating bar,
        //    and Properties Inspector all reuse next_style_for_fill_color and restore 40% (not 100%).
        let active_preview =
            active_selection_fill_preview(&target, 0xef4444, true, false, 7, h.revision, 0);
        assert_eq!(active_preview, Some((0xef4444, &[0usize][..])));
        let Edit::Shape(ref sh) = h.edits[0] else {
            unreachable!()
        };
        let canvas_preview = resolve_shape_preview_style(sh, Some(0xef4444), None, None);
        let summary_preview = selection_shape_style_summary_with_preview(
            obj.as_ref().unwrap(),
            &h.edits,
            ShapeStylePreviewInput {
                fill_color: active_preview,
                ..Default::default()
            },
        )
        .unwrap();
        let floating_preview = FloatingShapeFillControl::from_summary(&summary_preview, true);
        let inspector_preview = PropertiesShapeStyleSnapshot::from_summary(&summary_preview, true);

        assert_eq!(canvas_preview.fill_color, Some(0xef4444));
        assert!((canvas_preview.fill_opacity - 0.40).abs() < 1e-4);
        assert!(floating_preview.has_fill);
        assert_eq!(floating_preview.fill_color, Some(0xef4444));
        assert!((floating_preview.fill_opacity - 0.40).abs() < 1e-4);
        assert!(inspector_preview.has_fill);
        assert_eq!(inspector_preview.fill_color, Some(0xef4444));
        assert!((inspector_preview.fill_opacity - 0.40).abs() < 1e-4);
        // Live preview never mutates committed history (Escape/Cancel leaves hollow untouched).
        assert_eq!(h.revision, rev_before_picker);
        assert_eq!(undo_depth(&h), undo_before_picker);

        // 4. Explicit Apply on seed color (even without prior preview_active) commits in ONE undo step
        //    and restores retained 40% opacity cleanly.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            Some(&[0]),
            Some(0x1d4ed8),
        ));
        assert_eq!(undo_depth(&h), undo_before_picker + 1);
        let committed = h.edits[0].shape_style().unwrap();
        assert_eq!(committed.fill_color, Some(0x1d4ed8));
        assert!((committed.fill_opacity - 0.40).abs() < 1e-4);

        // Single undo reverts back to hollow while preserving stored 40% opacity.
        h.undo();
        let after_undo = h.edits[0].shape_style().unwrap();
        assert_eq!(after_undo.fill_color, None);
        assert!((after_undo.fill_opacity - 0.40).abs() < 1e-4);
    }

    #[test]
    fn selection_fill_picker_preview_mixed_selection_and_locks_use_next_style_for_fill_color() {
        let hollow_40 = InkShapeStyle::default()
            .with_fill_color(None)
            .with_fill_opacity(0.40);
        let hollow_zero = InkShapeStyle::default()
            .with_fill_color(None)
            .with_fill_opacity(0.0);
        let locked_filled = InkShapeStyle::default()
            .with_fill_color(Some(0x22c55e))
            .with_fill_opacity(0.75);
        let line = Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(0.0, 0.0),
                p1: Vec2::new(80.0, 0.0),
            },
            color: 0x0f172a,
            width: 2.0,
            opacity: 1.0,
            style: InkShapeStyle::default(),
            locked: false,
            rotation: 0.0,
        });

        let mut h = history_with(vec![
            make_rect(0, 10.0, 10.0, 0x3b82f6, hollow_40, false),
            make_ellipse(0, 0xef4444, hollow_zero, false),
            make_rect(0, 160.0, 10.0, 0x22c55e, locked_filled, true),
            line,
        ]);
        let mut obj = ObjectSelection::from_any_indices(&h.edits, h.revision, 0, [0, 1, 2, 3]);
        let no_gesture: Option<SelectGesture> = None;
        let undo_before = undo_depth(&h);

        let target = ColorPickerResolvedTarget::SelectionFill {
            tab_uid: 3,
            revision: h.revision,
            page: 0,
            indices: vec![0, 1],
        };

        // Guard checks: read_only, wrong tab/revision/page, or preview_active=false all return None.
        assert!(
            active_selection_fill_preview(&target, 0xf59e0b, false, false, 3, h.revision, 0)
                .is_none()
        );
        assert!(
            active_selection_fill_preview(&target, 0xf59e0b, true, true, 3, h.revision, 0)
                .is_none()
        );
        assert!(
            active_selection_fill_preview(&target, 0xf59e0b, true, false, 99, h.revision, 0)
                .is_none()
        );
        assert!(
            active_selection_fill_preview(&target, 0xf59e0b, true, false, 3, h.revision + 1, 0)
                .is_none()
        );
        assert!(
            active_selection_fill_preview(&target, 0xf59e0b, true, false, 3, h.revision, 1)
                .is_none()
        );

        // With active picker input (#f59e0b):
        // - Shape 0 (hollow with stored 40%) previews at 40%
        // - Shape 1 (hollow with stored 0%) previews at 100%
        // - Shape 2 (locked) & Shape 3 (line) are excluded
        // => primary is 40%, mixed_fill_color is false, mixed_fill_opacity is true!
        let active_preview =
            active_selection_fill_preview(&target, 0xf59e0b, true, false, 3, h.revision, 0);
        let summary_preview = selection_shape_style_summary_with_preview(
            obj.as_ref().unwrap(),
            &h.edits,
            ShapeStylePreviewInput {
                fill_color: active_preview,
                ..Default::default()
            },
        )
        .unwrap();
        let floating = FloatingShapeFillControl::from_summary(&summary_preview, true);
        let inspector = PropertiesShapeStyleSnapshot::from_summary(&summary_preview, true);

        assert_eq!(floating.fill_color, Some(0xf59e0b));
        assert!((floating.fill_opacity - 0.40).abs() < 1e-4);
        assert!(floating.has_fill);
        assert_eq!(inspector.fill_color, Some(0xf59e0b));
        assert!((inspector.fill_opacity - 0.40).abs() < 1e-4);
        assert!(!inspector.mixed_fill_color);
        assert!(inspector.mixed_fill_opacity);

        // Commit produces the exact same per-shape opacities in ONE atomic undo step,
        // leaving locked shape (2) and line (3) untouched.
        assert!(apply_fill_color_to_selection_state(
            &mut obj,
            &no_gesture,
            &mut h,
            false,
            Some(&[0, 1]),
            Some(0xf59e0b),
        ));
        assert_eq!(undo_depth(&h), undo_before + 1);
        assert_eq!(h.edits[0].shape_style().unwrap().fill_color, Some(0xf59e0b));
        assert!((h.edits[0].shape_style().unwrap().fill_opacity - 0.40).abs() < 1e-4);
        assert_eq!(h.edits[1].shape_style().unwrap().fill_color, Some(0xf59e0b));
        assert!((h.edits[1].shape_style().unwrap().fill_opacity - 1.0).abs() < 1e-4);
        assert_eq!(h.edits[2].shape_style(), Some(locked_filled));
        assert_eq!(h.edits[3].shape_style().unwrap().fill_color, None);
    }
}
