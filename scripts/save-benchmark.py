"""Run disposable desktop saves and independently check the files they produce."""
import argparse
import hashlib
import html
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import statistics
import subprocess
import tempfile
import time

import fitz
import psutil


def build(root, electron, mode):
    target = Path("src-tauri/target").resolve() if os.getenv("GITHUB_ACTIONS") else root / "target"
    env = dict(os.environ, VEDITOR_BENCH_DIR=str(root), CARGO_TARGET_DIR=str(target),
               VITE_TAURI_SAVE_PROFILE="1", VITE_TAURI_INCREMENTAL_SAVE="0" if mode == "full" else "1")
    subprocess.run(["node", "node_modules/vite/bin/vite.js", "build", "--mode", "save-benchmark"],
                   env=env, check=True)
    if electron:
        host = root / "electron"
        host.mkdir()
        for item in Path("electron").glob("*.cjs"):
            shutil.copy(item, host)
        entry = host / "benchmark.cjs"
        entry.write_text("""
const { dialog } = require('electron');
dialog.showSaveDialog = async () => ({
  canceled: false, filePath: require('node:path').resolve(__dirname, '../trial/copy.pdf')
});
require('./main.cjs');
""")
        return ["electron/node_modules/electron/dist/electron", str(entry)]

    frontend = root / "dist/desktop"
    shutil.copy("scripts/benchmark-startup.js", frontend)
    index = frontend / "index.html"
    tag = f'<script src="./benchmark-startup.js" data-root="{html.escape(str(root / "trial") + os.sep)}"></script>'
    index.write_text(index.read_text(encoding="utf8").replace("<head>", "<head>" + tag, 1), encoding="utf8")
    config = root / "tauri.conf.json"
    # Exercise binary IPC in WKWebView with the exact native protocol origin.
    policy = json.loads(Path("src-tauri/tauri.conf.json").read_text())["app"]["security"]["csp"]
    config.write_text(json.dumps({
        "app": {"security": {"csp": policy.replace("connect-src ", "connect-src ipc://localhost ")}},
        "identifier": "com.v3ndettaaa.veditor.benchmark",
        "build": {"beforeBuildCommand": "node --version", "frontendDist": str(root / "dist/desktop")}
    }))
    subprocess.run(["node", "node_modules/@tauri-apps/cli/tauri.js", "build",
                    "--no-bundle", "--config", str(config)], env=env, check=True)
    return [str((target / "release/veditor").with_suffix(
        ".exe" if platform.system() == "Windows" else ""))]


def tree_rss(proc):
    total = 0
    for child in [proc, *proc.children(recursive=True)]:
        try:
            total += child.memory_info().rss
        except psutil.NoSuchProcess:
            continue
    return round(total / 2**20, 2)


def sample(command, trial, timeout, diagnose):
    env = os.environ.copy()
    if platform.system() == "Windows":
        profile = trial / "profile"
        profile.mkdir()
        env["WEBVIEW2_USER_DATA_FOLDER"] = str(profile)
        # Hosted Windows sessions can mark every window occluded. Keep the
        # renderer scheduled so frame callbacks run on the virtual desktop.
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
            "--disable-backgrounding-occluded-windows --disable-renderer-backgrounding"
        )
        if diagnose:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] += (
                f" --remote-debugging-port={port} --enable-logging --log-file={trial / 'edge.log'}"
            )
    proc = psutil.Popen(command, env=env)
    try:
        deadline = time.monotonic() + timeout
        peak = baseline = None
        result = trial / "result.json"
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"Unexpected desktop exit {proc.returncode}")
            if (trial / "failed.json").exists():
                raise RuntimeError((trial / "failed.json").read_text())
            if (trial / "ready.json").exists() and (peak is None or not result.exists()):
                rss = tree_rss(proc)
                baseline = baseline or rss
                peak = max(peak or 0, rss)
            if (trial / "closed.json").exists():
                return dict(json.loads(result.read_text()), startMiB=baseline,
                            peakMiB=peak, closedMiB=tree_rss(proc))
            time.sleep(0.025)
        if diagnose and platform.system() == "Windows":
            roles = []
            for child in proc.children(recursive=True):
                try:
                    roles.append(next((a[7:] for a in child.cmdline() if a.startswith("--type=")), "browser"))
                except psutil.Error:
                    roles.append("unknown")
            print(f"::error::WebView2 roles {roles}, profile entries {len(list(profile.iterdir()))}", flush=True)
            log = trial / "edge.log"
            if log.exists():
                errors = [line for line in log.read_text(errors="replace").splitlines()
                          if "ERROR:" in line or "FATAL:" in line]
                for line in errors[-3:]:
                    print("::error::" + line[:230], flush=True)
            subprocess.run(["node", "scripts/benchmark-webview.mjs", str(port)], timeout=15)
        markers = {f.stem: json.loads(f.read_text()) for f in trial.glob("*.json")}
        children = sorted({child.name() for child in proc.children(recursive=True)})
        raise TimeoutError(f"Desktop benchmark stalled {children} {markers}")
    finally:
        if proc.poll() is None:
            children = proc.children(recursive=True)
            for child in [proc, *children]:
                try:
                    child.kill()
                except psutil.NoSuchProcess:
                    pass
            proc.wait()
            psutil.wait_procs(children, timeout=3)


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").digest()


def verify(target, pages):
    with fitz.open(target) as pdf:
        first = pdf[0]
        if len(pdf) != pages or pdf.is_repaired or [a.type[1] for a in first.annots()] != ["Ink"]:
            raise ValueError("Unexpected PDF structure or ink")
        for n in [0, pages - 1]:
            page = pdf[n]
            if f"Page {n + 1}" not in page.get_text() or not page.get_pixmap().samples:
                raise ValueError("Missing page content")


def run_case(root, command, fixture, pages, operation, index, diagnose):
    trial = root / "trial"
    trial.mkdir()
    source = trial / f"{index}.pdf"
    target = source if operation == "save" else trial / "copy.pdf"
    shutil.copyfile(fixture, source)
    if operation == "overwrite":
        shutil.copyfile(fixture, target)
    (trial / "case.json").write_text(json.dumps({"copy": target != source, "index": index}))
    if platform.system() == "Linux":
        command = [*command, f"--user-data-dir={trial / 'profile'}"]
    try:
        metrics = sample(command, trial, 60 if pages == 3 else 240, diagnose)
    except Exception as error:
        raise RuntimeError(f"{fixture.stem} {operation} trial {index}: {error}") from error
    verify(target, pages)
    original = digest(fixture)
    if target != source and digest(source) != original:
        raise ValueError("Save As changed source")
    backup = trial / f".{target.name}.veditor.bak"
    if operation == "new" and backup.exists():
        raise ValueError("Unexpected backup for a new destination")
    if operation != "new" and digest(backup) != original:
        raise ValueError("Incorrect backup")
    incremental = json.loads((trial / "ready.json").read_text())["incremental"]
    if "payloadBytes" in metrics:
        partial = metrics["payloadBytes"] < target.stat().st_size
        if partial != incremental:
            raise ValueError("Unexpected Tauri transfer size")
    shutil.rmtree(trial)
    return metrics, incremental


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    electron = platform.system() == "Linux"
    report = dict(smoke=args.smoke, system=platform.system(), arch=platform.machine(),
                  host="electron" if electron else "tauri", cases=[])
    local = os.getenv("LOCALAPPDATA") if platform.system() == "Windows" else None
    with tempfile.TemporaryDirectory(prefix="veditor-bench-", dir=local) as tmp:
        root = Path(tmp)
        index = 0
        generator = ["node", "scripts/tauri-save-fixtures.mjs"]
        if args.smoke:
            generator.append("--smoke")
        output = subprocess.check_output(generator, text=True, env=dict(os.environ, VEDITOR_BENCH_DIR=tmp))
        fixtures = Path(output.splitlines()[0])
        for mode in (["default"] if electron else ["default", "full"]):
            command = build(root, electron, mode)
            cases = [("control", 3)] if args.smoke else [("control", 3), ("text", 700), ("scan", 680)]
            for name, pages in cases:
                fixture = fixtures / f"{name}.pdf"
                summary = []
                for operation in ["save", "new", "overwrite"]:
                    runs = []
                    for i in range(1 if args.smoke else 4):
                        index += 1
                        print(name, operation, i, flush=True)
                        metrics, incremental = run_case(root, command, fixture, pages, operation, index, args.smoke)
                        if incremental != (mode == "default"):
                            raise ValueError("Unexpected benchmark build")
                        if i or args.smoke:
                            runs.append(metrics)
                    median = {k: statistics.median(r[k] for r in runs) for k in runs[0]}
                    case = dict(mode=mode, fixture=name, operation=operation, runs=runs, median=median,
                                worstGapMs=max(r["maxFrameGapMs"] for r in runs))
                    print(case, flush=True)
                    report["cases"].append(case)
                    summary.append(f"{operation} {median['saveMs']:.1f} ms, "
                                   f"worst gap {case['worstGapMs']:.1f} ms, "
                                   f"peak {median['peakMiB']:.0f} MiB")
                if os.getenv("GITHUB_ACTIONS"):
                    print(f"::notice title={mode} {name}::" + " | ".join(summary), flush=True)
        with args.output.open("x") as file:
            json.dump(report, file, indent=2)


if __name__ == "__main__":
    main()
