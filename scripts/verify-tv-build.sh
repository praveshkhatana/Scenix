#!/usr/bin/env bash
# Verify a freshly installed build on the television from this desk - no keys, no remote.
#
# Why this exists: a fresh install sits on the profile picker until someone selects a profile, and
# until then the TV's own local API answers nothing (http=000). Twice now a stale /tmp/*.json body
# was read as if it were a live answer. So every probe here prints its HTTP status first and only
# parses a body when that status is 200.
#
# Usage: TV_IP=<tv-lan-ip> scripts/verify-tv-build.sh [expected-versionName]
set -u
TV_IP="${TV_IP:?set TV_IP=<tv-lan-ip>}"
PORT="${TV_PORT:-8787}"
BASE="http://${TV_IP}:${PORT}"
EXPECT_VER="${1:-}"
PASS=0; FAIL=0
ok()   { printf '  ok   %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  FAIL %s\n' "$1"; FAIL=$((FAIL+1)); }

# fetch <name> <path> -> sets CODE and BODY (BODY only trusted when CODE=200)
fetch() {
  local name="$1" path="$2" out
  out=$(curl -s --max-time "${TMO:-20}" -w '\n%{http_code}' "${BASE}${path}")
  CODE="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
  printf '  %-26s http=%s' "$name" "$CODE"
  if [ "$CODE" = "200" ]; then echo ""; return 0; fi
  echo "  (body ignored)"; return 1
}

echo "== build identity =="
if command -v adb >/dev/null 2>&1; then
  ADB="$(command -v adb)"
else
  ADB="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb"
fi
if [ -x "$ADB" ] && "$ADB" -s "${TV_IP}:5555" get-state >/dev/null 2>&1; then
  VER=$("$ADB" -s "${TV_IP}:5555" shell dumpsys package com.scenix.tv 2>/dev/null | tr -d '\r' | grep -m1 versionName | sed 's/.*versionName=//')
  UPD=$("$ADB" -s "${TV_IP}:5555" shell dumpsys package com.scenix.tv 2>/dev/null | tr -d '\r' | grep -m1 lastUpdateTime | sed 's/.*lastUpdateTime=//')
  echo "  versionName=$VER  lastUpdateTime=$UPD"
  [ -n "$EXPECT_VER" ] && { [ "$VER" = "$EXPECT_VER" ] && ok "version is $EXPECT_VER" || bad "wanted $EXPECT_VER, got '$VER'"; }
  FOCUS=$("$ADB" -s "${TV_IP}:5555" shell dumpsys window 2>/dev/null | tr -d '\r' | grep -m1 mCurrentFocus)
  echo "  focus: ${FOCUS#*mCurrentFocus=}"
else
  echo "  adb not attached to ${TV_IP}:5555 - identity must be read another way"
fi

echo "== local API alive? =="
if ! fetch healthz /healthz; then
  echo "  The TV app is not answering. Select a profile on the screen, then re-run."
  exit 2
fi
printf '%s\n' "$BODY" | head -c 300; echo

echo "== standalone capability + library routes =="
# The row audits live here: caps must say live=true, the live payload must expose adultGroups (absent
# means an older build - the adult rule shipped after this), and every genre shelf must be both full
# of tagged items and actually answer the spelling that was asked.
fetch caps /app/v1/caps >/dev/null && {
  LIVE=$(printf '%s' "$BODY" | jq -r '.caps.live // .live // "absent"')
  printf '  caps.live=%s games=%s\n' "$LIVE" "$(printf '%s' "$BODY" | jq -r '.caps.games // .games // "absent"')"
  [ "$LIVE" = "true" ] && ok "caps live=true" || bad "caps live=$LIVE"
}
fetch addons '/app/v1/addons?profile=viewer' >/dev/null && {
  N=$(printf '%s' "$BODY" | jq -r '(.addons // .)|length')
  printf '  addons=%s\n' "$N"
  [ "$N" -ge 4 ] && ok "addons=$N" || bad "addons=$N"
}
fetch live '/app/v1/live/channels?profile=viewer' >/dev/null && {
  CH=$(printf '%s' "$BODY" | jq -r '.channels|length')
  GR=$(printf '%s' "$BODY" | jq -r '.groups|length')
  printf '  live channels=%s groups=%s lineup keys=%s\n' "$CH" "$GR" "$(printf '%s' "$BODY" | jq -r '.lineup|keys|join(",")')"
  [ "$CH" -ge 800 ] && ok "live channels=$CH" || bad "live channels=$CH"
}
# adultGroups lives in the settings envelope (one row per adult group the playlist publishes, with its
# hidden/revealed state), not in the live wall - the wall is what gets zapped, the envelope is what the
# Settings -> Live TV panel reads. Empty array means published but this playlist has no adult groups.
fetch settings '/app/v1/settings?profile=viewer' >/dev/null && {
  AG=$(printf '%s' "$BODY" | jq -r 'if .live.adultGroups==null then "ABSENT (older build)" else (.live.adultGroups|length) end')
  printf '  settings live.adultGroups=%s groups=%s\n' "$AG" "$(printf '%s' "$BODY" | jq -r '.live.groups|length')"
  [ "$AG" != "ABSENT (older build)" ] && ok "adultGroups published ($AG matched)" || bad "adultGroups absent - adult rule not in this build"
}

echo "== genre shelf: tag audit (the spelling bug that hid a whole shelf) =="
for g in "Sci Fi" "sci-fi" "scifi" "Crime"; do
  enc=$(printf '%s' "$g" | jq -sRr @uri)
  if fetch "genre[$g]" "/app/v1/genre?name=${enc}&profile=viewer" >/dev/null; then
    # The audit that matters: does every card actually carry a genre, and does any of its words
    # match the spelling asked for? A shelf can be full of rows and still be wrong answers.
    ITEMS=$(printf '%s' "$BODY" | jq -r '.items|length')
    TAG=$(printf '%s' "$BODY" | jq -r '[.items[]|select((.genres // [])|length>0)]|length')
    MATCH=$(printf '%s' "$BODY" | jq --arg g "$g" -r 'def norm(s): s|ascii_downcase|gsub("[^a-z0-9]+";""); norm($g) as $want | [.items[]|select((.genres // [])|map(norm(.))|any(. == $want))]|length')
    printf '  items=%s with-any-genre=%s matching-words=%s\n' "$ITEMS" "$TAG" "$MATCH"
    { [ "$ITEMS" -gt 0 ] && [ "$TAG" = "$ITEMS" ] && [ "$MATCH" = "$ITEMS" ]; } \
      && ok "genre[$g] $ITEMS items, all tagged and spelling-matched" \
      || bad "genre[$g] items=$ITEMS tagged=$TAG spelling-matched=$MATCH"
  fi
done

echo "== meta parity with the hub for one series (73 episodes expected) =="
if fetch meta '/app/v1/meta/imdb:tt0944947?type=series&profile=viewer' >/dev/null; then
  # Cinemeta publishes a series' episode list under `videos`; this backend normalises it into
  # item.episodes with episode/season/title/thumb/synopsis/releasedAt. 73 seats is the hub's own count,
  # and every seat must carry a title and a thumb - the detail-page bug was exactly this band missing.
  EP=$(printf '%s' "$BODY" | jq -r '.item.episodes|length')
  SEATS=$(printf '%s' "$BODY" | jq -r '[.item.episodes[]|select(.title!=null and .thumb!=null)]|length')
  printf '  episodes=%s non-null title+thumb=%s\n' "$EP" "$SEATS"
  [ "$EP" = 73 ] && [ "$SEATS" = 73 ] && ok "meta 73/73 seats with title+thumb" || bad "meta episodes=$EP seats=$SEATS"
fi

echo "== playback route (cold resolve can take ~12 s) =="
if [ "${SKIP_PLAY:-0}" = "1" ]; then
  echo "  skipped (SKIP_PLAY=1): a cold torrent resolve warms caches and skews anyone measuring presses on the TV"
else
TMO=45
if fetch stream '/app/v1/stream/imdb:tt0944947:1:1?profile=viewer' >/dev/null; then
  printf '  stream mode=%s\n' "$(printf '%s' "$BODY" | jq -r '.streams[0].availability.type // .streams[0].type // "?"')"
fi
fetch liveplay '/app/v1/play?identity=norm:cartoon-network-hd&type=tv&profile=viewer' >/dev/null || true
fi

echo
echo "PASS=$PASS FAIL=$FAIL"
echo "Read the http= column before believing any number above."
[ "$FAIL" = 0 ]
