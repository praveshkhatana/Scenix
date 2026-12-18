# Scenix — Architecture & Context (detailed, evidence-anchored)

Purpose: one written source of truth so the code does not have to be re-audited from
scratch every session. Every statement below is either PROVEN (cite the evidence) or
marked OPEN (not yet confirmed). Nothing here is an assumption dressed up as fact.

Companion files:
- docs/BIBLE.md — terse proven rules (grug version).
- docs/FINDINGS.md — append-only discovery journal.

Last updated: 2026-12-10.

---

## 1. Product overview

Scenix (internal/older name "Scenium") is a media front-end with three surfaces that
share one backend:

- Android TV app — package `com.scenix.tv`, remote/D-pad oriented.
- Web client — served by the hub, vanilla JS, mouse/touch oriented.
- Mobile — the web client adapted for phone screens (pointer/touch, device keyboard).

Everything the surfaces show or play is resolved by a central Node **hub**. The hub
talks to sources, add-ons, rankings, and a torrent engine, then hands each client a
playable URL.

Delivery is a signed APK pair (full + lite) published as a GitHub release, with an
in-app auto-updater that follows an integer versionCode contract.

---

## 2. Working locations (PROVEN)

| Thing | Value | Evidence |
|---|---|---|
| Repo | `D:\projects\Scenix-p81` | git remote `origin` = `https://github.com/praveshkhatana/Scenix.git` |
| Repo branch | `codex/release-p81` | `git rev-parse --abbrev-ref HEAD` |
| Session cwd | `D:\projects\Scenix` (NOT the repo) | runtime context |
| Hub code (repo) | `hub/` | directory tree |
| TV app (repo) | `app/`, package `com.scenix.tv` | `app/src/main/java/com/scenix/tv/` |
| Web client (repo) | `hub/web/` | `hub/web/js/`, `hub/web/js/screens/` |
| Live hub box | `192.168.0.24`, user `nagraj` | ssh |
| Live hub path | `~/scenix/hub`, branch `console-games-theme`, DIRTY | `git -C ~/scenix/hub status` |
| Hub port | `8788` (0.0.0.0) | `ss -ltnp`, healthz |
| Live hub version | `0.1.7` (repo VERSION file says `0.1.7`) | healthz `{"status":"ok","hub":"scenix-hub","version":"0.1.7","port":8788}` |
| Torrent engine box/path | same `.24`, `~/torrserver` | process + settings |
| Engine port | `8090` | `ss -ltnp` listener pid 1277745 |
| Sony TV | `192.168.0.45:5555`, adb authorized, BRAVIA_VU1, app vc82 | adb devices + dumpsys |
| Off-limits box | `192.168.0.220` ("SWARA") — do not touch | user directive |

Box capacity (PROVEN at time of writing): `.24` disk ~88% used (≈28 GB free), RAM ≈24 GB
free. Local workstation ≈1 GB free RAM. This is why local gradle is avoided (see §12).

---

## 3. Runtime topology & supervision (PROVEN)

There is **no systemd** unit for Scenix services on `.24`. Everything is supervised by
**cron**:

- `@reboot` — starts the torrent engine via `~/torrserver/start.sh`.
- `@reboot` — starts the hub: `cd ~/scenix/hub && LOG_REQUESTS=1 PORT=8788
  YT_BIN=$HOME/ytv/bin/yt-dlp YT_JS=/usr/bin/node GATEWAY=http
  TORR_URL=http://127.0.0.1:8090 RATINGS_BOARD_SCOPE=home nohup node index.js >> hub.log 2>&1 &`
- `17 4 * * 1` — weekly language backfill job.
- `*/2` — `~/scenix/hub-watchdog.sh`, guarded by `flock -n /tmp/scenix-hub-watchdog.lock`.

Watchdog coverage gap (PROVEN): the hub has a watchdog; the **torrent engine does not**.
A wedged engine is therefore not auto-recovered (this caused the outage on 2026-12-10;
see docs/FINDINGS.md). Closing this gap is an open work item (§13).

The hub's own engine-supervisor constants live in `hub/core/gateway.js`
(`MISSES_BEFORE_LOST` via `GATEWAY_BUILTIN_MISSES` default 2; `SPAWN_RETRY_AFTER_MS`
via `GATEWAY_SPAWN_RETRY_MS` default 120000).

---

## 4. Playback pipeline (PROVEN, with code anchors)

Request/response contract for the single most important endpoint:

```
POST /app/v1/play
body: { identity, profile|profileId, type, title?, season?, episode?,
        source?|provider?, container?, nativeHls?, audio?, sub?, audioMix?,
        positionMs?, codecs?, ladder?, displayMaxHeight?, fast?,
        torrentClient?, engineFreeMB?, quality?, exclude?, reprobe?, rankOnly? }
```

- Handler: `hub/index.js` line 8889.
- `identity` is required (line 8891); missing → `400 {error:'identity required'}`.
- Profile resolved from `body.profile || body.profileId` (line 8892); absent/unknown →
  `404 {error:'Choose a profile to continue', code:'profile-not-found'}` (observed live).
- `rankOnly:true` (lines 8900-8904) is the offline gate: computes seat ordering from
  supplied `sources` without measuring or networking; used by
  `scripts/check-seat-swarm-liveness.mjs`.
- Success: `{url, headers, kind, expiresAt, mode, proxiedUrl, picked, why, checked,
  probe, status, tagline, nextSource, alternatives, audioTracks, subtitleTracks,
  selectedAudio, selectedSub, container, remuxed}` (hub/README.md line 114).
- Warming: `503 {error, warming:true, retryAfterMs, magnet, alternatives}` — the client
  re-presses (hub/README.md line 183; web `hub/web/js/player.js` `PREPARE_TRIES=14`,
  emits `'preparing'`, lines 664-689).

`identity` formats observed:
- `"imdb:tt38840418"` — The Mummy (hub log; tests build `"imdb:"+titleId`).
- `"local:not-in-this-household"` — `hub/test/play-decision-ladder.mjs` line 311.

Pipeline semantics (PROVEN from code):
1. Client → hub `/app/v1/play`.
2. Hub walks ranked sources; for a torrent it selects a magnet.
3. Magnet → `gateway.resolve()` (`hub/index.js` ~5096-5124, budget clamped 1200-4000 ms).
4. `gateway.resolve()` talks to the engine (`TORR_URL=http://127.0.0.1:8090`), which
   fetches peers, caches, and streams bytes over HTTP.
5. Hub returns a playable URL (possibly proxied/buffered: `/app/v1/buffer`, `/app/v1/proxy`).
6. While unresolved, hub answers `503 warming`; client retries.

Related hub plumbing (PROVEN anchors):
- `canServeTorrents = gateway.MODE==='http' || debrid.ready()` (index.js ~4502).
- Warming logic (index.js ~5066-5094); `if(!r.url)` (~5122).
- Debrid-first path (~4606-4650, "skips the swarm entirely" ~4791-4800).
- Terminal 0-seed/no-debrid answers (~5690-5729, ~5966-5976, ~6735) carry
  `nextAction:'Turn on P2P streaming in the hub (set GATEWAY=http with a torrent engine)…'`.
- `swarmMbps` (index.js ~319). durationMs provenance chain
  (~2608, ~2689-2832, ~4816-4911 fingerprint, ~6321-6883). `makeCtx` (~917).
- Localization: `localRanking.boostFor`; `searchLibrary` (~1436); relevance (~1444).

---

## 5. Gateway & engine dialects (PROVEN, plus the live defect)

`hub/core/gateway.js` (1397 lines) implements exactly TWO engine dialects:

- **matrix** (default, ~L183): `POST /torrents {action:"add"|"get"|"list"}`; stream
  `/play/<hash>/<fileId>`.
- **modern**: `POST /api/torrents {link}`; `GET /api/torrents/<hash>`; DELETE; stream
  `/api/stream/<hash>/<fileId>`.

Seams: `engineStreamPath` (~L184-185), `engineAdd` (~L186-190), `engineStatus` (~L191-195).

Detection — `probeAt(base,to)` (~L1058-1109):
1. `GET /` must answer `<400` ("ok").
2. matrix probe: `POST /torrents {action:"get",hash:"0".repeat(40)}` expect `<400` + JSON.
3. modern probe: `GET /api/torrents` expect `<400` + JSON.
4. else (~L1108): `{ok:false, note:'answered on the port but not as a torrent engine in
   either API', dialect:'matrix'}`.

Other helpers: `engineGet` (~L231-247) / `enginePost` (~L306-327) never throw (a dead
engine is a fact, not an exception). `filesOf` (~L255-263) reads `file_stats[].size`
(live) or `data.TorrServer.Files[].length` (stored/idled). `pickFile` (~L273-286) prefers
an exact episode file else the largest video >10 MB. `episodeOfPath` (~L289-298) parses
S01E04 / 1x04 / x01x04 / "Episode 4". Keep-warm: `noteCold` escalating penalty
`min(MISS_DEAD_MS, COLD_MS*2^min(4,tries-1))`, `COLD_MS=90000` (~L442-465); refusal →
`noteCold` "engine lists this copy but refuses to stream it" (~L406-412); stream-open
timeout (~L427-432); `resident()` (~L207) ranks engine-warm copies; idle-close via
`TorrentDisconnectTimeout` 600 s documented (~L329-339).

### 5.1 The BitTorr mismatch (PROVEN 2026-12-10)

The engine on `.24:8090` is **BitTorr** (a TorrServer fork; `~/torrserver/db/settings.json`
top-level key `"BitTorr"`), whose UI brands itself "TorrServer MatriX". Probes against a
freshly restarted instance:

| Probe | Result |
|---|---|
| `GET /` | 200 |
| `GET /download/<hash>` | 200, Content-Length 0 (0 bytes) |
| `POST /torrents` | 404 |
| `GET /status` | 404 |
| `GET /added` | 404 |
| `GET /api/torrents` | 404 |
| `GET /torrents/` | 404 |

Because both matrix (`POST /torrents`) and modern (`GET /api/torrents`) return 404,
`probeAt` falls through to L1108 → hub logs "answered on the port but not as a torrent
engine in either API" → torrents stay warming.

Hint toward the real API (UNVERIFIED): the engine's UI bundle
`static/js/main.5608fc08.chunk.js` (584810 bytes) references `/api` 27×, `/play` 11×,
`/torrents` 1×, `/status` 1×. The working routes are therefore likely under `/api/*` or
`/play/*` — this MUST be confirmed before wiring a dialect (OPEN, §13).

Prior wedge history (PROVEN): the old engine (pid 1256, ~25-day uptime) had `POST
/torrents` HANG (curl 28 / code 000 / 0 bytes in 8 s) while an empty body returned an
instant 400. Killed + relaunched via direct `nohup` → new pid 1277745, `GET /` → 200.
The restart cured the HANG, not the ROUTE mismatch.

---

## 6. Client surfaces (PROVEN structure; behaviour partially OPEN)

### 6.1 Android TV app (`app/`, `com.scenix.tv`)
- Entry: `MainActivity`; playback in `PlayerActivity.kt` (~7389 lines) + `TubePlayback.kt`.
- Staden-alone/local machinery: `core/LocalHub.kt`, `core/LocalServer.kt`,
  `core/LocalServerAccess.kt`, `core/TorrentEngine.kt` (client-torrent mode, ~L502).
- Preload UX in `PlayerActivity.buildPreloader()` (~L3550-3653): "Preparing your copy"
  (~L3600), `preloadFill` 0→0.9 over 14000 ms, `preloadFallback` @12000 ms
  (`failoverToNext(preferLower=true)` "trying a lighter copy…"), error card @22000 ms.
  Failover skipped if `bufferedMs()>mark+1500`, or `warmingPending`, or source chosen.
  `preparing = str(reply,"error").contains("prepar")||warming` (~L3417).
  `STALL_AFTER_MS=12_000L` (~L7320); exposer connect/read timeouts 10000/30000 (~L672-673).
- Duration bug (OPEN→being fixed): `durationMs` initialised 0 (~L342); filled from
  `player?.duration` (~L863-867, plus `timelineOffsetMs`); from hub reply
  `reply.optLong("durationMs",0L)` (~L2380); `fullDuration(p)` (~L5540-5546) returns
  `p.duration + timelineOffsetMs` — for EVENT/progressive streams `p.duration` is
  partial/growing, so the timeline caps near ~20 min. Reported back via
  `.put("durationMs", dur)` (~L6817).
- Quality-menu bug (OPEN→being fixed): `sourceWords(src)` (~L7156-7188) extracts
  resolution only when the WHOLE label matches `^\d{3,4}p$`, so mid-name labels
  ("HDTC HIndi 1080p 2.2GB") yield blank. `qualityWord(label)` (~L7212-7217) finds
  `(\d{3,4}p)` in a label else first segment. `sourceNote` (~L7191) has NO dead-source
  filter. Menu rows: `qualityRows` (~L4795), `tubeQualityRows` (~L1675);
  `TubePlayback.qualitySwitchCopies` (~L1541).

### 6.2 Web client (`hub/web/`)
- Vanilla JS/CSS. Key files: `js/player.js` (1008 lines), `js/api.js`
  (`play:` → `POST /app/v1/play`, L173), `js/screens/{home,search,browse}.js`.
- Reported defects (OPEN→being fixed): Live TV does not play on web; back-navigation
  incomplete across screens; on-screen keyboard shown although web/mobile should use the
  device keyboard; touch/mouse UX not differentiated from TV focus navigation.

### 6.3 Standalone / offline mode (OPEN — must be tested)
- Local stack exists (`LocalHub.kt`, `LocalServer.kt`, `LocalServerAccess.kt`,
  `TorrentEngine.kt` "client-torrent"). Behaviour under no-hub conditions is UNTESTED.

---

## 7. Themes & branding (PROVEN)

- Three themes: **Game** (console), **Scene** (scene-asset), **Dark**.
- Default fallback: **Game / `theme-console.json` / "Console Scene"**.
- Theme→native + web auto-conversion is a standing requirement (no bouncing decisions
  back to the user).
- A `check-theme-features.mjs` README-drift item and a golden-cleanup item are low
  priority (tracked separately).

---

## 8. Auto-update & releases (PROVEN)

- Updater: `Updates.kt` — hub-feed → GitHub releases-feed → integer versionCode contract;
  sha256 + cert gate; HTTPS enforced.
- Release `v0.2-p81-82`: app-full 358,652,083 B (sha256 `0affd6a4…`), app-lite
  71,147,468 B (sha256 `9c4d3d85…`), `release-checksums.txt`. Signed vc82,
  `CN=Scenium Release`, SHA-256 `607520b2…b792`.
- Asset order `[0]=app-full, [1]=app-lite, [2]=checksums`; updater picks FULL (index 0).
- Never commit `release-checksums.local.txt` / `release-notes.local.md`; APKs stay outside
  the repo.

---

## 9. Settings SSOT & debrid (PROVEN)

- Store: `hub/core/settings.js`; file `data/settings.json`
  (`FILE = process.env.SETTINGS_FILE || path.join(DATA_DIR,'settings.json')`,
  `DATA_DIR = process.env.DATA_DIR || ROOT/data`). REST: `GET/PUT /app/v1/settings`.
- Env `DEBRID_*` overrides a blank install. Comment (~L192): "torrent engine is not a
  preference, it is a swap."
- Debrid OFF by default: `settings.json` debrid `{enabled:false,provider:"",token:""}`;
  env `DEBRID_ENABLED/DEBRID_PROVIDER/DEBRID_TOKEN` unset on `.24`. Implementation:
  `hub/core/debrid.js` + `hub/core/debrid/real-debrid.js`. Debrid converts
  magnet/hoster → ordinary HTTP and SKIPS the swarm (instant-for-rare-torrent lever) but
  is PAID.

---

## 10. Sources & add-ons (current vs desired)

Current (PROVEN): playback can treat built-in/permanent sources as authoritative.
`hub/core/addons.js` L1538 notes the Stremio torrent engine appends an announce list
("the swarm is still the swarm"); L2337 covers "magnet behind a torrent source, from the
very index play() uses". `hub/engines/builtin/dht.js` L9 notes `dht:<hash>` inside
peerSearch even though plain defaults disable DHT.

Desired (user directive): playback must depend on the **USER's** sources/add-ons —
"most content will come via user add-ons." Built-in indexers become a FALLBACK, not the
primary. Add-on-driven precedence + locale ranking is an active work item (§13).

---

## 11. Localization & ranking (PROVEN)

- Local/Bollywood-Hindi content should rank first (`localRanking.boostFor`).
- `home-discovery.js` sorts by `ranking.boostFor`. Weekly language backfill (cron).
- Sparse bollywood/hindi-series ROW population is a low-priority known gap.

---

## 12. Operating rules (PROVEN, learned/confirmed)

- **Build via GitHub Actions (cloud), NOT local gradle** (weak local RAM ≈1 GB).
- JDK 17 `C:\tools\jdk-17.0.21.1+2`; ANDROID_HOME `C:\tools\android-sdk`.
- Editing `.24`: surgical anchored edits + `.premerge.bak`; rollback `cp -p`. Existing
  backups: `index.js.premerge.bak`, `core/home-discovery.js.premerge.bak`,
  `js/player.js.premerge.bak`, `js/screens/settings.js.premerge.bak`,
  `assets/theme-ember.json.premerge.bak`, `index.js.bak-adultleak`.
- Do NOT touch `.220`/SWARA.
- No personal info or screenshots in the repo. Reuse the existing keystore.
- Approvals disabled — never set `sandbox_permissions`.
- Evidence-first; plain blockers; no assumed progress.
- Language: Hinglish, Latin script only; HARD RULE never emit CJK glyphs.

PowerShell/ssh traps (PROVEN):
- Single-quoted ssh args strip inner double-quotes; `|` can become a host pipe. Use
  multiple `-e` flags for grep; avoid a bare `>` as the first token.
- Inside double-quoted ssh commands, remote `$vars` are eaten by PowerShell — escape as
  `` `$VAR ``; interpolate local vars normally.
- Send JSON bodies as base64: local `[Convert]::ToBase64String(...)`, remote
  `echo <b64> | base64 -d > /tmp/x.json`, then `curl --data-binary @/tmp/x.json`.
- The `grep` tool searches literals — pass a regex, not flags.
- `node --check file.tmp` fails (ERR_UNKNOWN_FILE_EXTENSION) — use a `.js` extension.
- `pgrep -x torrserver` for an exact-name match; avoid matching the ssh wrapper's own cmdline.

---

## 13. Open questions / active defects (NOT assumptions — must be resolved)

1. BitTorr's real working API routes (add/list/status/stream) — likely `/api/*` or
   `/play/*`; wire a correct dialect into `gateway.js` once confirmed.
2. Whether `/download/<hash>` streams real bytes once the engine has the torrent loaded
   (currently 0 bytes for an idle hash).
3. Profile id `1001` validity on the live hub (title-sweep default) + the `/app/v1/play`
   result after the engine restart (retry in flight).
4. Root cause of web Live TV failure.
5. Standalone-mode behaviour (audit + test).
6. True full-length duration source for progressive/event streams (fix the ~20-min timeline).
7. Free (non-paid-debrid) fast-playback path design (pre-warm, rank streamable/high-seed,
   faster failover, ABR/start-low, aggressive readahead).
8. Netflix-style category organisation + TV search decongestion + web/mobile back-nav +
   keyboard-policy split (device keyboard on web/mobile; on-screen keyboard TV-only).

Verification log (commands that produced the PROVEN facts above) is reproduced inline at
each claim; raw outputs are journalled in docs/FINDINGS.md.