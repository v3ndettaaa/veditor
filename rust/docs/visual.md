# VEditor Visual Reference (GPUI Desktop Rewrite)

Baseline: `v11.3.0` (`1f6a29a`) · Scope: Phase 0 visual specification for the native Rust/GPUI desktop rewrite.

> **UI Style Policy (Target vs. `v11.3.0`):**
> - **Old `v11.3.0` default:** `uiTheme: "default"` (Default Studio), `theme: "system"`, `neoBrutalistPalette: "classic"`.
> - **New Rust/GPUI target:** **Neo-Brutalist (`neo-brutalist`) is the default and only initial UI style**, supporting **Light and Dark following system** (`theme: "system"`) with **Classic Brut (`classic`)** as the starting palette. **Default Studio (`default`) is deferred for later** (kept below only as historical/future reference).
>
> **Chrome & Locale Policy:** App chrome in the GPUI rewrite is **English-only (LTR)**. Persian/Arabic **user content** (PDF text, text/note annotations, document/notebook titles, search queries, and filenames) MUST remain fully supported with `Vazirmatn` font fallback and proper BiDi/RTL shaping. Existing RTL chrome rules ([rtl.css](../../src/ui/styles/rtl.css)) and the RTL screenshot below are **historical reference only**.

---

## 1. Visual Assets: Measured References vs. Marketing Captures

### 1.1 Measured Reference Goldens (`rust/reference/`, Neo-Brutalist First)

Fresh deterministic captures from the `v11.3.0` web build in **Chromium `151.0.7922.34`** at **`1366×850` (DPR 1)** with reduced motion, clean profile, English UI, `defaultZoomMode: "fitPage"`, `classic` palette, and companion bounding-box measurements in [layout.json](../reference/layout.json) (verifying `0px` `.pdf-page-container` geometry delta `[708, 68, 557.91, 722]` across styles).

| Golden | Asset | Style / Mode | Status / Role |
| --- | --- | --- | --- |
| `G01` | [neo-brutalist-dark-shelf.png](../reference/neo-brutalist-dark-shelf.png) | Neo-Brutalist · Dark (`classic`) | **Initial target** · Library Shelf |
| `G02` | [neo-brutalist-light-shelf.png](../reference/neo-brutalist-light-shelf.png) | Neo-Brutalist · Light (`classic`) | **Initial target** · Library Shelf |
| `G03` | [neo-brutalist-dark-pen.png](../reference/neo-brutalist-dark-pen.png) | Neo-Brutalist · Dark (`classic`) | **Initial target** · Editor + Sidebar + Pinned Pen Popover |
| `G04` | [neo-brutalist-light-pen.png](../reference/neo-brutalist-light-pen.png) | Neo-Brutalist · Light (`classic`) | **Initial target** · Editor + Sidebar + Pinned Pen Popover |
| `G05` | [default-dark-shelf.png](../reference/default-dark-shelf.png) | Default Studio · Dark | **Deferred** · Library Shelf reference |
| `G06` | [default-light-shelf.png](../reference/default-light-shelf.png) | Default Studio · Light | **Deferred** · Library Shelf reference |
| `G07` | [default-dark-pen.png](../reference/default-dark-pen.png) | Default Studio · Dark | **Deferred** · Editor + Sidebar + Pinned Pen Popover reference |
| `G08` | [default-light-pen.png](../reference/default-light-pen.png) | Default Studio · Light | **Deferred** · Editor + Sidebar + Pinned Pen Popover reference |
| — | [layout.json](../reference/layout.json) | All 4 style/mode pairs | **Measured rects** (`#app-header`, `#app-sidebar`, toolbar, pen button, pinned popover, `.pdf-page-container`, shelf controls) |

### 1.2 Marketing Captures (`docs/screenshots/`)

The 12 PNGs under `docs/screenshots/` are **marketing/showcase captures** curated for [README.md](../../README.md) (varying window sizes `1906×878` and `1520×880`, live user content, non-seeded timestamps). They convey **visual intent**, **not** pixel-diff golden baselines.

| Asset | Resolution | Style / Mode | Role | What It Demonstrates |
| --- | --- | --- | --- | --- |
| [neo-brutalist-1-library-dark.png](../../docs/screenshots/neo-brutalist-1-library-dark.png) | `1520×880` | Neo-Brutalist · Dark (`classic`) | Marketing | Petrol dot-grid stage, slate cards, acid-lime (`#c8f228`) offset plates |
| [neo-brutalist-2-library-light.png](../../docs/screenshots/neo-brutalist-2-library-light.png) | `1520×880` | Neo-Brutalist · Light (`classic`) | Marketing | Slate-blue dot-grid stage, cream cards, amber (`#e0861e`) offset plates |
| [neo-brutalist-3-editor-dark.png](../../docs/screenshots/neo-brutalist-3-editor-dark.png) | `1520×880` | Neo-Brutalist · Dark (`classic`) | Marketing | Editor with left thumbnail sidebar, 2px ink borders, pen popover |
| [neo-brutalist-4-editor-light.png](../../docs/screenshots/neo-brutalist-4-editor-light.png) | `1520×880` | Neo-Brutalist · Light (`matcha`) | Marketing | Matcha Tangerine palette, bottom-right Page Settings & Reading Tints |
| [neo-brutalist-5-settings-palettes.png](../../docs/screenshots/neo-brutalist-5-settings-palettes.png) | `1520×880` | Neo-Brutalist · Dark (`classic`) | Marketing | Settings `Appearance`: Neo-Brutalist + 6 palettes |
| [neo-brutalist-6-rtl-carbon-slate.png](../../docs/screenshots/neo-brutalist-6-rtl-carbon-slate.png) | `1520×880` | Neo-Brutalist · Dark (`carbon`) | **Historical only (RTL)** | Legacy Persian RTL chrome; Carbon Slate color/edge-bar reference only |
| [showcase-1-library.png](../../docs/screenshots/showcase-1-library.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Two-pane shelf, 2×2 filter tiles, templates card, folders & covers |
| [showcase-2-pen.png](../../docs/screenshots/showcase-2-pen.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Editor shell, top header/tabs, floating toolbar, pinned pen popover |
| [showcase-3-settings.png](../../docs/screenshots/showcase-3-settings.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Split-rail Settings modal (`Appearance`), theme & accent pickers |
| [showcase-4-highlighter.png](../../docs/screenshots/showcase-4-highlighter.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Highlighter popover, tip modes, swatches over open PDF |
| [showcase-5-notebook-studio.png](../../docs/screenshots/showcase-5-notebook-studio.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Notebook Studio split dialog (`236px` preview rail + cover/paper grid) |
| [showcase-6-fullscreen.png](../../docs/screenshots/showcase-6-fullscreen.png) | `1906×878` | Default Studio · Dark | Marketing (Deferred) | Fullscreen mode, auto-hidden header, floating toolbar & bottom capsules |

---

## 2. What to Preserve

1. **Neo-Brutalist First (Default & Only Initial UI Style)** ([theme.ts](../../src/ui/theme.ts), [neo-brutalist.css](../../src/ui/styles/themes/neo-brutalist.css)):
   - **Neo-Brutalist (`neo-brutalist`, initial target):** Light and Dark following system (`theme: "system"`), starting on **Classic Brut (`classic`)**; zero glass blur (`backdrop-filter: none`), `2px` ink borders (`2.5px` on modals), hard zero-blur offset shadows, `18px` radial dot-grid backdrop, 6-hue chromatic tile system, and 6 dual-mode palettes (`classic`, `matcha`, `carbon`, `cobalt`, `paper`, `custom`).
   - **Default Studio (`default`, deferred for later):** Minimal obsidian dark (`#050507`) & crisp daylight light (`#f1f3f7`), subtle 1px borders, soft elevation shadows, dynamic `--accent` mixing, frosted glass surfaces. Keep token/layout compatibility so it can be added in a later phase without shifting page geometry.
2. **PDF Page Geometry Invariance** ([shell.css](../../src/ui/styles/themes/neo-brutalist/shell.css), [neo-brutalist-theme.e2e.mjs](../../e2e/neo-brutalist-theme.e2e.mjs)):
   - Page frames in Neo-Brutalist draw **outside** the page box (`outline: 2px solid var(--nb-ink)`, `border: 0px`) so inner canvas dimensions and stylus/pointer coordinates never shift (`< 1px` delta) when switching themes.
3. **Typography & Number Font Toggle** ([tokens.css](../../src/ui/styles/tokens.css), [neo-brutalist/tokens.css](../../src/ui/styles/themes/neo-brutalist/tokens.css)):
   - Self-hosted offline fonts; `numberFont` switches numeric badges/zoom/page counters between `JetBrains Mono` (`mono`) and the active UI body font (`app`).
   - `Vazirmatn` remains bundled in the fallback chain for Persian user content.
4. **Five Document Reading Tints** ([reading-tint.ts](../../src/core/reading-tint.ts)):
   - `normal`, `sepia`, `cream`, `soft-dark`, `oled-dark` applied consistently across live viewport, baking, export, print, and snapshots. Dark tints activate screen-blended highlighters and light cursor rings.
5. **Layout Modes & Workspace Ergonomics** ([main.css](../../src/ui/styles/main.css), [toolbar-profiles.md](../../docs/toolbar-profiles.md)):
   - Comfortable vs. Compact density (`density-compact`).
   - Floating capsule toolbar (`top`/`bottom`/`left`/`right`/`float`) **and** flush Full-Edge Bar (`toolbarEdgeBar`), plus auto-hide header in fullscreen with `10px` top-edge hover reveal.
   - Left editor sidebar (`304px` fixed track, 5 tabs: Thumbnails, Outline/Bookmarks, Annotations, Search, History) and two-pane Library Shelf (`268px` sidebar + stage).
   - Six selectable tool icon styles (`colored`, `legacy`, `lucide`, `ph`, `material-symbols`, `tabler`).
6. **Interaction & Motion Guarantees** ([editor-appearance.e2e.mjs](../../e2e/editor-appearance.e2e.mjs)):
   - First click/touch outside an open popover or menu onto the PDF dismisses the overlay **without** drawing or scrolling.
   - Hover states never shift button bounds or translate/rotate toolbar SVG glyphs; `prefers-reduced-motion: reduce` collapses transitions/animations.

---

## 3. Baseline Layout & Control Metrics

Sourced from [tokens.css](../../src/ui/styles/tokens.css), [main.css](../../src/ui/styles/main.css), [landing.css](../../src/ui/styles/landing.css), [components.css](../../src/ui/styles/components.css), [tauri.conf.json](../../src-tauri/tauri.conf.json), and [electron/main.cjs](../../electron/main.cjs).

| Element / Token | Comfortable (Default) | Compact (`density-compact`) | Notes / Source |
| --- | --- | --- | --- |
| Desktop Window Default | `1280×800` (min `800×600`) | — | Frameless (`decorations: false`), [tauri.conf.json](../../src-tauri/tauri.conf.json), [main.cjs](../../electron/main.cjs) |
| E2E Test Viewport | `1366×850` | — | [playwright.config.mjs](../../playwright.config.mjs) |
| App Header (`--header-h`) | `48px` | `40px` | Top-edge fullscreen hover sensor: `10px` |
| Control Height (`--control-h` / `-sm`) | `32px` / `26px` | `27px` / `22px` | Horizontal pad `--control-px`: `10px` / `8px`; font: `12px` / `11.5px` |
| Window Control Buttons | `32×32px` (`r: 7px`) | `30×30px` | Auto-hidden on tiling WMs (`windowControlsMode`) |
| Toolbar Tool Button (`.tool-btn`) | `36×36px` (`--control-h + 4px`) | `31×31px` | `r: 10px` (Default), `r: 9px` + `2px` ink border (NB) |
| Edge-Bar Vertical Dock Width | `54px` (`left` / `right`) | `54px` | Flush bar (`border: 0`, `radius: 0`, edge divider `1px`/`2px`) |
| Editor Left Sidebar (`.app-sidebar`) | `304px` | `304px` | Fixed width prevents 2-col thumbnail reflow |
| Library Shelf Sidebar (`.shelf-sidebar`) | `268px` | `268px` | Stage top bar height: `58px`; grid cards `minmax(176px, 1fr)` |
| Tool Config Popover (`.gn-popover`) | `320px` width | `320px` | Offset `12px` from toolbar |
| Page Settings Popover (`.vc-popover`) | `284px` width | `284px` | Anchored bottom-right (`bottom: 16px; right: 14px`) |
| History Capsule (Undo/Redo) | Bottom-left (`16px` / `14px`) | Same | Shifts to `left: 70px`/`80px` or `bottom: 64px` around docked toolbar |
| Settings Modal (`.settings-dialog`) | `min(900px, 94vw) × min(668px, 88vh)` | Same | Left nav rail: `228px`; `r: 18px` (Default) / `16px` (NB) |
| Notebook Studio Modal | `min(920px, 100vw-32px) × min(670px, 100vh-44px)` | Same | Left preview rail: `236px`; `r: 16px` |
| Spacing Scale | `4 / 8 / 12 / 16 / 20 / 24 / 32px` | `--panel-pad`: `12px` (vs `16px`) | `--space-1`..`--space-8` |
| Radii (Default / Neo-Brutalist) | `sm 6`, `md 10`, `lg 14`, `xl 20`, `full 9999px` | NB: `sm 8`, `md 11`, `lg 14`, `xl 16px` | NB border `--nb-border-w: 2px`; dot grid `--nb-dot-size: 18px` |
| Motion Curves | Spring `(0.22, 1, 0.36, 1)` · Pop `(0.34, 1.32, 0.64, 1)` | NB: `(0.2, 0.9, 0.3, 1)` | Fast `160ms`, Normal `220ms`, NB snap `120–140ms` |

---

## 4. Fonts & Iconography

### Self-Hosted Offline Fonts ([package.json](../../package.json), [tokens.css](../../src/ui/styles/tokens.css))

| Family | Bundled Weights | Default Studio Role | Neo-Brutalist Role |
| --- | --- | --- | --- |
| `Manrope` | `400, 500, 600, 700` | `--font-en` (body UI) | Secondary fallback |
| `Plus Jakarta Sans` | `400, 500, 600, 700, 800` | `--font-display-en` (headings, wordmark) | `--font-en` (body UI) |
| `JetBrains Mono` | `400, 500, 600, 700` | `--font-mono`, `--font-num` (keycaps, numbers) | `--font-display-en`, `--font-editorial-en`, `--font-mono` |
| `Fraunces` | `500, 600, 700` | `--font-editorial-en` (editorial titles) | Unused (replaced by JetBrains Mono) |
| `Vazirmatn` | `400, 500, 600, 700` | Persian content fallback in all stacks | Persian content fallback in all stacks |

### Icon Packs ([types.ts](../../src/core/types.ts), [editor-icon-paths.json](../../src/utils/editor-icon-paths.json), [editor-icon-licenses.txt](../../public/editor-icon-licenses.txt))

- **App Chrome Icons:** `lucide` (`^1.39.0`) across headers, sidebars, settings, and library.
- **Toolbar Tool Icon Styles (`TOOL_ICON_STYLES`, 6 options):**
  1. `colored` (default dynamic ink-tinted SVG icons)
  2. `legacy` (monochrome filled-accent icons with color bar)
  3. `lucide` (17 tool paths, ISC/MIT)
  4. `ph` (Phosphor duotone, 17 tool paths, MIT)
  5. `material-symbols` (17 tool paths, Apache-2.0)
  6. `tabler` (17 tool paths, MIT)

---

## 5. Theme & Palette Tokens

### 5.1 Neo-Brutalist Palettes — Primary Initial Target ([neo-brutalist/tokens.css](../../src/ui/styles/themes/neo-brutalist/tokens.css))

Starting palette: **`classic` (Classic Brut)**, switching Light/Dark with OS `system` theme. Hard zero-blur shadows: card-sm `4px 4px` (`1.75px` ink outline), card `5px 5px` (`2px` ink), card-lg `6px 6px` (`2px` ink), ctrl `3px 3px` ink, ctrl-sm `2px 2px` ink, press `1px 1px` ink. Page sheet shadow: `6px 6px 0 0 var(--nb-ink)`.

| Palette (`data-nb-palette`) | Mode | `--nb-ink` | `--nb-backdrop` / `-editor` | `--nb-surface` / `-elevated` / `-recessed` | `--nb-accent-shadow` | `--nb-primary` / `--nb-secondary` | 6 Chromatic Tiles (`tile-1`..`tile-6`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `classic` (Classic Brut) | Light | `#181b22` | `#4e7d9e` / `#4c7896` | `#f2efe6` / `#faf8f2` / `#e6e2d5` | `#e0861e` | `#f0d926` / `#58c4e8` | `#58c4e8` `#f0d926` `#c7bee6` `#dba9c2` `#86e65c` `#e9a48b` |
| `classic` (Classic Brut) | Dark | `#12151d` | `#244f6f` / `#1f4562` | `#474f61` / `#565f73` / `#383f4f` | `#c8f228` | `#f6df34` / `#60e0f8` | `#60e0f8` `#f6df34` `#ddd8fa` `#f4b6ca` `#a3f279` `#f7b394` |
| `matcha` (Matcha Tangerine) | Light | `#181b22` | `#517a66` / `#4a705d` | `#f6f2e7` / `#fcfaf3` / `#e9e3d3` | `#ee5d2c` | `#ffd43b` / `#8ae88e` | `#6acaf0` `#ffd43b` `#d2c2f0` `#f09fb4` `#8ae88e` `#ffa77e` |
| `matcha` (Matcha Tangerine) | Dark | `#12151d` | `#1e4740` / `#1a3e38` | `#414d49` / `#4f5d58` / `#323c39` | `#ff7b33` | `#ffd447` / `#83f29d` | `#6ce3fa` `#ffd447` `#dfd7fa` `#ff9eb3` `#83f29d` `#ffb18c` |
| `carbon` (Carbon Slate) | Light | `#12151c` | `#444b59` / `#3c424f` | `#eceef2` / `#f6f7fa` / `#dfe3ea` | `#3d98a8` | `#e8c547` / `#58bdd0` | `#58bdd0` `#e8c547` `#b8b2dc` `#dd98a8` `#78cf90` `#e2a27d` |
| `carbon` (Carbon Slate) | Dark | `#07090d` | `#15181f` / `#12151c` | `#20242e` / `#2a2f3c` / `#171a22` | `#52b8c8` | `#e8c547` / `#58bdd0` | `#58bdd0` `#e8c547` `#a89fd4` `#d68a9c` `#72cc8a` `#df9b72` |
| `cobalt` (Blueprint Gold) | Light | `#181b22` | `#38619b` / `#33588d` | `#f5f3ec` / `#fcfbf7` / `#e6e4dc` | `#f2c811` | `#f2c811` / `#5ea8ff` | `#5ea8ff` `#f2c811` `#bfc8fa` `#f2968b` `#79e2b0` `#f5cb78` |
| `cobalt` (Blueprint Gold) | Dark | `#12151d` | `#1a355e` / `#162e52` | `#3d4a63` / `#4b5a78` / `#2f3a4f` | `#ffe033` | `#ffe033` / `#63c5ff` | `#63c5ff` `#ffe033` `#d8e4ff` `#ff9c90` `#7ff0be` `#ffd659` |
| `paper` (Swiss Ink) | Light | `#181b22` | `#bfc4ce` / `#b4bac5` | `#faf8f3` / `#ffffff` / `#ece9e0` | `#181b22` | `#f5d62e` / `#68b8f7` | `#68b8f7` `#f5d62e` `#d4d7e8` `#f2a29b` `#8be09e` `#f2c078` |
| `paper` (Swiss Ink) | Dark | `#12151d` | `#242830` / `#1f232b` | `#3f4552` / `#4e5566` / `#313641` | `#e8ecf4` | `#f7de3a` / `#6ad8fa` | `#6ad8fa` `#f7de3a` `#dce1ec` `#f5b3c2` `#94f0a8` `#f7c782` |
| `custom` (Custom Accent) | Light / Dark | Classic ink | `mix(--accent 32%/28%, #4a6b82/#1e3d54)` | Classic surfaces | `--accent` | `--accent` (`#fff` fg) / `mix(--accent 44%/62%, #fff)` | Classic tiles |

### 5.2 Default Studio — Deferred for Later ([tokens.css](../../src/ui/styles/tokens.css), [landing.css](../../src/ui/styles/landing.css))

*Previous `v11.3.0` default (`uiTheme: "default"`). Deferred past the initial Neo-Brutalist GPUI milestone; preserved here as reference for future re-introduction.*

| Token | Dark (`theme-dark`) | Light (`theme-light`) |
| --- | --- | --- |
| `--bg-app` / `--pdf-canvas-bg` | `#050507` / `#09090b` | `#f1f3f7` / `#e2e8f0` |
| `--bg-surface` / `-elevated` / `-hover` / `-active` | `#0e0e11` / `#16161a` / `#1f1f25` / `#2b2b33` | `#ffffff` / `#f8fafc` / `#e2e8f0` / `#cbd5e1` |
| `--bg-glass` | `rgba(14, 14, 17, 0.95)` | `rgba(255, 255, 255, 0.94)` |
| `--selected-surface` / `--selected-border` | `#292a30` / `#45464f` | `#e8ecf2` / `#c5cbd5` |
| `--field-surface` / `-border` / `-focus` / `-raised` | `#19191e` / `#35353e` / `#84858f` / `#202026` | `#f5f6f9` / `#d6dae2` / `#79818f` / `#ffffff` |
| `--border-subtle` / `-medium` / `-strong` | `white @ 8%` / `14%` / `22%` | `black @ 6%` / `12%` / `18%` |
| `--text-primary` / `-secondary` / `-muted` / `-inverse` | `#f5f5f7` / `#a1a1aa` / `#71717a` / `#09090b` | `#0f172a` / `#475569` / `#94a3b8` / `#ffffff` |
| `--danger` / `--success` / `--warning` | `#f87171` / `#34d399` / `#fbbf24` | `#dc2626` / `#059669` / `#d97706` |
| Shelf `--shelf-sidebar-bg` / `--shelf-stage-bg` | `#0c0c10` / `#07070a` | `#faf9f5` / `#f3f1ea` |
| Shelf Tiles (`home` / `starred` / `unfiled` / `trash`) | `#15151c` / `rgba(217,155,38,.13)` / `rgba(56,189,248,.11)` / `white@5.5%` | `#eceae2` / `#f6efe0` / `#e6f0f5` / `#efece6` |

- **Accent Brand Color (`--accent`):** Default `#6366f1` (Indigo). Presets in [settings-templates.ts](../../src/ui/components/settings-templates.ts): `#6366f1` Indigo, `#8b5cf6` Violet, `#10b981` Emerald, `#f43f5e` Rose, `#f59e0b` Amber, `#06b6d4` Cyan, `#2563eb` Cobalt, `#dc2626` Crimson, plus arbitrary custom hex. Derived via `srgb` mixes (`--accent-subtle` 16%/10%, `--accent-glow` 28%/22%, `--accent-border` 45%/38%).
- **Canvas Background Patterns:** `none` (Blank), `grid` (Square Grid), `dots` (Dot Grid), `lined` (Lined), `isometric` (selectable in [settings-templates.ts](../../src/ui/components/settings-templates.ts#L591), though [engine.ts](../../src/annotations/engine.ts) currently draws horizontal lines only).

### 5.3 Document Reading Tints ([reading-tint.ts](../../src/core/reading-tint.ts))

| Mode | `pageBackdrop` | Filter / Color Transform | Paper Wash (`multiply`) | `isDark` |
| --- | --- | --- | --- | --- |
| `normal` | `#f8f9fc` | `none` | — | `false` |
| `sepia` | `#efe4cc` | `sepia(0.32) saturate(0.95) brightness(0.96) contrast(0.97)` | `#f3e5c3` @ `0.24` | `false` |
| `cream` | `#f8f3e6` | `sepia(0.13) saturate(0.94) brightness(0.985) contrast(0.97)` | `#faf3df` @ `0.16` | `false` |
| `soft-dark` | `#24272d` | `invert(0.84) hue-rotate(180deg) brightness(0.96) contrast(0.92)` | — | `true` |
| `oled-dark` | `#18191e` | `invert(0.92) hue-rotate(180deg) brightness(0.95) contrast(1.05)` | — | `true` |

---

## 6. State & Capture Recipe for Measurable Goldens

To reproduce the measured references in [rust/reference/](../reference/) from the `v11.3.0` (`1f6a29a`) web build and compare against the GPUI rewrite:

1. **Environment Lock:** Web build in **Chromium `151.0.7922.34`**, viewport **`1366×850`**, **DPR 1**, `prefers-reduced-motion: reduce`, clean profile, English (`language: "en"`).
2. **State Seeding (`localStorage` in web baseline):**
   - `veditor_app_settings`: `{ theme, uiTheme, neoBrutalistPalette: "classic", accentColor, language: "en", defaultZoomMode: "fitPage", uiDensity, numberFont, readingTint, toolbarDock, toolbarEdgeBar, showPageShadows, toolIconStyle }` ([types.ts](../../src/core/types.ts); key is `toolIconStyle`, not `editorIconStyle`).
   - `veditor_toolbar_layout`: `{ order: ['hand', 'pen'], hidden: ['lasso'], customSlots: [] }` ([editor.mjs](../../e2e/editor.mjs), [toolbar-profiles.md](../../docs/toolbar-profiles.md)).
3. **Deterministic Editor Sequence:** Use [e2e/editor.mjs](../../e2e/editor.mjs) `prepareFile(page, 3)` → `openFile` → `openSidebar` → double-click `pen` (`[data-tool="pen"]`), then wait for `document.fonts.ready` and zero visible toasts before capturing screenshots and [layout.json](../reference/layout.json).
4. **Golden Matrix (Neo-Brutalist First — Captured vs. Pending):**
   - **Captured now (Initial Target — Neo-Brutalist):**
     - `G01` Library Shelf · Neo-Brutalist Dark (`classic`) — [neo-brutalist-dark-shelf.png](../reference/neo-brutalist-dark-shelf.png)
     - `G02` Library Shelf · Neo-Brutalist Light (`classic`) — [neo-brutalist-light-shelf.png](../reference/neo-brutalist-light-shelf.png)
     - `G03` Editor + Sidebar + Pinned Pen Popover · Neo-Brutalist Dark (`classic`, `fitPage`) — [neo-brutalist-dark-pen.png](../reference/neo-brutalist-dark-pen.png)
     - `G04` Editor + Sidebar + Pinned Pen Popover · Neo-Brutalist Light (`classic`, `fitPage`) — [neo-brutalist-light-pen.png](../reference/neo-brutalist-light-pen.png)
   - **Captured now (Deferred Reference — Default Studio):**
     - `G05` Library Shelf · Default Studio Dark — [default-dark-shelf.png](../reference/default-dark-shelf.png)
     - `G06` Library Shelf · Default Studio Light — [default-light-shelf.png](../reference/default-light-shelf.png)
     - `G07` Editor + Sidebar + Pinned Pen Popover · Default Studio Dark (`fitPage`) — [default-dark-pen.png](../reference/default-dark-pen.png)
     - `G08` Editor + Sidebar + Pinned Pen Popover · Default Studio Light (`fitPage`) — [default-light-pen.png](../reference/default-light-pen.png)
   - **Pending captures (later phases):**
     - `G09` Editor + Page Settings Popover + `sepia` Reading Tint · Neo-Brutalist Light (`matcha`)
     - `G10` Editor + Full-Edge Top Bar + `oled-dark` Reading Tint · Neo-Brutalist Dark (`carbon`, `compact`)
     - `G11` Settings (`Appearance`) · Neo-Brutalist Dark (`classic`) showing all 6 palette cards & 6 `toolIconStyle` cards
     - `G12` Mixed Content Page · English chrome + Persian PDF/text annotation + sticky note (verifies `Vazirmatn` + BiDi shaping inside LTR chrome)
     - `G13` Desktop default `1280×800` viewport geometry sanity pass (Neo-Brutalist Dark/Light)

---

## 7. Visual & Geometry Regression Checklist

*(Linux X11 Phase 4 verification results recorded inline; checkboxes remain unchecked until cross-platform Windows + Linux validation is complete — see [phase-4.md](phase-4.md).)*

- [ ] **Neo-Brutalist Default & System Theme:** First launch opens in Neo-Brutalist (`classic` / Classic Brut) following OS Light/Dark (`theme: "system"`), with flat opaque surfaces (`backdrop-filter: none`), `2px`/`2.5px` ink borders, and zero-blur offset shadows. *(Linux X11 verified in `scripts/check-phase4-x11.sh` — 0 RGB delta on Classic Brut Light/Dark backdrop & surface tokens; Windows pending.)*
- [ ] **PDF Coordinate Invariance:** `.pdf-page-container` inner bounds match [layout.json](../reference/layout.json) (`[708, 68, 557.91, 722]` at `1366×850`, `fitPage`) with `< 1px` delta (outer stroke only, zero inner border inset). *(Linux X11 verified — outer `2px` page frame expands outside `(x, y, w, h)` with 0 px shift on page-shadow/palette toggles; Windows pending.)*
- [ ] **All 6 Neo-Brutalist Palettes × 2 Modes:** `classic`, `matcha`, `carbon`, `cobalt`, `paper`, and `custom` (driven live by `--accent`) match token tables in Light and Dark. *(Linux unit-tested across all 12 modes + X11 live Matcha Tangerine `#517a66` verified; Windows pending.)*
- [ ] **Density & Number Font:** `density-compact` shrinks header (`48→40px`), controls (`32→27px`), and tool buttons (`36→31px`) cleanly; `numberFont` toggles numeric readouts between `JetBrains Mono` and UI body font. *(Linux unit-tested + X11 `48→40px` header verified; Windows pending.)*
- [ ] **Reading Tints:** All 5 tints (`normal`, `sepia`, `cream`, `soft-dark`, `oled-dark`) match backdrop hex + wash; dark tints switch highlighter blend to screen and keep cursors legible. *(Linux X11 verified with OKLCH calibration; GPUI 0.3.0 lacks native GPU `screen` blend; Windows pending.)*
- [ ] **Toolbar Modes & Floating Capsules:** Floating capsule (`top`/`bottom`/`left`/`right`/`float`) and flush Edge-Bar (`54px` vertical) never collide with bottom-left Undo/Redo or bottom-right Page Settings pills. *(Linux unit-tested + X11 Full Edge-Bar verified; Windows pending.)*
- [ ] **Icon Packs:** All 6 `TOOL_ICON_STYLES` (`toolIconStyle`) render crisply at `1x` and `2x` DPR without shifting button bounds on hover. *(Linux 6 packs implemented & previewed in Settings → Toolbar; 2x DPR & Windows pending.)*
- [ ] **Dismiss-Without-Drawing:** First pointer/touch contact on the PDF dismisses pinned tool popovers, view controls, and menus without creating strokes or scrolling. *(Linux X11 verified in `check-phase3-x11.sh` & `check-phase4-x11.sh` — 0 stray ink pixels; physical touch/stylus & Windows pending.)*
- [ ] **English Chrome + Persian Content:** All UI labels, menus, and settings remain English LTR; Persian text in PDFs, annotations, and document titles shapes cleanly in `Vazirmatn` without broken ligatures or clipped boxes. *(Linux X11 verified on `mixed-text.pdf` search, annotations, and Persian filename tabs; Windows pending.)*
- [ ] *(Deferred — when Default Studio is added)* **Default Studio Parity & Accent Cascade:** Switching between Neo-Brutalist and Default Studio keeps `.pdf-page-container` inner bounds `< 1px` delta, and `--accent` updates selected marks, focus outlines, subtle/glow washes, and gradients without shadow-clobbering.
