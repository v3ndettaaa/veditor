//! Native GPUI rendering for the translucent Virtual Drafting Ruler overlay
//! (`Phase 5.2`, matching `main:src/ui/components/virtual-ruler.ts`).
//!
//! Draws the rotated acrylic straightedge, active magnetic edge highlight,
//! calibrated graduation ticks (`cm` / `in` / `pt`) with upright numeric labels,
//! dual-end length resize grips, and dual-end rotation knobs inside a vector
//! `canvas`, paired with an upright interactive Neo-Brutalist center HUD pill.

use gpui::prelude::*;
use gpui::{
    App, Context, Div, FillOptions, FillRule, Font, FontWeight, Hsla, LineCap, LineJoin,
    MouseButton, MouseDownEvent, PathBuilder, PathStyle, Pixels, Point, Rgba, SharedString,
    StrokeOptions, TextAlign, TextRun, Window, canvas, div, point, px, rgb, rgba,
};

use crate::app::{
    Action, Editor, GuidesSettings, RULER_TICK_PADDING_PX, RulerDragMode, RulerEdge, VirtualRuler,
    compute_ruler_ticks, format_ruler_distance, is_on_angle_detent,
};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette};

/// Renders the full-viewport Virtual Ruler overlay (vector straightedge + interactive center HUD).
pub fn render_virtual_ruler(
    ruler: &VirtualRuler,
    guides: GuidesSettings,
    zoom: f32,
    vp_w: f32,
    vp_h: f32,
    p: Palette,
    cx: &mut Context<Editor>,
) -> Div {
    let snapshot = *ruler;
    let accent_rgba: Rgba = p.primary.into();
    let dark = p.dark;
    let ink_rgba: Rgba = p.ink.into();
    let angle_snap_active = guides.enabled && guides.ruler_angle_snap;
    let on_detent = angle_snap_active && is_on_angle_detent(snapshot.angle_deg);

    let straightedge = canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            paint_virtual_ruler(
                &snapshot,
                zoom,
                dark,
                ink_rgba,
                accent_rgba,
                bounds.origin,
                window,
                cx,
            );
        },
    )
    .absolute()
    .inset_0()
    .size_full();

    // Upright center HUD pill positioned cleanly at the ruler's center (clamped to viewport).
    let distance_text = snapshot
        .active_edge
        .and(snapshot.active_trace_px)
        .filter(|&d| d > 1.0)
        .map(|d| format_ruler_distance(d, zoom, snapshot.unit));
    let hud_w = if distance_text.is_some() {
        274.0
    } else {
        206.0
    };
    let hud_h = 30.0;
    let hud_left = (snapshot.cx - hud_w * 0.5).clamp(8.0, (vp_w - hud_w - 8.0).max(8.0));
    let hud_top = (snapshot.cy - hud_h * 0.5).clamp(8.0, (vp_h - hud_h - 8.0).max(8.0));

    let hud_btn = |id: &'static str, active: bool, danger: bool| {
        let bg = if active {
            p.primary
        } else if danger {
            p.surface_elevated
        } else {
            p.tile_2
        };
        div()
            .id(id)
            .h(px(22.0))
            .px(px(5.0))
            .rounded(px(6.0))
            .border_1()
            .border_color(p.ink)
            .bg(bg)
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(move |s| {
                s.bg(if danger {
                    p.danger
                } else if active {
                    p.primary
                } else {
                    p.tile_1
                })
            })
    };

    let angle_btn = div()
        .id("vr-angle-reset-btn")
        .h(px(22.0))
        .px(px(7.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(p.ink)
        .bg(if on_detent { p.tile_1 } else { p.tile_2 })
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(p.tile_1))
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                if ev.click_count >= 2 {
                    editor.act(Action::RulerToggle0And90, window, cx);
                }
            }),
        )
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.5))
                .font_weight(FontWeight::BOLD)
                .text_color(p.tile_ink)
                .whitespace_nowrap()
                .child(snapshot.angle_label()),
        );

    let unit_btn = hud_btn("vr-unit-btn", false, false)
        .min_w(px(26.0))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(|editor, _, window, cx| {
            editor.act(Action::RulerCycleUnit, window, cx);
        }))
        .child(
            div()
                .font_family(FONT_MONO)
                .text_size(px(10.0))
                .font_weight(FontWeight::BOLD)
                .text_color(p.tile_ink)
                .child(snapshot.unit.label()),
        );

    let rot90_btn = hud_btn("vr-rot90-btn", false, false)
        .w(px(22.0))
        .px(px(0.0))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(|editor, _, window, cx| {
            editor.act(Action::RulerRotate90, window, cx);
        }))
        .child(icon(Icon::Rotate, 12.0, p.tile_ink));

    let snap_btn = hud_btn("vr-snap-btn", angle_snap_active, false)
        // Classic Brut shares the primary and tile_2 colors. Keep the off state distinct.
        .when(!angle_snap_active, |button| button.bg(p.surface_elevated))
        .w(px(22.0))
        .px(px(0.0))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(|editor, _, window, cx| {
            editor.act(Action::RulerToggleAngleSnap, window, cx);
        }))
        .child(icon(
            Icon::Magnet,
            12.0,
            if angle_snap_active {
                p.primary_fg
            } else {
                p.text_primary
            },
        ));

    let close_btn = hud_btn("vr-close-btn", false, true)
        .w(px(22.0))
        .px(px(0.0))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(|editor, _, window, cx| {
            editor.act(Action::CloseRuler, window, cx);
        }))
        .child(icon(Icon::X, 12.0, p.text_primary));

    let hud = div()
        .id("vr-center-hud")
        .absolute()
        .left(px(hud_left))
        .top(px(hud_top))
        .h(px(hud_h))
        .px(px(5.0))
        .rounded_full()
        .border_2()
        .border_color(p.ink)
        .bg(p.surface)
        .shadow(p.shadow_ctrl_sm())
        .flex()
        .flex_row()
        .items_center()
        .gap(px(4.0))
        .cursor_default()
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(angle_btn)
        .when_some(distance_text, |el, dist| {
            el.child(
                div()
                    .h(px(22.0))
                    .px(px(6.0))
                    .rounded(px(6.0))
                    .border_1()
                    .border_color(p.ink)
                    .bg(p.primary)
                    .flex()
                    .items_center()
                    .font_family(FONT_MONO)
                    .text_size(px(10.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.primary_fg)
                    .whitespace_nowrap()
                    .child(dist),
            )
        })
        .child(unit_btn)
        .child(rot90_btn)
        .child(snap_btn)
        .child(close_btn);

    div()
        .absolute()
        .inset_0()
        .size_full()
        .child(straightedge)
        .child(hud)
}

#[allow(clippy::too_many_arguments)]
fn paint_virtual_ruler(
    ruler: &VirtualRuler,
    zoom: f32,
    dark: bool,
    ink_rgba: Rgba,
    accent_solid: Rgba,
    origin: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let ox = f32::from(origin.x) + ruler.cx;
    let oy = f32::from(origin.y) + ruler.cy;
    let (sin, cos) = ruler.angle_deg.to_radians().sin_cos();
    let half_len = ruler.length * 0.5;
    let half_thick = ruler.thickness * 0.5;

    let to_screen = |along: f32, perp: f32| -> Point<Pixels> {
        point(
            px(ox + along * cos - perp * sin),
            px(oy + along * sin + perp * cos),
        )
    };

    let mut accent_halo = accent_solid;
    accent_halo.a = 0.28;

    let corners = [
        to_screen(-half_len, -half_thick),
        to_screen(half_len, -half_thick),
        to_screen(half_len, half_thick),
        to_screen(-half_len, half_thick),
    ];

    // 1. Offset drop shadow
    let shadow_col = if dark {
        rgba(0x00000058)
    } else {
        rgba(0x0f172a2e)
    };
    let mut shadow = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    shadow.move_to(point(corners[0].x + px(4.0), corners[0].y + px(5.0)));
    for &c in &corners[1..] {
        shadow.line_to(point(c.x + px(4.0), c.y + px(5.0)));
    }
    shadow.close();
    if let Ok(path) = shadow.build() {
        window.paint_path(path, shadow_col);
    }

    // 2. Translucent acrylic ruler body
    let body_fill = if dark {
        rgba(0x181d28d6)
    } else {
        rgba(0xf8fafcd1)
    };
    let mut body = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    body.move_to(corners[0]);
    for &c in &corners[1..] {
        body.line_to(c);
    }
    body.close();
    if let Ok(path) = body.build() {
        window.paint_path(path, body_fill);
    }

    // 3. Outer border (highlights in accent when resizing or tracing an edge)
    let is_resizing = matches!(
        ruler.drag_mode(),
        Some(RulerDragMode::ResizeLeft | RulerDragMode::ResizeRight)
    );
    let border_col = if ruler.active_edge.is_some() || is_resizing {
        accent_solid
    } else {
        ink_rgba
    };
    let mut border = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 2.0,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    border.move_to(corners[0]);
    for &c in &corners[1..] {
        border.line_to(c);
    }
    border.close();
    if let Ok(path) = border.build() {
        window.paint_path(path, border_col);
    }

    // 4. Active magnetic edge glow strip (top or bottom)
    if let Some(edge) = ruler.active_edge {
        let edge_perp = match edge {
            RulerEdge::Top => -half_thick,
            RulerEdge::Bottom => half_thick,
        };
        let p0 = to_screen(-half_len + 4.0, edge_perp);
        let p1 = to_screen(half_len - 4.0, edge_perp);
        for (width, color) in [(7.0, accent_halo), (3.0, accent_solid)] {
            let mut strip = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
                line_width: width,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                miter_limit: 4.0,
            }));
            strip.move_to(p0);
            strip.line_to(p1);
            if let Ok(path) = strip.build() {
                window.paint_path(path, color);
            }
        }
    }

    // 5. Calibrated graduation ticks along both top and bottom edges
    let ticks = compute_ruler_ticks(ruler.length, zoom, ruler.unit, RULER_TICK_PADDING_PX);
    let tick_base = if dark { 0xf1f5f9 } else { 0x0f172a };
    let tick_color = |alpha: f32| -> Rgba {
        let mut c: Rgba = rgb(tick_base);
        c.a = alpha;
        c
    };

    let mut major_path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.4,
        line_cap: LineCap::Butt,
        line_join: LineJoin::Miter,
        miter_limit: 4.0,
    }));
    let mut medium_path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.05,
        line_cap: LineCap::Butt,
        line_join: LineJoin::Miter,
        miter_limit: 4.0,
    }));
    let mut minor_path = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 0.9,
        line_cap: LineCap::Butt,
        line_join: LineJoin::Miter,
        miter_limit: 4.0,
    }));

    let hud_avoid_radius = if ruler.length < 360.0 { 104.0 } else { 122.0 };
    let label_color: Hsla = tick_color(0.78).into();
    let label_font = Font {
        family: SharedString::from(FONT_MONO),
        weight: FontWeight::SEMIBOLD,
        ..Default::default()
    };

    for tk in &ticks {
        let along = tk.offset_px - half_len;
        let (len, builder) = match tk.kind {
            crate::app::RulerTickKind::Major => (14.0, &mut major_path),
            crate::app::RulerTickKind::Medium => (9.0, &mut medium_path),
            crate::app::RulerTickKind::Minor => (5.5, &mut minor_path),
        };
        // Top edge tick
        builder.move_to(to_screen(along, -half_thick + 1.0));
        builder.line_to(to_screen(along, -half_thick + len));
        // Bottom edge tick
        builder.move_to(to_screen(along, half_thick - 1.0));
        builder.line_to(to_screen(along, half_thick - len));
    }

    if let Ok(path) = minor_path.build() {
        window.paint_path(path, tick_color(0.36));
    }
    if let Ok(path) = medium_path.build() {
        window.paint_path(path, tick_color(0.56));
    }
    if let Ok(path) = major_path.build() {
        window.paint_path(path, tick_color(0.84));
    }

    // Paint upright numeric labels on major ticks outside the HUD and end knobs
    for tk in &ticks {
        let Some(ref label) = tk.label else {
            continue;
        };
        let along = tk.offset_px - half_len;
        if along.abs() <= hud_avoid_radius
            || tk.offset_px <= 54.0
            || tk.offset_px >= ruler.length - 54.0
        {
            continue;
        }
        let pos = to_screen(along, -half_thick + 21.0);
        let run = TextRun {
            len: label.len(),
            font: label_font.clone(),
            color: label_color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let shaped = window.text_system().shape_line(
            SharedString::from(label.clone()),
            px(9.0),
            &[run],
            None,
        );
        let draw_origin = point(pos.x - shaped.width * 0.5, pos.y - px(5.5));
        let _ = shaped.paint(draw_origin, px(11.0), TextAlign::Left, None, window, cx);
    }

    // 6. Dual-end outer length resize grips
    let grip_col = if is_resizing {
        accent_solid
    } else {
        tick_color(0.45)
    };
    let grip_half_h = if is_resizing { 15.0 } else { 12.0 };
    for side in [-1.0_f32, 1.0_f32] {
        let gx = side * (half_len - 6.0);
        let mut grip = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
            line_width: 3.0,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            miter_limit: 4.0,
        }));
        grip.move_to(to_screen(gx, -grip_half_h));
        grip.line_to(to_screen(gx, grip_half_h));
        if let Ok(path) = grip.build() {
            window.paint_path(path, grip_col);
        }
    }

    // 7. Dual-end circular rotation knobs
    let is_rotating = ruler.drag_mode() == Some(RulerDragMode::Rotate);
    let knob_offset = (half_len - 34.0).max(24.0);
    let knob_fill = if is_rotating {
        accent_solid
    } else if dark {
        rgba(0x334155e6)
    } else {
        rgba(0xe2e8f0eb)
    };
    let knob_glyph = if is_rotating {
        rgb(0xffffff)
    } else {
        tick_color(0.85)
    };
    for side in [-1.0_f32, 1.0_f32] {
        let center = to_screen(side * knob_offset, 0.0);
        let kcx = f32::from(center.x);
        let kcy = f32::from(center.y);
        paint_circle(kcx, kcy, 11.5, knob_fill, ink_rgba, 1.6, window);
        paint_rotate_glyph(kcx, kcy, 5.2, knob_glyph, window);
    }
}

fn trace_circle(b: &mut PathBuilder, cx: f32, cy: f32, r: f32) {
    const K: f32 = 0.552_284_8;
    b.move_to(point(px(cx), px(cy - r)));
    b.cubic_bezier_to(
        point(px(cx + r), px(cy)),
        point(px(cx + r * K), px(cy - r)),
        point(px(cx + r), px(cy - r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy + r)),
        point(px(cx + r), px(cy + r * K)),
        point(px(cx + r * K), px(cy + r)),
    );
    b.cubic_bezier_to(
        point(px(cx - r), px(cy)),
        point(px(cx - r * K), px(cy + r)),
        point(px(cx - r), px(cy + r * K)),
    );
    b.cubic_bezier_to(
        point(px(cx), px(cy - r)),
        point(px(cx - r), px(cy - r * K)),
        point(px(cx - r * K), px(cy - r)),
    );
    b.close();
}

fn paint_circle(
    cx: f32,
    cy: f32,
    r: f32,
    fill_col: Rgba,
    stroke_col: Rgba,
    stroke_w: f32,
    window: &mut Window,
) {
    let mut fill = PathBuilder::fill().with_style(PathStyle::Fill(FillOptions {
        fill_rule: FillRule::NonZero,
    }));
    trace_circle(&mut fill, cx, cy, r);
    if let Ok(path) = fill.build() {
        window.paint_path(path, fill_col);
    }
    let mut stroke = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: stroke_w,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    trace_circle(&mut stroke, cx, cy, r);
    if let Ok(path) = stroke.build() {
        window.paint_path(path, stroke_col);
    }
}

/// Paints a crisp circular rotation arc + arrowhead inside each end rotation knob.
fn paint_rotate_glyph(cx: f32, cy: f32, r: f32, color: Rgba, window: &mut Window) {
    let mut arc = PathBuilder::default().with_style(PathStyle::Stroke(StrokeOptions {
        line_width: 1.4,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        miter_limit: 4.0,
    }));
    let steps = 12;
    let start_deg = -40.0_f32;
    let sweep_deg = 260.0_f32;
    for i in 0..=steps {
        let a = (start_deg + sweep_deg * (i as f32 / steps as f32)).to_radians();
        let pt = point(px(cx + r * a.cos()), px(cy + r * a.sin()));
        if i == 0 {
            arc.move_to(pt);
        } else {
            arc.line_to(pt);
        }
    }
    // Small arrowhead at start_deg (-40°)
    let tip_a = start_deg.to_radians();
    let tip = point(px(cx + r * tip_a.cos()), px(cy + r * tip_a.sin()));
    arc.move_to(point(tip.x - px(3.0), tip.y - px(0.8)));
    arc.line_to(tip);
    arc.line_to(point(tip.x - px(0.4), tip.y - px(3.2)));
    if let Ok(path) = arc.build() {
        window.paint_path(path, color);
    }
}
