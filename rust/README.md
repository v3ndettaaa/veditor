# VEditor Rust Desktop Rewrite — Phase 3 Ink & Viewer

Baseline: `v11.3.0` (`1f6a29ab1129a979b3aff1b64bc31792c787b8f7`) · Targets: **Windows x64** and **Linux x86_64 (Wayland and X11)** · Shell: **Rust + GPUI** (offline, no Node, webview, or JS engine).

> **Platform focus:** Linux x86_64 (Wayland and X11) is the active development target. Native Windows x64 build/runtime checks and physical stylus hardware testing are deferred; see [docs/phase-3.md](docs/phase-3.md) and [docs/phase-2-windows.md](docs/phase-2-windows.md).

## Product direction

- Launch in **Neo-Brutalist**. Start with Classic Brut in the system light or dark mode. Defer Default Studio and the style switcher.
- Use an English interface. Support Persian and mixed-direction text in documents, input fields, annotations, search and filenames.
- Write the application in Rust. Audit native dependencies before choosing the PDF and storage backends.

## Run the Phase 3 viewer & ink workspace

From the repository root, with a recent stable Rust toolchain and a graphical session:

```sh
cd rust
cargo run --release --locked -- reference/ink.pdf reference/navigation.pdf
```

Pass one or more PDFs, or omit the arguments for an empty workspace. Select local files with **Ctrl+O** or drop them onto the window. Reopening an already-open canonical path activates its existing editable tab (even if read-only copies are open). On Linux, the system file picker requires a working desktop portal; command-line paths work independently of the picker. The Linux build uses GPUI's X11/Wayland backends and needs a working graphics driver. First build requires the Cargo dependencies.

**Edits last only for this session.** Each tab keeps its own page position, zoom, layout, tool, tint and in-memory edits. The viewer never writes annotations back to the PDF. Closing a modified tab, choosing **Close Others** with modified tabs, or closing a window with modified tabs prompts before discarding changes. There is no recovery after exit.

| Task | Control |
| --- | --- |
| Move around | **H** (`1`) or **Space** (Toggle Pan / Hold Hand) and drag, scroll (`Shift+Wheel` for horizontal scroll), Page Up / Page Down, Home / End, or select a thumbnail |
| Tabs | Inline tab strip (`Auto` collapsing to dropdown when crowded) or `Always Dropdown`, drag tabs to reorder, right-click for tab menu (**Switch to Tab**, **Reveal in File Manager**, **Open Read-Only Copy**, tab bar mode, **Close Tab**, **Close Others**), middle-click or **Ctrl+W** to close, **Ctrl+Tab** / **Ctrl+Shift+Tab** and **Alt+[** / **Alt+]** to cycle |
| Read-only copy | Right-click a tab → **Open Read-Only Copy** to share the same loaded PDF without duplicating file bytes; navigation, zoom, tints, search and text selection remain independent while editing tools are blocked |
| Zoom | **Ctrl++** / **Ctrl+-**, focal-anchored **Ctrl+Wheel** (normalized across mouse notches and trackpads), pinch-to-zoom, **0** / **Ctrl+0** for Fit Width, double-click in Hand mode to toggle 200% and Fit Width |
| View & Page menu (by zoom controls) | Continuous / Single / Two-Page layout, Fit Width / Page / Height, 5 reading tints, **Render DPI** (`Auto`, `72`, `150`, `300`, `600`), **Prefetch Pages** (`Off`, `1 pg`, `3 pg`, `5 pg`), Select PDF Text, and Flush Render Cache |
| Search | **Ctrl+F**, type a query, **Enter** / **Shift+Enter** or choose a result, **Esc** to dismiss |
| Select PDF text | **S**, drag across text on one page, then **Ctrl+C** |
| Links and outline | Click a link with **H** active or open the header outline. **Alt+Left** or the header Back button returns to the previous view |
| Fullscreen | **F11** |
| Pen & Draw-and-Hold | **P** (`3`) then drag on a page (editable tabs only). Click the active Pen button or sliders icon for `Basic` / `Pressure` / `Calligraphy` modes (per-mode width & opacity), smoothing (`One-Euro`), pressure curve/contrast, mouse velocity pressure, color, cursor, and **Hold to Shape** (~360 ms hold snaps line/arrow/rect/ellipse/polygon with live adjustment guides and 2-step undo). Use **[** / **]** to step size |
| Highlighter | **M** (`4`) then drag (renders on a dedicated layer beneath pen/shapes with zero self-overlap darkening and OKLCH light/dark tint calibration). Hold **Shift** for straight H/V highlights; open options for `Round` / `Chisel` / `Rectangle` tips, blend layer, pressure, opacity, and cursor |
| Smart Eraser | **E** (`5`) then drag across strokes/shapes/text. Open options to switch **Stroke**, **Object**, or **Pixel** (exact geometric slicing) mode, size, and cursor. Each drag commits as one atomic undo step |
| Add text | **T** (`6`) then click the page (editable tabs only). Type or paste a single line of English or Persian. Click an existing box to edit it |
| Return to editor shortcuts | **Esc** leaves text editing or closes active overlays/panels; first click on the PDF dismisses an open popover without drawing |
| Undo / redo | **Ctrl+Z** / **Ctrl+Shift+Z** or **Ctrl+Y** (editable tabs only, up to 150 steps per tab). Covers strokes, two-step draw-and-hold shapes, single-gesture eraser drags, and text boxes |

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

## Roadmap (Phases 0–8)

| Phase | Focus | Status |
| --- | --- | --- |
| **0 · Foundation** | Parity inventory (102 checks), architecture, visual/compatibility specs, reference captures, browser baseline | Complete |
| **1 · Prototype** | Read-only GPUI prototype: PDF open, scroll/zoom, in-memory pen, mixed Persian textbox, Neo sidebar & pen panel, backend benchmarks | [Runnable on Linux](docs/phase-1.md), validation in progress |
| **2 · Viewer** | Multi-tab workspace, read-only copies, tiled/grouped PDF viewer, large-file snapshots, DPI/prefetch controls, text selection, search, links, outline/thumbnails, reading tints, encrypted PDFs | [Linux milestone verified](docs/phase-2.md) (Windows validation deferred to pre-release) |
| **3 · Ink** | Full freehand pen (`Basic`/`Pressure`/`Calligraphy`), causal One-Euro smoothing, tiled CPU stroke raster cache, draw-and-hold shapes + live guides, dedicated highlighter layer, 3-mode smart eraser, stylus/palm rejection, 150-step sparse command history | [Linux milestone verified](docs/phase-3.md) (Wayland tablet fallback, physical stylus & Windows validation deferred) |
| **4 · Neo UI** | Full Neo-Brutalist Classic Brut chrome (light/dark, densities, icon packs, floating & edge-bar toolbars, popovers, command palette) | Planned |
| **5 · Tools** | Shapes, smart guides, virtual ruler, text/LaTeX/sticky/stamp/signature/measure annotations, selection & transform | Planned |
| **6 · Library & Settings** | Shelf views, nested folders, multi-root local sync, Notebook Studio, settings modal, shortcuts, toolbar profiles, profile migration | Planned |
| **7 · Saving / Export** | Incremental PDF writer, `VEditorState` & native annotation round-trip, atomic publication, Save As, flatten, print, AutoRecover | Planned |
| **8 · Optimization / Release** | Native perf parity on Windows/Linux (Wayland & X11), memory/cache tuning, packaging, and release verification | Planned |

## Reference Captures & Fixtures (`reference/`)

8 desktop web captures (`1366×850`) with bounding boxes in [layout.json](reference/layout.json), raw web timings in [measurements.json](reference/measurements.json), and test PDF fixtures ([ink.pdf](reference/ink.pdf), [navigation.pdf](reference/navigation.pdf), [locked.pdf](reference/locked.pdf), [mixed-text.pdf](reference/mixed-text.pdf)):

- **Active Neo-Brutalist Classic Brut targets (4):** [neo-brutalist-dark-shelf.png](reference/neo-brutalist-dark-shelf.png), [neo-brutalist-dark-pen.png](reference/neo-brutalist-dark-pen.png), [neo-brutalist-light-shelf.png](reference/neo-brutalist-light-shelf.png), [neo-brutalist-light-pen.png](reference/neo-brutalist-light-pen.png)
- **Deferred Default Studio reference (4):** [default-dark-shelf.png](reference/default-dark-shelf.png), [default-dark-pen.png](reference/default-dark-pen.png), [default-light-shelf.png](reference/default-light-shelf.png), [default-light-pen.png](reference/default-light-pen.png)

## Verification

- **Phase 0 web baseline (historical):** All 11 existing [appearance](../e2e/editor-appearance.e2e.mjs) and [Neo-Brutalist](../e2e/neo-brutalist-theme.e2e.mjs) tests passed on the reference web bundle, and the four capture sessions produced identical first-page bounds. The [six browser benchmark runs](docs/performance.md) measured median open times of 1,519 ms for 700 text pages and 1,468 ms for 256 scans.
- **Phase 1–3 native verification:** See [Phase 1 results](docs/phase-1.md#prototype-results) for the separate Rust CPU probe and initial desktop checks, [Phase 2 status](docs/phase-2.md#verification-status) for Linux Phase 2 checks, [Phase 3 status](docs/phase-3.md#verification-results-linux-x86_64) for Linux ink/highlighter/eraser/X11 pixel assertions and CPU-only rendering/erase timings (Wayland uses fallback without `wp_tablet_v2`; physical stylus hardware & Windows x64 unverified), and [Phase 2 Windows guide](docs/phase-2-windows.md) for Windows pre-release verification.
