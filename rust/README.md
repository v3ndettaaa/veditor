# VEditor Rust Desktop Rewrite — Phase 1 Prototype

Baseline: `v11.3.0` (`1f6a29ab1129a979b3aff1b64bc31792c787b8f7`) · Targets: **Windows x64** and **Linux x86_64 (Wayland and X11)** · Shell: **Rust + GPUI** (offline, no Node, webview, or JS engine).

## Product direction

- Launch in **Neo-Brutalist**. Start with Classic Brut in the system light or dark mode. Defer Default Studio and the style switcher.
- Use an English interface. Support Persian and mixed-direction text in documents, input fields, annotations, search and filenames.
- Write the application in Rust. Audit native dependencies before choosing the PDF and storage backends.

## Run the prototype

From the repository root, with a recent stable Rust toolchain and a graphical session:

```sh
cd rust
cargo run --release --locked -- reference/ink.pdf
```

Omit the PDF argument to start with an empty workspace. Open a local file with **Ctrl+O** or drop it onto the window. On Linux, the system file picker requires a working desktop portal. The command-line path works independently of the picker. The tested Linux build uses GPUI's X11/Wayland backends and needs a working graphics driver. First build requires the Cargo dependencies.

**Edits last only for this session.** The prototype opens one document at a time. It never writes annotations back to the PDF. Closing or replacing a modified document asks before discarding changes. There is no recovery after exit.

| Task | Control |
| --- | --- |
| Move around | **H** and drag, scroll, Page Up / Page Down, or select a thumbnail |
| Zoom | Ctrl + plus/minus, Ctrl + wheel, **0** to fit |
| Draw | **P** then drag on a page. Use the sliders button for ink color and width |
| Add text | **T** then click the page. Type or paste a single line of English or Persian. Click an existing box to edit it |
| Return to editor shortcuts | **Esc** leaves text editing or closes the pen panel |
| Undo / redo | Ctrl+Z / Ctrl+Shift+Z or Ctrl+Y. History covers strokes and whole text boxes, not individual keystrokes |

For development, run these commands from this directory:

```sh
cargo test --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo run --release --locked --example probe -- reference/ink.pdf
```

## Phase 0 Documentation

| Document | Scope |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | GPUI shell, module ownership boundaries, shared contracts, memory/threading rules, and open backend experiments |
| [docs/features.md](docs/features.md) | Feature parity inventory against `v11.3.0` — **0 / 102** checkboxes ported (all 102 currently unchecked `[ ]`) |
| [docs/visual.md](docs/visual.md) | Layout metrics, typography, icons, reading tints, and Neo-Brutalist palette tokens (Default Studio deferred) |
| [docs/compatibility.md](docs/compatibility.md) | PDF round-trip contract (`VEditorState`, native ink, forms, formulas), atomic save rules, and profile migration |
| [docs/performance.md](docs/performance.md) | Web reference measurements, reproduction steps, and native comparison protocol for Phases 1–8 |
| [docs/phase-1.md](docs/phase-1.md) | Phase 1 read-only prototype plan: parallel work packages, dependency order, pass/fail acceptance, and pending native results |

## Roadmap (Phases 0–8)

| Phase | Focus | Status |
| --- | --- | --- |
| **0 · Foundation** | Parity inventory (102 checks), architecture, visual/compatibility specs, reference captures, browser baseline | Complete |
| **1 · Prototype** | Read-only GPUI prototype: PDF open, scroll/zoom, in-memory pen, mixed Persian textbox, Neo sidebar & pen panel, backend benchmarks | [Runnable on Linux](docs/phase-1.md), validation in progress |
| **2 · Viewer** | Multi-tab workspace, full tiled PDF viewer, text selection, search, links, outline/thumbnails, reading tints, encrypted PDFs | Planned |
| **3 · Ink** | Full freehand pen, highlighter, eraser, stylus pressure/tilt/palm rejection, undo/redo history | Planned |
| **4 · Neo UI** | Full Neo-Brutalist Classic Brut chrome (light/dark, densities, icon packs, floating & edge-bar toolbars, popovers, command palette) | Planned |
| **5 · Tools** | Shapes, smart guides, virtual ruler, text/LaTeX/sticky/stamp/signature/measure annotations, selection & transform | Planned |
| **6 · Library & Settings** | Shelf views, nested folders, multi-root local sync, Notebook Studio, settings modal, shortcuts, toolbar profiles, profile migration | Planned |
| **7 · Saving / Export** | Incremental PDF writer, `VEditorState` & native annotation round-trip, atomic publication, Save As, flatten, print, AutoRecover | Planned |
| **8 · Optimization / Release** | Native perf parity on Windows/Linux (Wayland & X11), memory/cache tuning, packaging, and release verification | Planned |

## Reference Captures & Fixtures (`reference/`)

8 desktop web captures (`1366×850`) with bounding boxes in [layout.json](reference/layout.json), plus editable ink fixture [ink.pdf](reference/ink.pdf) and raw timings in [measurements.json](reference/measurements.json):

- **Active Neo-Brutalist Classic Brut targets (4):** [neo-brutalist-dark-shelf.png](reference/neo-brutalist-dark-shelf.png), [neo-brutalist-dark-pen.png](reference/neo-brutalist-dark-pen.png), [neo-brutalist-light-shelf.png](reference/neo-brutalist-light-shelf.png), [neo-brutalist-light-pen.png](reference/neo-brutalist-light-pen.png)
- **Deferred Default Studio reference (4):** [default-dark-shelf.png](reference/default-dark-shelf.png), [default-dark-pen.png](reference/default-dark-pen.png), [default-light-shelf.png](reference/default-light-shelf.png), [default-light-pen.png](reference/default-light-pen.png)

## Verification

All 11 existing [appearance](../e2e/editor-appearance.e2e.mjs) and [Neo-Brutalist](../e2e/neo-brutalist-theme.e2e.mjs) tests passed on the reference web bundle. The four capture sessions also produced identical first-page bounds.

The [six browser benchmark runs](docs/performance.md) measured median open times of 1,519 ms for 700 text pages and 1,468 ms for 256 scans. Native memory, pen latency and performance comparisons are pending. See [Phase 1 results](docs/phase-1.md#prototype-results) for the separate Rust CPU probe and desktop checks.
