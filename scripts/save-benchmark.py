"""Run disposable desktop saves and independently check the files they produce."""
import argparse
from contextlib import chdir
import hashlib
import html
import json
import os
from pathlib import Path
import platform
import shutil
import statistics
import subprocess
import tempfile
import time

import fitz
import psutil


def build(root, electron, mode, smoke):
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
    # Tauri parses a Windows drive prefix as a URL scheme. A relative path
    # embeds the frontend in the executable, just like the production build.
    dist = Path(os.path.relpath(frontend, "src-tauri")).as_posix()
    config = root / "tauri.conf.json"
    config.write_text(json.dumps({
        "identifier": "com.v3ndettaaa.veditor.benchmark",
        "build": {"beforeBuildCommand": "node --version", "frontendDist": dist}
    }))
    features = ["save-probe"] if smoke and platform.system() == "Windows" else []
    if mode == "tune":
        features.append("open-probe")
    if mode == "compare-save":
        features.append("save-overlap-probe")
    probe = ["--features", ",".join(features)] if features else []
    subprocess.run(["node", "node_modules/@tauri-apps/cli/tauri.js", "build", *probe,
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


def sample(command, trial, timeout, diagnose, open_mode, save_mode):
    checkpoints = ["oneTab", "twoTabs", "threeTabs", "switched", "backToOne"] if save_mode == "tabs" else []
    memory = {}
    env = os.environ.copy()
    if platform.system() == "Windows":
        env["VEDITOR_OPEN_MODE"] = open_mode
        env["VEDITOR_SAVE_MODE"] = save_mode
        profile = trial / "profile"
        profile.mkdir()
        env["WEBVIEW2_USER_DATA_FOLDER"] = str(profile)
    proc = psutil.Popen(command, env=env)
    try:
        deadline = time.monotonic() + timeout
        peak = baseline = None
        open_peak = 0
        result = trial / "result.json"
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"Unexpected desktop exit {proc.returncode}")
            if (trial / "failed.json").exists():
                raise RuntimeError((trial / "failed.json").read_text())
            if checkpoints and (trial / (checkpoints[0] + ".json")).exists():
                memory[checkpoints.pop(0) + "MiB"] = tree_rss(proc)
            if (trial / "started.json").exists() and not (trial / "opened.json").exists():
                open_peak = max(open_peak, tree_rss(proc))
            if (trial / "ready.json").exists() and (peak is None or not result.exists()):
                rss = tree_rss(proc)
                baseline = baseline or rss
                peak = max(peak or 0, rss)
            if (trial / "closed.json").exists():
                if checkpoints:
                    raise ValueError("Missing tab measurements")
                return dict(memory, **json.loads(result.read_text()), **json.loads((trial / "opened.json").read_text()),
                            openPeakMiB=open_peak, startMiB=baseline,
                            peakMiB=peak, closedMiB=tree_rss(proc))
            time.sleep(0.025)
        if diagnose and platform.system() == "Windows":
            for marker in sorted(trial.glob("*.txt")):
                print(f"::error::{marker.stem} {marker.read_text(encoding='utf8')[:300]}", flush=True)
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


def verify_base(target, size, expected):
    # Incremental output must preserve every original byte, including unrendered pages.
    hasher = hashlib.sha256()
    with target.open("rb") as file:
        while size:
            block = file.read(min(size, 1024 * 1024))
            if not block:
                raise ValueError("Truncated incremental PDF base")
            hasher.update(block)
            size -= len(block)
    if hasher.digest() != expected:
        raise ValueError("Modified incremental PDF base")


def verify(target, pages):
    with fitz.open(target) as pdf:
        first = pdf[0]
        if len(pdf) != pages or pdf.is_repaired or [a.type[1] for a in first.annots()] != ["Ink"]:
            raise ValueError("Unexpected PDF structure or ink")
        for n in [0, pages - 1]:
            page = pdf[n]
            if f"Page {n + 1}" not in page.get_text() or not page.get_pixmap().samples:
                raise ValueError("Missing page content")


def run_case(root, command, fixture, pages, operation, index, diagnose,
             open_mode="", verify_open=False, save_mode=""):
    trial = root / "trial"
    trial.mkdir()
    source = trial / f"{index}.pdf"
    target = source if operation == "save" else trial / "copy.pdf"
    shutil.copyfile(fixture, source)
    if operation == "overwrite":
        shutil.copyfile(fixture, target)
    tabs = save_mode == "tabs"
    if tabs:
        shutil.copyfile(fixture, trial / "second.pdf")
    (trial / "case.json").write_text(json.dumps({
        "copy": target != source, "index": index, "verifyOpen": verify_open or bool(open_mode), "tabs": tabs
    }))
    if platform.system() == "Linux":
        command = [*command, f"--user-data-dir={trial / 'profile'}"]
    try:
        metrics = sample(command, trial, 60 if pages == 3 and not tabs else 240, diagnose, open_mode, save_mode)
    except Exception as error:
        raise RuntimeError(f"{fixture.stem} {operation} trial {index}: {error}") from error
    verify(target, pages)
    original = digest(fixture)
    if tabs and digest(trial / "second.pdf") != original:
        raise ValueError("Tab switch changed the second PDF")
    if target != source and digest(source) != original:
        raise ValueError("Save As changed source")
    backup = trial / f".{target.name}.veditor.bak"
    if operation == "new" and backup.exists():
        raise ValueError("Unexpected backup for a new destination")
    if operation != "new" and digest(backup) != original:
        raise ValueError("Incorrect backup")
    incremental = json.loads((trial / "ready.json").read_text())["incremental"]
    if "payloadBytes" in metrics:
        if ("backupAndVerifyMs" in metrics) != (operation != "new"):
            raise ValueError("Unexpected backup profile")
        base_size = fixture.stat().st_size if incremental else 0
        if metrics["payloadBytes"] + base_size != target.stat().st_size:
            raise ValueError("Unexpected Tauri transfer size")
        if incremental:
            verify_base(target, base_size, original)
    shutil.rmtree(trial)
    return metrics, incremental


def save_breakdown(samples, median):
    def series(key):
        return ", ".join(f"{r[key]:.0f}" for r in samples)

    fields = ("prepareMs", "deltaMs", "beginMs", "seedMs", "streamMs", "writeAndHashMs",
              "commitMs", "syncMs", "backupAndVerifyMs", "publishMs", "finishMs")
    detailed = {"seedMs", "syncMs", "backupAndVerifyMs"}
    phases = ", ".join(f"{k} {median[k]:.1f}" + (f" [{series(k)}]" if k in detailed else "") for k in fields)
    worst = max(r["maxFrameGapMs"] for r in samples)
    return (f"save {median['saveMs']:.1f} ms [{series('saveMs')}], {phases}, worst frame gap {worst:.1f} ms, "
            f"peak {median['peakMiB']:.0f} MiB, payload {median['payloadBytes']:.0f} B")


def measure_tabs(root, fixtures, report):
    tab_trials(root, fixtures, report, compare=False)


def compare_tabs(root, fixtures, report):
    tab_trials(root, fixtures, report, compare=True)


def tab_trials(root, fixtures, report, compare):
    smoke = report["smoke"]
    name, pages = ("control", 3) if smoke else ("scan", 680)
    commands = {}
    versions = {"before": "baseline", "after": "."} if compare else {"tabs": "."}
    for label, checkout in versions.items():
        work = root / label
        work.mkdir()
        with chdir(checkout):
            commands[label] = build(work, report["host"] == "electron", "default", smoke)
    runs = {label: [] for label in versions}
    # Discard one warm-up per version and alternate which executable goes first.
    rounds = 1 if smoke else (5 if compare else 3)
    for index in range(rounds):
        for label in (versions if index % 2 == 0 else reversed(versions)):
            print(name, label, index, flush=True)
            metrics, incremental = run_case(root / label, commands[label], fixtures / f"{name}.pdf",
                                            pages, "save", index, smoke, save_mode="tabs")
            if not incremental or metrics["sharedBase"] != int(label != "before"):
                raise ValueError(f"Unexpected PDF buffer ownership or save strategy for {label}")
            if index or smoke or not compare:
                runs[label].append(metrics)
    for label, samples in runs.items():
        report_tabs(report, label, name, samples)


def report_tabs(report, label, name, runs):
    median = {k: statistics.median(r[k] for r in runs) for k in runs[0]}
    report["cases"].append(dict(mode=label, fixture=name, operation="save", runs=runs, median=median))
    switches = [r[f"switch{i}Ms"] for r in runs for i in range(6)]
    fields = ("oneTabMiB", "twoTabsMiB", "threeTabsMiB", "switchedMiB", "backToOneMiB",
              "closedMiB", "viewMs", "saveMs")
    summary = ", ".join(f"{k} {median[k]:.1f}" for k in fields)
    closed = ", ".join(f"{r['closedMiB']:.0f}" for r in runs)
    print(f"::notice title={label} {name}::{summary}, closed MiB [{closed}], switch median {statistics.median(switches):.1f} ms, "
          f"worst {max(switches):.1f} ms", flush=True)


def compare_open(root, fixtures, report):
    smoke = report["smoke"]
    commands = {}
    for label, checkout in [("before", "baseline"), ("after", ".")]:
        work = root / label
        work.mkdir()
        with chdir(checkout):
            commands[label] = build(work, False, "default", smoke)
    if commands["before"] == commands["after"]:
        raise ValueError("Expected separate Tauri executables")

    paired_trials(fixtures, report, {label: (root / label, cmd) for label, cmd in commands.items()})


def compare_save(root, fixtures, report):
    # Use one executable so opening, build settings and hardware stay identical.
    command = build(root, False, "compare-save", report["smoke"])
    paired_trials(fixtures, report, {mode: (root, command) for mode in ("serial", "overlap")},
                  compare_saves=True)


def paired_trials(fixtures, report, commands, compare_saves=False):
    smoke = report["smoke"]
    index = 0
    cases = [("control", 3)] if smoke else [("scan", 680), ("text", 700)]
    for name, pages in cases:
        runs = {label: [] for label in commands}
        # Discard one warm-up per version, then balance which version runs first.
        for pair in range(1 if smoke else 5):
            for label in (commands if pair % 2 == 0 else reversed(commands)):
                index += 1
                print(name, label, pair, flush=True)
                work, command = commands[label]
                metrics, incremental = run_case(work, command, fixtures / f"{name}.pdf",
                                                pages, "save", index, smoke, verify_open=True,
                                                save_mode=label if compare_saves else "")
                expected_window = 4 if name == "scan" and (compare_saves or label == "after") else 0
                expected_overlap = label == "overlap" and name == "scan"
                if metrics.get("overlapped", 0) != int(expected_overlap):
                    raise ValueError(f"Unexpected save strategy for {label} {name}")
                if metrics["streamWindow"] != expected_window:
                    raise ValueError(f"Unexpected PDF transport or fallback for {label} {name}")
                if not incremental or metrics["openPeakMiB"] <= 0:
                    raise ValueError("Expected incremental Save and opening memory samples")
                if pair or smoke:
                    runs[label].append(metrics)
        for label, samples in runs.items():
            median = {k: statistics.median(r[k] for r in samples) for k in samples[0]}
            report["cases"].append(dict(mode=label, fixture=name, operation="save",
                                        runs=samples, median=median))
            times = ", ".join(f"{r['inputReadyMs']:.0f}" for r in samples)
            print(f"::notice title={label} {name}::open {median['openMs']:.0f} ms, "
                  f"page {median['pageMs']:.0f} ms, input {median['inputReadyMs']:.0f} ms [{times}], "
                  f"open peak {median['openPeakMiB']:.0f} MiB, {save_breakdown(samples, median)}", flush=True)


def tune_open(root, fixtures, report):
    smoke = report["smoke"]
    command = build(root, False, "tune", smoke)
    modes = ["serial8", "ahead16", "stream4", "stream8"]
    runs = {mode: [] for mode in modes}
    name, pages = ("control", 3) if smoke else ("scan", 680)
    index = 0
    # Warm up each mode, then give each a turn in every position.
    for turn in range(1 if smoke else 5):
        for mode in modes[turn:] + modes[:turn]:
            index += 1
            print(name, mode, turn, flush=True)
            metrics, incremental = run_case(root, command, fixtures / f"{name}.pdf",
                                            pages, "save", index, smoke, mode)
            transport = "stream" if metrics["streamWindow"] else "ahead" if metrics["ahead"] else "serial"
            observed = transport + str(metrics["chunkSize"] // 2**20)
            if observed != mode or not incremental or metrics["openPeakMiB"] <= 0:
                raise ValueError(f"Invalid opening trial for {mode}, observed {observed}")
            metrics["outsideTransferMs"] = metrics["inputReadyMs"] - metrics["transferMs"]
            if turn or smoke:
                runs[mode].append(metrics)
    for mode, samples in runs.items():
        median = {k: statistics.median(r[k] for r in samples) for k in samples[0]}
        report["cases"].append(dict(mode=mode, fixture=name, operation="save", runs=samples, median=median))
        times = ", ".join(f"{r['inputReadyMs']:.0f}" for r in samples)
        fields = ("inputReadyMs", "pageMs", "openPeakMiB", "transferMs", "readMs",
                  "hashMs", "copyMs", "outsideTransferMs", "saveMs")
        summary = ", ".join(f"{k} {median[k]:.1f}" for k in fields)
        print(f"::notice title={mode} {name}::{summary}, input [{times}]", flush=True)


def main():
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--compare-tabs", dest="experiment", action="store_const", const=compare_tabs)
    group.add_argument("--tabs", dest="experiment", action="store_const", const=measure_tabs)
    group.add_argument("--compare-save", dest="experiment", action="store_const", const=compare_save)
    group.add_argument("--compare-open", dest="experiment", action="store_const", const=compare_open)
    group.add_argument("--tune-open", dest="experiment", action="store_const", const=tune_open)
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if platform.system() not in ("Linux", "Windows"):
        parser.error("The desktop benchmark supports Linux and Windows only")
    electron = platform.system() == "Linux"
    if args.experiment and args.experiment not in (measure_tabs, compare_tabs) and electron:
        parser.error("Paired and transfer comparisons require Windows")
    report = dict(smoke=args.smoke, system=platform.system(), arch=platform.machine(),
                  host="electron" if electron else "tauri", cases=[])
    # A relative frontendDist requires the same drive as src-tauri.
    local = Path.cwd() if platform.system() == "Windows" else None
    with tempfile.TemporaryDirectory(prefix="veditor-bench-", dir=local) as tmp:
        root = Path(tmp)
        index = 0
        generator = ["node", "scripts/tauri-save-fixtures.mjs"]
        if args.smoke:
            generator.append("--smoke")
        output = subprocess.check_output(generator, text=True, env=dict(os.environ, VEDITOR_BENCH_DIR=tmp))
        fixtures = Path(output.splitlines()[0])
        if args.experiment:
            args.experiment(root, fixtures, report)
            with args.output.open("x") as file:
                json.dump(report, file, indent=2)
            return
        for mode in (["default"] if electron else ["default", "full"]):
            command = build(root, electron, mode, args.smoke)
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
                    if operation == "save":
                        print(f"::notice title={mode} {name} open::"
                              f"page {median['pageMs']:.0f} ms, input {median['inputReadyMs']:.0f} ms, "
                              f"peak {median['openPeakMiB']:.0f} MiB", flush=True)
                    summary.append(f"{operation} {median['saveMs']:.1f} ms, "
                                   f"worst gap {case['worstGapMs']:.1f} ms, "
                                   f"peak {median['peakMiB']:.0f} MiB")
                if os.getenv("GITHUB_ACTIONS"):
                    print(f"::notice title={mode} {name}::" + " | ".join(summary), flush=True)
        with args.output.open("x") as file:
            json.dump(report, file, indent=2)


if __name__ == "__main__":
    main()
