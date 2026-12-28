//! Per-window Linux X11 XInput2 stylus pressure, tilt, inverted eraser, and
//! pointer-emulated touch observer.
//!
//! Opens a dedicated normal user-level `x11rb` connection and calls
//! `XISelectEvents` solely on our own GPUI window ID (never the root window,
//! never grabbing devices, never requiring root, and intentionally **never**
//! selecting `XI_TouchBegin` / `XI_TouchUpdate` / `XI_TouchEnd`).
//!
//! Why we do NOT select `XI_TouchBegin`:
//! - XInput 2.2 permits only one client per window to select touch events;
//!   selecting touch on a second client either fails with `BadAccess` or stops
//!   Xorg pointer emulation for GPUI 0.3.0, stealing all fingertip touch input.
//! - Instead, because GPUI 0.3.0 only consumes pointer events (`ButtonPress`,
//!   `Motion`, `ButtonRelease`), we observe Xorg's pointer-emulated touch
//!   stream via direct-touch device classification (`TouchMode::DIRECT`) and
//!   `PointerEventFlags::POINTER_EMULATED` on button 1 / motion events.
//!
//! Remaining X11 architectural constraints:
//! - Because this observer runs on a separate X11 connection from GPUI's XCB
//!   event loop, asynchronous ordering skew is mitigated (using zero-round-trip
//!   `SLAVE_SWITCH` / `Enter` hover-eraser updates and a short release grace
//!   window), but extreme UI-thread stalls beyond the grace window or
//!   first-event touch-down races cannot be eliminated without upstream GPUI
//!   XInput2 valuator / `sourceid` integration.

use std::collections::{HashMap, HashSet};
use std::thread;

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xinput::{self, ConnectionExt as _, DeviceId, Fp3232, XIEventMask};
use x11rb::protocol::xproto::{self, Atom, ChangeWindowAttributesAux, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;

use super::state::{
    ContactPhase, ContactTracker, NativeBackend, PointerSource, StylusSample, X11_RELEASE_GRACE_MS,
    normalize_axis, normalize_tilt_axis,
};

const XI_ALL_DEVICES: DeviceId = 0;
const XI_ALL_MASTER_DEVICES: DeviceId = 1;

/// XInput2 `button_mask` bit for primary button 1 (stylus nib / left click).
const XI_BUTTON_1_MASK: u32 = 1 << 1;

#[derive(Clone, Copy, Debug, PartialEq)]
struct AxisRange {
    number: u16,
    min: f64,
    max: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct TabletDeviceAxes {
    pressure: Option<AxisRange>,
    tilt_x: Option<AxisRange>,
    tilt_y: Option<AxisRange>,
    is_eraser: bool,
}

impl TabletDeviceAxes {
    #[inline]
    fn source(self) -> PointerSource {
        if self.is_eraser {
            PointerSource::StylusEraser
        } else {
            PointerSource::StylusPen
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct TabletAtoms {
    abs_pressure: Atom,
    pressure: Atom,
    abs_tilt_x: Atom,
    abs_tilt_y: Atom,
    tilt_x: Atom,
    tilt_y: Atom,
}

impl TabletAtoms {
    #[inline]
    fn has_missing_core_atoms(self) -> bool {
        self.abs_pressure == 0
            || self.pressure == 0
            || self.abs_tilt_x == 0
            || self.abs_tilt_y == 0
            || self.tilt_x == 0
            || self.tilt_y == 0
    }
}

#[derive(Clone, Debug, Default)]
struct X11DeviceCatalog {
    tablets: HashMap<DeviceId, TabletDeviceAxes>,
    direct_touch_devices: HashSet<DeviceId>,
    dependent_touchpads: HashSet<DeviceId>,
    known_device_ids: HashSet<DeviceId>,
}

#[derive(Clone, Debug, Default)]
struct X11EventProcessor {
    catalog: X11DeviceCatalog,
}

impl X11EventProcessor {
    fn new(catalog: X11DeviceCatalog) -> Self {
        Self { catalog }
    }

    fn set_catalog(&mut self, catalog: X11DeviceCatalog) {
        self.catalog = catalog;
    }

    #[inline]
    fn needs_refresh_for_source(&self, sourceid: DeviceId) -> bool {
        !self.catalog.known_device_ids.contains(&sourceid)
    }

    #[inline]
    fn is_touch_pointer_event(&self, sourceid: DeviceId, flags: xinput::PointerEventFlags) -> bool {
        if self.catalog.tablets.contains_key(&sourceid) {
            return false;
        }
        if self.catalog.direct_touch_devices.contains(&sourceid) {
            return true;
        }
        if self.catalog.dependent_touchpads.contains(&sourceid) {
            return false;
        }
        flags.contains(xinput::PointerEventFlags::POINTER_EMULATED)
    }

    fn handle_device_changed(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        reason: xinput::ChangeReason,
        now_ms: f64,
    ) {
        if reason != xinput::ChangeReason::SLAVE_SWITCH {
            return;
        }
        if let Some(axes) = self.catalog.tablets.get(&sourceid).copied() {
            // Track inverted eraser vs normal nib hover immediately on slave
            // switch before `ButtonPress` arrives.
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: axes.source(),
                    phase: ContactPhase::Hover,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
        } else if !self.catalog.direct_touch_devices.contains(&sourceid) {
            // Authoritative switch to a physical mouse/touchpad clears stale
            // inverted-eraser hover preview without touching active contact or
            // palm rejection latches.
            tracker.clear_hover_eraser();
        }
    }

    fn handle_enter(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        mode: xinput::NotifyMode,
        detail: xinput::NotifyDetail,
        now_ms: f64,
    ) {
        if mode != xinput::NotifyMode::NORMAL || detail == xinput::NotifyDetail::INFERIOR {
            return;
        }
        if let Some(axes) = self.catalog.tablets.get(&sourceid).copied() {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: axes.source(),
                    phase: ContactPhase::Hover,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_button_press(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        detail: u32,
        flags: xinput::PointerEventFlags,
        valuator_mask: &[u32],
        axisvalues: &[Fp3232],
        now_ms: f64,
    ) {
        if let Some(axes) = self.catalog.tablets.get(&sourceid).copied() {
            if detail == 1 {
                let sample =
                    extract_stylus_sample(axes, ContactPhase::Down, valuator_mask, axisvalues);
                let _ = tracker.on_sample_at(sample, i64::from(sourceid), now_ms);
            }
            return;
        }

        if detail == 1 && self.is_touch_pointer_event(sourceid, flags) {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: PointerSource::Touch,
                    phase: ContactPhase::Down,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
            return;
        }

        // Ignore scroll wheel buttons (4..=7, often flagged POINTER_EMULATED).
        if matches!(detail, 1..=3) {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: PointerSource::Mouse,
                    phase: ContactPhase::Down,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_motion(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        button_mask: &[u32],
        flags: xinput::PointerEventFlags,
        valuator_mask: &[u32],
        axisvalues: &[Fp3232],
        now_ms: f64,
    ) {
        let primary_down = (button_mask.first().copied().unwrap_or(0) & XI_BUTTON_1_MASK) != 0;
        let phase = if primary_down {
            ContactPhase::Move
        } else {
            ContactPhase::Hover
        };

        if let Some(axes) = self.catalog.tablets.get(&sourceid).copied() {
            let sample = extract_stylus_sample(axes, phase, valuator_mask, axisvalues);
            let _ = tracker.on_sample_at(sample, i64::from(sourceid), now_ms);
            return;
        }

        if self.is_touch_pointer_event(sourceid, flags) {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: PointerSource::Touch,
                    phase,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
            return;
        }

        let _ = tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Mouse,
                phase,
                pressure: None,
                tilt: None,
            },
            i64::from(sourceid),
            now_ms,
        );
    }

    fn handle_button_release(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        detail: u32,
        flags: xinput::PointerEventFlags,
        now_ms: f64,
    ) {
        if detail != 1 {
            return;
        }
        if let Some(axes) = self.catalog.tablets.get(&sourceid).copied() {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: axes.source(),
                    phase: ContactPhase::Up,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
            return;
        }

        if self.is_touch_pointer_event(sourceid, flags) {
            let _ = tracker.on_sample_at(
                StylusSample {
                    source: PointerSource::Touch,
                    phase: ContactPhase::Up,
                    pressure: None,
                    tilt: None,
                },
                i64::from(sourceid),
                now_ms,
            );
            return;
        }

        let _ = tracker.on_sample_at(
            StylusSample {
                source: PointerSource::Mouse,
                phase: ContactPhase::Up,
                pressure: None,
                tilt: None,
            },
            i64::from(sourceid),
            now_ms,
        );
    }

    fn handle_leave(
        &self,
        tracker: &mut ContactTracker,
        sourceid: DeviceId,
        mode: xinput::NotifyMode,
        detail: xinput::NotifyDetail,
    ) {
        if mode != xinput::NotifyMode::NORMAL || detail == xinput::NotifyDetail::INFERIOR {
            return;
        }
        if self.catalog.tablets.contains_key(&sourceid) {
            tracker.on_stylus_leave(i64::from(sourceid));
        } else if self.catalog.direct_touch_devices.contains(&sourceid) {
            let _ = tracker.on_touch_leave(i64::from(sourceid));
        }
    }

    fn handle_focus_out(
        &self,
        tracker: &mut ContactTracker,
        mode: xinput::NotifyMode,
        detail: xinput::NotifyDetail,
    ) {
        if mode == xinput::NotifyMode::NORMAL && detail != xinput::NotifyDetail::INFERIOR {
            tracker.clear();
        }
    }
}

pub(crate) fn start_window_listener(window_id: u32) -> bool {
    let Ok((conn, _screen_num)) = RustConnection::connect(None) else {
        return false;
    };

    let Ok(version_cookie) = conn.xinput_xi_query_version(2, 2) else {
        return false;
    };
    let Ok(version) = version_cookie.reply() else {
        return false;
    };
    if version.major_version < 2 {
        return false;
    }

    // Intentionally do NOT select `XI_TouchBegin` / `XI_TouchUpdate` / `XI_TouchEnd`:
    // XInput 2.2 only allows one touch-selecting client per window, so doing so on
    // this observer connection would either fail with `BadAccess` or disable Xorg's
    // pointer emulation and steal fingertip touch events from GPUI.
    let pointer_mask = XIEventMask::BUTTON_PRESS
        | XIEventMask::BUTTON_RELEASE
        | XIEventMask::MOTION
        | XIEventMask::ENTER
        | XIEventMask::LEAVE
        | XIEventMask::FOCUS_OUT;

    if conn
        .xinput_xi_select_events(
            window_id,
            &[
                xinput::EventMask {
                    deviceid: XI_ALL_MASTER_DEVICES,
                    mask: vec![pointer_mask],
                },
                xinput::EventMask {
                    deviceid: XI_ALL_DEVICES,
                    mask: vec![XIEventMask::HIERARCHY | XIEventMask::DEVICE_CHANGED],
                },
            ],
        )
        .and_then(|c| {
            c.check()
                .map_err(|_| x11rb::errors::ConnectionError::UnknownError)
        })
        .is_err()
    {
        return false;
    }

    let _ = conn.change_window_attributes(
        window_id,
        &ChangeWindowAttributesAux::new().event_mask(xproto::EventMask::STRUCTURE_NOTIFY),
    );
    let _ = conn.flush();

    let mut atoms = intern_tablet_atoms(&conn);
    let initial_catalog = refresh_device_catalog(&conn, &mut atoms).unwrap_or_default();

    let spawn_result = thread::Builder::new()
        .name(format!("veditor-xi2-{window_id:#x}"))
        .spawn(move || {
            run_event_loop(conn, window_id, atoms, initial_catalog);
            super::clear_contact();
            super::unregister_window(window_id as usize);
        });

    if spawn_result.is_ok() {
        super::set_release_grace_ms(X11_RELEASE_GRACE_MS);
        super::set_backend(NativeBackend::LinuxX11XInput2);
        true
    } else {
        false
    }
}

fn run_event_loop(
    conn: RustConnection,
    window_id: u32,
    mut atoms: TabletAtoms,
    initial_catalog: X11DeviceCatalog,
) {
    let mut processor = X11EventProcessor::new(initial_catalog);

    while let Ok(event) = conn.wait_for_event() {
        match event {
            Event::DestroyNotify(ev) if ev.window == window_id => break,
            Event::XinputHierarchy(_) => {
                if let Some(catalog) = refresh_device_catalog(&conn, &mut atoms) {
                    processor.set_catalog(catalog);
                }
            }
            Event::XinputDeviceChanged(ev) => {
                // Avoid a synchronous `XIQueryDevice` round-trip on normal
                // `SLAVE_SWITCH` between already-known devices (e.g. stylus <->
                // eraser) so this observer stays ahead of GPUI's `ButtonPress`.
                if (ev.reason == xinput::ChangeReason::DEVICE_CHANGE
                    || processor.needs_refresh_for_source(ev.sourceid))
                    && let Some(catalog) = refresh_device_catalog(&conn, &mut atoms)
                {
                    processor.set_catalog(catalog);
                }
                let _ = super::with_tracker_mut(|tracker, now| {
                    processor.handle_device_changed(tracker, ev.sourceid, ev.reason, now);
                });
            }
            Event::XinputEnter(ev) if ev.event == window_id => {
                if ev.mode == xinput::NotifyMode::NORMAL
                    && ev.detail != xinput::NotifyDetail::INFERIOR
                {
                    if processor.needs_refresh_for_source(ev.sourceid)
                        && let Some(catalog) = refresh_device_catalog(&conn, &mut atoms)
                    {
                        processor.set_catalog(catalog);
                    }
                    let _ = super::with_tracker_mut(|tracker, now| {
                        processor.handle_enter(tracker, ev.sourceid, ev.mode, ev.detail, now);
                    });
                }
            }
            Event::XinputButtonPress(ev) if ev.event == window_id => {
                if processor.needs_refresh_for_source(ev.sourceid)
                    && let Some(catalog) = refresh_device_catalog(&conn, &mut atoms)
                {
                    processor.set_catalog(catalog);
                }
                let _ = super::with_tracker_mut(|tracker, now| {
                    processor.handle_button_press(
                        tracker,
                        ev.sourceid,
                        ev.detail,
                        ev.flags,
                        &ev.valuator_mask,
                        &ev.axisvalues,
                        now,
                    );
                });
            }
            Event::XinputMotion(ev) if ev.event == window_id => {
                if processor.needs_refresh_for_source(ev.sourceid)
                    && let Some(catalog) = refresh_device_catalog(&conn, &mut atoms)
                {
                    processor.set_catalog(catalog);
                }
                let _ = super::with_tracker_mut(|tracker, now| {
                    processor.handle_motion(
                        tracker,
                        ev.sourceid,
                        &ev.button_mask,
                        ev.flags,
                        &ev.valuator_mask,
                        &ev.axisvalues,
                        now,
                    );
                });
            }
            Event::XinputButtonRelease(ev) if ev.event == window_id => {
                let _ = super::with_tracker_mut(|tracker, now| {
                    processor.handle_button_release(tracker, ev.sourceid, ev.detail, ev.flags, now);
                });
            }
            Event::XinputLeave(ev) if ev.event == window_id => {
                let _ = super::with_tracker_mut(|tracker, _| {
                    processor.handle_leave(tracker, ev.sourceid, ev.mode, ev.detail);
                });
            }
            Event::XinputFocusOut(ev) if ev.event == window_id => {
                let _ = super::with_tracker_mut(|tracker, _| {
                    processor.handle_focus_out(tracker, ev.mode, ev.detail);
                });
            }
            _ => {}
        }
    }
}

fn intern_atom_create(conn: &RustConnection, name: &[u8]) -> Atom {
    // Use `only_if_exists = false` so standard pressure/tilt axis atoms are
    // interned up front even when no tablet is attached yet at startup,
    // allowing hot-plugged tablets to match those exact atom IDs later.
    conn.intern_atom(false, name)
        .ok()
        .and_then(|c| c.reply().ok())
        .map_or(0, |r| r.atom)
}

fn intern_tablet_atoms(conn: &RustConnection) -> TabletAtoms {
    TabletAtoms {
        abs_pressure: intern_atom_create(conn, b"Abs Pressure"),
        pressure: intern_atom_create(conn, b"Pressure"),
        abs_tilt_x: intern_atom_create(conn, b"Abs Tilt X"),
        abs_tilt_y: intern_atom_create(conn, b"Abs Tilt Y"),
        tilt_x: intern_atom_create(conn, b"Tilt X"),
        tilt_y: intern_atom_create(conn, b"Tilt Y"),
    }
}

fn ensure_tablet_atoms(conn: &RustConnection, atoms: &mut TabletAtoms) {
    if !atoms.has_missing_core_atoms() {
        return;
    }
    if atoms.abs_pressure == 0 {
        atoms.abs_pressure = intern_atom_create(conn, b"Abs Pressure");
    }
    if atoms.pressure == 0 {
        atoms.pressure = intern_atom_create(conn, b"Pressure");
    }
    if atoms.abs_tilt_x == 0 {
        atoms.abs_tilt_x = intern_atom_create(conn, b"Abs Tilt X");
    }
    if atoms.abs_tilt_y == 0 {
        atoms.abs_tilt_y = intern_atom_create(conn, b"Abs Tilt Y");
    }
    if atoms.tilt_x == 0 {
        atoms.tilt_x = intern_atom_create(conn, b"Tilt X");
    }
    if atoms.tilt_y == 0 {
        atoms.tilt_y = intern_atom_create(conn, b"Tilt Y");
    }
}

fn refresh_device_catalog(
    conn: &RustConnection,
    atoms: &mut TabletAtoms,
) -> Option<X11DeviceCatalog> {
    ensure_tablet_atoms(conn, atoms);
    let reply = conn
        .xinput_xi_query_device(XI_ALL_DEVICES)
        .and_then(|c| {
            c.reply()
                .map_err(|_| x11rb::errors::ConnectionError::UnknownError)
        })
        .ok()?;
    Some(classify_xi_devices(&reply.infos, *atoms))
}

fn classify_xi_devices(infos: &[xinput::XIDeviceInfo], atoms: TabletAtoms) -> X11DeviceCatalog {
    let mut catalog = X11DeviceCatalog::default();

    for info in infos {
        if !info.enabled {
            continue;
        }
        catalog.known_device_ids.insert(info.deviceid);

        // Only classify physical/slave pointer devices; skip master pointers
        // (which temporarily mirror whichever slave was last used) and keyboards.
        if info.type_ != xinput::DeviceType::SLAVE_POINTER
            && info.type_ != xinput::DeviceType::FLOATING_SLAVE
        {
            continue;
        }

        let mut pressure = None;
        let mut tilt_x = None;
        let mut tilt_y = None;
        let mut has_direct_touch = false;
        let mut has_dependent_touch = false;

        for class in &info.classes {
            match &class.data {
                xinput::DeviceClassData::Valuator(val) => {
                    let min = fp3232_to_f64(val.min);
                    let max = fp3232_to_f64(val.max);
                    if max <= min || val.label == 0 {
                        continue;
                    }
                    let range = AxisRange {
                        number: val.number,
                        min,
                        max,
                    };
                    if (atoms.abs_pressure != 0 && val.label == atoms.abs_pressure)
                        || (atoms.pressure != 0 && val.label == atoms.pressure)
                    {
                        pressure = Some(range);
                    } else if (atoms.abs_tilt_x != 0 && val.label == atoms.abs_tilt_x)
                        || (atoms.tilt_x != 0 && val.label == atoms.tilt_x)
                    {
                        tilt_x = Some(range);
                    } else if (atoms.abs_tilt_y != 0 && val.label == atoms.abs_tilt_y)
                        || (atoms.tilt_y != 0 && val.label == atoms.tilt_y)
                    {
                        tilt_y = Some(range);
                    }
                }
                xinput::DeviceClassData::Touch(touch) => {
                    if touch.mode == xinput::TouchMode::DIRECT {
                        has_direct_touch = true;
                    } else if touch.mode == xinput::TouchMode::DEPENDENT {
                        has_dependent_touch = true;
                    }
                }
                _ => {}
            }
        }

        let name_lower = String::from_utf8_lossy(&info.name).to_ascii_lowercase();
        let is_eraser = name_lower.contains("eraser");

        // Classify touchscreens and touchpads BEFORE checking `pressure.is_some()`:
        // many Linux touchpads (Synaptics/libinput) and capacitive touchscreens
        // expose an `Abs Pressure` valuator alongside `XITouchClass`, and must
        // never be misclassified as stylus tablets.
        if has_direct_touch && !is_eraser {
            catalog.direct_touch_devices.insert(info.deviceid);
        } else if has_dependent_touch && !is_eraser {
            catalog.dependent_touchpads.insert(info.deviceid);
        } else if pressure.is_some() || is_eraser {
            catalog.tablets.insert(
                info.deviceid,
                TabletDeviceAxes {
                    pressure,
                    tilt_x,
                    tilt_y,
                    is_eraser,
                },
            );
        }
    }

    catalog
}

fn extract_stylus_sample(
    axes: TabletDeviceAxes,
    phase: ContactPhase,
    valuator_mask: &[u32],
    axisvalues: &[Fp3232],
) -> StylusSample {
    let source = axes.source();

    let pressure = axes.pressure.and_then(|p_axis| {
        read_axis_value(valuator_mask, axisvalues, p_axis.number)
            .and_then(|v| normalize_axis(v, p_axis.min, p_axis.max))
    });

    let tilt = match (axes.tilt_x, axes.tilt_y) {
        (Some(tx_axis), Some(ty_axis)) => {
            let tx = read_axis_value(valuator_mask, axisvalues, tx_axis.number)
                .and_then(|v| normalize_tilt_axis(v, tx_axis.min, tx_axis.max));
            let ty = read_axis_value(valuator_mask, axisvalues, ty_axis.number)
                .and_then(|v| normalize_tilt_axis(v, ty_axis.min, ty_axis.max));
            match (tx, ty) {
                (Some(x), Some(y)) => Some((x, y)),
                (Some(x), None) => Some((x, 0.0)),
                (None, Some(y)) => Some((0.0, y)),
                (None, None) => None,
            }
        }
        _ => None,
    };

    StylusSample {
        source,
        phase,
        pressure,
        tilt,
    }
}

#[inline]
fn fp3232_to_f64(value: Fp3232) -> f64 {
    f64::from(value.integral) + (f64::from(value.frac) / 4_294_967_296.0)
}

fn read_axis_value(valuator_mask: &[u32], axisvalues: &[Fp3232], number: u16) -> Option<f64> {
    let idx = valuator_axis_index(valuator_mask, number)?;
    axisvalues.get(idx).copied().map(fp3232_to_f64)
}

fn valuator_axis_index(valuator_mask: &[u32], number: u16) -> Option<usize> {
    let word_idx = usize::from(number) / 32;
    let bit_idx = u32::from(number % 32);
    let word = *valuator_mask.get(word_idx)?;
    if (word & (1u32 << bit_idx)) == 0 {
        return None;
    }
    let before_in_word = if bit_idx == 0 {
        0
    } else {
        (word & ((1u32 << bit_idx) - 1)).count_ones()
    };
    let before_words: u32 = valuator_mask
        .iter()
        .take(word_idx)
        .map(|w| w.count_ones())
        .sum();
    Some((before_words + before_in_word) as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fp(v: i32) -> Fp3232 {
        Fp3232 {
            integral: v,
            frac: 0,
        }
    }

    fn valuator_class(
        sourceid: DeviceId,
        number: u16,
        label: Atom,
        min: i32,
        max: i32,
    ) -> xinput::DeviceClass {
        xinput::DeviceClass {
            len: 0,
            sourceid,
            data: xinput::DeviceClassData::Valuator(xinput::DeviceClassDataValuator {
                number,
                label,
                min: fp(min),
                max: fp(max),
                value: fp(0),
                resolution: 0,
                mode: xinput::ValuatorMode::ABSOLUTE,
            }),
        }
    }

    fn touch_class(sourceid: DeviceId, mode: xinput::TouchMode) -> xinput::DeviceClass {
        xinput::DeviceClass {
            len: 0,
            sourceid,
            data: xinput::DeviceClassData::Touch(xinput::DeviceClassDataTouch {
                mode,
                num_touches: 10,
            }),
        }
    }

    fn device_info(
        deviceid: DeviceId,
        type_: xinput::DeviceType,
        name: &str,
        classes: Vec<xinput::DeviceClass>,
    ) -> xinput::XIDeviceInfo {
        xinput::XIDeviceInfo {
            deviceid,
            type_,
            attachment: 2,
            enabled: true,
            name: name.as_bytes().to_vec(),
            classes,
        }
    }

    fn sample_atoms() -> TabletAtoms {
        TabletAtoms {
            abs_pressure: 301,
            pressure: 302,
            abs_tilt_x: 303,
            abs_tilt_y: 304,
            tilt_x: 305,
            tilt_y: 306,
        }
    }

    fn sample_catalog() -> X11DeviceCatalog {
        let atoms = sample_atoms();
        let infos = vec![
            // Master pointer mirrors slave classes; must NOT be indexed as tablet/touch.
            device_info(
                2,
                xinput::DeviceType::MASTER_POINTER,
                "Virtual core pointer",
                vec![valuator_class(2, 2, atoms.abs_pressure, 0, 8192)],
            ),
            // USB mouse
            device_info(9, xinput::DeviceType::SLAVE_POINTER, "USB Mouse", vec![]),
            // Laptop touchpad (DEPENDENT touch + Abs Pressure -> STILL touchpad, not stylus!)
            device_info(
                10,
                xinput::DeviceType::SLAVE_POINTER,
                "SynPS/2 Synaptics TouchPad",
                vec![
                    touch_class(10, xinput::TouchMode::DEPENDENT),
                    valuator_class(10, 2, atoms.abs_pressure, 0, 255),
                ],
            ),
            // Stylus pen
            device_info(
                12,
                xinput::DeviceType::SLAVE_POINTER,
                "Wacom Intuos Pro Pen stylus",
                vec![
                    valuator_class(12, 2, atoms.abs_pressure, 0, 8192),
                    valuator_class(12, 3, atoms.abs_tilt_x, -64, 63),
                    valuator_class(12, 4, atoms.abs_tilt_y, -64, 63),
                ],
            ),
            // Inverted eraser
            device_info(
                13,
                xinput::DeviceType::SLAVE_POINTER,
                "Wacom Intuos Pro Pen eraser",
                vec![valuator_class(13, 2, atoms.abs_pressure, 0, 8192)],
            ),
            // Direct touchscreen (DIRECT touch + Abs Pressure -> STILL touchscreen, not stylus!)
            device_info(
                14,
                xinput::DeviceType::SLAVE_POINTER,
                "ELAN Touchscreen",
                vec![
                    touch_class(14, xinput::TouchMode::DIRECT),
                    valuator_class(14, 2, atoms.abs_pressure, 0, 1024),
                ],
            ),
        ];
        classify_xi_devices(&infos, atoms)
    }

    #[test]
    fn fp3232_and_valuator_index_decoding() {
        let half = Fp3232 {
            integral: 10,
            frac: 0x8000_0000,
        };
        assert!((fp3232_to_f64(half) - 10.5).abs() < 1e-6);

        let mask = [0b1010_0100u32]; // bits 2, 5, 7 set
        assert_eq!(valuator_axis_index(&mask, 0), None);
        assert_eq!(valuator_axis_index(&mask, 2), Some(0));
        assert_eq!(valuator_axis_index(&mask, 5), Some(1));
        assert_eq!(valuator_axis_index(&mask, 7), Some(2));
        assert_eq!(valuator_axis_index(&mask, 8), None);
    }

    #[test]
    fn hotplug_device_classification_requires_non_zero_atoms_and_separates_touch_devices() {
        let atoms = sample_atoms();
        let pen = device_info(
            20,
            xinput::DeviceType::SLAVE_POINTER,
            "Hotplugged Pen stylus",
            vec![valuator_class(20, 2, atoms.abs_pressure, 0, 4096)],
        );

        // If atoms were missing (the old `intern_atom(true)` bug), nothing matches.
        let broken_catalog =
            classify_xi_devices(std::slice::from_ref(&pen), TabletAtoms::default());
        assert!(!broken_catalog.tablets.contains_key(&20));

        // With non-zero atoms interned upfront (`intern_atom(false)`), hotplug matches immediately.
        let good_catalog = classify_xi_devices(std::slice::from_ref(&pen), atoms);
        assert!(good_catalog.tablets.contains_key(&20));
        assert!(!good_catalog.tablets[&20].is_eraser);

        let full = sample_catalog();
        assert!(!full.tablets.contains_key(&2)); // master skipped
        assert!(!full.tablets.contains_key(&10)); // touchpad with Abs Pressure NOT misclassified
        assert!(!full.tablets.contains_key(&14)); // touchscreen with Abs Pressure NOT misclassified
        assert!(full.tablets.contains_key(&12));
        assert!(full.tablets.contains_key(&13));
        assert!(full.tablets[&13].is_eraser);
        assert!(full.direct_touch_devices.contains(&14));
        assert!(full.dependent_touchpads.contains(&10));
        assert!(!full.direct_touch_devices.contains(&10));
    }

    #[test]
    fn xi2_queued_release_grace_and_inverted_eraser_slave_switch_mitigate_gpui_races() {
        let processor = X11EventProcessor::new(sample_catalog());
        let mut tracker = ContactTracker::default();
        tracker.set_release_grace_ms(X11_RELEASE_GRACE_MS);

        // No redundant refresh required for known stylus/eraser/touch/mouse IDs.
        assert!(!processor.needs_refresh_for_source(12));
        assert!(!processor.needs_refresh_for_source(13));
        assert!(!processor.needs_refresh_for_source(14));
        assert!(!processor.needs_refresh_for_source(9));
        assert!(processor.needs_refresh_for_source(99)); // truly new hotplugged device

        // Race 1: Pen draws, XI2 receives ButtonRelease at t=120 before GPUI drains
        // queued Motion at t=132 -> pressure_at(132) preserves live pressure instead
        // of triggering false tail_ended!
        let mask_p = [1u32 << 2];
        processor.handle_button_press(
            &mut tracker,
            12,
            1,
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(4096)],
            100.0,
        );
        assert_eq!(tracker.pressure_at(100.0), Some(0.5));
        processor.handle_button_release(
            &mut tracker,
            12,
            1,
            xinput::PointerEventFlags::from(0u32),
            120.0,
        );
        // Immediate hover packets from the same pen after release do not break grace.
        processor.handle_motion(
            &mut tracker,
            12,
            &[0],
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(0)],
            124.0,
        );
        assert_eq!(tracker.pressure_at(132.0), Some(0.5));
        // After grace window expires, pressure returns to None.
        assert_eq!(tracker.pressure_at(180.0), None);

        // Race 2: Flipping to inverted eraser triggers SLAVE_SWITCH before ButtonPress ->
        // is_eraser() is already true before GPUI handles MouseDown!
        processor.handle_device_changed(
            &mut tracker,
            13,
            xinput::ChangeReason::SLAVE_SWITCH,
            200.0,
        );
        assert!(tracker.is_eraser_at(200.0));
        assert_eq!(tracker.pressure_at(200.0), None);

        // Fast inverted-eraser tap: ButtonPress + ButtonRelease both arrive on XI2
        // before GPUI reads MouseDown at t=215 -> is_eraser_at(215) stays true!
        processor.handle_button_press(
            &mut tracker,
            13,
            1,
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(2048)],
            205.0,
        );
        processor.handle_button_release(
            &mut tracker,
            13,
            1,
            xinput::PointerEventFlags::from(0u32),
            208.0,
        );
        assert!(tracker.is_eraser_at(215.0));

        // Switching back to normal pen immediately clears eraser state.
        processor.handle_device_changed(
            &mut tracker,
            12,
            xinput::ChangeReason::SLAVE_SWITCH,
            220.0,
        );
        assert!(!tracker.is_eraser_at(220.0));
    }

    #[test]
    fn x11_pointer_emulated_touch_enables_palm_rejection_without_wiping_pen() {
        let processor = X11EventProcessor::new(sample_catalog());
        let mut tracker = ContactTracker::default();
        tracker.set_release_grace_ms(X11_RELEASE_GRACE_MS);

        let mask_p = [1u32 << 2];
        // Pen #12 presses down with pressure 0.75.
        processor.handle_button_press(
            &mut tracker,
            12,
            1,
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(6144)],
            100.0,
        );
        assert_eq!(tracker.pressure_at(100.0), Some(0.75));

        // Direct touchscreen (#14) pointer-emulated palm touch lands and moves ->
        // rejected as palm AND does NOT clear active pen pressure!
        processor.handle_button_press(
            &mut tracker,
            14,
            1,
            xinput::PointerEventFlags::POINTER_EMULATED,
            &[],
            &[],
            110.0,
        );
        assert!(tracker.is_touch_rejected(14));
        assert!(tracker.is_last_touch_palm_rejected());
        assert_eq!(tracker.pressure_at(110.0), Some(0.75));

        // Grab-notify Leave/FocusOut and mouse/touchpad motion must NOT wipe pen #12.
        processor.handle_leave(
            &mut tracker,
            12,
            xinput::NotifyMode::GRAB,
            xinput::NotifyDetail::NONLINEAR,
        );
        processor.handle_focus_out(
            &mut tracker,
            xinput::NotifyMode::GRAB,
            xinput::NotifyDetail::NONLINEAR,
        );
        processor.handle_motion(
            &mut tracker,
            10,
            &[0],
            xinput::PointerEventFlags::from(0u32),
            &[],
            &[],
            112.0,
        );
        processor.handle_motion(
            &mut tracker,
            9,
            &[0],
            xinput::PointerEventFlags::from(0u32),
            &[],
            &[],
            113.0,
        );
        assert_eq!(tracker.pressure_at(113.0), Some(0.75));

        // Pen #12 continues moving -> not blocked by resting palm.
        processor.handle_motion(
            &mut tracker,
            12,
            &[XI_BUTTON_1_MASK],
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(4096)],
            115.0,
        );
        assert!(!tracker.is_last_touch_palm_rejected());
        assert_eq!(tracker.pressure_at(115.0), Some(0.5));

        // Palm touch #14 lifts -> unlatches without touching active pen #12!
        processor.handle_button_release(
            &mut tracker,
            14,
            1,
            xinput::PointerEventFlags::POINTER_EMULATED,
            120.0,
        );
        assert!(!tracker.is_touch_rejected(14));
        assert_eq!(tracker.pressure_at(120.0), Some(0.5));

        // Genuine window focus loss clears contact cleanly.
        processor.handle_focus_out(
            &mut tracker,
            xinput::NotifyMode::NORMAL,
            xinput::NotifyDetail::NONLINEAR,
        );
        assert_eq!(tracker.pressure_at(125.0), None);
    }

    #[test]
    fn x11_quick_palm_tap_grace_and_hover_without_up_and_mouse_slave_switch() {
        let processor = X11EventProcessor::new(sample_catalog());
        let mut tracker = ContactTracker::default();
        tracker.set_release_grace_ms(X11_RELEASE_GRACE_MS);

        let mask_p = [1u32 << 2];

        // 1) Pen hovers, quick palm tap arrives (Down + Up on XI2 before GPUI
        //    drains MouseDown) -> palm guard stays active during release grace,
        //    then clears immediately on real pen Down or after grace expiry.
        processor.handle_device_changed(
            &mut tracker,
            12,
            xinput::ChangeReason::SLAVE_SWITCH,
            100.0,
        );
        processor.handle_button_press(
            &mut tracker,
            14,
            1,
            xinput::PointerEventFlags::POINTER_EMULATED,
            &[],
            &[],
            110.0,
        );
        processor.handle_button_release(
            &mut tracker,
            14,
            1,
            xinput::PointerEventFlags::POINTER_EMULATED,
            114.0,
        );
        assert!(!tracker.is_touch_rejected(14));
        assert!(tracker.is_last_touch_palm_rejected_at(120.0));
        assert!(!tracker.is_last_touch_palm_rejected_at(170.0));

        // 2) Driver transitions directly from Move to Hover without ButtonRelease ->
        //    X11 release grace preserves last pressure for queued GPUI motion.
        processor.handle_button_press(
            &mut tracker,
            12,
            1,
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(4096)],
            200.0,
        );
        processor.handle_motion(
            &mut tracker,
            12,
            &[0], // button 1 cleared without ButtonRelease
            xinput::PointerEventFlags::from(0u32),
            &mask_p,
            &[fp(0)],
            210.0,
        );
        assert_eq!(tracker.pressure_at(225.0), Some(0.5));
        assert_eq!(tracker.pressure_at(270.0), None);

        // 3) Inverted eraser hover cleared promptly on SLAVE_SWITCH to USB mouse.
        processor.handle_device_changed(
            &mut tracker,
            13,
            xinput::ChangeReason::SLAVE_SWITCH,
            300.0,
        );
        assert!(tracker.is_eraser_at(300.0));
        processor.handle_device_changed(&mut tracker, 9, xinput::ChangeReason::SLAVE_SWITCH, 305.0);
        assert!(!tracker.is_eraser_at(305.0));
    }
}
