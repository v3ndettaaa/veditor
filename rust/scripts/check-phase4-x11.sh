#!/usr/bin/env bash
# Reproducible headless Linux X11 (Xvfb) visual QA & regression suite for Phase 4 Neo UI.
# - Session A: Home Shelf (Light, Dark, Settings Palettes, Matcha, 800x600)
# - Session B: Multi-tab Editor (Light/Dark Pen Popover, Page Settings, Command Palette,
#              Shortcuts, 5 Sidebar Tabs, Persian Search, Edge-Bar, Compact Density,
#              Focus Mode, NAV-10 Safe Dismissal, 800x600)
# - Session C: Matched-State Single-Tab Comparisons (single sample.pdf at Fit Page zoom,
#              Light & Dark Pen Popover side-by-side against reference goldens)
# - Session D: Toolbar Customization (Tool Library +, Custom Preset Slots & independent ink
#              drawing, Dynamic Positional Shortcuts, Profiles Clone/Copy JSON/Roundtrip/
#              Invalid Import non-mutation/Unsupported lossless export, Stacking & Group Menu,
#              Settings Shortcut Conflict Check, NAV-10, and Narrow 800x600 Overflow)
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUST_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
BIN=${BIN:-"$RUST_DIR/target/release/veditor"}
QA_TOOLS_DIR=${QA_TOOLS_DIR:-"$RUST_DIR/target/qa/usr"}
OUT_DIR=${OUT_DIR:-"$RUST_DIR/target/phase4-qa"}
WORK_DIR=${WORK_DIR:-"$OUT_DIR/work"}
DISPLAY_START=${DISPLAY_START:-160}

if [ ! -x "$BIN" ]; then
  echo "error: release binary not found at $BIN (run: cargo build --locked --release)" >&2
  exit 1
fi

mkdir -p "$OUT_DIR" "$WORK_DIR"/{rt,config,data,cache}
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

# ---------------------------------------------------------------------------
# Session A: Home Shelf (Light, Dark, Settings Palettes, Matcha, 800x600)
# ---------------------------------------------------------------------------
xvfb-run -n "$DISPLAY_START" -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"; OUT="$2"
  "$BIN" >"$OUT/work/shelf.log" 2>&1 &
  pid=$!
  trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT

  wid=""
  for _ in $(seq 1 60); do
    kill -0 "$pid" || { cat "$OUT/work/shelf.log"; exit 1; }
    wid=$(xdotool search --onlyvisible --name "^veditor$" | head -1 || true)
    [ -n "$wid" ] && break
    sleep 0.2
  done
  [ -n "$wid" ] || { echo "shelf window did not appear" >&2; exit 1; }

  xdotool windowfocus "$wid"
  xdotool windowsize "$wid" 1366 850
  xdotool windowmove "$wid" 0 0
  sleep 1.4

  click_win() {
    local tx="$1" ty="$2"
    if [ "$tx" -gt 1260 ]; then
      xdotool windowmove "$wid" -100 0
      sleep 0.08
      xdotool mousemove $((tx - 100)) "$ty" click 1
      sleep 0.08
      xdotool windowmove "$wid" 0 0
      sleep 0.08
    else
      xdotool mousemove "$tx" "$ty" click 1
    fi
  }

  # 1. Classic Brut Light Shelf (1366x850)
  import -window "$wid" "$OUT/01_shelf_light_1366x850.png"

  # 2. Switch to Classic Brut Dark Shelf via theme shortcut
  xdotool key ctrl+shift+l
  sleep 0.45
  xdotool mousemove --window "$wid" 650 520
  sleep 0.2
  import -window "$wid" "$OUT/02_shelf_dark_1366x850.png"

  # 3. Open Settings modal via #shelf-settings-btn at exact layout.json center (1321, 28)
  click_win 1321 28
  sleep 0.5
  import -window "$wid" "$OUT/07_settings_palettes_dark.png"

  # Switch to Light mode, re-open Settings for light palette view
  xdotool key Escape
  sleep 0.25
  xdotool key ctrl+shift+l
  sleep 0.4
  click_win 1321 28
  sleep 0.5
  import -window "$wid" "$OUT/08_settings_palettes_light.png"

  # Switch to Matcha Tangerine palette (middle card top row ~(790, 265)) and verify live theme change
  click_win 790 265
  sleep 0.35
  xdotool key Escape
  sleep 0.3
  xdotool mousemove 650 520
  sleep 0.2
  import -window "$wid" "$OUT/12_shelf_matcha_palette.png"

  # Restore Classic Brut and test 800x600 small-window Shelf
  click_win 1321 28
  sleep 0.35
  click_win 590 265
  sleep 0.25
  xdotool key Escape
  sleep 0.25
  xdotool windowsize "$wid" 800 600
  sleep 0.55
  import -window "$wid" "$OUT/13_800x600_shelf.png"

  # Create a grid notebook through the + menu, then exercise every shape tool.
  xdotool windowsize "$wid" 1366 850
  sleep 0.55
  click_win 1110 28
  sleep 0.3
  click_win 950 88
  sleep 0.35
  xdotool type --delay 25 "Geometry"
  click_win 745 406
  click_win 900 589
  sleep 1.2
  for i in 0 1 2 3 4; do
    click_win $((847+42*i)) 90
    sleep 0.15
    xdotool mousemove $((600+90*i)) 325 mousedown 1 mousemove $((628+90*i)) 380 mousemove $((670+90*i)) 414 mouseup 1
    sleep 0.15
  done
  sleep 0.3
  import -window "$wid" "$OUT/30_shapes.png"
  for i in 1 2 3 4 5; do xdotool key ctrl+z; sleep 0.13; done
  sleep 0.3
  import -window "$wid" "$OUT/31_shapes_undo.png"
  click_win 1015 90
  sleep 0.4
  import -window "$wid" "$OUT/32_polygon_settings.png"

  kill -0 "$pid"
' _ "$BIN" "$OUT_DIR"

# ---------------------------------------------------------------------------
# Session B: Multi-Tab Editor (original Phase 4 captures 00..18 preserved)
# ---------------------------------------------------------------------------
xvfb-run -n $((DISPLAY_START + 5)) -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"; RUST_DIR="$2"; OUT="$3"
  "$BIN" \
    "$RUST_DIR/reference/navigation.pdf" \
    "$RUST_DIR/reference/mixed-text.pdf" \
    "$RUST_DIR/reference/ink.pdf" \
    >"$OUT/work/editor.log" 2>&1 &
  pid=$!
  trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT

  wid=""
  for _ in $(seq 1 60); do
    kill -0 "$pid" || { cat "$OUT/work/editor.log"; exit 1; }
    wid=$(xdotool search --onlyvisible --name "^veditor$" | head -1 || true)
    [ -n "$wid" ] && break
    sleep 0.2
  done
  [ -n "$wid" ] || { echo "editor window did not appear" >&2; exit 1; }

  xdotool windowfocus "$wid"
  xdotool windowsize "$wid" 1366 850
  xdotool windowmove "$wid" 0 0
  sleep 1.8

  click_win() {
    local tx="$1" ty="$2"
    if [ "$tx" -gt 1260 ]; then
      xdotool windowmove "$wid" -100 0
      sleep 0.08
      xdotool mousemove $((tx - 100)) "$ty" click 1
      sleep 0.08
      xdotool windowmove "$wid" 0 0
      sleep 0.08
    else
      xdotool mousemove "$tx" "$ty" click 1
    fi
  }

  # 1. Baseline clean Editor (Light) on ink.pdf
  xdotool mousemove --window "$wid" 520 520
  sleep 0.2
  import -window "$wid" "$OUT/00_editor_baseline_light.png"

  # Exercise the real page selection and dialog routes without submitting a print job.
  click_win 25 81
  sleep 0.3
  click_win 65 323
  click_win 220 320
  sleep 0.3
  import -window "$wid" "$OUT/33_multi.png"
  click_win 135 173
  sleep 0.35
  import -window "$wid" "$OUT/34_extract.png"
  xdotool key Escape
  sleep 0.2
  xdotool key Escape
  sleep 0.3
  xdotool key ctrl+shift+s
  sleep 0.35
  import -window "$wid" "$OUT/35_saveas.png"
  xdotool key Escape
  sleep 0.25

  # 2. Pen Tool (P) + open Pen Popover (Light 1366x850)
  xdotool key p
  sleep 0.2
  click_win 721 90
  sleep 0.45
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/03_editor_pen_light_1366x850.png"

  # 3. Toggle Dark mode while Pen Popover stays open (Dark 1366x850)
  xdotool key ctrl+shift+l
  sleep 0.45
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/04_editor_pen_dark_1366x850.png"

  # 4. NAV-10 check: click outside Pen Popover onto PDF page (960, 320) -> MUST dismiss without drawing ink!
  click_win 960 320
  sleep 0.35
  import -window "$wid" "$OUT/04b_after_nav10_dismiss.png"

  # Switch back to Light mode
  xdotool key ctrl+shift+l
  sleep 0.4

  # 5. Open Page Settings Popover via bottom-right ^ % pill (1311, 814)
  click_win 1311 814
  sleep 0.45
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/05_page_settings_light_1366x850.png"

  # Dismiss Page Settings via click outside (960, 320) -> zero stray ink!
  click_win 960 320
  sleep 0.3

  # 6. Command Palette (Ctrl+K) + Escape
  xdotool key ctrl+k
  sleep 0.45
  import -window "$wid" "$OUT/06_command_palette_light.png"
  xdotool key Escape
  sleep 0.25

  # 7. Keyboard Shortcuts Modal (?)
  xdotool key shift+slash
  sleep 0.45
  import -window "$wid" "$OUT/09_shortcuts_modal.png"
  xdotool key Escape
  sleep 0.25

  # 8. Sidebar 5-tab verification: draw one stroke, then inspect History, Persian Search, Outline
  xdotool key p
  sleep 0.15
  xdotool mousemove --window "$wid" 650 300 mousedown 1 mousemove --window "$wid" 790 340 mouseup 1
  sleep 0.25
  click_win 230 77
  sleep 0.35
  import -window "$wid" "$OUT/14_sidebar_history_tab.png"

  xdotool key ctrl+shift+Tab
  sleep 0.55
  xdotool key ctrl+f
  sleep 0.3
  printf "%s" "سلام" | xclip -selection clipboard -i
  sleep 0.1
  xdotool key ctrl+v
  sleep 0.65
  import -window "$wid" "$OUT/15_sidebar_persian_search.png"

  xdotool key ctrl+shift+Tab
  sleep 0.55
  click_win 111 80
  sleep 0.35
  import -window "$wid" "$OUT/16_sidebar_outline_tab.png"

  # Compact Density + Full Edge-Bar
  xdotool key ctrl+shift+Tab
  sleep 0.45
  click_win 71 80
  sleep 0.25
  xdotool key ctrl+k
  sleep 0.35
  xdotool type --delay 20 "Compact"
  sleep 0.25
  xdotool key Return
  sleep 0.35
  xdotool key ctrl+k
  sleep 0.35
  xdotool type --delay 20 "Integrated Full-Edge"
  sleep 0.25
  xdotool key Return
  sleep 0.35
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/17_compact_edge_bar.png"

  # Restore Comfortable Density + Floating Capsule
  xdotool key ctrl+k
  sleep 0.3
  xdotool type --delay 20 "Comfortable"
  sleep 0.2
  xdotool key Return
  sleep 0.25
  xdotool key ctrl+k
  sleep 0.3
  xdotool type --delay 20 "Floating Capsule"
  sleep 0.2
  xdotool key Return
  sleep 0.25

  # Focus Mode (F)
  xdotool key f
  sleep 0.4
  import -window "$wid" "$OUT/18_focus_mode.png"
  xdotool key f
  sleep 0.35
  click_win 28 24
  sleep 0.3

  # 9. Small Window (800x600): Page Settings & Pen Popover
  xdotool windowsize "$wid" 800 600
  sleep 0.6
  click_win 746 564
  sleep 0.45
  import -window "$wid" "$OUT/10_800x600_page_settings.png"
  xdotool key Escape
  sleep 0.25
  xdotool key p
  sleep 0.2
  click_win 510 90
  sleep 0.45
  import -window "$wid" "$OUT/11_800x600_pen_popover.png"

  kill -0 "$pid"
' _ "$BIN" "$RUST_DIR" "$OUT_DIR"

# ---------------------------------------------------------------------------
# Session C: Matched-State Single-Tab Comparisons (sample.pdf @ Fit Page zoom)
# ---------------------------------------------------------------------------
xvfb-run -n $((DISPLAY_START + 10)) -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"; RUST_DIR="$2"; OUT="$3"
  "$BIN" "$RUST_DIR/assets/sample.pdf" >"$OUT/work/matched.log" 2>&1 &
  pid=$!
  trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT

  wid=""
  for _ in $(seq 1 60); do
    kill -0 "$pid" || { cat "$OUT/work/matched.log"; exit 1; }
    wid=$(xdotool search --onlyvisible --name "^veditor$" | head -1 || true)
    [ -n "$wid" ] && break
    sleep 0.2
  done
  [ -n "$wid" ] || { echo "matched window did not appear" >&2; exit 1; }

  xdotool windowfocus "$wid"
  xdotool windowsize "$wid" 1366 850
  xdotool windowmove "$wid" 0 0
  sleep 1.6

  click_win() {
    local tx="$1" ty="$2"
    if [ "$tx" -gt 1260 ]; then
      xdotool windowmove "$wid" -100 0
      sleep 0.08
      xdotool mousemove $((tx - 100)) "$ty" click 1
      sleep 0.08
      xdotool windowmove "$wid" 0 0
      sleep 0.08
    else
      xdotool mousemove "$tx" "$ty" click 1
    fi
  }

  # Set Fit to Page zoom (~91% matching G03/G04 golden zoom) via Command Palette
  xdotool key ctrl+k
  sleep 0.35
  xdotool type --delay 20 "Fit to Page"
  sleep 0.2
  xdotool key Return
  sleep 0.45

  # Select Pen and open Pen Popover (Light)
  xdotool key p
  sleep 0.2
  click_win 721 90
  sleep 0.45
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/19_matched_editor_pen_light_1366x850.png"

  # Toggle Dark mode with Pen Popover open (Dark)
  xdotool key ctrl+shift+l
  sleep 0.45
  xdotool mousemove --window "$wid" 520 520
  sleep 0.15
  import -window "$wid" "$OUT/20_matched_editor_pen_dark_1366x850.png"

  kill -0 "$pid"
' _ "$BIN" "$RUST_DIR" "$OUT_DIR"

# ---------------------------------------------------------------------------
# Session D: Phase 4 Toolbar Customization, Custom Presets, Profiles Roundtrip
# & Invalid Import, Stacking/Grouping, Dynamic Shortcuts Conflict, NAV-10, 800x600
# ---------------------------------------------------------------------------
xvfb-run -n $((DISPLAY_START + 15)) -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"; RUST_DIR="$2"; OUT="$3"
  "$BIN" "$RUST_DIR/reference/ink.pdf" >"$OUT/work/toolbar_qa.log" 2>&1 &
  pid=$!
  trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT

  wid=""
  for _ in $(seq 1 60); do
    kill -0 "$pid" || { cat "$OUT/work/toolbar_qa.log"; exit 1; }
    wid=$(xdotool search --onlyvisible --name "^veditor$" | head -1 || true)
    [ -n "$wid" ] && break
    sleep 0.2
  done
  [ -n "$wid" ] || { echo "toolbar_qa window did not appear" >&2; exit 1; }

  xdotool windowfocus "$wid"
  xdotool windowsize "$wid" 1366 850
  xdotool windowmove "$wid" 0 0
  sleep 1.6

  click_win() {
    local tx="$1" ty="$2"
    if [ "$tx" -gt 1260 ]; then
      xdotool windowmove "$wid" -100 0
      sleep 0.08
      xdotool mousemove $((tx - 100)) "$ty" click 1
      sleep 0.08
      xdotool windowmove "$wid" 0 0
      sleep 0.08
    else
      xdotool mousemove "$tx" "$ty" click 1
    fi
  }

  run_palette_cmd() {
    local query="$1"
    xdotool key ctrl+k
    sleep 0.35
    xdotool type --delay 18 "$query"
    sleep 0.25
    xdotool key Return
    sleep 0.4
  }

  # D1. Open Tool Library via [+] button (1111, 90)
  click_win 1111 90
  sleep 0.45
  import -window "$wid" "$OUT/21_tool_library_modal.png"

  # NAV-10 check on Tool Library: click dark backdrop (120, 120) closes modal cleanly
  click_win 120 120
  sleep 0.35
  import -window "$wid" "$OUT/21b_tool_library_nav10_closed.png"

  # Re-open Tool Library (+), click Pen "+ Preset" (835, 396) -> Slot Editor opens with auto-rotated Red (#ef4444)
  click_win 1111 90
  sleep 0.45
  click_win 835 396
  sleep 0.45
  import -window "$wid" "$OUT/22_slot_editor_modal.png"

  # Type custom label "Red Note" and press Return to add preset slot (auto-activates!)
  xdotool type --delay 20 "Red Note"
  sleep 0.2
  xdotool key Return
  sleep 0.45
  # Close Tool Library cleanly
  xdotool key Escape
  sleep 0.35

  # Draw horizontal stroke with active custom Red Note slot (y=260, x=620..820)
  xdotool mousemove 620 260 mousedown 1 mousemove 720 260 mousemove 820 260 mouseup 1
  sleep 0.3

  # Switch to built-in Pen via dynamic positional shortcut "3" -> draw below (y=320, x=620..820) -> MUST be indigo (#4f46e5)!
  xdotool key 3
  sleep 0.25
  xdotool mousemove 620 320 mousedown 1 mousemove 720 320 mousemove 820 320 mouseup 1
  sleep 0.3

  # Switch back to custom Red Note slot via dynamic positional shortcut "4" -> draw below (y=380, x=620..820) -> MUST be red!
  xdotool key 4
  sleep 0.25
  xdotool mousemove 620 380 mousedown 1 mousemove 720 380 mousemove 820 380 mouseup 1
  sleep 0.3
  import -window "$wid" "$OUT/22b_custom_slot_vs_builtin_ink.png"

  # D2. Toolbar Profiles Popover: open via [Layers] trigger (562, 90)
  click_win 562 90
  sleep 0.45
  import -window "$wid" "$OUT/23_profiles_popover.png"

  # Click "New Profile" (585, 238) -> type "Review" -> press Return (clones active profile with Red Note slot & switches to Pan)
  click_win 585 238
  sleep 0.35
  xdotool type --delay 20 "Review"
  sleep 0.2
  xdotool key Return
  sleep 0.45

  # Re-open Profiles Popover (562, 90) and click "Copy JSON" (717, 342)
  click_win 562 90
  sleep 0.4
  click_win 717 342
  sleep 0.35
  xclip -selection clipboard -target UTF8_STRING -o > "$OUT/work/exported_review_profile.json"
  xdotool key Escape
  sleep 0.25

  # Open Import JSON Modal via Command Palette, test INVALID JSON first -> must show inline error & NOT mutate active profile!
  run_palette_cmd "Import JSON"
  printf "%s" "{\"version\":99,\"name\":\"Broken\",\"tools\":[\"nonexistent\"]}" | xclip -selection clipboard -i
  sleep 0.1
  xdotool key ctrl+v
  sleep 0.2
  xdotool key Return
  sleep 0.4
  import -window "$wid" "$OUT/24_import_json_invalid.png"

  # Now test VALID legacy v1 JSON with colliding name "Review" + built-in rectangle and unsupported slot_rect_1!
  cat << "JSONEOF" | xclip -selection clipboard -i
{"version":1,"name":"Review","tools":["pan","select","pen","rectangle","slot_rect_1","highlighter"],"customSlots":[{"id":"slot_rect_1","tool":"rectangle","label":"Red Box","settings":{"shapeColor":"#ef4444","shapeWidth":3,"shapeStyle":"dashed"},"options":{"snapAngle15":true},"createdAt":1700000000}],"groups":[["select","lasso","text-select"],["pen","highlighter"],["rectangle"],["slot_rect_1"]]}
JSONEOF
  sleep 0.15
  # Click "Paste" button on Import JSON dialog (replaces invalid text with valid clipboard JSON!)
  click_win 872 356
  sleep 0.25
  xdotool key Return
  sleep 0.45

  # Verify lossless roundtrip: open Profiles popover (bar now has 1 stacked group [pen, highlighter] -> compact width!)
  run_palette_cmd "Toolbar Profiles"
  sleep 0.35
  import -window "$wid" "$OUT/25_profiles_after_import_collision.png"
  # Copy JSON of imported "Review (2)" profile (3 profiles now: list +72px -> Copy JSON at y=377, x=800? Use Settings -> Toolbar Copy JSON or click right side)
  xdotool key Escape
  sleep 0.25

  # Open Settings -> Toolbar via Command Palette to inspect Profiles, Stacking & Copy JSON deterministically
  run_palette_cmd "Toolbar Customization"
  sleep 0.45
  import -window "$wid" "$OUT/26_settings_toolbar_stacked.png"
  # Copy JSON of imported "Review (2)" profile (button at 987, 306) to verify lossless preservation of rectangle + slot_rect_1!
  click_win 987 306
  sleep 0.35
  xclip -selection clipboard -target UTF8_STRING -o > "$OUT/work/exported_roundtrip_legacy.json"
  xdotool key Escape
  sleep 0.3

  # Click the stack chevron next to Pen on the toolbar (group [pen, highlighter] is active from imported profile!)
  # The rectangle beside the stacked group shifts the centered chevron left by 21px.
  click_win 884 90
  sleep 0.45
  import -window "$wid" "$OUT/27_group_stack_menu.png"
  # NAV-10 click outside group menu dismisses cleanly
  click_win 550 500
  sleep 0.3

  # D3. Open Settings -> Shortcuts via Command Palette & verify conflict rejection
  run_palette_cmd "Customize Keyboard Shortcuts"
  sleep 0.45
  # Click Slot 3 keycap button (right column in Settings body, x~1010, y~380) -> press "1" (already bound to Slot 1) -> conflict banner!
  click_win 1015 385
  sleep 0.3
  xdotool key 1
  sleep 0.35
  import -window "$wid" "$OUT/28_settings_shortcuts_conflict.png"
  xdotool key Escape
  sleep 0.2
  xdotool key Escape
  sleep 0.25

  # D4. Switch to "Review" (with custom Red Note slot + 9 built-in favorites) and verify 800x600 narrow layout usability!
  run_palette_cmd "Toolbar Customization"
  sleep 0.4
  # Click "Review" profile chip (3rd chip in Toolbar Profiles row: 691, 270)
  click_win 691 270
  sleep 0.35
  # Verify Review has custom slot and resize to 800x600
  xdotool key Escape
  sleep 0.25
  xdotool windowsize "$wid" 800 600
  sleep 0.6
  import -window "$wid" "$OUT/29_800x600_custom_toolbar.png"

  kill -0 "$pid"
' _ "$BIN" "$RUST_DIR" "$OUT_DIR"

# ---------------------------------------------------------------------------
# Side-by-side comparisons + quantitative geometry, color & interaction checks
# ---------------------------------------------------------------------------
python3 - "$RUST_DIR" "$OUT_DIR" << 'PY'
import json, os, sys
from PIL import Image, ImageDraw

rust_dir, out_dir = sys.argv[1], sys.argv[2]
ref_dir = os.path.join(rust_dir, "reference")

def load_rgb(path):
    return Image.open(path).convert("RGB")

def rgb_dist(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2])

def make_comparison(ref_name, cur_name, out_name, label):
    ref_im = load_rgb(os.path.join(ref_dir, ref_name))
    cur_im = load_rgb(os.path.join(out_dir, cur_name))
    w = ref_im.width + cur_im.width + 24
    h = max(ref_im.height, cur_im.height) + 44
    canvas = Image.new("RGB", (w, h), (24, 27, 34))
    draw = ImageDraw.Draw(canvas)
    draw.text((16, 12), f"REFERENCE ({ref_name})", fill=(246, 223, 52))
    draw.text((ref_im.width + 32, 12), f"CURRENT RUST ({cur_name}) — {label}", fill=(96, 224, 248))
    canvas.paste(ref_im, (8, 36))
    canvas.paste(cur_im, (ref_im.width + 16, 36))
    canvas.save(os.path.join(out_dir, out_name))

# Original Phase 4 comparisons (preserved)
make_comparison("neo-brutalist-light-shelf.png", "01_shelf_light_1366x850.png", "compare_shelf_light.png", "Light Shelf 1366x850")
make_comparison("neo-brutalist-dark-shelf.png",  "02_shelf_dark_1366x850.png",  "compare_shelf_dark.png",  "Dark Shelf 1366x850")
make_comparison("neo-brutalist-light-pen.png",   "03_editor_pen_light_1366x850.png", "compare_editor_pen_light.png", "Light Editor + Pen 1366x850 (Multi-Tab)")
make_comparison("neo-brutalist-dark-pen.png",    "04_editor_pen_dark_1366x850.png",  "compare_editor_pen_dark.png",  "Dark Editor + Pen 1366x850 (Multi-Tab)")

# Matched-state single-tab Fit Page comparisons (same single-tab fixture & zoom)
make_comparison("neo-brutalist-light-pen.png",   "19_matched_editor_pen_light_1366x850.png", "compare_matched_editor_pen_light.png", "Matched Single-Tab Fit-Page Light")
make_comparison("neo-brutalist-dark-pen.png",    "20_matched_editor_pen_dark_1366x850.png",  "compare_matched_editor_pen_dark.png",  "Matched Single-Tab Fit-Page Dark")

def is_ink(rgb):
    return rgb[0] < 45 and rgb[1] < 48 and rgb[2] < 58

def scan_ink_runs_h(im, y, x0, x1):
    runs = []
    for x in range(x0, x1):
        if is_ink(im.getpixel((x, y))):
            if not runs or x > runs[-1][1] + 1:
                runs.append([x, x])
            else:
                runs[-1][1] = x
    return runs

def scan_ink_runs_v(im, x, y0, y1):
    runs = []
    for y in range(y0, y1):
        if is_ink(im.getpixel((x, y))):
            if not runs or y > runs[-1][1] + 1:
                runs.append([y, y])
            else:
                runs[-1][1] = y
    return runs

shelf_l = load_rgb(os.path.join(out_dir, "01_shelf_light_1366x850.png"))
shelf_d = load_rgb(os.path.join(out_dir, "02_shelf_dark_1366x850.png"))
pen_l   = load_rgb(os.path.join(out_dir, "03_editor_pen_light_1366x850.png"))
pen_d   = load_rgb(os.path.join(out_dir, "04_editor_pen_dark_1366x850.png"))
nav10   = load_rgb(os.path.join(out_dir, "04b_after_nav10_dismiss.png"))
matcha  = load_rgb(os.path.join(out_dir, "12_shelf_matcha_palette.png"))
compact = load_rgb(os.path.join(out_dir, "17_compact_edge_bar.png"))
ps_800  = load_rgb(os.path.join(out_dir, "10_800x600_page_settings.png"))
matched_l = load_rgb(os.path.join(out_dir, "19_matched_editor_pen_light_1366x850.png"))
slots_ink = load_rgb(os.path.join(out_dir, "22b_custom_slot_vs_builtin_ink.png"))
inv_json  = load_rgb(os.path.join(out_dir, "24_import_json_invalid.png"))
stack_pop = load_rgb(os.path.join(out_dir, "27_group_stack_menu.png"))
sc_conf   = load_rgb(os.path.join(out_dir, "28_settings_shortcuts_conflict.png"))
narrow_tb = load_rgb(os.path.join(out_dir, "29_800x600_custom_toolbar.png"))

with open(os.path.join(ref_dir, "layout.json")) as f:
    ref_layout = json.load(f)["neo-brutalist-light"]

report = {"checks": []}
def check(name, actual, expected, ok):
    report["checks"].append({"name": name, "actual": actual, "expected": expected, "pass": bool(ok)})
    print(f"[PHASE4-QA] {name}: actual={actual} expected={expected} -> {'PASS' if ok else 'FAIL'}")
    if not ok:
        sys.exit(1)

# 1. Exact dimensions
check("shelf_light_size", list(shelf_l.size), [1366, 850], shelf_l.size == (1366, 850))
check("editor_pen_light_size", list(pen_l.size), [1366, 850], pen_l.size == (1366, 850))
check("matched_pen_light_size", list(matched_l.size), [1366, 850], matched_l.size == (1366, 850))
check("small_window_size", list(ps_800.size), [800, 600], ps_800.size == (800, 600))

# 2. Classic Brut Light & Dark backdrop / surface color fidelity
sl_bg = shelf_l.getpixel((1200, 700))
sd_bg = shelf_d.getpixel((1200, 700))
el_bg = pen_l.getpixel((420, 420))
ed_bg = pen_d.getpixel((420, 420))
el_surf = pen_l.getpixel((100, 700))
ed_surf = pen_d.getpixel((100, 700))

check("classic_light_shelf_backdrop_rgb", list(sl_bg), [0x4e, 0x7d, 0x9e], rgb_dist(sl_bg, (0x4e, 0x7d, 0x9e)) <= 12)
check("classic_dark_shelf_backdrop_rgb",  list(sd_bg), [0x24, 0x4f, 0x6f], rgb_dist(sd_bg, (0x24, 0x4f, 0x6f)) <= 12)
check("classic_light_editor_backdrop_rgb", list(el_bg), [0x4c, 0x78, 0x96], rgb_dist(el_bg, (0x4c, 0x78, 0x96)) <= 12)
check("classic_dark_editor_backdrop_rgb",  list(ed_bg), [0x1f, 0x45, 0x62], rgb_dist(ed_bg, (0x1f, 0x45, 0x62)) <= 12)
check("classic_light_surface_rgb", list(el_surf), [0xf2, 0xef, 0xe6], rgb_dist(el_surf, (0xf2, 0xef, 0xe6)) <= 10)
check("classic_dark_surface_rgb",  list(ed_surf), [0x47, 0x4f, 0x61], rgb_dist(ed_surf, (0x47, 0x4f, 0x61)) <= 10)

# 2b. Cyan inset logo framing check on Shelf (20..56, 70..106) and Header
shelf_logo_cyan = sum(
    1 for y in range(72, 104) for x in range(22, 54)
    if shelf_l.getpixel((x, y))[2] > 210 and shelf_l.getpixel((x, y))[1] > 190 and shelf_l.getpixel((x, y))[0] < 130
)
check("shelf_logo_cyan_inset_frame", shelf_logo_cyan, ">=200", shelf_logo_cyan >= 200)

# 3. Matcha Tangerine live palette switch verification
matcha_bg = matcha.getpixel((1200, 700))
check("matcha_light_backdrop_rgb", list(matcha_bg), [0x51, 0x7a, 0x66], rgb_dist(matcha_bg, (0x51, 0x7a, 0x66)) <= 12)

# 4. Layout.json geometry checks
right_runs = scan_ink_runs_h(shelf_l, 28, 1300, 1345)
settings_left = right_runs[0][0]
check("shelf_settings_btn_left_x", settings_left, ref_layout["shelf"]["#shelf-settings-btn"][0], abs(settings_left - 1304) <= 2)

import_runs = scan_ink_runs_h(shelf_l, 110, 820, 1340)
import_left = import_runs[0][0]
import_right = import_runs[-2][1] + 1
import_w = import_right - import_left
check("shelf_import_card_x_and_w", [import_left, import_w], [825, 505], abs(import_left - 825) <= 2 and abs(import_w - 505) <= 4)

hdr_runs = scan_ink_runs_v(pen_l, 900, 36, 56)
hdr_bottom = hdr_runs[0][1] + 1
check("editor_header_height_comfortable", hdr_bottom, 48, abs(hdr_bottom - 48) <= 2)

cmp_hdr_runs = scan_ink_runs_v(compact, 900, 30, 50)
cmp_hdr_bottom = cmp_hdr_runs[0][1] + 1
check("editor_header_height_compact", cmp_hdr_bottom, 40, abs(cmp_hdr_bottom - 40) <= 2)

sb_runs = scan_ink_runs_h(pen_l, 450, 295, 315)
sb_right = sb_runs[0][1] + 1
check("editor_sidebar_width", sb_right, 304, abs(sb_right - 304) <= 2)

pop_x_runs = scan_ink_runs_h(pen_l, 300, 545, 910)
pop_left = pop_x_runs[0][0]
pop_w = (pop_x_runs[-2][1] + 1) - pop_left
check("pen_popover_width", pop_w, 320, abs(pop_w - 320) <= 4)

# The page cards end before the sidebar clipping boundary. Check both outlines.
for x in [142, 286]:
    pixels = sum(is_ink(pen_l.getpixel((xx,y))) for xx in range(x-1,x+3) for y in range(250,360))
    check(f"thumbnail_border_{x}",pixels,">=100",pixels>=100)

multi = load_rgb(os.path.join(out_dir, "33_multi.png"))
for x in [68,212]:
    r,g,b = multi.getpixel((x,418))
    check(f"selected_page_{x}",[r,g,b],"cyan",r<140 and g>170 and b>190)
for filename in ["34_extract.png","35_saveas.png"]:
    dialog = load_rgb(os.path.join(out_dir,filename))
    light = dialog.getpixel((485,404))
    shade = dialog.getpixel((410,404))
    check(filename, [light,shade], "modal over dimmed stage",min(light)>175 and max(shade)<160)

# 5. NAV-10 safe dismissal
def is_indigo(rgb):
    r, g, b = rgb
    return b > 175 and (b - r) > 85 and (b - g) > 85

def is_red_ink(rgb):
    r, g, b = rgb
    return r > 185 and (r - g) > 80 and (r - b) > 80

for filename, drawn in [("30_shapes.png", True), ("31_shapes_undo.png", False)]:
    sheet = load_rgb(os.path.join(out_dir, filename))
    for i, tool in enumerate(["rectangle", "ellipse", "line", "arrow", "polygon"]):
        red = sum(is_red_ink(sheet.getpixel((x, y)))
                  for y in range(320, 420) for x in range(595+90*i, 675+90*i))
        check(tool + ("_draw" if drawn else "_undo"), red, ">=70" if drawn else 0,
              red >= 70 if drawn else red == 0)

indigo_after_nav10 = sum(
    1 for y in range(290, 350) for x in range(930, 990)
    if is_indigo(nav10.getpixel((x, y)))
)
check("nav10_dismiss_zero_ink_dots", indigo_after_nav10, 0, indigo_after_nav10 <= 5)

paper_bright = sum(
    1 for y in range(240, 480, 4) for x in range(740, 940, 4)
    if nav10.getpixel((x, y))[0] > 235 and nav10.getpixel((x, y))[1] > 235
)
check("nav10_dismiss_closed_popover", paper_bright, ">=2000", paper_bright >= 2000)

# 6. 800x600 Page Settings unclipped check
single_tile_cyan = sum(
    1 for y in range(130, 198) for x in range(515, 635)
    if ps_800.getpixel((x, y))[2] > 200 and ps_800.getpixel((x, y))[0] < 120
)
single_tile_text = sum(
    1 for y in range(155, 196) for x in range(520, 630)
    if is_ink(ps_800.getpixel((x, y)))
)
check("800x600_page_settings_single_tile_visible", [single_tile_cyan, single_tile_text], [">=1500", ">=40"], single_tile_cyan >= 1500 and single_tile_text >= 40)

# 7. Session D checks: independent Custom Red Pen slot vs Built-in Indigo Pen via dynamic shortcuts 3 & 4
red_top = sum(1 for y in range(248, 274) for x in range(620, 820) if is_red_ink(slots_ink.getpixel((x, y))))
indigo_mid = sum(1 for y in range(308, 334) for x in range(620, 820) if is_indigo(slots_ink.getpixel((x, y))))
red_bot = sum(1 for y in range(368, 394) for x in range(620, 820) if is_red_ink(slots_ink.getpixel((x, y))))
check("custom_slot_initial_red_stroke", red_top, ">=120", red_top >= 120)
check("builtin_pen_shortcut3_indigo_stroke", indigo_mid, ">=120", indigo_mid >= 120)
check("custom_slot_shortcut4_red_stroke", red_bot, ">=120", red_bot >= 120)

# 8. Exported profile JSON validation (from Copy JSON of cloned "Review" profile)
exported_path = os.path.join(out_dir, "work", "exported_review_profile.json")
with open(exported_path) as f:
    exported = json.load(f)
check("exported_profile_version_and_name", [exported.get("version"), exported.get("name")], [1, "Review"], exported.get("version") == 1 and exported.get("name") == "Review")
exported_slots = exported.get("customSlots", [])
check("exported_profile_contains_custom_slot", len(exported_slots), ">=1", len(exported_slots) >= 1 and exported_slots[0].get("label") == "Red Note")

# 8b. Lossless roundtrip check of imported "Review (2)" profile preserving unsupported rectangle + slot_rect_1
rt_path = os.path.join(out_dir, "work", "exported_roundtrip_legacy.json")
with open(rt_path) as f:
    rt = json.load(f)
rt_tools = rt.get("tools", [])
rt_slot_ids = [s.get("id") for s in rt.get("customSlots", [])]
check("imported_collision_name_and_lossless_roundtrip", [rt.get("name"), "rectangle" in rt_tools, "slot_rect_1" in rt_slot_ids], ["Review (2)", True, True], rt.get("name") == "Review (2)" and "rectangle" in rt_tools and "slot_rect_1" in rt_slot_ids)

# 9. Invalid JSON import rendered coral error alert inside modal (tile_4 #ff7a8a) without closing modal
coral_err_px = sum(
    1 for y in range(340, 460) for x in range(440, 920)
    if inv_json.getpixel((x, y))[0] > 215 and inv_json.getpixel((x, y))[1] < 165 and inv_json.getpixel((x, y))[2] < 175
)
check("invalid_profile_json_shows_error_banner", coral_err_px, ">=800", coral_err_px >= 800)

# 10. Stacked group menu popover opened below toolbar stack chevron
stack_card_px = sum(
    1 for y in range(130, 260) for x in range(770, 1025)
    if rgb_dist(stack_pop.getpixel((x, y)), (0xf2, 0xef, 0xe6)) <= 20
)
check("group_stack_menu_visible", stack_card_px, ">=5000", stack_card_px >= 5000)

# 10b. Shortcut conflict check in Settings -> Shortcuts rendered rose tile_4 conflict banner
sc_coral_px = sum(
    1 for y in range(240, 305) for x in range(490, 1090)
    if rgb_dist(sc_conf.getpixel((x, y)), (219, 169, 194)) <= 35
)
check("shortcut_conflict_shows_error_banner", sc_coral_px, ">=5000", sc_coral_px >= 5000)

# 11. Narrow 800x600 toolbar with custom preset remains cleanly framed inside 304..800
narrow_bar_runs = scan_ink_runs_h(narrow_tb, 90, 305, 795)
narrow_left = narrow_bar_runs[0][0]
narrow_right = narrow_bar_runs[-1][1]
check("narrow_800x600_custom_toolbar_within_viewport", [narrow_left, narrow_right], [">=315", "<=790"], narrow_left >= 315 and narrow_right <= 790)

with open(os.path.join(out_dir, "metrics_report.json"), "w") as f:
    json.dump(report, f, indent=2)

print(f"PHASE4_X11_QA_OK checks={len(report['checks'])} out={out_dir}")
PY
