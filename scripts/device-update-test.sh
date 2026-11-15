#!/usr/bin/env bash
#
# scripts/device-update-test.sh — the update path on a real Android TV, in one repeatable run.
#
# The headless check (scripts/check-update-path.mjs) proves the hub's side and the shapes of every
# answer. It cannot prove the last centimetre: that a television actually notices a published build,
# asks the person, streams 350 MB without corrupting it, and hands the file to Android's installer.
# That last centimetre is where REQUEST_INSTALL_PACKAGES, the FileProvider path in
# res/xml/file_paths.xml and the content:// URI all have to agree, and none of them fail loudly when
# they do not — the installer simply never appears.
#
#   usage:  SERIAL=<adb serial> scripts/device-update-test.sh
#           e.g.  SERIAL=emulator-5558 scripts/device-update-test.sh
#                 SERIAL=<tv address>:5555 HUB_HOST=<this machine's LAN address> \
#                   scripts/device-update-test.sh
#           (the second form is a physical television — docs/testing.md names which panel is the
#           device-evidence device and on which port slice. The serial and the hub address the TV must
#           dial are BOTH arguments, never baked in below: a script that hardcodes somebody's set is a
#           script whose result means nothing to the next runner); needs: a running emulator or
#           adb-connected TV this machine can install to; the debug APK built (cd app && ./gradlew
#           assembleDebug); nothing else.
#
# What it does, in order, all of it reversible and confined to $SERIAL and /tmp:
#   1  starts a throwaway hub from THIS checkout on an unused port with DATA_DIR under /tmp, so the
#      household's own hub data is never touched;
#   2  publishes the freshly built APK into it (scripts/publish-apk.mjs, identity read by aapt2);
#   3  claims a newer version code for that same file (CLAIM_CODE) — the state a television reaches
#      after a release lands. Without a second signed build this is how "newer than installed" is
#      produced honestly: the bytes are real, only the announced number is ahead, and Android then
#      reinstalls the same version rather than upgrading. Everything else — detection, offer dialog,
#      download, digest check, installer handoff — is the real path;
#   4  seeds the app's preferences (hub_url, auto_update, last_update_check=0) through run-as, which
#      needs no root and writes only this app's private files;
#   5  launches the shell, waits for the auto-check, screenshots the offer, presses OK, and prints
#      the logcat lines plus which window Android moved focus to — the installer is only proven if
#      com.google.android.packageinstaller takes the content:// URI.
#
# Two cases worth reading in the output:
#   HUB MODE     with hub_url set  → "your Hub publishes …", offer, "downloaded build N from hub
#                                    (…, verified=true)", installer window.
#   STANDALONE   with NO hub_url   → "no update source configured (scenix.update.repo is empty and
#                                    this TV has no Hub to ask)" and no request leaves the device.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
ADB="$SDK/platform-tools/adb"
SERIAL="${SERIAL:-}"
APK="${APK:-$ROOT/app/build/outputs/apk/debug/app-debug.apk}"
PORT="${PORT:-8792}"
RUN="${RUN:-/tmp/scenix-device-update-test}"
CLAIM_CODE="${CLAIM_CODE:-}"           # e.g. installed+1, to simulate a newer published release
HUB_HOST="${HUB_HOST:-10.0.2.2}"       # what the TV dials: 10.0.2.2 is an AVD's alias for THIS machine,
                                       # not a household address; a physical TV needs this machine's LAN
                                       # address here, which is why it is an argument and never a default
                                       # someone has to edit.
[ -n "$SERIAL" ] || { echo "set SERIAL=<adb serial> — currently attached:"; "$ADB" devices; exit 2; }
[ -x "$ADB" ] || { echo "no adb at $ADB — set ANDROID_HOME"; exit 2; }
[ -f "$APK" ] || { echo "no APK at $APK — run: cd app && ./gradlew assembleDebug"; exit 2; }
A() { "$ADB" -s "$SERIAL" "$@"; }

# Which variant is installed on that device: debug, qa or release. Read from the device rather than
# assumed, because the two lanes coexist on the test bench and installing over the wrong one silently
# tests nothing.
PKG="${PKG:-$(A shell pm list packages | sed -n 's/^package:\(com\.scenix\.tv[a-z.]*\)$/\1/p' | head -1)}"
PKG="${PKG:-com.scenix.tv.debug}"
echo "== device $SERIAL · package $PKG · hub on :$PORT (the TV reaches it at http://$HUB_HOST:$PORT)"

# 1. a hub of our own, with its own data directory
mkdir -p "$RUN/data"
PORT="$PORT" DATA_DIR="$RUN/data" ANNOUNCE=0 PROBE_ENABLED=0 HUB_AUTORESTART=0 LOG_REQUESTS=1 \
  node "$ROOT/hub/index.js" > "$RUN/hub.log" 2>&1 &
HUB=$!
trap 'kill $HUB 2>/dev/null || true' EXIT
sleep 2

# 2 + 3. publish the build the television will be offered
ANDROID_HOME="$SDK" node "$ROOT/scripts/publish-apk.mjs" --apk "$APK" --dest "$RUN/data"
if [ -n "$CLAIM_CODE" ]; then
  node -e '
    const fs = require("fs"), f = process.argv[1], claim = Number(process.argv[2]);
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const real = j.versionCode;
    j.versionCode = claim; j.versionName = "device-test-" + claim;
    j.claimedForDeviceTest = "the file really is versionCode " + real + "; this run announces " + claim;
    fs.writeFileSync(f, JSON.stringify(j, null, 1));
    console.log("publish: announcing versionCode " + claim + " for the same bytes (real code " + real + ")");
  ' "$RUN/data/apk/latest.json" "$CLAIM_CODE"
fi
curl -sS "http://127.0.0.1:$PORT/app/v1/hub/update?check=1" \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);
      console.log("hub says: state="+j.state+", version="+(j.version&&j.version.appVersionCode)+
        ", published apk="+(j.apk&&j.apk.versionCode)+" ("+(j.apk&&j.apk.size)+" bytes, verifiedBy "+(j.apk&&j.apk.verifiedBy)+")")})'

# 4. install and point the app at this hub without any UI fiddling
A install -r "$APK" >/dev/null
A shell am force-stop "$PKG"
cat > "$RUN/prefs.xml" <<XML
<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="hub_url">http://$HUB_HOST:$PORT</string>
    <boolean name="auto_update" value="true" />
    <long name="last_update_check" value="0" />
</map>
XML
A push "$RUN/prefs.xml" /data/local/tmp/scenix.xml >/dev/null
A shell "run-as $PKG sh -c 'mkdir -p shared_prefs && cp /data/local/tmp/scenix.xml shared_prefs/scenix.xml'"
# HUB_HOST is what the television dials; an AVD reaches this machine at 10.0.2.2, a physical TV needs
# this machine's LAN address passed in, and nothing here guesses either one.

A logcat -c
A shell am start -n "$PKG/com.scenix.tv.BrowseActivity" >/dev/null
sleep 6
A shell input keyevent KEYCODE_DPAD_CENTER          # leave the profile picker
sleep 10
A exec-out screencap -p > "$RUN/01-offer.png"
echo "== HUB MODE, after the auto-check (screenshot: $RUN/01-offer.png)"
A logcat -d | grep -E "ScenixUpdate|ScenixHubUpdate" || echo "   (nothing logged — no update was offered)"

A shell input keyevent KEYCODE_DPAD_CENTER          # DOWNLOAD & INSTALL
sleep 45                                            # a real 350 MB stream + digest pass
A exec-out screencap -p > "$RUN/02-installer.png"
echo "== HUB MODE, after accepting (the installer must name the content:// URI)"
A logcat -d | grep -E "ScenixUpdate|ScenixHubUpdate" || true
A logcat -d | grep -o "dat=content://$PKG.fileprovider/[^ ]* typ=application/vnd.android.package-archive" | head -1 || true
A shell dumpsys window | grep mCurrentFocus | head -1 || true
A shell dumpsys package "$PKG" | grep -E "versionCode|versionName" | head -2 || true

# 6. the same build with nothing configured: a factory-fresh standalone television. It must say why it
#    is not offering anything instead of silently staying quiet, and no request may leave the device —
#    scenix.update.repo was left empty in this APK, so there is nobody to call.
A shell am force-stop "$PKG"
cat > "$RUN/prefs-standalone.xml" <<XML
<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <boolean name="auto_update" value="true" />
    <long name="last_update_check" value="0" />
</map>
XML
A push "$RUN/prefs-standalone.xml" /data/local/tmp/scenix.xml >/dev/null
A shell "run-as $PKG sh -c 'cp /data/local/tmp/scenix.xml shared_prefs/scenix.xml'"
A logcat -c
A shell am start -n "$PKG/com.scenix.tv.BrowseActivity" >/dev/null
sleep 6
A shell input keyevent KEYCODE_DPAD_CENTER; sleep 8
echo "== STANDALONE (no Hub), after the auto-check — expect one honest line, and no download"
A logcat -d | grep -E "ScenixUpdate|ScenixHubUpdate" || echo "   (nothing logged: this build cannot explain itself — see core/Updates.kt)"

echo "== done. Screenshots, prefs and this hub's log are in $RUN; the throwaway hub is stopped on exit."
