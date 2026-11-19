#!/bin/bash
# Matched A/B on a list surface that core/Screens.kt actually builds, on a device that only accepts key events.
# `input tap` is ignored by the BRAVIA, and Settings is paged by a category strip whose focused node often
# carries no text, so the route to the sheet is D-pad + uiautomator focus reads, never coordinates. The search
# sheet ("Find a setting") is the deterministic venue: every row on it goes through Screens.pickerRow, and unlike
# ProfilesActivity its window reports real frames, so gfxinfo can be read here.
# Usage: scripts/tvsheet-ab.sh <device> <hub-url> [abl-token] [steps]   (run once per arm; props are read once per process)
# Hardware walk: focus probes may fail or return empty mid-walk and the retry loops
# handle that, so no -e; -u guards unset vars, pipefail still surfaces pipe failures.
set -uo pipefail
#!/bin/bash
A=${ADB:-/opt/homebrew/bin/adb}; D=${1:?set DEV serial}; PKG=com.scenix.tv.debug; HUB=${2:?set hub URL}
D="${D:?set DEV serial}"; HUB="${HUB:?set hub URL}"; ABL="${3:-}"; STEPS="${4:-12}"
sh(){ $A -s $D shell "$1" 2>/dev/null | tr -d '\r'; }
lbl(){ sh "uiautomator dump /sdcard/s.xml >/dev/null 2>&1; cat /sdcard/s.xml" | python3 -c "
import sys,re
xml=sys.stdin.read(); out=''
for m in re.finditer(r'<node\b[^>]*>',xml):
    t=m.group(0)
    if 'focused=\"true\"' not in t: continue
    for pat in (r'text=\"([^\"]+)\"',r'content-desc=\"([^\"]+)\"'):
        g=re.search(pat,t)
        if g and g.group(1).strip(): out=g.group(1).strip()[:40]; break
print(out)"; }
K(){ $A -s $D shell "input keyevent $1"; sleep "$2"; }
sh "am force-stop $PKG"
sh "setprop debug.scenix.perf 1; setprop debug.scenix.perf.ms 0.01; setprop debug.scenix.perf.gap 24; setprop debug.scenix.abl ${ABL:+\"$ABL\"}${ABL:-''}"
sh "am start -n $PKG/com.scenix.tv.MainActivity --es hub_url $HUB" >/dev/null; sleep 9
K KEYCODE_DPAD_CENTER 3
for i in 1 2 3; do K KEYCODE_DPAD_UP 0.35; done
for i in $(seq 1 9); do f=$(lbl); case "$f" in *etting*) break;; esac; K KEYCODE_DPAD_RIGHT 0.5; done
echo "  strip: $f"; K KEYCODE_DPAD_CENTER 3
echo "  activity: $(sh 'dumpsys window | grep -m1 mCurrentFocus' | grep -oE '[A-Za-z]+Activity' | head -1)"
for i in $(seq 1 8); do f=$(lbl); case "$(echo "$f"|tr 'A-Z' 'a-z')" in *"find a setting"*) break;; esac; K KEYCODE_DPAD_DOWN 0.4; done
echo "  search row focus: $f"; K KEYCODE_DPAD_CENTER 3
echo "  sheet open, walking $STEPS presses (abl=[$ABL])"
sh 'logcat -c'; sh "dumpsys gfxinfo $PKG reset"
n=0; while [ $n -lt $STEPS ]; do K KEYCODE_DPAD_DOWN 0.14; n=$((n+1)); done
N=$($A -s $D shell "uiautomator dump /sdcard/s2.xml >/dev/null 2>&1; cat /sdcard/s2.xml" | tr -d '\r' | python3 -c "
import sys,re
xml=sys.stdin.read(); c=[g.group(1) for m in re.finditer(r'<node\b[^>]*>',xml) for g in [re.search(r'text=\"([^\"]+)\"',m.group(0))] if g and 'setting' in g.group(1).lower()]
print(len(c))")
echo "  rows mentioning settings in tree after walk: $N"
OUT="${TMPDIR:-/tmp}/tvsheet-$(echo "$D" | tr -c "A-Za-z0-9" "_")-${ABL:-memo}";
sh "dumpsys gfxinfo $PKG" > "$OUT-gfx.txt"; $A -s $D logcat -d -s ScenixPerf:I | tr -d '\r' > "$OUT-spans.txt";
echo "  wrote $OUT-gfx.txt and $OUT-spans.txt"
