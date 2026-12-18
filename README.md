<h1 align="center">
  <img src="docs/readme/cover.svg" alt="veditor — PDF editor and digital notebook" width="100%">
</h1>

<p align="center">
  Write in the margins of a textbook, sketch on graph paper, and share your notes as a PDF.<br>
  Work offline with a pen, mouse, or touch in <strong>English</strong> or <strong>فارسی</strong>.
</p>

<p align="center">
  <a href="https://github.com/v3ndettaaa/veditor/releases/latest"><img src="docs/readme/desktop.svg" alt="Get veditor for Linux, Windows or macOS" width="194"></a>
  <a href="https://github.com/v3ndettaaa/veditor/releases/latest/download/veditor-chrome.zip"><img src="docs/readme/chromium.svg" alt="Download the Chrome, Edge and Brave extension ZIP" width="194"></a>
  <a href="https://github.com/v3ndettaaa/veditor/releases/latest/download/veditor-firefox.zip"><img src="docs/readme/firefox.svg" alt="Download the Firefox extension ZIP" width="194"></a>
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp; · &nbsp;
  <a href="#workspace">Workspace</a> &nbsp; · &nbsp;
  <a href="#saving-and-recovery">Saving and recovery</a> &nbsp; · &nbsp;
  <a href="#shortcuts">Shortcuts</a> &nbsp; · &nbsp;
  <a href="#development">Development</a>
</p>

![The veditor library in dark mode with notebooks, starred documents and color-coded folders](docs/screenshots/showcase-1-library.png)

## Install

Choose your installer from the [latest release](https://github.com/v3ndettaaa/veditor/releases/latest). Expand **Assets** to see the full list.

| Platform | Download | How to run |
| --- | --- | --- |
| Linux · x86_64 | AppImage | Make the file executable and open it. Works on Arch and other distributions with AppImage support. |
| Debian / Ubuntu · amd64 | .deb | Open the package with your software installer. |
| Windows · x64 | .exe | Run the setup wizard. |
| macOS · Apple silicon or Intel | .dmg | Choose `aarch64` for Apple silicon or `x64` for Intel. Drag veditor into Applications. |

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

<details>
<summary><strong>Chrome, Edge and Brave</strong></summary>

1. Download and extract [veditor-chrome.zip](https://github.com/v3ndettaaa/veditor/releases/latest/download/veditor-chrome.zip).
2. Open `chrome://extensions`, `edge://extensions` or `brave://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`. Keep that folder in place while the extension is installed.

</details>

<details>
<summary><strong>Firefox · temporary installation</strong></summary>

1. Download and extract [veditor-firefox.zip](https://github.com/v3ndettaaa/veditor/releases/latest/download/veditor-firefox.zip).
2. Open `about:debugging#/runtime/this-firefox` and click **Load Temporary Add-on**.
3. Select the extracted `manifest.json`. Firefox removes temporary extensions when you restart the browser.

</details>

## Workspace

### Write and highlight

Adjust the pressure curve to your pen, then map the buttons your tablet reports in **Settings → Devices**. Hold the pen at the end of a rough shape to straighten it. Switch to a chisel or round highlighter for passages you want to revisit.

| Pen and pressure controls | Highlighter and swatches |
| :---: | :---: |
| [![Pen settings over an open PDF](docs/screenshots/showcase-2-pen.png)](docs/screenshots/showcase-2-pen.png) | [![Highlighter settings over an open PDF](docs/screenshots/showcase-4-highlighter.png)](docs/screenshots/showcase-4-highlighter.png) |

- **Correct a stroke** with the segment eraser, remove a whole stroke, or erase an object.
- **Explain a diagram** with arrows, polygons, measurements, LaTeX, text boxes and sticky notes.
- **Mark a document** with a reusable handwritten signature, a stamp or an image pasted from the clipboard.

### Reuse annotations

Open **Markup library** at the end of the toolbar to place a study label, marker or stamp. Click the page to place it or press Escape to cancel.

Select one or more annotations on a page and choose **Add to markup library** from the context menu. Give the selection a name and an optional category. Under **My markups**, search by name or category and use the pencil button to rename, recategorize or delete a saved item.

Each placement creates independent, editable annotations that you can undo together. Oversized selections shrink to fit the destination page. Your library is stored locally in the current app or browser profile. Clearing that profile’s site data removes the library. Links to pages within the original PDF and externally hosted images cannot be saved as reusable items.

### Build a notebook

Choose a cover, page size, orientation and paper template. Keep your notebooks alongside PDFs in folders, star the ones you use often, and drag open tabs into the order you want. Each document has its own undo history.

| Notebook covers and paper | Appearance and preferences |
| :---: | :---: |
| [![Selecting a cover in the notebook dialog](docs/screenshots/showcase-5-notebook-studio.png)](docs/screenshots/showcase-5-notebook-studio.png) | [![Light and dark themes with accent colors](docs/screenshots/showcase-3-settings.png)](docs/screenshots/showcase-3-settings.png) |

Switch between English and right-to-left Persian, choose a theme and accent color, and arrange the toolbar to match your writing hand.

### Read large PDFs

![A PDF in fullscreen with the floating tool palette and page controls](docs/screenshots/showcase-6-fullscreen.png)

Follow a footnote or table-of-contents link, then press **Alt + ←** to return to your reading position. In windowed fullscreen, you can hide the tab bar and keep the writing tools in reach.

The viewer prioritizes visible pages and nearby pages, recycles off-screen canvases and sharpens the view after zooming. Use the thumbnail sidebar to merge documents, extract selected pages or crop margins.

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

Use **Node.js 26** and npm for the full test suite. Start the development server at [localhost:3000](http://localhost:3000).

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
<summary><strong>Build desktop apps and browser extensions</strong></summary>

**Linux · Electron**

Install the Electron dependencies and the `zsync` package used to generate AppImage update metadata.

```bash
npm --prefix electron ci
npm run build:electron:linux
```

**Windows and macOS · Tauri v2**

Install Rust stable and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm run build:app
```

**Browser extensions**

```bash
npm run build
python3 scripts/package-extensions.py
```

The archives appear in `dist/`. See the [release workflow](.github/workflows/release.yml) for platform-specific packaging steps.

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
