# Phase 4 — Neo-Brutalist UI Shell, Toolbar Profiles, Customization & Workspace Chrome

> **Platform & hardware status:** Linux x86_64 (X11 verified under headless Xvfb + software Vulkan `llvmpipe`) is the active Phase 4 target. **Native Windows x64 runtime checks and physical stylus/digitizer hardware testing remain deliberately deferred** past Phase 4 (see [phase-3.md](phase-3.md) and [phase-2-windows.md](phase-2-windows.md)).

## Scope & Product Policy

The Rust and GPUI interface targets the Neo-Brutalist layout in `1f6a29a`. Classic Brut follows the system light or dark appearance. Press Ctrl+Shift+L to change it. The application chrome is English. Text fields accept Persian content.

### Current parity and limits

- Home supports categories and subfolders, search, sorting, starred documents, trash and restore. The shelf is session-only. Trash never removes the original file.
- The + menu opens notebook creation, PDF import, category creation or the sample PDF. New notebooks use temporary files that are removed when the app exits. Use Save As to keep a PDF copy. The shelf itself is temporary.
- Rectangle, ellipse, line, arrow and regular polygon tools use page coordinates and support undo, redo and erasing. Click an active shape again or right-click it to adjust stroke width, color and polygon sides. Shape preset editing, arbitrary polygon vertices and fill styling remain pending.
- The editor still lacks several tools, advanced export options and page operations from the reference. Screenshot tests check particular regions and interactions. They do not establish complete visual or behavioral parity.

### Module & Asset Map

| Path | Responsibility |
| --- | --- |
| `assets/app-logo.png` | Authentic 128×128 Veditor brand emblem framed inside the cyan inset Neo badge (`neo_logo_badge`) |
| `assets/{Jakarta-400,500,600,700,Mono-400,600,700,Vazirmatn-400,700}.ttf` | Bundled offline multi-weight Fontsource TTFs (`Plus Jakarta Sans`, `JetBrains Mono`, `Vazirmatn`) |
| `src/ui/icons/*.svg`, `src/ui/icons/packs/*.svg`, `src/ui/icons/LICENSE` | 94 Neo-Brutalist chrome/mode/cursor/tip SVGs (including `layers`, `upload`, `copy`, `pin`, `rotate`) + 24 tool-pack SVGs (`Lucide`, `Phosphor`, `Material Symbols`, `Tabler`) with full license attribution |
| `src/app/toolbar_state.rs` | Zero-dependency strict RFC 8259 JSON parser/formatter, `CustomToolbarSlot` & `SlotPreset` (`Pen`/`Highlighter`/`Eraser`/`Preserved`), auto-rotating preset colors, `normalize_toolbar_groups` & `move_toolbar_group` (`TBR-03`), `ToolbarProfile` version-1 JSON import/export (`<= 1 MB`, `pan` alias, strict range/schema checks, collision suffixing, lossless preservation of unsupported legacy tools/slots/groups), and `ToolbarProfileManager` CRUD + hide-undo (`TBR-02`, `TBR-04`) |
| `src/app/shortcuts.rs` | 17 rebindable `ShortcutAction` bindings (`undo`, `redo`, `redoAlt`, `tool1`..`tool12`, `prevTab`, `nextTab`), strict conflict checking, multi-clear, reset, `AltGr`/Super protection, and non-Latin layout fallback (full Persian ISIRI-9147, Arabic-Indic digits, Cyrillic, Greek) (`TBR-05`, `BIDI-06`) |
| `src/ui/theme.rs` | `ThemeMode` (`System`/`Light`/`Dark`), all 6 dual-mode `NeoPalette` definitions (`classic`, `matcha`, `carbon`, `cobalt`, `paper`, `custom` + 8 `ACCENT_PRESETS`), `UiDensity` (`Comfortable`/`Compact`), `NumberFont` (`Mono`/`App`), `ToolIconStyle` (6 packs), `ToolbarDock`, `ToolbarPopoverTrigger` (`DoubleClick`/`SingleClick`), `neo_logo_badge`, crisp `2×2` dot-grid `backdrop_for(...)`, and double-plate hard zero-blur shadows |
| `src/ui/widgets.rs` | Continuous click/drag `neo_slider`, GPUI `AnimationExt::with_animation` transitions (`with_nb_entrance`, `neo_switch_animated`) honoring `reduced_motion`, raised `neo_kbd` keycap, and zero-click-through `modal_backdrop` |
| `src/ui/shelf.rs` | Two-pane Neo-Brutalist Home Shelf (`268px` collapsible sidebar, `58px` stage bar with centered `20px` Bold `Home` heading, cyan inset logo badge, `#shelf-settings-btn` at `[1304, 11, 34, 34]`, `#shelf-import-file-btn` at `[825, 82, 505, 62]`, 2×2 real-session chromatic tiles with active inset surface ring, green `Templates` banner, collapsible `Recents`, Grid/List views, inline search filter, responsive `800×600` layout) |
| `src/output.rs`, `src/app/files.rs`, `src/ui/files.rs` | PDF writer, page operations, output dialogs and print confirmation |
| `src/ui/header.rs` | Faithful `48px` (`40px` compact) Editor Header with cyan inset `veditor` Home emblem, cyan active tab with framed PDF icon, rose close hover, mint `+` add-tab button, compact multi-tab dropdown & drag-reorder, `Read-Only` badge, Save, Save As, Print, command palette, fullscreen and settings controls, and auto-hide peek overlay |
| `src/ui/sidebar.rs` | `304px` 5-tab Neo-Brutalist sidebar (`Thumbnails`, `Outline`, `Annotations`, `Search`, `History`) with recessed segmented tab rail, yellow active tab, yellow count pill, thumbnail cards, multi-page selection, merge, extraction, crop, duplication, deletion, rotation, blank page creation and session bookmarks, collapsible outline tree, category-filtered annotations list, integrated Persian/English search tab, and clickable undo/redo timeline |
| `src/ui/toolbar.rs` | Dynamic profile-driven toolbar with `[Layers]` Profiles trigger & anchored Profiles popover, pinned `Hand`/`Select`, horizontally/vertically scrollable favorites strip (safe at `800×600`), custom preset slots (tinted icon, bordered color dot, cyan/surface micro-badge, corner chevron), drag-to-reorder & `Shift`+drag-to-stack, stack chevron + anchored `Stacked Tools` popover with Detach, `[+]` Tool Library button, 8-zone magnetic docking & flush Full Edge-Bar, and anchored `320px` Pen / Highlighter / Eraser popovers with crisp vector anchor notch (`.gn-popover-arrow`), subtle section dividers, concentric circular active swatch ring, inset active tile rings, and custom-slot `Edit`/`Hide` pills |
| `src/ui/capsules.rs` | Bottom-left Undo/Redo capsule + floating yellow `Jump back` pill + bottom-right `^ %` trigger pill with collision-free offsets around `Bottom`/`Left`/`Right` floating & edge-bar toolbars |
| `src/ui/view_menu.rs` | Animated `284px` `Page settings` popover (`Reset` + `×`, connected `Single page`/`Two pages`, connected `Fit to page`/`Fit to width`/`Fit to height`, animated `Continuous scrolling` switch, 5-swatch `Reading tint` tray, continuous Zoom slider, `< 1 / N >` stepper, Select Text, Flush Cache, Render DPI, Prefetch Pages — fits unclipped at `800×600`) |
| `src/ui/modals.rs` | Tool Library modal (`+` & Settings → Toolbar), Custom Preset Slot Editor modal with live vector previews, Import Profile JSON modal with clipboard paste & inline validation errors, Command Palette (`Ctrl+K`) with dynamic toolbar/slot shortcuts, live Keyboard Shortcuts modal (`?`), split-rail Settings modal (Appearance, full Toolbar Profiles & Stack Composer, Pen & Input, Viewer, interactive Shortcuts Rebinding with conflict banners, clean About), Fullscreen/Focus menu, Neo-Brutalist Password & Confirm dialogs, Loading overlay, and animated Toast banner with `Undo` hide restoration |
| `src/app/{commands,mod,viewport,reading,panels,tabs}.rs` | Dynamic Command Palette registry, native OS file dialogs for profile `.json` import/export, per-tab `active_slot_id` & `builtin_ink` isolation, toolbar magnetic drop-zone & float clamping math, Focus Mode (`F`), top-edge header hover peek, 5-tab sidebar snapshots, clickable `History::jump_to_step`, and dark-aware `TextBoxStyle::Field` |

## Build, Test & Visual QA Commands

Run all commands from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked --release
bash scripts/check-tabs-x11.sh
bash scripts/check-phase3-x11.sh
bash scripts/check-phase4-x11.sh
```

## Verification Results (Linux x86_64)

- **Formatting & linting:** `cargo fmt --all --check` and `cargo clippy --locked --all-targets -- -D warnings` passed with 0 warnings.
- **Automated unit & integration tests (`cargo test --locked --all-targets`):** **215 passed, 0 failed, 1 desktop test run separately**
  - `185` library unit/integration tests (`src/lib.rs`, including Toolbar Profiles CRUD, strict version-1 JSON import/export, oversized/malformed/unknown-key/range rejection without active profile mutation, lossless round-trip preservation of future Phase 5 tools/slots/groups, custom slot color rotation & ink isolation, toolbar stacking/grouping/detaching, 17-action dynamic shortcut rebinding/conflict checks/multi-clear/reset, full Persian/Arabic/Cyrillic/Greek layout fallback & `AltGr` guard, all 6 dual-mode palettes, density metrics, number font, command palette filtering, 8-zone toolbar docking/float clamping, capsule collision offsets, popover scrollbar math, history timeline jump-to-step, and `NAV-10` overlay gating)
  - `3` Phase 2 performance/snapshot tests (`tests/phase2_perf.rs`)
  - `5` Phase 3 eraser/history tests (`tests/phase3_eraser.rs`)
  - `11` Phase 3 ink/highlighter/hold-shape tests (`tests/phase3_ink.rs`)
  - `6` Phase 3 input/palm rejection tests (`tests/phase3_input.rs`)
  - `5` Phase 3 tiled rendering/perf tests (`tests/phase3_render_perf.rs`)
- **Release build:** `cargo build --locked --release` succeeded cleanly.
- **Headless Linux X11 visual & behavioral regressions (fresh release binary under Xvfb + `llvmpipe`):**
  - `scripts/check-phase4-x11.sh`: **31 original checks, 10 shape draw and undo checks, and 6 page and dialog checks** (`PHASE4_X11_QA_OK`), covering 4 sessions with screenshots, matched & multi-tab side-by-side reference comparisons, and `metrics_report.json` saved under `rust/target/phase4-qa/`:
    - Exact RGB parity (`0` channel delta) for Classic Brut Light/Dark shelf & editor backdrops (`#4e7d9e`, `#244f6f`, `#4c7896`, `#1f4562`), surfaces (`#f2efe6`, `#474f61`), live Matcha Tangerine palette switch (`#517a66`), and verified cyan inset logo framing (`503 px`).
    - Exact `layout.json` geometry parity (`0 px` delta): `#shelf-settings-btn` left `1304 px`, `#shelf-import-file-btn` `[825, w=505]`, `#app-header` height `48 px` (comfortable) / `40 px` (compact), `#app-sidebar` width `304 px`, `.gn-popover` width `320 px` (`526 px` desktop cap with crisp vector anchor notch).
    - **Matched-state single-tab Fit-Page comparisons** (`compare_matched_editor_pen_light.png`, `compare_matched_editor_pen_dark.png`) alongside preserved multi-tab & shelf comparisons.
    - **End-to-end X11 toolbar customization & profiles checks:** opening Tool Library (`+`), `NAV-10` backdrop dismissal, creating custom Red Pen preset (`Red Note`) via Slot Editor, drawing independent Red vs built-in Indigo strokes via dynamic positional shortcuts (`3`/`4`) with non-blocking toasts, cloning `"Review"` profile, verifying exported v1 JSON, rejecting malformed/unsupported-version JSON with inline rose error banner without mutating active profile, importing colliding `"Review"` legacy v1 JSON with future `rectangle`/`slot_rect_1` -> auto-suffixed `"Review (2)"` + zero dead buttons + verified lossless re-export of `rectangle`/`slot_rect_1`, opening stacked `[Pen, Highlighter]` group menu popover, triggering Settings → Shortcuts conflict rejection banner, and verifying `800×600` custom-toolbar viewport framing.
  - `scripts/check-tabs-x11.sh`: **PASSED** (`REPRO_TAB_QA_OK`).
  - `scripts/check-phase3-x11.sh`: **36 / 36 assertions PASSED** (`PHASE3_X11_QA_OK`).

### Saved Visual QA Artifacts (`rust/target/phase4-qa/`)

- Side-by-side reference comparisons (original + matched-state single-tab):
  - `compare_shelf_light.png` (`G02` vs `01_shelf_light_1366x850.png`)
  - `compare_shelf_dark.png` (`G01` vs `02_shelf_dark_1366x850.png`)
  - `compare_editor_pen_light.png` (`G04` vs `03_editor_pen_light_1366x850.png`)
  - `compare_editor_pen_dark.png` (`G03` vs `04_editor_pen_dark_1366x850.png`)
  - `compare_matched_editor_pen_light.png` (`G04` vs single-tab Fit-Page `19_matched_editor_pen_light_1366x850.png`)
  - `compare_matched_editor_pen_dark.png` (`G03` vs single-tab Fit-Page `20_matched_editor_pen_dark_1366x850.png`)
- Feature, interaction & responsive captures:
  - `05_page_settings_light_1366x850.png` .. `18_focus_mode.png`
  - `21_tool_library_modal.png`, `22_slot_editor_modal.png`, `22b_custom_slot_vs_builtin_ink.png`, `23_profiles_popover.png`, `24_import_json_invalid.png`, `25_profiles_after_import_collision.png`, `26_settings_toolbar_stacked.png`, `27_group_stack_menu.png`, `28_settings_shortcuts_conflict.png`, `29_800x600_custom_toolbar.png`
- Quantitative report: `metrics_report.json`

## Remaining Gaps & Deferred Items

1. **Tools**. The toolbar supports Hand, Select, Pen, Highlighter, Eraser, Rectangle, Ellipse, Line, Arrow, Polygon and Text. Custom presets are editable for Pen, Highlighter and Eraser. LaTeX, sticky notes, stamps, signatures, measurements, additional selection modes and the full custom color picker remain pending.
2. **Settings & profile disk persistence (`Phase 6`, `DSK-05`):** Appearance, palette, density, number-font, icon-pack, dock/edge-bar, toolbar profiles, custom preset slots, groups, and custom shortcuts apply live across all tabs in the session, and profiles support explicit `.json` file/clipboard export & import. Automatic disk persistence across app restarts, persistent library folders, and the full Notebook Studio remain Phase 6 scope.
3. **PDF output**. Save and Save As produce independent PDF copies using lopdf. The first save requires a new destination. Subsequent saves replace the tab’s saved copy after checking its modification time. The original file remains the basis of the editable session. Ink and shapes are vector overlays, and text uses a bitmap mask. Merge appends pages but does not merge document-level features such as forms and bookmarks. Crop changes the visible box and is unsuitable for redaction. Encrypted PDF export, editable round trips and Windows printing remain pending. Print uses the Linux default printer via `lp` after confirmation.
4. **Custom frameless window titlebar (`NAV-13`):** Native OS window decorations remain active for cross-platform GPUI stability; custom frameless Minimize/Maximize/Close controls and tiling-WM auto-hide (`windowControlsMode`) are deferred to desktop shell polish.
5. **Hardware & platform QA:** Native Windows x64 visual/DPI verification, OS physical scancode fallback beyond character-table non-Latin mappings, and physical stylus hardware testing remain deferred.
