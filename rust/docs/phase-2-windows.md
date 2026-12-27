# Phase 2 — Windows verification guide and audit

> **Status:** **Native Windows build and runtime verification remain pending.** All checks recorded below were run on an `x86_64-unknown-linux-gnu` host without installing targets or global tools. Host-side syntax/metadata checks are explicitly separated from native Windows runs.

## 1. Local Linux host capability audit

Checked on 2026-12-27 on branch `rust` (no global installs, no config changes, no network):

| Check | Result | Evidence |
| --- | --- | --- |
| Active rustup toolchain | `1.100.0-x86_64-unknown-linux-gnu` | `rustup show` |
| Installed rustup targets | `x86_64-unknown-linux-gnu` only | No `x86_64-pc-windows-msvc` or `x86_64-pc-windows-gnu` |
| Cross/Windows tools | `clang`, `lld-link` present; `x86_64-w64-mingw32-gcc/g++`, `cargo-xwin`, `xwin`, `zig`, `wine/wine64`, `pwsh` absent | `which` probe |
| Offline Windows crate cache | Not cached locally | `cargo metadata --manifest-path rust/Cargo.toml --locked --offline --filter-platform x86_64-pc-windows-msvc` → `failed to download windows v0.62.2` |
| `rust/Cargo.lock` Windows graph | Locked and complete | Locks `gpui_platform_windows 0.3.0`, `gpui_renderer_d3d11 0.3.0`, `accesskit_windows 0.34.0`, `embed-resource 3.0.12`, `windows 0.62.2`, `dunce 1.0.5` |
| Host typecheck of `rust/src/input/windows.rs` | **Passed** (`exit 0`, `-D warnings`) | Standalone `rustc --edition 2024 --crate-type lib --emit=metadata` via `rust/target/qa/windows2/check_windows_input.rs`; verified 64-bit `PointerInfo` (96 B) and `PointerPenInfo` (120 B) layout assertions |
| Host unit tests of `rust/src/input/state.rs` | **Passed** (4/4 tests) | `rustc --edition 2024 --test -D warnings rust/src/input/state.rs` |

Because neither a Windows Rust target stdlib nor the Windows crates (`gpui_platform_windows`, `gpui_renderer_d3d11`, `windows`, `embed-resource`) are cached offline, **cross-compiling or linking a Windows binary is not possible on this host**.

## 2. GPUI & Rust Windows paths and likely blockers

### Build & GPUI 0.3.0 requirements

- **Target:** `x86_64-pc-windows-msvc` (MinGW/`-gnu` is not the supported GPUI D3D11/DirectWrite target).
- **Build tools:** Visual Studio Build Tools (Desktop development with C++) + Windows 10/11 SDK. `gpui` 0.3.0's `build.rs` invokes `embed-resource 3.0.12` (`rc.exe`) to embed `gpui.manifest.xml`, which enables `PerMonitorV2` DPI awareness, `SegmentHeap`, and `Microsoft.Windows.Common-Controls` v6.
- **Common Controls v6 dependency:** Both `window.prompt(...)` (`TaskDialogIndirect`) and `rust/src/input/windows.rs` (`SetWindowSubclass` / `DefSubclassProc` from `comctl32.dll`) require Common Controls v6, which `gpui_platform`'s Windows dependency on `gpui` (`features = ["windows-manifest"]`) provides automatically.
- **Feature forwarding check:** `rust/Cargo.toml` sets `gpui_platform = { version = "=0.3.0", features = ["wayland", "x11"] }`. Those features forward to target-gated `gpui_platform_linux`, which Cargo should ignore on Windows, but verify with `cargo check --locked` on native Windows.
- **Fonts:** Embedded TTFs (`Jakarta.ttf`, `Mono.ttf`, `Vazirmatn.ttf`) are loaded via `cx.text_system().add_fonts(...)` and a self-contained `cosmic_text` `fontdb` (`rust/src/text/engine.rs`), avoiding Windows system font enumeration stalls.

### Code issues & Windows-specific risks to watch / integrate

1. **`AltGr` (`Ctrl+Alt`) shortcut guard & Persian layout fallback (`rust/src/app/mod.rs`):** Code fix applied — `resolve_key_shortcut` ignores `(mods.control && mods.alt) || mods.platform` so Windows `AltGr` level-3 characters on Persian and European keyboards are never intercepted, while mapping Persian layout keys to viewer shortcuts without hijacking text entry. **Linux unit tested; pending native Windows confirmation.**
2. **Notched mouse wheel `Ctrl+Wheel` zoom normalization (`rust/src/app/viewport.rs`):** Code fix applied — `wheel_zoom_factor` maps discrete 3-line wheel detents (`ScrollDelta::Lines`) to `1.15×` per notch (clamped to `±2` notches per event) while preserving smooth `ScrollDelta::Pixels` trackpad zoom, replacing the previous `~1.66×` single-notch jump. **Linux unit tested (and verified on X11); pending native Windows physical-mouse confirmation.**
3. **Verbatim `\\?\` paths from `Path::canonicalize()` (`rust/src/app/tabs.rs`):** On Windows, `canonicalize()` produces `\\?\C:\...`. `file_name()` and `std::fs::read` handle it, and NTFS case deduplication works for existing files, but error banners (`Pdf::open_with_password`) will show the raw `\\?\` prefix unless stripped for display (e.g. via `dunce`).
4. **Release console window (`rust/src/main.rs`):** `main.rs` does not set `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`. Launching `veditor.exe` from Explorer will open a console window alongside the UI (useful for Phase 2 diagnostics, but should be revisited for packaged releases).
5. **Windows Ink subclassing (`rust/src/input/windows.rs`):**
   - `PEN_FLAG_BARREL` is grouped with `PEN_FLAG_ERASER | PEN_FLAG_INVERTED` as `PointerSource::StylusEraser` (harmless until eraser action is wired, worth noting).
   - Relies on Windows default `WM_POINTER*` → mouse promotion via `DefSubclassProc`; verify stroke start/end ordering and mouse fallback on real pen/touch hardware.
   - `input::init(window)` must be called on any additional windows if multi-window/read-only views accept input.
6. **External links (`rust/src/pdf/navigation.rs` + `rust/src/app/reading.rs`):** Strictly filtered to `http`, `https`, and `mailto` before `cx.open_url` (`ShellExecuteW`), with confirmation prompt and no PDF script/launch execution.

## 3. Repeatable native Windows build & test script

Run on a native Windows 10/11 x64 machine from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File rust/scripts/check-windows.ps1
```

To also launch the release binary with `ink.pdf`, `navigation.pdf`, and `mixed-text.pdf` for manual QA:

```powershell
powershell -ExecutionPolicy Bypass -File rust/scripts/check-windows.ps1 -LaunchSmoke
```

Logs and host diagnostics are written to `rust/target/qa/windows2/`.

## 4. Concise manual verification checklist (Windows x64)

Run against `rust/target/release/veditor.exe` on Windows 10/11 x64 (record OS build, GPU/driver, display scale %, and mouse/touchpad/stylus model):

- **Advanced tabs**
  - Open `ink.pdf` and `navigation.pdf` via CLI, `Ctrl+O` (`IFileOpenDialog`), and Explorer drag-and-drop; re-open an already open file via another path spelling/casing and confirm deduplication (no duplicate tab).
  - Switch tabs by click, `Ctrl+Tab` / `Ctrl+Shift+Tab`, `Alt+[` / `Alt+]`, and overflow prev/next stepper when opening 6+ tabs. Confirm per-tab page, zoom, tool, tint, and ink restore cleanly.
  - Draw a stroke (dirty dot appears), click close / `Ctrl+W`, verify native confirmation dialog (`Cancel` keeps edits; `Discard` closes). Test closing the whole window with a dirty inactive tab.
  - If tab reorder / tab context menu features are integrated on `rust`, verify drag-reorder, close-others/close-right, and active tab tracking.
- **Read-only views**
  - If secondary read-only views (split or separate read-only window) are integrated on `rust`, open a second view of an active document: confirm independent scroll/zoom/page, editing tools disabled/blocked in the read-only view, and closing it leaves the primary tab and window focus intact.
- **Large PDF quality & cache**
  - Open the 700-page text fixture and 256-page scan fixture (`scripts/pdf-fixture.mjs`).
  - Test at `100%`, `125%`, `150%`, and `200%` Windows display scaling (and drag window across monitors with different DPIs if available): check text sharpness, absence of tile seams/blur, and prior-scale fallback during zoom.
  - Rapidly scroll and zoom, then trigger **View & Page → Flush Cache** and switch/close tabs. Watch Task Manager **Private Bytes** and **Dedicated/Shared GPU memory** to confirm memory drops on tab close and does not grow unboundedly (256 MiB tile cache budget).
- **Password-protected PDFs**
  - Open `rust/reference/locked.pdf` via `Ctrl+O` or drag-and-drop.
  - Confirm password input is masked (`•`), `Show`/`Hide` toggles visibility, clipboard copy is blocked while masked, wrong password shows retry error without closing the previous tab, `Cancel` / `Esc` returns focus cleanly, and `test123` unlocks with identical pages and outline to `navigation.pdf`.
- **Search & text selection**
  - Press `Ctrl+F`, search `page` in `navigation.pdf` (both pages highlighted, `Enter` / `Shift+Enter` and `Prev`/`Next` advance, `Esc` closes).
  - Search `Page` on the 700-page fixture (incremental progress stays responsive, reaches 700 hits).
  - In `reference/mixed-text.pdf`, search `سلام` (both occurrences highlighted), switch to Select (`S`), drag-select Persian + Latin + digits, `Ctrl+C`, and paste into Notepad to confirm logical order.
- **Links & outline**
  - In `navigation.pdf` (Hand tool), click the internal link on page 1 → jumps to page 2; press `Alt+Left` and header Back button → returns to prior view.
  - Open Outline, expand/collapse branches, and click entries to jump.
  - Click an `http`/`https`/`mailto` link (if present in test PDF): confirm native prompt appears, `Cancel` does nothing, `Open` launches default browser/mail client. Confirm clicking an annotation covering a link does not trigger the link.
- **Scrolling, zoom & input**
  - Verify **Continuous**, **Single**, and **Two-Page** layouts and **Fit Width / Page / Height** (`View & Page` menu and `0`).
  - Test mouse wheel vertical scroll, `Shift+Wheel` horizontal scroll, Precision Touchpad pan/pinch, Hand drag pan, double-click 2x/fit toggle, `Ctrl+Wheel` zoom (note sensitivity per notch), `Ctrl++`/`Ctrl+-`, `Home`/`End`/`PageUp`/`PageDown`, and `F11` fullscreen.
  - Verify Persian/English typing in a Text box (`T`), including `AltGr` keys on a Persian keyboard layout.
  - If pen hardware is available, draw with stylus and confirm variable pressure, clean lift-off, and mouse fallback (`pressure == None`) immediately after switching to mouse.
