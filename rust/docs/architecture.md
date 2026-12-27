# Architecture decisions for the Rust desktop app

[Phase 0 index](../README.md) · Target Windows x64 and Linux x86_64 (Wayland and X11).

## What is decided

Write the application, UI and platform adapters in Rust. Use [GPUI and gpui_platform](https://gpui.rs/docs/installation/) for the native shell. Keep the existing Electron, Tauri and web builds available as independent reference implementations. The new executable should run offline without Node, a webview or a JS engine. The UI is English, left to right. Document and user text can be Persian or mixed. Make Neo-Brutalist the default and the only style in the first implementation. Start with Classic Brut and follow the system light or dark preference. Defer Default Studio and its style switcher. Keep colors and dimensions in theme tokens so the second style can be added later without changing input or PDF geometry.

This describes the language of the code we maintain. A fully Rust dependency tree is **unverified**. Record native dependencies, redistribution terms, package size and supported OS versions before selecting a backend. In particular [PDFium](https://pdfium.googlesource.com/pdfium/+/refs/heads/main/README.md) is C++ and [rusqlite](https://docs.rs/rusqlite/latest/rusqlite/) wraps SQLite. Neither is approved as a mandatory dependency here.

## Workspace and ownership

Start a separate Cargo workspace under `rust/` in phase 1. Use one binary and a library with the modules below. Split crates only for real isolation or independent test/build needs. Keep one compatible [GPUI release pair](https://gpui.rs/docs/reference/versioning/) in the workspace lockfile. Do not make the old Tauri manifest a workspace member.

| Owner and proposed path | Inputs and outputs | Boundary |
| --- | --- | --- |
| Integration · `src/main.rs`, `src/app/` | Wire services, open windows, dispatch actions, cancel jobs on close | Sole owner of Cargo files, module declarations and cross-module contracts |
| Document · `src/document/` | Page IDs, edits, selection, legacy layer metadata, history, dirty revision, read-only views | Pure Rust state transitions. No GPUI, filesystem or renderer handles |
| Viewer · `src/viewer/` | Viewport, page transforms, visible tiles, cache budget, pending work | Returns draw requests and hit tests in a shared coordinate system |
| PDF · `src/pdf/` | Open immutable source, enumerate pages, render tiles, extract text and links, plan writes | Confine parser and renderer types to adapters. Keep rendering independent of saving |
| Devices · `src/input/` | OS event streams to ordered contact, pressure, tilt, button and cancellation samples | Isolate Windows, Wayland and X11 details here |
| Drawing · `src/ink/` | Samples to live preview, committed strokes, eraser hits and export geometry | Same geometry for screen, history and PDF appearance |
| Content · `src/text/` | Text, selection, composition, shaped lines, caret mapping and font fallback | Mixed-direction user content independent of UI labels |
| Interface · `src/ui/` | GPUI views, theme tokens, icons, commands, focus, hit targets, GPU resources | No PDF parsing, file writes or blocking waits on the UI thread |
| Storage · `src/storage/` | Library records, snapshots, migration, revision checks and atomic publication | Single owner of destination writes and recovery decisions |

The app owns mutable sessions. Translate user actions into document commands. Persist an undo entry only on a committed operation. Workers take immutable snapshots and return results tagged with document ID, content revision and request generation. Reject stale results after close, replacement, undo, zoom or tab changes. Keep view generations separate from edit revisions so scrolling cannot invalidate a save.

### Contracts to agree before parallel edits

- `PageTransform` converts PDF user space ↔ crop-relative page points ↔ logical window pixels ↔ physical pixels. Account for crop origin, rotation, Y direction, zoom, scroll and display scale once. Preserve source coordinates across theme and DPI changes. Use stable page IDs across reorder, then translate to PDF indices on export.
- `RenderRequest` identifies document, page, source revision, crop, rotation, scale bucket, tile and render flags. A successful result includes pixel size, stride, pixel format and owned pixels. Cache unmodified page content separately from ink, selection, cursor and tint. Include baked effects in cache keys. Report unsupported pages and decode errors explicitly.
- `PointerSample` includes device and contact IDs, source kind, monotonic timestamp, position, phase, buttons, optional pressure and tilt. Missing pressure differs from measured zero. End or cancel a stroke on lost capture. Ignore hover and zero-pressure pen tails after contact. Route a dismissed popover's contact away from the document through release. See [input rules](../../src/input/input-helpers.ts) and [gesture tests](../../tests/input-gestures.node-test.ts).
- `Edit` and its inverse operate on a document revision. Group a gesture or markup placement as one undo step. Keep tool settings, selection, zoom and scroll per tab. Shared source data is immutable, including during asynchronous saves. Follow [DocumentSession](../../src/core/types.ts) and [tab tests](../../e2e/per-tab-tool-state.e2e.mjs).
- `SavePlan` captures mode, source and destination identities, expected disk revisions, snapshot revision and output options. Return a new verified revision or a typed conflict, unsupported operation, cancellation or I/O failure. See [compatibility](compatibility.md).

## Responsiveness and memory

1. Read metadata and the first visible page first. Use bounded work queues prioritizing visible tiles, adjacent pages, then thumbnails and background indexing. Cancel superseded work before decoding and before upload. Never queue a bitmap per page for a large book.
2. Reuse the previous scale during zoom. Replace only matching tiles when sharper pixels arrive. The UI owns GPU upload and presentation. Keep live ink independent of PDF rasterization. Repaint the affected area and commit one stroke on release.
3. Track CPU and GPU tile bytes separately, including in-flight buffers. Evict least recently used off-screen tiles first and trim inactive tabs. An initial experiment uses 256 MiB CPU and 256 MiB GPU tile limits across tabs. These are tunable test budgets, excluding the PDF source and other allocations. At 512 × 512 × 4 bytes a tile costs 1 MiB before padding. Under pressure shrink the prefetch window, then reduce preview resolution.
4. Start with one renderer worker and bounded channels. Profile before adding parallelism. [PDFium calls are serialized by the Rust wrapper](https://docs.rs/pdfium-render/latest/pdfium_render/). A larger thread pool alone does not improve that path. Evaluate Rayon for independent CPU work only when traces show a benefit.

## Choices that still need evidence

| Area | First experiment | Decision criterion |
| --- | --- | --- |
| PDF display | Exercise [Hayro](https://docs.rs/hayro/latest/hayro/) as a Rust CPU rasterizer. Compare [PDFium via pdfium-render](https://docs.rs/pdfium-render/latest/pdfium_render/) on identical inputs if fidelity, coverage or throughput falls short | Compare scans, embedded fonts, rotated crops, transparency, forms, password handling, annotations, text geometry and memory. A GPU UI alone does not accelerate PDF decoding. Document any native dependency tradeoff |
| PDF editing | Evaluate [lopdf](https://docs.rs/lopdf/latest/lopdf/struct.IncrementalDocument.html) against the round-trip cases | Verify original objects, revisions, appearances and memory use. A generic append API alone cannot ensure Veditor compatibility |
| Text | [GPUI input handler](https://docs.rs/gpui/latest/gpui/trait.InputHandler.html) with [cosmic-text](https://docs.rs/cosmic-text/latest/cosmic_text/) for user content. Add direct bidi processing only for measured gaps | Verify composition, grapheme navigation, logical clipboard order and visual hit testing. [GPUI RTL tracking](https://github.com/zed-industries/gpui/issues/36) makes a label-only demo insufficient |
| Pen | Instrument native pen events on each target. Try Windows Ink, Wayland tablet events and XInput2 where GPUI lacks data | [MousePressureEvent](https://docs.rs/gpui/latest/gpui/struct.MousePressureEvent.html) documents macOS trackpad force. Require actual stylus samples, no duplicate mouse strokes, and correct cancellation |
| Library | Prototype record transactions, migrations and crash recovery with a Rust store. Compare SQLite if needed | Recover interrupted writes, preserve old libraries and load lists without materializing all PDFs |
| LaTeX | Compare a Rust math renderer with [current vector export](../../src/core/latex-vector.ts) | Preserve selectable source, visual geometry and unsupported expressions. Never silently erase a formula |

No backend is proven by this document. Record the versions, test corpus, measurements and failures in the [phase 1 report](phase-1.md) before widening the implementation.
