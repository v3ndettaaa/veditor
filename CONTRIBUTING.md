# Contributing to veditor

## Making changes

- Use English for code, comments and commit messages. Follow nearby TypeScript conventions and reuse existing components.
- Match the surrounding interface, including spacing, icons, typography and colors. Check light and dark themes, keyboard access, English and right-to-left Persian layouts.
- Run `npm run lint` and `npm test` before committing. For desktop changes, also run `npm run build:desktop`. See [Development](README.md#development) for setup.
- Use a short commit subject that describes what changed. Include the version in release commits.

## Quality checks

Use Node.js 26 and `npm ci`. Keep both npm lockfiles and `src-tauri/Cargo.lock` in sync with their manifests, including release version changes. Avoid regenerating unrelated dependencies. Release packaging uses locked installs.

`npm test` runs Vitest and the Node test suites. The PDF export tests require `qpdf`, `pdftotext` and `pdftoppm` on your PATH. On Debian or Ubuntu, install them with `sudo apt-get install qpdf poppler-utils`.

CI runs these checks along with type-checking, the desktop frontend build and Playwright on pull requests and all branch pushes (including `main`). `Release` also runs CI before creating or updating a release.

For browser tests, follow [Development](README.md#development). Set `CHROMIUM_PATH` to use a local Chromium executable instead of the Playwright download. Tests serve the built desktop frontend on localhost port 5371. Rebuild after editing the app. The file picker returns an isolated browser file so save tests never write to user documents.

### Performance comparisons

After building the desktop frontend and installing Chromium, run:

```bash
npm run test:perf -- --repeat-each=3
node scripts/performance-report.mjs
```

Save `test-results/summary.json` outside `test-results` before running Playwright again. Pass the saved path to the report script to compare runs. Use the same hardware and browser. The PDF performance workflow compares with the last successful main push when a matching Chromium version is available. It warns on median increases above 30% and a metric-specific noise floor. These warnings do not block releases.

The benchmark uses synthetic 700-page text and 256-page grayscale image PDFs. It measures the browser path, including automation overhead and a 300 ms settling interval after wheel input. Frame gaps measure animation callbacks, not hardware input latency. JS heap samples exclude native and GPU memory. Check native saves, stylus input and longer sessions on the target platform separately.

For native Windows measurements, follow [Profiling Tauri PDF saves](docs/tauri-save-profiling.md).

## Before committing or pushing

Review the changes since the last release. Record each user-visible change under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) in the same commit. Describe what users can do or what problem was fixed. Skip internal housekeeping and duplicate entries.

Use the headings `### English` and `### فارسی`. Write one plain-text Markdown bullet per change in each language, in matching order. The update notification displays these lines directly.

## Preparing a release

Pushing to `main` runs CI and the PDF performance benchmark without creating or updating a GitHub Release or overwriting existing release assets. Releases are published only when pushing a `vX.Y.Z` tag that matches `package.json` (mismatched tags are rejected before any release is created or modified) or by running the `Release` workflow manually via `workflow_dispatch`.

To verify native Tauri atomic-write behavior on Windows without publishing, manually dispatch `Tauri Rust Tests (Manual)` (`.github/workflows/tauri-rust-tests.yml`) from `main`.

1. Update the version in the app, desktop packages, distribution manifests, export metadata and version-specific tests. Preserve historical changelog entries.
2. Move the pending notes into a new `## [X.Y.Z]` section matching `package.json`. Leave an empty `## [Unreleased]` heading at the top.
3. Run `node scripts/release-notes.mjs` and review both languages before tagging and pushing. GitHub Actions validates the tag against `package.json`, validates the current changelog section and publishes it as the release description. English appears first, with Persian in an expandable section. Start each bullet with a short sentence describing the change. The first sentence is bold on GitHub. Keep the two note markers in the generator so the in-app updater can extract just the lists.
4. The final release job reads uploaded assets after both build jobs settle and links only available packages. To preview the table locally, run `gh release view "v$(node -p 'require("./package.json").version')" --json assets --jq '.assets' > /tmp/veditor-assets.json` for an existing release, then `node scripts/release-notes.mjs /tmp/veditor-assets.json`.
