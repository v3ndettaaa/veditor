# Phase 2 — Headless Linux Native Comparative Benchmark (`main` Electron vs Rust Release)

> **Status:** Completed two full paired alternating native benchmark series on headless Linux X11 (`Xvfb`, software rendering, isolated profiles) on **2026-12-27**, comparing legacy `main` (`v11.3.0`, commit `1f6a29a` on Electron `45.8.2`) against both the **pre-optimization Rust release** and the **optimized Rust release** (`RenderSession` + file-backed `>25 MiB` PDF sources).
>
> Both runs occurred while other agents were active on the same workstation; exact build-contention windows are documented below. Hardware-accelerated Wayland/X11 (RADV), GPU VRAM counters, Windows x64 (D3D11), and save/pen-hardware benchmarks remain pending per [performance.md](performance.md).

## 1. Tested Builds & Binary Identities

All raw JSON files preserve full environment metadata, SHA-256 checksums, warm-up runs, and all individual measured trials. Neither `main` nor any Rust source file was modified by the benchmark harness.

| Build | Role | Source / Artifact Identity | Build Timestamp (`+0330`) | Raw Data |
| --- | --- | --- | --- | --- |
| **`main` (`v11.3.0`)** | Legacy desktop baseline | Clean `git archive` of `1f6a29ab1129a979b3aff1b64bc31792c787b8f7`, `npm run build:desktop` in scratch, launched on Electron `45.8.2` (`linux-x64`) | Built in scratch (`rust/target/qa/bench2/main-src`) | Paired in both JSONs |
| **Rust Pre-Optimization** | Baseline before render/file-backed optimization | Snapshot of `rust/target/release/veditor` · Size `55,161,664` B · SHA-256 `353be514fbc347e0d0a0398f5df46503ed3a51996f196e5e3e43173487562135` · BuildID `0504246ed45a8a3d9b67007797ba48ad4a4ce5f7` | `2026-12-27 22:03:12` | [phase2-baseline.json](../bench/phase2-baseline.json) |
| **Rust Optimized** | Post-optimization (`RenderSession` + file-backed `>25 MiB` sources) | Snapshot of `rust/target/release/veditor` · Size `55,655,440` B · SHA-256 `867d40a2c6aae0187d923a19c754e7747ca27cf1514c8c9b6ef27eb35ba22797` · BuildID `8206440f05fbc113f9003e3b2b4dc014483b92c9` | `2026-12-27 22:47:40` | [phase2-optimized.json](../bench/phase2-optimized.json) |
| **Latest on disk (unmeasured)** | Subsequent rebuild while `phase2-optimized` was running | `rust/target/release/veditor` · Size `55,657,080` B · SHA-256 `c1c548e578265a230986c693f2d22486b5bebb95ec904d6ed15e8ce87bf73de4` · BuildID `261cb1dfce17720ed5d53fd5b47f600caa589d89` | `2026-12-27 22:52:21` | Re-run with command in §6 |

## 2. Test Environment & Identical Fixtures

- **Host:** Arch Linux `x86_64`, kernel `7.3.9-arch1-1`, AMD Ryzen 5 5500U (6 cores / 12 threads), `13.48 GiB` RAM visible to OS.
- **Virtual display & graphics isolation:** Each individual trial launches inside a fresh isolated `xvfb-run -a -s "-screen 0 1600x1000x24 -nolisten tcp"` + `dbus-run-session`, with `WAYLAND_DISPLAY`, `XDG_CURRENT_DESKTOP`, `HYPRLAND_INSTANCE_SIGNATURE`, and `ELECTRON_RUN_AS_NODE` unset, and per-trial fresh `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_RUNTIME_DIR`, and Electron `--user-data-dir` under `rust/target/qa/bench2/profiles/`.
- **Graphics path:** `Xvfb` has no DRI3 extension, so both apps run software compositing/rasterization (`VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json` for Rust/GPUI `llvmpipe`; Chromium software fallback for Electron). Window geometry is forced to `1366×850` at `(0, 0)` immediately upon X11 map.
- **Identical PDF fixtures** (byte-identical inputs passed on CLI to both apps, SHA-256 verified before each series):
  - `rust/target/qa/text.pdf` — **700 pages**, `149,476` bytes (`0.14 MiB`), SHA-256 `ba638edf36ed8cfeb52ab4049ead93bd4d916d01faa1fcaa4f55fe8d50a5481c`
  - `rust/target/qa/scan.pdf` — **256 pages** (1024×1024 uncompressed grayscale scan per page), `268,555,652` bytes (`256.11 MiB`), SHA-256 `9b8dcee343fa8906d3cddccfcf9ef8a4aabcce2e715f631e5ac305acf88bbd05`

## 3. Native Measurement Methodology

Implemented in [native_bench.py](../bench/native_bench.py) and wrapped by [run_phase2_bench.sh](../bench/run_phase2_bench.sh) (external X11 black-box harness; no Playwright, no web-bundle timing, no CPU-only probe):

1. **Paired alternating schedule:** For each fixture, 1 warm-up trial per app (excluded from statistics), followed by **5 paired alternating measured runs** with ABBA pair-order counterbalancing (`main→rust`, `rust→main`, `main→rust`, `rust→main`, `main→rust`) = 24 isolated trials per series. All 48 trials across both series succeeded (`0` failures).
2. **Open-to-first-readable-page:** Monotonic clock from process spawn to X11 framebuffer verification via in-process `libX11` `XGetImage`:
   - `scan.pdf` (both apps): all 4 interior quadrants of Page 1 (`TL/TR/BL/BR`, crossing Rust's 512px tile boundary and clear of Electron's toolbar/toasts) show the decoded grayscale stripe pattern (`mean horizontal |Δ| > 25` and `mean |R-B| < 10`).
   - `text.pdf` (Rust): interior Page 1 white paper (`mean > 245`) **and** rendered `"Page 1"` dark glyphs (`>= 100` dark pixels strictly inside the page margins, excluding the 2px border).
   - `text.pdf` (Electron): central loading overlay fully cleared (`>= 99.8%` pure white in viewport center) **and** active document zoom pill rendered (see §5 for the `218%` Fit-Width centering note).
   - Verification PNGs from the final measured run are saved in `rust/target/qa/bench2/verify/<label>/` and were visually audited.
3. **Heavy continuous scroll responsiveness:** Pointer at `(760, 460)`, **48 wheel-down ticks at 60 Hz (`16.67 ms` cadence, `800 ms` active)** injected via `libXtst`, followed by up to `1.5 s` settle (stopping after `400 ms` quiet). Window presents are captured directly from the X server via `XDamageNotify` (raw rectangles coalesced within `2 ms` into distinct frame presents). Reported metrics: active presents, inter-present gap median/p95/max, stalls `> 50 ms`, `input→present` p95 latency, and settle time.
4. **Heavy continuous zoom responsiveness:** Pointer at `(760, 460)`, **3 cycles × (4 Ctrl+wheel-in + 4 Ctrl+wheel-out) = 24 ticks at 30 Hz (`33.3 ms` cadence, `800 ms` active)** via `libXtst`, staying strictly inside both apps' valid zoom bounds without hitting min/max clamps, plus up to `2.0 s` settle. Measured via `XDamageNotify`.
5. **Whole-process-tree memory:** Walks `/proc/*/stat` from the launched root PID to collect the full process tree (6 OS processes for Electron: browser + GPU + renderer + zygotes/utility; 1 process for Rust) and sums `Pss:` and `Rss:` from `/proc/<pid>/smaps_rollup` after open, continuously at `80 ms` intervals during scroll and zoom, and `2 s` after interaction settles.

## 4. Measured Native Results

All cells show **median (min–max)** across the 5 paired measured runs. Ratios `< 1.00x` (negative `%`) mean Rust is lower/faster/smaller than `main` Electron (except *active presents*, where higher means more visual frames delivered during the 800 ms gesture).

### 4.1 Optimized Rust Release (`867d40a2c6aa`) vs `main` Electron (`1f6a29a`)

Source: [phase2-optimized.json](../bench/phase2-optimized.json) · Run window: `2026-12-27 22:51:18–22:56:48 +0330` · **Note:** A concurrent `cargo build` finished at `22:52:21`, overlapping `text.pdf` runs 1–4 and `scan.pdf` run 1; `scan.pdf` runs 2–5 ran after that build completed.

#### `scan.pdf` — 256 scanned pages, 256.11 MiB

| Metric | `main` Electron (median, range) | Rust Optimized (median, range) | Rust vs `main` |
| --- | ---: | ---: | ---: |
| Window mapped | 187 ms (177–304) | 209 ms (199–219) | 1.12x (+12.1%) |
| **Open → first readable page** | **1,764 ms** (1,709–5,003) | **877 ms** (862–947) | **0.50x (-50.3%)** |
| Scroll active presents (in 800 ms) | 49 (32–49) | 52 (50–53) | 1.06x (+6.1%) |
| Scroll active present gap median | 16.7 ms (16.7–17.2) | 15.8 ms (15.7–16.0) | 0.95x (-5.4%) |
| **Scroll active present gap p95** | **22.6 ms** (20.9–34.8) | **20.6 ms** (20.4–26.0) | **0.91x (-8.6%)** |
| Scroll active present gap max | 40.5 ms (38.8–196.4) | 32.2 ms (20.9–34.4) | 0.79x (-20.6%) |
| Scroll stalls > 50 ms | 0 (0–1) | **0 (0–0)** | — |
| **Scroll input → present p95** | **20.6 ms** (17.3–155.8) | **17.6 ms** (15.9–21.0) | **0.86x (-14.4%)** |
| Scroll last present / settle | 1,784 ms (1,486–1,841) | 1,797 ms (1,786–1,816) | 1.01x (+0.7%) |
| Zoom active presents (in 800 ms) | 25 (2–25) | **45** (7–49) | **1.80x (+80.0%)** |
| Zoom active present gap median | 31.1 ms (30.6–224.2) | 17.1 ms (16.0–113.8) | 0.55x (-45.0%) |
| **Zoom active present gap p95** | **46.5 ms** (45.2–224.2) | **33.8 ms** (27.4–139.5) | **0.73x (-27.4%)** |
| Zoom active present gap max | 49.9 ms (46.5–224.2) | 52.5 ms (34.5–146.7) | 1.05x (+5.3%) |
| Zoom stalls > 50 ms | 0 (0–1) | 1 (0–7) | — |
| **Zoom input → present p95** | **46.0 ms** (40.2–1,365.5) | **25.5 ms** (19.9–128.7) | **0.55x (-44.5%)** |
| Zoom last present / settle | 847 ms (834–2,455) | 849 ms (832–1,662) | 1.00x (+0.3%) |
| **Process-tree PSS after open** | **914.2 MiB** (887.7–934.2) | **190.6 MiB** (180.2–191.4) | **0.21x (-79.2%)** |
| **Process-tree peak PSS** | **1,098.7 MiB** (1,043.6–1,110.6) | **277.8 MiB** (256.9–288.7) | **0.25x (-74.7%)** |
| Process-tree post-idle PSS | 1,038.9 MiB (1,018.7–1,088.0) | 277.8 MiB (255.7–288.7) | 0.27x (-73.3%) |
| Process-tree peak RSS | 1,630.4 MiB (1,563.7–1,644.8) | 368.6 MiB (338.1–369.9) | 0.23x (-77.4%) |
| Max OS processes in tree | 6 | 1 | — |

#### `text.pdf` — 700 text pages, 0.14 MiB *(affected by concurrent build finishing at 22:52:21)*

| Metric | `main` Electron (median, range) | Rust Optimized (median, range) | Rust vs `main` |
| --- | ---: | ---: | ---: |
| Window mapped | 198 ms (187–316) | 311 ms (220–445) | 1.57x (+57.1%) |
| **Open → first readable page** | **1,562 ms** (1,497–2,462) | **1,631 ms** (907–1,696) | 1.04x (+4.4%) |
| Scroll active presents (in 800 ms) | 41 (36–43) | 22 (3–40) | 0.54x (-46.3%) |
| Scroll active present gap median | 20.6 ms (19.7–23.2) | 21.8 ms (16.6–279.7) | 1.06x (+6.1%) |
| Scroll active present gap p95 | 31.5 ms (25.9–33.5) | 132.6 ms (29.0–323.6) | 4.20x (+320.5%) |
| Scroll stalls > 50 ms | 0 (0–0) | 2 (0–6) | — |
| Scroll input → present p95 | 23.4 ms (20.4–29.4) | 126.8 ms (24.8–283.8) | 5.42x (+441.8%) |
| Zoom active presents (in 800 ms) | 24 (8–24) | 8 (5–49) | 0.33x (-66.7%) |
| Zoom active present gap p95 | 49.7 ms (47.9–157.7) | 142.2 ms (28.4–203.5) | 2.86x (+186.4%) |
| Zoom input → present p95 | 48.8 ms (45.7–240.5) | 116.8 ms (22.1–174.0) | 2.39x (+139.2%) |
| **Process-tree PSS after open** | **913.2 MiB** (908.1–960.4) | **176.6 MiB** (172.7–177.8) | **0.19x (-80.7%)** |
| **Process-tree peak PSS** | **1,708.1 MiB** (1,677.1–1,763.0) | **237.2 MiB** (218.3–271.1) | **0.14x (-86.1%)** |
| Process-tree post-idle PSS | 1,665.6 MiB (1,629.8–1,718.7) | 237.2 MiB (218.3–271.1) | 0.14x (-85.8%) |
| Process-tree peak RSS | 2,546.0 MiB (2,463.1–2,609.2) | 318.3 MiB (299.5–352.3) | 0.13x (-87.5%) |
| Max OS processes in tree | 6 | 1 | — |

> **Contention note on `text.pdf` frame gaps:** Notice the wide bimodal range on Rust Optimized `text.pdf` (`scroll p95: 29.0–323.6 ms`, `zoom p95: 28.4–203.5 ms`, `open: 907–1,696 ms`). On uncontended trials (e.g., pair 3: `scroll p95 30.9 ms`, `zoom p95 28.4 ms`, 49 zoom presents; pair 5 open: `907 ms`), Rust stays near 30 ms on `llvmpipe`, whereas under CPU contention from the concurrent `cargo build` / test processes, `llvmpipe` software Vulkan frames coalesce to 5–12 presents in 800 ms. Memory (PSS/RSS) is unaffected by CPU contention. Re-run on an idle host (§6) for clean `text.pdf` latency numbers.

---

### 4.2 Pre-Optimization Rust Baseline (`353be514fbc3`) vs `main` Electron (`1f6a29a`)

Source: [phase2-baseline.json](../bench/phase2-baseline.json) · Run window: `2026-12-27 22:44:29–22:50:29 +0330` · **Note:** Overlapped with the performance agent's `cargo build --release` (finished `22:47:40`), inflating upper-tail latencies for both apps during early runs.

| Fixture | Metric | `main` Electron (median, range) | Rust Pre-Opt (median, range) | Rust vs `main` |
| --- | --- | ---: | ---: | ---: |
| `text.pdf` | Open → first readable page | 1,704 ms (1,551–8,086) | 1,585 ms (977–4,951) | 0.93x (-7.0%) |
| `text.pdf` | Scroll active gap p95 / input→present p95 | 40.4 ms / 32.1 ms | 36.7 ms / 31.4 ms | 0.91x / 0.98x |
| `text.pdf` | Zoom active gap p95 / input→present p95 | 52.3 ms / 49.8 ms | 83.6 ms / 87.0 ms | 1.60x / 1.75x |
| `text.pdf` | PSS after open / Peak PSS / Peak RSS | 944.1 / 1,679.8 / 2,450.3 MiB | 171.0 / 245.4 / 326.5 MiB | **0.18x / 0.15x / 0.13x** |
| `scan.pdf` | Open → first readable page | 1,938 ms (1,929–4,403) | 1,004 ms (929–1,197) | **0.52x (-48.2%)** |
| `scan.pdf` | Scroll active gap p95 / input→present p95 | 25.8 ms / 23.8 ms | 22.0 ms / 19.9 ms | 0.86x / 0.84x |
| `scan.pdf` | Zoom active gap p95 / input→present p95 | 46.9 ms / 39.3 ms | 76.4 ms / 97.1 ms | 1.63x / 2.47x |
| `scan.pdf` | PSS after open / Peak PSS / Peak RSS | 925.6 / 1,092.8 / 1,625.5 MiB | 428.2 / 491.7 / 572.8 MiB | **0.46x / 0.45x / 0.35x** |

---

### 4.3 Pre-Optimization (`353be514fbc3`) vs Optimized (`867d40a2c6aa`) Rust Impact on `scan.pdf`

| `scan.pdf` Metric (Rust Release) | Pre-Opt (`353be514fbc3`) | Optimized (`867d40a2c6aa`) | Change |
| --- | ---: | ---: | ---: |
| Open → first readable page (median) | 1,004 ms (929–1,197) | **877 ms** (862–947) | **-127 ms (-12.6%)** |
| Scroll active gap p95 (median) | 22.0 ms (19.9–110.0) | **20.6 ms** (20.4–26.0) | **-1.4 ms (-6.4%)**, 0 stalls |
| Zoom active gap p95 (median) | 76.4 ms (30.6–143.9) | **33.8 ms** (27.4–139.5) | **-42.6 ms (-55.8%)** |
| Zoom input → present p95 (median) | 97.1 ms (19.7–134.8) | **25.5 ms** (19.9–128.7) | **-71.6 ms (-73.7%)** |
| **Process-tree PSS after open** | **428.2 MiB** (425.0–430.4) | **190.6 MiB** (180.2–191.4) | **-237.6 MiB (-55.5%)** |
| **Process-tree peak PSS** | **491.7 MiB** (485.5–540.9) | **277.8 MiB** (256.9–288.7) | **-213.9 MiB (-43.5%)** |
| Process-tree peak RSS | 572.8 MiB (566.4–622.0) | **368.6 MiB** (338.1–369.9) | **-204.2 MiB (-35.6%)** |

The file-backed `>25 MiB` source path immediately eliminated ~238 MiB of resident heap on the 256.1 MiB `scan.pdf` fixture (bringing post-open PSS from `428.2 MiB` down to `190.6 MiB`, nearly matching the `176.6 MiB` footprint of the 149 KiB `text.pdf`!).

## 5. Exact Limitations & Pending Measurements

1. **Machine contention during both series:** Both `phase2-baseline` (`22:44:29–22:50:29`) and the first portion of `phase2-optimized` (`22:51:18–22:52:21`) overlapped with parallel agent `cargo build --release` / test runs on the same 12-thread CPU. Memory numbers are deterministic and unaffected, and `scan.pdf` runs 2–5 of `phase2-optimized` ran cleanly after `22:52:21`, but `text.pdf` latency numbers in `phase2-optimized` reflect CPU starvation of `llvmpipe` and should be re-run on an idle machine.
2. **Software rendering under headless Xvfb (no DRI3 / no RADV GPU):** Because `Xvfb` does not expose DRI3, Rust/GPUI rendered via Mesa `llvmpipe` (CPU Vulkan) and Electron via Chromium software compositing. This ensures symmetric headless isolation, but **cannot** represent hardware-accelerated Vulkan (RADV) frame pacing on real Linux Wayland/X11 or D3D11 on Windows, nor measure dedicated GPU VRAM allocations separately.
3. **Out-of-the-box viewport defaults differ:**
   - `main` Electron opens at **Fit-Width (`218%` at `1366×850`)** with the thumbnail sidebar **closed** (rasterizing a ~`2602×3367` canvas for Page 1).
   - Rust opens at **Fit-Page (`87%` at `1366×850`)** with the thumbnail sidebar **open** (actively rendering visible thumbnails alongside Page 1).
   - Both were benchmarked unmodified in their real default user-facing configurations.
4. **`text.pdf` open detection caveat on `main` Electron:** At its default Fit-Width (`218%`), `main` vertically centers the 1,616px-tall Page 1 (`scrollTop=371`, `p0Rect.top=-303`), placing the single top line `"Page 1"` above the top viewport edge. On `text.pdf`, the Electron detector therefore verifies loading-overlay dismissal + active document viewport, whereas on `scan.pdf` the full-page scan pattern fills all four viewport quadrants in both apps and provides direct pixel proof of decoded page content.
5. **Post-`22:47:40` Rust rebuild:** `rust/target/release/veditor` was rebuilt again at `22:52:21` (SHA-256 `c1c548e57826...`). Neither of the two completed datasets was overwritten.
6. **Unmeasured cases from [performance.md](performance.md) (pending):** warm reopen vs cold launch separation, hardware-accelerated Linux Wayland/X11 (RADV) & Windows x64 (D3D11), separate GPU memory counters, 20-cycle open/close memory leak test, tab switch, sidebar thumbnail scroll, 10 s live ink + physical stylus latency, and Phase 7 save/export verification.

## 6. Clean Command to Re-Run on Final Optimized Binary

The runner snapshots `--rust-bin` into `rust/target/qa/bench2/rust-snapshot/` before starting, so it will never interfere with or be perturbed by concurrent `cargo` builds, and writes to whatever `--out-json` path you choose without overwriting baseline data:

```sh
# From repository root, on an idle machine after final `cargo build --release --locked`:
./rust/bench/run_phase2_bench.sh \
  --label phase2-final \
  --out-json rust/bench/phase2-final.json

# Print clean Markdown comparison tables from any JSON output:
python3 rust/bench/summarize.py rust/bench/phase2-final.json
```

Useful optional flags:
- `--rust-bin /path/to/veditor` — test a specific binary snapshot without touching `rust/target/release/veditor`.
- `--runs 5 --warmup 1` — customize repetition counts (default: 1 warm-up + 5 ABBA-counterbalanced paired runs).
- `--fixtures scan` or `--fixtures text,scan` — select fixtures.
- Verification screenshots from the final measured run are automatically written to `rust/target/qa/bench2/verify/<label>/`.
