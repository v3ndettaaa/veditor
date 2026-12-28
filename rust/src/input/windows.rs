//! Per-window Windows Ink (`WM_POINTER*`) stylus pressure, tilt, and palm
//! rejection router.
//!
//! Installs a composable Win32 window subclass (`SetWindowSubclass` from
//! `comctl32.dll`) on our own GPUI window `HWND` and routes `WM_POINTERENTER`,
//! `WM_POINTERDOWN`, `WM_POINTERUPDATE`, `WM_POINTERUP`, `WM_POINTERLEAVE`,
//! `WM_POINTERCAPTURECHANGED`, focus/capture loss, and legacy/promoted
//! `WM_MOUSE*` messages per `pointer_id` and pointer type:
//! - Valid `PT_PEN` messages are decoded (pressure, tilt, inverted/eraser
//!   flags without misclassifying `PEN_FLAG_BARREL`) and forwarded unchanged to
//!   `DefSubclassProc` so Windows promotes them to GPUI mouse events.
//! - Rejected `PT_TOUCH` messages (when palm rejection is enabled) are
//!   swallowed (returning `0` without calling `DefSubclassProc`) so Windows
//!   never promotes a resting palm to mouse clicks/drags/releases.
//! - Promoted touch `WM_MOUSE*` messages (`MI_WP_SIGNATURE | 0x80`) are also
//!   suppressed while palm rejection rejects touch, whereas promoted pen
//!   (`MI_WP_SIGNATURE` without `0x80`) and physical mouse messages are
//!   dispatched with the viewport palm guard bypassed so valid pen and mouse
//!   fallback are never blocked by a resting palm.
//!
//! All classification and routing logic lives in [`WindowsPointerRouter`] and
//! compiles on every platform so it is verified deterministically by unit tests
//! without requiring a Windows host.

#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::collections::HashMap;
#[cfg(target_os = "windows")]
use std::ffi::c_void;

#[cfg(target_os = "windows")]
use super::state::NativeBackend;
use super::state::{ContactPhase, ContactTracker, PointerSource, StylusSample, normalize_axis};

const WM_KILLFOCUS: u32 = 0x0008;
const WM_CANCELMODE: u32 = 0x001F;
const WM_NCDESTROY: u32 = 0x0082;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_LBUTTONDBLCLK: u32 = 0x0203;
const WM_RBUTTONDOWN: u32 = 0x0204;
const WM_RBUTTONUP: u32 = 0x0205;
const WM_RBUTTONDBLCLK: u32 = 0x0206;
const WM_MBUTTONDOWN: u32 = 0x0207;
const WM_MBUTTONUP: u32 = 0x0208;
const WM_MBUTTONDBLCLK: u32 = 0x0209;
const WM_CAPTURECHANGED: u32 = 0x0215;
const WM_POINTERUPDATE: u32 = 0x0245;
const WM_POINTERDOWN: u32 = 0x0246;
const WM_POINTERUP: u32 = 0x0247;
const WM_POINTERENTER: u32 = 0x0249;
const WM_POINTERLEAVE: u32 = 0x024A;
const WM_POINTERCAPTURECHANGED: u32 = 0x024C;

const MK_LBUTTON: usize = 0x0001;
const MK_RBUTTON: usize = 0x0002;
const MK_MBUTTON: usize = 0x0010;

const PT_POINTER: u32 = 1;
const PT_TOUCH: u32 = 2;
const PT_PEN: u32 = 3;
const PT_MOUSE: u32 = 4;
const PT_TOUCHPAD: u32 = 5;

const POINTER_FLAG_INCONTACT: u32 = 0x0000_0004;
const POINTER_FLAG_CANCELED: u32 = 0x0000_8000;

/// High-word `wParam` flags for `WM_POINTER*` messages (`winuser.h`).
const POINTER_MESSAGE_FLAG_INCONTACT: u32 = 0x0000_0004;
const POINTER_MESSAGE_FLAG_CANCELED: u32 = 0x0000_8000;

const PEN_FLAG_BARREL: u32 = 0x0000_0001;
const PEN_FLAG_INVERTED: u32 = 0x0000_0002;
const PEN_FLAG_ERASER: u32 = 0x0000_0004;

const PEN_MASK_PRESSURE: u32 = 0x0000_0001;
const PEN_MASK_TILT_X: u32 = 0x0000_0004;
const PEN_MASK_TILT_Y: u32 = 0x0000_0008;

/// Windows marks synthesized pen/touch mouse messages with `0xFF515700` in the
/// low-32 upper-24 bits of `GetMessageExtraInfo()`, with bit `0x80` set for
/// touch and clear for pen/stylus.
const MI_WP_SIGNATURE_MASK: usize = 0xFFFF_FF00;
const MI_WP_SIGNATURE: usize = 0xFF51_5700;
const MI_WP_TOUCH_BIT: usize = 0x0000_0080;

const MAX_CACHED_POINTERS: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WinPointerKind {
    Pen,
    Touch,
    Mouse,
    Touchpad,
    Unknown,
}

impl WinPointerKind {
    #[inline]
    pub(crate) fn from_raw(pointer_type: u32) -> Self {
        match pointer_type {
            PT_PEN => Self::Pen,
            PT_TOUCH => Self::Touch,
            PT_MOUSE => Self::Mouse,
            PT_TOUCHPAD => Self::Touchpad,
            _ => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MouseMessageOrigin {
    PhysicalMouse,
    PromotedPen,
    PromotedTouch,
}

#[inline]
pub(crate) fn classify_mouse_extra_info(extra_info: usize) -> MouseMessageOrigin {
    if (extra_info & MI_WP_SIGNATURE_MASK) == MI_WP_SIGNATURE {
        if (extra_info & MI_WP_TOUCH_BIT) != 0 {
            MouseMessageOrigin::PromotedTouch
        } else {
            MouseMessageOrigin::PromotedPen
        }
    } else {
        MouseMessageOrigin::PhysicalMouse
    }
}

/// Platform-independent snapshot of the relevant fields from `POINTER_PEN_INFO`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct WinPenData {
    pub pointer_flags: u32,
    pub pen_flags: u32,
    pub pen_mask: u32,
    pub pressure: u32,
    pub tilt_x: i32,
    pub tilt_y: i32,
}

/// Subclass dispatch decision for a Win32 pointer or mouse message.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WinDispatchAction {
    /// Forward unchanged to `DefSubclassProc`.
    Forward,
    /// Forward to `DefSubclassProc` while bypassing the viewport palm guard
    /// because the message is known to originate from a valid pen or physical
    /// mouse rather than a rejected palm touch.
    ForwardNonPalm,
    /// Swallow the message (return `0`, do not call `DefSubclassProc`) so
    /// rejected palm touches are never promoted to mouse events or delivered to
    /// GPUI.
    Swallow,
}

#[inline]
pub(crate) fn pointer_id_from_wparam(wparam: usize) -> u32 {
    (wparam & 0xFFFF) as u32
}

#[inline]
pub(crate) fn pointer_msg_flags_from_wparam(wparam: usize) -> u32 {
    ((wparam >> 16) & 0xFFFF) as u32
}

#[inline]
pub(crate) fn pen_source_from_flags(pen_flags: u32) -> PointerSource {
    // Only dedicated eraser / inverted-tail flags select StylusEraser.
    // Side barrel button (`PEN_FLAG_BARREL`) must NOT be misclassified as eraser.
    if (pen_flags & (PEN_FLAG_ERASER | PEN_FLAG_INVERTED)) != 0 {
        PointerSource::StylusEraser
    } else {
        PointerSource::StylusPen
    }
}

pub(crate) fn decode_pen_sample(msg: u32, pen: WinPenData) -> StylusSample {
    let source = pen_source_from_flags(pen.pen_flags);
    let in_contact = (pen.pointer_flags & POINTER_FLAG_INCONTACT) != 0;
    let phase = if !in_contact {
        ContactPhase::Hover
    } else if msg == WM_POINTERDOWN {
        ContactPhase::Down
    } else {
        ContactPhase::Move
    };

    let pressure = if (pen.pen_mask & PEN_MASK_PRESSURE) != 0 {
        normalize_axis(f64::from(pen.pressure), 0.0, 1024.0)
    } else {
        None
    };

    let tilt = if (pen.pen_mask & (PEN_MASK_TILT_X | PEN_MASK_TILT_Y)) != 0 {
        let tx = if (pen.pen_mask & PEN_MASK_TILT_X) != 0 {
            pen.tilt_x as f32
        } else {
            0.0
        };
        let ty = if (pen.pen_mask & PEN_MASK_TILT_Y) != 0 {
            pen.tilt_y as f32
        } else {
            0.0
        };
        Some((tx, ty))
    } else {
        None
    };

    StylusSample {
        source,
        phase,
        pressure,
        tilt,
    }
}

/// Stateful per-pointer router for Windows `WM_POINTER*` and `WM_MOUSE*` messages.
///
/// Caches observed pointer types by `pointer_id` so `WM_POINTERUP`,
/// `WM_POINTERLEAVE`, and `WM_POINTERCAPTURECHANGED` still distinguish
/// `PT_PEN` vs `PT_TOUCH` vs `PT_MOUSE`/`PT_TOUCHPAD`/unknown even when
/// `GetPointerType` fails during pointer teardown.
#[derive(Clone, Debug, Default)]
pub(crate) struct WindowsPointerRouter {
    known_pointers: HashMap<u32, WinPointerKind>,
}

impl WindowsPointerRouter {
    pub(crate) fn clear(&mut self) {
        self.known_pointers.clear();
    }

    pub(crate) fn cached_kind(&self, pointer_id: u32) -> Option<WinPointerKind> {
        self.known_pointers.get(&pointer_id).copied()
    }

    fn resolve_kind(
        &mut self,
        pointer_id: u32,
        raw_type: Option<u32>,
        remove_after: bool,
    ) -> WinPointerKind {
        if let Some(raw) = raw_type {
            let kind = WinPointerKind::from_raw(raw);
            if remove_after {
                self.known_pointers.remove(&pointer_id);
            } else if kind != WinPointerKind::Unknown {
                if self.known_pointers.len() >= MAX_CACHED_POINTERS
                    && !self.known_pointers.contains_key(&pointer_id)
                {
                    self.known_pointers.clear();
                }
                self.known_pointers.insert(pointer_id, kind);
            }
            kind
        } else if remove_after {
            self.known_pointers
                .remove(&pointer_id)
                .unwrap_or(WinPointerKind::Unknown)
        } else {
            self.known_pointers
                .get(&pointer_id)
                .copied()
                .unwrap_or(WinPointerKind::Unknown)
        }
    }

    pub(crate) fn handle_pointer_enter(
        &mut self,
        tracker: &mut ContactTracker,
        pointer_id: u32,
        pointer_msg_flags: u32,
        raw_type: Option<u32>,
        pen_data: Option<WinPenData>,
        now_ms: f64,
    ) -> WinDispatchAction {
        let kind = self.resolve_kind(pointer_id, raw_type, false);
        match kind {
            WinPointerKind::Pen => {
                if let Some(pen) = pen_data {
                    if (pen.pointer_flags & POINTER_FLAG_CANCELED) != 0
                        || (pointer_msg_flags & POINTER_MESSAGE_FLAG_CANCELED) != 0
                    {
                        let _ = tracker.on_sample_at(
                            StylusSample {
                                source: pen_source_from_flags(pen.pen_flags),
                                phase: ContactPhase::Cancel,
                                pressure: None,
                                tilt: None,
                            },
                            i64::from(pointer_id),
                            now_ms,
                        );
                    } else {
                        let sample = decode_pen_sample(WM_POINTERUPDATE, pen);
                        let _ = tracker.on_sample_at(sample, i64::from(pointer_id), now_ms);
                    }
                }
                WinDispatchAction::Forward
            }
            WinPointerKind::Touch => {
                if tracker.is_touch_rejected(i64::from(pointer_id))
                    || tracker.should_suppress_promoted_touch_at(now_ms)
                {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            WinPointerKind::Mouse | WinPointerKind::Touchpad | WinPointerKind::Unknown => {
                WinDispatchAction::Forward
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle_pointer_down_or_update(
        &mut self,
        tracker: &mut ContactTracker,
        msg: u32,
        pointer_id: u32,
        pointer_msg_flags: u32,
        raw_type: Option<u32>,
        pen_data: Option<WinPenData>,
        now_ms: f64,
    ) -> WinDispatchAction {
        let kind = self.resolve_kind(pointer_id, raw_type, false);
        match kind {
            WinPointerKind::Touch => {
                let phase = if (pointer_msg_flags & POINTER_MESSAGE_FLAG_CANCELED) != 0 {
                    ContactPhase::Cancel
                } else if msg == WM_POINTERDOWN {
                    ContactPhase::Down
                } else if (pointer_msg_flags & POINTER_MESSAGE_FLAG_INCONTACT) != 0 {
                    ContactPhase::Move
                } else {
                    ContactPhase::Hover
                };
                let rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                if rejected {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            WinPointerKind::Pen => {
                if let Some(pen) = pen_data {
                    if (pen.pointer_flags & POINTER_FLAG_CANCELED) != 0
                        || (pointer_msg_flags & POINTER_MESSAGE_FLAG_CANCELED) != 0
                    {
                        let _ = tracker.on_sample_at(
                            StylusSample {
                                source: pen_source_from_flags(pen.pen_flags),
                                phase: ContactPhase::Cancel,
                                pressure: None,
                                tilt: None,
                            },
                            i64::from(pointer_id),
                            now_ms,
                        );
                    } else {
                        let sample = decode_pen_sample(msg, pen);
                        let _ = tracker.on_sample_at(sample, i64::from(pointer_id), now_ms);
                    }
                } else if (pointer_msg_flags & POINTER_MESSAGE_FLAG_CANCELED) != 0 {
                    let _ = tracker.on_sample_at(
                        StylusSample {
                            source: PointerSource::StylusPen,
                            phase: ContactPhase::Cancel,
                            pressure: None,
                            tilt: None,
                        },
                        i64::from(pointer_id),
                        now_ms,
                    );
                }
                WinDispatchAction::Forward
            }
            WinPointerKind::Mouse => {
                let phase = if (pointer_msg_flags & POINTER_MESSAGE_FLAG_CANCELED) != 0 {
                    ContactPhase::Cancel
                } else if msg == WM_POINTERDOWN {
                    ContactPhase::Down
                } else if (pointer_msg_flags & POINTER_MESSAGE_FLAG_INCONTACT) != 0 {
                    ContactPhase::Move
                } else {
                    ContactPhase::Hover
                };
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Mouse,
                        phase,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                WinDispatchAction::Forward
            }
            WinPointerKind::Touchpad | WinPointerKind::Unknown => WinDispatchAction::Forward,
        }
    }

    pub(crate) fn handle_pointer_up(
        &mut self,
        tracker: &mut ContactTracker,
        pointer_id: u32,
        raw_type: Option<u32>,
        pen_data: Option<WinPenData>,
        now_ms: f64,
    ) -> WinDispatchAction {
        let kind = self.resolve_kind(pointer_id, raw_type, false);
        match kind {
            WinPointerKind::Touch => {
                let was_rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase: ContactPhase::Up,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                if was_rejected {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            WinPointerKind::Pen => {
                let source = pen_data.map_or(PointerSource::StylusPen, |pen| {
                    pen_source_from_flags(pen.pen_flags)
                });
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source,
                        phase: ContactPhase::Up,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                WinDispatchAction::Forward
            }
            WinPointerKind::Mouse => {
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Mouse,
                        phase: ContactPhase::Up,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                WinDispatchAction::Forward
            }
            WinPointerKind::Touchpad | WinPointerKind::Unknown => WinDispatchAction::Forward,
        }
    }

    pub(crate) fn handle_pointer_leave(
        &mut self,
        tracker: &mut ContactTracker,
        pointer_id: u32,
        raw_type: Option<u32>,
    ) -> WinDispatchAction {
        let kind = self.resolve_kind(pointer_id, raw_type, true);
        match kind {
            WinPointerKind::Pen => {
                tracker.on_stylus_leave(i64::from(pointer_id));
                WinDispatchAction::Forward
            }
            WinPointerKind::Touch => {
                if tracker.on_touch_leave(i64::from(pointer_id)) {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            WinPointerKind::Mouse | WinPointerKind::Touchpad | WinPointerKind::Unknown => {
                WinDispatchAction::Forward
            }
        }
    }

    pub(crate) fn handle_pointer_capture_changed(
        &mut self,
        tracker: &mut ContactTracker,
        pointer_id: u32,
        raw_type: Option<u32>,
        now_ms: f64,
    ) -> WinDispatchAction {
        let kind = self.resolve_kind(pointer_id, raw_type, false);
        match kind {
            WinPointerKind::Pen => {
                let _ = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::StylusPen,
                        phase: ContactPhase::Cancel,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                WinDispatchAction::Forward
            }
            WinPointerKind::Touch => {
                let was_rejected = tracker.on_sample_at(
                    StylusSample {
                        source: PointerSource::Touch,
                        phase: ContactPhase::Cancel,
                        pressure: None,
                        tilt: None,
                    },
                    i64::from(pointer_id),
                    now_ms,
                );
                if was_rejected {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            WinPointerKind::Mouse | WinPointerKind::Touchpad | WinPointerKind::Unknown => {
                WinDispatchAction::Forward
            }
        }
    }

    pub(crate) fn handle_mouse_message(
        &mut self,
        tracker: &mut ContactTracker,
        msg: u32,
        wparam: usize,
        extra_info: usize,
        now_ms: f64,
    ) -> WinDispatchAction {
        match classify_mouse_extra_info(extra_info) {
            MouseMessageOrigin::PromotedTouch => {
                if tracker.should_suppress_promoted_touch_at(now_ms) {
                    WinDispatchAction::Swallow
                } else {
                    WinDispatchAction::Forward
                }
            }
            MouseMessageOrigin::PromotedPen => WinDispatchAction::ForwardNonPalm,
            MouseMessageOrigin::PhysicalMouse => {
                match msg {
                    WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_LBUTTONDBLCLK
                    | WM_RBUTTONDBLCLK | WM_MBUTTONDBLCLK => {
                        let _ = tracker.on_sample_at(
                            StylusSample {
                                source: PointerSource::Mouse,
                                phase: ContactPhase::Down,
                                pressure: None,
                                tilt: None,
                            },
                            0,
                            now_ms,
                        );
                    }
                    WM_MOUSEMOVE => {
                        let any_button = (wparam & (MK_LBUTTON | MK_RBUTTON | MK_MBUTTON)) != 0;
                        let phase = if any_button {
                            ContactPhase::Move
                        } else {
                            ContactPhase::Hover
                        };
                        let _ = tracker.on_sample_at(
                            StylusSample {
                                source: PointerSource::Mouse,
                                phase,
                                pressure: None,
                                tilt: None,
                            },
                            0,
                            now_ms,
                        );
                    }
                    WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP => {
                        let _ = tracker.on_sample_at(
                            StylusSample {
                                source: PointerSource::Mouse,
                                phase: ContactPhase::Up,
                                pressure: None,
                                tilt: None,
                            },
                            0,
                            now_ms,
                        );
                    }
                    _ => {}
                }
                WinDispatchAction::ForwardNonPalm
            }
        }
    }
}

#[cfg(target_os = "windows")]
type Hwnd = *mut c_void;
#[cfg(target_os = "windows")]
type Handle = *mut c_void;
#[cfg(target_os = "windows")]
type SubclassProc = unsafe extern "system" fn(
    hwnd: Hwnd,
    msg: u32,
    wparam: usize,
    lparam: isize,
    uid_subclass: usize,
    dw_ref_data: usize,
) -> isize;

#[cfg(target_os = "windows")]
const SUBCLASS_ID: usize = 0x5645_4449; // "VEDI"

#[cfg(target_os = "windows")]
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinPoint {
    x: i32,
    y: i32,
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[derive(Clone, Copy)]
struct PointerInfo {
    pointer_type: u32,
    pointer_id: u32,
    frame_id: u32,
    pointer_flags: u32,
    source_device: Handle,
    hwnd_target: Hwnd,
    pt_pixel_location: WinPoint,
    pt_himetric_location: WinPoint,
    pt_pixel_location_raw: WinPoint,
    pt_himetric_location_raw: WinPoint,
    dw_time: u32,
    history_count: u32,
    input_data: i32,
    dw_key_states: u32,
    performance_count: u64,
    button_change_type: i32,
}

#[cfg(target_os = "windows")]
impl Default for PointerInfo {
    fn default() -> Self {
        Self {
            pointer_type: 0,
            pointer_id: 0,
            frame_id: 0,
            pointer_flags: 0,
            source_device: std::ptr::null_mut(),
            hwnd_target: std::ptr::null_mut(),
            pt_pixel_location: WinPoint::default(),
            pt_himetric_location: WinPoint::default(),
            pt_pixel_location_raw: WinPoint::default(),
            pt_himetric_location_raw: WinPoint::default(),
            dw_time: 0,
            history_count: 0,
            input_data: 0,
            dw_key_states: 0,
            performance_count: 0,
            button_change_type: 0,
        }
    }
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PointerPenInfo {
    pointer_info: PointerInfo,
    pen_flags: u32,
    pen_mask: u32,
    pressure: u32,
    rotation: u32,
    tilt_x: i32,
    tilt_y: i32,
}

#[cfg(all(target_os = "windows", target_pointer_width = "64"))]
const _: () = {
    assert!(std::mem::size_of::<PointerInfo>() == 96);
    assert!(std::mem::size_of::<PointerPenInfo>() == 120);
};

#[cfg(target_os = "windows")]
#[link(name = "user32")]
unsafe extern "system" {
    fn GetPointerType(pointer_id: u32, pointer_type: *mut u32) -> i32;
    fn GetPointerPenInfo(pointer_id: u32, pen_info: *mut PointerPenInfo) -> i32;
    fn GetMessageExtraInfo() -> isize;
}

#[cfg(target_os = "windows")]
#[link(name = "comctl32")]
unsafe extern "system" {
    fn SetWindowSubclass(
        hwnd: Hwnd,
        pfn_subclass: SubclassProc,
        uid_subclass: usize,
        dw_ref_data: usize,
    ) -> i32;
    fn RemoveWindowSubclass(hwnd: Hwnd, pfn_subclass: SubclassProc, uid_subclass: usize) -> i32;
    fn DefSubclassProc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
}

#[cfg(target_os = "windows")]
pub(crate) fn install_window_subclass(hwnd_raw: isize) -> bool {
    let hwnd = hwnd_raw as Hwnd;
    if hwnd.is_null() {
        return false;
    }
    let ok = unsafe { SetWindowSubclass(hwnd, pointer_subclass_proc, SUBCLASS_ID, 0) };
    if ok != 0 {
        super::set_backend(NativeBackend::WindowsInk);
        true
    } else {
        false
    }
}

#[cfg(target_os = "windows")]
fn query_pointer_type(pointer_id: u32) -> Option<u32> {
    let mut pointer_type: u32 = 0;
    if unsafe { GetPointerType(pointer_id, &mut pointer_type) } != 0 {
        Some(pointer_type)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn query_pen_data(pointer_id: u32) -> Option<WinPenData> {
    let mut pen_info = PointerPenInfo::default();
    if unsafe { GetPointerPenInfo(pointer_id, &mut pen_info) } != 0 {
        Some(WinPenData {
            pointer_flags: pen_info.pointer_info.pointer_flags,
            pen_flags: pen_info.pen_flags,
            pen_mask: pen_info.pen_mask,
            pressure: pen_info.pressure,
            tilt_x: pen_info.tilt_x,
            tilt_y: pen_info.tilt_y,
        })
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn pointer_subclass_proc(
    hwnd: Hwnd,
    msg: u32,
    wparam: usize,
    lparam: isize,
    _uid_subclass: usize,
    _dw_ref_data: usize,
) -> isize {
    let action = match msg {
        WM_POINTERENTER => {
            let pointer_id = pointer_id_from_wparam(wparam);
            let msg_flags = pointer_msg_flags_from_wparam(wparam);
            let raw_type = query_pointer_type(pointer_id);
            let pen_data = if raw_type == Some(PT_PEN) {
                query_pen_data(pointer_id)
            } else {
                None
            };
            super::with_windows_router(|router, tracker, now| {
                router.handle_pointer_enter(tracker, pointer_id, msg_flags, raw_type, pen_data, now)
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_POINTERDOWN | WM_POINTERUPDATE => {
            let pointer_id = pointer_id_from_wparam(wparam);
            let msg_flags = pointer_msg_flags_from_wparam(wparam);
            let raw_type = query_pointer_type(pointer_id);
            let pen_data = if raw_type == Some(PT_PEN) {
                query_pen_data(pointer_id)
            } else {
                None
            };
            super::with_windows_router(|router, tracker, now| {
                router.handle_pointer_down_or_update(
                    tracker, msg, pointer_id, msg_flags, raw_type, pen_data, now,
                )
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_POINTERUP => {
            let pointer_id = pointer_id_from_wparam(wparam);
            let raw_type = query_pointer_type(pointer_id);
            let maybe_pen = raw_type == Some(PT_PEN)
                || (raw_type.is_none()
                    && super::with_windows_router(|router, _, _| {
                        router.cached_kind(pointer_id) == Some(WinPointerKind::Pen)
                    })
                    .unwrap_or(false));
            let pen_data = if maybe_pen {
                query_pen_data(pointer_id)
            } else {
                None
            };
            super::with_windows_router(|router, tracker, now| {
                router.handle_pointer_up(tracker, pointer_id, raw_type, pen_data, now)
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_POINTERLEAVE => {
            let pointer_id = pointer_id_from_wparam(wparam);
            let raw_type = query_pointer_type(pointer_id);
            super::with_windows_router(|router, tracker, _| {
                router.handle_pointer_leave(tracker, pointer_id, raw_type)
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_POINTERCAPTURECHANGED => {
            let pointer_id = pointer_id_from_wparam(wparam);
            let raw_type = query_pointer_type(pointer_id);
            super::with_windows_router(|router, tracker, now| {
                router.handle_pointer_capture_changed(tracker, pointer_id, raw_type, now)
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_CAPTURECHANGED => {
            if (lparam as usize) != (hwnd as usize) {
                super::clear_contact();
            }
            WinDispatchAction::Forward
        }
        WM_KILLFOCUS | WM_CANCELMODE => {
            super::clear_contact();
            WinDispatchAction::Forward
        }
        WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_LBUTTONDBLCLK | WM_RBUTTONDOWN
        | WM_RBUTTONUP | WM_RBUTTONDBLCLK | WM_MBUTTONDOWN | WM_MBUTTONUP | WM_MBUTTONDBLCLK => {
            let extra = unsafe { GetMessageExtraInfo() } as usize;
            super::with_windows_router(|router, tracker, now| {
                router.handle_mouse_message(tracker, msg, wparam, extra, now)
            })
            .unwrap_or(WinDispatchAction::Forward)
        }
        WM_NCDESTROY => {
            super::clear_contact();
            super::clear_windows_router();
            super::unregister_window(hwnd as usize);
            unsafe {
                let _ = RemoveWindowSubclass(hwnd, pointer_subclass_proc, SUBCLASS_ID);
            }
            WinDispatchAction::Forward
        }
        _ => WinDispatchAction::Forward,
    };

    match action {
        WinDispatchAction::Swallow => 0,
        WinDispatchAction::Forward => unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
        WinDispatchAction::ForwardNonPalm => {
            let _guard = super::enter_non_palm_dispatch();
            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pen_packet(in_contact: bool, pen_flags: u32, pressure: u32) -> WinPenData {
        WinPenData {
            pointer_flags: if in_contact {
                POINTER_FLAG_INCONTACT
            } else {
                0
            },
            pen_flags,
            pen_mask: PEN_MASK_PRESSURE | PEN_MASK_TILT_X | PEN_MASK_TILT_Y,
            pressure,
            tilt_x: 12,
            tilt_y: -8,
        }
    }

    #[test]
    fn barrel_button_is_not_misclassified_as_eraser_while_inverted_and_eraser_are() {
        assert_eq!(pen_source_from_flags(0), PointerSource::StylusPen);
        assert_eq!(
            pen_source_from_flags(PEN_FLAG_BARREL),
            PointerSource::StylusPen
        );
        assert_eq!(
            pen_source_from_flags(PEN_FLAG_INVERTED),
            PointerSource::StylusEraser
        );
        assert_eq!(
            pen_source_from_flags(PEN_FLAG_ERASER),
            PointerSource::StylusEraser
        );
        assert_eq!(
            pen_source_from_flags(PEN_FLAG_BARREL | PEN_FLAG_INVERTED),
            PointerSource::StylusEraser
        );

        let mut router = WindowsPointerRouter::default();
        let mut tracker = ContactTracker::default();

        // Barrel button held during pen down stays normal pen with full pressure.
        let action = router.handle_pointer_down_or_update(
            &mut tracker,
            WM_POINTERDOWN,
            7,
            POINTER_MESSAGE_FLAG_INCONTACT,
            Some(PT_PEN),
            Some(pen_packet(true, PEN_FLAG_BARREL, 512)),
            100.0,
        );
        assert_eq!(action, WinDispatchAction::Forward);
        assert!(!tracker.is_eraser());
        assert_eq!(tracker.pressure(), Some(0.5));

        // Lift pen, then hover inverted tail before contact -> is_eraser() == true.
        assert_eq!(
            router.handle_pointer_up(&mut tracker, 7, Some(PT_PEN), None, 120.0),
            WinDispatchAction::Forward
        );
        assert!(!tracker.is_eraser());
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERUPDATE,
                7,
                0,
                Some(PT_PEN),
                Some(pen_packet(false, PEN_FLAG_INVERTED, 0)),
                130.0,
            ),
            WinDispatchAction::Forward
        );
        assert!(tracker.is_eraser());
        assert_eq!(tracker.pressure(), None);
    }

    #[test]
    fn rejected_touch_is_swallowed_before_promotion_and_never_interrupts_pen() {
        let mut router = WindowsPointerRouter::default();
        let mut tracker = ContactTracker::default();

        // Pen #1 hovers.
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERUPDATE,
                1,
                0,
                Some(PT_PEN),
                Some(pen_packet(false, 0, 0)),
                100.0,
            ),
            WinDispatchAction::Forward
        );

        // Palm touch #50 lands during hover -> swallowed so Windows does not promote it.
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERDOWN,
                50,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCH),
                None,
                110.0,
            ),
            WinDispatchAction::Swallow
        );
        assert!(tracker.is_touch_rejected(50));
        assert!(tracker.is_last_touch_palm_rejected());

        // Subsequent stylus hover does NOT drop global palm rejection while touch #50 rests.
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERUPDATE,
                1,
                0,
                Some(PT_PEN),
                Some(pen_packet(false, 0, 0)),
                112.0,
            ),
            WinDispatchAction::Forward
        );
        assert!(tracker.is_last_touch_palm_rejected());

        // Promoted touch mouse message is swallowed; promoted pen mouse message forwards non-palm!
        assert_eq!(
            router.handle_mouse_message(
                &mut tracker,
                WM_LBUTTONDOWN,
                MK_LBUTTON,
                MI_WP_SIGNATURE | MI_WP_TOUCH_BIT | 0x05,
                113.0,
            ),
            WinDispatchAction::Swallow
        );
        assert_eq!(
            router.handle_mouse_message(
                &mut tracker,
                WM_MOUSEMOVE,
                0,
                MI_WP_SIGNATURE | 0x01,
                114.0,
            ),
            WinDispatchAction::ForwardNonPalm
        );

        // Valid pen #1 presses down -> forwarded, pressure live, not blocked!
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERDOWN,
                1,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_PEN),
                Some(pen_packet(true, 0, 768)),
                120.0,
            ),
            WinDispatchAction::Forward
        );
        assert_eq!(tracker.pressure(), Some(0.75));
        assert!(!tracker.is_last_touch_palm_rejected());

        // Palm touch #50 moves, lifts, and leaves (even if GetPointerType fails on LEAVE!).
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERUPDATE,
                50,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCH),
                None,
                125.0,
            ),
            WinDispatchAction::Swallow
        );
        assert_eq!(
            router.handle_pointer_up(&mut tracker, 50, Some(PT_TOUCH), None, 130.0),
            WinDispatchAction::Swallow
        );
        assert_eq!(
            router.handle_pointer_leave(&mut tracker, 50, None),
            WinDispatchAction::Forward
        );
        // Active pen #1 survived all palm touch traffic intact!
        assert_eq!(tracker.pressure(), Some(0.75));
    }

    #[test]
    fn mouse_touchpad_and_unknown_pointer_events_never_clear_active_pen_and_mouse_fallback_works() {
        let mut router = WindowsPointerRouter::default();
        let mut tracker = ContactTracker::default();

        // Active pen #10.
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERDOWN,
                10,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_PEN),
                Some(pen_packet(true, 0, 640)),
                200.0,
            ),
            WinDispatchAction::Forward
        );
        let expected_p = normalize_axis(640.0, 0.0, 1024.0);
        assert_eq!(tracker.pressure(), expected_p);

        // Unrelated PT_MOUSE UP/LEAVE, PT_TOUCHPAD UPDATE/UP/LEAVE, unknown UP/LEAVE,
        // and synthetic WM_MOUSEMOVE must NEVER wipe active pen #10.
        assert_eq!(
            router.handle_pointer_up(&mut tracker, 1, Some(PT_MOUSE), None, 205.0),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_pointer_leave(&mut tracker, 1, Some(PT_MOUSE)),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERUPDATE,
                2,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCHPAD),
                None,
                206.0,
            ),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_pointer_up(&mut tracker, 99, None, None, 207.0),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_pointer_leave(&mut tracker, 99, None),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_mouse_message(&mut tracker, WM_MOUSEMOVE, MK_LBUTTON, 0, 208.0),
            WinDispatchAction::ForwardNonPalm
        );
        assert_eq!(tracker.pressure(), expected_p);

        // Owning pen #10 lifts cleanly (even if GetPointerType fails and uses cache!).
        assert_eq!(
            router.handle_pointer_up(&mut tracker, 10, None, None, 220.0),
            WinDispatchAction::Forward
        );
        assert_eq!(tracker.pressure(), None);

        // Physical mouse click works cleanly in mouse fallback mode.
        assert_eq!(
            router.handle_mouse_message(&mut tracker, WM_LBUTTONDOWN, MK_LBUTTON, 0, 250.0),
            WinDispatchAction::ForwardNonPalm
        );
        assert_eq!(tracker.pressure(), None);
        assert!(!tracker.is_eraser());
    }

    #[test]
    fn disabling_palm_rejection_forwards_touch_and_promoted_touch() {
        let mut router = WindowsPointerRouter::default();
        let mut tracker = ContactTracker::default();
        tracker.set_palm_rejection_enabled(false);

        // Pen hovers.
        router.handle_pointer_down_or_update(
            &mut tracker,
            WM_POINTERUPDATE,
            1,
            0,
            Some(PT_PEN),
            Some(pen_packet(false, 0, 0)),
            100.0,
        );

        // Touch during hover MUST forward when palm rejection is disabled.
        assert_eq!(
            router.handle_pointer_down_or_update(
                &mut tracker,
                WM_POINTERDOWN,
                50,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCH),
                None,
                110.0,
            ),
            WinDispatchAction::Forward
        );
        assert_eq!(
            router.handle_mouse_message(
                &mut tracker,
                WM_LBUTTONDOWN,
                MK_LBUTTON,
                MI_WP_SIGNATURE | MI_WP_TOUCH_BIT | 0x05,
                111.0,
            ),
            WinDispatchAction::Forward
        );
        assert!(!tracker.is_touch_rejected(50));
        assert!(!tracker.is_last_touch_palm_rejected());
    }

    #[test]
    fn pointer_enter_and_sign_extended_extra_info_handle_touch_and_pen_cleanly() {
        // Verify 64-bit sign-extended GetMessageExtraInfo() values match MI_WP_SIGNATURE.
        let sign_ext_touch = usize::try_from(0xFFFF_FFFF_FF51_5785u64).unwrap_or(0xFF51_5785);
        let sign_ext_pen = usize::try_from(0xFFFF_FFFF_FF51_5701u64).unwrap_or(0xFF51_5701);
        assert_eq!(
            classify_mouse_extra_info(sign_ext_touch),
            MouseMessageOrigin::PromotedTouch
        );
        assert_eq!(
            classify_mouse_extra_info(sign_ext_pen),
            MouseMessageOrigin::PromotedPen
        );
        assert_eq!(
            classify_mouse_extra_info(0),
            MouseMessageOrigin::PhysicalMouse
        );

        let mut router = WindowsPointerRouter::default();
        let mut tracker = ContactTracker::default();

        // Pen #1 hovers via WM_POINTERENTER.
        assert_eq!(
            router.handle_pointer_enter(
                &mut tracker,
                1,
                0,
                Some(PT_PEN),
                Some(pen_packet(false, PEN_FLAG_INVERTED, 0)),
                100.0,
            ),
            WinDispatchAction::Forward
        );
        assert!(tracker.is_eraser());

        // Palm touch #60 enters while pen hovers -> swallowed even on WM_POINTERENTER.
        assert_eq!(
            router.handle_pointer_enter(
                &mut tracker,
                60,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCH),
                None,
                110.0,
            ),
            WinDispatchAction::Swallow
        );

        // If palm rejection is disabled, WM_POINTERENTER for touch forwards cleanly.
        tracker.set_palm_rejection_enabled(false);
        assert_eq!(
            router.handle_pointer_enter(
                &mut tracker,
                61,
                POINTER_MESSAGE_FLAG_INCONTACT,
                Some(PT_TOUCH),
                None,
                115.0,
            ),
            WinDispatchAction::Forward
        );
    }
}
