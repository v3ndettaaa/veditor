# Contributing to veditor

## Making changes

- Use English for code, comments and commit messages. Follow nearby TypeScript conventions and reuse existing components.
- Match the surrounding interface, including spacing, icons, typography and colors. Check light and dark themes, keyboard access, English and right-to-left Persian layouts.
- Run `npm run lint` and `npm test` before committing. For desktop changes, also run `npm run build:desktop`. See [Development](README.md#development) for setup.
- Use a short commit subject that describes what changed. Include the version in release commits.

## Before committing or pushing

Review the changes since the last release. Record each user-visible change under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) in the same commit. Describe what users can do or what problem was fixed. Skip internal housekeeping and duplicate entries.

Use the headings `### English` and `### فارسی`. Write one plain-text Markdown bullet per change in each language, in matching order. The update notification displays these lines directly.

## Preparing a release

1. Update the version in the app, browser manifests, desktop packages, distribution manifests, export metadata and version-specific tests. Preserve historical changelog entries.
2. Move the pending notes into a new `## [X.Y.Z]` section matching `package.json`. Leave an empty `## [Unreleased]` heading at the top.
3. Run `node scripts/release-notes.mjs` and review both languages before pushing. GitHub Actions validates the current section and publishes it as the release description. English appears first, with Persian in an expandable section.
