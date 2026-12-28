//! Native per-window stylus/tablet pressure, tilt, and palm rejection capture.
//!
//! Supported native backends (normal user-level OS APIs only; no device grabs,
//! no system-wide event interception, and no root/admin privileges):
//!
//! - **Windows x64 (Windows Ink):** Per-window `SetWindowSubclass` observing
//!   `WM_POINTERENTER` / `WM_POINTERDOWN` / `WM_POINTERUPDATE` / `WM_POINTERUP`
//!   / `WM_POINTERLEAVE` / `WM_POINTERCAPTURECHANGED` and promoted `WM_MOUSE*`
//!   traffic via `GetPointerType`, `GetPointerPenInfo`, and `GetMessageExtraInfo`.
//!   Rejected palm touches are swallowed per `pointer_id` before promotion while
//!   valid pen and physical mouse traffic are forwarded cleanly.
//! - **Linux X11 (XInput2):** Dedicated normal user-level `x11rb` connection
//!   selecting XInput2 pointer/enter/leave/device events on our GPUI window ID
//!   only, reading `Abs Pressure`, `Abs Tilt X`, and `Abs Tilt Y` valuators and
//!   observing pointer-emulated direct touch events without exclusive touch grabs.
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

mod palm;
mod state;
mod windows;

#[cfg(target_os = "linux")]
mod x11;

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};

pub use palm::{
    PEN_ACTIVE_COOLDOWN_MS, PEN_HOVER_WINDOW_MS, PalmRejectionEngine, STALE_HOVER_EXPIRY_MS,
};
pub use state::{
    ContactPhase, ContactTracker, INK_MIN_DOT_WIDTH, INK_MIN_WIDTH, NativeBackend, PointerSource,
    PressureCurve, PressureStrength, STYLUS_MIN_POSITIVE_PRESSURE, SpacebarBehavior, StylusSample,
    VelocityPressureSimulator, X11_RELEASE_GRACE_MS, ZERO_PRESSURE_EPSILON, calculate_stroke_width,
    normalize_axis, normalize_pressure, normalize_tilt_axis, normalize_tilt_deg,
};

struct GlobalInputState {
    tracker: ContactTracker,
    #[cfg(target_os = "windows")]
    win_router: windows::WindowsPointerRouter,
    non_palm_dispatch_depth: usize,
    backend: NativeBackend,
    initialized_windows: HashSet<usize>,
    epoch: Instant,
}

impl Default for GlobalInputState {
    fn default() -> Self {
        Self {
            tracker: ContactTracker::default(),
            #[cfg(target_os = "windows")]
            win_router: windows::WindowsPointerRouter::default(),
            non_palm_dispatch_depth: 0,
            backend: NativeBackend::MouseFallback,
            initialized_windows: HashSet::new(),
            epoch: Instant::now(),
        }
    }
}

impl GlobalInputState {
    #[inline]
    fn now_ms(&self) -> f64 {
        self.epoch.elapsed().as_secs_f64() * 1000.0
    }
}

fn global_state() -> &'static Mutex<GlobalInputState> {
    static STATE: OnceLock<Mutex<GlobalInputState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(GlobalInputState::default()))
}

/// Returns a monotonic timestamp in milliseconds since input initialization.
pub fn monotonic_ms() -> f64 {
    global_state()
        .lock()
        .ok()
        .map_or(0.0, |state| state.now_ms())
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
    global_state().lock().ok().and_then(|state| {
        let now = state.now_ms();
        state.tracker.pressure_at(now)
    })
}

/// Returns the last active stylus tilt `(tilt_x_deg, tilt_y_deg)` in degrees
/// (`[-90.0, 90.0]`) while a pen is in contact, if reported by the OS.
pub fn tilt() -> Option<(f32, f32)> {
    global_state().lock().ok().and_then(|state| {
        let now = state.now_ms();
        state.tracker.tilt_at(now)
    })
}

/// Returns `true` when the active stylus contact or hovering inverted stylus is
/// an eraser.
pub fn is_eraser() -> bool {
    global_state().lock().ok().is_some_and(|state| {
        let now = state.now_ms();
        state.tracker.is_eraser_at(now)
    })
}

/// Returns `true` when the viewport palm guard should ignore the current event.
///
/// Returns `false` when palm rejection is disabled or while dispatching a
/// Windows promoted-pen / physical-mouse message.
pub fn is_palm_rejected() -> bool {
    global_state().lock().ok().is_some_and(|state| {
        let now = state.now_ms();
        state.non_palm_dispatch_depth == 0 && state.tracker.is_last_touch_palm_rejected_at(now)
    })
}

/// Enables or disables native palm rejection classification and OS-level
/// rejected-touch promotion suppression.
pub fn set_palm_rejection_enabled(enabled: bool) {
    if let Ok(mut state) = global_state().lock() {
        state.tracker.set_palm_rejection_enabled(enabled);
    }
}

/// Returns whether native palm rejection is currently enabled.
pub fn is_palm_rejection_enabled() -> bool {
    global_state()
        .lock()
        .ok()
        .is_none_or(|state| state.tracker.palm_rejection_enabled())
}

/// Returns `true` while a stylus is actively pressed or hovering over the window.
pub fn has_active_pen() -> bool {
    global_state()
        .lock()
        .ok()
        .is_some_and(|state| state.tracker.has_active_pen())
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

#[cfg(target_os = "linux")]
pub(crate) fn with_tracker_mut<R>(f: impl FnOnce(&mut ContactTracker, f64) -> R) -> Option<R> {
    let mut state = global_state().lock().ok()?;
    let now = state.now_ms();
    Some(f(&mut state.tracker, now))
}

#[cfg(target_os = "linux")]
pub(crate) fn set_release_grace_ms(grace_ms: f64) {
    if let Ok(mut state) = global_state().lock() {
        state.tracker.set_release_grace_ms(grace_ms);
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn with_windows_router<R>(
    f: impl FnOnce(&mut windows::WindowsPointerRouter, &mut ContactTracker, f64) -> R,
) -> Option<R> {
    let mut state = global_state().lock().ok()?;
    let now = state.now_ms();
    let GlobalInputState {
        tracker,
        win_router,
        ..
    } = &mut *state;
    Some(f(win_router, tracker, now))
}

#[cfg(target_os = "windows")]
pub(crate) fn clear_windows_router() {
    if let Ok(mut state) = global_state().lock() {
        state.win_router.clear();
    }
}

#[cfg(target_os = "windows")]
pub(crate) struct NonPalmDispatchGuard;

#[cfg(target_os = "windows")]
impl Drop for NonPalmDispatchGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = global_state().lock() {
            state.non_palm_dispatch_depth = state.non_palm_dispatch_depth.saturating_sub(1);
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn enter_non_palm_dispatch() -> NonPalmDispatchGuard {
    if let Ok(mut state) = global_state().lock() {
        state.non_palm_dispatch_depth = state.non_palm_dispatch_depth.saturating_add(1);
    }
    NonPalmDispatchGuard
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
