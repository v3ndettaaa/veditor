# VEditor Rust Desktop Rewrite — Phase 4 Neo UI & Ink Workspace

Baseline: `v11.3.0` (`1f6a29ab1129a979b3aff1b64bc31792c787b8f7`) · Targets: **Windows x64** and **Linux x86_64 (Wayland and X11)** · Shell: **Rust + GPUI** (offline, no Node, webview, or JS engine).

> **Platform focus:** Linux x86_64 (Wayland and X11) is the active development target. Native Windows x64 build/runtime checks and physical stylus hardware testing are deferred; see [docs/phase-4.md](docs/phase-4.md), [docs/phase-3.md](docs/phase-3.md), and [docs/phase-2-windows.md](docs/phase-2-windows.md).

## Product direction

- Launch in **Neo-Brutalist**. Start with Classic Brut in the system light or dark mode, with all 6 dual-mode Neo-Brutalist palettes (`Classic Brut`, `Matcha Tangerine`, `Carbon Slate`, `Blueprint Gold`, `Swiss Ink`, `Custom Accent`). Default Studio and the style switcher remain deferred.
- Use an English interface. Support Persian and mixed-direction text in documents, input fields, annotations, search and filenames.
- Write the application in Rust. Audit native dependencies before choosing the PDF and storage backends.

## Run the Phase 4 Neo UI & ink workspace

From the repository root, with a recent stable Rust toolchain and a graphical session:

```sh
cd rust
# Launch into the two-pane Neo-Brutalist Home Shelf
cargo run --release --locked
# Or open one or more PDFs directly in the Editor
cargo run --release --locked -- reference/ink.pdf reference/navigation.pdf
```

Pass one or more PDFs, or omit the arguments to start on the two-pane Neo-Brutalist Home Shelf. Select local files with **Ctrl+O**, **Import File**, the mint **+** header button, or drop them onto the window. Reopening an already-open canonical path activates its existing editable tab (even if read-only copies are open). On Linux, the system file picker requires a working desktop portal; command-line paths work independently of the picker. The Linux build uses GPUI's X11/Wayland backends and needs a working graphics driver. First build requires the Cargo dependencies.

On Wayland, Veditor listens for tablet-v2 tip contact, pressure, tilt and eraser events on its own surface. To diagnose a pen that moves but does not click, run `VEDITOR_TABLET_DEBUG=1 cargo run --release --locked -- reference/ink.pdf`. Look for device connection, proximity and tip down/up in the terminal. The diagnostic does not record positions or strokes. Use `VEDITOR_DISABLE_TABLET=1` to test compositor pointer emulation instead. Physical tablet verification is still pending.

**Save a copy before quitting.** The shelf, presets and editable history are session-only. Ctrl+Shift+S opens Save As. The first Ctrl+S asks for a new PDF filename and later saves update that copy. The source must remain available and unchanged until you finish. Export flattens drawing annotations into page graphics and renders text boxes as images. The exported PDF cannot restore editable objects or undo history.

| Task | Control |
| --- | --- |
| Home Shelf & Editor switching | Click the **veditor** brand emblem in the editor header to return to the two-pane Neo-Brutalist Home Shelf; click an open document card to return to the editor |
| Command Palette & Shortcuts | **Ctrl+K** opens the searchable Command Palette (`↑`/`↓`/`Enter`/`Esc`) with live shortcuts and custom presets; **?** opens the dynamic Keyboard Shortcuts modal; **Settings → Shortcuts** rebinds all 17 toolbar-slot, history, and tab shortcuts with conflict detection and Persian/non-Latin layout fallback |
| Appearance, Palettes & Icon Packs | Click the **Settings (⚙)** icon to switch among 6 dual-mode Neo-Brutalist palettes, 8 custom accents, System/Light/Dark mode, Comfortable/Compact density, JetBrains Mono / App number font, 6 toolbar icon packs, page drop shadows, reduced motion, and popover opening (`Double-Click` / `Single-Click`) |
| Tool Library, Custom Presets & Stacking | Click **+** on the toolbar (or **Settings → Toolbar → + Add Tool**) to toggle built-in tools (with Undo toast) or create unlimited independent custom preset slots (`Pen`, `Highlighter`, `Eraser`) with live previews, auto-rotating colors, color dots, and micro-badges. Drag tools to reorder (`Shift`+drag to stack) or use **Settings → Toolbar** to reorder, stack, and detach |
| Toolbar Profiles & JSON Import/Export | Click the **Layers** button on the left of the toolbar (or **Settings → Toolbar**) to create/clone, switch (activating Pan), rename, delete, export/import `.json` files, or copy/paste strictly validated version-1 profile JSON (preserving future-phase profile entries losslessly for round-trip export) |
| Move around | **H** (`1`) or **Space** (Toggle Pan / Hold Hand) and drag, scroll (`Shift+Wheel` for horizontal scroll), Page Up / Page Down, Home / End, or select a thumbnail |
| Tabs | Inline tab strip (`Auto` collapsing to dropdown when crowded) or `Always Dropdown`, mint **+** open button, drag tabs to reorder, right-click for tab menu (**Switch to Tab**, **Reveal in File Manager**, **Open Read-Only Copy**, tab bar mode, **Close Tab**, **Close Others**), middle-click or **Ctrl+W** to close, **Ctrl+Tab** / **Ctrl+Shift+Tab** and **Alt+[** / **Alt+]** to cycle |
| Page operations | Choose Merge, Extract or Crop above the thumbnails. Click the check-circle to select multiple pages. Use the selection bar to duplicate, rotate or omit pages from a new PDF. The dashed card appends a blank page. |
| Print | Ctrl+P opens a confirmation for the system default printer via `lp` on Linux. |
| 5-Tab Sidebar | Switch between **Thumbnails**, **Outline**, **Annotations** (`All`/`Ink`/`Shapes`/`Text` filters), **Search** (**Ctrl+F**, English & Persian), and clickable **History** timeline |
| Toolbar Docking & Edge Bar | Drag the toolbar grip handle (`⋮`) to snap to **Top** / **Bottom** / **Left** / **Right** (floating capsule or flush **Full Edge-Bar**), or drop freely in **Floating** mode |
| Read-only copy | Right-click a tab → **Open Read-Only Copy** to share the same loaded PDF without duplicating file bytes; navigation, zoom, tints, search and text selection remain independent while editing tools are blocked |
| Zoom & Page Settings (`^ %`) | Bottom-right **^ %** pill opens **Page settings** (`Single page` / `Two pages`, `Fit to page`/`width`/`height`, `Continuous scrolling` switch, 5 `Reading tints`, continuous zoom slider, `< 1 / N >` stepper, Select Text, Flush Cache, Render DPI, Prefetch Pages); plus **Ctrl++** / **Ctrl+-**, focal **Ctrl+Wheel**, pinch, and **0** / **Ctrl+0** |
| Links & Jump Back | Click a link with **H** active or use the **Outline** sidebar tab. **Alt+Left** or the floating yellow **Jump back** pill returns to the previous view |
| Fullscreen & Focus Mode | **F11** toggles OS fullscreen; **F** toggles distraction-free **Focus Mode** (hover the top screen edge to peek the header); click **⤢** in the header for the View & Focus menu (`Auto-hide Header`) |
| Pen & Draw-and-Hold | **P** (`3`) then drag on a page (editable tabs only). Click the active Pen button (or right-click it) for `Basic` / `Pressure` / `Calligraphy` modes, continuous Opacity & Stroke Size sliders, cursor tiles, swatches, and scrollable Phase 3 smoothing/pressure/Hold-to-Shape/palm controls. Use **[** / **]** to step size |
| Highlighter | **M** (`4`) then drag (dedicated layer beneath pen/shapes with zero self-overlap darkening and OKLCH light/dark tint calibration). Hold **Shift** for straight H/V highlights; click active Highlighter (or right-click) for `Round` / `Chisel` / `Rectangle` tips, continuous sliders, swatches, blend layer, and switches |
| Smart Eraser | **E** (`5`) then drag across strokes/shapes/text. Click active Eraser (or right-click) for **Stroke**, **Object**, or **Pixel** (exact geometric slicing) mode, continuous size slider, and cursor tiles. Each drag commits as one atomic undo step |
| Add text | **T** (`6`) then click the page (editable tabs only). Type or paste a single line of English or Persian. Click an existing box to edit it |
| Return to editor shortcuts | **Esc** leaves text editing or closes active overlays/modals; first click on the PDF dismisses an open popover without drawing (`NAV-10`) |
| Undo / redo | **Ctrl+Z** / **Ctrl+Shift+Z** or **Ctrl+Y** (editable tabs only, up to 150 steps per tab), bottom-left Undo/Redo capsule, or clickable **History** sidebar tab |

`AltGr` (`Ctrl+Alt`) and platform/Super chords are ignored by shortcut matching so international and Persian level-3 characters are not hijacked.

### Development commands

Run these commands from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked --release
cargo test --release --locked --test phase3_render_perf -- --nocapture
cargo test --release --locked --test phase3_ink -- --nocapture
bash scripts/check-tabs-x11.sh
bash scripts/check-phase3-x11.sh
bash scripts/check-phase4-x11.sh
cargo run --release --locked --example probe -- reference/ink.pdf
```

For reproducible headless Linux comparative benchmarking against the Electron baseline (kept separate from the Phase 0 browser numbers), see [bench/run_phase2_bench.sh](bench/run_phase2_bench.sh) and [the Phase 2 benchmark report](docs/phase-2-benchmark.md).

## Documentation

| Document | Scope |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | GPUI shell, module ownership boundaries, shared contracts, memory/threading rules, and open backend experiments |
| [docs/features.md](docs/features.md) | Feature parity inventory against `v11.3.0` — **0 / 102** full cross-platform checkboxes complete (Phase 2 & Phase 3 partial Linux progress tracked inline) |
| [docs/visual.md](docs/visual.md) | Layout metrics, typography, icons, reading tints, and Neo-Brutalist palette tokens (Default Studio deferred) |
| [docs/compatibility.md](docs/compatibility.md) | PDF round-trip contract (`VEditorState`, native ink, forms, formulas), atomic save rules, and profile migration |
| [docs/performance.md](docs/performance.md) | Web reference measurements, reproduction steps, and native comparison protocol for Phases 1–8 |
| [docs/phase-1.md](docs/phase-1.md) | Phase 1 read-only prototype plan: parallel work packages, dependency order, pass/fail acceptance, and pending native results |
| [docs/phase-2.md](docs/phase-2.md) | Phase 2 viewer architecture, advanced tabs, read-only views, large-file snapshot loading, grouped rendering, quality controls, and verification status |
| [docs/phase-2-windows.md](docs/phase-2-windows.md) | Windows x64 capability audit, GPUI/Windows risks, repeatable check script, and pre-release manual verification checklist |
| [docs/phase-3.md](docs/phase-3.md) | Phase 3 freehand pen, highlighter, smart eraser, draw-and-hold shapes, stylus/palm input, history, GPUI tradeoffs, and Linux QA status |
| [docs/phase-4.md](docs/phase-4.md) | Phase 4 Neo-Brutalist UI shell, Home Shelf, 6 palettes, 6 icon packs, Tool Library, custom presets, stacking, Toolbar Profiles (v1 JSON import/export), dynamic shortcuts, dockable/edge-bar toolbar, 5-tab sidebar, Page Settings, Command Palette, GPUI transitions, and Linux X11 visual QA results |

## Roadmap (Phases 0–8)

| Phase | Focus | Status |
| --- | --- | --- |
| **0 · Foundation** | Parity inventory (102 checks), architecture, visual/compatibility specs, reference captures, browser baseline | Complete |
| **1 · Prototype** | Read-only GPUI prototype: PDF open, scroll/zoom, in-memory pen, mixed Persian textbox, Neo sidebar & pen panel, backend benchmarks | [Runnable on Linux](docs/phase-1.md), validation in progress |
| **2 · Viewer** | Multi-tab workspace, read-only copies, tiled/grouped PDF viewer, large-file snapshots, DPI/prefetch controls, text selection, search, links, outline/thumbnails, reading tints, encrypted PDFs | [Linux milestone verified](docs/phase-2.md) (Windows validation deferred to pre-release) |
| **3 · Ink** | Full freehand pen (`Basic`/`Pressure`/`Calligraphy`), causal One-Euro smoothing, tiled CPU stroke raster cache, draw-and-hold shapes + live guides, dedicated highlighter layer, 3-mode smart eraser, stylus/palm rejection, 150-step sparse command history | [Linux milestone verified](docs/phase-3.md) (Wayland tablet-v2 bridge added after Phase 4 UI work, physical stylus & Windows validation pending) |
| **4 · Neo UI** | Full Neo-Brutalist UI shell (Home Shelf, 6 dual-mode palettes, 6 tool icon packs, densities, number font, Tool Library, custom preset slots, stacking/grouping, Toolbar Profiles with validated v1 JSON import/export, dynamic shortcuts, dockable & edge-bar toolbar, 5-tab sidebar, Page Settings, Command Palette, Settings, Focus Mode, GPUI transitions) | [Linux milestone verified](docs/phase-4.md) (Windows & physical stylus validation deferred; Phase 5 tools, Phase 6 disk persistence/library, and Phase 7 saving kept cleanly out of scope) |
| **5 · Tools** | Shapes, smart guides, virtual ruler, text/LaTeX/sticky/stamp/signature/measure annotations, selection & transform | Planned |
| **6 · Library & Settings** | Persistent shelf views, nested folders, multi-root local sync, Notebook Studio, persistent settings/profiles/shortcuts storage, profile migration | Planned |
| **7 · Saving / Export** | Incremental PDF writer, `VEditorState` & native annotation round-trip, atomic publication, Save As, flatten, print, AutoRecover | Planned |
| **8 · Optimization / Release** | Native perf parity on Windows/Linux (Wayland & X11), memory/cache tuning, packaging, and release verification | Planned |

## Reference Captures & Fixtures (`reference/`)

8 desktop web captures (`1366×850`) with bounding boxes in [layout.json](reference/layout.json), raw web timings in [measurements.json](reference/measurements.json), and test PDF fixtures ([ink.pdf](reference/ink.pdf), [navigation.pdf](reference/navigation.pdf), [locked.pdf](reference/locked.pdf), [mixed-text.pdf](reference/mixed-text.pdf)):

- **Active Neo-Brutalist Classic Brut targets (4):** [neo-brutalist-dark-shelf.png](reference/neo-brutalist-dark-shelf.png), [neo-brutalist-dark-pen.png](reference/neo-brutalist-dark-pen.png), [neo-brutalist-light-shelf.png](reference/neo-brutalist-light-shelf.png), [neo-brutalist-light-pen.png](reference/neo-brutalist-light-pen.png)
- **Deferred Default Studio reference (4):** [default-dark-shelf.png](reference/default-dark-shelf.png), [default-dark-pen.png](reference/default-dark-pen.png), [default-light-shelf.png](reference/default-light-shelf.png), [default-light-pen.png](reference/default-light-pen.png)

## Verification

- **Phase 0 web baseline (historical):** All 11 existing [appearance](../e2e/editor-appearance.e2e.mjs) and [Neo-Brutalist](../e2e/neo-brutalist-theme.e2e.mjs) tests passed on the reference web bundle, and the four capture sessions produced identical first-page bounds. The [six browser benchmark runs](docs/performance.md) measured median open times of 1,519 ms for 700 text pages and 1,468 ms for 256 scans.
- **Phase 1–4 native verification:** See [Phase 1 results](docs/phase-1.md#prototype-results), [Phase 2 status](docs/phase-2.md#verification-status), [Phase 3 status](docs/phase-3.md#verification-results-linux-x86_64), [Phase 4 status](docs/phase-4.md#verification-results-linux-x86_64) (including side-by-side X11 visual comparisons against `rust/reference/` under `rust/target/phase4-qa/`), and [Phase 2 Windows guide](docs/phase-2-windows.md) for Windows pre-release verification.
