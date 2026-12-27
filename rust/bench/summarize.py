#!/usr/bin/env python3
"""Render clean Markdown comparison tables from native_bench.py JSON outputs."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def fmt_agg(d: dict[str, Any] | None, unit: str = "", decimals: int = 1) -> str:
    if not d:
        return "—"
    med = d["median"]
    lo = d["min"]
    hi = d["max"]
    if decimals == 0:
        return f"{med:.0f}{unit} ({lo:.0f}–{hi:.0f})"
    return f"{med:.{decimals}f}{unit} ({lo:.{decimals}f}–{hi:.{decimals}f})"


def fmt_ratio(rust_d: dict[str, Any] | None, main_d: dict[str, Any] | None) -> str:
    if not rust_d or not main_d or not main_d.get("median"):
        return "—"
    r = rust_d["median"] / main_d["median"]
    pct = (r - 1.0) * 100.0
    return f"{r:.2f}x ({pct:+.1f}%)"


def render_table(data: dict[str, Any]) -> str:
    lines: list[str] = []
    summary = data["summary"]
    for doc, apps in summary.items():
        fx = data["fixtures"].get(doc, {})
        size_mib = fx.get("bytes", 0) / (1024 * 1024)
        lines.append(f"### Fixture: `{doc}.pdf` ({size_mib:.2f} MiB, sha256 `{fx.get('sha256', '')[:12]}`)\n")
        e = apps.get("electron", {})
        r = apps.get("rust", {})
        lines.append("| Metric | `main` Electron (median, range) | Rust release (median, range) | Rust vs `main` |")
        lines.append("| --- | ---: | ---: | ---: |")
        rows = [
            ("Window mapped (ms)", "window_mapped_ms", " ms", 0),
            ("Open -> first readable page (ms)", "first_readable_page_ms", " ms", 0),
            ("Scroll active presents (in 800 ms)", "scroll_active_presents", "", 0),
            ("Scroll active present gap median (ms)", "scroll_active_gap_median_ms", " ms", 1),
            ("Scroll active present gap p95 (ms)", "scroll_active_gap_p95_ms", " ms", 1),
            ("Scroll active present gap max (ms)", "scroll_active_gap_max_ms", " ms", 1),
            ("Scroll stalls > 50 ms", "scroll_stalls_gt_50ms", "", 0),
            ("Scroll input->present p95 (ms)", "scroll_input_to_present_p95_ms", " ms", 1),
            ("Scroll last present / settle (ms)", "scroll_settle_ms", " ms", 0),
            ("Zoom active presents (in 800 ms)", "zoom_active_presents", "", 0),
            ("Zoom active present gap median (ms)", "zoom_active_gap_median_ms", " ms", 1),
            ("Zoom active present gap p95 (ms)", "zoom_active_gap_p95_ms", " ms", 1),
            ("Zoom active present gap max (ms)", "zoom_active_gap_max_ms", " ms", 1),
            ("Zoom stalls > 50 ms", "zoom_stalls_gt_50ms", "", 0),
            ("Zoom input->present p95 (ms)", "zoom_input_to_present_p95_ms", " ms", 1),
            ("Zoom last present / settle (ms)", "zoom_settle_ms", " ms", 0),
            ("Process-tree PSS after open (MiB)", "mem_after_open_pss_mib", " MiB", 1),
            ("Process-tree peak PSS (MiB)", "mem_peak_pss_mib", " MiB", 1),
            ("Process-tree post-idle PSS (MiB)", "mem_post_idle_pss_mib", " MiB", 1),
            ("Process-tree peak RSS (MiB)", "mem_peak_rss_mib", " MiB", 1),
        ]
        for label, key, unit, dec in rows:
            lines.append(
                f"| {label} | {fmt_agg(e.get(key), unit, dec)} | {fmt_agg(r.get(key), unit, dec)} | {fmt_ratio(r.get(key), e.get(key))} |"
            )
        lines.append(
            f"| Max OS processes in tree | {e.get('max_proc_count', '—')} | {r.get('max_proc_count', '—')} | — |"
        )
        lines.append("")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="Summarize native_bench.py JSON output as Markdown")
    ap.add_argument("json_file", help="Path to native_bench.py JSON file")
    args = ap.parse_args()
    data = json.loads(Path(args.json_file).read_text(encoding="utf-8"))
    print(render_table(data))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
