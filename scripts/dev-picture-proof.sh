#!/usr/bin/env bash
# Time-to-picture on hardware: one cold Play press, then the same title with its page opened first.
# Hub mode, built-in engine (GATEWAY=auto), real torrentio title. Logs + screenshots under /tmp.
# Probe script: log greps often match nothing and the warm step must still run when
# the hub is down, so no -e; -u guards unset vars, pipefail surfaces pipe failures.
set -uo pipefail
ADB=/opt/homebrew/bin/adb
D=${DEV:-emulator-5556}
PKG=com.scenix.tv.debug
# HUB can be overridden for a panel that is not an emulator (a BRAVIA reaches this host by LAN IP).
HUB=${HUB:-http://10.0.2.2:${HUBPORT:-8795}}
ID=${IDENTITY:-imdb:tt7526136}
PROF=${PROFILE:-1000}

echo "== device state"; $ADB devices | grep -w "$D" || { echo "device $D not attached"; exit 2; }

press() {   # $1 = label
  $ADB -s "$D" shell am force-stop "$PKG" >/dev/null 2>&1
  sleep 2
  $ADB -s "$D" shell am start -W -n "$PKG/com.scenix.tv.PlayerActivity" \
    "--es profile $PROF" "--es identity $ID" "--es type movie" 2>&1 | sed 's/^/  /'
  for i in $(seq 1 24); do
    sleep 5
    if $ADB -s "$D" logcat -d -v time 2>/dev/null | grep -q "ScenixPlayer.*PICTURE"; then break; fi
  done
  $ADB -s "$D" exec-out screencap -p > "/tmp/scenix-picture-$1.png" 2>/dev/null
  echo "== $1 screenshot /tmp/scenix-picture-$1.png"
  $ADB -s "$D" logcat -d -v time 2>/dev/null | grep -E "ScenixPlayer" | grep -vE "bandwidth estimate" \
    | tail -40 > "/tmp/scenix-player-$1.log"
  grep -E "PICTURE|STATE_READY|BUFFERING|error|failover|out of time" "/tmp/scenix-player-$1.log" | tail -12 | sed 's/^/  /'
}

echo "== boot app pointed at hub $HUB"
$ADB -s "$D" shell am force-stop "$PKG" >/dev/null 2>&1   # onCreate applies the switches; a reused task does not
sleep 2
$ADB -s "$D" shell am start -n "$PKG/com.scenix.tv.MainActivity" "--es hub_url $HUB" --ez setup false >/dev/null 2>&1
sleep 10
$ADB -s "$D" shell input keyevent KEYCODE_DPAD_CENTER >/dev/null 2>&1   # step past the profile gate if it is up
sleep 3
$ADB -s "$D" logcat -d -v time | grep -E "ScenixActivity|ScenixHubWatch" | tail -3 | sed 's/^/  /'   # which backend this task will ask
PLAYS_BEFORE=$(grep -cE "PLAY TIMING" "/tmp/${HUBLOG:-hub8795g.log}" 2>/dev/null || echo 0)
echo "== plays served by this hub before the run: $PLAYS_BEFORE"

$ADB -s "$D" logcat -c
echo "== COLD press (no title page opened)"
press cold

echo "== warm: open the title page on the hub first, then press"
curl -s "http://127.0.0.1:${HUBPORT:-8795}/app/v1/meta/$ID?profile=$PROF&type=movie" -o /tmp/warm-meta.json
echo "  meta warmed: $(wc -c < /tmp/warm-meta.json) bytes"
sleep 2
$ADB -s "$D" logcat -c
press warm

echo "== seek test on the warm run"
$ADB -s "$D" shell input keyevent KEYCODE_MEDIA_FAST_FORWARD
sleep 2; $ADB -s "$D" shell input keyevent KEYCODE_MEDIA_FAST_FORWARD
sleep 8
$ADB -s "$D" exec-out screencap -p > /tmp/scenix-picture-after-seek.png 2>/dev/null
$ADB -s "$D" logcat -d -v time 2>/dev/null | grep -E "ScenixPlayer" | grep -vE "bandwidth estimate" | tail -20 | sed 's/^/  /'

echo "== three-minute soak: count every time the picture ran dry"
for i in $(seq 1 18); do sleep 10; $ADB -s "$D" shell input keyevent KEYCODE_DPAD_CENTER >/dev/null 2>&1; done
$ADB -s "$D" exec-out screencap -p > /tmp/scenix-soak-end.png 2>/dev/null
$ADB -s "$D" logcat -d -v time 2>/dev/null > /tmp/scenix-soak-full.log
echo "  re-buffer events: $(grep -cE "ran dry|stall|starv" /tmp/scenix-soak-full.log)"
grep -E "ran dry|PICTURE|failover" /tmp/scenix-soak-full.log | tail -14 | sed 's/^/  /'
echo "  serving backend: $(grep -cE "ScenixLocalHub" /tmp/scenix-soak-full.log) standalone lines, $(grep -cE "ScenixApi.*(play|hub)" /tmp/scenix-soak-full.log) hub-client lines"
echo done
