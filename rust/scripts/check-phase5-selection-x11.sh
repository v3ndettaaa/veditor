#!/usr/bin/env bash
# Exercise the release binary under an isolated X11 server. Requires Xvfb,
# xdotool, ImageMagick, Python/Pillow and a Vulkan driver, as for Phase 3.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$root/target/qa/usr/bin:$PATH" LD_LIBRARY_PATH="$root/target/qa/usr/lib:${LD_LIBRARY_PATH:-}"
export BIN=${BIN:-"$root/target/release/veditor"} FILE="$root/reference/ink.pdf"
out=$(mktemp -d "$root/target/selection-check.XXXXXX")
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
key p
for y in 490 560 690; do
    drag 650 "$y" 750 "$y" 855 "$y"
done
key s
shot initial
# Entering Hand via Space must clear the old selection in both hold and toggle modes.
xdotool mousemove 700 490 click 1
key space
key ctrl+x
shot after_pan_cut
key s
# Select upwards so the floating toolbar below the first stroke won't intercept Shift-click.
xdotool mousemove 700 560 click 1 mousemove 700 490 keydown Shift click 1 keyup Shift
key Delete
shot additive
key ctrl+z
shot restored
drag 620 450 730 530 910 605
drag 700 490 717 505 740 530
shot moved
key ctrl+z
shot returned
key Escape
# Only a small section of each long stroke crosses the narrow loop.
xdotool keydown alt mousemove 700 455 mousedown 1 sleep .1 \
    mousemove 770 455 sleep .1 mousemove 770 600 sleep .1 mousemove 700 600 sleep .1 \
    mousemove 700 455 sleep .1 mouseup 1 keyup alt
key BackSpace
shot lasso
key ctrl+z
shot final
# Open the inspector on the first stroke. A whole slider drag must undo in one step.
inspect_stroke(){
    xdotool mousemove 690 490 click 3
    sleep .45
    xdotool mousemove 765 696 click 1
    sleep .45
}
inspect_stroke
xdotool mousemove 1283 366 click 1
key ctrl+a
xdotool type 18
key Return
shot wide
drag 1324 468 1240 468 1180 468
shot faint
key ctrl+z
shot opaque
key ctrl+shift+z
shot redone
inspect_stroke
xdotool mousemove 1280 516 click 1
shot deleted
key ctrl+z
shot recovered
# A canvas click must commit a pending numeric edit to the original selection.
inspect_stroke
xdotool mousemove 1283 436 click 1
key ctrl+a
xdotool type 100
sleep .3
xdotool mousemove 900 715 click 1
shot blur_commit
key ctrl+z
shot blur_undo
SESSION
python3 - <<'PY'
from PIL import Image
failed=[]
for name, expected in {
    'initial':'10101','after_pan_cut':'10101','additive':'00001','restored':'10101',
    'moved':'01011','returned':'10101','lasso':'00001','final':'10101'
}.items():
    im=Image.open(name+'.png').convert('RGB')
    # Probe the middle of each stroke, away from handles and selection borders.
    counts=[sum(b-r>90 and b-g>70 for r,g,b in (im.getpixel((x,yy)) for x in range(720,815) for yy in range(y-2,y+3)))
            for y in [490,530,560,600,690]]
    observed=''.join('1' if c>65 else '0' for c in counts)
    print(name,observed,expected,counts)
    if observed!=expected:
        failed.append(name)
for name, low, high in [
    ('wide', 150, 200), ('faint', 40, 90), ('opaque', 150, 200),
    ('redone', 40, 90), ('deleted', 0, 0), ('recovered', 40, 90),
    ('blur_commit', 150, 200), ('blur_undo', 40, 90)
]:
    im=Image.open(name+'.png').convert('RGB')
    # Sample within the widened stroke, outside the original 3px line.
    samples=[im.getpixel((740,y)) for y in (485,490,495)]
    contrast=[b-r for r,g,b in samples]
    print(name,contrast)
    if not all(low <= c <= high for c in contrast):
        failed.append(name)
if failed:
    raise SystemExit('Selection failures: '+', '.join(failed))
PY
