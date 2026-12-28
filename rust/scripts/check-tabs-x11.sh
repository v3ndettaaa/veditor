#!/usr/bin/env bash
# Reproducible headless Linux X11 (Xvfb) QA script for Phase 2 multi-tab,
# read-only copy, BiDi isolation, 800x600 View menu quality controls, and password PDFs.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUST_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
BIN=${BIN:-"$RUST_DIR/target/release/veditor"}
QA_TOOLS_DIR=${QA_TOOLS_DIR:-"$RUST_DIR/target/qa/usr"}
WORK_DIR=${WORK_DIR:-"$RUST_DIR/target/qa/tab-check/repro"}
DISPLAY_START=${DISPLAY_START:-130}

if [ ! -x "$BIN" ]; then
  echo "error: release binary not found at $BIN (run: cargo build --locked --release)" >&2
  exit 1
fi

mkdir -p "$WORK_DIR"/{shots,rt,config,data,cache}
chmod 700 "$WORK_DIR/rt"

if [ -d "$QA_TOOLS_DIR/bin" ]; then
  export PATH="$QA_TOOLS_DIR/bin:$PATH"
fi
if [ -d "$QA_TOOLS_DIR/lib" ]; then
  export LD_LIBRARY_PATH="$QA_TOOLS_DIR/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
if [ -f /usr/share/vulkan/icd.d/lvp_icd.json ]; then
  export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json
fi

unset WAYLAND_DISPLAY
export XDG_SESSION_TYPE=x11
export XDG_RUNTIME_DIR="$WORK_DIR/rt"
export XDG_CONFIG_HOME="$WORK_DIR/config"
export XDG_DATA_HOME="$WORK_DIR/data"
export XDG_CACHE_HOME="$WORK_DIR/cache"
export RUST_BACKTRACE=1

PERSIAN_PDF="$WORK_DIR/فصل 1 تست.pdf"
cp -f "$RUST_DIR/reference/mixed-text.pdf" "$PERSIAN_PDF"

xvfb-run -n "$DISPLAY_START" -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"
  RUST_DIR="$2"
  OUT="$3/shots"
  PERSIAN_PDF="$4"

  "$BIN" \
    "$RUST_DIR/reference/ink.pdf" \
    "$RUST_DIR/reference/navigation.pdf" \
    "$PERSIAN_PDF" \
    "$RUST_DIR/reference/../reference/ink.pdf" \
    >"$OUT/repro.log" 2>&1 &
  pid=$!
  trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT

  wid=""
  for _ in $(seq 1 60); do
    kill -0 "$pid" || { cat "$OUT/repro.log"; exit 1; }
    wid=$(xdotool search --onlyvisible --name "^veditor$" | head -1 || true)
    [ -n "$wid" ] && break
    sleep 0.2
  done
  [ -n "$wid" ] || { echo "window did not appear" >&2; exit 1; }

  xdotool windowfocus "$wid"
  xdotool windowsize "$wid" 1366 850
  xdotool windowmove "$wid" 0 0
  sleep 1.8

  # 1. Draw ink + paste Persian/English text on deduplicated ink.pdf (tab 0)
  xdotool key p
  sleep 0.2
  xdotool mousemove 650 280 mousedown 1 mousemove 820 330 mouseup 1
  sleep 0.25
  xdotool key t
  sleep 0.2
  xdotool mousemove 640 420 click 1
  sleep 0.25
  printf "%s" "Note: سلام دنیا 2026 تست" | xclip -selection clipboard -i
  sleep 0.1
  xdotool key ctrl+v
  sleep 0.35
  xdotool mousemove 730 90 click 1
  sleep 0.3

  # 2. Right-click ink.pdf -> Open Read-Only Copy
  xdotool mousemove 210 24 click 3
  sleep 0.35
  xdotool mousemove 280 144 click 1
  sleep 0.7
  import -window "$wid" "$OUT/01_ro_copy.png"

  # 3. Right-click RO copy (tab 1, x=350, y=24) -> Close Others (y=264) while original ink.pdf is dirty!
  xdotool mousemove 350 24 click 3
  sleep 0.35
  xdotool mousemove 420 264 click 1
  sleep 0.6
  import -window "$wid" "$OUT/02_close_others_dirty_prompt.png"
  # Cancel Neo-Brutalist confirm dialog (Escape or Cancel button)
  xdotool key Escape
  sleep 0.4

  # 4. Resize to 800x600 and verify Page Settings DPI/Prefetch/Flush without clipping
  xdotool windowsize "$wid" 800 600
  sleep 0.6
  # Open Page Settings via bottom-right ^ % trigger pill (x=745, y=565)
  xdotool mousemove 745 565 click 1
  sleep 0.4
  # Click 600 DPI chip (x=745, y=458) and 5 pg Prefetch chip (x=742, y=506)
  xdotool mousemove 745 458 click 1
  sleep 0.35
  xdotool mousemove 742 506 click 1
  sleep 0.35
  import -window "$wid" "$OUT/03_800x600_view_menu.png"
  # Click Flush button (x=748, y=408)
  xdotool mousemove 748 408 click 1
  for _ in 1 2 3 4 5 6; do
    xdotool key ctrl+Tab
    sleep 0.08
  done
  sleep 1.0
  import -window "$wid" "$OUT/04_after_flush_tab_switch.png"

  kill -0 "$pid"
  echo "REPRO_TAB_QA_OK shots=$OUT"
' _ "$BIN" "$RUST_DIR" "$WORK_DIR" "$PERSIAN_PDF"
