# Launch readiness — what is measured, what must pass

Written on the `launch-readiness` branch at HEAD `82e6ac0`. Every number below was taken on this
machine, not estimated, because "ready for launch" has to mean something you can re-run.

Test rig used for every measurement here:

| thing | value |
|---|---|
| hub | `node hub/index.js`, `PORT=8791`, default env (`GATEWAY` unset → `auto`: probe `TORR_URL`, else spawn this repo's own engine) |
| TV emulator | Android TV AVD `scenix-tv` (atv64 arm64, API 35, 1920x1080), serial `emulator-5554`; second one `scenix-tv2` → `emulator-5556` |
| real panel | Sony BRAVIA over adb `192.168.0.45:5555` (has `com.scenix.tv` + `com.scenix.tv.qa`, no Stremio) |
| build | `assembleDebug` after `app/build.gradle` stopped refusing to package a debug build without release signing |

## Gate list — the app is "ready" when all of these pass

| # | gate | how it is measured | today |
|---|---|---|---|
| G1 | A torrentio title plays with **no extra software installed**, in hub mode | press Play on `imdb:tt0000001` against the deterministic fixture within 30 s, and a real title on the panel | **both dialects now playable end to end; device T0 open** — `scripts/check-gateway-seam.mjs` is 33/33 green. Two engine bugs were in front of every other playback complaint: three call sites hardcoded the MatriX-era route `/play/<hash>/<file>` while a current-release TorrServer answers only `/api/stream/<hash>/<fileIdx>`, so the hub pre-buffered a copy through its own dialect-aware path and handed the player an address that engine 404s (`prebuffer complete` + black screen); and this repository's own built-in engine died on its first swarm tick on an undeclared `THIN_REANNOUNCE_MS`, with `_fdPauseUntil` left uninitialised, which made the dial loop's `Date.now() >= undefined` guard false so a swarm never dialled an address it had already learned. Both fixed in `c30f914`; the gateway now exports `enginePath` and the buffer, the play answer and `resolve()` all take the spelling from the probed dialect. Warm-ahead is measured, not asserted vaguely: pressing a title whose page the viewer had open answers in **1465 ms**, a copy nobody looked at in **7977 ms** (metadata lag 2.5 s), and seam block 5c proves the title page registered the copy by reading the *engine's own* torrent list — deleting the prewarm wiring turns that red instead of slowing every press in silence. Offline engine suite 73 → 76 with a hand-driven `Swarm` tick (dial what you learned; re-announce once, not per second). Re-measured on a live Debian swarm after the dialling fix, with the engine held open and one read window asked by hand: **metadata 2077 ms, first verified piece 1028 ms after that, the full 1 MiB window in 373 ms = 22.5 Mbps, and the peer pool grew 29 → 51 while the read was open**. The same machine ten minutes earlier measured 0 Mbps on the live gate, because that run's metadata took 66 s while its peers churned — the request path is not the weak part, peer *supply* and handshake failure are, and `dht: missing 'info_hash' key` errors come back from DHT queries in between ([builtin-engine.md](builtin-engine.md)). The live gate is now opt-in (`LIVE_SWARM=1`) rather than a CI claim, for exactly that reason. R18 seat selection is gated by `scripts/check-seat-liveness.mjs` (14/14). What is still only provable on hardware: T0→first frame on emulator-5556 / the BRAVIA (stream-handoff added the `PICTURE +Nms` marker, which is the first log line anywhere that says a moving image appeared). The two-address split that left a panel with no picture in hub mode is closed and gated: an answer pressed through the emulator’s own view of the host (`Host: 10.0.2.2`) must carry an outer URL on **that** host and an engine URL on the address this hub configured — measured `status=206 bytes=262144 in 30ms` from the host it runs on; before the fix it read `engine=http://10.0.2.2:8090…` and then `PROXY FAIL cause=upstream-refused elapsed=30000ms`, while keep-warm streamed the same copy through the real address at `ms=12`. Seam **37/37**. |
| G2 | Same title plays in standalone mode (TV is its own backend, no hub process) | `--ez standalone true`, install torrentio, press Play | **contract green, device run open** — the native path exists (`LocalHub.kt` → `TorrentHandoff.open` with a warming answer and background magnet resolution), and the seam's parity block reports **`gateway answer identical on both sides`**: standalone mints `torrent{}` and `prebuffer` like the hub does (R16 closed statically). One real defect R18 exposed on this side: `Source` (`core/Models.kt:133`) has no field for the add-on's stated peer count, so the native walk throws the number away at parse time and seats by quality/size exactly as the old hub did, at up to 12 s per cold seat — stream-handoff is adding seeders parsing plus `swarmTier` parity in `torrentSeats` with JVM unit tests. What only a device can prove remains: an actual press producing picture against a live swarm. |
| G3 | Playback never shows a spinner the viewer can feel | re-buffer count = 0 over 3 min of playback; seek resumes in < 2 s | **fixture PASS; two named felt-buffering causes closed this session, one floor decision open** — the cushion assertions stay green against the deterministic fixture: read-ahead holds **11 MB under an active reader** (bound 96 MB), a **20 MB viewer read arrives whole in ~405 ms**, and the cushion **survives 45 s of a paused reader**. Two causes that made "it buffers" a permanent property of the product are fixed and gated: the dialect mismatch above (the hub had buffered bytes the player could never fetch), and an engine that lists a copy but refuses to stream it — that state used to be invisible, with keep-warm re-opening a dead route every interval, each press waiting out the full pre-buffer, and a single touch holding a socket for 25 s. The buffer's 404/405/501 now reports to the gateway cold map (`markUnfetchable`, escalating 90 s → 180 s → capped), the sweep leaves a cold hash alone, the touch timeout is 8 s, and `/healthz` re-stamps the `gateway` block live instead of serving a ~15 s-old snapshot that said `coldHashes: 0` about a refusal that had landed 300 ms earlier. Engine counters still settle the empty-window argument: pre-roll `mbps=0.0 slow=true` was the *reader* stopping early while tens of MB were being pulled underneath, so `readahead.js:1148 PREBUFFER_MIN_BYTES = 8 MB` plus a `done()` that ends on `!copy.isActive()` remains task-1's open decision — cold-head throughput measured 0.6-0.8 Mbps, so that floor is roughly 80-100 s of SD video arriving over ~90 s, and it decides whether the first press answers 200 or `warming`. Zero re-buffers across three minutes still needs a device run. A repeat press no longer re-times a copy it has already timed: two presses of the same film 115 s apart paid **walk=8420ms** then **walk=8417ms** against a real TorrServer while the very next player read came back `bytes=1048576 over=1ms`. The seat walk now consults a two-minute rate memory (**PLAY_RATE_MEMORY_MS**) written from the measured-rate branch — it refuses nothing, promotes nothing, always re-times a copy the viewer chose by name, and states the age in `tried[]`; seam block 5e measures the effect (**press1=11314ms → press2=5550ms**, "timed 0.3 Mbps 4s ago against the ~13.4 Mbps this file needs"). The fixture meant to model slow links could not: `(chunk*8)/(MBPS*1e6)` is seconds handed to setTimeout as milliseconds (≈1000× too fast) and its write loop drained whole files because a loopback socket never signals backpressure — so every rate tuned in this repository had been measured against an invisible fast link. A press also stops re-probing copy after copy: **PLAY_MEASURE_BUDGET_MS** (4 s) lets one judged copy be enough, and the rest keep their seat in Quality named in `tried[]` — measured live on this box against the household TorrServer, **walk=8441ms → walk=4097ms** (`measure=8406 → 4082ms`) on the same title, same swarm, with the remaining press time now going to meta (1.5 s) and the pre-roll (3.5 s). |
| G4 | Browse UI holds 60 fps on a 2 GB TV | `scripts/tvjank.mjs` + in-app `core/PerfProbe` FrameMetrics, scripted walk of boot/Home/shelf/detail on emulator-5554 **and the BRAVIA VU1 panel** (Android 11 / SDK 30, 1080p60) | **CPU ledger fixed; the remaining floor is a theme contract (task-7)** — tv-perf on the panel, medians of ≥2 with an ablation matrix: tile construction inside boot 410→178 ms over 7 tiles, worst single row appearance 430→121-203 ms, mid-scroll tile builds 158→64 ms (−60 %), cpu p95 275→150 ms, mounted views 391→265, home jank 90→84.8 %. Shared rail pool beat per-rail pools (69.2 vs 74.1 %) so it stays default. What view work cannot reach: two full-screen layers cost 6-7 ms of GPU time in *every* frame — ablating Stage gives gpu p50 16→9 ms and jank 89.6→70.2 %, ablating the gradient veil gives 10 ms / 82.6 %, while cutting mounted views moves `Slow UI thread` 46→24 and leaves raster alone. The gate therefore stays FAIL until `design-system/contracts` prices full-screen layers per pack and a `tools/perf-budget.mjs` runs the ablation (task-7). Boot's worst frames are `anim≈300 ms` hero crossfade and `delay≈300 ms` — a visible-behaviour call, not a cache one. |
| G5 | The web client works with mouse and touch from a phone to a desktop, with every shipped theme showing the same information as the TV app | CDP render matrix (`scripts/check-web-parity.mjs`): 3 viewports × 8 packs × {home, detail, settings}, asserting poster/title/play/trailer/cast/rate exist and controls are ≥ 44 px | **PASS (matrix green)** — web-parity reports **76/76 probes** across 8 packs × {1920×1080, 1280×800, 390×844 touch-emulated} × {home, detail, settings} plus four interaction probes (finger tap on a tile opens detail; finger tap on the hero Trailer starts video; mouse hover reveals six actions; mouse click navigates a section), and `scripts/check-web-dpad-walk.mjs` **15/15 on all eight packs**. Parity is enforced by a named contract rather than decoration: `hub/web/js/features.js` (15 features, default ON), mirrored into `theme-kit/schema/theme.schema.json`, checked by `scripts/check-theme-features.mjs`; with all 15 forced off the matrix fails exactly where it should. Perf ruling honoured: the facts cost +169 nodes page-wide (≈+3.7 per tile) and the trailer/rate/cast strip attaches lazily at +16 nodes for one tile. Two defects only a phone could show were found and fixed in CSS: hiding the wordmark below 620 px shifted every grid track so section labels ran under the profile cluster, and `.feature-copy { pointer-events:none }` made glass/kids hero buttons pressable by nothing but the focus engine. The font licence blocker is cleared: the three `ScenixSans-*.woff2` are Inter OFL-1.1 subsets (APK ~114 KB smaller), family name and `@font-face` blocks byte-identical. |
| G6 | No credential, personal name, machine path or household data in tracked files | gitleaks + a manual pass (hygiene report) | partial — the inventory stands at [2026-11-15-hygiene-inventory.md](2026-11-15-hygiene-inventory.md). Done since: the OFL font swap landed (`3d3539d`), and README's licence paragraph now states the truth about both — Inter under OFL-1.1 beside the files, and that this repository *ships* its own MIT engine over HTTP while TorrServer stays GPL-3.0, neither shipped nor linked. Remaining: the native default add-on at `LocalHub.kt:109`, `THIRD-PARTY-LICENSES.md` (Inter OFL-1.1, libtorrent4j MIT + libtorrent BSD-3, GeckoView MPL-2.0, AndroidX/Media3 Apache-2.0, optional ffmpeg LGPL/GPL, `liquidglass` licence still unverified, `hub/characters.json` data attribution), ~100.9 MB of tracked screenshots/design refs, and the history-free repack itself |
| G7 | Every PR carries a check that would have caught its own bug | `.github/workflows/test.yml` + `scripts/test-all.mjs`, both runnable locally in under a minute (`--quick`) | partial — CI now runs `check-js-syntax` over every tracked JS file plus `test-all.mjs --full`, and Android runs `test lintDebug`; gates that need a device or a browser are excluded and say so. Missing: `assembleDebug` is not in CI (it broke twice today and no job would have seen it), and the known-red gates are quarantined by label rather than fixed |
| G8 | The product updates itself without losing the household's settings | hub self-update + APK self-update on a device, then confirm `hub/data` survives | **much closer** — both paths carry device evidence and a repeatable check (`scripts/check-update-path.mjs`, ~9 s, no device); see R15 for what changed and what is left: stale copy in `SettingsActivity.kt:739-744`, release signing unconfigured on every machine, and a 368 MB APK that makes a TV update a minutes-long download |
| G9 | A user can add, configure and disable their own add-ons the way Stremio lets them | install by URL, per-add-on options, community list, health per add-on | **hub half committed (`9400dad`); routes and screens open as task-5 / task-6** — `configureInfo` / `setConfig` / `discoverAddons` / `shelfReport` exist in `hub/core/addons.js` and are gated by `scripts/check-addon-config.mjs` (13 assertions, ~2 s, no network): options live in the manifest path exactly where a Stremio configure page puts them, a change is **probed before it is written** and refused with 422 otherwise instead of mounting a mute add-on, credentials are masked in the option list *and* in the configure-page URL unless explicitly revealed, community rows arrive marked `reviewed:false` and deduped against what this hub already has, and per-source health answers `answering / refusing / unreachable` with how old what we serve from it is. Still needed: the `/app/v1/addons/*` routes plus standalone parity (task-5, stream-handoff), web Settings rendering (task-6, web-parity), the native add-on screen (task-2), and `bingeGroup` inheritance on the play path. |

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


### R14 — the pre-roll gate measures the hub's own bookkeeping, not the network (owner: stream-handoff — fixed)

A copy that was demonstrably moving bytes was declared dead. With the supervisor having just started this
hub's own engine, `scripts/check-gateway-seam.mjs` scenario 5 shows the engine answering through the proxy
(`PROXY TTFB … bytes=262144 note=keepwarm`; a direct open-ended curl of the same process pulls all 24 MB in
0.45 s) while the press says:

```
PLAY RATE WARMING imdb:tt0000001 over=1124ms seeders=? need=0.0
PLAY PREBUFFER    MB=0 sec=0 ms=1 complete=false targetMB=0
PLAY COPY SILENT  presses=2 ms=1  the hub has had this copy open and never received a byte of it
→ 404 "this copy has not handed the hub a single byte, 8 presses in a row"
```

Mechanism, in `core/readahead.js:preBuffer`: `target = min(c.preMB, needBps(copy.needMbps) ? preSec*bps : Infinity,
copy.bound(c))`. An unmeasured copy carries a `needMbps` derived from `videoSize/duration` with duration
missing (R8), about 0.04 Mbps, so the target is ~75 KB — printed as `targetMB=0`. Then `done()` includes
`!copy.isActive()`, which is true a millisecond after `ensureReader` because the upstream read has not
attached yet, so `waitFor` returns in **1 ms** with `held()=0` and `complete=false`. `index.js` answers 503
warming, counts strikes (`PLAY_NOBYTE_TRIES`), and after a handful of presses returns a terminal 404 for a
copy that plays fine. This is why G1 fails even when an engine exists: a cold hub plus a cold engine produces
eight presses in five seconds and a black screen. Two requirements: judge an unmeasured copy against an
absolute byte floor rather than a bitrate-derived target, and make `isActive()` mean "this box has an open
read on the host" instead of "a reader was attached at this instant". Strikes must not accumulate when the
target itself was degenerate.

### R15 — "The Hub is already current" was a guess, and it was usually wrong (fixed by app-update)

`hub/core/update.js` reported `behind: 0` for every case it could not measure — no upstream, detached HEAD,
dirty tree, non-git install, failed fetch — and `HubUpdate.kt` tested `behind <= 0`, so a hub on a branch with
no upstream announced itself up to date. Measured before/after on this checkout:

```
before: {"git":true,"branch":"launch-readiness","commit":"82e6ac0","dirty":true,"behind":0,"canUpdate":false}
after:  {"state":"no-upstream","behind":0,"ahead":0,"dirty":true,"canUpdate":false,
         "blocked":"this branch has no upstream branch to pull from, so \"up to date\" would be a guess"}
```

Now the answer is a state machine (`current|behind|diverged|dirty|detached|no-upstream|fetch-failed|nogit`)
and the client decides through one predicate instead of a bare count. Version identity moved out of git hashes
into a tracked `VERSION` (`channel/hubVersion/appVersionName/appVersionCode`) that `app/build.gradle` reads, so
a tarball install can still say what it is. Personal slug removed from `Updates.kt`: update source precedence
is hub-published APK → releases feed at the hub's reported remote (only when its host is blank or `*.github.com`)
→ build-time property → nothing, and *nothing* is stated on screen rather than guessed. Device evidence: an
offer dialog for a hub-published build, `canRequestPackageInstalls()` opening the permission screen **instead
of** downloading 350 MB, then the system installer. Guard added by testing: if `DATA_DIR` is inside git
tracking, self-update refuses, because a pull would overwrite settings.

Still open after this package: `SettingsActivity.kt:739-740` equates `state.behind == 0` with "The Hub is
already current" (false reassurance; belongs to the Settings rework), `:744` promises a restart unconditionally
while the hub now reports `restarts`, `assembleRelease` refuses without signing properties, and an APK of
**368 MB** means an accepted update on a TV is a minutes-long download — worth a delta or channel policy before
launch. `launch-readiness` has no upstream branch, so hub self-update correctly does nothing until it gets one.


### R16 — standalone answers carry less truth than hub answers, so screens go blank in one mode (owner: stream-handoff — closed statically; on-device playback unmeasured)

Found by a structural assertion in `scripts/check-gateway-seam.mjs` that compares what each backend mints for
the same play shape: `gateway.torrent: hub only | gateway.prebuffer: hub only`. The hub answers a gateway copy
with `torrent:{hash,fileId,fileName,fileSize,seeders}` (`index.js:3730`) and `prebuffer:{bytes,sec,neededSec,
neededMbps,complete,ms}` (`:4187`); `LocalHub.kt:1491-1497` answers `url:/app/v1/torrent/<hash>/<fileId>`,
`mode:"gateway"`, `proxied`, `sizeBytes`, `sourceName`, `why` — no seeders, no filename, no buffer state. On a
standalone TV the detail screen therefore has nothing to print and the "seconds of film already in RAM"
indicator has nothing to read, while the same title on a hub shows both; the route also differs
(`/app/v1/proxy?u=…&need=…` versus `/app/v1/torrent/<hash>/<fileId>`), so any client that wants to show either
has to branch on mode. This is a different cause from the theme gaps in R9/R10 but it lands in the same place
on the screen, which is why it was invisible in theme audits. Rule to enforce: **the client reads the answer,
never the mode** — same fields, whatever produced them, and where a mode genuinely cannot carry something the
answer says so (the gate keeps an explicit declared-difference map for `ladder`/`remux`/`client-torrent`
hub-only and `debrid` standalone-only, and fails on any undeclared new mode).


### R17 — the hub only spoke one engine API dialect, so today's TorrServer was a dead port (owner: lead — fixed)

A buyer who follows the README and installs the current TorrServer release gets *nothing* playable, and the hub says the reason is that no engine exists. Measured against the reference binary at `:8090`: it answers `POST /torrents {action:'get'}` with **404** and `GET /api/torrents` with the torrent list; `GET /play/<hash>/0` is **404** while `GET /api/stream/<hash>/0` reaches the handler that starts resolving (500 for an unknown hash); its add call is `POST /api/torrents {"link": …}` and a body without `link` is refused with `unsupported link format`. The MatriX-era routes this file was written against are simply gone, and `/version` does not exist to ask. So `probeAt` — which deliberately asks for a file list rather than trusting an open port — correctly reported "answered but not as a torrent engine", and every torrent copy on the shelf was answered 404 `torrents-need-gateway` beside a healthy engine.

`hub/core/gateway.js` now carries both dialects: `probeAt` returns `{ok, note, dialect}` after trying the action-style API and then `GET /api/torrents`; `engineAdd` / `engineStatus` / `engineStreamPath` pick routes from the adopted dialect; `adoptEngine` takes the dialect and drops `prepared`/`warm` across a switch because a copy prepared under one route table cannot be read through the other; `/healthz.gateway.api` prints `matrix` or `modern` so an operator is not left guessing why bytes do or do not flow. Nothing else changed, because the current release kept the **file-list field names** (`file_stats[].id/path/length`) and the status fields the ranking reads (`total_peers`, `torrent_size`, `stat_string`) — verified live rather than assumed, which is why this is a route adapter and not a rewrite.

Proof: with the reference binary running, a hub started with `GATEWAY=http TORR_URL=http://127.0.0.1:8090` now reports `engineKind:"external", api:"modern", reachable:true` (before this change: `reachable:false`). The seam check drives it without a GPL binary: `scripts/fake-torrent-engine.mjs --dialect modern` serves the REST shape and 404s the old routes on purpose, and three new assertions cover matrix detection, modern detection, and refusal of an HTTP service that is not an engine at all.


### R18 — the shelf was alive; the walk chose dead copies and stopped early (owner: stream-handoff, with one half for engine-builtin)

With the dialect fix in, a real hub against a real engine still produced no picture for `imdb:tt7526136` ("Heart of the Beast 2026"). My first reading of the log blamed a stale shelf — the unfiltered `https://torrentio.strem.fun/stream/movie/imdb:tt7526136.json` answers `{"streams":[]}` today, so it looked like nine candidates from cache — and that guess was wrong, so it is recorded as corrected rather than quietly edited out. The measured facts:

- torrentio's **configured** path (with `sizefilter=200MB-1.5GB,1.5GB-8GB`) answered **218 copies** for that title, cached 0.9 min old. The shelf was live and plentiful.
- Seeder counts parse correctly from those titles (`👤 938`, `526`, `405`, `3340`), so the `-1/-1` inside `PLAY QUEUE` labels is not an unknown-seeder problem. Six seats were chosen on quality/size, and the ones tried had **no peers**.
- The walk then stopped: `PLAY COLD ENGINE … 2 copies not read yet stopping the walk with 4 copies untried`, while a **3,340-seeder** release of the same film sat in the same answer.
- Handing that magnet to the engine by hand proves the pipe: metadata arrived in **~4 s** (`peers=450 files=1 size=1.65 GB`). Nothing about resolution or dialect was broken.
- What is slow is the *first byte of a cold copy*: reading `bytes=0-1048575` through the engine took **11.2 s — 0.7 Mbps**. That is the number deciding whether a viewer feels buffering in the first ten seconds, and it is an engine-side piece-selection/pre-roll question, not a hub-proxy one.

Levers, in order of value: seat candidates by known-live seeder count before quality and size; do not end the walk while untried copies remain (`index.js:3734` demotes only `seeders === 0`); ask the engine what it already holds via `gateway.resident()` (one shape across both dialects — hash/name/size/files/status; the list view can show `peers=0` for entries whose per-hash status shows live peers, so confirm with `gateway.peers(hash)`) because an engine-resident copy needs no metadata round trip; and have engine-builtin target that cold-start rate, since Stremio's engine caps softly at ~2.62 MB/s with per-request piece priority. What I changed in my own file stands on its own merits even though it was not this cause: stream answers now age out on their own clock (`ADDON_STREAM_TTL_MS`, default 45 min — a copy list describes a swarm that dies, unlike a catalog entry), and `addons.shelfReport()` says per source whether it is answering, refusing, or unreachable and how old what we are serving from it is, which is how "the only torrent source you installed went quiet" becomes visible instead of guessed.

### R19 — the first `available()` answers before the first probe finishes (owner: lead)

`status()` on a cold module says `"note": "no engine answering (not checked)"` and `available()` resolves `false`, then ~1.5 s later the same process reports `reachable:true, api:"modern"`. Adoption is asynchronous, and the walk's first press can therefore be told there is no gateway when a probe was in flight. The hub survives this because every press re-checks, and the seam proves a press 1.2 s after boot gets an honest `503 warming` — but any new caller that treats `available() === false` as final will misreport the machine to the viewer. Awaiting the in-flight probe inside `available()` is the fix; it is deliberately not bundled with the dialect work so the regression test stays legible.


### R20 — Stremio-grade add-on control: the hub half exists, the screens and routes do not (owner: lead for `addons.js`, stream-handoff for routes, web-parity + task-2 for UI)

The user's complaint was that custom add-ons are only paste-a-URL, while Stremio lets a person install from a community list, configure options per source, and see what a source is doing. Hub-side, that surface is now in `hub/core/addons.js` and tested rather than described:

- `configureInfo(id)` reports whether a source declares itself configurable (`behaviorHints.configurable`), the author's own `/configure` landing page, the option segments currently baked into its address, its `idPrefixes`, and the resources it actually answers for;
- `setConfig(id, options)` rewrites those segments the way a configure page hands them back, **probes the result first**, and refuses (`422`) without touching the installed source when the new path does not answer as a manifest — a typo used to leave a mounted, mute source whose shelves simply went empty. It returns a capability diff so the UI can show whether the option did anything;
- credentials never leak on the way out: an option segment holding a debrid token is masked in `options` **and** in the configure page URL unless the caller asks to `reveal`. (Both halves needed fixing; masking the list while returning the raw page link leaked the token into a Settings screenshot.)
- `discoverAddons()` reads the protocol's `addon_catalog` extension off the sources already installed and marks every row `reviewed:false`, because `hub/registry/reviewed-addons.json` answers to this repository and a discovered row answers to whoever runs its host. An address the hub already has is filtered out. Explicit install of a discovered row goes through the existing reviewed/manual paths, which now probe with `force` — the automatic circuit breaker exists to stop background traffic hammering a dead host, not to refuse a change the owner just asked for.
- `shelfReport()` gives per-source state (`answering` / `refusing` / `unreachable`), how long it has been quiet, and the age of what we are serving from it.

Covered by `scripts/check-addon-config.mjs` (13 assertions, ~2 s, no network) against the fixture add-on in `scripts/fake-torrent-engine.mjs`, which now answers manifests at `/<options>/manifest.json`, changes its copy list when the options say so, and 404s one option path so the refusal is provable.

Two lessons worth keeping, both measured while building it: an option segment carrying a secret must be masked everywhere it can appear, not only where it is labelled; and the fixture caught a class of real-world failure by accident — declaring catalogs the fixture answered only in one spelling put the add-on host into its failure cooldown, after which the play path saw **zero sources** and answered "no playable source" for a title whose copies were perfectly reachable. A hub that goes silent about a source for a minute can therefore look exactly like a dead torrent, which is what `shelfReport()` is for.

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

## Evidence ledger (as of 2026-11-15, late)

Written because the same three numbers have been repeated in three forms tonight, and the difference between
*fixed* and *proven* is the only thing that matters for a launch decision. Device: Sony BRAVIA VU1, Android 11,
2 GB, hub mode against an external TorrServer on the LAN. Headless gates run through `scripts/test-all.mjs`.

| claim | status | evidence |
|---|---|---|
| cold torrent press reaches picture in seconds, not a minute | **proven on device** | `PICTURE +6106ms` (was `+57687ms` earlier the same evening), soak log `/tmp/hub-ext2.log` |
| …attributable to the seat-skip | **not proven** | that build carried the pre-fix readiness floor, which compared `bufferedMB` against `cfg().preMB` in bytes and demanded 33,554,432 MB; `PLAY SEAT` fired **0 times** in the run. Attribution tonight is `7811c6f` (evidence-based warm extension) plus failover/watchdog |
| no re-buffer events during a 3-minute soak | **proven on device, with a caveat** | 0 events, `never started` fired 0 times -- but one mid-soak press took `+114312ms` to first frame, and that was a fresh walk seating a 6.65 Mbps copy on a link measured at 0.13 Mbps ("nothing fits" currently picks the *largest* claim). Two rules pending: bind `need` when nothing fits, and hold a live cushion instead of re-walking in that same case |
| built-in engine can carry a real stream | **proven offline + one live sample** | 0.0 → **12.1 Mbps sustained** after the BEP 3 id fix (`b495d09`); offline suite 222/222 on loopback sockets. Live gate honestly **not green**: 9/14, 8/14, 9/14 across runs, swing explained by DHT bootstrap (`found_dht 110 → 0`, 150.3 MiB → 4.8 MiB verified at t=80 s), not by bytes |
| PEX helps | **measured, switched off** | `found_pex = 0` in six fresh-cache arms; honouring BEP 11's `dropped` list hurt (pool 54→2, 0 MiB). The short axis is reachability of known addresses (0/8 outbound connects) → μTP above PEX |
| a clipped copy can no longer look like a clean play | **proven** | `PROXY CUT … cause=short-body promised=…` + destroyed response (`0ed8a6f`), and qa-runner's armed-once variant proves the *recovery*, not just the report (`066b478`) |
| one refused range is not the end of the file | **proven** | premature `eof` from any 416 poisoned small copies whose extra range plans ran past EOF (`HOLEDBG … eof=true, held=0` at byte 196,608 of 300,000); fixed and gated in `b96682e` |
| a stale throughput memo cannot exile a prepared copy | **fixed, not yet proven by a gate** | engine-epoch stamping + `PLAY RATE MEMO DROPPED` (`f4792ed`); seam block 5e confirms reuse still happens where it should, nothing yet forces memo-then-reprepare |
| Settings is fast on the launch panel | **not proven either way yet — the metric was wrong** | Two numbers were quoted for one screen: cpu p95 **600 ms** (tv-perf, more steps) vs **150 ms** (app-update, `--steps 4`, 84.9% janky, GPU 11/21 ms — CPU-bound, raster innocent, reproducing tv-perf's split). Over ~16–53 sampled frames a janky *percentage* is arithmetic noise and p95 moved 600→900 ms run to run for the same build, so `34fa3ff` now records ActivityTaskManager's own per-screen cost instead: **ProfilesActivity 604 ms → BrowseActivity 724 ms → SettingsActivity 396 ms**. That is the defensible entry-cost number and the only kind worth gating. The first pass could not locate the cause -- FrameMetrics showed `total=623ms [layout=184 delay=344 draw=61]`, and `delay` (UNKNOWN_DELAY) only says the main thread was owned by something *before* that traversal, which is why "the data path in `load()`" and "the QR encode" both looked plausible. The harness commit's own first guess, the 24-item `settingPlaces()` map-plus-sort loop, allocates and inflates nothing. **Attributed on a third pass** (`--steps 4`, one build): `Displayed …SettingsActivity: +429ms`; probe spans `topBar 14.5ms`, `phoneRail 18.9ms`, `categoryStrip 33.2ms`, **`rows cat=0 270.1ms`**, and the worst frame `948.1ms [layout 211.6 draw 83.1 delay 612.7]` immediately followed `Choreographer: Skipped 36 frames!`. Thirty-six skipped frames at 60 Hz is ~600 ms, which *is* the delay bucket: it is queue backlog behind the eager first panel's row plates, not GC (the nearest app-process collection was 26 s later at 166 µs paused) and not the QR encode. So the candidate app-update doubted is the one with a number beside it, and the fix is progressive painting of panel zero -- while keeping "the ring lands on Find a setting with zero presses" verified. task-8 |
| the seat walk can honour a preferred audio language | **proven for one language, open for an ordered list** | `38ce28e` added `langSeat`: a copy whose *measured* tracks cannot carry the asked-for language loses its seat before the walk starts. The record arrived an hour later as `scripts/check-seat-language-ranking.mjs` (5/5, deterministic across two runs): with `languages:['hi']`, a 720p copy measured with Hindi takes first seat from an English-only 1080p (`queue=[1080p,720p,480p]`, `langs=hin carry=1/2`). It stays **open** for the owner's actual setting: `languages:['hi','en']` prints `carry=2/2` and seats the smaller English-only file first, because `wantLang.some(...)` reads the preference as a **set**, not an order — English-in-the-list excuses an English-only copy. The owner said "1. Hindi -> 2. English -> default content language", which is an order. task-14, recorded as an `OPEN` line in the gate so the suite stays green while the gap stays visible. |
| …and how a hub test must state a profile | **harness trap, documented at the gate** | Two of them, both of which spent 30 minutes of debugging looking like a ranking bug: `profile` in a play body is an **id** resolved by `store.profile(id)`, and an unknown id falls back to `list[0]` (`core/store.js:312`) -- so an inline profile object in the body ranks for the household's first real profile (here Adult 1, Hindi/English), and every phase reported identical `langs=`; and `DATA_DIR` moves the caches (media/settings/gateway) but **not** the store, because `hub/index.js:81` passes a custom `dataDir` only under `OFFLINE_PREVIEW`. A gate that seeds `DATA_DIR/profiles.json` is seeding a file nothing reads. Use `PROFILES_SEED_FILE`. Worth a separate look at whether play should answer 404 for an unknown profile id the way `POST /app/v1/prefs` already does (`hub/index.js:7135`). |
| suite health | **43/49 full, 45/49 quick** | reds are four device gates (`phone-pairing`, `profile-editor-focus`, `sources-entrypoint`) plus `play-decision-ladder`, which now stalls in its own named phase `cold-open measurement` on a box at load 17 while an APK install ran over wifi; the open-ended-`Range` contract qa-runner pinned in that file (media3 sends `bytes=N-`) passes since `b96682e`. `check-gateway-seam.mjs` read **43/44 inside --full and 44/44 alone**, which is the timing-sensitivity the ISOLATED tier exists for, not a regression. `check-seat-language-ranking.mjs` joins the ISOLATED tier at registration: alone it answers in ~20 s, beside four other hubs it spent its whole 60 s quick ceiling re-pressing a `warming` shelf. `tvparity.mjs` and `tvtrace.mjs` were also missing from `DEVICE_GATES`, so `--list` did not say they existed. |
| a title on the TV is refused by the language rule for a language it never claimed | **fixed, committed, deployed, verified** | `e6b310e`. Three independent defects, each proven by executing the real code: `addons.js`'s `langCodes` accepted the literal `'n/a'` as a language (it is three characters, and the check was `length === 3` rather than three *letters*), which inflated a one-word claim into two and defeated the rule's own one-word escape hatch; `rules/language_allowlist.js` read `s.language`/`s.languages` while a source carries `_langs`, so the "ask the files" escape hatch could never fire; and `core/langdb.js` learned and re-served `'n/a'` — the live hub's `languages.json` held **151 poisoned entries**, made permanent by the first-answer-wins rule. The repair demoted exactly 151 titles to unknown (`/healthz` languages `{asked:5643, classified:5606, answeredNothing:37}` → `{asked:5643, classified:5455, answeredNothing:188}`) and `GET /app/v1/meta/imdb%3Att37180686?profile=1000` went **403 → 200** with 33 sources. `scripts/check-language-allowlist-claims.js` (16 checks) **fails 7/16 against the pre-fix code**, so the claim is a gate, not a recollection. Deployed to the main hub at `192.168.0.24:8788` (backups in `/tmp/*.bak`, patch `/tmp/langfix.patch`, restarted with the exact `@reboot` crontab env). The rule's behaviour is otherwise **unchanged**: executed side by side on `.24`, a genuine foreign claim with no copy evidence is kept, a placeholder plus one claim is now kept (the bug), and two foreign claims are still dropped. |
| "nothing plays on the TV" | **three separate causes, all now measured — not one bug** | (1) **The language 403** — fixed above. (2) **The panel was on the kids profile.** The TV's `profile_unlocked` is **1003 (Pinki, age 11)**, and `rules/kids_allowlist.js:103` removes **every torrent** from a kids profile by design; every one of Pinki's 37 `imdb:` identities then had only watchhub **service links**, which `play()` correctly refuses as `a service page, not a stream` — so the app's honest "This copy could not be played" card was the *right* answer to a profile that had nothing playable. (3) **Upstream addons were throttled.** The live hub's `hub.log` held **18,238 `ADDON UPSTREAM FAIL`** lines (streaming-catalogs 11,228, desiflix 2,151, tmdb-addon 1,597, all-iptv 897, torrentio 755, torrent-catalogs 719, cinemeta 396) and Torrentio answered **HTTP 429** to the shared IP. The hub's own 429 backoff (`addons.js:1018-1041`, 3 min then 10 min) was already correct; the failure rate is now **1-13 per 10 min** and Torrentio answers **200** for every title tried, including the hub's exact configured path. The cumulative count was a 12-hour total, not a storm. |

Two process notes for whoever picks this branch up. Uncommitted work is *volatile* here: pegi's
`games-foundation` stash applied at 18:26 plus the resets that followed destroyed in-flight edits twice (mine and
stream-handoff's), and the only reason either survived is that both authors kept a copy outside the tree. Nothing
is pushed, and the branch has no upstream, so "up to date" is not yet a statement the hub can make honestly.

Device numbers on this branch carry two traps, both now fixed in the harness rather than in prose. A
`debug.scenix.*` property armed by an earlier session silently changes what the next measurement sees, and two
figures reported today were taken under an ablation left switched on -- `756215d` makes `scripts/tvjank.mjs` clear
the properties it arms when it exits (`--keep-props` opts out). And a janky percentage, or a p95 with no frame
count beside it, is not comparable between runs of the same build: state the `--steps` count every time, and prefer
ActivityTaskManager's own `Displayed +NNNms`, which `34fa3ff` now records per phase. Any device figure quoted here
without those two qualifiers should be re-taken before it carries a launch decision.

## Owner product decisions recorded 21:05 (these are requirements, not preferences)

Audio. The language order is **user data**: this household reads `Hindi -> English -> default
content language`, and no rung may be hardcoded. Preference has to be applied **before the first
frame** (`TrackSelectionParameters`/`setPreferredAudioLanguage`), because applying it as a manual
override afterwards is what makes "select Hindi" look like "the app changed my source". A track
change inside the playing copy must not re-resolve the stream; a source change happens only when that
copy cannot satisfy the request and must be announced. task-9 (hub half, stream-handoff) + task-13
(player half, audio-pref).

Quality. `auto` may move resolution up or down on measured speed by itself. An **explicitly chosen
tier is honoured absolutely and buffers there until the viewer switches -- never a silent downgrade**.
Within one tier, copies order by smaller file size first, then higher peers, and may swap mid-playback
on those two signals. Low grades (CAM/TS/SCREENER/DVD/DVDSCR/WEB/BluRay) stay visible, ranked last,
each labelled; nothing hidden. Every seated copy shows peers / resolution / grade / languages, with
unknown peers printed as unknown, never 0. Initialization gets real time: throughput ramps slowly, so a
slow first window is not a verdict -- which is also why the built-in engine's cold-start behaviour is
still the gating unknown for shipping without extra software. task-10 (playback-map).

Discovery. Rows must behave like the major apps rather than like Stremio's add-on dump: category pages
that reach **all** titles in the category, sub-rows inside a category, home rails derived from data we
hold, per-household control to reorder or mute a rail type, and every rail declaring where its content
came from. Still plugin-declared -- no hand-written rail list in `hub/index.js`. task-11.

## Device and build policy for this session

The BRAVIA (`192.168.0.45:5555`) is the owner's tonight -- **emulator only** for all agents
(`emulator-5554`/`-5556`). Emulator absolute frame costs are an order of magnitude below the panel's
(Settings entry ~33 ms of construction vs 270 ms), so emulator runs are mechanism checks, and panel
numbers stay labelled as panel numbers. Shared-output trap, learned expensively: an incremental
`assembleDebug` can succeed in ~0.5 s handing back the *previous* APK, and another agent's build
overwrites `app/build/outputs/apk/debug/app-debug.apk` between your build and your install
(`INSTALL_PARSE_FAILED_NOT_APK`). So: build -> `cp` to a private path -> `md5` -> install from the
copy, `--rerun-tasks` when toggling a constant, and prove the arm is live by a span line's presence.

## The stall, measured end to end (2026-11-17, live household)

The owner's report was "almost all contents are not playable" and "user never feel buffering". Both were
reproduced on `emulator-5554` against the live hub, and the mechanism is now known rather than guessed.

**What the viewer sees.** `PlayerActivity` frozen on the film *Clayface*, position `01:13:43 / 01:42:04`,
with the badge reading `1080P · 35 peers` and a spinner saying `Still loading this copy...`. Two screencaps
six seconds apart differ in **0.0% of pixels** — the only changed region is a 44x25 px spinner at
(933,492). A hard stall seventy-three minutes into a film: not a rebuffer, a stop.

**What the hub knew.** The live log for the same minute (`imdb:tt34890576`) shows the hub measuring every
copy it had and serving one regardless:

| copy | measured | needed |
|---|---|---|
| 1080p · 438 MB | 0.0 Mbps (4 windows, all `valid`) | 0.5 Mbps |
| 720p · 700 MB | 0.0 Mbps (4 windows, all `valid`) | 0.9 Mbps |
| 1080p · 1.3 GB | 0.0 Mbps (2 windows, all `valid`) | 1.6 Mbps |
| 1080p · 4.59 GB | **0.4 Mbps** | **5.6 Mbps** |

`PLAY PREBUFFER` then reported `MB=0.4 sec=1 complete=false targetMB=10` — it could not fill a 10 MB
cushion — and `PLAY PICK` still handed over that fourth copy, flagged `slow=true`, after `tried=7`,
having spent **23.2 s** on the decision. The measurement works and `slow` is computed correctly; the
defect is that **a copy already measured as too slow is served anyway**. Secondary causes ranked below it:
the walk burning 5-7 dead copies on many presses, and `worstWindow()` taking the minimum valid window so
a single 0 Mbps window marks slow a copy that averaged 17.59 Mbps.

**Scale.** Over the live log: 819 `PLAY PICK` of which **96 (11.7%) are `slow=true`**; **161 of the last
200 `PLAY RATE MEASURED` lines are ~0 Mbps**; `tried=7` 58 times and `tried=5` 44 times. This is systemic.

**Ruled out, so nobody re-opens it.** The `valid:false` on a 66.8 Mbps window beside three `valid:true`
0 Mbps windows is *correct*, not inverted: the predicate is `!c.win.capped && (c.win.bytes > 0 ||
!c.win.preResponse)` (`hub/core/readahead.js:697`), and `capped` means our own cushion filled — scoring
that as zero would falsely downgrade a fast copy. The problem is downstream of it, in `worstWindow()`
(`hub/core/readahead.js:772`) and the pick that consumes it.

**Ranking is fixed but not deployed.** An uncounted swarm is now its own rung rather than a tie the size
bonus breaks (`5b824ae`), proven in-process on the real nine-copy fixture: the copies with 89/100/26/41/100
peers all seat at `swarm=-2` ahead of the 4-peer copy at `-1`, and the three uncounted copies are cut from
the seat list entirely. This does **not** reach the household yet: the live hub runs branch
`ps5-games-theme` at `d6d1699`, which is **1,164 lines behind** and has no `SEAT_*` rungs at all — its
whole ranking is one line, `rankDown`. Deploying is a port, not a copy, and it requires a restart that
blanks `prepared`/`warmHashes`.
