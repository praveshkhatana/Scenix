# Testing Scenix

One entry point for everything that can be checked without a hand on a device:

```bash
node scripts/test-all.mjs --quick   # the fast contract, ~1 s per gate, runs on every push
node scripts/test-all.mjs --full    # everything device-free, including the hub-booting gates
```

`--quick` is what a human runs before pushing; `--full` is what CI runs. Both print a table of every gate
with its wall time, and exit non-zero naming the failures. Nothing here needs `npm install`: the hub and
its tests use Node built-ins only.

## What exists, and where it runs

| Kind | Examples | Where it runs |
| --- | --- | --- |
| Instant contract gates (`scripts/check-*`) | addon boundary, origin policy, theme registry, JS syntax | `.github/workflows/test.yml`, node job — `test-all --full` |
| Slow gates that boot a hub (≈4–90 s) | `check-play-startup-cost.js`, `check-cold-copy-wait.js`, `check-gateway-seam.mjs`, `hub/test/play-decision-ladder.mjs` | `--full` only; `--quick` skips them and says why |
| Device / emulator gates | `scripts/tvsweep.mjs`, `tvsweep-full.mjs`, `tvjank.mjs` (adb); `check-web-parity.mjs` and `check-web-dpad-walk.mjs` (headless Chrome, both opt-in with `WEB_PARITY=1`) | never in CI; run by hand or on a self-hosted runner |
| Live-swarm measurement (real peers, ~4 min) | `check-builtin-engine.mjs` — Debian magnets over BEP 9, first byte in budget, mid-file seek on a 350 MB image, SIGTERM resume flush | release checklist, opt-in with `LIVE_SWARM=1`; **not in CI** — real swarm numbers are not reproducible enough to gate a PR on |
| JVM unit tests | `app/src/test/java/com/scenix/tv/**` | `android` job: `./gradlew assembleDebug test lintDebug` |
| Swift tests | `macos/ScenixMac/Tests/ScenixMacTests/` | not wired yet (no Swift toolchain step in CI); run with `swift test` in that directory |

`node --check` over every tracked `.js/.mjs/.cjs` is itself a gate (`scripts/check-js-syntax.js`) rather than
a one-liner in the workflow, so it can be run locally and reasoned about. It has caught parse errors in
`hub/engines/builtin/server.js` that every other gate reported only as "the child crashed".

## The gate set the runner actually discovers

`scripts/test-all.mjs` keeps no checklist of its own. It scans two directories and trusts the names:

```
scripts/check-*.{mjs,cjs,js}    every gate in the repo's own shape
hub/test/*.{mjs,cjs,js}         server-bound tests that boot the hub on a spare port (`_` prefix = helper)
```

This is what `node scripts/test-all.mjs --list` printed on 2026-11-15 at `afd7979`: **51 discovered gates**
— 43 quick, 5 slow, and 3 tiered out of the default run until someone opts in by variable
(`check-adult-playback.js` needs a live hub, `check-builtin-engine.mjs` needs real peers, `check-web-parity.mjs`
needs headless Chrome). Three more scripts (`tvsweep.mjs`, `tvsweep-full.mjs`, `tvjank.mjs`) need a device and
are never discovered; `--list` names them under `not discovered` instead of leaving the reader to guess. Re-run
`--list` rather than trusting this table — anything named to the pattern above joins the next commit's run with
no registration step anywhere. Re-counted the same way twice while writing this: **70 discovered at `3c38653`**,
**71 at `b2afbf4` plus the generations gate**, and the table below has one row per discovered gate both times. The
first count turned up a gap — `check-gateway-warm-extension.cjs`, landed at `7811c6f`, had no row here at all —
which is the failure mode of keeping a table by hand and the reason the count is stated with the sha it was taken at.

| gate | tier | what it keeps honest |
| --- | --- | --- |
| `scripts/check-addon-boundary.js` | quick | the external add-on boundary stays no-network safe |
| `scripts/check-addon-config.mjs` | quick | a source can be read, configured and refused without wrecking the working one |
| `scripts/check-addon-control-parity.mjs` | quick | hub and standalone answer the four control shapes identically |
| `scripts/check-addon-experience.js` | quick | the source browser keeps its safety boundary and its TV performance shape |
| `scripts/check-addon-freshness.mjs` | quick | what the add-on layer replays from memory is honestly dated |
| `scripts/check-admin-session.mjs` | quick | the administrator session survives a restart and cannot be guessed |
| `scripts/check-adult-playback.js` | live-hub | an adult tile ends in a picture or an honest card (needs a live hub) |
| `scripts/check-audio-language-slots.js` | quick | trimmed copy lists do not hide the audio donor search |
| `scripts/check-audio-mix-contract.js` | quick | audio track selection and language mixing keep their contract |
| `scripts/check-builtin-engine-offline.mjs` | quick | engine pieces are right with no sockets at all (hand-driven Swarm tick) |
| `scripts/check-builtin-engine.mjs` | live-swarm | the built-in engine against real swarms (opt-in LIVE_SWARM) |
| `scripts/check-client-torrent-handoff.mjs` | quick | a gateway-less hub hands a television a copy it can actually play — and says why that hub could not mix its sound (`handed-to-device-engine`, [:275-292](scripts/check-client-torrent-handoff.mjs#L275-L292)), 26 checks measured at `cc92a38` |
| `scripts/check-cold-copy-wait.js` | slow | a cold copy is waited on, never called dead |
| `scripts/check-community-directory.js` | quick | the community directory stays a separate trust lane |
| `scripts/check-debrid.js` | quick | the Real-Debrid adapter answers correctly without network |
| `scripts/check-game-webview-boundary.js` | quick | JavaScript for games stays inside one deliberately small boundary |
| `scripts/check-gateway-seam.mjs` | slow | the hub↔engine seam, auto-spawn and dialect detection over a fake engine |
| `scripts/check-gateway-warm-extension.cjs` | quick | a warm budget expires on evidence, not on a clock — **4 checks**, exit 0 measured here at `3c38653` (their gate, landed at `7811c6f`; the row itself was missing until the roster was re-counted) |
| `scripts/check-js-syntax.js` | quick | every tracked .js/.mjs/.cjs parses |
| `scripts/check-native-settings-control-centre.mjs` | quick | the television's Settings stays a control centre: no design-system row in it, every setting reachable behind one search entry, Hub wording taken from the Hub's own answer |
| `scripts/check-no-personal-identity.mjs` | quick | no author handle, personal-pages default or private LAN address in shipped code |
| `scripts/check-origin.mjs` | quick | clients are told the scheme/host they reached, not our bind address |
| `scripts/check-language-allowlist-claims.js` | quick | a placeholder is not a language: three defects that made the TV refuse a title the hub had already listed — a three-character token accepted as ISO-639-3 (`n/a`, `xxx`), a comparison that dropped titles on an unmatched code, and a poisoned prefs file — each pinned at the site where it is invisible; **16/16 checks in 0.14 s**, static, no hub (added by `e6b310e`)
| `scripts/check-addon-upstream-failures.js` | quick | a source that is not answering must be named as such: the live hub carried **18,238 upstream failures in twelve hours** (**14 checks**, PASS at 0.07 s in-suite and `ADDON UPSTREAM GATE OK (14/14)` standalone exit 0, both measured by me at `7ba1292`; first seen as an untracked worktree file at 11 checks, which left this row a commit ahead of HEAD until `4bf5214` landed it) and told the viewer none of them — the TV said "a service page, not a stream" for a copy that was never fetched. The gate pins the ledger in both directions (a failing source is named with its count and reason; a source that answers again stops claiming the silence, and one source recovering does not clear another) and the two places the answer must carry it (`code: 'upstream-unavailable'`, "a fault at the source, not with this title"), plus the live read on `/healthz`; at `7ba1292` it gained three pins for the rules case (measured ok lines: `the rules case is answered in its own words, not the upstream's`, `the rule that removes copies leaves the fact on the item`, `the rules case is decided before the upstream case`) — the last one matters because a sibling answering first turns the profile case back into a dead end (measured ok line: `the rules case is decided before the upstream case`) because a sibling answering first would make the profile case a dead end again; **14/14 checks**, static, no hub, no port (added by the upstream-degradation fix) | — and because "the hub names the source" is a claim about a running hub, not about a file, the deployment was probed as part of writing this row (measured at `7ba1292`, hub at `192.168.0.24:8788`): `/healthz` answered `addonUpstream.failing` = `the-movie-database-addon (66, "addon request timed out")` and `streaming-catalogs (1, "Unexpected token '<'")` — two names, not the three quoted an hour earlier, which is what a *live* ledger means: a recovered source stops claiming its silence. The same probe on `/app/v1/play` with `profile: 1003`, `identity: imdb:tt0327597` returned `code: "rules-removed-copies"`, title *Coraline*, `removedByRule: {rule: "kids-allowlist", removed: 23, kind: "torrent"}` and detail `This profile is not allowed 23 of the copies of this title (this profile is not offered torrent copies), and the copies that remain cannot be opened as a stream.` — the marker on the item, not a guess in the handler.
| `scripts/check-phone-pairing.mjs` | quick | the pairing QR rail and its safety copy stay in Settings |
| `scripts/check-play-startup-cost.js` | slow | one Play press never spends the viewer seconds twice on one question |
| `scripts/check-player-startup.mjs` | quick | the optimistic 9 Mbps seed stays behind the real media boundary |
| `scripts/check-profile-boot-gate.mjs` | quick | a first visit without a profile mounts the picker beneath Home |
| `scripts/check-profile-editor-focus.mjs` | quick | custom profile rows forward D-pad focus to the halo canvas |
| `scripts/check-profile-pin.js` | quick | a PIN is 4–8 digits, hashed, and never echoed back |
| `scripts/check-reviewed-source-registry.js` | quick | the reviewed-source registry boundary holds its shape |
| `scripts/check-seat-language-ranking.mjs` | slow | the seat's own language preference reorders what Play offers — boots its hub on :8433 with seeded tracks and profiles over a fixture add-on |
| `scripts/check-seat-liveness.mjs` | quick | a live swarm outranks a stale claim; a dead copy is never promoted |
| `scripts/check-settings-rollback.js` | quick | a failed Settings write rolls back instead of half-saving |
| `scripts/check-shelf-recycling.mjs` | quick | Home rails recycle tiles instead of rebuilding them per row |
| `scripts/check-source-setup-handoff.js` | quick | a configured source reaches the player as a source, not a bare code |
| `scripts/check-sources-entrypoint.js` | quick | Sources sits behind one visible, PIN-gated row only |
| `scripts/check-srt-format-sniff.js` | quick | subtitle format sniffing distinguishes SRT from WebVTT |
| `scripts/check-stall.mjs` | quick | the freeze rule fires when bytes stop, not when buffering is slow |
| `scripts/check-standalone-addon-boundary.js` | quick | the APK-side add-on transport obeys the same boundary as the hub |
| `scripts/check-standalone-quality-parity.mjs` | quick | the television's own backend answers the **same** `quality{}` shape as the hub — band ladder and grade vocabulary compared token by token against `hub/core/quality.js`, five mix causes registered in one Kotlin list, explicit JSON nulls instead of dropped keys, no `mixedFrom` invented on a box with no muxer, and a pinned level nothing here carries refused with `current:null` + `unavailable:<band>` rather than quietly downgraded. **Fixtures became a checked surface at `9f3e990`:** every `app/src/main/assets/fixtures-*/home.json` play answer that speaks as a television must omit `mixedFrom` outright and keep `unavailable` null or a band token, with an arm count asserted at the end of the section so a renamed marker cannot retire the rule by comparing nothing — the same presence-guard shape my shape gate uses on scraped regions **47 checks measured at `ef06218`, 46 inside `test-all`** (PASS at 0.09 s in-suite; exit 0 both ways — +2 was one pair (the reach boundary), +3 more was one widening of the same rule (cross-module scan plus the two Kotlin halves), not three changes): the 31st runs `gradlew testDebugUnitTest --tests '*QualityParityTest*'` and abstains under `TEST_ALL=1`, because a cold gradle competing with other agents' builds spends the whole quick-tier cap; CI's android job runs that class directly, so the abstention names where the proof lives rather than hiding it |
| `scripts/check-standalone-quality-shape.mjs` | quick | the two backends use one **vocabulary**, key by key and in both directions — `quality{}` keys read out of [hub/index.js](hub/index.js) `qualityBody` and [core/QualityFacts.kt](app/src/main/java/com/scenix/tv/core/QualityFacts.kt) `qualityBody`, `offered[]` tier rows compared field by field, the facts record (`describe()` in [hub/core/quality.js](hub/core/quality.js) vs `rowFacts` in Kotlin), and every refusal id in `MIX_BLOCKED_IDS` checked for a producer so an id nobody can emit fails here. It boots nothing and cannot skip: a key missing standalone-side fails this gate and merely *skips* the gradle half of `check-standalone-quality-parity.mjs`. **23 checks, 0.06 s inside the runner at `82ae7b0`+`a24b155`**, no port taken. The gap it first reported — `bandRank`, present hub-side ([hub/core/quality.js:216](hub/core/quality.js#L216)), missing from `rowFacts` — is closed at `a24b155`, and the allowlist is now deliberately empty rather than deleted so a new gap fails loudly; the same commit added the numeric half of parity, which this gate now pins: Kotlin models ranks as Doubles (1440p sits at 4.5) where JavaScript writes 1080p's rank as `4`, so a bare mirror would print `4.0` beside the hub's `4` — key-name parity hides that, an assertion on the emitting line does not. Emission — does a real answer contain the keys — stays their gate's question; this one only asks whether the two sides mean the same words
| `scripts/check-audio-preference-order.mjs` | quick | the ordered audio preference honoured in source and fixture data; headless on purpose, and it covers text **and** audio in one file so "no language literal in a decision body" cannot be satisfied on one half and broken on the other (**107 checks**, counted by running it at `1d3bfd3`: `audio preference structure holds (107 checks)`, exit 0 — 63 at `dd2c5ce`, 105 at `e67f13f`, 106 at `aef39ff`, 107 at `1d3bfd3`; every bump in this chain was produced by re-running the gate at the sha named beside it, never by copying a teammate's number. What the newest check guards is described below rather than here. — 63 at `dd2c5ce`, so this row was re-run and not re-read; a roster row that quotes a check count goes stale the moment someone extends the gate) |
| `scripts/check-bench-lock-participation.mjs` | quick | audio-pref's audit that anything which maps a bench port also claims the lock — **14 checks**, exit 0 measured here at `3c38653` (0.11 s, quick tier; it lands in the solo tail because its source mentions `adb`, which is what deriving the bench set from the code is for) |
| `scripts/check-bench-lock-generations.mjs` | quick | the `generations` bucket in the bench lock — the fixed cause vocabulary, dedupe, that an unknown tag is kept and marked, and that liveness/staleness and old records are untouched — **9 checks**, exit 0 measured at `b2afbf4` |
| `scripts/check-fullscreen-budget.mjs` | quick | the full-screen layer rule enforced at pack-validation time: at most one full-screen bitmap plus one gradient veil, static during scroll, inside the measured GPU budget |
| `scripts/check-play-cause-tags.mjs` | quick | every ask the player makes says **which** ask it was — the cause vocabulary is read out of `scripts/bench-lock.mjs`'s `PLAY_CAUSES` rather than copied, so a drifting arbiter fails the gate; the two retry paths must carry the same cause they were given (a retry is the same press asking again), every non-retry ask site must name one literally, and the first-frame line must print the cause captured **at the attach** (`pictureShownCause`) rather than at the ask, because a language press landing during a slow Play would otherwise be credited with a picture it never caused. Also pins the tv* preflight: an unattached serial is a loud exit 2 naming the serial, not a table of `"unknown"` rows that exits 0 — **9 checks**, exit 0 at 0.06 s, **8/9 red** against the tree before the change |
| `scripts/check-probe-line-contract.mjs` | quick | the probe's log lines still match what `tvjank.mjs` parses — real captured lines as fixtures, so a renamed metric fails here instead of printing an empty section and looking smooth |
| `scripts/check-row-plate-reuse.mjs` | quick | a focus change must not re-buy the plate it is painting (the shared builders used to allocate a drawable inside `onFocus`) |
| `hub/test/audio-mix-pinned-band.mjs` | quick | a pinned resolution keeps its picture and borrows its sound from another copy — **and** when nothing anywhere carries the language, the band still does not move and the answer names why: `no-mix-binary`, `handed-to-device-engine`, `claimed-not-proven`, `no-donor-for-that-language` ([hub/index.js:5228-5233](hub/index.js#L5228-L5233); the vocabulary itself is listed under "What the P2P fixture proves"); the refusal groups assert the same name in the JSON answer (`quality.mixBlocked`) *and* in the `AUDIO MIX BLOCKED` log line, so a silent downgrade cannot pass either channel — **seven** groups as of `dd2c5ce`, pressing three of the four refusal causes — group 3 `no-donor-for-that-language`, a hub booted with `FFMPEG_BIN` pointed at a nonexistent file for `no-mix-binary`, and title `imdb:tt0000011` (its own name asserts Hindi, no ffprobe to check it) for `claimed-not-proven`; `handed-to-device-engine` is left unpressed here on purpose because the fixture runs `GATEWAY=off` so every byte window stays inspectable |
| `hub/test/audio-preference-user-data.mjs` | quick | the household's audio order arrives as user data, never as a hardcoded list |
| `hub/test/quality-grade.mjs` | quick | one release name means one thing everywhere in the hub (SDRip / DVD / CAM grading) |
| `hub/test/quality-tier-choice.mjs` | quick | the ranking rule honours the picture level the viewer picked for that title, `auto` vs a chosen band |
| `hub/test/quality-tier-press.mjs` | quick | a Play press honours the picture level pinned for that title — boots a real hub against a fixture add-on whose copies differ in band (2160p/1080p/720p) and grade (BluRay/CAM/WEB-DL) and holds the parts that live in the route rather than the ranking rule, including a copy the device cannot storing no seat and a pinned level with nothing fittable refusing with the ladder named; **7 groups, 8.53 s measured** (the `quality-tier-choice` rule gate above scores the same field without a server)
| `hub/test/rules-removed-copies.mjs` | quick | a profile rule that hides copies answers with a **number**, in the payload and in the same run's log, and still answers when another source is genuinely down — boots a hub against a fixture add-on; **9 checks**, exit 0 measured at `3c38653` (5.63 s through the runner) |
| `scripts/check-standalone-web-boundary.mjs` | quick | the bundled web surface in standalone stays inside its boundary |
| `scripts/check-studio-capture-safety.mjs` | quick | design-system capture cannot leak a real household address or key |
| `scripts/check-theme-colours.mjs` | quick | eight hex digits are read as alpha+colour, never as one opaque value |
| `scripts/check-theme-features.mjs` | quick | a pack may retire a feature by contract, not by typo |
| `scripts/check-theme-registry.mjs` | quick | the curated registry keeps the TV shell and web shell in agreement |
| `scripts/check-tile-overlays.mjs` | quick | a shelf tile stays a small permanent tree under overlays |
| `scripts/check-tv-settings-control-center.mjs` | quick | native Settings keeps its density and safety contract through redesigns |
| `scripts/check-update-path.mjs` | quick | this tree can actually update itself, headless and offline |
| `scripts/check-web-community-source-directory.js` | quick | web community rows stay unreviewed and separately trusted |
| `scripts/check-web-dpad-walk.mjs` | browser-or-device | every screen walks with a remote, so mouse work cannot break the TV — same Chrome dependency as the parity matrix, so it is opted in the same way (`0b0abe9`) |
| `scripts/check-web-parity.mjs` | browser-or-device | every theme at TV and phone width, mouse and remote (needs Chrome) |
| `scripts/check-web-reviewed-source-directory.js` | quick | the Hub owns catalogue and install policy, the page only renders it |
| `scripts/check-web-settings-control-centre.js` | quick | browser Settings stays a control centre, not API buckets |
| `hub/test/addon-url-validation.mjs` | slow | the install route turns an arbitrary string into a safe source |
| `hub/test/play-decision-ladder.mjs` | slow | a Play answer is one the player can act on end to end — including media3's open-ended `bytes=N-` form, which must be answered 206 with the rest of the file (deterministically red at HEAD: **4/4** solo runs. The gate asks the same open tail twice on purpose — a copy nothing has served answers `bytes=0-` **206** `content-range: bytes 0-299999/300000`, and after a completed pass all three spellings (`bytes=0-`, `1000-`, `100000-`) answer **416** `bytes */300000` while the explicit `bytes=0-299999` still answers 206 — so the assertion stays, and the two `OPEN-TAIL NOTE` lines print that split every run), and a cold press of a title nothing has opened, which is measured and printed rather than asserted |
| `hub/test/play-rate-memo.mjs` | slow | a remembered throughput number changes what Play does, not just what it prints — presses a ~1 Mbps fixture copy and asserts that a standing memo is obeyed (no second measurement, and the refusal appears in `tried[]`), then forces the opposite ordering through `POST /app/v1/gateway/forget` and requires exactly one `PLAY RATE MEMO DROPPED` reading `measured=… ago > prepared=… ago` followed by a fresh measurement. It pins the route itself in both spellings (body and `?hash=`) and its 400 for a malformed hash: without that route the ordering rule has no trigger reachable from outside the process |
| `hub/test/readahead-buffer-math.mjs` | quick | the cushion in front of the player stays a cushion, and a request with no Range header is never answered as an unsatisfiable range (`c51e778`) — the gate parks the window past the end of a 20 MB copy and makes the host refuse every front-of-file chunk, which is the state that branch exists for; reverting only its `want.ranged &&` guard turns this gate red, deterministically. Block 5e forces the mirror-image state — the copy just delivered end to end, then an open-ended range that starts at byte zero — because the same bad answer appeared intermittently over HTTP and only deterministically here |
Two cautions, both about the gap between "discovered" and "actually running in CI":

- **A gate that is not committed is not a gate.** Seven files in that table are still untracked in this working
  tree — `scripts/{check-js-syntax.js,check-shelf-recycling.mjs,check-tile-overlays.mjs,check-update-path.mjs}`
  and `hub/test/{addon-url-validation,play-decision-ladder,readahead-buffer-math}.mjs` — and
  `.github/workflows/test.yml` is itself untracked, so a clean checkout today runs **no** hub gate at all. When
  that workflow lands it must land together with `scripts/check-js-syntax.js`, which its "Parse every tracked
  JavaScript file" step invokes by name (`.github/workflows/test.yml:82`). `check-seat-liveness.mjs` is the
  precedent: written, green locally, invisible to CI for a full day until `9f8db6b`.
- **This table says what runs, not what is green.** Run the suite against a clean checkout before reading a red
  name as a regression: in a shared tree where several packages hold uncommitted edits, `--quick` measured
  **43 gates, 35 passed, 45.2 s wall** on the same commit. Of the eight red names
  (`check-client-torrent-handoff`, `check-phone-pairing`, `check-profile-editor-focus`, `check-sources-entrypoint`,
  `check-standalone-addon-boundary`, `check-studio-capture-safety`, `check-tv-settings-control-center`,
  `check-web-dpad-walk`) one at least is not a code regression at all: `check-studio-capture-safety.mjs:35-46`
  reads `app/src/qa/AndroidManifest.xml`, and that manifest has never been committed because the old unanchored
  `qa/` rule in `.gitignore` matched the QA build lane's own source set (see the comment there).

  Re-measured later, at `65aa768`: **62 gates in the quick tier, 59 passed, 68.72 s wall**, three reds
  (`check-phone-pairing.mjs`, `check-profile-editor-focus.mjs`, `check-sources-entrypoint.js`) — all app-side
  surfaces another harness was editing in the same tree, none of them a hub or harness gate. A sweep count moves
  with who is editing what; the sha beside it is what makes the number worth quoting.

## Flags

- `--quick` — gates that answer in seconds (measured here on `e3f4a4b`: **43 gates, 39 s wall** at default parallelism on a
  16-core Mac; the tier budget is that nothing in it may take more than about a minute, and the count moves
  daily as gates land).
- `WEB_PARITY=1` / `TEST_HUB_URL=http://…` — an opt-in variable pulls a skipped gate into whichever tier you
  asked for. Opting in by name beats the tier filter on purpose: asking for the browser matrix out loud is not
  the same as wanting every pre-commit run to spend thirty seconds on Chrome.
- `--full` — everything except device/browser/live-swarm gates (measured here on `e3f4a4b`: **48 gates,
  67 s wall at `--jobs 6`**, every one of them strict). The same command took **245 s** while `check-builtin-engine.mjs`
  sat in it: that gate waits on real peers, so its time is not a property of this repository. Moving it behind
  `LIVE_SWARM` made the CI path five times faster without dropping a single headless assertion.

The gate count moves every day because discovery is by filename; treat these as orders of magnitude, not a
baseline anyone should chase.
- `--only <name>` — run a subset by substring, e.g. `--only addon`. Prints what it skipped and why.
- `KILL_GRACE_MS=<n>` — how long the runner waits after SIGTERM before it SIGKILLs a timed-out gate's whole process group
  (default **15000**; `0` restores the immediate kill). It exists because gates that copy `hub/data` into a temp tree need the grace to
  *finish* their cleanup, not merely start it — see the ENOSPC trap below for the 5 s vs 15 s measurement.
- `--list` — print the discovery result: gates per tier, quarantined gates with their expected-red labels,
  skipped gates with reasons, and the device-only scripts that are never run.
- `--jobs N` — parallelism (default `cpus − 1`). Hub-booting gates need ports and CPU; on a laptop with 16
  cores the default starves them, so use `--jobs 6` when measuring anything that boots a hub. CI runners have ~4 cores and are fine with the default.
- Every non-PASS row prints what the box looked like at that moment: `(box: load1min=…, band=n/100 ports held,
  hubs-visible=n[, still-running-under-this-gate=n])`. A gate whose budget is wall-clock seconds goes red for two
  unrelated reasons and the failure text cannot separate them — the behaviour moved, or the machine was saturated.
  On 2026-11-15 that cost an evening: `load1min` sat between 15 and 22 with **29 live `hub/index.js` processes**,
  and lead's hand-off gate read 3/22 → 4/22 → 22/22 on the same build. Port-band occupancy is always visible;
  process counts come from `ps` and are omitted when a sandbox hides other sessions' processes.
- `hub/test/_hub.mjs` registers every hub it spawns and SIGKILLs them if the gate ends without reaching its
  `close()` — watchdog, thrown assertion, or a signal. The runner puts each gate in its own process group and
  kills the group on a timeout, because a SIGKILLed parent runs no cleanup hooks of its own. Both exist for the
  same feedback loop: a stranded hub holds a port out of the test band and adds load, which times out the next
  gate, which strands another hub.
- Gates listed in `ISOLATED` (`scripts/test-all.mjs`) — today `check-gateway-seam.mjs`, `check-seat-liveness.mjs` and `check-seat-language-ranking.mjs` — run **last, one at a time, with nothing else on the box**.
  The newest entry is not timing-sensitive in its assertions; measured beside four other hubs it spent the whole 60 s quick ceiling re-pressing a `warming` shelf instead of judging anything, which reads as a timeout red and is really the machine. That is the same phantom-timeout class, arrived at from the other direction: isolation is for gates whose *wall budget* the machine can eat, whichever half of the gate that budget lives in.
  They are gates whose assertions name an absolute duration, and an absolute duration measures the machine as
  much as the product: the seam's *a copy the viewer had open answers Play without waiting on metadata* bar is
  2000 ms, and the same build reads **1530 ms** on a quiet laptop (its own record prints `load1min=9.39`) but
  **3940–5020 ms** while other gates' hubs are awake — qa-runner's samples, and lead's box saw
  2255/3245/4015/6074 ms the same day. The fix is a quiet machine, not a wider bar: a warm press that really
  takes six seconds is the felt failure that label exists for. A red on an isolated gate is therefore a
  regression, never scheduling; the table marks those rows `(alone)`.

## Adding a check (the only rule)

Drop a file named `scripts/check-<something>.mjs` (or `.js`/`.cjs`), or `hub/test/<name>.mjs`, that:

1. runs under plain `node` with **no dependencies** (`node:assert`, `node:http`, `node:fs`, …);
2. exits non-zero on failure, prints `OK` on success;
3. uses `node:assert`'s message argument so the failure line names the contract, e.g.
   `FAIL read-ahead holds media underneath an active reader — got 0 MB of cushion`.

That is all. Discovery is by filename, so there is nothing to register in the runner or in CI — the next
commit's `test-all` picks it up. If it takes more than about a second, add one line to `SLOW` in
`scripts/test-all.mjs` with the reason, so `--quick` stays quick and says what it left out.

The pattern to copy is `scripts/check-gateway-seam.mjs`: it drives
[`scripts/fake-torrent-engine.mjs`](../scripts/fake-torrent-engine.mjs) — a dependency-free P2P test double
(`--engine-port --addon-port --mbps --size-mb`) that stands in for a real engine so the seam can be tested
with no torrent software installed. Any check that needs a P2P source should use that fixture rather than a
live swarm, and `check-gateway-seam.mjs` shows how to assert against it (window arrival, cushion survival,
spawned-engine handoff). `hub/test/_hub.mjs` does the same job for the hub: `bootHub()` starts a real hub on
a free port under a throwaway `DATA_DIR`, verifies the `HUB_ID` nonce over `/healthz` so it never talks to a
developer's own instance, and always kills the child and deletes the directory.

Ports are reserved for this harness: **8800–8899** (`TEST_PORT_MIN`/`TEST_PORT_MAX`); the band was widened from 20 to 100 because a shared box accumulates stray hubs on its low end, and a gate handed an occupied port spends its first minute hunting. The runner hands each
gate a `TEST_PORT` inside that band; `_hub.mjs` rotates its scan by pid so concurrent gates do not collide.
Never bind 8788/8791/8795 — those belong to running developer hubs. The P2P fixtures sit below the band, and
each gate owns a slice of it by hardcoded default (overridable only through the variable named beside it).
This is the map as measured on `e3f4a4b`; add a row when a gate claims a range, because `--jobs 6` runs all of
these at once and an overlap reddens the suite with no clue in the diff:

| Owner | Ports | Env escape |
| --- | --- | --- |
| `check-gateway-seam.mjs` (fixtures + its hubs) | 8401–8406, 8415–8429 | `GS_ENGINE_PORT`, `GS_ADDON_PORT`, `GS_HUB_PORT` |
| `check-addon-config.mjs` | 8407 | `GS_ADDON_FIXTURE_PORT` |
| `check-client-torrent-handoff.mjs` | 8411–8413 | `CTH_PORT_A`, `CTH_PORT_B`, `CTH_ENGINE_PORT` |
| `check-seat-language-ranking.mjs` | 8433 | `SEATLANG_HUB_PORT` |
| `play-rate-memo.mjs` (engine / add-on) | 8434 / 8435 | `MEMO_ENGINE_PORT` / `MEMO_ADDON_PORT` — the hub itself boots inside 8800–8899 via `_hub.mjs` |
| `check-seat-liveness.mjs` | 8431 | none — hardcoded at `scripts/check-seat-liveness.mjs:202`, so a second concurrent instance gets `EADDRINUSE`; it also measures liveness intervals, so the runner gives it a quiet machine (`ISOLATED`) |
| `check-gateway-warm-extension.cjs` | 8432 | `WARM_TEST_PORT` |
| `check-addon-control-parity.mjs` | 8451 | `ACP_HUB_PORT` |
| this runner and `hub/test/_hub.mjs` | 8800–8899 | `TEST_PORT_MIN` / `TEST_PORT_MAX` — the band is wide because another session's stray hubs squat on the low end, and a gate handed an occupied port spends its first minute hunting |

The seam uses 8401–8406 and 8415–8423 while hand-off sits in the 8407–8414 gap, so they pass side by side
today; a new seam block at `HUB_PORT + 8…+ 11` would land on hand-off's 8411–8413 instead. Blocks 5f and 5g added 8424–8426 and
8427–8429 on the same base. A **manual** repro run never reuses a gate's defaults: take your own slice above them (8461+)
and pass the env variable named in the table, so a stray `node hub/index.js` cannot be mistaken for a fixture.
The free slice between fixtures is **8436–8440** — 8431 is seat-liveness, 8432 `check-gateway-warm-extension.cjs`, 8433 `check-seat-language-ranking.mjs`.
`check-web-parity.mjs` defaults its own hub to **:8793**, which is a developer-hub port: run it with `--no-hub`
or point `HUB_PORT` somewhere else when somebody's hub is already listening there.

## Known-red gates (quarantine)

A gate that is red while someone owns the fix is registered in `QUARANTINE` in `scripts/test-all.mjs`. The map
is **empty right now**: every discovered gate runs strict, and `--list` says so in as many words. The shape of
an entry, for whoever needs the next one:

```js
['check-gateway-seam.mjs', { owner: 'stream-handoff', findings: 'R14 (auto-spawn pair), R16 (one play contract)',
  expectedFail: ['a fresh install plays a torrent with no extra software installed, within 30 s', /* … */] }],
```

`expectedFail: null` means "this whole gate is being built" — its baseline was 8/73 probes passing. Listing
labels instead tolerates only those: the gate still runs, its labelled failures print as
`XFAIL (owner: …, findings: …)` (a `::warning::` annotation in CI) instead of reddening the PR, and **any other
failure in the same gate still fails the suite**. If a quarantined gate passes outright it prints
`XPASS — delete its QUARANTINE entry`, and deleting the entry is what records the finding as closed. The
runner also says which registered labels did *not* appear in a given run:

```
--- check-gateway-seam.mjs XFAIL (owner: stream-handoff, findings: R14 (auto-spawn pair), R16 (…)) ---
  expected red: one play contract, so the client never has to know which mode it is in
  registered as red, green in this run: the bytes the spawned engine produced reach the player
```

A label that goes quiet permanently should leave the entry and go back to being strict; a label that flips only
under load stays, with the reason written next to it. Owner and finding id are mandatory on purpose — the point
is not to hide red, it is to make *someone's* red distinguishable from new red.

Quarantine is **not** the same claim as "this cannot run on my machine", and the runner keeps them apart. A
gate that is green but needs a browser, an attached device or somebody's live swarm gets a tier label plus an
opt-in variable instead of a quarantine entry — `check-web-parity.mjs` (`tierLabel: 'browser-or-device'`,
`WEB_PARITY=1`), `check-adult-playback.js` (`TEST_HUB_URL`), `check-builtin-engine.mjs` (`LIVE_SWARM`). Setting
the variable runs the gate strict, in whichever tier was asked for; not setting it prints the reason at the end
of every run. Blending the two is how a suite stops being believed: "needs Chrome" says nothing about quality,
while "red until stream-handoff closes R14" says something specific about a person.

Two entries have already been retired this way, which is the mechanism working. `check-no-personal-identity.mjs`
printed `XPASS` five minutes after it was registered, once the personal GitHub Pages add-on default left
`LocalHub.kt`. `check-gateway-seam.mjs` carried R7/R8/R11, then R14 and R16; every one of them landed, and it
runs **33/33 strict in `--full`** against `c30f914` — the auto-spawn supervision, the engine-dialect detection
from `29ee7c5`, the modern-dialect end-to-end block (register on title open, `/api/stream/…` handed to the
player, bytes arriving at it), the refusal-reaches-the-cold-map block and the hub/standalone parity comparison.
So if any of those goes red later, believe it: that is a regression, not load.
(The auto-spawn pair used to flip under heavy parallelism, which is why it is measured at `--jobs 6`; the
comment in `scripts/test-all.mjs` records that history.) A quarantined gate's explicit environment moved to
`GATE_ENV`, so deleting an entry can never silently drop the mode the gate needs —
`check-gateway-seam.mjs` still runs with `GS_GATEWAY=auto`. `TEST_TRACE=1 node scripts/test-all.mjs --only <gate>`
prints what each child was actually handed.

## What the P2P fixture proves, and what it does not

`scripts/fake-torrent-engine.mjs` proves the machinery: the hub↔engine seam, address minting, ranged serving,
auto-spawn supervision, engine-dialect detection, and answer-shape parity between backends. It does **not**
prove a swarm exists. On a real title today the hub can rank nine *cached* add-on copies that have no live
peers, and playback then honestly stalls at `503 warming` — the answer is correct and the copy is unreachable
(finding **R18**). That is an honest answer, not a bug, so nothing in the suite goes red for it; it is written
here so nobody reads a green seam run as "a real title starts". The add-on-cache half of R18 is lead's
(`hub/core/addons.js`); the ranking half — nine unreachable copies outranking one reachable source — is
stream-handoff's. Playback on live peers is priced by `check-play-startup-cost.js`,
`check-client-torrent-handoff.mjs` and the device gates, not by the fixture.

### Pacing, and who gates it

Until `1ebb7de` the fixture's `--mbps` label was a lie: the pause between chunks was computed as
`bytes * 8 / bits_per_second` — a number of **seconds** — and handed to `setTimeout`, which wanted
milliseconds, and a drain-until-false loop pushed the rest into the socket buffer regardless. Every
"throttled" fixture ran ~1000× faster than its label, so any slow-link threshold written before that commit
was tuned against an effectively unlimited pipe. Two consequences worth knowing while tuning:

- The advertised size is not the served file's size. `fixtureFile()` pads whatever `--file` you pass up to
  `Math.max(SIZE_MB, 12) MiB` (`scripts/fake-torrent-engine.mjs:47-59`), default `--size-mb 24`. A "slow"
  block over `hub/media/sample.mp4` (604 KB) still streams 12–24 MiB.
- Rate alone never proved mid-playback shape. Until `5a997ed` every fixture block decided something within
  milliseconds, so "streams too slowly" and "stops mid-file" were ungated regardless of payload size. Seam
  block **5f** now closes it: an engine paced at 8 Mbps over a 12 MB copy, read the way a player reads —
  one window from the head over several seconds, then a second connection at the halfway mark while the
  first was still arriving. Measured here: *it keeps feeding that player for seconds, not just the first
  window — 8388608 bytes in 8659ms over 169 chunks = 7.75 Mbps of an asked 8*; *the feed never stalls long
  enough to look like a re-buffer — longest gap between arrivals = 53ms across 169 chunks*; *a resume at the
  middle of that same copy lands, on an engine still throttling every read — status=206 bytes=262144 in
  262ms*. The seam is **41/41** with those in.

Related load sensitivity, by construction: a copy whose *advertised* size is huge (the fixture labels read
`1080p · 4.6 GB`) needs a pre-buffer the hub can only fill if it is not competing for clocks. Under four hubs
alive at once, a Play press on such a copy answers `503 warming retryAfterMs=2000` instead — honest, and
asserted as honest, but it means any play-decision gate with a big advertised size can flip on a busy runner.
If `check-play-startup-cost.js` or `check-gateway-seam.mjs` goes red on CI without a code change near it, that
mechanism is the first thing to check, and the measurement to reproduce it is `--jobs 6`, not `--jobs 15`.

The mix-refusal vocabulary, spelled out because gates assert these strings rather than prose about them. When a pinned
band cannot carry the household's language and no donor copy exists, the hub must not move the picture — it names the
reason instead. The four names come from [hub/index.js:5254-5259](hub/index.js#L5254-L5259) (`:5254` `no-mix-binary`, `:5255`
`handed-to-device-engine`, `:5258` `claimed-not-proven`, `:5259` `no-donor-for-that-language`) — re-anchored tonight because the chain had moved
upward by 26 lines since this section was written, which is the same drift the tier-label note below warns about: an anchor is a measurement, not a name — and like any measurement it has to be re-taken rather than
relied upon. Prefer a greppable handle (`grep -n 'removeTmp' scripts/check-update-path.mjs`, or the assertion's own text) to the number, so a citation survives the edit that
moved it; app-update committed to announcing old→new line numbers in the message whenever they touch that file, which is the right habit but not one a doc should depend on.
and are deliberately **stable identifiers, not human sentences**:

| Name | What it tells the viewer, and what it rules out as an excuse |
| --- | --- |
| `no-mix-binary` | no remux tool on this box (`remux.status().binFound !== true`) — pairing is impossible *here*, not refused on purpose. It was **dead vocabulary** until `52c875a`: the donor search never asked whether the mixer existed (`out.remux.mixedAudio` was `!!donor`), so a hub without ffmpeg *promised* a pairing the serve path could not build, and only the empty-shelf path ever produced this name. Remove the availability guard at [hub/index.js:5148](hub/index.js#L5148) (used at :5161) and every no-ffmpeg box silently promises a mix again |
| `handed-to-device-engine` | the copy went to the client's own engine, which does not mix at all |
| `claimed-not-proven` | the release name claimed the language but the file does not carry it, so the donor search never ran unless the viewer forced the mix |
| `no-donor-for-that-language` | nothing anywhere carries that language |

All five names have a live assertion somewhere in the suite, and the split is deliberate because each cause can only be true
in one configuration — four of them on the hub, the fifth only on a television playing by itself:

| Cause | Pressed by | Why there |
| --- | --- | --- |
| `no-donor-for-that-language` | `audio-mix-pinned-band` group 3 (Spanish household, nothing carries Spanish) | an ordinary pinned shelf press |
| `no-mix-binary` | `audio-mix-pinned-band`, hub booted with `FFMPEG_BIN` aimed at a nonexistent file | one environment variable; the case was dead code until `52c875a` |
| `claimed-not-proven` | `audio-mix-pinned-band`, title `imdb:tt0000011` — filename asserts Hindi, no ffprobe to check it | the hub is most tempted to hunt a donor for a language the copy may already hold |
| `handed-to-device-engine` | `check-client-torrent-handoff.mjs` "
[:275-292](scripts/check-client-torrent-handoff.mjs#L275-L292) | needs `out.mode === CLIENT_TORRENT_MODE`; the mix fixture runs "
"`GATEWAY=off` on purpose ([gate:292-293](hub/test/audio-mix-pinned-band.mjs#L292-L293)), so it could never be honest there |
| `standalone-no-mix` | `check-standalone-quality-parity.mjs` (both answer paths in [core/LocalHub.kt](app/src/main/java/com/scenix/tv/core/LocalHub.kt)) | not a hub condition at all: a TV running media3 1.4.1 with no ffmpeg and no muxer dependency has nothing that could pair a sound, so it names its own backend instead of blaming a party that does not exist there. Registered beside the four hub ids in `QualityFacts.MIX_BLOCKED_IDS`, which is what makes it a vocabulary member rather than a string one side invented |

The hand-off case arrived at `cc92a38` as three records in *my* gate and passes here at 26/26, with the log line the gate
asserts: `AUDIO MIX BLOCKED imdb:tt0000012 lang=spa why=handed-to-device-engine picture=720p … band=720p` alongside JSON
carrying `quality.mixBlocked`, no `audioMix`, no invented `mixedFrom`, and the pinned band unmoved. It pressed a **second
household** (`gate-handoff-audio`) and a **second title** rather than adding a pref to the existing ones — the same cardinality
trap noted below, designed around this time instead of discovered afterwards. The general hazard stands: an id nobody presses
is a contract that goes stale quietly, which is how `no-mix-binary` sat dead for its whole life.


Assert **both** channels or neither: the same token has to appear in the JSON answer (`quality.mixBlocked`) *and* in the
`AUDIO MIX BLOCKED` log line. A change that moves one while the other still claims success is exactly how "we quietly
moved you down a band" survives review — see `hub/test/audio-mix-pinned-band.mjs`, whose refusal group does both. The
viewer-facing sentence belongs to the sheet; these ids belong to the hub and to the gates, which is why renaming one is a
contract break, not a copy edit.

The refusal fields have a **closed producer vocabulary**, and it is worth writing down because a shape assertion either knows it or guesses at it. On the pin path, `unavailable` is normalised long before it reaches the wire: the asked string goes
through `parseTier` ([core/QualityFacts.kt:208](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L208)), which folds every spelling a viewer might type (`4K`, `UHD`, `2160`, `FHD`, `hd`) onto a BANDS token, and its fall-through `bandOf`
([:65](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L65)) returns a BANDS value or null — `seatForTier` then echoes that normalised tier
([:241-244](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L241-L244)). The hole this note predicted arrived on the *input* path rather than in the pattern, and it is closed as behaviour at `6e9b1bf`: a viewer says `4K`, which is display
vocabulary that no row's `band` holds, so the refusal test pins `parseTier("4K") == "2160p"` and that a seat search through that value still refuses by naming `2160p`. Behavioural rather than a further regex — the right instrument when the bug is a
value, not a spelling. So the legal set for `quality.unavailable` is exactly for `quality.unavailable` is exactly `{360p, 480p, 576p, 720p, 1080p, 1440p, 2160p}` or null, and an assertion accepting `\d{3,4}p` is exact rather than
lucky. Note the trap in the other direction: the *display* vocabulary in the same file prints **`4K`** for 2160p ([hub/core/quality.js:41](hub/core/quality.js#L41), [core/QualityFacts.kt:40](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L40), documented as
"the word a viewer reads"), so anyone who routes `bandName()` into `unavailable` will break the shape rule with a perfectly honest string — decision objects carry bands, print surfaces carry names, and the gates only stay quiet while that stays true.

## Skipped here, run by hand

| Gate | Why it is skipped in `test-all` | How to run it |
| --- | --- | --- |
| `check-adult-playback.js` | presses Play on adult shelves, which no fixture reproduces | `node scripts/check-adult-playback.js --hub http://127.0.0.1:8788` with a real household hub |
| `check-web-dpad-walk.mjs` | drives the same Chrome-over-CDP harness as the matrix; it exited red once inside `--full` with a single line, `walk broke: Runtime.evaluate timed out`, while passing 17/17 solo — six harnesses plus Chrome competing for clocks, not a broken focus ring | `WEB_PARITY=1 node scripts/test-all.mjs --quick` runs the walk **and** the parity subset (17 + 10 probes ≈60 s). Walk alone: `node scripts/check-web-dpad-walk.mjs`. Page evaluates now get an honest 90 s budget (`SCENIX_CDP_EVAL_MS`) per `75b143b`, so a slow page reports as slow |
| `check-web-parity.mjs` | needs headless Chrome over CDP (:9343); a CI runner has no browser to install | `WEB_PARITY=1 node scripts/test-all.mjs --quick` (or `--full`) runs the quick subset strict (`--no-hub --themes scenix-dark,scenix-glass --views 390x844`, 10 probes ≈30 s). The whole matrix is 76 probes ≈3 min: `node scripts/check-web-parity.mjs` | Measured while a `--full --jobs 15` suite hammered the machine: **75/76 probes**, and the one red was a real layout fact, not a timeout — `scenix-kids @ 390x844`: *home: 1 control(s) a finger cannot hit: r trailer at 35,438x44x44 answered to feature-play-disc*. The same pack passed at 1280x800 and 1920x1080, and `scenix-glass @ 390x844` passed, so it is pack-and-width specific.
| `check-builtin-engine.mjs` | its numbers are a property of the swarm, not of the code: zero reachable peers reads identically to a broken engine, so an honest failure here is not a PR blocker | `LIVE_SWARM=1 node scripts/test-all.mjs --only check-builtin-engine` (~4 min) — part of the release checklist. The offline half (`check-builtin-engine-offline.mjs`, 76 assertions over a hand-driven Swarm tick, no sockets) stays in `--quick`, so engine logic is still gated per PR |
| `tvsweep.mjs`, `tvsweep-full.mjs`, `tvjank.mjs` | adb + a running emulator (they default to `emulator-5558`) | boot the AVD below and pass `-s emulator-5554` |
| `tvparity.mjs`, `tvtrace.mjs` | device work the runner itself lists as "not discovered": a planned-overlay shelf compared against the eager one, and plain-`atrace` capture for one driven entry | by hand against an attached AVD |
| `tvwalk.mjs`, `audio-pref-proof.mjs` | driven proofs, not gates — they need a booted AVD **and** this host's `adb reverse` of the clip-server port, so no CI runner can speak for them | `node scripts/tvwalk.mjs …`, `node scripts/audio-pref-proof.mjs` (prints its own reverse result and both reachability probes; see Android side) |
| `webshot.mjs`, `webthemes.mjs`, `playproof.mjs` | Google Chrome at `/Applications/Google Chrome.app/…` and CDP 9333/9345 | launch Chrome with `--headless=new --remote-debugging-port=9333` |

On macOS, an emulator for the device gates:

```bash
avdmanager create avd -n scenix-tv -k "system-images;android-34;google_apis;x86_64" -d tv_profiles
emulator -avd scenix-tv -read-only &        # shows up as emulator-5554
adb devices
```

Note the mismatch worth fixing sometime: the sweep scripts hardcode `emulator-5558` while a default emulator
starts at `emulator-5554`, so pass `-s` explicitly.

## Android side
Name a bench by the AVD it reports, not by the port it happens to have been given: `adb -s <serial> emu avd name`. Read here at
`cc92a38`: `emulator-5554` answers `scenix-tv2`, while `5556` and `5558` refuse the connection entirely and a wired BRAVIA sits at
`192.168.0.45:5555`. Ports get reassigned when an instance dies and its successor reattaches, so any doc or roster row that says
"agent X drives emulator-5556" eventually sends someone to **another agent's bench** — and a wrong bench produces plausible
failures, not a clear error. Ask the device which AVD it is before driving it, and prefer the AVD name in everything written down.

The cold-order arm of audio-pref's proof runs on its own in about a minute including the reinstall:
`node scripts/audio-pref-proof.mjs --dev <bench> --only 7` ([scenario 7 at scripts/audio-pref-proof.mjs:604-645](scripts/audio-pref-proof.mjs#L604-L645);
it asserts the race actually happened at :627 and what plays afterwards at :637). Its supports are
[FixtureServer.kt:117-122](app/src/main/java/com/scenix/tv/core/FixtureServer.kt#L117-L122) (`_delayMs`, capped by `coerceIn(0L, 5_000L)`
so no run hangs on the fixture), [PlayerActivity.kt:1197-1200](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L1197-L1200) (the
re-rank span carrying its own `want/copy/missing` verdict), and — the part that keeps it an order test rather than a content test —
[check-audio-preference-order.mjs:251-266](scripts/check-audio-preference-order.mjs#L251-L266), which byte-compares the cold
`home.json` against `fixtures-ap/home.json` so the fixtures differ **only** in timing (:284 records what the late re-rank found missing).
Keep the honesty note next to it: scenario 7 guards the *outcome* under a late order, not the mechanism. An ablation with the
pending-track handoff disabled still ended on Hindi at 06:40:59 device time, because the flip-back needs `onTracksChanged` while the
pending row is stale and that ordering cannot be forced from outside the player. The mechanism is held by the structural gate check;
a green scenario 7 is not evidence that the handoff works, only that nothing regressed.


```bash
cd app
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home   # JDK 17
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew assembleDebug          # compile break check
./gradlew test lintDebug         # JVM unit tests + lint
```

`assembleDebug` runs **before** `test lintDebug` in CI and should locally too: `lintDebug` does not
type-check Kotlin against the Android APIs the way a compile does, and this session lost over an hour to
`Unresolved reference: it` at `app/src/main/java/com/scenix/tv/engine/TorrentEngine.kt:326-344` (plus a
`BuildConfig` break in `Updates.kt` and 64 errors in `ShelfAdapter.kt`) that only a compile could see.
The Gradle wrapper lives in `app/`, not the repo root. If a runner cannot bring Gradle up, the android job
fails loudly rather than letting a green `Test` workflow be read as "the app was built".

The device's own 127.0.0.1 lives inside the device. Measured on `emulator-5556` by audio-pref (2026-11-16):
from `adb shell`, `nc -z 127.0.0.1 <port>` gets no answer, `nc -z 10.0.2.2 <port>` reaches a clip server running on
this host, and the very same URL asked from the host returns `HTTP/1.1 200`. So a fixture whose stream URLs name the
loopback address fails as **a player fault** — nothing paints, prepare stalls, the quality ladder never seeds — while
nothing on the host is wrong. The two AVDs on this box disagree about it: one hands an app's 127.0.0.1 connection to
the host alias by itself, the other keeps it inside the device, which is how the same gate can look device-dependent.
Two rules for anything that streams from this machine: run `adb reverse tcp:<port> tcp:<port>` before launching the
activity, and probe reachability **from inside the device** at both spellings, printing what each one answers, so a
missing reverse names itself instead of being charged to the player.
[scripts/audio-pref-proof.mjs](scripts/audio-pref-proof.mjs) does both — it prints
`adb reverse tcp:8123: set|failed (…)` and then a device-side `nc` request against each spelling, reporting what each
one answers — and it deliberately keeps the loopback URL in its fixture data, so the reverse stays load-bearing
instead of a host-specific address hiding inside the APK. Now that the work is committed (`33cb5fd`) the anchors are safe:
the reverse-plus-probe block is [scripts/audio-pref-proof.mjs:341-344](scripts/audio-pref-proof.mjs#L341-L344).

An incremental `assembleDebug` can hand back yesterday's APK, and a green drive then says nothing about the code
under review. The same proof snapshots the file it installs and prints the checksum next to the install line —
`install proof-<hash>.apk md5=… size=…`, snapshot copied to `/tmp/audiopref` keyed on size+mtime — which makes
"which build was driven" a fact a reviewer can check rather than an assumption about Gradle's incrementality — that line
is [scripts/audio-pref-proof.mjs:203](scripts/audio-pref-proof.mjs#L203) at `33cb5fd`, and audio-pref quotes the same md5
in the commit message. Any
harness that installs should identify the artifact it drove the same way; a green run over last night's binary is
the most expensive kind of green, because it looks like a pass. **A new md5 is not proof your Kotlin compiled** — audio-pref measured two runs where `assembleDebug` returned BUILD SUCCESSFUL with a
*different* md5 while `:compileDebugKotlin` reported UP-TO-DATE: the hash moved because fixture *assets* were edited, and the sentence under test was in source but not on screen until
`--rerun-tasks` forced the compile. So the checksum answers "which artifact ran", not "is my change inside it". Two cheap assertions close it: after any `.kt` edit, require the compile task lines to be absent
of `UP-TO-DATE` (their proof scripts grep the task lines themselves), or compare the APK against the newest source with `find app/src/main -name '*.kt' -newer <apk>` before trusting a device result.
**Offline JVM runs have the same failure one layer down:** playback-map measured a plain `gradlew testDebugUnitTest --offline` reporting `BUILD SUCCESSFUL in 2s` while serving **stale classes**, and the
tell was a stack trace naming a line number their file no longer contains — it pointed at a comment. Force `--rerun-tasks` whenever a failure text doesn't match what's on disk (their parity class is
14 tests green that way, red-then-green otherwise), and read a fast green as suspicious: two seconds is not enough to compile what you just changed.

**One screen, many harnesses: a device red and a bench collision look identical in a sweep.** This box has two attached targets right now (`emulator-5554` and `192.168.0.45:5555`), and a device-driven proof judges whatever is on the screen when it looks, not what it pressed. Measured by audio-pref: full proof **37/40**, three reds all in scenario 3 with messages like "copy row not found", while the *same APK* (`33bb8048f3bd3592274ff9bb57bd0489`) reads **5/5 twice** on that scenario alone. The dump in the red run settles it — `Two Languages (720p copy) | 720p | 00:14`, player chrome only, the sheet never opened because another harness held the screen. Two fixes, both landed at `d91fdc3`: detect **absence** rather than retry on failure (re-pressing a chip toggles the sheet shut, so the retry had to be triggered by "no ladder rows at all" instead of by a failed assertion), and print what the previous read actually contained — because the cheap discriminator between "the press missed" and "the behaviour changed" is an isolated re-run, and it only discriminates if the assertion detail makes those two look different. Otherwise every shared-bench incident costs the whole team a triage cycle.

On the runner's side, [scripts/test-all.mjs](scripts/test-all.mjs) now derives a **bench set** by scanning discovered gates for an `adb` call rather than hand-listing them — a hand-list rots the day a gate starts or stops touching a device, and a stale entry silently re-opens the collision. Bench gates run solo after the wall-clock judges, the header says why (`2 judge wall-clock numbers, 1 hold a bench that only one harness can use at a time`), and a red names the re-run command. Measured width, stated so nobody over-reads it: exactly **1 of the 68 discovered gates** mentions `adb` ([scripts/check-native-settings-control-centre.mjs](scripts/check-native-settings-control-centre.mjs)); the heavier bench scripts (`tvsweep`, `tvwalk`, `tvjank`, `tvparity`, `tvtrace`, `tvwarm`, `audio-pref-proof`) sit outside discovery and run by hand, so runner isolation protects a sweep from itself and nothing else — one manual proof can still collide with another, or with a sweep. That gap is now closed by a shared arbiter: [scripts/bench-lock.mjs](scripts/bench-lock.mjs), a dependency-free per-**serial** lock (locks live under `os.tmpdir()/scenix-bench-lock/`, so they never dirty a worktree),
importable as `acquire(serial, {label, waitMs, mode:'peek'})` / `peek` / `holders` / `contention` / `handle.noteReverse(remote, local)` / `handle.noteForward(remote, local)` / `handle.noteGeneration(tag)` / `PLAY_CAUSES` / `adbTouchingScripts(dirs, root)` (the scanner the runner derives
its bench set from — audio-pref's participation gate calls it rather than keeping its own list), and callable as
`status | probe <serial> | hold <serial>`. Serial is the right unit rather than port: `adb reverse tcp:8123` maps to exactly one host port on a given serial, and audio-pref's clip URLs are baked into tracked fixture assets, so moving to `--port 8127` would mean rewriting four JSON files per run — which is why a holder line names the serial *and* every reverse it registered. The design had to honour three rules taken from how the incidents actually went: keyed by serial with reverses listed; **the sweep only peeks**, printing who holds the bench and running anyway, because a gate that goes red *because* of contention replaces one ambiguity with a false regression, whereas a manual proof blocks with a timeout, prints the holder's pid and age, then proceeds; and stealing is automatic, because nothing survives `kill -9`. Measured on this box: a SIGTERM'd holder releases cleanly, a **SIGKILLed** one leaves `STALE pid 78111 … holding emu-k as "k9" for 2s`, which the next acquirer steals and names (`stole from pid 78111, stolen=true`); a live pid whose heartbeat is 120 s old is stolen as abandoned (heartbeat 15 s, stale window 90 s, both overridable via `SCENIX_BENCH_HEARTBEAT_MS` / `SCENIX_BENCH_STALE_MS`); two different serials are held independently; and a truncated lock file counts as an abandoned **holder**, not as a free bench, so a crash mid-write cannot masquerade as an idle machine. The roster is text-based and therefore **over-inclusive by design**, which is the safe direction: a comment mentioning `adb` schedules a gate solo even if it never shells out. Measured live rather than hypothetical — while audio-pref was adding an uncommitted comment at [scripts/check-audio-preference-order.mjs:505](scripts/check-audio-preference-order.mjs#L505), the sweep header moved from `1 hold a bench` to `2 hold a bench` and their gate began running `(alone)` at 0.12 s. An extra solo slot costs wall time; a missed one costs a false regression.One trap caught while writing it: a holder that blocks the main thread synchronously cannot run its own signal handlers, so the first version of the CLI `hold` left its lock behind on SIGTERM — the demo became a stale lock until the wait was made asynchronous. The sweep's warn path is live and measured: with one holder present, the header printed `test-all: bench already claimed by 1 other harness(es); bench gates still run, and a red on one may be contention:` followed by `emulator-5554: pid 69902 as "qa-held" for 1s (reverses tcp:8123->8123)`, and the row still read PASS.
 A holder record keeps **two** mapping buckets — `reverses` (device→host, the clip-server trick) and `forwards` (host→device, `tvsweep`'s DevTools 9224) — because they are the same per-serial resource in opposite directions and a waiter that sees a bare `tcp:9224` cannot tell whether its reverse was stolen or someone merely opened a debugger. Measured across all three readers with one foreign holder registered in both buckets: `HELD pid 46179 … as "fwd-holder" for 1s (tcp:8123->8123 fwd tcp:9224->9224)`; the sweep's warning line prints the same pair; and `peek()` returns both arrays intact. **The same posture has a fourth face, and it is not about gradle: an abstain that cites an external safety net should assert that the net still exists.**
A **third bucket** records why a holder re-asked rather than what it mapped: `handle.noteGeneration(tag)` appends
to `generations: [{tag, known}]`, and `PLAY_CAUSES` exports the agreed vocabulary — `play | audio | source | live`
— so the words written into a lock record are the words after `cause=` in the app's own picture line. The visible
half is the sweep's contention header, which prints the tag beside the mappings. Measured render of a scratch
holder on this box at `3c38653`, working tree carrying the bucket:

```
HELD  pid 89697 on Praveshs-MacBook-Pro.local holding emulator-GENPROBE as "gen-probe" for 1s (fwd tcp:9224->localabstract:webview_devtools_remote_4242 cause=audio)
```

One entry per tag per claim, because the question a waiter has is *did this holder touch the generation at all,
and for what reason*; how many retries fired is the player's log's business. Nothing else moved — the write goes
through the same heartbeat path the mapping notes use, an old record without the bucket renders as before, and
liveness, staleness, and the presence readers were not touched. Guarded by [scripts/check-bench-lock-generations.mjs](scripts/check-bench-lock-generations.mjs) (**9 checks**, exit 0 measured here), which drives a private `SCENIX_BENCH_LOCK_DIR`, tags a scratch serial, reads the rendered `HELD … (tcp:8123->8123 cause=audio cause=subtitle)` line back, and hands a pre-bucket record to the same renderer to prove an old lock still reads cleanly.
playback-map had repeated "CI's android job runs the same class via `gradlew test`" to three harnesses without opening [test.yml](../.github/workflows/test.yml), and the sentence happened to be true (:156 `./gradlew test lintDebug --no-daemon --stacktrace`). The risk is coupled rather than local: if CI is restructured so the android job builds without unit tests, then every fast path through that gate abstains from the Kotlin decisions *and* the net under it disappears at the same moment, and the only symptom is a total that stays green. So the gate now matches a line that both invokes `gradlew` and names `test`, and fails with that line or its absence — re-measured here at `5ebe61f`: 42 checks standalone, 41 inside the runner, exit 0 both ways. The marker alternative was offered and declined for a reason worth keeping: **a marker asserts intent, the command shape asserts behaviour.** A comment beside the
invocation survives any edit that leaves it standing — including the edit where unit tests stop running — so matching it reinstates exactly the posture the check removed. The assertion is deliberately loose about churn that shouldn't matter (any single line naming `gradlew` and `test`, so flag changes or a
renamed task pass) and breaks only on indirection, which is the change that genuinely moves test execution somewhere else; and at `f9adef2` the *failure detail* was changed too, to say "point the check at the script" rather than implying deletion, because **a red assertion about a missing net gets removed faster
than it gets relocated** — the guarded claim is that tests run, not that they are spelled in YAML.

**Presence, not possession: the sweep now announces itself without claiming anything (`cd5106f`).** audio-pref wired `acquire`/`release` into [scripts/audio-pref-proof.mjs](scripts/audio-pref-proof.mjs) and named the asymmetry that remained: manual holders name each other, but a sweep driving gates is invisible to someone working by hand, so an acquire can print "no holder" while devices are busy. They asked for a marker and left the decision with the runner; the runner's answer keeps its peek-only stance — a blocked sweep behind a wedged proof costs wall time, a red caused by contention costs trust — and adds `announcePresence({label, serial, detail})`, a heartbeat-stamped `.sweep` record that claims nothing, read by `presence(serial)`. Measured on this box: mid-sweep at t+12 s, `status` printed `PRESENT (no claim) pid 20988 … as "test-all sweep" for 12s on serial * [check-audio-pref…]`; after the run, `bench locks: none` and **zero `.sweep` files left**; from a second pid an acquire whose note was empty now returns `| sweep(s) present on this box: pid 20653 as "long-lived sweep" for 1s [gate-a, gate-b]`. The stamp carries serial `*` because a gate chooses its own target — naming a specific one would dress a guess as a fact — and it is written only when the discovered set actually contains bench gates, so a pure-hub run leaves nothing behind. Presence records are inert — audio-pref verified that a lingering stamp never misleads a reader (`presence()` → `[]`, acquire note → `""`, `status` → `bench locks: none`) — so pruning them is hygiene, not correctness, and it is scoped to prove that: the next `announcePresence` and each `status` drop stamps whose owner is gone and keep everything else, measured with two dead stamps, a truncated one, a live foreign-pid stamp and a stale **lock** in the directory — three swept, `emulator-5554.lock` and the live stamp untouched. Killing the runner itself is the case that matters: SIGKILL the real `test-all.mjs` pid mid-sweep and the very next `status` prints `(dropped 1 abandoned presence record(s); they claim nothing, so no reader was misled)` and the directory ends at zero `.sweep` files. Liveness of a stamp follows the same rule as a lock: same host checks the pid (so a crash is caught immediately), foreign host ages out on heartbeat alone (**a stamp from another machine stays visible until 90 s of silence, because its pid means nothing here**). What is *not* pruned are the `.lock.stale-*` renames left behind by steals — those are the forensic record of who held what, and litter you can read beats a clean directory that forgot.

Two ordering rules came out of their wiring, both worth keeping. **The lock must outlive the reverse mapping:** teardown calls `adb reverse --remove` first and `benchHandle.release()` after ([scripts/audio-pref-proof.mjs:354-357](scripts/audio-pref-proof.mjs#L354-L357)), because a peer that sees a free serial while forwarding still points at a dying clip server inherits exactly the half-dead socket the cleanup rule exists to prevent. And a wait ceiling needs a knob, not a default borrowed from patience: the first locked run sat the full 120 s before proceeding — right next to a peer mid-sweep, useless while iterating — so the proof takes `--bench-wait` / `SCENIX_BENCH_WAIT_MS`, and the holder line prints **before** waiting as well as after, on stdout into the run log rather than only to stderr. Their measured transcript is the model for what a contention log should look like:

```
bench emulator-5554: held by pid 99575 … as "peer4" for 2s (no reverses registered) — waiting up to 8000ms
bench emulator-5554: waited 8011ms — bench had been pid 99575 … as "peer4" for 10s … — proceeded anyway after waiting
5/5 assertions passed on emulator-5554
```

**The scenario-6 story, end to end, because every step of it was a claim someone had to delete.** Two consecutive locked runs reproduced the quiet shape (`pref spans before=2 after=2; PICTURE lines before=1 after=1` in `/tmp/scenix-audio-pref/{proof-lock.txt, proof-lock2.txt}`) against two contended runs at `4→6 / 2→3`. The first reading blamed `adb reverse` stealing — plausible, since the clip URLs are baked into fixtures and a hijacked mapping would explain a re-prepare. That hypothesis died on a scanner result rather than on an experiment: only [scripts/audio-pref-proof.mjs:384](scripts/audio-pref-proof.mjs#L384) calls `adb reverse` in this repo, while the sweeps use `adb forward tcp:9224`, so **nothing else could have stolen the socket**. Reading the contended transcript instead of theorising produced the real mechanism at `aef39ff`: the extra span is `AUDIO PREF src=prefs … pos=25000` logged by the pid already playing, followed by a fresh `PICTURE` for the same copy — a second request generation arriving from someone else driving the screen.

Verified in source here rather than accepted, because the obvious counter-explanation was available: `AUDIO PREF src=` is emitted inside `start()` ([app/src/main/java/com/scenix/tv/PlayerActivity.kt:1787](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L1787)), and `start()` *is* reachable from the app's own stall retry (:300-321, "Still loading this copy…", capped by `sameCopyRetries`). So an in-process retry does log that line again — but it cannot log a second `PICTURE`, which is guarded by `pictureAskedAt != 0L && pictureTimedGen != requestGen` (:710-713), and the retry posts with the **same** `requestGen`. That gives any device reader a cheap discriminator: **pref count up with PICTURE unchanged = same-generation app-side retry; both up = a new request generation**, i.e. a fresh play arriving from navigation or a hub push. One more constraint falls out of the manifest: PlayerActivity is `launchMode="singleTop"` ([app/src/main/AndroidManifest.xml:64](app/src/main/AndroidManifest.xml#L64)) with no `onNewIntent` override, so a bare `am start` onto the already-playing activity has its extras silently dropped — a foreign driver shows up through the browse/UI path, not by relaunching the activity directly.

What landed is the pattern worth copying for any behavioural assertion on shared hardware: scenario 6 samples everyone who can reach the serial at **both ends** of the window — `holders()` live records plus `presence(DEV)` stamps, own pid excluded ([scripts/audio-pref-proof.mjs:634-635](scripts/audio-pref-proof.mjs#L634-L635)) — and branches on that evidence rather than on hope: exclusive ⇒ an extra prepare is theirs to fail; otherwise the counts print without a verdict (`exclusive bench → PASS … no other driver was present at either end of the window` vs `PASS (diagnostic) other drivers present: foreign-sweep pid 53702`). The exclusivity computation and both probes are pinned structurally in their gate ([scripts/check-audio-preference-order.mjs:523-524](scripts/check-audio-preference-order.mjs#L523-L524)) so the assertion cannot drift back into an unconditional assert or a silent skip. Measured at that sha: proof **41/41 ALL PROVEN** over nine scenarios on `emulator-5554`, gate **106 checks** exit 0, roster unchanged at 56/59 with only the three inherited reds. A guard you can prove is exclusive is worth more than a strict assertion you cannot — and the presence stamp the sweep writes is what makes "exclusive" a fact instead of an assumption.

**A JVM step can be green without running a single test, and quiet mode hides the difference.** Measured back to back with the exact arguments [scripts/check-standalone-quality-parity.mjs:190-208](scripts/check-standalone-quality-parity.mjs#L190-L208) uses:
`./gradlew testDebugUnitTest --tests '*QualityParityTest*' --offline` → exit 0 in **436 ms**, output `> Task :testDebugUnitTest UP-TO-DATE`; the same call plus `--rerun-tasks` → exit 0 in **16 s** (wall 16,955 ms vs 436 ms) with the task actually listed as
executed. A gate that reads only `status === 0` prints *green* for the first one — and unlike the stale-classes case above, there is no wrong line number to betray it: duration is the tell, **37× apart**. Two consecutive runs of their gate took 543 ms and 520 ms
on my box, which is precisely that shape. Cures, cheapest first: pass `--rerun-tasks`; or assert the output doesn't mark the test task `UP-TO-DATE`; or compare `app/build/test-results/testDebugUnitTest/*.xml` mtimes against the run start; or state in the ok line
whether the task executed or was served from cache — which is the same honesty the abstain branch already shows about the half it skips. **The second of those four is a guess, and it is wrong here:** playback-map reproduced a cached run deliberately with those exact arguments and got
`exit=0`, a report older than the run start, and **no `UP-TO-DATE` text in stdout at all** — quiet mode suppresses task lines, so grepping for them keeps the green it was meant to catch. Freshness plus content is what bit: `--rerun-tasks`, *and* the JUnit XML newer
than the run began, *and* its counts parsed, since an ok line without numbers is a claim again. Shipped at `fb97435` as `gradle testDebugUnitTest executed: 14 tests, 0 skipped, 0 failures, 0 errors (report written 0s ago)`; re-measured here at that sha — **41 checks standalone
with the JVM half genuinely executed, 40 inside the runner** where it abstains by design.

A keyless `uiautomator dump` taken right after a sheet opens reads the window **behind** it. Measured twice on this box
(audio-pref, 04:01 and 04:30 IST): the probe saw only playback chrome while the sheet was fully drawn, and the very next
read — one that pressed a key first — saw all three columns. A fixed sleep does not fix it; the probe has to settle the
window and re-read, **never pressing ENTER**, because ENTER is a selection. Print the window a dump actually describes
when a sheet assertion comes up empty, so "we read the wrong window" is visible instead of "the app has no rows".

Pressing a bottom-bar chip while another sheet owns the screen lands inside that sheet. Scenario 4 leaves the Audio sheet
open, so a Subtitles press fell through to a Quality row, a second copy was prepared mid-assertion, and four subtitle
assertions failed for a reason that had nothing to do with subtitles (`pref lines before=2 after=4; PICTURE 1→3`). Close
whatever is open before opening what you want, and when an assertion about a sheet comes up empty print **which control
was actually pressed** — otherwise the failure names the wrong feature and the next reader digs in the wrong layer.

The measurement window can outlive the clip. These fixtures run ~45 s; one run spent enough seconds failing to read a
sheet that the file ended, media3 re-prepared, and the log carried `restart=false` beside `PICTURE before=1 after=3` —
the film running out charged to the pick being measured. Re-open the title immediately before measuring a pick, and
treat any prepare/restart line inside the window as an invalid sample rather than a result.

## What CI runs (`.github/workflows/test.yml`)

- **node job**: checkout → Node from `.nvmrc` (falls back to 22) → `node scripts/check-js-syntax.js` →
  `node scripts/test-all.mjs --full` with `TEST_PORT_MIN=8800 TEST_PORT_MAX=8819`. Failure annotations come
  from the gates' own `FAIL <label>` lines.
- **android job**: `./gradlew assembleDebug`, then `./gradlew test lintDebug` (temurin JDK 17,
  `android-actions/setup-android@v4` with `platforms;android-34 build-tools;34.0.0 platform-tools` — the same
  setup as `security.yml`), then test-report and lint artifacts uploaded. Both jobs block the PR.
- Neither job runs device/browser gates; they are listed above so a reviewer knows what a green run does
  *not* cover.

### The two backends' tables are compared by literal, and that is the whole point

[scripts/check-standalone-quality-parity.mjs](scripts/check-standalone-quality-parity.mjs) reads [hub/core/quality.js](hub/core/quality.js) and
[app/src/main/java/com/scenix/tv/core/QualityFacts.kt](app/src/main/java/com/scenix/tv/core/QualityFacts.kt) and asserts the **tables**, not prose: band ladders extracted as arrays (`{ band: '1080p'` vs `Band("1080p"`) must be equal **in order**, grade vocabularies extracted as sets (`words: [...]` vs `listOf(...)`) must have an empty difference **in both directions**. Measured here at `6c499f8`: **7 bands each side** — `360p 480p 576p 720p 1080p 1440p 2160p`, identical sequence — and **46 grade words each side, 0 missing, 0 extra**. This is the only mechanism in the repo that notices one backend's quality vocabulary drifting from the other's; everything else checks one side against its own fixtures.

Three limits, so nobody quotes it wider than it is. **(1)** It compares *literals*: a band or word produced dynamically — config, remote add-on metadata, anything not spelled out in those two files — is outside its reach, so "the tables agree" does not imply "the viewers see the same words". That limit is no longer a footnote; it is enforced at **`822837e`**: the gate requires both hub tables to stay declared literals (`BANDS = [` / `GRADES = [`) and forbids reassignment or `push|concat|splice|sort|reverse|unshift` on them, with failure text pointing at the real remedy (a versioned list on the wire) rather than letting anyone loosen the equality to keep green. So if vocabulary ever becomes dynamic, literal parity stops being sufficient **loudly**. Proven to bite by playback-map on copies of the hub source: unchanged → no mutation reported; `GRADES.push("WEB-DL")` appended → caught; the head rewritten as a bare `GRADES = [` → caught by both halves.
At **`ef06218`** the same rule was widened across the two seams this file had named, as **one decision**: the mutation/rebind hunt now walks every `.js` under `hub/` (**143 files measured here**, still milliseconds) so a cross-module `quality.BANDS.push(…)` in `index.js` is visible, and the Kotlin side asserts its own tables are declared immutable (`val BANDS = listOf(` / `internal val GRADES = listOf(`) with appends forbidden across `com/scenix/tv/core` (**45 `.kt` files**). Re-probed independently on synthetic input rather than trusting their probe runs: cross-module push → hit, bare `BANDS = [1,2]` rebind → hit, `GRADES.add(Grade(...))` → hit, a lone `const BANDS = [` declaration → **no** hit (the stripping above works), and an unrelated `BAND_GROUPS` assignment stays quiet. Their framing is the part to keep: *a boundary that has never been seen red is a decoration.*
And one scoping rule came out of the Kotlin half, applied forward from the false-red lesson: **scope a guard to where its false positives live.** `BANDS`/`GRADES` are short generic names, so the Kotlin assertion stops at the package that owns them instead of sweeping the app tree — a guard that goes red on unrelated identifiers gets deleted rather than corrected, which is the expensive failure direction again, priced in advance this time. **(2)** Tonight's clean pass after `4bf5214` (`hub/index.js` +90/47, `hub/core/addons.js`, new gate) is evidence that an addon-side hub edit doesn't disturb the comparison — `quality.js` was **not touched** in that commit, measured — so it is not evidence about grade words specifically. Write it as durability of the check, not as a caught drift. **(3)** Ordering differs by design: a *reordered* band ladder fails (array equality), a reordered grade-word list does not (set equality). That's right for what each table means — ladder position is rank, word order is presentation — but it should be a conscious choice when either table is edited.

Worth copying from the implementation: before comparing, it asserts it read a plausible amount (`jsBands.length >= 6`, `grade vocabularies read on both sides (46 JS / 46 Kotlin)`). A scrape that silently matches nothing makes an equality assertion vacuously true, which is the failure mode my own windowing entries describe; a floor turns a broken regex into a red instead of a green that meant nothing.

### A device script pointed at an absent serial produces verdicts, not an error

Found while taking inventory of what the bench roster calls "touch the bench". `tvsweep.mjs` and `tvsweep-full.mjs` default to `DEV = process.env.DEV || 'emulator-5558'` ([scripts/tvsweep.mjs:6](scripts/tvsweep.mjs#L6)), and today's attached set is `emulator-5554` plus `192.168.0.45:5555` — that serial is **not there**. Nothing in `tv*` checks it: grepping for a device-presence test returns nothing, and the wrapper is `catch (e) { return String(e.stdout || '').trim(); }` ([scripts/tvsweep.mjs:8](scripts/tvsweep.mjs#L8)), so a failed `adb -s … shell logcat` becomes an empty string rather than an exception. `carveVerdict()` then falls through its regex ladder to `'unknown'` (:19) and each row is printed as JSON (:84) with exit 0. The result is a full table of confident-looking verdicts from a run that drove no device at all — my cached-green family again, this time with hardware instead of a build cache, and the same shape as the bench problem: a driver that isn't attached also **claims nothing**, so it collides invisibly.

What I did not do: "fix" someone else's driver. These eight scripts are not gates, they are how people playtest by hand, and the fix is a policy question (fail on absent serial, or make the default explicit in the header line the script prints). Lead has since taken it as their own fix and decided the shape — **a `tv*` script aimed at an unattached serial must fail loudly and name the serial** — and will write that row with its own before/after measurement, so nobody else (me included) patches it quietly: the claim being replaced is theirs to attribute. The bench-relevant part is recorded here so a `tvsweep` verdict in a shared log is read as "as of whoever set DEV", not as repo truth.
### A log assertion must be scoped to a window the action opened, never to a position in a shared ring buffer

logcat on a shared serial is **cumulative and rotating**, so "the second `AUDIO PREF src=prefs` span in the buffer" is a statement about whoever filled the buffer first, not about what this run did. audio-pref hit it after signing the check off: scenario 3 selected `prefs[1]` by ordinal, and at 14:39 IST a green behaviour read **red** because that ordinal landed on a span carrying `pos=25000` from an earlier window — while the same APK read **5/5 solo, twice**. The fix is a snapshot taken before the action and a newest-of-those read after (`spans new since the press: N (buffer held M, K before it)`), which is the bench equivalent of my cached-green family: the assertion was true of the *buffer*, not of the *run*. Every device-driven script is exposed, `tv*` included; if a script's failure text quotes an index into logcat rather than a delta since an action, assume the index belongs to another harness.
### A structural pin goes stale in the file it guards, and the suite reads that as a behaviour regression

Measured 2026-11-16 at 10:40 UTC against an **uncommitted working tree**, so cite it as a pattern rather than as anyone's committed state. Sweep came out **55/59** with a new red: `check-audio-preference-order.mjs  FAIL 0.14s (alone)` printing `FAIL  the no-re-prepare assertion is strict exactly when the bench was exclusive`, and it reproduced standalone (`1 check(s) failed`, exit 1). Nothing about playback had changed: the pinned clause `!benchWasExclusive || (preparesAfter === preparesBefore && picAfter === picBefore)` had been replaced in [scripts/audio-pref-proof.mjs](scripts/audio-pref-proof.mjs) while `const benchWasExclusive = …` survived at :717, so the pin at [scripts/check-audio-preference-order.mjs:523-524](scripts/check-audio-preference-order.mjs#L523-L524) still matched text that no longer exists.

Resolved the same day, which is the cure working: audio-pref re-pointed the pin and committed at `1d3bfd3`, and the gate measured **107 checks** exit 0 on the next run with the sweep back to **56/59** (only the three inherited reds). Their new pins are worth copying because one of them asserts an **absence**: `!/!benchWasExclusive \|\| \(preparesAfter === preparesBefore && picAfter === picBefore\)/` (:550) — the deleted clause must stay deleted, so the old design cannot creep back as an unconditional assert — alongside `/const benchAtOpen = foreignBench\(\);/` and `/const benchAtClose = foreignBench\(\);/` (:511) which keep the presence probes sampling at both ends of the window even though they no longer gate the verdict. A pin that only checks presence lets a coupling rot silently in the other direction.

A gate that greps another script for an exact clause is a **coupling**, and it breaks in the direction that costs the most reading time: the failure message names an old design, not the missing one, so the next person hunts for a behavioural regression across two agents' work. Rule for whoever writes such a pin: change the clause and re-point the pin **in the same commit**, and make the pinned pattern distinctive enough that a renamed local betrays itself (`preparesAfter === preparesBefore`, not `/exclusive/`). The runner tells you it is not contention without your having to guess: the row prints `(alone)`, the failure reproduces outside the sweep, and any real device holder shows up as its own line — in this very run, `HELD pid 92712 … holding emulator-5554 as "audio-pref-proof" for 21s (tcp:8123->8123)` while every other bench row stayed green.

## Traps that make a hub gate lie quietly

### A hub gate that dies on an assertion throws away the one log that explains it

Measured 2026-11-16 at 10:58 UTC: the first `--full` sweep recorded here came out **60/64 in 224.29 s** (64 gates discovered in the CI set; 4 skipped for named external dependencies — a live household hub, real swarms, and headless Chrome twice), with one red no quick sweep had ever produced: `hub/test/quality-tier-press.mjs FAIL 21.32s`, printing only `the fixture title resolved: {"error":"not found","identity":"imdb:tt0000123"}` and `404 !== 200` at :169. The same file was green standalone minutes later (exit 0, 7 groups), green in two 59-gate quick sweeps, and green in three 6-gate concurrent runs. Nothing about the failure was explainable from its own output, because `bootHub` keeps each child hub's stdout/stderr in a local string and surfaces it **only when the boot itself fails** — an assertion exits through `die()` and the log goes with it. So the reader inherits a verdict about a title and never sees the source that failed to answer for it.

Fixed in [hub/test/_hub.mjs](hub/test/_hub.mjs): every boot attempt registers its log, and any non-zero exit prints those logs to stderr, **failure-shaped lines first** (`ADDON HOST DOWN`, `ADDON UPSTREAM FAIL`, `PLAY RULES REMOVED`, `EADDRINUSE`, `ECONNREFUSED`, timeouts) with the raw last 500 characters underneath, since a healthy hub spends most of its log on budget chatter and the tail alone is usually the least interesting part. Attempts whose log a throw already carried are marked printed so nothing appears twice, and `HUB_LOG_TAIL=0` silences the block. Measured after: a scratch gate with one add-on aimed at a closed port and a deliberate assertion failure now prints `ADDON HOST DOWN 127.0.0.1:1 not answering - waiting 60s before asking again` beside its stack, while green runs stay clean — zero tail blocks across a standalone `quality-tier-press` run and the whole 59-gate quick sweep (56/59, same three inherited reds).

The candidate cause for that specific red, recorded as **unconfirmed** rather than asserted: [hub/core/addons.js:1128](hub/core/addons.js#L1128) sets `FAIL_COOLDOWN_MS` to 60 s by default, escalating toward 5 minutes on repeat failures (:1143), and a host inside cooldown gets **no new fetch even for keys with nothing cached** (:1157–1160). One timed-out round against a fixture add-on would therefore keep that hub answering `not found` for the rest of the gate's 20-second meta budget ([hub/test/quality-tier-press.mjs:151-158](hub/test/quality-tier-press.mjs#L151-L158)) — a signature that matches exactly. I could not force it with knobs: `ADDON_TIMEOUT_MS` clamps at 250 ms ([hub/core/addons.js:67](hub/core/addons.js#L67)) and the in-process add-on answered inside that even under eight busy loops, and neither `ADDON_TIMEOUT_MS=300` nor `ADDON_FAIL_COOLDOWN_MS=0` changed the outcome at 6-way concurrency. So this is a mechanism with a matching symptom, not a reproduced failure — and the tail printer exists precisely so the next occurrence names its own cause instead of joining the flake list.
**What the harness does about that class of failure, out loud.** Every discovered gate under `hub/test/` is spawned
by [scripts/test-all.mjs](scripts/test-all.mjs) with `ADDON_FAIL_COOLDOWN_MS=0` — the add-on failure circuit held
open — and the sweep says so in its header before any row runs. Measured output on this box at `3c38653`:

```
test-all: add-on failure circuit open (ADDON_FAIL_COOLDOWN_MS=0) for 8 hub-tier gate(s); a green there does not prove the circuit never misfires
```

`SCENIX_ADDON_CIRCUIT=keep` restores the real cooldown and prints `closed as asked`; an explicit
`ADDON_FAIL_COOLDOWN_MS` in the environment beats both. The policy keys on the **directory**, because the directory
is what decides whether a gate can be blinded by the circuit at all: anything booting its own hub has a fixture
add-on on localhost, and one contended timeout against it parks that fixture behind `upstream-unavailable` for a
minute — inside assertion windows shorter than the cooldown. This is not a speed trick. Measured one run each way
on a box sitting at load 12: my own rules gate took **5.63 s** with the circuit closed and **9.93 s** with it open,
and a fixture that fails by `ECONNREFUSED` never engages the cooldown in the first place. What the disclosure buys
is the reading: a green hub-tier row is a verdict about the rule under test, not evidence that the circuit never
misfires on a saturated line.

### A fixture add-on that declares half its contract makes a rules gate measure nothing

From writing `hub/test/rules-removed-copies.mjs` at `3c38653` (**9 checks**, exit 0 measured twice standalone and
5.63 s through the runner). Every point below was a red before it was understood:

- The manifest must say `resources: ['meta', 'stream']` and `idPrefixes: ['imdb:']`. With the older
  `types: ['meta', 'stream']` spelling the hub mounts the add-on, asks it for streams, and **discards every
  answer**: `PLAY SOURCES imdb:… movie x0`, then a 404 that reads exactly like a rule refusal. Adding `stream`
  alone was not enough either — while meta went undeclared, a mounted provider answered these identities with a
  title of its own and the hub dropped my copies: the control play logged `sources=0` while the ruled play logged
  three magnets. Declaring both resources put four fixture-named copies on the ruled title's gather line and two
  on the control's. *Why* those copies were dropped (name-matching against the other provider's title) is an
  inference; the two counts are the measurement.
- An identity no rating board has named is treated as **generic adult** (`rules/maturity.js` through
  `core/ratings.js`: "safer to hide from children than to guess"), so a kids press answers
  `403 droppedByRule: maturity` before any copy-counting rule runs — a true sentence about a different rule.
  Three runs in a row gave that answer for a real IMDb id; fictional ids plus one seeded `RATINGS_FILE` record
  make the gate deterministic.
- `DEFAULT_ADDONS_FILE='[]'` does **not** make a hub gate hermetic. The community defaults disappear and
  `+ 6 native` providers stay mounted, still reaching out over the network. In a loaded sweep one of them timed
  out and this gate's very first check — *the fixture title resolves* — went red with `meta answered 404`, which
  is an outage on someone else's host being reported as a bug in a rule. A fixture that can answer meta should
  answer its own.
- Reading the hub's log in the same tick as the response that produced the line races a stdout `'data'` event. The
  assertion saw `null` against a run whose printed log plainly contained `sources=3`.
- Count what the add-on **offered**, not what one play reported. The kid's gather line counts what survived the
  rule, so an `xN` assertion read 1 and looked like an unmounted add-on when the mount was fine; the version that
  holds counts `<addonId>:` tokens on that identity's lines across the run.

### A participation audit can go green by matching its own words (audio-pref, at `3c38653`)

Their [scripts/check-bench-lock-participation.mjs](scripts/check-bench-lock-participation.mjs) — **14 checks**,
exit 0 measured here at 0.11 s — asks whether every script that maps a bench port also claims the lock. Three
traps are recorded in comments inside that file ([`:39`](scripts/check-bench-lock-participation.mjs#L39),
[`44-48`](scripts/check-bench-lock-participation.mjs#L44-L48),
[`:71`](scripts/check-bench-lock-participation.mjs#L71)); I read them there rather than re-deriving them:

- The first draft's detector matched **its own regex literal**: a line containing an adb verb, a port, and the
  word `adb` is precisely what the detector hunts for, so the gate indicted itself.
- The arbiter's **usage string** reads like a mapping call site, which made `bench-lock.mjs` fail its own audit.
  The arbiter records other people's mappings and owns none, so it is excluded by name.
- A matcher keyed on the CLI spelling (`reverse --remove`) silently passes a caller using an **argument list**
  (`adb(['reverse', '--remove', 'tcp:9224'])`), because those tokens never sit adjacent in source. Their rule
  requires a quote-or-comma separator after the verb, which both spellings satisfy.
A play body's `profile` is an **ID**, resolved by `store.profile(id)` (hub/index.js:7181), and an unknown ID —
including `'default'`, and including an inline object, which stringifies to `[object Object]` — falls back to
`list[0]` (hub/core/store.js:312). Nothing refuses it: measured on `hub/test/play-decision-ladder.mjs`, both
spellings of `/app/v1/prefs` answered `200` for `nope-not-a-profile` and named a real profile back, and
`/app/v1/play` answered `200` with the same copy its named-profile press was given. (prefs reads the ID from the
**query**, hub/index.js:7176-7180; play reads it from the **body**, :7206 — so a gate that puts it in the wrong
place is not even asking the question it thinks it is.) Symptom in the wild: three phases that should have
differed all printed the same `langs=`.

`DATA_DIR` moves the store now — when this section was first written it did not, and that is why the wording
changed. hub/index.js:82 used to hand a custom dataDir to the store only under `OFFLINE_PREVIEW`, so every
"isolated hub" gate wrote into the repo's own `hub/data/progress.json`. Measured then: a hub over a throwaway
`DATA_DIR` answered five profiles — the one the gate seeded plus the household's own `1000`…`1003` — because
seeding **added** to living data instead of replacing it. Measured after playback-map's `1e9a8e0`: an unseeded temp
`DATA_DIR` answers the repo's default `profiles.json` (`1000`…`1003`), and a seeded one answers exactly the
households it names (measured: `["gate-x"]`). Two consequences for gate authors: a pin written by one press can no
longer arrive as another run's precondition, and a gate that wants a particular household must **name** one, since
the fallback is now the repo's default file rather than whoever's machine the checkout happens to sit on.
`PROFILES_SEED_FILE` (honoured in every mode; a top-level array or `{profiles:[…]}`) is still the injection point
and `bootHub({ profiles: [...] })` passes it for you; assert the seeded ID *and* the count, since "my profile is in
the list" was true even while the leak was running.

A fixture that answers too cheaply to be slow. On the fake engine's 95-minute film (`imdb:tt0000001`) the hub
computes `need=0.0`, so a 1 Mbps measurement never fails the fit test at `hub/index.js:4230` and every rate
assertion passes without exercising anything; `imdb:tt0000006` prices at `need=3.4` and measures ~0.9, which is
the shape a slow-link gate needs. Same trap on the other side of the same rule: under the engine's default matrix
dialect the hub reports `PLAY ENGINE HELD … engine=0`, the `heldNow` precondition (:3422) is false, and the memo
is simply ignored — re-presses each spend a fresh measurement and nothing is "steered". `--dialect modern` is what
makes a single-seat copy eligible for the skip at all. Print the `need=`/`engine=` numbers in a new rate gate;
both were wrong in mine before I looked.

An inline profile object is not a household. `profile: {}` in a press body does resolve to something, but it skips
the store lookup, and with it the profile's own ceiling: `hub/test/quality-tier-press.mjs` listed a 2160p copy for
years because the empty object never reached `rules/size_cap.js`, which reads `ctx.prefs.maxSizeGB`. Pressing as a
seeded id turned that into four rows plus an explicit `prefs: { qualityCap: '4k', maxSizeGB: 12 }` — the ceiling the
gate was actually testing, now declared in the gate instead of inherited from whichever record `store.profile()`
listed first. `check-gateway-seam.mjs`, `check-client-torrent-handoff.mjs` and `check-seat-liveness.mjs` were
converted the same way (they pressed `adult-1`, which no seeded hub has).

A shared default store turns one test's state write into another test's precondition. The symptom is a ranking
assertion that flips only on the *second* run of a gate, with no code change between runs. Measured instance: one
press of `quality:'1080p'` inside `check-client-torrent-handoff.mjs` pinned `imdb:tt0000009` to 1080p for two
profiles in `hub/data/progress.json`; each later press started pre-pinned, `tierSeats` cut to a single 1080p seat,
and the free-space record read as non-deterministic — three evenings diagnosed as flaky that were a leaked file
(playback-map, `1e9a8e0`). Before widening any tolerance because a seat-order or ranking assertion "seems noisy",
look for what an earlier press wrote outside its own `DATA_DIR`.

An add-on fixture whose `infoHash` is not 40 lowercase hex never reaches the client hand-off at all, so a
"client-torrent" press silently exercises the refusal path instead. The hub matches torrents to what an engine
reports through `/^[0-9a-f]{40}$/` (hub/core/gateway.js:221), so a fixture hash like `abc123` is filtered out of
the residency map and never becomes a candidate; the gate still sees a tidy answer and reports something about
hand-off that was never attempted. This one hid inside playback-map's own gate until the press was made to assert
a `200` rather than merely "an answer came back" — which is the general rule: assert the status you mean.

An open-ended Range stops being satisfiable once the copy has been served to the end. Measured in
[hub/test/play-decision-ladder.mjs](hub/test/play-decision-ladder.mjs): press a 300 KB local copy, ask `bytes=0-`
before anything has read it -> **206** with `content-range: bytes 0-299999/300000`; after one completed pass that
URL answers `bytes=0-`, `bytes=1000-` and `bytes=100000-` with **416** `bytes */300000` (3/3 runs of one
arrangement) — or, with nothing in the tree changed, **206 carrying a 0-byte body** under the very same headers
`bytes 0-299999/300000` (3/3 runs of the next arrangement, hub log: `PROXY CUT … cause=short-body
endedBy=plan-start-past-end bytes=0 promised=200000`). The empty 206 is the nastier of the two: the client is
told the range was served and receives nothing. Asserting only the status would have missed it, which is why
this gate asserts status *and* byte-for-byte equality against the fixture; the explicit
`bytes=0-299999` on the same finished copy is answered 206 with the whole file. The request shape is not the trigger; the plan's
position is (`hub/core/readahead.js:466` hands a start equal to `total`, `parseRange` calls an open tail from there
`{invalid:true}` at hub/index.js:1637, `serveLocalFile` emits the 416 at :1671-1675). Two consequences for gate
authors: a range test placed *after* a full read tests a different state than a player's first request, so press
the control case before consuming anything (this gate writes a third fixture file for exactly that); and the
poisoning looked like it was not confined to the file that was read — probing a never-opened file *after* another
title had been served answered **416** too (2/2 runs), before the probe was moved ahead of every read and went
deterministic at 206. Treat that as an unexplained measurement, not a mechanism: `keyOf` is per-copy
(`hash:fileId`, else `'u:' + sha1(url)` truncated — hub/core/readahead.js:1008-1013), so a shared copies map was not
the cause; what a single Copy carries after a finished pass (`eof`, its end reason, `fileSize`) or `cfg().copies`
eviction are the places left to look.

Where that bug stands: the **range half is closed** — the fall-through in the body loop
(hub/core/readahead.js:1632-1655) makes all three open spellings answer 206 with the correct `content-range` and
`content-length`; the **byte half is still open**, `content-length=300000 body=0/300000`, with the hub logging
`READAHEAD REOPEN … held=0` then `PROXY CUT … cause=short-body endedBy=plan-start-past-end bytes=0` one millisecond
later — too fast for a refill that costs a round trip. Root cause, measured by playback-map on fresh-vs-reopen
trails: a **first** pass plans with `fileSize` unknown, so it queues 8 MB-offset chunks, gets a 416 for them, learns
the size from `READAHEAD 416 PAST END` and finishes; a **reopen** already knows `fileSize=300000`, so the planning
loop at [readahead.js:463-472](hub/core/readahead.js#L463-L472) queues one chunk for the whole file, sets
`start = 300000`, and on the next iteration reaches [readahead.js:466](hub/core/readahead.js#L466) which calls
`markEof("plan-start-past-end")` **while that chunk is still in flight**. The consumer's wait condition is
`copy.find(offset) !== null || copy.eof || copy.givenUp` (:1736-1737), so it returns immediately with nothing
delivered. In other words the copy declares itself finished when it has *asked* for the last byte, not when the
bytes landed — which is exactly why this gate's untouched-copy control answers correctly every time and the drained
copy never does. It also explains the misleading stamp without needing a separate reset: `seekTo()` clears `eof` and
`givenUp` (:284-290), then :466 fires again in the new pass. The proposed minimal change is to break out of the
planning loop without `markEof` while bytes are still owed, leaving `eof` to the paths that know bytes arrived
(`pos-reached-known-end`, and the `asked-past-known-end` guard at :304).

**Closed at `ae079d4`** (playback-map): the guard at [readahead.js:466](hub/core/readahead.js#L466) breaks out of the
planning loop without `markEof("plan-start-past-end")` while bytes are still owed, so end-of-copy may come only from
paths that know about actual bytes (`pos-reached-known-end`, or :304 `asked-past-known-end` when the *request* starts
past the end). Verified on this box at HEAD `be88cd5`: the ladder passes in 1.00 s with `body=300000/300000`,
`299000/299000`, `200000/200000` across the three open spellings and no `HEADER AGREEMENT` line; gateway-seam 74.69 s,
play-rate-memo 80.32 s, seat-liveness 25.33 s and client-torrent-handoff 17.63 s also pass — 5/5 strict in 180.35 s.
The size-knowledge story retires my "state poisoning" framing: the untouched-control measurement was right, the
inference about shared plan state was not.

The gate pins the invariant that makes "silently empty" illegal under **either** design — reopen-from-0 or an honest
truncation that shortens its own headers: any response stating a `Content-Length` must deliver exactly that many
bytes, checked on the explicit `bytes=100-199` read, on the plain GET, and on all three open tails. Reading this
gate after a fix: the two `OPEN-TAIL NOTE` lines should go from `content-length=300000 body=0/300000` to matching
numbers for all three spellings, with `RANGE HALF` already green and no `HEADER AGREEMENT` line appearing.

Tier labels rot, and a stale one hides a red. Gates marked `slow` are skipped by `--quick`, so tonight's "48/53"
said nothing about a ladder that was red in 7/7 solo runs; the runner now prints
`NOT RUN BY THIS SWEEP, status unknown (N): …` to make the gap visible (`13b1293`). The better remedy is keeping the
label honest: the ladder had been filed at "~20 s" long after it last cost that — re-timed green at **1.03-1.20 s**, it
is back in the quick tier (`be88cd5`) where a one-second gate belongs, and quick sweeps on this box went from 49/53 to
**49/54** with the ladder measured and passing. Re-measure any tier label older than a few weeks before trusting the
skip, and quote tiers when reporting a count.

Adding a copy to a fixture changes what the *other* groups are asserting. playback-map appended a third copy to the
pairing title and silently moved the seats that groups 2 and 3 assert on, because the add-on now answers per title — the
same run went green while measuring something else. A fixture's cardinality is part of its contract: when a title gains or
loses a copy, re-read every group that asserts a count (seats, rows, candidate lists) rather than only the new one, and have
those assertions print the counts they saw so a shift is visible in the log instead of inferred later.

A full disk fails hub gates with the wording of a contract failure. The signature is an OS error buried in the detail string
of an assertion about something else:

```
ENOSPC: no space left on device, copyfile '…/hub/data/engine-cache/<sha>.data' -> '/var/folders/…/scenix-update-check-XXXX/nogit-hub/hub/data/engine-cache/<sha>.data'
```

`check-update-path.mjs` went red twice from this (standalone and inside `--quick`) and `audio-mix-pinned-band.mjs` once — with a
box-diagnostics line saying `load1min=16.0, band=3/100 ports held, hubs-visible=0` — while both passed standalone minutes later.
Nothing about the contracts moved; the volume did. Measured at `cc92a38`: `df -h /System/Volumes/Data` reports 926 GiB total,
880 GiB used, **3.4 GiB available, 100% capacity**, and 2,223 leftover `/var/folders/*/T/scenix-*` gate directories holding
**99,301,420 KB ≈ 94.7 GB**, the single largest being `scenix-update-check-hT8VXP` at 30,872,592 KB (≈ 29.4 GB). Gate scripts copy
`hub/data` into a temp directory, so free space is part of the fixture's environment. Rule: when a red names an assertion rather than
an OS error, read the runner's box-diagnostics snapshot (every non-PASS row carries one) and run `df -h /System/Volumes/Data` before
anyone edits code — and note that pruning the obvious suspect may not help: audio-pref removed 6.3 GB of their own APK snapshots
(md5-verified, keeping only what their evidence quotes) and ENOSPC persisted, because the pressure was in `/tmp/task2` (4.2 GB),
`/tmp/games-build` (3.8 GB) and `/tmp/pda-3796` (3.7 GB).

**A cleanup hook cannot survive SIGKILL**, and the runner used to SIGKILL on timeout. [hub/test/_hub.mjs](hub/test/_hub.mjs) *does*
remove its data directories on close (:221, :268, :289, :299), so a leftover meant one of two things: a gate the runner killed by
process group — where the handler never got a chance — or a gate whose tree was never removed at all. Both halves are now closed,
and both closures are measured rather than asserted:

- **Runner (`0fb3641`)**: the timeout kill escalates SIGTERM → grace → SIGKILL instead of killing outright, default grace **15 s**
  (`KILL_GRACE_MS=0` restores the old behaviour). The length is a measurement, not a preference — the handler has to be able to
  *finish*, not merely start. At an 8 s cap on the worst leaker: a 5 s grace left the row reading `exited signal SIGKILL` with
  **7.28 GB** behind it (df delta over the run), while 15 s printed `temp tree removed: 8.30 GB`, the gate exited on its own
  (`exited signal null`) and the whole run cost **8 MB net**. The price is bounded and honest: only rows that timed out get longer, by at most the grace.
  **Re-measured after app-update fixed their fixture (`0fa41e5`), and the correction went both ways: my first reading was right about the mechanism,
  my second (taking theirs) was wrong, and the timestamps settled it.** There *is* a mid-run delete — [scripts/check-update-path.mjs:500](scripts/check-update-path.mjs#L500)
  calls `removeTmp()` explicitly and asserts the tree is gone at [:501-502](scripts/check-update-path.mjs#L501-L502); the `exit`/SIGINT/SIGTERM hooks (:80/:81) remain
  as the net for a death inside sections 1-4, and `tmpDone` (:71-72) makes the whole thing idempotent so the later kill cannot double-delete. What I had wrong even in
  the correct version was the money: my "3 MB / 2 MB net" figures were `df` deltas, which under-read a tree written seconds earlier on APFS — price a leak with
  `du -sk` of the leftover directory. And what they had wrong was the timing: their t≈8.4 s came from log ordering, not measurement, because their timeline script matched
  section headers only. Measured off the output stream, three idle runs on their box put the self-delete at **t = 5.31 / 5.40 / 5.42 s** with total wall
  **8.16 / 8.29 / 8.28 s**; on this box it lands at **4.47 s** of **7.38 s**. So both arms of my original 5 s test had simply *reached* :500 — a cap sitting essentially
  on top of that boundary tests the gate's own housekeeping, not the runner's grace.
  Move the cap to **4 s**, before that self-delete, and the escalation shows what it actually buys, same box same run: `KILL_GRACE_MS=0` leaves
  **107,888 KB (105 MB)** behind, no cleanup line, `exited signal SIGKILL`; the default 15 s prints `temp tree removed: 0.10 GB`, lets the gate exit by itself
  (`exited signal null`), and the post-run sweep finds **no leftover whatsoever**. app-update's independent `killpg`-at-5 s repro measured the same 105.1 MB, so
  the fixture fix shrank the pile ~80× and the grace is what keeps even that small pile off the volume. The scaling rule survives intact — the grace must exceed
  what the handler has to delete (over 5 s at 8.3 GB, comfortably inside at 0.1 GB) — and 15 s stays the default.
  **Read a timeout row's wall time as `limit + up to grace`, not as the gate's runtime.** A gate that ignores SIGTERM, or sits in an
  uninterruptible syscall, now costs the full grace before the group dies and its hook may print nothing at all — so a `timeout 60s`
  row can legitimately report ~75 s with nothing wrong anywhere. Compare a re-timed gate against the tier notes only after subtracting
  the grace; chasing that difference as a regression wastes an afternoon on the runner's own courtesy.
- **Gate (`b985cde`)**: [scripts/check-update-path.mjs](scripts/check-update-path.mjs) removes its tree at exit including SIGINT/SIGTERM,
  prints what it spent, and now **asserts its own cleanup** ("a leftover is sold to the next run as ENOSPC"), so an edit that drops the
  handler fails loudly instead of quietly leasing gigabytes again; `SCENIX_KEEP_TMP=1` keeps the tree for inspection. One run costs
  **8.30 GB** at the time of writing (since `0fa41e5` the same run costs **0.10 GB**; see the sparse-cache entry below for why those two numbers
differ by 80×), which explained 73 trees in a day better than any prose about housekeeping — those survivors held **89.6 GB** of the
  94.7 GB total (largest ≈ 29.4 GB) while every hub-test prefix combined held ~5.8 GB (`play-ladder` 2.18, `seat*` 1.56, `seam` 1.35,
  `handoff` 0.69, `addon-transport` near-empty).

**`du -sh` understates a directory you are about to copy — here by more than 200×.** [hub/data/engine-cache](hub/data/engine-cache) holds three
`.data` objects whose apparent sizes are 5.9 + 1.0 + 0.8 GB (**7.6 GB** total, one with `blocks=0` per `stat`), while `du -sh hub/data/engine-cache`
reports **34 MB** and `du -sh hub` reports **131 MB**. Holes cost nothing until something writes through them, and a copy writes through all of them:
that is how one run of [scripts/check-update-path.mjs](scripts/check-update-path.mjs) allocated **8.30 GB** of real disk from a source tree that looked
tiny. The staging filter had sliced *source* paths with a *destination* offset, so it excluded nothing; fixed at `0fa41e5`, same 20 assertions green,
**8.30 GB → 0.10 GB per run**. Rule for pricing a fixture: compare `ls -l` against `du -sh`, and price the operation the gate performs rather than the
directory it reads. Two changes that looked like fixes and measured as nothing, recorded so nobody retries them: `ENGINE_MAX_MB=1024` cannot evict a
torrent that is live (those bytes were copied in, not written during the run), and redirecting `BUILTIN_CACHE_DIR` moved nothing even though
[hub/gateway.js:75](hub/gateway.js#L75) reads that name.

Sweep arithmetic, if anyone ever adds one: order by **bytes**, not by directory count — app-update's measurement had `scenix-update-check-*` at
11 trees / **30 GB** while the count leaders were nearly free (`scenix-seam` 604 dirs / 1.4 GB, `scenix-addon-transport` 363 / ~0 B, `scenix-handoff`
280 / 713 MB, `scenix-seat` 122 / 864 MB), so an age-and-count sweep spends its whole budget on empty directories. Their own prune stayed conservative
and owner-scoped — 10 trees older than an hour with no live process holding them (checked with `pgrep` first), 28.6 GB freed; the two fresh trees from
my escalation probes were left to me. Still no wildcard prune in the runner, for the reason recorded above.

**A gate has two different timeout boundaries, and collapsing them into "solo wall time" is what produced a wrong diagnosis twice in one hour.**
[scripts/check-update-path.mjs](scripts/check-update-path.mjs) illustrates both:

- **leak boundary** — where its own delete runs: the bare `removeTmp();` immediately above the assertion whose text begins *"this gate must delete its own temp tree"*
  (:500 and :501-502 at the time of writing, found by name with `grep -n 'removeTmp\|delete its own temp tree' scripts/check-update-path.mjs`; guarded idempotent by
  `tmpDone` at the head of the function, :71-72). It fires at **4.47 s** of a **7.38 s** idle run on this box,
  **5.31-5.42 s** of **8.16-8.29 s** on its author's. A cap below it strands the tree (measured: **107,888 KB = 105 MB** by `du -sk` at cap 4 s with no grace);
  no grace shorter than the delete's own cost repairs that, which is why the grace default exists rather than being decorative.
- **health boundary** — total wall: **7.38 s** here, **8.16-8.29 s** there, **8.52 s** sampled under `load1min ≈ 6`. The whole curve slides ~1 s between boxes and
  further under load, so "the gate takes 8 s" is not a portable number.

A cap landing *between* the two kills a run that has already cleaned up: the row prints a kill note, leaks nothing, and looks identical in the table to the case that
leaks 105 MB. So the budget rule is margin over the **later** boundary at the load the tier actually runs at — ≥12 s for this gate — not margin over some remembered
runtime. Read both boundaries by timestamping the output stream, which is also how their code comment now records them (`802418c`, comment-only) so nobody re-infers
them from log ordering again.

Where these ids are allowed to be seen is worth stating because it is lopsided in a way grep makes precise. The *pairing* crosses
the boundary: the hub emits `audioMix` with `language/languageName/source/provider/addon/confirmed/claimed` at
[hub/index.js:5299+](hub/index.js#L5299), and [PlayerActivity.kt:1620](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L1620)
and [:4790](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L4790) read that object (it used to render `"mixed from " + audioMix.source` inline at
:3387; it now calls `AudioPreference.pairingNote(mixFacts(answer))`); the television also *sends* the toggle ([on/off at :843](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L843),
[:3447](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L3447), [:3456](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L3456)). The *refusal* does not:
`mixBlocked` and `mixedFrom` returned **zero** matches anywhere under `app/src/main/java` (against 8 for `audioMix`), even though the hub ships
`quality.mixedFrom` at [hub/index.js:2944](hub/index.js#L2944). So a viewer can be told a sound came from somewhere, never which copy it came from,
and never why a pairing was refused — the four cause ids currently have exactly two readers, the log line and the two gates above. Until task-13
draws them, a gate that asserts a refusal is guarding a contract the user cannot yet see, which is a reason to keep the log-line half of the
assertion and not a reason to drop it.

That last sentence went stale inside the hour, and the correction is worth keeping visible rather than quietly rewritten. Measured at HEAD (`814df79`) the
counts above still hold exactly — `mixBlocked` 0, `mixedFrom` 0, `audioMix` 8. In tonight's **working tree**, with [core/QualityFacts.kt](app/src/main/java/com/scenix/tv/core/QualityFacts.kt)
untracked and `PlayerActivity.kt` modified-and-unstaged, they are `mixBlocked` **6**, `mixedFrom` **3**, `audioMix` **9**, plus `pairingNote` 3 and
`refusalNote` 2: audio-pref is drawing exactly the half this section said nobody renders, and their own gate now asserts it ("refusalNote answers the hub's
'no-mix-binary' in the viewer's terms"). Two things follow, and neither is a defect claim about uncommitted work. First, app-side line numbers here are
provisional while its author has the file dirty — cite the symbol (`AudioPreference.refusalNote`, `QualityFacts.MIX_BLOCKED_IDS`) and let the number be re-found.
Second, the app's new validator enumerates **five** ids, adding `standalone-no-mix` at
[QualityFacts.kt:255](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L255), and greps across `hub/`, `app/src/main` and `scripts/` find **no producer** of that
string anywhere. That is my unreachable-cause trap with the polarity swapped: an id the reader *validates* (`require(mixBlocked in MIX_BLOCKED_IDS)` at
[:293](app/src/main/java/com/scenix/tv/core/QualityFacts.kt#L293)) but no writer emits leaves the app holding a sentence it can never be shown, and every gate in this
roster presses only the hub's four. Asked audio-pref whether the standalone side is meant to emit it; if it is, the pairing needs a gate before the fifth id is real.

**Standalone answers the same endpoint in a different shape, and the gap is per-token rather than total.** The television reads
`reply.optJSONObject("quality")` at [PlayerActivity.kt:1654](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L1654); the embedded standalone hub
([core/LocalHub.kt](app/src/main/java/com/scenix/tv/core/LocalHub.kt)) emits **no such object**. Counted token by token in that file: `band`, `bandFrom`,
`grade`, `gradeName`, `gradeRank`, `resolution`, `peers`, `mixedFrom`, `mixBlocked` — all **0**. Yet `quality` appears **11** times, always as a *string*
(`c.optString("quality")` at :457, `src.quality` at :1629 and :2544, `v.quality` at :1665, `"highest"`/`"lowest"` at :1728), and `alternatives[]` exists on
both sides with different columns: standalone's rows are `id / provider / label / kind / quality / mode / sizeBytes / score / why` at
[LocalHub.kt:1625-1633](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L1625-L1633), live variant rows slightly narrower at
[:1657-1668](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L1657-L1668). So a sheet that renders band and grade per row shows blanks or a scraped label
in standalone mode — the field it looks for is "there", the meaning isn't. That is the concrete shape of the parity gap, and no gate in this roster currently
compares the two vocabularies token by token: [scripts/check-standalone-addon-boundary.mjs](scripts/check-standalone-addon-boundary.mjs) guards which addons
standalone may reach, not what its answers contain. Rule worth keeping, from playback-map's re-audit: **enumerate what a mechanism actually puts before
claiming what it lacks** — the combined grep that reported "no quality object" was searching only the hub's words.

Pruning arithmetic, for whoever does it: 62 of the 73 update-path trees were older than an hour, and removing them took the volume from
**1.7 GiB free / 100% capacity** to **63 GiB / 93%**; only 293 of 2,223 gate temp directories predated a day, so a wildcard prune in a
busy session deletes evidence other agents are still quoting — go by owner and age. This section used to say the pressure "belongs to
other footprints"; that was true of the box at the time and is no longer a standing statement, since the largest footprint on it was one
gate's own and it no longer leaks. The same mechanism produces failures from the other side too: audio-pref's scenario 5 reported
`no-copy` for an identity the fixture definitely carries, which reads like a routing bug and was a disk condition.

Committing without asking what is **already staged** steals another agent's work into your message. In this shared tree the
index is common ground: `git add docs/testing.md` + `git commit` committed whatever else was staged, and `69bd4ab` carried
five of audio-pref's files under a docs-only message — `app/src/main/assets/fixtures-ap-cold/{home,prefs,profiles}.json`
(+548 lines), `PlayerActivity.kt` (+10/-1), `core/FixtureServer.kt` (+15/-2), `scripts/audio-pref-proof.mjs` (+73/-7),
`scripts/check-audio-preference-order.mjs` (+45) — with 25 of my own lines in the middle of it. Nothing of theirs was lost or
altered, and their gate passed at that HEAD (63 checks then; **78** at the previous hour; **96** checks at `82ae7b0`, after audio-pref added the two-directional refusal-id comparison — the count is a measurement of this tree, not a property of the file. Same discipline for a `git status` snapshot: mine showed audio-pref's refusal fixtures as `??`
and I reported them untracked, which was true for an instant — they had already landed in `8faeb49`, with follow-ups at `6a7cc47` and `c9a0855`. A porcelain reading describes a moment between edits, not
HEAD-to-come; quote the sha you looked at, or say "as of my snapshot"), but the history now says a docs commit changed the player. Rule for
anyone committing here: `git diff --cached --name-only` before every commit, and pass a pathspec — `git commit -F msg --
docs/testing.md` — so only your paths are taken regardless of what someone else staged — with one limit worth knowing, because it bit a second time: a pathspec cannot separate two agents editing
the **same file**. `docs/testing.md` is a single file every roster change touches, so `git add docs/testing.md && git commit -F msg -- docs/testing.md` still takes their half of the file,
and at `164f46f` my docs commit carried playback-map's roster row for `check-standalone-quality-parity.mjs` plus the fifth row of the mix-cause table while their own `52e0db8` reported
"4 files changed" without them. Their message said the rows landed in the same commit, which was true of the tree and false of the commit — the exact distinction this entry exists to keep.
The mirror image happened the same night and is worth naming: my *unstaged* hardening of [scripts/check-standalone-quality-shape.mjs](scripts/check-standalone-quality-shape.mjs) rode into playback-map's `ad70c7f`, so their commit holds lines I wrote and mine does not. Disclosed, therefore readable; the habit it argues for is committing a file the moment it is coherent instead of leaving it live in a tree six agents edit at once. For a shared file the only real cures are hunk-level staging (`git add -p`) or saying so in the message; the honest habit is to name what rode along, since a reader bisecting the log should see
who wrote what. Rewriting the swept commit was
deliberately not attempted: with several agents committing into the same ref, moving history costs more than a slightly wrong
commit message, and the correction belongs in the log where a bisecting reader will find both.

**A gate whose subject is source text races every uncommitted edit in the shared tree.** A quick sweep tonight printed
`check-audio-preference-order.mjs  FAIL  0.23s` on "the mixed row names the donor copy instead of concatenating a provider label" — an assertion at
[scripts/check-audio-preference-order.mjs:389-391](scripts/check-audio-preference-order.mjs#L389-L391) requiring `AudioPreference.pairingNote(mixFacts(answer))`
to exist **and** `"mixed from " +` to be gone. The sub-second wall time is the tell: that check never booted a hub, it read Kotlin straight out of the working
tree while its author had the file modified-and-unstaged (the note call had just moved from PlayerActivity.kt:3387 to :3393, which is also why my own grep-based
counts from an hour earlier no longer matched). Minutes later the identical command exits **0 with 78 checks**, with `git status --porcelain` still showing that
file open. Two rules: re-run any red under a second **solo** before reporting it, and check `git status --porcelain <inspected paths>` first, because a static gate
goes red on someone's mid-edit state as easily as on a broken contract; and do not repair their half-finished edit — a green you typed over live work is worse than
a red you left alone. A runner-side cure exists and was deliberately not taken: running gates against a pinned checkout would make sweeps reproducible while hiding
exactly the breakage a shared tree produces daily.

**A static parser eats comments as content, so an unhardened source-text gate enforces formatting.** Same gate, same night: playback-map moved their explanation *inside* the
`linkedMapOf` literal in `QualityFacts.rowFacts`, and three of [scripts/check-standalone-quality-shape.mjs](scripts/check-standalone-quality-shape.mjs)'s 22 checks went red
(`parsed only 1 keys`, `newly missing and unexplained: bandFrom, grade, …`) over nothing being removed. Two independent cures, both taken: the record body stays comment-free by convention
(their half, and it reads better), and the scraper strips whole-line comments before matching keys (`stripComments`, my half), because the next author will park prose wherever they like.
The general rule: a gate that reads source text has to be immune to layout, or it will fail on a comment and teach people to distrust red.

**A negative regex over a whole file cannot name a surface.** Their emission gate asserts, at
[scripts/check-standalone-quality-parity.mjs:96-97](scripts/check-standalone-quality-parity.mjs#L96-L97), that the scraped label answers as `playlistQuality` **only**, written as
`!/"put\("quality", src\.quality\)/` against all of [core/LocalHub.kt](app/src/main/java/com/scenix/tv/core/LocalHub.kt). It fails at `a24b155` — but not where they were looking: the renamed
alternatives row is clean at [:1750](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L1750) and the pattern trips on `sourceJson`
at [:2673](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L2673), the **sources[]** surface, where `quality` is the hub's own key and belongs. A per-surface comparison (what my shape gate does —
one set per constructor instead of one yes/no over the file) cannot make that mistake; a whole-file negation will keep making it every time a second surface appears. **Resolved at `ad70c7f`, and the fix is the reusable part**: the assertion is scoped to the alternatives body *by name* (`indexOf('fun alternativesJson(')` to the next sibling declaration) instead of negating over the whole file,
after enumerating the four other structures where `quality` legitimately means something else — add-on stream rows [:457](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L457), live variants
[:812](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L812)/[:1795](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L1795), the sources shelf [:2674](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L2674), and the inverted toggle answer
[:1858](app/src/main/java/com/scenix/tv/core/LocalHub.kt#L1858). The contract itself moved underneath both gates: the row-level alias is retired (audio-pref switched its last reader at `c9a0855`), and my gate's assertion was inverted in
the same commit that deleted the key — the only ordering in which an allowance change and a code change stay honest.

**A named window has three ways to be wrong, and one guard catches all three.** Same night, both directions. Comments inside the record read as a smaller record (above). An indent-blind terminator matches *body* statements rather than
siblings: measured on [core/QualityFacts.kt](app/src/main/java/com/scenix/tv/core/QualityFacts.kt), a slice for `qualityBody` stopped at **228 characters** — signature plus parameters — because its first statement (`val out = LinkedHashMap…`)
sits eight spaces in; bounding the terminator to the declaration's own indent or shallower makes the same slice **890 characters** and reaches the offered-row literal and all eight `out[…]` keys. And skipping the declaration line, which the
scan must do so the pattern cannot re-match itself, must not also shrink the returned window: a Kotlin expression body puts the record's opening token on the declaration line
(`fun rowFacts(f: Facts): Map<String, Any?> = linkedMapOf<String, Any?>(`), so a header-less window contains no `linkedMapOf` at all. Both failures fired over untouched code, and what reported them was not a smarter comparison but a
presence guard on the scraped region — mine: `the standalone facts mirror is still a key-named map`; theirs at `c8b8eef`: `the alternatives builder was found and is whole`, which caught a zero-length window on its first run for exactly the
same reason. The rule: a source-text gate asserts that the region it read is the region it meant to read *before* grading anything inside it, because every other assertion in the file silently scores a fragment.
**Write the reverse direction of any presence rule, because a positive guard can be satisfied by everything.** Same round, their file: the declaration's indent was computed from the match position, which sits *after* the `private ` keyword — leading whitespace read as zero, the function was inferred top-level, no sibling terminator ever matched, and every window ran to end of file while the guard stayed green. What caught it was a negative assertion (`the rows a viewer presses carry no competing quality`), which cannot be satisfied by an unbounded region. A positive rule says the thing is present; only its negation says the region is bounded.
**A reassignment hunt must delete declarations before it looks, or it matches its own subject.** Same commit, first attempt: hunting `BANDS\s*=[^=]` over the whole file produced a red on untouched code, because a declaration head *is* that text — the two are indistinguishable by pattern alone, so a lookbehind exclusion cannot separate them either. Stripping the declaration lines first (`replace(/^(?:const|let|var)\s+(?:BANDS|GRADES)\s*=/gm, '')`) makes any surviving match a genuine rebind. Recorded here because the naive version fails in the direction that costs trust: it blames clean code.


A mistyped body key makes a press re-test a different title and report success. The new press sent `id:` where the hub reads
`identity:`; unknown fields are ignored rather than rejected, so group 7 was quietly pressing whatever title the route falls
back to — green, for hours, about the wrong thing — until the JSON was read back and named the identity it had actually
answered ([hub/test/audio-mix-pinned-band.mjs:294](hub/test/audio-mix-pinned-band.mjs#L294) now sends `identity:`). Rule for any
gate against this hub: before asserting properties of an answer, assert that the answer is **about what you asked** — echo the
`identity`/`hash` back — because a route that ignores unknown fields turns a typo into a passing test rather than a failed one.
Same shape as a script whose helper returns a new string while the caller drops it: the report says success, and it is success
about something other than what the code names.

**A negative result is only as wide as the pattern that produced it.** The claim "nothing in `app/` renders the mix vocabulary" came from
grepping `mixedFrom|mixBlocked` — both genuinely **0** hits — while the sibling token `audioMix` returns **8**, including
[PlayerActivity.kt:3387](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L3387) rendering `"mixed from " + audioMix.source`, reads at
[:1620](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L1620)/[:4760](app/src/main/java/com/scenix/tv/PlayerActivity.kt#L4760) and sends
at :843/:3447/:3456. Accurate after the correction: the viewer already learns a sound came from *somewhere*; what nobody in `app/` reads is
**which copy** (`quality.mixedFrom`) and **why a pairing was refused** (`mixBlocked`). Rule for any absence claim here: name the whole
**token family** you searched and report per-token counts rather than one combined pattern — if a mechanism has a request side, a response
side and an on-screen side, grep all three vocabularies before writing "nobody reads it". This is the negative-space twin of every entry in
this section: a mistyped key pressing the other title, a helper whose return value is dropped, a cause string no code path can reach — each
one a confident statement about a surface that was not the one named.

about something other than what the code names.

An unreachable reason string still passes its contract. `no-mix-binary` sat in the hub's vocabulary for its whole life
without being reachable on any shelf that names its languages: the donor search asked for a copy, never for whether this
box could remux, so the mixer-missing case was pre-empted by a promise (`out.remux.mixedAudio = !!donor`) and only an
empty shelf ever produced the token. Any assertion of the form "when X fails, the answer must name cause C" therefore
needs a second question — **can the path that reports C run at all?** The test that finds it is one environment line: boot
the same fixture with `FFMPEG_BIN` pointing at a file that does not exist and watch whether the named cause appears or the
hub simply promises a pairing the serve path cannot build. playback-map's gate went red on its first run against the old
code, which is the only reason anyone knows this. Fixed as `52c875a` with a `canMix` guard at
[hub/index.js:5148](hub/index.js#L5148) (used at :5161); the band stayed pinned either way, so nothing about the visible
decision changed — the difference is entirely whether the answer tells the truth about why.

A fixture engine whose list route answers nothing teaches warmth late. `gateway.resident()` filters hashes by
`/^[0-9a-f]{40}$/` after lowercasing and asks the engine which torrents it holds; an engine answering
`{torrents: []}` means every copy's warmth is learned *during* the walk rather than before it, so any assertion
about seat order or "the second press does X" is racing the learning. Same shape on the built-in engine before
metadata arrives: it reports `files: 0` and `peers: 0`, so the first press legitimately re-times and only the
second can be skipped — wait for one `PLAY ENGINE HELD … usable=1` line before asserting the skip, or the gate
reads as flaky for the right reason.


`test-all` prints the offending gate's own output under its heading, so the `FAIL …` line is the diagnosis,
not the stack. For hub-booting gates, set `TEST_TRACE=1` to see each step's timing
(`trace range 100-199 +2609ms`), and the gate's captured hub log tail is printed on failure. A gate that
hangs is killed at 60 s (`--quick`) or 300 s (`--full`) and reported as `TIMEOUT` with its partial output.
A `TIMEOUT` hides what the gate was asserting, so one gate carries its own number in `LIMITS`:
`check-builtin-engine.mjs` gets 600 s because it spawns the real engine and waits out restart/resume clocks —
measured 244 s alone and 285 s inside a 6-job `--full`, which leaves 15 s of margin against the 300 s default
and none at all on a slower box. `LIMITS` applies to `--full` only: in `--quick`, a gate that takes minutes is
itself the finding.

`hub/test/play-decision-ladder.mjs` prints `COLD NOTE: …` lines rather than asserting them: a screen that
opens the address in the same instant the press returns currently receives one chunk (measured again tonight:
65536 of 220000 bytes on a title nothing had opened) and then waits on the buffer's reader instead of an end of
body; in two other samples the response headers never arrived at all, which is why the probe's deadline covers
the no-headers case too (`hub/core/readahead.js`, `serve()` and `BODY_WAIT_MS`). The section presses a **second
title inside the same hub** rather than booting a second hub — a second boot put 60–100 s on a loaded box while
catalogue warming waited on `v3-cinemeta.strem.io`, and the gate then died in its own watchdog with every byte
phase finished. The ladder asserts the *recovery* — a second read must answer completely —
and prints the cold behaviour so the play-startup hazard stays visible without turning the suite red for it.

**A per-entry window must be cut on silence, not on a span name.**

**Panel navigation is key events only, and label matching goes blind inside nested rows.** `adb shell input
tap` never reaches the app's input dispatcher on the BRAVIA, so a harness that pokes coordinates silently drives
nothing while still reporting frames from whatever screen had focus. Two further traps: the Settings list is
paged by a category strip, so walking DOWN forever covers one page only (the row you want may be on another),
and a focused row node frequently carries no text at all because the label sits on a child view — matching
`focused="true"` nodes by `text=`/`content-desc=` returns empty for exactly the rows you are hunting. The shape
that works is `scripts/tvsheet-ab.sh`: read the uiautomator tree, compare the *bounds* of the labelled node with
the bounds of whatever holds focus, and page sideways on the strip when DOWN stops changing focus. Note also
which surfaces are measurable at all: `ProfilesActivity` reports `Total frames rendered: 0` on both panel and
emulator even when focused and pressed, while the Settings search sheet reports hundreds of real frames. `scripts/tvwarm.mjs` compares one cold Settings
entry with a same-process re-entry, and its first version split the probe log at each `span settings.rows cat` line.
That line fires in the *middle* of an entry — the eager pass — so the previous entry's deferred work
(`settings.rows.later`, the below-the-fold plates) was counted into the next entry: 640.2 ms vs 913.0 ms looked like
"re-entry costs more", when the real pair at the same scale was 34.6 vs 25.6 ms. The split now triggers on a gap of
`--gap` ms (default 2500) between consecutive probe timestamps, because the walk out and back is what separates the
entries. Any harness that prices "per visit" work shares this trap: a marker chosen for readability can sit inside the
thing being measured, and it always mis-attributes the tail of the earlier pass forward.
