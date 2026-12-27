# Preserve documents and libraries

[Phase 0 index](../README.md) · The reference implementation is v11.3.0. Test on copies. The first GPUI prototype opens files read-only and keeps edits in memory.

## Known sample

[ink.pdf](../reference/ink.pdf) is a synthetic document saved by the original desktop bundle in Chromium using [prepareFile, draw and save](../../e2e/editor.mjs). Three 612 × 792 pt pages contain “Page 1” through “Page 3”. Page 1 has one editable pen stroke, 19 coordinate pairs, width 3, an appearance stream, ID `l65liio` and an incremental update. The other pages have no annotations. The original file was inspected with pdfinfo, pdftotext and pdf-lib. This fixture covers one save path only.

Open it with the new reader, ensure only one stroke appears, select and move it, undo, save a copy twice and reopen in both versions. Confirm one editable stroke and intact text. Delete it, save and reopen again. Confirm zero strokes, including in an independent reader. Test flatten separately for one visible, non-editable mark. Never overwrite the fixture.

## PDF contract

| Case | Required behavior | Reference |
| --- | --- | --- |
| Native ink, highlights and shapes | Resolve IDs and appearances before painting. Preserve foreign and unknown annotations. Remove only edits known to be deleted. Avoid painting both imported and original marks | [Ink](../../src/core/native-ink.ts), [native annotations](../../src/core/native-annotations.ts), [tests](../../tests/native-annotations.test.ts) |
| Veditor-specific metadata | Read catalog `VEditorState` v4 with bookmarks, composite annotations and optional form values. Preserve `VEditorNative`, `VEditorData`, `VEditorManaged`, link IDs and composite stamps. Preserve unknown data or stop if a write would discard it | [Catalog and links](../../src/io/pdf-export-shared.ts), [round trips](../../tests/pdf-roundtrip.test.ts) |
| Page changes | Test rotation, crop offsets, inserted, reordered, removed, merged and extracted pages. Remap links, bookmarks and annotations. Check undo after a page move with unchanged page count | [Page operations](../../tests/page-ops.test.ts), [revision logic](../../src/io/save-policy.ts) |
| Form values, formulas and text | Keep field values and visible appearances consistent. Preserve vector formulas and selectable source. Verify Persian shaping, selection and clipboard order after export | [Forms](../../src/core/pdf-forms-writer.ts), [formula streams](../../src/core/pdf-formula.ts), [text layout](../../tests/pdf-text-layout.test.ts) |
| Editable vs flattened | Save As keeps the original association and dirty edits. Flatten on a separate output must preserve visible marks exactly once and omit editable Veditor payloads. Reading tints enter output only when requested | [Save As](../../tests/save-as-incremental.test.ts), [export](../../tests/export.test.ts) |

### Publication rules

Freeze the snapshot and capture file identity and revision at open or picker time. Serialize writes to a destination. For a supported incremental update, stage the verified base and append only the delta. A format limitation may allow full export if it preserves the same semantics. Conflicts, aliasing, failed verification or I/O errors must stop unsafe replacement. Never overwrite by truncating the source.

Reuse the design and tests in [atomic_write.rs](../../src-tauri/src/atomic_write.rs) and [Electron atomic write](../../electron/atomic-write.cjs). Verify the staged file, backup and destination before publication. On failure keep recovery material and explain the error. On success mark only the saved revision clean. Test same-size external changes, aliases, repeated saves, empty edits, disk full, locks, cancellation, interrupted writes and edits during save. Include password-protected and unsupported documents. See [incremental tests](../../tests/pdf-incremental.test.ts) and [atomic-write tests](../../tests/atomic-write.node-test.cjs).

## Profile migration is separate from opening a PDF

- [veditor-db v5](../../src/io/storage.ts) contains documents (including binary blobs), recent metadata, signatures, versions, PDF templates, custom covers, file handles and recovery entries. Preserve notebook-only content even when no external PDF exists.
- [veditor-markups v1](../../src/io/markup-library.ts) stores a catalog and payloads together. Preserve their IDs. Include folders, order, stars, trash, [linked paths](../../src/io/library-sync.ts), [tool settings](../../src/core/store.ts), [toolbar profiles](../../src/core/toolbar-profiles.ts) and shortcuts. Treat browser handles as nonportable and offer relinking.
- [AutoRecover v1](../../src/io/autorecover.ts) needs a matching source revision. Keep unresolved snapshots available. [Undo spill](../../src/core/undo-spill.ts) is temporary session storage. Neither replaces the original PDF.
- Prototype a versioned, offline export from each old runtime using a copied test profile. Import into an empty staging profile, validate counts, IDs, blob hashes and links, then reopen sample notebooks and compare. Retry must avoid duplicates. Report missing or unsupported items and retain the old profile for rollback. Never infer an empty library from a failed import.

No migration or PDF writer has been implemented in this phase.
