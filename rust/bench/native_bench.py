#!/usr/bin/env python3
"""
Headless Linux native comparative benchmark for VEditor (main Electron vs Rust release).

Measures both native applications under identical isolated virtual X11 displays (Xvfb),
identical PDF bytes, and fresh isolated user profiles:
  - Window map time and open-to-first-readable-page time (pixel-verified from X11 framebuffer)
  - Heavy continuous scroll responsiveness (48 wheel ticks @ 60 Hz via XTest, measured via XDamage)
  - Heavy continuous zoom responsiveness (3x [4 in + 4 out] = 24 Ctrl+wheel ticks @ 30 Hz)
  - Whole-process-tree PSS and RSS memory (/proc/<pid>/smaps_rollup across root + all descendants)

No modifications to app source code, no browser/Playwright shortcuts, no user profile access.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import platform
import select
import shutil
import signal
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


# ---------------------------------------------------------------------------
# X11 / XTest / XDamage bindings via ctypes
# ---------------------------------------------------------------------------

class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int),
        ("data", ctypes.c_void_p),
        ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int),
        ("bitmap_bit_order", ctypes.c_int),
        ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("bytes_per_line", ctypes.c_int),
        ("bits_per_pixel", ctypes.c_int),
        ("red_mask", ctypes.c_ulong),
        ("green_mask", ctypes.c_ulong),
        ("blue_mask", ctypes.c_ulong),
    ]


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("border_width", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong),
        ("c_class", ctypes.c_int),
        ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int),
        ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int),
        ("map_state", ctypes.c_int),
        ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int),
        ("screen", ctypes.c_void_p),
    ]


class X11Client:
    IS_VIEWABLE = 2
    ZPIXMAP = 2
    ALL_PLANES = 0xFFFFFFFF
    XK_CONTROL_L = 0xFFE3

    def __init__(self, display: str | None = None) -> None:
        self.x11 = ctypes.CDLL("libX11.so.6")
        self.xtst = ctypes.CDLL("libXtst.so.6")
        self.xdamage = ctypes.CDLL("libXdamage.so.1")

        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
        self.x11.XDefaultRootWindow.restype = ctypes.c_ulong
        self.x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        self.x11.XQueryTree.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),
            ctypes.POINTER(ctypes.c_uint),
        ]
        self.x11.XFree.argtypes = [ctypes.c_void_p]
        self.x11.XFetchName.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_char_p),
        ]
        self.x11.XInternAtom.restype = ctypes.c_ulong
        self.x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        self.x11.XGetWindowProperty.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_ulong,
            ctypes.c_long,
            ctypes.c_long,
            ctypes.c_int,
            ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        self.x11.XGetWindowAttributes.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.POINTER(XWindowAttributes),
        ]
        self.x11.XResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_uint, ctypes.c_uint]
        self.x11.XMoveWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int]
        self.x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        self.x11.XGetImage.restype = ctypes.POINTER(XImage)
        self.x11.XGetImage.argtypes = [
            ctypes.c_void_p,
            ctypes.c_ulong,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint,
            ctypes.c_uint,
            ctypes.c_ulong,
            ctypes.c_int,
        ]
        self.x11.XDestroyImage.argtypes = [ctypes.POINTER(XImage)]
        self.x11.XConnectionNumber.argtypes = [ctypes.c_void_p]
        self.x11.XPending.argtypes = [ctypes.c_void_p]
        self.x11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.x11.XFlush.argtypes = [ctypes.c_void_p]
        self.x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XKeysymToKeycode.restype = ctypes.c_uint

        self.xdamage.XDamageQueryExtension.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        self.xdamage.XDamageCreate.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]
        self.xdamage.XDamageCreate.restype = ctypes.c_ulong
        self.xdamage.XDamageDestroy.argtypes = [ctypes.c_void_p, ctypes.c_ulong]

        self.xtst.XTestFakeMotionEvent.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_ulong,
        ]
        self.xtst.XTestFakeButtonEvent.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.c_int,
            ctypes.c_ulong,
        ]
        self.xtst.XTestFakeKeyEvent.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.c_int,
            ctypes.c_ulong,
        ]

        dpy_bytes = display.encode("utf-8") if display else None
        self.dpy = self.x11.XOpenDisplay(dpy_bytes)
        if not self.dpy:
            raise RuntimeError(f"Failed to open X11 display: {display or os.environ.get('DISPLAY')}")
        self.root = self.x11.XDefaultRootWindow(self.dpy)
        self.fd = self.x11.XConnectionNumber(self.dpy)
        self.atom_net_wm_name = self.x11.XInternAtom(self.dpy, b"_NET_WM_NAME", 0)
        self.atom_utf8 = self.x11.XInternAtom(self.dpy, b"UTF8_STRING", 0)

        ev_base = ctypes.c_int()
        err_base = ctypes.c_int()
        if not self.xdamage.XDamageQueryExtension(self.dpy, ctypes.byref(ev_base), ctypes.byref(err_base)):
            raise RuntimeError("XDamage extension unavailable on X server")
        self.damage_ev_type = ev_base.value
        self._ev_buf = (ctypes.c_char * 192)()
        self.ctrl_kc = self.x11.XKeysymToKeycode(self.dpy, self.XK_CONTROL_L)

    def close(self) -> None:
        if self.dpy:
            self.x11.XCloseDisplay(self.dpy)
            self.dpy = None

    def _window_title(self, wid: int) -> str:
        actual_type = ctypes.c_ulong()
        actual_fmt = ctypes.c_int()
        nitems = ctypes.c_ulong()
        bytes_after = ctypes.c_ulong()
        prop = ctypes.c_void_p()
        rc = self.x11.XGetWindowProperty(
            self.dpy,
            wid,
            self.atom_net_wm_name,
            0,
            256,
            0,
            self.atom_utf8,
            ctypes.byref(actual_type),
            ctypes.byref(actual_fmt),
            ctypes.byref(nitems),
            ctypes.byref(bytes_after),
            ctypes.byref(prop),
        )
        if rc == 0 and prop.value and nitems.value > 0:
            try:
                raw = ctypes.string_at(prop.value, nitems.value)
                return raw.decode("utf-8", errors="replace")
            finally:
                self.x11.XFree(prop)
        name_ptr = ctypes.c_char_p()
        if self.x11.XFetchName(self.dpy, wid, ctypes.byref(name_ptr)) and name_ptr.value:
            return name_ptr.value.decode("utf-8", errors="replace")
        return ""

    def find_app_window(self, min_w: int = 400, min_h: int = 300) -> tuple[int, int, int] | None:
        root_ret = ctypes.c_ulong()
        parent_ret = ctypes.c_ulong()
        children = ctypes.POINTER(ctypes.c_ulong)()
        nchildren = ctypes.c_uint()
        if not self.x11.XQueryTree(
            self.dpy,
            self.root,
            ctypes.byref(root_ret),
            ctypes.byref(parent_ret),
            ctypes.byref(children),
            ctypes.byref(nchildren),
        ):
            return None
        try:
            attrs = XWindowAttributes()
            for i in range(nchildren.value):
                wid = int(children[i])
                if not self.x11.XGetWindowAttributes(self.dpy, wid, ctypes.byref(attrs)):
                    continue
                if attrs.map_state != self.IS_VIEWABLE:
                    continue
                if attrs.width < min_w or attrs.height < min_h:
                    continue
                title = self._window_title(wid).lower()
                if "veditor" in title:
                    return wid, int(attrs.width), int(attrs.height)
            return None
        finally:
            if children:
                self.x11.XFree(children)

    def configure_window(self, wid: int, w: int, h: int) -> None:
        self.x11.XResizeWindow(self.dpy, wid, w, h)
        self.x11.XMoveWindow(self.dpy, wid, 0, 0)
        self.x11.XRaiseWindow(self.dpy, wid)
        self.x11.XSetInputFocus(self.dpy, wid, 1, 0)  # RevertToParent, CurrentTime
        self.x11.XSync(self.dpy, 0)

    def get_window_size(self, wid: int) -> tuple[int, int]:
        attrs = XWindowAttributes()
        if not self.x11.XGetWindowAttributes(self.dpy, wid, ctypes.byref(attrs)):
            return 0, 0
        return int(attrs.width), int(attrs.height)

    def grab_rgb(self, wid: int, x: int, y: int, w: int, h: int) -> np.ndarray | None:
        img = self.x11.XGetImage(self.dpy, wid, x, y, w, h, self.ALL_PLANES, self.ZPIXMAP)
        if not img:
            return None
        try:
            bpl = img.contents.bytes_per_line
            data_ptr = img.contents.data
            if not data_ptr:
                return None
            buf = ctypes.string_at(data_ptr, bpl * h)
            arr = np.frombuffer(buf, dtype=np.uint8).reshape((h, bpl // 4, 4))[:, :w, :3]
            return arr[:, :, ::-1].copy()
        finally:
            self.x11.XDestroyImage(img)

    def create_damage(self, wid: int) -> int:
        dmg = int(self.xdamage.XDamageCreate(self.dpy, wid, 0))  # XDamageReportRawRectangles
        self.x11.XFlush(self.dpy)
        return dmg

    def destroy_damage(self, dmg: int) -> None:
        self.xdamage.XDamageDestroy(self.dpy, dmg)
        self.x11.XFlush(self.dpy)

    def drain_events(self) -> None:
        while self.x11.XPending(self.dpy):
            self.x11.XNextEvent(self.dpy, self._ev_buf)

    def collect_damage(self, duration_s: float, t_ref: float, stop_quiet_s: float | None = None) -> list[float]:
        times: list[float] = []
        now = time.monotonic()
        end = now + duration_s
        last_ev = now
        while True:
            now = time.monotonic()
            rem = end - now
            if rem <= 0:
                break
            if stop_quiet_s is not None and times and (now - last_ev) >= stop_quiet_s:
                break
            wait = rem if stop_quiet_s is None else min(rem, max(0.005, stop_quiet_s - (now - last_ev)))
            r, _, _ = select.select([self.fd], [], [], wait)
            if r:
                while self.x11.XPending(self.dpy):
                    self.x11.XNextEvent(self.dpy, self._ev_buf)
                    etype = ctypes.c_int.from_buffer(self._ev_buf).value
                    if etype == self.damage_ev_type:
                        ev_now = time.monotonic()
                        times.append((ev_now - t_ref) * 1000.0)
                        last_ev = ev_now
        return times

    def move_mouse(self, x: int, y: int) -> None:
        self.xtst.XTestFakeMotionEvent(self.dpy, -1, x, y, 0)
        self.x11.XFlush(self.dpy)

    def wheel_tick(self, button: int) -> None:
        self.xtst.XTestFakeButtonEvent(self.dpy, button, 1, 0)
        self.xtst.XTestFakeButtonEvent(self.dpy, button, 0, 0)
        self.x11.XFlush(self.dpy)

    def set_ctrl(self, down: bool) -> None:
        self.xtst.XTestFakeKeyEvent(self.dpy, self.ctrl_kc, 1 if down else 0, 0)
        self.x11.XFlush(self.dpy)


# ---------------------------------------------------------------------------
# Process-tree memory sampling (/proc/<pid>/smaps_rollup)
# ---------------------------------------------------------------------------

def get_process_tree_pids(root_pid: int) -> list[int]:
    children: dict[int, list[int]] = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/stat", "rb") as f:
                data = f.read()
            rparen = data.rfind(b")")
            if rparen == -1:
                continue
            rest = data[rparen + 2 :].split()
            ppid = int(rest[1])
            children.setdefault(ppid, []).append(pid)
        except OSError:
            continue
    pids: list[int] = []
    seen: set[int] = set()
    stack = [root_pid]
    while stack:
        p = stack.pop()
        if p in seen:
            continue
        seen.add(p)
        if os.path.exists(f"/proc/{p}"):
            pids.append(p)
            stack.extend(children.get(p, []))
    return pids


def sample_process_tree_mem(root_pid: int) -> dict[str, Any]:
    pids = get_process_tree_pids(root_pid)
    pss_kib = 0
    rss_kib = 0
    readable = 0
    for p in pids:
        try:
            with open(f"/proc/{p}/smaps_rollup", "r", encoding="utf-8") as f:
                got = False
                for line in f:
                    if line.startswith("Pss:"):
                        pss_kib += int(line.split()[1])
                        got = True
                    elif line.startswith("Rss:"):
                        rss_kib += int(line.split()[1])
                if got:
                    readable += 1
        except OSError:
            continue
    return {
        "pss_mib": round(pss_kib / 1024.0, 2),
        "rss_mib": round(rss_kib / 1024.0, 2),
        "proc_count": len(pids),
        "smaps_readable_procs": readable,
    }


def kill_process_tree(root_pid: int, proc: subprocess.Popen[Any]) -> None:
    pids = get_process_tree_pids(root_pid)
    for p in reversed(pids):
        try:
            os.kill(p, signal.SIGTERM)
        except OSError:
            pass
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        for p in reversed(get_process_tree_pids(root_pid)):
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            pass


class MemSampler:
    def __init__(self, root_pid: int, interval_s: float = 0.08) -> None:
        self.root_pid = root_pid
        self.interval_s = interval_s
        self._stop = threading.Event()
        self.samples: list[dict[str, Any]] = []
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.is_set():
            s = sample_process_tree_mem(self.root_pid)
            if s["proc_count"] > 0:
                self.samples.append(s)
            self._stop.wait(self.interval_s)

    def stop(self) -> dict[str, Any]:
        self._stop.set()
        self._thread.join(timeout=1.0)
        if not self.samples:
            s = sample_process_tree_mem(self.root_pid)
            self.samples.append(s)
        return {
            "peak_pss_mib": max(s["pss_mib"] for s in self.samples),
            "peak_rss_mib": max(s["rss_mib"] for s in self.samples),
            "max_proc_count": max(s["proc_count"] for s in self.samples),
            "samples": len(self.samples),
        }


# ---------------------------------------------------------------------------
# Helpers: signal coalescing, pixel detectors, stats
# ---------------------------------------------------------------------------

def coalesce_presents(raw_ms: list[float], eps_ms: float = 2.0) -> list[float]:
    if not raw_ms:
        return []
    out = [raw_ms[0]]
    for t in raw_ms[1:]:
        if t - out[-1] >= eps_ms:
            out.append(t)
    return out


def compute_motion_metrics(
    raw_dmg_ms: list[float],
    active_window_ms: float,
    input_times_ms: list[float],
) -> dict[str, Any]:
    presents = coalesce_presents(raw_dmg_ms, eps_ms=2.0)
    active_presents = [t for t in presents if 0.0 <= t <= active_window_ms + 50.0]
    active_gaps = [active_presents[i] - active_presents[i - 1] for i in range(1, len(active_presents))]

    # Per-input response latency: time from each input to the first distinct present at or after it
    latencies: list[float] = []
    idx = 0
    n = len(presents)
    for tin in input_times_ms:
        while idx < n and presents[idx] < tin:
            idx += 1
        if idx < n:
            latencies.append(presents[idx] - tin)

    def pct(vals: list[float], q: float) -> float | None:
        if not vals:
            return None
        return round(float(np.percentile(vals, q)), 2)

    return {
        "total_presents": len(presents),
        "active_presents": len(active_presents),
        "first_response_ms": round(presents[0], 2) if presents else None,
        "settle_last_present_ms": round(presents[-1], 2) if presents else None,
        "active_gap_median_ms": pct(active_gaps, 50),
        "active_gap_p95_ms": pct(active_gaps, 95),
        "active_gap_max_ms": round(max(active_gaps), 2) if active_gaps else None,
        "active_stalls_gt_50ms": sum(1 for g in active_gaps if g > 50.0),
        "input_to_present_median_ms": pct(latencies, 50),
        "input_to_present_p95_ms": pct(latencies, 95),
        "input_to_present_max_ms": round(max(latencies), 2) if latencies else None,
    }


def is_first_page_readable(app: str, doc: str, frame: np.ndarray) -> bool:
    if doc == "scan":
        # Both Electron and Rust display the full-page 1024x1024 vertical-stripe scan.
        # Require ALL four quadrants inside Page 1 (crossing Rust's 512px tile boundary
        # at y=640 and clear of Electron's floating toolbar and bottom toast) to show
        # the decoded grayscale stripe pattern so partial-tile frames cannot trigger early.
        quads = (
            frame[200:380, 600:820],   # top-left
            frame[200:380, 860:1080],  # top-right
            frame[655:740, 600:820],   # bottom-left
            frame[655:740, 860:1080],  # bottom-right
        )
        for q in quads:
            qf = q.astype(np.float32)
            hdiff = float(np.abs(qf[:, 1:, :] - qf[:, :-1, :]).mean())
            chroma = float(np.abs(qf[:, :, 0] - qf[:, :, 2]).mean())
            if hdiff <= 25.0 or chroma >= 10.0:
                return False
        return True

    # text.pdf
    if app == "rust":
        # Rust opens Fit-Page (87%): Page 1 white paper spans x=568..1100, y=128..817.
        # Check strictly inside the paper (20px+ inset from the 2px black page border)
        # for both white paper and the actual rendered "Page 1" glyphs (~349 dark px).
        paper = frame[250:600, 600:900]
        if float(paper.mean()) < 245.0:
            return False
        text_roi = frame[148:220, 590:720]
        dark_px = int((text_roi.mean(axis=2) < 180.0).sum())
        return dark_px >= 100
    else:
        # Electron opens Fit-Width (218%) with vertical centering so the single top line
        # "Page 1" sits above the viewport top edge; detect when the central loading
        # overlay has fully cleared (white page fills viewport) and the zoom pill is live.
        center = frame[220:620, 200:1150]
        white_frac = float((center.min(axis=2) >= 253).mean())
        if white_frac < 0.998:
            return False
        zoom_pill = frame[795:835, 1275:1355]
        zp_dark = int((zoom_pill.mean(axis=2) < 160.0).sum())
        return zp_dark >= 20


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Single isolated run (executed inside a fresh Xvfb + dbus-run-session)
# ---------------------------------------------------------------------------

def run_single_trial(
    app: str,
    doc: str,
    pdf_path: Path,
    rust_bin: Path,
    electron_bin: Path,
    main_electron_dir: Path,
    profile_dir: Path,
    verify_dir: Path | None,
) -> dict[str, Any]:
    width, height = 1366, 850
    cursor_x, cursor_y = 760, 460
    x11 = X11Client()
    log_path = profile_dir / f"{app}_{doc}.log"
    proc: subprocess.Popen[Any] | None = None
    dmg: int | None = None
    try:
        if app == "electron":
            cmd = [
                str(electron_bin),
                "--ozone-platform=x11",
                "--no-sandbox",
                f"--user-data-dir={profile_dir / 'userdata'}",
                str(main_electron_dir),
                str(pdf_path),
            ]
        elif app == "rust":
            cmd = [str(rust_bin), str(pdf_path)]
        else:
            raise ValueError(f"Unknown app: {app}")

        t_spawn = time.monotonic()
        with log_path.open("wb") as logf:
            proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT)

        # 1. Wait for mapped top-level window
        wid = None
        while time.monotonic() - t_spawn < 20.0:
            if proc.poll() is not None:
                raise RuntimeError(f"{app} exited early with code {proc.returncode}; see {log_path}")
            found = x11.find_app_window()
            if found is not None:
                wid, cur_w, cur_h = found
                break
            time.sleep(0.01)
        if wid is None:
            raise TimeoutError(f"{app} window did not map within 20s")
        window_mapped_ms = round((time.monotonic() - t_spawn) * 1000.0, 2)

        # Enforce identical 1366x850 geometry at (0, 0) immediately upon map
        x11.configure_window(wid, width, height)

        # 2. Poll X11 framebuffer until first readable page is visible
        first_readable_ms: float | None = None
        last_frame: np.ndarray | None = None
        open_deadline = t_spawn + 30.0
        while time.monotonic() < open_deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"{app} exited before first readable page (code {proc.returncode})")
            cur_w, cur_h = x11.get_window_size(wid)
            if cur_w != width or cur_h != height:
                x11.configure_window(wid, width, height)
                time.sleep(0.01)
                continue
            frame = x11.grab_rgb(wid, 0, 0, width, height)
            if frame is not None:
                last_frame = frame
                if is_first_page_readable(app, doc, frame):
                    first_readable_ms = round((time.monotonic() - t_spawn) * 1000.0, 2)
                    break
            time.sleep(0.01)

        if first_readable_ms is None:
            if verify_dir and last_frame is not None:
                verify_dir.mkdir(parents=True, exist_ok=True)
                Image.fromarray(last_frame).save(verify_dir / f"{app}_{doc}_open_TIMEOUT.png")
            raise TimeoutError(f"{app}/{doc} did not reach first readable page within 30s")

        if verify_dir and last_frame is not None:
            verify_dir.mkdir(parents=True, exist_ok=True)
            Image.fromarray(last_frame).save(verify_dir / f"{app}_{doc}_01_first_readable.png")

        # Settle briefly after open so post-open memory & initial state stabilize
        time.sleep(1.0)
        mem_after_open = sample_process_tree_mem(proc.pid)
        img_before_scroll = x11.grab_rgb(wid, 0, 0, width, height)

        # 3. Heavy continuous scroll: 48 wheel-down ticks @ 16.67ms (~60 Hz, 800ms active)
        dmg = x11.create_damage(wid)
        x11.move_mouse(cursor_x, cursor_y)
        time.sleep(0.05)
        x11.drain_events()

        scroll_mem = MemSampler(proc.pid)
        scroll_mem.start()
        scroll_ticks = 48
        scroll_cadence_s = 1.0 / 60.0
        scroll_inputs_ms: list[float] = []
        scroll_dmg: list[float] = []
        t_scroll = time.monotonic()
        for i in range(scroll_ticks):
            scroll_inputs_ms.append((time.monotonic() - t_scroll) * 1000.0)
            x11.wheel_tick(5)  # X11 wheel down
            target = t_scroll + (i + 1) * scroll_cadence_s
            rem = target - time.monotonic()
            if rem > 0:
                scroll_dmg.extend(x11.collect_damage(rem, t_scroll))
        # Settle window: up to 1.5s, stopping once 400ms quiet
        scroll_dmg.extend(x11.collect_damage(1.5, t_scroll, stop_quiet_s=0.4))
        scroll_mem_stats = scroll_mem.stop()
        scroll_metrics = compute_motion_metrics(scroll_dmg, scroll_ticks * scroll_cadence_s * 1000.0, scroll_inputs_ms)

        img_after_scroll = x11.grab_rgb(wid, 0, 0, width, height)
        if img_before_scroll is not None and img_after_scroll is not None:
            diff_full = np.abs(img_after_scroll.astype(np.int16) - img_before_scroll.astype(np.int16)).max(axis=2) > 8
            scroll_metrics["window_pixel_diff_frac"] = round(float(diff_full.mean()), 4)
        if verify_dir and img_after_scroll is not None:
            Image.fromarray(img_after_scroll).save(verify_dir / f"{app}_{doc}_02_after_scroll.png")

        # 4. Heavy continuous zoom: 3 cycles x (4 Ctrl+wheel-in + 4 Ctrl+wheel-out) = 24 ticks @ 30 Hz (800ms active)
        time.sleep(0.3)
        x11.drain_events()
        zoom_mem = MemSampler(proc.pid)
        zoom_mem.start()
        zoom_pattern = ([4] * 4 + [5] * 4) * 3  # 24 ticks, symmetric, avoids min/max clamps
        zoom_cadence_s = 1.0 / 30.0
        zoom_inputs_ms: list[float] = []
        zoom_dmg: list[float] = []
        t_zoom = time.monotonic()
        x11.set_ctrl(True)
        try:
            for i, btn in enumerate(zoom_pattern):
                zoom_inputs_ms.append((time.monotonic() - t_zoom) * 1000.0)
                x11.wheel_tick(btn)
                target = t_zoom + (i + 1) * zoom_cadence_s
                rem = target - time.monotonic()
                if rem > 0:
                    zoom_dmg.extend(x11.collect_damage(rem, t_zoom))
        finally:
            x11.set_ctrl(False)
        zoom_dmg.extend(x11.collect_damage(2.0, t_zoom, stop_quiet_s=0.4))
        zoom_mem_stats = zoom_mem.stop()
        zoom_metrics = compute_motion_metrics(zoom_dmg, len(zoom_pattern) * zoom_cadence_s * 1000.0, zoom_inputs_ms)

        img_after_zoom = x11.grab_rgb(wid, 0, 0, width, height)
        if verify_dir and img_after_zoom is not None:
            Image.fromarray(img_after_zoom).save(verify_dir / f"{app}_{doc}_03_after_zoom.png")

        # 5. Post-interaction idle memory (2s settle)
        time.sleep(2.0)
        mem_post_idle = sample_process_tree_mem(proc.pid)

        overall_peak_pss = max(
            mem_after_open["pss_mib"],
            scroll_mem_stats["peak_pss_mib"],
            zoom_mem_stats["peak_pss_mib"],
            mem_post_idle["pss_mib"],
        )
        overall_peak_rss = max(
            mem_after_open["rss_mib"],
            scroll_mem_stats["peak_rss_mib"],
            zoom_mem_stats["peak_rss_mib"],
            mem_post_idle["rss_mib"],
        )

        return {
            "status": "ok",
            "app": app,
            "doc": doc,
            "window_mapped_ms": window_mapped_ms,
            "first_readable_page_ms": first_readable_ms,
            "scroll": scroll_metrics,
            "zoom": zoom_metrics,
            "memory": {
                "after_open": mem_after_open,
                "scroll_peak_pss_mib": scroll_mem_stats["peak_pss_mib"],
                "scroll_peak_rss_mib": scroll_mem_stats["peak_rss_mib"],
                "zoom_peak_pss_mib": zoom_mem_stats["peak_pss_mib"],
                "zoom_peak_rss_mib": zoom_mem_stats["peak_rss_mib"],
                "post_idle": mem_post_idle,
                "overall_peak_pss_mib": overall_peak_pss,
                "overall_peak_rss_mib": overall_peak_rss,
                "max_proc_count": max(
                    mem_after_open["proc_count"],
                    scroll_mem_stats["max_proc_count"],
                    zoom_mem_stats["max_proc_count"],
                    mem_post_idle["proc_count"],
                ),
            },
        }
    finally:
        if dmg is not None:
            try:
                x11.destroy_damage(dmg)
            except Exception:
                pass
        if proc is not None:
            kill_process_tree(proc.pid, proc)
        x11.close()


# ---------------------------------------------------------------------------
# Orchestrator: stages clean artifacts, spawns isolated Xvfb per trial
# ---------------------------------------------------------------------------

def ensure_main_staged(repo_root: Path, scratch: Path, main_ref: str) -> tuple[Path, str]:
    main_commit = subprocess.check_output(["git", "-C", str(repo_root), "rev-parse", main_ref], text=True).strip()
    main_dir = scratch / "main-src"
    stamp = main_dir / ".bench_commit"
    dist_index = main_dir / "dist" / "desktop" / "index.html"
    if not (stamp.exists() and stamp.read_text().strip() == main_commit and dist_index.exists()):
        if main_dir.exists():
            shutil.rmtree(main_dir)
        main_dir.mkdir(parents=True, exist_ok=True)
        p_git = subprocess.Popen(["git", "-C", str(repo_root), "archive", main_commit], stdout=subprocess.PIPE)
        p_tar = subprocess.Popen(["tar", "-x", "-C", str(main_dir)], stdin=p_git.stdout)
        assert p_git.stdout is not None
        p_git.stdout.close()
        if p_tar.wait() != 0 or p_git.wait() != 0:
            raise RuntimeError(f"Failed to archive {main_commit}")
        nm = repo_root / "node_modules"
        if not nm.exists():
            raise RuntimeError(f"Expected existing node_modules at {nm}")
        os.symlink(nm, main_dir / "node_modules")
        subprocess.run(["npm", "run", "build:desktop"], cwd=main_dir, check=True)
        stamp.write_text(main_commit + "\n")
    return main_dir / "electron", main_commit


def ensure_electron_bin(scratch: Path, explicit: str | None) -> tuple[Path, str]:
    if explicit:
        p = Path(explicit).resolve()
        if not p.exists():
            raise FileNotFoundError(p)
        ver_file = p.parent / "version"
        ver = ver_file.read_text().strip() if ver_file.exists() else "custom"
        return p, ver

    staged = scratch / "electron-bin" / "electron"
    if staged.exists():
        ver_file = staged.parent / "version"
        ver = ver_file.read_text().strip() if ver_file.exists() else "unknown"
        return staged, ver

    # Check local Electron download cache without installing anything
    cache_root = Path.home() / ".cache" / "electron"
    if cache_root.exists():
        zips = sorted(cache_root.glob("**/electron-v*-linux-x64.zip"), reverse=True)
        if zips:
            out_dir = scratch / "electron-bin"
            out_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(["unzip", "-q", "-o", str(zips[0]), "-d", str(out_dir)], check=True)
            ver_file = out_dir / "version"
            ver = ver_file.read_text().strip() if ver_file.exists() else zips[0].name
            return staged, ver

    sys_el = shutil.which("electron")
    if sys_el:
        return Path(sys_el), "system"
    raise RuntimeError("No Electron binary found in scratch, ~/.cache/electron, or PATH")


def snapshot_rust_bin(rust_bin: Path, scratch: Path) -> tuple[Path, str]:
    if not rust_bin.exists():
        raise FileNotFoundError(f"Rust release binary not found: {rust_bin}")
    digest = sha256_file(rust_bin)
    snap_dir = scratch / "rust-snapshot"
    snap_dir.mkdir(parents=True, exist_ok=True)
    snap_bin = snap_dir / f"veditor-{digest[:12]}"
    if not snap_bin.exists():
        shutil.copy2(rust_bin, snap_bin)
    return snap_bin, digest


def find_xvfb_env(repo_root: Path) -> tuple[str, str]:
    qa_usr = repo_root / "rust" / "target" / "qa" / "usr"
    path_parts = [os.environ.get("PATH", "")]
    ld_parts = [os.environ.get("LD_LIBRARY_PATH", "")]
    if (qa_usr / "bin" / "xvfb-run").exists():
        path_parts.insert(0, str(qa_usr / "bin"))
    if (qa_usr / "lib").exists():
        ld_parts.insert(0, str(qa_usr / "lib"))
    return ":".join(p for p in path_parts if p), ":".join(p for p in ld_parts if p)


def invoke_isolated_trial(
    script_path: Path,
    repo_root: Path,
    app: str,
    doc: str,
    pdf_path: Path,
    rust_bin: Path,
    electron_bin: Path,
    main_electron_dir: Path,
    profile_dir: Path,
    verify_dir: Path | None,
) -> dict[str, Any]:
    if profile_dir.exists():
        shutil.rmtree(profile_dir)
    for sub in ("home", "cfg", "data", "cache", "userdata", "rt"):
        (profile_dir / sub).mkdir(parents=True, exist_ok=True)
    os.chmod(profile_dir / "rt", 0o700)

    path_env, ld_env = find_xvfb_env(repo_root)
    env = os.environ.copy()
    for bad in (
        "ELECTRON_RUN_AS_NODE",
        "WAYLAND_DISPLAY",
        "XDG_CURRENT_DESKTOP",
        "HYPRLAND_INSTANCE_SIGNATURE",
        "SWAYSOCK",
        "DESKTOP_SESSION",
        "DISPLAY",
    ):
        env.pop(bad, None)
    env["PATH"] = path_env
    if ld_env:
        env["LD_LIBRARY_PATH"] = ld_env
    env["XDG_SESSION_TYPE"] = "x11"
    env["HOME"] = str(profile_dir / "home")
    env["XDG_CONFIG_HOME"] = str(profile_dir / "cfg")
    env["XDG_DATA_HOME"] = str(profile_dir / "data")
    env["XDG_CACHE_HOME"] = str(profile_dir / "cache")
    env["XDG_RUNTIME_DIR"] = str(profile_dir / "rt")
    env["VK_DRIVER_FILES"] = "/usr/share/vulkan/icd.d/lvp_icd.json"

    result_file = profile_dir / "trial_result.json"
    inner_cmd = [
        "xvfb-run",
        "-a",
        "-s",
        "-screen 0 1600x1000x24 -nolisten tcp",
        "dbus-run-session",
        "--",
        sys.executable,
        str(script_path),
        "--internal-trial",
        "--app",
        app,
        "--doc",
        doc,
        "--pdf",
        str(pdf_path),
        "--rust-bin",
        str(rust_bin),
        "--electron-bin",
        str(electron_bin),
        "--main-electron-dir",
        str(main_electron_dir),
        "--profile-dir",
        str(profile_dir),
        "--result-file",
        str(result_file),
    ]
    if verify_dir is not None:
        inner_cmd.extend(["--verify-dir", str(verify_dir)])

    res = subprocess.run(inner_cmd, env=env, capture_output=True, text=True, timeout=90)
    if res.returncode != 0 or not result_file.exists():
        return {
            "status": "error",
            "app": app,
            "doc": doc,
            "returncode": res.returncode,
            "stderr_tail": (res.stderr or "")[-800:],
            "stdout_tail": (res.stdout or "")[-400:],
        }
    return json.loads(result_file.read_text(encoding="utf-8"))


def summarize(trials: list[dict[str, Any]]) -> dict[str, Any]:
    ok = [t for t in trials if t.get("status") == "ok"]
    failed = len(trials) - len(ok)
    if not ok:
        return {"count_ok": 0, "count_failed": failed}

    def agg(vals: list[float | None]) -> dict[str, float] | None:
        clean = [float(v) for v in vals if v is not None]
        if not clean:
            return None
        return {
            "median": round(statistics.median(clean), 2),
            "min": round(min(clean), 2),
            "max": round(max(clean), 2),
        }

    return {
        "count_ok": len(ok),
        "count_failed": failed,
        "window_mapped_ms": agg([t["window_mapped_ms"] for t in ok]),
        "first_readable_page_ms": agg([t["first_readable_page_ms"] for t in ok]),
        "scroll_active_presents": agg([t["scroll"]["active_presents"] for t in ok]),
        "scroll_first_response_ms": agg([t["scroll"]["first_response_ms"] for t in ok]),
        "scroll_active_gap_median_ms": agg([t["scroll"]["active_gap_median_ms"] for t in ok]),
        "scroll_active_gap_p95_ms": agg([t["scroll"]["active_gap_p95_ms"] for t in ok]),
        "scroll_active_gap_max_ms": agg([t["scroll"]["active_gap_max_ms"] for t in ok]),
        "scroll_stalls_gt_50ms": agg([t["scroll"]["active_stalls_gt_50ms"] for t in ok]),
        "scroll_input_to_present_p95_ms": agg([t["scroll"]["input_to_present_p95_ms"] for t in ok]),
        "scroll_settle_ms": agg([t["scroll"]["settle_last_present_ms"] for t in ok]),
        "zoom_active_presents": agg([t["zoom"]["active_presents"] for t in ok]),
        "zoom_first_response_ms": agg([t["zoom"]["first_response_ms"] for t in ok]),
        "zoom_active_gap_median_ms": agg([t["zoom"]["active_gap_median_ms"] for t in ok]),
        "zoom_active_gap_p95_ms": agg([t["zoom"]["active_gap_p95_ms"] for t in ok]),
        "zoom_active_gap_max_ms": agg([t["zoom"]["active_gap_max_ms"] for t in ok]),
        "zoom_stalls_gt_50ms": agg([t["zoom"]["active_stalls_gt_50ms"] for t in ok]),
        "zoom_input_to_present_p95_ms": agg([t["zoom"]["input_to_present_p95_ms"] for t in ok]),
        "zoom_settle_ms": agg([t["zoom"]["settle_last_present_ms"] for t in ok]),
        "mem_after_open_pss_mib": agg([t["memory"]["after_open"]["pss_mib"] for t in ok]),
        "mem_after_open_rss_mib": agg([t["memory"]["after_open"]["rss_mib"] for t in ok]),
        "mem_peak_pss_mib": agg([t["memory"]["overall_peak_pss_mib"] for t in ok]),
        "mem_peak_rss_mib": agg([t["memory"]["overall_peak_rss_mib"] for t in ok]),
        "mem_post_idle_pss_mib": agg([t["memory"]["post_idle"]["pss_mib"] for t in ok]),
        "mem_post_idle_rss_mib": agg([t["memory"]["post_idle"]["rss_mib"] for t in ok]),
        "max_proc_count": max(t["memory"]["max_proc_count"] for t in ok),
    }


def collect_env_info() -> dict[str, Any]:
    cpu = "unknown"
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                cpu = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass
    mem_gib = 0.0
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemTotal:"):
                mem_gib = round(int(line.split()[1]) / (1024 * 1024), 2)
                break
    except OSError:
        pass
    return {
        "os": platform.platform(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "cpu": cpu,
        "logical_cpus": os.cpu_count(),
        "mem_total_gib": mem_gib,
        "display_env": "Xvfb 1600x1000x24 (-nolisten tcp), window 1366x850, no DRI3 (software raster/llvmpipe)",
        "vk_driver_files": "/usr/share/vulkan/icd.d/lvp_icd.json",
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Headless Linux native benchmark: main Electron vs Rust release")
    parser.add_argument("--internal-trial", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--app", choices=["electron", "rust"], help=argparse.SUPPRESS)
    parser.add_argument("--doc", choices=["text", "scan"], help=argparse.SUPPRESS)
    parser.add_argument("--pdf", help=argparse.SUPPRESS)
    parser.add_argument("--main-electron-dir", help=argparse.SUPPRESS)
    parser.add_argument("--profile-dir", help=argparse.SUPPRESS)
    parser.add_argument("--result-file", help=argparse.SUPPRESS)
    parser.add_argument("--verify-dir", help=argparse.SUPPRESS)

    repo_default = Path(__file__).resolve().parents[2]
    parser.add_argument("--repo-root", default=str(repo_default))
    parser.add_argument("--rust-bin", default=str(repo_default / "rust" / "target" / "release" / "veditor"))
    parser.add_argument("--electron-bin", default=None)
    parser.add_argument("--main-ref", default="main")
    parser.add_argument("--scratch-dir", default=str(repo_default / "rust" / "target" / "qa" / "bench2"))
    parser.add_argument("--fixtures-dir", default=str(repo_default / "rust" / "target" / "qa"))
    parser.add_argument("--fixtures", default="text,scan", help="Comma-separated: text,scan")
    parser.add_argument("--only", choices=["both", "electron", "rust"], default="both")
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--label", default="phase2-baseline")
    parser.add_argument("--out-json", default=str(repo_default / "rust" / "bench" / "phase2-baseline.json"))
    parser.add_argument("--save-verify", action="store_true")
    args = parser.parse_args()

    if args.internal_trial:
        out = run_single_trial(
            app=args.app,
            doc=args.doc,
            pdf_path=Path(args.pdf),
            rust_bin=Path(args.rust_bin),
            electron_bin=Path(args.electron_bin),
            main_electron_dir=Path(args.main_electron_dir),
            profile_dir=Path(args.profile_dir),
            verify_dir=Path(args.verify_dir) if args.verify_dir else None,
        )
        Path(args.result_file).write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
        return 0

    repo_root = Path(args.repo_root).resolve()
    scratch = Path(args.scratch_dir).resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    fixtures_dir = Path(args.fixtures_dir).resolve()
    docs = [d.strip() for d in args.fixtures.split(",") if d.strip()]
    apps = ["electron", "rust"] if args.only == "both" else [args.only]

    pdf_map: dict[str, dict[str, Any]] = {}
    for d in docs:
        p = fixtures_dir / f"{d}.pdf"
        if not p.exists():
            raise FileNotFoundError(f"Fixture missing: {p}")
        pdf_map[d] = {
            "path": str(p),
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }

    main_electron_dir = scratch / "main-src" / "electron"
    main_commit = ""
    electron_bin = scratch / "electron-bin" / "electron"
    electron_ver = ""
    if "electron" in apps:
        main_electron_dir, main_commit = ensure_main_staged(repo_root, scratch, args.main_ref)
        electron_bin, electron_ver = ensure_electron_bin(scratch, args.electron_bin)

    rust_snap = Path(args.rust_bin).resolve()
    rust_sha = ""
    rust_head = subprocess.check_output(["git", "-C", str(repo_root), "rev-parse", "HEAD"], text=True).strip()
    if "rust" in apps:
        rust_snap, rust_sha = snapshot_rust_bin(Path(args.rust_bin).resolve(), scratch)

    script_path = Path(__file__).resolve()
    verify_root = (scratch / "verify" / args.label) if args.save_verify else None

    print(f"=== VEditor Native Benchmark ({args.label}) ===", flush=True)
    print(f"Apps: {apps} | Fixtures: {docs} | Warmup: {args.warmup} | Paired runs: {args.runs}", flush=True)
    if "electron" in apps:
        print(f"Main: {main_commit[:10]} | Electron: {electron_ver}", flush=True)
    if "rust" in apps:
        print(f"Rust: {rust_snap.name} (sha256={rust_sha[:12]}..., HEAD={rust_head[:10]})", flush=True)

    raw_results: dict[str, dict[str, list[dict[str, Any]]]] = {d: {a: [] for a in apps} for d in docs}
    warmup_results: dict[str, dict[str, list[dict[str, Any]]]] = {d: {a: [] for a in apps} for d in docs}

    for doc in docs:
        pdf_path = Path(pdf_map[doc]["path"])
        # Warm-up runs (not folded into measured statistics)
        for w in range(args.warmup):
            for app in apps:
                print(f"[warmup {w+1}/{args.warmup}] {app:8s} {doc:4s} ...", end=" ", flush=True)
                prof = scratch / "profiles" / f"warmup_{w}_{app}_{doc}"
                res = invoke_isolated_trial(
                    script_path, repo_root, app, doc, pdf_path, rust_snap, electron_bin, main_electron_dir, prof, None
                )
                warmup_results[doc][app].append(res)
                if res.get("status") == "ok":
                    print(
                        f"open={res['first_readable_page_ms']:.0f}ms "
                        f"scroll_p95={res['scroll']['active_gap_p95_ms']}ms "
                        f"zoom_p95={res['zoom']['active_gap_p95_ms']}ms "
                        f"peak_pss={res['memory']['overall_peak_pss_mib']:.1f}MiB",
                        flush=True,
                    )
                else:
                    print(f"FAILED: {res.get('stderr_tail', '')[:160]}", flush=True)

        # Paired alternating measured runs (alternate starting order each pair to counterbalance drift)
        for r in range(args.runs):
            pair_order = apps if (r % 2 == 0 or len(apps) < 2) else list(reversed(apps))
            for app in pair_order:
                print(f"[run {r+1}/{args.runs}]    {app:8s} {doc:4s} ...", end=" ", flush=True)
                prof = scratch / "profiles" / f"run_{r}_{app}_{doc}"
                vdir = verify_root if (verify_root is not None and r == args.runs - 1) else None
                res = invoke_isolated_trial(
                    script_path, repo_root, app, doc, pdf_path, rust_snap, electron_bin, main_electron_dir, prof, vdir
                )
                res["pair_index"] = r + 1
                raw_results[doc][app].append(res)
                if res.get("status") == "ok":
                    print(
                        f"open={res['first_readable_page_ms']:.0f}ms "
                        f"scroll_p95={res['scroll']['active_gap_p95_ms']}ms "
                        f"zoom_p95={res['zoom']['active_gap_p95_ms']}ms "
                        f"peak_pss={res['memory']['overall_peak_pss_mib']:.1f}MiB",
                        flush=True,
                    )
                else:
                    print(f"FAILED: {res.get('stderr_tail', '')[:160]}", flush=True)

    summary = {doc: {app: summarize(raw_results[doc][app]) for app in apps} for doc in docs}
    payload = {
        "schema_version": 1,
        "label": args.label,
        "environment": collect_env_info(),
        "builds": {
            "main": {"ref": args.main_ref, "commit": main_commit, "electron_version": electron_ver} if "electron" in apps else None,
            "rust": {"source_bin": str(Path(args.rust_bin).resolve()), "sha256": rust_sha, "branch_head": rust_head} if "rust" in apps else None,
        },
        "protocol": {
            "viewport": "1366x850",
            "warmup_runs": args.warmup,
            "measured_paired_runs": args.runs,
            "alternation": "ABBA counterbalanced pairs per fixture",
            "scroll_workload": "48 wheel-down ticks @ 60 Hz (800ms active) + up to 1500ms settle (400ms quiet)",
            "zoom_workload": "3 cycles x (4 Ctrl+wheel-in + 4 Ctrl+wheel-out) = 24 ticks @ 30 Hz (800ms active) + up to 2000ms settle",
            "memory_metric": "Whole-process-tree PSS and RSS via /proc/<pid>/smaps_rollup",
        },
        "fixtures": pdf_map,
        "summary": summary,
        "measured_runs": raw_results,
        "warmup_runs": warmup_results,
    }

    out_path = Path(args.out_json).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(f"\nSaved raw data + summary to {out_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
