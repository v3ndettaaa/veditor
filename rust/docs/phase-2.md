# Phase 2 — Desktop Viewer

> **Platform focus:** Linux x86_64 (Wayland and X11) is the active Phase 2 development target. Native Windows x64 build and runtime validation are intentionally deferred to pre-release; see [phase-2-windows.md](phase-2-windows.md).

## Reading workflow, tabs & read-only views

Run from `rust/` with `cargo run --release --locked -- reference/ink.pdf reference/navigation.pdf`. The viewer opens in **Continuous** layout fitted to the page. The **View & Page** popover next to the zoom controls switches layout (`Continuous`, `Single`, `Two-Page`), fit (`Width`, `Page`, `Height`), reading tint (`Normal`, `Sepia`, `Soft Cream`, `Soft Dark`, `OLED Dark`), **Render DPI**, **Prefetch Pages**, text selection mode, and cache flush. Reading tints apply to document tiles and sidebar thumbnails while ink strokes and text boxes stay on separate layers.

### Advanced tabs & path deduplication

- **Tab bar modes:** The header supports **Auto** mode (inline tab pills that collapse to a dropdown switcher when crowded: >4 tabs at ≥1360 px width, >3 tabs below 1360 px, or >1 tab below 880 px) and **Always Dropdown** mode.
- **Reordering & context menu:** Tabs can be reordered by drag-and-drop in both the inline strip and the dropdown list, closed via middle-click or `Ctrl+W`, and cycled with `Ctrl+Tab` / `Ctrl+Shift+Tab` and `Alt+[` / `Alt+]`. Right-clicking any tab opens a context menu with **Switch to Tab**, **Reveal in File Manager**, **Open Read-Only Copy**, **Auto Tab Bar / Always Use Dropdown**, **Close Tab**, and **Close Others**.
- **Canonical path deduplication:** Reopening an already-open path (resolved via `Path::canonicalize()`) activates the existing editable tab rather than duplicating it, even when one or more read-only copies of that file are open.
- **Close protection & error resilience:** Failed opens and cancelled password prompts leave the previous active tab intact. Closing a modified tab, choosing **Close Others** when other tabs have edits, or closing the window with modified tabs prompts before discarding changes. All edits remain in memory only; Phase 2 does not write back to PDFs.
- **International keyboard & BiDi safety:** `AltGr` (`Ctrl+Alt`) and platform/Super chords are never intercepted by editor shortcuts so level-3 characters on Persian and European layouts remain unblocked. Viewer shortcuts also fall back to standard Persian QWERTY physical key equivalents when the editor is focused without hijacking text entry, and dynamic user-controlled titles/snippets are wrapped in Unicode First-Strong Isolate (`U+2068`…`U+2069`).

### Read-only secondary views (lifecycle & limitations)

- **Shared PDF source:** Choosing **Open Read-Only Copy** creates a new tab referencing the same worker session (`source_id`) without duplicating the loaded PDF bytes or re-parsing the file. The worker retains the `Pdf` handle until the last referencing tab (editable or read-only) closes.
- **Independent viewing, blocked editing:** A read-only copy maintains its own page, scroll position, zoom, layout mode, and reading tint, and snapshots the source tab's current ink strokes and text-box strings (including Persian/mixed text) as non-interactive overlays. Editing actions (`Pen`, `Text`, pen panel/color/width, `Undo`, `Redo`, and edit commits) are blocked, the active tool is sanitized to `Hand` or `Select`, the toolbar's Pen, Pen Settings, and Text controls are visibly disabled with `not-allowed` mouse behavior (retaining Hand and Select), and closing a read-only tab never prompts for unsaved changes.
- **Snapshot semantics (matches v11.3.0):** Consistent with the reference v11.3.0 implementation (`openDocumentReadOnly`), a read-only copy takes a static snapshot of annotations at creation time rather than live-syncing later edits from the primary tab. Closing the original tab when it has unsaved edits always prompts before discarding.

### Viewport & zoom input

- Zoom spans `5%` to `800%` via `Ctrl++` / `Ctrl+-`, `0` / `Ctrl+0` (Fit Width), pinch-to-zoom, Hand double-click (toggles `200%` and Fit Width), and focal-anchored `Ctrl+Wheel`.
- `Ctrl+Wheel` distinguishes discrete line-mode mouse wheels (`±3 lines` → `1.15×`, clamped to `±2` notches per event) from smooth pixel-mode trackpads (`exp(clamp(y, -120, 120) * 0.004)`), avoiding oversized single-notch jumps.
- Single-page mode requires deliberate edge overscroll (40 px past the top/bottom edge) before flipping pages, while horizontal-dominant pans stay on the current page.

## Large-file loading, rendering & memory

### Large-file disk-backed snapshots (> 25 MiB)

Hayro requires a contiguous `&[u8]` byte slice rather than chunked range callbacks. `rust/src/pdf/source.rs` handles this in two tiers:

- **Files ≤ 25 MiB:** Read once into a single `try_reserve_exact`-sized `Vec<u8>` buffer with no duplicate copy.
- **Regular files > 25 MiB:** Copied into a process-private, immutable, disk-backed temporary snapshot and mapped strictly read-only (`memmap2::MmapOptions::no_probe_handle().map(...)`) with `MADV_RANDOM` on Unix so untouched pages are not eagerly pulled into RAM:
  - **Linux:** Created via `tempfile::tempfile_in` (`O_TMPFILE` or immediate `unlink`, mode `0600`) in a verified local non-tmpfs directory (`$XDG_CACHE_HOME/veditor/snapshots` or `~/.cache/veditor/snapshots`, then `/var/tmp`, then temp dir). `statfs` rejects RAM-backed (`tmpfs`, `ramfs`), network (`NFS`, `SMB`/`CIFS`, `9P`, `AFS`, `Ceph`), and `FUSE` filesystems and checks free-space headroom (16 MiB on same-filesystem CoW Btrfs/XFS/bcachefs, or file size + 64 MiB otherwise). The snapshot file descriptor is closed immediately after `mmap`, leaving no path or writable descriptor.
  - **Windows (unverified natively):** Uses `LOCALAPPDATA\veditor\snapshots` or temp dir with `CREATE_NEW`, exclusive `share_mode(0)`, and `FILE_FLAG_DELETE_ON_CLOSE` behind a `PAGE_READONLY` / `FILE_MAP_READ` mapping.
- **Safety, fallback & IO tradeoffs:** Because the user's original file is never memory-mapped directly, external edits, truncation, or deletion cannot cause `SIGBUS` or undefined behavior. If snapshot creation fails (e.g., tmpfs-only host, low disk space, or read-only directory), loading rewinds cleanly and falls back to a single `try_reserve_exact`-guarded in-memory buffer. **Tradeoff:** Opening a > 25 MiB PDF incurs a one-time local copy (or CoW reflink on Btrfs/XFS/bcachefs) and temporary disk usage for the duration of the open session in exchange for OS-paged random access without pinning the full file in anonymous heap RAM.

### Grouped rendering, tile cache & quality controls

- **Single worker & bounded session cache:** One worker thread owns open `Pdf` instances by session ID and reuses a `RenderSession` (`hayro::RenderCache` recycled on a 64-unit weighted budget with an 8-unit charge on scale changes, plus bounded `vello_cpu` scratch). The UI issues one work unit at a time; obsolete replies are discarded via `clear_gen` and `search_epoch`, and visible tile changes preempt in-flight background rasters or search batches.
- **Grouped tile rendering:** Missing tiles on the same `(page, scale)` are coalesced into `RasterBatch` requests (up to 6 visible tiles / 2 MP cluster, or 4 background tiles / 1 MP cluster). When a batch forms a compact cluster (`≤ 2048×2048`, `≤ 2 MP` / 8 MiB transient BGRA, fill ratio ≥ 75%), Hayro rasterizes the union region in one pass and slices individual 512×512 tile buffers, avoiding repeated page-stream interpretation and full-page scan re-decoding.
- **256 MiB tile cache & priority eviction:** Decoded BGRA tile bytes are capped at **256 MiB** (`LIMIT`) with priority-tiered LRU eviction (Tier 0: non-wanted off-screen/old scales → Tier 1: wanted prefetch/thumbnails → Tier 2: visible tiles, evictable only when inserting another visible tile). Stale zoom scales beyond 2 fallback scales per page are pruned, requested working sets are bounded to the 256 MiB cap (`Renderer::bound`), and evicted or flushed `RenderImage` handles are dropped from GPUI (`window.drop_image`). Switching tabs or changing tint/quality clears the tile cache and flushes the worker's `RenderSession`. This 256 MiB cap accounts for decoded tile buffers and excludes source file/mmap pages, parser allocations, GPU copies, and transient raster scratch.
- **Configurable DPI & prefetch:** The **View & Page** popover exposes **Render DPI** (`Auto` following the window display scale, or `72`, `150`, `300`, `600` DPI, clamped to `72..=600` and bounded by viewport `max_dpr`) and **Prefetch Pages** (`Off`, `1 pg` default, `3 pg`, `5 pg`), plus manual **Flush Cache**.

## Search, text selection, RTL, links & outline

- **Search & RTL normalization:** `Ctrl+F` debounces queries by 180 ms and scans up to 16 pages per worker batch (yielding after ~12 ms between pages) up to 10,000 matches, with generation/epoch cancellation. Search normalization folds case, whitespace, soft hyphens, common Latin ligatures, Arabic presentation-form lam-alef ligatures, and Arabic/Persian Kaf (`ك` → `ک`) and Yeh (`ي`/`ى` → `ی`). Matching also handles alef variants, `ة` → `ه`, `ئ` → `ی`, Arabic diacritics and optional half-spaces (ZWNJ). Copying preserves the original text.
- **Text selection:** Pressing `S` enables single-page drag selection with BiDi/RTL glyph ordering and page-rotation handling, copied with `Ctrl+C`. Both search and selection require a PDF text layer (no OCR).
- **Links & outline:** Embedded PDF outlines are extracted in pre-order (bounded against cyclic/malformed trees) with collapsible branches. Clicking internal links or outline entries pushes the prior view onto a 32-entry per-tab jump-back stack (`Alt+Left` / header Back button). External links are strictly restricted to `http`, `https`, and `mailto` and require user confirmation; PDF scripts and launch actions are never executed. Existing ink or text-box edits covering a link suppress link activation.

## Current commands

Run from `rust/`:

```sh
cargo run --release --locked -- reference/ink.pdf reference/navigation.pdf
cargo test --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --all --check
cargo run --release --locked --example probe -- reference/ink.pdf
```

Headless Linux comparative benchmarking (Electron `main` vs Rust release) is driven by [bench/run_phase2_bench.sh](../bench/run_phase2_bench.sh) following [performance.md](performance.md).

## Repeatable desktop checks (Linux)

1. Open `reference/ink.pdf` and `reference/navigation.pdf`, then reopen `reference/ink.pdf` via CLI/`Ctrl+O`/drop. Confirm canonical deduplication keeps two tabs. Draw a stroke, zoom, switch tabs, and return; verify position, zoom, ink, tint, and tool restore. Cancel the close prompt and confirm edits remain.
2. Open 5+ tabs (or switch tab bar mode to **Always Dropdown**), drag-reorder tabs, middle-click close, right-click → **Open Read-Only Copy**, and confirm the read-only copy scrolls/zooms independently, blocks Pen/Text/Undo/Redo, and keeps rendering even if the primary tab is closed.
3. In `reference/navigation.pdf`, click the internal link on page 1 with Hand (`H`), verify jump to page 2, press `Alt+Left` / Back to return, and expand/navigate the outline.
4. Search `page` with `Ctrl+F` (`Enter` / `Shift+Enter`, `Esc` to dismiss). In `reference/mixed-text.pdf`, search `سلام` and drag-select mixed Persian/Latin text with `S`, then copy (`Ctrl+C`) and verify logical order.
5. Open `reference/locked.pdf`: verify masked input, Show/Hide toggle, wrong-password retry without losing the previous tab, cancel cleanup, and unlock with `test123`.
6. Exercise Continuous / Single / Two-Page layouts, Fit Width / Page / Height, all 5 reading tints, Render DPI presets, Prefetch Pages presets, and **Flush Cache** on large fixtures (`scripts/pdf-fixture.mjs`).

## Verification status

### Historical checks (initial Phase 2 build)

Before the later Phase 2 additions (advanced tab bar/context menu, read-only secondary views, > 25 MiB disk-backed snapshots, grouped tile batching, configurable DPI/prefetch, and `Ctrl+Wheel`/`AltGr` fixes), the initial Phase 2 build was checked on Linux x86_64 (virtual X11 with software rendering plus a nested Wayland smoke test) across tab cycling, close cancellation, two-page search, clipboard selection, internal links/outline, layouts, Soft Dark tint, cache flush, `locked.pdf`, `mixed-text.pdf`, and the 700-page text / 256-page scan fixtures. That earlier build passed 75 unit tests at the time alongside `clippy`, `fmt`, and release build checks.

### Current verification & pending work

- **Linux verification** — 115 tests passed (112 library and 3 performance tests). Formatting, strict Clippy and the release build passed. [X11 checks](../scripts/check-tabs-x11.sh) on a virtual display covered tab operations, read-only copies, dirty-close protection, mixed Persian text, password retry and quality controls at 800×600. A live Persian keyboard layout and desktop file manager still need verification.
- **Performance** — The [benchmark report](phase-2-benchmark.md) compares an earlier optimized build with Electron using software rendering. Display defaults differed and some text runs overlapped compilation. Repeat on an idle system with matching views and hardware acceleration before drawing conclusions about interactive performance.
- **Windows x64 verification:** Native Windows build, runtime QA, and physical stylus checks are intentionally deferred to pre-release; see [phase-2-windows.md](phase-2-windows.md) for the host capability audit, Windows-specific risks, and manual checklist.
- **Deferred to later phases:** Complete Neo visual parity (Phase 4), full ink/highlighter/eraser/stylus pipeline (Phase 3), persisted user bookmarks, selection quick-actions and marquee zoom (Phases 4–6), and PDF save/export (Phase 7).

PDF text order and geometry are inferred from glyph positions and available Unicode mappings; complex multi-column layouts, arbitrary text angles, and mixed-direction runs can still need refinement. Selection is limited to one page, and link hit testing uses annotation rectangles.
