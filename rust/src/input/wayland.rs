//! GPUI handles wl_pointer, but tablet-v2 contacts have their own event stream.
//! Dispatch on the UI thread, outside an Editor update, so normal hit testing,
//! popovers, text fields and canvas capture all receive the same input.
use super::{ContactPhase as Phase, NativeBackend, PointerSource, StylusSample};
use gpui::{
    App, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PlatformInput, Window, point,
    px,
};
use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    time::Duration,
};
use wayland_client::{
    Connection, Dispatch, Proxy, QueueHandle, WEnum,
    backend::Backend,
    delegate_noop, event_created_child,
    protocol::{
        wl_registry::{self, WlRegistry},
        wl_seat::WlSeat,
    },
};
use wayland_protocols::wp::cursor_shape::v1::client::{
    wp_cursor_shape_device_v1::{Shape, WpCursorShapeDeviceV1 as CursorDevice},
    wp_cursor_shape_manager_v1::WpCursorShapeManagerV1 as CursorManager,
};
use wayland_protocols::wp::tablet::zv2::client::{
    zwp_tablet_manager_v2::ZwpTabletManagerV2 as Manager,
    zwp_tablet_pad_group_v2::ZwpTabletPadGroupV2 as Group,
    zwp_tablet_pad_ring_v2::ZwpTabletPadRingV2 as Ring,
    zwp_tablet_pad_strip_v2::ZwpTabletPadStripV2 as Strip,
    zwp_tablet_pad_v2::ZwpTabletPadV2 as Pad,
    zwp_tablet_seat_v2::{self as seat, ZwpTabletSeatV2 as TabletSeat},
    zwp_tablet_tool_v2::{self as tool, ZwpTabletToolV2 as Tool},
    zwp_tablet_v2::{self as tablet, ZwpTabletV2 as Tablet},
};

// Only tag events while GPUI dispatches them. A compositor can deliver
// independent wl_pointer motion between two tablet frames.
thread_local! {
    static TABLET_EVENT: Cell<Option<i64>> = const { Cell::new(None) };
    static CUSTOM_CURSOR: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn tablet_event_id() -> Option<i64> {
    TABLET_EVENT.get()
}
pub(crate) fn use_tool_cursor() {
    if tablet_event_id().is_some() {
        CUSTOM_CURSOR.set(true);
    }
}

struct TabletCursor {
    tool: Tool,
    device: CursorDevice,
    serial: u32,
    hidden: Cell<Option<bool>>,
}
impl TabletCursor {
    fn set_hidden(&self, hidden: bool) {
        if self.hidden.replace(Some(hidden)) == Some(hidden) || !self.tool.is_alive() {
            return;
        }
        if hidden {
            self.tool.set_cursor(self.serial, None, 0, 0);
        } else {
            self.device.set_shape(self.serial, Shape::Default);
        }
    }
}
impl Drop for TabletCursor {
    fn drop(&mut self) {
        self.device.destroy();
    }
}

pub(crate) fn attach(
    window: &Window,
    cx: &mut App,
    after_dispatch: impl Fn(i64, Phase, bool, &mut App) + 'static,
) {
    let (Ok(display), Ok(handle)) = (
        window.display_handle(),
        HasWindowHandle::window_handle(window),
    ) else {
        return;
    };
    let (RawDisplayHandle::Wayland(display), RawWindowHandle::Wayland(handle)) =
        (display.as_raw(), handle.as_raw())
    else {
        return;
    };
    if std::env::var_os("VEDITOR_DISABLE_TABLET").is_some() {
        return;
    }
    // SAFETY: GPUI owns the display for the lifetime of the platform. Keep
    // the guest queue in the window-close observer, not the detached task.
    // The guest never reads the socket or disconnects GPUI's display.
    let backend = unsafe { Backend::from_foreign_display(display.display.as_ptr().cast()) };
    let conn = Connection::from_backend(backend);
    let queue = conn.new_event_queue::<Bridge>();
    conn.display().get_registry(&queue.handle(), ());
    let _ = conn.flush();
    let bridge = Bridge {
        surface: handle.surface.as_ptr() as usize,
        trace: std::env::var_os("VEDITOR_TABLET_DEBUG").is_some(),
        ..Default::default()
    };
    let owner = Rc::new(RefCell::new(Some((queue, bridge))));
    // GPUI can quit with windows still open. Release the guest before the
    // platform drops its wl_display in either shutdown order.
    let shutdown = Rc::downgrade(&owner);
    cx.on_app_quit(move |_| {
        if let Some(owner) = shutdown.upgrade() {
            owner.borrow_mut().take();
        }
        std::future::ready(())
    })
    .detach();
    let weak = Rc::downgrade(&owner);
    let id = window.window_handle().window_id();
    cx.on_window_closed(move |_, closed| {
        if id == closed {
            owner.borrow_mut().take();
        }
    })
    .detach();
    window
        .spawn(cx, async move |cx| {
            loop {
                let (events, delay) = {
                    let Some(owner) = weak.upgrade() else { break };
                    let mut slot = owner.borrow_mut();
                    let Some((queue, bridge)) = slot.as_mut() else {
                        break;
                    };
                    if let Err(e) = queue.dispatch_pending(bridge) {
                        eprintln!("Wayland tablet input: {e}");
                        break;
                    }
                    let _ = queue.flush();
                    let delay = if bridge.tools.values().any(|t| t.inside) {
                        4
                    } else if bridge.tablets > 0 {
                        12
                    } else {
                        350
                    };
                    (std::mem::take(&mut bridge.events), delay)
                };
                if !events.is_empty()
                    && cx
                        .update(|window, cx| {
                            for event in events {
                                let id = event.id;
                                let phase = event.sample.phase;
                                let custom = event.send(window, cx);
                                after_dispatch(id, phase, custom, cx);
                            }
                        })
                        .is_err()
                {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_millis(delay))
                    .await;
            }
        })
        .detach();
}

#[derive(Default)]
struct Bridge {
    surface: usize,
    trace: bool,
    cursors: Option<CursorManager>,
    manager: Option<Manager>,
    seat: Option<WlSeat>,
    bound: bool,
    tablets: usize,
    tools: HashMap<u32, Tip>,
    events: Vec<Report>,
}

impl Dispatch<WlRegistry, ()> for Bridge {
    fn event(
        s: &mut Self,
        reg: &WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        q: &QueueHandle<Self>,
    ) {
        let wl_registry::Event::Global {
            name, interface, ..
        } = event
        else {
            return;
        };
        if interface == "wp_cursor_shape_manager_v1" {
            s.cursors = Some(reg.bind(name, 1, q, ()));
            return;
        }
        if s.bound {
            return;
        }
        match interface.as_str() {
            "wl_seat" if s.seat.is_none() => s.seat = Some(reg.bind(name, 1, q, ())),
            "zwp_tablet_manager_v2" => s.manager = Some(reg.bind(name, 1, q, ())),
            _ => return,
        }
        if let (Some(manager), Some(seat)) = (&s.manager, &s.seat) {
            manager.get_tablet_seat(seat, q, ());
            s.bound = true;
            if s.trace {
                eprintln!("Wayland tablet: listening for devices");
            }
            super::set_backend(NativeBackend::WaylandTablet);
        }
    }
}

impl Dispatch<TabletSeat, ()> for Bridge {
    fn event(
        s: &mut Self,
        _: &TabletSeat,
        event: seat::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let seat::Event::TabletAdded { .. } = event {
            if s.trace {
                eprintln!("Wayland tablet: device connected");
            }
            s.tablets += 1
        }
    }
    event_created_child!(Bridge, TabletSeat, [0 => (Tablet,()), 1 => (Tool,()), 2 => (Pad,())]);
}
impl Dispatch<Tablet, ()> for Bridge {
    fn event(
        s: &mut Self,
        tablet: &Tablet,
        event: tablet::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let tablet::Event::Removed = event {
            s.tablets = s.tablets.saturating_sub(1);
            tablet.destroy()
        }
    }
}
// Even unused tablet pads can announce child objects. Version 1 has rings and strips.
impl Dispatch<Pad, ()> for Bridge {
    fn event(
        _: &mut Self,
        pad: &Pad,
        event: <Pad as Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wayland_protocols::wp::tablet::zv2::client::zwp_tablet_pad_v2::Event::Removed = event
        {
            pad.destroy()
        }
    }
    event_created_child!(Bridge, Pad, [0 => (Group,())]);
}
impl Dispatch<Group, ()> for Bridge {
    fn event(
        _: &mut Self,
        _: &Group,
        _: <Group as Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
    event_created_child!(Bridge, Group, [1 => (Ring,()), 2 => (Strip,())]);
}
delegate_noop!(Bridge: ignore WlSeat);
delegate_noop!(Bridge: ignore Manager);
delegate_noop!(Bridge: ignore CursorManager);
delegate_noop!(Bridge: ignore CursorDevice);
delegate_noop!(Bridge: ignore Ring);
delegate_noop!(Bridge: ignore Strip);

#[derive(Default)]
struct Tip {
    cursor: Option<Rc<TabletCursor>>,
    inside: bool,
    eraser: bool,
    position: Option<(f32, f32)>,
    pressure: Option<f32>,
    tilt: Option<(f32, f32)>,
    pressed: bool,
    down: bool,
    up: bool,
    leaving: bool,
}
struct Report {
    cursor: Option<Rc<TabletCursor>>,
    id: i64,
    position: (f32, f32),
    sample: StylusSample,
}
impl Tip {
    // Events in one tablet frame are atomic. In particular Down may arrive
    // before Motion and Pressure. Hover alone must never produce a click.
    fn finish_frame(&mut self, id: u32, out: &mut Vec<Report>) {
        if self.inside
            && let Some(position) = self.position
        {
            let pressure = self.pressure;
            let mut emit = |phase| {
                out.push(Report {
                    cursor: self.cursor.clone(),
                    id: id.into(),
                    position,
                    sample: StylusSample {
                        source: if self.eraser {
                            PointerSource::StylusEraser
                        } else {
                            PointerSource::StylusPen
                        },
                        phase,
                        pressure,
                        tilt: self.tilt,
                    },
                })
            };
            if self.down && !self.pressed {
                emit(Phase::Down);
                self.pressed = true;
            } else if !self.up && !self.leaving {
                emit(if self.pressed {
                    Phase::Move
                } else {
                    Phase::Hover
                });
            }
            if self.pressed && (self.up || self.leaving) {
                emit(Phase::Up);
                self.pressed = false;
                self.pressure = None;
            }
            if self.leaving {
                emit(Phase::Cancel);
            }
            self.down = false;
        }
        if self.up {
            self.down = false;
        }
        self.up = false;
        if self.leaving {
            *self = Self {
                eraser: self.eraser,
                ..Default::default()
            };
        }
    }
}

impl Dispatch<Tool, ()> for Bridge {
    fn event(
        s: &mut Self,
        proxy: &Tool,
        event: tool::Event,
        _: &(),
        _: &Connection,
        q: &QueueHandle<Self>,
    ) {
        let id = proxy.id().protocol_id();
        let tip = s.tools.entry(id).or_default();
        match event {
            tool::Event::Type { tool_type } => {
                tip.eraser = matches!(tool_type, WEnum::Value(tool::Type::Eraser))
            }
            tool::Event::ProximityIn {
                surface, serial, ..
            } => {
                tip.inside = surface.id().as_ptr() as usize == s.surface;
                if tip.inside {
                    if s.trace {
                        eprintln!("Wayland tablet: proximity");
                    }
                    if let Some(manager) = &s.cursors {
                        tip.cursor = Some(Rc::new(TabletCursor {
                            tool: proxy.clone(),
                            device: manager.get_tablet_tool_v2(proxy, q, ()),
                            serial,
                            hidden: Cell::new(None),
                        }));
                    }
                }
            }
            tool::Event::Motion { x, y } => tip.position = Some((x as f32, y as f32)),
            tool::Event::Pressure { pressure } => {
                tip.pressure = Some((pressure as f32 / 65535.).min(1.))
            }
            tool::Event::Tilt { tilt_x, tilt_y } => tip.tilt = Some((tilt_x as f32, tilt_y as f32)),
            tool::Event::Down { .. } => {
                if s.trace && tip.inside {
                    eprintln!("Wayland tablet: tip down");
                }
                tip.down = true
            }
            tool::Event::Up => {
                if s.trace && tip.inside {
                    eprintln!("Wayland tablet: tip up");
                }
                tip.up = true
            }
            tool::Event::ProximityOut => tip.leaving = true,
            tool::Event::Frame { .. } => tip.finish_frame(id, &mut s.events),
            tool::Event::Removed => {
                tip.leaving = true;
                tip.finish_frame(id, &mut s.events);
                s.tools.remove(&id);
                proxy.destroy();
            }
            _ => {}
        }
    }
}
impl Report {
    fn send(self, window: &mut Window, cx: &mut App) -> bool {
        let phase = self.sample.phase;
        super::with_tracker_mut(|tracker, now| {
            if phase == Phase::Cancel {
                tracker.on_stylus_leave(self.id)
            } else {
                tracker.on_sample_at(self.sample, self.id, now);
            }
        });
        if let Some(event) = self.pointer_event(window.modifiers()) {
            let previous = TABLET_EVENT.replace(Some(self.id));
            CUSTOM_CURSOR.set(false);
            window.dispatch_event(event, cx);
            TABLET_EVENT.set(previous);
            let custom = CUSTOM_CURSOR.replace(false);
            if let Some(cursor) = &self.cursor
                && phase != Phase::Up
            {
                cursor.set_hidden(custom);
            }
            return custom;
        }
        false
    }

    fn pointer_event(&self, modifiers: gpui::Modifiers) -> Option<PlatformInput> {
        let phase = self.sample.phase;
        let position = point(px(self.position.0), px(self.position.1));
        let button = MouseButton::Left;

        let event = match phase {
            Phase::Down => PlatformInput::MouseDown(MouseDownEvent {
                button,
                position,
                modifiers,
                click_count: 1,
                first_mouse: false,
            }),
            Phase::Up => PlatformInput::MouseUp(MouseUpEvent {
                button,
                position,
                modifiers,
                click_count: 1,
            }),
            Phase::Move | Phase::Hover => PlatformInput::MouseMove(MouseMoveEvent {
                position,
                modifiers,
                pressed_button: (phase == Phase::Move).then_some(button),
            }),
            Phase::Cancel => return None,
        };
        Some(event)
    }
}

#[cfg(test)]
pub(crate) fn simulate_tip(
    phase: Phase,
    position: (f32, f32),
    window: &mut Window,
    cx: &mut App,
) -> bool {
    Report {
        id: 42,
        position,
        cursor: None,
        sample: StylusSample {
            source: PointerSource::StylusPen,
            phase,
            pressure: Some(0.6),
            tilt: None,
        },
    }
    .send(window, cx)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tip() -> Tip {
        Tip {
            inside: true,
            position: Some((10.5, 20.25)),
            ..Default::default()
        }
    }

    #[test]
    fn hovering_never_clicks_and_contact_drags_until_up() {
        let mut t = tip();
        let mut events = vec![];
        t.finish_frame(2, &mut events);
        t.down = true;
        t.pressure = Some(0.35);
        t.finish_frame(2, &mut events);
        t.position = Some((15., 21.));
        t.pressure = Some(0.85);
        t.tilt = Some((15., -20.));
        t.finish_frame(2, &mut events);
        t.up = true;
        t.finish_frame(2, &mut events);
        t.finish_frame(2, &mut events);
        let mut tracker = super::super::ContactTracker::default();
        for (i, e) in events.iter().enumerate() {
            tracker.on_sample_at(e.sample, e.id, i as f64);
            let input = e.pointer_event(Default::default()).unwrap();
            match (i, input) {
                (0 | 4, PlatformInput::MouseMove(m)) => assert!(!m.dragging()),
                (1, PlatformInput::MouseDown(d)) => {
                    assert_eq!(d.button, MouseButton::Left);
                    assert_eq!(d.position, point(px(10.5), px(20.25)));
                }
                (2, PlatformInput::MouseMove(m)) => {
                    assert!(m.dragging());
                    assert_eq!(tracker.pressure(), Some(0.85));
                    assert_eq!(tracker.tilt(), t.tilt);
                }
                (3, PlatformInput::MouseUp(u)) => assert_eq!(u.button, MouseButton::Left),
                _ => panic!("wrong pointer dispatch at {i}"),
            }
        }
        assert_eq!(events.len(), 5);
        assert!(!tracker.is_in_contact());
    }
    #[test]
    fn quick_tap_without_pressure_clicks_once() {
        let mut t = Tip {
            down: true,
            up: true,
            ..tip()
        };
        let mut events = vec![];
        t.finish_frame(1, &mut events);
        assert_eq!(
            events.iter().map(|e| e.sample.phase).collect::<Vec<_>>(),
            [Phase::Down, Phase::Up]
        );
        assert!(!t.pressed);
    }
    #[test]
    fn missing_initial_coordinates_and_proximity_loss() {
        let mut t = Tip {
            position: None,
            down: true,
            eraser: true,
            ..tip()
        };
        let mut events = vec![];
        t.finish_frame(2, &mut events);
        assert!(events.is_empty());
        t.position = Some((12., 14.));
        t.finish_frame(2, &mut events);
        t.leaving = true;
        t.finish_frame(2, &mut events);
        assert_eq!(events[0].sample.source, PointerSource::StylusEraser);
        assert_eq!(
            events.iter().map(|e| e.sample.phase).collect::<Vec<_>>(),
            [Phase::Down, Phase::Up, Phase::Cancel]
        );
        assert!(!t.inside && !t.pressed && t.position.is_none());
    }
}
