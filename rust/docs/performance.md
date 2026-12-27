# Performance reference and comparison plan

[Phase 0 index](../README.md) · [Six raw runs and computed medians](../reference/measurements.json)

## What was measured on 2026-12-27

Desktop web bundle from a clean archive of `1f6a29a`, Arch Linux x86_64 (7.3.9-arch1-1), Ryzen 5 5500U, about 15 GiB available to the OS. Node 26.15.1, npm 12.2.3, existing local dependencies, Playwright 1.66.1, one worker, 1366 × 850. The expected browser revision 1260 was absent. We set `CHROMIUM_PATH` to the installed Chromium headless shell 151.0.7922.34 (revision 1234). All six measured tests passed. No controlled power, background-load or GPU configuration. These results describe this run only.

The [fixture generator](../../scripts/pdf-fixture.mjs) creates Letter pages with numbered text. The scan case adds one 1024 × 1024 uncompressed grayscale image per page. Each row is the median of three runs per case. Each cell shows **text (700 pages) / scan (256 pages)**.

| Operation | Total ms | p95 frame gap ms | Worst frame gap ms¹ | Peak JS heap MiB |
| --- | ---: | ---: | ---: | ---: |
| Open | 1519 / 1468 | 170 / 124 | 249 / 134 | 18 / 325 |
| Draw | 1079 / 655 | 77 / 55 | 98 / 63 | 19 / 274 |
| Save | 304 / 2643 | 51 / 34 | 51 / 153 | 26 / 275 |
| Scroll | 1438 / 1339 | 46 / 37 | 81 / 77 | 22 / 273 |
| Zoom | 1466 / 1632 | 41 / 50 | 82 / 72 | 28 / 274 |
| Sidebar | 1130 / 1153 | 29 / 33 | 35 / 35 | 19 / 275 |

¹ Median of each run's maximum. Scan save varied from 1871 to 2908 ms. Both zoom scenarios had a median of one preview exit.

The [benchmark](../../e2e/editor.perf.mjs) measures automated actions in Chromium, including Playwright overhead. Draw includes tool activation, a mouse drag and an undo assertion. Wheel operations include 300 ms settling. Frame gaps sample animation callbacks. Save writes an isolated browser file. **These values cannot establish pen latency, native save speed, total RAM, GPU cost or improvement over the installed product.**

## Reproduce the web reference

In a disposable copy of the reference revision with Node 26, run the commands below. Use the matching Chromium executable for direct comparison. For a different browser, record a new baseline. The [reporter](../../scripts/performance-report.mjs) reads all metrics in the default test output directory, which the next Playwright run replaces.

```sh
npm ci
npm run build:desktop
CHROMIUM_PATH=/path/to/chrome-headless-shell npm run test:perf -- --repeat-each=3
node scripts/performance-report.mjs
```

Save the resulting summary and individual samples outside the test output directory. Follow [the original comparison rules](../../CONTRIBUTING.md#performance-comparisons) for web regressions. Keep the native series separate.

## Native comparison protocol for phases 1–8

1. Compare the v11.3.0 Electron release on Linux and Tauri release on Windows against the Rust **release** build on the same machine per OS. Record build IDs, OS/session, GPU and driver, device, refresh rate, viewport, scale, power mode and cache limits. Split cold launch from warm reopen.
2. Generate the two PDFs once using the linked fixture generator. Record file sizes and hashes, then copy identical bytes for both apps. Add [native save stress files](../../docs/tauri-save-profiling.md), [editable ink](../reference/ink.pdf) and a mixed Persian/English document. Use isolated profiles, disposable destinations and local files.
3. Alternate builds, one warm-up then at least five measured repetitions each. Retain raw samples, median, range and failures. For frames and input, collect per-event p95 and worst intervals during continuous interaction. Do not fold failed runs into successful timings.
4. Time launch → interactive shelf and open request → first readable page separately. Exercise the same scroll distance, 12 zoom steps in and out, thumbnail scrolling, tab switch, 10 seconds of strokes and a 20-cycle open/close loop. Verify the final page, zoom and stroke count.
5. Capture present intervals during motion. Measure input receipt → submitted frame separately from pen-to-display latency, which requires hardware measurement. Measure whole-process-tree PSS on Linux or private bytes on Windows, plus GPU allocations separately where available. Record idle, peak, after close +30 s and cache bytes. Never compare these counters across operating systems or add shared GPU memory twice.
6. Later measure save request → verified publication for small edits, Save As and full flatten separately. Exclude picker time. Reopen every output independently and verify the [compatibility cases](compatibility.md). Keep release and diagnostic builds separate.

### Proposed thresholds to test

- At 60 Hz aim for p95 frame intervals ≤ 20 ms during steady motion and flag stalls over 50 ms. Aim for a p95 below one 16.7 ms frame from input receipt to submission. Record higher refresh rates separately.
- Investigate a median slowdown over 10% and 100 ms for open/save, or an increase over 10% and 32 MiB in peak process memory, against matched native runs. Repeat noisy comparisons before drawing conclusions.
- Fail a case on lost edits, orphaned jobs, stale tiles, persistent growth across repeated close cycles or a broken file, even if faster. Report unmeasured cases as pending.

These are initial engineering targets. Native results are pending on Windows, Linux Wayland and Linux X11.
