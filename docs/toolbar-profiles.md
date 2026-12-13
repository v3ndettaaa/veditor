# Toolbar profiles and recent documents

## Using the toolbar

A fresh installation starts with Pan and Select. Use the arrow beside Select to choose Lasso or Text Select. Text Select targets the PDF text layer even where an annotation overlaps it. Scanned pages need a text layer. Lasso is unavailable in read-only mode.

Use **+** to add a favorite. Choose a configurable tool again to add an independent preset. For example, keep two pens with different colors. Double-click the pen to open its controls. Basic keeps a constant width, Pressure follows stylus pressure, and Calligraphy sweeps a fixed 35° flat nib whose apparent width changes with direction. Each mode remembers its last width and opacity (5–100%). The preview shows a sample stroke with simulated pressure. Highlighter Pressure Sensitivity is available in the highlighter panel and Input settings. Custom highlighters keep their own pressure preference. The two tools share the pressure curve and strength. Disabling the old pressure switch migrates to Basic and a fixed-width highlighter unless an explicit newer preference exists.

Drag onto the center of a favorite to group the two tools. A highlighted outline indicates grouping. A thin line at an edge indicates reordering. Open the arrow and drag a member to an edge or the **+** button to detach it. This also works for Lasso and Text Select. Drop either back onto Select to return it to the menu. Alt+Shift+Arrow groups with a neighbor. Alt+Arrow on a menu item detaches it.

Hold a favorite and drag to move it. Drop it on the bin to remove it. Right-click or focus it and press Delete for the same action. Undo is available for 4.5 seconds in the current profile. With keyboard focus on a favorite, use Alt and the arrow keys to reorder. Pan and Select remain pinned. The advanced toolbar preferences can restore hidden presets. Reset returns the current layout to its two navigation tools and clears its custom presets.

## Storage and exchange

The profile menu at the start of the toolbar creates a copy of the current layout with **New profile**. Names are unique, trimmed and limited to 60 characters. The last profile cannot be deleted. Switching profiles activates Pan.

The existing local storage key `veditor_toolbar_layout` keeps the active layout at the root, with its name and the other layouts alongside it. Existing saved layouts become Default, including the previous favorites, order and custom slots. Lasso moves into Select. Unknown local tool IDs are dropped when reading a layout. There is no fixed favorite count. Browser storage and available memory limit large collections.

Export writes the current visible tool order, groups and custom presets to JSON. Built-in tool preferences remain app settings. Hidden presets, other profiles and document contents are omitted. A minimal import looks like this.

```json
{"version":1,"name":"Study","tools":["hand","select","highlighter","pen"]}
```

Imports are limited to 1,000,000 bytes in the file chooser. The importer accepts `pan` as an alias for `hand`. Custom IDs require corresponding definitions in `customSlots`. Duplicate or unknown tool IDs and invalid preset settings reject the file. An imported name collision adds a numeric suffix and keeps the existing profile.

Home shows up to ten available documents in recent-open order. Opening or switching to a writable document moves it to the front. Read-only copies, background saves and scans do not create new entries. Up to 40 IDs and the collapsed state are stored locally. Initial ordering uses existing library timestamps. Deleted and trashed documents are filtered out.

## Manual checks

1. Start with fresh storage, then test an older layout containing hidden tools and custom presets. Check navigation and the correct visible favorites in both cases.
2. Add two pens and a shape. Clone the profile, reorder by holding and dragging, remove with the bin, undo, remove with Delete, then switch back. Verify that the original layout is unchanged. Reload and repeat with the keyboard and a right-to-left locale.
3. Rename, export and reimport. Verify the suffixed name, tool order and preset settings. Replace an ID with an unknown name and verify that import fails without changing the current profile.
4. Draw light and heavy strokes in each mode, then dots and diagonal lines. Switch modes and verify width and opacity restoration. Save both editable and flattened PDFs. Check the marks in another reader and reopen editable ink in VEditor.
5. Click the fullscreen icon. Verify the menu appears first. Choose Full screen and exit with Escape. Repeat with Full screen (in window) and verify the operating system window size stays unchanged. The top edge reveals the header. Native fullscreen depends on platform support.
6. Open eleven different documents, revisit one and return Home. Verify the ten most recent appear in order, collapse and reopen the section, restart and open a file from the list. A document already open can trigger the existing session chooser.
