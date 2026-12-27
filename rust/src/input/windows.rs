//! Per-window Windows Ink (`WM_POINTER*`) stylus pressure and tilt observer.
//!
//! Installs a composable Win32 window subclass (`SetWindowSubclass` from
//! `comctl32.dll`) on our own GPUI window `HWND` and observes `WM_POINTERDOWN`,
//! `WM_POINTERUPDATE`, `WM_POINTERUP`, `WM_POINTERLEAVE`,
//! `WM_POINTERCAPTURECHANGED`, focus/capture loss, and non-pen mouse traffic.
//! Every message is forwarded unchanged to `DefSubclassProc` so GPUI receives
//! normal promoted mouse events without grabs, hooks, or elevated privileges.

use std::ffi::c_void;

use super::state::{ContactPhase, NativeBackend, PointerSource, StylusSample, normalize_axis};

type Hwnd = *mut c_void;
type Handle = *mut c_void;
type SubclassProc = unsafe extern "system" fn(
    hwnd: Hwnd,
    msg: u32,
    wparam: usize,
    lparam: isize,
    uid_subclass: usize,
    dw_ref_data: usize,
) -> isize;

const SUBCLASS_ID: usize = 0x5645_4449; // "VEDI"

const WM_KILLFOCUS: u32 = 0x0008;
const WM_CANCELMODE: u32 = 0x001F;
const WM_NCDESTROY: u32 = 0x0082;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_CAPTURECHANGED: u32 = 0x0215;
const WM_POINTERUPDATE: u32 = 0x0245;
const WM_POINTERDOWN: u32 = 0x0246;
const WM_POINTERUP: u32 = 0x0247;
const WM_POINTERLEAVE: u32 = 0x024A;
const WM_POINTERCAPTURECHANGED: u32 = 0x024C;

const PT_PEN: u32 = 3;

const POINTER_FLAG_INCONTACT: u32 = 0x0000_0004;
const POINTER_FLAG_CANCELED: u32 = 0x0000_8000;

const PEN_FLAG_BARREL: u32 = 0x0000_0001;
const PEN_FLAG_INVERTED: u32 = 0x0000_0002;
const PEN_FLAG_ERASER: u32 = 0x0000_0004;

const PEN_MASK_PRESSURE: u32 = 0x0000_0001;
const PEN_MASK_TILT_X: u32 = 0x0000_0004;
const PEN_MASK_TILT_Y: u32 = 0x0000_0008;

/// Windows marks synthesized pen/touch mouse messages with `0xFF515700` in the
/// upper 24 bits of `GetMessageExtraInfo()`.
const MI_WP_SIGNATURE_MASK: usize = 0xFFFF_FF00;
const MI_WP_SIGNATURE: usize = 0xFF51_5700;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinPoint {
    x: i32,
    y: i32,
}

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

#[cfg(target_pointer_width = "64")]
const _: () = {
    assert!(std::mem::size_of::<PointerInfo>() == 96);
    assert!(std::mem::size_of::<PointerPenInfo>() == 120);
};

#[link(name = "user32")]
unsafe extern "system" {
    fn GetPointerType(pointer_id: u32, pointer_type: *mut u32) -> i32;
    fn GetPointerPenInfo(pointer_id: u32, pen_info: *mut PointerPenInfo) -> i32;
    fn GetMessageExtraInfo() -> isize;
}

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

unsafe extern "system" fn pointer_subclass_proc(
    hwnd: Hwnd,
    msg: u32,
    wparam: usize,
    lparam: isize,
    _uid_subclass: usize,
    _dw_ref_data: usize,
) -> isize {
    match msg {
        WM_POINTERDOWN | WM_POINTERUPDATE => {
            handle_pointer_contact_msg(msg, wparam);
        }
        WM_POINTERUP => {
            super::push_sample(StylusSample {
                source: PointerSource::StylusPen,
                phase: ContactPhase::Up,
                pressure: None,
                tilt: None,
            });
        }
        WM_POINTERLEAVE
        | WM_POINTERCAPTURECHANGED
        | WM_KILLFOCUS
        | WM_CAPTURECHANGED
        | WM_CANCELMODE => {
            super::clear_contact();
        }
        WM_MOUSEMOVE | WM_LBUTTONDOWN => {
            let extra = unsafe { GetMessageExtraInfo() } as usize;
            if (extra & MI_WP_SIGNATURE_MASK) != MI_WP_SIGNATURE {
                // Genuine mouse event: clear stylus state so fallback is `None`.
                super::clear_contact();
            }
        }
        WM_NCDESTROY => {
            super::clear_contact();
            super::unregister_window(hwnd as usize);
            unsafe {
                let _ = RemoveWindowSubclass(hwnd, pointer_subclass_proc, SUBCLASS_ID);
            }
        }
        _ => {}
    }

    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

fn handle_pointer_contact_msg(msg: u32, wparam: usize) {
    let pointer_id = (wparam & 0xFFFF) as u32;
    let mut pointer_type: u32 = 0;
    if unsafe { GetPointerType(pointer_id, &mut pointer_type) } == 0 {
        return;
    }

    if pointer_type != PT_PEN {
        super::clear_contact();
        return;
    }

    let mut pen_info = PointerPenInfo::default();
    if unsafe { GetPointerPenInfo(pointer_id, &mut pen_info) } == 0 {
        return;
    }

    let flags = pen_info.pointer_info.pointer_flags;
    if (flags & POINTER_FLAG_CANCELED) != 0 {
        super::clear_contact();
        return;
    }

    let is_eraser =
        (pen_info.pen_flags & (PEN_FLAG_ERASER | PEN_FLAG_INVERTED | PEN_FLAG_BARREL)) != 0;
    let source = if is_eraser {
        PointerSource::StylusEraser
    } else {
        PointerSource::StylusPen
    };

    let in_contact = (flags & POINTER_FLAG_INCONTACT) != 0;
    let phase = if !in_contact {
        ContactPhase::Hover
    } else if msg == WM_POINTERDOWN {
        ContactPhase::Down
    } else {
        ContactPhase::Move
    };

    let pressure = if (pen_info.pen_mask & PEN_MASK_PRESSURE) != 0 {
        normalize_axis(f64::from(pen_info.pressure), 0.0, 1024.0)
    } else {
        None
    };

    let tilt = if (pen_info.pen_mask & (PEN_MASK_TILT_X | PEN_MASK_TILT_Y)) != 0 {
        let tx = if (pen_info.pen_mask & PEN_MASK_TILT_X) != 0 {
            pen_info.tilt_x as f32
        } else {
            0.0
        };
        let ty = if (pen_info.pen_mask & PEN_MASK_TILT_Y) != 0 {
            pen_info.tilt_y as f32
        } else {
            0.0
        };
        Some((tx, ty))
    } else {
        None
    };

    super::push_sample(StylusSample {
        source,
        phase,
        pressure,
        tilt,
    });
}
