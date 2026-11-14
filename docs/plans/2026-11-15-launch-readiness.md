# Launch readiness — what is measured, what must pass

Written on the `launch-readiness` branch at HEAD `82e6ac0`. Every number below was taken on this
machine, not estimated, because "ready for launch" has to mean something you can re-run.

Test rig used for every measurement here:

| thing | value |
|---|---|
| hub | `node hub/index.js`, `PORT=8791`, default env (`GATEWAY` unset → `off`) |
| TV emulator | Android TV AVD `scenix-tv` (atv64 arm64, API 35, 1920x1080), serial `emulator-5554`; second one `scenix-tv2` → `emulator-5556` |
| real panel | Sony BRAVIA over adb `192.168.0.45:5555` (has `com.scenix.tv` + `com.scenix.tv.qa`, no Stremio) |
| build | `assembleDebug` after `app/build.gradle` stopped refusing to package a debug build without release signing |

## Gate list — the app is "ready" when all of these pass

| # | gate | how it is measured | today |
|---|---|---|---|
| G1 | A torrentio title plays with **no extra software installed**, in hub mode | press Play on `imdb:tt7526136`, look for picture within 30 s and `PLAY TIMING … status=200` | **FAIL** — `status=404`, see R1. Hub side is fixed pending the engine: `GATEWAY` now defaults to `auto`, which probes TORR_URL for our API and otherwise runs this hub's own engine (see R12); the fixture-engine path passes end to end (`scripts/check-gateway-seam.mjs`: 200 `mode:"gateway"`, proxy URL, correct 206 at head and 12 MB deep) |
| G2 | Same title plays in standalone mode (TV is its own backend, no hub process) | `--ez standalone true`, install torrentio, press Play | **FAIL** — addon cannot be installed, see R2; even when it can, free-space/metadata gates, see R5 |
| G3 | Playback never shows a spinner the viewer can feel | re-buffer count = 0 over 3 min of playback; seek resumes in < 2 s | **FAIL** — measured against the deterministic fixture: `scripts/check-gateway-seam.mjs` cannot get the read-ahead to hold media under an active 20 MB read, and a long viewer read is served 1 MB (`x-hub-probe:1`). See R7, R8, R11; the three assertions are left red until the cushion actually carries the picture |
| G4 | Browse UI holds 60 fps on a 2 GB TV | `scripts/tvjank.mjs` + in-app `core/PerfProbe` FrameMetrics, scripted walk of boot/Home/shelf/detail on emulator-5554 **and the BRAVIA VU1 panel** (Android 11 / SDK 30, 1080p60) | **FAIL** — on the panel: boot 53.8 % janky (p95 101 ms), **home 72.7 % janky** (p50 20 / p90 40 / p95 200 ms, no slow-CPU counters → layout+issue+anim), shelf 36.7 %, detail 2.1 %. The same home walk reads 6.9 % on the emulator, so the rig hides the defect. Cause: shelf tile construction 25-132 ms each (~7 per row appearing), single frames with `layout=952.9 ms`, and raster scaling with mounted views (Home 391 views gpu p50 15 ms vs Detail 46 views 4 ms). See R13 |
| G5 | The web client works with mouse and touch from a phone to a desktop, with every shipped theme showing the same information as the TV app | CDP render matrix (`scripts/check-web-parity.mjs`): 3 viewports × 8 packs × {home, detail, settings}, asserting poster/title/play/trailer/cast/rate exist and controls are ≥ 44 px | **FAIL** — baseline before this week's work: **8 of 73 probes passed**; play/trailer/like-dislike/rating absent on home *and* detail in all 8 curated packs, cast only on detail. With the new feature registry + plugins work, `scenix-glass @1920x1080` is green for all of it (5/9, remaining failures are 44 px sizing at 1280×800 and 390×844). Cause pinned: reveal driven only by `.card.foc/.dwell`, pointer focus short-circuited at `home.js:651`, and all coarse-pointer CSS behind `web-shell.css:10 @media (min-width:768px) and (hover:hover) and (pointer:fine)`. No horizontal overflow anywhere (`docOverflow=0`), so "not responsive" is ergonomics, not layout |
| G6 | No credential, personal name, machine path or household data in tracked files | gitleaks + a manual pass (hygiene report) | in progress |
| G7 | Every PR carries a check that would have caught its own bug | `.github/workflows/test.yml` + `scripts/test-all.mjs`, both runnable locally in under a minute (`--quick`) | **FAIL** — CI today is security scanning only |
| G8 | The product updates itself without losing the household's settings | hub self-update + APK self-update on a device, then confirm `hub/data` survives | in progress; signing for release APKs is not configured on any machine, so `assembleRelease` refuses to package at all |
| G9 | A user can add, configure and disable their own add-ons the way Stremio lets them | install by URL, per-add-on options, community list, health per add-on | partial — install-by-URL exists, configuration is raw URLs only |

## R — what is actually broken, with the evidence

**R1 — a default hub cannot stream a torrent at all.** `hub/index.js:3158`
`const canServeTorrents = gateway.MODE === 'http' || debrid.ready();` and the rejection branch at
`hub/index.js:3545-3553`. With the documented defaults (`GATEWAY` unset) every torrent seat is dropped
and the terminal answer is 404 `code:'torrents-need-gateway'` (`hub/index.js:3850`). Measured:

```
PLAY SOURCES imdb:tt7526136 movie x9 torrentio:1080p · 481 MB | …
PLAY NO GATEWAY imdb:tt7526136 only torrent copies; 1080p · 481 MB: a torrent, and this hub has no P2P gateway or debrid account to serve it
PLAY TIMING imdb:tt7526136 total=917ms status=404 sources=9 seats=6 tries=6 meta=911ms
```

The client stops dead rather than failing over, because `PlayerActivity.kt:1736` treats that code as
terminal — correct for a hub that has nothing else to offer, wrong for a TV that owns a torrent engine
(`core/TorrentEngine.kt`) and never gets told to use it. Stremio's Android app does exactly that: the
device streams the torrent itself and the player sees an ordinary HTTP range stream. Fix = declare the
capability on the request (`torrentClient:true`) and answer a new `mode:'client-torrent'`.

**R2 — a standalone TV cannot install the add-on that makes it useful.** Launching with
`--ez standalone true --es addon_url https://torrentio.strem.fun/manifest.json` logs
`source must use a public HTTP(S) address`, because `AddonClient.publicManifestUrl` →
`resolvePublicAddresses()` does synchronous DNS and returns null on *any* resolution failure, so "the
network did not answer" is reported as "that address is not allowed". It also runs DNS on the main
thread during startup (contributes to G4).

**R3 — the gateway seam assumes an external GPL binary.** `hub/core/gateway.js:11-18`: engines worth
using are GPL, so the hub links none and points at TorrServer at `TORR_URL`. That is the right licence
posture but the wrong out-of-box experience, and nothing today installs or supervises that process.

**R4 — no server-side engine means browsers cannot play torrents either** (a tab has no engine), so the
web client inherits R1 with no workaround available to it.

**R5 — standalone playback gates are tuned for a desktop disk, not a 2 GB TV.**
`LocalHub.kt:1320` `torrentRoom = freeBytes - 300 MB`, `TorrentEngine.kt:36-38` `MIN_FREE_BYTES = 400 MB`,
metadata wait `min(left, 10_000)` for an unseen magnet (`LocalHub.kt:1370`), and a resumed play after
process death hits `LocalServer.kt:489-490` `{'torrent not prepared'}` because the opened-file map is
in-process only. Standalone also answers its terminal failure as 409 with `tried[]` but **no**
`alternatives[]`, so the app's failover has nothing to switch to.

**R6 — remux/ladder paths silently depend on ffmpeg being present.** `remux.js:96-117` checks at module
load for `status()` only; the real failure arrives at spawn (`REMUX FAIL … cause=spawn ffmpeg not found`
→ 502). On this host `ffmpeg` exists at `/opt/homebrew/bin/ffmpeg` but `ffprobe` was not on PATH, which
silently degrades track-language reporting ("audio languages stay *not stated*").

### The findings from running the seam against a deterministic fixture

`scripts/fake-torrent-engine.mjs` + `scripts/check-gateway-seam.mjs` replace the swarm with a local file and
a two-title fixture add-on, so the whole P2P decision can be measured without internet, without peers and
without a GPL binary. With an engine answering `TORR_URL`, the press succeeds: `mode:"gateway"`, `url` is the
hub's own `/app/v1/proxy`, Range semantics are correct at the head (1 MB) and at 12 MB into the file (24 ms),
and re-reading a held window costs nothing. That is the good news: the machinery works. These are the things
it exposed while working.

**R7 — the rate sampler brands healthy copies slow.** The pre-roll measurement samples the read-ahead copy
while no player has attached yet, so once its small bound is satisfied the following windows contain zero
bytes and are counted as *valid*:

```
PLAY RATE MEASURED imdb:tt0000001 mbps=0.0 need=0.0 avg=4.11 over=4082ms
  windows=[{ms:1341,mbps:12.5,valid:false},{ms:1001,mbps:0,valid:true},{ms:1000,mbps:0,valid:true},{ms:735,mbps:0,valid:true}] bufferedMB=2
PLAY PICK … mode=gateway kind=torrent slow=true …
```

The same copy then served 8 MB through that proxy in 168 ms (≈400 Mbps). `readahead.js:556` marks a window
`valid: !capped`, and `:1011` stops waiting as soon as the copy is no longer active — so a copy that finished
its (tiny) bound before the sample ended contributes valid **zero** windows, and the picker records
`slow=true` for a copy that pushed 8 MB in 168 ms a minute later. Rate-bar rank-down and rejection are one of
the documented killers of otherwise playable torrents, so a sampler that reports zero for a healthy copy is a
playability bug, not a statistics nicety.

**R8 — the cushion collapses when the bitrate estimate is wrong.** For this fixture the buffer reported
`boundMB:2` against a configured `readAheadMB:96`, because the bound follows the estimated bitrate
(`needMbps:0.04`) which follows `videoSize / duration`. Add-ons that omit a duration — or a pack whose size
belongs to the whole season — therefore get a ~2 MB cushion instead of 96 MB, which is precisely the case
where a viewer feels buffering on a high-bitrate copy.

**R9 — neither mode could mount an add-on on your own network until today.** The hub's SSRF wall
(`hub/core/addons.js:387-412`) rejected loopback, `.local`, and private-address add-ons outright, with no
switch at all (`ADDON UPSTREAM FAIL … addon host is not public`). The same rule on the TV side
(`AddonClient.resolvePublicAddresses`) also swallows DNS failure as "not public" (R2). The hub now honours
`ADDON_ALLOW_PRIVATE=1` as a single documented opt-in; standalone needs its symmetric switch, and both modes
should expose it in the add-on screen instead of the environment, because "run your own add-on server next to
the hub" is the single most common thing power users do with this kind of product.

**R10 — six seconds before the viewer sees anything, four of them spent deciding.** Measured press timing on
a *healthy* engine: `total=6322ms … walk=4686ms measure=4082ms meta=1623ms gateway=604ms`. The rate sample is
the largest single component, and its verdict was `mbps=0.0` (R7). Netflix-grade means the first frame is
already arriving while the decision finishes; a synchronous 4 s measurement in front of the play answer is the
opposite shape.

**R11 — a long read from a viewer is answered with a fragment.** The harness asks for 20 MB (`bytes=0-20971520`)
of a 24 MB copy whose cushion sits 1 MB ahead of offset 0, and gets back **1,048,576 bytes** with
`x-hub-probe: 1`:

```
READAHEAD OPEN hash=0f1e2d3c4b5a file=0 boundMB=96 maxSec=90 mode=engine
READAHEAD TTFB … range=0- status=206
PROXY TTFB … range=bytes=0-1048575 note=readahead bufferedMB=2
PROXY TTFB … range=bytes=12582912-13631488 note=probe windowMB=2      ← the seek
PROXY TTFB … range=bytes=0-1048575 note=probe windowMB=2              ← the viewer's 20 MB read, served as 1 MB
FAIL the cushion survives after the reader pauses — copies=0 heldMB=0 idleMs=45000
```

`readahead.js:1345-1349` answers a read that starts *behind* the window with `sideRead(… end: copy.base - 1)`
— only the bytes between the viewer's offset and the window's front — and throws away the rest of what the
player asked for. ExoPlayer opens exactly these overlapping front-of-file reads while it probes a container,
so on a real swarm each fragment is a fresh peer round trip and the body arrives truncated. This is the same
family as R8: the cushion never carries the picture (`windowMB=2` even though `boundMB=96`), so every later
request is served off-book as a probe. `readahead.js` also reports `copies=0` minutes before its idle timeout
(`readAheadIdleMs=45000`) with no `READAHEAD DROP` line, so a copy that a title page is still holding is not
visible to the operator. Owner: stream-handoff (with R7/R8); the harness assertions above are red on purpose
and stay red until this is fixed.

**R12 — the documented engine default was the bug, and upstream moved under us.** `GATEWAY` defaulted to
`off`, so every fresh hub answered 404 `torrents-need-gateway` for a torrent seat (R1/R3/R4). The reference
engine we point at by habit, YouROK/TorrServer, is now `Silo.2` (released 2026-11-14): it answers `GET /` with
a redirect and serves `/api/torrents`, not the `/torrents` API `gateway.js` speaks — verified against a
downloaded binary (sha256 `c2af858b…`), which is why "the port is open" can never be the readiness test.
`gateway.js` now defaults to `GATEWAY=auto`: probe TORR_URL **for the API** (a `POST /torrents {action:'get'}`
that must parse), and if nothing there speaks it, spawn `hub/engines/builtin/server.js` as a supervised
loopback child (`--port 0 --cache <DATA_DIR>/engine-cache`, readiness line `BUILTIN ENGINE LISTENING http://
127.0.0.1:<port>`), restart it when it dies, and give up honestly when this machine cannot run it. Measured on
this host, where only the incompatible Silo.2 is running:

```
mode=auto kind=null reachable=false
note="no engine answering (no engine here — TORR_URL http://127.0.0.1:8090: HTTP 404;
      this hub has no built-in engine at …/hub/engines/builtin/server.js)"
```

`GATEWAY=http` keeps its old explicit meaning (probe only, never spawn), so an operator's existing setup is
untouched. What is still missing is the engine itself: `hub/engines/builtin/**` has the swarm modules but no
`server.js` yet (engine-builtin).

**R13 — the emulator hides the jank; the panel is where it lives.** A physical BRAVIA VU1 (Android 11 / SDK 30,
1920x1080@60, density 320, debug variant) versus the same walk on `scenix-tv`:

| screen | BRAVIA janky % | p50 / p90 / p95 ms | emulator home |
|---|---|---|---|
| boot | 53.8 % (missed-vsync 25, slowUI 54, drawCmd 28, 3× "Skipped 60 frames") | 17 / 48 / 101 | — |
| home | **72.7 %** (zero slow-UI/draw-cmd counters → cost is layout+issue+anim) | 20 / 40 / 200 | **6.9 %** |
| shelf | 36.7 % | 12 / 21 / 26 | — |
| detail | 2.1 % | 6 / — / 14 | — |

Attribution from in-app `ScenixPerf` spans: one shelf tile costs **25-132 ms to construct** on the panel
(`card.create top10 style=rank max 132.3ms`; poster tiles 25-62 ms), a row appearing is ~7 of those back to
back, and that becomes single frames with `layout=952.9 ms`, `layout=658.5 ms`. Idle Home draws **0 frames in
8 s**, so there is no perpetual-redraw bug; but Detail (46 views) runs gpu p50 4 ms against Home's 15 ms at
391 views — per-frame raster scales with mounted view count. Any fix must be measured on the panel, because
the rig that produced our earlier "home is fine" number is the one that cannot see the defect.


## Work packages (owners in the session that produced this branch)


| package | scope | gates it serves |
|---|---|---|
| client-side P2P handoff | `hub/index.js` play ladder, `PlayerActivity.kt`, `TorrentEngine.kt`, `LocalServer.kt`, `AddonClient.kt` | G1, G2, R1, R2, R5 |
| built-in engine plugin | new `hub/engines/builtin/**` speaking the TorrServer subset (`POST /torrents add/get`, `GET /play/{hash}/{fileId}`, `GET /`) | G1, G3, R3, R4 |
| TV jank | browse/detail/settings activities + image pipeline | G4 |
| web parity | `hub/web/**`, `theme-kit/**` — responsive/touch, theme information parity, settings UX | G5 |
| add-on control | `hub/core/addons.js`, registry, add-on screens | G9 |
| self-update | `core/HubUpdate.kt`, `core/Updates.kt`, `hub/core/update.js` | G8 |
| test spine | `scripts/test-all.mjs`, `.github/workflows/test.yml`, PR template | G7 |
| hygiene | secrets, personal data, untracked state, `.gitignore` | G6 |

## House rules this branch keeps

- The hub stays dependency-free: node built-ins only. Any torrent engine lives in its own directory so a
  GPL binary can replace it out-of-process without touching MIT code.
- Everything is still a plugin: new capability arrives as a provider/row/rule/theme pack, never as a
  special-cased screen.
- `hub/data/` (settings, add-ons, profiles) is machine state and is not tracked; an update that wipes it
  is data loss, not an upgrade.
- Every fix ships with the check that proves it, runnable headless. Device-only checks say so out loud
  instead of silently passing.
