# Phase 1 — Read-Only GPUI Prototype

[Build and run](../README.md) · [Architecture](architecture.md) · [Visual](visual.md) · [Compatibility](compatibility.md) · [Performance](performance.md)

## Goal & Scope

Build a **read-only, in-memory** Rust/GPUI prototype under `rust/` targeting **Windows x64** and **Linux x86_64 (Wayland and X11)** to prove the highest-risk technical choices before widening the rewrite:

- Open a local PDF read-only (never mutate files on disk; `src/storage/` and PDF saving remain out of scope).
- Scroll and zoom tiled pages smoothly with scale reuse and bounded tile budgets.
- Draw in-memory pen strokes from native stylus/pointer input without duplicate mouse events.
- Edit a mixed English/Persian textbox with BiDi/RTL shaping, caret mapping, and clipboard order.
- Render Neo-Brutalist **Classic Brut** chrome (system light/dark, English LTR) with left sidebar and pinned pen panel.
- Benchmark candidate backends (PDF rasterizer, text shaping, native pen input) without assuming a pure-Rust dependency tree; record any native C/C++ dependency, license, binary size, and OS requirements.

## Parallel Work Packages & File Ownership

Ownership mirrors [architecture.md](architecture.md). Only `WP0` may touch `rust/Cargo.toml`, `rust/Cargo.lock`, `src/main.rs`, and cross-module contract types.

| WP | Module & Owned Paths | Responsibilities | Depends On |
| --- | --- | --- | --- |
| **WP0** | Integration · `rust/Cargo.toml`, `rust/Cargo.lock`, `src/main.rs`, `src/app/` | Bootstrap Cargo workspace (single bin + lib, pinned GPUI release pair, separate from `src-tauri/`), freeze shared contracts (`PageTransform`, `RenderRequest`, `PointerSample`, `Edit`), wire app shell, action dispatch, and cancellation | — |
| **WP1** | Document · `src/document/` | Pure-Rust in-memory session: stable page IDs, view state (zoom/scroll), in-memory ink strokes, textbox items, undo/redo revisioning, generation counters (no GPUI/FS/renderer handles) | WP0 |
| **WP2** | PDF · `src/pdf/` | Read-only immutable source loader, page enumeration, single-worker bounded tile renderer. Prototype **Hayro** first; evaluate **PDFium (`pdfium-render`)** on identical fixtures if fidelity, coverage, or throughput falls short, documenting native binary/license tradeoffs | WP0 |
| **WP3** | Viewer · `src/viewer/` | Viewport layout, `PageTransform` math (crop/rotation/DPI/zoom), visible & prefetch tile planner, LRU CPU/GPU budget tracker (initial test cap 256 MiB CPU / 256 MiB GPU), stale-generation rejection | WP0, WP1 |
| **WP4** | Devices & Drawing · `src/input/`, `src/ink/` | OS pointer/stylus adapter (Windows Ink, Wayland tablet, XInput2 where GPUI lacks pressure/tilt), contact/phase/pressure/tilt normalization, lost-capture cancel, hover/zero-pressure tail filtering, live preview + stroke commit geometry | WP0, WP1 |
| **WP5** | Content · `src/text/` | Mixed English/Persian textbox via GPUI `InputHandler` + `cosmic-text` (with bundled `Vazirmatn` fallback); grapheme navigation, BiDi visual hit testing, IME composition, logical clipboard order | WP0, WP1 |
| **WP6** | Interface · `src/ui/` | GPUI views and theme tokens for **Neo-Brutalist Classic Brut** (system light/dark, English LTR): header (`48px`), left sidebar (`304px`), viewport canvas with `2px` outer page outline (`< 1px` geometry delta), pinned pen panel (`320px`), dismiss-without-drawing overlay shield, GPU tile upload | WP0, WP2, WP3, WP4, WP5 |
| **WP7** | Verification & Benchmarks · `docs/phase-1.md` (results) | Execute pass/fail acceptance checks and [performance.md](performance.md) native protocol on Windows x64, Linux Wayland, and Linux X11; record backend decisions and native dep audit | WP2, WP6 |

## Dependency Order

```text
WP0 (Workspace & Contracts)
 ├──► WP1 (Document State)
 │     ├──► WP3 (Viewer & Tile Budget) ──┐
 │     ├──► WP4 (Input & Ink) ───────────┼──► WP6 (Neo-Brutalist GPUI Shell) ──► WP7 (Cross-OS QA & Benchmarks)
 │     └──► WP5 (Mixed Persian Text) ────┘                     ▲
 └──► WP2 (PDF Backend: Hayro vs PDFium) ──────────────────────┘
```

- **Stage 1:** `WP0` merges workspace manifest and frozen contract traits/structs.
- **Stage 2 (Parallel):** `WP1` and `WP2` start immediately; `WP3`, `WP4`, `WP5` run in parallel once `WP1` types land.
- **Stage 3:** `WP6` integrates `WP2`–`WP5` into the GPUI window and Neo-Brutalist Classic Brut UI.
- **Stage 4:** `WP7` runs acceptance tests and release-mode benchmarks across all three targets.

## Acceptance tests

Record hardware tests as pending when the relevant device is unavailable. Run on **Windows x64**, **Linux Wayland**, and **Linux X11** (test on copies; never mutate [ink.pdf](../reference/ink.pdf)):

| Area | Test Case | Pass Criterion | Fail Criterion |
| --- | --- | --- | --- |
| **Open PDF (Read-Only)** | Open [ink.pdf](../reference/ink.pdf), 700-page text fixture, and 256-page scan fixture ([pdf-fixture.mjs](../../scripts/pdf-fixture.mjs)) | First visible page renders accurately; `ink.pdf` shows 3 pages and 1 existing stroke without double-painting; source file SHA-256 unchanged on disk | Crash, blank/corrupted scan page, missing page count, duplicate stroke, or any disk write to source |
| **Scroll & Zoom** | Continuous scroll across 20+ pages and 12 zoom steps in/out (`50%`–`300%`) | Previous scale tiles remain visible during zoom until sharper tiles replace matching generation; CPU/GPU tile caches stay ≤ 256 MiB each; at 60 Hz p95 frame gap ≤ 20 ms, no stall > 50 ms | Blank flashes during zoom, stale tiles overwriting newer zoom, unbounded memory growth across 20 open/close cycles, or UI thread freeze |
| **In-Memory Pen Input** | Draw 10 s of strokes with stylus (and mouse fallback); trigger focus loss mid-stroke; click PDF while pen panel is open | Live ink renders independently of PDF decode (p95 input→submit < 16.7 ms); real pressure logged on a pressure-sensitive pen, tilt logged where supported; exactly 1 stroke committed on release; lost capture cancels cleanly; first click on PDF dismisses pen panel without drawing | Duplicate mouse stroke alongside stylus, lingering zero-pressure tail, stroke committed after lost capture, or ink drawn on popover dismiss |
| **Mixed Persian Textbox** | Create in-memory textbox and type `Note: سلام دنیا 2026 تست`; move caret with arrows; click middle of Persian word; copy/paste | Correct RTL ligatures via `Vazirmatn` fallback, proper BiDi run ordering, hit testing returns the expected grapheme boundary, clipboard preserves logical UTF-8 order, English UI labels remain LTR | Disconnected/reversed Persian glyphs, caret jumping to wrong visual side, garbled clipboard text, or UI chrome flipping RTL |
| **Neo Sidebar & Pen Panel** | Launch under system Dark and Light modes at `1366×850` (compare metrics to [layout.json](../reference/layout.json) and [neo-brutalist-dark-pen.png](../reference/neo-brutalist-dark-pen.png) / [neo-brutalist-light-pen.png](../reference/neo-brutalist-light-pen.png)) | Classic Brut palette follows OS light/dark; flat opaque surfaces (zero glass blur), `2px` ink borders, hard zero-blur offset shadows; header `48px`, sidebar `304px`, pinned pen panel `320px`; page box inner geometry shifts `< 1px` | Wrong palette/mode, blurred surfaces, clipped controls, broken English labels, or page coordinate shift ≥ 1px |

## Prototype results

The [standalone application](../src/app/mod.rs) builds in release mode on Arch Linux x86_64 with Rust 1.100.0. Run it using the [quick start](../README.md#run-the-prototype). The original application remains independent of this Cargo workspace.

- **Automated checks** — 37 tests passed. Formatting and Clippy with warnings denied passed across all targets in the Linux workspace. Tests include a direct comparison of cropped tiles with a full Hayro render, annotation appearance, failure to replace an open document, and mixed-script text layout.
- **X11** — Exercised the release binary at 1366×850 in Xvfb using software rendering. Checked the empty state, both Classic Brut palettes, pen panel dismissal, mouse drawing, undo and redo (identical drawn and restored captures), zoom, scrolling and page selection. Navigated to page 700 and back to 699. Scrolled the thumbnail grid separately. Advanced 20 pages in the scan fixture and performed six zoom steps in and six out.
- **Text** — A new box took keyboard focus on the first click. Pasted `Note: سلام دنیا 2026 تست`, cleared the external clipboard, selected all and copied back the same UTF-8 bytes. The font test checks the bundled Vazirmatn face. Single-line editing uses grapheme boundaries. Arrow keys follow the base paragraph direction, so visual movement at mixed run boundaries and platform IME behavior still need testing.
- **Wayland** — Launched the release binary with DISPLAY unset inside a nested Cage compositor and verified the sample page and sidebar. This only checks startup and rendering. Window-system performance and native tablet input are unverified.
- **Source integrity** — SHA-256 remained unchanged for all three inputs. The PDF worker holds the source bytes in memory and rasterizes one tile at a time. The LRU limits cached tile pixels to 256 MiB. This excludes the source file, parser data, transient buffers and GPU overhead. GPU residency is unmeasured.
- **Outstanding** — Windows build and runtime, physical stylus pressure and tilt, desktop file picker and drag/drop on each target, pixel alignment on fractional displays, matched native performance, and repeated-open memory behavior. No storage, saving or recovery has been implemented.

### Separate CPU probe

The [release example](../examples/probe.rs) used a 1062×802 viewport at scale 1 on an AMD Ryzen 5 5500U. One warm-up per PDF was followed by five measured runs. Times below are medians in milliseconds with min–max in parentheses. Each column measures a complete CPU workload. The first column includes reading the file, parsing it and rendering the initially visible tiles, including any visible part of the next page. Scroll and zoom re-render visible tiles without the interactive cache.

| Fixture | Open + initial tiles | Scroll through up to 20 pages | 12 zoom steps |
| --- | ---: | ---: | ---: |
| [Ink](../reference/ink.pdf), 3 pages | 6.45 (6.05–6.66) | 8.09 (7.70–9.37), 3 pages | 48.07 (47.02–48.84) |
| Generated text, 700 pages | 11.48 (10.76–11.66) | 58.89 (57.45–61.63) | 44.58 (42.87–46.16) |
| Generated scans, 256 pages | 197.01 (175.74–213.54) | 511.09 (458.62–517.00) | 349.76 (336.84–359.88) |

All three first pages contained non-white pixels. This probe excludes GPUI startup, texture upload, frame presentation and user input. It cannot establish frame rates or a speedup over the existing application. See the [fixture generator](../../scripts/pdf-fixture.mjs) and [comparison protocol](performance.md).

## Backend evidence and initial dependency audit

| Area | Selected for prototype | Decision and limitations |
| --- | --- | --- |
| PDF display | Hayro 0.10.0 (MIT or Apache-2.0) | Rust rasterization including existing annotation appearances. No PDFium binary is required. Broader PDF compatibility remains open. |
| Text | cosmic-text 0.19.0 (MIT or Apache-2.0) with GPUI input | Uses bundled [OFL font subsets](../assets/README.md). Latin and Persian editing avoid a host font scan. |
| Shell | gpui and gpui_platform 0.3.0 (Apache-2.0) | Linux graphics and fonts still use native OS libraries and drivers. The local optimized executable is about 51.8 MiB, excluding shared libraries. |
| Pen | x11rb 0.13.2 (MIT or Apache-2.0), Windows Ink system APIs | Pressure adapters are per-window. GPUI mouse events drive the stroke geometry. Wayland currently uses pointer fallback without native tablet pressure. |

The application source is Rust. The Linux build links to xkbcommon, xkbcommon-x11, XCB and runtime libraries. The GPUI dependency tree also includes Wayland bindings, FreeType and Fontconfig through the platform and font stack. A distribution license audit, Windows dependency check and packaging are still pending.

## Native Performance Comparison Template (Pending)

Follow the [native comparison protocol](performance.md): release builds only, identical fixture bytes, 1 warm-up + ≥ 5 alternating runs against `v11.3.0` (Tauri on Windows, Electron on Linux). Do not compare browser Playwright numbers ([measurements.json](../reference/measurements.json)) directly as native baselines.

### Environment Metadata

| Target | OS / Session | CPU / GPU / Driver | Display (Res / Scale / Hz) | Rust Prototype Commit | v11.3.0 Baseline Build |
| --- | --- | --- | --- | --- | --- |
| Windows x64 | Pending | Pending | Pending | Pending | v11.3.0 Tauri (Pending) |
| Linux Wayland | Pending | Pending | Pending | Pending | v11.3.0 Electron (Pending) |
| Linux X11 | Pending | Pending | Pending | Pending | v11.3.0 Electron (Pending) |

### Native results

Use one copy of the table for each fixture. Record median and range for each build. Separate unsupported cases from measurement failures. Compare against the [proposed targets](performance.md#proposed-thresholds-to-test).

| Metric | Windows x64 (Rust / v11.3.0) | Linux Wayland (Rust / v11.3.0) | Linux X11 (Rust / v11.3.0) |
| --- | --- | --- | --- |
| Cold launch → interactive (ms) | Pending | Pending | Pending |
| Open → first readable page (ms) | Pending | Pending | Pending |
| Scroll p95 / worst frame gap (ms) | Pending | Pending | Pending |
| Zoom 12-step p95 / worst gap (ms) | Pending | Pending | Pending |
| Pen 10 s input → submit p95 (ms) | Pending | Pending | Pending |
| Sidebar p95 / worst gap (ms) | Pending | Pending | Pending |
| Peak process memory (Private / PSS MiB) | Pending | Pending | Pending |
| After 20× open/close + 30 s (MiB) | Pending | Pending | Pending |
| GPU tile memory peak (MiB) | Pending | Pending | Pending |
