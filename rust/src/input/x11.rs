//! Per-window Linux X11 XInput2 stylus pressure and tilt observer.
//!
//! Opens a dedicated normal user-level `x11rb` connection and calls
//! `XISelectEvents` solely on our own GPUI window ID (never the root window,
//! never grabbing devices, never requiring root). Because XInput2 allows
//! multiple clients to select pointer/motion events on the same window, this
//! observes stylus valuators (`Abs Pressure`, `Abs Tilt X`, `Abs Tilt Y`)
//! without interfering with GPUI's own XCB event loop.

use std::collections::HashMap;
use std::thread;

use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xinput::{self, ConnectionExt as _, DeviceId, Fp3232, XIEventMask};
use x11rb::protocol::xproto::{self, Atom, ChangeWindowAttributesAux, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;

use super::state::{
    ContactPhase, NativeBackend, PointerSource, StylusSample, normalize_axis, normalize_tilt_axis,
};

const XI_ALL_DEVICES: DeviceId = 0;
const XI_ALL_MASTER_DEVICES: DeviceId = 1;

/// XInput2 `button_mask` bit for primary button 1 (stylus nib / left click).
const XI_BUTTON_1_MASK: u32 = 1 << 1;

#[derive(Clone, Copy, Debug)]
struct AxisRange {
    number: u16,
    min: f64,
    max: f64,
}

#[derive(Clone, Copy, Debug)]
struct TabletDeviceAxes {
    pressure: AxisRange,
    tilt_x: Option<AxisRange>,
    tilt_y: Option<AxisRange>,
    is_eraser: bool,
}

#[derive(Clone, Copy, Debug)]
struct TabletAtoms {
    abs_pressure: Atom,
    pressure: Atom,
    abs_tilt_x: Atom,
    abs_tilt_y: Atom,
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

    let pointer_mask = XIEventMask::BUTTON_PRESS
        | XIEventMask::BUTTON_RELEASE
        | XIEventMask::MOTION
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

    let atoms = intern_tablet_atoms(&conn);
    let initial_devices = query_tablet_devices(&conn, atoms);

    let spawn_result = thread::Builder::new()
        .name(format!("veditor-xi2-{window_id:#x}"))
        .spawn(move || {
            run_event_loop(conn, window_id, atoms, initial_devices);
            super::clear_contact();
            super::unregister_window(window_id as usize);
        });

    if spawn_result.is_ok() {
        super::set_backend(NativeBackend::LinuxX11XInput2);
        true
    } else {
        false
    }
}

fn run_event_loop(
    conn: RustConnection,
    window_id: u32,
    atoms: TabletAtoms,
    mut devices: HashMap<DeviceId, TabletDeviceAxes>,
) {
    while let Ok(event) = conn.wait_for_event() {
        match event {
            Event::DestroyNotify(ev) if ev.window == window_id => break,
            Event::XinputHierarchy(_) | Event::XinputDeviceChanged(_) => {
                devices = query_tablet_devices(&conn, atoms);
            }
            Event::XinputButtonPress(ev) if ev.event == window_id => {
                if !devices.contains_key(&ev.sourceid) {
                    // Refresh once in case a tablet was hot-plugged before a
                    // hierarchy event arrived.
                    devices = query_tablet_devices(&conn, atoms);
                }
                if let Some(axes) = devices.get(&ev.sourceid).copied() {
                    if ev.detail == 1 {
                        let sample = extract_stylus_sample(
                            axes,
                            ContactPhase::Down,
                            &ev.valuator_mask,
                            &ev.axisvalues,
                        );
                        super::push_sample(sample);
                    }
                } else {
                    super::clear_contact();
                }
            }
            Event::XinputMotion(ev) if ev.event == window_id => {
                if let Some(axes) = devices.get(&ev.sourceid).copied() {
                    let primary_down =
                        (ev.button_mask.first().copied().unwrap_or(0) & XI_BUTTON_1_MASK) != 0;
                    let phase = if primary_down {
                        ContactPhase::Move
                    } else {
                        ContactPhase::Hover
                    };
                    let sample =
                        extract_stylus_sample(axes, phase, &ev.valuator_mask, &ev.axisvalues);
                    super::push_sample(sample);
                } else {
                    super::clear_contact();
                }
            }
            Event::XinputButtonRelease(ev) if ev.event == window_id => {
                if ev.detail == 1 {
                    super::push_sample(StylusSample {
                        source: PointerSource::StylusPen,
                        phase: ContactPhase::Up,
                        pressure: None,
                        tilt: None,
                    });
                }
            }
            Event::XinputLeave(ev) if ev.event == window_id => {
                super::clear_contact();
            }
            Event::XinputFocusOut(ev) if ev.event == window_id => {
                super::clear_contact();
            }
            _ => {}
        }
    }
}

fn intern_tablet_atoms(conn: &RustConnection) -> TabletAtoms {
    let intern = |name: &[u8]| -> Atom {
        conn.intern_atom(true, name)
            .ok()
            .and_then(|c| c.reply().ok())
            .map_or(0, |r| r.atom)
    };
    TabletAtoms {
        abs_pressure: intern(b"Abs Pressure"),
        pressure: intern(b"Pressure"),
        abs_tilt_x: intern(b"Abs Tilt X"),
        abs_tilt_y: intern(b"Abs Tilt Y"),
    }
}

fn query_tablet_devices(
    conn: &RustConnection,
    atoms: TabletAtoms,
) -> HashMap<DeviceId, TabletDeviceAxes> {
    let mut result = HashMap::new();
    let Ok(reply) = conn.xinput_xi_query_device(XI_ALL_DEVICES).and_then(|c| {
        c.reply()
            .map_err(|_| x11rb::errors::ConnectionError::UnknownError)
    }) else {
        return result;
    };

    for info in reply.infos {
        if !info.enabled {
            continue;
        }
        let mut pressure = None;
        let mut tilt_x = None;
        let mut tilt_y = None;

        for class in &info.classes {
            if let xinput::DeviceClassData::Valuator(val) = &class.data {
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
                if val.label == atoms.abs_pressure || val.label == atoms.pressure {
                    pressure = Some(range);
                } else if val.label == atoms.abs_tilt_x {
                    tilt_x = Some(range);
                } else if val.label == atoms.abs_tilt_y {
                    tilt_y = Some(range);
                }
            }
        }

        if let Some(pressure) = pressure {
            let name_lower = String::from_utf8_lossy(&info.name).to_ascii_lowercase();
            let is_eraser = name_lower.contains("eraser");
            result.insert(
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

    result
}

fn extract_stylus_sample(
    axes: TabletDeviceAxes,
    phase: ContactPhase,
    valuator_mask: &[u32],
    axisvalues: &[Fp3232],
) -> StylusSample {
    let source = if axes.is_eraser {
        PointerSource::StylusEraser
    } else {
        PointerSource::StylusPen
    };

    let pressure = read_axis_value(valuator_mask, axisvalues, axes.pressure.number)
        .and_then(|v| normalize_axis(v, axes.pressure.min, axes.pressure.max));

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
}
