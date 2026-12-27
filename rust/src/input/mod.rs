//! Native per-window stylus/tablet pressure and tilt capture.
//!
//! Supported native backends (normal user-level OS APIs only; no device grabs,
//! no system-wide event interception, and no root/admin privileges):
//!
//! - **Windows x64 (Windows Ink):** Per-window `SetWindowSubclass` observing
//!   `WM_POINTERDOWN` / `WM_POINTERUPDATE` / `WM_POINTERUP` / `WM_POINTERLEAVE`
//!   / `WM_POINTERCAPTURECHANGED` via `GetPointerType` and `GetPointerPenInfo`.
//! - **Linux X11 (XInput2):** Dedicated normal user-level `x11rb` connection
//!   selecting XInput2 pointer/device events on our GPUI window ID only,
//!   reading `Abs Pressure`, `Abs Tilt X`, and `Abs Tilt Y` valuators.
//! - **Linux Wayland (GPUI 0.3.0 limitation):** GPUI 0.3.0 (`gpui_platform_linux`)
//!   does not bind `wp_tablet_v2` / `zwp_tablet_manager_v2` and provides no
//!   public hook to inject synthetic pointer events back into `Window`.
//!   Binding `zwp_tablet_manager_v2` on GPUI's `wl_display` would cause
//!   compositors (Mutter, KWin, wlroots) to stop emulating `wl_pointer` events
//!   for the stylus, breaking GPUI clicks and drags completely; a separate
//!   `wl_display` cannot observe GPUI's `wl_surface`; reading `/dev/input/event*`
//!   would require root/input privileges and system-wide sniffing. Until
//!   upstream GPUI adds `wp_tablet_v2`, Wayland sessions cleanly fall back to
//!   `pressure() == None` (or run under X11/XWayland for live XInput2 pressure).

mod state;

#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
mod x11;

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use raw_window_handle::{HasWindowHandle, RawWindowHandle};

pub use state::{
    ContactPhase, ContactTracker, NativeBackend, PointerSource, StylusSample,
    ZERO_PRESSURE_EPSILON, normalize_axis, normalize_pressure, normalize_tilt_axis,
    normalize_tilt_deg,
};

struct GlobalInputState {
    tracker: ContactTracker,
    backend: NativeBackend,
    initialized_windows: HashSet<usize>,
}

impl Default for GlobalInputState {
    fn default() -> Self {
        Self {
            tracker: ContactTracker::default(),
            backend: NativeBackend::MouseFallback,
            initialized_windows: HashSet::new(),
        }
    }
}

fn global_state() -> &'static Mutex<GlobalInputState> {
    static STATE: OnceLock<Mutex<GlobalInputState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(GlobalInputState::default()))
}

/// Performs idempotent per-window native stylus initialization.
///
/// Safe to call repeatedly for the same `gpui::Window` (e.g. on window open or
/// view mount). Falls back gracefully on headless/test windows or Wayland.
pub fn init(window: &mut gpui::Window) {
    let Ok(window_handle) = HasWindowHandle::window_handle(&*window) else {
        return;
    };

    match window_handle.as_raw() {
        #[cfg(target_os = "windows")]
        RawWindowHandle::Win32(handle) => {
            let key = handle.hwnd.get() as usize;
            if register_window(key) && !windows::install_window_subclass(handle.hwnd.get()) {
                unregister_window(key);
            }
        }
        #[cfg(target_os = "linux")]
        RawWindowHandle::Xcb(handle) => {
            let win_id = handle.window.get();
            let key = win_id as usize;
            if register_window(key) && !x11::start_window_listener(win_id) {
                unregister_window(key);
            }
        }
        #[cfg(target_os = "linux")]
        RawWindowHandle::Xlib(handle) => {
            if let Ok(win_id) = u32::try_from(handle.window)
                && win_id != 0
            {
                let key = win_id as usize;
                if register_window(key) && !x11::start_window_listener(win_id) {
                    unregister_window(key);
                }
            }
        }
        #[cfg(target_os = "linux")]
        RawWindowHandle::Wayland(_) => {
            set_backend(NativeBackend::WaylandFallback);
        }
        _ => {}
    }
}

/// Returns the last active local stylus pen pressure in `(0.0, 1.0]` when a
/// real pressure-sensitive pen is currently in contact with the window.
///
/// Returns `None` for mouse input, stylus hover, lift-off zero-pressure tails,
/// lost capture/focus, or platforms without active native stylus capture.
pub fn pressure() -> Option<f32> {
    global_state()
        .lock()
        .ok()
        .and_then(|state| state.tracker.pressure())
}

/// Returns the last active stylus tilt `(tilt_x_deg, tilt_y_deg)` in degrees
/// (`[-90.0, 90.0]`) while a pen is in contact, if reported by the OS.
pub fn tilt() -> Option<(f32, f32)> {
    global_state()
        .lock()
        .ok()
        .and_then(|state| state.tracker.tilt())
}

/// Returns `true` when the active stylus contact is an inverted/barrel eraser.
pub fn is_eraser() -> bool {
    global_state()
        .lock()
        .ok()
        .is_some_and(|state| state.tracker.is_eraser())
}

/// Returns the currently active native input backend.
pub fn backend() -> NativeBackend {
    global_state()
        .lock()
        .ok()
        .map_or(NativeBackend::MouseFallback, |state| state.backend)
}

/// Clears any active stylus contact state (e.g. on explicit capture loss).
pub fn clear_contact() {
    if let Ok(mut state) = global_state().lock() {
        state.tracker.clear();
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn push_sample(sample: StylusSample) {
    if let Ok(mut state) = global_state().lock() {
        state.tracker.on_sample(sample);
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn set_backend(backend: NativeBackend) {
    if let Ok(mut state) = global_state().lock() {
        state.backend = backend;
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn register_window(key: usize) -> bool {
    global_state()
        .lock()
        .ok()
        .is_some_and(|mut state| state.initialized_windows.insert(key))
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn unregister_window(key: usize) {
    if let Ok(mut state) = global_state().lock() {
        state.initialized_windows.remove(&key);
    }
}
