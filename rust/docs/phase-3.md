# Phase 3 — Ink, Highlighter, Eraser, Stylus Input & History

> **Platform & hardware status:** Linux x86_64 (X11 verified under headless Xvfb + software Vulkan `llvmpipe`; Wayland runs via GPUI fallback without `wp_tablet_v2` stylus pressure/tilt/eraser) is the active Phase 3 development target. **Physical stylus/digitizer hardware and native Windows x64 runtime checks have NOT been executed in this environment** and remain deferred to manual hardware / Windows pre-release verification.

## Scope & Architecture

Phase 3 implements the core inking, highlighting, erasing, draw-and-hold shape snapping, stylus/palm input pipeline, tiled CPU stroke raster caching, and sparse command-based undo/redo history inside the existing single cross-platform Rust + GPUI workspace (`rust/`), keeping Neo-Brutalist **Classic Brut** (Light/Dark following system) and an English UI with full Persian/RTL content and Persian keyboard shortcut fallback.

Later phases — full Phase 4 Neo UI chrome/toolbar profiles/docking, Phase 5 standalone shape & rich annotation tools/selection transforms, Phase 6 library/settings persistence, and Phase 7 native PDF save/export — remain intentionally out of scope.

### Module Ownership

| Module | Responsibility |
| --- | --- |
| `src/input/palm.rs` | Latched `PalmRejectionEngine` (650 ms post-pen-up cooldown, 320 ms hover window, 2000 ms stale hover expiry, per-pointer touch latch, immediate rejection of active touches on pen-down) |
| `src/input/state.rs`, `mod.rs`, `x11.rs`, `windows.rs` | Pressure normalization, 4 response curves (`Linear`, `Soft`, `Firm`, `Exponential`), 3 contrast ranges (`Light`, `Balanced`, `Strong`), `VelocityPressureSimulator` mouse fallback, `SpacebarBehavior`, per-pointer tracking (`ContactTracker`), global palm toggle sync, X11 XInput2 stylus/inverted-eraser/emulated-primary-touch observer with release-grace race mitigation, and Windows Ink `WM_POINTER*` hook (untested on live Windows) |
| `src/ink/settings.rs` | Per-tab `InkSettings` (3 pen modes with independent `(width, opacity)` presets, smoothing presets, pressure/hold/cursor toggles, highlighter tip/blend/straight-line/pressure settings, eraser mode/size/cursor) and `GlobalInputSettings` |
| `src/ink/filter.rs` | Zoom-invariant causal `OneEuroStrokeFilter` (`None`, `Subtle`, `Medium`, `High`) with 0 px post-lift shift and initial zero-pressure backfill sync |
| `src/ink/geometry.rs` | Exact clockwise Two-Circle Bitangent Capsule analytical variable-width ribbons, 35° Calligraphy nib segments, 3 Highlighter tip outlines (`Round`, `Chisel` 22° nib with collinear collapse + 2-pass endpoint-pinned Chaikin, `Rectangle` perpendicular ribbon + bevels), incremental `IncrementalPenBuilder` / `IncrementalHighlighterBuilder`, and spatial `StrokePrimitives` chunks |
| `src/ink/raster.rs` | Sparse `128×128` device-pixel analytical SDF coverage rasterizer (`LiveTiledSurface` and `CommittedRasterCache`): union coverage (`cov = max(cov, prim_cov)`) before a single opacity pass (zero self-overlap darkening), dirty-tile live updates with warm handoff on commit, and origin-independent `(zoom * scale_factor, paint_rgba, rotation)` tile caching for zero-rebuild scroll/pan + viewport culling + bounded tile caps |
| `src/ink/highlighter_color.rs` | OKLCH luminance-aware calibration for light/warm vs dark reading tints (`SoftDark`, `OledDark`) with contrast-bounded `source-over` alpha/pigment tuning (`>= 4.5:1` WCAG AA text contrast on reference tinted paper/text pairs) |
| `src/ink/shape_fit.rs` | Draw-and-hold recognizer (`Line`, `Arrow`, `Rectangle`/Square, `Ellipse`/Circle, `Polygon`/Triangle), immediate initial alignment/symmetry/90° guides on snap, and live endpoint/vertex/rim handle dragging |
| `src/ink/eraser.rs` | 3-mode Smart Eraser (`Stroke`, `Object`, `Pixel` exact geometric slicing across circular capsules, flat butt-cap `Rectangle` highlighters, and oriented `Chisel`/`Calligraphy` nibs), gap-free fast-sweep interpolation, rotation-aware hit testing, and locked-annotation immunity |
| `src/ink/mod.rs` | Unified `Stroke` (`Pen` / `Highlighter`) with primitive-enclosed bounding box, cached `OutlineCmd`, spatial `StrokePrimitives`, and `CommittedRasterCache`; `Ink` live stroke lifecycle with exact contact-end zero-pressure/hover tail rejection (`INK-03`), tool pressure toggle enforcement, and draw-and-hold state |
| `src/document/mod.rs` | Sparse command-based `History` capped at `MAX_HISTORY_STEPS = 150`, two-step draw-and-hold undo/redo (`push_hold_shape`), and zero-clone-on-miss / sparse-delta live drag-erase staging (`begin_live_erase` / `apply_live_erase` / `commit_live_erase` / `cancel_live_erase`) preserving exact Z-order |
| `src/app/{mod.rs, tabs.rs, reading.rs, viewport.rs}` | Tool enum (`Hand`, `Select`, `Pen`, `Highlighter`, `Eraser`, `Text`), shortcuts (`P`, `M`, `E`, `H`, `S`, `T`, `1`–`6`, `[`/`]`, `Space` TogglePan / HoldHand consistently dismissing all open menus, Persian layout fallback, `AltGr`/Super isolation), non-intercepting `TextBox` gating outside `Tool::Text` or when overlays are open, page-clamped Pen/Highlighter/Hold drags, opposite-side eraser margin re-entry guard, single cancellable 360 ms draw-and-hold timer task, per-tab `InkSettings` isolation, Read-Only copy snapshots, dedicated Highlighter layer strictly beneath Pen/Shapes, and live vector cursor overlay |
| `src/ui/{toolbar.rs, icons.rs, mod.rs}` | Neo-Brutalist Classic Brut floating toolbar with live ink color dots, disabled Read-Only styling, and scrollable 320 px Pen / Highlighter / Eraser popovers with visible scrollbar thumb, click/wheel scroll support, and live vector stroke previews (height-capped for `800×600` clearance) |

## Implemented Phase 3 Features

- **`INK-01` Pen modes & presets:** `Basic` (uniform width), `Pressure` (variable-width analytical ribbon), and `Calligraphy` (35° angled nib) each remember independent `(width, opacity)` presets per tab, plus 8 ink swatches, opacity `5%–100%`, and 4 live vector cursor previews (`Pen`, `Dot`, `Circle`, `Crosshair`).
- **`INK-02` Causal smoothing, analytical ribbons & tiled CPU raster cache:** Causal zoom-invariant One-Euro filter (`None`, `Subtle`, `Medium`, `High`) streams settled primitives incrementally into `LiveTiledSurface` (`128×128` device-pixel coverage tiles) so live frames re-rasterize only newly dirtied tiles rather than rebuilding the full stroke geometry on every pointer move, with warm handoff to `CommittedRasterCache` (0 px shift on commit), origin-independent zero-rebuild scroll/pan, viewport culling, and zero self-overlap darkening or pinholes across `25%–800%+` zoom.
- **`INK-03` Exact contact-end termination:** Trailing zero-pressure samples and post-liftoff hover events are ignored once positive hardware pressure has occurred; lost capture, right-click, overlay dismissal, or tab switch cancels live strokes cleanly without duplicate commits. Leaving a page margin clamps Pen/Highlighter/Hold drags to the originating page instead of prematurely finishing.
- **`INK-04` Pressure, tilt & mouse velocity fallback:** Supports stylus pressure + tilt where supplied alongside `VelocityPressureSimulator` for smooth mouse drawing across 4 response curves (`Linear`, `Soft`, `Firm`, `Exponential`) and 3 contrast ranges (`Light`, `Balanced`, `Strong`). Late hardware pressure packets never override an explicitly disabled pressure toggle (e.g. `highlighter_pressure_enabled == false`).
- **`INK-05` Draw-and-hold shape recognition:** Single cancellable ~360 ms hold timer snaps hand-drawn `Line`, `Arrow`, `Rectangle`/Square, `Ellipse`/Circle, and `Polygon`/Triangle strokes and emits initial alignment/symmetry/90° guides immediately on snap; continuing to drag adjusts endpoints/vertices/rim live (`Shift` constrains 15° angles / 1:1 aspect). Undo #1 reverts the snap back to the original raw freehand stroke; Undo #2 removes the stroke.
- **`INK-06` Highlighter & dedicated layer:** All highlighters render on a dedicated layer strictly beneath Pen strokes and snapped Shapes using analytical SDF union coverage (`max(cov, prim_cov)` -> single opacity application, zero self-overlap darkening across loops/joints), contrast-bounded OKLCH light/warm & dark reading-tint color calibration, 3 tips (`Round`, `Chisel`, `Rectangle`), straight-line mode + `Shift` H/V lock, independent `highlighter_pressure_enabled`, opacity, and 5 vector cursor previews.
- **`INK-07` Smart 3-mode Eraser:** `Stroke`, `Object`, and `Pixel` (exact geometric slicing across round capsules, flat butt-cap `Rectangle` highlighters, and oriented `Chisel`/`Calligraphy` nibs) with fast-sweep interpolation, margin-exit interpolation reset (preventing destructive cross-page slashes on opposite-side re-entry), rotation-aware hit testing, locked-annotation immunity, and sparse single-gesture atomic Undo/Redo (cancelling mid-drag rolls back all deletions).
- **`INP-01` & `INP-03` Palm rejection, stylus tail eraser & Spacebar pan:** Per-pointer `ContactTracker` + latched `PalmRejectionEngine` wired into the UI palm-rejection toggle and viewport handlers, inverted stylus barrel/tail hover + contact auto-latch to `Eraser` when reported by the backend, and `SpacebarBehavior::TogglePan` (default) / `HoldHand` with consistent menu dismissal.

## Known GPUI 0.3.0 & Platform Limitations

1. **Highlighter GPU blend modes (`multiply` / `screen`):** GPUI 0.3.0 only exposes `source-over` alpha compositing for paths and images (no native GPU `multiply` or `screen` blend pipeline state). VEditor applies contrast-bounded OKLCH calibration on a dedicated layer strictly beneath pen/shapes/text and uses SDF union coverage so translucent highlights stay legible (`>= 4.5:1` on reference tinted paper/text pairs) with zero self-overlap darkening, while preserving `HighlighterBlendMode` on every `Stroke` for native PDF `/BM /Multiply` export in Phase 7.
2. **Custom OS bitmap / hidden cursors:** GPUI 0.3.0 `CursorStyle` exposes only standard platform cursors (`Arrow`, `Crosshair`, `OpenHand`, etc.) and cannot hide the OS pointer or bind custom SVG/bitmap cursors. VEditor pairs `CursorStyle::Crosshair` with a live non-interactive GPUI vector cursor preview overlay inside the viewport showing true `width * zoom` Pen/Highlighter/Eraser geometry with adaptive contrast on dark reading tints.
3. **Linux X11 emulated primary touch & second-connection ordering:** XInput 2.2 allows only one client per window to select `XI_TouchBegin` (`BadAccess` or broken pointer emulation for GPUI otherwise), so `src/input/x11.rs` observes Xorg pointer-emulated primary touch (`TouchMode::DIRECT` + `POINTER_EMULATED`) rather than raw multi-touch `XI_Touch*` events. This tracks a single emulated touch pointer (no independent multi-touch finger IDs), and because the XInput2 observer runs on a separate X11 connection from GPUI's XCB loop, release-grace windows and `SLAVE_SWITCH`/`Enter` updates mitigate common races but cannot eliminate extreme UI-thread stalls beyond the grace window or first-event touch-down races without upstream GPUI XInput2 integration.
4. **Linux Wayland fallback:** GPUI 0.3.0 does not expose `wp_tablet_v2` stylus events, so Wayland sessions run on `WaylandFallback` without native stylus pressure, tilt, or inverted-eraser reporting (mouse/velocity fallback still works).
5. **Physical stylus & Windows x64 not actually tested:** Windows Ink (`WM_POINTER*`) and Linux XInput2 stylus/touch/inverted-eraser paths have **not** been executed on physical Wacom/Huion/Surface digitizer hardware or a live Windows x64 machine in this environment; they are currently verified by deterministic unit/integration tests only.
6. **Live rendering complexity & benchmark scope:** `LiveTiledSurface` avoids per-frame full-stroke rebuilds by rasterizing only dirty `128×128` tiles touched by new/provisional primitives, but `sync` still iterates active stroke tiles and emits visible tile quads for GPUI composition each frame (it is **not** strictly O(1) total frame work or total latency). `tests/phase3_render_perf.rs` measures **CPU-side geometry, SDF rasterization, and `RenderImage` preparation only** — it does **not** measure GPU texture atlas upload, Vulkan/wgpu submission, compositor scheduling, or end-to-end input-to-photon latency.
7. **Committed tile RAM retention in history:** Erased or undone strokes retained in `History` (up to 150 steps) keep their bounded `CommittedRasterCache` (`<= 64` tiles/stroke) in CPU RAM until evicted, trimmed, or closed; GPUI automatically reaps atlas textures when `Arc<RenderImage>` strong references reach zero or when inactive atlas bytes exceed GPUI's cache limit.

## Build, Test & Verification Commands

Run all commands from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked --release
cargo test --release --locked --test phase3_render_perf -- --nocapture
cargo test --release --locked --test phase3_ink -- --nocapture
bash scripts/check-tabs-x11.sh
bash scripts/check-phase3-x11.sh
```

## Verification Results (Linux x86_64)

- **Formatting & linting:** `cargo fmt --all --check` and `cargo clippy --locked --all-targets -- -D warnings` passed with 0 warnings.
- **Automated tests (`cargo test --locked --all-targets`):** **186 passed, 0 failed**
  - `156` library unit/integration tests (`src/lib.rs`)
  - `3` Phase 2 performance/snapshot tests (`tests/phase2_perf.rs`)
  - `5` Phase 3 rectangular/oriented-nib eraser & sparse-history tests (`tests/phase3_eraser.rs`)
  - `11` Phase 3 ink, highlighter, hold-shape, and input integration tests (`tests/phase3_ink.rs`)
  - `6` Phase 3 per-pointer tracking, palm rejection, and X11/Windows input tests (`tests/phase3_input.rs`)
  - `5` Phase 3 tiled rendering correctness, warm-handoff, Chisel-bounds, and CPU scaling tests (`tests/phase3_render_perf.rs`)
- **CPU-only release rendering & erase timings** (excludes GPU texture upload, wgpu submission, and display latency):
  - `tests/phase3_render_perf.rs` (release):
    - Live Pressure Pen (`n = 2500`, 120 progressive frames): CPU `PathBuilder` baseline `59.34 ms` total (`1.65 ms` max) vs live tiled CPU prep `3.82 ms` total (`0.14 ms` max, `0.032 ms` avg, `160` tiles built, `max 3/frame`, `1571` reused).
    - Live Round Highlighter (`n = 1500`, 100 frames): baseline `44.41 ms` (`0.96 ms` max) vs live tiled CPU prep `10.20 ms` (`0.16 ms` max, `0.102 ms` avg, `149` tiles built, `1202` reused).
    - Live Chisel Highlighter (`n = 1500`, 100 frames; collapsed `41,951 -> 1,344` outline cmds): baseline `95.26 ms` (`2.25 ms` max) vs live tiled CPU prep `5.05 ms` (`0.07 ms` max, `0.050 ms` avg, `152` tiles built, `1097` reused).
    - Committed 50 × 200-pt strokes: `PathBuilder` 1 px scroll baseline `3.15 ms` vs cold tiled CPU raster `3.31 ms` (`50` tiles built), warm 1 px scroll CPU prep `0.0041 ms/frame` (`0.41 ms` / 100 frames, `0` rebuilt, `5000` reused), offscreen cull `0.0026 ms` (`50/50`), 400% zoom CPU prep `7.71 ms` (`196` built, `36/50` culled).
  - `tests/phase3_ink.rs` (release): 2,500-pt pressure pen geometry `1.66 ms` (`20,030` cmds); 1,500-pt chisel highlighter geometry `0.29 ms` (`1,344` cmds); 200 × 100-pt (20,000-segment) pixel eraser sweep `8.88 ms`.
- **Release build:** `cargo build --locked --release` succeeded cleanly.
- **Headless Linux X11 UI verification (fresh release binary under Xvfb + `llvmpipe`):**
  - `scripts/check-tabs-x11.sh` passed (`REPRO_TAB_QA_OK`), confirming Phase 2 multi-tab, read-only copy, dirty-close prompt, Persian text, and `800×600` View menu behavior remain intact.
  - `scripts/check-phase3-x11.sh` passed (`PHASE3_X11_QA_OK`) with all **36** automated pixel/state assertions green: scrollable Pen popover thumb + click/wheel scrolling at `1366×850` and `800×600`, Spacebar dismissal of both Pen popover and View menu, TextBox non-interception (NAV-10 dismiss over TextBox, Pen starting on/releasing inside TextBox, Object Eraser deleting TextBox + undo, Text mode refocus preserving typed content), page-clamped Pen margin exit/reentry + single atomic undo, opposite-side Eraser margin re-entry leaving middle strokes untouched + atomic undo, Draw-and-Hold line snap + live guide + 2-step undo, dedicated Highlighter layer beneath Pen with zero self-overlap darkening, Soft Dark tint calibration + adaptive cursor, Pixel Eraser geometric slice + atomic undo, Persian `mixed-text.pdf` tab isolation, and Read-Only Copy snapshots.

## Remaining Gaps & Manual QA Checklist

### Remaining Phase 3 / Cross-Phase Gaps
- Standalone geometric shape tools (`SHP-01`..`SHP-06`), rich annotations (`ANN-01`..`ANN-07`), selection/transform (`EDT-01`..`EDT-07`), settings/profile persistence (`DSK-05`, `TBR-01`..`TBR-04`), and native PDF save/export (`SAV-01`..`SAV-07`) remain scheduled for Phases 4–7.
- True multi-touch gestures (`INP-02`), hardware tablet/mouse button profiles (`INP-04`..`INP-05`), Linux `evdev` pad switches (`INP-06`), and native GPU `multiply`/`screen` or hidden OS bitmap cursors remain deferred / constrained by GPUI 0.3.0.

### Manual QA — Linux Desktop (Mouse / Trackpad, Real GPU & Compositor)
1. Launch `cargo run --release --locked -- reference/ink.pdf reference/mixed-text.pdf` on both X11 and Wayland (noting Wayland uses mouse/velocity fallback without `wp_tablet_v2`).
2. Verify real-GPU interactive frame pacing and visual crispness when drawing long curved Pen/Highlighter strokes at `50%`, `100%`, `400%`, and `800%` zoom, scrolling rapidly over dense ink, and switching between `Normal`, `Sepia`, `Cream`, `Soft Dark`, and `OLED Dark` tints.
3. Press `P` (`3`), open the Pen popover (test both `1366×850` and `800×600` window sizes), scroll via mouse wheel and bottom cue bar, toggle `Palm Rejection` / `Stylus Tail Eraser` / `Spacebar Pan`, and confirm `Basic` / `Pressure` / `Calligraphy` remember independent `(width, opacity)` presets per tab.
4. Confirm `Space` dismisses open Pen/Highlighter/Eraser popovers and the View menu; confirm clicking a `TextBox` while in Pen/Highlighter/Eraser mode or with an overlay open never steals focus or drops strokes.
5. Drag a Pen stroke outside the page margin and back in (stays one clamped stroke); drag an Eraser stroke out one page edge, around the outside, and back in the opposite edge (never slashes middle strokes; one `Ctrl+Z` restores both edges).
6. Draw a line, arrow, rectangle, circle, or triangle and hold still for ~360 ms: verify immediate alignment/symmetry/90° guides on snap, live handle drag (`Shift` for 15° / 1:1), and 2-step `Ctrl+Z` (snapped shape -> raw ink -> empty).
7. Test `M` (`4`) across `Round`, `Chisel`, and `Rectangle` tips, `Shift` straight-line lock, self-crossing loops (no overlap darkening), and `E` (`5`) across `Stroke`, `Object`, and `Pixel` slicing (especially perpendicular/diagonal `Rectangle` and `Chisel` cuts).
8. Test Persian keyboard layout shortcuts, `AltGr`, `Ctrl+Tab` per-tab isolation on `mixed-text.pdf`, and `Open Read-Only Copy`.

### Manual QA — Physical Stylus & Windows x64 (Deferred — Not Yet Tested)
- [ ] Physical stylus pressure curves/contrast, tilt capture, zero-pressure lift-off tail cutoff, disabled-highlighter-pressure respect, and inverted tail/barrel hover + contact eraser latching on Linux X11 (`XInput2`) and Windows Ink (`WM_POINTER*`).
- [ ] Real palm rejection with simultaneous stylus + touchscreen contact (Windows Ink `PT_TOUCH` and Linux X11 emulated primary touch, including checking for any X11 first-event touch-down race).
- [ ] Native Windows x64 build, DPI scaling (`100%`–`200%`), GPU compositing, and interactive visual QA.
