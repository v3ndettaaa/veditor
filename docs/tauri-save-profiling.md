# Profiling Tauri PDF saves

Use a local diagnostic build on Windows (WebView2) or macOS (WKWebView).
Start from a locked install as described in CONTRIBUTING.md. Generate disposable
fixtures once with Node 26 and keep those same files for both builds.

```sh
node scripts/tauri-save-fixtures.mjs
```

The script prints a new temporary directory and file sizes. The control has
three text pages, the text stress case has 700 pages, and the synthetic scan has
680 grayscale pages (about 680 MiB). Allow several GiB for working copies,
temporary files and backups. Use a separate test account or profile.

## Build and collect

Set the flag in the parent shell so Vite and Cargo both see it. Use a release
build with the inspector enabled for local testing only. Do not distribute it.

macOS

```sh
VITE_TAURI_SAVE_PROFILE=1 npm run tauri -- build --no-bundle --features tauri/devtools
```

Windows PowerShell

```powershell
$env:VITE_TAURI_SAVE_PROFILE = '1'
try { npm run tauri -- build --no-bundle --features tauri/devtools }
finally { Remove-Item Env:VITE_TAURI_SAVE_PROFILE }
```

Launch the release executable and open the WebView inspector. Filter the console
for `[veditor:tauri-save]`. Each completed Save or editable PDF Save As produces
one JSON record. Confirm a successful nonempty write includes `native`. The app sends
no measurements over the network and creates no profiling files. Rebuild without
the flag and devtools for normal use.

## Comparing full and incremental output

The normal build enables incremental output for eligible native edits. For the
control build, also set `VITE_TAURI_INCREMENTAL_SAVE=0` in the build environment
and run the same command. Unset it for the incremental build. Keep separate
copies of the executables. This switch only affects Tauri and requires a rebuild.
It can also be used to revert to full saves without changing file formats or
session storage.

The `delta` phase includes building an incremental update. `incrementalBegin`
includes staging the base and checking its revision in Rust. Within that phase,
`native.seedMs` measures reading, copying and hashing the base. The following
stream contains only the new delta. An empty update to the original verifies
the file and ends without a stream, commit or native timing block. An empty
update to a copy still publishes a file.

An unsupported document can have both `delta` and `export` phases. A stale
source during Save As can also lead to full export from the in-memory snapshot
with the same picker-time destination checks. Separate those cases from
successful incremental runs. A source conflict on Save or a destination
conflict, lock, disk error or recovery failure must stop the operation.

## Protocol

1. Record the commit and local diff, OS, WebView version, hardware, volume type,
   free space and power mode. Keep the window visible and inspector setup fixed.
2. Open a fresh working copy, draw the same short pen stroke on page one and
   perform one operation. Test Save, editable Save As to an absent path, and
   editable Save As over a different disposable copy of the input separately.
   Keep default view colors, all pages, no flattening or password. Exclude
   picker interaction. Repeat with a fresh source and destination for each run.
3. For each combination use one warm-up and at least three measured trials.
   Report the median of successful runs, range, worst frame gap and all failures.
   Compare on the same machine. Measure process memory separately with OS tools,
   including the associated WebView processes. Record the metric, idle value,
   peak during save and value 30 seconds after closing the document.
4. Reopen outputs independently. Check page count, first and last page text,
   image content and editable ink. Check the original and backup against the
   initial bytes. Save As must retain the original association and unsaved edits.
   Keep repeated saves, rotations, page changes, conflicts and recovery as
   separate correctness cases.

## Reading the record

- `totalMs` runs from destination checks after the picker (or preparation
  for an already open file) through the success notification. It excludes
  background persistence. `phasesMs` splits that interval into destination
  checks, preparation, PDF export, pre-write work, begin, stream, commit and
  finish. Failed operations may include cleanup and diagnosis in the last phase.
- `payloadBytes` and `chunks` count acknowledged raw PDF payloads only.
  `stream` includes buffer copies, IPC, scheduling, Rust writes and progress UI.
- `native.writeAndHashMs` is part of streaming. `syncMs`,
  `backupAndVerifyMs` and `publishMs` are parts of commit. A new file has
  no backup. Never add native times to the outer durations. The difference
  between stream time and write time includes more than IPC.
- `maxFrameGapMs` measures animation callback gaps including partial intervals
  at both ends. It is not stylus latency. Report unavailable measurements as
  missing. Browser benchmarks and Rust unit tests cannot establish WebView speed.
