# Scenix Handoff (for the next engineer)

Snapshot: 2026-12-12 ~23:40 IST. Branch `codex/release-p81`, tip `36e7580`, pushed.
Box hub deployed at `36e7580`, VERSION `appVersionCode=91 appVersionName=0.2-p81 hubVersion=0.1.8`,
serving published APK `scenix-91-stable.apk` (sha256 `fccff14bbed1bba9221d8efbb568b90e9d6f9d02347ab825d848dcfe4e86ffc9`).
Both gates rc=0 (`check-update-path`, `check-phone-pairing`). CI on tag `v0.2-p81-91` was running at snapshot time.

## What this product is

- `app/` — Android TV app (Kotlin, Gradle, ExoPlayer-based player). Flavors: `lite` (no games browser) and `full`. Package `com.scenix.tv`.
- `hub/` — Node.js server (no framework, plain `http`), serves the web UI at `/ui/*` and the app API at `/app/v1/*` (play negotiation, remux, buffer, rows, live TV, hub self-update + APK streaming).
- `hub/web/` — the web front-end (vanilla JS/CSS, one fixed layout per platform; themes swap tokens only).
- Users: Sony Android TV (primary), iPhone via Safari/DDG, desktop browsers. LAN deployment at `192.168.0.24:8788`.

## Build / sign / publish / deploy (exact steps)

1. Bump `VERSION` (`appVersionCode` only ever goes up; `appVersionName`, `hubVersion`, `channel=stable` there too). `VERSION` is the single source of truth; Gradle reads it.
2. Build: `cd app` then `.\gradlew.bat :assembleLiteRelease :assembleFullRelease` (the wrapper lives at `app\gradlew.bat`, NOT the repo root; signing keystore must be present or the build refuses). Outputs land in `app\build\outputs\apk\<flavor>\release\`.
3. Publish: `node scripts/publish-apk.mjs --apk app\build\outputs\apk\lite\release\app-lite-release.apk` (always pass `--apk` explicitly: the auto-search assumes flat variant dirs and fails on the real nested layout). Writes `<dest>/apk/scenix-<code>-stable.apk` + `latest.json`. Default dest `ROOT/hub/data`; override with `--dest` or `DATA_DIR`.
4. Deploy to the box: `scp` the apk + `latest.json` to `/home/nagraj/scenix/hub/data/apk/`. The running hub picks it up with no restart (`GET /app/v1/hub/update?apk=1` streams it; the TV offers the update when `versionCode` is greater than installed).
5. Box repo: root is `/home/nagraj/scenix` (with `hub/` subdir inside). SSH `nagraj@192.168.0.24`. `git pull origin codex/release-p81` there. Remote `origin` = `https://github.com/praveshkhatana/Scenix.git`; the fetch refspec was narrowed to only `codex/release-p81` (games-mode / ps5-games-theme branches no longer exist upstream).
6. Restart hub on the box: `kill $(ps -eo pid,args | grep 'node .*index.js' | grep -v grep | awk '{print $1}')`, then `nohup /home/nagraj/scenix/run-hub.sh >/dev/null 2>&1 &`. `hub-watchdog.sh` restores it within ~20s if killed. Health check: `curl http://127.0.0.1:8788/healthz`. Logs: `~/scenix/hub.log`.
7. Push from Windows: `git -c credential.helper= -c credential.helper='!gh auth git-credential' push origin codex/release-p81` (a NativeCommandError on stderr is benign; the refspec line is the success signal).
8. Release tagging: `git tag v<appVersionName>-<appVersionCode>` then push the tag. `.github/workflows/release.yml` builds signed APKs from keystore secrets and publishes a GitHub Release. Secrets required: `SCENIX_KEYSTORE_BASE64`, `SCENIX_STORE_PASSWORD`, `SCENIX_KEY_ALIAS`, `SCENIX_KEY_PASSWORD`.

## Verification tooling

- `node scripts/check-update-path.mjs` — simulates every install shape (clean/behind/dirty/tarball/no-upstream) plus a live ephemeral-port hub. Expect rc=0. NOTE: the first answer of `/app/v1/hub/update?check=1` can legitimately take ~19s cold; the probe timeout is 45s (`scripts/check-update-path.mjs` ~line 732). Do not lower it back to 8s.
- `node scripts/check-phone-pairing.mjs` — expect rc=0.
- `scripts/webshot.mjs <url> <out.png> [--seed k=v] [--js expr] [--key Name] [--tap k,v] [--size W,H]` — headless browser screenshots/measurement for the web UI. Headless viewport clamps to >=1886x983 desktop / 518x747 phone, so measure geometry in-page via `--js`, not from image size.
- Empirical standard agreed with the user: only browser/device observations count as proof; curl-level checks are supporting evidence only.

## OPEN ISSUES (user reports these still present after installing build 91 — verify on device FIRST)

Priority order. Issue 0 gates the interpretation of all three.

0. CONFIRM THE TV ACTUALLY RUNS BUILD 91. The published build 90 (cut at `9cf8069`, 2026-12-10) provably lacks the two TV fixes below; if the TV still shows 90 or an older build, everything below is moot. Check: TV Settings/App info, or `adb shell dumpsys package com.scenix.tv | grep versionCode` (expect 91). Hub-side ground truth: `curl http://192.168.0.24:8788/app/v1/hub/update` should show `apk.versionCode=91`.

1. DALIMB SEEK/FORWARD + RESUME — position not held / seeks refused.
   - Symptom: seeking forward in the Dalimb (Turkish drama) title jumps back or refuses; resume lands at 0 or wrong place.
   - Attempted fix: `fd56710` "hold viewer position through resume, seek and recovery restarts". Mechanism: `lastIntentPositionMs` in `app/src/main/java/com/scenix/tv/PlayerActivity.kt` (~line 376) — every writer banks the committed position; every recovery reader takes `maxOf(lastIntentPositionMs, filmPosition(...))`; `start()` uses `maxOf(positionMs, lastIntentPositionMs)` (~line 2770). Resume seeds come from the hub per identity (`resumeSeeds`/`resumeWaiters`, ~lines 1318-1357); series resume is episode-scoped.
   - If 91 is installed and the symptom persists, suspect: (a) the seek path banks positions but a specific recovery route bypasses `lastIntentPositionMs`; (b) hub progress endpoint overwrites a good position with a worse one (saveProgress ordering); (c) the Dalimb source itself is a resume-ladder/transcoded rung whose media timeline offset makes film-time math wrong (see comments at PlayerActivity ~361, ~2600, ~2869, ~4566). Reproduce with logcat filtering PlayerActivity tags; instrument `filmPosition`, `timelineOffsetMs`, and the seek runnable.

2. DARK/EMBER THEME — Detail to Home loses the focus ring.
   - Symptom: after pressing back from Detail on Dark or Ember themes, Home shows no focus ring (works on other themes).
   - Attempted fix: `17519dc` "restore Home focus ring when returning from Detail". Mechanism: `FocusSeed` (sealed interface in `app/src/main/java/com/scenix/tv/BrowseActivity.kt` ~line 2742: Tile=rowId+identity, Billboard=index, Stop=label) captured on departure (~2050), restored on resume via `restoreHomeFocus` retry loop (~2202) with fallback to billboard/nav anchor. Resolution is by identity/labels, theme-independent by design.
   - If 91 is installed and it still fails on exactly those two themes, suspect a theme-specific view hierarchy difference (different row/pack ids per theme pack) breaking `applyFocusSeed`/`focusTile` matching, or `keepPlace` being false on that path so no seed is captured (~1907). Compare theme packs' row ids; add logging in `captureFocusSeed`/`applyFocusSeed`.

3. CONTENT PLAYBACK ON TV — some titles do not play at all.
   - Night of 2026-12-12 the hub log showed upstream distress: torrentio ETIMEDOUT + HTTP 429, fenixflix host down/timeouts. Recent log tail is clean, so this may have been transient — but the user still reports failures.
   - Hub-side play negotiation was proven healthy: top10 item returns HTTP 200 with a `/app/v1/buffer?t=...&need=...` URL.
   - Next step: pick one failing title, call the hub play API directly from the box, then fetch the returned stream URL with curl from the box; classify failure as provider-side (no seeds/dead hosts), hub-side (negotiation), or device-side (ExoPlayer/container). Do not assume outage without this triple check.

## Recently landed fixes (context for what already exists)

- `36e7580` gate probe timeout 8s->45s. `cca1d7f` VERSION bump to 91. `81888c9` web LiveTV: Chromium-family takes the remux seat (`navigator.userAgent` regex in `hub/web/js/player.js`), extended `MEDIA_CT` for apple/x-mpegurl playlists, `PROBE_BUDGET_MS=2500` bounding the feed sweep in `hub/providers/live-tv.js`. Browser-measured: remux 206 video/mp4, +38.9s playback advance over a 35s window, final frame pixMean 95.0 / stddev 65.8 (was 0.0/0.0).
- `dc797c8` web UI: player Back label re-enabled; `.mbox.actions/.check` capped at `min(78dvh, calc(760px*var(--s)))` with internal scroll; folded-rail inset synced via `:has(.wl-rail.collapsed)` (homescreen CLS 0.1134 -> 0.0011); `--wl-row-h` 56->50, sticky collapse control, thin rail scrollbar.
- `16a8a36` rows fall back to cached tiles when the live walk is thin (THIN=20) — fixes blank Movies/Series rows.
- Earlier in the campaign: `fd56710` (seek/resume), `17519dc` (focus), `5fe09cc` (thumbnail cache: cold 0.327s -> warm 0.001-0.005s), `886dc73` (rail overlay), `841e925` (retryable 503 + top10 purity + adult 403 messaging), `10b1e4f` (FrameXTV scraper-race fast path), `66cfdd4` (live remux whitelist + AAC adtstoasc).

## Invariants and constraints (do not break)

- Theming: native TV keeps separate full per-theme layouts; web + mobile use ONE fixed layout per platform and swap tokens only. Never reintroduce per-theme web layouts.
- Debrid: no accounts. FrameXTV-style scraping races providers over REST.
- Privacy: no personal info or screenshots committed to the repo. Never stage `PROJECT-CONTEXT.md`, `_*` files (e.g. `_uix-wave-log.md`), `.ui-shots/`, `docs/*.md`, `webux.patch`, `gradle-build*.log`.
- No third-party brand names in new source (vendored libs keep their licenses). English code comments only; user-facing replies in Hinglish (Latin script), zero CJK glyphs anywhere.
- Locked tuning constants (change deliberately, with measurement): PLAY_FLOOR_KBPS 500, warm budget 30000, strike max 4, remote TTL 15min, thumb LRU 256MB/2MB, rank +420 cache / +260 debrid, fresh-fail -800, hero cold-torrent -30, PLAY_RESCUE_SEATS=2, PLAY_RESCUE_MS=6000, ADDON_MAX_CONCURRENCY=8, PROBE_BUDGET_MS=2500.
- Autoplay caveat: deep-linked `play()` without a user gesture is blocked by Chromium; real users tap tiles, so production is unaffected. Tests that deep-link must simulate a trusted tap.
- Profiles: 1000 Raj (adults OFF, textScale 1.5), 1004 Ember, KK PIN 0808. Adult gating drops rows by maturity/lang rules (visible as "DROP BY RULE" in hub.log).

## Working agreements learned the hard way

- Quoting over SSH from PowerShell: wrap the remote command in double quotes and escape `$( )` as `\$( )`, or pipe a bash heredoc (`python3 - <<'PY'`). Inline `python -c` from PowerShell breaks on braces/parens.
- Do not trust a green gate color alone at a new tip — re-run both gates after every change; the update-path gate is the slow one (minutes).
- The user judges by what the devices do, not by reports. Ship artifacts (APK/hub) and verify on the actual surfaces before claiming done.