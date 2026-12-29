#!/usr/bin/env bash
# Exercise the release binary under an isolated X11 server. Requires Xvfb,
# xdotool, ImageMagick, Python/Pillow and a Vulkan driver, as for Phase 3.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$root/target/qa/usr/bin:$PATH" LD_LIBRARY_PATH="$root/target/qa/usr/lib:${LD_LIBRARY_PATH:-}"
export BIN=${BIN:-"$root/target/release/veditor"} FILE="$root/reference/ink.pdf"
out=$(mktemp -d "$root/target/drawing-check.XXXXXX")
echo "Screenshots in $out"
export XDG_CONFIG_HOME="$out/config" XDG_DATA_HOME="$out/data" XDG_CACHE_HOME="$out/cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
unset WAYLAND_DISPLAY
export XDG_SESSION_TYPE=x11
if [[ -f /usr/share/vulkan/icd.d/lvp_icd.json ]]; then
    export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json
fi
cd "$out"
xvfb-run -a -s "-screen 0 1600x1000x24 -nolisten tcp" dbus-run-session -- bash -eu <<'SESSION'
"$BIN" "$FILE" >app.log 2>&1 & pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
wid=$(timeout 20 xdotool search --sync --onlyvisible --name '^veditor$' | head -1)
xdotool windowfocus "$wid" windowsize "$wid" 1366 850 windowmove "$wid" 0 0
sleep 3
shot(){ sleep .55; import -window "$wid" "$1.png"; }
drag(){ xdotool mousemove "$1" "$2" mousedown 1 sleep .08 mousemove "$3" "$4" sleep .08 mousemove "$5" "$6" sleep .1 mouseup 1; }
key(){ xdotool key "$@"; sleep .22; }
click(){ xdotool mousemove "$1" "$2" click 1; }
key p
shot baseline
key ctrl+k
xdotool type --delay 25 Guides
sleep .4
key Return
sleep .45
click 1043 246
sleep .35
key Escape
key r
shot snap_off
xdotool mousemove 852 450 click 1 mousemove 700 650
shot horizontal
# Start within the edge capture band and intentionally deviate by 16 pixels.
drag 665 406 765 390 955 405
drag 1081 450 1073 510 1048 573
shot rotated
drag 743 398 773 439 805 487
shot moved
key r
shot closed
key ctrl+z
shot undone
# The requested translation is 102 px. Snapping to the page center requires 105 px.
click 794 90
sleep .4
drag 650 440 725 495 810 555
key s
click 650 482
sleep .35
drag 650 482 705 482 752 482
key Escape
shot centered
click 962 90
sleep .35
click 675 640
click 875 640
# Keep the two placed vertices while changing style, toggling the ruler and zooming.
key bracketright
key bracketright
key r
key r
key ctrl+equal
key ctrl+minus
click 790 760
xdotool mousemove 675 640
shot polygon_preview
click 675 640
shot triangle
key ctrl+z
shot polygon_undo
# Remove the move and the original rectangle, then draw two constrained
# shapes with non-square input deltas (145 x 66).
key ctrl+z
key ctrl+z
click 794 90
sleep .35
click 794 90
sleep .5
click 859 273
click 792 342
key Escape
drag 620 450 689 490 765 516
click 836 90
sleep .35
click 836 90
sleep .5
click 901 273
click 928 342
key Escape
drag 860 450 930 480 1005 516
shot constrained
key ctrl+k
xdotool type --delay 35 freeform
sleep .4
key Return
xdotool mousemove 655 665 mousedown 1 sleep .12 mousemove 712 620 sleep .1 \
    mousemove 820 656 sleep .1 mousemove 856 760 sleep .1 mousemove 753 725 \
    sleep .1 mousemove 660 670 sleep .1 mouseup 1
shot freeform
key ctrl+z
shot freeform_undo
SESSION
python3 - <<'PY'
from PIL import Image

def shot(name):
    return Image.open(name + ".png").convert("RGB")

# Each probe is on blank paper, inside the ruler in just one pose.
probes = [(665, 450), (1004, 548), (1067, 635)]
closed = shot("closed")
# First click turns the magnet on even when the master switch hid a saved "on".
off = shot("snap_off")
on = shot("horizontal")
for x in (773, 852):  # angle detent indicator and magnet button
    assert off.getpixel((x, 443)) != on.getpixel((x, 443)), ("snap toggle", x)
for i, name in enumerate(("horizontal", "rotated", "moved")):
    im = shot(name)
    covered = [im.getpixel(pt) != closed.getpixel(pt) for pt in probes]
    assert covered == [j == i for j in range(3)], (name, covered)

def ink_rows(im, x):
    return [y for y in range(382, 425)
            if im.getpixel((x, y))[2] - im.getpixel((x, y))[0] > 90]

baseline = shot("baseline")
undone = shot("undone")
for x in range(680, 940, 10):
    original = ink_rows(baseline, x)
    rows = sorted(set(ink_rows(closed, x)) - set(original))
    assert rows and min(rows) >= 410 and max(rows) <= 417, (x, rows)
    assert ink_rows(undone, x) == original, ("undo", x)
print("Ruler edge capture, rotation, translation, dismissal and undo passed")

def red_columns(im, y):
    return [x for x in range(600, 960)
            if im.getpixel((x, y))[0] - im.getpixel((x, y))[2] > 60]

edges = red_columns(shot("centered"), 492)
assert edges and abs((edges[0] + edges[-1]) / 2 - 835) <= 1, edges
triangle = shot("triangle")
preview = shot("polygon_preview")
for y in (680, 700, 720):
    for x in red_columns(triangle, y):
        assert any(abs(x-p) <= 1 for p in red_columns(preview, y)), ("preview", x, y)
assert len(red_columns(triangle, 640)) >= 190
sides = red_columns(triangle, 700)
assert sides and abs(sides[0] - 732) <= 3 and abs(sides[-1] - 832) <= 3, sides
restored = shot("polygon_undo")
assert not red_columns(restored, 700) and red_columns(restored, 492) == edges
print("Smart page alignment, polygon closure and single-step undo passed")

def red_pixels(im, box):
    return [(x, y) for y in range(box[1], box[3]) for x in range(box[0], box[2])
            if im.getpixel((x, y))[0] - im.getpixel((x, y))[2] > 60]

constrained = shot("constrained")
for left in (620, 860):
    pixels = red_pixels(constrained, (left-5, 445, left+151, 601))
    assert pixels, left
    xs, ys = zip(*pixels)
    assert abs(max(xs)-min(xs)-145) <= 4 and abs(max(ys)-min(ys)-145) <= 4, left
    corners = sum(x < left+12 and y < 462 for x, y in pixels)
    assert (corners > 0) == (left == 620), (left, corners)
area = (630, 610, 880, 780)
assert len(red_pixels(shot("freeform"), area)) > 200
assert not red_pixels(shot("freeform_undo"), area)
print("Square, circle, freeform drawing and undo passed")
PY
