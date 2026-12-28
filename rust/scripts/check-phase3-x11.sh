#!/usr/bin/env bash
# Reproducible headless Linux X11 (Xvfb) QA script for Phase 3 with automated
# pixel/state regression assertions:
# - Neo-Brutalist Pen / Highlighter / Eraser popovers (1366x850 & 800x600) + visible scrollability
# - Spacebar consistent dismissal of ALL menus (Pen popover & View menu)
# - TextBox non-interception outside Text mode & when overlays open (NAV-10 dismiss,
#   Pen drawing starting on/crossing/releasing inside TextBox, Highlighter across TextBox,
#   Object Eraser deleting TextBox + undo, Text mode editing preserved)
# - Pen/Highlighter/Hold clamping to original page on margin exit (no premature commit)
# - Eraser margin exit & opposite-side re-entry data-loss guard (no middle slash + atomic undo)
# - Draw-and-Hold shape snapping + live guides + 2-step undo
# - Dedicated Highlighter layer beneath Pen + Shift straight-line lock + Soft Dark tint calibration
# - Pixel Eraser slicing + single-gesture atomic undo
# - Per-tab isolation (Persian mixed-text.pdf) & Read-Only Copy snapshot preservation
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUST_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
BIN=${BIN:-"$RUST_DIR/target/release/veditor"}
QA_TOOLS_DIR=${QA_TOOLS_DIR:-"$RUST_DIR/target/qa/usr"}
WORK_DIR=${WORK_DIR:-"$RUST_DIR/target/qa/phase3-check/repro"}
DISPLAY_START=${DISPLAY_START:-140}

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

xvfb-run -n "$DISPLAY_START" -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  dbus-run-session -- bash -euo pipefail -c '
  BIN="$1"
  RUST_DIR="$2"
  OUT="$3/shots"

  # Write a zero-dependency stdlib PNG visual assertion helper in $OUT/qa_assert.py
  cat > "$OUT/qa_assert.py" << '\''PY'\''
import struct, sys, zlib

def paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c

def load_png(path):
    try:
        from PIL import Image
    except ImportError:
        pass
    else:
        with Image.open(path) as im:
            return im.width, im.height, 2, 3, b"", im.convert("RGB").tobytes()
    with open(path, "rb") as f:
        data = f.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"not PNG: {path}"
    pos = 8
    w = h = bd = ct = 0
    plte = b""
    idat = bytearray()
    while pos < len(data):
        ln, typ = struct.unpack(">I4s", data[pos:pos + 8])
        chunk = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bd, ct, comp, flt, inter = struct.unpack(">IIBBBBB", chunk)
            assert bd == 8 and inter == 0, f"unsupported PNG {path}: bd={bd} inter={inter}"
        elif typ == b"PLTE":
            plte = chunk
        elif typ == b"IDAT":
            idat.extend(chunk)
        elif typ == b"IEND":
            break
    raw = zlib.decompress(bytes(idat))
    bpp = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ct]
    stride = w * bpp
    recon = bytearray(h * stride)
    off = 0
    for y in range(h):
        ft = raw[off]
        off += 1
        row = raw[off:off + stride]
        off += stride
        dst = y * stride
        for x in range(stride):
            val = row[x]
            a = recon[dst + x - bpp] if x >= bpp else 0
            b = recon[dst - stride + x] if y > 0 else 0
            c = recon[dst - stride + x - bpp] if (x >= bpp and y > 0) else 0
            if ft == 0:
                recon[dst + x] = val
            elif ft == 1:
                recon[dst + x] = (val + a) & 0xFF
            elif ft == 2:
                recon[dst + x] = (val + b) & 0xFF
            elif ft == 3:
                recon[dst + x] = (val + ((a + b) >> 1)) & 0xFF
            elif ft == 4:
                recon[dst + x] = (val + paeth(a, b, c)) & 0xFF
            else:
                raise ValueError(f"bad PNG filter {ft}")
    return w, h, ct, bpp, plte, recon

def pixel(img, x, y):
    w, h, ct, bpp, plte, recon = img
    idx = (y * w + x) * bpp
    if ct == 2 or ct == 6:
        return recon[idx], recon[idx + 1], recon[idx + 2]
    if ct == 3:
        p = recon[idx] * 3
        return plte[p], plte[p + 1], plte[p + 2]
    v = recon[idx]
    return v, v, v

def count_pred(img, box, pred):
    x0, y0, x1, y1 = box
    w, h = img[0], img[1]
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w, x1), min(h, y1)
    n = 0
    for y in range(y0, y1):
        for x in range(x0, x1):
            if pred(*pixel(img, x, y)):
                n += 1
    return n

def diff_pixels(img_a, img_b, box, thresh=18):
    x0, y0, x1, y1 = box
    w, h = min(img_a[0], img_b[0]), min(img_a[1], img_b[1])
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w, x1), min(h, y1)
    n = 0
    for y in range(y0, y1):
        for x in range(x0, x1):
            r1, g1, b1 = pixel(img_a, x, y)
            r2, g2, b2 = pixel(img_b, x, y)
            if abs(r1 - r2) + abs(g1 - g2) + abs(b1 - b2) > thresh:
                n += 1
    return n

def centroid_y(img, box, pred):
    x0, y0, x1, y1 = box
    w, h = img[0], img[1]
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w, x1), min(h, y1)
    total = 0
    cnt = 0
    for y in range(y0, y1):
        for x in range(x0, x1):
            if pred(*pixel(img, x, y)):
                total += y
                cnt += 1
    return (total / cnt) if cnt else None, cnt

is_indigo_pen = lambda r, g, b: b > 175 and (b - r) > 85 and (b - g) > 85
is_focus_blue = lambda r, g, b: r < 70 and 55 <= g <= 130 and b > 180
is_yellow_thumb = lambda r, g, b: r > 215 and g > 195 and b < 95
is_yellow_hl = lambda r, g, b: r > 220 and g > 205 and b < 195 and (r - b) > 35
is_non_white = lambda r, g, b: r < 240 or g < 240 or b < 240
is_dark_border = lambda r, g, b: r < 95 and g < 105 and b < 120

cmd = sys.argv[1]
if cmd == "count":
    img = load_png(sys.argv[2])
    pred_name = sys.argv[3]
    box = tuple(int(v) for v in sys.argv[4:8])
    op = sys.argv[8]
    val = int(sys.argv[9])
    label = sys.argv[10]
    preds = {
        "indigo": is_indigo_pen,
        "focus_blue": is_focus_blue,
        "yellow_thumb": is_yellow_thumb,
        "yellow_hl": is_yellow_hl,
        "non_white": is_non_white,
        "dark_border": is_dark_border,
    }
    n = count_pred(img, box, preds[pred_name])
    ok = (n >= val) if op == ">=" else (n <= val)
    status = "PASS" if ok else "FAIL"
    print(f"[QA] {label}: {pred_name}={n} (expect {op} {val}) -> {status}")
    if not ok:
        sys.exit(1)
elif cmd == "diff":
    a = load_png(sys.argv[2])
    b = load_png(sys.argv[3])
    box = tuple(int(v) for v in sys.argv[4:8])
    op = sys.argv[8]
    val = int(sys.argv[9])
    label = sys.argv[10]
    n = diff_pixels(a, b, box)
    ok = (n >= val) if op == ">=" else (n <= val)
    status = "PASS" if ok else "FAIL"
    print(f"[QA] {label}: diff={n} (expect {op} {val}) -> {status}")
    if not ok:
        sys.exit(1)
elif cmd == "thumb_moved_down":
    a = load_png(sys.argv[2])
    b = load_png(sys.argv[3])
    box = tuple(int(v) for v in sys.argv[4:8])
    min_delta = float(sys.argv[8])
    label = sys.argv[9]
    ya, ca = centroid_y(a, box, is_yellow_thumb)
    yb, cb = centroid_y(b, box, is_yellow_thumb)
    ok = ya is not None and yb is not None and ca >= 30 and cb >= 30 and (yb - ya) >= min_delta
    status = "PASS" if ok else "FAIL"
    delta = (yb - ya) if (ya is not None and yb is not None) else None
    print(f"[QA] {label}: y_before={ya} (n={ca}), y_after={yb} (n={cb}), delta={delta} -> {status}")
    if not ok:
        sys.exit(1)
else:
    raise SystemExit(f"unknown cmd: {cmd}")
PY

  qa() { python3 "$OUT/qa_assert.py" "$@"; }

  # Open mixed-text.pdf first, then ink.pdf so ink.pdf (3-page letter) is active on launch
  "$BIN" \
    "$RUST_DIR/reference/mixed-text.pdf" \
    "$RUST_DIR/reference/ink.pdf" \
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

  import -window "$wid" "$OUT/00_baseline.png"

  # 1. Pen tool + open Pen popover (click active Pen tool at x=721, y=90) + verify visible scrollability at 1366x850
  xdotool key p
  sleep 0.2
  xdotool mousemove 721 90 click 1
  sleep 0.45
  import -window "$wid" "$OUT/01_pen_popover.png"
  # Scrollbar thumb must be visibly rendered on the right edge of the anchored Pen popover (x=561..881, y=128..654)
  qa count "$OUT/01_pen_popover.png" yellow_thumb 857 165 883 628 ">=" 80 "Pen popover 1366x850 has visible scrollbar thumb"
  # Click the bottom scroll cue bar ("More options · Scroll" at y=640) to scroll down to Palm Rejection / Spacebar Pan
  xdotool mousemove 721 640 click 1
  sleep 0.35
  import -window "$wid" "$OUT/01b_pen_popover_scrolled.png"
  qa diff "$OUT/01_pen_popover.png" "$OUT/01b_pen_popover_scrolled.png" 575 420 853 620 ">=" 2500 "Pen popover 1366x850 scrolled lower options into view"
  qa thumb_moved_down "$OUT/01_pen_popover.png" "$OUT/01b_pen_popover_scrolled.png" 857 165 883 628 15 "Pen popover 1366x850 scrollbar thumb moved down"

  # Also verify mouse-wheel scrolling back up works on the Pen popover
  xdotool mousemove 721 420 click 4 click 4 click 4
  sleep 0.35
  import -window "$wid" "$OUT/01b2_pen_popover_wheel_up.png"
  qa diff "$OUT/01b_pen_popover_scrolled.png" "$OUT/01b2_pen_popover_wheel_up.png" 575 250 853 620 ">=" 2000 "Pen popover 1366x850 responded to mouse-wheel scroll"

  # 1b. Spacebar consistently dismisses Pen popover AND View menu
  xdotool key space
  sleep 0.25
  import -window "$wid" "$OUT/01c_space_dismissed_pen_popover.png"
  qa diff "$OUT/00_baseline.png" "$OUT/01c_space_dismissed_pen_popover.png" 557 125 885 660 "<=" 50 "Spacebar dismissed Pen popover"

  # Click bottom-right ^ % trigger pill (1272..1350 -> 1278 stays under Xvfb 1279 clamp)
  xdotool mousemove 1278 814 click 1
  sleep 0.35
  import -window "$wid" "$OUT/01d_view_menu_open.png"
  qa diff "$OUT/00_baseline.png" "$OUT/01d_view_menu_open.png" 1060 350 1345 775 ">=" 5000 "View menu opened"
  xdotool key space
  sleep 0.25
  import -window "$wid" "$OUT/01e_space_dismissed_view_menu.png"
  qa diff "$OUT/00_baseline.png" "$OUT/01e_space_dismissed_view_menu.png" 1060 350 1345 775 "<=" 50 "Spacebar dismissed View menu"

  # 2. Regression checks for TextBox non-interception (viewport.rs:602)
  # Create a TextBox at (745, 250) so its right edge sticks out past the centered Pen popover (x=561..881)
  xdotool key t
  sleep 0.2
  xdotool mousemove 745 250 click 1
  sleep 0.25
  xdotool type --delay 25 "Hello"
  sleep 0.25
  xdotool key Escape
  sleep 0.25
  import -window "$wid" "$OUT/02a_textbox_created.png"
  qa count "$OUT/02a_textbox_created.png" dark_border 740 245 1025 290 ">=" 400 "TextBox created visibly"
  qa count "$OUT/02a_textbox_created.png" focus_blue 740 245 1025 290 "<=" 20 "TextBox unfocused after Escape"

  # 2a. NAV-10: Open Pen popover and click directly on exposed TextBox -> must dismiss popover, NOT focus TextBox, NOT draw dot
  xdotool key p
  sleep 0.2
  xdotool mousemove 721 90 click 1
  sleep 0.4
  xdotool mousemove 906 266 click 1
  sleep 0.25
  import -window "$wid" "$OUT/02b_nav10_dismiss_over_textbox.png"
  qa diff "$OUT/02a_textbox_created.png" "$OUT/02b_nav10_dismiss_over_textbox.png" 557 125 885 660 "<=" 80 "NAV-10 click on exposed TextBox dismissed popover"
  qa count "$OUT/02b_nav10_dismiss_over_textbox.png" focus_blue 740 245 1025 290 "<=" 20 "NAV-10 click on exposed TextBox did not steal focus"
  qa count "$OUT/02b_nav10_dismiss_over_textbox.png" indigo 884 245 938 285 "<=" 10 "NAV-10 dismiss over TextBox drew zero dots"

  # 2b. Pen drawing into and releasing INSIDE TextBox (must NOT vanish on mouseout) + starting ON TextBox
  xdotool mousemove 733 266 mousedown 1
  for pt in "738 266" "755 266" "780 266" "805 266"; do
    xdotool mousemove $pt
    sleep 0.025
  done
  xdotool mouseup 1
  xdotool mousemove 733 340
  sleep 0.25
  import -window "$wid" "$OUT/02c_pen_released_inside_textbox.png"
  qa count "$OUT/02c_pen_released_inside_textbox.png" indigo 730 258 745 274 ">=" 15 "Pen stroke released inside TextBox survived mouseout"
  qa count "$OUT/02c_pen_released_inside_textbox.png" focus_blue 740 245 1025 290 "<=" 20 "Pen release inside TextBox did not steal focus"

  # Start Pen stroke directly INSIDE TextBox and drag downward out of it
  xdotool mousemove 790 266 mousedown 1
  for pt in "790 285" "790 305" "790 325" "790 340"; do
    xdotool mousemove $pt
    sleep 0.025
  done
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/02d_pen_started_on_textbox.png"
  qa count "$OUT/02d_pen_started_on_textbox.png" indigo 782 296 798 338 ">=" 40 "Pen stroke starting ON TextBox drew out cleanly"

  # 2c. Object Eraser erasing TextBox + Ctrl+Z restoring TextBox + Text mode editing still works
  xdotool key e
  sleep 0.2
  xdotool mousemove 805 90 click 1
  sleep 0.4
  # Click Object mode button (center tile in Smart Eraser popover anchored at x=645..965)
  xdotool mousemove 805 278 click 1
  sleep 0.2
  # Dismiss Eraser popover cleanly (click blank area)
  xdotool mousemove 490 620 click 1
  sleep 0.2
  # Click directly on TextBox to erase it with Object Eraser
  xdotool mousemove 800 266 click 1
  xdotool mousemove 460 580
  sleep 0.25
  import -window "$wid" "$OUT/02e_object_erased_textbox.png"
  qa count "$OUT/02e_object_erased_textbox.png" dark_border 660 245 1025 290 "<=" 10 "Object Eraser erased TextBox cleanly"

  # Undo restores TextBox, then switch to Text mode and verify editing focus & content preservation still work
  xdotool mousemove 450 500
  xdotool key ctrl+z
  sleep 0.25
  import -window "$wid" "$OUT/02e2_textbox_restored.png"
  qa diff "$OUT/02a_textbox_created.png" "$OUT/02e2_textbox_restored.png" 750 258 788 276 "<=" 80 "TextBox typed content preserved across non-interactive toggles & undo"
  xdotool key t
  sleep 0.2
  xdotool mousemove 800 266 click 1
  sleep 0.25
  import -window "$wid" "$OUT/02f_text_mode_refocused.png"
  qa count "$OUT/02f_text_mode_refocused.png" focus_blue 740 245 1025 290 ">=" 200 "Text mode still focuses TextBox for editing"
  xdotool key Escape
  sleep 0.2
  # Undo the 2 pen strokes + textbox so page is clean for margin/eraser/Phase 3 tests
  xdotool key ctrl+z
  sleep 0.15
  xdotool key ctrl+z
  sleep 0.15
  xdotool key ctrl+z
  sleep 0.25

  # 3. Regression check: Pen leaving page by >1px clamps to original page (no premature commit)
  xdotool key p
  sleep 0.2
  xdotool mousemove 635 390 mousedown 1
  for pt in "610 390" "585 390" "555 390" "525 390" "525 430" "560 430" "590 430" "630 430" "680 430"; do
    xdotool mousemove $pt
    sleep 0.025
  done
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/03a_pen_margin_clamped_continuous.png"
  qa count "$OUT/03a_pen_margin_clamped_continuous.png" indigo 595 382 636 398 ">=" 40 "Pen pre-margin segment present"
  qa count "$OUT/03a_pen_margin_clamped_continuous.png" indigo 595 422 678 438 ">=" 80 "Pen continued seamlessly after margin exit & re-entry"
  # Single Ctrl+Z must remove BOTH segments atomically (confirming it stayed one clamped stroke)
  xdotool mousemove 450 500
  xdotool key ctrl+z
  sleep 0.25
  import -window "$wid" "$OUT/03b_pen_margin_clamped_undone.png"
  qa count "$OUT/03b_pen_margin_clamped_undone.png" indigo 580 375 690 445 "<=" 5 "Clamped margin stroke undone in one atomic Ctrl+Z"

  # 4. Regression check: Eraser data-loss bug (viewport.rs:300)
  # Draw 4 vertical strokes: Left (600), Mid-Left (735), Mid-Right (875), Right (1045)
  for sx in 600 735 875 1045; do
    xdotool mousemove $sx 475 mousedown 1
    for sy in 500 530 560 595; do
      xdotool mousemove $sx $sy
      sleep 0.02
    done
    xdotool mouseup 1
    sleep 0.15
  done
  import -window "$wid" "$OUT/04a_before_margin_eraser.png"
  qa count "$OUT/04a_before_margin_eraser.png" indigo 726 485 744 585 ">=" 120 "Middle-left stroke drawn"
  qa count "$OUT/04a_before_margin_eraser.png" indigo 866 485 884 585 ">=" 120 "Middle-right stroke drawn"

  # Switch Eraser back to Stroke mode (left tile in Smart Eraser popover anchored at x=750..1070)
  xdotool key e
  sleep 0.2
  xdotool mousemove 805 90 click 1
  sleep 0.4
  xdotool mousemove 700 278 click 1
  sleep 0.2
  xdotool mousemove 620 650 click 1
  sleep 0.2

  # Single atomic eraser drag: hit Left stroke -> exit left margin -> loop outside below page -> re-enter right -> hit Right stroke
  xdotool mousemove 600 535 mousedown 1
  for pt in "575 535" "505 535" "505 832" "1150 832" "1150 535" "1080 535" "1045 535"; do
    xdotool mousemove $pt
    sleep 0.03
  done
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/04b_after_margin_eraser.png"
  qa count "$OUT/04b_after_margin_eraser.png" indigo 590 485 610 585 "<=" 5 "Left edge stroke erased"
  qa count "$OUT/04b_after_margin_eraser.png" indigo 1035 485 1055 585 "<=" 5 "Right edge stroke erased"
  qa count "$OUT/04b_after_margin_eraser.png" indigo 726 485 744 585 ">=" 120 "Middle-left stroke UNTOUCHED after opposite-side re-entry"
  qa count "$OUT/04b_after_margin_eraser.png" indigo 866 485 884 585 ">=" 120 "Middle-right stroke UNTOUCHED after opposite-side re-entry"

  # ONE Ctrl+Z must restore BOTH Left & Right strokes atomically!
  xdotool key ctrl+z
  sleep 0.25
  import -window "$wid" "$OUT/04c_margin_eraser_atomic_undo.png"
  qa count "$OUT/04c_margin_eraser_atomic_undo.png" indigo 590 485 610 585 ">=" 120 "Atomic undo restored left stroke"
  qa count "$OUT/04c_margin_eraser_atomic_undo.png" indigo 1035 485 1055 585 ">=" 120 "Atomic undo restored right stroke"
  # Undo the 4 vertical test strokes cleanly
  for _ in 1 2 3 4; do
    xdotool key ctrl+z
    sleep 0.12
  done

  # 5. Freehand Pen curved stroke + Draw-and-Hold shape snapping + live guides + 2-step undo
  xdotool key p
  sleep 0.2
  xdotool mousemove 620 260 mousedown 1
  for pt in "645 245" "670 232" "698 222" "728 228" "758 248" "788 268" "818 264" "850 248" "885 232"; do
    xdotool mousemove $pt
    sleep 0.025
  done
  xdotool mouseup 1
  sleep 0.25

  # Draw-and-Hold wobbly horizontal line -> wait 480ms -> live drag -> capture with snapped line & guide!
  xdotool mousemove 620 350 mousedown 1
  for pt in "645 358" "670 344" "695 357" "720 346" "745 356" "770 347" "795 354" "820 348" "845 352" "865 350"; do
    xdotool mousemove $pt
    sleep 0.025
  done
  sleep 0.48
  xdotool mousemove 920 352
  sleep 0.15
  import -window "$wid" "$OUT/05_hold_shape_live_guides.png"
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/05b_hold_committed.png"
  # 2-step undo: Ctrl+Z reverts snapped line back to raw wobbly ink, Ctrl+Shift+Z restores snapped line
  xdotool key ctrl+z
  sleep 0.25
  import -window "$wid" "$OUT/05c_hold_undo_step1_raw_ink.png"
  qa diff "$OUT/05b_hold_committed.png" "$OUT/05c_hold_undo_step1_raw_ink.png" 615 335 930 370 ">=" 120 "Hold 2-step undo reverted snapped shape to raw ink"
  xdotool key ctrl+shift+z
  sleep 0.25

  # 6. Highlighter tool (M) + popover + Shift straight highlight under Pen + Soft Dark tint
  xdotool key m
  sleep 0.2
  xdotool mousemove 763 90 click 1
  sleep 0.4
  import -window "$wid" "$OUT/06_highlighter_popover.png"
  xdotool mousemove 475 420 click 1
  sleep 0.25

  xdotool keydown Shift_L
  xdotool mousemove 605 250 mousedown 1
  for pt in "680 256" "760 245" "840 254" "910 250"; do
    xdotool mousemove $pt
    sleep 0.03
  done
  xdotool mouseup 1
  xdotool keyup Shift_L
  sleep 0.25

  xdotool mousemove 630 460 mousedown 1
  for pt in "700 440" "775 475" "720 515" "675 465" "755 450" "855 485"; do
    xdotool mousemove $pt
    sleep 0.03
  done
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/07_highlighter_under_pen.png"
  qa count "$OUT/07_highlighter_under_pen.png" yellow_hl 615 240 900 262 ">=" 1000 "Highlighter straight stroke rendered"

  # Soft Dark tint calibration & adaptive cursor (swatch 3 in Page settings tray)
  xdotool mousemove 1278 814 click 1
  sleep 0.35
  xdotool mousemove 1265 579 click 1
  sleep 0.45
  xdotool mousemove 620 560 click 1
  sleep 0.45
  xdotool mousemove 760 310
  sleep 0.2
  import -window "$wid" "$OUT/08_soft_dark_highlighter_cursor.png"

  # Restore Normal tint (swatch 0 in Page settings tray)
  xdotool mousemove 1278 814 click 1
  sleep 0.3
  xdotool mousemove 1105 579 click 1
  sleep 0.35
  xdotool mousemove 620 560 click 1
  sleep 0.35

  # 7. Pixel Eraser slice + atomic Ctrl+Z restore
  xdotool key e
  sleep 0.2
  xdotool mousemove 805 90 click 1
  sleep 0.4
  import -window "$wid" "$OUT/09_eraser_popover.png"
  xdotool mousemove 910 278 click 1
  sleep 0.25
  xdotool mousemove 620 580 click 1
  sleep 0.2

  xdotool mousemove 755 215 mousedown 1
  for pt in "755 240" "755 265" "755 290"; do
    xdotool mousemove $pt
    sleep 0.03
  done
  xdotool mouseup 1
  sleep 0.25
  import -window "$wid" "$OUT/10_after_pixel_eraser_slice.png"
  qa count "$OUT/10_after_pixel_eraser_slice.png" indigo 750 238 760 258 "<=" 5 "Pixel eraser sliced gap through pen stroke"
  xdotool key ctrl+z
  sleep 0.25
  import -window "$wid" "$OUT/10b_after_pixel_eraser_undo.png"
  qa count "$OUT/10b_after_pixel_eraser_undo.png" indigo 748 238 762 258 ">=" 15 "Atomic Ctrl+Z restored pixel-sliced stroke"

  # 8. Switch to mixed-text.pdf (Ctrl+Tab), highlight over Persian text
  xdotool key ctrl+Tab
  sleep 0.6
  xdotool key m
  sleep 0.2
  xdotool keydown Shift_L
  xdotool mousemove 640 240 mousedown 1 mousemove 890 242 mouseup 1
  xdotool keyup Shift_L
  sleep 0.3
  import -window "$wid" "$OUT/11_persian_tab_highlight.png"

  # Switch back to ink.pdf and create Read-Only Copy
  xdotool key ctrl+Tab
  sleep 0.5
  xdotool mousemove 360 24 click 3
  sleep 0.35
  xdotool mousemove 420 144 click 1
  sleep 0.65
  import -window "$wid" "$OUT/12_ro_snapshot_phase3.png"

  # 9. Resize to 800x600, open Pen popover, verify visible scrollability & scrolling
  xdotool key ctrl+shift+Tab
  sleep 0.4
  xdotool windowsize "$wid" 800 600
  sleep 0.6
  xdotool key p
  sleep 0.2
  xdotool mousemove 510 90 click 1
  sleep 0.45
  import -window "$wid" "$OUT/13_800x600_pen_popover.png"
  # Scrollbar thumb on right edge of 320px popover anchored at x=350..670
  qa count "$OUT/13_800x600_pen_popover.png" yellow_thumb 644 165 674 510 ">=" 50 "Pen popover 800x600 has visible scrollbar thumb"
  # Click the bottom scroll cue bar at 800x600 (card bottom ~532, cue bar ~518)
  xdotool mousemove 510 518 click 1
  sleep 0.35
  import -window "$wid" "$OUT/13b_800x600_pen_popover_scrolled.png"
  qa diff "$OUT/13_800x600_pen_popover.png" "$OUT/13b_800x600_pen_popover_scrolled.png" 395 200 678 492 ">=" 4000 "Pen popover 800x600 scrolled clipped options into view"
  qa thumb_moved_down "$OUT/13_800x600_pen_popover.png" "$OUT/13b_800x600_pen_popover_scrolled.png" 644 165 674 510 20 "Pen popover 800x600 scrollbar thumb moved down"

  kill -0 "$pid"
  echo "PHASE3_X11_QA_OK shots=$OUT"
' _ "$BIN" "$RUST_DIR" "$WORK_DIR"
