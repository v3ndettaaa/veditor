#!/usr/bin/env bash
# Exercise the release binary under an isolated X11 server. Requires Xvfb,
# xdotool, ImageMagick, Python/Pillow and a Vulkan driver, as for Phase 3.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$root/target/qa/usr/bin:$PATH" LD_LIBRARY_PATH="$root/target/qa/usr/lib:${LD_LIBRARY_PATH:-}"
export BIN=${BIN:-"$root/target/release/veditor"} FILE="$root/reference/ink.pdf"
out=$(mktemp -d "$root/target/cards-check.XXXXXX")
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
key t
click 690 420
sleep .45
xdotool type --delay 45 "First line"
key Return
xdotool type --delay 45 "Second line"
key ctrl+Return
shot text
click 1046 90
sleep .4
click 710 540
sleep .4
xdotool type --delay 45 "My sticky note"
key ctrl+Return
shot note
key p
drag 740 625 830 625 995 625
xdotool mousemove 660 690
shot ink
key h
click 722 560
shot pin
click 722 560
shot opened
click 1088 90
sleep .4
click 680 270
sleep .45
xdotool type --delay 40 "Second page"
shot linkform
click 729 469
key ctrl+a
key 2
key ctrl+Return
shot link
key h
click 738 285
shot destination
SESSION
python3 - <<'PY'
from PIL import Image
def count(name, rect, predicate):
    image = Image.open(name+'.png').convert('RGB').crop(rect)
    return sum(predicate(r,g,b) for r,g,b in getattr(image,'get_flattened_data',image.getdata)())
def blue(r,g,b):
    return b-r>90 and b-g>40
def paper(r,g,b):
    return r>240 and g>200 and b<180
def dark(r,g,b):
    return max(r,g,b)<160
for y in [421,440]:
    assert count('text',(691,y,820,y+19),dark)>35, 'Missing line of text'
note=(708,538,896,726)
assert count('note',note,paper)>29000
assert 600<count('pin',note,paper)<1250
for name in ('ink','opened'):
    assert count(name,note,paper)>29000
    assert count(name,(732,616,892,634),blue)>80
    assert count(name,(900,616,1000,634),blue)==0, 'Ink escaped the note'
assert count('link',(680,270,840,305),blue)>3000
assert count('destination',(680,270,840,305),blue)==0
assert count('destination',(212,206,286,218),lambda r,g,b:b-r>50)>count('link',(212,206,286,218),lambda r,g,b:b-r>50)
print('Multiline text, clipped note ink, collapse, expansion and page link passed')
PY
