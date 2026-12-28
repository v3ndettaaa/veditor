use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use crate::app::{Action, Editor};
use gpui::prelude::*;
use gpui::{
    Animation, AnimationExt, AnyElement, Bounds, Context, Corners, Div, Edges, ElementId,
    FontWeight, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, anchored,
    canvas, deferred, div, fill, point, px, rgb, rgba, size,
};

use super::icons::{Icon, icon};
use super::theme::{FONT_MONO, Palette};

/// Chunky Neo-Brutalist continuous slider matching `shell.css` lines 1054–1124:
/// 11px bordered track with cyan (`p.secondary`) filled portion + `20×20` yellow (`p.primary`)
/// circular thumb framed by a `2.5px` ink border and `2px 2px` offset shadow.
/// Supports click-to-jump and continuous drag scrubbing.
#[allow(clippy::too_many_arguments)]
pub fn neo_slider(
    id: &'static str,
    value: f32,
    min: f32,
    max: f32,
    step: f32,
    make_action: impl Fn(f32) -> Action + 'static,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    neo_slider_with_commit(id, value, min, max, step, false, make_action, None, p, cx)
}

/// Neo-Brutalist slider supporting live preview updates (`make_action` on drag)
/// plus a single gesture-completion `commit_action` dispatched on pointer release
/// (or when a drag ends). Set `compact = true` for inline floating bar sliders.
#[allow(clippy::too_many_arguments)]
pub fn neo_slider_with_commit(
    id: &'static str,
    value: f32,
    min: f32,
    max: f32,
    step: f32,
    compact: bool,
    make_action: impl Fn(f32) -> Action + 'static,
    commit_action: Option<Action>,
    p: Palette,
    cx: &mut Context<Editor>,
) -> impl IntoElement {
    let make_action = Rc::new(make_action);
    let make_action_down = Rc::clone(&make_action);
    let make_action_move = Rc::clone(&make_action);
    let commit_move = commit_action.clone();
    let commit_up = commit_action.clone();
    let commit_up_out = commit_action;

    let frac = if max > min {
        ((value - min) / (max - min)).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let track_bounds: Rc<Cell<Option<Bounds<Pixels>>>> = Rc::new(Cell::new(None));
    let (row_h, track_h, thumb_d, thumb_border, shadow_off) = if compact {
        (22.0_f32, 7.0_f32, 14.0_f32, 2.0_f32, 1.5_f32)
    } else {
        (24.0_f32, 11.0_f32, 20.0_f32, 2.5_f32, 2.0_f32)
    };
    let thumb_r = thumb_d * 0.5;

    let resolve_val = move |x: Pixels, bounds: Bounds<Pixels>| -> f32 {
        let left = f32::from(bounds.left()) + thumb_r;
        let usable = (f32::from(bounds.size.width) - thumb_r * 2.0).max(1.0);
        let t = ((f32::from(x) - left) / usable).clamp(0.0, 1.0);
        let raw = min + t * (max - min);
        if step > 0.0 {
            let snapped = (raw / step).round() * step;
            snapped.clamp(min, max)
        } else {
            raw.clamp(min, max)
        }
    };

    let paint_bounds = Rc::clone(&track_bounds);
    let slider_canvas = canvas(
        move |bounds, _, _| {
            paint_bounds.set(Some(bounds));
            bounds
        },
        move |bounds, _, window, _| {
            let x0 = f32::from(bounds.left());
            let y0 = f32::from(bounds.top());
            let w = f32::from(bounds.size.width).max(thumb_d + 4.0);
            let h = f32::from(bounds.size.height);
            let track_y = y0 + (h - track_h) * 0.5;
            let usable = (w - thumb_d).max(1.0);
            let thumb_cx = x0 + thumb_r + usable * frac;

            // Unfilled track background + ink border
            let full_rect = Bounds::new(point(px(x0), px(track_y)), size(px(w), px(track_h)));
            let mut bg_quad = fill(full_rect, p.surface_recessed);
            bg_quad.corner_radii = Corners::all(px(track_h * 0.5));
            bg_quad.border_widths = Edges::all(px(2.0));
            bg_quad.border_color = p.ink;
            window.paint_quad(bg_quad);

            // Cyan filled portion inside track
            let fill_w = (thumb_cx - x0).clamp(0.0, w);
            if fill_w > 3.5 {
                let fill_rect = Bounds::new(
                    point(px(x0 + 2.0), px(track_y + 2.0)),
                    size(px((fill_w - 2.0).max(2.0)), px((track_h - 4.0).max(2.0))),
                );
                let mut fill_quad = fill(fill_rect, p.secondary);
                fill_quad.corner_radii = Corners::all(px((track_h - 4.0).max(1.0) * 0.5));
                window.paint_quad(fill_quad);
            }

            // Hard zero-blur offset shadow under thumb
            let thumb_x = thumb_cx - thumb_r;
            let thumb_y = y0 + (h - thumb_d) * 0.5;
            let shadow_rect = Bounds::new(
                point(px(thumb_x + shadow_off), px(thumb_y + shadow_off)),
                size(px(thumb_d), px(thumb_d)),
            );
            let mut sh_quad = fill(shadow_rect, p.ink);
            sh_quad.corner_radii = Corners::all(px(thumb_r));
            window.paint_quad(sh_quad);

            // Yellow circular thumb
            let thumb_rect = Bounds::new(
                point(px(thumb_x), px(thumb_y)),
                size(px(thumb_d), px(thumb_d)),
            );
            let mut thumb_quad = fill(thumb_rect, p.primary);
            thumb_quad.corner_radii = Corners::all(px(thumb_r));
            thumb_quad.border_widths = Edges::all(px(thumb_border));
            thumb_quad.border_color = p.ink;
            window.paint_quad(thumb_quad);
        },
    )
    .size_full();

    let down_bounds = Rc::clone(&track_bounds);
    let move_bounds = Rc::clone(&track_bounds);

    div()
        .id(id)
        .w_full()
        .h(px(row_h))
        .cursor_pointer()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                editor.dragging_slider = Some(id);
                if let Some(bounds) = down_bounds.get() {
                    let next = resolve_val(ev.position.x, bounds);
                    editor.act(make_action_down(next), window, cx);
                }
            }),
        )
        .on_mouse_move(cx.listener(move |editor, ev: &MouseMoveEvent, window, cx| {
            if editor.dragging_slider != Some(id) {
                return;
            }
            if !ev.dragging() {
                editor.dragging_slider = None;
                if let Some(action) = commit_move.clone() {
                    editor.act(action, window, cx);
                }
                return;
            }
            cx.stop_propagation();
            if let Some(bounds) = move_bounds.get() {
                let next = resolve_val(ev.position.x, bounds);
                editor.act(make_action_move(next), window, cx);
            }
        }))
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(move |editor, _ev: &MouseUpEvent, window, cx| {
                if editor.dragging_slider == Some(id) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                    if let Some(action) = commit_up.clone() {
                        editor.act(action, window, cx);
                    }
                }
            }),
        )
        .on_mouse_up_out(
            MouseButton::Left,
            cx.listener(move |editor, _ev: &MouseUpEvent, window, cx| {
                if editor.dragging_slider == Some(id) {
                    editor.dragging_slider = None;
                    cx.stop_propagation();
                    if let Some(action) = commit_up_out.clone() {
                        editor.act(action, window, cx);
                    }
                }
            }),
        )
        .child(slider_canvas)
}

/// Snappy Neo-Brutalist ease-out cubic matching `--nb-ease` (`120–140ms`).
pub fn nb_ease_out(t: f32) -> f32 {
    let inv = 1.0 - t.clamp(0.0, 1.0);
    1.0 - inv * inv * inv
}

/// Applies a crisp Neo-Brutalist fade + vertical settle transition to an opening popover/modal,
/// collapsing cleanly to instant (0 frames scheduled) when `reduced_motion` is enabled.
pub fn with_nb_entrance<E: Styled + IntoElement + 'static>(
    el: E,
    id: impl Into<ElementId>,
    reduced_motion: bool,
    slide_px: f32,
) -> AnyElement {
    if reduced_motion {
        return el.into_any_element();
    }
    el.with_animation(
        id,
        Animation::new(Duration::from_millis(135)).with_easing(nb_ease_out),
        move |el, delta| {
            let offset = (1.0 - delta) * slide_px;
            el.opacity(0.25 + 0.75 * delta).mt(px(offset))
        },
    )
    .into_any_element()
}

/// Animated Neo-Brutalist pill toggle switch (`42×24`, `tile_5` mint green when ON,
/// white `16×16` bordered circular thumb with checkmark, matching `shell.css` & `modals.css`)
/// that glides the thumb horizontally over `130ms` when `reduced_motion` is false,
/// and renders instantaneously when `reduced_motion` is true.
pub fn neo_switch_animated(
    id: impl Into<ElementId>,
    on: bool,
    reduced_motion: bool,
    p: Palette,
) -> Div {
    let track = div()
        .w(px(42.0))
        .h(px(24.0))
        .flex_shrink_0()
        .rounded_full()
        .border_2()
        .border_color(p.ink)
        .bg(if on { p.tile_5 } else { p.surface_recessed })
        .shadow(p.shadow_ctrl_sm())
        .relative();

    let thumb = div()
        .absolute()
        .top(px(2.0))
        .size(px(16.0))
        .rounded_full()
        .border_2()
        .border_color(p.ink)
        .bg(rgb(0xffffff))
        .flex()
        .items_center()
        .justify_center()
        .when(on, |el| el.child(icon(Icon::Check, 10.0, p.ink)));

    let target_x = if on { 20.0 } else { 2.0 };
    if reduced_motion {
        track.child(thumb.left(px(target_x)))
    } else {
        let start_x = if on { 2.0 } else { 20.0 };
        track.child(thumb.with_animation(
            id,
            Animation::new(Duration::from_millis(130)).with_easing(nb_ease_out),
            move |el, delta| el.left(px(start_x + (target_x - start_x) * delta)),
        ))
    }
}

/// Raised physical keycap (`.kbd`, matching `modals.css` lines 318–337).
pub fn neo_kbd(label: impl Into<String>, p: Palette) -> Div {
    div()
        .px(px(6.5))
        .py(px(1.5))
        .rounded(px(6.0))
        .border_2()
        .border_color(p.ink)
        .bg(p.surface_elevated)
        .shadow(p.shadow_kbd())
        .font_family(FONT_MONO)
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(p.text_primary)
        .whitespace_nowrap()
        .child(label.into())
}

/// Full-window translucent backdrop for modals that captures clicks/scrolls
/// safely without ever leaking events through onto the PDF canvas (`NAV-10`).
pub fn modal_backdrop(
    id: &'static str,
    priority: usize,
    width: f32,
    height: f32,
    on_dismiss: impl Fn(&mut Editor, &mut gpui::Window, &mut Context<Editor>) + 'static,
    cx: &mut Context<Editor>,
) -> AnyElement {
    let cb = Rc::new(on_dismiss);
    let cb_left = Rc::clone(&cb);
    let cb_right = Rc::clone(&cb);
    let shield = div()
        .id(id)
        .w(px(width.max(1.0)))
        .h(px(height.max(1.0)))
        .bg(rgba(0x0e162299))
        .occlude()
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                cb_left(editor, window, cx);
            }),
        )
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |editor, _ev, window, cx| {
                cx.stop_propagation();
                cb_right(editor, window, cx);
            }),
        )
        .on_scroll(cx.listener(|_editor, _ev, _window, cx| {
            cx.stop_propagation();
        }));

    deferred(anchored().position(point(px(0.0), px(0.0))).child(shield))
        .with_priority(priority)
        .into_any_element()
}

#[derive(gpui::IntoElement)]
pub(super) struct Lift {
    button: gpui::Stateful<Div>,
    id: ElementId,
    palette: Palette,
}

struct Motion {
    start: std::time::Instant,
    from: f32,
    to: f32,
}
impl Motion {
    fn position(&self) -> f32 {
        self.from + (self.to - self.from) * nb_ease_out(self.start.elapsed().as_secs_f32() / 0.13)
    }
}

pub(super) fn lift(button: gpui::Stateful<Div>, id: impl Into<ElementId>, p: Palette) -> Lift {
    Lift {
        button,
        id: id.into(),

        palette: p,
    }
}

impl gpui::RenderOnce for Lift {
    fn render(self, window: &mut gpui::Window, cx: &mut gpui::App) -> impl IntoElement {
        if self.palette.reduced_motion {
            return self.button;
        }
        let motion = window.use_keyed_state(self.id, cx, |_, _| Motion {
            start: std::time::Instant::now(),
            from: 0.,
            to: 0.,
        });
        let current = motion.read(cx);
        let offset = current.position();
        if (current.to - offset).abs() > 0.001 {
            window.request_animation_frame();
        }
        self.button
            .relative()
            .left(px(offset))
            .top(px(offset))
            .active(move |s| {
                s.left(px(2.))
                    .top(px(2.))
                    .shadow(self.palette.shadow_ctrl_press())
            })
            .on_hover(move |over, _, cx| {
                motion.update(cx, |m, cx| {
                    m.from = m.position();
                    m.to = if *over { -1.5 } else { 0. };
                    m.start = std::time::Instant::now();
                    cx.notify();
                });
            })
    }
}
