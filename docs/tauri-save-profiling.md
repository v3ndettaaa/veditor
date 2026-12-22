# Profiling Tauri PDF saves

Use a local diagnostic build on Windows (WebView2).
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

## Manual GitHub Actions comparison

Run **Desktop Save Benchmark (Manual)** on a trusted revision. Leave **smoke**
checked for one control run per operation and build. Clear it for all three
fixtures with one discarded warm-up and three measured runs per case. Each
trial launches a fresh process, opens a disposable PDF, adds a pen stroke,
then runs Save, editable Save As to a new file, or editable Save As over an
existing copy. The warm-up primes system caches across launches.

Select **tabs** alone on Windows or Linux to measure two independent copies
of the scan and a read-only view of the first. Three fresh processes each open
the two files, check that the view shares the first PDF buffer but has its own
ink snapshot, switch six times, close the other tabs and save the first.
The driver checks the untouched second file, the ink and the backup.
The smoke variant runs once with the small control. Tab checkpoints sample
process-tree RSS after 1.5 seconds of settling, then 10 seconds after closing
the last tab. Garbage collection is not forced. These measurements include
worker and rendering caches. Switch time ends when the correct first page
is rendered and its drawing surface passes hit testing.

For a paired tab comparison select **compare_tabs** alone and clear **smoke**.
Each runner builds the selected revision and the pre-sharing baseline
`567dfad` with the same benchmark scripts. The baseline uses the original tab
handlers and must allocate a separate read-only buffer. The selected build
must share the source buffer. Both must preserve an independent ink snapshot.
The driver discards one warm-up pair and alternates order for four measured
pairs. Compare medians within each OS. Switch statistics cover 24 switches
per version. With **smoke** each version runs the small control once.

To compare transfer strategies on one Windows runner, select **tune_open**
alone and clear **smoke**. The diagnostic build compares serial 8 MiB reads,
16 MiB reads with one chunk of read-ahead and binary Tauri channels with
4 or 8 MiB messages. The regular Windows build streams PDFs of at least
16 MiB using 8 MiB messages. Smaller PDFs use sequential reads. If delivery
fails, the reader checks the file metadata and rewinds the same descriptor
once, restarting the hash and filling the destination from offset zero.
Only `open-probe` builds allow overriding the transfer strategy. Electron fetch bodies and Tauri channels feed the same
ReadableStream consumer. Tauri grants up to four messages per pull and waits
for both ordered delivery and command completion before the next pull.
WebView2 still uses Tauri IPC for each binary message.

Each trial opens a fresh copy of the scan. After the opening measurement,
the harness hashes the assembled document independently and compares it with
the native digest before checking incremental Save and the backup. After
a warm-up per mode, four rounds rotate the starting mode. With **smoke** this
only checks one control PDF per mode. The experiment confirms the actual
mode and chunk size reported by the app before accepting any results.

- transferMs includes the entire native read, fingerprint, IPC, assembly and
  close. readMs and hashMs sum Rust read and digest updates. copyMs totals
  JavaScript buffer copies. These overlap with read-ahead enabled. Subtracting
  them from transferMs cannot isolate IPC time.
- outsideTransferMs is inputReadyMs minus transferMs. It includes setup,
  session handling and rendering outside the transfer interval.

To compare incremental Save strategies on Windows, select **compare_save**
alone and clear **smoke**. Both modes use one executable with the
`save-overlap-probe` feature and the same PDF reader. One warm-up pair precedes
four measured pairs per fixture in alternating order. The scan compares serial
Save with staging the independent backup while the new PDF syncs. Both text
trials remain serial. With **smoke** the small control only checks the serial path.

The experiment requires an incremental Save to the original of at least 16 MiB.
A Windows read handle excludes writers and renames during overlap. Failure to
obtain the handle or start the worker falls back to serial execution. The driver
rejects a scan trial if the requested strategy was not used. Both files must
sync and the target must pass its conflict checks before backup promotion.
Only then can the original be replaced. Compare saveMs and commitMs directly.
With overlapped set to 1, syncMs and backupAndVerifyMs can run concurrently.
Ordinary builds always use serial Save.

For a Windows opening comparison, select **compare_open** and clear **smoke**.
This overrides the platform selection. The runner builds the sequential 8 MiB revision
`bec4013` and the selected revision with the same timing harness. Each opens
fresh copies of the same scan and text fixtures and performs incremental Save.
The harness verifies the assembled bytes and fails if the new scan reader
falls back to sequential transfer. The first pair per fixture is discarded. Four measured pairs alternate order.
Compare the before and after medians and individual input and Save times in
the notices. The lists for input, Save, staging, sync and backup all follow the
measured pair order. Each notice also shows the median Save phases, peak
memory during Save and worst frame gap.
With **smoke** selected this runs just one control pair without a warm-up.
The comparison omits Save As and full exports.

By default Windows runs the release Tauri executable with the default and full
write paths on the same runner. The harness checks the transferred bytes to
catch silent fallback. For incremental Tauri saves it checks that the file grew
by exactly the payload size and hashes the entire original prefix of the output
after timing and memory sampling. Linux runs the Electron host under Xvfb as a reference.
The diagnostic build bypasses session restore and supplies the native picker
result. The regular Save As dialog, conflict checks, writes and tab cleanup
still run. PyMuPDF checks page count, text, rendering and editable ink.
The driver checks source and backup hashes and fails on timeout.

Only save-metrics.json is uploaded per platform. Compare medians within one
runner. Hardware and display scheduling vary across hosted runners. Confirm
perceived parity using packaged builds on comparable physical machines.

- Opening times start after a 3.5 second startup delay. openMs measures
  the open call. pageMs waits for the rendered first page with the loading
  overlay dismissed. inputReadyMs also checks that the drawing canvas
  receives pointer hit tests. This does not measure physical pen latency.
  openPeakMiB samples process-tree RSS until input is ready.
- saveMs covers the editor save call through completion, including automated
  dialog handling for Save As. maxFrameGapMs measures time between animation
  callbacks within that interval, including the partial first and last frames.
- startMiB and peakMiB sample process-tree RSS around the save at roughly
  25 ms intervals. closedMiB is sampled about two seconds after tab close.
  Shared pages may be counted twice, short spikes may be missed and detached
  processes can fall outside the tree.
- payloadBytes counts PDF data passed to Tauri. It excludes native disk copies.
  Each case includes individual runs and medians.
- Tauri profileMs covers the profiled interval after any picker. beginMs is
  incrementalBegin for incremental output and begin for full export. seedMs
  falls inside beginMs. writeAndHashMs falls inside streamMs. syncMs,
  backupAndVerifyMs and publishMs fall inside commitMs. Compare these components
  separately to avoid counting time twice. Inapplicable fields are omitted.
  Missing required timings fail the trial.

Use a disposable runner. The harness ends the launched host after each trial.
It uses temporary build and PDF directories and a dedicated Tauri identifier.
