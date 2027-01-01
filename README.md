<h1 align="center">
  <img src="docs/readme/cover.svg" alt="veditor — PDF editor and digital notebook" width="100%">
</h1>

<p align="center">
  Write in the margins of a textbook, sketch on graph paper, and share your notes as a PDF.<br>
  Work offline with a pen, mouse, or touch in <strong>English</strong> or <strong>فارسی</strong>.
</p>

<p align="center">
  <a href="https://github.com/v3ndettaaa/veditor/releases/latest"><img src="docs/readme/desktop.svg" alt="Get veditor for Linux or Windows" width="194"></a>
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp; · &nbsp;
  <a href="#interface-styles">Interface styles</a> &nbsp; · &nbsp;
  <a href="#workspace">Workspace</a> &nbsp; · &nbsp;
  <a href="#saving-and-recovery">Saving and recovery</a> &nbsp; · &nbsp;
  <a href="#shortcuts">Shortcuts</a> &nbsp; · &nbsp;
  <a href="#development">Development</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/noir-2-library-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/noir-1-library-dark.png">
    <img src="docs/screenshots/noir-1-library-dark.png" alt="veditor library in NOIR mode with archival case-file folders, notebooks, and PDF documents" width="100%">
  </picture>
</p>

## Install

Choose your installer from the [latest release](https://github.com/v3ndettaaa/veditor/releases/latest). Expand **Assets** to see the full list.

| Platform | Download | How to run |
| --- | --- | --- |
| Linux · x86_64 | AppImage | Make the file executable and open it. Works on Arch and other distributions with AppImage support. |
| Debian / Ubuntu · amd64 | .deb | Open the package with your software installer. |
| Windows · x64 | .exe or .msi | Run Setup or use the MSI for managed installations. |
| Windows · ARM64 | .msi | Choose the ARM64 MSI for Windows on Arm devices, including Snapdragon PCs. |

<details>
<summary><strong>Linux terminal instructions</strong></summary>

Run the matching command in your downloads folder with one version of the package present.

**AppImage**

```bash
chmod +x ./veditor-electron-*-linux-*.AppImage
./veditor-electron-*-linux-*.AppImage
```

**Debian and Ubuntu**

```bash
sudo apt install ./veditor-electron-*-linux-*.deb
```

</details>

## Interface styles

Switch between three complete visual identities in **Settings → Appearance → Interface Style** (or via **Switch Interface Style** in the Command Palette): **NOIR**, **Neo-Brutalist**, and **Default Studio**.

Every interface style reshapes the library, editor shell, sidebars, toolbars, popovers, and dialogs while keeping PDF canvas geometry, ink and highlighter colors, paper tones, right-to-left Persian layout, reading tints, and performance identical.

### NOIR

Inspired by 1940s cinema, **NOIR** pairs a rain-soaked library backdrop and custom logotype with archival case-file folders (framed by camera viewfinder corners on hover or keyboard focus), a filmstrip thumbnail sidebar with sprocket perforations, Venetian-blind light headers across modals and dialogs, and crisp black-and-white selection handles.

NOIR supports **Silver Print (Dark)**, **Daylight Inverse (Light)**, and **Automatic (System)** modes, remembers its own accent color independently of other themes, and leaves your PDFs, ink strokes, and highlights in their true colors.

| NOIR library (Dark · Silver Print) | NOIR library (Light · Daylight Inverse) |
| :---: | :---: |
| [![NOIR library in dark mode with rainy city banner and archival folders](docs/screenshots/noir-1-library-dark.png)](docs/screenshots/noir-1-library-dark.png) | [![NOIR library in light mode with daylight silver-print palette](docs/screenshots/noir-2-library-light.png)](docs/screenshots/noir-2-library-light.png) |

| Dark editor, filmstrip sidebar & pen controls | Light editor & page settings |
| :---: | :---: |
| [![NOIR dark editor with filmstrip thumbnail sidebar and pen popover](docs/screenshots/noir-3-editor-dark.png)](docs/screenshots/noir-3-editor-dark.png) | [![NOIR light editor with page settings popover and reading tints](docs/screenshots/noir-4-editor-light.png)](docs/screenshots/noir-4-editor-light.png) |

| Appearance settings & independent monochrome accent | Right-to-left Persian with full-edge toolbar |
| :---: | :---: |
| [![NOIR Appearance settings showing Default Studio, Neo-Brutalist, and NOIR](docs/screenshots/noir-5-settings-dark.png)](docs/screenshots/noir-5-settings-dark.png) | [![NOIR Persian right-to-left editor with mirrored filmstrip sidebar](docs/screenshots/noir-6-rtl-persian.png)](docs/screenshots/noir-6-rtl-persian.png) |

### Neo-Brutalist

**Neo-Brutalist** frames the entire workspace with crisp ink borders, flat zero-blur offset shadow plates, dot-grid backdrops, bold chromatic controls, and the **Number Font** (`Monospace` / `App Font`) preference across six dual-mode palettes.

| Palette | Light mode | Dark mode |
| --- | --- | --- |
| **Classic Brut** | Slate-blue dot grid, warm cream cards & amber shadow plates | Petrol-blue dot grid, cool slate cards & neon acid-lime plates |
| **Matcha Tangerine** | Botanical sage backdrop with warm tangerine plates | Deep forest slate with electric vermilion plates |
| **Carbon Slate** | Deep charcoal dot grid, cool stone cards & smoked teal plates | Deep matte graphite backdrop & cards with smoked teal plates |
| **Blueprint Gold** | Technical drafting blue with signal-yellow plates | Deep blueprint navy with gold-yellow plates |
| **Swiss Ink** | Crisp editorial monochrome with high-contrast ink | Charcoal monochrome with sharp white & yellow accents |
| **Custom Accent** | Automatically follows your chosen Accent Brand Color | Automatically follows your chosen Accent Brand Color |

| Neo-Brutalist library (Dark · Classic Brut) | Neo-Brutalist library (Light · Classic Brut) |
| :---: | :---: |
| [![Library shelf in Neo-Brutalist Classic Brut dark mode](docs/screenshots/neo-brutalist-1-library-dark.png)](docs/screenshots/neo-brutalist-1-library-dark.png) | [![Library shelf in Neo-Brutalist Classic Brut light mode](docs/screenshots/neo-brutalist-2-library-light.png)](docs/screenshots/neo-brutalist-2-library-light.png) |

| Editor and pen popover (Dark · Classic Brut) | Page settings and reading tints (Light · Matcha Tangerine) |
| :---: | :---: |
| [![PDF editor with thumbnail sidebar and pen controls in Neo-Brutalist dark mode](docs/screenshots/neo-brutalist-3-editor-dark.png)](docs/screenshots/neo-brutalist-3-editor-dark.png) | [![PDF editor with Matcha Tangerine palette and page settings popover](docs/screenshots/neo-brutalist-4-editor-light.png)](docs/screenshots/neo-brutalist-4-editor-light.png) |

| Interface styles & 6 curated dual-mode palettes | Right-to-left Persian with edge bar (Dark · Carbon Slate) |
| :---: | :---: |
| [![Settings Appearance tab showing Default Studio, Neo-Brutalist, NOIR, and six dual-mode palettes](docs/screenshots/neo-brutalist-5-settings-palettes.png)](docs/screenshots/neo-brutalist-5-settings-palettes.png) | [![Persian right-to-left editor in Carbon Slate dark mode with full-edge toolbar](docs/screenshots/neo-brutalist-6-rtl-carbon-slate.png)](docs/screenshots/neo-brutalist-6-rtl-carbon-slate.png) |

### Default Studio

Prefer a calm, minimal obsidian-and-daylight workspace? **Default Studio** is enabled out of the box with subtle translucent surfaces, soft elevation, and custom brand accents—shown across the workspace tour below.

![The veditor library in Default Studio dark mode with notebooks, starred documents, and color-coded folders](docs/screenshots/showcase-1-library.png)

## Workspace

### Write and highlight

Adjust the pressure curve to your pen, then map the buttons your tablet reports in **Settings → Devices**. Hold the pen at the end of a rough shape to straighten it. Choose a round, chisel, or rectangular highlighter tip. The rectangular tip keeps both ends flat and perpendicular to the stroke.

| Pen and pressure controls | Highlighter and swatches |
| :---: | :---: |
| [![Pen settings over an open PDF](docs/screenshots/showcase-2-pen.png)](docs/screenshots/showcase-2-pen.png) | [![Highlighter settings over an open PDF](docs/screenshots/showcase-4-highlighter.png)](docs/screenshots/showcase-4-highlighter.png) |

- **Correct a stroke** with the segment eraser, remove a whole stroke, or erase an object.
- **Explain a diagram** with arrows, polygons, measurements, LaTeX, text boxes and sticky notes.
- **Mark a document** with a reusable handwritten signature, a stamp or an image pasted from the clipboard.

### Reuse annotations

Open **Markup library** at the end of the toolbar to place a study label, marker or stamp. Click the page to place it or press Escape to cancel.

Select one or more annotations on a page and choose **Add to markup library** from the context menu. Give the selection a name and an optional category. Under **My markups**, search by name or category and use the pencil button to rename, recategorize or delete a saved item.

Each placement creates independent, editable annotations that you can undo together. Oversized selections shrink to fit the destination page. Your library is stored locally in the current app profile. Clearing that profile’s site data removes the library. Links to pages within the original PDF and externally hosted images cannot be saved as reusable items.

### Build a notebook

Choose a cover, page size, orientation and paper template. Keep your notebooks alongside PDFs in folders, star the ones you use often, and drag open tabs into the order you want. Each document has its own undo history.

| Notebook covers and paper | Appearance and preferences |
| :---: | :---: |
| [![Selecting a cover in the notebook dialog](docs/screenshots/showcase-5-notebook-studio.png)](docs/screenshots/showcase-5-notebook-studio.png) | [![Light and dark themes with accent colors](docs/screenshots/showcase-3-settings.png)](docs/screenshots/showcase-3-settings.png) |

Switch between English and right-to-left Persian, choose a theme and accent color, and arrange the toolbar to match your writing hand.

### Read large PDFs

![A PDF in fullscreen with the floating tool palette and page controls](docs/screenshots/showcase-6-fullscreen.png)

Follow a footnote or table-of-contents link, then press **Alt + ←** to return to your reading position. In windowed fullscreen, you can hide the tab bar and keep the writing tools in reach.

The viewer prepares directional previews ahead of fast scrolls, restores full detail as you slow down or zoom in, recycles off-screen canvases, and adapts memory limits automatically on lower-RAM devices. Use the thumbnail sidebar to merge documents, extract selected pages or crop margins.

## Saving and recovery

| What you want | What to use |
| --- | --- |
| Keep working on the same PDF | **Save** updates the linked file when write access is available. A notebook stored only in the library stays in the library. |
| Send someone an editable copy | **Save As** creates a separate PDF and keeps your current tab linked to the original. |
| Share a finished handout | Choose **Flatten** in the export dialog to make annotations part of the page. Keep an editable copy for later revisions. |
| Find a document on your computer | Right-click its library card or tab and choose **Open in File Explorer**. For a library-only notebook, choose where to save a PDF copy first. |

**Large files.** For supported edits, veditor appends a small PDF update containing the changes. Full exports such as flattened copies use a background worker where available. Electron streams large writes in chunks and checks the original for conflicting edits before replacing it.

> [!IMPORTANT]
> **Save your PDF explicitly.** AutoRecover takes local snapshots of unsaved annotations every five minutes by default. These snapshots can help after a crash. They do not contain the full PDF or replace a backup of the original.

### Privacy

PDF rendering, handwriting and exports run locally. You can work offline without an account. The desktop updater contacts GitHub to check for releases and download updates. Opening an external link in a PDF can also take you online.

## Shortcuts

| Action | Default keys |
| --- | --- |
| Save | <kbd>Ctrl</kbd> + <kbd>S</kbd> |
| Undo / redo | <kbd>Ctrl</kbd> + <kbd>Z</kbd> / <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> |
| Select a toolbar slot | <kbd>1</kbd> through <kbd>9</kbd> |
| Pan temporarily | Hold <kbd>Space</kbd> and drag |
| Previous / next tab | <kbd>Alt</kbd> + <kbd>[</kbd> / <kbd>Alt</kbd> + <kbd>]</kbd> |
| Return after following a link | <kbd>Alt</kbd> + <kbd>←</kbd> |

You can reassign or clear shortcuts in Settings. See the [keyboard reference](SHORTCUTS.md) for more commands.

## Development

Read the [contributing guide](CONTRIBUTING.md) before committing changes. See the [changelog](CHANGELOG.md) for release notes in English and Persian.

[![Release workflow](https://img.shields.io/github/actions/workflow/status/v3ndettaaa/veditor/release.yml?branch=main&style=flat-square&label=Release&color=5842d8)](https://github.com/v3ndettaaa/veditor/actions/workflows/release.yml)

Use **Node.js 26** and npm for the full test suite. On Debian or Ubuntu, install `qpdf` and `poppler-utils` (`sudo apt-get install qpdf poppler-utils`) for the PDF export validation tests. Start the development server at [localhost:3000](http://localhost:3000).

```bash
git clone https://github.com/v3ndettaaa/veditor.git
cd veditor
npm ci
npm run dev
```

Run checks from the repository root in a second terminal.

```bash
npm run lint
npm test
npm run build:desktop
npx playwright install --with-deps --only-shell chromium
npm run test:e2e
```

<details>
<summary><strong>Build desktop apps</strong></summary>

**Linux · Electron**

Install the Electron dependencies and the `zsync` package used to generate AppImage update metadata.

```bash
npm --prefix electron ci
npm run build:electron:linux
```

**Windows · Tauri v2**

Install Rust stable and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm run build:app
```

For an ARM64 MSI, install the Visual Studio C++ ARM64 build tools on Windows, then run:

```powershell
rustup target add aarch64-pc-windows-msvc
npm run tauri -- build --target aarch64-pc-windows-msvc --bundles msi -- --locked
```

See the [release workflow](.github/workflows/release.yml) for platform-specific packaging steps.

</details>

<details>
<summary><strong>Find your way around the code</strong></summary>

| Area | Source |
| --- | --- |
| PDF rendering, history and document state | [src/core](src/core) |
| Ink, shapes and stylus input | [src/annotations](src/annotations) · [src/input](src/input) |
| Saving, export and local storage | [src/io](src/io) |
| Components, themes and translations | [src/ui](src/ui) |
| Desktop integrations | [electron](electron) · [src-tauri](src-tauri) |
| Automated checks | [tests](tests) |

</details>

## License

MIT · [Package metadata](electron/package.json)

<p align="center">
  <a href="https://github.com/v3ndettaaa/veditor/issues/new">Report a bug</a> &nbsp; · &nbsp;
  <a href="https://github.com/v3ndettaaa/veditor/releases">Release history</a> &nbsp; · &nbsp;
  <a href="#install">Back to downloads ↑</a>
</p>
