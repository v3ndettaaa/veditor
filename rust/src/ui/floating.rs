//! Reusable native floating selection bar (`Phase 5.1` + `Phase 5.2`), mirroring
//! `main:src/ui/components/floating-props.ts` for supported selection controls:
//! - Color bubble (opens reusable Studio Color Picker) + 5 quick swatches for
//!   selected editable ink, highlighters, and shapes
//! - Live Stroke Width stepper (`−` / live slider / numeric `px` / `+`) and
//!   live Opacity slider + `%` readout for editable ink, highlighters, and open shapes
//! - Closed-shape Fill & Highlight controls (`HL` pill, `Fill` toggle, Fill color bubble
//!   targeting `SelectionFill`, live independent Fill Opacity slider + `%` readout)
//! - Corner Radius live slider + `px` readout for `Rectangle` and closed `Polygon`
//! - Single-shape contextual pill (`90° Rect` / `Free Vertex`, or `Make 90° Rect`)
//! - Multi-object Align (`>= 2` unlocked) & Equal-Gap Distribute (`>= 3` unlocked)
//! - Native Properties Inspector toggle, Duplicate (`Ctrl+D`), Lock / Unlock, and Delete (when unlocked)
//!
//! Sections pack into a single Neo-Brutalist row on wide viewports and wrap
//! cleanly into balanced rows on narrow viewports so controls never clip or overlap.

use crate::app::{
    Action, ColorPickerAnchor, ColorPickerTarget, Editor, FloatingColorControl,
    FloatingCornerRadiusControl, FloatingRectControlKind, FloatingSelectionBar,
    FloatingShapeFillControl, FloatingStyleControl, fill_opacity_to_pct, format_corner_radius,
};
use crate::document::MultiAlignAction;
use crate::ink::{SHAPE_MAX_CORNER_RADIUS, color_with_opacity};
use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, FontWeight, LineCap, MouseButton, PathBuilder, PathStyle, Pixels,
    StrokeOptions, canvas, div, point, px, rgb,
};

use super::icons::{Icon, icon};
use super::properties::{format_width_number, opacity_to_pct};
use super::theme::{FONT_MONO, Palette};
use super::widgets::neo_slider_with_commit;

/// Standard single-row height of the floating selection control bar in logical px.
pub const FLOATING_BAR_H: f32 = 38.0;
const BAR_CHROME_H_OVERHEAD: f32 = 12.0; // border_2 (4px) + px(4) (8px)
const BAR_CHROME_V_OVERHEAD: f32 = 10.0; // border_2 (4px) + py(3) (6px)
const ROW_CONTENT_H: f32 = 28.0;
const MULTI_ROW_GAP: f32 = 5.0;
const BAR_SECTION_GAP: f32 = 5.0;
const BAR_DIVIDER_W: f32 = 2.0;
const BAR_DIVIDER_TOTAL_W: f32 = BAR_SECTION_GAP * 2.0 + BAR_DIVIDER_W;

const ICON_BTN_SIZE: f32 = 28.0;
const ICON_BTN_GAP: f32 = 3.0;
const ALIGN_SECTION_W: f32 = 6.0 * ICON_BTN_SIZE + 5.0 * ICON_BTN_GAP;
const DISTRIBUTE_SECTION_W: f32 = 2.0 * ICON_BTN_SIZE + ICON_BTN_GAP;
const MINI_SWATCH_SIZE: f32 = 20.0;
const MINI_SWATCH_GAP: f32 = 4.0;
const COLOR_SECTION_W: f32 = ICON_BTN_SIZE + 5.0 + 5.0 * MINI_SWATCH_SIZE + 4.0 * MINI_SWATCH_GAP;

const STEPPER_BTN_W: f32 = 22.0;
const COMPACT_WIDTH_SLIDER_W: f32 = 50.0;
const WIDTH_READOUT_W: f32 = 38.0;
const WIDTH_SECTION_W: f32 =
    STEPPER_BTN_W + 3.0 + COMPACT_WIDTH_SLIDER_W + 4.0 + WIDTH_READOUT_W + 3.0 + STEPPER_BTN_W;

const COMPACT_OPACITY_SLIDER_W: f32 = 56.0;
const OPACITY_READOUT_W: f32 = 36.0;
const OPACITY_SECTION_W: f32 = COMPACT_OPACITY_SLIDER_W + 4.0 + OPACITY_READOUT_W;

const HL_PILL_W: f32 = 46.0;
const FILL_PILL_W: f32 = 36.0;
const COMPACT_FILL_OP_SLIDER_W: f32 = 48.0;
const FILL_OP_READOUT_W: f32 = 36.0;
const SHAPE_FILL_SECTION_W: f32 = HL_PILL_W
    + 4.0
    + FILL_PILL_W
    + 4.0
    + ICON_BTN_SIZE
    + 4.0
    + COMPACT_FILL_OP_SLIDER_W
    + 4.0
    + FILL_OP_READOUT_W;

const CORNER_LABEL_W: f32 = 38.0;
const COMPACT_CORNER_SLIDER_W: f32 = 46.0;
const CORNER_READOUT_W: f32 = 34.0;
const CORNER_RADIUS_SECTION_W: f32 =
    CORNER_LABEL_W + 4.0 + COMPACT_CORNER_SLIDER_W + 4.0 + CORNER_READOUT_W;

/// Quick swatches matching `floating-props.ts` (`Black`, `Indigo`, `Emerald`, `Amber`, `Rose`).
const FP_QUICK_SWATCHES: [u32; 5] = [0x0f172a, 0x6366f1, 0x10b981, 0xf59e0b, 0xf43f5e];
/// Quick highlighter tints when every editable colorable item in selection is a highlighter.
const FP_HL_QUICK_SWATCHES: [u32; 5] = [0xfef08a, 0x86efac, 0xf472b6, 0x7dd3fc, 0xfdba74];

const RECT_CORNER_LOCK_W: f32 = 116.0;
const MAKE_RECT_W: f32 = 134.0;
const LOCK_BTN_UNLOCKED_W: f32 = 76.0;
const LOCK_BTN_LOCKED_SINGLE_W: f32 = 88.0;
const LOCK_BTN_LOCKED_MULTI_W: f32 = 112.0;
const ACTION_GAP: f32 = 4.0;

/// Below-selection vertical gap (clears the dimension badge and never collides
/// with the top rotation handle & stem, matching `floating-props.ts`).
pub const FLOATING_BAR_BELOW_GAP: f32 = 34.0;
/// Above-selection vertical gap when flipped near the bottom edge of the viewport
/// (clears the top rotation handle & stem).
pub const FLOATING_BAR_ABOVE_GAP: f32 = 48.0;
const VIEWPORT_H_MARGIN: f32 = 12.0;
const VIEWPORT_TOP_MARGIN: f32 = 10.0;
const VIEWPORT_BOTTOM_FLIP_MARGIN: f32 = 18.0;
const VIEWPORT_BOTTOM_CLAMP_MARGIN: f32 = 12.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FloatingSection {
    Color,
    Width,
    Opacity,
    ShapeFill,
    CornerRadius,
    Rect,
    Align,
    Distribute,
    Actions,
}

/// Reusable window-space rectangle for any floating bar anchored to a selection box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatingBarRect {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    pub placed_above: bool,
}

/// Computes deterministic window-space placement for a floating control bar of
/// size `(bar_w, bar_h)` anchored to a selection's viewport box
/// `(box_vp_x, box_vp_y, box_vp_w, box_vp_h)` inside viewport
/// `(vp_left, vp_top, vp_w, vp_h)`.
///
/// Matches `FloatingPropsBarComponent.updatePosition` on `main`:
/// - Hides (`None`) when inputs are non-finite or the selection is off-screen.
/// - Places centered horizontally below the selection (`+34px`) by default.
/// - Flips above the selection (`-48px`) when close to the bottom edge.
/// - Clamps cleanly inside the viewport margins on all four sides.
#[allow(clippy::too_many_arguments)]
pub fn compute_floating_bar_rect(
    box_vp_x: f32,
    box_vp_y: f32,
    box_vp_w: f32,
    box_vp_h: f32,
    vp_left: f32,
    vp_top: f32,
    vp_w: f32,
    vp_h: f32,
    bar_w: f32,
    bar_h: f32,
) -> Option<FloatingBarRect> {
    if !box_vp_x.is_finite()
        || !box_vp_y.is_finite()
        || !box_vp_w.is_finite()
        || !box_vp_h.is_finite()
        || !vp_left.is_finite()
        || !vp_top.is_finite()
        || !vp_w.is_finite()
        || !vp_h.is_finite()
        || !bar_w.is_finite()
        || !bar_h.is_finite()
        || vp_w <= 0.0
        || vp_h <= 0.0
        || bar_w <= 0.0
        || bar_h <= 0.0
    {
        return None;
    }
    if box_vp_x + box_vp_w < 0.0 || box_vp_x > vp_w || box_vp_y + box_vp_h < 0.0 || box_vp_y > vp_h
    {
        return None;
    }

    let raw_cx = vp_left + box_vp_x + box_vp_w * 0.5;
    let box_top = vp_top + box_vp_y;
    let box_bottom = box_top + box_vp_h;

    let mut pos_y = box_bottom + FLOATING_BAR_BELOW_GAP;
    let mut placed_above = false;
    if pos_y + bar_h > vp_top + vp_h - VIEWPORT_BOTTOM_FLIP_MARGIN {
        pos_y = box_top - bar_h - FLOATING_BAR_ABOVE_GAP;
        placed_above = true;
    }

    let min_left = vp_left + VIEWPORT_H_MARGIN;
    let max_left = (vp_left + vp_w - bar_w - VIEWPORT_H_MARGIN).max(min_left);
    let left = (raw_cx - bar_w * 0.5).clamp(min_left, max_left);

    let min_y = vp_top + VIEWPORT_TOP_MARGIN;
    let max_y = (vp_top + vp_h - bar_h - VIEWPORT_BOTTOM_CLAMP_MARGIN).max(min_y);
    let top = pos_y.clamp(min_y, max_y);

    Some(FloatingBarRect {
        left,
        top,
        width: bar_w,
        height: bar_h,
        placed_above,
    })
}

#[inline]
fn lock_button_width(locked: bool, selected_count: usize) -> f32 {
    if !locked {
        LOCK_BTN_UNLOCKED_W
    } else if selected_count > 1 {
        LOCK_BTN_LOCKED_MULTI_W
    } else {
        LOCK_BTN_LOCKED_SINGLE_W
    }
}

#[inline]
fn actions_section_width(locked: bool, can_delete: bool, selected_count: usize) -> f32 {
    if locked {
        lock_button_width(true, selected_count)
    } else {
        let mut w = ICON_BTN_SIZE + ACTION_GAP + lock_button_width(false, selected_count);
        if can_delete {
            // Duplicate (`fp-duplicate-btn`) + Delete (`fp-delete-btn`), both guarded by `!has_locked`.
            w += 2.0 * (ACTION_GAP + ICON_BTN_SIZE);
        }
        w
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_sections(
    has_color: bool,
    has_style: bool,
    show_general_opacity: bool,
    has_shape_fill: bool,
    has_corner_radius: bool,
    rect_control: Option<FloatingRectControlKind>,
    show_align: bool,
    show_distribute: bool,
    can_delete: bool,
    locked: bool,
    selected_count: usize,
) -> Vec<(FloatingSection, f32)> {
    let mut sections = Vec::with_capacity(9);
    if !locked {
        if has_color {
            sections.push((FloatingSection::Color, COLOR_SECTION_W));
        }
        if has_style {
            sections.push((FloatingSection::Width, WIDTH_SECTION_W));
            if show_general_opacity {
                sections.push((FloatingSection::Opacity, OPACITY_SECTION_W));
            }
        }
        if has_shape_fill {
            sections.push((FloatingSection::ShapeFill, SHAPE_FILL_SECTION_W));
        }
        if has_corner_radius {
            sections.push((FloatingSection::CornerRadius, CORNER_RADIUS_SECTION_W));
        }
        if let Some(kind) = rect_control {
            let rw = match kind {
                FloatingRectControlKind::CornerLock { .. } => RECT_CORNER_LOCK_W,
                FloatingRectControlKind::MakeRect => MAKE_RECT_W,
            };
            sections.push((FloatingSection::Rect, rw));
        }
        if show_align {
            sections.push((FloatingSection::Align, ALIGN_SECTION_W));
            if show_distribute {
                sections.push((FloatingSection::Distribute, DISTRIBUTE_SECTION_W));
            }
        }
    }
    sections.push((
        FloatingSection::Actions,
        actions_section_width(locked, can_delete, selected_count),
    ));
    sections
}

fn pack_sections_into_rows(
    sections: &[(FloatingSection, f32)],
    max_inner_w: f32,
) -> Vec<Vec<FloatingSection>> {
    let mut rows: Vec<Vec<FloatingSection>> = Vec::new();
    let mut row_widths: Vec<f32> = Vec::new();
    let limit = if max_inner_w.is_finite() {
        max_inner_w.max(120.0)
    } else {
        f32::INFINITY
    };

    for &(sec, sec_w) in sections {
        if let Some(cur_row) = rows.last_mut()
            && let Some(cur_w) = row_widths.last_mut()
            && *cur_w + BAR_DIVIDER_TOTAL_W + sec_w <= limit + 0.5
        {
            cur_row.push(sec);
            *cur_w += BAR_DIVIDER_TOTAL_W + sec_w;
            continue;
        }
        rows.push(vec![sec]);
        row_widths.push(sec_w);
    }
    rows
}

fn measure_packed_rows(
    sections: &[(FloatingSection, f32)],
    max_inner_w: f32,
) -> (f32, f32, Vec<Vec<FloatingSection>>) {
    let rows = pack_sections_into_rows(sections, max_inner_w);
    let mut widest_inner = 0.0_f32;
    for row in &rows {
        let mut rw = 0.0_f32;
        for (ix, sec) in row.iter().enumerate() {
            if ix > 0 {
                rw += BAR_DIVIDER_TOTAL_W;
            }
            if let Some((_, w)) = sections.iter().find(|(s, _)| s == sec) {
                rw += *w;
            }
        }
        widest_inner = widest_inner.max(rw);
    }
    let bar_w = widest_inner + BAR_CHROME_H_OVERHEAD;
    let bar_h = if rows.len() <= 1 {
        FLOATING_BAR_H
    } else {
        BAR_CHROME_V_OVERHEAD
            + rows.len() as f32 * ROW_CONTENT_H
            + (rows.len() - 1) as f32 * MULTI_ROW_GAP
    };
    (bar_w, bar_h, rows)
}

/// Computes the exact single-row pixel width required by the active sections of
/// a [`FloatingSelectionBar`].
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn compute_floating_selection_width(
    has_color: bool,
    has_style: bool,
    show_general_opacity: bool,
    has_shape_fill: bool,
    has_corner_radius: bool,
    rect_control: Option<FloatingRectControlKind>,
    show_align: bool,
    show_distribute: bool,
    can_delete: bool,
    locked: bool,
    selected_count: usize,
) -> f32 {
    let sections = collect_sections(
        has_color,
        has_style,
        show_general_opacity,
        has_shape_fill,
        has_corner_radius,
        rect_control,
        show_align,
        show_distribute,
        can_delete,
        locked,
        selected_count,
    );
    measure_packed_rows(&sections, f32::INFINITY).0
}

/// Builds a responsively sized and positioned [`FloatingSelectionBar`] for the
/// active selection. Automatically wraps sections into multiple crisp rows on
/// narrow viewports so controls never clip outside viewport margins.
#[allow(clippy::too_many_arguments)]
pub fn compute_floating_selection_bar(
    box_vp_x: f32,
    box_vp_y: f32,
    box_vp_w: f32,
    box_vp_h: f32,
    vp_left: f32,
    vp_top: f32,
    vp_w: f32,
    vp_h: f32,
    color_control: Option<FloatingColorControl>,
    style_control: Option<FloatingStyleControl>,
    show_general_opacity: bool,
    shape_fill_control: Option<FloatingShapeFillControl>,
    corner_radius_control: Option<FloatingCornerRadiusControl>,
    rect_control: Option<FloatingRectControlKind>,
    show_align: bool,
    show_distribute: bool,
    properties_open: bool,
    can_delete: bool,
    locked: bool,
    selected_count: usize,
) -> Option<FloatingSelectionBar> {
    if selected_count == 0 {
        return None;
    }
    let eff_color = if locked { None } else { color_control };
    let eff_style = if locked { None } else { style_control };
    let eff_general_op = !locked && eff_style.is_some() && show_general_opacity;
    let eff_shape_fill = if locked { None } else { shape_fill_control };
    let eff_corner = if locked { None } else { corner_radius_control };
    let eff_rect = if locked { None } else { rect_control };
    let eff_align = !locked && show_align;
    let eff_distribute = eff_align && show_distribute;
    let eff_delete = !locked && can_delete;

    let max_inner_width = if vp_w.is_finite() {
        (vp_w - 2.0 * VIEWPORT_H_MARGIN - BAR_CHROME_H_OVERHEAD).max(160.0)
    } else {
        f32::INFINITY
    };
    let sections = collect_sections(
        eff_color.is_some(),
        eff_style.is_some(),
        eff_general_op,
        eff_shape_fill.is_some(),
        eff_corner.is_some(),
        eff_rect,
        eff_align,
        eff_distribute,
        eff_delete,
        locked,
        selected_count,
    );
    let (bar_w, bar_h, _) = measure_packed_rows(&sections, max_inner_width);
    let rect = compute_floating_bar_rect(
        box_vp_x, box_vp_y, box_vp_w, box_vp_h, vp_left, vp_top, vp_w, vp_h, bar_w, bar_h,
    )?;

    Some(FloatingSelectionBar {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        max_inner_width,
        placed_above: rect.placed_above,
        color_control: eff_color,
        style_control: eff_style,
        show_general_opacity: eff_general_op,
        shape_fill_control: eff_shape_fill,
        corner_radius_control: eff_corner,
        rect_control: eff_rect,
        show_align: eff_align,
        show_distribute: eff_distribute,
        properties_open,
        can_delete: eff_delete,
        locked,
        selected_count,
    })
}

fn align_button_meta(action: MultiAlignAction) -> (&'static str, Icon) {
    match action {
        MultiAlignAction::Left => ("fp-align-left", Icon::AlignLeft),
        MultiAlignAction::CenterX => ("fp-align-center-x", Icon::AlignCenter),
        MultiAlignAction::Right => ("fp-align-right", Icon::AlignRight),
        MultiAlignAction::Top => ("fp-align-top", Icon::AlignTop),
        MultiAlignAction::CenterY => ("fp-align-center-y", Icon::AlignMiddle),
        MultiAlignAction::Bottom => ("fp-align-bottom", Icon::AlignBottom),
        MultiAlignAction::DistributeX => ("fp-align-distribute-x", Icon::DistributeH),
        MultiAlignAction::DistributeY => ("fp-align-distribute-y", Icon::DistributeV),
    }
}

fn bar_divider(p: Palette) -> impl IntoElement {
    div()
        .w(px(BAR_DIVIDER_W))
        .h(px(20.0))
        .flex_shrink_0()
        .rounded_full()
        .bg(p.ink)
        .opacity(0.28)
}

fn render_align_icon_btn(
    action: MultiAlignAction,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let (elem_id, icon_kind) = align_button_meta(action);
    div()
        .id(elem_id)
        .size(px(ICON_BTN_SIZE))
        .flex_shrink_0()
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
        .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(Action::AlignSelection(action), window, cx);
        }))
        .child(icon(icon_kind, 14.0, p.text_primary))
}

fn render_color_section(
    bar: FloatingSelectionBar,
    cc: FloatingColorControl,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let cur_rgb = cc.current_color & 0x00FF_FFFF;
    let picker_anchor = ColorPickerAnchor {
        left: bar.left + 6.0,
        top: bar.top + 5.0,
        width: ICON_BTN_SIZE,
        height: ICON_BTN_SIZE,
    };
    let quick_swatches = if cc.all_highlighters {
        &FP_HL_QUICK_SWATCHES
    } else {
        &FP_QUICK_SWATCHES
    };

    let mut strip = div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(MINI_SWATCH_GAP));
    for (ix, &swatch) in quick_swatches.iter().enumerate() {
        let active = swatch == cur_rgb;
        strip = strip.child(
            div()
                .id(("fp-quick-swatch", ix))
                .size(px(MINI_SWATCH_SIZE))
                .flex_shrink_0()
                .rounded_full()
                .border(px(if active { 2.5 } else { 2.0 }))
                .border_color(if active { p.accent_shadow } else { p.ink })
                .bg(rgb(swatch))
                .when(!active, |el| el.shadow(p.shadow_ctrl_press()))
                .cursor_pointer()
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::ApplySelectionColor(swatch), window, cx);
                })),
        );
    }

    div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(5.0))
        .child(
            div()
                .id("fp-color-picker-btn")
                .size(px(ICON_BTN_SIZE))
                .flex_shrink_0()
                .rounded(px(7.0))
                .border_2()
                .border_color(if cc.picker_open {
                    p.accent_shadow
                } else {
                    p.ink
                })
                .bg(p.surface_elevated)
                .shadow(if cc.picker_open {
                    p.shadow_ctrl_press()
                } else {
                    p.shadow_ctrl_sm()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(
                        Action::OpenColorPicker {
                            target: ColorPickerTarget::Selection,
                            anchor: picker_anchor,
                        },
                        window,
                        cx,
                    );
                }))
                .child(
                    div()
                        .size(px(18.0))
                        .rounded_full()
                        .border_2()
                        .border_color(p.ink)
                        .bg(rgb(cur_rgb)),
                ),
        )
        .child(strip)
        .into_any_element()
}

fn render_width_section(
    sc: FloatingStyleControl,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let dec_delta = if sc.current_width <= 2.0 { -0.5 } else { -1.0 };
    let inc_delta = if sc.current_width < 2.0 { 0.5 } else { 1.0 };
    let width_label = format!("{}px", format_width_number(sc.current_width));

    div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(3.0))
        .child(
            div()
                .id("fp-width-dec")
                .w(px(STEPPER_BTN_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::StepSelectionWidth(dec_delta), window, cx);
                }))
                .child(icon(Icon::Minus, 11.0, p.text_primary)),
        )
        .child(
            div()
                .w(px(COMPACT_WIDTH_SLIDER_W))
                .flex_shrink_0()
                .child(neo_slider_with_commit(
                    "fp-width-slider",
                    sc.current_width.clamp(0.5, sc.width_slider_max),
                    0.5,
                    sc.width_slider_max,
                    0.5,
                    true,
                    Action::PreviewSelectionWidth,
                    Some(Action::CommitSelectionStylePreview),
                    p,
                    cx,
                )),
        )
        .child(
            div()
                .w(px(WIDTH_READOUT_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_1()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .items_center()
                .justify_center()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .whitespace_nowrap()
                .child(width_label),
        )
        .child(
            div()
                .id("fp-width-inc")
                .w(px(STEPPER_BTN_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::StepSelectionWidth(inc_delta), window, cx);
                }))
                .child(icon(Icon::Plus, 11.0, p.text_primary)),
        )
        .into_any_element()
}

fn render_opacity_section(
    sc: FloatingStyleControl,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let pct = opacity_to_pct(sc.current_opacity);
    let slider_pct = (pct as f32).clamp(5.0, 100.0);
    div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(4.0))
        .child(
            div()
                .w(px(COMPACT_OPACITY_SLIDER_W))
                .flex_shrink_0()
                .child(neo_slider_with_commit(
                    "fp-opacity-slider",
                    slider_pct,
                    5.0,
                    100.0,
                    1.0,
                    true,
                    |v| Action::PreviewSelectionOpacity(v / 100.0),
                    Some(Action::CommitSelectionStylePreview),
                    p,
                    cx,
                )),
        )
        .child(
            div()
                .w(px(OPACITY_READOUT_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_1()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .items_center()
                .justify_center()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .whitespace_nowrap()
                .child(format!("{pct}%")),
        )
        .into_any_element()
}

fn render_fp_no_fill_slash() -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| (),
        |bounds: Bounds<Pixels>, (), window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w < 4.0 || h < 4.0 {
                return;
            }
            let pad = 3.0;
            let mut pb = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: 1.8,
                line_cap: LineCap::Round,
                ..Default::default()
            }));
            pb.move_to(point(
                bounds.origin.x + px(pad),
                bounds.origin.y + px(h - pad),
            ));
            pb.line_to(point(
                bounds.origin.x + px(w - pad),
                bounds.origin.y + px(pad),
            ));
            if let Ok(path) = pb.build() {
                window.paint_path(path, rgb(0xef4444));
            }
        },
    )
    .size_full()
}

fn render_shape_fill_section(
    bar: FloatingSelectionBar,
    sf: FloatingShapeFillControl,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let next_hl = !sf.highlight_mode;
    let hl_bg = if sf.highlight_mode {
        p.primary
    } else {
        p.surface_elevated
    };
    let hl_fg = if sf.highlight_mode {
        p.primary_fg
    } else {
        p.text_primary
    };
    let fill_bg = if sf.has_fill {
        p.primary
    } else {
        p.surface_elevated
    };
    let fill_fg = if sf.has_fill {
        p.primary_fg
    } else {
        p.text_primary
    };
    let fill_picker_anchor = ColorPickerAnchor {
        left: bar.left + (bar.width * 0.5 - ICON_BTN_SIZE * 0.5).max(6.0),
        top: bar.top + 5.0,
        width: ICON_BTN_SIZE,
        height: ICON_BTN_SIZE,
    };
    let fill_dot = if let Some(rgb_val) = sf.fill_color.filter(|_| sf.has_fill) {
        div()
            .size(px(18.0))
            .rounded_full()
            .border_2()
            .border_color(p.ink)
            .bg(color_with_opacity(rgb_val, sf.fill_opacity.max(0.25)))
    } else {
        div()
            .size(px(18.0))
            .rounded_full()
            .border_2()
            .border_color(p.ink)
            .bg(p.surface)
            .overflow_hidden()
            .child(render_fp_no_fill_slash())
    };
    let fill_op_pct = fill_opacity_to_pct(sf.fill_opacity);

    div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(4.0))
        .child(
            div()
                .id("fp-highlight-mode-btn")
                .w(px(HL_PILL_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(hl_bg)
                .shadow(if sf.highlight_mode {
                    p.shadow_ctrl_press()
                } else {
                    p.shadow_ctrl_sm()
                })
                .flex()
                .flex_row()
                .items_center()
                .justify_center()
                .gap(px(3.0))
                .cursor_pointer()
                .hover(move |s| {
                    s.bg(if sf.highlight_mode {
                        p.tile_1
                    } else {
                        p.tile_2
                    })
                    .shadow(p.shadow_ctrl())
                })
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(Action::SetSelectionHighlightMode(next_hl), window, cx);
                }))
                .child(icon(Icon::Highlighter, 11.5, hl_fg))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(hl_fg)
                        .whitespace_nowrap()
                        .child("HL"),
                ),
        )
        .child(
            div()
                .id("fp-fill-toggle")
                .w(px(FILL_PILL_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(fill_bg)
                .shadow(if sf.has_fill {
                    p.shadow_ctrl_press()
                } else {
                    p.shadow_ctrl_sm()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| {
                    s.bg(if sf.has_fill { p.tile_1 } else { p.tile_2 })
                        .shadow(p.shadow_ctrl())
                })
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::ToggleSelectionFill, window, cx);
                }))
                .child(
                    div()
                        .font_family(FONT_MONO)
                        .text_size(px(10.0))
                        .font_weight(FontWeight::BOLD)
                        .text_color(fill_fg)
                        .whitespace_nowrap()
                        .child("Fill"),
                ),
        )
        .child(
            div()
                .id("fp-fill-color-picker-btn")
                .size(px(ICON_BTN_SIZE))
                .flex_shrink_0()
                .rounded(px(7.0))
                .border_2()
                .border_color(if sf.picker_open {
                    p.accent_shadow
                } else {
                    p.ink
                })
                .bg(p.surface_elevated)
                .shadow(if sf.picker_open {
                    p.shadow_ctrl_press()
                } else {
                    p.shadow_ctrl_sm()
                })
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(move |editor, _ev, window, cx| {
                    editor.act(
                        Action::OpenColorPicker {
                            target: ColorPickerTarget::SelectionFill,
                            anchor: fill_picker_anchor,
                        },
                        window,
                        cx,
                    );
                }))
                .child(fill_dot),
        )
        .child(
            div()
                .w(px(COMPACT_FILL_OP_SLIDER_W))
                .flex_shrink_0()
                .child(neo_slider_with_commit(
                    "fp-fill-opacity-slider",
                    fill_op_pct as f32,
                    0.0,
                    100.0,
                    1.0,
                    true,
                    |v| Action::PreviewSelectionFillOpacity(v / 100.0),
                    Some(Action::CommitSelectionStylePreview),
                    p,
                    cx,
                )),
        )
        .child(
            div()
                .w(px(FILL_OP_READOUT_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_1()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .items_center()
                .justify_center()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .whitespace_nowrap()
                .child(format!("{fill_op_pct}%")),
        )
        .into_any_element()
}

fn render_corner_radius_section(
    cr: FloatingCornerRadiusControl,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let clamped = cr.corner_radius.round().clamp(0.0, SHAPE_MAX_CORNER_RADIUS);
    div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(4.0))
        .child(
            div()
                .w(px(CORNER_LABEL_W))
                .flex_shrink_0()
                .font_family(FONT_MONO)
                .text_size(px(9.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_secondary)
                .whitespace_nowrap()
                .child("Corner"),
        )
        .child(
            div()
                .w(px(COMPACT_CORNER_SLIDER_W))
                .flex_shrink_0()
                .child(neo_slider_with_commit(
                    "fp-corner-radius-slider",
                    clamped,
                    0.0,
                    SHAPE_MAX_CORNER_RADIUS,
                    1.0,
                    true,
                    Action::PreviewSelectionCornerRadius,
                    Some(Action::CommitSelectionStylePreview),
                    p,
                    cx,
                )),
        )
        .child(
            div()
                .w(px(CORNER_READOUT_W))
                .h(px(24.0))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_1()
                .border_color(p.ink)
                .bg(p.surface_recessed)
                .flex()
                .items_center()
                .justify_center()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.text_primary)
                .whitespace_nowrap()
                .child(format!("{}px", format_corner_radius(clamped))),
        )
        .into_any_element()
}

fn render_rect_section(
    kind: FloatingRectControlKind,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let (elem_id, active_style, icon_kind, label, width, action) = match kind {
        FloatingRectControlKind::CornerLock { locked } => (
            "fp-rect-corner-mode-btn",
            locked,
            if locked { Icon::Lock } else { Icon::CursorRect },
            if locked { "90° Rect" } else { "Free Vertex" },
            RECT_CORNER_LOCK_W,
            Action::ToggleRectCornerLock,
        ),
        FloatingRectControlKind::MakeRect => (
            "fp-make-rect-btn",
            false,
            Icon::CursorRect,
            "Make 90° Rect",
            MAKE_RECT_W,
            Action::MakeQuadPolygonRect,
        ),
    };
    let bg = if active_style {
        p.primary
    } else {
        p.surface_elevated
    };
    let fg = if active_style {
        p.primary_fg
    } else {
        p.text_primary
    };

    div()
        .id(elem_id)
        .w(px(width))
        .h(px(ICON_BTN_SIZE))
        .flex_shrink_0()
        .px(px(8.0))
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if active_style { p.tile_1 } else { p.tile_2 })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(action.clone(), window, cx);
        }))
        .child(icon(icon_kind, 13.0, fg))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(fg)
                .whitespace_nowrap()
                .child(label),
        )
        .into_any_element()
}

fn render_align_section(p: Palette, cx: &mut Context<Editor>) -> AnyElement {
    let mut align_group = div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(ICON_BTN_GAP));
    for action in MultiAlignAction::ALL_ALIGN {
        align_group = align_group.child(render_align_icon_btn(action, p, cx));
    }
    align_group.into_any_element()
}

fn render_distribute_section(p: Palette, cx: &mut Context<Editor>) -> AnyElement {
    let mut dist_group = div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(ICON_BTN_GAP));
    for action in MultiAlignAction::ALL_DISTRIBUTE {
        dist_group = dist_group.child(render_align_icon_btn(action, p, cx));
    }
    dist_group.into_any_element()
}

fn render_actions_section(
    bar: FloatingSelectionBar,
    p: Palette,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let lock_w = lock_button_width(bar.locked, bar.selected_count);
    let lock_bg = if bar.locked {
        p.primary
    } else {
        p.surface_elevated
    };
    let lock_fg = if bar.locked {
        p.primary_fg
    } else {
        p.text_primary
    };
    let lock_icon = if bar.locked { Icon::Lock } else { Icon::Unlock };
    let lock_label = if !bar.locked {
        "Lock".to_owned()
    } else if bar.selected_count > 1 {
        format!("Unlock ({})", bar.selected_count)
    } else {
        "Unlock".to_owned()
    };

    let lock_btn = div()
        .id("fp-lock-btn")
        .w(px(lock_w))
        .h(px(ICON_BTN_SIZE))
        .flex_shrink_0()
        .px(px(8.0))
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(lock_bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(5.0))
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if bar.locked { p.tile_1 } else { p.tile_2 })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::ToggleSelectionLock, window, cx);
        }))
        .child(icon(lock_icon, 13.0, lock_fg))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(lock_fg)
                .whitespace_nowrap()
                .child(lock_label),
        );

    if bar.locked {
        return lock_btn.into_any_element();
    }

    let props_bg = if bar.properties_open {
        p.primary
    } else {
        p.surface_elevated
    };
    let props_fg = if bar.properties_open {
        p.primary_fg
    } else {
        p.text_primary
    };
    let props_btn = div()
        .id("fp-properties-btn")
        .size(px(ICON_BTN_SIZE))
        .flex_shrink_0()
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(props_bg)
        .shadow(if bar.properties_open {
            p.shadow_ctrl_press()
        } else {
            p.shadow_ctrl_sm()
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| {
            s.bg(if bar.properties_open {
                p.tile_1
            } else {
                p.tile_2
            })
            .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_click(cx.listener(|editor, _ev, window, cx| {
            editor.act(Action::TogglePropertiesInspector, window, cx);
        }))
        .child(icon(Icon::SlidersHorizontal, 14.0, props_fg));

    let mut group = div()
        .flex()
        .flex_row()
        .items_center()
        .flex_shrink_0()
        .gap(px(ACTION_GAP))
        .child(props_btn);

    if bar.can_delete {
        group = group.child(
            div()
                .id("fp-duplicate-btn")
                .size(px(ICON_BTN_SIZE))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_2).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.surface_active).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::DuplicateSelection, window, cx);
                }))
                .child(icon(Icon::Plus, 14.0, p.text_primary)),
        );
    }

    group = group.child(lock_btn);

    if bar.can_delete {
        group = group.child(
            div()
                .id("fp-delete-btn")
                .size(px(ICON_BTN_SIZE))
                .flex_shrink_0()
                .rounded(px(6.0))
                .border_2()
                .border_color(p.ink)
                .bg(p.surface_elevated)
                .shadow(p.shadow_ctrl_sm())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .hover(move |s| s.bg(p.tile_4).shadow(p.shadow_ctrl()))
                .active(move |s| s.bg(p.tile_4).shadow(p.shadow_ctrl_press()))
                .on_click(cx.listener(|editor, _ev, window, cx| {
                    editor.act(Action::DeleteSelection, window, cx);
                }))
                .child(icon(Icon::Trash2, 13.5, p.text_primary)),
        );
    }

    group.into_any_element()
}

/// Renders the unified native floating selection bar anchored to the active
/// annotation selection (`Phase 5.1`, matching `floating-props.ts`).
pub fn render_floating_selection_bar(
    bar: FloatingSelectionBar,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let sections = collect_sections(
        bar.color_control.is_some(),
        bar.style_control.is_some(),
        bar.show_general_opacity,
        bar.shape_fill_control.is_some(),
        bar.corner_radius_control.is_some(),
        bar.rect_control,
        bar.show_align,
        bar.show_distribute,
        bar.can_delete,
        bar.locked,
        bar.selected_count,
    );
    let rows = pack_sections_into_rows(&sections, bar.max_inner_width);

    let mut card = div()
        .id("floating-selection-bar")
        .absolute()
        .left(px(bar.left))
        .top(px(bar.top))
        .w(px(bar.width))
        .h(px(bar.height))
        .rounded(px(10.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_card_sm())
        .px(px(4.0))
        .py(px(3.0))
        .flex()
        .flex_col()
        .justify_center()
        .gap(px(MULTI_ROW_GAP))
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Right, |_, _, cx| cx.stop_propagation());

    for row_sections in rows {
        let mut row = div()
            .h(px(ROW_CONTENT_H))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(BAR_SECTION_GAP));

        for (ix, sec) in row_sections.into_iter().enumerate() {
            if ix > 0 {
                row = row.child(bar_divider(p));
            }
            let el: Option<AnyElement> = match sec {
                FloatingSection::Color => bar
                    .color_control
                    .map(|cc| render_color_section(bar, cc, p, cx)),
                FloatingSection::Width => {
                    bar.style_control.map(|sc| render_width_section(sc, p, cx))
                }
                FloatingSection::Opacity => bar
                    .style_control
                    .map(|sc| render_opacity_section(sc, p, cx)),
                FloatingSection::ShapeFill => bar
                    .shape_fill_control
                    .map(|sf| render_shape_fill_section(bar, sf, p, cx)),
                FloatingSection::CornerRadius => bar
                    .corner_radius_control
                    .map(|cr| render_corner_radius_section(cr, p, cx)),
                FloatingSection::Rect => bar
                    .rect_control
                    .map(|kind| render_rect_section(kind, p, cx)),
                FloatingSection::Align => Some(render_align_section(p, cx)),
                FloatingSection::Distribute => Some(render_distribute_section(p, cx)),
                FloatingSection::Actions => Some(render_actions_section(bar, p, cx)),
            };
            if let Some(el) = el {
                row = row.child(el);
            }
        }
        card = card.child(row);
    }

    card
}

/// Compact clickable on-canvas lock badge rendered at the corner of a locked
/// annotation in Select mode so locked items can always be re-selected and
/// unlocked directly on canvas even after deselection and with the sidebar closed.
pub fn render_locked_canvas_badge(
    index: usize,
    revision: u64,
    left_px: f32,
    top_px: f32,
    selected: bool,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let bg = if selected { p.primary } else { p.surface };
    let fg = if selected {
        p.primary_fg
    } else {
        p.text_primary
    };
    div()
        .id(("canvas-locked-badge", index))
        .absolute()
        .left(px(left_px))
        .top(px(top_px))
        .size(px(22.0))
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(bg)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .occlude()
        .hover(move |s| {
            s.bg(if selected { p.tile_1 } else { p.primary })
                .shadow(p.shadow_ctrl())
        })
        .active(move |s| s.shadow(p.shadow_ctrl_press()))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(move |editor, _ev, window, cx| {
            editor.act(
                Action::SelectLockedAnnotation { index, revision },
                window,
                cx,
            );
        }))
        .child(icon(Icon::Lock, 11.5, fg))
}

#[cfg(test)]
mod tests {
    use super::{
        FLOATING_BAR_ABOVE_GAP, FLOATING_BAR_BELOW_GAP, FLOATING_BAR_H,
        compute_floating_selection_bar, compute_floating_selection_width,
    };
    use crate::app::{
        FloatingColorControl, FloatingCornerRadiusControl, FloatingRectControlKind,
        FloatingShapeFillControl, FloatingStyleControl,
    };

    #[test]
    fn floating_selection_bar_clears_handles_flips_near_bottom_and_hides_offscreen() {
        let color = Some(FloatingColorControl {
            current_color: 0xef4444,
            all_highlighters: false,
            picker_open: false,
        });
        let style = Some(FloatingStyleControl {
            current_width: 4.0,
            width_slider_max: 60.0,
            current_opacity: 0.85,
        });
        let mid = compute_floating_selection_bar(
            420.0,
            200.0,
            120.0,
            80.0,
            300.0,
            48.0,
            960.0,
            700.0,
            color,
            style,
            true,
            None,
            None,
            Some(FloatingRectControlKind::CornerLock { locked: true }),
            false,
            false,
            false,
            true,
            false,
            1,
        )
        .expect("visible single rect");
        assert_eq!(mid.color_control, color);
        assert_eq!(mid.style_control, style);
        assert_eq!(
            mid.rect_control,
            Some(FloatingRectControlKind::CornerLock { locked: true })
        );
        assert!(!mid.show_align);
        assert!(!mid.show_distribute);
        assert!(mid.can_delete);
        assert!(!mid.locked);
        assert!(!mid.placed_above);
        assert!((mid.height - FLOATING_BAR_H).abs() < 1e-3);
        let expected_cx = 300.0 + 420.0 + 60.0;
        assert!(((mid.left + mid.width * 0.5) - expected_cx).abs() < 1e-3);
        assert!((mid.top - (48.0 + 280.0 + FLOATING_BAR_BELOW_GAP)).abs() < 1e-3);

        // Near bottom of viewport: flips above with 48px clearance for rotation handle.
        let bot = compute_floating_selection_bar(
            200.0,
            620.0,
            120.0,
            60.0,
            300.0,
            48.0,
            960.0,
            700.0,
            color,
            style,
            true,
            None,
            None,
            Some(FloatingRectControlKind::MakeRect),
            false,
            false,
            false,
            true,
            false,
            1,
        )
        .expect("bottom quad");
        assert!(bot.placed_above);
        assert_eq!(bot.rect_control, Some(FloatingRectControlKind::MakeRect));
        assert!((bot.top - (48.0 + 620.0 - bot.height - FLOATING_BAR_ABOVE_GAP)).abs() < 1e-3);

        // Narrow viewport wraps cleanly into multiple rows and never clips horizontally or vertically.
        let narrow = compute_floating_selection_bar(
            10.0, 200.0, 60.0, 40.0, 300.0, 48.0, 460.0, 700.0, color, style, true, None, None,
            None, true, true, false, true, false, 3,
        )
        .expect("narrow multi-select");
        assert!(narrow.height > FLOATING_BAR_H);
        assert!(narrow.left >= 300.0 + 12.0 - 1e-3);
        assert!(narrow.left + narrow.width <= 300.0 + 460.0 - 12.0 + 1e-3);
        assert!(narrow.top >= 48.0 + 10.0 - 1e-3);
        assert!(narrow.top + narrow.height <= 48.0 + 700.0 - 12.0 + 1e-3);

        // Completely off-screen or zero selection returns None.
        assert!(
            compute_floating_selection_bar(
                200.0, -120.0, 120.0, 80.0, 300.0, 48.0, 900.0, 700.0, None, None, false, None,
                None, None, false, false, false, true, false, 1,
            )
            .is_none()
        );
        assert!(
            compute_floating_selection_bar(
                950.0, 200.0, 120.0, 80.0, 300.0, 48.0, 900.0, 700.0, None, None, false, None,
                None, None, false, false, false, true, false, 1,
            )
            .is_none()
        );
        assert!(
            compute_floating_selection_bar(
                200.0, 200.0, 120.0, 80.0, 300.0, 48.0, 900.0, 700.0, None, None, false, None,
                None, None, false, false, false, true, false, 0,
            )
            .is_none()
        );
    }

    #[test]
    fn floating_selection_bar_composes_sections_without_overlap_and_strips_edit_controls_when_locked()
     {
        let w_lock_only = compute_floating_selection_width(
            false, false, false, false, false, None, false, false, true, false, 1,
        );
        let w_color = compute_floating_selection_width(
            true, false, false, false, false, None, false, false, true, false, 1,
        );
        let w_color_style = compute_floating_selection_width(
            true, true, true, false, false, None, false, false, true, false, 1,
        );
        let w_color_style_rect = compute_floating_selection_width(
            true,
            true,
            true,
            false,
            false,
            Some(FloatingRectControlKind::CornerLock { locked: false }),
            false,
            false,
            true,
            false,
            1,
        );
        let w_make_rect = compute_floating_selection_width(
            false,
            false,
            false,
            false,
            false,
            Some(FloatingRectControlKind::MakeRect),
            false,
            false,
            true,
            false,
            1,
        );
        let w_align2 = compute_floating_selection_width(
            false, false, false, false, false, None, true, false, true, false, 2,
        );
        let w_align3 = compute_floating_selection_width(
            false, false, false, false, false, None, true, true, true, false, 3,
        );
        let w_shape_fill = compute_floating_selection_width(
            true, true, false, true, false, None, false, false, true, false, 1,
        );
        let w_shape_fill_corner = compute_floating_selection_width(
            true, true, false, true, true, None, false, false, true, false, 1,
        );

        assert!(w_color > w_lock_only);
        assert!(w_color_style > w_color);
        assert!(w_color_style_rect > w_color_style);
        assert!(w_make_rect > w_lock_only);
        assert!(w_align2 > w_lock_only);
        assert!(w_align3 > w_align2);
        assert!(w_shape_fill_corner > w_shape_fill);

        // Locked selection always strips color/style/fill/corner/rect/align/distribute/delete so only Unlock remains.
        let locked_bar = compute_floating_selection_bar(
            200.0,
            200.0,
            120.0,
            80.0,
            0.0,
            48.0,
            900.0,
            700.0,
            Some(FloatingColorControl {
                current_color: 0xef4444,
                all_highlighters: false,
                picker_open: false,
            }),
            Some(FloatingStyleControl {
                current_width: 6.0,
                width_slider_max: 60.0,
                current_opacity: 0.7,
            }),
            true,
            Some(FloatingShapeFillControl {
                fill_color: Some(0x3b82f6),
                fallback_stroke_color: 0xef4444,
                fill_opacity: 0.5,
                has_fill: true,
                highlight_mode: false,
                picker_open: false,
            }),
            Some(FloatingCornerRadiusControl {
                corner_radius: 12.0,
            }),
            Some(FloatingRectControlKind::MakeRect),
            true,
            true,
            false,
            true,
            true,
            3,
        )
        .expect("locked bar");
        assert!(locked_bar.locked);
        assert!(locked_bar.color_control.is_none());
        assert!(locked_bar.style_control.is_none());
        assert!(!locked_bar.show_general_opacity);
        assert!(locked_bar.shape_fill_control.is_none());
        assert!(locked_bar.corner_radius_control.is_none());
        assert!(locked_bar.rect_control.is_none());
        assert!(!locked_bar.show_align);
        assert!(!locked_bar.show_distribute);
        assert!(!locked_bar.can_delete);
        assert_eq!(locked_bar.selected_count, 3);
        assert_eq!(
            locked_bar.width,
            compute_floating_selection_width(
                false, false, false, false, false, None, false, false, false, true, 3,
            )
        );
    }

    #[test]
    fn floating_duplicate_button_width_and_responsive_wrapping_never_clip() {
        // Unlocked actions include Properties + Duplicate + Lock + Delete; mixed locked
        // selection (`can_delete == false`) omits both Duplicate and Delete.
        let w_mixed = compute_floating_selection_width(
            false, false, false, false, false, None, false, false, false, false, 2,
        );
        let w_unlocked = compute_floating_selection_width(
            false, false, false, false, false, None, false, false, true, false, 2,
        );
        assert!(
            ((w_unlocked - w_mixed) - 2.0 * (super::ACTION_GAP + super::ICON_BTN_SIZE)).abs()
                < 1e-3
        );

        let color = Some(FloatingColorControl {
            current_color: 0x6366f1,
            all_highlighters: false,
            picker_open: false,
        });
        let style = Some(FloatingStyleControl {
            current_width: 3.0,
            width_slider_max: 60.0,
            current_opacity: 1.0,
        });

        // Wide viewport: all sections + Duplicate pack on one crisp row.
        let wide = compute_floating_selection_bar(
            300.0, 200.0, 140.0, 90.0, 0.0, 48.0, 1100.0, 720.0, color, style, true, None, None,
            None, true, true, false, true, false, 3,
        )
        .expect("wide bar");
        assert!((wide.height - FLOATING_BAR_H).abs() < 1e-3);
        assert!(wide.left >= 12.0 - 1e-3);
        assert!(wide.left + wide.width <= 1100.0 - 12.0 + 1e-3);

        // Medium & ultra-narrow viewports: split Align / Distribute + Actions wrap cleanly inside margins.
        for vp_w in [640.0_f32, 496.0, 380.0, 240.0] {
            let bar = compute_floating_selection_bar(
                12.0, 180.0, 80.0, 60.0, 304.0, 48.0, vp_w, 600.0, color, style, true, None, None,
                None, true, true, false, true, false, 3,
            )
            .expect("responsive bar");
            assert!(
                bar.height > FLOATING_BAR_H,
                "vp_w={vp_w} should wrap into multiple rows"
            );
            assert!(
                bar.left >= 304.0 + 12.0 - 1e-3,
                "vp_w={vp_w} left clipped: {}",
                bar.left
            );
            assert!(
                bar.left + bar.width <= 304.0 + vp_w - 12.0 + 1e-3,
                "vp_w={vp_w} right clipped: {} + {} > {}",
                bar.left,
                bar.width,
                304.0 + vp_w - 12.0
            );
        }
    }

    #[test]
    fn floating_shape_fill_and_corner_controls_pack_compactly_and_wrap_without_clipping() {
        let color = Some(FloatingColorControl {
            current_color: 0xef4444,
            all_highlighters: false,
            picker_open: false,
        });
        let style = Some(FloatingStyleControl {
            current_width: 3.0,
            width_slider_max: 60.0,
            current_opacity: 1.0,
        });
        let shape_fill = Some(FloatingShapeFillControl {
            fill_color: Some(0x3b82f6),
            fallback_stroke_color: 0xef4444,
            fill_opacity: 0.45,
            has_fill: true,
            highlight_mode: false,
            picker_open: false,
        });
        let corner = Some(FloatingCornerRadiusControl {
            corner_radius: 16.0,
        });

        // Wide viewport fits single rectangle with fill + corner + rect lock cleanly inside bounds.
        let wide_rect = compute_floating_selection_bar(
            300.0,
            200.0,
            140.0,
            90.0,
            0.0,
            48.0,
            1280.0,
            760.0,
            color,
            style,
            false,
            shape_fill,
            corner,
            Some(FloatingRectControlKind::CornerLock { locked: false }),
            false,
            false,
            false,
            true,
            false,
            1,
        )
        .expect("wide rect bar");
        assert!(!wide_rect.show_general_opacity);
        assert_eq!(wide_rect.shape_fill_control, shape_fill);
        assert_eq!(wide_rect.corner_radius_control, corner);
        assert!(wide_rect.left >= 12.0 - 1e-3);
        assert!(wide_rect.left + wide_rect.width <= 1280.0 - 12.0 + 1e-3);

        // Compact viewports wrap shape fill & corner sections cleanly without horizontal clipping.
        for vp_w in [720.0_f32, 520.0, 360.0] {
            let bar = compute_floating_selection_bar(
                40.0,
                160.0,
                120.0,
                80.0,
                304.0,
                48.0,
                vp_w,
                640.0,
                color,
                style,
                false,
                shape_fill,
                corner,
                Some(FloatingRectControlKind::CornerLock { locked: true }),
                false,
                false,
                true,
                true,
                false,
                1,
            )
            .expect("compact shape bar");
            assert!(bar.height > FLOATING_BAR_H);
            assert!(bar.left >= 304.0 + 12.0 - 1e-3);
            assert!(bar.left + bar.width <= 304.0 + vp_w - 12.0 + 1e-3);
        }
    }
}
